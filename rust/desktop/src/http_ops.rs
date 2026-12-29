use std::collections::{HashMap, HashSet};
use std::io::Read;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, ToSocketAddrs};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime};

use serde_json::{Value, json};
use url::Url;

use crate::fs_ops::{PushSender, base64_encode, system_time_to_iso};

const MAX_REQUEST_BODY_BYTES: usize = 1_048_576;
const MAX_RESPONSE_BODY_BYTES: usize = 4 * 1_048_576;
const DEFAULT_REQUEST_TIMEOUT_MS: u64 = 30_000;
const MAX_REQUEST_TIMEOUT_MS: u64 = 5 * 60 * 1_000;
const MAX_REDIRECTS: u32 = 10;

const ALLOWED_METHODS: &[&str] = &["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"];

const BASELINE_SENSITIVE_HEADERS: &[&str] = &[
    "authorization",
    "proxy-authorization",
    "cookie",
    "set-cookie",
    "x-api-key",
    "x-auth-token",
    "x-csrf-token",
    "x-xsrf-token",
];

pub struct HttpService {
    push: PushSender,
    active_runs: Mutex<HashMap<String, Arc<AtomicBool>>>,
}

impl HttpService {
    pub fn new(push: PushSender) -> Self {
        Self {
            push,
            active_runs: Mutex::new(HashMap::new()),
        }
    }

    pub fn handle_invoke(&self, channel: &str, args: &[Value]) -> Option<Result<Value, String>> {
        match channel {
            "http:execute" => Some(self.execute(args)),
            "http:cancel" => Some(self.cancel(args)),
            _ => None,
        }
    }

    fn cancel(&self, args: &[Value]) -> Result<Value, String> {
        let run_id = parse_run_id(args.first())?;
        let cancelled = if let Some(flag) = self
            .active_runs
            .lock()
            .expect("http active_runs mutex")
            .remove(&run_id)
        {
            flag.store(true, Ordering::SeqCst);
            true
        } else {
            false
        };
        Ok(json!({ "cancelled": cancelled }))
    }

    fn execute(&self, args: &[Value]) -> Result<Value, String> {
        let run_id = parse_run_id(args.first())?;
        let req_obj = args
            .get(1)
            .and_then(Value::as_object)
            .ok_or_else(|| "Invalid HTTP request".to_string())?;
        let opts_obj = args
            .get(2)
            .and_then(Value::as_object)
            .ok_or_else(|| "Invalid HTTP options".to_string())?;

        let allow_private_hosts = opts_obj
            .get("allowPrivateHosts")
            .and_then(Value::as_bool)
            .ok_or_else(|| "Invalid private-host option".to_string())?;
        let user_sensitive_headers: Vec<String> = opts_obj
            .get("userSensitiveHeaders")
            .and_then(Value::as_array)
            .ok_or_else(|| "Invalid sensitive-header option".to_string())?
            .iter()
            .filter_map(|v| v.as_str().map(|s| s.trim().to_ascii_lowercase()))
            .collect();
        let max_response_bytes = opts_obj
            .get("maxResponseBodyBytes")
            .and_then(Value::as_u64)
            .map(|v| (v as usize).clamp(1, MAX_RESPONSE_BODY_BYTES))
            .unwrap_or(MAX_RESPONSE_BODY_BYTES);
        let delta_progress = opts_obj.get("progress").and_then(Value::as_str) == Some("delta");

        let request_id = req_obj
            .get("id")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let transport = req_obj
            .get("transport")
            .and_then(Value::as_str)
            .unwrap_or("http");
        let method = req_obj
            .get("method")
            .and_then(Value::as_str)
            .unwrap_or("GET")
            .to_ascii_uppercase();
        if !ALLOWED_METHODS.contains(&method.as_str()) {
            return Err(format!("Unsupported HTTP method: {method}"));
        }
        let raw_url = req_obj
            .get("url")
            .and_then(Value::as_str)
            .ok_or_else(|| "Invalid HTTP URL".to_string())?
            .trim()
            .to_string();

        let timeout_ms = req_obj
            .get("timeoutMs")
            .and_then(Value::as_u64)
            .map(|v| v.clamp(100, MAX_REQUEST_TIMEOUT_MS))
            .unwrap_or(DEFAULT_REQUEST_TIMEOUT_MS);

        if transport == "websocket" {
            return Ok(error_response(
                "websocket",
                "network-error",
                &raw_url,
                0,
                "WebSocket proxy transport is not yet implemented in the Rust desktop shell.",
            ));
        }

        let cancel_flag = Arc::new(AtomicBool::new(false));
        {
            let mut guard = self.active_runs.lock().expect("http active_runs mutex");
            if let Some(prev) = guard.insert(run_id.clone(), Arc::clone(&cancel_flag)) {
                prev.store(true, Ordering::SeqCst);
            }
        }

        let started = Instant::now();
        let result = self.execute_http_inner(
            &run_id,
            &request_id,
            transport,
            &method,
            &raw_url,
            req_obj,
            allow_private_hosts,
            &user_sensitive_headers,
            max_response_bytes,
            delta_progress,
            Duration::from_millis(timeout_ms),
            &cancel_flag,
            started,
        );

        let mut guard = self.active_runs.lock().expect("http active_runs mutex");
        if let Some(current) = guard.get(&run_id)
            && Arc::ptr_eq(current, &cancel_flag)
        {
            guard.remove(&run_id);
        }

        Ok(result)
    }

