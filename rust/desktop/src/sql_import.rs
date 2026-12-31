//! Database connection importers for `.env` files, Lingua exports, DBeaver,
//! DataGrip/JetBrains, and TablePlus (XML and binary `bplist00`). Passwords
//! are always stripped before drafts reach the renderer.

use std::collections::HashMap;
use std::fs;
use std::io::Read;
use std::path::{Component, Path, PathBuf};
use std::rc::Rc;

use serde_json::{Map, Value, json};
use url::Url;

use crate::protocol::from_hex;
use crate::sql_ops::{sanitize_connection_draft, utf16_len, utf16_prefix};

pub const MAX_IMPORT_BYTES: usize = 4 * 1024 * 1024;
pub const MAX_ENV_BYTES: usize = 256 * 1024;
pub const MAX_IMPORT_CONNECTIONS: usize = 500;
pub const LINGUA_EXPORT_FORMAT: &str = "lingua.sql-connections";

pub const ENV_FILES: &[&str] = &[
    ".env",
    ".env.local",
    ".env.development",
    ".env.development.local",
    ".env.staging",
    ".env.production",
    ".env.test",
];

const MAX_NAME_UNITS: usize = 80;
const MAX_GROUP_UNITS: usize = 60;
const MAX_ENV_LINE: usize = 4_096;
const MAX_ENV_KEY: usize = 128;

const ENGINE_WORDS: &[&str] = &[
    "DATABASE",
    "DB",
    "POSTGRES",
    "POSTGRESQL",
    "PG",
    "MYSQL",
    "MARIADB",
    "SQLITE",
    "DUCKDB",
    "MSSQL",
    "SQLSERVER",
    "CLICKHOUSE",
    "CH",
    "LIBSQL",
    "TURSO",
];

#[derive(Debug, Clone)]
pub struct ImportCandidate {
    pub draft: Map<String, Value>,
    pub origin: Option<String>,
}

/// Reads up to `max_bytes` from a regular file, validating the open handle to avoid TOCTOU.
pub fn read_small_file(path: &Path, max_bytes: usize) -> Option<Vec<u8>> {
    // Opening a named pipe would wait for a writer.
    if !fs::metadata(path).ok()?.is_file() {
        return None;
    }
    let mut file = fs::File::open(path).ok()?;
    let meta = file.metadata().ok()?;
    if !meta.is_file() || meta.len() > max_bytes as u64 {
        return None;
    }
    let mut buf = Vec::with_capacity(meta.len() as usize);
    let mut limited = file.by_ref().take((max_bytes + 1) as u64);
    limited.read_to_end(&mut buf).ok()?;
    if buf.len() > max_bytes {
        return None;
    }
    Some(buf)
}

/// The sibling file next to the picked client file that completes it.
pub fn sibling_file(source: &str, picked: &Path) -> Option<PathBuf> {
    let parent = picked.parent()?;
    match source {
        "tableplus" => Some(parent.join("ConnectionGroups.plist")),
        "datagrip" => Some(parent.join("dataSources.local.xml")),
        _ => None,
    }
}

fn strip_ascii_prefix_ignore_case<'a>(s: &'a str, prefix: &str) -> Option<&'a str> {
    let bytes = s.as_bytes();
    if bytes.len() >= prefix.len() && bytes[..prefix.len()].eq_ignore_ascii_case(prefix.as_bytes())
    {
        Some(&s[prefix.len()..])
    } else {
        None
    }
}

/// Normalizes a path for client-file allowlist matching: strips Windows verbatim
/// drive prefixes (`\\?\C:\...`) while refusing UNC shares (`\\?\UNC\...`).
fn normalize_client_path(path: &Path) -> Option<Vec<String>> {
    let raw = path.to_string_lossy();
    let stripped = if let Some(rest) = strip_ascii_prefix_ignore_case(&raw, r"\\?\") {
        if strip_ascii_prefix_ignore_case(rest, r"UNC\").is_some() {
            return None;
        }
        let b = rest.as_bytes();
        if b.len() >= 3
            && b[0].is_ascii_alphabetic()
            && b[1] == b':'
            && matches!(b[2], b'\\' | b'/')
        {
            rest
        } else {
            return None;
        }
    } else if starts_with_two_slashes(&raw) {
        return None;
    } else {
        raw.as_ref()
    };

    // Handle Windows drive-letter paths identically on all platforms (including unit tests).
    let b = stripped.as_bytes();
    if b.len() >= 3 && b[0].is_ascii_alphabetic() && b[1] == b':' && matches!(b[2], b'\\' | b'/') {
        let mut parts = vec![format!("{}:", (b[0] as char).to_ascii_lowercase())];
        for seg in stripped[3..].split(['\\', '/']) {
            if seg.is_empty() || seg == "." {
                continue;
            }
            if seg == ".." {
                if parts.len() > 1 {
                    parts.pop();
                }
            } else {
                parts.push(seg.to_string());
            }
        }
        return Some(parts);
    }

    let mut parts = Vec::new();
    for comp in Path::new(stripped).components() {
        match comp {
            Component::RootDir => parts.clear(),
            Component::CurDir => {}
            Component::ParentDir => {
                parts.pop();
            }
            Component::Normal(s) => parts.push(s.to_string_lossy().into_owned()),
            Component::Prefix(p) => parts.push(p.as_os_str().to_string_lossy().into_owned()),
        }
    }
    Some(parts)
}

/// Whether `file` inside an `app-data` folder is an exact connection file belonging to `source`.
pub fn is_client_file(source: &str, file: &Path, home: &Path) -> bool {
    let (Some(file_parts), Some(home_parts)) =
        (normalize_client_path(file), normalize_client_path(home))
    else {
        return false;
    };
    if file_parts.len() <= home_parts.len() {
        return false;
    }
    let is_windows_drive = file_parts
        .first()
        .is_some_and(|p| p.len() == 2 && p.as_bytes()[1] == b':');
    let prefix_matches = home_parts.iter().zip(file_parts.iter()).all(|(h, f)| {
        if is_windows_drive {
            h.eq_ignore_ascii_case(f)
        } else {
            h == f
        }
    });
    if !prefix_matches {
        return false;
    }
    let parts: Vec<&str> = file_parts[home_parts.len()..]
        .iter()
        .map(String::as_str)
        .collect();
    let is_ide_seg = |s: &str| {
        !s.is_empty()
            && s.len() <= 64
            && s.bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b'-'))
    };
    match source {
        "tableplus" => {
            parts.len() == 5
                && parts[0] == "Library"
                && parts[1] == "Application Support"
                && matches!(
                    parts[2],
                    "com.tinyapp.TablePlus" | "com.tinyapp.TablePlus-setapp"
                )
                && parts[3] == "Data"
                && matches!(parts[4], "Connections.plist" | "ConnectionGroups.plist")
        }
        "datagrip" => {
            parts.len() == 6
                && ((parts[0] == "Library" && parts[1] == "Application Support")
                    || (parts[0] == "AppData" && parts[1] == "Roaming"))
                && parts[2] == "JetBrains"
                && is_ide_seg(parts[3])
                && parts[4] == "options"
                && matches!(parts[5], "dataSources.xml" | "dataSources.local.xml")
        }
        "dbeaver" => {
            parts.len() == 7
                && parts[0] == "AppData"
                && parts[1] == "Roaming"
                && parts[2] == "DBeaverData"
                && parts[3] == "workspace6"
                && is_ide_seg(parts[4])
                && parts[5] == ".dbeaver"
                && parts[6].starts_with("data-sources")
                && parts[6].ends_with(".json")
                && parts[6][..parts[6].len() - 5]
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
        }
        _ => false,
    }
}

pub fn checked_candidates(candidates: Vec<ImportCandidate>, mut skipped: usize) -> Value {
    let mut found = Vec::new();
    for cand in candidates {
        if found.len() < MAX_IMPORT_CONNECTIONS
            && let Some(clean) = sanitize_connection_draft(&cand.draft)
        {
            let mut item = json!({ "draft": Value::Object(clean) });
            if let Some(origin) = cand.origin {
                item["origin"] = Value::String(origin);
            }
            found.push(item);
        } else {
            skipped += 1;
        }
    }
    json!({
        "canceled": false,
        "found": found,
        "skipped": skipped,
    })
}

pub fn import_candidates(
    source: &str,
    data: Option<&[u8]>,
    sibling: Option<&[u8]>,
    home: &Path,
    picked: &Path,
) -> Value {
    let Some(bytes) = data else {
        return json!({
            "canceled": false,
            "found": [],
            "skipped": 0,
            "error": "unreadable",
        });
    };
    let parsed = match source {
        "lingua" => lingua_candidates(&String::from_utf8_lossy(bytes)),
        "dbeaver" => dbeaver_candidates(&String::from_utf8_lossy(bytes)),
        "datagrip" => {
            let xml = String::from_utf8_lossy(bytes);
            let local = sibling.map(String::from_utf8_lossy);
            let project_dir = picked.parent().and_then(|folder| {
                if folder.file_name().and_then(|n| n.to_str()) == Some(".idea") {
                    folder.parent().map(|p| p.to_string_lossy().into_owned())
                } else {
                    None
                }
            });
            datagrip_candidates(
                &xml,
                local.as_deref(),
                project_dir.as_deref(),
                &home.to_string_lossy(),
            )
        }
        "tableplus" => tableplus_candidates(bytes, sibling, home),
        _ => None,
    };
    match parsed {
        Some((cands, skipped)) => checked_candidates(cands, skipped),
        None => json!({
            "canceled": false,
            "found": [],
            "skipped": 0,
            "error": "unrecognized",
        }),
    }
}

// --------------------------------------------------- Connection URL parser

/// Windows reads any two leading slashes as a network share or a device path.
fn starts_with_two_slashes(value: &str) -> bool {
    matches!(value.as_bytes(), [b'/' | b'\\', b'/' | b'\\', ..])
}

pub(crate) fn is_absolute_local_path(value: &str) -> bool {
    if starts_with_two_slashes(value) {
        return false;
    }
    if value.starts_with('/') {
        return true;
    }
    let bytes = value.as_bytes();
    bytes.len() >= 3
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && matches!(bytes[2], b'/' | b'\\')
}

fn percent_decode(raw: &str) -> String {
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%'
            && i + 2 < bytes.len()
            && let (Some(hi), Some(lo)) = (from_hex(bytes[i + 1]), from_hex(bytes[i + 2]))
        {
            out.push((hi << 4) | lo);
            i += 3;
            continue;
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8(out).unwrap_or_else(|_| raw.to_string())
}

pub(crate) fn default_port_for(engine: &str, ssl_mode: &str) -> u16 {
    if ssl_mode == "disable" {
        return match engine {
            "clickhouse" => 8123,
            "libsql" => 8080,
            "postgres" => 5432,
            "mysql" => 3306,
            "sqlserver" => 1433,
            _ => 443,
        };
    }
    match engine {
        "postgres" => 5432,
        "mysql" => 3306,
        "sqlserver" => 1433,
        "clickhouse" => 8443,
        _ => 443,
    }
}

fn client_default_port(engine: &str) -> u16 {
    if engine == "clickhouse" {
        8123
    } else {
        default_port_for(engine, "prefer")
    }
}

fn map_ssl_param(raw: &str) -> Option<&'static str> {
    match raw.to_ascii_lowercase().as_str() {
        "disable" | "disabled" => Some("disable"),
        "allow" | "prefer" | "preferred" => Some("prefer"),
        "require" | "required" => Some("require"),
        "verify-ca" | "verify_ca" => Some("verify-ca"),
        "verify-full" | "verify_identity" => Some("verify-full"),
        _ => None,
    }
}

