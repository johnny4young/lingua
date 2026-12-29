use std::fs;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, SystemTime};

use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use crate::fs_ops::{FsService, PushSender, system_time_to_iso};
use crate::fs_permissions::{FsSandbox, ResolvedCapability};

const MAX_MCP_BODY_BYTES: usize = 1_048_576;
const MAX_MCP_HEADER_LINE_BYTES: usize = 8 * 1024;
const MAX_MCP_HEADERS: usize = 64;
const MAX_MCP_CONCURRENT_CONNECTIONS: usize = 32;
const MAX_MCP_READ_BYTES: usize = 256 * 1024;

const MCP_TOOLS: &[&str] = &[
    "lingua_project_info",
    "lingua_list_files",
    "lingua_read_file",
    "lingua_search_project",
];

struct RunningServer {
    root_id: String,
    port: u16,
    endpoint: String,
    access_token: String,
    project_name: String,
    started_at: String,
    request_count: Arc<AtomicU64>,
    tool_call_count: Arc<AtomicU64>,
    stop_flag: Arc<AtomicBool>,
}

impl RunningServer {
    fn to_state_json(&self) -> Value {
        json!({
            "status": "running",
            "endpoint": self.endpoint,
            "accessToken": self.access_token,
            "projectName": self.project_name,
            "startedAt": self.started_at,
            "requestCount": self.request_count.load(Ordering::Relaxed),
            "toolCallCount": self.tool_call_count.load(Ordering::Relaxed),
            "tools": MCP_TOOLS,
        })
    }
}

pub struct LocalMcpService {
    sandbox: Arc<FsSandbox>,
    fs_service: Arc<FsService>,
    push: PushSender,
    running: Mutex<Option<Arc<RunningServer>>>,
}

impl LocalMcpService {
    pub fn new(sandbox: Arc<FsSandbox>, fs_service: Arc<FsService>, push: PushSender) -> Self {
        Self {
            sandbox,
            fs_service,
            push,
            running: Mutex::new(None),
        }
    }

    pub fn handle_invoke(&self, channel: &str, args: &[Value]) -> Option<Result<Value, String>> {
        match channel {
            "local-mcp:get-state" => Some(Ok(self.get_state())),
            "local-mcp:start" => Some(Ok(self.start(args))),
            "local-mcp:stop" => Some(Ok(self.stop_with_reason("user"))),
            _ => None,
        }
    }

    pub fn stop_for_root(&self, root_id: &str) {
        let stopped = {
            let mut guard = self.running.lock().expect("local_mcp running mutex");
            if guard.as_ref().is_some_and(|s| s.root_id == root_id) {
                if let Some(server) = guard.take() {
                    server.stop_flag.store(true, Ordering::SeqCst);
                }
                true
            } else {
                false
            }
        };
        if stopped {
            let state = json!({ "status": "stopped", "reason": "project-revoked" });
            (self.push)("local-mcp:state-changed", state);
        }
    }

    pub fn stop_all(&self) {
        if let Some(server) = self.running.lock().expect("local_mcp running mutex").take() {
            server.stop_flag.store(true, Ordering::SeqCst);
        }
    }

    fn get_state(&self) -> Value {
        if let Some(server) = self
            .running
            .lock()
            .expect("local_mcp running mutex")
            .as_ref()
        {
            server.to_state_json()
        } else {
            json!({ "status": "stopped" })
        }
    }

    fn stop_with_reason(&self, reason: &str) -> Value {
        let prev = self.running.lock().expect("local_mcp running mutex").take();
        if let Some(server) = prev {
            server.stop_flag.store(true, Ordering::SeqCst);
        }
        let state = json!({ "status": "stopped", "reason": reason });
        (self.push)("local-mcp:state-changed", state.clone());
        state
    }

