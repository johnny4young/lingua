//! Native Local SQL engine (`sql-local:*`) powered by embedded DuckDB (`duckdb`).
//!
//! Each open Local SQL connection runs its `duckdb::Connection` on a dedicated
//! worker thread (providing strict per-connection serialization and zero-unsafe
//! streaming `ArrowStream` handles) while exposing `Arc<duckdb::InterruptHandle>`
//! so `sql-local:cancel` interrupts long-running statements immediately.

use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::{ErrorKind, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock, Weak, mpsc};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use duckdb::{AccessMode, Config, Connection, InterruptHandle};
use serde_json::{Value, json};

use crate::fs_ops::base64_encode;
use crate::fs_permissions::{
    FsSandbox, no_follow, normalize_lexical_path, user_home_dir, without_macos_temp_firmlink,
};
use crate::ipc::generate_uuid_v4;
use crate::secrets_ops::lock_across_instances;
use crate::sql_duckdb_common::{
    ResultStatement, StreamPull, batch_row_to_json, duckdb_literal, duckdb_path_str, finish_within,
    is_sql_local_file_name, is_sql_local_id, prepare_mounted_local_sql, run_prefix_statements,
    scrub_duckdb_error, serve_stream,
};
use crate::sql_engine::{MAX_RESULT_PREVIEW_BYTES, MAX_RESULT_ROWS};
use crate::sql_postgres::base64_decode;

const BYTES_TAG: &str = "__linguaBytes";
const SQL_LOCAL_MAX_CONNECTIONS: usize = 64;
const SQL_LOCAL_MAX_STREAMS: usize = 64;
const SQL_LOCAL_MAX_FILE_BYTES: usize = 256 * 1024 * 1024;
const SQL_LOCAL_MAX_READ_BYTES: usize = 1024 * 1024 * 1024;
const ENGINE_FILE_BYTES: usize = 1024 * 1024 * 1024;
const MAX_MOUNTED_SCAN_ENTRIES: usize = 50_000;
const ENGINE_GONE_MESSAGE: &str = "The Local SQL engine stopped.";
/// How long a close waits for a statement that ignores its interrupt.
const CLOSE_WAIT: Duration = Duration::from_secs(3);
const RESULT_CLOSED_MESSAGE: &str = "The SQL result was closed.";

static DUCKDB_VERSION: OnceLock<String> = OnceLock::new();

pub fn duckdb_version_string() -> String {
    DUCKDB_VERSION
        .get_or_init(|| {
            Connection::open_in_memory()
                .ok()
                .and_then(|c| c.version().ok())
                .unwrap_or_else(|| "v2.0.1".to_string())
        })
        .clone()
}

#[derive(Debug, Clone)]
pub struct MountedFolderState {
    pub root_id: Option<String>,
    pub name: String,
    pub path: PathBuf,
    pub real_path: PathBuf,
}

// ------------------------------------------------ Per-connection worker

enum WorkerCmd {
    Query {
        sql: String,
        reply: mpsc::Sender<Result<Value, String>>,
    },
    Stream {
        sql: String,
        open_reply: mpsc::Sender<Result<Vec<Value>, String>>,
        pull_rx: mpsc::Receiver<StreamPull>,
    },
    Close,
}

struct LocalConnHandle {
    engine_id: String,
    cmd_tx: mpsc::Sender<WorkerCmd>,
    interrupt: Arc<InterruptHandle>,
    active_stream: Mutex<Option<ActiveStreamHandle>>,
    worker: Mutex<Option<JoinHandle<()>>>,
}

struct ActiveStreamHandle {
    stream_id: String,
    pull_tx: mpsc::Sender<StreamPull>,
}

impl LocalConnHandle {
    fn spawn(engine: &LocalEngine, conn: Connection) -> Arc<Self> {
        let interrupt = conn.interrupt_handle();
        let (cmd_tx, cmd_rx) = mpsc::channel::<WorkerCmd>();
        let strip_dirs = engine.strip_dirs.clone();
        let database = Arc::clone(&engine.database);
        let worker = thread::spawn(move || {
            connection_worker_loop(conn, cmd_rx, &strip_dirs);
            drop(database);
        });
        Arc::new(Self {
            engine_id: engine.id.clone(),
            cmd_tx,
            interrupt,
            active_stream: Mutex::new(None),
            worker: Mutex::new(Some(worker)),
        })
    }

    fn detach_stream(&self) -> Option<String> {
        let prev = self
            .active_stream
            .lock()
            .expect("local stream mutex")
            .take();
        if let Some(s) = prev {
            let _ = s.pull_tx.send(StreamPull::Close);
            Some(s.stream_id)
        } else {
            None
        }
    }

    /// Ends what the worker runs and waits for it, however long that takes.
    fn stop(&self) {
        self.detach_stream();
        let _ = self.cmd_tx.send(WorkerCmd::Close);
        if let Some(worker) = self.worker.lock().expect("local worker mutex").take() {
            // Repeated, because DuckDB forgets an interrupt that lands between two statements.
            while !worker.is_finished() {
                self.interrupt.interrupt();
                thread::sleep(Duration::from_millis(10));
            }
            let _ = worker.join();
        }
    }
}

fn connection_worker_loop(
    conn: Connection,
    cmd_rx: mpsc::Receiver<WorkerCmd>,
    strip_dirs: &[String],
) {
    let home = user_home_dir().to_string_lossy().into_owned();
    let scrub = |err: duckdb::Error| scrub_duckdb_error(&err.to_string(), strip_dirs, Some(&home));

    while let Ok(cmd) = cmd_rx.recv() {
        match cmd {
            WorkerCmd::Close => break,
            WorkerCmd::Query { sql, reply } => {
                let res = run_local_query(&conn, &sql).map_err(scrub);
                let _ = reply.send(res);
            }
            WorkerCmd::Stream {
                sql,
                open_reply,
                pull_rx,
            } => {
                serve_stream(&conn, &sql, open_reply, pull_rx, &scrub);
            }
        }
    }
}

fn run_local_query(conn: &Connection, sql: &str) -> Result<Value, duckdb::Error> {
    let Some(last) = run_prefix_statements(conn, sql)? else {
        return Ok(json!({
            "columns": [],
            "rows": [],
            "rowCount": 0,
            "tooLarge": false,
        }));
    };

    let mut stmt = ResultStatement::prepare(conn, last)?;
    let (columns, stream) = stmt.open()?;

    let mut rows: Vec<Value> = Vec::new();
    let mut approx_bytes = 0usize;
    let mut row_count = 0usize;
    let mut full = false;

    for batch_res in stream {
        let batch = batch_res?;
        let n = batch.num_rows();
        row_count += n;
        for r in 0..n {
            if full {
                break;
            }
            if rows.len() >= MAX_RESULT_ROWS {
                full = true;
                break;
            }
            let row_val = batch_row_to_json(&batch, r);
            let row_bytes = row_val.to_string().len();
            if approx_bytes + row_bytes > MAX_RESULT_PREVIEW_BYTES {
                full = true;
                break;
            }
            approx_bytes += row_bytes;
            rows.push(row_val);
        }
    }
    let too_large = full && rows.len() < row_count;
    Ok(json!({
        "columns": columns,
        "rows": rows,
        "rowCount": row_count,
        "tooLarge": too_large,
    }))
}

