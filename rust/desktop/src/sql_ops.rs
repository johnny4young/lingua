use std::collections::HashMap;
use std::env;
use std::fs;
use std::net::{TcpStream, ToSocketAddrs};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime};

use serde_json::{Map, Value, json};

use crate::fs_ops::{DialogBackend, system_time_to_iso};
use crate::fs_permissions::FsSandbox;
use crate::ipc::generate_uuid_v4;
use crate::runners::find_executable;

const CONNECTIONS_FILE: &str = "sql-connections.json";
const MAX_SAVED_CONNECTIONS: usize = 64;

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

pub struct SqlService {
    user_data_dir: PathBuf,
    sandbox: Arc<FsSandbox>,
    dialogs: Arc<dyn DialogBackend>,
    mounted_folder: Mutex<Option<MountedFolder>>,
    saved_connections: Mutex<Vec<Value>>,
    adhoc_connections: Mutex<Vec<Value>>,
    session_secrets: Mutex<HashMap<String, StoredSecrets>>,
    trusted_host_keys: Mutex<HashMap<String, String>>,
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
            "sql-db:cancel" => Some(Ok(json!({ "cancelled": false }))),
            "sql-db:close-run" => Some(Ok(Value::Null)),
            "sql-db:estimate" => Some(Ok(json!({ "ok": false, "error": "unavailable" }))),
            "sql-db:pick-file" => Some(Ok(self.pick_file(args))),
            "sql-db:introspect" => Some(Ok(json!({
                "ok": false,
                "error": "Database introspection is not yet wired for remote engines in the Rust shell.",
            }))),
            "sql-db:import-file" => Some(Ok(json!({ "ok": false, "reason": "unavailable" }))),
            "sql-db:import-env" => Some(Ok(self.import_env(args))),
            "sql-db:export" => Some(Ok(self.export_catalog())),
            "sql-db:apply-edits" => Some(Ok(json!({
                "ok": false,
                "reason": "unsupported",
                "message": "Row edits are not yet wired in the Rust desktop shell.",
            }))),
            "sql-db:stage-remote" => Some(Ok(json!({
                "ok": false,
                "error": "Remote table staging is not yet wired in the Rust desktop shell.",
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
        if self.sandbox.is_path_blocked(&chosen) {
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
        let Some(engine) = draft
            .get("engine")
            .and_then(Value::as_str)
            .filter(|e| matches!(*e, "postgres" | "mysql" | "sqlite" | "mssql" | "duckdb"))
        else {
            return json!({ "ok": false, "reason": "invalid" });
        };
        let name = draft
            .get("name")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("Connection");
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

        let id = if let Some(id) = existing_id {
            if !guard
                .iter()
                .any(|c| c.get("id").and_then(Value::as_str) == Some(id))
            {
                return json!({ "ok": false, "reason": "not-found" });
            }
            id.to_string()
        } else {
            if guard.len() >= MAX_SAVED_CONNECTIONS {
                return json!({ "ok": false, "reason": "quota" });
            }
            generate_uuid_v4()
        };

        let mut record = draft.clone();
        record.insert("version".to_string(), json!(1));
        record.insert("id".to_string(), Value::String(id.clone()));
        record.insert("engine".to_string(), Value::String(engine.to_string()));
        record.insert("name".to_string(), Value::String(name.to_string()));
        record
            .entry("createdAt".to_string())
            .or_insert_with(|| Value::String(now.clone()));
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

        if password.is_some() || ssh_password.is_some() {
            let mut secrets = self.session_secrets.lock().expect("sql secrets mutex");
            let entry = secrets.entry(id).or_default();
            if let Some(pw) = password {
                entry.database = Some(pw.to_string());
            }
            if let Some(spw) = ssh_password {
                entry.ssh = Some(spw.to_string());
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
        let id = generate_uuid_v4();
        let now = system_time_to_iso(Some(SystemTime::now()));
        let mut record = draft.clone();
        record.insert("version".to_string(), json!(1));
        record.insert("id".to_string(), Value::String(id.clone()));
        record.insert("createdAt".to_string(), Value::String(now.clone()));
        record.insert("updatedAt".to_string(), Value::String(now));
        let val = Value::Object(record);

        if let Some(pw) = args
            .get(1)
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
        {
            self.session_secrets
                .lock()
                .expect("sql secrets mutex")
                .entry(id.clone())
                .or_default()
                .database = Some(pw.to_string());
        }
        if let Some(spw) = args
            .get(2)
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
        {
            self.session_secrets
                .lock()
                .expect("sql secrets mutex")
                .entry(id)
                .or_default()
                .ssh = Some(spw.to_string());
        }
        self.adhoc_connections
            .lock()
            .expect("adhoc_connections mutex")
            .push(val.clone());
        json!({ "ok": true, "connection": self.decorate_view(&val) })
    }

    fn session_password(&self, args: &[Value]) -> Value {
        let (Some(id), Some(pw)) = (
            args.first()
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty()),
            args.get(1).and_then(Value::as_str),
        ) else {
            return json!({ "ok": false });
        };
        let kind = args.get(2).and_then(Value::as_str).unwrap_or("database");
        let mut secrets = self.session_secrets.lock().expect("sql secrets mutex");
        let entry = secrets.entry(id.to_string()).or_default();
        if kind == "ssh" {
            entry.ssh = Some(pw.to_string());
        } else {
            entry.database = Some(pw.to_string());
        }
        json!({ "ok": true })
    }

    fn trust_host_key(&self, args: &[Value]) -> Value {
        let (Some(host), Some(port), Some(fp)) = (
            args.first().and_then(Value::as_str),
            args.get(1).and_then(Value::as_u64),
            args.get(2).and_then(Value::as_str),
        ) else {
            return json!({ "ok": false });
        };
        self.trusted_host_keys
            .lock()
            .expect("trusted_host_keys mutex")
            .insert(format!("{host}:{port}"), fp.to_string());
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
        if self.sandbox.is_path_blocked(&chosen) {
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
        let Some(target) = args.first() else {
            return json!({ "ok": false, "steps": [] });
        };
        let Some(conn) = self.lookup_target(target) else {
            return json!({
                "ok": false,
                "steps": [{ "id": "resolve", "status": "failed", "detail": "Connection not found." }]
            });
        };
        let engine = conn.get("engine").and_then(Value::as_str).unwrap_or("");
        if engine == "sqlite" || engine == "duckdb" {
            let file_path = conn
                .get("filePath")
                .or_else(|| conn.get("database"))
                .and_then(Value::as_str)
                .unwrap_or("");
            if file_path.is_empty() {
                return json!({
                    "ok": false,
                    "steps": [{ "id": "file", "status": "failed", "detail": "Missing database file path." }]
                });
            }
            let p = Path::new(file_path);
            if self.sandbox.is_blocked_lexical_or_real(p) {
                return json!({
                    "ok": false,
                    "steps": [{ "id": "policy", "status": "failed", "detail": "Path is blocked by filesystem policy." }]
                });
            }
            if !p.is_file() {
                return json!({
                    "ok": false,
                    "steps": [{ "id": "file", "status": "failed", "detail": "Database file does not exist." }]
                });
            }
            return json!({
                "ok": true,
                "steps": [
                    { "id": "policy", "status": "ok" },
                    { "id": "file", "status": "ok" }
                ]
            });
        }

        let host = conn.get("host").and_then(Value::as_str).unwrap_or("");
        let port = conn
            .get("port")
            .and_then(Value::as_u64)
            .unwrap_or(match engine {
                "postgres" => 5432,
                "mysql" => 3306,
                "mssql" => 1433,
                _ => 5432,
            }) as u16;
        if host.is_empty() {
            return json!({
                "ok": false,
                "steps": [{ "id": "resolve", "status": "failed", "detail": "Host is empty." }]
            });
        }
        let start = Instant::now();
        let Ok(mut addrs) = (host, port).to_socket_addrs() else {
            return json!({
                "ok": false,
                "steps": [{ "id": "resolve", "status": "failed", "ms": start.elapsed().as_millis() as u64, "detail": "Could not resolve hostname." }]
            });
        };
        let Some(addr) = addrs.next() else {
            return json!({
                "ok": false,
                "steps": [{ "id": "resolve", "status": "failed", "detail": "No addresses returned." }]
            });
        };
        let resolve_ms = start.elapsed().as_millis() as u64;
        let tcp_start = Instant::now();
        match TcpStream::connect_timeout(&addr, Duration::from_secs(5)) {
            Ok(_) => json!({
                "ok": true,
                "steps": [
                    { "id": "resolve", "status": "ok", "ms": resolve_ms },
                    { "id": "tcp", "status": "ok", "ms": tcp_start.elapsed().as_millis() as u64 }
                ]
            }),
            Err(err) => json!({
                "ok": false,
                "steps": [
                    { "id": "resolve", "status": "ok", "ms": resolve_ms },
                    { "id": "tcp", "status": "failed", "ms": tcp_start.elapsed().as_millis() as u64, "detail": err.to_string() }
                ]
            }),
        }
    }

    fn execute(&self, args: &[Value]) -> Value {
        let conn_id = args.get(1).and_then(Value::as_str).unwrap_or("");
        let sql = args.get(2).and_then(Value::as_str).unwrap_or("");
        let started = Instant::now();

        let Some(conn) = self.lookup_target(&json!({ "connectionId": conn_id })) else {
            return failed_sql_run("postgres", 0, "Connection not found.");
        };
        let engine = conn
            .get("engine")
            .and_then(Value::as_str)
            .unwrap_or("postgres");

        if engine == "sqlite" {
            let file_path = conn
                .get("filePath")
                .or_else(|| conn.get("database"))
                .and_then(Value::as_str)
                .unwrap_or("");
            let p = Path::new(file_path);
            if file_path.is_empty() || self.sandbox.is_blocked_lexical_or_real(p) {
                return failed_sql_run("sqlite", 0, "SQLite file path is invalid or blocked.");
            }
            let Some(sqlite_bin) = find_executable("sqlite3") else {
                return failed_sql_run("sqlite", 0, "sqlite3 binary not found on PATH.");
            };
            let out = Command::new(sqlite_bin)
                .args(["-readonly", "-json", file_path, sql])
                .stdin(Stdio::null())
                .output();
            let elapsed = started.elapsed().as_millis() as u64;
            match out {
                Ok(o) if o.status.success() => {
                    let raw = String::from_utf8_lossy(&o.stdout);
                    let rows: Vec<Value> = serde_json::from_str(raw.trim()).unwrap_or_default();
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
                Ok(o) => {
                    let msg = String::from_utf8_lossy(&o.stderr).trim().to_string();
                    return failed_sql_run(
                        "sqlite",
                        elapsed,
                        if msg.is_empty() {
                            "SQLite query failed."
                        } else {
                            &msg
                        },
                    );
                }
                Err(err) => return failed_sql_run("sqlite", elapsed, &err.to_string()),
            }
        }

        failed_sql_run(
            engine,
            started.elapsed().as_millis() as u64,
            &format!("Native {engine} query driver is not yet wired in the Rust desktop shell."),
        )
    }

    fn import_env(&self, args: &[Value]) -> Value {
        let Some(root_id) = args
            .first()
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
        else {
            return json!({ "ok": false, "connections": [] });
        };
        let Ok(resolved) = self.sandbox.resolve_capability_path(root_id, ".env") else {
            return json!({ "ok": true, "connections": [] });
        };
        let Ok(raw) = fs::read_to_string(&resolved.absolute_path) else {
            return json!({ "ok": true, "connections": [] });
        };
        let mut found = Vec::new();
        for line in raw.lines() {
            let trimmed = line.trim();
            if trimmed.is_empty() || trimmed.starts_with('#') {
                continue;
            }
            if let Some((k, v)) = trimmed.split_once('=') {
                let val = v.trim().trim_matches(['"', '\'']);
                if val.starts_with("postgres://")
                    || val.starts_with("postgresql://")
                    || val.starts_with("mysql://")
                {
                    found.push(json!({
                        "key": k.trim(),
                        "engine": if val.starts_with("mysql://") { "mysql" } else { "postgres" },
                    }));
                }
            }
        }
        json!({ "ok": true, "connections": found })
    }

    fn export_catalog(&self) -> Value {
        let saved = self
            .saved_connections
            .lock()
            .expect("saved_connections mutex")
            .clone();
        json!({
            "version": 1,
            "exportedAt": system_time_to_iso(Some(SystemTime::now())),
            "connections": saved,
        })
    }
}

fn failed_sql_run(engine: &str, duration_ms: u64, message: &str) -> Value {
    json!({
        "status": "error",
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
        .unwrap_or_default()
}

fn persist_connections(user_data_dir: &Path, connections: &[Value]) {
    let _ = fs::create_dir_all(user_data_dir);
    let target = user_data_dir.join(CONNECTIONS_FILE);
    let tmp = user_data_dir.join(format!(".sql-connections.{}.tmp", std::process::id()));
    let payload = json!({ "version": 1, "connections": connections });
    if let Ok(text) = serde_json::to_string_pretty(&payload)
        && fs::write(&tmp, format!("{text}\n")).is_ok()
    {
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(&tmp, fs::Permissions::from_mode(0o600));
        }
        let _ = fs::rename(&tmp, &target);
    }
}

fn read_ssh_alias(alias: &str) -> Option<Value> {
    let home = env::var_os("HOME").or_else(|| env::var_os("USERPROFILE"))?;
    let cfg_path = PathBuf::from(home).join(".ssh").join("config");
    let raw = fs::read_to_string(cfg_path).ok()?;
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
        if key.eq_ignore_ascii_case("host") {
            in_block = rest.contains(&alias);
            if in_block {
                matched = true;
            }
            continue;
        }
        if !in_block || rest.is_empty() {
            continue;
        }
        let val = rest.join(" ");
        match key.to_ascii_lowercase().as_str() {
            "hostname" => {
                out.insert("hostName".to_string(), Value::String(val));
            }
            "user" => {
                out.insert("user".to_string(), Value::String(val));
            }
            "port" => {
                if let Ok(p) = val.parse::<u16>() {
                    out.insert("port".to_string(), json!(p));
                }
            }
            "identityfile" => {
                out.insert("identityFile".to_string(), Value::String(val));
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

        // Save connection with password; catalog view reports hasPassword without leaking secret.
        let saved = svc
            .handle_invoke(
                "sql-db:save",
                &[
                    json!({ "engine": "postgres", "name": "Local PG", "host": "127.0.0.1", "port": 5432 }),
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
}