    fn start(&self, args: &[Value]) -> Value {
        let ack_ok = args
            .get(1)
            .and_then(|v| v.get("readOnlySourceAccess"))
            .and_then(Value::as_bool)
            == Some(true);
        if !ack_ok {
            return json!({ "ok": false, "reason": "invalid-acknowledgement" });
        }

        let Some(root_id) = args
            .first()
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
        else {
            return json!({ "ok": false, "reason": "invalid-project" });
        };
        let Ok(resolved) = self.sandbox.resolve_capability_path(root_id, "") else {
            return json!({ "ok": false, "reason": "invalid-project" });
        };
        if !resolved.absolute_path.is_dir() {
            return json!({ "ok": false, "reason": "invalid-project" });
        }

        let listener = match TcpListener::bind("127.0.0.1:0") {
            Ok(l) => l,
            Err(_) => return json!({ "ok": false, "reason": "listen-failed" }),
        };
        let _ = listener.set_nonblocking(true);
        let Ok(addr) = listener.local_addr() else {
            return json!({ "ok": false, "reason": "listen-failed" });
        };

        let Ok(access_token) = generate_hex_token(32) else {
            return json!({ "ok": false, "reason": "listen-failed" });
        };

        let project_name = resolved
            .absolute_path
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_else(|| "project".to_string());
        let server = Arc::new(RunningServer {
            root_id: root_id.to_string(),
            port: addr.port(),
            endpoint: format!("http://127.0.0.1:{}/mcp", addr.port()),
            access_token,
            project_name,
            started_at: system_time_to_iso(Some(SystemTime::now())),
            request_count: Arc::new(AtomicU64::new(0)),
            tool_call_count: Arc::new(AtomicU64::new(0)),
            stop_flag: Arc::new(AtomicBool::new(false)),
        });

        // Swap under a single lock acquisition so concurrent `start` calls cannot orphan servers.
        {
            let mut guard = self.running.lock().expect("local_mcp running mutex");
            if let Some(prev) = guard.replace(Arc::clone(&server)) {
                prev.stop_flag.store(true, Ordering::SeqCst);
            }
        }
        // A project revoked before the swap found no server to stop.
        if self.sandbox.resolve_capability_path(root_id, "").is_err() {
            self.stop_for_root(root_id);
            return json!({ "ok": false, "reason": "invalid-project" });
        }
        let state = server.to_state_json();
        (self.push)("local-mcp:state-changed", state.clone());

        let srv_ref = Arc::clone(&server);
        let fs_ref = Arc::clone(&self.fs_service);
        let sandbox_ref = Arc::clone(&self.sandbox);
        let root_path = resolved.absolute_path;
        let active_conns = Arc::new(AtomicUsize::new(0));
        thread::spawn(move || {
            while !srv_ref.stop_flag.load(Ordering::SeqCst) {
                match listener.accept() {
                    Ok((mut stream, _)) => {
                        if active_conns.load(Ordering::SeqCst) >= MAX_MCP_CONCURRENT_CONNECTIONS {
                            write_http_json(
                                &mut stream,
                                503,
                                "Service Unavailable",
                                &json!({ "error": "too-many-connections" }),
                            );
                            continue;
                        }
                        let s = Arc::clone(&srv_ref);
                        let fs_svc = Arc::clone(&fs_ref);
                        let sb = Arc::clone(&sandbox_ref);
                        let rp = root_path.clone();
                        let conns = Arc::clone(&active_conns);
                        conns.fetch_add(1, Ordering::SeqCst);
                        thread::spawn(move || {
                            handle_http_connection(stream, &s, &sb, &fs_svc, &rp);
                            conns.fetch_sub(1, Ordering::SeqCst);
                        });
                    }
                    Err(err) if err.kind() == std::io::ErrorKind::WouldBlock => {
                        thread::sleep(Duration::from_millis(25));
                    }
                    Err(_) => break,
                }
            }
        });

        json!({ "ok": true, "state": state })
    }
}

fn read_bounded_line(
    reader: &mut BufReader<TcpStream>,
    max_len: usize,
) -> Result<Option<String>, ()> {
    let mut buf = Vec::new();
    loop {
        let available = reader.fill_buf().map_err(|_| ())?;
        if available.is_empty() {
            if buf.is_empty() {
                return Ok(None);
            }
            return String::from_utf8(buf).map(Some).map_err(|_| ());
        }
        if let Some(pos) = available.iter().position(|&b| b == b'\n') {
            if buf.len() + pos + 1 > max_len {
                return Err(());
            }
            buf.extend_from_slice(&available[..=pos]);
            reader.consume(pos + 1);
            return String::from_utf8(buf).map(Some).map_err(|_| ());
        }
        if buf.len() + available.len() > max_len {
            return Err(());
        }
        buf.extend_from_slice(available);
        let len = available.len();
        reader.consume(len);
    }
}

fn is_allowed_loopback_host(host: &str, port: u16) -> bool {
    let lower = host.trim().to_ascii_lowercase();
    lower == format!("127.0.0.1:{port}")
        || lower == format!("localhost:{port}")
        || lower == format!("[::1]:{port}")
}

fn is_allowed_loopback_origin(origin: &str) -> bool {
    let Ok(parsed) = url::Url::parse(origin) else {
        return false;
    };
    if parsed.scheme() != "http" && parsed.scheme() != "https" {
        return false;
    }
    matches!(
        parsed.host_str().map(str::to_ascii_lowercase).as_deref(),
        Some("127.0.0.1" | "localhost" | "[::1]")
    )
}

