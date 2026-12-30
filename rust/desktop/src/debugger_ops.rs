use std::collections::{BTreeSet, HashMap};
use std::env;
use std::fs;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, mpsc};
use std::thread;
use std::time::{Duration, Instant};

use serde_json::{Map, Value, json};

use crate::dap_client::{DapClient, DapTransition, NativeDapSession, NativeDapSessionConfig};
use crate::fs_permissions::{FsSandbox, is_safe_entry_name, normalize_lexical_path, user_home_dir};
use crate::ipc::generate_uuid_v4;
use crate::project_tests::venv_pythons;
use crate::runners::{
    ActiveRun, build_runner_env, create_private_temp_dir, find_executable, find_executable_in_env,
    kill_process_tree, run_command_bounded,
};

const MAX_SOURCE_BYTES: usize = 1_000_000;
const MAX_BREAKPOINTS: usize = 100;
const MAX_WATCHES: usize = 20;
const MAX_WATCH_LENGTH: usize = 512;
const MAX_ARGS: usize = 64;
const MAX_ARG_LENGTH: usize = 4_096;
const MAX_TAB_ID_LENGTH: usize = 128;
const MAX_USER_ENV_VARS: usize = 100;
const MAX_USER_ENV_KEY_LENGTH: usize = 128;
const MAX_USER_ENV_VALUE_LENGTH: usize = 32 * 1024;
const MAX_DELVE_STARTUP_LINE_BYTES: usize = 16 * 1024;
const MAX_DELVE_STDERR_BYTES: usize = 4 * 1024;
const MAX_DEBUG_SESSIONS: usize = 8;
const MAX_PROTOCOL_LINE_BYTES: usize = 2 * 1024 * 1024;
const PYTHON_PROBE_TIMEOUT: Duration = Duration::from_secs(5);
const TOOL_PROBE_TIMEOUT: Duration = Duration::from_secs(5);
const GO_DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(120);
const DELVE_START_TIMEOUT: Duration = Duration::from_secs(5);
const DAP_LAUNCH_TIMEOUT: Duration = Duration::from_secs(45);
const DAP_COMMAND_TIMEOUT: Duration = Duration::from_secs(15);
const RUST_COMPILE_TIMEOUT: Duration = Duration::from_secs(30);
const DEBUG_COMMAND_TIMEOUT: Duration = Duration::from_secs(30);

const PYTHON_BDB_DRIVER: &str = r#"
import bdb
import io
import json
import os
import sys
import traceback

PROTOCOL_OUT = os.fdopen(os.dup(sys.stdout.fileno()), "w", encoding="utf-8", buffering=1)
PROTOCOL_IN = os.fdopen(os.dup(sys.stdin.fileno()), "r", encoding="utf-8")

# Child processes inherit fds 0 to 2, so those must not reach the protocol pipes.
CHILD_FILE = os.path.join(os.path.dirname(os.path.abspath(__file__)), "child-output")
os.dup2(os.open(os.devnull, os.O_RDONLY), 0)
CHILD_WRITE = os.open(CHILD_FILE, os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600)
os.dup2(CHILD_WRITE, 1)
os.dup2(CHILD_WRITE, 2)
CHILD_OUT = open(CHILD_FILE, "r", encoding="utf-8", errors="replace")

class BoundedBuffer(io.StringIO):
    def __init__(self, limit=262144):
        super().__init__()
        self.limit = limit
        self.truncated = False

    def write(self, s):
        cur = self.tell()
        if cur >= self.limit:
            self.truncated = True
            return len(s)
        take = s[: self.limit - cur]
        if len(take) < len(s):
            self.truncated = True
        return super().write(take)

    def drain(self):
        self.write(CHILD_OUT.read(self.limit + 1))
        text = self.getvalue()
        trunc = self.truncated
        self.seek(0)
        self.truncate(0)
        self.truncated = False
        return text, trunc

class LinguaDebugger(bdb.Bdb):
    def __init__(self, target_file, tab_id, breakpoints, watches, capture):
        super().__init__()
        self.target_file = self.canonic(os.path.realpath(target_file))
        self.tab_id = tab_id
        self.watches = list(watches)
        self.capture = capture
        self.stopped = False
        self.initial_continue = True
        self.has_breakpoints = bool(breakpoints)
        self._apply_breakpoints(breakpoints)

    def _apply_breakpoints(self, lines):
        self.clear_all_breaks()
        for ln in lines:
            if isinstance(ln, int) and ln > 0:
                self.set_break(self.target_file, ln)

    def _is_target(self, frame):
        return self.canonic(os.path.realpath(frame.f_code.co_filename)) == self.target_file

    def _format_locals(self, frame):
        out = {}
        for k, v in frame.f_locals.items():
            if k.startswith("__") and k.endswith("__"):
                continue
            try:
                rep = repr(v)
            except Exception as exc:
                rep = f"<unreprable: {exc}>"
            out[str(k)] = rep[:512]
        return out

    def _eval_watches(self, frame):
        out = {}
        for expr in self.watches:
            try:
                val = eval(expr, frame.f_globals, frame.f_locals)
                out[expr] = {"value": repr(val)[:512]}
            except BaseException as exc:
                out[expr] = {"error": (str(exc) or type(exc).__name__)[:256]}
        return out

    def _call_stack(self, frame):
        frames = []
        cur = frame
        while cur is not None and len(frames) < 32:
            if self._is_target(cur):
                frames.append({
                    "functionName": cur.f_code.co_name,
                    "line": cur.f_lineno,
                })
            cur = cur.f_back
        return frames

    def _frame_payload(self, frame, reason):
        return {
            "tabId": self.tab_id,
            "line": frame.f_lineno,
            "reason": reason,
            "locals": self._format_locals(frame),
            "callStack": self._call_stack(frame),
            "watchResults": self._eval_watches(frame),
        }

    def _emit(self, payload):
        PROTOCOL_OUT.write(json.dumps(payload) + "\n")
        PROTOCOL_OUT.flush()

    def _pause(self, frame, reason):
        if self.stopped:
            self.set_quit()
            return
        out_text, out_trunc = self.capture.drain()
        self._emit({
            "kind": "paused",
            "frame": self._frame_payload(frame, reason),
            "output": out_text,
            "outputTruncated": out_trunc,
        })
        while True:
            raw = PROTOCOL_IN.readline()
            if not raw:
                self.stopped = True
                self.set_quit()
                return
            try:
                cmd = json.loads(raw)
            except Exception:
                self.stopped = True
                self.set_quit()
                return
            action = cmd.get("cmd")
            if action == "continue":
                self.set_continue()
                return
            elif action == "step-over":
                self.set_next(frame)
                return
            elif action == "step-into":
                self.set_step()
                return
            elif action == "step-out":
                self.set_return(frame)
                return
            elif action == "sync-breakpoints":
                self._apply_breakpoints(cmd.get("breakpoints", []))
                self._emit({"kind": "synced"})
            elif action == "sync-watches":
                self.watches = list(cmd.get("watches", []))
                self._emit({
                    "kind": "paused",
                    "frame": self._frame_payload(frame, reason),
                    "output": "",
                    "outputTruncated": False,
                })
            elif action == "stop":
                self.stopped = True
                self.set_quit()
                return

    def user_line(self, frame):
        if not self._is_target(frame):
            return
        if self.initial_continue:
            self.initial_continue = False
            if self.has_breakpoints and not self.break_here(frame):
                self.set_continue()
                return
        reason = "user-breakpoint" if self.break_here(frame) else "step"
        self._pause(frame, reason)

def main():
    cfg = json.loads(PROTOCOL_IN.readline())
    target = cfg["target"]
    tab_id = cfg["tabId"]
    breakpoints = cfg.get("breakpoints", [])
    watches = cfg.get("watches", [])
    program_args = cfg.get("programArgs", [])
    # Added only now, so project files cannot replace the modules imported above.
    python_path = [p for p in cfg.get("pythonPath", []) if p]
    sys.path[0:1] = [os.path.dirname(target)] + python_path
    if python_path:
        os.environ["PYTHONPATH"] = os.pathsep.join(python_path)

    capture = BoundedBuffer()
    sys.stdin = io.StringIO("")
    sys.stdout = capture
    sys.stderr = capture
    sys.argv = [target] + list(program_args)

    dbg = LinguaDebugger(target, tab_id, breakpoints, watches, capture)
    try:
        with open(dbg.target_file, "r", encoding="utf-8") as fh:
            source = fh.read()
        code = compile(source, dbg.target_file, "exec")
        ns = {"__name__": "__main__", "__file__": dbg.target_file}
        dbg.run(code, ns, ns)
    except bdb.BdbQuit:
        pass
    except BaseException as exc:
        if not isinstance(exc, SystemExit):
            capture.write(traceback.format_exc())
            out_text, out_trunc = capture.drain()
            dbg._emit({
                "kind": "error",
                "reason": "process-exited",
                "message": f"{type(exc).__name__}: {exc}",
                "output": out_text,
                "outputTruncated": out_trunc,
            })
            return

    if dbg.stopped:
        dbg._emit({"kind": "stopped"})
    else:
        out_text, out_trunc = capture.drain()
        dbg._emit({
            "kind": "finished",
            "output": out_text,
            "outputTruncated": out_trunc,
        })

if __name__ == "__main__":
    main()
"#;

struct PythonSessionIo {
    stdin: ChildStdin,
    rx: mpsc::Receiver<Result<String, String>>,
    child: Child,
}

struct ActivePythonSession {
    root_id: Option<String>,
    temp_dir: PathBuf,
    stopped: AtomicBool,
    child_pid: Mutex<Option<u32>>,
    io: Mutex<Option<PythonSessionIo>>,
}

impl ActivePythonSession {
    fn spawn(
        python_bin: &Path,
        driver_file: &Path,
        cwd: &Path,
        env_map: HashMap<String, String>,
        root_id: Option<String>,
        temp_dir: PathBuf,
    ) -> Result<Self, String> {
        let mut cmd = Command::new(python_bin);
        cmd.env_clear()
            .envs(env_map)
            .arg("-u")
            .arg(driver_file)
            .current_dir(cwd)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        #[cfg(unix)]
        {
            use std::os::unix::process::CommandExt;
            cmd.process_group(0);
        }

        let mut child = cmd.spawn().map_err(|e| e.to_string())?;
        let pid = child.id();
        let (Some(stdin), Some(stdout)) = (child.stdin.take(), child.stdout.take()) else {
            kill_process_tree(pid);
            let _ = child.kill();
            let _ = child.wait();
            return Err("Python debugger stdio unavailable.".to_string());
        };

        let (tx, rx) = mpsc::channel::<Result<String, String>>();
        thread::spawn(move || {
            let mut reader = BufReader::new(stdout);
            loop {
                let mut line = Vec::new();
                let mut limited = reader.by_ref().take((MAX_PROTOCOL_LINE_BYTES + 1) as u64);
                match limited.read_until(b'\n', &mut line) {
                    Ok(0) => {
                        let _ = tx.send(Err("process-exited".to_string()));
                        break;
                    }
                    Ok(_) if line.len() > MAX_PROTOCOL_LINE_BYTES => {
                        let _ =
                            tx.send(Err("Debugger output exceeded protocol limit.".to_string()));
                        break;
                    }
                    Ok(_) => {
                        let text = String::from_utf8_lossy(&line).trim().to_string();
                        if tx.send(Ok(text)).is_err() {
                            break;
                        }
                    }
                    Err(err) => {
                        let _ = tx.send(Err(err.to_string()));
                        break;
                    }
                }
            }
        });

        Ok(Self {
            root_id,
            temp_dir,
            stopped: AtomicBool::new(false),
            child_pid: Mutex::new(Some(pid)),
            io: Mutex::new(Some(PythonSessionIo { stdin, rx, child })),
        })
    }

