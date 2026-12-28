//! Glue from the front door to `runcapsule-rs`, `capsuleverification-rs`,
//! `runtime_targets`, and `js_runner`: owns all four `lingua capsule` subcommands
//! (`validate`, `replay`, `verify`, `verify-suite`) completely in pure Rust across
//! all supported languages (`js`, `ts`, `py`, `go`, `rs`, `rb`, `lua`).

use std::ffi::OsString;
use std::io::{ErrorKind, Write};
use std::path::{Path, PathBuf};
use std::process::ExitCode;
use std::time::{Duration, Instant};

use clap::ArgMatches;
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};

use crate::cli_io::{
    OutputOpts, emit_failure, emit_failure_with_extra, extract_color_flag, finish_stdout,
    json_escape, render_cli_help, render_cli_notice, render_cli_success, resolve_node_path,
    sniff_output_options,
};
use crate::js_runner::{
    DEFAULT_CLI_RUN_TIMEOUT_MS, MIN_CLI_RUN_TIMEOUT_MS, build_cli_runtime_env, emit_execution,
    execute_cli_plan,
};
use crate::runtime_targets::{
    MAX_REGRESSION_SUITE_BYTES, parse_capsule_regression_suite, read_bounded_utf8_file,
    read_regression_target, resolve_capsule_source,
};

const MAX_CAPSULE_BYTES: usize = 4_194_304;
const CURRENT_RUN_CAPSULE_VERSION: f64 = 1.0;
const REGRESSION_SUITE_BUDGET_MS: u64 = 5 * 60_000;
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

fn sha256_hex(text: &str) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let digest = Sha256::digest(text.as_bytes());
    let mut out = String::with_capacity(64);
    for &b in digest.as_slice() {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0f) as usize] as char);
    }
    out
}

