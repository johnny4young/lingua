use std::collections::HashMap;
use std::env;
use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use serde_json::{Map, Value, json};
use url::Url;

use crate::dependencies_ops::SCRATCHPAD_DIR_NAME;
use crate::fs_ops::{DialogBackend, base64_encode};
use crate::fs_permissions::FsSandbox;
use crate::ipc::generate_uuid_v4;

const DEFAULT_RUN_TIMEOUT_MS: u64 = 15_000;
const MAX_RUN_TIMEOUT_MS: u64 = 120_000;
const FORMAT_TIMEOUT_MS: u64 = 10_000;
const NODE_INLINE_CODE_MAX_BYTES: usize = 4 * 1024;
const MAX_PROJECT_LOOKUP_DEPTH: usize = 8;
/// How long a killed run may keep its output pipes before the result is returned without them.
const KILL_DRAIN_GRACE: Duration = Duration::from_millis(200);
const MAX_STREAM_BYTES: usize = 512 * 1024;
const MAX_FORMAT_SOURCE_BYTES: usize = 2 * 1024 * 1024;
const TOOLCHAIN_PREFS_FILE: &str = "toolchain-binaries.json";

/// Node without `registerHooks` loads the same rule through `register`. Versions with neither
/// run unchanged, and their imports do not see scratchpad packages.
const SCRATCHPAD_IMPORT_HOOK: &str = r#"
import * as mod from 'node:module';
const anchor = ANCHOR;
const isPackage = name => Boolean(name) && !/^(\.|\/|node:|file:)/.test(name);
if (typeof mod.registerHooks === 'function') {
  mod.registerHooks({
    resolve(name, context, next) {
      try { return next(name, context); } catch (err) {
        if (!isPackage(name)) throw err;
        return next(name, { ...context, parentURL: anchor });
      }
    },
  });
} else if (typeof mod.register === 'function') {
  const code = `const isPackage = ${isPackage};
    export async function resolve(name, context, next) {
      try { return await next(name, context); } catch (err) {
        if (!isPackage(name)) throw err;
        return next(name, { ...context, parentURL: ${JSON.stringify(anchor)} });
      }
    }`;
  mod.register(`data:text/javascript,${encodeURIComponent(code)}`);
}
"#;

const BASELINE_HOST_ENV: &[&str] = &[
    "PATH",
    "HOME",
    "USER",
    "LOGNAME",
    "SHELL",
    "TMPDIR",
    "TEMP",
    "TMP",
    "LANG",
    "LC_ALL",
    "LC_CTYPE",
    "GOPATH",
    "GOROOT",
    "GOCACHE",
    "GOMODCACHE",
    "CARGO_HOME",
    "RUSTUP_HOME",
    "RUSTUP_TOOLCHAIN",
    "DENO_DIR",
    "BUN_INSTALL",
    "SYSTEMROOT",
    "SystemDrive",
    "COMSPEC",
    "USERPROFILE",
    "APPDATA",
    "LOCALAPPDATA",
    "PATHEXT",
    "WINDIR",
    "OS",
    "PROCESSOR_ARCHITECTURE",
    "ProgramFiles",
    "ProgramFiles(x86)",
    "CommonProgramFiles",
    "CommonProgramFiles(x86)",
    "ProgramData",
    "VSINSTALLDIR",
    "VCToolsInstallDir",
    "WindowsSdkDir",
    "WindowsSDKVersion",
    "LIB",
    "INCLUDE",
];

const BLOCKED_USER_ENV_KEYS: &[&str] = &[
    "LD_PRELOAD",
    "LD_LIBRARY_PATH",
    "LD_AUDIT",
    "DYLD_INSERT_LIBRARIES",
    "DYLD_LIBRARY_PATH",
    "DYLD_FRAMEWORK_PATH",
    "DYLD_FALLBACK_LIBRARY_PATH",
    "DYLD_FALLBACK_FRAMEWORK_PATH",
    "NODE_OPTIONS",
    "RUBYOPT",
    "RUBYLIB",
    "RUSTC_WRAPPER",
    "RUSTC_WORKSPACE_WRAPPER",
    "PYTHONSTARTUP",
    "BASH_ENV",
    "ENV",
    "ZDOTDIR",
    "IFS",
];

pub(crate) struct ActiveRun {
    pub(crate) cancelled: Arc<AtomicBool>,
    pub(crate) child_pid: Arc<Mutex<Option<u32>>>,
}

impl ActiveRun {
    pub(crate) fn new() -> Self {
        Self {
            cancelled: Arc::new(AtomicBool::new(false)),
            child_pid: Arc::new(Mutex::new(None)),
        }
    }

    pub(crate) fn stop(&self) {
        self.cancelled.store(true, Ordering::SeqCst);
        if let Some(pid) = self.child_pid.lock().expect("child_pid mutex").take() {
            kill_process_tree(pid);
        }
    }
}

pub struct RunnerService {
    user_data_dir: PathBuf,
    sandbox: Arc<FsSandbox>,
    dialogs: Arc<dyn DialogBackend>,
    active_runs: Mutex<HashMap<String, Arc<ActiveRun>>>,
    chosen_binaries: Mutex<HashMap<String, PathBuf>>,
}

impl RunnerService {
    pub fn new(
        user_data_dir: PathBuf,
        sandbox: Arc<FsSandbox>,
        dialogs: Arc<dyn DialogBackend>,
    ) -> Self {
        let chosen = load_toolchain_prefs(&user_data_dir);
        Self {
            user_data_dir,
            sandbox,
            dialogs,
            active_runs: Mutex::new(HashMap::new()),
            chosen_binaries: Mutex::new(chosen),
        }
    }

    pub fn handle_invoke(&self, channel: &str, args: &[Value]) -> Option<Result<Value, String>> {
        match channel {
            "go:detect" => Some(Ok(self.go_detect(args))),
            "go:compile" => Some(Ok(self.go_compile(args))),
            "go:stop" => Some(Ok(self.stop_run("go", args))),
            "go:choose-binary" => Some(Ok(self.choose_binary("go"))),
            "go:chosen-binary" => Some(Ok(self.chosen_binary("go"))),
            "go:clear-binary" => Some(Ok(self.clear_binary("go"))),

            "rust:detect" => Some(Ok(self.rust_detect(args))),
            "rust:run" => Some(Ok(self.rust_run(args))),
            "rust:stop" => Some(Ok(self.stop_run("rust", args))),
            "rust:choose-binary" => Some(Ok(self.choose_binary("rust"))),
            "rust:chosen-binary" => Some(Ok(self.chosen_binary("rust"))),
            "rust:clear-binary" => Some(Ok(self.clear_binary("rust"))),

            "node:detect" => Some(Ok(self.node_detect(args))),
            "node:run" => Some(Ok(self.node_run(args))),
            "node:stop" => Some(Ok(self.stop_run("node", args))),

            "deno:detect" => Some(Ok(self.alt_js_detect("deno", args))),
            "deno:run" => Some(Ok(self.alt_js_run("deno", args))),
            "deno:stop" => Some(Ok(self.stop_run("deno", args))),

            "bun:detect" => Some(Ok(self.alt_js_detect("bun", args))),
            "bun:run" => Some(Ok(self.alt_js_run("bun", args))),
            "bun:stop" => Some(Ok(self.stop_run("bun", args))),

            "ruby:detect" => Some(Ok(self.ruby_detect(args))),
            "ruby:run" => Some(Ok(self.ruby_run(args))),
            "ruby:stop" => Some(Ok(self.stop_run("ruby", args))),

            "format:gofmt" => Some(Ok(self.format_gofmt(args))),
            "format:rustfmt" => Some(Ok(self.format_rustfmt(args))),
            "format:python" => Some(Ok(self.format_python(args))),

            // Returning null tells the renderer to transform TypeScript via its built-in esbuild-wasm worker.
            "typescript:strip" => Some(Ok(Value::Null)),
            _ => None,
        }
    }

    pub fn stop_all(&self) {
        let mut guard = self.active_runs.lock().expect("active_runs mutex");
        for (_, handle) in guard.drain() {
            handle.stop();
        }
    }

    fn register_run(&self, prefix: &str, run_id: Option<&str>) -> (String, Arc<ActiveRun>) {
        let key = format!(
            "{prefix}:{}",
            run_id
                .filter(|s| !s.is_empty())
                .map(str::to_string)
                .unwrap_or_else(generate_uuid_v4)
        );
        let handle = Arc::new(ActiveRun::new());
        let mut guard = self.active_runs.lock().expect("active_runs mutex");
        if let Some(prev) = guard.insert(key.clone(), Arc::clone(&handle)) {
            prev.stop();
        }
        (key, handle)
    }

    fn finish_run(&self, key: &str, handle: &Arc<ActiveRun>) {
        let mut guard = self.active_runs.lock().expect("active_runs mutex");
        if let Some(current) = guard.get(key)
            && Arc::ptr_eq(current, handle)
        {
            guard.remove(key);
        }
    }

    fn stop_run(&self, prefix: &str, args: &[Value]) -> Value {
        let Some(run_id) = args
            .first()
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
        else {
            return json!({ "stopped": false });
        };
        let key = format!("{prefix}:{run_id}");
        let entry = self
            .active_runs
            .lock()
            .expect("active_runs mutex")
            .remove(&key);
        if let Some(handle) = entry {
            handle.stop();
            json!({ "stopped": true })
        } else {
            json!({ "stopped": false })
        }
    }

