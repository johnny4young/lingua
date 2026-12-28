//! Pure Rust port of `lingua http run`:
//! - `src/cli/commands/httpRun.ts`
//! - `src/node/httpProxy.ts` + `src/node/httpProxyTiming.ts` + `src/node/networkTargetPolicy.ts`
//! - `src/shared/httpEnvironment.ts`
//! - `src/shared/httpWorkspaceHeaders.ts`
//! - `src/shared/httpWorkspaceCaptures.ts`
//! - `src/shared/httpWorkspaceAssertions.ts`

use std::cell::Cell;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::io::{BufRead, BufReader, ErrorKind, Read, Write};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr, ToSocketAddrs};
use std::path::Path;
use std::process::ExitCode;
use std::rc::Rc;
use std::sync::{Arc, LazyLock, Mutex, mpsc};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use brotli_decompressor::Decompressor as BrotliDecompressor;
use flate2::bufread::{DeflateDecoder, GzDecoder, ZlibDecoder};
use num_bigint::BigUint;
use regex::Regex;
use serde_json::{Map, Number, Value, json};
use ureq::Agent;
use ureq::config::Config;
use ureq::http::{HeaderName, HeaderValue, Method, Request, Uri};
use ureq::unversioned::resolver::{ResolvedSocketAddrs, Resolver};
use ureq::unversioned::transport::{
    Buffers, ConnectionDetails, Connector, NextTimeout, RustlsConnector, TcpConnector, Transport,
};
use url::{Host, Url};

use crate::cli::cli_io::{
    OutputOpts, emit_failure, neutralize_control_characters, render_cli_notice, render_cli_success,
    write_stdout_raw,
};
use crate::cli::js_json::{JsVal, parse_js_json};
use crate::cli::project_check::{
    is_sensitive_http_header_name, is_sensitive_query_param_name, looks_secret, looks_secret_value,
    parse_project_http_request_with_diagnostics,
};
use crate::cli::utility_engine::js_trim;

pub const DEFAULT_HTTP_RUN_MAX_BODY_BYTES: usize = 64 * 1024;
const MAX_REQUEST_BODY_BYTES: usize = 1_048_576;
const MAX_RESPONSE_BODY_BYTES: usize = 4 * 1_048_576;
const MAX_COMPRESSED_WIRE_BYTES: usize = 16 * 1_048_576;
const MASKED_CAPTURE: &str = "[REDACTED]";
/// Shorter captures are flags and counts; replacing them inside other captures would garble ids.
const MIN_CAPTURED_SECRET_CHARS: usize = 8;
/// Same limit as Fetch in Node. Each coding also nests one more reader.
const MAX_CONTENT_ENCODINGS: usize = 5;
const MAX_STREAM_MESSAGES: usize = 1_000;
const DEFAULT_REQUEST_TIMEOUT_MS: u64 = 30_000;
const MAX_REQUEST_TIMEOUT_MS: u64 = 300_000;
const MAX_REDIRECTS: usize = 10;
const DEFAULT_API_KEY_HEADER: &str = "X-API-Key";
const REDACTED_SENTINEL: &str = "<redacted>";

static RE_VARIABLE_TOKEN: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\{\{\s*([A-Za-z0-9_.-]+)\s*\}\}").expect("static regex"));

static RE_TEMPLATE_TOKEN: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\{\{[A-Za-z_][A-Za-z0-9_.-]*\}\}").expect("static regex"));

static RE_URL_USERINFO_CAPTURE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)^([a-z][a-z0-9+.-]*://)([^/?#@]+)@").expect("static regex"));

static RE_BEARER_HEADER: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)^Bearer\s+(.+)$").expect("static regex"));

static RE_BRACKET_INDEX: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\[(\d+)\]").expect("static regex"));

// ---------------------------------------------------------------------------
// Data model
// ---------------------------------------------------------------------------

pub struct HttpRunArgs {
    pub files: Vec<String>,
    pub env_file: Option<String>,
    pub var_from_env: Vec<String>,
    pub timeout_ms: Option<u64>,
    pub max_body_bytes: Option<usize>,
    pub allow_private_hosts: bool,
    pub opts: OutputOpts,
}

#[derive(Clone, Debug)]
struct HttpRequestHeader {
    name: String,
    value: String,
    enabled: bool,
}

#[derive(Clone, Debug)]
struct HttpQueryParam {
    key: String,
    value: String,
    enabled: bool,
}

#[derive(Clone, Debug)]
struct HttpRequestBody {
    kind: String,
    content: Option<String>,
}

#[derive(Clone, Debug)]
struct HttpRequestAuth {
    kind: String,
    token: Option<String>,
    username: Option<String>,
    password: Option<String>,
    api_key_header: Option<String>,
    api_key_value: Option<String>,
}

#[derive(Clone, Debug)]
struct HttpCaptureRule {
    id: String,
    source: String,
    path: String,
    target_variable: String,
    enabled: bool,
}

#[derive(Clone, Debug)]
struct HttpAssertion {
    id: String,
    source: String,
    path: String,
    comparator: String,
    expected: String,
    enabled: bool,
}

#[derive(Clone, Debug)]
struct HttpEnvVariable {
    id: String,
    key: String,
    value: String,
    secret: bool,
}

#[derive(Clone, Debug)]
struct HttpEnvironment {
    name: String,
    variables: Vec<HttpEnvVariable>,
}

#[derive(Clone, Debug)]
struct HttpRequest {
    id: String,
    name: String,
    transport: Option<String>,
    method: String,
    url: String,
    headers: Vec<HttpRequestHeader>,
    query_params: Option<Vec<HttpQueryParam>>,
    auth: Option<HttpRequestAuth>,
    body: Option<HttpRequestBody>,
    captures: Option<Vec<HttpCaptureRule>>,
    assertions: Option<Vec<HttpAssertion>>,
    timeout_ms: Option<f64>,
    variables: Option<Vec<HttpEnvVariable>>,
    created_at: String,
    updated_at: String,
}

#[derive(Clone, Debug)]
struct HttpResponseHeader {
    name: String,
    value: String,
    redacted: bool,
}

#[derive(Clone, Debug)]
struct HttpResponseTiming {
    dns_ms: u64,
    connect_ms: u64,
    tls_ms: u64,
    waiting_ms: u64,
    download_ms: u64,
    redirects: u32,
    redirect_ms: u64,
}

#[derive(Clone, Debug)]
struct HttpResponse {
    kind: &'static str,
    status: u16,
    status_text: String,
    url: String,
    final_url: String,
    headers: Vec<HttpResponseHeader>,
    body: String,
    size_bytes: usize,
    duration_ms: u64,
    too_large: bool,
    error_message: Option<String>,
    timing: Option<HttpResponseTiming>,
}

struct HttpAssertionResult {
    id: String,
    pass: bool,
    actual: Option<String>,
}

struct HttpCaptureWrite {
    target_variable: String,
    value: String,
    rule_source: String,
    rule_path: String,
}

struct HttpRunCaptureOutput {
    target_variable: String,
    value: String,
    masked: bool,
}

struct HttpRunFileResult {
    path: String,
    ok: bool,
    exit_code: u8,
    reason: Option<String>,
    detail: Option<String>,
    request: Option<HttpRequest>,
    response: Option<EmittedResponse>,
    assertions: Option<Vec<HttpAssertionResult>>,
    captures: Option<Vec<HttpRunCaptureOutput>>,
}

struct EmittedResponse {
    status: u16,
    status_text: String,
    headers: Vec<HttpResponseHeader>,
    body: String,
    body_truncated: bool,
    body_bytes: usize,
    duration_ms: u64,
    timing: Option<HttpResponseTiming>,
}

// ---------------------------------------------------------------------------
// UUIDv4 + ISO timestamp + JS/JSON helpers
// ---------------------------------------------------------------------------

fn generate_uuid_v4() -> String {
    let mut b = [0u8; 16];
    let _ = getrandom::getrandom(&mut b);
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    format!(
        "{:02x}{:02x}{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}{:02x}{:02x}{:02x}{:02x}",
        b[0],
        b[1],
        b[2],
        b[3],
        b[4],
        b[5],
        b[6],
        b[7],
        b[8],
        b[9],
        b[10],
        b[11],
        b[12],
        b[13],
        b[14],
        b[15]
    )
}

fn now_iso_utc() -> String {
    let dur = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default();
    let total_secs = dur.as_secs() as i64;
    let millis = dur.subsec_millis();
    let days = total_secs.div_euclid(86_400);
    let secs_of_day = total_secs.rem_euclid(86_400);
    let hour = secs_of_day / 3_600;
    let minute = (secs_of_day % 3_600) / 60;
    let second = secs_of_day % 60;
    let (year, month, day) = civil_from_days(days);
    format!("{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}.{millis:03}Z")
}

/// Howard Hinnant's civil-from-days algorithm (UTC Gregorian).
fn civil_from_days(z: i64) -> (i64, u32, u32) {
    let z = z + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = y + i64::from(m <= 2);
    (year, m as u32, d as u32)
}

fn js_val_to_string(units: &[u16]) -> String {
    String::from_utf16_lossy(units)
}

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

fn js_number_to_string(n: f64) -> String {
    runcapsule_rs::js::number_to_string(n)
}

fn json_number_from_f64(n: f64) -> Value {
    if n.is_finite() && n.fract() == 0.0 && n >= 0.0 && n <= u64::MAX as f64 {
        return Value::Number(Number::from(n as u64));
    }
    if n.is_finite() && n.fract() == 0.0 && n >= i64::MIN as f64 && n <= i64::MAX as f64 {
        return Value::Number(Number::from(n as i64));
    }
    Number::from_f64(n).map_or(Value::Null, Value::Number)
}

fn parse_big_radix_to_f64(digits: &str, radix: u32) -> f64 {
    BigUint::parse_bytes(digits.as_bytes(), radix)
        .and_then(|big| big.to_str_radix(10).parse::<f64>().ok())
        .unwrap_or(f64::NAN)
}

fn js_coerce_number(raw: &str) -> f64 {
    let trimmed = js_trim(raw);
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
        if hex.is_empty() || !hex.bytes().all(|b| b.is_ascii_hexdigit()) {
            return f64::NAN;
        }
        return parse_big_radix_to_f64(hex, 16);
    }
    if let Some(bin) = trimmed
        .strip_prefix("0b")
        .or_else(|| trimmed.strip_prefix("0B"))
    {
        if bin.is_empty() || !bin.bytes().all(|b| matches!(b, b'0' | b'1')) {
            return f64::NAN;
        }
        return parse_big_radix_to_f64(bin, 2);
    }
    if let Some(oct) = trimmed
        .strip_prefix("0o")
        .or_else(|| trimmed.strip_prefix("0O"))
    {
        if oct.is_empty() || !oct.bytes().all(|b| (b'0'..=b'7').contains(&b)) {
            return f64::NAN;
        }
        return parse_big_radix_to_f64(oct, 8);
    }
    if trimmed.eq_ignore_ascii_case("nan")
        || trimmed.eq_ignore_ascii_case("inf")
        || trimmed.eq_ignore_ascii_case("+inf")
        || trimmed.eq_ignore_ascii_case("-inf")
        || trimmed.eq_ignore_ascii_case("infinity")
        || trimmed.eq_ignore_ascii_case("+infinity")
        || trimmed.eq_ignore_ascii_case("-infinity")
    {
        return f64::NAN;
    }
    trimmed.parse::<f64>().unwrap_or(f64::NAN)
}

fn format_read_error(path: &str, err: &std::io::Error) -> String {
    match err.kind() {
        ErrorKind::NotFound => format!("ENOENT: no such file or directory, open '{path}'"),
        ErrorKind::PermissionDenied => format!("EACCES: permission denied, open '{path}'"),
        ErrorKind::IsADirectory => "EISDIR: illegal operation on a directory, read".to_string(),
        _ => err.to_string(),
    }
}

fn base64_encode(bytes: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let b0 = chunk[0];
        let b1 = *chunk.get(1).unwrap_or(&0);
        let b2 = *chunk.get(2).unwrap_or(&0);
        out.push(TABLE[(b0 >> 2) as usize] as char);
        out.push(TABLE[(((b0 & 0x03) << 4) | (b1 >> 4)) as usize] as char);
        if chunk.len() > 1 {
            out.push(TABLE[(((b1 & 0x0f) << 2) | (b2 >> 6)) as usize] as char);
        } else {
            out.push('=');
        }
        if chunk.len() > 2 {
            out.push(TABLE[(b2 & 0x3f) as usize] as char);
        } else {
            out.push('=');
        }
    }
    out
}

fn truncate_utf8(input: &str, max_bytes: usize) -> (String, bool) {
    let bytes = input.as_bytes();
    if bytes.len() <= max_bytes {
        return (input.to_string(), false);
    }
    if max_bytes == 0 {
        return (String::new(), !bytes.is_empty());
    }
    let mut end = max_bytes;
    while end > 0 && (bytes[end] & 0xc0) == 0x80 {
        end -= 1;
    }
    (input[..end].to_string(), true)
}

// ---------------------------------------------------------------------------
// Parsing: environment & project HTTP request
// ---------------------------------------------------------------------------

