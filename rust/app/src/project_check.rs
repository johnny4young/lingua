//! Pure Rust port of `.lingua/http/*.json` and `.lingua/sql/*.sql` validation
//! and secret-literal detection from `src/shared/projectLinguaSync.ts`,
//! `src/shared/httpWorkspacePersistence.ts`, and `src/shared/httpEnvironment.ts`.

use std::sync::LazyLock;

use regex::Regex;

use crate::cli::js_json::{JsVal, minify_js_val, parse_js_json};
use crate::cli::sql_redact::redact_sql_secrets_on_any_engine;
use crate::cli::utility_engine::{is_js_whitespace, js_trim};

const MAX_REQUEST_BODY_BYTES: usize = 1_048_576;
const MAX_SQL_QUERY_BYTES: usize = 256 * 1024;
const MAX_JSON_PIECES: usize = 50;
const JSON_PARSE_BUDGET: i64 = 2_000_000;
const FAILED_PARSE_FEE: i64 = 1_000;

static RE_SENSITIVE_HEADER: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i-u)(authorization|cookie|token|secret|api[-_]?key|password|passwd|credential|csrf|xsrf|session)")
        .expect("static regex")
});

static RE_LOOKS_SECRET_CAMEL: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?-u)([a-z0-9])([A-Z])").expect("static regex"));

static RE_LOOKS_SECRET_SUFFIX: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(^|[^A-Z0-9])(TOKEN|KEY|APIKEY|SECRET|PASSWORD|JWT|BEARER|AUTH|COOKIE|SESSION|SESSION_ID|SID|CSRF|XSRF)$")
        .expect("static regex")
});

static RE_LOOKS_SECRET_VALUE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?-u)^eyJ[\w-]+\.[\w-]+\.[\w-]*$").expect("static regex"));

static RE_BEARER_OR_JWT: LazyLock<regress::Regex> = LazyLock::new(|| {
    regress::Regex::new(
        r"\b(Bearer\s+[A-Za-z0-9._~+/=-]{8,}|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,})\b",
    )
    .expect("static JS regex")
});

fn has_bearer_or_jwt(text: &str) -> bool {
    RE_BEARER_OR_JWT.find(text).is_some()
}

fn strip_bearer_or_jwt(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut last = 0usize;
    for m in RE_BEARER_OR_JWT.find_iter(text) {
        out.push_str(&text[last..m.start()]);
        last = m.end();
    }
    out.push_str(&text[last..]);
    out
}

static RE_URL_USERINFO: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)^[a-z][a-z0-9+.-]*://[^/?#@]+@").expect("static regex"));

static RE_PURE_PLACEHOLDER: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^\s*\{\{\s*[A-Za-z_][A-Za-z0-9_.-]*\s*\}\}\s*$").expect("static regex")
});

static RE_SCHEME_PLACEHOLDER: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^[A-Za-z][A-Za-z0-9._-]*\s+\{\{\s*[A-Za-z_][A-Za-z0-9_.-]*\s*\}\}$")
        .expect("static regex")
});

static RE_PLACEHOLDER_TOKEN: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\{\{[^{}]*\}\}").expect("static regex"));

static RE_PLACEHOLDER_ONLY_LITERAL: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)^[\s\u{FEFF}]*(?:(?:Bearer|Basic|Token|Digest)[\s\u{FEFF}])?[^\p{L}\p{N}]*$")
        .expect("static regex")
});

static RE_JSON_START: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#"^\s*(?:\{(?:[^{]|$)|\[\s*[\[{"])"#).expect("static regex"));

static RE_JSON_TEMPLATE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#"^[^=]*"\s*:"#).expect("static regex"));

static RE_JSON_KEY_TOKEN: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#""[^"\\]*(?:\\.[^"\\]*)*"(?:\s*:)?"#).expect("static regex"));

// ---------------------------------------------------------------------------
// `httpEnvironment.ts` & `projectLinguaSync.ts` secret classifiers
// ---------------------------------------------------------------------------

pub fn looks_secret(key: &str) -> bool {
    if key.is_empty() {
        return false;
    }
    let normalised = RE_LOOKS_SECRET_CAMEL
        .replace_all(key, "${1}_${2}")
        .to_uppercase();
    RE_LOOKS_SECRET_SUFFIX.is_match(&normalised) || normalised.contains("PASSWORD")
}