    fn send_and_read(&self, cmd: &Value, timeout: Duration) -> Result<Value, String> {
        let mut guard = self.io.lock().expect("pydbg io mutex");
        let Some(io) = guard.as_mut() else {
            return Err("process-exited".to_string());
        };
        let line = format!("{cmd}\n");
        io.stdin
            .write_all(line.as_bytes())
            .and_then(|_| io.stdin.flush())
            .map_err(|e| e.to_string())?;
        match io.rx.recv_timeout(timeout) {
            Ok(Ok(raw)) => serde_json::from_str::<Value>(&raw).map_err(|e| e.to_string()),
            Ok(Err(err)) => Err(err),
            Err(mpsc::RecvTimeoutError::Timeout) => Err("Debugger command timed out.".to_string()),
            Err(mpsc::RecvTimeoutError::Disconnected) => Err("process-exited".to_string()),
        }
    }

    /// Kill the child process tree immediately without blocking on `self.io`.
    fn force_kill(&self) {
        self.stopped.store(true, Ordering::SeqCst);
        if let Some(pid) = self.child_pid.lock().expect("pydbg pid mutex").take() {
            kill_process_tree(pid);
        }
    }

    /// Kill, reap, and clean up the staging temp directory.
    fn terminate(&self) {
        self.force_kill();
        if let Some(mut io) = self.io.lock().expect("pydbg io mutex").take() {
            let _ = io.child.kill();
            let _ = io.child.wait();
        }
        let _ = fs::remove_dir_all(&self.temp_dir);
    }
}

impl Drop for ActivePythonSession {
    fn drop(&mut self) {
        self.terminate();
    }
}

struct ParsedDebugRequest {
    session_id: String,
    tab_id: String,
    file_name: String,
    breakpoints: Vec<u64>,
    watches: Vec<String>,
    program_args: Vec<String>,
    user_env: Option<HashMap<String, String>>,
    root_id: Option<String>,
    cwd: Option<PathBuf>,
}

struct PreparingDapSession {
    runtime_name: &'static str,
    root_id: Option<String>,
    active: Arc<ActiveRun>,
}

struct PreparingDapGuard<'a> {
    service: &'a DebuggerService,
    session_id: String,
    active: Arc<ActiveRun>,
}

impl Drop for PreparingDapGuard<'_> {
    fn drop(&mut self) {
        let mut guard = self
            .service
            .preparing_dap_sessions
            .lock()
            .expect("preparing_dap_sessions mutex");
        if let Some(curr) = guard.get(&self.session_id)
            && Arc::ptr_eq(&curr.active, &self.active)
        {
            guard.remove(&self.session_id);
        }
    }
}

pub struct DebuggerService {
    sandbox: Arc<FsSandbox>,
    python_sessions: Mutex<HashMap<String, Arc<ActivePythonSession>>>,
    dap_sessions: Mutex<HashMap<String, Arc<NativeDapSession>>>,
    preparing_dap_sessions: Mutex<HashMap<String, PreparingDapSession>>,
}

impl DebuggerService {
    pub fn new(sandbox: Arc<FsSandbox>) -> Self {
        Self {
            sandbox,
            python_sessions: Mutex::new(HashMap::new()),
            dap_sessions: Mutex::new(HashMap::new()),
            preparing_dap_sessions: Mutex::new(HashMap::new()),
        }
    }

    pub fn handle_invoke(&self, channel: &str, args: &[Value]) -> Option<Result<Value, String>> {
        match channel {
            "debugger:python:start" => Some(Ok(self.python_start(args))),
            "debugger:python:command" => Some(Ok(self.python_command(args))),
            "debugger:python:sync-breakpoints" => Some(Ok(self.python_sync_breakpoints(args))),
            "debugger:python:sync-watches" => Some(Ok(self.python_sync_watches(args))),
            "debugger:python:stop" => Some(Ok(self.python_stop(args))),

            "debugger:go:start" => Some(Ok(self.go_start(args))),
            "debugger:go:command" => Some(Ok(self.dap_command("Go", args))),
            "debugger:go:sync-breakpoints" => Some(Ok(self.dap_sync_breakpoints("Go", args))),
            "debugger:go:sync-watches" => Some(Ok(self.dap_sync_watches("Go", args))),
            "debugger:go:stop" => Some(Ok(self.dap_stop("Go", args))),

            "debugger:rust:start" => Some(Ok(self.rust_start(args))),
            "debugger:rust:command" => Some(Ok(self.dap_command("Rust", args))),
            "debugger:rust:sync-breakpoints" => Some(Ok(self.dap_sync_breakpoints("Rust", args))),
            "debugger:rust:sync-watches" => Some(Ok(self.dap_sync_watches("Rust", args))),
            "debugger:rust:stop" => Some(Ok(self.dap_stop("Rust", args))),
            _ => None,
        }
    }

    pub fn stop_all(&self) {
        let sessions: Vec<Arc<ActivePythonSession>> = {
            let mut guard = self.python_sessions.lock().expect("python_sessions mutex");
            guard.drain().map(|(_, s)| s).collect()
        };
        for session in sessions {
            session.force_kill();
        }
        let preparing: Vec<Arc<ActiveRun>> = {
            let mut guard = self
                .preparing_dap_sessions
                .lock()
                .expect("preparing_dap_sessions mutex");
            guard.drain().map(|(_, p)| p.active).collect()
        };
        for active in preparing {
            active.stop();
        }
        let daps: Vec<Arc<NativeDapSession>> = {
            let mut guard = self.dap_sessions.lock().expect("dap_sessions mutex");
            guard.drain().map(|(_, s)| s).collect()
        };
        for session in &daps {
            session.force_kill();
        }
        // On quit nothing else would finish the cleanup.
        for session in daps {
            session.terminate();
        }
    }

    pub fn stop_for_root(&self, root_id: &str) {
        let to_stop: Vec<Arc<ActivePythonSession>> = {
            let mut guard = self.python_sessions.lock().expect("python_sessions mutex");
            let keys: Vec<String> = guard
                .iter()
                .filter(|(_, s)| s.root_id.as_deref() == Some(root_id))
                .map(|(k, _)| k.clone())
                .collect();
            keys.into_iter().filter_map(|k| guard.remove(&k)).collect()
        };
        for session in to_stop {
            session.force_kill();
        }
        let prep_to_stop: Vec<Arc<ActiveRun>> = {
            let mut guard = self
                .preparing_dap_sessions
                .lock()
                .expect("preparing_dap_sessions mutex");
            let keys: Vec<String> = guard
                .iter()
                .filter(|(_, p)| p.root_id.as_deref() == Some(root_id))
                .map(|(k, _)| k.clone())
                .collect();
            keys.into_iter()
                .filter_map(|k| guard.remove(&k).map(|p| p.active))
                .collect()
        };
        for active in prep_to_stop {
            active.stop();
        }
        let daps_to_stop: Vec<Arc<NativeDapSession>> = {
            let mut guard = self.dap_sessions.lock().expect("dap_sessions mutex");
            let keys: Vec<String> = guard
                .iter()
                .filter(|(_, s)| s.root_id.as_deref() == Some(root_id))
                .map(|(k, _)| k.clone())
                .collect();
            keys.into_iter().filter_map(|k| guard.remove(&k)).collect()
        };
        for session in daps_to_stop {
            session.force_kill();
        }
    }

