//! Pure Rust port of `lingua repro pack|review|run`:
//! - `src/cli/commands/repro.ts`
//! - `src/cli/runtime/containment.ts`
//! - `src/cli/runtime/seatbelt.ts`
//! - `src/cli/runtime/reproStaging.ts`
//! - `src/shared/reproEnvelope.ts`
//! - `src/shared/reproReceipt.ts`
//! - `src/shared/capsuleWorkspace.ts` (path & file validation)
//! - `src/shared/ai/explainError.ts` (`redactSecretsFromCode`)

use std::collections::{HashMap, HashSet};
use std::fs;
#[cfg(target_os = "macos")]
use std::fs::OpenOptions;
use std::io::{ErrorKind, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, ExitCode, Stdio};
use std::sync::{LazyLock, mpsc};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use regex::Regex;
use serde_json::{Map, Number, Value, json};
use sha2::{Digest, Sha256};
use unicode_normalization::UnicodeNormalization;

use crate::cli::capsule_parse::{ParseOutcome, load_capsule, parse_run_capsule};
use crate::cli::cli_io::{
    OutputOpts, emit_failure, emit_failure_with_json_extra, finish_stdout,
    neutralize_control_characters, render_cli_notice, resolve_node_path, write_stdout_raw,
};
use crate::cli::js_runner::build_cli_runtime_env;
#[cfg(target_os = "macos")]
use crate::cli::js_runner::{JsExecResult, execute_cli_plan};
use crate::cli::project_check::looks_secret;
use crate::cli::runtime_targets::find_executable_on_path_in_cwd;
#[cfg(target_os = "macos")]
use crate::cli::runtime_targets::{CliExecutionPlan, CliExecutionStep, StepKind};
use crate::cli::utility_adapters_extra::parse_js_date_string;
use crate::cli::utility_engine::js_trim;

const CLI_VERSION: &str = env!("LINGUA_CLI_VERSION");
const DEFAULT_NODE_MAJOR: &str = env!("LINGUA_DEFAULT_NODE_MAJOR");
const MAX_STREAM_BYTES: usize = 256 * 1024;

const CLI_OUTPUT_TRUNCATION_MARKER: &str = "\n[output truncated by Lingua CLI]\n";
const CLI_OUTPUT_PAYLOAD_BYTES: usize = 1024 * 1024 - CLI_OUTPUT_TRUNCATION_MARKER.len();
const MAX_CAPSULE_BYTES: usize = 4 * 1024 * 1024;
const MAX_CAPSULE_WORKSPACE_FILES: usize = 24;
const MAX_CAPSULE_WORKSPACE_FILE_BYTES: usize = 256 * 1024;
const MAX_CAPSULE_WORKSPACE_TOTAL_FILE_BYTES: usize = 2 * 1024 * 1024;
const MAX_REPRO_ENVELOPE_BYTES: usize = 6 * 1024 * 1024;
const MAX_CAPSULE_WORKSPACE_PATH_BYTES: usize = 240;

const REPRO_ENVELOPE_KIND: &str = "lingua-repro-envelope";
const REPRO_RECEIPT_KIND: &str = "lingua-repro-receipt";

const REPRO_NODE_MAJOR_MIN: u64 = 18;
const REPRO_NODE_MAJOR_MAX: u64 = 99;

const REPRO_CONTROLS: &[&str] = &[
    "filesystem-isolation",
    "network-deny",
    "process-containment",
    "wall-clock-limit",
    "output-limit",
    "process-limit",
    "memory-limit",
    "disk-limit",
    "denial-evidence",
];

const ENVELOPE_KEYS: &[&str] = &[
    "kind",
    "version",
    "createdAt",
    "entry",
    "runtime",
    "capsule",
    "files",
    "request",
    "privacy",
];

#[cfg(target_os = "macos")]
const SANDBOX_EXEC: &str = "/usr/bin/sandbox-exec";

#[cfg(target_os = "macos")]
const SYSTEM_READ_SUBPATHS: &[&str] = &[
    "/usr/lib",
    "/System/Library",
    "/System/Volumes/Preboot/Cryptexes/OS",
    "/private/var/db/dyld",
];

#[cfg(target_os = "macos")]
const DEVICE_READ_LITERALS: &[&str] = &["/dev/null", "/dev/random", "/dev/urandom"];

#[cfg(target_os = "macos")]
const METADATA_DENIED_SUBPATHS: &[&str] = &["/Users", "/Volumes"];

static RE_HASH: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[a-f0-9]{64}$").expect("static regex"));

static RE_ENTRY_EXT: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\.(?:mjs|cjs)$").expect("static regex"));

static RE_LANGUAGE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[a-z][a-z0-9-]{0,31}$").expect("static regex"));

static RE_WIN_DRIVE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)^[a-z]:[\\/]").expect("static regex"));

static RE_SHELL_SAFE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[A-Za-z0-9_@%+=:,./-]+$").expect("static regex"));

static RE_NODE_VERSION: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[0-9]+\.[0-9]+\.[0-9]+$").expect("static regex"));

static RE_SECRET_ASSIGN: LazyLock<regress::Regex> = LazyLock::new(|| {
    regress::Regex::new(
        r#"^(\s*(?:const |let |var |export\s+(?:const |let |var )?)?)([A-Za-z_$][\w$.]*)(\s*[:=]\s*)(["'])(.*?)\4"#,
    )
    .expect("static JS regex")
});

static RE_BEARER_TOKEN: LazyLock<regress::Regex> = LazyLock::new(|| {
    regress::Regex::new(r"Bearer\s+[A-Za-z0-9._~+/-]{16,}=*").expect("static JS regex")
});

static RE_TOKEN_PATTERNS: LazyLock<Vec<Regex>> = LazyLock::new(|| {
    vec![
        Regex::new(r"sk-[A-Za-z0-9_-]{16,}").expect("static regex"),
        Regex::new(r"sk-ant-[A-Za-z0-9_-]{16,}").expect("static regex"),
        Regex::new(r"ghp_[A-Za-z0-9]{20,}").expect("static regex"),
        Regex::new(r"gho_[A-Za-z0-9]{20,}").expect("static regex"),
        Regex::new(r"xox[baprs]-[A-Za-z0-9-]{10,}").expect("static regex"),
        Regex::new(r"AKIA[0-9A-Z]{16}").expect("static regex"),
        Regex::new(r"AIza[0-9A-Za-z_-]{30,}").expect("static regex"),
        Regex::new(r"eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}")
            .expect("static regex"),
        Regex::new(r"(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}").expect("static regex"),
        Regex::new(r"github_pat_[A-Za-z0-9_]{20,}").expect("static regex"),
        Regex::new(r"gh[sur]_[A-Za-z0-9]{20,}").expect("static regex"),
        Regex::new(r"(?s)-----BEGIN [A-Z ]*PRIVATE KEY-----.*?-----END [A-Z ]*PRIVATE KEY-----")
            .expect("static regex"),
    ]
});

const REDACT_DENY_SUBSTRINGS: &[&str] = &[
    "content",
    "code",
    "source",
    "snippet",
    "file",
    "path",
    "apikey",
    "api_key",
    "secret",
    "credential",
    "authorization",
    "privatekey",
    "private_key",
    "accesskey",
    "access_key",
    "licensekey",
    "license_key",
    "token",
    "password",
    "email",
    "name",
    "project",
];

// ---------------------------------------------------------------------------
// Public CLI argument structs
// ---------------------------------------------------------------------------

pub struct ReproPackArgs {
    pub capsule_path: String,
    pub entry: String,
    pub files: Vec<String>,
    pub root: Option<String>,
    pub node_major: Option<u64>,
    pub opts: OutputOpts,
}

pub struct ReproReviewArgs {
    pub envelope_path: String,
    pub opts: OutputOpts,
}

pub struct ReproRunArgs {
    pub envelope_path: String,
    pub approve: String,
    pub opts: OutputOpts,
}

// ---------------------------------------------------------------------------
// Utility & host helpers
// ---------------------------------------------------------------------------

fn sha256_hex(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let digest = Sha256::digest(bytes);
    let mut out = String::with_capacity(64);
    for &b in digest.as_slice() {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0f) as usize] as char);
    }
    out
}

fn system_time_iso(time: SystemTime) -> String {
    let dur = time.duration_since(UNIX_EPOCH).unwrap_or_default();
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

fn node_platform() -> &'static str {
    match std::env::consts::OS {
        "macos" => "darwin",
        "windows" => "win32",
        other => other,
    }
}

fn node_arch() -> &'static str {
    match std::env::consts::ARCH {
        "aarch64" => "arm64",
        "x86_64" => "x64",
        "x86" => "ia32",
        other => other,
    }
}

fn host_label() -> String {
    format!("{} {}", node_platform(), node_arch())
}

#[cfg(unix)]
fn os_release() -> String {
    // SAFETY: `libc::uname` writes into a valid zeroed `utsname` struct.
    unsafe {
        let mut uts: libc::utsname = std::mem::zeroed();
        if libc::uname(&mut uts) == 0 {
            let cstr = std::ffi::CStr::from_ptr(uts.release.as_ptr());
            if let Ok(s) = cstr.to_str()
                && !s.is_empty()
            {
                return s.to_string();
            }
        }
    }
    "unknown".to_string()
}

#[cfg(not(unix))]
fn os_release() -> String {
    "unknown".to_string()
}

fn shell_quote(value: &str) -> String {
    if RE_SHELL_SAFE.is_match(value) {
        value.to_string()
    } else {
        format!("'{}'", value.replace('\'', "'\\''"))
    }
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= std::hint::black_box(x ^ y);
    }
    std::hint::black_box(diff) == 0
}

fn read_failure_reason(err: &std::io::Error) -> &'static str {
    if err.kind() == ErrorKind::NotFound {
        "file-not-found"
    } else {
        "read-failed"
    }
}

fn format_fs_error(path: &str, op: &str, err: &std::io::Error) -> String {
    match err.kind() {
        ErrorKind::NotFound => format!("ENOENT: no such file or directory, {op} '{path}'"),
        ErrorKind::PermissionDenied => format!("EACCES: permission denied, {op} '{path}'"),
        ErrorKind::IsADirectory => "EISDIR: illegal operation on a directory, read".to_string(),
        ErrorKind::NotADirectory => format!("ENOTDIR: not a directory, {op} '{path}'"),
        _ => err.to_string(),
    }
}

fn language_for_path(file_path: &str) -> &'static str {
    let ext = Path::new(file_path)
        .extension()
        .and_then(|s| s.to_str())
        .map(|s| s.to_ascii_lowercase());
    match ext.as_deref() {
        Some("mjs" | "cjs" | "js") => "javascript",
        Some("json") => "json",
        _ => "plaintext",
    }
}

fn contains_control_character(value: &str) -> bool {
    value.chars().any(|c| {
        let code = u32::from(c);
        code <= 0x1f || code == 0x7f
    })
}

