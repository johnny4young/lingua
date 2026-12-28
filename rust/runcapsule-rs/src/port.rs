//! The Rust port of `src/shared/runCapsule.ts`.

#![forbid(unsafe_code)]

use crate::js;
use serde_json::{Map, Value};

const MAX_STREAM_BYTES: usize = 1_048_576;
const DENY_SUBSTRINGS: [&str; 22] = [
    "content",
    "code",
    "source",
    "snippet",
    "file",
    "path",
    "apikey",
    "api_key",
    "secret",
    "credential",
    "authorization",
    "privatekey",
    "private_key",
    "accesskey",
    "access_key",
    "licensekey",
    "license_key",
    "token",
    "password",
    "email",
    "name",
    "project",
];

static UNDEFINED_MARKER: std::sync::LazyLock<Value> = std::sync::LazyLock::new(js::undefined);

fn require_prop<'a>(obj: &'a Value, prop: &str) -> Result<Option<&'a Value>, String> {
    if obj.is_null() {
        return Err(format!(
            "TypeError: Cannot read properties of null (reading '{prop}')"
        ));
    }
    if js::is_undefined(obj) {
        return Err(format!(
            "TypeError: Cannot read properties of undefined (reading '{prop}')"
        ));
    }
    Ok(obj.as_object().and_then(|map| map.get(prop)))
}

fn require_present<'a>(obj: &'a Value, prop: &str) -> Result<&'a Value, String> {
    Ok(require_prop(obj, prop)?.unwrap_or(&UNDEFINED_MARKER))
}

fn truncate_utf8_bytes(value: &str, max_bytes: usize) -> String {
    if value.len() <= max_bytes {
        return value.to_string();
    }
    value[..value.floor_char_boundary(max_bytes)].to_string()
}

fn is_sensitive_key(key: &str) -> bool {
    let lower = key.to_lowercase();
    DENY_SUBSTRINGS.iter().any(|deny| lower.contains(deny))
}

fn is_sensitive_value(value: &Value) -> bool {
    match value {
        Value::Null | Value::Bool(_) | Value::Number(_) | Value::String(_) => false,
        Value::Object(_) => !(js::as_number(value).is_some() || js::string_units(value).is_some()),
        Value::Array(_) => true,
    }
}

fn is_js_object(value: &Value) -> bool {
    let Value::Object(map) = value else {
        return false;
    };
    !(map.len() == 1
        && map
            .keys()
            .next()
            .is_some_and(|k| matches!(k.as_str(), "$undefined" | "$num" | "$bigint" | "$utf16")))
}

fn redact_object(value: &Value) -> (Value, bool) {
    let Some(raw_map) = value.as_object() else {
        return (Value::Object(Map::new()), false);
    };
    let mut surviving = Map::new();
    let mut dropped_any = false;
    if raw_map.len() == 1
        && let Some(items) = raw_map
            .get("$bytes")
            .or_else(|| raw_map.get("$buffer"))
            .and_then(Value::as_array)
    {
        for (i, b) in items.iter().enumerate() {
            surviving.insert(i.to_string(), b.clone());
        }
        return (Value::Object(surviving), false);
    }
    if raw_map.len() == 1
        && raw_map
            .keys()
            .next()
            .is_some_and(|k| matches!(k.as_str(), "$date" | "$regexp" | "$map" | "$set"))
    {
        return (Value::Object(surviving), false);
    }
    let map = if raw_map.len() == 1
        && let Some(Value::Object(inner)) = raw_map.get("$object")
    {
        inner
    } else {
        raw_map
    };
    for (k, v) in map {
        if is_sensitive_key(k) || is_sensitive_value(v) {
            dropped_any = true;
        } else {
            surviving.insert(k.clone(), v.clone());
        }
    }
    (Value::Object(surviving), dropped_any)
}

