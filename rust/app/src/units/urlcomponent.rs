//! Glue from the front door to `urlcomponent-rs` and the native utility engine:
//! owns `lingua utility` argument parsing, validation, and all 24 utility
//! adapters in pure Rust.

use std::io::{ErrorKind, IsTerminal, Read};
use std::process::ExitCode;
use std::sync::mpsc::{self, RecvTimeoutError};
use std::time::Duration;

use clap::ArgMatches;

use crate::cli::cli_io::{
    OutputOpts, emit_failure, extract_color_flag, finish_stdout, json_escape, render_cli_help,
    sniff_output_options,
};
use crate::cli::utility_catalog::{UTILITIES, sorted_utility_ids};
use crate::cli::utility_engine::{
    OptionError, UtilityOutcome, execute_native_utility, parse_native_options,
};

const UTILITY_ALLOWED_FLAGS: &str = "--input, --option, --json, --quiet, --color, --help";
const MAX_CLI_STDIN_BYTES: usize = 16 * 1024 * 1024;
const STDIN_IDLE_TIMEOUT_MS: u64 = 30_000;
const UTILITY_STEP_TIMEOUT_MS: u64 = 30_000;
/// The Node CLI allows one second past the step timeout before stopping its worker.
const UTILITY_STALL_LIMIT: Duration = Duration::from_millis(UTILITY_STEP_TIMEOUT_MS + 1_000);
/// As much stack as the main thread has, which is more than a spawned thread gets.
const ADAPTER_STACK_BYTES: usize = 8 * 1024 * 1024;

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

fn parse_option_kv(raw: &str) -> Result<(&str, &str), String> {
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
    Ok((&raw[..eq], &raw[eq + 1..]))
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

/// Runs an adapter that cannot be interrupted, such as a backtracking regex, and
/// gives up on it after `limit`. The abandoned thread ends with the process.
fn run_with_stall_limit<T: Send + 'static>(
    limit: Duration,
    work: impl FnOnce() -> T + Send + 'static,
) -> Result<T, RecvTimeoutError> {
    let (tx, rx) = mpsc::channel();
    std::thread::Builder::new()
        .stack_size(ADAPTER_STACK_BYTES)
        .spawn(move || {
            let _ = tx.send(work());
        })
        .map_err(|_| RecvTimeoutError::Disconnected)?;
    rx.recv_timeout(limit)
}