pub fn looks_secret_value(value: &str) -> bool {
    RE_LOOKS_SECRET_VALUE.is_match(value)
}

pub fn is_sensitive_http_header_name(name: &str) -> bool {
    RE_SENSITIVE_HEADER.is_match(js_trim(name))
}

pub fn is_sensitive_query_param_name(name: &str) -> bool {
    let key = js_trim(name);
    sensitivequeryparam_rs::port::is_sensitive_query_param_key(key.to_string()).unwrap_or(false)
        || looks_secret(key)
}

fn is_secret_field_name(name: &str) -> bool {
    is_sensitive_query_param_name(name) || RE_SENSITIVE_HEADER.is_match(name)
}

fn is_literal_secret_text(value: &str) -> bool {
    let trimmed = js_trim(value);
    !trimmed.is_empty() && !RE_PURE_PLACEHOLDER.is_match(trimmed)
}

fn is_non_placeholder_auth_value(value: &str) -> bool {
    let trimmed = js_trim(value);
    !trimmed.is_empty()
        && !RE_PURE_PLACEHOLDER.is_match(trimmed)
        && !RE_SCHEME_PLACEHOLDER.is_match(trimmed)
}

fn is_placeholder_only(value: &str) -> bool {
    let literal = RE_PLACEHOLDER_TOKEN.replace_all(value, "");
    literal.as_ref() != value && RE_PLACEHOLDER_ONLY_LITERAL.is_match(&literal)
}

fn safe_decode_query_key(raw: &str) -> String {
    let with_spaces = raw.replace('+', " ");
    urlcomponent_rs::port::decode_url_component_safe(with_spaces)
        .ok()
        .flatten()
        .unwrap_or_else(|| raw.to_string())
}

fn decode_form_text(raw: &str, plus_is_space: bool) -> String {
    if !raw.contains('%') && !raw.contains('+') {
        return raw.to_string();
    }
    let prepared = if plus_is_space {
        raw.to_string()
    } else {
        raw.replace('+', "%2B")
    };
    let query = format!("v={prepared}");
    url::form_urlencoded::parse(query.as_bytes())
        .next()
        .map(|(_, v)| v.into_owned())
        .unwrap_or_default()
}

fn hides_token(raw: &str) -> bool {
    has_bearer_or_jwt(raw)
        || has_bearer_or_jwt(&decode_form_text(raw, true))
        || has_bearer_or_jwt(&decode_form_text(raw, false))
}

fn mask_form_piece(piece: &str) -> String {
    let Some(eq) = piece.find('=') else {
        let masked = strip_bearer_or_jwt(piece);
        if !hides_token(piece) {
            return piece.to_string();
        }
        return if piece.contains('%') || hides_token(&masked) {
            String::new()
        } else {
            masked
        };
    };
    let key = &piece[..eq];
    let value = &piece[eq + 1..];
    let text = decode_form_text(value, true);
    let secret = (is_secret_field_name(&decode_form_text(key, true)) || looks_secret_value(&text))
        && !js_trim(&text).is_empty()
        && !is_placeholder_only(&text);
    if !hides_token(key) && (secret || hides_token(value)) {
        return format!("{key}=");
    }
    if hides_token(piece) {
        String::new()
    } else {
        piece.to_string()
    }
}

fn count_json_members(json: &str) -> usize {
    RE_JSON_KEY_TOKEN
        .find_iter(json)
        .filter(|m| m.as_str().ends_with(':'))
        .count()
}

fn js_val_to_string(units: &[u16]) -> String {
    String::from_utf16_lossy(units)
}

fn redact_js_val(val: &mut JsVal, depth: usize, keep_placeholders: bool) {
    if depth > 32 {
        return;
    }
    match val {
        JsVal::Str(units) => {
            let s = js_val_to_string(units);
            *units = if looks_secret_value(&s) {
                Vec::new()
            } else {
                strip_bearer_or_jwt(&s).encode_utf16().collect()
            };
        }
        JsVal::Arr(items) => {
            for item in items {
                redact_js_val(item, depth + 1, keep_placeholders);
            }
        }
        JsVal::Obj(entries) => {
            for (key, value) in entries {
                if let JsVal::Str(units) = value
                    && is_secret_field_name(&js_val_to_string(key))
                    && !(keep_placeholders && is_placeholder_only(&js_val_to_string(units)))
                {
                    units.clear();
                    continue;
                }
                redact_js_val(value, depth + 1, keep_placeholders);
            }
        }
        _ => {}
    }
}