fn parse_env_variables(items: &[JsVal]) -> Vec<HttpEnvVariable> {
    let mut out = Vec::new();
    for entry in items {
        let Some(obj) = as_obj(entry) else { continue };
        let Some(key) = obj_get(obj, "key").and_then(as_str) else {
            continue;
        };
        if key.is_empty() {
            continue;
        }
        let Some(value) = obj_get(obj, "value").and_then(as_str) else {
            continue;
        };
        let secret = obj_get(obj, "secret").and_then(as_bool) == Some(true);
        let id = obj_get(obj, "id")
            .and_then(as_str)
            .filter(|s| !s.is_empty())
            .unwrap_or_else(generate_uuid_v4);
        out.push(HttpEnvVariable {
            id,
            key,
            value,
            secret,
        });
    }
    out
}

fn parse_exported_http_environment(raw_json: &str) -> Option<HttpEnvironment> {
    let parsed = parse_js_json(raw_json).ok()?;
    let obj = as_obj(&parsed)?;
    if obj_get(obj, "version").and_then(as_num) != Some(1.0) {
        return None;
    }
    let name = obj_get(obj, "name").and_then(as_str)?;
    let vars_arr = obj_get(obj, "variables").and_then(as_arr)?;
    Some(HttpEnvironment {
        name,
        variables: parse_env_variables(vars_arr),
    })
}

enum ProjectHttpParseError {
    Invalid(String),
    Degraded(Vec<&'static str>),
}

fn parse_project_http_request_full(
    raw_json: &str,
    fallback_name: &str,
) -> Result<HttpRequest, ProjectHttpParseError> {
    let diag = parse_project_http_request_with_diagnostics(raw_json);
    if !diag.valid_request {
        return Err(ProjectHttpParseError::Invalid(
            diag.error.unwrap_or("Invalid HTTP request").to_string(),
        ));
    }
    if !diag.dropped.is_empty() {
        return Err(ProjectHttpParseError::Degraded(diag.dropped));
    }

    let parsed = parse_js_json(raw_json)
        .map_err(|_| ProjectHttpParseError::Invalid("Invalid JSON syntax".to_string()))?;
    let obj = as_obj(&parsed)
        .ok_or_else(|| ProjectHttpParseError::Invalid("Expected a JSON object".to_string()))?;

    let method = obj_get(obj, "method")
        .and_then(as_str)
        .ok_or_else(|| {
            ProjectHttpParseError::Invalid("Invalid or missing HTTP method".to_string())
        })?
        .to_ascii_uppercase();
    let name = obj_get(obj, "name")
        .and_then(as_str)
        .map(|s| js_trim(&s).to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| fallback_name.to_string());
    let url = obj_get(obj, "url").and_then(as_str).ok_or_else(|| {
        ProjectHttpParseError::Invalid("Invalid or missing URL string".to_string())
    })?;

    let transport = obj_get(obj, "transport")
        .and_then(as_str)
        .or_else(|| Some("http".to_string()));

    let headers = match obj_get(obj, "headers").and_then(as_arr) {
        Some(items) => items
            .iter()
            .filter_map(|entry| {
                let rec = as_obj(entry)?;
                Some(HttpRequestHeader {
                    name: js_trim(&obj_get(rec, "name").and_then(as_str)?).to_string(),
                    value: obj_get(rec, "value").and_then(as_str)?,
                    enabled: obj_get(rec, "enabled").and_then(as_bool)?,
                })
            })
            .collect(),
        None => Vec::new(),
    };

    let query_params = obj_get(obj, "queryParams").and_then(as_arr).map(|items| {
        items
            .iter()
            .filter_map(|entry| {
                let rec = as_obj(entry)?;
                Some(HttpQueryParam {
                    key: obj_get(rec, "key").and_then(as_str)?,
                    value: obj_get(rec, "value").and_then(as_str)?,
                    enabled: obj_get(rec, "enabled").and_then(as_bool)?,
                })
            })
            .collect()
    });

    let auth = obj_get(obj, "auth").and_then(as_obj).and_then(|rec| {
        let kind = obj_get(rec, "kind").and_then(as_str)?;
        Some(HttpRequestAuth {
            kind,
            token: obj_get(rec, "token").and_then(as_str),
            username: obj_get(rec, "username").and_then(as_str),
            password: obj_get(rec, "password").and_then(as_str),
            api_key_header: obj_get(rec, "apiKeyHeader").and_then(as_str),
            api_key_value: obj_get(rec, "apiKeyValue").and_then(as_str),
        })
    });

    let body = obj_get(obj, "body").and_then(as_obj).and_then(|rec| {
        let kind = obj_get(rec, "kind").and_then(as_str)?;
        if kind == "none" {
            Some(HttpRequestBody {
                kind,
                content: None,
            })
        } else {
            Some(HttpRequestBody {
                kind,
                content: obj_get(rec, "content").and_then(as_str),
            })
        }
    });

    let captures = obj_get(obj, "captures").and_then(as_arr).map(|items| {
        items
            .iter()
            .filter_map(|entry| {
                let rec = as_obj(entry)?;
                Some(HttpCaptureRule {
                    id: obj_get(rec, "id").and_then(as_str)?,
                    source: obj_get(rec, "source").and_then(as_str)?,
                    path: obj_get(rec, "path").and_then(as_str)?,
                    target_variable: obj_get(rec, "targetVariable").and_then(as_str)?,
                    enabled: obj_get(rec, "enabled").and_then(as_bool)?,
                })
            })
            .collect()
    });

    let assertions = obj_get(obj, "assertions").and_then(as_arr).map(|items| {
        items
            .iter()
            .filter_map(|entry| {
                let rec = as_obj(entry)?;
                Some(HttpAssertion {
                    id: obj_get(rec, "id").and_then(as_str)?,
                    source: obj_get(rec, "source").and_then(as_str)?,
                    path: obj_get(rec, "path").and_then(as_str)?,
                    comparator: obj_get(rec, "comparator").and_then(as_str)?,
                    expected: obj_get(rec, "expected").and_then(as_str)?,
                    enabled: obj_get(rec, "enabled").and_then(as_bool)?,
                })
            })
            .collect()
    });

    let timeout_ms = obj_get(obj, "timeoutMs")
        .and_then(as_num)
        .map(|n| n.min(MAX_REQUEST_TIMEOUT_MS as f64));

    let variables = obj_get(obj, "variables")
        .and_then(as_arr)
        .map(parse_env_variables);

    let now = now_iso_utc();
    Ok(HttpRequest {
        id: generate_uuid_v4(),
        name,
        transport,
        method,
        url,
        headers,
        query_params,
        auth,
        body,
        captures,
        assertions,
        timeout_ms,
        variables,
        created_at: now.clone(),
        updated_at: now,
    })
}

fn request_to_json(req: &HttpRequest) -> Value {
    let mut map = Map::new();
    map.insert("version".into(), json!(1));
    map.insert("id".into(), json!(req.id));
    map.insert("name".into(), json!(req.name));
    if let Some(t) = &req.transport {
        map.insert("transport".into(), json!(t));
    }
    map.insert("method".into(), json!(req.method));
    map.insert("url".into(), json!(req.url));
    map.insert(
        "headers".into(),
        Value::Array(
            req.headers
                .iter()
                .map(|h| json!({ "name": h.name, "value": h.value, "enabled": h.enabled }))
                .collect(),
        ),
    );
    if let Some(qp) = &req.query_params {
        map.insert(
            "queryParams".into(),
            Value::Array(
                qp.iter()
                    .map(|p| json!({ "key": p.key, "value": p.value, "enabled": p.enabled }))
                    .collect(),
            ),
        );
    }
    if let Some(auth) = &req.auth {
        let mut amap = Map::new();
        amap.insert("kind".into(), json!(auth.kind));
        if let Some(v) = &auth.token {
            amap.insert("token".into(), json!(v));
        }
        if let Some(v) = &auth.username {
            amap.insert("username".into(), json!(v));
        }
        if let Some(v) = &auth.password {
            amap.insert("password".into(), json!(v));
        }
        if let Some(v) = &auth.api_key_header {
            amap.insert("apiKeyHeader".into(), json!(v));
        }
        if let Some(v) = &auth.api_key_value {
            amap.insert("apiKeyValue".into(), json!(v));
        }
        map.insert("auth".into(), Value::Object(amap));
    }
    if let Some(body) = &req.body {
        let mut bmap = Map::new();
        bmap.insert("kind".into(), json!(body.kind));
        if let Some(content) = &body.content {
            bmap.insert("content".into(), json!(content));
        }
        map.insert("body".into(), Value::Object(bmap));
    }
    if let Some(captures) = &req.captures {
        map.insert(
            "captures".into(),
            Value::Array(
                captures
                    .iter()
                    .map(|c| {
                        json!({
                            "id": c.id,
                            "source": c.source,
                            "path": c.path,
                            "targetVariable": c.target_variable,
                            "enabled": c.enabled,
                        })
                    })
                    .collect(),
            ),
        );
    }
    if let Some(assertions) = &req.assertions {
        map.insert(
            "assertions".into(),
            Value::Array(
                assertions
                    .iter()
                    .map(|a| {
                        json!({
                            "id": a.id,
                            "source": a.source,
                            "path": a.path,
                            "comparator": a.comparator,
                            "expected": a.expected,
                            "enabled": a.enabled,
                        })
                    })
                    .collect(),
            ),
        );
    }
    if let Some(t) = req.timeout_ms {
        map.insert("timeoutMs".into(), json_number_from_f64(t));
    }
    if let Some(vars) = &req.variables {
        map.insert(
            "variables".into(),
            Value::Array(
                vars.iter()
                    .map(|v| {
                        json!({
                            "id": v.id,
                            "key": v.key,
                            "value": v.value,
                            "secret": v.secret,
                        })
                    })
                    .collect(),
            ),
        );
    }
    map.insert("createdAt".into(), json!(req.created_at));
    map.insert("updatedAt".into(), json!(req.updated_at));
    Value::Object(map)
}

// ---------------------------------------------------------------------------
// Environment layering, interpolation, masking & redaction
// ---------------------------------------------------------------------------

fn build_final_variable_map(env: Option<&HttpEnvironment>) -> Vec<HttpEnvVariable> {
    let mut index_by_key: HashMap<String, usize> = HashMap::new();
    let mut ordered: Vec<HttpEnvVariable> = Vec::new();
    let Some(e) = env else { return ordered };
    for v in &e.variables {
        if let Some(&idx) = index_by_key.get(&v.key) {
            ordered[idx] = v.clone();
        } else {
            index_by_key.insert(v.key.clone(), ordered.len());
            ordered.push(v.clone());
        }
    }
    ordered
}

fn build_full_lookup(env: Option<&HttpEnvironment>) -> HashMap<String, String> {
    let mut map = HashMap::new();
    for v in build_final_variable_map(env) {
        map.insert(v.key, v.value);
    }
    map
}

fn build_non_secret_lookup(env: Option<&HttpEnvironment>) -> HashMap<String, String> {
    let mut map = HashMap::new();
    for v in build_final_variable_map(env) {
        if v.secret || looks_secret(&v.key) || looks_secret_value(&v.value) {
            continue;
        }
        map.insert(v.key, v.value);
    }
    map
}

fn interpolate_string(input: &str, lookup: &HashMap<String, String>) -> String {
    if input.is_empty() {
        return String::new();
    }
    RE_VARIABLE_TOKEN
        .replace_all(input, |caps: &regex::Captures<'_>| {
            let key = &caps[1];
            match lookup.get(key) {
                Some(val) => val.clone(),
                None => caps[0].to_string(),
            }
        })
        .into_owned()
}

fn interpolate_auth(
    auth: Option<&HttpRequestAuth>,
    lookup: &HashMap<String, String>,
) -> Option<HttpRequestAuth> {
    let auth = auth?;
    if auth.kind == "none" {
        return Some(auth.clone());
    }
    Some(HttpRequestAuth {
        kind: auth.kind.clone(),
        token: auth.token.as_deref().map(|s| interpolate_string(s, lookup)),
        username: auth
            .username
            .as_deref()
            .map(|s| interpolate_string(s, lookup)),
        password: auth
            .password
            .as_deref()
            .map(|s| interpolate_string(s, lookup)),
        api_key_header: auth
            .api_key_header
            .as_deref()
            .map(|s| interpolate_string(s, lookup)),
        api_key_value: auth
            .api_key_value
            .as_deref()
            .map(|s| interpolate_string(s, lookup)),
    })
}

fn map_request_strings(req: &HttpRequest, lookup: &HashMap<String, String>) -> HttpRequest {
    let mut next = req.clone();
    next.url = interpolate_string(&req.url, lookup);
    next.headers = req
        .headers
        .iter()
        .map(|h| HttpRequestHeader {
            name: h.name.clone(),
            value: interpolate_string(&h.value, lookup),
            enabled: h.enabled,
        })
        .collect();
    if let Some(body) = &req.body
        && body.kind != "none"
        && let Some(content) = &body.content
        && !content.is_empty()
    {
        next.body = Some(HttpRequestBody {
            kind: body.kind.clone(),
            content: Some(interpolate_string(content, lookup)),
        });
    }
    if let Some(auth) = interpolate_auth(req.auth.as_ref(), lookup) {
        next.auth = Some(auth);
    }
    next
}

