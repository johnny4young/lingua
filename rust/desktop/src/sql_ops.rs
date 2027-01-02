use std::collections::{HashMap, HashSet, VecDeque};
#[cfg(test)]
use std::env;
use std::fs;
use std::io::ErrorKind;
use std::net::{SocketAddr, TcpStream, ToSocketAddrs};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, mpsc};
use std::thread;
use std::time::{Duration, Instant, SystemTime};

use regex::Regex;
use serde_json::{Map, Value, json};

use crate::fs_ops::{DialogBackend, system_time_to_iso};
use crate::fs_permissions::{
    BlockedPathFamily, FsSandbox, normalize_lexical_path, real_path_or_ancestor, user_home_dir,
    without_macos_temp_firmlink,
};
use crate::http_ops::{is_blocked_hostname, is_private_ip};
use crate::ipc::{generate_uuid_v4, write_private_file_atomic};
use crate::license_ops::LicenseService;
use crate::secrets_ops::{SecretVault, is_valid_secret_value, lock_across_instances};
use crate::sql_duckdb::DuckdbFilePool;
use crate::sql_duckdb_common::is_sql_local_id;
use crate::sql_engine::{
    GuardedConnection, MAX_PAGE_BYTES, MAX_PAGE_ROWS, MAX_QUERY_BYTES, MAX_QUERY_TIMEOUT_MS,
    ROW_EDIT_BUDGET_MS, RunControl, SqlDriver, SqlDriverError, SqlIntrospectRequest, SqlRunManager,
    SqliteAccess, SqliteDriver, build_row_edit_statements, closed_sql_result, edit_guard,
    failed_sql_run, is_socket_sql_engine, is_valid_run_id, is_write_sql_statement_on,
    parse_introspect_request, parse_row_edit_changes, parse_run_options, row_edit_problem,
    row_edit_table_from_detail, run_guard, sql_code_readings,
};
use crate::sql_http::{
    ClickHouseClient, D1Client, HttpQueryResult, LibsqlClient, NeonClient, PinnedHttpTransport,
    SslConfig, fresh_clickhouse_query_id,
};
use crate::sql_http_tls::check_settings;
use crate::sql_import::{
    ENV_FILES, LINGUA_EXPORT_FORMAT, MAX_ENV_BYTES, MAX_IMPORT_BYTES, checked_candidates,
    default_port_for, env_candidates, import_candidates, is_absolute_local_path, is_client_file,
    read_small_file, sibling_file,
};
use crate::sql_local::SqlLocalService;
use crate::sql_mssql::{MssqlClient, MssqlSessionPool};
use crate::sql_mysql::{MysqlClient, MysqlSessionPool};
use crate::sql_postgres::{PgClient, PgSessionPool};
use crate::sql_socket::{SocketClient, SocketConfig};
use crate::sql_ssh::{
    SshAuthSpec, SshHopSpec, SshTargetStore, SshTunnel, SshTunnelConfig, SshTunnelPool,
    ssh_agent_status,
};

const CONNECTIONS_FILE: &str = "sql-connections.json";
const CONNECTIONS_LOCK: &str = "sql-connections.lock";
/// Main-only field of a saved record: the vault ids of its passwords, by kind.
const SECRET_IDS: &str = "secretIds";
const SECRET_KINDS: [&str; 2] = ["database", "ssh"];
/// Paid plans have no limit.
const FREE_SAVED_CONNECTIONS: usize = 3;
const INTROSPECT_BUDGET: Duration = Duration::from_secs(30);
const MAX_ADHOC_CONNECTIONS: usize = 20;
const MAX_SESSION_SECRETS: usize = 128;
const DNS_LOOKUP_TIMEOUT: Duration = Duration::from_secs(5);
const TCP_TEST_TIMEOUT: Duration = Duration::from_secs(5);

const SQL_REMOTE_ENGINES: &[&str] = &[
    "postgres",
    "mysql",
    "sqlite",
    "duckdb",
    "sqlserver",
    "clickhouse",
    "libsql",
    "neon",
    "d1",
];

const MAX_CROSS_SOURCE_ROWS: usize = 100_000;
const MAX_CROSS_SOURCE_BYTES: usize = 64 * 1024 * 1024;
const STAGE_FETCH_BATCH_ROWS: usize = 5_000;
const STAGE_FETCH_BATCH_BYTES: usize = 16 * 1024 * 1024;
const MAX_REMEMBERED_STAGE_CANCELS: usize = 128;

struct ActiveStage {
    run_id: String,
    aborted: AtomicBool,
}

#[derive(Debug, Clone, Default)]
struct StoredSecrets {
    database: Option<String>,
    ssh: Option<String>,
}

pub struct SqlService {
    user_data_dir: PathBuf,
    sandbox: Arc<FsSandbox>,
    dialogs: Arc<dyn DialogBackend>,
    license: Arc<LicenseService>,
    secrets: Arc<SecretVault>,
    sql_local: Arc<SqlLocalService>,
    saved_connections: Mutex<Vec<Value>>,
    adhoc_connections: Mutex<Vec<Value>>,
    session_secrets: Mutex<HashMap<String, StoredSecrets>>,
    keep_on_success: Mutex<HashSet<String>>,
    keep_ssh_on_success: Mutex<HashSet<String>>,
    ssh_targets: Arc<SshTargetStore>,
    ssh_tunnels: Arc<SshTunnelPool>,
    mutation_lock: Mutex<()>,
    runs: SqlRunManager,
    pg_sessions: Arc<PgSessionPool>,
    mysql_sessions: Arc<MysqlSessionPool>,
    mssql_sessions: Arc<MssqlSessionPool>,
    duckdb_sessions: Arc<DuckdbFilePool>,
    active_stages: Mutex<HashMap<String, Arc<ActiveStage>>>,
    early_stage_cancels: Mutex<VecDeque<String>>,
}

/// A new keychain id for every password. The saved record names the one it uses, so writing that
/// record switches connection and passwords at once, and an old password cannot reach a new target.
fn fresh_secret_id(conn_id: &str, kind: &str) -> String {
    format!("db.{conn_id}.{kind}.{}", generate_uuid_v4())
}

fn secret_ref<'a>(conn: &'a Value, kind: &str) -> Option<&'a str> {
    conn[SECRET_IDS][kind].as_str()
}

impl SqlService {
    pub fn new(
        user_data_dir: PathBuf,
        sandbox: Arc<FsSandbox>,
        dialogs: Arc<dyn DialogBackend>,
        license: Arc<LicenseService>,
        secrets: Arc<SecretVault>,
    ) -> Self {
        let saved = read_connections(&user_data_dir)
            .ok()
            .flatten()
            .unwrap_or_default()
            .listed;
        let ssh_targets = Arc::new(SshTargetStore::new(&user_data_dir, Arc::clone(&sandbox)));
        let sql_local = Arc::new(SqlLocalService::new(&user_data_dir, Arc::clone(&sandbox)));
        Self {
            user_data_dir,
            sandbox,
            dialogs,
            license,
            secrets,
            sql_local,
            saved_connections: Mutex::new(saved),
            adhoc_connections: Mutex::new(Vec::new()),
            session_secrets: Mutex::new(HashMap::new()),
            keep_on_success: Mutex::new(HashSet::new()),
            keep_ssh_on_success: Mutex::new(HashSet::new()),
            ssh_targets,
            ssh_tunnels: Arc::new(SshTunnelPool::default()),
            mutation_lock: Mutex::new(()),
            runs: SqlRunManager::default(),
            pg_sessions: Arc::new(PgSessionPool::default()),
            mysql_sessions: Arc::new(MysqlSessionPool::default()),
            mssql_sessions: Arc::new(MssqlSessionPool::default()),
            duckdb_sessions: Arc::new(DuckdbFilePool::default()),
            active_stages: Mutex::new(HashMap::new()),
            early_stage_cancels: Mutex::new(VecDeque::new()),
        }
    }

    /// The page went away: nothing can cancel or page its runs any more.
    pub fn release_page(&self) {
        self.cancel_all_stages();
        self.runs.stop_runs();
        self.sql_local.release_page();
    }

    pub fn stop_all(&self) {
        self.cancel_all_stages();
        self.runs.stop_all();
        self.pg_sessions.stop_all();
        self.mysql_sessions.stop_all();
        self.mssql_sessions.stop_all();
        self.duckdb_sessions.stop_all();
        self.ssh_tunnels.stop_all();
        self.sql_local.stop_all();
    }

    pub fn stop_for_root(&self, root_id: &str) {
        self.sql_local.stop_for_root(root_id);
    }

    fn cancel_all_stages(&self) {
        self.early_stage_cancels
            .lock()
            .expect("stage cancels mutex")
            .clear();
        let active: Vec<Arc<ActiveStage>> = {
            let mut guard = self.active_stages.lock().expect("active stages mutex");
            guard.drain().map(|(_, s)| s).collect()
        };
        for st in active {
            st.aborted.store(true, Ordering::SeqCst);
            self.runs.cancel(&st.run_id);
        }
    }

    pub fn handle_invoke(&self, channel: &str, args: &[Value]) -> Option<Result<Value, String>> {
        match channel {
            // ------------------------------------------------- sql-local:*
            "sql-local:status" => Some(Ok(self.sql_local.status())),
            "sql-local:mounted-folder" => Some(Ok(self.sql_local.mounted_folder())),
            "sql-local:mount-project" => Some(Ok(self.sql_local_mount_project(args))),
            "sql-local:pick-folder" => Some(Ok(self.sql_local_pick_folder())),
            "sql-local:unmount-folder" => Some(Ok(self.sql_local.unmount_folder())),
            "sql-local:open" => {
                let persist = args.first().and_then(Value::as_bool).unwrap_or(false);
                Some(Ok(self.sql_local.open(persist)))
            }
            "sql-local:connect" => {
                let engine_id = args.first().and_then(Value::as_str).unwrap_or("");
                Some(Ok(self.sql_local.connect(engine_id)))
            }
            "sql-local:query" => {
                let conn_id = args.first().and_then(Value::as_str).unwrap_or("");
                let sql = args.get(1).and_then(Value::as_str).unwrap_or("");
                Some(Ok(self.sql_local.query(conn_id, sql)))
            }
            "sql-local:stream" => {
                let conn_id = args.first().and_then(Value::as_str).unwrap_or("");
                let sql = args.get(1).and_then(Value::as_str).unwrap_or("");
                Some(Ok(self.sql_local.stream(conn_id, sql)))
            }
            "sql-local:next" => {
                let stream_id = args.first().and_then(Value::as_str).unwrap_or("");
                Some(Ok(self.sql_local.next(stream_id)))
            }
            "sql-local:cancel" => {
                let conn_id = args.first().and_then(Value::as_str).unwrap_or("");
                Some(Ok(self.sql_local.cancel(conn_id)))
            }
            "sql-local:close-connection" => {
                let conn_id = args.first().and_then(Value::as_str).unwrap_or("");
                Some(Ok(self.sql_local.close_connection(conn_id)))
            }
            "sql-local:register-file" => {
                let engine_id = args.first().and_then(Value::as_str).unwrap_or("");
                let name = args.get(1).and_then(Value::as_str).unwrap_or("");
                Some(Ok(self.sql_local.register_file_ipc(
                    engine_id,
                    name,
                    args.get(2),
                )))
            }
            "sql-local:register-empty-file" => {
                let engine_id = args.first().and_then(Value::as_str).unwrap_or("");
                let name = args.get(1).and_then(Value::as_str).unwrap_or("");
                Some(Ok(self.sql_local.register_empty_file(engine_id, name)))
            }
            "sql-local:drop-file" => {
                let engine_id = args.first().and_then(Value::as_str).unwrap_or("");
                let name = args.get(1).and_then(Value::as_str).unwrap_or("");
                Some(Ok(self.sql_local.drop_file(engine_id, name)))
            }
            "sql-local:read-file" => {
                let engine_id = args.first().and_then(Value::as_str).unwrap_or("");
                let name = args.get(1).and_then(Value::as_str).unwrap_or("");
                Some(Ok(self.sql_local.read_file(engine_id, name)))
            }
            "sql-local:terminate" => {
                let engine_id = args.first().and_then(Value::as_str).unwrap_or("");
                let force = args.get(1).and_then(Value::as_bool).unwrap_or(false);
                Some(Ok(self.sql_local.terminate(engine_id, force)))
            }
            "sql-local:clear-database" => Some(Ok(self.sql_local.clear_database())),
            "sql-local:database-bytes" => Some(Ok(self.sql_local.database_bytes())),

            // --------------------------------------------------- sql-db:*
            "sql-db:catalog" => Some(Ok(self.catalog())),
            "sql-db:save" => Some(self.save(args)),
            "sql-db:delete" => Some(self.delete(args)),
            "sql-db:open-adhoc" => Some(Ok(self.open_adhoc(args))),
            "sql-db:session-password" => Some(Ok(self.session_password(args))),
            "sql-db:trust-host-key" => Some(Ok(self.trust_host_key(args))),
            "sql-db:ssh-info" => Some(Ok(self.ssh_info(args))),
            "sql-db:test" => Some(Ok(self.test_connection(args))),
            "sql-db:execute" => Some(Ok(self.execute(args))),
            "sql-db:fetch" => Some(Ok(self.fetch(args))),
            "sql-db:cancel" => Some(Ok(self.cancel(args))),
            "sql-db:close-run" => Some(Ok(self.close_run(args))),
            "sql-db:estimate" => Some(Ok(self.estimate(args))),
            "sql-db:pick-file" => Some(Ok(self.pick_file(args))),
            "sql-db:introspect" => Some(Ok(self.introspect(args))),
            "sql-db:import-file" => Some(Ok(self.import_file(args))),
            "sql-db:import-env" => Some(Ok(self.import_env(args))),
            "sql-db:export" => Some(Ok(self.export_catalog())),
            "sql-db:apply-edits" => Some(Ok(self.apply_edits(args))),
            "sql-db:stage-remote" => Some(Ok(self.stage_remote(args))),
            "sql-db:cancel-stage-remote" => Some(Ok(self.cancel_stage_remote(args))),
            _ => None,
        }
    }

    // ---------------------------------------------------------- sql-local

    fn sql_local_mount_project(&self, args: &[Value]) -> Value {
        let page = self.sql_local.page();
        let Some(root_id) = args
            .first()
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
        else {
            return json!({ "ok": false, "reason": "invalid" });
        };
        let Ok(resolved) = self.sandbox.resolve_capability_path(root_id, "") else {
            return json!({ "ok": false, "reason": "blocked" });
        };
        if !resolved.absolute_path.is_dir() {
            return json!({ "ok": false, "reason": "invalid" });
        }
        if is_broad_mount_root(&resolved.absolute_path) {
            return json!({ "ok": false, "reason": "blocked" });
        }
        self.sql_local
            .mount_folder(page, Some(root_id.to_string()), resolved.absolute_path)
    }

    fn sql_local_pick_folder(&self) -> Value {
        // Read first, because the page can be reloaded while the dialog is open.
        let page = self.sql_local.page();
        let Some(chosen) = self.dialogs.pick_directory() else {
            return json!({ "ok": false, "reason": "canceled" });
        };
        if self.sandbox.is_blocked_lexical_or_real(&chosen) || is_broad_mount_root(&chosen) {
            return json!({ "ok": false, "reason": "blocked" });
        }
        self.sql_local.mount_folder(page, None, chosen)
    }

    // ------------------------------------------------------------- sql-db

    fn decorate_view(&self, conn: &Value) -> Value {
        let id = conn.get("id").and_then(Value::as_str).unwrap_or("");
        let password_mode = conn
            .get("passwordMode")
            .and_then(Value::as_str)
            .unwrap_or("keychain");
        let ssh_secret_mode = conn
            .get("ssh")
            .and_then(|s| s.get("secretMode"))
            .and_then(Value::as_str);
        let secrets = self.session_secrets.lock().expect("sql secrets mutex");
        let (sess_pw, sess_ssh) = secrets
            .get(id)
            .map(|s| (s.database.is_some(), s.ssh.is_some()))
            .unwrap_or((false, false));
        drop(secrets);
        let stored = |kind| secret_ref(conn, kind).is_some_and(|id| self.secrets.has_internal(id));
        let has_pw = password_mode != "none" && (sess_pw || stored("database"));
        let mut out = conn.clone();
        if let Some(obj) = out.as_object_mut() {
            obj.shift_remove(SECRET_IDS);
            obj.insert("hasPassword".to_string(), Value::Bool(has_pw));
            if matches!(ssh_secret_mode, Some("keychain" | "session")) {
                let has_ssh = sess_ssh || stored("ssh");
                obj.insert("hasSshSecret".to_string(), Value::Bool(has_ssh));
            }
        }
        out
    }

    fn saved_limit(&self) -> Option<usize> {
        (!self.license.is_paid()).then_some(FREE_SAVED_CONNECTIONS)
    }

    fn catalog(&self) -> Value {
        let saved: Vec<Value> = self
            .saved_connections
            .lock()
            .expect("saved_connections mutex")
            .iter()
            .map(|c| self.decorate_view(c))
            .collect();
        let adhoc: Vec<Value> = self
            .adhoc_connections
            .lock()
            .expect("adhoc_connections mutex")
            .iter()
            .map(|c| self.decorate_view(c))
            .collect();
        let used = saved.len();
        json!({
            "connections": saved,
            "adhoc": adhoc,
            "used": used,
            "limit": self.saved_limit(),
            "vault": self.secrets.mode_str(),
        })
    }

