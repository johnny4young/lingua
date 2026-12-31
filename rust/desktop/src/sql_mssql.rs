//! Native SQL Server TDS 7.4 wire-protocol client and persistent session pool for `rust/desktop`.
//!
//! Uses DNS-pinned TCP sockets upgraded via `sql_http_tls::PinnedTls` (`rustls`) through
//! TDS `PRELOGIN` TLS framing, supports `LOGIN7` SQL authentication, transaction descriptor
//! tracking, `SQL_BATCH` and parameterized `sp_executesql` RPCs, `ATTENTION` cancellation,
//! `SET SHOWPLAN_ALL` (`EXPLAIN` / `estimate_rows`), full `sys`/`INFORMATION_SCHEMA`
//! introspection, and transactional row edits with `LOCK_TIMEOUT` and conflict detection.

use std::collections::{BTreeMap, HashMap};
use std::io::{self, Read, Write};
use std::net::{Shutdown, SocketAddr, TcpStream};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

use rustls::{ClientConnection, StreamOwned};
use serde_json::{Map, Number, Value, json};
use sha2::{Digest, Sha256};

use crate::fs_ops::base64_encode;
use crate::sql_engine::{
    MAX_INTROSPECT_COLUMNS, MAX_INTROSPECT_OBJECTS, RowEditFailure, RowEditStatement, RunControl,
    SqlDriverError, SqlEditError, SqlIntrospectRequest,
};
use crate::sql_http::{HttpQueryResult, HttpRows, SslConfig, row_object};
use crate::sql_http_tls::{self, PinnedTls};
use crate::sql_postgres::{connect_pinned_tcp, hex_lower, parse_host_for_tls, tcp_is_alive};

const TDS_PACKET_SIZE: usize = 4096;
const MAX_TDS_MESSAGE_BYTES: usize = 64 * 1024 * 1024;
const SESSION_WAIT_POLL: Duration = Duration::from_millis(20);
const EDIT_LOCK_WAIT_S: u64 = 10;

const PKT_SQL_BATCH: u8 = 0x01;
const PKT_RPC_REQUEST: u8 = 0x03;
#[cfg(test)]
const PKT_TABULAR_RESULT: u8 = 0x04;
const PKT_ATTENTION: u8 = 0x06;
const PKT_TDS7_LOGIN: u8 = 0x10;
const PKT_PRELOGIN: u8 = 0x12;

const ENCRYPT_OFF: u8 = 0x00;
const ENCRYPT_ON: u8 = 0x01;
const ENCRYPT_NOT_SUP: u8 = 0x02;
const ENCRYPT_REQ: u8 = 0x03;

const TOK_RETURNSTATUS: u8 = 0x79;
const TOK_COLMETADATA: u8 = 0x81;
const TOK_TABNAME: u8 = 0xA4;
const TOK_COLINFO: u8 = 0xA5;
const TOK_ORDER: u8 = 0xA9;
const TOK_ERROR: u8 = 0xAA;
const TOK_INFO: u8 = 0xAB;
const TOK_RETURNVALUE: u8 = 0xAC;
const TOK_LOGINACK: u8 = 0xAD;
const TOK_ROW: u8 = 0xD1;
const TOK_NBCROW: u8 = 0xD2;
const TOK_ENVCHANGE: u8 = 0xE3;
const TOK_DONE: u8 = 0xFD;
const TOK_DONEPROC: u8 = 0xFE;
const TOK_DONEINPROC: u8 = 0xFF;

const NO_DATABASE_ERROR: i32 = 4060;
const DEFAULT_COLLATION: [u8; 5] = [0x09, 0x04, 0xD0, 0x00, 0x34];

// ------------------------------------------------------------ Config & Stream

#[derive(Debug, Clone)]
pub struct MssqlConnectConfig {
    pub host: String,
    pub port: u16,
    pub addrs: Vec<SocketAddr>,
    pub database: Option<String>,
    pub user: Option<String>,
    pub password: Option<String>,
    pub ssl: SslConfig,
    pub read_only: bool,
    pub connect_timeout: Duration,
    pub allow_private_host: bool,
}

impl MssqlConnectConfig {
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

enum MssqlStream {
    Plain(TcpStream),
    Tls(Box<StreamOwned<ClientConnection, TcpStream>>),
}

impl MssqlStream {
    fn set_timeouts(&self, timeout: Option<Duration>) {
        let sock = match self {
            Self::Plain(s) => s,
            Self::Tls(s) => s.get_ref(),
        };
        let _ = sock.set_read_timeout(timeout);
        let _ = sock.set_write_timeout(timeout);
    }
}

impl Read for MssqlStream {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        match self {
            Self::Plain(s) => s.read(buf),
            Self::Tls(s) => s.read(buf),
        }
    }
}

impl Write for MssqlStream {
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

/// Wraps TLS handshake records inside TDS `PRELOGIN (0x12)` packets per MS-TDS §2.2.6.5.
/// Writes are buffered until `flush()` so each multi-record TLS flight ships as a single
/// TDS message with `EOM=0x01` only on its final packet.
struct TdsPreloginTlsAdapter<'a> {
    sock: &'a mut TcpStream,
    read_buf: Vec<u8>,
    read_pos: usize,
    write_buf: Vec<u8>,
    packet_id: u8,
    max_packet_size: usize,
}

impl<'a> TdsPreloginTlsAdapter<'a> {
    fn new(sock: &'a mut TcpStream, max_packet_size: usize) -> Self {
        Self {
            sock,
            read_buf: Vec::new(),
            read_pos: 0,
            write_buf: Vec::new(),
            packet_id: 1,
            max_packet_size,
        }
    }

    fn remaining(&self) -> &[u8] {
        &self.read_buf[self.read_pos..]
    }
}

impl Read for TdsPreloginTlsAdapter<'_> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        if self.read_pos >= self.read_buf.len() {
            let msg = read_tds_message_io(self.sock)?;
            self.read_buf = msg.1;
            self.read_pos = 0;
            if self.read_buf.is_empty() {
                return Ok(0);
            }
        }
        let avail = &self.read_buf[self.read_pos..];
        let n = avail.len().min(buf.len());
        buf[..n].copy_from_slice(&avail[..n]);
        self.read_pos += n;
        Ok(n)
    }
}

impl Write for TdsPreloginTlsAdapter<'_> {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        self.write_buf.extend_from_slice(buf);
        Ok(buf.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        if !self.write_buf.is_empty() {
            write_tds_message_io(
                self.sock,
                PKT_PRELOGIN,
                &self.write_buf,
                &mut self.packet_id,
                self.max_packet_size,
            )?;
            self.write_buf.clear();
        }
        self.sock.flush()
    }
}

// ------------------------------------------------------------------ Client

#[derive(Debug, Clone)]
struct MssqlColMeta {
    name: String,
    type_id: u8,
    max_len: u32,
    scale: u8,
    collation: [u8; 5],
    grid_type: String,
}

#[derive(Debug, Clone)]
struct MssqlServerError {
    number: i32,
    message: String,
}

impl MssqlServerError {
    fn into_connect_error(self) -> SqlDriverError {
        match self.number {
            NO_DATABASE_ERROR => SqlDriverError::connect("auth", "database", self.message),
            18456 | 18452 | 18486 | 18487 | 18488 => {
                SqlDriverError::connect("auth", "auth", self.message)
            }
            _ => SqlDriverError::connect("server", "unknown", self.message),
        }
    }

    fn into_query_error(self) -> SqlDriverError {
        SqlDriverError::sql(self.message)
    }
}

enum EnvChange {
    TxDescriptor(u64),
    PacketSize(usize),
    Routing { host: String, port: u16 },
}

pub struct MssqlClient {
    stream: MssqlStream,
    raw_sock: Option<TcpStream>,
    encrypted: bool,
    healthy: bool,
    tx_descriptor: u64,
    packet_id: u8,
    max_packet_size: usize,
}

impl MssqlClient {
    pub fn connect(config: &MssqlConnectConfig) -> Result<Self, SqlDriverError> {
        Self::connect_with_redirects(config, 0)
    }

    fn connect_with_redirects(
        config: &MssqlConnectConfig,
        redirects: u8,
    ) -> Result<Self, SqlDriverError> {
        sql_http_tls::check_settings(&config.ssl)?;
        let pinned_tls = if config.ssl.mode != "disable" {
            let parsed_host = parse_host_for_tls(&config.host)?;
            Some(PinnedTls::new(&parsed_host, &config.ssl)?)
        } else {
            None
        };

        let (mut tcp, _peer_addr) = connect_pinned_tcp(&config.addrs, config.connect_timeout)?;
        let raw_sock = tcp.try_clone().ok();
        let mut packet_id = 1u8;

        // 1. PRELOGIN negotiation (MS-TDS §2.2.6.5).
        let req_encrypt = if config.ssl.mode == "disable" {
            ENCRYPT_NOT_SUP
        } else {
            ENCRYPT_ON
        };
        let prelogin_payload = build_prelogin_packet(req_encrypt);
        write_tds_message(
            &mut tcp,
            PKT_PRELOGIN,
            &prelogin_payload,
            &mut packet_id,
            TDS_PACKET_SIZE,
        )?;
        let (_, resp_body) = read_tds_message_raw(&mut tcp)?;
        let server_encrypt = parse_prelogin_encryption(&resp_body).unwrap_or(ENCRYPT_NOT_SUP);

        let (stream, encrypted, login_only_tls) = match (pinned_tls, server_encrypt) {
            (None, ENCRYPT_NOT_SUP) => (MssqlStream::Plain(tcp), false, false),
            (None, ENCRYPT_OFF) => {
                // Server has a certificate and expects TLS only for LOGIN7, then plaintext.
                let parsed_host = parse_host_for_tls(&config.host)?;
                let login_tls = PinnedTls::new(
                    &parsed_host,
                    &SslConfig {
                        mode: "require".to_string(),
                        ..Default::default()
                    },
                )?;
                let mut adapter = TdsPreloginTlsAdapter::new(&mut tcp, TDS_PACKET_SIZE);
                let sock_for_tls = adapter
                    .sock
                    .try_clone()
                    .map_err(|e| classify_io_error(&e))?;
                let wrapped =
                    login_tls.wrap_after_handshake_buffered(&mut adapter, sock_for_tls, |a| {
                        a.remaining()
                    })?;
                (MssqlStream::Tls(Box::new(wrapped)), false, true)
            }
            (None, ENCRYPT_ON | ENCRYPT_REQ) | (None, _) => {
                return Err(SqlDriverError::connect(
                    "tls",
                    "tls-unsupported",
                    "The server requires an encrypted connection.",
                ));
            }
            (Some(_), ENCRYPT_NOT_SUP) if config.ssl.mode == "prefer" => {
                (MssqlStream::Plain(tcp), false, false)
            }
            (Some(_), ENCRYPT_NOT_SUP) => {
                return Err(SqlDriverError::connect(
                    "tls",
                    "tls-unsupported",
                    "The server does not support encrypted connections.",
                ));
            }
            (Some(tls), ENCRYPT_OFF) if config.ssl.mode == "prefer" => {
                let mut adapter = TdsPreloginTlsAdapter::new(&mut tcp, TDS_PACKET_SIZE);
                let sock_for_tls = adapter
                    .sock
                    .try_clone()
                    .map_err(|e| classify_io_error(&e))?;
                let wrapped =
                    tls.wrap_after_handshake_buffered(&mut adapter, sock_for_tls, |a| {
                        a.remaining()
                    })?;
                (MssqlStream::Tls(Box::new(wrapped)), false, true)
            }
            (Some(_), ENCRYPT_OFF) => {
                return Err(SqlDriverError::connect(
                    "tls",
                    "tls-unsupported",
                    "The server only offered login encryption, not full connection encryption.",
                ));
            }
            (Some(tls), _) => {
                let mut adapter = TdsPreloginTlsAdapter::new(&mut tcp, TDS_PACKET_SIZE);
                let sock_for_tls = adapter
                    .sock
                    .try_clone()
                    .map_err(|e| classify_io_error(&e))?;
                let wrapped =
                    tls.wrap_after_handshake_buffered(&mut adapter, sock_for_tls, |a| {
                        a.remaining()
                    })?;
                (MssqlStream::Tls(Box::new(wrapped)), true, false)
            }
        };

        let mut client = Self {
            stream,
            raw_sock,
            encrypted,
            healthy: true,
            tx_descriptor: 0,
            packet_id: 1,
            max_packet_size: TDS_PACKET_SIZE,
        };

        // 2. LOGIN7.
        let login_payload = build_login7_packet(config);
        client.write_msg(PKT_TDS7_LOGIN, &login_payload)?;
        if login_only_tls {
            let prev = std::mem::replace(
                &mut client.stream,
                MssqlStream::Plain(
                    client
                        .raw_sock
                        .as_ref()
                        .and_then(|s| s.try_clone().ok())
                        .ok_or_else(|| {
                            SqlDriverError::connect("tcp", "unreachable", "Socket clone failed.")
                        })?,
                ),
            );
            if let MssqlStream::Tls(boxed) = prev {
                let (_conn, plain_tcp) = boxed.into_parts();
                client.stream = MssqlStream::Plain(plain_tcp);
            }
        }
        let (_, body) = client.read_msg()?;
        if let Some((alt_host, alt_port)) = client.parse_login_response(&body)? {
            client.close();
            if redirects >= 2 || alt_host.trim().is_empty() || alt_port == 0 {
                return Err(SqlDriverError::connect(
                    "server",
                    "unknown",
                    "Invalid SQL Server routing redirect.",
                ));
            }
            if !config.allow_private_host && crate::http_ops::is_blocked_hostname(&alt_host) {
                return Err(SqlDriverError::connect(
                    "policy",
                    "blocked-host",
                    "Redirected host blocked by policy.",
                ));
            }
            let addrs = crate::sql_ops::resolve_host_with_timeout(
                &alt_host,
                alt_port,
                config.connect_timeout,
            )
            .map_err(|msg| SqlDriverError::connect("resolve", "dns", msg))?;
            if addrs.is_empty() {
                return Err(SqlDriverError::connect(
                    "resolve",
                    "dns",
                    "No addresses returned for redirected host.",
                ));
            }
            if !config.allow_private_host
                && addrs.iter().any(|a| crate::http_ops::is_private_ip(a.ip()))
            {
                return Err(SqlDriverError::connect(
                    "policy",
                    "blocked-host",
                    "Redirected host resolves to a private or loopback IP blocked by policy.",
                ));
            }
            let mut next = config.clone();
            next.host = alt_host;
            next.port = alt_port;
            next.addrs = addrs;
            return Self::connect_with_redirects(&next, redirects + 1);
        }
        client.set_io_timeout(None);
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
                .is_none_or(|s| tcp_is_alive(s, self.encrypted, false))
    }

    pub fn name_context(&mut self) -> Result<String, SqlDriverError> {
        let (_, rows, _) = self.exec_batch("SELECT DB_NAME() AS db, USER_NAME() AS usr")?;
        Ok(rows.first().cloned().unwrap_or(Value::Null).to_string())
    }

    pub fn raw_socket_clone(&self) -> Option<TcpStream> {
        self.raw_sock.as_ref().and_then(|s| s.try_clone().ok())
    }

    pub fn set_io_timeout(&self, timeout: Option<Duration>) {
        self.stream.set_timeouts(timeout);
    }

    pub fn version(&mut self) -> Result<String, SqlDriverError> {
        let (_, rows, _) = self.exec_batch(
            "SELECT CAST(SERVERPROPERTY('ProductVersion') AS nvarchar(128)) AS v, \
             CAST(SERVERPROPERTY('EngineEdition') AS int) AS e",
        )?;
        let row = rows.first();
        let ver = row
            .and_then(|r| r.get("v"))
            .and_then(Value::as_str)
            .unwrap_or("");
        let edition = row
            .and_then(|r| r.get("e"))
            .and_then(|v| {
                v.as_i64()
                    .or_else(|| v.as_str().and_then(|s| s.parse().ok()))
            })
            .unwrap_or(0);
        let prefix = if edition == 5 {
            "Azure SQL Database"
        } else {
            "SQL Server"
        };
        Ok(format!("{prefix} {ver}").trim().to_string())
    }

    pub fn estimate_rows(&mut self, sql: &str) -> Result<Option<u64>, SqlDriverError> {
        let _ = self.exec_batch("SET LOCK_TIMEOUT 2000");
        let outcome = self.showplan(sql).map(|rows| {
            rows.first().and_then(|r| {
                r.get("EstimateRows").and_then(|v| {
                    v.as_f64()
                        .filter(|f| f.is_finite())
                        .map(|f| f.max(0.0).round() as u64)
                        .or_else(|| {
                            v.as_str()
                                .and_then(|s| s.trim().parse::<f64>().ok())
                                .filter(|f| f.is_finite())
                                .map(|f| f.max(0.0).round() as u64)
                        })
                })
            })
        });
        let _ = self.exec_batch("SET LOCK_TIMEOUT -1");
        outcome
    }

    fn showplan(&mut self, sql: &str) -> Result<Vec<Value>, SqlDriverError> {
        self.exec_batch("SET SHOWPLAN_ALL ON")?;
        let res = self.exec_batch(sql);
        if self.healthy && self.exec_batch("SET SHOWPLAN_ALL OFF").is_err() {
            self.healthy = false;
        }
        res.map(|(_, rows, _)| rows)
    }

    pub fn introspect(&mut self, request: &SqlIntrospectRequest) -> Result<Value, SqlDriverError> {
        let _ = self.exec_batch("SET LOCK_TIMEOUT 10000");
        introspect_sqlserver(
            |sql, params| {
                let (_, rows, _) = if params.is_empty() {
                    self.exec_batch(sql)?
                } else {
                    self.exec_rpc_params(sql, params)?
                };
                Ok(rows)
            },
            request,
        )
    }

