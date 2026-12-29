use std::collections::HashMap;
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use serde_json::{Value, json};

use crate::fs_ops::PushSender;
use crate::fs_permissions::FsSandbox;
use crate::runners::find_executable;

const DEFAULT_TEST_TIMEOUT_MS: u64 = 60_000;
const MAX_OUTPUT_BYTES: usize = 512 * 1024;

#[derive(Debug, Clone)]
struct DetectedCandidate {
    framework: &'static str,
    command: String,
    evidence: Vec<String>,
    available: bool,
    unavailable_reason: Option<&'static str>,
    program: Option<PathBuf>,
    base_args: Vec<String>,
}

struct ActiveTestRun {
    cancelled: Arc<AtomicBool>,
    child_pid: Arc<Mutex<Option<u32>>>,
}

impl ActiveTestRun {
    fn new() -> Self {
        Self {
            cancelled: Arc::new(AtomicBool::new(false)),
            child_pid: Arc::new(Mutex::new(None)),
        }
    }

    fn stop(&self) {
        self.cancelled.store(true, Ordering::SeqCst);
        if let Some(pid) = *self.child_pid.lock().expect("test child_pid mutex") {
            kill_pid(pid);
        }
    }
}

pub struct ProjectTestsService {
    sandbox: Arc<FsSandbox>,
    push: PushSender,
    active_runs: Mutex<HashMap<String, Arc<ActiveTestRun>>>,
}

impl ProjectTestsService {
    pub fn new(sandbox: Arc<FsSandbox>, push: PushSender) -> Self {
        Self {
            sandbox,
            push,
            active_runs: Mutex::new(HashMap::new()),
        }
    }

    pub fn handle_invoke(&self, channel: &str, args: &[Value]) -> Option<Result<Value, String>> {
        match channel {
            "project-tests:detect" => Some(self.detect(args)),
            "project-tests:run" => Some(self.run(args)),
            "project-tests:stop" => Some(self.stop(args)),
            _ => None,
        }
    }

    fn detect(&self, args: &[Value]) -> Result<Value, String> {
        let root_id = args
            .first()
            .and_then(Value::as_str)
            .ok_or_else(|| "project-tests:detect requires rootId".to_string())?;
        let resolved = self
            .sandbox
            .resolve_capability_path(root_id, "")
            .map_err(|c| c.message())?;
        let candidates = detect_candidates(&resolved.absolute_path);
        let kind = if candidates.is_empty() {
            "none"
        } else {
            "ready"
        };
        let items: Vec<Value> = candidates
            .into_iter()
            .map(|c| {
                let mut obj = json!({
                    "framework": c.framework,
                    "command": c.command,
                    "evidence": c.evidence,
                    "available": c.available,
                });
                if let Some(reason) = c.unavailable_reason {
                    obj["unavailableReason"] = Value::String(reason.to_string());
                }
                obj
            })
            .collect();
        Ok(json!({ "kind": kind, "candidates": items }))
    }

    fn stop(&self, args: &[Value]) -> Result<Value, String> {
        let root_id = args.first().and_then(Value::as_str).unwrap_or("");
        let run_id = args.get(1).and_then(Value::as_str).unwrap_or("");
        if root_id.is_empty() || run_id.is_empty() {
            return Ok(json!({ "stopped": false }));
        }
        let key = format!("{root_id}:{run_id}");
        let entry = self
            .active_runs
            .lock()
            .expect("project_tests active_runs mutex")
            .remove(&key);
        if let Some(handle) = entry {
            handle.stop();
            Ok(json!({ "stopped": true }))
        } else {
            Ok(json!({ "stopped": false }))
        }
    }

