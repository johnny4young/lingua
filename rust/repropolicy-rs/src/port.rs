//! The Rust port of `src/shared/reproPolicy.ts`.

#![forbid(unsafe_code)]

use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};

use crate::js;

const MIB: f64 = 1024.0 * 1024.0;
const CLI_OUTPUT_TRUNCATION_MARKER_LEN: usize = "\n[output truncated by Lingua CLI]\n".len();
const CLI_OUTPUT_PAYLOAD_BYTES: f64 = (1024 * 1024 - CLI_OUTPUT_TRUNCATION_MARKER_LEN) as f64;

const WALL_CLOCK_MIN: f64 = 100.0;
const WALL_CLOCK_MAX: f64 = 300_000.0;
const OUTPUT_BYTES_MIN: f64 = 1.0;
const OUTPUT_BYTES_MAX: f64 = CLI_OUTPUT_PAYLOAD_BYTES;
const PROCESSES_MIN: f64 = 1.0;
const PROCESSES_MAX: f64 = 16.0;
const MEMORY_BYTES_MIN: f64 = 32.0 * MIB;
const MEMORY_BYTES_MAX: f64 = 8.0 * 1024.0 * MIB;
const DISK_BYTES_MIN: f64 = 1.0 * MIB;
const DISK_BYTES_MAX: f64 = 1024.0 * MIB;

const TOP_KEYS: &[&str] = &["filesystem", "network", "limits", "evidence"];
const FS_KEYS: &[&str] = &["inputs", "scratch", "output"];
const LIMIT_NAMES: &[&str] = &[
    "wallClockMs",
    "outputBytes",
    "processes",
    "memoryBytes",
    "diskBytes",
];

fn is_primitive_marker(map: &Map<String, Value>) -> bool {
    map.len() == 1
        && map
            .keys()
            .next()
            .is_some_and(|k| matches!(k.as_str(), "$undefined" | "$num" | "$bigint" | "$utf16"))
}

fn is_non_plain_object_marker(map: &Map<String, Value>) -> bool {
    map.len() == 1
        && map.keys().next().is_some_and(|k| {
            matches!(
                k.as_str(),
                "$bytes" | "$buffer" | "$date" | "$regexp" | "$map" | "$set"
            )
        })
}

fn unwrap_plain_object(value: &Value) -> Option<&Map<String, Value>> {
    let map = value.as_object()?;
    if is_primitive_marker(map) || is_non_plain_object_marker(map) {
        return None;
    }
    if map.len() == 1
        && let Some(Value::Object(inner)) = map.get("$object")
    {
        return Some(inner);
    }
    Some(map)
}

fn is_record_ref(value: &Value) -> bool {
    let Some(map) = value.as_object() else {
        return false;
    };
    !is_primitive_marker(map)
}

fn js_is_nullish(value: &Value) -> Option<&'static str> {
    if value.is_null() {
        Some("null")
    } else if js::is_undefined(value) {
        Some("undefined")
    } else {
        None
    }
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

