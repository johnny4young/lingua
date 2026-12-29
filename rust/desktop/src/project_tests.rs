use std::collections::HashMap;
use std::fs;
use std::io::{self, Read};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use serde_json::{Value, json};

use crate::cargo_workspace::{CargoLayout, CargoWorkspace};
use crate::fs_ops::PushSender;
use crate::fs_permissions::{FsSandbox, normalize_lexical_path};
use crate::ipc::generate_uuid_v4;
use crate::project_test_reports::{
    GoTestCollector, ParsedProjectTestCases, contained_cases, parse_cargo_test_output,
    parse_jest_style_report, parse_pytest_junit,
};
use crate::runners::{ActiveRun, build_runner_env, find_executable, supervise_child};
use crate::utf8_stream::{append_bounded, stream_text};

const DEFAULT_TEST_TIMEOUT_MS: u64 = 5 * 60 * 1000;
const CONFIG_READ_LIMIT_BYTES: u64 = 512 * 1024;
const REPORT_READ_LIMIT_BYTES: u64 = 16 * 1024 * 1024;
const MAX_TEST_FOLDER_ENTRIES: usize = 1_000;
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

const UNREADABLE_WORKSPACE_MESSAGE: &str = "Lingua could not read the members of this Cargo workspace, so it did not run this scope: tests of other members could run too. Run all tests instead.";

struct ActiveTestRun {
    run_id: String,
    active: Arc<ActiveRun>,
    report_dir: Option<TempReportDir>,
}

impl ActiveTestRun {
    fn new(run_id: &str, report_dir: Option<TempReportDir>) -> Self {
        Self {
            run_id: run_id.to_string(),
            active: Arc::new(ActiveRun::new()),
            report_dir,
        }
    }

    fn stop(&self) {
        self.active.stop();
    }
}

/// Frees the project for the next run, unless Stop already did.
struct RegisteredRun<'a> {
    service: &'a ProjectTestsService,
    key: String,
    handle: Arc<ActiveTestRun>,
}

impl Drop for RegisteredRun<'_> {
    fn drop(&mut self) {
        let mut guard = self
            .service
            .active_runs
            .lock()
            .expect("project_tests active_runs mutex");
        if guard
            .get(&self.key)
            .is_some_and(|run| Arc::ptr_eq(run, &self.handle))
        {
            guard.remove(&self.key);
        }
    }
}

pub struct ProjectTestsService {
    sandbox: Arc<FsSandbox>,
    push: PushSender,
    // Keyed by `root_id` so only one test run executes per approved project root.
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

    pub fn stop_for_root(&self, root_id: &str) {
        let entry = self
            .active_runs
            .lock()
            .expect("project_tests active_runs mutex")
            .remove(root_id);
        if let Some(handle) = entry {
            handle.stop();
        }
    }