    fn run(&self, args: &[Value]) -> Result<Value, String> {
        let root_id = args
            .first()
            .and_then(Value::as_str)
            .ok_or_else(|| "project-tests:run requires rootId".to_string())?;
        let framework = args.get(1).and_then(Value::as_str).unwrap_or("");
        let run_id = args.get(2).and_then(Value::as_str).unwrap_or("");
        let scope_val = args.get(3);

        if !is_valid_run_id(run_id)
            || !matches!(framework, "vitest" | "jest" | "pytest" | "go" | "cargo")
        {
            return Ok(invalid_run_result(None, scope_val.cloned()));
        }
        let Some(scope) = parse_scope(scope_val) else {
            return Ok(invalid_run_result(Some(framework), None));
        };

        let resolved = self
            .sandbox
            .resolve_capability_path(root_id, "")
            .map_err(|c| c.message())?;
        let candidates = detect_candidates(&resolved.absolute_path);
        let Some(candidate) = candidates.into_iter().find(|c| c.framework == framework) else {
            return Ok(json!({
                "kind": "not-detected",
                "framework": framework,
                "command": "",
                "stdout": "",
                "stderr": "",
                "exitCode": -1,
                "executionTime": 0,
                "timeoutMs": DEFAULT_TEST_TIMEOUT_MS,
                "scope": scope.to_json(),
            }));
        };

        if !candidate.available {
            let mut res = json!({
                "kind": "unavailable",
                "framework": framework,
                "command": candidate.command,
                "stdout": "",
                "stderr": "",
                "exitCode": -1,
                "executionTime": 0,
                "timeoutMs": DEFAULT_TEST_TIMEOUT_MS,
                "scope": scope.to_json(),
            });
            if let Some(reason) = candidate.unavailable_reason {
                res["unavailableReason"] = Value::String(reason.to_string());
            }
            return Ok(res);
        }

        let Some(program) = candidate.program else {
            return Ok(json!({
                "kind": "unavailable",
                "framework": framework,
                "command": candidate.command,
                "stdout": "",
                "stderr": "",
                "exitCode": -1,
                "executionTime": 0,
                "timeoutMs": DEFAULT_TEST_TIMEOUT_MS,
                "unavailableReason": "toolchain-not-found",
                "scope": scope.to_json(),
            }));
        };

        let mut argv = candidate.base_args;
        append_scope_args(framework, &scope, &mut argv);

        let key = format!("{root_id}:{run_id}");
        let handle = Arc::new(ActiveTestRun::new());
        {
            let mut guard = self
                .active_runs
                .lock()
                .expect("project_tests active_runs mutex");
            if guard.contains_key(&key) {
                return Ok(json!({
                    "kind": "busy",
                    "framework": framework,
                    "command": candidate.command,
                    "stdout": "",
                    "stderr": "",
                    "exitCode": -1,
                    "executionTime": 0,
                    "timeoutMs": DEFAULT_TEST_TIMEOUT_MS,
                    "scope": scope.to_json(),
                }));
            }
            guard.insert(key.clone(), Arc::clone(&handle));
        }

        let started = Instant::now();
        let mut cmd = Command::new(&program);
        cmd.args(&argv)
            .current_dir(&resolved.absolute_path)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());

        let mut child = match cmd.spawn() {
            Ok(c) => c,
            Err(err) => {
                self.active_runs
                    .lock()
                    .expect("project_tests active_runs mutex")
                    .remove(&key);
                return Ok(json!({
                    "kind": "failed",
                    "framework": framework,
                    "command": candidate.command,
                    "stdout": "",
                    "stderr": err.to_string(),
                    "exitCode": -1,
                    "executionTime": started.elapsed().as_millis() as u64,
                    "timeoutMs": DEFAULT_TEST_TIMEOUT_MS,
                    "scope": scope.to_json(),
                }));
            }
        };

        *handle.child_pid.lock().expect("test child_pid mutex") = Some(child.id());

        let ordered = Arc::new(Mutex::new(String::new()));
        let stdout_pipe = child.stdout.take();
        let stderr_pipe = child.stderr.take();