fn read_stdin_bounded() -> Result<Option<String>, String> {
    if std::io::stdin().is_terminal() {
        return Ok(None);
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
                Err(err) => {
                    let _ = tx.send(Err(err.to_string()));
                    break;
                }
            }
        }
    });

    let mut out = Vec::new();
    let timeout = Duration::from_millis(STDIN_IDLE_TIMEOUT_MS);
    loop {
        match rx.recv_timeout(timeout) {
            Ok(Ok(bytes)) => {
                if out.len().saturating_add(bytes.len()) > MAX_CLI_STDIN_BYTES {
                    return Err(format!("stdin exceeded {MAX_CLI_STDIN_BYTES} byte limit"));
                }
                out.extend_from_slice(&bytes);
            }
            Ok(Err(err)) => return Err(err),
            Err(RecvTimeoutError::Disconnected) => break,
            Err(RecvTimeoutError::Timeout) => {
                return Err(format!(
                    "stdin timed out after {STDIN_IDLE_TIMEOUT_MS} ms of inactivity"
                ));
            }
        }
    }
    Ok(Some(String::from_utf8_lossy(&out).into_owned()))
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
    if args.first().map(String::as_str) != Some("utility") {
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
    let mut json = false;
    let mut quiet = false;
    let mut help = false;
    let mut input_path: Option<&str> = None;
    let mut cli_options: Vec<(&str, &str)> = Vec::new();
    let mut positionals: Vec<&str> = Vec::new();

    let mut i = 0usize;
    while i < rest.len() {
        let arg = rest[i].as_str();
        match arg {
            "--help" | "-h" => help = true,
            "--json" => json = true,
            "--quiet" => quiet = true,
            "--input" => match require_flag_value(rest, &mut i, "--input") {
                Ok(v) => input_path = Some(v),
                Err(detail) => {
                    return emit_failure(fallback_opts, "lingua", 1, "invalid-arguments", &detail);
                }
            },
            a if a.starts_with("--input=") => match non_empty_inline(a, "--input") {
                Ok(v) => input_path = Some(v),
                Err(detail) => {
                    return emit_failure(fallback_opts, "lingua", 1, "invalid-arguments", &detail);
                }
            },
            "--option" => {
                match require_flag_value(rest, &mut i, "--option").and_then(parse_option_kv) {
                    Ok(kv) => cli_options.push(kv),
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
            a if a.starts_with("--option=") => {
                match non_empty_inline(a, "--option").and_then(parse_option_kv) {
                    Ok(kv) => cli_options.push(kv),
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
            a if a.starts_with('-') && a != "-" => {
                return emit_failure(
                    fallback_opts,
                    "lingua",
                    1,
                    "invalid-arguments",
                    &format!(
                        "Unknown flag \"{a}\" for \"lingua utility\". Allowed: {UTILITY_ALLOWED_FLAGS}"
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
            "lingua utility requires a <utility-id> positional. Run \"lingua list utilities\" to see the available ids.",
        );
    }
    if positionals.len() > 1 {
        return emit_failure(
            fallback_opts,
            "lingua",
            1,
            "invalid-arguments",
            &format!(
                "lingua utility accepts a single <utility-id>; got {}: {}",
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
    let utility_id = positionals[0];

    // 1. Resolve utility adapter.
    if !UTILITIES.iter().any(|u| u.id == utility_id) {
        let known = sorted_utility_ids();
        let truncated = if known.len() <= 6 {
            known.join(", ")
        } else {
            format!("{}, ...", known[..5].join(", "))
        };
        return emit_failure(
            opts,
            "lingua utility",
            1,
            "unknown-utility-id",
            &format!(
                "Unknown utility id \"{utility_id}\". Available: {truncated}. Run \"lingua list utilities\" for the full set."
            ),
        );
    }

    // 2. Read input from --input or piped stdin.
    let input = if let Some(path) = input_path {
        match std::fs::read(path) {
            Ok(bytes) => String::from_utf8_lossy(&bytes).into_owned(),
            Err(err) => {
                return emit_failure(
                    opts,
                    "lingua utility",
                    1,
                    "input-read-failed",
                    &format!(
                        "Failed to read --input \"{path}\": {}",
                        format_fs_open_error(path, &err)
                    ),
                );
            }
        }
    } else {
        match read_stdin_bounded() {
            Ok(Some(piped)) => piped,
            Ok(None) => {
                return emit_failure(
                    opts,
                    "lingua utility",
                    1,
                    "no-input",
                    "Expected input via --input <file> or stdin pipe. Refusing to wait on TTY.",
                );
            }
            Err(detail) => {
                return emit_failure(
                    opts,
                    "lingua utility",
                    1,
                    "stdin-read-failed",
                    &format!("Failed to read stdin: {detail}"),
                );
            }
        }
    };

    // 4. Validate and parse options.
    let parsed_options = match parse_native_options(utility_id, &cli_options) {
        Ok(parsed) => parsed,
        Err(OptionError::Malformed(detail)) => {
            return emit_failure(opts, "lingua utility", 1, "malformed-option", &detail);
        }
        Err(OptionError::InvalidOptions) => {
            return emit_failure(
                opts,
                "lingua utility",
                1,
                "invalid-options",
                &format!(
                    "Options rejected by adapter \"{utility_id}\" schema. Run \"lingua list utilities --json\" to inspect the supported option keys."
                ),
            );
        }
    };

    // 5. Execute native adapter and render outcome.
    let id = utility_id.to_string();
    let outcome = run_with_stall_limit(UTILITY_STALL_LIMIT, move || {
        execute_native_utility(&id, &input, &parsed_options)
    })
    .unwrap_or_else(|stall| match stall {
        RecvTimeoutError::Timeout => UtilityOutcome::Err {
            reason: "timeout",
            detail: format!("Step exceeded {UTILITY_STEP_TIMEOUT_MS} ms"),
        },
        RecvTimeoutError::Disconnected => UtilityOutcome::Err {
            reason: "execution-error",
            detail: "Adapter stopped unexpectedly".to_string(),
        },
    });
    match outcome {
        UtilityOutcome::Ok(value) => {
            if json {
                let body = format!("{{\"ok\":true,\"value\":{}}}\n", json_escape(&value));
                finish_stdout(&body)
            } else if value.ends_with('\n') {
                finish_stdout(&value)
            } else {
                finish_stdout(&format!("{value}\n"))
            }
        }
        UtilityOutcome::OkUtf16(units) => {
            if json {
                let mut body = String::from("{\"ok\":true,\"value\":");
                crate::cli::js_json::quote_utf16_json_string(&units, &mut body);
                body.push_str("}\n");
                finish_stdout(&body)
            } else {
                let value = String::from_utf16_lossy(&units);
                if value.ends_with('\n') {
                    finish_stdout(&value)
                } else {
                    finish_stdout(&format!("{value}\n"))
                }
            }
        }
        UtilityOutcome::Err { reason, detail } => {
            emit_failure(opts, "lingua utility", 2, reason, &detail)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_stalled_adapter_is_abandoned() {
        let quick = run_with_stall_limit(Duration::from_secs(5), || 7);
        assert_eq!(quick, Ok(7));
        let stalled = run_with_stall_limit(Duration::from_millis(50), || {
            std::thread::sleep(Duration::from_secs(5));
        });
        assert_eq!(stalled, Err(RecvTimeoutError::Timeout));
    }
}