fn interpolate_request(req: &HttpRequest, env: Option<&HttpEnvironment>) -> HttpRequest {
    map_request_strings(req, &build_full_lookup(env))
}

fn mask_secrets_for_capsule(req: &HttpRequest, env: Option<&HttpEnvironment>) -> HttpRequest {
    let mut masked = map_request_strings(req, &build_non_secret_lookup(env));
    if let Some(vars) = &masked.variables
        && vars.iter().any(|v| v.secret && !v.value.is_empty())
    {
        masked.variables = Some(
            vars.iter()
                .map(|v| {
                    if v.secret {
                        HttpEnvVariable {
                            value: String::new(),
                            ..v.clone()
                        }
                    } else {
                        v.clone()
                    }
                })
                .collect(),
        );
    }
    masked
}

fn has_template_placeholder(value: &str) -> bool {
    RE_TEMPLATE_TOKEN.is_match(value)
}

fn redact_url_secrets_for_share(raw_url: &str) -> String {
    let out = RE_URL_USERINFO_CAPTURE.replace(raw_url, "$1").into_owned();
    let Some(q_idx) = out.find('?') else {
        return out;
    };
    let base = &out[..q_idx];
    let rest = &out[q_idx + 1..];
    let (query, hash) = match rest.find('#') {
        Some(h) => (&rest[..h], &rest[h..]),
        None => (rest, ""),
    };
    let rewritten: Vec<String> = query
        .split('&')
        .map(|part| {
            let Some(eq) = part.find('=') else {
                return part.to_string();
            };
            let key = &part[..eq];
            let decoded_key = urlcomponent_rs::port::decode_url_component_safe(key.to_string())
                .ok()
                .flatten()
                .unwrap_or_else(|| key.to_string());
            let value = &part[eq + 1..];
            if is_sensitive_query_param_name(&decoded_key) || looks_secret_value(value) {
                format!("{key}=")
            } else {
                part.to_string()
            }
        })
        .collect();
    format!("{base}?{}{hash}", rewritten.join("&"))
}

fn redact_literal_auth(auth: &HttpRequestAuth) -> HttpRequestAuth {
    if auth.kind == "none" {
        return auth.clone();
    }
    let mut next = auth.clone();
    match auth.kind.as_str() {
        "bearer" => {
            if let Some(tok) = &auth.token
                && !tok.is_empty()
                && !has_template_placeholder(tok)
            {
                next.token = Some(String::new());
            }
        }
        "basic" => {
            if let Some(pw) = &auth.password
                && !pw.is_empty()
                && !has_template_placeholder(pw)
            {
                next.password = Some(String::new());
            }
        }
        _ => {
            if let Some(v) = &auth.api_key_value
                && !v.is_empty()
                && !has_template_placeholder(v)
            {
                next.api_key_value = Some(String::new());
            }
        }
    }
    next
}

fn sanitize_request_for_echo(req: &HttpRequest, env: Option<&HttpEnvironment>) -> HttpRequest {
    let mut masked = mask_secrets_for_capsule(req, env);
    masked.url = redact_url_secrets_for_share(&masked.url);
    masked.headers = masked
        .headers
        .into_iter()
        .map(|h| {
            if is_sensitive_http_header_name(&h.name)
                && !h.value.is_empty()
                && !has_template_placeholder(&h.value)
            {
                HttpRequestHeader {
                    value: String::new(),
                    ..h
                }
            } else {
                h
            }
        })
        .collect();
    if let Some(auth) = &masked.auth {
        masked.auth = Some(redact_literal_auth(auth));
    }
    if let Some(vars) = &masked.variables {
        masked.variables = Some(
            vars.iter()
                .map(|v| {
                    if v.secret || looks_secret(&v.key) || looks_secret_value(&v.value) {
                        HttpEnvVariable {
                            value: String::new(),
                            ..v.clone()
                        }
                    } else {
                        v.clone()
                    }
                })
                .collect(),
        );
    }
    masked
}

fn referenced_variables(req: &HttpRequest) -> Vec<String> {
    let mut seen: HashSet<String> = HashSet::new();
    let mut out: Vec<String> = Vec::new();
    let mut scan = |input: &str| {
        for caps in RE_VARIABLE_TOKEN.captures_iter(input) {
            let key = &caps[1];
            if seen.insert(key.to_string()) {
                out.push(key.to_string());
            }
        }
    };
    scan(&req.url);
    for h in &req.headers {
        if h.enabled {
            scan(&h.value);
        }
    }
    if let Some(body) = &req.body
        && body.kind != "none"
        && let Some(content) = &body.content
        && !content.is_empty()
    {
        scan(content);
    }
    if let Some(auth) = &req.auth
        && auth.kind != "none"
    {
        if let Some(v) = &auth.token {
            scan(v);
        }
        if let Some(v) = &auth.username {
            scan(v);
        }
        if let Some(v) = &auth.password {
            scan(v);
        }
        if let Some(v) = &auth.api_key_header {
            scan(v);
        }
        if let Some(v) = &auth.api_key_value {
            scan(v);
        }
    }
    out
}

fn find_unresolved_variables(req: &HttpRequest, env: Option<&HttpEnvironment>) -> Vec<String> {
    let known: HashSet<&str> = env
        .map(|e| e.variables.iter().map(|v| v.key.as_str()).collect())
        .unwrap_or_default();
    referenced_variables(req)
        .into_iter()
        .filter(|k| !known.contains(k.as_str()))
        .collect()
}

fn collect_secret_resolved_values(env: Option<&HttpEnvironment>) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for v in build_final_variable_map(env) {
        if !v.secret {
            continue;
        }
        if !v.value.is_empty() && seen.insert(v.value.clone()) {
            out.push(v.value);
        }
    }
    out
}

fn collect_request_literal_secrets(req: &HttpRequest) -> Vec<String> {
    let mut out = Vec::new();
    let mut push = |raw: Option<&str>| {
        let Some(r) = raw else { return };
        let trimmed = js_trim(r);
        if trimmed.is_empty() || has_template_placeholder(trimmed) {
            return;
        }
        out.push(trimmed.to_string());
    };
    if let Some(auth) = &req.auth
        && auth.kind != "none"
    {
        push(auth.token.as_deref());
        push(auth.password.as_deref());
        push(auth.api_key_value.as_deref());
    }
    for h in &req.headers {
        if is_sensitive_http_header_name(&h.name) {
            push(Some(&h.value));
            if let Some(caps) = RE_BEARER_HEADER.captures(js_trim(&h.value))
                && let Some(m) = caps.get(1)
            {
                push(Some(m.as_str()));
            }
        }
    }
    if let Some(vars) = &req.variables {
        for v in vars {
            if v.secret || looks_secret(&v.key) || looks_secret_value(&v.value) {
                push(Some(&v.value));
            }
        }
    }
    out
}

fn build_effective_environment(
    base_env: Option<&HttpEnvironment>,
    var_from_env_rows: &[HttpEnvVariable],
    request_variables: &[HttpEnvVariable],
) -> (Option<HttpEnvironment>, HashSet<String>, HashSet<String>) {
    let mut lower_non_empty: HashSet<&str> = HashSet::new();
    if let Some(env) = base_env {
        for v in &env.variables {
            if !v.value.is_empty() {
                lower_non_empty.insert(v.key.as_str());
            }
        }
    }
    for v in var_from_env_rows {
        if !v.value.is_empty() {
            lower_non_empty.insert(v.key.as_str());
        }
    }

    let mut effective_req_vars: Vec<HttpEnvVariable> = request_variables
        .iter()
        .filter(|v| !(v.secret && v.value.is_empty() && lower_non_empty.contains(v.key.as_str())))
        .cloned()
        .collect();
    effective_req_vars.extend(var_from_env_rows.iter().cloned());

    let env = if effective_req_vars.is_empty() {
        base_env.cloned()
    } else {
        let mut vars = base_env.map(|e| e.variables.clone()).unwrap_or_default();
        vars.extend(effective_req_vars);
        Some(HttpEnvironment {
            name: base_env.map(|e| e.name.clone()).unwrap_or_default(),
            variables: vars,
        })
    };

    let mut secret_keys: HashSet<String> = var_from_env_rows
        .iter()
        .map(|row| row.key.clone())
        .collect();
    let mut blank_secret_keys: HashSet<String> = HashSet::new();
    for v in build_final_variable_map(env.as_ref()) {
        if v.secret || looks_secret(&v.key) {
            secret_keys.insert(v.key.clone());
        }
        if v.secret && v.value.is_empty() {
            blank_secret_keys.insert(v.key);
        }
    }

    (env, secret_keys, blank_secret_keys)
}

fn mask_secret_values_in_text(input: &str, secret_values: &[String]) -> String {
    // Fetch trims header values before sending, so an echo can hold either form.
    let mut forms: Vec<&str> = secret_values
        .iter()
        .map(|secret| (secret.as_str(), js_trim(secret)))
        .filter(|(_, trimmed)| !trimmed.is_empty())
        .flat_map(|(secret, trimmed)| [secret, trimmed])
        .collect();
    // Longest first, so a secret that contains another is not left half masked.
    forms.sort_by_key(|form| std::cmp::Reverse(form.encode_utf16().count()));
    forms.iter().fold(input.to_string(), |out, form| {
        out.replace(form, REDACTED_SENTINEL)
    })
}

fn mask_secret_values_in_response(resp: &HttpResponse, secret_values: &[String]) -> HttpResponse {
    if secret_values.is_empty() {
        return resp.clone();
    }
    HttpResponse {
        body: mask_secret_values_in_text(&resp.body, secret_values),
        url: mask_secret_values_in_text(&resp.url, secret_values),
        final_url: mask_secret_values_in_text(&resp.final_url, secret_values),
        status_text: mask_secret_values_in_text(&resp.status_text, secret_values),
        headers: resp
            .headers
            .iter()
            .map(|h| HttpResponseHeader {
                name: h.name.clone(),
                value: mask_secret_values_in_text(&h.value, secret_values),
                redacted: h.redacted,
            })
            .collect(),
        error_message: resp
            .error_message
            .as_deref()
            .map(|m| mask_secret_values_in_text(m, secret_values)),
        ..resp.clone()
    }
}

// ---------------------------------------------------------------------------
// Request header composition (`httpWorkspaceHeaders.ts`)
// ---------------------------------------------------------------------------

fn build_auth_header(auth: Option<&HttpRequestAuth>) -> Option<(String, String)> {
    let auth = auth?;
    match auth.kind.as_str() {
        "none" => None,
        "bearer" => {
            let tok = auth.token.as_deref().unwrap_or("");
            if tok.is_empty() {
                None
            } else {
                Some(("Authorization".to_string(), format!("Bearer {tok}")))
            }
        }
        "basic" => {
            let user = auth.username.as_deref().unwrap_or("");
            let pass = auth.password.as_deref().unwrap_or("");
            if user.is_empty() && pass.is_empty() {
                None
            } else {
                let raw = format!("{user}:{pass}");
                Some((
                    "Authorization".to_string(),
                    format!("Basic {}", base64_encode(raw.as_bytes())),
                ))
            }
        }
        _ => {
            let header_name = auth
                .api_key_header
                .as_deref()
                .map(js_trim)
                .filter(|s| !s.is_empty())
                .unwrap_or(DEFAULT_API_KEY_HEADER);
            let header_val = auth.api_key_value.as_deref().unwrap_or("");
            if header_val.is_empty() {
                None
            } else {
                Some((header_name.to_string(), header_val.to_string()))
            }
        }
    }
}

fn auth_injected_header_name(auth: Option<&HttpRequestAuth>) -> Option<String> {
    let auth = auth?;
    match auth.kind.as_str() {
        "none" => None,
        "bearer" | "basic" => Some("Authorization".to_string()),
        _ => Some(
            auth.api_key_header
                .as_deref()
                .map(js_trim)
                .filter(|s| !s.is_empty())
                .unwrap_or(DEFAULT_API_KEY_HEADER)
                .to_string(),
        ),
    }
}

fn compose_request_headers(req: &HttpRequest) -> Vec<(String, String)> {
    let injected = build_auth_header(req.auth.as_ref());
    let injected_lower = injected.as_ref().map(|(n, _)| n.to_ascii_lowercase());
    let mut headers = Vec::new();
    for h in &req.headers {
        if !h.enabled {
            continue;
        }
        let name = js_trim(&h.name);
        if name.is_empty() {
            continue;
        }
        if injected_lower
            .as_deref()
            .is_some_and(|inj| inj == name.to_ascii_lowercase())
        {
            continue;
        }
        headers.push((name.to_string(), h.value.clone()));
    }
    if let Some(inj) = injected {
        headers.push(inj);
    }
    headers
}

fn is_header_sensitive(name: &str) -> bool {
    httpworkspaceheaders_rs::port::is_header_sensitive(name.to_string(), Vec::new())
        .unwrap_or(false)
}

fn cross_origin_strip_header_names(req: &HttpRequest) -> HashSet<String> {
    let mut names: HashSet<String> = ["authorization", "cookie", "proxy-authorization"]
        .into_iter()
        .map(str::to_string)
        .collect();
    if let Some(inj) = auth_injected_header_name(req.auth.as_ref()) {
        let norm = js_trim(&inj).to_ascii_lowercase();
        if !norm.is_empty() {
            names.insert(norm);
        }
    }
    for (name, _) in compose_request_headers(req) {
        if is_header_sensitive(&name) {
            let norm = js_trim(&name).to_ascii_lowercase();
            if !norm.is_empty() {
                names.insert(norm);
            }
        }
    }
    names
}