// ------------------------------------------------ Engine & Service State

struct LocalEngine {
    id: String,
    /// Dropped before `database`, which tells when the file is closed.
    base_conn: Connection,
    database: Arc<()>,
    persistent: bool,
    files_dir: PathBuf,
    temp_dir: PathBuf,
    strip_dirs: Vec<String>,
    mounted: Option<MountedFolderState>,
    files: HashMap<String, usize>,
    conn_ids: HashSet<String>,
}

impl LocalEngine {
    fn close(self) {
        let folders = [self.files_dir.clone(), self.temp_dir.clone()];
        drop(self);
        for folder in folders {
            let _ = fs::remove_dir_all(folder);
        }
    }
}

struct SqlLocalInner {
    engine: Option<LocalEngine>,
    connections: HashMap<String, Arc<LocalConnHandle>>,
    /// stream_id -> connection_id
    streams: HashMap<String, String>,
    mounted: Option<MountedFolderState>,
    /// Counts page loads, so work that a gone page started is not handed to the next one.
    page: u64,
}

pub struct SqlLocalService {
    root_dir: PathBuf,
    sandbox: Arc<FsSandbox>,
    /// This process's folder under `runs`, with the lock that keeps another instance from sweeping it.
    run_dir: OnceLock<(PathBuf, fs::File)>,
    /// Alive while an engine that holds the database file, even a stopped one, is still closing.
    persistent_open: Mutex<Weak<()>>,
    inner: Mutex<SqlLocalInner>,
    lifecycle_lock: Mutex<()>,
    disposed: AtomicBool,
}

impl SqlLocalService {
    pub fn new(user_data_dir: &Path, sandbox: Arc<FsSandbox>) -> Self {
        let root_dir = user_data_dir.join("sql-local");
        if root_dir.join("runs").is_dir() {
            let _ = sweep_finished_runs(&root_dir);
        }
        Self {
            root_dir,
            sandbox,
            run_dir: OnceLock::new(),
            persistent_open: Mutex::new(Weak::new()),
            inner: Mutex::new(SqlLocalInner {
                engine: None,
                connections: HashMap::new(),
                streams: HashMap::new(),
                mounted: None,
                page: 0,
            }),
            lifecycle_lock: Mutex::new(()),
            disposed: AtomicBool::new(false),
        }
    }

    fn db_path(&self) -> PathBuf {
        self.root_dir.join("lingua-sql.duckdb")
    }

    fn wal_path(&self) -> PathBuf {
        self.root_dir.join("lingua-sql.duckdb.wal")
    }

    pub fn status(&self) -> Value {
        json!({
            "available": true,
            "version": duckdb_version_string(),
        })
    }

    pub fn mounted_folder(&self) -> Value {
        let guard = self.inner.lock().expect("sql-local mutex");
        match &guard.mounted {
            Some(m) => json!({ "name": m.name, "readOnly": true }),
            None => Value::Null,
        }
    }

    pub fn page(&self) -> u64 {
        self.inner.lock().expect("sql-local mutex").page
    }

    /// Mounts the folder for `page`, the page that was loaded when the person asked for it.
    pub fn mount_folder(&self, page: u64, root_id: Option<String>, path: PathBuf) -> Value {
        let real_path = fs::canonicalize(&path).unwrap_or_else(|_| path.clone());
        let name = path
            .file_name()
            .or_else(|| real_path.file_name())
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_default();
        if name.is_empty() {
            return json!({ "ok": false, "reason": "invalid" });
        }
        let _life = self.lifecycle_lock.lock().expect("sql-local lifecycle");
        if self.page() != page {
            return json!({ "ok": false, "reason": "canceled" });
        }
        self.close_active_engine(CLOSE_WAIT);
        let mut guard = self.inner.lock().expect("sql-local mutex");
        if guard.page != page {
            return json!({ "ok": false, "reason": "canceled" });
        }
        guard.mounted = Some(MountedFolderState {
            root_id,
            name: name.clone(),
            path,
            real_path,
        });
        json!({ "ok": true, "folder": { "name": name, "readOnly": true } })
    }

    pub fn unmount_folder(&self) -> Value {
        let _life = self.lifecycle_lock.lock().expect("sql-local lifecycle");
        let had = self
            .inner
            .lock()
            .expect("sql-local mutex")
            .mounted
            .take()
            .is_some();
        if had {
            self.close_active_engine(CLOSE_WAIT);
        }
        json!({ "ok": true })
    }

    pub fn stop_for_root(&self, root_id: &str) {
        let _life = self.lifecycle_lock.lock().expect("sql-local lifecycle");
        let should_clear = self
            .inner
            .lock()
            .expect("sql-local mutex")
            .mounted
            .as_ref()
            .is_some_and(|m| m.root_id.as_deref() == Some(root_id));
        if should_clear {
            self.inner.lock().expect("sql-local mutex").mounted = None;
            self.close_active_engine(CLOSE_WAIT);
        }
    }

    pub fn stop_all(&self) {
        self.disposed.store(true, Ordering::SeqCst);
        let _life = self.lifecycle_lock.lock().expect("sql-local lifecycle");
        self.close_active_engine(CLOSE_WAIT);
    }

    pub fn release_page(&self) {
        {
            let mut guard = self.inner.lock().expect("sql-local mutex");
            guard.page += 1;
            guard.mounted = None;
        }
        // Runs in the page-load handler, so it waits for no statement and no open in progress.
        self.close_active_engine(Duration::ZERO);
    }

    /// Detaches the engine at once and closes it in the background, waiting at most `limit`.
    fn close_active_engine(&self, limit: Duration) {
        let (connections, engine) = {
            let mut guard = self.inner.lock().expect("sql-local mutex");
            let connections: Vec<Arc<LocalConnHandle>> =
                guard.connections.drain().map(|(_, c)| c).collect();
            guard.streams.clear();
            (connections, guard.engine.take())
        };
        if engine.is_none() && connections.is_empty() {
            return;
        }
        finish_within(limit, move || {
            connections.iter().for_each(|connection| connection.stop());
            if let Some(engine) = engine {
                engine.close();
            }
        });
    }

    /// True when the page that asked is no longer there to use the answer.
    fn is_gone(&self, page: u64) -> bool {
        self.disposed.load(Ordering::SeqCst) || self.page() != page
    }

    /// True once no engine of this process has the database file open.
    fn database_is_free(&self, limit: Duration) -> bool {
        let deadline = Instant::now() + limit;
        loop {
            let open = self.persistent_open.lock().expect("sql-local mutex");
            if open.strong_count() == 0 {
                return true;
            }
            drop(open);
            if Instant::now() >= deadline {
                return false;
            }
            thread::sleep(Duration::from_millis(10));
        }
    }

    fn run_dir(&self) -> Result<PathBuf, String> {
        if let Some((dir, _)) = self.run_dir.get() {
            return Ok(dir.clone());
        }
        let claimed = claim_run_dir(&self.root_dir)?;
        Ok(self.run_dir.get_or_init(|| claimed).0.clone())
    }

