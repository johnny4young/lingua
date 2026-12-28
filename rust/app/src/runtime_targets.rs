//! Multi-language execution target resolution, project-root discovery,
//! Capsule source planning, and regression-suite validation/containment.
//! Mirrors `src/cli/runtime/targets.ts`, `src/cli/runtime/regressionTargets.ts`,
//! `src/shared/capsuleRegressionSuite.ts`, `src/shared/nodeSourceMode.ts`,
//! and `src/shared/python/interpreter.ts`.

use std::collections::{HashMap, HashSet};
use std::fs::OpenOptions;
use std::io::{ErrorKind, Read, Write};
use std::path::{Component, Path, PathBuf};
use std::time::Duration;

use serde_json::Value;

use crate::cli::cli_io::resolve_node_path;
use crate::cli::process_probe::capture_probe_stdout;

pub const MAX_REGRESSION_SUITE_BYTES: usize = 4 * 1024 * 1024;
const MAX_REGRESSION_CASES: usize = 20;
const INLINE_SOURCE_MAX_BYTES: usize = if cfg!(windows) { 8 * 1024 } else { 64 * 1024 };
const NODE_ARGV_SHIM: &str = "process.argv.splice(1, 1);\n";

pub const PROJECT_ENTRY_CANDIDATES: &[&str] = &[
    "main.py",
    "app.py",
    "explore.py",
    "src/main.py",
    "app/main.py",
    "main.rb",
    "app.rb",
    "index.js",
    "src/index.js",
    "index.ts",
    "src/index.ts",
];

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum StepKind {
    Prepare,
    Execute,
}

#[derive(Clone, Debug)]
pub struct CliExecutionStep {
    pub command: String,
    pub args: Vec<String>,
    pub kind: StepKind,
    /// True for Node runtime steps (`node`, `node-typescript`, `node-worker`)
    /// where the TS CLI spawns `process.execPath` regardless of child `PATH`.
    pub use_host_node: bool,
    #[cfg_attr(not(windows), expect(dead_code, reason = "Windows cmd.exe shim flag"))]
    pub windows_verbatim_arguments: bool,
}

#[derive(Clone, Debug)]
pub struct CliExecutionPlan {
    pub display_target: String,
    pub runtime: String,
    pub cwd: PathBuf,
    pub steps: Vec<CliExecutionStep>,
    pub cleanup_paths: Vec<PathBuf>,
}

#[derive(Clone, Debug)]
pub struct ExecutionTargetError {
    pub reason: &'static str,
    pub message: String,
}

impl ExecutionTargetError {
    pub fn is_unsupported(&self) -> bool {
        matches!(
            self.reason,
            "unsupported-file-type" | "unsupported-language" | "unsupported-runtime-mode"
        )
    }

    pub fn is_internal(&self) -> bool {
        self.reason == "target-resolution-failed"
    }
}

pub fn language_extensions(language: &str) -> Option<&'static [&'static str]> {
    match language {
        "javascript" => Some(&[".js", ".mjs", ".cjs"]),
        "typescript" => Some(&[".ts", ".mts", ".cts"]),
        "python" => Some(&[".py"]),
        "go" => Some(&[".go"]),
        "rust" => Some(&[".rs"]),
        "ruby" => Some(&[".rb"]),
        "lua" => Some(&[".lua"]),
        _ => None,
    }
}

fn extension_to_language(ext_with_dot: &str) -> Option<&'static str> {
    match ext_with_dot {
        ".js" | ".mjs" | ".cjs" => Some("javascript"),
        ".ts" | ".mts" | ".cts" => Some("typescript"),
        ".py" => Some("python"),
        ".go" => Some("go"),
        ".rs" => Some("rust"),
        ".rb" => Some("ruby"),
        ".lua" => Some("lua"),
        _ => None,
    }
}

fn lowercase_ext_with_dot(path: &Path) -> String {
    let Some(file_name) = path.file_name().and_then(|n| n.to_str()) else {
        return String::new();
    };
    let trimmed = file_name.trim_start_matches('.');
    let Some(dot) = trimmed.rfind('.') else {
        return String::new();
    };
    trimmed[dot..].to_ascii_lowercase()
}

pub fn is_executable_file(path: &Path) -> bool {
    let Ok(meta) = std::fs::metadata(path) else {
        return false;
    };
    if !meta.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::ffi::CString;
        use std::os::unix::ffi::OsStrExt;
        let Ok(c_path) = CString::new(path.as_os_str().as_bytes()) else {
            return false;
        };
        #[expect(unsafe_code, reason = "POSIX access(X_OK) executable check")]
        // SAFETY: `c_path` is a NUL-terminated path passed to POSIX `access(2)`.
        unsafe {
            libc::access(c_path.as_ptr(), libc::X_OK) == 0
        }
    }
    #[cfg(not(unix))]
    {
        true
    }
}

fn env_path_value(env: &HashMap<String, String>) -> Option<&str> {
    env.get("PATH")
        .or_else(|| env.get("Path"))
        .or_else(|| env.get("path"))
        .map(String::as_str)
}

pub fn find_executable_on_path_in_cwd(
    executable: &str,
    env: &HashMap<String, String>,
    cwd: &Path,
    absolute_only: bool,
    windows_extensions: Option<&[&str]>,
) -> Option<PathBuf> {
    let path_value = env_path_value(env)?;
    let delimiter = if cfg!(windows) { ';' } else { ':' };
    let extensions: Vec<String> = if cfg!(windows) {
        if let Some(exts) = windows_extensions {
            exts.iter().map(|s| s.to_ascii_lowercase()).collect()
        } else {
            env.get("PATHEXT")
                .map(String::as_str)
                .unwrap_or(".COM;.EXE;.BAT;.CMD")
                .split(';')
                .filter(|s| !s.is_empty())
                .map(|s| s.to_ascii_lowercase())
                .collect()
        }
    } else {
        vec![String::new()]
    };
    let has_ext = Path::new(executable).extension().is_some();

    for raw_entry in path_value.split(delimiter) {
        let entry = raw_entry.trim().trim_matches('"');
        if entry.is_empty() {
            continue;
        }
        let raw_dir = Path::new(entry);
        if absolute_only && !raw_dir.is_absolute() {
            continue;
        }
        let dir = if raw_dir.is_absolute() {
            raw_dir.to_path_buf()
        } else {
            cwd.join(raw_dir)
        };
        let base = dir.join(executable);
        if cfg!(windows) && !has_ext {
            for ext in &extensions {
                let candidate = PathBuf::from(format!("{}{ext}", base.display()));
                if is_executable_file(&candidate) {
                    return Some(candidate);
                }
            }
        } else if is_executable_file(&base) {
            return Some(base);
        }
    }
    None
}

pub fn find_executable_on_path(
    executable: &str,
    env: &HashMap<String, String>,
    absolute_only: bool,
) -> Option<PathBuf> {
    let cwd = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."));
    find_executable_on_path_in_cwd(executable, env, &cwd, absolute_only, None)
}

fn find_python(start_dir: &Path, env: &HashMap<String, String>) -> String {
    let venv_relatives: &[&str] = if cfg!(windows) {
        &[".venv\\Scripts\\python.exe", "venv\\Scripts\\python.exe"]
    } else {
        &[".venv/bin/python", "venv/bin/python"]
    };

    // 1. Walk up from `start_dir` looking for `.venv` then `venv`.
    let mut current = start_dir.to_path_buf();
    loop {
        for rel in venv_relatives {
            let candidate = current.join(rel);
            if std::fs::metadata(&candidate).is_ok_and(|m| m.is_file()) {
                return candidate.to_string_lossy().into_owned();
            }
        }
        match current.parent() {
            Some(parent) if parent != current => current = parent.to_path_buf(),
            _ => break,
        }
    }

    // 2. Respect explicit `PYTHON` in child env.
    if let Some(py_env) = env.get("PYTHON")
        && !py_env.is_empty()
    {
        return py_env.clone();
    }

    // 3. Probe PATH candidates in platform priority order.
    let candidates: &[&str] = if cfg!(windows) {
        &["python", "py", "python3"]
    } else {
        &["python3", "python"]
    };
    for &name in candidates {
        if find_executable_on_path(name, env, false).is_some() {
            return name.to_string();
        }
    }
    candidates[0].to_string()
}

