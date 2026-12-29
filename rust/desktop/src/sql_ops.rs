use std::collections::HashMap;
use std::env;
use std::fs;
use std::io::Read;
use std::net::{SocketAddr, TcpStream, ToSocketAddrs};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, mpsc};
use std::thread;
use std::time::{Duration, Instant, SystemTime};

use serde_json::{Map, Value, json};
use url::Url;

use crate::fs_ops::{DialogBackend, system_time_to_iso};
use crate::fs_permissions::{
    FsSandbox, normalize_lexical_path, user_home_dir, without_macos_temp_firmlink,
};
use crate::http_ops::{is_blocked_hostname, is_private_ip};
use crate::ipc::{generate_uuid_v4, write_private_file_atomic};
use crate::runners::{build_runner_env, find_executable, kill_process_group, kill_process_tree};

const CONNECTIONS_FILE: &str = "sql-connections.json";
const MAX_SAVED_CONNECTIONS: usize = 64;
const MAX_ADHOC_CONNECTIONS: usize = 20;
const MAX_SESSION_SECRETS: usize = 128;
const MAX_TRUSTED_HOST_KEYS: usize = 256;
const MAX_QUERY_BYTES: usize = 256 * 1024;
const MAX_ENV_FILE_BYTES: u64 = 1024 * 1024;
const MAX_SQLITE_STDOUT_BYTES: usize = 4 * 1024 * 1024;
const MAX_SQLITE_STDERR_BYTES: usize = 256 * 1024;
const DEFAULT_SQL_TIMEOUT_MS: u64 = 30_000;
const MAX_SQL_TIMEOUT_MS: u64 = 300_000;
const DNS_LOOKUP_TIMEOUT: Duration = Duration::from_secs(5);
const KILL_DRAIN_GRACE: Duration = Duration::from_millis(200);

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

#[derive(Debug, Clone)]
struct MountedFolder {
    root_id: Option<String>,
    name: String,
    #[allow(dead_code)]
    path: PathBuf,
}

#[derive(Debug, Clone, Default)]
struct StoredSecrets {
    database: Option<String>,
    ssh: Option<String>,
}

struct ActiveSqlRun {
    cancelled: AtomicBool,
    child_pid: Mutex<Option<u32>>,
}

impl ActiveSqlRun {
    fn new() -> Self {
        Self {
            cancelled: AtomicBool::new(false),
            child_pid: Mutex::new(None),
        }
    }

    fn stop(&self) {
        self.cancelled.store(true, Ordering::SeqCst);
        if let Some(pid) = self.child_pid.lock().expect("sql child_pid mutex").take() {
            kill_process_tree(pid);
        }
    }
}

pub struct SqlService {
    user_data_dir: PathBuf,
    sandbox: Arc<FsSandbox>,
    dialogs: Arc<dyn DialogBackend>,
    mounted_folder: Mutex<Option<MountedFolder>>,
    saved_connections: Mutex<Vec<Value>>,
    adhoc_connections: Mutex<Vec<Value>>,
    session_secrets: Mutex<HashMap<String, StoredSecrets>>,
    trusted_host_keys: Mutex<HashMap<String, String>>,
    active_runs: Mutex<HashMap<String, Arc<ActiveSqlRun>>>,
}

impl SqlService {
    pub fn new(
        user_data_dir: PathBuf,
        sandbox: Arc<FsSandbox>,
        dialogs: Arc<dyn DialogBackend>,
    ) -> Self {
        let saved = load_connections(&user_data_dir);
        Self {
            user_data_dir,
            sandbox,
            dialogs,
            mounted_folder: Mutex::new(None),
            saved_connections: Mutex::new(saved),
            adhoc_connections: Mutex::new(Vec::new()),
            session_secrets: Mutex::new(HashMap::new()),
            trusted_host_keys: Mutex::new(HashMap::new()),
            active_runs: Mutex::new(HashMap::new()),
        }
    }

    pub fn stop_all(&self) {
        let mut guard = self.active_runs.lock().expect("sql active_runs mutex");
        for (_, run) in guard.drain() {
            run.stop();
        }
    }

    pub fn stop_for_root(&self, root_id: &str) {
        let mut guard = self.mounted_folder.lock().expect("mounted_folder mutex");
        if guard
            .as_ref()
            .is_some_and(|m| m.root_id.as_deref() == Some(root_id))
        {
            *guard = None;
        }
    }