    pub fn stop_all(&self) {
        let mut guard = self
            .active_runs
            .lock()
            .expect("project_tests active_runs mutex");
        for (_, handle) in guard.drain() {
            handle.stop();
            // The app is quitting, so the run's thread may not live to drop it.
            if let Some(ref dir) = handle.report_dir {
                dir.remove();
            }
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
        let entry = {
            let mut guard = self
                .active_runs
                .lock()
                .expect("project_tests active_runs mutex");
            if guard.get(root_id).is_some_and(|h| h.run_id == run_id) {
                guard.remove(root_id)
            } else {
                None
            }
        };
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
        let Some(scope) = parse_scope(framework, scope_val) else {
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

        let cwd = normalize_lexical_path(&resolved.absolute_path);
        let mut argv = candidate.base_args;
        let report_dir = match framework {
            "vitest" | "jest" | "pytest" => TempReportDir::create(),
            _ => None,
        };
        let report_file = report_dir.as_ref().map(|dir| {
            let file_name = if framework == "pytest" {
                "report.xml"
            } else {
                "report.json"
            };
            dir.path().join(file_name)
        });
        let key = root_id.to_string();
        let handle = Arc::new(ActiveTestRun::new(run_id, report_dir));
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
        let registered = RegisteredRun {
            service: self,
            key,
            handle: Arc::clone(&handle),
        };
        // A project revoked before the insert found no run to stop.
        if let Err(code) = self.sandbox.resolve_capability_path(root_id, "") {
            self.stop_for_root(root_id);
            return Err(code.message());
        }

        let case_source = match framework {
            "go" => {
                let module_path = read_go_module_path(&resolved.absolute_path);
                let collector = GoTestCollector::new(module_path);
                Some(CaseSource::Go(Arc::new(Mutex::new(collector))))
            }
            "cargo" => Some(CaseSource::Cargo(Arc::new(CargoCases {
                layout: CargoLayout::load(
                    &program,
                    &cwd,
                    &build_runner_env(None, true),
                    &handle.active,
                ),
                ..CargoCases::default()
            }))),
            _ => None,
        };
        append_report_args(framework, report_file.as_deref(), &mut argv);
        let workspace = match case_source {
            Some(CaseSource::Cargo(ref cases)) => {
                let not_run = |kind: &str, stderr: &str| {
                    json!({
                        "kind": kind,
                        "framework": framework,
                        "command": candidate.command,
                        "stdout": "",
                        "stderr": stderr,
                        "exitCode": -1,
                        "executionTime": 0,
                        "timeoutMs": DEFAULT_TEST_TIMEOUT_MS,
                        "scope": scope.to_json(),
                    })
                };
                if handle.active.cancelled.load(Ordering::SeqCst) {
                    return Ok(not_run("stopped", ""));
                }
                if let CargoLayout::Unreadable(ref reason) = cases.layout
                    && !matches!(scope, ParsedScope::All)
                {
                    let message = format!("{UNREADABLE_WORKSPACE_MESSAGE}\n\n{reason}");
                    return Ok(not_run("failed", &message));
                }
                cases.layout.workspace()
            }
            _ => None,
        };
        if !append_scope_args(framework, &scope, workspace, &mut argv) {
            return Ok(invalid_run_result(Some(framework), None));
        }
        if framework == "vitest"
            && let Some(ref dir) = handle.report_dir
            && let Some(scoped) = scoped_vitest_args(dir.path(), &argv[0], &cwd, &scope)
        {
            argv = scoped;
        }

        let started = Instant::now();
        let mut env_map = build_runner_env(None, true);
        if framework == "pytest" {
            env_map.insert("PYTHONUNBUFFERED".to_string(), "1".to_string());
        }
        if framework == "cargo" {
            env_map.insert("CARGO_TERM_COLOR".to_string(), "never".to_string());
        }
        env_map.insert("NO_COLOR".to_string(), "1".to_string());
        let mut cmd = Command::new(&program);
        cmd.args(&argv)
            .current_dir(&cwd)
            .env_clear()
            .envs(&env_map)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        #[cfg(unix)]
        {
            use std::os::unix::process::CommandExt;
            cmd.process_group(0);
        }

        // Cargo names each test binary on stderr and libtest reports on stdout. Only a shared
        // pipe keeps every result under its own header.
        let spawned = if framework == "cargo" {
            spawn_with_joined_output(cmd)
        } else {
            cmd.spawn().map(|child| (child, None))
        };
        let (mut child, joined_pipe) = match spawned {
            Ok(spawned) => spawned,
            Err(err) => {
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

        let child_pid = child.id();
        *handle
            .active
            .child_pid
            .lock()
            .expect("test child_pid mutex") = Some(child_pid);

        let ordered = Arc::new(Mutex::new(String::new()));
        let stdout_pipe: Option<Box<dyn Read + Send>> = match joined_pipe {
            Some(pipe) => Some(Box::new(pipe)),
            None => child.stdout.take().map(|pipe| Box::new(pipe) as _),
        };
        let stderr_pipe = child.stderr.take();

        // Closed with the run, so a leftover process cannot write into the next one.
        let is_open = Arc::new(AtomicBool::new(true));
        let push: PushSender = {
            let (push, is_open) = (Arc::clone(&self.push), Arc::clone(&is_open));
            Arc::new(move |channel, payload| {
                if is_open.load(Ordering::SeqCst) {
                    push(channel, payload);
                }
            })
        };
        let stdout = Arc::new(Mutex::new(String::new()));
        let stderr = Arc::new(Mutex::new(String::new()));
        let out_thread = {
            let (push, ordered) = (Arc::clone(&push), Arc::clone(&ordered));
            let (run_id, sink) = (run_id.to_string(), Arc::clone(&stdout));
            let cases = case_source.clone();
            thread::spawn(move || {
                stream_pipe(stdout_pipe, "stdout", &run_id, push, ordered, &sink, cases);
            })
        };
        let err_thread = {
            let (push, ordered) = (push, Arc::clone(&ordered));
            let (run_id, sink) = (run_id.to_string(), Arc::clone(&stderr));
            thread::spawn(move || {
                stream_pipe(stderr_pipe, "stderr", &run_id, push, ordered, &sink, None);
            })
        };

        let end = supervise_child(
            &mut child,
            Some((&handle.active.cancelled, &handle.active.child_pid)),
            Instant::now() + Duration::from_millis(DEFAULT_TEST_TIMEOUT_MS),
            &[&out_thread, &err_thread],
        );
        is_open.store(false, Ordering::SeqCst);

        drop(registered);

        let stdout = stdout.lock().expect("stdout mutex").clone();
        let stderr = stderr.lock().expect("stderr mutex").clone();
        let ordered_output = ordered.lock().expect("ordered mutex").clone();
        let elapsed = started.elapsed().as_millis() as u64;

        let kind = if end.stopped {
            "stopped"
        } else if end.timed_out {
            "timed-out"
        } else if end.exit_code == 0 {
            "success"
        } else {
            "failed"
        };

        let parsed_cases =
            read_project_test_cases(framework, &cwd, report_file.as_deref(), case_source)
                .map(contained_cases);

        let mut response = json!({
            "kind": kind,
            "framework": framework,
            "command": candidate.command,
            "orderedOutput": ordered_output,
            "stdout": stdout,
            "stderr": stderr,
            "exitCode": end.exit_code,
            "executionTime": elapsed,
            "timeoutMs": DEFAULT_TEST_TIMEOUT_MS,
            "scope": scope.to_json(),
        });
        if let Some(parsed) = parsed_cases {
            let case_values: Vec<Value> = parsed.cases.iter().map(|c| c.to_json()).collect();
            response["cases"] = Value::Array(case_values);
            if parsed.truncated {
                response["casesTruncated"] = Value::Bool(true);
            }
        }
        Ok(response)
    }
}

/// Reads test cases from a run's output while it streams.
#[derive(Clone)]
enum CaseSource {
    Go(Arc<Mutex<GoTestCollector>>),
    /// Kept apart from the shown output, which compiler warnings alone can fill.
    Cargo(Arc<CargoCases>),
}

#[derive(Default)]
struct CargoCases {
    transcript: Mutex<String>,
    layout: CargoLayout,
}

/// The command is consumed because it holds write ends that would keep the pipe open.
fn spawn_with_joined_output(mut cmd: Command) -> io::Result<(Child, Option<io::PipeReader>)> {
    let (reader, writer) = io::pipe()?;
    cmd.stdout(writer.try_clone()?).stderr(writer);
    Ok((cmd.spawn()?, Some(reader)))
}

fn stream_pipe<R: Read>(
    pipe: Option<R>,
    stream_name: &'static str,
    run_id: &str,
    push: PushSender,
    ordered: Arc<Mutex<String>>,
    collected: &Mutex<String>,
    case_source: Option<CaseSource>,
) {
    stream_text(pipe, |text| {
        let emit_text = match case_source {
            Some(CaseSource::Go(ref go)) => go.lock().expect("go collector mutex").push(text),
            Some(CaseSource::Cargo(ref cases)) => {
                append_bounded(&cases.transcript, text, REPORT_READ_LIMIT_BYTES as usize);
                text.to_string()
            }
            None => text.to_string(),
        };
        if emit_text.is_empty() {
            return;
        }
        append_bounded(&ordered, &emit_text, MAX_OUTPUT_BYTES);
        append_bounded(collected, &emit_text, MAX_OUTPUT_BYTES);
        push(
            "project-tests:output",
            json!({
                "runId": run_id,
                "stream": stream_name,
                "chunk": emit_text,
            }),
        );
    });
    if let Some(CaseSource::Go(ref go)) = case_source {
        let tail = go.lock().expect("go collector mutex").flush();
        if !tail.is_empty() {
            append_bounded(&ordered, &tail, MAX_OUTPUT_BYTES);
            append_bounded(collected, &tail, MAX_OUTPUT_BYTES);
            push(
                "project-tests:output",
                json!({
                    "runId": run_id,
                    "stream": stream_name,
                    "chunk": tail,
                }),
            );
        }
    }
}

fn read_go_module_path(root: &Path) -> String {
    let Some(contents) = read_small_text(&root.join("go.mod")) else {
        return String::new();
    };
    for line in contents.lines() {
        let trimmed = line.trim();
        if let Some(rest) = trimmed.strip_prefix("module")
            && rest.starts_with(char::is_whitespace)
            && let Some(token) = rest.split_whitespace().next()
        {
            return token.trim_matches('"').to_string();
        }
    }
    String::new()
}

fn append_report_args(framework: &str, report_file: Option<&Path>, argv: &mut Vec<String>) {
    match framework {
        "vitest" => {
            if let Some(file) = report_file {
                argv.push("--reporter=default".to_string());
                argv.push("--reporter=json".to_string());
                argv.push(format!("--outputFile.json={}", file.to_string_lossy()));
            }
        }
        "jest" => {
            if let Some(file) = report_file {
                argv.push("--json".to_string());
                argv.push(format!("--outputFile={}", file.to_string_lossy()));
                argv.push("--testLocationInResults".to_string());
            }
        }
        "pytest" => {
            if let Some(file) = report_file {
                argv.push("-o".to_string());
                argv.push("junit_family=xunit1".to_string());
                argv.push(format!("--junitxml={}", file.to_string_lossy()));
            }
        }
        "go" => {
            // Insert `-json` right after `test` before package target (`./...`).
            if argv.first().map(String::as_str) == Some("test") {
                argv.insert(1, "-json".to_string());
            }
        }
        "cargo" => {
            argv.push("--color".to_string());
            argv.push("never".to_string());
            argv.push("--no-fail-fast".to_string());
        }
        _ => {}
    }
}

struct TempReportDir(PathBuf);

impl TempReportDir {
    fn create() -> Option<Self> {
        let dir = std::env::temp_dir().join(format!("lingua-tests-{}", generate_uuid_v4()));
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            fs::DirBuilder::new().mode(0o700).create(&dir).ok()?;
        }
        #[cfg(not(unix))]
        {
            fs::DirBuilder::new().create(&dir).ok()?;
        }
        Some(Self(dir))
    }

    fn path(&self) -> &Path {
        &self.0
    }

    fn remove(&self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

impl Drop for TempReportDir {
    fn drop(&mut self) {
        self.remove();
    }
}

fn read_report_file(path: &Path) -> Option<String> {
    let lmeta = fs::symlink_metadata(path).ok()?;
    if lmeta.file_type().is_symlink() || !lmeta.is_file() || lmeta.len() > REPORT_READ_LIMIT_BYTES {
        return None;
    }
    let file = fs::File::open(path).ok()?;
    let fmeta = file.metadata().ok()?;
    if !fmeta.is_file() {
        return None;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if fmeta.ino() != lmeta.ino() || fmeta.dev() != lmeta.dev() {
            return None;
        }
    }
    let mut buf = Vec::with_capacity((fmeta.len() as usize).min(REPORT_READ_LIMIT_BYTES as usize));
    file.take(REPORT_READ_LIMIT_BYTES + 1)
        .read_to_end(&mut buf)
        .ok()?;
    if buf.len() as u64 > REPORT_READ_LIMIT_BYTES {
        return None;
    }
    String::from_utf8(buf).ok()
}

fn read_project_test_cases(
    framework: &str,
    root_path: &Path,
    report_file: Option<&Path>,
    case_source: Option<CaseSource>,
) -> Option<ParsedProjectTestCases> {
    match case_source {
        Some(CaseSource::Go(go)) => return Some(go.lock().expect("go mutex").finish()),
        Some(CaseSource::Cargo(cases)) => {
            let text = cases.transcript.lock().expect("cargo transcript mutex");
            let mut parsed = parse_cargo_test_output(&text, cases.layout.workspace());
            // A character that did not fit leaves up to 3 bytes free.
            parsed.truncated |= text.len() + 3 >= REPORT_READ_LIMIT_BYTES as usize;
            return Some(parsed);
        }
        None => {}
    }
    match framework {
        "pytest" => report_file
            .and_then(read_report_file)
            .and_then(|xml| parse_pytest_junit(&xml, root_path)),
        "vitest" | "jest" => {
            let text = report_file.and_then(read_report_file)?;
            let parsed = parse_jest_style_report(&text, root_path)?;
            if !parsed.cases.is_empty() {
                return Some(parsed);
            }
            let Ok(real) = fs::canonicalize(root_path) else {
                return Some(parsed);
            };
            if real == root_path {
                Some(parsed)
            } else {
                parse_jest_style_report(&text, &real)
            }
        }
        _ => None,
    }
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
        let local_entry = local_node_entrypoint(root, "vitest");
        let node_bin = find_executable("node");
        let (available, reason, program, args) = if let Some(entry) = local_entry {
            if let Some(node) = node_bin {
                let mut args = vec![entry.to_string_lossy().into_owned(), "run".to_string()];
                if vitest_supports_locations(root) {
                    args.push("--includeTaskLocation".to_string());
                }
                (true, None, Some(node), args)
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
        let local_entry = local_node_entrypoint(root, "jest");
        let (available, reason, program, args) = if let Some(entry) = local_entry {
            if let Some(node) = find_executable("node") {
                (
                    true,
                    None,
                    Some(node),
                    vec![entry.to_string_lossy().into_owned(), "--ci".to_string()],
                )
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
    let evidence = pytest_evidence(root);
    if !evidence.is_empty() {
        let python = python_interpreter(root);
        out.push(DetectedCandidate {
            framework: "pytest",
            command: "python -m pytest -q --color=no".to_string(),
            evidence,
            available: python.is_some(),
            unavailable_reason: python.is_none().then_some("toolchain-not-found"),
            program: python,
            base_args: ["-m", "pytest", "-q", "--color=no"]
                .map(String::from)
                .to_vec(),
        });
    }

    out
}

/// Vitest 2 and older reject `--includeTaskLocation` and run nothing.
fn vitest_supports_locations(root: &Path) -> bool {
    let manifest = root
        .join("node_modules")
        .join("vitest")
        .join("package.json");
    read_small_text(&manifest)
        .and_then(|text| serde_json::from_str::<Value>(&text).ok())
        .and_then(|value| value["version"].as_str()?.split('.').next()?.parse().ok())
        .is_some_and(|major: u32| major >= 3)
}

fn read_small_text(path: &Path) -> Option<String> {
    let meta = fs::metadata(path).ok()?;
    (meta.is_file() && meta.len() <= CONFIG_READ_LIMIT_BYTES)
        .then(|| fs::read_to_string(path).ok())
        .flatten()
}

fn pytest_evidence(root: &Path) -> Vec<String> {
    let mut evidence: Vec<String> = ["pytest.ini", "conftest.py"]
        .into_iter()
        .filter(|name| root.join(name).is_file())
        .map(str::to_string)
        .collect();
    for (name, marker) in [
        ("pyproject.toml", "[tool.pytest"),
        ("setup.cfg", "[tool:pytest]"),
        ("tox.ini", "[pytest]"),
    ] {
        if read_small_text(&root.join(name)).is_some_and(|text| text.contains(marker)) {
            evidence.push(format!("{name}#{marker}"));
        }
    }
    let requires_pytest = |line: &str| {
        let line = line.trim_start().to_ascii_lowercase();
        line.strip_prefix("pytest").is_some_and(|rest| {
            rest.is_empty() || rest.starts_with(|c: char| c.is_whitespace() || "<=>!~".contains(c))
        })
    };
    for name in ["requirements.txt", "requirements-dev.txt"] {
        if read_small_text(&root.join(name)).is_some_and(|text| text.lines().any(requires_pytest)) {
            evidence.push(format!("{name}#pytest"));
        }
    }
    for folder in ["", "tests/"] {
        let Ok(entries) = fs::read_dir(root.join(folder)) else {
            continue;
        };
        let test_file = entries
            .take(MAX_TEST_FOLDER_ENTRIES)
            .flatten()
            .filter(|entry| entry.file_type().is_ok_and(|kind| kind.is_file()))
            .map(|entry| entry.file_name().to_string_lossy().into_owned())
            .find(|name| {
                name.strip_suffix(".py").is_some_and(|stem| {
                    (stem.starts_with("test_") || stem.ends_with("_test")) && stem.len() > 5
                })
            });
        evidence.extend(test_file.map(|name| format!("{folder}{name}")));
    }
    evidence
}

/// Interpreters of the project's own virtual environments, most conventional first.
pub(crate) fn venv_pythons(root: &Path) -> impl Iterator<Item = PathBuf> {
    let inside_venv = if cfg!(windows) {
        "Scripts/python.exe"
    } else {
        "bin/python"
    };
    [".venv", "venv"]
        .into_iter()
        .map(move |venv| root.join(venv).join(inside_venv))
        .filter(|python| python.is_file())
}

/// The virtual environment first, since that is where pytest is installed.
fn python_interpreter(root: &Path) -> Option<PathBuf> {
    let names = if cfg!(windows) {
        ["python", "py", "python3"].as_slice()
    } else {
        ["python3", "python"].as_slice()
    };
    venv_pythons(root)
        .next()
        .or_else(|| names.iter().find_map(|name| find_executable(name)))
}

/// Invoke JS test runners directly through `node` (avoiding Windows `.cmd` / `cmd.exe`).
fn local_node_entrypoint(root: &Path, name: &str) -> Option<PathBuf> {
    let candidates: &[&[&str]] = match name {
        "vitest" => &[&["node_modules", "vitest", "vitest.mjs"]],
        "jest" => &[
            &["node_modules", "jest", "bin", "jest.js"],
            &["node_modules", "jest-cli", "bin", "jest.js"],
        ],
        _ => &[],
    };
    for parts in candidates {
        let mut full = root.to_path_buf();
        for part in *parts {
            full.push(part);
        }
        if full.is_file() {
            return Some(full);
        }
    }
    None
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

fn is_valid_cargo_ident(s: &str) -> bool {
    let mut chars = s.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    (first.is_ascii_alphabetic() || first == '_')
        && chars.all(|c| c.is_ascii_alphanumeric() || c == '_')
}

fn parse_scope(framework: &str, value: Option<&Value>) -> Option<ParsedScope> {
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
                if framework == "cargo" && !is_valid_cargo_ident(s) {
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

/// The Cargo target that owns a test file, or `None` for a file that is not a target root.
fn cargo_target_args(file: &str) -> Option<Vec<String>> {
    let named = |folder: &str, flag: &str| {
        let name = file.strip_prefix(folder)?.strip_suffix(".rs")?;
        let is_target = !name.is_empty()
            && name
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'));
        is_target.then(|| vec![flag.to_string(), name.to_string()])
    };
    match file {
        "src/lib.rs" => Some(vec!["--lib".to_string()]),
        "src/main.rs" => Some(vec!["--bins".to_string()]),
        _ => named("tests/", "--test").or_else(|| named("src/bin/", "--bin")),
    }
}

fn vitest_name_pattern(path: &[String]) -> String {
    // Vitest joins suite and test names with ` > ` since v3, a space before.
    let names: Vec<String> = path.iter().map(|part| regex::escape(part)).collect();
    format!("^{}$", names.join("(?: | > )"))
}

/// Electron's runner for one file, shared because the Vitest CLI matches files by substring.
fn scoped_vitest_runner() -> Option<&'static str> {
    include_str!("../../../src/main/projectTestVitest.ts")
        .split('`')
        .nth(1)
}

/// Write the runner next to the report and return its arguments, or `None` to use the CLI.
fn scoped_vitest_args(
    report_dir: &Path,
    entry: &str,
    root: &Path,
    scope: &ParsedScope,
) -> Option<Vec<String>> {
    // The runner needs an API that Vitest 2 does not have.
    if !vitest_supports_locations(root) {
        return None;
    }
    let (file, pattern) = match scope {
        ParsedScope::All => return None,
        ParsedScope::File(file) => (file, String::new()),
        ParsedScope::Test { file, path } => (file, vitest_name_pattern(path)),
    };
    let runner = report_dir.join("vitest-scoped.mjs");
    fs::write(&runner, scoped_vitest_runner()?).ok()?;
    let text = |path: PathBuf| path.to_string_lossy().into_owned();
    Some(vec![
        text(runner),
        entry.to_string(),
        text(root.join(file)),
        text(report_dir.join("report.json")),
        pattern,
    ])
}

/// Returns false when the framework cannot run just this scope.
fn append_scope_args(
    framework: &str,
    scope: &ParsedScope,
    workspace: Option<&CargoWorkspace>,
    argv: &mut Vec<String>,
) -> bool {
    let cargo_args = |file: &str| match workspace {
        Some(workspace) => workspace.scope_args(file),
        None => cargo_target_args(file),
    };
    match (framework, scope) {
        (_, ParsedScope::All) => {}
        ("vitest", ParsedScope::File(file)) => argv.push(file.clone()),
        ("vitest", ParsedScope::Test { file, path }) => {
            argv.push(file.clone());
            argv.push("-t".to_string());
            argv.push(vitest_name_pattern(path));
        }
        ("jest", ParsedScope::File(file)) => {
            argv.push("--runTestsByPath".to_string());
            argv.push(file.clone());
        }
        ("jest", ParsedScope::Test { file, path }) => {
            argv.push("--runTestsByPath".to_string());
            argv.push(file.clone());
            argv.push("-t".to_string());
            argv.push(format!("^{}$", regex::escape(&path.join(" "))));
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
            let escaped_parts: Vec<String> = path
                .iter()
                .map(|part| format!("^{}$", regex::escape(part)))
                .collect();
            argv.push(escaped_parts.join("/"));
        }
        ("cargo", ParsedScope::File(file)) => match cargo_args(file) {
            Some(target) => argv.extend(target),
            None => return false,
        },
        ("cargo", ParsedScope::Test { file, path }) => {
            let Some(target) = cargo_args(file) else {
                return false;
            };
            argv.extend(target);
            argv.push("--".to_string());
            argv.push("--exact".to_string());
            argv.push(path.join("::"));
        }
        _ => {}
    }
    true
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
        assert_eq!(result["kind"], "success", "{result}");
        assert_eq!(result["exitCode"], 0);
        assert!(
            result["stdout"]
                .as_str()
                .unwrap()
                .contains("test adds ... ok")
        );
        assert_eq!(result["cases"][0]["file"], "src/lib.rs");
        assert_eq!(result["cases"][0]["path"], json!(["adds"]));
        assert_eq!(result["cases"][0]["status"], "passed");
        assert!(!chunks.lock().expect("chunks").is_empty());

        // Cargo CLI flag injection in scope.path is rejected as invalid-request.
        let injected = svc
            .handle_invoke(
                "project-tests:run",
                &[
                    json!(root_id),
                    json!("cargo"),
                    json!("run-2"),
                    json!({
                        "kind": "test",
                        "file": "src/lib.rs",
                        "path": ["--manifest-path=/etc/Cargo.toml"]
                    }),
                ],
            )
            .unwrap()
            .unwrap();
        assert_eq!(injected["kind"], "invalid-request");

        let _ = fs::remove_dir_all(&user_data);
        let _ = fs::remove_dir_all(&proj);
    }

    #[cfg(unix)]
    #[test]
    fn split_characters_reach_the_output_whole() {
        use std::io::Write;
        let (reader, mut writer) = std::io::pipe().unwrap();
        let chunks = Arc::new(Mutex::new(String::new()));
        let sink = Arc::clone(&chunks);
        let push: PushSender = Arc::new(move |_, payload| {
            sink.lock()
                .unwrap()
                .push_str(payload["chunk"].as_str().unwrap());
        });
        let writing = thread::spawn(move || {
            for part in [&b"pass \xe2\x9c"[..], b"\x93 ok", b"\xe2"] {
                writer.write_all(part).unwrap();
                thread::sleep(Duration::from_millis(60));
            }
        });
        let ordered = Arc::new(Mutex::new(String::new()));
        let text = Mutex::new(String::new());
        stream_pipe(
            Some(reader),
            "stdout",
            "run",
            push,
            Arc::clone(&ordered),
            &text,
            None,
        );
        writing.join().unwrap();
        let expected = "pass \u{2713} ok\u{fffd}";
        assert_eq!(*chunks.lock().unwrap(), expected);
        assert_eq!(*ordered.lock().unwrap(), expected);
        assert_eq!(*text.lock().unwrap(), expected);
    }

    #[test]
    fn the_time_limit_matches_the_electron_runner() {
        let electron = include_str!("../../../src/main/projectTests.ts");
        assert!(electron.contains("const PROJECT_TEST_TIMEOUT_MS = 5 * 60 * 1000;"));
        assert_eq!(DEFAULT_TEST_TIMEOUT_MS, 5 * 60 * 1000);
    }

    #[cfg(unix)]
    #[test]
    fn pytest_is_found_from_project_evidence_and_runs_with_the_project_interpreter() {
        use std::os::unix::fs::PermissionsExt;
        let root = env::temp_dir().join(format!("lingua-pytest-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(root.join("tests")).unwrap();
        let evidence = || {
            detect_candidates(&root)
                .into_iter()
                .find(|c| c.framework == "pytest")
                .map(|c| c.evidence)
                .unwrap_or_default()
        };
        fs::write(root.join("pyproject.toml"), "[project]\nname = 'x'\n").unwrap();
        assert!(
            evidence().is_empty(),
            "a plain manifest is not a test setup"
        );
        fs::write(root.join("pyproject.toml"), "[tool.pytest.ini_options]\n").unwrap();
        fs::write(root.join("requirements-dev.txt"), "black\nPytest>=8\n").unwrap();
        fs::write(root.join("tests/test_a.py"), "").unwrap();
        assert_eq!(
            evidence(),
            [
                "pyproject.toml#[tool.pytest",
                "requirements-dev.txt#pytest",
                "tests/test_a.py"
            ]
        );

        let python = root.join(".venv/bin/python");
        fs::create_dir_all(python.parent().unwrap()).unwrap();
        fs::write(&python, "#!/bin/sh\necho \"$@\"\n").unwrap();
        fs::set_permissions(&python, fs::Permissions::from_mode(0o755)).unwrap();
        let sandbox = Arc::new(FsSandbox::new(&root.join("data")));
        let (root_id, _) = sandbox.mint_root(&root);
        let svc = ProjectTestsService::new(sandbox, Arc::new(|_, _| {}));
        let result = svc
            .run(&[json!(root_id), json!("pytest"), json!("run-py")])
            .unwrap();
        let stdout = result["stdout"].as_str().unwrap_or("");
        assert!(
            stdout.starts_with("-m pytest -q --color=no -o junit_family=xunit1 --junitxml="),
            "{result}"
        );
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn a_project_revoked_during_the_start_runs_no_tests() {
        let base = env::temp_dir().join(format!("lingua-ptests-revoke-{}", std::process::id()));
        fs::create_dir_all(base.join("src")).unwrap();
        fs::write(
            base.join("Cargo.toml"),
            "[package]\nname = \"mini_revoked\"\nversion = \"0.1.0\"\nedition = \"2021\"\n",
        )
        .unwrap();
        fs::write(base.join("src/lib.rs"), "").unwrap();
        let sandbox = Arc::new(FsSandbox::new(&base.join("data")));
        let (root_id, _) = sandbox.mint_root(&base);
        let svc = ProjectTestsService::new(Arc::clone(&sandbox), Arc::new(|_, _| {}));
        let args = [json!(root_id), json!("cargo"), json!("run-1")];
        thread::scope(|scope| {
            // Stops the start between its project check and its registration.
            let held = svc.active_runs.lock().unwrap();
            let start = scope.spawn(|| svc.run(&args));
            thread::sleep(Duration::from_millis(600));
            sandbox.revoke_root(&root_id);
            drop(held);
            let result = start.join().unwrap();
            assert!(result.is_err(), "{result:?}");
        });
        assert!(svc.active_runs.lock().unwrap().is_empty());
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn a_scoped_js_run_names_exactly_one_test() {
        let scope = ParsedScope::Test {
            file: "a.test.ts".to_string(),
            path: vec!["math".to_string(), "adds (2)".to_string()],
        };
        let pattern = |framework: &str| {
            let mut argv = Vec::new();
            append_scope_args(framework, &scope, None, &mut argv);
            argv.pop().unwrap()
        };
        assert_eq!(pattern("vitest"), r"^math(?: | > )adds \(2\)$");
        assert_eq!(pattern("jest"), r"^math adds \(2\)$");
    }

    #[test]
    fn a_cargo_scope_runs_only_the_target_of_its_file() {
        let args = |file: &str, path: Option<&str>| {
            let file = file.to_string();
            let scope = match path {
                Some(name) => ParsedScope::Test {
                    file,
                    path: vec!["tests".to_string(), name.to_string()],
                },
                None => ParsedScope::File(file),
            };
            let mut argv = Vec::new();
            append_scope_args("cargo", &scope, None, &mut argv).then(|| argv.join(" "))
        };
        assert_eq!(args("src/lib.rs", None).as_deref(), Some("--lib"));
        assert_eq!(args("src/main.rs", None).as_deref(), Some("--bins"));
        assert_eq!(args("src/bin/x-y.rs", None).as_deref(), Some("--bin x-y"));
        assert_eq!(
            args("tests/api.rs", Some("works")).as_deref(),
            Some("--test api -- --exact tests::works")
        );
        assert_eq!(args("src/util.rs", None), None);
        assert_eq!(args("tests/api/main.rs", Some("works")), None);
    }

    #[test]
    fn a_scoped_run_is_refused_when_the_workspace_cannot_be_read() {
        let project = env::temp_dir().join(format!("lingua-ptests-noread-{}", generate_uuid_v4()));
        fs::create_dir_all(&project).unwrap();
        fs::write(
            project.join("Cargo.toml"),
            "[workspace]\nmembers = [\"crates/missing\"]\n",
        )
        .unwrap();
        let sandbox = Arc::new(FsSandbox::new(&project.join("data")));
        let (root_id, _) = sandbox.mint_root(&project);
        let svc = ProjectTestsService::new(sandbox, Arc::new(|_, _| {}));
        let run = |scope: Value| {
            let args = [json!(root_id), json!("cargo"), json!("run-1"), scope];
            let result = svc.run(&args).unwrap();
            assert_eq!(result["kind"], "failed", "{result}");
            result["stderr"].as_str().unwrap().to_string()
        };
        let stderr = run(json!({ "kind": "file", "file": "src/lib.rs" }));
        assert!(stderr.starts_with(UNREADABLE_WORKSPACE_MESSAGE), "{stderr}");
        assert!(stderr.contains("missing"), "{stderr}");
        assert_eq!(run(Value::Null), "");
        assert!(svc.active_runs.lock().unwrap().is_empty());
        let _ = fs::remove_dir_all(&project);
    }

    #[cfg(unix)]
    #[test]
    fn stop_works_while_cargo_reads_the_workspace() {
        let project = env::temp_dir().join(format!("lingua-ptests-slow-{}", generate_uuid_v4()));
        let member = project.join("crates").join("slow");
        fs::create_dir_all(&member).unwrap();
        fs::write(
            project.join("Cargo.toml"),
            "[workspace]\nmembers = [\"crates/slow\"]\n",
        )
        .unwrap();
        // Cargo blocks on a pipe that nobody writes to.
        let pipe = Command::new("mkfifo")
            .arg(member.join("Cargo.toml"))
            .status();
        assert!(pipe.unwrap().success());

        let sandbox = Arc::new(FsSandbox::new(&project.join("data")));
        let (root_id, _) = sandbox.mint_root(&project);
        let svc = Arc::new(ProjectTestsService::new(sandbox, Arc::new(|_, _| {})));
        let started = Instant::now();
        let run = {
            let (svc, root_id) = (Arc::clone(&svc), root_id.clone());
            thread::spawn(move || svc.run(&[json!(root_id), json!("cargo"), json!("run-1")]))
        };
        thread::sleep(Duration::from_millis(700));
        let stopped = svc.stop(&[json!(root_id), json!("run-1")]).unwrap();
        assert_eq!(stopped["stopped"], true);
        let result = run.join().unwrap().unwrap();
        assert_eq!(result["kind"], "stopped", "{result}");
        assert!(result.get("orderedOutput").is_none(), "{result}");
        assert!(started.elapsed() < Duration::from_secs(8));
        let _ = fs::remove_dir_all(&project);
    }

    #[test]
    fn cargo_workspace_members_keep_their_own_files_and_runs() {
        let base = env::temp_dir().join(format!("lingua-ptests-members-{}", generate_uuid_v4()));
        let project = base.join("project");
        let package = |name: &str, version: &str, extra: &str| {
            format!(
                "[package]\nname = \"mini-{name}\"\nversion = \"{version}\"\nedition = \"2021\"\n{extra}\n"
            )
        };
        // More metadata than a program's captured output may hold. Cargo passes fields such as
        // `description` to rustc as variables, which Linux limits to 128 KB each.
        let long = format!("[package.metadata]\npad = \"{}\"", "x".repeat(600 * 1024));
        // A dependency that shares its name with the member that uses it.
        let vendored = base.join("vendored");
        fs::create_dir_all(vendored.join("src")).unwrap();
        fs::write(vendored.join("Cargo.toml"), package("b", "2.0.0", "")).unwrap();
        fs::write(vendored.join("src/lib.rs"), "").unwrap();
        let dependency =
            "[dependencies]\nvendored = { package = \"mini-b\", path = \"../../../vendored\" }";
        for (member, value, extra) in [("a", 1, long.as_str()), ("b", 2, dependency)] {
            let dir = project.join("crates").join(member);
            fs::create_dir_all(dir.join("src")).unwrap();
            fs::create_dir_all(dir.join("tests")).unwrap();
            fs::write(dir.join("Cargo.toml"), package(member, "0.1.0", extra)).unwrap();
            let test = format!("#[test]\nfn works() {{\n    assert_eq!({value}, 2);\n}}\n");
            fs::write(dir.join("src/lib.rs"), &test).unwrap();
            fs::write(dir.join("tests/api.rs"), &test).unwrap();
        }
        fs::write(
            project.join("Cargo.toml"),
            "[workspace]\nmembers = [\"crates/a\", \"crates/b\"]\nresolver = \"2\"\n",
        )
        .unwrap();

        let run = |root: &Path, scope: Value| {
            let sandbox = Arc::new(FsSandbox::new(&base.join("data")));
            let (root_id, _) = sandbox.mint_root(root);
            let svc = ProjectTestsService::new(sandbox, Arc::new(|_, _| {}));
            let args = [json!(root_id), json!("cargo"), json!("run-1"), scope];
            let result = svc.run(&args).unwrap();
            let cases: Vec<String> = result["cases"]
                .as_array()
                .unwrap_or_else(|| panic!("{result}"))
                .iter()
                .map(|case| {
                    let text = |key: &str| case[key].as_str().unwrap_or("-").to_string();
                    let (file, status) = (text("file"), text("status"));
                    format!("{file} {status} {}", text("failureFile"))
                })
                .collect();
            let kind = result["kind"].as_str().unwrap().to_string();
            // Cargo echoes the arguments of a failed command, which can be very long.
            let mut detail = result.to_string();
            let cut = detail.floor_char_boundary(4000);
            detail.truncate(cut);
            (kind, cases, detail)
        };
        let failed = |file: &str| format!("{file} failed {file}");
        let passed = |file: &str| format!("{file} passed -");

        let (kind, cases, detail) = run(&project, Value::Null);
        assert_eq!(kind, "failed", "{detail}");
        assert_eq!(
            cases,
            [
                failed("crates/a/src/lib.rs"),
                failed("crates/a/tests/api.rs"),
                passed("crates/b/src/lib.rs"),
                passed("crates/b/tests/api.rs"),
            ],
            "{detail}"
        );
        for file in ["crates/b/src/lib.rs", "crates/b/tests/api.rs"] {
            let test = json!({ "kind": "test", "file": file, "path": ["works"] });
            for scope in [json!({ "kind": "file", "file": file }), test] {
                let (kind, cases, detail) = run(&project, scope);
                let expected = ("success", vec![passed(file)]);
                assert_eq!((kind.as_str(), cases), expected, "{detail}");
            }
        }

        // A member opened on its own: Rust still reports paths from the workspace root.
        let member = project.join("crates").join("a");
        let (_, cases, detail) = run(&member, Value::Null);
        assert_eq!(
            cases,
            [failed("src/lib.rs"), failed("tests/api.rs")],
            "{detail}"
        );
        let (_, cases, detail) = run(&member, json!({ "kind": "file", "file": "tests/api.rs" }));
        assert_eq!(cases, [failed("tests/api.rs")], "{detail}");
        let member = project.join("crates").join("b");
        let (_, cases, detail) = run(&member, json!({ "kind": "file", "file": "src/lib.rs" }));
        assert_eq!(cases, [passed("src/lib.rs")], "{detail}");
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn a_scoped_vitest_run_uses_the_exact_file_runner() {
        let runner = scoped_vitest_runner().unwrap();
        assert!(runner.trim_start().starts_with("import "));
        assert!(runner.contains("spec => key(spec.moduleId) === key(selected)"));
        assert!(!runner.contains("${") && !runner.contains('\\'));

        let dir = TempReportDir::create().unwrap();
        let root = dir.path().join("project");
        let package = root.join("node_modules").join("vitest");
        fs::create_dir_all(&package).unwrap();
        let args = |scope| scoped_vitest_args(dir.path(), "vitest.mjs", &root, &scope);
        let install = |version: &str| {
            let manifest = json!({ "version": version }).to_string();
            fs::write(package.join("package.json"), manifest).unwrap();
        };
        install("2.1.9");
        assert_eq!(args(ParsedScope::File("a.test.ts".to_string())), None);
        install("3.0.0");
        assert_eq!(args(ParsedScope::All), None);
        let file = args(ParsedScope::File("a.test.ts".to_string())).unwrap();
        assert_eq!(fs::read_to_string(&file[0]).unwrap(), runner);
        assert_eq!(file[1], "vitest.mjs");
        assert_eq!(Path::new(&file[2]), root.join("a.test.ts"));
        assert_eq!(Path::new(&file[3]), dir.path().join("report.json"));
        assert_eq!(file[4], "");
    }

    #[test]
    fn compiler_output_does_not_crowd_out_cargo_cases() {
        let cases = Arc::new(CargoCases::default());
        let source = CaseSource::Cargo(Arc::clone(&cases));
        let shown = Arc::new(Mutex::new(String::new()));
        let output = format!(
            "{}     Running unittests src/lib.rs (target/debug/deps/a-1)\ntest adds ... ok\n",
            "warning: unused\n".repeat(MAX_OUTPUT_BYTES / 16)
        );
        stream_pipe(
            Some(output.as_bytes()),
            "stderr",
            "run",
            Arc::new(|_, _| {}),
            Arc::clone(&shown),
            &Mutex::new(String::new()),
            Some(source.clone()),
        );
        assert_eq!(shown.lock().unwrap().len(), MAX_OUTPUT_BYTES);
        let read = || {
            read_project_test_cases("cargo", Path::new("."), None, Some(source.clone())).unwrap()
        };
        assert_eq!(read().cases.len(), 1);
        assert!(!read().truncated);

        let filler = "x".repeat(REPORT_READ_LIMIT_BYTES as usize);
        append_bounded(&cases.transcript, &filler, REPORT_READ_LIMIT_BYTES as usize);
        assert!(read().truncated);
    }

    #[test]
    fn quitting_removes_the_report_of_a_run_in_progress() {
        let base = env::temp_dir().join(format!("lingua-ptests-quit-{}", generate_uuid_v4()));
        let svc = ProjectTestsService::new(Arc::new(FsSandbox::new(&base)), Arc::new(|_, _| {}));
        // The run's own thread still holds this when the app quits.
        let run = Arc::new(ActiveTestRun::new("run", TempReportDir::create()));
        let report_dir = run.report_dir.as_ref().unwrap().path().to_path_buf();
        svc.active_runs
            .lock()
            .unwrap()
            .insert("root".to_string(), Arc::clone(&run));
        assert!(report_dir.is_dir());
        svc.stop_all();
        assert!(!report_dir.exists());
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn vitest_reports_test_lines_from_version_3() {
        let root = env::temp_dir().join(format!("lingua-ptests-vitest-{}", generate_uuid_v4()));
        let package = root.join("node_modules").join("vitest");
        fs::create_dir_all(&package).unwrap();
        let asks_for_lines = |version: &str| {
            let manifest = json!({ "version": version }).to_string();
            fs::write(package.join("package.json"), manifest).unwrap();
            vitest_supports_locations(&root)
        };
        assert!(!asks_for_lines("2.1.9"));
        assert!(asks_for_lines("3.0.0"));
        assert!(asks_for_lines("10.0.0-beta.1"));
        assert!(!asks_for_lines("next"));
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn report_reading_rejects_symlinks_and_preserves_shared_go_collector() {
        let base =
            env::temp_dir().join(format!("lingua-ptests-report-guard-{}", generate_uuid_v4()));
        fs::create_dir_all(&base).unwrap();
        let real = base.join("real.json");
        fs::write(&real, r#"{"testResults":[]}"#).unwrap();

        #[cfg(unix)]
        {
            let link = base.join("link.json");
            std::os::unix::fs::symlink(&real, &link).unwrap();
            assert!(read_report_file(&link).is_none());
        }

        // Preserve Go results even if a streaming thread still holds an Arc clone.
        let mut go = GoTestCollector::new("example.com/app".to_string());
        let _ = go.push(
            "{\"Action\":\"run\",\"Package\":\"example.com/app\",\"Test\":\"TestOne\"}\n\
             {\"Action\":\"pass\",\"Package\":\"example.com/app\",\"Test\":\"TestOne\",\"Elapsed\":0.01}\n",
        );
        let shared = Arc::new(Mutex::new(go));
        let leaked_ref = Arc::clone(&shared);
        let parsed = read_project_test_cases("go", &base, None, Some(CaseSource::Go(shared)))
            .expect("partial Go cases must not be dropped");
        assert_eq!(parsed.cases.len(), 1);
        assert_eq!(parsed.cases[0].path, ["TestOne"]);
        drop(leaked_ref);

        // Missing root canonicalization still preserves an empty valid Vitest/Jest report.
        let missing_root = base.join("deleted-root");
        let empty_jest = read_project_test_cases("jest", &missing_root, Some(&real), None);
        assert!(empty_jest.is_some());

        // TempReportDir creates a private 0o700 directory on Unix and removes it on drop.
        let temp_path = {
            let dir = TempReportDir::create().expect("temp report dir");
            let p = dir.path().to_path_buf();
            assert!(p.is_dir());
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let mode = fs::metadata(&p).unwrap().permissions().mode() & 0o777;
                assert_eq!(mode, 0o700);
            }
            p
        };
        assert!(!temp_path.exists());

        let _ = fs::remove_dir_all(&base);
    }
}