    fn begin_dap_preparation(
        &self,
        session_id: &str,
        runtime_name: &'static str,
        root_id: Option<String>,
    ) -> PreparingDapGuard<'_> {
        let active = Arc::new(ActiveRun::new());
        let prev = self
            .preparing_dap_sessions
            .lock()
            .expect("preparing_dap_sessions mutex")
            .insert(
                session_id.to_string(),
                PreparingDapSession {
                    runtime_name,
                    root_id,
                    active: Arc::clone(&active),
                },
            );
        if let Some(old) = prev {
            old.active.stop();
        }
        PreparingDapGuard {
            service: self,
            session_id: session_id.to_string(),
            active,
        }
    }

    fn remove_dap_if_same(&self, sid: &str, session: &Arc<NativeDapSession>) {
        let mut guard = self.dap_sessions.lock().expect("dap_sessions mutex");
        if let Some(curr) = guard.get(sid)
            && Arc::ptr_eq(curr, session)
        {
            guard.remove(sid);
        }
    }

    fn remove_session_if_same(&self, sid: &str, session: &Arc<ActivePythonSession>) {
        let mut guard = self.python_sessions.lock().expect("python_sessions mutex");
        if let Some(curr) = guard.get(sid)
            && Arc::ptr_eq(curr, session)
        {
            guard.remove(sid);
        }
    }

    fn validate_common_request(
        &self,
        req: &Map<String, Value>,
    ) -> Result<ParsedDebugRequest, Value> {
        let session_id = req
            .get("sessionId")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty() && s.len() <= 128)
            .map(str::to_string)
            .unwrap_or_else(generate_uuid_v4);
        let Some(tab_id) = req
            .get("tabId")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty() && s.len() <= MAX_TAB_ID_LENGTH)
        else {
            return Err(debug_error("invalid-request", "Missing tabId."));
        };
        let Some(source) = req.get("source").and_then(Value::as_str) else {
            return Err(debug_error("invalid-request", "Missing source."));
        };
        if source.len() > MAX_SOURCE_BYTES {
            return Err(debug_error(
                "source-too-large",
                "Source exceeds 1 MB limit.",
            ));
        }
        let file_name = req
            .get("fileName")
            .and_then(Value::as_str)
            .filter(|s| is_safe_entry_name(s))
            .unwrap_or("main.py")
            .to_string();

        let breakpoints = normalize_breakpoints(req.get("breakpoints"));
        let watches = normalize_watches(req.get("watches"));

        let program_args: Vec<String> = req
            .get("programArgs")
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(Value::as_str)
                    .filter(|s| s.len() <= MAX_ARG_LENGTH)
                    .take(MAX_ARGS)
                    .map(str::to_string)
                    .collect()
            })
            .unwrap_or_default();

        let user_env = req.get("userEnv").and_then(Value::as_object).map(|obj| {
            obj.iter()
                .filter_map(|(k, v)| {
                    let s = v.as_str()?;
                    if !is_valid_env_key(k)
                        || s.len() > MAX_USER_ENV_VALUE_LENGTH
                        || s.contains('\0')
                    {
                        return None;
                    }
                    Some((k.clone(), s.to_string()))
                })
                .take(MAX_USER_ENV_VARS)
                .collect::<HashMap<String, String>>()
        });

        let (root_id, cwd) = if let Some(rid) = req
            .get("rootId")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
        {
            let rel = req
                .get("relativePath")
                .and_then(Value::as_str)
                .unwrap_or("");
            match self.sandbox.resolve_capability_path(rid, rel) {
                Ok(resolved) => {
                    let dir = if resolved.absolute_path.is_dir() {
                        resolved.absolute_path
                    } else {
                        resolved
                            .absolute_path
                            .parent()
                            .unwrap_or(&resolved.absolute_path)
                            .to_path_buf()
                    };
                    (Some(rid.to_string()), Some(dir))
                }
                Err(_) => {
                    return Err(debug_error(
                        "unapproved-path",
                        "Debug working directory is outside the approved project.",
                    ));
                }
            }
        } else {
            (None, None)
        };

        Ok(ParsedDebugRequest {
            session_id,
            tab_id: tab_id.to_string(),
            file_name,
            breakpoints,
            watches,
            program_args,
            user_env,
            root_id,
            cwd,
        })
    }

    fn python_start(&self, args: &[Value]) -> Value {
        let Some(req) = args.first().and_then(Value::as_object) else {
            return debug_error("invalid-request", "Invalid Python debug request.");
        };
        let parsed = match self.validate_common_request(req) {
            Ok(p) => p,
            Err(err_val) => return err_val,
        };
        let ParsedDebugRequest {
            session_id,
            tab_id,
            file_name,
            breakpoints,
            watches,
            program_args,
            user_env,
            root_id,
            cwd,
        } = parsed;
        let source = req.get("source").and_then(Value::as_str).unwrap_or("");

        {
            let guard = self.python_sessions.lock().expect("python_sessions mutex");
            if guard.len() >= MAX_DEBUG_SESSIONS && !guard.contains_key(&session_id) {
                return debug_error(
                    "command-failed",
                    "Too many concurrent Python debug sessions.",
                );
            }
        }

        let Some(python_bin) = find_python_executable(cwd.as_deref()) else {
            return debug_error("binary-missing", "Python 3 binary not found on PATH.");
        };

        let temp_dir = env::temp_dir().join(format!("lingua-pydbg-{}", generate_uuid_v4()));
        if create_private_temp_dir(&temp_dir).is_err() {
            return debug_error(
                "command-failed",
                "Failed to create debugger staging directory.",
            );
        }
        // Python puts the driver's folder first on its path, so the program lives in another one.
        let program_dir = temp_dir.join("program");
        let target_file = program_dir.join(&file_name);
        let driver_file = temp_dir.join("driver.py");
        if fs::create_dir(&program_dir).is_err()
            || fs::write(&target_file, source).is_err()
            || fs::write(&driver_file, PYTHON_BDB_DRIVER).is_err()
        {
            let _ = fs::remove_dir_all(&temp_dir);
            return debug_error("command-failed", "Failed to write debugger staging files.");
        }

        let effective_cwd = cwd.as_deref().unwrap_or(&program_dir);
        let mut env_map = build_runner_env(user_env.as_ref(), false);
        let mut python_path: Vec<PathBuf> = cwd.iter().cloned().collect();
        if let Some(own) = env_map.remove("PYTHONPATH") {
            python_path.extend(env::split_paths(&own));
        }
        let session = match ActivePythonSession::spawn(
            &python_bin,
            &driver_file,
            effective_cwd,
            env_map,
            root_id,
            temp_dir.clone(),
        ) {
            Ok(s) => Arc::new(s),
            Err(err) => {
                let _ = fs::remove_dir_all(&temp_dir);
                return debug_error("command-failed", &err);
            }
        };

        // Track before running so stop/stop_all/stop_for_root can interrupt startup immediately.
        {
            let mut guard = self.python_sessions.lock().expect("python_sessions mutex");
            if let Some(prev) = guard.insert(session_id.clone(), Arc::clone(&session)) {
                prev.force_kill();
            }
        }

        // A project revoked before the insert found no session to stop.
        if let Some(id) = &session.root_id
            && self.sandbox.resolve_capability_path(id, "").is_err()
        {
            self.remove_session_if_same(&session_id, &session);
            session.terminate();
            return debug_error(
                "unapproved-path",
                "Debug working directory is outside the approved project.",
            );
        }

        let init_msg = json!({
            "target": target_file.to_string_lossy(),
            "tabId": tab_id,
            "breakpoints": breakpoints,
            "watches": watches,
            "programArgs": program_args,
            "pythonPath": python_path,
        });
        let reply = session.send_and_read(&init_msg, DEBUG_COMMAND_TIMEOUT);
        self.settle(&session_id, &session, reply)
    }

    /// Close the session unless its program is paused, and report why it ended.
    fn settle(
        &self,
        sid: &str,
        session: &Arc<ActivePythonSession>,
        reply: Result<Value, String>,
    ) -> Value {
        if reply.as_ref().is_ok_and(|v| v["kind"] == "paused") {
            return attach_session_id(reply.unwrap_or_default(), sid);
        }
        let was_stopped = session.stopped.load(Ordering::SeqCst);
        self.remove_session_if_same(sid, session);
        session.terminate();
        match reply {
            Ok(v) => attach_session_id(v, sid),
            Err(_) if was_stopped => json!({ "kind": "stopped", "sessionId": sid }),
            Err(err) if err == "process-exited" => debug_error("process-exited", &err),
            Err(err) => debug_error("command-failed", &err),
        }
    }

    fn python_command(&self, args: &[Value]) -> Value {
        let Some(sid) = args.first().and_then(Value::as_str) else {
            return session_not_found();
        };
        let Some(cmd_str) = args
            .get(1)
            .and_then(Value::as_str)
            .filter(|c| matches!(*c, "continue" | "step-over" | "step-into" | "step-out"))
        else {
            return debug_error("invalid-request", "Invalid step command.");
        };

        let session = {
            let guard = self.python_sessions.lock().expect("python_sessions mutex");
            match guard.get(sid) {
                Some(s) => Arc::clone(s),
                None => return session_not_found(),
            }
        };

        let reply = session.send_and_read(&json!({ "cmd": cmd_str }), DEBUG_COMMAND_TIMEOUT);
        self.settle(sid, &session, reply)
    }

    fn python_sync_breakpoints(&self, args: &[Value]) -> Value {
        let Some(sid) = args.first().and_then(Value::as_str) else {
            return session_not_found();
        };
        let breakpoints: Vec<u64> = args
            .get(1)
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(Value::as_u64)
                    .filter(|n| *n > 0)
                    .take(MAX_BREAKPOINTS)
                    .collect()
            })
            .unwrap_or_default();

        let session = {
            let guard = self.python_sessions.lock().expect("python_sessions mutex");
            match guard.get(sid) {
                Some(s) => Arc::clone(s),
                None => return session_not_found(),
            }
        };

        match session.send_and_read(
            &json!({ "cmd": "sync-breakpoints", "breakpoints": breakpoints }),
            DEBUG_COMMAND_TIMEOUT,
        ) {
            Ok(v) => attach_session_id(v, sid),
            Err(err) => {
                self.remove_session_if_same(sid, &session);
                session.terminate();
                debug_error("command-failed", &err)
            }
        }
    }

    fn python_sync_watches(&self, args: &[Value]) -> Value {
        let Some(sid) = args.first().and_then(Value::as_str) else {
            return session_not_found();
        };
        let watches: Vec<String> = args
            .get(1)
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(Value::as_str)
                    .filter(|s| !s.is_empty() && s.len() <= MAX_WATCH_LENGTH)
                    .take(MAX_WATCHES)
                    .map(str::to_string)
                    .collect()
            })
            .unwrap_or_default();

        let session = {
            let guard = self.python_sessions.lock().expect("python_sessions mutex");
            match guard.get(sid) {
                Some(s) => Arc::clone(s),
                None => return session_not_found(),
            }
        };

        match session.send_and_read(
            &json!({ "cmd": "sync-watches", "watches": watches }),
            DEBUG_COMMAND_TIMEOUT,
        ) {
            Ok(v) => attach_session_id(v, sid),
            Err(err) => {
                self.remove_session_if_same(sid, &session);
                session.terminate();
                debug_error("command-failed", &err)
            }
        }
    }

    fn python_stop(&self, args: &[Value]) -> Value {
        let Some(sid) = args.first().and_then(Value::as_str) else {
            return session_not_found();
        };
        let removed = self
            .python_sessions
            .lock()
            .expect("python_sessions mutex")
            .remove(sid);
        if let Some(session) = removed {
            session.force_kill();
            json!({ "kind": "stopped", "sessionId": sid })
        } else {
            session_not_found()
        }
    }

    fn register_dap_session(
        &self,
        session_id: &str,
        root_id: Option<&str>,
        prep: &PreparingDapGuard<'_>,
        session: Arc<NativeDapSession>,
    ) -> Result<(), Value> {
        let replaced: Vec<Arc<NativeDapSession>> = {
            // Held for the whole transfer, so a stop finds either the preparation or the session.
            let mut preparing = self
                .preparing_dap_sessions
                .lock()
                .expect("preparing_dap_sessions mutex");
            if !preparing
                .get(session_id)
                .is_some_and(|p| Arc::ptr_eq(&p.active, &prep.active))
            {
                drop(preparing);
                session.terminate();
                return Err(json!({ "kind": "stopped", "sessionId": session_id }));
            }
            if let Some(rid) = root_id
                && self.sandbox.resolve_capability_path(rid, "").is_err()
            {
                drop(preparing);
                session.terminate();
                return Err(debug_error(
                    "unapproved-path",
                    "Working directory root was revoked.",
                ));
            }
            let mut guard = self.dap_sessions.lock().expect("dap_sessions mutex");
            // The window debugs one program per runtime, so a new session ends the previous one.
            let previous: Vec<String> = guard
                .iter()
                .filter(|(id, s)| *id == session_id || s.runtime_name() == session.runtime_name())
                .map(|(id, _)| id.clone())
                .collect();
            let replaced = previous.iter().filter_map(|id| guard.remove(id)).collect();
            guard.insert(session_id.to_string(), session);
            preparing.remove(session_id);
            replaced
        };
        for old in replaced {
            old.force_kill();
        }
        Ok(())
    }

    fn settle_dap(
        &self,
        sid: &str,
        session: &Arc<NativeDapSession>,
        transition: Result<DapTransition, String>,
        command: Option<&str>,
        is_start: bool,
    ) -> Value {
        let (output, output_truncated) = session.drain_output();
        match transition {
            Ok(DapTransition::Finished) => {
                self.remove_dap_if_same(sid, session);
                if session.is_stopped() {
                    return json!({ "kind": "stopped", "sessionId": sid });
                }
                let mut out = json!({
                    "kind": "finished",
                    "sessionId": sid,
                    "output": output,
                });
                if output_truncated {
                    out["outputTruncated"] = Value::Bool(true);
                }
                out
            }
            Ok(DapTransition::Stopped { reason, .. }) => {
                let pause_reason =
                    classify_pause_reason(&reason, command, session.has_breakpoints());
                match session.inspect(pause_reason) {
                    Ok(frame) => {
                        let mut out = json!({
                            "kind": "paused",
                            "sessionId": sid,
                            "frame": frame,
                            "output": output,
                        });
                        if output_truncated {
                            out["outputTruncated"] = Value::Bool(true);
                        }
                        out
                    }
                    Err(err) => {
                        self.remove_dap_if_same(sid, session);
                        let was_stopped = session.is_stopped();
                        session.terminate();
                        if was_stopped {
                            json!({ "kind": "stopped", "sessionId": sid })
                        } else {
                            debug_error("command-failed", &err)
                        }
                    }
                }
            }
            Err(err) => {
                self.remove_dap_if_same(sid, session);
                let was_stopped = session.is_stopped();
                session.terminate();
                if was_stopped {
                    return json!({ "kind": "stopped", "sessionId": sid });
                }
                let reason = if is_start {
                    classify_dap_start_failure(&err)
                } else {
                    "command-failed"
                };
                let mut resp = debug_error(reason, &err);
                if !output.is_empty() {
                    resp["output"] = Value::String(output);
                }
                if output_truncated {
                    resp["outputTruncated"] = Value::Bool(true);
                }
                resp
            }
        }
    }

    fn go_start(&self, args: &[Value]) -> Value {
        let Some(req) = args.first().and_then(Value::as_object) else {
            return debug_error("invalid-request", "Invalid Go debug request.");
        };
        let parsed = match self.validate_common_request(req) {
            Ok(p) => p,
            Err(err_val) => return err_val,
        };
        let source = req.get("source").and_then(Value::as_str).unwrap_or("");
        let mut env_map = build_runner_env(parsed.user_env.as_ref(), false);
        let toolchain = env_map
            .get("GOTOOLCHAIN")
            .map(|v| v.trim().to_string())
            .filter(|v| !v.is_empty());
        env_map.insert(
            "GOTOOLCHAIN".to_string(),
            toolchain.clone().unwrap_or_else(|| "local".to_string()),
        );

        let prep = self.begin_dap_preparation(&parsed.session_id, "Go", parsed.root_id.clone());
        let Some(dlv_bin) = resolve_delve_binary(&env_map, &prep.active) else {
            if prep.active.cancelled.load(Ordering::SeqCst) {
                return json!({ "kind": "stopped", "sessionId": parsed.session_id });
            }
            return debug_error("binary-missing", "Delve (dlv) binary not found on PATH.");
        };
        if prep.active.cancelled.load(Ordering::SeqCst) {
            return json!({ "kind": "stopped", "sessionId": parsed.session_id });
        }

        let temp_dir = env::temp_dir().join(format!("lingua-go-debug-{}", generate_uuid_v4()));
        if create_private_temp_dir(&temp_dir).is_err() {
            return debug_error("command-failed", "Failed to create Go debug staging dir.");
        }
        let temp_dir = normalize_lexical_path(
            &fs::canonicalize(&temp_dir).unwrap_or_else(|_| temp_dir.clone()),
        );
        // Go skips files by name (`_test`, `_linux`, a leading `_`), so the tab's name is not used.
        let script_path = temp_dir.join("main.go");
        let go_version = detect_go_mod_version(&env_map, &prep.active);
        if prep.active.cancelled.load(Ordering::SeqCst) {
            let _ = fs::remove_dir_all(&temp_dir);
            return json!({ "kind": "stopped", "sessionId": parsed.session_id });
        }
        if go_version.is_none()
            && let Some(name) = toolchain
        {
            let _ = fs::remove_dir_all(&temp_dir);
            return debug_error(
                "command-failed",
                &format!(
                    "Go could not use GOTOOLCHAIN={name}. Check that version and your connection."
                ),
            );
        }
        let go_version = go_version.unwrap_or_else(|| "1.21".to_string());
        let go_mod = format!("module lingua_debug\n\ngo {go_version}\n");
        if fs::write(&script_path, source).is_err()
            || fs::write(temp_dir.join("go.mod"), go_mod).is_err()
        {
            let _ = fs::remove_dir_all(&temp_dir);
            return debug_error("command-failed", "Failed to write Go debug staging files.");
        }

        let (mut child, addr) = match spawn_delve_dap(&dlv_bin, &temp_dir, &env_map, &prep.active) {
            Ok(v) => v,
            Err(err) => {
                let _ = fs::remove_dir_all(&temp_dir);
                if prep.active.cancelled.load(Ordering::SeqCst) {
                    return json!({ "kind": "stopped", "sessionId": parsed.session_id });
                }
                return debug_error("command-failed", &err);
            }
        };

        let client = match DapClient::connect_tcp(addr, DELVE_START_TIMEOUT, "Delve DAP") {
            Ok(c) => c,
            Err(err) => {
                kill_process_tree(child.id());
                let _ = child.wait();
                let _ = fs::remove_dir_all(&temp_dir);
                if prep.active.cancelled.load(Ordering::SeqCst) {
                    return json!({ "kind": "stopped", "sessionId": parsed.session_id });
                }
                return debug_error("command-failed", &err);
            }
        };

        let cwd = parsed
            .cwd
            .as_deref()
            .map(normalize_lexical_path)
            .unwrap_or_else(|| temp_dir.clone());
        let env_json: Map<String, Value> = env_map
            .iter()
            .map(|(k, v)| (k.clone(), Value::String(v.clone())))
            .collect();
        let mut launch_args = Map::new();
        launch_args.insert("name".to_string(), json!("Lingua Go debug"));
        launch_args.insert("type".to_string(), json!("go"));
        launch_args.insert("request".to_string(), json!("launch"));
        launch_args.insert("mode".to_string(), json!("debug"));
        launch_args.insert("program".to_string(), json!(temp_dir.to_string_lossy()));
        launch_args.insert("cwd".to_string(), json!(cwd.to_string_lossy()));
        launch_args.insert("args".to_string(), json!(parsed.program_args));
        launch_args.insert("env".to_string(), Value::Object(env_json));
        launch_args.insert("stopOnEntry".to_string(), Value::Bool(false));
        launch_args.insert("hideSystemGoroutines".to_string(), Value::Bool(true));
        launch_args.insert("stackTraceDepth".to_string(), json!(50));
        // Without this the program writes to Delve's own streams, which are discarded.
        launch_args.insert("outputMode".to_string(), json!("remote"));

        let session = Arc::new(NativeDapSession::new(
            NativeDapSessionConfig {
                runtime_name: "Go",
                tab_id: parsed.tab_id,
                root_id: parsed.root_id.clone(),
                script_path,
                temp_dir,
                single_thread_commands: true,
                launch_timeout: DAP_LAUNCH_TIMEOUT,
                command_timeout: DAP_COMMAND_TIMEOUT,
            },
            client,
            Some(child),
            parsed.breakpoints,
            parsed.watches,
        ));

        if let Err(err_val) = self.register_dap_session(
            &parsed.session_id,
            parsed.root_id.as_deref(),
            &prep,
            Arc::clone(&session),
        ) {
            return err_val;
        }
        let transition = session.start("go", launch_args, Some("main.main"));
        self.settle_dap(&parsed.session_id, &session, transition, None, true)
    }

    fn rust_start(&self, args: &[Value]) -> Value {
        let Some(req) = args.first().and_then(Value::as_object) else {
            return debug_error("invalid-request", "Invalid Rust debug request.");
        };
        let parsed = match self.validate_common_request(req) {
            Ok(p) => p,
            Err(err_val) => return err_val,
        };
        let source = req.get("source").and_then(Value::as_str).unwrap_or("");
        let mut env_map = build_runner_env(parsed.user_env.as_ref(), false);
        for key in ["LLDB_DAP", "DEVELOPER_DIR", "RUSTC"] {
            if !env_map.contains_key(key)
                && let Ok(val) = env::var(key)
                && !val.is_empty()
            {
                env_map.insert(key.to_string(), val);
            }
        }

        let prep = self.begin_dap_preparation(&parsed.session_id, "Rust", parsed.root_id.clone());
        let Some((rustc_bin, rustc_version)) = resolve_rust_compiler(&env_map, &prep.active) else {
            if prep.active.cancelled.load(Ordering::SeqCst) {
                return json!({ "kind": "stopped", "sessionId": parsed.session_id });
            }
            return debug_error("rustc-missing", "rustc compiler not found on PATH.");
        };
        let Some(lldb_dap_bin) = resolve_lldb_dap_binary(&env_map, &prep.active) else {
            if prep.active.cancelled.load(Ordering::SeqCst) {
                return json!({ "kind": "stopped", "sessionId": parsed.session_id });
            }
            return debug_error("lldb-dap-missing", "lldb-dap binary not found.");
        };
        if prep.active.cancelled.load(Ordering::SeqCst) {
            return json!({ "kind": "stopped", "sessionId": parsed.session_id });
        }

        let temp_dir = env::temp_dir().join(format!("lingua-rust-debug-{}", generate_uuid_v4()));
        if create_private_temp_dir(&temp_dir).is_err() {
            return debug_error("command-failed", "Failed to create Rust debug staging dir.");
        }
        let temp_dir = normalize_lexical_path(
            &fs::canonicalize(&temp_dir).unwrap_or_else(|_| temp_dir.clone()),
        );
        let rs_file_name = ensure_ext(&parsed.file_name, ".rs", "main.rs");
        let script_path = temp_dir.join(rs_file_name);
        if fs::write(&script_path, source).is_err() {
            let _ = fs::remove_dir_all(&temp_dir);
            return debug_error("command-failed", "Failed to write Rust debug source.");
        }

        let binary_path = temp_dir.join(if cfg!(target_os = "windows") {
            "lingua-debug.exe"
        } else {
            "lingua-debug"
        });
        let edition =
            resolve_rust_edition(req.get("edition").and_then(Value::as_str), &rustc_version);
        let script_str = script_path.to_string_lossy().into_owned();
        let bin_str = binary_path.to_string_lossy().into_owned();
        let compile = run_command_bounded(
            &rustc_bin,
            &[
                "--edition",
                edition,
                "--crate-name",
                "lingua_debug",
                "-g",
                &script_str,
                "-o",
                &bin_str,
            ],
            Some(&temp_dir),
            &env_map,
            None,
            RUST_COMPILE_TIMEOUT,
            Some(&prep.active),
        );
        if prep.active.cancelled.load(Ordering::SeqCst) {
            let _ = fs::remove_dir_all(&temp_dir);
            return json!({ "kind": "stopped", "sessionId": parsed.session_id });
        }
        match compile {
            Ok(out) if !out.timed_out && out.exit_code == 0 => {}
            Ok(out) => {
                let mut combined = String::new();
                if out.timed_out {
                    combined.push_str("Rust compilation timed out.\n");
                }
                if !out.stderr.is_empty() {
                    combined.push_str(&out.stderr);
                }
                if !out.stdout.is_empty() {
                    if !combined.is_empty() {
                        combined.push('\n');
                    }
                    combined.push_str(&out.stdout);
                }
                let _ = fs::remove_dir_all(&temp_dir);
                let mut resp = debug_error("compile-failed", "Rust debug compilation failed.");
                if !combined.is_empty() {
                    resp["output"] = Value::String(combined);
                }
                if out.stdout_truncated {
                    resp["outputTruncated"] = Value::Bool(true);
                }
                return resp;
            }
            Err(err) => {
                let _ = fs::remove_dir_all(&temp_dir);
                return debug_error("compile-failed", &err);
            }
        }

        let mut cmd = Command::new(&lldb_dap_bin);
        cmd.current_dir(&temp_dir)
            .env_clear()
            .envs(&env_map)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        #[cfg(unix)]
        {
            use std::os::unix::process::CommandExt;
            cmd.process_group(0);
        }
        let mut child = match cmd.spawn() {
            Ok(c) => c,
            Err(err) => {
                let _ = fs::remove_dir_all(&temp_dir);
                return debug_error("command-failed", &err.to_string());
            }
        };
        let (Some(stdin), Some(stdout)) = (child.stdin.take(), child.stdout.take()) else {
            kill_process_tree(child.id());
            let _ = child.wait();
            let _ = fs::remove_dir_all(&temp_dir);
            return debug_error("command-failed", "LLDB DAP stdio unavailable.");
        };
        if let Some(mut stderr) = child.stderr.take() {
            thread::spawn(move || {
                let mut sink = [0u8; 4096];
                while stderr.read(&mut sink).unwrap_or(0) > 0 {}
            });
        }

        let client = DapClient::from_streams(Box::new(stdin), Box::new(stdout), "LLDB DAP");
        let cwd = parsed
            .cwd
            .as_deref()
            .map(normalize_lexical_path)
            .unwrap_or_else(|| temp_dir.clone());
        let env_json: Map<String, Value> = env_map
            .iter()
            .map(|(k, v)| (k.clone(), Value::String(v.clone())))
            .collect();
        let mut launch_args = Map::new();
        launch_args.insert("name".to_string(), json!("Lingua Rust debug"));
        launch_args.insert("type".to_string(), json!("lldb-dap"));
        launch_args.insert("request".to_string(), json!("launch"));
        launch_args.insert("program".to_string(), json!(binary_path.to_string_lossy()));
        launch_args.insert("cwd".to_string(), json!(cwd.to_string_lossy()));
        launch_args.insert("args".to_string(), json!(parsed.program_args));
        launch_args.insert("env".to_string(), Value::Object(env_json));
        launch_args.insert("stopOnEntry".to_string(), Value::Bool(false));

        let session = Arc::new(NativeDapSession::new(
            NativeDapSessionConfig {
                runtime_name: "Rust",
                tab_id: parsed.tab_id,
                root_id: parsed.root_id.clone(),
                script_path,
                temp_dir,
                single_thread_commands: false,
                launch_timeout: DAP_LAUNCH_TIMEOUT,
                command_timeout: DAP_COMMAND_TIMEOUT,
            },
            client,
            Some(child),
            parsed.breakpoints,
            parsed.watches,
        ));

        if let Err(err_val) = self.register_dap_session(
            &parsed.session_id,
            parsed.root_id.as_deref(),
            &prep,
            Arc::clone(&session),
        ) {
            return err_val;
        }
        let transition = session.start("lldb", launch_args, Some("lingua_debug::main"));
        self.settle_dap(&parsed.session_id, &session, transition, None, true)
    }

    fn dap_command(&self, runtime_name: &'static str, args: &[Value]) -> Value {
        let Some(sid) = args.first().and_then(Value::as_str) else {
            return session_not_found();
        };
        let Some(cmd_str) = args
            .get(1)
            .and_then(Value::as_str)
            .filter(|c| matches!(*c, "continue" | "step-over" | "step-into" | "step-out"))
        else {
            return debug_error("invalid-request", "Invalid step command.");
        };
        let session = {
            let guard = self.dap_sessions.lock().expect("dap_sessions mutex");
            match guard.get(sid).filter(|s| s.runtime_name() == runtime_name) {
                Some(s) => Arc::clone(s),
                None => return session_not_found(),
            }
        };
        if !session.is_paused() {
            return debug_error("invalid-request", "Debugger is not paused.");
        }
        let transition = session.step_command(cmd_str);
        self.settle_dap(sid, &session, transition, Some(cmd_str), false)
    }

    fn dap_sync_breakpoints(&self, runtime_name: &'static str, args: &[Value]) -> Value {
        let Some(sid) = args.first().and_then(Value::as_str) else {
            return session_not_found();
        };
        let breakpoints = normalize_breakpoints(args.get(1));
        let session = {
            let guard = self.dap_sessions.lock().expect("dap_sessions mutex");
            match guard.get(sid).filter(|s| s.runtime_name() == runtime_name) {
                Some(s) => Arc::clone(s),
                None => return session_not_found(),
            }
        };
        match session.set_breakpoints(&breakpoints) {
            Ok(()) => json!({ "kind": "synced", "sessionId": sid }),
            Err(err) => {
                self.remove_dap_if_same(sid, &session);
                let was_stopped = session.is_stopped();
                session.terminate();
                if was_stopped {
                    json!({ "kind": "stopped", "sessionId": sid })
                } else {
                    debug_error("command-failed", &err)
                }
            }
        }
    }

    fn dap_sync_watches(&self, runtime_name: &'static str, args: &[Value]) -> Value {
        let Some(sid) = args.first().and_then(Value::as_str) else {
            return session_not_found();
        };
        let watches = normalize_watches(args.get(1));
        let session = {
            let guard = self.dap_sessions.lock().expect("dap_sessions mutex");
            match guard.get(sid).filter(|s| s.runtime_name() == runtime_name) {
                Some(s) => Arc::clone(s),
                None => return session_not_found(),
            }
        };
        match session.sync_watches(watches) {
            Ok(Some(frame)) => json!({
                "kind": "paused",
                "sessionId": sid,
                "frame": frame,
                "output": "",
            }),
            Ok(None) => json!({ "kind": "synced", "sessionId": sid }),
            Err(err) => {
                self.remove_dap_if_same(sid, &session);
                let was_stopped = session.is_stopped();
                session.terminate();
                if was_stopped {
                    json!({ "kind": "stopped", "sessionId": sid })
                } else {
                    debug_error("command-failed", &err)
                }
            }
        }
    }

    fn dap_stop(&self, runtime_name: &'static str, args: &[Value]) -> Value {
        let Some(sid) = args.first().and_then(Value::as_str) else {
            return session_not_found();
        };
        let preparing = {
            let mut guard = self
                .preparing_dap_sessions
                .lock()
                .expect("preparing_dap_sessions mutex");
            if guard
                .get(sid)
                .is_some_and(|p| p.runtime_name == runtime_name)
            {
                guard.remove(sid).map(|p| p.active)
            } else {
                None
            }
        };
        if let Some(active) = preparing {
            active.stop();
            return json!({ "kind": "stopped", "sessionId": sid });
        }
        let removed = {
            let mut guard = self.dap_sessions.lock().expect("dap_sessions mutex");
            if guard
                .get(sid)
                .is_some_and(|s| s.runtime_name() == runtime_name)
            {
                guard.remove(sid)
            } else {
                None
            }
        };
        if let Some(session) = removed {
            session.force_kill();
            json!({ "kind": "stopped", "sessionId": sid })
        } else {
            session_not_found()
        }
    }
}

