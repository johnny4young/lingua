//! Glue from the front door to `envvarscopes-rs`, `runtime_targets`, and `js_runner`:
//! owns `lingua run` completely in pure Rust across all supported languages
//! (`js`, `ts`, `py`, `go`, `rs`, `rb`, `lua`) and conventional project roots
//! (`package.json`, `go.mod`, `Cargo.toml`, and conventional entry files).

use std::io::{ErrorKind, IsTerminal, Read};
use std::process::ExitCode;
use std::sync::mpsc::{self, RecvTimeoutError};
use std::time::{Duration, Instant};

use clap::ArgMatches;

use crate::cli::cli_io::{
    OutputOpts, emit_failure, extract_color_flag, finish_stdout, render_cli_help,
    sniff_output_options,
};
use crate::cli::js_runner::{
    DEFAULT_CLI_RUN_TIMEOUT_MS, build_cli_runtime_env, emit_execution, execute_cli_plan,
};
use crate::cli::runtime_targets::resolve_execution_target;

const RUN_ALLOWED_FLAGS: &str = "--stdin, --timeout, --env, --json, --quiet, --color, --help, --";
const MAX_CLI_STDIN_BYTES: usize = 16 * 1024 * 1024;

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

fn format_fs_open_error(path: &str, err: &std::io::Error) -> String {
    match err.kind() {
        ErrorKind::NotFound => format!("ENOENT: no such file or directory, open '{path}'"),
        ErrorKind::PermissionDenied => format!("EACCES: permission denied, open '{path}'"),
        ErrorKind::IsADirectory => "EISDIR: illegal operation on a directory, read".to_string(),
        ErrorKind::NotADirectory => format!("ENOTDIR: not a directory, open '{path}'"),
        _ => err.to_string(),
    }
}

enum StdinReadOutcome {
    Tty,
    Data(String),
    TimedOut,
    Failed(String),
}

fn read_stdin_within(timeout_ms: u64) -> StdinReadOutcome {
    if std::io::stdin().is_terminal() {
        return StdinReadOutcome::Tty;
    }
    let (tx, rx) = mpsc::sync_channel::<Result<Vec<u8>, String>>(8);
    std::thread::spawn(move || {
        let mut handle = std::io::stdin().lock();
        let mut chunk = [0u8; 8192];
        loop {
            match handle.read(&mut chunk) {
                Ok(0) => break,
                Ok(n) => {
                    if tx.send(Ok(chunk[..n].to_vec())).is_err() {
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
    let mut out = Vec::new();
    loop {
        let Some(remaining) = deadline.checked_duration_since(Instant::now()) else {
            return StdinReadOutcome::TimedOut;
        };
        match rx.recv_timeout(remaining) {
            Ok(Ok(bytes)) => {
                if out.len().saturating_add(bytes.len()) > MAX_CLI_STDIN_BYTES {
                    return StdinReadOutcome::Failed(format!(
                        "stdin exceeded {MAX_CLI_STDIN_BYTES} byte limit"
                    ));
                }
                out.extend_from_slice(&bytes);
            }
            Ok(Err(err)) => return StdinReadOutcome::Failed(err),
            Err(RecvTimeoutError::Disconnected) => {
                return StdinReadOutcome::Data(String::from_utf8_lossy(&out).into_owned());
            }
            Err(RecvTimeoutError::Timeout) => return StdinReadOutcome::TimedOut,
        }
    }
}

pub fn run(_command: &str, _matches: &ArgMatches) -> ExitCode {
    let argv: Vec<String> = std::env::args_os()
        .skip(1)
        .map(|s| s.to_string_lossy().into_owned())
        .collect();

    let fallback_opts = sniff_output_options(&argv);
    let (args, color) = match extract_color_flag(&argv) {
        Ok(pair) => pair,
        Err(detail) => {
            return emit_failure(fallback_opts, "lingua", 1, "invalid-arguments", &detail);
        }
    };
    if args.first().map(String::as_str) != Some("run") {
        let first = args.first().map(String::as_str).unwrap_or("");
        return emit_failure(
            fallback_opts,
            "lingua",
            1,
            "invalid-arguments",
            &format!("Unknown command \"{first}\". Run \"lingua --help\" for usage."),
        );
    }

    let rest = &args[1..];
    let sep = rest.iter().position(|a| a == "--");
    let (command_args, program_args): (&[String], &[String]) = match sep {
        Some(idx) => (&rest[..idx], &rest[idx + 1..]),
        None => (rest, &[]),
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

    let _ = envvarscopes_rs::port::validate_env_var_key;

    let opts = OutputOpts { json, quiet, color };
    let target = positionals[0];
    let effective_timeout = timeout_ms.unwrap_or(DEFAULT_CLI_RUN_TIMEOUT_MS);

    // 1. Read `--stdin` or piped stdin first (matching `run.ts` exact order).
    let stdin_data: Option<String> = if let Some(sp) = stdin_path {
        match std::fs::read(sp) {
            Ok(bytes) => Some(String::from_utf8_lossy(&bytes).into_owned()),
            Err(err) => {
                return emit_failure(
                    opts,
                    "lingua run",
                    1,
                    "stdin-read-failed",
                    &format!(
                        "Could not read --stdin {sp}: {}",
                        format_fs_open_error(sp, &err)
                    ),
                );
            }
        }
    } else {
        match read_stdin_within(effective_timeout) {
            StdinReadOutcome::Tty => None,
            StdinReadOutcome::Data(data) => Some(data),
            StdinReadOutcome::TimedOut => {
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
            StdinReadOutcome::Failed(detail) => {
                return emit_failure(
                    opts,
                    "lingua run",
                    1,
                    "stdin-read-failed",
                    &format!("Could not read stdin: {detail}"),
                );
            }
        }
    };

    // 2. Build minimal runtime environment (validating blocked injection vars).
    let env = match build_cli_runtime_env(&env_pairs) {
        Ok(e) => e,
        Err(detail) => {
            return emit_failure(
                opts,
                "lingua run",
                1,
                "blocked-environment-variable",
                &detail,
            );
        }
    };

    // 3. Resolve execution target (file or project root) across all 7 languages.
    let plan = match resolve_execution_target(target, program_args, &env) {
        Ok(p) => p,
        Err(err) => {
            let exit_code = if err.is_internal() {
                4
            } else if err.is_unsupported() {
                3
            } else {
                1
            };
            return emit_failure(opts, "lingua run", exit_code, err.reason, &err.message);
        }
    };

    // 4. Execute plan and emit structured/human output.
    let result = execute_cli_plan(plan, &env, stdin_data, Some(effective_timeout), !opts.json);
    emit_execution(opts, &result, Vec::new(), "lingua run", !opts.json)
}