    pub fn apply_edits(
        &mut self,
        statements: &[RowEditStatement],
        deadline: Instant,
    ) -> Result<usize, SqlEditError> {
        let initial_rem = deadline.saturating_duration_since(Instant::now());
        if initial_rem.is_zero() {
            return Err(RowEditFailure::TooSlow.into());
        }
        self.set_io_timeout(Some(initial_rem.min(Duration::from_millis(
            crate::sql_engine::ROW_EDIT_BUDGET_MS / 2,
        ))));
        let map_edit_driver_err = |this: &mut Self, err: SqlDriverError| -> SqlEditError {
            if err.timed_out {
                this.healthy = false;
                RowEditFailure::TooSlow.into()
            } else {
                driver_to_edit_err(err)
            }
        };
        if let Err(err) = self.exec_batch(&format!("SET LOCK_TIMEOUT {}", EDIT_LOCK_WAIT_S * 1000))
        {
            return Err(map_edit_driver_err(self, err));
        }
        if let Err(err) = self.exec_batch("BEGIN TRANSACTION") {
            return Err(map_edit_driver_err(self, err));
        }
        let res = (|| -> Result<usize, SqlEditError> {
            for (idx, stmt) in statements.iter().enumerate() {
                let remaining = deadline.saturating_duration_since(Instant::now());
                if remaining.is_zero() {
                    self.healthy = false;
                    return Err(RowEditFailure::TooSlow.into());
                }
                self.set_io_timeout(Some(remaining.min(Duration::from_millis(
                    crate::sql_engine::ROW_EDIT_BUDGET_MS / 2,
                ))));
                let batch_sql = format!("{}; SELECT @@ROWCOUNT AS touched", stmt.sql);
                let (_, rows, _) = self
                    .exec_rpc_params_raw_err(&batch_sql, &stmt.params)
                    .map_err(|err| match err {
                        MssqlExecError::Server(se) if se.number == 1222 => {
                            RowEditFailure::TooSlow.into()
                        }
                        MssqlExecError::Server(se) => driver_to_edit_err(se.into_query_error()),
                        MssqlExecError::Driver(de) if de.timed_out => {
                            self.healthy = false;
                            RowEditFailure::TooSlow.into()
                        }
                        MssqlExecError::Driver(de) => driver_to_edit_err(de),
                    })?;
                let touched = rows
                    .first()
                    .and_then(|r| r.get("touched"))
                    .and_then(|v| {
                        v.as_u64()
                            .or_else(|| v.as_str().and_then(|s| s.parse().ok()))
                    })
                    .unwrap_or(0);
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
            if let Err(err) = self.exec_batch("COMMIT") {
                return Err(map_edit_driver_err(self, err));
            }
            Ok(statements.len())
        })();
        if res.is_err() && self.healthy && self.exec_batch("IF @@TRANCOUNT > 0 ROLLBACK").is_err() {
            self.healthy = false;
        }
        res
    }

    pub fn close(self) {
        if let Some(sock) = self.raw_sock {
            let _ = sock.shutdown(Shutdown::Both);
        }
    }

    // --------------------------------------------------- Protocol internals

    fn parse_login_response(
        &mut self,
        body: &[u8],
    ) -> Result<Option<(String, u16)>, SqlDriverError> {
        let mut cur = TokenCursor::new(body);
        let mut login_ack = false;
        let mut missing_db: Option<MssqlServerError> = None;
        let mut first_err: Option<MssqlServerError> = None;
        let mut routing: Option<(String, u16)> = None;
        while let Some(tok) = cur.next_u8() {
            match tok {
                TOK_ENVCHANGE => match cur.parse_envchange()? {
                    Some(EnvChange::TxDescriptor(tx)) => self.tx_descriptor = tx,
                    Some(EnvChange::PacketSize(sz)) => self.max_packet_size = sz,
                    Some(EnvChange::Routing { host, port }) => routing = Some((host, port)),
                    None => {}
                },
                TOK_INFO => {
                    let _ = cur.parse_error_or_info()?;
                }
                TOK_ERROR => {
                    let err = cur.parse_error_or_info()?;
                    if err.number == NO_DATABASE_ERROR {
                        missing_db = Some(err);
                    } else if first_err.is_none() {
                        first_err = Some(err);
                    }
                }
                TOK_LOGINACK => {
                    let len = cur.read_u16_le()? as usize;
                    cur.skip(len)?;
                    login_ack = true;
                }
                TOK_DONE | TOK_DONEPROC | TOK_DONEINPROC => {
                    cur.skip(12)?;
                }
                other => {
                    return Err(SqlDriverError::connect(
                        "server",
                        "unknown",
                        format!("Unexpected TDS login token 0x{other:02x}."),
                    ));
                }
            }
        }
        if let Some(err) = missing_db {
            self.healthy = false;
            return Err(err.into_connect_error());
        }
        if let Some(err) = first_err {
            self.healthy = false;
            return Err(err.into_connect_error());
        }
        if !login_ack {
            self.healthy = false;
            return Err(SqlDriverError::connect(
                "auth",
                "auth",
                "SQL Server did not acknowledge login.",
            ));
        }
        Ok(routing)
    }

    fn exec_batch(&mut self, sql: &str) -> Result<MssqlQueryOutput, SqlDriverError> {
        self.exec_batch_raw_err(sql).map_err(|err| match err {
            MssqlExecError::Server(se) => se.into_query_error(),
            MssqlExecError::Driver(de) => de,
        })
    }

    fn exec_batch_raw_err(&mut self, sql: &str) -> Result<MssqlQueryOutput, MssqlExecError> {
        let mut payload = build_all_headers(self.tx_descriptor);
        payload.extend_from_slice(&encode_utf16le(sql));
        self.write_msg(PKT_SQL_BATCH, &payload)
            .map_err(MssqlExecError::Driver)?;
        let (_, body) = self.read_msg().map_err(MssqlExecError::Driver)?;
        self.parse_query_tokens(&body)
    }

    fn exec_rpc_params(
        &mut self,
        sql: &str,
        params: &[Option<String>],
    ) -> Result<MssqlQueryOutput, SqlDriverError> {
        self.exec_rpc_params_raw_err(sql, params)
            .map_err(|err| match err {
                MssqlExecError::Server(se) => se.into_query_error(),
                MssqlExecError::Driver(de) => de,
            })
    }

    fn exec_rpc_params_raw_err(
        &mut self,
        sql: &str,
        params: &[Option<String>],
    ) -> Result<MssqlQueryOutput, MssqlExecError> {
        let mut payload = build_all_headers(self.tx_descriptor);
        // ProcID = 10 (Sp_ExecuteSql), OptionFlags = 0
        payload.extend_from_slice(&0xFFFF_u16.to_le_bytes());
        payload.extend_from_slice(&10_u16.to_le_bytes());
        payload.extend_from_slice(&0_u16.to_le_bytes());

        // Param 1: @stmt
        append_rpc_nvarchar_param(&mut payload, "", Some(sql));

        if !params.is_empty() {
            let decl: String = (1..=params.len())
                .map(|i| format!("@p{i} nvarchar(max)"))
                .collect::<Vec<_>>()
                .join(", ");
            append_rpc_nvarchar_param(&mut payload, "", Some(&decl));
            for (idx, val) in params.iter().enumerate() {
                let name = format!("@p{}", idx + 1);
                append_rpc_nvarchar_param(&mut payload, &name, val.as_deref());
            }
        }

        self.write_msg(PKT_RPC_REQUEST, &payload)
            .map_err(MssqlExecError::Driver)?;
        let (_, body) = self.read_msg().map_err(MssqlExecError::Driver)?;
        self.parse_query_tokens(&body)
    }

    fn start_batch_stream(&mut self, sql: &str) -> Result<MssqlBatchStart, SqlDriverError> {
        let mut payload = build_all_headers(self.tx_descriptor);
        payload.extend_from_slice(&encode_utf16le(sql));
        self.write_msg(PKT_SQL_BATCH, &payload)?;

        let mut state = MssqlStreamState::default();
        loop {
            let mut cur = TokenCursor {
                src: PacketSource {
                    stream: &mut self.stream,
                    buf: &mut state.buf,
                    pos: &mut state.pos,
                    eom: &mut state.eom,
                    healthy: &mut self.healthy,
                },
            };
            let Some(tok) = cur.next_u8_res()? else {
                break;
            };
            match tok {
                TOK_COLMETADATA => {
                    let cols = cur.parse_colmetadata()?;
                    if !cols.is_empty() {
                        state.result_sets += 1;
                        state.active_cols = cols;
                        if state.result_sets == 1 {
                            state.first_cols = state.active_cols.clone();
                            state.names = state.first_cols.iter().map(|c| c.name.clone()).collect();
                            let columns: Vec<Value> = state
                                .first_cols
                                .iter()
                                .map(|c| json!({ "name": c.name, "type": c.grid_type }))
                                .collect();
                            return Ok(MssqlBatchStart::Rows { columns, state });
                        }
                    } else {
                        state.active_cols.clear();
                    }
                }
                TOK_DONE | TOK_DONEPROC | TOK_DONEINPROC => {
                    let status = cur.read_u16_le()?;
                    let _cur_cmd = cur.read_u16_le()?;
                    let count = cur.read_u64_le()?;
                    if (status & 0x0010) != 0 && state.first_cols.is_empty() {
                        state.affected_rows = Some(count);
                    }
                }
                TOK_ENVCHANGE => match cur.parse_envchange()? {
                    Some(EnvChange::TxDescriptor(tx)) => self.tx_descriptor = tx,
                    Some(EnvChange::PacketSize(sz)) => self.max_packet_size = sz,
                    Some(EnvChange::Routing { .. }) | None => {}
                },
                TOK_INFO => {
                    let _ = cur.parse_error_or_info()?;
                }
                TOK_ERROR => {
                    let err = cur.parse_error_or_info()?;
                    if state.first_err.is_none() {
                        state.first_err = Some(err);
                    }
                }
                TOK_ORDER | TOK_TABNAME | TOK_COLINFO => {
                    let len = cur.read_u16_le()? as usize;
                    cur.skip(len)?;
                }
                TOK_RETURNSTATUS => {
                    cur.skip(4)?;
                }
                TOK_RETURNVALUE => {
                    cur.skip_return_value()?;
                }
                other => {
                    self.healthy = false;
                    return Err(SqlDriverError::sql(format!(
                        "Unsupported TDS response token 0x{other:02x}."
                    )));
                }
            }
        }
        if let Some(err) = state.first_err {
            return Err(err.into_query_error());
        }
        Ok(MssqlBatchStart::Finished {
            affected_rows: state.affected_rows,
        })
    }

    fn read_next_stream_row(
        &mut self,
        state: &mut MssqlStreamState,
    ) -> Result<Option<Value>, SqlDriverError> {
        loop {
            let mut cur = TokenCursor {
                src: PacketSource {
                    stream: &mut self.stream,
                    buf: &mut state.buf,
                    pos: &mut state.pos,
                    eom: &mut state.eom,
                    healthy: &mut self.healthy,
                },
            };
            let Some(tok) = cur.next_u8_res()? else {
                if let Some(err) = state.first_err.take() {
                    return Err(err.into_query_error());
                }
                return Ok(None);
            };
            match tok {
                TOK_ROW | TOK_NBCROW => {
                    let row = match cur.parse_row(&state.active_cols, tok == TOK_NBCROW) {
                        Ok(r) => r,
                        Err(e) => {
                            self.healthy = false;
                            return Err(e);
                        }
                    };
                    if state.result_sets == 1 {
                        return Ok(Some(row_object(&state.names, row)));
                    }
                }
                TOK_COLMETADATA => {
                    let cols = match cur.parse_colmetadata() {
                        Ok(c) => c,
                        Err(e) => {
                            self.healthy = false;
                            return Err(e);
                        }
                    };
                    if !cols.is_empty() {
                        state.result_sets += 1;
                        state.active_cols = cols;
                    } else {
                        state.active_cols.clear();
                    }
                }
                TOK_DONE | TOK_DONEPROC | TOK_DONEINPROC => {
                    let _status = cur.read_u16_le()?;
                    let _cur_cmd = cur.read_u16_le()?;
                    let _count = cur.read_u64_le()?;
                }
                TOK_ENVCHANGE => match cur.parse_envchange()? {
                    Some(EnvChange::TxDescriptor(tx)) => self.tx_descriptor = tx,
                    Some(EnvChange::PacketSize(sz)) => self.max_packet_size = sz,
                    Some(EnvChange::Routing { .. }) | None => {}
                },
                TOK_INFO => {
                    let _ = cur.parse_error_or_info()?;
                }
                TOK_ERROR => {
                    let err = cur.parse_error_or_info()?;
                    if state.first_err.is_none() {
                        state.first_err = Some(err);
                    }
                }
                TOK_ORDER | TOK_TABNAME | TOK_COLINFO => {
                    let len = cur.read_u16_le()? as usize;
                    cur.skip(len)?;
                }
                TOK_RETURNSTATUS => {
                    cur.skip(4)?;
                }
                TOK_RETURNVALUE => {
                    cur.skip_return_value()?;
                }
                other => {
                    self.healthy = false;
                    return Err(SqlDriverError::sql(format!(
                        "Unsupported TDS response token 0x{other:02x}."
                    )));
                }
            }
        }
    }

    fn parse_query_tokens(&mut self, body: &[u8]) -> Result<MssqlQueryOutput, MssqlExecError> {
        let mut cur = TokenCursor::new(body);
        let mut first_cols: Vec<MssqlColMeta> = Vec::new();
        let mut active_cols: Vec<MssqlColMeta> = Vec::new();
        let mut names: Vec<String> = Vec::new();
        let mut rows: Vec<Value> = Vec::new();
        let mut result_sets = 0usize;
        let mut affected_rows: Option<u64> = None;
        let mut first_err: Option<MssqlServerError> = None;

        while let Some(tok) = cur.next_u8() {
            match tok {
                TOK_COLMETADATA => {
                    let cols = cur.parse_colmetadata().map_err(MssqlExecError::Driver)?;
                    if !cols.is_empty() {
                        result_sets += 1;
                        active_cols = cols;
                        if result_sets == 1 {
                            first_cols = active_cols.clone();
                            names = first_cols.iter().map(|c| c.name.clone()).collect();
                        }
                    } else {
                        active_cols.clear();
                    }
                }
                TOK_ROW => {
                    let row = cur
                        .parse_row(&active_cols, false)
                        .map_err(MssqlExecError::Driver)?;
                    if result_sets == 1 {
                        rows.push(row_object(&names, row));
                    }
                }
                TOK_NBCROW => {
                    let row = cur
                        .parse_row(&active_cols, true)
                        .map_err(MssqlExecError::Driver)?;
                    if result_sets == 1 {
                        rows.push(row_object(&names, row));
                    }
                }
                TOK_DONE | TOK_DONEPROC | TOK_DONEINPROC => {
                    let status = cur.read_u16_le().map_err(MssqlExecError::Driver)?;
                    let _cur_cmd = cur.read_u16_le().map_err(MssqlExecError::Driver)?;
                    let count = cur.read_u64_le().map_err(MssqlExecError::Driver)?;
                    if (status & 0x0010) != 0 && first_cols.is_empty() {
                        affected_rows = Some(count);
                    }
                }
                TOK_ENVCHANGE => match cur.parse_envchange().map_err(MssqlExecError::Driver)? {
                    Some(EnvChange::TxDescriptor(tx)) => self.tx_descriptor = tx,
                    Some(EnvChange::PacketSize(sz)) => self.max_packet_size = sz,
                    Some(EnvChange::Routing { .. }) | None => {}
                },
                TOK_INFO => {
                    let _ = cur.parse_error_or_info().map_err(MssqlExecError::Driver)?;
                }
                TOK_ERROR => {
                    let err = cur.parse_error_or_info().map_err(MssqlExecError::Driver)?;
                    if first_err.is_none() {
                        first_err = Some(err);
                    }
                }
                TOK_ORDER | TOK_TABNAME | TOK_COLINFO => {
                    let len = cur.read_u16_le().map_err(MssqlExecError::Driver)? as usize;
                    cur.skip(len).map_err(MssqlExecError::Driver)?;
                }
                TOK_RETURNSTATUS => {
                    cur.skip(4).map_err(MssqlExecError::Driver)?;
                }
                TOK_RETURNVALUE => {
                    cur.skip_return_value().map_err(MssqlExecError::Driver)?;
                }
                other => {
                    self.healthy = false;
                    return Err(MssqlExecError::Driver(SqlDriverError::sql(format!(
                        "Unsupported TDS response token 0x{other:02x}."
                    ))));
                }
            }
        }

        if let Some(err) = first_err {
            return Err(MssqlExecError::Server(err));
        }

        let columns: Vec<Value> = first_cols
            .iter()
            .map(|c| json!({ "name": c.name, "type": c.grid_type }))
            .collect();
        let affected = if columns.is_empty() {
            affected_rows
        } else {
            None
        };
        Ok((columns, rows, affected))
    }

    fn write_msg(&mut self, pkt_type: u8, payload: &[u8]) -> Result<(), SqlDriverError> {
        write_tds_message(
            &mut self.stream,
            pkt_type,
            payload,
            &mut self.packet_id,
            self.max_packet_size,
        )
        .inspect_err(|_| {
            self.healthy = false;
        })
    }

    fn read_msg(&mut self) -> Result<(u8, Vec<u8>), SqlDriverError> {
        read_tds_message_raw(&mut self.stream).inspect_err(|_| {
            self.healthy = false;
        })
    }
}

type MssqlQueryOutput = (Vec<Value>, Vec<Value>, Option<u64>);

enum MssqlExecError {
    Server(MssqlServerError),
    Driver(SqlDriverError),
}

#[derive(Default)]
struct MssqlStreamState {
    buf: Vec<u8>,
    pos: usize,
    eom: bool,
    result_sets: usize,
    active_cols: Vec<MssqlColMeta>,
    first_cols: Vec<MssqlColMeta>,
    names: Vec<String>,
    affected_rows: Option<u64>,
    first_err: Option<MssqlServerError>,
}

enum MssqlBatchStart {
    Finished {
        affected_rows: Option<u64>,
    },
    Rows {
        columns: Vec<Value>,
        state: MssqlStreamState,
    },
}

struct MssqlStreamRows {
    lease: MssqlSessionLease,
    state: MssqlStreamState,
    done: bool,
    guarded: bool,
}

impl Iterator for MssqlStreamRows {
    type Item = Result<Value, SqlDriverError>;

    fn next(&mut self) -> Option<Self::Item> {
        if self.done {
            return None;
        }
        match self
            .lease
            .client_mut()
            .read_next_stream_row(&mut self.state)
        {
            Ok(Some(row)) => Some(Ok(row)),
            Ok(None) => {
                self.done = true;
                if self.guarded
                    && self
                        .lease
                        .client_mut()
                        .exec_batch("IF @@TRANCOUNT > 0 ROLLBACK")
                        .is_err()
                {
                    self.lease.alive = false;
                }
                None
            }
            Err(err) => {
                self.done = true;
                if !self.lease.client_mut().is_healthy()
                    || (self.guarded
                        && self
                            .lease
                            .client_mut()
                            .exec_batch("IF @@TRANCOUNT > 0 ROLLBACK")
                            .is_err())
                {
                    self.lease.alive = false;
                }
                Some(Err(err))
            }
        }
    }
}

impl Drop for MssqlStreamRows {
    fn drop(&mut self) {
        if !self.done {
            // An unexhausted TDS response still has unread packets on the wire; close cleanly.
            self.lease.alive = false;
            self.done = true;
        }
    }
}

// ------------------------------------------------------ Persistent sessions

#[derive(Default)]
struct MssqlSlotState {
    busy: bool,
    fingerprint: String,
    client: Option<MssqlClient>,
    active_raw: Option<TcpStream>,
}

#[derive(Default)]
struct MssqlSessionSlot {
    state: Mutex<MssqlSlotState>,
    ready: Condvar,
}

#[derive(Default)]
pub struct MssqlSessionPool {
    slots: Mutex<HashMap<String, Arc<MssqlSessionSlot>>>,
}

struct MssqlSessionLease {
    slot: Arc<MssqlSessionSlot>,
    client: Option<MssqlClient>,
    hook_active: Arc<AtomicBool>,
    alive: bool,
}

impl MssqlSessionLease {
    fn client_mut(&mut self) -> &mut MssqlClient {
        self.client.as_mut().expect("leased MssqlClient present")
    }
}

impl Drop for MssqlSessionLease {
    fn drop(&mut self) {
        self.hook_active.store(false, Ordering::SeqCst);
        let client = self.client.take();
        let mut state = self.slot.state.lock().expect("mssql slot mutex");
        state.active_raw = None;
        match client {
            Some(c) if self.alive && c.is_healthy() => state.client = Some(c),
            Some(c) => c.close(),
            None => {}
        }
        state.busy = false;
        self.slot.ready.notify_all();
    }
}

impl MssqlSessionPool {
    fn slot_for(&self, session_id: &str) -> Arc<MssqlSessionSlot> {
        let mut slots = self.slots.lock().expect("mssql session pool mutex");
        Arc::clone(
            slots
                .entry(session_id.to_string())
                .or_insert_with(|| Arc::new(MssqlSessionSlot::default())),
        )
    }

    pub fn drop_session(&self, conn_id: &str) {
        let keys = [conn_id.to_string(), format!("{conn_id}#xro")];
        let removed: Vec<Arc<MssqlSessionSlot>> = {
            let mut slots = self.slots.lock().expect("mssql session pool mutex");
            keys.iter().filter_map(|k| slots.remove(k)).collect()
        };
        for slot in removed {
            let mut state = slot.state.lock().expect("mssql slot mutex");
            if let Some(c) = state.client.take() {
                c.close();
            }
            if let Some(sock) = state.active_raw.take() {
                let _ = sock.shutdown(Shutdown::Both);
            }
        }
    }

    pub fn stop_all(&self) {
        let removed: Vec<Arc<MssqlSessionSlot>> = {
            let mut slots = self.slots.lock().expect("mssql session pool mutex");
            slots.drain().map(|(_, s)| s).collect()
        };
        for slot in removed {
            let mut state = slot.state.lock().expect("mssql slot mutex");
            if let Some(c) = state.client.take() {
                c.close();
            }
            if let Some(sock) = state.active_raw.take() {
                let _ = sock.shutdown(Shutdown::Both);
            }
        }
    }

    pub fn editor_name_context(&self, conn_id: &str) -> Option<Result<String, SqlDriverError>> {
        let slot = {
            let slots = self.slots.lock().expect("mssql session pool mutex");
            slots.get(conn_id).cloned()?
        };
        let mut client = {
            let mut state = slot.state.lock().expect("mssql slot mutex");
            let deadline = Instant::now() + Duration::from_millis(200);
            while state.busy {
                let rem = deadline.saturating_duration_since(Instant::now());
                if rem.is_zero() {
                    return Some(Err(SqlDriverError::sql("Editor session busy.")));
                }
                let (next, _) = slot
                    .ready
                    .wait_timeout(state, rem.min(SESSION_WAIT_POLL))
                    .expect("mssql slot condvar");
                state = next;
            }
            let c = state.client.take()?;
            if c.tx_descriptor == 0 && !c.is_idle_alive() {
                c.close();
                return None;
            }
            state.busy = true;
            c
        };
        client.set_io_timeout(Some(Duration::from_secs(3)));
        let res = client.name_context();
        client.set_io_timeout(None);
        {
            let mut state = slot.state.lock().expect("mssql slot mutex");
            if client.is_healthy() {
                state.client = Some(client);
            } else {
                client.close();
            }
            state.busy = false;
            slot.ready.notify_all();
        }
        Some(res)
    }

