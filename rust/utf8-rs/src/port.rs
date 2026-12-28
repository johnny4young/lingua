//! The Rust port of `src/shared/utf8.ts`.

#![forbid(unsafe_code)]

/// Port of `utf8ByteLength` (`src/shared/utf8.ts:18`).
pub fn utf8_byte_length(value: String) -> Result<f64, String> {
    Ok(value.len() as f64)
}

/// Port of `truncateUtf8` (`src/shared/utf8.ts:30`).
pub fn truncate_utf8(value: String, max_bytes: f64) -> Result<String, String> {
    Ok(truncate_utf8_str(&value, max_bytes).to_string())
}

/// Port of `truncateUtf8WithMarker` (`src/shared/utf8.ts:47`).
pub fn truncate_utf8_with_marker(
    value: String,
    max_bytes: f64,
    marker: String,
) -> Result<String, String> {
    if max_bytes.is_nan() {
        return Ok(String::new());
    }
    let budget = max_bytes.floor().max(0.0);
    if (value.len() as f64) <= budget {
        return Ok(value);
    }
    let limit = budget as usize;
    let bounded_marker = truncate_prefix(&marker, limit);
    let headroom = limit - bounded_marker.len();
    let kept = truncate_prefix(&value, headroom);
    let mut out = String::with_capacity(kept.len() + bounded_marker.len());
    out.push_str(kept);
    out.push_str(bounded_marker);
    Ok(out)
}

fn truncate_utf8_str(value: &str, max_bytes: f64) -> &str {
    let budget = max_bytes.floor();
    if budget.is_nan() || budget <= 0.0 {
        return "";
    }
    if budget >= value.len() as f64 {
        return value;
    }
    truncate_prefix(value, budget as usize)
}

fn truncate_prefix(value: &str, max_bytes: usize) -> &str {
    if value.len() <= max_bytes {
        return value;
    }
    let end = value.floor_char_boundary(max_bytes);
    &value[..end]
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn byte_length_counts_multibyte_and_bom() {
        assert_eq!(utf8_byte_length("hello".into()).unwrap(), 5.0);
        assert_eq!(utf8_byte_length("🚀".into()).unwrap(), 4.0);
        assert_eq!(utf8_byte_length("\u{feff}a".into()).unwrap(), 4.0);
    }

    #[test]
    fn truncate_utf8_respects_boundaries_and_special_budgets() {
        assert_eq!(truncate_utf8("a🚀b".into(), 4.9).unwrap(), "a");
        assert_eq!(truncate_utf8("a🚀b".into(), 5.0).unwrap(), "a🚀");
        assert_eq!(
            truncate_utf8("\u{feff}abc".into(), 4.0).unwrap(),
            "\u{feff}a"
        );
        assert_eq!(truncate_utf8("abc".into(), 0.0).unwrap(), "");
        assert_eq!(truncate_utf8("abc".into(), -5.0).unwrap(), "");
        assert_eq!(truncate_utf8("abc".into(), f64::NAN).unwrap(), "");
        assert_eq!(truncate_utf8("abc".into(), f64::INFINITY).unwrap(), "abc");
    }

    #[test]
    fn truncate_with_marker_reserves_marker_room() {
        assert_eq!(
            truncate_utf8_with_marker("abcdef".into(), 5.0, "...".into()).unwrap(),
            "ab..."
        );
        assert_eq!(
            truncate_utf8_with_marker("a🚀b".into(), 4.0, "…".into()).unwrap(),
            "a…"
        );
        assert_eq!(
            truncate_utf8_with_marker("abcdef".into(), 2.0, "...".into()).unwrap(),
            ".."
        );
        assert_eq!(
            truncate_utf8_with_marker("abc".into(), f64::NAN, "...".into()).unwrap(),
            ""
        );
    }
}
