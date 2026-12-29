use std::collections::HashMap;
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use serde_json::{Map, Value, json};

use crate::fs_ops::PushSender;
use crate::fs_permissions::{FsSandbox, is_path_within_project, normalize_lexical_path};
use crate::runners::find_executable;
use crate::utf8_stream::Utf8Stream;

const MAX_SPECIFIERS: usize = 64;
const MAX_INSTALL_OUTPUT_BYTES: usize = 256 * 1024;
const JS_INSTALL_TIMEOUT: Duration = Duration::from_secs(120);
const NATIVE_INSTALL_TIMEOUT: Duration = Duration::from_secs(120);
const SCRATCHPAD_DIR_NAME: &str = "scratchpad-packages";

struct ActiveInstall {
    cancelled: Arc<AtomicBool>,
    child_pid: Arc<Mutex<Option<u32>>>,
}

impl ActiveInstall {
    fn new() -> Self {
        Self {
            cancelled: Arc::new(AtomicBool::new(false)),
            child_pid: Arc::new(Mutex::new(None)),
        }
    }

    fn stop(&self) {
        self.cancelled.store(true, Ordering::SeqCst);
        if let Some(pid) = *self.child_pid.lock().expect("dep child_pid mutex") {
            kill_pid(pid);
        }
    }
}

pub struct DependenciesService {
    user_data_dir: PathBuf,
    sandbox: Arc<FsSandbox>,
    push: PushSender,
    active_installs: Mutex<HashMap<String, Arc<ActiveInstall>>>,
}

impl DependenciesService {
    pub fn new(user_data_dir: PathBuf, sandbox: Arc<FsSandbox>, push: PushSender) -> Self {
        Self {
            user_data_dir,
            sandbox,
            push,
            active_installs: Mutex::new(HashMap::new()),
        }
    }

    pub fn handle_invoke(&self, channel: &str, args: &[Value]) -> Option<Result<Value, String>> {
        match channel {
            "dependencies:js:resolve" => Some(Ok(self.resolve_js(args))),
            "dependencies:js:install" => Some(Ok(self.install_js(args))),
            "dependencies:js:install:cancel" => Some(Ok(self.cancel_install_js(args))),
            "dependencies:native:install" => Some(Ok(self.install_native(args))),
            "dependencies:scratchpad:list" => Some(Ok(self.scratchpad_list())),
            "dependencies:scratchpad:install" => Some(Ok(self.scratchpad_install(args))),
            "dependencies:scratchpad:remove" => Some(Ok(self.scratchpad_remove(args))),
            "dependencies:scratchpad:clear" => Some(Ok(self.scratchpad_clear())),
            _ => None,
        }
    }

    pub fn stop_all(&self) {
        let mut guard = self
            .active_installs
            .lock()
            .expect("dep active_installs mutex");
        for (_, handle) in guard.drain() {
            handle.stop();
        }
    }

    fn scratchpad_dir(&self) -> PathBuf {
        self.user_data_dir.join(SCRATCHPAD_DIR_NAME)
    }

    // -------------------------------------------------------------- JS resolve

    fn resolve_js(&self, args: &[Value]) -> Value {
        let specifiers = parse_string_list(args.first(), MAX_SPECIFIERS);
        let file_path = args
            .get(1)
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty());

        let mut statuses = Map::new();
        let Some(raw_file) = file_path else {
            for spec in specifiers {
                let status = if is_valid_npm_package_name(&spec) {
                    "detected"
                } else {
                    "invalid"
                };
                statuses.insert(spec, Value::String(status.to_string()));
            }
            return json!({
                "statuses": statuses,
                "cwd": Value::Null,
                "hasPackageJson": Value::Null,
                "installBlockedBy": "unopened-folder",
            });
        };

        let abs_file = normalize_lexical_path(Path::new(raw_file));
        if self.sandbox.is_blocked_lexical_or_real(&abs_file) {
            return blocked_resolve_result(&specifiers, "outside-link");
        }
        if !self.sandbox.path_inside_approved_scope(&abs_file) {
            return blocked_resolve_result(&specifiers, "unopened-folder");
        }
        if !self.sandbox.real_path_inside_approved_scope(&abs_file) {
            return blocked_resolve_result(&specifiers, "outside-link");
        }

