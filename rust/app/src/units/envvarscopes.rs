//! Glue from the front door to `envvarscopes-rs`: owns `lingua run` argument
//! validation, `--help`, `--stdin` / `--env` / missing-target / `no-project-entry`
//! preflight in pure Rust, delegating live program execution to the original.

use std::ffi::OsString;
use std::io::{ErrorKind, IsTerminal, Read};
use std::path::Path;
use std::process::ExitCode;
use std::sync::mpsc::{self, RecvTimeoutError};
use std::time::{Duration, Instant};

use clap::ArgMatches;

use crate::cli_io::{
    OutputOpts, emit_failure, extract_color_flag, finish_stdout, render_cli_help,
    resolve_node_path, sniff_output_options,
};

const RUN_ALLOWED_FLAGS: &str = "--stdin, --timeout, --env, --json, --quiet, --color, --help, --";
const DEFAULT_RUN_TIMEOUT_MS: u64 = 30_000;
const MAX_CLI_STDIN_BYTES: usize = 16 * 1024 * 1024;

const BLOCKED_EXPLICIT_KEYS: &[&str] = &[
    "LD_PRELOAD",
    "LD_AUDIT",
    "LD_LIBRARY_PATH",
    "DYLD_INSERT_LIBRARIES",
    "DYLD_LIBRARY_PATH",
    "DYLD_FRAMEWORK_PATH",
    "DYLD_FALLBACK_LIBRARY_PATH",
    "DYLD_FALLBACK_FRAMEWORK_PATH",
    "NODE_OPTIONS",
    "RUBYOPT",
    "PERL5OPT",
    "PYTHONSTARTUP",
    "PYTHONINSPECT",
    "BASH_ENV",
];

const PROJECT_ENTRY_CANDIDATES: &[&str] = &[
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

fn require_flag_value<'a>(
    args: &'a [String],
    index: &mut usize,
    flag: &str,
) -> Result<&'a str, String> {
    let next = args.get(*index + 1).map(String::as_str);
    let Some(value) = next.filter(|v| !v.starts_with("--")) else {
        return Err(format!("{flag} requires a value"));
    };
    *index += 1;
    Ok(value)
}

fn non_empty_inline<'a>(arg: &'a str, flag: &str) -> Result<&'a str, String> {
    let prefix_len = flag.len() + 1;
    let value = &arg[prefix_len..];
    if value.is_empty() {
        return Err(format!("{flag} requires a value"));
    }
    Ok(value)
}

fn parse_timeout(raw: &str) -> Result<u64, String> {
    if raw.is_empty() || !raw.bytes().all(|b| b.is_ascii_digit()) {
        return Err(format!(
            "--timeout expects integer milliseconds; got \"{raw}\""
        ));
    }
    let Ok(ms) = raw.parse::<u64>() else {
        return Err("--timeout must be between 100 and 300000 milliseconds".to_string());
    };
    if !(100..=300_000).contains(&ms) {
        return Err("--timeout must be between 100 and 300000 milliseconds".to_string());
    }
    Ok(ms)
}

fn parse_env_kv(raw: &str) -> Result<(&str, &str), String> {
    let Some(eq) = raw.find('=') else {
        return Err(format!(
            "--option expects \"key=value\" (got \"{raw}\"). Example: --option indent=4"
        ));
    };
    if eq == 0 {
        return Err(format!(
            "--option expects \"key=value\" (got \"{raw}\"). Example: --option indent=4"
        ));
    }
    let key = &raw[..eq];
    let bytes = key.as_bytes();
    let valid = (bytes[0].is_ascii_alphabetic() || bytes[0] == b'_')
        && bytes[1..]
            .iter()
            .all(|b| b.is_ascii_alphanumeric() || *b == b'_');
    if !valid {
        return Err(format!("--env has an invalid variable name \"{key}\""));
    }
    Ok((key, &raw[eq + 1..]))
}

enum StdinDrainOutcome {
    Done,
    TimedOut,
    Failed(String),
}

