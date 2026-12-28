//! Pure Rust execution engine for the deterministic `lingua utility` adapters.

use std::collections::{HashMap, HashSet};

use num_bigint::{BigInt, Sign};
use serde_json::{Map, Value};
use sha1::Sha1;
use sha2::{Digest, Sha256, Sha384, Sha512};
use unicode_normalization::UnicodeNormalization;

use crate::cli::js_json::{format_js_val, minify_js_val, parse_js_json, stringify_js};

pub enum OptionError {
    Malformed(String),
    InvalidOptions,
}

pub enum UtilityOutcome {
    Ok(String),
    OkUtf16(Vec<u16>),
    Err {
        reason: &'static str,
        detail: String,
    },
}

pub(crate) fn is_js_whitespace(ch: char) -> bool {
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

pub(crate) fn js_trim(input: &str) -> &str {
    input.trim_matches(is_js_whitespace)
}

fn parse_bool_option(key: &str, raw: &str) -> Result<bool, OptionError> {
    match raw {
        "true" | "1" | "yes" => Ok(true),
        "false" | "0" | "no" => Ok(false),
        _ => Err(OptionError::Malformed(format!(
            "Option \"{key}\" expects a boolean (true|false|1|0|yes|no); got \"{raw}\""
        ))),
    }
}

enum OptKind {
    Str,
    Bool,
}

fn validate_and_collect_options<'a>(
    id: &str,
    schema: &[(&str, OptKind)],
    cli_options: &[(&'a str, &'a str)],
) -> Result<HashMap<&'a str, &'a str>, OptionError> {
    let mut map = HashMap::new();
    for &(k, v) in cli_options {
        let Some((_, kind)) = schema.iter().find(|(name, _)| *name == k) else {
            let mut sorted: Vec<&str> = schema.iter().map(|(name, _)| *name).collect();
            sorted.sort_unstable();
            let list = if sorted.is_empty() {
                "(none)".to_string()
            } else {
                sorted.join(", ")
            };
            return Err(OptionError::Malformed(format!(
                "Adapter \"{id}\" has no option \"{k}\". Allowed: {list}"
            )));
        };
        if matches!(kind, OptKind::Bool) {
            parse_bool_option(k, v)?;
        }
        map.insert(k, v);
    }
    Ok(map)
}

pub enum ParsedUtilityOptions {
    Empty,
    JsonFormat {
        spaces: usize,
    },
    Hash {
        algorithm: &'static str,
    },
    StringCase {
        target: &'static str,
    },
    Slugify {
        separator: char,
        lowercase: bool,
    },
    LineSort {
        desc: bool,
        case_insensitive: bool,
        unique: bool,
        numeric: bool,
    },
    NumberBase {
        from: Option<u32>,
        to: u32,
        prefix_output: bool,
    },
    DiffText {
        baseline: String,
        json_mode: bool,
    },
    Uuid {
        format: &'static str,
        count: String,
        hyphens: bool,
    },
    LoremIpsum {
        unit: &'static str,
        count: String,
        start_with_classic: bool,
    },
    CronPhrase {
        annotate: bool,
    },
    RegexReplace {
        pattern: String,
        flags: String,
        replacement: String,
    },
}