fn is_json_template(piece: &str) -> bool {
    piece.contains("{{") && RE_JSON_TEMPLATE.is_match(piece)
}

fn mask_body_pieces(content: &str, json_only: bool) -> String {
    let pieces: Vec<&str> = content.split('&').collect();
    let closes_json: Vec<bool> = pieces
        .iter()
        .map(|p| {
            matches!(
                p.trim_end_matches(is_js_whitespace).as_bytes().last(),
                Some(b'}' | b']')
            )
        })
        .collect();
    let mut out: Vec<String> = Vec::with_capacity(pieces.len());
    let mut budget = JSON_PARSE_BUDGET;
    let mut i = 0usize;
    while i < pieces.len() {
        let piece = pieces[i];
        if !RE_JSON_START.is_match(piece) {
            out.push(if json_only {
                strip_bearer_or_jwt(piece)
            } else {
                mask_form_piece(piece)
            });
            i += 1;
            continue;
        }
        let mut masked: Option<String> = None;
        let last = pieces.len().min(i + MAX_JSON_PIECES);
        let mut end = i + 1;
        while end <= last && masked.is_none() && budget > 0 {
            if !closes_json[end - 1] {
                end += 1;
                continue;
            }
            let raw = pieces[i..end].join("&");
            match parse_js_json(&raw) {
                Ok(mut parsed) => {
                    let text = minify_js_val(&parsed);
                    redact_js_val(&mut parsed, 0, true);
                    let safe = minify_js_val(&parsed);
                    let intact =
                        safe == text && count_json_members(&raw) == count_json_members(&text);
                    masked = Some(if intact { raw } else { safe });
                    i = end - 1;
                }
                Err(_) => {
                    budget -= raw.len() as i64 + FAILED_PARSE_FEE;
                }
            }
            end += 1;
        }
        let tokens_only = json_only || is_json_template(piece);
        out.push(masked.unwrap_or_else(|| {
            if tokens_only {
                strip_bearer_or_jwt(piece)
            } else {
                mask_form_piece(piece)
            }
        }));
        i += 1;
    }
    out.join("&")
}

fn json_contains_literal_secret(root: &JsVal) -> bool {
    let mut pending: Vec<(&JsVal, Option<&[u16]>)> = vec![(root, None)];
    while let Some((value, parent_key)) = pending.pop() {
        match value {
            JsVal::Str(units) => {
                let s = js_val_to_string(units);
                if is_literal_secret_text(&s)
                    && (parent_key.is_some_and(|key| is_secret_field_name(&js_val_to_string(key)))
                        || looks_secret_value(&s)
                        || has_bearer_or_jwt(&s))
                {
                    return true;
                }
            }
            JsVal::Arr(items) => pending.extend(items.iter().map(|item| (item, None))),
            JsVal::Obj(entries) => {
                pending.extend(
                    entries
                        .iter()
                        .map(|(key, value)| (value, Some(key.as_slice()))),
                );
            }
            _ => {}
        }
    }
    false
}

// ---------------------------------------------------------------------------
// `JsVal` lookup helpers (last-key-wins already normalized by `js_json.rs`)
// ---------------------------------------------------------------------------

fn obj_get<'a>(entries: &'a [(Vec<u16>, JsVal)], key: &str) -> Option<&'a JsVal> {
    let target: Vec<u16> = key.encode_utf16().collect();
    entries.iter().find(|(k, _)| k == &target).map(|(_, v)| v)
}

fn as_str(val: &JsVal) -> Option<String> {
    match val {
        JsVal::Str(u) => Some(js_val_to_string(u)),
        _ => None,
    }
}

fn as_bool(val: &JsVal) -> Option<bool> {
    match val {
        JsVal::Bool(b) => Some(*b),
        _ => None,
    }
}

fn as_num(val: &JsVal) -> Option<f64> {
    match val {
        JsVal::Num(n) => Some(*n),
        _ => None,
    }
}

fn as_obj(val: &JsVal) -> Option<&[(Vec<u16>, JsVal)]> {
    match val {
        JsVal::Obj(e) => Some(e.as_slice()),
        _ => None,
    }
}

