//! Native `.duckdb` file database driver (`engine: "duckdb"`) for `rust/desktop`.
//!
//! Mirrors `src/main/sqlHost/duckdb.ts`: locks `allowed_paths` to the database
//! file (plus `.wal`/`.tmp`), restricts `allowed_directories` to a private
//! spill folder, disables extensions and external access, sets
//! `lock_configuration=true`, supports streaming queries with `InterruptHandle`
//! cancellation, `EXPLAIN (FORMAT JSON)` write estimates, `duckdb_*()` catalog
//! introspection, transactional row edits with optimistic conflict checks, and
//! temporary read-write lifts for confirmed writes on read-only connections.

use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard, Weak, mpsc};
use std::thread;
use std::time::Instant;

use duckdb::{AccessMode, Config, Connection, InterruptHandle, params_from_iter};
use serde_json::{Value, json};

use crate::fs_permissions::user_home_dir;
use crate::ipc::generate_uuid_v4;
use crate::sql_duckdb_common::{
    StreamPull, batch_row_to_json, batch_row_to_json_untruncated, columns_from_schema,
    duckdb_literal, duckdb_memory_limit_mib, duckdb_path_str, scrub_duckdb_error, serve_stream,
    split_sql_statements,
};
use crate::sql_engine::{
    MAX_INTROSPECT_COLUMNS, MAX_INTROSPECT_OBJECTS, RowEditFailure, RowEditStatement, RunControl,
    SqlDriverError, SqlEditError, SqlIntrospectRequest, is_write_sql_statement_on,
};
use crate::sql_http::HttpQueryResult;

const EXCLUDED_DATABASES: &str = "database_name NOT IN ('system', 'temp')";
const EXCLUDED_SCHEMAS: &str = "schema_name NOT IN ('information_schema', 'pg_catalog')";
const CLOSED_MESSAGE: &str = "The DuckDB connection is closed.";
const PREEMPTED_MESSAGE: &str =
    "This result was closed by another operation on the same DuckDB connection.";

struct LockedDuckdb {
    conn: Mutex<Option<Connection>>,
    temp_dir: PathBuf,
}

impl LockedDuckdb {
    fn clone_conn(&self) -> Result<Connection, SqlDriverError> {
        let guard = self.conn.lock().expect("duckdb anchor mutex");
        guard
            .as_ref()
            .ok_or_else(|| SqlDriverError::sql(CLOSED_MESSAGE))?
            .try_clone()
            .map_err(|e| SqlDriverError::sql(scrub_err(&e)))
    }
}

impl Drop for LockedDuckdb {
    fn drop(&mut self) {
        if let Ok(mut guard) = self.conn.lock() {
            let _ = guard.take();
        }
        let _ = fs::remove_dir_all(&self.temp_dir);
    }
}

fn open_locked_file(file_path: &Path, read_only: bool) -> Result<LockedDuckdb, SqlDriverError> {
    if !file_path.exists() {
        return Err(SqlDriverError::file(
            format!("Database file not found: {}", file_path.display()),
            "file-missing",
        ));
    }
    let temp_dir = std::env::temp_dir().join(format!("lingua-duckdb-file-{}", generate_uuid_v4()));
    fs::create_dir_all(&temp_dir)
        .map_err(|e| SqlDriverError::file(e.to_string(), "file-unreadable"))?;

    let mem_limit = format!("{}MiB", duckdb_memory_limit_mib(4));
    let temp_dir_str = duckdb_path_str(&temp_dir);
    let mut cfg = Config::default()
        .enable_autoload_extension(false)
        .and_then(|c| c.with("allow_persistent_secrets", "false"))
        .and_then(|c| c.with("temp_directory", &temp_dir_str))
        .and_then(|c| c.max_memory(&mem_limit))
        .and_then(|c| c.with("max_temp_directory_size", "8GiB"))
        .map_err(|e| {
            let _ = fs::remove_dir_all(&temp_dir);
            SqlDriverError::sql(e.to_string())
        })?;
    if read_only {
        cfg = cfg.access_mode(AccessMode::ReadOnly).map_err(|e| {
            let _ = fs::remove_dir_all(&temp_dir);
            SqlDriverError::sql(e.to_string())
        })?;
    }

    let open_target = duckdb_path_str(file_path);
    let conn = Connection::open_with_flags(&open_target, cfg).map_err(|e| {
        let _ = fs::remove_dir_all(&temp_dir);
        classify_open_error(&e)
    })?;

    let real_file = fs::canonicalize(file_path).unwrap_or_else(|_| file_path.to_path_buf());
    let real_temp = fs::canonicalize(&temp_dir).unwrap_or_else(|_| temp_dir.clone());
    let mut allowed_files: Vec<String> = Vec::new();
    for base in [file_path, real_file.as_path()] {
        let s = duckdb_path_str(base);
        for variant in [s.clone(), format!("{s}.wal"), format!("{s}.tmp")] {
            if !allowed_files.contains(&variant) {
                allowed_files.push(variant);
            }
        }
    }
    let mut allowed_dirs: Vec<String> = Vec::new();
    for d in [temp_dir.as_path(), real_temp.as_path()] {
        let s = duckdb_path_str(d);
        if !allowed_dirs.contains(&s) {
            allowed_dirs.push(s);
        }
    }

    let allowed_paths_sql = format!(
        "SET allowed_paths=[{}]",
        allowed_files
            .iter()
            .map(|p| duckdb_literal(p))
            .collect::<Vec<_>>()
            .join(", ")
    );
    let allowed_dirs_sql = format!(
        "SET allowed_directories=[{}]",
        allowed_dirs
            .iter()
            .map(|d| duckdb_literal(d))
            .collect::<Vec<_>>()
            .join(", ")
    );
    let lock_res = conn
        .execute_batch(&allowed_paths_sql)
        .and_then(|()| conn.execute_batch(&allowed_dirs_sql))
        .and_then(|()| conn.execute_batch("SET enable_external_access=false"))
        .and_then(|()| conn.execute_batch("SET lock_configuration=true"));
    if let Err(e) = lock_res {
        drop(conn);
        let _ = fs::remove_dir_all(&temp_dir);
        return Err(SqlDriverError::sql(scrub_err(&e)));
    }

    Ok(LockedDuckdb {
        conn: Mutex::new(Some(conn)),
        temp_dir,
    })
}