fn to_js_number(value: &Value) -> f64 {
    if let Some(n) = value.as_f64().or_else(|| js::as_number(value)) {
        return n;
    }
    match value {
        Value::Null => 0.0,
        Value::Bool(b) => {
            if *b {
                1.0
            } else {
                0.0
            }
        }
        Value::String(s) => {
            let trimmed = s.trim();
            if trimmed.is_empty() {
                0.0
            } else if trimmed == "Infinity" || trimmed == "+Infinity" {
                f64::INFINITY
            } else if trimmed == "-Infinity" {
                f64::NEG_INFINITY
            } else if matches!(
                trimmed.to_ascii_lowercase().as_str(),
                "inf" | "+inf" | "-inf" | "infinity" | "+infinity" | "-infinity" | "nan"
            ) {
                f64::NAN
            } else if let Some(hex) = trimmed
                .strip_prefix("0x")
                .or_else(|| trimmed.strip_prefix("0X"))
            {
                u64::from_str_radix(hex, 16).map_or(f64::NAN, |v| v as f64)
            } else {
                trimmed.parse::<f64>().unwrap_or(f64::NAN)
            }
        }
        _ => f64::NAN,
    }
}

fn to_js_string(value: &Value) -> String {
    if js::is_undefined(value) {
        return "undefined".to_string();
    }
    if let Some(n) = js::as_number(value) {
        return js::number_to_string(n);
    }
    match value {
        Value::Null => "null".to_string(),
        Value::Bool(b) => b.to_string(),
        Value::Number(n) => n
            .as_f64()
            .map(js::number_to_string)
            .unwrap_or_else(|| n.to_string()),
        Value::String(s) => s.clone(),
        Value::Array(items) => items
            .iter()
            .map(|i| {
                if i.is_null() || js::is_undefined(i) {
                    String::new()
                } else {
                    to_js_string(i)
                }
            })
            .collect::<Vec<_>>()
            .join(","),
        Value::Object(_) => "[object Object]".to_string(),
    }
}

fn dedupe_values(existing: &[Value], added: &[String]) -> Vec<Value> {
    let mut out = Vec::new();
    for item in existing {
        if !out.contains(item) {
            out.push(item.clone());
        }
    }
    for field in added {
        let v = Value::String(field.clone());
        if !out.contains(&v) {
            out.push(v);
        }
    }
    out
}

/// Port of `bucketCapsuleSize` (`src/shared/runCapsule.ts:162`).
pub fn bucket_capsule_size(bytes: f64) -> Result<String, String> {
    let bucket = if bytes < 10_240.0 {
        "<10kb"
    } else if bytes < 102_400.0 {
        "<100kb"
    } else if bytes < 1_048_576.0 {
        "<1mb"
    } else if bytes < 4_194_304.0 {
        "<4mb"
    } else {
        ">=4mb"
    };
    Ok(bucket.to_string())
}

/// Port of `sanitizeRunCapsule` (`src/shared/runCapsule.ts:251`).
pub fn sanitize_run_capsule(capsule: Value) -> Result<Value, String> {
    let result_val = require_present(&capsule, "result")?;
    let mut omitted_fields: Vec<String> = Vec::new();

    let mut stdout = require_prop(result_val, "stdout")?.cloned();
    if let Some(Value::String(ref s)) = stdout
        && s.len() > MAX_STREAM_BYTES
    {
        stdout = Some(Value::String(truncate_utf8_bytes(s, MAX_STREAM_BYTES)));
        omitted_fields.push("result.stdout".to_string());
    }

    let mut stderr = require_prop(result_val, "stderr")?.cloned();
    if let Some(Value::String(ref s)) = stderr
        && s.len() > MAX_STREAM_BYTES
    {
        stderr = Some(Value::String(truncate_utf8_bytes(s, MAX_STREAM_BYTES)));
        omitted_fields.push("result.stderr".to_string());
    }

    let env_val = require_present(&capsule, "environment")?;
    let mut dep_summary = require_prop(env_val, "dependencySummary")?.cloned();
    if let Some(ref dep) = dep_summary
        && !dep.is_null()
        && !js::is_undefined(dep)
    {
        if is_js_object(dep) {
            let (surviving, dropped_any) = redact_object(dep);
            dep_summary = Some(surviving);
            if dropped_any {
                omitted_fields.push("environment.dependencySummary".to_string());
            }
        } else {
            dep_summary = Some(js::undefined());
            omitted_fields.push("environment.dependencySummary".to_string());
        }
    }

    let mut sanitised_result = result_val.as_object().cloned().unwrap_or_default();
    if let Some(s) = stdout.filter(|v| !js::is_undefined(v)) {
        sanitised_result.insert("stdout".to_string(), s);
    }
    if let Some(s) = stderr.filter(|v| !js::is_undefined(v)) {
        sanitised_result.insert("stderr".to_string(), s);
    }

    let mut sanitised_env = env_val.as_object().cloned().unwrap_or_default();
    let dep_out = match dep_summary {
        Some(v) if !js::is_undefined(&v) => v,
        _ => js::undefined(),
    };
    sanitised_env.insert("dependencySummary".to_string(), dep_out);

    let privacy_val = require_present(&capsule, "privacy")?;
    let redaction_version = require_prop(privacy_val, "redactionVersion")?
        .cloned()
        .unwrap_or_else(js::undefined);
    let existing_omitted = match require_prop(privacy_val, "omittedFields")? {
        Some(Value::Array(items)) => items.clone(),
        _ => return Err("TypeError: capsule.privacy.omittedFields is not iterable".to_string()),
    };
    let mut sanitised_privacy = Map::new();
    sanitised_privacy.insert("redactionVersion".to_string(), redaction_version);
    sanitised_privacy.insert(
        "omittedFields".to_string(),
        Value::Array(dedupe_values(&existing_omitted, &omitted_fields)),
    );

    let mut out = capsule.as_object().cloned().unwrap_or_default();
    out.insert("result".to_string(), Value::Object(sanitised_result));
    out.insert("environment".to_string(), Value::Object(sanitised_env));
    out.insert("privacy".to_string(), Value::Object(sanitised_privacy));
    Ok(Value::Object(out))
}

