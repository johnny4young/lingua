use std::collections::HashMap;
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, mpsc};
use std::thread;
use std::time::Duration;

use serde_json::{Value, json};
use url::Url;

use crate::fs_ops::PushSender;
use crate::fs_permissions::{FsSandbox, is_path_within_project};
use crate::runners::{build_runner_env, find_executable};

const LSP_REQUEST_TIMEOUT: Duration = Duration::from_secs(15);
const MAX_LSP_URI_LEN: usize = 8_192;
const MAX_LSP_HEADER_LINE_BYTES: usize = 8 * 1024;
const MAX_LSP_HEADERS: usize = 64;

const ALLOWED_LSP_REQUESTS: &[&str] = &[
    "textDocument/completion",
    "textDocument/hover",
    "textDocument/signatureHelp",
    "textDocument/definition",
    "textDocument/references",
];

const ALLOWED_LSP_NOTIFICATIONS: &[&str] = &[
    "textDocument/didOpen",
    "textDocument/didChange",
    "textDocument/didClose",
];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum LspLanguage {
    Rust,
    Go,
}

impl LspLanguage {
    fn binary_name(self) -> &'static str {
        match self {
            Self::Rust => "rust-analyzer",
            Self::Go => "gopls",
        }
    }

    fn version_arg(self) -> &'static str {
        match self {
            Self::Rust => "--version",
            Self::Go => "version",
        }
    }

    fn notification_channel(self) -> &'static str {
        match self {
            Self::Rust => "lsp:rust:notification",
            Self::Go => "lsp:go:notification",
        }
    }

    fn channel_prefix(self) -> &'static str {
        match self {
            Self::Rust => "lsp:rust:",
            Self::Go => "lsp:go:",
        }
    }

    fn status_channel(self) -> &'static str {
        match self {
            Self::Rust => "lsp:rust:status",
            Self::Go => "lsp:go:status",
        }
    }
}

struct ActiveLspProcess {
    root_id: Option<String>,
    stdin: Arc<Mutex<ChildStdin>>,
    child: Arc<Mutex<Child>>,
    pending: Arc<Mutex<HashMap<u64, mpsc::Sender<Value>>>>,
    next_id: AtomicU64,
}

impl ActiveLspProcess {
    fn stop(&self) {
        if let Ok(mut guard) = self.child.lock() {
            let _ = guard.kill();
            let _ = guard.wait();
        }
        if let Ok(mut pending) = self.pending.lock() {
            pending.clear();
        }
    }

    fn send_request(self: &Arc<Self>, method: &str, params: &Value) -> Option<PendingReply> {
        let id = self.next_id.fetch_add(1, Ordering::SeqCst);
        let (tx, reply) = mpsc::channel();
        self.pending.lock().expect("pending mutex").insert(id, tx);
        let pending = PendingReply {
            proc: Arc::clone(self),
            id,
            reply,
        };
        let payload = json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": method,
            "params": params,
        });
        write_lsp_frame(&self.stdin, &payload).ok()?;
        Some(pending)
    }
}

/// A request already sent to the server. Waiting is separate, so later messages can
/// follow it without waiting for the answer.
pub struct PendingReply {
    proc: Arc<ActiveLspProcess>,
    id: u64,
    reply: mpsc::Receiver<Value>,
}

impl PendingReply {
    pub fn wait(self) -> Value {
        match self.result() {
            Ok(data) => json!({ "ok": true, "data": data }),
            Err(_) => json!({ "ok": false, "reason": "request-failed" }),
        }
    }

    fn result(&self) -> Result<Value, String> {
        let reply = self
            .reply
            .recv_timeout(LSP_REQUEST_TIMEOUT)
            .map_err(|err| match err {
                mpsc::RecvTimeoutError::Timeout => "The language server did not answer in time.",
                mpsc::RecvTimeoutError::Disconnected => "The language server stopped.",
            })?;
        match reply.get("error") {
            Some(error) => Err(error["message"]
                .as_str()
                .unwrap_or("The language server refused the request.")
                .to_string()),
            None => Ok(reply.get("result").cloned().unwrap_or(Value::Null)),
        }
    }
}

impl Drop for PendingReply {
    fn drop(&mut self) {
        if let Ok(mut pending) = self.proc.pending.lock() {
            pending.remove(&self.id);
        }
    }
}

#[derive(Clone, Copy)]
pub struct LspArrival(LspLanguage, u64);

/// Everything one language server owns, so the other language never waits for it.
struct LanguageState {
    slot: Arc<Mutex<Option<Arc<ActiveLspProcess>>>>,
    status: Arc<Mutex<Value>>,
    /// Held for a whole start, including the handshake. A stop never takes it.
    lifecycle: Mutex<()>,
    /// The project of the latest start, for a restart after that start failed.
    requested_root: Mutex<Option<String>>,
    /// Counts stops; a start that sees it change gives up.
    stops: AtomicU64,
    /// `stops` when the message now being handled arrived, which may be long before.
    stops_on_arrival: Mutex<Option<u64>>,
}

impl LanguageState {
    fn new(status: Value) -> Self {
        Self {
            slot: Arc::new(Mutex::new(None)),
            status: Arc::new(Mutex::new(status)),
            lifecycle: Mutex::new(()),
            requested_root: Mutex::new(None),
            stops: AtomicU64::new(0),
            stops_on_arrival: Mutex::new(None),
        }
    }

    fn take_stops_on_arrival(&self) -> Option<u64> {
        self.stops_on_arrival
            .lock()
            .expect("lsp arrival mutex")
            .take()
    }

