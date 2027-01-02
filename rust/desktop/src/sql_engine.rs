//! Shared desktop SQL execution runtime, write guards, row-edit builder,
//! streaming run registry, and native SQLite driver (`rusqlite`).

use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex, mpsc};
use std::thread;
use std::time::{Duration, Instant};

use rusqlite::config::DbConfig;
use rusqlite::fallible_iterator::FallibleIterator;
use rusqlite::hooks::{AuthAction, Authorization};
use rusqlite::types::ValueRef;
use rusqlite::{
    Batch, Connection, InterruptHandle, OpenFlags, Statement, TransactionState, params_from_iter,
};
use serde_json::{Map, Number, Value, json};

use crate::fs_ops::base64_encode;
use crate::sql_ops::utf16_len;
use crate::sql_socket::STOP_ANSWER;

pub const MAX_QUERY_BYTES: usize = 256 * 1024;
pub const MAX_QUERY_TIMEOUT_MS: u64 = 5 * 60 * 1000;
pub const MAX_RESULT_ROWS: usize = 10_000;
pub const MAX_RESULT_PREVIEW_BYTES: usize = 256 * 1024;
pub const MAX_PAGE_ROWS: usize = 10_000;
pub const MAX_PAGE_BYTES: usize = 64 * 1024 * 1024;
pub const MAX_INTROSPECT_OBJECTS: usize = 5_000;
pub const MAX_INTROSPECT_COLUMNS: usize = 20_000;
pub const MAX_ROW_EDITS: usize = 1_000;
pub const MAX_EDIT_VALUE_LENGTH: usize = 1024 * 1024;
pub const MAX_CHANGE_SET_LENGTH: usize = 16 * 1024 * 1024;
pub const ROW_EDIT_BUDGET_MS: u64 = 60_000;
const EDIT_LOCK_WAIT: Duration = Duration::from_secs(10);
const HELD_LOCK_WAIT: Duration = Duration::from_secs(1);
const CATALOG_LOCK_WAIT: Duration = Duration::from_secs(5);
const SESSION_WAIT_POLL: Duration = Duration::from_millis(20);
const MAX_NAME_LEN: usize = 256;
const MAX_SIGNATURE_LEN: usize = 2_048;
/// Memory for the rows a write returned, which wait for the renderer to page them.
const MAX_WRITTEN_BYTES: usize = 64 * 1024 * 1024;
/// What a row's map holds per cell besides its text.
const CELL_OVERHEAD_BYTES: usize = 128;

const ROW_EDIT_ENGINES: &[&str] = &[
    "duckdb",
    "postgres",
    "mysql",
    "sqlite",
    "sqlserver",
    "libsql",
    "neon",
];

// ------------------------------------------------------------------ Errors

#[derive(Debug, Clone)]
pub struct SqlDriverError {
    pub message: String,
    pub step: Option<&'static str>,
    pub fix: Option<&'static str>,
    pub host_key: Option<Box<crate::sql_ssh::SshHostKeyInfo>>,
    pub cancelled: bool,
    pub timed_out: bool,
    /// The message already says what became of a write.
    pub explained: bool,
}

impl SqlDriverError {
    pub fn sql(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
            step: None,
            fix: None,
            host_key: None,
            cancelled: false,
            timed_out: false,
            explained: false,
        }
    }

    pub fn file(message: impl Into<String>, fix: &'static str) -> Self {
        Self {
            message: message.into(),
            step: Some("file"),
            fix: Some(fix),
            host_key: None,
            cancelled: false,
            timed_out: false,
            explained: false,
        }
    }

    pub fn connect(step: &'static str, fix: &'static str, message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
            step: Some(step),
            fix: Some(fix),
            host_key: None,
            cancelled: false,
            timed_out: false,
            explained: false,
        }
    }

    pub fn cancelled(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
            step: None,
            fix: None,
            host_key: None,
            cancelled: true,
            timed_out: false,
            explained: false,
        }
    }

    pub fn timed_out() -> Self {
        Self {
            message: "Query exceeded timeout".to_string(),
            step: None,
            fix: None,
            host_key: None,
            cancelled: false,
            timed_out: true,
            explained: false,
        }
    }
}

impl From<rusqlite::Error> for SqlDriverError {
    fn from(err: rusqlite::Error) -> Self {
        if is_interrupted(&err) {
            Self::timed_out()
        } else {
            Self::sql(err.to_string())
        }
    }
}

fn is_interrupted(err: &rusqlite::Error) -> bool {
    err.sqlite_error_code() == Some(rusqlite::ErrorCode::OperationInterrupted)
}

#[derive(Debug, Clone)]
pub enum RowEditFailure {
    Conflict { change: usize, touched: u64 },
    TooSlow,
}

impl RowEditFailure {
    pub fn to_json(&self) -> Value {
        match self {
            Self::Conflict { change, touched } => json!({
                "kind": "conflict",
                "change": change,
                "touched": touched,
            }),
            Self::TooSlow => json!({ "kind": "too-slow" }),
        }
    }

    pub fn message(&self) -> String {
        match self {
            Self::Conflict { change, touched } => format!(
                "Change {change} would touch {touched} rows instead of one: the table changed since it was read, so nothing was saved."
            ),
            Self::TooSlow => {
                "Applying the changes took too long, so nothing was saved.".to_string()
            }
        }
    }
}

#[derive(Debug, Clone)]
pub struct SqlEditError {
    pub message: String,
    pub fix: Option<&'static str>,
    pub edit: Option<RowEditFailure>,
}

impl From<RowEditFailure> for SqlEditError {
    fn from(failure: RowEditFailure) -> Self {
        Self {
            message: failure.message(),
            fix: None,
            edit: Some(failure),
        }
    }
}

impl From<rusqlite::Error> for SqlEditError {
    fn from(err: rusqlite::Error) -> Self {
        if is_interrupted(&err) {
            return RowEditFailure::TooSlow.into();
        }
        Self {
            message: err.to_string(),
            fix: None,
            edit: None,
        }
    }
}

// ------------------------------------------------------------- SqlDriver

/// Abstraction implemented by SQLite here; HTTP and socket engines dispatch
/// through their own pools and clients.
pub trait SqlDriver: Send + Sync {
    fn version(&self) -> Result<String, SqlDriverError>;
    fn introspect(
        &self,
        request: &SqlIntrospectRequest,
        deadline: Instant,
    ) -> Result<Value, SqlDriverError>;
    fn apply_edits(
        &self,
        statements: &[RowEditStatement],
        deadline: Instant,
    ) -> Result<usize, SqlEditError>;
}

// --------------------------------------------------------------- Guarding

#[derive(Debug, Clone)]
pub struct GuardedConnection {
    pub engine: String,
    pub name: String,
    pub read_only: bool,
    pub env: Option<String>,
    pub confirm_writes: bool,
}

impl GuardedConnection {
    pub fn from_record(conn: &Value) -> Self {
        Self {
            engine: conn["engine"].as_str().unwrap_or("postgres").to_string(),
            name: conn["name"].as_str().unwrap_or("").to_string(),
            read_only: conn["readOnly"].as_bool().unwrap_or(true),
            env: conn["env"].as_str().map(str::to_string),
            confirm_writes: conn["confirmWrites"].as_bool().unwrap_or(false),
        }
    }
}

#[derive(Debug, Clone)]
pub struct SqlRunOptions {
    pub timeout_ms: u64,
    pub read_write_confirm: Option<String>,
    pub force_read_only: bool,
}

pub fn parse_run_options(val: Option<&Value>) -> Result<SqlRunOptions, &'static str> {
    let Some(obj) = val.and_then(Value::as_object) else {
        return Err("Invalid sql-db:execute options.");
    };
    let Some(timeout_ms) = obj
        .get("timeoutMs")
        .and_then(Value::as_u64)
        .filter(|&ms| ms > 0 && ms <= MAX_QUERY_TIMEOUT_MS)
    else {
        return Err("Invalid timeoutMs.");
    };
    let force_read_only = match obj.get("forceReadOnly") {
        None | Some(Value::Null) => false,
        Some(Value::Bool(b)) => *b,
        _ => return Err("Invalid forceReadOnly."),
    };
    let read_write_confirm = match obj.get("readWrite") {
        None | Some(Value::Null) => None,
        Some(Value::Object(rw)) => {
            let Some(name) = rw
                .get("confirmName")
                .and_then(Value::as_str)
                .filter(|s| utf16_len(s) <= 200)
            else {
                return Err("Invalid readWrite.confirmName.");
            };
            Some(name.to_string())
        }
        _ => return Err("Invalid readWrite option."),
    };
    Ok(SqlRunOptions {
        timeout_ms,
        read_write_confirm,
        force_read_only,
    })
}

pub fn is_valid_run_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 100
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

pub fn proves_reads_only(engine: &str) -> bool {
    matches!(engine, "sqlserver" | "d1")
}

/// Evaluates write guards before a query reaches a driver, matching `src/shared/sqlRunGuard.ts`.
pub fn run_guard(
    conn: &GuardedConnection,
    sql: &str,
    read_write_confirm: Option<&str>,
) -> (bool, Option<&'static str>) {
    let writes = is_write_sql_statement_on(&conn.engine, sql);
    let confirmed = read_write_confirm.is_some_and(|c| c == conn.name);
    if writes
        && conn.read_only
        && proves_reads_only(&conn.engine)
        && !(read_write_confirm.is_some() && confirmed)
    {
        let msg = if conn.engine == "sqlserver" {
            "This connection is read-only, and on SQL Server it runs one SELECT or WITH query at a time; anything else needs the typed connection name."
        } else {
            "This connection is read-only, and on D1 it runs one SELECT, WITH or VALUES statement at a time; anything else needs the typed connection name."
        };
        return (writes, Some(msg));
    }
    if writes && conn.env.as_deref() == Some("prod") && !confirmed {
        return (
            writes,
            Some("Writes to production need the typed connection name."),
        );
    }
    if writes && conn.confirm_writes && !confirmed {
        return (
            writes,
            Some("Writes on this connection need the typed connection name."),
        );
    }
    if read_write_confirm.is_some() && !confirmed {
        return (
            writes,
            Some("Type the connection name to run it read-write."),
        );
    }
    (writes, None)
}

pub fn edit_guard(conn: &GuardedConnection, confirm_name: Option<&str>) -> Option<Value> {
    if conn.read_only {
        return Some(json!({ "ok": false, "reason": "read-only" }));
    }
    if conn.env.as_deref() == Some("prod") {
        return Some(json!({ "ok": false, "reason": "production" }));
    }
    if conn.confirm_writes && confirm_name != Some(conn.name.as_str()) {
        return Some(json!({ "ok": false, "reason": "confirm-needed" }));
    }
    if !ROW_EDIT_ENGINES.contains(&conn.engine.as_str()) {
        return Some(json!({ "ok": false, "reason": "not-editable" }));
    }
    None
}

// -------------------------------------------------- Write statement lexer

const WRITE_KEYWORDS: &[&str] = &[
    "insert",
    "update",
    "delete",
    "merge",
    "create",
    "drop",
    "alter",
    "attach",
    "detach",
    "copy",
    "truncate",
    "rename",
    "install",
    "load",
    "checkpoint",
    "vacuum",
    "set",
    "reset",
    "call",
    "export",
    "import",
    "use",
    "exec",
    "into",
    "execute",
];

const REMOTE_READ_LEADS: &[&str] = &[
    "select", "with", "values", "table", "show", "describe", "desc", "explain",
];

const TSQL_STATEMENT_KEYWORDS: &[&str] = &[
    "insert",
    "update",
    "delete",
    "merge",
    "exec",
    "execute",
    "create",
    "drop",
    "alter",
    "truncate",
    "grant",
    "revoke",
    "deny",
    "kill",
    "shutdown",
    "backup",
    "restore",
    "dbcc",
    "commit",
    "rollback",
    "save",
    "begin",
    "declare",
    "set",
    "use",
    "waitfor",
    "reconfigure",
    "checkpoint",
    "bulk",
    "into",
    "receive",
    "send",
    "openquery",
    "openrowset",
    "opendatasource",
    "openxml",
    "writetext",
    "updatetext",
];

/// Conservative per-engine statement classifier mirroring `src/shared/sqlStatements.ts`.
pub fn is_write_sql_statement_on(engine: &str, sql: &str) -> bool {
    let read = as_server_reads(sql, engine);
    writes_as_read(engine, sql) || (read != sql && writes_as_read(engine, &read))
}

/// The code of `sql`, without strings, quoted names and comments, in each way its server may read
/// it. None when one of those never closes.
pub(crate) fn sql_code_readings(engine: &str, sql: &str) -> Option<Vec<String>> {
    let scan = |text: &str, escapes, dash_needs_space, clickhouse| {
        let dialect = Dialect {
            escapes,
            dash_needs_space,
            clickhouse,
        };
        let (code, _, unclosed) = dialect_scan(text, &dialect);
        (!unclosed).then_some(code)
    };
    let mut readings = Vec::new();
    for text in [sql.to_string(), as_server_reads(sql, engine)] {
        match engine {
            "sqlserver" => readings.push(tsql_code(&text)?),
            "sqlite" | "libsql" | "d1" => readings.push(strip_sqlite_code(&text).0),
            "mysql" => {
                for escapes in ["'\"", "'", ""] {
                    readings.push(scan(&text, escapes, true, false)?);
                }
            }
            "clickhouse" => readings.push(scan(&text, "'\"`", false, true)?),
            _ => {
                let (code, _, unclosed) = strip_generic_sql_code(&text);
                readings.push((!unclosed).then_some(code)?);
            }
        }
    }
    Some(readings)
}

/// True for a MySQL statement that may create a session temporary table (or call/execute one).
pub fn may_create_mysql_temporary_table(sql: &str) -> bool {
    if sql.contains("/*!") || sql.contains("/*M!") {
        return true;
    }
    let text = as_server_reads(sql, "mysql");
    const MYSQL_DIALECTS: [Dialect; 3] = [
        Dialect {
            escapes: "'\"",
            dash_needs_space: true,
            clickhouse: false,
        },
        Dialect {
            escapes: "'",
            dash_needs_space: true,
            clickhouse: false,
        },
        Dialect {
            escapes: "",
            dash_needs_space: true,
            clickhouse: false,
        },
    ];
    MYSQL_DIALECTS.iter().any(|dialect| {
        let (code, _, unclosed) = dialect_scan(&text, dialect);
        if unclosed {
            return false;
        }
        let words = ascii_words(&code);
        let Some(first) = words.first() else {
            return false;
        };
        if matches!(
            first.as_str(),
            "select" | "with" | "insert" | "update" | "delete" | "replace"
        ) {
            return false;
        }
        words
            .iter()
            .any(|w| matches!(w.as_str(), "temporary" | "call" | "execute"))
    })
}

/// True for a single query or DML statement EXPLAIN can plan without running it.
/// Refuses MySQL executable comments anywhere and any leading comment before the keyword.
pub fn is_estimable_sql_statement(engine: &str, sql: &str) -> bool {
    let check = |s: &str| {
        if s.contains("/*!") || s.contains("/*M!") {
            return false;
        }
        let trimmed = s.trim_start();
        if !starts_with_estimable_keyword(trimmed) {
            return false;
        }
        match engine {
            "sqlite" | "libsql" | "d1" => strip_sqlite_code(s).1 == 1,
            "mysql" => {
                const MYSQL_DIALECTS: [Dialect; 3] = [
                    Dialect {
                        escapes: "'\"",
                        dash_needs_space: true,
                        clickhouse: false,
                    },
                    Dialect {
                        escapes: "'",
                        dash_needs_space: true,
                        clickhouse: false,
                    },
                    Dialect {
                        escapes: "",
                        dash_needs_space: true,
                        clickhouse: false,
                    },
                ];
                MYSQL_DIALECTS.iter().all(|dialect| {
                    let (_, statements, unclosed) = dialect_scan(s, dialect);
                    !unclosed && statements == 1
                })
            }
            "sqlserver" => {
                let Some(code) = tsql_code(s) else {
                    return false;
                };
                let body = code.trim().trim_end_matches(';').trim();
                !body.is_empty() && !body.contains(';')
            }
            "clickhouse" => {
                let dialect = Dialect {
                    escapes: "'\"`",
                    dash_needs_space: false,
                    clickhouse: true,
                };
                let (_, statements, unclosed) = dialect_scan(s, &dialect);
                !unclosed && statements == 1
            }
            _ => {
                let (_, statements, unclosed) = strip_generic_sql_code(s);
                !unclosed && statements == 1
            }
        }
    };
    let read = as_server_reads(sql, engine);
    check(sql) && (read == sql || check(&read))
}

fn starts_with_estimable_keyword(trimmed: &str) -> bool {
    const LEADS: [&str; 9] = [
        "select", "with", "values", "table", "insert", "update", "delete", "merge", "replace",
    ];
    LEADS.iter().any(|kw| {
        if trimmed.len() < kw.len()
            || !trimmed.as_bytes()[..kw.len()].eq_ignore_ascii_case(kw.as_bytes())
        {
            return false;
        }
        match trimmed.as_bytes().get(kw.len()) {
            None => true,
            Some(&b) => !(b.is_ascii_alphanumeric() || b == b'_' || b == b'$'),
        }
    })
}

fn as_server_reads(sql: &str, engine: &str) -> String {
    let lf_only = matches!(engine, "mysql" | "clickhouse" | "sqlite" | "libsql" | "d1");
    let replacement = if lf_only { ' ' } else { '\n' };
    let bytes = sql.as_bytes();
    let mut out = String::with_capacity(sql.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'\r' && bytes.get(i + 1) != Some(&b'\n') {
            out.push(replacement);
            i += 1;
        } else {
            let ch = sql[i..].chars().next().unwrap();
            out.push(ch);
            i += ch.len_utf8();
        }
    }
    out
}

fn has_explain_analyze(words: &[String]) -> bool {
    words.first().map(String::as_str) == Some("explain")
        && words
            .iter()
            .any(|w| matches!(w.as_str(), "analyze" | "analyse"))
}

fn starts_with_explain(sql: &str) -> bool {
    let trimmed = sql.trim_start();
    trimmed.len() >= 8
        && trimmed.as_bytes()[..7].eq_ignore_ascii_case(b"explain")
        && trimmed.as_bytes()[7].is_ascii_whitespace()
}

fn writes_as_read(engine: &str, sql: &str) -> bool {
    match engine {
        "sqlserver" => !(starts_with_explain(sql) || is_sqlserver_read_batch(sql)),
        "sqlite" | "libsql" | "d1" => {
            if sql.contains("/*!") || sql.contains("/*M!") {
                return true;
            }
            let (code, statements) = strip_sqlite_code(sql);
            if statements != 1 {
                return true;
            }
            let words = ascii_words(&code);
            let Some(first) = words.first() else {
                return true;
            };
            if engine == "d1" && !matches!(first.as_str(), "select" | "with" | "values") {
                return true;
            }
            if !REMOTE_READ_LEADS.contains(&first.as_str()) {
                return true;
            }
            if has_explain_analyze(&words) {
                return true;
            }
            words.iter().any(|w| WRITE_KEYWORDS.contains(&w.as_str()))
        }
        "mysql" => {
            if sql.contains("/*!") || sql.contains("/*M!") {
                return true;
            }
            const MYSQL_DIALECTS: [Dialect; 3] = [
                Dialect {
                    escapes: "'\"",
                    dash_needs_space: true,
                    clickhouse: false,
                },
                Dialect {
                    escapes: "'",
                    dash_needs_space: true,
                    clickhouse: false,
                },
                Dialect {
                    escapes: "",
                    dash_needs_space: true,
                    clickhouse: false,
                },
            ];
            MYSQL_DIALECTS.iter().any(|dialect| {
                let (code, statements, unclosed) = dialect_scan(sql, dialect);
                if unclosed || statements != 1 {
                    return true;
                }
                let words = ascii_words(&code);
                let Some(first) = words.first() else {
                    return true;
                };
                if !REMOTE_READ_LEADS.contains(&first.as_str())
                    || has_explain_analyze(&words)
                    || words.iter().any(|w| WRITE_KEYWORDS.contains(&w.as_str()))
                {
                    return true;
                }
                is_mysql_session_write(&code, &words)
            })
        }
        "clickhouse" => {
            if sql.contains("/*!") || sql.contains("/*M!") {
                return true;
            }
            let dialect = Dialect {
                escapes: "'\"`",
                dash_needs_space: false,
                clickhouse: true,
            };
            let (code, statements, unclosed) = dialect_scan(sql, &dialect);
            if unclosed || statements != 1 {
                return true;
            }
            let words = ascii_words(&code);
            let Some(first) = words.first() else {
                return true;
            };
            !REMOTE_READ_LEADS.contains(&first.as_str())
                || has_explain_analyze(&words)
                || words.iter().any(|w| WRITE_KEYWORDS.contains(&w.as_str()))
        }
        _ => {
            if sql.contains("/*!") || sql.contains("/*M!") {
                return true;
            }
            let (code, statements, unclosed) = strip_generic_sql_code(sql);
            if unclosed || statements != 1 {
                return true;
            }
            let words = ascii_words(&code);
            let Some(first) = words.first() else {
                return true;
            };
            !REMOTE_READ_LEADS.contains(&first.as_str())
                || has_explain_analyze(&words)
                || words.iter().any(|w| WRITE_KEYWORDS.contains(&w.as_str()))
        }
    }
}

