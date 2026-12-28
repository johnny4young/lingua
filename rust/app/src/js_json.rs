//! ECMA-262 compatible JSON parser and formatter:
//! - Preserves UTF-16 code units (including lone `\uD800`..`\uDFFF` escapes,
//!   serialized as `\ud800` per ES2019 well-formed `JSON.stringify`).
//! - Parses numbers as IEEE 754 `f64` (`1e309` -> `Infinity` -> `null`, `-0` -> `0`,
//!   `9007199254740993` -> `9007199254740992`, `1e21` -> `1e+21`).
//! - Orders object keys per ECMA-262 `OwnPropertyKeys` (array indices first in
//!   ascending numeric order, then remaining keys in insertion order).
//! - Iterative parsing and serialization so deep nesting (> 128 levels) succeeds.

use std::collections::HashMap;

use serde_json::{Map, Value};

use crate::cli::cli_io::json_escape;

pub enum JsVal {
    Null,
    Bool(bool),
    Num(f64),
    Str(Vec<u16>),
    Arr(Vec<JsVal>),
    Obj(Vec<(Vec<u16>, JsVal)>),
}

impl JsVal {
    fn move_children_into(&mut self, pending: &mut Vec<JsVal>) {
        match self {
            JsVal::Arr(items) => pending.append(items),
            JsVal::Obj(entries) => pending.extend(entries.drain(..).map(|(_, value)| value)),
            _ => {}
        }
    }
}

/// The derived drop recurses once per level, so nested input could overflow the stack.
impl Drop for JsVal {
    fn drop(&mut self) {
        let mut pending = Vec::new();
        self.move_children_into(&mut pending);
        while let Some(mut value) = pending.pop() {
            value.move_children_into(&mut pending);
        }
    }
}

/// V8's maximum string length; Node fails to format anything longer.
const MAX_JS_STRING_LENGTH: usize = 0x1fff_ffe8;

/// Deepest document handed to the recursive `serde_json::Value` consumers.
const MAX_VALUE_DEPTH: usize = 500;

pub fn quote_utf16_json_string(units: &[u16], out: &mut String) {
    out.push('"');
    let mut i = 0;
    while i < units.len() {
        let u = units[i];
        if (0xD800..=0xDBFF).contains(&u) {
            if let Some(&low) = units.get(i + 1)
                && (0xDC00..=0xDFFF).contains(&low)
            {
                let cp = 0x10000 + (((u as u32 - 0xD800) << 10) | (low as u32 - 0xDC00));
                if let Some(ch) = char::from_u32(cp) {
                    out.push(ch);
                }
                i += 2;
                continue;
            }
            out.push_str(&format!("\\u{u:04x}"));
            i += 1;
            continue;
        }
        if (0xDC00..=0xDFFF).contains(&u) {
            out.push_str(&format!("\\u{u:04x}"));
            i += 1;
            continue;
        }
        match u {
            0x22 => out.push_str("\\\""),
            0x5C => out.push_str("\\\\"),
            0x08 => out.push_str("\\b"),
            0x0C => out.push_str("\\f"),
            0x0A => out.push_str("\\n"),
            0x0D => out.push_str("\\r"),
            0x09 => out.push_str("\\t"),
            0x00..=0x1F => out.push_str(&format!("\\u{u:04x}")),
            _ => {
                if let Some(ch) = char::from_u32(u as u32) {
                    out.push(ch);
                }
            }
        }
        i += 1;
    }
    out.push('"');
}

fn parse_array_index_u16(units: &[u16]) -> Option<u32> {
    if units.is_empty() || units.len() > 10 {
        return None;
    }
    if units.len() > 1 && units[0] == u16::from(b'0') {
        return None;
    }
    let mut val: u64 = 0;
    for &u in units {
        if !(u16::from(b'0')..=u16::from(b'9')).contains(&u) {
            return None;
        }
        val = val * 10 + u64::from(u - u16::from(b'0'));
    }
    (val < u64::from(u32::MAX)).then_some(val as u32)
}

fn parse_array_index(key: &str) -> Option<u32> {
    if key.is_empty() || key.len() > 10 {
        return None;
    }
    let bytes = key.as_bytes();
    if bytes.len() > 1 && bytes[0] == b'0' {
        return None;
    }
    if !bytes.iter().all(u8::is_ascii_digit) {
        return None;
    }
    let idx: u32 = key.parse().ok()?;
    (idx != u32::MAX).then_some(idx)
}

