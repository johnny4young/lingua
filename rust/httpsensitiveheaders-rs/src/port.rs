//! The Rust port of `src/shared/httpSensitiveHeaders.ts`.

#![forbid(unsafe_code)]

use serde_json::Value;

const BASELINE_SENSITIVE_HEADERS: [&str; 6] = [
    "authorization",
    "cookie",
    "set-cookie",
    "x-api-key",
    "x-auth-token",
    "proxy-authorization",
];

fn is_js_whitespace(ch: char) -> bool {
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

/// Port of `isBaselineSensitiveHttpHeader` (`src/shared/httpSensitiveHeaders.ts:27`).
pub fn is_baseline_sensitive_http_header(name: Value) -> Result<bool, String> {
    let Value::String(raw) = name else {
        return Ok(false);
    };
    let normalized = raw.trim_matches(is_js_whitespace).to_lowercase();
    Ok(!normalized.is_empty() && BASELINE_SENSITIVE_HEADERS.contains(&normalized.as_str()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn matches_baseline_headers_case_and_whitespace_insensitively() {
        assert!(is_baseline_sensitive_http_header(json!("Authorization")).unwrap());
        assert!(is_baseline_sensitive_http_header(json!("\u{feff} X-API-Key \t")).unwrap());
        assert!(is_baseline_sensitive_http_header(json!("set-cookie")).unwrap());
        assert!(!is_baseline_sensitive_http_header(json!("content-type")).unwrap());
        assert!(!is_baseline_sensitive_http_header(json!("   ")).unwrap());
        assert!(!is_baseline_sensitive_http_header(json!(null)).unwrap());
        assert!(!is_baseline_sensitive_http_header(json!(123)).unwrap());
    }
}
