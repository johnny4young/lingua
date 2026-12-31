//! Shared desktop SQL execution runtime, write guards, row-edit builder,
//! streaming run registry, and native SQLite driver (`rusqlite`).

use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex, mpsc};
use std::thread;
use std::time::{Duration, Instant};

use rusqlite::hooks::{AuthAction, Authorization};
use rusqlite::types::ValueRef;
use rusqlite::{Connection, InterruptHandle, OpenFlags, params_from_iter};
use serde_json::{Map, Number, Value, json};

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
const EDIT_LOCK_WAIT_MS: u64 = 10_000;
const MAX_OPEN_SQL_RUNS: usize = 32;
const MAX_NAME_LEN: usize = 256;
const MAX_SIGNATURE_LEN: usize = 2_048;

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
    pub cancelled: bool,
    pub timed_out: bool,
}

impl SqlDriverError {
    pub fn sql(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
            step: None,
            fix: None,
            cancelled: false,
            timed_out: false,
        }
    }

    pub fn file(message: impl Into<String>, fix: &'static str) -> Self {
        Self {
            message: message.into(),
            step: Some("file"),
            fix: Some(fix),
            cancelled: false,
            timed_out: false,
        }
    }

    pub fn cancelled(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
            step: None,
            fix: None,
            cancelled: true,
            timed_out: false,
        }
    }

    pub fn timed_out() -> Self {
        Self {
            message: "Query exceeded timeout".to_string(),
            step: None,
            fix: None,
            cancelled: false,
            timed_out: true,
        }
    }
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

// ------------------------------------------------------------- SqlDriver