struct JsonParser<'a> {
    src: &'a str,
    bytes: &'a [u8],
    pos: usize,
}

fn line_col_at(src: &str, byte_pos: usize) -> (usize, usize, usize) {
    let prefix = &src[..byte_pos.min(src.len())];
    let mut utf16_pos = 0usize;
    let mut line = 1usize;
    let mut col = 1usize;
    for ch in prefix.chars() {
        let u = ch.len_utf16();
        utf16_pos += u;
        if ch == '\n' {
            line += 1;
            col = 1;
        } else {
            col += u;
        }
    }
    (utf16_pos, line, col)
}

impl<'a> JsonParser<'a> {
    fn new(src: &'a str) -> Self {
        Self {
            src,
            bytes: src.as_bytes(),
            pos: 0,
        }
    }

    fn skip_ws(&mut self) {
        while self.pos < self.bytes.len()
            && matches!(self.bytes[self.pos], b' ' | b'\t' | b'\n' | b'\r')
        {
            self.pos += 1;
        }
    }

    fn parse_hex4(&mut self) -> Result<u16, String> {
        if self.pos + 4 > self.bytes.len() {
            return Err(format!(
                "Unexpected end of JSON input at position {}",
                self.pos
            ));
        }
        let mut val: u16 = 0;
        for _ in 0..4 {
            let b = self.bytes[self.pos];
            let d = match b {
                b'0'..=b'9' => (b - b'0') as u16,
                b'a'..=b'f' => (b - b'a' + 10) as u16,
                b'A'..=b'F' => (b - b'A' + 10) as u16,
                _ => {
                    return Err(format!(
                        "Bad Unicode escape in JSON at position {}",
                        self.pos
                    ));
                }
            };
            val = (val << 4) | d;
            self.pos += 1;
        }
        Ok(val)
    }

    fn parse_string(&mut self) -> Result<Vec<u16>, String> {
        if self.bytes.get(self.pos) != Some(&b'"') {
            return Err(format!("Expected '\"' in JSON at position {}", self.pos));
        }
        self.pos += 1;
        let mut out = Vec::new();
        while self.pos < self.bytes.len() {
            let b = self.bytes[self.pos];
            match b {
                b'"' => {
                    self.pos += 1;
                    return Ok(out);
                }
                b'\\' => {
                    self.pos += 1;
                    let Some(&esc) = self.bytes.get(self.pos) else {
                        return Err("Unterminated string in JSON".to_string());
                    };
                    self.pos += 1;
                    match esc {
                        b'"' => out.push(u16::from(b'"')),
                        b'\\' => out.push(u16::from(b'\\')),
                        b'/' => out.push(u16::from(b'/')),
                        b'b' => out.push(0x08),
                        b'f' => out.push(0x0C),
                        b'n' => out.push(0x0A),
                        b'r' => out.push(0x0D),
                        b't' => out.push(0x09),
                        b'u' => out.push(self.parse_hex4()?),
                        _ => {
                            return Err(format!(
                                "Bad escaped character in JSON at position {}",
                                self.pos - 1
                            ));
                        }
                    }
                }
                0x00..=0x1F => {
                    return Err(format!(
                        "Bad control character in string literal in JSON at position {}",
                        self.pos
                    ));
                }
                _ if b < 0x80 => {
                    out.push(u16::from(b));
                    self.pos += 1;
                }
                _ => {
                    let ch = self.src[self.pos..]
                        .chars()
                        .next()
                        .ok_or_else(|| "Unterminated string in JSON".to_string())?;
                    let mut buf = [0u16; 2];
                    out.extend_from_slice(ch.encode_utf16(&mut buf));
                    self.pos += ch.len_utf8();
                }
            }
        }
        Err("Unterminated string in JSON".to_string())
    }

