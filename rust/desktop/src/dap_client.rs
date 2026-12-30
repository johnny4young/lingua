//! Bounded Debug Adapter Protocol (DAP) client and shared session lifecycle for
//! Go (`dlv dap` over loopback TCP) and Rust (`lldb-dap` over stdin/stdout).

use std::collections::{HashMap, HashSet, VecDeque};
use std::fs;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{Shutdown, SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::process::Child;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use serde_json::{Map, Value, json};

use crate::fs_permissions::normalize_lexical_path;
use crate::runners::kill_process_tree;

const MAX_DAP_MESSAGE_BYTES: usize = 1_000_000;
const MAX_DAP_HEADER_BYTES: usize = 16 * 1024;
const MAX_DAP_HEADER_LINES: usize = 64;
const MAX_PENDING_RESPONSES: usize = 64;
const MAX_OUTPUT_BYTES: usize = 1_000_000;
const MAX_VALUE_LENGTH: usize = 4_096;
const MAX_VARIABLES: usize = 100;
const MAX_BUFFERED_TRANSITIONS: usize = 64;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DapTransition {
    Stopped { thread_id: u64, reason: String },
    Finished,
}

#[derive(Default)]
struct DapInbox {
    pending_seqs: HashSet<u64>,
    responses: HashMap<u64, Value>,
    transitions: VecDeque<DapTransition>,
    initialized: bool,
    closed: bool,
    close_reason: Option<String>,
    current_thread_id: Option<u64>,
    pause_generation: u64,
    output: String,
    output_truncated: bool,
    finished: bool,
}

impl DapInbox {
    fn append_output(&mut self, chunk: &str) {
        self.output.push_str(chunk);
        if self.output.len() <= MAX_OUTPUT_BYTES {
            return;
        }
        let excess = self.output.len() - MAX_OUTPUT_BYTES;
        let mut cut = excess;
        while cut < self.output.len() && !self.output.is_char_boundary(cut) {
            cut += 1;
        }
        self.output.drain(..cut);
        self.output_truncated = true;
    }

    fn push_transition(&mut self, transition: DapTransition) {
        if self.transitions.len() >= MAX_BUFFERED_TRANSITIONS {
            self.transitions.pop_front();
        }
        self.transitions.push_back(transition);
    }
}

pub struct DapClient {
    label: &'static str,
    seq: AtomicU64,
    writer: Mutex<Option<Box<dyn Write + Send>>>,
    inbox: Arc<(Mutex<DapInbox>, Condvar)>,
}

/// The reader thread holds a clone of the socket, so dropping the writer alone never closes it.
struct ShutdownOnDrop(TcpStream);

impl Write for ShutdownOnDrop {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        self.0.write(buf)
    }

    fn flush(&mut self) -> std::io::Result<()> {
        self.0.flush()
    }
}

impl Drop for ShutdownOnDrop {
    fn drop(&mut self) {
        let _ = self.0.shutdown(Shutdown::Both);
    }
}

impl DapClient {
    pub fn connect_tcp(
        addr: SocketAddr,
        timeout: Duration,
        label: &'static str,
    ) -> Result<Arc<Self>, String> {
        let stream = TcpStream::connect_timeout(&addr, timeout).map_err(|e| e.to_string())?;
        let reader_stream = stream.try_clone().map_err(|e| e.to_string())?;
        Ok(Self::from_streams(
            Box::new(ShutdownOnDrop(stream)),
            Box::new(reader_stream),
            label,
        ))
    }

    pub fn from_streams(
        writer: Box<dyn Write + Send>,
        reader: Box<dyn Read + Send>,
        label: &'static str,
    ) -> Arc<Self> {
        let inbox = Arc::new((Mutex::new(DapInbox::default()), Condvar::new()));
        let reader_inbox = Arc::clone(&inbox);
        thread::spawn(move || {
            read_dap_loop(reader, label, reader_inbox);
        });
        Arc::new(Self {
            label,
            seq: AtomicU64::new(1),
            writer: Mutex::new(Some(writer)),
            inbox,
        })
    }

    pub fn send_request(&self, command: &str, args: Value) -> Result<u64, String> {
        let seq = self.seq.fetch_add(1, Ordering::SeqCst);
        let payload = json!({
            "seq": seq,
            "type": "request",
            "command": command,
            "arguments": args,
        })
        .to_string();
        if payload.len() > MAX_DAP_MESSAGE_BYTES {
            return Err(format!("{} request exceeded the message limit", self.label));
        }
        let frame = format!("Content-Length: {}\r\n\r\n{}", payload.len(), payload);
        {
            let mut inbox = self.inbox.0.lock().expect("dap inbox mutex");
            inbox.pending_seqs.insert(seq);
        }
        let write_res = {
            let mut guard = self.writer.lock().expect("dap writer mutex");
            match guard.as_mut() {
                Some(writer) => writer
                    .write_all(frame.as_bytes())
                    .and_then(|()| writer.flush())
                    .map_err(|e| e.to_string()),
                None => Err(format!("{} connection is closed", self.label)),
            }
        };
        if let Err(err) = write_res {
            let mut inbox = self.inbox.0.lock().expect("dap inbox mutex");
            inbox.pending_seqs.remove(&seq);
            inbox.responses.remove(&seq);
            return Err(err);
        }
        Ok(seq)
    }

    pub fn wait_response(
        &self,
        seq: u64,
        command: &str,
        timeout: Duration,
    ) -> Result<Value, String> {
        let (lock, cv) = &*self.inbox;
        let deadline = Instant::now() + timeout;
        let mut guard = lock.lock().expect("dap inbox mutex");
        loop {
            if let Some(msg) = guard.responses.remove(&seq) {
                guard.pending_seqs.remove(&seq);
                if msg.get("success").and_then(Value::as_bool) == Some(false) {
                    let err = msg
                        .get("message")
                        .and_then(Value::as_str)
                        .filter(|s| !s.is_empty())
                        .unwrap_or("DAP request failed");
                    return Err(err.to_string());
                }
                return Ok(msg.get("body").cloned().unwrap_or(Value::Null));
            }
            if guard.closed {
                guard.pending_seqs.remove(&seq);
                return Err(guard
                    .close_reason
                    .clone()
                    .unwrap_or_else(|| format!("{} connection closed", self.label)));
            }
            let now = Instant::now();
            if now >= deadline {
                guard.pending_seqs.remove(&seq);
                guard.responses.remove(&seq);
                return Err(format!(
                    "{} {} timed out after {}ms",
                    self.label,
                    command,
                    timeout.as_millis()
                ));
            }
            let (next, _) = cv
                .wait_timeout(guard, deadline - now)
                .expect("dap inbox condvar");
            guard = next;
        }
    }