    /// End the running server and any start in progress, without waiting for either.
    fn interrupt(&self) {
        self.stops.fetch_add(1, Ordering::SeqCst);
        if let Some(prev) = self.slot.lock().expect("lsp slot mutex").take() {
            prev.stop();
        }
    }
}

pub struct LspService {
    sandbox: Arc<FsSandbox>,
    push: PushSender,
    rust: LanguageState,
    go: LanguageState,
}

impl LspService {
    pub fn new(sandbox: Arc<FsSandbox>, push: PushSender) -> Self {
        Self {
            sandbox,
            push,
            rust: LanguageState::new(json!({ "kind": "missing", "reason": "not-started" })),
            go: LanguageState::new(json!({ "kind": "unknown" })),
        }
    }

    pub fn stop_all(&self) {
        // Runs on the main thread when the app quits, so neither stop may wait.
        let _ = self.stop(LspLanguage::Rust);
        let _ = self.stop(LspLanguage::Go);
    }

    pub fn handle_invoke(&self, channel: &str, args: &[Value]) -> Option<Result<Value, String>> {
        match channel {
            "lsp:resolve-target" => Some(Ok(self.resolve_target(args))),
            "lsp:rust:start" => Some(Ok(self.start(LspLanguage::Rust, args))),
            "lsp:rust:restart" => Some(Ok(self.restart(LspLanguage::Rust))),
            "lsp:rust:stop" => Some(Ok(self.stop_requested(LspLanguage::Rust))),
            "lsp:rust:status" => Some(Ok(self.status(LspLanguage::Rust))),
            "lsp:go:start" => Some(Ok(self.start(LspLanguage::Go, args))),
            "lsp:go:restart" => Some(Ok(self.restart(LspLanguage::Go))),
            "lsp:go:stop" => Some(Ok(self.stop_requested(LspLanguage::Go))),
            "lsp:go:status" => Some(Ok(self.status(LspLanguage::Go))),
            _ => match self.begin_request(channel, args)? {
                Ok(pending) => Some(Ok(pending.wait())),
                Err(refusal) => Some(Ok(refusal)),
            },
        }
    }

    pub fn handle_send(&self, channel: &str, args: &[Value]) -> bool {
        match channel {
            "lsp:rust:notify" => {
                self.notify(LspLanguage::Rust, args);
                true
            }
            "lsp:go:notify" => {
                self.notify(LspLanguage::Go, args);
                true
            }
            _ => false,
        }
    }

    pub fn stop_for_root(&self, root_id: &str) {
        for lang in [LspLanguage::Rust, LspLanguage::Go] {
            let state = self.state(lang);
            state
                .requested_root
                .lock()
                .expect("lsp root mutex")
                .take_if(|requested| requested == root_id);
            // Only this project's server ends here, and `launch` checks the project itself.
            // Counting a stop would also cancel a start that waits for the next project.
            let mut slot = state.slot.lock().expect("lsp slot mutex");
            if let Some(proc) = slot.take_if(|proc| proc.root_id.as_deref() == Some(root_id)) {
                proc.stop();
                self.set_status(lang, json!({ "kind": "stopped" }));
            }
        }
    }

    fn state(&self, lang: LspLanguage) -> &LanguageState {
        match lang {
            LspLanguage::Rust => &self.rust,
            LspLanguage::Go => &self.go,
        }
    }

    fn set_status(&self, lang: LspLanguage, status: Value) -> Value {
        *self.state(lang).status.lock().expect("lsp status mutex") = status.clone();
        (self.push)(lang.status_channel(), status.clone());
        status
    }

    fn status(&self, lang: LspLanguage) -> Value {
        self.state(lang)
            .status
            .lock()
            .expect("lsp status mutex")
            .clone()
    }

    fn resolve_target(&self, args: &[Value]) -> Value {
        let (Some(root_id), Some(uri)) = (
            args.first().and_then(Value::as_str),
            args.get(1).and_then(Value::as_str),
        ) else {
            return Value::Null;
        };
        if uri.len() > MAX_LSP_URI_LEN {
            return Value::Null;
        }
        let Ok(root) = self.sandbox.resolve_capability_path(root_id, "") else {
            return Value::Null;
        };
        let Ok(parsed) = Url::parse(uri) else {
            return Value::Null;
        };
        if parsed.scheme() != "file"
            || parsed
                .host_str()
                .is_some_and(|h| !h.is_empty() && h != "localhost")
            || parsed.query().is_some()
            || parsed.fragment().is_some()
        {
            return Value::Null;
        }
        let Ok(target_path) = parsed.to_file_path() else {
            return Value::Null;
        };
        let Ok(real_root) = std::fs::canonicalize(&root.absolute_path) else {
            return Value::Null;
        };
        let Ok(real_target) = std::fs::canonicalize(&target_path) else {
            return Value::Null;
        };
        if !real_target.is_file()
            || !is_path_within_project(&real_target, &real_root)
            || self.sandbox.is_path_blocked_after_firmlink(&real_target)
        {
            return Value::Null;
        }
        match real_target.strip_prefix(&real_root) {
            Ok(rel) => Value::String(rel.to_string_lossy().replace('\\', "/")),
            Err(_) => Value::Null,
        }
    }

