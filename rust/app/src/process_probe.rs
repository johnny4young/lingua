//! Bounded capture of a short-lived probe command such as `node --version`.

use std::collections::HashMap;
use std::ffi::OsStr;
use std::io::{ErrorKind, Read};
use std::path::Path;
use std::process::{Child, Command, Stdio};
use std::sync::mpsc;
use std::time::{Duration, Instant};

const MAX_CAPTURE_BYTES: u64 = 1024 * 1024;

/// How long to wait for the pipe to close once the probe itself has exited.
const PIPE_GRACE: Duration = Duration::from_millis(500);

pub fn kill_child_process_tree(child: &mut Child) {
    #[cfg(unix)]
    {
        let pid = child.id() as libc::pid_t;
        if pid > 0 {
            // SAFETY: child was spawned with `process_group(0)`, so `-pid` targets its group.
            unsafe {
                let _ = libc::kill(-pid, libc::SIGKILL);
            }
        }
    }
    let _ = child.kill();
    let _ = child.wait();
}

/// Runs a probe and returns whether it succeeded with what it printed. A
/// descendant that inherited stdout cannot hold the result back.
pub fn capture_probe_stdout(
    program: impl AsRef<OsStr>,
    args: &[&str],
    cwd: Option<&Path>,
    env: &HashMap<String, String>,
    timeout: Duration,
) -> Option<(bool, String)> {
    let mut command = Command::new(program);
    command
        .args(args)
        .env_clear()
        .envs(env)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    if let Some(cwd) = cwd {
        command.current_dir(cwd);
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        command.process_group(0);
    }
    let mut child = command.spawn().ok()?;
    let mut stdout = child.stdout.take()?.take(MAX_CAPTURE_BYTES);
    let (tx, rx) = mpsc::channel::<Vec<u8>>();
    std::thread::spawn(move || {
        let mut chunk = [0u8; 4096];
        loop {
            match stdout.read(&mut chunk) {
                Ok(0) => break,
                Ok(n) if tx.send(chunk[..n].to_vec()).is_err() => break,
                Ok(_) => {}
                Err(err) if err.kind() == ErrorKind::Interrupted => {}
                Err(_) => break,
            }
        }
    });

    let deadline = Instant::now() + timeout;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) if Instant::now() < deadline => {
                std::thread::sleep(Duration::from_millis(10));
            }
            _ => {
                kill_child_process_tree(&mut child);
                return None;
            }
        }
    };
    let mut captured = Vec::new();
    let grace_end = Instant::now() + PIPE_GRACE;
    while let Ok(chunk) = rx.recv_timeout(grace_end.saturating_duration_since(Instant::now())) {
        captured.extend_from_slice(&chunk);
    }
    Some((
        status.success(),
        String::from_utf8_lossy(&captured).into_owned(),
    ))
}
