use std::collections::HashMap;
use std::env;
use std::fs;
use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, mpsc};
use std::thread;
use std::time::Duration;

use serde_json::{Map, Value, json};

use crate::fs_permissions::{FsSandbox, is_safe_entry_name};
use crate::ipc::generate_uuid_v4;
use crate::runners::{
    build_runner_env, create_private_temp_dir, find_executable, kill_process_tree,
};

const MAX_SOURCE_BYTES: usize = 1_000_000;
const MAX_BREAKPOINTS: usize = 100;
const MAX_WATCHES: usize = 20;
const MAX_WATCH_LENGTH: usize = 512;
const MAX_ARGS: usize = 64;
const MAX_ARG_LENGTH: usize = 4_096;
const MAX_DEBUG_SESSIONS: usize = 8;
const MAX_PROTOCOL_LINE_BYTES: usize = 2 * 1024 * 1024;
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
            except Exception as exc:
                out[expr] = {"error": str(exc)[:256]}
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
        extra_pythonpath: Option<&Path>,
        user_env: Option<&HashMap<String, String>>,
        root_id: Option<String>,
        temp_dir: PathBuf,
    ) -> Result<Self, String> {
        let mut env_map = build_runner_env(user_env, false);
        if let Some(pp) = extra_pythonpath {
            let pp_str = pp.to_string_lossy().into_owned();
            let combined = match env_map.get("PYTHONPATH") {
                Some(existing) if !existing.is_empty() => {
                    let sep = if cfg!(windows) { ";" } else { ":" };
                    format!("{pp_str}{sep}{existing}")
                }
                _ => pp_str,
            };
            env_map.insert("PYTHONPATH".to_string(), combined);
        }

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

pub struct DebuggerService {
    sandbox: Arc<FsSandbox>,
    python_sessions: Mutex<HashMap<String, Arc<ActivePythonSession>>>,
}

impl DebuggerService {
    pub fn new(sandbox: Arc<FsSandbox>) -> Self {
        Self {
            sandbox,
            python_sessions: Mutex::new(HashMap::new()),
        }
    }

    pub fn handle_invoke(&self, channel: &str, args: &[Value]) -> Option<Result<Value, String>> {
        match channel {
            "debugger:python:start" => Some(Ok(self.python_start(args))),
            "debugger:python:command" => Some(Ok(self.python_command(args))),
            "debugger:python:sync-breakpoints" => Some(Ok(self.python_sync_breakpoints(args))),
            "debugger:python:sync-watches" => Some(Ok(self.python_sync_watches(args))),
            "debugger:python:stop" => Some(Ok(self.python_stop(args))),

            "debugger:go:start" => {
                Some(Ok(self.compiled_start("go", "dlv", "binary-missing", args)))
            }
            "debugger:go:command"
            | "debugger:go:sync-breakpoints"
            | "debugger:go:sync-watches"
            | "debugger:go:stop" => Some(Ok(session_not_found())),

            "debugger:rust:start" => Some(Ok(self.compiled_start(
                "rust",
                "lldb-dap",
                "lldb-dap-missing",
                args,
            ))),
            "debugger:rust:command"
            | "debugger:rust:sync-breakpoints"
            | "debugger:rust:sync-watches"
            | "debugger:rust:stop" => Some(Ok(session_not_found())),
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
            .filter(|s| !s.is_empty())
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

        let breakpoints: Vec<u64> = req
            .get("breakpoints")
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(Value::as_u64)
                    .filter(|n| *n > 0)
                    .take(MAX_BREAKPOINTS)
                    .collect()
            })
            .unwrap_or_default();

        let watches: Vec<String> = req
            .get("watches")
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
                .filter_map(|(k, v)| v.as_str().map(|s| (k.clone(), s.to_string())))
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

        let Some(python_bin) = find_python_executable() else {
            return debug_error("binary-missing", "Python 3 binary not found on PATH.");
        };

        let temp_dir = env::temp_dir().join(format!("lingua-pydbg-{}", generate_uuid_v4()));
        if create_private_temp_dir(&temp_dir).is_err() {
            return debug_error(
                "command-failed",
                "Failed to create debugger staging directory.",
            );
        }
        let target_file = temp_dir.join(&file_name);
        let driver_file = temp_dir.join(format!("_lingua_bdb_driver_{}.py", generate_uuid_v4()));
        if fs::write(&target_file, source).is_err()
            || fs::write(&driver_file, PYTHON_BDB_DRIVER).is_err()
        {
            let _ = fs::remove_dir_all(&temp_dir);
            return debug_error("command-failed", "Failed to write debugger staging files.");
        }

        let effective_cwd = cwd.as_deref().unwrap_or(&temp_dir);
        let session = match ActivePythonSession::spawn(
            &python_bin,
            &driver_file,
            effective_cwd,
            cwd.as_deref(),
            user_env.as_ref(),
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

        let init_msg = json!({
            "target": target_file.to_string_lossy(),
            "tabId": tab_id,
            "breakpoints": breakpoints,
            "watches": watches,
            "programArgs": program_args,
        });
        let first_reply = match session.send_and_read(&init_msg, DEBUG_COMMAND_TIMEOUT) {
            Ok(v) => v,
            Err(err) => {
                let was_stopped = session.stopped.load(Ordering::SeqCst);
                self.remove_session_if_same(&session_id, &session);
                session.terminate();
                return if was_stopped {
                    json!({ "kind": "stopped", "sessionId": session_id })
                } else {
                    debug_error(
                        if err == "process-exited" {
                            "process-exited"
                        } else {
                            "command-failed"
                        },
                        &err,
                    )
                };
            }
        };

        let is_paused = first_reply.get("kind").and_then(Value::as_str) == Some("paused");
        let response = attach_session_id(first_reply, &session_id);
        if !is_paused {
            self.remove_session_if_same(&session_id, &session);
            session.terminate();
        }
        response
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

        let reply = match session.send_and_read(&json!({ "cmd": cmd_str }), DEBUG_COMMAND_TIMEOUT) {
            Ok(v) => v,
            Err(reason) => {
                let was_stopped = session.stopped.load(Ordering::SeqCst);
                self.remove_session_if_same(sid, &session);
                session.terminate();
                return if was_stopped {
                    json!({ "kind": "stopped", "sessionId": sid })
                } else {
                    debug_error(
                        if reason == "process-exited" {
                            "process-exited"
                        } else {
                            "command-failed"
                        },
                        &reason,
                    )
                };
            }
        };

        let is_paused = reply.get("kind").and_then(Value::as_str) == Some("paused");
        let response = attach_session_id(reply, sid);
        if !is_paused {
            self.remove_session_if_same(sid, &session);
            session.terminate();
        }
        response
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

    fn compiled_start(
        &self,
        lang: &str,
        preferred_bin: &str,
        missing_reason: &str,
        args: &[Value],
    ) -> Value {
        let Some(req) = args.first().and_then(Value::as_object) else {
            return debug_error("invalid-request", &format!("Invalid {lang} debug request."));
        };
        if let Err(err_val) = self.validate_common_request(req) {
            return err_val;
        }
        if find_executable(preferred_bin).is_none() {
            return debug_error(
                missing_reason,
                &format!("{preferred_bin} not found on PATH."),
            );
        }
        debug_error(
            "command-failed",
            &format!("Interactive {lang} DAP stepping is not yet wired in the Rust desktop shell."),
        )
    }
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

fn find_python_executable() -> Option<PathBuf> {
    let names = if cfg!(target_os = "windows") {
        ["python", "python3"]
    } else {
        ["python3", "python"]
    };
    for name in names {
        if let Some(bin) = find_executable(name)
            && Command::new(&bin)
                .arg("--version")
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status()
                .is_ok_and(|s| s.success())
        {
            return Some(bin);
        }
    }
    None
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
                    "source": "fn main() {}\n",
                    "fileName": "main.rs",
                    "breakpoints": [1],
                    "watches": [],
                })],
            )
            .unwrap()
            .unwrap();
        assert_ne!(rust_res["reason"], "binary-missing");
        assert!(matches!(
            rust_res["reason"].as_str(),
            Some("lldb-dap-missing" | "command-failed")
        ));

        if find_python_executable().is_some() {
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
}