pub fn parse_native_options(
    id: &str,
    cli_options: &[(&str, &str)],
) -> Result<ParsedUtilityOptions, OptionError> {
    match id {
        "json-minify" | "base64-encode" | "base64-decode" | "url-encode" | "url-decode"
        | "url-parse" | "html-entity-encode" | "html-entity-decode" | "text-stats"
        | "jwt-decode" | "timestamp" | "color-convert" | "string-inspect" => {
            validate_and_collect_options(id, &[], cli_options)?;
            Ok(ParsedUtilityOptions::Empty)
        }
        "json-format" => {
            let opts = validate_and_collect_options(id, &[("indent", OptKind::Str)], cli_options)?;
            let spaces = match opts.get("indent").copied().unwrap_or("2") {
                "2" => 2,
                "4" => 4,
                "minified" => 0,
                _ => return Err(OptionError::InvalidOptions),
            };
            Ok(ParsedUtilityOptions::JsonFormat { spaces })
        }
        "hash" => {
            let opts =
                validate_and_collect_options(id, &[("algorithm", OptKind::Str)], cli_options)?;
            let algorithm = match opts.get("algorithm").copied().unwrap_or("SHA-256") {
                "SHA-256" => "SHA-256",
                "SHA-1" => "SHA-1",
                "SHA-384" => "SHA-384",
                "SHA-512" => "SHA-512",
                _ => return Err(OptionError::InvalidOptions),
            };
            Ok(ParsedUtilityOptions::Hash { algorithm })
        }
        "string-case" => {
            let opts = validate_and_collect_options(id, &[("target", OptKind::Str)], cli_options)?;
            let target = match opts.get("target").copied().unwrap_or("camel") {
                "lower" => "lower",
                "upper" => "upper",
                "title" => "title",
                "camel" => "camel",
                "snake" => "snake",
                "kebab" => "kebab",
                _ => return Err(OptionError::InvalidOptions),
            };
            Ok(ParsedUtilityOptions::StringCase { target })
        }
        "slugify" => {
            let opts = validate_and_collect_options(
                id,
                &[("separator", OptKind::Str), ("lowercase", OptKind::Bool)],
                cli_options,
            )?;
            let separator = match opts.get("separator").copied().unwrap_or("hyphen") {
                "hyphen" => '-',
                "underscore" => '_',
                _ => return Err(OptionError::InvalidOptions),
            };
            let lowercase = match opts.get("lowercase").copied() {
                Some(raw) => parse_bool_option("lowercase", raw)?,
                None => true,
            };
            Ok(ParsedUtilityOptions::Slugify {
                separator,
                lowercase,
            })
        }
        "line-sort" => {
            let opts = validate_and_collect_options(
                id,
                &[
                    ("direction", OptKind::Str),
                    ("caseInsensitive", OptKind::Bool),
                    ("unique", OptKind::Bool),
                    ("numeric", OptKind::Bool),
                ],
                cli_options,
            )?;
            let desc = match opts.get("direction").copied().unwrap_or("asc") {
                "asc" => false,
                "desc" => true,
                _ => return Err(OptionError::InvalidOptions),
            };
            let case_insensitive = match opts.get("caseInsensitive").copied() {
                Some(raw) => parse_bool_option("caseInsensitive", raw)?,
                None => false,
            };
            let unique = match opts.get("unique").copied() {
                Some(raw) => parse_bool_option("unique", raw)?,
                None => false,
            };
            let numeric = match opts.get("numeric").copied() {
                Some(raw) => parse_bool_option("numeric", raw)?,
                None => false,
            };
            Ok(ParsedUtilityOptions::LineSort {
                desc,
                case_insensitive,
                unique,
                numeric,
            })
        }
        "diff-text" => {
            let opts = validate_and_collect_options(
                id,
                &[("baseline", OptKind::Str), ("mode", OptKind::Str)],
                cli_options,
            )?;
            let baseline = opts.get("baseline").copied().unwrap_or("").to_string();
            let json_mode = match opts.get("mode").copied().unwrap_or("unified") {
                "unified" => false,
                "json" => true,
                _ => return Err(OptionError::InvalidOptions),
            };
            Ok(ParsedUtilityOptions::DiffText {
                baseline,
                json_mode,
            })
        }
        "uuid" => {
            let opts = validate_and_collect_options(
                id,
                &[
                    ("format", OptKind::Str),
                    ("count", OptKind::Str),
                    ("hyphens", OptKind::Bool),
                ],
                cli_options,
            )?;
            let format = match opts.get("format").copied().unwrap_or("v4") {
                "v4" => "v4",
                "v7" => "v7",
                "ulid" => "ulid",
                _ => return Err(OptionError::InvalidOptions),
            };
            let count = opts.get("count").copied().unwrap_or("3").to_string();
            let hyphens = match opts.get("hyphens").copied() {
                Some(raw) => parse_bool_option("hyphens", raw)?,
                None => true,
            };
            Ok(ParsedUtilityOptions::Uuid {
                format,
                count,
                hyphens,
            })
        }
        "lorem-ipsum" => {
            let opts = validate_and_collect_options(
                id,
                &[
                    ("unit", OptKind::Str),
                    ("count", OptKind::Str),
                    ("startWithClassic", OptKind::Bool),
                ],
                cli_options,
            )?;
            let unit = match opts.get("unit").copied().unwrap_or("paragraphs") {
                "words" => "words",
                "sentences" => "sentences",
                "paragraphs" => "paragraphs",
                _ => return Err(OptionError::InvalidOptions),
            };
            let count = opts.get("count").copied().unwrap_or("3").to_string();
            let start_with_classic = match opts.get("startWithClassic").copied() {
                Some(raw) => parse_bool_option("startWithClassic", raw)?,
                None => true,
            };
            Ok(ParsedUtilityOptions::LoremIpsum {
                unit,
                count,
                start_with_classic,
            })
        }
        "cron-phrase" => {
            let opts =
                validate_and_collect_options(id, &[("annotate", OptKind::Bool)], cli_options)?;
            let annotate = match opts.get("annotate").copied() {
                Some(raw) => parse_bool_option("annotate", raw)?,
                None => false,
            };
            Ok(ParsedUtilityOptions::CronPhrase { annotate })
        }
        "regex-replace" => {
            let opts = validate_and_collect_options(
                id,
                &[
                    ("pattern", OptKind::Str),
                    ("flags", OptKind::Str),
                    ("replacement", OptKind::Str),
                ],
                cli_options,
            )?;
            Ok(ParsedUtilityOptions::RegexReplace {
                pattern: opts.get("pattern").copied().unwrap_or("").to_string(),
                flags: opts.get("flags").copied().unwrap_or("g").to_string(),
                replacement: opts.get("replacement").copied().unwrap_or("").to_string(),
            })
        }
        "number-base" => {
            let opts = validate_and_collect_options(
                id,
                &[
                    ("from", OptKind::Str),
                    ("to", OptKind::Str),
                    ("prefixOutput", OptKind::Bool),
                ],
                cli_options,
            )?;
            let from = match opts.get("from").copied().unwrap_or("auto") {
                "auto" => None,
                "2" => Some(2),
                "8" => Some(8),
                "10" => Some(10),
                "16" => Some(16),
                _ => return Err(OptionError::InvalidOptions),
            };
            let to = match opts.get("to").copied().unwrap_or("10") {
                "2" => 2,
                "8" => 8,
                "10" => 10,
                "16" => 16,
                _ => return Err(OptionError::InvalidOptions),
            };
            let prefix_output = match opts.get("prefixOutput").copied() {
                Some(raw) => parse_bool_option("prefixOutput", raw)?,
                None => false,
            };
            Ok(ParsedUtilityOptions::NumberBase {
                from,
                to,
                prefix_output,
            })
        }
        _ => Err(OptionError::InvalidOptions),
    }
}

