//! Native PostgreSQL v3.0 wire-protocol client and persistent session pool for `rust/desktop`.
//!
//! Uses DNS-pinned TCP sockets upgraded via `sql_http_tls::PinnedTls` (`rustls`),
//! supports Cleartext / MD5 / SCRAM-SHA-256 authentication, persistent per-connection
//! sessions, server-side portal streaming (`Execute(max_rows)`), out-of-band `CancelRequest`,
//! `EXPLAIN (FORMAT JSON)` row estimation, full `pg_catalog` introspection, and transactional
//! row edits with `lock_timeout` / `statement_timeout` and conflict detection.

use std::collections::{HashMap, VecDeque};
use std::io::{self, BufReader, Read, Write};
use std::net::{Shutdown, SocketAddr, TcpStream};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

use rustls::{ClientConnection, StreamOwned};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use url::Host;

use crate::fs_ops::base64_encode;
use crate::sql_engine::{
    ROW_EDIT_BUDGET_MS, RowEditFailure, RowEditStatement, RunControl, SqlDriverError, SqlEditError,
    SqlIntrospectRequest,
};
use crate::sql_http::{
    HttpQueryResult, HttpRows, SslConfig, explain_row_estimate, introspect_postgres_remote,
    postgres_column_type, postgres_text_cell, row_object,
};
use crate::sql_http_tls::{self, PinnedTls};

const MAX_PG_MESSAGE_BYTES: usize = 64 * 1024 * 1024;
const PORTAL_BATCH_ROWS: u32 = 500;
const CANCEL_CONNECT_TIMEOUT: Duration = Duration::from_secs(2);
const SESSION_WAIT_POLL: Duration = Duration::from_millis(20);
const EDIT_LOCK_WAIT_S: u64 = 10;
const MAX_SCRAM_ITERATIONS: u32 = 1_000_000;

// ------------------------------------------------------------ Config & TLS

#[derive(Debug, Clone)]
pub struct PgConnectConfig {
    pub host: String,
    pub port: u16,
    pub addrs: Vec<SocketAddr>,
    pub database: Option<String>,
    pub user: Option<String>,
    pub password: Option<String>,
    pub ssl: SslConfig,
    pub read_only: bool,
    pub connect_timeout: Duration,
}

impl PgConnectConfig {
    /// SHA-256 fingerprint so passwords never sit in plaintext as pool keys.
    pub fn fingerprint(&self) -> String {
        let mut hasher = Sha256::new();
        let fields = json!({
            "host": self.host,
            "port": self.port,
            "database": self.database,
            "user": self.user,
            "password": self.password,
            "sslMode": self.ssl.mode,
            "caPath": self.ssl.ca_path,
            "certPath": self.ssl.cert_path,
            "keyPath": self.ssl.key_path,
            "readOnly": self.read_only,
        });
        hasher.update(fields.to_string().as_bytes());
        hex_lower(&hasher.finalize())
    }
}

pub(crate) fn parse_host_for_tls(host: &str) -> Result<Host<String>, SqlDriverError> {
    let bare = host.trim().trim_matches(['[', ']']);
    if let Ok(ip) = bare.parse::<std::net::IpAddr>() {
        return Ok(match ip {
            std::net::IpAddr::V4(v4) => Host::Ipv4(v4),
            std::net::IpAddr::V6(v6) => Host::Ipv6(v6),
        });
    }
    Host::parse(bare).map_err(|err| SqlDriverError::connect("tls", "tls-hostname", err.to_string()))
}

enum PgStream {
    Plain(TcpStream),
    Tls(Box<StreamOwned<ClientConnection, TcpStream>>),
}

impl PgStream {
    fn set_timeouts(&self, timeout: Option<Duration>) {
        let sock = match self {
            Self::Plain(s) => s,
            Self::Tls(s) => s.get_ref(),
        };
        let _ = sock.set_read_timeout(timeout);
        let _ = sock.set_write_timeout(timeout);
    }
}

impl Read for PgStream {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        match self {
            Self::Plain(s) => s.read(buf),
            Self::Tls(s) => s.read(buf),
        }
    }
}

impl Write for PgStream {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        match self {
            Self::Plain(s) => s.write(buf),
            Self::Tls(s) => s.write(buf),
        }
    }

    fn flush(&mut self) -> io::Result<()> {
        match self {
            Self::Plain(s) => s.flush(),
            Self::Tls(s) => s.flush(),
        }
    }
}

/// Non-blocking liveness probe for an idle pooled TCP socket.
/// Returns `false` on EOF, TLS close_notify alert, or unexpected bytes.
pub(crate) fn tcp_is_alive(sock: &TcpStream, encrypted: bool, allow_async_pg: bool) -> bool {
    if sock.set_nonblocking(true).is_err() {
        return true;
    }
    let mut b = [0u8; 1];
    let alive = match sock.peek(&mut b) {
        Err(err) if err.kind() == io::ErrorKind::WouldBlock => true,
        Ok(0) => false,
        Ok(_) if encrypted => b[0] != 0x15,
        Ok(_) if allow_async_pg => matches!(b[0], b'N' | b'S' | b'A'),
        Ok(_) | Err(_) => false,
    };
    let _ = sock.set_nonblocking(false);
    alive
}

pub(crate) fn connect_pinned_tcp(
    addrs: &[SocketAddr],
    timeout: Duration,
) -> Result<(TcpStream, SocketAddr), SqlDriverError> {
    let deadline = Instant::now() + timeout;
    let mut last_err: Option<io::Error> = None;
    for &addr in addrs {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            break;
        }
        match TcpStream::connect_timeout(&addr, remaining) {
            Ok(sock) => {
                let _ = sock.set_nodelay(true);
                let rw = deadline
                    .saturating_duration_since(Instant::now())
                    .max(Duration::from_millis(1));
                let _ = sock.set_read_timeout(Some(rw));
                let _ = sock.set_write_timeout(Some(rw));
                return Ok((sock, addr));
            }
            Err(err) => last_err = Some(err),
        }
    }
    let detail = last_err
        .map(|e| e.to_string())
        .unwrap_or_else(|| "Connection timed out.".to_string());
    Err(SqlDriverError::connect("tcp", "unreachable", detail))
}

// ------------------------------------------------------------------ Client

#[derive(Debug, Clone)]
struct PgField {
    name: String,
    type_oid: u32,
    type_mod: i32,
}

#[derive(Debug, Clone)]
struct PgServerError {
    severity: String,
    code: String,
    message: String,
    detail: Option<String>,
}

impl PgServerError {
    fn is_fatal(&self) -> bool {
        matches!(self.severity.as_str(), "FATAL" | "PANIC")
    }

    fn formatted_message(&self) -> String {
        match &self.detail {
            Some(d) if !d.is_empty() && !self.message.contains(d) => {
                format!("{} ({d})", self.message)
            }
            _ => self.message.clone(),
        }
    }

    fn into_connect_error(self) -> SqlDriverError {
        let msg = self.formatted_message();
        match self.code.as_str() {
            "28P01" | "28000" => SqlDriverError::connect("auth", "auth", msg),
            "3D000" => SqlDriverError::connect("auth", "database", msg),
            _ => SqlDriverError::connect("server", "unknown", msg),
        }
    }

    fn into_query_error(self) -> SqlDriverError {
        let msg = self.formatted_message();
        match self.code.as_str() {
            "57014" => SqlDriverError::cancelled(msg),
            "57P01" | "57P02" | "57P03" => SqlDriverError::connect("server", "unreachable", msg),
            _ => SqlDriverError::sql(msg),
        }
    }
}

pub struct PgClient {
    reader: BufReader<PgStream>,
    raw_sock: Option<TcpStream>,
    peer_addr: SocketAddr,
    backend_pid: i32,
    backend_secret: i32,
    encrypted: bool,
    healthy: bool,
    server_version_param: Option<String>,
    tx_status: u8,
}

impl PgClient {
    pub fn connect(config: &PgConnectConfig) -> Result<Self, SqlDriverError> {
        sql_http_tls::check_settings(&config.ssl)?;
        let pinned_tls = if config.ssl.mode != "disable" {
            let parsed_host = parse_host_for_tls(&config.host)?;
            Some(PinnedTls::new(&parsed_host, &config.ssl)?)
        } else {
            None
        };

        let (mut tcp, peer_addr) = connect_pinned_tcp(&config.addrs, config.connect_timeout)?;
        let raw_sock = tcp.try_clone().ok();

        let (stream, encrypted) = if let Some(tls) = pinned_tls {
            // PostgreSQL SSLRequest: length 8 + magic 80877103 (0x04d2162f).
            let ssl_req: [u8; 8] = [0, 0, 0, 8, 0x04, 0xd2, 0x16, 0x2f];
            tcp.write_all(&ssl_req)
                .and_then(|()| tcp.flush())
                .map_err(|e| SqlDriverError::connect("tls", "unreachable", e.to_string()))?;
            let mut reply = [0u8; 1];
            tcp.read_exact(&mut reply)
                .map_err(|e| SqlDriverError::connect("tls", "tls-unsupported", e.to_string()))?;
            match reply[0] {
                b'S' => {
                    let wrapped = tls.wrap_stream(tcp)?;
                    (PgStream::Tls(Box::new(wrapped)), true)
                }
                b'N' if config.ssl.mode == "prefer" => (PgStream::Plain(tcp), false),
                b'N' => {
                    return Err(SqlDriverError::connect(
                        "tls",
                        "tls-unsupported",
                        "The server does not support SSL connections.",
                    ));
                }
                other => {
                    return Err(SqlDriverError::connect(
                        "tls",
                        "tls-unsupported",
                        format!("Unexpected SSL negotiation response byte 0x{other:02x}."),
                    ));
                }
            }
        } else {
            (PgStream::Plain(tcp), false)
        };

        let mut client = Self {
            reader: BufReader::new(stream),
            raw_sock,
            peer_addr,
            backend_pid: 0,
            backend_secret: 0,
            encrypted,
            healthy: true,
            server_version_param: None,
            tx_status: b'I',
        };

        client.startup_and_auth(config)?;
        // Clear connect timeout; queries use per-run watchdog + CancelRequest instead.
        client.set_io_timeout(None);
        if config.read_only {
            client.exec_simple("SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY")?;
        }
        Ok(client)
    }

    pub fn is_encrypted(&self) -> bool {
        self.encrypted
    }

    pub fn is_healthy(&self) -> bool {
        self.healthy
    }

    pub fn is_idle_alive(&self) -> bool {
        self.healthy
            && self
                .raw_sock
                .as_ref()
                .is_none_or(|s| tcp_is_alive(s, self.encrypted, true))
    }

    pub fn name_context(&mut self) -> Result<String, SqlDriverError> {
        let (_, rows, _) = self.query_params(
            "SELECT pg_catalog.current_setting('search_path') AS path, \
             current_user::text AS role, \
             EXISTS (SELECT 1 FROM pg_catalog.pg_class WHERE relnamespace = pg_catalog.pg_my_temp_schema()) AS temp",
            &[],
        )?;
        Ok(rows.first().cloned().unwrap_or(Value::Null).to_string())
    }

    pub fn cancel_target(&self) -> Option<(SocketAddr, i32, i32)> {
        (self.backend_pid != 0).then_some((self.peer_addr, self.backend_pid, self.backend_secret))
    }

    pub fn raw_socket_clone(&self) -> Option<TcpStream> {
        self.raw_sock.as_ref().and_then(|s| s.try_clone().ok())
    }

    pub fn set_io_timeout(&self, timeout: Option<Duration>) {
        self.reader.get_ref().set_timeouts(timeout);
    }

    pub fn version(&mut self) -> Result<String, SqlDriverError> {
        let (_, rows, _) = self.query_params("SHOW server_version", &[])?;
        let raw = rows
            .first()
            .and_then(|r| r.get("server_version"))
            .and_then(Value::as_str)
            .or(self.server_version_param.as_deref())
            .unwrap_or("");
        let short = raw.split_whitespace().next().unwrap_or(raw);
        if short.is_empty() {
            Ok("PostgreSQL".to_string())
        } else {
            Ok(format!("PostgreSQL {short}"))
        }
    }

    pub fn estimate_rows(&mut self, sql: &str) -> Result<Option<u64>, SqlDriverError> {
        self.exec_simple("BEGIN READ ONLY")?;
        let outcome = (|| -> Result<Option<u64>, SqlDriverError> {
            self.exec_simple("SET LOCAL lock_timeout = '2s'")?;
            self.exec_simple("SET LOCAL statement_timeout = '5s'")?;
            let explain_sql = format!("EXPLAIN (FORMAT JSON) {sql}");
            let (_, rows, _) = self.query_params(&explain_sql, &[])?;
            let plan = rows
                .first()
                .and_then(Value::as_object)
                .and_then(|obj| obj.get("QUERY PLAN").or_else(|| obj.values().next()));
            Ok(explain_row_estimate(plan))
        })();
        let _ = self.exec_simple("ROLLBACK");
        outcome
    }

    pub fn introspect(&mut self, request: &SqlIntrospectRequest) -> Result<Value, SqlDriverError> {
        self.exec_simple("BEGIN READ ONLY")?;
        let outcome = (|| -> Result<Value, SqlDriverError> {
            self.exec_simple("SET LOCAL search_path = pg_catalog, pg_temp")?;
            self.exec_simple("SET LOCAL statement_timeout = 25000")?;
            introspect_postgres_remote(
                |sql, params| {
                    let (_, rows, _) = self.query_params(sql, params)?;
                    Ok(rows)
                },
                request,
            )
        })();
        let _ = self.exec_simple("ROLLBACK");
        outcome
    }

