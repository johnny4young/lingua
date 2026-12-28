//! The Rust port of `src/shared/httpWorkspaceHeaders.ts`.

#![forbid(unsafe_code)]

use crate::js;
use serde_json::{Value, json};

const BASELINE_SENSITIVE: [&str; 6] = [
    "authorization",
    "cookie",
    "set-cookie",
    "x-api-key",
    "x-auth-token",
    "proxy-authorization",
];
const DEFAULT_API_KEY_HEADER: &str = "X-API-Key";
const B64: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

fn is_js_ws(ch: char) -> bool {
    matches!(
        ch,
        '\t' | '\n' | '\x0b' | '\x0c' | '\r' | ' ' | '\u{00a0}' | '\u{1680}' | '\u{2000}'
            ..='\u{200a}'
                | '\u{2028}'
                | '\u{2029}'
                | '\u{202f}'
                | '\u{205f}'
                | '\u{3000}'
                | '\u{feff}'
    )
}

fn trim_lower(s: &str) -> String {
    s.to_lowercase().trim_matches(is_js_ws).to_string()
}

fn is_falsy(v: &Value) -> bool {
    match v {
        Value::Null => true,
        Value::Bool(b) => !b,
        Value::Number(n) => n.as_f64().is_some_and(|x| x == 0.0 || x.is_nan()),
        Value::String(s) => s.is_empty(),
        Value::Array(_) => false,
        Value::Object(map) => {
            js::is_undefined(v)
                || js::as_number(v).is_some_and(|x| x == 0.0 || x.is_nan())
                || js::string_units(v).is_some_and(|u| u.is_empty())
                || (map.len() == 1 && map.get("$bigint").and_then(Value::as_str) == Some("0"))
        }
    }
}

fn base64_utf8(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let b0 = u32::from(chunk[0]);
        let b1 = if chunk.len() > 1 {
            u32::from(chunk[1])
        } else {
            0
        };
        let b2 = if chunk.len() > 2 {
            u32::from(chunk[2])
        } else {
            0
        };
        let triple = (b0 << 16) | (b1 << 8) | b2;
        out.push(B64[((triple >> 18) & 0x3f) as usize] as char);
        out.push(B64[((triple >> 12) & 0x3f) as usize] as char);
        out.push(if chunk.len() > 1 {
            B64[((triple >> 6) & 0x3f) as usize] as char
        } else {
            '='
        });
        out.push(if chunk.len() > 2 {
            B64[(triple & 0x3f) as usize] as char
        } else {
            '='
        });
    }
    out
}

fn is_sensitive_str(header_name: &str, user_allowlist: &[String]) -> bool {
    if header_name.is_empty() {
        return false;
    }
    let norm = trim_lower(header_name);
    if norm.is_empty() {
        return false;
    }
    if BASELINE_SENSITIVE.contains(&norm.as_str()) {
        return true;
    }
    user_allowlist.iter().any(|allow| trim_lower(allow) == norm)
}

fn opt_str_prop<'a>(obj: &'a serde_json::Map<String, Value>, key: &str) -> &'a str {
    obj.get(key).and_then(Value::as_str).unwrap_or("")
}

/// Port of `isHeaderSensitive` (`src/shared/httpWorkspaceHeaders.ts:16`).
pub fn is_header_sensitive(
    header_name: String,
    user_allowlist: Vec<String>,
) -> Result<bool, String> {
    Ok(is_sensitive_str(&header_name, &user_allowlist))
}

/// Port of `redactResponseHeaders` (`src/shared/httpWorkspaceHeaders.ts:33`).
pub fn redact_response_headers(
    headers: Value,
    user_allowlist: Vec<String>,
) -> Result<Value, String> {
    if headers.is_null() {
        return Err("TypeError: Cannot read properties of null (reading 'map')".to_string());
    }
    if js::is_undefined(&headers) {
        return Err("TypeError: Cannot read properties of undefined (reading 'map')".to_string());
    }
    let Value::Array(items) = headers else {
        return Err("TypeError: headers.map is not a function".to_string());
    };
    let mut redacted = Vec::with_capacity(items.len());
    let mut redacted_names = Vec::new();
    for item in items {
        if item.is_null() {
            return Err(
                "TypeError: Cannot read properties of null (reading 'redacted')".to_string(),
            );
        }
        if js::is_undefined(&item) {
            return Err(
                "TypeError: Cannot read properties of undefined (reading 'redacted')".to_string(),
            );
        }
        let already = item
            .as_object()
            .and_then(|o| o.get("redacted"))
            .is_some_and(|v| !is_falsy(v));
        let name_str = item
            .as_object()
            .and_then(|o| o.get("name"))
            .and_then(Value::as_str);
        let sensitive = name_str.is_some_and(|n| is_sensitive_str(n, &user_allowlist));
        if already || sensitive {
            let mut obj = item.as_object().cloned().unwrap_or_default();
            obj.insert("value".to_string(), Value::String("<redacted>".to_string()));
            obj.insert("redacted".to_string(), Value::Bool(true));
            let Some(raw_name) = obj.get("name").and_then(Value::as_str) else {
                return Err(
                    "TypeError: Cannot read properties of undefined (reading 'toLowerCase')"
                        .to_string(),
                );
            };
            redacted_names.push(Value::String(raw_name.to_lowercase()));
            redacted.push(Value::Object(obj));
        } else {
            redacted.push(item);
        }
    }
    Ok(json!({ "headers": redacted, "redactedHeaders": redacted_names }))
}