    fn parse_number(&mut self) -> Result<f64, String> {
        let start = self.pos;
        if self.bytes.get(self.pos) == Some(&b'-') {
            self.pos += 1;
        }
        match self.bytes.get(self.pos) {
            Some(b'0') => {
                self.pos += 1;
            }
            Some(b'1'..=b'9') => {
                self.pos += 1;
                while self.bytes.get(self.pos).is_some_and(u8::is_ascii_digit) {
                    self.pos += 1;
                }
            }
            _ => {
                return Err(format!("Unexpected token in JSON at position {start}"));
            }
        }
        if self.bytes.get(self.pos) == Some(&b'.') {
            self.pos += 1;
            if !self.bytes.get(self.pos).is_some_and(u8::is_ascii_digit) {
                return Err(format!(
                    "Unterminated fractional number in JSON at position {}",
                    self.pos
                ));
            }
            while self.bytes.get(self.pos).is_some_and(u8::is_ascii_digit) {
                self.pos += 1;
            }
        }
        if matches!(self.bytes.get(self.pos), Some(b'e' | b'E')) {
            self.pos += 1;
            if matches!(self.bytes.get(self.pos), Some(b'+' | b'-')) {
                self.pos += 1;
            }
            if !self.bytes.get(self.pos).is_some_and(u8::is_ascii_digit) {
                return Err(format!(
                    "Exponent part is missing a number in JSON at position {}",
                    self.pos
                ));
            }
            while self.bytes.get(self.pos).is_some_and(u8::is_ascii_digit) {
                self.pos += 1;
            }
        }
        self.src[start..self.pos]
            .parse::<f64>()
            .map_err(|err| err.to_string())
    }

    fn parse_literal(&mut self, lit: &[u8]) -> Result<(), String> {
        if self.bytes[self.pos..].starts_with(lit) {
            self.pos += lit.len();
            Ok(())
        } else {
            Err(format!("Unexpected token in JSON at position {}", self.pos))
        }
    }

    fn parse(&mut self) -> Result<JsVal, String> {
        enum Container {
            Arr(Vec<JsVal>),
            Obj {
                entries: Vec<(Vec<u16>, JsVal)>,
                index: HashMap<Vec<u16>, usize>,
                pending_key: Vec<u16>,
            },
        }

        let mut stack: Vec<Container> = Vec::new();

        let root = 'value: loop {
            self.skip_ws();
            let Some(&b) = self.bytes.get(self.pos) else {
                return Err("Unexpected end of JSON input".to_string());
            };
            let mut val = match b {
                b'{' => {
                    self.pos += 1;
                    self.skip_ws();
                    if self.bytes.get(self.pos) == Some(&b'}') {
                        self.pos += 1;
                        JsVal::Obj(Vec::new())
                    } else {
                        if self.bytes.get(self.pos) != Some(&b'"') {
                            let (pos, line, col) = line_col_at(self.src, self.pos);
                            return Err(format!(
                                "Expected property name or '}}' in JSON at position {pos} (line {line} column {col})"
                            ));
                        }
                        let key = self.parse_string()?;
                        self.skip_ws();
                        if self.bytes.get(self.pos) != Some(&b':') {
                            return Err(format!(
                                "Expected ':' after property name in JSON at position {}",
                                self.pos
                            ));
                        }
                        self.pos += 1;
                        stack.push(Container::Obj {
                            entries: Vec::new(),
                            index: HashMap::new(),
                            pending_key: key,
                        });
                        continue 'value;
                    }
                }
                b'[' => {
                    self.pos += 1;
                    self.skip_ws();
                    if self.bytes.get(self.pos) == Some(&b']') {
                        self.pos += 1;
                        JsVal::Arr(Vec::new())
                    } else {
                        stack.push(Container::Arr(Vec::new()));
                        continue 'value;
                    }
                }
                b'"' => JsVal::Str(self.parse_string()?),
                b't' => {
                    self.parse_literal(b"true")?;
                    JsVal::Bool(true)
                }
                b'f' => {
                    self.parse_literal(b"false")?;
                    JsVal::Bool(false)
                }
                b'n' => {
                    self.parse_literal(b"null")?;
                    JsVal::Null
                }
                b'-' | b'0'..=b'9' => JsVal::Num(self.parse_number()?),
                _ => {
                    return Err(format!("Unexpected token in JSON at position {}", self.pos));
                }
            };

            loop {
                match stack.last_mut() {
                    None => break 'value val,
                    Some(Container::Arr(items)) => {
                        items.push(val);
                        self.skip_ws();
                        match self.bytes.get(self.pos) {
                            Some(b',') => {
                                self.pos += 1;
                                continue 'value;
                            }
                            Some(b']') => {
                                self.pos += 1;
                                let Some(Container::Arr(finished)) = stack.pop() else {
                                    unreachable!();
                                };
                                val = JsVal::Arr(finished);
                            }
                            _ => {
                                return Err(format!(
                                    "Expected ',' or ']' after array element in JSON at position {}",
                                    self.pos
                                ));
                            }
                        }
                    }
                    Some(Container::Obj {
                        entries,
                        index,
                        pending_key,
                    }) => {
                        let key = std::mem::take(pending_key);
                        if let Some(&slot) = index.get(&key) {
                            entries[slot].1 = val;
                        } else {
                            let slot = entries.len();
                            index.insert(key.clone(), slot);
                            entries.push((key, val));
                        }
                        self.skip_ws();
                        match self.bytes.get(self.pos) {
                            Some(b',') => {
                                self.pos += 1;
                                self.skip_ws();
                                let next_key = self.parse_string()?;
                                self.skip_ws();
                                if self.bytes.get(self.pos) != Some(&b':') {
                                    return Err(format!(
                                        "Expected ':' after property name in JSON at position {}",
                                        self.pos
                                    ));
                                }
                                self.pos += 1;
                                *pending_key = next_key;
                                continue 'value;
                            }
                            Some(b'}') => {
                                self.pos += 1;
                                let Some(Container::Obj { entries, .. }) = stack.pop() else {
                                    unreachable!();
                                };
                                val = JsVal::Obj(entries);
                            }
                            _ => {
                                return Err(format!(
                                    "Expected ',' or '}}' after property value in JSON at position {}",
                                    self.pos
                                ));
                            }
                        }
                    }
                }
            }
        };