        let out_ordered = Arc::clone(&ordered);
        let out_push = Arc::clone(&self.push);
        let out_run_id = run_id.to_string();
        let out_thread = thread::spawn(move || {
            stream_pipe(stdout_pipe, "stdout", &out_run_id, out_push, out_ordered)
        });

        let err_ordered = Arc::clone(&ordered);
        let err_push = Arc::clone(&self.push);
        let err_run_id = run_id.to_string();
        let err_thread = thread::spawn(move || {
            stream_pipe(stderr_pipe, "stderr", &err_run_id, err_push, err_ordered)
        });

        let deadline = Instant::now() + Duration::from_millis(DEFAULT_TEST_TIMEOUT_MS);
        let mut timed_out = false;
        let mut stopped = false;
        let exit_code = loop {
            match child.try_wait() {
                Ok(Some(status)) => break status.code().unwrap_or(-1),
                Ok(None) => {
                    if handle.cancelled.load(Ordering::SeqCst) {
                        stopped = true;
                        let _ = child.kill();
                        let _ = child.wait();
                        break -1;
                    }
                    if Instant::now() >= deadline {
                        timed_out = true;
                        let _ = child.kill();
                        let _ = child.wait();
                        break -1;
                    }
                    thread::sleep(Duration::from_millis(20));
                }
                Err(_) => {
                    let _ = child.kill();
                    break -1;
                }
            }
        };

        self.active_runs
            .lock()
            .expect("project_tests active_runs mutex")
            .remove(&key);

        let stdout = out_thread.join().unwrap_or_default();
        let stderr = err_thread.join().unwrap_or_default();
        let ordered_output = ordered.lock().expect("ordered mutex").clone();
        let elapsed = started.elapsed().as_millis() as u64;

        let kind = if stopped {
            "stopped"
        } else if timed_out {
            "timed-out"
        } else if exit_code == 0 {
            "success"
        } else {
            "failed"
        };

        Ok(json!({
            "kind": kind,
            "framework": framework,
            "command": candidate.command,
            "orderedOutput": ordered_output,
            "stdout": stdout,
            "stderr": stderr,
            "exitCode": exit_code,
            "executionTime": elapsed,
            "timeoutMs": DEFAULT_TEST_TIMEOUT_MS,
            "scope": scope.to_json(),
        }))
    }
}

fn stream_pipe<R: Read>(
    pipe: Option<R>,
    stream_name: &'static str,
    run_id: &str,
    push: PushSender,
    ordered: Arc<Mutex<String>>,
) -> String {
    let Some(mut reader) = pipe else {
        return String::new();
    };
    let mut collected = Vec::new();
    let mut chunk = [0u8; 4096];
    loop {
        match reader.read(&mut chunk) {
            Ok(0) => break,
            Ok(n) => {
                let text = String::from_utf8_lossy(&chunk[..n]).into_owned();
                push(
                    "project-tests:output",
                    json!({
                        "runId": run_id,
                        "stream": stream_name,
                        "chunk": text,
                    }),
                );
                let remaining = MAX_OUTPUT_BYTES.saturating_sub(collected.len());
                if remaining > 0 {
                    collected.extend_from_slice(&chunk[..n.min(remaining)]);
                }
                let mut ord = ordered.lock().expect("ordered mutex");
                if ord.len() < MAX_OUTPUT_BYTES {
                    let take = text.len().min(MAX_OUTPUT_BYTES - ord.len());
                    let mut end = take;
                    while end > 0 && !text.is_char_boundary(end) {
                        end -= 1;
                    }
                    ord.push_str(&text[..end]);
                }
            }
            Err(_) => break,
        }
    }
    String::from_utf8_lossy(&collected).into_owned()
}

