use std::collections::HashMap;
use std::env;
use std::io::{Read, Write};
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::mpsc::{Sender, channel};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Duration;

use portable_pty::{Child, CommandBuilder, MasterPty, PtySize, native_pty_system};
use serde_json::{Value, json};

use crate::fs_ops::PushSender;
use crate::fs_permissions::FsSandbox;
use crate::ipc::generate_uuid_v4;
use crate::runners::{build_runner_env, kill_process_tree};
use crate::utf8_stream::Utf8Stream;

const MAX_TERMINAL_SESSIONS: usize = 8;
const MAX_TERMINAL_WRITE_BYTES: usize = 64 * 1024;
const MAX_TERMINAL_ACK_CHARS: u64 = 4 * 1024 * 1024;
const MAX_QUEUED_INPUT_BYTES: usize = 8 * 1024 * 1024;
const FLOW_HIGH_WATERMARK_CHARS: usize = 256 * 1024;
const FLOW_LOW_WATERMARK_CHARS: usize = 64 * 1024;

struct TerminalSession {
    root_id: String,
    master: Mutex<Box<dyn MasterPty + Send>>,
    /// Read by the session's own writer thread: a program that ignores its input blocks
    /// the write, and must not block stop or other sessions with it.
    input: Sender<Vec<u8>>,
    /// Capped by size, not by message: each keystroke is a message.
    queued_bytes: Arc<AtomicUsize>,
    child: Mutex<Box<dyn Child + Send + Sync>>,
    stop_reason: Arc<Mutex<Option<&'static str>>>,
    stopped: Arc<AtomicBool>,
    unacked_chars: Arc<AtomicUsize>,
}

impl TerminalSession {
    fn kill_with_reason(&self, reason: &'static str) {
        if let Ok(mut r) = self.stop_reason.lock()
            && r.is_none()
        {
            *r = Some(reason);
        }
        self.stopped.store(true, Ordering::SeqCst);
        if let Ok(mut child) = self.child.lock() {
            if let Some(pid) = child.process_id() {
                kill_process_tree(pid);
            }
            let _ = child.kill();
        }
    }
}

pub struct ProjectTerminalService {
    sandbox: Arc<FsSandbox>,
    push: PushSender,
    sessions: Arc<Mutex<HashMap<String, Arc<TerminalSession>>>>,
    pending_starts: Arc<AtomicUsize>,
}

impl ProjectTerminalService {
    pub fn new(sandbox: Arc<FsSandbox>, push: PushSender) -> Self {
        Self {
            sandbox,
            push,
            sessions: Arc::new(Mutex::new(HashMap::new())),
            pending_starts: Arc::new(AtomicUsize::new(0)),
        }
    }

    pub fn stop_all(&self) {
        let all: Vec<Arc<TerminalSession>> = {
            let mut guard = self.sessions.lock().expect("terminal sessions mutex");
            guard.drain().map(|(_, s)| s).collect()
        };
        for session in all {
            session.kill_with_reason("stopped");
        }
    }

    pub fn handle_invoke(&self, channel: &str, args: &[Value]) -> Option<Result<Value, String>> {
        match channel {
            "project-terminal:start" => Some(Ok(self.start(args))),
            "project-terminal:write" => Some(Ok(self.write(args))),
            "project-terminal:resize" => Some(Ok(self.resize(args))),
            "project-terminal:stop" => Some(Ok(self.stop(args))),
            _ => None,
        }
    }

    pub fn handle_send(&self, channel: &str, args: &[Value]) -> bool {
        if channel == "project-terminal:ack" {
            self.ack(args);
            true
        } else {
            false
        }
    }

    pub fn stop_for_root(&self, root_id: &str) {
        let matching: Vec<(String, Arc<TerminalSession>)> = self
            .sessions
            .lock()
            .expect("terminal sessions mutex")
            .iter()
            .filter(|(_, s)| s.root_id == root_id)
            .map(|(id, s)| (id.clone(), Arc::clone(s)))
            .collect();
        for (id, session) in matching {
            self.sessions
                .lock()
                .expect("terminal sessions mutex")
                .remove(&id);
            session.kill_with_reason("root-revoked");
        }
    }

