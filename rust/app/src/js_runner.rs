//! Native shell-free multi-step subprocess execution for `lingua run` and
//! `lingua capsule replay|verify|verify-suite`, mirroring
//! `src/cli/runtime/execution.ts`, `src/cli/runtime/environment.ts`,
//! and `src/cli/runtime/runtimeRecovery.ts`.

use std::collections::HashMap;
use std::io::{ErrorKind, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, ExitCode, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
#[cfg(unix)]
use std::sync::atomic::{AtomicI32, AtomicU32};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde_json::{Map, Value, json};

use crate::cli::cli_io::{OutputOpts, emit_failure, write_stdout_raw};
use crate::cli::runtime_targets::{
    CliExecutionPlan, CliExecutionStep, StepKind, find_executable_on_path_in_cwd,
};

const CLI_OUTPUT_TRUNCATION_MARKER: &str = "\n[output truncated by Lingua CLI]\n";
const CLI_OUTPUT_PAYLOAD_BYTES: usize = 1024 * 1024 - CLI_OUTPUT_TRUNCATION_MARKER.len();
const CLI_RUNTIME_HELP_URL: &str = "https://linguacode.dev/cli/troubleshooting#missing-runtimes";
/// Status of a run whose live output lost its reader, as in `lingua run x.js | head`.
pub const OUTPUT_CLOSED: &str = "output-closed";
const KILL_ESCALATION_MS: u64 = 1_500;
pub const DEFAULT_CLI_RUN_TIMEOUT_MS: u64 = 30_000;
pub const MIN_CLI_RUN_TIMEOUT_MS: u64 = 100;
pub const MAX_CLI_RUN_TIMEOUT_MS: u64 = 5 * 60_000;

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
static SIGNAL_COUNT: AtomicU32 = AtomicU32::new(0);

#[cfg(unix)]
extern "C" fn handle_forwarded_signal(sig: libc::c_int) {
    let _ = RECEIVED_SIGNAL.compare_exchange(0, sig, Ordering::SeqCst, Ordering::SeqCst);
    SIGNAL_COUNT.fetch_add(1, Ordering::SeqCst);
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
        SIGNAL_COUNT.store(0, Ordering::SeqCst);
        let handler = handle_forwarded_signal as *const () as libc::sighandler_t;
        // SAFETY: `handle_forwarded_signal` only performs async-signal-safe atomic ops.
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
fn kill_process_tree(pid: u32, sig: i32, reaped: bool) {
    let pgid = -(pid as libc::pid_t);
    // SAFETY: `pgid` is the child's process group created via `process_group(0)`;
    // if the child escaped its group (e.g. `setsid`), fall back to its direct PID,
    // unless it was already reaped and the system may have reused that PID.
    unsafe {
        if libc::kill(pgid, sig) != 0 && !reaped {
            let _ = libc::kill(pid as libc::pid_t, sig);
        }
    }
}

#[cfg(windows)]
fn kill_process_tree_windows(child: &mut std::process::Child) {
    let pid = child.id();
    let status = Command::new("taskkill")
        .args(["/pid", &pid.to_string(), "/T", "/F"])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
    if status.is_err() {
        let _ = child.kill();
    }
}

/// Resolve `node` from the host process `PATH` before applying child `--env` overrides,
/// mirroring Node's `process.execPath` so `--env PATH=/nonexistent` still launches Node.
fn resolve_host_node() -> Option<PathBuf> {
    let path_var = std::env::var_os("PATH")?;
    let host_cwd = std::env::current_dir().ok();
    let bin_name = if cfg!(windows) { "node.exe" } else { "node" };
    for dir in std::env::split_paths(&path_var) {
        if dir.as_os_str().is_empty() {
            continue;
        }
        let candidate = if dir.is_absolute() {
            dir.join(bin_name)
        } else if let Some(ref cwd) = host_cwd {
            cwd.join(&dir).join(bin_name)
        } else {
            dir.join(bin_name)
        };
        if crate::cli::runtime_targets::is_executable_file(&candidate) {
            return Some(candidate);
        }
    }
    None
}

fn executable_name(command: &str) -> String {
    let base = Path::new(command)
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or(command)
        .to_ascii_lowercase();
    base.strip_suffix(".exe")
        .or_else(|| base.strip_suffix(".cmd"))
        .unwrap_or(&base)
        .to_string()
}

fn runtime_key(executable: &str, runtime: &str) -> String {
    let norm = runtime.to_ascii_lowercase();
    if executable == "py" || executable.starts_with("python") || norm.starts_with("python") {
        return "python".to_string();
    }
    if executable == "go" || norm.starts_with("go") {
        return "go".to_string();
    }
    if matches!(executable, "rustc" | "cargo") || norm.starts_with("rust") {
        return "rust".to_string();
    }
    if executable == "ruby" || norm.starts_with("ruby") {
        return "ruby".to_string();
    }
    if executable == "lua" || norm.starts_with("lua") {
        return "lua".to_string();
    }
    if matches!(executable, "node" | "npm" | "npx") || norm.starts_with("node") {
        return "node".to_string();
    }
    norm
}

/// Port of `buildMissingRuntimeRecovery` (`src/cli/runtime/runtimeRecovery.ts`).
pub fn build_missing_runtime_recovery(command: &str, runtime: &str) -> (String, Value) {
    let executable = executable_name(command);
    let key = runtime_key(&executable, runtime);
    let (name, verify_exec, formula, install_guide) = match key.as_str() {
        "python" => (
            "Python",
            executable.as_str(),
            Some("python"),
            "https://www.python.org/downloads/",
        ),
        "go" => ("Go", "go", Some("go"), "https://go.dev/doc/install"),
        "rust" => (
            "Rust",
            "rustc",
            Some("rust"),
            "https://www.rust-lang.org/tools/install",
        ),
        "ruby" => (
            "Ruby",
            "ruby",
            Some("ruby"),
            "https://www.ruby-lang.org/en/documentation/installation/",
        ),
        "lua" => (
            "Lua",
            "lua",
            Some("lua"),
            "https://www.lua.org/download.html",
        ),
        "node" => (
            "Node.js",
            "node",
            Some("node@26"),
            "https://nodejs.org/en/download",
        ),
        _ => (
            if runtime.is_empty() {
                executable.as_str()
            } else {
                runtime
            },
            executable.as_str(),
            None,
            CLI_RUNTIME_HELP_URL,
        ),
    };

    let install_command = if cfg!(target_os = "macos") {
        formula.map(|f| format!("brew install {f}"))
    } else {
        None
    };
    let verify_command = format!("{verify_exec} --version");

    let mut rec = Map::new();
    rec.insert("runtime".to_string(), json!(name));
    rec.insert("executable".to_string(), json!(executable));
    if let Some(ref cmd) = install_command {
        rec.insert("installCommand".to_string(), json!(cmd));
    }
    rec.insert("installGuide".to_string(), json!(install_guide));
    rec.insert("verifyCommand".to_string(), json!(verify_command));

    let install_line = match &install_command {
        Some(cmd) => format!("Install on macOS with Homebrew:\n  {cmd}"),
        None => format!("Install {name} for your operating system:\n  {install_guide}"),
    };
    let guide_tail = if install_guide == CLI_RUNTIME_HELP_URL {
        String::new()
    } else {
        format!("\nSetup guide:\n  {install_guide}")
    };
    let detail = [
        format!(
            "{name} is required for this run, but Lingua could not find `{executable}` on PATH."
        ),
        install_line,
        format!("Verify the setup:\n  {verify_command}"),
        format!("Then retry the same Lingua command.{guide_tail}"),
        format!("Lingua runtime help:\n  {CLI_RUNTIME_HELP_URL}"),
    ]
    .join("\n\n");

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
/// Holds back any incomplete trailing UTF-8 sequence (1–3 bytes) across read chunks
/// so neither live streaming nor truncation ever emits a split character.
struct CappedBuffer {
    bytes: Vec<u8>,
    pending_utf8: Vec<u8>,
    truncated: bool,
}

impl CappedBuffer {
    fn new() -> Self {
        Self {
            bytes: Vec::new(),
            pending_utf8: Vec::new(),
            truncated: false,
        }
    }

    /// Split `data` into `(complete_prefix, incomplete_tail)` where `incomplete_tail`
    /// is a valid 1–3 byte UTF-8 prefix that awaits more bytes from the stream.
    fn split_incomplete_utf8_tail(data: &[u8]) -> (&[u8], &[u8]) {
        let len = data.len();
        if len == 0 {
            return (data, &[]);
        }
        // Walk backwards up to 3 bytes to find the last non-continuation byte.
        let mut lead = len - 1;
        let min_lead = len.saturating_sub(3);
        while lead > min_lead && (data[lead] & 0xC0) == 0x80 {
            lead -= 1;
        }
        let lead_byte = data[lead];
        let expected_len = if lead_byte & 0x80 == 0 {
            1
        } else if lead_byte & 0xE0 == 0xC0 {
            2
        } else if lead_byte & 0xF0 == 0xE0 {
            3
        } else if lead_byte & 0xF8 == 0xF0 {
            4
        } else {
            // Invalid leading/continuation byte; emit as-is (lossy UTF-8).
            return (data, &[]);
        };
        let avail = len - lead;
        if avail < expected_len && data[lead + 1..].iter().all(|b| (b & 0xC0) == 0x80) {
            (&data[..lead], &data[lead..])
        } else {
            (data, &[])
        }
    }

    fn push(&mut self, chunk: &[u8]) -> Option<Vec<u8>> {
        if self.truncated || chunk.is_empty() {
            return None;
        }
        let combined: Vec<u8> = if self.pending_utf8.is_empty() {
            chunk.to_vec()
        } else {
            let mut v = std::mem::take(&mut self.pending_utf8);
            v.extend_from_slice(chunk);
            v
        };
        let (complete, tail) = Self::split_incomplete_utf8_tail(&combined);
        let remaining = CLI_OUTPUT_PAYLOAD_BYTES.saturating_sub(self.bytes.len());
        if combined.len() <= remaining {
            self.pending_utf8.extend_from_slice(tail);
            if complete.is_empty() {
                return None;
            }
            self.bytes.extend_from_slice(complete);
            return Some(complete.to_vec());
        }

        // Truncate cleanly on a UTF-8 character boundary within `remaining` bytes.
        let mut take = remaining.min(combined.len());
        if take > 0 && take < combined.len() {
            // Walk back past any trailing continuation bytes, then drop incomplete lead.
            let (valid_prefix, _) = Self::split_incomplete_utf8_tail(&combined[..take]);
            take = valid_prefix.len();
        }
        let mut emitted = Vec::with_capacity(take + CLI_OUTPUT_TRUNCATION_MARKER.len());
        if take > 0 {
            self.bytes.extend_from_slice(&combined[..take]);
            emitted.extend_from_slice(&combined[..take]);
        }
        self.bytes
            .extend_from_slice(CLI_OUTPUT_TRUNCATION_MARKER.as_bytes());
        emitted.extend_from_slice(CLI_OUTPUT_TRUNCATION_MARKER.as_bytes());
        self.pending_utf8.clear();
        self.truncated = true;
        Some(emitted)
    }

    fn flush_eof(&mut self) -> Option<Vec<u8>> {
        if self.truncated || self.pending_utf8.is_empty() {
            self.pending_utf8.clear();
            return None;
        }
        let leftover = std::mem::take(&mut self.pending_utf8);
        let remaining = CLI_OUTPUT_PAYLOAD_BYTES.saturating_sub(self.bytes.len());
        if leftover.len() <= remaining {
            self.bytes.extend_from_slice(&leftover);
            Some(leftover)
        } else {
            self.bytes
                .extend_from_slice(CLI_OUTPUT_TRUNCATION_MARKER.as_bytes());
            self.truncated = true;
            Some(CLI_OUTPUT_TRUNCATION_MARKER.as_bytes().to_vec())
        }
    }

    fn snapshot(&self) -> (String, bool) {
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

/// Forwards live output at once and records when nobody is reading it any more.
fn forward_live(bytes: &[u8], is_stdout: bool, output_closed: &AtomicBool) {
    let write = |out: &mut dyn Write| out.write_all(bytes).and_then(|()| out.flush());
    let result = if is_stdout {
        write(&mut std::io::stdout().lock())
    } else {
        write(&mut std::io::stderr().lock())
    };
    if result.is_err_and(|err| err.kind() == ErrorKind::BrokenPipe) {
        output_closed.store(true, Ordering::SeqCst);
    }
}

fn spawn_stream_reader<R: Read + Send + 'static>(
    mut reader: R,
    shared: Arc<Mutex<CappedBuffer>>,
    stream_to_stdout: Option<bool>,
    output_closed: Arc<AtomicBool>,
) -> std::thread::JoinHandle<()> {
    std::thread::spawn(move || {
        let mut chunk = [0u8; 8192];
        loop {
            match reader.read(&mut chunk) {
                Ok(0) => {
                    if let Some(bytes) = shared.lock().ok().and_then(|mut buf| buf.flush_eof())
                        && let Some(is_stdout) = stream_to_stdout
                    {
                        forward_live(&bytes, is_stdout, &output_closed);
                    }
                    break;
                }
                Ok(n) => {
                    let emitted = shared.lock().ok().and_then(|mut buf| buf.push(&chunk[..n]));
                    if let Some(bytes) = emitted
                        && let Some(is_stdout) = stream_to_stdout
                    {
                        forward_live(&bytes, is_stdout, &output_closed);
                    }
                }
                Err(err) if err.kind() == ErrorKind::Interrupted => continue,
                Err(_) => break,
            }
        }
    })
}

struct StepOutcome {
    exit_code: Option<i32>,
    signal: Option<String>,
    timed_out: bool,
    stopped: bool,
    output_closed: bool,
    spawn_error: Option<(bool, String)>, // (is_enoent, message)
}

fn resolve_step_executable(
    step: &CliExecutionStep,
    cwd: &Path,
    env: &HashMap<String, String>,
) -> Result<PathBuf, (bool, String)> {
    if step.use_host_node {
        return resolve_host_node().ok_or_else(|| {
            (
                true,
                "ENOENT: no such file or directory, spawn node".to_string(),
            )
        });
    }
    let cmd_path = Path::new(&step.command);
    if step.command.contains('/') || (cfg!(windows) && step.command.contains('\\')) {
        if cmd_path.is_absolute() {
            return Ok(cmd_path.to_path_buf());
        }
        return Ok(cwd.join(cmd_path));
    }
    // Bare command name: resolve against child `env.PATH` with relative entries
    // resolved relative to `cwd`, matching Node `spawn(cmd, args, { cwd, env })`.
    // `spawn` never runs a batch file by bare name, so a project `npm.cmd` cannot either.
    find_executable_on_path_in_cwd(&step.command, env, cwd, false, Some(&[".com", ".exe"]))
        .ok_or_else(|| (true, format!("spawn {} ENOENT", step.command)))
}

struct StepRunContext<'a> {
    cwd: &'a Path,
    env: &'a HashMap<String, String>,
    stdin_data: Option<String>,
    timeout_ms: u64,
    stdout_buf: Arc<Mutex<CappedBuffer>>,
    stderr_buf: Arc<Mutex<CappedBuffer>>,
    stream_live: bool,
}

fn run_single_step(step: &CliExecutionStep, ctx: StepRunContext<'_>) -> StepOutcome {
    let StepRunContext {
        cwd,
        env,
        stdin_data,
        timeout_ms,
        stdout_buf,
        stderr_buf,
        stream_live,
    } = ctx;
    let executable = match resolve_step_executable(step, cwd, env) {
        Ok(p) => p,
        Err(err) => {
            return StepOutcome {
                exit_code: None,
                signal: None,
                timed_out: false,
                stopped: false,
                output_closed: false,
                spawn_error: Some(err),
            };
        }
    };

    let mut cmd = Command::new(&executable);
    cmd.env_clear()
        .envs(env)
        .current_dir(cwd)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    #[cfg(windows)]
    {
        if step.windows_verbatim_arguments {
            use std::os::windows::process::CommandExt;
            for arg in &step.args {
                cmd.raw_arg(arg);
            }
        } else {
            cmd.args(&step.args);
        }
    }
    #[cfg(not(windows))]
    {
        cmd.args(&step.args);
    }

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
            return StepOutcome {
                exit_code: None,
                signal: None,
                timed_out: false,
                stopped: false,
                output_closed: false,
                spawn_error: Some((err.kind() == ErrorKind::NotFound, err.to_string())),
            };
        }
    };

    #[cfg(unix)]
    let child_pid = child.id();
    // Never joined: a descendant that inherited stdin can outlive the program.
    if let Some(mut pipe) = child.stdin.take() {
        std::thread::spawn(move || {
            if let Some(data) = stdin_data {
                let _ = pipe.write_all(data.as_bytes());
            }
        });
    }

    let output_closed = Arc::new(AtomicBool::new(false));
    let stdout_handle = child.stdout.take().map(|r| {
        let closed = Arc::clone(&output_closed);
        spawn_stream_reader(r, stdout_buf, stream_live.then_some(true), closed)
    });
    let stderr_handle = child.stderr.take().map(|r| {
        let closed = Arc::clone(&output_closed);
        spawn_stream_reader(r, stderr_buf, stream_live.then_some(false), closed)
    });

    let started = Instant::now();
    let deadline = started + Duration::from_millis(timeout_ms);
    let mut timed_out = false;
    let mut stopped = false;
    let mut kill_started: Option<Instant> = None;
    let mut exit_grace_started: Option<Instant> = None;
    let mut escalated = false;
    let mut exit_status: Option<std::process::ExitStatus> = None;

    // Wait for both child exit AND stdio pipe close (matching Node `close` event),
    // while enforcing `deadline` and signal forwarding even if a detached descendant
    // holds stdout/stderr open after the direct child exits.
    loop {
        if exit_status.is_none() {
            match child.try_wait() {
                Ok(Some(st)) => {
                    exit_status = Some(st);
                    if (timed_out || stopped) && exit_grace_started.is_none() {
                        exit_grace_started = Some(Instant::now());
                    }
                }
                Ok(None) => {}
                Err(_) => break,
            }
        }

        let pipes_closed = stdout_handle
            .as_ref()
            .is_none_or(std::thread::JoinHandle::is_finished)
            && stderr_handle
                .as_ref()
                .is_none_or(std::thread::JoinHandle::is_finished);
        if exit_status.is_some() && pipes_closed {
            break;
        }

        #[cfg(unix)]
        {
            let sig = RECEIVED_SIGNAL.load(Ordering::SeqCst);
            let count = SIGNAL_COUNT.load(Ordering::SeqCst);
            if sig != 0 {
                if !stopped && !timed_out {
                    stopped = true;
                    kill_started = Some(Instant::now());
                    kill_process_tree(child_pid, libc::SIGTERM, exit_status.is_some());
                    if exit_status.is_some() && exit_grace_started.is_none() {
                        exit_grace_started = Some(Instant::now());
                    }
                } else if count >= 2 && !escalated {
                    escalated = true;
                    kill_process_tree(child_pid, libc::SIGKILL, exit_status.is_some());
                }
            }
        }

        let reader_gone = output_closed.load(Ordering::SeqCst);
        if !stopped && !timed_out && (reader_gone || Instant::now() >= deadline) {
            if reader_gone {
                stopped = true;
            } else {
                timed_out = true;
            }
            kill_started = Some(Instant::now());
            #[cfg(unix)]
            kill_process_tree(child_pid, libc::SIGTERM, exit_status.is_some());
            #[cfg(windows)]
            kill_process_tree_windows(&mut child);
            #[cfg(not(any(unix, windows)))]
            let _ = child.kill();
            if exit_status.is_some() && exit_grace_started.is_none() {
                exit_grace_started = Some(Instant::now());
            }
        }

        if let Some(ks) = kill_started
            && !escalated
            && ks.elapsed() >= Duration::from_millis(KILL_ESCALATION_MS)
        {
            escalated = true;
            #[cfg(unix)]
            kill_process_tree(child_pid, libc::SIGKILL, exit_status.is_some());
            #[cfg(windows)]
            kill_process_tree_windows(&mut child);
            #[cfg(not(any(unix, windows)))]
            let _ = child.kill();
        }

        if let Some(gs) = exit_grace_started
            && gs.elapsed() >= Duration::from_millis(KILL_ESCALATION_MS)
        {
            break;
        }

        std::thread::sleep(Duration::from_millis(5));
    }

    if timed_out || stopped {
        #[cfg(unix)]
        kill_process_tree(child_pid, libc::SIGKILL, exit_status.is_some());
        #[cfg(windows)]
        kill_process_tree_windows(&mut child);
    }

    let join_if_done = |handle: Option<std::thread::JoinHandle<()>>| {
        if let Some(h) = handle
            && (h.is_finished() || (!timed_out && !stopped))
        {
            let _ = h.join();
        }
    };
    join_if_done(stdout_handle);
    join_if_done(stderr_handle);

    let exit_code = exit_status.and_then(|s| s.code());
    #[cfg(unix)]
    let signal = exit_status.and_then(|s| {
        use std::os::unix::process::ExitStatusExt;
        s.signal().map(signal_name)
    });
    #[cfg(not(unix))]
    let signal: Option<String> = None;

    StepOutcome {
        exit_code,
        signal,
        timed_out,
        stopped,
        output_closed: output_closed.load(Ordering::SeqCst),
        spawn_error: None,
    }
}

struct CleanupGuard(Vec<PathBuf>);

impl Drop for CleanupGuard {
    fn drop(&mut self) {
        for path in &self.0 {
            let _ = std::fs::remove_dir_all(path);
        }
    }
}

pub fn clamp_cli_run_timeout(timeout_ms: Option<u64>) -> u64 {
    timeout_ms
        .unwrap_or(DEFAULT_CLI_RUN_TIMEOUT_MS)
        .clamp(MIN_CLI_RUN_TIMEOUT_MS, MAX_CLI_RUN_TIMEOUT_MS)
}

pub fn execute_cli_plan(
    plan: CliExecutionPlan,
    env: &HashMap<String, String>,
    stdin_data: Option<String>,
    timeout_ms: Option<u64>,
    stream_live: bool,
) -> JsExecResult {
    let started = Instant::now();
    let effective_timeout = clamp_cli_run_timeout(timeout_ms);
    let stdout_buf = Arc::new(Mutex::new(CappedBuffer::new()));
    let stderr_buf = Arc::new(Mutex::new(CappedBuffer::new()));
    let _cleanup = CleanupGuard(plan.cleanup_paths);

    let finish_result = |status: &'static str,
                         exit_code: Option<i32>,
                         signal: Option<String>,
                         reason: Option<&'static str>,
                         detail: Option<String>,
                         recovery: Option<Value>| {
        let (stdout, out_t) = stdout_buf.lock().map(|b| b.snapshot()).unwrap_or_default();
        let (stderr, err_t) = stderr_buf.lock().map(|b| b.snapshot()).unwrap_or_default();
        JsExecResult {
            status,
            target: plan.display_target.clone(),
            runtime: plan.runtime.clone(),
            duration_ms: started.elapsed().as_millis() as u64,
            exit_code,
            signal,
            stdout,
            stderr,
            reason,
            detail,
            recovery,
            truncated: (out_t || err_t).then_some((out_t, err_t)),
        }
    };

    for step in &plan.steps {
        let elapsed = started.elapsed().as_millis() as u64;
        let remaining = effective_timeout.saturating_sub(elapsed).max(1);
        let step_stdin = if step.kind == StepKind::Execute {
            stdin_data.clone()
        } else {
            None
        };
        let outcome = run_single_step(
            step,
            StepRunContext {
                cwd: &plan.cwd,
                env,
                stdin_data: step_stdin,
                timeout_ms: remaining,
                stdout_buf: Arc::clone(&stdout_buf),
                stderr_buf: Arc::clone(&stderr_buf),
                stream_live,
            },
        );

        if let Some((missing, msg)) = outcome.spawn_error {
            if missing {
                let (detail, recovery) =
                    build_missing_runtime_recovery(&step.command, &plan.runtime);
                return finish_result(
                    "error",
                    None,
                    None,
                    Some("missing-runtime"),
                    Some(detail),
                    Some(recovery),
                );
            }
            return finish_result(
                "error",
                None,
                None,
                Some("spawn-failed"),
                Some(format!("Failed to start {}: {msg}", step.command)),
                None,
            );
        }
        if outcome.timed_out {
            return finish_result(
                "timeout",
                outcome.exit_code,
                outcome.signal,
                Some("timeout"),
                Some(format!("Run timed out after {effective_timeout}ms.")),
                None,
            );
        }
        if outcome.output_closed {
            return finish_result(OUTPUT_CLOSED, None, None, None, None, None);
        }
        if outcome.stopped {
            return finish_result(
                "stopped",
                outcome.exit_code,
                outcome.signal,
                Some("stopped"),
                Some("Run stopped by SIGINT, SIGTERM, or SIGHUP.".to_string()),
                None,
            );
        }
        if outcome.exit_code != Some(0) || outcome.signal.is_some() {
            let code_label = outcome
                .exit_code
                .map(|c| c.to_string())
                .or_else(|| outcome.signal.clone())
                .unwrap_or_else(|| "unknown".to_string());
            let (reason, detail) = if step.kind == StepKind::Prepare {
                (
                    "prepare-failed",
                    format!("Runtime preparation exited with code {code_label}."),
                )
            } else {
                (
                    "non-zero-exit",
                    format!("Program exited with code {code_label}."),
                )
            };
            return finish_result(
                "error",
                outcome.exit_code,
                outcome.signal,
                Some(reason),
                Some(detail),
                None,
            );
        }
    }

    let no_steps_detail = plan
        .steps
        .is_empty()
        .then(|| "Execution plan contained no steps.".to_string());
    finish_result("success", Some(0), None, None, no_steps_detail, None)
}

pub fn emit_execution(
    opts: OutputOpts,
    result: &JsExecResult,
    extra: Vec<(&str, Value)>,
    label: &str,
    streams_already_emitted: bool,
) -> ExitCode {
    if result.status == OUTPUT_CLOSED {
        return ExitCode::SUCCESS;
    }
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
        if matches!(
            write_stdout_raw(&format!("{body}\n")),
            Err(ErrorKind::BrokenPipe)
        ) {
            return ExitCode::SUCCESS;
        }
    } else {
        if !streams_already_emitted
            && !result.stdout.is_empty()
            && matches!(write_stdout_raw(&result.stdout), Err(ErrorKind::BrokenPipe))
        {
            return ExitCode::SUCCESS;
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

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    #[test]
    fn a_reaped_pid_is_never_signalled_directly() {
        // Not a group leader, so only the direct-PID fallback could reach it.
        let mut child = Command::new("sleep").arg("30").spawn().unwrap();
        kill_process_tree(child.id(), libc::SIGKILL, true);
        std::thread::sleep(Duration::from_millis(100));
        let survived = child.try_wait().unwrap().is_none();
        kill_process_tree(child.id(), libc::SIGKILL, false);
        child.wait().unwrap();
        assert!(survived);
    }
}
