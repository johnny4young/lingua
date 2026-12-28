//! Glue from the front door to `httpworkspaceheaders-rs`: owns `lingua http`
//! argument validation, `--help`, and `--env` file preflight in pure Rust,
//! delegating live HTTP execution to the original.

use std::ffi::OsString;
use std::io::ErrorKind;
use std::process::ExitCode;

use clap::ArgMatches;

use crate::cli_io::{
    OutputOpts, emit_failure, extract_color_flag, finish_stdout, neutralize_control_characters,
    render_cli_help, render_cli_notice, sniff_output_options,
};
use serde_json::json;

const HTTP_RUN_ALLOWED_FLAGS: &str = "--env, --var-from-env, --timeout, --max-body, --allow-private-hosts, --json, --quiet, --color, --help";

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

fn parse_env_var_name(raw: &str) -> Result<(), String> {
    if raw.contains('=') {
        return Err(
            "--var-from-env takes an environment variable NAME, not NAME=value (keep secrets out of argv)."
                .to_string(),
        );
    }
    let bytes = raw.as_bytes();
    let valid = !bytes.is_empty()
        && (bytes[0].is_ascii_alphabetic() || bytes[0] == b'_')
        && bytes[1..]
            .iter()
            .all(|b| b.is_ascii_alphanumeric() || *b == b'_');
    if !valid {
        return Err(format!(
            "--var-from-env has an invalid variable name \"{raw}\""
        ));
    }
    Ok(())
}

fn parse_timeout(raw: &str) -> Result<(), String> {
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
    Ok(())
}

fn parse_max_body(raw: &str) -> Result<(), String> {
    if raw.is_empty() || !raw.bytes().all(|b| b.is_ascii_digit()) {
        return Err(format!("--max-body expects integer bytes; got \"{raw}\""));
    }
    let Ok(bytes) = raw.parse::<u64>() else {
        return Err("--max-body must be between 0 and 4194304 bytes".to_string());
    };
    if bytes > 4 * 1024 * 1024 {
        return Err("--max-body must be between 0 and 4194304 bytes".to_string());
    }
    Ok(())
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
    if args.first().map(String::as_str) != Some("http") {
        return crate::original::run(&raw_os);
    }

    let rest = &args[1..];
    if rest.is_empty() {
        return emit_failure(
            fallback_opts,
            "lingua",
            1,
            "invalid-arguments",
            "lingua http requires a subcommand. Available: run <file.json> ...",
        );
    }
    let sub = rest[0].as_str();
    if sub == "--help" || sub == "-h" {
        return match helpcatalog_rs::port::render_cli_help_text() {
            Ok(help) => finish_stdout(&render_cli_help(color, &help)),
            Err(detail) => emit_failure(
                fallback_opts,
                "lingua",
                4,
                "internal-error",
                &format!("Unexpected internal error: {detail}"),
            ),
        };
    }
    if sub != "run" {
        return emit_failure(
            fallback_opts,
            "lingua",
            1,
            "invalid-arguments",
            &format!("Unknown http subcommand \"{sub}\". Available: run <file.json> ..."),
        );
    }

    let mut json = false;
    let mut quiet = false;
    let mut help = false;
    let mut env_file: Option<&str> = None;
    let mut has_var_from_env = false;
    let mut positionals: Vec<&str> = Vec::new();

    let mut i = 1usize;
    while i < rest.len() {
        let arg = rest[i].as_str();
        match arg {
            "--help" | "-h" => help = true,
            "--json" => json = true,
            "--quiet" => quiet = true,
            "--allow-private-hosts" => {}
            "--env" => {
                if env_file.is_some() {
                    return emit_failure(
                        fallback_opts,
                        "lingua",
                        1,
                        "invalid-arguments",
                        "--env may be supplied once.",
                    );
                }
                match require_flag_value(rest, &mut i, "--env") {
                    Ok(v) => env_file = Some(v),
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
            a if a.starts_with("--env=") => {
                if env_file.is_some() {
                    return emit_failure(
                        fallback_opts,
                        "lingua",
                        1,
                        "invalid-arguments",
                        "--env may be supplied once.",
                    );
                }
                match non_empty_inline(a, "--env") {
                    Ok(v) => env_file = Some(v),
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
            "--var-from-env" => match require_flag_value(rest, &mut i, "--var-from-env")
                .and_then(parse_env_var_name)
            {
                Ok(()) => has_var_from_env = true,
                Err(detail) => {
                    return emit_failure(fallback_opts, "lingua", 1, "invalid-arguments", &detail);
                }
            },
            a if a.starts_with("--var-from-env=") => {
                match non_empty_inline(a, "--var-from-env").and_then(parse_env_var_name) {
                    Ok(()) => has_var_from_env = true,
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
            "--timeout" => {
                match require_flag_value(rest, &mut i, "--timeout").and_then(parse_timeout) {
                    Ok(()) => {}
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
                    Ok(()) => {}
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
            "--max-body" => {
                match require_flag_value(rest, &mut i, "--max-body").and_then(parse_max_body) {
                    Ok(()) => {}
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
            a if a.starts_with("--max-body=") => {
                match non_empty_inline(a, "--max-body").and_then(parse_max_body) {
                    Ok(()) => {}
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
                        "Unknown flag \"{a}\" for \"lingua http run\". Allowed: {HTTP_RUN_ALLOWED_FLAGS}"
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
            "lingua http run requires at least one <file.json> positional.",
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
    if let Some(env_path) = env_file
        && let Err(err) = std::fs::metadata(env_path)
        && err.kind() == ErrorKind::NotFound
    {
        return emit_failure(
            opts,
            "lingua http run",
            1,
            "environment-read-failed",
            &format!(
                "Failed to read --env \"{env_path}\": ENOENT: no such file or directory, open '{env_path}'"
            ),
        );
    }

    // Keep the wired crate linked for upcoming native HTTP request execution.
    let _ = httpworkspaceheaders_rs::port::is_header_sensitive;

    if env_file.is_none()
        && !has_var_from_env
        && positionals
            .iter()
            .all(|p| std::fs::metadata(p).is_err_and(|e| e.kind() == ErrorKind::NotFound))
    {
        let results: Vec<serde_json::Value> = positionals
            .iter()
            .map(|p| {
                let detail = format!(
                    "Failed to read \"{p}\": ENOENT: no such file or directory, open '{p}'"
                );
                json!({
                    "path": p,
                    "ok": false,
                    "exitCode": 1,
                    "reason": "file-read-failed",
                    "detail": detail,
                })
            })
            .collect();
        if opts.json {
            let report = json!({
                "ok": false,
                "summary": {
                    "total": results.len(),
                    "passed": 0,
                    "failed": results.len(),
                },
                "results": results,
            });
            let body = serde_json::to_string_pretty(&report).unwrap_or_default();
            let _ = finish_stdout(&format!("{body}\n"));
            return ExitCode::from(1);
        }
        if !opts.quiet {
            use std::io::Write;
            let mut stderr = std::io::stderr().lock();
            for p in &positionals {
                let safe_path = neutralize_control_characters(p);
                let detail = format!(
                    "Failed to read \"{p}\": ENOENT: no such file or directory, open '{p}'"
                );
                let safe_detail = neutralize_control_characters(&detail);
                let fail_tag = render_cli_notice(opts.color, "FAIL", false);
                let _ = writeln!(stderr, "{fail_tag} {safe_path}: {safe_detail}");
            }
        }
        return ExitCode::from(1);
    }

    crate::original::run(&raw_os)
}