    fn start(&self, args: &[Value]) -> Value {
        let Some(root_id) = args
            .first()
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
        else {
            return json!({ "ok": false, "reason": "spawn-failed" });
        };
        let cols = args.get(1).and_then(Value::as_u64).unwrap_or(0);
        let rows = args.get(2).and_then(Value::as_u64).unwrap_or(0);
        if !(10..=500).contains(&cols) || !(2..=200).contains(&rows) {
            return json!({ "ok": false, "reason": "invalid-dimensions" });
        }

        let Ok(resolved) = self.sandbox.resolve_capability_path(root_id, "") else {
            return json!({ "ok": false, "reason": "spawn-failed" });
        };
        if !resolved.absolute_path.is_dir() {
            return json!({ "ok": false, "reason": "spawn-failed" });
        }

        // Atomically reserve a session slot so concurrent `start` calls cannot exceed the cap.
        {
            let guard = self.sessions.lock().expect("terminal sessions mutex");
            let in_flight = self.pending_starts.load(Ordering::SeqCst);
            if guard.len() + in_flight >= MAX_TERMINAL_SESSIONS {
                return json!({ "ok": false, "reason": "session-limit" });
            }
            self.pending_starts.fetch_add(1, Ordering::SeqCst);
        }
        struct PendingGuard(Arc<AtomicUsize>);
        impl Drop for PendingGuard {
            fn drop(&mut self) {
                self.0.fetch_sub(1, Ordering::SeqCst);
            }
        }
        let _pending_guard = PendingGuard(Arc::clone(&self.pending_starts));

        let Some((shell_path, shell_name)) = resolve_default_shell() else {
            return json!({ "ok": false, "reason": "shell-not-found" });
        };

        let pty_system = native_pty_system();
        let Ok(pair) = pty_system.openpty(PtySize {
            rows: rows as u16,
            cols: cols as u16,
            pixel_width: 0,
            pixel_height: 0,
        }) else {
            return json!({ "ok": false, "reason": "spawn-failed" });
        };

        let mut cmd = CommandBuilder::new(&shell_path);
        cmd.env_clear();
        for (k, v) in build_runner_env(None, false) {
            cmd.env(k, v);
        }
        cmd.cwd(crate::fs_permissions::normalize_lexical_path(
            &resolved.absolute_path,
        ));
        cmd.env("TERM", "xterm-256color");
        let Ok(mut child) = pair.slave.spawn_command(cmd) else {
            return json!({ "ok": false, "reason": "spawn-failed" });
        };
        drop(pair.slave);

        let Ok(mut reader) = pair.master.try_clone_reader() else {
            let _ = child.kill();
            let _ = child.wait();
            return json!({ "ok": false, "reason": "spawn-failed" });
        };
        let Ok(mut writer) = pair.master.take_writer() else {
            let _ = child.kill();
            let _ = child.wait();
            return json!({ "ok": false, "reason": "spawn-failed" });
        };

        let (input, queued_input) = channel::<Vec<u8>>();
        let queued_bytes = Arc::new(AtomicUsize::new(0));
        let written_bytes = Arc::clone(&queued_bytes);
        thread::spawn(move || {
            for data in queued_input {
                if writer
                    .write_all(&data)
                    .and_then(|()| writer.flush())
                    .is_err()
                {
                    break;
                }
                written_bytes.fetch_sub(data.len(), Ordering::SeqCst);
            }
        });

        let session_id = generate_uuid_v4();
        let stop_reason = Arc::new(Mutex::new(None));
        let stopped = Arc::new(AtomicBool::new(false));
        let unacked_chars = Arc::new(AtomicUsize::new(0));

        let session = Arc::new(TerminalSession {
            root_id: root_id.to_string(),
            master: Mutex::new(pair.master),
            input,
            queued_bytes,
            child: Mutex::new(child),
            stop_reason: Arc::clone(&stop_reason),
            stopped: Arc::clone(&stopped),
            unacked_chars: Arc::clone(&unacked_chars),
        });

        self.sessions
            .lock()
            .expect("terminal sessions mutex")
            .insert(session_id.clone(), Arc::clone(&session));
        drop(_pending_guard);

        let push = Arc::clone(&self.push);
        let sessions_ref = Arc::clone(&self.sessions);
        let sid = session_id.clone();
        let session_for_exit = Arc::clone(&session);
        thread::spawn(move || {
            let mut buf = [0u8; 4096];
            let mut paused = false;
            let mut decoder = Utf8Stream::default();
            loop {
                // Cooperative flow-control hysteresis: pause at high watermark, resume at low.
                if !paused && unacked_chars.load(Ordering::Relaxed) >= FLOW_HIGH_WATERMARK_CHARS {
                    paused = true;
                }
                while paused && !stopped.load(Ordering::SeqCst) {
                    if unacked_chars.load(Ordering::Relaxed) <= FLOW_LOW_WATERMARK_CHARS {
                        paused = false;
                        break;
                    }
                    thread::sleep(Duration::from_millis(10));
                }

                let read = reader.read(&mut buf).unwrap_or(0);
                let text = if read == 0 {
                    decoder.finish()
                } else {
                    decoder.push(&buf[..read])
                };
                if !text.is_empty() {
                    unacked_chars.fetch_add(text.chars().count(), Ordering::Relaxed);
                    push(
                        "project-terminal:data",
                        json!({ "sessionId": sid, "data": text }),
                    );
                }
                if read == 0 {
                    break;
                }
            }

            let exit_code = session_for_exit
                .child
                .lock()
                .ok()
                .and_then(|mut c| c.wait().ok())
                .map(|s| s.exit_code() as i64);
            let reason = stop_reason.lock().ok().and_then(|r| *r).unwrap_or("exited");
            sessions_ref
                .lock()
                .expect("terminal sessions mutex")
                .remove(&sid);
            push(
                "project-terminal:exit",
                json!({
                    "sessionId": sid,
                    "exitCode": exit_code,
                    "signal": Value::Null,
                    "reason": reason,
                }),
            );
        });

        // A project revoked before the insert found no session to stop.
        if self.sandbox.resolve_capability_path(root_id, "").is_err() {
            self.stop_for_root(root_id);
            return json!({ "ok": false, "reason": "spawn-failed" });
        }

        json!({
            "ok": true,
            "sessionId": session_id,
            "shellName": shell_name,
        })
    }

