//! Glue from the front door to `runcapsule-rs`: owns `lingua capsule validate`
//! and `lingua capsule` subcommand validation in pure Rust, delegating
//! execution commands (`replay`, `verify`, `verify-suite`) to the original.

use std::ffi::OsString;
use std::io::ErrorKind;
use std::process::ExitCode;

use clap::ArgMatches;
use serde_json::Value;

use crate::cli_io::{
    OutputOpts, emit_failure, emit_failure_with_extra, extract_color_flag, finish_stdout,
    json_escape, render_cli_help, render_cli_success, sniff_output_options,
};

const MAX_CAPSULE_BYTES: usize = 4_194_304;
const CURRENT_RUN_CAPSULE_VERSION: f64 = 1.0;
const CAPSULE_VALIDATE_ALLOWED_FLAGS: &str = "--json, --quiet, --color, --help";
const CAPSULE_REPLAY_ALLOWED_FLAGS: &str = "--timeout, --env, --json, --quiet, --color, --help";
const CAPSULE_VERIFY_ALLOWED_FLAGS: &str =
    "--target, --timeout, --env, --json, --quiet, --color, --help";
const CAPSULE_VERIFY_SUITE_ALLOWED_FLAGS: &str =
    "--root, --timeout, --env, --json, --quiet, --color, --help";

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

fn parse_env_kv(raw: &str) -> Result<(), String> {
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
    Ok(())
}