fn scrub_err(err: &duckdb::Error) -> String {
    let home = user_home_dir().to_string_lossy().into_owned();
    scrub_duckdb_error(&err.to_string(), &[], Some(&home))
}

fn classify_open_error(err: &duckdb::Error) -> SqlDriverError {
    let msg = scrub_err(err);
    let lower = msg.to_ascii_lowercase();
    if lower.contains("no such file") || lower.contains("does not exist") {
        SqlDriverError::file(msg, "file-missing")
    } else if lower.contains("permission denied") || lower.contains("cannot open file") {
        SqlDriverError::file(msg, "file-unreadable")
    } else if lower.contains("not a valid duckdb") || lower.contains("file is not a") {
        SqlDriverError::file(msg, "file-corrupt")
    } else {
        SqlDriverError::sql(msg)
    }
}

// ------------------------------------------------ Session Pool

/// Fields drop in order: the connection closes before its share of the instance.
struct OpenSession {
    conn: Connection,
    _db: Arc<LockedDuckdb>,
}

/// One saved connection's session. Every statement runs on its own connection, so reads see its
/// transaction, temporary tables and search path.
struct FileSession {
    path: PathBuf,
    read_only: bool,
    db: Weak<LockedDuckdb>,
    interrupt: Arc<InterruptHandle>,
    open: Arc<Mutex<Option<OpenSession>>>,
    /// The result still being read, which holds `open` until it ends.
    stream: Mutex<Option<mpsc::Sender<StreamPull>>>,
}

impl FileSession {
    fn new(path: &Path, read_only: bool, db: Arc<LockedDuckdb>) -> Result<Self, SqlDriverError> {
        let conn = db.clone_conn()?;
        Ok(Self {
            path: path.to_path_buf(),
            read_only,
            db: Arc::downgrade(&db),
            interrupt: conn.interrupt_handle(),
            open: Arc::new(Mutex::new(Some(OpenSession { conn, _db: db }))),
            stream: Mutex::new(None),
        })
    }

    /// Closes the open result once the page being read is delivered, then takes the connection.
    fn lock(&self) -> MutexGuard<'_, Option<OpenSession>> {
        if let Some(stream) = self.stream.lock().expect("duckdb stream mutex").take() {
            let _ = stream.send(StreamPull::Close);
        }
        self.open.lock().expect("duckdb session mutex")
    }

    fn with_conn<T>(
        &self,
        work: impl FnOnce(&Connection) -> Result<T, SqlDriverError>,
    ) -> Result<T, SqlDriverError> {
        match self.lock().as_ref() {
            Some(open) => work(&open.conn),
            None => Err(SqlDriverError::sql(CLOSED_MESSAGE)),
        }
    }

    fn close(&self) {
        self.lock().take();
    }

    fn stop(&self) {
        self.interrupt.interrupt();
        self.close();
    }

    fn stream(&self, sql: &str, control: &RunControl) -> Result<HttpQueryResult, SqlDriverError> {
        let started = Instant::now();
        // Frees the connection; the caller's file lock keeps anyone else from taking it.
        drop(self.lock());
        let lease = CancelLease::arm(control, &self.interrupt);
        control.check()?;

        let (open_tx, open_rx) = mpsc::channel();
        let (pull_tx, pull_rx) = mpsc::channel();
        *self.stream.lock().expect("duckdb stream mutex") = Some(pull_tx.clone());
        let open = Arc::clone(&self.open);
        let sql = sql.to_string();
        thread::spawn(move || {
            let guard = open.lock().expect("duckdb session mutex");
            // Declared after the guard, so a late cancel is disarmed before the next run starts.
            let _lease = lease;
            if let Some(session) = guard.as_ref() {
                serve_stream(&session.conn, &sql, open_tx, pull_rx, &|e| scrub_err(&e));
            }
        });
        let columns = open_rx
            .recv()
            .map_err(|_| SqlDriverError::sql(CLOSED_MESSAGE))?
            .map_err(SqlDriverError::sql)?;
        Ok(HttpQueryResult {
            columns,
            rows: Box::new(FileRows {
                pull: pull_tx,
                page: Vec::new().into_iter(),
                done: false,
            }),
            affected_rows: None,
            execute_ms: started.elapsed().as_secs_f64() * 1000.0,
            streamed: true,
        })
    }
}

/// Lets a cancel interrupt the connection only while its own run is using it.
struct CancelLease(Arc<Mutex<Option<Arc<InterruptHandle>>>>);

impl CancelLease {
    fn arm(control: &RunControl, interrupt: &Arc<InterruptHandle>) -> Self {
        let target = Arc::new(Mutex::new(Some(Arc::clone(interrupt))));
        let armed = Arc::clone(&target);
        control.set_cancel_hook(Box::new(move || {
            if let Some(handle) = armed.lock().expect("duckdb cancel mutex").as_ref() {
                handle.interrupt();
            }
        }));
        Self(target)
    }
}

impl Drop for CancelLease {
    fn drop(&mut self) {
        self.0.lock().expect("duckdb cancel mutex").take();
    }
}

struct FileRows {
    pull: mpsc::Sender<StreamPull>,
    page: std::vec::IntoIter<Value>,
    done: bool,
}

impl Iterator for FileRows {
    type Item = Result<Value, SqlDriverError>;

    fn next(&mut self) -> Option<Self::Item> {
        loop {
            if let Some(row) = self.page.next() {
                return Some(Ok(row));
            }
            if self.done {
                return None;
            }
            let (reply_tx, reply_rx) = mpsc::channel();
            let _ = self.pull.send(StreamPull::Next(reply_tx));
            match reply_rx.recv() {
                Ok(Ok(Some(rows))) => self.page = rows.into_iter(),
                Ok(Ok(None)) => self.done = true,
                Ok(Err(message)) => {
                    self.done = true;
                    return Some(Err(SqlDriverError::sql(message)));
                }
                Err(_) => {
                    self.done = true;
                    return Some(Err(SqlDriverError::sql(PREEMPTED_MESSAGE)));
                }
            }
        }
    }
}