fn constant_time_token_eq(expected: &str, actual: &str) -> bool {
    let expected_hash = Sha256::digest(expected.as_bytes());
    let actual_hash = Sha256::digest(actual.as_bytes());
    let mut diff = 0u8;
    for (a, b) in expected_hash.iter().zip(actual_hash.iter()) {
        diff |= a ^ b;
    }
    diff == 0
}

fn handle_http_connection(
    mut stream: TcpStream,
    server: &RunningServer,
    sandbox: &FsSandbox,
    fs_service: &FsService,
    root_path: &Path,
) {
    let _ = stream.set_nonblocking(false);
    let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
    let mut reader = BufReader::new(match stream.try_clone() {
        Ok(s) => s,
        Err(_) => return,
    });

    let request_line = match read_bounded_line(&mut reader, MAX_MCP_HEADER_LINE_BYTES) {
        Ok(Some(line)) if !line.trim().is_empty() => line,
        Ok(_) => return,
        Err(()) => {
            write_http_json(
                &mut stream,
                431,
                "Request Header Fields Too Large",
                &json!({ "error": "header-too-large" }),
            );
            return;
        }
    };
    let parts: Vec<&str> = request_line.split_whitespace().collect();
    if parts.len() < 2 {
        write_http_json(
            &mut stream,
            400,
            "Bad Request",
            &json!({ "error": "invalid-request-line" }),
        );
        return;
    }
    let method = parts[0];
    let path = parts[1];

    let mut content_length: Option<usize> = None;
    let mut auth_header: Option<String> = None;
    let mut host_header: Option<String> = None;
    let mut origin_header: Option<String> = None;
    let mut header_count = 0usize;
    loop {
        let line = match read_bounded_line(&mut reader, MAX_MCP_HEADER_LINE_BYTES) {
            Ok(Some(l)) => l,
            Ok(None) => break,
            Err(()) => {
                write_http_json(
                    &mut stream,
                    431,
                    "Request Header Fields Too Large",
                    &json!({ "error": "header-too-large" }),
                );
                return;
            }
        };
        let trimmed = line.trim();
        if trimmed.is_empty() {
            break;
        }
        header_count += 1;
        if header_count > MAX_MCP_HEADERS {
            write_http_json(
                &mut stream,
                431,
                "Request Header Fields Too Large",
                &json!({ "error": "too-many-headers" }),
            );
            return;
        }
        if let Some((k, v)) = trimmed.split_once(':') {
            let key = k.trim().to_ascii_lowercase();
            let val = v.trim();
            match key.as_str() {
                "content-length" => {
                    if content_length.is_some() {
                        write_http_json(
                            &mut stream,
                            400,
                            "Bad Request",
                            &json!({ "error": "duplicate-content-length" }),
                        );
                        return;
                    }
                    let Ok(parsed_len) = val.parse::<usize>() else {
                        write_http_json(
                            &mut stream,
                            400,
                            "Bad Request",
                            &json!({ "error": "invalid-content-length" }),
                        );
                        return;
                    };
                    if parsed_len > MAX_MCP_BODY_BYTES {
                        write_http_json(
                            &mut stream,
                            413,
                            "Payload Too Large",
                            &json!({ "error": "payload-too-large" }),
                        );
                        return;
                    }
                    content_length = Some(parsed_len);
                }
                "authorization" => auth_header = Some(val.to_string()),
                "host" => host_header = Some(val.to_string()),
                "origin" => origin_header = Some(val.to_string()),
                _ => {}
            }
        }
    }

    // Reject DNS-rebinding Host headers and cross-origin browser requests before auth.
    let Some(host_val) = host_header.as_deref() else {
        write_http_json(
            &mut stream,
            403,
            "Forbidden",
            &json!({ "error": "forbidden-host" }),
        );
        return;
    };
    if !is_allowed_loopback_host(host_val, server.port) {
        write_http_json(
            &mut stream,
            403,
            "Forbidden",
            &json!({ "error": "forbidden-host" }),
        );
        return;
    }
    if let Some(origin_val) = origin_header.as_deref()
        && !is_allowed_loopback_origin(origin_val)
    {
        write_http_json(
            &mut stream,
            403,
            "Forbidden",
            &json!({ "error": "forbidden-origin" }),
        );
        return;
    }

    let expected_auth = format!("Bearer {}", server.access_token);
    let auth_ok = auth_header
        .as_deref()
        .is_some_and(|supplied| constant_time_token_eq(&expected_auth, supplied));
    if !auth_ok {
        write_http_json(
            &mut stream,
            401,
            "Unauthorized",
            &json!({ "error": "unauthorized" }),
        );
        return;
    }

    if method != "POST" || path != "/mcp" {
        write_http_json(
            &mut stream,
            404,
            "Not Found",
            &json!({ "error": "not-found" }),
        );
        return;
    }

    let body_len = content_length.unwrap_or(0);
    let mut body = vec![0u8; body_len];
    if body_len > 0 && reader.read_exact(&mut body).is_err() {
        write_http_json(
            &mut stream,
            400,
            "Bad Request",
            &json!({ "error": "invalid-body" }),
        );
        return;
    }

    server.request_count.fetch_add(1, Ordering::Relaxed);
    let Ok(req_json) = serde_json::from_slice::<Value>(&body) else {
        write_http_json(
            &mut stream,
            400,
            "Bad Request",
            &json!({ "jsonrpc": "2.0", "error": { "code": -32700, "message": "Parse error" } }),
        );
        return;
    };

    let id = req_json.get("id").cloned().unwrap_or(Value::Null);
    let rpc_method = req_json.get("method").and_then(Value::as_str).unwrap_or("");
    let params = req_json.get("params").cloned().unwrap_or(Value::Null);

    let reply = match rpc_method {
        "initialize" => json!({
            "jsonrpc": "2.0",
            "id": id,
            "result": {
                "protocolVersion": "2025-03-26",
                "serverInfo": { "name": "lingua-local-mcp", "version": env!("LINGUA_DESKTOP_VERSION") },
                "capabilities": { "tools": {} },
            },
        }),
        "tools/list" => json!({
            "jsonrpc": "2.0",
            "id": id,
            "result": {
                "tools": [
                    { "name": "lingua_project_info", "description": "Return approved project metadata", "inputSchema": { "type": "object", "properties": {} } },
                    { "name": "lingua_list_files", "description": "List visible files in the approved project", "inputSchema": { "type": "object", "properties": { "relativePath": { "type": "string" } } } },
                    { "name": "lingua_read_file", "description": "Read a UTF-8 file inside the approved project", "inputSchema": { "type": "object", "properties": { "relativePath": { "type": "string" } }, "required": ["relativePath"] } },
                    { "name": "lingua_search_project", "description": "Search text inside the approved project", "inputSchema": { "type": "object", "properties": { "query": { "type": "string" } }, "required": ["query"] } },
                ],
            },
        }),
        "tools/call" => {
            server.tool_call_count.fetch_add(1, Ordering::Relaxed);
            let tool_name = params.get("name").and_then(Value::as_str).unwrap_or("");
            let tool_args = params.get("arguments").cloned().unwrap_or(json!({}));
            dispatch_mcp_tool(
                id, tool_name, &tool_args, server, sandbox, fs_service, root_path,
            )
        }
        _ => json!({
            "jsonrpc": "2.0",
            "id": id,
            "error": { "code": -32601, "message": format!("Method not found: {rpc_method}") },
        }),
    };

    write_http_json(&mut stream, 200, "OK", &reply);
}