    fn acquire(
        &self,
        session_id: &str,
        config: &MssqlConnectConfig,
        control: &RunControl,
    ) -> Result<MssqlSessionLease, SqlDriverError> {
        let slot = self.slot_for(session_id);
        let fp = config.fingerprint();
        let existing = {
            let mut state = slot.state.lock().expect("mssql slot mutex");
            while state.busy {
                control.check()?;
                let (next, _) = slot
                    .ready
                    .wait_timeout(state, SESSION_WAIT_POLL)
                    .expect("mssql slot condvar");
                state = next;
            }
            control.check()?;
            state.busy = true;
            if state.fingerprint == fp
                && state
                    .client
                    .as_ref()
                    .is_some_and(|c| c.is_healthy() && (c.tx_descriptor != 0 || c.is_idle_alive()))
            {
                state.client.take()
            } else {
                if let Some(old) = state.client.take() {
                    old.close();
                }
                state.fingerprint = fp;
                None
            }
        };

        let client = match existing {
            Some(c) => c,
            None => match MssqlClient::connect(config) {
                Ok(c) => c,
                Err(err) => {
                    let mut state = slot.state.lock().expect("mssql slot mutex");
                    state.busy = false;
                    slot.ready.notify_all();
                    return Err(err);
                }
            },
        };

        {
            let mut state = slot.state.lock().expect("mssql slot mutex");
            state.active_raw = client.raw_socket_clone();
        }
        Ok(MssqlSessionLease {
            slot,
            client: Some(client),
            hook_active: Arc::new(AtomicBool::new(false)),
            alive: true,
        })
    }

    pub fn run_query(
        &self,
        session_id: &str,
        config: &MssqlConnectConfig,
        sql: &str,
        host_read_write: bool,
        control: &RunControl,
    ) -> Result<HttpQueryResult, SqlDriverError> {
        let mut lease = self.acquire(session_id, config, control)?;
        let hook_active = Arc::clone(&lease.hook_active);
        hook_active.store(true, Ordering::SeqCst);
        let encrypted = lease.client_mut().is_encrypted();
        if let Some(mut sock) = lease.client_mut().raw_socket_clone() {
            let active = Arc::clone(&hook_active);
            control.set_cancel_hook(Box::new(move || {
                if !active.load(Ordering::SeqCst) {
                    return;
                }
                if !encrypted {
                    let attention: [u8; 8] = [PKT_ATTENTION, 0x01, 0x00, 0x08, 0, 0, 1, 0];
                    let _ = sock.write_all(&attention);
                    let _ = sock.flush();
                    for _ in 0..25 {
                        if !active.load(Ordering::SeqCst) {
                            return;
                        }
                        std::thread::sleep(Duration::from_millis(10));
                    }
                    if active.load(Ordering::SeqCst) {
                        let _ = sock.shutdown(Shutdown::Both);
                    }
                } else {
                    let _ = sock.shutdown(Shutdown::Both);
                }
            }));
        }

        let started = Instant::now();
        let trimmed = sql.trim_start();
        if let Some(rest) = strip_explain_prefix(trimmed) {
            let res = lease.client_mut().showplan(rest);
            control.clear_cancel_hook();
            hook_active.store(false, Ordering::SeqCst);
            if let Err(stop_err) = control.check() {
                lease.alive = false;
                if res.is_err() {
                    return Err(stop_err);
                }
            }
            let rows = res?;
            let execute_ms = started.elapsed().as_secs_f64() * 1000.0;
            let columns: Vec<Value> = rows
                .first()
                .and_then(Value::as_object)
                .map(|obj| {
                    obj.iter()
                        .map(|(k, v)| {
                            json!({
                                "name": k,
                                "type": if v.is_number() { "DOUBLE" } else { "VARCHAR" },
                            })
                        })
                        .collect()
                })
                .unwrap_or_default();
            return Ok(HttpQueryResult {
                columns,
                rows: Box::new(rows.into_iter().map(Ok)),
                streamed: false,
                affected_rows: None,
                execute_ms,
            });
        }

        let guarded = config.read_only && !host_read_write;
        if guarded && let Err(err) = lease.client_mut().exec_batch("BEGIN TRANSACTION") {
            control.clear_cancel_hook();
            hook_active.store(false, Ordering::SeqCst);
            if control.check().is_err() {
                lease.alive = false;
            }
            return Err(err);
        }
        let outcome = lease.client_mut().start_batch_stream(sql);
        control.clear_cancel_hook();
        hook_active.store(false, Ordering::SeqCst);
        let start = match outcome {
            Ok(s) => s,
            Err(err) => {
                if let Err(stop_err) = control.check() {
                    lease.alive = false;
                    return Err(stop_err);
                }
                if guarded
                    && lease.client_mut().is_healthy()
                    && lease
                        .client_mut()
                        .exec_batch("IF @@TRANCOUNT > 0 ROLLBACK")
                        .is_err()
                {
                    lease.client_mut().healthy = false;
                }
                return Err(err);
            }
        };
        let execute_ms = started.elapsed().as_secs_f64() * 1000.0;
        match start {
            MssqlBatchStart::Finished { affected_rows } => {
                if control.check().is_err() {
                    lease.alive = false;
                } else if guarded
                    && lease.client_mut().is_healthy()
                    && lease
                        .client_mut()
                        .exec_batch("IF @@TRANCOUNT > 0 ROLLBACK")
                        .is_err()
                {
                    lease.client_mut().healthy = false;
                }
                Ok(HttpQueryResult {
                    columns: Vec::new(),
                    rows: Box::new(std::iter::empty()),
                    streamed: false,
                    affected_rows,
                    execute_ms,
                })
            }
            MssqlBatchStart::Rows { columns, state } => {
                let iter: HttpRows = Box::new(MssqlStreamRows {
                    lease,
                    state,
                    done: false,
                    guarded,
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

fn strip_explain_prefix(sql: &str) -> Option<&str> {
    let prefix = sql.get(..7)?;
    if !prefix.eq_ignore_ascii_case("EXPLAIN") {
        return None;
    }
    let after = &sql[7..];
    if after.starts_with(char::is_whitespace) {
        Some(after.trim_start())
    } else {
        None
    }
}

// ------------------------------------------------ Catalog introspection

fn mssql_quote(name: &str) -> String {
    format!("[{}]", name.replace(']', "]]"))
}

fn val_str(val: Option<&Value>) -> String {
    match val {
        None | Some(Value::Null) => String::new(),
        Some(Value::String(s)) => s.clone(),
        Some(other) => other.to_string(),
    }
}

fn val_u64(val: Option<&Value>) -> Option<u64> {
    match val? {
        Value::Number(n) => n.as_u64().or_else(|| {
            n.as_f64()
                .filter(|f| f.is_finite())
                .map(|f| f.max(0.0) as u64)
        }),
        Value::String(s) => s.trim().parse::<u64>().ok(),
        _ => None,
    }
}

fn val_i64(val: Option<&Value>) -> Option<i64> {
    match val? {
        Value::Number(n) => n.as_i64(),
        Value::String(s) => s.trim().parse::<i64>().ok(),
        _ => None,
    }
}

fn val_bool(val: Option<&Value>) -> bool {
    match val {
        Some(Value::Bool(b)) => *b,
        Some(Value::Number(n)) => n.as_i64() == Some(1),
        Some(Value::String(s)) => s == "1" || s.eq_ignore_ascii_case("true"),
        _ => false,
    }
}

fn mssql_detail_type(row: &Value) -> String {
    let ty = val_str(row.get("type"));
    let lower = ty.to_ascii_lowercase();
    if let Some(len) = val_i64(row.get("len"))
        && (lower.contains("char") || lower.contains("binary"))
    {
        return if len == -1 {
            format!("{ty}(max)")
        } else {
            format!("{ty}({len})")
        };
    }
    if matches!(lower.as_str(), "decimal" | "numeric")
        && let Some(prec) = val_u64(row.get("prec"))
    {
        let scale = val_u64(row.get("scale")).unwrap_or(0);
        return format!("{ty}({prec},{scale})");
    }
    ty
}

pub fn introspect_sqlserver<F>(
    mut query: F,
    request: &SqlIntrospectRequest,
) -> Result<Value, SqlDriverError>
where
    F: FnMut(&str, &[Option<String>]) -> Result<Vec<Value>, SqlDriverError>,
{
    const OBJECT: &str = "OBJECT_ID(QUOTENAME(@p1) + N'.' + QUOTENAME(@p2))";
    const KINDS: &str = "('U','V','P','FN','IF','TF','SO')";

    match request {
        SqlIntrospectRequest::Schemas => {
            let sql = format!(
                "SELECT TOP ({}) s.name AS name, \
                 (SELECT COUNT(*) FROM sys.objects o WHERE o.schema_id = s.schema_id AND o.is_ms_shipped = 0 AND o.type IN {KINDS}) AS objects \
                 FROM sys.schemas s \
                 WHERE s.schema_id < 16384 AND s.name NOT IN (N'sys', N'INFORMATION_SCHEMA', N'guest') \
                 ORDER BY CASE WHEN s.name = SCHEMA_NAME() THEN 0 ELSE 1 END, s.name",
                MAX_INTROSPECT_OBJECTS + 1
            );
            let rows = query(&sql, &[])?;
            let truncated = rows.len() > MAX_INTROSPECT_OBJECTS;
            let schemas: Vec<Value> = rows
                .into_iter()
                .take(MAX_INTROSPECT_OBJECTS)
                .map(|r| {
                    json!({
                        "name": val_str(r.get("name")),
                        "objects": val_u64(r.get("objects")).unwrap_or(0),
                    })
                })
                .collect();
            Ok(json!({ "schemas": schemas, "truncated": truncated }))
        }
        SqlIntrospectRequest::Objects { schema } => {
            let sql = format!(
                "SELECT TOP ({}) x.kind, x.name, x.est_rows FROM ( \
                   SELECT CASE o.type WHEN 'U' THEN 'table' WHEN 'V' THEN 'view' WHEN 'P' THEN 'procedure' WHEN 'SO' THEN 'sequence' ELSE 'function' END AS kind, \
                     o.name AS name, \
                     CASE WHEN o.type = 'U' THEN (SELECT SUM(p.rows) FROM sys.partitions p WHERE p.object_id = o.object_id AND p.index_id IN (0, 1)) END AS est_rows \
                   FROM sys.objects o JOIN sys.schemas s ON s.schema_id = o.schema_id \
                   WHERE s.name = @p1 AND o.is_ms_shipped = 0 AND o.type IN {KINDS} \
                 ) x ORDER BY x.kind, x.name",
                MAX_INTROSPECT_OBJECTS + 1
            );
            let rows = query(&sql, &[Some(schema.clone())])?;
            let truncated = rows.len() > MAX_INTROSPECT_OBJECTS;
            let objects: Vec<Value> = rows
                .into_iter()
                .take(MAX_INTROSPECT_OBJECTS)
                .map(|r| {
                    let mut obj = json!({
                        "kind": val_str(r.get("kind")),
                        "name": val_str(r.get("name")),
                    });
                    if let Some(est) = val_u64(r.get("est_rows")) {
                        obj["rowEstimate"] = json!(est);
                    }
                    obj
                })
                .collect();
            Ok(json!({ "objects": objects, "truncated": truncated }))
        }
        SqlIntrospectRequest::Columns { schema } => {
            let sql = format!(
                "SELECT TOP ({}) t.name AS tbl, c.name AS name, TYPE_NAME(c.user_type_id) AS type \
                 FROM sys.columns c JOIN sys.objects t ON t.object_id = c.object_id JOIN sys.schemas s ON s.schema_id = t.schema_id \
                 WHERE s.name = @p1 AND t.type IN ('U', 'V') ORDER BY t.name, c.column_id",
                MAX_INTROSPECT_COLUMNS + 1
            );
            let rows = query(&sql, &[Some(schema.clone())])?;
            let truncated = rows.len() > MAX_INTROSPECT_COLUMNS;
            let columns: Vec<Value> = rows
                .into_iter()
                .take(MAX_INTROSPECT_COLUMNS)
                .map(|r| {
                    json!({
                        "table": val_str(r.get("tbl")),
                        "name": val_str(r.get("name")),
                        "type": val_str(r.get("type")),
                    })
                })
                .collect();
            Ok(json!({ "columns": columns, "truncated": truncated }))
        }
        SqlIntrospectRequest::Detail {
            schema, name, kind, ..
        } => {
            let params = [Some(schema.clone()), Some(name.clone())];
            if kind == "sequence" {
                let rows = query(
                    &format!(
                        "SELECT TYPE_NAME(q.user_type_id) AS type, CAST(q.start_value AS nvarchar(40)) AS start, \
                         CAST(q.increment AS nvarchar(40)) AS step FROM sys.sequences q WHERE q.object_id = {OBJECT}"
                    ),
                    &params,
                )?;
                let mut detail = json!({
                    "kind": kind,
                    "schema": schema,
                    "name": name,
                    "columns": [],
                    "indexes": [],
                });
                if let Some(r) = rows.first() {
                    detail["ddl"] = Value::String(format!(
                        "CREATE SEQUENCE {}.{} AS {} START WITH {} INCREMENT BY {};",
                        mssql_quote(schema),
                        mssql_quote(name),
                        val_str(r.get("type")),
                        val_str(r.get("start")),
                        val_str(r.get("step")),
                    ));
                }
                return Ok(json!({ "detail": detail }));
            }
            if kind != "table" && kind != "view" {
                let def = query(
                    &format!("SELECT OBJECT_DEFINITION({OBJECT}) AS ddl"),
                    &params,
                )
                .ok()
                .and_then(|rows| {
                    rows.first()
                        .and_then(|r| r.get("ddl"))
                        .and_then(Value::as_str)
                        .map(str::to_string)
                });
                let mut detail = json!({
                    "kind": kind,
                    "schema": schema,
                    "name": name,
                    "columns": [],
                    "indexes": [],
                });
                if let Some(d) = def {
                    detail["ddl"] = Value::String(d);
                }
                return Ok(json!({ "detail": detail }));
            }

            let col_rows = query(
                "SELECT c.COLUMN_NAME AS name, c.DATA_TYPE AS type, c.CHARACTER_MAXIMUM_LENGTH AS len, \
                 c.NUMERIC_PRECISION AS prec, c.NUMERIC_SCALE AS scale, c.IS_NULLABLE AS nullable, c.COLUMN_DEFAULT AS dflt \
                 FROM INFORMATION_SCHEMA.COLUMNS c WHERE c.TABLE_SCHEMA = @p1 AND c.TABLE_NAME = @p2 ORDER BY c.ORDINAL_POSITION",
                &params,
            )?;
            let ref_rows = query(
                &format!(
                    "SELECT pc.name AS col, rs.name AS ref_schema, rt.name AS ref_table, rc.name AS ref_column \
                     FROM sys.foreign_key_columns fkc \
                     JOIN sys.columns pc ON pc.object_id = fkc.parent_object_id AND pc.column_id = fkc.parent_column_id \
                     JOIN sys.tables rt ON rt.object_id = fkc.referenced_object_id \
                     JOIN sys.schemas rs ON rs.schema_id = rt.schema_id \
                     JOIN sys.columns rc ON rc.object_id = fkc.referenced_object_id AND rc.column_id = fkc.referenced_column_id \
                     WHERE fkc.parent_object_id = {OBJECT}"
                ),
                &params,
            )?;
            let idx_rows = query(
                &format!(
                    "SELECT i.name AS name, col.name AS col, i.is_unique AS is_unique, i.is_primary_key AS is_primary \
                     FROM sys.indexes i \
                     JOIN sys.index_columns ic ON ic.object_id = i.object_id AND ic.index_id = i.index_id AND ic.is_included_column = 0 \
                     JOIN sys.columns col ON col.object_id = ic.object_id AND col.column_id = ic.column_id \
                     WHERE i.object_id = {OBJECT} AND i.type > 0 \
                     ORDER BY i.is_primary_key DESC, i.name, ic.key_ordinal"
                ),
                &params,
            )?;
            let size_rows = if kind == "table" {
                query(
                    &format!(
                        "SELECT (SELECT SUM(p.rows) FROM sys.partitions p WHERE p.object_id = {OBJECT} AND p.index_id IN (0, 1)) AS est_rows, \
                         (SELECT SUM(a.total_pages) * 8192 FROM sys.partitions p JOIN sys.allocation_units a ON a.container_id = p.partition_id \
                          WHERE p.object_id = {OBJECT}) AS size"
                    ),
                    &params,
                )?
            } else {
                Vec::new()
            };

            let mut by_idx: BTreeMap<String, (Vec<String>, bool, bool)> = BTreeMap::new();
            let mut idx_order: Vec<String> = Vec::new();
            for r in idx_rows {
                let iname = val_str(r.get("name"));
                if !by_idx.contains_key(&iname) {
                    idx_order.push(iname.clone());
                    by_idx.insert(
                        iname.clone(),
                        (
                            Vec::new(),
                            val_bool(r.get("is_unique")),
                            val_bool(r.get("is_primary")),
                        ),
                    );
                }
                if let Some(entry) = by_idx.get_mut(&iname) {
                    entry.0.push(val_str(r.get("col")));
                }
            }
            let indexes: Vec<Value> = idx_order
                .into_iter()
                .filter_map(|iname| {
                    let (cols, unique, primary) = by_idx.remove(&iname)?;
                    Some(json!({
                        "name": iname,
                        "columns": cols,
                        "unique": unique,
                        "primary": primary,
                    }))
                })
                .collect();

            let pk_cols: Vec<String> = indexes
                .iter()
                .find(|i| i["primary"] == true)
                .and_then(|i| i["columns"].as_array())
                .map(|arr| {
                    arr.iter()
                        .filter_map(Value::as_str)
                        .map(str::to_string)
                        .collect()
                })
                .unwrap_or_default();

            let mut refs: HashMap<String, Value> = HashMap::new();
            for r in ref_rows {
                refs.insert(
                    val_str(r.get("col")),
                    json!({
                        "schema": val_str(r.get("ref_schema")),
                        "table": val_str(r.get("ref_table")),
                        "column": val_str(r.get("ref_column")),
                    }),
                );
            }

            let columns: Vec<Value> = col_rows
                .iter()
                .map(|r| {
                    let col = val_str(r.get("name"));
                    let mut obj = Map::new();
                    obj.insert("name".into(), Value::String(col.clone()));
                    obj.insert("type".into(), Value::String(mssql_detail_type(r)));
                    obj.insert(
                        "nullable".into(),
                        Value::Bool(val_str(r.get("nullable")).eq_ignore_ascii_case("YES")),
                    );
                    if let Some(dflt) = r.get("dflt").filter(|v| !v.is_null()) {
                        obj.insert("default".into(), Value::String(val_str(Some(dflt))));
                    }
                    if pk_cols.iter().any(|c| c == &col) {
                        obj.insert("primaryKey".into(), Value::Bool(true));
                    }
                    if let Some(rf) = refs.get(&col) {
                        obj.insert("references".into(), rf.clone());
                    }
                    Value::Object(obj)
                })
                .collect();

            let ddl = if kind == "table" {
                let mut lines: Vec<String> = columns
                    .iter()
                    .map(|c| {
                        let cname = mssql_quote(c["name"].as_str().unwrap_or(""));
                        let ctype = c["type"].as_str().unwrap_or("");
                        let null = if c["nullable"] == true {
                            " NULL"
                        } else {
                            " NOT NULL"
                        };
                        let dflt = c
                            .get("default")
                            .and_then(Value::as_str)
                            .map(|d| format!(" DEFAULT {d}"))
                            .unwrap_or_default();
                        format!("  {cname} {ctype}{null}{dflt}")
                    })
                    .collect();
                if let Some(pk) = indexes.iter().find(|i| i["primary"] == true) {
                    let pk_name = mssql_quote(pk["name"].as_str().unwrap_or("PK"));
                    let cols_str = pk_cols
                        .iter()
                        .map(|c| mssql_quote(c))
                        .collect::<Vec<_>>()
                        .join(", ");
                    lines.push(format!("  CONSTRAINT {pk_name} PRIMARY KEY ({cols_str})"));
                }
                Some(format!(
                    "CREATE TABLE {}.{} (\n{}\n);",
                    mssql_quote(schema),
                    mssql_quote(name),
                    lines.join(",\n")
                ))
            } else {
                query(
                    &format!("SELECT OBJECT_DEFINITION({OBJECT}) AS ddl"),
                    &params,
                )
                .ok()
                .and_then(|rows| {
                    rows.first()
                        .and_then(|r| r.get("ddl"))
                        .and_then(Value::as_str)
                        .map(str::to_string)
                })
            };

            let mut detail = json!({
                "kind": kind,
                "schema": schema,
                "name": name,
                "columns": columns,
                "indexes": indexes,
            });
            if let Some(sz) = size_rows.first() {
                if let Some(est) = val_u64(sz.get("est_rows")) {
                    detail["rowEstimate"] = json!(est);
                }
                if let Some(bytes) = val_u64(sz.get("size")) {
                    detail["sizeBytes"] = json!(bytes);
                }
            }
            if let Some(d) = ddl {
                detail["ddl"] = Value::String(d);
            }
            Ok(json!({ "detail": detail }))
        }
    }
}

// ------------------------------------------------ TDS wire framing & packets

fn write_tds_message_io<W: Write>(
    w: &mut W,
    pkt_type: u8,
    payload: &[u8],
    packet_id: &mut u8,
    max_packet_size: usize,
) -> io::Result<()> {
    let max_body = max_packet_size.clamp(512, 32_767) - 8;
    let mut offset = 0usize;
    loop {
        let end = (offset + max_body).min(payload.len());
        let is_last = end == payload.len();
        let chunk = &payload[offset..end];
        let total_len = (chunk.len() + 8) as u16;
        let hdr = [
            pkt_type,
            if is_last { 0x01 } else { 0x00 },
            (total_len >> 8) as u8,
            (total_len & 0xff) as u8,
            0,
            0,
            *packet_id,
            0,
        ];
        *packet_id = packet_id.wrapping_add(1);
        w.write_all(&hdr)?;
        w.write_all(chunk)?;
        offset = end;
        if is_last {
            break;
        }
    }
    w.flush()
}

fn write_tds_message<W: Write>(
    w: &mut W,
    pkt_type: u8,
    payload: &[u8],
    packet_id: &mut u8,
    max_packet_size: usize,
) -> Result<(), SqlDriverError> {
    write_tds_message_io(w, pkt_type, payload, packet_id, max_packet_size)
        .map_err(|e| classify_io_error(&e))
}

fn read_tds_message_io<R: Read>(r: &mut R) -> io::Result<(u8, Vec<u8>)> {
    let mut out = Vec::new();
    let pkt_type = loop {
        let mut hdr = [0u8; 8];
        r.read_exact(&mut hdr)?;
        let status = hdr[1];
        let len = u16::from_be_bytes([hdr[2], hdr[3]]) as usize;
        if len < 8 {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                format!("Invalid TDS packet length ({len})."),
            ));
        }
        let body_len = len - 8;
        if out.len() + body_len > MAX_TDS_MESSAGE_BYTES {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                format!(
                    "A SQL Server response exceeded the {} MB limit.",
                    MAX_TDS_MESSAGE_BYTES / (1024 * 1024)
                ),
            ));
        }
        let start = out.len();
        out.resize(start + body_len, 0);
        if body_len > 0 {
            r.read_exact(&mut out[start..])?;
        }
        if (status & 0x01) != 0 {
            break hdr[0];
        }
    };
    Ok((pkt_type, out))
}

fn read_tds_message_raw<R: Read>(r: &mut R) -> Result<(u8, Vec<u8>), SqlDriverError> {
    read_tds_message_io(r).map_err(|e| {
        if e.kind() == io::ErrorKind::InvalidData {
            SqlDriverError::connect("server", "unknown", e.to_string())
        } else {
            classify_io_error(&e)
        }
    })
}

fn build_prelogin_packet(encrypt: u8) -> Vec<u8> {
    // 4 options (5 bytes each) + 1 terminator = 21-byte directory.
    let mut p = Vec::new();
    let mut off = 21u16;
    // VERSION (6 bytes)
    p.push(0x00);
    p.extend_from_slice(&off.to_be_bytes());
    p.extend_from_slice(&6_u16.to_be_bytes());
    off += 6;
    // ENCRYPTION (1 byte)
    p.push(0x01);
    p.extend_from_slice(&off.to_be_bytes());
    p.extend_from_slice(&1_u16.to_be_bytes());
    off += 1;
    // INSTOPT (1 byte)
    p.push(0x02);
    p.extend_from_slice(&off.to_be_bytes());
    p.extend_from_slice(&1_u16.to_be_bytes());
    off += 1;
    // THREADID (4 bytes)
    p.push(0x03);
    p.extend_from_slice(&off.to_be_bytes());
    p.extend_from_slice(&4_u16.to_be_bytes());
    // TERMINATOR
    p.push(0xFF);
    // Payloads
    p.extend_from_slice(&[16, 0, 0, 0, 0, 0]);
    p.push(encrypt);
    p.push(0x00);
    p.extend_from_slice(&0_u32.to_be_bytes());
    p
}

fn parse_prelogin_encryption(body: &[u8]) -> Option<u8> {
    let mut pos = 0usize;
    while pos < body.len() {
        let tok = body[pos];
        if tok == 0xFF {
            break;
        }
        if pos + 5 > body.len() {
            break;
        }
        let offset = u16::from_be_bytes([body[pos + 1], body[pos + 2]]) as usize;
        let len = u16::from_be_bytes([body[pos + 3], body[pos + 4]]) as usize;
        pos += 5;
        if tok == 0x01 && len >= 1 {
            return body.get(offset).copied();
        }
    }
    None
}

fn encode_utf16le(s: &str) -> Vec<u8> {
    let mut out = Vec::with_capacity(s.len() * 2);
    for u in s.encode_utf16() {
        out.extend_from_slice(&u.to_le_bytes());
    }
    out
}

fn obfuscate_tds_password(pw: &str) -> Vec<u8> {
    encode_utf16le(pw)
        .into_iter()
        .map(|b| b.rotate_left(4) ^ 0xA5)
        .collect()
}

fn build_login7_packet(config: &MssqlConnectConfig) -> Vec<u8> {
    let host_bytes = encode_utf16le("lingua");
    let user_bytes = encode_utf16le(config.user.as_deref().unwrap_or(""));
    let pw_bytes = obfuscate_tds_password(config.password.as_deref().unwrap_or(""));
    let app_bytes = encode_utf16le("Lingua");
    let server_bytes = encode_utf16le(&config.host);
    let lib_bytes = encode_utf16le("Lingua");
    let db_bytes = encode_utf16le(config.database.as_deref().unwrap_or(""));

    let mut data = Vec::new();
    let header_len = 94usize;
    let mut push_field = |bytes: &[u8]| -> (u16, u16) {
        let offset = (header_len + data.len()) as u16;
        let char_len = (bytes.len() / 2) as u16;
        data.extend_from_slice(bytes);
        (offset, char_len)
    };

    let (host_off, host_len) = push_field(&host_bytes);
    let (user_off, user_len) = push_field(&user_bytes);
    let (pw_off, pw_len) = push_field(&pw_bytes);
    let (app_off, app_len) = push_field(&app_bytes);
    let (srv_off, srv_len) = push_field(&server_bytes);
    let (lib_off, lib_len) = push_field(&lib_bytes);
    let (db_off, db_len) = push_field(&db_bytes);
    let end_off = (header_len + data.len()) as u16;

    let total_len = (header_len + data.len()) as u32;
    let mut hdr = Vec::with_capacity(header_len + data.len());
    hdr.extend_from_slice(&total_len.to_le_bytes());
    hdr.extend_from_slice(&0x7400_0004_u32.to_le_bytes()); // TDS 7.4
    hdr.extend_from_slice(&(TDS_PACKET_SIZE as u32).to_le_bytes());
    hdr.extend_from_slice(&0x0700_0000_u32.to_le_bytes()); // ClientProgVer
    hdr.extend_from_slice(&std::process::id().to_le_bytes());
    hdr.extend_from_slice(&0_u32.to_le_bytes()); // ConnectionID
    hdr.push(0xE0); // OptionFlags1: USE_DB_OFF | INIT_DB_FATAL | SET_LANG_WARN_ON
    hdr.push(0x03); // OptionFlags2: INIT_LANG_FATAL | ODBC_ON
    hdr.push(0x00); // TypeFlags
    hdr.push(0x00); // OptionFlags3
    hdr.extend_from_slice(&0_i32.to_le_bytes()); // ClientTimeZone
    hdr.extend_from_slice(&0x0000_0409_u32.to_le_bytes()); // ClientLCID

    for (off, len) in [
        (host_off, host_len),
        (user_off, user_len),
        (pw_off, pw_len),
        (app_off, app_len),
        (srv_off, srv_len),
        (end_off, 0), // unused
        (lib_off, lib_len),
        (end_off, 0), // language
        (db_off, db_len),
    ] {
        hdr.extend_from_slice(&off.to_le_bytes());
        hdr.extend_from_slice(&len.to_le_bytes());
    }
    hdr.extend_from_slice(&[0u8; 6]); // ClientID
    for (off, len) in [(end_off, 0u16), (end_off, 0u16), (end_off, 0u16)] {
        hdr.extend_from_slice(&off.to_le_bytes());
        hdr.extend_from_slice(&len.to_le_bytes());
    }
    hdr.extend_from_slice(&0_u32.to_le_bytes()); // cbSSPILong
    debug_assert_eq!(hdr.len(), header_len);
    hdr.extend_from_slice(&data);
    hdr
}

fn build_all_headers(tx_descriptor: u64) -> Vec<u8> {
    let mut out = Vec::with_capacity(22);
    out.extend_from_slice(&22_u32.to_le_bytes());
    out.extend_from_slice(&18_u32.to_le_bytes());
    out.extend_from_slice(&0x0002_u16.to_le_bytes());
    out.extend_from_slice(&tx_descriptor.to_le_bytes());
    out.extend_from_slice(&1_u32.to_le_bytes());
    out
}

fn append_rpc_nvarchar_param(buf: &mut Vec<u8>, name: &str, value: Option<&str>) {
    let name_utf16 = encode_utf16le(name);
    buf.push((name_utf16.len() / 2) as u8);
    buf.extend_from_slice(&name_utf16);
    buf.push(0x00); // StatusFlags
    buf.push(0xE7); // NVARCHARTYPE
    buf.extend_from_slice(&0xFFFF_u16.to_le_bytes()); // MAX (PLP)
    buf.extend_from_slice(&DEFAULT_COLLATION);
    match value {
        None => buf.extend_from_slice(&0xFFFF_FFFF_FFFF_FFFF_u64.to_le_bytes()),
        Some(s) => {
            let bytes = encode_utf16le(s);
            buf.extend_from_slice(&(bytes.len() as u64).to_le_bytes());
            if !bytes.is_empty() {
                buf.extend_from_slice(&(bytes.len() as u32).to_le_bytes());
                buf.extend_from_slice(&bytes);
            }
            buf.extend_from_slice(&0_u32.to_le_bytes());
        }
    }
}

// ------------------------------------------------ TDS token stream decoding

trait TdsReadSource {
    fn ensure(&mut self, n: usize) -> Result<bool, SqlDriverError>;
    fn peek(&self) -> &[u8];
    fn consume(&mut self, n: usize);
}

struct SliceSource<'a> {
    data: &'a [u8],
    pos: usize,
}

impl TdsReadSource for SliceSource<'_> {
    fn ensure(&mut self, n: usize) -> Result<bool, SqlDriverError> {
        Ok(self
            .pos
            .checked_add(n)
            .is_some_and(|e| e <= self.data.len()))
    }