    pub fn request(&self, command: &str, args: Value, timeout: Duration) -> Result<Value, String> {
        let seq = self.send_request(command, args)?;
        self.wait_response(seq, command, timeout)
    }

    /// Wait for the adapter's `initialized` event while also failing immediately if `launch_seq`
    /// already returned an error (for example macOS denying `debugserver` attach).
    pub fn wait_initialized_or_launch_error(
        &self,
        launch_seq: u64,
        timeout: Duration,
    ) -> Result<(), String> {
        let (lock, cv) = &*self.inbox;
        let deadline = Instant::now() + timeout;
        let mut guard = lock.lock().expect("dap inbox mutex");
        loop {
            if let Some(launch_msg) = guard.responses.get(&launch_seq)
                && launch_msg.get("success").and_then(Value::as_bool) == Some(false)
            {
                guard.pending_seqs.remove(&launch_seq);
                let msg = guard.responses.remove(&launch_seq).unwrap_or(Value::Null);
                let err = msg
                    .get("message")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                    .unwrap_or("DAP launch failed");
                return Err(err.to_string());
            }
            if guard.initialized {
                return Ok(());
            }
            if guard.closed {
                guard.pending_seqs.remove(&launch_seq);
                guard.responses.remove(&launch_seq);
                return Err(guard
                    .close_reason
                    .clone()
                    .unwrap_or_else(|| format!("{} connection closed", self.label)));
            }
            let now = Instant::now();
            if now >= deadline {
                guard.pending_seqs.remove(&launch_seq);
                guard.responses.remove(&launch_seq);
                return Err(format!(
                    "{} initialized event timed out after {}ms",
                    self.label,
                    timeout.as_millis()
                ));
            }
            let (next, _) = cv
                .wait_timeout(guard, deadline - now)
                .expect("dap inbox condvar");
            guard = next;
        }
    }

    pub fn wait_transition(&self, timeout: Duration) -> Result<DapTransition, String> {
        let (lock, cv) = &*self.inbox;
        let deadline = Instant::now() + timeout;
        let mut guard = lock.lock().expect("dap inbox mutex");
        loop {
            if let Some(transition) = guard.transitions.pop_front() {
                return Ok(transition);
            }
            if guard.finished {
                return Ok(DapTransition::Finished);
            }
            if guard.closed {
                return Err(guard
                    .close_reason
                    .clone()
                    .unwrap_or_else(|| format!("{} connection closed", self.label)));
            }
            let now = Instant::now();
            if now >= deadline {
                return Err(format!(
                    "{} transition timed out after {}ms",
                    self.label,
                    timeout.as_millis()
                ));
            }
            let (next, _) = cv
                .wait_timeout(guard, deadline - now)
                .expect("dap inbox condvar");
            guard = next;
        }
    }

    pub fn current_thread_id(&self) -> Option<u64> {
        self.inbox
            .0
            .lock()
            .expect("dap inbox mutex")
            .current_thread_id
    }

    pub fn paused_state(&self) -> (Option<u64>, u64) {
        let guard = self.inbox.0.lock().expect("dap inbox mutex");
        (guard.current_thread_id, guard.pause_generation)
    }

    pub fn clear_current_thread_id(&self) {
        let mut guard = self.inbox.0.lock().expect("dap inbox mutex");
        guard.current_thread_id = None;
        guard.pause_generation = guard.pause_generation.wrapping_add(1);
    }

    pub fn drain_output(&self) -> (String, bool) {
        let mut guard = self.inbox.0.lock().expect("dap inbox mutex");
        let out = std::mem::take(&mut guard.output);
        let truncated = guard.output_truncated;
        guard.output_truncated = false;
        (out.trim().to_string(), truncated)
    }

    pub fn close(&self, reason: Option<String>) {
        // Record the reason first: closing the socket makes the reader thread report its own EOF.
        let (lock, cv) = &*self.inbox;
        {
            let mut guard = lock.lock().expect("dap inbox mutex");
            guard.closed = true;
            guard.current_thread_id = None;
            guard.pause_generation = guard.pause_generation.wrapping_add(1);
            if guard.close_reason.is_none() {
                guard.close_reason = reason;
            }
            cv.notify_all();
        }
        // Non-blocking try_lock avoids deadlocking if another thread is blocked inside write_all.
        if let Ok(mut guard) = self.writer.try_lock() {
            guard.take();
        }
    }
}