    fn is_lsp_document_uri_allowed(&self, root_id: Option<&str>, params: &Value) -> bool {
        let Some(uri) = params
            .get("textDocument")
            .and_then(|td| td.get("uri"))
            .and_then(Value::as_str)
        else {
            return false;
        };
        if uri.is_empty() || uri.len() > MAX_LSP_URI_LEN {
            return false;
        }
        let Ok(parsed) = Url::parse(uri) else {
            return false;
        };
        if parsed.scheme() != "file"
            || parsed
                .host_str()
                .is_some_and(|h| !h.is_empty() && h != "localhost")
            || parsed.query().is_some()
            || parsed.fragment().is_some()
        {
            return false;
        }
        if parsed.path().starts_with("/__lingua_unsaved__/") {
            return true;
        }
        let Some(rid) = root_id else {
            return false;
        };
        let Ok(root) = self.sandbox.resolve_capability_path(rid, "") else {
            return false;
        };
        let Ok(target_path) = parsed.to_file_path() else {
            return false;
        };
        let Ok(real_root) = std::fs::canonicalize(&root.absolute_path) else {
            return false;
        };
        let Some(real_target) = crate::fs_permissions::real_path_or_ancestor(&target_path) else {
            return false;
        };
        is_path_within_project(&real_target, &real_root)
            && !self.sandbox.is_path_blocked_after_firmlink(&real_target)
    }

    fn start(&self, lang: LspLanguage, args: &[Value]) -> Value {
        let state = self.state(lang);
        // Read before anything else, so a stop always cancels this start.
        let stops = state
            .take_stops_on_arrival()
            .unwrap_or_else(|| state.stops.load(Ordering::SeqCst));
        let _lifecycle = state.lifecycle.lock().expect("lsp lifecycle mutex");
        let root_id = args
            .first()
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        *state.requested_root.lock().expect("lsp root mutex") = root_id.clone();
        let cwd: Option<PathBuf> = if let Some(ref id) = root_id {
            match self.sandbox.resolve_capability_path(id, "") {
                Ok(resolved) => Some(resolved.absolute_path),
                Err(code) => {
                    return self.set_status(
                        lang,
                        json!({ "kind": "startup-failed", "error": code.message() }),
                    );
                }
            }
        } else {
            None
        };

        let Some(bin) = find_executable(lang.binary_name()) else {
            return self.set_status(
                lang,
                json!({
                    "kind": "missing",
                    "reason": format!("{} not found on PATH", lang.binary_name()),
                }),
            );
        };

        self.launch(lang, &bin, root_id, cwd, stops)
    }

    fn launch(
        &self,
        lang: LspLanguage,
        bin: &Path,
        root_id: Option<String>,
        cwd: Option<PathBuf>,
        stops: u64,
    ) -> Value {
        let state = self.state(lang);
        let project = root_id.clone();
        let is_stopped = || {
            state.stops.load(Ordering::SeqCst) != stops
                || project
                    .as_deref()
                    .is_some_and(|id| self.sandbox.resolve_capability_path(id, "").is_err())
        };
        // Stop any existing server first.
        if let Some(prev) = state.slot.lock().expect("lsp slot mutex").take() {
            prev.stop();
        }

        let env_map = build_runner_env(None, false);
        let version = probe_lsp_version(bin, lang.version_arg(), &env_map)
            .unwrap_or_else(|| lang.binary_name().to_string());

        let mut cmd = Command::new(bin);
        cmd.env_clear()
            .envs(&env_map)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        if let Some(dir) = &cwd {
            cmd.current_dir(dir);
        }

        // Locked until the process is stored, so a stop finds either no process or this one.
        let mut slot = state.slot.lock().expect("lsp slot mutex");
        if is_stopped() {
            return self.set_status(lang, json!({ "kind": "stopped" }));
        }
        let mut child = match cmd.spawn() {
            Ok(c) => c,
            Err(err) => {
                return self.set_status(
                    lang,
                    json!({ "kind": "startup-failed", "error": err.to_string() }),
                );
            }
        };

        let Some(stdin) = child.stdin.take() else {
            let _ = child.kill();
            let _ = child.wait();
            return self.set_status(
                lang,
                json!({ "kind": "startup-failed", "error": "LSP stdin unavailable" }),
            );
        };
        let Some(stdout) = child.stdout.take() else {
            let _ = child.kill();
            let _ = child.wait();
            return self.set_status(
                lang,
                json!({ "kind": "startup-failed", "error": "LSP stdout unavailable" }),
            );
        };

        let pending: Arc<Mutex<HashMap<u64, mpsc::Sender<Value>>>> =
            Arc::new(Mutex::new(HashMap::new()));
        let stdin_arc = Arc::new(Mutex::new(stdin));
        let proc = Arc::new(ActiveLspProcess {
            root_id,
            stdin: Arc::clone(&stdin_arc),
            child: Arc::new(Mutex::new(child)),
            pending: Arc::clone(&pending),
            next_id: AtomicU64::new(1),
        });
        *slot = Some(Arc::clone(&proc));
        drop(slot);

        let slot_ref = Arc::clone(&state.slot);
        let status_slot_ref = Arc::clone(&state.status);
        let proc_ref = Arc::clone(&proc);
        let push = Arc::clone(&self.push);
        let notif_channel = lang.notification_channel();
        let status_channel = lang.status_channel();
        thread::spawn(move || {
            let mut reader = BufReader::new(stdout);
            while let Some(msg) = read_lsp_frame(&mut reader) {
                route_incoming_lsp_message(
                    &msg,
                    &proc_ref.pending,
                    &proc_ref.stdin,
                    &push,
                    notif_channel,
                );
            }
            // Server exited or sent an invalid frame: wake pending callers, reap child, update status.
            proc_ref.stop();
            let mut slot_guard = slot_ref.lock().expect("lsp slot mutex");
            if slot_guard
                .as_ref()
                .is_some_and(|cur| Arc::ptr_eq(cur, &proc_ref))
            {
                // The slot stays locked, so this cannot overwrite the status of a newer start.
                slot_guard.take();
                let stopped = json!({ "kind": "stopped" });
                *status_slot_ref.lock().expect("lsp status mutex") = stopped.clone();
                push(status_channel, stopped);
            }
        });

        let initialized = proc
            .send_request("initialize", &initialize_params(cwd.as_deref()))
            .ok_or_else(|| "The language server stopped.".to_string())
            .and_then(|pending| pending.result());
        let mut slot = state.slot.lock().expect("lsp slot mutex");
        if is_stopped() {
            return self.set_status(lang, json!({ "kind": "stopped" }));
        }
        let is_current = slot.as_ref().is_some_and(|cur| Arc::ptr_eq(cur, &proc));
        match initialized.and_then(|result| {
            // It can exit right after answering, before this thread gets the lock.
            is_current
                .then_some(result)
                .ok_or_else(|| "The language server stopped.".to_string())
        }) {
            Ok(result) => {
                let ready = json!({ "jsonrpc": "2.0", "method": "initialized", "params": {} });
                let _ = write_lsp_frame(&proc.stdin, &ready);
                let provides = |key: &str| {
                    let capability = &result["capabilities"][key];
                    capability == &json!(true) || capability.is_object() || capability.is_array()
                };
                self.set_status(
                    lang,
                    json!({
                        "kind": "running",
                        "version": version,
                        "navigation": {
                            "definition": provides("definitionProvider"),
                            "references": provides("referencesProvider"),
                        },
                    }),
                )
            }
            Err(error) => {
                slot.take_if(|current| Arc::ptr_eq(current, &proc));
                proc.stop();
                self.set_status(lang, json!({ "kind": "startup-failed", "error": error }))
            }
        }
    }