    pub fn handle_invoke(&self, channel: &str, args: &[Value]) -> Option<Result<Value, String>> {
        match channel {
            // ------------------------------------------------- sql-local:*
            // Reporting available: false directs the renderer to its built-in DuckDB-WASM engine.
            "sql-local:status" => Some(Ok(json!({ "available": false }))),
            "sql-local:mounted-folder" => Some(Ok(self.sql_local_mounted_folder())),
            "sql-local:mount-project" => Some(Ok(self.sql_local_mount_project(args))),
            "sql-local:pick-folder" => Some(Ok(self.sql_local_pick_folder())),
            "sql-local:unmount-folder" => {
                *self.mounted_folder.lock().expect("mounted_folder mutex") = None;
                Some(Ok(json!({ "ok": true })))
            }
            "sql-local:open"
            | "sql-local:connect"
            | "sql-local:query"
            | "sql-local:stream"
            | "sql-local:next"
            | "sql-local:cancel"
            | "sql-local:close-connection"
            | "sql-local:register-file"
            | "sql-local:register-empty-file"
            | "sql-local:drop-file"
            | "sql-local:read-file"
            | "sql-local:terminate"
            | "sql-local:clear-database"
            | "sql-local:database-bytes" => Some(Ok(json!({
                "ok": false,
                "error": {
                    "message": "Native DuckDB host is unavailable in the Rust desktop shell; DuckDB-WASM handles Local SQL.",
                    "code": "unavailable",
                }
            }))),

            // --------------------------------------------------- sql-db:*
            "sql-db:catalog" => Some(Ok(self.catalog())),
            "sql-db:save" => Some(Ok(self.save(args))),
            "sql-db:delete" => Some(Ok(self.delete(args))),
            "sql-db:open-adhoc" => Some(Ok(self.open_adhoc(args))),
            "sql-db:session-password" => Some(Ok(self.session_password(args))),
            "sql-db:trust-host-key" => Some(Ok(self.trust_host_key(args))),
            "sql-db:ssh-info" => Some(Ok(self.ssh_info(args))),
            "sql-db:test" => Some(Ok(self.test_connection(args))),
            "sql-db:execute" => Some(Ok(self.execute(args))),
            "sql-db:fetch" => Some(Ok(json!({
                "rows": [],
                "done": true,
                "bytes": 0,
                "errorMessage": "This result is closed or no longer available.",
                "closed": true,
            }))),
            "sql-db:cancel" => Some(Ok(self.cancel_run(args))),
            "sql-db:close-run" => Some(Ok(json!({ "ok": true }))),
            "sql-db:estimate" => Some(Ok(Value::Null)),
            "sql-db:pick-file" => Some(Ok(self.pick_file(args))),
            "sql-db:introspect" => Some(Ok(json!({
                "errorMessage": "Database introspection is not yet wired in the Rust desktop shell.",
            }))),
            "sql-db:import-file" => Some(Ok(json!({
                "canceled": false,
                "found": [],
                "skipped": 0,
                "error": "unreadable",
            }))),
            "sql-db:import-env" => Some(Ok(self.import_env(args))),
            "sql-db:export" => Some(Ok(self.export_catalog())),
            "sql-db:apply-edits" => Some(Ok(json!({
                "ok": false,
                "reason": "failed",
                "message": "Row edits are not yet wired in the Rust desktop shell.",
            }))),
            "sql-db:stage-remote" => Some(Ok(json!({
                "ok": false,
                "status": "sql-error",
                "errorMessage": "Remote table staging is not yet wired in the Rust desktop shell.",
            }))),
            "sql-db:cancel-stage-remote" => Some(Ok(json!({ "cancelled": false }))),
            _ => None,
        }
    }

    // ---------------------------------------------------------- sql-local

    fn sql_local_mounted_folder(&self) -> Value {
        let guard = self.mounted_folder.lock().expect("mounted_folder mutex");
        match guard.as_ref() {
            Some(m) => json!({ "name": m.name, "readOnly": true }),
            None => Value::Null,
        }
    }

    fn sql_local_mount_project(&self, args: &[Value]) -> Value {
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
        let name = resolved
            .absolute_path
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("project")
            .to_string();
        *self.mounted_folder.lock().expect("mounted_folder mutex") = Some(MountedFolder {
            root_id: Some(root_id.to_string()),
            name: name.clone(),
            path: resolved.absolute_path,
        });
        json!({ "ok": true, "folder": { "name": name, "readOnly": true } })
    }

    fn sql_local_pick_folder(&self) -> Value {
        let Some(chosen) = self.dialogs.pick_directory() else {
            return json!({ "ok": false, "reason": "canceled" });
        };
        if self.sandbox.is_blocked_lexical_or_real(&chosen) || is_broad_mount_root(&chosen) {
            return json!({ "ok": false, "reason": "blocked" });
        }
        let name = chosen
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("folder")
            .to_string();
        *self.mounted_folder.lock().expect("mounted_folder mutex") = Some(MountedFolder {
            root_id: None,
            name: name.clone(),
            path: chosen,
        });
        json!({ "ok": true, "folder": { "name": name, "readOnly": true } })
    }

    // ------------------------------------------------------------- sql-db