fn normalize_breakpoints(val: Option<&Value>) -> Vec<u64> {
    let mut unique = BTreeSet::new();
    if let Some(arr) = val.and_then(Value::as_array) {
        for n in arr.iter().filter_map(Value::as_u64).filter(|n| *n > 0) {
            unique.insert(n);
            if unique.len() >= MAX_BREAKPOINTS {
                break;
            }
        }
    }
    unique.into_iter().collect()
}

fn normalize_watches(val: Option<&Value>) -> Vec<String> {
    val.and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(str::trim)
                .filter(|s| {
                    !s.is_empty() && s.len() <= MAX_WATCH_LENGTH && !s.contains(['\r', '\n'])
                })
                .take(MAX_WATCHES)
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default()
}

fn is_valid_env_key(key: &str) -> bool {
    if key.is_empty() || key.len() > MAX_USER_ENV_KEY_LENGTH {
        return false;
    }
    let mut bytes = key.bytes();
    let Some(first) = bytes.next() else {
        return false;
    };
    (first.is_ascii_alphabetic() || first == b'_')
        && bytes.all(|b| b.is_ascii_alphanumeric() || b == b'_')
}

fn resolve_rust_edition(preference: Option<&str>, rustc_version: &str) -> &'static str {
    match preference {
        Some("2018") => "2018",
        Some("2021") => "2021",
        Some("2024") => "2024",
        _ => rust_edition_from_probe(rustc_version),
    }
}