    fn restart(&self, lang: LspLanguage) -> Value {
        let requested = self
            .state(lang)
            .requested_root
            .lock()
            .expect("lsp root mutex")
            .clone();
        let args: Vec<Value> = requested.map(Value::String).into_iter().collect();
        self.start(lang, &args)
    }

    fn stop(&self, lang: LspLanguage) -> Value {
        self.state(lang).interrupt();
        self.set_status(lang, json!({ "kind": "stopped" }))
    }

    /// A stop that came through a lane took effect on arrival. Counting it again here would
    /// cancel a start that was requested after it.
    fn stop_requested(&self, lang: LspLanguage) -> Value {
        if self.state(lang).take_stops_on_arrival().is_none() {
            return self.stop(lang);
        }
        self.set_status(lang, json!({ "kind": "stopped" }))
    }

    /// Note when a message arrives, before it waits in its lane. A stop takes effect at once
    /// and also cancels the starts that still wait there.
    pub fn message_arrived(&self, channel: &str) -> Option<LspArrival> {
        let lang = [LspLanguage::Rust, LspLanguage::Go]
            .into_iter()
            .find(|lang| channel.starts_with(lang.channel_prefix()))?;
        let state = self.state(lang);
        if channel.ends_with(":stop") {
            state.interrupt();
        }
        Some(LspArrival(lang, state.stops.load(Ordering::SeqCst)))
    }

    /// Call right before handling the message in its lane.
    pub fn begin_message(&self, LspArrival(lang, stops): LspArrival) {
        *self
            .state(lang)
            .stops_on_arrival
            .lock()
            .expect("lsp arrival mutex") = Some(stops);
    }

    /// Send a document request. `None` when the channel is not one; `Err` holds a refusal.
    pub fn begin_request(
        &self,
        channel: &str,
        args: &[Value],
    ) -> Option<Result<PendingReply, Value>> {
        let lang = match channel {
            "lsp:rust:request" => LspLanguage::Rust,
            "lsp:go:request" => LspLanguage::Go,
            _ => return None,
        };
        let refuse = |reason: &str| Some(Err(json!({ "ok": false, "reason": reason })));
        let Some(method) = args
            .first()
            .and_then(Value::as_str)
            .filter(|s| ALLOWED_LSP_REQUESTS.contains(s))
        else {
            return refuse("unsupported-method");
        };
        let params = args.get(1).cloned().unwrap_or(Value::Null);
        let Some(proc) = self
            .state(lang)
            .slot
            .lock()
            .expect("lsp slot mutex")
            .clone()
        else {
            return refuse("not-started");
        };
        if !self.is_lsp_document_uri_allowed(proc.root_id.as_deref(), &params) {
            return refuse("request-failed");
        }
        match proc.send_request(method, &params) {
            Some(pending) => Some(Ok(pending)),
            None => refuse("request-failed"),
        }
    }

    fn notify(&self, lang: LspLanguage, args: &[Value]) {
        let Some(method) = args
            .first()
            .and_then(Value::as_str)
            .filter(|s| ALLOWED_LSP_NOTIFICATIONS.contains(s))
        else {
            return;
        };
        let params = args.get(1).cloned().unwrap_or(Value::Null);
        let Some(proc) = self
            .state(lang)
            .slot
            .lock()
            .expect("lsp slot mutex")
            .clone()
        else {
            return;
        };
        if !self.is_lsp_document_uri_allowed(proc.root_id.as_deref(), &params) {
            return;
        }
        let payload = json!({
            "jsonrpc": "2.0",
            "method": method,
            "params": params,
        });
        let _ = write_lsp_frame(&proc.stdin, &payload);
    }
}