        self.skip_ws();
        if self.pos != self.bytes.len() {
            return Err(format!(
                "Unexpected non-whitespace character after JSON at position {}",
                self.pos
            ));
        }
        Ok(root)
    }
}

fn push_indent(out: &mut String, depth: usize, spaces: usize) {
    out.extend(std::iter::repeat_n(' ', depth * spaces));
}

fn stringify_js_val(root: &JsVal, spaces: usize, max_len: usize) -> Option<String> {
    enum Step<'a> {
        Val(&'a JsVal, usize),
        Raw(&'static str),
        Indent(usize),
        Key(&'a [u16]),
    }

    let mut out = String::new();
    let mut work = vec![Step::Val(root, 0)];
    while let Some(step) = work.pop() {
        if out.len() > max_len {
            return None;
        }
        match step {
            Step::Raw(s) => out.push_str(s),
            Step::Indent(d) => push_indent(&mut out, d, spaces),
            Step::Key(k) => quote_utf16_json_string(k, &mut out),
            Step::Val(v, depth) => match v {
                JsVal::Null => out.push_str("null"),
                JsVal::Bool(b) => out.push_str(if *b { "true" } else { "false" }),
                JsVal::Num(f) => {
                    if !f.is_finite() {
                        out.push_str("null");
                    } else if *f == 0.0 {
                        out.push('0');
                    } else {
                        out.push_str(&runcapsule_rs::js::number_to_string(*f));
                    }
                }
                JsVal::Str(units) => quote_utf16_json_string(units, &mut out),
                JsVal::Arr(items) => {
                    if items.is_empty() {
                        out.push_str("[]");
                    } else {
                        out.push('[');
                        if spaces > 0 {
                            out.push('\n');
                        }
                        work.push(Step::Raw("]"));
                        if spaces > 0 {
                            work.push(Step::Indent(depth));
                            work.push(Step::Raw("\n"));
                        }
                        for (i, item) in items.iter().enumerate().rev() {
                            if i + 1 < items.len() {
                                work.push(Step::Raw(if spaces > 0 { ",\n" } else { "," }));
                            }
                            work.push(Step::Val(item, depth + 1));
                            if spaces > 0 {
                                work.push(Step::Indent(depth + 1));
                            }
                        }
                    }
                }
                JsVal::Obj(entries) => {
                    if entries.is_empty() {
                        out.push_str("{}");
                    } else {
                        let mut indices: Vec<(u32, &[u16], &JsVal)> = Vec::new();
                        let mut others: Vec<(&[u16], &JsVal)> = Vec::new();
                        for (k, val) in entries {
                            if let Some(idx) = parse_array_index_u16(k) {
                                indices.push((idx, k.as_slice(), val));
                            } else {
                                others.push((k.as_slice(), val));
                            }
                        }
                        indices.sort_unstable_by_key(|(idx, _, _)| *idx);
                        let mut ordered: Vec<(&[u16], &JsVal)> = Vec::with_capacity(entries.len());
                        for (_, k, val) in indices {
                            ordered.push((k, val));
                        }
                        ordered.extend(others);

                        out.push('{');
                        if spaces > 0 {
                            out.push('\n');
                        }
                        work.push(Step::Raw("}"));
                        if spaces > 0 {
                            work.push(Step::Indent(depth));
                            work.push(Step::Raw("\n"));
                        }
                        for (i, (k, val)) in ordered.iter().enumerate().rev() {
                            if i + 1 < ordered.len() {
                                work.push(Step::Raw(if spaces > 0 { ",\n" } else { "," }));
                            }
                            work.push(Step::Val(val, depth + 1));
                            work.push(Step::Raw(if spaces > 0 { ": " } else { ":" }));
                            work.push(Step::Key(k));
                            if spaces > 0 {
                                work.push(Step::Indent(depth + 1));
                            }
                        }
                    }
                }
            },
        }
    }
    (out.len() <= max_len).then_some(out)
}

pub fn parse_js_json(input: &str) -> Result<JsVal, String> {
    JsonParser::new(input).parse()
}

/// Indented output grows with the square of the depth, so it can fail as it does in Node.
pub fn format_js_val(val: &JsVal, spaces: usize) -> Result<String, String> {
    stringify_js_val(val, spaces, MAX_JS_STRING_LENGTH)
        .ok_or_else(|| "Invalid string length".to_string())
}

pub fn minify_js_val(val: &JsVal) -> String {
    stringify_js_val(val, 0, usize::MAX).unwrap_or_default()
}

/// `JSON.parse` into a `Value`. It refuses unpaired surrogates, because a `String`
/// would change the value that verification and digests compare, and it caps nesting
/// because `Value` consumers recurse.
pub fn parse_js_json_value(input: &str) -> Result<Value, String> {
    to_serde_value(&parse_js_json(input)?, 0)
}

fn to_rust_string(units: &[u16]) -> Result<String, String> {
    String::from_utf16(units).map_err(|_| {
        "a string holds an unpaired surrogate, which this CLI cannot represent".to_string()
    })
}

fn to_serde_value(val: &JsVal, depth: usize) -> Result<Value, String> {
    if depth > MAX_VALUE_DEPTH {
        return Err(format!("JSON is nested more than {MAX_VALUE_DEPTH} levels"));
    }
    Ok(match val {
        JsVal::Null => Value::Null,
        JsVal::Bool(b) => Value::Bool(*b),
        JsVal::Num(n) if n.fract() == 0.0 && n.abs() <= 9_007_199_254_740_991.0 => {
            Value::from(*n as i64)
        }
        JsVal::Num(n) => Value::from(*n),
        JsVal::Str(units) => Value::String(to_rust_string(units)?),
        JsVal::Arr(items) => {
            let mut out = Vec::with_capacity(items.len());
            for item in items {
                out.push(to_serde_value(item, depth + 1)?);
            }
            Value::Array(out)
        }
        JsVal::Obj(entries) => {
            let mut out = Map::with_capacity(entries.len());
            for (key, value) in entries {
                let value = to_serde_value(value, depth + 1)?;
                out.insert(to_rust_string(key)?, value);
            }
            Value::Object(out)
        }
    })
}

fn ordered_entries(map: &Map<String, Value>) -> Vec<(&str, &Value)> {
    let mut indices: Vec<(u32, &str, &Value)> = Vec::new();
    let mut others: Vec<(&str, &Value)> = Vec::new();
    for (k, v) in map {
        if let Some(idx) = parse_array_index(k) {
            indices.push((idx, k.as_str(), v));
        } else {
            others.push((k.as_str(), v));
        }
    }
    indices.sort_unstable_by_key(|(idx, _, _)| *idx);
    let mut out = Vec::with_capacity(map.len());
    for (_, k, v) in indices {
        out.push((k, v));
    }
    out.extend(others);
    out
}

fn write_serde_value(value: &Value, spaces: usize, depth: usize, out: &mut String) {
    match value {
        Value::Null => out.push_str("null"),
        Value::Bool(b) => out.push_str(if *b { "true" } else { "false" }),
        Value::Number(n) => match n.as_f64() {
            Some(f) if f.is_finite() => {
                if f == 0.0 {
                    out.push('0');
                } else {
                    out.push_str(&runcapsule_rs::js::number_to_string(f));
                }
            }
            _ => out.push_str("null"),
        },
        Value::String(s) => out.push_str(&json_escape(s)),
        Value::Array(items) => {
            if items.is_empty() {
                out.push_str("[]");
                return;
            }
            out.push('[');
            if spaces > 0 {
                out.push('\n');
            }
            for (i, item) in items.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                    if spaces > 0 {
                        out.push('\n');
                    }
                }
                if spaces > 0 {
                    push_indent(out, depth + 1, spaces);
                }
                write_serde_value(item, spaces, depth + 1, out);
            }
            if spaces > 0 {
                out.push('\n');
                push_indent(out, depth, spaces);
            }
            out.push(']');
        }
        Value::Object(map) => {
            if map.is_empty() {
                out.push_str("{}");
                return;
            }
            let entries = ordered_entries(map);
            out.push('{');
            if spaces > 0 {
                out.push('\n');
            }
            for (i, (k, v)) in entries.into_iter().enumerate() {
                if i > 0 {
                    out.push(',');
                    if spaces > 0 {
                        out.push('\n');
                    }
                }
                if spaces > 0 {
                    push_indent(out, depth + 1, spaces);
                }
                out.push_str(&json_escape(k));
                out.push(':');
                if spaces > 0 {
                    out.push(' ');
                }
                write_serde_value(v, spaces, depth + 1, out);
            }
            if spaces > 0 {
                out.push('\n');
                push_indent(out, depth, spaces);
            }
            out.push('}');
        }
    }
}