    fn save(&self, args: &[Value]) -> Result<Value, String> {
        let Some(draft) = args.first().and_then(Value::as_object) else {
            return Ok(json!({ "ok": false, "reason": "invalid" }));
        };
        let Some(mut record) = sanitize_connection_draft(draft) else {
            return Ok(json!({ "ok": false, "reason": "invalid" }));
        };
        if self.draft_has_blocked_path(&record) || self.draft_key_refused(&record) {
            return Ok(json!({ "ok": false, "reason": "invalid" }));
        }
        let existing_id = args
            .get(1)
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty());
        let password = args
            .get(2)
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty());
        let ssh_password = args
            .get(3)
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty());

        let _mutation = self.mutation_lock.lock().expect("sql mutation mutex");
        let (_catalog, mut stored) = self.begin_change()?;
        let next = &mut stored.listed;
        let now = system_time_to_iso(Some(SystemTime::now()));
        let (id, previous, db_target_changed, ssh_target_changed) = if let Some(id) = existing_id {
            let Some(prev) = next
                .iter()
                .find(|c| c.get("id").and_then(Value::as_str) == Some(id))
            else {
                return Ok(json!({ "ok": false, "reason": "not-found" }));
            };
            let db_changed = !same_connection_target(prev, &record);
            let ssh_changed = !same_ssh_target(prev.get("ssh"), record.get("ssh"));
            (id.to_string(), prev.clone(), db_changed, ssh_changed)
        } else {
            if self.saved_limit().is_some_and(|limit| next.len() >= limit) {
                return Ok(json!({ "ok": false, "reason": "quota" }));
            }
            (generate_uuid_v4(), Value::Null, false, false)
        };

        record.insert("version".to_string(), json!(1));
        record.insert("id".to_string(), Value::String(id.clone()));
        record.insert(
            "createdAt".to_string(),
            json!(previous["createdAt"].as_str().unwrap_or(&now)),
        );
        record.insert("updatedAt".to_string(), Value::String(now));
        let mut val = Value::Object(record);
        let password_mode = val["passwordMode"].as_str().unwrap_or("keychain");
        let ssh_secret_mode = val["ssh"]["secretMode"].as_str();
        let keeps_password = password_mode != "none";
        let keeps_ssh_secret = matches!(ssh_secret_mode, Some("keychain" | "session"));
        let db_in_keychain = password_mode == "keychain";
        let ssh_in_keychain = ssh_secret_mode == Some("keychain");
        let persist_password = db_in_keychain && self.secrets.is_encrypted();
        let persist_ssh = ssh_in_keychain && self.secrets.is_encrypted();

        let password = password.filter(|_| keeps_password);
        let ssh_password = ssh_password.filter(|_| keeps_ssh_secret);
        if password.is_some_and(|pw| !is_valid_secret_value(pw))
            || ssh_password.is_some_and(|spw| !is_valid_secret_value(spw))
        {
            return Ok(json!({ "ok": false, "reason": "secret-failed" }));
        }

        // Until the catalog is written nothing refers to these, so every failure keeps the old state.
        let mut written: Vec<String> = Vec::new();
        let discard = |written: &[String]| {
            for key in written {
                let _ = self.secrets.delete_internal(key);
            }
        };
        let mut refs = Map::new();
        for (kind, new_secret, keeps_old) in [
            (
                "database",
                password.filter(|_| persist_password),
                db_in_keychain && !db_target_changed,
            ),
            (
                "ssh",
                ssh_password.filter(|_| persist_ssh),
                ssh_in_keychain && !ssh_target_changed,
            ),
        ] {
            if let Some(secret) = new_secret {
                let key = fresh_secret_id(&id, kind);
                if self.secrets.set_internal(&key, secret).is_err() {
                    discard(&written);
                    return Ok(json!({ "ok": false, "reason": "secret-failed" }));
                }
                refs.insert(kind.to_string(), json!(key));
                written.push(key);
            } else if let Some(key) = secret_ref(&previous, kind).filter(|_| keeps_old) {
                refs.insert(kind.to_string(), json!(key));
            }
        }
        val[SECRET_IDS] = Value::Object(refs);

        if let Some(slot) = next
            .iter_mut()
            .find(|c| c.get("id").and_then(Value::as_str) == Some(id.as_str()))
        {
            *slot = val.clone();
        } else {
            next.push(val.clone());
        }
        if let Err(err) = persist_connections(&self.user_data_dir, &stored) {
            discard(&written);
            return Err(err);
        }
        *self
            .saved_connections
            .lock()
            .expect("saved_connections mutex") = stored.listed;

        // As in Electron, a keychain that refuses this does not undo the save: nothing refers to
        // these passwords, and every later save retries them. The reply has no field to report it.
        let _ = self.purge_unreferenced(&id, &previous, &val);
        self.runs.close_connection(&id);
        self.pg_sessions.drop_session(&id);
        self.mysql_sessions.drop_session(&id);
        self.mssql_sessions.drop_session(&id);
        self.duckdb_sessions.drop_connection(&id);
        self.ssh_tunnels.drop_connection(&id);
        if ssh_target_changed || !keeps_ssh_secret || ssh_password.is_some() {
            self.keep_ssh_on_success
                .lock()
                .expect("keep_ssh_on_success mutex")
                .remove(&id);
        }

        {
            let mut secrets = self.session_secrets.lock().expect("sql secrets mutex");
            if let Some(entry) = secrets.get_mut(&id) {
                entry
                    .database
                    .take_if(|_| db_target_changed || !keeps_password || password.is_some());
                entry
                    .ssh
                    .take_if(|_| ssh_target_changed || !keeps_ssh_secret || ssh_password.is_some());
                if entry.database.is_none() && entry.ssh.is_none() {
                    secrets.remove(&id);
                }
            }
            let session_pw = password.filter(|_| !persist_password);
            let session_ssh = ssh_password.filter(|_| !persist_ssh);
            if session_pw.is_some() || session_ssh.is_some() {
                if secrets.len() >= MAX_SESSION_SECRETS
                    && !secrets.contains_key(&id)
                    && let Some(oldest) = secrets.keys().next().cloned()
                {
                    secrets.remove(&oldest);
                }
                let entry = secrets.entry(id).or_default();
                if let Some(pw) = session_pw {
                    entry.database = Some(pw.to_string());
                }
                if let Some(spw) = session_ssh {
                    entry.ssh = Some(spw.to_string());
                }
            }
        }

        Ok(json!({ "ok": true, "connection": self.decorate_view(&val) }))
    }

    /// Starts a change of the saved list: keeps other instances out until the file is dropped and
    /// picks up what they wrote. Readers use the list in memory and never wait for this.
    fn begin_change(&self) -> Result<(fs::File, StoredConnections), String> {
        fs::create_dir_all(&self.user_data_dir).map_err(|err| err.to_string())?;
        let lock = lock_across_instances(&self.user_data_dir.join(CONNECTIONS_LOCK))?;
        self.secrets.refresh_ids();
        let stored = read_connections(&self.user_data_dir)?;
        let mut saved = self
            .saved_connections
            .lock()
            .expect("saved_connections mutex");
        let mut unlisted = Vec::new();
        if let Some(StoredConnections {
            listed: on_disk,
            unlisted: kept,
        }) = stored
        {
            // A password typed here must not follow a connection that another instance moved.
            let mut typed = self.session_secrets.lock().expect("sql secrets mutex");
            for old in saved.iter() {
                let same = on_disk
                    .iter()
                    .find(|new| new["id"] == old["id"])
                    .and_then(Value::as_object)
                    .is_some_and(|new| same_connection_target(old, new));
                if !same {
                    typed.remove(old["id"].as_str().unwrap_or(""));
                }
            }
            *saved = on_disk;
            unlisted = kept;
        }
        let listed = saved.clone();
        Ok((lock, StoredConnections { listed, unlisted }))
    }

    /// Removes the passwords of a connection that `next` does not name. False if any may remain.
    fn purge_unreferenced(&self, id: &str, previous: &Value, next: &Value) -> bool {
        let names = |conn: &Value, key: &str| {
            SECRET_KINDS
                .iter()
                .any(|kind| secret_ref(conn, kind) == Some(key))
        };
        let mut clean = true;
        for key in SECRET_KINDS
            .iter()
            .filter_map(|kind| secret_ref(previous, kind))
        {
            clean &= names(next, key) || self.secrets.delete_named(key).is_ok();
        }
        // Left by earlier failures. A damaged index cannot tell, and must not block the change.
        let listed = self.secrets.stored_ids_under(&format!("db.{id}"));
        for key in listed.unwrap_or_default() {
            clean &= names(next, &key)
                || names(previous, &key)
                || self.secrets.delete_internal(&key).is_ok();
        }
        clean
    }

    fn delete(&self, args: &[Value]) -> Result<Value, String> {
        let Some(id) = args
            .first()
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
        else {
            return Ok(json!({ "ok": false }));
        };
        let is_target = |c: &Value| c.get("id").and_then(Value::as_str) == Some(id);
        let _mutation = self.mutation_lock.lock().expect("sql mutation mutex");
        let mut adhoc = self
            .adhoc_connections
            .lock()
            .expect("adhoc_connections mutex");
        let before_adhoc = adhoc.len();
        adhoc.retain(|c| !is_target(c));
        let mut removed = adhoc.len() != before_adhoc;
        drop(adhoc);

        // An ad-hoc connection is never saved, so closing it touches neither disk nor keychain.
        if !removed {
            let (_catalog, mut stored) = self.begin_change()?;
            let next = &mut stored.listed;
            if let Some(at) = next.iter().position(is_target) {
                // The record is the only way back to a password, so it stays until the purge works.
                if !self.purge_unreferenced(id, &next[at], &Value::Null) {
                    return Ok(json!({ "ok": false }));
                }
                next.remove(at);
                persist_connections(&self.user_data_dir, &stored)?;
                *self
                    .saved_connections
                    .lock()
                    .expect("saved_connections mutex") = stored.listed;
                removed = true;
            }
        }

        self.runs.close_connection(id);
        self.pg_sessions.drop_session(id);
        self.mysql_sessions.drop_session(id);
        self.mssql_sessions.drop_session(id);
        self.duckdb_sessions.drop_connection(id);
        self.ssh_tunnels.drop_connection(id);
        self.keep_on_success
            .lock()
            .expect("keep_on_success mutex")
            .remove(id);
        self.keep_ssh_on_success
            .lock()
            .expect("keep_ssh_on_success mutex")
            .remove(id);
        self.session_secrets
            .lock()
            .expect("sql secrets mutex")
            .remove(id);
        Ok(json!({ "ok": removed }))
    }

    fn open_adhoc(&self, args: &[Value]) -> Value {
        let Some(draft) = args.first().and_then(Value::as_object) else {
            return json!({ "ok": false, "reason": "invalid" });
        };
        let Some(mut record) = sanitize_connection_draft(draft) else {
            return json!({ "ok": false, "reason": "invalid" });
        };
        if self.draft_has_blocked_path(&record) || self.draft_key_refused(&record) {
            return json!({ "ok": false, "reason": "invalid" });
        }
        let mut adhoc = self
            .adhoc_connections
            .lock()
            .expect("adhoc_connections mutex");
        if adhoc.len() >= MAX_ADHOC_CONNECTIONS {
            return json!({ "ok": false, "reason": "quota" });
        }

        let id = generate_uuid_v4();
        let now = system_time_to_iso(Some(SystemTime::now()));
        record.insert("version".to_string(), json!(1));
        record.insert("id".to_string(), Value::String(id.clone()));
        record.insert("createdAt".to_string(), Value::String(now.clone()));
        record.insert("updatedAt".to_string(), Value::String(now));
        let mut val = Value::Object(record);
        // Nothing of it reaches the Keychain, so a refused secret is asked again.
        for pointer in ["/passwordMode", "/ssh/secretMode"] {
            if let Some(mode) = val.pointer_mut(pointer)
                && *mode == "keychain"
            {
                *mode = json!("session");
            }
        }
        adhoc.push(val.clone());
        drop(adhoc);

        let db_pw = args
            .get(1)
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty());
        let ssh_pw = args
            .get(2)
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty());
        if db_pw.is_some() || ssh_pw.is_some() {
            let mut secrets = self.session_secrets.lock().expect("sql secrets mutex");
            if secrets.len() >= MAX_SESSION_SECRETS
                && !secrets.contains_key(&id)
                && let Some(oldest) = secrets.keys().next().cloned()
            {
                secrets.remove(&oldest);
            }
            let entry = secrets.entry(id).or_default();
            if let Some(pw) = db_pw {
                entry.database = Some(pw.to_string());
            }
            if let Some(spw) = ssh_pw {
                entry.ssh = Some(spw.to_string());
            }
        }
        json!({ "ok": true, "connection": self.decorate_view(&val) })
    }

    fn session_password(&self, args: &[Value]) -> Value {
        let (Some(id), Some(pw)) = (
            args.first()
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty() && s.len() <= 128),
            args.get(1).and_then(Value::as_str),
        ) else {
            return json!({ "ok": false });
        };
        let kind = args.get(2).and_then(Value::as_str).unwrap_or("database");
        let mut secrets = self.session_secrets.lock().expect("sql secrets mutex");
        if secrets.len() >= MAX_SESSION_SECRETS && !secrets.contains_key(id) {
            return json!({ "ok": false });
        }
        let entry = secrets.entry(id.to_string()).or_default();
        if kind == "ssh" {
            entry.ssh = Some(pw.to_string());
        } else {
            entry.database = Some(pw.to_string());
        }
        drop(secrets);
        if kind == "ssh" {
            let is_saved_ssh_keychain = self
                .saved_connections
                .lock()
                .expect("saved_connections mutex")
                .iter()
                .any(|c| {
                    c["id"].as_str() == Some(id)
                        && c["ssh"]["secretMode"].as_str() == Some("keychain")
                });
            let mut keep = self
                .keep_ssh_on_success
                .lock()
                .expect("keep_ssh_on_success mutex");
            if is_saved_ssh_keychain {
                keep.insert(id.to_string());
            } else {
                keep.remove(id);
            }
        } else {
            let is_saved_keychain = self
                .saved_connections
                .lock()
                .expect("saved_connections mutex")
                .iter()
                .any(|c| {
                    c["id"].as_str() == Some(id) && c["passwordMode"].as_str() == Some("keychain")
                });
            let mut keep = self.keep_on_success.lock().expect("keep_on_success mutex");
            if is_saved_keychain {
                keep.insert(id.to_string());
            } else {
                keep.remove(id);
            }
        }
        json!({ "ok": true })
    }

    fn trust_host_key(&self, args: &[Value]) -> Value {
        let (Some(host), Some(port_u64), Some(fp)) = (
            args.first()
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty() && s.len() <= 253),
            args.get(1).and_then(Value::as_u64),
            args.get(2)
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty() && s.len() <= 256),
        ) else {
            return json!({ "ok": false });
        };
        let Some(port) = valid_port(port_u64) else {
            return json!({ "ok": false });
        };
        json!({ "ok": self.ssh_targets.trust(host, port, fp) })
    }

    fn ssh_info(&self, args: &[Value]) -> Value {
        let alias = args.first().and_then(Value::as_str).unwrap_or("").trim();
        let (agent_available, key_count) = ssh_agent_status();
        let config = if !alias.is_empty() {
            read_ssh_alias(alias)
        } else {
            None
        };
        // The sheet fills this key in; naming it in ~/.ssh/config is the user's choice.
        if let Some(key) = config.as_ref().and_then(|c| c["identityFile"].as_str()) {
            self.ssh_targets.choose_key(Path::new(key));
        }
        let agent = match key_count {
            Some(keys) => json!({ "available": agent_available, "keys": keys }),
            None => json!({ "available": agent_available }),
        };
        json!({
            "config": config,
            "agent": agent,
        })
    }

    fn pick_file(&self, args: &[Value]) -> Value {
        let Some(chosen) = self.dialogs.pick_any_file() else {
            return json!({ "canceled": true });
        };
        let is_ssh_key = args.first().and_then(Value::as_str) == Some("ssh-key");
        let blocked = if is_ssh_key {
            self.ssh_targets.is_ssh_key_path_blocked(&chosen)
        } else {
            self.sandbox.is_blocked_lexical_or_real(&chosen)
        };
        if blocked {
            return json!({ "canceled": true, "blocked": true });
        }
        if is_ssh_key {
            self.ssh_targets.choose_key(&chosen);
        }
        json!({
            "canceled": false,
            "path": chosen.to_string_lossy(),
        })
    }

    fn is_sql_path_blocked(&self, path: &Path) -> bool {
        if self.sandbox.is_path_blocked(path) {
            return true;
        }
        let Some(resolved) = real_path_or_ancestor(path) else {
            return true;
        };
        self.sandbox.is_path_blocked_after_firmlink(&resolved)
    }

    fn draft_has_blocked_path(&self, record: &Map<String, Value>) -> bool {
        if let Some(p) = record
            .get("path")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            && self.is_sql_path_blocked(Path::new(p))
        {
            return true;
        }
        if let Some(ssl) = record.get("ssl").and_then(Value::as_object) {
            for k in ["caPath", "certPath", "keyPath"] {
                if let Some(p) = ssl.get(k).and_then(Value::as_str).filter(|s| !s.is_empty())
                    && self.is_sql_path_blocked(Path::new(p))
                {
                    return true;
                }
            }
        }
        false
    }

    /// A tunnel key inside ~/.ssh must be one the user chose or one already saved.
    fn draft_key_refused(&self, record: &Map<String, Value>) -> bool {
        let Some(ssh) = record.get("ssh") else {
            return false;
        };
        let saved = self
            .saved_connections
            .lock()
            .expect("saved_connections mutex");
        !self.ssh_targets.key_allowed(
            ssh,
            saved.iter().filter_map(|c| c["ssh"]["keyPath"].as_str()),
        )
    }

    fn lookup_target(&self, target: &Value) -> Option<Value> {
        if let Some(draft) = target.get("draft").and_then(Value::as_object) {
            return sanitize_connection_draft(draft).map(Value::Object);
        }
        let id = target.get("connectionId").and_then(Value::as_str)?;
        if let Some(found) = self
            .saved_connections
            .lock()
            .expect("saved_connections mutex")
            .iter()
            .find(|c| c.get("id").and_then(Value::as_str) == Some(id))
            .cloned()
        {
            return Some(found);
        }
        self.adhoc_connections
            .lock()
            .expect("adhoc_connections mutex")
            .iter()
            .find(|c| c.get("id").and_then(Value::as_str) == Some(id))
            .cloned()
    }

    fn test_connection(&self, args: &[Value]) -> Value {
        let started = Instant::now();
        let Some(target) = args.first() else {
            return json!({ "ok": false, "totalMs": 0, "steps": [] });
        };
        let Some(conn) = self.lookup_target(target) else {
            return json!({
                "ok": false,
                "totalMs": started.elapsed().as_millis() as u64,
                "steps": [{ "id": "resolve", "status": "failed", "detail": "Connection not found." }]
            });
        };
        let engine = conn.get("engine").and_then(Value::as_str).unwrap_or("");
        if let Some(obj) = conn.as_object()
            && self.draft_has_blocked_path(obj)
        {
            let step = if engine == "sqlite" || engine == "duckdb" {
                "file"
            } else {
                "policy"
            };
            return json!({
                "ok": false,
                "totalMs": started.elapsed().as_millis() as u64,
                "steps": [{ "id": step, "status": "failed", "detail": "Path is blocked by filesystem policy.", "fix": "blocked-path" }]
            });
        }
        if target.get("draft").is_some()
            && conn.as_object().is_some_and(|c| self.draft_key_refused(c))
        {
            return json!({
                "ok": false,
                "totalMs": started.elapsed().as_millis() as u64,
                "steps": [{ "id": "ssh", "status": "failed", "detail": "Choose the key file again with Choose key.", "fix": "ssh-key" }]
            });
        }
        if engine == "sqlite" || engine == "duckdb" {
            let file_path = extract_file_db_path(&conn);
            if !is_valid_file_path(file_path) {
                return json!({
                    "ok": false,
                    "totalMs": started.elapsed().as_millis() as u64,
                    "steps": [{ "id": "file", "status": "failed", "detail": "Missing or invalid database file path.", "fix": "file-missing" }]
                });
            }
            let p = Path::new(file_path);
            if self.is_sql_path_blocked(p) {
                return json!({
                    "ok": false,
                    "totalMs": started.elapsed().as_millis() as u64,
                    "steps": [{ "id": "policy", "status": "failed", "detail": "Path is blocked by filesystem policy.", "fix": "blocked-path" }]
                });
            }
            if !p.is_file() {
                return json!({
                    "ok": false,
                    "totalMs": started.elapsed().as_millis() as u64,
                    "steps": [{ "id": "file", "status": "failed", "detail": "Database file does not exist.", "fix": "file-missing" }]
                });
            }
            if engine == "sqlite" {
                let real_path = fs::canonicalize(p).unwrap_or_else(|_| p.to_path_buf());
                let ro = conn["readOnly"].as_bool().unwrap_or(true);
                let driver = SqliteDriver::new(real_path, ro);
                let step_start = Instant::now();
                return match driver.version() {
                    Ok(server_version) => {
                        let ms = step_start.elapsed().as_millis() as u64;
                        let server_detail = if ro {
                            format!("{server_version} · read-only")
                        } else {
                            server_version.clone()
                        };
                        json!({
                            "ok": true,
                            "totalMs": started.elapsed().as_millis() as u64,
                            "serverVersion": server_version,
                            "steps": [
                                { "id": "file", "status": "ok", "ms": ms, "detail": file_path },
                                { "id": "server", "status": "ok", "ms": 0, "detail": server_detail }
                            ]
                        })
                    }
                    Err(err) => json!({
                        "ok": false,
                        "totalMs": started.elapsed().as_millis() as u64,
                        "steps": [{
                            "id": err.step.unwrap_or("server"),
                            "status": "failed",
                            "detail": err.message,
                            "fix": err.fix.unwrap_or("unknown"),
                        }]
                    }),
                };
            }
            if engine == "duckdb" {
                let real_path = fs::canonicalize(p).unwrap_or_else(|_| p.to_path_buf());
                let ro = conn["readOnly"].as_bool().unwrap_or(true);
                let step_start = Instant::now();
                return match self.duckdb_sessions.test_file(&real_path, ro) {
                    Ok(server_version) => {
                        let ms = step_start.elapsed().as_millis() as u64;
                        let server_detail = if ro {
                            format!("{server_version} · read-only")
                        } else {
                            server_version.clone()
                        };
                        json!({
                            "ok": true,
                            "totalMs": started.elapsed().as_millis() as u64,
                            "serverVersion": server_version,
                            "steps": [
                                { "id": "file", "status": "ok", "ms": ms, "detail": file_path },
                                { "id": "server", "status": "ok", "ms": 0, "detail": server_detail }
                            ]
                        })
                    }
                    Err(err) => json!({
                        "ok": false,
                        "totalMs": started.elapsed().as_millis() as u64,
                        "steps": [{
                            "id": err.step.unwrap_or("server"),
                            "status": "failed",
                            "detail": err.message,
                            "fix": err.fix.unwrap_or("unknown"),
                        }]
                    }),
                };
            }
            return json!({
                "ok": true,
                "totalMs": started.elapsed().as_millis() as u64,
                "steps": [
                    { "id": "policy", "status": "ok" },
                    { "id": "file", "status": "ok" }
                ]
            });
        }

        if is_http_sql_engine(engine) {
            let explicit_pw = target
                .get("password")
                .and_then(Value::as_str)
                .map(str::to_string);
            let explicit_ssh = target
                .get("sshPassword")
                .and_then(Value::as_str)
                .map(str::to_string);
            let is_saved_target = target.get("connectionId").is_some();
            return self.test_http_connection(
                &conn,
                explicit_pw.as_deref(),
                explicit_ssh.as_deref(),
                is_saved_target,
                started,
            );
        }

        if is_socket_sql_engine(engine) {
            let explicit_pw = target
                .get("password")
                .and_then(Value::as_str)
                .map(str::to_string);
            let explicit_ssh = target
                .get("sshPassword")
                .and_then(Value::as_str)
                .map(str::to_string);
            let is_saved_target = target.get("connectionId").is_some();
            return self.test_socket_connection(
                &conn,
                explicit_pw.as_deref(),
                explicit_ssh.as_deref(),
                is_saved_target,
                started,
            );
        }

        let host = conn
            .get("host")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim();
        let Some(port) = conn["port"].as_u64().and_then(valid_port) else {
            return json!({
                "ok": false,
                "totalMs": started.elapsed().as_millis() as u64,
                "steps": [{ "id": "resolve", "status": "failed", "detail": "Port must be between 1 and 65535." }]
            });
        };
        if host.is_empty() {
            return json!({
                "ok": false,
                "totalMs": started.elapsed().as_millis() as u64,
                "steps": [{ "id": "resolve", "status": "failed", "detail": "Host is empty." }]
            });
        }

        // Absent allowPrivateHost means allowed; explicit false blocks loopback/LAN/metadata.
        let allow_private = conn
            .get("allowPrivateHost")
            .and_then(Value::as_bool)
            .unwrap_or(true);
        if !allow_private && is_blocked_hostname(host) {
            return json!({
                "ok": false,
                "totalMs": started.elapsed().as_millis() as u64,
                "steps": [{
                    "id": "policy",
                    "status": "failed",
                    "detail": "Private or loopback host blocked by policy.",
                    "fix": "blocked-host",
                }]
            });
        }

        let resolve_start = Instant::now();
        let addrs = match resolve_host_with_timeout(host, port, DNS_LOOKUP_TIMEOUT) {
            Ok(list) if !list.is_empty() => list,
            Ok(_) => {
                return json!({
                    "ok": false,
                    "totalMs": started.elapsed().as_millis() as u64,
                    "steps": [{ "id": "resolve", "status": "failed", "ms": resolve_start.elapsed().as_millis() as u64, "detail": "No addresses returned.", "fix": "dns" }]
                });
            }
            Err(detail) => {
                return json!({
                    "ok": false,
                    "totalMs": started.elapsed().as_millis() as u64,
                    "steps": [{ "id": "resolve", "status": "failed", "ms": resolve_start.elapsed().as_millis() as u64, "detail": detail, "fix": "dns" }]
                });
            }
        };
        let resolve_ms = resolve_start.elapsed().as_millis() as u64;

        if !allow_private && addrs.iter().any(|a| is_private_ip(a.ip())) {
            return json!({
                "ok": false,
                "totalMs": started.elapsed().as_millis() as u64,
                "steps": [
                    { "id": "resolve", "status": "ok", "ms": resolve_ms },
                    { "id": "policy", "status": "failed", "detail": "Host resolves to a private or loopback IP blocked by policy.", "fix": "blocked-host" }
                ]
            });
        }

        let tcp_start = Instant::now();
        match connect_any(&addrs, TCP_TEST_TIMEOUT) {
            Ok(_) => json!({
                "ok": true,
                "totalMs": started.elapsed().as_millis() as u64,
                "steps": [
                    { "id": "resolve", "status": "ok", "ms": resolve_ms },
                    { "id": "policy", "status": "ok" },
                    { "id": "tcp", "status": "ok", "ms": tcp_start.elapsed().as_millis() as u64 }
                ]
            }),
            Err(err) => json!({
                "ok": false,
                "totalMs": started.elapsed().as_millis() as u64,
                "steps": [
                    { "id": "resolve", "status": "ok", "ms": resolve_ms },
                    { "id": "policy", "status": "ok" },
                    { "id": "tcp", "status": "failed", "ms": tcp_start.elapsed().as_millis() as u64, "detail": err.to_string(), "fix": "unreachable" }
                ]
            }),
        }
    }

    fn execute(&self, args: &[Value]) -> Value {
        let started = Instant::now();
        let Some(run_id) = args
            .first()
            .and_then(Value::as_str)
            .filter(|id| is_valid_run_id(id))
        else {
            return failed_sql_run("postgres", 0, "sql-error", "Invalid runId.", None);
        };
        let conn_id = args.get(1).and_then(Value::as_str).unwrap_or("");
        // Registered before the work below, which can be slow, so Cancel reaches the run.
        let run = if args.get(3).is_some_and(|o| o["forceReadOnly"] == true) {
            self.runs.register(run_id, &format!("{conn_id}#xro"))
        } else {
            self.runs.register(run_id, conn_id)
        };
        let Some(conn) = self.lookup_target(&json!({ "connectionId": conn_id })) else {
            return failed_sql_run(
                "postgres",
                0,
                "connection-failed",
                "Unknown connection.",
                None,
            );
        };
        let engine = conn["engine"].as_str().unwrap_or("postgres");
        let Some(sql) = args
            .get(2)
            .and_then(Value::as_str)
            .filter(|s| !s.trim().is_empty() && s.len() <= MAX_QUERY_BYTES)
        else {
            return failed_sql_run(engine, 0, "sql-error", "Invalid SQL statement.", None);
        };
        let options = match parse_run_options(args.get(3)) {
            Ok(opts) => opts,
            Err(msg) => return failed_sql_run(engine, 0, "sql-error", msg, None),
        };

        let mut guarded = GuardedConnection::from_record(&conn);
        if options.force_read_only && !guarded.read_only && guarded.engine != "duckdb" {
            guarded.read_only = true;
        }
        let guard_confirm = if options.force_read_only {
            None
        } else {
            options.read_write_confirm.as_deref()
        };
        let (writes, refusal) = run_guard(&guarded, sql, guard_confirm);
        if let Some(reason) = refusal {
            return failed_sql_run(
                engine,
                started.elapsed().as_millis() as u64,
                "sql-error",
                reason,
                Some("confirm-needed"),
            );
        }

        if engine == "sqlite" {
            let file_path = extract_file_db_path(&conn);
            if !is_valid_file_path(file_path) {
                return failed_sql_run(
                    "sqlite",
                    started.elapsed().as_millis() as u64,
                    "connection-failed",
                    "Missing or invalid database file path.",
                    Some("file-missing"),
                );
            }
            let p = Path::new(file_path);
            if self.is_sql_path_blocked(p) {
                return failed_sql_run(
                    "sqlite",
                    started.elapsed().as_millis() as u64,
                    "blocked-target",
                    "This file is in a protected folder.",
                    Some("blocked-path"),
                );
            }
            let real_path = fs::canonicalize(p).unwrap_or_else(|_| p.to_path_buf());
            let host_read_write =
                !options.force_read_only && options.read_write_confirm.is_some() && writes;
            let access = match (guarded.read_only, host_read_write) {
                (true, true) => SqliteAccess::OneWrite,
                (true, false) => SqliteAccess::ReadOnly,
                (false, _) => SqliteAccess::ReadWrite,
            };
            return self.runs.execute_sqlite(
                &run,
                real_path,
                sql.to_string(),
                access,
                options.timeout_ms,
            );
        }

        if engine == "duckdb" {
            let file_path = extract_file_db_path(&conn);
            if !is_valid_file_path(file_path) {
                return failed_sql_run(
                    "duckdb",
                    started.elapsed().as_millis() as u64,
                    "connection-failed",
                    "Missing or invalid database file path.",
                    Some("file-missing"),
                );
            }
            let p = Path::new(file_path);
            if self.is_sql_path_blocked(p) {
                return failed_sql_run(
                    "duckdb",
                    started.elapsed().as_millis() as u64,
                    "blocked-target",
                    "This file is in a protected folder.",
                    Some("blocked-path"),
                );
            }
            let real_path = fs::canonicalize(p).unwrap_or_else(|_| p.to_path_buf());
            let host_read_write =
                !options.force_read_only && options.read_write_confirm.is_some() && writes;
            let session_id = if options.force_read_only {
                format!("{conn_id}#xro")
            } else {
                conn_id.to_string()
            };
            let statement = sql.to_string();
            let read_only = guarded.read_only;
            let duckdb_sessions = Arc::clone(&self.duckdb_sessions);
            let run_outcome = self.runs.execute_http_run(
                &run,
                "duckdb",
                writes,
                options.timeout_ms,
                move |control| {
                    duckdb_sessions.run_query(
                        &session_id,
                        &real_path,
                        read_only,
                        &statement,
                        host_read_write,
                        control,
                    )
                },
            );
            return match run_outcome {
                Ok(res) => res,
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
                    failed_sql_run(
                        "duckdb",
                        started.elapsed().as_millis() as u64,
                        status,
                        &err.message,
                        err.fix,
                    )
                }
            };
        }

        if is_http_sql_engine(engine) {
            if let Some(obj) = conn.as_object()
                && self.draft_has_blocked_path(obj)
            {
                return failed_sql_run(
                    engine,
                    started.elapsed().as_millis() as u64,
                    "blocked-target",
                    "This file is in a protected folder.",
                    Some("blocked-path"),
                );
            }
            let host_read_write =
                !options.force_read_only && options.read_write_confirm.is_some() && writes;
            let timeout = Duration::from_millis(options.timeout_ms);
            let password = self.resolve_db_password(&conn, None);
            let ssh_secret = self.resolve_ssh_secret(&conn, None);
            let used_pw = password.as_ref().ok().cloned().flatten();
            let used_ssh = ssh_secret.as_ref().ok().cloned().flatten();
            let (target, statement, read_only) = (conn.clone(), sql.to_string(), guarded.read_only);
            let ssh_targets = Arc::clone(&self.ssh_targets);
            let ssh_tunnels = Arc::clone(&self.ssh_tunnels);
            let pool_id = conn_id.to_string();
            let run_outcome = self.runs.execute_http_run(
                &run,
                engine,
                writes,
                options.timeout_ms,
                move |control| {
                    connect_http_engine(
                        &target,
                        password,
                        ssh_secret,
                        &ssh_targets,
                        &ssh_tunnels,
                        Some(&pool_id),
                        read_only,
                        timeout,
                    )?
                    .driver
                    .run(&statement, host_read_write, control)
                },
            );
            return match run_outcome {
                Ok(res) => {
                    self.keep_asked_password(&conn, used_pw.as_deref());
                    self.keep_asked_ssh_secret(&conn, used_ssh.as_deref());
                    res
                }
                Err(mut err) => {
                    self.forget_refused_password(&conn, &mut err);
                    self.handle_ssh_error(&conn, true, used_ssh.as_deref(), &mut err);
                    let status = if err.timed_out {
                        "timeout"
                    } else if err.cancelled {
                        "cancelled"
                    } else if err.fix == Some("blocked-host") {
                        "blocked-target"
                    } else if err.step.is_some() {
                        "connection-failed"
                    } else {
                        "sql-error"
                    };
                    failed_sql_run(
                        engine,
                        started.elapsed().as_millis() as u64,
                        status,
                        &err.message,
                        err.fix,
                    )
                }
            };
        }

        if is_socket_sql_engine(engine) {
            if sql.contains('\0') {
                return failed_sql_run(
                    engine,
                    started.elapsed().as_millis() as u64,
                    "sql-error",
                    "SQL statement cannot contain NUL bytes.",
                    None,
                );
            }
            if let Some(obj) = conn.as_object()
                && self.draft_has_blocked_path(obj)
            {
                return failed_sql_run(
                    engine,
                    started.elapsed().as_millis() as u64,
                    "blocked-target",
                    "This file is in a protected folder.",
                    Some("blocked-path"),
                );
            }
            let host_read_write =
                !options.force_read_only && options.read_write_confirm.is_some() && writes;
            let timeout = Duration::from_millis(options.timeout_ms);
            let password = self.resolve_db_password(&conn, None);
            let ssh_secret = self.resolve_ssh_secret(&conn, None);
            let used_pw = password.as_ref().ok().cloned().flatten();
            let used_ssh = ssh_secret.as_ref().ok().cloned().flatten();
            let (target, statement, read_only) = (conn.clone(), sql.to_string(), guarded.read_only);
            let engine_owned = engine.to_string();
            let session_id = if options.force_read_only {
                format!("{conn_id}#xro")
            } else {
                conn_id.to_string()
            };
            let pool_id = conn_id.to_string();
            let pg_sessions = Arc::clone(&self.pg_sessions);
            let mysql_sessions = Arc::clone(&self.mysql_sessions);
            let mssql_sessions = Arc::clone(&self.mssql_sessions);
            let ssh_targets = Arc::clone(&self.ssh_targets);
            let ssh_tunnels = Arc::clone(&self.ssh_tunnels);
            let run_outcome = self.runs.execute_http_run(
                &run,
                engine,
                writes,
                options.timeout_ms,
                move |control| {
                    let prepared = build_socket_config(
                        &target,
                        password,
                        ssh_secret,
                        &ssh_targets,
                        &ssh_tunnels,
                        Some(&pool_id),
                        read_only,
                        timeout,
                    )?;
                    match engine_owned.as_str() {
                        "postgres" => pg_sessions.run_query(
                            &session_id,
                            &prepared.config,
                            &statement,
                            host_read_write,
                            control,
                        ),
                        "mysql" => mysql_sessions.run_query(
                            &session_id,
                            &prepared.config,
                            &statement,
                            host_read_write,
                            control,
                        ),
                        "sqlserver" => mssql_sessions.run_query(
                            &session_id,
                            &prepared.config,
                            &statement,
                            host_read_write,
                            control,
                        ),
                        other => Err(SqlDriverError::sql(format!(
                            "Unsupported socket SQL engine: {other}"
                        ))),
                    }
                },
            );
            return match run_outcome {
                Ok(res) => {
                    self.keep_asked_password(&conn, used_pw.as_deref());
                    self.keep_asked_ssh_secret(&conn, used_ssh.as_deref());
                    res
                }
                Err(mut err) => {
                    self.forget_refused_password(&conn, &mut err);
                    self.handle_ssh_error(&conn, true, used_ssh.as_deref(), &mut err);
                    let status = if err.timed_out {
                        "timeout"
                    } else if err.cancelled {
                        "cancelled"
                    } else if err.fix == Some("blocked-host") {
                        "blocked-target"
                    } else if err.step.is_some() {
                        "connection-failed"
                    } else {
                        "sql-error"
                    };
                    failed_sql_run(
                        engine,
                        started.elapsed().as_millis() as u64,
                        status,
                        &err.message,
                        err.fix,
                    )
                }
            };
        }

        failed_sql_run(
            engine,
            started.elapsed().as_millis() as u64,
            "engine-load-failed",
            &format!("Native {engine} queries are not yet wired in the Rust desktop shell."),
            None,
        )
    }

    fn fetch(&self, args: &[Value]) -> Value {
        let Some(run_id) = args
            .first()
            .and_then(Value::as_str)
            .filter(|id| is_valid_run_id(id))
        else {
            return closed_sql_result();
        };
        let Some(limit) = args
            .get(1)
            .and_then(Value::as_u64)
            .filter(|&n| n > 0 && n <= MAX_PAGE_ROWS as u64)
            .map(|n| n as usize)
        else {
            return closed_sql_result();
        };
        let Some(max_bytes) = args
            .get(2)
            .and_then(Value::as_u64)
            .filter(|&n| n > 0 && n <= MAX_PAGE_BYTES as u64)
            .map(|n| n as usize)
        else {
            return closed_sql_result();
        };
        self.runs.fetch(run_id, limit, max_bytes)
    }

    fn cancel(&self, args: &[Value]) -> Value {
        let Some(run_id) = args
            .first()
            .and_then(Value::as_str)
            .filter(|id| is_valid_run_id(id))
        else {
            return json!({ "cancelled": false });
        };
        json!({ "cancelled": self.runs.cancel(run_id) })
    }

    fn close_run(&self, args: &[Value]) -> Value {
        if let Some(run_id) = args
            .first()
            .and_then(Value::as_str)
            .filter(|id| is_valid_run_id(id))
        {
            self.runs.cancel(run_id);
        }
        json!({ "ok": true })
    }

    fn estimate(&self, args: &[Value]) -> Value {
        let conn_id = args.first().and_then(Value::as_str).unwrap_or("");
        let Some(sql) = args
            .get(1)
            .and_then(Value::as_str)
            .filter(|s| !s.trim().is_empty() && s.len() <= MAX_QUERY_BYTES)
        else {
            return Value::Null;
        };
        let Some(conn) = self.lookup_target(&json!({ "connectionId": conn_id })) else {
            return Value::Null;
        };
        let engine = conn["engine"].as_str().unwrap_or("");
        if !matches!(
            engine,
            "duckdb" | "neon" | "clickhouse" | "postgres" | "mysql" | "sqlserver"
        ) || !crate::sql_engine::is_estimable_sql_statement(engine, sql)
        {
            return Value::Null;
        }
        if let Some(obj) = conn.as_object()
            && self.draft_has_blocked_path(obj)
        {
            return Value::Null;
        }
        if engine == "duckdb" {
            let file_path = extract_file_db_path(&conn);
            if !is_valid_file_path(file_path) {
                return Value::Null;
            }
            let p = Path::new(file_path);
            if self.is_sql_path_blocked(p) {
                return Value::Null;
            }
            let real_path = fs::canonicalize(p).unwrap_or_else(|_| p.to_path_buf());
            let ro = conn["readOnly"].as_bool().unwrap_or(true);
            return match self
                .duckdb_sessions
                .estimate_rows(conn_id, &real_path, ro, sql)
            {
                Ok(Some(rows)) => json!(rows),
                _ => Value::Null,
            };
        }
        if is_socket_sql_engine(engine) {
            let editor_ctx = match engine {
                "postgres" => self.pg_sessions.editor_name_context(conn_id),
                "mysql" => self.mysql_sessions.editor_name_context(conn_id),
                "sqlserver" => self.mssql_sessions.editor_name_context(conn_id),
                _ => None,
            };
            let expected_ctx = match editor_ctx {
                Some(Err(_)) => return Value::Null,
                Some(Ok(ctx)) => Some(ctx),
                None => None,
            };
            let Ok(prepared) = self.prepare_socket_config(
                &conn,
                None,
                None,
                Some(conn_id),
                true,
                Duration::from_secs(15),
            ) else {
                return Value::Null;
            };
            let Ok(mut client) = connect_socket_client(engine, &prepared) else {
                return Value::Null;
            };
            client.set_io_timeout(Some(Duration::from_secs(10)));
            if let Some(ed_ctx) = expected_ctx {
                match client.name_context() {
                    Ok(est_ctx) if est_ctx == ed_ctx => {}
                    _ => {
                        client.close();
                        return Value::Null;
                    }
                }
            }
            let est = client.estimate_rows(sql);
            client.close();
            return match est {
                Ok(Some(rows)) => json!(rows),
                _ => Value::Null,
            };
        }
        let Ok(prepared) = self.prepare_http_engine(
            &conn,
            None,
            None,
            Some(conn_id),
            true,
            Duration::from_secs(15),
        ) else {
            return Value::Null;
        };
        let est = match prepared.driver {
            HttpSqlDriver::Neon(client) => client.estimate_rows(sql),
            HttpSqlDriver::ClickHouse(client) => client.estimate_rows(sql),
            _ => Ok(None),
        };
        match est {
            Ok(Some(rows)) => json!(rows),
            _ => Value::Null,
        }
    }

    fn introspect(&self, args: &[Value]) -> Value {
        let conn_id = args.first().and_then(Value::as_str).unwrap_or("");
        let Some(conn) = self.lookup_target(&json!({ "connectionId": conn_id })) else {
            return json!({ "errorMessage": "Unknown connection." });
        };
        let req = match parse_introspect_request(args.get(1)) {
            Ok(r) => r,
            Err(msg) => return json!({ "errorMessage": msg }),
        };
        let engine = conn["engine"].as_str().unwrap_or("");
        if engine == "sqlite" {
            let file_path = extract_file_db_path(&conn);
            if !is_valid_file_path(file_path) {
                return json!({
                    "errorMessage": "Missing or invalid database file path.",
                    "fix": "file-missing",
                });
            }
            let p = Path::new(file_path);
            if self.is_sql_path_blocked(p) {
                return json!({
                    "errorMessage": "This file is in a protected folder.",
                    "fix": "blocked-path",
                });
            }
            let real_path = fs::canonicalize(p).unwrap_or_else(|_| p.to_path_buf());
            let driver = SqliteDriver::new(real_path, true);
            return match driver.introspect(&req, Instant::now() + INTROSPECT_BUDGET) {
                Ok(val) => val,
                Err(err) => {
                    let mut out = json!({ "errorMessage": err.message });
                    if let Some(fix) = err.fix {
                        out["fix"] = Value::String(fix.to_string());
                    }
                    out
                }
            };
        }
        if engine == "duckdb" {
            let file_path = extract_file_db_path(&conn);
            if !is_valid_file_path(file_path) {
                return json!({
                    "errorMessage": "Missing or invalid database file path.",
                    "fix": "file-missing",
                });
            }
            let p = Path::new(file_path);
            if self.is_sql_path_blocked(p) {
                return json!({
                    "errorMessage": "This file is in a protected folder.",
                    "fix": "blocked-path",
                });
            }
            let real_path = fs::canonicalize(p).unwrap_or_else(|_| p.to_path_buf());
            let ro = conn["readOnly"].as_bool().unwrap_or(true);
            return match self
                .duckdb_sessions
                .introspect(conn_id, &real_path, ro, &req)
            {
                Ok(val) => val,
                Err(err) => {
                    let mut out = json!({ "errorMessage": err.message });
                    if let Some(fix) = err.fix {
                        out["fix"] = Value::String(fix.to_string());
                    }
                    out
                }
            };
        }
        if is_http_sql_engine(engine) {
            if let Some(obj) = conn.as_object()
                && self.draft_has_blocked_path(obj)
            {
                return json!({
                    "errorMessage": "This file is in a protected folder.",
                    "fix": "blocked-path",
                });
            }
            let prepared = match self.prepare_http_engine(
                &conn,
                None,
                None,
                Some(conn_id),
                true,
                INTROSPECT_BUDGET,
            ) {
                Ok(p) => p,
                Err(mut err) => {
                    self.forget_refused_password(&conn, &mut err);
                    let mut out = json!({ "errorMessage": err.message });
                    if let Some(fix) = err.fix {
                        out["fix"] = Value::String(fix.to_string());
                    }
                    return out;
                }
            };
            let used_pw = prepared.password.clone();
            let used_ssh = prepared.ssh_secret.clone();
            let res = match prepared.driver {
                HttpSqlDriver::D1(client) => client.introspect(&req),
                HttpSqlDriver::Libsql(client) => client.introspect(&req),
                HttpSqlDriver::Neon(client) => client.introspect(&req),
                HttpSqlDriver::ClickHouse(client) => client.introspect(&req),
            };
            return match res {
                Ok(val) => {
                    self.keep_asked_password(&conn, used_pw.as_deref());
                    self.keep_asked_ssh_secret(&conn, used_ssh.as_deref());
                    val
                }
                Err(mut err) => {
                    self.forget_refused_password(&conn, &mut err);
                    let mut out = json!({ "errorMessage": err.message });
                    if let Some(fix) = err.fix {
                        out["fix"] = Value::String(fix.to_string());
                    }
                    out
                }
            };
        }
        if is_socket_sql_engine(engine) {
            if let Some(obj) = conn.as_object()
                && self.draft_has_blocked_path(obj)
            {
                return json!({
                    "errorMessage": "This file is in a protected folder.",
                    "fix": "blocked-path",
                });
            }
            let prepared = match self.prepare_socket_config(
                &conn,
                None,
                None,
                Some(conn_id),
                true,
                INTROSPECT_BUDGET,
            ) {
                Ok(p) => p,
                Err(mut err) => {
                    self.forget_refused_password(&conn, &mut err);
                    let mut out = json!({ "errorMessage": err.message });
                    if let Some(fix) = err.fix {
                        out["fix"] = Value::String(fix.to_string());
                    }
                    return out;
                }
            };
            let used_pw = prepared.config.password.clone();
            let used_ssh = prepared.ssh_secret.clone();
            let res = connect_socket_client(engine, &prepared).and_then(|mut client| {
                client.set_io_timeout(Some(INTROSPECT_BUDGET));
                let out = client.introspect(&req);
                client.close();
                out
            });
            return match res {
                Ok(val) => {
                    self.keep_asked_password(&conn, used_pw.as_deref());
                    self.keep_asked_ssh_secret(&conn, used_ssh.as_deref());
                    val
                }
                Err(mut err) => {
                    self.forget_refused_password(&conn, &mut err);
                    let mut out = json!({ "errorMessage": err.message });
                    if let Some(fix) = err.fix {
                        out["fix"] = Value::String(fix.to_string());
                    }
                    out
                }
            };
        }
        json!({
            "errorMessage": format!("Database introspection for {engine} is not yet wired in the Rust desktop shell."),
        })
    }

    fn apply_edits(&self, args: &[Value]) -> Value {
        let conn_id = args.first().and_then(Value::as_str).unwrap_or("");
        let Some(conn) = self.lookup_target(&json!({ "connectionId": conn_id })) else {
            return json!({ "ok": false, "reason": "failed", "message": "Unknown connection." });
        };
        let Some(target) = args.get(1).and_then(Value::as_object) else {
            return json!({ "ok": false, "reason": "invalid" });
        };
        let (Some(schema), Some(table_name)) = (
            target
                .get("schema")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty() && utf16_len(s) <= 256),
            target
                .get("name")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty() && utf16_len(s) <= 256),
        ) else {
            return json!({ "ok": false, "reason": "invalid" });
        };
        let Some(changes) = parse_row_edit_changes(args.get(2)) else {
            return json!({ "ok": false, "reason": "invalid" });
        };
        let confirm_name = args
            .get(3)
            .and_then(Value::as_str)
            .filter(|s| utf16_len(s) <= 200);

        let guarded = GuardedConnection::from_record(&conn);
        if let Some(refused) = edit_guard(&guarded, confirm_name) {
            return refused;
        }
        if guarded.engine == "sqlite" {
            let file_path = extract_file_db_path(&conn);
            if !is_valid_file_path(file_path) {
                return json!({
                    "ok": false,
                    "reason": "failed",
                    "message": "Missing or invalid database file path.",
                    "fix": "file-missing",
                });
            }
            let p = Path::new(file_path);
            if self.is_sql_path_blocked(p) {
                return json!({
                    "ok": false,
                    "reason": "failed",
                    "message": "This file is in a protected folder.",
                    "fix": "blocked-path",
                });
            }
            let real_path = fs::canonicalize(p).unwrap_or_else(|_| p.to_path_buf());
            let mut driver = SqliteDriver::new(real_path, false);
            driver.lock_wait = self.runs.edit_lock_wait(conn_id);
            let detail_req = SqlIntrospectRequest::Detail {
                schema: schema.to_string(),
                name: table_name.to_string(),
                kind: "table".to_string(),
                signature: None,
            };
            let detail_res =
                match driver.introspect(&detail_req, Instant::now() + INTROSPECT_BUDGET) {
                    Ok(v) => v,
                    Err(err) => {
                        let mut out = json!({
                            "ok": false,
                            "reason": "failed",
                            "message": err.message,
                        });
                        if let Some(fix) = err.fix {
                            out["fix"] = Value::String(fix.to_string());
                        }
                        return out;
                    }
                };
            let Some(table) =
                row_edit_table_from_detail("sqlite", schema, table_name, &detail_res["detail"])
            else {
                return json!({ "ok": false, "reason": "not-editable" });
            };
            if row_edit_problem(&table, &changes).is_some() {
                return json!({ "ok": false, "reason": "invalid" });
            }
            let stmts = build_row_edit_statements(&table, &changes);
            let _turn = self.runs.begin_edit(conn_id);
            let deadline = Instant::now() + Duration::from_millis(ROW_EDIT_BUDGET_MS);
            return match driver.apply_edits(&stmts, deadline) {
                Ok(applied) => json!({ "ok": true, "applied": applied }),
                Err(err) => {
                    let mut out = json!({
                        "ok": false,
                        "reason": "failed",
                        "message": err.message,
                    });
                    if let Some(fix) = err.fix {
                        out["fix"] = Value::String(fix.to_string());
                    }
                    if let Some(edit) = err.edit {
                        out["edit"] = edit.to_json();
                    }
                    out
                }
            };
        }

        if guarded.engine == "duckdb" {
            let file_path = extract_file_db_path(&conn);
            if !is_valid_file_path(file_path) {
                return json!({
                    "ok": false,
                    "reason": "failed",
                    "message": "Missing or invalid database file path.",
                    "fix": "file-missing",
                });
            }
            let p = Path::new(file_path);
            if self.is_sql_path_blocked(p) {
                return json!({
                    "ok": false,
                    "reason": "failed",
                    "message": "This file is in a protected folder.",
                    "fix": "blocked-path",
                });
            }
            let real_path = fs::canonicalize(p).unwrap_or_else(|_| p.to_path_buf());
            let detail_req = SqlIntrospectRequest::Detail {
                schema: schema.to_string(),
                name: table_name.to_string(),
                kind: "table".to_string(),
                signature: None,
            };
            let detail_res =
                match self
                    .duckdb_sessions
                    .introspect(conn_id, &real_path, false, &detail_req)
                {
                    Ok(v) => v,
                    Err(err) => {
                        let mut out = json!({
                            "ok": false,
                            "reason": "failed",
                            "message": err.message,
                        });
                        if let Some(fix) = err.fix {
                            out["fix"] = Value::String(fix.to_string());
                        }
                        return out;
                    }
                };
            let Some(table) =
                row_edit_table_from_detail("duckdb", schema, table_name, &detail_res["detail"])
            else {
                return json!({ "ok": false, "reason": "not-editable" });
            };
            if row_edit_problem(&table, &changes).is_some() {
                return json!({ "ok": false, "reason": "invalid" });
            }
            let stmts = build_row_edit_statements(&table, &changes);
            let deadline = Instant::now() + Duration::from_millis(ROW_EDIT_BUDGET_MS);
            return match self
                .duckdb_sessions
                .apply_edits(conn_id, &real_path, &stmts, deadline)
            {
                Ok(applied) => json!({ "ok": true, "applied": applied }),
                Err(err) => {
                    let mut out = json!({
                        "ok": false,
                        "reason": "failed",
                        "message": err.message,
                    });
                    if let Some(fix) = err.fix {
                        out["fix"] = Value::String(fix.to_string());
                    }
                    if let Some(edit) = err.edit {
                        out["edit"] = edit.to_json();
                    }
                    out
                }
            };
        }

        if matches!(guarded.engine.as_str(), "libsql" | "neon") {
            if let Some(obj) = conn.as_object()
                && self.draft_has_blocked_path(obj)
            {
                return json!({
                    "ok": false,
                    "reason": "failed",
                    "message": "This file is in a protected folder.",
                    "fix": "blocked-path",
                });
            }
            let mut prepared = match self.prepare_http_engine(
                &conn,
                None,
                None,
                Some(conn_id),
                false,
                INTROSPECT_BUDGET,
            ) {
                Ok(p) => p,
                Err(err) => {
                    let mut out = json!({
                        "ok": false,
                        "reason": "failed",
                        "message": err.message,
                    });
                    if let Some(fix) = err.fix {
                        out["fix"] = Value::String(fix.to_string());
                    }
                    return out;
                }
            };
            let used_pw = prepared.password.clone();
            let detail_req = SqlIntrospectRequest::Detail {
                schema: schema.to_string(),
                name: table_name.to_string(),
                kind: "table".to_string(),
                signature: None,
            };
            let detail_res = match &prepared.driver {
                HttpSqlDriver::Libsql(client) => client.introspect(&detail_req),
                HttpSqlDriver::Neon(client) => client.introspect(&detail_req),
                _ => unreachable!(),
            };
            let detail_val = match detail_res {
                Ok(v) => v,
                Err(mut err) => {
                    self.forget_refused_password(&conn, &mut err);
                    let mut out = json!({
                        "ok": false,
                        "reason": "failed",
                        "message": err.message,
                    });
                    if let Some(fix) = err.fix {
                        out["fix"] = Value::String(fix.to_string());
                    }
                    return out;
                }
            };
            let Some(table) = row_edit_table_from_detail(
                &guarded.engine,
                schema,
                table_name,
                &detail_val["detail"],
            ) else {
                return json!({ "ok": false, "reason": "not-editable" });
            };
            if row_edit_problem(&table, &changes).is_some() {
                return json!({ "ok": false, "reason": "invalid" });
            }
            let stmts = build_row_edit_statements(&table, &changes);
            let apply_res = match &mut prepared.driver {
                HttpSqlDriver::Libsql(client) => {
                    client.apply_edits(&stmts, Duration::from_millis(ROW_EDIT_BUDGET_MS))
                }
                HttpSqlDriver::Neon(client) => client.apply_edits(&stmts),
                _ => unreachable!(),
            };
            return match apply_res {
                Ok(applied) => {
                    self.keep_asked_password(&conn, used_pw.as_deref());
                    json!({ "ok": true, "applied": applied })
                }
                Err(err) => {
                    let mut driver_err = SqlDriverError {
                        message: err.message.clone(),
                        step: None,
                        fix: err.fix,
                        host_key: None,
                        cancelled: false,
                        timed_out: false,
                        explained: false,
                    };
                    self.forget_refused_password(&conn, &mut driver_err);
                    let mut out = json!({
                        "ok": false,
                        "reason": "failed",
                        "message": err.message,
                    });
                    if let Some(fix) = driver_err.fix {
                        out["fix"] = Value::String(fix.to_string());
                    }
                    if let Some(edit) = err.edit {
                        out["edit"] = edit.to_json();
                    }
                    out
                }
            };
        }

        if is_socket_sql_engine(&guarded.engine) {
            if let Some(obj) = conn.as_object()
                && self.draft_has_blocked_path(obj)
            {
                return json!({
                    "ok": false,
                    "reason": "failed",
                    "message": "This file is in a protected folder.",
                    "fix": "blocked-path",
                });
            }
            let prepared = match self.prepare_socket_config(
                &conn,
                None,
                None,
                Some(conn_id),
                false,
                INTROSPECT_BUDGET,
            ) {
                Ok(p) => p,
                Err(mut err) => {
                    self.forget_refused_password(&conn, &mut err);
                    let mut out = json!({
                        "ok": false,
                        "reason": "failed",
                        "message": err.message,
                    });
                    if let Some(fix) = err.fix {
                        out["fix"] = Value::String(fix.to_string());
                    }
                    return out;
                }
            };
            let used_pw = prepared.config.password.clone();
            let used_ssh = prepared.ssh_secret.clone();
            let mut client = match connect_socket_client(&guarded.engine, &prepared) {
                Ok(c) => c,
                Err(mut err) => {
                    self.forget_refused_password(&conn, &mut err);
                    let mut out = json!({
                        "ok": false,
                        "reason": "failed",
                        "message": err.message,
                    });
                    if let Some(fix) = err.fix {
                        out["fix"] = Value::String(fix.to_string());
                    }
                    return out;
                }
            };
            client.set_io_timeout(Some(Duration::from_millis(ROW_EDIT_BUDGET_MS)));
            let detail_req = SqlIntrospectRequest::Detail {
                schema: schema.to_string(),
                name: table_name.to_string(),
                kind: "table".to_string(),
                signature: None,
            };
            let detail_val = match client.introspect(&detail_req) {
                Ok(v) => v,
                Err(mut err) => {
                    client.close();
                    self.forget_refused_password(&conn, &mut err);
                    let mut out = json!({
                        "ok": false,
                        "reason": "failed",
                        "message": err.message,
                    });
                    if let Some(fix) = err.fix {
                        out["fix"] = Value::String(fix.to_string());
                    }
                    return out;
                }
            };
            let Some(table) = row_edit_table_from_detail(
                &guarded.engine,
                schema,
                table_name,
                &detail_val["detail"],
            ) else {
                client.close();
                return json!({ "ok": false, "reason": "not-editable" });
            };
            if row_edit_problem(&table, &changes).is_some() {
                client.close();
                return json!({ "ok": false, "reason": "invalid" });
            }
            let stmts = build_row_edit_statements(&table, &changes);
            let deadline = Instant::now() + Duration::from_millis(ROW_EDIT_BUDGET_MS);
            let apply_res = client.apply_edits(&stmts, deadline);
            client.close();
            return match apply_res {
                Ok(applied) => {
                    self.keep_asked_password(&conn, used_pw.as_deref());
                    self.keep_asked_ssh_secret(&conn, used_ssh.as_deref());
                    json!({ "ok": true, "applied": applied })
                }
                Err(err) => {
                    let mut driver_err = SqlDriverError {
                        message: err.message.clone(),
                        step: None,
                        fix: err.fix,
                        host_key: None,
                        cancelled: false,
                        timed_out: false,
                        explained: false,
                    };
                    self.forget_refused_password(&conn, &mut driver_err);
                    let mut out = json!({
                        "ok": false,
                        "reason": "failed",
                        "message": err.message,
                    });
                    if let Some(fix) = driver_err.fix {
                        out["fix"] = Value::String(fix.to_string());
                    }
                    if let Some(edit) = err.edit {
                        out["edit"] = edit.to_json();
                    }
                    out
                }
            };
        }

        json!({
            "ok": false,
            "reason": "failed",
            "message": format!("Row edits for {} are not yet wired in the Rust desktop shell.", guarded.engine),
        })
    }

    fn take_early_stage_cancel(&self, stage_id: &str) -> bool {
        let mut guard = self
            .early_stage_cancels
            .lock()
            .expect("stage cancels mutex");
        if let Some(pos) = guard.iter().position(|id| id == stage_id) {
            guard.remove(pos);
            true
        } else {
            false
        }
    }

    fn remember_early_stage_cancel(&self, stage_id: &str) {
        let mut guard = self
            .early_stage_cancels
            .lock()
            .expect("stage cancels mutex");
        if !guard.iter().any(|id| id == stage_id) {
            if guard.len() >= MAX_REMEMBERED_STAGE_CANCELS {
                guard.pop_front();
            }
            guard.push_back(stage_id.to_string());
        }
    }

    fn cancel_stage_remote(&self, args: &[Value]) -> Value {
        let Some(stage_id) = args
            .first()
            .and_then(Value::as_str)
            .filter(|id| is_valid_run_id(id))
        else {
            return json!({ "cancelled": false });
        };
        let active = self
            .active_stages
            .lock()
            .expect("active stages mutex")
            .get(stage_id)
            .cloned();
        let Some(active) = active else {
            self.remember_early_stage_cancel(stage_id);
            return json!({ "cancelled": false });
        };
        active.aborted.store(true, Ordering::SeqCst);
        json!({ "cancelled": self.runs.cancel(&active.run_id) })
    }

    fn stage_remote(&self, args: &[Value]) -> Value {
        let Some(req) = args.first().and_then(Value::as_object) else {
            return json!({
                "ok": false,
                "status": "sql-error",
                "errorMessage": "Invalid cross-source staging request.",
            });
        };
        let Some(stage_id) = req
            .get("stageId")
            .and_then(Value::as_str)
            .filter(|s| is_valid_run_id(s))
        else {
            return json!({
                "ok": false,
                "status": "sql-error",
                "errorMessage": "Invalid cross-source stage ID.",
            });
        };
        let Some(engine_id) = req
            .get("engineId")
            .and_then(Value::as_str)
            .filter(|s| is_sql_local_id(s))
        else {
            return json!({
                "ok": false,
                "status": "sql-error",
                "errorMessage": "The native Local SQL engine is not open for this window.",
            });
        };
        let Some(target) = req
            .get("target")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty() && utf16_len(s) <= 200)
        else {
            return json!({
                "ok": false,
                "status": "connection-failed",
                "errorMessage": "remote(connection, query) requires a non-empty connection name or id.",
            });
        };
        let Some(sql) = req
            .get("sql")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty() && s.len() <= MAX_QUERY_BYTES)
        else {
            return json!({
                "ok": false,
                "status": "sql-error",
                "errorMessage": "Invalid remote SQL subquery.",
            });
        };
        let timeout_ms = req
            .get("timeoutMs")
            .and_then(Value::as_u64)
            .filter(|&n| n > 0 && n <= MAX_QUERY_TIMEOUT_MS)
            .unwrap_or(30_000);

        if self.take_early_stage_cancel(stage_id) {
            return json!({
                "ok": false,
                "status": "cancelled",
                "errorMessage": "Query cancelled.",
            });
        }
        if !self.sql_local.owns_engine(engine_id) {
            return json!({
                "ok": false,
                "status": "sql-error",
                "errorMessage": "The native Local SQL engine is not open for this window.",
            });
        }

        let run_id = format!("xsrc_{}", generate_uuid_v4().replace('-', ""));
        let state = Arc::new(ActiveStage {
            run_id: run_id.clone(),
            aborted: AtomicBool::new(false),
        });
        {
            let mut active = self.active_stages.lock().expect("active stages mutex");
            if active.contains_key(stage_id) {
                return json!({
                    "ok": false,
                    "status": "sql-error",
                    "errorMessage": "Duplicate cross-source stage ID.",
                });
            }
            active.insert(stage_id.to_string(), Arc::clone(&state));
        }

        struct StageCleanup<'a> {
            svc: &'a SqlService,
            stage_id: &'a str,
            run_id: &'a str,
            run_open: bool,
        }
        impl Drop for StageCleanup<'_> {
            fn drop(&mut self) {
                self.svc
                    .active_stages
                    .lock()
                    .expect("active stages mutex")
                    .remove(self.stage_id);
                if self.run_open {
                    self.svc.runs.cancel(self.run_id);
                }
            }
        }

        let mut cleanup = StageCleanup {
            svc: self,
            stage_id,
            run_id: &run_id,
            run_open: false,
        };

        if self.take_early_stage_cancel(stage_id) || state.aborted.load(Ordering::SeqCst) {
            return json!({
                "ok": false,
                "status": "cancelled",
                "errorMessage": "Query cancelled.",
            });
        }

        let mut all_conns = self
            .saved_connections
            .lock()
            .expect("saved_connections mutex")
            .clone();
        all_conns.extend(
            self.adhoc_connections
                .lock()
                .expect("adhoc_connections mutex")
                .iter()
                .cloned(),
        );
        let conn = match resolve_connection_by_target(&all_conns, target) {
            Ok(c) => c,
            Err(msg) => {
                return json!({
                    "ok": false,
                    "status": "connection-failed",
                    "errorMessage": msg,
                });
            }
        };
        let conn_id = conn["id"].as_str().unwrap_or("").to_string();
        let conn_name = conn["name"].as_str().unwrap_or("").to_string();
        let conn_engine = conn["engine"].as_str().unwrap_or("postgres");

        if let Some(problem) = validate_remote_subquery(sql, conn_engine) {
            return json!({
                "ok": false,
                "status": "sql-error",
                "errorMessage": format!("[{conn_name}] {problem}"),
                "connectionId": conn_id,
                "connectionName": conn_name,
            });
        }

        let deadline = Instant::now() + Duration::from_millis(timeout_ms);
        let first = self.execute(&[
            Value::String(run_id.clone()),
            Value::String(conn_id.clone()),
            Value::String(sql.to_string()),
            json!({ "timeoutMs": timeout_ms, "forceReadOnly": true }),
        ]);
        let mut has_more = first["hasMore"].as_bool().unwrap_or(false);
        cleanup.run_open = has_more;

        let first_status = first["status"].as_str().unwrap_or("sql-error");
        if state.aborted.load(Ordering::SeqCst) || first_status == "cancelled" {
            return json!({
                "ok": false,
                "status": "cancelled",
                "errorMessage": first["errorMessage"].as_str().unwrap_or("Query cancelled."),
                "connectionId": conn_id,
                "connectionName": conn_name,
            });
        }
        if first_status == "too-large" && !has_more {
            return json!({
                "ok": false,
                "status": "too-large",
                "errorMessage": format!(
                    "[{conn_name}] {}",
                    first["errorMessage"]
                        .as_str()
                        .unwrap_or("Remote subquery exceeded the result size limit.")
                ),
                "connectionId": conn_id,
                "connectionName": conn_name,
            });
        }
        if first_status != "success" && first_status != "too-large" {
            let mut out = json!({
                "ok": false,
                "status": first_status,
                "errorMessage": format!(
                    "[{conn_name}] {}",
                    first["errorMessage"].as_str().unwrap_or(first_status)
                ),
                "connectionId": conn_id,
                "connectionName": conn_name,
            });
            if let Some(fix) = first.get("fix").and_then(Value::as_str) {
                out["fix"] = Value::String(fix.to_string());
            }
            return out;
        }

        let raw_cols = first["columns"].as_array().cloned().unwrap_or_default();
        if raw_cols.is_empty() {
            return json!({
                "ok": false,
                "status": "sql-error",
                "errorMessage": format!("[{conn_name}] remote(connection, query) must return at least one column."),
                "connectionId": conn_id,
                "connectionName": conn_name,
            });
        }
        let columns = local_copy_columns(&raw_cols);
        let source_names: Vec<String> = raw_cols
            .iter()
            .map(|c| c["name"].as_str().unwrap_or("").to_string())
            .collect();
        let cols_json: Vec<Value> = columns
            .iter()
            .map(|(name, ty)| json!({ "name": name, "type": ty }))
            .collect();

        let first_rows = first["rows"].as_array().cloned().unwrap_or_default();
        if first_rows.is_empty() && !has_more {
            return json!({
                "ok": true,
                "columns": cols_json,
                "rowCount": 0,
                "connectionId": conn_id,
                "connectionName": conn_name,
            });
        }

        let mut ndjson: Vec<u8> = Vec::new();
        let mut total_rows = 0usize;

        let append_rows = |rows: &[Value],
                           ndjson: &mut Vec<u8>,
                           total_rows: &mut usize|
         -> Option<Value> {
            if rows.is_empty() {
                return None;
            }
            if *total_rows + rows.len() > MAX_CROSS_SOURCE_ROWS {
                return Some(json!({
                    "ok": false,
                    "status": "too-large",
                    "errorMessage": format!(
                        "[{conn_name}] Remote subquery exceeded the 100,000-row cross-source limit. Filter or aggregate inside remote('{conn_name}', 'SELECT ...') first."
                    ),
                    "connectionId": conn_id,
                    "connectionName": conn_name,
                }));
            }
            match local_copy_lines(rows, &source_names, &columns) {
                Ok(chunk) => {
                    if ndjson.len() + chunk.len() > MAX_CROSS_SOURCE_BYTES {
                        return Some(json!({
                            "ok": false,
                            "status": "too-large",
                            "errorMessage": format!(
                                "[{conn_name}] Remote subquery exceeded the {} MiB cross-source staging limit. Project fewer columns or filter inside remote('{conn_name}', 'SELECT ...') first.",
                                MAX_CROSS_SOURCE_BYTES / (1024 * 1024)
                            ),
                            "connectionId": conn_id,
                            "connectionName": conn_name,
                        }));
                    }
                    ndjson.extend_from_slice(chunk.as_bytes());
                    *total_rows += rows.len();
                    None
                }
                Err(msg) => Some(json!({
                    "ok": false,
                    "status": "sql-error",
                    "errorMessage": format!("[{conn_name}] {msg}"),
                    "connectionId": conn_id,
                    "connectionName": conn_name,
                })),
            }
        };

        if let Some(err_val) = append_rows(&first_rows, &mut ndjson, &mut total_rows) {
            return err_val;
        }

        while has_more {
            if state.aborted.load(Ordering::SeqCst) {
                return json!({
                    "ok": false,
                    "status": "cancelled",
                    "errorMessage": "Query cancelled.",
                    "connectionId": conn_id,
                    "connectionName": conn_name,
                });
            }
            if Instant::now() >= deadline {
                return json!({
                    "ok": false,
                    "status": "timeout",
                    "errorMessage": format!("[{conn_name}] Query exceeded timeout"),
                    "connectionId": conn_id,
                    "connectionName": conn_name,
                });
            }
            let remaining = STAGE_FETCH_BATCH_ROWS
                .min(MAX_CROSS_SOURCE_ROWS - total_rows + 1)
                .max(1);
            let page = self.runs.fetch(&run_id, remaining, STAGE_FETCH_BATCH_BYTES);
            if page["done"].as_bool().unwrap_or(true) {
                has_more = false;
                cleanup.run_open = false;
            }
            if let Some(err_msg) = page.get("errorMessage").and_then(Value::as_str) {
                return json!({
                    "ok": false,
                    "status": if state.aborted.load(Ordering::SeqCst) { "cancelled" } else { "sql-error" },
                    "errorMessage": format!("[{conn_name}] {err_msg}"),
                    "connectionId": conn_id,
                    "connectionName": conn_name,
                });
            }
            if let Some(page_rows) = page.get("rows").and_then(Value::as_array)
                && let Some(err_val) = append_rows(page_rows, &mut ndjson, &mut total_rows)
            {
                return err_val;
            }
        }

        if total_rows == 0 {
            return json!({
                "ok": true,
                "columns": cols_json,
                "rowCount": 0,
                "connectionId": conn_id,
                "connectionName": conn_name,
            });
        }

        let file_name = format!("lingua_remote_{}.ndjson", generate_uuid_v4());
        if !self.sql_local.owns_engine(engine_id) {
            return json!({
                "ok": false,
                "status": "sql-error",
                "errorMessage": "The native Local SQL engine is not open for this window.",
                "connectionId": conn_id,
                "connectionName": conn_name,
            });
        }
        if let Err(msg) = self
            .sql_local
            .register_raw_file(engine_id, &file_name, &ndjson)
        {
            return json!({
                "ok": false,
                "status": "sql-error",
                "errorMessage": msg,
                "connectionId": conn_id,
                "connectionName": conn_name,
            });
        }
        if state.aborted.load(Ordering::SeqCst) {
            let _ = self.sql_local.drop_raw_file(engine_id, &file_name);
            return json!({
                "ok": false,
                "status": "cancelled",
                "errorMessage": "Query cancelled.",
                "connectionId": conn_id,
                "connectionName": conn_name,
            });
        }

        json!({
            "ok": true,
            "columns": cols_json,
            "fileName": file_name,
            "rowCount": total_rows,
            "connectionId": conn_id,
            "connectionName": conn_name,
        })
    }

    fn resolve_db_password(
        &self,
        conn: &Value,
        explicit: Option<&str>,
    ) -> Result<Option<String>, SqlDriverError> {
        // A connection refused for its settings never opens the keychain.
        if conn["engine"].as_str().is_some_and(is_socket_sql_engine) {
            socket_endpoint_for(conn)?;
        } else {
            http_endpoint_for(conn)?;
        }
        if let Some(pw) = explicit {
            return Ok(Some(pw.to_string()));
        }
        let mode = conn["passwordMode"].as_str().unwrap_or("none");
        if mode == "none" {
            return Ok(None);
        }
        let id = conn["id"].as_str().unwrap_or("");
        if let Some(pw) = self
            .session_secrets
            .lock()
            .expect("sql secrets mutex")
            .get(id)
            .and_then(|s| s.database.clone())
        {
            return Ok(Some(pw));
        }
        if mode == "keychain"
            && let Some(key) = secret_ref(conn, "database")
            && let Some(pw) = self.secrets.get_internal(key)
        {
            return Ok(Some(pw));
        }
        Err(SqlDriverError::connect(
            "auth",
            "password-needed",
            "This connection needs its password.",
        ))
    }

    fn forget_refused_password(&self, conn: &Value, err: &mut SqlDriverError) {
        if err.fix != Some("auth") {
            return;
        }
        let id = conn["id"].as_str().unwrap_or("");
        if id.is_empty() {
            return;
        }
        let mode = conn["passwordMode"].as_str().unwrap_or("none");
        let was_asked = self
            .keep_on_success
            .lock()
            .expect("keep_on_success mutex")
            .remove(id);
        if mode == "session" || was_asked {
            let mut secrets = self.session_secrets.lock().expect("sql secrets mutex");
            if let Some(entry) = secrets.get_mut(id) {
                entry.database = None;
                if entry.ssh.is_none() {
                    secrets.remove(id);
                }
            }
            err.fix = Some("password-needed");
        }
    }

    fn keep_asked_password(&self, conn: &Value, used_pw: Option<&str>) {
        let Some(used) = used_pw else { return };
        let id = conn["id"].as_str().unwrap_or("");
        if id.is_empty() || !self.secrets.is_encrypted() {
            return;
        }
        let should_keep = self
            .keep_on_success
            .lock()
            .expect("keep_on_success mutex")
            .remove(id);
        if !should_keep {
            return;
        }
        let typed = self
            .session_secrets
            .lock()
            .expect("sql secrets mutex")
            .get(id)
            .and_then(|s| s.database.clone());
        if typed.as_deref() != Some(used) {
            return;
        }
        let _mutation = self.mutation_lock.lock().expect("sql mutation mutex");
        let Ok((_lock, mut stored)) = self.begin_change() else {
            return;
        };
        let next = &mut stored.listed;
        let Some(idx) = next.iter().position(|c| c["id"].as_str() == Some(id)) else {
            return;
        };
        if next[idx]["passwordMode"].as_str() != Some("keychain") {
            return;
        }
        let Some(curr_obj) = next[idx].as_object() else {
            return;
        };
        if !same_connection_target(conn, curr_obj) {
            return;
        }
        let key = fresh_secret_id(id, "database");
        if self.secrets.set_internal(&key, used).is_err() {
            return;
        }
        let previous = next[idx].clone();
        if !next[idx][SECRET_IDS].is_object() {
            next[idx][SECRET_IDS] = json!({});
        }
        next[idx][SECRET_IDS]["database"] = json!(key);
        let updated = next[idx].clone();
        if persist_connections(&self.user_data_dir, &stored).is_err() {
            let _ = self.secrets.delete_internal(&key);
            return;
        }
        *self
            .saved_connections
            .lock()
            .expect("saved_connections mutex") = stored.listed;
        let _ = self.purge_unreferenced(id, &previous, &updated);
        let mut secrets = self.session_secrets.lock().expect("sql secrets mutex");
        if let Some(entry) = secrets.get_mut(id) {
            if entry.database.as_deref() == Some(used) {
                entry.database = None;
            }
            if entry.database.is_none() && entry.ssh.is_none() {
                secrets.remove(id);
            }
        }
    }

    fn resolve_ssh_secret(
        &self,
        conn: &Value,
        explicit: Option<&str>,
    ) -> Result<Option<String>, SqlDriverError> {
        let Some(ssh) = conn.get("ssh").and_then(Value::as_object) else {
            return Ok(None);
        };
        let mode = ssh
            .get("secretMode")
            .and_then(Value::as_str)
            .unwrap_or("none");
        if mode == "none" {
            return Ok(None);
        }
        if let Some(pw) = explicit {
            return Ok(Some(pw.to_string()));
        }
        let id = conn["id"].as_str().unwrap_or("");
        if let Some(pw) = self
            .session_secrets
            .lock()
            .expect("sql secrets mutex")
            .get(id)
            .and_then(|s| s.ssh.clone())
        {
            return Ok(Some(pw));
        }
        if mode == "keychain"
            && let Some(key) = secret_ref(conn, "ssh")
            && let Some(pw) = self.secrets.get_internal(key)
        {
            return Ok(Some(pw));
        }
        Err(SqlDriverError::connect(
            "ssh",
            "ssh-password-needed",
            "The SSH sign-in needs its password or key passphrase.",
        ))
    }

    /// Keeps a host key to trust once, and drops an asked SSH secret that was refused.
    fn handle_ssh_error(
        &self,
        conn: &Value,
        is_saved_target: bool,
        used: Option<&str>,
        err: &mut SqlDriverError,
    ) {
        if let Some(ref hk) = err.host_key {
            self.ssh_targets.remember(hk);
        }
        let refused = match err.fix {
            Some("ssh-auth") => true,
            // A key file that cannot be read says nothing about its passphrase.
            Some("ssh-key") => conn["ssh"]["keyPath"]
                .as_str()
                .is_some_and(|path| self.ssh_targets.read_private_key(path).is_ok()),
            _ => false,
        };
        let id = conn["id"].as_str().unwrap_or("");
        if !refused || !is_saved_target || id.is_empty() {
            return;
        }
        let mut secrets = self.session_secrets.lock().expect("sql secrets mutex");
        let kept = secrets.get(id).and_then(|s| s.ssh.as_deref());
        if kept.is_some() && kept != used {
            // Typed again while this sign-in was failing.
            return;
        }
        let was_asked = self
            .keep_ssh_on_success
            .lock()
            .expect("keep_ssh_on_success mutex")
            .remove(id);
        if conn["ssh"]["secretMode"] == "session" || was_asked {
            if let Some(entry) = secrets.get_mut(id) {
                entry.ssh = None;
                if entry.database.is_none() {
                    secrets.remove(id);
                }
            }
            err.fix = Some("ssh-password-needed");
        }
    }

    fn keep_asked_ssh_secret(&self, conn: &Value, used_secret: Option<&str>) {
        let Some(used) = used_secret else { return };
        let id = conn["id"].as_str().unwrap_or("");
        if id.is_empty() || !self.secrets.is_encrypted() {
            return;
        }
        let should_keep = self
            .keep_ssh_on_success
            .lock()
            .expect("keep_ssh_on_success mutex")
            .remove(id);
        if !should_keep {
            return;
        }
        let typed = self
            .session_secrets
            .lock()
            .expect("sql secrets mutex")
            .get(id)
            .and_then(|s| s.ssh.clone());
        if typed.as_deref() != Some(used) {
            return;
        }
        let _mutation = self.mutation_lock.lock().expect("sql mutation mutex");
        let Ok((_lock, mut stored)) = self.begin_change() else {
            return;
        };
        let next = &mut stored.listed;
        let Some(idx) = next.iter().position(|c| c["id"].as_str() == Some(id)) else {
            return;
        };
        if next[idx]["ssh"]["secretMode"].as_str() != Some("keychain") {
            return;
        }
        let Some(curr_obj) = next[idx].as_object() else {
            return;
        };
        if !same_connection_target(conn, curr_obj) {
            return;
        }
        let key = fresh_secret_id(id, "ssh");
        if self.secrets.set_internal(&key, used).is_err() {
            return;
        }
        let previous = next[idx].clone();
        if !next[idx][SECRET_IDS].is_object() {
            next[idx][SECRET_IDS] = json!({});
        }
        next[idx][SECRET_IDS]["ssh"] = json!(key);
        let updated = next[idx].clone();
        if persist_connections(&self.user_data_dir, &stored).is_err() {
            let _ = self.secrets.delete_internal(&key);
            return;
        }
        *self
            .saved_connections
            .lock()
            .expect("saved_connections mutex") = stored.listed;
        let _ = self.purge_unreferenced(id, &previous, &updated);
        let mut secrets = self.session_secrets.lock().expect("sql secrets mutex");
        if let Some(entry) = secrets.get_mut(id) {
            if entry.ssh.as_deref() == Some(used) {
                entry.ssh = None;
            }
            if entry.database.is_none() && entry.ssh.is_none() {
                secrets.remove(id);
            }
        }
    }

    fn prepare_http_engine(
        &self,
        conn: &Value,
        explicit_password: Option<&str>,
        explicit_ssh: Option<&str>,
        pool_conn_id: Option<&str>,
        read_only: bool,
        timeout: Duration,
    ) -> Result<PreparedHttpEngine, SqlDriverError> {
        let password = self.resolve_db_password(conn, explicit_password);
        let ssh_secret = self.resolve_ssh_secret(conn, explicit_ssh);
        let used_ssh = ssh_secret.as_ref().ok().cloned().flatten();
        connect_http_engine(
            conn,
            password,
            ssh_secret,
            &self.ssh_targets,
            &self.ssh_tunnels,
            pool_conn_id,
            read_only,
            timeout,
        )
        .map_err(|mut err| {
            self.handle_ssh_error(conn, pool_conn_id.is_some(), used_ssh.as_deref(), &mut err);
            err
        })
    }

    fn prepare_socket_config(
        &self,
        conn: &Value,
        explicit_password: Option<&str>,
        explicit_ssh: Option<&str>,
        pool_conn_id: Option<&str>,
        read_only: bool,
        timeout: Duration,
    ) -> Result<PreparedSocketConfig, SqlDriverError> {
        let password = self.resolve_db_password(conn, explicit_password);
        let ssh_secret = self.resolve_ssh_secret(conn, explicit_ssh);
        let used_ssh = ssh_secret.as_ref().ok().cloned().flatten();
        build_socket_config(
            conn,
            password,
            ssh_secret,
            &self.ssh_targets,
            &self.ssh_tunnels,
            pool_conn_id,
            read_only,
            timeout,
        )
        .map_err(|mut err| {
            self.handle_ssh_error(conn, pool_conn_id.is_some(), used_ssh.as_deref(), &mut err);
            err
        })
    }

    fn test_socket_connection(
        &self,
        conn: &Value,
        explicit_password: Option<&str>,
        explicit_ssh: Option<&str>,
        is_saved_target: bool,
        started: Instant,
    ) -> Value {
        let engine = conn["engine"].as_str().unwrap_or("");
        let pool_id = is_saved_target
            .then(|| conn["id"].as_str())
            .flatten()
            .filter(|s| !s.is_empty());
        let prepared = match self.prepare_socket_config(
            conn,
            explicit_password,
            explicit_ssh,
            pool_id,
            conn["readOnly"].as_bool().unwrap_or(true),
            Duration::from_secs(15),
        ) {
            Ok(p) => p,
            Err(mut err) => {
                if is_saved_target {
                    self.forget_refused_password(conn, &mut err);
                }
                let mut steps = Vec::new();
                if err.step == Some("policy") && err.message.contains("resolves to a private") {
                    steps.push(json!({ "id": "resolve", "status": "ok" }));
                }
                steps.push(failed_test_step(&err));
                return json!({
                    "ok": false,
                    "totalMs": started.elapsed().as_millis() as u64,
                    "steps": steps,
                });
            }
        };

        let mut steps = vec![
            json!({
                "id": "resolve",
                "status": "ok",
                "ms": prepared.resolve_ms,
                "detail": format!("{} → {}", prepared.resolve_host, prepared.first_addr.ip()),
            }),
            json!({
                "id": "policy",
                "status": "ok",
                "ms": 0,
                "detail": if prepared.is_private { "private" } else { "public" },
            }),
        ];
        if let Some(ref ssh) = prepared.ssh_step {
            steps.push(json!({
                "id": "ssh",
                "status": "ok",
                "ms": ssh.ssh_ms,
                "detail": ssh.chain_detail,
            }));
        }

        let conn_start = Instant::now();
        let outcome = connect_socket_client(engine, &prepared).and_then(|mut client| {
            client.set_io_timeout(Some(Duration::from_secs(15)));
            let encrypted = client.is_encrypted();
            let peer = client.peer_ip();
            let ver = client.version();
            client.close();
            ver.map(|v| (encrypted, peer, v))
        });
        let conn_ms = conn_start.elapsed().as_millis() as u64;

        match outcome {
            Ok((encrypted, peer, server_version)) => {
                let tcp_detail = match peer {
                    Some(ip) => format!("{ip}:{}", prepared.config.port),
                    None => format!("{}:{}", prepared.config.host, prepared.config.port),
                };
                steps.push(json!({
                    "id": "tcp",
                    "status": "ok",
                    "ms": conn_ms,
                    "detail": tcp_detail,
                }));
                if encrypted {
                    steps.push(json!({
                        "id": "tls",
                        "status": "ok",
                        "detail": prepared.config.ssl.mode,
                    }));
                } else {
                    steps.push(json!({
                        "id": "tls",
                        "status": "skipped",
                        "detail": prepared.config.ssl.mode,
                    }));
                }
                steps.push(json!({
                    "id": "auth",
                    "status": "ok",
                    "ms": conn_ms,
                    "detail": conn["user"].as_str().unwrap_or(""),
                }));
                let ro = conn["readOnly"].as_bool().unwrap_or(true);
                let detail = if ro {
                    format!("{server_version} · read-only")
                } else {
                    server_version.clone()
                };
                steps.push(json!({
                    "id": "server",
                    "status": "ok",
                    "ms": 0,
                    "detail": detail,
                }));
                if is_saved_target {
                    self.keep_asked_password(conn, prepared.config.password.as_deref());
                    self.keep_asked_ssh_secret(conn, prepared.ssh_secret.as_deref());
                }
                json!({
                    "ok": true,
                    "totalMs": started.elapsed().as_millis() as u64,
                    "serverVersion": server_version,
                    "steps": steps,
                })
            }
            Err(mut err) => {
                if is_saved_target {
                    self.forget_refused_password(conn, &mut err);
                }
                steps.push(failed_test_step(&err));
                json!({
                    "ok": false,
                    "totalMs": started.elapsed().as_millis() as u64,
                    "steps": steps,
                })
            }
        }
    }

    fn test_http_connection(
        &self,
        conn: &Value,
        explicit_password: Option<&str>,
        explicit_ssh: Option<&str>,
        is_saved_target: bool,
        started: Instant,
    ) -> Value {
        let pool_id = is_saved_target
            .then(|| conn["id"].as_str())
            .flatten()
            .filter(|s| !s.is_empty());
        let prepared = match self.prepare_http_engine(
            conn,
            explicit_password,
            explicit_ssh,
            pool_id,
            conn["readOnly"].as_bool().unwrap_or(true),
            Duration::from_secs(30),
        ) {
            Ok(p) => p,
            Err(mut err) => {
                if is_saved_target {
                    self.forget_refused_password(conn, &mut err);
                }
                return json!({
                    "ok": false,
                    "totalMs": started.elapsed().as_millis() as u64,
                    "steps": [failed_test_step(&err)]
                });
            }
        };

        let mut steps = vec![
            json!({
                "id": "resolve",
                "status": "ok",
                "ms": prepared.resolve_ms,
                "detail": format!("{} → {}", prepared.resolve_host, prepared.first_addr.ip()),
            }),
            json!({
                "id": "policy",
                "status": "ok",
                "ms": 0,
                "detail": if prepared.is_private { "private" } else { "public" },
            }),
        ];
        if let Some(ref ssh) = prepared.ssh_step {
            steps.push(json!({
                "id": "ssh",
                "status": "ok",
                "ms": ssh.ssh_ms,
                "detail": ssh.chain_detail,
            }));
        }

        let ver_start = Instant::now();
        let (encrypted, version_res) = match &prepared.driver {
            HttpSqlDriver::D1(c) => (true, c.version()),
            HttpSqlDriver::Libsql(c) => (prepared.ssl_mode != "disable", c.version()),
            HttpSqlDriver::Neon(c) => (true, c.version()),
            HttpSqlDriver::ClickHouse(c) => (c.is_secure(), c.version()),
        };
        let ver_ms = ver_start.elapsed().as_millis() as u64;

        match version_res {
            Ok(server_version) => {
                let tcp_detail = if prepared.ssh_step.is_some() {
                    format!("{}:{}", prepared.host, prepared.port)
                } else {
                    format!("{}:{}", prepared.first_addr.ip(), prepared.port)
                };
                steps.push(json!({
                    "id": "tcp",
                    "status": "ok",
                    "ms": 0,
                    "detail": tcp_detail,
                }));
                if encrypted {
                    steps.push(json!({
                        "id": "tls",
                        "status": "ok",
                        "detail": prepared.ssl_mode,
                    }));
                } else {
                    steps.push(json!({
                        "id": "tls",
                        "status": "skipped",
                        "detail": prepared.ssl_mode,
                    }));
                }
                steps.push(json!({
                    "id": "auth",
                    "status": "ok",
                    "ms": ver_ms,
                    "detail": conn["user"].as_str().unwrap_or(""),
                }));
                let ro = conn["readOnly"].as_bool().unwrap_or(true);
                let detail = if ro {
                    format!("{server_version} · read-only")
                } else {
                    server_version.clone()
                };
                steps.push(json!({
                    "id": "server",
                    "status": "ok",
                    "ms": ver_ms,
                    "detail": detail,
                }));
                if is_saved_target {
                    self.keep_asked_password(conn, prepared.password.as_deref());
                    self.keep_asked_ssh_secret(conn, prepared.ssh_secret.as_deref());
                }
                json!({
                    "ok": true,
                    "totalMs": started.elapsed().as_millis() as u64,
                    "serverVersion": server_version,
                    "steps": steps,
                })
            }
            Err(mut err) => {
                if is_saved_target {
                    self.forget_refused_password(conn, &mut err);
                }
                steps.push(failed_test_step(&err));
                json!({
                    "ok": false,
                    "totalMs": started.elapsed().as_millis() as u64,
                    "steps": steps,
                })
            }
        }
    }

    fn import_readable(&self, source: &str, file: &Path) -> bool {
        let home = normalize_lexical_path(&user_home_dir());
        let real_home = fs::canonicalize(&home)
            .map(|p| normalize_lexical_path(&without_macos_temp_firmlink(&p)))
            .unwrap_or_else(|_| home.clone());
        let norm_file = normalize_lexical_path(file);
        let real_file = fs::canonicalize(file)
            .map(|p| normalize_lexical_path(&without_macos_temp_firmlink(&p)))
            .unwrap_or_else(|_| norm_file.clone());
        for candidate in [norm_file.as_path(), real_file.as_path()] {
            match self.sandbox.blocked_path_family(candidate) {
                None => {}
                Some(BlockedPathFamily::AppData)
                    if is_client_file(source, candidate, &home)
                        || is_client_file(source, candidate, &real_home) => {}
                Some(_) => return false,
            }
        }
        true
    }

    fn import_file(&self, args: &[Value]) -> Value {
        let result = self.import_picked_file(args);
        let found = result["found"].as_array().into_iter().flatten();
        self.ssh_targets
            .offer_imported(found.filter_map(|c| c["draft"].get("ssh")));
        result
    }

    fn import_picked_file(&self, args: &[Value]) -> Value {
        let Some(source) = args
            .first()
            .and_then(Value::as_str)
            .filter(|s| matches!(*s, "tableplus" | "dbeaver" | "datagrip" | "lingua"))
        else {
            return json!({
                "canceled": false,
                "found": [],
                "skipped": 0,
                "error": "unreadable",
            });
        };
        let Some(chosen) = self.dialogs.pick_any_file() else {
            return json!({ "canceled": true });
        };
        if !self.import_readable(source, &chosen) {
            return json!({
                "canceled": false,
                "found": [],
                "skipped": 0,
                "error": "unreadable",
            });
        }
        let data = read_small_file(&chosen, MAX_IMPORT_BYTES);
        let sibling = sibling_file(source, &chosen)
            .filter(|p| self.import_readable(source, p))
            .and_then(|p| read_small_file(&p, MAX_IMPORT_BYTES));
        import_candidates(
            source,
            data.as_deref(),
            sibling.as_deref(),
            &user_home_dir(),
            &chosen,
        )
    }

    fn import_env(&self, args: &[Value]) -> Value {
        let Some(root_id) = args
            .first()
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty() && s.len() <= 256)
        else {
            return json!({
                "canceled": false,
                "found": [],
                "skipped": 0,
                "error": "unreadable",
            });
        };
        if self.sandbox.resolve_capability_path(root_id, "").is_err() {
            return json!({
                "canceled": false,
                "found": [],
                "skipped": 0,
                "error": "unreadable",
            });
        }
        let mut found = Vec::new();
        let mut skipped = 0usize;
        for file in ENV_FILES {
            let Ok(resolved) = self.sandbox.resolve_capability_path(root_id, file) else {
                continue;
            };
            let Some(bytes) = read_small_file(&resolved.absolute_path, MAX_ENV_BYTES) else {
                continue;
            };
            let (mut f, s) = env_candidates(&String::from_utf8_lossy(&bytes), file);
            found.append(&mut f);
            skipped += s;
        }
        checked_candidates(found, skipped)
    }

    fn export_catalog(&self) -> Value {
        let Some(dest) = self.dialogs.save_file("lingua-connections.json", None) else {
            return json!({ "canceled": true });
        };
        if self.sandbox.is_blocked_lexical_or_real(&dest) {
            return json!({ "canceled": false, "ok": false, "count": 0 });
        }
        if fs::symlink_metadata(&dest).is_ok_and(|m| m.file_type().is_symlink()) {
            return json!({ "canceled": false, "ok": false, "count": 0 });
        }
        let saved: Vec<Value> = self
            .saved_connections
            .lock()
            .expect("saved_connections mutex")
            .iter()
            .filter_map(|c| {
                let obj = c.as_object()?;
                let clean = sanitize_connection_draft(obj)?;
                Some(Value::Object(clean))
            })
            .collect();
        let count = saved.len();
        let payload = json!({
            "format": LINGUA_EXPORT_FORMAT,
            "version": 1,
            "exportedAt": system_time_to_iso(Some(SystemTime::now())),
            "connections": saved,
        });
        let ok = serde_json::to_string_pretty(&payload)
            .ok()
            .and_then(|text| write_private_file_atomic(&dest, format!("{text}\n").as_bytes()).ok())
            .is_some();
        json!({
            "canceled": false,
            "ok": ok,
            "count": if ok { count } else { 0 },
        })
    }
}