fn initialize_params(root: Option<&Path>) -> Value {
    let root_uri = root
        .and_then(|dir| Url::from_file_path(dir).ok())
        .map(|uri| uri.to_string());
    json!({
        "processId": std::process::id(),
        "clientInfo": { "name": "Lingua", "version": "1.0.0" },
        "rootUri": root_uri,
        "capabilities": {
            "textDocument": {
                "definition": { "linkSupport": true },
                "references": {},
                "synchronization": { "dynamicRegistration": false },
                "publishDiagnostics": { "relatedInformation": false },
                "completion": { "completionItem": { "snippetSupport": true } },
                "hover": { "contentFormat": ["markdown", "plaintext"] },
                "signatureHelp": {
                    "signatureInformation": { "parameterInformation": { "labelOffsetSupport": false } },
                },
            },
            "workspace": { "configuration": false },
        },
        "workspaceFolders": root_uri.map(|uri| json!([{ "uri": uri, "name": "lingua" }])),
    })
}

fn route_incoming_lsp_message(
    msg: &Value,
    pending: &Arc<Mutex<HashMap<u64, mpsc::Sender<Value>>>>,
    stdin: &Arc<Mutex<ChildStdin>>,
    push: &PushSender,
    notif_channel: &str,
) {
    let has_method = msg.get("method").is_some();
    let id_val = msg.get("id");
    if has_method && let Some(req_id) = id_val {
        // Server-to-client request: never collide with client request IDs; reply with null result.
        let reply = json!({
            "jsonrpc": "2.0",
            "id": req_id,
            "result": Value::Null,
        });
        let _ = write_lsp_frame(stdin, &reply);
    } else if !has_method && let Some(id) = id_val.and_then(Value::as_u64) {
        if let Some(tx) = pending.lock().expect("pending mutex").remove(&id) {
            let _ = tx.send(msg.clone());
        }
    } else if has_method {
        push(notif_channel, msg.clone());
    }
}

fn probe_lsp_version(bin: &Path, arg: &str, env_map: &HashMap<String, String>) -> Option<String> {
    let out = Command::new(bin)
        .arg(arg)
        .env_clear()
        .envs(env_map)
        .stdin(Stdio::null())
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let line = String::from_utf8_lossy(&out.stdout)
        .lines()
        .next()
        .unwrap_or("")
        .trim()
        .to_string();
    if line.is_empty() { None } else { Some(line) }
}

fn write_lsp_frame(stdin: &Arc<Mutex<ChildStdin>>, message: &Value) -> Result<(), std::io::Error> {
    let body = message.to_string();
    let header = format!("Content-Length: {}\r\n\r\n", body.len());
    let mut guard = stdin.lock().expect("lsp stdin mutex");
    guard.write_all(header.as_bytes())?;
    guard.write_all(body.as_bytes())?;
    guard.flush()
}

fn read_bounded_lsp_line<R: BufRead>(reader: &mut R, max_len: usize) -> Option<String> {
    let mut buf = Vec::new();
    loop {
        let available = reader.fill_buf().ok()?;
        if available.is_empty() {
            return None;
        }
        if let Some(pos) = available.iter().position(|&b| b == b'\n') {
            if buf.len() + pos + 1 > max_len {
                return None;
            }
            buf.extend_from_slice(&available[..=pos]);
            reader.consume(pos + 1);
            return String::from_utf8(buf).ok();
        }
        if buf.len() + available.len() > max_len {
            return None;
        }
        buf.extend_from_slice(available);
        let len = available.len();
        reader.consume(len);
    }
}