    fn resolve_toolchain_bin(
        &self,
        kind: &str,
        binary_name: &str,
        env_map: Option<&HashMap<String, String>>,
    ) -> Option<PathBuf> {
        if let Some(chosen) = self
            .chosen_binaries
            .lock()
            .expect("chosen_binaries mutex")
            .get(kind)
            .cloned()
            && is_safe_executable_file(&chosen)
        {
            return Some(chosen);
        }
        if let Some(env_m) = env_map {
            find_executable_in_env(binary_name, env_m)
        } else {
            find_executable(binary_name)
        }
    }

    fn chosen_binary(&self, kind: &str) -> Value {
        let path = self
            .chosen_binaries
            .lock()
            .expect("chosen_binaries mutex")
            .get(kind)
            .map(|p| to_home_relative(p));
        json!({ "path": path })
    }

    fn clear_binary(&self, kind: &str) -> Value {
        let mut guard = self.chosen_binaries.lock().expect("chosen_binaries mutex");
        let cleared = guard.remove(kind).is_some();
        save_toolchain_prefs(&self.user_data_dir, &guard);
        json!({ "cleared": cleared })
    }

    fn choose_binary(&self, kind: &str) -> Value {
        let expected_names: &[&str] = match kind {
            "go" => &["go", "go.exe"],
            "rust" => &["rustc", "rustc.exe"],
            _ => return json!({ "status": "canceled" }),
        };
        let Some(chosen) = self.dialogs.pick_executable() else {
            return json!({ "status": "canceled" });
        };
        // Standard system toolchain paths (`/usr/local/go/bin/go`, `C:\Program Files\Go\bin\go.exe`)
        // are allowed, while credential/app-data/browser/lingua-data locations stay blocked.
        if is_blocked_toolchain_path(&self.sandbox, &chosen) {
            return json!({ "status": "invalid", "reason": "blocked" });
        }
        let file_name = chosen
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("")
            .to_ascii_lowercase();
        if !expected_names.iter().any(|expected| *expected == file_name) {
            return json!({ "status": "invalid", "reason": "wrong-name" });
        }
        if !is_safe_executable_file(&chosen) {
            return json!({ "status": "invalid", "reason": "not-executable" });
        }
        let version_arg = if kind == "go" { "version" } else { "--version" };
        let env_map = build_runner_env(None, true);
        let probe = run_command_bounded(
            &chosen,
            &[version_arg],
            None,
            &env_map,
            None,
            Duration::from_secs(5),
            None,
        );
        let Ok(out) = probe else {
            return json!({ "status": "invalid", "reason": "check-failed" });
        };
        if out.exit_code != 0 {
            return json!({ "status": "invalid", "reason": "check-failed" });
        }
        let version = out.stdout.trim().to_string();
        let mut guard = self.chosen_binaries.lock().expect("chosen_binaries mutex");
        guard.insert(kind.to_string(), chosen);
        if !save_toolchain_prefs(&self.user_data_dir, &guard) {
            return json!({ "status": "invalid", "reason": "save-failed" });
        }
        json!({ "status": "saved", "version": version })
    }

    // ------------------------------------------------------------------ Go

    fn go_detect(&self, args: &[Value]) -> Value {
        let user_env = parse_env_map(args.first());
        let env_map = build_runner_env(user_env.as_ref(), true);
        let Some(bin) = self.resolve_toolchain_bin("go", "go", Some(&env_map)) else {
            return json!({
                "installed": false,
                "reason": "missing",
                "searched": default_search_places_home_relative(),
            });
        };
        let Ok(ver_out) = run_command_bounded(
            &bin,
            &["version"],
            None,
            &env_map,
            None,
            Duration::from_secs(5),
            None,
        ) else {
            return json!({ "installed": false, "reason": "check-failed" });
        };
        if ver_out.exit_code != 0 {
            return json!({
                "installed": false,
                "reason": "check-failed",
                "error": ver_out.stderr.trim(),
            });
        }
        let go_root = run_command_bounded(
            &bin,
            &["env", "GOROOT"],
            None,
            &env_map,
            None,
            Duration::from_secs(5),
            None,
        )
        .ok()
        .filter(|o| o.exit_code == 0)
        .map(|o| o.stdout.trim().to_string())
        .filter(|s| !s.is_empty());

        let mut res = json!({
            "installed": true,
            "version": ver_out.stdout.trim(),
        });
        if let Some(root) = go_root {
            res["goRoot"] = Value::String(root);
        }
        res
    }

    fn go_compile(&self, args: &[Value]) -> Value {
        let source = args.first().and_then(Value::as_str).unwrap_or("");
        let user_env = parse_env_map(args.get(1));
        let run_id = args.get(3).and_then(Value::as_str);

        let mut env_map = build_runner_env(user_env.as_ref(), false);
        let Some(bin) = self.resolve_toolchain_bin("go", "go", Some(&env_map)) else {
            return json!({
                "kind": "error",
                "success": false,
                "error": "Go toolchain not found on PATH.",
            });
        };

        env_map.insert("GOOS".to_string(), "js".to_string());
        env_map.insert("GOARCH".to_string(), "wasm".to_string());
        env_map.insert("CGO_ENABLED".to_string(), "0".to_string());

        let temp_dir = env::temp_dir().join(format!("lingua-go-{}", generate_uuid_v4()));
        if let Err(err) = create_private_temp_dir(&temp_dir) {
            return json!({ "kind": "error", "success": false, "error": err.to_string() });
        }
        let _cleanup = TempDirGuard(temp_dir.clone());

        if let Err(err) = fs::write(
            temp_dir.join("go.mod"),
            "module lingua_scratch\n\ngo 1.21\n",
        )
        .and_then(|_| fs::write(temp_dir.join("main.go"), source))
        {
            return json!({ "kind": "error", "success": false, "error": err.to_string() });
        }

        let (key, handle) = self.register_run("go", run_id);
        let timeout_ms = 60_000u64;
        let compile_res = run_command_bounded(
            &bin,
            &["build", "-o", "main.wasm", "main.go"],
            Some(&temp_dir),
            &env_map,
            None,
            Duration::from_millis(timeout_ms),
            Some(&handle),
        );
        self.finish_run(&key, &handle);

        let out = match compile_res {
            Ok(o) => o,
            Err(err) => return json!({ "kind": "error", "success": false, "error": err }),
        };
        if out.stopped {
            return json!({ "kind": "stopped", "success": false, "error": "Compilation stopped." });
        }
        if out.timed_out {
            return json!({
                "kind": "timeout",
                "timeoutMs": timeout_ms,
                "success": false,
                "error": format!("Go compilation timed out after {timeout_ms}ms."),
            });
        }
        if out.exit_code != 0 {
            let err_text = if !out.stderr.trim().is_empty() {
                out.stderr.trim().to_string()
            } else {
                out.stdout.trim().to_string()
            };
            return json!({ "kind": "error", "success": false, "error": err_text });
        }

        let wasm_bytes = match fs::read(temp_dir.join("main.wasm")) {
            Ok(b) => b,
            Err(err) => {
                return json!({ "kind": "error", "success": false, "error": err.to_string() });
            }
        };

        let detect_env = build_runner_env(user_env.as_ref(), true);
        let go_root = run_command_bounded(
            &bin,
            &["env", "GOROOT"],
            None,
            &detect_env,
            None,
            Duration::from_secs(5),
            None,
        )
        .ok()
        .map(|o| o.stdout.trim().to_string())
        .unwrap_or_default();

        let wasm_exec_js = [
            PathBuf::from(&go_root).join("lib/wasm/wasm_exec.js"),
            PathBuf::from(&go_root).join("misc/wasm/wasm_exec.js"),
        ]
        .into_iter()
        .find_map(|p| fs::read_to_string(p).ok());

        let go_version = run_command_bounded(
            &bin,
            &["version"],
            None,
            &detect_env,
            None,
            Duration::from_secs(5),
            None,
        )
        .ok()
        .map(|o| o.stdout.trim().to_string());

        let mut res = json!({
            "kind": "success",
            "success": true,
            "wasmBytes": { "__linguaBytes": base64_encode(&wasm_bytes) },
        });
        if let Some(js) = wasm_exec_js {
            res["wasmExecJs"] = Value::String(js);
        }
        if let Some(ver) = go_version {
            res["goVersion"] = Value::String(ver);
        }
        res
    }

    // ---------------------------------------------------------------- Rust

    fn rust_detect(&self, args: &[Value]) -> Value {
        let user_env = parse_env_map(args.first());
        let env_map = build_runner_env(user_env.as_ref(), true);
        let env_map_probe = build_runner_env(user_env.as_ref(), true);
        let Some(bin) = self.resolve_toolchain_bin("rust", "rustc", Some(&env_map_probe)) else {
            return json!({
                "installed": false,
                "reason": "missing",
                "searched": default_search_places_home_relative(),
            });
        };
        let Ok(out) = run_command_bounded(
            &bin,
            &["--version"],
            None,
            &env_map,
            None,
            Duration::from_secs(5),
            None,
        ) else {
            return json!({ "installed": false, "reason": "check-failed" });
        };
        if out.exit_code != 0 {
            return json!({
                "installed": false,
                "reason": "check-failed",
                "error": out.stderr.trim(),
            });
        }
        json!({
            "installed": true,
            "version": out.stdout.trim(),
        })
    }