fn rust_edition_from_probe(version: &str) -> &'static str {
    if let Some(rest) = version.split("rustc ").nth(1) {
        let ver: String = rest
            .chars()
            .take_while(|c| c.is_ascii_digit() || *c == '.')
            .collect();
        let mut parts = ver.split('.');
        if let (Some(maj), Some(min)) = (
            parts.next().and_then(|s| s.parse::<u32>().ok()),
            parts.next().and_then(|s| s.parse::<u32>().ok()),
        ) && (maj > 1 || (maj == 1 && min >= 85))
        {
            return "2024";
        }
    }
    "2021"
}

fn ensure_ext(file_name: &str, ext: &str, fallback: &str) -> String {
    if !is_safe_entry_name(file_name) {
        return fallback.to_string();
    }
    if file_name.ends_with(ext) {
        file_name.to_string()
    } else {
        fallback.to_string()
    }
}

fn classify_pause_reason(
    raw_reason: &str,
    command: Option<&str>,
    has_breakpoints: bool,
) -> &'static str {
    let lower = raw_reason.to_ascii_lowercase();
    if lower.contains("exception") || lower.contains("panic") || lower.contains("fatal") {
        return "exception";
    }
    if lower == "entry" || (command.is_none() && !has_breakpoints) {
        return "step";
    }
    if command.is_some_and(|c| c != "continue") {
        "step"
    } else {
        "user-breakpoint"
    }
}

fn classify_dap_start_failure(message: &str) -> &'static str {
    let lower = message.to_ascii_lowercase();
    if cfg!(target_os = "macos")
        && [
            "initialized event timed out",
            "launch timed out",
            "developer mode",
            "developer tools",
            "operation not permitted",
            "could not attach",
            "not allowed to attach",
            "attach failed",
        ]
        .iter()
        .any(|needle| lower.contains(needle))
    {
        "permission-required"
    } else {
        "command-failed"
    }
}

fn resolve_delve_binary(
    env_map: &HashMap<String, String>,
    active: &Arc<ActiveRun>,
) -> Option<PathBuf> {
    let name = if cfg!(target_os = "windows") {
        "dlv.exe"
    } else {
        "dlv"
    };
    let mut candidates = Vec::new();
    if let Some(found) = find_executable_in_env("dlv", env_map) {
        candidates.push(found);
    }
    if let Some(gopath) = env_map.get("GOPATH") {
        let sep = if cfg!(target_os = "windows") {
            ';'
        } else {
            ':'
        };
        if let Some(first) = gopath.split(sep).find(|s| !s.is_empty()) {
            candidates.push(PathBuf::from(first).join("bin").join(name));
        }
    }
    candidates.push(user_home_dir().join("go").join("bin").join(name));

    for cand in candidates {
        if active.cancelled.load(Ordering::SeqCst) {
            return None;
        }
        if !cand.is_file() {
            continue;
        }
        if run_command_bounded(
            &cand,
            &["version"],
            None,
            env_map,
            None,
            TOOL_PROBE_TIMEOUT,
            Some(active),
        )
        .is_ok_and(|out| !out.timed_out && out.exit_code == 0)
        {
            return Some(cand);
        }
    }
    None
}

