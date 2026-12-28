//! Native shell-free Node.js subprocess execution for `lingua run` and
//! `lingua capsule replay|verify`, mirroring `src/cli/runtime/execution.ts`
//! and `src/cli/runtime/environment.ts`.

use std::collections::HashMap;
use std::io::{ErrorKind, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, ExitCode, Stdio};
#[cfg(unix)]
use std::sync::atomic::{AtomicI32, Ordering};
use std::time::{Duration, Instant};

use serde_json::{Map, Value, json};

use crate::cli_io::{OutputOpts, emit_failure, finish_stdout};

const CLI_OUTPUT_TRUNCATION_MARKER: &str = "\n[output truncated by Lingua CLI]\n";
const CLI_OUTPUT_PAYLOAD_BYTES: usize = 1024 * 1024 - CLI_OUTPUT_TRUNCATION_MARKER.len();
const KILL_ESCALATION_MS: u64 = 1_500;

const COMMON_KEYS: &[&str] = &["PATH", "HOME", "LANG", "LC_ALL", "TMPDIR", "TEMP", "TMP"];

const TOOLCHAIN_KEYS: &[&str] = &[
    "NODE_PATH",
    "NPM_CONFIG_CACHE",
    "NPM_CONFIG_PREFIX",
    "PYTHON",
    "VIRTUAL_ENV",
    "PYTHONPATH",
    "PYENV_VERSION",
    "GOROOT",
    "GOPATH",
    "GOMODCACHE",
    "GOCACHE",
    "GOTMPDIR",
    "GOPROXY",
    "GOSUMDB",
    "GOFLAGS",
    "GOTOOLCHAIN",
    "CARGO_HOME",
    "RUSTUP_HOME",
    "RUSTUP_TOOLCHAIN",
    "RUSTC",
    "CARGO",
    "GEM_HOME",
    "GEM_PATH",
    "BUNDLE_GEMFILE",
    "RBENV_VERSION",
    "RBENV_ROOT",
    "ASDF_RUBY_VERSION",
];

#[cfg(windows)]
const WINDOWS_KEYS: &[&str] = &["SYSTEMROOT", "USERPROFILE", "PATHEXT", "COMSPEC"];

pub const BLOCKED_EXPLICIT_KEYS: &[&str] = &[
    "LD_PRELOAD",
    "LD_AUDIT",
    "LD_LIBRARY_PATH",
    "DYLD_INSERT_LIBRARIES",
    "DYLD_LIBRARY_PATH",
    "DYLD_FRAMEWORK_PATH",
    "DYLD_FALLBACK_LIBRARY_PATH",
    "DYLD_FALLBACK_FRAMEWORK_PATH",
    "NODE_OPTIONS",
    "RUBYOPT",
    "PERL5OPT",
    "PYTHONSTARTUP",
    "PYTHONINSPECT",
    "BASH_ENV",
];

#[cfg(unix)]
static RECEIVED_SIGNAL: AtomicI32 = AtomicI32::new(0);

#[cfg(unix)]
extern "C" fn handle_forwarded_signal(sig: libc::c_int) {
    let _ = RECEIVED_SIGNAL.compare_exchange(0, sig, Ordering::SeqCst, Ordering::SeqCst);
}

#[cfg(unix)]
struct SignalForwardGuard {
    prev_int: libc::sighandler_t,
    prev_term: libc::sighandler_t,
    prev_hup: libc::sighandler_t,
}

#[cfg(unix)]
impl SignalForwardGuard {
    fn install() -> Self {
        RECEIVED_SIGNAL.store(0, Ordering::SeqCst);
        let handler = handle_forwarded_signal as *const () as libc::sighandler_t;
        // SAFETY: `handle_forwarded_signal` only performs an async-signal-safe atomic store.
        unsafe {
            let prev_int = libc::signal(libc::SIGINT, handler);
            let prev_term = libc::signal(libc::SIGTERM, handler);
            let prev_hup = libc::signal(libc::SIGHUP, handler);
            Self {
                prev_int,
                prev_term,
                prev_hup,
            }
        }
    }
}

#[cfg(unix)]
impl Drop for SignalForwardGuard {
    fn drop(&mut self) {
        // SAFETY: Restores the previous signal dispositions saved by `SignalForwardGuard::install`.
        unsafe {
            libc::signal(libc::SIGINT, self.prev_int);
            libc::signal(libc::SIGTERM, self.prev_term);
            libc::signal(libc::SIGHUP, self.prev_hup);
        }
    }
}