fn resolve_rust_compiler(env: &HashMap<String, String>, cwd: &Path) -> (String, Vec<String>) {
    let rustc_abs =
        find_executable_on_path_in_cwd("rustc", env, cwd, true, Some(&[".exe", ".com"]));
    let version = rustc_abs
        .as_ref()
        .and_then(|bin| {
            capture_probe_stdout(bin, &["--version"], Some(cwd), env, Duration::from_secs(5))
        })
        .and_then(|(success, stdout)| success.then_some(stdout));
    let edition = rustedition_rs::port::rust_edition_from_probe(version)
        .unwrap_or_else(|_| "2021".to_string());
    let command = rustc_abs
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or_else(|| "rustc".to_string());
    (command, vec!["--edition".to_string(), edition])
}

fn create_temp_dir(prefix: &str) -> Result<PathBuf, std::io::Error> {
    let base = std::env::temp_dir();
    let pid = std::process::id();
    for attempt in 0..64u32 {
        let mut rnd = [0u8; 6];
        let _ = getrandom::getrandom(&mut rnd);
        let hex: String = rnd.iter().map(|b| format!("{b:02x}")).collect();
        let candidate = base.join(format!("{prefix}{pid}-{attempt}-{hex}"));
        #[cfg_attr(not(unix), expect(unused_mut, reason = "the mode is set on unix"))]
        let mut builder = std::fs::DirBuilder::new();
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            builder.mode(0o700);
        }
        match builder.create(&candidate) {
            Ok(()) => return Ok(candidate),
            Err(err) if err.kind() == ErrorKind::AlreadyExists => continue,
            Err(err) => return Err(err),
        }
    }
    Err(std::io::Error::new(
        ErrorKind::AlreadyExists,
        "could not allocate temporary staging directory",
    ))
}