fn capsule_program_args(capsule: &Value) -> Vec<String> {
    capsule["input"]["args"]
        .as_array()
        .map(|items| {
            items
                .iter()
                .filter_map(Value::as_str)
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default()
}

// ---------------------------------------------------------------------------
// Shared capsule JSON parser
// ---------------------------------------------------------------------------

pub(crate) enum ParseOutcome {
    Valid(Value),
    Rejected {
        reason: &'static str,
        detail: String,
    },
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

fn is_str_field(obj: &Map<String, Value>, key: &str) -> bool {
    obj.get(key).is_some_and(Value::is_string)
}

fn is_opt_str_field(obj: &Map<String, Value>, key: &str) -> bool {
    obj.get(key).is_none_or(Value::is_string)
}

fn is_opt_array_field(obj: &Map<String, Value>, key: &str) -> bool {
    obj.get(key).is_none_or(Value::is_array)
}

pub(crate) fn parse_run_capsule(raw_json: &str) -> ParseOutcome {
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
    if let Err(detail) = crate::js_json::check_json_syntax_v8(raw_json) {
        return ParseOutcome::Rejected {
            reason: "invalid-json",
            detail,
        };
    }
    let parsed = match serde_json::from_str::<Value>(raw_json) {
        Ok(v) => v,
        Err(err) => {
            return ParseOutcome::Rejected {
                reason: "invalid-json",
                detail: err.to_string(),
            };
        }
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

pub(crate) fn load_capsule(file_path: &str) -> Result<Value, (&'static str, String)> {
    let raw = std::fs::read(file_path).map_err(|err| {
        let reason = if err.kind() == ErrorKind::NotFound {
            "file-not-found"
        } else {
            "read-failed"
        };
        (reason, format_fs_open_error(file_path, &err))
    })?;
    let text = String::from_utf8_lossy(&raw);
    match parse_run_capsule(&text) {
        ParseOutcome::Valid(v) => Ok(v),
        ParseOutcome::Rejected { reason, detail } => Err((reason, detail)),
    }
}

fn parse_baseline_for_suite(raw: &str) -> Result<Value, String> {
    match parse_run_capsule(raw) {
        ParseOutcome::Valid(v) => Ok(v),
        ParseOutcome::Rejected { reason, .. } => Err(reason.to_string()),
    }
}

// ---------------------------------------------------------------------------
// `capsule replay`
// ---------------------------------------------------------------------------

fn run_replay(
    file_path: &str,
    timeout_ms: Option<u64>,
    env_pairs: &[(&str, &str)],
    opts: OutputOpts,
) -> ExitCode {
    let label = "lingua capsule replay";
    let capsule = match load_capsule(file_path) {
        Ok(c) => c,
        Err((reason, detail)) => {
            return emit_failure_with_extra(
                opts,
                label,
                1,
                reason,
                &detail,
                &[("command", "capsule-replay")],
            );
        }
    };

    let capsule_id = capsule["capsuleId"].as_str().unwrap_or("").to_string();
    let language = capsule["tab"]["language"].as_str().unwrap_or("");
    let runtime_mode = capsule["tab"]["runtimeMode"].as_str().unwrap_or("");
    let source_content = capsule["source"]["content"].as_str().unwrap_or("");
    let recorded_hash = capsule["source"]["contentHash"].as_str().unwrap_or("");
    let recorded_status = capsule["result"]["status"]
        .as_str()
        .unwrap_or("")
        .to_string();
    let extra_ids = [
        ("command", "capsule-replay"),
        ("capsuleId", capsule_id.as_str()),
    ];

    if sha256_hex(source_content) != recorded_hash {
        return emit_failure_with_extra(
            opts,
            label,
            1,
            "content-hash-mismatch",
            "Capsule source content does not match its recorded SHA-256 hash; refusing to execute it.",
            &extra_ids,
        );
    }

    let env = match build_cli_runtime_env(env_pairs) {
        Ok(e) => e,
        Err(detail) => {
            return emit_failure_with_extra(
                opts,
                label,
                1,
                "blocked-environment-variable",
                &detail,
                &extra_ids,
            );
        }
    };

    let prog_args = capsule_program_args(&capsule);
    let plan = match resolve_capsule_source(
        language,
        runtime_mode,
        source_content,
        &capsule_id,
        &prog_args,
        &env,
    ) {
        Ok(p) => p,
        Err(err) => {
            let code = if err.is_internal() { 4 } else { 3 };
            return emit_failure_with_extra(
                opts,
                label,
                code,
                err.reason,
                &err.message,
                &extra_ids,
            );
        }
    };

    let stdin_data = capsule["input"]["stdin"].as_str().map(str::to_string);
    let exec = execute_cli_plan(plan, &env, stdin_data, timeout_ms, !opts.json);
    let run_val = exec.to_json_value();
    let comparison =
        match capsuleverification_rs::port::compare_capsule_streams(capsule.clone(), run_val) {
            Ok(c) => c,
            Err(detail) => {
                return emit_failure_with_extra(
                    opts,
                    label,
                    4,
                    "internal-error",
                    &detail,
                    &extra_ids,
                );
            }
        };

    let cmp_matches = comparison["matches"].as_bool().unwrap_or(false);
    let cmp_status = comparison["status"].as_bool().unwrap_or(false);
    let cmp_stdout = comparison["stdout"].as_bool().unwrap_or(false);
    let cmp_stderr = comparison["stderr"].as_bool().unwrap_or(false);

    let code = emit_execution(
        opts,
        &exec,
        vec![
            ("command", json!("capsule-replay")),
            ("capsuleId", json!(capsule_id)),
            ("recordedStatus", json!(recorded_status)),
            ("comparison", comparison),
        ],
        label,
        !opts.json,
    );
    if !opts.json && !opts.quiet {
        let notice = format!(
            "{label}: {} (status={cmp_status}, stdout={cmp_stdout}, stderr={cmp_stderr})",
            if cmp_matches {
                "recorded output matches"
            } else {
                "recorded output differs"
            }
        );
        let styled = render_cli_notice(opts.color, &notice, cmp_matches);
        let _ = writeln!(std::io::stderr().lock(), "{styled}");
    }
    code
}

// ---------------------------------------------------------------------------
// `capsule verify` (shared by standalone `verify` and `verify-suite`)
// ---------------------------------------------------------------------------

struct VerifyRequest<'a> {
    target_path: Option<&'a str>,
    root_dir: Option<&'a Path>,
    timeout_ms: Option<u64>,
    deadline: Option<Instant>,
    env_pairs: &'a [(&'a str, &'a str)],
    opts: OutputOpts,
    /// When true (called from `verify-suite`), returns the JSON report instead of printing.
    capture_json: bool,
}

fn verification_gate_detail(reason: &str) -> (&'static str, u8) {
    match reason {
        "engine-divergent-baseline" => (
            "The recording came from a different engine than the CLI runtime, so its output is not a comparable baseline.",
            6,
        ),
        "unsupported-runtime-mode" => (
            "Browser-preview baselines require a DOM unavailable to the CLI.",
            3,
        ),
        _ => (
            "The recording cannot supply a complete successful stdout/stderr baseline.",
            6,
        ),
    }
}

fn build_preflight_json(reason: &str, detail: &str, extra: &[(&str, &str)]) -> Value {
    let mut obj = Map::new();
    obj.insert("ok".to_string(), json!(false));
    for &(k, v) in extra {
        obj.insert(k.to_string(), json!(v));
    }
    obj.insert("reason".to_string(), json!(reason));
    obj.insert("detail".to_string(), json!(detail));
    Value::Object(obj)
}

fn verify_capsule_baseline(capsule: &Value, req: &VerifyRequest<'_>) -> (u8, Option<Value>) {
    let label = "lingua capsule verify";
    let capsule_id = capsule["capsuleId"].as_str().unwrap_or("").to_string();
    let language = capsule["tab"]["language"].as_str().unwrap_or("");
    let runtime_mode = capsule["tab"]["runtimeMode"].as_str().unwrap_or("");
    let source_content = capsule["source"]["content"].as_str().unwrap_or("");
    let recorded_hash = capsule["source"]["contentHash"].as_str().unwrap_or("");
    let recorded_runner = capsule["environment"]["runner"]
        .as_str()
        .unwrap_or("")
        .to_string();

    let extra_ids = [
        ("command", "capsule-verify"),
        ("verdict", "inconclusive"),
        ("capsuleId", capsule_id.as_str()),
    ];

    let refuse = |reason: &str, detail: &str, code: u8| -> (u8, Option<Value>) {
        if req.capture_json {
            return (code, Some(build_preflight_json(reason, detail, &extra_ids)));
        }
        let _ = emit_failure_with_extra(req.opts, label, code, reason, detail, &extra_ids);
        (code, None)
    };

    if sha256_hex(source_content) != recorded_hash {
        return refuse(
            "content-hash-mismatch",
            "Capsule source content does not match its recorded SHA-256 hash; refusing to execute it.",
            1,
        );
    }

    match capsuleverification_rs::port::capsule_strict_verification_refusal(capsule.clone()) {
        Ok(None) => {}
        Ok(Some(reason)) => {
            let (detail, code) = verification_gate_detail(&reason);
            return refuse(&reason, detail, code);
        }
        Err(detail) => {
            return refuse("internal-error", &detail, 4);
        }
    }

    let env = match build_cli_runtime_env(req.env_pairs) {
        Ok(e) => e,
        Err(detail) => return refuse("blocked-environment-variable", &detail, 1),
    };

    let effective_source = if let Some(tp) = req.target_path {
        let cwd_buf = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."));
        let root = req.root_dir.unwrap_or(cwd_buf.as_path());
        match read_regression_target(root, tp, language, MAX_REGRESSION_SUITE_BYTES) {
            Ok(text) => text,
            Err(detail) => return refuse("invalid-regression-target", &detail, 1),
        }
    } else {
        source_content.to_string()
    };

    let prog_args = capsule_program_args(capsule);
    let plan = match resolve_capsule_source(
        language,
        runtime_mode,
        &effective_source,
        &capsule_id,
        &prog_args,
        &env,
    ) {
        Ok(p) => p,
        Err(err) => {
            let code = if err.is_internal() { 4 } else { 3 };
            return refuse(err.reason, &err.message, code);
        }
    };

    let requested_timeout = req.timeout_ms.unwrap_or(DEFAULT_CLI_RUN_TIMEOUT_MS);
    let remaining = req.deadline.map(|dl| {
        dl.checked_duration_since(Instant::now())
            .map_or(0u64, |d| d.as_millis() as u64)
    });
    let budget_capped = remaining.is_some_and(|rem| rem < requested_timeout);
    if let Some(rem) = remaining
        && rem < MIN_CLI_RUN_TIMEOUT_MS
    {
        for p in &plan.cleanup_paths {
            let _ = std::fs::remove_dir_all(p);
        }
        return refuse(
            "suite-budget-exhausted",
            "The total suite execution budget is exhausted.",
            6,
        );
    }
    let effective_timeout = match remaining {
        Some(rem) => Some(requested_timeout.min(rem)),
        None => req.timeout_ms,
    };

    let stdin_data = capsule["input"]["stdin"].as_str().map(str::to_string);
    let exec = execute_cli_plan(plan, &env, stdin_data, effective_timeout, false);
    let budget_exhausted = budget_capped && exec.status == "timeout";

    let run_val = exec.to_json_value();
    let comparison = match capsuleverification_rs::port::compare_capsule_streams(
        capsule.clone(),
        run_val.clone(),
    ) {
        Ok(c) => c,
        Err(detail) => return refuse("internal-error", &detail, 4),
    };

    let cmp_matches = comparison["matches"].as_bool().unwrap_or(false);
    let cmp_status = comparison["status"].as_bool().unwrap_or(false);
    let cmp_stdout = comparison["stdout"].as_bool().unwrap_or(false);
    let cmp_stderr = comparison["stderr"].as_bool().unwrap_or(false);

    let incomplete = exec.truncated.is_some_and(|(o, e)| o || e)
        || matches!(exec.status, "timeout" | "stopped")
        || matches!(
            exec.reason,
            Some("missing-runtime" | "spawn-failed" | "prepare-failed")
        );
    let verdict = if incomplete {
        "inconclusive"
    } else if cmp_matches {
        "pass"
    } else {
        "fail"
    };
    let verify_reason: Option<&str> = if budget_exhausted {
        Some("suite-budget-exhausted")
    } else if incomplete {
        Some(exec.reason.unwrap_or("incomplete-execution"))
    } else if let Some(r) = exec.reason {
        Some(r)
    } else if verdict == "fail" {
        Some("output-drift")
    } else {
        None
    };

    let mut result_obj = Map::new();
    result_obj.insert("ok".to_string(), json!(verdict == "pass"));
    result_obj.insert("command".to_string(), json!("capsule-verify"));
    result_obj.insert("capsuleId".to_string(), json!(capsule_id));
    result_obj.insert(
        "sourceMode".to_string(),
        json!(if req.target_path.is_some() {
            "current-target"
        } else {
            "captured"
        }),
    );
    if let Some(tp) = req.target_path {
        result_obj.insert("target".to_string(), json!(tp));
    }
    result_obj.insert("verdict".to_string(), json!(verdict));
    result_obj.insert("comparison".to_string(), comparison);
    result_obj.insert("recordedRuntime".to_string(), json!(recorded_runner));
    result_obj.insert("actualRuntime".to_string(), json!(exec.runtime));
    if let Some(r) = verify_reason {
        result_obj.insert("reason".to_string(), json!(r));
    }
    result_obj.insert("run".to_string(), run_val);
    let result_val = Value::Object(result_obj);

    let exit_code: u8 = if budget_exhausted {
        6
    } else if exec.status != "success" {
        if exec.reason == Some("missing-runtime") {
            3
        } else {
            2
        }
    } else {
        match verdict {
            "pass" => 0,
            "fail" => 5,
            _ => 6,
        }
    };

    if req.capture_json {
        return (exit_code, Some(result_val));
    }

    if req.opts.json {
        let body = serde_json::to_string(&result_val).unwrap_or_default();
        let _ = finish_stdout(&format!("{body}\n"));
    } else {
        let _ = emit_execution(req.opts, &exec, Vec::new(), label, true);
        if !req.opts.quiet {
            let reason_part = verify_reason.map(|r| format!(" ({r})")).unwrap_or_default();
            let notice = format!(
                "{label}: {verdict}{reason_part} (status={cmp_status}, stdout={cmp_stdout}, stderr={cmp_stderr}, recorded={recorded_runner}, actual={})",
                exec.runtime
            );
            let styled = render_cli_notice(req.opts.color, &notice, verdict == "pass");
            let _ = writeln!(std::io::stderr().lock(), "{styled}");
        }
    }

    (exit_code, None)
}

fn run_verify(
    file_path: &str,
    target_path: Option<&str>,
    timeout_ms: Option<u64>,
    env_pairs: &[(&str, &str)],
    opts: OutputOpts,
) -> ExitCode {
    let label = "lingua capsule verify";
    let capsule = match load_capsule(file_path) {
        Ok(c) => c,
        Err((reason, detail)) => {
            return emit_failure_with_extra(
                opts,
                label,
                1,
                reason,
                &detail,
                &[("command", "capsule-verify"), ("verdict", "inconclusive")],
            );
        }
    };
    let req = VerifyRequest {
        target_path,
        root_dir: None,
        timeout_ms,
        deadline: None,
        env_pairs,
        opts,
        capture_json: false,
    };
    let (code, _) = verify_capsule_baseline(&capsule, &req);
    ExitCode::from(code)
}

// ---------------------------------------------------------------------------
// `capsule verify-suite`
// ---------------------------------------------------------------------------

fn run_verify_suite(
    file_path: &str,
    root_opt: Option<&str>,
    timeout_ms: Option<u64>,
    env_pairs: &[(&str, &str)],
    opts: OutputOpts,
) -> ExitCode {
    let label = "lingua capsule verify-suite";
    let deadline = Instant::now() + Duration::from_millis(REGRESSION_SUITE_BUDGET_MS);
    let fail = |reason: &str| {
        emit_failure_with_extra(
            opts,
            label,
            1,
            reason,
            "Invalid regression suite; no code executed.",
            &[
                ("command", "capsule-verify-suite"),
                ("verdict", "inconclusive"),
            ],
        )
    };

    let raw = match read_bounded_utf8_file(Path::new(file_path), MAX_REGRESSION_SUITE_BYTES) {
        Ok(text) => text,
        Err("suite-too-large") => return fail("suite-too-large"),
        Err(_) => return fail("suite-read-failed"),
    };

    let suite_cases = match parse_capsule_regression_suite(&raw, parse_baseline_for_suite) {
        Ok(c) => c,
        Err(reason) => return fail(&reason),
    };

    let root_dir: PathBuf = match root_opt {
        Some(r) => resolve_node_path(r).unwrap_or_else(|_| PathBuf::from(r)),
        None => std::env::current_dir().unwrap_or_else(|_| PathBuf::from(".")),
    };

    // Validate every baseline hash and target before running case 1.
    for case in &suite_cases {
        let src = case.baseline["source"]["content"].as_str().unwrap_or("");
        let hash = case.baseline["source"]["contentHash"]
            .as_str()
            .unwrap_or("");
        if sha256_hex(src) != hash {
            return fail("content-hash-mismatch");
        }
        let lang = case.baseline["tab"]["language"].as_str().unwrap_or("");
        if read_regression_target(&root_dir, &case.target, lang, MAX_REGRESSION_SUITE_BYTES)
            .is_err()
        {
            return fail("invalid-regression-target");
        }
    }

    let mut case_reports: Vec<Value> = Vec::with_capacity(suite_cases.len());
    let mut exits: Vec<u8> = Vec::with_capacity(suite_cases.len());

    for case in &suite_cases {
        let remaining_ms = deadline
            .checked_duration_since(Instant::now())
            .map_or(0u64, |d| d.as_millis() as u64);
        if remaining_ms <= MIN_CLI_RUN_TIMEOUT_MS {
            exits.push(6);
            case_reports.push(json!({
                "id": case.id,
                "name": case.name,
                "target": case.target,
                "ok": false,
                "verdict": "inconclusive",
                "skipped": true,
                "reason": "suite-budget-exhausted",
            }));
            continue;
        }
        let req = VerifyRequest {
            target_path: Some(&case.target),
            root_dir: Some(&root_dir),
            timeout_ms,
            deadline: Some(deadline),
            env_pairs,
            opts: OutputOpts {
                json: true,
                quiet: false,
                color: opts.color,
            },
            capture_json: true,
        };
        let (code, report_opt) = verify_capsule_baseline(&case.baseline, &req);
        exits.push(code);
        let mut merged = match report_opt {
            Some(Value::Object(m)) => m,
            _ => Map::new(),
        };
        merged.insert("id".to_string(), json!(case.id));
        merged.insert("name".to_string(), json!(case.name));
        merged.insert("target".to_string(), json!(case.target));
        merged.insert("exitCode".to_string(), json!(code));
        case_reports.push(Value::Object(merged));
    }

    let total = case_reports.len();
    let passed = case_reports
        .iter()
        .filter(|c| c.get("verdict").and_then(Value::as_str) == Some("pass"))
        .count();
    let failed = case_reports
        .iter()
        .filter(|c| c.get("verdict").and_then(Value::as_str) == Some("fail"))
        .count();
    let inconclusive = case_reports
        .iter()
        .filter(|c| c.get("verdict").and_then(Value::as_str) == Some("inconclusive"))
        .count();
    let skipped = case_reports
        .iter()
        .filter(|c| c.get("skipped").and_then(Value::as_bool) == Some(true))
        .count();
    let verdict = if failed > 0 {
        "fail"
    } else if inconclusive > 0 {
        "inconclusive"
    } else {
        "pass"
    };

    if opts.json {
        let report = json!({
            "ok": verdict == "pass",
            "command": "capsule-verify-suite",
            "suiteVersion": 1,
            "verdict": verdict,
            "summary": {
                "total": total,
                "passed": passed,
                "failed": failed,
                "inconclusive": inconclusive,
                "skipped": skipped,
            },
            "cases": case_reports,
        });
        let body = serde_json::to_string(&report).unwrap_or_default();
        let _ = finish_stdout(&format!("{body}\n"));
    } else if !opts.quiet {
        let _ = finish_stdout(&format!(
            "lingua capsule verify-suite: {verdict} ({passed}/{total} passed, {failed} drift, {inconclusive} inconclusive)\n"
        ));
    }

    if verdict == "fail" {
        return ExitCode::from(5);
    }
    if let Some(&err_code) = exits.iter().find(|&&c| c > 0 && c < 5) {
        return ExitCode::from(err_code);
    }
    if verdict == "inconclusive" {
        ExitCode::from(6)
    } else {
        ExitCode::SUCCESS
    }
}

// ---------------------------------------------------------------------------
// Argument parsing & top-level dispatch
// ---------------------------------------------------------------------------

fn run_capsule_exec(
    sub: &str,
    rest: &[String],
    color: crate::cli_io::ColorMode,
    fallback_opts: OutputOpts,
) -> ExitCode {
    let allowed_text = match sub {
        "replay" => CAPSULE_REPLAY_ALLOWED_FLAGS,
        "verify" => CAPSULE_VERIFY_ALLOWED_FLAGS,
        _ => CAPSULE_VERIFY_SUITE_ALLOWED_FLAGS,
    };
    let mut json = false;
    let mut quiet = false;
    let mut help = false;
    let mut target_val: Option<&str> = None;
    let mut root_val: Option<&str> = None;
    let mut timeout_ms: Option<u64> = None;
    let mut env_pairs: Vec<(&str, &str)> = Vec::new();
    let mut positionals: Vec<&str> = Vec::new();

    let mut i = 1usize;
    while i < rest.len() {
        let arg = rest[i].as_str();
        match arg {
            "--help" | "-h" => help = true,
            "--json" => json = true,
            "--quiet" => quiet = true,
            "--target" if sub == "verify" => {
                if target_val.is_some() {
                    return emit_failure(
                        fallback_opts,
                        "lingua",
                        1,
                        "invalid-arguments",
                        "--target may be supplied once.",
                    );
                }
                match require_flag_value(rest, &mut i, "--target") {
                    Ok(v) => target_val = Some(v),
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
            a if sub == "verify" && a.starts_with("--target=") => {
                if target_val.is_some() {
                    return emit_failure(
                        fallback_opts,
                        "lingua",
                        1,
                        "invalid-arguments",
                        "--target may be supplied once.",
                    );
                }
                match non_empty_inline(a, "--target") {
                    Ok(v) => target_val = Some(v),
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
            "--root" if sub == "verify-suite" => {
                if root_val.is_some() {
                    return emit_failure(
                        fallback_opts,
                        "lingua",
                        1,
                        "invalid-arguments",
                        "--root may be supplied once.",
                    );
                }
                match require_flag_value(rest, &mut i, "--root") {
                    Ok(v) => root_val = Some(v),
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
            a if sub == "verify-suite" && a.starts_with("--root=") => {
                if root_val.is_some() {
                    return emit_failure(
                        fallback_opts,
                        "lingua",
                        1,
                        "invalid-arguments",
                        "--root may be supplied once.",
                    );
                }
                match non_empty_inline(a, "--root") {
                    Ok(v) => root_val = Some(v),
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
            "--env" => match require_flag_value(rest, &mut i, "--env").and_then(parse_env_kv) {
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
    match sub {
        "replay" => run_replay(file_path, timeout_ms, &env_pairs, opts),
        "verify" => run_verify(file_path, target_val, timeout_ms, &env_pairs, opts),
        _ => run_verify_suite(file_path, root_val, timeout_ms, &env_pairs, opts),
    }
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
        return run_capsule_exec(sub, rest, color, fallback_opts);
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
    let capsule = match load_capsule(file_path) {
        Ok(c) => c,
        Err((reason, detail)) => {
            return emit_failure(opts, "lingua capsule validate", 1, reason, &detail);
        }
    };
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
