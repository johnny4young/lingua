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
use std::sync::{Arc, Mutex, MutexGuard, TryLockError, Weak, mpsc};
use std::thread;
use std::time::{Duration, Instant};

use duckdb::arrow::array::{Array, Int64Array};
use duckdb::arrow::record_batch::RecordBatch;
use duckdb::{AccessMode, Config, Connection, InterruptHandle, params_from_iter};
use serde_json::{Value, json};

use crate::fs_permissions::user_home_dir;
use crate::ipc::generate_uuid_v4;
use crate::sql_duckdb_common::{
    ResultStatement, StreamPull, batch_row_to_json_untruncated, creates_temporary, duckdb_literal,
    duckdb_path_str, finish_within, leading_word, returns_no_rows, scrub_duckdb_error, serve_rows,
    spawn_sql_thread, split_sql_statements,
};
use crate::sql_engine::{
    MAX_INTROSPECT_COLUMNS, MAX_INTROSPECT_OBJECTS, RowEditFailure, RowEditStatement, RunControl,
    SqlDriverError, SqlEditError, SqlIntrospectRequest, is_write_sql_statement_on,
};
use crate::sql_http::HttpQueryResult;

const EXCLUDED_DATABASES: &str = "database_name NOT IN ('system', 'temp')";
const EXCLUDED_SCHEMAS: &str = "schema_name NOT IN ('information_schema', 'pg_catalog')";
const CLOSED_MESSAGE: &str = "The DuckDB connection is closed.";
const BUSY_MESSAGE: &str =
    "This database file is busy with another statement. Try again when it ends.";
const OTHER_MODE_MESSAGE: &str = "This has to open the database file again in another access mode, and a session still has an open transaction, a changed schema, an attached database, or temporary tables, variables or other session objects that closing it would lose. End that work, then run this again.";
const PREEMPTED_MESSAGE: &str =
    "This result was closed by another operation on the same DuckDB connection.";

/// How a connection finds the tables a statement names.
const NAME_CONTEXT_SQL: &str = "SELECT current_database() AS db, current_schema() AS schema, \
    current_setting('search_path') AS path";
/// Whether closing a connection loses something the person made. PIVOT leaves its own types
/// behind, and this query is one of the prepared statements.
const HOLDS_OBJECTS_SQL: &str = "SELECT current_schema() <> 'main' \
    OR contains(current_setting('search_path'), ',') \
    OR EXISTS (SELECT 1 FROM duckdb_tables() WHERE temporary) \
    OR EXISTS (SELECT 1 FROM duckdb_views() WHERE temporary AND NOT internal) \
    OR EXISTS (SELECT 1 FROM duckdb_sequences() WHERE temporary) \
    OR EXISTS (SELECT 1 FROM duckdb_functions() WHERE database_name = 'temp' AND NOT internal) \
    OR EXISTS (SELECT 1 FROM duckdb_types() WHERE database_name = 'temp' AND NOT internal \
        AND NOT starts_with(type_name, '__pivot_enum_')) \
    OR EXISTS (SELECT 1 FROM duckdb_variables()) \
    OR (SELECT count(*) FROM duckdb_prepared_statements()) > 1 AS holds";
/// The databases attached beside the file. They belong to the instance, not to one connection.
const ATTACHED_SQL: &str =
    "SELECT count(*) > 1 AS holds FROM duckdb_databases() WHERE NOT internal";
const POLL: Duration = Duration::from_millis(20);
/// How long work that no run can cancel waits for the file to be free.
const FILE_WAIT: Duration = Duration::from_secs(if cfg!(test) { 3 } else { 30 });
/// How long closing a connection waits for a statement that ignores its interrupt.
const CLOSE_WAIT: Duration = Duration::from_secs(3);

struct LockedDuckdb {
    conn: Mutex<Option<Connection>>,
    temp_dir: PathBuf,
    /// Dropped last, so a `Weak` to it expires only when the file is closed.
    alive: Arc<()>,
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

/// Spilled rows are as private as the database, and the temp folder can be shared.
fn create_private_dir(path: &Path) -> std::io::Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        fs::DirBuilder::new().mode(0o700).create(path)
    }
    #[cfg(not(unix))]
    fs::create_dir(path)
}