    fn peek(&self) -> &[u8] {
        &self.data[self.pos..]
    }

    fn consume(&mut self, n: usize) {
        self.pos += n;
    }
}

struct PacketSource<'a> {
    stream: &'a mut MssqlStream,
    buf: &'a mut Vec<u8>,
    pos: &'a mut usize,
    eom: &'a mut bool,
    healthy: &'a mut bool,
}

impl TdsReadSource for PacketSource<'_> {
    fn ensure(&mut self, n: usize) -> Result<bool, SqlDriverError> {
        while self.buf.len().saturating_sub(*self.pos) < n {
            if *self.eom {
                return Ok(false);
            }
            if *self.pos >= TDS_PACKET_SIZE {
                self.buf.drain(..*self.pos);
                *self.pos = 0;
            }
            let mut hdr = [0u8; 8];
            if let Err(e) = self.stream.read_exact(&mut hdr) {
                *self.healthy = false;
                return Err(classify_io_error(&e));
            }
            let status = hdr[1];
            let len = u16::from_be_bytes([hdr[2], hdr[3]]) as usize;
            if len < 8 {
                *self.healthy = false;
                return Err(SqlDriverError::connect(
                    "server",
                    "unknown",
                    format!("Invalid TDS packet length ({len})."),
                ));
            }
            let body_len = len - 8;
            let unconsumed = self.buf.len().saturating_sub(*self.pos);
            if unconsumed.saturating_add(body_len) > MAX_TDS_MESSAGE_BYTES {
                *self.healthy = false;
                return Err(SqlDriverError::sql(format!(
                    "A SQL Server response exceeded the {} MB limit.",
                    MAX_TDS_MESSAGE_BYTES / (1024 * 1024)
                )));
            }
            let start = self.buf.len();
            self.buf.resize(start + body_len, 0);
            if body_len > 0
                && let Err(e) = self.stream.read_exact(&mut self.buf[start..])
            {
                *self.healthy = false;
                return Err(classify_io_error(&e));
            }
            if (status & 0x01) != 0 {
                *self.eom = true;
            }
        }
        Ok(true)
    }

    fn peek(&self) -> &[u8] {
        &self.buf[*self.pos..]
    }

    fn consume(&mut self, n: usize) {
        *self.pos += n;
    }
}

struct TokenCursor<S> {
    src: S,
}

impl<'a> TokenCursor<SliceSource<'a>> {
    fn new(data: &'a [u8]) -> Self {
        Self {
            src: SliceSource { data, pos: 0 },
        }
    }

    fn read_rest(&mut self) -> Vec<u8> {
        let rest = self.src.peek().to_vec();
        self.src.consume(rest.len());
        rest
    }
}

impl<S: TdsReadSource> TokenCursor<S> {
    fn next_u8_res(&mut self) -> Result<Option<u8>, SqlDriverError> {
        if !self.src.ensure(1)? {
            return Ok(None);
        }
        let b = self.src.peek()[0];
        self.src.consume(1);
        Ok(Some(b))
    }

    fn next_u8(&mut self) -> Option<u8> {
        self.next_u8_res().ok().flatten()
    }

    fn read_u8(&mut self) -> Result<u8, SqlDriverError> {
        self.next_u8_res()?
            .ok_or_else(|| SqlDriverError::sql("Unexpected end of TDS stream."))
    }

    fn read_fixed<const N: usize>(&mut self) -> Result<[u8; N], SqlDriverError> {
        if !self.src.ensure(N)? {
            return Err(SqlDriverError::sql("Truncated TDS token payload."));
        }
        let mut out = [0u8; N];
        out.copy_from_slice(&self.src.peek()[..N]);
        self.src.consume(N);
        Ok(out)
    }

    fn read_u16_le(&mut self) -> Result<u16, SqlDriverError> {
        Ok(u16::from_le_bytes(self.read_fixed::<2>()?))
    }

    fn read_i32_le(&mut self) -> Result<i32, SqlDriverError> {
        Ok(i32::from_le_bytes(self.read_fixed::<4>()?))
    }

    fn read_u32_le(&mut self) -> Result<u32, SqlDriverError> {
        Ok(u32::from_le_bytes(self.read_fixed::<4>()?))
    }

    fn read_u64_le(&mut self) -> Result<u64, SqlDriverError> {
        Ok(u64::from_le_bytes(self.read_fixed::<8>()?))
    }

    fn read_slice(&mut self, n: usize) -> Result<Vec<u8>, SqlDriverError> {
        if !self.src.ensure(n)? {
            return Err(SqlDriverError::sql("Truncated TDS token payload."));
        }
        let out = self.src.peek()[..n].to_vec();
        self.src.consume(n);
        Ok(out)
    }

    fn skip(&mut self, n: usize) -> Result<(), SqlDriverError> {
        if !self.src.ensure(n)? {
            return Err(SqlDriverError::sql("Truncated TDS token payload."));
        }
        self.src.consume(n);
        Ok(())
    }

    fn read_utf16le(&mut self, char_count: usize) -> Result<String, SqlDriverError> {
        let raw = self.read_slice(char_count * 2)?;
        let units: Vec<u16> = raw
            .as_chunks::<2>()
            .0
            .iter()
            .map(|c| u16::from_le_bytes(*c))
            .collect();
        Ok(String::from_utf16_lossy(&units))
    }

    fn read_b_varchar(&mut self) -> Result<String, SqlDriverError> {
        let len = self.read_u8()? as usize;
        self.read_utf16le(len)
    }

    fn read_us_varchar(&mut self) -> Result<String, SqlDriverError> {
        let len = self.read_u16_le()? as usize;
        self.read_utf16le(len)
    }

    fn parse_envchange(&mut self) -> Result<Option<EnvChange>, SqlDriverError> {
        let len = self.read_u16_le()? as usize;
        let payload = self.read_slice(len)?;
        if payload.is_empty() {
            return Ok(None);
        }
        let kind = payload[0];
        if kind == 4 {
            // PACKET_SIZE: B_VARCHAR new packet size (decimal ASCII digits in UTF-16LE).
            let chars = *payload.get(1).unwrap_or(&0) as usize;
            let byte_len = chars * 2;
            if 2 + byte_len <= payload.len() {
                let units: Vec<u16> = payload[2..2 + byte_len]
                    .as_chunks::<2>()
                    .0
                    .iter()
                    .map(|c| u16::from_le_bytes(*c))
                    .collect();
                if let Ok(sz) = String::from_utf16_lossy(&units).parse::<usize>() {
                    return Ok(Some(EnvChange::PacketSize(sz.clamp(512, 32_767))));
                }
            }
            return Ok(None);
        }
        if kind == 17 {
            // TXN_ENDED: clears active transaction descriptor.
            return Ok(Some(EnvChange::TxDescriptor(0)));
        }
        if kind == 20 {
            // ROUTING_CHANGE (MS-TDS §2.2.7.9): u16 len, u8 protocol (0=TCP), u16 port, B_VARCHAR host.
            if payload.len() >= 3 {
                let new_len = u16::from_le_bytes([payload[1], payload[2]]) as usize;
                if new_len >= 5 && 3 + new_len <= payload.len() {
                    let r = &payload[3..3 + new_len];
                    if r[0] == 0 {
                        let port = u16::from_le_bytes([r[1], r[2]]);
                        let chars = u16::from_le_bytes([r[3], r[4]]) as usize;
                        let byte_len = chars * 2;
                        if 5 + byte_len <= r.len() {
                            let units: Vec<u16> = r[5..5 + byte_len]
                                .as_chunks::<2>()
                                .0
                                .iter()
                                .map(|c| u16::from_le_bytes(*c))
                                .collect();
                            let host = String::from_utf16_lossy(&units);
                            return Ok(Some(EnvChange::Routing { host, port }));
                        }
                    }
                }
            }
            return Ok(None);
        }
        if matches!(kind, 8..=11) {
            let new_len = *payload.get(1).unwrap_or(&0) as usize;
            if new_len == 8 && payload.len() >= 10 {
                let mut b = [0u8; 8];
                b.copy_from_slice(&payload[2..10]);
                return Ok(Some(EnvChange::TxDescriptor(u64::from_le_bytes(b))));
            }
            if new_len == 0 {
                return Ok(Some(EnvChange::TxDescriptor(0)));
            }
        }
        Ok(None)
    }

    fn parse_error_or_info(&mut self) -> Result<MssqlServerError, SqlDriverError> {
        let len = self.read_u16_le()? as usize;
        let payload = self.read_slice(len)?;
        let mut sub = TokenCursor::new(&payload);
        let number = sub.read_i32_le()?;
        let _state = sub.read_u8()?;
        let _class = sub.read_u8()?;
        let message = sub.read_us_varchar()?;
        Ok(MssqlServerError { number, message })
    }

