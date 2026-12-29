use std::collections::HashMap;
use std::env;
use std::fs;
use std::io::{BufRead, BufReader, Write};
use std::path::PathBuf;
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};
use std::sync::{Arc, Mutex};

use serde_json::{Value, json};

use crate::fs_permissions::{FsSandbox, is_safe_entry_name};
use crate::ipc::generate_uuid_v4;
use crate::runners::find_executable;

const MAX_SOURCE_BYTES: usize = 1_000_000;
const MAX_BREAKPOINTS: usize = 100;
const MAX_WATCHES: usize = 20;
const MAX_WATCH_LENGTH: usize = 512;
const MAX_ARGS: usize = 64;
const MAX_ARG_LENGTH: usize = 4_096;

const PYTHON_BDB_DRIVER: &str = r#"
import bdb
import io
import json
import os
import sys

PROTOCOL_OUT = sys.stdout
PROTOCOL_IN = sys.stdin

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

class LinguaDebugger(bdb.Bdb):
    def __init__(self, target_file, tab_id, breakpoints, watches, capture):
        super().__init__()
        self.target_file = self.canonic(os.path.realpath(target_file))
        self.tab_id = tab_id
        self.watches = list(watches)
        self.capture = capture
        self.stopped = False
        self.initial_continue = True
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

    def _emit(self, payload):
        PROTOCOL_OUT.write(json.dumps(payload) + "\n")
        PROTOCOL_OUT.flush()

    def _pause(self, frame, reason):
        if self.stopped:
            self.set_quit()
            return
        self._emit({
            "kind": "paused",
            "frame": {
                "tabId": self.tab_id,
                "line": frame.f_lineno,
                "reason": reason,
                "locals": self._format_locals(frame),
                "callStack": self._call_stack(frame),
                "watchResults": self._eval_watches(frame),
            },
            "output": self.capture.getvalue(),
            "outputTruncated": self.capture.truncated,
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
                self._emit({"kind": "synced"})
            elif action == "stop":
                self.stopped = True
                self.set_quit()
                return

    def user_line(self, frame):
        if not self._is_target(frame):
            return
        if self.initial_continue:
            self.initial_continue = False
            if not self.break_here(frame):
                self.set_continue()
                return
        reason = "user-breakpoint" if self.break_here(frame) else "step"
        self._pause(frame, reason)

    def user_exception(self, frame, exc_info):
        if not self._is_target(frame):
            return
        self._pause(frame, "exception")

def main():
    cfg = json.loads(PROTOCOL_IN.readline())
    target = cfg["target"]
    tab_id = cfg["tabId"]
    breakpoints = cfg.get("breakpoints", [])
    watches = cfg.get("watches", [])
    program_args = cfg.get("programArgs", [])

    capture = BoundedBuffer()
    sys.stdout = capture
    sys.stderr = capture
    sys.argv = [target] + list(program_args)

    dbg = LinguaDebugger(target, tab_id, breakpoints, watches, capture)
    with open(dbg.target_file, "r", encoding="utf-8") as fh:
        source = fh.read()
    code = compile(source, dbg.target_file, "exec")
    ns = {"__name__": "__main__", "__file__": dbg.target_file}
    try:
        dbg.run(code, ns, ns)
    except bdb.BdbQuit:
        pass
    except Exception as exc:
        capture.write(f"\n{type(exc).__name__}: {exc}\n")

    if dbg.stopped:
        dbg._emit({"kind": "stopped"})
    else:
        dbg._emit({
            "kind": "finished",
            "output": capture.getvalue(),
            "outputTruncated": capture.truncated,
        })

if __name__ == "__main__":
    main()
"#;

struct PythonDebugSession {
    stdin: ChildStdin,
    stdout: BufReader<ChildStdout>,
    child: Child,
    temp_dir: PathBuf,
}

impl PythonDebugSession {
    fn send_and_read(&mut self, cmd: &Value) -> Result<Value, String> {
        let line = format!("{}\n", cmd);
        self.stdin
            .write_all(line.as_bytes())
            .and_then(|_| self.stdin.flush())
            .map_err(|e| e.to_string())?;
        let mut resp_line = String::new();
        let n = self
            .stdout
            .read_line(&mut resp_line)
            .map_err(|e| e.to_string())?;
        if n == 0 {
            return Err("process-exited".to_string());
        }
        serde_json::from_str::<Value>(resp_line.trim()).map_err(|e| e.to_string())
    }

    fn terminate(mut self) {
        let _ = self.stdin.write_all(b"{\"cmd\":\"stop\"}\n");
        let _ = self.stdin.flush();
        let _ = self.child.kill();
        let _ = self.child.wait();
        let _ = fs::remove_dir_all(&self.temp_dir);
    }
}

struct ParsedDebugRequest {
    session_id: String,
    tab_id: String,
    file_name: String,
    breakpoints: Vec<u64>,
    watches: Vec<String>,
    program_args: Vec<String>,
    cwd: Option<PathBuf>,
}

pub struct DebuggerService {
    sandbox: Arc<FsSandbox>,
    python_sessions: Mutex<HashMap<String, PythonDebugSession>>,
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

            "debugger:go:start" => Some(Ok(self.compiled_start("go", "dlv", args))),
            "debugger:go:command"
            | "debugger:go:sync-breakpoints"
            | "debugger:go:sync-watches"
            | "debugger:go:stop" => Some(Ok(session_not_found())),

            "debugger:rust:start" => Some(Ok(self.compiled_start("rust", "rust-lldb", args))),
            "debugger:rust:command"
            | "debugger:rust:sync-breakpoints"
            | "debugger:rust:sync-watches"
            | "debugger:rust:stop" => Some(Ok(session_not_found())),
            _ => None,
        }
    }

    pub fn stop_all(&self) {
        let mut guard = self.python_sessions.lock().expect("python_sessions mutex");
        for (_, session) in guard.drain() {
            session.terminate();
        }
    }

    fn validate_common_request(
        &self,
        req: &serde_json::Map<String, Value>,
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
        if breakpoints.is_empty() {
            return Err(debug_error(
                "no-breakpoints",
                "Set at least one breakpoint before starting the debugger.",
            ));
        }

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

        let cwd = if let Some(root_id) = req
            .get("rootId")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
        {
            let rel = req
                .get("relativePath")
                .and_then(Value::as_str)
                .unwrap_or("");
            match self.sandbox.resolve_capability_path(root_id, rel) {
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
                    Some(dir)
                }
                Err(_) => {
                    return Err(debug_error(
                        "unapproved-path",
                        "Debug working directory is outside the approved project.",
                    ));
                }
            }
        } else {
            None
        };

        Ok(ParsedDebugRequest {
            session_id,
            tab_id: tab_id.to_string(),
            file_name,
            breakpoints,
            watches,
            program_args,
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
            cwd,
        } = parsed;
        let source = req.get("source").and_then(Value::as_str).unwrap_or("");

        let Some(python_bin) = find_python_executable() else {
            return debug_error("binary-missing", "Python 3 binary not found on PATH.");
        };

        let temp_dir = env::temp_dir().join(format!("lingua-pydbg-{}", generate_uuid_v4()));
        if fs::create_dir_all(&temp_dir).is_err() {
            return debug_error(
                "command-failed",
                "Failed to create debugger staging directory.",
            );
        }
        let target_file = temp_dir.join(&file_name);
        let driver_file = temp_dir.join("_lingua_driver.py");
        if fs::write(&target_file, source).is_err()
            || fs::write(&driver_file, PYTHON_BDB_DRIVER).is_err()
        {
            let _ = fs::remove_dir_all(&temp_dir);
            return debug_error("command-failed", "Failed to write debugger staging files.");
        }

        let mut cmd = Command::new(&python_bin);
        cmd.arg("-u")
            .arg(&driver_file)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        if let Some(dir) = cwd.as_deref() {
            cmd.current_dir(dir);
        } else {
            cmd.current_dir(&temp_dir);
        }

        let mut child = match cmd.spawn() {
            Ok(c) => c,
            Err(err) => {
                let _ = fs::remove_dir_all(&temp_dir);
                return debug_error("command-failed", &err.to_string());
            }
        };
        let (Some(stdin), Some(stdout)) = (child.stdin.take(), child.stdout.take()) else {
            let _ = child.kill();
            let _ = fs::remove_dir_all(&temp_dir);
            return debug_error("command-failed", "Python debugger stdio unavailable.");
        };

        let mut session = PythonDebugSession {
            stdin,
            stdout: BufReader::new(stdout),
            child,
            temp_dir,
        };

        let init_msg = json!({
            "target": target_file.to_string_lossy(),
            "tabId": tab_id,
            "breakpoints": breakpoints,
            "watches": watches,
            "programArgs": program_args,
        });
        let first_reply = match session.send_and_read(&init_msg) {
            Ok(v) => v,
            Err(err) => {
                session.terminate();
                return debug_error("command-failed", &err);
            }
        };

        let is_paused = first_reply.get("kind").and_then(Value::as_str) == Some("paused");
        let response = attach_session_id(first_reply, &session_id);
        if is_paused {
            let mut guard = self.python_sessions.lock().expect("python_sessions mutex");
            if let Some(prev) = guard.insert(session_id, session) {
                prev.terminate();
            }
        } else {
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

        let mut session = {
            let mut guard = self.python_sessions.lock().expect("python_sessions mutex");
            match guard.remove(sid) {
                Some(s) => s,
                None => return session_not_found(),
            }
        };

        let reply = match session.send_and_read(&json!({ "cmd": cmd_str })) {
            Ok(v) => v,
            Err(reason) => {
                session.terminate();
                return debug_error(
                    if reason == "process-exited" {
                        "process-exited"
                    } else {
                        "command-failed"
                    },
                    &reason,
                );
            }
        };

        let is_paused = reply.get("kind").and_then(Value::as_str) == Some("paused");
        let response = attach_session_id(reply, sid);
        if is_paused {
            self.python_sessions
                .lock()
                .expect("python_sessions mutex")
                .insert(sid.to_string(), session);
        } else {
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

        let mut guard = self.python_sessions.lock().expect("python_sessions mutex");
        let Some(session) = guard.get_mut(sid) else {
            return session_not_found();
        };
        match session
            .send_and_read(&json!({ "cmd": "sync-breakpoints", "breakpoints": breakpoints }))
        {
            Ok(v) => attach_session_id(v, sid),
            Err(err) => debug_error("command-failed", &err),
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

        let mut guard = self.python_sessions.lock().expect("python_sessions mutex");
        let Some(session) = guard.get_mut(sid) else {
            return session_not_found();
        };
        match session.send_and_read(&json!({ "cmd": "sync-watches", "watches": watches })) {
            Ok(v) => attach_session_id(v, sid),
            Err(err) => debug_error("command-failed", &err),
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
            session.terminate();
            json!({ "kind": "stopped", "sessionId": sid })
        } else {
            session_not_found()
        }
    }

    fn compiled_start(&self, lang: &str, preferred_bin: &str, args: &[Value]) -> Value {
        let Some(req) = args.first().and_then(Value::as_object) else {
            return debug_error("invalid-request", &format!("Invalid {lang} debug request."));
        };
        if let Err(err_val) = self.validate_common_request(req) {
            return err_val;
        }
        let found = find_executable(preferred_bin)
            .or_else(|| (lang == "rust").then(|| find_executable("lldb")).flatten());
        if found.is_none() {
            return debug_error(
                "binary-missing",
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
        let svc = DebuggerService::new(sandbox);

        // No breakpoints rejected cleanly.
        let no_bp = svc
            .handle_invoke(
                "debugger:python:start",
                &[json!({
                    "tabId": "t1",
                    "source": "x = 1\n",
                    "fileName": "main.py",
                    "breakpoints": [],
                    "watches": [],
                })],
            )
            .unwrap()
            .unwrap();
        assert_eq!(no_bp["kind"], "error");
        assert_eq!(no_bp["reason"], "no-breakpoints");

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

        if find_python_executable().is_some() {
            let source = "x = 10\ny = x + 32\nprint('sum=', y)\n";
            let paused = svc
                .handle_invoke(
                    "debugger:python:start",
                    &[json!({
                        "tabId": "t1",
                        "source": source,
                        "fileName": "calc.py",
                        "breakpoints": [3],
                        "watches": ["y * 2"],
                    })],
                )
                .unwrap()
                .unwrap();
            assert_eq!(paused["kind"], "paused");
            let sid = paused["sessionId"].as_str().unwrap().to_string();
            assert_eq!(paused["frame"]["line"], 3);
            assert_eq!(paused["frame"]["locals"]["y"], "42");
            assert_eq!(paused["frame"]["watchResults"]["y * 2"]["value"], "84");

            let finished = svc
                .handle_invoke("debugger:python:command", &[json!(sid), json!("continue")])
                .unwrap()
                .unwrap();
            assert_eq!(finished["kind"], "finished");
            assert!(finished["output"].as_str().unwrap().contains("sum= 42"));
        }

        let _ = fs::remove_dir_all(&user_data);
    }
}
