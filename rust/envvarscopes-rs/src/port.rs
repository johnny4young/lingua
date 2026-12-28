//! The Rust port of `src/shared/envVarScopes.ts`.

#![forbid(unsafe_code)]

use crate::js;
use serde_json::{Map, Value, json};

const MAX_KEY_LENGTH: usize = 128;
const MAX_VALUE_LENGTH: usize = 32_768;
const MAX_SCOPE_KEYS: usize = 100;

const RESERVED_KEYS: [&str; 7] = ["PATH", "HOME", "USER", "SHELL", "LOGNAME", "PWD", "OLDPWD"];
const TIER_ORDER: [&str; 4] = ["processEnv", "global", "project", "tab"];

fn validate_key_reason(raw_key: &str) -> Option<&'static str> {
    if raw_key.is_empty() {
        return Some("empty");
    }
    if raw_key.encode_utf16().count() > MAX_KEY_LENGTH {
        return Some("too-long");
    }
    let bytes = raw_key.as_bytes();
    let valid_first = bytes[0].is_ascii_alphabetic() || bytes[0] == b'_';
    let valid_rest = bytes[1..]
        .iter()
        .all(|b| b.is_ascii_alphanumeric() || *b == b'_');
    if !(valid_first && valid_rest) {
        return Some(if bytes[0].is_ascii_digit() {
            "invalid-leading-character"
        } else {
            "invalid-character"
        });
    }
    if RESERVED_KEYS.contains(&raw_key) {
        return Some("reserved-prefix");
    }
    None
}

fn js_string_utf16_len(value: &Value) -> Option<usize> {
    if let Value::String(s) = value {
        return Some(s.encode_utf16().count());
    }
    js::string_units(value).map(|units| units.len())
}

fn is_falsy(value: &Value) -> bool {
    match value {
        Value::Null => true,
        Value::Bool(b) => !b,
        Value::Number(n) => n.as_f64().is_some_and(|x| x == 0.0 || x.is_nan()),
        Value::String(s) => s.is_empty(),
        Value::Array(_) => false,
        Value::Object(_) => {
            js::is_undefined(value)
                || js::as_number(value).is_some_and(|x| x == 0.0 || x.is_nan())
                || js::string_units(value).is_some_and(|u| u.is_empty())
        }
    }
}

fn parse_array_index(key: &str) -> Option<u32> {
    if key.is_empty()
        || (key.len() > 1 && key.starts_with('0'))
        || !key.bytes().all(|b| b.is_ascii_digit())
    {
        return None;
    }
    key.parse::<u32>().ok().filter(|&idx| idx < u32::MAX)
}

fn unwrap_object(mut map: Map<String, Value>) -> Map<String, Value> {
    if map.len() == 1
        && map.get("$object").is_some_and(Value::is_object)
        && let Some(Value::Object(inner)) = map.remove("$object")
    {
        return inner;
    }
    map
}

fn is_non_enumerable_marker(map: &Map<String, Value>) -> bool {
    map.len() == 1
        && map.keys().next().is_some_and(|k| {
            matches!(
                k.as_str(),
                "$num" | "$bigint" | "$date" | "$regexp" | "$map" | "$set" | "$bytes" | "$buffer"
            )
        })
}

fn sanitize_scope_map(scope: Option<&Value>) -> Map<String, Value> {
    let mut out = Map::new();
    let Some(value) = scope.filter(|v| !is_falsy(v)) else {
        return out;
    };
    let Value::Object(raw_map) = value else {
        return out;
    };
    if is_non_enumerable_marker(raw_map) {
        return out;
    }
    let map = unwrap_object(raw_map.clone());
    let (mut indexed, mut rest) = (Vec::new(), Vec::new());
    for (k, v) in map {
        if let Some(idx) = parse_array_index(&k) {
            indexed.push((idx, k, v));
        } else {
            rest.push((k, v));
        }
    }
    indexed.sort_by_key(|(idx, _, _)| *idx);
    let mut count = 0usize;
    for (key, val) in indexed.into_iter().map(|(_, k, v)| (k, v)).chain(rest) {
        if count >= MAX_SCOPE_KEYS {
            break;
        }
        if validate_key_reason(&key).is_some() {
            continue;
        }
        let Some(len) = js_string_utf16_len(&val) else {
            continue;
        };
        if len > MAX_VALUE_LENGTH {
            continue;
        }
        out.insert(key, val);
        count += 1;
    }
    out
}