fn detect_candidates(root: &Path) -> Vec<DetectedCandidate> {
    let mut out = Vec::new();

    // Package.json -> Vitest / Jest
    let pkg_path = root.join("package.json");
    let pkg_json: Option<Value> = fs::read_to_string(&pkg_path)
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok());
    let has_dep = |name: &str| -> bool {
        pkg_json.as_ref().is_some_and(|v| {
            v.get("devDependencies").and_then(|d| d.get(name)).is_some()
                || v.get("dependencies").and_then(|d| d.get(name)).is_some()
        })
    };

    let vitest_config = ["vitest.config.ts", "vitest.config.mts", "vitest.config.js"]
        .into_iter()
        .find(|f| root.join(f).is_file());
    if vitest_config.is_some() || has_dep("vitest") {
        let mut evidence = Vec::new();
        if let Some(cfg) = vitest_config {
            evidence.push(cfg.to_string());
        }
        if has_dep("vitest") {
            evidence.push("package.json".to_string());
        }
        let local_bin = local_node_bin(root, "vitest");
        let node_bin = find_executable("node");
        let (available, reason, program, args) = if let Some(vbin) = local_bin {
            if node_bin.is_some() {
                (true, None, Some(vbin), vec!["run".to_string()])
            } else {
                (false, Some("node-not-found"), None, Vec::new())
            }
        } else {
            (false, Some("dependencies-not-installed"), None, Vec::new())
        };
        out.push(DetectedCandidate {
            framework: "vitest",
            command: "vitest run".to_string(),
            evidence,
            available,
            unavailable_reason: reason,
            program,
            base_args: args,
        });
    }

    let jest_config = [
        "jest.config.ts",
        "jest.config.js",
        "jest.config.cjs",
        "jest.config.json",
    ]
    .into_iter()
    .find(|f| root.join(f).is_file());
    if jest_config.is_some() || has_dep("jest") {
        let mut evidence = Vec::new();
        if let Some(cfg) = jest_config {
            evidence.push(cfg.to_string());
        }
        if has_dep("jest") {
            evidence.push("package.json".to_string());
        }
        let local_bin = local_node_bin(root, "jest");
        let (available, reason, program, args) = if let Some(jbin) = local_bin {
            if find_executable("node").is_some() {
                (true, None, Some(jbin), vec!["--ci".to_string()])
            } else {
                (false, Some("node-not-found"), None, Vec::new())
            }
        } else {
            (false, Some("dependencies-not-installed"), None, Vec::new())
        };
        out.push(DetectedCandidate {
            framework: "jest",
            command: "jest --ci".to_string(),
            evidence,
            available,
            unavailable_reason: reason,
            program,
            base_args: args,
        });
    }

    // Cargo
    if root.join("Cargo.toml").is_file() {
        let cargo = find_executable("cargo");
        out.push(DetectedCandidate {
            framework: "cargo",
            command: "cargo test".to_string(),
            evidence: vec!["Cargo.toml".to_string()],
            available: cargo.is_some(),
            unavailable_reason: if cargo.is_some() {
                None
            } else {
                Some("toolchain-not-found")
            },
            program: cargo,
            base_args: vec!["test".to_string()],
        });
    }

    // Go
    if root.join("go.mod").is_file() {
        let go_bin = find_executable("go");
        out.push(DetectedCandidate {
            framework: "go",
            command: "go test ./...".to_string(),
            evidence: vec!["go.mod".to_string()],
            available: go_bin.is_some(),
            unavailable_reason: if go_bin.is_some() {
                None
            } else {
                Some("toolchain-not-found")
            },
            program: go_bin,
            base_args: vec!["test".to_string(), "./...".to_string()],
        });
    }

    // Pytest
    let py_marker = ["pytest.ini", "pyproject.toml", "conftest.py"]
        .into_iter()
        .find(|f| root.join(f).is_file());
    if let Some(marker) = py_marker {
        let pytest = find_executable("pytest");
        out.push(DetectedCandidate {
            framework: "pytest",
            command: "pytest".to_string(),
            evidence: vec![marker.to_string()],
            available: pytest.is_some(),
            unavailable_reason: if pytest.is_some() {
                None
            } else {
                Some("toolchain-not-found")
            },
            program: pytest,
            base_args: Vec::new(),
        });
    }

    out
}