// ---------------------------------------------------------------------------
// SSRF guard (`networkTargetPolicy.ts`)
// ---------------------------------------------------------------------------

fn is_private_ipv4(ip: Ipv4Addr) -> bool {
    let v = u32::from(ip);
    let in_cidr = |base: u32, prefix: u32| -> bool {
        let mask = if prefix == 0 {
            0
        } else {
            u32::MAX << (32 - prefix)
        };
        (v & mask) == (base & mask)
    };
    in_cidr(0x0000_0000, 8) // 0.0.0.0/8
        || in_cidr(0x0a00_0000, 8) // 10.0.0.0/8
        || in_cidr(0x6440_0000, 10) // 100.64.0.0/10
        || in_cidr(0x7f00_0000, 8) // 127.0.0.0/8
        || in_cidr(0xa9fe_0000, 16) // 169.254.0.0/16
        || in_cidr(0xac10_0000, 12) // 172.16.0.0/12
        || in_cidr(0xc000_0000, 24) // 192.0.0.0/24
        || in_cidr(0xc000_0200, 24) // 192.0.2.0/24
        || in_cidr(0xc0a8_0000, 16) // 192.168.0.0/16
        || in_cidr(0xc612_0000, 15) // 198.18.0.0/15
        || in_cidr(0xc633_6400, 24) // 198.51.100.0/24
        || in_cidr(0xcb00_7100, 24) // 203.0.113.0/24
        || in_cidr(0xe000_0000, 4) // 224.0.0.0/4
        || in_cidr(0xf000_0000, 4) // 240.0.0.0/4
}

fn embedded_ipv4(segments: [u16; 8], hi_index: usize) -> Ipv4Addr {
    let hi = segments[hi_index];
    let lo = segments[hi_index + 1];
    Ipv4Addr::new(
        ((hi >> 8) & 0xff) as u8,
        (hi & 0xff) as u8,
        ((lo >> 8) & 0xff) as u8,
        (lo & 0xff) as u8,
    )
}

fn is_private_ipv6(ip: Ipv6Addr) -> bool {
    if ip.is_loopback() || ip.is_unspecified() {
        return true;
    }
    let s = ip.segments();
    let zeros = |from: usize, to: usize| s[from..to].iter().all(|&h| h == 0);
    // IPv4-mapped ::ffff:0:0/96
    if zeros(0, 5) && s[5] == 0xffff {
        return is_private_ipv4(embedded_ipv4(s, 6));
    }
    // IPv4-translated ::ffff:0:0:0/96
    if zeros(0, 4) && s[4] == 0xffff && s[5] == 0 {
        return is_private_ipv4(embedded_ipv4(s, 6));
    }
    // IPv4-compatible ::/96
    if zeros(0, 6) {
        return is_private_ipv4(embedded_ipv4(s, 6));
    }
    let head = s[0];
    // NAT64 well-known 64:ff9b::/96
    if head == 0x0064 && s[1] == 0xff9b && zeros(2, 6) {
        return is_private_ipv4(embedded_ipv4(s, 6));
    }
    // NAT64 local-use 64:ff9b:1::/48
    if head == 0x0064 && s[1] == 0xff9b && s[2] == 1 {
        return true;
    }
    // Non global unicast (outside 2000::/3)
    if (head & 0xe000) != 0x2000 {
        return true;
    }
    // 6to4 2002::/16
    if head == 0x2002 && is_private_ipv4(embedded_ipv4(s, 1)) {
        return true;
    }
    // Teredo 2001::/32
    if head == 0x2001 && s[1] == 0 {
        return true;
    }
    // 2001:2::/48 benchmarking
    if head == 0x2001 && s[1] == 0x0002 && s[2] == 0 {
        return true;
    }
    // 2001:db8::/32 documentation
    if head == 0x2001 && s[1] == 0x0db8 {
        return true;
    }
    // 3fff::/20 documentation
    if head == 0x3fff && s[1] < 0x1000 {
        return true;
    }
    false
}

fn is_loopback_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => v4.octets()[0] == 127,
        IpAddr::V6(v6) => {
            if v6.is_loopback() {
                return true;
            }
            let s = v6.segments();
            if s[0..5].iter().all(|&h| h == 0) && s[5] == 0xffff {
                return embedded_ipv4(s, 6).octets()[0] == 127;
            }
            false
        }
    }
}

fn is_private_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => is_private_ipv4(v4),
        IpAddr::V6(v6) => is_private_ipv6(v6),
    }
}

fn is_disallowed_ip(ip: IpAddr, allow_private_hosts: bool, allow_loopback: bool) -> bool {
    if allow_private_hosts {
        return false;
    }
    if allow_loopback && is_loopback_ip(ip) {
        return false;
    }
    is_private_ip(ip)
}

fn is_loopback_host(host: &Host<&str>) -> bool {
    match host {
        Host::Ipv4(v4) => is_loopback_ip(IpAddr::V4(*v4)),
        Host::Ipv6(v6) => is_loopback_ip(IpAddr::V6(*v6)),
        Host::Domain(domain) => {
            let lower = domain.to_ascii_lowercase();
            let bare = lower.strip_suffix('.').unwrap_or(&lower);
            bare == "localhost" || bare.ends_with(".localhost")
        }
    }
}

enum TargetError {
    Ssrf(String),
    Timeout,
}

struct GuardedTarget {
    url: Url,
    addrs: Vec<SocketAddr>,
    host_is_loopback: bool,
}

fn resolve_guarded_http_target(
    raw_url: &str,
    allow_private_hosts: bool,
    allow_loopback: bool,
    deadline: Instant,
) -> Result<GuardedTarget, TargetError> {
    let url = Url::parse(raw_url).map_err(|_| TargetError::Ssrf("Invalid URL".to_string()))?;
    let scheme = url.scheme();
    if scheme != "http" && scheme != "https" {
        return Err(TargetError::Ssrf(format!(
            "Unsupported URL scheme: {scheme}:"
        )));
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err(TargetError::Ssrf(
            "Request cannot be constructed from a URL that includes credentials".to_string(),
        ));
    }
    let Some(host) = url.host() else {
        return Err(TargetError::Ssrf("Invalid URL".to_string()));
    };
    let port = url
        .port_or_known_default()
        .ok_or_else(|| TargetError::Ssrf("Invalid URL".to_string()))?;
    let host_is_loopback = is_loopback_host(&host);
    let effective_allow_loopback = allow_loopback && host_is_loopback;

    match host {
        Host::Ipv4(v4) => {
            let ip = IpAddr::V4(v4);
            if is_disallowed_ip(ip, allow_private_hosts, effective_allow_loopback) {
                return Err(TargetError::Ssrf(format!(
                    "Blocked request to private address {v4}"
                )));
            }
            Ok(GuardedTarget {
                url,
                addrs: vec![SocketAddr::new(ip, port)],
                host_is_loopback,
            })
        }
        Host::Ipv6(v6) => {
            let ip = IpAddr::V6(v6);
            if is_disallowed_ip(ip, allow_private_hosts, effective_allow_loopback) {
                return Err(TargetError::Ssrf(format!(
                    "Blocked request to private address {v6}"
                )));
            }
            Ok(GuardedTarget {
                url,
                addrs: vec![SocketAddr::new(ip, port)],
                host_is_loopback,
            })
        }
        Host::Domain(domain) => {
            let lower = domain.to_ascii_lowercase();
            let bare = lower.strip_suffix('.').unwrap_or(&lower);
            if !allow_private_hosts
                && !effective_allow_loopback
                && (bare == "localhost" || bare.ends_with(".localhost"))
            {
                return Err(TargetError::Ssrf(
                    "Blocked request to localhost".to_string(),
                ));
            }
            let remaining = deadline
                .checked_duration_since(Instant::now())
                .ok_or(TargetError::Timeout)?;
            let host_owned = domain.to_string();
            let (tx, rx) = mpsc::channel();
            std::thread::spawn(move || {
                let res = (host_owned.as_str(), port)
                    .to_socket_addrs()
                    .map(|it| it.collect::<Vec<_>>());
                let _ = tx.send(res);
            });
            let resolved = match rx.recv_timeout(remaining) {
                Ok(Ok(list)) => list,
                Ok(Err(err)) => {
                    return Err(TargetError::Ssrf(format!(
                        "DNS resolution failed for {domain}: {err}"
                    )));
                }
                Err(mpsc::RecvTimeoutError::Timeout) => return Err(TargetError::Timeout),
                Err(mpsc::RecvTimeoutError::Disconnected) => {
                    return Err(TargetError::Ssrf(format!(
                        "DNS resolution failed for {domain}"
                    )));
                }
            };
            if resolved.is_empty() {
                return Err(TargetError::Ssrf(format!(
                    "DNS resolution returned no addresses for {domain}"
                )));
            }
            for addr in &resolved {
                if is_disallowed_ip(addr.ip(), allow_private_hosts, effective_allow_loopback) {
                    return Err(TargetError::Ssrf(format!(
                        "Blocked request to {domain} — resolves to private address {}",
                        addr.ip()
                    )));
                }
            }
            Ok(GuardedTarget {
                url,
                addrs: resolved,
                host_is_loopback,
            })
        }
    }
}

// ---------------------------------------------------------------------------
// Pinned ureq resolver & timed connector chain
// ---------------------------------------------------------------------------

#[derive(Debug)]
struct PinnedResolver {
    addrs: Vec<SocketAddr>,
}

impl Resolver for PinnedResolver {
    fn resolve(
        &self,
        _uri: &Uri,
        _config: &Config,
        _timeout: NextTimeout,
    ) -> Result<ResolvedSocketAddrs, ureq::Error> {
        let mut out = self.empty();
        for addr in &self.addrs {
            if out.len() < 16 {
                out.push(*addr);
            }
        }
        if out.is_empty() {
            return Err(ureq::Error::HostNotFound);
        }
        Ok(out)
    }
}

#[derive(Debug, Default)]
struct HopMarks {
    start: Option<Instant>,
    lookup_done: Option<Instant>,
    connect_start: Option<Instant>,
    tcp: Option<Instant>,
    ready: Option<Instant>,
    headers: Option<Instant>,
    done: Option<Instant>,
    status_reason: Option<String>,
}

fn duration_ms(from: Instant, to: Instant) -> u64 {
    (to.saturating_duration_since(from).as_secs_f64() * 1000.0).round() as u64
}

fn compute_hop_timing(
    marks: &HopMarks,
    redirects: u32,
    redirect_ms: u64,
) -> Option<HttpResponseTiming> {
    let start = marks.start?;
    let lookup_done = marks.lookup_done?;
    let connect_start = marks.connect_start?;
    let ready = marks.ready?;
    let headers = marks.headers?;
    let done = marks.done?;
    let tcp = marks.tcp.unwrap_or(ready).min(ready);
    Some(HttpResponseTiming {
        dns_ms: duration_ms(start, lookup_done),
        connect_ms: duration_ms(connect_start, tcp),
        tls_ms: duration_ms(tcp, ready),
        waiting_ms: duration_ms(ready, headers),
        download_ms: duration_ms(headers, done),
        redirects,
        redirect_ms,
    })
}

#[derive(Debug)]
struct TimedTcpConnector {
    inner: TcpConnector,
    marks: Arc<Mutex<HopMarks>>,
}

impl Connector<()> for TimedTcpConnector {
    type Out = <TcpConnector as Connector<()>>::Out;

    fn connect(
        &self,
        details: &ConnectionDetails,
        chained: Option<()>,
    ) -> Result<Option<Self::Out>, ureq::Error> {
        if let Ok(mut m) = self.marks.lock() {
            m.connect_start = Some(Instant::now());
        }
        let res = self.inner.connect(details, chained)?;
        if res.is_some()
            && let Ok(mut m) = self.marks.lock()
        {
            m.tcp = Some(Instant::now());
        }
        Ok(res)
    }
}

#[derive(Debug)]
struct TimedRustlsConnector {
    inner: RustlsConnector,
    marks: Arc<Mutex<HopMarks>>,
}

impl<In: Transport> Connector<In> for TimedRustlsConnector {
    type Out = SniffStatusLineTransport<<RustlsConnector as Connector<In>>::Out>;

    fn connect(
        &self,
        details: &ConnectionDetails,
        chained: Option<In>,
    ) -> Result<Option<Self::Out>, ureq::Error> {
        let res = self.inner.connect(details, chained)?;
        if res.is_some()
            && let Ok(mut m) = self.marks.lock()
        {
            m.ready = Some(Instant::now());
        }
        Ok(res.map(|inner| SniffStatusLineTransport {
            inner,
            marks: Arc::clone(&self.marks),
            captured: false,
        }))
    }
}

#[derive(Debug)]
struct SniffStatusLineTransport<T: Transport> {
    inner: T,
    marks: Arc<Mutex<HopMarks>>,
    captured: bool,
}

