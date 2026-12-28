//! The Rust port of `src/shared/utilities/stringInspect.ts`.

#![forbid(unsafe_code)]

use serde_json::{Map, Value, json};

const INSPECT_MAX_CHARS: usize = 2000;

const ZERO_WIDTH_RANGES: &[(u32, u32)] = &[
    (0x200B, 0x200F),
    (0x2028, 0x202F),
    (0x2060, 0x206F),
    (0xFEFF, 0xFEFF),
];

const BIDI_RANGES: &[(u32, u32)] = &[(0x202A, 0x202E), (0x2066, 0x2069)];

#[derive(Copy, Clone, Eq, PartialEq)]
enum Script {
    Latin,
    Cyrillic,
    Greek,
    Other,
}

fn in_range(cp: u32, ranges: &[(u32, u32)]) -> bool {
    ranges.iter().any(|&(lo, hi)| cp >= lo && cp <= hi)
}

fn is_homoglyph(ch: char) -> bool {
    matches!(
        ch,
        '\u{0430}'
            | '\u{0435}'
            | '\u{043E}'
            | '\u{0440}'
            | '\u{0441}'
            | '\u{0443}'
            | '\u{0445}'
            | '\u{0456}'
            | '\u{0458}'
    )
}

fn is_js_whitespace(cp: u32) -> bool {
    matches!(
        cp,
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

fn categorize(cp: u32) -> &'static str {
    if in_range(cp, BIDI_RANGES) {
        return "bidi";
    }
    if in_range(cp, ZERO_WIDTH_RANGES) {
        return "invisible";
    }
    if cp < 0x20 || cp == 0x7F {
        if matches!(cp, 0x09 | 0x0A | 0x0D) {
            return "whitespace";
        }
        return "control";
    }
    if is_js_whitespace(cp) {
        return "whitespace";
    }
    "printable"
}

fn script_of(cp: u32) -> Script {
    if matches!(cp, 0x0041..=0x005A | 0x0061..=0x007A | 0x00C0..=0x024F) {
        Script::Latin
    } else if matches!(cp, 0x0400..=0x04FF) {
        Script::Cyrillic
    } else if matches!(cp, 0x0370..=0x03FF) {
        Script::Greek
    } else {
        Script::Other
    }
}

fn is_letter_code_point(cp: u32) -> bool {
    script_of(cp) != Script::Other || matches!(cp, 0x0030..=0x0039)
}

struct WordToken {
    start: usize,
    text: String,
}

fn tokenize_words(input: &str) -> Vec<WordToken> {
    let mut tokens = Vec::new();
    let mut current = String::new();
    let mut token_start = 0usize;
    let mut index = 0usize;

    for ch in input.chars() {
        let cp = ch as u32;
        if is_letter_code_point(cp) {
            if current.is_empty() {
                token_start = index;
            }
            current.push(ch);
        } else if !current.is_empty() {
            tokens.push(WordToken {
                start: token_start,
                text: std::mem::take(&mut current),
            });
        }
        index += ch.len_utf16();
    }
    if !current.is_empty() {
        tokens.push(WordToken {
            start: token_start,
            text: current,
        });
    }
    tokens
}

fn detect_mixed_script(tokens: &[WordToken]) -> Vec<usize> {
    let mut offsets = Vec::new();
    for token in tokens {
        let (mut latin, mut cyrillic, mut greek) = (false, false, false);
        for ch in token.text.chars() {
            match script_of(ch as u32) {
                Script::Latin => latin = true,
                Script::Cyrillic => cyrillic = true,
                Script::Greek => greek = true,
                Script::Other => {}
            }
        }
        if usize::from(latin) + usize::from(cyrillic) + usize::from(greek) >= 2 {
            offsets.push(token.start);
        }
    }
    offsets
}

fn detect_homoglyphs(tokens: &[WordToken]) -> Vec<usize> {
    let mut offsets = Vec::new();
    for token in tokens {
        let mut token_index = token.start;
        let mut has_latin = false;
        let mut suspicious = Vec::new();
        for ch in token.text.chars() {
            if script_of(ch as u32) == Script::Latin {
                has_latin = true;
            }
            if is_homoglyph(ch) {
                suspicious.push(token_index);
            }
            token_index += ch.len_utf16();
        }
        if has_latin {
            offsets.extend(suspicious);
        }
    }
    offsets
}

/// Port of `inspect` (`src/shared/utilities/stringInspect.ts:203`).
pub fn inspect(input: String) -> Result<Value, String> {
    let bytes_utf8 = input.len();
    let mut characters_utf16 = 0usize;
    let mut total_characters = 0usize;
    for ch in input.chars() {
        characters_utf16 += ch.len_utf16();
        total_characters += 1;
    }
    let bytes_utf16 = characters_utf16 * 2;
    let truncated = total_characters > INSPECT_MAX_CHARS;

    let mut characters = Vec::with_capacity(total_characters.min(INSPECT_MAX_CHARS));
    let mut zero_width_hits = Vec::new();
    let mut bidi_hits = Vec::new();

    let mut buffer_offset = 0usize;
    for ch in input.chars().take(INSPECT_MAX_CHARS) {
        let cp = ch as u32;
        let category = categorize(cp);
        if category == "invisible" {
            zero_width_hits.push(buffer_offset);
        }
        if category == "bidi" {
            bidi_hits.push(buffer_offset);
        }
        let glyph = if category == "printable" || category == "whitespace" {
            ch.to_string()
        } else {
            "\u{00B7}".to_string()
        };
        let mut row = Map::new();
        row.insert("index".to_string(), json!(buffer_offset));
        row.insert("codePoint".to_string(), json!(cp));
        row.insert("hex".to_string(), json!(format!("U+{cp:04X}")));
        row.insert("glyph".to_string(), json!(glyph));
        row.insert("category".to_string(), json!(category));
        characters.push(Value::Object(row));
        buffer_offset += ch.len_utf16();
    }

    let tokens = tokenize_words(&input);
    let mut warnings = Vec::new();
    if !zero_width_hits.is_empty() {
        warnings.push(json!({ "kind": "zero-width", "at": zero_width_hits }));
    }
    if !bidi_hits.is_empty() {
        warnings.push(json!({ "kind": "bidi-control", "at": bidi_hits }));
    }
    let mixed_script_at = detect_mixed_script(&tokens);
    if !mixed_script_at.is_empty() {
        warnings.push(json!({ "kind": "mixed-script", "at": mixed_script_at }));
    }
    let homoglyph_at = detect_homoglyphs(&tokens);
    if !homoglyph_at.is_empty() {
        warnings.push(json!({ "kind": "homoglyph", "at": homoglyph_at }));
    }

    let mut report = Map::new();
    report.insert("characters".to_string(), Value::Array(characters));
    report.insert(
        "counts".to_string(),
        json!({
            "charactersUtf16": characters_utf16,
            "graphemesApprox": total_characters,
            "bytesUtf8": bytes_utf8,
            "bytesUtf16": bytes_utf16,
        }),
    );
    report.insert("warnings".to_string(), Value::Array(warnings));
    report.insert("truncated".to_string(), Value::Bool(truncated));
    report.insert("totalCharacters".to_string(), json!(total_characters));
    Ok(Value::Object(report))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detects_hidden_and_homoglyphs() {
        let report = inspect("p\u{0430}y\u{200B}\u{202E}🚀".to_string()).unwrap();
        assert_eq!(report["counts"]["charactersUtf16"], 7);
        assert_eq!(report["counts"]["graphemesApprox"], 6);
        assert_eq!(report["warnings"].as_array().unwrap().len(), 4);
    }

    #[test]
    fn truncates_over_max_chars() {
        let report = inspect("a".repeat(2005)).unwrap();
        assert_eq!(report["truncated"], true);
        assert_eq!(report["totalCharacters"], 2005);
        assert_eq!(report["characters"].as_array().unwrap().len(), 2000);
    }
}