/// Formatting that fails in Node throws, which the CLI reports as `execution-error`.
pub fn format_outcome(formatted: Result<String, String>) -> UtilityOutcome {
    match formatted {
        Ok(text) => UtilityOutcome::Ok(text),
        Err(detail) => UtilityOutcome::Err {
            reason: "execution-error",
            detail,
        },
    }
}

pub fn execute_native_utility(
    id: &str,
    input: &str,
    options: &ParsedUtilityOptions,
) -> UtilityOutcome {
    match (id, options) {
        ("json-format", ParsedUtilityOptions::JsonFormat { spaces }) => {
            if js_trim(input).is_empty() {
                return UtilityOutcome::Ok(String::new());
            }
            match parse_js_json(input) {
                Ok(value) => format_outcome(format_js_val(&value, *spaces)),
                Err(detail) => UtilityOutcome::Err {
                    reason: "invalid-input",
                    detail,
                },
            }
        }
        ("json-minify", ParsedUtilityOptions::Empty) => {
            if js_trim(input).is_empty() {
                return UtilityOutcome::Err {
                    reason: "invalid-input",
                    detail: "empty input".to_string(),
                };
            }
            match parse_js_json(input) {
                Ok(value) => UtilityOutcome::Ok(minify_js_val(&value)),
                Err(detail) => UtilityOutcome::Err {
                    reason: "invalid-input",
                    detail,
                },
            }
        }
        ("base64-encode", ParsedUtilityOptions::Empty) => {
            UtilityOutcome::Ok(base64_encode(input.as_bytes()))
        }
        ("base64-decode", ParsedUtilityOptions::Empty) => {
            if js_trim(input).is_empty() {
                return UtilityOutcome::Ok(String::new());
            }
            let sanitized: String = input.chars().filter(|c| !is_js_whitespace(*c)).collect();
            match base64_decode_forgiving(&sanitized) {
                Ok(bytes) => {
                    let decoded = String::from_utf8_lossy(&bytes);
                    // `new TextDecoder().decode()` strips a leading UTF-8 BOM by default.
                    let stripped = decoded.strip_prefix('\u{FEFF}').unwrap_or(&decoded);
                    UtilityOutcome::Ok(stripped.to_string())
                }
                Err(detail) => UtilityOutcome::Err {
                    reason: "invalid-input",
                    detail: detail.to_string(),
                },
            }
        }
        ("url-encode", ParsedUtilityOptions::Empty) => {
            match urlcomponent_rs::port::encode_url_component(input.to_string()) {
                Ok(encoded) => UtilityOutcome::Ok(encoded),
                Err(detail) => UtilityOutcome::Err {
                    reason: "invalid-input",
                    detail,
                },
            }
        }
        ("url-decode", ParsedUtilityOptions::Empty) => {
            if input.is_empty() {
                return UtilityOutcome::Ok(String::new());
            }
            match urlcomponent_rs::port::decode_url_component_safe(input.to_string()) {
                Ok(Some(decoded)) => UtilityOutcome::Ok(decoded),
                Ok(None) => UtilityOutcome::Err {
                    reason: "invalid-input",
                    detail: "malformed percent-encoding".to_string(),
                },
                Err(detail) => UtilityOutcome::Err {
                    reason: "invalid-input",
                    detail,
                },
            }
        }
        ("url-parse", ParsedUtilityOptions::Empty) => run_url_parse(input),
        ("hash", ParsedUtilityOptions::Hash { algorithm }) => {
            UtilityOutcome::Ok(run_hash(input.as_bytes(), algorithm))
        }
        ("string-case", ParsedUtilityOptions::StringCase { target }) => {
            UtilityOutcome::Ok(run_string_case(input, target))
        }
        (
            "slugify",
            ParsedUtilityOptions::Slugify {
                separator,
                lowercase,
            },
        ) => UtilityOutcome::Ok(run_slugify(input, *separator, *lowercase)),
        (
            "line-sort",
            ParsedUtilityOptions::LineSort {
                desc,
                case_insensitive,
                unique,
                numeric,
            },
        ) => UtilityOutcome::Ok(run_line_sort(
            input,
            *desc,
            *case_insensitive,
            *unique,
            *numeric,
        )),
        (
            "number-base",
            ParsedUtilityOptions::NumberBase {
                from,
                to,
                prefix_output,
            },
        ) => run_number_base(input, *from, *to, *prefix_output),
        ("html-entity-encode", ParsedUtilityOptions::Empty) => {
            UtilityOutcome::Ok(encode_html_entities(input))
        }
        ("html-entity-decode", ParsedUtilityOptions::Empty) => {
            UtilityOutcome::OkUtf16(decode_html_entities_utf16(input))
        }
        ("text-stats", ParsedUtilityOptions::Empty) => UtilityOutcome::Ok(run_text_stats(input)),
        (
            "diff-text",
            ParsedUtilityOptions::DiffText {
                baseline,
                json_mode,
            },
        ) => crate::cli::utility_adapters_extra::run_diff_text(input, baseline, *json_mode),
        ("jwt-decode", ParsedUtilityOptions::Empty) => {
            crate::cli::utility_adapters_extra::run_jwt_decode(input)
        }
        ("timestamp", ParsedUtilityOptions::Empty) => {
            crate::cli::utility_adapters_extra::run_timestamp(input)
        }
        ("color-convert", ParsedUtilityOptions::Empty) => {
            crate::cli::utility_adapters_extra::run_color_convert(input)
        }
        (
            "uuid",
            ParsedUtilityOptions::Uuid {
                format,
                count,
                hyphens,
            },
        ) => crate::cli::utility_adapters_extra::run_uuid(format, count, *hyphens),
        (
            "lorem-ipsum",
            ParsedUtilityOptions::LoremIpsum {
                unit,
                count,
                start_with_classic,
            },
        ) => crate::cli::utility_adapters_extra::run_lorem_ipsum(unit, count, *start_with_classic),
        ("string-inspect", ParsedUtilityOptions::Empty) => {
            crate::cli::utility_adapters_extra::run_string_inspect(input)
        }
        ("cron-phrase", ParsedUtilityOptions::CronPhrase { annotate }) => {
            crate::cli::utility_adapters_extra::run_cron_phrase(input, *annotate)
        }
        (
            "regex-replace",
            ParsedUtilityOptions::RegexReplace {
                pattern,
                flags,
                replacement,
            },
        ) => crate::cli::utility_adapters_extra::run_regex_replace(
            input,
            pattern,
            flags,
            replacement,
        ),
        _ => UtilityOutcome::Err {
            reason: "execution-error",
            detail: format!("unsupported native utility \"{id}\""),
        },
    }
}