fn read_lsp_frame<R: BufRead>(reader: &mut R) -> Option<Value> {
    let mut content_length: Option<usize> = None;
    let mut headers = 0usize;
    loop {
        let line = read_bounded_lsp_line(reader, MAX_LSP_HEADER_LINE_BYTES)?;
        let trimmed = line.trim();
        if trimmed.is_empty() {
            break;
        }
        headers += 1;
        if headers > MAX_LSP_HEADERS {
            return None;
        }
        if let Some((k, v)) = trimmed.split_once(':')
            && k.trim().eq_ignore_ascii_case("content-length")
        {
            content_length = v.trim().parse::<usize>().ok();
        }
    }
    let len = content_length?;
    if len > 16 * 1024 * 1024 {
        return None;
    }
    let mut buf = vec![0u8; len];
    reader.read_exact(&mut buf).ok()?;
    serde_json::from_slice(&buf).ok()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::env;
    use std::fs;
    use std::io::Cursor;
    use std::time::{SystemTime, UNIX_EPOCH};

    #[test]
    fn resolves_target_uris_only_inside_approved_root_and_parses_lsp_frames() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock")
            .as_nanos();
        let user_data = env::temp_dir().join(format!("lingua-lsp-data-{nanos}"));
        let proj = env::temp_dir().join(format!("lingua-lsp-proj-{nanos}"));
        let outside = env::temp_dir().join(format!("lingua-lsp-out-{nanos}"));
        fs::create_dir_all(proj.join("src")).expect("proj src");
        fs::create_dir_all(&outside).expect("outside");
        let inside_file = proj.join("src/main.rs");
        let outside_file = outside.join("other.rs");
        fs::write(&inside_file, "fn main() {}").expect("inside");
        fs::write(&outside_file, "fn secret() {}").expect("outside");

        let sandbox = Arc::new(FsSandbox::new(&user_data));
        let (root_id, _) = sandbox.mint_root(&proj);
        let push: PushSender = Arc::new(|_, _| {});
        let svc = LspService::new(sandbox, push);

        let inside_uri = Url::from_file_path(&inside_file).unwrap().to_string();
        let outside_uri = Url::from_file_path(&outside_file).unwrap().to_string();

        assert_eq!(
            svc.handle_invoke("lsp:resolve-target", &[json!(root_id), json!(inside_uri)])
                .unwrap()
                .unwrap(),
            json!("src/main.rs")
        );
        assert_eq!(
            svc.handle_invoke("lsp:resolve-target", &[json!(root_id), json!(outside_uri)])
                .unwrap()
                .unwrap(),
            Value::Null
        );

        // Request before start returns not-started with `reason`.
        assert_eq!(
            svc.handle_invoke(
                "lsp:rust:request",
                &[json!("textDocument/hover"), json!({})]
            )
            .unwrap()
            .unwrap(),
            json!({ "ok": false, "reason": "not-started" })
        );

        // Disallowed LSP methods (RCE vectors) are rejected immediately with unsupported-method.
        for blocked_method in [
            "workspace/executeCommand",
            "workspace/didChangeConfiguration",
        ] {
            assert_eq!(
                svc.handle_invoke("lsp:rust:request", &[json!(blocked_method), json!({})])
                    .unwrap()
                    .unwrap(),
                json!({ "ok": false, "reason": "unsupported-method" })
            );
        }

        // resolve-target rejects directory URIs, query/fragment, and non-local hosts.
        let dir_uri = Url::from_file_path(&proj).unwrap().to_string();
        assert_eq!(
            svc.handle_invoke("lsp:resolve-target", &[json!(root_id), json!(dir_uri)])
                .unwrap()
                .unwrap(),
            Value::Null
        );
        assert_eq!(
            svc.handle_invoke(
                "lsp:resolve-target",
                &[json!(root_id), json!(format!("{inside_uri}?x=1"))]
            )
            .unwrap()
            .unwrap(),
            Value::Null
        );

        // lsp:rust:stop transitions status to stopped (not leaving running/missing).
        let stopped = svc.handle_invoke("lsp:rust:stop", &[]).unwrap().unwrap();
        assert_eq!(stopped["kind"], "stopped");
        assert_eq!(
            svc.handle_invoke("lsp:rust:status", &[]).unwrap().unwrap()["kind"],
            "stopped"
        );

        // Document URI boundary check allows inside root + unsaved, rejects outside root.
        assert!(svc.is_lsp_document_uri_allowed(
            Some(&root_id),
            &json!({ "textDocument": { "uri": inside_uri } })
        ));
        assert!(svc.is_lsp_document_uri_allowed(
            Some(&root_id),
            &json!({ "textDocument": { "uri": "file:///__lingua_unsaved__/tab-1.rs" } })
        ));
        assert!(!svc.is_lsp_document_uri_allowed(
            Some(&root_id),
            &json!({ "textDocument": { "uri": outside_uri } })
        ));

        // LSP Content-Length frame parsing + oversized header rejection.
        let body = r#"{"jsonrpc":"2.0","method":"window/logMessage","params":{"message":"ok"}}"#;
        let framed = format!("Content-Length: {}\r\n\r\n{}", body.len(), body);
        let mut cursor = Cursor::new(framed.as_bytes());
        let parsed = read_lsp_frame(&mut cursor).expect("valid frame");
        assert_eq!(parsed["method"], "window/logMessage");

        let huge_header = format!(
            "X-Pad: {}\r\n\r\n",
            "a".repeat(MAX_LSP_HEADER_LINE_BYTES + 16)
        );
        let mut bad_cursor = Cursor::new(huge_header.as_bytes());
        assert!(read_lsp_frame(&mut bad_cursor).is_none());

        let _ = fs::remove_dir_all(&user_data);
        let _ = fs::remove_dir_all(&proj);
        let _ = fs::remove_dir_all(&outside);
    }

    /// A server that, like the real ones, refuses everything before the handshake.
    #[cfg(unix)]
    const FAKE_SERVER: &str = r#"#!/usr/bin/env node
const MODE = 'normal';
if (process.argv[2]) { if (MODE === 'slow-probe') Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 900);
  console.log('fake 1.0'); process.exit(0); }
const send = m => { const b = JSON.stringify({ jsonrpc: '2.0', ...m });
  process.stdout.write(`Content-Length: ${Buffer.byteLength(b)}\r\n\r\n${b}`); };
let buf = Buffer.alloc(0), init = null, ready = false;
process.stdin.on('data', d => { buf = Buffer.concat([buf, d]);
  for (;;) { const at = buf.indexOf('\r\n\r\n'); if (at < 0) return;
    const len = Number(/: (\d+)/.exec(buf.subarray(0, at).toString())[1]);
    if (buf.length < at + 4 + len) return;
    const m = JSON.parse(buf.subarray(at + 4, at + 4 + len)); buf = buf.subarray(at + 4 + len);
    if (m.method === 'initialize') { init = m.params;
      if (MODE === 'hang') continue;
      const once = __dirname + '/failed-once';
      if (MODE === 'fail-once' && !require('fs').existsSync(once)) {
        require('fs').writeFileSync(once, ''); process.exit(1); }
      if (MODE === 'exit') process.stdout.write = (write => b => write.call(process.stdout, b, () => process.exit(0)))(process.stdout.write);
      send({ id: m.id, result: { capabilities: { definitionProvider: true, referencesProvider: {} } } });
    } else if (m.method === 'initialized') ready = true;
    else if (!ready) { if (m.id) send({ id: m.id, error: { code: -32002, message: 'not ready' } }); }
    else if (m.id) setTimeout(() => send({ id: m.id, result: init }), 400);
    else send({ method: 'window/logMessage', params: { saw: m.method } });
  } });
