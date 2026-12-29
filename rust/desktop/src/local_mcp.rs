use std::fs;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, SystemTime};

use serde_json::{Value, json};

use crate::fs_ops::{FsService, PushSender, system_time_to_iso};
use crate::fs_permissions::FsSandbox;

const MCP_TOOLS: &[&str] = &[
    "lingua_project_info",
    "lingua_list_files",
    "lingua_read_file",
    "lingua_search_project",
];

struct RunningServer {
    root_id: String,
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
        let should_stop = self
            .running
            .lock()
            .expect("local_mcp running mutex")
            .as_ref()
            .is_some_and(|s| s.root_id == root_id);
        if should_stop {
            let _ = self.stop_with_reason("project-revoked");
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

        // Stop any previous server cleanly before replacing.
        if let Some(prev) = self.running.lock().expect("local_mcp running mutex").take() {
            prev.stop_flag.store(true, Ordering::SeqCst);
        }

        let project_name = resolved
            .absolute_path
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_else(|| "project".to_string());
        let server = Arc::new(RunningServer {
            root_id: root_id.to_string(),
            endpoint: format!("http://127.0.0.1:{}/mcp", addr.port()),
            access_token: generate_hex_token(32),
            project_name,
            started_at: system_time_to_iso(Some(SystemTime::now())),
            request_count: Arc::new(AtomicU64::new(0)),
            tool_call_count: Arc::new(AtomicU64::new(0)),
            stop_flag: Arc::new(AtomicBool::new(false)),
        });

        *self.running.lock().expect("local_mcp running mutex") = Some(Arc::clone(&server));
        let state = server.to_state_json();
        (self.push)("local-mcp:state-changed", state.clone());

        let srv_ref = Arc::clone(&server);
        let fs_ref = Arc::clone(&self.fs_service);
        let root_path = resolved.absolute_path;
        thread::spawn(move || {
            while !srv_ref.stop_flag.load(Ordering::SeqCst) {
                match listener.accept() {
                    Ok((stream, _)) => {
                        let s = Arc::clone(&srv_ref);
                        let fs_svc = Arc::clone(&fs_ref);
                        let rp = root_path.clone();
                        thread::spawn(move || handle_http_connection(stream, &s, &fs_svc, &rp));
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

fn handle_http_connection(
    mut stream: TcpStream,
    server: &RunningServer,
    fs_service: &FsService,
    root_path: &PathBuf,
) {
    let _ = stream.set_nonblocking(false);
    let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
    let mut reader = BufReader::new(match stream.try_clone() {
        Ok(s) => s,
        Err(_) => return,
    });

    let mut request_line = String::new();
    if reader.read_line(&mut request_line).is_err() || request_line.is_empty() {
        return;
    }
    let parts: Vec<&str> = request_line.split_whitespace().collect();
    if parts.len() < 2 {
        return;
    }
    let method = parts[0];
    let path = parts[1];

    let mut content_length = 0usize;
    let mut auth_header: Option<String> = None;
    loop {
        let mut line = String::new();
        if reader.read_line(&mut line).is_err() {
            return;
        }
        let trimmed = line.trim();
        if trimmed.is_empty() {
            break;
        }
        if let Some((k, v)) = trimmed.split_once(':') {
            let key = k.trim().to_ascii_lowercase();
            let val = v.trim();
            if key == "content-length" {
                content_length = val.parse::<usize>().unwrap_or(0).min(1_048_576);
            } else if key == "authorization" {
                auth_header = Some(val.to_string());
            }
        }
    }

    let expected_auth = format!("Bearer {}", server.access_token);
    if auth_header.as_deref() != Some(expected_auth.as_str()) {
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

    let mut body = vec![0u8; content_length];
    if content_length > 0 && reader.read_exact(&mut body).is_err() {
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
            dispatch_mcp_tool(id, tool_name, &tool_args, server, fs_service, root_path)
        }
        _ => json!({
            "jsonrpc": "2.0",
            "id": id,
            "error": { "code": -32601, "message": format!("Method not found: {rpc_method}") },
        }),
    };

    write_http_json(&mut stream, 200, "OK", &reply);
}

fn dispatch_mcp_tool(
    id: Value,
    tool_name: &str,
    args: &Value,
    server: &RunningServer,
    fs_service: &FsService,
    root_path: &PathBuf,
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
                .get("relativePath")
                .and_then(Value::as_str)
                .unwrap_or("");
            fs_service
                .handle_invoke("fs:listAllFiles", &[json!(server.root_id), json!(rel)])
                .unwrap_or_else(|| Err("unavailable".to_string()))
                .map(|v| v.to_string())
        }
        "lingua_read_file" => {
            let rel = args
                .get("relativePath")
                .and_then(Value::as_str)
                .unwrap_or("");
            fs_service
                .handle_invoke("fs:read", &[json!(server.root_id), json!(rel)])
                .unwrap_or_else(|| Err("unavailable".to_string()))
                .and_then(|v| {
                    v.as_str()
                        .map(str::to_string)
                        .ok_or_else(|| "non-string result".to_string())
                })
        }
        "lingua_search_project" => {
            let query = args.get("query").and_then(Value::as_str).unwrap_or("");
            fs_service
                .handle_invoke(
                    "fs:searchInFiles",
                    &[json!(server.root_id), json!(""), json!(query)],
                )
                .unwrap_or_else(|| Err("unavailable".to_string()))
                .map(|v| v.to_string())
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

fn generate_hex_token(num_bytes: usize) -> String {
    let mut bytes = vec![0u8; num_bytes];
    let _ = getrandom::getrandom(&mut bytes);
    let mut out = String::with_capacity(num_bytes * 2);
    for b in bytes {
        use std::fmt::Write as _;
        let _ = write!(&mut out, "{b:02x}");
    }
    out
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

        let stopped = mcp.handle_invoke("local-mcp:stop", &[]).unwrap().unwrap();
        assert_eq!(stopped["status"], "stopped");

        let _ = fs::remove_dir_all(&user_data);
        let _ = fs::remove_dir_all(&proj);
    }
}