fn sqlserver_ssl(encrypt: Option<&str>, trust: Option<&str>) -> &'static str {
    if matches!(encrypt, Some("false" | "no")) {
        return "disable";
    }
    if matches!(trust, Some("true" | "yes")) {
        "require"
    } else {
        "verify-full"
    }
}

/// Parses a connection URL into a password-free draft, matching `parseConnectionUrl`.
pub fn parse_connection_url(raw: &str) -> Option<Map<String, Value>> {
    let input = raw.trim();
    let colon = input.find(':')?;
    let scheme = input[..colon].to_ascii_lowercase();
    if scheme.is_empty()
        || !scheme.as_bytes()[0].is_ascii_alphabetic()
        || !scheme
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'.' | b'-'))
    {
        return None;
    }

    if scheme == "sqlite" || scheme == "duckdb" {
        let rest = &input[colon + 1..];
        let trimmed = if let Some(stripped) = rest.strip_prefix("//") {
            if stripped.starts_with('/')
                || (stripped.len() >= 2
                    && stripped.as_bytes()[0].is_ascii_alphabetic()
                    && stripped.as_bytes()[1] == b':')
            {
                stripped
            } else {
                rest
            }
        } else {
            rest
        };
        let decoded = percent_decode(trimmed);
        if !is_absolute_local_path(&decoded) {
            return None;
        }
        let name = decoded
            .rsplit(['/', '\\'])
            .next()
            .filter(|s| !s.is_empty())
            .unwrap_or(if scheme == "duckdb" {
                "DuckDB"
            } else {
                "SQLite"
            });
        let mut draft = Map::new();
        draft.insert("name".into(), json!(name));
        draft.insert("engine".into(), json!(scheme));
        draft.insert("path".into(), json!(decoded));
        draft.insert("readOnly".into(), json!(false));
        draft.insert("passwordMode".into(), json!("none"));
        return Some(draft);
    }

    if scheme == "libsql" {
        let url = Url::parse(input).ok()?;
        let host = url.host_str()?.trim_matches(['[', ']']);
        if host.is_empty() {
            return None;
        }
        let params: HashMap<String, String> = url
            .query_pairs()
            .map(|(k, v)| (k.into_owned(), v.into_owned()))
            .collect();
        let has_token = params.get("authToken").is_some_and(|v| !v.is_empty());
        let mode = if params.get("tls").map(String::as_str) == Some("0") {
            "disable"
        } else {
            "verify-full"
        };
        let port = url
            .port()
            .unwrap_or_else(|| default_port_for("libsql", mode));
        let name = host
            .split('.')
            .next()
            .filter(|s| !s.is_empty())
            .unwrap_or(host);
        let mut draft = Map::new();
        draft.insert("name".into(), json!(name));
        draft.insert("engine".into(), json!("libsql"));
        draft.insert("host".into(), json!(host));
        draft.insert("port".into(), json!(port));
        draft.insert("ssl".into(), json!({ "mode": mode }));
        draft.insert("readOnly".into(), json!(false));
        draft.insert(
            "passwordMode".into(),
            json!(if has_token { "keychain" } else { "none" }),
        );
        return Some(draft);
    }

    let engine = match scheme.as_str() {
        "postgres" | "postgresql" => "postgres",
        "mysql" => "mysql",
        "sqlserver" | "mssql" => "sqlserver",
        "clickhouse" => "clickhouse",
        _ => return None,
    };

    if engine == "sqlserver" && input.contains(';') {
        return parse_sqlserver_properties(input);
    }

    let url = Url::parse(input).ok()?;
    let host = url.host_str()?.trim_matches(['[', ']']);
    if host.is_empty() {
        return None;
    }
    let database = percent_decode(url.path().trim_start_matches('/'));
    let user = percent_decode(url.username());
    let has_password = url.password().is_some_and(|p| !p.is_empty());

    let mut qmap: HashMap<String, String> = HashMap::new();
    for (k, v) in url.query_pairs() {
        qmap.insert(k.to_ascii_lowercase(), v.into_owned());
    }
    let ssl_param = qmap
        .get("sslmode")
        .or_else(|| qmap.get("ssl-mode"))
        .map(String::as_str)
        .unwrap_or("");
    let ssl_flag = qmap
        .get("ssl")
        .or_else(|| qmap.get("secure"))
        .map(|s| s.to_ascii_lowercase());
    let plain_ch = engine == "clickhouse" && url.port() == Some(8123);
    let mode = if engine == "sqlserver" && qmap.contains_key("encrypt") {
        sqlserver_ssl(
            qmap.get("encrypt")
                .map(|s| s.to_ascii_lowercase())
                .as_deref(),
            qmap.get("trustservercertificate")
                .map(|s| s.to_ascii_lowercase())
                .as_deref(),
        )
    } else if let Some(m) = map_ssl_param(ssl_param) {
        m
    } else if matches!(ssl_flag.as_deref(), Some("true" | "1")) {
        "require"
    } else if matches!(ssl_flag.as_deref(), Some("false" | "0")) || (ssl_flag.is_none() && plain_ch)
    {
        "disable"
    } else {
        "verify-full"
    };
    let port = url.port().unwrap_or_else(|| default_port_for(engine, mode));
    let name = if !database.is_empty() {
        database.as_str()
    } else {
        host
    };

    let mut draft = Map::new();
    draft.insert("name".into(), json!(name));
    draft.insert("engine".into(), json!(engine));
    draft.insert("host".into(), json!(host));
    draft.insert("port".into(), json!(port));
    if !database.is_empty() {
        draft.insert("database".into(), json!(database));
    }
    if !user.is_empty() {
        draft.insert("user".into(), json!(user));
    }
    draft.insert("ssl".into(), json!({ "mode": mode }));
    draft.insert("readOnly".into(), json!(false));
    draft.insert(
        "passwordMode".into(),
        json!(if has_password { "keychain" } else { "none" }),
    );
    Some(draft)
}

fn parse_sqlserver_properties(input: &str) -> Option<Map<String, Value>> {
    let idx = input.find("://")? + 3;
    let rest = &input[idx..];
    let (authority, props_str) = match rest.find(';') {
        Some(semi) => (&rest[..semi], &rest[semi + 1..]),
        None => (rest, ""),
    };
    let auth_trimmed = authority.trim();
    if auth_trimmed.is_empty() {
        return None;
    }
    let without_instance = auth_trimmed.split('\\').next().unwrap_or("");
    let (host, port) = if let Some(after_open) = without_instance.strip_prefix('[') {
        let close = after_open.find(']')?;
        let h = &after_open[..close];
        let rem = &after_open[close + 1..];
        let p = if let Some(port_str) = rem.strip_prefix(':') {
            port_str.parse::<u16>().ok()?
        } else if rem.is_empty() {
            1433
        } else {
            return None;
        };
        (h, p)
    } else if let Some((h, port_str)) = without_instance.split_once(':') {
        (h, port_str.parse::<u16>().ok()?)
    } else {
        (without_instance, 1433)
    };
    if host.is_empty() {
        return None;
    }

    let mut props: HashMap<String, String> = HashMap::new();
    let bytes = props_str.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        let eq = props_str[i..].find('=').map(|p| i + p);
        let semi = props_str[i..].find(';').map(|p| i + p);
        let Some(eq_idx) = eq else { break };
        if semi.is_some_and(|s| s < eq_idx) {
            i = semi.unwrap() + 1;
            continue;
        }
        let key = props_str[i..eq_idx].trim().to_ascii_lowercase();
        let mut j = eq_idx + 1;
        while j < bytes.len() && bytes[j] == b' ' {
            j += 1;
        }
        let val = if j < bytes.len() && bytes[j] == b'{' {
            j += 1;
            let mut acc = String::new();
            loop {
                let close = props_str[j..].find('}').map(|p| j + p)?;
                acc.push_str(&props_str[j..close]);
                if bytes.get(close + 1) == Some(&b'}') {
                    acc.push('}');
                    j = close + 2;
                } else {
                    j = close + 1;
                    break;
                }
            }
            i = props_str[j..]
                .find(';')
                .map(|p| j + p + 1)
                .unwrap_or(bytes.len());
            acc
        } else {
            let end = props_str[j..]
                .find(';')
                .map(|p| j + p)
                .unwrap_or(bytes.len());
            let v = props_str[j..end].trim().to_string();
            i = if end < bytes.len() {
                end + 1
            } else {
                bytes.len()
            };
            v
        };
        props.insert(key, val);
    }

    let database = props
        .get("database")
        .or_else(|| props.get("initial catalog"))
        .filter(|s| !s.is_empty());
    let user = props
        .get("user")
        .or_else(|| props.get("username"))
        .or_else(|| props.get("user id"))
        .or_else(|| props.get("uid"))
        .filter(|s| !s.is_empty());
    let has_pw = props
        .get("password")
        .or_else(|| props.get("pwd"))
        .or_else(|| props.get("passwd"))
        .is_some_and(|s| !s.is_empty());
    let mode = sqlserver_ssl(
        props
            .get("encrypt")
            .map(|s| s.to_ascii_lowercase())
            .as_deref(),
        props
            .get("trustservercertificate")
            .map(|s| s.to_ascii_lowercase())
            .as_deref(),
    );

    let mut draft = Map::new();
    draft.insert(
        "name".into(),
        json!(database.map(String::as_str).unwrap_or(host)),
    );
    draft.insert("engine".into(), json!("sqlserver"));
    draft.insert("host".into(), json!(host));
    draft.insert("port".into(), json!(port));
    if let Some(db) = database {
        draft.insert("database".into(), json!(db));
    }
    if let Some(u) = user {
        draft.insert("user".into(), json!(u));
    }
    draft.insert("ssl".into(), json!({ "mode": mode }));
    draft.insert("readOnly".into(), json!(false));
    draft.insert(
        "passwordMode".into(),
        json!(if has_pw { "keychain" } else { "none" }),
    );
    Some(draft)
}