struct Dialect {
    escapes: &'static str,
    dash_needs_space: bool,
    clickhouse: bool,
}

fn is_mysql_session_write(code: &str, words: &[String]) -> bool {
    if code.contains(":=") {
        return true;
    }
    if words.iter().any(|w| {
        matches!(
            w.as_str(),
            "get_lock" | "release_lock" | "release_all_locks"
        )
    }) {
        return true;
    }
    for pair in words.windows(2) {
        if pair[0] == "for" && pair[1] == "share" {
            return true;
        }
    }
    for quad in words.windows(4) {
        if quad[0] == "lock" && quad[1] == "in" && quad[2] == "share" && quad[3] == "mode" {
            return true;
        }
    }
    false
}

fn is_ident_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_' || b == b'$' || b >= 0x80
}

fn scan_dollar_tag(bytes: &[u8], start: usize, clickhouse_only: bool) -> Option<usize> {
    if bytes.get(start) != Some(&b'$') {
        return None;
    }
    let mut i = start + 1;
    while i < bytes.len() && bytes[i] != b'$' {
        let b = bytes[i];
        let ok = if clickhouse_only {
            b.is_ascii_alphanumeric() || b == b'_'
        } else {
            let valid_start = i == start + 1;
            if valid_start {
                b.is_ascii_alphabetic() || b == b'_' || b >= 0x80
            } else {
                b.is_ascii_alphanumeric() || b == b'_' || b >= 0x80
            }
        };
        if !ok {
            return None;
        }
        i += 1;
    }
    if bytes.get(i) != Some(&b'$') {
        return None;
    }
    Some(i + 1)
}

fn find_subslice(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    haystack.windows(needle.len()).position(|w| w == needle)
}

fn dialect_scan(sql: &str, dialect: &Dialect) -> (String, usize, bool) {
    let bytes = sql.as_bytes();
    let len = bytes.len();
    let mut code = String::with_capacity(len);
    let mut statements = 0usize;
    let mut piece_has_code = false;
    let mut unclosed = false;
    let mut i = 0usize;
    while i < len {
        let ch = bytes[i];
        let next = bytes.get(i + 1).copied();
        let after = bytes.get(i + 2).copied();
        let dash_comment = ch == b'-'
            && next == Some(b'-')
            && (!dialect.dash_needs_space || after.is_none_or(|b| b <= b' ' || b == 0x7f));
        if ch == b'#' || dash_comment {
            i += 1;
            while i < len && bytes[i] != b'\n' && bytes[i] != b'\r' {
                i += 1;
            }
            code.push(' ');
        } else if ch == b'/' && next == Some(b'*') {
            let mut depth = 1usize;
            i += 2;
            while i < len && depth > 0 {
                if dialect.clickhouse && bytes[i] == b'/' && bytes.get(i + 1) == Some(&b'*') {
                    depth += 1;
                    i += 2;
                } else if bytes[i] == b'*' && bytes.get(i + 1) == Some(&b'/') {
                    depth -= 1;
                    i += 2;
                } else {
                    i += 1;
                }
            }
            if depth > 0 {
                unclosed = true;
            }
            code.push(' ');
        } else if matches!(ch, b'\'' | b'"' | b'`') {
            let escapes = dialect.escapes.as_bytes().contains(&ch);
            let mut j = i + 1;
            let mut closed = false;
            while j < len {
                if escapes && bytes[j] == b'\\' {
                    j = (j + 2).min(len);
                } else if bytes[j] == ch && bytes.get(j + 1) == Some(&ch) {
                    j += 2;
                } else if bytes[j] == ch {
                    j += 1;
                    closed = true;
                    break;
                } else {
                    j += 1;
                }
            }
            if !closed {
                unclosed = true;
            }
            piece_has_code = true;
            code.push(' ');
            i = j;
        } else if dialect.clickhouse
            && ch == b'$'
            && (i == 0 || !is_ident_byte(bytes[i - 1]))
            && let Some(tag_end) = scan_dollar_tag(bytes, i, true)
        {
            let tag = &bytes[i..tag_end];
            if let Some(rel_close) = find_subslice(&bytes[tag_end..], tag) {
                i = tag_end + rel_close + tag.len();
            } else {
                unclosed = true;
                i = len;
            }
            piece_has_code = true;
            code.push(' ');
        } else if ch == b';' {
            if piece_has_code {
                statements += 1;
            }
            piece_has_code = false;
            code.push(';');
            i += 1;
        } else {
            let c = sql[i..].chars().next().unwrap();
            if !c.is_whitespace() {
                piece_has_code = true;
            }
            code.push(c);
            i += c.len_utf8();
        }
    }
    if piece_has_code {
        statements += 1;
    }
    let trimmed = code.trim().trim_end_matches(';').trim().to_string();
    (trimmed, statements, unclosed)
}

fn is_sqlserver_read_batch(sql: &str) -> bool {
    let Some(code) = tsql_code(sql) else {
        return false;
    };
    let body = code.trim().trim_end_matches(';').trim();
    if body.contains(';') {
        return false;
    }
    let words = ascii_words(body);
    let Some(first) = words.first() else {
        return false;
    };
    matches!(first.as_str(), "select" | "with")
        && !words
            .iter()
            .any(|w| TSQL_STATEMENT_KEYWORDS.contains(&w.as_str()))
}

/// True when part of `sql` can be saved before a stop ends the rest: a procedure, or a SQL Server
/// batch with another statement after one that writes.
pub(crate) fn can_be_saved_in_parts(engine: &str, sql: &str) -> bool {
    let first_is = |code: String, words: &[&str]| {
        let first = ascii_words(&code).into_iter().next();
        // MySQL runs what is inside /*! */.
        first.map_or(sql.contains("/*!"), |first| words.contains(&first.as_str()))
    };
    match engine {
        "postgres" => first_is(strip_generic_sql_code(sql).0, &["call", "do"]),
        "mysql" => {
            let dialect = Dialect {
                escapes: "'\"",
                dash_needs_space: true,
                clickhouse: false,
            };
            // BEGIN NOT ATOMIC is a MariaDB block.
            first_is(dialect_scan(sql, &dialect).0, &["call", "execute", "begin"])
        }
        _ => tsql_code(sql).is_some_and(|code| is_tsql_saved_in_parts(&code)),
    }
}

fn is_tsql_saved_in_parts(code: &str) -> bool {
    const WRITES: [&str; 11] = [
        "insert", "update", "delete", "merge", "truncate", "create", "alter", "drop", "commit",
        "restore", "bulk",
    ];
    const READS: [&str; 16] = [
        "select",
        "with",
        "declare",
        "set",
        "use",
        "print",
        "waitfor",
        "if",
        "while",
        "begin",
        "rollback",
        "save",
        "backup",
        "dbcc",
        "raiserror",
        "throw",
    ];
    let mut depth = 0_i32;
    let mut words = Vec::new();
    for piece in code.split_inclusive(|c: char| !(c.is_ascii_alphanumeric() || "_@#$".contains(c)))
    {
        let end = piece.find(|c: char| !(c.is_ascii_alphanumeric() || "_@#$".contains(c)));
        let (word, mark) = piece.split_at(end.unwrap_or(piece.len()));
        // What is in parentheses never starts a statement.
        if depth == 0 && !word.is_empty() {
            words.push(word.to_ascii_lowercase());
        }
        match mark {
            "(" => depth += 1,
            ")" => depth -= 1,
            ";" if depth == 0 => words.push(";".into()),
            _ => {}
        }
    }
    let at = |i: usize| words.get(i).map_or("", String::as_str);
    let Some(first) = words.iter().find(|word| *word != ";") else {
        return false;
    };
    let defines =
        |word: &str| matches!(word, "proc" | "procedure" | "function" | "trigger" | "view");
    if matches!(first.as_str(), "create" | "alter") && words.iter().take(4).any(|w| defines(w)) {
        // Its body is part of the definition.
        return false;
    }
    if matches!(first.as_str(), "grant" | "revoke" | "deny") {
        return false;
    }
    if !WRITES.contains(&first.as_str()) && !READS.contains(&first.as_str()) {
        // EXEC, or a procedure called by its bare name.
        return true;
    }
    let (mut wrote, mut lead, mut has_main) = (false, "", false);
    for i in 0..words.len() {
        let (word, before, after) = (at(i), if i == 0 { ";" } else { at(i - 1) }, at(i + 1));
        let continues = match word {
            // The query or the write that belongs to the WITH or the INSERT before it.
            "select" => {
                lead == "with"
                    || (lead == "insert" && !has_main)
                    || matches!(before, "union" | "all" | "except" | "intersect")
            }
            "insert" | "update" | "delete" | "merge" => {
                lead == "with" || matches!(before, "then" | "on")
            }
            "values" => {
                has_main = true;
                continue;
            }
            "into" if lead == "select" => {
                wrote = true;
                continue;
            }
            "alter" | "drop" => {
                before == "or" || (lead == "alter" && matches!(after, "column" | "constraint"))
            }
            "if" => after == "exists" && matches!(lead, "drop" | "alter"),
            "with" | "set" | "use" if before != ";" => continue,
            "while" | "exec" | "execute" | "goto" => return true,
            _ if WRITES.contains(&word) || READS.contains(&word) => false,
            _ => continue,
        };
        if continues {
            if lead == "with" {
                (lead, wrote) = (word, word != "select");
            } else {
                has_main |= word == "select";
            }
            continue;
        }
        if wrote {
            return true;
        }
        (lead, has_main) = (word, false);
        wrote = WRITES.contains(&word);
    }
    false
}

fn tsql_code(sql: &str) -> Option<String> {
    let bytes = sql.as_bytes();
    let len = bytes.len();
    let mut out = String::with_capacity(len);
    let mut i = 0usize;
    while i < len {
        let ch = bytes[i];
        let next = bytes.get(i + 1).copied();
        if ch == b'-' && next == Some(b'-') {
            while i < len && bytes[i] != b'\n' {
                i += 1;
            }
            out.push(' ');
        } else if ch == b'/' && next == Some(b'*') {
            let mut depth = 1usize;
            i += 2;
            while i < len && depth > 0 {
                if bytes[i] == b'/' && bytes.get(i + 1) == Some(&b'*') {
                    depth += 1;
                    i += 2;
                } else if bytes[i] == b'*' && bytes.get(i + 1) == Some(&b'/') {
                    depth -= 1;
                    i += 2;
                } else {
                    i += 1;
                }
            }
            if depth > 0 {
                return None;
            }
            out.push(' ');
        } else if matches!(ch, b'\'' | b'[' | b'"') {
            let close = if ch == b'[' { b']' } else { ch };
            i += 1;
            let mut closed = false;
            while i < len {
                if bytes[i] == close {
                    i += 1;
                    if bytes.get(i) == Some(&close) {
                        i += 1;
                    } else {
                        closed = true;
                        break;
                    }
                } else {
                    i += 1;
                }
            }
            if !closed {
                return None;
            }
            out.push_str(if ch == b'\'' { " '' " } else { " x " });
        } else {
            let c = sql[i..].chars().next().unwrap();
            out.push(c);
            i += c.len_utf8();
        }
    }
    Some(out)
}

fn strip_generic_sql_code(sql: &str) -> (String, usize, bool) {
    let bytes = sql.as_bytes();
    let len = bytes.len();
    let mut code = String::with_capacity(len);
    let mut statements = 0usize;
    let mut piece_has_code = false;
    let mut unclosed = false;
    let mut i = 0usize;
    while i < len {
        let ch = bytes[i];
        let next = bytes.get(i + 1).copied();
        if ch == b'-' && next == Some(b'-') {
            i += 2;
            while i < len && bytes[i] != b'\n' && bytes[i] != b'\r' {
                i += 1;
            }
            code.push(' ');
        } else if ch == b'/' && next == Some(b'*') {
            let mut depth = 1usize;
            i += 2;
            while i < len && depth > 0 {
                if bytes[i] == b'/' && bytes.get(i + 1) == Some(&b'*') {
                    depth += 1;
                    i += 2;
                } else if bytes[i] == b'*' && bytes.get(i + 1) == Some(&b'/') {
                    depth -= 1;
                    i += 2;
                } else {
                    i += 1;
                }
            }
            if depth > 0 {
                unclosed = true;
            }
            code.push(' ');
        } else if ch == b'\''
            || (matches!(ch, b'E' | b'e')
                && next == Some(b'\'')
                && (i == 0 || !is_ident_byte(bytes[i - 1])))
        {
            let backslash = ch != b'\'';
            let mut j = i + if backslash { 2 } else { 1 };
            let mut closed = false;
            while j < len {
                if backslash && bytes[j] == b'\\' {
                    j = (j + 2).min(len);
                } else if bytes[j] == b'\'' {
                    if bytes.get(j + 1) == Some(&b'\'') {
                        j += 2;
                    } else {
                        j += 1;
                        closed = true;
                        break;
                    }
                } else {
                    j += 1;
                }
            }
            if !closed {
                unclosed = true;
            }
            piece_has_code = true;
            code.push(' ');
            i = j;
        } else if ch == b'"' {
            let mut j = i + 1;
            let mut closed = false;
            while j < len {
                if bytes[j] == b'"' {
                    if bytes.get(j + 1) == Some(&b'"') {
                        j += 2;
                    } else {
                        j += 1;
                        closed = true;
                        break;
                    }
                } else {
                    j += 1;
                }
            }
            if !closed {
                unclosed = true;
            }
            piece_has_code = true;
            code.push(' ');
            i = j;
        } else if ch == b'$'
            && (i == 0 || !is_ident_byte(bytes[i - 1]))
            && let Some(tag_end) = scan_dollar_tag(bytes, i, false)
        {
            let tag = &bytes[i..tag_end];
            if let Some(rel_close) = find_subslice(&bytes[tag_end..], tag) {
                i = tag_end + rel_close + tag.len();
            } else {
                unclosed = true;
                i = len;
            }
            piece_has_code = true;
            code.push(' ');
        } else if ch == b';' {
            if piece_has_code {
                statements += 1;
            }
            piece_has_code = false;
            code.push(';');
            i += 1;
        } else {
            let c = sql[i..].chars().next().unwrap();
            if !c.is_whitespace() {
                piece_has_code = true;
            }
            code.push(c);
            i += c.len_utf8();
        }
    }
    if piece_has_code {
        statements += 1;
    }
    let trimmed = code.trim().trim_end_matches(';').trim().to_string();
    (trimmed, statements, unclosed)
}

/// Blanks strings, quoted identifiers, and comments under SQLite lexical rules.
fn strip_sqlite_code(sql: &str) -> (String, usize) {
    let bytes = sql.as_bytes();
    let len = bytes.len();
    let mut code = String::with_capacity(len);
    let mut statements = 0usize;
    let mut piece_has_code = false;
    let mut i = 0usize;
    while i < len {
        let ch = bytes[i];
        let next = bytes.get(i + 1).copied();
        if ch == b'-' && next == Some(b'-') {
            i += 2;
            while i < len && bytes[i] != b'\n' {
                i += 1;
            }
            code.push(' ');
        } else if ch == b'/' && next == Some(b'*') {
            i += 2;
            while i + 1 < len && !(bytes[i] == b'*' && bytes[i + 1] == b'/') {
                i += 1;
            }
            i = if i + 1 < len { i + 2 } else { len };
            code.push(' ');
        } else if matches!(ch, b'\'' | b'"' | b'`' | b'[') {
            let close = if ch == b'[' { b']' } else { ch };
            i += 1;
            while i < len {
                if bytes[i] == close {
                    if close != b']' && bytes.get(i + 1) == Some(&close) {
                        i += 2;
                        continue;
                    }
                    i += 1;
                    break;
                }
                i += 1;
            }
            piece_has_code = true;
            code.push(' ');
        } else if ch == b';' {
            if piece_has_code {
                statements += 1;
            }
            piece_has_code = false;
            code.push(';');
            i += 1;
        } else {
            let s = &sql[i..];
            let c = s.chars().next().unwrap();
            if !c.is_whitespace() {
                piece_has_code = true;
            }
            code.push(c);
            i += c.len_utf8();
        }
    }
    if piece_has_code {
        statements += 1;
    }
    let trimmed = code.trim().trim_end_matches(';').trim().to_string();
    (trimmed, statements)
}

/// Whether a statement that returns no columns is an INSERT, UPDATE, DELETE or REPLACE.
fn is_sqlite_row_change(sql: &str) -> bool {
    let (code, _) = strip_sqlite_code(sql);
    ascii_words(&code).first().is_some_and(|word| {
        matches!(
            word.as_str(),
            "insert" | "update" | "delete" | "replace" | "with"
        )
    })
}

fn ascii_words(code: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut cur = String::new();
    for ch in code.chars() {
        if ch.is_ascii_alphanumeric() || ch == '_' {
            cur.push(ch.to_ascii_lowercase());
        } else if !cur.is_empty() {
            out.push(std::mem::take(&mut cur));
        }
    }
    if !cur.is_empty() {
        out.push(cur);
    }
    out
}

// ----------------------------------------------------------- Introspection

#[derive(Debug, Clone)]
pub enum SqlIntrospectRequest {
    Schemas,
    Objects {
        schema: String,
    },
    Columns {
        schema: String,
    },
    Detail {
        #[allow(dead_code)]
        schema: String,
        name: String,
        kind: String,
        #[allow(dead_code)]
        signature: Option<String>,
    },
}

const SQL_OBJECT_KINDS: &[&str] = &[
    "table",
    "view",
    "matview",
    "function",
    "procedure",
    "sequence",
    "extension",
];

pub fn parse_introspect_request(val: Option<&Value>) -> Result<SqlIntrospectRequest, &'static str> {
    let Some(obj) = val.and_then(Value::as_object) else {
        return Err("Invalid sql-db:introspect request.");
    };
    let level = obj.get("level").and_then(Value::as_str).unwrap_or("");
    let bounded = |field: &str, max: usize| -> Result<String, &'static str> {
        obj.get(field)
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty() && utf16_len(s) <= max)
            .map(str::to_string)
            .ok_or("Invalid introspect field.")
    };
    match level {
        "schemas" => Ok(SqlIntrospectRequest::Schemas),
        "objects" => Ok(SqlIntrospectRequest::Objects {
            schema: bounded("schema", MAX_NAME_LEN)?,
        }),
        "columns" => Ok(SqlIntrospectRequest::Columns {
            schema: bounded("schema", MAX_NAME_LEN)?,
        }),
        "detail" => {
            let kind = obj
                .get("kind")
                .and_then(Value::as_str)
                .filter(|k| SQL_OBJECT_KINDS.contains(k))
                .ok_or("Invalid introspect object kind.")?
                .to_string();
            let signature = match obj.get("signature") {
                None | Some(Value::Null) => None,
                Some(Value::String(s)) if utf16_len(s) <= MAX_SIGNATURE_LEN => Some(s.clone()),
                _ => return Err("Invalid introspect signature."),
            };
            Ok(SqlIntrospectRequest::Detail {
                schema: bounded("schema", MAX_NAME_LEN)?,
                name: bounded("name", MAX_NAME_LEN)?,
                kind,
                signature,
            })
        }
        _ => Err("Invalid introspect level."),
    }
}

// -------------------------------------------------------------- Row edits

#[derive(Debug, Clone)]
pub struct RowEditStatement {
    pub sql: String,
    pub params: Vec<Option<String>>,
}

#[derive(Debug, Clone)]
pub struct RowEditUpdate {
    pub key: BTreeMap<String, Option<String>>,
    pub values: BTreeMap<String, Option<String>>,
    pub original: BTreeMap<String, Option<String>>,
}

#[derive(Debug, Clone)]
pub struct RowEditDelete {
    pub key: BTreeMap<String, Option<String>>,
    pub original: BTreeMap<String, Option<String>>,
}

#[derive(Debug, Clone)]
pub struct RowEditInsert {
    pub values: BTreeMap<String, Option<String>>,
}

#[derive(Debug, Clone)]
pub struct RowEditChanges {
    pub updates: Vec<RowEditUpdate>,
    pub deletes: Vec<RowEditDelete>,
    pub inserts: Vec<RowEditInsert>,
}