fn open_locked_file(file_path: &Path, read_only: bool) -> Result<LockedDuckdb, SqlDriverError> {
    if !file_path.exists() {
        return Err(SqlDriverError::file(
            format!("Database file not found: {}", file_path.display()),
            "file-missing",
        ));
    }
    let temp_dir = std::env::temp_dir().join(format!("lingua-duckdb-file-{}", generate_uuid_v4()));
    create_private_dir(&temp_dir)
        .map_err(|e| SqlDriverError::file(e.to_string(), "file-unreadable"))?;

    let temp_dir_str = duckdb_path_str(&temp_dir);
    let mut cfg = Config::default()
        .enable_autoload_extension(false)
        .and_then(|c| c.with("allow_persistent_secrets", "false"))
        .and_then(|c| c.with("temp_directory", &temp_dir_str))
        .and_then(|c| c.max_memory("25%"))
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
        alive: Arc::new(()),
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

impl OpenSession {
    fn new(db: Arc<LockedDuckdb>) -> Result<Self, SqlDriverError> {
        Ok(Self {
            conn: db.clone_conn()?,
            _db: db,
        })
    }
}

/// What is known of a session since its last statement that could change it.
#[derive(Default)]
struct SessionState {
    in_transaction: bool,
    holds_objects: bool,
    names: Option<Value>,
}

/// One saved connection's session. Every statement runs on its own connection, so reads see its
/// transaction, temporary tables and search path.
struct FileSession {
    path: PathBuf,
    interrupt: Arc<InterruptHandle>,
    open: Mutex<Option<OpenSession>>,
    state: Mutex<SessionState>,
    /// The result still being read, which holds `open` until it ends.
    stream: Mutex<Option<mpsc::Sender<StreamPull>>>,
}

enum Outcome {
    Rows { columns: Vec<Value>, read_all: bool },
    Done { affected: Option<u64> },
}

struct Answer {
    result: Result<Outcome, String>,
    /// Earlier statements of the script are committed, so a stop leaves them behind.
    saved_some: bool,
}

struct Script {
    sql: String,
    writes: bool,
    /// Reads every row at once, so the connection is free when the run answers.
    read_all: bool,
}

impl FileSession {
    fn new(path: &Path, db: Arc<LockedDuckdb>) -> Result<Self, SqlDriverError> {
        let open = OpenSession::new(db)?;
        Ok(Self {
            path: path.to_path_buf(),
            interrupt: open.conn.interrupt_handle(),
            open: Mutex::new(Some(open)),
            state: Mutex::default(),
            stream: Mutex::new(None),
        })
    }

    fn state(&self) -> MutexGuard<'_, SessionState> {
        self.state.lock().expect("duckdb state mutex")
    }

    fn holds_work(&self) -> bool {
        let state = self.state();
        state.in_transaction || state.holds_objects
    }

    /// Closes the open result once the page being read is delivered. None while a statement runs.
    fn try_lock(&self) -> Option<MutexGuard<'_, Option<OpenSession>>> {
        self.close_result(|| true);
        self.try_open()
    }

    /// Asks under the stream's lock, so a caller that leaves cannot close a later run's result.
    fn close_result(&self, still_wanted: impl Fn() -> bool) -> bool {
        let mut stream = self.stream.lock().expect("duckdb stream mutex");
        if !still_wanted() {
            return false;
        }
        if let Some(stream) = stream.take() {
            let _ = stream.send(StreamPull::Close);
        }
        true
    }

    fn try_open(&self) -> Option<MutexGuard<'_, Option<OpenSession>>> {
        match self.open.try_lock() {
            Ok(guard) => Some(guard),
            Err(TryLockError::WouldBlock) => None,
            Err(TryLockError::Poisoned(poisoned)) => Some(poisoned.into_inner()),
        }
    }

    /// Ends what the session runs and closes it, however long that takes.
    fn stop(&self) {
        loop {
            self.interrupt.interrupt();
            if let Some(mut open) = self.try_lock() {
                open.take();
                return;
            }
            thread::sleep(POLL);
        }
    }

    fn note_state(&self, conn: &Connection) {
        // Each autocommitted statement gets a new id; an aborted transaction gets an error.
        let transaction = || query_objects(conn, "SELECT txid_current() AS id", &[]).ok();
        let in_transaction = transaction().is_none_or(|id| transaction() == Some(id));
        // An aborted transaction answers nothing; what was known before it still holds.
        let holds_objects = holds(conn, HOLDS_OBJECTS_SQL);
        let names = query_objects(conn, NAME_CONTEXT_SQL, &[])
            .ok()
            .and_then(|rows| rows.into_iter().next());
        let mut state = self.state();
        state.in_transaction = in_transaction;
        state.holds_objects = holds_objects.unwrap_or(state.holds_objects);
        state.names = names.or(state.names.take());
    }

    /// Runs the script on the session's connection. None when the session was closed first.
    fn run(
        self: &Arc<Self>,
        script: Script,
        control: &RunControl,
    ) -> Result<Option<HttpQueryResult>, SqlDriverError> {
        let writes = script.writes;
        let (ready_tx, ready_rx) = mpsc::channel();
        let (go_tx, go_rx) = mpsc::channel();
        let (answer_tx, answer_rx) = mpsc::channel();
        let (pull_tx, pull_rx) = mpsc::channel();
        let session = Arc::clone(self);
        let closer = pull_tx.clone();
        let waiting = Arc::new(());
        let caller = Arc::downgrade(&waiting);
        spawn_sql_thread(move || {
            let guard = loop {
                if !session.close_result(|| caller.strong_count() > 0) {
                    return;
                }
                if let Some(guard) = session.try_open() {
                    break guard;
                }
                thread::sleep(POLL);
            };
            if ready_tx.send(guard.is_some()).is_err() {
                return;
            }
            // Nothing arrives when the run was stopped while it waited.
            if let Some(open) = guard.as_ref()
                && let Ok(lease) = go_rx.recv()
            {
                session.execute(&open.conn, &script, lease, &answer_tx, closer, &pull_rx);
            }
        });
        loop {
            match ready_rx.recv_timeout(POLL) {
                Ok(true) => break,
                Ok(false) => return Ok(None),
                Err(mpsc::RecvTimeoutError::Timeout) => control.check()?,
                Err(mpsc::RecvTimeoutError::Disconnected) => {
                    return Err(SqlDriverError::sql(CLOSED_MESSAGE));
                }
            }
        }

        drop(waiting);

        let started = Instant::now();
        let lease = CancelLease::arm(control, &self.interrupt);
        if writes {
            control.begin_statement()?;
        } else {
            control.check()?;
        }
        let _ = go_tx.send(lease);
        let answer = answer_rx
            .recv()
            .map_err(|_| SqlDriverError::sql(CLOSED_MESSAGE))?;
        if answer.saved_some {
            control.note_saved();
        }
        let (columns, affected_rows, streamed) = match answer.result.map_err(SqlDriverError::sql)? {
            Outcome::Rows { columns, read_all } => (columns, None, read_all || !writes),
            Outcome::Done { affected } => (Vec::new(), affected, false),
        };
        let done = columns.is_empty();
        Ok(Some(HttpQueryResult {
            columns,
            rows: Box::new(FileRows {
                pull: pull_tx,
                page: Vec::new().into_iter(),
                done,
            }),
            affected_rows,
            execute_ms: started.elapsed().as_secs_f64() * 1000.0,
            streamed,
        }))
    }

    fn execute(
        &self,
        conn: &Connection,
        script: &Script,
        lease: CancelLease,
        answer_tx: &mpsc::Sender<Answer>,
        closer: mpsc::Sender<StreamPull>,
        pull_rx: &mpsc::Receiver<StreamPull>,
    ) {
        let statements = split_sql_statements(&script.sql);
        let Some((last, earlier)) = statements.split_last() else {
            let _ = answer_tx.send(Answer {
                result: Ok(Outcome::Done { affected: None }),
                saved_some: false,
            });
            return;
        };
        let started_in_transaction = self.state().in_transaction;
        let mut ran = 0usize;
        let outcome = (|| {
            for statement in earlier {
                conn.execute_batch(statement)?;
                ran += 1;
            }
            if ran > 0 {
                self.note_state(conn);
            }
            let mut statement = ResultStatement::prepare(conn, last)?;
            let (columns, stream) = statement.open()?;
            if script.writes && returns_no_rows(last, &columns) {
                let mut affected = None;
                for batch in stream {
                    affected = first_count(&batch?).or(affected);
                }
                return Ok(Some(affected));
            }
            let read_all =
                script.read_all || (script.writes && is_write_sql_statement_on("duckdb", last));
            if !read_all {
                *self.stream.lock().expect("duckdb stream mutex") = Some(closer);
            }
            let answer = Answer {
                result: Ok(Outcome::Rows { columns, read_all }),
                saved_some: commits_work(earlier, started_in_transaction),
            };
            if answer_tx.send(answer).is_ok() {
                serve_rows(conn, stream, pull_rx, &|e| scrub_err(&e));
            }
            Ok(None)
        })();
        // A late cancel would interrupt the checks below, then the next run.
        drop(lease);
        if script.writes {
            self.note_state(conn);
        }
        let result = match outcome {
            Ok(None) => return,
            Ok(Some(affected)) => Ok(Outcome::Done { affected }),
            Err(err) => Err(scrub_err(&err)),
        };
        let _ = answer_tx.send(Answer {
            result,
            saved_some: commits_work(&earlier[..ran], started_in_transaction),
        });
    }
}