pub fn draft_from_jdbc_url(raw: &str) -> Option<Map<String, Value>> {
    let trimmed = raw.trim();
    let without_jdbc = strip_ascii_prefix_ignore_case(trimmed, "jdbc:").unwrap_or(trimmed);
    let head = without_jdbc.split(';').next().unwrap_or("");
    let colon = head.find(':')?;
    let scheme = head[..colon].to_ascii_lowercase();
    if scheme == "sqlite" || scheme == "duckdb" {
        let mut path_part = &head[colon + 1..];
        if let Some(rest) = strip_ascii_prefix_ignore_case(path_part, "file:") {
            path_part = rest;
        }
        let path_clean = path_part.split('?').next().unwrap_or("");
        return parse_connection_url(&format!("{scheme}:{path_clean}"));
    }
    let normalized = match scheme.as_str() {
        "postgresql" => format!("postgres:{}", &head[colon + 1..]),
        "mariadb" => format!("mysql:{}", &head[colon + 1..]),
        _ => head.to_string(),
    };
    // Keep only the first host when comma-separated replicas are listed.
    let first_host = if let Some(sep) = normalized.find("://") {
        let after = &normalized[sep + 3..];
        let stop = after.find(['/', '?']).unwrap_or(after.len());
        let auth = &after[..stop];
        if let Some(comma) = auth.find(',') {
            format!(
                "{}{}{}",
                &normalized[..sep + 3],
                &auth[..comma],
                &after[stop..]
            )
        } else {
            normalized
        }
    } else {
        normalized
    };

    let mut draft = parse_connection_url(&first_host)?;
    let host_str = draft.get("host").and_then(Value::as_str).unwrap_or("");
    let db_str = draft.get("database").and_then(Value::as_str).unwrap_or("");
    if format!("{host_str}{db_str}").contains(['(', ')', '=']) {
        return None;
    }
    if draft.get("engine").and_then(Value::as_str) == Some("sqlserver")
        && draft.get("database").is_none()
        && let Some(db) = sqlserver_jdbc_database(trimmed)
    {
        if draft.get("name").and_then(Value::as_str) == Some(host_str) {
            draft.insert("name".into(), json!(db));
        }
        draft.insert("database".into(), json!(db));
    }
    draft.insert("passwordMode".into(), json!("keychain"));
    Some(draft)
}

fn sqlserver_jdbc_database(raw: &str) -> Option<String> {
    for part in raw.split(';').skip(1) {
        if let Some((k, v)) = part.split_once('=') {
            let kl = k.trim().to_ascii_lowercase();
            if kl == "databasename" || kl == "database" {
                let vt = v.trim();
                if !vt.is_empty() {
                    return Some(vt.to_string());
                }
            }
        }
    }
    None
}

// ------------------------------------------------------------ .env parser

fn is_database_url_key(key: &str) -> bool {
    if key == "DIRECT_URL" {
        return true;
    }
    let words: Vec<&str> = key.split('_').collect();
    let Some(engine_idx) = words.iter().position(|w| ENGINE_WORDS.contains(w)) else {
        return false;
    };
    words[engine_idx + 1..]
        .iter()
        .any(|w| *w == "URL" || *w == "URI")
}

fn env_of_file(file: &str) -> Option<&'static str> {
    if file.contains("production") {
        Some("prod")
    } else if file.contains("staging") {
        Some("staging")
    } else if file.contains("development") || file.contains("local") {
        Some("dev")
    } else {
        None
    }
}

fn parse_env_value(raw: &str) -> String {
    let val = raw.trim();
    if let Some(first) = val.chars().next()
        && matches!(first, '"' | '\'' | '`')
        && val.len() > 1
    {
        let rest = &val[1..];
        return match rest.find(first) {
            Some(end) => rest[..end].to_string(),
            None => rest.to_string(),
        };
    }
    let mut prev_ws = false;
    for (idx, ch) in val.char_indices() {
        if ch == '#' && prev_ws {
            return val[..idx].trim().to_string();
        }
        prev_ws = ch.is_whitespace();
    }
    val.to_string()
}

pub fn env_candidates(text: &str, file: &str) -> (Vec<ImportCandidate>, usize) {
    let mut found = Vec::new();
    let mut skipped = 0usize;
    let env = env_of_file(file);
    // JavaScript's trim drops the byte order mark; Rust's keeps it.
    let text = text.strip_prefix('\u{feff}').unwrap_or(text);
    for line in text.split('\n') {
        if utf16_len(line) > MAX_ENV_LINE {
            continue;
        }
        let Some(eq) = line.find('=') else { continue };
        let key_raw = line[..eq].trim();
        let key = key_raw
            .strip_prefix("export")
            .filter(|rest| rest.starts_with(char::is_whitespace))
            .map(str::trim)
            .unwrap_or(key_raw);
        if key.is_empty()
            || key.len() > MAX_ENV_KEY
            || !key.as_bytes()[0].is_ascii_alphabetic() && key.as_bytes()[0] != b'_'
            || !key.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
        {
            continue;
        }
        if !is_database_url_key(&key.to_ascii_uppercase()) {
            continue;
        }
        let raw_val = parse_env_value(&line[eq + 1..]);
        let normalized = if let Some(rest) = strip_ascii_prefix_ignore_case(&raw_val, "mariadb:") {
            format!("mysql:{rest}")
        } else {
            raw_val
        };
        let Some(mut draft) = parse_connection_url(&normalized) else {
            skipped += 1;
            continue;
        };
        if found.len() >= MAX_IMPORT_CONNECTIONS {
            skipped += 1;
            continue;
        }
        let engine = draft.get("engine").and_then(Value::as_str).unwrap_or("");
        if !matches!(engine, "sqlite" | "duckdb") {
            let label = draft
                .get("database")
                .or_else(|| draft.get("host"))
                .and_then(Value::as_str)
                .unwrap_or("");
            let full = format!("{label} ({key})");
            draft.insert("name".into(), json!(utf16_prefix(&full, MAX_NAME_UNITS)));
        }
        if let Some(e) = env {
            draft.insert("env".into(), json!(e));
            draft.insert("readOnly".into(), json!(e == "prod"));
        }
        found.push(ImportCandidate {
            draft,
            origin: Some(format!("{key} · {file}")),
        });
    }
    (found, skipped)
}

// ------------------------------------------------------ Lingua JSON import

pub fn lingua_candidates(text: &str) -> Option<(Vec<ImportCandidate>, usize)> {
    let raw: Value = serde_json::from_str(text).ok()?;
    let obj = raw.as_object()?;
    if obj.get("format").and_then(Value::as_str) != Some(LINGUA_EXPORT_FORMAT) {
        return None;
    }
    let arr = obj.get("connections")?.as_array()?;
    let mut found = Vec::new();
    let mut skipped = 0usize;
    for entry in arr {
        if found.len() < MAX_IMPORT_CONNECTIONS
            && let Some(draft) = entry.as_object().and_then(sanitize_connection_draft)
        {
            found.push(ImportCandidate {
                draft,
                origin: None,
            });
        } else {
            skipped += 1;
        }
    }
    Some((found, skipped))
}

// -------------------------------------------------------- DBeaver importer

fn non_var_str(val: Option<&Value>) -> Option<String> {
    let s = val?.as_str()?.trim();
    if s.is_empty() || s.contains("${") {
        None
    } else {
        Some(s.to_string())
    }
}

/// Reads a text as JavaScript's `Number` does, so `5432.0` and `0x1539` count.
/// Blank and non-finite texts give `None`.
fn js_number(text: &str) -> Option<f64> {
    let text = text.trim();
    let radix = match text.get(..2) {
        Some("0x" | "0X") => 16,
        Some("0o" | "0O") => 8,
        Some("0b" | "0B") => 2,
        _ => 10,
    };
    let number = if radix == 10 {
        text.bytes()
            .all(|b| b.is_ascii_digit() || matches!(b, b'+' | b'-' | b'.' | b'e' | b'E'))
            .then(|| text.parse().ok())?
    } else {
        Some(&text[2..])
            .filter(|digits| !digits.is_empty())?
            .chars()
            .try_fold(0.0, |n, c| {
                Some(n * f64::from(radix) + f64::from(c.to_digit(radix)?))
            })
    };
    number.filter(|n: &f64| n.is_finite())
}

fn port_from_number(n: f64) -> Option<u16> {
    (n.fract() == 0.0 && (1.0..=65_535.0).contains(&n)).then_some(n as u16)
}

fn port_from_json(val: Option<&Value>) -> Option<u16> {
    let n = match val? {
        Value::Number(num) => num.as_f64()?,
        Value::String(s) => js_number(s)?,
        _ => return None,
    };
    port_from_number(n)
}

fn dbeaver_engine(conn: &Map<String, Value>) -> Option<&'static str> {
    const MAP: &[(&str, &str)] = &[
        ("postgresql", "postgres"),
        ("postgres", "postgres"),
        ("mysql", "mysql"),
        ("mariadb", "mysql"),
        ("sqlite", "sqlite"),
        ("duckdb", "duckdb"),
        ("sqlserver", "sqlserver"),
        ("mssql", "sqlserver"),
        ("clickhouse", "clickhouse"),
    ];
    for field in ["provider", "driver"] {
        if let Some(v) = non_var_str(conn.get(field)) {
            let lower = v.to_ascii_lowercase();
            for (needle, eng) in MAP {
                if lower.starts_with(needle) || lower.contains(needle) {
                    return Some(eng);
                }
            }
        }
    }
    None
}

type JsonObj = Map<String, Value>;

fn dbeaver_handler<'a>(cfg: &'a JsonObj, id: &str) -> Option<(&'a JsonObj, &'a JsonObj)> {
    let h = cfg.get("handlers")?.as_object()?.get(id)?.as_object()?;
    if h.get("enabled").and_then(Value::as_bool) != Some(true) {
        return None;
    }
    let props = h.get("properties")?.as_object()?;
    Some((h, props))
}

fn dbeaver_user(record: &Map<String, Value>) -> Option<String> {
    non_var_str(record.get("user")).or_else(|| {
        record
            .get("credentials")
            .and_then(Value::as_object)
            .and_then(|c| non_var_str(c.get("user")))
    })
}

fn dbeaver_ssh(cfg: &Map<String, Value>) -> Result<Option<Value>, ()> {
    let Some((tunnel, props)) = dbeaver_handler(cfg, "ssh_tunnel") else {
        return Ok(None);
    };
    let Some(host) = non_var_str(props.get("host")) else {
        return Err(());
    };
    let Some(user) = dbeaver_user(tunnel).or_else(|| non_var_str(props.get("user"))) else {
        return Err(());
    };
    let auth_type = non_var_str(props.get("authType")).map(|s| s.to_ascii_uppercase());
    let key_path = non_var_str(props.get("keyPath"));
    let (auth, include_key) = if auth_type.as_deref() == Some("PUBLIC_KEY") && key_path.is_some() {
        ("key", true)
    } else if auth_type.as_deref() == Some("AGENT") {
        ("agent", false)
    } else {
        ("password", false)
    };
    let mut ssh = Map::new();
    ssh.insert("host".into(), json!(host));
    ssh.insert(
        "port".into(),
        json!(port_from_json(props.get("port")).unwrap_or(22)),
    );
    ssh.insert("user".into(), json!(user));
    ssh.insert("auth".into(), json!(auth));
    if include_key && let Some(kp) = key_path {
        ssh.insert("keyPath".into(), json!(kp));
    }
    ssh.insert(
        "secretMode".into(),
        json!(if auth == "password" {
            "keychain"
        } else {
            "none"
        }),
    );
    Ok(Some(Value::Object(ssh)))
}