fn run_capsule_exec_preflight(
    sub: &str,
    rest: &[String],
    color: crate::cli_io::ColorMode,
    fallback_opts: OutputOpts,
    raw_os: &[OsString],
) -> ExitCode {
    let allowed_text = match sub {
        "replay" => CAPSULE_REPLAY_ALLOWED_FLAGS,
        "verify" => CAPSULE_VERIFY_ALLOWED_FLAGS,
        _ => CAPSULE_VERIFY_SUITE_ALLOWED_FLAGS,
    };
    let mut json = false;
    let mut quiet = false;
    let mut help = false;
    let mut target_seen = false;
    let mut root_seen = false;
    let mut positionals: Vec<&str> = Vec::new();

    let mut i = 1usize;
    while i < rest.len() {
        let arg = rest[i].as_str();
        match arg {
            "--help" | "-h" => help = true,
            "--json" => json = true,
            "--quiet" => quiet = true,
            "--target" if sub == "verify" => {
                if target_seen {
                    return emit_failure(
                        fallback_opts,
                        "lingua",
                        1,
                        "invalid-arguments",
                        "--target may be supplied once.",
                    );
                }
                if let Err(detail) = require_flag_value(rest, &mut i, "--target") {
                    return emit_failure(fallback_opts, "lingua", 1, "invalid-arguments", &detail);
                }
                target_seen = true;
            }
            a if sub == "verify" && a.starts_with("--target=") => {
                if target_seen {
                    return emit_failure(
                        fallback_opts,
                        "lingua",
                        1,
                        "invalid-arguments",
                        "--target may be supplied once.",
                    );
                }
                if let Err(detail) = non_empty_inline(a, "--target") {
                    return emit_failure(fallback_opts, "lingua", 1, "invalid-arguments", &detail);
                }
                target_seen = true;
            }
            "--root" if sub == "verify-suite" => {
                if root_seen {
                    return emit_failure(
                        fallback_opts,
                        "lingua",
                        1,
                        "invalid-arguments",
                        "--root may be supplied once.",
                    );
                }
                if let Err(detail) = require_flag_value(rest, &mut i, "--root") {
                    return emit_failure(fallback_opts, "lingua", 1, "invalid-arguments", &detail);
                }
                root_seen = true;
            }
            a if sub == "verify-suite" && a.starts_with("--root=") => {
                if root_seen {
                    return emit_failure(
                        fallback_opts,
                        "lingua",
                        1,
                        "invalid-arguments",
                        "--root may be supplied once.",
                    );
                }
                if let Err(detail) = non_empty_inline(a, "--root") {
                    return emit_failure(fallback_opts, "lingua", 1, "invalid-arguments", &detail);
                }
                root_seen = true;
            }
            "--timeout" => {
                if let Err(detail) =
                    require_flag_value(rest, &mut i, "--timeout").and_then(parse_timeout)
                {
                    return emit_failure(fallback_opts, "lingua", 1, "invalid-arguments", &detail);
                }
            }
            a if a.starts_with("--timeout=") => {
                if let Err(detail) = non_empty_inline(a, "--timeout").and_then(parse_timeout) {
                    return emit_failure(fallback_opts, "lingua", 1, "invalid-arguments", &detail);
                }
            }
            "--env" => {
                if let Err(detail) =
                    require_flag_value(rest, &mut i, "--env").and_then(parse_env_kv)
                {
                    return emit_failure(fallback_opts, "lingua", 1, "invalid-arguments", &detail);
                }
            }
            a if a.starts_with("--env=") => {
                if let Err(detail) = non_empty_inline(a, "--env").and_then(parse_env_kv) {
                    return emit_failure(fallback_opts, "lingua", 1, "invalid-arguments", &detail);
                }
            }
            a if a.starts_with('-') => {
                return emit_failure(
                    fallback_opts,
                    "lingua",
                    1,
                    "invalid-arguments",
                    &format!(
                        "Unknown flag \"{a}\" for \"lingua capsule {sub}\". Allowed: {allowed_text}"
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
            &format!("lingua capsule {sub} requires a <file> positional."),
        );
    }
    if positionals.len() > 1 {
        return emit_failure(
            fallback_opts,
            "lingua",
            1,
            "invalid-arguments",
            &format!(
                "lingua capsule {sub} accepts one <file>; got {}: {}",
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
    let file_path = positionals[0];
    if let Err(err) = std::fs::metadata(file_path)
        && err.kind() == ErrorKind::NotFound
    {
        return match sub {
            "replay" => emit_failure_with_extra(
                opts,
                "lingua capsule replay",
                1,
                "file-not-found",
                &format!("ENOENT: no such file or directory, open '{file_path}'"),
                &[("command", "capsule-replay")],
            ),
            "verify" => emit_failure_with_extra(
                opts,
                "lingua capsule verify",
                1,
                "file-not-found",
                &format!("ENOENT: no such file or directory, open '{file_path}'"),
                &[("command", "capsule-verify"), ("verdict", "inconclusive")],
            ),
            _ => emit_failure_with_extra(
                opts,
                "lingua capsule verify-suite",
                1,
                "suite-read-failed",
                "Invalid regression suite; no code executed.",
                &[
                    ("command", "capsule-verify-suite"),
                    ("verdict", "inconclusive"),
                ],
            ),
        };
    }

    crate::original::run(raw_os)
}

enum ParseOutcome {
    Valid(Value),
    Rejected {
        reason: &'static str,
        detail: String,
    },
    SyntaxFallback,
}

fn js_version_string(v: Option<&Value>) -> String {
    match v {
        None => "undefined".to_string(),
        Some(Value::Null) => "null".to_string(),
        Some(Value::Bool(b)) => b.to_string(),
        Some(Value::String(s)) => s.clone(),
        Some(Value::Number(n)) => n
            .as_f64()
            .map(runcapsule_rs::js::number_to_string)
            .unwrap_or_else(|| n.to_string()),
        Some(Value::Array(items)) => items
            .iter()
            .map(|i| {
                if i.is_null() {
                    String::new()
                } else {
                    js_version_string(Some(i))
                }
            })
            .collect::<Vec<_>>()
            .join(","),
        Some(Value::Object(_)) => "[object Object]".to_string(),
    }
}

fn is_str_field(obj: &serde_json::Map<String, Value>, key: &str) -> bool {
    obj.get(key).is_some_and(Value::is_string)
}

fn is_opt_str_field(obj: &serde_json::Map<String, Value>, key: &str) -> bool {
    obj.get(key).is_none_or(Value::is_string)
}

fn is_opt_array_field(obj: &serde_json::Map<String, Value>, key: &str) -> bool {
    obj.get(key).is_none_or(Value::is_array)
}

fn parse_run_capsule(raw_json: &str) -> ParseOutcome {
    if raw_json.is_empty() {
        return ParseOutcome::Rejected {
            reason: "invalid-json",
            detail: "empty input".to_string(),
        };
    }
    if raw_json.len() > MAX_CAPSULE_BYTES {
        return ParseOutcome::Rejected {
            reason: "oversized",
            detail: format!("{}b", raw_json.len()),
        };
    }
    let Ok(parsed) = serde_json::from_str::<Value>(raw_json) else {
        return ParseOutcome::SyntaxFallback;
    };
    let Some(candidate) = parsed.as_object() else {
        return ParseOutcome::Rejected {
            reason: "invalid-field-type",
            detail: "root not object".to_string(),
        };
    };

    let raw_version = candidate.get("version");
    let valid_int_version = raw_version.and_then(|v| {
        let f = v.as_f64()?;
        (f.is_finite() && f.fract() == 0.0 && f >= 1.0).then_some(f)
    });
    let Some(version) = valid_int_version else {
        return ParseOutcome::Rejected {
            reason: "unsupported-version",
            detail: format!("version={}", js_version_string(raw_version)),
        };
    };
    if version > CURRENT_RUN_CAPSULE_VERSION {
        return ParseOutcome::Rejected {
            reason: "capsule-from-newer-app",
            detail: format!("version={}", runcapsule_rs::js::number_to_string(version)),
        };
    }

    const REQUIRED: [&str; 9] = [
        "capsuleId",
        "createdAt",
        "appVersion",
        "tab",
        "source",
        "input",
        "result",
        "environment",
        "privacy",
    ];
    for key in REQUIRED {
        if !candidate.contains_key(key) {
            return ParseOutcome::Rejected {
                reason: "missing-required-field",
                detail: key.to_string(),
            };
        }
    }

    if !is_str_field(candidate, "capsuleId")
        || !is_str_field(candidate, "createdAt")
        || !is_str_field(candidate, "appVersion")
    {
        return ParseOutcome::Rejected {
            reason: "invalid-field-type",
            detail: "capsuleId / createdAt / appVersion".to_string(),
        };
    }

    let Some(tab) = candidate.get("tab").and_then(Value::as_object) else {
        return ParseOutcome::Rejected {
            reason: "invalid-field-type",
            detail: "tab fields".to_string(),
        };
    };
    if !is_str_field(tab, "name")
        || !is_str_field(tab, "language")
        || !is_str_field(tab, "runtimeMode")
        || !is_str_field(tab, "workflowMode")
    {
        return ParseOutcome::Rejected {
            reason: "invalid-field-type",
            detail: "tab fields".to_string(),
        };
    }

    let Some(source) = candidate.get("source").and_then(Value::as_object) else {
        return ParseOutcome::Rejected {
            reason: "invalid-field-type",
            detail: "source fields".to_string(),
        };
    };
    if !is_str_field(source, "content") || !is_str_field(source, "contentHash") {
        return ParseOutcome::Rejected {
            reason: "invalid-field-type",
            detail: "source fields".to_string(),
        };
    }

    let Some(result) = candidate.get("result").and_then(Value::as_object) else {
        return ParseOutcome::Rejected {
            reason: "invalid-field-type",
            detail: "result.status / durationMs".to_string(),
        };
    };
    let valid_status = result
        .get("status")
        .and_then(Value::as_str)
        .is_some_and(|s| matches!(s, "success" | "error" | "timeout" | "stopped"));
    let valid_duration = result.get("durationMs").is_some_and(Value::is_number);
    if !valid_status || !valid_duration {
        return ParseOutcome::Rejected {
            reason: "invalid-field-type",
            detail: "result.status / durationMs".to_string(),
        };
    }
    if !is_opt_str_field(result, "stdout")
        || !is_opt_str_field(result, "stderr")
        || !is_opt_str_field(result, "errorMessage")
        || !is_opt_array_field(result, "lineResults")
        || !is_opt_array_field(result, "richOutputs")
        || !is_opt_array_field(result, "diagnostics")
    {
        return ParseOutcome::Rejected {
            reason: "invalid-field-type",
            detail: "result optional fields".to_string(),
        };
    }

    let Some(env) = candidate.get("environment").and_then(Value::as_object) else {
        return ParseOutcome::Rejected {
            reason: "invalid-field-type",
            detail: "environment fields".to_string(),
        };
    };
    let valid_platform = env
        .get("platform")
        .and_then(Value::as_str)
        .is_some_and(|p| matches!(p, "web" | "desktop"));
    let git_ok = match env.get("git") {
        None => true,
        Some(Value::Object(git)) => {
            is_opt_str_field(git, "branch") && is_opt_str_field(git, "commit")
        }
        Some(_) => false,
    };
    if !valid_platform
        || !is_str_field(env, "runner")
        || !is_opt_str_field(env, "runtime")
        || !git_ok
    {
        return ParseOutcome::Rejected {
            reason: "invalid-field-type",
            detail: "environment fields".to_string(),
        };
    }

    let Some(input) = candidate.get("input").and_then(Value::as_object) else {
        return ParseOutcome::Rejected {
            reason: "invalid-field-type",
            detail: "input fields".to_string(),
        };
    };
    let args_ok = match input.get("args") {
        None => true,
        Some(Value::Array(items)) => items.iter().all(Value::is_string),
        Some(_) => false,
    };
    if !is_opt_str_field(input, "stdin") || !is_opt_str_field(input, "setName") || !args_ok {
        return ParseOutcome::Rejected {
            reason: "invalid-field-type",
            detail: "input fields".to_string(),
        };
    }

    let Some(privacy) = candidate.get("privacy").and_then(Value::as_object) else {
        return ParseOutcome::Rejected {
            reason: "invalid-field-type",
            detail: "privacy fields".to_string(),
        };
    };
    let omitted_ok = privacy
        .get("omittedFields")
        .and_then(Value::as_array)
        .is_some_and(|items| items.iter().all(Value::is_string));
    if !is_str_field(privacy, "redactionVersion") || !omitted_ok {
        return ParseOutcome::Rejected {
            reason: "invalid-field-type",
            detail: "privacy fields".to_string(),
        };
    }

    ParseOutcome::Valid(parsed)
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
    if args.first().map(String::as_str) != Some("capsule") {
        return crate::original::run(&raw_os);
    }

    let rest = &args[1..];
    if rest.is_empty() {
        return emit_failure(
            fallback_opts,
            "lingua",
            1,
            "invalid-arguments",
            "lingua capsule requires a subcommand. Available: validate <file>, replay <file>, verify <file>, verify-suite <suite>",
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
    if matches!(sub, "replay" | "verify" | "verify-suite") {
        return run_capsule_exec_preflight(sub, rest, color, fallback_opts, &raw_os);
    }
    if sub != "validate" {
        return emit_failure(
            fallback_opts,
            "lingua",
            1,
            "invalid-arguments",
            &format!(
                "Unknown capsule subcommand \"{sub}\". Available: validate <file>, replay <file>, verify <file>, verify-suite <suite>"
            ),
        );
    }

    let mut json = false;
    let mut quiet = false;
    let mut help = false;
    let mut positionals: Vec<&str> = Vec::new();
    for arg in &rest[1..] {
        match arg.as_str() {
            "--help" | "-h" => help = true,
            "--json" => json = true,
            "--quiet" => quiet = true,
            a if a.starts_with('-') && a != "-" => {
                return emit_failure(
                    fallback_opts,
                    "lingua",
                    1,
                    "invalid-arguments",
                    &format!(
                        "Unknown flag \"{a}\" for \"lingua capsule validate\". Allowed: {CAPSULE_VALIDATE_ALLOWED_FLAGS}"
                    ),
                );
            }
            a => positionals.push(a),
        }
    }

    if !help && positionals.is_empty() {
        return emit_failure(
            fallback_opts,
            "lingua",
            1,
            "invalid-arguments",
            "lingua capsule validate requires a <file> positional.",
        );
    }
    if positionals.len() > 1 {
        return emit_failure(
            fallback_opts,
            "lingua",
            1,
            "invalid-arguments",
            &format!(
                "lingua capsule validate accepts a single <file>; got {}: {}",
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
    let file_path = positionals[0];
    let raw_content = match std::fs::read_to_string(file_path) {
        Ok(content) => content,
        Err(err) if err.kind() == ErrorKind::NotFound => {
            return emit_failure(
                opts,
                "lingua capsule validate",
                1,
                "file-not-found",
                &format!("ENOENT: no such file or directory, open '{file_path}'"),
            );
        }
        Err(_) => return crate::original::run(&raw_os),
    };

    match parse_run_capsule(&raw_content) {
        ParseOutcome::SyntaxFallback => crate::original::run(&raw_os),
        ParseOutcome::Rejected { reason, detail } => {
            emit_failure(opts, "lingua capsule validate", 1, reason, &detail)
        }
        ParseOutcome::Valid(capsule) => {
            let summary = match runcapsule_rs::port::summarize_run_capsule(capsule) {
                Ok(s) => s,
                Err(detail) => {
                    return emit_failure(
                        opts,
                        "lingua",
                        4,
                        "internal-error",
                        &format!("Unexpected internal error: {detail}"),
                    );
                }
            };
            if opts.json {
                let body = format!("{{\"ok\":true,\"summary\":{}}}\n", json_escape(&summary));
                finish_stdout(&body)
            } else if opts.quiet {
                ExitCode::SUCCESS
            } else {
                finish_stdout(&format!("{}\n", render_cli_success(opts.color, &summary)))
            }
        }
    }
}