    fn decorate_view(&self, conn: &Value) -> Value {
        let id = conn.get("id").and_then(Value::as_str).unwrap_or("");
        let secrets = self.session_secrets.lock().expect("sql secrets mutex");
        let (has_pw, has_ssh) = secrets
            .get(id)
            .map(|s| (s.database.is_some(), s.ssh.is_some()))
            .unwrap_or((false, false));
        let mut out = conn.clone();
        if let Some(obj) = out.as_object_mut() {
            obj.insert("hasPassword".to_string(), Value::Bool(has_pw));
            if has_ssh {
                obj.insert("hasSshSecret".to_string(), Value::Bool(true));
            }
        }
        out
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
            "limit": MAX_SAVED_CONNECTIONS,
            "vault": "session",
        })
    }

    fn save(&self, args: &[Value]) -> Value {
        let Some(draft) = args.first().and_then(Value::as_object) else {
            return json!({ "ok": false, "reason": "invalid" });
        };
        let Some(mut record) = sanitize_connection_draft(draft) else {
            return json!({ "ok": false, "reason": "invalid" });
        };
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

        let now = system_time_to_iso(Some(SystemTime::now()));
        let mut guard = self
            .saved_connections
            .lock()
            .expect("saved_connections mutex");

        let (id, existing_created_at, target_changed) = if let Some(id) = existing_id {
            let Some(prev) = guard
                .iter()
                .find(|c| c.get("id").and_then(Value::as_str) == Some(id))
            else {
                return json!({ "ok": false, "reason": "not-found" });
            };
            let created = prev
                .get("createdAt")
                .and_then(Value::as_str)
                .map(str::to_string);
            let changed = !same_connection_target(prev, &record);
            (id.to_string(), created, changed)
        } else {
            if guard.len() >= MAX_SAVED_CONNECTIONS {
                return json!({ "ok": false, "reason": "quota" });
            }
            (generate_uuid_v4(), None, false)
        };

        record.insert("version".to_string(), json!(1));
        record.insert("id".to_string(), Value::String(id.clone()));
        record.insert(
            "createdAt".to_string(),
            Value::String(existing_created_at.unwrap_or_else(|| now.clone())),
        );
        record.insert("updatedAt".to_string(), Value::String(now));
        let val = Value::Object(record);

        if let Some(slot) = guard
            .iter_mut()
            .find(|c| c.get("id").and_then(Value::as_str) == Some(id.as_str()))
        {
            *slot = val.clone();
        } else {
            guard.push(val.clone());
        }
        persist_connections(&self.user_data_dir, &guard);
        drop(guard);

        {
            let mut secrets = self.session_secrets.lock().expect("sql secrets mutex");
            if target_changed {
                secrets.remove(&id);
            }
            if password.is_some() || ssh_password.is_some() {
                if secrets.len() >= MAX_SESSION_SECRETS
                    && !secrets.contains_key(&id)
                    && let Some(oldest) = secrets.keys().next().cloned()
                {
                    secrets.remove(&oldest);
                }
                let entry = secrets.entry(id).or_default();
                if let Some(pw) = password {
                    entry.database = Some(pw.to_string());
                }
                if let Some(spw) = ssh_password {
                    entry.ssh = Some(spw.to_string());
                }
            }
        }

        json!({ "ok": true, "connection": self.decorate_view(&val) })
    }

    fn delete(&self, args: &[Value]) -> Value {
        let Some(id) = args
            .first()
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
        else {
            return json!({ "ok": false });
        };
        let mut saved = self
            .saved_connections
            .lock()
            .expect("saved_connections mutex");
        let before = saved.len();
        saved.retain(|c| c.get("id").and_then(Value::as_str) != Some(id));
        let removed_saved = saved.len() != before;
        if removed_saved {
            persist_connections(&self.user_data_dir, &saved);
        }
        drop(saved);

        let mut adhoc = self
            .adhoc_connections
            .lock()
            .expect("adhoc_connections mutex");
        let before_adhoc = adhoc.len();
        adhoc.retain(|c| c.get("id").and_then(Value::as_str) != Some(id));
        let removed_adhoc = adhoc.len() != before_adhoc;
        drop(adhoc);

        self.session_secrets
            .lock()
            .expect("sql secrets mutex")
            .remove(id);
        json!({ "ok": removed_saved || removed_adhoc })
    }

    fn open_adhoc(&self, args: &[Value]) -> Value {
        let Some(draft) = args.first().and_then(Value::as_object) else {
            return json!({ "ok": false, "reason": "invalid" });
        };
        let Some(mut record) = sanitize_connection_draft(draft) else {
            return json!({ "ok": false, "reason": "invalid" });
        };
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
        let val = Value::Object(record);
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
        let key = format!("{host}:{port}");
        let mut guard = self
            .trusted_host_keys
            .lock()
            .expect("trusted_host_keys mutex");
        if guard.len() >= MAX_TRUSTED_HOST_KEYS && !guard.contains_key(&key) {
            return json!({ "ok": false });
        }
        guard.insert(key, fp.to_string());
        json!({ "ok": true })
    }

    fn ssh_info(&self, args: &[Value]) -> Value {
        let alias = args.first().and_then(Value::as_str).unwrap_or("").trim();
        let agent_available = env::var_os("SSH_AUTH_SOCK").is_some();
        let config = if !alias.is_empty() {
            read_ssh_alias(alias)
        } else {
            None
        };
        json!({
            "config": config,
            "agent": { "available": agent_available },
        })
    }

    fn pick_file(&self, _args: &[Value]) -> Value {
        let Some(chosen) = self.dialogs.pick_file() else {
            return json!({ "canceled": true });
        };
        if self.sandbox.is_blocked_lexical_or_real(&chosen) {
            return json!({ "canceled": true, "blocked": true });
        }
        json!({
            "canceled": false,
            "path": chosen.to_string_lossy(),
        })
    }

    fn lookup_target(&self, target: &Value) -> Option<Value> {
        if let Some(draft) = target.get("draft") {
            return Some(draft.clone());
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
        if engine == "sqlite" || engine == "duckdb" {
            let file_path = extract_file_db_path(&conn);
            if file_path.is_empty() {
                return json!({
                    "ok": false,
                    "totalMs": started.elapsed().as_millis() as u64,
                    "steps": [{ "id": "file", "status": "failed", "detail": "Missing database file path.", "fix": "file-missing" }]
                });
            }
            let p = Path::new(file_path);
            if self.sandbox.is_blocked_lexical_or_real(p) {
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
            return json!({
                "ok": true,
                "totalMs": started.elapsed().as_millis() as u64,
                "steps": [
                    { "id": "policy", "status": "ok" },
                    { "id": "file", "status": "ok" }
                ]
            });
        }

        let host = conn
            .get("host")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim();
        let port = match conn.get("port").and_then(Value::as_u64) {
            Some(raw) => match valid_port(raw) {
                Some(p) => p,
                None => {
                    return json!({
                        "ok": false,
                        "totalMs": started.elapsed().as_millis() as u64,
                        "steps": [{ "id": "resolve", "status": "failed", "detail": "Port must be between 1 and 65535." }]
                    });
                }
            },
            None => default_port_for_engine(engine),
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

        let addr = addrs[0];
        let tcp_start = Instant::now();
        match TcpStream::connect_timeout(&addr, Duration::from_secs(5)) {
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

    fn cancel_run(&self, args: &[Value]) -> Value {
        let Some(run_id) = args
            .first()
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
        else {
            return json!({ "cancelled": false });
        };
        let removed = self
            .active_runs
            .lock()
            .expect("sql active_runs mutex")
            .remove(run_id);
        if let Some(run) = removed {
            run.stop();
            json!({ "cancelled": true })
        } else {
            json!({ "cancelled": false })
        }
    }

    fn execute(&self, args: &[Value]) -> Value {
        let run_id = args.first().and_then(Value::as_str).unwrap_or("");
        let conn_id = args.get(1).and_then(Value::as_str).unwrap_or("");
        let sql = args.get(2).and_then(Value::as_str).unwrap_or("");
        let timeout_ms = args
            .get(3)
            .and_then(|o| o.get("timeoutMs"))
            .and_then(Value::as_u64)
            .unwrap_or(DEFAULT_SQL_TIMEOUT_MS)
            .clamp(100, MAX_SQL_TIMEOUT_MS);
        let started = Instant::now();

        let Some(conn) = self.lookup_target(&json!({ "connectionId": conn_id })) else {
            return failed_sql_run("postgres", 0, "connection-failed", "Connection not found.");
        };
        let engine = conn
            .get("engine")
            .and_then(Value::as_str)
            .filter(|e| SQL_REMOTE_ENGINES.contains(e))
            .unwrap_or("postgres");

        if sql.len() > MAX_QUERY_BYTES {
            return failed_sql_run("sqlite", 0, "sql-error", "Query exceeds 256 KiB limit.");
        }

        if engine == "sqlite" {
            let file_path = extract_file_db_path(&conn);
            let p = Path::new(file_path);
            if file_path.is_empty()
                || file_path.starts_with('-')
                || self.sandbox.is_blocked_lexical_or_real(p)
            {
                return failed_sql_run(
                    "sqlite",
                    0,
                    "blocked-target",
                    "SQLite file path is invalid or blocked.",
                );
            }
            let Ok(real_p) = fs::canonicalize(p) else {
                return failed_sql_run(
                    "sqlite",
                    0,
                    "connection-failed",
                    "SQLite database file does not exist.",
                );
            };
            let real_check = without_macos_temp_firmlink(&normalize_lexical_path(&real_p));
            if !real_p.is_file() || self.sandbox.is_blocked_lexical_or_real(&real_check) {
                return failed_sql_run(
                    "sqlite",
                    0,
                    "blocked-target",
                    "SQLite file path is invalid or blocked.",
                );
            }
            // Defense in depth alongside `-safe`: reject sqlite3 CLI dot-commands upfront.
            if sql.trim_start().starts_with('.') {
                return failed_sql_run(
                    "sqlite",
                    0,
                    "sql-error",
                    "SQLite CLI dot-commands are not permitted.",
                );
            }
            let Some(sqlite_bin) = find_executable("sqlite3") else {
                return failed_sql_run(
                    "sqlite",
                    0,
                    "engine-load-failed",
                    "sqlite3 binary not found on PATH.",
                );
            };

            let handle = Arc::new(ActiveSqlRun::new());
            let track_key = if run_id.is_empty() {
                generate_uuid_v4()
            } else {
                run_id.to_string()
            };
            {
                let mut guard = self.active_runs.lock().expect("sql active_runs mutex");
                if let Some(prev) = guard.insert(track_key.clone(), Arc::clone(&handle)) {
                    prev.stop();
                }
            }

            let exec = run_sqlite_safe_readonly(
                &sqlite_bin,
                &real_p,
                sql,
                Duration::from_millis(timeout_ms),
                &handle,
            );

            {
                let mut guard = self.active_runs.lock().expect("sql active_runs mutex");
                if let Some(curr) = guard.get(&track_key)
                    && Arc::ptr_eq(curr, &handle)
                {
                    guard.remove(&track_key);
                }
            }

            let elapsed = started.elapsed().as_millis() as u64;
            if exec.cancelled {
                return failed_sql_run("sqlite", elapsed, "cancelled", "Query cancelled.");
            }
            if exec.timed_out {
                return failed_sql_run("sqlite", elapsed, "timeout", "SQLite query timed out.");
            }
            if let Some(spawn_err) = exec.spawn_error {
                return failed_sql_run("sqlite", elapsed, "engine-load-failed", &spawn_err);
            }
            if exec.stdout_truncated {
                return failed_sql_run(
                    "sqlite",
                    elapsed,
                    "too-large",
                    "SQLite query result exceeded 4 MiB limit.",
                );
            }
            if exec.exit_code == 0 {
                let rows: Vec<Value> = serde_json::from_str(exec.stdout.trim()).unwrap_or_default();
                let columns: Vec<Value> = rows
                    .first()
                    .and_then(Value::as_object)
                    .map(|obj| {
                        obj.keys()
                            .map(|k| json!({ "name": k, "type": "TEXT" }))
                            .collect()
                    })
                    .unwrap_or_default();
                let row_count = rows.len();
                return json!({
                    "status": "success",
                    "engine": "sqlite",
                    "columns": columns,
                    "rows": rows,
                    "rowCount": row_count,
                    "tooLarge": false,
                    "rowCountIsLowerBound": false,
                    "hasMore": false,
                    "durationMs": elapsed,
                });
            }
            let msg = exec.stderr.trim();
            return failed_sql_run(
                "sqlite",
                elapsed,
                "sql-error",
                if msg.is_empty() {
                    "SQLite query failed."
                } else {
                    msg
                },
            );
        }

        failed_sql_run(
            engine,
            started.elapsed().as_millis() as u64,
            "engine-load-failed",
            &format!("Native {engine} query driver is not yet wired in the Rust desktop shell."),
        )
    }

    fn import_env(&self, args: &[Value]) -> Value {
        let Some(root_id) = args
            .first()
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
        else {
            return json!({ "canceled": false, "found": [], "skipped": 0 });
        };
        let Ok(resolved) = self.sandbox.resolve_capability_path(root_id, ".env") else {
            return json!({ "canceled": false, "found": [], "skipped": 0 });
        };
        let Ok(meta) = fs::metadata(&resolved.absolute_path) else {
            return json!({ "canceled": false, "found": [], "skipped": 0 });
        };
        if meta.len() > MAX_ENV_FILE_BYTES {
            return json!({
                "canceled": false,
                "found": [],
                "skipped": 0,
                "error": "unreadable",
            });
        }
        let Ok(raw) = fs::read_to_string(&resolved.absolute_path) else {
            return json!({
                "canceled": false,
                "found": [],
                "skipped": 0,
                "error": "unreadable",
            });
        };
        let mut found = Vec::new();
        let mut skipped: usize = 0;
        for line in raw.lines() {
            let trimmed = line.trim();
            if trimmed.is_empty() || trimmed.starts_with('#') {
                continue;
            }
            let Some((k, v)) = trimmed.split_once('=') else {
                continue;
            };
            let key = k.trim();
            let val = v.trim().trim_matches(['"', '\'']);
            if !(val.starts_with("postgres://")
                || val.starts_with("postgresql://")
                || val.starts_with("mysql://"))
            {
                continue;
            }
            if found.len() >= MAX_SAVED_CONNECTIONS {
                skipped += 1;
                continue;
            }
            match parse_env_connection_candidate(key, val) {
                Some(candidate) => found.push(candidate),
                None => skipped += 1,
            }
        }
        json!({
            "canceled": false,
            "found": found,
            "skipped": skipped,
        })
    }

    fn export_catalog(&self) -> Value {
        let Some(dest) = self.dialogs.save_file("lingua-connections.json", None) else {
            return json!({ "canceled": true });
        };
        if self.sandbox.is_blocked_lexical_or_real(&dest) {
            return json!({ "canceled": false, "ok": false, "count": 0 });
        }
        let saved: Vec<Value> = self
            .saved_connections
            .lock()
            .expect("saved_connections mutex")
            .iter()
            .filter_map(|c| {
                let obj = c.as_object()?;
                let mut clean = sanitize_connection_draft(obj)?;
                if let Some(id) = obj.get("id").and_then(Value::as_str) {
                    clean.insert("id".to_string(), Value::String(id.to_string()));
                }
                clean.insert("version".to_string(), json!(1));
                Some(Value::Object(clean))
            })
            .collect();
        let count = saved.len();
        let payload = json!({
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

struct SqliteExecOutput {
    stdout: String,
    stderr: String,
    stdout_truncated: bool,
    exit_code: i32,
    timed_out: bool,
    cancelled: bool,
    spawn_error: Option<String>,
}

fn run_sqlite_safe_readonly(
    sqlite_bin: &Path,
    real_db_path: &Path,
    sql: &str,
    timeout: Duration,
    handle: &Arc<ActiveSqlRun>,
) -> SqliteExecOutput {
    let mut cmd = Command::new(sqlite_bin);
    cmd.env_clear()
        .envs(build_runner_env(None, false))
        .args(["-safe", "-readonly", "-json", "--"])
        .arg(real_db_path)
        .arg(sql)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }

    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(err) => {
            return SqliteExecOutput {
                stdout: String::new(),
                stderr: String::new(),
                stdout_truncated: false,
                exit_code: -1,
                timed_out: false,
                cancelled: false,
                spawn_error: Some(err.to_string()),
            };
        }
    };

    let pid = child.id();
    {
        let mut pid_guard = handle.child_pid.lock().expect("sql child_pid mutex");
        *pid_guard = Some(pid);
        if handle.cancelled.load(Ordering::SeqCst) {
            pid_guard.take();
            kill_process_tree(pid);
        }
    }

    let stdout_buf = Arc::new(Mutex::new((Vec::<u8>::new(), false)));
    let stderr_buf = Arc::new(Mutex::new((Vec::<u8>::new(), false)));
    let stdout_done = Arc::new(AtomicBool::new(false));
    let stderr_done = Arc::new(AtomicBool::new(false));

    let out_pipe = child.stdout.take();
    let out_sink = Arc::clone(&stdout_buf);
    let out_flag = Arc::clone(&stdout_done);
    thread::spawn(move || {
        read_pipe_bounded(out_pipe, MAX_SQLITE_STDOUT_BYTES, &out_sink);
        out_flag.store(true, Ordering::SeqCst);
    });

    let err_pipe = child.stderr.take();
    let err_sink = Arc::clone(&stderr_buf);
    let err_flag = Arc::clone(&stderr_done);
    thread::spawn(move || {
        read_pipe_bounded(err_pipe, MAX_SQLITE_STDERR_BYTES, &err_sink);
        err_flag.store(true, Ordering::SeqCst);
    });

    let drained = || stdout_done.load(Ordering::SeqCst) && stderr_done.load(Ordering::SeqCst);
    let forget_pid = || {
        let _ = handle.child_pid.lock().expect("sql child_pid mutex").take();
    };

    let deadline = Instant::now() + timeout;
    let mut exit_code: Option<i32> = None;
    let mut timed_out = false;
    let cancelled;

    loop {
        if exit_code.is_none() {
            match child.try_wait() {
                Ok(Some(status)) => {
                    forget_pid();
                    exit_code = Some(status.code().unwrap_or(-1));
                }
                Ok(None) => {}
                Err(_) => {
                    forget_pid();
                    kill_process_tree(pid);
                    exit_code = Some(-1);
                }
            }
        }
        let is_cancelled = handle.cancelled.load(Ordering::SeqCst);
        if let Some(code) = exit_code
            && drained()
        {
            cancelled = is_cancelled;
            exit_code = Some(if is_cancelled { -1 } else { code });
            break;
        }
        if is_cancelled || Instant::now() >= deadline {
            cancelled = is_cancelled;
            timed_out = !is_cancelled;
            forget_pid();
            if exit_code.is_none() {
                kill_process_tree(pid);
                let _ = child.kill();
                let _ = child.wait();
            } else {
                kill_process_group(pid);
            }
            let grace = Instant::now() + KILL_DRAIN_GRACE;
            while !drained() && Instant::now() < grace {
                thread::sleep(Duration::from_millis(5));
            }
            exit_code = Some(-1);
            break;
        }
        thread::sleep(Duration::from_millis(15));
    }

    let (out_bytes, out_trunc) = {
        let g = stdout_buf.lock().expect("stdout_buf");
        (g.0.clone(), g.1)
    };
    let (err_bytes, _) = {
        let g = stderr_buf.lock().expect("stderr_buf");
        (g.0.clone(), g.1)
    };
    SqliteExecOutput {
        stdout: String::from_utf8_lossy(&out_bytes).into_owned(),
        stderr: String::from_utf8_lossy(&err_bytes).into_owned(),
        stdout_truncated: out_trunc,
        exit_code: exit_code.unwrap_or(-1),
        timed_out,
        cancelled,
        spawn_error: None,
    }
}

fn read_pipe_bounded<R: Read>(pipe: Option<R>, max_bytes: usize, sink: &Mutex<(Vec<u8>, bool)>) {
    let Some(mut reader) = pipe else {
        return;
    };
    let mut chunk = [0u8; 8192];
    while let Ok(n) = reader.read(&mut chunk) {
        if n == 0 {
            break;
        }
        let mut guard = sink.lock().expect("sql pipe sink mutex");
        let remaining = max_bytes.saturating_sub(guard.0.len());
        guard.0.extend_from_slice(&chunk[..n.min(remaining)]);
        if n > remaining {
            guard.1 = true;
        }
    }
}

fn extract_file_db_path(conn: &Value) -> &str {
    conn.get("path")
        .or_else(|| conn.get("filePath"))
        .or_else(|| conn.get("database"))
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
}

fn valid_port(port: u64) -> Option<u16> {
    (1..=65_535).contains(&port).then_some(port as u16)
}

fn default_port_for_engine(engine: &str) -> u16 {
    match engine {
        "postgres" => 5432,
        "mysql" => 3306,
        "sqlserver" => 1433,
        "clickhouse" => 8443,
        "libsql" | "neon" | "d1" => 443,
        _ => 5432,
    }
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

fn resolve_host_with_timeout(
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

fn sanitize_connection_draft(draft: &Map<String, Value>) -> Option<Map<String, Value>> {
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
    let name = &name[..name.floor_char_boundary(name.len().min(80))];

    let mut out = Map::new();
    out.insert("engine".to_string(), Value::String(engine.to_string()));
    out.insert("name".to_string(), Value::String(name.to_string()));

    for key in ["host", "database", "user", "path", "group"] {
        if let Some(s) = draft
            .get(key)
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            out.insert(key.to_string(), Value::String(s.to_string()));
        }
    }
    if let Some(raw_port) = draft.get("port").and_then(Value::as_u64) {
        let port = valid_port(raw_port)?;
        out.insert("port".to_string(), json!(port));
    }
    if let Some(env_val) = draft
        .get("env")
        .and_then(Value::as_str)
        .filter(|e| matches!(*e, "dev" | "staging" | "prod"))
    {
        out.insert("env".to_string(), Value::String(env_val.to_string()));
    }
    let read_only = draft
        .get("readOnly")
        .and_then(Value::as_bool)
        .unwrap_or(true);
    out.insert("readOnly".to_string(), Value::Bool(read_only));
    if let Some(confirm) = draft.get("confirmWrites").and_then(Value::as_bool) {
        out.insert("confirmWrites".to_string(), Value::Bool(confirm));
    }
    if let Some(allow_private) = draft.get("allowPrivateHost").and_then(Value::as_bool) {
        out.insert("allowPrivateHost".to_string(), Value::Bool(allow_private));
    }
    let password_mode = draft
        .get("passwordMode")
        .and_then(Value::as_str)
        .filter(|m| matches!(*m, "keychain" | "session" | "none"))
        .unwrap_or("session");
    out.insert(
        "passwordMode".to_string(),
        Value::String(password_mode.to_string()),
    );

    if let Some(ssl) = draft.get("ssl").and_then(Value::as_object)
        && let Some(mode) = ssl.get("mode").and_then(Value::as_str).filter(|m| {
            matches!(
                *m,
                "disable" | "prefer" | "require" | "verify-ca" | "verify-full"
            )
        })
    {
        let mut clean_ssl = Map::new();
        clean_ssl.insert("mode".to_string(), Value::String(mode.to_string()));
        for k in ["caPath", "certPath", "keyPath"] {
            if let Some(v) = ssl.get(k).and_then(Value::as_str).filter(|s| !s.is_empty()) {
                clean_ssl.insert(k.to_string(), Value::String(v.to_string()));
            }
        }
        out.insert("ssl".to_string(), Value::Object(clean_ssl));
    }

    if let Some(d1) = draft.get("d1").and_then(Value::as_object)
        && let (Some(acc), Some(db)) = (
            d1.get("accountId")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty()),
            d1.get("databaseId")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty()),
        )
    {
        out.insert(
            "d1".to_string(),
            json!({ "accountId": acc, "databaseId": db }),
        );
    }

    if let Some(ssh) = draft.get("ssh").and_then(Value::as_object)
        && let (Some(host), Some(port_u64), Some(user), Some(auth)) = (
            ssh.get("host")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty()),
            ssh.get("port").and_then(Value::as_u64),
            ssh.get("user")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty()),
            ssh.get("auth")
                .and_then(Value::as_str)
                .filter(|a| matches!(*a, "password" | "key" | "agent")),
        )
        && let Some(port) = valid_port(port_u64)
    {
        let mut clean_ssh = Map::new();
        clean_ssh.insert("host".to_string(), Value::String(host.to_string()));
        clean_ssh.insert("port".to_string(), json!(port));
        clean_ssh.insert("user".to_string(), Value::String(user.to_string()));
        clean_ssh.insert("auth".to_string(), Value::String(auth.to_string()));
        if let Some(kp) = ssh
            .get("keyPath")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
        {
            clean_ssh.insert("keyPath".to_string(), Value::String(kp.to_string()));
        }
        let secret_mode = ssh
            .get("secretMode")
            .and_then(Value::as_str)
            .filter(|m| matches!(*m, "keychain" | "session" | "none"))
            .unwrap_or("none");
        clean_ssh.insert(
            "secretMode".to_string(),
            Value::String(secret_mode.to_string()),
        );
        if let Some(jumps) = ssh.get("jumps").and_then(Value::as_array) {
            let clean_jumps: Vec<Value> = jumps
                .iter()
                .take(3)
                .filter_map(|j| {
                    let obj = j.as_object()?;
                    let jh = obj
                        .get("host")
                        .and_then(Value::as_str)
                        .filter(|s| !s.is_empty())?;
                    let jp = valid_port(obj.get("port").and_then(Value::as_u64)?)?;
                    let ju = obj
                        .get("user")
                        .and_then(Value::as_str)
                        .filter(|s| !s.is_empty())?;
                    Some(json!({ "host": jh, "port": jp, "user": ju }))
                })
                .collect();
            if !clean_jumps.is_empty() {
                clean_ssh.insert("jumps".to_string(), Value::Array(clean_jumps));
            }
        }
        out.insert("ssh".to_string(), Value::Object(clean_ssh));
    }

    Some(out)
}

fn same_connection_target(prev: &Value, next: &Map<String, Value>) -> bool {
    const TARGET_KEYS: &[&str] = &[
        "engine", "host", "port", "database", "user", "path", "ssl", "ssh", "d1",
    ];
    TARGET_KEYS.iter().all(|k| prev.get(*k) == next.get(*k))
}

fn parse_env_connection_candidate(key: &str, raw_url: &str) -> Option<Value> {
    let parsed = Url::parse(raw_url).ok()?;
    let engine = match parsed.scheme() {
        "postgres" | "postgresql" => "postgres",
        "mysql" => "mysql",
        _ => return None,
    };
    let host = parsed.host_str()?.trim();
    if host.is_empty() {
        return None;
    }
    let port = parsed
        .port()
        .unwrap_or_else(|| default_port_for_engine(engine));
    let database = parsed.path().trim_start_matches('/');
    let user = parsed.username();

    let mut draft = Map::new();
    draft.insert(
        "name".to_string(),
        Value::String(if key.is_empty() {
            host.to_string()
        } else {
            key.to_string()
        }),
    );
    draft.insert("engine".to_string(), Value::String(engine.to_string()));
    draft.insert("host".to_string(), Value::String(host.to_string()));
    draft.insert("port".to_string(), json!(port));
    if !database.is_empty() {
        draft.insert("database".to_string(), Value::String(database.to_string()));
    }
    if !user.is_empty() {
        draft.insert("user".to_string(), Value::String(user.to_string()));
    }
    draft.insert("readOnly".to_string(), Value::Bool(true));
    draft.insert(
        "passwordMode".to_string(),
        Value::String("session".to_string()),
    );
    Some(json!({
        "draft": Value::Object(draft),
        "origin": key,
    }))
}

fn failed_sql_run(engine: &str, duration_ms: u64, status: &str, message: &str) -> Value {
    json!({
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
    })
}

fn load_connections(user_data_dir: &Path) -> Vec<Value> {
    let path = user_data_dir.join(CONNECTIONS_FILE);
    let Ok(raw) = fs::read_to_string(path) else {
        return Vec::new();
    };
    serde_json::from_str::<Value>(&raw)
        .ok()
        .and_then(|v| v.get("connections").and_then(Value::as_array).cloned())
        .map(|arr| {
            arr.into_iter()
                .take(MAX_SAVED_CONNECTIONS)
                .filter_map(|item| {
                    let obj = item.as_object()?;
                    let id = obj.get("id").and_then(Value::as_str)?.to_string();
                    let mut clean = sanitize_connection_draft(obj)?;
                    clean.insert("version".to_string(), json!(1));
                    clean.insert("id".to_string(), Value::String(id));
                    if let Some(c) = obj.get("createdAt").and_then(Value::as_str) {
                        clean.insert("createdAt".to_string(), Value::String(c.to_string()));
                    }
                    if let Some(u) = obj.get("updatedAt").and_then(Value::as_str) {
                        clean.insert("updatedAt".to_string(), Value::String(u.to_string()));
                    }
                    Some(Value::Object(clean))
                })
                .collect()
        })
        .unwrap_or_default()
}

fn persist_connections(user_data_dir: &Path, connections: &[Value]) {
    let target = user_data_dir.join(CONNECTIONS_FILE);
    let payload = json!({ "version": 1, "connections": connections });
    if let Ok(text) = serde_json::to_string_pretty(&payload) {
        let _ = write_private_file_atomic(&target, format!("{text}\n").as_bytes());
    }
}

fn read_ssh_alias(alias: &str) -> Option<Value> {
    let cfg_path = user_home_dir().join(".ssh").join("config");
    let raw = fs::read_to_string(cfg_path).ok()?;
    read_ssh_alias_from_str(alias, &raw)
}

fn read_ssh_alias_from_str(alias: &str, raw: &str) -> Option<Value> {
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
                out.entry("identityFile".to_string())
                    .or_insert_with(|| Value::String(val));
            }
            _ => {}
        }
    }
    matched.then_some(Value::Object(out))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::UNIX_EPOCH;

    use crate::fs_ops::NativeDialogBackend;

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
        let svc = SqlService::new(user_data.clone(), sandbox, dialogs);

        // sql-local reports available: false so renderer uses DuckDB-WASM.
        assert_eq!(
            svc.handle_invoke("sql-local:status", &[]).unwrap().unwrap(),
            json!({ "available": false })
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

        // import-env returns SqlDbImportResult with candidates and no password.
        fs::write(
            proj.join(".env"),
            "DATABASE_URL=postgres://alice:s3cret@db.example.com:5432/app\n",
        )
        .expect("env");
        let imp_env = svc
            .handle_invoke("sql-db:import-env", &[json!(root_id)])
            .unwrap()
            .unwrap();
        assert_eq!(imp_env["canceled"], false);
        assert_eq!(imp_env["found"].as_array().unwrap().len(), 1);
        assert_eq!(imp_env["found"][0]["origin"], "DATABASE_URL");
        assert_eq!(imp_env["found"][0]["draft"]["engine"], "postgres");
        assert_eq!(imp_env["found"][0]["draft"]["host"], "db.example.com");
        assert!(!imp_env.to_string().contains("s3cret"));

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
        let svc = SqlService::new(user_data.clone(), sandbox, dialogs);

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
Host prod
  HostName prod.example.com
  User deploy
  Port 2222
  IdentityFile %d/.ssh/id_ed25519
Match host other
  User overridden
";
        assert!(read_ssh_alias_from_str("*", cfg).is_none());
        let prod = read_ssh_alias_from_str("prod", cfg).expect("prod");
        assert_eq!(prod["hostName"], "prod.example.com");
        assert_eq!(prod["user"], "deploy");
        assert_eq!(prod["port"], 2222);
        assert!(prod.get("identityFile").is_none());

        let _ = fs::remove_dir_all(&user_data);
    }

    #[test]
    fn sqlite_execute_blocks_dot_commands_attach_and_flag_injection() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock")
            .as_nanos();
        let user_data = env::temp_dir().join(format!("lingua-sql-lite-{nanos}"));
        let proj = env::temp_dir().join(format!("lingua-sql-lite-db-{nanos}"));
        fs::create_dir_all(&proj).expect("proj");
        let db_path = proj.join("sample.db");

        let sandbox = Arc::new(FsSandbox::new(&user_data));
        let dialogs: Arc<dyn DialogBackend> = Arc::new(NativeDialogBackend::new(None));
        let svc = SqlService::new(user_data.clone(), sandbox, dialogs);

        // Flag-like path rejected cleanly.
        let flag_saved = svc
            .handle_invoke(
                "sql-db:save",
                &[json!({ "engine": "sqlite", "name": "Flag", "path": "-cmd" })],
            )
            .unwrap()
            .unwrap();
        let flag_id = flag_saved["connection"]["id"].as_str().unwrap().to_string();
        let flag_res = svc
            .handle_invoke(
                "sql-db:execute",
                &[json!("r-flag"), json!(flag_id), json!(".shell echo pwned")],
            )
            .unwrap()
            .unwrap();
        assert_eq!(flag_res["status"], "blocked-target");

        if let Some(sqlite_bin) = find_executable("sqlite3") {
            let init = Command::new(&sqlite_bin)
                .arg(&db_path)
                .arg("CREATE TABLE items(id INT, label TEXT); INSERT INTO items VALUES (1, 'ok');")
                .status();
            if init.is_ok_and(|s| s.success()) {
                let saved = svc
                    .handle_invoke(
                        "sql-db:save",
                        &[json!({
                            "engine": "sqlite",
                            "name": "Sample",
                            "path": db_path.to_string_lossy()
                        })],
                    )
                    .unwrap()
                    .unwrap();
                let cid = saved["connection"]["id"].as_str().unwrap().to_string();

                let test_ok = svc
                    .handle_invoke("sql-db:test", &[json!({ "connectionId": cid })])
                    .unwrap()
                    .unwrap();
                assert_eq!(test_ok["ok"], true);
                assert!(test_ok["totalMs"].is_u64());

                // Valid query works via `path` field.
                let ok_res = svc
                    .handle_invoke(
                        "sql-db:execute",
                        &[
                            json!("r1"),
                            json!(cid),
                            json!("SELECT id, label FROM items;"),
                        ],
                    )
                    .unwrap()
                    .unwrap();
                assert_eq!(ok_res["status"], "success");
                assert_eq!(ok_res["rowCount"], 1);
                assert_eq!(ok_res["rows"][0]["label"], "ok");

                // Dot-command rejected.
                let dot_res = svc
                    .handle_invoke(
                        "sql-db:execute",
                        &[json!("r2"), json!(cid), json!(".shell echo NOPE")],
                    )
                    .unwrap()
                    .unwrap();
                assert_eq!(dot_res["status"], "sql-error");

                // ATTACH DATABASE rejected in -safe mode.
                let attach_sql = format!(
                    "ATTACH DATABASE '{}' AS other; SELECT 1;",
                    db_path.to_string_lossy()
                );
                let attach_res = svc
                    .handle_invoke(
                        "sql-db:execute",
                        &[json!("r3"), json!(cid), json!(attach_sql)],
                    )
                    .unwrap()
                    .unwrap();
                assert_eq!(attach_res["status"], "sql-error");
            }
        }

        let _ = fs::remove_dir_all(&user_data);
        let _ = fs::remove_dir_all(&proj);
    }
}
