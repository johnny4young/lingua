//! The Rust port of `src/shared/sensitiveQueryParam.ts`.

#![forbid(unsafe_code)]

use std::sync::LazyLock;

use regex::Regex;

static EXACT_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?i-u)^(?:access_?token|api_?key|apikey|auth(?:_?token)?|bearer|client_?secret|credential|csrf_?token|id_?token|key|pass(?:word|wd)?|pwd|refresh_?token|secret|session(?:_?id)?|sig(?:nature)?|token)$",
    )
    .expect("valid static regex")
});

static SUBSTRING_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i-u)signature|credential|token|secret|passw(?:or)?d|api[-_]?key")
        .expect("valid static regex")
});

fn is_js_ws(ch: char) -> bool {
    matches!(
        ch as u32,
        0x0009..=0x000D
            | 0x0020
            | 0x00A0
            | 0x1680
            | 0x2000..=0x200A
            | 0x2028
            | 0x2029
            | 0x202F
            | 0x205F
            | 0x3000
            | 0xFEFF
    )
}

/// Port of `isSensitiveQueryParamKey` (`src/shared/sensitiveQueryParam.ts:9`).
pub fn is_sensitive_query_param_key(name: String) -> Result<bool, String> {
    let key = name.trim_matches(is_js_ws);
    Ok(EXACT_RE.is_match(key) || SUBSTRING_RE.is_match(key))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn matches_sensitive_keys_ascii_case_insensitive() {
        assert!(is_sensitive_query_param_key("  ACCESS_TOKEN ".to_string()).unwrap());
        assert!(is_sensitive_query_param_key("X-Amz-Signature".to_string()).unwrap());
        assert!(!is_sensitive_query_param_key("session_page".to_string()).unwrap());
        assert!(!is_sensitive_query_param_key("\u{017F}ession".to_string()).unwrap());
        assert!(!is_sensitive_query_param_key("\u{212A}ey".to_string()).unwrap());
    }
}