fn as_arr(val: &JsVal) -> Option<&[JsVal]> {
    match val {
        JsVal::Arr(items) => Some(items.as_slice()),
        _ => None,
    }
}

// ---------------------------------------------------------------------------
// `httpWorkspacePersistence.ts` block validators
// ---------------------------------------------------------------------------

fn is_allowed_method(upper: &str) -> bool {
    matches!(
        upper,
        "GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "HEAD" | "OPTIONS"
    )
}

fn is_valid_transport(val: &JsVal) -> bool {
    matches!(as_str(val).as_deref(), Some("http" | "sse" | "websocket"))
}

fn is_valid_timeout_ms(val: &JsVal) -> bool {
    as_num(val).is_some_and(|n| n.is_finite() && n > 0.0)
}

fn is_valid_header_entry(val: &JsVal) -> bool {
    let Some(obj) = as_obj(val) else { return false };
    obj_get(obj, "name").and_then(as_str).is_some()
        && obj_get(obj, "value").and_then(as_str).is_some()
        && obj_get(obj, "enabled").and_then(as_bool).is_some()
}

fn is_valid_query_params(val: &JsVal) -> bool {
    let Some(items) = as_arr(val) else {
        return false;
    };
    items.iter().all(|entry| {
        let Some(obj) = as_obj(entry) else {
            return false;
        };
        obj_get(obj, "key").and_then(as_str).is_some()
            && obj_get(obj, "value").and_then(as_str).is_some()
            && obj_get(obj, "enabled").and_then(as_bool).is_some()
    })
}

fn is_valid_body(val: &JsVal) -> bool {
    let Some(obj) = as_obj(val) else { return false };
    let Some(kind) = obj_get(obj, "kind").and_then(as_str) else {
        return false;
    };
    match kind.as_str() {
        "none" => true,
        "json" | "text" | "form" => {
            let Some(content) = obj_get(obj, "content").and_then(as_str) else {
                return false;
            };
            content.len() <= MAX_REQUEST_BODY_BYTES
        }
        _ => false,
    }
}

fn is_valid_auth(val: &JsVal) -> bool {
    let Some(obj) = as_obj(val) else { return false };
    matches!(
        obj_get(obj, "kind").and_then(as_str).as_deref(),
        Some("none" | "bearer" | "basic" | "apiKey")
    )
}

fn is_valid_assertions(val: &JsVal) -> bool {
    let Some(items) = as_arr(val) else {
        return false;
    };
    items.iter().all(|entry| {
        let Some(obj) = as_obj(entry) else {
            return false;
        };
        let id_ok = obj_get(obj, "id")
            .and_then(as_str)
            .is_some_and(|s| !s.is_empty());
        let src_ok = matches!(
            obj_get(obj, "source").and_then(as_str).as_deref(),
            Some("status" | "header" | "body-json" | "response-time")
        );
        let path_ok = obj_get(obj, "path").and_then(as_str).is_some();
        let cmp_ok = matches!(
            obj_get(obj, "comparator").and_then(as_str).as_deref(),
            Some(
                "equals"
                    | "not-equals"
                    | "contains"
                    | "exists"
                    | "not-exists"
                    | "less-than"
                    | "greater-than"
            )
        );
        let exp_ok = obj_get(obj, "expected").and_then(as_str).is_some();
        let en_ok = obj_get(obj, "enabled").and_then(as_bool).is_some();
        id_ok && src_ok && path_ok && cmp_ok && exp_ok && en_ok
    })
}

fn is_valid_captures(val: &JsVal) -> bool {
    let Some(items) = as_arr(val) else {
        return false;
    };
    items.iter().all(|entry| {
        let Some(obj) = as_obj(entry) else {
            return false;
        };
        let id_ok = obj_get(obj, "id")
            .and_then(as_str)
            .is_some_and(|s| !s.is_empty());
        let src_ok = matches!(
            obj_get(obj, "source").and_then(as_str).as_deref(),
            Some("body-json" | "header" | "status")
        );
        let path_ok = obj_get(obj, "path").and_then(as_str).is_some();
        let tv_ok = obj_get(obj, "targetVariable").and_then(as_str).is_some();
        let en_ok = obj_get(obj, "enabled").and_then(as_bool).is_some();
        id_ok && src_ok && path_ok && tv_ok && en_ok
    })
}