fn detect_go_mod_version(
    env_map: &HashMap<String, String>,
    active: &Arc<ActiveRun>,
) -> Option<String> {
    // Naming a version can make the first `go` command download it.
    let names_version = env_map
        .get("GOTOOLCHAIN")
        .and_then(|v| v.strip_prefix("go"))
        .is_some_and(|v| v.starts_with(|c: char| c.is_ascii_digit()));
    let timeout = if names_version {
        GO_DOWNLOAD_TIMEOUT
    } else {
        TOOL_PROBE_TIMEOUT
    };
    if let Some(go_bin) = find_executable_in_env("go", env_map)
        && let Ok(out) = run_command_bounded(
            &go_bin,
            &["version"],
            None,
            env_map,
            None,
            timeout,
            Some(active),
        )
        && out.exit_code == 0
        && let Some(idx) = out.stdout.find("go1.")
    {
        let ver: String = out.stdout[idx + 2..]
            .chars()
            .take_while(|c| c.is_ascii_digit() || *c == '.')
            .collect();
        let mut parts = ver.split('.');
        if let (Some(maj), Some(min)) = (parts.next(), parts.next()) {
            return Some(format!("{maj}.{min}"));
        }
    }
    None
}

fn spawn_delve_dap(
    dlv_bin: &Path,
    program_dir: &Path,
    env_map: &HashMap<String, String>,
    active: &Arc<ActiveRun>,
) -> Result<(Child, SocketAddr), String> {
    let mut cmd = Command::new(dlv_bin);
    cmd.args(["dap", "--listen=127.0.0.1:0"])
        .current_dir(program_dir)
        .env_clear()
        .envs(env_map)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }
    let mut child = cmd.spawn().map_err(|e| e.to_string())?;
    let child_pid = child.id();
    *active.child_pid.lock().expect("child_pid mutex") = Some(child_pid);
    if active.cancelled.load(Ordering::SeqCst) {
        kill_process_tree(child_pid);
        let _ = child.wait();
        return Err("Go debugger stopped".to_string());
    }

    let (tx, rx) = mpsc::channel::<u16>();
    let stderr_tail = Arc::new(Mutex::new(String::new()));
    let found_port = Arc::new(AtomicBool::new(false));

    let watch_stream = |stream: Box<dyn Read + Send>,
                        tx: mpsc::Sender<u16>,
                        capture_tail: Option<Arc<Mutex<String>>>,
                        found: Arc<AtomicBool>| {
        thread::spawn(move || {
            let mut reader = BufReader::new(stream);
            let mut buf = Vec::new();
            while !found.load(Ordering::SeqCst) {
                buf.clear();
                let Ok(n) = (&mut reader)
                    .take(MAX_DELVE_STARTUP_LINE_BYTES as u64)
                    .read_until(b'\n', &mut buf)
                else {
                    break;
                };
                if n == 0 {
                    break;
                }
                let line = String::from_utf8_lossy(&buf);
                if let Some(port) = parse_delve_listen_port(&line) {
                    found.store(true, Ordering::SeqCst);
                    let _ = tx.send(port);
                    break;
                }
                if let Some(ref tail) = capture_tail {
                    let mut guard = tail.lock().expect("delve stderr mutex");
                    if guard.len() < MAX_DELVE_STDERR_BYTES {
                        let remaining = MAX_DELVE_STDERR_BYTES - guard.len();
                        let slice: String = line.chars().take(remaining).collect();
                        guard.push_str(&slice);
                    }
                }
            }
            drop(tx);
            // Drain remaining output in fixed chunks so dlv never blocks on a full pipe.
            let mut sink = [0u8; 4096];
            while reader.read(&mut sink).unwrap_or(0) > 0 {}
        });
    };
    if let Some(stdout) = child.stdout.take() {
        watch_stream(Box::new(stdout), tx.clone(), None, Arc::clone(&found_port));
    }
    if let Some(stderr) = child.stderr.take() {
        watch_stream(
            Box::new(stderr),
            tx.clone(),
            Some(Arc::clone(&stderr_tail)),
            Arc::clone(&found_port),
        );
    }
    drop(tx);

    let deadline = Instant::now() + DELVE_START_TIMEOUT;
    loop {
        if active.cancelled.load(Ordering::SeqCst) {
            kill_process_tree(child_pid);
            let _ = child.wait();
            return Err("Go debugger stopped".to_string());
        }
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            kill_process_tree(child_pid);
            let _ = child.wait();
            return Err("Delve DAP startup timed out.".to_string());
        }
        let slice = remaining.min(Duration::from_millis(50));
        match rx.recv_timeout(slice) {
            Ok(port) => {
                *active.child_pid.lock().expect("child_pid mutex") = None;
                return Ok((
                    child,
                    SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), port),
                ));
            }
            Err(mpsc::RecvTimeoutError::Timeout) => continue,
            Err(mpsc::RecvTimeoutError::Disconnected) => {
                kill_process_tree(child_pid);
                let _ = child.wait();
                let detail = stderr_tail
                    .lock()
                    .expect("delve stderr mutex")
                    .trim()
                    .to_string();
                if detail.is_empty() {
                    return Err("Delve DAP exited before listening.".to_string());
                }
                return Err(format!("Delve DAP exited before listening: {detail}"));
            }
        }
    }
}

fn parse_delve_listen_port(line: &str) -> Option<u16> {
    let idx = line.find("DAP server listening at:")?;
    let rest = line[idx + "DAP server listening at:".len()..].trim();
    let port_str = rest.strip_prefix("127.0.0.1:")?;
    let digits: String = port_str
        .chars()
        .take_while(|c| c.is_ascii_digit())
        .collect();
    digits.parse::<u16>().ok().filter(|&p| p > 0)
}

fn resolve_rust_compiler(
    env_map: &HashMap<String, String>,
    active: &Arc<ActiveRun>,
) -> Option<(PathBuf, String)> {
    let mut candidates = Vec::new();
    if let Some(explicit) = env_map.get("RUSTC").filter(|s| !s.is_empty()) {
        candidates.push(PathBuf::from(explicit));
    }
    if let Some(found) = find_executable_in_env("rustc", env_map) {
        candidates.push(found);
    }
    for cand in candidates {
        if active.cancelled.load(Ordering::SeqCst) {
            return None;
        }
        if let Ok(out) = run_command_bounded(
            &cand,
            &["--version"],
            None,
            env_map,
            None,
            TOOL_PROBE_TIMEOUT,
            Some(active),
        ) && !out.timed_out
            && out.exit_code == 0
        {
            return Some((cand, out.stdout));
        }
    }
    None
}

fn resolve_lldb_dap_binary(
    env_map: &HashMap<String, String>,
    active: &Arc<ActiveRun>,
) -> Option<PathBuf> {
    let mut candidates = Vec::new();
    if let Some(explicit) = env_map.get("LLDB_DAP").filter(|s| !s.is_empty()) {
        candidates.push(PathBuf::from(explicit));
    }
    if let Some(found) = find_executable_in_env("lldb-dap", env_map) {
        candidates.push(found);
    }
    #[cfg(target_os = "macos")]
    {
        if let Some(xcrun) = find_executable_in_env("xcrun", env_map)
            && let Ok(out) = run_command_bounded(
                &xcrun,
                &["--find", "lldb-dap"],
                None,
                env_map,
                None,
                TOOL_PROBE_TIMEOUT,
                Some(active),
            )
            && out.exit_code == 0
        {
            let trimmed = out.stdout.trim();
            if !trimmed.is_empty() {
                candidates.push(PathBuf::from(trimmed));
            }
        }
    }
    candidates.into_iter().find(|cand| {
        if active.cancelled.load(Ordering::SeqCst) {
            return false;
        }
        run_command_bounded(
            cand,
            &["--version"],
            None,
            env_map,
            None,
            TOOL_PROBE_TIMEOUT,
            Some(active),
        )
        .is_ok_and(|out| !out.timed_out && out.exit_code == 0)
    })
}

fn attach_session_id(mut val: Value, session_id: &str) -> Value {
    if let Some(obj) = val.as_object_mut() {
        obj.insert(
            "sessionId".to_string(),
            Value::String(session_id.to_string()),
        );
    }
    val
}

fn debug_error(reason: &str, message: &str) -> Value {
    json!({
        "kind": "error",
        "reason": reason,
        "message": message,
    })
}

/// The first interpreter that runs: a virtual environment can outlive the Python it links to.
fn find_python_executable(project: Option<&Path>) -> Option<PathBuf> {
    let names = if cfg!(target_os = "windows") {
        ["python", "python3"]
    } else {
        ["python3", "python"]
    };
    let env_map = build_runner_env(None, false);
    project
        .into_iter()
        .flat_map(venv_pythons)
        .chain(names.into_iter().filter_map(find_executable))
        .find(|bin| {
            let limit = PYTHON_PROBE_TIMEOUT;
            run_command_bounded(bin, &["--version"], None, &env_map, None, limit, None)
                .is_ok_and(|out| out.exit_code == 0)
        })
}