fn normalize_capsule_workspace_path(raw: &str) -> Option<String> {
    let value = js_trim(raw);
    if value.is_empty()
        || value.starts_with('/')
        || value.starts_with('\\')
        || RE_WIN_DRIVE.is_match(value)
        || value.contains('\\')
        || contains_control_character(value)
        || value.len() > MAX_CAPSULE_WORKSPACE_PATH_BYTES
    {
        return None;
    }
    let parts: Vec<&str> = value.split('/').collect();
    if parts
        .iter()
        .any(|p| p.is_empty() || *p == "." || *p == "..")
    {
        return None;
    }
    Some(parts.join("/"))
}

fn is_nfc(path: &str) -> bool {
    path.nfc().collect::<String>() == path
}

fn collision_key(path: &str) -> String {
    path.to_uppercase().to_lowercase()
}

fn cmp_utf16(a: &str, b: &str) -> std::cmp::Ordering {
    a.encode_utf16().cmp(b.encode_utf16())
}

fn is_valid_iso_date(raw: &str) -> bool {
    parse_js_date_string(raw).is_some_and(f64::is_finite)
}

fn redact_secrets_from_code_count(code: &str) -> usize {
    let mut redacted_count = 0usize;
    let lines: Vec<String> = code
        .split('\n')
        .map(|raw_line| raw_line.strip_suffix('\r').unwrap_or(raw_line))
        .map(|line| {
            if let Some(m) = RE_SECRET_ASSIGN.find(line) {
                let g1 = m.group(1).map(|r| &line[r]).unwrap_or("");
                let g2 = m.group(2).map(|r| &line[r]).unwrap_or("");
                let g3 = m.group(3).map(|r| &line[r]).unwrap_or("");
                let g4 = m.group(4).map(|r| &line[r]).unwrap_or("");
                let g5 = m.group(5).map(|r| &line[r]).unwrap_or("");
                if looks_secret(g2) && !g5.is_empty() {
                    redacted_count += 1;
                    return format!("{g1}{g2}{g3}{g4}<redacted>{g4}");
                }
            }
            line.to_string()
        })
        .collect();

    let mut out = lines.join("\n");
    // Apply the first 11 patterns before Bearer (exact `TOKEN_PATTERNS` order), then Bearer via JS regex, then PEM block.
    for pat in &RE_TOKEN_PATTERNS[..11] {
        let mut count_here = 0usize;
        let replaced = pat.replace_all(&out, |_: &regex::Captures<'_>| {
            count_here += 1;
            "<redacted>"
        });
        if count_here > 0 {
            redacted_count += count_here;
            out = replaced.into_owned();
        }
    }
    {
        let mut rebuilt = String::with_capacity(out.len());
        let mut last = 0usize;
        let mut count_here = 0usize;
        for m in RE_BEARER_TOKEN.find_iter(&out) {
            rebuilt.push_str(&out[last..m.start()]);
            rebuilt.push_str("<redacted>");
            last = m.end();
            count_here += 1;
        }
        if count_here > 0 {
            rebuilt.push_str(&out[last..]);
            out = rebuilt;
            redacted_count += count_here;
        }
    }
    {
        let mut count_here = 0usize;
        let replaced = RE_TOKEN_PATTERNS[11].replace_all(&out, |_: &regex::Captures<'_>| {
            count_here += 1;
            "<redacted>"
        });
        if count_here > 0 {
            redacted_count += count_here;
            let _ = replaced;
        }
    }
    redacted_count
}

fn count_obvious_secrets(capsule: &Value, files: &[EnvelopeFile]) -> usize {
    let mut total =
        redact_secrets_from_code_count(capsule["source"]["content"].as_str().unwrap_or(""));
    for f in files {
        total += redact_secrets_from_code_count(&f.content);
    }
    total
}

fn truncate_utf8_exact(input: &str, max_bytes: usize) -> String {
    let bytes = input.as_bytes();
    if bytes.len() <= max_bytes {
        return input.to_string();
    }
    let mut end = max_bytes;
    while end > 0 && (bytes[end] & 0xc0) == 0x80 {
        end -= 1;
    }
    input[..end].to_string()
}

// ---------------------------------------------------------------------------
// Policy helpers (backed by `repropolicy-rs`)
// ---------------------------------------------------------------------------

fn default_repro_request() -> Value {
    json!({
        "filesystem": {
            "inputs": "read-only",
            "scratch": "read-write",
            "output": "read-write",
        },
        "network": "deny",
        "limits": {
            "wallClockMs": 30_000,
            "outputBytes": CLI_OUTPUT_PAYLOAD_BYTES,
            "processes": 1,
            "memoryBytes": null,
            "diskBytes": null,
        },
        "evidence": {
            "denials": "if-available",
        },
    })
}

fn required_repro_controls(policy: &Value) -> Vec<&'static str> {
    REPRO_CONTROLS
        .iter()
        .copied()
        .filter(|&control| match control {
            "memory-limit" => !policy["limits"]["memoryBytes"].is_null(),
            "disk-limit" => !policy["limits"]["diskBytes"].is_null(),
            "denial-evidence" => policy["evidence"]["denials"].as_str() == Some("required"),
            _ => true,
        })
        .collect()
}

fn canonical_repro_policy(policy: &Value) -> Value {
    json!({
        "filesystem": {
            "inputs": policy["filesystem"]["inputs"],
            "scratch": policy["filesystem"]["scratch"],
            "output": policy["filesystem"]["output"],
        },
        "network": policy["network"],
        "limits": {
            "wallClockMs": policy["limits"]["wallClockMs"],
            "outputBytes": policy["limits"]["outputBytes"],
            "processes": policy["limits"]["processes"],
            "memoryBytes": policy["limits"]["memoryBytes"],
            "diskBytes": policy["limits"]["diskBytes"],
        },
        "evidence": {
            "denials": policy["evidence"]["denials"],
        },
    })
}

fn compute_repro_policy_digest(policy: &Value) -> String {
    let canonical = serde_json::to_string(&canonical_repro_policy(policy)).unwrap_or_default();
    sha256_hex(canonical.as_bytes())
}

#[derive(Clone)]
struct BackendIdentity {
    id: String,
    version: String,
}

#[derive(Clone)]
struct BackendProbe {
    backend: BackendIdentity,
    controls: HashMap<&'static str, &'static str>,
    ambient_grants: Vec<String>,
}

#[derive(Clone)]
struct ControlStatus {
    control: &'static str,
    support: &'static str,
    required: bool,
}

#[derive(Clone)]
struct EffectivePolicy {
    approved: Value,
    backend: BackendIdentity,
    controls: Vec<ControlStatus>,
    ambient_grants: Vec<String>,
}

fn resolve_repro_effective_policy(
    approved: &Value,
    probe: &BackendProbe,
) -> (
    Option<EffectivePolicy>,
    Vec<ControlStatus>,
    Vec<&'static str>,
) {
    let required_set: HashSet<&str> = required_repro_controls(approved).into_iter().collect();
    let controls: Vec<ControlStatus> = REPRO_CONTROLS
        .iter()
        .map(|&control| ControlStatus {
            control,
            support: probe
                .controls
                .get(control)
                .copied()
                .unwrap_or("unsupported"),
            required: required_set.contains(control),
        })
        .collect();
    let missing: Vec<&'static str> = controls
        .iter()
        .filter(|s| s.required && s.support != "enforced")
        .map(|s| s.control)
        .collect();
    if !missing.is_empty() {
        return (None, controls, missing);
    }
    let eff = EffectivePolicy {
        approved: approved.clone(),
        backend: probe.backend.clone(),
        controls: controls.clone(),
        ambient_grants: probe.ambient_grants.clone(),
    };
    (Some(eff), controls, Vec::new())
}

#[cfg(target_os = "macos")]
fn compute_repro_effective_policy_digest(eff: &EffectivePolicy) -> String {
    let mut grants = eff.ambient_grants.clone();
    grants.sort_by(|a, b| cmp_utf16(a, b));
    let payload = json!({
        "approved": canonical_repro_policy(&eff.approved),
        "backend": { "id": eff.backend.id, "version": eff.backend.version },
        "controls": eff.controls.iter().map(|c| json!({
            "control": c.control,
            "support": c.support,
            "required": c.required,
        })).collect::<Vec<_>>(),
        "ambientGrants": grants,
    });
    let s = serde_json::to_string(&payload).unwrap_or_default();
    sha256_hex(s.as_bytes())
}

// ---------------------------------------------------------------------------
// Envelope model, builder, parser & content digest (`reproEnvelope.ts`)
// ---------------------------------------------------------------------------

#[derive(Clone)]
struct EnvelopeFile {
    path: String,
    language: String,
    content: String,
    content_hash: String,
}

#[derive(Clone)]
struct ReproEnvelope {
    created_at: String,
    entry: String,
    runtime_major: u64,
    capsule: Value,
    files: Vec<EnvelopeFile>,
    request: Value,
    obvious_secrets_detected: usize,
}

#[derive(Debug)]
struct Reject {
    reason: &'static str,
    detail: Option<String>,
}

fn reject(reason: &'static str, detail: impl Into<String>) -> Reject {
    Reject {
        reason,
        detail: Some(detail.into()),
    }
}

fn reject_plain(reason: &'static str) -> Reject {
    Reject {
        reason,
        detail: None,
    }
}

fn validate_files_inputs(files: &[EnvelopeFile]) -> Result<Vec<EnvelopeFile>, Reject> {
    for f in files {
        if !is_nfc(&f.path) {
            return Err(reject("invalid-path", f.path.clone()));
        }
    }
    if files.is_empty() {
        return Ok(Vec::new());
    }
    if files.len() > MAX_CAPSULE_WORKSPACE_FILES {
        return Err(reject("too-many-files", format!("files={}", files.len())));
    }
    let mut seen_lower: HashSet<String> = HashSet::new();
    let mut seen_folded: HashSet<String> = HashSet::new();
    let mut total_bytes: usize = 0;
    let mut normalized = Vec::with_capacity(files.len());
    for f in files {
        let Some(norm_path) = normalize_capsule_workspace_path(&f.path) else {
            return Err(reject("invalid-path", f.path.clone()));
        };
        if !RE_LANGUAGE.is_match(&f.language) {
            return Err(reject("invalid-shape", norm_path));
        }
        let lower = norm_path.to_lowercase();
        if !seen_lower.insert(lower) {
            return Err(reject("duplicate-path", norm_path));
        }
        let bytes = f.content.len();
        if bytes > MAX_CAPSULE_WORKSPACE_FILE_BYTES {
            return Err(reject("file-too-large", norm_path));
        }
        total_bytes += bytes;
        if total_bytes > MAX_CAPSULE_WORKSPACE_TOTAL_FILE_BYTES {
            return Err(reject("files-too-large", format!("bytes={total_bytes}")));
        }
        normalized.push(EnvelopeFile {
            path: norm_path,
            language: f.language.clone(),
            content: f.content.clone(),
            content_hash: f.content_hash.clone(),
        });
    }
    for f in &normalized {
        let key = collision_key(&f.path);
        if !seen_folded.insert(key) {
            return Err(reject("duplicate-path", f.path.clone()));
        }
    }
    Ok(normalized)
}