const B64_TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

fn base64_encode(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    let (chunks, rem) = bytes.as_chunks::<3>();
    for chunk in chunks {
        let n = ((chunk[0] as u32) << 16) | ((chunk[1] as u32) << 8) | (chunk[2] as u32);
        out.push(B64_TABLE[((n >> 18) & 0x3f) as usize] as char);
        out.push(B64_TABLE[((n >> 12) & 0x3f) as usize] as char);
        out.push(B64_TABLE[((n >> 6) & 0x3f) as usize] as char);
        out.push(B64_TABLE[(n & 0x3f) as usize] as char);
    }
    match rem.len() {
        1 => {
            let n = (rem[0] as u32) << 16;
            out.push(B64_TABLE[((n >> 18) & 0x3f) as usize] as char);
            out.push(B64_TABLE[((n >> 12) & 0x3f) as usize] as char);
            out.push('=');
            out.push('=');
        }
        2 => {
            let n = ((rem[0] as u32) << 16) | ((rem[1] as u32) << 8);
            out.push(B64_TABLE[((n >> 18) & 0x3f) as usize] as char);
            out.push(B64_TABLE[((n >> 12) & 0x3f) as usize] as char);
            out.push(B64_TABLE[((n >> 6) & 0x3f) as usize] as char);
            out.push('=');
        }
        _ => {}
    }
    out
}