    fn rust_run(&self, args: &[Value]) -> Value {
        let source = args.first().and_then(Value::as_str).unwrap_or("");
        let user_env = parse_env_map(args.get(1));
        let run_id = args.get(3).and_then(Value::as_str);
        let edition = match args.get(4).and_then(Value::as_str) {
            Some("2015") => "2015",
            Some("2018") => "2018",
            Some("2024") => "2024",
            _ => "2021",
        };

        let env_map_probe = build_runner_env(user_env.as_ref(), true);
        let Some(bin) = self.resolve_toolchain_bin("rust", "rustc", Some(&env_map_probe)) else {
            return json!({
                "kind": "error",
                "success": false,
                "stdout": "",
                "stderr": "",
                "exitCode": -1,
                "executionTime": 0,
                "error": "Rust compiler (rustc) not found on PATH.",
            });
        };

        let temp_dir = env::temp_dir().join(format!("lingua-rust-{}", generate_uuid_v4()));
        if let Err(err) = create_private_temp_dir(&temp_dir) {
            return json!({
                "kind": "error",
                "success": false,
                "stdout": "",
                "stderr": "",
                "exitCode": -1,
                "executionTime": 0,
                "error": err.to_string(),
            });
        }
        let _cleanup = TempDirGuard(temp_dir.clone());

        let src_path = temp_dir.join("main.rs");
        let exe_path = temp_dir.join(if cfg!(target_os = "windows") {
            "main.exe"
        } else {
            "main"
        });
        if let Err(err) = fs::write(&src_path, source) {
            return json!({
                "kind": "error",
                "success": false,
                "stdout": "",
                "stderr": "",
                "exitCode": -1,
                "executionTime": 0,
                "error": err.to_string(),
            });
        }

        let env_map = build_runner_env(user_env.as_ref(), false);
        let (key, handle) = self.register_run("rust", run_id);
        let started = Instant::now();
        let compile_timeout_ms = 30_000u64;

        let compile_out = run_command_bounded(
            &bin,
            &[
                "--edition",
                edition,
                src_path.to_str().unwrap_or("main.rs"),
                "-o",
                exe_path.to_str().unwrap_or("main"),
            ],
            Some(&temp_dir),
            &env_map,
            None,
            Duration::from_millis(compile_timeout_ms),
            Some(&handle),
        );

        let compile_out = match compile_out {
            Ok(o) => o,
            Err(err) => {
                self.finish_run(&key, &handle);
                return json!({
                    "kind": "error",
                    "success": false,
                    "stdout": "",
                    "stderr": "",
                    "exitCode": -1,
                    "executionTime": started.elapsed().as_millis() as u64,
                    "error": err,
                });
            }
        };

        if compile_out.stopped || compile_out.timed_out || compile_out.exit_code != 0 {
            self.finish_run(&key, &handle);
            let kind = if compile_out.stopped {
                "stopped"
            } else if compile_out.timed_out {
                "timeout"
            } else {
                "error"
            };
            return json!({
                "kind": kind,
                "timeoutMs": compile_timeout_ms,
                "success": false,
                "stdout": compile_out.stdout,
                "stderr": compile_out.stderr,
                "exitCode": compile_out.exit_code,
                "executionTime": started.elapsed().as_millis() as u64,
                "error": if compile_out.stderr.trim().is_empty() {
                    "Rust compilation failed.".to_string()
                } else {
                    compile_out.stderr.clone()
                },
            });
        }

        let run_timeout_ms = DEFAULT_RUN_TIMEOUT_MS;
        let run_out = run_command_bounded(
            &exe_path,
            &[],
            Some(&temp_dir),
            &env_map,
            None,
            Duration::from_millis(run_timeout_ms),
            Some(&handle),
        );
        self.finish_run(&key, &handle);
        let elapsed = started.elapsed().as_millis() as u64;

        match run_out {
            Ok(out) => {
                let kind = if out.stopped {
                    "stopped"
                } else if out.timed_out {
                    "timeout"
                } else if out.exit_code == 0 {
                    "success"
                } else {
                    "error"
                };
                json!({
                    "kind": kind,
                    "timeoutMs": run_timeout_ms,
                    "success": kind == "success",
                    "stdout": out.stdout,
                    "stderr": out.stderr,
                    "exitCode": out.exit_code,
                    "executionTime": elapsed,
                })
            }
            Err(err) => json!({
                "kind": "error",
                "timeoutMs": run_timeout_ms,
                "success": false,
                "stdout": "",
                "stderr": "",
                "exitCode": -1,
                "executionTime": elapsed,
                "error": err,
            }),
        }
    }

    // ---------------------------------------------------------------- Node

    fn node_detect(&self, args: &[Value]) -> Value {
        let user_env = parse_env_map(args.first());
        let env_map = build_runner_env(user_env.as_ref(), true);
        let Some(bin) = find_executable_in_env("node", &env_map) else {
            return json!({ "installed": false, "reason": "missing" });
        };
        let Ok(out) = run_command_bounded(
            &bin,
            &["--version"],
            None,
            &env_map,
            None,
            Duration::from_secs(5),
            None,
        ) else {
            return json!({ "installed": false, "reason": "check-failed" });
        };
        if out.exit_code != 0 {
            return json!({
                "installed": false,
                "reason": "check-failed",
                "error": out.stderr.trim(),
            });
        }
        json!({
            "installed": true,
            "binary": bin.to_string_lossy(),
            "version": out.stdout.trim(),
        })
    }

    fn node_run(&self, args: &[Value]) -> Value {
        let source = args.first().and_then(Value::as_str).unwrap_or("");
        let opts = args.get(1).and_then(Value::as_object);
        let timeout_ms = opt_timeout_ms(opts);
        let user_env = opts
            .and_then(|o| o.get("userEnv"))
            .and_then(|v| parse_env_map(Some(v)));
        let env_map = build_runner_env(user_env.as_ref(), true);
        let Some(bin) = find_executable_in_env("node", &env_map) else {
            return missing_binary_run("Node.js binary not found on PATH.", timeout_ms);
        };
        let file = saved_file_path(opts);
        let script = |run: &Arc<ActiveRun>| {
            let module_type = node_module_type(source, file.as_deref()).or_else(|| {
                (has_module_syntax(source) && !detects_module_syntax(&bin, &env_map, run))
                    .then_some("module")
            });
            // `--eval` resolves packages from the working folder; a staged file cannot.
            let inline_args = (source.len() <= NODE_INLINE_CODE_MAX_BYTES).then(|| {
                let mut args: Vec<String> = module_type
                    .map(|kind| format!("--input-type={kind}"))
                    .into_iter()
                    .collect();
                // Node rejects `--eval=` for the empty source of a file with only types.
                if source.is_empty() {
                    args.extend(["-e".to_string(), String::new()]);
                } else {
                    args.push(format!("--eval={source}"));
                }
                args
            });
            let project = file.as_deref().map(node_project_dir);
            let cache = self.user_data_dir.join(SCRATCHPAD_DIR_NAME);
            let modules = cache.join("node_modules");
            let has_manifest = project
                .as_ref()
                .is_some_and(|dir| dir.join("package.json").is_file());
            let uses_cache = !has_manifest && modules.is_dir();
            // `NODE_PATH` below is enough for `require`.
            let is_module =
                module_type.map_or_else(|| has_module_syntax(source), |t| t == "module");
            Script {
                options: scratchpad_import_option(&cache)
                    .filter(|_| uses_cache && is_module)
                    .into_iter()
                    .collect(),
                extra_env: uses_cache.then(|| {
                    let own = env_map.get("NODE_PATH").map(String::as_str).unwrap_or("");
                    let own = env::split_paths(own).filter(|p| !p.as_os_str().is_empty());
                    let all = own.chain([modules.clone()]);
                    let joined = env::join_paths(all).unwrap_or_else(|_| modules.into());
                    ("NODE_PATH".to_string(), joined.to_string_lossy().into())
                }),
                prefix_args: &[],
                extension: match module_type {
                    Some("module") => "mjs",
                    Some(_) => "cjs",
                    None => "js",
                },
                cwd: project,
                inline_args,
            }
        };
        self.run_script("node", &bin, script, source, opts, timeout_ms)
    }

    // ---------------------------------------------------------- Deno / Bun

    fn alt_js_detect(&self, name: &str, args: &[Value]) -> Value {
        let user_env = parse_env_map(args.first());
        let env_map = build_runner_env(user_env.as_ref(), true);
        let Some(bin) = find_executable_in_env(name, &env_map) else {
            return json!({ "installed": false, "reason": "missing" });
        };
        let Ok(out) = run_command_bounded(
            &bin,
            &["--version"],
            None,
            &env_map,
            None,
            Duration::from_secs(5),
            None,
        ) else {
            return json!({ "installed": false, "reason": "check-failed" });
        };
        if out.exit_code != 0 {
            return json!({
                "installed": false,
                "reason": "check-failed",
                "error": out.stderr.trim(),
            });
        }
        let first_line = out.stdout.lines().next().unwrap_or("").trim();
        json!({ "installed": true, "version": first_line })
    }

    fn alt_js_run(&self, name: &str, args: &[Value]) -> Value {
        let source = args.first().and_then(Value::as_str).unwrap_or("");
        let opts = args.get(1).and_then(Value::as_object);
        let timeout_ms = opt_timeout_ms(opts);
        let user_env = opts
            .and_then(|o| o.get("userEnv"))
            .and_then(|v| parse_env_map(Some(v)));
        let env_map = build_runner_env(user_env.as_ref(), true);
        let Some(bin) = find_executable_in_env(name, &env_map) else {
            return missing_binary_run(&format!("{name} binary not found on PATH."), timeout_ms);
        };
        let ext = match opts.and_then(|o| o.get("language")).and_then(Value::as_str) {
            Some("javascript") => "mjs",
            _ => "ts",
        };
        let prefix_args: &[&str] = if name == "deno" {
            &["run", "--no-prompt"]
        } else {
            &["run"]
        };
        let script = Script {
            prefix_args,
            extension: ext,
            ..Script::default()
        };
        self.run_script(name, &bin, |_| script, source, opts, timeout_ms)
    }