    #[allow(clippy::too_many_arguments)]
    fn execute_http_inner(
        &self,
        run_id: &str,
        request_id: &str,
        transport: &str,
        method: &str,
        raw_url: &str,
        req_obj: &serde_json::Map<String, Value>,
        allow_private_hosts: bool,
        user_sensitive_headers: &[String],
        max_response_bytes: usize,
        delta_progress: bool,
        timeout: Duration,
        cancel_flag: &AtomicBool,
        started: Instant,
    ) -> Value {
        let mut current_url = match parse_http_url(raw_url) {
            Ok(u) => u,
            Err(msg) => return error_response(transport, "network-error", raw_url, 0, &msg),
        };

        let mut headers = collect_request_headers(req_obj);
        let (body_bytes, default_content_type) = match extract_request_body(req_obj) {
            Ok(pair) => pair,
            Err(msg) => {
                return error_response(
                    transport,
                    "network-error",
                    raw_url,
                    started.elapsed().as_millis() as u64,
                    &msg,
                );
            }
        };
        if let Some(ct) = default_content_type
            && !headers
                .iter()
                .any(|(k, _)| k.eq_ignore_ascii_case("content-type"))
        {
            headers.push(("Content-Type".to_string(), ct.to_string()));
        }

        let agent = ureq::Agent::config_builder()
            .timeout_global(Some(timeout))
            .max_redirects(0)
            .http_status_as_error(false)
            .build()
            .new_agent();

        let mut current_method = method.to_string();
        let mut current_body = body_bytes;
        let mut redirects = 0u32;
        let redirect_started = Instant::now();

        let (response, redirect_ms) = loop {
            if cancel_flag.load(Ordering::SeqCst) {
                return error_response(
                    transport,
                    "network-error",
                    raw_url,
                    started.elapsed().as_millis() as u64,
                    "Request cancelled.",
                );
            }
            if !allow_private_hosts && let Err(reason) = validate_public_host(&current_url) {
                return error_response(
                    transport,
                    "network-error",
                    raw_url,
                    started.elapsed().as_millis() as u64,
                    &reason,
                );
            }

            let resp_res = send_single_hop(
                &agent,
                &current_method,
                current_url.as_str(),
                &headers,
                current_body.as_deref(),
            );
            let resp = match resp_res {
                Ok(r) => r,
                Err(ureq::Error::Timeout(_)) => {
                    return error_response(
                        transport,
                        "timeout",
                        raw_url,
                        started.elapsed().as_millis() as u64,
                        "Request timed out.",
                    );
                }
                Err(err) => {
                    return error_response(
                        transport,
                        "network-error",
                        raw_url,
                        started.elapsed().as_millis() as u64,
                        &err.to_string(),
                    );
                }
            };

            let status_code = resp.status().as_u16();
            if matches!(status_code, 301 | 302 | 303 | 307 | 308)
                && let Some(loc) = resp.headers().get("location").and_then(|v| v.to_str().ok())
            {
                if redirects >= MAX_REDIRECTS {
                    return error_response(
                        transport,
                        "network-error",
                        raw_url,
                        started.elapsed().as_millis() as u64,
                        "Too many redirects.",
                    );
                }
                let next_url = match current_url.join(loc) {
                    Ok(u) if u.scheme() == "http" || u.scheme() == "https" => u,
                    _ => {
                        return error_response(
                            transport,
                            "network-error",
                            raw_url,
                            started.elapsed().as_millis() as u64,
                            "Invalid redirect target.",
                        );
                    }
                };
                if next_url.origin() != current_url.origin() {
                    headers.retain(|(k, _)| {
                        !k.eq_ignore_ascii_case("authorization")
                            && !k.eq_ignore_ascii_case("cookie")
                    });
                }
                if status_code == 303
                    || ((status_code == 301 || status_code == 302) && current_method == "POST")
                {
                    current_method = "GET".to_string();
                    current_body = None;
                }
                current_url = next_url;
                redirects += 1;
                continue;
            }

            let redirect_elapsed = if redirects > 0 {
                redirect_started.elapsed().as_millis() as u64
            } else {
                0
            };
            break (resp, redirect_elapsed);
        };

        let status = response.status().as_u16();
        let status_text = response
            .status()
            .canonical_reason()
            .unwrap_or("")
            .to_string();
        let content_type = response
            .headers()
            .get("content-type")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .to_string();

        let sensitive_set: HashSet<String> = BASELINE_SENSITIVE_HEADERS
            .iter()
            .map(|s| (*s).to_string())
            .chain(user_sensitive_headers.iter().cloned())
            .collect();

        let mut resp_headers = Vec::new();
        let mut redacted_headers = Vec::new();
        for (name, val) in response.headers() {
            let lower = name.as_str().to_ascii_lowercase();
            let is_sensitive = sensitive_set.contains(&lower);
            let value_str = if is_sensitive {
                if !redacted_headers.contains(&lower) {
                    redacted_headers.push(lower.clone());
                }
                "[REDACTED]".to_string()
            } else {
                val.to_str().unwrap_or("").to_string()
            };
            resp_headers.push(json!({
                "name": name.as_str(),
                "value": value_str,
                "redacted": is_sensitive,
            }));
        }

        let download_start = Instant::now();
        let mut reader = response.into_body().into_reader();
        let mut body_buf = Vec::new();
        let mut size_bytes = 0usize;
        let mut too_large = false;
        let mut message_count = 0usize;
        let mut chunk = [0u8; 8192];

        loop {
            if cancel_flag.load(Ordering::SeqCst) {
                return error_response(
                    transport,
                    "network-error",
                    raw_url,
                    started.elapsed().as_millis() as u64,
                    "Request cancelled.",
                );
            }
            match reader.read(&mut chunk) {
                Ok(0) => break,
                Ok(n) => {
                    size_bytes += n;
                    if body_buf.len() + n > max_response_bytes {
                        let remaining = max_response_bytes.saturating_sub(body_buf.len());
                        body_buf.extend_from_slice(&chunk[..remaining]);
                        too_large = true;
                        break;
                    }
                    body_buf.extend_from_slice(&chunk[..n]);
                    if transport == "sse" {
                        let text_chunk = String::from_utf8_lossy(&chunk[..n]).into_owned();
                        message_count += text_chunk.matches("\n\n").count();
                        let progress_body = if delta_progress {
                            text_chunk
                        } else {
                            String::from_utf8_lossy(&body_buf).into_owned()
                        };
                        (self.push)(
                            "http:stream-progress",
                            json!({
                                "runId": run_id,
                                "requestId": request_id,
                                "transport": "sse",
                                "body": progress_body,
                                "sizeBytes": size_bytes,
                                "messageCount": message_count,
                                "opened": true,
                                "status": status,
                                "contentType": content_type,
                            }),
                        );
                    }
                }
                Err(_) => break,
            }
        }

        let download_ms = download_start.elapsed().as_millis() as u64;
        let duration_ms = started.elapsed().as_millis() as u64;
        let kind = if too_large {
            "too-large"
        } else if (200..400).contains(&status) {
            "success"
        } else if (400..500).contains(&status) {
            "client-error"
        } else {
            "server-error"
        };

        let mut out = json!({
            "version": 1,
            "transport": transport,
            "kind": kind,
            "status": status,
            "statusText": status_text,
            "url": raw_url,
            "finalUrl": current_url.as_str(),
            "headers": resp_headers,
            "body": String::from_utf8_lossy(&body_buf),
            "contentType": content_type,
            "sizeBytes": size_bytes,
            "durationMs": duration_ms,
            "tooLarge": too_large,
            "redactedHeaders": redacted_headers,
            "recordedAt": system_time_to_iso(Some(SystemTime::now())),
            "timing": {
                "dnsMs": 0,
                "connectMs": 0,
                "tlsMs": 0,
                "waitingMs": duration_ms.saturating_sub(download_ms).saturating_sub(redirect_ms),
                "downloadMs": download_ms,
                "redirects": redirects,
                "redirectMs": redirect_ms,
            },
        });
        if transport == "sse" {
            out["messageCount"] = json!(message_count);
        }
        out
    }
}