        let start_dir = if abs_file.is_dir() {
            abs_file.clone()
        } else {
            abs_file.parent().unwrap_or(&abs_file).to_path_buf()
        };
        let project_dir = self.find_nearest_manifest_dir(&start_dir, "package.json");
        let (cwd_dir, has_package_json) = match project_dir {
            Some(dir) => (dir, true),
            None => (start_dir, false),
        };

        for spec in specifiers {
            if !is_valid_npm_package_name(&spec) {
                statuses.insert(spec, Value::String("invalid".to_string()));
                continue;
            }
            let installed = is_npm_package_installed(&cwd_dir, &spec);
            statuses.insert(
                spec,
                Value::String(if installed { "installed" } else { "detected" }.to_string()),
            );
        }

        json!({
            "statuses": statuses,
            "cwd": cwd_dir.to_string_lossy(),
            "hasPackageJson": has_package_json,
            "installBlockedBy": Value::Null,
        })
    }

    fn find_nearest_manifest_dir(&self, start_dir: &Path, manifest_name: &str) -> Option<PathBuf> {
        let mut cursor = Some(normalize_lexical_path(start_dir));
        while let Some(dir) = cursor {
            if !self.sandbox.path_inside_approved_scope(&dir)
                || !self.sandbox.real_path_inside_approved_scope(&dir)
            {
                break;
            }
            if dir.join(manifest_name).is_file() {
                return Some(dir);
            }
            cursor = dir.parent().map(Path::to_path_buf);
        }
        None
    }

    // -------------------------------------------------------------- JS install

    fn cancel_install_js(&self, args: &[Value]) -> Value {
        let Some(run_id) = args
            .first()
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
        else {
            return json!({ "cancelled": false });
        };
        let removed = self
            .active_installs
            .lock()
            .expect("dep active_installs mutex")
            .remove(run_id);
        if let Some(handle) = removed {
            handle.stop();
            json!({ "cancelled": true })
        } else {
            json!({ "cancelled": false })
        }
    }

    fn install_js(&self, args: &[Value]) -> Value {
        let run_id = args.first().and_then(Value::as_str).unwrap_or("");
        let specifiers = parse_string_list(args.get(1), MAX_SPECIFIERS);
        let file_path = args.get(2).and_then(Value::as_str).unwrap_or("");

        if run_id.is_empty() || specifiers.is_empty() {
            return failed_js_install(&specifiers, "invalid-specifier", None, None);
        }

        let mut valid_specs = Vec::new();
        let mut statuses = Map::new();
        for spec in &specifiers {
            if is_valid_scratchpad_spec(spec) {
                valid_specs.push(spec.clone());
            } else {
                statuses.insert(spec.clone(), Value::String("skipped-preflight".to_string()));
            }
        }
        if valid_specs.is_empty() {
            return json!({
                "statuses": statuses,
                "outcome": "failed",
                "failureReason": "invalid-specifier",
                "cwd": Value::Null,
                "exitCode": -1,
            });
        }

        let abs_file = normalize_lexical_path(Path::new(file_path));
        if file_path.is_empty() || self.sandbox.is_blocked_lexical_or_real(&abs_file) {
            return failed_js_install(&specifiers, "no-package-json", None, Some("outside-link"));
        }
        if !self.sandbox.path_inside_approved_scope(&abs_file) {
            return failed_js_install(
                &specifiers,
                "no-package-json",
                None,
                Some("unopened-folder"),
            );
        }
        if !self.sandbox.real_path_inside_approved_scope(&abs_file) {
            return failed_js_install(&specifiers, "no-package-json", None, Some("outside-link"));
        }

        let start_dir = if abs_file.is_dir() {
            abs_file.clone()
        } else {
            abs_file.parent().unwrap_or(&abs_file).to_path_buf()
        };
        let Some(project_dir) = self.find_nearest_manifest_dir(&start_dir, "package.json") else {
            return failed_js_install(
                &specifiers,
                "no-package-json",
                Some(start_dir.to_string_lossy().as_ref()),
                None,
            );
        };

        let Some(npm_bin) = find_executable("npm") else {
            return failed_js_install(
                &specifiers,
                "binary-missing",
                Some(project_dir.to_string_lossy().as_ref()),
                None,
            );
        };

        let handle = Arc::new(ActiveInstall::new());
        {
            let mut guard = self
                .active_installs
                .lock()
                .expect("dep active_installs mutex");
            if let Some(prev) = guard.insert(run_id.to_string(), Arc::clone(&handle)) {
                prev.stop();
            }
        }

        let mut argv = vec![
            "install".to_string(),
            "--no-audit".to_string(),
            "--no-fund".to_string(),
            "--".to_string(),
        ];
        argv.extend(valid_specs.iter().cloned());

        let outcome = run_streaming_install(
            &npm_bin,
            &argv,
            &project_dir,
            run_id,
            JS_INSTALL_TIMEOUT,
            &handle,
            Arc::clone(&self.push),
        );

        {
            let mut guard = self
                .active_installs
                .lock()
                .expect("dep active_installs mutex");
            if let Some(curr) = guard.get(run_id)
                && Arc::ptr_eq(curr, &handle)
            {
                guard.remove(run_id);
            }
        }

        let (result_outcome, failure_reason, entry_status) = if outcome.cancelled {
            ("cancelled", Some("cancelled"), "cancelled")
        } else if outcome.timed_out {
            ("timed-out", Some("timeout"), "failed")
        } else if outcome.exit_code == 0 {
            if valid_specs.len() == specifiers.len() {
                ("success", None, "installed")
            } else {
                ("partial", Some("invalid-specifier"), "installed")
            }
        } else {
            ("failed", Some("exit-nonzero"), "failed")
        };

        for spec in &valid_specs {
            statuses.insert(spec.clone(), Value::String(entry_status.to_string()));
        }

        json!({
            "statuses": statuses,
            "outcome": result_outcome,
            "failureReason": failure_reason,
            "cwd": project_dir.to_string_lossy(),
            "exitCode": outcome.exit_code,
        })
    }

    // ---------------------------------------------------------- Native install

    fn install_native(&self, args: &[Value]) -> Value {
        let language = args.first().and_then(Value::as_str).unwrap_or("");
        let specifiers = parse_string_list(args.get(1), MAX_SPECIFIERS);
        let file_path = args.get(2).and_then(Value::as_str).unwrap_or("");

        let (manifest_name, binary_name, sub_args): (&str, &str, &[&str]) = match language {
            "go" => ("go.mod", "go", &["get", "--"]),
            "rust" => ("Cargo.toml", "cargo", &["add", "--"]),
            "ruby" => ("Gemfile", "bundle", &["add", "--"]),
            _ => {
                return json!({
                    "status": "invalid-specifiers",
                    "stdout": "",
                    "stderr": "",
                    "exitCode": -1,
                    "error": format!("Unsupported native package language: {language}"),
                });
            }
        };

        if specifiers.is_empty()
            || !specifiers
                .iter()
                .all(|s| is_valid_native_specifier(language, s))
        {
            return json!({
                "status": "invalid-specifiers",
                "stdout": "",
                "stderr": "",
                "exitCode": -1,
                "error": "One or more dependency specifiers are invalid.",
            });
        }

        let abs_file = normalize_lexical_path(Path::new(file_path));
        if file_path.is_empty() || self.sandbox.is_blocked_lexical_or_real(&abs_file) {
            return json!({
                "status": "error",
                "stdout": "",
                "stderr": "",
                "exitCode": -1,
                "installBlockedBy": "outside-link",
            });
        }
        if !self.sandbox.path_inside_approved_scope(&abs_file) {
            return json!({
                "status": "error",
                "stdout": "",
                "stderr": "",
                "exitCode": -1,
                "installBlockedBy": "unopened-folder",
            });
        }
        if !self.sandbox.real_path_inside_approved_scope(&abs_file) {
            return json!({
                "status": "error",
                "stdout": "",
                "stderr": "",
                "exitCode": -1,
                "installBlockedBy": "outside-link",
            });
        }

        let start_dir = if abs_file.is_dir() {
            abs_file.clone()
        } else {
            abs_file.parent().unwrap_or(&abs_file).to_path_buf()
        };
        let Some(project_dir) = self.find_nearest_manifest_dir(&start_dir, manifest_name) else {
            return json!({
                "status": "missing-manifest",
                "stdout": "",
                "stderr": "",
                "exitCode": -1,
                "error": format!("No {manifest_name} found inside the approved project."),
            });
        };

        let Some(bin) = find_executable(binary_name) else {
            return json!({
                "status": "missing-binary",
                "stdout": "",
                "stderr": "",
                "exitCode": -1,
                "error": format!("{binary_name} binary not found on PATH."),
            });
        };

        let mut argv: Vec<String> = sub_args.iter().map(|s| (*s).to_string()).collect();
        argv.extend(specifiers);

        let handle = Arc::new(ActiveInstall::new());
        let noop_push: PushSender = Arc::new(|_, _| {});
        let out = run_streaming_install(
            &bin,
            &argv,
            &project_dir,
            "",
            NATIVE_INSTALL_TIMEOUT,
            &handle,
            noop_push,
        );

        let status = if out.timed_out {
            "timeout"
        } else if out.exit_code == 0 {
            "success"
        } else {
            "error"
        };
        json!({
            "status": status,
            "stdout": out.stdout,
            "stderr": out.stderr,
            "exitCode": out.exit_code,
        })
    }

    // ------------------------------------------------------ Scratchpad packages

    fn scratchpad_list(&self) -> Value {
        let dir = self.scratchpad_dir();
        let packages = read_scratchpad_packages(&dir);
        json!({
            "cacheDir": dir.to_string_lossy(),
            "packages": packages,
        })
    }

    fn scratchpad_install(&self, args: &[Value]) -> Value {
        let specs = parse_string_list(args.first(), MAX_SPECIFIERS);
        let dir = self.scratchpad_dir();
        if specs.is_empty() || !specs.iter().all(|s| is_valid_scratchpad_spec(s)) {
            return json!({
                "ok": false,
                "packages": read_scratchpad_packages(&dir),
                "reason": "invalid-spec",
            });
        }
        let Some(npm_bin) = find_executable("npm") else {
            return json!({
                "ok": false,
                "packages": read_scratchpad_packages(&dir),
                "reason": "npm-not-found",
            });
        };
        if ensure_scratchpad_manifest(&dir).is_err() {
            return json!({
                "ok": false,
                "packages": read_scratchpad_packages(&dir),
                "reason": "unavailable",
            });
        }

        let mut argv = vec![
            "install".to_string(),
            "--no-audit".to_string(),
            "--no-fund".to_string(),
            "--".to_string(),
        ];
        argv.extend(specs.iter().cloned());

        let handle = Arc::new(ActiveInstall::new());
        let noop_push: PushSender = Arc::new(|_, _| {});
        let out = run_streaming_install(
            &npm_bin,
            &argv,
            &dir,
            "",
            JS_INSTALL_TIMEOUT,
            &handle,
            noop_push,
        );
        let packages = read_scratchpad_packages(&dir);
        if out.timed_out {
            return json!({ "ok": false, "packages": packages, "reason": "timeout" });
        }
        if out.exit_code != 0 {
            return json!({
                "ok": false,
                "packages": packages,
                "reason": "npm-failed",
                "detail": if out.stderr.trim().is_empty() { out.stdout } else { out.stderr },
            });
        }
        json!({
            "ok": true,
            "packages": packages,
            "installed": specs,
        })
    }

    fn scratchpad_remove(&self, args: &[Value]) -> Value {
        let name = args.first().and_then(Value::as_str).unwrap_or("").trim();
        let dir = self.scratchpad_dir();
        if !is_valid_npm_package_name(name) {
            return json!({
                "ok": false,
                "packages": read_scratchpad_packages(&dir),
                "reason": "invalid-spec",
            });
        }
        let Some(npm_bin) = find_executable("npm") else {
            return json!({
                "ok": false,
                "packages": read_scratchpad_packages(&dir),
                "reason": "npm-not-found",
            });
        };
        if !dir.join("package.json").is_file() {
            return json!({
                "ok": true,
                "packages": Vec::<Value>::new(),
                "removed": name,
            });
        }
        let argv = vec![
            "uninstall".to_string(),
            "--no-audit".to_string(),
            "--no-fund".to_string(),
            "--".to_string(),
            name.to_string(),
        ];
        let handle = Arc::new(ActiveInstall::new());
        let noop_push: PushSender = Arc::new(|_, _| {});
        let out = run_streaming_install(
            &npm_bin,
            &argv,
            &dir,
            "",
            JS_INSTALL_TIMEOUT,
            &handle,
            noop_push,
        );
        let packages = read_scratchpad_packages(&dir);
        if out.timed_out {
            return json!({ "ok": false, "packages": packages, "reason": "timeout" });
        }
        if out.exit_code != 0 {
            return json!({
                "ok": false,
                "packages": packages,
                "reason": "npm-failed",
                "detail": if out.stderr.trim().is_empty() { out.stdout } else { out.stderr },
            });
        }
        json!({
            "ok": true,
            "packages": packages,
            "removed": name,
        })
    }

    fn scratchpad_clear(&self) -> Value {
        let dir = self.scratchpad_dir();
        if dir.exists() {
            let _ = fs::remove_dir_all(&dir);
        }
        json!({
            "ok": true,
            "packages": Vec::<Value>::new(),
        })
    }
}