#[cfg(unix)]
fn signal_name(sig: i32) -> String {
    match sig {
        libc::SIGHUP => "SIGHUP".to_string(),
        libc::SIGINT => "SIGINT".to_string(),
        libc::SIGQUIT => "SIGQUIT".to_string(),
        libc::SIGILL => "SIGILL".to_string(),
        libc::SIGTRAP => "SIGTRAP".to_string(),
        libc::SIGABRT => "SIGABRT".to_string(),
        libc::SIGBUS => "SIGBUS".to_string(),
        libc::SIGFPE => "SIGFPE".to_string(),
        libc::SIGKILL => "SIGKILL".to_string(),
        libc::SIGUSR1 => "SIGUSR1".to_string(),
        libc::SIGSEGV => "SIGSEGV".to_string(),
        libc::SIGUSR2 => "SIGUSR2".to_string(),
        libc::SIGPIPE => "SIGPIPE".to_string(),
        libc::SIGALRM => "SIGALRM".to_string(),
        libc::SIGTERM => "SIGTERM".to_string(),
        other => format!("SIG{other}"),
    }
}

#[cfg(unix)]
fn kill_process_group(pid: u32, sig: i32) {
    let pgid = -(pid as libc::pid_t);
    // SAFETY: `pgid` is the child's own process group created via `process_group(0)`.
    unsafe {
        let _ = libc::kill(pgid, sig);
    }
}

/// Resolve `node` from the host process `PATH` before applying child `--env` overrides,
/// mirroring Node's `process.execPath` so `--env PATH=/nonexistent` still launches Node.
fn resolve_host_node() -> Option<PathBuf> {
    let path_var = std::env::var_os("PATH")?;
    let bin_name = if cfg!(windows) { "node.exe" } else { "node" };
    for dir in std::env::split_paths(&path_var) {
        if dir.as_os_str().is_empty() {
            continue;
        }
        let candidate = dir.join(bin_name);
        if candidate.is_file() {
            #[cfg(unix)]
            {
                use std::ffi::CString;
                use std::os::unix::ffi::OsStrExt;
                if let Ok(c_path) = CString::new(candidate.as_os_str().as_bytes()) {
                    // SAFETY: `c_path` is a NUL-terminated path passed to POSIX `access(2)`.
                    if unsafe { libc::access(c_path.as_ptr(), libc::X_OK) == 0 } {
                        return Some(candidate);
                    }
                }
            }
            #[cfg(not(unix))]
            return Some(candidate);
        }
    }
    None
}

fn missing_node_recovery(runtime: &str) -> (String, Value) {
    let install_cmd = if cfg!(target_os = "macos") {
        Some("brew install node")
    } else if cfg!(windows) {
        Some("winget install OpenJS.NodeJS.LTS")
    } else {
        None
    };
    let install_guide = "https://nodejs.org/en/download";
    let verify_cmd = "node --version";
    let mut rec = Map::new();
    rec.insert("runtime".to_string(), json!(runtime));
    rec.insert("executable".to_string(), json!("node"));
    if let Some(cmd) = install_cmd {
        rec.insert("installCommand".to_string(), json!(cmd));
    }
    rec.insert("installGuide".to_string(), json!(install_guide));
    rec.insert("verifyCommand".to_string(), json!(verify_cmd));
    let hint = match install_cmd {
        Some(cmd) => format!(
            "Install it with `{cmd}` (or see {install_guide}), then verify with `{verify_cmd}`."
        ),
        None => format!("See {install_guide}, then verify with `{verify_cmd}`."),
    };
    let detail = format!("Could not find `node` on PATH for {runtime} execution. {hint}");
    (detail, Value::Object(rec))
}

pub fn build_cli_runtime_env(explicit: &[(&str, &str)]) -> Result<HashMap<String, String>, String> {
    let mut env = HashMap::new();
    for &key in COMMON_KEYS.iter().chain(TOOLCHAIN_KEYS.iter()) {
        if let Ok(val) = std::env::var(key)
            && !val.is_empty()
        {
            env.insert(key.to_string(), val);
        }
    }
    #[cfg(windows)]
    for &key in WINDOWS_KEYS {
        if let Ok(val) = std::env::var(key)
            && !val.is_empty()
        {
            env.insert(key.to_string(), val);
        }
    }
    for &(key, value) in explicit {
        if BLOCKED_EXPLICIT_KEYS.contains(&key.to_ascii_uppercase().as_str()) {
            return Err(format!(
                "Environment variable {key} is blocked because it can inject code into the runtime."
            ));
        }
        env.insert(key.to_string(), value.to_string());
    }
    Ok(env)
}

