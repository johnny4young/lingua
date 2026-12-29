use std::collections::{HashMap, HashSet};
use std::io::Read;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{Receiver, RecvTimeoutError, SyncSender, sync_channel};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime};

use serde_json::{Value, json};
use ureq::unversioned::resolver::{DefaultResolver, ResolvedSocketAddrs, Resolver};
use ureq::unversioned::transport::{DefaultConnector, NextTimeout};
use url::Url;

use crate::fs_ops::{PushSender, base64_encode, system_time_to_iso};
use crate::utf8_stream::Utf8Stream;

const MAX_REQUEST_BODY_BYTES: usize = 1_048_576;
const MAX_RESPONSE_BODY_BYTES: usize = 4 * 1_048_576;
const DEFAULT_REQUEST_TIMEOUT_MS: u64 = 30_000;
const MAX_REQUEST_TIMEOUT_MS: u64 = 5 * 60 * 1_000;
const MAX_REDIRECTS: u32 = 10;
const CANCEL_POLL_INTERVAL: Duration = Duration::from_millis(100);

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

#[derive(Debug)]
struct PinnedSafeResolver {
    allow_private_hosts: bool,
    blocked: Arc<AtomicBool>,
}

impl Resolver for PinnedSafeResolver {
    fn resolve(
        &self,
        uri: &ureq::http::Uri,
        config: &ureq::config::Config,
        timeout: NextTimeout,
    ) -> Result<ResolvedSocketAddrs, ureq::Error> {
        if !self.allow_private_hosts
            && let Some(host) = uri.host()
            && is_blocked_hostname(host)
        {
            self.blocked.store(true, Ordering::SeqCst);
            return Err(ureq::Error::Io(std::io::Error::new(
                std::io::ErrorKind::PermissionDenied,
                "Private or loopback host blocked by policy.",
            )));
        }
        let addrs = DefaultResolver::default().resolve(uri, config, timeout)?;
        if !self.allow_private_hosts {
            if addrs.is_empty() {
                return Err(ureq::Error::HostNotFound);
            }
            for addr in addrs.iter() {
                if is_private_ip(addr.ip()) {
                    self.blocked.store(true, Ordering::SeqCst);
                    return Err(ureq::Error::Io(std::io::Error::new(
                        std::io::ErrorKind::PermissionDenied,
                        "Host resolves to a private or loopback IP blocked by policy.",
                    )));
                }
            }
        }
        Ok(addrs)
    }
}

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

    pub fn stop_all(&self) {
        let mut guard = self.active_runs.lock().expect("http active_runs mutex");
        for (_, flag) in guard.drain() {
            flag.store(true, Ordering::SeqCst);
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
        let max_stream_messages = opts_obj
            .get("maxStreamMessages")
            .and_then(Value::as_u64)
            .map(|v| (v as usize).clamp(1, 100_000));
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
            max_stream_messages,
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
        max_stream_messages: Option<usize>,
        delta_progress: bool,
        timeout: Duration,
        cancel_flag: &AtomicBool,
        started: Instant,
    ) -> Value {
        let mut current_url = match parse_http_url(raw_url) {
            Ok(u) => u,
            Err(msg) => return error_response(transport, "network-error", raw_url, 0, &msg),
        };

        let (mut headers, api_key_header) = collect_request_headers(req_obj);
        let (body_bytes, default_content_type) = match extract_request_body(req_obj, method) {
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

        let mut cross_origin_strip: HashSet<String> = BASELINE_SENSITIVE_HEADERS
            .iter()
            .map(|s| (*s).to_string())
            .chain(user_sensitive_headers.iter().cloned())
            .collect();
        if let Some(ref key_header) = api_key_header {
            cross_origin_strip.insert(key_header.to_ascii_lowercase());
        }

        let deadline = started + timeout;
        let mut current_method = method.to_string();
        let mut current_body = body_bytes;
        let mut redirects = 0u32;
        let redirect_started = Instant::now();

        let (response, hop, redirect_ms) = loop {
            let hop = spawn_hop(
                &current_method,
                current_url.as_str(),
                &headers,
                current_body.as_deref(),
                allow_private_hosts,
                deadline.saturating_duration_since(Instant::now()),
            );
            let resp = match next_hop_event(&hop, cancel_flag, deadline) {
                Ok(HopEvent::Head(head)) => head,
                Ok(_) => {
                    return error_response(
                        transport,
                        "network-error",
                        raw_url,
                        started.elapsed().as_millis() as u64,
                        "The connection closed before a response arrived.",
                    );
                }
                Err((kind, message)) => {
                    return error_response(
                        transport,
                        kind,
                        raw_url,
                        started.elapsed().as_millis() as u64,
                        &message,
                    );
                }
            };

            let status_code = resp.status.as_u16();
            if matches!(status_code, 301 | 302 | 303 | 307 | 308)
                && let Some(loc) = resp.headers.get("location").and_then(|v| v.to_str().ok())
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
                    headers.retain(|(k, _)| !cross_origin_strip.contains(&k.to_ascii_lowercase()));
                }
                let drop_body = (status_code == 303 && current_method != "HEAD")
                    || ((status_code == 301 || status_code == 302) && current_method == "POST");
                if drop_body {
                    current_method = "GET".to_string();
                    current_body = None;
                    headers.retain(|(k, _)| {
                        !k.eq_ignore_ascii_case("content-type")
                            && !k.eq_ignore_ascii_case("content-length")
                    });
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
            break (resp, hop, redirect_elapsed);
        };

        let status = response.status.as_u16();
        let status_text = response.status.canonical_reason().unwrap_or("").to_string();
        let content_type = response
            .headers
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
        for (name, val) in &response.headers {
            let lower = name.as_str().to_ascii_lowercase();
            let is_sensitive = sensitive_set.contains(&lower);
            let value_str = if is_sensitive {
                if !redacted_headers.contains(&lower) {
                    redacted_headers.push(lower.clone());
                }
                "<redacted>".to_string()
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
        let mut body_buf = Vec::new();
        let mut size_bytes = 0usize;
        let mut too_large = false;
        let mut message_count = 0usize;
        let mut sse_text = Utf8Stream::default();
        let mut ends_with_newline = false;

        loop {
            match next_hop_event(&hop, cancel_flag, deadline) {
                Ok(HopEvent::Head(_) | HopEvent::End) => break,
                Ok(HopEvent::Chunk(chunk)) => {
                    let n = chunk.len();
                    size_bytes += n;
                    if body_buf.len() + n > max_response_bytes {
                        let remaining = max_response_bytes.saturating_sub(body_buf.len());
                        body_buf.extend_from_slice(&chunk[..remaining]);
                        too_large = true;
                        break;
                    }
                    body_buf.extend_from_slice(&chunk);
                    if transport == "sse" {
                        // A blank line ends a message, wherever the chunks were cut.
                        for byte in chunk.iter().filter(|b| **b != b'\r') {
                            let is_newline = *byte == b'\n';
                            let ends_message = is_newline && ends_with_newline;
                            message_count += usize::from(ends_message);
                            ends_with_newline = is_newline && !ends_message;
                        }
                        let text_chunk = sse_text.push(&chunk);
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
                        if let Some(cap) = max_stream_messages
                            && message_count >= cap
                        {
                            too_large = true;
                            break;
                        }
                    }
                }
                Err((kind, message)) => {
                    return error_response(
                        transport,
                        kind,
                        raw_url,
                        started.elapsed().as_millis() as u64,
                        &message,
                    );
                }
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

enum HopEvent {
    Head(ureq::http::response::Parts),
    Chunk(Vec<u8>),
    End,
}

type HopFailure = (&'static str, String);

/// A request in progress. Dropping it closes the connection, which also ends its thread.
struct Hop {
    events: Receiver<Result<HopEvent, HopFailure>>,
    agent: ureq::Agent,
}

impl Drop for Hop {
    fn drop(&mut self) {
        self.agent.clone().shutdown();
    }
}

/// Run one request on its own thread, so a blocked socket cannot delay cancel or the
/// deadline.
fn spawn_hop(
    method: &str,
    url: &str,
    headers: &[(String, String)],
    body: Option<&[u8]>,
    allow_private_hosts: bool,
    timeout: Duration,
) -> Hop {
    let (events, receiver) = sync_channel(4);
    let blocked = Arc::new(AtomicBool::new(false));
    let config = ureq::Agent::config_builder()
        // A proxy would resolve the host itself, out of reach of the private-host guard.
        .proxy(None)
        .timeout_connect(Some(timeout))
        .timeout_send_request(Some(timeout))
        .timeout_recv_response(Some(timeout))
        .timeout_recv_body(Some(timeout))
        .max_redirects(0)
        .http_status_as_error(false)
        .build();
    let agent = ureq::Agent::with_parts(
        config,
        DefaultConnector::default(),
        PinnedSafeResolver {
            allow_private_hosts,
            blocked: Arc::clone(&blocked),
        },
    );
    let hop = Hop {
        events: receiver,
        agent: agent.clone(),
    };
    let (method, url) = (method.to_string(), url.to_string());
    let (headers, body) = (headers.to_vec(), body.map(<[u8]>::to_vec));
    std::thread::spawn(move || {
        let outcome = run_hop(
            &events,
            &agent,
            &blocked,
            &method,
            &url,
            &headers,
            body.as_deref(),
        );
        let _ = events.send(outcome);
    });
    hop
}

fn run_hop(
    events: &SyncSender<Result<HopEvent, HopFailure>>,
    agent: &ureq::Agent,
    blocked: &AtomicBool,
    method: &str,
    url: &str,
    headers: &[(String, String)],
    body: Option<&[u8]>,
) -> Result<HopEvent, HopFailure> {
    let response = send_single_hop(agent, method, url, headers, body).map_err(|err| {
        if matches!(err, ureq::Error::Timeout(_)) {
            timed_out()
        } else if blocked.load(Ordering::SeqCst) {
            let message = "Private or loopback host blocked by policy.";
            ("network-error", message.to_string())
        } else {
            ("network-error", err.to_string())
        }
    })?;
    let (head, body) = response.into_parts();
    let mut reader = body.into_reader();
    let mut wanted = events.send(Ok(HopEvent::Head(head))).is_ok();
    let mut chunk = [0u8; 8192];
    while wanted {
        match reader.read(&mut chunk) {
            Ok(0) => break,
            Ok(n) => {
                wanted = events
                    .send(Ok(HopEvent::Chunk(chunk[..n].to_vec())))
                    .is_ok()
            }
            Err(err) if err.kind() == std::io::ErrorKind::Interrupted => {}
            Err(err) if is_timeout(&err) => return Err(timed_out()),
            Err(err) => return Err(("network-error", err.to_string())),
        }
    }
    Ok(HopEvent::End)
}

fn timed_out() -> HopFailure {
    ("timeout", "Request timed out.".to_string())
}

fn is_timeout(err: &std::io::Error) -> bool {
    err.kind() == std::io::ErrorKind::TimedOut
        || err
            .get_ref()
            .and_then(|inner| inner.downcast_ref::<ureq::Error>())
            .is_some_and(|inner| matches!(inner, ureq::Error::Timeout(_)))
}

fn next_hop_event(
    hop: &Hop,
    cancel_flag: &AtomicBool,
    deadline: Instant,
) -> Result<HopEvent, HopFailure> {
    loop {
        if cancel_flag.load(Ordering::SeqCst) {
            return Err(("network-error", "Request cancelled.".to_string()));
        }
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return Err(timed_out());
        }
        match hop.events.recv_timeout(remaining.min(CANCEL_POLL_INTERVAL)) {
            Ok(event) => return event,
            Err(RecvTimeoutError::Timeout) => {}
            Err(RecvTimeoutError::Disconnected) => {
                return Err(("network-error", "The request ended early.".to_string()));
            }
        }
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
            match body {
                Some(bytes) => req.force_send_body().send(bytes),
                None => req.call(),
            }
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

fn collect_request_headers(
    req_obj: &serde_json::Map<String, Value>,
) -> (Vec<(String, String)>, Option<String>) {
    let mut headers = Vec::new();
    let mut api_key_header = None;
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
                    let trimmed = header_name.trim().to_string();
                    api_key_header = Some(trimmed.clone());
                    headers.push((trimmed, val.to_string()));
                }
            }
            _ => {}
        }
    }

    (headers, api_key_header)
}

fn extract_request_body(
    req_obj: &serde_json::Map<String, Value>,
    method: &str,
) -> Result<(Option<Vec<u8>>, Option<&'static str>), String> {
    let Some(body) = req_obj.get("body").and_then(Value::as_object) else {
        return Ok((None, None));
    };
    let kind = body.get("kind").and_then(Value::as_str).unwrap_or("none");
    let content = body.get("content").and_then(Value::as_str).unwrap_or("");
    let is_bodyless = matches!(method, "GET" | "HEAD" | "OPTIONS");
    if kind == "none" || is_bodyless || content.is_empty() {
        return Ok((None, None));
    }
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

pub(crate) fn is_blocked_hostname(host: &str) -> bool {
    let trimmed = host.trim_end_matches('.').to_ascii_lowercase();
    trimmed == "localhost"
        || trimmed.ends_with(".localhost")
        || trimmed.ends_with(".local")
        || trimmed == "ip6-localhost"
        || trimmed == "ip6-loopback"
}

pub(crate) fn is_private_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => is_private_ipv4(v4),
        IpAddr::V6(v6) => is_private_ipv6(v6),
    }
}

fn is_private_ipv4(ip: Ipv4Addr) -> bool {
    let [a, b, c, _] = ip.octets();
    a == 0 // 0.0.0.0/8 "this network"
        || ip.is_loopback() // 127.0.0.0/8
        || ip.is_private() // 10/8, 172.16/12, 192.168/16
        || ip.is_link_local() // 169.254.0.0/16
        || (a == 100 && (64..=127).contains(&b)) // 100.64.0.0/10 CGNAT
        || (a == 192 && b == 0 && c == 0) // 192.0.0.0/24 IETF protocol assignments
        || (a == 192 && b == 0 && c == 2) // 192.0.2.0/24 TEST-NET-1
        || (a == 198 && (18..=19).contains(&b)) // 198.18.0.0/15 benchmarking
        || (a == 198 && b == 51 && c == 100) // 198.51.100.0/24 TEST-NET-2
        || (a == 203 && b == 0 && c == 113) // 203.0.113.0/24 TEST-NET-3
        || a >= 224 // multicast (224/4), reserved (240/4), broadcast
}

fn is_private_ipv6(ip: Ipv6Addr) -> bool {
    if let Some(mapped) = ip.to_ipv4_mapped() {
        return is_private_ipv4(mapped);
    }
    let seg = ip.segments();
    // Only allow global unicast `2000::/3`, excluding Teredo (`2001::/32`),
    // ORCHID (`2001:10::/28`, `2001:20::/28`), documentation (`2001:db8::/32`),
    // and 6to4 (`2002::/16`). Everything outside `2000::/3` (loopback `::1`,
    // IPv4-compatible `::a.b.c.d`, NAT64 `64:ff9b::/96`, ULA `fc00::/7`,
    // link-local `fe80::/10`, site-local `fec0::/10`, multicast `ff00::/8`) is blocked.
    if (seg[0] & 0xe000) != 0x2000 {
        return true;
    }
    if seg[0] == 0x2001
        && (seg[1] == 0x0000
            || seg[1] == 0x0db8
            || (seg[1] & 0xfff0) == 0x0010
            || (seg[1] & 0xfff0) == 0x0020)
    {
        return true;
    }
    if seg[0] == 0x2002 {
        return true;
    }
    false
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
                && h["value"] == "<redacted>"
                && h["redacted"] == true
        }));
        assert!(headers.iter().any(
            |h| h["name"].as_str().unwrap().eq_ignore_ascii_case("x-custom")
                && h["value"] == "hello"
                && h["redacted"] == false
        ));

        server.join().expect("server thread");
    }

    #[test]
    fn blocks_special_ipv4_ipv6_ranges_strips_cross_origin_secrets_and_cancels_sse() {
        for addr in [
            "0.0.0.1",
            "100.64.0.1",
            "169.254.169.254",
            "240.0.0.1",
            "::127.0.0.1",
            "::ffff:127.0.0.1",
            "64:ff9b::169.254.169.254",
            "2002:a9fe:a9fe::1",
            "2001::1",
            "2001:db8::1",
            "fec0::1",
        ] {
            let ip: IpAddr = addr.parse().unwrap();
            assert!(is_private_ip(ip), "expected private/blocked for {addr}");
        }
        assert!(!is_private_ip("93.184.216.34".parse().unwrap()));
        assert!(!is_private_ip("2606:2800:220:1::248".parse().unwrap()));
        assert!(is_blocked_hostname("localhost."));

        // Cross-origin redirect strips custom API key + userSensitiveHeaders.
        let target_listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let target_addr = target_listener.local_addr().unwrap();
        let redir_listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let redir_addr = redir_listener.local_addr().unwrap();

        let t1 = thread::spawn(move || {
            let (mut s, _) = redir_listener.accept().unwrap();
            let mut buf = [0u8; 2048];
            let _ = s.read(&mut buf);
            let reply = format!(
                "HTTP/1.1 302 Found\r\nLocation: http://{target_addr}/final\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
            );
            s.write_all(reply.as_bytes()).unwrap();
        });
        let t2 = thread::spawn(move || {
            let (mut s, _) = target_listener.accept().unwrap();
            let mut buf = [0u8; 2048];
            let n = s.read(&mut buf).unwrap();
            let req = String::from_utf8_lossy(&buf[..n]).to_ascii_lowercase();
            assert!(!req.contains("x-my-api-key"));
            assert!(!req.contains("x-secret-user"));
            assert!(!req.contains("proxy-authorization"));
            let reply = "HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok";
            s.write_all(reply.as_bytes()).unwrap();
        });

        let push: PushSender = Arc::new(|_, _| {});
        let svc = Arc::new(HttpService::new(push));
        let res = svc
            .handle_invoke(
                "http:execute",
                &[
                    json!("redir-1"),
                    json!({
                        "version": 1,
                        "id": "r-redir",
                        "method": "GET",
                        "url": format!("http://{redir_addr}/start"),
                        "headers": [
                            { "name": "X-Secret-User", "value": "topsecret", "enabled": true },
                            { "name": "Proxy-Authorization", "value": "Basic abc", "enabled": true }
                        ],
                        "auth": { "kind": "apiKey", "apiKeyHeader": "X-My-API-Key", "apiKeyValue": "k123" }
                    }),
                    json!({ "allowPrivateHosts": true, "userSensitiveHeaders": ["x-secret-user"] }),
                ],
            )
            .unwrap()
            .unwrap();
        assert_eq!(res["status"], 200);
        t1.join().unwrap();
        t2.join().unwrap();

        // Cancelling a silent SSE stream returns promptly (<1.5s).
        let sse_listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let sse_addr = sse_listener.local_addr().unwrap();
        let sse_server = thread::spawn(move || {
            if let Ok((mut s, _)) = sse_listener.accept() {
                let mut buf = [0u8; 1024];
                let _ = s.read(&mut buf);
                let _ = s.write_all(b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\n\r\n");
                thread::sleep(Duration::from_secs(3));
            }
        });
        let svc_cancel = Arc::clone(&svc);
        let cancel_handle = thread::spawn(move || {
            thread::sleep(Duration::from_millis(120));
            let _ = svc_cancel.handle_invoke("http:cancel", &[json!("sse-1")]);
        });
        let t0 = Instant::now();
        let sse_res = svc
            .handle_invoke(
                "http:execute",
                &[
                    json!("sse-1"),
                    json!({
                        "version": 1,
                        "id": "r-sse",
                        "transport": "sse",
                        "method": "GET",
                        "url": format!("http://{sse_addr}/events"),
                        "headers": [],
                        "timeoutMs": 10000
                    }),
                    json!({ "allowPrivateHosts": true, "userSensitiveHeaders": [] }),
                ],
            )
            .unwrap()
            .unwrap();
        assert_eq!(sse_res["kind"], "network-error");
        assert!(t0.elapsed() < Duration::from_millis(1500));
        cancel_handle.join().unwrap();
        drop(sse_server);
    }

    /// Serve one connection: hand the request text to `respond`, which writes the reply.
    fn serve_once(
        respond: impl FnOnce(String, &mut std::net::TcpStream) + Send + 'static,
    ) -> (String, thread::JoinHandle<()>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}/", listener.local_addr().unwrap());
        let handle = thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            stream
                .set_read_timeout(Some(Duration::from_millis(300)))
                .unwrap();
            let mut request = Vec::new();
            let mut buf = [0u8; 4096];
            while let Ok(n) = stream.read(&mut buf) {
                request.extend_from_slice(&buf[..n]);
                if n == 0 {
                    break;
                }
            }
            respond(String::from_utf8_lossy(&request).into_owned(), &mut stream);
        });
        (url, handle)
    }

    fn run(svc: &HttpService, run_id: &str, request: Value) -> Value {
        svc.handle_invoke(
            "http:execute",
            &[
                json!(run_id),
                request,
                json!({ "allowPrivateHosts": true, "userSensitiveHeaders": [], "progress": "delta" }),
            ],
        )
        .unwrap()
        .unwrap()
    }

    #[test]
    fn a_slow_body_is_read_to_the_end() {
        let (url, server) = serve_once(|_, stream| {
            let _ = stream.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 6\r\n\r\n");
            for part in ["ab", "cd", "ef"] {
                thread::sleep(Duration::from_millis(400));
                let _ = stream.write_all(part.as_bytes());
            }
        });
        let svc = HttpService::new(Arc::new(|_, _| {}));
        let res = run(
            &svc,
            "slow",
            json!({ "version": 1, "id": "s", "method": "GET", "url": url, "headers": [] }),
        );
        assert_eq!(
            (&res["kind"], &res["body"]),
            (&json!("success"), &json!("abcdef")),
            "{res}"
        );
        server.join().unwrap();
    }

    #[test]
    fn a_body_that_never_ends_reports_a_timeout() {
        let (url, server) = serve_once(|_, stream| {
            let _ = stream.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 6\r\n\r\nab");
            thread::sleep(Duration::from_millis(1_500));
        });
        let svc = HttpService::new(Arc::new(|_, _| {}));
        let res = run(
            &svc,
            "stall",
            json!({ "version": 1, "id": "s", "method": "GET", "url": url, "headers": [], "timeoutMs": 1000 }),
        );
        assert_eq!(res["kind"], "timeout", "{res}");
        server.join().unwrap();
    }

    #[test]
    fn cancel_works_before_the_response_headers_arrive() {
        let (url, server) = serve_once(|_, _| thread::sleep(Duration::from_secs(3)));
        let svc = Arc::new(HttpService::new(Arc::new(|_, _| {})));
        let canceller = Arc::clone(&svc);
        let cancel = thread::spawn(move || {
            thread::sleep(Duration::from_millis(200));
            canceller.handle_invoke("http:cancel", &[json!("silent")])
        });
        let begin = Instant::now();
        let res = run(
            &svc,
            "silent",
            json!({ "version": 1, "id": "s", "method": "GET", "url": url, "headers": [] }),
        );
        assert_eq!(res["errorMessage"], "Request cancelled.", "{res}");
        assert!(begin.elapsed() < Duration::from_millis(1_500));
        cancel.join().unwrap();
        server.join().unwrap();
    }

    #[test]
    fn bodies_are_sent_for_the_same_methods_as_the_electron_proxy() {
        for (method, sends) in [
            ("DELETE", true),
            ("POST", true),
            ("GET", false),
            ("OPTIONS", false),
        ] {
            let (tx, rx) = std::sync::mpsc::channel();
            let (url, server) = serve_once(move |request, stream| {
                tx.send(request).unwrap();
                let _ = stream.write_all(b"HTTP/1.1 204 No Content\r\nConnection: close\r\n\r\n");
            });
            let svc = HttpService::new(Arc::new(|_, _| {}));
            let res = run(
                &svc,
                "body",
                json!({
                    "version": 1, "id": "s", "method": method, "url": url, "headers": [],
                    "body": { "kind": "json", "content": "{\"id\":7}" }
                }),
            );
            assert_eq!(res["status"], 204, "{res}");
            let request = rx.recv().unwrap();
            assert_eq!(request.contains("{\"id\":7}"), sends, "{request}");
            assert_eq!(
                request.to_lowercase().contains("application/json"),
                sends,
                "{request}"
            );
            server.join().unwrap();
        }
    }

    #[test]
    fn sse_progress_keeps_split_characters_and_counts_each_message_once() {
        let (url, server) = serve_once(|_, stream| {
            let _ = stream.write_all(
                b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\n",
            );
            for part in [
                &b"data: a\xc3"[..],
                b"\xb1o\n\n",
                b"data: two\n\n",
                b"data: three\r\n\r",
                b"\n",
            ] {
                thread::sleep(Duration::from_millis(120));
                let _ = stream.write_all(part);
            }
        });
        let seen = Arc::new(Mutex::new(String::new()));
        let sink = Arc::clone(&seen);
        let svc = HttpService::new(Arc::new(move |_, payload| {
            sink.lock()
                .unwrap()
                .push_str(payload["body"].as_str().unwrap());
        }));
        let res = run(
            &svc,
            "sse",
            json!({ "version": 1, "id": "s", "transport": "sse", "method": "GET", "url": url, "headers": [] }),
        );
        assert_eq!(res["messageCount"], 3, "{res}");
        assert_eq!(
            *seen.lock().unwrap(),
            "data: a\u{f1}o\n\ndata: two\n\ndata: three\r\n\r\n"
        );
        server.join().unwrap();
    }

    /// Runs in a child process: the variables are global, so setting them here would race.
    #[test]
    fn environment_proxies_are_ignored() {
        const CHILD: &str = "LINGUA_TEST_PROXY_TARGET";
        if let Ok(url) = std::env::var(CHILD) {
            let svc = HttpService::new(Arc::new(|_, _| {}));
            let res = run(
                &svc,
                "proxy",
                json!({ "version": 1, "id": "s", "method": "GET", "url": url, "headers": [] }),
            );
            assert_eq!(res["body"], "direct", "{res}");
            return;
        }
        let reply = |body: &'static str| {
            move |_: String, stream: &mut std::net::TcpStream| {
                let _ = write!(
                    stream,
                    "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
            }
        };
        let (target, _target) = serve_once(reply("direct"));
        let (proxy, _proxy) = serve_once(reply("proxied"));
        let mut child = std::process::Command::new(std::env::current_exe().unwrap());
        child.args([
            "--exact",
            "http_ops::tests::environment_proxies_are_ignored",
        ]);
        for name in [
            "HTTP_PROXY",
            "http_proxy",
            "ALL_PROXY",
            "all_proxy",
            "HTTPS_PROXY",
            "https_proxy",
        ] {
            child.env(name, &proxy);
        }
        child.env_remove("NO_PROXY").env_remove("no_proxy");
        let output = child.env(CHILD, target).output().unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stdout)
        );
    }

    #[test]
    fn cancelling_closes_the_connection() {
        let (tx, closed) = std::sync::mpsc::channel();
        let (url, server) = serve_once(move |_, stream| {
            let _ = stream.write_all(b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\n\r\n");
            stream
                .set_read_timeout(Some(Duration::from_secs(4)))
                .unwrap();
            let read = stream.read(&mut [0u8; 16]);
            let _ = tx.send(matches!(read, Ok(0)));
        });
        let svc = Arc::new(HttpService::new(Arc::new(|_, _| {})));
        let canceller = Arc::clone(&svc);
        let cancel = thread::spawn(move || {
            thread::sleep(Duration::from_millis(700));
            canceller.handle_invoke("http:cancel", &[json!("idle")])
        });
        let request = json!({ "version": 1, "id": "s", "transport": "sse", "method": "GET", "url": url, "headers": [], "timeoutMs": 20000 });
        assert_eq!(
            run(&svc, "idle", request)["errorMessage"],
            "Request cancelled."
        );
        assert_eq!(closed.recv_timeout(Duration::from_secs(1)), Ok(true));
        cancel.join().unwrap();
        server.join().unwrap();
    }
}