fn drain_stdin_within(timeout_ms: u64) -> StdinDrainOutcome {
    if std::io::stdin().is_terminal() {
        return StdinDrainOutcome::Done;
    }
    let (tx, rx) = mpsc::sync_channel::<Result<usize, String>>(8);
    std::thread::spawn(move || {
        let mut handle = std::io::stdin().lock();
        let mut chunk = [0u8; 8192];
        loop {
            match handle.read(&mut chunk) {
                Ok(0) => break,
                Ok(n) => {
                    if tx.send(Ok(n)).is_err() {
                        break;
                    }
                }
                Err(err) if err.kind() == ErrorKind::Interrupted => continue,
                Err(err) if err.kind() == ErrorKind::IsADirectory => break,
                Err(err) => {
                    let _ = tx.send(Err(err.to_string()));
                    break;
                }
            }
        }
    });

    let deadline = Instant::now() + Duration::from_millis(timeout_ms);
    let mut total = 0usize;
    loop {
        let Some(remaining) = deadline.checked_duration_since(Instant::now()) else {
            return StdinDrainOutcome::TimedOut;
        };
        match rx.recv_timeout(remaining) {
            Ok(Ok(n)) => {
                total = total.saturating_add(n);
                if total > MAX_CLI_STDIN_BYTES {
                    return StdinDrainOutcome::Failed(format!(
                        "stdin exceeded {MAX_CLI_STDIN_BYTES} byte limit"
                    ));
                }
            }
            Ok(Err(err)) => return StdinDrainOutcome::Failed(err),
            Err(RecvTimeoutError::Disconnected) => return StdinDrainOutcome::Done,
            Err(RecvTimeoutError::Timeout) => return StdinDrainOutcome::TimedOut,
        }
    }
}

fn directory_has_project_entry(dir: &Path) -> bool {
    if dir.join("package.json").exists()
        || dir.join("go.mod").exists()
        || dir.join("Cargo.toml").exists()
    {
        return true;
    }
    PROJECT_ENTRY_CANDIDATES
        .iter()
        .any(|rel| std::fs::metadata(dir.join(rel)).is_ok_and(|m| m.is_file()))
}