#[derive(Debug, Clone)]
pub struct RowEditTable {
    pub engine: String,
    pub schema: String,
    pub name: String,
    pub columns: Vec<String>,
    pub types: HashMap<String, String>,
    pub primary_key: Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ColumnKind {
    Text,
    Integer,
    Decimal,
    Boolean,
    Float,
    Temporal,
    Binary,
    Other,
}

fn column_kind(engine: &str, declared: Option<&str>) -> ColumnKind {
    let raw = declared.unwrap_or("").trim().to_ascii_lowercase();
    let head = raw
        .split(|c: char| c.is_whitespace() || c == '(')
        .next()
        .unwrap_or("");
    // int4, float8, datetime2: one digit may follow the name.
    let head = ["int", "float", "datetime"]
        .into_iter()
        .find(|name| {
            head.strip_prefix(name)
                .is_some_and(|rest| rest.len() == 1 && rest.as_bytes()[0].is_ascii_digit())
        })
        .unwrap_or(head);
    if head == "bit" && engine == "mysql" {
        return ColumnKind::Binary;
    }
    match head {
        "varchar" | "nvarchar" | "char" | "nchar" | "character" | "bpchar" | "text" | "ntext"
        | "tinytext" | "mediumtext" | "longtext" | "citext" | "string" | "clob" | "uuid"
        | "uniqueidentifier" | "enum" | "set" => ColumnKind::Text,
        "tinyint" | "smallint" | "mediumint" | "int" | "integer" | "bigint" | "hugeint"
        | "uhugeint" | "utinyint" | "usmallint" | "uinteger" | "ubigint" | "serial"
        | "smallserial" | "bigserial" => ColumnKind::Integer,
        "numeric" | "decimal" | "dec" => ColumnKind::Decimal,
        "bool" | "boolean" => ColumnKind::Boolean,
        "float" | "double" | "real" | "money" | "smallmoney" => ColumnKind::Float,
        "date" | "time" | "timetz" | "datetime" | "datetimeoffset" | "smalldatetime"
        | "interval" | "year" => ColumnKind::Temporal,
        "bytea" | "blob" | "tinyblob" | "mediumblob" | "longblob" | "binary" | "varbinary"
        | "image" => ColumnKind::Binary,
        _ if head.starts_with("timestamp") => ColumnKind::Temporal,
        _ => ColumnKind::Other,
    }
}

fn cell_text_is_exact(engine: &str, declared: Option<&str>) -> bool {
    match column_kind(engine, declared) {
        ColumnKind::Binary | ColumnKind::Float => false,
        ColumnKind::Decimal => engine != "sqlserver",
        ColumnKind::Temporal => matches!(engine, "mysql" | "sqlite" | "libsql"),
        _ => true,
    }
}

fn is_binary_column(engine: &str, declared: Option<&str>) -> bool {
    column_kind(engine, declared) == ColumnKind::Binary
}

fn takes_empty_text(engine: &str, declared: Option<&str>) -> bool {
    matches!(
        column_kind(engine, declared),
        ColumnKind::Text | ColumnKind::Other
    )
}

fn compares_exactly(engine: &str, declared: Option<&str>) -> bool {
    let kind = column_kind(engine, declared);
    if !matches!(
        kind,
        ColumnKind::Text | ColumnKind::Integer | ColumnKind::Decimal | ColumnKind::Boolean
    ) {
        return false;
    }
    if engine == "sqlserver" {
        let lower = declared.unwrap_or("").trim().to_ascii_lowercase();
        if lower.starts_with("text") || lower.starts_with("ntext") {
            return false;
        }
    }
    cell_text_is_exact(engine, declared)
}

pub fn row_edit_table_from_detail(
    engine: &str,
    schema: &str,
    name: &str,
    detail: &Value,
) -> Option<RowEditTable> {
    if detail.get("transactional").and_then(Value::as_bool) == Some(false) {
        return None;
    }
    let cols = detail.get("columns").and_then(Value::as_array)?;
    let mut columns = Vec::with_capacity(cols.len());
    let mut types = HashMap::new();
    let mut primary_key = Vec::new();
    for col in cols {
        let col_name = col.get("name").and_then(Value::as_str)?.to_string();
        let col_type = col
            .get("type")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        if col.get("primaryKey").and_then(Value::as_bool) == Some(true) {
            primary_key.push(col_name.clone());
        }
        if !col_type.is_empty() {
            types.insert(col_name.clone(), col_type);
        }
        columns.push(col_name);
    }
    if primary_key.is_empty() {
        return None;
    }
    if !primary_key
        .iter()
        .all(|pk| cell_text_is_exact(engine, types.get(pk).map(String::as_str)))
    {
        return None;
    }
    Some(RowEditTable {
        engine: engine.to_string(),
        schema: schema.to_string(),
        name: name.to_string(),
        columns,
        types,
        primary_key,
    })
}

fn parse_values_map(val: &Value, budget: &mut isize) -> Option<BTreeMap<String, Option<String>>> {
    let obj = val.as_object()?;
    if obj.len() > 512 {
        return None;
    }
    let mut out = BTreeMap::new();
    for (k, v) in obj {
        if k.is_empty() || utf16_len(k) > MAX_NAME_LEN || k == "__proto__" {
            return None;
        }
        let parsed = match v {
            Value::Null => None,
            Value::String(s) if utf16_len(s) <= MAX_EDIT_VALUE_LENGTH => Some(s.clone()),
            _ => return None,
        };
        *budget -= (utf16_len(k) + parsed.as_deref().map_or(0, utf16_len)) as isize;
        if *budget < 0 {
            return None;
        }
        out.insert(k.clone(), parsed);
    }
    Some(out)
}

pub fn parse_row_edit_changes(val: Option<&Value>) -> Option<RowEditChanges> {
    let obj = val?.as_object()?;
    let updates_raw = obj.get("updates")?.as_array()?;
    let deletes_raw = obj.get("deletes")?.as_array()?;
    let inserts_raw = obj.get("inserts")?.as_array()?;
    if updates_raw.len() > MAX_ROW_EDITS
        || deletes_raw.len() > MAX_ROW_EDITS
        || inserts_raw.len() > MAX_ROW_EDITS
    {
        return None;
    }
    if updates_raw.len() + deletes_raw.len() + inserts_raw.len() > MAX_ROW_EDITS {
        return None;
    }
    let mut budget = MAX_CHANGE_SET_LENGTH as isize;
    let mut updates = Vec::with_capacity(updates_raw.len());
    for item in updates_raw {
        let item_obj = item.as_object()?;
        let key = parse_values_map(item_obj.get("key")?, &mut budget)?;
        let values = parse_values_map(item_obj.get("values")?, &mut budget)?;
        let original = match item_obj.get("original") {
            None | Some(Value::Null) => BTreeMap::new(),
            Some(v) => parse_values_map(v, &mut budget)?,
        };
        updates.push(RowEditUpdate {
            key,
            values,
            original,
        });
    }
    let mut deletes = Vec::with_capacity(deletes_raw.len());
    for item in deletes_raw {
        let item_obj = item.as_object()?;
        let key = parse_values_map(item_obj.get("key")?, &mut budget)?;
        let original = match item_obj.get("original") {
            None | Some(Value::Null) => BTreeMap::new(),
            Some(v) => parse_values_map(v, &mut budget)?,
        };
        deletes.push(RowEditDelete { key, original });
    }
    let mut inserts = Vec::with_capacity(inserts_raw.len());
    for item in inserts_raw {
        let item_obj = item.as_object()?;
        let values = parse_values_map(item_obj.get("values")?, &mut budget)?;
        inserts.push(RowEditInsert { values });
    }
    Some(RowEditChanges {
        updates,
        deletes,
        inserts,
    })
}

pub fn row_edit_problem(table: &RowEditTable, changes: &RowEditChanges) -> Option<&'static str> {
    let total = changes.updates.len() + changes.deletes.len() + changes.inserts.len();
    if total == 0 {
        return Some("empty");
    }
    if total > MAX_ROW_EDITS {
        return Some("too-many");
    }
    let col_set: HashSet<&str> = table.columns.iter().map(String::as_str).collect();
    let key_ok = |key: &BTreeMap<String, Option<String>>| -> bool {
        key.len() == table.primary_key.len()
            && table
                .primary_key
                .iter()
                .all(|pk| key.get(pk).is_some_and(Option::is_some))
    };
    let writable = |col: &str, val: &Option<String>| -> bool {
        match val {
            None => true,
            Some(s) => {
                let declared = table.types.get(col).map(String::as_str);
                !is_binary_column(&table.engine, declared)
                    && (!s.is_empty() || takes_empty_text(&table.engine, declared))
            }
        }
    };
    let check_values =
        |values: &BTreeMap<String, Option<String>>, needs_one: bool| -> Option<&'static str> {
            if needs_one && values.is_empty() {
                return Some("invalid-value");
            }
            for col in values.keys() {
                if !col_set.contains(col.as_str()) {
                    return Some("unknown-column");
                }
            }
            for (col, val) in values {
                if !writable(col, val) {
                    return Some("invalid-value");
                }
            }
            None
        };
    let check_original = |original: &BTreeMap<String, Option<String>>| -> bool {
        original.keys().all(|k| col_set.contains(k.as_str()))
    };

    for u in &changes.updates {
        if !key_ok(&u.key) {
            return Some("missing-key");
        }
        if let Some(err) = check_values(&u.values, true) {
            return Some(err);
        }
        if !check_original(&u.original) {
            return Some("unknown-column");
        }
    }
    for d in &changes.deletes {
        if !key_ok(&d.key) {
            return Some("missing-key");
        }
        if !check_original(&d.original) {
            return Some("unknown-column");
        }
    }
    for ins in &changes.inserts {
        if let Some(err) = check_values(&ins.values, false) {
            return Some(err);
        }
    }
    None
}

fn quote_ident(engine: &str, name: &str) -> String {
    match engine {
        "mysql" => format!("`{}`", name.replace('`', "``")),
        "sqlserver" => format!("[{}]", name.replace(']', "]]")),
        _ => format!("\"{}\"", name.replace('"', "\"\"")),
    }
}

fn bind_placeholder(engine: &str, idx_1based: usize) -> String {
    match engine {
        "postgres" | "neon" => format!("${idx_1based}"),
        "sqlserver" => format!("@p{idx_1based}"),
        _ => "?".to_string(),
    }
}

pub fn build_row_edit_statements(
    table: &RowEditTable,
    changes: &RowEditChanges,
) -> Vec<RowEditStatement> {
    let target = if table.schema.is_empty() {
        quote_ident(&table.engine, &table.name)
    } else {
        format!(
            "{}.{}",
            quote_ident(&table.engine, &table.schema),
            quote_ident(&table.engine, &table.name)
        )
    };
    let mut out =
        Vec::with_capacity(changes.updates.len() + changes.deletes.len() + changes.inserts.len());

    let build_where = |key: &BTreeMap<String, Option<String>>,
                       original: &BTreeMap<String, Option<String>>,
                       params: &mut Vec<Option<String>>|
     -> String {
        let mut parts = Vec::new();
        for pk in &table.primary_key {
            let val = key.get(pk).cloned().unwrap_or(None);
            params.push(val);
            let ph = bind_placeholder(&table.engine, params.len());
            parts.push(format!("{} = {ph}", quote_ident(&table.engine, pk)));
        }
        for (col, orig_val) in original {
            if table.primary_key.iter().any(|pk| pk == col) {
                continue;
            }
            let declared = table.types.get(col).map(String::as_str);
            if !compares_exactly(&table.engine, declared) {
                continue;
            }
            match orig_val {
                None => parts.push(format!("{} IS NULL", quote_ident(&table.engine, col))),
                Some(s) => {
                    params.push(Some(s.clone()));
                    let ph = bind_placeholder(&table.engine, params.len());
                    parts.push(format!("{} = {ph}", quote_ident(&table.engine, col)));
                }
            }
        }
        parts.join(" AND ")
    };

    for u in &changes.updates {
        let mut params = Vec::new();
        let mut sets = Vec::with_capacity(u.values.len());
        for (col, val) in &u.values {
            params.push(val.clone());
            let ph = bind_placeholder(&table.engine, params.len());
            sets.push(format!("{} = {ph}", quote_ident(&table.engine, col)));
        }
        let where_clause = build_where(&u.key, &u.original, &mut params);
        out.push(RowEditStatement {
            sql: format!(
                "UPDATE {target} SET {} WHERE {where_clause}",
                sets.join(", ")
            ),
            params,
        });
    }

    for d in &changes.deletes {
        let mut params = Vec::new();
        let where_clause = build_where(&d.key, &d.original, &mut params);
        out.push(RowEditStatement {
            sql: format!("DELETE FROM {target} WHERE {where_clause}"),
            params,
        });
    }

    for ins in &changes.inserts {
        if ins.values.is_empty() {
            let sql = if table.engine == "mysql" {
                format!("INSERT INTO {target} () VALUES ()")
            } else {
                format!("INSERT INTO {target} DEFAULT VALUES")
            };
            out.push(RowEditStatement {
                sql,
                params: Vec::new(),
            });
        } else {
            let mut params = Vec::new();
            let mut cols = Vec::with_capacity(ins.values.len());
            let mut vals = Vec::with_capacity(ins.values.len());
            for (col, val) in &ins.values {
                cols.push(quote_ident(&table.engine, col));
                params.push(val.clone());
                vals.push(bind_placeholder(&table.engine, params.len()));
            }
            out.push(RowEditStatement {
                sql: format!(
                    "INSERT INTO {target} ({}) VALUES ({})",
                    cols.join(", "),
                    vals.join(", ")
                ),
                params,
            });
        }
    }

    out
}

// ------------------------------------------------------------- SQLite Driver

pub struct SqliteDriver {
    path: PathBuf,
    read_only: bool,
    /// How long row edits wait for a lock another reader or writer holds.
    pub lock_wait: Duration,
}

impl SqliteDriver {
    pub fn new(path: PathBuf, read_only: bool) -> Self {
        Self {
            path,
            read_only,
            lock_wait: EDIT_LOCK_WAIT,
        }
    }

    /// Opens the file; statements still running at `deadline` are interrupted.
    fn open_until(&self, read_only: bool, deadline: Instant) -> Result<Connection, SqlDriverError> {
        let mut conn = open_sqlite_connection(&self.path, read_only)?;
        conn.progress_handler(1000, Some(move || Instant::now() >= deadline))?;
        conn.busy_timeout(self.lock_wait.min(CATALOG_LOCK_WAIT))?;
        Ok(conn)
    }
}

/// Opens a single SQLite file and denies `ATTACH` (and therefore `VACUUM INTO`)
/// so a query can never touch files outside the checked path.
pub fn open_sqlite_connection(path: &Path, read_only: bool) -> Result<Connection, SqlDriverError> {
    if !path.exists() {
        return Err(SqlDriverError::file(
            format!("Database file does not exist: {}", path.display()),
            "file-missing",
        ));
    }
    if !path.is_file() {
        return Err(SqlDriverError::file(
            format!("Database path is not a file: {}", path.display()),
            "file-unreadable",
        ));
    }
    let flags = if read_only {
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX
    } else {
        OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX
    };
    let mut conn = Connection::open_with_flags(path, flags)
        .map_err(|e| SqlDriverError::file(e.to_string(), "file-unreadable"))?;
    // As in node:sqlite, a misspelled quoted name is an error rather than a string.
    for fallback in [
        DbConfig::SQLITE_DBCONFIG_DQS_DML,
        DbConfig::SQLITE_DBCONFIG_DQS_DDL,
    ] {
        conn.set_db_config(fallback, false)
            .map_err(|e| SqlDriverError::file(e.to_string(), "file-unreadable"))?;
    }
    conn.authorizer(Some(|ctx: rusqlite::hooks::AuthContext<'_>| {
        if matches!(ctx.action, AuthAction::Attach { .. }) {
            Authorization::Deny
        } else {
            Authorization::Allow
        }
    }))
    .map_err(|e| SqlDriverError::file(e.to_string(), "file-unreadable"))?;
    Ok(conn)
}

/// Prepares the one statement in `sql`. `Connection::prepare` recurses once per
/// statement, so a long script would overflow the stack.
fn prepare_one<'c>(conn: &'c Connection, sql: &str) -> rusqlite::Result<Statement<'c>> {
    let mut batch = Batch::new(conn, sql);
    let first = batch.next()?.ok_or(rusqlite::Error::Empty)?;
    match batch.next()? {
        None => Ok(first),
        Some(_) => Err(rusqlite::Error::MultipleStatement),
    }
}

/// Which file a path names, so a replaced one is noticed. Windows keeps an
/// open database from being replaced.
fn file_identity(path: &Path) -> Option<(u64, u64)> {
    let meta = std::fs::metadata(path).ok()?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        Some((meta.dev(), meta.ino()))
    }
    #[cfg(not(unix))]
    {
        let _ = meta;
        Some((0, 0))
    }
}

pub fn sqlite_column_type(declared: Option<&str>) -> String {
    let upper = declared.unwrap_or("").trim().to_ascii_uppercase();
    if upper.is_empty() {
        return "VALUE".to_string();
    }
    if upper.contains("INT") {
        return if matches!(upper.as_str(), "INTEGER" | "BIGINT" | "SMALLINT") {
            upper
        } else {
            "BIGINT".to_string()
        };
    }
    if upper.contains("REAL") || upper.contains("FLOA") || upper.contains("DOUB") {
        return "DOUBLE".to_string();
    }
    if upper.contains("DECIMAL") || upper.contains("NUMERIC") {
        return "DECIMAL".to_string();
    }
    if upper.contains("BLOB") {
        return "BLOB".to_string();
    }
    upper
}

fn sqlite_cell_to_json(val: ValueRef<'_>) -> Value {
    match val {
        ValueRef::Null => Value::Null,
        // Match node:sqlite `setReadBigInts(true)` + `toJsonCell(bigint)` so 64-bit
        // SQLite integers never lose precision in JS numbers.
        ValueRef::Integer(i) => Value::String(i.to_string()),
        ValueRef::Real(f) => Number::from_f64(f).map(Value::Number).unwrap_or_else(|| {
            let s = if f.is_nan() {
                "NaN"
            } else if f.is_sign_negative() {
                "-Infinity"
            } else {
                "Infinity"
            };
            Value::String(s.to_string())
        }),
        ValueRef::Text(bytes) => Value::String(String::from_utf8_lossy(bytes).into_owned()),
        ValueRef::Blob(bytes) => Value::String(base64_encode(bytes)),
    }
}

impl SqlDriver for SqliteDriver {
    fn version(&self) -> Result<String, SqlDriverError> {
        let conn = open_sqlite_connection(&self.path, self.read_only)?;
        let ver: String = conn.query_row("SELECT sqlite_version()", [], |r| r.get(0))?;
        Ok(format!("SQLite {ver}"))
    }