    // ---------------------------------------------------------------- Ruby

    fn ruby_detect(&self, args: &[Value]) -> Value {
        let user_env = parse_env_map(args.first());
        let env_map = build_runner_env(user_env.as_ref(), true);
        let Some(bin) = find_executable_in_env("ruby", &env_map) else {
            return json!({ "installed": false, "reason": "missing" });
        };
        let Ok(out) = run_command_bounded(
            &bin,
            &["--version"],
            None,
            &env_map,
            None,
            Duration::from_secs(5),
            None,
        ) else {
            return json!({ "installed": false, "reason": "check-failed" });
        };
        if out.exit_code != 0 {
            return json!({
                "installed": false,
                "reason": "check-failed",
                "error": out.stderr.trim(),
            });
        }
        let version = out.stdout.trim().to_string();
        let semver = version.split_whitespace().nth(1).map(str::to_string);
        let mut res = json!({
            "installed": true,
            "version": version,
        });
        if let Some(sv) = semver {
            res["semver"] = Value::String(sv);
        }
        res
    }

    fn ruby_run(&self, args: &[Value]) -> Value {
        let source = args.first().and_then(Value::as_str).unwrap_or("");
        let opts = args.get(1).and_then(Value::as_object);
        let timeout_ms = opt_timeout_ms(opts);
        let user_env = opts
            .and_then(|o| o.get("userEnv"))
            .and_then(|v| parse_env_map(Some(v)));
        let env_map = build_runner_env(user_env.as_ref(), true);
        let Some(bin) = find_executable_in_env("ruby", &env_map) else {
            return missing_binary_run("Ruby binary not found on PATH.", timeout_ms);
        };
        let script = Script {
            prefix_args: &[],
            extension: "rb",
            cwd: saved_file_path(opts).and_then(|file| file.parent().map(Path::to_path_buf)),
            ..Script::default()
        };
        self.run_script("ruby", &bin, |_| script, source, opts, timeout_ms)
    }

    /// `script` runs once the run can be stopped, since it may start a process of its own.
    fn run_script<'a>(
        &self,
        runner_name: &str,
        bin: &Path,
        script: impl FnOnce(&Arc<ActiveRun>) -> Script<'a>,
        source: &str,
        opts: Option<&Map<String, Value>>,
        timeout_ms: u64,
    ) -> Value {
        let user_env = opts
            .and_then(|o| o.get("userEnv"))
            .and_then(|v| parse_env_map(Some(v)));
        let run_id = opts.and_then(|o| o.get("runId")).and_then(Value::as_str);
        let stdin_data = opts.and_then(|o| o.get("stdin")).and_then(Value::as_str);

        let temp_dir = env::temp_dir().join(format!("lingua-{runner_name}-{}", generate_uuid_v4()));
        if let Err(err) = create_private_temp_dir(&temp_dir) {
            return json!({
                "kind": "error",
                "stdout": "",
                "stderr": "",
                "exitCode": -1,
                "executionTime": 0,
                "timeoutMs": timeout_ms,
                "error": err.to_string(),
            });
        }
        let _cleanup = TempDirGuard(temp_dir.clone());
        let (key, handle) = self.register_run(runner_name, run_id);
        let started = Instant::now();
        let script = script(&handle);
        let script_path = temp_dir.join(format!("main.{}", script.extension));
        if script.inline_args.is_none()
            && let Err(err) = fs::write(&script_path, source)
        {
            self.finish_run(&key, &handle);
            return json!({
                "kind": "error",
                "stdout": "",
                "stderr": "",
                "exitCode": -1,
                "executionTime": 0,
                "timeoutMs": timeout_ms,
                "error": err.to_string(),
            });
        }

        let mut env_map = build_runner_env(user_env.as_ref(), false);
        env_map.extend(script.extra_env);
        let mut cmd_args = script.options;
        cmd_args.extend(script.prefix_args.iter().map(|s| (*s).to_string()));
        match script.inline_args {
            Some(args) => cmd_args.extend(args),
            None => cmd_args.push(script_path.to_string_lossy().into_owned()),
        }
        let arg_refs: Vec<&str> = cmd_args.iter().map(String::as_str).collect();

        let res = if handle.cancelled.load(Ordering::SeqCst) {
            Ok(BoundedOutput::stopped())
        } else {
            run_command_bounded(
                bin,
                &arg_refs,
                Some(script.cwd.as_deref().unwrap_or(&temp_dir)),
                &env_map,
                stdin_data,
                Duration::from_millis(timeout_ms),
                Some(&handle),
            )
        };
        self.finish_run(&key, &handle);
        let elapsed = started.elapsed().as_millis() as u64;

        match res {
            Ok(out) => {
                let kind = if out.stopped {
                    "stopped"
                } else if out.timed_out {
                    "timeout"
                } else if out.exit_code == 0 {
                    "success"
                } else {
                    "error"
                };
                json!({
                    "kind": kind,
                    "stdout": out.stdout,
                    "stderr": out.stderr,
                    "exitCode": out.exit_code,
                    "executionTime": elapsed,
                    "timeoutMs": timeout_ms,
                })
            }
            Err(err) => json!({
                "kind": "error",
                "stdout": "",
                "stderr": "",
                "exitCode": -1,
                "executionTime": elapsed,
                "timeoutMs": timeout_ms,
                "error": err,
            }),
        }
    }

    // ------------------------------------------------------------ Formatters

    fn format_gofmt(&self, args: &[Value]) -> Value {
        let source = args.first().and_then(Value::as_str).unwrap_or("");
        if source.len() > MAX_FORMAT_SOURCE_BYTES {
            return json!({ "available": true, "success": false, "error": "Source exceeds formatter size limit." });
        }
        let Some(bin) = find_executable("gofmt") else {
            return json!({
                "available": false,
                "reason": "binary-missing",
                "error": "gofmt binary not found on PATH.",
            });
        };
        run_formatter(&bin, &[], source)
    }

    fn format_rustfmt(&self, args: &[Value]) -> Value {
        let source = args.first().and_then(Value::as_str).unwrap_or("");
        if source.len() > MAX_FORMAT_SOURCE_BYTES {
            return json!({ "available": true, "success": false, "error": "Source exceeds formatter size limit." });
        }
        let Some(bin) = find_executable("rustfmt") else {
            return json!({
                "available": false,
                "reason": "binary-missing",
                "error": "rustfmt binary not found on PATH.",
            });
        };
        let edition = match args.get(1).and_then(Value::as_str) {
            Some("2015") => "2015",
            Some("2018") => "2018",
            Some("2024") => "2024",
            _ => "2021",
        };
        run_formatter(&bin, &["--edition", edition], source)
    }

    fn format_python(&self, args: &[Value]) -> Value {
        let source = args.first().and_then(Value::as_str).unwrap_or("");
        if source.len() > MAX_FORMAT_SOURCE_BYTES {
            return json!({ "available": true, "success": false, "error": "Source exceeds formatter size limit." });
        }
        if let Some(ruff) = find_executable("ruff") {
            return run_formatter(
                &ruff,
                &["format", "--stdin-filename", "main.py", "-"],
                source,
            );
        }
        if let Some(black) = find_executable("black") {
            return run_formatter(&black, &["--quiet", "-"], source);
        }
        json!({
            "available": false,
            "reason": "binary-missing",
            "error": "Neither ruff nor black found on PATH.",
        })
    }
}

fn run_formatter(bin: &Path, args: &[&str], source: &str) -> Value {
    let env_map = build_runner_env(None, true);
    match run_command_bounded_limit(
        bin,
        args,
        None,
        &env_map,
        Some(source),
        Duration::from_millis(FORMAT_TIMEOUT_MS),
        None,
        MAX_FORMAT_SOURCE_BYTES,
    ) {
        Ok(out) if out.exit_code == 0 && !out.timed_out && !out.stdout_truncated => json!({
            "available": true,
            "success": true,
            "formatted": out.stdout,
        }),
        Ok(out) => json!({
            "available": true,
            "success": false,
            "error": if out.timed_out {
                "Formatter timed out.".to_string()
            } else if out.stdout_truncated {
                "Formatted output exceeds formatter size limit.".to_string()
            } else if !out.stderr.trim().is_empty() {
                out.stderr.trim().to_string()
            } else {
                format!("Formatter exited with status {}.", out.exit_code)
            },
        }),
        Err(err) => json!({
            "available": true,
            "success": false,
            "error": err,
        }),
    }
}

fn missing_binary_run(message: &str, timeout_ms: u64) -> Value {
    json!({
        "kind": "missing-binary",
        "stdout": "",
        "stderr": "",
        "exitCode": -1,
        "executionTime": 0,
        "timeoutMs": timeout_ms,
        "error": message,
    })
}

fn opt_timeout_ms(opts: Option<&Map<String, Value>>) -> u64 {
    opts.and_then(|o| o.get("timeoutMs"))
        .and_then(Value::as_u64)
        .map(|v| v.clamp(1_000, MAX_RUN_TIMEOUT_MS))
        .unwrap_or(DEFAULT_RUN_TIMEOUT_MS)
}

