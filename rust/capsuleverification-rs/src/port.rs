//! The Rust port of `src/shared/capsuleVerification.ts`.

#![forbid(unsafe_code)]

use crate::js;
use serde_json::{Value, json};

const CLI_OUTPUT_PAYLOAD_BYTES: usize = 1_048_576 - 34;

const CAPSULE_RUNTIMES: [&str; 9] = [
    "web-worker",
    "node",
    "deno",
    "bun",
    "browser-preview",
    "pyodide",
    "ruby-wasm",
    "go-wasm",
    "local-process",
];

const OMITTED_PREFIXES: [&str; 6] = [
    "source",
    "input",
    "result.stdout",
    "result.stderr",
    "result.lineResults",
    "result.richOutputs",
];

static UNDEFINED: std::sync::LazyLock<Value> = std::sync::LazyLock::new(js::undefined);

fn require_prop<'a>(obj: &'a Value, prop: &str) -> Result<&'a Value, String> {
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
    Ok(obj
        .as_object()
        .and_then(|m| m.get(prop))
        .unwrap_or(&UNDEFINED))
}

fn js_strict_eq(a: &Value, b: &Value) -> bool {
    if js::is_undefined(a) && js::is_undefined(b) {
        return true;
    }
    if let (Some(na), Some(nb)) = (
        a.as_f64().or_else(|| js::as_number(a)),
        b.as_f64().or_else(|| js::as_number(b)),
    ) {
        return na == nb;
    }
    if let (Some(ua), Some(ub)) = (js::string_units(a), js::string_units(b)) {
        return ua == ub;
    }
    match (a, b) {
        (Value::Null, Value::Null) => true,
        (Value::Bool(x), Value::Bool(y)) => x == y,
        (Value::String(x), Value::String(y)) => x == y,
        (Value::Object(ma), Value::Object(mb))
            if ma.len() == 1
                && mb.len() == 1
                && ma.contains_key("$bigint")
                && mb.contains_key("$bigint") =>
        {
            ma.get("$bigint") == mb.get("$bigint")
        }
        _ => false,
    }
}

fn utf8_value_len(v: &Value) -> usize {
    if let Some(s) = v.as_str() {
        return s.len();
    }
    if let Some(units) = js::string_units(v) {
        return String::from_utf16_lossy(&units).len();
    }
    0
}

fn is_truthy_value(v: &Value) -> bool {
    match v {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().is_some_and(|x| x != 0.0 && !x.is_nan()),
        Value::String(s) => !s.is_empty(),
        Value::Array(_) => true,
        Value::Object(map) => {
            !js::is_undefined(v)
                && js::as_number(v).is_none_or(|x| x != 0.0 && !x.is_nan())
                && js::string_units(v).is_none_or(|u| !u.is_empty())
                && !(map.len() == 1 && map.get("$bigint").and_then(Value::as_str) == Some("0"))
        }
    }
}

fn nullish_empty_string(v: &Value) -> &Value {
    static EMPTY: std::sync::LazyLock<Value> =
        std::sync::LazyLock::new(|| Value::String(String::new()));
    if v.is_null() || js::is_undefined(v) {
        &EMPTY
    } else {
        v
    }
}

fn is_truthy_length(v: &Value) -> bool {
    if let Some(units) = js::string_units(v) {
        return !units.is_empty();
    }
    match v {
        Value::Array(items) => !items.is_empty(),
        Value::String(s) => !s.is_empty(),
        Value::Object(map) => {
            if map.len() == 1
                && let Some(items) = map
                    .get("$bytes")
                    .or_else(|| map.get("$buffer"))
                    .and_then(Value::as_array)
            {
                return !items.is_empty();
            }
            map.get("length").is_some_and(is_truthy_value)
        }
        _ => false,
    }
}

fn capsule_runtime_of(capsule: &Value) -> Result<Option<&'static str>, String> {
    let env = require_prop(capsule, "environment")?;
    let recorded = require_prop(env, "runtime")?;
    if let Some(s) = recorded.as_str()
        && let Some(&rt) = CAPSULE_RUNTIMES.iter().find(|&&r| r == s)
    {
        return Ok(Some(rt));
    }
    let tab = require_prop(capsule, "tab")?;
    let lang = require_prop(tab, "language")?.as_str().unwrap_or("");
    let mode = require_prop(tab, "runtimeMode")?.as_str().unwrap_or("");
    if matches!(lang, "javascript" | "typescript") {
        let inferred = match mode {
            "worker" => Some("web-worker"),
            "node" => Some("node"),
            "browser-preview" => Some("browser-preview"),
            "deno" => Some("deno"),
            "bun" => Some("bun"),
            _ => None,
        };
        return Ok(inferred);
    }
    if require_prop(env, "platform")?.as_str() != Some("web") {
        return Ok(None);
    }
    Ok(match lang {
        "python" => Some("pyodide"),
        "ruby" => Some("ruby-wasm"),
        _ => None,
    })
}

fn matches_omitted_field(field: &str) -> bool {
    OMITTED_PREFIXES
        .iter()
        .any(|p| field == *p || field.strip_prefix(p).is_some_and(|r| r.starts_with('.')))
}