fn read_dap_loop(
    reader: Box<dyn Read + Send>,
    label: &'static str,
    inbox: Arc<(Mutex<DapInbox>, Condvar)>,
) {
    let mut buf = BufReader::new(reader);
    loop {
        let content_length = match read_dap_headers(&mut buf, label) {
            Ok(Some(len)) => len,
            Ok(None) => {
                mark_closed(&inbox, format!("{label} connection closed"));
                return;
            }
            Err(err) => {
                mark_closed(&inbox, err);
                return;
            }
        };
        if content_length > MAX_DAP_MESSAGE_BYTES {
            mark_closed(&inbox, format!("{label} sent an oversized frame"));
            return;
        }
        let mut body = vec![0u8; content_length];
        if buf.read_exact(&mut body).is_err() {
            mark_closed(&inbox, format!("{label} connection closed"));
            return;
        }
        let Ok(msg) = serde_json::from_slice::<Value>(&body) else {
            mark_closed(&inbox, format!("{label} sent invalid JSON"));
            return;
        };
        let Some(obj) = msg.as_object() else {
            mark_closed(&inbox, format!("{label} sent non-object DAP message"));
            return;
        };
        let kind = obj.get("type").and_then(Value::as_str).unwrap_or("");
        let (lock, cv) = &*inbox;
        let mut guard = lock.lock().expect("dap inbox mutex");
        match kind {
            "response" => {
                if let Some(req_seq) = obj.get("request_seq").and_then(Value::as_u64)
                    && guard.pending_seqs.contains(&req_seq)
                    && guard.responses.len() < MAX_PENDING_RESPONSES
                {
                    guard.responses.insert(req_seq, msg);
                    cv.notify_all();
                }
            }
            "event" => {
                let event = obj.get("event").and_then(Value::as_str).unwrap_or("");
                let ev_body = obj.get("body").and_then(Value::as_object);
                match event {
                    "initialized" => {
                        guard.initialized = true;
                        cv.notify_all();
                    }
                    "output" => {
                        if let Some(chunk) = ev_body
                            .and_then(|b| b.get("output"))
                            .and_then(Value::as_str)
                        {
                            guard.append_output(chunk);
                        }
                    }
                    "stopped" => {
                        let thread_id = ev_body
                            .and_then(|b| b.get("threadId"))
                            .and_then(Value::as_u64)
                            .unwrap_or(1);
                        let reason = ev_body
                            .and_then(|b| b.get("reason"))
                            .and_then(Value::as_str)
                            .unwrap_or("breakpoint")
                            .to_string();
                        guard.current_thread_id = Some(thread_id);
                        guard.pause_generation = guard.pause_generation.wrapping_add(1);
                        guard.push_transition(DapTransition::Stopped { thread_id, reason });
                        cv.notify_all();
                    }
                    "terminated" | "exited" => {
                        guard.current_thread_id = None;
                        guard.pause_generation = guard.pause_generation.wrapping_add(1);
                        if !guard.finished {
                            guard.finished = true;
                            guard.push_transition(DapTransition::Finished);
                        }
                        cv.notify_all();
                    }
                    _ => {}
                }
            }
            _ => {}
        }
    }
}

fn read_dap_headers<R: BufRead>(
    reader: &mut R,
    label: &'static str,
) -> Result<Option<usize>, String> {
    let mut content_length = None;
    let mut saw_any = false;
    let mut total_bytes = 0usize;
    let mut line_count = 0usize;
    let mut line_buf = Vec::new();
    loop {
        line_buf.clear();
        let remaining = MAX_DAP_HEADER_BYTES.saturating_sub(total_bytes);
        if remaining == 0 {
            return Err(format!("{label} frame headers exceeded limit"));
        }
        let n = reader
            .take((remaining + 1) as u64)
            .read_until(b'\n', &mut line_buf)
            .map_err(|e| e.to_string())?;
        if n == 0 {
            return if saw_any {
                Err(format!("{label} connection closed mid-header"))
            } else {
                Ok(None)
            };
        }
        total_bytes += n;
        if total_bytes > MAX_DAP_HEADER_BYTES {
            return Err(format!("{label} frame headers exceeded limit"));
        }
        line_count += 1;
        if line_count > MAX_DAP_HEADER_LINES {
            return Err(format!("{label} frame headers exceeded line limit"));
        }
        saw_any = true;
        let line = std::str::from_utf8(&line_buf)
            .map_err(|_| format!("{label} sent non-UTF-8 frame header"))?;
        let trimmed = line.trim_end_matches(['\r', '\n']);
        if trimmed.is_empty() {
            return match content_length {
                Some(len) => Ok(Some(len)),
                None => Err(format!("{label} sent an invalid frame header")),
            };
        }
        if let Some((key, val)) = trimmed.split_once(':')
            && key.trim().eq_ignore_ascii_case("content-length")
        {
            if content_length.is_some() {
                return Err(format!("{label} sent duplicate Content-Length header"));
            }
            let parsed = val
                .trim()
                .parse::<usize>()
                .map_err(|_| format!("{label} sent an invalid Content-Length header"))?;
            content_length = Some(parsed);
        }
    }
}

fn mark_closed(inbox: &Arc<(Mutex<DapInbox>, Condvar)>, reason: String) {
    let (lock, cv) = &**inbox;
    let mut guard = lock.lock().expect("dap inbox mutex");
    guard.closed = true;
    guard.current_thread_id = None;
    guard.pause_generation = guard.pause_generation.wrapping_add(1);
    if guard.close_reason.is_none() {
        guard.close_reason = Some(reason);
    }
    cv.notify_all();
}

pub struct NativeDapSessionConfig {
    pub runtime_name: &'static str,
    pub tab_id: String,
    pub root_id: Option<String>,
    pub script_path: PathBuf,
    pub temp_dir: PathBuf,
    pub single_thread_commands: bool,
    pub launch_timeout: Duration,
    pub command_timeout: Duration,
}

pub struct NativeDapSession {
    pub root_id: Option<String>,
    runtime_name: &'static str,
    tab_id: String,
    script_path: PathBuf,
    temp_dir: PathBuf,
    single_thread_commands: bool,
    launch_timeout: Duration,
    command_timeout: Duration,
    client: Arc<DapClient>,
    child: Mutex<Option<Child>>,
    child_pid: Mutex<Option<u32>>,
    breakpoints: Mutex<Vec<u64>>,
    watches: Mutex<Vec<String>>,
    last_pause_reason: Mutex<&'static str>,
    watch_generation: AtomicU64,
    stopped: AtomicBool,
}

impl NativeDapSession {
    pub fn new(
        config: NativeDapSessionConfig,
        client: Arc<DapClient>,
        child: Option<Child>,
        breakpoints: Vec<u64>,
        watches: Vec<String>,
    ) -> Self {
        let pid = child.as_ref().map(Child::id);
        let initial_reason = if breakpoints.is_empty() {
            "step"
        } else {
            "user-breakpoint"
        };
        Self {
            root_id: config.root_id,
            runtime_name: config.runtime_name,
            tab_id: config.tab_id,
            script_path: config.script_path,
            temp_dir: config.temp_dir,
            single_thread_commands: config.single_thread_commands,
            launch_timeout: config.launch_timeout,
            command_timeout: config.command_timeout,
            client,
            child: Mutex::new(child),
            child_pid: Mutex::new(pid),
            breakpoints: Mutex::new(breakpoints),
            watches: Mutex::new(watches),
            last_pause_reason: Mutex::new(initial_reason),
            watch_generation: AtomicU64::new(0),
            stopped: AtomicBool::new(false),
        }
    }