fn blocked_resolve_result(specifiers: &[String], block: &str) -> Value {
    let mut statuses = Map::new();
    for spec in specifiers {
        let status = if is_valid_npm_package_name(spec) {
            "detected"
        } else {
            "invalid"
        };
        statuses.insert(spec.clone(), Value::String(status.to_string()));
    }
    json!({
        "statuses": statuses,
        "cwd": Value::Null,
        "hasPackageJson": Value::Null,
        "installBlockedBy": block,
    })
}

fn failed_js_install(
    specifiers: &[String],
    reason: &str,
    cwd: Option<&str>,
    blocked_by: Option<&str>,
) -> Value {
    let mut statuses = Map::new();
    for spec in specifiers {
        statuses.insert(spec.clone(), Value::String("skipped-preflight".to_string()));
    }
    let mut out = json!({
        "statuses": statuses,
        "outcome": "failed",
        "failureReason": reason,
        "cwd": cwd.map(|s| Value::String(s.to_string())).unwrap_or(Value::Null),
        "exitCode": -1,
    });
    if let Some(block) = blocked_by {
        out["installBlockedBy"] = Value::String(block.to_string());
    }
    out
}

fn ensure_scratchpad_manifest(dir: &Path) -> Result<(), std::io::Error> {
    fs::create_dir_all(dir)?;
    let pkg = dir.join("package.json");
    if !pkg.is_file() {
        fs::write(
            pkg,
            "{\n  \"name\": \"lingua-scratchpad\",\n  \"private\": true,\n  \"dependencies\": {}\n}\n",
        )?;
    }
    Ok(())
}