fn variables_invalid_shape(val: &JsVal) -> bool {
    let Some(items) = as_arr(val) else {
        return true;
    };
    items.iter().any(|entry| {
        let Some(obj) = as_obj(entry) else {
            return true;
        };
        let key_bad = obj_get(obj, "key")
            .and_then(as_str)
            .is_none_or(|k| js_trim(&k).is_empty());
        let val_bad = obj_get(obj, "value").and_then(as_str).is_none();
        let sec_bad = obj_get(obj, "secret").and_then(as_bool).is_none();
        key_bad || val_bad || sec_bad
    })
}

// ---------------------------------------------------------------------------
// Public diagnostic & warning APIs
// ---------------------------------------------------------------------------

pub struct HttpDiagnostic {
    pub valid_request: bool,
    pub dropped: Vec<&'static str>,
    pub error: Option<&'static str>,
}

/// Port of `parseProjectHttpRequestWithDiagnostics` (`src/shared/projectLinguaSync.ts:390`).
pub fn parse_project_http_request_with_diagnostics(raw_json: &str) -> HttpDiagnostic {
    let Ok(parsed) = parse_js_json(raw_json) else {
        return HttpDiagnostic {
            valid_request: false,
            dropped: Vec::new(),
            error: Some("Invalid JSON syntax"),
        };
    };
    let Some(obj) = as_obj(&parsed) else {
        return HttpDiagnostic {
            valid_request: false,
            dropped: Vec::new(),
            error: Some("Expected a JSON object"),
        };
    };
    let kind_ok = obj_get(obj, "kind").and_then(as_str).as_deref() == Some("lingua-http-request");
    let ver_ok = obj_get(obj, "schemaVersion").and_then(as_num) == Some(1.0);
    if !kind_ok || !ver_ok {
        return HttpDiagnostic {
            valid_request: false,
            dropped: Vec::new(),
            error: Some("Expected kind \"lingua-http-request\" with schemaVersion 1"),
        };
    }
    let method_ok = obj_get(obj, "method")
        .and_then(as_str)
        .is_some_and(|m| is_allowed_method(&m.to_ascii_uppercase()));
    if !method_ok {
        return HttpDiagnostic {
            valid_request: false,
            dropped: Vec::new(),
            error: Some("Invalid or missing HTTP method"),
        };
    }
    if obj_get(obj, "url").and_then(as_str).is_none() {
        return HttpDiagnostic {
            valid_request: false,
            dropped: Vec::new(),
            error: Some("Invalid or missing URL string"),
        };
    }

    let headers_val = obj_get(obj, "headers");
    let headers_invalid_shape = headers_val.is_some_and(|v| as_arr(v).is_none());
    let headers_arr = headers_val.and_then(as_arr).unwrap_or(&[]);
    let all_headers_valid = headers_arr.iter().all(is_valid_header_entry);

    let variables_val = obj_get(obj, "variables");
    let variables_bad = variables_val.is_some_and(variables_invalid_shape);

    let mut dropped: Vec<&'static str> = Vec::new();
    if headers_invalid_shape || !all_headers_valid {
        dropped.push("headers");
    }
    if variables_bad {
        dropped.push("variables");
    }

    // Check optional blocks in exact `OPTIONAL_HTTP_BLOCKS` order:
    // transport, timeoutMs, queryParams, body, auth, assertions, captures, variables
    if let Some(v) = obj_get(obj, "transport")
        && !is_valid_transport(v)
    {
        dropped.push("transport");
    }
    if let Some(v) = obj_get(obj, "timeoutMs")
        && !is_valid_timeout_ms(v)
    {
        dropped.push("timeoutMs");
    }
    if let Some(v) = obj_get(obj, "queryParams")
        && !is_valid_query_params(v)
    {
        dropped.push("queryParams");
    }
    if let Some(v) = obj_get(obj, "body")
        && !is_valid_body(v)
    {
        dropped.push("body");
    }
    if let Some(v) = obj_get(obj, "auth")
        && !is_valid_auth(v)
    {
        dropped.push("auth");
    }
    if let Some(v) = obj_get(obj, "assertions")
        && !is_valid_assertions(v)
    {
        dropped.push("assertions");
    }
    if let Some(v) = obj_get(obj, "captures")
        && !is_valid_captures(v)
    {
        dropped.push("captures");
    }

    HttpDiagnostic {
        valid_request: true,
        dropped,
        error: None,
    }
}