fn parse_env_map(value: Option<&Value>) -> Option<HashMap<String, String>> {
    let obj = value?.as_object()?;
    let mut map = HashMap::new();
    for (k, v) in obj {
        if let Some(s) = v.as_str() {
            map.insert(k.clone(), s.to_string());
        }
    }
    Some(map)
}

pub fn build_runner_env(
    user_env: Option<&HashMap<String, String>>,
    strip_gotoolchain: bool,
) -> HashMap<String, String> {
    let mut out = HashMap::new();
    for key in BASELINE_HOST_ENV {
        if let Ok(val) = env::var(key) {
            out.insert((*key).to_string(), val);
        }
    }
    // Enrich PATH with standard developer toolchain directories for GUI launches.
    let existing_path = out.get("PATH").cloned().unwrap_or_default();
    let sep = if cfg!(target_os = "windows") {
        ";"
    } else {
        ":"
    };
    let mut parts: Vec<String> = existing_path
        .split(sep)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .collect();
    for extra in extra_toolchain_dirs() {
        let s = extra.to_string_lossy().into_owned();
        if !parts.contains(&s) {
            parts.push(s);
        }
    }
    out.insert("PATH".to_string(), parts.join(sep));

    if let Some(user) = user_env {
        for (k, v) in user {
            let upper = k.to_ascii_uppercase();
            if BLOCKED_USER_ENV_KEYS.contains(&upper.as_str()) {
                continue;
            }
            if strip_gotoolchain && upper == "GOTOOLCHAIN" {
                continue;
            }
            if cfg!(target_os = "windows") && upper == "PATH" {
                out.insert("PATH".to_string(), v.clone());
                continue;
            }
            out.insert(k.clone(), v.clone());
        }
    }
    out
}

/// Windows sets only `USERPROFILE`.
fn host_home_dir() -> Option<PathBuf> {
    env::var_os("HOME")
        .or_else(|| env::var_os("USERPROFILE"))
        .map(PathBuf::from)
}

fn extra_toolchain_dirs() -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    if let Some(h) = host_home_dir() {
        dirs.push(h.join(".cargo/bin"));
        dirs.push(h.join("go/bin"));
        dirs.push(h.join(".deno/bin"));
        dirs.push(h.join(".bun/bin"));
        dirs.push(h.join(".local/bin"));
    }
    #[cfg(not(target_os = "windows"))]
    {
        dirs.push(PathBuf::from("/opt/homebrew/bin"));
        dirs.push(PathBuf::from("/usr/local/bin"));
        dirs.push(PathBuf::from("/usr/local/go/bin"));
    }
    dirs
}

fn default_search_places_home_relative() -> Vec<String> {
    extra_toolchain_dirs()
        .iter()
        .map(|p| to_home_relative(p))
        .collect()
}

fn to_home_relative(path: &Path) -> String {
    if let Some(home) = env::var_os("HOME").or_else(|| env::var_os("USERPROFILE"))
        && let Ok(rel) = path.strip_prefix(Path::new(&home))
    {
        return format!("~/{}", rel.to_string_lossy().replace('\\', "/"));
    }
    path.to_string_lossy().into_owned()
}

pub fn find_executable(name: &str) -> Option<PathBuf> {
    let path_var = env::var_os("PATH").unwrap_or_default();
    find_executable_with_path(name, &path_var)
}

pub fn find_executable_in_env(name: &str, env_map: &HashMap<String, String>) -> Option<PathBuf> {
    if let Some(path_str) = env_map
        .iter()
        .find(|(k, _)| k.eq_ignore_ascii_case("PATH"))
        .map(|(_, v)| v.as_str())
    {
        return find_executable_with_path(name, std::ffi::OsStr::new(path_str));
    }
    find_executable(name)
}

fn find_executable_with_path(name: &str, path_var: &std::ffi::OsStr) -> Option<PathBuf> {
    let candidates: Vec<String> = if cfg!(target_os = "windows") {
        vec![
            format!("{name}.exe"),
            format!("{name}.cmd"),
            name.to_string(),
        ]
    } else {
        vec![name.to_string()]
    };

    let mut search_dirs: Vec<PathBuf> = env::split_paths(path_var).collect();
    for extra in extra_toolchain_dirs() {
        if !search_dirs.contains(&extra) {
            search_dirs.push(extra);
        }
    }

    for dir in search_dirs {
        for cand in &candidates {
            let full = dir.join(cand);
            if is_executable_file(&full) {
                return Some(full);
            }
        }
    }
    None
}

fn is_blocked_toolchain_path(sandbox: &FsSandbox, path: &Path) -> bool {
    use crate::fs_permissions::{BlockedPathFamily, real_path_or_ancestor};
    let check = |p: &Path| {
        matches!(
            sandbox.blocked_path_family(p),
            Some(
                BlockedPathFamily::Credentials
                    | BlockedPathFamily::AppData
                    | BlockedPathFamily::BrowserProfile
                    | BlockedPathFamily::LinguaData
            )
        )
    };
    if check(path) {
        return true;
    }
    real_path_or_ancestor(path).is_some_and(|real| check(&real))
}

fn is_executable_file(path: &Path) -> bool {
    let Ok(meta) = fs::metadata(path) else {
        return false;
    };
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        meta.is_file() && (meta.permissions().mode() & 0o111) != 0
    }
    #[cfg(not(unix))]
    {
        meta.is_file()
    }
}

fn is_safe_executable_file(path: &Path) -> bool {
    let Ok(meta) = fs::metadata(path) else {
        return false;
    };
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = meta.permissions().mode();
        // Executable and not world-writable.
        meta.is_file() && (mode & 0o111) != 0 && (mode & 0o002) == 0
    }
    #[cfg(not(unix))]
    {
        meta.is_file()
    }
}

/// How to hand a source to its interpreter.
#[derive(Default)]
struct Script<'a> {
    /// Interpreter options that come before every other argument.
    options: Vec<String>,
    extra_env: Option<(String, String)>,
    prefix_args: &'a [&'a str],
    extension: &'a str,
    /// The run's own temporary folder when absent.
    cwd: Option<PathBuf>,
    /// Replaces the staged file when the interpreter takes the source as an argument.
    inline_args: Option<Vec<String>>,
}

/// Lets a module import scratchpad packages without moving the run into their folder.
fn scratchpad_import_option(cache: &Path) -> Option<String> {
    let anchor = Url::from_file_path(cache.join("package.json")).ok()?;
    let hook = SCRATCHPAD_IMPORT_HOOK.replace("ANCHOR", &json!(anchor.as_str()).to_string());
    let encoded = base64_encode(hook.as_bytes());
    Some(format!("--import=data:text/javascript;base64,{encoded}"))
}

fn saved_file_path(opts: Option<&Map<String, Value>>) -> Option<PathBuf> {
    let file = PathBuf::from(opts?.get("filePath")?.as_str()?);
    (file.is_absolute() && file.parent()?.is_dir()).then_some(file)
}

fn read_manifest(dir: &Path) -> Option<Value> {
    let text = fs::read_to_string(dir.join("package.json")).ok()?;
    serde_json::from_str(&text).ok()
}

/// The nearest `node_modules` folder, unless a closer manifest owns the file. A manifest
/// that only sets `type` marks a dialect, not a project.
fn node_project_dir(file: &Path) -> PathBuf {
    let start = file.parent().unwrap_or(file);
    let boundaries = [host_home_dir(), Some(env::temp_dir())];
    let mut manifest_dir = None;
    let mut dialect_dir = None;
    for dir in start.ancestors().take(MAX_PROJECT_LOOKUP_DEPTH) {
        if dir != start && boundaries.iter().flatten().any(|b| b.as_path() == dir) {
            break;
        }
        let has_manifest = dir.join("package.json").is_file();
        let only_type = read_manifest(dir)
            .and_then(|m| {
                m.as_object()
                    .map(|o| o.len() == 1 && o.contains_key("type"))
            })
            .unwrap_or(false);
        let is_project = has_manifest && !only_type;
        if dir.join("node_modules").is_dir() && (manifest_dir.is_none() || is_project) {
            return dir.to_path_buf();
        }
        if is_project {
            manifest_dir.get_or_insert(dir);
        } else if has_manifest {
            dialect_dir.get_or_insert(dir);
        }
    }
    manifest_dir.or(dialect_dir).unwrap_or(start).to_path_buf()
}

/// Blank out comments and the contents of strings. Regular expressions are not recognized:
/// a quote inside one hides at most the rest of its line, and `None` means that a comment
/// or template never closed, so it was probably part of one.
fn without_comments_and_strings(source: &str) -> Option<String> {
    let mut code = String::with_capacity(source.len());
    let mut chars = source.chars().peekable();
    while let Some(c) = chars.next() {
        match (c, chars.peek()) {
            ('/', Some('/')) => while chars.next_if(|c| *c != '\n').is_some() {},
            ('/', Some('*')) => {
                chars.next();
                let mut previous = ' ';
                for c in chars.by_ref() {
                    if previous == '*' && c == '/' {
                        previous = c;
                        break;
                    }
                    previous = if c == '/' { ' ' } else { c };
                }
                if previous != '/' {
                    return None;
                }
                code.push(' ');
            }
            ('\'' | '"' | '`', _) => {
                code.push(c);
                let mut is_closed = false;
                while let Some(inner) = chars.next() {
                    if inner == '\\' {
                        chars.next();
                    } else if inner == c || (inner == '\n' && c != '`') {
                        code.push(inner);
                        is_closed = true;
                        break;
                    }
                }
                if c == '`' && !is_closed {
                    return None;
                }
            }
            _ => code.push(c),
        }
    }
    Some(code)
}