fn read_scratchpad_packages(dir: &Path) -> Vec<Value> {
    let pkg_path = dir.join("package.json");
    let Ok(raw) = fs::read_to_string(pkg_path) else {
        return Vec::new();
    };
    let Ok(parsed) = serde_json::from_str::<Value>(&raw) else {
        return Vec::new();
    };
    let Some(deps) = parsed.get("dependencies").and_then(Value::as_object) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for (name, ver) in deps {
        if let Some(version) = ver.as_str() {
            out.push(json!({ "name": name, "version": version }));
        }
    }
    out
}

fn is_npm_package_installed(project_dir: &Path, name: &str) -> bool {
    let nm_root = project_dir.join("node_modules");
    let candidate = if let Some((scope, pkg)) = name.split_once('/') {
        nm_root.join(scope).join(pkg).join("package.json")
    } else {
        nm_root.join(name).join("package.json")
    };
    is_path_within_project(&candidate, &nm_root) && candidate.is_file()
}

fn parse_string_list(val: Option<&Value>, max: usize) -> Vec<String> {
    val.and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .take(max)
                .collect()
        })
        .unwrap_or_default()
}

pub fn is_valid_npm_package_name(raw: &str) -> bool {
    let s = raw.trim();
    if s.is_empty() || s.len() > 214 || s.starts_with('-') || s.contains("..") || s.contains('\\') {
        return false;
    }
    let check_part = |part: &str| -> bool {
        let mut chars = part.chars();
        let Some(first) = chars.next() else {
            return false;
        };
        first.is_ascii_alphanumeric()
            && chars.all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '-'))
    };
    if let Some(rest) = s.strip_prefix('@') {
        let Some((scope, name)) = rest.split_once('/') else {
            return false;
        };
        !name.contains('/') && check_part(scope) && check_part(name)
    } else {
        !s.contains('/') && check_part(s)
    }
}