fn dbeaver_ssl(cfg: &Map<String, Value>, engine: &str) -> Value {
    let handler_id = match engine {
        "postgres" => "postgre_ssl",
        "mysql" => "mysql_ssl",
        _ => return json!({ "mode": "prefer" }),
    };
    let Some((_, props)) = dbeaver_handler(cfg, handler_id) else {
        return json!({ "mode": "prefer" });
    };
    let mode = if engine == "postgres" {
        let raw = non_var_str(props.get("sslMode")).map(|s| s.to_ascii_lowercase());
        match raw.as_deref() {
            Some("disable") => "disable",
            Some("allow" | "prefer") => "prefer",
            Some("verify-ca") => "verify-ca",
            Some("verify-full") => "verify-full",
            _ => "require",
        }
    } else if props.get("ssl.verify.server") == Some(&Value::Bool(true))
        || props.get("ssl.verify.server").and_then(Value::as_str) == Some("true")
    {
        "verify-full"
    } else {
        "require"
    };
    let pick_abs = |keys: &[&str]| {
        keys.iter()
            .find_map(|k| non_var_str(props.get(*k)).filter(|p| is_absolute_local_path(p)))
    };
    let mut ssl = Map::new();
    ssl.insert("mode".into(), json!(mode));
    if let Some(ca) = pick_abs(&["ssl.ca.cert", "rootCert"]) {
        ssl.insert("caPath".into(), json!(ca));
    }
    if let Some(cert) = pick_abs(&["ssl.client.cert", "clientCert"]) {
        ssl.insert("certPath".into(), json!(cert));
    }
    if let Some(key) = pick_abs(&["ssl.client.key", "clientKey"]) {
        ssl.insert("keyPath".into(), json!(key));
    }
    Value::Object(ssl)
}

pub fn dbeaver_candidates(text: &str) -> Option<(Vec<ImportCandidate>, usize)> {
    let raw: Value = serde_json::from_str(text).ok()?;
    let conns = raw.as_object()?.get("connections")?.as_object()?;
    let mut found = Vec::new();
    let mut skipped = 0usize;
    for value in conns.values() {
        let Some(obj) = value.as_object() else {
            skipped += 1;
            continue;
        };
        let Some(cfg) = obj.get("configuration").and_then(Value::as_object) else {
            skipped += 1;
            continue;
        };
        let Some(engine) = dbeaver_engine(obj) else {
            skipped += 1;
            continue;
        };
        let name = non_var_str(obj.get("name")).unwrap_or_default();
        let name = utf16_prefix(&name, MAX_NAME_UNITS);
        if name.is_empty() || found.len() >= MAX_IMPORT_CONNECTIONS {
            skipped += 1;
            continue;
        }
        let group =
            non_var_str(obj.get("folder")).map(|g| utf16_prefix(&g, MAX_GROUP_UNITS).to_string());
        let env =
            non_var_str(cfg.get("type")).and_then(|t| match t.to_ascii_lowercase().as_str() {
                "dev" => Some("dev"),
                "test" => Some("staging"),
                "prod" => Some("prod"),
                _ => None,
            });
        let read_only = obj.get("read-only").and_then(Value::as_bool) == Some(true)
            || cfg.get("read-only").and_then(Value::as_bool) == Some(true)
            || env == Some("prod");

        let mut draft = Map::new();
        draft.insert("name".into(), json!(name));
        draft.insert("engine".into(), json!(engine));
        draft.insert("readOnly".into(), json!(read_only));
        if let Some(g) = group {
            draft.insert("group".into(), json!(g));
        }
        if let Some(e) = env {
            draft.insert("env".into(), json!(e));
        }

        if matches!(engine, "sqlite" | "duckdb") {
            let db_path = non_var_str(cfg.get("database")).or_else(|| {
                non_var_str(cfg.get("url")).map(|u| {
                    strip_ascii_prefix_ignore_case(&u, "jdbc:sqlite:")
                        .or_else(|| strip_ascii_prefix_ignore_case(&u, "jdbc:duckdb:"))
                        .map(str::to_string)
                        .unwrap_or(u)
                })
            });
            let Some(p) = db_path.filter(|p| is_absolute_local_path(p)) else {
                skipped += 1;
                continue;
            };
            draft.insert("path".into(), json!(p));
            draft.insert("passwordMode".into(), json!("none"));
        } else {
            let Ok(ssh) = dbeaver_ssh(cfg) else {
                skipped += 1;
                continue;
            };
            let user = dbeaver_user(cfg);
            if let Some(host) = non_var_str(cfg.get("host")) {
                let port =
                    port_from_json(cfg.get("port")).unwrap_or_else(|| client_default_port(engine));
                draft.insert("host".into(), json!(host));
                draft.insert("port".into(), json!(port));
                if let Some(db) = non_var_str(cfg.get("database")) {
                    draft.insert("database".into(), json!(db));
                }
                if let Some(u) = user {
                    draft.insert("user".into(), json!(u));
                }
                draft.insert("ssl".into(), dbeaver_ssl(cfg, engine));
                draft.insert("passwordMode".into(), json!("keychain"));
            } else if let Some(url_str) = non_var_str(cfg.get("url"))
                && let Some(mut from_url) = draft_from_jdbc_url(&url_str)
                && from_url.get("engine").and_then(Value::as_str) == Some(engine)
            {
                for (k, v) in draft {
                    from_url.insert(k, v);
                }
                if let Some(u) = user {
                    from_url.insert("user".into(), json!(u));
                }
                from_url.insert("ssl".into(), dbeaver_ssl(cfg, engine));
                draft = from_url;
            } else {
                skipped += 1;
                continue;
            }
            if let Some(ssh_val) = ssh {
                draft.insert("ssh".into(), ssh_val);
            }
        }
        found.push(ImportCandidate {
            draft,
            origin: None,
        });
    }
    Some((found, skipped))
}

// ------------------------------------------------------- DataGrip importer

fn xml_unescape(text: &str) -> String {
    let bytes = text.as_bytes();
    let mut out = String::with_capacity(text.len());
    let mut i = 0;
    while let Some(amp) = text[i..].find('&') {
        out.push_str(&text[i..i + amp]);
        let start = i + amp;
        let search_end = (start + 1 + 12).min(bytes.len());
        if let Some(rel_semi) = bytes[start + 1..search_end].iter().position(|&b| b == b';') {
            let entity = &text[start + 1..start + 1 + rel_semi];
            if entity.is_ascii() {
                let decoded = match entity.to_ascii_lowercase().as_str() {
                    "amp" => Some("&".to_string()),
                    "lt" => Some("<".to_string()),
                    "gt" => Some(">".to_string()),
                    "quot" => Some("\"".to_string()),
                    "apos" => Some("'".to_string()),
                    other => {
                        if let Some(hex) = other.strip_prefix("#x") {
                            u32::from_str_radix(hex, 16)
                                .ok()
                                .and_then(char::from_u32)
                                .map(|c| c.to_string())
                        } else if let Some(dec) = other.strip_prefix('#') {
                            dec.parse::<u32>()
                                .ok()
                                .and_then(char::from_u32)
                                .map(|c| c.to_string())
                        } else {
                            None
                        }
                    }
                };
                if let Some(rep) = decoded {
                    out.push_str(&rep);
                    i = start + 1 + rel_semi + 1;
                    continue;
                }
            }
        }
        out.push('&');
        i = start + 1;
    }
    out.push_str(&text[i..]);
    out
}

fn clean_xml_text(raw: Option<&str>) -> Option<String> {
    let s = xml_unescape(raw?).replace(['\u{200B}', '\u{200C}', '\u{200D}', '\u{FEFF}'], "");
    let trimmed = s.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_string())
    }
}

fn xml_between<'a>(text: &'a str, tag: &str) -> Option<&'a str> {
    let open = format!("<{tag}>");
    let close = format!("</{tag}>");
    let start = text.find(&open)? + open.len();
    let end = text[start..].find(&close)? + start;
    Some(&text[start..end])
}

fn parse_xml_attrs(head: &str) -> HashMap<String, String> {
    let mut attrs = HashMap::new();
    let bytes = head.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        let name_start = i;
        while i < bytes.len()
            && (bytes[i].is_ascii_alphanumeric() || matches!(bytes[i], b'_' | b'-'))
        {
            i += 1;
        }
        if i == name_start || i + 1 >= bytes.len() || bytes[i] != b'=' || bytes[i + 1] != b'"' {
            i += 1;
            continue;
        }
        let key = &head[name_start..i];
        let val_start = i + 2;
        let Some(val_rel_end) = head[val_start..].find('"') else {
            break;
        };
        let val = &head[val_start..val_start + val_rel_end];
        attrs.insert(key.to_string(), val.to_string());
        i = val_start + val_rel_end + 1;
    }
    attrs
}

fn extract_data_sources(xml: &str) -> Vec<(HashMap<String, String>, String)> {
    const OPEN: &str = "<data-source";
    const MAX_HEAD: usize = 8 * 1024;
    let mut out = Vec::new();
    let mut from = 0usize;
    while let Some(rel_start) = xml[from..].find(OPEN) {
        let start = from + rel_start;
        let Some(rel_end) = xml[start..].find('>') else {
            break;
        };
        let head_end = start + rel_end;
        let head = &xml[start + OPEN.len()..head_end];
        if (!head.is_empty()
            && !head
                .chars()
                .next()
                .is_some_and(|c| c.is_whitespace() || c == '/'))
            || head.len() > MAX_HEAD
        {
            from = head_end + 1;
            continue;
        }
        let self_closing = head.ends_with('/');
        let (body, close) = if self_closing {
            ("", head_end)
        } else {
            let Some(rel_close) = xml[head_end..].find("</data-source>") else {
                break;
            };
            let close_pos = head_end + rel_close;
            (&xml[head_end + 1..close_pos], close_pos)
        };
        out.push((parse_xml_attrs(head), body.to_string()));
        from = close + 1;
    }
    out
}

/// What dataSources.local.xml adds to one source.
struct DataGripLocal {
    tunnelled: bool,
    user: Option<String>,
    ssl: Value,
}

impl DataGripLocal {
    fn read(body: &str, expand: &dyn Fn(&str) -> String) -> Self {
        let block = xml_between(body, "ssl-config")
            .filter(|ssl| clean_xml_text(xml_between(ssl, "enabled")).as_deref() == Some("true"));
        let mut ssl = Map::new();
        let mode = match block
            .map(|ssl| clean_xml_text(xml_between(ssl, "mode")))
            .as_ref()
            .map(Option::as_deref)
        {
            None | Some(Some("PREFER")) => "prefer",
            Some(Some("DISABLE")) => "disable",
            Some(Some("VERIFY_CA")) => "verify-ca",
            Some(Some("VERIFY_FULL")) => "verify-full",
            Some(_) => "require",
        };
        ssl.insert("mode".into(), json!(mode));
        for (tag, field) in [
            ("ca-cert", "caPath"),
            ("client-cert", "certPath"),
            ("client-key", "keyPath"),
        ] {
            if let Some(path) = block.and_then(|ssl| clean_xml_text(xml_between(ssl, tag))) {
                ssl.insert(field.into(), json!(expand(&path)));
            }
        }
        Self {
            tunnelled: xml_between(body, "ssh-properties")
                .is_some_and(|s| s.contains("<enabled>true</enabled>")),
            user: clean_xml_text(xml_between(body, "user-name")),
            ssl: Value::Object(ssl),
        }
    }
}