    pub fn apply_edits(
        &mut self,
        statements: &[RowEditStatement],
        deadline: Instant,
    ) -> Result<usize, SqlEditError> {
        self.exec_simple("BEGIN").map_err(driver_to_edit_err)?;
        let res = (|| -> Result<usize, SqlEditError> {
            self.exec_simple(&format!("SET LOCAL lock_timeout = '{EDIT_LOCK_WAIT_S}s'"))
                .map_err(driver_to_edit_err)?;
            self.exec_simple(&format!(
                "SET LOCAL statement_timeout = '{}ms'",
                ROW_EDIT_BUDGET_MS / 2
            ))
            .map_err(driver_to_edit_err)?;
            for (idx, stmt) in statements.iter().enumerate() {
                if Instant::now() > deadline {
                    return Err(RowEditFailure::TooSlow.into());
                }
                let (_, _, affected) = self.query_params_raw_err(&stmt.sql, &stmt.params).map_err(
                    |err| match err {
                        PgExecError::Server(se)
                            if matches!(se.code.as_str(), "55P03" | "57014") =>
                        {
                            RowEditFailure::TooSlow.into()
                        }
                        PgExecError::Server(se) => driver_to_edit_err(se.into_query_error()),
                        PgExecError::Driver(de) => driver_to_edit_err(de),
                    },
                )?;
                let touched = affected.unwrap_or(0);
                if touched != 1 {
                    return Err(RowEditFailure::Conflict {
                        change: idx + 1,
                        touched,
                    }
                    .into());
                }
            }
            if Instant::now() > deadline {
                return Err(RowEditFailure::TooSlow.into());
            }
            self.exec_simple("COMMIT").map_err(driver_to_edit_err)?;
            Ok(statements.len())
        })();
        if res.is_err() {
            let _ = self.exec_simple("ROLLBACK");
        }
        res
    }

    pub fn terminate(mut self) {
        let _ = self.write_all_flushed(&[b'X', 0, 0, 0, 4]);
    }

    // --------------------------------------------------- Protocol internals

    fn startup_and_auth(&mut self, config: &PgConnectConfig) -> Result<(), SqlDriverError> {
        let user = config.user.as_deref().unwrap_or("");
        if user.contains('\0') {
            return Err(SqlDriverError::connect(
                "auth",
                "auth",
                "PostgreSQL user name cannot contain NUL bytes.",
            ));
        }
        let mut payload = Vec::new();
        payload.extend_from_slice(&0x0003_0000_i32.to_be_bytes());
        push_cstr(&mut payload, "user");
        push_cstr(&mut payload, user);
        if let Some(db) = config.database.as_deref().filter(|s| !s.is_empty()) {
            if db.contains('\0') {
                return Err(SqlDriverError::connect(
                    "auth",
                    "database",
                    "PostgreSQL database name cannot contain NUL bytes.",
                ));
            }
            push_cstr(&mut payload, "database");
            push_cstr(&mut payload, db);
        }
        push_cstr(&mut payload, "application_name");
        push_cstr(&mut payload, "Lingua");
        push_cstr(&mut payload, "client_encoding");
        push_cstr(&mut payload, "UTF8");
        payload.push(0);

        let len = (payload.len() + 4) as i32;
        let mut frame = Vec::with_capacity(payload.len() + 4);
        frame.extend_from_slice(&len.to_be_bytes());
        frame.extend_from_slice(&payload);
        self.write_all_flushed(&frame)?;

        let mut scram_state: Option<ScramClient> = None;
        let mut scram_verified = false;
        let mut auth_ok = false;
        loop {
            let (tag, body) = self.read_msg()?;
            match tag {
                b'R' => {
                    if body.len() < 4 {
                        self.healthy = false;
                        return Err(SqlDriverError::connect(
                            "auth",
                            "auth",
                            "Malformed authentication message.",
                        ));
                    }
                    let code = read_i32(&body[..4]);
                    match code {
                        0 => {
                            if scram_state.is_some() && !scram_verified {
                                self.healthy = false;
                                return Err(SqlDriverError::connect(
                                    "auth",
                                    "auth",
                                    "Server skipped SCRAM-SHA-256 final verification.",
                                ));
                            }
                            auth_ok = true;
                        }
                        3 => {
                            let pw = config.password.as_deref().ok_or_else(|| {
                                SqlDriverError::connect(
                                    "auth",
                                    "auth",
                                    "The server requires a password.",
                                )
                            })?;
                            if pw.contains('\0') {
                                return Err(SqlDriverError::connect(
                                    "auth",
                                    "auth",
                                    "PostgreSQL password cannot contain NUL bytes.",
                                ));
                            }
                            let mut p = Vec::with_capacity(pw.len() + 1);
                            push_cstr(&mut p, pw);
                            self.write_msg_flushed(b'p', &p)?;
                        }
                        5 => {
                            if body.len() < 8 {
                                return Err(SqlDriverError::connect(
                                    "auth",
                                    "auth",
                                    "Malformed MD5 salt.",
                                ));
                            }
                            let pw = config.password.as_deref().ok_or_else(|| {
                                SqlDriverError::connect(
                                    "auth",
                                    "auth",
                                    "The server requires a password.",
                                )
                            })?;
                            let response = pg_md5_password(user, pw, &body[4..8]);
                            let mut p = Vec::with_capacity(response.len() + 1);
                            push_cstr(&mut p, &response);
                            self.write_msg_flushed(b'p', &p)?;
                        }
                        10 => {
                            let mechs = parse_cstr_list(&body[4..]);
                            if !mechs.iter().any(|m| m == "SCRAM-SHA-256") {
                                return Err(SqlDriverError::connect(
                                    "auth",
                                    "auth",
                                    format!(
                                        "Unsupported PostgreSQL SASL mechanisms: {}",
                                        mechs.join(", ")
                                    ),
                                ));
                            }
                            let pw = config.password.as_deref().ok_or_else(|| {
                                SqlDriverError::connect(
                                    "auth",
                                    "auth",
                                    "The server requires a password.",
                                )
                            })?;
                            let (scram, initial) = ScramClient::start(pw)?;
                            scram_state = Some(scram);
                            let mut p = Vec::new();
                            push_cstr(&mut p, "SCRAM-SHA-256");
                            p.extend_from_slice(&(initial.len() as i32).to_be_bytes());
                            p.extend_from_slice(initial.as_bytes());
                            self.write_msg_flushed(b'p', &p)?;
                        }
                        11 => {
                            let server_first = std::str::from_utf8(&body[4..]).map_err(|_| {
                                SqlDriverError::connect(
                                    "auth",
                                    "auth",
                                    "Invalid UTF-8 in SCRAM server-first message.",
                                )
                            })?;
                            let scram = scram_state.as_mut().ok_or_else(|| {
                                SqlDriverError::connect(
                                    "auth",
                                    "auth",
                                    "Unexpected SCRAM continue message.",
                                )
                            })?;
                            if scram.expected_server_sig.is_some() {
                                self.healthy = false;
                                return Err(SqlDriverError::connect(
                                    "auth",
                                    "auth",
                                    "Unexpected duplicate SCRAM continue message.",
                                ));
                            }
                            let client_final = scram.handle_server_first(server_first)?;
                            self.write_msg_flushed(b'p', client_final.as_bytes())?;
                        }
                        12 => {
                            let server_final = std::str::from_utf8(&body[4..]).map_err(|_| {
                                SqlDriverError::connect(
                                    "auth",
                                    "auth",
                                    "Invalid UTF-8 in SCRAM server-final message.",
                                )
                            })?;
                            let scram = scram_state.as_ref().ok_or_else(|| {
                                SqlDriverError::connect(
                                    "auth",
                                    "auth",
                                    "Unexpected SCRAM final message.",
                                )
                            })?;
                            scram.verify_server_final(server_final)?;
                            scram_verified = true;
                        }
                        other => {
                            return Err(SqlDriverError::connect(
                                "auth",
                                "auth",
                                format!("Unsupported PostgreSQL authentication method ({other})."),
                            ));
                        }
                    }
                }
                b'K' if body.len() >= 8 => {
                    self.backend_pid = read_i32(&body[..4]);
                    self.backend_secret = read_i32(&body[4..8]);
                }
                b'S' => {
                    let parts = parse_cstr_list(&body);
                    if parts.len() >= 2 && parts[0] == "server_version" {
                        self.server_version_param = Some(parts[1].clone());
                    }
                }
                b'N' => {} // NoticeResponse
                b'E' => {
                    self.healthy = false;
                    return Err(parse_pg_error(&body).into_connect_error());
                }
                b'Z' => {
                    if !auth_ok || (scram_state.is_some() && !scram_verified) {
                        self.healthy = false;
                        return Err(SqlDriverError::connect(
                            "auth",
                            "auth",
                            "Server sent ReadyForQuery before completing authentication.",
                        ));
                    }
                    self.tx_status = body.first().copied().unwrap_or(b'I');
                    return Ok(());
                }
                _ => {}
            }
        }
    }

    fn fail_copy_in(&mut self, send_sync: bool) -> Result<(), SqlDriverError> {
        let mut buf = Vec::new();
        let mut p = Vec::new();
        push_cstr(&mut p, "COPY FROM STDIN is not supported.");
        append_msg(&mut buf, b'f', &p);
        if send_sync {
            append_sync(&mut buf);
        }
        self.write_all_flushed(&buf)
    }

    fn exec_simple(&mut self, sql: &str) -> Result<(), SqlDriverError> {
        if sql.contains('\0') {
            return Err(SqlDriverError::sql(
                "SQL statement cannot contain NUL bytes.",
            ));
        }
        let mut payload = Vec::with_capacity(sql.len() + 1);
        push_cstr(&mut payload, sql);
        self.write_msg_flushed(b'Q', &payload)?;
        let mut err: Option<PgServerError> = None;
        loop {
            let (tag, body) = match self.read_msg() {
                Ok(m) => m,
                Err(io_err) => {
                    if let Some(se) = err {
                        self.healthy = false;
                        return Err(se.into_query_error());
                    }
                    return Err(io_err);
                }
            };
            match tag {
                b'G' | b'W' => {
                    self.fail_copy_in(false)?;
                }
                b'E' => {
                    let se = parse_pg_error(&body);
                    if se.is_fatal() {
                        self.healthy = false;
                    }
                    if err.is_none() {
                        err = Some(se);
                    }
                }
                b'Z' => {
                    self.tx_status = body.first().copied().unwrap_or(b'I');
                    if let Some(se) = err {
                        return Err(se.into_query_error());
                    }
                    return Ok(());
                }
                _ => {}
            }
        }
    }

    fn query_params(
        &mut self,
        sql: &str,
        params: &[Option<String>],
    ) -> Result<PgQueryOutput, SqlDriverError> {
        self.query_params_raw_err(sql, params).map_err(|e| match e {
            PgExecError::Server(se) => se.into_query_error(),
            PgExecError::Driver(de) => de,
        })
    }

    fn query_params_raw_err(
        &mut self,
        sql: &str,
        params: &[Option<String>],
    ) -> Result<PgQueryOutput, PgExecError> {
        if sql.contains('\0') {
            return Err(PgExecError::Driver(SqlDriverError::sql(
                "SQL statement cannot contain NUL bytes.",
            )));
        }
        let mut buf = Vec::new();
        append_parse(&mut buf, "", sql);
        append_bind(&mut buf, "", "", params);
        append_describe_portal(&mut buf, "");
        append_execute(&mut buf, "", 0);
        append_close_portal(&mut buf, "");
        append_sync(&mut buf);
        self.write_all_flushed(&buf).map_err(PgExecError::Driver)?;

        let mut fields: Vec<PgField> = Vec::new();
        let mut names: Vec<String> = Vec::new();
        let mut rows: Vec<Value> = Vec::new();
        let mut affected: Option<u64> = None;
        let mut err: Option<PgServerError> = None;

        loop {
            let (tag, body) = match self.read_msg() {
                Ok(m) => m,
                Err(io_err) => {
                    if let Some(se) = err {
                        self.healthy = false;
                        return Err(PgExecError::Server(se));
                    }
                    return Err(PgExecError::Driver(io_err));
                }
            };
            match tag {
                b'T' => {
                    fields = parse_row_description(&body).map_err(|e| {
                        self.healthy = false;
                        PgExecError::Driver(e)
                    })?;
                    names = fields.iter().map(|f| f.name.clone()).collect();
                }
                b'D' => {
                    let row = parse_data_row(&body, &fields, &names).map_err(|e| {
                        self.healthy = false;
                        PgExecError::Driver(e)
                    })?;
                    rows.push(row);
                }
                b'C' => {
                    let cmd = read_cstr(&body);
                    if fields.is_empty() {
                        affected = parse_command_tag_rows(cmd);
                    }
                }
                b'G' | b'W' => {
                    self.fail_copy_in(true).map_err(PgExecError::Driver)?;
                }
                b'E' => {
                    let se = parse_pg_error(&body);
                    if se.is_fatal() {
                        self.healthy = false;
                    }
                    if err.is_none() {
                        err = Some(se);
                    }
                }
                b'Z' => {
                    self.tx_status = body.first().copied().unwrap_or(b'I');
                    if let Some(se) = err {
                        return Err(PgExecError::Server(se));
                    }
                    let columns = fields_to_metadata(&fields);
                    return Ok((columns, rows, affected));
                }
                _ => {}
            }
        }
    }