    fn introspect(
        &self,
        request: &SqlIntrospectRequest,
        deadline: Instant,
    ) -> Result<Value, SqlDriverError> {
        let conn = self.open_until(true, deadline)?;
        match request {
            SqlIntrospectRequest::Schemas => {
                let objects: i64 = conn
                    .query_row(
                        "SELECT COUNT(*) FROM sqlite_master WHERE type IN ('table','view') AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\'",
                        [],
                        |r| r.get(0),
                    )?;
                Ok(json!({
                    "schemas": [{ "name": "main", "objects": objects.max(0) as u64 }]
                }))
            }
            SqlIntrospectRequest::Objects { schema } => {
                if schema != "main" {
                    return Ok(json!({ "objects": [], "truncated": false }));
                }
                let mut stmt = conn
                    .prepare(&format!(
                        "SELECT type AS kind, name FROM sqlite_master WHERE type IN ('table','view') AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' ORDER BY type, name LIMIT {}",
                        MAX_INTROSPECT_OBJECTS + 1
                    ))?;
                let rows =
                    stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?;
                let mut objects = Vec::new();
                let mut truncated = false;
                for item in rows {
                    let (kind, name) = item?;
                    if objects.len() >= MAX_INTROSPECT_OBJECTS {
                        truncated = true;
                        break;
                    }
                    objects.push(json!({ "kind": kind, "name": name }));
                }
                Ok(json!({ "objects": objects, "truncated": truncated }))
            }
            SqlIntrospectRequest::Columns { schema } => {
                if schema != "main" {
                    return Ok(json!({ "columns": [], "truncated": false }));
                }
                let mut stmt = conn
                    .prepare(&format!(
                        "SELECT m.name AS tbl, p.name AS name, p.type AS type FROM sqlite_master m JOIN pragma_table_info(m.name) p WHERE m.type IN ('table','view') AND m.name NOT LIKE 'sqlite\\_%' ESCAPE '\\' ORDER BY m.name, p.cid LIMIT {}",
                        MAX_INTROSPECT_COLUMNS + 1
                    ))?;
                let rows = stmt.query_map([], |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, Option<String>>(2)?,
                    ))
                })?;
                let mut columns = Vec::new();
                let mut truncated = false;
                for item in rows {
                    let (tbl, name, ty) = item?;
                    if columns.len() >= MAX_INTROSPECT_COLUMNS {
                        truncated = true;
                        break;
                    }
                    let ty_str = ty
                        .filter(|s| !s.is_empty())
                        .unwrap_or_else(|| "VALUE".into());
                    columns.push(json!({ "table": tbl, "name": name, "type": ty_str }));
                }
                Ok(json!({ "columns": columns, "truncated": truncated }))
            }
            SqlIntrospectRequest::Detail { name, kind, .. } => {
                let ddl_raw: Option<String> = conn
                    .query_row(
                        "SELECT sql FROM sqlite_master WHERE name = ?1",
                        [name.as_str()],
                        |r| r.get(0),
                    )
                    .ok()
                    .flatten();

                let mut fk_stmt = conn
                    .prepare(
                        "SELECT [from] AS col, [table] AS ref_table, [to] AS ref_column FROM pragma_foreign_key_list(?1)",
                    )?;
                let mut references: HashMap<String, Value> = HashMap::new();
                let fk_rows = fk_stmt.query_map([name.as_str()], |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, Option<String>>(2)?,
                    ))
                })?;
                for fk in fk_rows {
                    let (col, ref_table, ref_col) = fk?;
                    references.insert(
                        col,
                        json!({
                            "schema": "main",
                            "table": ref_table,
                            "column": ref_col.unwrap_or_default(),
                        }),
                    );
                }

                let mut col_stmt = conn
                    .prepare(
                        "SELECT name, type, \"notnull\" AS not_null, dflt_value AS dflt, pk FROM pragma_table_info(?1) ORDER BY cid",
                    )?;
                let col_rows = col_stmt.query_map([name.as_str()], |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, Option<String>>(1)?,
                        r.get::<_, i64>(2)?,
                        r.get::<_, Option<String>>(3)?,
                        r.get::<_, i64>(4)?,
                    ))
                })?;
                let mut columns = Vec::new();
                for col in col_rows {
                    let (col_name, ty, not_null, dflt, pk) = col?;
                    let mut entry = Map::new();
                    entry.insert("name".to_string(), Value::String(col_name.clone()));
                    entry.insert(
                        "type".to_string(),
                        Value::String(
                            ty.filter(|s| !s.is_empty())
                                .unwrap_or_else(|| "VALUE".to_string()),
                        ),
                    );
                    entry.insert("nullable".to_string(), Value::Bool(not_null == 0));
                    if let Some(d) = dflt {
                        entry.insert("default".to_string(), Value::String(d));
                    }
                    if pk > 0 {
                        entry.insert("primaryKey".to_string(), Value::Bool(true));
                    }
                    if let Some(r) = references.get(&col_name) {
                        entry.insert("references".to_string(), r.clone());
                    }
                    columns.push(Value::Object(entry));
                }

                let mut idx_stmt = conn
                    .prepare(
                        "SELECT l.name AS name, l.\"unique\" AS uniq, l.origin AS origin, i.name AS col FROM pragma_index_list(?1) l JOIN pragma_index_info(l.name) i ORDER BY l.name, i.seqno",
                    )?;
                let idx_rows = idx_stmt.query_map([name.as_str()], |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, i64>(1)?,
                        r.get::<_, String>(2)?,
                        r.get::<_, Option<String>>(3)?,
                    ))
                })?;
                let mut idx_order: Vec<String> = Vec::new();
                let mut idx_map: HashMap<String, (Vec<String>, bool, bool)> = HashMap::new();
                for row in idx_rows {
                    let (idx_name, uniq, origin, col) = row?;
                    let entry = idx_map.entry(idx_name.clone()).or_insert_with(|| {
                        idx_order.push(idx_name);
                        (Vec::new(), uniq == 1, origin == "pk")
                    });
                    if let Some(c) = col {
                        entry.0.push(c);
                    }
                }
                let indexes: Vec<Value> = idx_order
                    .into_iter()
                    .filter_map(|idx_name| {
                        let (cols, unique, primary) = idx_map.remove(&idx_name)?;
                        Some(json!({
                            "name": idx_name,
                            "columns": cols,
                            "unique": unique,
                            "primary": primary,
                        }))
                    })
                    .collect();

                let mut detail = json!({
                    "kind": kind,
                    "schema": "main",
                    "name": name,
                    "columns": columns,
                    "indexes": indexes,
                });
                if let Some(sql) = ddl_raw {
                    detail["ddl"] = Value::String(format!("{sql};"));
                }
                Ok(json!({ "detail": detail }))
            }
        }
    }

    fn apply_edits(
        &self,
        statements: &[RowEditStatement],
        deadline: Instant,
    ) -> Result<usize, SqlEditError> {
        if self.read_only {
            return Err(SqlEditError {
                message: "Connection is read-only.".to_string(),
                fix: None,
                edit: None,
            });
        }
        let mut conn = self.open_until(false, deadline).map_err(|e| SqlEditError {
            message: e.message,
            fix: e.fix,
            edit: None,
        })?;
        let _ = conn.busy_timeout(self.lock_wait);
        conn.execute_batch("BEGIN IMMEDIATE")?;
        let applied = apply_in_transaction(&conn, statements, deadline);
        // SQLite may already have rolled back, after a full disk for one.
        if applied.is_err() && !conn.is_autocommit() {
            let _ = conn.progress_handler(0, None::<fn() -> bool>);
            let _ = conn.execute_batch("ROLLBACK");
        }
        applied
    }
}

fn apply_in_transaction(
    conn: &Connection,
    statements: &[RowEditStatement],
    deadline: Instant,
) -> Result<usize, SqlEditError> {
    let in_time = || {
        if Instant::now() < deadline {
            Ok(())
        } else {
            Err(RowEditFailure::TooSlow)
        }
    };
    for (index, stmt) in statements.iter().enumerate() {
        in_time()?;
        let touched = conn
            .prepare(&stmt.sql)?
            .execute(params_from_iter(stmt.params.iter()))? as u64;
        if touched != 1 {
            let change = index + 1;
            return Err(RowEditFailure::Conflict { change, touched }.into());
        }
    }
    in_time()?;
    conn.execute_batch("COMMIT")?;
    Ok(statements.len())
}

// --------------------------------------------------- Streaming Run Manager

enum StreamCommand {
    Fetch {
        limit: usize,
        max_bytes: usize,
        reply: mpsc::SyncSender<Value>,
    },
    Close,
}

/// Which handle a run uses, as in Electron's SQLite driver.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SqliteAccess {
    ReadOnly,
    ReadWrite,
    /// A confirmed write on a read-only connection: its own handle, closed with the run.
    OneWrite,
}

/// Stops one run: its flags, and the interrupt handle while it holds a connection.
pub struct RunControl {
    session_id: String,
    interrupt: Mutex<Option<InterruptHandle>>,
    cancel_hook: Mutex<Option<Box<dyn FnOnce() + Send>>>,
    cancelled: AtomicBool,
    timed_out: AtomicBool,
    /// A socket engine sent the statement, so only its server knows how it ends.
    sent: AtomicBool,
    writes: AtomicBool,
    in_parts: AtomicBool,
    saved_some: AtomicBool,
    settled: Mutex<bool>,
    settled_cv: Condvar,
}

impl RunControl {
    pub(crate) fn new(session_id: &str) -> Self {
        Self {
            session_id: session_id.to_string(),
            interrupt: Mutex::new(None),
            cancel_hook: Mutex::new(None),
            cancelled: AtomicBool::new(false),
            timed_out: AtomicBool::new(false),
            sent: AtomicBool::new(false),
            writes: AtomicBool::new(false),
            in_parts: AtomicBool::new(false),
            saved_some: AtomicBool::new(false),
            settled: Mutex::new(false),
            settled_cv: Condvar::new(),
        }
    }

    pub(crate) fn cancel(&self) {
        self.stop(&self.cancelled);
        self.settle();
    }

    fn stop(&self, flag: &AtomicBool) {
        flag.store(true, Ordering::SeqCst);
        if let Some(handle) = self.interrupt.lock().expect("run interrupt").as_ref() {
            handle.interrupt();
        }
        if let Some(hook) = self.cancel_hook.lock().expect("run cancel hook").take() {
            thread::spawn(hook);
        }
    }

    pub fn set_cancel_hook(&self, hook: Box<dyn FnOnce() + Send>) {
        if self.is_stopped() {
            thread::spawn(hook);
            return;
        }
        *self.cancel_hook.lock().expect("run cancel hook") = Some(hook);
        if self.is_stopped()
            && let Some(h) = self.cancel_hook.lock().expect("run cancel hook").take()
        {
            thread::spawn(h);
        }
    }

    /// Ends the timeout: the run has its first page, or was cancelled.
    fn settle(&self) {
        *self.settled.lock().expect("run settled") = true;
        self.settled_cv.notify_all();
    }

    fn time_out_after(&self, limit: Duration) {
        let guard = self.settled.lock().expect("run settled");
        let (guard, _) = self
            .settled_cv
            .wait_timeout_while(guard, limit, |settled| !*settled)
            .expect("run settled");
        // Under the lock, so a run that settled can no longer time out.
        if !*guard {
            self.stop(&self.timed_out);
        }
    }

    fn is_stopped(&self) -> bool {
        self.cancelled.load(Ordering::SeqCst) || self.timed_out.load(Ordering::SeqCst)
    }

    pub fn check(&self) -> Result<(), SqlDriverError> {
        if self.timed_out.load(Ordering::SeqCst) {
            Err(SqlDriverError::timed_out())
        } else if self.cancelled.load(Ordering::SeqCst) {
            Err(SqlDriverError::cancelled("Query cancelled"))
        } else {
            Ok(())
        }
    }
}

impl RunControl {
    /// Call before the first byte of the statement, with a cancel hook set that ends its read
    /// within seconds: from here on a stop waits for the statement's own outcome.
    pub(crate) fn begin_statement(&self) -> Result<(), SqlDriverError> {
        // Marked before the check: a stop either prevents the statement or waits for it.
        self.sent.store(true, Ordering::SeqCst);
        self.check()
    }

    /// The run may write, so its rows are one read that ends when the server confirms them.
    pub(crate) fn writes(&self) -> bool {
        self.writes.load(Ordering::SeqCst)
    }

    #[cfg(test)]
    pub(crate) fn set_writes(&self, writes: bool) {
        self.writes.store(writes, Ordering::SeqCst);
    }

    /// Notes what a stop of this statement can leave behind.
    pub(crate) fn describe(&self, engine: &str, sql: &str) {
        let in_parts = can_be_saved_in_parts(engine, sql);
        self.in_parts.store(in_parts, Ordering::SeqCst);
    }

    /// True when the run may have saved a part of its work before it was stopped.
    pub(crate) fn saves_in_parts(&self) -> bool {
        self.writes() && self.in_parts.load(Ordering::SeqCst)
    }

    /// Statements of this script are committed, whatever becomes of the rest.
    pub(crate) fn note_saved(&self) {
        self.saved_some.store(true, Ordering::SeqCst);
    }

    pub(crate) fn was_sent(&self) -> bool {
        self.sent.load(Ordering::SeqCst)
    }

    /// Why the run failed, as far as anyone can know it.
    pub(crate) fn failure(&self, err: SqlDriverError) -> SqlDriverError {
        let stopped = self.check().err();
        if !self.was_sent() {
            // A stop closes the connection, and the request then fails for that reason alone.
            return stopped.unwrap_or(err);
        }
        if err.explained && self.writes() {
            return err;
        }
        if self.writes() && err.step.is_some() {
            return SqlDriverError::connect(
                "server",
                err.fix.unwrap_or("unreachable"),
                format!(
                    "The connection ended before the server confirmed this statement, so its changes may or may not be saved. Check the data before you run it again. ({})",
                    err.message
                ),
            );
        }
        if let Some(stopped) = &stopped
            && self.saved_some.load(Ordering::SeqCst)
        {
            return SqlDriverError {
                message: format!(
                    "{}. Statements before it in this script may already be saved.",
                    stopped.message
                ),
                explained: true,
                ..stopped.clone()
            };
        }
        stopped.unwrap_or(SqlDriverError {
            cancelled: false,
            timed_out: false,
            ..err
        })
    }

    /// The answer to a stop that the server needs long for, such as undoing a large write.
    fn still_ending(&self) -> SqlDriverError {
        const ENDING: &str = "The statement was stopped, but the server has not finished ending it. This connection can run nothing else until then.";
        if self.writes() {
            return SqlDriverError::connect(
                "server",
                "unknown",
                format!(
                    "{ENDING} Its changes may or may not be saved. Check the data before you run it again."
                ),
            );
        }
        SqlDriverError {
            message: ENDING.to_string(),
            ..self.check().err().unwrap_or_else(SqlDriverError::timed_out)
        }
    }
}

pub(crate) fn is_socket_sql_engine(engine: &str) -> bool {
    matches!(engine, "postgres" | "mysql" | "sqlserver")
}

type FileHandle = (Connection, Option<(u64, u64)>);

/// One SQLite handle per connection, reused between runs so transactions and
/// temporary tables last, and lent to one run at a time in the order they came.
struct SqliteSession {
    path: PathBuf,
    read_only: bool,
    slot: Mutex<SessionSlot>,
    freed: Condvar,
}

#[derive(Default)]
struct SessionSlot {
    /// The run at the front holds the handle.
    queue: VecDeque<Arc<RunControl>>,
    idle: Option<FileHandle>,
    /// The handle's last statement left a transaction open.
    in_transaction: bool,
}

struct SessionLease {
    session: Arc<SqliteSession>,
    run: Arc<RunControl>,
    access: SqliteAccess,
    handle: Option<FileHandle>,
}

impl SqliteSession {
    fn new(path: PathBuf, read_only: bool) -> Arc<Self> {
        Arc::new(Self {
            path,
            read_only,
            slot: Mutex::default(),
            freed: Condvar::new(),
        })
    }

    fn lease(
        self: &Arc<Self>,
        run: &Arc<RunControl>,
        access: SqliteAccess,
    ) -> Result<SessionLease, SqlDriverError> {
        let mut lease = SessionLease {
            session: Arc::clone(self),
            run: Arc::clone(run),
            access,
            handle: None,
        };
        let mut slot = self.slot.lock().expect("sqlite session slot");
        while !slot
            .queue
            .front()
            .is_some_and(|next| Arc::ptr_eq(next, run))
        {
            if let Err(stopped) = run.check() {
                drop(slot);
                return Err(stopped);
            }
            (slot, _) = self
                .freed
                .wait_timeout(slot, SESSION_WAIT_POLL)
                .expect("sqlite session slot");
        }
        let file = file_identity(&self.path);
        if access != SqliteAccess::OneWrite {
            // A replaced file is opened again, except inside a transaction: its later
            // writes would then commit on their own.
            lease.handle = slot
                .idle
                .take()
                .filter(|(conn, opened)| *opened == file || !conn.is_autocommit());
        }
        drop(slot);
        if lease.handle.is_none() {
            let conn = open_sqlite_connection(&self.path, access == SqliteAccess::ReadOnly)?;
            lease.handle = Some((conn, file));
        }
        let conn = lease.connection();
        let flags = Arc::clone(run);
        conn.progress_handler(1000, Some(move || flags.is_stopped()))
            .map_err(|e| SqlDriverError::file(e.to_string(), "file-unreadable"))?;
        *run.interrupt.lock().expect("run interrupt") = Some(conn.get_interrupt_handle());
        run.check()?;
        Ok(lease)
    }

    /// Waits for a closed run to give the handle back, and with it its locks.
    /// False when it still holds them.
    fn wait_until_left(&self, run: &Arc<RunControl>) -> bool {
        let slot = self.slot.lock().expect("sqlite session slot");
        let (_slot, waited) = self
            .freed
            .wait_timeout_while(slot, EDIT_LOCK_WAIT, |slot| {
                slot.queue.iter().any(|queued| Arc::ptr_eq(queued, run))
            })
            .expect("sqlite session slot");
        !waited.timed_out()
    }
}

impl SessionLease {
    fn connection(&mut self) -> &mut Connection {
        &mut self.handle.as_mut().expect("leased sqlite connection").0
    }
}

impl Drop for SessionLease {
    fn drop(&mut self) {
        // A late cancel of this run must not interrupt the next one on the same handle.
        *self.run.interrupt.lock().expect("run interrupt") = None;
        let mut slot = self.session.slot.lock().expect("sqlite session slot");
        if self.access != SqliteAccess::OneWrite
            && let Some(handle) = self.handle.take()
        {
            slot.in_transaction = !handle.0.is_autocommit();
            slot.idle = Some(handle);
        }
        slot.queue.retain(|run| !Arc::ptr_eq(run, &self.run));
        self.session.freed.notify_all();
    }
}

struct OpenStreamRun {
    control: Arc<RunControl>,
    /// Pages being read right now.
    fetching: usize,
    /// Ends after those pages, because another run waits for the session.
    leaving: bool,
    /// The statement changed the database before its first page was ready.
    wrote: bool,
    /// The run left a transaction open, which rolls back if its session is dropped.
    in_transaction: bool,
    cmd_tx: mpsc::SyncSender<StreamCommand>,
}

impl OpenStreamRun {
    /// Whether closing it frees a lock: a write has its rows in memory, and a
    /// transaction keeps the lock anyway.
    fn frees_a_lock(&self) -> bool {
        !self.wrote && !self.in_transaction
    }

    fn abort(self) {
        self.control.cancel();
        let _ = self.cmd_tx.try_send(StreamCommand::Close);
    }

    /// Lets a page being read arrive first; true when the result can be forgotten now.
    fn leave_session(&mut self) -> bool {
        self.leaving = true;
        if self.cmd_tx.try_send(StreamCommand::Close).is_err() {
            self.control.cancel();
        }
        self.fetching == 0
    }
}

struct FirstPage {
    result: Value,
    /// Set while the result has more rows to page.
    stream: Option<OpenStreamRun>,
    /// The run left a transaction open, which rolls back if its session is dropped.
    in_transaction: bool,
}

type WorkerReply = Result<FirstPage, SqlDriverError>;

#[derive(Default)]
struct SqlRunRegistry {
    sessions: HashMap<String, Arc<SqliteSession>>,
    inflight: HashMap<String, Arc<RunControl>>,
    open_runs: HashMap<String, OpenStreamRun>,
    /// Row edits being applied, by connection.
    edits: HashMap<String, usize>,
}

#[derive(Default)]
pub struct SqlRunManager {
    state: Mutex<SqlRunRegistry>,
}

pub fn closed_sql_result() -> Value {
    json!({
        "rows": [],
        "done": true,
        "bytes": 0,
        "errorMessage": "This result is closed or no longer available.",
        "closed": true,
    })
}

pub fn failed_sql_run(
    engine: &str,
    duration_ms: u64,
    status: &str,
    message: &str,
    fix: Option<&str>,
) -> Value {
    let mut out = json!({
        "status": status,
        "engine": engine,
        "columns": [],
        "rows": [],
        "rowCount": 0,
        "tooLarge": false,
        "rowCountIsLowerBound": false,
        "hasMore": false,
        "durationMs": duration_ms,
        "errorMessage": message,
    });
    if let Some(f) = fix {
        out["fix"] = Value::String(f.to_string());
    }
    out
}

/// A run `cancel` can reach, from the moment the request arrives until it is dropped.
pub struct RegisteredRun<'a> {
    manager: &'a SqlRunManager,
    id: String,
    control: Arc<RunControl>,
}

impl Drop for RegisteredRun<'_> {
    fn drop(&mut self) {
        let mut state = self.manager.state.lock().expect("sql run state mutex");
        state.take_inflight(&self.id, &self.control);
    }
}

/// Keeps results that would lock out a row edit from opening until it is dropped.
pub struct EditTurn<'a> {
    manager: &'a SqlRunManager,
    connection_id: String,
}

impl Drop for EditTurn<'_> {
    fn drop(&mut self) {
        let mut state = self.manager.state.lock().expect("sql run state mutex");
        if let Some(edits) = state.edits.get_mut(&self.connection_id) {
            *edits -= 1;
            if *edits == 0 {
                state.edits.remove(&self.connection_id);
            }
        }
    }
}

type RowPage = (Vec<Value>, usize, bool);

struct HttpFirstPage {
    columns: Vec<Value>,
    affected_rows: Option<u64>,
    phases: Value,
    page: RowPage,
}

struct HttpRowPager {
    rows: crate::sql_http::HttpRows,
    pending: Option<Value>,
    /// Rows kept of a write that returned more than fit in memory.
    cut_at: Option<usize>,
}

