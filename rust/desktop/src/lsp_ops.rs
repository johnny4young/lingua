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
    status: Value,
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
}

pub struct LspService {
    sandbox: Arc<FsSandbox>,
    push: PushSender,
    rust: Arc<Mutex<Option<Arc<ActiveLspProcess>>>>,
    go: Arc<Mutex<Option<Arc<ActiveLspProcess>>>>,
    rust_status: Arc<Mutex<Value>>,
    go_status: Arc<Mutex<Value>>,
    lifecycle_lock: Mutex<()>,
}

impl LspService {
    pub fn new(sandbox: Arc<FsSandbox>, push: PushSender) -> Self {
        Self {
            sandbox,
            push,
            rust: Arc::new(Mutex::new(None)),
            go: Arc::new(Mutex::new(None)),
            rust_status: Arc::new(Mutex::new(
                json!({ "kind": "missing", "reason": "not-started" }),
            )),
            go_status: Arc::new(Mutex::new(json!({ "kind": "unknown" }))),
            lifecycle_lock: Mutex::new(()),
        }
    }

    pub fn stop_all(&self) {
        let _ = self.stop(LspLanguage::Rust);
        let _ = self.stop(LspLanguage::Go);
    }

    pub fn handle_invoke(&self, channel: &str, args: &[Value]) -> Option<Result<Value, String>> {
        match channel {
            "lsp:resolve-target" => Some(Ok(self.resolve_target(args))),
            "lsp:rust:start" => Some(Ok(self.start(LspLanguage::Rust, args))),
            "lsp:rust:restart" => Some(Ok(self.restart(LspLanguage::Rust))),
            "lsp:rust:stop" => Some(Ok(self.stop(LspLanguage::Rust))),
            "lsp:rust:status" => Some(Ok(self.status(LspLanguage::Rust))),
            "lsp:rust:request" => Some(Ok(self.request(LspLanguage::Rust, args))),
            "lsp:go:start" => Some(Ok(self.start(LspLanguage::Go, args))),
            "lsp:go:restart" => Some(Ok(self.restart(LspLanguage::Go))),
            "lsp:go:stop" => Some(Ok(self.stop(LspLanguage::Go))),
            "lsp:go:status" => Some(Ok(self.status(LspLanguage::Go))),
            "lsp:go:request" => Some(Ok(self.request(LspLanguage::Go, args))),
            _ => None,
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
            let matches = self
                .slot(lang)
                .lock()
                .expect("lsp slot mutex")
                .as_ref()
                .is_some_and(|p| p.root_id.as_deref() == Some(root_id));
            if matches {
                let _ = self.stop(lang);
            }
        }
    }

    fn slot(&self, lang: LspLanguage) -> &Arc<Mutex<Option<Arc<ActiveLspProcess>>>> {
        match lang {
            LspLanguage::Rust => &self.rust,
            LspLanguage::Go => &self.go,
        }
    }

    fn status_slot(&self, lang: LspLanguage) -> &Arc<Mutex<Value>> {
        match lang {
            LspLanguage::Rust => &self.rust_status,
            LspLanguage::Go => &self.go_status,
        }
    }

    fn set_status(&self, lang: LspLanguage, status: Value) -> Value {
        *self.status_slot(lang).lock().expect("lsp status mutex") = status.clone();
        (self.push)(lang.status_channel(), status.clone());
        status
    }