/// Port of `detectProjectHttpSecretLiterals` (`src/shared/projectLinguaSync.ts:824`).
pub fn detect_project_http_secret_literals(raw_json: &str) -> Vec<String> {
    let Ok(parsed) = parse_js_json(raw_json) else {
        return Vec::new();
    };
    let Some(obj) = as_obj(&parsed) else {
        return Vec::new();
    };
    let mut warnings = Vec::new();

    if let Some(url) = obj_get(obj, "url").and_then(as_str) {
        if RE_URL_USERINFO.is_match(&url) {
            warnings.push("url contains embedded credentials".to_string());
        }
        if let Some(q_idx) = url.find('?') {
            let after_q = &url[q_idx + 1..];
            let query = match after_q.find('#') {
                Some(h) => &after_q[..h],
                None => after_q,
            };
            for part in query.split('&') {
                let Some(eq) = part.find('=') else { continue };
                let key = safe_decode_query_key(&part[..eq]);
                let val = safe_decode_query_key(&part[eq + 1..]);
                if is_literal_secret_text(&val)
                    && (is_sensitive_query_param_name(&key) || looks_secret_value(&val))
                {
                    warnings.push(format!(
                        "url query param \"{key}\" contains a literal secret"
                    ));
                }
            }
        }
    }

    if let Some(headers) = obj_get(obj, "headers").and_then(as_arr) {
        for entry in headers {
            let Some(rec) = as_obj(entry) else { continue };
            let Some(name) = obj_get(rec, "name").and_then(as_str) else {
                continue;
            };
            let Some(val) = obj_get(rec, "value").and_then(as_str) else {
                continue;
            };
            if is_non_placeholder_auth_value(&val)
                && (is_sensitive_http_header_name(&name) || looks_secret_value(&val))
            {
                warnings.push(format!("header \"{name}\" contains a literal secret"));
            }
        }
    }

    if let Some(params) = obj_get(obj, "queryParams").and_then(as_arr) {
        for entry in params {
            let Some(rec) = as_obj(entry) else { continue };
            let Some(key) = obj_get(rec, "key").and_then(as_str) else {
                continue;
            };
            let Some(val) = obj_get(rec, "value").and_then(as_str) else {
                continue;
            };
            if is_literal_secret_text(&val)
                && (is_sensitive_query_param_name(&key) || looks_secret_value(&val))
            {
                warnings.push(format!("queryParam \"{key}\" contains a literal secret"));
            }
        }
    }

    if let Some(auth) = obj_get(obj, "auth").and_then(as_obj)
        && let Some(kind) = obj_get(auth, "kind").and_then(as_str)
    {
        if kind == "bearer"
            && let Some(tok) = obj_get(auth, "token").and_then(as_str)
            && is_literal_secret_text(&tok)
        {
            warnings.push("auth.token contains a literal secret".to_string());
        } else if kind == "basic"
            && let Some(pw) = obj_get(auth, "password").and_then(as_str)
            && is_literal_secret_text(&pw)
        {
            warnings.push("auth.password contains a literal secret".to_string());
        } else if (kind == "api-key" || kind == "apiKey")
            && let Some(akv) = obj_get(auth, "apiKeyValue").and_then(as_str)
            && is_literal_secret_text(&akv)
        {
            warnings.push("auth.apiKeyValue contains a literal secret".to_string());
        }
    }

    if let Some(vars) = obj_get(obj, "variables").and_then(as_arr) {
        for entry in vars {
            let Some(rec) = as_obj(entry) else { continue };
            let Some(key) = obj_get(rec, "key").and_then(as_str) else {
                continue;
            };
            let Some(val) = obj_get(rec, "value").and_then(as_str) else {
                continue;
            };
            let secret = obj_get(rec, "secret").and_then(as_bool) == Some(true);
            if is_literal_secret_text(&val)
                && (secret || looks_secret(&key) || looks_secret_value(&val))
            {
                warnings.push(format!("variable \"{key}\" contains a literal secret"));
            }
        }
    }

    if let Some(body) = obj_get(obj, "body").and_then(as_obj)
        && body_contains_literal_secret(body)
    {
        warnings.push("body contains a literal secret or token".to_string());
    }

    warnings
}