struct SshTestStep {
    ssh_ms: u64,
    chain_detail: String,
}

struct PreparedSshTunnel {
    tunnel: Arc<SshTunnel>,
    first_host: String,
    first_addr: SocketAddr,
    resolve_ms: u64,
    is_private: bool,
    step: SshTestStep,
    ssh_secret: Option<String>,
}

fn failed_test_step(err: &SqlDriverError) -> Value {
    let mut step = json!({
        "id": err.step.unwrap_or("server"),
        "status": "failed",
        "detail": err.message,
        "fix": err.fix.unwrap_or("unknown"),
    });
    if let Some(ref hk) = err.host_key {
        step["hostKey"] = json!({
            "host": hk.host,
            "port": hk.port,
            "fingerprint": hk.fingerprint,
        });
    }
    step
}

#[allow(clippy::too_many_arguments)]
fn prepare_ssh_tunnel(
    conn: &Value,
    target_host: &str,
    target_port: u16,
    ssh_secret: Result<Option<String>, SqlDriverError>,
    ssh_targets: &SshTargetStore,
    ssh_tunnels: &SshTunnelPool,
    pool_conn_id: Option<&str>,
    timeout: Duration,
) -> Result<PreparedSshTunnel, SqlDriverError> {
    let ssh = conn
        .get("ssh")
        .and_then(Value::as_object)
        .ok_or_else(|| SqlDriverError::connect("ssh", "ssh-unreachable", "Missing SSH config."))?;
    let mut hops: Vec<SshHopSpec> = Vec::new();
    if let Some(jumps) = ssh.get("jumps").and_then(Value::as_array) {
        for jump in jumps {
            let h = jump["host"].as_str().unwrap_or("").trim();
            let p = jump["port"].as_u64().and_then(valid_port).unwrap_or(22);
            let u = jump["user"].as_str().unwrap_or("").trim();
            if h.is_empty() || u.is_empty() {
                return Err(SqlDriverError::connect(
                    "ssh",
                    "ssh-unreachable",
                    "Invalid SSH jump hop configuration.",
                ));
            }
            hops.push(SshHopSpec {
                host: h.to_string(),
                port: p,
                user: u.to_string(),
                known: ssh_targets.known_keys(h, p),
            });
        }
    }
    let bastion_host = ssh.get("host").and_then(Value::as_str).unwrap_or("").trim();
    let bastion_port = ssh
        .get("port")
        .and_then(Value::as_u64)
        .and_then(valid_port)
        .unwrap_or(22);
    let bastion_user = ssh.get("user").and_then(Value::as_str).unwrap_or("").trim();
    if bastion_host.is_empty() || bastion_user.is_empty() {
        return Err(SqlDriverError::connect(
            "ssh",
            "ssh-unreachable",
            "Invalid SSH bastion configuration.",
        ));
    }
    hops.push(SshHopSpec {
        host: bastion_host.to_string(),
        port: bastion_port,
        user: bastion_user.to_string(),
        known: ssh_targets.known_keys(bastion_host, bastion_port),
    });

    let first_host = hops[0].host.clone();
    let first_port = hops[0].port;
    let allow_private = conn["allowPrivateHost"].as_bool().unwrap_or(true);
    if !allow_private && is_blocked_hostname(&first_host) {
        return Err(SqlDriverError::connect(
            "policy",
            "blocked-host",
            "Private or loopback host blocked by policy.",
        ));
    }
    let resolve_start = Instant::now();
    let first_addrs =
        resolve_host_with_timeout(&first_host, first_port, DNS_LOOKUP_TIMEOUT.min(timeout))
            .map_err(|msg| SqlDriverError::connect("resolve", "dns", msg))?;
    let resolve_ms = resolve_start.elapsed().as_millis() as u64;
    if first_addrs.is_empty() {
        return Err(SqlDriverError::connect(
            "resolve",
            "dns",
            "No addresses returned.",
        ));
    }
    let is_private = first_addrs.iter().any(|a| is_private_ip(a.ip()));
    if !allow_private && is_private {
        return Err(SqlDriverError::connect(
            "policy",
            "blocked-host",
            "Host resolves to a private or loopback IP blocked by policy.",
        ));
    }

    let ssh_secret = ssh_secret?;
    let auth_kind = ssh.get("auth").and_then(Value::as_str).unwrap_or("agent");
    let auth = match auth_kind {
        "password" => SshAuthSpec::Password(ssh_secret.clone().unwrap_or_default()),
        "key" => {
            let key_path = ssh
                .get("keyPath")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| {
                    SqlDriverError::connect("ssh", "ssh-key", "SSH private key path is missing.")
                })?;
            let pem = ssh_targets.read_private_key(key_path)?;
            SshAuthSpec::Key {
                pem,
                passphrase: ssh_secret.clone(),
            }
        }
        "agent" => SshAuthSpec::Agent,
        _ => {
            return Err(SqlDriverError::connect(
                "ssh",
                "ssh-auth",
                "Unsupported SSH authentication method.",
            ));
        }
    };

    let mut chain_parts: Vec<String> = hops.iter().map(|h| h.host.clone()).collect();
    chain_parts.push(format!("{target_host}:{target_port}"));
    let chain_detail = chain_parts.join(" → ");

    let first_addr = first_addrs[0];
    let remaining = timeout
        .saturating_sub(resolve_start.elapsed())
        .max(Duration::from_secs(1));
    let tunnel_cfg = SshTunnelConfig {
        hops,
        first_addrs,
        auth,
        connect_timeout: remaining,
    };

    let ssh_start = Instant::now();
    let tunnel = match pool_conn_id {
        Some(cid) => ssh_tunnels.acquire(cid, &tunnel_cfg)?,
        None => SshTunnel::connect(&tunnel_cfg)?,
    };
    let ssh_ms = ssh_start.elapsed().as_millis() as u64;

    Ok(PreparedSshTunnel {
        tunnel,
        first_host,
        first_addr,
        resolve_ms,
        is_private,
        step: SshTestStep {
            ssh_ms,
            chain_detail,
        },
        ssh_secret,
    })
}