    fn write(&self, args: &[Value]) -> Value {
        let (Some(sid), Some(data)) = (
            args.first().and_then(Value::as_str),
            args.get(1).and_then(Value::as_str),
        ) else {
            return json!({ "written": false });
        };
        if data.is_empty() || data.len() > MAX_TERMINAL_WRITE_BYTES {
            return json!({ "written": false });
        }
        let session = self
            .sessions
            .lock()
            .expect("terminal sessions mutex")
            .get(sid)
            .cloned();
        let Some(session) = session else {
            return json!({ "written": false });
        };
        let queued = session.queued_bytes.fetch_add(data.len(), Ordering::SeqCst);
        let written = queued + data.len() <= MAX_QUEUED_INPUT_BYTES
            && session.input.send(data.as_bytes().to_vec()).is_ok();
        if !written {
            session.queued_bytes.fetch_sub(data.len(), Ordering::SeqCst);
        }
        json!({ "written": written })
    }

    fn resize(&self, args: &[Value]) -> Value {
        let (Some(sid), Some(cols), Some(rows)) = (
            args.first().and_then(Value::as_str),
            args.get(1).and_then(Value::as_u64),
            args.get(2).and_then(Value::as_u64),
        ) else {
            return json!({ "resized": false });
        };
        if !(10..=500).contains(&cols) || !(2..=200).contains(&rows) {
            return json!({ "resized": false });
        }
        let session = self
            .sessions
            .lock()
            .expect("terminal sessions mutex")
            .get(sid)
            .cloned();
        let Some(session) = session else {
            return json!({ "resized": false });
        };
        let resized = session.master.lock().ok().is_some_and(|m| {
            m.resize(PtySize {
                rows: rows as u16,
                cols: cols as u16,
                pixel_width: 0,
                pixel_height: 0,
            })
            .is_ok()
        });
        json!({ "resized": resized })
    }