fn local_node_bin(root: &Path, name: &str) -> Option<PathBuf> {
    let bin_dir = root.join("node_modules").join(".bin");
    let candidate = if cfg!(target_os = "windows") {
        bin_dir.join(format!("{name}.cmd"))
    } else {
        bin_dir.join(name)
    };
    candidate.is_file().then_some(candidate)
}

#[derive(Debug, Clone)]
enum ParsedScope {
    All,
    File(String),
    Test { file: String, path: Vec<String> },
}

impl ParsedScope {
    fn to_json(&self) -> Value {
        match self {
            Self::All => json!({ "kind": "all" }),
            Self::File(file) => json!({ "kind": "file", "file": file }),
            Self::Test { file, path } => json!({ "kind": "test", "file": file, "path": path }),
        }
    }
}

fn parse_scope(value: Option<&Value>) -> Option<ParsedScope> {
    let Some(val) = value else {
        return Some(ParsedScope::All);
    };
    if val.is_null() {
        return Some(ParsedScope::All);
    }
    let obj = val.as_object()?;
    match obj.get("kind").and_then(Value::as_str)? {
        "all" => Some(ParsedScope::All),
        "file" => {
            let file = obj.get("file").and_then(Value::as_str)?;
            if !is_safe_scope_rel_path(file) {
                return None;
            }
            Some(ParsedScope::File(file.to_string()))
        }
        "test" => {
            let file = obj.get("file").and_then(Value::as_str)?;
            if !is_safe_scope_rel_path(file) {
                return None;
            }
            let arr = obj.get("path").and_then(Value::as_array)?;
            if arr.is_empty() || arr.len() > 32 {
                return None;
            }
            let mut path = Vec::with_capacity(arr.len());
            for item in arr {
                let s = item.as_str()?;
                if !is_safe_scope_text(s) {
                    return None;
                }
                path.push(s.to_string());
            }
            Some(ParsedScope::Test {
                file: file.to_string(),
                path,
            })
        }
        _ => None,
    }
}

fn is_valid_run_id(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 128
        && s.as_bytes()[0].is_ascii_alphanumeric()
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
}

fn is_safe_scope_text(s: &str) -> bool {
    !s.is_empty() && s.len() <= 512 && !s.chars().any(|c| (c as u32) < 0x20 || (c as u32) == 0x7f)
}

fn is_safe_scope_rel_path(s: &str) -> bool {
    if !is_safe_scope_text(s) {
        return false;
    }
    if s == "." {
        return true;
    }
    if s.starts_with('/') || s.contains('\\') {
        return false;
    }
    let bytes = s.as_bytes();
    if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
        return false;
    }
    s.split('/').all(|seg| {
        !seg.is_empty()
            && seg != "."
            && seg != ".."
            && !seg.starts_with('-')
            && !seg.starts_with('@')
    })
}

fn append_scope_args(framework: &str, scope: &ParsedScope, argv: &mut Vec<String>) {
    match (framework, scope) {
        (_, ParsedScope::All) => {}
        ("vitest", ParsedScope::File(file)) => argv.push(file.clone()),
        ("vitest", ParsedScope::Test { file, path }) => {
            argv.push(file.clone());
            argv.push("-t".to_string());
            argv.push(path.join(" "));
        }
        ("jest", ParsedScope::File(file)) => {
            argv.push("--runTestsByPath".to_string());
            argv.push(file.clone());
        }
        ("jest", ParsedScope::Test { file, path }) => {
            argv.push("--runTestsByPath".to_string());
            argv.push(file.clone());
            argv.push("-t".to_string());
            argv.push(path.join(" "));
        }
        ("pytest", ParsedScope::File(file)) => argv.push(file.clone()),
        ("pytest", ParsedScope::Test { file, path }) => {
            argv.push(format!("{file}::{}", path.join("::")));
        }
        ("go", ParsedScope::File(dir)) => {
            argv.pop();
            let pkg = if dir == "." {
                ".".to_string()
            } else {
                format!("./{dir}")
            };
            argv.push(pkg);
        }
        ("go", ParsedScope::Test { file, path }) => {
            argv.pop();
            let pkg = if file == "." {
                ".".to_string()
            } else {
                format!("./{file}")
            };
            argv.push(pkg);
            argv.push("-run".to_string());
            argv.push(format!("^{}$", path.join("/")));
        }
        ("cargo", ParsedScope::File(_)) => {}
        ("cargo", ParsedScope::Test { path, .. }) => {
            argv.push(path.join("::"));
        }
        _ => {}
    }
}