    fn start_portal(&mut self, sql: &str, guarded_ro: bool) -> Result<PortalStart, SqlDriverError> {
        if sql.contains('\0') {
            return Err(SqlDriverError::sql(
                "SQL statement cannot contain NUL bytes.",
            ));
        }
        if guarded_ro {
            self.exec_simple("BEGIN READ ONLY")?;
        }
        let mut buf = Vec::new();
        append_parse(&mut buf, "", sql);
        append_bind(&mut buf, "", "", &[]);
        append_describe_portal(&mut buf, "");
        append_execute(&mut buf, "", PORTAL_BATCH_ROWS);
        append_flush(&mut buf);
        if let Err(err) = self.write_all_flushed(&buf) {
            self.healthy = false;
            return Err(err);
        }

        let mut fields: Vec<PgField> = Vec::new();
        let mut names: Vec<String> = Vec::new();
        let mut rows: VecDeque<Value> = VecDeque::new();

        loop {
            let (tag, body) = self.read_msg()?;
            match tag {
                b'1' | b'2' | b'n' | b'N' | b'S' | b'A' => {}
                b'T' => {
                    fields = match parse_row_description(&body) {
                        Ok(f) => f,
                        Err(e) => {
                            self.healthy = false;
                            return Err(e);
                        }
                    };
                    names = fields.iter().map(|f| f.name.clone()).collect();
                }
                b'D' => match parse_data_row(&body, &fields, &names) {
                    Ok(row) => rows.push_back(row),
                    Err(e) => {
                        self.healthy = false;
                        return Err(e);
                    }
                },
                b's' => {
                    let columns = fields_to_metadata(&fields);
                    return Ok(PortalStart::Suspended {
                        columns,
                        fields,
                        names,
                        rows,
                    });
                }
                b'C' => {
                    let cmd = read_cstr(&body);
                    let affected = if fields.is_empty() {
                        parse_command_tag_rows(cmd)
                    } else {
                        None
                    };
                    self.finish_portal_sync(guarded_ro)?;
                    let columns = fields_to_metadata(&fields);
                    return Ok(PortalStart::Finished {
                        columns,
                        rows: rows.into_iter().collect(),
                        affected_rows: affected,
                    });
                }
                b'I' => {
                    self.finish_portal_sync(guarded_ro)?;
                    return Ok(PortalStart::Finished {
                        columns: Vec::new(),
                        rows: Vec::new(),
                        affected_rows: None,
                    });
                }
                b'G' | b'W' => {
                    self.fail_copy_in(true)?;
                }
                b'E' => {
                    let se = parse_pg_error(&body);
                    if se.is_fatal() {
                        self.healthy = false;
                        return Err(se.into_query_error());
                    }
                    if self.sync_and_drain().is_err()
                        || (guarded_ro && self.exec_simple("ROLLBACK").is_err())
                    {
                        self.healthy = false;
                    }
                    return Err(se.into_query_error());
                }
                _ => {}
            }
        }
    }

    fn fetch_portal_batch(
        &mut self,
        fields: &[PgField],
        names: &[String],
        guarded_ro: bool,
    ) -> Result<(VecDeque<Value>, bool), SqlDriverError> {
        let mut buf = Vec::new();
        append_execute(&mut buf, "", PORTAL_BATCH_ROWS);
        append_flush(&mut buf);
        self.write_all_flushed(&buf)?;

        let mut rows = VecDeque::new();
        loop {
            let (tag, body) = self.read_msg()?;
            match tag {
                b'D' => match parse_data_row(&body, fields, names) {
                    Ok(row) => rows.push_back(row),
                    Err(e) => {
                        self.healthy = false;
                        return Err(e);
                    }
                },
                b's' => return Ok((rows, false)),
                b'C' | b'I' => {
                    self.finish_portal_sync(guarded_ro)?;
                    return Ok((rows, true));
                }
                b'G' | b'W' => {
                    self.fail_copy_in(true)?;
                }
                b'E' => {
                    let se = parse_pg_error(&body);
                    if se.is_fatal() {
                        self.healthy = false;
                        return Err(se.into_query_error());
                    }
                    if self.sync_and_drain().is_err()
                        || (guarded_ro && self.exec_simple("ROLLBACK").is_err())
                    {
                        self.healthy = false;
                    }
                    return Err(se.into_query_error());
                }
                b'N' | b'S' | b'A' => {}
                _ => {}
            }
        }
    }

    fn finish_portal_sync(&mut self, guarded_ro: bool) -> Result<(), SqlDriverError> {
        let mut buf = Vec::new();
        append_close_portal(&mut buf, "");
        append_sync(&mut buf);
        self.write_all_flushed(&buf)?;
        self.drain_until_ready()?;
        if guarded_ro && let Err(err) = self.exec_simple("ROLLBACK") {
            self.healthy = false;
            return Err(err);
        }
        Ok(())
    }

    fn sync_and_drain(&mut self) -> Result<(), SqlDriverError> {
        let mut buf = Vec::new();
        append_sync(&mut buf);
        self.write_all_flushed(&buf)?;
        self.drain_until_ready()
    }

    fn drain_until_ready(&mut self) -> Result<(), SqlDriverError> {
        loop {
            let (tag, body) = self.read_msg()?;
            if tag == b'Z' {
                self.tx_status = body.first().copied().unwrap_or(b'I');
                return Ok(());
            }
        }
    }

    fn write_msg_flushed(&mut self, tag: u8, payload: &[u8]) -> Result<(), SqlDriverError> {
        let mut frame = Vec::with_capacity(payload.len() + 5);
        frame.push(tag);
        frame.extend_from_slice(&((payload.len() + 4) as i32).to_be_bytes());
        frame.extend_from_slice(payload);
        self.write_all_flushed(&frame)
    }

    fn write_all_flushed(&mut self, data: &[u8]) -> Result<(), SqlDriverError> {
        let stream = self.reader.get_mut();
        stream
            .write_all(data)
            .and_then(|()| stream.flush())
            .map_err(|err| {
                self.healthy = false;
                classify_io_error(&err)
            })
    }

    fn read_msg(&mut self) -> Result<(u8, Vec<u8>), SqlDriverError> {
        let mut header = [0u8; 5];
        self.reader.read_exact(&mut header).map_err(|err| {
            self.healthy = false;
            classify_io_error(&err)
        })?;
        let tag = header[0];
        let len = i32::from_be_bytes([header[1], header[2], header[3], header[4]]);
        if len < 4 {
            self.healthy = false;
            return Err(SqlDriverError::connect(
                "server",
                "unknown",
                format!("Invalid PostgreSQL message length ({len})."),
            ));
        }
        let payload_len = (len - 4) as usize;
        if payload_len > MAX_PG_MESSAGE_BYTES {
            self.healthy = false;
            return Err(SqlDriverError::sql(format!(
                "A PostgreSQL message exceeded the {} MB limit.",
                MAX_PG_MESSAGE_BYTES / (1024 * 1024)
            )));
        }
        let mut body = vec![0u8; payload_len];
        if payload_len > 0 {
            self.reader.read_exact(&mut body).map_err(|err| {
                self.healthy = false;
                classify_io_error(&err)
            })?;
        }
        Ok((tag, body))
    }
}

type PgQueryOutput = (Vec<Value>, Vec<Value>, Option<u64>);

enum PgExecError {
    Server(PgServerError),
    Driver(SqlDriverError),
}

enum PortalStart {
    Finished {
        columns: Vec<Value>,
        rows: Vec<Value>,
        affected_rows: Option<u64>,
    },
    Suspended {
        columns: Vec<Value>,
        fields: Vec<PgField>,
        names: Vec<String>,
        rows: VecDeque<Value>,
    },
}

/// Sends PostgreSQL's out-of-band `CancelRequest` over a fresh pinned TCP socket.
/// Returns `true` if the cancel packet was written and flushed.
pub fn send_cancel_request(addr: SocketAddr, pid: i32, secret: i32) -> bool {
    let Ok(mut sock) = TcpStream::connect_timeout(&addr, CANCEL_CONNECT_TIMEOUT) else {
        return false;
    };
    let _ = sock.set_write_timeout(Some(CANCEL_CONNECT_TIMEOUT));
    let mut req = [0u8; 16];
    req[0..4].copy_from_slice(&16_i32.to_be_bytes());
    req[4..8].copy_from_slice(&80_877_102_i32.to_be_bytes());
    req[8..12].copy_from_slice(&pid.to_be_bytes());
    req[12..16].copy_from_slice(&secret.to_be_bytes());
    sock.write_all(&req).and_then(|()| sock.flush()).is_ok()
}

// ------------------------------------------------------ Persistent sessions

#[derive(Default)]
struct PgSlotState {
    busy: bool,
    fingerprint: String,
    client: Option<PgClient>,
    active_raw: Option<TcpStream>,
}

#[derive(Default)]
struct PgSessionSlot {
    state: Mutex<PgSlotState>,
    ready: Condvar,
}

#[derive(Default)]
pub struct PgSessionPool {
    slots: Mutex<HashMap<String, Arc<PgSessionSlot>>>,
}

struct PgSessionLease {
    slot: Arc<PgSessionSlot>,
    client: Option<PgClient>,
    hook_active: Arc<AtomicBool>,
    alive: bool,
}

impl PgSessionLease {
    fn client_mut(&mut self) -> &mut PgClient {
        self.client.as_mut().expect("leased PgClient present")
    }
}

impl Drop for PgSessionLease {
    fn drop(&mut self) {
        self.hook_active.store(false, Ordering::SeqCst);
        let client = self.client.take();
        let mut state = self.slot.state.lock().expect("pg slot mutex");
        state.active_raw = None;
        match client {
            Some(c) if self.alive && c.is_healthy() => state.client = Some(c),
            Some(c) => c.terminate(),
            None => {}
        }
        state.busy = false;
        self.slot.ready.notify_all();
    }
}

struct PgPortalRows {
    lease: PgSessionLease,
    fields: Vec<PgField>,
    names: Vec<String>,
    buf: VecDeque<Value>,
    done: bool,
    guarded_ro: bool,
}

impl Iterator for PgPortalRows {
    type Item = Result<Value, SqlDriverError>;

    fn next(&mut self) -> Option<Self::Item> {
        loop {
            if let Some(row) = self.buf.pop_front() {
                return Some(Ok(row));
            }
            if self.done {
                return None;
            }
            match self.lease.client_mut().fetch_portal_batch(
                &self.fields,
                &self.names,
                self.guarded_ro,
            ) {
                Ok((batch, finished)) => {
                    self.buf = batch;
                    self.done = finished;
                    if let Some(row) = self.buf.pop_front() {
                        return Some(Ok(row));
                    }
                    if self.done {
                        return None;
                    }
                }
                Err(err) => {
                    self.done = true;
                    if !self.lease.client_mut().is_healthy() {
                        self.lease.alive = false;
                    }
                    return Some(Err(err));
                }
            }
        }
    }
}

impl Drop for PgPortalRows {
    fn drop(&mut self) {
        if !self.done {
            let ok = self
                .lease
                .client_mut()
                .finish_portal_sync(self.guarded_ro)
                .is_ok();
            if !ok {
                self.lease.alive = false;
            }
            self.done = true;
        }
    }
}

impl PgSessionPool {
    fn slot_for(&self, session_id: &str) -> Arc<PgSessionSlot> {
        let mut slots = self.slots.lock().expect("pg session pool mutex");
        Arc::clone(
            slots
                .entry(session_id.to_string())
                .or_insert_with(|| Arc::new(PgSessionSlot::default())),
        )
    }

    pub fn drop_session(&self, conn_id: &str) {
        let keys = [conn_id.to_string(), format!("{conn_id}#xro")];
        let removed: Vec<Arc<PgSessionSlot>> = {
            let mut slots = self.slots.lock().expect("pg session pool mutex");
            keys.iter().filter_map(|k| slots.remove(k)).collect()
        };
        for slot in removed {
            let mut state = slot.state.lock().expect("pg slot mutex");
            if let Some(c) = state.client.take() {
                c.terminate();
            }
            if let Some(sock) = state.active_raw.take() {
                let _ = sock.shutdown(Shutdown::Both);
            }
        }
    }

    pub fn stop_all(&self) {
        let removed: Vec<Arc<PgSessionSlot>> = {
            let mut slots = self.slots.lock().expect("pg session pool mutex");
            slots.drain().map(|(_, s)| s).collect()
        };
        for slot in removed {
            let mut state = slot.state.lock().expect("pg slot mutex");
            if let Some(c) = state.client.take() {
                c.terminate();
            }
            if let Some(sock) = state.active_raw.take() {
                let _ = sock.shutdown(Shutdown::Both);
            }
        }
    }

    pub fn editor_name_context(&self, conn_id: &str) -> Option<Result<String, SqlDriverError>> {
        let slot = {
            let slots = self.slots.lock().expect("pg session pool mutex");
            slots.get(conn_id).cloned()?
        };
        let mut client = {
            let mut state = slot.state.lock().expect("pg slot mutex");
            let deadline = Instant::now() + Duration::from_millis(200);
            while state.busy {
                let rem = deadline.saturating_duration_since(Instant::now());
                if rem.is_zero() {
                    return Some(Err(SqlDriverError::sql("Editor session busy.")));
                }
                let (next, _) = slot
                    .ready
                    .wait_timeout(state, rem.min(SESSION_WAIT_POLL))
                    .expect("pg slot condvar");
                state = next;
            }
            let c = state.client.take()?;
            if c.tx_status == b'I' && !c.is_idle_alive() {
                c.terminate();
                return None;
            }
            state.busy = true;
            c
        };
        client.set_io_timeout(Some(Duration::from_secs(3)));
        let res = client.name_context();
        client.set_io_timeout(None);
        {
            let mut state = slot.state.lock().expect("pg slot mutex");
            if client.is_healthy() {
                state.client = Some(client);
            } else {
                client.terminate();
            }
            state.busy = false;
            slot.ready.notify_all();
        }
        Some(res)
    }

    fn acquire(
        &self,
        session_id: &str,
        config: &PgConnectConfig,
        control: &RunControl,
    ) -> Result<PgSessionLease, SqlDriverError> {
        let slot = self.slot_for(session_id);
        let fp = config.fingerprint();
        let existing = {
            let mut state = slot.state.lock().expect("pg slot mutex");
            while state.busy {
                control.check()?;
                let (next, _) = slot
                    .ready
                    .wait_timeout(state, SESSION_WAIT_POLL)
                    .expect("pg slot condvar");
                state = next;
            }
            control.check()?;
            state.busy = true;
            if state.fingerprint == fp
                && state
                    .client
                    .as_ref()
                    .is_some_and(|c| c.is_healthy() && (c.tx_status != b'I' || c.is_idle_alive()))
            {
                state.client.take()
            } else {
                if let Some(old) = state.client.take() {
                    old.terminate();
                }
                state.fingerprint = fp;
                None
            }
        };

        let client = match existing {
            Some(c) => c,
            None => match PgClient::connect(config) {
                Ok(c) => c,
                Err(err) => {
                    let mut state = slot.state.lock().expect("pg slot mutex");
                    state.busy = false;
                    slot.ready.notify_all();
                    return Err(err);
                }
            },
        };

        {
            let mut state = slot.state.lock().expect("pg slot mutex");
            state.active_raw = client.raw_socket_clone();
        }
        Ok(PgSessionLease {
            slot,
            client: Some(client),
            hook_active: Arc::new(AtomicBool::new(false)),
            alive: true,
        })
    }