    fn stop(&self, args: &[Value]) -> Value {
        let Some(sid) = args.first().and_then(Value::as_str) else {
            return json!({ "stopped": false });
        };
        let removed = self
            .sessions
            .lock()
            .expect("terminal sessions mutex")
            .remove(sid);
        if let Some(session) = removed {
            session.kill_with_reason("stopped");
            json!({ "stopped": true })
        } else {
            json!({ "stopped": false })
        }
    }

    fn ack(&self, args: &[Value]) {
        let (Some(sid), Some(chars)) = (
            args.first().and_then(Value::as_str),
            args.get(1).and_then(Value::as_u64),
        ) else {
            return;
        };
        if chars == 0 || chars > MAX_TERMINAL_ACK_CHARS {
            return;
        }
        if let Some(session) = self
            .sessions
            .lock()
            .expect("terminal sessions mutex")
            .get(sid)
            .cloned()
        {
            let dec = chars as usize;
            let mut curr = session.unacked_chars.load(Ordering::Relaxed);
            while let Err(next) = session.unacked_chars.compare_exchange_weak(
                curr,
                curr.saturating_sub(dec),
                Ordering::Relaxed,
                Ordering::Relaxed,
            ) {
                curr = next;
            }
        }
    }
}

fn resolve_default_shell() -> Option<(String, String)> {
    #[cfg(target_os = "windows")]
    {
        let comspec =
            env::var("COMSPEC").unwrap_or_else(|_| r"C:\Windows\System32\cmd.exe".to_string());
        let path = Path::new(&comspec);
        if !path.is_absolute() || !path.is_file() {
            return None;
        }
        let name = path
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("cmd.exe")
            .to_string();
        Some((comspec, name))
    }
    #[cfg(not(target_os = "windows"))]
    {
        use std::os::unix::fs::PermissionsExt;
        for candidate in [
            env::var("SHELL").ok(),
            Some("/bin/zsh".to_string()),
            Some("/bin/bash".to_string()),
            Some("/bin/sh".to_string()),
        ]
        .into_iter()
        .flatten()
        {
            let path = Path::new(&candidate);
            if path.is_absolute()
                && let Ok(meta) = std::fs::metadata(path)
                && meta.is_file()
                && (meta.permissions().mode() & 0o111) != 0
            {
                let name = path
                    .file_name()
                    .and_then(|n| n.to_str())
                    .unwrap_or("sh")
                    .to_string();
                return Some((candidate, name));
            }
        }
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::time::{SystemTime, UNIX_EPOCH};

    #[test]
    fn spawns_native_pty_writes_resizes_streams_output_and_stops() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock")
            .as_nanos();
        let user_data = env::temp_dir().join(format!("lingua-pty-data-{nanos}"));
        let proj = env::temp_dir().join(format!("lingua-pty-proj-{nanos}"));
        fs::create_dir_all(&proj).expect("proj");

        let output = Arc::new(Mutex::new(String::new()));
        let output_ref = Arc::clone(&output);
        let push: PushSender = Arc::new(move |ch, payload| {
            if ch == "project-terminal:data"
                && let Some(data) = payload.get("data").and_then(Value::as_str)
            {
                output_ref.lock().expect("output").push_str(data);
            }
        });

        let sandbox = Arc::new(FsSandbox::new(&user_data));
        let (root_id, _) = sandbox.mint_root(&proj);
        let svc = ProjectTerminalService::new(sandbox, push);

        // Invalid dimensions rejected.
        assert_eq!(
            svc.handle_invoke(
                "project-terminal:start",
                &[json!(root_id), json!(2), json!(1)]
            )
            .unwrap()
            .unwrap()["reason"],
            "invalid-dimensions"
        );

        let started = svc
            .handle_invoke(
                "project-terminal:start",
                &[json!(root_id), json!(80), json!(24)],
            )
            .unwrap()
            .unwrap();
        assert_eq!(started["ok"], true);
        let sid = started["sessionId"].as_str().unwrap().to_string();

        assert_eq!(
            svc.handle_invoke(
                "project-terminal:resize",
                &[json!(sid), json!(100), json!(30)]
            )
            .unwrap()
            .unwrap()["resized"],
            true
        );

        assert_eq!(
            svc.handle_invoke(
                "project-terminal:write",
                &[json!(sid), json!("x".repeat(MAX_TERMINAL_WRITE_BYTES + 1))]
            )
            .unwrap()
            .unwrap()["written"],
            false
        );

        if cfg!(target_os = "windows") {
            // Windows ConPTY sends a VT100 DSR cursor-position query (`ESC[6n`) on startup
            // and blocks output until the terminal emulator replies (`ESC[1;1R`).
            let mut replied_dsr = false;
            for _ in 0..40 {
                let snapshot = output.lock().expect("output").clone();
                if !replied_dsr && snapshot.contains("\x1b[6n") {
                    let _ = svc
                        .handle_invoke("project-terminal:write", &[json!(sid), json!("\x1b[1;1R")]);
                    replied_dsr = true;
                } else if !snapshot.is_empty() && (!replied_dsr || snapshot.len() > 4) {
                    break;
                }
                thread::sleep(Duration::from_millis(50));
            }
        }

        let cmd = if cfg!(target_os = "windows") {
            "echo lingua-pty-marker\r\nexit\r\n"
        } else {
            "echo lingua-pty-marker\nexit\n"
        };
        assert_eq!(
            svc.handle_invoke("project-terminal:write", &[json!(sid), json!(cmd)])
                .unwrap()
                .unwrap()["written"],
            true
        );

        let strip_ansi = |raw: &str| -> String {
            let mut out = String::with_capacity(raw.len());
            let mut chars = raw.chars().peekable();
            while let Some(c) = chars.next() {
                if c == '\x1b' {
                    match chars.peek() {
                        Some('[') => {
                            chars.next();
                            for next in chars.by_ref() {
                                if ('@'..='~').contains(&next) {
                                    break;
                                }
                            }
                        }
                        Some(']') => {
                            chars.next();
                            while let Some(next) = chars.next() {
                                if next == '\x07' || (next == '\x1b' && chars.peek() == Some(&'\\'))
                                {
                                    if next == '\x1b' {
                                        chars.next();
                                    }
                                    break;
                                }
                            }
                        }
                        _ => {}
                    }
                    continue;
                }
                out.push(c);
            }
            out
        };

        // Wait up to 6s for PTY output to arrive.
        for _ in 0..120 {
            let snapshot = output.lock().expect("output").clone();
            if strip_ansi(&snapshot).contains("lingua-pty-marker") {
                break;
            }
            thread::sleep(Duration::from_millis(50));
        }
        let raw_output = output.lock().expect("output").clone();
        assert!(
            strip_ansi(&raw_output).contains("lingua-pty-marker"),
            "missing marker in pty output: {raw_output:?}"
        );

        let _ = svc.handle_invoke("project-terminal:stop", &[json!(sid)]);
        let _ = fs::remove_dir_all(&user_data);
        let _ = fs::remove_dir_all(&proj);
    }

    #[cfg(unix)]
    #[test]
    fn a_program_that_ignores_input_does_not_block_writes_or_split_characters() {
        let base = env::temp_dir().join(format!("lingua-pty-block-{}", generate_uuid_v4()));
        let project = base.join("proj");
        fs::create_dir_all(&project).unwrap();
        let output = Arc::new(Mutex::new(String::new()));
        let sink = Arc::clone(&output);
        let push: PushSender = Arc::new(move |_, payload| {
            if let Some(data) = payload.get("data").and_then(Value::as_str) {
                sink.lock().unwrap().push_str(data);
            }
        });
        let sandbox = Arc::new(FsSandbox::new(&base.join("data")));
        let (root_id, _) = sandbox.mint_root(&project);
        let svc = ProjectTerminalService::new(sandbox, push);
        let started = svc.start(&[json!(root_id), json!(80), json!(24)]);
        let sid = started["sessionId"].as_str().unwrap().to_string();
        let wait_for = |needle: &str| {
            for _ in 0..100 {
                if output.lock().unwrap().contains(needle) {
                    return true;
                }
                thread::sleep(Duration::from_millis(50));
            }
            false
        };
        let script = "printf 'an\\303'; sleep 0.3; printf '\\261o-%s\\n' done; stty raw -echo; echo quiet-$((40+2)); sleep 6\n";
        assert_eq!(svc.write(&[json!(sid), json!(script)])["written"], true);
        assert!(wait_for("quiet-42"), "{}", output.lock().unwrap());
        let began = std::time::Instant::now();
        for _ in 0..4 {
            svc.write(&[json!(sid), json!("x".repeat(MAX_TERMINAL_WRITE_BYTES))]);
        }
        let blocked = began.elapsed();
        svc.stop(&[json!(sid)]);
        assert!(blocked < Duration::from_secs(1), "{blocked:?}");
        assert!(
            output.lock().unwrap().contains("an\u{f1}o-done"),
            "{}",
            output.lock().unwrap()
        );
        let _ = fs::remove_dir_all(&base);
    }

    #[cfg(unix)]
    #[test]
    fn typing_ahead_of_a_slow_program_loses_nothing() {
        let base = env::temp_dir().join(format!("lingua-pty-ahead-{}", generate_uuid_v4()));
        let project = base.join("proj");
        fs::create_dir_all(&project).unwrap();
        let output = Arc::new(Mutex::new(String::new()));
        let sink = Arc::clone(&output);
        let push: PushSender = Arc::new(move |_, payload| {
            if let Some(data) = payload.get("data").and_then(Value::as_str) {
                sink.lock().unwrap().push_str(data);
            }
        });
        let sandbox = Arc::new(FsSandbox::new(&base.join("data")));
        let (root_id, _) = sandbox.mint_root(&project);
        let svc = ProjectTerminalService::new(sandbox, push);
        let sid = svc.start(&[json!(root_id), json!(80), json!(24)])["sessionId"].clone();
        let wait_for = |needle: &str| {
            for _ in 0..160 {
                if output.lock().unwrap().contains(needle) {
                    return true;
                }
                thread::sleep(Duration::from_millis(50));
            }
            false
        };
        let total = MAX_TERMINAL_WRITE_BYTES + 500;
        let script = format!(
            "stty raw -echo; echo quiet-$((40+2)); sleep 1; echo got-$(head -c {total} | wc -c | tr -d ' ')-end\n"
        );
        svc.write(&[sid.clone(), json!(script)]);
        assert!(wait_for("quiet-42"));
        svc.write(&[sid.clone(), json!("x".repeat(MAX_TERMINAL_WRITE_BYTES))]);
        for _ in 0..500 {
            assert_eq!(svc.write(&[sid.clone(), json!("y")])["written"], true);
        }
        let arrived = wait_for(&format!("got-{total}-end"));
        svc.stop(&[sid]);
        assert!(arrived);
        let _ = fs::remove_dir_all(&base);
    }

    #[cfg(unix)]
    #[test]
    fn a_project_revoked_during_the_start_leaves_no_terminal() {
        let base = env::temp_dir().join(format!("lingua-pty-revoke-{}", generate_uuid_v4()));
        fs::create_dir_all(&base).unwrap();
        let sandbox = Arc::new(FsSandbox::new(&base.join("data")));
        let (root_id, _) = sandbox.mint_root(&base);
        let svc = ProjectTerminalService::new(Arc::clone(&sandbox), Arc::new(|_, _| {}));
        thread::scope(|scope| {
            // Stops the start between its project check and its registration.
            let held = svc.sessions.lock().unwrap();
            let start = scope.spawn(|| svc.start(&[json!(root_id), json!(80), json!(24)]));
            thread::sleep(Duration::from_millis(300));
            sandbox.revoke_root(&root_id);
            drop(held);
            let started = start.join().unwrap();
            svc.stop(&[started["sessionId"].clone()]);
            assert_eq!(started["ok"], false, "{started}");
        });
        assert!(svc.sessions.lock().unwrap().is_empty());
        let _ = fs::remove_dir_all(&base);
    }
}
