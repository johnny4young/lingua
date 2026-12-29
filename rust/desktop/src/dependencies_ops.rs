use std::collections::{HashMap, HashSet};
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
use crate::fs_permissions::{
    FsSandbox, is_path_within_project, normalize_lexical_path, without_macos_temp_firmlink,
};
use crate::ipc::generate_uuid_v4;
use crate::runners::{build_runner_env, find_executable, kill_process_group, kill_process_tree};
use crate::utf8_stream::Utf8Stream;

const MAX_SPECIFIERS: usize = 64;
const MAX_INSTALL_OUTPUT_BYTES: usize = 256 * 1024;
const JS_INSTALL_TIMEOUT: Duration = Duration::from_secs(120);
const NATIVE_INSTALL_TIMEOUT: Duration = Duration::from_secs(120);
const KILL_DRAIN_GRACE: Duration = Duration::from_millis(200);
const SCRATCHPAD_DIR_NAME: &str = "scratchpad-packages";

const NPM_INSTALL_FILES: &[&str] = &[
    "package.json",
    "package-lock.json",
    "npm-shrinkwrap.json",
    "yarn.lock",
    "node_modules",
    "node_modules/.package-lock.json",
];
const GO_INSTALL_FILES: &[&str] = &["go.mod", "go.sum"];
const RUST_INSTALL_FILES: &[&str] = &["Cargo.toml", "Cargo.lock"];
const RUBY_INSTALL_FILES: &[&str] = &["Gemfile", "Gemfile.lock"];

#[derive(Copy, Clone, Eq, PartialEq)]
enum InstallTool {
    Npm,
    Go,
    Rust,
    Ruby,
}

impl InstallTool {
    fn install_files(self) -> &'static [&'static str] {
        match self {
            Self::Npm => NPM_INSTALL_FILES,
            Self::Go => GO_INSTALL_FILES,
            Self::Rust => RUST_INSTALL_FILES,
            Self::Ruby => RUBY_INSTALL_FILES,
        }
    }
}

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
        if let Some(pid) = self.child_pid.lock().expect("dep child_pid mutex").take() {
            kill_process_tree(pid);
        }
    }
}

pub struct DependenciesService {
    user_data_dir: PathBuf,
    sandbox: Arc<FsSandbox>,
    push: PushSender,
    active_installs: Mutex<HashMap<String, Arc<ActiveInstall>>>,
    scratchpad_lock: Mutex<()>,
}