fn validate_entry(raw: &str, files: &[EnvelopeFile]) -> Option<String> {
    let norm = normalize_capsule_workspace_path(raw)?;
    if norm != raw || !is_nfc(&norm) || !RE_ENTRY_EXT.is_match(&norm) {
        return None;
    }
    let key = collision_key(&norm);
    if files.iter().any(|f| collision_key(&f.path) == key) {
        return None;
    }
    Some(norm)
}

fn sanitize_run_capsule_json(mut capsule: Value) -> Value {
    let mut omitted: Vec<String> = Vec::new();
    if let Some(result) = capsule.get_mut("result").and_then(Value::as_object_mut) {
        if let Some(stdout) = result.get("stdout").and_then(Value::as_str)
            && stdout.len() > MAX_STREAM_BYTES
        {
            let clipped = truncate_utf8_exact(stdout, MAX_STREAM_BYTES);
            result.insert("stdout".to_string(), Value::String(clipped));
            omitted.push("result.stdout".to_string());
        }
        if let Some(stderr) = result.get("stderr").and_then(Value::as_str)
            && stderr.len() > MAX_STREAM_BYTES
        {
            let clipped = truncate_utf8_exact(stderr, MAX_STREAM_BYTES);
            result.insert("stderr".to_string(), Value::String(clipped));
            omitted.push("result.stderr".to_string());
        }
    }

    if let Some(env) = capsule
        .get_mut("environment")
        .and_then(Value::as_object_mut)
        && let Some(dep_summary) = env.get("dependencySummary").cloned()
        && !dep_summary.is_null()
    {
        if let Some(rec) = dep_summary.as_object() {
            let mut surviving = Map::new();
            let mut dropped_any = false;
            for (k, v) in rec {
                let lower = k.to_lowercase();
                let key_sensitive = REDACT_DENY_SUBSTRINGS.iter().any(|d| lower.contains(d));
                let val_sensitive =
                    !(v.is_null() || v.is_string() || v.is_number() || v.is_boolean());
                if key_sensitive || val_sensitive {
                    dropped_any = true;
                } else {
                    surviving.insert(k.clone(), v.clone());
                }
            }
            env.insert("dependencySummary".to_string(), Value::Object(surviving));
            if dropped_any {
                omitted.push("environment.dependencySummary".to_string());
            }
        } else {
            env.remove("dependencySummary");
            omitted.push("environment.dependencySummary".to_string());
        }
    }

    if let Some(privacy) = capsule.get_mut("privacy").and_then(Value::as_object_mut) {
        let mut seen: HashSet<String> = HashSet::new();
        let mut merged: Vec<Value> = Vec::new();
        if let Some(existing) = privacy.get("omittedFields").and_then(Value::as_array) {
            for item in existing {
                if let Some(s) = item.as_str()
                    && seen.insert(s.to_string())
                {
                    merged.push(Value::String(s.to_string()));
                }
            }
        }
        for field in omitted {
            if seen.insert(field.clone()) {
                merged.push(Value::String(field));
            }
        }
        privacy.insert("omittedFields".to_string(), Value::Array(merged));
    }

    capsule
}

fn validate_capsule_for_repro(raw: &Value) -> Result<Value, Reject> {
    let json_str =
        serde_json::to_string(raw).map_err(|_| reject("invalid-capsule", "not serializable"))?;
    if json_str.len() > MAX_CAPSULE_BYTES {
        return Err(reject("invalid-capsule", "oversized"));
    }
    let parsed = match parse_run_capsule(&json_str) {
        ParseOutcome::Valid(v) => v,
        ParseOutcome::Rejected { reason, .. } => {
            return Err(reject("invalid-capsule", reason));
        }
    };
    let lang = parsed["tab"]["language"].as_str().unwrap_or("");
    if lang != "javascript" {
        return Err(reject("unsupported-language", lang));
    }
    Ok(sanitize_run_capsule_json(parsed))
}

fn validate_runtime_major(major: u64) -> Result<u64, Reject> {
    if (REPRO_NODE_MAJOR_MIN..=REPRO_NODE_MAJOR_MAX).contains(&major) {
        Ok(major)
    } else {
        Err(reject_plain("unsupported-runtime"))
    }
}

fn parse_policy_limit_u64(val: &Value, min: u64, max: u64) -> Option<u64> {
    let f = val.as_f64()?;
    if !f.is_finite() || f.fract() != 0.0 || f < min as f64 || f > max as f64 {
        return None;
    }
    Some(f as u64)
}