fn b64_val(b: u8) -> Option<u8> {
    match b {
        b'A'..=b'Z' => Some(b - b'A'),
        b'a'..=b'z' => Some(b - b'a' + 26),
        b'0'..=b'9' => Some(b - b'0' + 52),
        b'+' => Some(62),
        b'/' => Some(63),
        _ => None,
    }
}

/// WHATWG forgiving-base64 decode (matching Node's `atob` after whitespace stripping).
pub(crate) fn base64_decode_forgiving(input: &str) -> Result<Vec<u8>, &'static str> {
    let bytes = input.as_bytes();
    let trimmed = if bytes.len().is_multiple_of(4) {
        if let Some(s) = bytes.strip_suffix(b"==") {
            s
        } else if let Some(s) = bytes.strip_suffix(b"=") {
            s
        } else {
            bytes
        }
    } else {
        bytes
    };
    let mut out = Vec::with_capacity((trimmed.len() * 3) / 4);
    let mut acc: u32 = 0;
    let mut bits: u32 = 0;
    for &b in trimmed {
        let v = b64_val(b).ok_or("Invalid character")? as u32;
        acc = (acc << 6) | v;
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push(((acc >> bits) & 0xff) as u8);
        }
    }
    if trimmed.len() % 4 == 1 {
        return Err("The string to be decoded is not correctly encoded.");
    }
    Ok(out)
}

fn run_url_parse(input: &str) -> UtilityOutcome {
    let trimmed = js_trim(input);
    if trimmed.is_empty() {
        return UtilityOutcome::Ok(String::new());
    }
    let Ok(mut parsed) = url::Url::parse(trimmed) else {
        return UtilityOutcome::Err {
            reason: "invalid-input",
            detail: "Not a valid absolute URL".to_string(),
        };
    };
    // WHATWG URL normalizes Windows drive-letter `|` to `:` in `file:` paths.
    if parsed.scheme() == "file" {
        let path = parsed.path().to_string();
        let bytes = path.as_bytes();
        if bytes.len() >= 3
            && bytes[0] == b'/'
            && bytes[1].is_ascii_alphabetic()
            && bytes[2] == b'|'
            && (bytes.len() == 3 || bytes[3] == b'/')
        {
            let mut fixed = path;
            fixed.replace_range(2..3, ":");
            parsed.set_path(&fixed);
        }
    }

    let hostname = parsed.host_str().unwrap_or("").to_string();
    let port = parsed.port().map(|p| p.to_string()).unwrap_or_default();
    let host = if port.is_empty() {
        hostname.clone()
    } else {
        format!("{hostname}:{port}")
    };
    let search = match parsed.query() {
        Some(q) if !q.is_empty() => format!("?{q}"),
        _ => String::new(),
    };
    let hash = match parsed.fragment() {
        Some(f) if !f.is_empty() => format!("#{f}"),
        _ => String::new(),
    };

    let mut search_params = Map::new();
    for (k, v) in parsed.query_pairs() {
        let key = k.into_owned();
        let val = Value::String(v.into_owned());
        match search_params.get_mut(&key) {
            None => {
                search_params.insert(key, val);
            }
            Some(Value::Array(arr)) => arr.push(val),
            Some(existing) => {
                let first = existing.take();
                *existing = Value::Array(vec![first, val]);
            }
        }
    }

    let mut obj = Map::new();
    obj.insert(
        "href".to_string(),
        Value::String(parsed.as_str().to_string()),
    );
    obj.insert(
        "protocol".to_string(),
        Value::String(format!("{}:", parsed.scheme())),
    );
    obj.insert("host".to_string(), Value::String(host));
    obj.insert("hostname".to_string(), Value::String(hostname));
    obj.insert("port".to_string(), Value::String(port));
    obj.insert(
        "pathname".to_string(),
        Value::String(parsed.path().to_string()),
    );
    obj.insert("search".to_string(), Value::String(search));
    obj.insert("hash".to_string(), Value::String(hash));
    obj.insert(
        "username".to_string(),
        Value::String(parsed.username().to_string()),
    );
    obj.insert(
        "password".to_string(),
        Value::String(parsed.password().unwrap_or("").to_string()),
    );
    obj.insert(
        "origin".to_string(),
        Value::String(parsed.origin().ascii_serialization()),
    );
    obj.insert("searchParams".to_string(), Value::Object(search_params));
    UtilityOutcome::Ok(stringify_js(&Value::Object(obj), 2))
}

fn to_hex(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0f) as usize] as char);
    }
    out
}