impl DependenciesService {
    pub fn new(user_data_dir: PathBuf, sandbox: Arc<FsSandbox>, push: PushSender) -> Self {
        Self {
            user_data_dir,
            sandbox,
            push,
            active_installs: Mutex::new(HashMap::new()),
            scratchpad_lock: Mutex::new(()),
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

    fn register_install(&self, key: String, handle: Arc<ActiveInstall>) {
        let mut guard = self
            .active_installs
            .lock()
            .expect("dep active_installs mutex");
        if let Some(prev) = guard.insert(key, handle) {
            prev.stop();
        }
    }

    fn unregister_install(&self, key: &str, handle: &Arc<ActiveInstall>) {
        let mut guard = self
            .active_installs
            .lock()
            .expect("dep active_installs mutex");
        if let Some(curr) = guard.get(key)
            && Arc::ptr_eq(curr, handle)
        {
            guard.remove(key);
        }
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

        let install_blocked_by = if has_package_json {
            self.find_install_block(InstallTool::Npm, &cwd_dir)
        } else {
            None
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
            "installBlockedBy": install_blocked_by,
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
            let manifest = dir.join(manifest_name);
            if manifest.is_file() {
                return Some(dir);
            }
            cursor = dir.parent().map(Path::to_path_buf);
        }
        None
    }

    fn is_entry_contained(&self, entry_path: &Path) -> bool {
        match fs::symlink_metadata(entry_path) {
            Ok(_) => {}
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => return true,
            Err(_) => return false,
        }
        if self.sandbox.is_blocked_lexical_or_real(entry_path) {
            return false;
        }
        let Some(real_entry) = real_path_or_ancestor(entry_path) else {
            return false;
        };
        let Some(parent) = entry_path.parent() else {
            return false;
        };
        let Some(real_dir) = real_path_or_ancestor(parent) else {
            return false;
        };
        if self.sandbox.is_blocked_lexical_or_real(&real_entry) {
            return false;
        }
        is_path_within_project(&real_entry, &real_dir)
            || (self.sandbox.path_inside_approved_scope(&real_entry)
                && self.sandbox.real_path_inside_approved_scope(&real_entry))
    }

    fn find_install_root(&self, tool: InstallTool, cwd: &Path) -> Option<PathBuf> {
        let real_cwd = real_path_or_ancestor(cwd)?;
        let workspace_root = match tool {
            InstallTool::Npm => find_npm_workspace_root(&real_cwd),
            InstallTool::Rust => find_cargo_workspace_root(&real_cwd),
            InstallTool::Go | InstallTool::Ruby => None,
        };
        match workspace_root {
            Some(found) => real_path_or_ancestor(&found),
            None => Some(real_cwd),
        }
    }

    fn find_install_block(&self, tool: InstallTool, cwd: &Path) -> Option<&'static str> {
        let real_cwd = real_path_or_ancestor(cwd)?;
        let Some(root) = self.find_install_root(tool, cwd) else {
            return Some("outside-link");
        };
        if root != real_cwd
            && (!self.sandbox.path_inside_approved_scope(&root)
                || !self.sandbox.real_path_inside_approved_scope(&root)
                || self.sandbox.is_blocked_lexical_or_real(&root))
        {
            return Some("unopened-folder");
        }
        let mut dirs = vec![cwd.to_path_buf()];
        if root != real_cwd {
            dirs.push(root);
        }
        for dir in dirs {
            for file in tool.install_files() {
                if !self.is_entry_contained(&dir.join(file)) {
                    return Some("outside-link");
                }
            }
        }
        None
    }

    fn has_outside_link(&self, folder: &Path, seen: &mut HashSet<PathBuf>) -> bool {
        let Ok(entries) = fs::read_dir(folder) else {
            return false;
        };
        for entry in entries.flatten() {
            let name = entry.file_name();
            if name == ".git" {
                continue;
            }
            let entry_path = entry.path();
            if name == "node_modules" {
                if !self.is_entry_contained(&entry_path) {
                    return true;
                }
                continue;
            }
            let Ok(meta) = fs::symlink_metadata(&entry_path) else {
                continue;
            };
            if meta.file_type().is_symlink() {
                if !entry_path.is_dir() {
                    continue;
                }
                if !self.is_entry_contained(&entry_path) {
                    return true;
                }
                let target = real_path_or_ancestor(&entry_path).unwrap_or(entry_path.clone());
                if !seen.insert(target) {
                    continue;
                }
            } else if !meta.is_dir() {
                continue;
            }
            if self.has_outside_link(&entry_path, seen) {
                return true;
            }
        }
        false
    }

    fn has_outside_npm_member(&self, cwd: &Path) -> bool {
        let Some(root) = self.find_install_root(InstallTool::Npm, cwd) else {
            return true;
        };
        let mut seen = HashSet::new();
        for folder in list_npm_workspace_folders(&root) {
            if !self.is_entry_contained(&folder) || self.has_outside_link(&folder, &mut seen) {
                return true;
            }
        }
        false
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
                statuses.insert(spec.clone(), Value::String("failed".to_string()));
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

        if file_path.is_empty() {
            return failed_js_install(&specifiers, "no-package-json", None, None);
        }

        let abs_file = normalize_lexical_path(Path::new(file_path));
        if self.sandbox.is_blocked_lexical_or_real(&abs_file) {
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

        if let Some(block) = self.find_install_block(InstallTool::Npm, &project_dir) {
            return failed_js_install(
                &specifiers,
                "no-package-json",
                Some(project_dir.to_string_lossy().as_ref()),
                Some(block),
            );
        }
        if self.has_outside_npm_member(&project_dir) {
            return failed_js_install(
                &specifiers,
                "no-package-json",
                Some(project_dir.to_string_lossy().as_ref()),
                Some("outside-link"),
            );
        }

        let Some(npm_bin) = find_executable("npm") else {
            return failed_js_install(
                &specifiers,
                "binary-missing",
                Some(project_dir.to_string_lossy().as_ref()),
                None,
            );
        };

        let handle = Arc::new(ActiveInstall::new());
        self.register_install(run_id.to_string(), Arc::clone(&handle));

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

        self.unregister_install(run_id, &handle);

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

        let (tool, manifest_name, binary_name, sub_args): (InstallTool, &str, &str, &[&str]) =
            match language {
                "go" => (InstallTool::Go, "go.mod", "go", &["get", "--"]),
                "rust" => (InstallTool::Rust, "Cargo.toml", "cargo", &["add", "--"]),
                "ruby" => (InstallTool::Ruby, "Gemfile", "bundle", &["add", "--"]),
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

        if let Some(block) = self.find_install_block(tool, &project_dir) {
            return json!({
                "status": "error",
                "stdout": "",
                "stderr": "",
                "exitCode": -1,
                "installBlockedBy": block,
            });
        }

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
        let track_key = format!("native-{}", generate_uuid_v4());
        self.register_install(track_key.clone(), Arc::clone(&handle));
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
        self.unregister_install(&track_key, &handle);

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
        let _cache_guard = self.scratchpad_lock.lock().expect("scratchpad mutex");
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

        // --ignore-scripts blocks postinstall execution for ad-hoc scratchpad packages.
        let mut argv = vec![
            "install".to_string(),
            "--no-audit".to_string(),
            "--no-fund".to_string(),
            "--ignore-scripts".to_string(),
            "--save".to_string(),
            "--".to_string(),
        ];
        argv.extend(specs.iter().cloned());

        let handle = Arc::new(ActiveInstall::new());
        let track_key = format!("scratchpad-install-{}", generate_uuid_v4());
        self.register_install(track_key.clone(), Arc::clone(&handle));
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
        self.unregister_install(&track_key, &handle);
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
        let installed: Vec<String> = specs
            .iter()
            .map(|s| extract_npm_package_name(s).to_string())
            .collect();
        json!({
            "ok": true,
            "packages": packages,
            "installed": installed,
        })
    }

    fn scratchpad_remove(&self, args: &[Value]) -> Value {
        let _cache_guard = self.scratchpad_lock.lock().expect("scratchpad mutex");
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
            "--ignore-scripts".to_string(),
            "--save".to_string(),
            "--".to_string(),
            name.to_string(),
        ];
        let handle = Arc::new(ActiveInstall::new());
        let track_key = format!("scratchpad-remove-{}", generate_uuid_v4());
        self.register_install(track_key.clone(), Arc::clone(&handle));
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
        self.unregister_install(&track_key, &handle);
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
        let _cache_guard = self.scratchpad_lock.lock().expect("scratchpad mutex");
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

fn real_path_or_ancestor(path: &Path) -> Option<PathBuf> {
    let mut cursor = normalize_lexical_path(path);
    let mut tail = Vec::new();
    loop {
        if let Ok(real) = fs::canonicalize(&cursor) {
            let mut joined = without_macos_temp_firmlink(&normalize_lexical_path(&real));
            for part in tail.into_iter().rev() {
                joined.push(part);
            }
            return Some(joined);
        }
        let name = cursor.file_name()?.to_os_string();
        tail.push(name);
        cursor = cursor.parent()?.to_path_buf();
    }
}

fn find_npm_workspace_root(real_cwd: &Path) -> Option<PathBuf> {
    let mut cursor = real_cwd.parent().map(Path::to_path_buf);
    while let Some(dir) = cursor {
        let pkg = dir.join("package.json");
        if pkg.is_file()
            && let Ok(raw) = fs::read_to_string(&pkg)
            && let Ok(val) = serde_json::from_str::<Value>(&raw)
            && val.get("workspaces").is_some_and(|w| {
                w.as_array().is_some_and(|a| !a.is_empty())
                    || w.get("packages")
                        .and_then(Value::as_array)
                        .is_some_and(|a| !a.is_empty())
            })
        {
            return Some(dir);
        }
        cursor = dir.parent().map(Path::to_path_buf);
    }
    None
}

fn find_cargo_workspace_root(real_cwd: &Path) -> Option<PathBuf> {
    let mut cursor = real_cwd.parent().map(Path::to_path_buf);
    while let Some(dir) = cursor {
        let manifest = dir.join("Cargo.toml");
        if manifest.is_file()
            && let Ok(raw) = fs::read_to_string(&manifest)
            && raw
                .lines()
                .any(|line| line.trim().starts_with("[workspace]"))
        {
            return Some(dir);
        }
        cursor = dir.parent().map(Path::to_path_buf);
    }
    None
}

fn list_npm_workspace_folders(root: &Path) -> Vec<PathBuf> {
    let pkg = root.join("package.json");
    let Ok(raw) = fs::read_to_string(pkg) else {
        return Vec::new();
    };
    let Ok(val) = serde_json::from_str::<Value>(&raw) else {
        return Vec::new();
    };
    let patterns: Vec<&str> = match val.get("workspaces") {
        Some(Value::Array(arr)) => arr.iter().filter_map(Value::as_str).collect(),
        Some(Value::Object(obj)) => obj
            .get("packages")
            .and_then(Value::as_array)
            .map(|arr| arr.iter().filter_map(Value::as_str).collect())
            .unwrap_or_default(),
        _ => Vec::new(),
    };
    let mut folders = Vec::new();
    for pattern in patterns {
        let trimmed = pattern.trim().trim_start_matches("./");
        if trimmed.is_empty() || trimmed.starts_with('!') || trimmed.contains("..") {
            continue;
        }
        let base = trimmed
            .split('*')
            .next()
            .unwrap_or("")
            .trim_end_matches('/');
        let candidate = if base.is_empty() {
            root.to_path_buf()
        } else {
            root.join(base)
        };
        if fs::symlink_metadata(&candidate).is_ok() {
            folders.push(candidate);
        }
    }
    folders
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
        statuses.insert(spec.clone(), Value::String("failed".to_string()));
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
        if let Some(version) = ver.as_str()
            && is_valid_npm_package_name(name)
            && is_npm_package_installed(dir, name)
        {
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

pub fn extract_npm_package_name(raw: &str) -> &str {
    let spec = raw.trim();
    if spec.starts_with('@') {
        if let Some(slash) = spec.find('/')
            && let Some(offset) = spec[slash + 1..].find('@')
        {
            return &spec[..slash + 1 + offset];
        }
        return spec;
    }
    spec.split_once('@').map_or(spec, |(name, _)| name)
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
        || !s.as_bytes()[0].is_ascii_alphanumeric()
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
    cmd.env_clear()
        .envs(build_runner_env(None, false))
        .args(argv)
        .current_dir(cwd)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    cmd.env("NoDefaultCurrentDirectoryInExePath", "1");
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }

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
    let pid = child.id();
    {
        let mut pid_guard = handle.child_pid.lock().expect("dep child_pid mutex");
        *pid_guard = Some(pid);
        if handle.cancelled.load(Ordering::SeqCst) {
            pid_guard.take();
            kill_process_tree(pid);
        }
    }

    let stdout_pipe = child.stdout.take();
    let stderr_pipe = child.stderr.take();
    let stdout_buf = Arc::new(Mutex::new(String::new()));
    let stderr_buf = Arc::new(Mutex::new(String::new()));
    let stdout_done = Arc::new(AtomicBool::new(false));
    let stderr_done = Arc::new(AtomicBool::new(false));

    let out_push = Arc::clone(&push);
    let out_id = run_id.to_string();
    let out_sink = Arc::clone(&stdout_buf);
    let out_flag = Arc::clone(&stdout_done);
    thread::spawn(move || {
        let text = read_and_stream(stdout_pipe, "stdout", &out_id, out_push);
        *out_sink.lock().expect("dep stdout sink") = text;
        out_flag.store(true, Ordering::SeqCst);
    });

    let err_push = push;
    let err_id = run_id.to_string();
    let err_sink = Arc::clone(&stderr_buf);
    let err_flag = Arc::clone(&stderr_done);
    thread::spawn(move || {
        let text = read_and_stream(stderr_pipe, "stderr", &err_id, err_push);
        *err_sink.lock().expect("dep stderr sink") = text;
        err_flag.store(true, Ordering::SeqCst);
    });

    let drained = || stdout_done.load(Ordering::SeqCst) && stderr_done.load(Ordering::SeqCst);
    let forget_pid = || {
        let _ = handle.child_pid.lock().expect("dep child_pid mutex").take();
    };

    let deadline = Instant::now() + timeout;
    let mut exit_code: Option<i32> = None;
    let mut timed_out = false;
    let cancelled;

    loop {
        if exit_code.is_none() {
            match child.try_wait() {
                Ok(Some(status)) => {
                    forget_pid();
                    exit_code = Some(status.code().unwrap_or(-1));
                }
                Ok(None) => {}
                Err(_) => {
                    forget_pid();
                    kill_process_tree(pid);
                    exit_code = Some(-1);
                }
            }
        }
        let is_cancelled = handle.cancelled.load(Ordering::SeqCst);
        if let Some(code) = exit_code
            && drained()
        {
            cancelled = is_cancelled;
            exit_code = Some(if is_cancelled { -1 } else { code });
            break;
        }
        if is_cancelled || Instant::now() >= deadline {
            cancelled = is_cancelled;
            timed_out = !is_cancelled;
            forget_pid();
            if exit_code.is_none() {
                kill_process_tree(pid);
                let _ = child.kill();
                let _ = child.wait();
            } else {
                kill_process_group(pid);
            }
            let grace = Instant::now() + KILL_DRAIN_GRACE;
            while !drained() && Instant::now() < grace {
                thread::sleep(Duration::from_millis(5));
            }
            exit_code = Some(-1);
            break;
        }
        thread::sleep(Duration::from_millis(15));
    }

    let stdout = stdout_buf.lock().expect("dep stdout sink").clone();
    let stderr = stderr_buf.lock().expect("dep stderr sink").clone();
    InstallOutput {
        stdout,
        stderr,
        exit_code: exit_code.unwrap_or(-1),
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

        // Native install rejects missing manifest cleanly and rejects local paths.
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

        assert!(!is_valid_native_specifier("go", "/tmp/evil.mod"));
        assert!(!is_valid_native_specifier("go", "./local.pkg"));
        assert!(!is_valid_native_specifier("rust", ".hidden"));
        assert!(is_valid_native_specifier(
            "go",
            "github.com/pkg/errors@v0.9.1"
        ));
        assert_eq!(extract_npm_package_name("lodash@^4.17.21"), "lodash");
        assert_eq!(extract_npm_package_name("@scope/pkg@1.0.0"), "@scope/pkg");

        // Single-file approval passes real_path_inside_approved_scope.
        let solo_dir = env::temp_dir().join(format!("lingua-deps-solo-{nanos}"));
        fs::create_dir_all(&solo_dir).expect("solo_dir");
        let solo_file = solo_dir.join("index.ts");
        fs::write(&solo_file, "").expect("solo_file");
        sandbox.remember_approved_file(&solo_file);
        let solo_res = svc
            .handle_invoke(
                "dependencies:js:resolve",
                &[json!(["zod"]), json!(solo_file.to_string_lossy())],
            )
            .unwrap()
            .unwrap();
        assert_eq!(solo_res["installBlockedBy"], Value::Null);

        let _ = fs::remove_dir_all(&user_data);
        let _ = fs::remove_dir_all(&proj);
        let _ = fs::remove_dir_all(&solo_dir);
    }

    #[test]
    fn blocks_parent_workspace_climbing_and_outside_manifest_symlinks() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock")
            .as_nanos();
        let user_data = env::temp_dir().join(format!("lingua-deps-ws-data-{nanos}"));
        let mono = env::temp_dir().join(format!("lingua-deps-mono-{nanos}"));
        let child_pkg = mono.join("packages/app");
        fs::create_dir_all(&child_pkg).expect("child_pkg");
        fs::write(
            mono.join("package.json"),
            r#"{"name":"mono","workspaces":["packages/*"]}"#,
        )
        .expect("mono pkg");
        fs::write(child_pkg.join("package.json"), r#"{"name":"app"}"#).expect("child pkg");
        let app_file = child_pkg.join("index.ts");
        fs::write(&app_file, "").expect("app file");

        let sandbox = Arc::new(FsSandbox::new(&user_data));
        sandbox.remember_approved_root(&child_pkg);
        let svc =
            DependenciesService::new(user_data.clone(), Arc::clone(&sandbox), Arc::new(|_, _| {}));

        // Unapproved parent npm workspace must be blocked as unopened-folder.
        let blocked_ws = svc
            .handle_invoke(
                "dependencies:js:install",
                &[
                    json!("r-ws"),
                    json!(["zod"]),
                    json!(app_file.to_string_lossy()),
                ],
            )
            .unwrap()
            .unwrap();
        assert_eq!(blocked_ws["installBlockedBy"], "unopened-folder");
        assert_eq!(blocked_ws["statuses"]["zod"], "failed");

        // Unapproved parent Cargo [workspace] must also be blocked as unopened-folder.
        fs::write(
            mono.join("Cargo.toml"),
            "[workspace]\nmembers = [\"packages/app\"]\n",
        )
        .expect("mono cargo");
        fs::write(
            child_pkg.join("Cargo.toml"),
            "[package]\nname = \"app\"\nversion = \"0.1.0\"\n",
        )
        .expect("child cargo");
        let rust_file = child_pkg.join("main.rs");
        fs::write(&rust_file, "fn main() {}\n").expect("rust file");
        let blocked_cargo = svc
            .handle_invoke(
                "dependencies:native:install",
                &[
                    json!("rust"),
                    json!(["serde"]),
                    json!(rust_file.to_string_lossy()),
                ],
            )
            .unwrap()
            .unwrap();
        assert_eq!(blocked_cargo["installBlockedBy"], "unopened-folder");

        #[cfg(unix)]
        {
            let outside = env::temp_dir().join(format!("lingua-deps-outside-{nanos}"));
            let linked_proj = env::temp_dir().join(format!("lingua-deps-linked-{nanos}"));
            fs::create_dir_all(&outside).expect("outside");
            fs::create_dir_all(&linked_proj).expect("linked");
            fs::write(outside.join("package.json"), r#"{"name":"outside"}"#).expect("out pkg");
            std::os::unix::fs::symlink(
                outside.join("package.json"),
                linked_proj.join("package.json"),
            )
            .expect("symlink");
            let linked_file = linked_proj.join("index.ts");
            fs::write(&linked_file, "").expect("linked file");
            sandbox.remember_approved_root(&linked_proj);

            let blocked_link = svc
                .handle_invoke(
                    "dependencies:js:install",
                    &[
                        json!("r-link"),
                        json!(["zod"]),
                        json!(linked_file.to_string_lossy()),
                    ],
                )
                .unwrap()
                .unwrap();
            assert_eq!(blocked_link["installBlockedBy"], "outside-link");
            let _ = fs::remove_dir_all(&outside);
            let _ = fs::remove_dir_all(&linked_proj);
        }

        let _ = fs::remove_dir_all(&user_data);
        let _ = fs::remove_dir_all(&mono);
    }
}