fn session_not_found() -> Value {
    debug_error("session-not-found", "Debug session not found.")
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    #[test]
    fn steps_through_real_python_session_and_enforces_validation() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock")
            .as_nanos();
        let user_data = env::temp_dir().join(format!("lingua-dbg-data-{nanos}"));
        let sandbox = Arc::new(FsSandbox::new(&user_data));
        let svc = Arc::new(DebuggerService::new(sandbox));

        // Unapproved rootId rejected cleanly.
        let unapproved = svc
            .handle_invoke(
                "debugger:python:start",
                &[json!({
                    "tabId": "t1",
                    "source": "x = 1\n",
                    "fileName": "main.py",
                    "rootId": "unknown-root",
                    "breakpoints": [1],
                    "watches": [],
                })],
            )
            .unwrap()
            .unwrap();
        assert_eq!(unapproved["kind"], "error");
        assert_eq!(unapproved["reason"], "unapproved-path");

        // Rust start never emits invalid "binary-missing" reason.
        let rust_res = svc
            .handle_invoke(
                "debugger:rust:start",
                &[json!({
                    "tabId": "t1",
                    "source": "fn main() { let x = 1; println!(\"{x}\"); }\n",
                    "fileName": "main.rs",
                    "breakpoints": [1],
                    "watches": [],
                })],
            )
            .unwrap()
            .unwrap();
        assert_ne!(rust_res["reason"], "binary-missing");
        if rust_res["kind"] == "error" {
            assert!(matches!(
                rust_res["reason"].as_str(),
                Some(
                    "rustc-missing" | "lldb-dap-missing" | "permission-required" | "command-failed"
                )
            ));
        } else {
            assert!(matches!(
                rust_res["kind"].as_str(),
                Some("paused" | "finished")
            ));
            if let Some(sid) = rust_res["sessionId"].as_str() {
                let _ = svc.handle_invoke("debugger:rust:stop", &[json!(sid)]);
            }
        }

        // Rust compile-failed surfaces compiler output cleanly when lldb-dap is present.
        let bad_rust = svc
            .handle_invoke(
                "debugger:rust:start",
                &[json!({
                    "tabId": "t1",
                    "source": "fn main( { broken\n",
                    "fileName": "main.rs",
                    "breakpoints": [1],
                    "watches": [],
                })],
            )
            .unwrap()
            .unwrap();
        assert_eq!(bad_rust["kind"], "error");
        assert!(matches!(
            bad_rust["reason"].as_str(),
            Some("compile-failed" | "lldb-dap-missing" | "rustc-missing")
        ));

        if find_python_executable(None).is_some() {
            // Entry-step pause when breakpoints is empty, delta-only output, and sync-watches.
            let source = "print('step1')\nx = 10\ny = x + 32\nprint('sum=', y)\n";
            let paused = svc
                .handle_invoke(
                    "debugger:python:start",
                    &[json!({
                        "tabId": "t1",
                        "source": source,
                        "fileName": "calc.py",
                        "breakpoints": [],
                        "watches": [],
                    })],
                )
                .unwrap()
                .unwrap();
            assert_eq!(paused["kind"], "paused");
            assert_eq!(paused["frame"]["reason"], "step");
            assert_eq!(paused["frame"]["line"], 1);
            let sid = paused["sessionId"].as_str().unwrap().to_string();

            // Step over print('step1') -> output arrives once here.
            let step1 = svc
                .handle_invoke("debugger:python:command", &[json!(sid), json!("step-over")])
                .unwrap()
                .unwrap();
            assert_eq!(step1["kind"], "paused");
            assert_eq!(step1["output"], "step1\n");

            // Step over x = 10 -> no duplicated 'step1' output.
            let step2 = svc
                .handle_invoke("debugger:python:command", &[json!(sid), json!("step-over")])
                .unwrap()
                .unwrap();
            assert_eq!(step2["kind"], "paused");
            assert_eq!(step2["output"], "");

            // sync-watches returns paused frame with evaluated watches and empty output.
            let synced = svc
                .handle_invoke(
                    "debugger:python:sync-watches",
                    &[json!(sid), json!(["x * 3"])],
                )
                .unwrap()
                .unwrap();
            assert_eq!(synced["kind"], "paused");
            assert_eq!(synced["output"], "");
            assert_eq!(synced["frame"]["watchResults"]["x * 3"]["value"], "30");

            // Continue finishes with only the remaining output (not step1).
            let finished = svc
                .handle_invoke("debugger:python:command", &[json!(sid), json!("continue")])
                .unwrap()
                .unwrap();
            assert_eq!(finished["kind"], "finished");
            assert_eq!(finished["output"], "sum= 42\n");

            // SyntaxError emits kind: error, reason: process-exited.
            let syntax_err = svc
                .handle_invoke(
                    "debugger:python:start",
                    &[json!({
                        "tabId": "t2",
                        "source": "def broken(:\n",
                        "fileName": "bad.py",
                        "breakpoints": [],
                        "watches": [],
                    })],
                )
                .unwrap()
                .unwrap();
            assert_eq!(syntax_err["kind"], "error");
            assert_eq!(syntax_err["reason"], "process-exited");

            // Stop interrupts a running sleep while continue is in flight.
            let sleepy = svc
                .handle_invoke(
                    "debugger:python:start",
                    &[json!({
                        "tabId": "t3",
                        "source": "import time\ntime.sleep(30)\n",
                        "fileName": "sleepy.py",
                        "breakpoints": [],
                        "watches": [],
                    })],
                )
                .unwrap()
                .unwrap();
            assert_eq!(sleepy["kind"], "paused");
            let sleepy_sid = sleepy["sessionId"].as_str().unwrap().to_string();
            let svc_bg = Arc::clone(&svc);
            let sid_bg = sleepy_sid.clone();
            let handle = thread::spawn(move || {
                svc_bg
                    .handle_invoke(
                        "debugger:python:command",
                        &[json!(sid_bg), json!("continue")],
                    )
                    .unwrap()
                    .unwrap()
            });
            thread::sleep(Duration::from_millis(100));
            let stopped = svc
                .handle_invoke("debugger:python:stop", &[json!(sleepy_sid)])
                .unwrap()
                .unwrap();
            assert_eq!(stopped["kind"], "stopped");
            let bg_res = handle.join().expect("continue join");
            assert_eq!(bg_res["kind"], "stopped");
        }

        let _ = fs::remove_dir_all(&user_data);
    }

    fn project(name: &str) -> (DebuggerService, Arc<FsSandbox>, String, PathBuf) {
        let root = env::temp_dir().join(format!("lingua-dbg-{name}-{}", generate_uuid_v4()));
        fs::create_dir_all(&root).unwrap();
        let sandbox = Arc::new(FsSandbox::new(&root.join("data")));
        let (root_id, _) = sandbox.mint_root(&root);
        (
            DebuggerService::new(Arc::clone(&sandbox)),
            sandbox,
            root_id,
            root,
        )
    }

    fn start(svc: &DebuggerService, request: Value) -> Value {
        let mut full =
            json!({ "tabId": "t1", "fileName": "main.py", "breakpoints": [], "watches": [] });
        for (key, value) in request.as_object().unwrap() {
            full[key] = value.clone();
        }
        svc.python_start(&[full])
    }

    #[test]
    fn child_output_and_watches_do_not_end_the_session() {
        if find_python_executable(None).is_none() {
            return;
        }
        let (svc, _, _, root) = project("child");
        let paused = start(
            &svc,
            json!({
                "source": "import subprocess, sys\nsubprocess.run([sys.executable, '-c', 'print(\"child\")'])\ny = 2\n",
                "breakpoints": [3],
                "watches": ["exit()"],
            }),
        );
        assert_eq!(paused["kind"], "paused", "{paused}");
        assert_eq!(paused["frame"]["line"], 3);
        assert_eq!(paused["output"].as_str().unwrap().trim(), "child");
        assert!(paused["frame"]["watchResults"]["exit()"]["error"].is_string());
        svc.stop_all();
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn a_program_named_like_a_standard_module_still_starts() {
        if find_python_executable(None).is_none() {
            return;
        }
        let (svc, _, root_id, root) = project("shadow");
        fs::write(root.join("bdb.py"), "raise RuntimeError('shadowed')\n").unwrap();
        fs::write(root.join("helper.py"), "NAME = 'sibling'\n").unwrap();
        let paused = start(
            &svc,
            json!({
                "source": "import helper\nprint(helper.NAME)\n",
                "fileName": "json.py",
                "rootId": root_id,
                "breakpoints": [2],
            }),
        );
        assert_eq!(paused["kind"], "paused", "{paused}");
        let done = svc.python_command(&[paused["sessionId"].clone(), json!("continue")]);
        assert_eq!(done["output"], "sibling\n", "{done}");
        let _ = fs::remove_dir_all(&root);
    }

    #[cfg(unix)]
    #[test]
    fn a_project_is_debugged_with_its_own_interpreter() {
        use std::os::unix::fs::PermissionsExt;
        if find_python_executable(None).is_none() {
            return;
        }
        let (svc, _, root_id, root) = project("venv");
        let python = root.join(".venv/bin/python");
        fs::create_dir_all(python.parent().unwrap()).unwrap();
        fs::write(&python, "#!/bin/sh\nFROM_VENV=yes exec python3 \"$@\"\n").unwrap();
        fs::set_permissions(&python, fs::Permissions::from_mode(0o755)).unwrap();
        let source = "import os\nprint(os.environ.get('FROM_VENV'))\nx = 1\n";
        let paused = start(
            &svc,
            json!({ "source": source, "rootId": root_id, "breakpoints": [3] }),
        );
        assert_eq!(paused["output"], "yes\n", "{paused}");
        svc.stop_all();
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn a_project_revoked_during_the_start_is_not_debugged() {
        if find_python_executable(None).is_none() {
            return;
        }
        let (svc, sandbox, root_id, root) = project("revoke");
        let request = json!({ "source": "x = 1\n", "rootId": root_id });
        thread::scope(|scope| {
            // Stops the start between its project check and its registration.
            let held = svc.python_sessions.lock().unwrap();
            let starting = scope.spawn(|| start(&svc, request.clone()));
            thread::sleep(Duration::from_millis(600));
            sandbox.revoke_root(&root_id);
            drop(held);
            let result = starting.join().unwrap();
            assert_eq!(result["reason"], "unapproved-path", "{result}");
        });
        assert!(svc.python_sessions.lock().unwrap().is_empty());
        let _ = fs::remove_dir_all(&root);
    }

    #[cfg(unix)]
    #[test]
    fn a_broken_virtual_environment_falls_back_to_path() {
        use std::os::unix::fs::PermissionsExt;
        if find_python_executable(None).is_none() {
            return;
        }
        let (svc, _, root_id, root) = project("broken-venv");
        let python = root.join(".venv/bin/python");
        fs::create_dir_all(python.parent().unwrap()).unwrap();
        fs::write(&python, "#!/bin/sh\nexit 103\n").unwrap();
        fs::set_permissions(&python, fs::Permissions::from_mode(0o755)).unwrap();
        let paused = start(&svc, json!({ "source": "x = 1\n", "rootId": root_id }));
        assert_eq!(paused["kind"], "paused", "{paused}");
        svc.stop_all();
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn parses_delve_listen_port_and_classifies_pause_reasons() {
        assert_eq!(
            parse_delve_listen_port("DAP server listening at: 127.0.0.1:54321\n"),
            Some(54321)
        );
        assert_eq!(parse_delve_listen_port("unrelated log line"), None);
        assert_eq!(
            parse_delve_listen_port("DAP server listening at: 0.0.0.0:1234"),
            None
        );

        assert_eq!(classify_pause_reason("exception", None, true), "exception");
        assert_eq!(classify_pause_reason("entry", None, true), "step");
        assert_eq!(classify_pause_reason("breakpoint", None, false), "step");
        assert_eq!(
            classify_pause_reason("breakpoint", None, true),
            "user-breakpoint"
        );
        assert_eq!(
            classify_pause_reason("step", Some("step-over"), true),
            "step"
        );

        assert_eq!(ensure_ext("demo.go", ".go", "main.go"), "demo.go");
        assert_eq!(ensure_ext("demo.py", ".go", "main.go"), "main.go");
        assert_eq!(ensure_ext("../escape.rs", ".rs", "main.rs"), "main.rs");

        assert_eq!(
            resolve_rust_edition(Some("auto"), "rustc 1.85.0 (abc)"),
            "2024"
        );
        assert_eq!(
            resolve_rust_edition(Some("auto"), "rustc 1.84.1 (abc)"),
            "2021"
        );
        assert_eq!(resolve_rust_edition(None, "rustc 1.88.0"), "2024");
        assert_eq!(resolve_rust_edition(Some("2021"), "rustc 1.88.0"), "2021");

        assert_eq!(
            normalize_breakpoints(Some(&json!([10, 2, 10, 0]))),
            vec![2, 10]
        );
        assert_eq!(
            normalize_watches(Some(&json!(["  x + 1 ", "bad\nline", ""]))),
            vec!["x + 1".to_string()]
        );
        assert!(is_valid_env_key("GO_PATH_1"));
        assert!(!is_valid_env_key("1BAD"));
        assert!(!is_valid_env_key("BAD-KEY"));
    }

    #[test]
    fn dap_handlers_isolate_go_and_rust_sessions_and_reject_running_command() {
        let (svc, _, _, root) = project("dap-isolation");
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let server = thread::spawn(move || {
            let (_stream, _) = listener.accept().unwrap();
            thread::sleep(Duration::from_millis(300));
        });
        let client = DapClient::connect_tcp(addr, Duration::from_secs(2), "Mock Go").unwrap();
        let session = Arc::new(NativeDapSession::new(
            NativeDapSessionConfig {
                runtime_name: "Go",
                tab_id: "t1".to_string(),
                root_id: None,
                script_path: root.join("main.go"),
                temp_dir: PathBuf::new(),
                single_thread_commands: true,
                launch_timeout: Duration::from_secs(2),
                command_timeout: Duration::from_secs(2),
            },
            client,
            None,
            vec![],
            vec![],
        ));
        svc.dap_sessions
            .lock()
            .unwrap()
            .insert("go-sid".to_string(), Arc::clone(&session));

        // Rust handlers cannot touch a Go session.
        assert_eq!(
            svc.handle_invoke(
                "debugger:rust:command",
                &[json!("go-sid"), json!("continue")]
            )
            .unwrap()
            .unwrap()["reason"],
            "session-not-found"
        );
        assert_eq!(
            svc.handle_invoke("debugger:rust:stop", &[json!("go-sid")])
                .unwrap()
                .unwrap()["reason"],
            "session-not-found"
        );

        // Command while not paused returns invalid-request WITHOUT terminating the session.
        let cmd_res = svc
            .handle_invoke("debugger:go:command", &[json!("go-sid"), json!("continue")])
            .unwrap()
            .unwrap();
        assert_eq!(cmd_res["reason"], "invalid-request");
        assert!(svc.dap_sessions.lock().unwrap().contains_key("go-sid"));

        // sync-watches while running returns synced without terminating the session.
        let watch_res = svc
            .handle_invoke("debugger:go:sync-watches", &[json!("go-sid"), json!(["x"])])
            .unwrap()
            .unwrap();
        assert_eq!(watch_res["kind"], "synced");

        // Go stop terminates the Go session.
        let stop_res = svc
            .handle_invoke("debugger:go:stop", &[json!("go-sid")])
            .unwrap()
            .unwrap();
        assert_eq!(stop_res["kind"], "stopped");
        assert!(!svc.dap_sessions.lock().unwrap().contains_key("go-sid"));

        server.join().unwrap();
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn dap_stop_cancels_in_flight_preparation() {
        let (svc, _, _, root) = project("dap-prep");
        let prep = svc.begin_dap_preparation("prep-1", "Rust", None);

        // Wrong runtime cannot cancel it.
        assert_eq!(
            svc.handle_invoke("debugger:go:stop", &[json!("prep-1")])
                .unwrap()
                .unwrap()["reason"],
            "session-not-found"
        );
        assert!(!prep.active.cancelled.load(Ordering::SeqCst));

        // Matching runtime cancels preparation and returns stopped.
        let stopped = svc
            .handle_invoke("debugger:rust:stop", &[json!("prep-1")])
            .unwrap()
            .unwrap();
        assert_eq!(stopped, json!({ "kind": "stopped", "sessionId": "prep-1" }));
        assert!(prep.active.cancelled.load(Ordering::SeqCst));
        drop(prep);
        let _ = fs::remove_dir_all(&root);
    }

    fn idle_dap_session(runtime_name: &'static str) -> Arc<NativeDapSession> {
        let client = DapClient::from_streams(
            Box::new(std::io::sink()),
            Box::new(std::io::empty()),
            "Mock",
        );
        dap_session(runtime_name, client)
    }

    fn dap_session(runtime_name: &'static str, client: Arc<DapClient>) -> Arc<NativeDapSession> {
        Arc::new(NativeDapSession::new(
            NativeDapSessionConfig {
                runtime_name,
                tab_id: "t1".to_string(),
                root_id: None,
                script_path: PathBuf::from("main.go"),
                temp_dir: PathBuf::new(),
                single_thread_commands: true,
                launch_timeout: Duration::from_secs(5),
                command_timeout: Duration::from_secs(5),
            },
            client,
            None,
            vec![],
            vec![],
        ))
    }

    #[test]
    fn a_stop_during_the_handover_ends_the_session() {
        let (svc, _, _, root) = project("dap-handover");
        let stop = || {
            svc.handle_invoke("debugger:go:stop", &[json!("sid")])
                .unwrap()
                .unwrap()
        };

        // Just after the session is registered, while the preparation is still in scope.
        let prep = svc.begin_dap_preparation("sid", "Go", None);
        let session = idle_dap_session("Go");
        svc.register_dap_session("sid", None, &prep, Arc::clone(&session))
            .unwrap();
        assert_eq!(stop()["kind"], "stopped");
        assert!(session.is_stopped());
        assert!(svc.dap_sessions.lock().unwrap().is_empty());
        drop(prep);

        // Just before: the stop took the preparation but has not raised its flag yet.
        let prep = svc.begin_dap_preparation("sid", "Go", None);
        svc.preparing_dap_sessions.lock().unwrap().remove("sid");
        let session = idle_dap_session("Go");
        let refused = svc
            .register_dap_session("sid", None, &prep, Arc::clone(&session))
            .unwrap_err();
        assert_eq!(refused["kind"], "stopped");
        assert!(session.is_stopped());
        assert!(svc.dap_sessions.lock().unwrap().is_empty());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn a_new_session_ends_only_the_previous_one_of_its_runtime() {
        let (svc, _, _, root) = project("dap-replace");
        let sessions = [("rust-1", "Rust"), ("go-1", "Go"), ("go-2", "Go")].map(|(id, runtime)| {
            let prep = svc.begin_dap_preparation(id, runtime, None);
            let session = idle_dap_session(runtime);
            svc.register_dap_session(id, None, &prep, Arc::clone(&session))
                .unwrap();
            session
        });
        assert_eq!(sessions.map(|s| s.is_stopped()), [false, true, false]);
        svc.stop_all();
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn an_unverified_breakpoint_keeps_the_session_until_the_connection_fails() {
        let (svc, _, _, root) = project("dap-unverified");
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let server = thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            assert!(stream.read(&mut [0u8; 4096]).unwrap() > 0);
            let body = json!({ "type": "response", "request_seq": 1, "success": true,
                "body": { "breakpoints": [{ "verified": false, "line": 99 }] } })
            .to_string();
            write!(stream, "Content-Length: {}\r\n\r\n{body}", body.len()).unwrap();
        });
        let client = DapClient::connect_tcp(addr, Duration::from_secs(5), "Mock Go").unwrap();
        svc.dap_sessions
            .lock()
            .unwrap()
            .insert("sid".to_string(), dap_session("Go", client));
        let sync = || {
            svc.handle_invoke("debugger:go:sync-breakpoints", &[json!("sid"), json!([99])])
                .unwrap()
                .unwrap()
        };
        assert_eq!(sync()["kind"], "synced");
        assert!(svc.dap_sessions.lock().unwrap().contains_key("sid"));
        server.join().unwrap();
        assert_eq!(sync()["reason"], "command-failed");
        assert!(svc.dap_sessions.lock().unwrap().is_empty());
        let _ = fs::remove_dir_all(&root);
    }

    /// Like Go, it skips a program whose file name excludes it from the build.
    #[cfg(unix)]
    const FAKE_DLV: &str = r#"#!/usr/bin/env python3
import json, os, re, socket, sys
if sys.argv[1] == "version":
    sys.exit(0)
server = socket.create_server(("127.0.0.1", 0))
print("DAP server listening at: 127.0.0.1:%d" % server.getsockname()[1], flush=True)
stream = server.accept()[0].makefile("rwb")
def send(**message):
    body = json.dumps(message).encode()
    stream.write(b"Content-Length: %d\r\n\r\n" % len(body) + body)
    stream.flush()
while header := stream.readline():
    stream.readline()
    request = json.loads(stream.read(int(header.split(b":")[1])))
    command, args, body, events = request["command"], request["arguments"], {}, []
    if command == "launch":
        launch = args
        send(type="event", event="initialized")
    elif command == "setBreakpoints":
        name = os.path.basename(args["source"]["path"])
        path = args["source"]["path"]
        built = os.path.exists(path) and not re.search(r"^[_.(]|_(test|linux|darwin)\.go$", name)
        body = {"breakpoints": [{"verified": built, "line": b["line"]} for b in args["breakpoints"]]}
    elif command == "configurationDone":
        if launch.get("outputMode") == "remote":
            facts = [os.environ["GOTOOLCHAIN"], open("go.mod").read().split()[-1]]
            events.append(dict(event="output", body={"output": " ".join(facts)}))
        events.append(dict(event="stopped", body={"threadId": 1, "reason": "breakpoint"}))
    elif command == "stackTrace":
        body = {"stackFrames": [{"id": 1, "name": "main.main", "line": 4, "source": {"path": path}}]}
    elif command == "scopes":
        body = {"scopes": []}
    send(type="response", request_seq=request["seq"], success=True, body=body)
    for event in events:
        send(type="event", **event)
    if command == "disconnect":
        break
"#;

    #[cfg(unix)]
    #[test]
    fn go_start_builds_any_tab_name_with_the_chosen_toolchain_and_shows_output() {
        use std::os::unix::fs::PermissionsExt;
        let (svc, _, _, root) = project("go-start");
        let go = "#!/bin/sh\n[ \"$GOTOOLCHAIN\" = go9.9.9 ] && exit 1\n\
                  echo \"go version ${GOTOOLCHAIN%.0} linux/amd64\"\n";
        for (name, script) in [("dlv", FAKE_DLV), ("go", go)] {
            fs::write(root.join(name), script).unwrap();
            fs::set_permissions(root.join(name), fs::Permissions::from_mode(0o755)).unwrap();
        }
        let path = format!("{}:{}", root.display(), env::var("PATH").unwrap());
        let start = |file_name: &str, toolchain: &str| {
            let request = json!({
                "sessionId": "sid", "tabId": "t", "source": "package main\n", "fileName": file_name,
                "breakpoints": [4], "userEnv": { "PATH": path, "GOTOOLCHAIN": toolchain },
            });
            svc.handle_invoke("debugger:go:start", &[request])
                .unwrap()
                .unwrap()
        };
        for name in ["main_test.go", "srv_linux.go", "_x.go", "(copy).go"] {
            let paused = start(name, "go1.77.0");
            assert_eq!(paused["kind"], "paused", "{name}: {paused}");
            assert_eq!(paused["frame"]["line"], 4, "{name}: {paused}");
            assert_eq!(paused["output"], "go1.77.0 1.77", "{name}: {paused}");
        }
        assert_eq!(start("a.go", " ")["output"], "local 1.21");
        let failed = start("a.go", "go9.9.9");
        let message = failed["message"].as_str().unwrap_or_default();
        assert!(message.contains("GOTOOLCHAIN=go9.9.9"), "{failed}");
        svc.stop_all();
        let _ = fs::remove_dir_all(&root);
    }
}