fn invalid_run_result(framework: Option<&str>, scope: Option<Value>) -> Value {
    let mut res = json!({
        "kind": "invalid-request",
        "framework": framework,
        "command": "",
        "stdout": "",
        "stderr": "",
        "exitCode": -1,
        "executionTime": 0,
        "timeoutMs": DEFAULT_TEST_TIMEOUT_MS,
    });
    if let Some(s) = scope {
        res["scope"] = s;
    }
    res
}

fn kill_pid(pid: u32) {
    #[cfg(unix)]
    {
        let _ = Command::new("kill")
            .args(["-9", &pid.to_string()])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }
    #[cfg(windows)]
    {
        let _ = Command::new("taskkill")
            .args(["/PID", &pid.to_string(), "/T", "/F"])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::env;
    use std::time::{SystemTime, UNIX_EPOCH};

    #[test]
    fn detects_and_runs_cargo_project_tests_with_streaming_output() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock")
            .as_nanos();
        let user_data = env::temp_dir().join(format!("lingua-ptests-data-{nanos}"));
        let proj = env::temp_dir().join(format!("lingua-ptests-cargo-{nanos}"));
        fs::create_dir_all(proj.join("src")).expect("create src");
        fs::write(
            proj.join("Cargo.toml"),
            "[package]\nname = \"mini_demo\"\nversion = \"0.1.0\"\nedition = \"2021\"\n",
        )
        .expect("Cargo.toml");
        fs::write(
            proj.join("src/lib.rs"),
            "#[test]\nfn adds() { assert_eq!(2 + 2, 4); }\n",
        )
        .expect("lib.rs");

        let sandbox = Arc::new(FsSandbox::new(&user_data));
        let (root_id, _) = sandbox.mint_root(&proj);

        let chunks = Arc::new(Mutex::new(Vec::<Value>::new()));
        let chunks_ref = Arc::clone(&chunks);
        let push: PushSender = Arc::new(move |ch, payload| {
            if ch == "project-tests:output" {
                chunks_ref.lock().expect("chunks").push(payload);
            }
        });

        let svc = ProjectTestsService::new(sandbox, push);
        let detected = svc
            .handle_invoke("project-tests:detect", &[json!(root_id)])
            .unwrap()
            .unwrap();
        assert_eq!(detected["kind"], "ready");
        assert_eq!(detected["candidates"][0]["framework"], "cargo");
        assert_eq!(detected["candidates"][0]["available"], true);

        let result = svc
            .handle_invoke(
                "project-tests:run",
                &[json!(root_id), json!("cargo"), json!("run-1")],
            )
            .unwrap()
            .unwrap();
        assert_eq!(result["kind"], "success");
        assert_eq!(result["exitCode"], 0);
        assert!(
            result["stdout"]
                .as_str()
                .unwrap()
                .contains("test adds ... ok")
        );
        assert!(!chunks.lock().expect("chunks").is_empty());

        let _ = fs::remove_dir_all(&user_data);
        let _ = fs::remove_dir_all(&proj);
    }
}