const COMMON_JS_TOKENS: [&str; 5] = [
    "require(",
    "module.exports",
    "exports.",
    "__dirname",
    "__filename",
];

fn looks_common_js(source: &str) -> bool {
    COMMON_JS_TOKENS.iter().any(|token| source.contains(token))
}

/// Lines that only a module can contain. Checked just for Node versions that cannot tell.
fn has_module_syntax(source: &str) -> bool {
    let code = without_comments_and_strings(source).unwrap_or_else(|| source.to_string());
    // Only `await` can also appear in CommonJS, inside a function this cannot see.
    let may_await = !looks_common_js(&code);
    code.lines().any(|line| {
        let statement = line.trim_start();
        let declares = |keyword: &str| {
            statement.strip_prefix(keyword).is_some_and(|rest| {
                rest.starts_with([' ', '{', '*', '"', '\'']) && !rest.trim_start().starts_with('(')
            })
        };
        let awaits_at_top = may_await
            && !line.starts_with(char::is_whitespace)
            && !line.contains("async")
            && (line.starts_with("await ") || line.contains(" await "));
        declares("import")
            || declares("export")
            || awaits_at_top
            || statement.contains("import.meta")
    })
}

/// Node detects module syntax on its own since 20.19 and 22.7.
fn detects_module_syntax(
    node: &Path,
    env_map: &HashMap<String, String>,
    run: &Arc<ActiveRun>,
) -> bool {
    let limit = Duration::from_secs(5);
    let Ok(out) = run_command_bounded(node, &["--version"], None, env_map, None, limit, Some(run))
    else {
        return true;
    };
    let mut parts = out.stdout.trim().trim_start_matches('v').split('.');
    let mut next = || parts.next().and_then(|part| part.parse::<u32>().ok());
    match (next(), next()) {
        (Some(20), Some(minor)) => minor >= 19,
        (Some(22), Some(minor)) => minor >= 7,
        (Some(major), _) => major > 22,
        _ => true,
    }
}

/// `None` lets Node detect module syntax itself, so no JavaScript parser is needed here.
fn node_module_type(source: &str, file: Option<&Path>) -> Option<&'static str> {
    let extension = file
        .and_then(Path::extension)
        .map(|e| e.to_string_lossy().to_lowercase());
    match extension.as_deref() {
        Some("mjs" | "mts") => return Some("module"),
        Some("cjs" | "cts") => return Some("commonjs"),
        _ => {}
    }
    let manifest = file?
        .ancestors()
        .skip(1)
        .take(MAX_PROJECT_LOOKUP_DEPTH)
        .find(|dir| dir.join("package.json").exists())
        .and_then(read_manifest)?;
    (manifest["type"] == "module" && !looks_common_js(source)).then_some("module")
}

pub(crate) struct BoundedOutput {
    pub(crate) stdout: String,
    pub(crate) stderr: String,
    pub(crate) exit_code: i32,
    pub(crate) timed_out: bool,
    stopped: bool,
    pub(crate) stdout_truncated: bool,
}

impl BoundedOutput {
    /// A run that was stopped before its program started.
    fn stopped() -> Self {
        Self {
            stdout: String::new(),
            stderr: String::new(),
            exit_code: -1,
            timed_out: false,
            stopped: true,
            stdout_truncated: false,
        }
    }
}

pub(crate) fn run_command_bounded(
    bin: &Path,
    args: &[&str],
    cwd: Option<&Path>,
    env_map: &HashMap<String, String>,
    stdin_text: Option<&str>,
    timeout: Duration,
    active: Option<&Arc<ActiveRun>>,
) -> Result<BoundedOutput, String> {
    run_command_bounded_limit(
        bin,
        args,
        cwd,
        env_map,
        stdin_text,
        timeout,
        active,
        MAX_STREAM_BYTES,
    )
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn run_command_bounded_limit(
    bin: &Path,
    args: &[&str],
    cwd: Option<&Path>,
    env_map: &HashMap<String, String>,
    stdin_text: Option<&str>,
    timeout: Duration,
    active: Option<&Arc<ActiveRun>>,
    max_stdout_bytes: usize,
) -> Result<BoundedOutput, String> {
    let mut cmd = Command::new(bin);
    cmd.args(args)
        .env_clear()
        .envs(env_map)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .stdin(if stdin_text.is_some() {
            Stdio::piped()
        } else {
            Stdio::null()
        });
    if let Some(dir) = cwd {
        cmd.current_dir(dir);
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }

    let mut child: Child = cmd.spawn().map_err(|e| e.to_string())?;
    let pid = child.id();
    if let Some(handle) = active {
        *handle.child_pid.lock().expect("child_pid mutex") = Some(pid);
        if handle.cancelled.load(Ordering::SeqCst) {
            let _ = handle.child_pid.lock().expect("child_pid mutex").take();
            kill_process_tree(pid);
        }
    }

    if let Some(input) = stdin_text
        && let Some(mut stdin) = child.stdin.take()
    {
        let owned = input.as_bytes().to_vec();
        thread::spawn(move || {
            let _ = stdin.write_all(&owned);
        });
    }

    let stdout_pipe = child.stdout.take();
    let stderr_pipe = child.stderr.take();
    let stdout = Arc::new(Mutex::new(Captured::default()));
    let stderr = Arc::new(Mutex::new(Captured::default()));
    let (out_sink, err_sink) = (Arc::clone(&stdout), Arc::clone(&stderr));
    let out_thread = thread::spawn(move || read_bounded(stdout_pipe, max_stdout_bytes, &out_sink));
    let err_thread = thread::spawn(move || read_bounded(stderr_pipe, MAX_STREAM_BYTES, &err_sink));

    let end = supervise_child(
        &mut child,
        active.map(|handle| (&*handle.cancelled, &*handle.child_pid)),
        Instant::now() + timeout,
        &[&out_thread, &err_thread],
    );

    let (stdout, stdout_truncated) = stdout.lock().expect("stdout mutex").text();
    let (stderr, _) = stderr.lock().expect("stderr mutex").text();
    Ok(BoundedOutput {
        stdout,
        stderr,
        exit_code: end.exit_code,
        timed_out: end.timed_out,
        stopped: end.stopped,
        stdout_truncated,
    })
}

pub struct ChildEnd {
    pub exit_code: i32,
    pub timed_out: bool,
    pub stopped: bool,
}

/// Wait until the child exits and its pipes close, a stop is requested or the deadline
/// passes. A background process can hold the pipes long after the child itself is gone.
pub fn supervise_child(
    child: &mut Child,
    active: Option<(&AtomicBool, &Mutex<Option<u32>>)>,
    deadline: Instant,
    readers: &[&thread::JoinHandle<()>],
) -> ChildEnd {
    let pid = child.id();
    let drained = || readers.iter().all(|reader| reader.is_finished());
    let is_stopped = || active.is_some_and(|(cancelled, _)| cancelled.load(Ordering::SeqCst));
    // The process id may be reused once the child is reaped, so a later stop must not see it.
    let forget_pid = || {
        if let Some((_, child_pid)) = active {
            *child_pid.lock().expect("child_pid mutex") = None;
        }
    };
    let mut exit_code = None;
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
        let stopped = is_stopped();
        if let Some(code) = exit_code
            && drained()
        {
            return ChildEnd {
                exit_code: if stopped { -1 } else { code },
                timed_out: false,
                stopped,
            };
        }
        if stopped || Instant::now() >= deadline {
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
            return ChildEnd {
                exit_code: -1,
                timed_out: !stopped,
                stopped,
            };
        }
        thread::sleep(Duration::from_millis(15));
    }
}

#[derive(Default)]
struct Captured {
    bytes: Vec<u8>,
    truncated: bool,
}

impl Captured {
    fn text(&self) -> (String, bool) {
        (
            String::from_utf8_lossy(&self.bytes).into_owned(),
            self.truncated,
        )
    }
}

fn read_bounded<R: Read>(pipe: Option<R>, max_bytes: usize, sink: &Mutex<Captured>) {
    let Some(mut reader) = pipe else {
        return;
    };
    let mut chunk = [0u8; 8192];
    while let Ok(n) = reader.read(&mut chunk) {
        if n == 0 {
            break;
        }
        let mut captured = sink.lock().expect("capture mutex");
        let remaining = max_bytes.saturating_sub(captured.bytes.len());
        captured.bytes.extend_from_slice(&chunk[..n.min(remaining)]);
        captured.truncated |= n > remaining;
    }
}

#[cfg(unix)]
fn send_sigkill(target: i32) {
    unsafe extern "C" {
        fn kill(pid: i32, sig: i32) -> i32;
    }
    unsafe {
        let _ = kill(target, 9);
    }
}

/// Kill what is left of a finished child's group. Its own id is not signalled: once the
/// child is reaped, that id can belong to another program.
fn kill_process_group(pid: u32) {
    #[cfg(unix)]
    if let Ok(pgid) = i32::try_from(pid)
        && pgid > 0
    {
        send_sigkill(-pgid);
    }
    #[cfg(not(unix))]
    let _ = pid;
}