fn write_staged_file(path: &Path, content: &str, private_mode: bool) -> Result<(), std::io::Error> {
    let mut opts = OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    if private_mode {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let _ = private_mode;
    let mut file = opts.open(path)?;
    file.write_all(content.as_bytes())
}

fn single_step(
    display_target: &str,
    runtime: &str,
    cwd: PathBuf,
    command: String,
    args: Vec<String>,
    use_host_node: bool,
) -> CliExecutionPlan {
    CliExecutionPlan {
        display_target: display_target.to_string(),
        runtime: runtime.to_string(),
        cwd,
        steps: vec![CliExecutionStep {
            command,
            args,
            kind: StepKind::Execute,
            use_host_node,
            windows_verbatim_arguments: false,
        }],
        cleanup_paths: Vec::new(),
    }
}

fn plan_file(
    absolute: &Path,
    display_target: &str,
    program_args: &[String],
    env: &HashMap<String, String>,
) -> Result<CliExecutionPlan, ExecutionTargetError> {
    let cwd = absolute
        .parent()
        .unwrap_or_else(|| Path::new("."))
        .to_path_buf();
    let abs_str = absolute.to_string_lossy().into_owned();
    let ext = lowercase_ext_with_dot(absolute);
    let Some(lang) = extension_to_language(&ext) else {
        let shown_ext = if ext.is_empty() { "(none)" } else { &ext };
        return Err(ExecutionTargetError {
            reason: "unsupported-file-type",
            message: format!(
                "Unsupported source extension {shown_ext} for {display_target}. Supported: .js, .mjs, .cjs, .ts, .mts, .cts, .py, .go, .rs, .rb, .lua."
            ),
        });
    };

    match lang {
        "javascript" => {
            let mut args = vec![abs_str];
            args.extend(program_args.iter().cloned());
            Ok(single_step(
                display_target,
                "node",
                cwd,
                "node".to_string(),
                args,
                true,
            ))
        }
        "typescript" => {
            let mut args = vec!["--experimental-strip-types".to_string(), abs_str];
            args.extend(program_args.iter().cloned());
            Ok(single_step(
                display_target,
                "node-typescript",
                cwd,
                "node".to_string(),
                args,
                true,
            ))
        }
        "python" => {
            let py = find_python(&cwd, env);
            let mut args = vec![abs_str];
            args.extend(program_args.iter().cloned());
            Ok(single_step(display_target, "python", cwd, py, args, false))
        }
        "go" => {
            let mut args = vec!["run".to_string(), abs_str];
            args.extend(program_args.iter().cloned());
            Ok(single_step(
                display_target,
                "go",
                cwd,
                "go".to_string(),
                args,
                false,
            ))
        }
        "ruby" => {
            let mut args = vec![abs_str];
            args.extend(program_args.iter().cloned());
            Ok(single_step(
                display_target,
                "ruby",
                cwd,
                "ruby".to_string(),
                args,
                false,
            ))
        }
        "lua" => {
            let mut args = vec![abs_str];
            args.extend(program_args.iter().cloned());
            Ok(single_step(
                display_target,
                "lua",
                cwd,
                "lua".to_string(),
                args,
                false,
            ))
        }
        "rust" => {
            let (rustc_cmd, mut rustc_args) = resolve_rust_compiler(env, &cwd);
            let temp_root =
                create_temp_dir("lingua-cli-rust-").map_err(|err| ExecutionTargetError {
                    reason: "target-resolution-failed",
                    message: format!("Could not prepare Rust build directory: {err}"),
                })?;
            let bin_name = if cfg!(windows) {
                "program.exe"
            } else {
                "program"
            };
            let binary = temp_root.join(bin_name);
            let binary_str = binary.to_string_lossy().into_owned();
            rustc_args.push(abs_str);
            rustc_args.push("-o".to_string());
            rustc_args.push(binary_str.clone());
            Ok(CliExecutionPlan {
                display_target: display_target.to_string(),
                runtime: "rust".to_string(),
                cwd,
                cleanup_paths: vec![temp_root],
                steps: vec![
                    CliExecutionStep {
                        command: rustc_cmd,
                        args: rustc_args,
                        kind: StepKind::Prepare,
                        use_host_node: false,
                        windows_verbatim_arguments: false,
                    },
                    CliExecutionStep {
                        command: binary_str,
                        args: program_args.to_vec(),
                        kind: StepKind::Execute,
                        use_host_node: false,
                        windows_verbatim_arguments: false,
                    },
                ],
            })
        }
        _ => unreachable!(),
    }
}

fn npm_script_step(
    script: &str,
    program_args: &[String],
    env: &HashMap<String, String>,
) -> Result<CliExecutionStep, ExecutionTargetError> {
    let mut npm_args = vec!["run".to_string(), script.to_string(), "--".to_string()];
    npm_args.extend(program_args.iter().cloned());

    #[cfg(windows)]
    {
        for arg in program_args {
            if !windowscmdshim_rs::port::is_cmd_shim_safe_argument(arg.clone()).unwrap_or(false) {
                return Err(ExecutionTargetError {
                    reason: "invalid-program-args",
                    message: "Arguments for an npm script on Windows cannot contain line breaks or NUL bytes.".to_string(),
                });
            }
        }
        let comspec = env.get("COMSPEC").or_else(|| env.get("ComSpec"));
        let npm_cmd = find_executable_on_path("npm.cmd", env, true);
        if let (Some(cs), Some(cmd_path)) = (comspec, npm_cmd)
            && Path::new(cs).is_absolute()
            && let Ok(verbatim) = windowscmdshim_rs::port::cmd_shim_verbatim_args(
                cmd_path.to_string_lossy().into_owned(),
                npm_args.clone(),
            )
        {
            return Ok(CliExecutionStep {
                command: cs.clone(),
                args: verbatim,
                kind: StepKind::Execute,
                use_host_node: false,
                windows_verbatim_arguments: true,
            });
        }
    }
    let _ = env;
    let _ = windowscmdshim_rs::port::is_cmd_shim_safe_argument;

    Ok(CliExecutionStep {
        command: "npm".to_string(),
        args: npm_args,
        kind: StepKind::Execute,
        use_host_node: false,
        windows_verbatim_arguments: false,
    })
}

fn plan_project(
    root: &Path,
    display_target: &str,
    program_args: &[String],
    env: &HashMap<String, String>,
) -> Result<CliExecutionPlan, ExecutionTargetError> {
    let pkg_json = root.join("package.json");
    if pkg_json.exists() {
        let raw = std::fs::read_to_string(&pkg_json).map_err(|err| ExecutionTargetError {
            reason: "invalid-project-manifest",
            message: format!("Could not parse {}: {err}", pkg_json.display()),
        })?;
        let manifest = crate::cli::js_json::parse_js_json_value(&raw).map_err(|detail| {
            ExecutionTargetError {
                reason: "invalid-project-manifest",
                message: format!("Could not parse {}: {detail}", pkg_json.display()),
            }
        })?;
        if let Some(obj) = manifest.as_object() {
            let script = obj
                .get("scripts")
                .and_then(Value::as_object)
                .and_then(|scripts| {
                    if scripts.get("start").and_then(Value::as_str).is_some() {
                        Some("start")
                    } else if scripts.get("dev").and_then(Value::as_str).is_some() {
                        Some("dev")
                    } else {
                        None
                    }
                });
            if let Some(script_name) = script {
                let step = npm_script_step(script_name, program_args, env)?;
                return Ok(CliExecutionPlan {
                    display_target: display_target.to_string(),
                    runtime: format!("npm:{script_name}"),
                    cwd: root.to_path_buf(),
                    steps: vec![step],
                    cleanup_paths: Vec::new(),
                });
            }
            if let Some(main_field) = obj.get("main").and_then(Value::as_str) {
                let main_path = root.join(main_field);
                let normalized = normalize_lexical(&main_path);
                if std::fs::metadata(&normalized).is_ok_and(|m| m.is_file()) {
                    return plan_file(&normalized, display_target, program_args, env);
                }
            }
        }
    }

    if root.join("go.mod").exists() {
        let mut args = vec!["run".to_string(), ".".to_string()];
        args.extend(program_args.iter().cloned());
        return Ok(single_step(
            display_target,
            "go-project",
            root.to_path_buf(),
            "go".to_string(),
            args,
            false,
        ));
    }

    if root.join("Cargo.toml").exists() {
        let mut args = vec!["run".to_string(), "--quiet".to_string(), "--".to_string()];
        args.extend(program_args.iter().cloned());
        return Ok(single_step(
            display_target,
            "cargo",
            root.to_path_buf(),
            "cargo".to_string(),
            args,
            false,
        ));
    }

    for rel in PROJECT_ENTRY_CANDIDATES {
        let entry = root.join(rel);
        if std::fs::metadata(&entry).is_ok_and(|m| m.is_file()) {
            return plan_file(&entry, display_target, program_args, env);
        }
    }

    Err(ExecutionTargetError {
        reason: "no-project-entry",
        message: format!(
            "No executable project entry was found in {display_target}. Supported roots expose package.json scripts.start/scripts.dev, go.mod, Cargo.toml, or one conventional entry: {}. Pass a specific source file when the project uses a framework-specific launcher.",
            PROJECT_ENTRY_CANDIDATES.join(", ")
        ),
    })
}

fn normalize_lexical(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for comp in path.components() {
        match comp {
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            other => out.push(other.as_os_str()),
        }
    }
    out
}

pub fn resolve_execution_target(
    target: &str,
    program_args: &[String],
    env: &HashMap<String, String>,
) -> Result<CliExecutionPlan, ExecutionTargetError> {
    let absolute = resolve_node_path(target).map_err(|err| ExecutionTargetError {
        reason: "target-read-failed",
        message: format!("Could not inspect target {target}: {err}"),
    })?;
    let meta = std::fs::metadata(&absolute).map_err(|err| {
        if err.kind() == ErrorKind::NotFound {
            ExecutionTargetError {
                reason: "target-not-found",
                message: format!("Target was not found: {target}"),
            }
        } else {
            ExecutionTargetError {
                reason: "target-read-failed",
                message: format!("Could not inspect target {target}: {err}"),
            }
        }
    })?;

    if meta.is_file() {
        return plan_file(&absolute, target, program_args, env);
    }
    if meta.is_dir() {
        return plan_project(&absolute, target, program_args, env);
    }
    Err(ExecutionTargetError {
        reason: "unsupported-file-type",
        message: format!("Target must be a regular file or directory: {target}"),
    })
}

// ---------------------------------------------------------------------------
// `sourceRequiresModuleInput` (lexical JS top-level scanner matching Acorn rules)
// ---------------------------------------------------------------------------

#[derive(Clone, Debug, PartialEq, Eq)]
enum JsTokKind {
    Ident(String),
    Punct(String),
    Literal,
    TemplateHead,
    TemplateMid,
    TemplateTail,
}

#[derive(Clone, Debug)]
struct JsTok {
    kind: JsTokKind,
    newline_before: bool,
}

fn can_precede_regex(tokens: &[JsTok], paren_control_stack: &[bool]) -> bool {
    let Some(prev) = tokens.last() else {
        return true;
    };
    match &prev.kind {
        JsTokKind::Literal | JsTokKind::TemplateTail => false,
        JsTokKind::TemplateHead | JsTokKind::TemplateMid => true,
        JsTokKind::Ident(word) => matches!(
            word.as_str(),
            "return"
                | "throw"
                | "case"
                | "typeof"
                | "void"
                | "delete"
                | "in"
                | "of"
                | "instanceof"
                | "new"
                | "yield"
                | "await"
                | "else"
                | "do"
        ),
        JsTokKind::Punct(p) => {
            if p == ")" {
                // `if (...) /re/`, `while (...) /re/`, `for (...) /re/`, `with (...) /re/`
                paren_control_stack.last().copied().unwrap_or(false)
            } else {
                !matches!(p.as_str(), "]" | "++" | "--")
            }
        }
    }
}

fn lex_js_tokens(source: &str) -> Option<Vec<JsTok>> {
    let mut s = source;
    if s.starts_with("#!") {
        if let Some(nl) = s.find('\n') {
            s = &s[nl + 1..];
        } else {
            return Some(Vec::new());
        }
    }
    let bytes = s.as_bytes();
    let len = bytes.len();
    let mut i = 0usize;
    let mut tokens: Vec<JsTok> = Vec::new();
    let mut template_brace_stack: Vec<usize> = Vec::new();
    let mut paren_is_control_stack: Vec<bool> = Vec::new();
    let mut last_closed_paren_was_control = false;
    let mut brace_depth = 0usize;
    let mut paren_depth = 0usize;
    let mut bracket_depth = 0usize;
    let mut saw_newline = false;

    while i < len {
        let b = bytes[i];
        if b == b'\n' || b == b'\r' {
            saw_newline = true;
            i += 1;
            continue;
        }
        if b.is_ascii_whitespace() {
            i += 1;
            continue;
        }
        // Line comment
        if b == b'/' && bytes.get(i + 1) == Some(&b'/') {
            i += 2;
            while i < len && bytes[i] != b'\n' && bytes[i] != b'\r' {
                i += 1;
            }
            continue;
        }
        // Block comment
        if b == b'/' && bytes.get(i + 1) == Some(&b'*') {
            i += 2;
            let mut closed = false;
            while i + 1 < len {
                if bytes[i] == b'\n' || bytes[i] == b'\r' {
                    saw_newline = true;
                }
                if bytes[i] == b'*' && bytes[i + 1] == b'/' {
                    i += 2;
                    closed = true;
                    break;
                }
                i += 1;
            }
            if !closed {
                return None;
            }
            continue;
        }
        let nl = saw_newline;
        saw_newline = false;

        // String literal (including `\\\r\n` and `\\\n` line continuations)
        if b == b'\'' || b == b'"' {
            let quote = b;
            i += 1;
            let mut closed = false;
            while i < len {
                if bytes[i] == b'\\' {
                    if bytes.get(i + 1) == Some(&b'\r') && bytes.get(i + 2) == Some(&b'\n') {
                        i += 3;
                    } else {
                        i += 2;
                    }
                    continue;
                }
                if bytes[i] == quote {
                    i += 1;
                    closed = true;
                    break;
                }
                if bytes[i] == b'\n' || bytes[i] == b'\r' {
                    return None;
                }
                i += 1;
            }
            if !closed {
                return None;
            }
            tokens.push(JsTok {
                kind: JsTokKind::Literal,
                newline_before: nl,
            });
            continue;
        }
        // Template literal start or continuation after `${...}`
        if b == b'`' || (b == b'}' && template_brace_stack.last().copied() == Some(brace_depth)) {
            let continuing = b == b'}';
            if continuing {
                template_brace_stack.pop();
                brace_depth = brace_depth.checked_sub(1)?;
            }
            i += 1;
            let mut closed = false;
            while i < len {
                if bytes[i] == b'\\' {
                    if bytes.get(i + 1) == Some(&b'\r') && bytes.get(i + 2) == Some(&b'\n') {
                        i += 3;
                    } else {
                        i += 2;
                    }
                    continue;
                }
                if bytes[i] == b'`' {
                    i += 1;
                    closed = true;
                    tokens.push(JsTok {
                        kind: if continuing {
                            JsTokKind::TemplateTail
                        } else {
                            JsTokKind::Literal
                        },
                        newline_before: nl,
                    });
                    break;
                }
                if bytes[i] == b'$' && bytes.get(i + 1) == Some(&b'{') {
                    i += 2;
                    brace_depth += 1;
                    template_brace_stack.push(brace_depth);
                    tokens.push(JsTok {
                        kind: if continuing {
                            JsTokKind::TemplateMid
                        } else {
                            JsTokKind::TemplateHead
                        },
                        newline_before: nl,
                    });
                    closed = true;
                    break;
                }
                i += 1;
            }
            if !closed {
                return None;
            }
            continue;
        }
        // Regex literal
        if b == b'/' && can_precede_regex(&tokens, &[last_closed_paren_was_control]) {
            i += 1;
            let mut in_class = false;
            let mut closed = false;
            while i < len {
                if bytes[i] == b'\\' {
                    i += 2;
                    continue;
                }
                if bytes[i] == b'[' {
                    in_class = true;
                } else if bytes[i] == b']' {
                    in_class = false;
                } else if bytes[i] == b'/' && !in_class {
                    i += 1;
                    while i < len && bytes[i].is_ascii_alphabetic() {
                        i += 1;
                    }
                    closed = true;
                    break;
                } else if bytes[i] == b'\n' || bytes[i] == b'\r' {
                    return None;
                }
                i += 1;
            }
            if !closed {
                return None;
            }
            tokens.push(JsTok {
                kind: JsTokKind::Literal,
                newline_before: nl,
            });
            continue;
        }
        // Numbers
        if b.is_ascii_digit() {
            while i < len
                && (bytes[i].is_ascii_alphanumeric() || bytes[i] == b'_' || bytes[i] == b'.')
            {
                i += 1;
            }
            tokens.push(JsTok {
                kind: JsTokKind::Literal,
                newline_before: nl,
            });
            continue;
        }
        // Identifiers
        let ch = s[i..].chars().next()?;
        if ch.is_alphabetic() || ch == '_' || ch == '$' {
            let start = i;
            i += ch.len_utf8();
            while i < len {
                let c = s[i..].chars().next()?;
                if c.is_alphanumeric() || c == '_' || c == '$' {
                    i += c.len_utf8();
                } else {
                    break;
                }
            }
            tokens.push(JsTok {
                kind: JsTokKind::Ident(s[start..i].to_string()),
                newline_before: nl,
            });
            continue;
        }
        if b == b'=' && bytes.get(i + 1) == Some(&b'>') {
            tokens.push(JsTok {
                kind: JsTokKind::Punct("=>".to_string()),
                newline_before: nl,
            });
            i += 2;
            continue;
        }
        if (b == b'+' && bytes.get(i + 1) == Some(&b'+'))
            || (b == b'-' && bytes.get(i + 1) == Some(&b'-'))
        {
            tokens.push(JsTok {
                kind: JsTokKind::Punct(s[i..i + 2].to_string()),
                newline_before: nl,
            });
            i += 2;
            continue;
        }
        match b {
            b'{' => brace_depth += 1,
            b'}' => brace_depth = brace_depth.checked_sub(1)?,
            b'(' => {
                let is_ctrl = matches!(
                    tokens.last().map(|t| &t.kind),
                    Some(JsTokKind::Ident(w)) if matches!(w.as_str(), "if" | "while" | "for" | "with")
                );
                paren_is_control_stack.push(is_ctrl);
                paren_depth += 1;
            }
            b')' => {
                paren_depth = paren_depth.checked_sub(1)?;
                last_closed_paren_was_control = paren_is_control_stack.pop().unwrap_or(false);
            }
            b'[' => bracket_depth += 1,
            b']' => bracket_depth = bracket_depth.checked_sub(1)?,
            _ => {}
        }
        tokens.push(JsTok {
            kind: JsTokKind::Punct(ch.to_string()),
            newline_before: nl,
        });
        i += ch.len_utf8();
    }

    if brace_depth != 0
        || paren_depth != 0
        || bracket_depth != 0
        || !template_brace_stack.is_empty()
    {
        return None;
    }
    Some(tokens)
}

fn is_punct(tok: Option<&JsTok>, s: &str) -> bool {
    matches!(tok.map(|t| &t.kind), Some(JsTokKind::Punct(p)) if p == s)
}

fn is_ident(tok: Option<&JsTok>, s: &str) -> bool {
    matches!(tok.map(|t| &t.kind), Some(JsTokKind::Ident(w)) if w == s)
}

fn skip_balanced(tokens: &[JsTok], start: usize, open: &str, close: &str) -> Option<usize> {
    if !is_punct(tokens.get(start), open) {
        return None;
    }
    let mut depth = 0usize;
    for (idx, tok) in tokens.iter().enumerate().skip(start) {
        if is_punct(Some(tok), open) {
            depth += 1;
        } else if is_punct(Some(tok), close) {
            depth -= 1;
            if depth == 0 {
                return Some(idx + 1);
            }
        }
    }
    None
}

fn is_binary_continuation(tok: &JsTok) -> bool {
    match &tok.kind {
        JsTokKind::Punct(p) => matches!(
            p.as_str(),
            "+" | "-" | "*" | "/" | "%" | "&" | "|" | "^" | "?" | ":" | "." | "=" | "<" | ">"
        ),
        JsTokKind::Ident(w) => matches!(w.as_str(), "in" | "instanceof"),
        _ => false,
    }
}

/// What encloses a token, which decides whether `name(...) { ... }` is a method.
#[derive(Clone, Copy, PartialEq)]
enum Enclosing {
    Members,
    Block,
    Expression,
}

/// Index of the `{` that opens the body of the class at `class_idx`.
fn class_body_start(tokens: &[JsTok], class_idx: usize) -> Option<usize> {
    let mut idx = class_idx + 1;
    while idx < tokens.len() {
        if is_punct(tokens.get(idx), "{") {
            return Some(idx);
        }
        idx = skip_balanced(tokens, idx, "(", ")")
            .or_else(|| skip_balanced(tokens, idx, "[", "]"))
            .unwrap_or(idx + 1);
    }
    None
}

/// Whether the `:` at `colon` in a statement list ends a label or a `case`, so a
/// `{` after it is a block. The only other colon there closes a ternary `?`.
fn colon_ends_label(tokens: &[JsTok], colon: usize) -> bool {
    let mut open_colons = 1usize;
    let mut depth = 0usize;
    let mut idx = colon;
    while idx > 0 {
        idx -= 1;
        let JsTokKind::Punct(p) = &tokens[idx].kind else {
            continue;
        };
        match p.as_str() {
            ")" | "]" | "}" => depth += 1,
            "(" | "[" | "{" if depth == 0 => return true,
            "(" | "[" | "{" => depth -= 1,
            _ if depth > 0 => {}
            ":" => open_colons += 1,
            "?" if idx > 0 && is_punct(tokens.get(idx - 1), "?") => idx -= 1,
            "?" if is_optional_chain(tokens, idx) => {}
            "?" => {
                open_colons -= 1;
                if open_colons == 0 {
                    return false;
                }
            }
            _ => {}
        }
    }
    true
}

/// Whether the `?` at `idx` starts `?.`; before a digit, `?.5` is a ternary.
fn is_optional_chain(tokens: &[JsTok], idx: usize) -> bool {
    is_punct(tokens.get(idx + 1), ".")
        && !matches!(
            tokens.get(idx + 2).map(|t| &t.kind),
            Some(JsTokKind::Literal)
        )
}

/// Whether the `{` at `idx` opens an object literal rather than a block.
fn opens_object_literal(tokens: &[JsTok], idx: usize, enclosing: Option<Enclosing>) -> bool {
    let Some(prev) = idx.checked_sub(1).map(|p| &tokens[p]) else {
        return false;
    };
    match &prev.kind {
        JsTokKind::Punct(p) if p == ":" => {
            matches!(enclosing, Some(Enclosing::Members | Enclosing::Expression))
                || !colon_ends_label(tokens, idx - 1)
        }
        JsTokKind::Punct(p) => !matches!(p.as_str(), ")" | "]" | "}" | ";" | "{" | "=>"),
        JsTokKind::Ident(word) => matches!(
            word.as_str(),
            "return"
                | "throw"
                | "typeof"
                | "void"
                | "delete"
                | "new"
                | "in"
                | "of"
                | "await"
                | "yield"
                | "extends"
                | "case"
        ),
        JsTokKind::TemplateHead | JsTokKind::TemplateMid => true,
        JsTokKind::Literal | JsTokKind::TemplateTail => false,
    }
}

/// End of the method whose name starts at `idx` inside a class or object body.
/// Any keyword, string, number or computed key is a valid method name there.
fn method_end(tokens: &[JsTok], idx: usize) -> Option<usize> {
    let starts_member = match idx.checked_sub(1).map(|p| &tokens[p].kind) {
        Some(JsTokKind::Punct(p)) => matches!(p.as_str(), "{" | "}" | "," | ";" | "*" | "#"),
        Some(JsTokKind::Ident(word)) => {
            matches!(word.as_str(), "async" | "get" | "set" | "static")
                || tokens[idx].newline_before
        }
        _ => tokens[idx].newline_before,
    };
    if !starts_member {
        return None;
    }
    let after_name = match &tokens[idx].kind {
        JsTokKind::Ident(_) | JsTokKind::Literal => idx + 1,
        JsTokKind::Punct(_) => {
            let end = skip_balanced(tokens, idx, "[", "]")?;
            // A computed key runs outside the method, so its `await` still counts.
            if tokens[idx..end].iter().any(|t| is_ident(Some(t), "await")) {
                return None;
            }
            end
        }
        _ => return None,
    };
    let after_params = skip_balanced(tokens, after_name, "(", ")")?;
    skip_balanced(tokens, after_params, "{", "}")
}

fn is_control_keyword(word: &str) -> bool {
    matches!(
        word,
        "if" | "for"
            | "while"
            | "switch"
            | "with"
            | "catch"
            | "function"
            | "return"
            | "throw"
            | "await"
            | "yield"
            | "typeof"
            | "void"
            | "delete"
            | "new"
            | "in"
            | "of"
    )
}

/// Syntax-aware JS top-level module detector mirroring `sourceRequiresModuleInput`
/// (`src/shared/nodeSourceMode.ts`).
pub fn source_requires_module_input(source: &str) -> bool {
    let Some(tokens) = lex_js_tokens(source) else {
        return false;
    };
    // Reject obvious invalid syntax like `const broken = ;`, TS type annotations,
    // or `const/let/var await = ...` (which throws in module mode).
    for (idx, tok) in tokens.iter().enumerate() {
        if is_punct(Some(tok), "=") && is_punct(tokens.get(idx + 1), ";") {
            return false;
        }
        if let JsTokKind::Ident(kw) = &tok.kind
            && matches!(kw.as_str(), "const" | "let" | "var")
        {
            if is_ident(tokens.get(idx + 1), "await") {
                return false;
            }
            if matches!(
                tokens.get(idx + 1).map(|t| &t.kind),
                Some(JsTokKind::Ident(_))
            ) && is_punct(tokens.get(idx + 2), ":")
            {
                return false;
            }
        }
        if is_ident(Some(tok), "function") && is_ident(tokens.get(idx + 1), "await") {
            return false;
        }
    }

    let mut i = 0usize;
    let len = tokens.len();
    let mut enclosing: Vec<Enclosing> = Vec::new();
    let mut class_bodies: HashSet<usize> = HashSet::new();
    while i < len {
        if enclosing.last() == Some(&Enclosing::Members)
            && let Some(end) = method_end(&tokens, i)
        {
            i = end;
            continue;
        }
        match &tokens[i].kind {
            JsTokKind::Ident(word)
                // Anything else after `class` makes it a key or a member name.
                if word == "class"
                    && !is_punct(i.checked_sub(1).and_then(|p| tokens.get(p)), ".")
                    && (is_punct(tokens.get(i + 1), "{")
                        || matches!(
                            tokens.get(i + 1).map(|t| &t.kind),
                            Some(JsTokKind::Ident(_))
                        )) =>
            {
                class_bodies.extend(class_body_start(&tokens, i));
            }
            JsTokKind::Punct(p) => match p.as_str() {
                "{" => enclosing.push(
                    if class_bodies.contains(&i)
                        || opens_object_literal(&tokens, i, enclosing.last().copied())
                    {
                        Enclosing::Members
                    } else {
                        Enclosing::Block
                    },
                ),
                "(" | "[" => enclosing.push(Enclosing::Expression),
                "}" | ")" | "]" => {
                    enclosing.pop();
                }
                _ => {}
            },
            JsTokKind::TemplateHead => enclosing.push(Enclosing::Expression),
            JsTokKind::TemplateTail => {
                enclosing.pop();
            }
            _ => {}
        }
        // Skip function declarations/expressions and their bodies.
        if is_ident(Some(&tokens[i]), "function") {
            let mut j = i + 1;
            if is_punct(tokens.get(j), "*") {
                j += 1;
            }
            if matches!(tokens.get(j).map(|t| &t.kind), Some(JsTokKind::Ident(_))) {
                j += 1;
            }
            if let Some(after_params) = skip_balanced(&tokens, j, "(", ")")
                && let Some(after_body) = skip_balanced(&tokens, after_params, "{", "}")
            {
                i = after_body;
                continue;
            }
        }
        // Skip object/class method definitions: `name(...) { ... }` (excluding control keywords).
        if let JsTokKind::Ident(ref name) = tokens[i].kind
            && !is_control_keyword(name)
            && is_punct(tokens.get(i + 1), "(")
            && let Some(after_params) = skip_balanced(&tokens, i + 1, "(", ")")
            && is_punct(tokens.get(after_params), "{")
            && let Some(after_body) = skip_balanced(&tokens, after_params, "{", "}")
        {
            i = after_body;
            continue;
        }
        // Skip arrow function bodies (`=> { ... }` or `=> expr`).
        if is_punct(Some(&tokens[i]), "=>") {
            if let Some(after_body) = skip_balanced(&tokens, i + 1, "{", "}") {
                i = after_body;
                continue;
            }
            // Concise arrow body: skip expression, handling template `${...}` and ASI newlines.
            let mut j = i + 1;
            let mut nest = 0usize;
            while j < len {
                if nest == 0
                    && j > i + 1
                    && tokens[j].newline_before
                    && !is_binary_continuation(&tokens[j])
                {
                    // Check previous token wasn't a trailing binary operator.
                    if !is_binary_continuation(&tokens[j - 1]) {
                        break;
                    }
                }
                match &tokens[j].kind {
                    JsTokKind::Punct(p) if matches!(p.as_str(), "(" | "[" | "{") => nest += 1,
                    JsTokKind::TemplateHead => nest += 1,
                    JsTokKind::TemplateMid => {}
                    JsTokKind::TemplateTail => {
                        nest = nest.saturating_sub(1);
                    }
                    JsTokKind::Punct(p) if matches!(p.as_str(), ")" | "]" | "}") => {
                        if nest == 0 {
                            break;
                        }
                        nest -= 1;
                    }
                    JsTokKind::Punct(p) if nest == 0 && matches!(p.as_str(), ";" | ",") => break,
                    _ => {}
                }
                j += 1;
            }
            i = j;
            continue;
        }

        let prev = if i > 0 { Some(&tokens[i - 1]) } else { None };
        let is_prop_access = is_punct(prev, ".");
        let is_obj_key = is_punct(tokens.get(i + 1), ":");
        let at_stmt_start = prev.is_none()
            || tokens[i].newline_before
            || is_punct(prev, ";")
            || is_punct(prev, "}");

        if !is_prop_access
            && !is_obj_key
            && let JsTokKind::Ident(word) = &tokens[i].kind
        {
            match word.as_str() {
                "export" if at_stmt_start => return true,
                "import" => {
                    if is_punct(tokens.get(i + 1), ".") && is_ident(tokens.get(i + 2), "meta") {
                        return true;
                    }
                    if at_stmt_start
                        && !is_punct(tokens.get(i + 1), "(")
                        && !is_punct(tokens.get(i + 1), ".")
                    {
                        return true;
                    }
                }
                "await" => return true,
                _ => {}
            }
        }
        i += 1;
    }
    false
}

// ---------------------------------------------------------------------------
// Capsule source execution planner
// ---------------------------------------------------------------------------

struct ScriptSourceSpec<'a> {
    display_target: &'a str,
    runtime: &'a str,
    cwd: PathBuf,
    command: String,
    use_host_node: bool,
    source: &'a str,
    program_args: &'a [String],
    inline_args: Option<Vec<String>>,
    filename: &'a str,
    staged_builder: Option<fn(&str, &Path) -> Vec<String>>,
    extra_files: &'a [(&'a str, &'a str)],
}