/// Port of `summarizeRunCapsule` (`src/shared/runCapsule.ts:684`).
pub fn summarize_run_capsule(capsule: Value) -> Result<String, String> {
    let result_val = require_present(&capsule, "result")?;
    let duration_val = require_present(result_val, "durationMs")?;
    let rounded = js::math_round(to_js_number(duration_val));
    let ms = if rounded.is_nan() {
        f64::NAN
    } else if rounded <= 0.0 {
        0.0
    } else {
        rounded
    };

    let tab_val = require_present(&capsule, "tab")?;
    let language = to_js_string(require_present(tab_val, "language")?);
    let status = to_js_string(require_present(result_val, "status")?);
    let created_at = to_js_string(require_present(&capsule, "createdAt")?);

    Ok(format!(
        "{language} \u{00b7} {status} \u{00b7} {}ms \u{00b7} {created_at}",
        js::number_to_string(ms)
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn buckets_sizes_at_exact_boundaries() {
        assert_eq!(bucket_capsule_size(0.0).unwrap(), "<10kb");
        assert_eq!(bucket_capsule_size(10_240.0).unwrap(), "<100kb");
        assert_eq!(bucket_capsule_size(102_400.0).unwrap(), "<1mb");
        assert_eq!(bucket_capsule_size(1_048_576.0).unwrap(), "<4mb");
        assert_eq!(bucket_capsule_size(4_194_304.0).unwrap(), ">=4mb");
        assert_eq!(bucket_capsule_size(f64::NAN).unwrap(), ">=4mb");
    }

    #[test]
    fn summarizes_and_sanitizes_capsule() {
        let cap = json!({
            "version": 1,
            "capsuleId": "00000000-0000-4000-8000-000000000001",
            "createdAt": "2026-05-21T13:00:00.000Z",
            "appVersion": "2.8.0",
            "tab": { "name": "a.js", "language": "javascript", "runtimeMode": "worker", "workflowMode": "run" },
            "source": { "content": "1+1", "contentHash": "abc" },
            "input": {},
            "result": { "status": "success", "durationMs": 12.6, "stdout": "ok" },
            "environment": { "platform": "web", "runner": "javascript", "dependencySummary": { "ok": true, "apiKey": "x" } },
            "privacy": { "redactionVersion": "2026-05-21.1", "omittedFields": [] }
        });
        assert_eq!(
            summarize_run_capsule(cap.clone()).unwrap(),
            "javascript · success · 13ms · 2026-05-21T13:00:00.000Z"
        );
        let sanitized = sanitize_run_capsule(cap).unwrap();
        assert_eq!(
            sanitized["environment"]["dependencySummary"],
            json!({ "ok": true })
        );
        assert_eq!(
            sanitized["privacy"]["omittedFields"],
            json!(["environment.dependencySummary"])
        );
    }
}