fn send_single_hop(
    agent: &ureq::Agent,
    method: &str,
    url: &str,
    headers: &[(String, String)],
    body: Option<&[u8]>,
) -> Result<ureq::http::Response<ureq::Body>, ureq::Error> {
    match method {
        "GET" => {
            let mut req = agent.get(url);
            for (k, v) in headers {
                req = req.header(k.as_str(), v.as_str());
            }
            req.call()
        }
        "HEAD" => {
            let mut req = agent.head(url);
            for (k, v) in headers {
                req = req.header(k.as_str(), v.as_str());
            }
            req.call()
        }
        "DELETE" => {
            let mut req = agent.delete(url);
            for (k, v) in headers {
                req = req.header(k.as_str(), v.as_str());
            }
            req.call()
        }
        "OPTIONS" => {
            let mut req = agent.options(url);
            for (k, v) in headers {
                req = req.header(k.as_str(), v.as_str());
            }
            req.call()
        }
        "POST" => {
            let mut req = agent.post(url);
            for (k, v) in headers {
                req = req.header(k.as_str(), v.as_str());
            }
            req.send(body.unwrap_or(&[]))
        }
        "PUT" => {
            let mut req = agent.put(url);
            for (k, v) in headers {
                req = req.header(k.as_str(), v.as_str());
            }
            req.send(body.unwrap_or(&[]))
        }
        "PATCH" => {
            let mut req = agent.patch(url);
            for (k, v) in headers {
                req = req.header(k.as_str(), v.as_str());
            }
            req.send(body.unwrap_or(&[]))
        }
        _ => unreachable!("method validated before send_single_hop"),
    }
}