    fn status(&self, lang: LspLanguage) -> Value {
        if let Some(proc) = self.slot(lang).lock().expect("lsp slot mutex").as_ref() {
            return proc.status.clone();
        }
        self.status_slot(lang)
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
        let _lifecycle = self.lifecycle_lock.lock().expect("lsp lifecycle mutex");
        let root_id = args
            .first()
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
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

        // Stop any existing server first.
        if let Some(prev) = self.slot(lang).lock().expect("lsp slot mutex").take() {
            prev.stop();
        }

        let env_map = build_runner_env(None, false);
        let version = probe_lsp_version(&bin, lang.version_arg(), &env_map)
            .unwrap_or_else(|| lang.binary_name().to_string());

        let mut cmd = Command::new(&bin);
        cmd.env_clear()
            .envs(&env_map)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        if let Some(dir) = &cwd {
            cmd.current_dir(dir);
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

        let status = json!({
            "kind": "running",
            "version": version,
        });
        let pending: Arc<Mutex<HashMap<u64, mpsc::Sender<Value>>>> =
            Arc::new(Mutex::new(HashMap::new()));
        let stdin_arc = Arc::new(Mutex::new(stdin));
        let proc = Arc::new(ActiveLspProcess {
            root_id,
            stdin: Arc::clone(&stdin_arc),
            child: Arc::new(Mutex::new(child)),
            pending: Arc::clone(&pending),
            next_id: AtomicU64::new(1),
            status: status.clone(),
        });
        *self.slot(lang).lock().expect("lsp slot mutex") = Some(Arc::clone(&proc));

        let slot_ref = Arc::clone(self.slot(lang));
        let status_slot_ref = Arc::clone(self.status_slot(lang));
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
                slot_guard.take();
                drop(slot_guard);
                let stopped = json!({ "kind": "stopped" });
                *status_slot_ref.lock().expect("lsp status mutex") = stopped.clone();
                push(status_channel, stopped);
            }
        });

        self.set_status(lang, status)
    }

    fn restart(&self, lang: LspLanguage) -> Value {
        let prev_root = self
            .slot(lang)
            .lock()
            .expect("lsp slot mutex")
            .as_ref()
            .and_then(|p| p.root_id.clone());
        let args = prev_root
            .map(|r| vec![Value::String(r)])
            .unwrap_or_default();
        self.start(lang, &args)
    }

    fn stop(&self, lang: LspLanguage) -> Value {
        let _lifecycle = self.lifecycle_lock.lock().expect("lsp lifecycle mutex");
        if let Some(prev) = self.slot(lang).lock().expect("lsp slot mutex").take() {
            prev.stop();
        }
        let stopped = json!({ "kind": "stopped" });
        self.set_status(lang, stopped)
    }

    fn request(&self, lang: LspLanguage, args: &[Value]) -> Value {
        let Some(method) = args
            .first()
            .and_then(Value::as_str)
            .filter(|s| ALLOWED_LSP_REQUESTS.contains(s))
        else {
            return json!({ "ok": false, "reason": "unsupported-method" });
        };
        let params = args.get(1).cloned().unwrap_or(Value::Null);
        let Some(proc) = self.slot(lang).lock().expect("lsp slot mutex").clone() else {
            return json!({ "ok": false, "reason": "not-started" });
        };
        if !self.is_lsp_document_uri_allowed(proc.root_id.as_deref(), &params) {
            return json!({ "ok": false, "reason": "request-failed" });
        }

        let id = proc.next_id.fetch_add(1, Ordering::SeqCst);
        let (tx, rx) = mpsc::channel();
        proc.pending.lock().expect("pending mutex").insert(id, tx);

        let payload = json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": method,
            "params": params,
        });
        if write_lsp_frame(&proc.stdin, &payload).is_err() {
            proc.pending.lock().expect("pending mutex").remove(&id);
            return json!({ "ok": false, "reason": "request-failed" });
        }

        match rx.recv_timeout(LSP_REQUEST_TIMEOUT) {
            Ok(reply) => {
                if reply.get("error").is_some() {
                    json!({ "ok": false, "reason": "request-failed" })
                } else {
                    json!({ "ok": true, "data": reply.get("result").cloned().unwrap_or(Value::Null) })
                }
            }
            Err(_) => {
                proc.pending.lock().expect("pending mutex").remove(&id);
                json!({ "ok": false, "reason": "request-failed" })
            }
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
        let Some(proc) = self.slot(lang).lock().expect("lsp slot mutex").clone() else {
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
}