/// Validates untrusted JSON policy directly without NAPI wire-marker unwrapping,
/// normalizing float-encoded integer limits (e.g. `33554432.0`) to canonical JSON integers.
fn parse_repro_policy_checked(raw: &Value) -> Result<Value, Reject> {
    let fail = |reason: &str, detail: &str| reject("invalid-policy", format!("{reason}:{detail}"));
    let Some(obj) = raw.as_object() else {
        return Err(fail("invalid-shape", "policy"));
    };
    const TOP_KEYS: &[&str] = &["filesystem", "network", "limits", "evidence"];
    if let Some(unknown) = find_unknown_in_map(obj, TOP_KEYS) {
        return Err(fail("unknown-key", unknown));
    }
    for &key in TOP_KEYS {
        if !obj.contains_key(key) {
            return Err(fail("invalid-shape", key));
        }
    }

    let Some(fs_obj) = obj.get("filesystem").and_then(Value::as_object) else {
        return Err(fail("invalid-shape", "filesystem"));
    };
    const FS_KEYS: &[&str] = &["inputs", "scratch", "output"];
    if let Some(unknown) = find_unknown_in_map(fs_obj, FS_KEYS) {
        return Err(fail("unknown-key", &format!("filesystem.{unknown}")));
    }
    for &key in FS_KEYS {
        if !fs_obj.contains_key(key) {
            return Err(fail("invalid-shape", &format!("filesystem.{key}")));
        }
    }
    if fs_obj.get("inputs").and_then(Value::as_str) != Some("read-only") {
        return Err(fail("unsupported-value", "filesystem.inputs"));
    }
    let Some(scratch) = fs_obj
        .get("scratch")
        .and_then(Value::as_str)
        .filter(|s| matches!(*s, "none" | "read-write"))
    else {
        return Err(fail("unsupported-value", "filesystem.scratch"));
    };
    let Some(output) = fs_obj
        .get("output")
        .and_then(Value::as_str)
        .filter(|s| matches!(*s, "none" | "read-write"))
    else {
        return Err(fail("unsupported-value", "filesystem.output"));
    };

    if obj.get("network").and_then(Value::as_str) != Some("deny") {
        return Err(fail("unsupported-value", "network"));
    }

    let Some(lim_obj) = obj.get("limits").and_then(Value::as_object) else {
        return Err(fail("invalid-shape", "limits"));
    };
    const LIMIT_KEYS: &[&str] = &[
        "wallClockMs",
        "outputBytes",
        "processes",
        "memoryBytes",
        "diskBytes",
    ];
    if let Some(unknown) = find_unknown_in_map(lim_obj, LIMIT_KEYS) {
        return Err(fail("unknown-key", &format!("limits.{unknown}")));
    }
    for &key in LIMIT_KEYS {
        if !lim_obj.contains_key(key) {
            return Err(fail("invalid-shape", &format!("limits.{key}")));
        }
    }
    const MIB: u64 = 1024 * 1024;
    let wall_clock_ms = parse_policy_limit_u64(&lim_obj["wallClockMs"], 100, 300_000)
        .ok_or_else(|| fail("limit-out-of-range", "limits.wallClockMs"))?;
    let output_bytes =
        parse_policy_limit_u64(&lim_obj["outputBytes"], 1, CLI_OUTPUT_PAYLOAD_BYTES as u64)
            .ok_or_else(|| fail("limit-out-of-range", "limits.outputBytes"))?;
    let processes = parse_policy_limit_u64(&lim_obj["processes"], 1, 16)
        .ok_or_else(|| fail("limit-out-of-range", "limits.processes"))?;
    let memory_bytes: Value = if lim_obj["memoryBytes"].is_null() {
        Value::Null
    } else {
        let n = parse_policy_limit_u64(&lim_obj["memoryBytes"], 32 * MIB, 8 * 1024 * MIB)
            .ok_or_else(|| fail("limit-out-of-range", "limits.memoryBytes"))?;
        Value::Number(Number::from(n))
    };
    let disk_bytes: Value = if lim_obj["diskBytes"].is_null() {
        Value::Null
    } else {
        let n = parse_policy_limit_u64(&lim_obj["diskBytes"], MIB, 1024 * MIB)
            .ok_or_else(|| fail("limit-out-of-range", "limits.diskBytes"))?;
        Value::Number(Number::from(n))
    };

    let Some(ev_obj) = obj.get("evidence").and_then(Value::as_object) else {
        return Err(fail("invalid-shape", "evidence"));
    };
    if let Some(unknown) = find_unknown_in_map(ev_obj, &["denials"]) {
        return Err(fail("unknown-key", &format!("evidence.{unknown}")));
    }
    if !ev_obj.contains_key("denials") {
        return Err(fail("invalid-shape", "evidence.denials"));
    }
    let Some(denials) = ev_obj
        .get("denials")
        .and_then(Value::as_str)
        .filter(|s| matches!(*s, "required" | "if-available"))
    else {
        return Err(fail("unsupported-value", "evidence.denials"));
    };

    Ok(json!({
        "filesystem": {
            "inputs": "read-only",
            "scratch": scratch,
            "output": output,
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

fn envelope_to_json(env: &ReproEnvelope) -> Value {
    json!({
        "kind": REPRO_ENVELOPE_KIND,
        "version": 1,
        "createdAt": env.created_at,
        "entry": env.entry,
        "runtime": { "name": "node", "major": env.runtime_major },
        "capsule": env.capsule,
        "files": env.files.iter().map(|f| json!({
            "path": f.path,
            "language": f.language,
            "content": f.content,
            "contentHash": f.content_hash,
        })).collect::<Vec<_>>(),
        "request": env.request,
        "privacy": {
            "sourceReview": "explicit",
            "absolutePathsIncluded": false,
            "obviousSecretsDetected": env.obvious_secrets_detected,
        },
    })
}

fn build_repro_envelope(
    capsule: &Value,
    entry_raw: &str,
    node_major: u64,
    input_files: Vec<EnvelopeFile>,
    request_raw: &Value,
) -> Result<(ReproEnvelope, String), Reject> {
    let files = validate_files_inputs(&input_files)?;
    let sanitized_capsule = validate_capsule_for_repro(capsule)?;
    let Some(entry) = validate_entry(entry_raw, &files) else {
        return Err(reject("invalid-entry", entry_raw));
    };
    let major = validate_runtime_major(node_major)?;
    let request = parse_repro_policy_checked(request_raw)?;

    let hashed_files: Vec<EnvelopeFile> = files
        .into_iter()
        .map(|f| {
            let hash = sha256_hex(f.content.as_bytes());
            EnvelopeFile {
                content_hash: hash,
                ..f
            }
        })
        .collect();
    let obvious_secrets_detected = count_obvious_secrets(&sanitized_capsule, &hashed_files);

    let envelope = ReproEnvelope {
        created_at: system_time_iso(SystemTime::now()),
        entry,
        runtime_major: major,
        capsule: sanitized_capsule,
        files: hashed_files,
        request,
        obvious_secrets_detected,
    };
    let pretty = serde_json::to_string_pretty(&envelope_to_json(&envelope))
        .map_err(|_| reject_plain("invalid-shape"))?;
    if pretty.len() > MAX_REPRO_ENVELOPE_BYTES {
        return Err(reject_plain("artifact-too-large"));
    }
    Ok((envelope, pretty))
}

fn parse_js_array_index(key: &str) -> Option<u32> {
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

fn find_unknown_in_map<'a>(map: &'a Map<String, Value>, allowed: &[&str]) -> Option<&'a str> {
    // Match JS `Object.keys` ordering: ascending array indices first, then remaining keys in insertion order.
    let mut indices: Vec<(u32, &'a str)> = Vec::new();
    let mut others: Vec<&'a str> = Vec::new();
    for k in map.keys().map(String::as_str) {
        if let Some(idx) = parse_js_array_index(k) {
            indices.push((idx, k));
        } else {
            others.push(k);
        }
    }
    indices.sort_unstable_by_key(|(idx, _)| *idx);
    indices
        .into_iter()
        .map(|(_, k)| k)
        .chain(others)
        .find(|k| !allowed.contains(k))
}

fn js_value_to_string(v: Option<&Value>) -> String {
    match v {
        None => "undefined".to_string(),
        Some(Value::Null) => "null".to_string(),
        Some(Value::Bool(b)) => b.to_string(),
        Some(Value::String(s)) => s.clone(),
        Some(Value::Number(n)) => n
            .as_f64()
            .map(runcapsule_rs::js::number_to_string)
            .unwrap_or_else(|| n.to_string()),
        Some(Value::Array(items)) => items
            .iter()
            .map(|i| {
                if i.is_null() {
                    String::new()
                } else {
                    js_value_to_string(Some(i))
                }
            })
            .collect::<Vec<_>>()
            .join(","),
        Some(Value::Object(_)) => "[object Object]".to_string(),
    }
}

fn parse_repro_envelope(raw_json: &str) -> Result<ReproEnvelope, Reject> {
    if raw_json.is_empty() {
        return Err(reject("invalid-json", "empty input"));
    }
    if raw_json.len() > MAX_REPRO_ENVELOPE_BYTES {
        return Err(reject_plain("artifact-too-large"));
    }
    if let Err(detail) = crate::cli::js_json::check_json_syntax_v8(raw_json) {
        return Err(reject("invalid-json", detail));
    }
    let raw: Value =
        serde_json::from_str(raw_json).map_err(|e| reject("invalid-json", e.to_string()))?;
    let Some(obj) = raw.as_object() else {
        return Err(reject("invalid-shape", "kind"));
    };
    if obj.get("kind").and_then(Value::as_str) != Some(REPRO_ENVELOPE_KIND) {
        return Err(reject("invalid-shape", "kind"));
    }
    let version = obj.get("version");
    let ver_ok = version.and_then(Value::as_f64).is_some_and(|n| n == 1.0);
    if !ver_ok {
        return Err(reject(
            "unsupported-version",
            format!("version={}", js_value_to_string(version)),
        ));
    }
    if let Some(unknown) = find_unknown_in_map(obj, ENVELOPE_KEYS) {
        return Err(reject("unknown-key", unknown));
    }
    let Some(created_at) = obj.get("createdAt").and_then(Value::as_str) else {
        return Err(reject("invalid-shape", "createdAt"));
    };
    if !is_valid_iso_date(created_at) {
        return Err(reject("invalid-shape", "createdAt"));
    }

    let Some(privacy) = obj.get("privacy").and_then(Value::as_object) else {
        return Err(reject("invalid-shape", "privacy"));
    };
    let secrets_ok = privacy
        .get("obviousSecretsDetected")
        .and_then(Value::as_f64)
        .is_some_and(|n| n.is_finite() && n.fract() == 0.0 && n >= 0.0);
    if find_unknown_in_map(
        privacy,
        &[
            "sourceReview",
            "absolutePathsIncluded",
            "obviousSecretsDetected",
        ],
    )
    .is_some()
        || privacy.get("sourceReview").and_then(Value::as_str) != Some("explicit")
        || privacy
            .get("absolutePathsIncluded")
            .and_then(Value::as_bool)
            != Some(false)
        || !secrets_ok
    {
        return Err(reject("invalid-shape", "privacy"));
    }

    let Some(files_arr) = obj.get("files").and_then(Value::as_array) else {
        return Err(reject("invalid-shape", "files"));
    };
    let mut raw_files = Vec::with_capacity(files_arr.len());
    for entry in files_arr {
        let Some(fobj) = entry.as_object() else {
            return Err(reject("invalid-shape", "file fields"));
        };
        if find_unknown_in_map(fobj, &["path", "language", "content", "contentHash"]).is_some() {
            return Err(reject("invalid-shape", "file fields"));
        }
        let (Some(p), Some(l), Some(c), Some(h)) = (
            fobj.get("path").and_then(Value::as_str),
            fobj.get("language").and_then(Value::as_str),
            fobj.get("content").and_then(Value::as_str),
            fobj.get("contentHash").and_then(Value::as_str),
        ) else {
            return Err(reject("invalid-shape", "file fields"));
        };
        if !RE_HASH.is_match(h) {
            return Err(reject("invalid-shape", "file fields"));
        }
        raw_files.push(EnvelopeFile {
            path: p.to_string(),
            language: l.to_string(),
            content: c.to_string(),
            content_hash: h.to_string(),
        });
    }
    let validated_files = validate_files_inputs(&raw_files)?;
    if validated_files
        .iter()
        .zip(raw_files.iter())
        .any(|(norm, orig)| norm.path != orig.path)
    {
        return Err(reject_plain("invalid-path"));
    }

    let capsule = validate_capsule_for_repro(obj.get("capsule").unwrap_or(&Value::Null))?;
    let entry_raw = obj.get("entry");
    let entry = match entry_raw.and_then(Value::as_str) {
        Some(s) => match validate_entry(s, &validated_files) {
            Some(valid) => valid,
            None => return Err(reject("invalid-entry", s)),
        },
        None => {
            return Err(reject("invalid-entry", js_value_to_string(entry_raw)));
        }
    };

    let runtime_obj = obj
        .get("runtime")
        .and_then(Value::as_object)
        .ok_or_else(|| reject_plain("unsupported-runtime"))?;
    if find_unknown_in_map(runtime_obj, &["name", "major"]).is_some()
        || runtime_obj.get("name").and_then(Value::as_str) != Some("node")
    {
        return Err(reject_plain("unsupported-runtime"));
    }
    let major_f = runtime_obj
        .get("major")
        .and_then(Value::as_f64)
        .ok_or_else(|| reject_plain("unsupported-runtime"))?;
    if !major_f.is_finite() || major_f.fract() != 0.0 || major_f < 0.0 {
        return Err(reject_plain("unsupported-runtime"));
    }
    let runtime_major = validate_runtime_major(major_f as u64)?;

    let request = parse_repro_policy_checked(obj.get("request").unwrap_or(&Value::Null))?;
    let obvious_secrets_detected = count_obvious_secrets(&capsule, &validated_files);

    Ok(ReproEnvelope {
        created_at: created_at.to_string(),
        entry,
        runtime_major,
        capsule,
        files: validated_files,
        request,
        obvious_secrets_detected,
    })
}

fn compute_repro_content_digest(env: &ReproEnvelope) -> Result<String, String> {
    let source_content = env.capsule["source"]["content"].as_str().unwrap_or("");
    let source_hash = env.capsule["source"]["contentHash"].as_str().unwrap_or("");
    if sha256_hex(source_content.as_bytes()) != source_hash {
        return Err(env.entry.clone());
    }
    let mut inventory: Vec<(&str, &str)> = Vec::with_capacity(1 + env.files.len());
    inventory.push((env.entry.as_str(), source_hash));
    for f in &env.files {
        if sha256_hex(f.content.as_bytes()) != f.content_hash {
            return Err(f.path.clone());
        }
        inventory.push((f.path.as_str(), f.content_hash.as_str()));
    }
    inventory.sort_by(|a, b| cmp_utf16(a.0, b.0));

    let stdin = env.capsule["input"]["stdin"].as_str().unwrap_or("");
    let args: Vec<&str> = env.capsule["input"]["args"]
        .as_array()
        .map(|arr| arr.iter().filter_map(Value::as_str).collect())
        .unwrap_or_default();
    let status = env.capsule["result"]["status"].as_str().unwrap_or("");
    let stdout = env.capsule["result"]["stdout"].as_str().unwrap_or("");
    let stderr = env.capsule["result"]["stderr"].as_str().unwrap_or("");

    let payload = json!({
        "entry": env.entry,
        "runtime": { "name": "node", "major": env.runtime_major },
        "invocation": { "stdin": stdin, "args": args },
        "expected": { "status": status, "stdout": stdout, "stderr": stderr },
        "inventory": inventory.iter().map(|(p, h)| json!({ "path": p, "contentHash": h })).collect::<Vec<_>>(),
    });
    let s = serde_json::to_string(&payload).unwrap_or_default();
    Ok(sha256_hex(s.as_bytes()))
}

fn compute_repro_approval_token(content_digest: &str, policy_digest: &str) -> String {
    sha256_hex(format!("{content_digest}:{policy_digest}").as_bytes())
}

// ---------------------------------------------------------------------------
// Node runtime discovery & Seatbelt backend (`containment.ts` + `seatbelt.ts`)
// ---------------------------------------------------------------------------

#[derive(Clone)]
struct ReproNodeRuntime {
    #[cfg_attr(
        not(target_os = "macos"),
        expect(dead_code, reason = "used by macOS Seatbelt launch")
    )]
    path: String,
    version: String,
}

impl ReproNodeRuntime {
    fn major(&self) -> u64 {
        self.version
            .split('.')
            .next()
            .and_then(|s| s.parse::<u64>().ok())
            .unwrap_or(0)
    }
}

fn kill_child_process_tree(child: &mut std::process::Child) {
    #[cfg(unix)]
    {
        let pid = child.id() as libc::pid_t;
        if pid > 0 {
            // SAFETY: child was spawned with `process_group(0)`, so `-pid` targets its group.
            unsafe {
                let _ = libc::kill(-pid, libc::SIGKILL);
            }
        }
    }
    let _ = child.kill();
    let _ = child.wait();
}

fn run_timed_capture(
    cmd: &str,
    args: &[&str],
    env: Option<&HashMap<String, String>>,
    timeout: Duration,
) -> Option<(bool, String)> {
    const MAX_CAPTURE_BYTES: u64 = 1024 * 1024;
    let mut command = Command::new(cmd);
    command
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        command.process_group(0);
    }
    if let Some(env_map) = env {
        command.env_clear().envs(env_map);
    } else {
        command.env_clear();
    }
    let mut child = command.spawn().ok()?;
    let stdout_pipe = child.stdout.take()?;
    let (tx, rx) = mpsc::channel();
    let reader_handle = std::thread::spawn(move || {
        let mut buf = Vec::new();
        let _ = stdout_pipe.take(MAX_CAPTURE_BYTES).read_to_end(&mut buf);
        let _ = tx.send(String::from_utf8_lossy(&buf).into_owned());
    });
    let deadline = std::time::Instant::now() + timeout;
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                let remaining = deadline
                    .saturating_duration_since(std::time::Instant::now())
                    .max(Duration::from_millis(500));
                let text = rx.recv_timeout(remaining).unwrap_or_default();
                let _ = reader_handle.join();
                return Some((status.success(), text));
            }
            Ok(None) => {
                if std::time::Instant::now() >= deadline {
                    kill_child_process_tree(&mut child);
                    return None;
                }
                std::thread::sleep(Duration::from_millis(10));
            }
            Err(_) => {
                kill_child_process_tree(&mut child);
                return None;
            }
        }
    }
}