    pub fn runtime_name(&self) -> &'static str {
        self.runtime_name
    }

    pub fn is_paused(&self) -> bool {
        self.client.current_thread_id().is_some()
    }

    pub fn is_stopped(&self) -> bool {
        self.stopped.load(Ordering::SeqCst)
    }

    pub fn has_breakpoints(&self) -> bool {
        !self.breakpoints.lock().expect("dap bp mutex").is_empty()
    }

    pub fn start(
        &self,
        adapter_id: &str,
        mut launch_args: Map<String, Value>,
        entry_function_breakpoint: Option<&str>,
    ) -> Result<DapTransition, String> {
        self.client.request(
            "initialize",
            json!({
                "clientID": "lingua",
                "clientName": "Lingua",
                "adapterID": adapter_id,
                "linesStartAt1": true,
                "columnsStartAt1": true,
                "pathFormat": "path",
                "supportsVariableType": true,
                "supportsVariablePaging": true,
            }),
            self.command_timeout,
        )?;
        self.check_not_stopped()?;

        let bps = self.breakpoints.lock().expect("dap bp mutex").clone();
        if bps.is_empty() && entry_function_breakpoint.is_none() {
            launch_args.insert("stopOnEntry".to_string(), Value::Bool(true));
        }

        let launch_seq = self
            .client
            .send_request("launch", Value::Object(launch_args))?;
        self.client
            .wait_initialized_or_launch_error(launch_seq, self.launch_timeout)?;
        self.check_not_stopped()?;

        if !bps.is_empty() {
            let verified = self.set_breakpoints_on_adapter(&bps)?;
            if verified.is_empty() {
                return Err(format!(
                    "{} did not verify any requested breakpoint",
                    self.runtime_name
                ));
            }
            *self.breakpoints.lock().expect("dap bp mutex") = verified;
        } else if let Some(entry_fn) = entry_function_breakpoint {
            self.client.request(
                "setFunctionBreakpoints",
                json!({ "breakpoints": [{ "name": entry_fn }] }),
                self.command_timeout,
            )?;
        }
        self.check_not_stopped()?;

        self.client
            .request("configurationDone", json!({}), self.command_timeout)?;
        self.check_not_stopped()?;

        self.client
            .wait_response(launch_seq, "launch", self.launch_timeout)?;
        self.check_not_stopped()?;

        self.client.wait_transition(self.launch_timeout)
    }

    pub fn set_breakpoints(&self, lines: Vec<u64>) -> Result<Vec<u64>, String> {
        let verified = self.set_breakpoints_on_adapter(&lines)?;
        if !lines.is_empty() && verified.is_empty() {
            return Err(format!(
                "{} did not verify any requested breakpoint",
                self.runtime_name
            ));
        }
        *self.breakpoints.lock().expect("dap bp mutex") = verified.clone();
        Ok(verified)
    }

    fn set_breakpoints_on_adapter(&self, lines: &[u64]) -> Result<Vec<u64>, String> {
        let name = self
            .script_path
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_else(|| "main".to_string());
        let bp_objs: Vec<Value> = lines.iter().map(|ln| json!({ "line": ln })).collect();
        let body = self.client.request(
            "setBreakpoints",
            json!({
                "source": {
                    "name": name,
                    "path": self.script_path.to_string_lossy(),
                },
                "breakpoints": bp_objs,
                "sourceModified": false,
            }),
            self.command_timeout,
        )?;
        let verified: Vec<u64> = body
            .get("breakpoints")
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter(|b| b.get("verified").and_then(Value::as_bool) == Some(true))
                    .filter_map(|b| b.get("line").and_then(Value::as_u64))
                    .collect()
            })
            .unwrap_or_default();
        Ok(verified)
    }

    pub fn step_command(&self, command: &str) -> Result<DapTransition, String> {
        let Some(thread_id) = self.client.current_thread_id() else {
            return Err(format!("{} debugger is not paused", self.runtime_name));
        };
        self.client.clear_current_thread_id();
        let dap_cmd = match command {
            "continue" => "continue",
            "step-over" => "next",
            "step-into" => "stepIn",
            "step-out" => "stepOut",
            _ => return Err("Invalid step command".to_string()),
        };
        let mut args = Map::new();
        args.insert("threadId".to_string(), json!(thread_id));
        if self.single_thread_commands {
            args.insert("singleThread".to_string(), Value::Bool(true));
        }
        self.client
            .request(dap_cmd, Value::Object(args), self.command_timeout)?;
        self.client.wait_transition(self.command_timeout)
    }

    /// Updates watches. Returns `Ok(None)` when running or when superseded by a newer pause/watch
    /// generation (caller responds with `{ kind: "synced" }`), or `Ok(Some(frame))` when paused.
    pub fn sync_watches(&self, watches: Vec<String>) -> Result<Option<Value>, String> {
        *self.watches.lock().expect("dap watches mutex") = watches;
        let my_watch_gen = self.watch_generation.fetch_add(1, Ordering::SeqCst) + 1;
        let (thread_id, pause_gen) = self.client.paused_state();
        if thread_id.is_none() {
            return Ok(None);
        }
        let reason = *self.last_pause_reason.lock().expect("dap reason mutex");
        match self.inspect(reason) {
            Ok(frame) => {
                let (now_thread, now_pause_gen) = self.client.paused_state();
                if now_thread.is_none()
                    || now_pause_gen != pause_gen
                    || self.watch_generation.load(Ordering::SeqCst) != my_watch_gen
                {
                    return Ok(None);
                }
                Ok(Some(frame))
            }
            Err(err) => {
                let (now_thread, now_pause_gen) = self.client.paused_state();
                if now_thread.is_none()
                    || now_pause_gen != pause_gen
                    || self.watch_generation.load(Ordering::SeqCst) != my_watch_gen
                {
                    return Ok(None);
                }
                Err(err)
            }
        }
    }

    pub fn inspect(&self, reason: &'static str) -> Result<Value, String> {
        *self.last_pause_reason.lock().expect("dap reason mutex") = reason;
        let Some(thread_id) = self.client.current_thread_id() else {
            return Err(format!("{} debugger is not paused", self.runtime_name));
        };
        let stack_body = self.client.request(
            "stackTrace",
            json!({
                "threadId": thread_id,
                "startFrame": 0,
                "levels": 50,
            }),
            self.command_timeout,
        )?;
        let all_frames = stack_body
            .get("stackFrames")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();

        let source_frames: Vec<&Value> = all_frames
            .iter()
            .filter(|f| {
                f.get("source")
                    .and_then(|s| s.get("path"))
                    .and_then(Value::as_str)
                    .is_some_and(|p| same_source_path(p, &self.script_path))
            })
            .collect();
        let in_source = !source_frames.is_empty();
        let visible_frames: Vec<&Value> = if in_source {
            source_frames
        } else {
            all_frames.iter().take(10).collect()
        };
        let Some(active) = visible_frames.first() else {
            return Err(format!(
                "{} did not return a stack frame",
                self.runtime_name
            ));
        };
        let frame_id = active.get("id").and_then(Value::as_u64).unwrap_or(0);
        let active_line = if in_source {
            active.get("line").and_then(Value::as_u64).unwrap_or(0)
        } else {
            0
        };

        let scopes_body = self.client.request(
            "scopes",
            json!({ "frameId": frame_id }),
            self.command_timeout,
        )?;
        let mut locals = Map::new();
        let mut remaining = MAX_VARIABLES;
        for scope in scopes_body
            .get("scopes")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
        {
            if remaining == 0 {
                break;
            }
            if scope.get("expensive").and_then(Value::as_bool) == Some(true) {
                continue;
            }
            let hint = scope
                .get("presentationHint")
                .and_then(Value::as_str)
                .or_else(|| scope.get("name").and_then(Value::as_str))
                .unwrap_or("")
                .to_ascii_lowercase();
            if hint != "locals" && hint != "arguments" {
                continue;
            }
            let Some(var_ref) = scope.get("variablesReference").and_then(Value::as_u64) else {
                continue;
            };
            if var_ref == 0 {
                continue;
            }
            if let Ok(vars_body) = self.client.request(
                "variables",
                json!({
                    "variablesReference": var_ref,
                    "start": 0,
                    "count": remaining,
                }),
                self.command_timeout,
            ) {
                for var in vars_body
                    .get("variables")
                    .and_then(Value::as_array)
                    .into_iter()
                    .flatten()
                {
                    let name = var.get("name").and_then(Value::as_str).unwrap_or("");
                    if name.is_empty() || locals.contains_key(name) {
                        continue;
                    }
                    let val_str = var.get("value").and_then(Value::as_str).unwrap_or("");
                    locals.insert(
                        name.to_string(),
                        Value::String(clip_utf8(val_str, MAX_VALUE_LENGTH)),
                    );
                    remaining -= 1;
                    if remaining == 0 {
                        break;
                    }
                }
            }
        }

        let watches = self.watches.lock().expect("dap watches mutex").clone();
        let mut watch_results = Map::new();
        for expr in watches {
            match self.client.request(
                "evaluate",
                json!({
                    "expression": expr,
                    "frameId": frame_id,
                    "context": "watch",
                }),
                self.command_timeout,
            ) {
                Ok(eval_body) => {
                    let result = eval_body
                        .get("result")
                        .and_then(Value::as_str)
                        .unwrap_or("");
                    watch_results.insert(
                        expr,
                        json!({ "value": clip_utf8(result, MAX_VALUE_LENGTH) }),
                    );
                }
                Err(err) => {
                    watch_results
                        .insert(expr, json!({ "error": clip_utf8(&err, MAX_VALUE_LENGTH) }));
                }
            }
        }

        let call_stack: Vec<Value> = visible_frames
            .iter()
            .map(|f| {
                let fn_name = f
                    .get("name")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                    .unwrap_or("<anonymous>");
                let ln = f.get("line").and_then(Value::as_u64).unwrap_or(0);
                json!({ "functionName": fn_name, "line": ln })
            })
            .collect();

        Ok(json!({
            "tabId": self.tab_id,
            "line": active_line,
            "reason": reason,
            "locals": locals,
            "callStack": call_stack,
            "watchResults": watch_results,
        }))
    }

    pub fn drain_output(&self) -> (String, bool) {
        self.client.drain_output()
    }

    pub fn force_kill(&self) {
        self.stopped.store(true, Ordering::SeqCst);
        if let Some(pid) = self.child_pid.lock().expect("dap pid mutex").take() {
            kill_process_tree(pid);
        }
        self.client
            .close(Some(format!("{} debugger stopped", self.runtime_name)));
    }

    pub fn terminate(&self) {
        self.force_kill();
        if let Some(mut child) = self.child.lock().expect("dap child mutex").take() {
            let _ = child.kill();
            let _ = child.wait();
        }
        if !self.temp_dir.as_os_str().is_empty() {
            let _ = fs::remove_dir_all(&self.temp_dir);
        }
    }

    fn check_not_stopped(&self) -> Result<(), String> {
        if self.is_stopped() {
            Err(format!("{} debugger stopped", self.runtime_name))
        } else {
            Ok(())
        }
    }
}