impl Drop for FileRows {
    fn drop(&mut self) {
        let _ = self.pull.send(StreamPull::Close);
    }
}

fn canonical_file_key(path: &Path) -> PathBuf {
    let resolved = fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    PathBuf::from(duckdb_path_str(&resolved))
}

/// The `.duckdb` sessions, one per saved connection.
///
/// Sessions on the same file in the same access mode share one `LockedDuckdb`, matching DuckDB's
/// single-instance-per-file rule on Windows. Every operation holds its file's lock, so a
/// read-write lift can close the file's sessions before it opens the file again.
#[derive(Default)]
pub struct DuckdbFilePool {
    sessions: Mutex<HashMap<String, Arc<FileSession>>>,
    file_locks: Mutex<HashMap<PathBuf, Arc<Mutex<()>>>>,
}

impl DuckdbFilePool {
    fn file_lock(&self, real: &Path) -> Arc<Mutex<()>> {
        let mut map = self.file_locks.lock().expect("duckdb file locks mutex");
        Arc::clone(map.entry(real.to_path_buf()).or_default())
    }

    fn take_sessions(&self, matches: impl Fn(&str, &FileSession) -> bool) -> Vec<Arc<FileSession>> {
        let mut map = self.sessions.lock().expect("duckdb sessions mutex");
        map.extract_if(|id, session| matches(id, session))
            .map(|(_, session)| session)
            .collect()
    }

    fn find_shared_db(&self, real: &Path, read_only: Option<bool>) -> Option<Arc<LockedDuckdb>> {
        let map = self.sessions.lock().expect("duckdb sessions mutex");
        map.values()
            .filter(|s| s.path == real && read_only.is_none_or(|ro| s.read_only == ro))
            .find_map(|s| s.db.upgrade())
    }

    /// The connection's session on `real`. The caller holds that file's lock.
    fn session(
        &self,
        conn_id: &str,
        real: &Path,
        read_only: bool,
    ) -> Result<Arc<FileSession>, SqlDriverError> {
        for stale in self.take_sessions(|id, s| {
            (id == conn_id && s.path != real) || (s.path == real && s.read_only != read_only)
        }) {
            stale.close();
        }
        if let Some(session) = self
            .sessions
            .lock()
            .expect("duckdb sessions mutex")
            .get(conn_id)
        {
            return Ok(Arc::clone(session));
        }
        let db = match self.find_shared_db(real, Some(read_only)) {
            Some(shared) => shared,
            None => Arc::new(open_locked_file(real, read_only)?),
        };
        let session = Arc::new(FileSession::new(real, read_only, db)?);
        self.sessions
            .lock()
            .expect("duckdb sessions mutex")
            .insert(conn_id.to_string(), Arc::clone(&session));
        Ok(session)
    }

    pub fn drop_connection(&self, conn_id: &str) {
        for session in self.take_sessions(|id, _| id == conn_id) {
            session.stop();
        }
    }

    pub fn stop_all(&self) {
        for session in self.take_sessions(|_, _| true) {
            session.stop();
        }
    }

    pub fn test_file(&self, path: &Path, read_only: bool) -> Result<String, SqlDriverError> {
        let real = canonical_file_key(path);
        let flock = self.file_lock(&real);
        let _fg = flock.lock().expect("duckdb file lock");
        // A read-only check can use an instance in either mode.
        let wanted = if read_only { None } else { Some(false) };
        if let Some(existing) = self.find_shared_db(&real, wanted) {
            return query_version(&existing.clone_conn()?);
        }
        for session in self.take_sessions(|_, s| s.path == real) {
            session.close();
        }
        let opened = open_locked_file(&real, read_only)?;
        query_version(&opened.clone_conn()?)
    }

    pub fn run_query(
        &self,
        conn_id: &str,
        path: &Path,
        read_only: bool,
        sql: &str,
        host_read_write: bool,
        control: &RunControl,
    ) -> Result<HttpQueryResult, SqlDriverError> {
        let real = canonical_file_key(path);
        let flock = self.file_lock(&real);
        let _fg = flock.lock().expect("duckdb file lock");
        control.check()?;

        // Confirmed one-shot write on a read-only connection: close the file, run RW, release.
        if read_only && host_read_write {
            for session in self.take_sessions(|_, s| s.path == real) {
                session.close();
            }
            let opened = open_locked_file(&real, false)?;
            let conn = opened.clone_conn()?;
            let _lease = CancelLease::arm(control, &conn.interrupt_handle());
            return execute_duckdb_buffered(&conn, sql, control);
        }

        let session = self.session(conn_id, &real, read_only)?;
        if is_write_sql_statement_on("duckdb", sql) {
            return session.with_conn(|conn| {
                let _lease = CancelLease::arm(control, &session.interrupt);
                execute_duckdb_buffered(conn, sql, control)
            });
        }
        session.stream(sql, control)
    }

    pub fn estimate_rows(
        &self,
        conn_id: &str,
        path: &Path,
        read_only: bool,
        sql: &str,
    ) -> Result<Option<u64>, SqlDriverError> {
        let real = canonical_file_key(path);
        let flock = self.file_lock(&real);
        let _fg = flock.lock().expect("duckdb file lock");
        self.session(conn_id, &real, read_only)?.with_conn(|conn| {
            let plan = query_objects(conn, &format!("EXPLAIN (FORMAT JSON) {sql}"), &[]);
            Ok(plan
                .ok()
                .and_then(|rows| duckdb_explain_row_estimate(&rows)))
        })
    }

    pub fn introspect(
        &self,
        conn_id: &str,
        path: &Path,
        read_only: bool,
        req: &SqlIntrospectRequest,
    ) -> Result<Value, SqlDriverError> {
        let real = canonical_file_key(path);
        let flock = self.file_lock(&real);
        let _fg = flock.lock().expect("duckdb file lock");
        self.session(conn_id, &real, read_only)?
            .with_conn(|conn| introspect_duckdb(conn, req))
    }