fn plan_script_source(
    spec: ScriptSourceSpec<'_>,
) -> Result<CliExecutionPlan, ExecutionTargetError> {
    let ScriptSourceSpec {
        display_target,
        runtime,
        cwd,
        command,
        use_host_node,
        source,
        program_args,
        inline_args,
        filename,
        staged_builder,
        extra_files,
    } = spec;
    if let Some(mut args) = inline_args
        && source.len() <= INLINE_SOURCE_MAX_BYTES
    {
        args.extend(program_args.iter().cloned());
        return Ok(single_step(
            display_target,
            runtime,
            cwd,
            command,
            args,
            use_host_node,
        ));
    }

    let temp_root = create_temp_dir("lingua-cli-source-").map_err(|err| ExecutionTargetError {
        reason: "target-resolution-failed",
        message: format!("Could not stage script source: {err}"),
    })?;
    let entry = temp_root.join(filename);
    if let Err(err) = write_staged_file(&entry, source, false) {
        let _ = std::fs::remove_dir_all(&temp_root);
        return Err(ExecutionTargetError {
            reason: "target-resolution-failed",
            message: format!("Could not write staged script source: {err}"),
        });
    }
    for &(name, content) in extra_files {
        if let Err(err) = write_staged_file(&temp_root.join(name), content, false) {
            let _ = std::fs::remove_dir_all(&temp_root);
            return Err(ExecutionTargetError {
                reason: "target-resolution-failed",
                message: format!("Could not write staged helper file: {err}"),
            });
        }
    }
    let entry_str = entry.to_string_lossy().into_owned();
    let mut args = match staged_builder {
        Some(builder) => builder(&entry_str, &temp_root),
        None => vec![entry_str],
    };
    args.extend(program_args.iter().cloned());
    Ok(CliExecutionPlan {
        display_target: display_target.to_string(),
        runtime: runtime.to_string(),
        cwd,
        cleanup_paths: vec![temp_root],
        steps: vec![CliExecutionStep {
            command,
            args,
            kind: StepKind::Execute,
            use_host_node,
            windows_verbatim_arguments: false,
        }],
    })
}