pub fn stringify_js(value: &Value, spaces: usize) -> String {
    let mut out = String::new();
    write_serde_value(value, spaces, 0, &mut out);
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parse_and_format_js_json(input: &str, spaces: usize) -> Result<String, String> {
        format_js_val(&parse_js_json(input)?, spaces)
    }

    #[test]
    fn output_past_the_string_limit_is_an_error_like_in_node() {
        let value = parse_js_json(&format!("{}{}", "[".repeat(50), "]".repeat(50))).unwrap();
        assert!(stringify_js_val(&value, 2, 10_000).is_some());
        assert!(stringify_js_val(&value, 2, 1_000).is_none());
    }

    #[test]
    fn value_parse_keeps_js_semantics_and_caps_depth() {
        let value =
            parse_js_json_value(r#"{"s":"first","n":1.0,"big":1e400,"s":"last \ud83d\ude00"}"#);
        assert_eq!(
            value.unwrap().to_string(),
            "{\"s\":\"last \u{1f600}\",\"n\":1,\"big\":null}"
        );
        for unpaired in [r#"["cut \ud83d"]"#, r#"{"\ude00":1}"#] {
            let err = parse_js_json_value(unpaired).unwrap_err();
            assert!(err.contains("unpaired surrogate"), "{err}");
        }
        let nested = |depth: usize| format!("{}{}", "[".repeat(depth), "]".repeat(depth));
        assert!(parse_js_json_value(&nested(MAX_VALUE_DEPTH)).is_ok());
        assert!(parse_js_json_value(&nested(MAX_VALUE_DEPTH + 2)).is_err());
    }

    #[test]
    fn preserves_ecma_key_order_float_overflow_depth_and_surrogates() {
        assert_eq!(
            parse_and_format_js_json(r#"{"zebra":1,"apple":2,"10":3,"2":4,"é":5,"Apple":6}"#, 0)
                .unwrap(),
            r#"{"2":4,"10":3,"zebra":1,"apple":2,"é":5,"Apple":6}"#
        );
        assert_eq!(
            parse_and_format_js_json(r#"{"n":9007199254740993,"f":1e21,"t":0.1,"neg":-7}"#, 2)
                .unwrap(),
            "{\n  \"n\": 9007199254740992,\n  \"f\": 1e+21,\n  \"t\": 0.1,\n  \"neg\": -7\n}"
        );
        assert_eq!(parse_and_format_js_json("1e309", 2).unwrap(), "null");
        assert_eq!(
            parse_and_format_js_json(r#"{"a":1e309,"b":-1e309}"#, 0).unwrap(),
            r#"{"a":null,"b":null}"#
        );
        assert_eq!(
            parse_and_format_js_json(r#""\uD800""#, 2).unwrap(),
            r#""\ud800""#
        );
        let deep = format!("{}1{}", "[".repeat(250), "]".repeat(250));
        assert_eq!(parse_and_format_js_json(&deep, 0).unwrap(), deep);
    }
}