enum HttpSqlDriver {
    D1(D1Client),
    Libsql(LibsqlClient),
    Neon(NeonClient),
    ClickHouse(ClickHouseClient),
}

struct PreparedHttpEngine {
    driver: HttpSqlDriver,
    host: String,
    resolve_host: String,
    port: u16,
    first_addr: SocketAddr,
    resolve_ms: u64,
    is_private: bool,
    ssl_mode: String,
    password: Option<String>,
    ssh_secret: Option<String>,
    ssh_step: Option<SshTestStep>,
}

impl HttpSqlDriver {
    fn run(
        &self,
        sql: &str,
        read_write: bool,
        control: &RunControl,
    ) -> Result<HttpQueryResult, SqlDriverError> {
        let query_id = fresh_clickhouse_query_id();
        control.set_cancel_hook(match self {
            Self::D1(client) => client.transport.stop_hook(),
            Self::Libsql(client) => client.transport.stop_hook(),
            Self::Neon(client) => client.transport.stop_hook(),
            Self::ClickHouse(client) => client.stop_hook(query_id.clone()),
        });
        // Stopped while it looked up the host or signed in: the statement is never sent.
        control.check()?;
        match self {
            Self::D1(client) => client.run(sql, read_write),
            Self::Libsql(client) => client.run(sql, read_write),
            Self::Neon(client) => client.run(sql, read_write),
            Self::ClickHouse(client) => client.run_with_query_id(sql, read_write, &query_id),
        }
    }
}

/// Whether the host is private, or why the connection may not use these addresses. A request can go
/// to any of them, so one address is enough to refuse.
fn check_http_addresses(
    engine: &str,
    host: &str,
    secure: bool,
    allow_private: bool,
    addrs: &[SocketAddr],
) -> Result<bool, SqlDriverError> {
    let is_private = |addr: &SocketAddr| is_private_ip(addr.ip());
    if !allow_private && addrs.iter().any(is_private) {
        return Err(SqlDriverError::connect(
            "policy",
            "blocked-host",
            "Host resolves to a private or loopback IP blocked by policy.",
        ));
    }
    if engine == "libsql" && !secure && !addrs.iter().all(is_private) {
        return Err(SqlDriverError::connect(
            "policy",
            "blocked-host",
            format!(
                "{host} is a public address, and a libSQL token goes over plain HTTP only to a private or local server. Turn TLS on."
            ),
        ));
    }
    Ok(addrs.iter().any(is_private))
}

/// Looks up and checks the host before it reports a missing password, as Electron does.
#[allow(clippy::too_many_arguments)]
fn connect_http_engine(
    conn: &Value,
    password: Result<Option<String>, SqlDriverError>,
    ssh_secret: Result<Option<String>, SqlDriverError>,
    ssh_targets: &SshTargetStore,
    ssh_tunnels: &SshTunnelPool,
    pool_conn_id: Option<&str>,
    read_only: bool,
    timeout: Duration,
) -> Result<PreparedHttpEngine, SqlDriverError> {
    let engine = conn["engine"].as_str().unwrap_or("");
    let (host, port, secure, ssl) = http_endpoint_for(conn)?;
    let started = Instant::now();

    if engine == "clickhouse" && conn["ssh"].is_object() {
        let ssh = prepare_ssh_tunnel(
            conn,
            &host,
            port,
            ssh_secret,
            ssh_targets,
            ssh_tunnels,
            pool_conn_id,
            timeout,
        )?;
        let password = password?;
        let remaining = timeout
            .saturating_sub(started.elapsed())
            .max(Duration::from_secs(1));
        let driver = HttpSqlDriver::ClickHouse(ClickHouseClient::connect_with_tunnel(
            &host,
            port,
            Vec::new(),
            &ssl,
            conn["user"].as_str(),
            password.as_deref(),
            conn["database"].as_str(),
            read_only,
            remaining,
            Some(ssh.tunnel),
        )?);
        return Ok(PreparedHttpEngine {
            driver,
            host,
            resolve_host: ssh.first_host,
            port,
            first_addr: ssh.first_addr,
            resolve_ms: ssh.resolve_ms,
            is_private: ssh.is_private,
            ssl_mode: ssl.mode,
            password,
            ssh_secret: ssh.ssh_secret,
            ssh_step: Some(ssh.step),
        });
    }

    let allow_private = conn["allowPrivateHost"].as_bool().unwrap_or(true);
    if !allow_private && is_blocked_hostname(&host) {
        return Err(SqlDriverError::connect(
            "policy",
            "blocked-host",
            "Private or loopback host blocked by policy.",
        ));
    }
    let resolve_start = Instant::now();
    let addrs = resolve_host_with_timeout(&host, port, DNS_LOOKUP_TIMEOUT.min(timeout))
        .map_err(|msg| SqlDriverError::connect("resolve", "dns", msg))?;
    let resolve_ms = resolve_start.elapsed().as_millis() as u64;
    if addrs.is_empty() {
        return Err(SqlDriverError::connect(
            "resolve",
            "dns",
            "No addresses returned.",
        ));
    }
    let is_private = check_http_addresses(engine, &host, secure, allow_private, &addrs)?;
    let password = password?;
    let timeout = timeout.saturating_sub(resolve_start.elapsed());
    let first_addr = addrs[0];
    let driver = match engine {
        "d1" => {
            let acc = conn["d1"]["accountId"].as_str().unwrap_or("");
            let db = conn["d1"]["databaseId"].as_str().unwrap_or("");
            if acc.is_empty() || db.is_empty() {
                return Err(SqlDriverError::connect(
                    "auth",
                    "database",
                    "This D1 connection has no account or database id.",
                ));
            }
            let transport = PinnedHttpTransport::new(&host, port, addrs, true, &ssl, timeout)?;
            HttpSqlDriver::D1(D1Client::new(
                transport,
                acc,
                db,
                password.as_deref().unwrap_or(""),
                read_only,
            ))
        }
        "libsql" => {
            let transport = PinnedHttpTransport::new(&host, port, addrs, secure, &ssl, timeout)?;
            HttpSqlDriver::Libsql(LibsqlClient::new(transport, password.as_deref(), read_only))
        }
        "neon" => {
            let db_host = conn["host"].as_str().unwrap_or("");
            let transport = PinnedHttpTransport::new(&host, port, addrs, true, &ssl, timeout)?;
            HttpSqlDriver::Neon(NeonClient::new(
                transport,
                db_host,
                conn["database"].as_str(),
                conn["user"].as_str(),
                password.as_deref(),
                read_only,
            ))
        }
        "clickhouse" => HttpSqlDriver::ClickHouse(ClickHouseClient::connect(
            &host,
            port,
            addrs,
            &ssl,
            conn["user"].as_str(),
            password.as_deref(),
            conn["database"].as_str(),
            read_only,
            timeout,
        )?),
        _ => {
            return Err(SqlDriverError::sql(format!(
                "Unsupported HTTP SQL engine: {engine}"
            )));
        }
    };
    Ok(PreparedHttpEngine {
        driver,
        resolve_host: host.clone(),
        host,
        port,
        first_addr,
        resolve_ms,
        is_private,
        ssl_mode: ssl.mode,
        password,
        ssh_secret: None,
        ssh_step: None,
    })
}

fn is_http_sql_engine(engine: &str) -> bool {
    matches!(engine, "d1" | "libsql" | "neon" | "clickhouse")
}

enum SocketSqlClient {
    Pg(PgClient),
    Mysql(MysqlClient),
    Mssql(MssqlClient),
}

impl SocketSqlClient {
    fn is_encrypted(&self) -> bool {
        match self {
            Self::Pg(c) => c.is_encrypted(),
            Self::Mysql(c) => c.is_encrypted(),
            Self::Mssql(c) => c.is_encrypted(),
        }
    }

    /// The address that answered, which need not be the first one.
    fn peer_ip(&self) -> Option<std::net::IpAddr> {
        let stream = match self {
            Self::Pg(c) => c.stream(),
            Self::Mysql(c) => c.stream(),
            Self::Mssql(c) => c.stream(),
        };
        stream.sock().peer_addr().ok().map(|addr| addr.ip())
    }

    fn set_io_timeout(&mut self, timeout: Option<Duration>) {
        match self {
            Self::Pg(c) => c.set_io_timeout(timeout),
            Self::Mysql(c) => c.set_io_timeout(timeout),
            Self::Mssql(c) => c.set_io_timeout(timeout),
        }
    }

    fn version(&mut self) -> Result<String, SqlDriverError> {
        match self {
            Self::Pg(c) => c.version(),
            Self::Mysql(c) => c.version(),
            Self::Mssql(c) => c.version(),
        }
    }

    fn name_context(&mut self) -> Result<String, SqlDriverError> {
        match self {
            Self::Pg(c) => c.name_context(),
            Self::Mysql(c) => c.name_context(),
            Self::Mssql(c) => c.name_context(),
        }
    }

    fn estimate_rows(&mut self, sql: &str) -> Result<Option<u64>, SqlDriverError> {
        match self {
            Self::Pg(c) => c.estimate_rows(sql),
            Self::Mysql(c) => c.estimate_rows(sql),
            Self::Mssql(c) => c.estimate_rows(sql),
        }
    }

    fn introspect(&mut self, req: &SqlIntrospectRequest) -> Result<Value, SqlDriverError> {
        match self {
            Self::Pg(c) => c.introspect(req),
            Self::Mysql(c) => c.introspect(req),
            Self::Mssql(c) => c.introspect(req),
        }
    }

    fn apply_edits(
        &mut self,
        stmts: &[crate::sql_engine::RowEditStatement],
        deadline: Instant,
    ) -> Result<usize, crate::sql_engine::SqlEditError> {
        match self {
            Self::Pg(c) => c.apply_edits(stmts, deadline),
            Self::Mysql(c) => c.apply_edits(stmts, deadline),
            Self::Mssql(c) => c.apply_edits(stmts, deadline),
        }
    }

    fn close(self) {
        match self {
            Self::Pg(c) => c.terminate(),
            Self::Mysql(c) => c.quit(),
            Self::Mssql(c) => c.close(),
        }
    }
}

fn connect_socket_client(
    engine: &str,
    prepared: &PreparedSocketConfig,
) -> Result<SocketSqlClient, SqlDriverError> {
    match engine {
        "postgres" => Ok(SocketSqlClient::Pg(PgClient::connect(&prepared.config)?)),
        "mysql" => Ok(SocketSqlClient::Mysql(MysqlClient::connect(
            &prepared.config,
        )?)),
        "sqlserver" => Ok(SocketSqlClient::Mssql(MssqlClient::connect(
            &prepared.config,
        )?)),
        other => Err(SqlDriverError::sql(format!(
            "Unsupported socket SQL engine: {other}"
        ))),
    }
}

struct PreparedSocketConfig {
    config: SocketConfig,
    resolve_host: String,
    first_addr: SocketAddr,
    resolve_ms: u64,
    is_private: bool,
    ssh_secret: Option<String>,
    ssh_step: Option<SshTestStep>,
}

fn ssl_config_from_record(conn: &Value) -> SslConfig {
    let ssl_obj = conn.get("ssl").and_then(Value::as_object);
    let ssl_mode = ssl_obj
        .and_then(|s| s.get("mode"))
        .and_then(Value::as_str)
        .unwrap_or("verify-full")
        .to_string();
    let file = |key: &str| {
        ssl_obj
            .and_then(|s| s.get(key))
            .and_then(Value::as_str)
            .filter(|path| !path.is_empty())
            .map(str::to_string)
    };
    SslConfig {
        mode: ssl_mode,
        ca_path: file("caPath"),
        cert_path: file("certPath"),
        key_path: file("keyPath"),
    }
}

fn socket_endpoint_for(conn: &Value) -> Result<(String, u16, SslConfig), SqlDriverError> {
    let engine = conn["engine"].as_str().unwrap_or("");
    let default_port = match engine {
        "mysql" => 3306,
        "sqlserver" => 1433,
        _ => 5432,
    };
    let host = conn["host"].as_str().unwrap_or("").trim().to_string();
    if host.is_empty() {
        return Err(SqlDriverError::connect("resolve", "dns", "Host is empty."));
    }
    let port = match conn.get("port") {
        None | Some(Value::Null) => default_port,
        Some(v) => v.as_u64().and_then(valid_port).ok_or_else(|| {
            SqlDriverError::connect("resolve", "dns", "Port must be between 1 and 65535.")
        })?,
    };
    let ssl = ssl_config_from_record(conn);
    crate::sql_http_tls::check_settings(&ssl)?;
    Ok((host, port, ssl))
}

/// Resolves and checks a socket SQL host (or first SSH hop) before reporting a missing password, matching Electron.
#[allow(clippy::too_many_arguments)]
fn build_socket_config(
    conn: &Value,
    password: Result<Option<String>, SqlDriverError>,
    ssh_secret: Result<Option<String>, SqlDriverError>,
    ssh_targets: &SshTargetStore,
    ssh_tunnels: &SshTunnelPool,
    pool_conn_id: Option<&str>,
    read_only: bool,
    timeout: Duration,
) -> Result<PreparedSocketConfig, SqlDriverError> {
    let (host, port, ssl) = socket_endpoint_for(conn)?;
    let allow_private = conn["allowPrivateHost"].as_bool().unwrap_or(true);
    let started = Instant::now();

    if conn["ssh"].is_object() {
        let ssh = prepare_ssh_tunnel(
            conn,
            &host,
            port,
            ssh_secret,
            ssh_targets,
            ssh_tunnels,
            pool_conn_id,
            timeout,
        )?;
        let password = password?;
        let remaining = timeout
            .saturating_sub(started.elapsed())
            .min(Duration::from_secs(10))
            .max(Duration::from_secs(1));
        return Ok(PreparedSocketConfig {
            config: SocketConfig {
                host,
                port,
                addrs: Vec::new(),
                database: conn["database"].as_str().map(str::to_string),
                user: conn["user"].as_str().map(str::to_string),
                password,
                ssl,
                read_only,
                connect_timeout: remaining,
                allow_private_host: allow_private,
                tunnel: Some(ssh.tunnel),
            },
            resolve_host: ssh.first_host,
            first_addr: ssh.first_addr,
            resolve_ms: ssh.resolve_ms,
            is_private: ssh.is_private,
            ssh_secret: ssh.ssh_secret,
            ssh_step: Some(ssh.step),
        });
    }

    if !allow_private && is_blocked_hostname(&host) {
        return Err(SqlDriverError::connect(
            "policy",
            "blocked-host",
            "Private or loopback host blocked by policy.",
        ));
    }
    let resolve_start = Instant::now();
    let addrs = resolve_host_with_timeout(&host, port, DNS_LOOKUP_TIMEOUT.min(timeout))
        .map_err(|msg| SqlDriverError::connect("resolve", "dns", msg))?;
    let resolve_ms = resolve_start.elapsed().as_millis() as u64;
    if addrs.is_empty() {
        return Err(SqlDriverError::connect(
            "resolve",
            "dns",
            "No addresses returned.",
        ));
    }
    let is_private = addrs.iter().any(|a| is_private_ip(a.ip()));
    if !allow_private && is_private {
        return Err(SqlDriverError::connect(
            "policy",
            "blocked-host",
            "Host resolves to a private or loopback IP blocked by policy.",
        ));
    }
    let password = password?;
    let first_addr = addrs[0];
    let remaining = timeout
        .saturating_sub(resolve_start.elapsed())
        .min(Duration::from_secs(10))
        .max(Duration::from_secs(1));
    Ok(PreparedSocketConfig {
        resolve_host: host.clone(),
        config: SocketConfig {
            host,
            port,
            addrs,
            database: conn["database"].as_str().map(str::to_string),
            user: conn["user"].as_str().map(str::to_string),
            password,
            ssl,
            read_only,
            connect_timeout: remaining,
            allow_private_host: allow_private,
            tunnel: None,
        },
        first_addr,
        resolve_ms,
        is_private,
        ssh_secret: None,
        ssh_step: None,
    })
}

fn http_endpoint_for(conn: &Value) -> Result<(String, u16, bool, SslConfig), SqlDriverError> {
    let engine = conn["engine"].as_str().unwrap_or("");
    let ssl = ssl_config_from_record(conn);
    let ssl_mode = ssl.mode.clone();
    match engine {
        "d1" => Ok((
            "api.cloudflare.com".to_string(),
            443,
            true,
            SslConfig::default(),
        )),
        "neon" => {
            let db_host = conn["host"].as_str().unwrap_or("").trim();
            if db_host.is_empty() {
                return Err(SqlDriverError::connect("resolve", "dns", "Host is empty."));
            }
            let api_host = match db_host.find('.') {
                Some(dot) => format!("api.{}", &db_host[dot + 1..]),
                None => db_host.to_string(),
            };
            Ok((api_host, 443, true, SslConfig::default()))
        }
        "libsql" => {
            let host = conn["host"].as_str().unwrap_or("").trim();
            if host.is_empty() {
                return Err(SqlDriverError::connect("resolve", "dns", "Host is empty."));
            }
            let secure = ssl_mode != "disable";
            let port = conn["port"]
                .as_u64()
                .and_then(valid_port)
                .unwrap_or(if secure { 443 } else { 8080 });
            let libsql_ssl = SslConfig {
                mode: if secure {
                    "verify-full".to_string()
                } else {
                    "disable".to_string()
                },
                ..Default::default()
            };
            Ok((host.to_string(), port, secure, libsql_ssl))
        }
        "clickhouse" => {
            let host = conn["host"].as_str().unwrap_or("").trim();
            if host.is_empty() {
                return Err(SqlDriverError::connect("resolve", "dns", "Host is empty."));
            }
            let secure = ssl_mode != "disable";
            let port = conn["port"]
                .as_u64()
                .and_then(valid_port)
                .unwrap_or(if secure { 8443 } else { 8123 });
            check_settings(&ssl)?;
            Ok((host.to_string(), port, secure, ssl))
        }
        _ => Err(SqlDriverError::sql(format!(
            "Unsupported HTTP SQL engine: {engine}"
        ))),
    }
}

fn extract_file_db_path(conn: &Value) -> &str {
    conn.get("path")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
}

const MAX_FILE_PATH_LEN: usize = 4_096;
const MAX_HOST_LEN: usize = 253;
const MAX_IDENT_LEN: usize = 128;
const MAX_NAME_LEN: usize = 80;
const MAX_GROUP_LEN: usize = 60;

/// Length as the renderer counts it.
pub(crate) fn utf16_len(s: &str) -> usize {
    s.encode_utf16().count()
}

/// The start of `s` within `max` units, as `slice(0, max)` cuts it.
pub(crate) fn utf16_prefix(s: &str, max: usize) -> &str {
    let mut units = 0;
    let end = s.char_indices().find_map(|(at, ch)| {
        units += ch.len_utf16();
        (units > max).then_some(at)
    });
    &s[..end.unwrap_or(s.len())]
}

fn is_valid_file_path(s: &str) -> bool {
    !s.is_empty()
        && utf16_len(s) <= MAX_FILE_PATH_LEN
        && is_absolute_local_path(s)
        && !s.bytes().any(|b| b <= 0x1F)
}

fn is_valid_host(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= MAX_HOST_LEN
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b':' | b'%' | b'-'))
}

fn is_valid_neon_host(s: &str) -> bool {
    let lower = s.to_ascii_lowercase();
    let Some(prefix) = lower.strip_suffix(".neon.tech") else {
        return false;
    };
    let labels: Vec<&str> = prefix.split('.').collect();
    labels.len() >= 2
        && labels.iter().all(|label| {
            !label.is_empty()
                && label
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'-')
        })
}

fn is_valid_d1_account(s: &str) -> bool {
    s.len() == 32 && s.bytes().all(|b| b.is_ascii_hexdigit())
}

fn is_valid_d1_database(s: &str) -> bool {
    let bytes = s.as_bytes();
    bytes.len() == 36
        && bytes[8] == b'-'
        && bytes[13] == b'-'
        && bytes[18] == b'-'
        && bytes[23] == b'-'
        && bytes
            .iter()
            .enumerate()
            .all(|(i, b)| matches!(i, 8 | 13 | 18 | 23) || b.is_ascii_hexdigit())
}

fn is_file_engine(engine: &str) -> bool {
    matches!(engine, "sqlite" | "duckdb")
}

fn is_http_engine(engine: &str) -> bool {
    matches!(engine, "libsql" | "neon" | "d1")
}

fn valid_port(port: u64) -> Option<u16> {
    (1..=65_535).contains(&port).then_some(port as u16)
}

fn is_broad_mount_root(path: &Path) -> bool {
    let normalized = normalize_lexical_path(path);
    let real = fs::canonicalize(&normalized)
        .map(|p| normalize_lexical_path(&p))
        .unwrap_or_else(|_| normalized.clone());
    let home = normalize_lexical_path(&user_home_dir());
    let real_home = fs::canonicalize(&home)
        .map(|p| normalize_lexical_path(&p))
        .unwrap_or_else(|_| home.clone());
    for candidate in [&normalized, &real] {
        if candidate.parent().is_none() {
            return true;
        }
        if candidate == &home || candidate == &real_home {
            return true;
        }
        if home.parent().is_some_and(|p| candidate == p)
            || real_home.parent().is_some_and(|p| candidate == p)
        {
            return true;
        }
    }
    false
}

/// Try each address in turn. One that never answers uses only its share of the time left.
pub(crate) fn connect_any(addrs: &[SocketAddr], budget: Duration) -> std::io::Result<TcpStream> {
    let deadline = Instant::now() + budget;
    let mut last = Err(std::io::ErrorKind::AddrNotAvailable.into());
    for (index, addr) in addrs.iter().enumerate() {
        let left = deadline.saturating_duration_since(Instant::now());
        let share = left / (addrs.len() - index) as u32;
        last = TcpStream::connect_timeout(addr, share.max(Duration::from_millis(1)));
        if last.is_ok() {
            break;
        }
    }
    last
}

pub(crate) fn resolve_host_with_timeout(
    host: &str,
    port: u16,
    timeout: Duration,
) -> Result<Vec<SocketAddr>, String> {
    let host_owned = host.to_string();
    let (tx, rx) = mpsc::sync_channel(1);
    thread::spawn(move || {
        let res = (host_owned.as_str(), port)
            .to_socket_addrs()
            .map(|iter| iter.collect::<Vec<_>>())
            .map_err(|_| "Could not resolve hostname.".to_string());
        let _ = tx.send(res);
    });
    rx.recv_timeout(timeout)
        .map_err(|_| "Hostname lookup timed out.".to_string())?
}

pub(crate) fn sanitize_connection_draft(draft: &Map<String, Value>) -> Option<Map<String, Value>> {
    let engine = draft
        .get("engine")
        .and_then(Value::as_str)
        .filter(|e| SQL_REMOTE_ENGINES.contains(e))?;
    let name = draft
        .get("name")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("Connection");
    let name = utf16_prefix(name, MAX_NAME_LEN);

    let read_only = match draft.get("readOnly") {
        None | Some(Value::Null) => true,
        Some(Value::Bool(b)) => *b,
        _ => return None,
    };
    let env_val = match draft.get("env") {
        None | Some(Value::Null) => None,
        Some(Value::String(e)) if matches!(e.as_str(), "dev" | "staging" | "prod") => {
            Some(e.clone())
        }
        _ => return None,
    };
    let group = match draft.get("group") {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => {
            let trimmed = s.trim();
            if trimmed.is_empty() {
                None
            } else if utf16_len(trimmed) <= MAX_GROUP_LEN {
                Some(trimmed.to_string())
            } else {
                return None;
            }
        }
        _ => return None,
    };
    let confirm_writes = match draft.get("confirmWrites") {
        None | Some(Value::Null) => None,
        Some(Value::Bool(b)) => Some(*b),
        _ => return None,
    };
    let allow_private = match draft.get("allowPrivateHost") {
        None | Some(Value::Null) => None,
        Some(Value::Bool(b)) => Some(*b),
        _ => return None,
    };

    let mut out = Map::new();
    out.insert("engine".to_string(), Value::String(engine.to_string()));
    out.insert("name".to_string(), json!(name));
    out.insert("readOnly".to_string(), Value::Bool(read_only));
    if let Some(e) = env_val {
        out.insert("env".to_string(), Value::String(e));
    }
    if let Some(g) = group {
        out.insert("group".to_string(), Value::String(g));
    }
    if let Some(confirm) = confirm_writes {
        out.insert("confirmWrites".to_string(), Value::Bool(confirm));
    }
    if let Some(allow) = allow_private {
        out.insert("allowPrivateHost".to_string(), Value::Bool(allow));
    }

    if is_file_engine(engine) {
        let password_mode = match draft.get("passwordMode") {
            None | Some(Value::Null) => "none",
            Some(Value::String(m)) if m == "none" => "none",
            _ => return None,
        };
        let path = draft
            .get("path")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| is_valid_file_path(s))?;
        out.insert(
            "passwordMode".to_string(),
            Value::String(password_mode.to_string()),
        );
        out.insert("path".to_string(), Value::String(path.to_string()));
        return Some(out);
    }

    let password_mode = match draft.get("passwordMode") {
        None | Some(Value::Null) => "session",
        Some(Value::String(m)) if matches!(m.as_str(), "keychain" | "session" | "none") => {
            m.as_str()
        }
        _ => return None,
    };

    if engine == "d1" {
        if password_mode == "none" {
            return None;
        }
        let d1 = draft.get("d1").and_then(Value::as_object)?;
        let acc = d1
            .get("accountId")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| is_valid_d1_account(s))?;
        let db = d1
            .get("databaseId")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| is_valid_d1_database(s))?;
        out.insert(
            "passwordMode".to_string(),
            Value::String(password_mode.to_string()),
        );
        out.insert(
            "d1".to_string(),
            json!({
                "accountId": acc.to_ascii_lowercase(),
                "databaseId": db.to_ascii_lowercase(),
            }),
        );
        return Some(out);
    }

    let host = draft
        .get("host")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| is_valid_host(s))?;
    if engine == "neon" && !is_valid_neon_host(host) {
        return None;
    }

    out.insert("host".to_string(), Value::String(host.to_string()));
    out.insert(
        "passwordMode".to_string(),
        Value::String(password_mode.to_string()),
    );

    if engine != "libsql" {
        for key in ["database", "user"] {
            match draft.get(key) {
                None | Some(Value::Null) => {}
                Some(Value::String(s)) => {
                    let trimmed = s.trim();
                    if !trimmed.is_empty() {
                        if utf16_len(trimmed) > MAX_IDENT_LEN || trimmed.contains('\0') {
                            return None;
                        }
                        out.insert(key.to_string(), Value::String(trimmed.to_string()));
                    }
                }
                _ => return None,
            }
        }
    }

    let ssl = match draft.get("ssl").filter(|ssl| !ssl.is_null()) {
        Some(ssl_val) if engine != "neon" => {
            let ssl = ssl_val.as_object()?;
            let mode = ssl.get("mode").and_then(Value::as_str).filter(|m| {
                matches!(
                    *m,
                    "disable" | "prefer" | "require" | "verify-ca" | "verify-full"
                )
            })?;
            let mut clean_ssl = Map::new();
            clean_ssl.insert("mode".to_string(), Value::String(mode.to_string()));
            for k in ["caPath", "certPath", "keyPath"] {
                match ssl.get(k) {
                    None | Some(Value::Null) => {}
                    Some(Value::String(s)) => {
                        let trimmed = s.trim();
                        if !trimmed.is_empty() {
                            if !is_valid_file_path(trimmed) {
                                return None;
                            }
                            clean_ssl.insert(k.to_string(), Value::String(trimmed.to_string()));
                        }
                    }
                    _ => return None,
                }
            }
            // TLS is on or off for libSQL.
            if engine == "libsql" {
                json!({ "mode": if mode == "disable" { mode } else { "verify-full" } })
            } else {
                Value::Object(clean_ssl)
            }
        }
        _ => json!({ "mode": "verify-full" }),
    };
    // Neon is always its HTTPS API, whatever port a pasted Postgres URL named.
    let port = match draft.get("port") {
        Some(raw) if engine != "neon" && !raw.is_null() => valid_port(raw.as_u64()?)?,
        _ => default_port_for(engine, ssl["mode"].as_str()?),
    };
    out.insert("port".to_string(), json!(port));
    out.insert("ssl".to_string(), ssl);

    if !is_http_engine(engine)
        && let Some(ssh_val) = draft.get("ssh")
        && !ssh_val.is_null()
    {
        let ssh = ssh_val.as_object()?;
        let s_host = ssh
            .get("host")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| is_valid_host(s))?;
        let port = valid_port(ssh.get("port").and_then(Value::as_u64)?)?;
        let user = ssh
            .get("user")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty() && utf16_len(s) <= MAX_IDENT_LEN)?;
        let auth = ssh
            .get("auth")
            .and_then(Value::as_str)
            .filter(|a| matches!(*a, "password" | "key" | "agent"))?;
        let secret_mode = match ssh.get("secretMode") {
            None | Some(Value::Null) => "none",
            Some(Value::String(m)) if matches!(m.as_str(), "keychain" | "session" | "none") => {
                m.as_str()
            }
            _ => return None,
        };
        let key_path = match ssh.get("keyPath") {
            None | Some(Value::Null) => None,
            Some(Value::String(s)) => {
                let trimmed = s.trim();
                if trimmed.is_empty() {
                    None
                } else if is_valid_file_path(trimmed) {
                    Some(trimmed.to_string())
                } else {
                    return None;
                }
            }
            _ => return None,
        };
        if auth == "key" && key_path.is_none() {
            return None;
        }
        if auth == "password" && secret_mode == "none" {
            return None;
        }
        if auth == "agent" && secret_mode != "none" {
            return None;
        }
        let mut clean_ssh = Map::new();
        clean_ssh.insert("host".to_string(), Value::String(s_host.to_string()));
        clean_ssh.insert("port".to_string(), json!(port));
        clean_ssh.insert("user".to_string(), Value::String(user.to_string()));
        clean_ssh.insert("auth".to_string(), Value::String(auth.to_string()));
        clean_ssh.insert(
            "secretMode".to_string(),
            Value::String(secret_mode.to_string()),
        );
        if auth == "key"
            && let Some(kp) = key_path
        {
            clean_ssh.insert("keyPath".to_string(), Value::String(kp));
        }
        if let Some(jumps_val) = ssh.get("jumps")
            && !jumps_val.is_null()
        {
            let jumps = jumps_val.as_array()?;
            if jumps.len() > 3 || (!jumps.is_empty() && auth == "password") {
                return None;
            }
            let mut clean_jumps = Vec::with_capacity(jumps.len());
            for j in jumps {
                let obj = j.as_object()?;
                let jh = obj
                    .get("host")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| is_valid_host(s))?;
                let jp = match obj.get("port") {
                    None | Some(Value::Null) => 22,
                    Some(v) => valid_port(v.as_u64()?)?,
                };
                let ju = obj
                    .get("user")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty() && utf16_len(s) <= MAX_IDENT_LEN)?;
                clean_jumps.push(json!({ "host": jh, "port": jp, "user": ju }));
            }
            if !clean_jumps.is_empty() {
                clean_ssh.insert("jumps".to_string(), Value::Array(clean_jumps));
            }
        }
        out.insert("ssh".to_string(), Value::Object(clean_ssh));
    }

    Some(out)
}

