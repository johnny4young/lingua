//! The Rust port of `src/shared/redaction.ts`.

#![forbid(unsafe_code)]

use crate::js;
use serde_json::{Map, Value, json};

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

fn parse_array_index(key: &str) -> Option<u32> {
    if key.is_empty()
        || (key.len() > 1 && key.starts_with('0'))
        || !key.bytes().all(|b| b.is_ascii_digit())
    {
        return None;
    }
    key.parse::<u32>().ok().filter(|&idx| idx < u32::MAX)
}

fn is_non_enumerable_marker(map: &Map<String, Value>) -> bool {
    map.len() == 1
        && map.keys().next().is_some_and(|k| {
            matches!(
                k.as_str(),
                "$num" | "$bigint" | "$date" | "$regexp" | "$map" | "$set"
            )
        })
}

fn byte_array_entries(map: &Map<String, Value>) -> Option<Vec<(String, Value)>> {
    if map.len() != 1 {
        return None;
    }
    let items = map
        .get("$bytes")
        .or_else(|| map.get("$buffer"))?
        .as_array()?;
    Some(
        items
            .iter()
            .enumerate()
            .map(|(i, b)| (i.to_string(), b.clone()))
            .collect(),
    )
}

fn unwrap_escaped_object(mut map: Map<String, Value>) -> Map<String, Value> {
    if map.len() == 1
        && map.get("$object").is_some_and(Value::is_object)
        && let Some(Value::Object(inner)) = map.remove("$object")
    {
        return inner;
    }
    map
}

fn order_object_entries(map: Map<String, Value>) -> Vec<(String, Value)> {
    let (mut indexed, mut rest) = (Vec::new(), Vec::new());
    for (k, v) in map {
        if let Some(idx) = parse_array_index(&k) {
            indexed.push((idx, k, v));
        } else {
            rest.push((k, v));
        }
    }
    indexed.sort_by_key(|(idx, _, _)| *idx);
    indexed
        .into_iter()
        .map(|(_, k, v)| (k, v))
        .chain(rest)
        .collect()
}

fn unit_to_js_string(unit: u16) -> Value {
    match char::from_u32(u32::from(unit)) {
        Some(ch) => Value::String(ch.to_string()),
        None => js::utf16_string(&[unit]),
    }
}

/// Port of `keyLooksSensitive` (`src/shared/redaction.ts:71`).
pub fn key_looks_sensitive(key: String) -> Result<bool, String> {
    Ok(is_sensitive_key(&key))
}

/// Port of `valueLooksSensitive` (`src/shared/redaction.ts:86`).
pub fn value_looks_sensitive(value: Value) -> Result<bool, String> {
    Ok(is_sensitive_value(&value))
}

/// Port of `redactFlatRecord` (`src/shared/redaction.ts:108`).
pub fn redact_flat_record(record: Value) -> Result<Value, String> {
    if record.is_null() || js::is_undefined(&record) {
        return Err("TypeError: Cannot convert undefined or null to object".to_string());
    }

    let entries: Vec<(String, Value)> = if let Some(units) = js::string_units(&record) {
        units
            .into_iter()
            .enumerate()
            .map(|(i, u)| (i.to_string(), unit_to_js_string(u)))
            .collect()
    } else {
        match record {
            Value::Null => {
                return Err("TypeError: Cannot convert undefined or null to object".to_string());
            }
            Value::Bool(_) | Value::Number(_) => Vec::new(),
            Value::String(s) => s
                .encode_utf16()
                .enumerate()
                .map(|(i, u)| (i.to_string(), unit_to_js_string(u)))
                .collect(),
            Value::Array(items) => items
                .into_iter()
                .enumerate()
                .map(|(i, v)| (i.to_string(), v))
                .collect(),
            Value::Object(map) => {
                if is_non_enumerable_marker(&map) {
                    Vec::new()
                } else if let Some(bytes) = byte_array_entries(&map) {
                    bytes
                } else {
                    order_object_entries(unwrap_escaped_object(map))
                }
            }
        }
    };

    let mut surviving = Map::new();
    let mut dropped = Vec::new();
    for (key, value) in entries {
        if is_sensitive_key(&key) {
            dropped.push(json!({ "key": key, "reason": "key" }));
        } else if is_sensitive_value(&value) {
            dropped.push(json!({ "key": key, "reason": "value" }));
        } else {
            surviving.insert(key, value);
        }
    }
    Ok(json!({ "surviving": surviving, "dropped": dropped }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detects_sensitive_keys() {
        assert!(key_looks_sensitive("apiKey".into()).unwrap());
        assert!(key_looks_sensitive("USER_EMAIL".into()).unwrap());
        assert!(!key_looks_sensitive("durationMs".into()).unwrap());
    }

    #[test]
    fn detects_sensitive_values() {
        assert!(!value_looks_sensitive(Value::Null).unwrap());
        assert!(!value_looks_sensitive(json!("ok")).unwrap());
        assert!(!value_looks_sensitive(json!(42)).unwrap());
        assert!(!value_looks_sensitive(json!(true)).unwrap());
        assert!(!value_looks_sensitive(js::number(f64::NAN)).unwrap());
        assert!(value_looks_sensitive(js::undefined()).unwrap());
        assert!(value_looks_sensitive(json!({"a": 1})).unwrap());
        assert!(value_looks_sensitive(json!([1, 2])).unwrap());
    }

    #[test]
    fn redacts_records_escaped_marker_keys_and_byte_arrays() {
        assert!(redact_flat_record(Value::Null).is_err());
        assert!(redact_flat_record(js::undefined()).is_err());
        let result = redact_flat_record(json!({
            "durationMs": 10, "apiKey": "example-value", "nested": { "a": 1 }, "cleared": null
        }))
        .unwrap();
        assert_eq!(
            result["surviving"],
            json!({ "durationMs": 10, "cleared": null })
        );
        assert_eq!(
            result["dropped"],
            json!([{ "key": "apiKey", "reason": "key" }, { "key": "nested", "reason": "value" }])
        );
        let escaped = redact_flat_record(json!({ "$object": { "$utf16": [65] } })).unwrap();
        assert_eq!(escaped["surviving"], json!({}));
        assert_eq!(
            escaped["dropped"],
            json!([{ "key": "$utf16", "reason": "value" }])
        );
        let bytes = redact_flat_record(json!({ "$bytes": [10, 20] })).unwrap();
        assert_eq!(bytes["surviving"], json!({ "0": 10, "1": 20 }));
        assert_eq!(bytes["dropped"], json!([]));
    }
}