pub fn is_valid_scratchpad_spec(raw: &str) -> bool {
    let spec = raw.trim();
    if spec.is_empty()
        || spec.len() > 214
        || spec.starts_with('-')
        || spec.contains("..")
        || spec.contains('\\')
        || spec.contains(':')
    {
        return false;
    }
    let (name, version) = if spec.starts_with('@') {
        let Some(slash) = spec.find('/') else {
            return false;
        };
        match spec[slash + 1..].find('@') {
            Some(offset) => {
                let idx = slash + 1 + offset;
                (&spec[..idx], Some(&spec[idx + 1..]))
            }
            None => (spec, None),
        }
    } else {
        match spec.find('@') {
            Some(idx) => (&spec[..idx], Some(&spec[idx + 1..])),
            None => (spec, None),
        }
    };
    if !is_valid_npm_package_name(name) {
        return false;
    }
    if let Some(ver) = version {
        if ver.is_empty() || ver.len() > 64 {
            return false;
        }
        let body = ver
            .strip_prefix('^')
            .or_else(|| ver.strip_prefix('~'))
            .unwrap_or(ver);
        let mut chars = body.chars();
        let Some(first) = chars.next() else {
            return false;
        };
        if !first.is_ascii_alphanumeric()
            || !chars.all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '^' | '~' | '-'))
        {
            return false;
        }
    }
    true
}