fn same_ssh_target(prev: Option<&Value>, next: Option<&Value>) -> bool {
    const SSH_TARGET_KEYS: &[&str] = &["host", "port", "user", "auth", "keyPath", "jumps"];
    match (
        prev.and_then(Value::as_object),
        next.and_then(Value::as_object),
    ) {
        (None, None) => true,
        (Some(a), Some(b)) => SSH_TARGET_KEYS.iter().all(|k| a.get(*k) == b.get(*k)),
        _ => false,
    }
}

fn same_connection_target(prev: &Value, next: &Map<String, Value>) -> bool {
    const TARGET_KEYS: &[&str] = &[
        "engine", "host", "port", "database", "user", "path", "ssl", "d1",
    ];
    TARGET_KEYS.iter().all(|k| prev.get(*k) == next.get(*k))
        && same_ssh_target(prev.get("ssh"), next.get("ssh"))
}

#[derive(Default)]
struct StoredConnections {
    listed: Vec<Value>,
    /// Entries this build cannot read. They stay in the file without passwords, and never run.
    unlisted: Vec<Value>,
}

/// `Ok(None)` when there is no readable catalog, which Electron also treats as an empty one.
fn read_connections(user_data_dir: &Path) -> Result<Option<StoredConnections>, String> {
    let raw = match fs::read(user_data_dir.join(CONNECTIONS_FILE)) {
        Ok(raw) => raw,
        Err(err) if err.kind() == ErrorKind::NotFound => return Ok(None),
        Err(err) => return Err(err.to_string()),
    };
    let parsed = serde_json::from_slice::<Value>(&raw)
        .ok()
        .and_then(|v| v.get("connections").and_then(Value::as_array).cloned())
        .map(|arr| {
            let mut stored = StoredConnections::default();
            for item in arr {
                match read_connection(&item) {
                    Some(conn) => stored.listed.push(conn),
                    None => stored.unlisted.push(without_plain_secrets(item)),
                }
            }
            // An id names one connection: the listed one, which a delete also takes away.
            stored
                .unlisted
                .retain(|item| !stored.listed.iter().any(|conn| conn["id"] == item["id"]));
            stored
        });
    Ok(parsed)
}

/// A listed connection never keeps a password in the file, so no other entry may.
fn without_plain_secrets(item: Value) -> Value {
    const PLAIN_SECRETS: [&str; 3] = ["password", "sshPassword", "passphrase"];
    match item {
        Value::Object(fields) => fields
            .into_iter()
            .filter(|(name, _)| !PLAIN_SECRETS.contains(&name.as_str()))
            .map(|(name, value)| (name, without_plain_secrets(value)))
            .collect(),
        Value::Array(items) => items.into_iter().map(without_plain_secrets).collect(),
        other => other,
    }
}

fn read_connection(item: &Value) -> Option<Value> {
    let obj = item.as_object()?;
    let id = obj.get("id").and_then(Value::as_str)?.to_string();
    let mut draft = obj.clone();
    if obj
        .get("engine")
        .and_then(Value::as_str)
        .is_some_and(is_file_engine)
    {
        // Earlier builds stored a mode for files, which have no password.
        draft.remove("passwordMode");
    }
    let mut clean = sanitize_connection_draft(&draft)?;
    clean.insert("version".to_string(), json!(1));
    let own = format!("db.{id}.");
    let refs: Map<String, Value> = SECRET_KINDS
        .iter()
        .filter_map(|kind| {
            let key = secret_ref(item, kind).filter(|key| key.starts_with(&own))?;
            Some((kind.to_string(), json!(key)))
        })
        .collect();
    clean.insert(SECRET_IDS.to_string(), Value::Object(refs));
    clean.insert("id".to_string(), Value::String(id));
    if let Some(c) = obj.get("createdAt").and_then(Value::as_str) {
        clean.insert("createdAt".to_string(), Value::String(c.to_string()));
    }
    if let Some(u) = obj.get("updatedAt").and_then(Value::as_str) {
        clean.insert("updatedAt".to_string(), Value::String(u.to_string()));
    }
    Some(Value::Object(clean))
}

fn persist_connections(user_data_dir: &Path, stored: &StoredConnections) -> Result<(), String> {
    let target = user_data_dir.join(CONNECTIONS_FILE);
    let connections: Vec<&Value> = stored.listed.iter().chain(&stored.unlisted).collect();
    let payload = json!({ "version": 1, "connections": connections });
    let text = serde_json::to_string_pretty(&payload).map_err(|err| err.to_string())?;
    write_private_file_atomic(&target, format!("{text}\n").as_bytes())
}

fn resolve_connection_by_target(conns: &[Value], target: &str) -> Result<Value, String> {
    let trimmed = target.trim();
    if trimmed.is_empty() {
        return Err(
            "remote(connection, query) requires a non-empty connection name or id.".to_string(),
        );
    }
    if let Some(found) = conns.iter().find(|c| c["id"].as_str() == Some(trimmed)) {
        return Ok(found.clone());
    }
    let lower = trimmed.to_lowercase();
    let same_case = |name: &str| name == trimmed;
    let any_case = |name: &str| name.to_lowercase() == lower;
    for named in [&same_case as &dyn Fn(&str) -> bool, &any_case] {
        let found: Vec<&Value> = conns
            .iter()
            .filter(|c| c["name"].as_str().is_some_and(|name| named(name.trim())))
            .collect();
        match found.as_slice() {
            [] => {}
            [only] => return Ok((*only).clone()),
            several => {
                let matches: Vec<String> = several
                    .iter()
                    .map(|c| {
                        format!(
                            "{} ({})",
                            c["name"].as_str().unwrap_or(""),
                            c["id"].as_str().unwrap_or("")
                        )
                    })
                    .collect();
                return Err(format!(
                    "Connection name \"{trimmed}\" is ambiguous ({}). Pass the exact connection ID.",
                    matches.join(", ")
                ));
            }
        }
    }
    Err(format!(
        "Unknown connection \"{trimmed}\". Save or open the connection first."
    ))
}

fn validate_remote_subquery(sql: &str, engine: &str) -> Option<String> {
    let trimmed = sql.trim();
    if trimmed.is_empty() {
        return Some("remote(connection, query) requires a non-empty SQL subquery.".to_string());
    }
    if trimmed.contains("/*!") || trimmed.contains("/*M!") {
        return Some(
            "remote(connection, query) is read-only; executable block comments are not allowed."
                .to_string(),
        );
    }
    if crate::sql_duckdb_common::split_sql_statements(trimmed).len() != 1 {
        return Some(
            "remote(connection, query) only supports a single read-only query.".to_string(),
        );
    }
    if is_write_sql_statement_on(engine, trimmed) {
        return Some("remote(connection, query) only allows read-only queries.".to_string());
    }
    static LOCKING_RE: std::sync::LazyLock<Regex> = std::sync::LazyLock::new(|| {
        Regex::new(r"(?i)\bfor\s+(?:no\s+key\s+|key\s+)?(?:update|share)\b|\block\s+in\s+share\s+mode\b|\b(?:updlock|xlock|tablockx|holdlock)\b")
            .expect("locking read regex")
    });
    let reads = |code: &String| {
        let lead = code
            .trim_start_matches(|c: char| c == '(' || c.is_whitespace())
            .split(|c: char| !c.is_ascii_alphanumeric() && c != '_')
            .next()
            .unwrap_or("")
            .to_ascii_lowercase();
        matches!(lead.as_str(), "select" | "with" | "values" | "table")
    };
    let Some(readings) = sql_code_readings(engine, trimmed).filter(|all| all.iter().all(reads))
    else {
        return Some(
            "remote(connection, query) only allows read-only SELECT or WITH queries.".to_string(),
        );
    };
    if readings.iter().any(|code| LOCKING_RE.is_match(code)) {
        return Some("remote(connection, query) does not allow locking reads.".to_string());
    }
    None
}

fn local_column_type(raw: &str) -> String {
    let name = raw.trim().to_ascii_uppercase();
    match name.as_str() {
        "BOOLEAN" | "BIGINT" | "HUGEINT" | "UTINYINT" | "USMALLINT" | "UINTEGER" | "UBIGINT"
        | "FLOAT" | "DOUBLE" | "DATE" | "TIME" | "TIMESTAMP" | "UUID" | "BLOB" => name,
        "TINYINT" | "SMALLINT" | "INTEGER" | "INT" | "INT8" | "INT16" | "INT32" | "INT64" => {
            "BIGINT".to_string()
        }
        "BOOL" => "BOOLEAN".to_string(),
        "UINT8" => "UTINYINT".to_string(),
        "UINT16" => "USMALLINT".to_string(),
        "UINT32" => "UINTEGER".to_string(),
        "UINT64" => "UBIGINT".to_string(),
        "REAL" | "FLOAT32" => "FLOAT".to_string(),
        "FLOAT64" => "DOUBLE".to_string(),
        "DATE32<DAY>" => "DATE".to_string(),
        "DATETIME"
        | "DATETIME2"
        | "TIMESTAMP<SECOND>"
        | "TIMESTAMP<MILLISECOND>"
        | "TIMESTAMP<MICROSECOND>"
        | "TIMESTAMP<NANOSECOND>" => "TIMESTAMP".to_string(),
        "TIMESTAMP<MICROSECOND, UTC>" | "TIMESTAMP WITH TIME ZONE" | "TIMESTAMPTZ" => {
            "TIMESTAMPTZ".to_string()
        }
        "DECIMAL[38E0]" | "DECIMAL[38E+0]" => "HUGEINT".to_string(),
        other => {
            static TS_TZ_RE: std::sync::LazyLock<Regex> =
                std::sync::LazyLock::new(|| Regex::new(r"^TIMESTAMP<[^,>]+,\s*[^>]+>$").unwrap());
            static DEC_RE: std::sync::LazyLock<Regex> = std::sync::LazyLock::new(|| {
                Regex::new(
                    r"^(?:DECIMAL\((\d{1,2}),\s*(\d{1,2})\)|DECIMAL\[(\d{1,2})E\+?(\d{1,2})\])$",
                )
                .unwrap()
            });
            if TS_TZ_RE.is_match(other) {
                return "TIMESTAMPTZ".to_string();
            }
            if let Some(caps) = DEC_RE.captures(other) {
                let p = caps
                    .get(1)
                    .or_else(|| caps.get(3))
                    .and_then(|m| m.as_str().parse::<u32>().ok())
                    .unwrap_or(0);
                let s = caps
                    .get(2)
                    .or_else(|| caps.get(4))
                    .and_then(|m| m.as_str().parse::<u32>().ok())
                    .unwrap_or(0);
                if (1..=38).contains(&p) && s <= p {
                    return format!("DECIMAL({p},{s})");
                }
            }
            "VARCHAR".to_string()
        }
    }
}

fn local_copy_columns(raw_cols: &[Value]) -> Vec<(String, String)> {
    let mut taken: HashSet<String> = HashSet::new();
    raw_cols
        .iter()
        .enumerate()
        .map(|(idx, col)| {
            let base = col["name"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
                .unwrap_or_else(|| format!("column{}", idx + 1));
            let mut name = base.clone();
            let mut suffix = 2usize;
            while taken.contains(&name.to_ascii_lowercase()) {
                name = format!("{base}_{suffix}");
                suffix += 1;
            }
            taken.insert(name.to_ascii_lowercase());
            let ty = local_column_type(col["type"].as_str().unwrap_or("VARCHAR"));
            (name, ty)
        })
        .collect()
}

fn local_copy_lines(
    rows: &[Value],
    source_names: &[String],
    columns: &[(String, String)],
) -> Result<String, String> {
    static BASE64_RE: std::sync::LazyLock<Regex> = std::sync::LazyLock::new(|| {
        Regex::new(r"^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$").unwrap()
    });
    let mut out = String::new();
    for row in rows {
        let mut obj = Map::with_capacity(source_names.len());
        for (idx, src_name) in source_names.iter().enumerate() {
            let cell = row.get(src_name);
            let text_val = match cell {
                None | Some(Value::Null) => None,
                Some(Value::String(s)) => Some(s.clone()),
                Some(Value::Bool(b)) => Some(b.to_string()),
                Some(Value::Number(n)) => Some(n.to_string()),
                Some(other) => Some(other.to_string()),
            };
            if let Some(ref text) = text_val
                && columns.get(idx).is_some_and(|(_, ty)| ty == "BLOB")
                && !BASE64_RE.is_match(text)
            {
                return Err(format!(
                    "Column {} has a value that is not a valid BLOB, so nothing was copied.",
                    columns[idx].0
                ));
            }
            obj.insert(
                format!("c{idx}"),
                text_val.map_or(Value::Null, Value::String),
            );
        }
        out.push_str(&Value::Object(obj).to_string());
        out.push('\n');
    }
    Ok(out)
}

fn read_ssh_alias(alias: &str) -> Option<Value> {
    let home = user_home_dir();
    let raw = fs::read_to_string(home.join(".ssh").join("config")).ok()?;
    read_ssh_alias_from_str(alias, &raw, &home)
}

fn read_ssh_alias_from_str(alias: &str, raw: &str, home: &Path) -> Option<Value> {
    if alias.is_empty()
        || alias.len() > 128
        || alias.contains('*')
        || alias.contains('?')
        || alias.chars().any(char::is_whitespace)
    {
        return None;
    }
    let mut in_block = false;
    let mut out = Map::new();
    out.insert("alias".to_string(), Value::String(alias.to_string()));
    let mut matched = false;

    for line in raw.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        let mut parts = trimmed.split_whitespace();
        let Some(key) = parts.next() else {
            continue;
        };
        let rest: Vec<&str> = parts.collect();
        if key.eq_ignore_ascii_case("match") {
            in_block = false;
            continue;
        }
        if key.eq_ignore_ascii_case("host") {
            in_block = rest
                .iter()
                .any(|tok| !tok.contains('*') && !tok.contains('?') && *tok == alias);
            if in_block {
                matched = true;
            }
            continue;
        }
        if !in_block || rest.is_empty() {
            continue;
        }
        let val = rest.join(" ");
        if val.contains('%') {
            continue;
        }
        match key.to_ascii_lowercase().as_str() {
            "hostname" => {
                out.entry("hostName".to_string())
                    .or_insert_with(|| Value::String(val));
            }
            "user" => {
                out.entry("user".to_string())
                    .or_insert_with(|| Value::String(val));
            }
            "port" => {
                if let Ok(p) = val.parse::<u16>()
                    && p > 0
                {
                    out.entry("port".to_string()).or_insert_with(|| json!(p));
                }
            }
            "identityfile" => {
                let file = val
                    .strip_prefix("~/")
                    .map(|rest| home.join(rest).to_string_lossy().into_owned());
                out.entry("identityFile".to_string())
                    .or_insert_with(|| Value::String(file.unwrap_or(val)));
            }
            _ => {}
        }
    }
    matched.then_some(Value::Object(out))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::TcpListener;
    use std::time::UNIX_EPOCH;

    use crate::fs_ops::NativeDialogBackend;
    use crate::sql_http::tests::{read_request, shutdown_mock, spawn_mock_http};

    #[test]
    fn manages_sql_catalog_redacts_passwords_and_mounts_project_folders() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock")
            .as_nanos();
        let user_data = env::temp_dir().join(format!("lingua-sql-data-{nanos}"));
        let proj = env::temp_dir().join(format!("lingua-sql-proj-{nanos}"));
        fs::create_dir_all(&proj).expect("proj");

        let sandbox = Arc::new(FsSandbox::new(&user_data));
        let (root_id, _) = sandbox.mint_root(&proj);
        let dialogs: Arc<dyn DialogBackend> = Arc::new(NativeDialogBackend::new(None));
        let svc = SqlService::new(
            user_data.clone(),
            sandbox,
            dialogs,
            free_license(&user_data),
            Arc::new(SecretVault::session_only()),
        );

        // sql-local reports available: true with DuckDB version so renderer uses native DuckDB.
        let local_status = svc.handle_invoke("sql-local:status", &[]).unwrap().unwrap();
        assert_eq!(local_status["available"], true);
        assert!(
            local_status["version"]
                .as_str()
                .is_some_and(|v| !v.is_empty())
        );

        // Mount and unmount approved project folder.
        let mounted = svc
            .handle_invoke("sql-local:mount-project", &[json!(root_id)])
            .unwrap()
            .unwrap();
        assert_eq!(mounted["ok"], true);
        assert_eq!(mounted["folder"]["readOnly"], true);
        svc.stop_for_root(&root_id);
        assert_eq!(
            svc.handle_invoke("sql-local:mounted-folder", &[])
                .unwrap()
                .unwrap(),
            Value::Null
        );

        // Save strips unknown secret fields from draft and rejects invalid engine names.
        let bad_engine = svc
            .handle_invoke(
                "sql-db:save",
                &[json!({ "engine": "mssql", "name": "Bad" })],
            )
            .unwrap()
            .unwrap();
        assert_eq!(bad_engine["ok"], false);

        let saved = svc
            .handle_invoke(
                "sql-db:save",
                &[
                    json!({
                        "engine": "sqlserver",
                        "name": "Local SQL Server",
                        "host": "127.0.0.1",
                        "port": 1433,
                        "password": "leaked-draft-password",
                        "token": "leaked-token"
                    }),
                    Value::Null,
                    json!("top-secret-pw"),
                ],
            )
            .unwrap()
            .unwrap();
        assert_eq!(saved["ok"], true);
        let conn_id = saved["connection"]["id"].as_str().unwrap().to_string();
        assert_eq!(saved["connection"]["hasPassword"], true);
        assert!(!saved.to_string().contains("top-secret-pw"));
        assert!(!saved.to_string().contains("leaked-draft-password"));
        assert!(!saved.to_string().contains("leaked-token"));

        let persisted = fs::read_to_string(user_data.join(CONNECTIONS_FILE)).expect("catalog file");
        assert!(!persisted.contains("leaked-draft-password"));
        assert!(!persisted.contains("top-secret-pw"));

        // Changing connection target clears previous session secret.
        let updated = svc
            .handle_invoke(
                "sql-db:save",
                &[
                    json!({
                        "engine": "sqlserver",
                        "name": "Local SQL Server",
                        "host": "other.example.com",
                        "port": 1433
                    }),
                    json!(conn_id),
                ],
            )
            .unwrap()
            .unwrap();
        assert_eq!(updated["connection"]["hasPassword"], false);

        // Contract shapes for stubbed and metadata handlers.
        assert_eq!(
            svc.handle_invoke("sql-db:close-run", &[json!("r1")])
                .unwrap()
                .unwrap(),
            json!({ "ok": true })
        );
        assert_eq!(
            svc.handle_invoke("sql-db:estimate", &[json!(conn_id), json!("DELETE FROM t")])
                .unwrap()
                .unwrap(),
            Value::Null
        );
        let introspect = svc
            .handle_invoke("sql-db:introspect", &[])
            .unwrap()
            .unwrap();
        assert!(introspect["errorMessage"].is_string());
        let apply = svc
            .handle_invoke("sql-db:apply-edits", &[])
            .unwrap()
            .unwrap();
        assert_eq!(apply["reason"], "failed");
        let stage = svc
            .handle_invoke("sql-db:stage-remote", &[])
            .unwrap()
            .unwrap();
        assert_eq!(stage["status"], "sql-error");
        let imp_file = svc
            .handle_invoke("sql-db:import-file", &[])
            .unwrap()
            .unwrap();
        assert_eq!(imp_file["found"], json!([]));

        // Unknown root fails closed; an approved empty project returns an empty list cleanly.
        let imp_env_unknown = svc
            .handle_invoke("sql-db:import-env", &[json!("unknown-root")])
            .unwrap()
            .unwrap();
        assert_eq!(imp_env_unknown["error"], "unreadable");
        let imp_env_empty = svc
            .handle_invoke("sql-db:import-env", &[json!(root_id)])
            .unwrap()
            .unwrap();
        assert_eq!(imp_env_empty["found"], json!([]));
        assert!(imp_env_empty.get("error").is_none());

        let catalog = svc.handle_invoke("sql-db:catalog", &[]).unwrap().unwrap();
        assert_eq!(catalog["used"], 1);
        assert_eq!(catalog["vault"], "session");

        let deleted = svc
            .handle_invoke("sql-db:delete", &[json!(conn_id)])
            .unwrap()
            .unwrap();
        assert_eq!(deleted["ok"], true);

        let _ = fs::remove_dir_all(&user_data);
        let _ = fs::remove_dir_all(&proj);
    }

    #[test]
    fn enforces_private_host_policy_port_bounds_and_ssh_config_rules() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock")
            .as_nanos();
        let user_data = env::temp_dir().join(format!("lingua-sql-sec-{nanos}"));
        let sandbox = Arc::new(FsSandbox::new(&user_data));
        let dialogs: Arc<dyn DialogBackend> = Arc::new(NativeDialogBackend::new(None));
        let svc = SqlService::new(
            user_data.clone(),
            sandbox,
            dialogs,
            free_license(&user_data),
            Arc::new(SecretVault::session_only()),
        );

        // allowPrivateHost: false blocks localhost and loopback IP.
        let blocked_name = svc
            .handle_invoke(
                "sql-db:test",
                &[json!({
                    "draft": {
                        "engine": "postgres",
                        "name": "Local",
                        "host": "localhost",
                        "port": 5432,
                        "allowPrivateHost": false
                    }
                })],
            )
            .unwrap()
            .unwrap();
        assert_eq!(blocked_name["ok"], false);
        assert!(blocked_name["totalMs"].is_u64());
        assert_eq!(blocked_name["steps"][0]["fix"], "blocked-host");

        let blocked_ip = svc
            .handle_invoke(
                "sql-db:test",
                &[json!({
                    "draft": {
                        "engine": "postgres",
                        "name": "Loopback",
                        "host": "127.0.0.1",
                        "port": 5432,
                        "allowPrivateHost": false
                    }
                })],
            )
            .unwrap()
            .unwrap();
        assert_eq!(blocked_ip["ok"], false);
        assert!(blocked_ip["totalMs"].is_u64());
        assert_eq!(blocked_ip["steps"][1]["fix"], "blocked-host");

        // Out-of-range port is rejected instead of truncated via `as u16`.
        let bad_port = svc
            .handle_invoke(
                "sql-db:test",
                &[json!({
                    "draft": {
                        "engine": "postgres",
                        "name": "BadPort",
                        "host": "127.0.0.1",
                        "port": 70000
                    }
                })],
            )
            .unwrap()
            .unwrap();
        assert_eq!(bad_port["ok"], false);
        assert!(bad_port["totalMs"].is_u64());

        // SSH config parser ignores wildcards, stops at Match, and uses first-value-wins.
        let cfg = "\
Host *
  User default-user
  HostName wildcard.internal
Host tilde
  IdentityFile ~/.ssh/work
Host prod
  HostName prod.example.com
  User deploy
  Port 2222
  IdentityFile %d/.ssh/id_ed25519
Match host other
  User overridden