fn parse_run_id(value: Option<&Value>) -> Result<String, String> {
    let s = value
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty() && s.len() <= 100)
        .ok_or_else(|| "Invalid HTTP run id".to_string())?;
    Ok(s.to_string())
}

fn parse_http_url(raw: &str) -> Result<Url, String> {
    let parsed = Url::parse(raw).map_err(|_| "Invalid URL.".to_string())?;
    if parsed.scheme() != "http" && parsed.scheme() != "https" {
        return Err("Only http:// and https:// URLs are supported.".to_string());
    }
    Ok(parsed)
}

fn collect_request_headers(req_obj: &serde_json::Map<String, Value>) -> Vec<(String, String)> {
    let mut headers = Vec::new();
    if let Some(arr) = req_obj.get("headers").and_then(Value::as_array) {
        for item in arr {
            let enabled = item.get("enabled").and_then(Value::as_bool).unwrap_or(true);
            if !enabled {
                continue;
            }
            if let (Some(name), Some(val)) = (
                item.get("name").and_then(Value::as_str),
                item.get("value").and_then(Value::as_str),
            ) {
                let trimmed = name.trim();
                if !trimmed.is_empty()
                    && !trimmed.contains(['\r', '\n'])
                    && !val.contains(['\r', '\n'])
                {
                    headers.push((trimmed.to_string(), val.to_string()));
                }
            }
        }
    }

    if let Some(auth) = req_obj.get("auth").and_then(Value::as_object) {
        match auth.get("kind").and_then(Value::as_str) {
            Some("bearer") => {
                if let Some(token) = auth.get("token").and_then(Value::as_str)
                    && !token.is_empty()
                {
                    headers.push(("Authorization".to_string(), format!("Bearer {token}")));
                }
            }
            Some("basic") => {
                let user = auth.get("username").and_then(Value::as_str).unwrap_or("");
                let pass = auth.get("password").and_then(Value::as_str).unwrap_or("");
                let encoded = base64_encode(format!("{user}:{pass}").as_bytes());
                headers.push(("Authorization".to_string(), format!("Basic {encoded}")));
            }
            Some("apiKey") => {
                let header_name = auth
                    .get("apiKeyHeader")
                    .and_then(Value::as_str)
                    .filter(|s| !s.trim().is_empty())
                    .unwrap_or("X-API-Key");
                if let Some(val) = auth.get("apiKeyValue").and_then(Value::as_str)
                    && !val.is_empty()
                {
                    headers.push((header_name.trim().to_string(), val.to_string()));
                }
            }
            _ => {}
        }
    }

    headers
}