/// The answer of a query for one `holds` flag. None when the connection cannot answer.
fn holds(conn: &Connection, sql: &str) -> Option<bool> {
    query_objects(conn, sql, &[]).ok()?.first()?["holds"].as_bool()
}

/// True when running `statements` leaves work committed, whatever the session does next.
fn commits_work(statements: &[&str], mut in_transaction: bool) -> bool {
    // An open transaction can hold the work of earlier runs.
    let mut pending = in_transaction;
    for statement in statements {
        match leading_word(statement).as_deref() {
            Some("BEGIN" | "START") => (in_transaction, pending) = (true, false),
            Some("ROLLBACK" | "ABORT") => (in_transaction, pending) = (false, false),
            Some("COMMIT" | "END") if pending => return true,
            Some("COMMIT" | "END") => in_transaction = false,
            _ if !can_save_work(statement) => {}
            _ if in_transaction => pending = true,
            _ => return true,
        }
    }
    false
}

/// False for a statement that only reads, or only changes its own session.
fn can_save_work(statement: &str) -> bool {
    const SESSION_ONLY: &[&str] = &[
        "SELECT",
        "FROM",
        "VALUES",
        "TABLE",
        "PIVOT",
        "UNPIVOT",
        "SUMMARIZE",
        "SET",
        "RESET",
        "USE",
        "PRAGMA",
        "PREPARE",
        "DEALLOCATE",
        "ATTACH",
        "DETACH",
    ];
    is_write_sql_statement_on("duckdb", statement)
        && !creates_temporary(statement)
        && !leading_word(statement).is_some_and(|lead| SESSION_ONLY.contains(&lead.as_str()))
}

fn first_count(batch: &RecordBatch) -> Option<u64> {
    let counts = batch.column(0).as_any().downcast_ref::<Int64Array>()?;
    u64::try_from(counts.iter().next()??).ok()
}

/// Lets a cancel interrupt the connection only while its own run is using it.
struct CancelLease(Arc<Mutex<Option<Arc<InterruptHandle>>>>);