    pub fn apply_edits(
        &self,
        conn_id: &str,
        path: &Path,
        stmts: &[RowEditStatement],
        deadline: Instant,
    ) -> Result<usize, SqlEditError> {
        let real = canonical_file_key(path);
        let flock = self.file_lock(&real);
        let _fg = flock.lock().expect("duckdb file lock");
        let failed = |e: SqlDriverError| SqlEditError {
            message: e.message,
            fix: e.fix,
            edit: None,
        };
        let session = self.session(conn_id, &real, false).map_err(failed)?;
        let guard = session.lock();
        let Some(open) = guard.as_ref() else {
            return Err(failed(SqlDriverError::sql(CLOSED_MESSAGE)));
        };
        apply_duckdb_edits(&open.conn, stmts, deadline)
    }
}

fn query_version(conn: &Connection) -> Result<String, SqlDriverError> {
    let raw = conn
        .version()
        .map_err(|e| SqlDriverError::sql(scrub_err(&e)))?;
    let trimmed = raw.trim().trim_start_matches(['v', 'V']);
    Ok(format!("DuckDB {trimmed}"))
}

fn execute_duckdb_buffered(
    conn: &Connection,
    sql: &str,
    control: &RunControl,
) -> Result<HttpQueryResult, SqlDriverError> {
    let started = Instant::now();
    let stmts = split_sql_statements(sql);
    if stmts.is_empty() {
        return Ok(HttpQueryResult {
            columns: Vec::new(),
            rows: Box::new(std::iter::empty()),
            affected_rows: None,
            execute_ms: started.elapsed().as_secs_f64() * 1000.0,
            streamed: false,
        });
    }
    for stmt in &stmts[..stmts.len() - 1] {
        control.check()?;
        conn.execute_batch(stmt)
            .map_err(|e| map_duckdb_run_err(&e, control))?;
    }
    let last = stmts[stmts.len() - 1];
    control.check()?;

    if is_dml_without_returning(last) {
        let mut stmt = conn
            .prepare(last)
            .map_err(|e| map_duckdb_run_err(&e, control))?;
        let changed = stmt
            .execute([])
            .map_err(|e| map_duckdb_run_err(&e, control))?;
        return Ok(HttpQueryResult {
            columns: Vec::new(),
            rows: Box::new(std::iter::empty()),
            affected_rows: Some(changed as u64),
            execute_ms: started.elapsed().as_secs_f64() * 1000.0,
            streamed: false,
        });
    }

    let mut stmt = conn
        .prepare(last)
        .map_err(|e| map_duckdb_run_err(&e, control))?;
    let mut stream = stmt
        .stream_arrow([])
        .map_err(|e| map_duckdb_run_err(&e, control))?;
    let columns = columns_from_schema(&stream.get_schema());
    let mut all_rows: Vec<Result<Value, SqlDriverError>> = Vec::new();
    for batch_res in stream.by_ref() {
        control.check()?;
        let batch = batch_res.map_err(|e| map_duckdb_run_err(&e, control))?;
        for r in 0..batch.num_rows() {
            all_rows.push(Ok(batch_row_to_json(&batch, r)));
        }
    }
    Ok(HttpQueryResult {
        columns,
        rows: Box::new(all_rows.into_iter()),
        affected_rows: None,
        execute_ms: started.elapsed().as_secs_f64() * 1000.0,
        streamed: false,
    })
}

fn map_duckdb_run_err(err: &duckdb::Error, control: &RunControl) -> SqlDriverError {
    if control.check().is_err() {
        return SqlDriverError::cancelled("Query cancelled");
    }
    let msg = scrub_err(err);
    if msg.to_ascii_lowercase().contains("interrupt") {
        SqlDriverError::cancelled("Query cancelled")
    } else {
        SqlDriverError::sql(msg)
    }
}

fn is_dml_without_returning(sql: &str) -> bool {
    let trimmed = sql.trim();
    let upper = trimmed.to_ascii_uppercase();
    let starts_dml = upper.starts_with("INSERT")
        || upper.starts_with("UPDATE")
        || upper.starts_with("DELETE")
        || upper.starts_with("MERGE");
    starts_dml && !upper.contains("RETURNING")
}

fn query_objects(
    conn: &Connection,
    sql: &str,
    params: &[&str],
) -> Result<Vec<Value>, SqlDriverError> {
    let mut stmt = conn
        .prepare(sql)
        .map_err(|e| SqlDriverError::sql(scrub_err(&e)))?;
    let mut stream = stmt
        .stream_arrow(params_from_iter(params.iter().copied()))
        .map_err(|e| SqlDriverError::sql(scrub_err(&e)))?;
    let mut out = Vec::new();
    for batch_res in stream.by_ref() {
        let batch = batch_res.map_err(|e| SqlDriverError::sql(scrub_err(&e)))?;
        for r in 0..batch.num_rows() {
            out.push(batch_row_to_json_untruncated(&batch, r));
        }
    }
    Ok(out)
}

// ------------------------------------------------ EXPLAIN & Introspection

fn duckdb_explain_row_estimate(rows: &[Value]) -> Option<u64> {
    for row in rows {
        let raw = row
            .get("explain_value")
            .and_then(Value::as_str)
            .or_else(|| {
                row.as_object()
                    .and_then(|m| m.values().nth(1))
                    .and_then(Value::as_str)
            });
        let Some(raw) = raw else { continue };
        let Ok(parsed) = serde_json::from_str::<Value>(raw) else {
            continue;
        };
        if let Some(est) = find_cardinality(&parsed, true) {
            return Some(est);
        }
    }
    None
}

fn find_cardinality(node: &Value, is_root: bool) -> Option<u64> {
    if let Some(arr) = node.as_array() {
        for item in arr {
            if let Some(found) = find_cardinality(item, is_root) {
                return Some(found);
            }
        }
        return None;
    }
    let obj = node.as_object()?;
    let op_name = obj
        .get("name")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_ascii_uppercase();
    let is_modify_root = is_root
        && (op_name.starts_with("INSERT")
            || op_name.starts_with("UPDATE")
            || op_name.starts_with("DELETE"));
    if !is_modify_root
        && let Some(extra) = obj.get("extra_info").and_then(Value::as_object)
        && let Some(raw) = extra.get("Estimated Cardinality")
    {
        if let Some(n) = raw.as_u64() {
            return Some(n);
        }
        if let Some(f) = raw.as_f64()
            && f.is_finite()
            && f >= 0.0
        {
            return Some(f as u64);
        }
        if let Some(s) = raw.as_str()
            && let Ok(f) = s.trim().parse::<f64>()
            && f.is_finite()
            && f >= 0.0
        {
            return Some(f as u64);
        }
    }
    obj.get("children").and_then(|c| find_cardinality(c, false))
}