    pub fn owns_engine(&self, engine_id: &str) -> bool {
        self.inner
            .lock()
            .expect("sql-local mutex")
            .engine
            .as_ref()
            .is_some_and(|e| e.id == engine_id)
    }

    pub fn open(&self, persist: bool) -> Value {
        if self.disposed.load(Ordering::SeqCst) {
            return err_reply(ENGINE_GONE_MESSAGE, Some("engine-gone"));
        }
        let page = self.page();
        let _life = loop {
            let life = self.lifecycle_lock.lock().expect("sql-local lifecycle");
            if self.is_gone(page) {
                return err_reply(ENGINE_GONE_MESSAGE, Some("engine-gone"));
            }
            self.close_active_engine(CLOSE_WAIT);
            if !persist || self.database_is_free(CLOSE_WAIT) {
                break life;
            }
            drop(life);
            // A stopped statement still holds the file. Opening in memory instead would hide the
            // saved tables and lose the new ones.
            while !self.database_is_free(Duration::from_millis(200)) {
                if self.is_gone(page) {
                    return err_reply(ENGINE_GONE_MESSAGE, Some("engine-gone"));
                }
            }
        };

        let engine_id = generate_uuid_v4();
        let run_dir = match self.run_dir() {
            Ok(dir) => dir,
            Err(message) => return err_reply(&message, None),
        };
        let files_dir = run_dir.join("files").join(&engine_id);
        let temp_dir = run_dir.join("tmp").join(&engine_id);
        if let Err(e) = fs::create_dir_all(&files_dir).and_then(|()| fs::create_dir_all(&temp_dir))
        {
            return err_reply(&e.to_string(), None);
        }
        let real_files_dir = fs::canonicalize(&files_dir).unwrap_or_else(|_| files_dir.clone());
        let mounted = self.inner.lock().expect("sql-local mutex").mounted.clone();

        let temp_dir_str = duckdb_path_str(&temp_dir);
        let build_cfg = || -> Result<Config, duckdb::Error> {
            Config::default()
                .enable_autoload_extension(false)?
                .with("allow_persistent_secrets", "false")?
                .with("temp_directory", &temp_dir_str)?
                .max_memory("50%")?
                .with("max_temp_directory_size", "16GiB")
        };

        let mut storage_mode = "memory";
        let base_conn = if persist {
            let db_file = self.db_path();
            if let Ok(cfg) = build_cfg().and_then(|c| c.access_mode(AccessMode::ReadWrite))
                && let Ok(conn) = Connection::open_with_flags(&db_file, cfg)
            {
                storage_mode = "opfs";
                conn
            } else {
                match build_cfg().and_then(Connection::open_in_memory_with_flags) {
                    Ok(c) => c,
                    Err(e) => return err_reply(&e.to_string(), None),
                }
            }
        } else {
            match build_cfg().and_then(Connection::open_in_memory_with_flags) {
                Ok(c) => c,
                Err(e) => return err_reply(&e.to_string(), None),
            }
        };

        let mut allowed_dirs: Vec<String> = Vec::new();
        for p in [files_dir.as_path(), real_files_dir.as_path()] {
            let s = duckdb_path_str(p);
            if !allowed_dirs.contains(&s) {
                allowed_dirs.push(s);
            }
        }
        if let Some(ref m) = mounted {
            for p in [m.path.as_path(), m.real_path.as_path()] {
                let s = duckdb_path_str(p);
                if !allowed_dirs.contains(&s) {
                    allowed_dirs.push(s);
                }
            }
        }
        let allowed_sql = format!(
            "SET allowed_directories=[{}]",
            allowed_dirs
                .iter()
                .map(|d| duckdb_literal(d))
                .collect::<Vec<_>>()
                .join(", ")
        );
        let setup_res = base_conn
            .execute_batch(&allowed_sql)
            .and_then(|()| base_conn.execute_batch("SET enable_external_access=false"))
            .and_then(|()| base_conn.execute_batch("SET lock_configuration=true"));
        if let Err(e) = setup_res {
            drop(base_conn);
            let _ = fs::remove_dir_all(&files_dir);
            let _ = fs::remove_dir_all(&temp_dir);
            return err_reply(&e.to_string(), None);
        }

        let version = base_conn
            .version()
            .unwrap_or_else(|_| duckdb_version_string());
        let _ = DUCKDB_VERSION.set(version.clone());

        let mut strip_dirs = vec![duckdb_path_str(&files_dir)];
        let real_str = duckdb_path_str(&real_files_dir);
        if !strip_dirs.contains(&real_str) {
            strip_dirs.push(real_str);
        }

        let mounted_json = mounted
            .as_ref()
            .map(|m| json!({ "name": m.name, "readOnly": true }))
            .unwrap_or(Value::Null);
        let files_dir_str = duckdb_path_str(&files_dir);

        let database = Arc::new(());
        if storage_mode == "opfs" {
            *self.persistent_open.lock().expect("sql-local mutex") = Arc::downgrade(&database);
        }
        let engine = LocalEngine {
            id: engine_id.clone(),
            base_conn,
            database,
            persistent: storage_mode == "opfs",
            files_dir,
            temp_dir,
            strip_dirs,
            mounted,
            files: HashMap::new(),
            conn_ids: HashSet::new(),
        };
        let unwanted = {
            let mut guard = self.inner.lock().expect("sql-local mutex");
            if guard.page == page {
                guard.engine = Some(engine);
                None
            } else {
                Some(engine)
            }
        };
        if let Some(unwanted) = unwanted {
            unwanted.close();
            return err_reply(ENGINE_GONE_MESSAGE, Some("engine-gone"));
        }

        ok_reply(json!({
            "engineId": engine_id,
            "storageMode": storage_mode,
            "version": version,
            "filesDir": files_dir_str,
            "mountedFolder": mounted_json,
        }))
    }

    pub fn connect(&self, engine_id: &str) -> Value {
        if !is_sql_local_id(engine_id) {
            return err_reply(ENGINE_GONE_MESSAGE, Some("engine-gone"));
        }
        let mut guard = self.inner.lock().expect("sql-local mutex");
        let Some(ref mut engine) = guard.engine else {
            return err_reply(ENGINE_GONE_MESSAGE, Some("engine-gone"));
        };
        if engine.id != engine_id {
            return err_reply(ENGINE_GONE_MESSAGE, Some("engine-gone"));
        }
        if engine.conn_ids.len() >= SQL_LOCAL_MAX_CONNECTIONS {
            return err_reply("Too many open SQL connections.", None);
        }
        let cloned = match engine.base_conn.try_clone() {
            Ok(c) => c,
            Err(e) => return err_reply(&e.to_string(), None),
        };
        let conn_id = generate_uuid_v4();
        let handle = LocalConnHandle::spawn(engine, cloned);
        engine.conn_ids.insert(conn_id.clone());
        guard.connections.insert(conn_id.clone(), handle);
        ok_reply(Value::String(conn_id))
    }