fn staged_js_args(entry: &str, root: &Path) -> Vec<String> {
    vec![
        "--require".to_string(),
        root.join("argv-shim.cjs").to_string_lossy().into_owned(),
        entry.to_string(),
    ]
}

fn staged_ts_args(entry: &str, root: &Path) -> Vec<String> {
    vec![
        "--experimental-strip-types".to_string(),
        "--require".to_string(),
        root.join("argv-shim.cjs").to_string_lossy().into_owned(),
        entry.to_string(),
    ]
}

fn plan_javascript_capsule(
    display_target: &str,
    cwd: PathBuf,
    runtime_mode: &str,
    source: &str,
    program_args: &[String],
    typescript: bool,
) -> Result<CliExecutionPlan, ExecutionTargetError> {
    let worker = runtime_mode == "worker";
    if !worker && runtime_mode != "node" {
        let lang_name = if typescript {
            "TypeScript"
        } else {
            "JavaScript"
        };
        let mode_json =
            serde_json::to_string(runtime_mode).unwrap_or_else(|_| format!("\"{runtime_mode}\""));
        return Err(ExecutionTargetError {
            reason: "unsupported-runtime-mode",
            message: format!(
                "Capsule runtime mode {mode_json} is not replayable by the CLI for {lang_name}; supported modes are worker and node."
            ),
        });
    }

    let effective_source = if worker {
        format!(
            "(async () => {{\n{source}\n}})().catch(error => {{\n  console.error(error instanceof Error ? error.stack : String(error));\n  process.exitCode = 1;\n}});"
        )
    } else {
        source.to_string()
    };

    let detect_ts = typescript && !worker;
    let is_module = !worker && !typescript && source_requires_module_input(source);
    let mut inline = Vec::new();
    if typescript {
        inline.push("--experimental-strip-types".to_string());
    }
    if !detect_ts {
        let kind = if is_module { "module" } else { "commonjs" };
        let ts_suffix = if typescript { "-typescript" } else { "" };
        inline.push(format!("--input-type={kind}{ts_suffix}"));
    }
    inline.push("-e".to_string());
    inline.push(effective_source.clone());
    inline.push("--".to_string());

    let ext = if detect_ts {
        ".ts"
    } else if is_module {
        if typescript { ".mts" } else { ".mjs" }
    } else if typescript {
        ".cts"
    } else {
        ".cjs"
    };
    let runtime = format!(
        "node{}{}",
        if typescript { "-typescript" } else { "" },
        if worker { "-worker" } else { "" }
    );
    let filename = format!("entry{ext}");
    plan_script_source(ScriptSourceSpec {
        display_target,
        runtime: &runtime,
        cwd,
        command: "node".to_string(),
        use_host_node: true,
        source: &effective_source,
        program_args,
        inline_args: Some(inline),
        filename: &filename,
        staged_builder: Some(if typescript {
            staged_ts_args
        } else {
            staged_js_args
        }),
        extra_files: &[("argv-shim.cjs", NODE_ARGV_SHIM)],
    })
}

