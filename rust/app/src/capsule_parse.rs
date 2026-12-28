//! Shared `RunCapsule` JSON parser and file loader used by `lingua capsule` and
//! `lingua repro`.

use std::io::ErrorKind;

use serde_json::{Map, Value};

const MAX_CAPSULE_BYTES: usize = 4_194_304;
const CURRENT_RUN_CAPSULE_VERSION: f64 = 1.0;

pub(crate) fn format_fs_open_error(path: &str, err: &std::io::Error) -> String {
    match err.kind() {
        ErrorKind::NotFound => format!("ENOENT: no such file or directory, open '{path}'"),
        ErrorKind::PermissionDenied => format!("EACCES: permission denied, open '{path}'"),
        ErrorKind::IsADirectory => "EISDIR: illegal operation on a directory, read".to_string(),
        ErrorKind::NotADirectory => format!("ENOTDIR: not a directory, open '{path}'"),
        _ => err.to_string(),
    }
}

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
    if let Err(detail) = crate::cli::js_json::check_json_syntax_v8(raw_json) {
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