    fn prepare_sql_for_connection(
        &self,
        connection_id: &str,
        sql: &str,
    ) -> Result<(Arc<LocalConnHandle>, String), Value> {
        let (handle, mounted, files_dir) = {
            let guard = self.inner.lock().expect("sql-local mutex");
            let Some(handle) = guard.connections.get(connection_id).cloned() else {
                let has_engine = guard.engine.is_some();
                return Err(if has_engine {
                    err_reply("The SQL connection is closed.", None)
                } else {
                    err_reply(ENGINE_GONE_MESSAGE, Some("engine-gone"))
                });
            };
            let Some(ref engine) = guard.engine else {
                return Err(err_reply(ENGINE_GONE_MESSAGE, Some("engine-gone")));
            };
            if engine.id != handle.engine_id {
                return Err(err_reply(ENGINE_GONE_MESSAGE, Some("engine-gone")));
            }
            (handle, engine.mounted.clone(), engine.files_dir.clone())
        };

        let prepared_sql = if let Some(ref m) = mounted {
            let prep = prepare_mounted_local_sql(
                sql,
                &duckdb_path_str(&m.real_path),
                &duckdb_path_str(&files_dir),
            )
            .map_err(|msg| err_reply(&msg, None))?;
            self.validate_mounted_refs(m, &prep.referenced_paths)
                .map_err(|msg| err_reply(&msg, None))?;
            prep.sql
        } else {
            sql.to_string()
        };

        Ok((handle, prepared_sql))
    }

    fn validate_mounted_refs(
        &self,
        mounted: &MountedFolderState,
        refs: &[String],
    ) -> Result<(), String> {
        let lexical_root = normalize_lexical_path(Path::new(&duckdb_path_str(&mounted.path)));
        let real_root = normalize_lexical_path(&without_macos_temp_firmlink(Path::new(
            &duckdb_path_str(&mounted.real_path),
        )));
        for raw in refs {
            let candidate = normalize_lexical_path(&without_macos_temp_firmlink(Path::new(
                &duckdb_path_str(Path::new(raw)),
            )));
            let in_real = within_root(&candidate, &real_root);
            let in_lexical = within_root(&candidate, &lexical_root);
            if !in_real && !in_lexical {
                return Err(
                    "Permission Error: File path is outside the mounted folder.".to_string()
                );
            }
            let rel = if in_real {
                candidate.strip_prefix(&real_root).unwrap_or(Path::new(""))
            } else {
                candidate
                    .strip_prefix(&lexical_root)
                    .unwrap_or(Path::new(""))
            };
            let lexical_target = lexical_root.join(rel);
            if self.sandbox.is_path_blocked(&lexical_target) {
                return Err("Permission Error: Access to protected folders is blocked.".to_string());
            }
            let segs: Vec<String> = rel
                .iter()
                .map(|s| s.to_string_lossy().into_owned())
                .collect();
            let glob_idx = segs
                .iter()
                .position(|s| s.contains('*') || s.contains('?') || s.contains('['));
            match glob_idx {
                None => {
                    assert_real_target_within(&real_root.join(rel), &real_root)?;
                }
                Some(idx) => {
                    let mut base = real_root.clone();
                    for s in &segs[..idx] {
                        base.push(s);
                    }
                    assert_real_target_within(&base, &real_root)?;
                    let recursive =
                        segs[idx..].iter().any(|s| s.contains("**")) || idx + 1 < segs.len();
                    let mut count = 0usize;
                    let mut visited = HashSet::new();
                    self.walk_mounted_dir_guard(
                        &base,
                        &real_root,
                        &lexical_root,
                        recursive,
                        &mut count,
                        &mut visited,
                    )?;
                }
            }
        }
        Ok(())
    }

    fn walk_mounted_dir_guard(
        &self,
        dir: &Path,
        real_root: &Path,
        lexical_root: &Path,
        recursive: bool,
        count: &mut usize,
        visited: &mut HashSet<PathBuf>,
    ) -> Result<(), String> {
        let real_dir = fs::canonicalize(dir)
            .map(|p| normalize_lexical_path(&without_macos_temp_firmlink(&p)))
            .unwrap_or_else(|_| normalize_lexical_path(dir));
        if !visited.insert(real_dir) {
            return Ok(());
        }
        let Ok(entries) = fs::read_dir(dir) else {
            return Ok(());
        };
        for entry in entries.flatten() {
            *count += 1;
            if *count > MAX_MOUNTED_SCAN_ENTRIES {
                return Err(
                    "Permission Error: Mounted folder glob matched too many directory entries."
                        .to_string(),
                );
            }
            let full = entry.path();
            let norm_full = normalize_lexical_path(&without_macos_temp_firmlink(&full));
            let rel = norm_full.strip_prefix(real_root).unwrap_or(Path::new(""));
            if self.sandbox.is_path_blocked(&lexical_root.join(rel)) {
                return Err("Permission Error: Access to protected folders inside the mounted directory is blocked.".to_string());
            }
            let Ok(ft) = entry.file_type() else {
                continue;
            };
            if ft.is_symlink() {
                assert_real_target_within(&full, real_root)?;
                if recursive && fs::metadata(&full).is_ok_and(|m| m.is_dir()) {
                    self.walk_mounted_dir_guard(
                        &full,
                        real_root,
                        lexical_root,
                        true,
                        count,
                        visited,
                    )?;
                }
            } else if recursive && ft.is_dir() {
                self.walk_mounted_dir_guard(&full, real_root, lexical_root, true, count, visited)?;
            }
        }
        Ok(())
    }

    /// Ends the connection's result and queues the command in one step, so a later command always
    /// finds the result of the one before it, even while that is still opening.
    fn send_command(
        &self,
        connection_id: &str,
        handle: &LocalConnHandle,
        command: WorkerCmd,
        stream: Option<ActiveStreamHandle>,
    ) -> Result<(), Value> {
        let mut guard = self.inner.lock().expect("sql-local mutex");
        if let Some(replaced) = handle.detach_stream() {
            guard.streams.remove(&replaced);
        }
        if stream.is_some() && guard.streams.len() >= SQL_LOCAL_MAX_STREAMS {
            return Err(err_reply("Too many open SQL results.", None));
        }
        if !guard.connections.contains_key(connection_id) || handle.cmd_tx.send(command).is_err() {
            return Err(err_reply("The SQL connection is closed.", None));
        }
        if let Some(stream) = stream {
            guard
                .streams
                .insert(stream.stream_id.clone(), connection_id.to_string());
            *handle.active_stream.lock().expect("local stream mutex") = Some(stream);
        }
        Ok(())
    }

    pub fn query(&self, connection_id: &str, sql: &str) -> Value {
        if !is_sql_local_id(connection_id) {
            return err_reply("The SQL connection is closed.", None);
        }
        let (handle, prepared_sql) = match self.prepare_sql_for_connection(connection_id, sql) {
            Ok(v) => v,
            Err(e) => return e,
        };
        let (reply_tx, reply_rx) = mpsc::channel();
        let command = WorkerCmd::Query {
            sql: prepared_sql,
            reply: reply_tx,
        };
        if let Err(refused) = self.send_command(connection_id, &handle, command, None) {
            return refused;
        }
        match reply_rx.recv() {
            Ok(Ok(val)) => ok_reply(val),
            Ok(Err(msg)) => err_reply(&msg, None),
            Err(_) => err_reply(ENGINE_GONE_MESSAGE, Some("engine-gone")),
        }
    }