fn js_object_keys(value: &Value) -> Result<Vec<String>, String> {
    if js_is_nullish(value).is_some() {
        return Err("TypeError: Cannot convert undefined or null to object".to_string());
    }
    match value {
        Value::Bool(_) | Value::Number(_) => Ok(Vec::new()),
        Value::String(s) => Ok((0..s.encode_utf16().count())
            .map(|i| i.to_string())
            .collect()),
        Value::Array(items) => Ok((0..items.len()).map(|i| i.to_string()).collect()),
        Value::Object(map) => {
            if map.len() == 1 {
                if map.contains_key("$num")
                    || map.contains_key("$bigint")
                    || map.contains_key("$date")
                    || map.contains_key("$regexp")
                    || map.contains_key("$map")
                    || map.contains_key("$set")
                {
                    return Ok(Vec::new());
                }
                if let Some(Value::Array(units)) = map.get("$utf16") {
                    return Ok((0..units.len()).map(|i| i.to_string()).collect());
                }
                if let Some(Value::Array(bytes)) = map.get("$bytes").or_else(|| map.get("$buffer"))
                {
                    return Ok((0..bytes.len()).map(|i| i.to_string()).collect());
                }
            }
            let target = unwrap_plain_object(value).unwrap_or(map);
            let mut indices: Vec<(u32, String)> = Vec::new();
            let mut others: Vec<String> = Vec::new();
            for k in target.keys() {
                if let Some(idx) = parse_array_index(k) {
                    indices.push((idx, k.clone()));
                } else {
                    others.push(k.clone());
                }
            }
            indices.sort_unstable_by_key(|(idx, _)| *idx);
            let mut out = Vec::with_capacity(target.len());
            for (_, k) in indices {
                out.push(k);
            }
            out.extend(others);
            Ok(out)
        }
        Value::Null => Err("TypeError: Cannot convert undefined or null to object".to_string()),
    }
}

fn find_unknown_in_record(value: &Value, allowed: &[&str]) -> Result<Option<String>, String> {
    for key in js_object_keys(value)? {
        if !allowed.iter().any(|a| *a == key) {
            return Ok(Some(key));
        }
    }
    Ok(None)
}

fn has_own_key(value: &Value, key: &str) -> bool {
    unwrap_plain_object(value).is_some_and(|map| map.contains_key(key))
}

fn get_prop<'a>(value: &'a Value, key: &str) -> Result<&'a Value, String> {
    if let Some(kind) = js_is_nullish(value) {
        return Err(format!(
            "TypeError: Cannot read properties of {kind} (reading '{key}')"
        ));
    }
    if let Some(map) = unwrap_plain_object(value)
        && let Some(v) = map.get(key)
    {
        return Ok(v);
    }
    static UNDEF: std::sync::OnceLock<Value> = std::sync::OnceLock::new();
    Ok(UNDEF.get_or_init(js::undefined))
}

fn as_js_f64(value: &Value) -> Option<f64> {
    if let Some(n) = value.as_f64() {
        return Some(n);
    }
    if let Some(map) = value.as_object()
        && map.len() == 1
        && let Some(Value::String(tag)) = map.get("$num")
    {
        return match tag.as_str() {
            "NaN" => Some(f64::NAN),
            "Infinity" => Some(f64::INFINITY),
            "-Infinity" => Some(f64::NEG_INFINITY),
            "-0" => Some(-0.0),
            _ => None,
        };
    }
    None
}

fn is_limit_in_range(name: &str, value: &Value) -> bool {
    let Some(n) = as_js_f64(value) else {
        return false;
    };
    if !n.is_finite() || n.fract() != 0.0 {
        return false;
    }
    let (min, max) = match name {
        "wallClockMs" => (WALL_CLOCK_MIN, WALL_CLOCK_MAX),
        "outputBytes" => (OUTPUT_BYTES_MIN, OUTPUT_BYTES_MAX),
        "processes" => (PROCESSES_MIN, PROCESSES_MAX),
        "memoryBytes" => (MEMORY_BYTES_MIN, MEMORY_BYTES_MAX),
        "diskBytes" => (DISK_BYTES_MIN, DISK_BYTES_MAX),
        _ => return false,
    };
    n >= min && n <= max
}

fn is_writable_area(value: &Value) -> bool {
    matches!(value.as_str(), Some("none" | "read-write"))
}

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

fn parse_radix_f64(digits: &str, radix: u32) -> f64 {
    if digits.is_empty() {
        return f64::NAN;
    }
    let mut acc = 0.0_f64;
    let base = radix as f64;
    for b in digits.bytes() {
        let d = match b {
            b'0'..=b'9' => (b - b'0') as u32,
            b'a'..=b'f' => (b - b'a' + 10) as u32,
            b'A'..=b'F' => (b - b'A' + 10) as u32,
            _ => return f64::NAN,
        };
        if d >= radix {
            return f64::NAN;
        }
        acc = acc * base + (d as f64);
    }
    acc
}