fn parse_wire_status_reason(buf: &[u8]) -> Option<String> {
    let mut pos = 0usize;
    loop {
        let slice = &buf[pos..];
        let lf = slice.iter().position(|&b| b == b'\n')?;
        let line = slice[..lf].strip_suffix(b"\r").unwrap_or(&slice[..lf]);
        let sp1 = line.iter().position(|&b| b == b' ')?;
        let after_ver = &line[sp1 + 1..];
        if after_ver.len() < 3 || !after_ver[..3].iter().all(u8::is_ascii_digit) {
            return None;
        }
        let code = std::str::from_utf8(&after_ver[..3])
            .ok()
            .and_then(|s| s.parse::<u16>().ok())?;
        if (100..200).contains(&code) {
            // Skip past interim 1xx header block (blank line immediately or after headers).
            let rest = &slice[lf + 1..];
            if rest.starts_with(b"\r\n") {
                pos += lf + 1 + 2;
                continue;
            }
            if rest.starts_with(b"\n") {
                pos += lf + 1 + 1;
                continue;
            }
            if let Some(end_crlf) = rest.windows(4).position(|w| w == b"\r\n\r\n") {
                pos += lf + 1 + end_crlf + 4;
                continue;
            }
            if let Some(end_lf) = rest.windows(2).position(|w| w == b"\n\n") {
                pos += lf + 1 + end_lf + 2;
                continue;
            }
            return None;
        }
        let reason_bytes = if after_ver.len() > 3 && after_ver[3] == b' ' {
            &after_ver[4..]
        } else {
            &[]
        };
        return Some(decode_latin1(reason_bytes));
    }
}

fn decode_latin1(bytes: &[u8]) -> String {
    bytes.iter().map(|&b| b as char).collect()
}

impl<T: Transport> Transport for SniffStatusLineTransport<T> {
    fn buffers(&mut self) -> &mut dyn Buffers {
        self.inner.buffers()
    }

    fn transmit_output(&mut self, amount: usize, timeout: NextTimeout) -> Result<(), ureq::Error> {
        self.inner.transmit_output(amount, timeout)
    }

    fn await_input(&mut self, timeout: NextTimeout) -> Result<bool, ureq::Error> {
        let progressed = self.inner.await_input(timeout)?;
        if !self.captured
            && let Some(reason) = parse_wire_status_reason(self.inner.buffers().input())
        {
            if let Ok(mut m) = self.marks.lock() {
                m.status_reason = Some(reason);
            }
            self.captured = true;
        }
        Ok(progressed)
    }

    fn is_open(&mut self) -> bool {
        self.inner.is_open()
    }

    fn is_tls(&self) -> bool {
        self.inner.is_tls()
    }
}

/// Fetch trims surrounding HTTP whitespace and rejects any newline left inside.
fn to_fetch_header_value(value: &str) -> Option<HeaderValue> {
    let value = value.trim_matches([' ', '\t', '\r', '\n']);
    let mut bytes = Vec::with_capacity(value.len());
    for ch in value.chars() {
        let code = u32::from(ch);
        if code > 0xff {
            return None;
        }
        bytes.push(code as u8);
    }
    HeaderValue::from_bytes(&bytes).ok()
}

fn is_timeout_io_error(io_err: &std::io::Error, deadline: Instant) -> bool {
    if matches!(io_err.kind(), ErrorKind::TimedOut | ErrorKind::WouldBlock) {
        return true;
    }
    if let Some(inner) = io_err.get_ref()
        && inner
            .downcast_ref::<ureq::Error>()
            .is_some_and(|e| matches!(e, ureq::Error::Timeout(_)))
    {
        return true;
    }
    Instant::now() >= deadline
}

fn classify_read_error(io_err: &std::io::Error, deadline: Instant) -> (&'static str, String) {
    if is_timeout_io_error(io_err, deadline) {
        ("timeout", "Request timed out".to_string())
    } else {
        ("network-error", io_err.to_string())
    }
}

/// Counts events as bytes arrive without rescanning the whole body per chunk.
#[derive(Default)]
struct SseEventCounter {
    segment_start: usize,
    completed: usize,
    trailing_content: bool,
}

impl SseEventCounter {
    /// `body` is everything read so far and `chunk_start` is where the new bytes begin.
    fn count(&mut self, body: &[u8], chunk_start: usize) -> usize {
        let has_content = |bytes: &[u8]| !js_trim(&String::from_utf8_lossy(bytes)).is_empty();
        // A boundary is at most four bytes, so three of them can already be buffered.
        let scan_from = self.segment_start.max(chunk_start.saturating_sub(3));
        let mut found = false;
        for boundary in RE_SSE_BOUNDARY_BYTES.find_iter(&body[scan_from..]) {
            if has_content(&body[self.segment_start..scan_from + boundary.start()]) {
                self.completed += 1;
            }
            self.segment_start = scan_from + boundary.end();
            found = true;
        }
        self.trailing_content = if found {
            has_content(&body[self.segment_start..])
        } else {
            self.trailing_content || has_content(&body[chunk_start..])
        };
        self.completed + usize::from(self.trailing_content)
    }
}

fn read_capped_stream(
    reader: &mut dyn Read,
    cap: usize,
    deadline: Instant,
    max_events: Option<usize>,
) -> Result<(Vec<u8>, usize, bool), (&'static str, String)> {
    let mut kept = Vec::new();
    let mut total_bytes: usize = 0;
    let mut too_large = false;
    let mut events = SseEventCounter::default();
    let mut buf = [0u8; 16 * 1024];
    loop {
        match reader.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => {
                total_bytes += n;
                if total_bytes > cap {
                    let overflow = total_bytes - cap;
                    let keep_n = n.saturating_sub(overflow);
                    kept.extend_from_slice(&buf[..keep_n]);
                    too_large = true;
                    break;
                }
                let chunk_start = kept.len();
                kept.extend_from_slice(&buf[..n]);
                if max_events.is_some_and(|max| events.count(&kept, chunk_start) > max) {
                    break;
                }
            }
            Err(io_err) => return Err(classify_read_error(&io_err, deadline)),
        }
    }
    Ok((kept, total_bytes, too_large))
}

/// How the input of a decoder last answered, which tells a cut stream (Node keeps
/// what it decoded) from a corrupt one and from a failed connection.
#[derive(Clone, Copy, PartialEq)]
enum InputState {
    Open,
    Ended,
    Failed,
}

struct TrackedInput<R> {
    inner: R,
    state: Rc<Cell<InputState>>,
}

impl<R: Read> Read for TrackedInput<R> {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        let result = self.inner.read(buf);
        match &result {
            Ok(0) if !buf.is_empty() => self.state.set(InputState::Ended),
            Ok(_) => {}
            Err(_) => self.state.set(InputState::Failed),
        }
        result
    }
}

/// Lets a decoder look at the first bytes of its input without consuming them.
struct PeekInput<R> {
    head: Vec<u8>,
    inner: BufReader<R>,
}

impl<R: Read> PeekInput<R> {
    fn new(inner: R) -> Self {
        Self {
            head: Vec::new(),
            inner: BufReader::new(inner),
        }
    }

    /// The next `len` bytes, or fewer at the end of the input.
    fn peek(&mut self, len: usize) -> std::io::Result<&[u8]> {
        while self.head.len() < len {
            let mut byte = [0u8; 1];
            if self.inner.read(&mut byte)? == 0 {
                break;
            }
            self.head.push(byte[0]);
        }
        Ok(&self.head)
    }
}

impl<R: Read> Read for PeekInput<R> {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        let available = self.fill_buf()?;
        let count = available.len().min(buf.len());
        buf[..count].copy_from_slice(&available[..count]);
        self.consume(count);
        Ok(count)
    }
}

impl<R: Read> BufRead for PeekInput<R> {
    fn fill_buf(&mut self) -> std::io::Result<&[u8]> {
        if self.head.is_empty() {
            self.inner.fill_buf()
        } else {
            Ok(&self.head)
        }
    }

    fn consume(&mut self, count: usize) {
        if self.head.is_empty() {
            self.inner.consume(count);
        } else {
            self.head.drain(..count);
        }
    }
}

/// Reads gzip members in a row with the header rules of zlib, which rejects bad
/// magic bytes at once and ignores zero padding after a member.
struct GzipReader<R: Read> {
    input: Option<PeekInput<R>>,
    member: Option<GzDecoder<PeekInput<R>>>,
    first: bool,
}

impl<R: Read> GzipReader<R> {
    fn new(input: PeekInput<R>) -> Self {
        Self {
            input: Some(input),
            member: None,
            first: true,
        }
    }
}

impl<R: Read> Read for GzipReader<R> {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        loop {
            if let Some(member) = &mut self.member {
                let count = member.read(buf)?;
                if count > 0 || buf.is_empty() {
                    return Ok(count);
                }
                self.input = self.member.take().map(GzDecoder::into_inner);
            }
            let Some(input) = &mut self.input else {
                return Ok(0);
            };
            let head = input.peek(4)?;
            if head.is_empty() || (!self.first && head[0] == 0) {
                self.input = None;
                return Ok(0);
            }
            let bad_magic = head.len() >= 2 && head[..2] != [0x1f, 0x8b];
            let bad_method = head.len() >= 4 && (head[2] != 8 || head[3] & 0xe0 != 0);
            if bad_magic || bad_method {
                return Err(std::io::Error::new(
                    ErrorKind::InvalidInput,
                    "incorrect header check",
                ));
            }
            self.first = false;
            self.member = self.input.take().map(GzDecoder::new);
        }
    }
}

/// Undoes one content coding as its input arrives.
struct CodingReader<'a> {
    coding: &'a str,
    decoder: Box<dyn Read + 'a>,
    input: Rc<Cell<InputState>>,
}

impl<'a> CodingReader<'a> {
    fn new(coding: &'a str, inner: Box<dyn Read + 'a>) -> std::io::Result<Self> {
        let state = Rc::new(Cell::new(InputState::Open));
        let mut input = PeekInput::new(TrackedInput {
            inner,
            state: Rc::clone(&state),
        });
        let decoder: Box<dyn Read + 'a> = match coding {
            "br" => Box::new(BrotliDecompressor::new(input, 4096)),
            // Servers send both forms; the low bits of the first byte mark a zlib header.
            "deflate" if input.peek(1)?.first().is_some_and(|b| b & 0x0f != 8) => {
                Box::new(DeflateDecoder::new(input))
            }
            "deflate" => Box::new(ZlibDecoder::new(input)),
            _ => Box::new(GzipReader::new(input)),
        };
        Ok(Self {
            coding,
            decoder,
            input: state,
        })
    }
}

impl Read for CodingReader<'_> {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        let err = match self.decoder.read(buf) {
            Ok(count) => return Ok(count),
            Err(err) => err,
        };
        match self.input.get() {
            InputState::Failed => Err(err),
            // Brotli reports missing input as invalid data.
            InputState::Ended
                if matches!(
                    err.kind(),
                    ErrorKind::UnexpectedEof | ErrorKind::InvalidData
                ) =>
            {
                Ok(0)
            }
            _ => Err(std::io::Error::new(
                err.kind(),
                format!("Failed to decompress {} response body: {err}", self.coding),
            )),
        }
    }
}

/// `reader` with every known coding undone, the last applied one first.
fn decode_content_encodings<'a>(
    reader: Box<dyn Read + 'a>,
    codings: &'a [String],
) -> std::io::Result<Box<dyn Read + 'a>> {
    if codings.len() > MAX_CONTENT_ENCODINGS {
        return Err(std::io::Error::new(
            ErrorKind::InvalidInput,
            format!(
                "Too many content encodings in response: {}, maximum allowed is {MAX_CONTENT_ENCODINGS}",
                codings.len()
            ),
        ));
    }
    let mut decoded = reader;
    for coding in codings.iter().rev() {
        if matches!(coding.as_str(), "gzip" | "x-gzip" | "deflate" | "br") {
            decoded = Box::new(CodingReader::new(coding, decoded)?);
        }
    }
    Ok(decoded)
}

/// Ends the input at `left` bytes and records that there was more.
struct WireCap<'a, R> {
    inner: R,
    left: usize,
    exceeded: &'a Cell<bool>,
}

impl<R: Read> Read for WireCap<'_, R> {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        let count = self.inner.read(buf)?;
        if count > self.left {
            self.exceeded.set(true);
        }
        let kept = count.min(self.left);
        self.left -= kept;
        Ok(kept)
    }
}

static RE_SSE_BOUNDARY: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\r?\n\r?\n").expect("static regex"));

static RE_SSE_BOUNDARY_BYTES: LazyLock<regex::bytes::Regex> =
    LazyLock::new(|| regex::bytes::Regex::new(r"\r?\n\r?\n").expect("static regex"));

fn limit_sse_messages(body: &str, max_messages: usize) -> (String, bool) {
    if body.is_empty() {
        return (String::new(), false);
    }
    let count = RE_SSE_BOUNDARY
        .split(body)
        .filter(|event| !js_trim(event).is_empty())
        .count();
    if count <= max_messages {
        return (body.to_string(), false);
    }
    let mut start = 0usize;
    let mut retained = 0usize;
    for m in RE_SSE_BOUNDARY.find_iter(body) {
        if !js_trim(&body[start..m.start()]).is_empty() {
            retained += 1;
        }
        if retained == max_messages {
            return (body[..m.end()].to_string(), true);
        }
        start = m.end();
    }
    (body.to_string(), true)
}