fn run_hash(bytes: &[u8], algorithm: &str) -> String {
    match algorithm {
        "SHA-1" => to_hex(&Sha1::digest(bytes)),
        "SHA-384" => to_hex(&Sha384::digest(bytes)),
        "SHA-512" => to_hex(&Sha512::digest(bytes)),
        _ => to_hex(&Sha256::digest(bytes)),
    }
}

fn run_string_case(input: &str, target: &str) -> String {
    // 1. `([a-z0-9])([A-Z])` -> `$1 $2`
    let chars: Vec<char> = input.chars().collect();
    let mut pass1 = Vec::with_capacity(chars.len());
    for i in 0..chars.len() {
        let ch = chars[i];
        pass1.push(ch);
        if (ch.is_ascii_lowercase() || ch.is_ascii_digit())
            && chars.get(i + 1).is_some_and(char::is_ascii_uppercase)
        {
            pass1.push(' ');
        }
    }
    // 2. `([A-Z]+)([A-Z][a-z])` -> `$1 $2`
    let mut pass2 = String::with_capacity(pass1.len());
    for i in 0..pass1.len() {
        let ch = pass1[i];
        if i > 0
            && pass1[i - 1].is_ascii_uppercase()
            && ch.is_ascii_uppercase()
            && pass1.get(i + 1).is_some_and(char::is_ascii_lowercase)
        {
            pass2.push(' ');
        }
        pass2.push(ch);
    }
    // 3. `[_\-/.]+` -> `' '`, split by JS whitespace, lowercase
    let mut tokens: Vec<String> = Vec::new();
    let mut current = String::new();
    for ch in pass2.chars() {
        if matches!(ch, '_' | '-' | '/' | '.') || is_js_whitespace(ch) {
            if !current.is_empty() {
                tokens.push(current.to_lowercase());
                current.clear();
            }
        } else {
            current.push(ch);
        }
    }
    if !current.is_empty() {
        tokens.push(current.to_lowercase());
    }

    let capitalize = |word: &str| -> String {
        let mut iter = word.chars();
        let Some(first) = iter.next() else {
            return String::new();
        };
        // JS `word[0].toUpperCase() + word.slice(1)` only uppercases BMP chars
        // because `word[0]` is a lone high surrogate for supplementary scalars.
        if first.len_utf16() > 1 {
            return word.to_string();
        }
        let mut out = first.to_uppercase().to_string();
        out.push_str(iter.as_str());
        out
    };

    match target {
        "lower" => tokens.join(" "),
        "upper" => tokens.join(" ").to_uppercase(),
        "title" => tokens
            .iter()
            .map(|t| capitalize(t))
            .collect::<Vec<_>>()
            .join(" "),
        "camel" => tokens
            .iter()
            .enumerate()
            .map(|(idx, t)| if idx == 0 { t.clone() } else { capitalize(t) })
            .collect::<Vec<_>>()
            .join(""),
        "snake" => tokens.join("_"),
        "kebab" => tokens.join("-"),
        _ => tokens.join(" "),
    }
}

fn run_slugify(input: &str, sep: char, lowercase: bool) -> String {
    let mut out = String::with_capacity(input.len());
    let mut prev_sep = false;
    for ch in input.nfkd() {
        if ('\u{0300}'..='\u{036F}').contains(&ch) {
            continue;
        }
        if ch.is_ascii_alphanumeric() {
            out.push(if lowercase {
                ch.to_ascii_lowercase()
            } else {
                ch
            });
            prev_sep = false;
        } else if !prev_sep {
            out.push(sep);
            prev_sep = true;
        }
    }
    out.trim_matches(|c| c == '-' || c == '_').to_string()
}

fn run_line_sort(
    input: &str,
    desc: bool,
    case_insensitive: bool,
    unique: bool,
    numeric: bool,
) -> String {
    let mut normalized = String::with_capacity(input.len());
    let mut chars = input.chars().peekable();
    while let Some(ch) = chars.next() {
        if ch == '\r' {
            if chars.peek() == Some(&'\n') {
                chars.next();
            }
            normalized.push('\n');
        } else {
            normalized.push(ch);
        }
    }

    let had_trailing_newline = normalized.ends_with('\n');
    let mut lines: Vec<&str> = normalized.split('\n').collect();
    if had_trailing_newline {
        lines.pop();
    }

    let key_of = |line: &str| -> String {
        if case_insensitive {
            line.to_lowercase()
        } else {
            line.to_string()
        }
    };

    if unique {
        let mut seen = HashSet::new();
        lines.retain(|line| seen.insert(key_of(line)));
    }

    let mut keyed: Vec<(&str, String)> = lines.into_iter().map(|l| (l, key_of(l))).collect();
    keyed.sort_by(|(_, ka), (_, kb)| {
        let cmp = if numeric {
            crate::cli::utility_adapters_extra::compare_en_numeric(ka, kb)
        } else {
            ka.encode_utf16().cmp(kb.encode_utf16())
        };
        if desc { cmp.reverse() } else { cmp }
    });

    let joined = keyed
        .into_iter()
        .map(|(l, _)| l)
        .collect::<Vec<_>>()
        .join("\n");
    if had_trailing_newline {
        format!("{joined}\n")
    } else {
        joined
    }
}