fn parse_iso_date_ms(iso: &str) -> f64 {
    // Parse standard `YYYY-MM-DDTHH:MM:SS.sssZ` (or ±YYYYYY-...) emitted by `Date.prototype.toISOString()`.
    let bytes = iso.as_bytes();
    let Some(t_pos) = bytes.iter().position(|&b| b == b'T') else {
        return f64::NAN;
    };
    let date_part = &iso[..t_pos];
    let Some(time_part) = iso[t_pos + 1..].strip_suffix('Z') else {
        return f64::NAN;
    };
    let (sign, rest_date) = if let Some(r) = date_part.strip_prefix('-') {
        (-1i64, r)
    } else if let Some(r) = date_part.strip_prefix('+') {
        (1i64, r)
    } else {
        (1i64, date_part)
    };
    let mut dp = rest_date.split('-');
    let (Some(ys), Some(ms), Some(ds), None) = (dp.next(), dp.next(), dp.next(), dp.next()) else {
        return f64::NAN;
    };
    let (Ok(y_abs), Ok(m), Ok(d)) = (ys.parse::<i64>(), ms.parse::<i64>(), ds.parse::<i64>())
    else {
        return f64::NAN;
    };
    let year = sign * y_abs;
    let mut tp = time_part.split(':');
    let (Some(hs), Some(mins), Some(secs_part), None) =
        (tp.next(), tp.next(), tp.next(), tp.next())
    else {
        return f64::NAN;
    };
    let (secs_str, ms_str) = match secs_part.split_once('.') {
        Some((s, f)) => (s, f),
        None => (secs_part, "0"),
    };
    let (Ok(h), Ok(min), Ok(sec), Ok(millis)) = (
        hs.parse::<i64>(),
        mins.parse::<i64>(),
        secs_str.parse::<i64>(),
        ms_str.parse::<i64>(),
    ) else {
        return f64::NAN;
    };
    // Howard Hinnant's civil-from-days inverse (days since 1970-01-01).
    let y = year - i64::from(m <= 2);
    let era = y.div_euclid(400);
    let yoe = y.rem_euclid(400);
    let doy = (153 * (m + if m > 2 { -3 } else { 9 }) + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146_097 + doe - 719_468;
    let total_ms = (((days * 24 + h) * 60 + min) * 60 + sec) * 1000 + millis;
    total_ms as f64
}

fn js_string_to_number(s: &str) -> f64 {
    let trimmed = s.trim_matches(is_js_ws);
    if trimmed.is_empty() {
        return 0.0;
    }
    if trimmed == "Infinity" || trimmed == "+Infinity" {
        return f64::INFINITY;
    }
    if trimmed == "-Infinity" {
        return f64::NEG_INFINITY;
    }
    if let Some(hex) = trimmed
        .strip_prefix("0x")
        .or_else(|| trimmed.strip_prefix("0X"))
    {
        return parse_radix_f64(hex, 16);
    }
    if let Some(oct) = trimmed
        .strip_prefix("0o")
        .or_else(|| trimmed.strip_prefix("0O"))
    {
        return parse_radix_f64(oct, 8);
    }
    if let Some(bin) = trimmed
        .strip_prefix("0b")
        .or_else(|| trimmed.strip_prefix("0B"))
    {
        return parse_radix_f64(bin, 2);
    }
    if trimmed
        .bytes()
        .any(|b| b.is_ascii_alphabetic() && !matches!(b, b'e' | b'E'))
    {
        return f64::NAN;
    }
    trimmed.parse::<f64>().unwrap_or(f64::NAN)
}

fn js_array_element_to_string(v: &Value) -> String {
    if v.is_null() || js::is_undefined(v) {
        return String::new();
    }
    if let Some(b) = v.as_bool() {
        return b.to_string();
    }
    if let Some(n) = as_js_f64(v) {
        return js::number_to_string(n);
    }
    if let Some(s) = v.as_str() {
        return s.to_string();
    }
    if let Some(map) = v.as_object()
        && map.len() == 1
        && let Some(Value::String(bi)) = map.get("$bigint")
    {
        return bi.clone();
    }
    if let Some(items) = v.as_array() {
        return items
            .iter()
            .map(js_array_element_to_string)
            .collect::<Vec<_>>()
            .join(",");
    }
    "[object Object]".to_string()
}

fn js_to_number(value: &Value) -> Result<f64, String> {
    if value.is_null() {
        return Ok(0.0);
    }
    if js::is_undefined(value) {
        return Ok(f64::NAN);
    }
    if let Some(b) = value.as_bool() {
        return Ok(if b { 1.0 } else { 0.0 });
    }
    if let Some(n) = as_js_f64(value) {
        return Ok(n);
    }
    if let Some(s) = value.as_str() {
        return Ok(js_string_to_number(s));
    }
    if let Some(arr) = value.as_array() {
        let joined = arr
            .iter()
            .map(js_array_element_to_string)
            .collect::<Vec<_>>()
            .join(",");
        return Ok(js_string_to_number(&joined));
    }
    if let Some(map) = value.as_object()
        && map.len() == 1
    {
        if map.contains_key("$bigint") {
            return Err("TypeError: Cannot convert a BigInt value to a number".to_string());
        }
        if let Some(date_val) = map.get("$date") {
            return Ok(match date_val.as_str() {
                Some(iso) => parse_iso_date_ms(iso),
                None => f64::NAN,
            });
        }
        if let Some(Value::Array(bytes)) = map.get("$bytes").or_else(|| map.get("$buffer")) {
            let joined = bytes
                .iter()
                .map(|b| b.as_u64().unwrap_or(0).to_string())
                .collect::<Vec<_>>()
                .join(",");
            return Ok(js_string_to_number(&joined));
        }
    }
    Ok(f64::NAN)
}

fn f64_to_wire_value(n: f64) -> Value {
    if n.is_nan() {
        return json!({ "$num": "NaN" });
    }
    if n.is_infinite() {
        return json!({ "$num": if n.is_sign_positive() { "Infinity" } else { "-Infinity" } });
    }
    if n == 0.0 && n.is_sign_negative() {
        return json!({ "$num": "-0" });
    }
    if n.fract() == 0.0 && n.abs() < ((1_u64 << 53) as f64) {
        return json!(n as i64);
    }
    serde_json::Number::from_f64(n)
        .map(Value::Number)
        .unwrap_or_else(|| json!({ "$num": "NaN" }))
}

fn js_math_min(a: &Value, b: &Value) -> Result<Value, String> {
    let na = js_to_number(a)?;
    let nb = js_to_number(b)?;
    if na.is_nan() || nb.is_nan() {
        return Ok(f64_to_wire_value(f64::NAN));
    }
    let res = if na == 0.0 && nb == 0.0 {
        if na.is_sign_negative() || nb.is_sign_negative() {
            -0.0
        } else {
            0.0
        }
    } else if na < nb {
        na
    } else {
        nb
    };
    Ok(f64_to_wire_value(res))
}

fn stricter_area(a: &Value, b: &Value) -> &'static str {
    if a.as_str() == Some("read-write") && b.as_str() == Some("read-write") {
        "read-write"
    } else {
        "none"
    }
}