fn resolve_repro_node_runtime() -> Option<ReproNodeRuntime> {
    let raw_path = std::env::var_os("PATH").unwrap_or_default();
    let abs_entries: Vec<PathBuf> = std::env::split_paths(&raw_path)
        .filter(|p| p.is_absolute() && p.to_str().is_some())
        .collect();
    let abs_path = std::env::join_paths(abs_entries)
        .ok()
        .and_then(|s| s.into_string().ok())
        .unwrap_or_default();

    let mut search_env: HashMap<String, String> = HashMap::new();
    search_env.insert("PATH".to_string(), abs_path);
    #[cfg(windows)]
    if let Ok(pathext) = std::env::var("PATHEXT") {
        search_env.insert("PATHEXT".to_string(), pathext);
    }

    let exe = if cfg!(windows) { "node.exe" } else { "node" };
    let cwd = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."));
    let found = find_executable_on_path_in_cwd(exe, &search_env, &cwd, true, None)?;
    let resolved = fs::canonicalize(found).ok()?;
    let resolved_str = resolved.to_str()?.to_string();

    let clean_env = build_cli_runtime_env(&[]).ok()?;
    let (ok, stdout) = run_timed_capture(
        &resolved_str,
        &["-p", "process.versions.node"],
        Some(&clean_env),
        Duration::from_secs(5),
    )?;
    if !ok {
        return None;
    }
    let version = js_trim(&stdout).to_string();
    if RE_NODE_VERSION.is_match(&version) {
        Some(ReproNodeRuntime {
            path: resolved_str,
            version,
        })
    } else {
        None
    }
}

#[cfg(target_os = "macos")]
fn seatbelt_ambient_grants() -> Vec<String> {
    let mut grants = vec!["exec and read the approved Node.js binary".to_string()];
    for s in SYSTEM_READ_SUBPATHS {
        grants.push(format!("read {s}"));
    }
    for d in DEVICE_READ_LITERALS {
        grants.push(format!("read {d}"));
    }
    grants.push("write /dev/null".to_string());
    grants.push("list /".to_string());
    grants.push(format!(
        "read file metadata outside {}",
        METADATA_DENIED_SUBPATHS.join(" and ")
    ));
    grants.push(
        "read file metadata of each parent directory of the Node.js binary and the staging root"
            .to_string(),
    );
    grants.push("read sysctl values".to_string());
    grants
}

#[cfg(target_os = "macos")]
fn probe_containment() -> Option<BackendProbe> {
    if !crate::cli::runtime_targets::is_executable_file(Path::new(SANDBOX_EXEC)) {
        return None;
    }
    let (ok, _) = run_timed_capture(
        SANDBOX_EXEC,
        &["-p", "(version 1)(allow default)", "/usr/bin/true"],
        None,
        Duration::from_secs(5),
    )?;
    if !ok {
        return None;
    }
    let mut controls = HashMap::new();
    controls.insert("filesystem-isolation", "enforced");
    controls.insert("network-deny", "enforced");
    controls.insert("process-containment", "enforced");
    controls.insert("wall-clock-limit", "enforced");
    controls.insert("output-limit", "enforced");
    controls.insert("process-limit", "enforced");
    controls.insert("memory-limit", "unsupported");
    controls.insert("disk-limit", "unsupported");
    controls.insert("denial-evidence", "unsupported");

    Some(BackendProbe {
        backend: BackendIdentity {
            id: "macos-seatbelt".to_string(),
            version: "1".to_string(),
        },
        controls,
        ambient_grants: seatbelt_ambient_grants(),
    })
}

#[cfg(not(target_os = "macos"))]
fn probe_containment() -> Option<BackendProbe> {
    None
}

#[cfg(target_os = "macos")]
fn sbpl_quote(value: &str) -> String {
    serde_json::to_string(value).unwrap_or_else(|_| "\"\"".to_string())
}

#[cfg(target_os = "macos")]
fn path_ancestors(target: &str) -> Vec<String> {
    let mut chain = Vec::new();
    let mut cur = PathBuf::from(target);
    loop {
        if let Some(s) = cur.to_str() {
            chain.push(s.to_string());
        }
        match cur.parent() {
            Some(parent) if parent != cur.as_path() => cur = parent.to_path_buf(),
            _ => return chain,
        }
    }
}

#[cfg(target_os = "macos")]
fn compile_seatbelt_profile(node: &str, staging: &ReproStaging, policy: &Value) -> String {
    let mut writable: Vec<&str> = Vec::new();
    if policy["filesystem"]["scratch"].as_str() == Some("read-write") {
        writable.push(&staging.scratch);
    }
    if policy["filesystem"]["output"].as_str() == Some("read-write") {
        writable.push(&staging.output);
    }

    let mut metadata_allowed: Vec<String> = Vec::new();
    let mut seen = HashSet::new();
    for entry in path_ancestors(node)
        .into_iter()
        .chain(path_ancestors(&staging.root))
    {
        if seen.insert(entry.clone()) {
            metadata_allowed.push(entry);
        }
    }

    let mut lines: Vec<String> = vec![
        "(version 1)".to_string(),
        "(deny default)".to_string(),
        format!("(allow process-exec (literal {}))", sbpl_quote(node)),
        "(allow sysctl-read)".to_string(),
        "(allow file-read*".to_string(),
        format!("  (literal \"/\") (literal {})", sbpl_quote(node)),
    ];
    for s in SYSTEM_READ_SUBPATHS {
        lines.push(format!("  (subpath {})", sbpl_quote(s)));
    }
    for d in DEVICE_READ_LITERALS {
        lines.push(format!("  (literal {})", sbpl_quote(d)));
    }
    lines.push(format!("  (subpath {})", sbpl_quote(&staging.inputs)));
    for w in &writable {
        lines.push(format!("  (subpath {})", sbpl_quote(w)));
    }
    lines.push(")".to_string());
    lines.push("(allow file-read-metadata)".to_string());
    let denied_meta: Vec<String> = METADATA_DENIED_SUBPATHS
        .iter()
        .map(|s| format!("(subpath {})", sbpl_quote(s)))
        .collect();
    lines.push(format!(
        "(deny file-read-metadata {})",
        denied_meta.join(" ")
    ));
    let allowed_meta: Vec<String> = metadata_allowed
        .iter()
        .map(|e| format!("(literal {})", sbpl_quote(e)))
        .collect();
    lines.push(format!(
        "(allow file-read-metadata {}",
        allowed_meta.join(" ")
    ));
    lines.push(format!("  (subpath {})", sbpl_quote(&staging.inputs)));
    for w in &writable {
        lines.push(format!("  (subpath {})", sbpl_quote(w)));
    }
    lines.push(")".to_string());
    let mut write_rules = String::from("(allow file-write* (literal \"/dev/null\")");
    for w in &writable {
        write_rules.push_str(&format!(" (subpath {})", sbpl_quote(w)));
    }
    write_rules.push(')');
    lines.push(write_rules);
    lines.push("(deny network*)".to_string());
    lines.push(String::new());
    lines.join("\n")
}

// ---------------------------------------------------------------------------
// Private parent-owned staging (`reproStaging.ts`)
// ---------------------------------------------------------------------------

#[cfg(target_os = "macos")]
struct ReproStaging {
    root: String,
    inputs: String,
    scratch: String,
    output: String,
    entry: String,
}

#[cfg(target_os = "macos")]
struct StagingError {
    reason: &'static str,
    message: String,
}

#[cfg(target_os = "macos")]
fn staged_path(inputs: &str, relative: &str) -> PathBuf {
    let mut p = PathBuf::from(inputs);
    for seg in relative.split('/') {
        p.push(seg);
    }
    p
}

#[cfg(target_os = "macos")]
fn create_private_temp_dir(parent: &Path) -> Result<PathBuf, std::io::Error> {
    let mut rand = [0u8; 6];
    for _ in 0..64 {
        let _ = getrandom::getrandom(&mut rand);
        let suffix: String = rand.iter().map(|b| format!("{b:02x}")).collect();
        let candidate = parent.join(format!("lingua-repro-{suffix}"));
        #[cfg(unix)]
        let created = {
            use std::os::unix::fs::DirBuilderExt;
            fs::DirBuilder::new().mode(0o700).create(&candidate)
        };
        #[cfg(not(unix))]
        let created = fs::create_dir(&candidate);
        match created {
            Ok(()) => return fs::canonicalize(&candidate),
            Err(e) if e.kind() == ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(e),
        }
    }
    Err(std::io::Error::new(
        ErrorKind::AlreadyExists,
        "could not allocate unique staging directory",
    ))
}

#[cfg(target_os = "macos")]
fn create_dir_0700(path: &Path) -> Result<(), std::io::Error> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        fs::DirBuilder::new().mode(0o700).create(path)
    }
    #[cfg(not(unix))]
    {
        fs::create_dir(path)
    }
}

#[cfg(target_os = "macos")]
fn create_dir_all_0700(path: &Path) -> Result<(), std::io::Error> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(path)
    }
    #[cfg(not(unix))]
    {
        fs::create_dir_all(path)
    }
}