    pub fn stream(&self, connection_id: &str, sql: &str) -> Value {
        if !is_sql_local_id(connection_id) {
            return err_reply("The SQL connection is closed.", None);
        }
        let (handle, prepared_sql) = match self.prepare_sql_for_connection(connection_id, sql) {
            Ok(v) => v,
            Err(e) => return e,
        };
        let stream_id = generate_uuid_v4();
        let (open_tx, open_rx) = mpsc::channel();
        let (pull_tx, pull_rx) = mpsc::channel();
        let command = WorkerCmd::Stream {
            sql: prepared_sql,
            open_reply: open_tx,
            pull_rx,
        };
        let stream = ActiveStreamHandle {
            stream_id: stream_id.clone(),
            pull_tx,
        };
        if let Err(refused) = self.send_command(connection_id, &handle, command, Some(stream)) {
            return refused;
        }
        let opened = open_rx.recv();
        let replaced = !self
            .inner
            .lock()
            .expect("sql-local mutex")
            .streams
            .contains_key(&stream_id);
        match opened {
            Ok(Ok(_)) if replaced => err_reply(RESULT_CLOSED_MESSAGE, None),
            Ok(Ok(columns)) => ok_reply(json!({
                "streamId": stream_id,
                "columns": columns,
            })),
            Ok(Err(msg)) => {
                self.cleanup_stream(&stream_id);
                err_reply(&msg, None)
            }
            Err(_) => err_reply(ENGINE_GONE_MESSAGE, Some("engine-gone")),
        }
    }

    pub fn next(&self, stream_id: &str) -> Value {
        if !is_sql_local_id(stream_id) {
            return err_reply(RESULT_CLOSED_MESSAGE, None);
        }
        let pull_tx = {
            let guard = self.inner.lock().expect("sql-local mutex");
            let Some(conn_id) = guard.streams.get(stream_id) else {
                return if guard.engine.is_some() {
                    err_reply(RESULT_CLOSED_MESSAGE, None)
                } else {
                    err_reply(ENGINE_GONE_MESSAGE, Some("engine-gone"))
                };
            };
            let Some(handle) = guard.connections.get(conn_id) else {
                return err_reply(RESULT_CLOSED_MESSAGE, None);
            };
            let active = handle.active_stream.lock().expect("local stream mutex");
            match active.as_ref() {
                Some(s) if s.stream_id == stream_id => s.pull_tx.clone(),
                _ => return err_reply(RESULT_CLOSED_MESSAGE, None),
            }
        };

        let (reply_tx, reply_rx) = mpsc::channel();
        if pull_tx.send(StreamPull::Next(reply_tx)).is_err() {
            self.cleanup_stream(stream_id);
            return err_reply(RESULT_CLOSED_MESSAGE, None);
        }
        match reply_rx.recv() {
            Ok(Ok(Some(rows))) => ok_reply(Value::Array(rows)),
            Ok(Ok(None)) => {
                self.cleanup_stream(stream_id);
                ok_reply(Value::Null)
            }
            Ok(Err(msg)) => {
                self.cleanup_stream(stream_id);
                err_reply(&msg, None)
            }
            Err(_) => {
                self.cleanup_stream(stream_id);
                err_reply(RESULT_CLOSED_MESSAGE, None)
            }
        }
    }

    fn cleanup_stream(&self, stream_id: &str) {
        let mut guard = self.inner.lock().expect("sql-local mutex");
        if let Some(conn_id) = guard.streams.remove(stream_id)
            && let Some(handle) = guard.connections.get(&conn_id)
        {
            let mut active = handle.active_stream.lock().expect("local stream mutex");
            if active.as_ref().is_some_and(|s| s.stream_id == stream_id) {
                *active = None;
            }
        }
    }

    pub fn cancel(&self, connection_id: &str) -> Value {
        if !is_sql_local_id(connection_id) {
            return err_reply("The SQL connection is closed.", None);
        }
        let guard = self.inner.lock().expect("sql-local mutex");
        let Some(handle) = guard.connections.get(connection_id) else {
            return if guard.engine.is_some() {
                err_reply("The SQL connection is closed.", None)
            } else {
                err_reply(ENGINE_GONE_MESSAGE, Some("engine-gone"))
            };
        };
        handle.interrupt.interrupt();
        ok_reply(Value::Bool(true))
    }

    pub fn close_connection(&self, connection_id: &str) -> Value {
        let removed = {
            let mut guard = self.inner.lock().expect("sql-local mutex");
            let conn = guard.connections.remove(connection_id);
            if let Some(ref c) = conn {
                if let Some(ref mut engine) = guard.engine {
                    engine.conn_ids.remove(connection_id);
                }
                guard.streams.retain(|_, cid| cid != connection_id);
                let _ = c.detach_stream();
            }
            conn
        };
        if let Some(conn) = removed {
            finish_within(CLOSE_WAIT, move || conn.stop());
        }
        ok_reply(Value::Null)
    }

    pub fn register_file_ipc(
        &self,
        engine_id: &str,
        name: &str,
        raw_bytes: Option<&Value>,
    ) -> Value {
        let Some(bytes) = raw_bytes.and_then(decode_ipc_bytes) else {
            return err_reply("Invalid file bytes.", None);
        };
        match self.register_raw_file(engine_id, name, &bytes) {
            Ok(()) => ok_reply(Value::Null),
            Err(msg) => err_reply(&msg, None),
        }
    }

    pub fn register_empty_file(&self, engine_id: &str, name: &str) -> Value {
        match self.register_raw_file(engine_id, name, &[]) {
            Ok(()) => ok_reply(Value::Null),
            Err(msg) => err_reply(&msg, None),
        }
    }

    pub fn register_raw_file(
        &self,
        engine_id: &str,
        name: &str,
        bytes: &[u8],
    ) -> Result<(), String> {
        if !is_sql_local_id(engine_id) {
            return Err(ENGINE_GONE_MESSAGE.to_string());
        }
        if !is_sql_local_file_name(name) {
            return Err("Invalid file name.".to_string());
        }
        if bytes.len() > SQL_LOCAL_MAX_FILE_BYTES {
            return Err("File exceeds the 256 MiB limit.".to_string());
        }
        let target_path = {
            let mut guard = self.inner.lock().expect("sql-local mutex");
            let Some(ref mut engine) = guard.engine else {
                return Err(ENGINE_GONE_MESSAGE.to_string());
            };
            if engine.id != engine_id {
                return Err(ENGINE_GONE_MESSAGE.to_string());
            }
            let used: usize = engine
                .files
                .iter()
                .filter(|(k, _)| k.as_str() != name)
                .map(|(_, &sz)| sz)
                .sum();
            if used.saturating_add(bytes.len()) > ENGINE_FILE_BYTES {
                return Err("The SQL engine holds too many registered files.".to_string());
            }
            engine.files.insert(name.to_string(), bytes.len());
            engine.files_dir.join(name)
        };

        let write_res = write_no_follow(&target_path, bytes);
        if let Err(err) = write_res {
            let mut guard = self.inner.lock().expect("sql-local mutex");
            if let Some(ref mut engine) = guard.engine
                && engine.id == engine_id
            {
                engine.files.remove(name);
            }
            return Err(err.to_string());
        }
        Ok(())
    }