fn extract_request_body(
    req_obj: &serde_json::Map<String, Value>,
) -> Result<(Option<Vec<u8>>, Option<&'static str>), String> {
    let Some(body) = req_obj.get("body").and_then(Value::as_object) else {
        return Ok((None, None));
    };
    let kind = body.get("kind").and_then(Value::as_str).unwrap_or("none");
    if kind == "none" {
        return Ok((None, None));
    }
    let content = body.get("content").and_then(Value::as_str).unwrap_or("");
    if content.len() > MAX_REQUEST_BODY_BYTES {
        return Err("Request body exceeds 1 MiB limit.".to_string());
    }
    let default_ct = match kind {
        "json" => Some("application/json"),
        "form" => Some("application/x-www-form-urlencoded"),
        "text" => Some("text/plain; charset=utf-8"),
        _ => None,
    };
    Ok((Some(content.as_bytes().to_vec()), default_ct))
}

fn validate_public_host(url: &Url) -> Result<(), String> {
    let host = url
        .host_str()
        .ok_or_else(|| "URL is missing host.".to_string())?;
    let lower = host.to_ascii_lowercase();
    if lower == "localhost" || lower.ends_with(".localhost") || lower.ends_with(".local") {
        return Err("Private or loopback host blocked by policy.".to_string());
    }
    let port = url.port_or_known_default().unwrap_or(80);
    if let Ok(ip) = host.trim_matches(['[', ']']).parse::<IpAddr>() {
        if is_private_ip(ip) {
            return Err("Private or loopback IP blocked by policy.".to_string());
        }
        return Ok(());
    }
    let addrs = (host, port)
        .to_socket_addrs()
        .map_err(|e| format!("DNS resolution failed: {e}"))?;
    let mut saw_any = false;
    for addr in addrs {
        saw_any = true;
        if is_private_ip(addr.ip()) {
            return Err("Host resolves to a private or loopback IP blocked by policy.".to_string());
        }
    }
    if !saw_any {
        return Err("Host resolved to no addresses.".to_string());
    }
    Ok(())
}

fn is_private_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => is_private_ipv4(v4),
        IpAddr::V6(v6) => is_private_ipv6(v6),
    }
}

fn is_private_ipv4(ip: Ipv4Addr) -> bool {
    let [a, b, _, _] = ip.octets();
    ip.is_loopback()
        || ip.is_private()
        || ip.is_link_local()
        || ip.is_unspecified()
        || ip.is_broadcast()
        || ip.is_multicast()
        || (a == 100 && (64..=127).contains(&b))
}