/// Mirror `isLocalMcpSensitivePath` (`src/main/localMcpTools.ts`) so secret files
/// are never listed, read, or searched over local MCP. File names count only for the last
/// segment; `is_hidden_from_walk` applies them to folders too.
fn is_local_mcp_sensitive_path(rel_path: &str) -> bool {
    let normalized = rel_path.replace('\\', "/").to_ascii_lowercase();
    let mut segments = normalized.split('/').filter(|s| !s.is_empty());
    if segments.clone().any(|segment| {
        matches!(
            segment,
            ".ssh" | ".aws" | ".docker" | ".kube" | ".gnupg" | ".git"
        )
    }) {
        return true;
    }
    let name = segments.next_back().unwrap_or("");
    matches!(
        name,
        ".env"
            | ".envrc"
            | ".htpasswd"
            | ".my.cnf"
            | ".pgpass"
            | "_netrc"
            | ".npmrc"
            | ".pypirc"
            | ".netrc"
            | ".yarnrc"
            | ".yarnrc.yml"
            | ".git-credentials"
            | "credentials"
            | "credentials.json"
            | "kubeconfig"
            | "secrets"
            | "service-account.json"
            | "service_account.json"
            | "token"
            | "tokens.json"
            | "id_rsa"
            | "id_dsa"
            | "id_ecdsa"
            | "id_ecdsa_sk"
            | "id_ed25519"
            | "id_ed25519_sk"
    ) || [
        ".env.",
        "secrets.",
        "service-account-",
        "id_rsa.",
        "id_ed25519.",
    ]
    .iter()
    .any(|prefix| name.starts_with(prefix))
        || [".pem", ".key", ".p12", ".pfx", ".jks", ".keystore", ".kdbx"]
            .iter()
            .any(|extension| name.ends_with(extension))
}