/// Port of `buildAuthHeader` (`src/shared/httpWorkspaceHeaders.ts:64`).
pub fn build_auth_header(auth: Option<Value>) -> Result<Option<Value>, String> {
    let Some(ref v) = auth else { return Ok(None) };
    if is_falsy(v) {
        return Ok(None);
    }
    let Some(obj) = v.as_object() else {
        return Ok(None);
    };
    let kind = obj.get("kind").and_then(Value::as_str).unwrap_or("");
    if kind == "none" {
        return Ok(None);
    }
    if kind == "bearer" {
        let token = opt_str_prop(obj, "token");
        return Ok((!token.is_empty())
            .then(|| json!({ "name": "Authorization", "value": format!("Bearer {token}") })));
    }
    if kind == "basic" {
        let user = opt_str_prop(obj, "username");
        let pass = opt_str_prop(obj, "password");
        if user.is_empty() && pass.is_empty() {
            return Ok(None);
        }
        return Ok(Some(json!({
            "name": "Authorization",
            "value": format!("Basic {}", base64_utf8(&format!("{user}:{pass}")))
        })));
    }
    let trimmed = opt_str_prop(obj, "apiKeyHeader").trim_matches(is_js_ws);
    let header_name = if trimmed.is_empty() {
        DEFAULT_API_KEY_HEADER
    } else {
        trimmed
    };
    let header_value = opt_str_prop(obj, "apiKeyValue");
    if header_value.is_empty() {
        return Ok(None);
    }
    Ok(Some(json!({ "name": header_name, "value": header_value })))
}

/// Port of `authInjectedHeaderName` (`src/shared/httpWorkspaceHeaders.ts:93`).
pub fn auth_injected_header_name(auth: Option<Value>) -> Result<Option<String>, String> {
    let Some(ref v) = auth else { return Ok(None) };
    if is_falsy(v) {
        return Ok(None);
    }
    let Some(obj) = v.as_object() else {
        return Ok(Some(DEFAULT_API_KEY_HEADER.to_string()));
    };
    let kind = obj.get("kind").and_then(Value::as_str).unwrap_or("");
    if kind == "none" {
        return Ok(None);
    }
    if kind == "bearer" || kind == "basic" {
        return Ok(Some("Authorization".to_string()));
    }
    let trimmed = opt_str_prop(obj, "apiKeyHeader").trim_matches(is_js_ws);
    Ok(Some(
        if trimmed.is_empty() {
            DEFAULT_API_KEY_HEADER
        } else {
            trimmed
        }
        .to_string(),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classifies_redacts_and_builds_auth_headers() {
        assert!(is_header_sensitive("Authorization".into(), vec![]).unwrap());
        assert!(is_header_sensitive("X-Custom".into(), vec!["x-custom".into()]).unwrap());
        assert!(!is_header_sensitive("Content-Type".into(), vec![]).unwrap());
        let res = redact_response_headers(
            json!([
                { "name": "Authorization", "value": "Bearer x", "redacted": false },
                { "name": "Content-Type", "value": "text/plain", "redacted": false }
            ]),
            vec![],
        )
        .unwrap();
        assert_eq!(res["headers"][0]["value"], "<redacted>");
        assert_eq!(res["redactedHeaders"], json!(["authorization"]));
        assert_eq!(
            build_auth_header(Some(
                json!({ "kind": "basic", "username": "u", "password": "🚀" })
            ))
            .unwrap(),
            Some(json!({ "name": "Authorization", "value": "Basic dTrwn5qA" }))
        );
        assert_eq!(
            auth_injected_header_name(Some(json!({ "kind": "api-key", "apiKeyHeader": "  " })))
                .unwrap(),
            Some("X-API-Key".to_string())
        );
    }
}