    fn parse_col_type_info(
        &mut self,
        type_id: u8,
    ) -> Result<(u32, u8, u8, [u8; 5]), SqlDriverError> {
        let mut max_len = 0u32;
        let mut precision = 0u8;
        let mut scale = 0u8;
        let mut collation = DEFAULT_COLLATION;

        match type_id {
            // Fixed-length types
            0x1F | 0x30 | 0x32 | 0x34 | 0x38 | 0x3A | 0x3B | 0x3C | 0x3D | 0x3E | 0x7A | 0x7F => {}
            // 1-byte length types
            0x24 | 0x26 | 0x68 | 0x6D | 0x6E | 0x6F => {
                max_len = u32::from(self.read_u8()?);
            }
            // Decimal / Numeric
            0x6A | 0x6C => {
                max_len = u32::from(self.read_u8()?);
                precision = self.read_u8()?;
                scale = self.read_u8()?;
            }
            // SQL_VARIANT (4-byte max length)
            0x62 => {
                max_len = self.read_u32_le()?;
            }
            // Date (no length)
            0x28 => {}
            // Time / DateTime2 / DateTimeOffset (1-byte scale)
            0x29..=0x2B => {
                scale = self.read_u8()?;
            }
            // 2-byte length binary types
            0xA5 | 0xAD => {
                max_len = u32::from(self.read_u16_le()?);
            }
            // 2-byte length char types + 5-byte collation
            0xA7 | 0xAF | 0xE7 | 0xEF => {
                max_len = u32::from(self.read_u16_le()?);
                let col_bytes = self.read_fixed::<5>()?;
                collation.copy_from_slice(&col_bytes);
            }
            // XML (schema flag byte)
            0xF1 => {
                let has_schema = self.read_u8()?;
                if has_schema != 0 {
                    let _ = self.read_b_varchar()?;
                    let _ = self.read_b_varchar()?;
                    let _ = self.read_us_varchar()?;
                }
                max_len = 0xFFFF;
            }
            // Legacy Text / NText / Image
            0x22 | 0x23 | 0x63 => {
                max_len = self.read_u32_le()?;
                if type_id != 0x22 {
                    let col_bytes = self.read_fixed::<5>()?;
                    collation.copy_from_slice(&col_bytes);
                }
                let num_parts = self.read_u8()?;
                for _ in 0..num_parts {
                    let _ = self.read_us_varchar()?;
                }
            }
            other => {
                return Err(SqlDriverError::sql(format!(
                    "Unsupported SQL Server column type 0x{other:02x}."
                )));
            }
        }
        Ok((max_len, precision, scale, collation))
    }

    fn skip_return_value(&mut self) -> Result<(), SqlDriverError> {
        let _ordinal = self.read_u16_le()?;
        let _param_name = self.read_b_varchar()?;
        let _status = self.read_u8()?;
        let _user_type = self.read_u32_le()?;
        let _flags = self.read_u16_le()?;
        let type_id = self.read_u8()?;
        let (max_len, precision, scale, collation) = self.parse_col_type_info(type_id)?;
        let meta = MssqlColMeta {
            name: String::new(),
            type_id,
            max_len,
            scale,
            collation,
            grid_type: tds_grid_type(type_id, max_len, precision, scale),
        };
        let _ = self.read_cell(&meta)?;
        Ok(())
    }

    fn parse_colmetadata(&mut self) -> Result<Vec<MssqlColMeta>, SqlDriverError> {
        let count = self.read_u16_le()?;
        if count == 0xFFFF {
            return Ok(Vec::new());
        }
        let mut cols = Vec::with_capacity(count as usize);
        for idx in 0..count {
            let _user_type = self.read_u32_le()?;
            let _flags = self.read_u16_le()?;
            let type_id = self.read_u8()?;
            let (max_len, precision, scale, collation) = self.parse_col_type_info(type_id)?;

            let raw_name = self.read_b_varchar()?;
            let name = if raw_name.is_empty() {
                format!("column{}", idx + 1)
            } else {
                raw_name
            };
            let grid_type = tds_grid_type(type_id, max_len, precision, scale);
            cols.push(MssqlColMeta {
                name,
                type_id,
                max_len,
                scale,
                collation,
                grid_type,
            });
        }
        Ok(cols)
    }

    fn parse_row(
        &mut self,
        cols: &[MssqlColMeta],
        nbc: bool,
    ) -> Result<Vec<Value>, SqlDriverError> {
        let null_bitmap = if nbc {
            self.read_slice(cols.len().div_ceil(8))?.to_vec()
        } else {
            Vec::new()
        };
        let mut vals = Vec::with_capacity(cols.len());
        for (idx, col) in cols.iter().enumerate() {
            if nbc && (null_bitmap[idx / 8] & (1 << (idx % 8))) != 0 {
                vals.push(Value::Null);
                continue;
            }
            vals.push(self.read_cell(col)?);
        }
        Ok(vals)
    }

    fn read_plp(&mut self) -> Result<Option<Vec<u8>>, SqlDriverError> {
        let total = self.read_u64_le()?;
        if total == 0xFFFF_FFFF_FFFF_FFFF {
            return Ok(None);
        }
        let mut out = Vec::new();
        loop {
            let chunk_len = self.read_u32_le()? as usize;
            if chunk_len == 0 {
                break;
            }
            out.extend_from_slice(&self.read_slice(chunk_len)?);
        }
        Ok(Some(out))
    }

    fn read_cell(&mut self, col: &MssqlColMeta) -> Result<Value, SqlDriverError> {
        match col.type_id {
            // Fixed ints / bit / float / money
            0x30 => Ok(json!(u64::from(self.read_u8()?))),
            0x32 => Ok(Value::Bool(self.read_u8()? != 0)),
            0x34 => {
                let s = self.read_slice(2)?;
                Ok(json!(i16::from_le_bytes([s[0], s[1]])))
            }
            0x38 => Ok(json!(self.read_i32_le()?)),
            0x7F => {
                let s = self.read_slice(8)?;
                Ok(Value::String(
                    i64::from_le_bytes([s[0], s[1], s[2], s[3], s[4], s[5], s[6], s[7]])
                        .to_string(),
                ))
            }
            0x3B => {
                let s = self.read_slice(4)?;
                let f = f32::from_le_bytes([s[0], s[1], s[2], s[3]]);
                Ok(Number::from_f64(f64::from(f))
                    .map(Value::Number)
                    .unwrap_or(Value::Null))
            }
            0x3E => {
                let s = self.read_slice(8)?;
                let f = f64::from_le_bytes([s[0], s[1], s[2], s[3], s[4], s[5], s[6], s[7]]);
                Ok(Number::from_f64(f)
                    .map(Value::Number)
                    .unwrap_or(Value::Null))
            }
            0x7A => {
                let v = i64::from(self.read_i32_le()?);
                Ok(Value::String(format_scaled_i128(i128::from(v), 4)))
            }
            0x3C => {
                let hi = self.read_i32_le()?;
                let lo = self.read_u32_le()?;
                let v = (i64::from(hi) << 32) | i64::from(lo);
                Ok(Value::String(format_scaled_i128(i128::from(v), 4)))
            }
            0x3A => {
                let days = i64::from(self.read_u16_le()?);
                let mins = i64::from(self.read_u16_le()?);
                Ok(Value::String(format_mssql_datetime(days, mins * 60_000)))
            }
            0x3D => {
                let days = i64::from(self.read_i32_le()?);
                let ticks = i64::from(self.read_u32_le()?);
                let ms = (ticks * 1000 + 150) / 300;
                Ok(Value::String(format_mssql_datetime(days, ms)))
            }
            // Nullable IntN
            0x26 => match self.read_u8()? {
                0 => Ok(Value::Null),
                1 => Ok(json!(u64::from(self.read_u8()?))),
                2 => {
                    let s = self.read_slice(2)?;
                    Ok(json!(i16::from_le_bytes([s[0], s[1]])))
                }
                4 => Ok(json!(self.read_i32_le()?)),
                8 => {
                    let s = self.read_slice(8)?;
                    Ok(Value::String(
                        i64::from_le_bytes([s[0], s[1], s[2], s[3], s[4], s[5], s[6], s[7]])
                            .to_string(),
                    ))
                }
                n => {
                    self.skip(n as usize)?;
                    Ok(Value::Null)
                }
            },
            // Nullable BitN
            0x68 => match self.read_u8()? {
                0 => Ok(Value::Null),
                _ => Ok(Value::Bool(self.read_u8()? != 0)),
            },
            // Nullable FloatN
            0x6D => match self.read_u8()? {
                0 => Ok(Value::Null),
                4 => {
                    let s = self.read_slice(4)?;
                    let f = f32::from_le_bytes([s[0], s[1], s[2], s[3]]);
                    Ok(Number::from_f64(f64::from(f))
                        .map(Value::Number)
                        .unwrap_or(Value::Null))
                }
                8 => {
                    let s = self.read_slice(8)?;
                    let f = f64::from_le_bytes([s[0], s[1], s[2], s[3], s[4], s[5], s[6], s[7]]);
                    Ok(Number::from_f64(f)
                        .map(Value::Number)
                        .unwrap_or(Value::Null))
                }
                n => {
                    self.skip(n as usize)?;
                    Ok(Value::Null)
                }
            },
            // Nullable MoneyN
            0x6E => match self.read_u8()? {
                0 => Ok(Value::Null),
                4 => {
                    let v = i64::from(self.read_i32_le()?);
                    Ok(Value::String(format_scaled_i128(i128::from(v), 4)))
                }
                8 => {
                    let hi = self.read_i32_le()?;
                    let lo = self.read_u32_le()?;
                    let v = (i64::from(hi) << 32) | i64::from(lo);
                    Ok(Value::String(format_scaled_i128(i128::from(v), 4)))
                }
                n => {
                    self.skip(n as usize)?;
                    Ok(Value::Null)
                }
            },
            // Nullable DateTimeN
            0x6F => match self.read_u8()? {
                0 => Ok(Value::Null),
                4 => {
                    let days = i64::from(self.read_u16_le()?);
                    let mins = i64::from(self.read_u16_le()?);
                    Ok(Value::String(format_mssql_datetime(days, mins * 60_000)))
                }
                8 => {
                    let days = i64::from(self.read_i32_le()?);
                    let ticks = i64::from(self.read_u32_le()?);
                    let ms = (ticks * 1000 + 150) / 300;
                    Ok(Value::String(format_mssql_datetime(days, ms)))
                }
                n => {
                    self.skip(n as usize)?;
                    Ok(Value::Null)
                }
            },
            // NULL type
            0x1F => Ok(Value::Null),
            // DecimalN / NumericN
            0x6A | 0x6C => {
                let len = self.read_u8()? as usize;
                if len == 0 {
                    return Ok(Value::Null);
                }
                let raw = self.read_slice(len)?;
                let positive = raw[0] != 0;
                let mut mag = 0u128;
                for (i, &b) in raw[1..].iter().enumerate().take(16) {
                    mag |= u128::from(b) << (i * 8);
                }
                Ok(Value::String(format_u128_decimal(positive, mag, col.scale)))
            }
            // SQL_VARIANT
            0x62 => self.read_sql_variant(),
            // GUID
            0x24 => {
                let len = self.read_u8()? as usize;
                if len == 0 {
                    return Ok(Value::Null);
                }
                let g = self.read_slice(len)?;
                if g.len() == 16 {
                    let d1 = u32::from_le_bytes([g[0], g[1], g[2], g[3]]);
                    let d2 = u16::from_le_bytes([g[4], g[5]]);
                    let d3 = u16::from_le_bytes([g[6], g[7]]);
                    Ok(Value::String(format!(
                        "{d1:08x}-{d2:04x}-{d3:04x}-{:02x}{:02x}-{:02x}{:02x}{:02x}{:02x}{:02x}{:02x}",
                        g[8], g[9], g[10], g[11], g[12], g[13], g[14], g[15]
                    )))
                } else {
                    Ok(Value::String(base64_encode(&g)))
                }
            }
            // Date / Time / DateTime2 / DateTimeOffset
            0x28 => {
                let len = self.read_u8()? as usize;
                if len == 0 {
                    return Ok(Value::Null);
                }
                if len < 3 {
                    return Err(SqlDriverError::sql(format!(
                        "Malformed TDS DATE payload length ({len})."
                    )));
                }
                let b = self.read_slice(len)?;
                let days = i64::from(b[0]) | (i64::from(b[1]) << 8) | (i64::from(b[2]) << 16);
                let (y, m, d) = civil_from_days_since_0001(days);
                Ok(Value::String(format!("{y:04}-{m:02}-{d:02}")))
            }
            0x29 => {
                let len = self.read_u8()? as usize;
                if len == 0 {
                    return Ok(Value::Null);
                }
                let b = self.read_slice(len)?;
                Ok(Value::String(format_tds_time(&b, col.scale)))
            }
            0x2A => {
                let len = self.read_u8()? as usize;
                if len < 3 {
                    if len > 0 {
                        self.skip(len)?;
                    }
                    return Ok(Value::Null);
                }
                let b = self.read_slice(len)?;
                let t_len = len - 3;
                let days = i64::from(b[t_len])
                    | (i64::from(b[t_len + 1]) << 8)
                    | (i64::from(b[t_len + 2]) << 16);
                let (y, m, d) = civil_from_days_since_0001(days);
                let time = format_tds_time(&b[..t_len], col.scale);
                Ok(Value::String(format!("{y:04}-{m:02}-{d:02} {time}")))
            }
            0x2B => {
                let len = self.read_u8()? as usize;
                if len < 5 {
                    if len > 0 {
                        self.skip(len)?;
                    }
                    return Ok(Value::Null);
                }
                let b = self.read_slice(len)?;
                let t_len = len - 5;
                let utc_days = i64::from(b[t_len])
                    | (i64::from(b[t_len + 1]) << 8)
                    | (i64::from(b[t_len + 2]) << 16);
                let offset_min = i16::from_le_bytes([b[t_len + 3], b[t_len + 4]]);
                // TDS transmits DATETIMEOFFSET date/time in UTC; shift by offset_min to local wall time.
                let mut ticks = 0i128;
                for (i, &byte) in b[..t_len].iter().enumerate().take(8) {
                    ticks |= i128::from(byte) << (i * 8);
                }
                let scale_pow = 10_i128.pow(u32::from(col.scale.min(7)));
                let ticks_per_min = 60 * scale_pow;
                let ticks_per_day = 86_400 * scale_pow;
                let shifted_ticks = ticks + i128::from(offset_min) * ticks_per_min;
                let day_delta = shifted_ticks.div_euclid(ticks_per_day) as i64;
                let local_ticks = shifted_ticks.rem_euclid(ticks_per_day) as u64;
                let (y, m, d) = civil_from_days_since_0001(utc_days + day_delta);
                let time = format_tds_time(&local_ticks.to_le_bytes(), col.scale);
                let sign = if offset_min < 0 { '-' } else { '+' };
                let abs = offset_min.unsigned_abs();
                Ok(Value::String(format!(
                    "{y:04}-{m:02}-{d:02}T{time}{sign}{:02}:{:02}",
                    abs / 60,
                    abs % 60
                )))
            }
            // Unicode strings (NVarchar / NChar / XML)
            0xE7 | 0xEF | 0xF1 => {
                let bytes = if col.max_len == 0xFFFF {
                    match self.read_plp()? {
                        None => return Ok(Value::Null),
                        Some(b) => b,
                    }
                } else {
                    let len = self.read_u16_le()?;
                    if len == 0xFFFF {
                        return Ok(Value::Null);
                    }
                    self.read_slice(len as usize)?.to_vec()
                };
                let units: Vec<u16> = bytes
                    .as_chunks::<2>()
                    .0
                    .iter()
                    .map(|c| u16::from_le_bytes(*c))
                    .collect();
                Ok(Value::String(String::from_utf16_lossy(&units)))
            }
            // Non-Unicode strings (VarChar / Char): UTF-8 when fUTF8 collation flag is set, else CP1252.
            0xA7 | 0xAF => {
                let bytes = if col.max_len == 0xFFFF {
                    match self.read_plp()? {
                        None => return Ok(Value::Null),
                        Some(b) => b,
                    }
                } else {
                    let len = self.read_u16_le()?;
                    if len == 0xFFFF {
                        return Ok(Value::Null);
                    }
                    self.read_slice(len as usize)?.to_vec()
                };
                Ok(Value::String(decode_tds_varchar(&bytes, &col.collation)))
            }
            // Binary (VarBinary / Binary)
            0xA5 | 0xAD => {
                let bytes = if col.max_len == 0xFFFF {
                    match self.read_plp()? {
                        None => return Ok(Value::Null),
                        Some(b) => b,
                    }
                } else {
                    let len = self.read_u16_le()?;
                    if len == 0xFFFF {
                        return Ok(Value::Null);
                    }
                    self.read_slice(len as usize)?.to_vec()
                };
                Ok(Value::String(base64_encode(&bytes)))
            }
            // Legacy Text / NText / Image
            0x22 | 0x23 | 0x63 => {
                let ptr_len = self.read_u8()? as usize;
                if ptr_len == 0 {
                    return Ok(Value::Null);
                }
                self.skip(ptr_len + 8)?; // textptr + timestamp
                let data_len = self.read_u32_le()? as usize;
                let raw = self.read_slice(data_len)?;
                if col.type_id == 0x22 {
                    Ok(Value::String(base64_encode(&raw)))
                } else if col.type_id == 0x63 {
                    let units: Vec<u16> = raw
                        .as_chunks::<2>()
                        .0
                        .iter()
                        .map(|c| u16::from_le_bytes(*c))
                        .collect();
                    Ok(Value::String(String::from_utf16_lossy(&units)))
                } else {
                    Ok(Value::String(decode_tds_varchar(&raw, &col.collation)))
                }
            }
            other => Err(SqlDriverError::sql(format!(
                "Unsupported SQL Server cell type 0x{other:02x}."
            ))),
        }
    }

    fn read_sql_variant(&mut self) -> Result<Value, SqlDriverError> {
        let total_len = self.read_u32_le()? as usize;
        if total_len == 0 {
            return Ok(Value::Null);
        }
        let body = self.read_slice(total_len)?;
        let mut sub = TokenCursor::new(&body);
        let base_type = sub.read_u8()?;
        let prop_bytes = sub.read_u8()? as usize;
        let props = sub.read_slice(prop_bytes)?;
        let value_bytes = sub.read_rest();

        let mut collation = DEFAULT_COLLATION;
        let mut scale = 0u8;
        match base_type {
            0x30 => Ok(value_bytes
                .first()
                .map(|&b| json!(b))
                .unwrap_or(Value::Null)),
            0x32 => Ok(value_bytes
                .first()
                .map(|&b| Value::Bool(b != 0))
                .unwrap_or(Value::Null)),
            0x34 => {
                if value_bytes.len() < 2 {
                    return Ok(Value::Null);
                }
                Ok(json!(i16::from_le_bytes([value_bytes[0], value_bytes[1]])))
            }
            0x38 => {
                if value_bytes.len() < 4 {
                    return Ok(Value::Null);
                }
                Ok(json!(i32::from_le_bytes([
                    value_bytes[0],
                    value_bytes[1],
                    value_bytes[2],
                    value_bytes[3]
                ])))
            }
            0x7F => {
                if value_bytes.len() < 8 {
                    return Ok(Value::Null);
                }
                let mut b = [0u8; 8];
                b.copy_from_slice(&value_bytes[..8]);
                Ok(Value::String(i64::from_le_bytes(b).to_string()))
            }
            0x3B => {
                if value_bytes.len() < 4 {
                    return Ok(Value::Null);
                }
                let f = f32::from_le_bytes([
                    value_bytes[0],
                    value_bytes[1],
                    value_bytes[2],
                    value_bytes[3],
                ]);
                Ok(Number::from_f64(f64::from(f))
                    .map(Value::Number)
                    .unwrap_or(Value::Null))
            }
            0x3E => {
                if value_bytes.len() < 8 {
                    return Ok(Value::Null);
                }
                let mut b = [0u8; 8];
                b.copy_from_slice(&value_bytes[..8]);
                let f = f64::from_le_bytes(b);
                Ok(Number::from_f64(f)
                    .map(Value::Number)
                    .unwrap_or(Value::Null))
            }
            0x6A | 0x6C => {
                if props.len() >= 2 {
                    scale = props[1];
                }
                if value_bytes.is_empty() {
                    return Ok(Value::Null);
                }
                let positive = value_bytes[0] != 0;
                let mut mag = 0u128;
                for (i, &b) in value_bytes[1..].iter().enumerate().take(16) {
                    mag |= u128::from(b) << (i * 8);
                }
                Ok(Value::String(format_u128_decimal(positive, mag, scale)))
            }
            0xE7 | 0xEF => {
                let units: Vec<u16> = value_bytes
                    .as_chunks::<2>()
                    .0
                    .iter()
                    .map(|c| u16::from_le_bytes(*c))
                    .collect();
                Ok(Value::String(String::from_utf16_lossy(&units)))
            }
            0xA7 | 0xAF => {
                if props.len() >= 5 {
                    collation.copy_from_slice(&props[..5]);
                }
                Ok(Value::String(decode_tds_varchar(&value_bytes, &collation)))
            }
            0xA5 | 0xAD => Ok(Value::String(base64_encode(&value_bytes))),
            _ => {
                let mut wrapped = Vec::with_capacity(1 + value_bytes.len());
                wrapped.push(value_bytes.len().min(255) as u8);
                wrapped.extend_from_slice(&value_bytes);
                let mut inner = TokenCursor::new(&wrapped);
                let meta = MssqlColMeta {
                    name: String::new(),
                    type_id: base_type,
                    max_len: value_bytes.len() as u32,
                    scale: props.first().copied().unwrap_or(0),
                    collation,
                    grid_type: tds_grid_type(base_type, value_bytes.len() as u32, 0, scale),
                };
                inner
                    .read_cell(&meta)
                    .or_else(|_| Ok(Value::String(base64_encode(&value_bytes))))
            }
        }
    }
}

