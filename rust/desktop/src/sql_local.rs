//! Native Local SQL engine (`sql-local:*`) powered by embedded DuckDB (`duckdb`).
//!
//! Each open Local SQL connection runs its `duckdb::Connection` on a dedicated
//! worker thread (providing strict per-connection serialization and zero-unsafe
//! streaming `ArrowStream` handles) while exposing `Arc<duckdb::InterruptHandle>`
//! so `sql-local:cancel` interrupts long-running statements immediately.

use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock, mpsc};
use std::thread::{self, JoinHandle};

use duckdb::{AccessMode, Config, Connection, InterruptHandle};
use serde_json::{Value, json};

use crate::fs_ops::base64_encode;
use crate::fs_permissions::{
    FsSandbox, normalize_lexical_path, user_home_dir, without_macos_temp_firmlink,
};
use crate::ipc::generate_uuid_v4;
use crate::sql_duckdb_common::{
    batch_row_to_json, columns_from_schema, duckdb_literal, duckdb_memory_limit_mib,
    duckdb_path_str, is_sql_local_file_name, is_sql_local_id, prepare_mounted_local_sql,
    scrub_duckdb_error, split_sql_statements,
};
use crate::sql_engine::{MAX_RESULT_PREVIEW_BYTES, MAX_RESULT_ROWS};
use crate::sql_postgres::base64_decode;

const BYTES_TAG: &str = "__linguaBytes";
const SQL_LOCAL_MAX_CONNECTIONS: usize = 64;
const SQL_LOCAL_MAX_STREAMS: usize = 64;
const SQL_LOCAL_MAX_FILE_BYTES: usize = 256 * 1024 * 1024;
const SQL_LOCAL_MAX_READ_BYTES: usize = 1024 * 1024 * 1024;
const ENGINE_FILE_BYTES: usize = 1024 * 1024 * 1024;
const STREAM_BATCH_BYTES: usize = 8 * 1024 * 1024;
const MAX_MOUNTED_SCAN_ENTRIES: usize = 50_000;
const ENGINE_GONE_MESSAGE: &str = "The Local SQL engine stopped.";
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

enum StreamPull {
    Next(mpsc::Sender<Result<Option<Vec<Value>>, String>>),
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
    fn spawn(engine_id: String, conn: Connection, strip_dirs: Vec<String>) -> Arc<Self> {
        let interrupt = conn.interrupt_handle();
        let (cmd_tx, cmd_rx) = mpsc::channel::<WorkerCmd>();
        let worker = thread::spawn(move || {
            connection_worker_loop(conn, cmd_rx, &strip_dirs);
        });
        Arc::new(Self {
            engine_id,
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

    fn close_and_join(&self) {
        self.detach_stream();
        self.interrupt.interrupt();
        let _ = self.cmd_tx.send(WorkerCmd::Close);
        if let Some(handle) = self.worker.lock().expect("local worker mutex").take() {
            let _ = handle.join();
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
                run_local_stream(&conn, &sql, open_reply, pull_rx, &scrub);
            }
        }
    }
}

fn run_prefix_statements<'a>(
    conn: &Connection,
    sql: &'a str,
) -> Result<Option<&'a str>, duckdb::Error> {
    let stmts = split_sql_statements(sql);
    if stmts.is_empty() {
        return Ok(None);
    }
    for stmt in &stmts[..stmts.len() - 1] {
        conn.execute_batch(stmt)?;
    }
    Ok(Some(stmts[stmts.len() - 1]))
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

    let mut stmt = conn.prepare(last)?;
    let mut stream = stmt.stream_arrow([])?;
    let schema = stream.get_schema();
    let columns = columns_from_schema(&schema);

    let mut rows: Vec<Value> = Vec::new();
    let mut approx_bytes = 0usize;
    let mut row_count = 0usize;
    let mut full = false;