"#;

    #[cfg(unix)]
    #[test]
    fn completes_the_handshake_and_keeps_serving_while_a_request_is_pending() {
        use std::os::unix::fs::PermissionsExt;
        let base = env::temp_dir().join(format!("lingua-lsp-fake-{}", std::process::id()));
        let project = base.join("proj");
        fs::create_dir_all(&project).unwrap();
        let server = base.join("fake-server");
        fs::write(&server, FAKE_SERVER).unwrap();
        fs::set_permissions(&server, fs::Permissions::from_mode(0o755)).unwrap();
        let sandbox = Arc::new(FsSandbox::new(&base.join("data")));
        let (root_id, _) = sandbox.mint_root(&project);
        let (tx, rx) = mpsc::channel();
        let push: PushSender = Arc::new(move |channel, payload| {
            let _ = tx.send((channel.to_string(), payload));
        });
        let svc = LspService::new(sandbox, push);
        let status = svc.launch(
            LspLanguage::Rust,
            &server,
            Some(root_id),
            Some(project.clone()),
            0,
        );
        assert_eq!(
            status,
            json!({ "kind": "running", "version": "fake 1.0",
                    "navigation": { "definition": true, "references": true } })
        );
        assert_eq!(svc.status(LspLanguage::Rust), status);

        let uri = "file:///__lingua_unsaved__/tab-1.rs";
        let params = json!({ "textDocument": { "uri": uri } });
        let began = std::time::Instant::now();
        let pending = svc
            .begin_request(
                "lsp:rust:request",
                &[json!("textDocument/hover"), params.clone()],
            )
            .unwrap()
            .unwrap_or_else(|refusal| panic!("{refusal}"));
        svc.notify(
            LspLanguage::Rust,
            &[json!("textDocument/didChange"), params],
        );
        assert!(began.elapsed() < Duration::from_millis(300));
        let reply = pending.wait();
        assert_eq!(reply["ok"], true, "{reply}");
        let root_uri = Url::from_file_path(&project).unwrap().to_string();
        assert_eq!(reply["data"]["rootUri"], json!(root_uri));
        let saw = rx.try_iter().any(|(channel, payload)| {
            channel == "lsp:rust:notification"
                && payload["params"]["saw"] == "textDocument/didChange"
        });
        assert!(saw);
        assert_eq!(svc.stop(LspLanguage::Rust)["kind"], "stopped");
        let _ = fs::remove_dir_all(&base);
    }

    #[cfg(unix)]
    #[test]
    fn a_server_that_dies_during_the_handshake_reports_a_failed_start() {
        let sandbox = Arc::new(FsSandbox::new(&env::temp_dir().join("lingua-lsp-none")));
        let svc = LspService::new(sandbox, Arc::new(|_, _| {}));
        for _ in 0..10 {
            let status = svc.launch(LspLanguage::Go, Path::new("/usr/bin/true"), None, None, 0);
            assert_eq!(status["kind"], "startup-failed", "{status}");
            thread::sleep(Duration::from_millis(10));
            assert_eq!(svc.status(LspLanguage::Go), status);
        }
    }

    #[cfg(unix)]
    fn install_fake_server(path: &Path, mode: &str) {
        use std::os::unix::fs::PermissionsExt;
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        let script = FAKE_SERVER.replace("MODE = 'normal'", &format!("MODE = '{mode}'"));
        fs::write(path, script).unwrap();
        fs::set_permissions(path, fs::Permissions::from_mode(0o755)).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn a_server_that_exits_after_the_handshake_is_not_left_running() {
        let base = env::temp_dir().join(format!("lingua-lsp-exit-{}", std::process::id()));
        install_fake_server(&base.join("server"), "exit");
        let sandbox = Arc::new(FsSandbox::new(&base.join("data")));
        let svc = LspService::new(sandbox, Arc::new(|_, _| {}));
        for _ in 0..8 {
            svc.launch(LspLanguage::Go, &base.join("server"), None, None, 0);
            thread::sleep(Duration::from_millis(150));
            assert_ne!(svc.status(LspLanguage::Go)["kind"], "running");
        }
        let _ = fs::remove_dir_all(&base);
    }

    #[cfg(unix)]
    #[test]
    fn a_stop_during_the_version_check_cancels_the_start() {
        let base = env::temp_dir().join(format!("lingua-lsp-probe-{}", std::process::id()));
        install_fake_server(&base.join("server"), "slow-probe");
        let sandbox = Arc::new(FsSandbox::new(&base.join("data")));
        let svc = LspService::new(sandbox, Arc::new(|_, _| {}));
        thread::scope(|scope| {
            let start =
                scope.spawn(|| svc.launch(LspLanguage::Go, &base.join("server"), None, None, 0));
            thread::sleep(Duration::from_millis(400));
            svc.stop(LspLanguage::Go);
            assert_eq!(start.join().unwrap()["kind"], "stopped");
        });
        assert_eq!(svc.status(LspLanguage::Go)["kind"], "stopped");
        assert!(svc.go.slot.lock().unwrap().is_none());
        let _ = fs::remove_dir_all(&base);
    }

    /// Runs in a child process, so the servers are found through a PATH of its own.
    #[cfg(unix)]
    #[test]
    fn languages_start_and_stop_on_their_own_and_restart_keeps_the_project() {
        const CHILD: &str = "LINGUA_TEST_LSP_BASE";
        let name =
            "lsp_ops::tests::languages_start_and_stop_on_their_own_and_restart_keeps_the_project";
        let Ok(base) = env::var(CHILD) else {
            let base = env::temp_dir().join(format!("lingua-lsp-lanes-{}", std::process::id()));
            let _ = fs::remove_dir_all(&base);
            install_fake_server(&base.join("bin/rust-analyzer"), "hang");
            install_fake_server(&base.join("bin/gopls"), "fail-once");
            fs::create_dir_all(base.join("proj")).unwrap();
            let path = format!(
                "{}:{}",
                base.join("bin").display(),
                env::var("PATH").unwrap()
            );
            let output = Command::new(env::current_exe().unwrap())
                .args(["--exact", name])
                .env("PATH", path)
                .env(CHILD, &base)
                .output()
                .unwrap();
            assert!(
                output.status.success(),
                "{}",
                String::from_utf8_lossy(&output.stdout)
            );
            let _ = fs::remove_dir_all(&base);
            return;
        };
        let project = Path::new(&base).join("proj");
        let sandbox = Arc::new(FsSandbox::new(&Path::new(&base).join("data")));
        let (root_id, _) = sandbox.mint_root(&project);
        let svc = &LspService::new(sandbox, Arc::new(|_, _| {}));
        let quick = Duration::from_secs(3);
        thread::scope(|scope| {
            let rust = scope.spawn(|| svc.start(LspLanguage::Rust, &[json!(root_id)]));
            thread::sleep(Duration::from_millis(600));
            let began = std::time::Instant::now();
            assert_eq!(
                svc.start(LspLanguage::Go, &[json!(root_id)])["kind"],
                "startup-failed"
            );
            let restarted = svc.restart(LspLanguage::Go);
            assert_eq!(restarted["kind"], "running", "{restarted}");
            assert!(began.elapsed() < quick, "{:?}", began.elapsed());

            // A stop while the start still waits to publish its project.
            let held = svc.go.requested_root.lock().unwrap();
            let late = scope.spawn(|| svc.start(LspLanguage::Go, &[json!(root_id)]));
            while svc.go.lifecycle.try_lock().is_ok() {
                thread::yield_now();
            }
            svc.stop(LspLanguage::Go);
            drop(held);
            assert_eq!(late.join().unwrap()["kind"], "stopped");
            assert_eq!(svc.restart(LspLanguage::Go)["kind"], "running");

            // One stop cancels the start and the restart ahead of it, and nothing after it.
            let queued = ["start", "restart", "stop", "start"].map(|name| {
                (
                    name,
                    svc.message_arrived(&format!("lsp:go:{name}")).unwrap(),
                )
            });
            let kinds = queued.map(|(name, arrival)| {
                svc.begin_message(arrival);
                let channel = format!("lsp:go:{name}");
                svc.handle_invoke(&channel, &[json!(root_id)])
                    .unwrap()
                    .unwrap()["kind"]
                    .clone()
            });
            assert_eq!(kinds, ["stopped", "stopped", "stopped", "running"]);

            // Switching projects: the new start arrives before the old project is gone.
            let other = project.with_file_name("other");
            fs::create_dir_all(&other).unwrap();
            let (other_id, _) = svc.sandbox.mint_root(&other);
            let arrival = svc.message_arrived("lsp:go:start").unwrap();
            svc.sandbox.revoke_root(&root_id);
            svc.stop_for_root(&root_id);
            assert_eq!(svc.status(LspLanguage::Go)["kind"], "stopped");
            // The other language was still in its handshake for the old project.
            assert_eq!(rust.join().unwrap()["kind"], "stopped");
            svc.begin_message(arrival);
            let switched = svc.start(LspLanguage::Go, &[json!(other_id)]);
            assert_eq!(switched["kind"], "running", "{switched}");
            svc.stop_for_root(&root_id);
            assert_eq!(svc.status(LspLanguage::Go)["kind"], "running");

            let project = other;
            let (hanging_id, _) = svc.sandbox.mint_root(&project);
            let rust = scope.spawn(move || svc.start(LspLanguage::Rust, &[json!(hanging_id)]));
            thread::sleep(Duration::from_millis(600));

            let uri = Url::from_file_path(project.join("main.go"))
                .unwrap()
                .to_string();
            let args = [
                json!("textDocument/hover"),
                json!({ "textDocument": { "uri": uri } }),
            ];
            let reply = svc.handle_invoke("lsp:go:request", &args).unwrap().unwrap();
            assert_eq!(reply["ok"], true, "{reply}");

            let began = std::time::Instant::now();
            svc.stop_all();
            assert_eq!(rust.join().unwrap()["kind"], "stopped");
            assert!(began.elapsed() < quick, "{:?}", began.elapsed());
        });
        for lang in [LspLanguage::Rust, LspLanguage::Go] {
            assert_eq!(svc.status(lang)["kind"], "stopped");
        }
    }

    #[cfg(unix)]
    #[test]
    fn revoking_a_project_stops_its_server_after_another_start_failed() {
        let base = env::temp_dir().join(format!("lingua-lsp-revoke-{}", std::process::id()));
        install_fake_server(&base.join("server"), "normal");
        let sandbox = Arc::new(FsSandbox::new(&base.join("data")));
        let (root_id, _) = sandbox.mint_root(&base);
        let svc = LspService::new(sandbox, Arc::new(|_, _| {}));
        let status = svc.launch(
            LspLanguage::Go,
            &base.join("server"),
            Some(root_id.clone()),
            Some(base.clone()),
            0,
        );
        assert_eq!(status["kind"], "running", "{status}");
        let failed = svc.start(LspLanguage::Go, &[json!("unknown-root")]);
        assert_eq!(failed["kind"], "startup-failed");
        svc.stop_for_root(&root_id);
        assert!(svc.go.slot.lock().unwrap().is_none());
        assert_eq!(svc.status(LspLanguage::Go)["kind"], "stopped");
        let _ = fs::remove_dir_all(&base);
    }
}
