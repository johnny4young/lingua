//! The Rust port of `src/shared/rustEdition.ts`.

#![forbid(unsafe_code)]

const FALLBACK_RUST_EDITION: &str = "2021";
const MODERN_RUST_EDITION: &str = "2024";
const MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;

fn is_js_word_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_'
}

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

fn parse_js_safe_nonneg_int(digits: &str) -> Option<u64> {
    let trimmed = digits.trim_start_matches('0');
    if trimmed.is_empty() {
        return Some(0);
    }
    if trimmed.len() > 16 {
        return None;
    }
    let value = trimmed.parse::<u64>().ok()?;
    (value <= MAX_SAFE_INTEGER).then_some(value)
}

fn match_rustc_major_minor(text: &str) -> Option<(&str, &str)> {
    let bytes = text.as_bytes();
    let mut search_from = 0usize;
    while let Some(rel) = text[search_from..].find("rustc") {
        let start = search_from + rel;
        search_from = start + 1;
        if start > 0 && is_js_word_byte(bytes[start - 1]) {
            continue;
        }
        let after_kw = &text[start + "rustc".len()..];
        let mut ws_len = 0usize;
        for ch in after_kw.chars() {
            if is_js_whitespace(ch) {
                ws_len += ch.len_utf8();
            } else {
                break;
            }
        }
        if ws_len == 0 {
            continue;
        }
        let rest = &after_kw[ws_len..];
        let major_len = rest.bytes().take_while(u8::is_ascii_digit).count();
        if major_len == 0 {
            continue;
        }
        let after_major = &rest[major_len..];
        let Some(after_dot) = after_major.strip_prefix('.') else {
            continue;
        };
        let minor_len = after_dot.bytes().take_while(u8::is_ascii_digit).count();
        if minor_len == 0 {
            continue;
        }
        return Some((&rest[..major_len], &after_dot[..minor_len]));
    }
    None
}

/// Port of `rustEditionFromProbe` (`src/shared/rustEdition.ts:22`).
pub fn rust_edition_from_probe(version: Option<String>) -> Result<String, String> {
    let Some(version) = version.filter(|v| !v.is_empty()) else {
        return Ok(FALLBACK_RUST_EDITION.to_string());
    };
    let Some((major_str, minor_str)) = match_rustc_major_minor(&version) else {
        return Ok(FALLBACK_RUST_EDITION.to_string());
    };
    let (Some(major), Some(minor)) = (
        parse_js_safe_nonneg_int(major_str),
        parse_js_safe_nonneg_int(minor_str),
    ) else {
        return Ok(FALLBACK_RUST_EDITION.to_string());
    };
    if major > 1 || (major == 1 && minor >= 85) {
        Ok(MODERN_RUST_EDITION.to_string())
    } else {
        Ok(FALLBACK_RUST_EDITION.to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn selects_edition_from_rustc_probe() {
        assert_eq!(rust_edition_from_probe(None).unwrap(), "2021");
        assert_eq!(rust_edition_from_probe(Some("".into())).unwrap(), "2021");
        assert_eq!(
            rust_edition_from_probe(Some("rustc 1.84.1".into())).unwrap(),
            "2021"
        );
        assert_eq!(
            rust_edition_from_probe(Some("rustc 1.85.0 (4d91de4e4 2025-02-17)".into())).unwrap(),
            "2024"
        );
        assert_eq!(
            rust_edition_from_probe(Some("rustc 2.0.0".into())).unwrap(),
            "2024"
        );
        assert_eq!(
            rust_edition_from_probe(Some("myrustc 1.85.0".into())).unwrap(),
            "2021"
        );
        assert_eq!(
            rust_edition_from_probe(Some("rustc 99999999999999999999.1".into())).unwrap(),
            "2021"
        );
    }
}