/// Whether a list or search below `base` leaves the path out. Like Electron's, they judge
/// each folder they meet, so they never enter one with a secret name.
fn is_hidden_from_walk(path: &str, base: &str) -> bool {
    let known = if path.starts_with(base) {
        base.len()
    } else {
        0
    };
    let folder_ends = path.match_indices('/').map(|(end, _)| end);
    folder_ends
        .chain([path.len()])
        .any(|end| end > known && is_local_mcp_sensitive_path(&path[..end]))
}

const SENSITIVE_PATH_MESSAGE: &str = "Access to sensitive path is blocked by local MCP policy.";

/// Resolve a path the client may read, checking both the requested name and the
/// real location, so a harmless-looking link cannot reach a secret file.
fn resolve_readable_path(
    sandbox: &FsSandbox,
    root_id: &str,
    root_path: &Path,
    rel: &str,
) -> Result<ResolvedCapability, String> {
    if is_local_mcp_sensitive_path(rel) {
        return Err(SENSITIVE_PATH_MESSAGE.to_string());
    }
    let resolved = sandbox
        .resolve_capability_path(root_id, rel)
        .map_err(|code| code.message())?;
    let real_root = fs::canonicalize(root_path).unwrap_or_else(|_| root_path.to_path_buf());
    let real_rel = resolved
        .absolute_path
        .strip_prefix(&real_root)
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or_else(|_| rel.to_string());
    if is_local_mcp_sensitive_path(&real_rel) {
        return Err(SENSITIVE_PATH_MESSAGE.to_string());
    }
    Ok(resolved)
}

/// Drop secret files from a list of `{ relativePath }` entries, and any entry of another shape.
fn retain_visible_entries(list: Option<&mut Value>, base: &str) {
    if let Some(entries) = list.and_then(Value::as_array_mut) {
        entries.retain(|entry| {
            entry
                .get("relativePath")
                .and_then(Value::as_str)
                .is_some_and(|p| !is_hidden_from_walk(p, base))
        });
    }
}

fn dispatch_mcp_tool(
    id: Value,
    tool_name: &str,
    args: &Value,
    server: &RunningServer,
    sandbox: &FsSandbox,
    fs_service: &FsService,
    root_path: &Path,
) -> Value {
    let outcome: Result<String, String> = match tool_name {
        "lingua_project_info" => Ok(json!({
            "projectName": server.project_name,
            "rootExists": fs::metadata(root_path).is_ok(),
            "readOnly": true,
        })
        .to_string()),
        "lingua_list_files" => {
            let rel = args
                .get("path")
                .or_else(|| args.get("relativePath"))
                .and_then(Value::as_str)
                .unwrap_or("");
            if let Err(message) = resolve_readable_path(sandbox, &server.root_id, root_path, rel) {
                Err(message)
            } else {
                fs_service
                    .handle_invoke("fs:listAllFiles", &[json!(server.root_id), json!(rel)])
                    .unwrap_or_else(|| Err("unavailable".to_string()))
                    .map(|mut v| {
                        retain_visible_entries(Some(&mut v), rel);
                        v.to_string()
                    })
            }
        }
        "lingua_read_file" => {
            let rel = args
                .get("path")
                .or_else(|| args.get("relativePath"))
                .and_then(Value::as_str)
                .unwrap_or("");
            if rel.is_empty() {
                Err(SENSITIVE_PATH_MESSAGE.to_string())
            } else {
                match resolve_readable_path(sandbox, &server.root_id, root_path, rel) {
                    Err(message) => Err(message),
                    Ok(resolved) => {
                        let max_bytes = args
                            .get("maxBytes")
                            .and_then(Value::as_u64)
                            .map(|n| (n as usize).clamp(1, MAX_MCP_READ_BYTES))
                            .unwrap_or(MAX_MCP_READ_BYTES);
                        let offset = args.get("offset").and_then(Value::as_u64).unwrap_or(0);
                        match fs::File::open(&resolved.absolute_path) {
                            Ok(mut file) => {
                                use std::io::{Seek, SeekFrom};
                                if offset > 0 && file.seek(SeekFrom::Start(offset)).is_err() {
                                    Err("Failed to seek file.".to_string())
                                } else {
                                    let mut buf = Vec::new();
                                    if file.take(max_bytes as u64).read_to_end(&mut buf).is_err() {
                                        Err("Failed to read file.".to_string())
                                    } else if buf[..buf.len().min(8192)].contains(&0) {
                                        Err("Binary files cannot be read over local MCP."
                                            .to_string())
                                    } else {
                                        String::from_utf8(buf)
                                            .map_err(|_| "File is not valid UTF-8.".to_string())
                                    }
                                }
                            }
                            Err(err) => Err(err.to_string()),
                        }
                    }
                }
            }
        }
        "lingua_search_project" => {
            let query = args.get("query").and_then(Value::as_str).unwrap_or("");
            fs_service
                .search_visible_files(&[json!(server.root_id), json!(""), json!(query)], |path| {
                    !is_hidden_from_walk(path, "")
                })
                .map(|mut v| {
                    retain_visible_entries(v.get_mut("results"), "");
                    v.to_string()
                })
        }
        _ => Err(format!("Unknown tool: {tool_name}")),
    };

    match outcome {
        Ok(text) => json!({
            "jsonrpc": "2.0",
            "id": id,
            "result": {
                "content": [{ "type": "text", "text": text }],
                "isError": false,
            },
        }),
        Err(msg) => json!({
            "jsonrpc": "2.0",
            "id": id,
            "result": {
                "content": [{ "type": "text", "text": msg }],
                "isError": true,
            },
        }),
    }
}