";
        let home = Path::new("/home/me");
        assert!(read_ssh_alias_from_str("*", cfg, home).is_none());
        let tilde = read_ssh_alias_from_str("tilde", cfg, home).expect("tilde");
        assert_eq!(
            tilde["identityFile"],
            json!(home.join(".ssh/work").to_string_lossy())
        );
        let prod = read_ssh_alias_from_str("prod", cfg, home).expect("prod");
        assert_eq!(prod["hostName"], "prod.example.com");
        assert_eq!(prod["user"], "deploy");
        assert_eq!(prod["port"], 2222);
        assert!(prod.get("identityFile").is_none());

        let _ = fs::remove_dir_all(&user_data);
    }

    fn free_license(user_data: &Path) -> Arc<LicenseService> {
        Arc::new(LicenseService::new(user_data.to_path_buf(), "test".into()))
    }

    fn free_service(user_data: &Path) -> SqlService {
        fs::create_dir_all(user_data).unwrap();
        let sandbox = Arc::new(FsSandbox::new(user_data));
        let dialogs: Arc<dyn DialogBackend> = Arc::new(NativeDialogBackend::new(None));
        SqlService::new(
            user_data.to_path_buf(),
            sandbox,
            dialogs,
            free_license(user_data),
            Arc::new(SecretVault::session_only()),
        )
    }

    fn postgres(name: &str) -> Value {
        json!({ "engine": "postgres", "name": name, "host": "db.example.com", "port": 5432 })
    }

    #[test]
    fn a_connection_test_falls_back_to_the_next_address() {
        let open = TcpListener::bind("127.0.0.1:0").unwrap();
        let refused = TcpListener::bind("127.0.0.1:0")
            .unwrap()
            .local_addr()
            .unwrap();
        let addrs = [refused, open.local_addr().unwrap()];
        assert!(connect_any(&addrs, TCP_TEST_TIMEOUT).is_ok());
        assert!(connect_any(&addrs[..1], TCP_TEST_TIMEOUT).is_err());
    }

    #[test]
    fn a_catalog_that_cannot_be_written_keeps_the_saved_list() {
        let user_data = env::temp_dir().join(format!("lingua-sql-disk-{}", generate_uuid_v4()));
        let svc = free_service(&user_data);
        let kept = svc
            .handle_invoke("sql-db:save", &[postgres("Kept")])
            .unwrap()
            .unwrap();
        // A folder in the way makes the atomic rename fail on every platform.
        let file = user_data.join(CONNECTIONS_FILE);
        fs::remove_file(&file).unwrap();
        fs::create_dir_all(file.join("blocker")).unwrap();

        let added = svc.handle_invoke("sql-db:save", &[postgres("Lost")]);
        assert!(added.unwrap().is_err());
        let id = kept["connection"]["id"].clone();
        let deleted = svc.handle_invoke("sql-db:delete", &[id]);
        assert!(deleted.unwrap().is_err());
        let catalog = svc.handle_invoke("sql-db:catalog", &[]).unwrap().unwrap();
        assert_eq!(catalog["used"], 1);
        assert_eq!(catalog["connections"][0]["name"], "Kept");
        let _ = fs::remove_dir_all(&user_data);
    }

    #[test]
    fn a_free_license_saves_three_connections() {
        let user_data = env::temp_dir().join(format!("lingua-sql-free-{}", generate_uuid_v4()));
        let svc = free_service(&user_data);
        let save = |name: &str| {
            svc.handle_invoke("sql-db:save", &[postgres(name)])
                .unwrap()
                .unwrap()
        };
        for name in ["one", "two", "three"] {
            assert_eq!(save(name)["ok"], true);
        }
        assert_eq!(save("four"), json!({ "ok": false, "reason": "quota" }));
        let catalog = svc.handle_invoke("sql-db:catalog", &[]).unwrap().unwrap();
        assert_eq!(catalog["limit"], 3);
        let _ = fs::remove_dir_all(&user_data);
    }

    #[test]
    fn choosing_no_password_forgets_the_session_password() {
        let user_data = env::temp_dir().join(format!("lingua-sql-none-{}", generate_uuid_v4()));
        let svc = free_service(&user_data);
        let saved = svc
            .handle_invoke("sql-db:save", &[postgres("Db"), Value::Null, json!("pw")])
            .unwrap()
            .unwrap();
        assert_eq!(saved["connection"]["hasPassword"], true);
        let mut draft = postgres("Db");
        draft["passwordMode"] = json!("none");
        let id = saved["connection"]["id"].clone();
        let edited = svc
            .handle_invoke("sql-db:save", &[draft, id])
            .unwrap()
            .unwrap();
        assert_eq!(edited["connection"]["hasPassword"], false);
        let _ = fs::remove_dir_all(&user_data);
    }

    #[test]
    fn a_test_through_ssh_resolves_the_bastion_and_d1_needs_a_token() {
        let user_data = env::temp_dir().join(format!("lingua-sql-hop-{}", generate_uuid_v4()));
        let svc = free_service(&user_data);
        let mut tunnelled = postgres("Tunnel");
        tunnelled["host"] = json!("db.invalid");
        tunnelled["ssh"] =
            json!({ "host": "bastion.invalid", "port": 22, "user": "me", "auth": "agent" });
        let ssh_res = svc
            .handle_invoke("sql-db:test", &[json!({ "draft": tunnelled })])
            .unwrap()
            .unwrap();
        assert_eq!(ssh_res["ok"], false);
        assert_eq!(ssh_res["steps"][0]["id"], "resolve", "{ssh_res}");
        assert_eq!(ssh_res["steps"][0]["fix"], "dns", "{ssh_res}");

        let d1 = json!({
            "engine": "d1",
            "name": "D1",
            "passwordMode": "session",
            "d1": {
                "accountId": "0123456789abcdef0123456789abcdef",
                "databaseId": "11111111-2222-3333-4444-555555555555"
            }
        });
        let d1_res = svc
            .handle_invoke("sql-db:test", &[json!({ "draft": d1 })])
            .unwrap()
            .unwrap();
        assert_eq!(d1_res["ok"], false);
        assert_eq!(d1_res["steps"][0]["fix"], "password-needed", "{d1_res}");
        let _ = fs::remove_dir_all(&user_data);
    }

    fn clickhouse_on(svc: &SqlService, addr: SocketAddr, mode: &str) -> Value {
        let draft = json!({ "engine": "clickhouse", "name": "CH", "host": "127.0.0.1", "port": addr.port(),
            "ssl": { "mode": "disable" }, "readOnly": false, "passwordMode": mode });
        svc.save(&[draft]).unwrap()["connection"]["id"].clone()
    }

    #[test]
    fn a_stop_during_an_http_sign_in_answers_at_once_and_never_sends_the_statement() {
        let (seen_tx, seen) = mpsc::channel();
        let (release, gate) = mpsc::channel::<()>();
        let (addr, server) = spawn_mock_http(move |_, _, body| {
            seen_tx.send(body.to_string()).unwrap();
            if body.starts_with("SELECT 1") {
                let _ = gate.recv_timeout(Duration::from_secs(5));
            }
            (200, Vec::new(), String::new())
        });
        let user_data = env::temp_dir().join(format!("lingua-sql-stop-{}", generate_uuid_v4()));
        let svc = free_service(&user_data);
        let id = clickhouse_on(&svc, addr, "none");
        let insert = json!("INSERT INTO t VALUES (1)");
        thread::scope(|scope| {
            let options = json!({ "timeoutMs": 10_000 });
            let run = scope.spawn(|| svc.execute(&[json!("r"), id, insert, options]));
            assert!(seen.recv().unwrap().starts_with("SELECT 1"));
            let stopped = Instant::now();
            assert_eq!(svc.cancel(&[json!("r")])["cancelled"], true);
            assert_eq!(run.join().unwrap()["status"], "cancelled");
            // The server holds the sign-in for 5 s.
            assert!(stopped.elapsed() < Duration::from_secs(4));
        });
        release.send(()).unwrap();
        while let Ok(body) = seen.recv_timeout(Duration::from_millis(500)) {
            assert!(!body.starts_with("INSERT"), "{body}");
        }
        shutdown_mock(addr);
        server.join().unwrap();
        let _ = fs::remove_dir_all(&user_data);
    }

    #[test]
    fn a_password_clickhouse_refuses_is_asked_for_again() {
        let (addr, server) =
            spawn_mock_http(|_, _, _| (401, Vec::new(), "wrong password".to_string()));
        let user_data = env::temp_dir().join(format!("lingua-sql-auth-{}", generate_uuid_v4()));
        let svc = free_service(&user_data);
        let id = clickhouse_on(&svc, addr, "session");
        let options = json!({ "timeoutMs": 5000 });
        let run = || svc.execute(&[json!("r"), id.clone(), json!("SELECT 2"), options.clone()]);
        let explore = || svc.introspect(&[id.clone(), json!({ "level": "schemas" })]);
        for request in [&run as &dyn Fn() -> Value, &explore] {
            svc.session_password(&[id.clone(), json!("wrong")]);
            let refused = request();
            assert_eq!(refused["fix"], "password-needed", "{refused}");
            assert!(svc.session_secrets.lock().unwrap().is_empty());
        }
        shutdown_mock(addr);
        server.join().unwrap();
        let _ = fs::remove_dir_all(&user_data);
    }

    #[test]
    fn a_password_kept_after_sign_in_leaves_unlisted_connections_in_the_file() {
        let (addr, server) =
            spawn_mock_http(|_, _, _| (200, Vec::new(), "{\"v\":\"24.10\"}\n".to_string()));
        let user_data = env::temp_dir().join(format!("lingua-sql-keep-{}", generate_uuid_v4()));
        fs::create_dir_all(&user_data).unwrap();
        let newer = json!({ "id": "c_new", "engine": "oracle", "name": "Newer" });
        let file = user_data.join(CONNECTIONS_FILE);
        let stored = json!({ "version": 1, "connections": [newer] });
        fs::write(&file, stored.to_string()).unwrap();
        let mock = Arc::new(MockKeyringBackend::default());
        let svc = keychain_service(&user_data, &mock);
        let id = clickhouse_on(&svc, addr, "keychain");
        svc.session_password(&[id.clone(), json!("typed")]);

        let tested = svc.handle_invoke("sql-db:test", &[json!({ "connectionId": id })]);
        assert_eq!(tested.unwrap().unwrap()["ok"], true);
        assert!(svc.session_secrets.lock().unwrap().is_empty());
        let on_disk: Value = serde_json::from_slice(&fs::read(&file).unwrap()).unwrap();
        assert!(on_disk["connections"][0][SECRET_IDS]["database"].is_string());
        assert_eq!(on_disk["connections"][1], newer);
        shutdown_mock(addr);
        server.join().unwrap();
        let _ = fs::remove_dir_all(&user_data);
    }

    #[test]
    fn tls_settings_that_cannot_be_checked_are_refused_before_anything_is_sent() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        listener.set_nonblocking(true).unwrap();
        let user_data = env::temp_dir().join(format!("lingua-sql-ssl-{}", generate_uuid_v4()));
        fs::create_dir_all(&user_data).unwrap();
        let cert = env::temp_dir()
            .join("client.pem")
            .to_string_lossy()
            .into_owned();
        let needs_ca = "verify-ca needs a CA file. Choose one, or use verify-full.";
        let needs_pair = "Choose both the client certificate and its key, or neither.";
        let saved = [
            (json!({ "mode": "verify-ca" }), "tls-ca-needed", needs_ca),
            (
                json!({ "mode": "require", "certPath": cert }),
                "tls-client-pair",
                needs_pair,
            ),
            (
                json!({ "mode": "verify-full", "keyPath": cert }),
                "tls-client-pair",
                needs_pair,
            ),
        ];
        // Saved by a version that still accepted these settings.
        let stored: Vec<Value> = saved
            .iter()
            .enumerate()
            .map(|(i, (ssl, ..))| {
                json!({ "version": 1, "id": format!("c_{i}"), "engine": "clickhouse", "name": "CH",
                    "host": "127.0.0.1", "port": port, "ssl": ssl, "readOnly": false,
                    "passwordMode": "session", "createdAt": "2026-10-21T00:00:00.000Z",
                    "updatedAt": "2026-10-21T00:00:00.000Z" })
            })
            .collect();
        let file = user_data.join(CONNECTIONS_FILE);
        let text = json!({ "version": 1, "connections": stored }).to_string();
        fs::write(&file, &text).unwrap();
        let svc = free_service(&user_data);

        for (i, (ssl, fix, message)) in saved.iter().enumerate() {
            let id = json!(format!("c_{i}"));
            svc.session_password(&[id.clone(), json!("fake-password")]);
            let tested = svc
                .handle_invoke("sql-db:test", &[json!({ "connectionId": id })])
                .unwrap()
                .unwrap();
            let step = json!({ "id": "tls", "status": "failed", "detail": message, "fix": fix });
            assert_eq!(tested["steps"], json!([step]));
            let options = json!({ "timeoutMs": 5000 });
            let run = svc.execute(&[json!("r"), id.clone(), json!("SELECT 1"), options]);
            assert_eq!(run["status"], "connection-failed", "{run}");
            assert_eq!(
                (&run["errorMessage"], &run["fix"]),
                (&json!(message), &json!(fix))
            );
            let explored = svc.introspect(&[id, json!({ "level": "schemas" })]);
            assert_eq!(explored, json!({ "errorMessage": message, "fix": fix }));
            let listed = svc.handle_invoke("sql-db:catalog", &[]).unwrap().unwrap();
            assert_eq!(&listed["connections"][i]["ssl"], ssl);
        }
        assert_eq!(
            listener.accept().unwrap_err().kind(),
            std::io::ErrorKind::WouldBlock
        );
        assert_eq!(fs::read_to_string(&file).unwrap(), text);
        // An old connection still takes an edit that leaves its settings alone.
        let mut renamed = stored[0].clone();
        renamed["name"] = json!("Renamed");
        let edited = svc.save(&[renamed, json!("c_0")]).unwrap();
        assert_eq!(edited["connection"]["name"], "Renamed", "{edited}");
        assert_eq!(edited["connection"]["ssl"], json!({ "mode": "verify-ca" }));
        let _ = fs::remove_dir_all(&user_data);
    }

    #[test]
    fn tls_settings_that_cannot_be_checked_never_reach_the_keychain() {
        let (user_data, mock) = keychain_profile("ssl-kr");
        let svc = keychain_service(&user_data, &mock);
        let ssl = json!({ "mode": "verify-ca" });
        let draft = json!({ "engine": "clickhouse", "name": "CH", "host": "127.0.0.1", "port": 1,
            "ssl": ssl, "readOnly": false, "passwordMode": "keychain" });
        let saved = svc.save(&[draft, Value::Null, json!("fake-password")]);
        let id = saved.unwrap()["connection"]["id"].clone();
        assert_eq!(mock.values(), ["fake-password"]);
        mock.calls.lock().unwrap().clear();

        let options = json!({ "timeoutMs": 5000 });
        let tested = svc.handle_invoke("sql-db:test", &[json!({ "connectionId": id })]);
        assert_eq!(tested.unwrap().unwrap()["steps"][0]["fix"], "tls-ca-needed");
        let run = svc.execute(&[json!("r"), id.clone(), json!("SELECT 1"), options]);
        assert_eq!(run["fix"], "tls-ca-needed", "{run}");
        let explored = svc.introspect(&[id.clone(), json!({ "level": "schemas" })]);
        assert_eq!(explored["fix"], "tls-ca-needed", "{explored}");
        let _ = svc.handle_invoke("sql-db:estimate", &[id, json!("SELECT 1")]);
        assert_eq!(*mock.calls.lock().unwrap(), Vec::<String>::new());
        let _ = fs::remove_dir_all(&user_data);
    }

    #[test]
    fn a_table_clickhouse_denies_is_a_sql_error_and_the_password_stays() {
        let denied = "Code: 497. DB::Exception: me: Not enough privileges. (ACCESS_DENIED)";
        let (addr, server) = spawn_mock_http(move |_, _, body| {
            let signing_in = body.starts_with("SELECT 1");
            let (status, body) = if signing_in { (200, "") } else { (403, denied) };
            (status, Vec::new(), body.to_string())
        });
        let user_data = env::temp_dir().join(format!("lingua-sql-deny-{}", generate_uuid_v4()));
        let svc = free_service(&user_data);
        let id = clickhouse_on(&svc, addr, "session");
        svc.session_password(&[id.clone(), json!("right")]);
        let options = json!({ "timeoutMs": 5000 });
        let run = svc.execute(&[json!("r"), id.clone(), json!("SELECT * FROM t"), options]);
        assert_eq!(run["status"], "sql-error", "{run}");
        assert_eq!(run["errorMessage"], denied);
        let explored = svc.introspect(&[id, json!({ "level": "schemas" })]);
        assert_eq!(explored, json!({ "errorMessage": denied }));
        assert_eq!(svc.session_secrets.lock().unwrap().len(), 1);
        shutdown_mock(addr);
        server.join().unwrap();
        let _ = fs::remove_dir_all(&user_data);
    }

    /// Holds every request that contains `held` until the client leaves, and reports each step.
    fn spawn_holding_server(held: &'static str) -> (SocketAddr, mpsc::Receiver<String>) {
        use std::io::{BufReader, Read, Write};
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let (seen_tx, seen) = mpsc::channel();
        thread::spawn(move || {
            while let Ok((stream, _)) = listener.accept() {
                let seen_tx = seen_tx.clone();
                thread::spawn(move || {
                    let mut reader = BufReader::new(stream);
                    let Some((_, _, body)) = read_request(&mut reader) else {
                        return;
                    };
                    let holds = body.contains(held);
                    let _ = seen_tx.send(if holds { "held".to_string() } else { body });
                    if holds {
                        let _ = reader.read(&mut [0u8; 1]);
                        let _ = seen_tx.send("client left".to_string());
                    } else {
                        let answer =
                            b"HTTP/1.1 200 OK\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
                        let _ = reader.get_mut().write_all(answer);
                    }
                });
            }
        });
        (addr, seen)
    }

    #[test]
    fn stop_and_the_timeout_close_the_connection_of_a_statement_already_sent() {
        let user_data = env::temp_dir().join(format!("lingua-sql-left-{}", generate_uuid_v4()));
        let svc = free_service(&user_data);
        let wait = Duration::from_secs(5);
        for (engine, timeout_ms, status) in [
            ("libsql", 30_000, "cancelled"),
            ("clickhouse", 30_000, "cancelled"),
            ("libsql", 1_000, "timeout"),
        ] {
            let (addr, seen) = spawn_holding_server("INSERT");
            let draft = json!({ "engine": engine, "name": "Db", "host": "127.0.0.1", "port": addr.port(),
                "ssl": { "mode": "disable" }, "readOnly": false, "passwordMode": "none" });
            let id = svc.save(&[draft]).unwrap()["connection"]["id"].clone();
            let result = thread::scope(|scope| {
                let options = json!({ "timeoutMs": timeout_ms });
                let sql = json!("INSERT INTO t VALUES (1)");
                let run = scope.spawn(|| svc.execute(&[json!("r"), id, sql, options]));
                while seen.recv_timeout(wait).unwrap() != "held" {}
                if status == "cancelled" {
                    assert_eq!(svc.cancel(&[json!("r")])["cancelled"], true);
                }
                run.join().unwrap()
            });
            assert_eq!(result["status"], status, "{result}");
            let mut after = vec![seen.recv_timeout(wait).unwrap()];
            if engine == "clickhouse" {
                after.push(seen.recv_timeout(wait).unwrap());
                assert!(
                    after.iter().any(|body| body.starts_with("KILL QUERY")),
                    "{after:?}"
                );
            }
            assert!(after.iter().any(|step| step == "client left"), "{after:?}");
        }
        let _ = fs::remove_dir_all(&user_data);
    }

    #[test]
    fn every_clickhouse_write_that_times_out_is_killed_on_the_server() {
        const RUNS: usize = 40;
        let user_data = env::temp_dir().join(format!("lingua-sql-kill-{}", generate_uuid_v4()));
        let svc = free_service(&user_data);
        let (addr, seen) = spawn_holding_server("INSERT");
        let id = clickhouse_on(&svc, addr, "none");
        thread::scope(|scope| {
            for run in 0..RUNS {
                let (svc, id) = (&svc, id.clone());
                scope.spawn(move || {
                    let run = json!(format!("r{run}"));
                    let options = json!({ "timeoutMs": 1_000 });
                    let sql = json!("INSERT INTO t VALUES (1)");
                    let result = svc.execute(&[run, id, sql, options]);
                    assert_eq!(result["status"], "timeout", "{result}");
                });
            }
        });
        let (mut held, mut killed, mut left) = (0, 0, 0);
        while killed < RUNS || left < RUNS {
            let step = seen
                .recv_timeout(Duration::from_secs(5))
                .unwrap_or_else(|_| panic!("held {held}, killed {killed}, left {left}"));
            held += usize::from(step == "held");
            killed += usize::from(step.starts_with("KILL QUERY"));
            left += usize::from(step == "client left");
        }
        assert_eq!((held, killed, left), (RUNS, RUNS, RUNS));
        let _ = fs::remove_dir_all(&user_data);
    }

    #[test]
    fn a_clickhouse_row_with_bytes_that_are_not_text_is_shown_on_any_page() {
        use std::io::{BufReader, Write};
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        thread::spawn(move || {
            while let Ok((stream, _)) = listener.accept() {
                let mut reader = BufReader::new(stream);
                let Some((_, _, body)) = read_request(&mut reader) else {
                    continue;
                };
                let mut answer = b"HTTP/1.1 200 OK\r\nConnection: close\r\n\r\n".to_vec();
                if body.contains("FROM raw") {
                    answer.extend(b"[\"n\"]\n[\"String\"]\n[\"\xff\xfe\"]\n");
                    answer.extend(b"[\"a\"]\n".repeat(crate::sql_engine::MAX_RESULT_ROWS));
                    answer.extend(b"[\"b\xff\"]\n[\"last\"]\n");
                }
                let _ = reader.get_mut().write_all(&answer);
            }
        });
        let user_data = env::temp_dir().join(format!("lingua-sql-raw-{}", generate_uuid_v4()));
        let svc = free_service(&user_data);
        let id = clickhouse_on(&svc, addr, "none");
        let options = json!({ "timeoutMs": 20_000 });
        let page = svc.execute(&[json!("r"), id, json!("SELECT n FROM raw"), options]);
        assert_eq!(page["status"], "too-large", "{}", page["errorMessage"]);
        assert_eq!(page["rows"][0], json!({ "n": "\u{fffd}\u{fffd}" }));
        let next = svc.fetch(&[json!("r"), json!(100), json!(MAX_PAGE_BYTES)]);
        let rows = json!([{ "n": "a" }, { "n": "b\u{fffd}" }, { "n": "last" }]);
        assert_eq!(next["rows"], rows, "{next}");
        assert_eq!(next["done"], true);
        let _ = fs::remove_dir_all(&user_data);
    }

    #[test]
    fn a_clickhouse_result_of_any_size_is_paged_while_it_arrives() {
        use std::io::{BufReader, Write};
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let (left_tx, left) = mpsc::channel();
        thread::spawn(move || {
            while let Ok((stream, _)) = listener.accept() {
                let mut reader = BufReader::new(stream);
                let Some((_, _, body)) = read_request(&mut reader) else {
                    continue;
                };
                let out = reader.get_mut();
                let _ = out.write_all(b"HTTP/1.1 200 OK\r\nConnection: close\r\n\r\n");
                if !body.contains("endless") {
                    continue;
                }
                let _ = out.write_all(b"[\"n\"]\n[\"UInt8\"]\n");
                // Never ends by itself, so a client that reads it whole never answers.
                while out.write_all(&b"[1]\n".repeat(1_000)).is_ok() {}
                let _ = left_tx.send(());
            }
        });
        let user_data = env::temp_dir().join(format!("lingua-sql-flow-{}", generate_uuid_v4()));
        let svc = free_service(&user_data);
        let id = clickhouse_on(&svc, addr, "none");
        let options = json!({ "timeoutMs": 20_000 });
        let page = svc.execute(&[json!("r"), id, json!("SELECT n FROM endless"), options]);
        assert_eq!(page["status"], "too-large", "{}", page["errorMessage"]);
        assert!(page["phases"]["fetchMs"].is_number());
        let next = svc.fetch(&[json!("r"), json!(100), json!(MAX_PAGE_BYTES)]);
        assert_eq!(next["rows"].as_array().unwrap().len(), 100);
        assert_eq!(next["done"], false);
        svc.close_run(&[json!("r")]);
        left.recv_timeout(Duration::from_secs(5)).unwrap();
        let _ = fs::remove_dir_all(&user_data);
    }

    #[test]
    fn a_libsql_token_goes_over_plain_http_only_when_every_address_is_private() {
        let addrs = |ips: &[&str]| -> Vec<SocketAddr> {
            ips.iter()
                .map(|ip| SocketAddr::new(ip.parse().unwrap(), 80))
                .collect()
        };
        let check = |ips: &[&str], secure, allow_private| {
            check_http_addresses("libsql", "db", secure, allow_private, &addrs(ips))
                .map_err(|err| err.fix)
        };
        assert_eq!(check(&["10.0.0.1"], false, true), Ok(true));
        assert_eq!(
            check(&["1.1.1.1", "10.0.0.1"], false, true),
            Err(Some("blocked-host"))
        );
        assert_eq!(
            check(&["1.1.1.1", "10.0.0.1"], true, false),
            Err(Some("blocked-host"))
        );
        assert_eq!(check(&["1.1.1.1"], true, false), Ok(false));
    }

    #[test]
    fn http_sql_engines_execute_paginate_introspect_edit_and_enforce_policy() {
        let (addr, server) = spawn_mock_http(|path, headers, body_str| {
            let auth_header = headers.get("authorization").map_or("", String::as_str);
            let (status, resp_body) = if path.starts_with("/v2/pipeline") {
                if auth_header != "Bearer secret-tok" {
                    (401, "unauthorized".to_string())
                } else {
                    let parsed: Value = serde_json::from_str(body_str).unwrap();
                    let req0 = &parsed["requests"][0];
                    let sql = req0["stmt"]["sql"].as_str().unwrap_or("");
                    if sql.contains("sqlite_version") {
                        (
                            200,
                            json!({ "baton": null, "base_url": null, "results": [
                                    { "type": "ok", "response": { "type": "execute", "result": {
                                        "cols": [{ "name": "v", "decltype": "TEXT" }],
                                        "rows": [[{ "type": "text", "value": "3.46.0" }]],
                                        "affected_row_count": 0
                                    } } },
                                    { "type": "ok", "response": { "type": "close" } }
                                ] })
                            .to_string(),
                        )
                    } else {
                        let big = "a".repeat(60_000);
                        let rows: Vec<Value> = (0..8)
                                .map(|i| json!([{ "type": "integer", "value": i.to_string() }, { "type": "text", "value": big }]))
                                .collect();
                        (
                                200,
                                json!({ "baton": null, "base_url": null, "results": [
                                    { "type": "ok", "response": { "type": "execute", "result": {
                                        "cols": [{ "name": "id", "decltype": "INTEGER" }, { "name": "blob_txt", "decltype": "TEXT" }],
                                        "rows": rows,
                                        "affected_row_count": 0
                                    } } },
                                    { "type": "ok", "response": { "type": "close" } }
                                ] })
                                .to_string(),
                            )
                    }
                }
            } else {
                // ClickHouse endpoint
                if body_str.contains("SELECT 1") {
                    (200, "{\"1\":1}\n".to_string())
                } else if body_str.contains("SELECT version()") {
                    (200, "{\"v\":\"24.10\"}\n".to_string())
                } else if body_str.starts_with("EXPLAIN ESTIMATE") {
                    (200, "{\"rows\":\"77\"}\n".to_string())
                } else {
                    (200, "[\"n\"]\n[\"UInt32\"]\n[99]\n".to_string())
                }
            };
            (status, Vec::new(), resp_body)
        });

        let user_data = env::temp_dir().join(format!("lingua-sql-http-{}", generate_uuid_v4()));
        let svc = free_service(&user_data);

        // Save local libSQL over plain HTTP (allowed on loopback) without password yet.
        let libsql_saved = svc
            .handle_invoke(
                "sql-db:save",
                &[json!({
                    "engine": "libsql",
                    "name": "Local sqld",
                    "host": "127.0.0.1",
                    "port": addr.port(),
                    "ssl": { "mode": "disable" },
                    "readOnly": false,
                    "passwordMode": "session"
                })],
            )
            .unwrap()
            .unwrap();
        let libsql_id = libsql_saved["connection"]["id"].clone();

        // Missing password -> password-needed.
        let missing_pw = svc
            .handle_invoke("sql-db:test", &[json!({ "connectionId": libsql_id })])
            .unwrap()
            .unwrap();
        assert_eq!(missing_pw["ok"], false);
        assert_eq!(missing_pw["steps"][0]["fix"], "password-needed");

        // Wrong session password -> auth failure forgets session password and returns password-needed.
        svc.handle_invoke(
            "sql-db:session-password",
            &[libsql_id.clone(), json!("wrong")],
        )
        .unwrap()
        .unwrap();
        let bad_pw = svc
            .handle_invoke("sql-db:test", &[json!({ "connectionId": libsql_id })])
            .unwrap()
            .unwrap();
        assert_eq!(bad_pw["ok"], false);
        assert_eq!(
            bad_pw["steps"].as_array().unwrap().last().unwrap()["fix"],
            "password-needed"
        );

        // Good session password -> test succeeds, execute paginates >256 KiB via sql-db:fetch.
        svc.handle_invoke(
            "sql-db:session-password",
            &[libsql_id.clone(), json!("secret-tok")],
        )
        .unwrap()
        .unwrap();
        let ok_test = svc
            .handle_invoke("sql-db:test", &[json!({ "connectionId": libsql_id })])
            .unwrap()
            .unwrap();
        assert_eq!(ok_test["ok"], true, "{ok_test}");
        assert_eq!(ok_test["serverVersion"], "libSQL (SQLite 3.46.0)");

        let paged = svc
            .handle_invoke(
                "sql-db:execute",
                &[
                    json!("ls1"),
                    libsql_id.clone(),
                    json!("SELECT id, blob_txt FROM big"),
                    json!({ "timeoutMs": 5000 }),
                ],
            )
            .unwrap()
            .unwrap();
        assert_eq!(paged["status"], "too-large", "{paged}");
        assert_eq!(paged["hasMore"], true);
        let mut total = paged["rows"].as_array().unwrap().len();
        loop {
            let next = svc
                .handle_invoke(
                    "sql-db:fetch",
                    &[json!("ls1"), json!(10), json!(MAX_PAGE_BYTES)],
                )
                .unwrap()
                .unwrap();
            total += next["rows"].as_array().unwrap().len();
            if next["done"] == true {
                break;
            }
        }
        assert_eq!(total, 8);

        // ClickHouse test + execute + estimate.
        let ch_saved = svc
            .handle_invoke(
                "sql-db:save",
                &[json!({
                    "engine": "clickhouse",
                    "name": "Local CH",
                    "host": "127.0.0.1",
                    "port": addr.port(),
                    "ssl": { "mode": "disable" },
                    "readOnly": true,
                    "passwordMode": "none"
                })],
            )
            .unwrap()
            .unwrap();
        let ch_id = ch_saved["connection"]["id"].clone();
        let ch_test = svc
            .handle_invoke("sql-db:test", &[json!({ "connectionId": ch_id })])
            .unwrap()
            .unwrap();
        assert_eq!(ch_test["ok"], true, "{ch_test}");
        assert_eq!(ch_test["serverVersion"], "ClickHouse 24.10");
        let ch_est = svc
            .handle_invoke(
                "sql-db:estimate",
                &[ch_id.clone(), json!("SELECT * FROM t")],
            )
            .unwrap()
            .unwrap();
        assert_eq!(ch_est, 77);
        let ch_run = svc
            .handle_invoke(
                "sql-db:execute",
                &[
                    json!("ch1"),
                    ch_id,
                    json!("SELECT n FROM t"),
                    json!({ "timeoutMs": 5000 }),
                ],
            )
            .unwrap()
            .unwrap();
        assert_eq!(ch_run["status"], "success", "{ch_run}");
        assert_eq!(ch_run["rows"][0]["n"], 99);

        shutdown_mock(addr);
        server.join().unwrap();
        svc.stop_all();
        let _ = fs::remove_dir_all(&user_data);
    }

    #[test]
    fn remote_queries_report_unwired_engine_while_sqlite_executes_end_to_end() {
        let root = env::temp_dir().join(format!("lingua-sql-run-{}", generate_uuid_v4()));
        let user_data = root.join("userdata");
        let db_dir = root.join("work");
        fs::create_dir_all(&user_data).unwrap();
        fs::create_dir_all(&db_dir).unwrap();
        let sandbox = Arc::new(FsSandbox::new(&user_data));
        let (proj_root_id, _) = sandbox.mint_root(&db_dir);
        let dialogs: Arc<dyn DialogBackend> = Arc::new(NativeDialogBackend::new(None));
        let svc = SqlService::new(
            user_data.clone(),
            sandbox,
            dialogs,
            free_license(&user_data),
            Arc::new(SecretVault::session_only()),
        );

        // File DuckDB runs natively: test, execute, introspect, estimate, and apply-edits.
        let duck_path = db_dir.join("local.duckdb");
        {
            let conn = duckdb::Connection::open(&duck_path).unwrap();
            conn.execute_batch(
                "CREATE TABLE metrics (id INTEGER PRIMARY KEY, label VARCHAR NOT NULL, score DOUBLE);
                 INSERT INTO metrics VALUES (1, 'alpha', 9.5), (2, 'beta', 7.25);",
            )
            .unwrap();
        }
        let duck_saved = svc
            .handle_invoke(
                "sql-db:save",
                &[json!({
                    "engine": "duckdb",
                    "name": "Local DuckDB",
                    "path": duck_path,
                    "readOnly": false,
                    "passwordMode": "none"
                })],
            )
            .unwrap()
            .unwrap();
        let duck_id = duck_saved["connection"]["id"].clone();
        let duck_test = svc
            .handle_invoke("sql-db:test", &[json!({ "connectionId": duck_id })])
            .unwrap()
            .unwrap();
        assert_eq!(duck_test["ok"], true, "{duck_test}");
        assert!(
            duck_test["serverVersion"]
                .as_str()
                .unwrap_or("")
                .starts_with("DuckDB "),
            "{duck_test}"
        );
        let duck_run = svc
            .handle_invoke(
                "sql-db:execute",
                &[
                    json!("dk1"),
                    duck_id.clone(),
                    json!("SELECT id, label, score FROM metrics ORDER BY id"),
                    json!({ "timeoutMs": 5000 }),
                ],
            )
            .unwrap()
            .unwrap();
        assert_eq!(duck_run["status"], "success", "{duck_run}");
        assert_eq!(duck_run["engine"], "duckdb");
        assert_eq!(duck_run["rows"][0]["label"], "alpha");
        let duck_schemas = svc
            .handle_invoke(
                "sql-db:introspect",
                &[duck_id.clone(), json!({ "level": "schemas" })],
            )
            .unwrap()
            .unwrap();
        assert_eq!(duck_schemas["schemas"][0]["name"], "main", "{duck_schemas}");
        let duck_edit = svc
            .handle_invoke(
                "sql-db:apply-edits",
                &[
                    duck_id.clone(),
                    json!({ "schema": "main", "name": "metrics" }),
                    json!({
                        "updates": [{
                            "key": { "id": "1" },
                            "values": { "label": "alpha-updated" },
                            "original": { "label": "alpha" }
                        }],
                        "deletes": [],
                        "inserts": []
                    }),
                ],
            )
            .unwrap()
            .unwrap();
        assert_eq!(duck_edit["ok"], true, "{duck_edit}");
        assert_eq!(duck_edit["applied"], 1);

        // Cross-source stage-remote streams rows from file DuckDB directly into Local DuckDB.
        let local_opened = svc
            .handle_invoke("sql-local:open", &[json!(false)])
            .unwrap()
            .unwrap();
        assert_eq!(local_opened["ok"], true, "{local_opened}");
        let engine_id = local_opened["value"]["engineId"]
            .as_str()
            .unwrap()
            .to_string();
        let files_dir = local_opened["value"]["filesDir"]
            .as_str()
            .unwrap()
            .to_string();
        let local_conn_id = svc
            .handle_invoke("sql-local:connect", &[json!(engine_id)])
            .unwrap()
            .unwrap()["value"]
            .as_str()
            .unwrap()
            .to_string();
        let staged = svc
            .handle_invoke(
                "sql-db:stage-remote",
                &[json!({
                    "stageId": "stg-1",
                    "engineId": engine_id,
                    "target": "Local DuckDB",
                    "sql": "SELECT id, label FROM metrics ORDER BY id",
                    "timeoutMs": 5000
                })],
            )
            .unwrap()
            .unwrap();
        assert_eq!(staged["ok"], true, "{staged}");
        assert_eq!(staged["rowCount"], 2);
        let staged_file = Path::new(&files_dir).join(staged["fileName"].as_str().unwrap());
        let joined = svc
            .handle_invoke(
                "sql-local:query",
                &[
                    json!(local_conn_id),
                    json!(format!(
                        "SELECT TRY_CAST(c0 AS BIGINT) AS id, c1 AS label FROM read_json('{}', format='newline_delimited', columns={{c0:'VARCHAR', c1:'VARCHAR'}}) ORDER BY id",
                        staged_file.to_string_lossy().replace('\'', "''")
                    )),
                ],
            )
            .unwrap()
            .unwrap();
        assert_eq!(joined["ok"], true, "{joined}");
        assert_eq!(joined["value"]["rows"][0]["label"], "alpha-updated");

        // SQLite runs natively: test, execute, introspect, apply-edits, and blocked-path checks.
        let db_path = db_dir.join("app.sqlite");
        {
            let conn = rusqlite::Connection::open(&db_path).unwrap();
            conn.execute_batch(
                "CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT NOT NULL);
                 INSERT INTO notes VALUES (1, 'hello');",
            )
            .unwrap();
        }
        let sq_saved = svc
            .handle_invoke(
                "sql-db:save",
                &[json!({
                    "engine": "sqlite",
                    "name": "Local Notes",
                    "path": db_path,
                    "readOnly": false,
                    "passwordMode": "none"
                })],
            )
            .unwrap()
            .unwrap();
        let sq_id = sq_saved["connection"]["id"].clone();

        let tested = svc
            .handle_invoke("sql-db:test", &[json!({ "connectionId": sq_id })])
            .unwrap()
            .unwrap();
        assert_eq!(tested["ok"], true, "{tested}");
        assert!(
            tested["serverVersion"]
                .as_str()
                .unwrap_or("")
                .starts_with("SQLite ")
        );

        let queried = svc
            .handle_invoke(
                "sql-db:execute",
                &[
                    json!("sq1"),
                    sq_id.clone(),
                    json!("SELECT id, body FROM notes"),
                    json!({ "timeoutMs": 5000 }),
                ],
            )
            .unwrap()
            .unwrap();
        assert_eq!(queried["status"], "success", "{queried}");
        assert_eq!(queried["rows"][0]["body"], "hello");

        let schemas = svc
            .handle_invoke(
                "sql-db:introspect",
                &[sq_id.clone(), json!({ "level": "schemas" })],
            )
            .unwrap()
            .unwrap();
        assert_eq!(schemas["schemas"][0]["objects"], 1);

        let edited = svc
            .handle_invoke(
                "sql-db:apply-edits",
                &[
                    sq_id.clone(),
                    json!({ "schema": "main", "name": "notes" }),
                    json!({
                        "updates": [{ "key": { "id": "1" }, "values": { "body": "updated" }, "original": { "body": "hello" } }],
                        "deletes": [],
                        "inserts": []
                    }),
                ],
            )
            .unwrap()
            .unwrap();
        assert_eq!(edited["ok"], true, "{edited}");
        assert_eq!(edited["applied"], 1);

        // .env import inside approved project root extracts URLs without passwords.
        fs::write(
            db_dir.join(".env"),
            "DATABASE_URL=postgres://u:secretpass@pg.example.com:5432/demo\n",
        )
        .unwrap();
        let imported = svc
            .handle_invoke("sql-db:import-env", &[json!(proj_root_id)])
            .unwrap()
            .unwrap();
        assert_eq!(imported["found"].as_array().unwrap().len(), 1, "{imported}");
        assert!(!imported.to_string().contains("secretpass"));

        // SQLite file placed inside userData is rejected at save time and also blocked on execute
        // if already present in the persisted catalog.
        let blocked_db = user_data.join("secret.sqlite");
        fs::write(&blocked_db, "").unwrap();
        let blocked_save = svc
            .handle_invoke(
                "sql-db:save",
                &[json!({
                    "engine": "sqlite",
                    "name": "Blocked",
                    "path": blocked_db,
                    "readOnly": true,
                    "passwordMode": "none"
                })],
            )
            .unwrap()
            .unwrap();
        assert_eq!(blocked_save["ok"], false);
        assert_eq!(blocked_save["reason"], "invalid");

        // Reload a catalog that already names a protected file to test execute defense-in-depth.
        let blocked_id = "blocked-sqlite-id";
        let persisted_payload = json!({
            "version": 1,
            "connections": [{
                "version": 1,
                "id": blocked_id,
                "engine": "sqlite",
                "name": "Blocked",
                "path": blocked_db,
                "readOnly": true,
                "passwordMode": "none",
                "createdAt": "2026-12-30T00:00:00Z",
                "updatedAt": "2026-12-30T00:00:00Z"
            }]
        });
        fs::write(
            user_data.join(CONNECTIONS_FILE),
            serde_json::to_string_pretty(&persisted_payload).unwrap(),
        )
        .unwrap();
        let reloaded = SqlService::new(
            user_data.clone(),
            Arc::new(FsSandbox::new(&user_data)),
            Arc::new(NativeDialogBackend::new(None)),
            free_license(&user_data),
            Arc::new(SecretVault::session_only()),
        );
        let blocked_run = reloaded
            .handle_invoke(
                "sql-db:execute",
                &[
                    json!("blk1"),
                    json!(blocked_id),
                    json!("SELECT 1"),
                    json!({ "timeoutMs": 5000 }),
                ],
            )
            .unwrap()
            .unwrap();
        assert_eq!(blocked_run["status"], "blocked-target");
        assert_eq!(blocked_run["fix"], "blocked-path");

        // Exported Lingua JSON round-trips through lingua_candidates cleanly.
        let export_file = db_dir.join("export.json");
        let export_payload = json!({
            "format": LINGUA_EXPORT_FORMAT,
            "version": 1,
            "exportedAt": "2026-12-30T00:00:00Z",
            "connections": [{
                "name": "Local Notes",
                "engine": "sqlite",
                "path": db_path,
                "readOnly": false,
                "passwordMode": "none"
            }]
        });
        fs::write(
            &export_file,
            serde_json::to_string_pretty(&export_payload).unwrap(),
        )
        .unwrap();
        let bytes = read_small_file(&export_file, MAX_IMPORT_BYTES).unwrap();
        let roundtrip =
            import_candidates("lingua", Some(&bytes), None, &user_home_dir(), &export_file);
        assert_eq!(roundtrip["found"].as_array().unwrap().len(), 1);
        assert_eq!(roundtrip["found"][0]["draft"]["name"], "Local Notes");

        svc.stop_all();
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn persists_sql_passwords_in_keyring_across_restart_and_clears_on_delete_or_target_change() {
        use crate::secrets_ops::KeyringBackend;
        use crate::secrets_ops::test_support::MockKeyringBackend;

        let user_data = env::temp_dir().join(format!("lingua-sql-kr-{}", generate_uuid_v4()));
        fs::create_dir_all(&user_data).unwrap();
        let mock = Arc::new(MockKeyringBackend::default());

        let make_svc = || {
            let vault = Arc::new(SecretVault::with_backend(
                &user_data,
                Arc::clone(&mock) as Arc<dyn KeyringBackend>,
            ));
            let sandbox = Arc::new(FsSandbox::new(&user_data));
            let dialogs: Arc<dyn DialogBackend> = Arc::new(NativeDialogBackend::new(None));
            SqlService::new(
                user_data.clone(),
                sandbox,
                dialogs,
                free_license(&user_data),
                vault,
            )
        };

        let conn_id = {
            let svc = make_svc();
            let saved = svc
                .handle_invoke(
                    "sql-db:save",
                    &[
                        json!({
                            "engine": "postgres",
                            "name": "Prod",
                            "host": "db.example.com",
                            "port": 5432,
                            "passwordMode": "keychain",
                        }),
                        Value::Null,
                        json!("super-secret-pg"),
                    ],
                )
                .unwrap()
                .unwrap();
            assert_eq!(saved["ok"], true);
            assert_eq!(saved["connection"]["hasPassword"], true);
            saved["connection"]["id"].as_str().unwrap().to_string()
        };

        // Restart SqlService with the same mock keyring: vault is encrypted and hasPassword persists.
        let reopened = make_svc();
        let catalog = reopened
            .handle_invoke("sql-db:catalog", &[])
            .unwrap()
            .unwrap();
        assert_eq!(catalog["vault"], "encrypted");
        assert_eq!(catalog["connections"][0]["hasPassword"], true);

        // Changing host clears the persisted credential to prevent leaking it to a new target.
        let moved = reopened
            .handle_invoke(
                "sql-db:save",
                &[
                    json!({
                        "engine": "postgres",
                        "name": "Prod",
                        "host": "evil.example.com",
                        "port": 5432,
                        "passwordMode": "keychain",
                    }),
                    json!(conn_id),
                    Value::Null,
                ],
            )
            .unwrap()
            .unwrap();
        assert_eq!(moved["ok"], true);
        assert_eq!(moved["connection"]["hasPassword"], false);

        // Re-save password and verify delete removes it from the keyring.
        let _ = reopened
            .handle_invoke(
                "sql-db:save",
                &[
                    json!({
                        "engine": "postgres",
                        "name": "Prod",
                        "host": "evil.example.com",
                        "port": 5432,
                        "passwordMode": "keychain",
                    }),
                    json!(conn_id),
                    json!("second-secret"),
                ],
            )
            .unwrap()
            .unwrap();
        assert_eq!(reopened.delete(&[json!(conn_id)]).unwrap()["ok"], true);
        assert!(mock.entries.lock().unwrap().is_empty());

        let _ = fs::remove_dir_all(&user_data);
    }

    #[test]
    fn save_fails_closed_with_secret_failed_without_committing_or_wiping_unrelated_ssh_secret() {
        use crate::secrets_ops::KeyringBackend;
        use crate::secrets_ops::test_support::MockKeyringBackend;

        let user_data = env::temp_dir().join(format!("lingua-sql-fail-{}", generate_uuid_v4()));
        fs::create_dir_all(&user_data).unwrap();
        let mock = Arc::new(MockKeyringBackend::default());
        let vault = Arc::new(SecretVault::with_backend(
            &user_data,
            Arc::clone(&mock) as Arc<dyn KeyringBackend>,
        ));
        let svc = SqlService::new(
            user_data.clone(),
            Arc::new(FsSandbox::new(&user_data)),
            Arc::new(NativeDialogBackend::new(None)),
            free_license(&user_data),
            vault,
        );

        // Keychain write failure returns `secret-failed` and does NOT commit the connection.
        *mock.fail_writes.lock().unwrap() = true;
        let failed = svc
            .handle_invoke(
                "sql-db:save",
                &[
                    json!({
                        "engine": "postgres",
                        "name": "Locked",
                        "host": "db.example.com",
                        "port": 5432,
                        "passwordMode": "keychain",
                    }),
                    Value::Null,
                    json!("pw-1"),
                ],
            )
            .unwrap()
            .unwrap();
        assert_eq!(failed, json!({ "ok": false, "reason": "secret-failed" }));
        let cat = svc.handle_invoke("sql-db:catalog", &[]).unwrap().unwrap();
        assert_eq!(cat["used"], 0);
        *mock.fail_writes.lock().unwrap() = false;

        // Save with SSH tunnel in keychain mode, then edit only DB database: SSH secret stays kept.
        let saved = svc
            .handle_invoke(
                "sql-db:save",
                &[
                    json!({
                        "engine": "postgres",
                        "name": "Tunnel",
                        "host": "127.0.0.1",
                        "port": 5432,
                        "database": "app_a",
                        "passwordMode": "keychain",
                        "ssh": {
                            "host": "bastion.example.com",
                            "port": 22,
                            "user": "ops",
                            "auth": "password",
                            "secretMode": "keychain",
                        },
                    }),
                    Value::Null,
                    json!("db-pw"),
                    json!("ssh-pw"),
                ],
            )
            .unwrap()
            .unwrap();
        assert_eq!(saved["ok"], true);
        assert_eq!(saved["connection"]["hasPassword"], true);
        assert_eq!(saved["connection"]["hasSshSecret"], true);
        let id = saved["connection"]["id"].as_str().unwrap().to_string();

        let edited = svc
            .handle_invoke(
                "sql-db:save",
                &[
                    json!({
                        "engine": "postgres",
                        "name": "Tunnel",
                        "host": "127.0.0.1",
                        "port": 5432,
                        "database": "app_b",
                        "passwordMode": "keychain",
                        "ssh": {
                            "host": "bastion.example.com",
                            "port": 22,
                            "user": "ops",
                            "auth": "password",
                            "secretMode": "keychain",
                        },
                    }),
                    json!(id),
                    Value::Null,
                    Value::Null,
                ],
            )
            .unwrap()
            .unwrap();
        assert_eq!(edited["ok"], true);
        assert_eq!(edited["connection"]["hasPassword"], false);
        assert_eq!(edited["connection"]["hasSshSecret"], true);

        // Changing SSH host clears SSH secret and emits hasSshSecret: false.
        let moved_ssh = svc
            .handle_invoke(
                "sql-db:save",
                &[
                    json!({
                        "engine": "postgres",
                        "name": "Tunnel",
                        "host": "127.0.0.1",
                        "port": 5432,
                        "database": "app_b",
                        "passwordMode": "keychain",
                        "ssh": {
                            "host": "bastion-2.example.com",
                            "port": 22,
                            "user": "ops",
                            "auth": "password",
                            "secretMode": "keychain",
                        },
                    }),
                    json!(id),
                    Value::Null,
                    Value::Null,
                ],
            )
            .unwrap()
            .unwrap();
        assert_eq!(moved_ssh["ok"], true);
        assert_eq!(moved_ssh["connection"]["hasSshSecret"], false);

        let _ = fs::remove_dir_all(&user_data);
    }

    use crate::secrets_ops::KeyringBackend;
    use crate::secrets_ops::test_support::MockKeyringBackend;

    fn keychain_profile(label: &str) -> (PathBuf, Arc<MockKeyringBackend>) {
        let dir = env::temp_dir().join(format!("lingua-sql-{label}-{}", generate_uuid_v4()));
        fs::create_dir_all(&dir).unwrap();
        (dir, Arc::new(MockKeyringBackend::default()))
    }

    fn service_with(user_data: &Path, vault: SecretVault) -> SqlService {
        SqlService::new(
            user_data.to_path_buf(),
            Arc::new(FsSandbox::new(user_data)),
            Arc::new(NativeDialogBackend::new(None)),
            free_license(user_data),
            Arc::new(vault),
        )
    }

    fn keychain_service(user_data: &Path, mock: &Arc<MockKeyringBackend>) -> SqlService {
        let backend = Arc::clone(mock) as Arc<dyn KeyringBackend>;
        service_with(user_data, SecretVault::with_backend(user_data, backend))
    }

    fn in_keychain(name: &str) -> Value {
        let mut draft = postgres(name);
        draft["passwordMode"] = json!("keychain");
        draft
    }

    fn tunnelled(host: &str, bastion: &str) -> Value {
        json!({
            "engine": "postgres", "name": "Db", "host": host, "port": 5432,
            "passwordMode": "keychain",
            "ssh": {
                "host": bastion, "port": 22, "user": "ops",
                "auth": "password", "secretMode": "keychain",
            },
        })
    }

    #[test]
    fn a_failed_save_keeps_the_previous_connection_and_its_passwords() {
        let (user_data, mock) = keychain_profile("atomic");
        let svc = keychain_service(&user_data, &mock);
        let saved = svc
            .save(&[
                tunnelled("a.example.com", "bastion-a"),
                Value::Null,
                json!("old-db"),
                json!("old-ssh"),
            ])
            .unwrap();
        let id = saved["connection"]["id"].clone();
        let file = user_data.join(CONNECTIONS_FILE);
        let before = fs::read_to_string(&file).unwrap();

        let intact = |svc: &SqlService| {
            let catalog = svc.catalog();
            let connection = &catalog["connections"][0];
            assert_eq!(connection["host"], "a.example.com");
            assert_eq!(connection["hasPassword"], true);
            assert_eq!(connection["hasSshSecret"], true);
            assert!(connection.get(SECRET_IDS).is_none());
            assert_eq!(mock.values(), ["old-db", "old-ssh"]);
        };
        let moved = tunnelled("b.example.com", "bastion-b");
        let renamed = tunnelled("a.example.com", "bastion-a");
        for draft in [&moved, &renamed] {
            for (db, ssh) in [
                (json!("new-db"), json!("new-ssh")),
                (json!("new-db"), Value::Null),
                (Value::Null, json!("new-ssh")),
            ] {
                let passwords = usize::from(db.is_string()) + usize::from(ssh.is_string());
                let args = [draft.clone(), id.clone(), db, ssh];
                for writes in 0..passwords {
                    *mock.writes_left.lock().unwrap() = Some(writes);
                    assert_eq!(svc.save(&args).unwrap()["reason"], "secret-failed");
                    *mock.writes_left.lock().unwrap() = None;
                    intact(&svc);
                    assert_eq!(fs::read_to_string(&file).unwrap(), before);
                }
                fs::remove_file(&file).unwrap();
                fs::create_dir_all(file.join("blocker")).unwrap();
                assert!(svc.save(&args).is_err());
                intact(&svc);
                fs::remove_dir_all(&file).unwrap();
                fs::write(&file, &before).unwrap();
                intact(&keychain_service(&user_data, &mock));
            }
        }

        let args = [moved, id, json!("new-db"), json!("new-ssh")];
        assert_eq!(svc.save(&args).unwrap()["connection"]["hasPassword"], true);
        assert_eq!(mock.values(), ["new-db", "new-ssh"]);
        let _ = fs::remove_dir_all(&user_data);
    }

    #[test]
    fn a_save_without_a_stored_password_works_with_a_locked_keychain() {
        let (user_data, mock) = keychain_profile("locked");
        let svc = keychain_service(&user_data, &mock);
        *mock.fail_writes.lock().unwrap() = true;
        *mock.fail_deletes.lock().unwrap() = true;
        for mode in ["none", "session", "keychain"] {
            let mut draft = postgres(mode);
            draft["passwordMode"] = json!(mode);
            let saved = svc.save(std::slice::from_ref(&draft)).unwrap();
            assert_eq!(saved["ok"], true, "{mode}");
            let id = saved["connection"]["id"].clone();
            draft["name"] = json!("Renamed");
            assert_eq!(
                svc.save(&[draft, id.clone()]).unwrap()["ok"],
                true,
                "{mode}"
            );
            assert_eq!(svc.delete(&[id]).unwrap()["ok"], true, "{mode}");
        }
        assert!(mock.calls.lock().unwrap().is_empty());
        let _ = fs::remove_dir_all(&user_data);
    }

    #[test]
    fn a_rename_or_mode_change_keeps_the_password_typed_for_this_session() {
        let (user_data, mock) = keychain_profile("typed");
        let svc = keychain_service(&user_data, &mock);
        let mut draft = tunnelled("a.example.com", "bastion-a");
        let saved = svc.save(std::slice::from_ref(&draft)).unwrap();
        let id = saved["connection"]["id"].clone();
        for kind in ["database", "ssh"] {
            svc.session_password(&[id.clone(), json!("typed"), json!(kind)]);
        }
        for mode in ["keychain", "session", "keychain"] {
            draft["name"] = json!(format!("Renamed {mode}"));
            draft["passwordMode"] = json!(mode);
            draft["ssh"]["secretMode"] = json!(mode);
            let edited = svc.save(&[draft.clone(), id.clone()]).unwrap();
            assert_eq!(edited["connection"]["hasPassword"], true, "{mode}");
            assert_eq!(edited["connection"]["hasSshSecret"], true, "{mode}");
        }
        draft["host"] = json!("b.example.com");
        let moved = svc.save(&[draft, id]).unwrap();
        assert_eq!(moved["connection"]["hasPassword"], false);
        let _ = fs::remove_dir_all(&user_data);
    }

    #[test]
    fn a_delete_that_cannot_purge_the_keychain_keeps_the_connection_for_a_retry() {
        let (user_data, mock) = keychain_profile("retry");
        let svc = keychain_service(&user_data, &mock);
        let args = [
            tunnelled("a.example.com", "bastion-a"),
            Value::Null,
            json!("db-pw"),
            json!("ssh-pw"),
        ];
        let id = svc.save(&args).unwrap()["connection"]["id"].clone();
        *mock.fail_deletes.lock().unwrap() = true;
        let args = [id];
        assert_eq!(svc.delete(&args).unwrap(), json!({ "ok": false }));
        assert_eq!(svc.catalog()["used"], 1);
        *mock.fail_deletes.lock().unwrap() = false;

        // Without the keychain the purge is impossible too.
        let session = service_with(&user_data, SecretVault::new(&user_data, false));
        assert_eq!(session.delete(&args).unwrap(), json!({ "ok": false }));
        assert_eq!(svc.delete(&args).unwrap(), json!({ "ok": true }));
        assert!(mock.values().is_empty());
        let _ = fs::remove_dir_all(&user_data);
    }

    #[test]
    fn every_later_save_retries_the_passwords_left_behind() {
        let (user_data, mock) = keychain_profile("stale");
        let svc = keychain_service(&user_data, &mock);
        let saved = svc
            .save(&[in_keychain("Db"), Value::Null, json!("old-pw")])
            .unwrap();
        let id = saved["connection"]["id"].clone();
        *mock.fail_deletes.lock().unwrap() = true;
        svc.save(&[in_keychain("Db"), id.clone(), json!("new-pw")])
            .unwrap();
        let legacy = format!("db.{}", id.as_str().unwrap());
        svc.secrets.set_internal(&legacy, "legacy-pw").unwrap();

        let rename = [in_keychain("Renamed"), id];
        assert_eq!(svc.save(&rename).unwrap()["ok"], true);
        assert_eq!(mock.values(), ["legacy-pw", "new-pw", "old-pw"]);
        *mock.fail_deletes.lock().unwrap() = false;
        let renamed = svc.save(&rename).unwrap();
        assert_eq!(renamed["connection"]["hasPassword"], true);
        assert_eq!(mock.values(), ["new-pw"]);

        mock.calls.lock().unwrap().clear();
        svc.save(&rename).unwrap();
        assert!(mock.calls.lock().unwrap().is_empty());
        let _ = fs::remove_dir_all(&user_data);
    }

    #[test]
    fn a_lost_index_does_not_orphan_the_password_of_a_deleted_connection() {
        let (user_data, mock) = keychain_profile("lost");
        let args = [in_keychain("Db"), Value::Null, json!("pw")];
        let saved = keychain_service(&user_data, &mock).save(&args).unwrap();
        let args = [saved["connection"]["id"].clone()];
        fs::remove_file(user_data.join("secrets/index.json")).unwrap();

        let session = service_with(&user_data, SecretVault::new(&user_data, false));
        assert_eq!(session.delete(&args).unwrap(), json!({ "ok": false }));
        let svc = keychain_service(&user_data, &mock);
        assert_eq!(svc.delete(&args).unwrap(), json!({ "ok": true }));
        assert!(mock.values().is_empty());
        let _ = fs::remove_dir_all(&user_data);
    }

    #[test]
    fn a_rebuilt_index_does_not_vouch_for_a_password_a_connection_names() {
        let (user_data, mock) = keychain_profile("rebuilt");
        let args = [in_keychain("Db"), Value::Null, json!("old-pw")];
        let saved = keychain_service(&user_data, &mock).save(&args).unwrap();
        let id = saved["connection"]["id"].clone();
        let lose_index = || {
            fs::remove_file(user_data.join("secrets/index.json")).unwrap();
            let svc = keychain_service(&user_data, &mock);
            svc.secrets.set_internal("ai.x", "k").unwrap();
            svc
        };

        let retype = [in_keychain("Db"), id.clone(), json!("new-pw")];
        assert_eq!(lose_index().save(&retype).unwrap()["ok"], true);
        assert_eq!(mock.values(), ["k", "new-pw"]);

        // A purge that fails lists the id again, so a later save can retry it.
        let svc = lose_index();
        *mock.fail_deletes.lock().unwrap() = true;
        let retype = [in_keychain("Db"), id.clone(), json!("newer-pw")];
        assert_eq!(svc.save(&retype).unwrap()["ok"], true);
        *mock.fail_deletes.lock().unwrap() = false;
        svc.save(&[in_keychain("Renamed"), id.clone()]).unwrap();
        assert_eq!(mock.values(), ["k", "newer-pw"]);

        let svc = lose_index();
        let args = [id];
        let session = service_with(&user_data, SecretVault::new(&user_data, false));
        assert_eq!(session.delete(&args).unwrap(), json!({ "ok": false }));
        assert_eq!(svc.delete(&args).unwrap(), json!({ "ok": true }));
        assert_eq!(mock.values(), ["k"]);
        let _ = fs::remove_dir_all(&user_data);
    }

    #[test]
    fn a_damaged_index_still_lets_a_connection_be_deleted() {
        let (user_data, mock) = keychain_profile("damaged");
        let svc = keychain_service(&user_data, &mock);
        let index = user_data.join("secrets/index.json");
        let with_password = svc
            .save(&[in_keychain("Db"), Value::Null, json!("pw")])
            .unwrap();
        let without = svc.save(&[postgres("Open")]).unwrap();
        fs::write(&index, "{ damaged").unwrap();
        mock.calls.lock().unwrap().clear();
        let args = [without["connection"]["id"].clone()];
        assert_eq!(svc.delete(&args).unwrap(), json!({ "ok": true }));
        assert!(mock.calls.lock().unwrap().is_empty());

        let args = [with_password["connection"]["id"].clone()];
        *mock.fail_deletes.lock().unwrap() = true;
        assert_eq!(svc.delete(&args).unwrap(), json!({ "ok": false }));
        *mock.fail_deletes.lock().unwrap() = false;
        assert_eq!(svc.delete(&args).unwrap(), json!({ "ok": true }));
        assert!(mock.values().is_empty());
        assert_eq!(fs::read_to_string(&index).unwrap(), "{ damaged");
        let _ = fs::remove_dir_all(&user_data);
    }

    #[test]
    fn a_second_instance_saves_on_top_of_the_first_ones_changes() {
        let (user_data, mock) = keychain_profile("instances");
        let a = keychain_service(&user_data, &mock);
        let saved = a
            .save(&[in_keychain("Db"), Value::Null, json!("old-pw")])
            .unwrap();
        let id = saved["connection"]["id"].clone();
        let b = keychain_service(&user_data, &mock);
        a.save(&[in_keychain("Db"), id.clone(), json!("new-pw")])
            .unwrap();

        let renamed = b.save(&[in_keychain("Renamed"), id.clone()]).unwrap();
        assert_eq!(renamed["connection"]["hasPassword"], true);
        assert_eq!(mock.values(), ["new-pw"]);

        a.save(&[in_keychain("Db"), id.clone(), json!("last-pw")])
            .unwrap();
        let other = b.save(&[postgres("Other")]).unwrap();
        let catalog = keychain_service(&user_data, &mock).catalog();
        assert_eq!(catalog["used"], 2);
        assert_eq!(catalog["connections"][0]["hasPassword"], true);

        // A password typed in one instance does not follow a connection the other one moved.
        let other_id = other["connection"]["id"].clone();
        b.session_password(&[other_id.clone(), json!("typed")]);
        assert_eq!(b.catalog()["connections"][1]["hasPassword"], true);
        let mut moved = postgres("Other");
        moved["host"] = json!("b.example.com");
        a.save(&[moved, other_id.clone()]).unwrap();
        b.save(&[in_keychain("Db"), id.clone()]).unwrap();
        assert_eq!(b.catalog()["connections"][1]["host"], "b.example.com");
        assert_eq!(b.catalog()["connections"][1]["hasPassword"], false);

        a.delete(&[id]).unwrap();
        assert_eq!(b.delete(&[other_id]).unwrap(), json!({ "ok": true }));
        assert_eq!(keychain_service(&user_data, &mock).catalog()["used"], 0);
        assert!(mock.values().is_empty());
        let _ = fs::remove_dir_all(&user_data);
    }

    #[test]
    fn simultaneous_saves_from_two_instances_are_both_kept() {
        for _ in 0..20 {
            let (user_data, mock) = keychain_profile("race");
            let services = [(); 2].map(|()| keychain_service(&user_data, &mock));
            let start = std::sync::Barrier::new(2);
            thread::scope(|scope| {
                for svc in &services {
                    scope.spawn(|| {
                        start.wait();
                        svc.save(&[in_keychain("Db"), Value::Null, json!("pw")])
                            .unwrap();
                    });
                }
            });
            let catalog = keychain_service(&user_data, &mock).catalog();
            assert_eq!(catalog["used"], 2);
            let _ = fs::remove_dir_all(&user_data);
        }
    }

    #[test]
    fn a_connection_moved_without_the_keychain_never_gets_the_old_password_back() {
        for typed in [Value::Null, json!("new-pw")] {
            let (user_data, mock) = keychain_profile("moved");
            let mut draft = in_keychain("Db");
            let args = [draft.clone(), Value::Null, json!("old-pw")];
            let saved = keychain_service(&user_data, &mock).save(&args).unwrap();
            let id = saved["connection"]["id"].clone();

            let session = service_with(&user_data, SecretVault::new(&user_data, false));
            draft["host"] = json!("other.example.com");
            assert_eq!(
                session.save(&[draft, id.clone(), typed]).unwrap()["ok"],
                true
            );
            let reopened = keychain_service(&user_data, &mock);
            assert_eq!(reopened.catalog()["connections"][0]["hasPassword"], false);
            // The unreachable copy is still tracked, so deleting the connection removes it.
            assert_eq!(reopened.delete(&[id]).unwrap()["ok"], true);
            assert!(mock.values().is_empty());
            let _ = fs::remove_dir_all(&user_data);
        }
    }

    #[test]
    fn the_catalog_answers_while_a_save_waits_for_the_keychain() {
        let (user_data, mock) = keychain_profile("prompt");
        let svc = Arc::new(keychain_service(&user_data, &mock));
        svc.save(&[in_keychain("First"), Value::Null, json!("pw")])
            .unwrap();
        mock.calls.lock().unwrap().clear();
        let prompt = mock.prompt.lock().unwrap();
        let writer = thread::spawn({
            let svc = Arc::clone(&svc);
            move || svc.save(&[in_keychain("Second"), Value::Null, json!("pw")])
        });
        while mock.calls.lock().unwrap().is_empty() {
            thread::yield_now();
        }
        let (tx, rx) = mpsc::channel();
        thread::spawn({
            let svc = Arc::clone(&svc);
            move || tx.send(svc.catalog())
        });
        let catalog = rx.recv_timeout(Duration::from_secs(5));
        drop(prompt);
        assert_eq!(writer.join().unwrap().unwrap()["ok"], true);
        assert!(catalog.is_ok_and(|c| c["connections"][0]["hasPassword"] == true));
        let _ = fs::remove_dir_all(&user_data);
    }

    #[test]
    fn field_limits_count_characters_and_keep_records_from_earlier_builds() {
        let user_data = env::temp_dir().join(format!("lingua-sql-cap-{}", generate_uuid_v4()));
        fs::create_dir_all(&user_data).unwrap();
        let group = "\u{65e5}".repeat(40);
        let stored = json!({ "version": 1, "connections": [
            { "id": "c_group", "engine": "postgres", "name": "\u{436}".repeat(60), "group": group,
              "host": "db.example.com", "user": "\u{436}".repeat(100), "passwordMode": "none" },
            { "id": "c_file", "engine": "sqlite", "name": "File", "path": "/data/app.sqlite",
              "passwordMode": "session" },
        ]});
        fs::write(user_data.join(CONNECTIONS_FILE), stored.to_string()).unwrap();
        let svc = free_service(&user_data);
        let saved = svc
            .handle_invoke("sql-db:save", &[postgres("Third")])
            .unwrap()
            .unwrap();
        assert_eq!(saved["ok"], true, "{saved}");
        let kept = read_connections(&user_data).unwrap().unwrap().listed;
        assert_eq!(kept.len(), 3);
        assert_eq!(kept[0]["group"], json!(group));
        assert_eq!(kept[0]["name"], json!("\u{436}".repeat(60)));
        assert_eq!(kept[1]["passwordMode"], "none");
        let _ = fs::remove_dir_all(&user_data);
    }

    #[test]
    fn stored_connections_this_build_cannot_read_stay_in_the_file() {
        let user_data = env::temp_dir().join(format!("lingua-sql-kept-{}", generate_uuid_v4()));
        fs::create_dir_all(&user_data).unwrap();
        let newer = json!({ "id": "c_new", "engine": "oracle", "name": "Newer", "passwordMode": "keychain",
            "ssh": { "host": "bastion.example.com" },
            "secretIds": { "database": "db.c_new.database.k" }, "extra": { "a": [1, null] } });
        let mut with_secrets = newer.clone();
        for name in ["password", "sshPassword"] {
            with_secrets[name] = json!("typed");
        }
        with_secrets["ssh"]["passphrase"] = json!("typed");
        let odd = json!("not a record");
        let file = user_data.join(CONNECTIONS_FILE);
        let twin = json!({ "id": "c_ok", "engine": "oracle", "name": "Twin" });
        let mut listed = postgres("Listed");
        listed["id"] = json!("c_ok");
        let stored = json!({ "version": 1, "connections": [with_secrets, listed, twin, odd] });
        fs::write(&file, stored.to_string()).unwrap();
        let on_disk = || {
            let text = fs::read_to_string(&file).unwrap();
            serde_json::from_str::<Value>(&text).unwrap()["connections"]
                .as_array()
                .unwrap()
                .clone()
        };

        let svc = free_service(&user_data);
        let names = || {
            let list = svc.catalog()["connections"].clone();
            let names = list.as_array().unwrap().iter();
            names.map(|c| c["name"].clone()).collect::<Vec<_>>()
        };
        assert_eq!(names(), ["Listed"]);

        // An imported draft is stored by the same save.
        assert_eq!(svc.save(&[postgres("Added")]).unwrap()["ok"], true);
        assert_eq!(names(), ["Listed", "Added"]);
        let after_save = on_disk();
        assert_eq!(after_save.len(), 4);
        assert_eq!(after_save[2..], [newer.clone(), odd.clone()]);

        // Its id is neither listed, runnable, editable nor deletable.
        assert_eq!(
            svc.save(&[postgres("Taken"), json!("c_new")]).unwrap()["reason"],
            "not-found"
        );
        assert_eq!(svc.delete(&[json!("c_new")]).unwrap()["ok"], false);
        assert_eq!(
            svc.execute(&[json!("r"), json!("c_new"), json!("SELECT 1")])["errorMessage"],
            "Unknown connection."
        );
        assert_eq!(on_disk(), after_save);

        assert_eq!(svc.delete(&[json!("c_ok")]).unwrap()["ok"], true);
        let after_delete = on_disk();
        assert_eq!(after_delete[0]["name"], "Added");
        assert_eq!(after_delete[1..], [newer, odd]);
        let _ = fs::remove_dir_all(&user_data);
    }

    #[test]
    fn a_row_edit_closes_the_open_result_that_would_lock_it() {
        let root = env::temp_dir().join(format!("lingua-sql-edit-{}", generate_uuid_v4()));
        let user_data = root.join("userdata");
        fs::create_dir_all(&user_data).unwrap();
        let path = root.join("app.sqlite");
        rusqlite::Connection::open(&path)
            .unwrap()
            .execute_batch(
                "CREATE TABLE t (id INTEGER PRIMARY KEY, name TEXT);
                 WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM n WHERE x < 30001)
                 INSERT INTO t SELECT x, 'old' FROM n;",
            )
            .unwrap();
        let svc = free_service(&user_data);
        let draft = json!({ "engine": "sqlite", "name": "Db", "path": path, "readOnly": false, "passwordMode": "none" });
        let saved = svc.save(&[draft]).unwrap();
        let id = saved["connection"]["id"].clone();
        let options = json!({ "timeoutMs": 30000 });
        let page = svc.execute(&[
            json!("paged"),
            id.clone(),
            json!("SELECT * FROM t"),
            options.clone(),
        ]);
        assert_eq!(page["hasMore"], true, "{page}");

        let edit = json!({ "updates": [{ "key": { "id": "1" }, "values": { "name": "new" }, "original": { "name": "old" } }], "deletes": [], "inserts": [] });
        let table = json!({ "schema": "main", "name": "t" });
        assert_eq!(
            svc.apply_edits(&[id.clone(), table, edit]),
            json!({ "ok": true, "applied": 1 })
        );
        let fetched = svc.fetch(&[json!("paged"), json!(1), json!(1024)]);
        assert_eq!(fetched, closed_sql_result());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn drafts_take_the_tls_and_port_defaults_of_the_electron_app() {
        let clean = |draft: Value| {
            let out = sanitize_connection_draft(draft.as_object().unwrap()).unwrap();
            (out["ssl"]["mode"].clone(), out["port"].clone())
        };
        let neon = json!({ "engine": "neon", "name": "N", "host": "ep-a.eu.neon.tech", "port": 5432, "ssl": { "mode": "disable" } });
        assert_eq!(clean(neon), (json!("verify-full"), json!(443)));
        let postgres = json!({ "engine": "postgres", "name": "P", "host": "db.example.com" });
        assert_eq!(clean(postgres), (json!("verify-full"), json!(5432)));
        let libsql = json!({ "engine": "libsql", "name": "L", "host": "db.example.com", "ssl": { "mode": "prefer" } });
        assert_eq!(clean(libsql), (json!("verify-full"), json!(443)));
    }

    #[test]
    fn a_cancel_reaches_a_run_that_has_not_started_its_statement() {
        let root = env::temp_dir().join(format!("lingua-sql-early-{}", generate_uuid_v4()));
        let user_data = root.join("userdata");
        fs::create_dir_all(&user_data).unwrap();
        let path = root.join("app.sqlite");
        rusqlite::Connection::open(&path)
            .unwrap()
            .execute_batch("CREATE TABLE t (id)")
            .unwrap();
        let svc = free_service(&user_data);
        let draft = json!({ "engine": "sqlite", "name": "Db", "path": path, "readOnly": false, "passwordMode": "none" });
        let saved = svc.handle_invoke("sql-db:save", &[draft]).unwrap().unwrap();
        let args = |sql: &str| {
            [
                json!("early"),
                saved["connection"]["id"].clone(),
                json!(sql),
                json!({ "timeoutMs": 5000 }),
            ]
        };
        thread::scope(|scope| {
            // Holding the catalog stops the run at its connection lookup.
            let catalog = svc.saved_connections.lock().unwrap();
            let run = scope.spawn(|| svc.execute(&args("INSERT INTO t VALUES (1)")));
            let deadline = Instant::now() + Duration::from_secs(3);
            let mut cancelled = false;
            while !cancelled && Instant::now() < deadline {
                cancelled = svc.cancel(&[json!("early")])["cancelled"] == true;
            }
            drop(catalog);
            assert_eq!(run.join().unwrap()["status"], "cancelled");
        });
        assert_eq!(svc.execute(&args("SELECT * FROM t"))["rowCount"], 0);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn a_reloaded_page_ends_its_runs_and_keeps_the_sessions() {
        let root = env::temp_dir().join(format!("lingua-sql-page-{}", generate_uuid_v4()));
        let user_data = root.join("userdata");
        fs::create_dir_all(&user_data).unwrap();
        let path = root.join("app.sqlite");
        rusqlite::Connection::open(&path).unwrap();
        let svc = free_service(&user_data);
        let draft = json!({ "engine": "sqlite", "name": "Db", "path": path, "readOnly": false, "passwordMode": "none" });
        let saved = svc.handle_invoke("sql-db:save", &[draft]).unwrap().unwrap();
        let run = |sql: &str| {
            svc.execute(&[
                json!("page"),
                saved["connection"]["id"].clone(),
                json!(sql),
                json!({ "timeoutMs": 60000 }),
            ])
        };
        run("CREATE TEMP TABLE kept (x)");
        let numbers =
            "WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM n) SELECT x FROM n";
        assert_eq!(run(numbers)["hasMore"], true);
        svc.release_page();
        let fetched = svc.fetch(&[json!("page"), json!(1), json!(1024)]);
        assert_eq!(fetched["closed"], true, "{fetched}");
        assert_eq!(run("SELECT * FROM kept")["status"], "success");
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn env_import_reads_files_that_are_not_utf8() {
        let root = env::temp_dir().join(format!("lingua-sql-enc-{}", generate_uuid_v4()));
        let user_data = root.join("userdata");
        let project = root.join("project");
        fs::create_dir_all(&user_data).unwrap();
        fs::create_dir_all(&project).unwrap();
        let url = "DATABASE_URL=postgres://u@db.example.com/app\n";
        fs::write(
            project.join(".env"),
            [b"# contrase\xf1a\n", url.as_bytes()].concat(),
        )
        .unwrap();
        fs::write(project.join(".env.local"), format!("\u{feff}{url}")).unwrap();
        let sandbox = Arc::new(FsSandbox::new(&user_data));
        let (root_id, _) = sandbox.mint_root(&project);
        let svc = SqlService::new(
            user_data.clone(),
            sandbox,
            Arc::new(FixedFileDialog(root.clone())),
            free_license(&user_data),
            Arc::new(SecretVault::session_only()),
        );
        let res = svc.import_env(&[json!(root_id)]);
        assert_eq!(res["found"].as_array().unwrap().len(), 2, "{res}");
        let _ = fs::remove_dir_all(&root);
    }

    /// A dialog whose code-file picker hides everything a database needs.
    struct FixedFileDialog(PathBuf);
    impl DialogBackend for FixedFileDialog {
        fn pick_directory(&self) -> Option<PathBuf> {
            None
        }
        fn pick_file(&self) -> Option<PathBuf> {
            None
        }
        fn pick_any_file(&self) -> Option<PathBuf> {
            Some(self.0.clone())
        }
        fn save_file(&self, _default_name: &str, _default_dir: Option<&Path>) -> Option<PathBuf> {
            None
        }
        fn confirm_delete(&self, _copy: &crate::fs_ops::ConfirmDialogCopy) -> bool {
            false
        }
        fn confirm_three_way(&self, _copy: &crate::fs_ops::ThreeWayDialogCopy) -> i32 {
            0
        }
        fn confirm_yes_no(&self, _copy: &crate::fs_ops::ConfirmDialogCopy) -> i32 {
            0
        }
    }

    #[test]
    fn a_draft_may_name_a_key_inside_ssh_only_once_the_user_chose_it() {
        let user_data = env::temp_dir().join(format!("lingua-sql-key-{}", generate_uuid_v4()));
        fs::create_dir_all(&user_data).unwrap();
        let key = user_home_dir().join(".ssh").join("lingua-test-key");
        let svc = SqlService::new(
            user_data.clone(),
            Arc::new(FsSandbox::new(&user_data)),
            Arc::new(FixedFileDialog(key.clone())),
            free_license(&user_data),
            Arc::new(SecretVault::session_only()),
        );
        let mut draft = postgres("Tunnel");
        draft["ssh"] = json!({
            "host": "bastion.invalid", "port": 22, "user": "ops",
            "auth": "key", "keyPath": key.to_string_lossy(),
        });

        let tested = svc.test_connection(&[json!({ "draft": draft })]);
        assert_eq!(tested["steps"][0]["id"], "ssh", "{tested}");
        assert_eq!(tested["steps"][0]["fix"], "ssh-key", "{tested}");
        assert_eq!(svc.save(&[draft.clone()]).unwrap()["reason"], "invalid");
        assert_eq!(svc.open_adhoc(&[draft.clone()])["reason"], "invalid");

        // An import allows the key for the tunnel it listed, and for no other.
        svc.ssh_targets.offer_imported([&draft["ssh"]].into_iter());
        let mut other = draft.clone();
        other["ssh"]["host"] = json!("elsewhere.invalid");
        assert_eq!(svc.open_adhoc(&[draft.clone()])["ok"], true);
        assert_eq!(svc.open_adhoc(&[other.clone()])["reason"], "invalid");

        svc.pick_file(&[json!("ssh-key")]);
        assert_eq!(svc.save(&[other]).unwrap()["ok"], true);
        let _ = fs::remove_dir_all(&user_data);
    }

    #[test]
    fn rejects_unc_relative_and_blocked_paths_and_enforces_draft_invariants() {
        let user_data = env::temp_dir().join(format!("lingua-sql-inv-{}", generate_uuid_v4()));
        let svc = free_service(&user_data);

        let invalid_drafts = [
            // UNC path (Windows SMB/NTLM leak vector)
            json!({ "engine": "sqlite", "name": "Unc", "path": r"\\attacker.example\share\db.sqlite", "passwordMode": "none" }),
            json!({ "engine": "sqlite", "name": "MixedUnc", "path": r"/\attacker.example\share\db.sqlite", "passwordMode": "none" }),
            // Relative path
            json!({ "engine": "sqlite", "name": "Rel", "path": "relative.sqlite", "passwordMode": "none" }),
            // Blocked path
            json!({ "engine": "sqlite", "name": "Blocked", "path": user_data.join("x.sqlite"), "passwordMode": "none" }),
            // SQLite with passwordMode != none
            json!({ "engine": "sqlite", "name": "PwSqlite", "path": "/tmp/ok.sqlite", "passwordMode": "keychain" }),
            // Missing host on remote engine
            json!({ "engine": "postgres", "name": "NoHost" }),
            // Invalid Neon host
            json!({ "engine": "neon", "name": "BadNeon", "host": "evil.example.com", "port": 443, "passwordMode": "session" }),
            // Invalid D1 IDs
            json!({ "engine": "d1", "name": "BadD1", "d1": { "accountId": "../etc", "databaseId": "bad" }, "passwordMode": "session" }),
            // Invalid SSH combos
            json!({ "engine": "postgres", "name": "KeyNoPath", "host": "db.example.com", "port": 5432, "ssh": { "host": "b.example.com", "port": 22, "user": "u", "auth": "key", "secretMode": "none" } }),
            json!({ "engine": "postgres", "name": "PwNoSecret", "host": "db.example.com", "port": 5432, "ssh": { "host": "b.example.com", "port": 22, "user": "u", "auth": "password", "secretMode": "none" } }),
            json!({ "engine": "postgres", "name": "AgentWithPw", "host": "db.example.com", "port": 5432, "ssh": { "host": "b.example.com", "port": 22, "user": "u", "auth": "agent", "secretMode": "keychain" } }),
            // Unexpanded SSL path
            json!({ "engine": "postgres", "name": "BadSsl", "host": "db.example.com", "port": 5432, "ssl": { "mode": "verify-ca", "caPath": "$PROJECT_DIR$/ca.pem" } }),
        ];

        for draft in &invalid_drafts {
            let saved = svc
                .handle_invoke("sql-db:save", std::slice::from_ref(draft))
                .unwrap()
                .unwrap();
            assert_eq!(saved["ok"], false, "save should reject {draft}");
            assert_eq!(saved["reason"], "invalid", "save reason for {draft}");

            let adhoc = svc
                .handle_invoke("sql-db:open-adhoc", std::slice::from_ref(draft))
                .unwrap()
                .unwrap();
            assert_eq!(adhoc["ok"], false, "open-adhoc should reject {draft}");

            let tested = svc
                .handle_invoke("sql-db:test", &[json!({ "draft": draft })])
                .unwrap()
                .unwrap();
            assert_eq!(tested["ok"], false, "test should reject {draft}");
        }

        let _ = fs::remove_dir_all(&user_data);
    }

    #[test]
    fn import_file_allows_temp_dir_on_macos_through_dialog() {
        let root = env::temp_dir().join(format!("lingua-sql-imp-{}", generate_uuid_v4()));
        let user_data = root.join("userdata");
        fs::create_dir_all(&user_data).unwrap();
        let export_file = root.join("export.json");
        let payload = json!({
            "format": LINGUA_EXPORT_FORMAT,
            "version": 1,
            "connections": [{
                "name": "TmpPG",
                "engine": "postgres",
                "host": "pg.example.com",
                "port": 5432,
                "readOnly": true,
                "passwordMode": "none"
            }]
        });
        fs::write(&export_file, serde_json::to_string(&payload).unwrap()).unwrap();

        let svc = SqlService::new(
            user_data.clone(),
            Arc::new(FsSandbox::new(&user_data)),
            Arc::new(FixedFileDialog(export_file)),
            free_license(&user_data),
            Arc::new(SecretVault::session_only()),
        );
        let res = svc
            .handle_invoke("sql-db:import-file", &[json!("lingua")])
            .unwrap()
            .unwrap();
        assert!(res.get("error").is_none(), "{res}");
        assert_eq!(res["found"].as_array().unwrap().len(), 1, "{res}");
        assert_eq!(svc.pick_file(&[json!("sqlite")])["canceled"], false);

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn a_long_non_latin_name_can_confirm_a_row_edit() {
        let root = env::temp_dir().join(format!("lingua-wide-name-{}", generate_uuid_v4()));
        let user_data = root.join("userdata");
        fs::create_dir_all(&user_data).unwrap();
        let svc = free_service(&user_data);
        let (name, table) = ("\u{6f22}".repeat(80), "\u{8868}".repeat(200));
        let db = root.join("app.sqlite");
        rusqlite::Connection::open(&db)
            .unwrap()
            .execute_batch(&format!(
                "CREATE TABLE \"{table}\" (id INTEGER PRIMARY KEY)"
            ))
            .unwrap();
        let saved = svc
            .handle_invoke(
                "sql-db:save",
                &[json!({
                    "engine": "sqlite", "name": name, "path": db, "confirmWrites": true,
                    "readOnly": false, "passwordMode": "none"
                })],
            )
            .unwrap()
            .unwrap();
        assert_eq!(saved["ok"], true, "{saved}");
        let edited = svc
            .handle_invoke(
                "sql-db:apply-edits",
                &[
                    saved["connection"]["id"].clone(),
                    json!({ "schema": "main", "name": table }),
                    json!({ "updates": [], "deletes": [], "inserts": [{ "values": { "id": "1" } }] }),
                    json!(name),
                ],
            )
            .unwrap()
            .unwrap();
        assert_eq!(edited["ok"], true, "{edited}");
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn missing_parent_dir_reports_file_missing_and_apply_edits_introspect_err_reports_failed() {
        let root = env::temp_dir().join(format!("lingua-sql-miss-{}", generate_uuid_v4()));
        let user_data = root.join("userdata");
        fs::create_dir_all(&user_data).unwrap();
        let svc = free_service(&user_data);

        let missing_db = root.join("does-not-exist").join("app.sqlite");
        let saved = svc
            .handle_invoke(
                "sql-db:save",
                &[json!({
                    "engine": "sqlite",
                    "name": "Missing",
                    "path": missing_db,
                    "readOnly": false,
                    "passwordMode": "none"
                })],
            )
            .unwrap()
            .unwrap();
        assert_eq!(saved["ok"], true, "{saved}");
        let id = saved["connection"]["id"].clone();

        let tested = svc
            .handle_invoke("sql-db:test", &[json!({ "connectionId": id })])
            .unwrap()
            .unwrap();
        assert_eq!(tested["ok"], false, "{tested}");
        assert_eq!(tested["steps"][0]["fix"], "file-missing", "{tested}");

        let executed = svc
            .handle_invoke(
                "sql-db:execute",
                &[
                    json!("m1"),
                    id.clone(),
                    json!("SELECT 1"),
                    json!({ "timeoutMs": 5000 }),
                ],
            )
            .unwrap()
            .unwrap();
        assert_eq!(executed["status"], "connection-failed", "{executed}");
        assert_eq!(executed["fix"], "file-missing", "{executed}");

        let edited = svc
            .handle_invoke(
                "sql-db:apply-edits",
                &[
                    id,
                    json!({ "schema": "main", "name": "notes" }),
                    json!({
                        "updates": [{ "key": { "id": "1" }, "values": { "body": "x" } }],
                        "deletes": [],
                        "inserts": []
                    }),
                ],
            )
            .unwrap()
            .unwrap();
        assert_eq!(edited["ok"], false, "{edited}");
        assert_eq!(edited["reason"], "failed", "{edited}");

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn postgres_executes_tests_introspects_estimates_edits_and_recovers_passwords() {
        let (addr, cancel_rx, server) = crate::sql_postgres::tests::spawn_mock_pg(
            crate::sql_postgres::tests::MockAuth::Scram("s3cr3t".to_string()),
        );
        let root = env::temp_dir().join(format!("lingua-sql-pg-e2e-{}", generate_uuid_v4()));
        let user_data = root.join("userdata");
        fs::create_dir_all(&user_data).unwrap();
        let svc = free_service(&user_data);

        let saved = svc
            .handle_invoke(
                "sql-db:save",
                &[json!({
                    "engine": "postgres",
                    "name": "Local PG",
                    "host": "localhost",
                    "port": addr.port(),
                    "database": "app",
                    "user": "postgres",
                    "ssl": { "mode": "prefer" },
                    "readOnly": false,
                    "allowPrivateHost": true,
                    "passwordMode": "session"
                })],
            )
            .unwrap()
            .unwrap();
        assert_eq!(saved["ok"], true, "{saved}");
        let id = saved["connection"]["id"].clone();

        // Wrong session password clears itself and requests a fresh password.
        svc.handle_invoke(
            "sql-db:session-password",
            &[id.clone(), json!("wrong"), json!("database")],
        )
        .unwrap()
        .unwrap();
        let bad_test = svc
            .handle_invoke("sql-db:test", &[json!({ "connectionId": id })])
            .unwrap()
            .unwrap();
        assert_eq!(bad_test["ok"], false, "{bad_test}");
        assert_eq!(bad_test["steps"][2]["fix"], "password-needed", "{bad_test}");

        // Valid session password succeeds with prefer -> plain fallback and server version.
        svc.handle_invoke(
            "sql-db:session-password",
            &[id.clone(), json!("s3cr3t"), json!("database")],
        )
        .unwrap()
        .unwrap();
        let ok_test = svc
            .handle_invoke("sql-db:test", &[json!({ "connectionId": id })])
            .unwrap()
            .unwrap();
        assert_eq!(ok_test["ok"], true, "{ok_test}");
        assert_eq!(ok_test["serverVersion"], "PostgreSQL 16.4");
        // The name can also mean ::1, where nobody listens.
        let connected = format!("127.0.0.1:{}", addr.port());
        assert_eq!(ok_test["steps"][2]["detail"], connected, "{ok_test}");

        // Execute returns typed columns and rows.
        let run = svc
            .handle_invoke(
                "sql-db:execute",
                &[
                    json!("pg-run-1"),
                    id.clone(),
                    json!("SELECT id, active, raw FROM items"),
                    json!({ "timeoutMs": 5000 }),
                ],
            )
            .unwrap()
            .unwrap();
        assert_eq!(run["status"], "success", "{run}");
        assert_eq!(run["rows"][0]["id"], 42);
        assert_eq!(run["rows"][0]["active"], true);
        assert_eq!(run["rows"][0]["raw"], "iVA=");
        assert_eq!(run["columns"][2]["type"], "BLOB");

        // Estimate parses EXPLAIN (FORMAT JSON).
        let est = svc
            .handle_invoke("sql-db:estimate", &[id.clone(), json!("DELETE FROM items")])
            .unwrap()
            .unwrap();
        assert_eq!(est, json!(77));

        // Introspect reads schemas through shared pg_catalog queries.
        let schemas = svc
            .handle_invoke(
                "sql-db:introspect",
                &[id.clone(), json!({ "level": "schemas" })],
            )
            .unwrap()
            .unwrap();
        assert_eq!(schemas["schemas"][0]["name"], "public");

        // Row edits apply cleanly and report conflicts on stale rows.
        let ok_edit = svc
            .handle_invoke(
                "sql-db:apply-edits",
                &[
                    id.clone(),
                    json!({ "schema": "public", "name": "items" }),
                    json!({
                        "updates": [{
                            "key": { "id": "42" },
                            "values": { "title": "updated" },
                            "original": { "title": "old" }
                        }],
                        "deletes": [],
                        "inserts": []
                    }),
                ],
            )
            .unwrap()
            .unwrap();
        assert_eq!(ok_edit["ok"], true, "{ok_edit}");
        assert_eq!(ok_edit["applied"], 1);

        let conflict_edit = svc
            .handle_invoke(
                "sql-db:apply-edits",
                &[
                    id.clone(),
                    json!({ "schema": "public", "name": "items" }),
                    json!({
                        "updates": [{
                            "key": { "id": "42" },
                            "values": { "title": "stale" },
                            "original": { "title": "old" }
                        }],
                        "deletes": [],
                        "inserts": []
                    }),
                ],
            )
            .unwrap()
            .unwrap();
        assert_eq!(conflict_edit["ok"], false, "{conflict_edit}");
        assert_eq!(conflict_edit["edit"]["kind"], "conflict");

        svc.stop_all();
        drop(cancel_rx);
        crate::sql_postgres::tests::shutdown_mock_pg(addr);
        server.join().unwrap();
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn mysql_and_sqlserver_execute_test_introspect_estimate_edit_and_recover_passwords() {
        let root = env::temp_dir().join(format!("lingua-sql-mys-ms-{}", generate_uuid_v4()));
        let user_data = root.join("userdata");
        fs::create_dir_all(&user_data).unwrap();
        let svc = free_service(&user_data);

        // --- MySQL end-to-end ---
        let (my_addr, my_kill_rx, my_stop, my_srv) =
            crate::sql_mysql::tests::spawn_mock_mysql("my-secret", "mysql_native_password");
        let my_saved = svc
            .handle_invoke(
                "sql-db:save",
                &[json!({
                    "engine": "mysql",
                    "name": "Local MySQL",
                    "host": "127.0.0.1",
                    "port": my_addr.port(),
                    "database": "shop",
                    "user": "root",
                    "ssl": { "mode": "prefer" },
                    "readOnly": false,
                    "allowPrivateHost": true,
                    "passwordMode": "session"
                })],
            )
            .unwrap()
            .unwrap();
        let my_id = my_saved["connection"]["id"].clone();

        svc.handle_invoke(
            "sql-db:session-password",
            &[my_id.clone(), json!("bad-pw"), json!("database")],
        )
        .unwrap()
        .unwrap();
        let my_bad = svc
            .handle_invoke("sql-db:test", &[json!({ "connectionId": my_id })])
            .unwrap()
            .unwrap();
        assert_eq!(my_bad["ok"], false, "{my_bad}");
        assert_eq!(my_bad["steps"][2]["fix"], "password-needed", "{my_bad}");

        svc.handle_invoke(
            "sql-db:session-password",
            &[my_id.clone(), json!("my-secret"), json!("database")],
        )
        .unwrap()
        .unwrap();
        let my_ok = svc
            .handle_invoke("sql-db:test", &[json!({ "connectionId": my_id })])
            .unwrap()
            .unwrap();
        assert_eq!(my_ok["ok"], true, "{my_ok}");
        assert_eq!(my_ok["serverVersion"], "MySQL 8.4.3");

        let my_run = svc
            .handle_invoke(
                "sql-db:execute",
                &[
                    json!("my-run-1"),
                    my_id.clone(),
                    json!("SELECT id, total, raw FROM orders"),
                    json!({ "timeoutMs": 5000 }),
                ],
            )
            .unwrap()
            .unwrap();
        assert_eq!(my_run["status"], "success", "{my_run}");
        assert_eq!(my_run["rows"][0]["id"], 7);
        assert_eq!(my_run["rows"][0]["total"], "49.95");
        assert_eq!(my_run["rows"][0]["raw"], "AQI=");

        let my_est = svc
            .handle_invoke(
                "sql-db:estimate",
                &[my_id.clone(), json!("DELETE FROM orders")],
            )
            .unwrap()
            .unwrap();
        assert_eq!(my_est, json!(115));

        let my_schemas = svc
            .handle_invoke(
                "sql-db:introspect",
                &[my_id.clone(), json!({ "level": "schemas" })],
            )
            .unwrap()
            .unwrap();
        assert_eq!(my_schemas["schemas"][0]["name"], "shop");

        let my_edit = svc
            .handle_invoke(
                "sql-db:apply-edits",
                &[
                    my_id.clone(),
                    json!({ "schema": "shop", "name": "orders" }),
                    json!({
                        "updates": [{
                            "key": { "id": "7" },
                            "values": { "status": "shipped" },
                            "original": { "status": "pending" }
                        }],
                        "deletes": [],
                        "inserts": []
                    }),
                ],
            )
            .unwrap()
            .unwrap();
        assert_eq!(my_edit["ok"], true, "{my_edit}");
        assert_eq!(my_edit["applied"], 1);

        // --- SQL Server end-to-end ---
        let (ms_addr, ms_srv) = crate::sql_mssql::tests::spawn_mock_mssql("SqlPass!9");
        let ms_saved = svc
            .handle_invoke(
                "sql-db:save",
                &[json!({
                    "engine": "sqlserver",
                    "name": "Local SQL Server",
                    "host": "127.0.0.1",
                    "port": ms_addr.port(),
                    "database": "app",
                    "user": "sa",
                    "ssl": { "mode": "prefer" },
                    "readOnly": false,
                    "allowPrivateHost": true,
                    "passwordMode": "session"
                })],
            )
            .unwrap()
            .unwrap();
        let ms_id = ms_saved["connection"]["id"].clone();

        svc.handle_invoke(
            "sql-db:session-password",
            &[ms_id.clone(), json!("nope"), json!("database")],
        )
        .unwrap()
        .unwrap();
        let ms_bad = svc
            .handle_invoke("sql-db:test", &[json!({ "connectionId": ms_id })])
            .unwrap()
            .unwrap();
        assert_eq!(ms_bad["ok"], false, "{ms_bad}");
        assert_eq!(ms_bad["steps"][2]["fix"], "password-needed", "{ms_bad}");

        svc.handle_invoke(
            "sql-db:session-password",
            &[ms_id.clone(), json!("SqlPass!9"), json!("database")],
        )
        .unwrap()
        .unwrap();
        let ms_ok = svc
            .handle_invoke("sql-db:test", &[json!({ "connectionId": ms_id })])
            .unwrap()
            .unwrap();
        assert_eq!(ms_ok["ok"], true, "{ms_ok}");
        assert_eq!(ms_ok["serverVersion"], "SQL Server 16.0.4150.1");

        let ms_run = svc
            .handle_invoke(
                "sql-db:execute",
                &[
                    json!("ms-run-1"),
                    ms_id.clone(),
                    json!("SELECT id, amount, paid FROM dbo.orders"),
                    json!({ "timeoutMs": 5000 }),
                ],
            )
            .unwrap()
            .unwrap();
        assert_eq!(ms_run["status"], "success", "{ms_run}");
        assert_eq!(ms_run["rows"][0]["id"], 42);
        assert_eq!(ms_run["rows"][0]["amount"], "199.50");
        assert_eq!(ms_run["rows"][0]["paid"], true);

        let ms_est = svc
            .handle_invoke(
                "sql-db:estimate",
                &[ms_id.clone(), json!("DELETE FROM dbo.orders")],
            )
            .unwrap()
            .unwrap();
        assert_eq!(ms_est, json!(64));

        let ms_schemas = svc
            .handle_invoke(
                "sql-db:introspect",
                &[ms_id.clone(), json!({ "level": "schemas" })],
            )
            .unwrap()
            .unwrap();
        assert_eq!(ms_schemas["schemas"][0]["name"], "dbo");

        let ms_edit = svc
            .handle_invoke(
                "sql-db:apply-edits",
                &[
                    ms_id.clone(),
                    json!({ "schema": "dbo", "name": "orders" }),
                    json!({
                        "updates": [{
                            "key": { "id": "42" },
                            "values": { "status": "paid" },
                            "original": { "status": "open" }
                        }],
                        "deletes": [],
                        "inserts": []
                    }),
                ],
            )
            .unwrap()
            .unwrap();
        assert_eq!(ms_edit["ok"], true, "{ms_edit}");
        assert_eq!(ms_edit["applied"], 1);

        svc.stop_all();
        drop(my_kill_rx);
        crate::sql_mysql::tests::shutdown_mock_mysql(my_addr, &my_stop);
        crate::sql_mssql::tests::shutdown_mock_mssql(ms_addr);
        my_srv.join().unwrap();
        ms_srv.join().unwrap();
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn estimate_blocks_non_estimable_sql_and_save_execute_reject_nul_bytes() {
        let root = env::temp_dir().join(format!("lingua-sql-guard-{}", generate_uuid_v4()));
        let user_data = root.join("userdata");
        fs::create_dir_all(&user_data).unwrap();
        let svc = free_service(&user_data);

        // Listener that records whether any TCP connection arrives.
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let _ = listener.set_nonblocking(true);

        // Save rejects embedded NUL bytes in user and database.
        for field in ["user", "database"] {
            let mut draft = json!({
                "engine": "postgres",
                "name": "Bad NUL",
                "host": "127.0.0.1",
                "port": port,
                "ssl": { "mode": "disable" },
                "allowPrivateHost": true,
                "passwordMode": "none"
            });
            draft[field] = json!("alice\0options");
            let saved = svc.handle_invoke("sql-db:save", &[draft]).unwrap().unwrap();
            assert_eq!(
                saved["ok"], false,
                "expected save rejection for {field}: {saved}"
            );
        }

        // Valid MySQL connection pointing at the non-connecting listener.
        let saved = svc
            .handle_invoke(
                "sql-db:save",
                &[json!({
                    "engine": "mysql",
                    "name": "Guard MySQL",
                    "host": "127.0.0.1",
                    "port": port,
                    "database": "shop",
                    "user": "app",
                    "ssl": { "mode": "disable" },
                    "readOnly": true,
                    "allowPrivateHost": true,
                    "passwordMode": "none"
                })],
            )
            .unwrap()
            .unwrap();
        let id = saved["connection"]["id"].clone();

        for bad_sql in [
            "ANALYZE DELETE FROM orders",
            "/*!80018 ANALYZE*/ DELETE FROM orders",
            "/* comment */ DELETE FROM orders",
            "DELETE FROM a; DELETE FROM b",
        ] {
            let est = svc
                .handle_invoke("sql-db:estimate", &[id.clone(), json!(bad_sql)])
                .unwrap()
                .unwrap();
            assert_eq!(est, Value::Null, "expected null estimate for {bad_sql:?}");
        }
        assert!(
            matches!(listener.accept(), Err(ref e) if e.kind() == std::io::ErrorKind::WouldBlock),
            "estimate must not contact server for non-estimable SQL"
        );

        let nul_run = svc
            .handle_invoke(
                "sql-db:execute",
                &[
                    json!("nul-run"),
                    id.clone(),
                    json!("SELECT 1\0; DROP TABLE orders"),
                    json!({ "timeoutMs": 5000 }),
                ],
            )
            .unwrap()
            .unwrap();
        assert_eq!(nul_run["status"], "sql-error", "{nul_run}");
        assert!(
            nul_run["errorMessage"]
                .as_str()
                .unwrap_or("")
                .contains("NUL"),
            "{nul_run}"
        );

        svc.stop_all();
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn estimate_returns_null_when_mysql_editor_context_diverges() {
        use std::io::{Read, Write};
        let root = env::temp_dir().join(format!("lingua-sql-ctx-{}", generate_uuid_v4()));
        let user_data = root.join("userdata");
        fs::create_dir_all(&user_data).unwrap();
        let svc = free_service(&user_data);

        // Minimal MySQL server reporting db = "shop" on the first session (editor)
        // and db = "prod" on the fresh estimate connection.
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let srv = thread::spawn(move || {
            let mut handles = Vec::new();
            for (idx, db_name) in ["shop", "prod"].into_iter().enumerate() {
                let (mut s, _) = listener.accept().unwrap();
                handles.push(thread::spawn(move || {
                    let mut hs = vec![10u8];
                    hs.extend_from_slice(b"8.0.36\0");
                    hs.extend_from_slice(&((idx + 1) as u32).to_le_bytes());
                    hs.extend_from_slice(b"12345678\0");
                    let caps: u32 = 0x0108_a201;
                    hs.extend_from_slice(&(caps as u16).to_le_bytes());
                    hs.push(45);
                    hs.extend_from_slice(&2_u16.to_le_bytes());
                    hs.extend_from_slice(&((caps >> 16) as u16).to_le_bytes());
                    hs.push(21);
                    hs.extend_from_slice(&[0u8; 10]);
                    hs.extend_from_slice(b"123456789012\0mysql_native_password\0");
                    let write_pkt = |sock: &mut std::net::TcpStream, seq: u8, payload: &[u8]| {
                        let len = payload.len();
                        sock.write_all(&[
                            (len & 0xff) as u8,
                            ((len >> 8) & 0xff) as u8,
                            ((len >> 16) & 0xff) as u8,
                            seq,
                        ])
                        .unwrap();
                        sock.write_all(payload).unwrap();
                        sock.flush().unwrap();
                    };
                    let read_pkt = |sock: &mut std::net::TcpStream| -> Option<Vec<u8>> {
                        let mut hdr = [0u8; 4];
                        sock.read_exact(&mut hdr).ok()?;
                        let len = usize::from(hdr[0])
                            | (usize::from(hdr[1]) << 8)
                            | (usize::from(hdr[2]) << 16);
                        let mut buf = vec![0u8; len];
                        if len > 0 {
                            sock.read_exact(&mut buf).ok()?;
                        }
                        Some(buf)
                    };
                    write_pkt(&mut s, 0, &hs);
                    let _ = read_pkt(&mut s); // HandshakeResponse41
                    write_pkt(&mut s, 2, &[0x00, 0x00, 0x00, 0x02, 0x00, 0x00, 0x00]);
                    if idx == 0 {
                        // Editor runs CREATE TEMPORARY TABLE
                        let _ = read_pkt(&mut s);
                        write_pkt(&mut s, 1, &[0x00, 0x00, 0x00, 0x02, 0x00, 0x00, 0x00]);
                    } else {
                        // Estimate session connects read-only and sets transaction read-only first.
                        let _ = read_pkt(&mut s);
                        write_pkt(&mut s, 1, &[0x00, 0x00, 0x00, 0x02, 0x00, 0x00, 0x00]);
                    }
                    // Both sessions answer SELECT DATABASE() AS db
                    let Some(cmd) = read_pkt(&mut s) else {
                        return;
                    };
                    assert!(
                        String::from_utf8_lossy(&cmd[1..])
                            .to_ascii_uppercase()
                            .contains("DATABASE()"),
                        "unexpected query on conn {idx}: {}",
                        String::from_utf8_lossy(&cmd[1..])
                    );
                    write_pkt(&mut s, 1, &[1]);
                    let mut col = Vec::new();
                    for part in [b"def".as_slice(), b"db", b"t", b"t", b"db", b"db"] {
                        col.push(part.len() as u8);
                        col.extend_from_slice(part);
                    }
                    col.extend_from_slice(&[0x0c, 45, 0, 64, 0, 0, 0, 0xfd, 0, 0, 0, 0, 0]);
                    write_pkt(&mut s, 2, &col);
                    let mut row = vec![db_name.len() as u8];
                    row.extend_from_slice(db_name.as_bytes());
                    write_pkt(&mut s, 3, &row);
                    write_pkt(&mut s, 4, &[0xfe, 0, 0, 2, 0, 0, 0]);
                    let _ = read_pkt(&mut s); // COM_QUIT on close/stop
                }));
            }
            for h in handles {
                h.join().unwrap();
            }
        });

        let saved = svc
            .handle_invoke(
                "sql-db:save",
                &[json!({
                    "engine": "mysql",
                    "name": "Ctx MySQL",
                    "host": "127.0.0.1",
                    "port": addr.port(),
                    "database": "prod",
                    "user": "app",
                    "ssl": { "mode": "disable" },
                    "readOnly": false,
                    "allowPrivateHost": true,
                    "passwordMode": "none"
                })],
            )
            .unwrap()
            .unwrap();
        let id = saved["connection"]["id"].clone();

        let exec_res = svc
            .handle_invoke(
                "sql-db:execute",
                &[
                    json!("ctx-1"),
                    id.clone(),
                    json!("CREATE TEMPORARY TABLE tmp_x (id INT)"),
                    json!({ "timeoutMs": 5000 }),
                ],
            )
            .unwrap()
            .unwrap();
        assert_eq!(exec_res["status"], "success", "{exec_res}");
        let est = svc
            .handle_invoke(
                "sql-db:estimate",
                &[id.clone(), json!("DELETE FROM orders")],
            )
            .unwrap()
            .unwrap();
        assert_eq!(est, Value::Null, "diverged nameContext must return null");

        svc.stop_all();
        srv.join().unwrap();
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn ssh_tunnel_postgres_trust_host_key_execute_introspect_and_password_recovery() {
        let (pg_addr, _cancel_rx, pg_server) = crate::sql_postgres::tests::spawn_mock_pg(
            crate::sql_postgres::tests::MockAuth::Scram("db-secret".to_string()),
        );
        let ssh_srv = crate::sql_ssh::tests::MockSshServer::spawn(
            crate::sql_ssh::tests::MockSshAuth::Password("ssh-secret".to_string()),
        );
        let root = env::temp_dir().join(format!("lingua-sql-ssh-pg-{}", generate_uuid_v4()));
        let user_data = root.join("userdata");
        fs::create_dir_all(&user_data).unwrap();
        let svc = free_service(&user_data);

        let saved = svc
            .handle_invoke(
                "sql-db:save",
                &[
                    json!({
                        "engine": "postgres",
                        "name": "SSH PG",
                        "host": "127.0.0.1",
                        "port": pg_addr.port(),
                        "database": "app",
                        "user": "postgres",
                        "ssl": { "mode": "disable" },
                        "readOnly": false,
                        "allowPrivateHost": true,
                        "passwordMode": "session",
                        "ssh": {
                            "host": "127.0.0.1",
                            "port": ssh_srv.addr.port(),
                            "user": "bastion",
                            "auth": "password",
                            "secretMode": "session"
                        }
                    }),
                    Value::Null,
                    json!("db-secret"),
                    json!("wrong-ssh"),
                ],
            )
            .unwrap()
            .unwrap();
        assert_eq!(saved["ok"], true, "{saved}");
        let id = saved["connection"]["id"].clone();

        // 1. Unknown host key returns ssh-host-unknown with hostKey metadata.
        let unknown = svc
            .handle_invoke("sql-db:test", &[json!({ "connectionId": id })])
            .unwrap()
            .unwrap();
        assert_eq!(unknown["ok"], false, "{unknown}");
        let failed_step = &unknown["steps"][0];
        assert_eq!(failed_step["id"], "ssh", "{unknown}");
        assert_eq!(failed_step["fix"], "ssh-host-unknown", "{unknown}");
        assert_eq!(
            failed_step["hostKey"]["fingerprint"],
            json!(ssh_srv.host_fingerprint),
            "{unknown}"
        );

        // 2. Forged fingerprint is rejected; presented fingerprint is trusted and persisted.
        let forged = svc
            .handle_invoke(
                "sql-db:trust-host-key",
                &[
                    json!("127.0.0.1"),
                    json!(ssh_srv.addr.port()),
                    json!("SHA256:forged00000000000000000000000000000000000000"),
                ],
            )
            .unwrap()
            .unwrap();
        assert_eq!(forged["ok"], false, "{forged}");

        let trusted = svc
            .handle_invoke(
                "sql-db:trust-host-key",
                &[
                    json!("127.0.0.1"),
                    json!(ssh_srv.addr.port()),
                    json!(ssh_srv.host_fingerprint),
                ],
            )
            .unwrap()
            .unwrap();
        assert_eq!(trusted["ok"], true, "{trusted}");
        assert!(user_data.join("sql-ssh-host-keys.json").exists());

        // 3. Wrong SSH session password clears itself and surfaces ssh-password-needed.
        let bad_pw = svc
            .handle_invoke("sql-db:test", &[json!({ "connectionId": id })])
            .unwrap()
            .unwrap();
        assert_eq!(bad_pw["ok"], false, "{bad_pw}");
        assert_eq!(bad_pw["steps"][0]["fix"], "ssh-password-needed", "{bad_pw}");

        // 4. Supplying the right SSH password makes test, execute, and introspect succeed.
        svc.handle_invoke(
            "sql-db:session-password",
            &[id.clone(), json!("ssh-secret"), json!("ssh")],
        )
        .unwrap()
        .unwrap();

        let ok_test = svc
            .handle_invoke("sql-db:test", &[json!({ "connectionId": id })])
            .unwrap()
            .unwrap();
        assert_eq!(ok_test["ok"], true, "{ok_test}");
        assert_eq!(ok_test["serverVersion"], "PostgreSQL 16.4");
        assert!(
            ok_test["steps"]
                .as_array()
                .unwrap()
                .iter()
                .any(|s| s["id"] == "ssh" && s["status"] == "ok"),
            "{ok_test}"
        );

        let run = svc
            .handle_invoke(
                "sql-db:execute",
                &[
                    json!("ssh-pg-1"),
                    id.clone(),
                    json!("SELECT id, active, raw FROM items"),
                    json!({ "timeoutMs": 5000 }),
                ],
            )
            .unwrap()
            .unwrap();
        assert_eq!(run["status"], "success", "{run}");
        assert_eq!(run["rows"][0]["id"], 42);
        assert_eq!(run["rows"][0]["active"], true);

        let est = svc
            .handle_invoke("sql-db:estimate", &[id.clone(), json!("DELETE FROM items")])
            .unwrap()
            .unwrap();
        assert_eq!(est, json!(77));

        let schemas = svc
            .handle_invoke(
                "sql-db:introspect",
                &[id.clone(), json!({ "level": "schemas" })],
            )
            .unwrap()
            .unwrap();
        assert!(
            schemas["schemas"]
                .as_array()
                .is_some_and(|arr| !arr.is_empty()),
            "{schemas}"
        );

        svc.stop_all();
        drop(ssh_srv);
        let _ = std::net::TcpStream::connect(pg_addr);
        drop(pg_server);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn only_a_refused_ssh_secret_is_asked_again() {
        let server = crate::sql_ssh::tests::MockSshServer::spawn(
            crate::sql_ssh::tests::MockSshAuth::Password("right".into()),
        );
        let root = env::temp_dir().join(format!("lingua-sql-ssh-ask-{}", generate_uuid_v4()));
        let svc = free_service(&root.join("userdata"));
        let mut draft = postgres("Ask");
        draft["passwordMode"] = json!("keychain");
        draft["ssh"] = json!({
            "host": "127.0.0.1", "port": server.addr.port(), "user": "ops",
            "auth": "password", "secretMode": "keychain",
        });
        let open = |draft: &Value| {
            svc.open_adhoc(&[draft.clone(), Value::Null, json!("typed")])["connection"]["id"]
                .clone()
        };
        let fix = |id: &Value| {
            let tested = svc.test_connection(&[json!({ "connectionId": id })]);
            tested["steps"].as_array().unwrap().last().unwrap()["fix"].clone()
        };
        let kept = |id: &Value| {
            let secrets = svc.session_secrets.lock().unwrap();
            secrets.get(id.as_str().unwrap()).is_some()
        };

        // Opened without saving, a connection with a wrong password still gets to ask for it.
        let wrong = open(&draft);
        let opened = svc
            .lookup_target(&json!({ "connectionId": wrong }))
            .unwrap();
        assert_eq!(opened["passwordMode"], "session");
        assert_eq!(fix(&wrong), "ssh-host-unknown");
        assert!(
            svc.ssh_targets
                .trust("127.0.0.1", server.addr.port(), &server.host_fingerprint)
        );
        assert_eq!(fix(&wrong), "ssh-password-needed");
        assert!(!kept(&wrong));

        // A key file that is gone says nothing about its passphrase.
        draft["ssh"]["auth"] = json!("key");
        draft["ssh"]["keyPath"] = json!(root.join("gone").to_string_lossy());
        let moved = open(&draft);
        assert_eq!(fix(&moved), "ssh-key");
        assert!(kept(&moved));
        fs::write(root.join("gone"), "not a key").unwrap();
        assert_eq!(fix(&moved), "ssh-password-needed");

        // A sign-in that fails late leaves the secret typed since.
        let retyped = open(&draft);
        let conn = svc
            .lookup_target(&json!({ "connectionId": retyped }))
            .unwrap();
        let mut late = SqlDriverError::connect("ssh", "ssh-auth", "refused");
        svc.handle_ssh_error(&conn, true, Some("older"), &mut late);
        assert!(kept(&retyped));
        svc.stop_all();
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn ssh_tunnel_clickhouse_http_test_and_execute() {
        let (ch_addr, ch_server) = spawn_mock_http(|_path, _headers, body| {
            if body.contains("version()") {
                (200, Vec::new(), "{\"v\":\"24.8.1\"}\n".to_string())
            } else {
                (
                    200,
                    Vec::new(),
                    "[\"n\"]\n[\"Int64\"]\n[\"42\"]\n".to_string(),
                )
            }
        });
        let ssh_srv = crate::sql_ssh::tests::MockSshServer::spawn(
            crate::sql_ssh::tests::MockSshAuth::Password("ch-ssh-pw".to_string()),
        );
        let root = env::temp_dir().join(format!("lingua-sql-ssh-ch-{}", generate_uuid_v4()));
        let user_data = root.join("userdata");
        fs::create_dir_all(&user_data).unwrap();
        let svc = free_service(&user_data);

        let saved = svc
            .handle_invoke(
                "sql-db:save",
                &[
                    json!({
                        "engine": "clickhouse",
                        "name": "SSH CH",
                        "host": "127.0.0.1",
                        "port": ch_addr.port(),
                        "user": "default",
                        "ssl": { "mode": "disable" },
                        "readOnly": true,
                        "allowPrivateHost": true,
                        "passwordMode": "none",
                        "ssh": {
                            "host": "127.0.0.1",
                            "port": ssh_srv.addr.port(),
                            "user": "bastion",
                            "auth": "password",
                            "secretMode": "session"
                        }
                    }),
                    Value::Null,
                    Value::Null,
                    json!("ch-ssh-pw"),
                ],
            )
            .unwrap()
            .unwrap();
        assert_eq!(saved["ok"], true, "{saved}");
        let id = saved["connection"]["id"].clone();

        // Trigger unknown-host-key flow and trust the bastion key.
        let unknown = svc
            .handle_invoke("sql-db:test", &[json!({ "connectionId": id })])
            .unwrap()
            .unwrap();
        assert_eq!(unknown["steps"][0]["fix"], "ssh-host-unknown", "{unknown}");
        let trusted = svc
            .handle_invoke(
                "sql-db:trust-host-key",
                &[
                    json!("127.0.0.1"),
                    json!(ssh_srv.addr.port()),
                    json!(ssh_srv.host_fingerprint),
                ],
            )
            .unwrap()
            .unwrap();
        assert_eq!(trusted["ok"], true);

        let ok_test = svc
            .handle_invoke("sql-db:test", &[json!({ "connectionId": id })])
            .unwrap()
            .unwrap();
        assert_eq!(ok_test["ok"], true, "{ok_test}");
        assert!(
            ok_test["serverVersion"]
                .as_str()
                .unwrap_or("")
                .contains("24.8.1"),
            "{ok_test}"
        );
        assert!(
            ok_test["steps"]
                .as_array()
                .unwrap()
                .iter()
                .any(|s| s["id"] == "ssh" && s["status"] == "ok"),
            "{ok_test}"
        );

        let run = svc
            .handle_invoke(
                "sql-db:execute",
                &[
                    json!("ssh-ch-1"),
                    id.clone(),
                    json!("SELECT 42 AS n"),
                    json!({ "timeoutMs": 5000 }),
                ],
            )
            .unwrap()
            .unwrap();
        assert_eq!(run["status"], "success", "{run}");
        assert_eq!(run["rows"][0]["n"], "42");

        svc.stop_all();
        drop(ssh_srv);
        shutdown_mock(ch_addr);
        ch_server.join().unwrap();
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn ssh_tunnel_policy_blocks_private_bastion_and_protected_key_folder() {
        let root = env::temp_dir().join(format!("lingua-sql-ssh-pol-{}", generate_uuid_v4()));
        let user_data = root.join("userdata");
        fs::create_dir_all(&user_data).unwrap();
        let svc = free_service(&user_data);

        // Private bastion blocked when allowPrivateHost is false.
        let private_draft = json!({
            "engine": "postgres",
            "name": "Private SSH",
            "host": "db.internal",
            "port": 5432,
            "ssl": { "mode": "disable" },
            "allowPrivateHost": false,
            "passwordMode": "none",
            "ssh": {
                "host": "127.0.0.1",
                "port": 22,
                "user": "ops",
                "auth": "agent",
                "secretMode": "none"
            }
        });
        let blocked = svc
            .handle_invoke("sql-db:test", &[json!({ "draft": private_draft })])
            .unwrap()
            .unwrap();
        assert_eq!(blocked["ok"], false, "{blocked}");
        assert!(
            blocked["steps"]
                .as_array()
                .unwrap()
                .iter()
                .any(|s| s["id"] == "policy" && s["fix"] == "blocked-host"),
            "{blocked}"
        );

        // Key inside a protected non-~/.ssh credentials folder is refused with ssh-key.
        let aws_key = user_home_dir().join(".aws").join("credentials");
        let bad_key_draft = json!({
            "engine": "postgres",
            "name": "Blocked Key",
            "host": "db.internal",
            "port": 5432,
            "ssl": { "mode": "disable" },
            "allowPrivateHost": true,
            "passwordMode": "none",
            "ssh": {
                "host": "127.0.0.1",
                "port": 22,
                "user": "ops",
                "auth": "key",
                "keyPath": aws_key.to_string_lossy(),
                "secretMode": "none"
            }
        });
        let key_res = svc
            .handle_invoke("sql-db:test", &[json!({ "draft": bad_key_draft })])
            .unwrap()
            .unwrap();
        assert_eq!(key_res["ok"], false, "{key_res}");
        assert_eq!(key_res["steps"][0]["fix"], "ssh-key", "{key_res}");

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn remote_targets_match_by_id_then_exact_name_then_any_case() {
        let conns = [
            json!({ "id": "a", "name": "Sales" }),
            json!({ "id": "b", "name": "sales" }),
            json!({ "id": "c", "name": "Ops" }),
        ];
        let id_of =
            |target: &str| resolve_connection_by_target(&conns, target).map(|c| c["id"].clone());
        assert_eq!(id_of("b").unwrap(), "b");
        assert_eq!(id_of(" Sales ").unwrap(), "a");
        assert_eq!(id_of("OPS").unwrap(), "c");
        assert!(id_of("SALES").unwrap_err().contains("Sales (a), sales (b)"));
        assert!(id_of("other").unwrap_err().contains("Unknown connection"));
    }

    #[test]
    fn remote_subqueries_are_judged_by_their_code_only() {
        let problem = |sql: &str| validate_remote_subquery(sql, "postgres");
        assert_eq!(
            problem("SELECT id FROM t WHERE s = 'waiting for update'"),
            None
        );
        assert_eq!(problem("(SELECT 1) -- for share"), None);
        assert!(problem("SELECT id FROM t FOR UPDATE").is_some());
        assert!(problem("SHOW TABLES").is_some());
        assert!(problem("SELECT 1 /*! FOR UPDATE */").is_some());
        let conns = [json!({ "id": "a", "name": "Producción" })];
        assert!(resolve_connection_by_target(&conns, "PRODUCCIÓN").is_ok());
    }

    #[test]
    fn remote_subqueries_are_read_the_way_their_server_reads_them() {
        let refused = |engine: &str, sql: &str| validate_remote_subquery(sql, engine).is_some();
        assert!(refused(
            "sqlserver",
            "SELECT [it's] FROM t WITH (UPDLOCK, HOLDLOCK)"
        ));
        assert!(refused("mysql", "SELECT 'a\\' FROM t FOR UPDATE -- '"));
        assert!(refused("postgres", "SELECT 'open FOR UPDATE"));
        assert!(!refused(
            "sqlserver",
            "SELECT [updlock], 'for update' FROM t"
        ));
        assert!(!refused("mysql", "# note\nSELECT `for update` FROM t"));
        assert!(!refused("clickhouse", "SELECT 1 # for update"));
        assert!(!refused("sqlite", "SELECT [for update] FROM t"));
    }
}