fn stage_compiled_source(
    display_target: &str,
    language: &str,
    filename: &str,
    source: &str,
    program_args: &[String],
    env: &HashMap<String, String>,
) -> Result<CliExecutionPlan, ExecutionTargetError> {
    let temp_root = create_temp_dir(&format!("lingua-cli-{language}-")).map_err(|err| {
        ExecutionTargetError {
            reason: "target-resolution-failed",
            message: format!("Could not stage {language} source: {err}"),
        }
    })?;
    let source_path = temp_root.join(filename);
    if let Err(err) = write_staged_file(&source_path, source, true) {
        let _ = std::fs::remove_dir_all(&temp_root);
        return Err(ExecutionTargetError {
            reason: "target-resolution-failed",
            message: format!("Could not write staged {language} source: {err}"),
        });
    }
    let source_str = source_path.to_string_lossy().into_owned();
    if language == "go" {
        let mut args = vec!["run".to_string(), source_str];
        args.extend(program_args.iter().cloned());
        return Ok(CliExecutionPlan {
            display_target: display_target.to_string(),
            runtime: "go".to_string(),
            cwd: temp_root.clone(),
            cleanup_paths: vec![temp_root],
            steps: vec![CliExecutionStep {
                command: "go".to_string(),
                args,
                kind: StepKind::Execute,
                use_host_node: false,
                windows_verbatim_arguments: false,
            }],
        });
    }

    let tmp_dir = std::env::temp_dir();
    let (rustc_cmd, mut rustc_args) = resolve_rust_compiler(env, &tmp_dir);
    let bin_name = if cfg!(windows) {
        "program.exe"
    } else {
        "program"
    };
    let binary = temp_root.join(bin_name);
    let binary_str = binary.to_string_lossy().into_owned();
    rustc_args.push(source_str);
    rustc_args.push("-o".to_string());
    rustc_args.push(binary_str.clone());
    Ok(CliExecutionPlan {
        display_target: display_target.to_string(),
        runtime: "rust".to_string(),
        cwd: temp_root.clone(),
        cleanup_paths: vec![temp_root],
        steps: vec![
            CliExecutionStep {
                command: rustc_cmd,
                args: rustc_args,
                kind: StepKind::Prepare,
                use_host_node: false,
                windows_verbatim_arguments: false,
            },
            CliExecutionStep {
                command: binary_str,
                args: program_args.to_vec(),
                kind: StepKind::Execute,
                use_host_node: false,
                windows_verbatim_arguments: false,
            },
        ],
    })
}