#[cfg(target_os = "macos")]
fn stage_repro_envelope(env: &ReproEnvelope) -> Result<ReproStaging, StagingError> {
    let parent = std::env::temp_dir();
    let root_pb = create_private_temp_dir(&parent).map_err(|e| StagingError {
        reason: "staging-failed",
        message: e.to_string(),
    })?;
    let root = root_pb.to_string_lossy().into_owned();
    let inputs = root_pb.join("inputs").to_string_lossy().into_owned();
    let scratch = root_pb.join("scratch").to_string_lossy().into_owned();
    let output = root_pb.join("output").to_string_lossy().into_owned();
    let entry = staged_path(&inputs, &env.entry)
        .to_string_lossy()
        .into_owned();

    let staging = ReproStaging {
        root,
        inputs,
        scratch,
        output,
        entry,
    };

    let mut files: Vec<(&str, &str, &str)> = Vec::with_capacity(1 + env.files.len());
    files.push((
        env.entry.as_str(),
        env.capsule["source"]["content"].as_str().unwrap_or(""),
        env.capsule["source"]["contentHash"].as_str().unwrap_or(""),
    ));
    for f in &env.files {
        files.push((f.path.as_str(), f.content.as_str(), f.content_hash.as_str()));
    }

    let result = (|| -> Result<(), StagingError> {
        for area in [&staging.inputs, &staging.scratch, &staging.output] {
            create_dir_0700(Path::new(area)).map_err(|e| StagingError {
                reason: "staging-failed",
                message: e.to_string(),
            })?;
        }
        for &(rel, content, _) in &files {
            let target = staged_path(&staging.inputs, rel);
            if let Some(dir) = target.parent() {
                create_dir_all_0700(dir).map_err(|e| StagingError {
                    reason: "staging-failed",
                    message: e.to_string(),
                })?;
            }
            let mut opts = OpenOptions::new();
            opts.write(true).create_new(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                opts.mode(0o600);
            }
            let mut fh = opts.open(&target).map_err(|e| StagingError {
                reason: "staging-failed",
                message: e.to_string(),
            })?;
            fh.write_all(content.as_bytes()).map_err(|e| StagingError {
                reason: "staging-failed",
                message: e.to_string(),
            })?;
        }
        for &(rel, _, expected_hash) in &files {
            let target = staged_path(&staging.inputs, rel);
            let bytes = fs::read(&target).map_err(|_| StagingError {
                reason: "staged-hash-mismatch",
                message: format!("{rel} could not be read back."),
            })?;
            let staged = String::from_utf8(bytes).map_err(|_| StagingError {
                reason: "staged-hash-mismatch",
                message: format!("{rel} could not be read back."),
            })?;
            if sha256_hex(staged.as_bytes()) != expected_hash {
                return Err(StagingError {
                    reason: "staged-hash-mismatch",
                    message: format!("{rel} changed while staging."),
                });
            }
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                fs::set_permissions(&target, fs::Permissions::from_mode(0o444)).map_err(|e| {
                    StagingError {
                        reason: "staging-failed",
                        message: e.to_string(),
                    }
                })?;
            }
        }
        Ok(())
    })();

    match result {
        Ok(()) => Ok(staging),
        Err(err) => {
            let _ = dispose_repro_staging(&staging);
            Err(err)
        }
    }
}

#[cfg(target_os = "macos")]
fn restore_dir_permissions_recursive(dir: &Path) {
    use std::os::unix::fs::PermissionsExt;
    let _ = fs::set_permissions(dir, fs::Permissions::from_mode(0o700));
    if let Ok(entries) = fs::read_dir(dir) {
        for entry in entries.flatten() {
            let p = entry.path();
            if let Ok(meta) = fs::symlink_metadata(&p) {
                if meta.is_dir() {
                    restore_dir_permissions_recursive(&p);
                } else if meta.is_file() {
                    let _ = fs::set_permissions(&p, fs::Permissions::from_mode(0o600));
                }
            }
        }
    }
}

#[cfg(target_os = "macos")]
fn dispose_repro_staging(staging: &ReproStaging) -> Result<(), std::io::Error> {
    match fs::remove_dir_all(&staging.root) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(()),
        #[cfg(unix)]
        Err(e) if e.kind() == ErrorKind::PermissionDenied => {
            restore_dir_permissions_recursive(Path::new(&staging.root));
            match fs::remove_dir_all(&staging.root) {
                Ok(()) => Ok(()),
                Err(err) if err.kind() == ErrorKind::NotFound => Ok(()),
                Err(err) => Err(err),
            }
        }
        Err(e) => Err(e),
    }
}

// ---------------------------------------------------------------------------
// Review preparation & receipt verdict (`repro.ts` + `reproReceipt.ts`)
// ---------------------------------------------------------------------------

struct PreparedReview {
    envelope: ReproEnvelope,
    approved: Value,
    content_digest: String,
    policy_digest: String,
    token: String,
    backend: Option<BackendProbe>,
    effective: Option<EffectivePolicy>,
    controls: Vec<ControlStatus>,
    missing: Vec<&'static str>,
    node: Option<ReproNodeRuntime>,
}

impl PreparedReview {
    fn runtime_matches(&self) -> bool {
        self.node
            .as_ref()
            .is_some_and(|n| n.major() == self.envelope.runtime_major)
    }
}

fn prepare_review(envelope_path: &str) -> Result<PreparedReview, (&'static str, String)> {
    let raw_bytes = fs::read(envelope_path).map_err(|e| {
        (
            read_failure_reason(&e),
            format_fs_error(envelope_path, "open", &e),
        )
    })?;
    let raw = String::from_utf8_lossy(&raw_bytes);
    let envelope = parse_repro_envelope(&raw).map_err(|r| {
        (
            r.reason,
            r.detail.unwrap_or_else(|| "Invalid envelope.".to_string()),
        )
    })?;

    let content_digest = compute_repro_content_digest(&envelope).map_err(|path| {
        (
            "hash-mismatch",
            format!("{path} does not match its recorded hash."),
        )
    })?;
    let ceiling = default_repro_request();
    let approved = repropolicy_rs::port::narrow_repro_policy(envelope.request.clone(), ceiling)
        .map_err(|e| ("invalid-policy", e))?;
    let policy_digest = compute_repro_policy_digest(&approved);
    let token = compute_repro_approval_token(&content_digest, &policy_digest);

    let backend = probe_containment();
    let (effective, controls, missing) = match &backend {
        Some(probe) => resolve_repro_effective_policy(&approved, probe),
        None => (None, Vec::new(), required_repro_controls(&approved)),
    };
    let node = resolve_repro_node_runtime();

    Ok(PreparedReview {
        envelope,
        approved,
        content_digest,
        policy_digest,
        token,
        backend,
        effective,
        controls,
        missing,
        node,
    })
}

fn describe_writes(policy: &Value) -> String {
    let mut areas = Vec::new();
    if policy["filesystem"]["scratch"].as_str() == Some("read-write") {
        areas.push("scratch");
    }
    if policy["filesystem"]["output"].as_str() == Some("read-write") {
        areas.push("output");
    }
    if areas.is_empty() {
        "none".to_string()
    } else {
        areas.join(", ")
    }
}

fn describe_limits(policy: &Value) -> String {
    let lim = &policy["limits"];
    let wall = lim["wallClockMs"].as_u64().unwrap_or(0);
    let out = lim["outputBytes"].as_u64().unwrap_or(0);
    let procs = lim["processes"].as_u64().unwrap_or(0);
    let mem = match lim["memoryBytes"].as_u64() {
        Some(n) => format!("{n} B"),
        None => "unbounded".to_string(),
    };
    let disk = match lim["diskBytes"].as_u64() {
        Some(n) => format!("{n} B"),
        None => "unbounded".to_string(),
    };
    format!("wall {wall} ms · output {out} B · processes {procs} · memory {mem} · disk {disk}")
}

fn describe_backend(review: &PreparedReview) -> String {
    let Some(probe) = &review.backend else {
        return format!("none on {}; run refuses before launch", host_label());
    };
    if !review.missing.is_empty() {
        format!(
            "{} {} cannot enforce {}; run refuses before launch",
            probe.backend.id,
            probe.backend.version,
            review.missing.join(", ")
        )
    } else {
        format!("{} {}", probe.backend.id, probe.backend.version)
    }
}

fn describe_runtime(review: &PreparedReview) -> String {
    let wanted = format!("node {}", review.envelope.runtime_major);
    let Some(node) = &review.node else {
        return format!("{wanted} requested; Node.js not found; run refuses before launch");
    };
    if review.runtime_matches() {
        format!("node {}", node.version)
    } else {
        format!(
            "{wanted} requested; found {}; run refuses before launch",
            node.version
        )
    }
}

fn receipt_host(review: &PreparedReview, launched: bool) -> Value {
    let runtime = if launched {
        review.node.as_ref().map(|n| format!("node {}", n.version))
    } else {
        None
    };
    let backend = review
        .backend
        .as_ref()
        .map(|b| json!({ "id": b.backend.id, "version": b.backend.version }));
    json!({
        "lingua": CLI_VERSION,
        "os": format!("{} kernel {}", node_platform(), os_release()),
        "arch": node_arch(),
        "runtime": runtime,
        "backend": backend,
    })
}

fn refused_receipt(review: &PreparedReview, refusal_reason: &str) -> Value {
    let missing: Vec<&str> = if refusal_reason == "unenforceable" {
        review.missing.clone()
    } else {
        Vec::new()
    };
    json!({
        "kind": REPRO_RECEIPT_KIND,
        "version": 1,
        "createdAt": system_time_iso(SystemTime::now()),
        "contentDigest": review.content_digest,
        "approvedPolicyDigest": review.policy_digest,
        "host": receipt_host(review, false),
        "launch": "refused",
        "refusalReason": refusal_reason,
        "missingControls": missing,
    })
}

fn summarize_repro_receipt(receipt: &Value, approved_policy: &Value) -> Value {
    if receipt["launch"].as_str() == Some("refused") {
        return json!({
            "overall": "refused",
            "output": "not-run",
            "enforcement": "not-run",
            "compliance": "not-run",
            "evidence": "not-run",
        });
    }
    let controls = receipt["controls"].as_array();
    let required = required_repro_controls(approved_policy);
    let enforcement = if required.iter().all(|&req_ctrl| {
        controls.is_some_and(|list| {
            list.iter().any(|item| {
                item["control"].as_str() == Some(req_ctrl)
                    && item["support"].as_str() == Some("enforced")
            })
        })
    }) {
        "enforced"
    } else {
        "gaps"
    };

    let denials_len = receipt["evidence"]["denials"]
        .as_array()
        .map_or(0, Vec::len);
    let coverage = receipt["evidence"]["coverage"]
        .as_str()
        .unwrap_or("unavailable");
    let compliance = if denials_len > 0 {
        "violated"
    } else if coverage == "complete" {
        "clean"
    } else {
        "not-observed"
    };

    let exec_status = receipt["execution"]["status"].as_str().unwrap_or("error");
    let output_truncated = receipt["execution"]["outputTruncated"]
        .as_bool()
        .unwrap_or(false);
    let execution_incomplete =
        output_truncated || exec_status == "timeout" || exec_status == "stopped";

    let comparison = receipt["comparison"].as_str().unwrap_or("inconclusive");
    let denials_required = approved_policy["evidence"]["denials"].as_str() == Some("required");

    let overall = if compliance == "violated" {
        "fail"
    } else if execution_incomplete {
        "incomplete"
    } else if comparison == "fail" {
        "fail"
    } else if enforcement == "gaps"
        || comparison == "inconclusive"
        || coverage == "collection-failed"
        || (denials_required && coverage != "complete")
    {
        "incomplete"
    } else {
        "pass"
    };

    json!({
        "overall": overall,
        "output": comparison,
        "enforcement": enforcement,
        "compliance": compliance,
        "evidence": coverage,
    })
}

#[cfg(target_os = "macos")]
fn verdict_exit_code(overall: &str) -> u8 {
    match overall {
        "pass" => 0,
        "fail" => 5,
        "incomplete" => 6,
        _ => 3,
    }
}