pub fn kill_process_tree(pid: u32) {
    #[cfg(unix)]
    {
        kill_process_group(pid);
        if let Ok(pid) = i32::try_from(pid)
            && pid > 0
        {
            send_sigkill(pid);
        }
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

pub(crate) fn create_private_temp_dir(path: &Path) -> Result<(), std::io::Error> {
    fs::create_dir_all(path)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(0o700))?;
    }
    Ok(())
}

fn load_toolchain_prefs(user_data_dir: &Path) -> HashMap<String, PathBuf> {
    let path = user_data_dir.join(TOOLCHAIN_PREFS_FILE);
    let Ok(raw) = fs::read_to_string(path) else {
        return HashMap::new();
    };
    let Ok(Value::Object(obj)) = serde_json::from_str::<Value>(&raw) else {
        return HashMap::new();
    };
    let mut map = HashMap::new();
    for (k, v) in obj {
        if let Some(s) = v.as_str() {
            map.insert(k, PathBuf::from(s));
        }
    }
    map
}

fn save_toolchain_prefs(user_data_dir: &Path, map: &HashMap<String, PathBuf>) -> bool {
    let mut obj = Map::new();
    for (k, v) in map {
        obj.insert(k.clone(), Value::String(v.to_string_lossy().into_owned()));
    }
    let path = user_data_dir.join(TOOLCHAIN_PREFS_FILE);
    serde_json::to_string_pretty(&Value::Object(obj))
        .ok()
        .and_then(|s| {
            crate::ipc::write_private_file_atomic(&path, format!("{s}\n").as_bytes()).ok()
        })
        .is_some()
}