    pub fn drop_file(&self, engine_id: &str, name: &str) -> Value {
        match self.drop_raw_file(engine_id, name) {
            Ok(()) => ok_reply(Value::Null),
            Err(msg) => err_reply(&msg, None),
        }
    }

    pub fn drop_raw_file(&self, engine_id: &str, name: &str) -> Result<(), String> {
        if !is_sql_local_id(engine_id) {
            return Err(ENGINE_GONE_MESSAGE.to_string());
        }
        if !is_sql_local_file_name(name) {
            return Err("Invalid file name.".to_string());
        }
        let path = {
            let mut guard = self.inner.lock().expect("sql-local mutex");
            let Some(ref mut engine) = guard.engine else {
                return Err(ENGINE_GONE_MESSAGE.to_string());
            };
            if engine.id != engine_id {
                return Err(ENGINE_GONE_MESSAGE.to_string());
            }
            engine.files.remove(name);
            engine.files_dir.join(name)
        };
        let _ = fs::remove_file(path);
        Ok(())
    }

    pub fn read_file(&self, engine_id: &str, name: &str) -> Value {
        if !is_sql_local_id(engine_id) {
            return err_reply(ENGINE_GONE_MESSAGE, Some("engine-gone"));
        }
        if !is_sql_local_file_name(name) {
            return err_reply("Invalid file name.", None);
        }
        let path = {
            let guard = self.inner.lock().expect("sql-local mutex");
            let Some(ref engine) = guard.engine else {
                return err_reply(ENGINE_GONE_MESSAGE, Some("engine-gone"));
            };
            if engine.id != engine_id {
                return err_reply(ENGINE_GONE_MESSAGE, Some("engine-gone"));
            }
            engine.files_dir.join(name)
        };
        match read_no_follow_bounded(&path, SQL_LOCAL_MAX_READ_BYTES) {
            Ok(bytes) => ok_reply(json!({ BYTES_TAG: base64_encode(&bytes) })),
            Err(msg) => err_reply(&msg, None),
        }
    }

    pub fn terminate(&self, engine_id: &str, force: bool) -> Value {
        let _life = self.lifecycle_lock.lock().expect("sql-local lifecycle");
        let matches = self
            .inner
            .lock()
            .expect("sql-local mutex")
            .engine
            .as_ref()
            .is_some_and(|e| e.id == engine_id);
        if matches {
            self.close_active_engine(if force { Duration::ZERO } else { CLOSE_WAIT });
        }
        ok_reply(Value::Null)
    }

    pub fn clear_database(&self) -> Value {
        let _life = self.lifecycle_lock.lock().expect("sql-local lifecycle");
        let in_use = self
            .inner
            .lock()
            .expect("sql-local mutex")
            .engine
            .as_ref()
            .is_some_and(|e| e.persistent);
        if in_use || !self.database_is_free(CLOSE_WAIT) {
            return err_reply("The SQL database is in use.", None);
        }
        for path in [self.db_path(), self.wal_path()] {
            if let Err(err) = fs::remove_file(path)
                && err.kind() != ErrorKind::NotFound
            {
                return err_reply(&err.to_string(), None);
            }
        }
        ok_reply(Value::Null)
    }

    pub fn database_bytes(&self) -> Value {
        let mut total = 0u64;
        let mut any = false;
        for p in [self.db_path(), self.wal_path()] {
            if let Ok(meta) = fs::metadata(&p)
                && meta.is_file()
            {
                total = total.saturating_add(meta.len());
                any = true;
            }
        }
        if any {
            ok_reply(json!(total))
        } else {
            ok_reply(Value::Null)
        }
    }
}

/// Claims a folder no other app instance sweeps while this process holds its lock.
fn claim_run_dir(root_dir: &Path) -> Result<(PathBuf, fs::File), String> {
    let runs = root_dir.join("runs");
    fs::create_dir_all(&runs).map_err(|e| e.to_string())?;
    let _sweep = lock_across_instances(&root_dir.join("runs.lock"))?;
    let dir = runs.join(generate_uuid_v4());
    fs::create_dir(&dir).map_err(|e| e.to_string())?;
    let owner = fs::File::create(dir.join("owner.lock")).map_err(|e| e.to_string())?;
    owner.lock().map_err(|e| e.to_string())?;
    Ok((dir, owner))
}

/// Removes the registered files and spill of runs whose process is gone.
fn sweep_finished_runs(root_dir: &Path) -> Result<(), String> {
    let _sweep = lock_across_instances(&root_dir.join("runs.lock"))?;
    let runs = fs::read_dir(root_dir.join("runs")).map_err(|e| e.to_string())?;
    for run in runs.flatten() {
        let owned = fs::File::open(run.path().join("owner.lock"))
            .is_ok_and(|owner| matches!(owner.try_lock(), Err(fs::TryLockError::WouldBlock)));
        if !owned {
            let _ = fs::remove_dir_all(run.path());
        }
    }
    Ok(())
}

fn ok_reply(value: Value) -> Value {
    json!({ "ok": true, "value": value })
}

fn err_reply(message: &str, code: Option<&str>) -> Value {
    let mut err = json!({ "message": message });
    if let Some(c) = code {
        err["code"] = Value::String(c.to_string());
    }
    json!({ "ok": false, "error": err })
}

fn decode_ipc_bytes(val: &Value) -> Option<Vec<u8>> {
    if let Some(b64) = val.get(BYTES_TAG).and_then(Value::as_str) {
        return base64_decode(b64);
    }
    if let Some(arr) = val.as_array() {
        let mut out = Vec::with_capacity(arr.len());
        for item in arr {
            let n = item.as_u64()?;
            if n > 255 {
                return None;
            }
            out.push(n as u8);
        }
        return Some(out);
    }
    None
}

fn within_root(candidate: &Path, root: &Path) -> bool {
    candidate == root || candidate.starts_with(root)
}

fn assert_real_target_within(candidate: &Path, real_root: &Path) -> Result<(), String> {
    if let Ok(resolved) = fs::canonicalize(candidate) {
        let norm = normalize_lexical_path(&without_macos_temp_firmlink(Path::new(
            &duckdb_path_str(&resolved),
        )));
        if !within_root(&norm, real_root) {
            return Err(
                "Permission Error: Symbolic links outside the mounted folder are not allowed."
                    .to_string(),
            );
        }
        return Ok(());
    }
    if fs::symlink_metadata(candidate).is_ok_and(|m| m.file_type().is_symlink()) {
        return Err(
            "Permission Error: Symbolic links outside the mounted folder are not allowed."
                .to_string(),
        );
    }
    let mut parent = candidate.parent();
    while let Some(p) = parent {
        if !within_root(p, real_root) || p == real_root {
            break;
        }
        if let Ok(resolved_parent) = fs::canonicalize(p) {
            let norm = normalize_lexical_path(&without_macos_temp_firmlink(Path::new(
                &duckdb_path_str(&resolved_parent),
            )));
            if !within_root(&norm, real_root) {
                return Err(
                    "Permission Error: Symbolic links outside the mounted folder are not allowed."
                        .to_string(),
                );
            }
            break;
        }
        parent = p.parent();
    }
    Ok(())
}