fn require_stack_object(stack: &Value) -> Result<Option<Map<String, Value>>, String> {
    if stack.is_null() {
        return Err("TypeError: Cannot read properties of null (reading 'processEnv')".to_string());
    }
    if js::is_undefined(stack) {
        return Err(
            "TypeError: Cannot read properties of undefined (reading 'processEnv')".to_string(),
        );
    }
    match stack {
        Value::Object(map) if !is_non_enumerable_marker(map) => {
            Ok(Some(unwrap_object(map.clone())))
        }
        _ => Ok(None),
    }
}

/// Port of `validateEnvVarKey` (`src/shared/envVarScopes.ts:72`).
pub fn validate_env_var_key(raw_key: String) -> Result<Value, String> {
    Ok(match validate_key_reason(&raw_key) {
        None => json!({ "ok": true }),
        Some(reason) => json!({ "ok": false, "reason": reason }),
    })
}

/// Port of `sanitizeScope` (`src/shared/envVarScopes.ts:98`).
pub fn sanitize_scope(scope: Option<Value>) -> Result<Value, String> {
    Ok(Value::Object(sanitize_scope_map(scope.as_ref())))
}

/// Port of `mergeEnvScopes` (`src/shared/envVarScopes.ts:118`).
pub fn merge_env_scopes(stack: Value) -> Result<Value, String> {
    let map = require_stack_object(&stack)?;
    let mut merged = Map::new();
    if let Some(ref obj) = map {
        for tier in TIER_ORDER {
            for (k, v) in sanitize_scope_map(obj.get(tier)) {
                merged.insert(k, v);
            }
        }
    }
    Ok(Value::Object(merged))
}

/// Port of `traceEnvScopes` (`src/shared/envVarScopes.ts:134`).
pub fn trace_env_scopes(stack: Value) -> Result<Value, String> {
    let map = require_stack_object(&stack)?;
    let mut trace = Map::new();
    if let Some(ref obj) = map {
        for tier in TIER_ORDER {
            for (k, v) in sanitize_scope_map(obj.get(tier)) {
                trace.insert(k, json!({ "value": v, "from": tier }));
            }
        }
    }
    Ok(Value::Object(trace))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_keys_and_reserved_names() {
        assert_eq!(
            validate_env_var_key("GOOS".into()).unwrap(),
            json!({"ok": true})
        );
        assert_eq!(
            validate_env_var_key("".into()).unwrap(),
            json!({"ok": false, "reason": "empty"})
        );
        assert_eq!(
            validate_env_var_key("1ABC".into()).unwrap(),
            json!({"ok": false, "reason": "invalid-leading-character"})
        );
        assert_eq!(
            validate_env_var_key("A-B".into()).unwrap(),
            json!({"ok": false, "reason": "invalid-character"})
        );
        assert_eq!(
            validate_env_var_key("PATH".into()).unwrap(),
            json!({"ok": false, "reason": "reserved-prefix"})
        );
        assert_eq!(
            validate_env_var_key("A".repeat(129)).unwrap(),
            json!({"ok": false, "reason": "too-long"})
        );
    }

    #[test]
    fn merges_and_traces_with_precedence_and_empty_masking() {
        let stack = json!({
            "processEnv": { "A": "1", "B": "2", "PATH": "/bin" },
            "global": { "A": "g" },
            "tab": { "B": "" }
        });
        assert_eq!(
            merge_env_scopes(stack.clone()).unwrap(),
            json!({ "A": "g", "B": "" })
        );
        assert_eq!(
            trace_env_scopes(stack).unwrap(),
            json!({
                "A": { "value": "g", "from": "global" },
                "B": { "value": "", "from": "tab" }
            })
        );
        assert!(merge_env_scopes(Value::Null).is_err());
        assert!(trace_env_scopes(js::undefined()).is_err());
    }
}