struct TempDirGuard(PathBuf);

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    use crate::fs_ops::NativeDialogBackend;

    fn make_service() -> (RunnerService, PathBuf) {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock")
            .as_nanos();
        let dir = env::temp_dir().join(format!("lingua-runners-{nanos}"));
        fs::create_dir_all(&dir).expect("temp dir");
        let sandbox = Arc::new(FsSandbox::new(&dir));
        let dialogs: Arc<dyn DialogBackend> = Arc::new(NativeDialogBackend::new(None));
        (RunnerService::new(dir.clone(), sandbox, dialogs), dir)
    }

    #[test]
    fn detects_and_runs_installed_node_and_rust_toolchains() {
        let (svc, dir) = make_service();

        // Node is guaranteed installed in this repo dev environment.
        let node_det = svc.handle_invoke("node:detect", &[]).unwrap().unwrap();
        assert_eq!(node_det["installed"], true);
        let node_run = svc
            .handle_invoke(
                "node:run",
                &[json!("console.log('hi-from-node-' + (20 + 22));")],
            )
            .unwrap()
            .unwrap();
        assert_eq!(node_run["kind"], "success");
        assert_eq!(
            node_run["stdout"].as_str().unwrap().trim(),
            "hi-from-node-42"
        );

        // Rustc is guaranteed installed because cargo test is running right now.
        let rust_det = svc.handle_invoke("rust:detect", &[]).unwrap().unwrap();
        assert_eq!(rust_det["installed"], true);
        let rust_run = svc
            .handle_invoke("rust:run", &[json!("fn main() { println!(\"rust-ok\"); }")])
            .unwrap()
            .unwrap();
        assert_eq!(rust_run["kind"], "success", "{rust_run}");
        assert_eq!(rust_run["stdout"].as_str().unwrap().trim(), "rust-ok");

        // rustfmt formats Rust code.
        let formatted = svc
            .handle_invoke("format:rustfmt", &[json!("fn   main(){println!(\"x\");}")])
            .unwrap()
            .unwrap();
        assert_eq!(formatted["available"], true);
        assert_eq!(formatted["success"], true);
        assert!(
            formatted["formatted"]
                .as_str()
                .unwrap()
                .contains("fn main()")
        );

        // typescript:strip returns null so renderer uses esbuild-wasm.
        assert_eq!(
            svc.handle_invoke("typescript:strip", &[json!("const x: number = 1;")])
                .unwrap()
                .unwrap(),
            Value::Null
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn blocks_dangerous_user_env_injection_vars() {
        let mut user = HashMap::new();
        user.insert("MY_SAFE_VAR".to_string(), "ok".to_string());
        user.insert("LD_PRELOAD".to_string(), "/tmp/evil.so".to_string());
        user.insert("LD_AUDIT".to_string(), "/tmp/audit.so".to_string());
        user.insert(
            "DYLD_INSERT_LIBRARIES".to_string(),
            "/tmp/evil.dylib".to_string(),
        );
        user.insert(
            "DYLD_FALLBACK_LIBRARY_PATH".to_string(),
            "/tmp/evil".to_string(),
        );
        user.insert(
            "NODE_OPTIONS".to_string(),
            "--require /tmp/evil.js".to_string(),
        );

        let env_map = build_runner_env(Some(&user), true);
        assert_eq!(env_map.get("MY_SAFE_VAR").map(String::as_str), Some("ok"));
        assert!(!env_map.contains_key("LD_PRELOAD"));
        assert!(!env_map.contains_key("LD_AUDIT"));
        assert!(!env_map.contains_key("DYLD_INSERT_LIBRARIES"));
        assert!(!env_map.contains_key("DYLD_FALLBACK_LIBRARY_PATH"));
        assert!(!env_map.contains_key("NODE_OPTIONS"));
    }

    #[test]
    fn kills_grandchild_process_group_on_timeout_and_allows_system_toolchain_paths() {
        let (svc, dir) = make_service();

        // System paths like /usr/local/go/bin/go are allowed for toolchain binaries,
        // while credential directories remain blocked.
        assert!(!is_blocked_toolchain_path(
            &svc.sandbox,
            Path::new("/usr/local/go/bin/go")
        ));
        let home = crate::fs_permissions::user_home_dir();
        assert!(is_blocked_toolchain_path(
            &svc.sandbox,
            &home.join(".ssh").join("go")
        ));

        // Node script spawning a 30s grandchild holding stdio must still time out promptly (~1s).
        #[cfg(unix)]
        {
            let started = Instant::now();
            let res = svc
                .handle_invoke(
                    "node:run",
                    &[
                        json!("import { spawn } from 'node:child_process'; spawn('sleep', ['30'], { stdio: 'inherit' }); setTimeout(() => {}, 30000);"),
                        json!({ "timeoutMs": 1000 }),
                    ],
                )
                .unwrap()
                .unwrap();
            assert_eq!(res["kind"], "timeout");
            assert!(
                started.elapsed() < Duration::from_secs(5),
                "runner hung waiting on grandchild stdio after timeout"
            );
        }

        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn a_background_child_cannot_outlive_the_deadline_or_a_stop() {
        let shell = |timeout_ms: u64, active: Option<&Arc<ActiveRun>>| {
            let began = Instant::now();
            let out = run_command_bounded(
                Path::new("/bin/sh"),
                &["-c", "echo started; sleep 4 & exit 0"],
                None,
                &HashMap::new(),
                None,
                Duration::from_millis(timeout_ms),
                active,
            )
            .unwrap();
            assert!(
                began.elapsed() < Duration::from_secs(2),
                "{:?}",
                began.elapsed()
            );
            assert_eq!(out.stdout, "started\n");
            out
        };
        let out = shell(400, None);
        assert!(out.timed_out && !out.stopped);

        let handle = Arc::new(ActiveRun::new());
        let stopper = Arc::clone(&handle);
        let stop = thread::spawn(move || {
            thread::sleep(Duration::from_millis(300));
            stopper.stop();
        });
        let out = shell(10_000, Some(&handle));
        assert!(out.stopped && !out.timed_out);
        stop.join().unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn a_stopped_run_is_reported_as_stopped() {
        for _ in 0..5 {
            let handle = Arc::new(ActiveRun::new());
            let stopper = Arc::clone(&handle);
            let stop = thread::spawn(move || {
                thread::sleep(Duration::from_millis(60));
                stopper.stop();
            });
            let out = run_command_bounded(
                Path::new("/bin/sleep"),
                &["5"],
                None,
                &HashMap::new(),
                None,
                Duration::from_secs(10),
                Some(&handle),
            )
            .unwrap();
            assert!(out.stopped);
            stop.join().unwrap();
        }
    }

    #[test]
    fn a_saved_file_runs_from_its_project() {
        let (svc, dir) = make_service();
        let canonical_dir =
            crate::fs_permissions::normalize_lexical_path(&fs::canonicalize(&dir).unwrap());
        let project = canonical_dir.join("project");
        let nested = project.join("src/deep");
        fs::create_dir_all(&nested).unwrap();
        fs::create_dir_all(project.join("node_modules/dep")).unwrap();
        fs::write(project.join("package.json"), r#"{"name":"p"}"#).unwrap();
        fs::write(
            project.join("node_modules/dep/index.js"),
            "module.exports = 'dep-loaded';",
        )
        .unwrap();
        let run = |channel: &str, source: &str, file: PathBuf| {
            svc.handle_invoke(
                channel,
                &[json!(source), json!({ "filePath": file.to_string_lossy() })],
            )
            .unwrap()
            .unwrap()
        };
        let root =
            crate::fs_permissions::normalize_lexical_path(&fs::canonicalize(&project).unwrap());
        if find_executable("node").is_some() {
            let cwd = format!("{}\n", root.display());
            let common = "console.log(process.cwd()); console.log(require('dep'));";
            let cases = [
                (common, "a.js", format!("{cwd}dep-loaded\n")),
                (
                    "import dep from 'dep'; console.log(await dep);",
                    "a.js",
                    "dep-loaded\n".to_string(),
                ),
                (
                    "console.log(typeof require, typeof import.meta.url);",
                    "a.mjs",
                    "undefined string\n".to_string(),
                ),
                (
                    "console.log(typeof require);",
                    "a.cjs",
                    "function\n".to_string(),
                ),
            ];
            for (source, name, expected) in cases {
                let res = run("node:run", source, nested.join(name));
                assert_eq!(res["stdout"], json!(expected), "{name}: {res}");
            }
            let res = run(
                "node:run",
                &format!("console.log(process.cwd());//{}", "x".repeat(5_000)),
                nested.join("a.js"),
            );
            assert_eq!(res["stdout"], json!(cwd), "{res}");

            fs::write(nested.join("package.json"), r#"{"type":"module"}"#).unwrap();
            let res = run(
                "node:run",
                "console.log(typeof require);",
                nested.join("a.js"),
            );
            assert_eq!(res["stdout"], "undefined\n", "{res}");
        }
        if find_executable("ruby").is_some() {
            let res = run("ruby:run", "puts Dir.pwd", nested.join("a.rb"));
            let actual = res["stdout"].as_str().unwrap_or("").trim();
            let actual_norm = crate::fs_permissions::normalize_lexical_path(
                &fs::canonicalize(actual).unwrap_or_else(|_| PathBuf::from(actual)),
            );
            let expected_norm =
                crate::fs_permissions::normalize_lexical_path(&fs::canonicalize(&nested).unwrap());
            assert_eq!(actual_norm, expected_norm, "{res}");
        }
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn an_empty_node_source_succeeds() {
        let (svc, dir) = make_service();
        let res = svc.node_run(&[json!("")]);
        assert_eq!(
            (&res["kind"], &res["exitCode"]),
            (&json!("success"), &json!(0)),
            "{res}"
        );
        let _ = fs::remove_dir_all(&dir);
    }

    /// The stand-in reports a version without syntax detection and prints what it was given.
    #[cfg(unix)]
    #[test]
    fn an_older_node_is_told_that_the_source_is_a_module() {
        use std::os::unix::fs::PermissionsExt;
        let (svc, dir) = make_service();
        let run = |version: &str, source: &str| {
            let node = dir.join("node");
            let script = format!(
                "#!/bin/sh\nif [ \"$1\" = --version ]; then echo {version}; else echo \"$1\"; fi\n"
            );
            fs::write(&node, script).unwrap();
            fs::set_permissions(&node, fs::Permissions::from_mode(0o755)).unwrap();
            let opts = json!({ "userEnv": { "PATH": format!("{}:/bin:/usr/bin", dir.display()) } });
            svc.node_run(&[json!(source), opts])["stdout"]
                .as_str()
                .unwrap()
                .trim()
                .to_string()
        };
        let long = format!("import fs from 'node:fs';//{}", "x".repeat(5_000));
        for source in [
            "import fs from 'node:fs';",
            "export const a = 1;",
            "const a = await b();",
        ] {
            assert_eq!(run("v20.10.0", source), "--input-type=module", "{source}");
            assert_eq!(run("v22.7.0", source), format!("--eval={source}"));
        }
        assert!(run("v18.20.0", &long).ends_with(".mjs"));
        let imports_require = "import { createRequire } from 'module';\nconst fs = createRequire('/')('fs'); require('x');";
        assert_eq!(run("v18.20.0", imports_require), "--input-type=module");
        for common in [
            "const f = async () => { await 1; }; import('fs'); require('fs');",
            "// Callers await this result\nconst fs = require('fs');",
            "// Callers await this result\nconsole.log(1);",
            "/*\nimport x from 'x';\nexport { x };\n*/\nconsole.log(1);",
            "console.log(`\nimport x from 'x';\n`);",
            "console.log('please await \\' await it', \"see import.meta\");",
            "module.exports = (yes) => yes\nconst a = 1 // now await b",
        ] {
            assert_eq!(run("v18.20.0", common), format!("--eval={common}"));
        }
        for regex in ["/[/*]x/", "/`/"] {
            let source = format!("const a = {regex};\nexport const b = 1;");
            assert_eq!(run("v18.20.0", &source), "--input-type=module", "{source}");
        }
        let _ = fs::remove_dir_all(&dir);
    }

    /// Runs in a child process: Windows sets USERPROFILE and no HOME.
    #[test]
    fn the_project_search_stops_at_a_windows_home() {
        const CHILD: &str = "LINGUA_TEST_HOME_FILE";
        if let Ok(file) = env::var(CHILD) {
            let file = PathBuf::from(file);
            assert_eq!(node_project_dir(&file), file.parent().unwrap());
            return;
        }
        let (_, dir) = make_service();
        let scripts = dir.join("home/scripts");
        fs::create_dir_all(&scripts).unwrap();
        fs::create_dir_all(dir.join("home/node_modules")).unwrap();
        let output = Command::new(env::current_exe().unwrap())
            .args([
                "--exact",
                "runners::tests::the_project_search_stops_at_a_windows_home",
            ])
            .env_remove("HOME")
            .env("USERPROFILE", dir.join("home"))
            .env(CHILD, scripts.join("a.js"))
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stdout)
        );
        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn a_stop_during_the_version_check_cancels_the_run() {
        use std::os::unix::fs::PermissionsExt;
        let (svc, dir) = make_service();
        let node = dir.join("node");
        let script = format!(
            "#!/bin/sh\ncd '{}'\nif [ \"$1\" = --version ]; then touch checking; sleep 2; echo v18.0.0; else touch ran; fi\n",
            dir.display()
        );
        fs::write(&node, script).unwrap();
        fs::set_permissions(&node, fs::Permissions::from_mode(0o755)).unwrap();
        let env = json!({ "PATH": format!("{}:/bin:/usr/bin", dir.display()) });
        let args = [
            json!("export const a = 1;"),
            json!({ "runId": "r1", "userEnv": env }),
        ];
        thread::scope(|scope| {
            let run = scope.spawn(|| svc.node_run(&args));
            while !dir.join("checking").exists() {
                thread::sleep(Duration::from_millis(10));
            }
            let stopped = svc.stop_run("node", &[json!("r1")]);
            let result = run.join().unwrap();
            assert_eq!(stopped["stopped"], true);
            assert_eq!(result["kind"], "stopped", "{result}");
        });
        assert!(!dir.join("ran").exists());
        assert!(svc.active_runs.lock().unwrap().is_empty());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn scratchpad_packages_load_unless_a_project_owns_the_file() {
        if find_executable("node").is_none() {
            return;
        }
        let (svc, dir) = make_service();
        let package = dir.join("scratchpad-packages/node_modules/lingua-dep");
        fs::create_dir_all(&package).unwrap();
        fs::write(package.join("package.json"), r#"{"main":"index.js"}"#).unwrap();
        fs::write(package.join("index.js"), "module.exports = 'cached';").unwrap();
        let run = |source: &str, opts: Value| {
            svc.handle_invoke("node:run", &[json!(source), opts])
                .unwrap()
                .unwrap()
        };
        let required = "console.log(require('lingua-dep'))";
        let imported = "import dep from 'lingua-dep'; console.log(dep)";
        // Past the inline limit, the source runs from a staged file.
        let staged = format!("{imported} //{}", "x".repeat(NODE_INLINE_CODE_MAX_BYTES));
        for source in [required, imported, &staged] {
            let out = run(source, json!({}));
            assert_eq!(out["stdout"], "cached\n", "{}", out["stderr"]);
        }
        // The user's own folders stay ahead of the cache.
        let own = [dir.join("own-a"), dir.join("own-b")];
        for folder in &own {
            fs::create_dir_all(folder).unwrap();
        }
        fs::write(own[1].join("mine.js"), "module.exports = 'own';").unwrap();
        let node_path = env::join_paths(&own).unwrap();
        let opts = json!({ "userEnv": { "NODE_PATH": node_path.to_str().unwrap() } });
        let both = run("console.log(require('mine'), require('lingua-dep'))", opts);
        assert_eq!(both["stdout"], "own cached\n", "{}", both["stderr"]);

        let project = dir.join("project");
        fs::create_dir_all(&project).unwrap();
        fs::write(project.join("package.json"), r#"{"name":"owner"}"#).unwrap();
        let file = json!({ "filePath": project.join("a.js") });
        assert_eq!(run(required, file)["kind"], "error");
        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn only_module_runs_load_the_scratchpad_import_hook() {
        use std::os::unix::fs::PermissionsExt;
        let (svc, dir) = make_service();
        fs::create_dir_all(dir.join("scratchpad-packages/node_modules")).unwrap();
        let first_argument = |version: &str, source: &str| {
            let node = dir.join("node");
            let script = format!(
                "#!/bin/sh\nif [ \"$1\" = --version ]; then echo {version}; else echo \"$1\"; fi\n"
            );
            fs::write(&node, script).unwrap();
            fs::set_permissions(&node, fs::Permissions::from_mode(0o755)).unwrap();
            let opts = json!({ "userEnv": { "PATH": format!("{}:/bin:/usr/bin", dir.display()) } });
            let out = svc.node_run(&[json!(source), opts]);
            out["stdout"].as_str().unwrap().trim().to_string()
        };
        for version in ["v18.0.0", "v22.7.0"] {
            assert_eq!(first_argument(version, "f()"), "--eval=f()");
            let hooked = first_argument(version, "import a from 'a';");
            assert!(hooked.starts_with("--import="), "{version}: {hooked}");
        }
        let _ = fs::remove_dir_all(&dir);
    }
}