    /// Executes one SQL statement on a persistent PostgreSQL session, streaming
    /// large result sets via a server-side portal and wiring out-of-band CancelRequest.
    pub fn run_query(
        &self,
        session_id: &str,
        config: &PgConnectConfig,
        sql: &str,
        host_read_write: bool,
        control: &RunControl,
    ) -> Result<HttpQueryResult, SqlDriverError> {
        let mut lease = self.acquire(session_id, config, control)?;
        let hook_active = Arc::clone(&lease.hook_active);
        hook_active.store(true, Ordering::SeqCst);
        let fallback_sock = lease.client_mut().raw_socket_clone();
        if let Some((addr, pid, secret)) = lease.client_mut().cancel_target() {
            let active = Arc::clone(&hook_active);
            control.set_cancel_hook(Box::new(move || {
                if !active.load(Ordering::SeqCst) {
                    return;
                }
                let sent = send_cancel_request(addr, pid, secret);
                if !sent {
                    if let Some(sock) = fallback_sock {
                        let _ = sock.shutdown(Shutdown::Both);
                    }
                    return;
                }
                for _ in 0..25 {
                    if !active.load(Ordering::SeqCst) {
                        return;
                    }
                    std::thread::sleep(Duration::from_millis(10));
                }
                if active.load(Ordering::SeqCst)
                    && let Some(sock) = fallback_sock
                {
                    let _ = sock.shutdown(Shutdown::Both);
                }
            }));
        } else if let Some(sock) = fallback_sock {
            let active = Arc::clone(&hook_active);
            control.set_cancel_hook(Box::new(move || {
                if active.load(Ordering::SeqCst) {
                    let _ = sock.shutdown(Shutdown::Both);
                }
            }));
        }

        let started = Instant::now();
        // Confirmed single write on a read-only connection: one read-write transaction.
        if config.read_only && host_read_write {
            let client = lease.client_mut();
            let outcome = (|| -> Result<HttpQueryResult, SqlDriverError> {
                client.exec_simple("BEGIN READ WRITE")?;
                let res = client.query_params(sql, &[]);
                match res {
                    Ok((columns, rows, affected_rows)) => {
                        client.exec_simple("COMMIT")?;
                        let execute_ms = started.elapsed().as_secs_f64() * 1000.0;
                        Ok(HttpQueryResult {
                            columns,
                            rows: Box::new(rows.into_iter().map(Ok)),
                            streamed: false,
                            affected_rows,
                            execute_ms,
                        })
                    }
                    Err(err) => {
                        if client.is_healthy() && client.exec_simple("ROLLBACK").is_err() {
                            client.healthy = false;
                        }
                        Err(err)
                    }
                }
            })();
            control.clear_cancel_hook();
            hook_active.store(false, Ordering::SeqCst);
            if outcome.is_err()
                && let Err(stop_err) = control.check()
            {
                lease.alive = false;
                return Err(stop_err);
            }
            return outcome;
        }

        let guarded_ro = config.read_only;
        let portal = lease.client_mut().start_portal(sql, guarded_ro);
        control.clear_cancel_hook();
        hook_active.store(false, Ordering::SeqCst);
        let portal = match portal {
            Ok(p) => p,
            Err(err) => {
                if let Err(stop_err) = control.check() {
                    lease.alive = false;
                    return Err(stop_err);
                }
                return Err(err);
            }
        };
        let execute_ms = started.elapsed().as_secs_f64() * 1000.0;
        match portal {
            PortalStart::Finished {
                columns,
                rows,
                affected_rows,
            } => Ok(HttpQueryResult {
                columns,
                rows: Box::new(rows.into_iter().map(Ok)),
                streamed: false,
                affected_rows,
                execute_ms,
            }),
            PortalStart::Suspended {
                columns,
                fields,
                names,
                rows,
            } => {
                let iter: HttpRows = Box::new(PgPortalRows {
                    lease,
                    fields,
                    names,
                    buf: rows,
                    done: false,
                    guarded_ro,
                });
                Ok(HttpQueryResult {
                    columns,
                    rows: iter,
                    streamed: true,
                    affected_rows: None,
                    execute_ms,
                })
            }
        }
    }
}

// ------------------------------------------------ Wire encoding & decoding

fn push_cstr(buf: &mut Vec<u8>, s: &str) {
    buf.extend_from_slice(s.as_bytes());
    buf.push(0);
}

fn append_msg(buf: &mut Vec<u8>, tag: u8, payload: &[u8]) {
    buf.push(tag);
    buf.extend_from_slice(&((payload.len() + 4) as i32).to_be_bytes());
    buf.extend_from_slice(payload);
}

fn append_parse(buf: &mut Vec<u8>, stmt: &str, sql: &str) {
    let mut p = Vec::with_capacity(stmt.len() + sql.len() + 4);
    push_cstr(&mut p, stmt);
    push_cstr(&mut p, sql);
    p.extend_from_slice(&0_i16.to_be_bytes());
    append_msg(buf, b'P', &p);
}

fn append_bind(buf: &mut Vec<u8>, portal: &str, stmt: &str, params: &[Option<String>]) {
    let mut p = Vec::new();
    push_cstr(&mut p, portal);
    push_cstr(&mut p, stmt);
    // All parameters use text format (0).
    p.extend_from_slice(&0_i16.to_be_bytes());
    p.extend_from_slice(&(params.len() as i16).to_be_bytes());
    for param in params {
        match param {
            None => p.extend_from_slice(&(-1_i32).to_be_bytes()),
            Some(s) => {
                p.extend_from_slice(&(s.len() as i32).to_be_bytes());
                p.extend_from_slice(s.as_bytes());
            }
        }
    }
    // All result columns use text format (0) to match Electron's text decoders.
    p.extend_from_slice(&0_i16.to_be_bytes());
    append_msg(buf, b'B', &p);
}

fn append_describe_portal(buf: &mut Vec<u8>, portal: &str) {
    let mut p = Vec::with_capacity(portal.len() + 2);
    p.push(b'P');
    push_cstr(&mut p, portal);
    append_msg(buf, b'D', &p);
}

fn append_execute(buf: &mut Vec<u8>, portal: &str, max_rows: u32) {
    let mut p = Vec::with_capacity(portal.len() + 5);
    push_cstr(&mut p, portal);
    p.extend_from_slice(&(max_rows as i32).to_be_bytes());
    append_msg(buf, b'E', &p);
}

fn append_close_portal(buf: &mut Vec<u8>, portal: &str) {
    let mut p = Vec::with_capacity(portal.len() + 2);
    p.push(b'P');
    push_cstr(&mut p, portal);
    append_msg(buf, b'C', &p);
}

fn append_flush(buf: &mut Vec<u8>) {
    buf.extend_from_slice(&[b'H', 0, 0, 0, 4]);
}

fn append_sync(buf: &mut Vec<u8>) {
    buf.extend_from_slice(&[b'S', 0, 0, 0, 4]);
}

fn read_i16(bytes: &[u8]) -> i16 {
    i16::from_be_bytes([bytes[0], bytes[1]])
}

fn read_i32(bytes: &[u8]) -> i32 {
    i32::from_be_bytes([bytes[0], bytes[1], bytes[2], bytes[3]])
}

fn read_cstr(bytes: &[u8]) -> &str {
    let end = bytes.iter().position(|&b| b == 0).unwrap_or(bytes.len());
    std::str::from_utf8(&bytes[..end]).unwrap_or("")
}

fn parse_cstr_list(bytes: &[u8]) -> Vec<String> {
    let mut out = Vec::new();
    let mut pos = 0;
    while pos < bytes.len() {
        let Some(rel) = bytes[pos..].iter().position(|&b| b == 0) else {
            break;
        };
        if rel == 0 {
            break;
        }
        out.push(String::from_utf8_lossy(&bytes[pos..pos + rel]).into_owned());
        pos += rel + 1;
    }
    out
}

fn parse_pg_error(bytes: &[u8]) -> PgServerError {
    let mut severity = String::new();
    let mut legacy_severity = String::new();
    let mut code = String::new();
    let mut message = String::new();
    let mut detail = None;
    let mut pos = 0;
    while pos < bytes.len() {
        let field = bytes[pos];
        pos += 1;
        if field == 0 {
            break;
        }
        let rel = bytes[pos..]
            .iter()
            .position(|&b| b == 0)
            .unwrap_or(bytes.len() - pos);
        let val = String::from_utf8_lossy(&bytes[pos..pos + rel]).into_owned();
        pos = (pos + rel + 1).min(bytes.len());
        match field {
            b'V' => severity = val,
            b'S' => legacy_severity = val,
            b'C' => code = val,
            b'M' => message = val,
            b'D' => detail = Some(val),
            _ => {}
        }
    }
    if severity.is_empty() {
        severity = legacy_severity;
    }
    if message.is_empty() {
        message = "PostgreSQL error.".to_string();
    }
    PgServerError {
        severity,
        code,
        message,
        detail,
    }
}

fn parse_row_description(bytes: &[u8]) -> Result<Vec<PgField>, SqlDriverError> {
    if bytes.len() < 2 {
        return Err(SqlDriverError::sql("Malformed RowDescription message."));
    }
    let count = read_i16(&bytes[..2]).max(0) as usize;
    let mut fields = Vec::with_capacity(count);
    let mut pos = 2;
    for _ in 0..count {
        let Some(rel) = bytes[pos..].iter().position(|&b| b == 0) else {
            return Err(SqlDriverError::sql("Truncated RowDescription field name."));
        };
        let name = String::from_utf8_lossy(&bytes[pos..pos + rel]).into_owned();
        pos += rel + 1;
        if pos + 18 > bytes.len() {
            return Err(SqlDriverError::sql("Truncated RowDescription metadata."));
        }
        // table_oid (4), col_attr (2), type_oid (4), type_size (2), type_mod (4), format (2)
        let type_oid = read_i32(&bytes[pos + 6..pos + 10]) as u32;
        let type_mod = read_i32(&bytes[pos + 12..pos + 16]);
        pos += 18;
        fields.push(PgField {
            name,
            type_oid,
            type_mod,
        });
    }
    Ok(fields)
}

fn parse_data_row(
    bytes: &[u8],
    fields: &[PgField],
    names: &[String],
) -> Result<Value, SqlDriverError> {
    if bytes.len() < 2 {
        return Err(SqlDriverError::sql("Malformed DataRow message."));
    }
    let count = read_i16(&bytes[..2]).max(0) as usize;
    let mut pos = 2;
    let mut vals = Vec::with_capacity(count);
    for idx in 0..count {
        if pos + 4 > bytes.len() {
            return Err(SqlDriverError::sql("Truncated DataRow column length."));
        }
        let len = read_i32(&bytes[pos..pos + 4]);
        pos += 4;
        let oid = fields.get(idx).map(|f| f.type_oid).unwrap_or(25);
        if len < 0 {
            vals.push(Value::Null);
        } else {
            let n = len as usize;
            if pos + n > bytes.len() {
                return Err(SqlDriverError::sql("Truncated DataRow column payload."));
            }
            let text = String::from_utf8_lossy(&bytes[pos..pos + n]);
            vals.push(postgres_text_cell(Some(text.as_ref()), oid));
            pos += n;
        }
    }
    Ok(row_object(names, vals))
}

fn fields_to_metadata(fields: &[PgField]) -> Vec<Value> {
    fields
        .iter()
        .map(|f| {
            json!({
                "name": f.name,
                "type": postgres_column_type(f.type_oid, f.type_mod),
            })
        })
        .collect()
}

fn parse_command_tag_rows(tag: &str) -> Option<u64> {
    let parts: Vec<&str> = tag.split_whitespace().collect();
    match parts.as_slice() {
        ["INSERT", _, count] => count.parse::<u64>().ok(),
        [
            "UPDATE" | "DELETE" | "MERGE" | "MOVE" | "FETCH" | "COPY",
            count,
        ] => count.parse::<u64>().ok(),
        _ => None,
    }
}

fn classify_io_error(err: &io::Error) -> SqlDriverError {
    if matches!(
        err.kind(),
        io::ErrorKind::ConnectionRefused
            | io::ErrorKind::TimedOut
            | io::ErrorKind::HostUnreachable
            | io::ErrorKind::NetworkUnreachable
            | io::ErrorKind::ConnectionReset
            | io::ErrorKind::UnexpectedEof
            | io::ErrorKind::BrokenPipe
    ) {
        SqlDriverError::connect("tcp", "unreachable", err.to_string())
    } else {
        SqlDriverError::connect("server", "unknown", err.to_string())
    }
}

fn driver_to_edit_err(err: SqlDriverError) -> SqlEditError {
    SqlEditError {
        message: err.message,
        fix: err.fix,
        edit: None,
    }
}

// ------------------------------------------------ SCRAM-SHA-256 & MD5 auth

/// RFC 4013 SASLprep subset matching `pg_saslprep` and node-postgres:
/// map RFC 3454 Table C.1.2 spaces to ASCII space, strip Table B.1 characters, then NFKC.
fn saslprep_password(raw: &str) -> String {
    let mut mapped = String::with_capacity(raw.len());
    for ch in raw.chars() {
        if matches!(
            ch,
            '\u{00AD}'
                | '\u{034F}'
                | '\u{1806}'
                | '\u{180B}'..='\u{180D}'
                | '\u{200B}'..='\u{200D}'
                | '\u{2060}'
                | '\u{FE00}'..='\u{FE0F}'
                | '\u{FEFF}'
        ) {
            continue;
        }
        if matches!(
            ch,
            '\u{00A0}' | '\u{1680}' | '\u{2000}'
                ..='\u{200A}' | '\u{202F}' | '\u{205F}' | '\u{3000}'
        ) {
            mapped.push(' ');
        } else {
            mapped.push(ch);
        }
    }
    icu_normalizer::ComposingNormalizer::new_nfkc()
        .normalize(&mapped)
        .into_owned()
}

struct ScramClient {
    password: String,
    client_nonce: String,
    client_first_bare: String,
    expected_server_sig: Option<[u8; 32]>,
}