fn write_no_follow(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    let mut opts = fs::OpenOptions::new();
    opts.write(true).create(true).truncate(true);
    no_follow(&mut opts);
    let mut file = opts.open(path)?;
    file.write_all(bytes)
}

fn read_no_follow_bounded(path: &Path, max_bytes: usize) -> Result<Vec<u8>, String> {
    let mut opts = fs::OpenOptions::new();
    opts.read(true);
    no_follow(&mut opts);
    let mut file = opts.open(path).map_err(|e| e.to_string())?;
    let meta = file.metadata().map_err(|e| e.to_string())?;
    if meta.len() > max_bytes as u64 {
        return Err("The file DuckDB wrote is too large to read back.".to_string());
    }
    let mut buf = Vec::with_capacity(meta.len() as usize);
    Read::by_ref(&mut file)
        .take((max_bytes + 1) as u64)
        .read_to_end(&mut buf)
        .map_err(|e| e.to_string())?;
    if buf.len() > max_bytes {
        return Err("The file DuckDB wrote is too large to read back.".to_string());
    }
    Ok(buf)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn local_duckdb_opens_queries_streams_registers_files_and_persists() {
        let root = std::env::temp_dir().join(format!("lingua-sqllocal-{}", generate_uuid_v4()));
        fs::create_dir_all(&root).unwrap();
        let sandbox = Arc::new(FsSandbox::new(&root));
        let svc = SqlLocalService::new(&root, sandbox);

        let status = svc.status();
        assert_eq!(status["available"], true);
        assert!(status["version"].as_str().is_some_and(|v| !v.is_empty()));

        let opened = svc.open(true);
        assert_eq!(opened["ok"], true, "{opened}");
        assert_eq!(opened["value"]["storageMode"], "opfs");
        let engine_id = opened["value"]["engineId"].as_str().unwrap().to_string();
        let files_dir = opened["value"]["filesDir"].as_str().unwrap().to_string();

        let conn_res = svc.connect(&engine_id);
        assert_eq!(conn_res["ok"], true, "{conn_res}");
        let conn_id = conn_res["value"].as_str().unwrap().to_string();

        // Multi-statement query + typed columns + decimal/date formatting.
        let q = svc.query(
            &conn_id,
            "CREATE TABLE items (id INT, name VARCHAR, price DECIMAL(10,2), day DATE);
             INSERT INTO items VALUES (1, 'alpha', 12.50, DATE '2026-03-14'), (2, 'beta', 99.95, DATE '2026-03-15');
             SELECT id, name, price, day FROM items ORDER BY id;",
        );
        assert_eq!(q["ok"], true, "{q}");
        assert_eq!(q["value"]["rowCount"], 2);
        assert_eq!(q["value"]["rows"][0]["name"], "alpha");
        assert_eq!(q["value"]["rows"][0]["price"], "12.50");
        assert_eq!(q["value"]["rows"][0]["day"], "2026-03-14");

        // Stream query across batches.
        let st = svc.stream(&conn_id, "SELECT i FROM range(5) t(i)");
        assert_eq!(st["ok"], true, "{st}");
        let stream_id = st["value"]["streamId"].as_str().unwrap().to_string();
        let mut collected = Vec::new();
        loop {
            let page = svc.next(&stream_id);
            assert_eq!(page["ok"], true, "{page}");
            if page["value"].is_null() {
                break;
            }
            collected.extend(page["value"].as_array().unwrap().iter().cloned());
        }
        assert_eq!(collected.len(), 5);

        // Register CSV file via __linguaBytes, query it, and export via COPY TO -> read_file.
        let csv_b64 = base64_encode(b"k,v\n1,one\n2,two\n");
        let reg = svc.register_file_ipc(
            &engine_id,
            "lingua_import_test1.csv",
            Some(&json!({ BYTES_TAG: csv_b64 })),
        );
        assert_eq!(reg["ok"], true, "{reg}");
        let csv_path = Path::new(&files_dir).join("lingua_import_test1.csv");
        let csv_q = svc.query(
            &conn_id,
            &format!(
                "SELECT k, v FROM read_csv({}) ORDER BY k",
                duckdb_literal(&csv_path.to_string_lossy())
            ),
        );
        assert_eq!(csv_q["ok"], true, "{csv_q}");
        assert_eq!(csv_q["value"]["rows"][1]["v"], "two");

        // External file outside filesDir is blocked by enable_external_access=false.
        let outside = root.join("outside.csv");
        fs::write(&outside, "a\n1\n").unwrap();
        let blocked = svc.query(
            &conn_id,
            &format!(
                "SELECT * FROM read_csv({})",
                duckdb_literal(&outside.to_string_lossy())
            ),
        );
        assert_eq!(blocked["ok"], false, "{blocked}");

        // Clear database fails while persistent engine is open, succeeds after terminate.
        assert_eq!(svc.clear_database()["ok"], false);
        assert_eq!(svc.terminate(&engine_id, false)["ok"], true);
        assert!(svc.database_bytes()["value"].as_u64().unwrap_or(0) > 0);
        assert_eq!(svc.clear_database()["ok"], true);
        assert!(svc.database_bytes()["value"].is_null());

        svc.stop_all();
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn mounted_folder_allows_relative_scans_and_blocks_writes_and_symlinks() {
        let root = std::env::temp_dir().join(format!("lingua-sqlmount-{}", generate_uuid_v4()));
        let user_data = root.join("ud");
        let mount_dir = root.join("data");
        fs::create_dir_all(&user_data).unwrap();
        fs::create_dir_all(&mount_dir).unwrap();
        fs::write(
            mount_dir.join("sales.csv"),
            "region,total\nUS,100\nEU,250\n",
        )
        .unwrap();

        let sandbox = Arc::new(FsSandbox::new(&user_data));
        let svc = SqlLocalService::new(&user_data, sandbox);
        let mounted = svc.mount_folder(0, None, mount_dir.clone());
        assert_eq!(mounted["ok"], true, "{mounted}");

        let opened = svc.open(false);
        assert_eq!(opened["ok"], true, "{opened}");
        let engine_id = opened["value"]["engineId"].as_str().unwrap().to_string();
        let conn_id = svc.connect(&engine_id)["value"]
            .as_str()
            .unwrap()
            .to_string();

        let q = svc.query(
            &conn_id,
            "SELECT region, total FROM 'sales.csv' ORDER BY region",
        );
        assert_eq!(q["ok"], true, "{q}");
        assert_eq!(q["value"]["rows"][0]["region"], "EU");
        assert_eq!(q["value"]["rows"][1]["region"], "US");

        // Writing into mounted folder is rejected.
        let bad = svc.query(&conn_id, "COPY (SELECT 1) TO 'evil.csv'");
        assert_eq!(bad["ok"], false, "{bad}");

        svc.stop_all();
        let _ = fs::remove_dir_all(&root);
    }

    fn open_service(label: &str, persist: bool) -> (PathBuf, SqlLocalService, String, String) {
        let root = std::env::temp_dir().join(format!("lingua-{label}-{}", generate_uuid_v4()));
        fs::create_dir_all(&root).unwrap();
        let svc = SqlLocalService::new(&root, Arc::new(FsSandbox::new(&root)));
        let opened = svc.open(persist);
        let engine_id = opened["value"]["engineId"].as_str().unwrap().to_string();
        let conn_id = svc.connect(&engine_id)["value"]
            .as_str()
            .unwrap()
            .to_string();
        (root, svc, engine_id, conn_id)
    }

    #[test]
    fn a_statement_sent_while_a_result_opens_replaces_it() {
        let (root, svc, _, conn_id) = open_service("sqllocal-replace", false);
        let svc = Arc::new(svc);
        let first = {
            let (svc, conn_id) = (Arc::clone(&svc), conn_id.clone());
            thread::spawn(move || {
                svc.stream(&conn_id, "CREATE TABLE slow AS SELECT count(*) AS n FROM range(20000) a(i), range(1000) b(j) WHERE (i * j) % 7 = 3; SELECT n FROM slow")
            })
        };
        thread::sleep(std::time::Duration::from_millis(100));
        let (done_tx, done_rx) = mpsc::channel();
        {
            let svc = Arc::clone(&svc);
            thread::spawn(move || done_tx.send(svc.query(&conn_id, "SELECT 1 AS n")));
        }
        let second = done_rx
            .recv_timeout(std::time::Duration::from_secs(20))
            .expect("the second statement waits for the first result to be read");
        assert_eq!(second["value"]["rows"][0]["n"], 1, "{second}");
        let _ = first.join();
        svc.stop_all();
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn replacing_a_result_stops_the_work_still_computing_it() {
        let (root, svc, _, conn_id) = open_service("sqllocal-unread", false);
        let svc = Arc::new(svc);
        let opened = svc.stream(
            &conn_id,
            "SELECT count(*) AS n FROM range(1000000) a(i), range(1000) b(j) WHERE (i * j) % 7 = 3",
        );
        assert_eq!(opened["ok"], true, "{opened}");
        thread::sleep(Duration::from_millis(500));
        let (done_tx, done_rx) = mpsc::channel();
        {
            let svc = Arc::clone(&svc);
            thread::spawn(move || done_tx.send(svc.query(&conn_id, "SELECT 1 AS n")));
        }
        let next = done_rx
            .recv_timeout(Duration::from_secs(20))
            .expect("the next statement waits for the unread result to be computed");
        assert_eq!(next["value"]["rows"][0]["n"], 1, "{next}");
        svc.stop_all();
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn a_forced_restart_does_not_wait_for_a_statement_that_ignores_cancel() {
        let (root, svc, engine_id, conn_id) = open_service("sqllocal-force", false);
        let svc = Arc::new(svc);
        {
            let svc = Arc::clone(&svc);
            thread::spawn(move || {
                svc.query(&conn_id, "SELECT len(list_sort(range(3000000))) AS n")
            });
        }
        thread::sleep(std::time::Duration::from_millis(500));
        let started = std::time::Instant::now();
        svc.terminate(&engine_id, true);
        let reopened = svc.open(false);
        assert_eq!(reopened["ok"], true, "{reopened}");
        assert!(started.elapsed() < CLOSE_WAIT, "{:?}", started.elapsed());
        svc.stop_all();
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn a_second_instance_keeps_the_files_of_the_first() {
        let (root, svc, engine_id, _) = open_service("sqllocal-instances", false);
        svc.register_raw_file(&engine_id, "lingua_import_a.csv", b"k\n1\n")
            .unwrap();
        let second = SqlLocalService::new(&root, Arc::new(FsSandbox::new(&root)));
        assert_eq!(svc.read_file(&engine_id, "lingua_import_a.csv")["ok"], true);
        drop(second);
        // A process that ended without closing its engine leaves its folder to the next start.
        let run_files = |root: &Path| {
            fs::read_dir(root.join("sql-local").join("runs")).map_or(0, |runs| runs.count())
        };
        assert_eq!(run_files(&root), 1);
        drop(svc);
        SqlLocalService::new(&root, Arc::new(FsSandbox::new(&root)));
        assert_eq!(run_files(&root), 0);
        let _ = fs::remove_dir_all(&root);
    }

    #[cfg(unix)]
    #[test]
    fn clearing_the_database_reports_a_file_it_cannot_delete() {
        use std::os::unix::fs::PermissionsExt;
        let (root, svc, engine_id, _) = open_service("sqllocal-clear", true);
        svc.terminate(&engine_id, false);
        let folder = root.join("sql-local");
        fs::set_permissions(&folder, fs::Permissions::from_mode(0o500)).unwrap();
        let refused = svc.clear_database();
        fs::set_permissions(&folder, fs::Permissions::from_mode(0o700)).unwrap();
        assert_eq!(refused["ok"], false, "{refused}");
        assert_eq!(svc.clear_database()["ok"], true);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn reopening_the_saved_database_waits_for_a_statement_left_behind() {
        let (root, svc, engine_id, conn_id) = open_service("sqllocal-reopen", true);
        assert_eq!(
            svc.query(&conn_id, "CREATE TABLE kept AS SELECT 7 AS n")["ok"],
            true
        );
        // Stands for a statement that ignores its interrupt.
        let held = Arc::clone(&svc.inner.lock().unwrap().engine.as_ref().unwrap().database);
        svc.terminate(&engine_id, true);
        let reopened = thread::scope(|scope| {
            let opening = scope.spawn(|| svc.open(true));
            thread::sleep(CLOSE_WAIT + Duration::from_secs(1));
            drop(held);
            opening.join().unwrap()
        });
        assert_eq!(reopened["value"]["storageMode"], "opfs", "{reopened}");
        let conn_id = svc.connect(reopened["value"]["engineId"].as_str().unwrap());
        let kept = svc.query(conn_id["value"].as_str().unwrap(), "SELECT n FROM kept");
        assert_eq!(kept["value"]["rows"][0]["n"], 7, "{kept}");

        // Quitting does not wait for it.
        let held = Arc::clone(&svc.inner.lock().unwrap().engine.as_ref().unwrap().database);
        svc.terminate(reopened["value"]["engineId"].as_str().unwrap(), true);
        thread::scope(|scope| {
            let opening = scope.spawn(|| svc.open(true));
            thread::sleep(Duration::from_millis(200));
            svc.stop_all();
            assert_eq!(opening.join().unwrap()["error"]["code"], "engine-gone");
        });
        drop(held);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn a_reload_discards_what_the_old_page_was_still_opening() {
        let (root, svc, _, _) = open_service("sqllocal-reload", false);
        let folder = root.join("data");
        fs::create_dir_all(&folder).unwrap();
        let busy = svc.lifecycle_lock.lock().unwrap();
        thread::scope(|scope| {
            let mounting = scope.spawn(|| svc.mount_folder(0, None, folder.clone()));
            let opening = scope.spawn(|| svc.open(false));
            thread::sleep(Duration::from_millis(300));
            svc.release_page();
            drop(busy);
            assert_eq!(mounting.join().unwrap()["ok"], false);
            assert_eq!(opening.join().unwrap()["ok"], false);
        });
        assert_eq!(svc.mounted_folder(), Value::Null);
        assert!(svc.inner.lock().unwrap().engine.is_none());
        assert_eq!(svc.open(false)["ok"], true);
        svc.stop_all();
        let _ = fs::remove_dir_all(&root);
    }
}