pub fn resolve_capsule_source(
    language: &str,
    runtime_mode: &str,
    source: &str,
    capsule_id: &str,
    program_args: &[String],
    env: &HashMap<String, String>,
) -> Result<CliExecutionPlan, ExecutionTargetError> {
    if runtime_mode == "browser-preview" {
        return Err(ExecutionTargetError {
            reason: "unsupported-runtime-mode",
            message:
                "Browser-preview Capsules require a DOM and cannot replay in the headless CLI."
                    .to_string(),
        });
    }
    let display_target = format!("capsule:{capsule_id}");
    let cwd = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."));

    match language {
        "javascript" => plan_javascript_capsule(
            &display_target,
            cwd,
            runtime_mode,
            source,
            program_args,
            false,
        ),
        "typescript" => plan_javascript_capsule(
            &display_target,
            cwd,
            runtime_mode,
            source,
            program_args,
            true,
        ),
        "python" => {
            let py = find_python(&cwd, env);
            plan_script_source(ScriptSourceSpec {
                display_target: &display_target,
                runtime: "python",
                cwd,
                command: py,
                use_host_node: false,
                source,
                program_args,
                inline_args: Some(vec!["-c".to_string(), source.to_string()]),
                filename: "main.py",
                staged_builder: None,
                extra_files: &[],
            })
        }
        "ruby" => plan_script_source(ScriptSourceSpec {
            display_target: &display_target,
            runtime: "ruby",
            cwd,
            command: "ruby".to_string(),
            use_host_node: false,
            source,
            program_args,
            inline_args: Some(vec!["-e".to_string(), source.to_string(), "--".to_string()]),
            filename: "main.rb",
            staged_builder: None,
            extra_files: &[],
        }),
        "lua" => {
            let inline_args = if program_args.is_empty() {
                Some(vec!["-e".to_string(), source.to_string()])
            } else {
                None
            };
            plan_script_source(ScriptSourceSpec {
                display_target: &display_target,
                runtime: "lua",
                cwd,
                command: "lua".to_string(),
                use_host_node: false,
                source,
                program_args,
                inline_args,
                filename: "main.lua",
                staged_builder: None,
                extra_files: &[],
            })
        }
        "go" => stage_compiled_source(&display_target, "go", "main.go", source, program_args, env),
        "rust" => stage_compiled_source(
            &display_target,
            "rust",
            "main.rs",
            source,
            program_args,
            env,
        ),
        other => Err(ExecutionTargetError {
            reason: "unsupported-language",
            message: format!(
                "Capsule language {} is not executable by the CLI.",
                serde_json::to_string(other).unwrap_or_else(|_| format!("\"{other}\""))
            ),
        }),
    }
}

// ---------------------------------------------------------------------------
// Regression suite & target containment (`capsuleRegressionSuite.ts` + `regressionTargets.ts`)
// ---------------------------------------------------------------------------

pub fn is_regression_target(target: &str) -> bool {
    let utf16_len = target.encode_utf16().count();
    if utf16_len == 0 || utf16_len > 4096 {
        return false;
    }
    if target.chars().any(|ch| (ch as u32) < 32) {
        return false;
    }
    let bytes = target.as_bytes();
    if bytes[0] == b'/' || bytes[0] == b'\\' {
        return false;
    }
    if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
        return false;
    }
    !target
        .split(['/', '\\'])
        .any(|part| part.is_empty() || part == "." || part == "..")
}

pub fn read_bounded_utf8_file(path: &Path, limit: usize) -> Result<String, &'static str> {
    let mut file = std::fs::File::open(path).map_err(|_| "read-failed")?;
    let mut out = Vec::new();
    let mut buf = [0u8; 8192];
    loop {
        match file.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => {
                if out.len().saturating_add(n) > limit {
                    return Err("suite-too-large");
                }
                out.extend_from_slice(&buf[..n]);
            }
            Err(err) if err.kind() == ErrorKind::Interrupted => continue,
            Err(_) => return Err("read-failed"),
        }
    }
    let text = String::from_utf8(out).map_err(|_| "invalid-utf8")?;
    // Match `new TextDecoder('utf-8', { fatal: true })` default `ignoreBOM: false`.
    if let Some(stripped) = text.strip_prefix('\u{FEFF}') {
        Ok(stripped.to_string())
    } else {
        Ok(text)
    }
}

pub fn read_regression_target(
    root: &Path,
    target: &str,
    language: &str,
    limit: usize,
) -> Result<String, String> {
    if !is_regression_target(target) {
        return Err("Target must be a relative path without traversal.".to_string());
    }
    let base =
        std::fs::canonicalize(root).map_err(|_| "Could not resolve the suite root.".to_string())?;
    let normalized_rel = target.replace('\\', "/");
    let candidate = base.join(&normalized_rel);
    let actual = std::fs::canonicalize(&candidate)
        .map_err(|_| "Target was not found or could not be read.".to_string())?;
    let Ok(rel) = actual.strip_prefix(&base) else {
        return Err("Target escapes the authorized suite root.".to_string());
    };
    if rel.as_os_str().is_empty() {
        return Err("Target escapes the authorized suite root.".to_string());
    }
    let is_regular = std::fs::metadata(&actual).is_ok_and(|m| m.is_file());
    let ext = lowercase_ext_with_dot(&actual);
    let ext_ok = language_extensions(language).is_some_and(|exts| exts.contains(&ext.as_str()));
    if !is_regular || !ext_ok {
        return Err(
            "Target must be a regular file compatible with the baseline language.".to_string(),
        );
    }
    read_bounded_utf8_file(&actual, limit)
        .map_err(|_| "Target is too large or is not valid UTF-8 text.".to_string())
}