impl ScramClient {
    fn start(password: &str) -> Result<(Self, String), SqlDriverError> {
        let mut nonce_bytes = [0u8; 18];
        getrandom::getrandom(&mut nonce_bytes)
            .map_err(|e| SqlDriverError::connect("auth", "auth", e.to_string()))?;
        let client_nonce = base64_encode(&nonce_bytes);
        let client_first_bare = format!("n=,r={client_nonce}");
        let initial = format!("n,,{client_first_bare}");
        Ok((
            Self {
                password: password.to_string(),
                client_nonce,
                client_first_bare,
                expected_server_sig: None,
            },
            initial,
        ))
    }

    fn handle_server_first(&mut self, server_first: &str) -> Result<String, SqlDriverError> {
        let mut server_nonce = None;
        let mut salt_b64 = None;
        let mut iterations = None;
        for part in server_first.split(',') {
            if let Some(v) = part.strip_prefix("r=") {
                server_nonce = Some(v);
            } else if let Some(v) = part.strip_prefix("s=") {
                salt_b64 = Some(v);
            } else if let Some(v) = part.strip_prefix("i=") {
                iterations = v.parse::<u32>().ok();
            }
        }
        let (Some(server_nonce), Some(salt_b64), Some(iters)) =
            (server_nonce, salt_b64, iterations)
        else {
            return Err(SqlDriverError::connect(
                "auth",
                "auth",
                "Malformed SCRAM-SHA-256 server-first message.",
            ));
        };
        if !server_nonce.starts_with(&self.client_nonce)
            || server_nonce.len() <= self.client_nonce.len()
        {
            return Err(SqlDriverError::connect(
                "auth",
                "auth",
                "Server nonce did not extend the client nonce.",
            ));
        }
        if iters == 0 || iters > MAX_SCRAM_ITERATIONS {
            return Err(SqlDriverError::connect(
                "auth",
                "auth",
                format!("Unsupported SCRAM iteration count ({iters})."),
            ));
        }
        let salt = base64_decode(salt_b64).ok_or_else(|| {
            SqlDriverError::connect("auth", "auth", "Invalid base64 salt in SCRAM message.")
        })?;
        let normalized_pw = saslprep_password(&self.password);
        let salted_pw = pbkdf2_hmac_sha256(normalized_pw.as_bytes(), &salt, iters);
        let client_key = hmac_sha256(&salted_pw, b"Client Key");
        let stored_key: [u8; 32] = Sha256::digest(client_key).into();
        let client_final_without_proof = format!("c=biws,r={server_nonce}");
        let auth_message = format!(
            "{},{},{}",
            self.client_first_bare, server_first, client_final_without_proof
        );
        let client_sig = hmac_sha256(&stored_key, auth_message.as_bytes());
        let mut proof = [0u8; 32];
        for i in 0..32 {
            proof[i] = client_key[i] ^ client_sig[i];
        }
        let server_key = hmac_sha256(&salted_pw, b"Server Key");
        self.expected_server_sig = Some(hmac_sha256(&server_key, auth_message.as_bytes()));
        Ok(format!(
            "{client_final_without_proof},p={}",
            base64_encode(&proof)
        ))
    }

    fn verify_server_final(&self, server_final: &str) -> Result<(), SqlDriverError> {
        let Some(expected) = self.expected_server_sig else {
            return Err(SqlDriverError::connect(
                "auth",
                "auth",
                "Missing expected SCRAM server signature.",
            ));
        };
        let Some(v_b64) = server_final
            .split(',')
            .find_map(|part| part.strip_prefix("v="))
        else {
            return Err(SqlDriverError::connect(
                "auth",
                "auth",
                "Missing server signature in SCRAM final message.",
            ));
        };
        let got = base64_decode(v_b64).ok_or_else(|| {
            SqlDriverError::connect("auth", "auth", "Invalid base64 SCRAM server signature.")
        })?;
        if !constant_time_eq(&got, &expected) {
            return Err(SqlDriverError::connect(
                "auth",
                "auth",
                "SCRAM-SHA-256 server signature verification failed.",
            ));
        }
        Ok(())
    }
}

fn hmac_sha256(key: &[u8], data: &[u8]) -> [u8; 32] {
    let mut k_block = [0u8; 64];
    if key.len() > 64 {
        let hashed = Sha256::digest(key);
        k_block[..32].copy_from_slice(&hashed);
    } else {
        k_block[..key.len()].copy_from_slice(key);
    }
    let mut ipad = [0x36u8; 64];
    let mut opad = [0x5cu8; 64];
    for i in 0..64 {
        ipad[i] ^= k_block[i];
        opad[i] ^= k_block[i];
    }
    let mut inner = Sha256::new();
    inner.update(ipad);
    inner.update(data);
    let inner_hash = inner.finalize();

    let mut outer = Sha256::new();
    outer.update(opad);
    outer.update(inner_hash);
    outer.finalize().into()
}

fn pbkdf2_hmac_sha256(password: &[u8], salt: &[u8], iterations: u32) -> [u8; 32] {
    let mut salt_block = Vec::with_capacity(salt.len() + 4);
    salt_block.extend_from_slice(salt);
    salt_block.extend_from_slice(&1_u32.to_be_bytes());
    let mut u = hmac_sha256(password, &salt_block);
    let mut out = u;
    for _ in 1..iterations {
        u = hmac_sha256(password, &u);
        for i in 0..32 {
            out[i] ^= u[i];
        }
    }
    out
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

fn base64_decode(input: &str) -> Option<Vec<u8>> {
    let mut out = Vec::with_capacity(input.len() * 3 / 4);
    let mut buf = 0u32;
    let mut bits = 0u8;
    for b in input.bytes() {
        if b == b'=' {
            break;
        }
        let val = match b {
            b'A'..=b'Z' => b - b'A',
            b'a'..=b'z' => b - b'a' + 26,
            b'0'..=b'9' => b - b'0' + 52,
            b'+' => 62,
            b'/' => 63,
            b' ' | b'\n' | b'\r' | b'\t' => continue,
            _ => return None,
        };
        buf = (buf << 6) | u32::from(val);
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push((buf >> bits) as u8);
            buf &= (1 << bits) - 1;
        }
    }
    Some(out)
}

pub(crate) fn hex_lower(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        use std::fmt::Write as _;
        let _ = write!(&mut out, "{b:02x}");
    }
    out
}

/// PostgreSQL legacy MD5 auth response: `"md5" + hex(md5(hex(md5(password + user)) + salt))`.
fn pg_md5_password(user: &str, password: &str, salt: &[u8]) -> String {
    let mut inner_in = Vec::with_capacity(password.len() + user.len());
    inner_in.extend_from_slice(password.as_bytes());
    inner_in.extend_from_slice(user.as_bytes());
    let inner_hex = hex_lower(&md5_digest(&inner_in));

    let mut outer_in = Vec::with_capacity(inner_hex.len() + salt.len());
    outer_in.extend_from_slice(inner_hex.as_bytes());
    outer_in.extend_from_slice(salt);
    format!("md5{}", hex_lower(&md5_digest(&outer_in)))
}

/// RFC 1321 MD5 digest solely for legacy PostgreSQL `AuthenticationMD5Password`.
fn md5_digest(input: &[u8]) -> [u8; 16] {
    const S: [u32; 64] = [
        7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 5, 9, 14, 20, 5, 9, 14, 20, 5,
        9, 14, 20, 5, 9, 14, 20, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 6, 10,
        15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
    ];
    const K: [u32; 64] = [
        0xd76aa478, 0xe8c7b756, 0x242070db, 0xc1bdceee, 0xf57c0faf, 0x4787c62a, 0xa8304613,
        0xfd469501, 0x698098d8, 0x8b44f7af, 0xffff5bb1, 0x895cd7be, 0x6b901122, 0xfd987193,
        0xa679438e, 0x49b40821, 0xf61e2562, 0xc040b340, 0x265e5a51, 0xe9b6c7aa, 0xd62f105d,
        0x02441453, 0xd8a1e681, 0xe7d3fbc8, 0x21e1cde6, 0xc33707d6, 0xf4d50d87, 0x455a14ed,
        0xa9e3e905, 0xfcefa3f8, 0x676f02d9, 0x8d2a4c8a, 0xfffa3942, 0x8771f681, 0x6d9d6122,
        0xfde5380c, 0xa4beea44, 0x4bdecfa9, 0xf6bb4b60, 0xbebfbc70, 0x289b7ec6, 0xeaa127fa,
        0xd4ef3085, 0x04881d05, 0xd9d4d039, 0xe6db99e5, 0x1fa27cf8, 0xc4ac5665, 0xf4292244,
        0x432aff97, 0xab9423a7, 0xfc93a039, 0x655b59c3, 0x8f0ccc92, 0xffeff47d, 0x85845dd1,
        0x6fa87e4f, 0xfe2ce6e0, 0xa3014314, 0x4e0811a1, 0xf7537e82, 0xbd3af235, 0x2ad7d2bb,
        0xeb86d391,
    ];

    let mut msg = input.to_vec();
    let bit_len = (input.len() as u64).wrapping_mul(8);
    msg.push(0x80);
    while (msg.len() % 64) != 56 {
        msg.push(0);
    }
    msg.extend_from_slice(&bit_len.to_le_bytes());

    let (mut a0, mut b0, mut c0, mut d0) =
        (0x67452301u32, 0xefcdab89u32, 0x98badcfeu32, 0x10325476u32);
    for chunk in msg.as_chunks::<64>().0 {
        let mut m = [0u32; 16];
        for (i, word) in chunk.as_chunks::<4>().0.iter().enumerate() {
            m[i] = u32::from_le_bytes(*word);
        }
        let (mut a, mut b, mut c, mut d) = (a0, b0, c0, d0);
        for i in 0..64 {
            let (f, g) = match i {
                0..=15 => ((b & c) | ((!b) & d), i),
                16..=31 => ((d & b) | ((!d) & c), (5 * i + 1) % 16),
                32..=47 => (b ^ c ^ d, (3 * i + 5) % 16),
                _ => (c ^ (b | (!d)), (7 * i) % 16),
            };
            let temp = d;
            d = c;
            c = b;
            let sum = a.wrapping_add(f).wrapping_add(K[i]).wrapping_add(m[g]);
            b = b.wrapping_add(sum.rotate_left(S[i]));
            a = temp;
        }
        a0 = a0.wrapping_add(a);
        b0 = b0.wrapping_add(b);
        c0 = c0.wrapping_add(c);
        d0 = d0.wrapping_add(d);
    }

    let mut out = [0u8; 16];
    out[0..4].copy_from_slice(&a0.to_le_bytes());
    out[4..8].copy_from_slice(&b0.to_le_bytes());
    out[8..12].copy_from_slice(&c0.to_le_bytes());
    out[12..16].copy_from_slice(&d0.to_le_bytes());
    out
}

#[cfg(test)]
pub(crate) mod tests {
    use std::net::TcpListener;
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    use std::sync::mpsc;
    use std::thread;

    use super::*;

    #[derive(Debug, Clone)]
    pub(crate) enum MockAuth {
        Trust,
        Cleartext(String),
        Md5(String),
        Scram(String),
    }

    fn send_backend(stream: &mut TcpStream, tag: u8, payload: &[u8]) -> io::Result<()> {
        let mut frame = Vec::with_capacity(payload.len() + 5);
        frame.push(tag);
        frame.extend_from_slice(&((payload.len() + 4) as i32).to_be_bytes());
        frame.extend_from_slice(payload);
        stream.write_all(&frame)?;
        stream.flush()
    }

    fn send_error(stream: &mut TcpStream, code: &str, msg: &str) -> io::Result<()> {
        let mut p = Vec::new();
        p.push(b'S');
        push_cstr(&mut p, "ERROR");
        p.push(b'C');
        push_cstr(&mut p, code);
        p.push(b'M');
        push_cstr(&mut p, msg);
        p.push(0);
        send_backend(stream, b'E', &p)
    }

    fn send_ready(stream: &mut TcpStream, status: u8) -> io::Result<()> {
        send_backend(stream, b'Z', &[status])
    }

    fn send_row_desc(stream: &mut TcpStream, cols: &[(&str, u32, i32)]) -> io::Result<()> {
        let mut p = Vec::new();
        p.extend_from_slice(&(cols.len() as i16).to_be_bytes());
        for &(name, oid, modifier) in cols {
            push_cstr(&mut p, name);
            p.extend_from_slice(&0_i32.to_be_bytes()); // table oid
            p.extend_from_slice(&0_i16.to_be_bytes()); // col attr
            p.extend_from_slice(&(oid as i32).to_be_bytes());
            p.extend_from_slice(&(-1_i16).to_be_bytes());
            p.extend_from_slice(&modifier.to_be_bytes());
            p.extend_from_slice(&0_i16.to_be_bytes()); // text format
        }
        send_backend(stream, b'T', &p)
    }

    fn send_data_row(stream: &mut TcpStream, values: &[Option<&str>]) -> io::Result<()> {
        let mut p = Vec::new();
        p.extend_from_slice(&(values.len() as i16).to_be_bytes());
        for v in values {
            match v {
                None => p.extend_from_slice(&(-1_i32).to_be_bytes()),
                Some(s) => {
                    p.extend_from_slice(&(s.len() as i32).to_be_bytes());
                    p.extend_from_slice(s.as_bytes());
                }
            }
        }
        send_backend(stream, b'D', &p)
    }

    fn send_command_complete(stream: &mut TcpStream, tag: &str) -> io::Result<()> {
        let mut p = Vec::new();
        push_cstr(&mut p, tag);
        send_backend(stream, b'C', &p)
    }

    fn read_frontend_msg(stream: &mut TcpStream) -> io::Result<(u8, Vec<u8>)> {
        let mut hdr = [0u8; 5];
        stream.read_exact(&mut hdr)?;
        let len = i32::from_be_bytes([hdr[1], hdr[2], hdr[3], hdr[4]]) as usize;
        let mut body = vec![0u8; len.saturating_sub(4)];
        if !body.is_empty() {
            stream.read_exact(&mut body)?;
        }
        Ok((hdr[0], body))
    }