fn prefix_for_base(base: u32) -> Option<&'static str> {
    match base {
        2 => Some("0b"),
        8 => Some("0o"),
        16 => Some("0x"),
        _ => None,
    }
}

fn detect_base(body: &str) -> u32 {
    if body.len() >= 2 && body.as_bytes()[0] == b'0' {
        match body.as_bytes()[1].to_ascii_lowercase() {
            b'x' => return 16,
            b'o' => return 8,
            b'b' => return 2,
            _ => {}
        }
    }
    10
}

fn parse_in_base(raw: &str, base: u32) -> Option<BigInt> {
    let mut s = js_trim(raw);
    if s.is_empty() {
        return None;
    }
    let mut negative = false;
    if let Some(rest) = s.strip_prefix('+') {
        s = rest;
    } else if let Some(rest) = s.strip_prefix('-') {
        negative = true;
        s = rest;
    }
    if let Some(prefix) = prefix_for_base(base)
        && s.len() >= 2
        && s.as_bytes()[..2].eq_ignore_ascii_case(prefix.as_bytes())
    {
        s = &s[2..];
    }
    let cleaned: String = s
        .chars()
        .filter(|&c| c != '_')
        .map(|c| c.to_ascii_lowercase())
        .collect();
    if cleaned.is_empty() {
        return None;
    }
    let valid = cleaned.bytes().all(|b| match base {
        2 => matches!(b, b'0' | b'1'),
        8 => matches!(b, b'0'..=b'7'),
        10 => b.is_ascii_digit(),
        16 => b.is_ascii_digit() || matches!(b, b'a'..=b'f'),
        _ => false,
    });
    if !valid {
        return None;
    }
    let magnitude = BigInt::parse_bytes(cleaned.as_bytes(), base)?;
    if negative && magnitude.sign() != Sign::NoSign {
        Some(-magnitude)
    } else {
        Some(magnitude)
    }
}

fn run_number_base(input: &str, from: Option<u32>, to: u32, prefix_output: bool) -> UtilityOutcome {
    let trimmed = js_trim(input);
    if trimmed.is_empty() {
        return UtilityOutcome::Err {
            reason: "invalid-input",
            detail: "empty input".to_string(),
        };
    }
    let source_base = match from {
        Some(b) => b,
        None => {
            let body = trimmed
                .strip_prefix('+')
                .or_else(|| trimmed.strip_prefix('-'))
                .unwrap_or(trimmed);
            detect_base(body)
        }
    };
    let Some(value) = parse_in_base(trimmed, source_base) else {
        return UtilityOutcome::Err {
            reason: "invalid-input",
            detail: format!("not a base-{source_base} integer"),
        };
    };
    let mut out = value.to_str_radix(to);
    if prefix_output && let Some(prefix) = prefix_for_base(to) {
        if let Some(rest) = out.strip_prefix('-') {
            out = format!("-{prefix}{rest}");
        } else {
            out = format!("{prefix}{out}");
        }
    }
    UtilityOutcome::Ok(out)
}

fn encode_html_entities(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for ch in input.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#39;"),
            _ => out.push(ch),
        }
    }
    out
}

fn decode_named_entity(name: &str) -> Option<&'static str> {
    match name {
        "amp" => Some("&"),
        "lt" => Some("<"),
        "gt" => Some(">"),
        "quot" => Some("\""),
        "apos" => Some("'"),
        "nbsp" => Some("\u{00A0}"),
        "copy" => Some("\u{00A9}"),
        "reg" => Some("\u{00AE}"),
        "trade" => Some("\u{2122}"),
        "hellip" => Some("\u{2026}"),
        "mdash" => Some("\u{2014}"),
        "ndash" => Some("\u{2013}"),
        _ => None,
    }
}

fn parse_numeric_entity_at(input: &str, start: usize) -> Option<(u32, usize)> {
    let bytes = input.as_bytes();
    if bytes.get(start) != Some(&b'&') || bytes.get(start + 1) != Some(&b'#') {
        return None;
    }
    let mut pos = start + 2;
    let radix = if matches!(bytes.get(pos), Some(b'x' | b'X')) {
        pos += 1;
        16
    } else {
        10
    };
    let digits_start = pos;
    while let Some(&b) = bytes.get(pos) {
        let valid = if radix == 16 {
            b.is_ascii_hexdigit()
        } else {
            b.is_ascii_digit()
        };
        if valid {
            pos += 1;
        } else {
            break;
        }
    }
    if pos == digits_start || bytes.get(pos) != Some(&b';') {
        return None;
    }
    let digits = &input[digits_start..pos];
    let cp = u32::from_str_radix(digits, radix).ok()?;
    (cp <= 0x10_FFFF).then_some((cp, pos + 1))
}