pub struct RegressionSuiteCase {
    pub id: String,
    pub name: String,
    pub target: String,
    pub baseline: Value,
}

fn valid_case_id(id: &str) -> bool {
    let bytes = id.as_bytes();
    if bytes.is_empty() || bytes.len() > 64 {
        return false;
    }
    bytes[0].is_ascii_alphanumeric()
        && bytes[1..]
            .iter()
            .all(|&b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

pub fn parse_capsule_regression_suite(
    raw: &str,
    validate_baseline: fn(&str) -> Result<Value, String>,
) -> Result<Vec<RegressionSuiteCase>, String> {
    if raw.len() > MAX_REGRESSION_SUITE_BYTES {
        return Err("suite-too-large".to_string());
    }
    let parsed = crate::cli::js_json::parse_js_json_value(raw)
        .map_err(|_| "invalid-suite-json".to_string())?;
    let Some(obj) = parsed.as_object() else {
        return Err("invalid-suite".to_string());
    };
    let kind_ok = obj.get("kind").and_then(Value::as_str) == Some("lingua-regression-suite");
    let ver_ok = obj.get("suiteVersion").and_then(Value::as_f64) == Some(1.0);
    let keys_ok = obj
        .keys()
        .all(|k| matches!(k.as_str(), "kind" | "suiteVersion" | "cases"));
    let Some(raw_cases) = obj.get("cases").and_then(Value::as_array) else {
        return Err("invalid-suite".to_string());
    };
    if !kind_ok
        || !ver_ok
        || !keys_ok
        || raw_cases.is_empty()
        || raw_cases.len() > MAX_REGRESSION_CASES
    {
        return Err("invalid-suite".to_string());
    }

    let mut cases = Vec::with_capacity(raw_cases.len());
    let mut ids = HashSet::new();
    for entry in raw_cases {
        let Some(rec) = entry.as_object() else {
            return Err("invalid-suite-case".to_string());
        };
        let entry_keys_ok = rec
            .keys()
            .all(|k| matches!(k.as_str(), "id" | "name" | "target" | "baseline"));
        let Some(id) = rec.get("id").and_then(Value::as_str) else {
            return Err("invalid-suite-case".to_string());
        };
        let Some(name) = rec.get("name").and_then(Value::as_str) else {
            return Err("invalid-suite-case".to_string());
        };
        let Some(target) = rec.get("target").and_then(Value::as_str) else {
            return Err("invalid-suite-case".to_string());
        };
        if !entry_keys_ok
            || !valid_case_id(id)
            || ids.contains(id)
            || crate::cli::utility_engine::js_trim(name).is_empty()
            || name.encode_utf16().count() > 200
            || !is_regression_target(target)
        {
            return Err("invalid-suite-case".to_string());
        }
        let baseline_raw = rec
            .get("baseline")
            .and_then(|v| serde_json::to_string(v).ok())
            .unwrap_or_default();
        let baseline = validate_baseline(&baseline_raw)
            .map_err(|reason| format!("invalid-baseline:{reason}"))?;
        ids.insert(id.to_string());
        cases.push(RegressionSuiteCase {
            id: id.to_string(),
            name: name.to_string(),
            target: target.to_string(),
            baseline,
        });
    }
    Ok(cases)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    #[test]
    fn staged_sources_are_private_and_never_follow_a_planted_link() {
        use std::os::unix::fs::PermissionsExt;
        let dir = create_temp_dir("lingua-staging-test-").unwrap();
        let mode = std::fs::metadata(&dir).unwrap().permissions().mode();
        assert_eq!(mode & 0o777, 0o700);
        let victim = dir.join("victim");
        std::fs::write(&victim, "keep").unwrap();
        std::os::unix::fs::symlink(&victim, dir.join("entry.js")).unwrap();
        let planted = write_staged_file(&dir.join("entry.js"), "replaced", false);
        let kept = std::fs::read_to_string(&victim).unwrap();
        std::fs::remove_dir_all(&dir).unwrap();
        assert!(planted.is_err());
        assert_eq!(kept, "keep");
    }

    #[test]
    fn node_source_mode_matches_acorn_cases() {
        for src in [
            r#"import fs from "node:fs";"#,
            "export const a = 1;",
            "export default 1;",
            r#"export * from "./a.js";"#,
            r#"const data = await fetch("https://example.com");"#,
            "console.log(import.meta.url);",
            "if (ready) { await start(); }",
            "for await (const chunk of stream) {}",
            "await using handle = open();",
            "const id = x => x\nexport const a = 1",
            "export const ok = true;\nif (ok) /don't/.test(\"x\");",
            "const s = \"a\\\r\nb\"; export const x = s;",
            "try { run(); } catch (e) { await report(e); }",
            "switch (kind) { case 1: { await one(); } }",
            "label: { await inner(); }",
            "const api = { [await key()]() {} };",
            "const picked = ok ? { a: 1 } : { b: await load() };",
            "const attrs = { class: 'row' }; for (const u of urls) { if (u) { await load(u); } }",
            "class A { class() {} class = 1 }\nfor (const u of urls) { if (u) { await load(u); } }",
            "switch (k) {\n case 1:\n foo()\n break\n case 2: {\n if (k) { await one() }\n break\n }\n}",
            "switch (k) {\n case a ? 1 : 2: {\n if (k) { await one() }\n }\n}",
            "switch (k) {\n case 1:\n foo()\n break\n default: {\n if (k) { await one() }\n }\n}",
            "const x = a?.b ?? c\nouter: {\n if (k) { await one() }\n}",
        ] {
            assert!(source_requires_module_input(src), "expected module: {src}");
        }
        for src in [
            r#"const fs = require("node:fs");"#,
            "async function main() { await work(); }\nmain();",
            "const run = async () => { for await (const x of y) {} };",
            r#"const load = () => import("./lazy.js");"#,
            "const broken = ;",
            "const typed: number = 1;",
            "const fs = require('node:fs');\nclass Runner { async go() { await Promise.resolve(); } }",
            "const api = { export() { return 1; } };",
            "const f = async () => `${1}${await Promise.resolve(2)}`;",
            "const await = 1; console.log(await);",
            "const fs = require('fs'); class Repo { async delete(id) { await fs.promises.rm(id); } }",
            "class A extends mixin({ a: 1 }) { static async return() { await a; } async *of() { await b; } }",
            "class S { #x = 1; async *[Symbol.asyncIterator]() { for await (const x of y) yield x; } }",
            "module.exports = { async catch(e) { await e; }, async 'with'() { await 1; } };",
            "use({ nested: { get delete() { return async () => { await 1; }; }, async void() { await 1; } } });",
            "const picked = ok ? { async new() { await 1; } } : { async in() { await 1; } };",
            "switch (k) {\n case 1:\n x = ok ? a : { async if() { await 1; } }\n}",
            "const o = { class: class { async if() { await 1; } } };",
        ] {
            assert!(!source_requires_module_input(src), "expected script: {src}");
        }
    }

    #[test]
    fn regression_target_validation() {
        assert!(is_regression_target("src/app.js"));
        assert!(!is_regression_target(""));
        assert!(!is_regression_target("/abs/path.js"));
        assert!(!is_regression_target("C:\\foo.js"));
        assert!(!is_regression_target("../escape.js"));
        assert!(!is_regression_target("./same.js"));
        assert!(!is_regression_target("a//b.js"));
    }
}