    fn handle_mock_pg_conn(
        mut stream: TcpStream,
        auth: MockAuth,
        cancel_tx: mpsc::Sender<(i32, i32)>,
        conn_counter: Arc<AtomicUsize>,
    ) {
        let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
        let _ = stream.set_write_timeout(Some(Duration::from_secs(5)));

        // Startup / SSLRequest / CancelRequest loop.
        let user: String;
        loop {
            let mut len_buf = [0u8; 4];
            if stream.read_exact(&mut len_buf).is_err() {
                return;
            }
            let len = i32::from_be_bytes(len_buf) as usize;
            if !(8..=65536).contains(&len) {
                return;
            }
            let mut body = vec![0u8; len - 4];
            if stream.read_exact(&mut body).is_err() {
                return;
            }
            let code = read_i32(&body[..4]);
            if code == 80_877_103 {
                // SSLRequest -> decline so prefer falls back cleanly and require rejects.
                if stream.write_all(b"N").is_err() || stream.flush().is_err() {
                    return;
                }
                continue;
            }
            if code == 80_877_102 && body.len() >= 12 {
                let pid = read_i32(&body[4..8]);
                let secret = read_i32(&body[8..12]);
                let _ = cancel_tx.send((pid, secret));
                return;
            }
            let parts = parse_cstr_list(&body[4..]);
            let mut found_user = String::new();
            for pair in parts.as_chunks::<2>().0 {
                if pair[0] == "user" {
                    found_user = pair[1].clone();
                }
            }
            user = found_user;
            break;
        }

        let conn_num = conn_counter.fetch_add(1, Ordering::SeqCst) + 1;
        // Authenticate
        match auth {
            MockAuth::Trust => {
                let _ = send_backend(&mut stream, b'R', &0_i32.to_be_bytes());
            }
            MockAuth::Cleartext(expected) => {
                let _ = send_backend(&mut stream, b'R', &3_i32.to_be_bytes());
                let Ok((b'p', body)) = read_frontend_msg(&mut stream) else {
                    return;
                };
                if read_cstr(&body) != expected {
                    let _ = send_error(&mut stream, "28P01", "password authentication failed");
                    return;
                }
                let _ = send_backend(&mut stream, b'R', &0_i32.to_be_bytes());
            }
            MockAuth::Md5(expected) => {
                let salt = [0x11, 0x22, 0x33, 0x44];
                let mut payload = 5_i32.to_be_bytes().to_vec();
                payload.extend_from_slice(&salt);
                let _ = send_backend(&mut stream, b'R', &payload);
                let Ok((b'p', body)) = read_frontend_msg(&mut stream) else {
                    return;
                };
                let want = pg_md5_password(&user, &expected, &salt);
                if read_cstr(&body) != want {
                    let _ = send_error(&mut stream, "28P01", "md5 authentication failed");
                    return;
                }
                let _ = send_backend(&mut stream, b'R', &0_i32.to_be_bytes());
            }
            MockAuth::Scram(expected) => {
                let mut sasl = 10_i32.to_be_bytes().to_vec();
                push_cstr(&mut sasl, "SCRAM-SHA-256");
                sasl.push(0);
                let _ = send_backend(&mut stream, b'R', &sasl);
                let Ok((b'p', init_body)) = read_frontend_msg(&mut stream) else {
                    return;
                };
                let mech_end = init_body.iter().position(|&b| b == 0).unwrap_or(0);
                let init_len = read_i32(&init_body[mech_end + 1..mech_end + 5]) as usize;
                let client_first =
                    std::str::from_utf8(&init_body[mech_end + 5..mech_end + 5 + init_len])
                        .unwrap_or("");
                let client_first_bare = client_first.strip_prefix("n,,").unwrap_or(client_first);
                let c_nonce = client_first_bare
                    .split(',')
                    .find_map(|p| p.strip_prefix("r="))
                    .unwrap_or("");
                let full_nonce = format!("{c_nonce}srvnonce123");
                let salt = b"0123456789abcdef";
                let iters = 4u32;
                let server_first = format!("r={full_nonce},s={},i={iters}", base64_encode(salt));
                let mut cont = 11_i32.to_be_bytes().to_vec();
                cont.extend_from_slice(server_first.as_bytes());
                let _ = send_backend(&mut stream, b'R', &cont);

                let Ok((b'p', final_body)) = read_frontend_msg(&mut stream) else {
                    return;
                };
                let client_final = std::str::from_utf8(&final_body).unwrap_or("");
                let proof_b64 = client_final
                    .split(',')
                    .find_map(|p| p.strip_prefix("p="))
                    .unwrap_or("");
                let client_final_no_proof = format!("c=biws,r={full_nonce}");
                let auth_msg =
                    format!("{client_first_bare},{server_first},{client_final_no_proof}");
                let salted = pbkdf2_hmac_sha256(expected.as_bytes(), salt, iters);
                let c_key = hmac_sha256(&salted, b"Client Key");
                let stored: [u8; 32] = Sha256::digest(c_key).into();
                let c_sig = hmac_sha256(&stored, auth_msg.as_bytes());
                let mut want_proof = [0u8; 32];
                for i in 0..32 {
                    want_proof[i] = c_key[i] ^ c_sig[i];
                }
                if base64_decode(proof_b64).as_deref() != Some(want_proof.as_slice()) {
                    let _ = send_error(&mut stream, "28P01", "SCRAM password mismatch");
                    return;
                }
                let s_key = hmac_sha256(&salted, b"Server Key");
                let s_sig = hmac_sha256(&s_key, auth_msg.as_bytes());
                let server_final = format!("v={}", base64_encode(&s_sig));
                let mut fin = 12_i32.to_be_bytes().to_vec();
                fin.extend_from_slice(server_final.as_bytes());
                let _ = send_backend(&mut stream, b'R', &fin);
                let _ = send_backend(&mut stream, b'R', &0_i32.to_be_bytes());
            }
        }

        // BackendKeyData + ParameterStatus + ReadyForQuery
        let mut key_data = Vec::new();
        key_data.extend_from_slice(&(12340 + conn_num as i32).to_be_bytes());
        key_data.extend_from_slice(&0x55AA_1234_i32.to_be_bytes());
        let _ = send_backend(&mut stream, b'K', &key_data);
        let mut param = Vec::new();
        push_cstr(&mut param, "server_version");
        push_cstr(&mut param, "16.4 (Debian 16.4-1)");
        let _ = send_backend(&mut stream, b'S', &param);
        let _ = send_ready(&mut stream, b'I');

        let mut current_sql = String::new();
        let mut current_params: Vec<Option<String>> = Vec::new();
        let mut portal_remaining: usize = 0;
        let mut portal_cursor: usize = 0;
        let mut session_tag = String::from("default");

        while let Ok((tag, body)) = read_frontend_msg(&mut stream) {
            match tag {
                b'X' => return,
                b'Q' => {
                    let sql = read_cstr(&body).trim();
                    if let Some(rest) = sql.strip_prefix("SET app.tag = ") {
                        session_tag = rest.trim_matches('\'').to_string();
                    }
                    let _ = send_command_complete(&mut stream, "SET");
                    let _ = send_ready(&mut stream, b'I');
                }
                b'P' => {
                    let name_end = body.iter().position(|&b| b == 0).unwrap_or(0);
                    let sql_rest = &body[name_end + 1..];
                    current_sql = read_cstr(sql_rest).to_string();
                    let _ = send_backend(&mut stream, b'1', &[]);
                }
                b'B' => {
                    current_params.clear();
                    let mut pos = 0;
                    // portal + stmt
                    for _ in 0..2 {
                        pos += body[pos..].iter().position(|&b| b == 0).unwrap_or(0) + 1;
                    }
                    let fmt_count = read_i16(&body[pos..pos + 2]) as usize;
                    pos += 2 + fmt_count * 2;
                    let param_count = read_i16(&body[pos..pos + 2]) as usize;
                    pos += 2;
                    for _ in 0..param_count {
                        let plen = read_i32(&body[pos..pos + 4]);
                        pos += 4;
                        if plen < 0 {
                            current_params.push(None);
                        } else {
                            let n = plen as usize;
                            current_params
                                .push(Some(String::from_utf8_lossy(&body[pos..pos + n]).into()));
                            pos += n;
                        }
                    }
                    portal_remaining = if current_sql.contains("generate_series(1, 1200)") {
                        1200
                    } else {
                        0
                    };
                    portal_cursor = 0;
                    let _ = send_backend(&mut stream, b'2', &[]);
                }
                b'D' => {
                    if current_sql.eq_ignore_ascii_case("SHOW server_version") {
                        let _ = send_row_desc(&mut stream, &[("server_version", 25, -1)]);
                    } else if current_sql.starts_with("EXPLAIN (FORMAT JSON)") {
                        let _ = send_row_desc(&mut stream, &[("QUERY PLAN", 114, -1)]);
                    } else if current_sql.contains("FROM pg_namespace") {
                        let _ =
                            send_row_desc(&mut stream, &[("name", 25, -1), ("objects", 20, -1)]);
                    } else if current_sql.contains("FROM pg_attribute") {
                        let _ = send_row_desc(
                            &mut stream,
                            &[
                                ("name", 25, -1),
                                ("type", 25, -1),
                                ("nullable", 16, -1),
                                ("default", 25, -1),
                            ],
                        );
                    } else if current_sql.contains("FROM pg_constraint") {
                        let _ = send_row_desc(
                            &mut stream,
                            &[
                                ("type", 25, -1),
                                ("column", 25, -1),
                                ("ref_schema", 25, -1),
                                ("ref_table", 25, -1),
                                ("ref_column", 25, -1),
                            ],
                        );
                    } else if current_sql.contains("FROM pg_index") {
                        let _ = send_row_desc(
                            &mut stream,
                            &[
                                ("name", 25, -1),
                                ("unique", 16, -1),
                                ("primary", 16, -1),
                                ("columns", 25, -1),
                            ],
                        );
                    } else if current_sql.contains("pg_table_size") {
                        let _ = send_row_desc(
                            &mut stream,
                            &[("rows", 20, -1), ("size", 20, -1), ("definition", 25, -1)],
                        );
                    } else if current_sql.contains("current_setting('app.tag')") {
                        let _ = send_row_desc(&mut stream, &[("tag", 25, -1), ("conn", 23, -1)]);
                    } else if current_sql.contains("generate_series(1, 1200)") {
                        let _ = send_row_desc(&mut stream, &[("n", 23, -1)]);
                    } else if current_sql.starts_with("UPDATE ")
                        || current_sql.starts_with("DELETE ")
                        || current_sql.starts_with("INSERT ")
                        || current_sql.starts_with("SET ")
                    {
                        let _ = send_backend(&mut stream, b'n', &[]);
                    } else {
                        let _ = send_row_desc(
                            &mut stream,
                            &[("id", 23, -1), ("active", 16, -1), ("raw", 17, -1)],
                        );
                    }
                }
                b'E' => {
                    let portal_end = body.iter().position(|&b| b == 0).unwrap_or(0);
                    let max_rows = read_i32(&body[portal_end + 1..portal_end + 5]) as usize;
                    if current_sql.contains("pg_sleep") {
                        // Wait briefly so CancelRequest arrives, then emit 57014.
                        thread::sleep(Duration::from_millis(120));
                        let _ = send_error(
                            &mut stream,
                            "57014",
                            "canceling statement due to user request",
                        );
                    } else if current_sql.eq_ignore_ascii_case("SHOW server_version") {
                        let _ = send_data_row(&mut stream, &[Some("16.4 (Debian 16.4-1)")]);
                        let _ = send_command_complete(&mut stream, "SHOW");
                    } else if current_sql.starts_with("EXPLAIN (FORMAT JSON)") {
                        let plan = json!([{ "Plan": { "Node Type": "ModifyTable", "Plans": [{ "Plan Rows": 77 }] } }]).to_string();
                        let _ = send_data_row(&mut stream, &[Some(&plan)]);
                        let _ = send_command_complete(&mut stream, "EXPLAIN");
                    } else if current_sql.contains("FROM pg_namespace") {
                        let _ = send_data_row(&mut stream, &[Some("public"), Some("1")]);
                        let _ = send_command_complete(&mut stream, "SELECT 1");
                    } else if current_sql.contains("FROM pg_attribute") {
                        let _ = send_data_row(
                            &mut stream,
                            &[Some("id"), Some("integer"), Some("f"), None],
                        );
                        let _ = send_data_row(
                            &mut stream,
                            &[Some("title"), Some("text"), Some("t"), None],
                        );
                        let _ = send_command_complete(&mut stream, "SELECT 2");
                    } else if current_sql.contains("FROM pg_constraint") {
                        let _ =
                            send_data_row(&mut stream, &[Some("p"), Some("id"), None, None, None]);
                        let _ = send_command_complete(&mut stream, "SELECT 1");
                    } else if current_sql.contains("FROM pg_index")
                        || current_sql.contains("pg_table_size")
                    {
                        let _ = send_command_complete(&mut stream, "SELECT 0");
                    } else if let Some(rest) = current_sql.strip_prefix("SET app.tag = ") {
                        session_tag = rest
                            .trim()
                            .trim_end_matches(';')
                            .trim_matches('\'')
                            .to_string();
                        let _ = send_command_complete(&mut stream, "SET");
                    } else if current_sql.contains("current_setting('app.tag')") {
                        let cstr = conn_num.to_string();
                        let _ = send_data_row(&mut stream, &[Some(&session_tag), Some(&cstr)]);
                        let _ = send_command_complete(&mut stream, "SELECT 1");
                    } else if current_sql.contains("generate_series(1, 1200)") {
                        let take = if max_rows == 0 {
                            portal_remaining
                        } else {
                            portal_remaining.min(max_rows)
                        };
                        for _ in 0..take {
                            portal_cursor += 1;
                            let s = portal_cursor.to_string();
                            let _ = send_data_row(&mut stream, &[Some(&s)]);
                        }
                        portal_remaining -= take;
                        if portal_remaining > 0 {
                            let _ = send_backend(&mut stream, b's', &[]);
                        } else {
                            let _ = send_command_complete(&mut stream, "SELECT 1200");
                        }
                    } else if current_sql.starts_with("UPDATE ") {
                        if current_params
                            .iter()
                            .any(|p| p.as_deref() == Some("lock_timeout"))
                        {
                            let _ = send_error(
                                &mut stream,
                                "55P03",
                                "canceling statement due to lock timeout",
                            );
                        } else if current_params.iter().any(|p| p.as_deref() == Some("stale")) {
                            let _ = send_command_complete(&mut stream, "UPDATE 0");
                        } else {
                            let _ = send_command_complete(&mut stream, "UPDATE 1");
                        }
                    } else {
                        let _ =
                            send_data_row(&mut stream, &[Some("42"), Some("t"), Some("\\x8950")]);
                        let _ = send_command_complete(&mut stream, "SELECT 1");
                    }
                }
                b'C' => {
                    let _ = send_backend(&mut stream, b'3', &[]);
                }
                b'H' => {}
                b'S' => {
                    let _ = send_ready(&mut stream, b'I');
                }
                _ => {}
            }
        }
    }