#[cfg(target_os = "macos")]
fn strict_capsule_verdict_for_repro(capsule: &Value, run: &JsExecResult) -> &'static str {
    let refusal =
        capsuleverification_rs::port::capsule_strict_verification_refusal(capsule.clone())
            .ok()
            .flatten();
    if refusal.is_some() {
        return "inconclusive";
    }
    let incomplete = run.truncated.is_some_and(|(o, e)| o || e)
        || run.status == "timeout"
        || run.status == "stopped"
        || matches!(
            run.reason,
            Some("missing-runtime" | "spawn-failed" | "prepare-failed")
        );
    if incomplete {
        return "inconclusive";
    }
    let recorded_status = capsule["result"]["status"].as_str().unwrap_or("");
    let recorded_stdout = capsule["result"]["stdout"].as_str().unwrap_or("");
    let recorded_stderr = capsule["result"]["stderr"].as_str().unwrap_or("");
    let matches = run.status == recorded_status
        && run.stdout == recorded_stdout
        && run.stderr == recorded_stderr;
    if matches { "pass" } else { "fail" }
}

// ---------------------------------------------------------------------------
// Command 1: `lingua repro pack`
// ---------------------------------------------------------------------------

pub fn run_repro_pack_command(args: ReproPackArgs) -> ExitCode {
    let label = "lingua repro pack";
    let capsule = match load_capsule(&args.capsule_path) {
        Ok(c) => c,
        Err((reason, detail)) => {
            return emit_failure(args.opts, label, 1, reason, &detail);
        }
    };

    let root_raw = args.root.as_deref().unwrap_or(".");
    let root = match resolve_node_path(root_raw) {
        Ok(p) => p,
        Err(err) => {
            return emit_failure(
                args.opts,
                label,
                1,
                read_failure_reason(&err),
                &format_fs_error(root_raw, "realpath", &err),
            );
        }
    };
    let real_root = match fs::canonicalize(&root) {
        Ok(p) => p,
        Err(err) => {
            let root_str = root.to_string_lossy();
            return emit_failure(
                args.opts,
                label,
                1,
                read_failure_reason(&err),
                &format_fs_error(&root_str, "lstat", &err),
            );
        }
    };
    let real_root_str = real_root.to_string_lossy().into_owned();
    let sep = std::path::MAIN_SEPARATOR;
    let root_prefix = if real_root_str.ends_with(sep) {
        real_root_str.clone()
    } else {
        format!("{real_root_str}{sep}")
    };

    let mut packed_files: Vec<EnvelopeFile> = Vec::with_capacity(args.files.len());
    for file in &args.files {
        if normalize_capsule_workspace_path(file).as_deref() != Some(file.as_str()) {
            return emit_failure(
                args.opts,
                label,
                1,
                "invalid-path",
                &format!("{file} must be a relative path inside the root, with / separators."),
            );
        }
        let mut target = root.clone();
        for seg in file.split('/') {
            target.push(seg);
        }
        let real_target = match fs::canonicalize(&target) {
            Ok(p) => p,
            Err(err) => {
                let target_str = target.to_string_lossy();
                return emit_failure(
                    args.opts,
                    label,
                    1,
                    read_failure_reason(&err),
                    &format_fs_error(&target_str, "lstat", &err),
                );
            }
        };
        let real_target_str = real_target.to_string_lossy();
        if !real_target_str.starts_with(&root_prefix) {
            return emit_failure(
                args.opts,
                label,
                1,
                "outside-root",
                &format!("{file} resolves outside the root through a symbolic link."),
            );
        }
        let bytes = match fs::read(&real_target) {
            Ok(b) => b,
            Err(err) => {
                return emit_failure(
                    args.opts,
                    label,
                    1,
                    read_failure_reason(&err),
                    &format_fs_error(&real_target_str, "open", &err),
                );
            }
        };
        // Strict UTF-8 preserving any leading BOM (matches `TextDecoder('utf-8', { fatal: true, ignoreBOM: true })`).
        let content = match String::from_utf8(bytes) {
            Ok(s) => s,
            Err(_) => {
                return emit_failure(
                    args.opts,
                    label,
                    1,
                    "not-utf8",
                    &format!("{file} is not UTF-8 text."),
                );
            }
        };
        packed_files.push(EnvelopeFile {
            path: file.clone(),
            language: language_for_path(file).to_string(),
            content,
            content_hash: String::new(),
        });
    }

    let node_major = match args.node_major {
        Some(m) => m,
        None => resolve_repro_node_runtime()
            .map(|n| n.major())
            .unwrap_or_else(|| DEFAULT_NODE_MAJOR.parse::<u64>().unwrap_or(26)),
    };
    let request = default_repro_request();
    let (envelope, json_out) =
        match build_repro_envelope(&capsule, &args.entry, node_major, packed_files, &request) {
            Ok(pair) => pair,
            Err(rej) => {
                let code = if matches!(rej.reason, "unsupported-language" | "unsupported-runtime") {
                    3
                } else {
                    1
                };
                return emit_failure(
                    args.opts,
                    label,
                    code,
                    rej.reason,
                    rej.detail
                        .as_deref()
                        .unwrap_or("The reproduction envelope was rejected."),
                );
            }
        };

    match write_stdout_raw(&format!("{json_out}\n")) {
        Ok(()) => {}
        Err(ErrorKind::BrokenPipe) => return ExitCode::SUCCESS,
        Err(_) => return ExitCode::from(4),
    }
    let secrets = envelope.obvious_secrets_detected;
    if secrets > 0 && !args.opts.quiet {
        let notice = render_cli_notice(
            args.opts.color,
            &format!(
                "{label}: {secrets} possible secret(s) in the packed files; review before sharing."
            ),
            false,
        );
        let mut stderr = std::io::stderr().lock();
        if let Err(err) = writeln!(stderr, "{notice}")
            && err.kind() == ErrorKind::BrokenPipe
        {
            return ExitCode::SUCCESS;
        }
    }
    ExitCode::SUCCESS
}

// ---------------------------------------------------------------------------
// Command 2: `lingua repro review`
// ---------------------------------------------------------------------------

pub fn run_repro_review_command(args: ReproReviewArgs) -> ExitCode {
    let label = "lingua repro review";
    let review = match prepare_review(&args.envelope_path) {
        Ok(r) => r,
        Err((reason, detail)) => {
            return emit_failure(args.opts, label, 1, reason, &detail);
        }
    };

    let ambient_grants: Vec<String> = review
        .backend
        .as_ref()
        .map(|b| b.ambient_grants.clone())
        .unwrap_or_default();

    if args.opts.json {
        let eff_json = review.effective.as_ref().map(|e| {
            json!({
                "approved": e.approved,
                "backend": { "id": e.backend.id, "version": e.backend.version },
                "controls": e.controls.iter().map(|c| json!({
                    "control": c.control,
                    "support": c.support,
                    "required": c.required,
                })).collect::<Vec<_>>(),
                "ambientGrants": e.ambient_grants,
            })
        });
        let report = json!({
            "ok": true,
            "entry": review.envelope.entry,
            "runtime": { "name": "node", "major": review.envelope.runtime_major },
            "hostRuntime": review.node.as_ref().map(|n| n.version.as_str()),
            "files": review.envelope.files.iter().map(|f| json!({
                "path": f.path,
                "contentHash": f.content_hash,
            })).collect::<Vec<_>>(),
            "obviousSecretsDetected": review.envelope.obvious_secrets_detected,
            "request": review.envelope.request,
            "approvedPolicy": review.approved,
            "requiredControls": required_repro_controls(&review.approved),
            "backend": review.backend.as_ref().map(|b| json!({
                "id": b.backend.id,
                "version": b.backend.version,
            })),
            "missingControls": review.missing,
            "effectivePolicy": eff_json,
            "probedControls": review.controls.iter().map(|c| json!({
                "control": c.control,
                "support": c.support,
                "required": c.required,
            })).collect::<Vec<_>>(),
            "ambientGrants": ambient_grants,
            "approval": {
                "contentDigest": review.content_digest,
                "policyDigest": review.policy_digest,
                "token": review.token,
            },
        });
        let body = serde_json::to_string(&report).unwrap_or_default();
        return finish_stdout(&format!("{body}\n"));
    }

    if args.opts.quiet {
        return ExitCode::SUCCESS;
    }

    let mut rows: Vec<(&str, String)> = Vec::new();
    rows.push(("entry", review.envelope.entry.clone()));
    for f in &review.envelope.files {
        let short_hash = &f.content_hash[..f.content_hash.len().min(12)];
        rows.push(("file", format!("{} {short_hash}", f.path)));
    }
    rows.push((
        "secrets",
        review.envelope.obvious_secrets_detected.to_string(),
    ));
    rows.push(("runtime", describe_runtime(&review)));
    rows.push((
        "network",
        review.approved["network"]
            .as_str()
            .unwrap_or("deny")
            .to_string(),
    ));
    rows.push(("writes", describe_writes(&review.approved)));
    rows.push(("limits", describe_limits(&review.approved)));
    rows.push((
        "evidence",
        format!(
            "denials {}",
            review.approved["evidence"]["denials"]
                .as_str()
                .unwrap_or("if-available")
        ),
    ));
    rows.push(("backend", describe_backend(&review)));
    rows.push((
        "effective",
        if review.effective.is_some() {
            "available"
        } else {
            "unavailable"
        }
        .to_string(),
    ));
    for c in &review.controls {
        rows.push((
            "control",
            format!(
                "{}: {} ({})",
                c.control,
                c.support,
                if c.required { "required" } else { "optional" }
            ),
        ));
    }
    if ambient_grants.is_empty() {
        rows.push((
            "ambient",
            if review.backend.is_some() {
                "none"
            } else {
                "unavailable (no backend)"
            }
            .to_string(),
        ));
    } else {
        for grant in &ambient_grants {
            rows.push(("ambient", neutralize_control_characters(grant)));
        }
    }
    rows.push((
        "approve",
        format!(
            "lingua repro run {} --approve {}",
            shell_quote(&args.envelope_path),
            review.token
        ),
    ));

    let width = rows.iter().map(|(k, _)| k.len()).max().unwrap_or(0) + 1;
    let mut out = String::new();
    for (k, v) in rows {
        out.push_str(k);
        for _ in 0..(width - k.len()) {
            out.push(' ');
        }
        out.push_str(&v);
        out.push('\n');
    }
    finish_stdout(&out)
}

// ---------------------------------------------------------------------------
// Command 3: `lingua repro run`
// ---------------------------------------------------------------------------