fn decode_tds_varchar(bytes: &[u8], collation: &[u8; 5]) -> String {
    // MS-TDS collation flags: bit 26 (0x0400_0000) in the first 4 bytes is fUTF8.
    let lcid_flags = u32::from_le_bytes([collation[0], collation[1], collation[2], collation[3]]);
    if (lcid_flags & (1 << 26)) != 0 {
        return String::from_utf8_lossy(bytes).into_owned();
    }
    decode_cp1252(bytes)
}

fn decode_cp1252(bytes: &[u8]) -> String {
    const HIGH: [char; 32] = [
        '\u{20AC}', '\u{FFFD}', '\u{201A}', '\u{0192}', '\u{201E}', '\u{2026}', '\u{2020}',
        '\u{2021}', '\u{02C6}', '\u{2030}', '\u{0160}', '\u{2039}', '\u{0152}', '\u{FFFD}',
        '\u{017D}', '\u{FFFD}', '\u{FFFD}', '\u{2018}', '\u{2019}', '\u{201C}', '\u{201D}',
        '\u{2022}', '\u{2013}', '\u{2014}', '\u{02DC}', '\u{2122}', '\u{0161}', '\u{203A}',
        '\u{0153}', '\u{FFFD}', '\u{017E}', '\u{0178}',
    ];
    let mut out = String::with_capacity(bytes.len());
    for &b in bytes {
        match b {
            0x00..=0x7F => out.push(b as char),
            0x80..=0x9F => out.push(HIGH[(b - 0x80) as usize]),
            0xA0..=0xFF => out.push(char::from(b)),
        }
    }
    out
}

pub fn tds_grid_type(type_id: u8, max_len: u32, precision: u8, scale: u8) -> String {
    match type_id {
        0x30 => "UTINYINT".into(),
        0x34 => "SMALLINT".into(),
        0x38 => "INTEGER".into(),
        0x7F => "BIGINT".into(),
        0x26 => match max_len {
            1 => "UTINYINT".into(),
            2 => "SMALLINT".into(),
            4 => "INTEGER".into(),
            8 => "BIGINT".into(),
            _ => "INTEGER".into(),
        },
        0x32 | 0x68 => "BOOLEAN".into(),
        0x3B => "REAL".into(),
        0x3E => "DOUBLE".into(),
        0x6D => {
            if max_len == 4 {
                "REAL".into()
            } else {
                "DOUBLE".into()
            }
        }
        0x3C => "DECIMAL(19,4)".into(),
        0x7A => "DECIMAL(10,4)".into(),
        0x6E => {
            if max_len == 4 {
                "DECIMAL(10,4)".into()
            } else {
                "DECIMAL(19,4)".into()
            }
        }
        0x6A | 0x6C => {
            if precision > 0 {
                format!("DECIMAL({precision},{scale})")
            } else {
                "DECIMAL".into()
            }
        }
        0xA7 | 0xE7 | 0x23 | 0x63 => "VARCHAR".into(),
        0xAF | 0xEF => "CHAR".into(),
        0x28 => "DATE".into(),
        0x29 => "TIME".into(),
        0x2A | 0x3A | 0x3D | 0x6F => "TIMESTAMP".into(),
        0x2B => "TIMESTAMP WITH TIME ZONE".into(),
        0x24 => "UUID".into(),
        0xA5 | 0xAD | 0x22 => "BLOB".into(),
        0xF1 => "XML".into(),
        _ => "VARCHAR".into(),
    }
}

fn format_u128_decimal(positive: bool, mag: u128, scale: u8) -> String {
    let digits = mag.to_string();
    let s = usize::from(scale);
    let body = if s == 0 {
        digits
    } else if digits.len() <= s {
        format!("0.{}{digits}", "0".repeat(s - digits.len()))
    } else {
        let split = digits.len() - s;
        format!("{}.{}", &digits[..split], &digits[split..])
    };
    if !positive && mag != 0 {
        format!("-{body}")
    } else {
        body
    }
}

fn format_scaled_i128(val: i128, scale: u8) -> String {
    format_u128_decimal(val >= 0, val.unsigned_abs(), scale)
}

fn format_tds_time(raw: &[u8], scale: u8) -> String {
    let mut ticks = 0u64;
    for (i, &b) in raw.iter().enumerate().take(8) {
        ticks |= u64::from(b) << (i * 8);
    }
    let scale_pow = 10_u64.pow(u32::from(scale.min(7)));
    let total_secs = ticks / scale_pow;
    let frac = ticks % scale_pow;
    let hh = total_secs / 3600;
    let mm = (total_secs % 3600) / 60;
    let ss = total_secs % 60;
    let ms = (frac * 1000) / scale_pow;
    format!("{hh:02}:{mm:02}:{ss:02}.{ms:03}")
}

/// Converts days since 1900-01-01 + milliseconds since midnight into `YYYY-MM-DD HH:MM:SS.mmm`.
fn format_mssql_datetime(days_since_1900: i64, ms_since_midnight: i64) -> String {
    // 1900-01-01 is day 693595 from 0001-01-01 (proleptic Gregorian).
    let (y, m, d) = civil_from_days_since_0001(693_595 + days_since_1900);
    let total_secs = ms_since_midnight.max(0) / 1000;
    let ms = ms_since_midnight.max(0) % 1000;
    let hh = (total_secs / 3600) % 24;
    let mm = (total_secs % 3600) / 60;
    let ss = total_secs % 60;
    format!("{y:04}-{m:02}-{d:02} {hh:02}:{mm:02}:{ss:02}.{ms:03}")
}

/// Howard Hinnant's civil-from-days algorithm anchored at 0001-01-01 = 0.
fn civil_from_days_since_0001(days: i64) -> (i64, i64, i64) {
    // Shift from 0001-01-01 to 1970-01-01 (719162 days), then standard Hinnant formula.
    let z = days - 719_162 + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = if m <= 2 { y + 1 } else { y };
    (year, m, d)
}