    pub(crate) fn spawn_mock_pg(
        auth: MockAuth,
    ) -> (
        SocketAddr,
        mpsc::Receiver<(i32, i32)>,
        thread::JoinHandle<()>,
    ) {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind mock pg");
        let addr = listener.local_addr().unwrap();
        let (cancel_tx, cancel_rx) = mpsc::channel();
        let stop = Arc::new(AtomicBool::new(false));
        let stop_flag = Arc::clone(&stop);
        let conn_counter = Arc::new(AtomicUsize::new(0));
        let handle = thread::spawn(move || {
            let mut workers = Vec::new();
            for incoming in listener.incoming() {
                let Ok(stream) = incoming else {
                    break;
                };
                if stop_flag.load(Ordering::SeqCst) {
                    break;
                }
                let mut peek = [0u8; 4];
                if stream.peek(&mut peek).ok() == Some(4) && &peek == b"STOP" {
                    break;
                }
                let auth_clone = auth.clone();
                let tx = cancel_tx.clone();
                let counter = Arc::clone(&conn_counter);
                workers.push(thread::spawn(move || {
                    handle_mock_pg_conn(stream, auth_clone, tx, counter)
                }));
            }
            for w in workers {
                let _ = w.join();
            }
        });
        (addr, cancel_rx, handle)
    }

    pub(crate) fn shutdown_mock_pg(addr: SocketAddr) {
        if let Ok(mut s) = TcpStream::connect_timeout(&addr, Duration::from_secs(1)) {
            let _ = s.write_all(b"STOP");
            let _ = s.flush();
        }
    }

    fn base_config(addr: SocketAddr, pw: Option<&str>, ssl_mode: &str) -> PgConnectConfig {
        PgConnectConfig {
            host: "127.0.0.1".to_string(),
            port: addr.port(),
            addrs: vec![addr],
            database: Some("app".to_string()),
            user: Some("postgres".to_string()),
            password: pw.map(str::to_string),
            ssl: SslConfig {
                mode: ssl_mode.to_string(),
                ..Default::default()
            },
            read_only: false,
            connect_timeout: Duration::from_secs(5),
        }
    }

    #[test]
    fn md5_and_pg_password_match_rfc_vectors() {
        assert_eq!(
            hex_lower(&md5_digest(b"")),
            "d41d8cd98f00b204e9800998ecf8427e"
        );
        assert_eq!(
            hex_lower(&md5_digest(b"abc")),
            "900150983cd24fb0d6963f7d28e17f72"
        );
        assert_eq!(
            pg_md5_password("postgres", "secret", &[0x01, 0x02, 0x03, 0x04]),
            "md5bb41a296aab6baccb36ff243a562abff"
        );
    }

    #[test]
    fn command_tag_parses_write_counts_only() {
        assert_eq!(parse_command_tag_rows("INSERT 0 3"), Some(3));
        assert_eq!(parse_command_tag_rows("UPDATE 12"), Some(12));
        assert_eq!(parse_command_tag_rows("DELETE 0"), Some(0));
        assert_eq!(parse_command_tag_rows("SELECT 42"), None);
        assert_eq!(parse_command_tag_rows("BEGIN"), None);
    }

    #[test]
    fn authenticates_cleartext_md5_and_scram_and_enforces_ssl_modes() {
        // Cleartext + require refused when server declines SSLRequest.
        let (addr, _rx, srv) = spawn_mock_pg(MockAuth::Cleartext("pw1".into()));
        let err = PgClient::connect(&base_config(addr, Some("pw1"), "require"))
            .err()
            .unwrap();
        assert_eq!(err.step, Some("tls"));
        assert_eq!(err.fix, Some("tls-unsupported"));

        let mut c = PgClient::connect(&base_config(addr, Some("pw1"), "prefer")).unwrap();
        assert!(!c.is_encrypted());
        assert_eq!(c.version().unwrap(), "PostgreSQL 16.4");
        c.terminate();
        shutdown_mock_pg(addr);
        srv.join().unwrap();

        // MD5
        let (addr, _rx, srv) = spawn_mock_pg(MockAuth::Md5("md5pass".into()));
        let mut c = PgClient::connect(&base_config(addr, Some("md5pass"), "disable")).unwrap();
        assert_eq!(c.version().unwrap(), "PostgreSQL 16.4");
        c.terminate();
        let bad = PgClient::connect(&base_config(addr, Some("wrong"), "disable"))
            .err()
            .unwrap();
        assert_eq!(bad.fix, Some("auth"));
        shutdown_mock_pg(addr);
        srv.join().unwrap();

        // SCRAM-SHA-256
        let (addr, _rx, srv) = spawn_mock_pg(MockAuth::Scram("scram-pass".into()));
        let mut c = PgClient::connect(&base_config(addr, Some("scram-pass"), "disable")).unwrap();
        assert_eq!(c.version().unwrap(), "PostgreSQL 16.4");
        let est = c.estimate_rows("DELETE FROM items").unwrap();
        assert_eq!(est, Some(77));
        let too_slow = c
            .apply_edits(
                &[RowEditStatement {
                    sql: "UPDATE \"public\".\"items\" SET \"title\" = $1 WHERE \"id\" = $2".into(),
                    params: vec![Some("lock_timeout".into()), Some("42".into())],
                }],
                Instant::now() + Duration::from_secs(5),
            )
            .unwrap_err();
        assert!(matches!(too_slow.edit, Some(RowEditFailure::TooSlow)));
        c.terminate();
        shutdown_mock_pg(addr);
        srv.join().unwrap();
    }

    #[test]
    fn persistent_session_streams_portal_and_sends_cancel_request() {
        let (addr, cancel_rx, srv) = spawn_mock_pg(MockAuth::Trust);
        let pool = PgSessionPool::default();
        let cfg = base_config(addr, None, "disable");

        // Session state persists across separate runs on the same connection id.
        let ctl1 = RunControl::new("conn-1");
        pool.run_query("conn-1", &cfg, "SET app.tag = 'kept'", false, &ctl1)
            .unwrap();
        let ctl2 = RunControl::new("conn-1");
        let res = pool
            .run_query(
                "conn-1",
                &cfg,
                "SELECT current_setting('app.tag')",
                false,
                &ctl2,
            )
            .unwrap();
        let rows: Vec<Value> = res.rows.collect::<Result<Vec<_>, _>>().unwrap();
        assert_eq!(rows[0]["tag"], "kept");
        assert_eq!(rows[0]["conn"], 1);

        // Large result streams across multiple Execute(500) portal batches.
        let ctl3 = RunControl::new("conn-1");
        let streamed = pool
            .run_query(
                "conn-1",
                &cfg,
                "SELECT * FROM generate_series(1, 1200)",
                false,
                &ctl3,
            )
            .unwrap();
        assert!(streamed.streamed);
        let all: Vec<Value> = streamed.rows.collect::<Result<Vec<_>, _>>().unwrap();
        assert_eq!(all.len(), 1200);
        assert_eq!(all[0]["n"], 1);
        assert_eq!(all[1199]["n"], 1200);

        // Cancel fires out-of-band CancelRequest carrying backend pid + secret key.
        let ctl4 = Arc::new(RunControl::new("conn-1"));
        let ctl4_cancel = Arc::clone(&ctl4);
        let cancel_thread = thread::spawn(move || {
            thread::sleep(Duration::from_millis(40));
            ctl4_cancel.cancel();
        });
        let err = pool
            .run_query("conn-1", &cfg, "SELECT pg_sleep(10)", false, &ctl4)
            .err()
            .unwrap();
        cancel_thread.join().unwrap();
        assert!(err.cancelled);
        let (pid, secret) = cancel_rx.recv_timeout(Duration::from_secs(2)).unwrap();
        assert_eq!(pid, 12341);
        assert_eq!(secret, 0x55AA_1234);

        pool.stop_all();
        shutdown_mock_pg(addr);
        srv.join().unwrap();
    }

    #[test]
    fn parse_host_for_tls_accepts_ipv6_ipv4_and_dns() {
        assert_eq!(
            parse_host_for_tls("::1").unwrap(),
            Host::<String>::Ipv6("::1".parse().unwrap())
        );
        assert_eq!(
            parse_host_for_tls("[::1]").unwrap(),
            Host::<String>::Ipv6("::1".parse().unwrap())
        );
        assert_eq!(
            parse_host_for_tls("2001:db8::1").unwrap(),
            Host::<String>::Ipv6("2001:db8::1".parse().unwrap())
        );
        assert_eq!(
            parse_host_for_tls("127.0.0.1").unwrap(),
            Host::<String>::Ipv4("127.0.0.1".parse().unwrap())
        );
        assert_eq!(
            parse_host_for_tls("db.example.com").unwrap(),
            Host::Domain("db.example.com".to_string())
        );
    }

    #[test]
    fn connect_pinned_tcp_shares_one_deadline_across_addresses() {
        // Bind and drop to get guaranteed closed loopback ports (or unreachable TEST-NET).
        let addrs: Vec<SocketAddr> = vec![
            "192.0.2.1:5432".parse().unwrap(),
            "198.51.100.1:5432".parse().unwrap(),
            "203.0.113.1:5432".parse().unwrap(),
        ];
        let start = Instant::now();
        let err = connect_pinned_tcp(&addrs, Duration::from_millis(250))
            .err()
            .unwrap();
        let elapsed = start.elapsed();
        assert_eq!(err.step, Some("tcp"));
        assert!(
            elapsed < Duration::from_millis(700),
            "expected shared deadline across 3 addresses, took {elapsed:?}"
        );
    }

    fn write_pg_frame(stream: &mut impl Write, tag: u8, payload: &[u8]) {
        let len = (payload.len() + 4) as i32;
        stream.write_all(&[tag]).unwrap();
        stream.write_all(&len.to_be_bytes()).unwrap();
        stream.write_all(payload).unwrap();
        stream.flush().unwrap();
    }

    fn read_pg_startup(stream: &mut impl Read) {
        let mut len_buf = [0u8; 4];
        stream.read_exact(&mut len_buf).unwrap();
        let len = i32::from_be_bytes(len_buf) as usize;
        let mut body = vec![0u8; len - 4];
        stream.read_exact(&mut body).unwrap();
    }

    fn read_pg_tagged(stream: &mut impl Read) -> (u8, Vec<u8>) {
        let mut hdr = [0u8; 5];
        stream.read_exact(&mut hdr).unwrap();
        let len = i32::from_be_bytes([hdr[1], hdr[2], hdr[3], hdr[4]]) as usize;
        let mut body = vec![0u8; len - 4];
        if !body.is_empty() {
            stream.read_exact(&mut body).unwrap();
        }
        (hdr[0], body)
    }

    fn pg_err_payload(severity: &str, code: &str, message: &str) -> Vec<u8> {
        let mut p = Vec::new();
        p.push(b'S');
        push_cstr(&mut p, severity);
        p.push(b'V');
        push_cstr(&mut p, severity);
        p.push(b'C');
        push_cstr(&mut p, code);
        p.push(b'M');
        push_cstr(&mut p, message);
        p.push(0);
        p
    }

    #[test]
    fn scram_enforces_mutual_auth_rejects_bad_states_and_applies_saslprep() {
        // 1. Server skips AuthenticationSASLFinal (12) -> must reject.
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let srv = thread::spawn(move || {
            let (mut s, _) = listener.accept().unwrap();
            read_pg_startup(&mut s);
            let mut sasl = 10_i32.to_be_bytes().to_vec();
            push_cstr(&mut sasl, "SCRAM-SHA-256");
            sasl.push(0);
            write_pg_frame(&mut s, b'R', &sasl);
            let (b'p', init) = read_pg_tagged(&mut s) else {
                panic!("expected SASLInitialResponse");
            };
            let init_str = String::from_utf8_lossy(&init).into_owned();
            let r_pos = init_str.find("r=").unwrap();
            let c_nonce = &init_str[r_pos + 2..];
            let mut cont = 11_i32.to_be_bytes().to_vec();
            cont.extend_from_slice(format!("r={c_nonce}srv,s=c2FsdA==,i=4096").as_bytes());
            write_pg_frame(&mut s, b'R', &cont);
            let _ = read_pg_tagged(&mut s);
            // Skip R(12) and send AuthenticationOk + ReadyForQuery directly.
            write_pg_frame(&mut s, b'R', &0_i32.to_be_bytes());
            write_pg_frame(&mut s, b'Z', b"I");
        });
        let err = PgClient::connect(&base_config(addr, Some("pw"), "disable"))
            .err()
            .unwrap();
        assert_eq!(err.step, Some("auth"));
        assert_eq!(err.fix, Some("auth"));
        srv.join().unwrap();

        // 2. Server sends ReadyForQuery without AuthenticationOk (0) -> must reject.
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let srv = thread::spawn(move || {
            let (mut s, _) = listener.accept().unwrap();
            read_pg_startup(&mut s);
            write_pg_frame(&mut s, b'Z', b"I");
        });
        let err = PgClient::connect(&base_config(addr, Some("pw"), "disable"))
            .err()
            .unwrap();
        assert_eq!(err.fix, Some("auth"));
        srv.join().unwrap();

        // 3. Server sends duplicate AuthenticationSASLContinue (11) -> must reject.
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let srv = thread::spawn(move || {
            let (mut s, _) = listener.accept().unwrap();
            read_pg_startup(&mut s);
            let mut sasl = 10_i32.to_be_bytes().to_vec();
            push_cstr(&mut sasl, "SCRAM-SHA-256");
            sasl.push(0);
            write_pg_frame(&mut s, b'R', &sasl);
            let (_, init) = read_pg_tagged(&mut s);
            let init_str = String::from_utf8_lossy(&init).into_owned();
            let c_nonce = &init_str[init_str.find("r=").unwrap() + 2..];
            let mut cont = 11_i32.to_be_bytes().to_vec();
            cont.extend_from_slice(format!("r={c_nonce}srv,s=c2FsdA==,i=4096").as_bytes());
            write_pg_frame(&mut s, b'R', &cont);
            let _ = read_pg_tagged(&mut s);
            write_pg_frame(&mut s, b'R', &cont);
        });
        let err = PgClient::connect(&base_config(addr, Some("pw"), "disable"))
            .err()
            .unwrap();
        assert_eq!(err.fix, Some("auth"));
        srv.join().unwrap();

        // 4. SASLprep normalizes NFD + NBSP + soft hyphen + superscript 2.
        assert_eq!(
            saslprep_password("cafe\u{0301}\u{00a0}\u{00ad}\u{00b2}"),
            "caf\u{00e9} 2"
        );
        let (mut scram_raw, _) =
            ScramClient::start("cafe\u{0301}\u{00a0}\u{00ad}\u{00b2}").unwrap();
        let (mut scram_norm, _) = ScramClient::start("caf\u{00e9} 2").unwrap();
        scram_norm.client_nonce = scram_raw.client_nonce.clone();
        scram_norm.client_first_bare = scram_raw.client_first_bare.clone();
        let sf = format!("r={}srv,s=c2FsdA==,i=10", scram_raw.client_nonce);
        assert_eq!(
            scram_raw.handle_server_first(&sf).unwrap(),
            scram_norm.handle_server_first(&sf).unwrap()
        );
    }