fn is_private_ipv6(ip: Ipv6Addr) -> bool {
    if let Some(mapped) = ip.to_ipv4_mapped() {
        return is_private_ipv4(mapped);
    }
    let seg0 = ip.segments()[0];
    ip.is_loopback()
        || ip.is_unspecified()
        || ip.is_multicast()
        || (seg0 & 0xfe00) == 0xfc00
        || (seg0 & 0xffc0) == 0xfe80
}

fn error_response(
    transport: &str,
    kind: &str,
    url: &str,
    duration_ms: u64,
    message: &str,
) -> Value {
    json!({
        "version": 1,
        "transport": transport,
        "kind": kind,
        "status": 0,
        "statusText": "",
        "url": url,
        "finalUrl": url,
        "headers": [],
        "body": "",
        "contentType": "",
        "sizeBytes": 0,
        "durationMs": duration_ms,
        "tooLarge": false,
        "redactedHeaders": [],
        "recordedAt": system_time_to_iso(Some(SystemTime::now())),
        "errorMessage": message,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;
    use std::net::TcpListener;
    use std::thread;

    #[test]
    fn enforces_private_host_guard_redacts_sensitive_headers_and_returns_response() {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind loopback");
        let addr = listener.local_addr().expect("local addr");
        let server = thread::spawn(move || {
            let (mut stream, _) = listener.accept().expect("accept");
            let mut req_buf = [0u8; 4096];
            let n = stream.read(&mut req_buf).expect("read req");
            let req_text = String::from_utf8_lossy(&req_buf[..n]).to_string();
            let has_bearer = req_text
                .to_ascii_lowercase()
                .contains("authorization: bearer demo-token");
            let body = if has_bearer {
                r#"{"ok":true,"auth":"seen"}"#
            } else {
                r#"{"ok":false}"#
            };
            let reply = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nSet-Cookie: sid=secret123\r\nX-Custom: hello\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            );
            stream.write_all(reply.as_bytes()).expect("write reply");
        });

        let push: PushSender = Arc::new(|_, _| {});
        let svc = HttpService::new(push);
        let url = format!("http://{addr}/api/test");

        // Blocked when allowPrivateHosts is false.
        let blocked = svc
            .handle_invoke(
                "http:execute",
                &[
                    json!("run-1"),
                    json!({ "version": 1, "id": "r1", "method": "GET", "url": url, "headers": [] }),
                    json!({ "allowPrivateHosts": false, "userSensitiveHeaders": [] }),
                ],
            )
            .unwrap()
            .unwrap();
        assert_eq!(blocked["kind"], "network-error");
        assert_eq!(blocked["status"], 0);

        // Allowed when allowPrivateHosts is true; auth injected and Set-Cookie redacted.
        let ok = svc
            .handle_invoke(
                "http:execute",
                &[
                    json!("run-2"),
                    json!({
                        "version": 1,
                        "id": "r2",
                        "method": "GET",
                        "url": url,
                        "headers": [],
                        "auth": { "kind": "bearer", "token": "demo-token" }
                    }),
                    json!({ "allowPrivateHosts": true, "userSensitiveHeaders": [] }),
                ],
            )
            .unwrap()
            .unwrap();
        assert_eq!(ok["kind"], "success");
        assert_eq!(ok["status"], 200);
        assert_eq!(ok["body"], r#"{"ok":true,"auth":"seen"}"#);
        assert_eq!(ok["redactedHeaders"], json!(["set-cookie"]));
        let headers = ok["headers"].as_array().unwrap();
        assert!(headers.iter().any(|h| {
            h["name"]
                .as_str()
                .unwrap()
                .eq_ignore_ascii_case("set-cookie")
                && h["value"] == "[REDACTED]"
                && h["redacted"] == true
        }));
        assert!(headers.iter().any(
            |h| h["name"].as_str().unwrap().eq_ignore_ascii_case("x-custom")
                && h["value"] == "hello"
                && h["redacted"] == false
        ));

        server.join().expect("server thread");
    }
}