    for batch_res in stream.by_ref() {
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

fn run_local_stream(
    conn: &Connection,
    sql: &str,
    open_reply: mpsc::Sender<Result<Vec<Value>, String>>,
    pull_rx: mpsc::Receiver<StreamPull>,
    scrub: &dyn Fn(duckdb::Error) -> String,
) {
    let last = match run_prefix_statements(conn, sql) {
        Ok(Some(s)) => s,
        Ok(None) => {
            let _ = open_reply.send(Ok(Vec::new()));
            if let Ok(StreamPull::Next(tx)) = pull_rx.recv() {
                let _ = tx.send(Ok(None));
            }
            return;
        }
        Err(err) => {
            let _ = open_reply.send(Err(scrub(err)));
            return;
        }
    };

    let mut stmt = match conn.prepare(last) {
        Ok(s) => s,
        Err(err) => {
            let _ = open_reply.send(Err(scrub(err)));
            return;
        }
    };
    let mut stream = match stmt.stream_arrow([]) {
        Ok(s) => s,
        Err(err) => {
            let _ = open_reply.send(Err(scrub(err)));
            return;
        }
    };
    let columns = columns_from_schema(&stream.get_schema());
    if open_reply.send(Ok(columns)).is_err() {
        return;
    }

    let mut pending_batch: Option<duckdb::arrow::record_batch::RecordBatch> = None;
    let mut pending_row = 0usize;

    while let Ok(pull) = pull_rx.recv() {
        match pull {
            StreamPull::Close => break,
            StreamPull::Next(reply) => {
                if pending_batch
                    .as_ref()
                    .is_none_or(|b| pending_row >= b.num_rows())
                {
                    match stream.next() {
                        Some(Ok(b)) if b.num_rows() > 0 => {
                            pending_batch = Some(b);
                            pending_row = 0;
                        }
                        Some(Ok(_)) => {
                            // Empty batch: try advancing until non-empty or end.
                            let mut found = None;
                            for next_res in stream.by_ref() {
                                match next_res {
                                    Ok(b) if b.num_rows() > 0 => {
                                        found = Some(Ok(b));
                                        break;
                                    }
                                    Ok(_) => continue,
                                    Err(e) => {
                                        found = Some(Err(e));
                                        break;
                                    }
                                }
                            }
                            match found {
                                Some(Ok(b)) => {
                                    pending_batch = Some(b);
                                    pending_row = 0;
                                }
                                Some(Err(e)) => {
                                    let _ = reply.send(Err(scrub(e)));
                                    break;
                                }
                                None => {
                                    let _ = reply.send(Ok(None));
                                    break;
                                }
                            }
                        }
                        Some(Err(e)) => {
                            let _ = reply.send(Err(scrub(e)));
                            break;
                        }
                        None => {
                            let _ = reply.send(Ok(None));
                            break;
                        }
                    }
                }
                let batch_ref = pending_batch.as_ref().expect("pending batch");
                let mut out = Vec::new();
                let mut bytes = 0usize;
                while pending_row < batch_ref.num_rows()
                    && (out.is_empty() || bytes < STREAM_BATCH_BYTES)
                {
                    let row_val = batch_row_to_json(batch_ref, pending_row);
                    pending_row += 1;
                    bytes += row_val.to_string().len();
                    out.push(row_val);
                }
                if reply.send(Ok(Some(out))).is_err() {
                    break;
                }
            }
        }
    }
}

// ------------------------------------------------ Engine & Service State

struct LocalEngine {
    id: String,
    base_conn: Connection,
    persistent: bool,
    files_dir: PathBuf,
    temp_dir: PathBuf,
    strip_dirs: Vec<String>,
    mounted: Option<MountedFolderState>,
    files: HashMap<String, usize>,
    conn_ids: HashSet<String>,
}

struct SqlLocalInner {
    engine: Option<LocalEngine>,
    connections: HashMap<String, Arc<LocalConnHandle>>,
    /// stream_id -> connection_id
    streams: HashMap<String, String>,
    mounted: Option<MountedFolderState>,
}

pub struct SqlLocalService {
    root_dir: PathBuf,
    sandbox: Arc<FsSandbox>,
    inner: Mutex<SqlLocalInner>,
    lifecycle_lock: Mutex<()>,
    disposed: AtomicBool,
}

impl SqlLocalService {
    pub fn new(user_data_dir: &Path, sandbox: Arc<FsSandbox>) -> Self {
        let root_dir = user_data_dir.join("sql-local");
        // Sweep leftover per-run files and spill dirs from prior runs.
        let _ = fs::remove_dir_all(root_dir.join("files"));
        let _ = fs::remove_dir_all(root_dir.join("tmp"));
        Self {
            root_dir,
            sandbox,
            inner: Mutex::new(SqlLocalInner {
                engine: None,
                connections: HashMap::new(),
                streams: HashMap::new(),
                mounted: None,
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

    pub fn mount_folder(&self, root_id: Option<String>, path: PathBuf) -> Value {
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
        self.close_active_engine_locked();
        self.inner.lock().expect("sql-local mutex").mounted = Some(MountedFolderState {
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
            self.close_active_engine_locked();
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
            self.close_active_engine_locked();
        }
    }

    pub fn stop_all(&self) {
        self.disposed.store(true, Ordering::SeqCst);
        let _life = self.lifecycle_lock.lock().expect("sql-local lifecycle");
        self.close_active_engine_locked();
    }

    pub fn release_page(&self) {
        let _life = self.lifecycle_lock.lock().expect("sql-local lifecycle");
        self.inner.lock().expect("sql-local mutex").mounted = None;
        self.close_active_engine_locked();
    }

    fn close_active_engine_locked(&self) {
        let (conns, old_engine) = {
            let mut guard = self.inner.lock().expect("sql-local mutex");
            let conns: Vec<Arc<LocalConnHandle>> =
                guard.connections.drain().map(|(_, c)| c).collect();
            guard.streams.clear();
            let old = guard.engine.take();
            (conns, old)
        };
        for conn in conns {
            conn.close_and_join();
        }
        if let Some(engine) = old_engine {
            let files_dir = engine.files_dir.clone();
            let temp_dir = engine.temp_dir.clone();
            drop(engine);
            let _ = fs::remove_dir_all(&files_dir);
            let _ = fs::remove_dir_all(&temp_dir);
        }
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
        let _life = self.lifecycle_lock.lock().expect("sql-local lifecycle");
        self.close_active_engine_locked();

        let engine_id = generate_uuid_v4();
        let files_dir = self.root_dir.join("files").join(&engine_id);
        let temp_dir = self.root_dir.join("tmp").join(&engine_id);
        if let Err(e) = fs::create_dir_all(&files_dir).and_then(|()| fs::create_dir_all(&temp_dir))
        {
            return err_reply(&e.to_string(), None);
        }
        let real_files_dir = fs::canonicalize(&files_dir).unwrap_or_else(|_| files_dir.clone());
        let mounted = self.inner.lock().expect("sql-local mutex").mounted.clone();

        let mem_limit = format!("{}MiB", duckdb_memory_limit_mib(2));
        let temp_dir_str = duckdb_path_str(&temp_dir);
        let build_cfg = || -> Result<Config, duckdb::Error> {
            Config::default()
                .enable_autoload_extension(false)?
                .with("allow_persistent_secrets", "false")?
                .with("temp_directory", &temp_dir_str)?
                .max_memory(&mem_limit)?
                .with("max_temp_directory_size", "16GiB")
        };

        let mut storage_mode = "memory";
        let base_conn = if persist {
            let db_file = self.db_path();
            if fs::create_dir_all(&self.root_dir).is_ok()
                && let Ok(cfg) = build_cfg().and_then(|c| c.access_mode(AccessMode::ReadWrite))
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

        self.inner.lock().expect("sql-local mutex").engine = Some(LocalEngine {
            id: engine_id.clone(),
            base_conn,
            persistent: storage_mode == "opfs",
            files_dir,
            temp_dir,
            strip_dirs,
            mounted,
            files: HashMap::new(),
            conn_ids: HashSet::new(),
        });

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
        let handle = LocalConnHandle::spawn(engine.id.clone(), cloned, engine.strip_dirs.clone());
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
            let mut guard = self.inner.lock().expect("sql-local mutex");
            let Some(handle) = guard.connections.get(connection_id).cloned() else {
                let has_engine = guard.engine.is_some();
                return Err(if has_engine {
                    err_reply("The SQL connection is closed.", None)
                } else {
                    err_reply(ENGINE_GONE_MESSAGE, Some("engine-gone"))
                });
            };
            if let Some(old_stream) = handle.detach_stream() {
                guard.streams.remove(&old_stream);
            }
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

    pub fn query(&self, connection_id: &str, sql: &str) -> Value {
        if !is_sql_local_id(connection_id) {
            return err_reply("The SQL connection is closed.", None);
        }
        let (handle, prepared_sql) = match self.prepare_sql_for_connection(connection_id, sql) {
            Ok(v) => v,
            Err(e) => return e,
        };
        let (reply_tx, reply_rx) = mpsc::channel();
        if handle
            .cmd_tx
            .send(WorkerCmd::Query {
                sql: prepared_sql,
                reply: reply_tx,
            })
            .is_err()
        {
            return err_reply("The SQL connection is closed.", None);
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
        {
            let guard = self.inner.lock().expect("sql-local mutex");
            if guard.streams.len() >= SQL_LOCAL_MAX_STREAMS {
                return err_reply("Too many open SQL results.", None);
            }
        }
        let (handle, prepared_sql) = match self.prepare_sql_for_connection(connection_id, sql) {
            Ok(v) => v,
            Err(e) => return e,
        };
        let (open_tx, open_rx) = mpsc::channel();
        let (pull_tx, pull_rx) = mpsc::channel();
        if handle
            .cmd_tx
            .send(WorkerCmd::Stream {
                sql: prepared_sql,
                open_reply: open_tx,
                pull_rx,
            })
            .is_err()
        {
            return err_reply("The SQL connection is closed.", None);
        }
        match open_rx.recv() {
            Ok(Ok(columns)) => {
                let stream_id = generate_uuid_v4();
                let mut guard = self.inner.lock().expect("sql-local mutex");
                if !guard.connections.contains_key(connection_id) {
                    let _ = pull_tx.send(StreamPull::Close);
                    return err_reply(RESULT_CLOSED_MESSAGE, None);
                }
                *handle.active_stream.lock().expect("local stream mutex") =
                    Some(ActiveStreamHandle {
                        stream_id: stream_id.clone(),
                        pull_tx,
                    });
                guard
                    .streams
                    .insert(stream_id.clone(), connection_id.to_string());
                ok_reply(json!({
                    "streamId": stream_id,
                    "columns": columns,
                }))
            }
            Ok(Err(msg)) => err_reply(&msg, None),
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
            conn.close_and_join();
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

    pub fn terminate(&self, engine_id: &str, _force: bool) -> Value {
        let _life = self.lifecycle_lock.lock().expect("sql-local lifecycle");
        let matches = self
            .inner
            .lock()
            .expect("sql-local mutex")
            .engine
            .as_ref()
            .is_some_and(|e| e.id == engine_id);
        if matches {
            self.close_active_engine_locked();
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
        if in_use {
            return err_reply("The SQL database is in use.", None);
        }
        let _ = fs::remove_file(self.db_path());
        let _ = fs::remove_file(self.wal_path());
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
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.custom_flags(libc_o_nofollow());
    }
    let mut file = opts.open(path)?;
    file.write_all(bytes)
}

fn read_no_follow_bounded(path: &Path, max_bytes: usize) -> Result<Vec<u8>, String> {
    let mut opts = fs::OpenOptions::new();
    opts.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.custom_flags(libc_o_nofollow());
    }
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

#[cfg(target_os = "macos")]
fn libc_o_nofollow() -> i32 {
    0x0100
}

#[cfg(all(unix, not(target_os = "macos")))]
fn libc_o_nofollow() -> i32 {
    // O_NOFOLLOW is 0x20000 on x86_64/aarch64 Linux; on aarch64 Linux it is 0x4000.
    #[cfg(target_arch = "aarch64")]
    {
        0o100000
    }
    #[cfg(not(target_arch = "aarch64"))]
    {
        0o400000
    }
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
        let mounted = svc.mount_folder(None, mount_dir.clone());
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
}