impl CancelLease {
    fn arm(control: &RunControl, interrupt: &Arc<InterruptHandle>) -> Self {
        let target = Arc::new(Mutex::new(Some(Arc::clone(interrupt))));
        let armed = Arc::clone(&target);
        // Repeated, because DuckDB forgets an interrupt that lands between two statements.
        control.set_cancel_hook(Box::new(move || {
            loop {
                match armed.lock().expect("duckdb cancel mutex").as_ref() {
                    Some(handle) => handle.interrupt(),
                    None => break,
                }
                thread::sleep(POLL);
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

/// The one open instance of a file.
struct Instance {
    read_only: bool,
    db: Weak<LockedDuckdb>,
    alive: Weak<()>,
}

/// What a caller needs of the file's instance.
#[derive(Clone, Copy)]
enum Need {
    /// Either mode serves; the flag is the mode to open when the file is closed.
    Any(bool),
    Mode(bool),
}

impl Need {
    fn read_only(self) -> bool {
        let (Self::Any(read_only) | Self::Mode(read_only)) = self;
        read_only
    }

    fn fits(self, read_only: bool) -> bool {
        matches!(self, Self::Any(_)) || self.read_only() == read_only
    }
}

/// The `.duckdb` sessions, one per saved connection.
///
/// A file has one instance at a time, in one access mode, because DuckDB does not support a
/// second one on the same file. Sessions share it, and a file's lock is held only to open it or
/// to change its mode, so statements on one file run side by side.
#[derive(Default)]
pub struct DuckdbFilePool {
    sessions: Mutex<HashMap<String, Arc<FileSession>>>,
    files: Mutex<HashMap<PathBuf, Arc<Mutex<Option<Instance>>>>>,
}

type StillWanted<'a> = &'a dyn Fn() -> Result<(), SqlDriverError>;

impl DuckdbFilePool {
    fn sessions(&self) -> MutexGuard<'_, HashMap<String, Arc<FileSession>>> {
        self.sessions.lock().expect("duckdb sessions mutex")
    }

    /// Hands the file's instance to `take` while no one can change its mode.
    fn with_db<T>(
        &self,
        real: &Path,
        need: Need,
        still_wanted: StillWanted<'_>,
        take: impl FnOnce(Arc<LockedDuckdb>) -> Result<T, SqlDriverError>,
    ) -> Result<T, SqlDriverError> {
        let file = {
            let mut files = self.files.lock().expect("duckdb files mutex");
            Arc::clone(files.entry(real.to_path_buf()).or_default())
        };
        loop {
            let mut instance = file.lock().expect("duckdb file mutex");
            if let Some(current) = instance.as_ref() {
                if let Some(db) = current.db.upgrade() {
                    if need.fits(current.read_only) {
                        return take(db);
                    }
                    // Asked before any result is closed for a change of mode that is refused.
                    let attached = holds(&db.clone_conn()?, ATTACHED_SQL) != Some(false);
                    drop(db);
                    self.close_idle_sessions(real, attached)?;
                }
                if current.alive.strong_count() > 0 {
                    drop(instance);
                    still_wanted()?;
                    thread::sleep(POLL);
                    continue;
                }
            }
            let db = Arc::new(open_locked_file(real, need.read_only())?);
            *instance = Some(Instance {
                read_only: need.read_only(),
                db: Arc::downgrade(&db),
                alive: Arc::downgrade(&db.alive),
            });
            return take(db);
        }
    }

    /// Closes the file's sessions that run nothing. Refuses when one holds work that closing it
    /// would lose, or that a confirmed write on a new session would not see.
    fn close_idle_sessions(&self, real: &Path, attached: bool) -> Result<(), SqlDriverError> {
        let open: Vec<(String, Arc<FileSession>)> = self
            .sessions()
            .iter()
            .filter(|(_, session)| session.path == real)
            .map(|(id, session)| (id.clone(), Arc::clone(session)))
            .collect();
        let refused = || Err(SqlDriverError::sql(OTHER_MODE_MESSAGE));
        if attached || open.iter().any(|(_, session)| session.holds_work()) {
            return refused();
        }
        for (id, session) in open {
            let Some(mut guard) = session.try_lock() else {
                continue;
            };
            // A statement that just ended may have left some.
            let attached = guard
                .as_ref()
                .is_some_and(|open| holds(&open.conn, ATTACHED_SQL) != Some(false));
            if attached || session.holds_work() {
                return refused();
            }
            guard.take();
            let mut sessions = self.sessions();
            if sessions.get(&id).is_some_and(|s| Arc::ptr_eq(s, &session)) {
                sessions.remove(&id);
            }
        }
        Ok(())
    }

    fn session(
        &self,
        conn_id: &str,
        real: &Path,
        read_only: bool,
        still_wanted: StillWanted<'_>,
    ) -> Result<Arc<FileSession>, SqlDriverError> {
        self.with_db(real, Need::Mode(read_only), still_wanted, |db| {
            let mut sessions = self.sessions();
            if let Some(session) = sessions.get(conn_id)
                && session.path == real
            {
                return Ok(Arc::clone(session));
            }
            let session = Arc::new(FileSession::new(real, db)?);
            if let Some(moved) = sessions.insert(conn_id.to_string(), Arc::clone(&session)) {
                thread::spawn(move || moved.stop());
            }
            Ok(session)
        })
    }

    /// A connection of its own, so the editor keeps its transaction and open result.
    fn beside_editor(
        &self,
        conn_id: &str,
        real: &Path,
        need: Need,
        still_wanted: StillWanted<'_>,
    ) -> Result<OpenSession, SqlDriverError> {
        self.with_db(real, need, still_wanted, |db| {
            let mut sessions = self.sessions();
            // Keeps the file open between catalog reads.
            if !sessions.values().any(|session| session.path == real) {
                let session = FileSession::new(real, Arc::clone(&db))?;
                sessions.insert(conn_id.to_string(), Arc::new(session));
            }
            OpenSession::new(db)
        })
    }

    fn stop_sessions(&self, matches: impl Fn(&str) -> bool) {
        let stopped: Vec<Arc<FileSession>> = self
            .sessions()
            .extract_if(|id, _| matches(id))
            .map(|(_, session)| session)
            .collect();
        if !stopped.is_empty() {
            finish_within(CLOSE_WAIT, move || {
                stopped.iter().for_each(|session| session.stop());
            });
        }
    }

    /// Ends the connection's sessions, with the one that `remote(...)` reads through.
    pub fn drop_connection(&self, conn_id: &str) {
        let cross_source = format!("{conn_id}#xro");
        self.stop_sessions(|id| id == conn_id || id == cross_source);
    }

    pub fn stop_all(&self) {
        self.stop_sessions(|_| true);
    }

    pub fn test_file(&self, path: &Path, read_only: bool) -> Result<String, SqlDriverError> {
        let need = if read_only {
            Need::Any(true)
        } else {
            Need::Mode(false)
        };
        let real = canonical_file_key(path);
        let open = self.with_db(
            &real,
            need,
            &within(Instant::now() + FILE_WAIT),
            OpenSession::new,
        )?;
        query_version(&open.conn)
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
        let lift = read_only && host_read_write;
        let still_wanted = || control.check();
        loop {
            control.check()?;
            let session = if lift {
                self.with_db(&real, Need::Mode(false), &still_wanted, |db| {
                    Ok(Arc::new(FileSession::new(&real, db)?))
                })?
            } else {
                self.session(conn_id, &real, read_only, &still_wanted)?
            };
            let script = Script {
                sql: sql.to_string(),
                writes: is_write_sql_statement_on("duckdb", sql),
                read_all: lift,
            };
            if let Some(result) = session.run(script, control)? {
                return Ok(result);
            }
        }
    }

    pub fn estimate_rows(
        &self,
        conn_id: &str,
        path: &Path,
        read_only: bool,
        sql: &str,
    ) -> Result<Option<u64>, SqlDriverError> {
        // Only the editor's own connection sees its uncommitted rows, variables and temporary
        // objects, and a wrong estimate is worse than none.
        let editor = self.sessions().get(conn_id).cloned();
        if editor.as_ref().is_some_and(|session| session.holds_work()) {
            return Ok(None);
        }
        let real = canonical_file_key(path);
        // DuckDB plans no write on a read-only instance.
        let need = if read_only {
            Need::Any(true)
        } else {
            Need::Mode(false)
        };
        let open = self.beside_editor(conn_id, &real, need, &within(Instant::now() + FILE_WAIT))?;
        let editor_names = editor.and_then(|session| session.state().names.clone());
        // After USE the same name can be another table.
        if let Some(names) = editor_names
            && query_objects(&open.conn, NAME_CONTEXT_SQL, &[])?.first() != Some(&names)
        {
            return Ok(None);
        }
        let plan = query_objects(&open.conn, &format!("EXPLAIN (FORMAT JSON) {sql}"), &[]);
        Ok(plan
            .ok()
            .and_then(|rows| duckdb_explain_row_estimate(&rows)))
    }

    pub fn introspect(
        &self,
        conn_id: &str,
        path: &Path,
        read_only: bool,
        req: &SqlIntrospectRequest,
    ) -> Result<Value, SqlDriverError> {
        let real = canonical_file_key(path);
        let open = self.beside_editor(
            conn_id,
            &real,
            Need::Any(read_only),
            &within(Instant::now() + FILE_WAIT),
        )?;
        introspect_duckdb(&open.conn, req)
    }

    pub fn apply_edits(
        &self,
        conn_id: &str,
        path: &Path,
        stmts: &[RowEditStatement],
        deadline: Instant,
    ) -> Result<usize, SqlEditError> {
        let real = canonical_file_key(path);
        let open = self
            .beside_editor(conn_id, &real, Need::Mode(false), &within(deadline))
            .map_err(|e| SqlEditError {
                message: e.message,
                fix: e.fix,
                edit: None,
            })?;
        apply_duckdb_edits(&open.conn, stmts, deadline)
    }
}

fn within(deadline: Instant) -> impl Fn() -> Result<(), SqlDriverError> {
    move || {
        if Instant::now() < deadline {
            Ok(())
        } else {
            Err(SqlDriverError::sql(BUSY_MESSAGE))
        }
    }
}

fn query_version(conn: &Connection) -> Result<String, SqlDriverError> {
    let raw = conn
        .version()
        .map_err(|e| SqlDriverError::sql(scrub_err(&e)))?;
    let trimmed = raw.trim().trim_start_matches(['v', 'V']);
    Ok(format!("DuckDB {trimmed}"))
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
            return split_list_text(body);
        }
    }
    Vec::new()
}

/// Splits the text of a DuckDB list at the commas outside quotes, parentheses and brackets.
fn split_list_text(body: &str) -> Vec<String> {
    let mut parts = vec![String::new()];
    let mut depth = 0usize;
    let mut quote = None;
    for ch in body.chars() {
        match (quote, ch) {
            (None, ',') if depth == 0 => {
                parts.push(String::new());
                continue;
            }
            (None, '\'' | '"') => quote = Some(ch),
            (None, '(' | '[') => depth += 1,
            (None, ')' | ']') => depth = depth.saturating_sub(1),
            // A doubled quote closes and reopens, which leaves the state the same.
            (Some(open), _) if ch == open => quote = None,
            _ => {}
        }
        parts.last_mut().expect("list part").push(ch);
    }
    parts
        .iter()
        .map(|part| {
            let part = part.trim();
            let part = part.strip_prefix(['\'', '"']).unwrap_or(part);
            part.strip_suffix(['\'', '"']).unwrap_or(part).to_string()
        })
        .filter(|part| !part.is_empty())
        .collect()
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

    fn run_as(
        pool: &DuckdbFilePool,
        conn_id: &str,
        path: &Path,
        read_only: bool,
        sql: &str,
    ) -> Result<Vec<Value>, SqlDriverError> {
        pool.run_query(
            conn_id,
            path,
            read_only,
            sql,
            false,
            &RunControl::new(conn_id),
        )?
        .rows
        .collect()
    }

    /// Waits until another session sees this many rows, and for the next statement to start.
    fn wait_for_saved_rows(pool: &DuckdbFilePool, path: &Path, rows: i64) {
        let count = "SELECT count(*)::INTEGER AS n FROM t";
        let deadline = Instant::now() + Duration::from_secs(30);
        while run_as(pool, "watcher", path, false, count).unwrap()[0]["n"] != rows
            && Instant::now() < deadline
        {
            thread::sleep(POLL);
        }
        thread::sleep(Duration::from_millis(500));
    }

    #[test]
    fn a_connection_in_the_other_mode_never_ends_an_open_transaction() {
        let (root, db_path) = seeded_db("duckdb-modes", "CREATE TABLE t AS SELECT 1 AS n;");
        let pool = DuckdbFilePool::default();
        let count = "SELECT count(*)::INTEGER AS n FROM t";
        run_as(&pool, "rw", &db_path, false, "BEGIN").unwrap();
        run_as(&pool, "rw", &db_path, false, "INSERT INTO t VALUES (2)").unwrap();

        let schemas = pool
            .introspect("ro", &db_path, true, &SqlIntrospectRequest::Schemas)
            .unwrap();
        assert_eq!(schemas["schemas"][0]["name"], "main");
        pool.test_file(&db_path, true).unwrap();
        let refused = run_as(&pool, "ro", &db_path, true, count).unwrap_err();
        assert!(
            refused.message.contains("open transaction"),
            "{}",
            refused.message
        );
        assert_eq!(
            run_as(&pool, "rw", &db_path, false, count).unwrap()[0]["n"],
            2
        );

        run_as(&pool, "rw", &db_path, false, "COMMIT").unwrap();
        assert_eq!(
            run_as(&pool, "ro", &db_path, true, count).unwrap()[0]["n"],
            2
        );

        pool.stop_all();
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn catalog_reads_estimates_and_edits_leave_the_editor_session_alone() {
        let (root, db_path) = seeded_db(
            "duckdb-beside",
            "CREATE TABLE t (id INTEGER PRIMARY KEY, label VARCHAR); INSERT INTO t VALUES (1, 'a');",
        );
        let pool = DuckdbFilePool::default();
        run_as(&pool, "c1", &db_path, false, "BEGIN").unwrap();
        let mut open = pool
            .run_query(
                "c1",
                &db_path,
                false,
                "SELECT i FROM range(500000) r(i)",
                false,
                &RunControl::new("c1"),
            )
            .unwrap();
        assert!(open.rows.next().unwrap().is_ok());

        pool.introspect("c1", &db_path, false, &SqlIntrospectRequest::Schemas)
            .unwrap();
        pool.estimate_rows("c1", &db_path, false, "DELETE FROM t")
            .unwrap();
        let applied = pool.apply_edits(
            "c1",
            &db_path,
            &[RowEditStatement {
                sql: "UPDATE \"main\".\"t\" SET \"label\" = ? WHERE \"id\" = ?".into(),
                params: vec![Some("b".into()), Some("1".into())],
            }],
            Instant::now() + Duration::from_secs(10),
        );
        assert_eq!(applied.map_err(|e| e.message).unwrap(), 1);

        let rest = open.rows.collect::<Result<Vec<_>, _>>();
        assert_eq!(rest.map_err(|e| e.message).unwrap().len(), 499_999);
        run_as(&pool, "c1", &db_path, false, "ROLLBACK").unwrap();

        pool.stop_all();
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn a_slow_statement_does_not_hold_up_the_rest_of_the_file() {
        let (root, db_path) = seeded_db("duckdb-slow", "CREATE TABLE t AS SELECT 1 AS n;");
        let slow = "INSERT INTO t SELECT count(*) FROM range(30000000) a(i), range(1000) b(j) WHERE (i * j) % 7 = 3";
        let pool = DuckdbFilePool::default();
        for id in ["slow", "c1"] {
            run_as(&pool, id, &db_path, false, "SELECT n FROM t").unwrap();
        }
        let control = RunControl::new("slow");
        thread::scope(|scope| {
            let running = scope.spawn(|| {
                pool.run_query("slow", &db_path, false, slow, false, &control)?
                    .rows
                    .collect::<Result<Vec<_>, _>>()
            });
            thread::sleep(Duration::from_millis(300));
            let (ended, limit) = mpsc::channel::<()>();
            let control = &control;
            scope.spawn(move || {
                let _ = limit.recv_timeout(Duration::from_secs(15));
                control.cancel();
            });
            pool.introspect("c1", &db_path, false, &SqlIntrospectRequest::Schemas)
                .unwrap();
            run_as(&pool, "c1", &db_path, false, "SELECT n FROM t").unwrap();
            if running.is_finished() {
                panic!("the others waited for the statement: {:?}", running.join());
            }
            drop(ended);
            assert!(running.join().unwrap().is_err());
        });
        pool.stop_all();
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn a_stopped_write_waits_for_its_outcome_and_tells_what_may_be_saved() {
        let (root, db_path) = seeded_db("duckdb-stop", "CREATE TABLE t AS SELECT 1 AS n;");
        let pool = DuckdbFilePool::default();
        let script = "INSERT INTO t VALUES (2); INSERT INTO t SELECT count(*) FROM range(30000000) a(i), range(1000) b(j) WHERE (i * j) % 7 = 3";
        rows_of(&pool, &db_path, "SELECT n FROM t");
        let control = RunControl::new("c1");
        control.set_writes(true);
        let stopped = thread::scope(|scope| {
            let running = scope.spawn(|| {
                pool.run_query("c1", &db_path, false, script, false, &control)
                    .map(|_| ())
            });
            wait_for_saved_rows(&pool, &db_path, 2);
            control.cancel();
            control.failure(running.join().unwrap().unwrap_err())
        });
        assert!(control.was_sent(), "the run manager would not wait");
        assert!(stopped.cancelled);
        assert!(
            stopped.message.contains("may already be saved"),
            "{}",
            stopped.message
        );
        let count = "SELECT count(*)::INTEGER AS n FROM t";
        assert_eq!(rows_of(&pool, &db_path, count)[0]["n"], 2);
        pool.stop_all();
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn writes_report_affected_rows_however_they_are_written() {
        let (root, db_path) = seeded_db(
            "duckdb-affected",
            "CREATE TABLE t AS SELECT 1 AS n, '' AS s;",
        );
        let pool = DuckdbFilePool::default();
        let run = |sql: &str| {
            let result = pool
                .run_query("c1", &db_path, false, sql, false, &RunControl::new("c1"))
                .unwrap_or_else(|e| panic!("{sql}: {}", e.message));
            let rows: Vec<Value> = result.rows.map(Result::unwrap).collect();
            (result.columns.len(), rows.len(), result.affected_rows)
        };
        assert_eq!(
            run("-- note\nUPDATE t SET s = 'returning'"),
            (0, 0, Some(1))
        );
        assert_eq!(
            run("WITH r AS (SELECT 2 AS n) INSERT INTO t SELECT n, 'x' FROM r"),
            (0, 0, Some(1))
        );
        assert_eq!(
            run("INSERT INTO t VALUES (3, 'y') RETURNING n"),
            (1, 1, None)
        );
        assert_eq!(run("CREATE TABLE u (a INTEGER)"), (0, 0, None));
        assert_eq!(run("SELECT count(*) AS \"Count\" FROM t"), (1, 1, None));
        pool.stop_all();
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn a_script_that_ends_in_a_query_is_read_page_by_page() {
        let (root, db_path) = seeded_db("duckdb-script", "CREATE SCHEMA sales;");
        let pool = DuckdbFilePool::default();
        let mut result = pool
            .run_query(
                "c1",
                &db_path,
                false,
                "USE sales; SELECT i FROM range(3000000) r(i)",
                false,
                &RunControl::new("c1"),
            )
            .unwrap();
        assert!(result.rows.next().unwrap().is_ok());
        // Only an unread result still holds the session's connection.
        let session = Arc::clone(&pool.sessions.lock().unwrap()["c1"]);
        assert!(
            session.open.try_lock().is_err(),
            "every row was read at once"
        );
        pool.stop_all();
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn dropping_a_connection_closes_its_cross_source_session() {
        let (root, db_path) = seeded_db("duckdb-drop", "CREATE TABLE t AS SELECT 1 AS n;");
        let pool = DuckdbFilePool::default();
        for id in ["c1", "c1#xro", "c10"] {
            run_as(&pool, id, &db_path, false, "SELECT n FROM t").unwrap();
        }
        pool.drop_connection("c1");
        let left: Vec<String> = pool.sessions.lock().unwrap().keys().cloned().collect();
        assert_eq!(left, ["c10"]);
        pool.stop_all();
        let _ = fs::remove_dir_all(&root);
    }

    #[cfg(unix)]
    #[test]
    fn the_spill_folder_is_private() {
        use std::os::unix::fs::PermissionsExt;
        let (root, db_path) = seeded_db("duckdb-spill", "CREATE TABLE t AS SELECT 1 AS n;");
        let opened = open_locked_file(&db_path, true).unwrap();
        let mode = fs::metadata(&opened.temp_dir).unwrap().permissions().mode();
        assert_eq!(mode & 0o777, 0o700);
        drop(opened);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn values_arrow_would_damage_and_index_expressions_keep_their_text() {
        let (root, db_path) = seeded_db(
            "duckdb-text",
            "CREATE TABLE t (a INTEGER, b INTEGER); CREATE INDEX ix ON t (coalesce(a, b));",
        );
        let pool = DuckdbFilePool::default();
        let rows = rows_of(
            &pool,
            &db_path,
            "SELECT '12:00:00+02'::TIMETZ AS \"at\", '0101'::BIT AS b, 5 AS n,
             123456789012345678901234567890123456789012::BIGNUM AS big,
             340282366920938463463374607431768211455::UHUGEINT AS huge -- last",
        );
        assert_eq!(
            rows[0],
            json!({
                "at": "12:00:00+02",
                "b": "0101",
                "n": 5,
                "big": "123456789012345678901234567890123456789012",
                "huge": "340282366920938463463374607431768211455",
            })
        );
        let detail = pool
            .introspect(
                "c1",
                &db_path,
                false,
                &SqlIntrospectRequest::Detail {
                    schema: "main".into(),
                    name: "t".into(),
                    kind: "table".into(),
                    signature: None,
                },
            )
            .unwrap();
        let columns = detail["detail"]["indexes"][0]["columns"]
            .as_array()
            .unwrap();
        assert_eq!(columns.len(), 1, "{columns:?}");
        pool.stop_all();
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn a_stop_tells_about_statements_already_saved_wherever_the_script_is() {
        let (root, db_path) = seeded_db("duckdb-saved", "CREATE TABLE t AS SELECT 1 AS n;");
        let pool = DuckdbFilePool::default();
        let slow =
            "SELECT count(*) FROM range(30000000) a(i), range(1000) b(j) WHERE (i * j) % 7 = 3";
        // Read to the end, as the run manager does for its first page.
        let stop = |script: &str, rows: i64| {
            let control = RunControl::new("c1");
            control.set_writes(true);
            thread::scope(|scope| {
                let running = scope.spawn(|| {
                    pool.run_query("c1", &db_path, false, script, false, &control)?
                        .rows
                        .collect::<Result<Vec<_>, _>>()
                });
                wait_for_saved_rows(&pool, &db_path, rows);
                control.cancel();
                control.failure(running.join().unwrap().unwrap_err())
            })
        };
        for (script, rows, saved) in [
            (format!("INSERT INTO t VALUES (2); {slow}"), 2, true),
            (
                format!("INSERT INTO t VALUES (3); BEGIN; INSERT INTO t {slow}"),
                3,
                true,
            ),
            (format!("BEGIN; INSERT INTO t VALUES (4); {slow}"), 3, false),
        ] {
            let _ = run_as(&pool, "c1", &db_path, false, "ROLLBACK");
            let stopped = stop(&script, rows);
            assert!(stopped.cancelled, "{script}: {}", stopped.message);
            assert_eq!(
                stopped.message.contains("may already be saved"),
                saved,
                "{script}: {}",
                stopped.message
            );
        }
        pool.stop_all();
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn a_run_that_gave_up_waiting_closes_no_later_result() {
        let (root, db_path) = seeded_db("duckdb-gave-up", "CREATE TABLE t AS SELECT 1 AS n;");
        let pool = DuckdbFilePool::default();
        run_as(&pool, "c1", &db_path, false, "SELECT n FROM t").unwrap();
        let session = Arc::clone(&pool.sessions.lock().unwrap()["c1"]);
        let busy = session.open.lock().unwrap();
        let control = RunControl::new("c1");
        control.cancel();
        let waiting = session.run(
            Script {
                sql: "SELECT 1".into(),
                writes: false,
                read_all: false,
            },
            &control,
        );
        assert!(waiting.is_err_and(|e| e.cancelled));

        let (later, closed) = mpsc::channel();
        *session.stream.lock().unwrap() = Some(later);
        assert!(
            closed.recv_timeout(Duration::from_millis(500)).is_err(),
            "the abandoned run closed it"
        );
        drop(busy);
        pool.stop_all();
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn a_column_read_as_text_never_ends_the_open_transaction() {
        let (root, db_path) = seeded_db(
            "duckdb-text-tx",
            "CREATE TABLE t (n INTEGER, flags BIT); CREATE SEQUENCE ids;",
        );
        let pool = DuckdbFilePool::default();
        let run = |sql: &str| {
            run_as(&pool, "c1", &db_path, false, sql)
                .unwrap_or_else(|e| panic!("{sql}: {}", e.message))
        };
        run("BEGIN");
        run("INSERT INTO t VALUES (1, '01'::BIT)");
        run("INSERT INTO t VALUES (2, '0101'::BIT) RETURNING flags");
        run("WITH d AS (INSERT INTO t VALUES (3, '11'::BIT) RETURNING flags) SELECT * FROM d");
        assert_eq!(
            run("SELECT nextval('ids')::INTEGER AS id, '0101'::BIT AS b"),
            [json!({ "id": 1, "b": "0101" })]
        );
        assert_eq!(
            run("FROM t ORDER BY n LIMIT 1"),
            [json!({ "n": 1, "flags": "01" })]
        );
        assert_eq!(run("SELECT count(*)::INTEGER AS n FROM t")[0]["n"], 3);
        run("COMMIT");
        pool.stop_all();
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn a_connection_in_the_other_mode_never_drops_session_objects() {
        let (root, db_path) = seeded_db("duckdb-objects", "CREATE TABLE t AS SELECT 1 AS n;");
        let pool = DuckdbFilePool::default();
        for (create, remove) in [
            ("SET VARIABLE cutoff = 10", "RESET VARIABLE cutoff"),
            ("CREATE TEMP MACRO f(x) AS x + 1", "DROP MACRO f"),
            ("CREATE TEMP SEQUENCE ids", "DROP SEQUENCE ids"),
            ("PREPARE p AS SELECT 1", "DEALLOCATE p"),
        ] {
            run_as(&pool, "rw", &db_path, false, create).unwrap();
            let other = run_as(&pool, "ro", &db_path, true, "SELECT n FROM t");
            assert!(
                other.is_err_and(|e| e.message.contains("session objects")),
                "{create}"
            );
            run_as(&pool, "rw", &db_path, false, remove).unwrap();
            run_as(&pool, "ro", &db_path, true, "SELECT n FROM t")
                .unwrap_or_else(|e| panic!("{remove}: {}", e.message));
        }
        pool.stop_all();
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn a_pivot_leaves_no_work_behind() {
        let (root, db_path) = seeded_db("duckdb-pivot", "CREATE TABLE t AS SELECT 1 AS n;");
        let pool = DuckdbFilePool::default();
        run_as(&pool, "rw", &db_path, false, "PIVOT t ON n USING count(*)").unwrap();
        let other = run_as(&pool, "ro", &db_path, true, "SELECT n FROM t");
        assert_eq!(other.map_err(|e| e.message).unwrap(), [json!({ "n": 1 })]);
        pool.stop_all();
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn a_confirmed_write_never_drops_or_misses_what_its_session_holds() {
        let (root, db_path) = seeded_db(
            "duckdb-lift-work",
            "CREATE TABLE t AS SELECT 1 AS n; CREATE SCHEMA sales; CREATE TABLE sales.t AS SELECT 1 AS n;",
        );
        let pool = DuckdbFilePool::default();
        let lift = |sql: &str| {
            pool.run_query("ro", &db_path, true, sql, true, &RunControl::new("ro"))?
                .rows
                .collect::<Result<Vec<_>, _>>()
        };
        let read = |sql: &str| run_as(&pool, "ro", &db_path, true, sql).unwrap();
        for (hold, write, release) in [
            (
                "SET VARIABLE cutoff = 10",
                "DELETE FROM t WHERE n < getvariable('cutoff')",
                "RESET VARIABLE cutoff",
            ),
            ("USE sales", "DELETE FROM t", "USE main"),
        ] {
            read(hold);
            let refused = lift(write).expect_err(hold);
            assert!(
                refused.message.contains("session objects"),
                "{}",
                refused.message
            );
            read(release);
        }
        assert_eq!(read("SELECT count(*)::INTEGER AS n FROM main.t")[0]["n"], 1);
        // Reads that leave nothing behind never stand in the way.
        read("FROM t");
        lift("DELETE FROM t").unwrap();
        assert_eq!(read("SELECT count(*)::INTEGER AS n FROM t")[0]["n"], 0);
        pool.stop_all();
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn a_connection_in_the_other_mode_never_drops_an_attached_database() {
        let (root, db_path) = seeded_db("duckdb-attached", "CREATE TABLE t AS SELECT 1 AS n;");
        let pool = DuckdbFilePool::default();
        let attach = "ATTACH ':memory:' AS scratch; CREATE TABLE scratch.picks AS SELECT 7 AS n";
        run_as(&pool, "rw", &db_path, false, attach).unwrap();
        // The database belongs to the open file, so it outlives the connection that attached it.
        run_as(&pool, "rw2", &db_path, false, "SELECT n FROM t").unwrap();
        pool.drop_connection("rw");
        let other = run_as(&pool, "ro", &db_path, true, "SELECT n FROM t");
        assert!(other.is_err_and(|e| e.message.contains("attached database")));
        let picks = run_as(&pool, "rw2", &db_path, false, "SELECT n FROM scratch.picks");
        assert_eq!(picks.unwrap()[0]["n"], 7);
        run_as(&pool, "rw2", &db_path, false, "DETACH scratch").unwrap();
        run_as(&pool, "ro", &db_path, true, "SELECT n FROM t").unwrap();
        pool.stop_all();
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn only_work_in_the_database_counts_as_saved() {
        for (script, started_in_transaction, saved) in [
            ("SET VARIABLE cutoff = 10", false, false),
            (
                "USE sales; PREPARE p AS SELECT 1; PRAGMA version",
                false,
                false,
            ),
            ("FROM t; SUMMARIZE t", false, false),
            ("CREATE OR REPLACE TEMP TABLE x AS SELECT 1", false, false),
            ("BEGIN; SET VARIABLE cutoff = 10; COMMIT", false, false),
            ("BEGIN; INSERT INTO t VALUES (1); ROLLBACK", false, false),
            ("BEGIN; INSERT INTO t VALUES (1)", false, false),
            ("SELECT 1", true, false),
            ("COMMIT", true, true),
            ("BEGIN; INSERT INTO t VALUES (1); COMMIT", false, true),
            ("CREATE TABLE temp_rows (n INTEGER)", false, true),
            ("-- note\nEXECUTE p", false, true),
            ("WITH x AS (SELECT 1) INSERT INTO t FROM x", false, true),
        ] {
            let statements = split_sql_statements(script);
            assert_eq!(
                commits_work(&statements, started_in_transaction),
                saved,
                "{script}"
            );
        }
    }

    #[test]
    fn an_estimate_is_hidden_whenever_the_editor_sees_something_else() {
        let (root, db_path) = seeded_db(
            "duckdb-estimate",
            "CREATE TABLE t AS SELECT i AS n FROM range(50) r(i); CREATE SCHEMA sales; \
             CREATE MACRO cutoff() AS coalesce(getvariable('cutoff'), 1000); \
             CREATE MACRO picks() AS TABLE SELECT 1 AS n;",
        );
        let pool = DuckdbFilePool::default();
        let run = |sql: &str| run_as(&pool, "c1", &db_path, false, sql).unwrap();
        let estimate = |sql: &str| pool.estimate_rows("c1", &db_path, false, sql).unwrap();
        run("FROM t");
        assert_eq!(estimate("DELETE FROM t"), Some(50));
        let mut shown = Vec::new();
        for (change, sql, undo) in [
            (
                "SET VARIABLE cutoff = 1",
                "DELETE FROM t WHERE n < cutoff()",
                "RESET VARIABLE cutoff",
            ),
            (
                "CREATE TEMP MACRO picks() AS TABLE SELECT n FROM t",
                "DELETE FROM t WHERE n IN (SELECT n FROM picks())",
                "DROP MACRO TABLE temp.picks",
            ),
            (
                "BEGIN; INSERT INTO t FROM range(1000)",
                "DELETE FROM t",
                "ROLLBACK",
            ),
            (
                "CREATE TEMP TABLE t AS SELECT 1 AS n",
                "DELETE FROM t",
                "DROP TABLE temp.t",
            ),
        ] {
            run(change);
            shown.extend(estimate(sql).map(|rows| (change, rows)));
            run(undo);
            assert_eq!(estimate("DELETE FROM t"), Some(50), "{undo}");
        }
        assert_eq!(shown, []);
        run("USE sales");
        assert_eq!(estimate("DELETE FROM t"), None);
        pool.stop_all();
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn a_long_query_keeps_its_text_and_never_overflows_a_stack() {
        let (root, db_path) = seeded_db(
            "duckdb-long",
            "CREATE TABLE t AS SELECT '01'::BIT AS flags;",
        );
        let pool = DuckdbFilePool::default();
        let chain = format!("SELECT flags, {} AS s FROM t", ["'a'"; 150].join(" || "));
        let nested = format!("FROM {}t{}", "(FROM ".repeat(500), ")".repeat(500));
        for sql in [chain, nested] {
            let rows = run_as(&pool, "c1", &db_path, false, &sql).unwrap();
            assert_eq!(rows[0]["flags"], "01", "{}", &sql[..40]);
        }
        pool.stop_all();
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn every_query_duckdb_takes_as_a_subquery_keeps_its_text() {
        let (root, db_path) = seeded_db(
            "duckdb-plain",
            "CREATE TABLE t AS SELECT 1 AS pivot_id, 2 AS \"update\", '01'::BIT AS flags;",
        );
        let pool = DuckdbFilePool::default();
        let run = |sql: &str| {
            run_as(&pool, "c1", &db_path, false, sql)
                .unwrap_or_else(|e| panic!("{sql}: {}", e.message))
        };
        run("BEGIN");
        run("CREATE TEMP TABLE mine AS SELECT 1 AS pivot_id, '11'::BIT AS flags");
        // Raw bytes, because neither can be a subquery.
        run("WITH d AS (INSERT INTO mine VALUES (2, '1'::BIT) RETURNING flags) FROM d");
        run("WITH d AS (SELECT 3 AS n) INSERT INTO mine SELECT n, '1'::BIT FROM d RETURNING flags");
        run("WITH d AS (UPDATE mine SET pivot_id = pivot_id RETURNING flags) FROM d");
        for (sql, text) in [
            ("SELECT pivot_id, flags AS f FROM t", "01"),
            ("SELECT t.update, flags AS f FROM t", "01"),
            ("SELECT max(update) AS m, first(flags) AS f FROM t", "01"),
            (
                "(SELECT flags AS f FROM t) UNION (SELECT flags FROM t)",
                "01",
            ),
            ("SELECT flags AS f FROM mine WHERE pivot_id = 1", "11"),
            (
                "SELECT \"1\" AS f FROM (PIVOT t ON pivot_id IN (1) USING first(flags))",
                "01",
            ),
        ] {
            assert_eq!(run(sql)[0]["f"], text, "{sql}");
        }
        assert_eq!(
            run("PIVOT t ON pivot_id IN (1) USING first(flags)")[0]["1"],
            "01"
        );
        // A PIVOT without IN looks its values up first, so it cannot be a subquery either.
        run("PIVOT t ON pivot_id USING first(flags)");
        run("FROM (PIVOT t ON pivot_id USING first(flags)) WHERE 1 IN (1)");
        assert_eq!(run("SELECT count(*)::INTEGER AS n FROM mine")[0]["n"], 3);
        run("ROLLBACK");
        pool.stop_all();
        let _ = fs::remove_dir_all(&root);
    }
}