/// Abstraction implemented by each database engine (SQLite here; remote
/// drivers in follow-up slices plug directly into this contract).
pub trait SqlDriver: Send + Sync {
    fn version(&self) -> Result<String, SqlDriverError>;
    fn introspect(&self, request: &SqlIntrospectRequest) -> Result<Value, SqlDriverError>;
    fn estimate_rows(&self, sql: &str) -> Result<Option<u64>, SqlDriverError>;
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
                .filter(|s| s.len() <= 200)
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

/// Conservative SQLite/SQL statement classifier mirroring `src/shared/sqlStatements.ts`.
pub fn is_write_sql_statement_on(engine: &str, sql: &str) -> bool {
    if sql.contains("/*!") || sql.contains("/*M!") {
        return true;
    }
    match engine {
        "sqlite" | "libsql" | "d1" => {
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
            if *first == "explain"
                && words
                    .iter()
                    .any(|w| matches!(w.as_str(), "analyze" | "analyse"))
            {
                return true;
            }
            words.iter().any(|w| WRITE_KEYWORDS.contains(&w.as_str()))
        }
        _ => {
            let (code, statements) = strip_sqlite_code(sql);
            if statements != 1 {
                return true;
            }
            let words = ascii_words(&code);
            let Some(first) = words.first() else {
                return true;
            };
            if !REMOTE_READ_LEADS.contains(&first.as_str()) {
                return true;
            }
            if *first == "explain"
                && words
                    .iter()
                    .any(|w| matches!(w.as_str(), "analyze" | "analyse"))
            {
                return true;
            }
            words.iter().any(|w| WRITE_KEYWORDS.contains(&w.as_str()))
        }
    }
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
            .filter(|s| !s.is_empty() && s.len() <= max)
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
                Some(Value::String(s)) if s.len() <= MAX_SIGNATURE_LEN => Some(s.clone()),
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
    let head = raw.split([' ', '\t', '(']).next().unwrap_or("");
    if head == "bit" && engine == "mysql" {
        return ColumnKind::Binary;
    }
    match head {
        "varchar" | "nvarchar" | "char" | "nchar" | "character" | "bpchar" | "text" | "ntext"
        | "tinytext" | "mediumtext" | "longtext" | "citext" | "string" | "clob" | "uuid"
        | "uniqueidentifier" | "enum" | "set" => ColumnKind::Text,
        "tinyint" | "smallint" | "mediumint" | "int" | "int2" | "int4" | "int8" | "integer"
        | "bigint" | "hugeint" | "uhugeint" | "utinyint" | "usmallint" | "uinteger" | "ubigint"
        | "serial" | "smallserial" | "bigserial" => ColumnKind::Integer,
        "numeric" | "decimal" | "dec" => ColumnKind::Decimal,
        "bool" | "boolean" => ColumnKind::Boolean,
        "float" | "float4" | "float8" | "double" | "real" | "money" | "smallmoney" => {
            ColumnKind::Float
        }
        "date" | "time" | "timetz" | "timestamp" | "timestamptz" | "datetime" | "datetime2"
        | "datetimeoffset" | "smalldatetime" | "interval" | "year" => ColumnKind::Temporal,
        "bytea" | "blob" | "tinyblob" | "mediumblob" | "longblob" | "binary" | "varbinary"
        | "image" => ColumnKind::Binary,
        _ => {
            if head.starts_with("timestamp") {
                ColumnKind::Temporal
            } else if head.starts_with("int")
                && head.len() == 4
                && head.as_bytes()[3].is_ascii_digit()
            {
                ColumnKind::Integer
            } else if head.starts_with("float")
                && head.len() == 6
                && head.as_bytes()[5].is_ascii_digit()
            {
                ColumnKind::Float
            } else {
                ColumnKind::Other
            }
        }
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
        if k.is_empty() || k.len() > MAX_NAME_LEN || k == "__proto__" {
            return None;
        }
        let parsed = match v {
            Value::Null => None,
            Value::String(s) if s.len() <= MAX_EDIT_VALUE_LENGTH => Some(s.clone()),
            _ => return None,
        };
        *budget -= (k.len() + parsed.as_ref().map_or(0, String::len)) as isize;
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
}

impl SqliteDriver {
    pub fn new(path: PathBuf, read_only: bool) -> Self {
        Self { path, read_only }
    }

    fn open(&self, read_only: bool) -> Result<Connection, SqlDriverError> {
        open_sqlite_connection(&self.path, read_only)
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
        ValueRef::Real(f) => Number::from_f64(f)
            .map(Value::Number)
            .unwrap_or_else(|| Value::String(f.to_string())),
        ValueRef::Text(bytes) => Value::String(String::from_utf8_lossy(bytes).into_owned()),
        ValueRef::Blob(bytes) => Value::String(encode_base64(bytes)),
    }
}

fn encode_base64(input: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    for chunk in input.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = chunk.get(1).copied().unwrap_or(0) as u32;
        let b2 = chunk.get(2).copied().unwrap_or(0) as u32;
        let triple = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[((triple >> 18) & 0x3f) as usize] as char);
        out.push(TABLE[((triple >> 12) & 0x3f) as usize] as char);
        if chunk.len() > 1 {
            out.push(TABLE[((triple >> 6) & 0x3f) as usize] as char);
        } else {
            out.push('=');
        }
        if chunk.len() > 2 {
            out.push(TABLE[(triple & 0x3f) as usize] as char);
        } else {
            out.push('=');
        }
    }
    out
}

impl SqlDriver for SqliteDriver {
    fn version(&self) -> Result<String, SqlDriverError> {
        let conn = self.open(true)?;
        let ver: String = conn
            .query_row("SELECT sqlite_version()", [], |r| r.get(0))
            .map_err(|e| SqlDriverError::sql(e.to_string()))?;
        Ok(format!("SQLite {ver}"))
    }