fn is_valid_native_specifier(language: &str, raw: &str) -> bool {
    let s = raw.trim();
    if s.is_empty()
        || s.len() > 200
        || s.starts_with('-')
        || s.contains("..")
        || s.contains('\\')
        || s.contains('\0')
        || s.chars().any(char::is_whitespace)
    {
        return false;
    }
    match language {
        "go" => {
            s.contains('.')
                && s.bytes().all(|b| {
                    b.is_ascii_alphanumeric() || matches!(b, b'/' | b'.' | b'-' | b'_' | b'@')
                })
        }
        "rust" | "ruby" => s
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'@' | b'.')),
        _ => false,
    }
}

struct InstallOutput {
    stdout: String,
    stderr: String,
    exit_code: i32,
    timed_out: bool,
    cancelled: bool,
}

fn run_streaming_install(
    bin: &Path,
    argv: &[String],
    cwd: &Path,
    run_id: &str,
    timeout: Duration,
    handle: &Arc<ActiveInstall>,
    push: PushSender,
) -> InstallOutput {
    let mut cmd = Command::new(bin);
    cmd.args(argv)
        .current_dir(cwd)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(err) => {
            return InstallOutput {
                stdout: String::new(),
                stderr: err.to_string(),
                exit_code: -1,
                timed_out: false,
                cancelled: false,
            };
        }
    };
    *handle.child_pid.lock().expect("dep child_pid mutex") = Some(child.id());

    let stdout_pipe = child.stdout.take();
    let stderr_pipe = child.stderr.take();
    let out_push = Arc::clone(&push);
    let out_id = run_id.to_string();
    let out_thread =
        thread::spawn(move || read_and_stream(stdout_pipe, "stdout", &out_id, out_push));
    let err_push = push;
    let err_id = run_id.to_string();
    let err_thread =
        thread::spawn(move || read_and_stream(stderr_pipe, "stderr", &err_id, err_push));

    let deadline = Instant::now() + timeout;
    let mut timed_out = false;
    let mut cancelled = false;
    let exit_code = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status.code().unwrap_or(-1),
            Ok(None) => {
                if handle.cancelled.load(Ordering::SeqCst) {
                    cancelled = true;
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

    *handle.child_pid.lock().expect("dep child_pid mutex") = None;
    let stdout = out_thread.join().unwrap_or_default();
    let stderr = err_thread.join().unwrap_or_default();
    InstallOutput {
        stdout,
        stderr,
        exit_code,
        timed_out,
        cancelled,
    }
}

fn read_and_stream<R: Read>(
    pipe: Option<R>,
    stream: &'static str,
    run_id: &str,
    push: PushSender,
) -> String {
    let Some(mut reader) = pipe else {
        return String::new();
    };
    let mut decoder = Utf8Stream::default();
    let mut collected = String::new();
    let mut buf = [0u8; 4096];
    loop {
        match reader.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => {
                let text = decoder.push(&buf[..n]);
                if !text.is_empty() {
                    if !run_id.is_empty() {
                        push(
                            "dependencies:js:install:log",
                            json!({ "runId": run_id, "stream": stream, "chunk": text }),
                        );
                    }
                    if collected.len() < MAX_INSTALL_OUTPUT_BYTES {
                        let take = text.len().min(MAX_INSTALL_OUTPUT_BYTES - collected.len());
                        let mut end = take;
                        while end > 0 && !text.is_char_boundary(end) {
                            end -= 1;
                        }
                        collected.push_str(&text[..end]);
                    }
                }
            }
            Err(_) => break,
        }
    }
    let tail = decoder.finish();
    if !tail.is_empty() {
        if !run_id.is_empty() {
            push(
                "dependencies:js:install:log",
                json!({ "runId": run_id, "stream": stream, "chunk": tail }),
            );
        }
        if collected.len() < MAX_INSTALL_OUTPUT_BYTES {
            collected.push_str(&tail);
        }
    }
    collected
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
    fn resolves_js_dependencies_within_approved_scope_and_validates_specs() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock")
            .as_nanos();
        let user_data = env::temp_dir().join(format!("lingua-deps-data-{nanos}"));
        let proj = env::temp_dir().join(format!("lingua-deps-proj-{nanos}"));
        fs::create_dir_all(proj.join("src")).expect("src");
        fs::create_dir_all(proj.join("node_modules/lodash")).expect("lodash");
        fs::write(proj.join("package.json"), r#"{"name":"demo"}"#).expect("pkg");
        fs::write(
            proj.join("node_modules/lodash/package.json"),
            r#"{"name":"lodash"}"#,
        )
        .expect("lodash pkg");
        let file = proj.join("src/app.ts");
        fs::write(&file, "").expect("app.ts");

        let sandbox = Arc::new(FsSandbox::new(&user_data));
        let push: PushSender = Arc::new(|_, _| {});
        let svc = DependenciesService::new(user_data.clone(), Arc::clone(&sandbox), push);

        // Unapproved folder reports unopened-folder.
        let unapproved = svc
            .handle_invoke(
                "dependencies:js:resolve",
                &[json!(["lodash", "zod"]), json!(file.to_string_lossy())],
            )
            .unwrap()
            .unwrap();
        assert_eq!(unapproved["installBlockedBy"], "unopened-folder");

        // Approved root resolves installed vs detected vs invalid.
        sandbox.remember_approved_root(&proj);
        let resolved = svc
            .handle_invoke(
                "dependencies:js:resolve",
                &[
                    json!(["lodash", "zod", "--evil-flag"]),
                    json!(file.to_string_lossy()),
                ],
            )
            .unwrap()
            .unwrap();
        assert_eq!(resolved["hasPackageJson"], true);
        assert_eq!(resolved["installBlockedBy"], Value::Null);
        assert_eq!(resolved["statuses"]["lodash"], "installed");
        assert_eq!(resolved["statuses"]["zod"], "detected");
        assert_eq!(resolved["statuses"]["--evil-flag"], "invalid");

        // Scratchpad validation rejects protocols/flags; list & clear succeed.
        let bad = svc
            .handle_invoke(
                "dependencies:scratchpad:install",
                &[json!(["file:../secret"])],
            )
            .unwrap()
            .unwrap();
        assert_eq!(bad["ok"], false);
        assert_eq!(bad["reason"], "invalid-spec");

        let listed = svc
            .handle_invoke("dependencies:scratchpad:list", &[])
            .unwrap()
            .unwrap();
        assert_eq!(listed["packages"], json!([]));

        let cleared = svc
            .handle_invoke("dependencies:scratchpad:clear", &[])
            .unwrap()
            .unwrap();
        assert_eq!(cleared["ok"], true);

        // Native install rejects missing manifest cleanly.
        let native_missing = svc
            .handle_invoke(
                "dependencies:native:install",
                &[
                    json!("rust"),
                    json!(["serde"]),
                    json!(file.to_string_lossy()),
                ],
            )
            .unwrap()
            .unwrap();
        assert_eq!(native_missing["status"], "missing-manifest");

        let _ = fs::remove_dir_all(&user_data);
        let _ = fs::remove_dir_all(&proj);
    }
}