fn body_contains_literal_secret(body: &[(Vec<u16>, JsVal)]) -> bool {
    let Some(kind) = obj_get(body, "kind").and_then(as_str) else {
        return false;
    };
    if kind.is_empty() || kind == "none" {
        return false;
    }
    let Some(content_raw) = obj_get(body, "content").and_then(as_str) else {
        return false;
    };
    let content = js_trim(&content_raw);
    if content.is_empty() {
        return false;
    }
    if kind == "json" {
        return match parse_js_json(content) {
            Ok(parsed) => json_contains_literal_secret(&parsed),
            Err(_) => mask_body_pieces(content, true) != content,
        };
    }
    if kind == "form" {
        return mask_body_pieces(content, false) != content;
    }
    has_bearer_or_jwt(content)
}

pub fn is_valid_project_sql(raw: &str) -> bool {
    let normalized = raw.replace("\r\n", "\n").replace('\r', "\n");
    let lines: Vec<&str> = normalized.split('\n').collect();
    let mut idx = 0usize;
    if lines
        .first()
        .is_some_and(|l| l.trim_matches(is_js_whitespace) == "-- lingua-sql-v1")
    {
        idx = 1;
        while idx < lines.len() {
            let line = lines[idx];
            if line.starts_with("-- name:") || line.starts_with("-- folder:") {
                idx += 1;
                continue;
            }
            break;
        }
    }
    let sql = lines[idx..].join("\n");
    let trimmed = sql.trim_matches(is_js_whitespace);
    !trimmed.is_empty() && trimmed.len() <= MAX_SQL_QUERY_BYTES
}

pub fn detect_project_sql_secret_literals(sql: &str) -> Vec<&'static str> {
    if redact_sql_secrets_on_any_engine(sql) != sql {
        vec!["SQL query contains an inline credential or secret literal"]
    } else {
        Vec::new()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn deeply_nested_bodies_are_scanned_without_recursion() {
        let nested = |leaf: &str| {
            format!(
                "{}{leaf}{}",
                r#"{"a":["#.repeat(50_000),
                "]}".repeat(50_000)
            )
        };
        let warnings = |kind: &str, leaf: &str| {
            detect_project_http_secret_literals(
                &serde_json::json!({
                    "kind": "lingua-http-request", "schemaVersion": 1, "name": "Deep",
                    "method": "POST", "url": "https://a.test",
                    "body": { "kind": kind, "content": nested(leaf) },
                })
                .to_string(),
            )
        };
        assert!(warnings("json", "1").is_empty());
        assert!(warnings("form", "1").is_empty());
        assert_eq!(warnings("json", r#"{"password":"hunter2"}"#).len(), 1);
    }

    #[test]
    fn http_diagnostics_and_secret_warnings() {
        let valid = r#"{"kind":"lingua-http-request","schemaVersion":1,"name":"Health","method":"GET","url":"{{baseUrl}}/health","headers":[{"name":"Authorization","value":"Bearer sk-live-1234567890abcdef","enabled":true}]}"#;
        let diag = parse_project_http_request_with_diagnostics(valid);
        assert!(diag.valid_request && diag.dropped.is_empty() && diag.error.is_none());
        let warnings = detect_project_http_secret_literals(valid);
        assert_eq!(
            warnings,
            vec!["header \"Authorization\" contains a literal secret"]
        );

        let degraded = r#"{"kind":"lingua-http-request","schemaVersion":1,"name":"Degraded","method":"GET","url":"https://api.example.com/v1","assertions":[{"source":"not-a-source","comparator":"equals","expected":"200","enabled":true}]}"#;
        let diag2 = parse_project_http_request_with_diagnostics(degraded);
        assert!(diag2.valid_request && diag2.dropped == vec!["assertions"]);

        let bad_timeout = r#"{"kind":"lingua-http-request","schemaVersion":1,"method":"GET","url":"https://a.test","timeoutMs":1e400}"#;
        let diag3 = parse_project_http_request_with_diagnostics(bad_timeout);
        assert!(diag3.valid_request && diag3.dropped == vec!["timeoutMs"]);
    }
}