fn value_to_u64(v: Option<&Value>) -> Option<u64> {
    let v = v?;
    if let Some(n) = v.as_u64() {
        return Some(n);
    }
    if let Some(n) = v.as_i64()
        && n >= 0
    {
        return Some(n as u64);
    }
    if let Some(s) = v.as_str() {
        return s.trim().parse::<u64>().ok();
    }
    None
}

fn value_to_string_array(v: Option<&Value>) -> Vec<String> {
    let Some(v) = v else { return Vec::new() };
    if let Some(arr) = v.as_array() {
        return arr
            .iter()
            .filter_map(|item| match item {
                Value::String(s) => Some(s.clone()),
                Value::Null => None,
                other => Some(other.to_string()),
            })
            .collect();
    }
    if let Some(s) = v.as_str() {
        let trimmed = s.trim();
        if trimmed.starts_with('[') && trimmed.ends_with(']') {
            let body = trimmed[1..trimmed.len() - 1].trim();
            if body.is_empty() {
                return Vec::new();
            }
            return body
                .split(',')
                .map(|part| part.trim().trim_matches(['\'', '"']).to_string())
                .filter(|s| !s.is_empty())
                .collect();
        }
    }
    Vec::new()
}

fn introspect_duckdb(
    conn: &Connection,
    req: &SqlIntrospectRequest,
) -> Result<Value, SqlDriverError> {
    match req {
        SqlIntrospectRequest::Schemas => {
            let sql = format!(
                "WITH counts AS (
                   SELECT schema_name AS name, COUNT(*) AS objects FROM (
                     SELECT schema_name FROM duckdb_tables() WHERE {EXCLUDED_DATABASES} AND internal = false AND temporary = false
                     UNION ALL
                     SELECT schema_name FROM duckdb_views() WHERE {EXCLUDED_DATABASES} AND internal = false AND temporary = false
                     UNION ALL
                     SELECT schema_name FROM duckdb_sequences() WHERE {EXCLUDED_DATABASES} AND temporary = false
                   ) GROUP BY schema_name
                 )
                 SELECT s.schema_name AS name, COALESCE(c.objects, 0) AS objects
                 FROM duckdb_schemas() s
                 LEFT JOIN counts c ON c.name = s.schema_name
                 WHERE s.{EXCLUDED_DATABASES} AND s.{EXCLUDED_SCHEMAS} AND (s.internal = false OR s.schema_name = 'main')
                 ORDER BY s.schema_name = 'main' DESC, s.schema_name
                 LIMIT {}",
                MAX_INTROSPECT_OBJECTS + 1
            );
            let rows = query_objects(conn, &sql, &[])?;
            let truncated = rows.len() > MAX_INTROSPECT_OBJECTS;
            let schemas: Vec<Value> = rows
                .into_iter()
                .take(MAX_INTROSPECT_OBJECTS)
                .map(|r| {
                    json!({
                        "name": r["name"].as_str().unwrap_or(""),
                        "objects": value_to_u64(r.get("objects")).unwrap_or(0),
                    })
                })
                .collect();
            let mut out = json!({ "schemas": schemas });
            if truncated {
                out["truncated"] = Value::Bool(true);
            }
            Ok(out)
        }
        SqlIntrospectRequest::Objects { schema } => {
            let sql = format!(
                "SELECT * FROM (
                   SELECT 'table' AS kind, table_name AS name, estimated_size AS rows
                   FROM duckdb_tables()
                   WHERE {EXCLUDED_DATABASES} AND internal = false AND temporary = false AND schema_name = ?
                   UNION ALL
                   SELECT 'view' AS kind, view_name AS name, NULL AS rows
                   FROM duckdb_views()
                   WHERE {EXCLUDED_DATABASES} AND internal = false AND temporary = false AND schema_name = ?
                   UNION ALL
                   SELECT 'sequence' AS kind, sequence_name AS name, NULL AS rows
                   FROM duckdb_sequences()
                   WHERE {EXCLUDED_DATABASES} AND temporary = false AND schema_name = ?
                 ) objects
                 ORDER BY kind, name
                 LIMIT {}",
                MAX_INTROSPECT_OBJECTS + 1
            );
            let rows = query_objects(conn, &sql, &[schema, schema, schema])?;
            let truncated = rows.len() > MAX_INTROSPECT_OBJECTS;
            let objects: Vec<Value> = rows
                .into_iter()
                .take(MAX_INTROSPECT_OBJECTS)
                .map(|r| {
                    let mut item = json!({
                        "kind": r["kind"].as_str().unwrap_or("table"),
                        "name": r["name"].as_str().unwrap_or(""),
                    });
                    if let Some(est) = value_to_u64(r.get("rows")) {
                        item["rowEstimate"] = json!(est);
                    }
                    item
                })
                .collect();
            Ok(json!({ "objects": objects, "truncated": truncated }))
        }
        SqlIntrospectRequest::Columns { schema } => {
            let sql = format!(
                "SELECT table_name AS tbl, column_name AS name, data_type AS type
                 FROM duckdb_columns()
                 WHERE {EXCLUDED_DATABASES} AND internal = false AND schema_name = ?
                 ORDER BY table_name, column_index
                 LIMIT {}",
                MAX_INTROSPECT_COLUMNS + 1
            );
            let rows = query_objects(conn, &sql, &[schema])?;
            let truncated = rows.len() > MAX_INTROSPECT_COLUMNS;
            let columns: Vec<Value> = rows
                .into_iter()
                .take(MAX_INTROSPECT_COLUMNS)
                .map(|r| {
                    json!({
                        "table": r["tbl"].as_str().unwrap_or(""),
                        "name": r["name"].as_str().unwrap_or(""),
                        "type": r["type"].as_str().unwrap_or("VARCHAR"),
                    })
                })
                .collect();
            Ok(json!({ "columns": columns, "truncated": truncated }))
        }
        SqlIntrospectRequest::Detail {
            schema, name, kind, ..
        } => {
            if kind == "sequence" {
                let seq_sql = format!(
                    "SELECT sql FROM duckdb_sequences() WHERE {EXCLUDED_DATABASES} AND schema_name = ? AND sequence_name = ?"
                );
                let seq_rows = query_objects(conn, &seq_sql, &[schema, name])?;
                let mut detail = json!({
                    "kind": kind,
                    "schema": schema,
                    "name": name,
                    "columns": [],
                    "indexes": [],
                });
                if let Some(ddl) = seq_rows.first().and_then(|r| r["sql"].as_str()) {
                    detail["ddl"] = Value::String(ddl.to_string());
                }
                return Ok(json!({ "detail": detail }));
            }

            let meta_sql = if kind == "view" {
                format!(
                    "SELECT sql, NULL AS estimated_size FROM duckdb_views() WHERE {EXCLUDED_DATABASES} AND schema_name = ? AND view_name = ?"
                )
            } else {
                format!(
                    "SELECT sql, estimated_size FROM duckdb_tables() WHERE {EXCLUDED_DATABASES} AND schema_name = ? AND table_name = ?"
                )
            };
            let meta_rows = query_objects(conn, &meta_sql, &[schema, name])?;

            let col_sql = format!(
                "SELECT column_name AS name, data_type AS type, is_nullable AS nullable, column_default AS dflt
                 FROM duckdb_columns()
                 WHERE {EXCLUDED_DATABASES} AND internal = false AND schema_name = ? AND table_name = ?
                 ORDER BY column_index"
            );
            let col_rows = query_objects(conn, &col_sql, &[schema, name])?;

            let con_sql = format!(
                "SELECT constraint_type, constraint_name, constraint_column_names, referenced_table, referenced_column_names
                 FROM duckdb_constraints()
                 WHERE {EXCLUDED_DATABASES} AND schema_name = ? AND table_name = ?
                 ORDER BY constraint_index"
            );
            let con_rows = query_objects(conn, &con_sql, &[schema, name]).unwrap_or_default();

            let idx_sql = format!(
                "SELECT index_name AS name, is_unique AS uniq, is_primary AS prim, expressions
                 FROM duckdb_indexes()
                 WHERE {EXCLUDED_DATABASES} AND schema_name = ? AND table_name = ?
                 ORDER BY index_name"
            );
            let idx_rows = query_objects(conn, &idx_sql, &[schema, name]).unwrap_or_default();

            let mut primary_cols: HashSet<String> = HashSet::new();
            let mut references: HashMap<String, Value> = HashMap::new();
            let mut indexes: Vec<Value> = Vec::new();
            let mut index_names: HashSet<String> = HashSet::new();

            for row in &con_rows {
                let ctype = row["constraint_type"].as_str().unwrap_or("");
                let cols = value_to_string_array(row.get("constraint_column_names"));
                match ctype {
                    "PRIMARY KEY" => {
                        for c in &cols {
                            primary_cols.insert(c.clone());
                        }
                        if !cols.is_empty() {
                            let idx_name = row["constraint_name"]
                                .as_str()
                                .map(str::to_string)
                                .unwrap_or_else(|| format!("{name}_pkey"));
                            index_names.insert(idx_name.clone());
                            indexes.push(json!({
                                "name": idx_name,
                                "columns": cols,
                                "unique": true,
                                "primary": true,
                            }));
                        }
                    }
                    "UNIQUE" if !cols.is_empty() => {
                        let idx_name = row["constraint_name"]
                            .as_str()
                            .map(str::to_string)
                            .unwrap_or_else(|| format!("{name}_{}_key", cols.join("_")));
                        index_names.insert(idx_name.clone());
                        indexes.push(json!({
                            "name": idx_name,
                            "columns": cols,
                            "unique": true,
                            "primary": false,
                        }));
                    }
                    "FOREIGN KEY" if cols.len() == 1 => {
                        if let Some(ref_table) = row["referenced_table"].as_str()
                            && !ref_table.is_empty()
                        {
                            let ref_cols =
                                value_to_string_array(row.get("referenced_column_names"));
                            references.insert(
                                cols[0].clone(),
                                json!({
                                    "schema": schema,
                                    "table": ref_table,
                                    "column": ref_cols.first().cloned().unwrap_or_default(),
                                }),
                            );
                        }
                    }
                    _ => {}
                }
            }

            for row in &idx_rows {
                let idx_name = row["name"].as_str().unwrap_or("").to_string();
                if idx_name.is_empty() || index_names.contains(&idx_name) {
                    continue;
                }
                index_names.insert(idx_name.clone());
                indexes.push(json!({
                    "name": idx_name,
                    "columns": value_to_string_array(row.get("expressions")),
                    "unique": row["uniq"].as_bool().unwrap_or(false),
                    "primary": row["prim"].as_bool().unwrap_or(false),
                }));
            }

            let columns: Vec<Value> = col_rows
                .into_iter()
                .map(|r| {
                    let cname = r["name"].as_str().unwrap_or("").to_string();
                    let nullable_raw = match r.get("nullable") {
                        Some(Value::Bool(b)) => *b,
                        Some(Value::String(s)) => s.eq_ignore_ascii_case("yes") || s == "true",
                        Some(Value::Number(n)) => n.as_i64() == Some(1),
                        _ => false,
                    };
                    let is_pk = primary_cols.contains(&cname);
                    let mut col = json!({
                        "name": cname,
                        "type": r["type"].as_str().unwrap_or("VARCHAR"),
                        "nullable": nullable_raw && !is_pk,
                    });
                    if let Some(dflt) = r.get("dflt").filter(|v| !v.is_null()) {
                        col["default"] = Value::String(match dflt {
                            Value::String(s) => s.clone(),
                            other => other.to_string(),
                        });
                    }
                    if is_pk {
                        col["primaryKey"] = Value::Bool(true);
                    }
                    if let Some(fk) = references.get(&cname) {
                        col["references"] = fk.clone();
                    }
                    col
                })
                .collect();

            let mut detail = json!({
                "kind": kind,
                "schema": schema,
                "name": name,
                "columns": columns,
                "indexes": indexes,
            });
            if let Some(meta) = meta_rows.first() {
                if let Some(est) = value_to_u64(meta.get("estimated_size")) {
                    detail["rowEstimate"] = json!(est);
                }
                if let Some(ddl) = meta["sql"].as_str()
                    && !ddl.is_empty()
                {
                    detail["ddl"] = Value::String(ddl.to_string());
                }
            }
            Ok(json!({ "detail": detail }))
        }
    }
}