/// Port of `compareCapsuleStreams` (`src/shared/capsuleVerification.ts:52`).
pub fn compare_capsule_streams(capsule: Value, actual: Value) -> Result<Value, String> {
    let res = require_prop(&capsule, "result")?;
    let status = js_strict_eq(
        require_prop(res, "status")?,
        require_prop(&actual, "status")?,
    );
    let stdout = js_strict_eq(
        nullish_empty_string(require_prop(res, "stdout")?),
        require_prop(&actual, "stdout")?,
    );
    let stderr = js_strict_eq(
        nullish_empty_string(require_prop(res, "stderr")?),
        require_prop(&actual, "stderr")?,
    );
    Ok(
        json!({ "matches": status && stdout && stderr, "status": status, "stdout": stdout, "stderr": stderr }),
    )
}

/// Port of `capsuleStrictVerificationRefusal` (`src/shared/capsuleVerification.ts:66`).
pub fn capsule_strict_verification_refusal(capsule: Value) -> Result<Option<String>, String> {
    let runtime = capsule_runtime_of(&capsule)?;
    let env = require_prop(&capsule, "environment")?;
    let recorded = require_prop(env, "runtime")?;
    let tab = require_prop(&capsule, "tab")?;
    let language = require_prop(tab, "language")?.as_str().unwrap_or("");

    let unknown = !js::is_undefined(recorded)
        && match (recorded, runtime) {
            (Value::Null, None) => false,
            (Value::String(r), Some(rt)) => r.as_str() != rt,
            _ => true,
        };
    let divergent = unknown
        || runtime.is_some_and(|rt| matches!(rt, "pyodide" | "ruby-wasm" | "go-wasm"))
        || (runtime.is_none() && matches!(language, "python" | "go"));
    if divergent {
        return Ok(Some("engine-divergent-baseline".to_string()));
    }

    let res = require_prop(&capsule, "result")?;
    if require_prop(res, "status")?.as_str() != Some("success") {
        return Ok(Some("unsupported-baseline-status".to_string()));
    }
    let privacy = require_prop(&capsule, "privacy")?;
    let omitted = require_prop(privacy, "omittedFields")?;
    if omitted.is_null() {
        return Err("TypeError: Cannot read properties of null (reading 'some')".to_string());
    }
    if js::is_undefined(omitted) {
        return Err("TypeError: Cannot read properties of undefined (reading 'some')".to_string());
    }
    let Value::Array(fields) = omitted else {
        return Err("TypeError: capsule.privacy.omittedFields.some is not a function".to_string());
    };
    if fields.iter().any(|f| {
        if let Some(s) = f.as_str() {
            matches_omitted_field(s)
        } else if let Some(units) = js::string_units(f) {
            matches_omitted_field(&String::from_utf16_lossy(&units))
        } else {
            false
        }
    }) {
        return Ok(Some("incomplete-baseline".to_string()));
    }
    if is_truthy_length(require_prop(res, "lineResults")?)
        || is_truthy_length(require_prop(res, "richOutputs")?)
    {
        return Ok(Some("unsupported-baseline-output".to_string()));
    }
    let stdout_len = utf8_value_len(nullish_empty_string(require_prop(res, "stdout")?));
    let stderr_len = utf8_value_len(nullish_empty_string(require_prop(res, "stderr")?));
    if stdout_len > CLI_OUTPUT_PAYLOAD_BYTES || stderr_len > CLI_OUTPUT_PAYLOAD_BYTES {
        return Ok(Some("incomplete-baseline".to_string()));
    }
    if require_prop(tab, "runtimeMode")?.as_str() == Some("browser-preview") {
        return Ok(Some("unsupported-runtime-mode".to_string()));
    }
    Ok(None)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn compares_streams_and_detects_verification_refusals() {
        let cap = json!({
            "tab": { "language": "javascript", "runtimeMode": "worker" },
            "result": { "status": "success", "stdout": "3\n" },
            "environment": { "platform": "web", "runner": "javascript" },
            "privacy": { "omittedFields": [] }
        });
        assert_eq!(
            compare_capsule_streams(
                cap.clone(),
                json!({ "status": "success", "stdout": "3\n", "stderr": "" })
            )
            .unwrap(),
            json!({ "matches": true, "status": true, "stdout": true, "stderr": true })
        );
        assert_eq!(capsule_strict_verification_refusal(cap).unwrap(), None);

        let pyodide = json!({
            "tab": { "language": "python", "runtimeMode": "worker" },
            "result": { "status": "success", "stdout": "ok" },
            "environment": { "platform": "web", "runner": "python" },
            "privacy": { "omittedFields": [] }
        });
        assert_eq!(
            capsule_strict_verification_refusal(pyodide).unwrap(),
            Some("engine-divergent-baseline".to_string())
        );

        let omitted = json!({
            "tab": { "language": "javascript", "runtimeMode": "node" },
            "result": { "status": "success", "stdout": "ok" },
            "environment": { "platform": "desktop", "runner": "node" },
            "privacy": { "omittedFields": ["result.stdout"] }
        });
        assert_eq!(
            capsule_strict_verification_refusal(omitted).unwrap(),
            Some("incomplete-baseline".to_string())
        );
    }
}