    #[test]
    fn copy_in_fails_cleanly_fatal_error_preserved_and_startup_codes_classified() {
        // 1. CopyInResponse (b'G') triggers CopyFail (b'f') + Sync (b'S') and preserves session.
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let srv = thread::spawn(move || {
            let (mut s, _) = listener.accept().unwrap();
            read_pg_startup(&mut s);
            write_pg_frame(&mut s, b'R', &0_i32.to_be_bytes());
            write_pg_frame(&mut s, b'Z', b"I");
            // Read Parse/Bind/Describe/Execute/Flush
            for _ in 0..5 {
                let _ = read_pg_tagged(&mut s);
            }
            write_pg_frame(&mut s, b'G', &[0, 0, 0]);
            let (tag1, _) = read_pg_tagged(&mut s);
            let (tag2, _) = read_pg_tagged(&mut s);
            assert_eq!(tag1, b'f');
            assert_eq!(tag2, b'S');
            write_pg_frame(
                &mut s,
                b'E',
                &pg_err_payload("ERROR", "0A000", "COPY aborted"),
            );
            write_pg_frame(&mut s, b'Z', b"I");
            // Handle the follow-up Sync from sync_and_drain so Windows does not RST before the read.
            let (tag3, _) = read_pg_tagged(&mut s);
            if tag3 == b'S' {
                write_pg_frame(&mut s, b'Z', b"I");
                let _ = read_pg_tagged(&mut s); // Terminate (b'X')
            }
        });
        let mut c = PgClient::connect(&base_config(addr, None, "disable")).unwrap();
        let err = c.start_portal("COPY t FROM STDIN", false).err().unwrap();
        assert!(err.message.contains("COPY aborted"), "{}", err.message);
        assert!(c.is_healthy());
        c.terminate();
        srv.join().unwrap();

        // 2. FATAL ErrorResponse followed by immediate EOF preserves message and marks unhealthy.
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let srv = thread::spawn(move || {
            let (mut s, _) = listener.accept().unwrap();
            read_pg_startup(&mut s);
            write_pg_frame(&mut s, b'R', &0_i32.to_be_bytes());
            write_pg_frame(&mut s, b'Z', b"I");
            let _ = read_pg_tagged(&mut s);
            write_pg_frame(
                &mut s,
                b'E',
                &pg_err_payload("FATAL", "57P01", "admin terminated connection"),
            );
            drop(s);
        });
        let mut c = PgClient::connect(&base_config(addr, None, "disable")).unwrap();
        let err = c.exec_simple("SELECT 1").err().unwrap();
        assert!(
            err.message.contains("admin terminated connection"),
            "{}",
            err.message
        );
        assert!(!c.is_healthy());
        srv.join().unwrap();

        // 3. Startup 53300 -> step: "server", 3D000 -> step: "auth", fix: "database".
        for (code, exp_step, exp_fix) in [
            ("53300", Some("server"), Some("unknown")),
            ("3D000", Some("auth"), Some("database")),
        ] {
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            let addr = listener.local_addr().unwrap();
            let srv = thread::spawn(move || {
                let (mut s, _) = listener.accept().unwrap();
                read_pg_startup(&mut s);
                write_pg_frame(&mut s, b'E', &pg_err_payload("FATAL", code, "connect err"));
            });
            let err = PgClient::connect(&base_config(addr, None, "disable"))
                .err()
                .unwrap();
            assert_eq!(err.step, exp_step, "{code}");
            assert_eq!(err.fix, exp_fix, "{code}");
            srv.join().unwrap();
        }
    }

    #[test]
    fn truncated_data_row_marks_unhealthy_and_stale_cancel_hook_is_disarmed() {
        // 1. Truncated DataRow sets healthy = false.
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let srv = thread::spawn(move || {
            let (mut s, _) = listener.accept().unwrap();
            read_pg_startup(&mut s);
            write_pg_frame(&mut s, b'R', &0_i32.to_be_bytes());
            write_pg_frame(&mut s, b'Z', b"I");
            for _ in 0..6 {
                let _ = read_pg_tagged(&mut s);
            }
            // RowDescription with 1 column
            let mut desc = Vec::new();
            desc.extend_from_slice(&1_i16.to_be_bytes());
            push_cstr(&mut desc, "x");
            desc.extend_from_slice(&[0; 18]);
            write_pg_frame(&mut s, b'T', &desc);
            // Truncated DataRow claiming 1 column of length 100
            let mut row = Vec::new();
            row.extend_from_slice(&1_i16.to_be_bytes());
            row.extend_from_slice(&100_i32.to_be_bytes());
            write_pg_frame(&mut s, b'D', &row);
        });
        let mut c = PgClient::connect(&base_config(addr, None, "disable")).unwrap();
        assert!(c.query_params("SELECT 1", &[]).is_err());
        assert!(!c.is_healthy());
        srv.join().unwrap();

        // 2. Stale cancel hook on a finished run does not send CancelRequest;
        //    blackholed query timeout shuts down the socket and unblocks the slot.
        let (addr, cancel_rx, srv) = spawn_mock_pg(MockAuth::Cleartext("pw".into()));
        let pool = PgSessionPool::default();
        let cfg = base_config(addr, Some("pw"), "disable");
        let ctl1 = RunControl::new("pg-disarm");
        pool.run_query("pg-disarm", &cfg, "SET app.tag = 'ok'", false, &ctl1)
            .unwrap();
        ctl1.cancel();
        assert!(cancel_rx.recv_timeout(Duration::from_millis(120)).is_err());
        pool.stop_all();
        shutdown_mock_pg(addr);
        srv.join().unwrap();

        // Blackhole server: accepts query and never replies.
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let bh_addr = listener.local_addr().unwrap();
        let stop = Arc::new(AtomicBool::new(false));
        let stop_srv = Arc::clone(&stop);
        let bh_srv = thread::spawn(move || {
            let hung_once = Arc::new(AtomicBool::new(false));
            while let Ok((mut s, _)) = listener.accept() {
                if stop_srv.load(Ordering::SeqCst) {
                    break;
                }
                let hung_flag = Arc::clone(&hung_once);
                thread::spawn(move || {
                    let mut len_buf = [0u8; 4];
                    if s.read_exact(&mut len_buf).is_err() {
                        return;
                    }
                    let len = i32::from_be_bytes(len_buf) as usize;
                    let mut body = vec![0u8; len.saturating_sub(4)];
                    let _ = s.read_exact(&mut body);
                    // Ignore CancelRequest (magic 80877102).
                    if body.len() >= 4 && read_i32(&body[..4]) == 80_877_102 {
                        return;
                    }
                    write_pg_frame(&mut s, b'R', &0_i32.to_be_bytes());
                    write_pg_frame(&mut s, b'K', &[0, 0, 0, 7, 0, 0, 0, 9]);
                    write_pg_frame(&mut s, b'Z', b"I");
                    if !hung_flag.swap(true, Ordering::SeqCst) {
                        // First query connection hangs until fallback socket shutdown.
                        thread::park_timeout(Duration::from_secs(5));
                        return;
                    }
                    // Subsequent connection completes extended protocol cleanly (avoiding Winsock RST).
                    for _ in 0..5 {
                        let _ = read_pg_tagged(&mut s);
                    }
                    write_pg_frame(&mut s, b'C', b"SELECT 0\0");
                    let _ = read_pg_tagged(&mut s); // Close
                    let _ = read_pg_tagged(&mut s); // Sync
                    write_pg_frame(&mut s, b'3', &[]);
                    write_pg_frame(&mut s, b'Z', b"I");
                    let _ = read_pg_tagged(&mut s); // Terminate
                });
            }
        });
        let bh_pool = PgSessionPool::default();
        let bh_cfg = base_config(bh_addr, None, "disable");
        let ctl_hang = Arc::new(RunControl::new("pg-bh"));
        let ctl_hang_c = Arc::clone(&ctl_hang);
        thread::spawn(move || {
            thread::sleep(Duration::from_millis(30));
            ctl_hang_c.cancel();
        });
        let err = bh_pool
            .run_query("pg-bh", &bh_cfg, "SELECT 1", false, &ctl_hang)
            .err()
            .unwrap();
        assert!(err.cancelled);
        // Next query succeeds because fallback shutdown released the busy slot.
        let ctl_ok = RunControl::new("pg-bh");
        assert!(
            bh_pool
                .run_query("pg-bh", &bh_cfg, "SELECT 2", false, &ctl_ok)
                .is_ok()
        );
        bh_pool.stop_all();
        stop.store(true, Ordering::SeqCst);
        let _ = TcpStream::connect(bh_addr);
        bh_srv.join().unwrap();
    }

    #[test]
    fn pool_reconnects_after_idle_server_close_and_reports_editor_name_context() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let srv = thread::spawn(move || {
            // Connection 1: serves one query, then closes idle socket.
            let (mut s1, _) = listener.accept().unwrap();
            read_pg_startup(&mut s1);
            write_pg_frame(&mut s1, b'R', &0_i32.to_be_bytes());
            write_pg_frame(&mut s1, b'K', &[0, 0, 0, 1, 0, 0, 0, 1]);
            write_pg_frame(&mut s1, b'Z', b"I");
            for _ in 0..5 {
                let _ = read_pg_tagged(&mut s1);
            }
            write_pg_frame(&mut s1, b'C', b"SELECT 0\0");
            let _ = read_pg_tagged(&mut s1); // Close
            let _ = read_pg_tagged(&mut s1); // Sync
            write_pg_frame(&mut s1, b'3', &[]);
            write_pg_frame(&mut s1, b'Z', b"I");
            let _ = s1.shutdown(Shutdown::Both);
            drop(s1);

            // Connection 2: transparent reconnect succeeds, then serves name_context.
            let (mut s2, _) = listener.accept().unwrap();
            read_pg_startup(&mut s2);
            write_pg_frame(&mut s2, b'R', &0_i32.to_be_bytes());
            write_pg_frame(&mut s2, b'K', &[0, 0, 0, 2, 0, 0, 0, 2]);
            write_pg_frame(&mut s2, b'Z', b"I");
            for _ in 0..5 {
                let _ = read_pg_tagged(&mut s2);
            }
            write_pg_frame(&mut s2, b'C', b"SELECT 0\0");
            let _ = read_pg_tagged(&mut s2);
            let _ = read_pg_tagged(&mut s2);
            write_pg_frame(&mut s2, b'3', &[]);
            write_pg_frame(&mut s2, b'Z', b"I");

            // name_context query_params (6 msgs)
            for _ in 0..6 {
                let _ = read_pg_tagged(&mut s2);
            }
            let mut desc = Vec::new();
            desc.extend_from_slice(&1_i16.to_be_bytes());
            push_cstr(&mut desc, "path");
            desc.extend_from_slice(&[0; 18]);
            write_pg_frame(&mut s2, b'T', &desc);
            let mut row = Vec::new();
            row.extend_from_slice(&1_i16.to_be_bytes());
            row.extend_from_slice(&7_i32.to_be_bytes());
            row.extend_from_slice(b"staging");
            write_pg_frame(&mut s2, b'D', &row);
            write_pg_frame(&mut s2, b'C', b"SELECT 1\0");
            write_pg_frame(&mut s2, b'Z', b"I");
            let _ = read_pg_tagged(&mut s2); // Terminate
        });

        let pool = PgSessionPool::default();
        assert!(pool.editor_name_context("pg-idle").is_none());
        let cfg = base_config(addr, None, "disable");
        let ctl = RunControl::new("pg-idle");
        let _ = pool
            .run_query("pg-idle", &cfg, "SELECT 1", false, &ctl)
            .unwrap();
        // Give the server a moment to FIN the idle socket.
        thread::sleep(Duration::from_millis(40));
        let ctl2 = RunControl::new("pg-idle");
        let res2 = pool
            .run_query("pg-idle", &cfg, "SELECT 2", false, &ctl2)
            .unwrap();
        let _ = res2.rows.collect::<Result<Vec<_>, _>>().unwrap();

        let ctx = pool.editor_name_context("pg-idle").unwrap().unwrap();
        assert!(ctx.contains("staging"), "{ctx}");
        pool.stop_all();
        srv.join().unwrap();
    }
}