impl HttpRowPager {
    fn page(&mut self, limit: usize, max_bytes: usize) -> Result<RowPage, SqlDriverError> {
        let mut next_row = || self.rows.next().transpose();
        let (rows, bytes, done) = read_page(&mut next_row, &mut self.pending, limit, max_bytes)?;
        match self.cut_at {
            // An error, so the rows kept never pass for the whole result.
            Some(kept) if done && rows.is_empty() => {
                Err(SqlDriverError::sql(left_out_message(kept)))
            }
            cut => Ok((rows, bytes, done && cut.is_none())),
        }
    }

    /// Answers `fetch` until the rows end or the run is closed.
    fn serve(mut self, commands: &mpsc::Receiver<StreamCommand>, control: &RunControl) {
        while let Ok(StreamCommand::Fetch {
            limit,
            max_bytes,
            reply,
        }) = commands.recv()
        {
            let page = self.page(limit, max_bytes);
            let answer = match page {
                _ if control.is_stopped() => closed_sql_result(),
                Ok((rows, bytes, done)) => json!({ "rows": rows, "done": done, "bytes": bytes }),
                Err(err) => {
                    json!({ "rows": [], "done": true, "bytes": 0, "errorMessage": err.message })
                }
            };
            let done = answer["done"] == true;
            let _ = reply.send(answer);
            if done {
                break;
            }
        }
    }
}

impl SqlRunRegistry {
    /// Removes the run unless a newer one took its id; false when it was already gone.
    fn take_inflight(&mut self, run_id: &str, control: &Arc<RunControl>) -> bool {
        let current = self
            .inflight
            .get(run_id)
            .is_some_and(|run| Arc::ptr_eq(run, control));
        if current {
            self.inflight.remove(run_id);
        }
        current
    }
}

impl SqlRunManager {
    pub fn register(&self, run_id: &str, session_id: &str) -> RegisteredRun<'_> {
        let control = Arc::new(RunControl::new(session_id));
        let mut state = self.state.lock().expect("sql run state mutex");
        let replaced = state
            .inflight
            .insert(run_id.to_string(), Arc::clone(&control));
        drop(state);
        if let Some(run) = replaced {
            run.cancel();
        }
        RegisteredRun {
            manager: self,
            id: run_id.to_string(),
            control,
        }
    }

    /// `work` looks up the host, signs in and runs the statement, so Stop and the timeout cover it all.
    pub fn execute_http_run<F>(
        &self,
        run: &RegisteredRun<'_>,
        engine: &str,
        writes: bool,
        timeout_ms: u64,
        work: F,
    ) -> Result<Value, SqlDriverError>
    where
        F: FnOnce(&RunControl) -> Result<crate::sql_http::HttpQueryResult, SqlDriverError>
            + Send
            + 'static,
    {
        let started = Instant::now();
        run.control.check()?;
        run.control.writes.store(writes, Ordering::SeqCst);
        // Close any prior open cursor for the same runId or sessionId.
        {
            let mut state = self.state.lock().expect("sql run state mutex");
            let shares_session = is_socket_sql_engine(engine);
            let closed: Vec<OpenStreamRun> = state
                .open_runs
                .extract_if(|id, open| {
                    if *id == run.id {
                        return true;
                    }
                    open.control.session_id == run.control.session_id
                        && (!shares_session || open.leave_session())
                })
                .map(|(_, open)| open)
                .collect();
            drop(state);
            closed.into_iter().for_each(OpenStreamRun::abort);
        }

        let watchdog = Arc::clone(&run.control);
        thread::spawn(move || watchdog.time_out_after(Duration::from_millis(timeout_ms)));

        let (page_tx, page_rx) = mpsc::sync_channel(1);
        let (cmd_tx, cmd_rx) = mpsc::sync_channel::<StreamCommand>(4);
        let control = Arc::clone(&run.control);
        thread::spawn(move || {
            let answer = work(&control).and_then(|answer| {
                let fetching = Instant::now();
                let mut rows = HttpRowPager {
                    rows: answer.rows,
                    pending: None,
                    cut_at: None,
                };
                // The server commits a write when its last row is read, so read them all first.
                if writes && answer.streamed && control.was_sent() {
                    let columns = answer.columns.len();
                    let mut next_row = || rows.rows.next().transpose();
                    let (kept, cut) = read_written_rows(&mut next_row, columns, MAX_WRITTEN_BYTES)?;
                    rows.cut_at = cut.then_some(kept.len());
                    rows.rows = Box::new(kept.into_iter().map(Ok));
                }
                let page = rows.page(MAX_RESULT_ROWS, MAX_RESULT_PREVIEW_BYTES)?;
                let fetch_ms = answer
                    .streamed
                    .then(|| fetching.elapsed().as_secs_f64() * 1000.0);
                let first = HttpFirstPage {
                    columns: answer.columns,
                    affected_rows: answer.affected_rows,
                    phases: build_phases(None, answer.execute_ms, fetch_ms),
                    page,
                };
                Ok((first, rows))
            });
            let (first, rest) = match answer {
                Ok((first, rows)) => (Ok(first), Some(rows)),
                Err(err) => (Err(err), None),
            };
            // The send fails when the run was stopped: nobody will page the rest.
            if page_tx.send(first).is_ok()
                && let Some(rows) = rest
            {
                rows.serve(&cmd_rx, &control);
            }
        });

        let mut stopped_at = None;
        let outcome = loop {
            match page_rx.recv_timeout(SESSION_WAIT_POLL) {
                Ok(outcome) => break outcome,
                Err(mpsc::RecvTimeoutError::Timeout) => {
                    // The stop is read first, so a statement sent since then is waited for.
                    if let Err(stopped) = run.control.check() {
                        if !run.control.was_sent() {
                            break Err(stopped);
                        }
                        let since = *stopped_at.get_or_insert_with(Instant::now);
                        if since.elapsed() > STOP_ANSWER {
                            return Err(run.control.still_ending());
                        }
                    }
                }
                Err(mpsc::RecvTimeoutError::Disconnected) => {
                    break Err(SqlDriverError::sql(
                        "The HTTP query worker stopped unexpectedly.",
                    ));
                }
            }
        };
        run.control.settle();
        let first = outcome.map_err(|err| run.control.failure(err))?;
        // Rows of a stopped read are partial news; a statement without rows did take effect.
        if run.control.was_sent() && !writes && !first.columns.is_empty() {
            run.control.check()?;
        }

        let (page_rows, _bytes, done) = first.page;
        let has_more = !done;
        let mut response = json!({
            "status": if has_more { "too-large" } else { "success" },
            "engine": engine,
            "columns": first.columns,
            "rowCount": page_rows.len(),
            "rows": page_rows,
            "tooLarge": has_more,
            "rowCountIsLowerBound": has_more,
            "hasMore": has_more,
            "durationMs": started.elapsed().as_millis() as u64,
            "phases": first.phases,
        });
        if let Some(affected) = first.affected_rows {
            response["affectedRows"] = json!(affected);
        }

        if has_more {
            let mut open_run = OpenStreamRun {
                control: Arc::clone(&run.control),
                fetching: 0,
                leaving: false,
                wrote: writes,
                in_transaction: false,
                cmd_tx,
            };
            let mut state = self.state.lock().expect("sql run state mutex");
            let current = state.take_inflight(&run.id, &run.control);
            // The session is lent to one run at a time, so one that sent nothing yet waits for it.
            let awaited = run.control.was_sent()
                && !writes
                && state.inflight.values().any(|other| {
                    other.session_id == run.control.session_id
                        && !other.was_sent()
                        && !other.is_stopped()
                });
            if current && !run.control.is_stopped() {
                if awaited {
                    open_run.leave_session();
                } else {
                    state.open_runs.insert(run.id.clone(), open_run);
                }
            } else {
                drop(state);
                let stopped = run.control.check();
                open_run.abort();
                // Too late to undo a write: report it, and only drop its unread rows.
                if !writes {
                    stopped?;
                    return Err(SqlDriverError::cancelled("Query cancelled"));
                }
            }
        }

        Ok(response)
    }

    pub fn execute_sqlite(
        &self,
        run: &RegisteredRun<'_>,
        path: PathBuf,
        sql: String,
        access: SqliteAccess,
        timeout_ms: u64,
    ) -> Value {
        let started = Instant::now();
        let control = &run.control;
        let result = control
            .check()
            .and_then(|()| self.run_on_session(run, path, sql, access, timeout_ms));
        let duration_ms = started.elapsed().as_millis() as u64;
        match result {
            Ok(mut result) => {
                result["durationMs"] = json!(duration_ms);
                result
            }
            Err(err) => {
                let status = if err.timed_out {
                    "timeout"
                } else if err.cancelled {
                    "cancelled"
                } else if err.step.is_some() {
                    "connection-failed"
                } else {
                    "sql-error"
                };
                failed_sql_run("sqlite", duration_ms, status, &err.message, err.fix)
            }
        }
    }

    fn run_on_session(
        &self,
        run: &RegisteredRun<'_>,
        path: PathBuf,
        sql: String,
        access: SqliteAccess,
        timeout_ms: u64,
    ) -> Result<Value, SqlDriverError> {
        let session = self.begin_run(run, path, access);
        let watchdog = Arc::clone(&run.control);
        thread::spawn(move || watchdog.time_out_after(Duration::from_millis(timeout_ms)));

        let (reply_tx, reply_rx) = mpsc::sync_channel::<WorkerReply>(1);
        let worker_control = Arc::clone(&run.control);
        let worker_session = Arc::clone(&session);
        thread::spawn(move || {
            run_sqlite_worker(&worker_session, &sql, access, &worker_control, &reply_tx);
        });
        let outcome = reply_rx
            .recv()
            .unwrap_or_else(|_| Err(SqlDriverError::sql("SQLite worker stopped unexpectedly.")));
        run.control.settle();

        let (result, unkept) = self.finish_run(run, &session, outcome);
        if let Some(stream) = unkept {
            stream.abort();
        }
        result
    }

    /// Queues the run and closes the results it replaces in one step, so the
    /// run before it on the session either is closed here or sees it waiting.
    fn begin_run(
        &self,
        run: &RegisteredRun<'_>,
        path: PathBuf,
        access: SqliteAccess,
    ) -> Arc<SqliteSession> {
        let session_id = &run.control.session_id;
        let read_only = access != SqliteAccess::ReadWrite;
        let mut state = self.state.lock().expect("sql run state mutex");
        let closed: Vec<OpenStreamRun> = state
            .open_runs
            .extract_if(|id, open| *id == run.id || open.control.session_id == *session_id)
            .map(|(_, open)| open)
            .collect();
        let current = state
            .sessions
            .get(session_id)
            .filter(|s| s.path == path && s.read_only == read_only)
            .cloned();
        let session = current.unwrap_or_else(|| {
            let fresh = SqliteSession::new(path, read_only);
            state
                .sessions
                .insert(session_id.clone(), Arc::clone(&fresh));
            fresh
        });
        let mut slot = session.slot.lock().expect("sqlite session slot");
        slot.queue.push_back(Arc::clone(&run.control));
        drop(slot);
        drop(state);
        closed.into_iter().for_each(OpenStreamRun::abort);
        session
    }

    /// Moves a run with more rows from in flight to open under one lock, so a
    /// cancel cannot miss it. Returns the stream when nothing will page it.
    fn finish_run(
        &self,
        run: &RegisteredRun<'_>,
        session: &Arc<SqliteSession>,
        outcome: WorkerReply,
    ) -> (Result<Value, SqlDriverError>, Option<OpenStreamRun>) {
        let mut state = self.state.lock().expect("sql run state mutex");
        let current = state.take_inflight(&run.id, &run.control);
        let FirstPage {
            result,
            stream,
            in_transaction,
        } = match outcome {
            Ok(page) => page,
            Err(err) => return (Err(err), None),
        };
        let kept = state
            .sessions
            .get(&run.control.session_id)
            .is_some_and(|live| Arc::ptr_eq(live, session));
        let stopped = run.control.check().and_then(|()| {
            (current && kept)
                .then_some(())
                .ok_or_else(|| SqlDriverError::cancelled("Query cancelled"))
        });
        let slot = session.slot.lock().expect("sqlite session slot");
        // The dropped session rolls this run back, unless a later run ended the transaction.
        if in_transaction
            && !kept
            && slot.in_transaction
            && let Err(stopped) = stopped
        {
            return (Err(stopped), stream);
        }
        let Some(stream) = stream else {
            return (Ok(result), None);
        };
        if let Err(stopped) = stopped {
            // Too late to undo a write: report it, and only drop its unread rows.
            let result = if stream.wrote {
                Ok(result)
            } else {
                Err(stopped)
            };
            return (result, Some(stream));
        }
        // A newer run waits for this session: it closes this result, as in Electron.
        // So does a row edit that this result would lock out.
        let edited = state.edits.contains_key(&run.control.session_id);
        if slot.queue.len() > 1 || (edited && stream.frees_a_lock()) {
            return (Ok(result), Some(stream));
        }
        state.open_runs.insert(run.id.clone(), stream);
        (Ok(result), None)
    }

    fn remove_open_run_if_same(&self, run_id: &str, control: &Arc<RunControl>) {
        let mut state = self.state.lock().expect("sql run state mutex");
        if state
            .open_runs
            .get(run_id)
            .is_some_and(|run| Arc::ptr_eq(&run.control, control))
        {
            state.open_runs.remove(run_id);
        }
    }

    pub fn fetch(&self, run_id: &str, limit: usize, max_bytes: usize) -> Value {
        let (control, cmd_tx) = {
            let mut state = self.state.lock().expect("sql run state mutex");
            match state.open_runs.get_mut(run_id) {
                Some(run) if !run.leaving => {
                    run.fetching += 1;
                    (Arc::clone(&run.control), run.cmd_tx.clone())
                }
                _ => return closed_sql_result(),
            }
        };
        let (reply_tx, reply_rx) = mpsc::sync_channel(1);
        let page = cmd_tx
            .send(StreamCommand::Fetch {
                limit,
                max_bytes,
                reply: reply_tx,
            })
            .ok()
            .and_then(|()| receive_page(&reply_rx, &control))
            .unwrap_or_else(closed_sql_result);
        let mut state = self.state.lock().expect("sql run state mutex");
        let left = state
            .open_runs
            .get_mut(run_id)
            .filter(|run| Arc::ptr_eq(&run.control, &control))
            .is_some_and(|run| {
                run.fetching -= 1;
                run.leaving && run.fetching == 0
            });
        drop(state);
        if left || page["done"] == true {
            self.remove_open_run_if_same(run_id, &control);
        }
        page
    }

    pub fn cancel(&self, run_id: &str) -> bool {
        self.stop(|id, _| id == run_id, |_| false)
    }

    pub fn close_connection(&self, connection_id: &str) {
        let forced_read_only = format!("{connection_id}#xro");
        let owned = |session: &str| session == connection_id || session == forced_read_only;
        self.stop(|_, run| owned(&run.session_id), owned);
    }

    /// Closes the connection's open result when its read lock would fail a row edit. A page
    /// being read is delivered first, if it takes no longer than the edit waits for a lock.
    pub fn begin_edit(&self, connection_id: &str) -> EditTurn<'_> {
        let mut state = self.state.lock().expect("sql run state mutex");
        *state.edits.entry(connection_id.to_string()).or_default() += 1;
        // It stays among the open runs until it ends, so a cancel or a new run still reaches it.
        let closing = state
            .open_runs
            .iter()
            .find(|(_, run)| run.control.session_id == connection_id && run.frees_a_lock())
            .map(|(id, run)| {
                if run.cmd_tx.try_send(StreamCommand::Close).is_err() {
                    run.control.cancel();
                }
                (id.clone(), Arc::clone(&run.control))
            });
        let session = state.sessions.get(connection_id).map(Arc::clone);
        drop(state);
        if let (Some((id, control)), Some(session)) = (closing, session) {
            if !session.wait_until_left(&control) {
                control.cancel();
                session.wait_until_left(&control);
            }
            self.remove_open_run_if_same(&id, &control);
        }
        EditTurn {
            manager: self,
            connection_id: connection_id.to_string(),
        }
    }

    /// How long a row edit waits for a lock: briefly when the connection's own
    /// transaction holds one, because only the user can end that.
    pub fn edit_lock_wait(&self, connection_id: &str) -> Duration {
        let state = self.state.lock().expect("sql run state mutex");
        let paged_in_transaction = state
            .open_runs
            .values()
            .any(|run| run.control.session_id == connection_id && run.in_transaction);
        // A handle in use is running something that can still end the transaction.
        let held = paged_in_transaction
            || state.sessions.get(connection_id).is_some_and(|session| {
                let slot = session.slot.lock().expect("sqlite session slot");
                slot.idle.as_ref().is_some_and(|(conn, _)| {
                    conn.transaction_state(Some("main"))
                        .is_ok_and(|state| state != TransactionState::None)
                })
            });
        if held { HELD_LOCK_WAIT } else { EDIT_LOCK_WAIT }
    }

    /// Ends every run and keeps the sessions.
    pub fn stop_runs(&self) {
        self.stop(|_, _| true, |_| false);
    }

    pub fn stop_all(&self) {
        self.stop(|_, _| true, |_| true);
    }

    /// Stops the matching runs and drops the matching sessions; an open transaction rolls back.
    fn stop(
        &self,
        stops: impl Fn(&str, &RunControl) -> bool,
        drops_session: impl Fn(&str) -> bool,
    ) -> bool {
        let mut state = self.state.lock().expect("sql run state mutex");
        let inflight: Vec<_> = state
            .inflight
            .extract_if(|id, run| stops(id, run))
            .collect();
        let open: Vec<_> = state
            .open_runs
            .extract_if(|id, run| stops(id, &run.control))
            .collect();
        let sessions: Vec<_> = state
            .sessions
            .extract_if(|id, _| drops_session(id))
            .collect();
        drop(state);
        let hit = !inflight.is_empty() || !open.is_empty();
        for (_, run) in inflight {
            run.cancel();
        }
        for (_, run) in open {
            run.abort();
        }
        drop(sessions);
        hit
    }
}

fn run_sqlite_worker(
    session: &Arc<SqliteSession>,
    sql: &str,
    access: SqliteAccess,
    control: &Arc<RunControl>,
    reply_tx: &mpsc::SyncSender<WorkerReply>,
) {
    if let Err(err) = serve_sqlite_run(session, sql, access, control, reply_tx) {
        let _ = reply_tx.send(Err(err));
    }
}

/// A page, or `None` when it was stopped and the server takes long to end it.
fn receive_page(pages: &mpsc::Receiver<Value>, control: &RunControl) -> Option<Value> {
    let mut stopped_at = None;
    loop {
        match pages.recv_timeout(SESSION_WAIT_POLL) {
            Ok(page) => return Some(page),
            Err(mpsc::RecvTimeoutError::Disconnected) => return None,
            Err(mpsc::RecvTimeoutError::Timeout) if control.is_stopped() => {
                let since = *stopped_at.get_or_insert_with(Instant::now);
                if since.elapsed() > STOP_ANSWER {
                    return None;
                }
            }
            Err(mpsc::RecvTimeoutError::Timeout) => {}
        }
    }
}