/// UTF-8 aware bounded stream buffer matching `CappedOutput` in `execution.ts`.
struct CappedBuffer {
    bytes: Vec<u8>,
    truncated: bool,
}

impl CappedBuffer {
    fn new() -> Self {
        Self {
            bytes: Vec::new(),
            truncated: false,
        }
    }

    fn trim_incomplete_utf8_tail(buf: &mut Vec<u8>) {
        let len = buf.len();
        let start = len.saturating_sub(4);
        match std::str::from_utf8(&buf[start..]) {
            Ok(_) => {}
            Err(err) => {
                if err.error_len().is_none() {
                    buf.truncate(start + err.valid_up_to());
                }
            }
        }
    }

    fn push(&mut self, chunk: &[u8]) -> Option<Vec<u8>> {
        if self.truncated {
            return None;
        }
        let remaining = CLI_OUTPUT_PAYLOAD_BYTES.saturating_sub(self.bytes.len());
        if chunk.len() <= remaining {
            self.bytes.extend_from_slice(chunk);
            return Some(chunk.to_vec());
        }
        let before_len = self.bytes.len();
        self.bytes.extend_from_slice(&chunk[..remaining]);
        Self::trim_incomplete_utf8_tail(&mut self.bytes);
        let added_end = self.bytes.len();
        let mut emitted = Vec::new();
        if added_end > before_len {
            emitted.extend_from_slice(&self.bytes[before_len..added_end]);
        }
        self.bytes
            .extend_from_slice(CLI_OUTPUT_TRUNCATION_MARKER.as_bytes());
        emitted.extend_from_slice(CLI_OUTPUT_TRUNCATION_MARKER.as_bytes());
        self.truncated = true;
        Some(emitted)
    }

    fn into_string(self) -> (String, bool) {
        (
            String::from_utf8_lossy(&self.bytes).into_owned(),
            self.truncated,
        )
    }
}

pub struct JsExecResult {
    pub status: &'static str,
    pub target: String,
    pub runtime: String,
    pub duration_ms: u64,
    pub exit_code: Option<i32>,
    pub signal: Option<String>,
    pub stdout: String,
    pub stderr: String,
    pub reason: Option<&'static str>,
    pub detail: Option<String>,
    pub recovery: Option<Value>,
    pub truncated: Option<(bool, bool)>,
}

impl JsExecResult {
    pub fn to_json_value(&self) -> Value {
        let mut obj = Map::new();
        obj.insert("status".to_string(), json!(self.status));
        obj.insert("target".to_string(), json!(self.target));
        obj.insert("runtime".to_string(), json!(self.runtime));
        obj.insert("durationMs".to_string(), json!(self.duration_ms));
        obj.insert("exitCode".to_string(), json!(self.exit_code));
        obj.insert("signal".to_string(), json!(self.signal));
        obj.insert("stdout".to_string(), json!(self.stdout));
        obj.insert("stderr".to_string(), json!(self.stderr));
        if let Some((out_t, err_t)) = self.truncated {
            obj.insert(
                "truncated".to_string(),
                json!({ "stdout": out_t, "stderr": err_t }),
            );
        }
        if let Some(reason) = self.reason {
            obj.insert("reason".to_string(), json!(reason));
        }
        if let Some(ref detail) = self.detail {
            obj.insert("detail".to_string(), json!(detail));
        }
        if let Some(ref recovery) = self.recovery {
            obj.insert("recovery".to_string(), recovery.clone());
        }
        Value::Object(obj)
    }
}

fn spawn_stream_reader<R: Read + Send + 'static>(
    mut reader: R,
    stream_to_stdout: Option<bool>,
) -> std::sync::mpsc::Receiver<(String, bool)> {
    let (tx, rx) = std::sync::mpsc::sync_channel(1);
    std::thread::spawn(move || {
        let mut buf = CappedBuffer::new();
        let mut chunk = [0u8; 8192];
        loop {
            match reader.read(&mut chunk) {
                Ok(0) => break,
                Ok(n) => {
                    if let Some(emitted) = buf.push(&chunk[..n])
                        && let Some(is_stdout) = stream_to_stdout
                    {
                        if is_stdout {
                            let _ = std::io::stdout().lock().write_all(&emitted);
                        } else {
                            let _ = std::io::stderr().lock().write_all(&emitted);
                        }
                    }
                }
                Err(err) if err.kind() == ErrorKind::Interrupted => continue,
                Err(_) => break,
            }
        }
        let _ = tx.send(buf.into_string());
    });
    rx
}