// ---------------------------------------------------------------------------
// Live HTTP execution (`executeHttpProxyRequest`)
// ---------------------------------------------------------------------------

fn failure_response(
    req: &HttpRequest,
    kind: &'static str,
    error_message: String,
    start: Instant,
) -> HttpResponse {
    HttpResponse {
        kind,
        status: 0,
        status_text: String::new(),
        url: req.url.clone(),
        final_url: req.url.clone(),
        headers: Vec::new(),
        body: String::new(),
        size_bytes: 0,
        duration_ms: start.elapsed().as_millis() as u64,
        too_large: false,
        error_message: Some(error_message),
        timing: None,
    }
}

fn is_redirect_status(status: u16) -> bool {
    matches!(status, 301 | 302 | 303 | 307 | 308)
}

fn classify_response_kind(status: u16) -> &'static str {
    if (200..400).contains(&status) {
        "success"
    } else if (400..500).contains(&status) {
        "client-error"
    } else {
        "server-error"
    }
}

fn map_ureq_error(err: ureq::Error, deadline: Instant) -> (&'static str, String) {
    match err {
        ureq::Error::Timeout(_) => ("timeout", "Request timed out".to_string()),
        ureq::Error::Io(ref io_err)
            if matches!(io_err.kind(), ErrorKind::TimedOut | ErrorKind::WouldBlock)
                || Instant::now() >= deadline =>
        {
            ("timeout", "Request timed out".to_string())
        }
        other => {
            if Instant::now() >= deadline {
                ("timeout", "Request timed out".to_string())
            } else {
                ("network-error", other.to_string())
            }
        }
    }
}

fn execute_http_proxy_request(req: &HttpRequest, allow_private_hosts: bool) -> HttpResponse {
    let start = Instant::now();

    // Validate request body size and eligibility.
    let mut current_body: Option<String> = None;
    if let Some(body) = &req.body
        && body.kind != "none"
        && !matches!(req.method.as_str(), "GET" | "HEAD" | "OPTIONS")
        && let Some(content) = &body.content
        && !content.is_empty()
    {
        if content.len() > MAX_REQUEST_BODY_BYTES {
            return failure_response(
                req,
                "network-error",
                "Request body exceeds 1 MiB cap".to_string(),
                start,
            );
        }
        current_body = Some(content.clone());
    }

    let timeout_ms = req
        .timeout_ms
        .map(|ms| (ms.round() as u64).clamp(1, MAX_REQUEST_TIMEOUT_MS))
        .unwrap_or(DEFAULT_REQUEST_TIMEOUT_MS);
    let deadline = start + Duration::from_millis(timeout_ms);

    let mut request_headers: Vec<(HeaderName, HeaderValue)> = Vec::new();
    for (name, value) in compose_request_headers(req) {
        if let (Ok(hn), Some(hv)) = (
            HeaderName::from_bytes(name.as_bytes()),
            to_fetch_header_value(&value),
        ) {
            request_headers.push((hn, hv));
        }
    }
    if current_body.is_some()
        && let Some(body) = &req.body
        && body.kind != "none"
        && !request_headers
            .iter()
            .any(|(n, _)| n.as_str() == "content-type")
    {
        let default_ct = match body.kind.as_str() {
            "json" => Some("application/json"),
            "form" => Some("application/x-www-form-urlencoded"),
            "text" => Some("text/plain"),
            _ => None,
        };
        if let Some(ct) = default_ct {
            request_headers.push((
                HeaderName::from_static("content-type"),
                HeaderValue::from_static(ct),
            ));
        }
    }

    let strip_on_cross_origin = cross_origin_strip_header_names(req);
    let mut current_url = req.url.clone();
    let mut current_method = req.method.clone();
    let mut hop_allow_loopback = true;
    let mut first_hop_start: Option<Instant> = None;

    for hop in 0usize.. {
        let hop_start = Instant::now();
        let first_start = *first_hop_start.get_or_insert(hop_start);

        let target = match resolve_guarded_http_target(
            &current_url,
            allow_private_hosts,
            hop_allow_loopback,
            deadline,
        ) {
            Ok(t) => t,
            Err(TargetError::Timeout) => {
                return failure_response(req, "timeout", "Request timed out".to_string(), start);
            }
            Err(TargetError::Ssrf(msg)) => {
                return failure_response(req, "network-error", msg, start);
            }
        };

        if hop_allow_loopback
            && (!target.host_is_loopback
                || !target.addrs.iter().all(|addr| is_loopback_ip(addr.ip())))
        {
            hop_allow_loopback = false;
        }

        let lookup_done = Instant::now();
        let Some(remaining) = deadline.checked_duration_since(lookup_done) else {
            return failure_response(req, "timeout", "Request timed out".to_string(), start);
        };

        let marks = Arc::new(Mutex::new(HopMarks {
            start: Some(hop_start),
            lookup_done: Some(lookup_done),
            ..HopMarks::default()
        }));

        let config = Config::builder()
            .proxy(None)
            .accept_encoding("gzip, deflate, br")
            .http_status_as_error(false)
            .max_redirects(0)
            .max_redirects_will_error(false)
            .max_idle_connections(0)
            .timeout_global(Some(remaining))
            .build();
        let connector = ()
            .chain(TimedTcpConnector {
                inner: TcpConnector::default(),
                marks: Arc::clone(&marks),
            })
            .chain(TimedRustlsConnector {
                inner: RustlsConnector::default(),
                marks: Arc::clone(&marks),
            });
        let resolver = PinnedResolver {
            addrs: target.addrs,
        };
        let agent = Agent::with_parts(config, connector, resolver);

        let method = match Method::from_bytes(current_method.as_bytes()) {
            Ok(m) => m,
            Err(err) => {
                return failure_response(req, "network-error", err.to_string(), start);
            }
        };
        let mut builder = Request::builder().method(method).uri(target.url.as_str());
        for (hn, hv) in &request_headers {
            builder = builder.header(hn.clone(), hv.clone());
        }
        let http_res = match &current_body {
            Some(body_text) => match builder.body(body_text.as_bytes()) {
                Ok(r) => agent.run(r),
                Err(err) => return failure_response(req, "network-error", err.to_string(), start),
            },
            // An empty slice sends `Content-Length: 0`; `()` would send a chunked body.
            None if matches!(current_method.as_str(), "POST" | "PUT" | "PATCH") => {
                match builder.body(&[][..]) {
                    Ok(r) => agent.run(r),
                    Err(err) => {
                        return failure_response(req, "network-error", err.to_string(), start);
                    }
                }
            }
            None => match builder.body(()) {
                Ok(r) => agent.run(r),
                Err(err) => return failure_response(req, "network-error", err.to_string(), start),
            },
        };

        let response = match http_res {
            Ok(r) => r,
            Err(err) => {
                let (kind, msg) = map_ureq_error(err, deadline);
                return failure_response(req, kind, msg, start);
            }
        };

        if let Ok(mut m) = marks.lock() {
            m.headers = Some(Instant::now());
        }

        let (parts, body) = response.into_parts();
        let status = parts.status.as_u16();

        let location_header = {
            let locs: Vec<String> = parts
                .headers
                .get_all("location")
                .iter()
                .map(|v| decode_latin1(v.as_bytes()))
                .collect();
            if locs.is_empty() {
                None
            } else {
                Some(locs.join(", "))
            }
        };

        if is_redirect_status(status)
            && let Some(location) = location_header
            && !location.is_empty()
        {
            drop(body);
            if hop >= MAX_REDIRECTS {
                return failure_response(
                    req,
                    "network-error",
                    format!("Exceeded maximum of {MAX_REDIRECTS} redirects"),
                    start,
                );
            }
            if (status == 303 && current_method != "GET" && current_method != "HEAD")
                || ((status == 301 || status == 302) && current_method == "POST")
            {
                current_method = "GET".to_string();
                if current_body.is_some() {
                    current_body = None;
                    request_headers.retain(|(n, _)| n.as_str() != "content-type");
                }
            }
            let next_url = match target.url.join(&location) {
                Ok(u) => u,
                Err(_) => {
                    return failure_response(
                        req,
                        "network-error",
                        "Invalid URL".to_string(),
                        start,
                    );
                }
            };
            if next_url.origin() != target.url.origin() {
                request_headers.retain(|(n, _)| !strip_on_cross_origin.contains(n.as_str()));
            }
            current_url = next_url.to_string();
            continue;
        }

        // Determine Content-Encoding codings (preserving the header itself).
        let codings: Vec<String> = parts
            .headers
            .get_all("content-encoding")
            .iter()
            .flat_map(|v| {
                decode_latin1(v.as_bytes())
                    .split(',')
                    .map(|part| js_trim(part).to_ascii_lowercase())
                    .filter(|c| !c.is_empty() && c != "identity")
                    .collect::<Vec<_>>()
            })
            .collect();

        // Read response body up to MAX_RESPONSE_BODY_BYTES (4 MiB) with bounded compressed wire cap.
        let is_sse = req.transport.as_deref() == Some("sse");
        let max_events = is_sse.then_some(MAX_STREAM_MESSAGES);
        let wire_exceeded = Cell::new(false);
        let wire_cap = if codings.is_empty() {
            usize::MAX
        } else {
            MAX_COMPRESSED_WIRE_BYTES
        };
        let wire = Box::new(WireCap {
            inner: body.into_reader(),
            left: wire_cap,
            exceeded: &wire_exceeded,
        });
        let read = match decode_content_encodings(wire, &codings) {
            Ok(mut reader) => {
                read_capped_stream(&mut reader, MAX_RESPONSE_BODY_BYTES, deadline, max_events)
            }
            Err(err) => Err(classify_read_error(&err, deadline)),
        };
        let (kept, mut total_bytes, mut too_large) = match read {
            Ok(res) => res,
            Err((kind, msg)) => return failure_response(req, kind, msg, start),
        };
        if wire_exceeded.get() {
            total_bytes = total_bytes.max(MAX_RESPONSE_BODY_BYTES + 1);
            too_large = true;
        }

        let done_at = Instant::now();
        if let Ok(mut m) = marks.lock() {
            m.done = Some(done_at);
        }

        let (timing, wire_reason) = match marks.lock() {
            Ok(m) => {
                let timing = if req.transport.as_deref() != Some("sse") {
                    let redirect_ms = duration_ms(first_start, hop_start);
                    compute_hop_timing(&m, hop as u32, redirect_ms)
                } else {
                    None
                };
                (timing, m.status_reason.clone())
            }
            Err(_) => (None, None),
        };

        // Group response headers by lowercase name (sorted, joined by ", ") matching Fetch `Headers.forEach`.
        // Keep each `set-cookie` row separate to match Fetch/undici `Headers.forEach`.
        let mut grouped: BTreeMap<String, Vec<String>> = BTreeMap::new();
        for name in parts.headers.keys() {
            let lower = name.as_str().to_ascii_lowercase();
            let entry = grouped.entry(lower).or_default();
            for val in parts.headers.get_all(name) {
                entry.push(decode_latin1(val.as_bytes()));
            }
        }
        let mut headers = Vec::with_capacity(grouped.len());
        for (name, vals) in grouped {
            if name == "set-cookie" {
                for _ in vals {
                    headers.push(HttpResponseHeader {
                        name: name.clone(),
                        value: REDACTED_SENTINEL.to_string(),
                        redacted: true,
                    });
                }
            } else if is_header_sensitive(&name) {
                headers.push(HttpResponseHeader {
                    name,
                    value: REDACTED_SENTINEL.to_string(),
                    redacted: true,
                });
            } else {
                headers.push(HttpResponseHeader {
                    name,
                    value: vals.join(", "),
                    redacted: false,
                });
            }
        }

        // `TextDecoder` drops one leading byte order mark.
        let kept = kept.strip_prefix(b"\xef\xbb\xbf").unwrap_or(&kept);
        let mut body_text = String::from_utf8_lossy(kept).into_owned();
        if is_sse {
            let (limited, sse_over) = limit_sse_messages(&body_text, MAX_STREAM_MESSAGES);
            body_text = limited;
            if sse_over {
                too_large = true;
            }
        }
        let status_text = wire_reason
            .unwrap_or_else(|| parts.status.canonical_reason().unwrap_or("").to_string());
        let kind = if too_large {
            "too-large"
        } else {
            classify_response_kind(status)
        };

        return HttpResponse {
            kind,
            status,
            status_text,
            url: req.url.clone(),
            final_url: current_url,
            headers,
            body: body_text,
            size_bytes: total_bytes,
            duration_ms: start.elapsed().as_millis() as u64,
            too_large,
            error_message: None,
            timing,
        };
    }

    unreachable!("redirect loop terminates by return")
}

// ---------------------------------------------------------------------------
// Captures & Assertions (`httpWorkspaceCaptures.ts` + `httpWorkspaceAssertions.ts`)
// ---------------------------------------------------------------------------

enum JsonPathHit<'a> {
    Val(&'a JsVal),
    ArrayLen(usize),
}

fn is_canonical_array_index(key: &str) -> bool {
    key == "0"
        || (!key.is_empty() && !key.starts_with('0') && key.bytes().all(|b| b.is_ascii_digit()))
}