/// Replies with the first page, then serves `sql-db:fetch` pages until the
/// result is exhausted, closed or cancelled.
fn serve_sqlite_run(
    session: &Arc<SqliteSession>,
    sql: &str,
    access: SqliteAccess,
    control: &Arc<RunControl>,
    reply_tx: &mpsc::SyncSender<WorkerReply>,
) -> Result<(), SqlDriverError> {
    let mut lease = session.lease(control, access)?;
    let conn = lease.connection();
    let failed = |err: rusqlite::Error| classify_sqlite_error(&err, control);
    let left_in_transaction = |conn: &Connection| {
        let open = !conn.is_autocommit();
        if access != SqliteAccess::OneWrite {
            let mut slot = session.slot.lock().expect("sqlite session slot");
            slot.in_transaction = open;
        }
        open
    };

    let plan_start = Instant::now();
    let mut stmt = prepare_one(conn, sql).map_err(failed)?;
    // A stop that lands before the first step would be cleared by sqlite3_step.
    control.check()?;
    let plan_ms = plan_start.elapsed().as_secs_f64() * 1000.0;
    let col_count = stmt.column_count();

    if col_count == 0 {
        let exec_start = Instant::now();
        let changed = stmt.execute([]).map_err(failed)?;
        // Other statements leave the previous count in place.
        let affected = if is_sqlite_row_change(sql) {
            changed
        } else {
            0
        };
        let exec_ms = exec_start.elapsed().as_secs_f64() * 1000.0;
        let result = json!({
            "status": "success",
            "engine": "sqlite",
            "columns": [],
            "rows": [],
            "rowCount": 0,
            "tooLarge": false,
            "rowCountIsLowerBound": false,
            "hasMore": false,
            "durationMs": 0,
            "affectedRows": affected as u64,
            "phases": build_phases(Some(plan_ms), exec_ms, None),
        });
        let _ = reply_tx.send(Ok(FirstPage {
            result,
            stream: None,
            in_transaction: left_in_transaction(conn),
        }));
        return Ok(());
    }

    let col_names: Vec<String> = (0..col_count)
        .map(|i| stmt.column_name(i).unwrap_or("?").to_string())
        .collect();
    let columns_meta: Vec<Value> = stmt
        .columns()
        .enumerate()
        .map(|(i, col)| {
            json!({
                "name": col_names[i],
                "type": sqlite_column_type(col.decl_type()),
            })
        })
        .collect();

    let exec_start = Instant::now();
    let writes = !stmt.readonly();
    let mut rows_iter = stmt.query([]).map_err(failed)?;
    // A write commits with its last row, so read them all before reporting any.
    let (written, cut) = if writes {
        let mut next_row = || {
            let row = rows_iter.next()?;
            Ok(row.map(|row| sqlite_row_to_json(row, &col_names)))
        };
        read_written_rows(&mut next_row, col_names.len(), MAX_WRITTEN_BYTES).map_err(failed)?
    } else {
        (Vec::new(), false)
    };
    let kept = written.len();
    let mut written = written.into_iter();
    let mut next_row = || {
        if writes {
            return Ok(written.next());
        }
        let row = rows_iter.next()?;
        Ok(row.map(|row| sqlite_row_to_json(row, &col_names)))
    };
    // Step to the first row so executeMs captures query execution before row fetching.
    let mut pending_row = next_row().map_err(failed)?;
    let exec_ms = exec_start.elapsed().as_secs_f64() * 1000.0;
    let fetch_start = Instant::now();

    let (page_rows, _bytes, done) = read_page(
        &mut next_row,
        &mut pending_row,
        MAX_RESULT_ROWS,
        MAX_RESULT_PREVIEW_BYTES,
    )
    .map_err(failed)?;
    let fetch_ms = fetch_start.elapsed().as_secs_f64() * 1000.0;
    let has_more = !done || cut;
    let row_count = page_rows.len();

    let result = json!({
        "status": if has_more { "too-large" } else { "success" },
        "engine": "sqlite",
        "columns": columns_meta,
        "rows": page_rows,
        "rowCount": row_count,
        "tooLarge": has_more,
        "rowCountIsLowerBound": has_more,
        "hasMore": has_more,
        "durationMs": 0,
        "phases": build_phases(Some(plan_ms), exec_ms, Some(fetch_ms)),
    });

    let in_transaction = left_in_transaction(conn);
    if !has_more {
        let _ = reply_tx.send(Ok(FirstPage {
            result,
            stream: None,
            in_transaction,
        }));
        return Ok(());
    }

    let (cmd_tx, cmd_rx) = mpsc::sync_channel::<StreamCommand>(4);
    let open_run = OpenStreamRun {
        control: Arc::clone(control),
        fetching: 0,
        leaving: false,
        wrote: writes,
        in_transaction,
        cmd_tx,
    };
    let _ = reply_tx.send(Ok(FirstPage {
        result,
        stream: Some(open_run),
        in_transaction,
    }));

    while let Ok(cmd) = cmd_rx.recv() {
        match cmd {
            StreamCommand::Close => break,
            StreamCommand::Fetch {
                limit,
                max_bytes,
                reply,
            } => {
                if control.cancelled.load(Ordering::SeqCst) {
                    let _ = reply.send(closed_sql_result());
                    break;
                }
                match read_page(&mut next_row, &mut pending_row, limit, max_bytes) {
                    // An error, so the rows kept never pass for the whole result.
                    Ok((rows, _, true)) if cut && rows.is_empty() => {
                        let _ = reply.send(json!({
                            "rows": [],
                            "done": true,
                            "bytes": 0,
                            "errorMessage": left_out_message(kept),
                        }));
                        break;
                    }
                    Ok((rows, bytes, page_done)) => {
                        let page_done = page_done && !cut;
                        let _ = reply.send(json!({
                            "rows": rows,
                            "done": page_done,
                            "bytes": bytes,
                        }));
                        if page_done {
                            break;
                        }
                    }
                    // Closed while it read this page.
                    Err(_) if control.cancelled.load(Ordering::SeqCst) => {
                        let _ = reply.send(closed_sql_result());
                        break;
                    }
                    Err(err) => {
                        let _ = reply.send(json!({
                            "rows": [],
                            "done": true,
                            "bytes": 0,
                            "errorMessage": err.to_string(),
                        }));
                        break;
                    }
                }
            }
        }
    }
    Ok(())
}

fn sqlite_row_to_json(row: &rusqlite::Row<'_>, col_names: &[String]) -> Value {
    let mut map = Map::with_capacity(col_names.len());
    for (i, name) in col_names.iter().enumerate() {
        let cell = row
            .get_ref(i)
            .map(sqlite_cell_to_json)
            .unwrap_or(Value::Null);
        map.insert(name.clone(), cell);
    }
    Value::Object(map)
}

fn left_out_message(kept: usize) -> String {
    format!("The statement ran in full, but only its first {kept} rows were kept.")
}

/// Steps a write to its end and keeps its rows while they take up to about
/// `max_bytes` of memory; true when some were left out.
fn read_written_rows<E>(
    next_row: &mut dyn FnMut() -> Result<Option<Value>, E>,
    columns: usize,
    max_bytes: usize,
) -> Result<(Vec<Value>, bool), E> {
    let mut kept = Vec::new();
    let mut bytes = 0usize;
    let mut cut = false;
    while let Some(row) = next_row()? {
        if cut {
            continue;
        }
        let text = serde_json::to_string(&row).map_or(0, |s| s.len());
        bytes = bytes.saturating_add(text + columns * CELL_OVERHEAD_BYTES);
        cut = !kept.is_empty() && bytes > max_bytes;
        if !cut {
            kept.push(row);
        }
    }
    Ok((kept, cut))
}

fn read_page<E>(
    next_row: &mut dyn FnMut() -> Result<Option<Value>, E>,
    pending_row: &mut Option<Value>,
    max_rows: usize,
    max_bytes: usize,
) -> Result<(Vec<Value>, usize, bool), E> {
    let mut rows = Vec::new();
    let mut bytes = 0usize;
    let mut exhausted = false;

    while rows.len() < max_rows {
        let next_val = if let Some(val) = pending_row.take() {
            val
        } else {
            match next_row()? {
                Some(row) => row,
                None => {
                    exhausted = true;
                    break;
                }
            }
        };
        let row_bytes = serde_json::to_string(&next_val).map_or(0, |s| s.len());
        if !rows.is_empty() && bytes.saturating_add(row_bytes) > max_bytes {
            *pending_row = Some(next_val);
            break;
        }
        bytes = bytes.saturating_add(row_bytes);
        rows.push(next_val);
    }

    // Peek one row ahead when we stopped at max_rows so `done` is accurate on exact multiples.
    if !exhausted && pending_row.is_none() {
        *pending_row = next_row()?;
        exhausted = pending_row.is_none();
    }

    let done = exhausted && pending_row.is_none();
    Ok((rows, bytes, done))
}

fn classify_sqlite_error(err: &rusqlite::Error, control: &RunControl) -> SqlDriverError {
    if let Err(stopped) = control.check() {
        return stopped;
    }
    if is_interrupted(err) {
        return SqlDriverError::cancelled("Query execution was interrupted");
    }
    SqlDriverError::sql(err.to_string())
}