pub fn datagrip_candidates(
    xml: &str,
    local: Option<&str>,
    project_dir: Option<&str>,
    home: &str,
) -> Option<(Vec<ImportCandidate>, usize)> {
    if !xml.contains("<component") || !xml.contains("name=\"DataSourceManagerImpl\"") {
        return None;
    }
    let expand = |v: &str| {
        let pdir = project_dir.unwrap_or("$PROJECT_DIR$");
        v.replace("$PROJECT_DIR$", pdir)
            .replace("$ProjectFileDir$", pdir)
            .replace("$USER_HOME$", home)
    };
    // Read once here: many sources can name the same large local entry.
    let locals: HashMap<String, DataGripLocal> = local
        .map(extract_data_sources)
        .unwrap_or_default()
        .into_iter()
        .map(|(attrs, body)| {
            let uuid = attrs.get("uuid").cloned().unwrap_or_default();
            (uuid, DataGripLocal::read(&body, &expand))
        })
        .collect();
    let no_local = DataGripLocal::read("", &expand);
    let mut found = Vec::new();
    let mut skipped = 0usize;
    for (attrs, body) in extract_data_sources(xml) {
        let uuid = attrs.get("uuid").map(String::as_str).unwrap_or("");
        let extra = locals.get(uuid).unwrap_or(&no_local);
        let url = clean_xml_text(xml_between(&body, "jdbc-url"));
        let from_url = url.as_deref().and_then(|u| draft_from_jdbc_url(&expand(u)));
        let name = clean_xml_text(attrs.get("name").map(String::as_str))
            .map(|n| utf16_prefix(&n, MAX_NAME_UNITS).to_string());
        let (Some(mut draft), Some(name_str)) = (from_url, name) else {
            skipped += 1;
            continue;
        };
        if extra.tunnelled || found.len() >= MAX_IMPORT_CONNECTIONS {
            skipped += 1;
            continue;
        }
        draft.insert("name".into(), json!(name_str));
        if let Some(group) = clean_xml_text(attrs.get("group").map(String::as_str)) {
            draft.insert("group".into(), json!(utf16_prefix(&group, MAX_GROUP_UNITS)));
        }
        let engine = draft.get("engine").and_then(Value::as_str).unwrap_or("");
        if !matches!(engine, "sqlite" | "duckdb") {
            if let Some(user) = &extra.user {
                draft.insert("user".into(), json!(user));
            }
            draft.insert("ssl".into(), extra.ssl.clone());
        }
        found.push(ImportCandidate {
            draft,
            origin: None,
        });
    }
    Some((found, skipped))
}

// ------------------------------------------- Plist (XML & bplist00) parser

#[derive(Debug, Clone)]
pub enum PlistValue {
    String(String),
    Number(f64),
    Bool(bool),
    Null,
    Array(Vec<Rc<PlistValue>>),
    Dict(HashMap<String, Rc<PlistValue>>),
}

impl PlistValue {
    fn as_dict(&self) -> Option<&HashMap<String, Rc<PlistValue>>> {
        match self {
            Self::Dict(d) => Some(d),
            _ => None,
        }
    }

    fn as_str_trimmed(&self) -> Option<String> {
        match self {
            Self::String(s) => {
                let t = s.trim();
                if t.is_empty() {
                    None
                } else {
                    Some(t.to_string())
                }
            }
            _ => None,
        }
    }

    fn as_flag(&self) -> bool {
        match self {
            Self::Bool(b) => *b,
            Self::Number(n) => (*n - 1.0).abs() < f64::EPSILON,
            _ => false,
        }
    }
}

pub fn parse_plist(data: &[u8]) -> Option<Rc<PlistValue>> {
    if data.starts_with(b"bplist00") {
        return if data.len() > 40 {
            parse_binary_plist(data)
        } else {
            None
        };
    }
    parse_xml_plist(&String::from_utf8_lossy(data))
}

#[derive(Debug)]
enum XmlTok {
    Tag {
        name: String,
        close: bool,
        empty: bool,
    },
    Text {
        text: String,
        raw: bool,
    },
}

fn tokenize_xml_plist(text: &str) -> Option<Vec<XmlTok>> {
    let mut tokens = Vec::new();
    let mut at = 0usize;
    while at < text.len() {
        let Some(rel_open) = text[at..].find('<') else {
            tokens.push(XmlTok::Text {
                text: text[at..].to_string(),
                raw: false,
            });
            break;
        };
        let open = at + rel_open;
        if open != at {
            tokens.push(XmlTok::Text {
                text: text[at..open].to_string(),
                raw: false,
            });
        }
        if text[open..].starts_with("<![CDATA[") {
            let end = text[open + 9..].find("]]>")? + open + 9;
            tokens.push(XmlTok::Text {
                text: text[open + 9..end].to_string(),
                raw: true,
            });
            at = end + 3;
            continue;
        }
        if text[open..].starts_with("<!--") {
            let end = text[open + 4..].find("-->")? + open + 4;
            at = end + 3;
            continue;
        }
        let end = text[open..].find('>')? + open;
        at = end + 1;
        let inner = &text[open + 1..end];
        if inner.starts_with('?') || inner.starts_with('!') {
            continue;
        }
        let close = inner.starts_with('/');
        let name_slice = if close { &inner[1..] } else { inner };
        let name: String = name_slice
            .chars()
            .take(32)
            .take_while(|c| c.is_ascii_alphabetic())
            .collect();
        if name.is_empty() {
            return None;
        }
        tokens.push(XmlTok::Tag {
            name: name.to_ascii_lowercase(),
            close,
            empty: !close && inner.ends_with('/'),
        });
    }
    Some(tokens)
}

fn parse_xml_plist(text: &str) -> Option<Rc<PlistValue>> {
    let tokens = tokenize_xml_plist(text)?;
    let start = tokens.iter().position(|t| {
        matches!(
            t,
            XmlTok::Tag {
                name,
                close: false,
                ..
            } if name == "plist"
        )
    })? + 1;
    let mut idx = start;
    parse_xml_plist_value(&tokens, &mut idx, 0)
}

fn parse_xml_plist_value(
    tokens: &[XmlTok],
    idx: &mut usize,
    depth: usize,
) -> Option<Rc<PlistValue>> {
    if depth > 64 {
        return None;
    }
    while matches!(tokens.get(*idx), Some(XmlTok::Text { .. })) {
        *idx += 1;
    }
    let XmlTok::Tag { name, close, empty } = tokens.get(*idx)? else {
        return None;
    };
    if *close {
        return None;
    }
    let tag = name.as_str();
    *idx += 1;
    if *empty {
        return Some(Rc::new(match tag {
            "true" => PlistValue::Bool(true),
            "false" => PlistValue::Bool(false),
            "array" => PlistValue::Array(Vec::new()),
            "dict" => PlistValue::Dict(HashMap::new()),
            "string" => PlistValue::String(String::new()),
            _ => PlistValue::Null,
        }));
    }
    if tag == "array" || tag == "dict" {
        let mut list = Vec::new();
        let mut dict = HashMap::new();
        loop {
            while matches!(tokens.get(*idx), Some(XmlTok::Text { .. })) {
                *idx += 1;
            }
            match tokens.get(*idx)? {
                XmlTok::Tag {
                    name: close_name,
                    close: true,
                    ..
                } if close_name == tag => {
                    *idx += 1;
                    return Some(Rc::new(if tag == "array" {
                        PlistValue::Array(list)
                    } else {
                        PlistValue::Dict(dict)
                    }));
                }
                _ => {
                    if tag == "array" {
                        list.push(parse_xml_plist_value(tokens, idx, depth + 1)?);
                    } else {
                        let key_val = parse_xml_plist_value(tokens, idx, depth + 1)?;
                        let PlistValue::String(k) = key_val.as_ref() else {
                            return None;
                        };
                        let v = parse_xml_plist_value(tokens, idx, depth + 1)?;
                        if k != "__proto__" {
                            dict.insert(k.clone(), v);
                        }
                    }
                }
            }
        }
    }
    let mut text = String::new();
    while let Some(XmlTok::Text { text: part, raw }) = tokens.get(*idx) {
        if *raw {
            text.push_str(part);
        } else {
            text.push_str(&xml_unescape(part));
        }
        *idx += 1;
    }
    match tokens.get(*idx)? {
        XmlTok::Tag {
            name: close_name,
            close: true,
            ..
        } if close_name == tag => {
            *idx += 1;
        }
        _ => return None,
    }
    Some(Rc::new(match tag {
        "string" | "key" => PlistValue::String(text),
        "integer" | "real" => PlistValue::Number(text.trim().parse::<f64>().ok()?),
        _ => PlistValue::Null,
    }))
}

fn read_be_uint(data: &[u8], at: usize, size: usize) -> Option<usize> {
    if size == 0 || size > 8 || at + size > data.len() {
        return None;
    }
    let mut val = 0u64;
    for b in &data[at..at + size] {
        val = (val << 8) | (*b as u64);
    }
    usize::try_from(val).ok()
}

fn parse_binary_plist(data: &[u8]) -> Option<Rc<PlistValue>> {
    if data.len() < 40 {
        return None;
    }
    let trailer = &data[data.len() - 32..];
    let offset_size = trailer[6] as usize;
    let ref_size = trailer[7] as usize;
    let count = usize::try_from(u64::from_be_bytes(trailer[8..16].try_into().ok()?)).ok()?;
    let top = usize::try_from(u64::from_be_bytes(trailer[16..24].try_into().ok()?)).ok()?;
    let table_at = usize::try_from(u64::from_be_bytes(trailer[24..32].try_into().ok()?)).ok()?;
    if offset_size == 0
        || ref_size == 0
        || count > 1_000_000
        || table_at.checked_add(count.checked_mul(offset_size)?)? > data.len()
    {
        return None;
    }
    let mut seen = Vec::new();
    let mut built: HashMap<usize, Rc<PlistValue>> = HashMap::new();
    read_bplist_object(
        data,
        offset_size,
        ref_size,
        count,
        table_at,
        top,
        &mut seen,
        &mut built,
        &mut data.len(),
    )
}