// ------------------------------------------------ Transactional row edits

fn apply_duckdb_edits(
    conn: &Connection,
    stmts: &[RowEditStatement],
    deadline: Instant,
) -> Result<usize, SqlEditError> {
    if Instant::now() >= deadline {
        return Err(RowEditFailure::TooSlow.into());
    }
    conn.execute_batch("BEGIN TRANSACTION")
        .map_err(|e| SqlEditError {
            message: scrub_err(&e),
            fix: None,
            edit: None,
        })?;

    for (idx, stmt_spec) in stmts.iter().enumerate() {
        if Instant::now() >= deadline {
            let _ = conn.execute_batch("ROLLBACK");
            return Err(RowEditFailure::TooSlow.into());
        }
        let mut prepared = match conn.prepare(&stmt_spec.sql) {
            Ok(p) => p,
            Err(e) => {
                let _ = conn.execute_batch("ROLLBACK");
                return Err(SqlEditError {
                    message: scrub_err(&e),
                    fix: None,
                    edit: None,
                });
            }
        };
        let params: Vec<duckdb::types::Value> = stmt_spec
            .params
            .iter()
            .map(|p| match p {
                Some(s) => duckdb::types::Value::Text(s.clone()),
                None => duckdb::types::Value::Null,
            })
            .collect();
        let touched = match prepared.execute(params_from_iter(params.iter())) {
            Ok(n) => n as u64,
            Err(e) => {
                let _ = conn.execute_batch("ROLLBACK");
                return Err(SqlEditError {
                    message: scrub_err(&e),
                    fix: None,
                    edit: None,
                });
            }
        };
        if touched != 1 {
            let _ = conn.execute_batch("ROLLBACK");
            return Err(RowEditFailure::Conflict {
                change: idx + 1,
                touched,
            }
            .into());
        }
    }

    if Instant::now() >= deadline {
        let _ = conn.execute_batch("ROLLBACK");
        return Err(RowEditFailure::TooSlow.into());
    }
    conn.execute_batch("COMMIT").map_err(|e| {
        let _ = conn.execute_batch("ROLLBACK");
        SqlEditError {
            message: scrub_err(&e),
            fix: None,
            edit: None,
        }
    })?;
    Ok(stmts.len())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    #[test]
    fn file_duckdb_tests_queries_estimates_introspects_edits_and_locks_external_access() {
        let root = std::env::temp_dir().join(format!("lingua-duckfile-{}", generate_uuid_v4()));
        fs::create_dir_all(&root).unwrap();
        let db_path = root.join("demo.duckdb");
        let sibling_csv = root.join("secret.csv");
        fs::write(&sibling_csv, "k\n1\n").unwrap();

        {
            let seed = Connection::open(&db_path).unwrap();
            seed.execute_batch(
                "CREATE TABLE orders (id INTEGER PRIMARY KEY, customer VARCHAR NOT NULL, total DECIMAL(10,2));
                 INSERT INTO orders VALUES (1, 'Acme', 120.50), (2, 'Norte', 89.00);",
            )
            .unwrap();
        }

        let pool = DuckdbFilePool::default();
        let ver = pool.test_file(&db_path, true).unwrap();
        assert!(ver.starts_with("DuckDB "), "{ver}");

        // Read query on read-only connection.
        let control = RunControl::new("c1");
        let res = pool
            .run_query(
                "c1",
                &db_path,
                true,
                "SELECT id, customer, total FROM orders ORDER BY id",
                false,
                &control,
            )
            .unwrap();
        let rows: Vec<Value> = res.rows.map(|r| r.unwrap()).collect();
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0]["customer"], "Acme");
        assert_eq!(rows[0]["total"], "120.50");

        // External file outside allowed_paths is blocked.
        let ext_err = pool
            .run_query(
                "c1",
                &db_path,
                true,
                &format!(
                    "SELECT * FROM read_csv({})",
                    duckdb_literal(&sibling_csv.to_string_lossy())
                ),
                false,
                &RunControl::new("c1"),
            )
            .err()
            .unwrap();
        assert!(
            ext_err.message.to_ascii_lowercase().contains("permission")
                || ext_err.message.to_ascii_lowercase().contains("external")
                || ext_err.message.to_ascii_lowercase().contains("allowed"),
            "{}",
            ext_err.message
        );

        // Confirmed write on read-only connection lifts to RW cleanly.
        let write_res = pool
            .run_query(
                "c1",
                &db_path,
                true,
                "INSERT INTO orders VALUES (3, 'Solis', 45.00)",
                true,
                &RunControl::new("c1"),
            )
            .unwrap();
        assert_eq!(write_res.affected_rows, Some(1));

        // Introspect schemas, objects, and detail with PK.
        let schemas = pool
            .introspect("c1", &db_path, true, &SqlIntrospectRequest::Schemas)
            .unwrap();
        assert_eq!(schemas["schemas"][0]["name"], "main");
        let detail = pool
            .introspect(
                "c1",
                &db_path,
                true,
                &SqlIntrospectRequest::Detail {
                    schema: "main".into(),
                    name: "orders".into(),
                    kind: "table".into(),
                    signature: None,
                },
            )
            .unwrap();
        assert_eq!(detail["detail"]["columns"][0]["primaryKey"], true);

        // Estimate rows (on a writable connection, since DuckDB rejects planning DML in READ_ONLY mode).
        let est = pool
            .estimate_rows("c1", &db_path, false, "DELETE FROM orders")
            .unwrap();
        assert_eq!(est, Some(3));

        // Transactional row edit succeeds and conflict rolls back.
        let ok_edit = pool
            .apply_edits(
                "c1",
                &db_path,
                &[RowEditStatement {
                    sql: "UPDATE \"main\".\"orders\" SET \"customer\" = ? WHERE \"id\" = ?".into(),
                    params: vec![Some("Acme Corp".into()), Some("1".into())],
                }],
                Instant::now() + Duration::from_secs(10),
            )
            .unwrap();
        assert_eq!(ok_edit, 1);

        let conflict = pool
            .apply_edits(
                "c1",
                &db_path,
                &[RowEditStatement {
                    sql: "UPDATE \"main\".\"orders\" SET \"customer\" = ? WHERE \"id\" = ?".into(),
                    params: vec![Some("Nobody".into()), Some("999".into())],
                }],
                Instant::now() + Duration::from_secs(10),
            )
            .unwrap_err();
        assert!(matches!(
            conflict.edit,
            Some(RowEditFailure::Conflict { .. })
        ));

        // Sibling connection IDs and test_file reuse the active LockedDuckdb instance
        // without triggering a second OS file open (required on Windows).
        let ver_while_open = pool.test_file(&db_path, false).unwrap();
        assert!(ver_while_open.starts_with("DuckDB "));
        let sibling_res = pool
            .run_query(
                "c1#remote",
                &db_path,
                false,
                "SELECT customer FROM orders WHERE id = 1",
                false,
                &RunControl::new("c1#remote"),
            )
            .unwrap();
        let sibling_rows: Vec<Value> = sibling_res.rows.map(Result::unwrap).collect();
        assert_eq!(sibling_rows[0]["customer"], "Acme Corp");

        pool.stop_all();
        let _ = fs::remove_dir_all(&root);
    }

    fn seeded_db(label: &str, seed_sql: &str) -> (PathBuf, PathBuf) {
        let root = std::env::temp_dir().join(format!("lingua-{label}-{}", generate_uuid_v4()));
        fs::create_dir_all(&root).unwrap();
        let db_path = root.join("demo.duckdb");
        Connection::open(&db_path)
            .unwrap()
            .execute_batch(seed_sql)
            .unwrap();
        (root, db_path)
    }

    fn rows_of(pool: &DuckdbFilePool, path: &Path, sql: &str) -> Vec<Value> {
        pool.run_query("c1", path, false, sql, false, &RunControl::new("c1"))
            .unwrap_or_else(|e| panic!("{sql}: {}", e.message))
            .rows
            .map(|r| r.unwrap_or_else(|e| panic!("{sql}: {}", e.message)))
            .collect()
    }

    #[test]
    fn reads_see_the_temp_tables_schema_and_open_transaction_of_their_session() {
        let (root, db_path) = seeded_db(
            "duckdb-session",
            "CREATE TABLE orders (id INTEGER); INSERT INTO orders VALUES (1);
             CREATE SCHEMA sales; CREATE TABLE sales.regions AS SELECT 'north' AS region;",
        );
        let pool = DuckdbFilePool::default();

        rows_of(&pool, &db_path, "CREATE TEMP TABLE picks AS SELECT 7 AS n");
        assert_eq!(rows_of(&pool, &db_path, "SELECT n FROM picks")[0]["n"], 7);

        rows_of(&pool, &db_path, "USE sales");
        assert_eq!(
            rows_of(&pool, &db_path, "SELECT region FROM regions")[0]["region"],
            "north"
        );

        rows_of(&pool, &db_path, "BEGIN");
        rows_of(&pool, &db_path, "INSERT INTO main.orders VALUES (2)");
        let count = "SELECT count(*)::INTEGER AS n FROM main.orders";
        assert_eq!(rows_of(&pool, &db_path, count)[0]["n"], 2);
        rows_of(&pool, &db_path, "ROLLBACK");
        assert_eq!(rows_of(&pool, &db_path, count)[0]["n"], 1);

        pool.stop_all();
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn a_read_write_lift_closes_results_still_open_on_the_file() {
        let (root, db_path) = seeded_db(
            "duckdb-lift",
            "CREATE TABLE big AS SELECT i FROM range(500000) t(i);",
        );
        let pool = DuckdbFilePool::default();
        let mut open = pool
            .run_query(
                "c1",
                &db_path,
                true,
                "SELECT i FROM big",
                false,
                &RunControl::new("c1"),
            )
            .unwrap();
        assert!(open.rows.next().unwrap().is_ok());

        let lifted = pool
            .run_query(
                "c2",
                &db_path,
                true,
                "INSERT INTO big VALUES (-1)",
                true,
                &RunControl::new("c2"),
            )
            .unwrap();
        assert_eq!(lifted.affected_rows, Some(1));

        let failure = open.rows.find_map(Result::err).expect("closed result");
        assert!(
            failure.message.contains("closed by another operation"),
            "{}",
            failure.message
        );

        pool.stop_all();
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn a_cancel_stops_its_own_run_and_never_the_next_one_on_the_connection() {
        let (root, db_path) = seeded_db("duckdb-cancel", "CREATE TABLE t AS SELECT 1 AS n;");
        let slow =
            "SELECT count(*) AS n FROM range(3000000) a(i), range(1000) b(j) WHERE (i * j) % 7 = 3";
        let pool = DuckdbFilePool::default();
        let run = |sql: &str, control: &RunControl| {
            pool.run_query("c1", &db_path, false, sql, false, control)?
                .rows
                .collect::<Result<Vec<Value>, _>>()
        };

        let paged = RunControl::new("c1");
        let _open = pool
            .run_query(
                "c1",
                &db_path,
                false,
                "SELECT i FROM range(500000) t(i)",
                false,
                &paged,
            )
            .unwrap();
        let next = RunControl::new("c1");
        thread::scope(|scope| {
            let running = scope.spawn(|| run(slow, &next));
            thread::sleep(Duration::from_millis(300));
            paged.cancel();
            thread::sleep(Duration::from_millis(300));
            assert!(!running.is_finished(), "a stale cancel ended the next run");
            next.cancel();
            assert!(running.join().unwrap().is_err());
        });
        assert_eq!(
            run("SELECT n FROM t", &RunControl::new("c1")).unwrap()[0]["n"],
            1
        );

        pool.stop_all();
        let _ = fs::remove_dir_all(&root);
    }
}