pub struct NodeRunRequest<'a> {
    pub target: String,
    pub runtime: String,
    pub cwd: &'a Path,
    pub args: &'a [String],
    pub env: &'a HashMap<String, String>,
    pub stdin_data: Option<String>,
    pub timeout_ms: u64,
    pub stream_live: bool,
}

pub fn run_node_process(req: NodeRunRequest<'_>) -> JsExecResult {
    let NodeRunRequest {
        target,
        runtime,
        cwd,
        args,
        env,
        stdin_data,
        timeout_ms,
        stream_live,
    } = req;
    let started = Instant::now();

    let Some(node_bin) = resolve_host_node() else {
        let (detail, recovery) = missing_node_recovery(&runtime);
        return JsExecResult {
            status: "error",
            target,
            runtime,
            duration_ms: started.elapsed().as_millis() as u64,
            exit_code: None,
            signal: None,
            stdout: String::new(),
            stderr: String::new(),
            reason: Some("missing-runtime"),
            detail: Some(detail),
            recovery: Some(recovery),
            truncated: None,
        };
    };

    let mut cmd = Command::new(&node_bin);
    cmd.env_clear()
        .envs(env)
        .current_dir(cwd)
        .args(args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }

    #[cfg(unix)]
    let _signal_guard = SignalForwardGuard::install();

    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(err) => {
            let missing = err.kind() == ErrorKind::NotFound;
            let (detail, recovery) = if missing {
                let (d, r) = missing_node_recovery(&runtime);
                (d, Some(r))
            } else {
                (format!("Failed to start node: {err}"), None)
            };
            return JsExecResult {
                status: "error",
                target,
                runtime,
                duration_ms: started.elapsed().as_millis() as u64,
                exit_code: None,
                signal: None,
                stdout: String::new(),
                stderr: String::new(),
                reason: Some(if missing {
                    "missing-runtime"
                } else {
                    "spawn-failed"
                }),
                detail: Some(detail),
                recovery,
                truncated: None,
            };
        }
    };

    let child_pid = child.id();
    let stdin_thread = child.stdin.take().map(|mut pipe| {
        std::thread::spawn(move || {
            if let Some(data) = stdin_data {
                let _ = pipe.write_all(data.as_bytes());
            }
            drop(pipe);
        })
    });

    let stdout_rx = child
        .stdout
        .take()
        .map(|r| spawn_stream_reader(r, stream_live.then_some(true)));
    let stderr_rx = child
        .stderr
        .take()
        .map(|r| spawn_stream_reader(r, stream_live.then_some(false)));

    let deadline = started + Duration::from_millis(timeout_ms);
    let mut timed_out = false;
    let mut stopped_signal: Option<i32> = None;
    let mut kill_started: Option<Instant> = None;
    let mut escalated = false;

    let exit_status = loop {
        match child.try_wait() {
            Ok(Some(st)) => break Some(st),
            Ok(None) => {
                #[cfg(unix)]
                {
                    let sig = RECEIVED_SIGNAL.load(Ordering::SeqCst);
                    if sig != 0 && stopped_signal.is_none() && !timed_out {
                        stopped_signal = Some(sig);
                        kill_started = Some(Instant::now());
                        kill_process_group(child_pid, libc::SIGTERM);
                    }
                }
                if stopped_signal.is_none() && !timed_out && Instant::now() >= deadline {
                    timed_out = true;
                    kill_started = Some(Instant::now());
                    #[cfg(unix)]
                    kill_process_group(child_pid, libc::SIGTERM);
                    #[cfg(not(unix))]
                    let _ = child.kill();
                }
                if let Some(ks) = kill_started
                    && !escalated
                    && ks.elapsed() >= Duration::from_millis(KILL_ESCALATION_MS)
                {
                    escalated = true;
                    #[cfg(unix)]
                    kill_process_group(child_pid, libc::SIGKILL);
                    #[cfg(not(unix))]
                    let _ = child.kill();
                }
                std::thread::sleep(Duration::from_millis(5));
            }
            Err(_) => break None,
        }
    };

    if let Some(t) = stdin_thread {
        let _ = t.join();
    }
    let pipe_grace = Duration::from_millis(KILL_ESCALATION_MS);
    let (stdout, out_trunc) = stdout_rx
        .and_then(|rx| rx.recv_timeout(pipe_grace).ok())
        .unwrap_or_default();
    let (stderr, err_trunc) = stderr_rx
        .and_then(|rx| rx.recv_timeout(pipe_grace).ok())
        .unwrap_or_default();

    let duration_ms = started.elapsed().as_millis() as u64;
    let truncated = (out_trunc || err_trunc).then_some((out_trunc, err_trunc));
    let exit_code = exit_status.and_then(|s| s.code());
    #[cfg(unix)]
    let signal = exit_status.and_then(|s| {
        use std::os::unix::process::ExitStatusExt;
        s.signal().map(signal_name)
    });
    #[cfg(not(unix))]
    let signal: Option<String> = None;

    if stopped_signal.is_some() {
        return JsExecResult {
            status: "stopped",
            target,
            runtime,
            duration_ms,
            exit_code,
            signal,
            stdout,
            stderr,
            reason: Some("stopped"),
            detail: Some("Run stopped by SIGINT, SIGTERM, or SIGHUP.".to_string()),
            recovery: None,
            truncated,
        };
    }

    if timed_out {
        return JsExecResult {
            status: "timeout",
            target,
            runtime,
            duration_ms,
            exit_code,
            signal,
            stdout,
            stderr,
            reason: Some("timeout"),
            detail: Some(format!("Run timed out after {timeout_ms}ms.")),
            recovery: None,
            truncated,
        };
    }

    if exit_code == Some(0) && signal.is_none() {
        return JsExecResult {
            status: "success",
            target,
            runtime,
            duration_ms,
            exit_code: Some(0),
            signal: None,
            stdout,
            stderr,
            reason: None,
            detail: None,
            recovery: None,
            truncated,
        };
    }

    let code_label = exit_code
        .map(|c| c.to_string())
        .or_else(|| signal.clone())
        .unwrap_or_else(|| "unknown".to_string());
    JsExecResult {
        status: "error",
        target,
        runtime,
        duration_ms,
        exit_code,
        signal,
        stdout,
        stderr,
        reason: Some("non-zero-exit"),
        detail: Some(format!("Program exited with code {code_label}.")),
        recovery: None,
        truncated,
    }
}