fn stricter_optional_limit(a: &Value, b: &Value) -> Result<Value, String> {
    if a.is_null() {
        return Ok(b.clone());
    }
    if b.is_null() {
        return Ok(a.clone());
    }
    js_math_min(a, b)
}

fn json_escape(text: &str) -> String {
    let mut out = String::with_capacity(text.len() + 2);
    out.push('"');
    for ch in text.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\x08' => out.push_str("\\b"),
            '\x0c' => out.push_str("\\f"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if u32::from(c) < 0x20 => out.push_str(&format!("\\u{:04x}", u32::from(c))),
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

fn stringify_wire_value(value: &Value) -> Result<Option<String>, String> {
    if js::is_undefined(value) {
        return Ok(None);
    }
    if value.is_null() {
        return Ok(Some("null".to_string()));
    }
    if let Some(b) = value.as_bool() {
        return Ok(Some(if b { "true" } else { "false" }.to_string()));
    }
    if let Some(n) = as_js_f64(value) {
        if !n.is_finite() {
            return Ok(Some("null".to_string()));
        }
        if n == 0.0 {
            return Ok(Some("0".to_string()));
        }
        return Ok(Some(js::number_to_string(n)));
    }
    if let Some(s) = value.as_str() {
        return Ok(Some(json_escape(s)));
    }
    if let Some(arr) = value.as_array() {
        let mut parts = Vec::with_capacity(arr.len());
        for item in arr {
            parts.push(stringify_wire_value(item)?.unwrap_or_else(|| "null".to_string()));
        }
        return Ok(Some(format!("[{}]", parts.join(","))));
    }
    if let Some(map) = value.as_object() {
        if map.len() == 1 {
            if map.contains_key("$bigint") {
                return Err("TypeError: Do not know how to serialize a BigInt".to_string());
            }
            if let Some(date_val) = map.get("$date") {
                return Ok(Some(match date_val.as_str() {
                    Some(iso) if iso != "Invalid" => json_escape(iso),
                    _ => "null".to_string(),
                }));
            }
            if let Some(Value::Array(units)) = map.get("$utf16") {
                let mut out = String::from("\"");
                let mut idx = 0;
                while idx < units.len() {
                    let code = units[idx].as_u64().unwrap_or(0) as u16;
                    if (0xD800..=0xDBFF).contains(&code)
                        && let Some(next_val) = units.get(idx + 1)
                    {
                        let low = next_val.as_u64().unwrap_or(0) as u16;
                        if (0xDC00..=0xDFFF).contains(&low) {
                            let cp =
                                0x10000 + (((code as u32 - 0xD800) << 10) | (low as u32 - 0xDC00));
                            if let Some(ch) = char::from_u32(cp) {
                                out.push(ch);
                            }
                            idx += 2;
                            continue;
                        }
                    }
                    if (0xD800..=0xDFFF).contains(&code) {
                        out.push_str(&format!("\\u{code:04x}"));
                    } else if let Some(ch) = char::from_u32(u32::from(code)) {
                        match ch {
                            '"' => out.push_str("\\\""),
                            '\\' => out.push_str("\\\\"),
                            '\x08' => out.push_str("\\b"),
                            '\x0c' => out.push_str("\\f"),
                            '\n' => out.push_str("\\n"),
                            '\r' => out.push_str("\\r"),
                            '\t' => out.push_str("\\t"),
                            c if u32::from(c) < 0x20 => {
                                out.push_str(&format!("\\u{:04x}", u32::from(c)));
                            }
                            c => out.push(c),
                        }
                    }
                    idx += 1;
                }
                out.push('"');
                return Ok(Some(out));
            }
            if let Some(Value::Array(bytes)) = map.get("$buffer") {
                let items: Vec<String> = bytes
                    .iter()
                    .map(|b| b.as_u64().unwrap_or(0).to_string())
                    .collect();
                return Ok(Some(format!(
                    "{{\"type\":\"Buffer\",\"data\":[{}]}}",
                    items.join(",")
                )));
            }
            if let Some(Value::Array(bytes)) = map.get("$bytes") {
                let mut parts = Vec::with_capacity(bytes.len());
                for (i, b) in bytes.iter().enumerate() {
                    let n = b.as_u64().unwrap_or(0);
                    parts.push(format!("\"{i}\":{n}"));
                }
                return Ok(Some(format!("{{{}}}", parts.join(","))));
            }
            if map.contains_key("$regexp") || map.contains_key("$map") || map.contains_key("$set") {
                return Ok(Some("{}".to_string()));
            }
        }
        let keys = js_object_keys(value)?;
        let target = unwrap_plain_object(value).unwrap_or(map);
        let mut parts = Vec::new();
        for k in keys {
            if let Some(v) = target.get(&k)
                && let Some(rendered) = stringify_wire_value(v)?
            {
                parts.push(format!("{}:{rendered}", json_escape(&k)));
            }
        }
        return Ok(Some(format!("{{{}}}", parts.join(","))));
    }
    Ok(Some("null".to_string()))
}

fn canonical_repro_policy_json(policy: &Value) -> Result<String, String> {
    let fs = get_prop(policy, "filesystem")?;
    let inputs = get_prop(fs, "inputs")?;
    let scratch = get_prop(fs, "scratch")?;
    let output = get_prop(fs, "output")?;
    let network = get_prop(policy, "network")?;
    let limits = get_prop(policy, "limits")?;
    let wall_clock_ms = get_prop(limits, "wallClockMs")?;
    let output_bytes = get_prop(limits, "outputBytes")?;
    let processes = get_prop(limits, "processes")?;
    let memory_bytes = get_prop(limits, "memoryBytes")?;
    let disk_bytes = get_prop(limits, "diskBytes")?;
    let evidence = get_prop(policy, "evidence")?;
    let denials = get_prop(evidence, "denials")?;

    let mut fs_obj = Map::new();
    fs_obj.insert("inputs".to_string(), inputs.clone());
    fs_obj.insert("scratch".to_string(), scratch.clone());
    fs_obj.insert("output".to_string(), output.clone());

    let mut lim_obj = Map::new();
    lim_obj.insert("wallClockMs".to_string(), wall_clock_ms.clone());
    lim_obj.insert("outputBytes".to_string(), output_bytes.clone());
    lim_obj.insert("processes".to_string(), processes.clone());
    lim_obj.insert("memoryBytes".to_string(), memory_bytes.clone());
    lim_obj.insert("diskBytes".to_string(), disk_bytes.clone());

    let mut ev_obj = Map::new();
    ev_obj.insert("denials".to_string(), denials.clone());

    let mut root = Map::new();
    root.insert("filesystem".to_string(), Value::Object(fs_obj));
    root.insert("network".to_string(), network.clone());
    root.insert("limits".to_string(), Value::Object(lim_obj));
    root.insert("evidence".to_string(), Value::Object(ev_obj));

    Ok(stringify_wire_value(&Value::Object(root))?.unwrap_or_else(|| "{}".to_string()))
}

/// Port of `isRecord` (`src/shared/reproPolicy.ts:81`).
pub fn is_record(value: Value) -> Result<bool, String> {
    Ok(is_record_ref(&value))
}

/// Port of `findUnknownKey` (`src/shared/reproPolicy.ts:86`).
pub fn find_unknown_key(value: Value, allowed: Vec<String>) -> Result<Option<String>, String> {
    for key in js_object_keys(&value)? {
        if !allowed.iter().any(|a| a == &key) {
            return Ok(Some(key));
        }
    }
    Ok(None)
}

/// Port of `parseReproPolicy` (`src/shared/reproPolicy.ts:118`).
pub fn parse_repro_policy(raw: Value) -> Result<Value, String> {
    let reject = |reason: &str, detail: String| {
        Ok(json!({ "ok": false, "reason": reason, "detail": detail }))
    };

    if !is_record_ref(&raw) {
        return reject("invalid-shape", "policy".to_string());
    }
    if let Some(unknown) = find_unknown_in_record(&raw, TOP_KEYS)? {
        return reject("unknown-key", unknown);
    }
    for &key in TOP_KEYS {
        if !has_own_key(&raw, key) {
            return reject("invalid-shape", key.to_string());
        }
    }

    let filesystem = get_prop(&raw, "filesystem")?;
    if !is_record_ref(filesystem) {
        return reject("invalid-shape", "filesystem".to_string());
    }
    if let Some(unknown_fs) = find_unknown_in_record(filesystem, FS_KEYS)? {
        return reject("unknown-key", format!("filesystem.{unknown_fs}"));
    }
    for &key in FS_KEYS {
        if !has_own_key(filesystem, key) {
            return reject("invalid-shape", format!("filesystem.{key}"));
        }
    }
    if get_prop(filesystem, "inputs")?.as_str() != Some("read-only") {
        return reject("unsupported-value", "filesystem.inputs".to_string());
    }
    for area in ["scratch", "output"] {
        if !is_writable_area(get_prop(filesystem, area)?) {
            return reject("unsupported-value", format!("filesystem.{area}"));
        }
    }

    if get_prop(&raw, "network")?.as_str() != Some("deny") {
        return reject("unsupported-value", "network".to_string());
    }

    let limits = get_prop(&raw, "limits")?;
    if !is_record_ref(limits) {
        return reject("invalid-shape", "limits".to_string());
    }
    if let Some(unknown_limit) = find_unknown_in_record(limits, LIMIT_NAMES)? {
        return reject("unknown-key", format!("limits.{unknown_limit}"));
    }
    for &name in LIMIT_NAMES {
        if !has_own_key(limits, name) {
            return reject("invalid-shape", format!("limits.{name}"));
        }
    }
    for &name in LIMIT_NAMES {
        let val = get_prop(limits, name)?;
        let optional = name == "memoryBytes" || name == "diskBytes";
        if optional && val.is_null() {
            continue;
        }
        if !is_limit_in_range(name, val) {
            return reject("limit-out-of-range", format!("limits.{name}"));
        }
    }

    let evidence = get_prop(&raw, "evidence")?;
    if !is_record_ref(evidence) {
        return reject("invalid-shape", "evidence".to_string());
    }
    if let Some(unknown_evidence) = find_unknown_in_record(evidence, &["denials"])? {
        return reject("unknown-key", format!("evidence.{unknown_evidence}"));
    }
    if !has_own_key(evidence, "denials") {
        return reject("invalid-shape", "evidence.denials".to_string());
    }
    let denials = get_prop(evidence, "denials")?;
    if !matches!(denials.as_str(), Some("required" | "if-available")) {
        return reject("unsupported-value", "evidence.denials".to_string());
    }

    Ok(json!({
        "ok": true,
        "value": {
            "filesystem": {
                "inputs": "read-only",
                "scratch": get_prop(filesystem, "scratch")?.clone(),
                "output": get_prop(filesystem, "output")?.clone(),
            },
            "network": "deny",
            "limits": {
                "wallClockMs": get_prop(limits, "wallClockMs")?.clone(),
                "outputBytes": get_prop(limits, "outputBytes")?.clone(),
                "processes": get_prop(limits, "processes")?.clone(),
                "memoryBytes": get_prop(limits, "memoryBytes")?.clone(),
                "diskBytes": get_prop(limits, "diskBytes")?.clone(),
            },
            "evidence": {
                "denials": denials.clone(),
            },
        },
    }))
}

/// Port of `narrowReproPolicy` (`src/shared/reproPolicy.ts:211`).
pub fn narrow_repro_policy(requested: Value, local_ceiling: Value) -> Result<Value, String> {
    let req_fs = get_prop(&requested, "filesystem")?;
    let req_scratch = get_prop(req_fs, "scratch")?;
    let ceil_fs = get_prop(&local_ceiling, "filesystem")?;
    let ceil_scratch = get_prop(ceil_fs, "scratch")?;
    let req_output = get_prop(req_fs, "output")?;
    let ceil_output = get_prop(ceil_fs, "output")?;

    let req_limits = get_prop(&requested, "limits")?;
    let req_wall = get_prop(req_limits, "wallClockMs")?;
    let ceil_limits = get_prop(&local_ceiling, "limits")?;
    let ceil_wall = get_prop(ceil_limits, "wallClockMs")?;
    let wall_clock_ms = js_math_min(req_wall, ceil_wall)?;

    let req_out_b = get_prop(req_limits, "outputBytes")?;
    let ceil_out_b = get_prop(ceil_limits, "outputBytes")?;
    let output_bytes = js_math_min(req_out_b, ceil_out_b)?;

    let req_procs = get_prop(req_limits, "processes")?;
    let ceil_procs = get_prop(ceil_limits, "processes")?;
    let processes = js_math_min(req_procs, ceil_procs)?;

    let req_mem = get_prop(req_limits, "memoryBytes")?;
    let ceil_mem = get_prop(ceil_limits, "memoryBytes")?;
    let memory_bytes = stricter_optional_limit(req_mem, ceil_mem)?;

    let req_disk = get_prop(req_limits, "diskBytes")?;
    let ceil_disk = get_prop(ceil_limits, "diskBytes")?;
    let disk_bytes = stricter_optional_limit(req_disk, ceil_disk)?;

    let req_ev = get_prop(&requested, "evidence")?;
    let req_denials = get_prop(req_ev, "denials")?;
    let denials = if req_denials.as_str() == Some("required") {
        "required"
    } else {
        let ceil_ev = get_prop(&local_ceiling, "evidence")?;
        let ceil_denials = get_prop(ceil_ev, "denials")?;
        if ceil_denials.as_str() == Some("required") {
            "required"
        } else {
            "if-available"
        }
    };

    Ok(json!({
        "filesystem": {
            "inputs": "read-only",
            "scratch": stricter_area(req_scratch, ceil_scratch),
            "output": stricter_area(req_output, ceil_output),
        },
        "network": "deny",
        "limits": {
            "wallClockMs": wall_clock_ms,
            "outputBytes": output_bytes,
            "processes": processes,
            "memoryBytes": memory_bytes,
            "diskBytes": disk_bytes,
        },
        "evidence": {
            "denials": denials,
        },
    }))
}

/// Port of `isReproPolicyWithin` (`src/shared/reproPolicy.ts:242`).
pub fn is_repro_policy_within(inner: Value, outer: Value) -> Result<bool, String> {
    let narrowed = narrow_repro_policy(outer, inner.clone())?;
    Ok(canonical_repro_policy_json(&narrowed)? == canonical_repro_policy_json(&inner)?)
}

/// Port of `computeReproPolicyDigest` (`src/shared/reproPolicy.ts:287`).
pub async fn compute_repro_policy_digest(policy: Value) -> Result<String, String> {
    let canonical = canonical_repro_policy_json(&policy)?;
    let digest = Sha256::digest(canonical.as_bytes());
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(64);
    for &b in digest.as_slice() {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0f) as usize] as char);
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_narrows_and_checks_within() {
        let default = json!({
            "filesystem": { "inputs": "read-only", "scratch": "read-write", "output": "read-write" },
            "network": "deny",
            "limits": { "wallClockMs": 30000, "outputBytes": 65536, "processes": 1, "memoryBytes": null, "diskBytes": null },
            "evidence": { "denials": "if-available" }
        });
        let stricter = json!({
            "filesystem": { "inputs": "read-only", "scratch": "none", "output": "read-write" },
            "network": "deny",
            "limits": { "wallClockMs": 10000, "outputBytes": 1024, "processes": 1, "memoryBytes": 67108864, "diskBytes": null },
            "evidence": { "denials": "required" }
        });
        assert_eq!(parse_repro_policy(default.clone()).unwrap()["ok"], true);
        assert!(is_repro_policy_within(stricter.clone(), default.clone()).unwrap());
        assert!(!is_repro_policy_within(default, stricter).unwrap());
    }
}
