//! Glue from the front door to `httpworkspaceheaders-rs` and `http_client`:
//! owns the entire `lingua http` command surface (argument validation,
//! `--help`, environment layering, SSRF-guarded HTTP execution, captures,
//! assertions, secret scrubbing, and batch reporting) in pure Rust.

use std::process::ExitCode;

use clap::ArgMatches;

use crate::cli::cli_io::{
    OutputOpts, emit_failure, extract_color_flag, finish_stdout, render_cli_help,
    sniff_output_options,
};
use crate::cli::http_client::{HttpRunArgs, run_http_run_command};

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

fn parse_env_var_name(raw: &str) -> Result<String, String> {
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
    Ok(raw.to_string())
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

fn parse_max_body(raw: &str) -> Result<usize, String> {
    if raw.is_empty() || !raw.bytes().all(|b| b.is_ascii_digit()) {
        return Err(format!("--max-body expects integer bytes; got \"{raw}\""));
    }
    let Ok(bytes) = raw.parse::<usize>() else {
        return Err("--max-body must be between 0 and 4194304 bytes".to_string());
    };
    if bytes > 4 * 1024 * 1024 {
        return Err("--max-body must be between 0 and 4194304 bytes".to_string());
    }
    Ok(bytes)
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
    if args.first().map(String::as_str) != Some("http") {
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
    let mut allow_private_hosts = false;
    let mut env_file: Option<String> = None;
    let mut var_from_env: Vec<String> = Vec::new();
    let mut timeout_ms: Option<u64> = None;
    let mut max_body_bytes: Option<usize> = None;
    let mut positionals: Vec<String> = Vec::new();

    let mut i = 1usize;
    while i < rest.len() {
        let arg = rest[i].as_str();
        match arg {
            "--help" | "-h" => help = true,
            "--json" => json = true,
            "--quiet" => quiet = true,
            "--allow-private-hosts" => allow_private_hosts = true,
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
                    Ok(v) => env_file = Some(v.to_string()),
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
                    Ok(v) => env_file = Some(v.to_string()),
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
                Ok(name) => var_from_env.push(name),
                Err(detail) => {
                    return emit_failure(fallback_opts, "lingua", 1, "invalid-arguments", &detail);
                }
            },
            a if a.starts_with("--var-from-env=") => {
                match non_empty_inline(a, "--var-from-env").and_then(parse_env_var_name) {
                    Ok(name) => var_from_env.push(name),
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
            "--max-body" => {
                match require_flag_value(rest, &mut i, "--max-body").and_then(parse_max_body) {
                    Ok(bytes) => max_body_bytes = Some(bytes),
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
                    Ok(bytes) => max_body_bytes = Some(bytes),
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
            a => positionals.push(a.to_string()),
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
    run_http_run_command(HttpRunArgs {
        files: positionals,
        env_file,
        var_from_env,
        timeout_ms,
        max_body_bytes,
        allow_private_hosts,
        opts,
    })
}