    fn introspect(&self, request: &SqlIntrospectRequest) -> Result<Value, SqlDriverError> {
        let conn = self.open(true)?;
        match request {
            SqlIntrospectRequest::Schemas => {
                let objects: i64 = conn
                    .query_row(
                        "SELECT COUNT(*) FROM sqlite_master WHERE type IN ('table','view') AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\'",
                        [],
                        |r| r.get(0),
                    )
                    .map_err(|e| SqlDriverError::sql(e.to_string()))?;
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
                    ))
                    .map_err(|e| SqlDriverError::sql(e.to_string()))?;
                let rows = stmt
                    .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
                    .map_err(|e| SqlDriverError::sql(e.to_string()))?;
                let mut objects = Vec::new();
                let mut truncated = false;
                for item in rows {
                    let (kind, name) = item.map_err(|e| SqlDriverError::sql(e.to_string()))?;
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
                    ))
                    .map_err(|e| SqlDriverError::sql(e.to_string()))?;
                let rows = stmt
                    .query_map([], |r| {
                        Ok((
                            r.get::<_, String>(0)?,
                            r.get::<_, String>(1)?,
                            r.get::<_, Option<String>>(2)?,
                        ))
                    })
                    .map_err(|e| SqlDriverError::sql(e.to_string()))?;
                let mut columns = Vec::new();
                let mut truncated = false;
                for item in rows {
                    let (tbl, name, ty) = item.map_err(|e| SqlDriverError::sql(e.to_string()))?;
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
                    )
                    .map_err(|e| SqlDriverError::sql(e.to_string()))?;
                let mut references: HashMap<String, Value> = HashMap::new();
                let fk_rows = fk_stmt
                    .query_map([name.as_str()], |r| {
                        Ok((
                            r.get::<_, String>(0)?,
                            r.get::<_, String>(1)?,
                            r.get::<_, Option<String>>(2)?,
                        ))
                    })
                    .map_err(|e| SqlDriverError::sql(e.to_string()))?;
                for fk in fk_rows {
                    let (col, ref_table, ref_col) =
                        fk.map_err(|e| SqlDriverError::sql(e.to_string()))?;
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
                    )
                    .map_err(|e| SqlDriverError::sql(e.to_string()))?;
                let col_rows = col_stmt
                    .query_map([name.as_str()], |r| {
                        Ok((
                            r.get::<_, String>(0)?,
                            r.get::<_, Option<String>>(1)?,
                            r.get::<_, i64>(2)?,
                            r.get::<_, Option<String>>(3)?,
                            r.get::<_, i64>(4)?,
                        ))
                    })
                    .map_err(|e| SqlDriverError::sql(e.to_string()))?;
                let mut columns = Vec::new();
                for col in col_rows {
                    let (col_name, ty, not_null, dflt, pk) =
                        col.map_err(|e| SqlDriverError::sql(e.to_string()))?;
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
                    )
                    .map_err(|e| SqlDriverError::sql(e.to_string()))?;
                let idx_rows = idx_stmt
                    .query_map([name.as_str()], |r| {
                        Ok((
                            r.get::<_, String>(0)?,
                            r.get::<_, i64>(1)?,
                            r.get::<_, String>(2)?,
                            r.get::<_, Option<String>>(3)?,
                        ))
                    })
                    .map_err(|e| SqlDriverError::sql(e.to_string()))?;
                let mut idx_order: Vec<String> = Vec::new();
                let mut idx_map: HashMap<String, (Vec<String>, bool, bool)> = HashMap::new();
                for row in idx_rows {
                    let (idx_name, uniq, origin, col) =
                        row.map_err(|e| SqlDriverError::sql(e.to_string()))?;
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

    fn estimate_rows(&self, _sql: &str) -> Result<Option<u64>, SqlDriverError> {
        Ok(None)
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
        let conn = self.open(false).map_err(|e| SqlEditError {
            message: e.message,
            fix: e.fix,
            edit: None,
        })?;
        let _ = conn.busy_timeout(Duration::from_millis(EDIT_LOCK_WAIT_MS));
        conn.execute_batch("BEGIN IMMEDIATE")
            .map_err(|e| SqlEditError {
                message: e.to_string(),
                fix: None,
                edit: None,
            })?;
        let rollback = |c: &Connection| {
            if !c.is_autocommit() {
                let _ = c.execute_batch("ROLLBACK");
            }
        };
        for (index, stmt) in statements.iter().enumerate() {
            if Instant::now() > deadline {
                rollback(&conn);
                let failure = RowEditFailure::TooSlow;
                return Err(SqlEditError {
                    message: failure.message(),
                    fix: None,
                    edit: Some(failure),
                });
            }
            let touched = match conn
                .prepare(&stmt.sql)
                .and_then(|mut s| s.execute(params_from_iter(stmt.params.iter())))
            {
                Ok(n) => n as u64,
                Err(e) => {
                    rollback(&conn);
                    return Err(SqlEditError {
                        message: e.to_string(),
                        fix: None,
                        edit: None,
                    });
                }
            };
            if touched != 1 {
                rollback(&conn);
                let failure = RowEditFailure::Conflict {
                    change: index + 1,
                    touched,
                };
                return Err(SqlEditError {
                    message: failure.message(),
                    fix: None,
                    edit: Some(failure),
                });
            }
        }
        if let Err(e) = conn.execute_batch("COMMIT") {
            rollback(&conn);
            return Err(SqlEditError {
                message: e.to_string(),
                fix: None,
                edit: None,
            });
        }
        Ok(statements.len())
    }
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

struct OpenStreamRun {
    connection_id: String,
    cmd_tx: mpsc::SyncSender<StreamCommand>,
    interrupt: Option<InterruptHandle>,
    cancelled: Arc<AtomicBool>,
}

impl OpenStreamRun {
    fn abort(&self) {
        self.cancelled.store(true, Ordering::SeqCst);
        if let Some(ref handle) = self.interrupt {
            handle.interrupt();
        }
        let _ = self.cmd_tx.try_send(StreamCommand::Close);
    }
}

struct InflightRun {
    connection_id: String,
    interrupt: Mutex<Option<InterruptHandle>>,
    cancelled: Arc<AtomicBool>,
    done: Arc<(Mutex<bool>, Condvar)>,
}

impl InflightRun {
    fn cancel(&self) {
        self.cancelled.store(true, Ordering::SeqCst);
        if let Some(handle) = self.interrupt.lock().expect("inflight interrupt").as_ref() {
            handle.interrupt();
        }
        let (lock, cv) = &*self.done;
        let mut guard = lock.lock().expect("inflight done mutex");
        *guard = true;
        cv.notify_all();
    }
}

#[derive(Default)]
pub struct SqlRunManager {
    inflight: Mutex<HashMap<String, Arc<InflightRun>>>,
    open_runs: Mutex<HashMap<String, OpenStreamRun>>,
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

impl SqlRunManager {
    pub fn execute_sqlite(
        &self,
        run_id: &str,
        session_id: &str,
        path: PathBuf,
        sql: String,
        read_only: bool,
        timeout_ms: u64,
    ) -> Value {
        let started = Instant::now();
        // Close any previous open cursor on this runId or sessionId.
        self.close_prior_for_execute(run_id, session_id);

        let cancelled = Arc::new(AtomicBool::new(false));
        let timed_out = Arc::new(AtomicBool::new(false));
        let done_signal = Arc::new((Mutex::new(false), Condvar::new()));
        let inflight = Arc::new(InflightRun {
            connection_id: session_id.to_string(),
            interrupt: Mutex::new(None),
            cancelled: Arc::clone(&cancelled),
            done: Arc::clone(&done_signal),
        });
        {
            let mut guard = self.inflight.lock().expect("inflight mutex");
            if let Some(prev) = guard.insert(run_id.to_string(), Arc::clone(&inflight)) {
                prev.cancel();
            }
        }

        let (init_tx, init_rx) =
            mpsc::sync_channel::<Result<(Value, Option<OpenStreamRun>), SqlDriverError>>(1);
        let (cmd_tx, cmd_rx) = mpsc::sync_channel::<StreamCommand>(4);

        // Watchdog thread interrupts SQLite cleanly when timeout_ms elapses.
        let wd_inflight = Arc::clone(&inflight);
        let wd_timed_out = Arc::clone(&timed_out);
        let wd_done = Arc::clone(&done_signal);
        let timeout_dur = Duration::from_millis(timeout_ms);
        thread::spawn(move || {
            let (lock, cv) = &*wd_done;
            let guard = lock.lock().expect("wd done mutex");
            if *guard {
                return;
            }
            let (guard, wait_res) = cv
                .wait_timeout_while(guard, timeout_dur, |done| !*done)
                .expect("wd condvar");
            if !*guard && wait_res.timed_out() {
                wd_timed_out.store(true, Ordering::SeqCst);
                if let Some(handle) = wd_inflight.interrupt.lock().expect("wd interrupt").as_ref() {
                    handle.interrupt();
                }
            }
        });

        let session_owned = session_id.to_string();
        let worker_inflight = Arc::clone(&inflight);
        let worker_cancelled = Arc::clone(&cancelled);
        let worker_timed_out = Arc::clone(&timed_out);
        thread::spawn(move || {
            run_sqlite_worker(
                path,
                sql,
                read_only,
                session_owned,
                worker_inflight,
                worker_cancelled,
                worker_timed_out,
                cmd_tx,
                cmd_rx,
                init_tx,
            );
        });

        let outcome = init_rx
            .recv()
            .unwrap_or_else(|_| Err(SqlDriverError::sql("SQLite worker stopped unexpectedly.")));

        // Signal watchdog and remove from inflight table.
        {
            let (lock, cv) = &*done_signal;
            let mut guard = lock.lock().expect("done mutex");
            *guard = true;
            cv.notify_all();
        }
        {
            let mut guard = self.inflight.lock().expect("inflight mutex");
            if guard
                .get(run_id)
                .is_some_and(|cur| Arc::ptr_eq(cur, &inflight))
            {
                guard.remove(run_id);
            }
        }

        let duration_ms = started.elapsed().as_millis() as u64;
        match outcome {
            Ok((mut result, open_run)) => {
                result["durationMs"] = json!(duration_ms);
                if let Some(stream) = open_run {
                    if cancelled.load(Ordering::SeqCst) {
                        stream.abort();
                        return failed_sql_run(
                            "sqlite",
                            duration_ms,
                            "cancelled",
                            "Query cancelled",
                            None,
                        );
                    }
                    let mut guard = self.open_runs.lock().expect("open_runs mutex");
                    if guard.len() >= MAX_OPEN_SQL_RUNS
                        && !guard.contains_key(run_id)
                        && let Some(oldest_key) = guard.keys().next().cloned()
                        && let Some(old) = guard.remove(&oldest_key)
                    {
                        old.abort();
                    }
                    if let Some(prev) = guard.insert(run_id.to_string(), stream) {
                        prev.abort();
                    }
                }
                result
            }
            Err(err) => {
                if err.timed_out || timed_out.load(Ordering::SeqCst) {
                    failed_sql_run(
                        "sqlite",
                        duration_ms,
                        "timeout",
                        "Query exceeded timeout",
                        None,
                    )
                } else if err.cancelled || cancelled.load(Ordering::SeqCst) {
                    failed_sql_run("sqlite", duration_ms, "cancelled", &err.message, None)
                } else {
                    let status = if err.step.is_some() {
                        "connection-failed"
                    } else {
                        "sql-error"
                    };
                    failed_sql_run("sqlite", duration_ms, status, &err.message, err.fix)
                }
            }
        }
    }

    pub fn fetch(&self, run_id: &str, limit: usize, max_bytes: usize) -> Value {
        let cmd_tx = {
            let guard = self.open_runs.lock().expect("open_runs mutex");
            match guard.get(run_id) {
                Some(run) => run.cmd_tx.clone(),
                None => return closed_sql_result(),
            }
        };
        let (reply_tx, reply_rx) = mpsc::sync_channel(1);
        if cmd_tx
            .send(StreamCommand::Fetch {
                limit,
                max_bytes,
                reply: reply_tx,
            })
            .is_err()
        {
            self.open_runs
                .lock()
                .expect("open_runs mutex")
                .remove(run_id);
            return closed_sql_result();
        }
        match reply_rx.recv() {
            Ok(page) => {
                if page.get("done").and_then(Value::as_bool) == Some(true) {
                    self.open_runs
                        .lock()
                        .expect("open_runs mutex")
                        .remove(run_id);
                }
                page
            }
            Err(_) => {
                self.open_runs
                    .lock()
                    .expect("open_runs mutex")
                    .remove(run_id);
                closed_sql_result()
            }
        }
    }

    pub fn cancel(&self, run_id: &str) -> bool {
        let mut hit = false;
        if let Some(inflight) = self.inflight.lock().expect("inflight mutex").remove(run_id) {
            inflight.cancel();
            hit = true;
        }
        if let Some(open) = self
            .open_runs
            .lock()
            .expect("open_runs mutex")
            .remove(run_id)
        {
            open.abort();
            hit = true;
        }
        hit
    }

    pub fn close_run(&self, run_id: &str) {
        let _ = self.cancel(run_id);
    }

    pub fn close_connection(&self, connection_id: &str) {
        let inflight_matches: Vec<Arc<InflightRun>> = {
            let mut guard = self.inflight.lock().expect("inflight mutex");
            let keys: Vec<String> = guard
                .iter()
                .filter(|(_, v)| {
                    v.connection_id == connection_id
                        || v.connection_id == format!("{connection_id}#xro")
                })
                .map(|(k, _)| k.clone())
                .collect();
            keys.into_iter().filter_map(|k| guard.remove(&k)).collect()
        };
        for run in inflight_matches {
            run.cancel();
        }
        let open_matches: Vec<OpenStreamRun> = {
            let mut guard = self.open_runs.lock().expect("open_runs mutex");
            let keys: Vec<String> = guard
                .iter()
                .filter(|(_, v)| {
                    v.connection_id == connection_id
                        || v.connection_id == format!("{connection_id}#xro")
                })
                .map(|(k, _)| k.clone())
                .collect();
            keys.into_iter().filter_map(|k| guard.remove(&k)).collect()
        };
        for run in open_matches {
            run.abort();
        }
    }

    pub fn stop_all(&self) {
        let inflight: Vec<Arc<InflightRun>> = self
            .inflight
            .lock()
            .expect("inflight mutex")
            .drain()
            .map(|(_, v)| v)
            .collect();
        for run in inflight {
            run.cancel();
        }
        let open: Vec<OpenStreamRun> = self
            .open_runs
            .lock()
            .expect("open_runs mutex")
            .drain()
            .map(|(_, v)| v)
            .collect();
        for run in open {
            run.abort();
        }
    }

    fn close_prior_for_execute(&self, run_id: &str, session_id: &str) {
        if let Some(prev) = self.inflight.lock().expect("inflight mutex").remove(run_id) {
            prev.cancel();
        }
        let to_abort: Vec<OpenStreamRun> = {
            let mut guard = self.open_runs.lock().expect("open_runs mutex");
            let keys: Vec<String> = guard
                .iter()
                .filter(|(k, v)| k.as_str() == run_id || v.connection_id == session_id)
                .map(|(k, _)| k.clone())
                .collect();
            keys.into_iter().filter_map(|k| guard.remove(&k)).collect()
        };
        for run in to_abort {
            run.abort();
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn run_sqlite_worker(
    path: PathBuf,
    sql: String,
    read_only: bool,
    session_id: String,
    inflight: Arc<InflightRun>,
    cancelled: Arc<AtomicBool>,
    timed_out: Arc<AtomicBool>,
    cmd_tx: mpsc::SyncSender<StreamCommand>,
    cmd_rx: mpsc::Receiver<StreamCommand>,
    init_tx: mpsc::SyncSender<Result<(Value, Option<OpenStreamRun>), SqlDriverError>>,
) {
    let conn = match open_sqlite_connection(&path, read_only) {
        Ok(c) => c,
        Err(err) => {
            let _ = init_tx.send(Err(err));
            return;
        }
    };
    let handle = conn.get_interrupt_handle();
    {
        let mut slot = inflight.interrupt.lock().expect("inflight interrupt");
        *slot = Some(conn.get_interrupt_handle());
    }
    if cancelled.load(Ordering::SeqCst) {
        let _ = init_tx.send(Err(SqlDriverError::cancelled("Query cancelled")));
        return;
    }
    if timed_out.load(Ordering::SeqCst) {
        let _ = init_tx.send(Err(SqlDriverError::timed_out()));
        return;
    }

    let plan_start = Instant::now();
    let mut stmt = match conn.prepare(&sql) {
        Ok(s) => s,
        Err(err) => {
            let _ = init_tx.send(Err(classify_sqlite_error(&err, &cancelled, &timed_out)));
            return;
        }
    };
    let plan_ms = plan_start.elapsed().as_secs_f64() * 1000.0;
    let col_count = stmt.column_count();

    if col_count == 0 {
        let exec_start = Instant::now();
        match stmt.execute([]) {
            Ok(affected) => {
                let exec_ms = exec_start.elapsed().as_secs_f64() * 1000.0;
                let res = json!({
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
                let _ = init_tx.send(Ok((res, None)));
            }
            Err(err) => {
                let _ = init_tx.send(Err(classify_sqlite_error(&err, &cancelled, &timed_out)));
            }
        }
        return;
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
    let mut rows_iter = match stmt.query([]) {
        Ok(r) => r,
        Err(err) => {
            let _ = init_tx.send(Err(classify_sqlite_error(&err, &cancelled, &timed_out)));
            return;
        }
    };

    // Step to the first row so executeMs captures query execution before row fetching.
    let mut pending_row: Option<Value> = match rows_iter.next() {
        Ok(Some(row)) => Some(sqlite_row_to_json(row, &col_names)),
        Ok(None) => None,
        Err(err) => {
            let _ = init_tx.send(Err(classify_sqlite_error(&err, &cancelled, &timed_out)));
            return;
        }
    };
    let exec_ms = exec_start.elapsed().as_secs_f64() * 1000.0;
    let fetch_start = Instant::now();

    let (page_rows, _bytes, done) = match read_sqlite_page(
        &mut rows_iter,
        &col_names,
        &mut pending_row,
        MAX_RESULT_ROWS,
        MAX_RESULT_PREVIEW_BYTES,
    ) {
        Ok(v) => v,
        Err(err) => {
            let _ = init_tx.send(Err(classify_sqlite_error(&err, &cancelled, &timed_out)));
            return;
        }
    };
    let fetch_ms = fetch_start.elapsed().as_secs_f64() * 1000.0;
    let has_more = !done;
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

    if !has_more {
        let _ = init_tx.send(Ok((result, None)));
        return;
    }

    let open_run = OpenStreamRun {
        connection_id: session_id,
        cmd_tx,
        interrupt: Some(handle),
        cancelled: Arc::clone(&cancelled),
    };
    if init_tx.send(Ok((result, Some(open_run)))).is_err() {
        return;
    }

    // Serve subsequent `sql-db:fetch` pages until exhausted, closed, or cancelled.
    while let Ok(cmd) = cmd_rx.recv() {
        match cmd {
            StreamCommand::Close => break,
            StreamCommand::Fetch {
                limit,
                max_bytes,
                reply,
            } => {
                if cancelled.load(Ordering::SeqCst) {
                    let _ = reply.send(closed_sql_result());
                    break;
                }
                match read_sqlite_page(
                    &mut rows_iter,
                    &col_names,
                    &mut pending_row,
                    limit,
                    max_bytes,
                ) {
                    Ok((rows, bytes, page_done)) => {
                        let _ = reply.send(json!({
                            "rows": rows,
                            "done": page_done,
                            "bytes": bytes,
                        }));
                        if page_done {
                            break;
                        }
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

fn read_sqlite_page(
    rows_iter: &mut rusqlite::Rows<'_>,
    col_names: &[String],
    pending_row: &mut Option<Value>,
    max_rows: usize,
    max_bytes: usize,
) -> Result<(Vec<Value>, usize, bool), rusqlite::Error> {
    let mut rows = Vec::new();
    let mut bytes = 0usize;
    let mut exhausted = false;

    while rows.len() < max_rows {
        let next_val = if let Some(val) = pending_row.take() {
            val
        } else {
            match rows_iter.next()? {
                Some(row) => sqlite_row_to_json(row, col_names),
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
        match rows_iter.next()? {
            Some(row) => *pending_row = Some(sqlite_row_to_json(row, col_names)),
            None => exhausted = true,
        }
    }

    let done = exhausted && pending_row.is_none();
    Ok((rows, bytes, done))
}

fn classify_sqlite_error(
    err: &rusqlite::Error,
    cancelled: &AtomicBool,
    timed_out: &AtomicBool,
) -> SqlDriverError {
    if timed_out.load(Ordering::SeqCst) {
        return SqlDriverError::timed_out();
    }
    if cancelled.load(Ordering::SeqCst) {
        return SqlDriverError::cancelled("Query cancelled");
    }
    if let rusqlite::Error::SqliteFailure(code, _) = err
        && code.code == rusqlite::ErrorCode::OperationInterrupted
    {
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

    fn temp_sqlite(name: &str, init_sql: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("lingua-sqlite-{name}-{}", generate_uuid_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("test.sqlite");
        let conn = Connection::open(&path).unwrap();
        conn.execute_batch(init_sql).unwrap();
        path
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

        let first = mgr.execute_sqlite(
            "r1",
            "c1",
            path.clone(),
            "SELECT id, name, data FROM items ORDER BY id DESC".to_string(),
            true,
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

        let paged = mgr.execute_sqlite(
            "r2",
            "c1",
            path.clone(),
            "SELECT id, name FROM items ORDER BY id".to_string(),
            true,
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
        let ro_write = mgr.execute_sqlite(
            "r3",
            "c1",
            path.clone(),
            "DELETE FROM items WHERE id = 2".to_string(),
            true,
            5_000,
        );
        assert_eq!(ro_write["status"], "sql-error", "{ro_write}");
        let rw_write = mgr.execute_sqlite(
            "r4",
            "c1",
            path.clone(),
            "DELETE FROM items WHERE id = 2".to_string(),
            false,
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
        let attach = mgr.execute_sqlite(
            "att",
            "c1",
            path.clone(),
            "ATTACH DATABASE ':memory:' AS other".to_string(),
            false,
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
        let timed = mgr.execute_sqlite("to", "c1", path.clone(), slow_sql.to_string(), true, 120);
        assert_eq!(timed["status"], "timeout", "{timed}");

        // Explicit cancel interrupts an in-flight query.
        let mgr_bg = Arc::clone(&mgr);
        let path_bg = path.clone();
        let handle = thread::spawn(move || {
            mgr_bg.execute_sqlite("cn", "c1", path_bg, slow_sql.to_string(), true, 10_000)
        });
        thread::sleep(Duration::from_millis(80));
        assert!(mgr.cancel("cn"));
        let res = handle.join().unwrap();
        assert_eq!(res["status"], "cancelled", "{res}");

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

        let schemas = driver.introspect(&SqlIntrospectRequest::Schemas).unwrap();
        assert_eq!(schemas["schemas"][0]["name"], "main");
        assert_eq!(schemas["schemas"][0]["objects"], 2);

        let objects = driver
            .introspect(&SqlIntrospectRequest::Objects {
                schema: "main".to_string(),
            })
            .unwrap();
        assert_eq!(objects["objects"].as_array().unwrap().len(), 2);

        let detail = driver
            .introspect(&SqlIntrospectRequest::Detail {
                schema: "main".to_string(),
                name: "users".to_string(),
                kind: "table".to_string(),
                signature: None,
            })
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
}