fn read_json_path<'a>(root: &'a JsVal, raw_path: &str) -> Option<JsonPathHit<'a>> {
    let normalized = RE_BRACKET_INDEX.replace_all(raw_path, ".$1");
    let keys: Vec<&str> = normalized
        .split('.')
        .map(js_trim)
        .filter(|k| !k.is_empty())
        .collect();
    if keys.is_empty() {
        return None;
    }
    let mut current = root;
    for (idx, key) in keys.iter().enumerate() {
        match current {
            JsVal::Obj(entries) => {
                current = obj_get(entries, key)?;
            }
            JsVal::Arr(items) => {
                if *key == "length" {
                    if idx + 1 == keys.len() {
                        return Some(JsonPathHit::ArrayLen(items.len()));
                    }
                    return None;
                }
                if !is_canonical_array_index(key) {
                    return None;
                }
                let index = key.parse::<usize>().ok()?;
                current = items.get(index)?;
            }
            _ => return None,
        }
    }
    Some(JsonPathHit::Val(current))
}

fn extract_json_path(parsed_body: Option<&JsVal>, raw_path: &str) -> Option<String> {
    let root = parsed_body?;
    match read_json_path(root, raw_path)? {
        JsonPathHit::ArrayLen(len) => Some(len.to_string()),
        JsonPathHit::Val(JsVal::Str(u)) => Some(js_val_to_string(u)),
        JsonPathHit::Val(JsVal::Num(n)) => Some(js_number_to_string(*n)),
        JsonPathHit::Val(JsVal::Bool(b)) => Some(if *b { "true" } else { "false" }.to_string()),
        JsonPathHit::Val(_) => None,
    }
}

fn extract_capture_value(
    resp: &HttpResponse,
    parsed_body: Option<&JsVal>,
    source: &str,
    path: &str,
) -> Option<String> {
    match source {
        "status" => Some(resp.status.to_string()),
        "header" => {
            let target = js_trim(path).to_ascii_lowercase();
            if target.is_empty() {
                return None;
            }
            resp.headers
                .iter()
                .find(|h| h.name.to_ascii_lowercase() == target)
                .map(|h| h.value.clone())
        }
        "body-json" => extract_json_path(parsed_body, path),
        _ => None,
    }
}

fn apply_capture_rules(
    resp: &HttpResponse,
    parsed_body: Option<&JsVal>,
    rules: &[HttpCaptureRule],
) -> Vec<HttpCaptureWrite> {
    let mut writes = Vec::new();
    for rule in rules {
        if !rule.enabled {
            continue;
        }
        let target = js_trim(&rule.target_variable);
        if target.is_empty() {
            continue;
        }
        if let Some(value) = extract_capture_value(resp, parsed_body, &rule.source, &rule.path) {
            writes.push(HttpCaptureWrite {
                target_variable: target.to_string(),
                value,
                rule_source: rule.source.clone(),
                rule_path: rule.path.clone(),
            });
        }
    }
    writes
}

fn evaluate_assertion(
    resp: &HttpResponse,
    parsed_body: Option<&JsVal>,
    assertion: &HttpAssertion,
) -> HttpAssertionResult {
    let actual = if assertion.source == "response-time" {
        Some(resp.duration_ms.to_string())
    } else {
        extract_capture_value(resp, parsed_body, &assertion.source, &assertion.path)
    };
    let expected = js_trim(&assertion.expected);
    let pass = match assertion.comparator.as_str() {
        "exists" => actual.is_some(),
        "not-exists" => actual.is_none(),
        "equals" => actual.as_deref() == Some(expected),
        "not-equals" => actual.as_deref() != Some(expected),
        "contains" => actual.as_deref().is_some_and(|a| a.contains(expected)),
        "less-than" | "greater-than" => {
            let actual_num = actual.as_deref().map_or(f64::NAN, js_coerce_number);
            let expected_num = js_coerce_number(expected);
            if actual_num.is_nan() || expected_num.is_nan() {
                false
            } else if assertion.comparator == "less-than" {
                actual_num < expected_num
            } else {
                actual_num > expected_num
            }
        }
        _ => false,
    };
    HttpAssertionResult {
        id: assertion.id.clone(),
        pass,
        actual,
    }
}

fn run_assertions(
    resp: &HttpResponse,
    parsed_body: Option<&JsVal>,
    assertions: &[HttpAssertion],
) -> Vec<HttpAssertionResult> {
    assertions
        .iter()
        .filter(|a| a.enabled)
        .map(|a| evaluate_assertion(resp, parsed_body, a))
        .collect()
}

fn should_mask_capture(
    target_variable: &str,
    value: &str,
    source: &str,
    source_path: &str,
    secret_variable_keys: &HashSet<String>,
) -> bool {
    if secret_variable_keys.contains(target_variable) {
        return true;
    }
    if looks_secret(target_variable) {
        return true;
    }
    if source == "header" && is_sensitive_http_header_name(source_path) {
        return true;
    }
    looks_secret_value(value)
}

/// A capture not masked by name can still hold a secret: a known value anywhere in
/// it, or exactly what a masked capture holds, however short.
fn scrub_unmasked_captures(
    captures: &mut [HttpRunCaptureOutput],
    secret_values: &[String],
    masked_values: &[String],
) {
    let long_enough =
        |value: &&String| js_trim(value).encode_utf16().count() >= MIN_CAPTURED_SECRET_CHARS;
    let replaced: Vec<String> = secret_values
        .iter()
        .chain(masked_values.iter().filter(long_enough))
        .cloned()
        .collect();
    for capture in captures.iter_mut().filter(|capture| !capture.masked) {
        let trimmed = js_trim(&capture.value);
        let repeats_masked =
            !trimmed.is_empty() && masked_values.iter().any(|value| js_trim(value) == trimmed);
        let scrubbed = if repeats_masked {
            MASKED_CAPTURE.to_string()
        } else {
            mask_secret_values_in_text(&capture.value, &replaced)
        };
        if scrubbed != capture.value {
            capture.value = scrubbed;
            capture.masked = true;
        }
    }
}

fn is_ssrf_blocked_message(msg: Option<&str>) -> bool {
    msg.is_some_and(|m| m.starts_with("Blocked request to "))
}

fn worst_exit_code(codes: &[u8]) -> u8 {
    if codes.contains(&1) {
        1
    } else if codes.contains(&3) {
        3
    } else if codes.contains(&2) {
        2
    } else if codes.contains(&5) {
        5
    } else {
        0
    }
}

fn dedup_strings(items: impl IntoIterator<Item = String>) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for item in items {
        if seen.insert(item.clone()) {
            out.push(item);
        }
    }
    out
}

fn result_to_json(res: &HttpRunFileResult) -> Value {
    let mut map = Map::new();
    map.insert("path".into(), json!(res.path));
    map.insert("ok".into(), json!(res.ok));
    map.insert("exitCode".into(), json!(res.exit_code));
    if let Some(reason) = &res.reason {
        map.insert("reason".into(), json!(reason));
    }
    if let Some(detail) = &res.detail {
        map.insert("detail".into(), json!(detail));
    }
    if let Some(req) = &res.request {
        map.insert("request".into(), request_to_json(req));
    }
    if let Some(resp) = &res.response {
        let mut rmap = Map::new();
        rmap.insert("status".into(), json!(resp.status));
        rmap.insert("statusText".into(), json!(resp.status_text));
        rmap.insert(
            "headers".into(),
            Value::Array(
                resp.headers
                    .iter()
                    .map(|h| json!({ "name": h.name, "value": h.value, "redacted": h.redacted }))
                    .collect(),
            ),
        );
        rmap.insert("body".into(), json!(resp.body));
        rmap.insert("bodyTruncated".into(), json!(resp.body_truncated));
        rmap.insert("bodyBytes".into(), json!(resp.body_bytes));
        rmap.insert("durationMs".into(), json!(resp.duration_ms));
        if let Some(t) = &resp.timing {
            rmap.insert(
                "timing".into(),
                json!({
                    "dnsMs": t.dns_ms,
                    "connectMs": t.connect_ms,
                    "tlsMs": t.tls_ms,
                    "waitingMs": t.waiting_ms,
                    "downloadMs": t.download_ms,
                    "redirects": t.redirects,
                    "redirectMs": t.redirect_ms,
                }),
            );
        }
        map.insert("response".into(), Value::Object(rmap));
    }
    if let Some(assertions) = &res.assertions {
        map.insert(
            "assertions".into(),
            Value::Array(
                assertions
                    .iter()
                    .map(|a| json!({ "id": a.id, "pass": a.pass, "actual": a.actual }))
                    .collect(),
            ),
        );
    }
    if let Some(captures) = &res.captures {
        map.insert(
            "captures".into(),
            Value::Array(
                captures
                    .iter()
                    .map(|c| {
                        json!({
                            "targetVariable": c.target_variable,
                            "value": c.value,
                            "masked": c.masked,
                        })
                    })
                    .collect(),
            ),
        );
    }
    Value::Object(map)
}

// ---------------------------------------------------------------------------
// Top-level command entry point
// ---------------------------------------------------------------------------