fn push_code_point_utf16(cp: u32, out: &mut Vec<u16>) {
    if cp <= 0xFFFF {
        out.push(cp as u16);
    } else {
        let v = cp - 0x10000;
        out.push((0xD800 + (v >> 10)) as u16);
        out.push((0xDC00 + (v & 0x3FF)) as u16);
    }
}

fn decode_html_entities_utf16(input: &str) -> Vec<u16> {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(input.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'&' {
            if let Some((cp, next_i)) = parse_numeric_entity_at(input, i) {
                push_code_point_utf16(cp, &mut out);
                i = next_i;
                continue;
            }
            if bytes.get(i + 1).is_some_and(u8::is_ascii_alphabetic) {
                let mut pos = i + 2;
                while bytes.get(pos).is_some_and(u8::is_ascii_alphanumeric) {
                    pos += 1;
                }
                if bytes.get(pos) == Some(&b';')
                    && let Some(decoded) = decode_named_entity(&input[i + 1..pos])
                {
                    out.extend(decoded.encode_utf16());
                    i = pos + 1;
                    continue;
                }
            }
        }
        let ch = input[i..].chars().next().unwrap();
        let mut buf = [0u16; 2];
        out.extend_from_slice(ch.encode_utf16(&mut buf));
        i += ch.len_utf8();
    }
    out
}

fn run_text_stats(input: &str) -> String {
    let lines = if input.is_empty() {
        0
    } else {
        let mut count = 1usize;
        let mut chars = input.chars().peekable();
        while let Some(ch) = chars.next() {
            if ch == '\r' {
                if chars.peek() == Some(&'\n') {
                    chars.next();
                }
                count += 1;
            } else if ch == '\n' {
                count += 1;
            }
        }
        count
    };
    let trimmed = js_trim(input);
    let words = if trimmed.is_empty() {
        0
    } else {
        let mut count = 0usize;
        let mut in_word = false;
        for ch in trimmed.chars() {
            if is_js_whitespace(ch) {
                in_word = false;
            } else if !in_word {
                in_word = true;
                count += 1;
            }
        }
        count
    };
    let characters = input.chars().count();
    let bytes = input.len();
    format!("Lines: {lines}\nWords: {words}\nCharacters: {characters}\nBytes: {bytes}")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn base64_roundtrip_and_bom() {
        assert_eq!(
            base64_encode("Hola Lingua café 🚀".as_bytes()),
            "SG9sYSBMaW5ndWEgY2Fmw6kg8J+agA=="
        );
        let decoded = base64_decode_forgiving("SG9sYSBMaW5ndWEgY2Fmw6kg8J+agA==").unwrap();
        assert_eq!(String::from_utf8(decoded).unwrap(), "Hola Lingua café 🚀");
        assert_eq!(base64_decode_forgiving("naïve"), Err("Invalid character"));
        assert_eq!(
            base64_decode_forgiving("YWJjA"),
            Err("The string to be decoded is not correctly encoded.")
        );
    }

    #[test]
    fn slugify_and_string_case_match_ts() {
        assert_eq!(
            run_slugify("Café & Crème Brûlée 2026!", '-', true),
            "cafe-creme-brulee-2026"
        );
        assert_eq!(run_string_case("helloWorldCLI", "snake"), "hello_world_cli");
        assert_eq!(run_string_case("JSONData", "kebab"), "json-data");
        assert_eq!(
            run_string_case("foo_\u{10428}bar", "camel"),
            "foo\u{10428}bar"
        );
    }

    #[test]
    fn option_order_and_html_surrogates() {
        match parse_native_options("slugify", &[("lowercase", "bogus"), ("unknown", "1")]) {
            Err(OptionError::Malformed(msg)) => assert!(msg.contains("expects a boolean")),
            _ => panic!("expected boolean error before unknown key"),
        }
        let decoded = String::from_utf16_lossy(&decode_html_entities_utf16(
            "&lt;div&gt;a &amp; b&#39;&lt;/div&gt;",
        ));
        assert_eq!(decoded, "<div>a & b'</div>");
        let emoji = String::from_utf16_lossy(&decode_html_entities_utf16("&#xD83D;&#xDE00;"));
        assert_eq!(emoji, "😀");
        assert_eq!(decode_html_entities_utf16("&#55296;"), vec![0xD800]);
    }
}