fn classify_io_error(err: &io::Error) -> SqlDriverError {
    if matches!(
        err.kind(),
        io::ErrorKind::TimedOut | io::ErrorKind::WouldBlock
    ) {
        let mut e = SqlDriverError::connect("tcp", "unreachable", err.to_string());
        e.timed_out = true;
        return e;
    }
    if matches!(
        err.kind(),
        io::ErrorKind::ConnectionRefused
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

#[cfg(test)]
pub(crate) mod tests {
    use std::net::TcpListener;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::thread;

    use super::*;

    fn push_b_varchar(buf: &mut Vec<u8>, s: &str) {
        let u = encode_utf16le(s);
        buf.push((u.len() / 2) as u8);
        buf.extend_from_slice(&u);
    }

    fn push_us_varchar(buf: &mut Vec<u8>, s: &str) {
        let u = encode_utf16le(s);
        buf.extend_from_slice(&((u.len() / 2) as u16).to_le_bytes());
        buf.extend_from_slice(&u);
    }

    fn tok_done(status: u16, count: u64) -> Vec<u8> {
        let mut p = vec![TOK_DONE];
        p.extend_from_slice(&status.to_le_bytes());
        p.extend_from_slice(&0_u16.to_le_bytes());
        p.extend_from_slice(&count.to_le_bytes());
        p
    }

    fn tok_error(number: i32, msg: &str) -> Vec<u8> {
        let mut inner = Vec::new();
        inner.extend_from_slice(&number.to_le_bytes());
        inner.push(1);
        inner.push(16);
        push_us_varchar(&mut inner, msg);
        push_b_varchar(&mut inner, "mock");
        push_b_varchar(&mut inner, "");
        inner.extend_from_slice(&1_u32.to_le_bytes());
        let mut p = vec![TOK_ERROR];
        p.extend_from_slice(&(inner.len() as u16).to_le_bytes());
        p.extend_from_slice(&inner);
        p
    }

    fn tok_loginack() -> Vec<u8> {
        let mut inner = vec![0x01];
        inner.extend_from_slice(&0x7400_0004_u32.to_be_bytes());
        push_b_varchar(&mut inner, "MockSQL");
        inner.extend_from_slice(&[16, 0, 0, 0]);
        let mut p = vec![TOK_LOGINACK];
        p.extend_from_slice(&(inner.len() as u16).to_le_bytes());
        p.extend_from_slice(&inner);
        p
    }

    fn tok_colmeta_nvarchar(names: &[&str]) -> Vec<u8> {
        let mut p = vec![TOK_COLMETADATA];
        p.extend_from_slice(&(names.len() as u16).to_le_bytes());
        for name in names {
            p.extend_from_slice(&0_u32.to_le_bytes());
            p.extend_from_slice(&0_u16.to_le_bytes());
            p.push(0xE7);
            p.extend_from_slice(&400_u16.to_le_bytes());
            p.extend_from_slice(&DEFAULT_COLLATION);
            push_b_varchar(&mut p, name);
        }
        p
    }

    fn tok_row_nvarchar(vals: &[Option<&str>]) -> Vec<u8> {
        let mut p = vec![TOK_ROW];
        for v in vals {
            match v {
                None => p.extend_from_slice(&0xFFFF_u16.to_le_bytes()),
                Some(s) => {
                    let u = encode_utf16le(s);
                    p.extend_from_slice(&(u.len() as u16).to_le_bytes());
                    p.extend_from_slice(&u);
                }
            }
        }
        p
    }

    fn decode_login7_password(pkt: &[u8]) -> String {
        if pkt.len() < 48 {
            return String::new();
        }
        let pw_off = u16::from_le_bytes([pkt[44], pkt[45]]) as usize;
        let pw_len = u16::from_le_bytes([pkt[46], pkt[47]]) as usize;
        let raw = pkt.get(pw_off..pw_off + pw_len * 2).unwrap_or(&[]);
        let plain: Vec<u8> = raw.iter().map(|b| (b ^ 0xA5).rotate_right(4)).collect();
        let units: Vec<u16> = plain
            .as_chunks::<2>()
            .0
            .iter()
            .map(|c| u16::from_le_bytes(*c))
            .collect();
        String::from_utf16_lossy(&units)
    }

    fn decode_utf16le_lossy(raw: &[u8]) -> String {
        let units: Vec<u16> = raw
            .as_chunks::<2>()
            .0
            .iter()
            .map(|c| u16::from_le_bytes(*c))
            .collect();
        String::from_utf16_lossy(&units)
    }

    fn handle_mock_mssql_conn(mut stream: TcpStream, expected_pw: String) {
        let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
        let _ = stream.set_write_timeout(Some(Duration::from_secs(5)));
        let mut pid = 1u8;

        // 1. PRELOGIN -> reply ENCRYPT_NOT_SUP so prefer falls back and require refuses.
        let Ok((PKT_PRELOGIN, _)) = read_tds_message_raw(&mut stream) else {
            return;
        };
        let pre_resp = build_prelogin_packet(ENCRYPT_NOT_SUP);
        if write_tds_message(
            &mut stream,
            PKT_TABULAR_RESULT,
            &pre_resp,
            &mut pid,
            TDS_PACKET_SIZE,
        )
        .is_err()
        {
            return;
        }

        // 2. LOGIN7
        let Ok((PKT_TDS7_LOGIN, login_body)) = read_tds_message_raw(&mut stream) else {
            return;
        };
        let got_pw = decode_login7_password(&login_body);
        if got_pw != expected_pw {
            let mut resp = tok_error(18456, "Login failed for user.");
            resp.extend_from_slice(&tok_done(0x0002, 0));
            let _ = write_tds_message(
                &mut stream,
                PKT_TABULAR_RESULT,
                &resp,
                &mut pid,
                TDS_PACKET_SIZE,
            );
            return;
        }
        let mut ack = tok_loginack();
        ack.extend_from_slice(&tok_done(0x0000, 0));
        if write_tds_message(
            &mut stream,
            PKT_TABULAR_RESULT,
            &ack,
            &mut pid,
            TDS_PACKET_SIZE,
        )
        .is_err()
        {
            return;
        }

        let mut showplan = false;
        while let Ok((pkt_type, body)) = read_tds_message_raw(&mut stream) {
            if pkt_type == PKT_ATTENTION {
                let _ = write_tds_message(
                    &mut stream,
                    PKT_TABULAR_RESULT,
                    &tok_done(0x0020, 0),
                    &mut pid,
                    TDS_PACKET_SIZE,
                );
                continue;
            }
            let text = if body.len() > 22 {
                decode_utf16le_lossy(&body[22..])
            } else {
                String::new()
            };
            let upper = text.to_ascii_uppercase();
            let mut resp = Vec::new();
            if upper.contains("SET SHOWPLAN_ALL ON") {
                showplan = true;
                resp.extend_from_slice(&tok_done(0, 0));
            } else if upper.contains("SET SHOWPLAN_ALL OFF") {
                showplan = false;
                resp.extend_from_slice(&tok_done(0, 0));
            } else if upper.contains("SET LOCK_TIMEOUT")
                || upper.contains("BEGIN TRANSACTION")
                || upper.trim() == "COMMIT"
                || upper.contains("ROLLBACK")
            {
                resp.extend_from_slice(&tok_done(0, 0));
            } else if showplan {
                resp.extend_from_slice(&tok_colmeta_nvarchar(&["StmtText", "EstimateRows"]));
                resp.extend_from_slice(&tok_row_nvarchar(&[
                    Some("DELETE FROM dbo.orders"),
                    Some("64.4"),
                ]));
                resp.extend_from_slice(&tok_done(0x0010, 1));
            } else if upper.contains("SERVERPROPERTY") {
                resp.extend_from_slice(&tok_colmeta_nvarchar(&["v", "e"]));
                resp.extend_from_slice(&tok_row_nvarchar(&[Some("16.0.4150.1"), Some("3")]));
                resp.extend_from_slice(&tok_done(0x0010, 1));
            } else if upper.contains("FROM SYS.SCHEMAS") {
                resp.extend_from_slice(&tok_colmeta_nvarchar(&["name", "objects"]));
                resp.extend_from_slice(&tok_row_nvarchar(&[Some("dbo"), Some("2")]));
                resp.extend_from_slice(&tok_done(0x0010, 1));
            } else if upper.contains("FROM INFORMATION_SCHEMA.COLUMNS") {
                resp.extend_from_slice(&tok_colmeta_nvarchar(&[
                    "name", "type", "len", "prec", "scale", "nullable", "dflt",
                ]));
                resp.extend_from_slice(&tok_row_nvarchar(&[
                    Some("id"),
                    Some("int"),
                    None,
                    Some("10"),
                    Some("0"),
                    Some("NO"),
                    None,
                ]));
                resp.extend_from_slice(&tok_row_nvarchar(&[
                    Some("status"),
                    Some("nvarchar"),
                    Some("64"),
                    None,
                    None,
                    Some("YES"),
                    None,
                ]));
                resp.extend_from_slice(&tok_done(0x0010, 2));
            } else if upper.contains("FROM SYS.FOREIGN_KEY_COLUMNS") {
                resp.extend_from_slice(&tok_colmeta_nvarchar(&[
                    "col",
                    "ref_schema",
                    "ref_table",
                    "ref_column",
                ]));
                resp.extend_from_slice(&tok_done(0x0010, 0));
            } else if upper.contains("FROM SYS.INDEXES") {
                resp.extend_from_slice(&tok_colmeta_nvarchar(&[
                    "name",
                    "col",
                    "is_unique",
                    "is_primary",
                ]));
                resp.extend_from_slice(&tok_row_nvarchar(&[
                    Some("PK_orders"),
                    Some("id"),
                    Some("1"),
                    Some("1"),
                ]));
                resp.extend_from_slice(&tok_done(0x0010, 1));
            } else if upper.contains("SYS.ALLOCATION_UNITS") {
                resp.extend_from_slice(&tok_colmeta_nvarchar(&["est_rows", "size"]));
                resp.extend_from_slice(&tok_row_nvarchar(&[Some("12"), Some("16384")]));
                resp.extend_from_slice(&tok_done(0x0010, 1));
            } else if upper.contains("@@ROWCOUNT") {
                if text.contains("lock_wait") {
                    resp.extend_from_slice(&tok_error(
                        1222,
                        "Lock request time out period exceeded.",
                    ));
                    resp.extend_from_slice(&tok_done(0x0002, 0));
                } else if text.contains("stale") {
                    resp.extend_from_slice(&tok_colmeta_nvarchar(&["touched"]));
                    resp.extend_from_slice(&tok_row_nvarchar(&[Some("0")]));
                    resp.extend_from_slice(&tok_done(0x0010, 1));
                } else {
                    resp.extend_from_slice(&tok_colmeta_nvarchar(&["touched"]));
                    resp.extend_from_slice(&tok_row_nvarchar(&[Some("1")]));
                    resp.extend_from_slice(&tok_done(0x0010, 1));
                }
            } else {
                // Typed row: Int (42), Decimal(10,2) (199.50), Bit (true)
                let mut colmeta = vec![TOK_COLMETADATA];
                colmeta.extend_from_slice(&3_u16.to_le_bytes());
                // id: IntN(4)
                colmeta.extend_from_slice(&0_u32.to_le_bytes());
                colmeta.extend_from_slice(&0_u16.to_le_bytes());
                colmeta.push(0x26);
                colmeta.push(4);
                push_b_varchar(&mut colmeta, "id");
                // amount: DecimalN(10,2)
                colmeta.extend_from_slice(&0_u32.to_le_bytes());
                colmeta.extend_from_slice(&0_u16.to_le_bytes());
                colmeta.push(0x6A);
                colmeta.push(9);
                colmeta.push(10);
                colmeta.push(2);
                push_b_varchar(&mut colmeta, "amount");
                // paid: BitN(1)
                colmeta.extend_from_slice(&0_u32.to_le_bytes());
                colmeta.extend_from_slice(&0_u16.to_le_bytes());
                colmeta.push(0x68);
                colmeta.push(1);
                push_b_varchar(&mut colmeta, "paid");

                let mut row = vec![TOK_ROW];
                row.push(4);
                row.extend_from_slice(&42_i32.to_le_bytes());
                row.push(5); // sign + 4 bytes
                row.push(1); // positive
                row.extend_from_slice(&19950_u32.to_le_bytes());
                row.push(1);
                row.push(1);

                resp.extend_from_slice(&colmeta);
                resp.extend_from_slice(&row);
                resp.extend_from_slice(&tok_done(0x0010, 1));
            }
            if write_tds_message(
                &mut stream,
                PKT_TABULAR_RESULT,
                &resp,
                &mut pid,
                TDS_PACKET_SIZE,
            )
            .is_err()
            {
                return;
            }
        }
    }

    pub(crate) fn spawn_mock_mssql(password: &str) -> (SocketAddr, thread::JoinHandle<()>) {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind mock mssql");
        let addr = listener.local_addr().unwrap();
        let stop = Arc::new(AtomicBool::new(false));
        let stop_flag = Arc::clone(&stop);
        let pw = password.to_string();
        let handle = thread::spawn(move || {
            let mut workers = Vec::new();
            for incoming in listener.incoming() {
                let Ok(stream) = incoming else { break };
                if stop_flag.load(Ordering::SeqCst) {
                    break;
                }
                let mut peek = [0u8; 4];
                if stream.peek(&mut peek).ok() == Some(4) && &peek == b"STOP" {
                    break;
                }
                let pw_c = pw.clone();
                workers.push(thread::spawn(move || handle_mock_mssql_conn(stream, pw_c)));
            }
            for w in workers {
                let _ = w.join();
            }
        });
        (addr, handle)
    }

    pub(crate) fn shutdown_mock_mssql(addr: SocketAddr) {
        if let Ok(mut s) = TcpStream::connect_timeout(&addr, Duration::from_secs(1)) {
            let _ = s.write_all(b"STOP");
            let _ = s.flush();
        }
    }

    fn cfg(addr: SocketAddr, pw: &str, ssl_mode: &str) -> MssqlConnectConfig {
        MssqlConnectConfig {
            host: "127.0.0.1".into(),
            port: addr.port(),
            addrs: vec![addr],
            database: Some("app".into()),
            user: Some("sa".into()),
            password: Some(pw.into()),
            ssl: SslConfig {
                mode: ssl_mode.into(),
                ..Default::default()
            },
            read_only: false,
            connect_timeout: Duration::from_secs(5),
            allow_private_host: true,
        }
    }

    #[test]
    fn formats_tds_decimals_dates_and_grid_types() {
        assert_eq!(format_scaled_i128(19950, 2), "199.50");
        assert_eq!(format_scaled_i128(-5, 2), "-0.05");
        assert_eq!(civil_from_days_since_0001(693_595), (1900, 1, 1));
        assert_eq!(civil_from_days_since_0001(719_162), (1970, 1, 1));
        assert_eq!(tds_grid_type(0x6A, 9, 10, 2), "DECIMAL(10,2)");
        assert_eq!(tds_grid_type(0x26, 4, 0, 0), "INTEGER");
        assert_eq!(tds_grid_type(0x68, 1, 0, 0), "BOOLEAN");
    }

    #[test]
    fn mssql_connects_queries_estimates_introspects_and_edits() {
        let (addr, srv) = spawn_mock_mssql("StrongPass!1");

        // require fails when server reports ENCRYPT_NOT_SUP
        let req_err = MssqlClient::connect(&cfg(addr, "StrongPass!1", "require"))
            .err()
            .unwrap();
        assert_eq!(req_err.step, Some("tls"));
        assert_eq!(req_err.fix, Some("tls-unsupported"));

        // Wrong password classifies as auth
        let bad = MssqlClient::connect(&cfg(addr, "wrong", "prefer"))
            .err()
            .unwrap();
        assert_eq!(bad.fix, Some("auth"));

        let mut client = MssqlClient::connect(&cfg(addr, "StrongPass!1", "prefer")).unwrap();
        assert!(!client.is_encrypted());
        assert_eq!(client.version().unwrap(), "SQL Server 16.0.4150.1");
        assert_eq!(
            client.estimate_rows("DELETE FROM dbo.orders").unwrap(),
            Some(64)
        );

        let schemas = client.introspect(&SqlIntrospectRequest::Schemas).unwrap();
        assert_eq!(schemas["schemas"][0]["name"], "dbo");

        let detail = client
            .introspect(&SqlIntrospectRequest::Detail {
                schema: "dbo".into(),
                name: "orders".into(),
                kind: "table".into(),
                signature: None,
            })
            .unwrap();
        assert_eq!(detail["detail"]["columns"][0]["primaryKey"], true);
        assert!(
            detail["detail"]["ddl"]
                .as_str()
                .unwrap()
                .contains("CREATE TABLE [dbo].[orders]")
        );

        let ok_edit = client
            .apply_edits(
                &[RowEditStatement {
                    sql: "UPDATE [dbo].[orders] SET [status] = @p1 WHERE [id] = @p2".into(),
                    params: vec![Some("paid".into()), Some("42".into())],
                }],
                Instant::now() + Duration::from_secs(5),
            )
            .unwrap();
        assert_eq!(ok_edit, 1);

        let conflict = client
            .apply_edits(
                &[RowEditStatement {
                    sql: "UPDATE [dbo].[orders] SET [status] = @p1 WHERE [id] = @p2".into(),
                    params: vec![Some("stale".into()), Some("42".into())],
                }],
                Instant::now() + Duration::from_secs(5),
            )
            .unwrap_err();
        assert!(matches!(
            conflict.edit,
            Some(RowEditFailure::Conflict {
                change: 1,
                touched: 0
            })
        ));

        let too_slow = client
            .apply_edits(
                &[RowEditStatement {
                    sql: "UPDATE [dbo].[orders] SET [status] = @p1 WHERE [id] = @p2".into(),
                    params: vec![Some("lock_wait".into()), Some("42".into())],
                }],
                Instant::now() + Duration::from_secs(5),
            )
            .unwrap_err();
        assert!(matches!(too_slow.edit, Some(RowEditFailure::TooSlow)));
        client.close();

        // Pool run_query + EXPLAIN SHOWPLAN_ALL
        let pool = MssqlSessionPool::default();
        let c = cfg(addr, "StrongPass!1", "disable");
        let ctl = RunControl::new("ms-1");
        let res = pool
            .run_query(
                "ms-1",
                &c,
                "SELECT id, amount, paid FROM dbo.orders",
                false,
                &ctl,
            )
            .unwrap();
        assert_eq!(res.columns[0]["type"], "INTEGER");
        assert_eq!(res.columns[1]["type"], "DECIMAL(10,2)");
        assert_eq!(res.columns[2]["type"], "BOOLEAN");
        let rows: Vec<Value> = res.rows.collect::<Result<Vec<_>, _>>().unwrap();
        assert_eq!(rows[0]["id"], 42);
        assert_eq!(rows[0]["amount"], "199.50");
        assert_eq!(rows[0]["paid"], true);

        let ctl2 = RunControl::new("ms-1");
        let plan = pool
            .run_query("ms-1", &c, "EXPLAIN DELETE FROM dbo.orders", false, &ctl2)
            .unwrap();
        let plan_rows: Vec<Value> = plan.rows.collect::<Result<Vec<_>, _>>().unwrap();
        assert_eq!(plan_rows[0]["EstimateRows"], "64.4");

        pool.stop_all();
        shutdown_mock_mssql(addr);
        srv.join().unwrap();
    }

    fn make_self_signed_server_config(
        dns: &str,
        versions: &'static [&'static rustls::SupportedProtocolVersion],
        send_tickets: usize,
    ) -> (Arc<rustls::ServerConfig>, String, std::path::PathBuf) {
        use ed25519_dalek::{Signer, SigningKey};
        use rustls::pki_types::PrivatePkcs8KeyDer;
        use rustls::server::{ClientHello, ResolvesServerCert};
        use rustls::sign::CertifiedKey;

        #[derive(Debug)]
        struct Always(Arc<CertifiedKey>);
        impl ResolvesServerCert for Always {
            fn resolve(&self, _hello: ClientHello<'_>) -> Option<Arc<CertifiedKey>> {
                Some(Arc::clone(&self.0))
            }
        }
        fn der(tag: u8, parts: &[&[u8]]) -> Vec<u8> {
            let body = parts.concat();
            let mut out = vec![tag];
            match body.len() {
                l @ 0..=127 => out.push(l as u8),
                l @ 128..=255 => out.extend([0x81, l as u8]),
                l => out.extend([0x82, (l >> 8) as u8, l as u8]),
            }
            out.extend(body);
            out
        }
        const ED25519: &[u8] = &[0x30, 5, 6, 3, 0x2b, 0x65, 0x70];
        let key = SigningKey::from_bytes(&[7; 32]);
        let name_val = der(0x0c, &[dns.as_bytes()]);
        let attr = der(0x30, &[&[6, 3, 0x55, 4, 3], &name_val]);
        let subject = der(0x30, &[&der(0x31, &[&attr])]);
        let is_ca = der(
            0x30,
            &[
                &[6, 3, 0x55, 0x1d, 0x13],
                &der(4, &[&der(0x30, &[&[1, 1, 0xff]])]),
            ],
        );
        let san = der(
            0x30,
            &[
                &[6, 3, 0x55, 0x1d, 0x11],
                &der(4, &[&der(0x30, &[&der(0x82, &[dns.as_bytes()])])]),
            ],
        );
        let valid = der(
            0x30,
            &[
                &der(0x17, &[b"200101000000Z"]),
                &der(0x17, &[b"491231235959Z"]),
            ],
        );
        let pub_key = der(3, &[&[0], key.verifying_key().as_bytes()]);
        let tbs = der(
            0x30,
            &[
                &[0xa0, 3, 2, 1, 2, 2, 1, 1],
                ED25519,
                &subject,
                &valid,
                &subject,
                &der(0x30, &[ED25519, &pub_key]),
                &der(0xa3, &[&der(0x30, &[&[is_ca, san].concat()])]),
            ],
        );
        let sig = der(3, &[&[0], &key.sign(&tbs).to_bytes()]);
        let cert_der = der(0x30, &[&tbs, ED25519, &sig]);
        let pkcs8 = der(
            0x30,
            &[&[2, 1, 0], ED25519, &der(4, &[&der(4, &[key.as_bytes()])])],
        );

        let dir = std::env::temp_dir().join(format!(
            "lingua-mssql-tls-{}",
            crate::ipc::generate_uuid_v4()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let ca_path = dir.join("ca.pem");
        std::fs::write(
            &ca_path,
            format!(
                "-----BEGIN CERTIFICATE-----\n{}\n-----END CERTIFICATE-----\n",
                base64_encode(&cert_der)
            ),
        )
        .unwrap();

        let provider = Arc::new(rustls::crypto::aws_lc_rs::default_provider());
        let signer = provider
            .key_provider
            .load_private_key(PrivatePkcs8KeyDer::from(pkcs8).into())
            .unwrap();
        let certified = Arc::new(CertifiedKey::new(vec![cert_der.into()], signer));
        let mut server_cfg = rustls::ServerConfig::builder_with_provider(provider)
            .with_protocol_versions(versions)
            .unwrap()
            .with_no_client_auth()
            .with_cert_resolver(Arc::new(Always(certified)));
        server_cfg.send_tls13_tickets = send_tickets;
        (
            Arc::new(server_cfg),
            ca_path.to_string_lossy().into_owned(),
            dir,
        )
    }

    #[test]
    fn tds_prelogin_tls_handles_tls12_tls13_flights_and_encrypt_off_login_only() {
        const TLS12_ONLY: &[&rustls::SupportedProtocolVersion] = &[&rustls::version::TLS12];
        const TLS13_ONLY: &[&rustls::SupportedProtocolVersion] = &[&rustls::version::TLS13];
        for (label, versions) in [("tls1.2", TLS12_ONLY), ("tls1.3", TLS13_ONLY)] {
            let (server_cfg, ca_path, dir) =
                make_self_signed_server_config("mssql.local", versions, 2);
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            let addr = listener.local_addr().unwrap();
            let srv = thread::spawn(move || {
                let (mut tcp, _) = listener.accept().unwrap();
                let mut pid = 1u8;
                let (PKT_PRELOGIN, _) = read_tds_message_raw(&mut tcp).unwrap() else {
                    panic!("expected PRELOGIN");
                };
                write_tds_message(
                    &mut tcp,
                    PKT_TABULAR_RESULT,
                    &build_prelogin_packet(ENCRYPT_ON),
                    &mut pid,
                    TDS_PACKET_SIZE,
                )
                .unwrap();

                let mut adapter = TdsPreloginTlsAdapter::new(&mut tcp, TDS_PACKET_SIZE);
                let mut server_conn = rustls::ServerConnection::new(server_cfg).unwrap();
                while server_conn.is_handshaking() {
                    if server_conn.wants_read() {
                        server_conn.read_tls(&mut adapter).unwrap();
                        server_conn.process_new_packets().unwrap();
                    }
                    if server_conn.wants_write()
                        && (server_conn.is_handshaking()
                            || server_conn.protocol_version()
                                == Some(rustls::ProtocolVersion::TLSv1_2))
                    {
                        while server_conn.wants_write() {
                            server_conn.write_tls(&mut adapter).unwrap();
                        }
                        adapter.flush().unwrap();
                    }
                }
                let mut tls_stream = StreamOwned::new(server_conn, tcp);
                let (PKT_TDS7_LOGIN, _) = read_tds_message_raw(&mut tls_stream).unwrap() else {
                    panic!("expected encrypted LOGIN7");
                };
                let mut ack = tok_loginack();
                ack.extend_from_slice(&tok_done(0x0000, 0));
                write_tds_message(
                    &mut tls_stream,
                    PKT_TABULAR_RESULT,
                    &ack,
                    &mut pid,
                    TDS_PACKET_SIZE,
                )
                .unwrap();
                let (PKT_SQL_BATCH, _) = read_tds_message_raw(&mut tls_stream).unwrap() else {
                    panic!("expected encrypted SQL_BATCH");
                };
                let mut resp = tok_colmeta_nvarchar(&["v", "e"]);
                resp.extend_from_slice(&tok_row_nvarchar(&[Some("16.0"), Some("3")]));
                resp.extend_from_slice(&tok_done(0x0010, 1));
                write_tds_message(
                    &mut tls_stream,
                    PKT_TABULAR_RESULT,
                    &resp,
                    &mut pid,
                    TDS_PACKET_SIZE,
                )
                .unwrap();
            });

            let c = MssqlConnectConfig {
                host: "mssql.local".into(),
                port: addr.port(),
                addrs: vec![addr],
                database: Some("app".into()),
                user: Some("sa".into()),
                password: Some("pw".into()),
                ssl: SslConfig {
                    mode: "verify-full".into(),
                    ca_path: Some(ca_path),
                    ..Default::default()
                },
                read_only: false,
                connect_timeout: Duration::from_secs(5),
                allow_private_host: true,
            };
            let mut client = MssqlClient::connect(&c).unwrap_or_else(|e| panic!("{label}: {e:?}"));
            assert!(client.is_encrypted(), "{label}");
            assert_eq!(client.version().unwrap(), "SQL Server 16.0");
            client.close();
            srv.join().unwrap();
            let _ = std::fs::remove_dir_all(&dir);
        }

        // ssl.mode == "disable" with server ENCRYPT_OFF uses login-only TLS then plaintext.
        let (server_cfg, _ca, dir) =
            make_self_signed_server_config("mssql.local", rustls::ALL_VERSIONS, 0);
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let srv = thread::spawn(move || {
            let (mut tcp, _) = listener.accept().unwrap();
            let mut pid = 1u8;
            let (PKT_PRELOGIN, pre) = read_tds_message_raw(&mut tcp).unwrap() else {
                panic!("expected PRELOGIN");
            };
            assert_eq!(parse_prelogin_encryption(&pre), Some(ENCRYPT_NOT_SUP));
            write_tds_message(
                &mut tcp,
                PKT_TABULAR_RESULT,
                &build_prelogin_packet(ENCRYPT_OFF),
                &mut pid,
                TDS_PACKET_SIZE,
            )
            .unwrap();
            let mut adapter = TdsPreloginTlsAdapter::new(&mut tcp, TDS_PACKET_SIZE);
            let mut server_conn = rustls::ServerConnection::new(server_cfg).unwrap();
            while server_conn.is_handshaking() {
                if server_conn.wants_read() {
                    server_conn.read_tls(&mut adapter).unwrap();
                    server_conn.process_new_packets().unwrap();
                }
                if server_conn.wants_write()
                    && (server_conn.is_handshaking()
                        || server_conn.protocol_version() == Some(rustls::ProtocolVersion::TLSv1_2))
                {
                    while server_conn.wants_write() {
                        server_conn.write_tls(&mut adapter).unwrap();
                    }
                    adapter.flush().unwrap();
                }
            }
            let mut tls_stream = StreamOwned::new(server_conn, tcp.try_clone().unwrap());
            let (PKT_TDS7_LOGIN, _) = read_tds_message_raw(&mut tls_stream).unwrap() else {
                panic!("expected LOGIN7 over TLS");
            };
            drop(tls_stream);
            let mut ack = tok_loginack();
            ack.extend_from_slice(&tok_done(0x0000, 0));
            write_tds_message(
                &mut tcp,
                PKT_TABULAR_RESULT,
                &ack,
                &mut pid,
                TDS_PACKET_SIZE,
            )
            .unwrap();
            let (PKT_SQL_BATCH, _) = read_tds_message_raw(&mut tcp).unwrap() else {
                panic!("expected plaintext SQL_BATCH after login-only TLS");
            };
            let mut resp = tok_colmeta_nvarchar(&["v", "e"]);
            resp.extend_from_slice(&tok_row_nvarchar(&[Some("16.0"), Some("3")]));
            resp.extend_from_slice(&tok_done(0x0010, 1));
            write_tds_message(
                &mut tcp,
                PKT_TABULAR_RESULT,
                &resp,
                &mut pid,
                TDS_PACKET_SIZE,
            )
            .unwrap();
        });
        let mut client = MssqlClient::connect(&cfg(addr, "pw", "disable")).unwrap();
        assert!(!client.is_encrypted());
        assert_eq!(client.version().unwrap(), "SQL Server 16.0");
        client.close();
        srv.join().unwrap();
        let _ = std::fs::remove_dir_all(&dir);

        // ssl.mode == "disable" rejects ENCRYPT_ON and ENCRYPT_REQ.
        for srv_enc in [ENCRYPT_ON, ENCRYPT_REQ] {
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            let addr = listener.local_addr().unwrap();
            let srv = thread::spawn(move || {
                let (mut tcp, _) = listener.accept().unwrap();
                let mut pid = 1u8;
                let _ = read_tds_message_raw(&mut tcp).unwrap();
                write_tds_message(
                    &mut tcp,
                    PKT_TABULAR_RESULT,
                    &build_prelogin_packet(srv_enc),
                    &mut pid,
                    TDS_PACKET_SIZE,
                )
                .unwrap();
            });
            let err = MssqlClient::connect(&cfg(addr, "pw", "disable"))
                .err()
                .unwrap();
            assert_eq!(err.step, Some("tls"));
            assert_eq!(err.fix, Some("tls-unsupported"));
            srv.join().unwrap();
        }
    }

    #[test]
    fn tds_decodes_datetimeoffset_cp1252_sql_variant_tokens_and_guards_panics() {
        // 1. DATETIMEOFFSET: UTC 2025-03-16 03:00:00.000, offset -300 -> 2025-03-15T22:00:00.000-05:00
        let days_utc: i64 = 739_325; // 2025-03-16 from 0001-01-01
        let (y, m, d) = civil_from_days_since_0001(days_utc);
        assert_eq!((y, m, d), (2025, 3, 16));
        let ticks: u64 = 3 * 3600 * 1000; // scale=3
        let mut dto = vec![8u8];
        dto.extend_from_slice(&ticks.to_le_bytes()[..3]);
        dto.extend_from_slice(&(days_utc as u32).to_le_bytes()[..3]);
        dto.extend_from_slice(&(-300_i16).to_le_bytes());
        let dto_col = MssqlColMeta {
            name: "ts".into(),
            type_id: 0x2B,
            max_len: 0,
            scale: 3,
            collation: DEFAULT_COLLATION,
            grid_type: "TIMESTAMP WITH TIME ZONE".into(),
        };
        assert_eq!(
            TokenCursor::new(&dto).read_cell(&dto_col).unwrap(),
            json!("2025-03-15T22:00:00.000-05:00")
        );

        // 2. CP1252 vs UTF-8 collation on VARCHAR (0xA7).
        assert_eq!(
            decode_tds_varchar(b"Caf\xe9 \x80 \xf1", &DEFAULT_COLLATION),
            "Café € ñ"
        );
        let utf8_col: [u8; 5] = [0x09, 0x04, 0xD0, 0x04, 0x34]; // bit 26 set
        assert_eq!(
            decode_tds_varchar("Café € ñ".as_bytes(), &utf8_col),
            "Café € ñ"
        );

        // 3. Malformed DATE (len = 1) errors instead of panicking; DecimalN (1 << 127) formats cleanly.
        let date_col = MssqlColMeta {
            name: "d".into(),
            type_id: 0x28,
            max_len: 0,
            scale: 0,
            collation: DEFAULT_COLLATION,
            grid_type: "DATE".into(),
        };
        assert!(TokenCursor::new(&[1, 0xAA]).read_cell(&date_col).is_err());

        let mut dec_raw = vec![17u8, 0u8]; // sign = negative
        dec_raw.extend_from_slice(&(1u128 << 127).to_le_bytes());
        let dec_col = MssqlColMeta {
            name: "n".into(),
            type_id: 0x6A,
            max_len: 17,
            scale: 0,
            collation: DEFAULT_COLLATION,
            grid_type: "DECIMAL(38,0)".into(),
        };
        assert_eq!(
            TokenCursor::new(&dec_raw).read_cell(&dec_col).unwrap(),
            json!("-170141183460469231731687303715884105728")
        );

        // 4. SQL_VARIANT decoding (INT, NVARCHAR, NULL).
        let var_col = MssqlColMeta {
            name: "v".into(),
            type_id: 0x62,
            max_len: 8016,
            scale: 0,
            collation: DEFAULT_COLLATION,
            grid_type: "VARCHAR".into(),
        };
        assert_eq!(
            TokenCursor::new(&[0, 0, 0, 0]).read_cell(&var_col).unwrap(),
            Value::Null
        );
        let mut var_int = Vec::new();
        var_int.extend_from_slice(&6_u32.to_le_bytes());
        var_int.extend_from_slice(&[0x38, 0]);
        var_int.extend_from_slice(&42_i32.to_le_bytes());
        assert_eq!(
            TokenCursor::new(&var_int).read_cell(&var_col).unwrap(),
            json!(42)
        );
        let hello = encode_utf16le("hi");
        let mut var_nv = Vec::new();
        var_nv.extend_from_slice(&((2 + 7 + hello.len()) as u32).to_le_bytes());
        var_nv.extend_from_slice(&[0xE7, 7]);
        var_nv.extend_from_slice(&DEFAULT_COLLATION);
        var_nv.extend_from_slice(&10_u16.to_le_bytes());
        var_nv.extend_from_slice(&hello);
        assert_eq!(
            TokenCursor::new(&var_nv).read_cell(&var_col).unwrap(),
            json!("hi")
        );

        // 5. TOK_RETURNVALUE followed by TOK_ENVCHANGE + TOK_ERROR is parsed through to the error.
        let mut stream = vec![TOK_RETURNVALUE];
        stream.extend_from_slice(&0_u16.to_le_bytes()); // ordinal
        stream.push(0); // empty name
        stream.push(0); // status
        stream.extend_from_slice(&0_u32.to_le_bytes()); // user_type
        stream.extend_from_slice(&0_u16.to_le_bytes()); // flags
        stream.push(0x38); // INT
        stream.extend_from_slice(&9_i32.to_le_bytes());
        stream.push(TOK_ENVCHANGE);
        let env_body = [17u8, 0u8]; // TXN_ENDED
        stream.extend_from_slice(&(env_body.len() as u16).to_le_bytes());
        stream.extend_from_slice(&env_body);
        stream.extend_from_slice(&tok_error(50000, "after return value"));
        stream.extend_from_slice(&tok_done(0x0002, 0));

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let srv = thread::spawn(move || {
            let (mut s, _) = listener.accept().unwrap();
            let mut pid = 1u8;
            let _ = read_tds_message_raw(&mut s).unwrap();
            write_tds_message(
                &mut s,
                PKT_TABULAR_RESULT,
                &build_prelogin_packet(ENCRYPT_NOT_SUP),
                &mut pid,
                TDS_PACKET_SIZE,
            )
            .unwrap();
            let _ = read_tds_message_raw(&mut s).unwrap();
            let mut ack = tok_loginack();
            // Include ENVCHANGE PACKET_SIZE=512 (type 4).
            let sz = encode_utf16le("512");
            let mut env4 = vec![4u8, 3u8];
            env4.extend_from_slice(&sz);
            env4.push(0);
            ack.push(TOK_ENVCHANGE);
            ack.extend_from_slice(&(env4.len() as u16).to_le_bytes());
            ack.extend_from_slice(&env4);
            ack.extend_from_slice(&tok_done(0x0000, 0));
            write_tds_message(&mut s, PKT_TABULAR_RESULT, &ack, &mut pid, TDS_PACKET_SIZE).unwrap();

            // First batch returns RETURNVALUE + TXN_ENDED + ERROR.
            let _ = read_tds_message_raw(&mut s).unwrap();
            write_tds_message(
                &mut s,
                PKT_TABULAR_RESULT,
                &stream,
                &mut pid,
                TDS_PACKET_SIZE,
            )
            .unwrap();
            // Second batch returns TABNAME + COLINFO + COLMETADATA + ROW + DONE.
            let _ = read_tds_message_raw(&mut s).unwrap();
            let mut ok_resp = vec![TOK_TABNAME, 0, 0, TOK_COLINFO, 0, 0];
            ok_resp.extend_from_slice(&tok_colmeta_nvarchar(&["c"]));
            ok_resp.extend_from_slice(&tok_row_nvarchar(&[Some("ok")]));
            ok_resp.extend_from_slice(&tok_done(0x0010, 1));
            write_tds_message(
                &mut s,
                PKT_TABULAR_RESULT,
                &ok_resp,
                &mut pid,
                TDS_PACKET_SIZE,
            )
            .unwrap();
            // Third batch returns 18456 post-login -> must stay sql-error (step: None).
            let _ = read_tds_message_raw(&mut s).unwrap();
            let mut linked_err = tok_error(18456, "linked server login failed");
            linked_err.extend_from_slice(&tok_done(0x0002, 0));
            write_tds_message(
                &mut s,
                PKT_TABULAR_RESULT,
                &linked_err,
                &mut pid,
                TDS_PACKET_SIZE,
            )
            .unwrap();
        });
        let mut client = MssqlClient::connect(&cfg(addr, "pw", "disable")).unwrap();
        assert_eq!(client.max_packet_size, 512);
        client.tx_descriptor = 0x1234;
        let err = client.exec_batch("EXEC p").unwrap_err();
        assert!(
            err.message.contains("after return value"),
            "{}",
            err.message
        );
        assert_eq!(client.tx_descriptor, 0);

        let (_, rows, _) = client.exec_batch("SELECT 'ok' AS c").unwrap();
        assert_eq!(rows[0]["c"], "ok");

        let linked = client.exec_batch("SELECT * FROM linked.db.t").unwrap_err();
        assert_eq!(linked.step, None);
        assert_eq!(linked.fix, None);
        client.close();
        srv.join().unwrap();

        // 6. Login 40615 -> step: "server"; 4060 -> step: "auth", fix: "database".
        for (code, exp_step, exp_fix) in [
            (40615, Some("server"), Some("unknown")),
            (4060, Some("auth"), Some("database")),
        ] {
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            let addr = listener.local_addr().unwrap();
            let srv = thread::spawn(move || {
                let (mut s, _) = listener.accept().unwrap();
                let mut pid = 1u8;
                let _ = read_tds_message_raw(&mut s).unwrap();
                write_tds_message(
                    &mut s,
                    PKT_TABULAR_RESULT,
                    &build_prelogin_packet(ENCRYPT_NOT_SUP),
                    &mut pid,
                    TDS_PACKET_SIZE,
                )
                .unwrap();
                let _ = read_tds_message_raw(&mut s).unwrap();
                let mut resp = tok_error(code, "login err");
                resp.extend_from_slice(&tok_done(0x0002, 0));
                write_tds_message(&mut s, PKT_TABULAR_RESULT, &resp, &mut pid, TDS_PACKET_SIZE)
                    .unwrap();
            });
            let err = MssqlClient::connect(&cfg(addr, "pw", "disable"))
                .err()
                .unwrap();
            assert_eq!(err.step, exp_step, "{code}");
            assert_eq!(err.fix, exp_fix, "{code}");
            srv.join().unwrap();
        }
    }

    #[test]
    fn mssql_cleanup_error_marks_unhealthy_apply_edits_times_out_and_cancel_disarms() {
        // 1. SHOWPLAN_ALL OFF error marks healthy = false.
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let srv = thread::spawn(move || {
            let (mut s, _) = listener.accept().unwrap();
            let mut pid = 1u8;
            let _ = read_tds_message_raw(&mut s).unwrap();
            write_tds_message(
                &mut s,
                PKT_TABULAR_RESULT,
                &build_prelogin_packet(ENCRYPT_NOT_SUP),
                &mut pid,
                TDS_PACKET_SIZE,
            )
            .unwrap();
            let _ = read_tds_message_raw(&mut s).unwrap();
            let mut ack = tok_loginack();
            ack.extend_from_slice(&tok_done(0x0000, 0));
            write_tds_message(&mut s, PKT_TABULAR_RESULT, &ack, &mut pid, TDS_PACKET_SIZE).unwrap();

            // SET SHOWPLAN_ALL ON -> OK
            let _ = read_tds_message_raw(&mut s).unwrap();
            write_tds_message(
                &mut s,
                PKT_TABULAR_RESULT,
                &tok_done(0x0000, 0),
                &mut pid,
                TDS_PACKET_SIZE,
            )
            .unwrap();
            // Query -> OK
            let _ = read_tds_message_raw(&mut s).unwrap();
            write_tds_message(
                &mut s,
                PKT_TABULAR_RESULT,
                &tok_done(0x0000, 0),
                &mut pid,
                TDS_PACKET_SIZE,
            )
            .unwrap();
            // SET SHOWPLAN_ALL OFF -> error
            let _ = read_tds_message_raw(&mut s).unwrap();
            let mut err_resp = tok_error(50000, "cleanup failed");
            err_resp.extend_from_slice(&tok_done(0x0002, 0));
            write_tds_message(
                &mut s,
                PKT_TABULAR_RESULT,
                &err_resp,
                &mut pid,
                TDS_PACKET_SIZE,
            )
            .unwrap();
        });
        let mut c = MssqlClient::connect(&cfg(addr, "pw", "disable")).unwrap();
        let _ = c.showplan("SELECT 1").unwrap();
        assert!(!c.is_healthy());
        c.close();
        srv.join().unwrap();

        // 2. apply_edits stalling past deadline maps to RowEditFailure::TooSlow.
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let srv = thread::spawn(move || {
            let (mut s, _) = listener.accept().unwrap();
            let mut pid = 1u8;
            let _ = read_tds_message_raw(&mut s).unwrap();
            write_tds_message(
                &mut s,
                PKT_TABULAR_RESULT,
                &build_prelogin_packet(ENCRYPT_NOT_SUP),
                &mut pid,
                TDS_PACKET_SIZE,
            )
            .unwrap();
            let _ = read_tds_message_raw(&mut s).unwrap();
            let mut ack = tok_loginack();
            ack.extend_from_slice(&tok_done(0x0000, 0));
            write_tds_message(&mut s, PKT_TABULAR_RESULT, &ack, &mut pid, TDS_PACKET_SIZE).unwrap();
            // SET LOCK_TIMEOUT + BEGIN TRANSACTION
            for _ in 0..2 {
                let _ = read_tds_message_raw(&mut s).unwrap();
                write_tds_message(
                    &mut s,
                    PKT_TABULAR_RESULT,
                    &tok_done(0x0000, 0),
                    &mut pid,
                    TDS_PACKET_SIZE,
                )
                .unwrap();
            }
            // Read UPDATE RPC and stall longer than deadline.
            let _ = read_tds_message_raw(&mut s).unwrap();
            thread::sleep(Duration::from_millis(450));
        });
        let mut c = MssqlClient::connect(&cfg(addr, "pw", "disable")).unwrap();
        let edit_err = c
            .apply_edits(
                &[RowEditStatement {
                    sql: "UPDATE [dbo].[orders] SET [status] = @p1 WHERE [id] = @p2".into(),
                    params: vec![Some("slow".into()), Some("1".into())],
                }],
                Instant::now() + Duration::from_millis(150),
            )
            .unwrap_err();
        assert!(
            matches!(edit_err.edit, Some(RowEditFailure::TooSlow)),
            "{edit_err:?}"
        );
        assert!(!c.is_healthy());
        c.close();
        srv.join().unwrap();

        // 3. Stale cancel hook does not affect a reused pooled connection.
        let (addr, srv) = spawn_mock_mssql("StrongPass!1");
        let pool = MssqlSessionPool::default();
        let c = cfg(addr, "StrongPass!1", "disable");
        let ctl1 = RunControl::new("ms-disarm");
        let _ = pool
            .run_query(
                "ms-disarm",
                &c,
                "SELECT id, amount, paid FROM dbo.orders",
                false,
                &ctl1,
            )
            .unwrap();
        ctl1.cancel();
        let ctl2 = RunControl::new("ms-disarm");
        let res = pool
            .run_query(
                "ms-disarm",
                &c,
                "SELECT id, amount, paid FROM dbo.orders",
                false,
                &ctl2,
            )
            .unwrap();
        let rows: Vec<Value> = res.rows.collect::<Result<Vec<_>, _>>().unwrap();
        assert_eq!(rows[0]["id"], 42);
        pool.stop_all();
        shutdown_mock_mssql(addr);
        srv.join().unwrap();
    }

    #[test]
    fn mssql_streams_multi_packet_rows_handles_routing_and_reconnects_idle() {
        // 1. Multi-packet incremental streaming (EOM=0 across packets, EOM=1 on final).
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let srv = thread::spawn(move || {
            let (mut s, _) = listener.accept().unwrap();
            let mut pid = 1u8;
            let _ = read_tds_message_raw(&mut s).unwrap();
            write_tds_message(
                &mut s,
                PKT_TABULAR_RESULT,
                &build_prelogin_packet(ENCRYPT_NOT_SUP),
                &mut pid,
                TDS_PACKET_SIZE,
            )
            .unwrap();
            let _ = read_tds_message_raw(&mut s).unwrap();
            let mut ack = tok_loginack();
            ack.extend_from_slice(&tok_done(0x0000, 0));
            write_tds_message(&mut s, PKT_TABULAR_RESULT, &ack, &mut pid, TDS_PACKET_SIZE).unwrap();

            // Send 150 rows split across 512-byte TDS packets (multiple EOM=0 frames).
            let _ = read_tds_message_raw(&mut s).unwrap();
            let mut resp = tok_colmeta_nvarchar(&["id", "val"]);
            for i in 0..150 {
                let id_s = i.to_string();
                let val_s = format!("row-{i}-padding-0123456789abcdef");
                resp.extend_from_slice(&tok_row_nvarchar(&[Some(&id_s), Some(&val_s)]));
            }
            resp.extend_from_slice(&tok_done(0x0010, 150));
            assert!(resp.len() > 2048);
            write_tds_message(&mut s, PKT_TABULAR_RESULT, &resp, &mut pid, 512).unwrap();

            // Early-drop query: send 50 rows across packets; client drops after row 0.
            let (mut s2, _) = listener.accept().unwrap();
            let mut pid2 = 1u8;
            let _ = read_tds_message_raw(&mut s2).unwrap();
            write_tds_message(
                &mut s2,
                PKT_TABULAR_RESULT,
                &build_prelogin_packet(ENCRYPT_NOT_SUP),
                &mut pid2,
                TDS_PACKET_SIZE,
            )
            .unwrap();
            let _ = read_tds_message_raw(&mut s2).unwrap();
            write_tds_message(
                &mut s2,
                PKT_TABULAR_RESULT,
                &ack,
                &mut pid2,
                TDS_PACKET_SIZE,
            )
            .unwrap();
            let _ = read_tds_message_raw(&mut s2).unwrap();
            let mut resp2 = tok_colmeta_nvarchar(&["id"]);
            for i in 0..50 {
                resp2.extend_from_slice(&tok_row_nvarchar(&[Some(&i.to_string())]));
            }
            resp2.extend_from_slice(&tok_done(0x0010, 50));
            let _ = write_tds_message(&mut s2, PKT_TABULAR_RESULT, &resp2, &mut pid2, 512);
        });
        let pool = MssqlSessionPool::default();
        let c = cfg(addr, "pw", "disable");
        let ctl = RunControl::new("ms-stream");
        let res = pool
            .run_query("ms-stream", &c, "SELECT id, val FROM big", false, &ctl)
            .unwrap();
        assert!(res.streamed);
        let rows: Vec<Value> = res.rows.collect::<Result<Vec<_>, _>>().unwrap();
        assert_eq!(rows.len(), 150);
        assert_eq!(rows[0]["id"], "0");
        assert_eq!(rows[149]["id"], "149");

        // Early drop after reading 1 row releases slot cleanly; server already closed s1 so s2 runs.
        pool.stop_all();
        let ctl2 = RunControl::new("ms-stream-2");
        let mut res2 = pool
            .run_query("ms-stream-2", &c, "SELECT id FROM big", false, &ctl2)
            .unwrap();
        assert!(res2.streamed);
        assert_eq!(res2.rows.next().unwrap().unwrap()["id"], "0");
        drop(res2);
        pool.stop_all();
        srv.join().unwrap();

        // 2. ENVCHANGE type 20 ROUTING_CHANGE redirect succeeds when allowed and is blocked when allow_private_host = false.
        let (target_addr, target_srv) = spawn_mock_mssql("pw");
        let redir_listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let redir_addr = redir_listener.local_addr().unwrap();
        let redir_srv = thread::spawn(move || {
            for _ in 0..2 {
                let (mut s, _) = redir_listener.accept().unwrap();
                let mut pid = 1u8;
                let _ = read_tds_message_raw(&mut s).unwrap();
                write_tds_message(
                    &mut s,
                    PKT_TABULAR_RESULT,
                    &build_prelogin_packet(ENCRYPT_NOT_SUP),
                    &mut pid,
                    TDS_PACKET_SIZE,
                )
                .unwrap();
                let _ = read_tds_message_raw(&mut s).unwrap();
                let host_u16 = encode_utf16le("127.0.0.1");
                let mut route = vec![0u8]; // TCP
                route.extend_from_slice(&target_addr.port().to_le_bytes());
                route.extend_from_slice(&((host_u16.len() / 2) as u16).to_le_bytes());
                route.extend_from_slice(&host_u16);
                let mut env20 = vec![20u8];
                env20.extend_from_slice(&(route.len() as u16).to_le_bytes());
                env20.extend_from_slice(&route);
                env20.extend_from_slice(&[0u8, 0u8]); // old value len = 0
                let mut ack = tok_loginack();
                ack.push(TOK_ENVCHANGE);
                ack.extend_from_slice(&(env20.len() as u16).to_le_bytes());
                ack.extend_from_slice(&env20);
                ack.extend_from_slice(&tok_done(0x0000, 0));
                write_tds_message(&mut s, PKT_TABULAR_RESULT, &ack, &mut pid, TDS_PACKET_SIZE)
                    .unwrap();
            }
        });
        let mut allowed_client = MssqlClient::connect(&cfg(redir_addr, "pw", "disable")).unwrap();
        assert_eq!(allowed_client.version().unwrap(), "SQL Server 16.0.4150.1");
        allowed_client.close();

        let mut blocked_cfg = cfg(redir_addr, "pw", "disable");
        blocked_cfg.allow_private_host = false;
        let blocked_err = MssqlClient::connect(&blocked_cfg).err().unwrap();
        assert_eq!(blocked_err.step, Some("policy"));
        assert_eq!(blocked_err.fix, Some("blocked-host"));

        redir_srv.join().unwrap();
        shutdown_mock_mssql(target_addr);
        target_srv.join().unwrap();

        // 3. Idle socket close triggers transparent reconnect in MssqlSessionPool.
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let idle_addr = listener.local_addr().unwrap();
        let idle_srv = thread::spawn(move || {
            for _ in 0..2 {
                let (mut s, _) = listener.accept().unwrap();
                let mut pid = 1u8;
                let _ = read_tds_message_raw(&mut s).unwrap();
                write_tds_message(
                    &mut s,
                    PKT_TABULAR_RESULT,
                    &build_prelogin_packet(ENCRYPT_NOT_SUP),
                    &mut pid,
                    TDS_PACKET_SIZE,
                )
                .unwrap();
                let _ = read_tds_message_raw(&mut s).unwrap();
                let mut ack = tok_loginack();
                ack.extend_from_slice(&tok_done(0x0000, 0));
                write_tds_message(&mut s, PKT_TABULAR_RESULT, &ack, &mut pid, TDS_PACKET_SIZE)
                    .unwrap();
                let _ = read_tds_message_raw(&mut s).unwrap();
                write_tds_message(
                    &mut s,
                    PKT_TABULAR_RESULT,
                    &tok_done(0x0010, 1),
                    &mut pid,
                    TDS_PACKET_SIZE,
                )
                .unwrap();
                let _ = s.shutdown(Shutdown::Both);
                drop(s);
            }
        });
        let idle_pool = MssqlSessionPool::default();
        let ic = cfg(idle_addr, "pw", "disable");
        let ictl1 = RunControl::new("ms-idle");
        idle_pool
            .run_query("ms-idle", &ic, "SELECT 1", false, &ictl1)
            .unwrap();
        thread::sleep(Duration::from_millis(40));
        let ictl2 = RunControl::new("ms-idle");
        assert!(
            idle_pool
                .run_query("ms-idle", &ic, "SELECT 2", false, &ictl2)
                .is_ok()
        );
        idle_pool.stop_all();
        idle_srv.join().unwrap();
    }
}