pub fn run_http_run_command(args: HttpRunArgs) -> ExitCode {
    let max_body_bytes = args
        .max_body_bytes
        .unwrap_or(DEFAULT_HTTP_RUN_MAX_BODY_BYTES);

    // 1. Load optional exported environment file.
    let mut base_env: Option<HttpEnvironment> = None;
    if let Some(env_file) = &args.env_file {
        let raw_env = match std::fs::read_to_string(env_file) {
            Ok(s) => s,
            Err(err) => {
                let detail = format_read_error(env_file, &err);
                return emit_failure(
                    args.opts,
                    "lingua http run",
                    1,
                    "environment-read-failed",
                    &format!("Failed to read --env \"{env_file}\": {detail}"),
                );
            }
        };
        let Some(parsed_env) = parse_exported_http_environment(&raw_env) else {
            return emit_failure(
                args.opts,
                "lingua http run",
                1,
                "invalid-environment",
                &format!(
                    "Environment file \"{env_file}\" is not a valid Lingua exported environment."
                ),
            );
        };
        base_env = Some(parsed_env);
    }

    // 2. Read requested secret/config variables from process environment.
    let mut var_from_env_rows: Vec<HttpEnvVariable> = Vec::new();
    let mut seen_var_names: HashSet<String> = HashSet::new();
    for name in &args.var_from_env {
        if !seen_var_names.insert(name.clone()) {
            continue;
        }
        let Ok(value) = std::env::var(name) else {
            return emit_failure(
                args.opts,
                "lingua http run",
                1,
                "missing-env-var",
                &format!("Environment variable \"{name}\" requested by --var-from-env is not set."),
            );
        };
        var_from_env_rows.push(HttpEnvVariable {
            id: format!("env:{name}"),
            key: name.clone(),
            value,
            secret: true,
        });
    }

    // 3. Execute each request file independently.
    let mut results: Vec<HttpRunFileResult> = Vec::with_capacity(args.files.len());

    for file_path in &args.files {
        let raw = match std::fs::read_to_string(file_path) {
            Ok(s) => s,
            Err(err) => {
                let detail = format_read_error(file_path, &err);
                results.push(HttpRunFileResult {
                    path: file_path.clone(),
                    ok: false,
                    exit_code: 1,
                    reason: Some("file-read-failed".to_string()),
                    detail: Some(format!("Failed to read \"{file_path}\": {detail}")),
                    request: None,
                    response: None,
                    assertions: None,
                    captures: None,
                });
                continue;
            }
        };

        let base_name = Path::new(file_path)
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or(file_path.as_str());
        let stripped = if base_name.len() >= 5
            && base_name.as_bytes()[base_name.len() - 5..].eq_ignore_ascii_case(b".json")
        {
            &base_name[..base_name.len() - 5]
        } else {
            base_name
        };
        let fallback = if stripped.is_empty() {
            "request"
        } else {
            stripped
        };

        let parsed_req = match parse_project_http_request_full(&raw, fallback) {
            Ok(req) => req,
            Err(ProjectHttpParseError::Invalid(err)) => {
                results.push(HttpRunFileResult {
                    path: file_path.clone(),
                    ok: false,
                    exit_code: 1,
                    reason: Some("invalid-http-request".to_string()),
                    detail: Some(err),
                    request: None,
                    response: None,
                    assertions: None,
                    captures: None,
                });
                continue;
            }
            Err(ProjectHttpParseError::Degraded(dropped)) => {
                results.push(HttpRunFileResult {
                    path: file_path.clone(),
                    ok: false,
                    exit_code: 1,
                    reason: Some("degraded-http-request".to_string()),
                    detail: Some(format!(
                        "HTTP request \"{file_path}\" has invalid optional fields: {}.",
                        dropped.join(", ")
                    )),
                    request: None,
                    response: None,
                    assertions: None,
                    captures: None,
                });
                continue;
            }
        };

        let (env, secret_keys, blank_secret_keys) = build_effective_environment(
            base_env.as_ref(),
            &var_from_env_rows,
            parsed_req.variables.as_deref().unwrap_or(&[]),
        );

        let masked_request = sanitize_request_for_echo(&parsed_req, env.as_ref());
        let unresolved = find_unresolved_variables(&parsed_req, env.as_ref());
        let blank_secrets: Vec<String> = referenced_variables(&parsed_req)
            .into_iter()
            .filter(|k| blank_secret_keys.contains(k))
            .collect();
        let missing = dedup_strings(unresolved.into_iter().chain(blank_secrets));
        if !missing.is_empty() {
            results.push(HttpRunFileResult {
                path: file_path.clone(),
                ok: false,
                exit_code: 1,
                reason: Some("unresolved-variables".to_string()),
                detail: Some(format!(
                    "Unresolved variables: {}. Supply them with --env or --var-from-env.",
                    missing.join(", ")
                )),
                request: Some(masked_request),
                response: None,
                assertions: None,
                captures: None,
            });
            continue;
        }

        let secret_values = dedup_strings(
            collect_secret_resolved_values(env.as_ref())
                .into_iter()
                .chain(collect_request_literal_secrets(&parsed_req)),
        );

        let mut outbound = interpolate_request(&parsed_req, env.as_ref());
        if let Some(timeout_ms) = args.timeout_ms {
            outbound.timeout_ms = Some(timeout_ms as f64);
        }

        let raw_response = execute_http_proxy_request(&outbound, args.allow_private_hosts);

        if raw_response.status == 0 {
            let blocked = raw_response.kind == "network-error"
                && is_ssrf_blocked_message(raw_response.error_message.as_deref());
            let raw_detail = raw_response
                .error_message
                .clone()
                .unwrap_or_else(|| format!("HTTP request failed ({}).", raw_response.kind));
            results.push(HttpRunFileResult {
                path: file_path.clone(),
                ok: false,
                exit_code: if blocked { 3 } else { 2 },
                reason: Some(if blocked {
                    "private-host-blocked".to_string()
                } else {
                    raw_response.kind.to_string()
                }),
                detail: Some(mask_secret_values_in_text(&raw_detail, &secret_values)),
                request: Some(masked_request),
                response: None,
                assertions: None,
                captures: None,
            });
            continue;
        }

        // Evaluate assertions and captures on the RAW response before scrubbing.
        let parsed_body = parse_js_json(&raw_response.body).ok();
        let raw_assertions = run_assertions(
            &raw_response,
            parsed_body.as_ref(),
            parsed_req.assertions.as_deref().unwrap_or(&[]),
        );
        let raw_captures = apply_capture_rules(
            &raw_response,
            parsed_body.as_ref(),
            parsed_req.captures.as_deref().unwrap_or(&[]),
        );

        let mut masked_capture_values: Vec<String> = Vec::new();
        let mut captures: Vec<HttpRunCaptureOutput> = raw_captures
            .into_iter()
            .map(|w| {
                let masked = should_mask_capture(
                    &w.target_variable,
                    &w.value,
                    &w.rule_source,
                    &w.rule_path,
                    &secret_keys,
                );
                if masked && !w.value.is_empty() {
                    masked_capture_values.push(w.value.clone());
                }
                HttpRunCaptureOutput {
                    target_variable: w.target_variable,
                    value: if masked {
                        MASKED_CAPTURE.to_string()
                    } else {
                        w.value
                    },
                    masked,
                }
            })
            .collect();

        scrub_unmasked_captures(&mut captures, &secret_values, &masked_capture_values);
        let all_secret_values =
            dedup_strings(secret_values.into_iter().chain(masked_capture_values));
        let scrubbed_response = mask_secret_values_in_response(&raw_response, &all_secret_values);
        let assertions: Vec<HttpAssertionResult> = raw_assertions
            .into_iter()
            .map(|item| HttpAssertionResult {
                id: item.id,
                pass: item.pass,
                actual: item
                    .actual
                    .map(|a| mask_secret_values_in_text(&a, &all_secret_values)),
            })
            .collect();

        let body_bytes = scrubbed_response
            .size_bytes
            .max(scrubbed_response.body.len());
        let (bounded_text, truncated_by_emit) =
            truncate_utf8(&scrubbed_response.body, max_body_bytes);
        let body_truncated = scrubbed_response.too_large || truncated_by_emit;

        let failed_assertions = assertions.iter().filter(|a| !a.pass).count();
        let has_assertions = !assertions.is_empty();
        let is_http_success = (200..400).contains(&scrubbed_response.status);

        let (file_ok, file_exit_code, reason, detail) = if has_assertions {
            if failed_assertions == 0 {
                (true, 0u8, None, None)
            } else {
                (
                    false,
                    5u8,
                    Some("assertions-failed".to_string()),
                    Some(format!(
                        "{failed_assertions} of {} assertion(s) failed.",
                        assertions.len()
                    )),
                )
            }
        } else if is_http_success {
            (true, 0u8, None, None)
        } else {
            let status_detail = format!(
                "HTTP {} {}",
                scrubbed_response.status, scrubbed_response.status_text
            )
            .trim()
            .to_string();
            (
                false,
                2u8,
                Some("http-error-status".to_string()),
                Some(status_detail),
            )
        };

        results.push(HttpRunFileResult {
            path: file_path.clone(),
            ok: file_ok,
            exit_code: file_exit_code,
            reason,
            detail,
            request: Some(masked_request),
            response: Some(EmittedResponse {
                status: scrubbed_response.status,
                status_text: scrubbed_response.status_text,
                headers: scrubbed_response.headers,
                body: bounded_text,
                body_truncated,
                body_bytes,
                duration_ms: scrubbed_response.duration_ms,
                timing: scrubbed_response.timing,
            }),
            assertions: Some(assertions),
            captures: Some(captures),
        });
    }

    let codes: Vec<u8> = results.iter().map(|r| r.exit_code).collect();
    let exit_code = worst_exit_code(&codes);
    let passed = results.iter().filter(|r| r.ok).count();
    let failed = results.len() - passed;
    let ok = exit_code == 0;

    if args.opts.json {
        let report = json!({
            "ok": ok,
            "summary": {
                "total": results.len(),
                "passed": passed,
                "failed": failed,
            },
            "results": results.iter().map(result_to_json).collect::<Vec<_>>(),
        });
        let body = serde_json::to_string_pretty(&report).unwrap_or_default();
        return match write_stdout_raw(&format!("{body}\n")) {
            Err(ErrorKind::BrokenPipe) => ExitCode::SUCCESS,
            _ => ExitCode::from(exit_code),
        };
    }

    if !args.opts.quiet {
        let mut stdout = std::io::stdout().lock();
        let mut stderr = std::io::stderr().lock();
        for res in &results {
            let safe_path = neutralize_control_characters(&res.path);
            if res.ok
                && let Some(resp) = &res.response
            {
                let assertion_summary = match &res.assertions {
                    Some(a) if !a.is_empty() => {
                        format!(" ({}/{} assertions passed)", a.len(), a.len())
                    }
                    _ => String::new(),
                };
                let pass_tag = render_cli_success(args.opts.color, "PASS");
                let safe_status = neutralize_control_characters(&resp.status_text);
                let line = format!(
                    "{pass_tag} {safe_path} — {} {safe_status} ({} ms){assertion_summary}\n",
                    resp.status, resp.duration_ms
                );
                if let Err(err) = stdout.write_all(line.as_bytes())
                    && err.kind() == ErrorKind::BrokenPipe
                {
                    return ExitCode::SUCCESS;
                }
                if !resp.body.is_empty() {
                    let body_line = format!("{}\n", neutralize_control_characters(&resp.body));
                    if let Err(err) = stdout.write_all(body_line.as_bytes())
                        && err.kind() == ErrorKind::BrokenPipe
                    {
                        return ExitCode::SUCCESS;
                    }
                }
            } else {
                let status_part = match &res.response {
                    Some(resp) => format!(" — HTTP {}", resp.status),
                    None => String::new(),
                };
                let detail_part = match &res.detail {
                    Some(d) if !d.is_empty() => {
                        format!(": {}", neutralize_control_characters(d))
                    }
                    _ => String::new(),
                };
                let fail_tag = render_cli_notice(args.opts.color, "FAIL", false);
                let line = format!("{fail_tag} {safe_path}{status_part}{detail_part}\n");
                if let Err(err) = stderr.write_all(line.as_bytes())
                    && err.kind() == ErrorKind::BrokenPipe
                {
                    return ExitCode::SUCCESS;
                }
            }
        }
    }

    ExitCode::from(exit_code)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn private_and_loopback_ip_classification() {
        assert!(is_private_ipv4(Ipv4Addr::new(169, 254, 169, 254)));
        assert!(is_private_ipv4(Ipv4Addr::new(10, 0, 0, 1)));
        assert!(is_private_ipv4(Ipv4Addr::new(172, 16, 0, 1)));
        assert!(is_private_ipv4(Ipv4Addr::new(192, 168, 1, 1)));
        assert!(is_private_ipv4(Ipv4Addr::new(100, 64, 0, 1)));
        assert!(!is_private_ipv4(Ipv4Addr::new(93, 184, 216, 34)));

        assert!(is_loopback_ip(IpAddr::V4(Ipv4Addr::new(127, 0, 0, 1))));
        assert!(is_loopback_ip(IpAddr::V6(Ipv6Addr::LOCALHOST)));
        assert!(is_loopback_ip(IpAddr::V6(
            "::ffff:127.0.0.1".parse().unwrap()
        )));
        assert!(is_private_ipv6("::ffff:169.254.169.254".parse().unwrap()));
        assert!(!is_private_ipv6("::ffff:93.184.216.34".parse().unwrap()));
        assert!(is_private_ipv6("64:ff9b::10.0.0.1".parse().unwrap()));
        assert!(!is_private_ipv6("64:ff9b::93.184.216.34".parse().unwrap()));
        assert!(is_private_ipv6("64:ff9b:1::1".parse().unwrap()));
        assert!(is_private_ipv6("2001:db8::1".parse().unwrap()));
        assert!(is_private_ipv6("2002:7f00:0001::1".parse().unwrap()));
        assert!(is_private_ipv6("3fff::1".parse().unwrap()));
        assert!(!is_private_ipv6("2606:2800:220:1::1".parse().unwrap()));
    }

    #[test]
    fn json_path_and_js_number_coercion() {
        let parsed = parse_js_json(
            r#"{"data":{"items":[{"id":42},{"id":"abc"}],"big":1e21,"tiny":0.000001,"inf":1e400}}"#,
        )
        .unwrap();
        assert_eq!(
            extract_json_path(Some(&parsed), "data.items[0].id").as_deref(),
            Some("42")
        );
        assert_eq!(
            extract_json_path(Some(&parsed), "data.items.1.id").as_deref(),
            Some("abc")
        );
        assert_eq!(extract_json_path(Some(&parsed), "data.items.01.id"), None);
        assert_eq!(extract_json_path(Some(&parsed), "data.items.+0.id"), None);
        assert_eq!(
            extract_json_path(Some(&parsed), "data.items.length").as_deref(),
            Some("2")
        );
        assert_eq!(
            extract_json_path(Some(&parsed), "data.big").as_deref(),
            Some("1e+21")
        );
        assert_eq!(
            extract_json_path(Some(&parsed), "data.tiny").as_deref(),
            Some("0.000001")
        );
        assert_eq!(
            extract_json_path(Some(&parsed), "data.inf").as_deref(),
            Some("Infinity")
        );
        assert_eq!(js_coerce_number("  "), 0.0);
        assert_eq!(js_coerce_number("0x10"), 16.0);
        assert!(js_coerce_number("0x100000000000000000000000000000000") > 100.0);
        assert!(js_coerce_number("not-a-num").is_nan());
    }

    #[test]
    fn wire_status_line_and_sse_limit_and_userinfo_rejection() {
        assert_eq!(
            parse_wire_status_reason(b"HTTP/1.1 418 Custom Teapot\r\nContent-Length: 0\r\n\r\n")
                .as_deref(),
            Some("Custom Teapot")
        );
        assert_eq!(
            parse_wire_status_reason(b"HTTP/1.1 404 \r\n\r\n").as_deref(),
            Some("")
        );
        assert_eq!(
            parse_wire_status_reason(
                b"HTTP/1.1 100 Continue\r\n\r\nHTTP/1.1 201 Created Custom\r\n\r\n"
            )
            .as_deref(),
            Some("Created Custom")
        );
        let sse = "data: x\n\n".repeat(1005);
        let (limited, over) = limit_sse_messages(&sse, MAX_STREAM_MESSAGES);
        assert!(over);
        assert_eq!(limited, "data: x\n\n".repeat(1000));

        let err = resolve_guarded_http_target(
            "http://alice:secret@127.0.0.1:8080/echo",
            true,
            true,
            Instant::now() + Duration::from_secs(5),
        );
        assert!(matches!(err, Err(TargetError::Ssrf(_))));
    }

    #[test]
    fn single_pass_interpolation_and_url_redaction() {
        let mut lookup = HashMap::new();
        lookup.insert("a".to_string(), "{{b}}".to_string());
        lookup.insert("b".to_string(), "SECRET".to_string());
        assert_eq!(interpolate_string("{{ a }}", &lookup), "{{b}}");
        assert_eq!(
            redact_url_secrets_for_share("https://u:p@api.test/v1?api_key=abc&page=2#frag"),
            "https://api.test/v1?api_key=&page=2#frag"
        );
    }
}