#[cfg(target_os = "macos")]
fn launch_reproduction(
    review: &PreparedReview,
    effective: &EffectivePolicy,
    node: &ReproNodeRuntime,
    args: &ReproRunArgs,
) -> ExitCode {
    let label = "lingua repro run";
    let staging = match stage_repro_envelope(&review.envelope) {
        Ok(s) => s,
        Err(err) => {
            return emit_failure(args.opts, label, 2, err.reason, &err.message);
        }
    };

    let cwd_str = if review.approved["filesystem"]["scratch"].as_str() == Some("read-write") {
        staging.scratch.as_str()
    } else {
        staging.inputs.as_str()
    };

    let capsule = &review.envelope.capsule;
    let prog_args: Vec<String> = capsule["input"]["args"]
        .as_array()
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default();
    let stdin_data = capsule["input"]["stdin"].as_str().map(str::to_string);

    let profile = compile_seatbelt_profile(&node.path, &staging, &review.approved);
    let mut cmd_args = vec![
        "-p".to_string(),
        profile,
        node.path.clone(),
        staging.entry.clone(),
    ];
    cmd_args.extend(prog_args);

    let display_target = Path::new(&staging.entry)
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("main.mjs")
        .to_string();

    let plan = CliExecutionPlan {
        display_target,
        runtime: format!("node {}", node.version),
        cwd: PathBuf::from(cwd_str),
        steps: vec![CliExecutionStep {
            command: SANDBOX_EXEC.to_string(),
            args: cmd_args,
            kind: StepKind::Execute,
            use_host_node: false,
            windows_verbatim_arguments: false,
        }],
        cleanup_paths: Vec::new(),
    };

    let mut env_map = HashMap::new();
    env_map.insert("HOME".to_string(), cwd_str.to_string());
    env_map.insert("TMPDIR".to_string(), cwd_str.to_string());

    let wall_clock_ms = review.approved["limits"]["wallClockMs"]
        .as_u64()
        .unwrap_or(30_000);
    let max_output_bytes = review.approved["limits"]["outputBytes"]
        .as_u64()
        .unwrap_or(CLI_OUTPUT_PAYLOAD_BYTES as u64) as usize;

    let started_at = SystemTime::now();
    let mut exec_res = execute_cli_plan(plan, &env_map, stdin_data, Some(wall_clock_ms), false);
    let ended_at = SystemTime::now();

    // Clip stdout and stderr to `policy.limits.outputBytes`.
    let stdout_clipped = exec_res.stdout.len() > max_output_bytes;
    let stderr_clipped = exec_res.stderr.len() > max_output_bytes;
    if stdout_clipped || stderr_clipped {
        if stdout_clipped {
            exec_res.stdout = truncate_utf8_exact(&exec_res.stdout, max_output_bytes);
        }
        if stderr_clipped {
            exec_res.stderr = truncate_utf8_exact(&exec_res.stderr, max_output_bytes);
        }
        let (prev_out, prev_err) = exec_res.truncated.unwrap_or((false, false));
        exec_res.truncated = Some((stdout_clipped || prev_out, stderr_clipped || prev_err));
    }

    let output_truncated = exec_res.truncated.is_some_and(|(o, e)| o || e);
    let comparison = strict_capsule_verdict_for_repro(capsule, &exec_res);
    let eff_digest = compute_repro_effective_policy_digest(effective);

    let receipt = json!({
        "kind": REPRO_RECEIPT_KIND,
        "version": 1,
        "createdAt": system_time_iso(SystemTime::now()),
        "contentDigest": review.content_digest,
        "approvedPolicyDigest": review.policy_digest,
        "host": receipt_host(review, true),
        "launch": "launched",
        "effectivePolicyDigest": eff_digest,
        "controls": effective.controls.iter().map(|c| json!({
            "control": c.control,
            "support": c.support,
            "required": c.required,
        })).collect::<Vec<_>>(),
        "execution": {
            "status": exec_res.status,
            "exitCode": exec_res.exit_code,
            "signal": exec_res.signal,
            "startedAt": system_time_iso(started_at),
            "endedAt": system_time_iso(ended_at),
            "outputTruncated": output_truncated,
        },
        "comparison": comparison,
        "evidence": {
            "coverage": "unavailable",
            "denials": [],
        },
    });
    let verdict = summarize_repro_receipt(&receipt, &review.approved);
    let overall = verdict["overall"].as_str().unwrap_or("incomplete");
    let code = verdict_exit_code(overall);

    let mut broken_pipe = false;
    let mut write_failed = false;
    if args.opts.json {
        let report = json!({
            "ok": overall == "pass",
            "receipt": receipt,
            "verdict": verdict,
            "stdout": exec_res.stdout,
            "stderr": exec_res.stderr,
        });
        let body = serde_json::to_string(&report).unwrap_or_default();
        match write_stdout_raw(&format!("{body}\n")) {
            Ok(()) => {}
            Err(ErrorKind::BrokenPipe) => broken_pipe = true,
            Err(_) => write_failed = true,
        }
    } else {
        let safe_out = neutralize_control_characters(&exec_res.stdout);
        let safe_err = neutralize_control_characters(&exec_res.stderr);
        match write_stdout_raw(&safe_out) {
            Ok(()) => {}
            Err(ErrorKind::BrokenPipe) => broken_pipe = true,
            Err(_) => write_failed = true,
        }
        let mut stderr = std::io::stderr().lock();
        if let Err(e) = stderr.write_all(safe_err.as_bytes())
            && e.kind() == ErrorKind::BrokenPipe
        {
            broken_pipe = true;
        }
        if !args.opts.quiet && !broken_pipe && !write_failed {
            let summary = format!(
                "{label}: {overall} (output {}, enforcement {}, compliance {}, evidence {})",
                verdict["output"].as_str().unwrap_or("not-run"),
                verdict["enforcement"].as_str().unwrap_or("not-run"),
                verdict["compliance"].as_str().unwrap_or("not-run"),
                verdict["evidence"].as_str().unwrap_or("not-run"),
            );
            let styled = render_cli_notice(args.opts.color, &summary, overall == "pass");
            if let Err(e) = writeln!(stderr, "{styled}")
                && e.kind() == ErrorKind::BrokenPipe
            {
                broken_pipe = true;
            }
        }
    }

    if let Err(err) = dispose_repro_staging(&staging) {
        let msg = render_cli_notice(
            args.opts.color,
            &format!(
                "{label}: could not remove the staging directory {}: {err}",
                staging.root
            ),
            false,
        );
        let _ = writeln!(std::io::stderr().lock(), "{msg}");
    }

    if broken_pipe {
        ExitCode::SUCCESS
    } else if write_failed {
        ExitCode::from(4)
    } else {
        ExitCode::from(code)
    }
}

#[cfg(not(target_os = "macos"))]
fn launch_reproduction(
    _review: &PreparedReview,
    _effective: &EffectivePolicy,
    _node: &ReproNodeRuntime,
    _args: &ReproRunArgs,
) -> ExitCode {
    ExitCode::from(3)
}

pub fn run_repro_run_command(args: ReproRunArgs) -> ExitCode {
    let label = "lingua repro run";
    let review = match prepare_review(&args.envelope_path) {
        Ok(r) => r,
        Err((reason, detail)) => {
            return emit_failure(args.opts, label, 1, reason, &detail);
        }
    };

    let supplied = js_trim(&args.approve).to_ascii_lowercase();
    let approval_matches = constant_time_eq(supplied.as_bytes(), review.token.as_bytes());

    let (receipt, detail, exit_code) = if !approval_matches {
        (
            refused_receipt(&review, "approval-invalid"),
            format!(
                "The approval does not match this envelope and policy. Review it again with lingua repro review {}.",
                shell_quote(&args.envelope_path)
            ),
            1u8,
        )
    } else if review.backend.is_none() {
        (
            refused_receipt(&review, "backend-unavailable"),
            format!(
                "No containment backend is available on {}; nothing was run.",
                host_label()
            ),
            3u8,
        )
    } else if review.effective.is_none() {
        let backend_id = review
            .backend
            .as_ref()
            .map(|b| b.backend.id.as_str())
            .unwrap_or("backend");
        (
            refused_receipt(&review, "unenforceable"),
            format!(
                "{backend_id} cannot enforce {}; nothing was run.",
                review.missing.join(", ")
            ),
            3u8,
        )
    } else if !review.runtime_matches() {
        let runtime_desc = describe_runtime(&review).replace("; run refuses before launch", "");
        (
            refused_receipt(&review, "runtime-unavailable"),
            format!("{runtime_desc}; nothing was run."),
            3u8,
        )
    } else if let (Some(effective), Some(node)) = (&review.effective, &review.node) {
        return launch_reproduction(&review, effective, node, &args);
    } else {
        (
            refused_receipt(&review, "backend-unavailable"),
            format!(
                "No containment backend is available on {}; nothing was run.",
                host_label()
            ),
            3u8,
        )
    };

    let verdict = summarize_repro_receipt(&receipt, &review.approved);
    let reason = receipt["refusalReason"]
        .as_str()
        .unwrap_or("backend-unavailable")
        .to_string();
    emit_failure_with_json_extra(
        args.opts,
        label,
        exit_code,
        &reason,
        &detail,
        &[("receipt", receipt), ("verdict", verdict)],
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn workspace_path_nfc_and_collision_key() {
        assert_eq!(
            normalize_capsule_workspace_path("lib/sum.mjs").as_deref(),
            Some("lib/sum.mjs")
        );
        assert_eq!(normalize_capsule_workspace_path("../secret.mjs"), None);
        assert_eq!(normalize_capsule_workspace_path("/abs/path.mjs"), None);
        assert_eq!(normalize_capsule_workspace_path("C:\\foo.mjs"), None);
        assert_eq!(normalize_capsule_workspace_path("a\\b.mjs"), None);
        assert!(is_nfc("caf\u{00e9}.mjs"));
        assert!(!is_nfc("cafe\u{0301}.mjs"));
        assert_eq!(collision_key("stra\u{00df}e.mjs"), "strasse.mjs");
        assert_eq!(shell_quote("/work/repro.json"), "/work/repro.json");
        assert_eq!(
            shell_quote("/work/bug repro's.json"),
            "'/work/bug repro'\\''s.json'"
        );
    }

    #[test]
    fn secret_detector_matches_ts_patterns() {
        assert_eq!(
            redact_secrets_from_code_count("const API_KEY = \"super-secret\";\nconst x = 1;"),
            1
        );
        assert_eq!(
            redact_secrets_from_code_count("const t = 'ghp_123456789012345678901234567890';"),
            1
        );
        assert_eq!(
            redact_secrets_from_code_count("const host = 'localhost';"),
            0
        );
    }

    #[test]
    fn iso_date_and_policy_security_edge_cases() {
        assert!(is_valid_iso_date("2026-10-29T12:00:00.000Z"));
        assert!(is_valid_iso_date("2026"));
        assert!(is_valid_iso_date("Thu, 29 Oct 2026 12:00:00 GMT"));
        assert!(!is_valid_iso_date("not-a-date"));
        assert!(!is_valid_iso_date("+026-+1-+5T+1:+2:+3Z"));

        // Non-ASCII filenames must be single-quoted like TS.
        assert_eq!(shell_quote("café.json"), "'café.json'");

        // Wire-marker spoofing must be rejected as unknown-key:$object.
        let spoofed = json!({ "$object": default_repro_request() });
        let err = parse_repro_policy_checked(&spoofed).unwrap_err();
        assert_eq!(err.reason, "invalid-policy");
        assert_eq!(err.detail.as_deref(), Some("unknown-key:$object"));

        // Float-encoded integer limits normalize to canonical JSON integers.
        let mut float_pol = default_repro_request();
        float_pol["limits"]["memoryBytes"] = json!(33554432.0);
        let parsed = parse_repro_policy_checked(&float_pol).unwrap();
        assert_eq!(parsed["limits"]["memoryBytes"].as_u64(), Some(33554432));
        assert!(describe_limits(&parsed).contains("memory 33554432 B"));
    }
}