fn build_phases(plan_ms: Option<f64>, execute_ms: f64, fetch_ms: Option<f64>) -> Value {
    let mut obj = Map::new();
    if let Some(p) = plan_ms {
        obj.insert("planMs".to_string(), json!((p * 10.0).round() / 10.0));
    }
    obj.insert(
        "executeMs".to_string(),
        json!((execute_ms.max(0.0) * 10.0).round() / 10.0),
    );
    if let Some(f) = fetch_ms {
        obj.insert("fetchMs".to_string(), json!((f * 10.0).round() / 10.0));
    }
    Value::Object(obj)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ipc::generate_uuid_v4;

    impl SqlRunManager {
        fn run_now(
            &self,
            run_id: &str,
            session_id: &str,
            path: PathBuf,
            sql: String,
            access: SqliteAccess,
            timeout_ms: u64,
        ) -> Value {
            let run = self.register(run_id, session_id);
            self.execute_sqlite(&run, path, sql, access, timeout_ms)
        }
    }

    fn temp_sqlite(name: &str, init_sql: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("lingua-sqlite-{name}-{}", generate_uuid_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("test.sqlite");
        let conn = Connection::open(&path).unwrap();
        conn.execute_batch(init_sql).unwrap();
        path
    }

    #[test]
    fn only_a_procedure_or_a_batch_that_goes_on_after_a_write_is_saved_in_parts() {
        for (engine, in_parts, whole) in [
            (
                "postgres",
                vec!["CALL p()", "-- x\nDO $$ BEGIN COMMIT; END $$"],
                vec![
                    "INSERT INTO t VALUES ('call p()')",
                    "UPDATE t SET a = 1",
                    "",
                ],
            ),
            (
                "mysql",
                vec!["/* x */ call p()", "BEGIN NOT ATOMIC SET @a = 1; END"],
                vec!["INSERT INTO t VALUES (1)", "DELETE FROM t"],
            ),
            (
                "sqlserver",
                vec![
                    "EXEC p",
                    "dbo.p 1",
                    "[dbo].[p]",
                    "INSERT INTO t VALUES (1); WAITFOR DELAY '0:01'",
                    "INSERT INTO t VALUES (1) WAITFOR DELAY '0:01'",
                    "INSERT INTO t VALUES (1)\nSELECT * FROM t",
                    "UPDATE t SET a = 1 DELETE FROM t",
                    "SELECT a INTO b FROM t SELECT 1",
                    "WITH c AS (SELECT 1 a) DELETE FROM c; SELECT 1",
                    "WHILE 1 = 1 INSERT INTO t VALUES (1)",
                    "COMMIT; WAITFOR DELAY '0:01'",
                    "DECLARE @a int = 1; EXEC p @a",
                ],
                vec![
                    "WAITFOR DELAY '0:01'; INSERT INTO t VALUES (1)",
                    "SET NOCOUNT ON; UPDATE t SET a = 1",
                    "INSERT INTO t (a) OUTPUT inserted.a SELECT a FROM u UNION ALL SELECT 1;",
                    "WITH c AS (SELECT 1 a) INSERT INTO t SELECT a FROM c",
                    "WITH c AS (SELECT 1 a) UPDATE c SET a = 1",
                    "INSERT INTO t WITH (TABLOCK) SELECT a FROM u",
                    "MERGE t USING u ON t.a = u.a WHEN MATCHED THEN UPDATE SET a = 1 WHEN NOT MATCHED THEN INSERT (a) VALUES (1) WHEN NOT MATCHED BY SOURCE THEN DELETE;",
                    "DELETE FROM t WHERE a IN (SELECT a FROM u) OPTION (RECOMPILE)",
                    "UPDATE t SET [exec] = 'exec p' -- ; delete",
                    "CREATE PROCEDURE p AS INSERT INTO t VALUES (1); DELETE FROM t",
                    "CREATE OR ALTER VIEW v AS SELECT 1 a",
                    "CREATE TABLE t (a int REFERENCES u ON DELETE CASCADE ON UPDATE SET NULL)",
                    "ALTER TABLE t ADD CONSTRAINT c FOREIGN KEY (a) REFERENCES u ON DELETE CASCADE",
                    "ALTER TABLE t DROP COLUMN IF EXISTS a",
                    "DROP TABLE IF EXISTS t",
                    "SELECT 1; SELECT 2",
                    "IF EXISTS (SELECT 1) BEGIN UPDATE t SET a = 1 END",
                ],
            ),
        ] {
            for sql in in_parts {
                assert!(can_be_saved_in_parts(engine, sql), "{engine}: {sql}");
            }
            for sql in whole {
                assert!(!can_be_saved_in_parts(engine, sql), "{engine}: {sql}");
            }
        }
    }

    #[test]
    fn sqlite_executes_streams_pages_and_preserves_bigints_and_blobs() {
        let path = temp_sqlite(
            "stream",
            "CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT NOT NULL, data BLOB);
             INSERT INTO items (id, name, data) VALUES
               (9007199254740993, 'big', X'8950'),
               (2, 'two', NULL),
               (3, 'three', NULL),
               (4, 'four', NULL),
               (5, 'five', NULL);",
        );
        let mgr = SqlRunManager::default();
        let driver = SqliteDriver::new(path.clone(), true);
        assert!(driver.version().unwrap().starts_with("SQLite "));

        let first = mgr.run_now(
            "r1",
            "c1",
            path.clone(),
            "SELECT id, name, data FROM items ORDER BY id DESC".to_string(),
            SqliteAccess::ReadOnly,
            5_000,
        );
        assert_eq!(first["status"], "success", "{first}");
        assert_eq!(first["rowCount"], 5);
        assert_eq!(first["hasMore"], false);
        assert_eq!(first["rows"][0]["id"], "9007199254740993");
        assert_eq!(first["rows"][0]["data"], "iVA=");

        // Force multi-page streaming by exceeding MAX_RESULT_PREVIEW_BYTES (256 KiB).
        let big_payload = "x".repeat(40_000);
        let conn = Connection::open(&path).unwrap();
        for i in 10..25 {
            conn.execute(
                "INSERT INTO items (id, name) VALUES (?1, ?2)",
                (i, &big_payload),
            )
            .unwrap();
        }
        drop(conn);

        let paged = mgr.run_now(
            "r2",
            "c1",
            path.clone(),
            "SELECT id, name FROM items ORDER BY id".to_string(),
            SqliteAccess::ReadOnly,
            5_000,
        );
        assert_eq!(paged["status"], "too-large");
        assert_eq!(paged["hasMore"], true);
        let mut total = paged["rows"].as_array().unwrap().len();
        loop {
            let next = mgr.fetch("r2", 3, MAX_PAGE_BYTES);
            assert!(next.get("closed").is_none(), "{next}");
            total += next["rows"].as_array().unwrap().len();
            if next["done"] == true {
                break;
            }
        }
        assert_eq!(total, 20);
        // Fetching after exhaustion returns closedSqlResult.
        assert_eq!(mgr.fetch("r2", 10, MAX_PAGE_BYTES)["closed"], true);

        // Read-only handle refuses DML at the SQLite layer; read-write succeeds with affectedRows.
        let ro_write = mgr.run_now(
            "r3",
            "c1",
            path.clone(),
            "DELETE FROM items WHERE id = 2".to_string(),
            SqliteAccess::ReadOnly,
            5_000,
        );
        assert_eq!(ro_write["status"], "sql-error", "{ro_write}");
        let rw_write = mgr.run_now(
            "r4",
            "c1",
            path.clone(),
            "DELETE FROM items WHERE id = 2".to_string(),
            SqliteAccess::ReadWrite,
            5_000,
        );
        assert_eq!(rw_write["status"], "success", "{rw_write}");
        assert_eq!(rw_write["affectedRows"], 1);

        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }

    #[test]
    fn sqlite_blocks_attach_and_interrupts_timeout_and_cancel() {
        let path = temp_sqlite("sec", "CREATE TABLE t (id INTEGER PRIMARY KEY);");
        let mgr = Arc::new(SqlRunManager::default());

        // ATTACH DATABASE must be denied by the SQLite authorizer.
        let attach = mgr.run_now(
            "att",
            "c1",
            path.clone(),
            "ATTACH DATABASE ':memory:' AS other".to_string(),
            SqliteAccess::ReadWrite,
            5_000,
        );
        assert_eq!(attach["status"], "sql-error", "{attach}");
        assert!(
            attach["errorMessage"]
                .as_str()
                .unwrap_or("")
                .to_ascii_lowercase()
                .contains("not authorized"),
            "{attach}"
        );

        // Runaway recursive CTE hits timeout cleanly.
        let slow_sql = "WITH RECURSIVE cnt(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM cnt) SELECT COUNT(*) FROM cnt";
        let timed = mgr.run_now(
            "to",
            "c1",
            path.clone(),
            slow_sql.to_string(),
            SqliteAccess::ReadOnly,
            120,
        );
        assert_eq!(timed["status"], "timeout", "{timed}");

        // Explicit cancel interrupts an in-flight query.
        let mgr_bg = Arc::clone(&mgr);
        let path_bg = path.clone();
        let handle = thread::spawn(move || {
            mgr_bg.run_now(
                "cn",
                "c1",
                path_bg,
                slow_sql.to_string(),
                SqliteAccess::ReadOnly,
                10_000,
            )
        });
        thread::sleep(Duration::from_millis(80));
        assert!(mgr.cancel("cn"));
        let res = handle.join().unwrap();
        assert_eq!(res["status"], "cancelled", "{res}");

        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }

    #[test]
    fn sqlite_keeps_one_session_per_connection_across_runs() {
        let path = temp_sqlite("session", "CREATE TABLE t (id INTEGER PRIMARY KEY);");
        let mgr = SqlRunManager::default();
        let run_for = |connection: &str, sql: &str, timeout_ms: u64| {
            let run_id = generate_uuid_v4();
            mgr.run_now(
                &run_id,
                connection,
                path.clone(),
                sql.to_string(),
                SqliteAccess::ReadWrite,
                timeout_ms,
            )
        };
        let run = |connection: &str, sql: &str| run_for(connection, sql, 10_000);
        let rows_on_disk = || {
            let conn = Connection::open(&path).unwrap();
            conn.query_row("SELECT COUNT(*) FROM t", [], |r| r.get::<_, i64>(0))
                .unwrap()
        };

        // A transaction opened in one run holds the next run's write until ROLLBACK undoes it.
        for sql in ["BEGIN", "INSERT INTO t VALUES (1)"] {
            assert_eq!(run("c1", sql)["status"], "success", "{sql}");
        }
        assert_eq!(rows_on_disk(), 0);
        assert_eq!(run("c1", "ROLLBACK")["status"], "success");
        assert_eq!(run("c1", "SELECT * FROM t")["rowCount"], 0);

        // A statement that times out leaves the session usable, temporary tables included.
        assert_eq!(run("c1", "CREATE TEMP TABLE kept (x)")["status"], "success");
        let slow = "WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM n) SELECT COUNT(*) FROM n";
        assert_eq!(run_for("c1", slow, 200)["status"], "timeout");
        assert_eq!(run("c1", "SELECT * FROM kept")["status"], "success");

        // Sessions are separate, and closing one drops its open transaction.
        assert_eq!(run("c2", "SELECT * FROM kept")["status"], "sql-error");
        for sql in ["BEGIN", "INSERT INTO t VALUES (2)"] {
            assert_eq!(run("c1", sql)["status"], "success", "{sql}");
        }
        mgr.close_connection("c1");
        assert_eq!(run("c1", "SELECT * FROM t")["rowCount"], 0);
        assert_eq!(rows_on_disk(), 0);

        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }

    #[test]
    fn a_queued_run_closes_the_result_before_it_on_the_session() {
        let path = temp_sqlite("queue", "CREATE TABLE t (id INTEGER PRIMARY KEY);");
        let mgr = Arc::new(SqlRunManager::default());
        // Slow to its first page and longer than one, so the next run queues behind an open result.
        let paged =
            "WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM n WHERE x < 400000)
                     SELECT x FROM (SELECT x FROM n ORDER BY -x)";
        let (mgr_bg, path_bg) = (Arc::clone(&mgr), path.clone());
        let first = thread::spawn(move || {
            mgr_bg.run_now(
                "a",
                "c1",
                path_bg,
                paged.to_string(),
                SqliteAccess::ReadOnly,
                60_000,
            )
        });
        // The session appears once the first run is queued on it; in flight alone is too early.
        while !mgr.state.lock().unwrap().sessions.contains_key("c1") {
            thread::yield_now();
        }
        let second = mgr.run_now(
            "b",
            "c1",
            path.clone(),
            "SELECT 1 AS one".to_string(),
            SqliteAccess::ReadOnly,
            60_000,
        );
        assert_eq!(second["status"], "success", "{second}");
        assert_eq!(first.join().unwrap()["hasMore"], true);
        assert_eq!(mgr.fetch("a", 1, MAX_PAGE_BYTES)["closed"], true);

        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }

    #[test]
    fn a_confirmed_write_on_a_read_only_connection_uses_its_own_handle() {
        let path = temp_sqlite("once", "CREATE TABLE t (id INTEGER PRIMARY KEY);");
        let mgr = SqlRunManager::default();
        let run = |sql: &str, access: SqliteAccess| {
            mgr.run_now("r", "c1", path.clone(), sql.to_string(), access, 5_000)
        };
        let insert = "INSERT INTO t VALUES (1)";
        run("CREATE TEMP TABLE kept (x)", SqliteAccess::ReadOnly);
        assert_eq!(run("BEGIN", SqliteAccess::OneWrite)["status"], "success");
        assert_eq!(run(insert, SqliteAccess::OneWrite)["affectedRows"], 1);
        assert_eq!(
            run("SELECT * FROM t", SqliteAccess::ReadOnly)["rowCount"],
            1
        );
        assert_eq!(
            run("SELECT * FROM kept", SqliteAccess::ReadOnly)["status"],
            "success"
        );
        assert_eq!(
            run("DELETE FROM t", SqliteAccess::ReadOnly)["status"],
            "sql-error"
        );

        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }

    fn count_rows(path: &Path, table: &str) -> i64 {
        let conn = Connection::open(path).unwrap();
        conn.query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |r| r.get(0))
            .unwrap()
    }

    #[test]
    fn a_write_with_more_rows_than_a_page_is_committed_before_it_answers() {
        let insert =
            "WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM n WHERE x < 30000)
                      INSERT INTO t SELECT x FROM n RETURNING id";
        for access in [SqliteAccess::ReadWrite, SqliteAccess::OneWrite] {
            let path = temp_sqlite("returning", "CREATE TABLE t (id INTEGER PRIMARY KEY);");
            let mgr = SqlRunManager::default();
            let page = mgr.run_now("r", "c1", path.clone(), insert.into(), access, 30_000);
            assert_eq!(page["hasMore"], true, "{page}");
            assert_eq!(count_rows(&path, "t"), 30_000, "{access:?}");
            assert!(mgr.state.lock().unwrap().open_runs["r"].wrote);
            let rest = mgr.fetch("r", MAX_PAGE_ROWS, MAX_PAGE_BYTES);
            assert_eq!(rest["rows"].as_array().unwrap().len(), MAX_PAGE_ROWS);
            assert_eq!(rest["rows"][0]["id"], "10001");
            let _ = std::fs::remove_dir_all(path.parent().unwrap());
        }
    }

    #[test]
    fn rows_a_write_returns_past_the_memory_cap_are_reported_as_left_out() {
        let path = temp_sqlite("cut", "CREATE TABLE t (id INTEGER PRIMARY KEY);");
        let mgr = SqlRunManager::default();
        let empty: String = (0..400).map(|i| format!(", NULL AS c{i}")).collect();
        let sql = format!(
            "WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM n WHERE x < 2000)
             INSERT INTO t SELECT x FROM n RETURNING id{empty}"
        );
        let first = mgr.run_now(
            "r",
            "c1",
            path.clone(),
            sql,
            SqliteAccess::ReadWrite,
            60_000,
        );
        assert_eq!(first["hasMore"], true);
        let mut shown = first["rows"].as_array().unwrap().len();
        let mut last = Value::Null;
        for _ in 0..5 {
            last = mgr.fetch("r", MAX_PAGE_ROWS, MAX_PAGE_BYTES);
            shown += last["rows"].as_array().unwrap().len();
            if last["done"] == true {
                break;
            }
        }
        assert!((1_000..1_500).contains(&shown), "{shown}");
        let message = last["errorMessage"].as_str().unwrap_or_default();
        assert!(message.contains(&format!("first {shown} rows")), "{last}");
        assert_eq!(count_rows(&path, "t"), 2_000);
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }

    #[test]
    fn a_stop_after_the_first_page_keeps_a_write_and_fails_a_read() {
        let finish = |wrote: bool, stop: &dyn Fn(&SqlRunManager, &RunControl)| {
            let mgr = SqlRunManager::default();
            let run = mgr.register("r", "c1");
            let session = mgr.begin_run(&run, PathBuf::from("unused"), SqliteAccess::ReadWrite);
            stop(&mgr, &run.control);
            let page = FirstPage {
                result: json!({ "hasMore": true }),
                stream: Some(OpenStreamRun {
                    control: Arc::clone(&run.control),
                    wrote,
                    in_transaction: false,
                    fetching: 0,
                    leaving: false,
                    cmd_tx: mpsc::sync_channel(1).0,
                }),
                in_transaction: false,
            };
            let (result, unkept) = mgr.finish_run(&run, &session, Ok(page));
            assert!(unkept.is_some() && mgr.state.lock().unwrap().open_runs.is_empty());
            result.map_err(|err| (err.cancelled, err.timed_out))
        };
        let cancel = |mgr: &SqlRunManager, _: &RunControl| assert!(mgr.cancel("r"));
        let time_out = |_: &SqlRunManager, run: &RunControl| run.time_out_after(Duration::ZERO);
        assert!(finish(true, &cancel).is_ok());
        assert!(finish(true, &time_out).is_ok());
        assert_eq!(finish(false, &cancel).unwrap_err(), (true, false));
        assert!(finish(false, &time_out).unwrap_err().1);
    }

    #[test]
    fn a_write_rolled_back_with_its_session_reports_the_stop() {
        let path = temp_sqlite("dropped", "CREATE TABLE t (id INTEGER PRIMARY KEY);");
        let status_after_drop = |setup: &[&str], sql: &str| {
            let mgr = SqlRunManager::default();
            for sql in setup {
                let access = SqliteAccess::ReadWrite;
                mgr.run_now("setup", "c1", path.clone(), (*sql).into(), access, 30_000);
            }
            let run = mgr.register("r", "c1");
            let session = mgr.begin_run(&run, path.clone(), SqliteAccess::ReadWrite);
            let (reply_tx, reply_rx) = mpsc::sync_channel(1);
            let (worker_session, control) = (Arc::clone(&session), Arc::clone(&run.control));
            let sql = sql.to_string();
            let worker = thread::spawn(move || {
                run_sqlite_worker(
                    &worker_session,
                    &sql,
                    SqliteAccess::ReadWrite,
                    &control,
                    &reply_tx,
                );
            });
            let page = reply_rx.recv().unwrap();
            mgr.close_connection("c1");
            let (result, unkept) = mgr.finish_run(&run, &session, page);
            unkept.into_iter().for_each(OpenStreamRun::abort);
            worker.join().unwrap();
            drop(session);
            result.map_err(|err| err.cancelled)
        };
        let paged = PAGED_WRITE;
        for sql in [
            paged,
            "INSERT INTO t VALUES (1) RETURNING id",
            "INSERT INTO t VALUES (1)",
        ] {
            assert_eq!(status_after_drop(&["BEGIN"], sql), Err(true), "{sql}");
            assert_eq!(count_rows(&path, "t"), 0, "{sql}");
        }
        assert_eq!(status_after_drop(&[], paged).unwrap()["hasMore"], true);
        assert_eq!(count_rows(&path, "t"), 30_000);
        let commit = status_after_drop(&["BEGIN", "DELETE FROM t"], "COMMIT");
        assert_eq!(commit.unwrap()["status"], "success");
        assert_eq!(count_rows(&path, "t"), 0);
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }

    #[test]
    fn affected_rows_is_zero_for_statements_that_change_no_rows() {
        let path = temp_sqlite(
            "affected",
            "CREATE TABLE t (id INTEGER PRIMARY KEY);
             CREATE TABLE log (id INTEGER);
             CREATE TRIGGER copy AFTER INSERT ON t BEGIN
               INSERT INTO log VALUES (NEW.id), (NEW.id);
             END;",
        );
        let mgr = SqlRunManager::default();
        for (sql, affected) in [
            ("INSERT INTO t VALUES (1), (2), (3)", json!(3)),
            ("CREATE TABLE other (id INTEGER)", json!(0)),
            ("CREATE VIRTUAL TABLE docs USING fts5(body)", json!(0)),
            ("INSERT INTO docs VALUES ('a'), ('b')", json!(2)),
            (
                "/* none */ CREATE VIRTUAL TABLE box USING rtree(id, a, b)",
                json!(0),
            ),
            (
                "-- all\nWITH n(x) AS (SELECT 20) REPLACE INTO other SELECT x FROM n",
                json!(1),
            ),
            ("UPDATE t SET id = id + 10 WHERE id > 1", json!(2)),
            ("BEGIN", json!(0)),
            ("DELETE FROM t WHERE id = 1", json!(1)),
            ("COMMIT", json!(0)),
            ("INSERT INTO t VALUES (4), (5) RETURNING id", Value::Null),
            ("CREATE INDEX by_id ON other (id)", json!(0)),
            ("DELETE FROM t WHERE id = 99", json!(0)),
            ("DELETE FROM t", json!(4)),
        ] {
            let access = SqliteAccess::ReadWrite;
            let out = mgr.run_now("r", "c1", path.clone(), sql.into(), access, 5_000);
            assert_eq!(out["status"], "success", "{sql}: {out}");
            assert_eq!(out["affectedRows"], affected, "{sql}");
        }
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }

    const PAGED_WRITE: &str =
        "WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM n WHERE x < 30000)
         INSERT INTO t SELECT x FROM n RETURNING id";

    #[test]
    fn a_row_edit_closes_only_the_result_whose_lock_it_needs() {
        let path = temp_sqlite("edits", "CREATE TABLE t (id INTEGER PRIMARY KEY);");
        let mgr = SqlRunManager::default();
        let run = |id: &str, sql: &str| {
            let access = SqliteAccess::ReadWrite;
            mgr.run_now(id, id, path.clone(), sql.into(), access, 30_000)
        };
        let is_open = |id: &str| mgr.fetch(id, 1, MAX_PAGE_BYTES)["done"] == false;
        assert_eq!(run("write", PAGED_WRITE)["hasMore"], true);
        let read = "SELECT * FROM t";
        run("transaction", "BEGIN");
        for id in ["read", "read#xro", "transaction", "other"] {
            assert_eq!(run(id, read)["hasMore"], true, "{id}");
        }
        let executing = mgr.register("executing", "read");

        drop(mgr.begin_edit("read"));
        assert_eq!(mgr.fetch("read", 1, MAX_PAGE_BYTES), closed_sql_result());
        assert!(is_open("read#xro") && is_open("other"));
        assert!(!executing.control.is_stopped());

        // A write has no lock left, and a transaction keeps its own.
        drop(mgr.begin_edit("write"));
        assert!(is_open("write"));
        drop(mgr.begin_edit("transaction"));
        assert!(is_open("transaction"));
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }

    #[test]
    fn a_row_edit_waits_briefly_only_for_a_lock_of_its_own_transaction() {
        let path = temp_sqlite("lock-wait", "CREATE TABLE t (id INTEGER PRIMARY KEY);");
        let mgr = SqlRunManager::default();
        let access = SqliteAccess::ReadWrite;
        let wait_after = |sql: &str| {
            let out = mgr.run_now("r", "c1", path.clone(), sql.into(), access, 30_000);
            assert!(out.get("errorMessage").is_none(), "{sql}: {out}");
            let state = mgr.state.lock().unwrap();
            let session = Arc::clone(&state.sessions["c1"]);
            let paged = state.open_runs.contains_key("r");
            drop(state);
            if !paged {
                // The worker answers before it hands the handle back.
                let slot = session.slot.lock().unwrap();
                let (_slot, waited) = session
                    .freed
                    .wait_timeout_while(slot, Duration::from_secs(30), |slot| {
                        !slot.queue.is_empty() || slot.idle.is_none()
                    })
                    .unwrap();
                assert!(!waited.timed_out(), "{sql}");
            }
            mgr.edit_lock_wait("c1")
        };
        assert_eq!(mgr.edit_lock_wait("c1"), EDIT_LOCK_WAIT);
        for (sql, wait) in [
            (PAGED_WRITE, EDIT_LOCK_WAIT),
            ("SELECT * FROM t", EDIT_LOCK_WAIT),
            ("BEGIN", EDIT_LOCK_WAIT),
            ("SELECT * FROM t", HELD_LOCK_WAIT),
            ("SELECT 1", HELD_LOCK_WAIT),
            ("COMMIT", EDIT_LOCK_WAIT),
            ("BEGIN EXCLUSIVE", HELD_LOCK_WAIT),
        ] {
            assert_eq!(wait_after(sql), wait, "{sql}");
        }

        // The run holding the handle may be the COMMIT.
        let run = mgr.register("commit", "c1");
        let session = mgr.begin_run(&run, path.clone(), access);
        let lease = session.lease(&run.control, access).unwrap();
        assert_eq!(mgr.edit_lock_wait("c1"), EDIT_LOCK_WAIT);
        drop(lease);

        // The catalog read that comes before the edit waits no longer than the edit.
        let mut driver = SqliteDriver::new(path.clone(), false);
        for (lock_wait, ms) in [(HELD_LOCK_WAIT, 1_000), (EDIT_LOCK_WAIT, 5_000)] {
            driver.lock_wait = lock_wait;
            let conn = driver
                .open_until(true, Instant::now() + EDIT_LOCK_WAIT)
                .unwrap();
            let waits: i64 = conn
                .query_row("PRAGMA busy_timeout", [], |r| r.get(0))
                .unwrap();
            assert_eq!(waits, ms);
        }
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }

    #[test]
    fn a_result_that_opens_during_a_row_edit_gives_up_its_lock() {
        let path = temp_sqlite("opening", "CREATE TABLE t (id INTEGER PRIMARY KEY);");
        let fill = Connection::open(&path).unwrap();
        fill.execute_batch(PAGED_WRITE).unwrap();
        let mgr = SqlRunManager::default();
        let run = |sql: &str| {
            let access = SqliteAccess::ReadWrite;
            mgr.run_now("r", "c1", path.clone(), sql.into(), access, 30_000)
        };
        // The connection has no session yet when the edit starts.
        let is_open = || mgr.state.lock().unwrap().open_runs.contains_key("r");
        let turn = mgr.begin_edit("c1");
        assert_eq!(run("SELECT * FROM t")["hasMore"], true);
        assert!(!is_open());
        drop(turn);
        assert_eq!(run("SELECT * FROM t")["hasMore"], true);
        assert!(is_open());
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }

    #[test]
    fn a_page_in_flight_reaches_the_reader_or_says_it_was_closed() {
        let path = temp_sqlite("in-flight", "CREATE TABLE t (id INTEGER PRIMARY KEY);");
        let mgr = SqlRunManager::default();
        // Sends straight to the worker, so the page is asked for before what comes next.
        let ask = |sql: &str, pages: usize| {
            let access = SqliteAccess::ReadOnly;
            let first = mgr.run_now("r", "c1", path.clone(), sql.into(), access, 30_000);
            assert_eq!(first["hasMore"], true, "{first}");
            let cmd_tx = mgr.state.lock().unwrap().open_runs["r"].cmd_tx.clone();
            let (reply, page) = mpsc::sync_channel(pages);
            for _ in 0..pages {
                let (limit, max_bytes, reply) = (MAX_PAGE_ROWS, MAX_PAGE_BYTES, reply.clone());
                cmd_tx
                    .send(StreamCommand::Fetch {
                        limit,
                        max_bytes,
                        reply,
                    })
                    .unwrap();
            }
            page
        };
        let numbers = "WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM n)
                       SELECT x FROM n";
        let page = ask(numbers, 1);
        drop(mgr.begin_edit("c1"));
        let page = page.recv().unwrap();
        assert_eq!(page["rows"].as_array().unwrap().len(), MAX_PAGE_ROWS);

        // One more than the channel holds, so the worker is on the first, which never ends.
        let page = ask(&format!("{numbers} WHERE x <= 10001"), 5);
        assert!(mgr.cancel("r"));
        assert_eq!(page.recv().unwrap(), closed_sql_result());
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }

    #[test]
    fn an_http_write_that_finished_is_reported_when_nothing_can_page_it() {
        let mgr = Arc::new(SqlRunManager::default());
        let run_http = |writes: bool| {
            let run = mgr.register("r", "c1");
            let gone = Arc::clone(&mgr);
            let work = move |_: &RunControl| {
                gone.state.lock().unwrap().inflight.remove("r");
                Ok(crate::sql_http::HttpQueryResult {
                    columns: vec![json!({ "name": "n", "type": "INTEGER" })],
                    rows: Box::new((0..=MAX_RESULT_ROWS).map(|n| Ok(json!({ "n": n })))),
                    streamed: false,
                    affected_rows: None,
                    execute_ms: 0.0,
                })
            };
            mgr.execute_http_run(&run, "libsql", writes, 5_000, work)
        };
        assert_eq!(run_http(true).unwrap()["status"], "too-large");
        assert!(run_http(false).unwrap_err().cancelled);
        assert!(mgr.state.lock().unwrap().open_runs.is_empty());
    }

    /// Runs a statement of a socket engine that is stopped once it was sent.
    fn stopped_socket_run(
        writes: bool,
        columns: Vec<Value>,
        failure: Option<SqlDriverError>,
    ) -> Result<Value, SqlDriverError> {
        let mgr = SqlRunManager::default();
        let run = mgr.register("r", "c1");
        let work = move |control: &RunControl| {
            control.begin_statement()?;
            control.cancel();
            thread::sleep(SESSION_WAIT_POLL * 4);
            match failure {
                Some(err) => Err(err),
                None => Ok(crate::sql_http::HttpQueryResult {
                    columns,
                    rows: Box::new(std::iter::empty()),
                    streamed: false,
                    affected_rows: Some(3),
                    execute_ms: 0.0,
                }),
            }
        };
        mgr.execute_http_run(&run, "postgres", writes, 5_000, work)
    }

    #[test]
    fn a_stopped_statement_reports_what_really_happened_to_it() {
        // Finished before the stop reached it.
        let written = stopped_socket_run(true, Vec::new(), None).unwrap();
        assert_eq!(written["affectedRows"], 3);
        assert!(stopped_socket_run(false, Vec::new(), None).is_ok());
        let columns = vec![json!({ "name": "n", "type": "INTEGER" })];
        assert!(
            stopped_socket_run(false, columns, None)
                .unwrap_err()
                .cancelled
        );

        let by_server = || Some(SqlDriverError::sql("canceling statement"));
        for writes in [true, false] {
            let err = stopped_socket_run(writes, Vec::new(), by_server()).unwrap_err();
            assert!(err.cancelled);
        }
        let lost = || Some(SqlDriverError::connect("tcp", "unreachable", "reset"));
        let err = stopped_socket_run(true, Vec::new(), lost()).unwrap_err();
        assert!(!err.cancelled && err.message.contains("may or may not be saved"));
        assert!(
            stopped_socket_run(false, Vec::new(), lost())
                .unwrap_err()
                .cancelled
        );
    }

    #[test]
    fn a_server_that_ends_a_statement_by_itself_is_not_a_stop() {
        let control = RunControl::new("c1");
        control.writes.store(true, Ordering::SeqCst);
        control.begin_statement().unwrap();
        let err = control.failure(SqlDriverError::cancelled("statement timeout"));
        assert!(!err.cancelled && !err.timed_out);
        assert_eq!(err.message, "statement timeout");
        let lost = SqlDriverError::connect("tcp", "unreachable", "reset");
        let err = control.failure(lost);
        assert!(err.message.contains("may or may not be saved"));
        assert!(err.message.ends_with("(reset)"));
    }

    #[test]
    fn a_socket_write_is_read_to_its_end_before_its_first_page() {
        let mgr = SqlRunManager::default();
        let run = mgr.register("r", "c1");
        let (done_tx, done) = mpsc::channel();
        let work = move |control: &RunControl| {
            control.begin_statement()?;
            let rows = (0..=MAX_RESULT_ROWS).map(|n| Ok(json!({ "n": n })));
            let end = std::iter::from_fn(move || {
                done_tx.send(()).unwrap();
                None
            });
            Ok(crate::sql_http::HttpQueryResult {
                columns: vec![json!({ "name": "n", "type": "INTEGER" })],
                rows: Box::new(rows.chain(end)),
                streamed: true,
                affected_rows: None,
                execute_ms: 0.0,
            })
        };
        let answer = mgr
            .execute_http_run(&run, "postgres", true, 5_000, work)
            .unwrap();
        assert_eq!(answer["status"], "too-large");
        assert!(done.try_recv().is_ok());
    }

    #[test]
    fn an_http_worker_that_panics_fails_its_run_at_once() {
        let mgr = SqlRunManager::default();
        let run = mgr.register("r", "c1");
        let work = |_: &RunControl| panic!("worker panic on purpose");
        let failed = mgr.execute_http_run(&run, "neon", false, 5_000, work);
        assert!(!failed.unwrap_err().timed_out);
    }

    #[test]
    fn a_stop_still_reaches_the_server_after_its_run_has_answered() {
        let mgr = SqlRunManager::default();
        let run = mgr.register("r", "c1");
        let (stopped_tx, stopped) = mpsc::channel();
        let work = move |control: &RunControl| {
            control.set_cancel_hook(Box::new(move || stopped_tx.send(()).unwrap()));
            // Where `stop` is when it has set the flag and not yet taken the hook.
            control.cancelled.store(true, Ordering::SeqCst);
            Err(SqlDriverError::sql("closed"))
        };
        let answer = mgr.execute_http_run(&run, "clickhouse", true, 5_000, work);
        assert!(answer.unwrap_err().cancelled);
        run.control.cancel();
        stopped.recv_timeout(Duration::from_secs(5)).unwrap();
    }

    #[test]
    fn a_page_a_row_edit_waits_for_can_still_be_stopped() {
        let path = temp_sqlite("waiting", "CREATE TABLE t (id INTEGER PRIMARY KEY);");
        let mgr = SqlRunManager::default();
        let run = |id: &str, sql: &str| {
            let access = SqliteAccess::ReadOnly;
            mgr.run_now(id, "c1", path.clone(), sql.into(), access, 5_000)
        };
        // The second page never ends.
        let endless = "WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM n)
                       SELECT x FROM n WHERE x <= 10001";
        let cancel = || assert!(mgr.cancel("r"));
        let run_again = || assert_eq!(run("next", "SELECT 1")["status"], "success");
        for stop in [&cancel as &dyn Fn(), &run_again] {
            assert_eq!(run("r", endless)["hasMore"], true);
            let cmd_tx = mgr.state.lock().unwrap().open_runs["r"].cmd_tx.clone();
            let (reply, page) = mpsc::sync_channel(1);
            let (limit, max_bytes) = (MAX_PAGE_ROWS, MAX_PAGE_BYTES);
            cmd_tx
                .send(StreamCommand::Fetch {
                    limit,
                    max_bytes,
                    reply,
                })
                .unwrap();
            thread::scope(|scope| {
                let edit = scope.spawn(|| drop(mgr.begin_edit("c1")));
                while mgr.state.lock().unwrap().edits.is_empty() {
                    thread::yield_now();
                }
                stop();
                edit.join().unwrap();
            });
            assert_eq!(page.recv().unwrap(), closed_sql_result());
            assert!(mgr.state.lock().unwrap().open_runs.is_empty());
        }
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }

    #[test]
    fn a_write_committed_by_a_later_run_outlives_its_dropped_session() {
        let path = temp_sqlite("later", "CREATE TABLE t (id INTEGER PRIMARY KEY);");
        let mgr = SqlRunManager::default();
        let access = SqliteAccess::ReadWrite;
        let run_now = |sql: &str| mgr.run_now("s", "c1", path.clone(), sql.into(), access, 5_000);
        run_now("BEGIN");
        let run = mgr.register("r", "c1");
        let session = mgr.begin_run(&run, path.clone(), access);
        let (reply_tx, reply_rx) = mpsc::sync_channel(1);
        let insert = "INSERT INTO t VALUES (1)";
        run_sqlite_worker(&session, insert, access, &run.control, &reply_tx);
        assert_eq!(run_now("COMMIT")["status"], "success");
        mgr.close_connection("c1");
        let (result, _) = mgr.finish_run(&run, &session, reply_rx.recv().unwrap());
        assert_eq!(result.unwrap()["affectedRows"], 1);
        assert_eq!(count_rows(&path, "t"), 1);
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }

    #[test]
    fn row_edit_and_name_caps_count_units_as_the_renderer_does() {
        let changes = |name: String, text: String| {
            let values = Map::from_iter([(name, json!(text))]);
            parse_row_edit_changes(Some(
                &json!({ "updates": [], "deletes": [], "inserts": [{ "values": values }] }),
            ))
        };
        let wide = |units: usize| "\u{6f22}".repeat(units);
        assert!(changes(wide(MAX_NAME_LEN), wide(MAX_EDIT_VALUE_LENGTH)).is_some());
        assert!(changes(wide(MAX_NAME_LEN + 1), "a".into()).is_none());
        assert!(changes("a".into(), wide(MAX_EDIT_VALUE_LENGTH + 1)).is_none());

        let many = |rows: usize| {
            let row = json!({ "values": { "a": wide(MAX_EDIT_VALUE_LENGTH - 1) } });
            parse_row_edit_changes(Some(
                &json!({ "updates": [], "deletes": [], "inserts": vec![row; rows] }),
            ))
        };
        assert!(many(16).is_some());
        assert!(many(17).is_none());

        let schema = |units| json!({ "level": "objects", "schema": wide(units) });
        assert!(parse_introspect_request(Some(&schema(MAX_NAME_LEN))).is_ok());
        assert!(parse_introspect_request(Some(&schema(MAX_NAME_LEN + 1))).is_err());

        let confirm =
            |units| json!({ "timeoutMs": 1_000, "readWrite": { "confirmName": wide(units) } });
        assert!(parse_run_options(Some(&confirm(200))).is_ok());
        assert!(parse_run_options(Some(&confirm(201))).is_err());
    }

    #[test]
    fn declared_types_are_read_as_the_renderer_reads_them() {
        for (declared, kind) in [
            ("INT8", ColumnKind::Integer),
            ("float4", ColumnKind::Float),
            ("DATETIME2(7)", ColumnKind::Temporal),
            ("datetime3", ColumnKind::Temporal),
            ("timestamp without time zone", ColumnKind::Temporal),
            ("integer\nunsigned", ColumnKind::Integer),
            ("int64", ColumnKind::Other),
            ("point", ColumnKind::Other),
        ] {
            assert_eq!(column_kind("sqlite", Some(declared)), kind, "{declared:?}");
        }
    }

    #[test]
    fn a_long_script_is_refused_without_overflowing_the_stack() {
        let path = temp_sqlite("script", "CREATE TABLE t (id INTEGER PRIMARY KEY);");
        let mgr = SqlRunManager::default();
        let run = |sql: String| {
            mgr.run_now(
                "r",
                "c1",
                path.clone(),
                sql,
                SqliteAccess::ReadWrite,
                60_000,
            )
        };
        let refused = run("BEGIN;".repeat(40_000));
        assert_eq!(refused["errorMessage"], "Multiple statements provided");
        assert_eq!(run("SELECT 1; -- done".into())["status"], "success");
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }

    #[test]
    fn a_misspelled_quoted_column_fails_instead_of_matching_every_row() {
        let path = temp_sqlite(
            "dqs",
            "CREATE TABLE t (id, archived); INSERT INTO t VALUES (1, 'no');",
        );
        let mgr = SqlRunManager::default();
        let run = mgr.run_now(
            "r",
            "c1",
            path.clone(),
            "DELETE FROM t WHERE \"archvied\" <> 'no'".into(),
            SqliteAccess::ReadWrite,
            5_000,
        );
        assert_eq!(run["status"], "sql-error", "{run}");
        assert_eq!(count_rows(&path, "t"), 1);
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }

    #[cfg(unix)]
    #[test]
    fn a_replaced_database_file_is_opened_again() {
        let path = temp_sqlite("swap", "CREATE TABLE t (id); INSERT INTO t VALUES (1);");
        let next = temp_sqlite("swap-next", "CREATE TABLE t (id);");
        let mgr = SqlRunManager::default();
        let run = |sql: &str| {
            mgr.run_now(
                "r",
                "c1",
                path.clone(),
                sql.into(),
                SqliteAccess::ReadWrite,
                5_000,
            )
        };
        assert_eq!(run("SELECT * FROM t")["rowCount"], 1);
        std::fs::rename(&next, &path).unwrap();
        assert_eq!(run("SELECT * FROM t")["rowCount"], 0);

        // Inside a transaction the old file stays, so no later write commits on its own.
        run("BEGIN");
        std::fs::remove_file(&path).unwrap();
        assert_eq!(run("SELECT * FROM t")["status"], "success");
        run("ROLLBACK");
        assert_eq!(run("SELECT * FROM t")["fix"], "file-missing");
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
        let _ = std::fs::remove_dir_all(next.parent().unwrap());
    }

    #[test]
    fn row_edits_and_catalog_reads_stop_at_their_deadline() {
        let path = temp_sqlite(
            "deadline",
            "CREATE TABLE t (id INTEGER PRIMARY KEY); INSERT INTO t VALUES (1);
             CREATE TRIGGER slow AFTER DELETE ON t BEGIN
               INSERT INTO t WITH RECURSIVE n(x) AS (SELECT 2 UNION ALL SELECT x + 1 FROM n WHERE x < 20000000)
                 SELECT MAX(x) FROM n;
             END;",
        );
        let driver = SqliteDriver::new(path.clone(), false);
        let delete = RowEditStatement {
            sql: "DELETE FROM t WHERE id = ?".into(),
            params: vec![Some("1".into())],
        };
        let failed = driver
            .apply_edits(&[delete], Instant::now() + Duration::from_millis(100))
            .unwrap_err();
        assert!(
            matches!(failed.edit, Some(RowEditFailure::TooSlow)),
            "{failed:?}"
        );
        assert_eq!(count_rows(&path, "t"), 1);

        let conn = Connection::open(&path).unwrap();
        for i in 0..500 {
            conn.execute_batch(&format!("CREATE TABLE extra_{i} (a, b)"))
                .unwrap();
        }
        let request = SqlIntrospectRequest::Columns {
            schema: "main".into(),
        };
        let stopped = driver.introspect(&request, Instant::now()).unwrap_err();
        assert!(stopped.timed_out, "{stopped:?}");
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }

    #[test]
    fn sqlite_introspects_schema_and_applies_transactional_row_edits() {
        let path = temp_sqlite(
            "edit",
            "CREATE TABLE orgs (id INTEGER PRIMARY KEY, title TEXT NOT NULL);
             CREATE TABLE users (
               id INTEGER PRIMARY KEY,
               org_id INTEGER NOT NULL REFERENCES orgs(id),
               name TEXT NOT NULL,
               note TEXT DEFAULT 'hi'
             );
             CREATE UNIQUE INDEX idx_users_name ON users(name);
             INSERT INTO orgs VALUES (1, 'Acme');
             INSERT INTO users (id, org_id, name) VALUES (1, 1, 'Alice'), (2, 1, 'Bob');",
        );
        let driver = SqliteDriver::new(path.clone(), false);
        let soon = Instant::now() + Duration::from_secs(30);

        let schemas = driver
            .introspect(&SqlIntrospectRequest::Schemas, soon)
            .unwrap();
        assert_eq!(schemas["schemas"][0]["name"], "main");
        assert_eq!(schemas["schemas"][0]["objects"], 2);

        let objects = driver
            .introspect(
                &SqlIntrospectRequest::Objects {
                    schema: "main".to_string(),
                },
                soon,
            )
            .unwrap();
        assert_eq!(objects["objects"].as_array().unwrap().len(), 2);

        let detail = driver
            .introspect(
                &SqlIntrospectRequest::Detail {
                    schema: "main".to_string(),
                    name: "users".to_string(),
                    kind: "table".to_string(),
                    signature: None,
                },
                soon,
            )
            .unwrap();
        let table = row_edit_table_from_detail("sqlite", "main", "users", &detail["detail"])
            .expect("editable table");
        assert_eq!(table.primary_key, vec!["id"]);
        assert_eq!(
            detail["detail"]["columns"][1]["references"]["table"],
            "orgs"
        );
        assert!(
            detail["detail"]["indexes"]
                .as_array()
                .unwrap()
                .iter()
                .any(|i| i["name"] == "idx_users_name" && i["unique"] == true)
        );

        // Apply update + delete + insert atomically.
        let changes = parse_row_edit_changes(Some(&json!({
            "updates": [{ "key": { "id": "1" }, "values": { "name": "Alicia" }, "original": { "name": "Alice" } }],
            "deletes": [{ "key": { "id": "2" }, "original": { "name": "Bob" } }],
            "inserts": [{ "values": { "id": "3", "org_id": "1", "name": "Carol" } }],
        })))
        .unwrap();
        assert!(row_edit_problem(&table, &changes).is_none());
        let stmts = build_row_edit_statements(&table, &changes);
        assert_eq!(
            driver
                .apply_edits(&stmts, Instant::now() + Duration::from_secs(10))
                .unwrap(),
            3
        );

        // Stale original triggers optimistic-concurrency rollback (0 rows touched -> conflict).
        let conflict = parse_row_edit_changes(Some(&json!({
            "updates": [{ "key": { "id": "1" }, "values": { "name": "Again" }, "original": { "name": "Alice" } }],
            "deletes": [],
            "inserts": [],
        })))
        .unwrap();
        let conflict_stmts = build_row_edit_statements(&table, &conflict);
        let err = driver
            .apply_edits(&conflict_stmts, Instant::now() + Duration::from_secs(10))
            .unwrap_err();
        assert!(matches!(
            err.edit,
            Some(RowEditFailure::Conflict {
                change: 1,
                touched: 0
            })
        ));

        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }

    #[test]
    fn write_and_edit_guards_enforce_prod_readonly_and_confirm() {
        assert!(!is_write_sql_statement_on("sqlite", "SELECT 1"));
        assert!(!is_write_sql_statement_on(
            "sqlite",
            "/* note */ WITH cte AS (SELECT 1) SELECT * FROM cte;"
        ));
        assert!(is_write_sql_statement_on(
            "sqlite",
            "DELETE FROM users WHERE id = 1"
        ));
        assert!(is_write_sql_statement_on(
            "sqlite",
            "SELECT 1; DROP TABLE x"
        ));

        let prod = GuardedConnection {
            engine: "sqlite".into(),
            name: "Prod DB".into(),
            read_only: false,
            env: Some("prod".into()),
            confirm_writes: false,
        };
        assert!(run_guard(&prod, "DELETE FROM t", None).1.is_some());
        assert!(
            run_guard(&prod, "DELETE FROM t", Some("Prod DB"))
                .1
                .is_none()
        );
        assert_eq!(
            edit_guard(&prod, Some("Prod DB")).unwrap()["reason"],
            "production"
        );
    }

    #[test]
    fn sqlite_encodes_non_finite_reals_as_js_strings() {
        let path = temp_sqlite("nonfinite", "CREATE TABLE t (x REAL);");
        let mgr = SqlRunManager::default();
        let res = mgr.run_now(
            "nf1",
            "c1",
            path.clone(),
            "SELECT 9e999 AS p, -9e999 AS n".to_string(),
            SqliteAccess::ReadOnly,
            5_000,
        );
        assert_eq!(res["status"], "success", "{res}");
        assert_eq!(res["rows"][0]["p"], "Infinity");
        assert_eq!(res["rows"][0]["n"], "-Infinity");
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }

    #[test]
    fn fetch_done_does_not_remove_replacement_run_with_same_id() {
        let path = temp_sqlite(
            "fetch-race",
            "CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT NOT NULL);",
        );
        let big = "y".repeat(40_000);
        let conn = Connection::open(&path).unwrap();
        for i in 1..=12 {
            conn.execute("INSERT INTO items (id, name) VALUES (?1, ?2)", (i, &big))
                .unwrap();
        }
        drop(conn);

        let mgr = Arc::new(SqlRunManager::default());
        let first = mgr.run_now(
            "r-race",
            "c1",
            path.clone(),
            "WITH RECURSIVE slow(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM slow WHERE x < 3000000) SELECT id, name FROM items WHERE id <= 8 OR EXISTS(SELECT 1 FROM slow WHERE x = 2999999)".to_string(),
            SqliteAccess::ReadOnly,
            10_000,
        );
        assert_eq!(first["hasMore"], true, "{first}");

        let mgr_bg = Arc::clone(&mgr);
        let handle = thread::spawn(move || mgr_bg.fetch("r-race", 10, MAX_PAGE_BYTES));
        thread::sleep(Duration::from_millis(20));

        // Replace r-race with a fresh paged run while old fetch is blocked in SQLite.
        let second = mgr.run_now(
            "r-race",
            "c2",
            path.clone(),
            "SELECT id, name FROM items ORDER BY id".to_string(),
            SqliteAccess::ReadOnly,
            10_000,
        );
        assert_eq!(second["hasMore"], true, "{second}");
        let _ = handle.join().unwrap();

        let next = mgr.fetch("r-race", 1, MAX_PAGE_BYTES);
        assert!(
            next.get("closed").is_none(),
            "replacement run was closed: {next}"
        );
        mgr.cancel("r-race");
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }

    #[test]
    fn write_classifier_enforces_engine_specific_dialects() {
        for (engine, sql) in [
            ("postgres", "SELECT 1 -- hi\r; DELETE FROM users"),
            ("postgres", "SELECT E'\\''; DELETE FROM users; --'"),
            ("postgres", "SELECT $$'$$; DELETE FROM users; --'"),
            ("mysql", "SELECT '\\''; DELETE FROM users; --'"),
            ("mysql", "SELECT @a := 1"),
            ("mysql", "SELECT GET_LOCK('k', 1)"),
            ("mysql", "SELECT * FROM t FOR SHARE"),
            ("mysql", "SELECT * FROM t LOCK IN SHARE MODE"),
            ("sqlserver", "SELECT 1 -- hi\r; DELETE FROM users"),
            ("sqlserver", "SELECT 1\nSHUTDOWN"),
            ("sqlserver", "SELECT 1\nGRANT CONTROL TO bob"),
            ("sqlserver", "SELECT 1\nDBCC CHECKDB"),
            ("sqlserver", "SELECT 1\nKILL 53"),
            ("sqlserver", "SELECT 1\nWAITFOR DELAY '0:0:5'"),
            ("sqlserver", "SELECT 1\nOPENROWSET('a','b','c')"),
            ("sqlserver", "SHOW TABLES"),
            ("sqlserver", "VALUES (1)"),
        ] {
            assert!(
                is_write_sql_statement_on(engine, sql),
                "expected write for {engine}: {sql:?}"
            );
        }

        // Genuine reads remain allowed.
        assert!(!is_write_sql_statement_on(
            "postgres",
            "SELECT 'DELETE FROM t' AS note"
        ));
        assert!(!is_write_sql_statement_on(
            "sqlserver",
            "WITH c AS (SELECT 1 AS x) SELECT * FROM c"
        ));
    }

    #[test]
    fn estimable_sql_classifier_blocks_analyze_comments_and_multi_statements() {
        for (engine, sql) in [
            ("mysql", "ANALYZE SELECT 1"),
            ("mysql", "/*!80018 ANALYZE*/ DELETE FROM orders"),
            ("mysql", "/*M!100001 SELECT 1 */"),
            ("mysql", "/* comment */ DELETE FROM orders"),
            ("mysql", "-- comment\nDELETE FROM orders"),
            ("mysql", "DELETE FROM a; DELETE FROM b"),
            ("mysql", "DROP TABLE orders"),
            ("postgres", "/* comment */ SELECT 1"),
            ("postgres", "-- note\nSELECT 1"),
            ("postgres", "SELECT 1; DELETE FROM orders"),
            ("postgres", "DROP TABLE orders"),
            ("sqlserver", "/* nested /* comment */ */ SELECT 1"),
            ("sqlserver", "SELECT 1; DROP TABLE orders"),
            ("sqlserver", "EXEC sp_who2"),
            ("clickhouse", "/* c */ SELECT 1"),
        ] {
            assert!(
                !is_estimable_sql_statement(engine, sql),
                "expected non-estimable for {engine}: {sql:?}"
            );
        }

        for (engine, sql) in [
            ("mysql", "SELECT 1"),
            ("mysql", "DELETE FROM orders WHERE id = 1"),
            ("mysql", "UPDATE orders SET status = 'paid' WHERE id = 1"),
            ("mysql", "INSERT INTO orders (id) VALUES (1)"),
            ("mysql", "WITH cte AS (SELECT 1 AS x) SELECT * FROM cte"),
            ("postgres", "SELECT 1;"),
            ("postgres", "DELETE FROM orders WHERE id = 1"),
            ("sqlserver", "DELETE FROM dbo.orders WHERE id = 1"),
            ("clickhouse", "SELECT count() FROM events"),
        ] {
            assert!(
                is_estimable_sql_statement(engine, sql),
                "expected estimable for {engine}: {sql:?}"
            );
        }
    }

    #[test]
    fn mysql_temporary_table_detector_matches_electron_rules() {
        for sql in [
            "CREATE TEMPORARY TABLE t (id INT)",
            "CALL my_proc()",
            "EXECUTE stmt",
            "/*!80000 CREATE TEMPORARY TABLE t (id INT) */",
        ] {
            assert!(
                may_create_mysql_temporary_table(sql),
                "expected true for {sql:?}"
            );
        }
        for sql in [
            "SELECT 'temporary' AS label",
            "DELETE FROM temporary_logs WHERE id = 1",
            "INSERT INTO logs (msg) VALUES ('call me')",
            "UPDATE logs SET msg = 'execute' WHERE id = 1",
        ] {
            assert!(
                !may_create_mysql_temporary_table(sql),
                "expected false for {sql:?}"
            );
        }
    }
}
