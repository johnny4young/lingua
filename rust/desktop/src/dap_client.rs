//! Bounded Debug Adapter Protocol (DAP) client and shared session lifecycle for
//! Go (`dlv dap` over loopback TCP) and Rust (`lldb-dap` over stdin/stdout).

use std::collections::{HashMap, HashSet, VecDeque};
use std::fs;
use std::io::{BufRead, BufReader, PipeWriter, Read, Write};
use std::net::{Shutdown, SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex, mpsc};
use std::thread;
use std::time::{Duration, Instant};

use serde_json::{Map, Value, json};

use crate::fs_permissions::normalize_lexical_path;
use crate::ipc::generate_uuid_v4;
use crate::runners::kill_process_tree;

const MAX_DAP_MESSAGE_BYTES: usize = 1_000_000;
const MAX_DAP_HEADER_BYTES: usize = 16 * 1024;
const MAX_DAP_HEADER_LINES: usize = 64;
const MAX_PENDING_RESPONSES: usize = 64;
const MAX_OUTPUT_BYTES: usize = 1_000_000;
const MAX_VALUE_LENGTH: usize = 4_096;
const MAX_VARIABLES: usize = 100;
const MAX_BUFFERED_TRANSITIONS: usize = 64;
const KILL_GRACE: Duration = Duration::from_millis(1_500);
const MARKER_TIMEOUT: Duration = Duration::from_secs(5);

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
    debuggee_pid: Option<u32>,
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

    fn request_frame(&self, command: &str, args: Value) -> Result<(u64, String), String> {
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
        Ok((seq, frame))
    }

    pub fn send_request(&self, command: &str, args: Value) -> Result<u64, String> {
        let (seq, frame) = self.request_frame(command, args)?;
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
        self.wait_reply(seq, command, timeout)?
    }

    /// `Ok(Err(_))` is a refusal from the adapter; `Err(_)` means that no answer arrived.
    fn wait_reply(
        &self,
        seq: u64,
        command: &str,
        timeout: Duration,
    ) -> Result<Result<Value, String>, String> {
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
                    return Ok(Err(err.to_string()));
                }
                return Ok(Ok(msg.get("body").cloned().unwrap_or(Value::Null)));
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

    /// Has no limit, since the program decides how long it runs; `close` ends the wait.
    pub fn wait_transition(&self) -> Result<DapTransition, String> {
        let (lock, cv) = &*self.inbox;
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
            guard = cv.wait(guard).expect("dap inbox condvar");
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

    /// The program being debugged, until the adapter reports its end.
    fn take_debuggee_pid(&self) -> Option<u32> {
        self.inbox
            .0
            .lock()
            .expect("dap inbox mutex")
            .debuggee_pid
            .take()
    }

    pub fn drain_output(&self) -> (String, bool) {
        let mut guard = self.inbox.0.lock().expect("dap inbox mutex");
        let out = std::mem::take(&mut guard.output);
        let truncated = guard.output_truncated;
        guard.output_truncated = false;
        (out.trim().to_string(), truncated)
    }

    /// Returns the writer when it is idle, so the caller can still ask the adapter to exit.
    /// Dropping the writer closes the connection.
    pub fn close(&self, reason: Option<String>) -> Option<Box<dyn Write + Send>> {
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
        self.writer
            .try_lock()
            .ok()
            .and_then(|mut guard| guard.take())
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
                    "process" => {
                        guard.debuggee_pid = ev_body.and_then(local_debuggee_pid);
                    }
                    "terminated" | "exited" => {
                        guard.current_thread_id = None;
                        guard.debuggee_pid = None;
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

/// Ids 0 and 1 are refused: signalling group 0 or -1 would reach far more than the program.
fn local_debuggee_pid(body: &Map<String, Value>) -> Option<u32> {
    if body.get("isLocalProcess").and_then(Value::as_bool) == Some(false) {
        return None;
    }
    body.get("systemProcessId")
        .and_then(Value::as_u64)
        .and_then(|pid| i32::try_from(pid).ok())
        .filter(|pid| *pid > 1)
        .map(i32::cast_unsigned)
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
    // After a deliberate close, `force_kill` owns the program. Otherwise it ends now, because its
    // id can belong to another process by the time of a later stop.
    let orphan = if guard.closed {
        None
    } else {
        guard.debuggee_pid.take()
    };
    guard.closed = true;
    guard.current_thread_id = None;
    guard.pause_generation = guard.pause_generation.wrapping_add(1);
    if guard.close_reason.is_none() {
        guard.close_reason = Some(reason);
    }
    cv.notify_all();
    drop(guard);
    if let Some(pid) = orphan {
        kill_process_tree(pid);
    }
}

/// Streams that an adapter shares with the program it starts.
///
/// A background process can hold them open after the program ends, so a reader never waits for
/// their end: it writes a marker of its own and takes everything that came before it.
pub struct ProgramOutput {
    writer: PipeWriter,
    marker: Vec<u8>,
    received: Arc<(Mutex<Received>, Condvar)>,
}

#[derive(Default)]
struct Received {
    bytes: Vec<u8>,
    /// What came before the markers already seen, out of reach of the trimming.
    completed: Vec<u8>,
    markers_sent: u64,
    markers_seen: u64,
    truncated: bool,
}

impl Received {
    fn push(&mut self, chunk: &[u8], marker: &[u8]) {
        // Only the new bytes can finish a marker.
        let mut from = (self.bytes.len() + 1).saturating_sub(marker.len());
        self.bytes.extend_from_slice(chunk);
        while let Some(at) = self.bytes[from..]
            .windows(marker.len())
            .position(|part| part == marker)
        {
            let rest = self.bytes.split_off(from + at + marker.len());
            self.bytes.truncate(from + at);
            self.completed.append(&mut self.bytes);
            self.bytes = rest;
            self.markers_seen += 1;
            from = 0;
        }
        // Trimming at twice the limit avoids moving the whole buffer for every chunk.
        if self.bytes.len() > MAX_OUTPUT_BYTES * 2 {
            let excess = self.bytes.len() - MAX_OUTPUT_BYTES;
            self.bytes.drain(..excess);
            self.truncated = true;
        }
    }
}

impl ProgramOutput {
    pub fn open() -> std::io::Result<Self> {
        let (mut reader, writer) = std::io::pipe()?;
        let received = Arc::new((Mutex::new(Received::default()), Condvar::new()));
        let marker = format!("\0{}\0", generate_uuid_v4()).into_bytes();
        let sink = Arc::clone(&received);
        let sink_marker = marker.clone();
        thread::spawn(move || {
            let mut chunk = [0u8; 8192];
            while let Ok(n @ 1..) = reader.read(&mut chunk) {
                sink.0
                    .lock()
                    .expect("program output mutex")
                    .push(&chunk[..n], &sink_marker);
                sink.1.notify_all();
            }
        });
        Ok(Self {
            writer,
            marker,
            received,
        })
    }

    pub fn stdio(&self) -> std::io::Result<Stdio> {
        Ok(self.writer.try_clone()?.into())
    }

    /// Finds a complete line and drops everything received so far.
    pub fn take_line<T>(&self, parse: impl Fn(&str) -> Option<T>) -> Option<T> {
        let mut guard = self.received.0.lock().expect("program output mutex");
        let found = String::from_utf8_lossy(&guard.bytes)
            .split_inclusive('\n')
            .filter(|line| line.ends_with('\n'))
            .find_map(parse);
        if found.is_some() {
            guard.bytes.clear();
        }
        found
    }

    /// Everything written before this call, and whether the start of it was dropped.
    pub fn take(&self) -> (String, bool) {
        let (lock, cv) = &*self.received;
        let target = {
            let mut guard = lock.lock().expect("program output mutex");
            guard.markers_sent += 1;
            guard.markers_sent
        };
        let _ = (&self.writer).write_all(&self.marker);
        let (mut guard, wait) = cv
            .wait_timeout_while(
                lock.lock().expect("program output mutex"),
                MARKER_TIMEOUT,
                |received| received.markers_seen < target,
            )
            .expect("program output condvar");
        let mut bytes = std::mem::take(&mut guard.completed);
        if wait.timed_out() {
            bytes.append(&mut guard.bytes);
        }
        (
            String::from_utf8_lossy(&bytes).into_owned(),
            std::mem::take(&mut guard.truncated),
        )
    }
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
    /// Set when the program writes to the adapter's own streams.
    pub program_output: Option<ProgramOutput>,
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
    program_output: Option<ProgramOutput>,
    client: Arc<DapClient>,
    child: Mutex<Option<Child>>,
    adapter_running: Arc<(Mutex<bool>, Condvar)>,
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
        let adapter_running = Arc::new((Mutex::new(child.is_some()), Condvar::new()));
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
            program_output: config.program_output,
            client,
            child: Mutex::new(child),
            adapter_running,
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
            let verified = self.set_breakpoints_on_adapter(&bps)??;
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

        self.client.wait_transition()
    }

    /// Fails only when the adapter does not answer. A line without code stays unverified, and a
    /// refused request leaves the previous breakpoints in place.
    pub fn set_breakpoints(&self, lines: &[u64]) -> Result<(), String> {
        if let Ok(verified) = self.set_breakpoints_on_adapter(lines)? {
            *self.breakpoints.lock().expect("dap bp mutex") = verified;
        }
        Ok(())
    }

    fn set_breakpoints_on_adapter(
        &self,
        lines: &[u64],
    ) -> Result<Result<Vec<u64>, String>, String> {
        let name = self
            .script_path
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_else(|| "main".to_string());
        let bp_objs: Vec<Value> = lines.iter().map(|ln| json!({ "line": ln })).collect();
        let seq = self.client.send_request(
            "setBreakpoints",
            json!({
                "source": {
                    "name": name,
                    "path": self.script_path.to_string_lossy(),
                },
                "breakpoints": bp_objs,
                "sourceModified": false,
            }),
        )?;
        let reply = self
            .client
            .wait_reply(seq, "setBreakpoints", self.command_timeout)?;
        Ok(reply.map(|body| {
            body.get("breakpoints")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .filter(|b| b.get("verified").and_then(Value::as_bool) == Some(true))
                .filter_map(|b| b.get("line").and_then(Value::as_u64))
                .collect()
        }))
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
        self.client.wait_transition()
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
        if let Some(output) = &self.program_output {
            let (text, truncated) = output.take();
            let mut inbox = self.client.inbox.0.lock().expect("dap inbox mutex");
            inbox.append_output(&text);
            inbox.output_truncated |= truncated;
        }
        self.client.drain_output()
    }

    /// Ends the program and its adapter without waiting. Adapters start the program in its own
    /// process group, so signalling the adapter's group alone leaves the program running.
    pub fn force_kill(&self) {
        self.stopped.store(true, Ordering::SeqCst);
        let writer = self
            .client
            .close(Some(format!("{} debugger stopped", self.runtime_name)));
        let (adapter_alive, adapter_gone) = mpsc::channel::<()>();
        if let Some(mut writer) = writer
            && let Ok((_, frame)) = self
                .client
                .request_frame("disconnect", json!({ "terminateDebuggee": true }))
        {
            // A stuck adapter can block this write until the signals below end it.
            thread::spawn(move || {
                let _ = writer
                    .write_all(frame.as_bytes())
                    .and_then(|()| writer.flush());
                let _ = adapter_gone.recv();
            });
        }
        let Some(mut child) = self.child.lock().expect("dap child mutex").take() else {
            return;
        };
        #[cfg(unix)]
        {
            if let Some(debuggee) = self.client.take_debuggee_pid() {
                kill_process_tree(debuggee);
            }
            signal_group(child.id(), SIGTERM);
        }
        #[cfg(not(unix))]
        kill_process_tree(child.id());
        let client = Arc::clone(&self.client);
        let adapter_running = Arc::clone(&self.adapter_running);
        thread::spawn(move || {
            reap_adapter(&mut child, &client);
            drop(adapter_alive);
            *adapter_running.0.lock().expect("dap adapter mutex") = false;
            adapter_running.1.notify_all();
        });
    }

    /// `force_kill`, then a bounded wait for the adapter to leave the temporary folder.
    pub fn terminate(&self) {
        self.force_kill();
        let (lock, cv) = &*self.adapter_running;
        drop(cv.wait_timeout_while(
            lock.lock().expect("dap adapter mutex"),
            KILL_GRACE * 2,
            |running| *running,
        ));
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

#[cfg(unix)]
const SIGTERM: i32 = 15;
#[cfg(unix)]
const SIGKILL: i32 = 9;

#[cfg(unix)]
fn signal_group(pid: u32, signal: i32) {
    unsafe extern "C" {
        fn kill(pid: i32, sig: i32) -> i32;
    }
    if let Ok(pgid) = i32::try_from(pid)
        && pgid > 1
    {
        unsafe {
            let _ = kill(-pgid, signal);
        }
    }
}

fn reap_adapter(child: &mut Child, client: &DapClient) {
    let deadline = Instant::now() + KILL_GRACE;
    while matches!(child.try_wait(), Ok(None)) {
        if Instant::now() >= deadline {
            // The adapter may have started the program after the stop.
            if let Some(debuggee) = client.take_debuggee_pid() {
                kill_process_tree(debuggee);
            }
            kill_process_tree(child.id());
            let _ = child.kill();
            let _ = child.wait();
            return;
        }
        thread::sleep(Duration::from_millis(10));
    }
    // The adapter's exit does not prove that its helpers left.
    #[cfg(unix)]
    signal_group(child.id(), SIGKILL);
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
                program_output: None,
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

        session.set_breakpoints(&[5, 6]).expect("sync bps");
        assert_eq!(*session.breakpoints.lock().unwrap(), [5, 6]);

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
                program_output: None,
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
                    "disconnect" => return req["arguments"]["terminateDebuggee"] == true,
                    _ => break,
                }
            }
            false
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
                program_output: None,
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

        assert!(server.join().unwrap(), "the adapter was not asked to end");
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
        let err = client.wait_transition().unwrap_err();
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
        let err2 = client2.wait_transition().unwrap_err();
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
                program_output: None,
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
    fn unverified_or_refused_breakpoints_do_not_fail_the_session() {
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
                    &json!({ "seq": call, "type": "response", "request_seq": req_seq, "command": "setBreakpoints", "success": call != 3, "body": { "breakpoints": bps } }),
                );
                if call == 3 {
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
                program_output: None,
            },
            client,
            None,
            vec![],
            vec![],
        );

        session.set_breakpoints(&[99]).unwrap();
        assert!(!session.has_breakpoints());
        session.set_breakpoints(&[5, 99]).unwrap();
        assert_eq!(*session.breakpoints.lock().unwrap(), [5]);
        session
            .set_breakpoints(&[7])
            .expect("refused by the adapter");
        assert_eq!(*session.breakpoints.lock().unwrap(), [5]);

        server.join().unwrap();
        session
            .set_breakpoints(&[5])
            .expect_err("the connection is gone");
    }

    fn mock_session(
        client: Arc<DapClient>,
        child: Option<Child>,
        timeout: Duration,
    ) -> NativeDapSession {
        NativeDapSession::new(
            NativeDapSessionConfig {
                runtime_name: "Go",
                tab_id: "tab-1".to_string(),
                root_id: None,
                script_path: PathBuf::from("main.go"),
                temp_dir: PathBuf::new(),
                single_thread_commands: true,
                launch_timeout: timeout,
                command_timeout: timeout,
                program_output: None,
            },
            client,
            child,
            vec![],
            vec![],
        )
    }

    #[test]
    fn a_program_may_run_longer_than_the_adapter_reply_limits() {
        const REPLY_LIMIT: Duration = Duration::from_millis(1_000);
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let server = thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut reader = BufReader::new(stream.try_clone().unwrap());
            let mut launch = Value::Null;
            while let Some(req) = read_dap_frame(&mut reader) {
                let command = req["command"].as_str().unwrap_or("").to_string();
                let mut answer = |seq: &Value| {
                    let reply = json!({ "type": "response", "request_seq": seq, "success": true });
                    write_dap_frame(&mut stream, &reply);
                };
                if command == "launch" {
                    launch = req["seq"].clone();
                    let event = json!({ "type": "event", "event": "initialized" });
                    write_dap_frame(&mut stream, &event);
                    continue;
                }
                answer(&req["seq"]);
                if command == "configurationDone" {
                    answer(&launch);
                }
                if command == "configurationDone" || command == "continue" {
                    thread::sleep(REPLY_LIMIT * 3 / 2);
                    let event = json!({ "type": "event", "event": "stopped", "body": { "threadId": 1, "reason": "breakpoint" } });
                    write_dap_frame(&mut stream, &event);
                }
            }
        });
        let client = DapClient::connect_tcp(addr, Duration::from_secs(5), "Mock Go").unwrap();
        let session = mock_session(client, None, REPLY_LIMIT);
        let started = session.start("go", Map::new(), Some("main.main"));
        assert!(
            matches!(started, Ok(DapTransition::Stopped { .. })),
            "{started:?}"
        );
        let stepped = session.step_command("continue");
        assert!(
            matches!(stepped, Ok(DapTransition::Stopped { .. })),
            "{stepped:?}"
        );
        drop(session);
        server.join().unwrap();
    }

    #[test]
    fn only_a_real_local_process_is_taken_as_the_program() {
        let pid = |body: Value| local_debuggee_pid(body.as_object().unwrap());
        assert_eq!(pid(json!({ "systemProcessId": 4321 })), Some(4321));
        for unsafe_id in [json!(0), json!(1), json!(-1), json!(4_294_967_295_u64)] {
            assert_eq!(pid(json!({ "systemProcessId": unsafe_id })), None);
        }
        assert_eq!(
            pid(json!({ "systemProcessId": 4321, "isLocalProcess": false })),
            None
        );
    }

    #[cfg(unix)]
    fn spawn_in_own_group(script: &str) -> Child {
        use std::os::unix::process::CommandExt;
        let mut child = std::process::Command::new("sh")
            .args(["-c", &format!("{script}; while :; do sleep 0.1; done")])
            .stdout(std::process::Stdio::piped())
            .process_group(0)
            .spawn()
            .unwrap();
        // One line proves that the script reached its loop.
        BufReader::new(child.stdout.as_mut().unwrap())
            .read_line(&mut String::new())
            .unwrap();
        child
    }

    #[cfg(unix)]
    fn is_alive(pid: u32) -> bool {
        std::process::Command::new("kill")
            .args(["-0", &pid.to_string()])
            .stderr(std::process::Stdio::null())
            .status()
            .unwrap()
            .success()
    }

    #[cfg(unix)]
    #[test]
    fn a_stop_reaches_the_program_outside_the_adapter_group() {
        let mut program = spawn_in_own_group("echo ready");
        let program_pid = program.id();
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let server = thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            for event in [
                json!({ "type": "event", "event": "process", "body": { "systemProcessId": program_pid } }),
                json!({ "type": "event", "event": "stopped", "body": { "threadId": 1 } }),
            ] {
                write_dap_frame(&mut stream, &event);
            }
            stream
        });
        let client = DapClient::connect_tcp(addr, Duration::from_secs(5), "Mock Go").unwrap();
        client.wait_transition().unwrap();
        let _stream = server.join().unwrap();
        // The adapter ignores the polite signal, so it also needs the forced one.
        let adapter = spawn_in_own_group("trap '' TERM; echo ready");
        let adapter_pid = adapter.id();
        let session = mock_session(client, Some(adapter), Duration::from_secs(5));

        let started = Instant::now();
        session.force_kill();
        assert!(started.elapsed() < KILL_GRACE);
        let deadline = Instant::now() + Duration::from_secs(5);
        while program.try_wait().unwrap().is_none() {
            if Instant::now() > deadline {
                kill_process_tree(program_pid);
                panic!("the program outlived the stop");
            }
            thread::sleep(Duration::from_millis(10));
        }
        session.terminate();
        assert!(!is_alive(adapter_pid));
    }

    #[cfg(unix)]
    #[test]
    fn a_lost_adapter_takes_its_program_along_and_forgets_its_id() {
        let mut program = spawn_in_own_group("echo ready");
        let program_pid = program.id();
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let server = thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let event = json!({ "type": "event", "event": "process", "body": { "systemProcessId": program_pid } });
            write_dap_frame(&mut stream, &event);
        });
        let client = DapClient::connect_tcp(addr, Duration::from_secs(5), "Mock Go").unwrap();
        client.wait_transition().unwrap_err();
        server.join().unwrap();
        let left_behind = client.take_debuggee_pid();
        let deadline = Instant::now() + Duration::from_secs(5);
        while program.try_wait().unwrap().is_none() && Instant::now() < deadline {
            thread::sleep(Duration::from_millis(10));
        }
        let ended = program.try_wait().unwrap().is_some();
        if !ended {
            kill_process_tree(program_pid);
        }
        assert_eq!(left_behind, None);
        assert!(ended, "the program outlived its adapter");
    }

    #[test]
    fn a_flood_after_the_marker_does_not_drop_it() {
        let marker = b"\0mark\0";
        let mut received = Received::default();
        received.push(b"last line\0ma", marker);
        assert_eq!(received.markers_seen, 0);
        received.push(b"rk\0", marker);
        for _ in 0..4 {
            received.push(&vec![b'y'; MAX_OUTPUT_BYTES], marker);
        }
        assert_eq!(received.markers_seen, 1);
        assert_eq!(received.completed, b"last line");
        assert!(received.bytes.len() <= MAX_OUTPUT_BYTES * 2);
    }

    #[test]
    fn output_is_complete_while_another_process_holds_the_stream() {
        let output = ProgramOutput::open().unwrap();
        let _held_elsewhere = output.stdio().unwrap();
        let mut program = output.writer.try_clone().unwrap();

        program.write_all(b"noise\nport 7\npart").unwrap();
        while output
            .take_line(|line| line.strip_prefix("port ").map(str::len))
            .is_none()
        {
            thread::sleep(Duration::from_millis(1));
        }
        output.take();

        let started = Instant::now();
        for round in 0..200 {
            write!(program, "last line {round}").unwrap();
            assert_eq!(output.take(), (format!("last line {round}"), false));
        }
        assert_eq!(output.take(), (String::new(), false));
        program
            .write_all(&vec![b'x'; MAX_OUTPUT_BYTES * 3])
            .unwrap();
        let (text, truncated) = output.take();
        assert!(truncated && !text.is_empty() && text.len() <= MAX_OUTPUT_BYTES * 2);
        assert!(started.elapsed() < MARKER_TIMEOUT);
    }

    #[test]
    fn a_blocked_write_does_not_hold_up_a_stop() {
        struct Stuck(mpsc::Sender<()>, mpsc::Receiver<()>);
        impl Write for Stuck {
            fn write(&mut self, _: &[u8]) -> std::io::Result<usize> {
                let _ = self.0.send(());
                let _ = self.1.recv();
                Err(std::io::ErrorKind::BrokenPipe.into())
            }
            fn flush(&mut self) -> std::io::Result<()> {
                Ok(())
            }
        }
        for already_writing in [false, true] {
            let (entered_tx, entered) = mpsc::channel();
            let (release, release_rx) = mpsc::channel();
            let client = DapClient::from_streams(
                Box::new(Stuck(entered_tx, release_rx)),
                Box::new(std::io::empty()),
                "Mock",
            );
            let writing = already_writing.then(|| {
                let client = Arc::clone(&client);
                let handle = thread::spawn(move || client.send_request("threads", json!({})));
                entered.recv().unwrap();
                handle
            });
            let session = mock_session(client, None, Duration::from_secs(5));
            let (done_tx, done) = mpsc::channel();
            let stopper = thread::spawn(move || {
                session.terminate();
                let _ = done_tx.send(());
            });
            let stopped = done.recv_timeout(Duration::from_secs(5));
            drop(release);
            assert!(stopped.is_ok(), "already writing: {already_writing}");
            stopper.join().unwrap();
            if let Some(handle) = writing {
                handle.join().unwrap().unwrap_err();
            }
        }
    }
}