pub fn emit_execution(
    opts: OutputOpts,
    result: &JsExecResult,
    extra: Vec<(&str, Value)>,
    label: &str,
    streams_already_emitted: bool,
) -> ExitCode {
    if opts.json {
        let mut obj = Map::new();
        obj.insert("ok".to_string(), json!(result.status == "success"));
        for (k, v) in extra {
            obj.insert(k.to_string(), v);
        }
        if result.status != "success" {
            let reason = result.reason.unwrap_or(result.status);
            let detail = result
                .detail
                .clone()
                .unwrap_or_else(|| format!("Run failed with status {}.", result.status));
            obj.insert("reason".to_string(), json!(reason));
            obj.insert("detail".to_string(), json!(detail));
            if let Some(ref recovery) = result.recovery {
                obj.insert("recovery".to_string(), recovery.clone());
            }
        }
        obj.insert("run".to_string(), result.to_json_value());
        let body = serde_json::to_string(&Value::Object(obj)).unwrap_or_default();
        let _ = finish_stdout(&format!("{body}\n"));
    } else {
        if !streams_already_emitted && !result.stdout.is_empty() {
            let _ = std::io::stdout().lock().write_all(result.stdout.as_bytes());
        }
        if !streams_already_emitted && !result.stderr.is_empty() {
            let _ = std::io::stderr().lock().write_all(result.stderr.as_bytes());
        }
        if result.status != "success" && !opts.quiet {
            let detail = result
                .detail
                .clone()
                .unwrap_or_else(|| format!("Run failed with status {}.", result.status));
            let _ = emit_failure(
                opts,
                label,
                2,
                result.reason.unwrap_or(result.status),
                &detail,
            );
        }
    }

    if result.status == "success" {
        ExitCode::SUCCESS
    } else if result.reason == Some("missing-runtime") {
        ExitCode::from(3)
    } else {
        ExitCode::from(2)
    }
}