pub fn run(_command: &str, _matches: &ArgMatches) -> ExitCode {
    let raw_os: Vec<OsString> = std::env::args_os().skip(1).collect();
    let Some(argv) = raw_os
        .iter()
        .map(|s| s.to_str().map(str::to_string))
        .collect::<Option<Vec<String>>>()
    else {
        return crate::original::run(&raw_os);
    };

    let fallback_opts = sniff_output_options(&argv);
    let (args, color) = match extract_color_flag(&argv) {
        Ok(pair) => pair,
        Err(detail) => {
            return emit_failure(fallback_opts, "lingua", 1, "invalid-arguments", &detail);
        }
    };
    if args.first().map(String::as_str) != Some("run") {
        return crate::original::run(&raw_os);
    }

    let rest = &args[1..];
    let sep = rest.iter().position(|a| a == "--");
    let command_args = match sep {
        Some(idx) => &rest[..idx],
        None => rest,
    };

    let mut json = false;
    let mut quiet = false;
    let mut help = false;
    let mut stdin_path: Option<&str> = None;
    let mut timeout_ms: Option<u64> = None;
    let mut env_pairs: Vec<(&str, &str)> = Vec::new();
    let mut positionals: Vec<&str> = Vec::new();

    let mut i = 0usize;
    while i < command_args.len() {
        let arg = command_args[i].as_str();
        match arg {
            "--help" | "-h" => help = true,
            "--json" => json = true,
            "--quiet" => quiet = true,
            "--stdin" => match require_flag_value(command_args, &mut i, "--stdin") {
                Ok(v) => stdin_path = Some(v),
                Err(detail) => {
                    return emit_failure(fallback_opts, "lingua", 1, "invalid-arguments", &detail);
                }
            },
            a if a.starts_with("--stdin=") => match non_empty_inline(a, "--stdin") {
                Ok(v) => stdin_path = Some(v),
                Err(detail) => {
                    return emit_failure(fallback_opts, "lingua", 1, "invalid-arguments", &detail);
                }
            },
            "--timeout" => {
                match require_flag_value(command_args, &mut i, "--timeout").and_then(parse_timeout)
                {
                    Ok(ms) => timeout_ms = Some(ms),
                    Err(detail) => {
                        return emit_failure(
                            fallback_opts,
                            "lingua",
                            1,
                            "invalid-arguments",
                            &detail,
                        );
                    }
                }
            }
            a if a.starts_with("--timeout=") => {
                match non_empty_inline(a, "--timeout").and_then(parse_timeout) {
                    Ok(ms) => timeout_ms = Some(ms),
                    Err(detail) => {
                        return emit_failure(
                            fallback_opts,
                            "lingua",
                            1,
                            "invalid-arguments",
                            &detail,
                        );
                    }
                }
            }
            "--env" => match require_flag_value(command_args, &mut i, "--env")
                .and_then(parse_env_kv)
            {
                Ok(kv) => env_pairs.push(kv),
                Err(detail) => {
                    return emit_failure(fallback_opts, "lingua", 1, "invalid-arguments", &detail);
                }
            },
            a if a.starts_with("--env=") => {
                match non_empty_inline(a, "--env").and_then(parse_env_kv) {
                    Ok(kv) => env_pairs.push(kv),
                    Err(detail) => {
                        return emit_failure(
                            fallback_opts,
                            "lingua",
                            1,
                            "invalid-arguments",
                            &detail,
                        );
                    }
                }
            }
            a if a.starts_with('-') => {
                return emit_failure(
                    fallback_opts,
                    "lingua",
                    1,
                    "invalid-arguments",
                    &format!(
                        "Unknown flag \"{a}\" for \"lingua run\". Allowed: {RUN_ALLOWED_FLAGS}"
                    ),
                );
            }
            a => positionals.push(a),
        }
        i += 1;
    }

    if !help && positionals.is_empty() {
        return emit_failure(
            fallback_opts,
            "lingua",
            1,
            "invalid-arguments",
            "lingua run requires a <file-or-directory> positional.",
        );
    }
    if positionals.len() > 1 {
        return emit_failure(
            fallback_opts,
            "lingua",
            1,
            "invalid-arguments",
            &format!(
                "lingua run accepts one <file-or-directory>; got {}: {}",
                positionals.len(),
                positionals.join(", ")
            ),
        );
    }
    if help {
        return match helpcatalog_rs::port::render_cli_help_text() {
            Ok(text) => finish_stdout(&render_cli_help(color, &text)),
            Err(detail) => emit_failure(
                fallback_opts,
                "lingua",
                4,
                "internal-error",
                &format!("Unexpected internal error: {detail}"),
            ),
        };
    }

    let opts = OutputOpts { json, quiet, color };
    let target = positionals[0];
    let effective_timeout = timeout_ms.unwrap_or(DEFAULT_RUN_TIMEOUT_MS);

    // 1. Preflight `--stdin` missing file without draining FIFOs.
    if let Some(sp) = stdin_path {
        match std::fs::metadata(sp) {
            Err(err) if err.kind() == ErrorKind::NotFound => {
                return emit_failure(
                    opts,
                    "lingua run",
                    1,
                    "stdin-read-failed",
                    &format!(
                        "Could not read --stdin {sp}: ENOENT: no such file or directory, open '{sp}'"
                    ),
                );
            }
            Ok(meta) if !meta.is_file() => return crate::original::run(&raw_os),
            Err(_) => return crate::original::run(&raw_os),
            Ok(_) => {}
        }
    }

    // 2. Check target using lexical `path.resolve(target)` before touching piped
    // stdin so executable targets fall back cleanly to Node without draining stdin.
    let Ok(resolved_target) = resolve_node_path(target) else {
        return crate::original::run(&raw_os);
    };
    let target_preflight_failure: Option<(&str, String)> = match std::fs::metadata(&resolved_target)
    {
        Err(err) if err.kind() == ErrorKind::NotFound => Some((
            "target-not-found",
            format!("Target was not found: {target}"),
        )),
        Ok(meta) if meta.is_dir() && !directory_has_project_entry(&resolved_target) => Some((
            "no-project-entry",
            format!(
                "No executable project entry was found in {target}. Supported roots expose package.json scripts.start/scripts.dev, go.mod, Cargo.toml, or one conventional entry: {}. Pass a specific source file when the project uses a framework-specific launcher.",
                PROJECT_ENTRY_CANDIDATES.join(", ")
            ),
        )),
        _ => None,
    };

    let blocked_env_key = env_pairs
        .iter()
        .find(|(k, _)| BLOCKED_EXPLICIT_KEYS.contains(&k.to_ascii_uppercase().as_str()))
        .map(|(k, _)| *k);

    // Keep the wired crate linked for upcoming native runtime environment planning.
    let _ = envvarscopes_rs::port::validate_env_var_key;

    if blocked_env_key.is_none() && target_preflight_failure.is_none() {
        return crate::original::run(&raw_os);
    }

    // Mirror `run.ts` order: read stdin first (if no `--stdin`), then validate env, then target.
    if stdin_path.is_none() {
        match drain_stdin_within(effective_timeout) {
            StdinDrainOutcome::Done => {}
            StdinDrainOutcome::TimedOut => {
                return emit_failure(
                    opts,
                    "lingua run",
                    2,
                    "timeout",
                    &format!(
                        "Run timed out after {effective_timeout}ms while waiting for piped stdin to close."
                    ),
                );
            }
            StdinDrainOutcome::Failed(detail) => {
                return emit_failure(
                    opts,
                    "lingua run",
                    1,
                    "stdin-read-failed",
                    &format!("Could not read stdin: {detail}"),
                );
            }
        }
    } else if let Some(sp) = stdin_path
        && std::fs::read(sp).is_err()
    {
        return crate::original::run(&raw_os);
    }

    if let Some(key) = blocked_env_key {
        return emit_failure(
            opts,
            "lingua run",
            1,
            "blocked-environment-variable",
            &format!(
                "Environment variable {key} is blocked because it can inject code into the runtime."
            ),
        );
    }

    if let Some((reason, detail)) = target_preflight_failure {
        return emit_failure(opts, "lingua run", 1, reason, &detail);
    }

    crate::original::run(&raw_os)
}