impl Drop for NativeDapSession {
    fn drop(&mut self) {
        self.terminate();
    }
}

fn same_source_path(left: &str, right: &Path) -> bool {
    let a = normalize_lexical_path(Path::new(left));
    let b = normalize_lexical_path(right);
    if cfg!(any(target_os = "windows", target_os = "macos")) {
        a.to_string_lossy()
            .eq_ignore_ascii_case(&b.to_string_lossy())
    } else {
        a == b
    }
}

fn clip_utf8(s: &str, max_chars: usize) -> String {
    if s.chars().count() <= max_chars {
        s.to_string()
    } else {
        s.chars().take(max_chars).collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::TcpListener;

    fn write_dap_frame<W: Write>(writer: &mut W, msg: &Value) {
        let payload = msg.to_string();
        let frame = format!("Content-Length: {}\r\n\r\n{}", payload.len(), payload);
        writer.write_all(frame.as_bytes()).unwrap();
        writer.flush().unwrap();
    }

    fn read_dap_frame<R: BufRead>(reader: &mut R) -> Option<Value> {
        let len = read_dap_headers(reader, "mock").ok()??;
        let mut body = vec![0u8; len];
        reader.read_exact(&mut body).ok()?;
        serde_json::from_slice(&body).ok()
    }

    #[test]
    fn tcp_dap_session_steps_inspects_watches_and_drains_output() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let script = std::env::temp_dir().join("lingua-mock-go").join("main.go");
        let server_script = script.clone();

        let server = thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut reader = BufReader::new(stream.try_clone().unwrap());
            let mut seq = 1u64;
            let mut next_seq = || {
                let s = seq;
                seq += 1;
                s
            };
            let mut launch_req_seq = None;
            let mut step = 0u32;

            while let Some(req) = read_dap_frame(&mut reader) {
                let req_seq = req["seq"].as_u64().unwrap();
                let cmd = req["command"].as_str().unwrap_or("");
                match cmd {
                    "initialize" => {
                        write_dap_frame(
                            &mut stream,
                            &json!({ "seq": next_seq(), "type": "response", "request_seq": req_seq, "command": cmd, "success": true, "body": {} }),
                        );
                    }
                    "launch" => {
                        launch_req_seq = Some(req_seq);
                        write_dap_frame(
                            &mut stream,
                            &json!({ "seq": next_seq(), "type": "event", "event": "initialized" }),
                        );
                    }
                    "setBreakpoints" => {
                        let bps: Vec<Value> = req["arguments"]["breakpoints"]
                            .as_array()
                            .unwrap()
                            .iter()
                            .map(|b| json!({ "verified": true, "line": b["line"] }))
                            .collect();
                        write_dap_frame(
                            &mut stream,
                            &json!({ "seq": next_seq(), "type": "response", "request_seq": req_seq, "command": cmd, "success": true, "body": { "breakpoints": bps } }),
                        );
                    }
                    "configurationDone" => {
                        write_dap_frame(
                            &mut stream,
                            &json!({ "seq": next_seq(), "type": "response", "request_seq": req_seq, "command": cmd, "success": true }),
                        );
                        if let Some(lseq) = launch_req_seq.take() {
                            write_dap_frame(
                                &mut stream,
                                &json!({ "seq": next_seq(), "type": "response", "request_seq": lseq, "command": "launch", "success": true }),
                            );
                        }
                        write_dap_frame(
                            &mut stream,
                            &json!({ "seq": next_seq(), "type": "event", "event": "output", "body": { "output": "boot\n" } }),
                        );
                        write_dap_frame(
                            &mut stream,
                            &json!({ "seq": next_seq(), "type": "event", "event": "stopped", "body": { "threadId": 7, "reason": "breakpoint" } }),
                        );
                    }
                    "stackTrace" => {
                        let line = if step == 0 { 5 } else { 6 };
                        write_dap_frame(
                            &mut stream,
                            &json!({
                                "seq": next_seq(),
                                "type": "response",
                                "request_seq": req_seq,
                                "command": cmd,
                                "success": true,
                                "body": {
                                    "stackFrames": [{
                                        "id": 100 + step,
                                        "name": "main.main",
                                        "line": line,
                                        "source": { "path": server_script.to_string_lossy() }
                                    }]
                                }
                            }),
                        );
                    }
                    "scopes" => {
                        write_dap_frame(
                            &mut stream,
                            &json!({
                                "seq": next_seq(),
                                "type": "response",
                                "request_seq": req_seq,
                                "command": cmd,
                                "success": true,
                                "body": {
                                    "scopes": [{ "name": "Locals", "presentationHint": "locals", "variablesReference": 11 }]
                                }
                            }),
                        );
                    }
                    "variables" => {
                        let val = if step == 0 { "41" } else { "42" };
                        write_dap_frame(
                            &mut stream,
                            &json!({
                                "seq": next_seq(),
                                "type": "response",
                                "request_seq": req_seq,
                                "command": cmd,
                                "success": true,
                                "body": { "variables": [{ "name": "answer", "value": val }] }
                            }),
                        );
                    }
                    "evaluate" => {
                        let expr = req["arguments"]["expression"].as_str().unwrap_or("");
                        if expr == "bad_expr" {
                            write_dap_frame(
                                &mut stream,
                                &json!({ "seq": next_seq(), "type": "response", "request_seq": req_seq, "command": cmd, "success": false, "message": "undefined symbol" }),
                            );
                        } else {
                            write_dap_frame(
                                &mut stream,
                                &json!({ "seq": next_seq(), "type": "response", "request_seq": req_seq, "command": cmd, "success": true, "body": { "result": "84" } }),
                            );
                        }
                    }
                    "next" => {
                        step += 1;
                        write_dap_frame(
                            &mut stream,
                            &json!({ "seq": next_seq(), "type": "response", "request_seq": req_seq, "command": cmd, "success": true }),
                        );
                        write_dap_frame(
                            &mut stream,
                            &json!({ "seq": next_seq(), "type": "event", "event": "output", "body": { "output": "stepped\n" } }),
                        );
                        write_dap_frame(
                            &mut stream,
                            &json!({ "seq": next_seq(), "type": "event", "event": "stopped", "body": { "threadId": 7, "reason": "step" } }),
                        );
                    }
                    "continue" => {
                        write_dap_frame(
                            &mut stream,
                            &json!({ "seq": next_seq(), "type": "response", "request_seq": req_seq, "command": cmd, "success": true }),
                        );
                        write_dap_frame(
                            &mut stream,
                            &json!({ "seq": next_seq(), "type": "event", "event": "output", "body": { "output": "done\n" } }),
                        );
                        write_dap_frame(
                            &mut stream,
                            &json!({ "seq": next_seq(), "type": "event", "event": "terminated" }),
                        );
                        break;
                    }
                    _ => break,
                }
            }
        });

        let client = DapClient::connect_tcp(addr, Duration::from_secs(2), "Mock Go DAP").unwrap();
        let session = NativeDapSession::new(
            NativeDapSessionConfig {
                runtime_name: "Go",
                tab_id: "tab-go".to_string(),
                root_id: None,
                script_path: script,
                temp_dir: PathBuf::new(),
                single_thread_commands: true,
                launch_timeout: Duration::from_secs(5),
                command_timeout: Duration::from_secs(5),
            },
            client,
            None,
            vec![5],
            vec!["answer * 2".to_string(), "bad_expr".to_string()],
        );

        let t0 = session
            .start("go", Map::new(), Some("main.main"))
            .expect("start");
        assert!(matches!(t0, DapTransition::Stopped { thread_id: 7, .. }));
        let frame0 = session.inspect("user-breakpoint").expect("inspect0");
        assert_eq!(frame0["line"], 5);
        assert_eq!(frame0["locals"]["answer"], "41");
        assert_eq!(frame0["watchResults"]["answer * 2"]["value"], "84");
        assert_eq!(
            frame0["watchResults"]["bad_expr"]["error"],
            "undefined symbol"
        );
        assert_eq!(session.drain_output().0, "boot");

        let verified = session.set_breakpoints(vec![5, 6]).expect("sync bps");
        assert_eq!(verified, vec![5, 6]);

        let t1 = session.step_command("step-over").expect("step-over");
        assert!(matches!(t1, DapTransition::Stopped { .. }));
        let frame1 = session.inspect("step").expect("inspect1");
        assert_eq!(frame1["line"], 6);
        assert_eq!(frame1["locals"]["answer"], "42");
        assert_eq!(session.drain_output().0, "stepped");

        let t2 = session.step_command("continue").expect("continue");
        assert_eq!(t2, DapTransition::Finished);
        assert_eq!(session.drain_output().0, "done");

        server.join().unwrap();
    }

    #[test]
    fn immediate_launch_failure_surfaces_before_initialized_timeout() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();

        let server = thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut reader = BufReader::new(stream.try_clone().unwrap());
            while let Some(req) = read_dap_frame(&mut reader) {
                let req_seq = req["seq"].as_u64().unwrap();
                let cmd = req["command"].as_str().unwrap_or("");
                if cmd == "initialize" {
                    write_dap_frame(
                        &mut stream,
                        &json!({ "seq": 1, "type": "response", "request_seq": req_seq, "command": cmd, "success": true, "body": {} }),
                    );
                } else if cmd == "launch" {
                    write_dap_frame(
                        &mut stream,
                        &json!({ "seq": 2, "type": "response", "request_seq": req_seq, "command": cmd, "success": false, "message": "not allowed to attach" }),
                    );
                    break;
                }
            }
        });

        let client = DapClient::connect_tcp(addr, Duration::from_secs(2), "Mock LLDB").unwrap();
        let session = NativeDapSession::new(
            NativeDapSessionConfig {
                runtime_name: "Rust",
                tab_id: "tab-rs".to_string(),
                root_id: None,
                script_path: std::env::temp_dir().join("lingua-mock-rs").join("main.rs"),
                temp_dir: PathBuf::new(),
                single_thread_commands: false,
                launch_timeout: Duration::from_secs(10),
                command_timeout: Duration::from_secs(5),
            },
            client,
            None,
            vec![1],
            vec![],
        );

        let started = Instant::now();
        let err = session
            .start("lldb", Map::new(), Some("lingua_debug::main"))
            .unwrap_err();
        assert!(err.contains("not allowed to attach"), "{err}");
        assert!(started.elapsed() < Duration::from_secs(2));

        server.join().unwrap();
    }

    #[test]
    fn stdio_dap_session_handles_external_frames_and_force_kill() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let script = std::env::temp_dir().join("lingua-mock-rs").join("main.rs");

        let server = thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut reader = BufReader::new(stream.try_clone().unwrap());
            let mut seq = 1u64;
            let mut next_seq = || {
                let s = seq;
                seq += 1;
                s
            };
            let mut launch_req_seq = None;

            while let Some(req) = read_dap_frame(&mut reader) {
                let req_seq = req["seq"].as_u64().unwrap();
                let cmd = req["command"].as_str().unwrap_or("");
                match cmd {
                    "initialize" => {
                        write_dap_frame(
                            &mut stream,
                            &json!({ "seq": next_seq(), "type": "response", "request_seq": req_seq, "command": cmd, "success": true, "body": {} }),
                        );
                    }
                    "launch" => {
                        launch_req_seq = Some(req_seq);
                        write_dap_frame(
                            &mut stream,
                            &json!({ "seq": next_seq(), "type": "event", "event": "initialized" }),
                        );
                    }
                    "setFunctionBreakpoints" => {
                        write_dap_frame(
                            &mut stream,
                            &json!({ "seq": next_seq(), "type": "response", "request_seq": req_seq, "command": cmd, "success": true, "body": { "breakpoints": [{ "verified": true }] } }),
                        );
                    }
                    "configurationDone" => {
                        write_dap_frame(
                            &mut stream,
                            &json!({ "seq": next_seq(), "type": "response", "request_seq": req_seq, "command": cmd, "success": true }),
                        );
                        if let Some(lseq) = launch_req_seq.take() {
                            write_dap_frame(
                                &mut stream,
                                &json!({ "seq": next_seq(), "type": "response", "request_seq": lseq, "command": "launch", "success": true }),
                            );
                        }
                        write_dap_frame(
                            &mut stream,
                            &json!({ "seq": next_seq(), "type": "event", "event": "stopped", "body": { "threadId": 1, "reason": "entry" } }),
                        );
                    }
                    "stackTrace" => {
                        // Return only stdlib frames to verify external-frame fallback keeps line: 0.
                        write_dap_frame(
                            &mut stream,
                            &json!({
                                "seq": next_seq(),
                                "type": "response",
                                "request_seq": req_seq,
                                "command": cmd,
                                "success": true,
                                "body": {
                                    "stackFrames": [{
                                        "id": 9,
                                        "name": "std::rt::lang_start",
                                        "line": 177,
                                        "source": { "path": "/rustc/library/std/src/rt.rs" }
                                    }]
                                }
                            }),
                        );
                    }
                    "scopes" => {
                        write_dap_frame(
                            &mut stream,
                            &json!({ "seq": next_seq(), "type": "response", "request_seq": req_seq, "command": cmd, "success": true, "body": { "scopes": [] } }),
                        );
                    }
                    "continue" => {
                        write_dap_frame(
                            &mut stream,
                            &json!({ "seq": next_seq(), "type": "response", "request_seq": req_seq, "command": cmd, "success": true }),
                        );
                        // Stall until client disconnects via force_kill.
                    }
                    "disconnect" => break,
                    _ => break,
                }
            }
        });

        let stream = TcpStream::connect(addr).unwrap();
        let reader_stream = stream.try_clone().unwrap();
        let client = DapClient::from_streams(
            Box::new(ShutdownOnDrop(stream)),
            Box::new(reader_stream),
            "Mock Stdio LLDB",
        );
        let session = Arc::new(NativeDapSession::new(
            NativeDapSessionConfig {
                runtime_name: "Rust",
                tab_id: "tab-rs".to_string(),
                root_id: None,
                script_path: script,
                temp_dir: PathBuf::new(),
                single_thread_commands: false,
                launch_timeout: Duration::from_secs(5),
                command_timeout: Duration::from_secs(5),
            },
            client,
            None,
            vec![],
            vec![],
        ));

        let t0 = session
            .start("lldb", Map::new(), Some("lingua_debug::main"))
            .expect("start");
        assert!(matches!(t0, DapTransition::Stopped { thread_id: 1, .. }));
        let frame = session.inspect("step").expect("inspect");
        assert_eq!(frame["line"], 0);
        assert_eq!(frame["callStack"][0]["functionName"], "std::rt::lang_start");

        let bg_session = Arc::clone(&session);
        let handle = thread::spawn(move || bg_session.step_command("continue"));
        thread::sleep(Duration::from_millis(80));
        session.force_kill();
        let step_res = handle.join().unwrap();
        assert!(
            step_res
                .as_ref()
                .is_err_and(|e| e.contains("Rust debugger stopped")),
            "{step_res:?}"
        );
        assert!(session.is_stopped());

        server.join().unwrap();
    }

    #[test]
    fn malformed_frame_and_unexpected_eof_return_error_instead_of_finished() {
        // Malformed JSON after continue must surface an Err, never Ok(Finished).
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let server = thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut reader = BufReader::new(stream.try_clone().unwrap());
            if let Some(req) = read_dap_frame(&mut reader) {
                let req_seq = req["seq"].as_u64().unwrap();
                write_dap_frame(
                    &mut stream,
                    &json!({ "seq": 1, "type": "response", "request_seq": req_seq, "command": "initialize", "success": true, "body": {} }),
                );
                let _ = stream.write_all(b"Content-Length: 5\r\n\r\n{bad!");
                let _ = stream.flush();
            }
        });
        let client = DapClient::connect_tcp(addr, Duration::from_secs(2), "Mock").unwrap();
        let _ = client
            .request("initialize", json!({}), Duration::from_secs(2))
            .unwrap();
        let err = client.wait_transition(Duration::from_secs(2)).unwrap_err();
        assert!(err.contains("invalid JSON"), "{err}");
        server.join().unwrap();

        // Unexpected EOF before terminated/exited also returns Err.
        let listener2 = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr2 = listener2.local_addr().unwrap();
        let server2 = thread::spawn(move || {
            let (stream, _) = listener2.accept().unwrap();
            drop(stream);
        });
        let client2 = DapClient::connect_tcp(addr2, Duration::from_secs(2), "Mock").unwrap();
        let err2 = client2.wait_transition(Duration::from_secs(2)).unwrap_err();
        assert!(err2.contains("closed"), "{err2}");
        server2.join().unwrap();
    }

    #[test]
    fn headers_reject_oversized_and_duplicate_content_length() {
        let huge = format!("X-Pad: {}\r\n\r\n", "a".repeat(MAX_DAP_HEADER_BYTES + 10));
        let mut cursor = std::io::Cursor::new(huge.into_bytes());
        let err = read_dap_headers(&mut cursor, "Mock").unwrap_err();
        assert!(err.contains("exceeded limit"), "{err}");

        let dup = b"Content-Length: 2\r\nContent-Length: 2\r\n\r\n{}";
        let mut cursor2 = std::io::Cursor::new(dup.as_slice());
        let err2 = read_dap_headers(&mut cursor2, "Mock").unwrap_err();
        assert!(err2.contains("duplicate"), "{err2}");
    }

    #[test]
    fn launch_timeout_includes_command_name_and_sync_watches_when_running_returns_none() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let server = thread::spawn(move || {
            let (_stream, _) = listener.accept().unwrap();
            thread::sleep(Duration::from_millis(250));
        });
        let client = DapClient::connect_tcp(addr, Duration::from_secs(2), "Mock LLDB").unwrap();
        let seq = client.send_request("launch", json!({})).unwrap();
        let err = client
            .wait_response(seq, "launch", Duration::from_millis(40))
            .unwrap_err();
        assert!(err.contains("launch timed out"), "{err}");

        let session = NativeDapSession::new(
            NativeDapSessionConfig {
                runtime_name: "Rust",
                tab_id: "tab-1".to_string(),
                root_id: None,
                script_path: PathBuf::from("main.rs"),
                temp_dir: PathBuf::new(),
                single_thread_commands: false,
                launch_timeout: Duration::from_secs(2),
                command_timeout: Duration::from_secs(2),
            },
            client,
            None,
            vec![],
            vec![],
        );
        // Not paused -> sync_watches stores watches and returns Ok(None) (kind: synced).
        assert_eq!(session.sync_watches(vec!["x".to_string()]), Ok(None));

        server.join().unwrap();
    }

    #[test]
    fn set_breakpoints_rejects_unverified_and_stores_only_verified_lines() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let server = thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut reader = BufReader::new(stream.try_clone().unwrap());
            let mut call = 0u32;
            while let Some(req) = read_dap_frame(&mut reader) {
                let req_seq = req["seq"].as_u64().unwrap();
                call += 1;
                let bps = if call == 1 {
                    json!([{ "verified": false, "line": 99 }])
                } else {
                    json!([{ "verified": true, "line": 5 }, { "verified": false, "line": 99 }])
                };
                write_dap_frame(
                    &mut stream,
                    &json!({ "seq": call, "type": "response", "request_seq": req_seq, "command": "setBreakpoints", "success": true, "body": { "breakpoints": bps } }),
                );
                if call == 2 {
                    break;
                }
            }
        });
        let client = DapClient::connect_tcp(addr, Duration::from_secs(2), "Mock Go").unwrap();
        let session = NativeDapSession::new(
            NativeDapSessionConfig {
                runtime_name: "Go",
                tab_id: "tab-1".to_string(),
                root_id: None,
                script_path: PathBuf::from("main.go"),
                temp_dir: PathBuf::new(),
                single_thread_commands: true,
                launch_timeout: Duration::from_secs(2),
                command_timeout: Duration::from_secs(2),
            },
            client,
            None,
            vec![],
            vec![],
        );

        let err = session.set_breakpoints(vec![99]).unwrap_err();
        assert!(err.contains("did not verify"), "{err}");
        assert!(!session.has_breakpoints());

        let verified = session.set_breakpoints(vec![5, 99]).unwrap();
        assert_eq!(verified, vec![5]);
        assert!(session.has_breakpoints());

        server.join().unwrap();
    }
}