#[allow(clippy::too_many_arguments)]
fn read_bplist_object(
    data: &[u8],
    offset_size: usize,
    ref_size: usize,
    count: usize,
    table_at: usize,
    obj_ref: usize,
    seen: &mut Vec<usize>,
    built: &mut HashMap<usize, Rc<PlistValue>>,
    unread: &mut usize,
) -> Option<Rc<PlistValue>> {
    if let Some(existing) = built.get(&obj_ref) {
        return Some(Rc::clone(existing));
    }
    if obj_ref >= count || seen.len() > 64 || seen.contains(&obj_ref) {
        return None;
    }
    seen.push(obj_ref);
    let at0 = read_be_uint(data, table_at + obj_ref * offset_size, offset_size)?;
    let marker = *data.get(at0)?;
    let kind = marker >> 4;
    let mut length = (marker & 0x0f) as usize;
    let mut at = at0 + 1;

    let result = match kind {
        0 => Some(match marker {
            0x09 => PlistValue::Bool(true),
            0x08 => PlistValue::Bool(false),
            _ => PlistValue::Null,
        }),
        1 => {
            let size = 1usize.checked_shl(length as u32)?;
            let val = read_be_uint(data, at, size)?;
            Some(PlistValue::Number(val as f64))
        }
        2 => {
            if length == 3 {
                let slice: [u8; 8] = data.get(at..at + 8)?.try_into().ok()?;
                Some(PlistValue::Number(f64::from_be_bytes(slice)))
            } else if length == 2 {
                let slice: [u8; 4] = data.get(at..at + 4)?.try_into().ok()?;
                Some(PlistValue::Number(f32::from_be_bytes(slice) as f64))
            } else {
                Some(PlistValue::Null)
            }
        }
        _ => {
            if length == 0x0f && kind >= 4 {
                let len_marker = *data.get(at)?;
                let size = 1usize.checked_shl((len_marker & 0x0f) as u32)?;
                length = read_be_uint(data, at + 1, size)?;
                at += 1 + size;
            }
            let width = match kind {
                6 => 2,
                10 => ref_size,
                13 => ref_size.checked_mul(2)?,
                _ => 1,
            };
            let byte_len = length.checked_mul(width)?;
            // Objects that share bytes would multiply the memory a small file takes.
            *unread = unread.checked_sub(byte_len)?;
            if at.checked_add(byte_len)? > data.len() {
                None
            } else {
                match kind {
                    5 => {
                        let s: String = data[at..at + length].iter().map(|&b| b as char).collect();
                        Some(PlistValue::String(s))
                    }
                    6 => {
                        let units: Vec<u16> = data[at..at + length * 2]
                            .as_chunks::<2>()
                            .0
                            .iter()
                            .map(|c| u16::from_be_bytes([c[0], c[1]]))
                            .collect();
                        Some(PlistValue::String(String::from_utf16_lossy(&units)))
                    }
                    10 => {
                        let mut arr = Vec::with_capacity(length.min(1024));
                        for i in 0..length {
                            let r = read_be_uint(data, at + i * ref_size, ref_size)?;
                            arr.push(read_bplist_object(
                                data,
                                offset_size,
                                ref_size,
                                count,
                                table_at,
                                r,
                                seen,
                                built,
                                unread,
                            )?);
                        }
                        Some(PlistValue::Array(arr))
                    }
                    13 => {
                        let mut dict = HashMap::new();
                        for i in 0..length {
                            let kr = read_be_uint(data, at + i * ref_size, ref_size)?;
                            let vr = read_be_uint(data, at + (length + i) * ref_size, ref_size)?;
                            let key = read_bplist_object(
                                data,
                                offset_size,
                                ref_size,
                                count,
                                table_at,
                                kr,
                                seen,
                                built,
                                unread,
                            )?;
                            if let PlistValue::String(k) = key.as_ref() {
                                let val = read_bplist_object(
                                    data,
                                    offset_size,
                                    ref_size,
                                    count,
                                    table_at,
                                    vr,
                                    seen,
                                    built,
                                    unread,
                                )?;
                                if k != "__proto__" {
                                    dict.insert(k.clone(), val);
                                }
                            }
                        }
                        Some(PlistValue::Dict(dict))
                    }
                    _ => Some(PlistValue::Null),
                }
            }
        }
    };
    seen.pop();
    result.map(|v| {
        let rc = Rc::new(v);
        built.insert(obj_ref, Rc::clone(&rc));
        rc
    })
}

// ------------------------------------------------------ TablePlus importer

fn tableplus_key_path(name: Option<&str>, home: &Path) -> Option<String> {
    let n = name?;
    if let Some(rest) = n.strip_prefix("~/") {
        return Some(home.join(rest).to_string_lossy().into_owned());
    }
    if is_absolute_local_path(n) {
        return Some(n.to_string());
    }
    if n.contains('/') {
        None
    } else {
        Some(home.join(".ssh").join(n).to_string_lossy().into_owned())
    }
}

fn tableplus_ssl(entry: &HashMap<String, Rc<PlistValue>>, driver: &str) -> Value {
    let index = match entry.get("tLSMode").map(Rc::as_ref) {
        Some(PlistValue::Number(n)) if *n >= 0.0 => *n as usize,
        _ => 0,
    };
    let table: &[&str] = match driver {
        "postgresql" => &[
            "prefer",
            "disable",
            "require",
            "prefer",
            "verify-ca",
            "verify-full",
        ],
        "mysql" => &["prefer", "disable", "require", "verify-ca", "verify-full"],
        "mariadb" => &["prefer", "require", "verify-full"],
        _ => &[],
    };
    let mode = table.get(index).copied().unwrap_or("prefer");
    let mut ssl = Map::new();
    ssl.insert("mode".into(), json!(mode));
    if let Some(PlistValue::Array(paths)) = entry.get("TlsKeyPaths").map(Rc::as_ref) {
        let abs_at = |i: usize| {
            paths
                .get(i)
                .map(Rc::as_ref)
                .and_then(PlistValue::as_str_trimmed)
                .filter(|p| is_absolute_local_path(p))
        };
        if let Some(ca) = abs_at(2) {
            ssl.insert("caPath".into(), json!(ca));
        }
        if let Some(cert) = abs_at(1) {
            ssl.insert("certPath".into(), json!(cert));
        }
        if let Some(key) = abs_at(0) {
            ssl.insert("keyPath".into(), json!(key));
        }
    }
    Value::Object(ssl)
}

fn tableplus_ssh(
    entry: &HashMap<String, Rc<PlistValue>>,
    home: &Path,
) -> Result<Option<Value>, ()> {
    if !entry
        .get("isOverSSH")
        .map(Rc::as_ref)
        .is_some_and(PlistValue::as_flag)
    {
        return Ok(None);
    }
    let Some(host) = entry
        .get("ServerAddress")
        .map(Rc::as_ref)
        .and_then(PlistValue::as_str_trimmed)
    else {
        return Err(());
    };
    let Some(user) = entry
        .get("ServerUser")
        .map(Rc::as_ref)
        .and_then(PlistValue::as_str_trimmed)
    else {
        return Err(());
    };
    // A port that is not one leaves the connection out: 22 could be another server.
    let port = match entry
        .get("ServerPort")
        .map(Rc::as_ref)
        .and_then(PlistValue::as_str_trimmed)
    {
        None => 22,
        Some(raw) => js_number(&raw).and_then(port_from_number).ok_or(())?,
    };

    if entry
        .get("isUsePrivateKey")
        .map(Rc::as_ref)
        .is_some_and(PlistValue::as_flag)
    {
        let key_name = entry
            .get("ServerPrivateKeyName")
            .map(Rc::as_ref)
            .and_then(PlistValue::as_str_trimmed);
        let Some(file) = tableplus_key_path(key_name.as_deref(), home) else {
            return Err(());
        };
        return Ok(Some(json!({
            "host": host,
            "port": port,
            "user": user,
            "auth": "key",
            "keyPath": file,
            "secretMode": "none",
        })));
    }
    let pw_none = matches!(entry.get("ServerPasswordMode").map(Rc::as_ref), Some(PlistValue::Number(n)) if (*n - 2.0).abs() < f64::EPSILON);
    Ok(Some(json!({
        "host": host,
        "port": port,
        "user": user,
        "auth": "password",
        "secretMode": if pw_none { "none" } else { "keychain" },
    })))
}