fn write_http_json(stream: &mut TcpStream, status: u16, reason: &str, body: &Value) {
    let payload = body.to_string();
    let response = format!(
        "HTTP/1.1 {status} {reason}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
        payload.len(),
        payload
    );
    let _ = stream.write_all(response.as_bytes());
}

fn generate_hex_token(num_bytes: usize) -> Result<String, ()> {
    let mut bytes = vec![0u8; num_bytes];
    getrandom::getrandom(&mut bytes).map_err(|_| ())?;
    let mut out = String::with_capacity(num_bytes * 2);
    for b in bytes {
        use std::fmt::Write as _;
        let _ = write!(&mut out, "{b:02x}");
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::env;
    use std::time::UNIX_EPOCH;

    use crate::fs_ops::{DialogBackend, NativeDialogBackend};

    #[test]
    fn serves_authenticated_read_only_mcp_tools_over_loopback_and_stops_cleanly() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock")
            .as_nanos();
        let user_data = env::temp_dir().join(format!("lingua-mcp-data-{nanos}"));
        let proj = env::temp_dir().join(format!("lingua-mcp-proj-{nanos}"));
        fs::create_dir_all(&proj).expect("proj dir");
        fs::write(proj.join("hello.txt"), "hello-mcp").expect("hello.txt");

        let push: PushSender = Arc::new(|_, _| {});
        let sandbox = Arc::new(FsSandbox::new(&user_data));
        let (root_id, _) = sandbox.mint_root(&proj);
        let dialogs: Arc<dyn DialogBackend> = Arc::new(NativeDialogBackend::new(None));
        let fs_svc = Arc::new(FsService::new(
            Arc::clone(&sandbox),
            dialogs,
            Arc::clone(&push),
        ));
        let mcp = LocalMcpService::new(sandbox, fs_svc, push);

        // Missing acknowledgement fails.
        assert_eq!(
            mcp.handle_invoke("local-mcp:start", &[json!(root_id), json!({})])
                .unwrap()
                .unwrap()["reason"],
            "invalid-acknowledgement"
        );

        let started = mcp
            .handle_invoke(
                "local-mcp:start",
                &[json!(root_id), json!({ "readOnlySourceAccess": true })],
            )
            .unwrap()
            .unwrap();
        assert_eq!(started["ok"], true);
        let endpoint = started["state"]["endpoint"].as_str().unwrap().to_string();
        let token = started["state"]["accessToken"]
            .as_str()
            .unwrap()
            .to_string();

        let agent = ureq::Agent::config_builder()
            .http_status_as_error(false)
            .build()
            .new_agent();

        // Unauthenticated request returns 401.
        let unauth = agent
            .post(&endpoint)
            .send(r#"{"jsonrpc":"2.0","id":1,"method":"tools/list"}"#)
            .expect("unauth post");
        assert_eq!(unauth.status().as_u16(), 401);

        // Authorized tool call reads project file.
        let mut resp = agent
            .post(&endpoint)
            .header("Authorization", format!("Bearer {token}"))
            .send(
                json!({
                    "jsonrpc": "2.0",
                    "id": 2,
                    "method": "tools/call",
                    "params": {
                        "name": "lingua_read_file",
                        "arguments": { "relativePath": "hello.txt" }
                    }
                })
                .to_string(),
            )
            .expect("auth post");
        assert_eq!(resp.status().as_u16(), 200);
        let body: Value = serde_json::from_str(&resp.body_mut().read_to_string().unwrap()).unwrap();
        assert_eq!(body["result"]["content"][0]["text"], "hello-mcp");

        // Sensitive files (.env, *.pem) are blocked across read/list/search.
        fs::write(proj.join(".env"), "API_KEY=super-secret\n").unwrap();
        fs::write(proj.join("tls.pem"), "PRIVATE KEY").unwrap();
        let mut env_resp = agent
            .post(&endpoint)
            .header("Authorization", format!("Bearer {token}"))
            .send(
                json!({
                    "jsonrpc": "2.0",
                    "id": 3,
                    "method": "tools/call",
                    "params": { "name": "lingua_read_file", "arguments": { "path": ".env" } }
                })
                .to_string(),
            )
            .unwrap();
        let env_body: Value =
            serde_json::from_str(&env_resp.body_mut().read_to_string().unwrap()).unwrap();
        assert_eq!(env_body["result"]["isError"], true);

        for file in ["server.key", "token", "visible.txt"] {
            fs::write(proj.join(file), "API_KEY=super-secret\n").unwrap();
        }
        fs::create_dir_all(proj.join("config")).unwrap();
        fs::write(proj.join("config/secrets.yaml"), "API_KEY=super-secret\n").unwrap();
        #[cfg(unix)]
        {
            fs::create_dir_all(proj.join(".aws")).unwrap();
            fs::write(proj.join(".aws/profile.txt"), "API_KEY=super-secret\n").unwrap();
            std::os::unix::fs::symlink(proj.join(".aws"), proj.join("alias")).unwrap();
        }
        let call = |name: &str, arguments: Value| -> Value {
            let mut resp = agent
                .post(&endpoint)
                .header("Authorization", format!("Bearer {token}"))
                .send(
                    json!({
                        "jsonrpc": "2.0",
                        "id": 9,
                        "method": "tools/call",
                        "params": { "name": name, "arguments": arguments }
                    })
                    .to_string(),
                )
                .unwrap();
            serde_json::from_str(&resp.body_mut().read_to_string().unwrap()).unwrap()
        };
        for (tool, arguments) in [
            ("lingua_search_project", json!({ "query": "API_KEY" })),
            ("lingua_list_files", json!({})),
        ] {
            let body = call(tool, arguments);
            assert_eq!(body["result"]["isError"], false);
            let text = body["result"]["content"][0]["text"].as_str().unwrap();
            assert!(text.contains("visible.txt"), "{tool}: {text}");
            for secret in [".env", ".pem", ".key", "token", "secrets.yaml", ".aws"] {
                assert!(!text.contains(secret), "{tool} exposed {secret}: {text}");
            }
        }

        // Secret matches must not use up the search limit, and no walk enters a secret folder.
        for folder in ["aaa", "secrets/nested", "src/token"] {
            fs::create_dir_all(proj.join(folder)).unwrap();
        }
        for idx in 0..30 {
            fs::write(proj.join(format!("aaa/{idx}.pem")), "needle\n".repeat(25)).unwrap();
        }
        for file in [
            "secrets/db_password.txt",
            "secrets/nested/a.txt",
            "src/token/index.ts",
            "src/z.ts",
        ] {
            fs::write(proj.join(file), "needle\n").unwrap();
        }
        for (tool, arguments) in [
            ("lingua_search_project", json!({ "query": "needle" })),
            ("lingua_list_files", json!({})),
            ("lingua_list_files", json!({ "path": "src" })),
        ] {
            let found = call(tool, arguments);
            let text = found["result"]["content"][0]["text"].as_str().unwrap();
            assert!(text.contains("src/z.ts"), "{tool}: {text}");
            for secret in [".pem", "db_password", "secrets", "src/token"] {
                assert!(!text.contains(secret), "{tool} exposed {secret}: {text}");
            }
        }
        // Like Electron, a folder named by the client is judged by its own name.
        let nested = call("lingua_list_files", json!({ "path": "secrets/nested" }));
        assert!(
            nested.to_string().contains("secrets/nested/a.txt"),
            "{nested}"
        );
        let read = call("lingua_read_file", json!({ "path": "src/token/index.ts" }));
        assert_eq!(read["result"]["isError"], false);

        #[cfg(unix)]
        assert_eq!(
            call("lingua_list_files", json!({ "relativePath": "alias" }))["result"]["isError"],
            true
        );

        // Non-loopback Origin header and evil Host header return 403.
        let bad_origin = agent
            .post(&endpoint)
            .header("Origin", "https://evil.example")
            .header("Authorization", format!("Bearer {token}"))
            .send(r#"{"jsonrpc":"2.0","id":4,"method":"tools/list"}"#)
            .unwrap();
        assert_eq!(bad_origin.status().as_u16(), 403);

        let port: u16 = url::Url::parse(&endpoint).unwrap().port().unwrap();
        {
            let mut raw = TcpStream::connect(("127.0.0.1", port)).unwrap();
            raw.write_all(
                b"POST /mcp HTTP/1.1\r\nHost: evil.example:1234\r\nContent-Length: 2\r\n\r\n{}",
            )
            .unwrap();
            let mut reply = String::new();
            raw.read_to_string(&mut reply).unwrap();
            assert!(reply.starts_with("HTTP/1.1 403"));
        }
        {
            let mut raw = TcpStream::connect(("127.0.0.1", port)).unwrap();
            raw.write_all(
                format!(
                    "POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAuthorization: Bearer {token}\r\nContent-Length: 99999999\r\n\r\n"
                )
                .as_bytes(),
            )
            .unwrap();
            let mut reply = String::new();
            raw.read_to_string(&mut reply).unwrap();
            assert!(reply.starts_with("HTTP/1.1 413"));
        }

        let stopped = mcp.handle_invoke("local-mcp:stop", &[]).unwrap().unwrap();
        assert_eq!(stopped["status"], "stopped");

        let _ = fs::remove_dir_all(&user_data);
        let _ = fs::remove_dir_all(&proj);
    }

    #[test]
    fn covers_every_secret_name_the_electron_server_hides() {
        let source = include_str!("../../../src/main/localMcpTools.ts");
        let mut checked = 0;
        for set in [
            "SECRET_DIRECTORIES",
            "SECRET_FILE_NAMES",
            "SECRET_EXTENSIONS",
        ] {
            let start = source
                .find(&format!("const {set} = new Set(["))
                .expect("Electron secret set");
            let body = &source[start..start + source[start..].find("])").expect("set end")];
            for name in body.split('\'').skip(1).step_by(2) {
                let path = if set == "SECRET_EXTENSIONS" {
                    format!("certs/prod{name}")
                } else {
                    format!("nested/{name}")
                };
                assert!(is_local_mcp_sensitive_path(&path), "{path}");
                checked += 1;
            }
        }
        assert!(checked >= 20, "only {checked} names were compared");
        assert!(is_local_mcp_sensitive_path("config/secrets.yaml"));
        for folder in ["token", "credentials", "secrets"] {
            assert!(is_local_mcp_sensitive_path(&format!("src/{folder}")));
            assert!(!is_local_mcp_sensitive_path(&format!(
                "src/{folder}/index.ts"
            )));
        }
        assert!(is_local_mcp_sensitive_path(".ssh/keys/readme.txt"));
        assert!(!is_local_mcp_sensitive_path("src/secretParser.ts"));
        assert!(!is_local_mcp_sensitive_path("src/tokenizer.ts"));
    }

    #[test]
    fn a_project_revoked_during_the_start_leaves_no_server() {
        let base = env::temp_dir().join(format!("lingua-mcp-revoke-{}", std::process::id()));
        fs::create_dir_all(&base).unwrap();
        let push: PushSender = Arc::new(|_, _| {});
        let sandbox = Arc::new(FsSandbox::new(&base.join("data")));
        let (root_id, _) = sandbox.mint_root(&base);
        let dialogs: Arc<dyn DialogBackend> = Arc::new(NativeDialogBackend::new(None));
        let fs_svc = Arc::new(FsService::new(
            Arc::clone(&sandbox),
            dialogs,
            Arc::clone(&push),
        ));
        let mcp = LocalMcpService::new(Arc::clone(&sandbox), fs_svc, push);
        let args = [json!(root_id), json!({ "readOnlySourceAccess": true })];
        thread::scope(|scope| {
            // Stops the start between its project check and its registration.
            let held = mcp.running.lock().unwrap();
            let start = scope.spawn(|| mcp.start(&args));
            thread::sleep(Duration::from_millis(300));
            sandbox.revoke_root(&root_id);
            drop(held);
            assert_eq!(start.join().unwrap()["ok"], false);
        });
        assert!(mcp.running.lock().unwrap().is_none());
        let _ = fs::remove_dir_all(&base);
    }
}