pub fn tableplus_candidates(
    data: &[u8],
    groups: Option<&[u8]>,
    home: &Path,
) -> Option<(Vec<ImportCandidate>, usize)> {
    let root = parse_plist(data)?;
    let PlistValue::Array(items) = root.as_ref() else {
        return None;
    };
    if !items.iter().all(|v| {
        v.as_dict()
            .is_some_and(|d| d.contains_key("ConnectionName") || d.contains_key("Driver"))
    }) {
        return None;
    }
    let mut group_names: HashMap<String, String> = HashMap::new();
    if let Some(groups_root) = groups.and_then(parse_plist)
        && let PlistValue::Array(g_arr) = groups_root.as_ref()
    {
        for g in g_arr {
            if let Some(d) = g.as_dict()
                && let (Some(id), Some(name)) = (
                    d.get("ID")
                        .map(Rc::as_ref)
                        .and_then(PlistValue::as_str_trimmed),
                    d.get("Name")
                        .map(Rc::as_ref)
                        .and_then(PlistValue::as_str_trimmed),
                )
            {
                group_names.insert(id, name);
            }
        }
    }

    let mut found = Vec::new();
    let mut skipped = 0usize;
    for item in items {
        let Some(entry) = item.as_dict() else {
            skipped += 1;
            continue;
        };
        let driver = entry
            .get("Driver")
            .map(Rc::as_ref)
            .and_then(PlistValue::as_str_trimmed)
            .map(|s| s.to_ascii_lowercase())
            .unwrap_or_default();
        let engine = match driver.as_str() {
            "postgresql" => Some("postgres"),
            "mysql" | "mariadb" => Some("mysql"),
            "sqlite" => Some("sqlite"),
            "duckdb" => Some("duckdb"),
            "sqlserver" | "microsoftsqlserver" => Some("sqlserver"),
            "clickhouse" => Some("clickhouse"),
            _ => None,
        };
        let Some(engine) = engine else {
            skipped += 1;
            continue;
        };
        let Some(name_raw) = entry
            .get("ConnectionName")
            .map(Rc::as_ref)
            .and_then(PlistValue::as_str_trimmed)
        else {
            skipped += 1;
            continue;
        };
        if found.len() >= MAX_IMPORT_CONNECTIONS {
            skipped += 1;
            continue;
        }
        let name = utf16_prefix(&name_raw, MAX_NAME_UNITS);
        let env = entry
            .get("Enviroment")
            .map(Rc::as_ref)
            .and_then(PlistValue::as_str_trimmed)
            .and_then(|e| match e.to_ascii_lowercase().as_str() {
                "local" | "development" => Some("dev"),
                "testing" | "staging" => Some("staging"),
                "production" => Some("prod"),
                _ => None,
            });
        let group = entry
            .get("GroupID")
            .map(Rc::as_ref)
            .and_then(PlistValue::as_str_trimmed)
            .and_then(|gid| group_names.get(&gid))
            .map(|g| utf16_prefix(g, MAX_GROUP_UNITS).to_string());

        let mut draft = Map::new();
        draft.insert("name".into(), json!(name));
        draft.insert("engine".into(), json!(engine));
        draft.insert("readOnly".into(), json!(env == Some("prod")));
        if let Some(e) = env {
            draft.insert("env".into(), json!(e));
        }
        if let Some(g) = group {
            draft.insert("group".into(), json!(g));
        }

        if matches!(engine, "sqlite" | "duckdb") {
            let Some(file) = entry
                .get("DatabasePath")
                .map(Rc::as_ref)
                .and_then(PlistValue::as_str_trimmed)
                .filter(|p| is_absolute_local_path(p))
            else {
                skipped += 1;
                continue;
            };
            draft.insert("path".into(), json!(file));
            draft.insert("passwordMode".into(), json!("none"));
        } else {
            let Some(host) = entry
                .get("DatabaseHost")
                .map(Rc::as_ref)
                .and_then(PlistValue::as_str_trimmed)
            else {
                skipped += 1;
                continue;
            };
            let Ok(ssh) = tableplus_ssh(entry, home) else {
                skipped += 1;
                continue;
            };
            let number = entry
                .get("DatabasePort")
                .map(Rc::as_ref)
                .and_then(PlistValue::as_str_trimmed)
                .and_then(|raw| js_number(&raw))
                .filter(|n| n.fract() == 0.0 && *n > 0.0);
            let port = match number.map(port_from_number) {
                None => client_default_port(engine),
                Some(Some(port)) => port,
                Some(None) => {
                    skipped += 1;
                    continue;
                }
            };
            draft.insert("host".into(), json!(host));
            draft.insert("port".into(), json!(port));
            if let Some(db) = entry
                .get("DatabaseName")
                .map(Rc::as_ref)
                .and_then(PlistValue::as_str_trimmed)
            {
                draft.insert("database".into(), json!(db));
            }
            if let Some(u) = entry
                .get("DatabaseUser")
                .map(Rc::as_ref)
                .and_then(PlistValue::as_str_trimmed)
            {
                draft.insert("user".into(), json!(u));
            }
            draft.insert("ssl".into(), tableplus_ssl(entry, &driver));
            let pw_none = matches!(entry.get("DatabasePasswordMode").map(Rc::as_ref), Some(PlistValue::Number(n)) if (*n - 2.0).abs() < f64::EPSILON);
            draft.insert(
                "passwordMode".into(),
                json!(if pw_none { "none" } else { "keychain" }),
            );
            if let Some(ssh_val) = ssh {
                draft.insert("ssh".into(), ssh_val);
            }
        }
        found.push(ImportCandidate {
            draft,
            origin: None,
        });
    }
    Some((found, skipped))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    #[test]
    fn a_named_pipe_is_not_read() {
        let pipe =
            std::env::temp_dir().join(format!("lingua-fifo-{}", crate::ipc::generate_uuid_v4()));
        let made = std::process::Command::new("mkfifo")
            .arg(&pipe)
            .status()
            .unwrap();
        assert!(made.success());
        let (tx, rx) = std::sync::mpsc::channel();
        let target = pipe.clone();
        std::thread::spawn(move || tx.send(read_small_file(&target, 1024)));
        let read = rx.recv_timeout(std::time::Duration::from_secs(5));
        assert_eq!(read, Ok(None));
        let _ = fs::remove_file(&pipe);
    }

    #[test]
    fn network_paths_are_refused_with_either_slash() {
        for path in [
            r"\\host\share\a.db",
            "//host/share/a.db",
            r"/\host\share\a.db",
            r"\/host/share/a.db",
        ] {
            assert!(!is_absolute_local_path(path), "{path}");
        }
        assert!(is_absolute_local_path("/a.db") && is_absolute_local_path(r"C:\a.db"));
    }

    #[test]
    fn binary_plist_rejects_overlapping_containers() {
        // Objects 1 and 2 are the same 200-element array, which no writer produces.
        let mut data = b"bplist00".to_vec();
        data.extend([0xa2, 1, 2]);
        let mut offsets = vec![8, data.len(), data.len()];
        data.extend([0xaf, 0x10, 200]);
        data.resize(data.len() + 200, 3);
        offsets.push(data.len());
        data.push(0x09);
        let table = data.len();
        data.extend(offsets.iter().map(|&at| at as u8));
        data.extend([0, 0, 0, 0, 0, 0, 1, 1]);
        for word in [offsets.len(), 0, table] {
            data.extend((word as u64).to_be_bytes());
        }
        assert!(parse_binary_plist(&data).is_none());
    }

    #[test]
    fn env_import_extracts_urls_drops_passwords_and_marks_prod_readonly() {
        let env_text = r#"
export DATABASE_URL="postgres://admin:supersecret@db.example.com:5432/orders?sslmode=verify-full"
DIRECT_URL=sqlite:/tmp/local.sqlite
API_KEY=not-a-db-url
DB_BROKEN_URL=http://not-a-db.example.com
"#;
        let (found, skipped) = env_candidates(env_text, ".env.production");
        assert_eq!(found.len(), 2);
        assert_eq!(skipped, 1);
        assert_eq!(found[0].draft["engine"], "postgres");
        assert_eq!(found[0].draft["host"], "db.example.com");
        assert_eq!(found[0].draft["readOnly"], true);
        assert_eq!(found[0].draft["env"], "prod");
        assert!(
            !serde_json::to_string(&found[0].draft)
                .unwrap()
                .contains("supersecret")
        );
        assert_eq!(
            found[0].origin.as_deref(),
            Some("DATABASE_URL · .env.production")
        );
        assert_eq!(found[1].draft["engine"], "sqlite");
        assert_eq!(found[1].draft["path"], "/tmp/local.sqlite");
    }

    #[test]
    fn dbeaver_datagrip_tableplus_and_lingua_importers_parse_without_passwords() {
        // Lingua export
        let lingua_json = json!({
            "format": LINGUA_EXPORT_FORMAT,
            "version": 1,
            "connections": [
                { "name": "Local", "engine": "sqlite", "path": "/tmp/a.db", "readOnly": false, "passwordMode": "none" }
            ]
        })
        .to_string();
        let (lf, ls) = lingua_candidates(&lingua_json).unwrap();
        assert_eq!(lf.len(), 1);
        assert_eq!(ls, 0);

        // DBeaver
        let dbeaver_json = json!({
            "connections": {
                "pg1": {
                    "provider": "postgresql",
                    "name": "Analytics",
                    "folder": "Prod",
                    "configuration": {
                        "type": "prod",
                        "host": "pg.internal",
                        "port": "5432",
                        "database": "warehouse",
                        "user": "reader"
                    }
                }
            }
        })
        .to_string();
        let (df, ds) = dbeaver_candidates(&dbeaver_json).unwrap();
        assert_eq!(df.len(), 1);
        assert_eq!(ds, 0);
        assert_eq!(df[0].draft["readOnly"], true);
        assert_eq!(df[0].draft["group"], "Prod");

        // DataGrip XML + local sibling
        let dg_xml = r#"<project><component name="DataSourceManagerImpl">
          <data-source uuid="u1" name="App DB" group="Core">
            <jdbc-url>jdbc:postgresql://pg.local:5433/appdb</jdbc-url>
          </data-source>
        </component></project>"#;
        let dg_local = r#"<project><component name="DataSourceManagerImpl">
          <data-source uuid="u1">
            <user-name>dev</user-name>
            <ssl-config><enabled>true</enabled><mode>VERIFY_FULL</mode></ssl-config>
          </data-source>
        </component></project>"#;
        let (gf, gs) = datagrip_candidates(dg_xml, Some(dg_local), None, "/Users/dev").unwrap();
        assert_eq!(gf.len(), 1);
        assert_eq!(gs, 0);
        assert_eq!(gf[0].draft["user"], "dev");
        assert_eq!(gf[0].draft["ssl"]["mode"], "verify-full");

        // TablePlus XML plist + groups sibling
        let tp_xml = r#"<?xml version="1.0" encoding="UTF-8"?>
        <plist version="1.0"><array><dict>
          <key>ConnectionName</key><string>Staging MySQL</string>
          <key>Driver</key><string>MySQL</string>
          <key>DatabaseHost</key><string>mysql.example.com</string>
          <key>DatabasePort</key><string>3306</string>
          <key>DatabaseName</key><string>shop</string>
          <key>DatabaseUser</key><string>app</string>
          <key>Enviroment</key><string>staging</string>
          <key>GroupID</key><string>g1</string>
        </dict></array></plist>"#;
        let tp_groups = r#"<?xml version="1.0" encoding="UTF-8"?>
        <plist version="1.0"><array><dict>
          <key>ID</key><string>g1</string>
          <key>Name</key><string>E-Commerce</string>
        </dict></array></plist>"#;
        let (tf, ts) = tableplus_candidates(
            tp_xml.as_bytes(),
            Some(tp_groups.as_bytes()),
            Path::new("/Users/dev"),
        )
        .unwrap();
        assert_eq!(tf.len(), 1);
        assert_eq!(ts, 0);
        assert_eq!(tf[0].draft["engine"], "mysql");
        assert_eq!(tf[0].draft["group"], "E-Commerce");
        assert_eq!(tf[0].draft["env"], "staging");
    }

    fn tableplus_entry(fields: &str) -> String {
        format!(
            "<plist><array><dict><key>ConnectionName</key><string>Db</string>\
             <key>Driver</key><string>MySQL</string><key>DatabaseHost</key>\
             <string>db.example.com</string>{fields}</dict></array></plist>"
        )
    }

    #[test]
    fn a_tableplus_port_out_of_range_leaves_the_connection_out() {
        let import = |fields: &str| {
            let xml = tableplus_entry(fields);
            tableplus_candidates(xml.as_bytes(), None, Path::new("/Users/dev")).unwrap()
        };
        let db = |port: &str| import(&format!("<key>DatabasePort</key><string>{port}</string>"));
        for (port, expected) in [
            ("3307", 3307),
            ("3307.0", 3307),
            ("0xCEB", 3307),
            ("", 3306),
            ("x", 3306),
            ("0", 3306),
        ] {
            assert_eq!(db(port).0[0].draft["port"], expected, "{port:?}");
        }
        let (found, skipped) = db("70000");
        assert_eq!((found.len(), skipped), (0, 1));

        let ssh = |port: &str| {
            import(&format!(
                "<key>isOverSSH</key><true/><key>ServerAddress</key><string>bastion.example.com</string>\
                 <key>ServerUser</key><string>ops</string><key>ServerPort</key><string>{port}</string>"
            ))
        };
        assert_eq!(ssh("").0[0].draft["ssh"]["port"], 22);
        assert_eq!(ssh("2222").0[0].draft["ssh"]["port"], 2222);
        for port in ["70000", "0", "x"] {
            let (found, skipped) = ssh(port);
            assert_eq!((found.len(), skipped), (0, 1), "{port:?}");
        }
    }

    #[test]
    fn tableplus_xml_with_a_stray_byte_is_still_read() {
        let mut data = tableplus_entry("<key>GroupID</key><string>g</string>").into_bytes();
        data.extend(b"<!-- \xff -->");
        let groups = b"<plist><array><dict><key>ID</key><string>g</string>\
            <key>Name</key><string>Caf\xe9</string></dict></array></plist>";
        let (found, _) =
            tableplus_candidates(&data, Some(groups), Path::new("/Users/dev")).unwrap();
        assert_eq!(found[0].draft["group"], "Caf\u{fffd}");
    }

    #[test]
    fn imported_names_and_groups_keep_as_many_characters_as_the_renderer_allows() {
        let name = "\u{6f22}".repeat(90);
        let (name_cut, group_cut) = ("\u{6f22}".repeat(80), "\u{6f22}".repeat(60));

        let dbeaver = json!({ "connections": { "a": {
            "provider": "postgresql", "name": name, "folder": name,
            "configuration": { "host": "db.example.com" }
        } } });
        let (found, _) = dbeaver_candidates(&dbeaver.to_string()).unwrap();
        assert_eq!(found[0].draft["name"], json!(name_cut));
        assert_eq!(found[0].draft["group"], json!(group_cut));

        let datagrip = format!(
            "<component name=\"DataSourceManagerImpl\"><data-source name=\"{name}\" group=\"{name}\">\
             <jdbc-url>jdbc:postgresql://db.example.com/app</jdbc-url></data-source></component>"
        );
        let (found, _) = datagrip_candidates(&datagrip, None, None, "/Users/dev").unwrap();
        assert_eq!(found[0].draft["name"], json!(name_cut));
        assert_eq!(found[0].draft["group"], json!(group_cut));

        let tableplus = tableplus_entry("<key>GroupID</key><string>g</string>")
            .replace("<string>Db</string>", &format!("<string>{name}</string>"));
        let groups = format!(
            "<plist><array><dict><key>ID</key><string>g</string>\
             <key>Name</key><string>{name}</string></dict></array></plist>"
        );
        let (found, _) = tableplus_candidates(
            tableplus.as_bytes(),
            Some(groups.as_bytes()),
            Path::new("/Users/dev"),
        )
        .unwrap();
        assert_eq!(found[0].draft["name"], json!(name_cut));
        assert_eq!(found[0].draft["group"], json!(group_cut));

        let long = "\u{6f22}".repeat(1_500);
        let env = format!("DATABASE_URL=postgres://db.example.com/{long}");
        let (found, _) = env_candidates(&env, ".env");
        assert_eq!(found[0].draft["name"], json!(name_cut));
    }

    #[test]
    fn dbeaver_ports_and_ssl_modes_match_the_electron_importer() {
        let import = |port: Value, mode: &str| {
            let file = json!({ "connections": { "a": {
                "provider": "postgresql", "name": "Db",
                "configuration": {
                    "host": "db.example.com", "port": port,
                    "handlers": { "postgre_ssl": {
                        "enabled": true, "properties": { "sslMode": mode }
                    } }
                }
            } } });
            let draft = dbeaver_candidates(&file.to_string()).unwrap().0[0]
                .draft
                .clone();
            (draft["port"].clone(), draft["ssl"]["mode"].clone())
        };
        for (port, expected) in [
            (json!("5433"), 5433),
            (json!("5433.0"), 5433),
            (json!("0x1539"), 5433),
            (json!("0B1010100111001"), 5433),
            (json!("0x"), 5432),
            (json!("0x15G9"), 5432),
            (json!(5433.0), 5433),
            (json!(70_000), 5432),
            (json!("inf"), 5432),
        ] {
            assert_eq!(import(port.clone(), "require").0, expected, "{port}");
        }
        for (mode, expected) in [
            ("allow", "prefer"),
            ("VERIFY-CA", "verify-ca"),
            ("disabled", "require"),
            ("preferred", "require"),
        ] {
            assert_eq!(import(json!(5432), mode).1, expected, "{mode}");
        }
    }

    #[test]
    fn many_datagrip_sources_sharing_a_large_local_entry_import_quickly() {
        let source = "<data-source name=\"Db\" uuid=\"u\">\
             <jdbc-url>jdbc:postgresql://db.example.com/app</jdbc-url></data-source>";
        let xml = format!(
            "<component name=\"DataSourceManagerImpl\">{}</component>",
            source.repeat(2_000)
        );
        let local = format!(
            "<data-source uuid=\"u\">{}<user-name>app</user-name></data-source>",
            "<ssh-propertie ".repeat(260_000)
        );
        let started = std::time::Instant::now();
        let (found, skipped) = datagrip_candidates(&xml, Some(&local), None, "/Users/dev").unwrap();
        assert_eq!((found.len(), skipped), (500, 1_500));
        assert_eq!(found[0].draft["user"], "app");
        assert!(started.elapsed().as_secs() < 5, "{:?}", started.elapsed());
    }

    #[test]
    fn client_file_allowlist_permits_only_exact_app_data_connection_files() {
        let home = Path::new("/Users/dev");
        assert!(is_client_file(
            "tableplus",
            Path::new(
                "/Users/dev/Library/Application Support/com.tinyapp.TablePlus/Data/Connections.plist"
            ),
            home
        ));
        assert!(!is_client_file(
            "tableplus",
            Path::new("/Users/dev/Library/Application Support/OtherApp/secrets.plist"),
            home
        ));
        assert!(is_client_file(
            "datagrip",
            Path::new(
                "/Users/dev/Library/Application Support/JetBrains/DataGrip2025.1/options/dataSources.xml"
            ),
            home
        ));
    }

    #[test]
    fn binary_plist_parser_decodes_bplist00_dicts_and_arrays() {
        // Minimal hand-crafted bplist00: [ { "ConnectionName": "BinPG", "Driver": "PostgreSQL", "DatabaseHost": "pg.bin" } ]
        let mut buf: Vec<u8> = b"bplist00".to_vec();
        let mut offsets: Vec<u8> = Vec::new();
        let push_ascii = |buf: &mut Vec<u8>, offsets: &mut Vec<u8>, s: &str| {
            offsets.push(buf.len() as u8);
            buf.push(0x50 | (s.len() as u8));
            buf.extend_from_slice(s.as_bytes());
        };
        // obj 0: array [1]
        offsets.push(buf.len() as u8);
        buf.extend_from_slice(&[0xa1, 1]);
        // obj 1: dict { 2:3, 4:5, 6:7 }
        offsets.push(buf.len() as u8);
        buf.extend_from_slice(&[0xd3, 2, 4, 6, 3, 5, 7]);
        push_ascii(&mut buf, &mut offsets, "ConnectionName");
        push_ascii(&mut buf, &mut offsets, "BinPG");
        push_ascii(&mut buf, &mut offsets, "Driver");
        push_ascii(&mut buf, &mut offsets, "PostgreSQL");
        push_ascii(&mut buf, &mut offsets, "DatabaseHost");
        push_ascii(&mut buf, &mut offsets, "pg.bin");

        let table_at = buf.len() as u64;
        let count = offsets.len() as u64;
        buf.extend_from_slice(&offsets);
        // 32-byte trailer: 6 unused, offsetSize=1, refSize=1, count, top=0, table_at
        buf.extend_from_slice(&[0u8; 6]);
        buf.push(1);
        buf.push(1);
        buf.extend_from_slice(&count.to_be_bytes());
        buf.extend_from_slice(&0u64.to_be_bytes());
        buf.extend_from_slice(&table_at.to_be_bytes());

        let (found, skipped) = tableplus_candidates(&buf, None, Path::new("/Users/dev")).unwrap();
        assert_eq!(skipped, 0);
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].draft["name"], "BinPG");
        assert_eq!(found[0].draft["engine"], "postgres");
        assert_eq!(found[0].draft["host"], "pg.bin");
    }

    fn build_bplist_dag(levels: usize) -> Vec<u8> {
        let mut buf: Vec<u8> = b"bplist00".to_vec();
        let mut offsets: Vec<u16> = Vec::new();
        for i in 0..levels {
            offsets.push(buf.len() as u16);
            let child = (i + 1) as u8;
            buf.extend_from_slice(&[0xa2, child, child]);
        }
        offsets.push(buf.len() as u16);
        buf.extend_from_slice(&[0x51, b'x']);
        let table_at = buf.len() as u64;
        let count = offsets.len() as u64;
        for off in offsets {
            buf.extend_from_slice(&off.to_be_bytes());
        }
        buf.extend_from_slice(&[0u8; 6]);
        buf.push(2); // offset_size
        buf.push(1); // ref_size
        buf.extend_from_slice(&count.to_be_bytes());
        buf.extend_from_slice(&0u64.to_be_bytes());
        buf.extend_from_slice(&table_at.to_be_bytes());
        buf
    }

    #[test]
    fn binary_plist_dag_does_not_exponentially_expand() {
        for levels in [22, 50] {
            let dag = build_bplist_dag(levels);
            let start = std::time::Instant::now();
            let parsed = parse_plist(&dag);
            assert!(parsed.is_some(), "bplist DAG level {levels} failed");
            assert!(
                start.elapsed() < std::time::Duration::from_millis(200),
                "bplist DAG level {levels} took {:?}",
                start.elapsed()
            );
        }
    }

    #[test]
    fn utf8_multibyte_urls_and_env_values_do_not_panic() {
        let (_found, skipped) = env_candidates("DATABASE_URL=aéééé\n", ".env");
        assert_eq!(skipped, 1);
        assert!(draft_from_jdbc_url("ééé").is_none());
        assert!(draft_from_jdbc_url("sqlite:ééé").is_none());
    }

    #[test]
    fn xml_unescape_handles_many_ampersands_in_linear_time() {
        let xml = format!("<plist><string>{}</string></plist>", "&".repeat(120_000));
        let start = std::time::Instant::now();
        let parsed = parse_plist(xml.as_bytes());
        assert!(parsed.is_some());
        assert!(
            start.elapsed() < std::time::Duration::from_millis(200),
            "xml_unescape took {:?}",
            start.elapsed()
        );
    }

    #[test]
    fn dbeaver_and_tableplus_clickhouse_default_to_port_8123() {
        let dbeaver = json!({
            "connections": {
                "ch1": {
                    "provider": "clickhouse",
                    "name": "CH",
                    "configuration": { "host": "ch.example.com" }
                }
            }
        })
        .to_string();
        let (df, _) = dbeaver_candidates(&dbeaver).unwrap();
        assert_eq!(df[0].draft["port"], 8123);

        let tp = r#"<?xml version="1.0" encoding="UTF-8"?>
        <plist version="1.0"><array><dict>
          <key>ConnectionName</key><string>CH</string>
          <key>Driver</key><string>ClickHouse</string>
          <key>DatabaseHost</key><string>ch.example.com</string>
        </dict></array></plist>"#;
        let (tf, _) = tableplus_candidates(tp.as_bytes(), None, Path::new("/Users/dev")).unwrap();
        assert_eq!(tf[0].draft["port"], 8123);
    }

    #[test]
    fn client_file_allowlist_handles_verbatim_prefix_and_rejects_unc() {
        let home = Path::new(r"C:\Users\dev");
        assert!(is_client_file(
            "datagrip",
            Path::new(
                r"\\?\C:\Users\dev\AppData\Roaming\JetBrains\DataGrip2025.1\options\dataSources.xml"
            ),
            home
        ));
        assert!(!is_client_file(
            "datagrip",
            Path::new(
                r"\\?\UNC\server\share\AppData\Roaming\JetBrains\DataGrip2025.1\options\dataSources.xml"
            ),
            home
        ));
    }
}
