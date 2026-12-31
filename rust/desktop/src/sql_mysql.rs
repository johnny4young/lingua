//! Native MySQL / MariaDB Protocol 10 wire client and persistent session pool for `rust/desktop`.
//!
//! Uses DNS-pinned TCP sockets upgraded via `sql_http_tls::PinnedTls` (`rustls`),
//! supports `mysql_native_password`, `caching_sha2_password`, and `mysql_clear_password`,
//! persistent per-connection sessions, streaming result sets, `KILL QUERY` cancellation,
//! `EXPLAIN` row estimation, full `information_schema` introspection, and transactional
//! prepared-statement row edits with strict mode and conflict detection.

use std::collections::{BTreeMap, HashMap};
use std::io::{self, BufReader, Read, Write};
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

const MAX_MYSQL_PACKET_BYTES: usize = 64 * 1024 * 1024;
const MAX_MYSQL_COLUMNS: u64 = 65_535;
const SESSION_WAIT_POLL: Duration = Duration::from_millis(20);
const EDIT_LOCK_WAIT_S: u64 = 10;
const BINARY_CHARSET: u16 = 63;

const CLIENT_LONG_PASSWORD: u32 = 0x0000_0001;
const CLIENT_FOUND_ROWS: u32 = 0x0000_0002;
const CLIENT_LONG_FLAG: u32 = 0x0000_0004;
const CLIENT_CONNECT_WITH_DB: u32 = 0x0000_0008;
const CLIENT_PROTOCOL_41: u32 = 0x0000_0200;
const CLIENT_SSL: u32 = 0x0000_0800;
const CLIENT_TRANSACTIONS: u32 = 0x0000_2000;
const CLIENT_SECURE_CONNECTION: u32 = 0x0000_8000;
const CLIENT_PLUGIN_AUTH: u32 = 0x0008_0000;
const CLIENT_PLUGIN_AUTH_LENENC_CLIENT_DATA: u32 = 0x0020_0000;
const CLIENT_DEPRECATE_EOF: u32 = 0x0100_0000;

const COM_QUIT: u8 = 0x01;
const COM_QUERY: u8 = 0x03;
const COM_STMT_PREPARE: u8 = 0x16;
const COM_STMT_EXECUTE: u8 = 0x17;
const COM_STMT_CLOSE: u8 = 0x19;

// ------------------------------------------------------------ Config & Stream

#[derive(Debug, Clone)]
pub struct MysqlConnectConfig {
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

impl MysqlConnectConfig {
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

enum MysqlStream {
    Plain(TcpStream),
    Tls(Box<StreamOwned<ClientConnection, TcpStream>>),
}

impl MysqlStream {
    fn set_timeouts(&self, timeout: Option<Duration>) {
        let sock = match self {
            Self::Plain(s) => s,
            Self::Tls(s) => s.get_ref(),
        };
        let _ = sock.set_read_timeout(timeout);
        let _ = sock.set_write_timeout(timeout);
    }
}

impl Read for MysqlStream {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        match self {
            Self::Plain(s) => s.read(buf),
            Self::Tls(s) => s.read(buf),
        }
    }
}

impl Write for MysqlStream {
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

// ------------------------------------------------------------------ Client

#[derive(Debug, Clone)]
struct MysqlColumnDef {
    name: String,
    charset: u16,
    column_length: u32,
    column_type: u8,
    flags: u16,
    decimals: u8,
}

#[derive(Debug, Clone)]
struct MysqlServerError {
    code: u16,
    message: String,
}

impl MysqlServerError {
    fn into_connect_error(self) -> SqlDriverError {
        match self.code {
            1049 => SqlDriverError::connect("auth", "database", self.message),
            3159 => SqlDriverError::connect("tls", "tls-unsupported", self.message),
            1044 | 1045 | 1251 | 1698 => SqlDriverError::connect("auth", "auth", self.message),
            _ => SqlDriverError::connect("server", "unknown", self.message),
        }
    }

    fn into_query_error(self) -> SqlDriverError {
        match self.code {
            1317 | 3024 => SqlDriverError::cancelled(self.message),
            _ => SqlDriverError::sql(self.message),
        }
    }
}

struct InitialHandshake {
    server_version: String,
    connection_id: u32,
    scramble: Vec<u8>,
    capabilities: u32,
    auth_plugin: String,
}

pub struct MysqlClient {
    reader: BufReader<MysqlStream>,
    raw_sock: Option<TcpStream>,
    connection_id: u32,
    server_version_greeting: String,
    capabilities: u32,
    encrypted: bool,
    healthy: bool,
    made_temporary: bool,
}

impl MysqlClient {
    pub fn connect(config: &MysqlConnectConfig) -> Result<Self, SqlDriverError> {
        sql_http_tls::check_settings(&config.ssl)?;
        let pinned_tls = if config.ssl.mode != "disable" {
            let parsed_host = parse_host_for_tls(&config.host)?;
            Some(PinnedTls::new(&parsed_host, &config.ssl)?)
        } else {
            None
        };

        let (tcp, _peer_addr) = connect_pinned_tcp(&config.addrs, config.connect_timeout)?;
        let raw_sock = tcp.try_clone().ok();
        let mut reader = BufReader::new(MysqlStream::Plain(tcp));

        // 1. Read Initial Handshake v10 packet (seq 0).
        let (pkt, mut seq) = read_mysql_packet(&mut reader)?;
        if pkt.first() == Some(&0xff) {
            return Err(parse_err_packet(&pkt).into_connect_error());
        }
        let hs = parse_initial_handshake(&pkt)?;

        // 2. Negotiate TLS if requested.
        let mut client_caps = CLIENT_LONG_PASSWORD
            | CLIENT_FOUND_ROWS
            | CLIENT_LONG_FLAG
            | CLIENT_PROTOCOL_41
            | CLIENT_TRANSACTIONS
            | CLIENT_SECURE_CONNECTION
            | CLIENT_PLUGIN_AUTH;
        if (hs.capabilities & CLIENT_PLUGIN_AUTH_LENENC_CLIENT_DATA) != 0 {
            client_caps |= CLIENT_PLUGIN_AUTH_LENENC_CLIENT_DATA;
        }
        if (hs.capabilities & CLIENT_DEPRECATE_EOF) != 0 {
            client_caps |= CLIENT_DEPRECATE_EOF;
        }
        if config.database.as_deref().is_some_and(|d| !d.is_empty()) {
            client_caps |= CLIENT_CONNECT_WITH_DB;
        }

        let encrypted = if let Some(tls) = pinned_tls {
            if (hs.capabilities & CLIENT_SSL) != 0 {
                client_caps |= CLIENT_SSL;
                seq = seq.wrapping_add(1);
                let mut ssl_req = Vec::with_capacity(32);
                ssl_req.extend_from_slice(&client_caps.to_le_bytes());
                ssl_req.extend_from_slice(&(16 * 1024 * 1024_u32).to_le_bytes());
                ssl_req.push(45); // utf8mb4_general_ci
                ssl_req.extend_from_slice(&[0u8; 23]);
                write_mysql_packet(reader.get_mut(), seq, &ssl_req)?;

                let MysqlStream::Plain(sock) = reader.into_inner() else {
                    unreachable!();
                };
                let wrapped = tls.wrap_stream(sock)?;
                reader = BufReader::new(MysqlStream::Tls(Box::new(wrapped)));
                true
            } else if config.ssl.mode == "prefer" {
                false
            } else {
                return Err(SqlDriverError::connect(
                    "tls",
                    "tls-unsupported",
                    "Server does not support secure connection.",
                ));
            }
        } else {
            false
        };

        let mut client = Self {
            reader,
            raw_sock,
            connection_id: hs.connection_id,
            server_version_greeting: hs.server_version,
            capabilities: client_caps,
            encrypted,
            healthy: true,
            made_temporary: false,
        };

        // 3. Send HandshakeResponse41 and complete auth exchange.
        client.authenticate(config, &hs.scramble, &hs.auth_plugin, seq)?;
        client.set_io_timeout(None);
        if config.read_only {
            client.exec_query_discard("SET SESSION TRANSACTION READ ONLY")?;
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
                .is_none_or(|s| tcp_is_alive(s, self.encrypted, false))
    }

    pub fn name_context(&mut self) -> Result<String, SqlDriverError> {
        let (_, rows, _) = self.query_all("SELECT DATABASE() AS db")?;
        let db = rows
            .first()
            .and_then(|r| r.get("db"))
            .cloned()
            .unwrap_or(Value::Null);
        Ok(json!([db, self.made_temporary]).to_string())
    }

    fn drain_remaining_text_rows(&mut self, deadline: Instant) -> Result<(), SqlDriverError> {
        loop {
            if Instant::now() > deadline {
                self.healthy = false;
                return Err(SqlDriverError::timed_out());
            }
            let (pkt, _) = self.read_pkt()?;
            if pkt.is_empty() || (pkt[0] == 0xfe && pkt.len() < 0x0100_0000) || pkt[0] == 0xff {
                return Ok(());
            }
        }
    }

    pub fn connection_id(&self) -> u32 {
        self.connection_id
    }

    pub fn raw_socket_clone(&self) -> Option<TcpStream> {
        self.raw_sock.as_ref().and_then(|s| s.try_clone().ok())
    }

    pub fn set_io_timeout(&self, timeout: Option<Duration>) {
        self.reader.get_ref().set_timeouts(timeout);
    }

    pub fn version(&mut self) -> Result<String, SqlDriverError> {
        let (_, rows, _) = self.query_all("SELECT VERSION() AS v")?;
        let raw = rows
            .first()
            .and_then(|r| r.get("v"))
            .and_then(Value::as_str)
            .unwrap_or(&self.server_version_greeting);
        let prefix = if raw.to_ascii_lowercase().contains("mariadb") {
            "MariaDB"
        } else {
            "MySQL"
        };
        let short = raw.split('-').next().unwrap_or(raw).trim();
        if short.is_empty() {
            Ok(prefix.to_string())
        } else {
            Ok(format!("{prefix} {short}"))
        }
    }

    pub fn estimate_rows(&mut self, sql: &str) -> Result<Option<u64>, SqlDriverError> {
        let _ = self.exec_query_discard("SET SESSION lock_wait_timeout = 2");
        let _ = self.exec_query_discard("START TRANSACTION READ WRITE");
        let outcome = (|| -> Result<Option<u64>, SqlDriverError> {
            let (_, rows, _) = self.query_all(&format!("EXPLAIN {sql}"))?;
            let max_rows = rows
                .iter()
                .filter_map(|r| {
                    r.get("rows").and_then(|v| {
                        v.as_u64()
                            .or_else(|| {
                                v.as_f64()
                                    .filter(|f| f.is_finite())
                                    .map(|f| f.max(0.0) as u64)
                            })
                            .or_else(|| v.as_str().and_then(|s| s.trim().parse::<u64>().ok()))
                    })
                })
                .max();
            Ok(max_rows)
        })();
        let _ = self.exec_query_discard("ROLLBACK");
        let _ = self.exec_query_discard("SET SESSION lock_wait_timeout = DEFAULT");
        outcome
    }

    pub fn introspect(&mut self, request: &SqlIntrospectRequest) -> Result<Value, SqlDriverError> {
        self.exec_query_discard("START TRANSACTION READ ONLY")?;
        let outcome = introspect_mysql(
            |sql, params| {
                if params.is_empty() {
                    let (_, rows, _) = self.query_all(sql)?;
                    Ok(rows)
                } else {
                    let (_, rows, _) = self.prepared_query(sql, params)?;
                    Ok(rows)
                }
            },
            request,
        );
        let _ = self.exec_query_discard("ROLLBACK");
        outcome
    }

    pub fn apply_edits(
        &mut self,
        statements: &[RowEditStatement],
        deadline: Instant,
    ) -> Result<usize, SqlEditError> {
        self.exec_query_discard(&format!(
            "SET SESSION innodb_lock_wait_timeout = {EDIT_LOCK_WAIT_S}, lock_wait_timeout = {EDIT_LOCK_WAIT_S}"
        ))
        .map_err(driver_to_edit_err)?;
        self.exec_query_discard(
            "SET SESSION sql_mode = CONCAT_WS(',', @@SESSION.sql_mode, 'STRICT_ALL_TABLES')",
        )
        .map_err(driver_to_edit_err)?;
        self.exec_query_discard("START TRANSACTION")
            .map_err(driver_to_edit_err)?;
        let res = (|| -> Result<usize, SqlEditError> {
            for (idx, stmt) in statements.iter().enumerate() {
                if Instant::now() > deadline {
                    return Err(RowEditFailure::TooSlow.into());
                }
                let (_, _, affected) = self
                    .prepared_query_raw_err(&stmt.sql, &stmt.params)
                    .map_err(|err| match err {
                        MysqlExecError::Server(se) if matches!(se.code, 1205 | 3024) => {
                            RowEditFailure::TooSlow.into()
                        }
                        MysqlExecError::Server(se) => driver_to_edit_err(se.into_query_error()),
                        MysqlExecError::Driver(de) => driver_to_edit_err(de),
                    })?;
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
            self.exec_query_discard("COMMIT")
                .map_err(driver_to_edit_err)?;
            Ok(statements.len())
        })();
        if res.is_err() {
            let _ = self.exec_query_discard("ROLLBACK");
        }
        res
    }

    pub fn quit(mut self) {
        let _ = write_mysql_packet(self.reader.get_mut(), 0, &[COM_QUIT]);
    }

    // --------------------------------------------------- Protocol internals

    fn authenticate(
        &mut self,
        config: &MysqlConnectConfig,
        initial_scramble: &[u8],
        initial_plugin: &str,
        mut seq: u8,
    ) -> Result<(), SqlDriverError> {
        let user = config.user.as_deref().unwrap_or("");
        if user.contains('\0') {
            return Err(SqlDriverError::connect(
                "auth",
                "auth",
                "MySQL user name cannot contain NUL bytes.",
            ));
        }
        if config.database.as_deref().is_some_and(|d| d.contains('\0')) {
            return Err(SqlDriverError::connect(
                "auth",
                "database",
                "MySQL database name cannot contain NUL bytes.",
            ));
        }
        let pw = config.password.as_deref().unwrap_or("");
        let plugin = if initial_plugin.is_empty() {
            "mysql_native_password"
        } else {
            initial_plugin
        };
        let auth_resp = compute_auth_response(plugin, pw, initial_scramble, self.encrypted)?;

        let mut payload = Vec::new();
        payload.extend_from_slice(&self.capabilities.to_le_bytes());
        payload.extend_from_slice(&(16 * 1024 * 1024_u32).to_le_bytes());
        payload.push(45); // utf8mb4
        payload.extend_from_slice(&[0u8; 23]);
        push_cstr(&mut payload, user);
        if (self.capabilities & CLIENT_PLUGIN_AUTH_LENENC_CLIENT_DATA) != 0 {
            write_lenenc_int(&mut payload, auth_resp.len() as u64);
        } else if auth_resp.len() <= 255 {
            payload.push(auth_resp.len() as u8);
        } else {
            self.healthy = false;
            return Err(SqlDriverError::connect(
                "auth",
                "auth",
                "Authentication payload exceeds 255 bytes and server does not support length-encoded auth data.",
            ));
        }
        payload.extend_from_slice(&auth_resp);
        if let Some(db) = config.database.as_deref().filter(|d| !d.is_empty()) {
            push_cstr(&mut payload, db);
        }
        push_cstr(&mut payload, plugin);

        seq = seq.wrapping_add(1);
        self.write_pkt(seq, &payload)?;

        let mut current_plugin = plugin.to_string();
        loop {
            let (pkt, next_seq) = self.read_pkt()?;
            seq = next_seq;
            match pkt.first().copied() {
                Some(0x00) => return Ok(()),
                Some(0xff) => {
                    self.healthy = false;
                    return Err(parse_err_packet(&pkt).into_connect_error());
                }
                Some(0xfe) => {
                    // AuthSwitchRequest: 0xfe + plugin_name\0 + scramble
                    let rest = &pkt[1..];
                    let end = rest.iter().position(|&b| b == 0).unwrap_or(rest.len());
                    let new_plugin = String::from_utf8_lossy(&rest[..end]).into_owned();
                    let mut new_scramble = if end + 1 < rest.len() {
                        rest[end + 1..].to_vec()
                    } else {
                        Vec::new()
                    };
                    if new_scramble.last() == Some(&0) {
                        new_scramble.pop();
                    }
                    let resp =
                        compute_auth_response(&new_plugin, pw, &new_scramble, self.encrypted)?;
                    current_plugin = new_plugin;
                    seq = seq.wrapping_add(1);
                    self.write_pkt(seq, &resp)?;
                }
                Some(0x01) => {
                    // AuthMoreData (caching_sha2_password)
                    let marker = pkt.get(1).copied().unwrap_or(0);
                    if marker == 0x03 {
                        // Fast auth succeeded; next packet is OK.
                        continue;
                    }
                    if marker == 0x04 && current_plugin == "caching_sha2_password" {
                        if !self.encrypted {
                            self.healthy = false;
                            return Err(SqlDriverError::connect(
                                "auth",
                                "tls-unsupported",
                                "caching_sha2_password full authentication requires TLS.",
                            ));
                        }
                        let mut p = Vec::with_capacity(pw.len() + 1);
                        push_cstr(&mut p, pw);
                        seq = seq.wrapping_add(1);
                        self.write_pkt(seq, &p)?;
                        continue;
                    }
                    self.healthy = false;
                    return Err(SqlDriverError::connect(
                        "auth",
                        "auth",
                        format!("Unsupported MySQL auth continuation byte (0x{marker:02x})."),
                    ));
                }
                other => {
                    self.healthy = false;
                    return Err(SqlDriverError::connect(
                        "auth",
                        "auth",
                        format!("Unexpected MySQL auth packet ({other:?})."),
                    ));
                }
            }
        }
    }

    fn exec_query_discard(&mut self, sql: &str) -> Result<Option<u64>, SqlDriverError> {
        let (_, _, affected) = self.query_all(sql)?;
        Ok(affected)
    }

    fn query_all(&mut self, sql: &str) -> Result<MysqlQueryOutput, SqlDriverError> {
        match self.start_text_query(sql)? {
            TextQueryStart::Ok { affected_rows } => {
                Ok((Vec::new(), Vec::new(), Some(affected_rows)))
            }
            TextQueryStart::Rows {
                defs,
                columns,
                names,
            } => {
                let mut rows = Vec::new();
                while let Some(row) = self.read_next_text_row(&defs, &names)? {
                    rows.push(row);
                }
                Ok((columns, rows, None))
            }
        }
    }

    fn start_text_query(&mut self, sql: &str) -> Result<TextQueryStart, SqlDriverError> {
        let mut payload = Vec::with_capacity(sql.len() + 1);
        payload.push(COM_QUERY);
        payload.extend_from_slice(sql.as_bytes());
        self.write_pkt(0, &payload)?;

        let (pkt, _) = self.read_pkt()?;
        match pkt.first().copied() {
            Some(0x00) => {
                let (affected, _) = read_lenenc_int(&pkt[1..]).unwrap_or((0, 0));
                Ok(TextQueryStart::Ok {
                    affected_rows: affected,
                })
            }
            Some(0xff) => Err(parse_err_packet(&pkt).into_query_error()),
            Some(0xfb) => {
                self.healthy = false;
                Err(SqlDriverError::sql(
                    "LOCAL INFILE requests are not supported.",
                ))
            }
            Some(_) => {
                let (col_count, _) = read_lenenc_int(&pkt).ok_or_else(|| {
                    self.healthy = false;
                    SqlDriverError::sql("Malformed MySQL resultset column count.")
                })?;
                if col_count == 0 || col_count > MAX_MYSQL_COLUMNS {
                    self.healthy = false;
                    return Err(SqlDriverError::sql(format!(
                        "Invalid MySQL resultset column count ({col_count})."
                    )));
                }
                let mut defs = Vec::with_capacity((col_count as usize).min(1024));
                for _ in 0..col_count {
                    let (col_pkt, _) = self.read_pkt()?;
                    let def = parse_column_def(&col_pkt).inspect_err(|_| {
                        self.healthy = false;
                    })?;
                    defs.push(def);
                }
                if (self.capabilities & CLIENT_DEPRECATE_EOF) == 0 {
                    let (eof_pkt, _) = self.read_pkt()?;
                    if eof_pkt.first() == Some(&0xff) {
                        return Err(parse_err_packet(&eof_pkt).into_query_error());
                    }
                }
                let columns: Vec<Value> = defs
                    .iter()
                    .map(|d| json!({ "name": d.name, "type": mysql_column_type(d) }))
                    .collect();
                let names: Vec<String> = defs.iter().map(|d| d.name.clone()).collect();
                Ok(TextQueryStart::Rows {
                    defs,
                    columns,
                    names,
                })
            }
            None => Err(SqlDriverError::sql("Empty MySQL response packet.")),
        }
    }

    fn read_next_text_row(
        &mut self,
        defs: &[MysqlColumnDef],
        names: &[String],
    ) -> Result<Option<Value>, SqlDriverError> {
        let (pkt, _) = self.read_pkt()?;
        if pkt.is_empty() {
            return Ok(None);
        }
        if pkt[0] == 0xff {
            return Err(parse_err_packet(&pkt).into_query_error());
        }
        // EOF / OK-EOF terminator packet (0xfe; a real text row starting with 0xfe encodes a >= 16 MiB field).
        if pkt[0] == 0xfe && pkt.len() < 0x0100_0000 {
            return Ok(None);
        }
        let mut pos = 0usize;
        let mut vals = Vec::with_capacity(defs.len());
        for def in defs {
            if pos >= pkt.len() {
                vals.push(Value::Null);
                continue;
            }
            if pkt[pos] == 0xfb {
                pos += 1;
                vals.push(Value::Null);
            } else {
                let (len, consumed) = read_lenenc_int(&pkt[pos..]).ok_or_else(|| {
                    self.healthy = false;
                    SqlDriverError::sql("Malformed MySQL text row length.")
                })?;
                pos += consumed;
                let end = usize::try_from(len)
                    .ok()
                    .and_then(|n| pos.checked_add(n))
                    .filter(|&e| e <= pkt.len())
                    .ok_or_else(|| {
                        self.healthy = false;
                        SqlDriverError::sql("Truncated MySQL text row payload.")
                    })?;
                let raw = &pkt[pos..end];
                pos = end;
                vals.push(decode_mysql_text_cell(raw, def));
            }
        }
        Ok(Some(row_object(names, vals)))
    }

    fn prepared_query(
        &mut self,
        sql: &str,
        params: &[Option<String>],
    ) -> Result<MysqlQueryOutput, SqlDriverError> {
        self.prepared_query_raw_err(sql, params)
            .map_err(|err| match err {
                MysqlExecError::Server(se) => se.into_query_error(),
                MysqlExecError::Driver(de) => de,
            })
    }

    fn prepared_query_raw_err(
        &mut self,
        sql: &str,
        params: &[Option<String>],
    ) -> Result<MysqlQueryOutput, MysqlExecError> {
        // 1. COM_STMT_PREPARE
        let mut prep = Vec::with_capacity(sql.len() + 1);
        prep.push(COM_STMT_PREPARE);
        prep.extend_from_slice(sql.as_bytes());
        self.write_pkt(0, &prep).map_err(MysqlExecError::Driver)?;

        let (pkt, _) = self.read_pkt().map_err(MysqlExecError::Driver)?;
        if pkt.first() == Some(&0xff) {
            return Err(MysqlExecError::Server(parse_err_packet(&pkt)));
        }
        if pkt.len() < 12 || pkt[0] != 0x00 {
            self.healthy = false;
            return Err(MysqlExecError::Driver(SqlDriverError::sql(
                "Malformed COM_STMT_PREPARE response.",
            )));
        }
        let stmt_id = u32::from_le_bytes([pkt[1], pkt[2], pkt[3], pkt[4]]);
        let num_cols = u16::from_le_bytes([pkt[5], pkt[6]]);
        let num_params = u16::from_le_bytes([pkt[7], pkt[8]]);
        let has_eof = (self.capabilities & CLIENT_DEPRECATE_EOF) == 0;

        if num_params > 0 {
            for _ in 0..num_params {
                let _ = self.read_pkt().map_err(MysqlExecError::Driver)?;
            }
            if has_eof {
                let _ = self.read_pkt().map_err(MysqlExecError::Driver)?;
            }
        }
        if num_cols > 0 {
            for _ in 0..num_cols {
                let _ = self.read_pkt().map_err(MysqlExecError::Driver)?;
            }
            if has_eof {
                let _ = self.read_pkt().map_err(MysqlExecError::Driver)?;
            }
        }

        // 2. COM_STMT_EXECUTE
        let exec_outcome = self.execute_prepared_stmt(stmt_id, params);

        // 3. Always send COM_STMT_CLOSE (server sends no reply).
        let mut close_pkt = [0u8; 5];
        close_pkt[0] = COM_STMT_CLOSE;
        close_pkt[1..5].copy_from_slice(&stmt_id.to_le_bytes());
        let _ = self.write_pkt(0, &close_pkt);

        exec_outcome
    }

    fn execute_prepared_stmt(
        &mut self,
        stmt_id: u32,
        params: &[Option<String>],
    ) -> Result<MysqlQueryOutput, MysqlExecError> {
        let mut exec = Vec::new();
        exec.push(COM_STMT_EXECUTE);
        exec.extend_from_slice(&stmt_id.to_le_bytes());
        exec.push(0x00); // CURSOR_TYPE_NO_CURSOR
        exec.extend_from_slice(&1_u32.to_le_bytes()); // iteration_count
        if !params.is_empty() {
            let bitmap_len = params.len().div_ceil(8);
            let mut bitmap = vec![0u8; bitmap_len];
            for (i, p) in params.iter().enumerate() {
                if p.is_none() {
                    bitmap[i / 8] |= 1 << (i % 8);
                }
            }
            exec.extend_from_slice(&bitmap);
            exec.push(0x01); // new_params_bound_flag
            for p in params {
                if p.is_none() {
                    exec.extend_from_slice(&[0x06, 0x00]); // MYSQL_TYPE_NULL
                } else {
                    exec.extend_from_slice(&[0xfd, 0x00]); // MYSQL_TYPE_VAR_STRING
                }
            }
            for s in params.iter().flatten() {
                write_lenenc_int(&mut exec, s.len() as u64);
                exec.extend_from_slice(s.as_bytes());
            }
        }
        self.write_pkt(0, &exec).map_err(MysqlExecError::Driver)?;

        let (pkt, _) = self.read_pkt().map_err(MysqlExecError::Driver)?;
        match pkt.first().copied() {
            Some(0x00) => {
                let (affected, _) = read_lenenc_int(&pkt[1..]).unwrap_or((0, 0));
                Ok((Vec::new(), Vec::new(), Some(affected)))
            }
            Some(0xff) => Err(MysqlExecError::Server(parse_err_packet(&pkt))),
            Some(_) => {
                let (col_count, _) = read_lenenc_int(&pkt).ok_or_else(|| {
                    self.healthy = false;
                    MysqlExecError::Driver(SqlDriverError::sql(
                        "Malformed prepared resultset column count.",
                    ))
                })?;
                if col_count == 0 || col_count > MAX_MYSQL_COLUMNS {
                    self.healthy = false;
                    return Err(MysqlExecError::Driver(SqlDriverError::sql(format!(
                        "Invalid MySQL prepared resultset column count ({col_count})."
                    ))));
                }
                let mut defs = Vec::with_capacity((col_count as usize).min(1024));
                for _ in 0..col_count {
                    let (cp, _) = self.read_pkt().map_err(MysqlExecError::Driver)?;
                    let def = parse_column_def(&cp).map_err(|e| {
                        self.healthy = false;
                        MysqlExecError::Driver(e)
                    })?;
                    defs.push(def);
                }
                if (self.capabilities & CLIENT_DEPRECATE_EOF) == 0 {
                    let (eof_pkt, _) = self.read_pkt().map_err(MysqlExecError::Driver)?;
                    if eof_pkt.first() == Some(&0xff) {
                        return Err(MysqlExecError::Server(parse_err_packet(&eof_pkt)));
                    }
                }
                let columns: Vec<Value> = defs
                    .iter()
                    .map(|d| json!({ "name": d.name, "type": mysql_column_type(d) }))
                    .collect();
                let names: Vec<String> = defs.iter().map(|d| d.name.clone()).collect();
                let mut rows = Vec::new();
                loop {
                    let (rp, _) = self.read_pkt().map_err(MysqlExecError::Driver)?;
                    if rp.is_empty() || (rp[0] == 0xfe && rp.len() < 0x0100_0000) {
                        break;
                    }
                    if rp[0] == 0xff {
                        return Err(MysqlExecError::Server(parse_err_packet(&rp)));
                    }
                    let row = parse_binary_row(&rp, &defs, &names).map_err(|e| {
                        self.healthy = false;
                        MysqlExecError::Driver(e)
                    })?;
                    rows.push(row);
                }
                Ok((columns, rows, None))
            }
            None => Err(MysqlExecError::Driver(SqlDriverError::sql(
                "Empty prepared statement response.",
            ))),
        }
    }

    fn write_pkt(&mut self, seq: u8, payload: &[u8]) -> Result<(), SqlDriverError> {
        write_mysql_packet(self.reader.get_mut(), seq, payload).inspect_err(|_| {
            self.healthy = false;
        })
    }

    fn read_pkt(&mut self) -> Result<(Vec<u8>, u8), SqlDriverError> {
        read_mysql_packet(&mut self.reader).inspect_err(|_| {
            self.healthy = false;
        })
    }
}

type MysqlQueryOutput = (Vec<Value>, Vec<Value>, Option<u64>);

enum MysqlExecError {
    Server(MysqlServerError),
    Driver(SqlDriverError),
}

enum TextQueryStart {
    Ok {
        affected_rows: u64,
    },
    Rows {
        defs: Vec<MysqlColumnDef>,
        columns: Vec<Value>,
        names: Vec<String>,
    },
}

/// Sends `KILL QUERY <connection_id>` over a fresh short-lived connection.
/// Returns `true` if the server acknowledged the kill statement.
pub fn send_kill_query(config: &MysqlConnectConfig, connection_id: u32) -> bool {
    let mut side_cfg = config.clone();
    side_cfg.read_only = false;
    side_cfg.connect_timeout = Duration::from_secs(3);
    let Ok(mut side) = MysqlClient::connect(&side_cfg) else {
        return false;
    };
    side.set_io_timeout(Some(Duration::from_secs(3)));
    let ok = side
        .exec_query_discard(&format!("KILL QUERY {connection_id}"))
        .is_ok();
    side.quit();
    ok
}

// ------------------------------------------------------ Persistent sessions

#[derive(Default)]
struct MysqlSlotState {
    busy: bool,
    fingerprint: String,
    client: Option<MysqlClient>,
    active_raw: Option<TcpStream>,
}

#[derive(Default)]
struct MysqlSessionSlot {
    state: Mutex<MysqlSlotState>,
    ready: Condvar,
}

#[derive(Default)]
pub struct MysqlSessionPool {
    slots: Mutex<HashMap<String, Arc<MysqlSessionSlot>>>,
}

struct MysqlSessionLease {
    slot: Arc<MysqlSessionSlot>,
    client: Option<MysqlClient>,
    hook_active: Arc<AtomicBool>,
    alive: bool,
}

impl MysqlSessionLease {
    fn client_mut(&mut self) -> &mut MysqlClient {
        self.client.as_mut().expect("leased MysqlClient present")
    }
}

impl Drop for MysqlSessionLease {
    fn drop(&mut self) {
        self.hook_active.store(false, Ordering::SeqCst);
        let client = self.client.take();
        let mut state = self.slot.state.lock().expect("mysql slot mutex");
        state.active_raw = None;
        match client {
            Some(c) if self.alive && c.is_healthy() => state.client = Some(c),
            Some(c) => c.quit(),
            None => {}
        }
        state.busy = false;
        self.slot.ready.notify_all();
    }
}

struct MysqlStreamRows {
    lease: MysqlSessionLease,
    kill_config: MysqlConnectConfig,
    defs: Vec<MysqlColumnDef>,
    names: Vec<String>,
    done: bool,
    guarded_ro: bool,
}

impl Iterator for MysqlStreamRows {
    type Item = Result<Value, SqlDriverError>;

    fn next(&mut self) -> Option<Self::Item> {
        if self.done {
            return None;
        }
        match self
            .lease
            .client_mut()
            .read_next_text_row(&self.defs, &self.names)
        {
            Ok(Some(row)) => Some(Ok(row)),
            Ok(None) => {
                self.done = true;
                if self.guarded_ro
                    && self
                        .lease
                        .client_mut()
                        .exec_query_discard("ROLLBACK")
                        .is_err()
                {
                    self.lease.alive = false;
                }
                None
            }
            Err(err) => {
                self.done = true;
                if !self.lease.client_mut().is_healthy()
                    || (self.guarded_ro
                        && self
                            .lease
                            .client_mut()
                            .exec_query_discard("ROLLBACK")
                            .is_err())
                {
                    self.lease.alive = false;
                }
                Some(Err(err))
            }
        }
    }
}

impl Drop for MysqlStreamRows {
    fn drop(&mut self) {
        if !self.done {
            self.done = true;
            if !self.lease.client_mut().is_healthy() {
                self.lease.alive = false;
                return;
            }
            // Kill synchronously before the lease drops so the side-connect never hits a later query.
            let conn_id = self.lease.client_mut().connection_id();
            if conn_id != 0 {
                send_kill_query(&self.kill_config, conn_id);
            }
            self.lease
                .client_mut()
                .set_io_timeout(Some(Duration::from_secs(3)));
            let drained = self
                .lease
                .client_mut()
                .drain_remaining_text_rows(Instant::now() + Duration::from_secs(3));
            self.lease.client_mut().set_io_timeout(None);
            if drained.is_err()
                || (self.guarded_ro
                    && self
                        .lease
                        .client_mut()
                        .exec_query_discard("ROLLBACK")
                        .is_err())
            {
                self.lease.alive = false;
            }
        }
    }
}

impl MysqlSessionPool {
    fn slot_for(&self, session_id: &str) -> Arc<MysqlSessionSlot> {
        let mut slots = self.slots.lock().expect("mysql session pool mutex");
        Arc::clone(
            slots
                .entry(session_id.to_string())
                .or_insert_with(|| Arc::new(MysqlSessionSlot::default())),
        )
    }

    pub fn drop_session(&self, conn_id: &str) {
        let keys = [conn_id.to_string(), format!("{conn_id}#xro")];
        let removed: Vec<Arc<MysqlSessionSlot>> = {
            let mut slots = self.slots.lock().expect("mysql session pool mutex");
            keys.iter().filter_map(|k| slots.remove(k)).collect()
        };
        for slot in removed {
            let mut state = slot.state.lock().expect("mysql slot mutex");
            if let Some(c) = state.client.take() {
                c.quit();
            }
            if let Some(sock) = state.active_raw.take() {
                let _ = sock.shutdown(Shutdown::Both);
            }
        }
    }

    pub fn stop_all(&self) {
        let removed: Vec<Arc<MysqlSessionSlot>> = {
            let mut slots = self.slots.lock().expect("mysql session pool mutex");
            slots.drain().map(|(_, s)| s).collect()
        };
        for slot in removed {
            let mut state = slot.state.lock().expect("mysql slot mutex");
            if let Some(c) = state.client.take() {
                c.quit();
            }
            if let Some(sock) = state.active_raw.take() {
                let _ = sock.shutdown(Shutdown::Both);
            }
        }
    }

    pub fn editor_name_context(&self, conn_id: &str) -> Option<Result<String, SqlDriverError>> {
        let slot = {
            let slots = self.slots.lock().expect("mysql session pool mutex");
            slots.get(conn_id).cloned()?
        };
        let mut client = {
            let mut state = slot.state.lock().expect("mysql slot mutex");
            let deadline = Instant::now() + Duration::from_millis(200);
            while state.busy {
                let rem = deadline.saturating_duration_since(Instant::now());
                if rem.is_zero() {
                    return Some(Err(SqlDriverError::sql("Editor session busy.")));
                }
                let (next, _) = slot
                    .ready
                    .wait_timeout(state, rem.min(SESSION_WAIT_POLL))
                    .expect("mysql slot condvar");
                state = next;
            }
            let c = state.client.take()?;
            if !c.is_idle_alive() {
                c.quit();
                return None;
            }
            state.busy = true;
            c
        };
        client.set_io_timeout(Some(Duration::from_secs(3)));
        let res = client.name_context();
        client.set_io_timeout(None);
        {
            let mut state = slot.state.lock().expect("mysql slot mutex");
            if client.is_healthy() {
                state.client = Some(client);
            } else {
                client.quit();
            }
            state.busy = false;
            slot.ready.notify_all();
        }
        Some(res)
    }

    fn acquire(
        &self,
        session_id: &str,
        config: &MysqlConnectConfig,
        control: &RunControl,
    ) -> Result<MysqlSessionLease, SqlDriverError> {
        let slot = self.slot_for(session_id);
        let fp = config.fingerprint();
        let existing = {
            let mut state = slot.state.lock().expect("mysql slot mutex");
            while state.busy {
                control.check()?;
                let (next, _) = slot
                    .ready
                    .wait_timeout(state, SESSION_WAIT_POLL)
                    .expect("mysql slot condvar");
                state = next;
            }
            control.check()?;
            state.busy = true;
            if state.fingerprint == fp
                && state
                    .client
                    .as_ref()
                    .is_some_and(MysqlClient::is_idle_alive)
            {
                state.client.take()
            } else {
                if let Some(old) = state.client.take() {
                    old.quit();
                }
                state.fingerprint = fp;
                None
            }
        };

        let client = match existing {
            Some(c) => c,
            None => match MysqlClient::connect(config) {
                Ok(c) => c,
                Err(err) => {
                    let mut state = slot.state.lock().expect("mysql slot mutex");
                    state.busy = false;
                    slot.ready.notify_all();
                    return Err(err);
                }
            },
        };

        {
            let mut state = slot.state.lock().expect("mysql slot mutex");
            state.active_raw = client.raw_socket_clone();
        }
        Ok(MysqlSessionLease {
            slot,
            client: Some(client),
            hook_active: Arc::new(AtomicBool::new(false)),
            alive: true,
        })
    }

    pub fn run_query(
        &self,
        session_id: &str,
        config: &MysqlConnectConfig,
        sql: &str,
        host_read_write: bool,
        control: &RunControl,
    ) -> Result<HttpQueryResult, SqlDriverError> {
        let mut lease = self.acquire(session_id, config, control)?;
        if crate::sql_engine::may_create_mysql_temporary_table(sql) {
            lease.client_mut().made_temporary = true;
        }
        let hook_active = Arc::clone(&lease.hook_active);
        hook_active.store(true, Ordering::SeqCst);
        let fallback_sock = lease.client_mut().raw_socket_clone();
        let conn_id = lease.client_mut().connection_id();
        if conn_id != 0 {
            let kill_cfg = config.clone();
            let active = Arc::clone(&hook_active);
            control.set_cancel_hook(Box::new(move || {
                if !active.load(Ordering::SeqCst) {
                    return;
                }
                let sent = send_kill_query(&kill_cfg, conn_id);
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
        if config.read_only && host_read_write {
            let client = lease.client_mut();
            let outcome = (|| -> Result<HttpQueryResult, SqlDriverError> {
                client.exec_query_discard("SET SESSION TRANSACTION READ WRITE")?;
                let res = client.query_all(sql);
                if client.is_healthy()
                    && client
                        .exec_query_discard("SET SESSION TRANSACTION READ ONLY")
                        .is_err()
                {
                    client.healthy = false;
                }
                let (columns, rows, affected_rows) = res?;
                let execute_ms = started.elapsed().as_secs_f64() * 1000.0;
                Ok(HttpQueryResult {
                    columns,
                    rows: Box::new(rows.into_iter().map(Ok)),
                    streamed: false,
                    affected_rows,
                    execute_ms,
                })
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
        if guarded_ro {
            let client = lease.client_mut();
            let prep = client
                .exec_query_discard("SET SESSION TRANSACTION READ ONLY")
                .and_then(|_| client.exec_query_discard("START TRANSACTION READ ONLY"));
            if let Err(err) = prep {
                control.clear_cancel_hook();
                hook_active.store(false, Ordering::SeqCst);
                if let Err(stop_err) = control.check() {
                    lease.alive = false;
                    return Err(stop_err);
                }
                return Err(err);
            }
        }

        let start = match lease.client_mut().start_text_query(sql) {
            Ok(s) => s,
            Err(err) => {
                if guarded_ro
                    && lease.client_mut().is_healthy()
                    && lease.client_mut().exec_query_discard("ROLLBACK").is_err()
                {
                    lease.client_mut().healthy = false;
                }
                control.clear_cancel_hook();
                hook_active.store(false, Ordering::SeqCst);
                if let Err(stop_err) = control.check() {
                    lease.alive = false;
                    return Err(stop_err);
                }
                return Err(err);
            }
        };
        let execute_ms = started.elapsed().as_secs_f64() * 1000.0;
        match start {
            TextQueryStart::Ok { affected_rows } => {
                if guarded_ro
                    && lease.client_mut().is_healthy()
                    && lease.client_mut().exec_query_discard("ROLLBACK").is_err()
                {
                    lease.client_mut().healthy = false;
                }
                control.clear_cancel_hook();
                hook_active.store(false, Ordering::SeqCst);
                Ok(HttpQueryResult {
                    columns: Vec::new(),
                    rows: Box::new(std::iter::empty()),
                    streamed: false,
                    affected_rows: Some(affected_rows),
                    execute_ms,
                })
            }
            TextQueryStart::Rows {
                defs,
                columns,
                names,
            } => {
                control.clear_cancel_hook();
                hook_active.store(false, Ordering::SeqCst);
                let iter: HttpRows = Box::new(MysqlStreamRows {
                    lease,
                    kill_config: config.clone(),
                    defs,
                    names,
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

// ------------------------------------------------ Catalog introspection

fn mysql_quote(name: &str) -> String {
    format!("`{}`", name.replace('`', "``"))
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

pub fn introspect_mysql<F>(
    mut query: F,
    request: &SqlIntrospectRequest,
) -> Result<Value, SqlDriverError>
where
    F: FnMut(&str, &[Option<String>]) -> Result<Vec<Value>, SqlDriverError>,
{
    const HINT: &str = "/*+ MAX_EXECUTION_TIME(25000) */";
    const SYSTEM_SCHEMAS: &str = "('mysql','information_schema','performance_schema','sys')";

    match request {
        SqlIntrospectRequest::Schemas => {
            let sql = format!(
                "SELECT {HINT} s.SCHEMA_NAME AS name, \
                 (SELECT COUNT(*) FROM information_schema.TABLES t WHERE t.TABLE_SCHEMA = s.SCHEMA_NAME) \
                 + (SELECT COUNT(*) FROM information_schema.ROUTINES r WHERE r.ROUTINE_SCHEMA = s.SCHEMA_NAME) AS objects \
                 FROM information_schema.SCHEMATA s \
                 WHERE s.SCHEMA_NAME NOT IN {SYSTEM_SCHEMAS} \
                 ORDER BY s.SCHEMA_NAME = DATABASE() DESC, s.SCHEMA_NAME LIMIT {}",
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
                "SELECT {HINT} * FROM ( \
                   SELECT IF(t.TABLE_TYPE = 'VIEW', 'view', 'table') AS kind, t.TABLE_NAME AS name, \
                     IF(t.TABLE_TYPE = 'VIEW', NULL, t.TABLE_ROWS) AS est_rows, NULL AS signature \
                   FROM information_schema.TABLES t WHERE t.TABLE_SCHEMA = ? \
                   UNION ALL \
                   SELECT LOWER(r.ROUTINE_TYPE), r.ROUTINE_NAME, NULL, NULL FROM information_schema.ROUTINES r WHERE r.ROUTINE_SCHEMA = ? \
                 ) objects ORDER BY kind, name LIMIT {}",
                MAX_INTROSPECT_OBJECTS + 1
            );
            let rows = query(&sql, &[Some(schema.clone()), Some(schema.clone())])?;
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
                "SELECT {HINT} TABLE_NAME AS tbl, COLUMN_NAME AS name, COLUMN_TYPE AS type \
                 FROM information_schema.COLUMNS \
                 WHERE TABLE_SCHEMA = ? ORDER BY TABLE_NAME, ORDINAL_POSITION LIMIT {}",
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
            let ddl = match kind.as_str() {
                "table" => Some(("SHOW CREATE TABLE", "Create Table")),
                "view" => Some(("SHOW CREATE VIEW", "Create View")),
                "function" => Some(("SHOW CREATE FUNCTION", "Create Function")),
                "procedure" => Some(("SHOW CREATE PROCEDURE", "Create Procedure")),
                _ => None,
            }
            .and_then(|(stmt, col)| {
                let sql = format!("{stmt} {}.{}", mysql_quote(schema), mysql_quote(name));
                query(&sql, &[]).ok().and_then(|rows| {
                    rows.first()
                        .and_then(|r| r.get(col))
                        .and_then(Value::as_str)
                        .map(str::to_string)
                })
            });

            if kind != "table" && kind != "view" {
                let mut detail = json!({
                    "kind": kind,
                    "schema": schema,
                    "name": name,
                    "columns": [],
                    "indexes": [],
                });
                if let Some(d) = ddl {
                    detail["ddl"] = Value::String(d);
                }
                return Ok(json!({ "detail": detail }));
            }

            let params = [Some(schema.clone()), Some(name.clone())];
            let col_rows = query(
                &format!(
                    "SELECT {HINT} COLUMN_NAME AS name, COLUMN_TYPE AS type, IS_NULLABLE AS nullable, \
                     COLUMN_DEFAULT AS dflt, COLUMN_KEY AS col_key \
                     FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? ORDER BY ORDINAL_POSITION"
                ),
                &params,
            )?;
            let ref_rows = query(
                &format!(
                    "SELECT {HINT} COLUMN_NAME AS col, REFERENCED_TABLE_SCHEMA AS ref_schema, \
                     REFERENCED_TABLE_NAME AS ref_table, REFERENCED_COLUMN_NAME AS ref_column \
                     FROM information_schema.KEY_COLUMN_USAGE \
                     WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND REFERENCED_TABLE_NAME IS NOT NULL"
                ),
                &params,
            )?;
            let idx_rows = query(
                &format!(
                    "SELECT {HINT} INDEX_NAME AS name, COLUMN_NAME AS col, NON_UNIQUE AS non_unique \
                     FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? \
                     ORDER BY INDEX_NAME = 'PRIMARY' DESC, INDEX_NAME, SEQ_IN_INDEX"
                ),
                &params,
            )?;
            let size_rows = query(
                &format!(
                    "SELECT {HINT} TABLE_ROWS AS est_rows, DATA_LENGTH + INDEX_LENGTH AS size, \
                     (SELECT e.TRANSACTIONS FROM information_schema.ENGINES e WHERE e.ENGINE = t.ENGINE) AS transactions \
                     FROM information_schema.TABLES t WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?"
                ),
                &params,
            )?;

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
                    obj.insert("type".into(), Value::String(val_str(r.get("type"))));
                    obj.insert(
                        "nullable".into(),
                        Value::Bool(val_str(r.get("nullable")).eq_ignore_ascii_case("YES")),
                    );
                    if let Some(dflt) = r.get("dflt").filter(|v| !v.is_null()) {
                        obj.insert("default".into(), Value::String(val_str(Some(dflt))));
                    }
                    if val_str(r.get("col_key")) == "PRI" {
                        obj.insert("primaryKey".into(), Value::Bool(true));
                    }
                    if let Some(rf) = refs.get(&col) {
                        obj.insert("references".into(), rf.clone());
                    }
                    Value::Object(obj)
                })
                .collect();

            let mut by_idx: BTreeMap<String, (Vec<String>, bool, bool)> = BTreeMap::new();
            let mut order: Vec<String> = Vec::new();
            for r in idx_rows {
                let iname = val_str(r.get("name"));
                if !by_idx.contains_key(&iname) {
                    order.push(iname.clone());
                    let unique = val_u64(r.get("non_unique")).unwrap_or(1) == 0;
                    let primary = iname == "PRIMARY";
                    by_idx.insert(iname.clone(), (Vec::new(), unique, primary));
                }
                if let Some(entry) = by_idx.get_mut(&iname) {
                    entry.0.push(val_str(r.get("col")));
                }
            }
            let indexes: Vec<Value> = order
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

            let mut detail = json!({
                "kind": kind,
                "schema": schema,
                "name": name,
                "columns": columns,
                "indexes": indexes,
            });
            if kind == "table" {
                let is_tx = size_rows
                    .first()
                    .is_some_and(|sz| val_str(sz.get("transactions")).eq_ignore_ascii_case("YES"));
                if !is_tx {
                    detail["transactional"] = Value::Bool(false);
                }
                if let Some(sz) = size_rows.first() {
                    if let Some(est) = val_u64(sz.get("est_rows")) {
                        detail["rowEstimate"] = json!(est);
                    }
                    if let Some(bytes) = val_u64(sz.get("size")) {
                        detail["sizeBytes"] = json!(bytes);
                    }
                }
            }
            if let Some(d) = ddl {
                detail["ddl"] = Value::String(d);
            }
            Ok(json!({ "detail": detail }))
        }
    }
}

// ------------------------------------------------ Wire encoding & decoding

fn push_cstr(buf: &mut Vec<u8>, s: &str) {
    buf.extend_from_slice(s.as_bytes());
    buf.push(0);
}

fn write_lenenc_int(buf: &mut Vec<u8>, n: u64) {
    if n < 251 {
        buf.push(n as u8);
    } else if n < 0x10000 {
        buf.push(0xfc);
        buf.extend_from_slice(&(n as u16).to_le_bytes());
    } else if n < 0x0100_0000 {
        buf.push(0xfd);
        let b = (n as u32).to_le_bytes();
        buf.extend_from_slice(&b[..3]);
    } else {
        buf.push(0xfe);
        buf.extend_from_slice(&n.to_le_bytes());
    }
}

fn read_lenenc_int(buf: &[u8]) -> Option<(u64, usize)> {
    let first = *buf.first()?;
    match first {
        0..=0xfa => Some((u64::from(first), 1)),
        0xfc if buf.len() >= 3 => Some((u64::from(u16::from_le_bytes([buf[1], buf[2]])), 3)),
        0xfd if buf.len() >= 4 => Some((
            u64::from(u32::from_le_bytes([buf[1], buf[2], buf[3], 0])),
            4,
        )),
        0xfe if buf.len() >= 9 => Some((
            u64::from_le_bytes([
                buf[1], buf[2], buf[3], buf[4], buf[5], buf[6], buf[7], buf[8],
            ]),
            9,
        )),
        _ => None,
    }
}

fn skip_lenenc_str(buf: &[u8], pos: &mut usize) -> Option<String> {
    let (len, used) = read_lenenc_int(buf.get(*pos..)?)?;
    *pos += used;
    let end = (*pos).checked_add(len as usize)?;
    if end > buf.len() {
        return None;
    }
    let s = String::from_utf8_lossy(&buf[*pos..end]).into_owned();
    *pos = end;
    Some(s)
}

fn write_mysql_packet<W: Write>(
    w: &mut W,
    mut seq: u8,
    payload: &[u8],
) -> Result<(), SqlDriverError> {
    const MAX_CHUNK: usize = 0xff_ffff;
    let mut offset = 0usize;
    loop {
        let chunk_len = (payload.len() - offset).min(MAX_CHUNK);
        let len_bytes = (chunk_len as u32).to_le_bytes();
        let hdr = [len_bytes[0], len_bytes[1], len_bytes[2], seq];
        w.write_all(&hdr)
            .and_then(|()| w.write_all(&payload[offset..offset + chunk_len]))
            .map_err(|e| classify_io_error(&e))?;
        offset += chunk_len;
        seq = seq.wrapping_add(1);
        if chunk_len < MAX_CHUNK {
            break;
        }
    }
    w.flush().map_err(|e| classify_io_error(&e))
}

fn read_mysql_packet<R: Read>(r: &mut R) -> Result<(Vec<u8>, u8), SqlDriverError> {
    const MAX_CHUNK: usize = 0xff_ffff;
    let mut out = Vec::new();
    let last_seq = loop {
        let mut hdr = [0u8; 4];
        r.read_exact(&mut hdr).map_err(|e| classify_io_error(&e))?;
        let len = u32::from_le_bytes([hdr[0], hdr[1], hdr[2], 0]) as usize;
        if out.len() + len > MAX_MYSQL_PACKET_BYTES {
            return Err(SqlDriverError::sql(format!(
                "A MySQL packet exceeded the {} MB limit.",
                MAX_MYSQL_PACKET_BYTES / (1024 * 1024)
            )));
        }
        let start = out.len();
        out.resize(start + len, 0);
        if len > 0 {
            r.read_exact(&mut out[start..])
                .map_err(|e| classify_io_error(&e))?;
        }
        if len < MAX_CHUNK {
            break hdr[3];
        }
    };
    Ok((out, last_seq))
}

fn parse_initial_handshake(pkt: &[u8]) -> Result<InitialHandshake, SqlDriverError> {
    if pkt.len() < 20 || pkt[0] != 10 {
        return Err(SqlDriverError::connect(
            "server",
            "unknown",
            "Unsupported MySQL protocol handshake version.",
        ));
    }
    let ver_end = pkt[1..].iter().position(|&b| b == 0).ok_or_else(|| {
        SqlDriverError::connect("server", "unknown", "Truncated MySQL handshake version.")
    })?;
    let server_version = String::from_utf8_lossy(&pkt[1..1 + ver_end]).into_owned();
    let mut pos = 1 + ver_end + 1;
    if pos + 4 + 8 + 1 + 2 > pkt.len() {
        return Err(SqlDriverError::connect(
            "server",
            "unknown",
            "Truncated MySQL handshake header.",
        ));
    }
    let connection_id = u32::from_le_bytes([pkt[pos], pkt[pos + 1], pkt[pos + 2], pkt[pos + 3]]);
    pos += 4;
    let mut scramble = pkt[pos..pos + 8].to_vec();
    pos += 8 + 1; // filler
    let cap_low = u16::from_le_bytes([pkt[pos], pkt[pos + 1]]);
    pos += 2;

    let mut capabilities = u32::from(cap_low);
    let mut auth_plugin = String::from("mysql_native_password");
    if pos + 1 + 2 + 2 + 1 + 10 <= pkt.len() {
        pos += 1; // charset
        pos += 2; // status flags
        let cap_high = u16::from_le_bytes([pkt[pos], pkt[pos + 1]]);
        capabilities |= u32::from(cap_high) << 16;
        pos += 2;
        let auth_len = if (capabilities & CLIENT_PLUGIN_AUTH) != 0 {
            pkt[pos] as usize
        } else {
            0
        };
        pos += 1 + 10; // auth_len + reserved
        if (capabilities & CLIENT_SECURE_CONNECTION) != 0 && pos < pkt.len() {
            let part2_len = auth_len.saturating_sub(8).max(13).min(pkt.len() - pos);
            let mut part2 = pkt[pos..pos + part2_len].to_vec();
            if part2.last() == Some(&0) {
                part2.pop();
            }
            scramble.extend_from_slice(&part2);
            pos += part2_len;
        }
        if (capabilities & CLIENT_PLUGIN_AUTH) != 0 && pos < pkt.len() {
            let end = pkt[pos..]
                .iter()
                .position(|&b| b == 0)
                .unwrap_or(pkt.len() - pos);
            auth_plugin = String::from_utf8_lossy(&pkt[pos..pos + end]).into_owned();
        }
    }

    Ok(InitialHandshake {
        server_version,
        connection_id,
        scramble,
        capabilities,
        auth_plugin,
    })
}

fn parse_err_packet(pkt: &[u8]) -> MysqlServerError {
    if pkt.len() < 3 {
        return MysqlServerError {
            code: 0,
            message: "MySQL error.".to_string(),
        };
    }
    let code = u16::from_le_bytes([pkt[1], pkt[2]]);
    let msg_start = if pkt.get(3) == Some(&b'#') && pkt.len() >= 9 {
        9
    } else {
        3
    };
    let message = String::from_utf8_lossy(&pkt[msg_start..])
        .trim()
        .to_string();
    MysqlServerError {
        code,
        message: if message.is_empty() {
            format!("MySQL error {code}")
        } else {
            message
        },
    }
}

fn parse_column_def(pkt: &[u8]) -> Result<MysqlColumnDef, SqlDriverError> {
    let mut pos = 0usize;
    let _catalog = skip_lenenc_str(pkt, &mut pos);
    let _schema = skip_lenenc_str(pkt, &mut pos);
    let _table = skip_lenenc_str(pkt, &mut pos);
    let _org_table = skip_lenenc_str(pkt, &mut pos);
    let name = skip_lenenc_str(pkt, &mut pos)
        .ok_or_else(|| SqlDriverError::sql("Malformed MySQL column definition."))?;
    let _org_name = skip_lenenc_str(pkt, &mut pos);
    let (fixed_len, used) = read_lenenc_int(pkt.get(pos..).unwrap_or(&[]))
        .ok_or_else(|| SqlDriverError::sql("Malformed MySQL column fixed fields."))?;
    pos += used;
    if fixed_len < 12 || pos + 12 > pkt.len() {
        return Err(SqlDriverError::sql("Truncated MySQL column metadata."));
    }
    let charset = u16::from_le_bytes([pkt[pos], pkt[pos + 1]]);
    let column_length =
        u32::from_le_bytes([pkt[pos + 2], pkt[pos + 3], pkt[pos + 4], pkt[pos + 5]]);
    let column_type = pkt[pos + 6];
    let flags = u16::from_le_bytes([pkt[pos + 7], pkt[pos + 8]]);
    let decimals = pkt[pos + 9];
    Ok(MysqlColumnDef {
        name,
        charset,
        column_length,
        column_type,
        flags,
        decimals,
    })
}

pub fn mysql_column_type_from_code(
    column_type: u8,
    charset: u16,
    column_length: u32,
    decimals: u8,
) -> String {
    if column_type == 0x00 || column_type == 0xf6 {
        let scale = u32::from(decimals);
        let precision = column_length
            .saturating_sub(if scale > 0 { 2 } else { 1 })
            .max(1);
        return format!("DECIMAL({precision},{scale})");
    }
    if matches!(column_type, 0xf9..=0xfe) {
        return if charset == BINARY_CHARSET {
            "BLOB".into()
        } else if column_type == 0xfe {
            "CHAR".into()
        } else {
            "VARCHAR".into()
        };
    }
    match column_type {
        0x01 => "TINYINT".into(),
        0x02 => "SMALLINT".into(),
        0x03 | 0x09 => "INTEGER".into(),
        0x04 => "REAL".into(),
        0x05 => "DOUBLE".into(),
        0x07 => "TIMESTAMP".into(),
        0x08 => "BIGINT".into(),
        0x0a => "DATE".into(),
        0x0b => "TIME".into(),
        0x0c => "DATETIME".into(),
        0x0d => "YEAR".into(),
        0x0f => "VARCHAR".into(),
        0x10 => "BIT".into(),
        0xf5 => "JSON".into(),
        0xf7 => "ENUM".into(),
        0xf8 => "SET".into(),
        0xff => "GEOMETRY".into(),
        _ => "UNKNOWN".into(),
    }
}

fn mysql_column_type(def: &MysqlColumnDef) -> String {
    mysql_column_type_from_code(
        def.column_type,
        def.charset,
        def.column_length,
        def.decimals,
    )
}

fn decode_mysql_text_cell(raw: &[u8], def: &MysqlColumnDef) -> Value {
    if def.charset == BINARY_CHARSET && matches!(def.column_type, 0x10 | 0xf9..=0xfe | 0xff) {
        return Value::String(base64_encode(raw));
    }
    let text = String::from_utf8_lossy(raw);
    match def.column_type {
        0x01 | 0x02 | 0x03 | 0x09 | 0x0d => text
            .parse::<i64>()
            .map(|i| json!(i))
            .unwrap_or_else(|_| Value::String(text.into_owned())),
        0x04 | 0x05 => text
            .parse::<f64>()
            .ok()
            .filter(|f| f.is_finite())
            .and_then(Number::from_f64)
            .map(Value::Number)
            .unwrap_or_else(|| Value::String(text.into_owned())),
        // BIGINT (0x08), DECIMAL (0x00/0xf6), DATE/TIME/DATETIME/TIMESTAMP, JSON stay strings (matching mysql2 bigNumberStrings/dateStrings/jsonStrings).
        _ => Value::String(text.into_owned()),
    }
}

fn parse_binary_row(
    pkt: &[u8],
    defs: &[MysqlColumnDef],
    names: &[String],
) -> Result<Value, SqlDriverError> {
    if pkt.first() != Some(&0x00) {
        return Err(SqlDriverError::sql("Malformed MySQL binary row header."));
    }
    let bitmap_len = (defs.len() + 9) / 8;
    if 1 + bitmap_len > pkt.len() {
        return Err(SqlDriverError::sql(
            "Truncated MySQL binary row null bitmap.",
        ));
    }
    let bitmap = &pkt[1..1 + bitmap_len];
    let mut pos = 1 + bitmap_len;
    let mut vals = Vec::with_capacity(defs.len());

    for (idx, def) in defs.iter().enumerate() {
        let bit = idx + 2;
        if (bitmap[bit / 8] & (1 << (bit % 8))) != 0 {
            vals.push(Value::Null);
            continue;
        }
        let unsigned = (def.flags & 0x20) != 0;
        let val = match def.column_type {
            0x01 => {
                if pos >= pkt.len() {
                    return Err(SqlDriverError::sql("Truncated TINYINT value."));
                }
                let b = pkt[pos];
                pos += 1;
                if unsigned {
                    json!(u64::from(b))
                } else {
                    json!(b as i8)
                }
            }
            0x02 | 0x0d => {
                if pos + 2 > pkt.len() {
                    return Err(SqlDriverError::sql("Truncated SMALLINT value."));
                }
                let raw = [pkt[pos], pkt[pos + 1]];
                pos += 2;
                if unsigned {
                    json!(u16::from_le_bytes(raw))
                } else {
                    json!(i16::from_le_bytes(raw))
                }
            }
            0x03 | 0x09 => {
                if pos + 4 > pkt.len() {
                    return Err(SqlDriverError::sql("Truncated INTEGER value."));
                }
                let raw = [pkt[pos], pkt[pos + 1], pkt[pos + 2], pkt[pos + 3]];
                pos += 4;
                if unsigned {
                    json!(u32::from_le_bytes(raw))
                } else {
                    json!(i32::from_le_bytes(raw))
                }
            }
            0x08 => {
                if pos + 8 > pkt.len() {
                    return Err(SqlDriverError::sql("Truncated BIGINT value."));
                }
                let raw = [
                    pkt[pos],
                    pkt[pos + 1],
                    pkt[pos + 2],
                    pkt[pos + 3],
                    pkt[pos + 4],
                    pkt[pos + 5],
                    pkt[pos + 6],
                    pkt[pos + 7],
                ];
                pos += 8;
                if unsigned {
                    Value::String(u64::from_le_bytes(raw).to_string())
                } else {
                    Value::String(i64::from_le_bytes(raw).to_string())
                }
            }
            0x04 => {
                if pos + 4 > pkt.len() {
                    return Err(SqlDriverError::sql("Truncated FLOAT value."));
                }
                let f = f32::from_le_bytes([pkt[pos], pkt[pos + 1], pkt[pos + 2], pkt[pos + 3]]);
                pos += 4;
                Number::from_f64(f64::from(f))
                    .map(Value::Number)
                    .unwrap_or(Value::Null)
            }
            0x05 => {
                if pos + 8 > pkt.len() {
                    return Err(SqlDriverError::sql("Truncated DOUBLE value."));
                }
                let f = f64::from_le_bytes([
                    pkt[pos],
                    pkt[pos + 1],
                    pkt[pos + 2],
                    pkt[pos + 3],
                    pkt[pos + 4],
                    pkt[pos + 5],
                    pkt[pos + 6],
                    pkt[pos + 7],
                ]);
                pos += 8;
                Number::from_f64(f)
                    .map(Value::Number)
                    .unwrap_or(Value::Null)
            }
            0x07 | 0x0a | 0x0c => {
                let len = *pkt
                    .get(pos)
                    .ok_or_else(|| SqlDriverError::sql("Truncated MySQL binary datetime length."))?
                    as usize;
                pos += 1;
                let end = pos
                    .checked_add(len)
                    .filter(|&e| e <= pkt.len())
                    .ok_or_else(|| {
                        SqlDriverError::sql("Truncated MySQL binary datetime payload.")
                    })?;
                let slice = &pkt[pos..end];
                pos = end;
                Value::String(format_mysql_binary_datetime(slice, def.column_type == 0x0a))
            }
            0x0b => {
                let len = *pkt
                    .get(pos)
                    .ok_or_else(|| SqlDriverError::sql("Truncated MySQL binary time length."))?
                    as usize;
                pos += 1;
                let end = pos
                    .checked_add(len)
                    .filter(|&e| e <= pkt.len())
                    .ok_or_else(|| SqlDriverError::sql("Truncated MySQL binary time payload."))?;
                let slice = &pkt[pos..end];
                pos = end;
                Value::String(format_mysql_binary_time(slice))
            }
            _ => {
                let (len, used) = read_lenenc_int(pkt.get(pos..).unwrap_or(&[]))
                    .ok_or_else(|| SqlDriverError::sql("Malformed MySQL binary string length."))?;
                pos += used;
                let end = usize::try_from(len)
                    .ok()
                    .and_then(|n| pos.checked_add(n))
                    .filter(|&e| e <= pkt.len())
                    .ok_or_else(|| SqlDriverError::sql("Truncated MySQL binary string payload."))?;
                let raw = &pkt[pos..end];
                pos = end;
                if def.charset == BINARY_CHARSET && matches!(def.column_type, 0x10 | 0xf9..=0xfe) {
                    Value::String(base64_encode(raw))
                } else {
                    Value::String(String::from_utf8_lossy(raw).into_owned())
                }
            }
        };
        vals.push(val);
    }
    Ok(row_object(names, vals))
}

fn format_mysql_binary_datetime(slice: &[u8], date_only: bool) -> String {
    if slice.len() < 4 {
        return if date_only {
            "0000-00-00".to_string()
        } else {
            "0000-00-00 00:00:00".to_string()
        };
    }
    let y = u16::from_le_bytes([slice[0], slice[1]]);
    let m = slice[2];
    let d = slice[3];
    if date_only {
        return format!("{y:04}-{m:02}-{d:02}");
    }
    if slice.len() < 7 {
        return format!("{y:04}-{m:02}-{d:02} 00:00:00");
    }
    let hh = slice[4];
    let mm = slice[5];
    let ss = slice[6];
    if slice.len() >= 11 {
        let us = u32::from_le_bytes([slice[7], slice[8], slice[9], slice[10]]);
        if us > 0 {
            return format!("{y:04}-{m:02}-{d:02} {hh:02}:{mm:02}:{ss:02}.{us:06}");
        }
    }
    format!("{y:04}-{m:02}-{d:02} {hh:02}:{mm:02}:{ss:02}")
}

fn format_mysql_binary_time(slice: &[u8]) -> String {
    if slice.len() < 8 {
        return "00:00:00".to_string();
    }
    let sign = if slice[0] != 0 { "-" } else { "" };
    let days = u32::from_le_bytes([slice[1], slice[2], slice[3], slice[4]]);
    let hh = u64::from(days) * 24 + u64::from(slice[5]);
    let mm = slice[6];
    let ss = slice[7];
    if slice.len() >= 12 {
        let us = u32::from_le_bytes([slice[8], slice[9], slice[10], slice[11]]);
        if us > 0 {
            return format!("{sign}{hh:02}:{mm:02}:{ss:02}.{us:06}");
        }
    }
    format!("{sign}{hh:02}:{mm:02}:{ss:02}")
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

// ------------------------------------------------ Auth scramble & SHA-1

fn compute_auth_response(
    plugin: &str,
    password: &str,
    scramble: &[u8],
    encrypted: bool,
) -> Result<Vec<u8>, SqlDriverError> {
    if password.is_empty() {
        return Ok(Vec::new());
    }
    match plugin {
        "mysql_native_password" => {
            let s1 = sha1_digest(password.as_bytes());
            let s2 = sha1_digest(&s1);
            let mut combined = Vec::with_capacity(scramble.len() + 20);
            combined.extend_from_slice(scramble);
            combined.extend_from_slice(&s2);
            let s3 = sha1_digest(&combined);
            Ok(s1.iter().zip(s3.iter()).map(|(a, b)| a ^ b).collect())
        }
        "caching_sha2_password" => {
            let s1: [u8; 32] = Sha256::digest(password.as_bytes()).into();
            let s2: [u8; 32] = Sha256::digest(s1).into();
            let mut h = Sha256::new();
            h.update(s2);
            h.update(scramble);
            let s3: [u8; 32] = h.finalize().into();
            Ok(s1.iter().zip(s3.iter()).map(|(a, b)| a ^ b).collect())
        }
        "mysql_clear_password" => {
            if !encrypted {
                return Err(SqlDriverError::connect(
                    "auth",
                    "tls-unsupported",
                    "mysql_clear_password requires TLS.",
                ));
            }
            let mut out = password.as_bytes().to_vec();
            out.push(0);
            Ok(out)
        }
        other => Err(SqlDriverError::connect(
            "auth",
            "auth",
            format!("Unsupported MySQL authentication plugin: {other}"),
        )),
    }
}

/// FIPS 180-4 SHA-1 solely for `mysql_native_password` authentication.
fn sha1_digest(input: &[u8]) -> [u8; 20] {
    let mut msg = input.to_vec();
    let bit_len = (input.len() as u64).wrapping_mul(8);
    msg.push(0x80);
    while (msg.len() % 64) != 56 {
        msg.push(0);
    }
    msg.extend_from_slice(&bit_len.to_be_bytes());

    let (mut h0, mut h1, mut h2, mut h3, mut h4) = (
        0x67452301u32,
        0xefcdab89u32,
        0x98badcfeu32,
        0x10325476u32,
        0xc3d2e1f0u32,
    );

    for chunk in msg.as_chunks::<64>().0 {
        let mut w = [0u32; 80];
        for (i, word) in chunk.as_chunks::<4>().0.iter().enumerate() {
            w[i] = u32::from_be_bytes(*word);
        }
        for i in 16..80 {
            w[i] = (w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16]).rotate_left(1);
        }
        let (mut a, mut b, mut c, mut d, mut e) = (h0, h1, h2, h3, h4);
        for (i, &wi) in w.iter().enumerate() {
            let (f, k) = match i {
                0..=19 => ((b & c) | ((!b) & d), 0x5a827999u32),
                20..=39 => (b ^ c ^ d, 0x6ed9eba1u32),
                40..=59 => ((b & c) | (b & d) | (c & d), 0x8f1bbcdcu32),
                _ => (b ^ c ^ d, 0xca62c1d6u32),
            };
            let temp = a
                .rotate_left(5)
                .wrapping_add(f)
                .wrapping_add(e)
                .wrapping_add(k)
                .wrapping_add(wi);
            e = d;
            d = c;
            c = b.rotate_left(30);
            b = a;
            a = temp;
        }
        h0 = h0.wrapping_add(a);
        h1 = h1.wrapping_add(b);
        h2 = h2.wrapping_add(c);
        h3 = h3.wrapping_add(d);
        h4 = h4.wrapping_add(e);
    }

    let mut out = [0u8; 20];
    out[0..4].copy_from_slice(&h0.to_be_bytes());
    out[4..8].copy_from_slice(&h1.to_be_bytes());
    out[8..12].copy_from_slice(&h2.to_be_bytes());
    out[12..16].copy_from_slice(&h3.to_be_bytes());
    out[16..20].copy_from_slice(&h4.to_be_bytes());
    out
}

#[cfg(test)]
pub(crate) mod tests {
    use std::net::TcpListener;
    use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
    use std::sync::mpsc;
    use std::thread;

    use super::*;

    fn write_lenenc_str(buf: &mut Vec<u8>, s: &str) {
        write_lenenc_int(buf, s.len() as u64);
        buf.extend_from_slice(s.as_bytes());
    }

    fn build_col_def(
        name: &str,
        col_type: u8,
        charset: u16,
        col_len: u32,
        decimals: u8,
    ) -> Vec<u8> {
        let mut p = Vec::new();
        write_lenenc_str(&mut p, "def");
        write_lenenc_str(&mut p, "shop");
        write_lenenc_str(&mut p, "orders");
        write_lenenc_str(&mut p, "orders");
        write_lenenc_str(&mut p, name);
        write_lenenc_str(&mut p, name);
        p.push(0x0c);
        p.extend_from_slice(&charset.to_le_bytes());
        p.extend_from_slice(&col_len.to_le_bytes());
        p.push(col_type);
        p.extend_from_slice(&0_u16.to_le_bytes());
        p.push(decimals);
        p.extend_from_slice(&0_u16.to_le_bytes());
        p
    }

    fn send_ok(sock: &mut TcpStream, seq: u8, affected: u64) -> io::Result<()> {
        let mut p = vec![0x00];
        write_lenenc_int(&mut p, affected);
        write_lenenc_int(&mut p, 0);
        p.extend_from_slice(&[0x02, 0x00, 0x00, 0x00]);
        write_mysql_packet(sock, seq, &p).map_err(|e| io::Error::other(e.message))
    }

    fn send_eof(sock: &mut TcpStream, seq: u8) -> io::Result<()> {
        let p = [0xfe, 0x00, 0x00, 0x02, 0x00];
        write_mysql_packet(sock, seq, &p).map_err(|e| io::Error::other(e.message))
    }

    fn send_err(sock: &mut TcpStream, seq: u8, code: u16, msg: &str) -> io::Result<()> {
        let mut p = vec![0xff];
        p.extend_from_slice(&code.to_le_bytes());
        p.extend_from_slice(b"#HY000");
        p.extend_from_slice(msg.as_bytes());
        write_mysql_packet(sock, seq, &p).map_err(|e| io::Error::other(e.message))
    }

    fn send_text_result(
        sock: &mut TcpStream,
        cols: &[(&str, u8, u16, u32, u8)],
        rows: &[Vec<Option<&str>>],
    ) -> io::Result<()> {
        let mut seq = 1u8;
        let mut cnt = Vec::new();
        write_lenenc_int(&mut cnt, cols.len() as u64);
        write_mysql_packet(sock, seq, &cnt).map_err(|e| io::Error::other(e.message))?;
        seq += 1;
        for &(name, ty, cs, len, dec) in cols {
            write_mysql_packet(sock, seq, &build_col_def(name, ty, cs, len, dec))
                .map_err(|e| io::Error::other(e.message))?;
            seq += 1;
        }
        for row in rows {
            let mut rp = Vec::new();
            for cell in row {
                match cell {
                    None => rp.push(0xfb),
                    Some(s) => write_lenenc_str(&mut rp, s),
                }
            }
            write_mysql_packet(sock, seq, &rp).map_err(|e| io::Error::other(e.message))?;
            seq += 1;
        }
        send_eof(sock, seq)
    }

    fn send_binary_str_result(
        sock: &mut TcpStream,
        cols: &[(&str, u8, u16, u32, u8)],
        rows: &[Vec<Option<&str>>],
    ) -> io::Result<()> {
        let mut seq = 1u8;
        let mut cnt = Vec::new();
        write_lenenc_int(&mut cnt, cols.len() as u64);
        write_mysql_packet(sock, seq, &cnt).map_err(|e| io::Error::other(e.message))?;
        seq += 1;
        for &(name, ty, cs, len, dec) in cols {
            write_mysql_packet(sock, seq, &build_col_def(name, ty, cs, len, dec))
                .map_err(|e| io::Error::other(e.message))?;
            seq += 1;
        }
        let bitmap_len = (cols.len() + 9) / 8;
        for row in rows {
            let mut rp = vec![0x00];
            let mut bm = vec![0u8; bitmap_len];
            for (idx, cell) in row.iter().enumerate() {
                if cell.is_none() {
                    let bit = idx + 2;
                    bm[bit / 8] |= 1 << (bit % 8);
                }
            }
            rp.extend_from_slice(&bm);
            for s in row.iter().flatten() {
                write_lenenc_str(&mut rp, s);
            }
            write_mysql_packet(sock, seq, &rp).map_err(|e| io::Error::other(e.message))?;
            seq += 1;
        }
        send_eof(sock, seq)
    }

    fn handle_mock_mysql_conn(
        mut stream: TcpStream,
        expected_pw: String,
        plugin: String,
        kill_tx: mpsc::Sender<u32>,
        next_conn_id: Arc<AtomicU32>,
    ) {
        let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
        let _ = stream.set_write_timeout(Some(Duration::from_secs(5)));
        let conn_id = next_conn_id.fetch_add(1, Ordering::SeqCst) + 1;
        let scramble = b"12345678901234567890";

        // Send Initial Handshake v10 (no CLIENT_SSL so prefer falls back cleanly and require fails).
        let caps = CLIENT_LONG_PASSWORD
            | CLIENT_LONG_FLAG
            | CLIENT_PROTOCOL_41
            | CLIENT_TRANSACTIONS
            | CLIENT_SECURE_CONNECTION
            | CLIENT_PLUGIN_AUTH
            | CLIENT_DEPRECATE_EOF;
        let mut hs = vec![10u8];
        push_cstr(&mut hs, "8.4.3-MySQL");
        hs.extend_from_slice(&conn_id.to_le_bytes());
        hs.extend_from_slice(&scramble[..8]);
        hs.push(0);
        hs.extend_from_slice(&(caps as u16).to_le_bytes());
        hs.push(45);
        hs.extend_from_slice(&2_u16.to_le_bytes());
        hs.extend_from_slice(&((caps >> 16) as u16).to_le_bytes());
        hs.push(21);
        hs.extend_from_slice(&[0u8; 10]);
        hs.extend_from_slice(&scramble[8..20]);
        hs.push(0);
        push_cstr(&mut hs, &plugin);
        if write_mysql_packet(&mut stream, 0, &hs).is_err() {
            return;
        }

        let Ok((auth_pkt, seq)) = read_mysql_packet(&mut stream) else {
            return;
        };
        if auth_pkt.len() < 34 {
            return;
        }
        let user_end = auth_pkt[32..].iter().position(|&b| b == 0).unwrap_or(0);
        let pos = 32 + user_end + 1;
        let resp_len = *auth_pkt.get(pos).unwrap_or(&0) as usize;
        let got_resp = auth_pkt.get(pos + 1..pos + 1 + resp_len).unwrap_or(&[]);
        let want_resp = compute_auth_response(&plugin, &expected_pw, scramble, false).unwrap();
        if got_resp != want_resp.as_slice() {
            let _ = send_err(&mut stream, seq.wrapping_add(1), 1045, "Access denied");
            return;
        }
        if plugin == "caching_sha2_password" {
            let _ = write_mysql_packet(&mut stream, seq.wrapping_add(1), &[0x01, 0x03]);
            let _ = send_ok(&mut stream, seq.wrapping_add(2), 0);
        } else {
            let _ = send_ok(&mut stream, seq.wrapping_add(1), 0);
        }

        let mut prepared_sql = HashMap::<u32, String>::new();
        let mut next_stmt = 1u32;

        while let Ok((pkt, _)) = read_mysql_packet(&mut stream) {
            let Some(&cmd) = pkt.first() else { break };
            match cmd {
                COM_QUIT => return,
                COM_QUERY => {
                    let sql = String::from_utf8_lossy(&pkt[1..]).trim().to_string();
                    let upper = sql.to_ascii_uppercase();
                    if let Some(rest) = upper.strip_prefix("KILL QUERY ") {
                        if let Ok(id) = rest.trim().parse::<u32>() {
                            let _ = kill_tx.send(id);
                        }
                        let _ = send_ok(&mut stream, 1, 0);
                    } else if upper.starts_with("SET ")
                        || upper.starts_with("START ")
                        || upper == "COMMIT"
                        || upper == "ROLLBACK"
                    {
                        let _ = send_ok(&mut stream, 1, 0);
                    } else if upper.contains("SELECT VERSION()") {
                        let _ = send_text_result(
                            &mut stream,
                            &[("v", 0xfd, 45, 64, 0)],
                            &[vec![Some("8.4.3-MySQL")]],
                        );
                    } else if upper.starts_with("EXPLAIN ") {
                        let _ = send_text_result(
                            &mut stream,
                            &[("rows", 0x08, 63, 20, 0)],
                            &[vec![Some("42")], vec![Some("115")]],
                        );
                    } else if upper.contains("FROM INFORMATION_SCHEMA.SCHEMATA") {
                        let _ = send_text_result(
                            &mut stream,
                            &[("name", 0xfd, 45, 64, 0), ("objects", 0x08, 63, 20, 0)],
                            &[vec![Some("shop"), Some("2")]],
                        );
                    } else if upper.starts_with("SHOW CREATE TABLE") {
                        let _ = send_text_result(
                            &mut stream,
                            &[
                                ("Table", 0xfd, 45, 64, 0),
                                ("Create Table", 0xfd, 45, 512, 0),
                            ],
                            &[vec![
                                Some("orders"),
                                Some(
                                    "CREATE TABLE `orders` (`id` int PRIMARY KEY, `status` varchar(32))",
                                ),
                            ]],
                        );
                    } else if upper.contains("SLEEP(") {
                        thread::sleep(Duration::from_millis(120));
                        let _ = send_err(&mut stream, 1, 1317, "Query execution was interrupted");
                    } else {
                        let _ = send_text_result(
                            &mut stream,
                            &[
                                ("id", 0x03, 63, 11, 0),
                                ("total", 0xf6, 63, 12, 2),
                                ("raw", 0xfc, 63, 64, 0),
                            ],
                            &[vec![Some("7"), Some("49.95"), Some("\x01\x02")]],
                        );
                    }
                }
                COM_STMT_PREPARE => {
                    let sql = String::from_utf8_lossy(&pkt[1..]).trim().to_string();
                    let param_cnt = sql.matches('?').count() as u16;
                    let sid = next_stmt;
                    next_stmt += 1;
                    prepared_sql.insert(sid, sql);
                    let mut resp = vec![0x00];
                    resp.extend_from_slice(&sid.to_le_bytes());
                    resp.extend_from_slice(&0_u16.to_le_bytes());
                    resp.extend_from_slice(&param_cnt.to_le_bytes());
                    resp.push(0);
                    resp.extend_from_slice(&0_u16.to_le_bytes());
                    let _ = write_mysql_packet(&mut stream, 1, &resp);
                    for i in 0..param_cnt {
                        let _ = write_mysql_packet(
                            &mut stream,
                            2 + i as u8,
                            &build_col_def("?", 0xfd, 45, 255, 0),
                        );
                    }
                }
                COM_STMT_EXECUTE => {
                    let sid = u32::from_le_bytes([pkt[1], pkt[2], pkt[3], pkt[4]]);
                    let sql = prepared_sql.get(&sid).cloned().unwrap_or_default();
                    let upper = sql.to_ascii_uppercase();
                    if upper.contains("FROM INFORMATION_SCHEMA.COLUMNS") {
                        let _ = send_binary_str_result(
                            &mut stream,
                            &[
                                ("name", 0xfd, 45, 64, 0),
                                ("type", 0xfd, 45, 64, 0),
                                ("nullable", 0xfd, 45, 8, 0),
                                ("dflt", 0xfd, 45, 64, 0),
                                ("col_key", 0xfd, 45, 8, 0),
                            ],
                            &[
                                vec![Some("id"), Some("int"), Some("NO"), None, Some("PRI")],
                                vec![
                                    Some("status"),
                                    Some("varchar(32)"),
                                    Some("YES"),
                                    None,
                                    Some(""),
                                ],
                            ],
                        );
                    } else if upper.contains("FROM INFORMATION_SCHEMA.KEY_COLUMN_USAGE")
                        || upper.contains("FROM INFORMATION_SCHEMA.STATISTICS")
                    {
                        let _ =
                            send_binary_str_result(&mut stream, &[("name", 0xfd, 45, 64, 0)], &[]);
                    } else if upper.contains("FROM INFORMATION_SCHEMA.TABLES") {
                        let _ = send_binary_str_result(
                            &mut stream,
                            &[
                                ("est_rows", 0xfd, 45, 20, 0),
                                ("size", 0xfd, 45, 20, 0),
                                ("transactions", 0xfd, 45, 8, 0),
                            ],
                            &[vec![Some("10"), Some("16384"), Some("YES")]],
                        );
                    } else if upper.starts_with("UPDATE ") {
                        let body_str = String::from_utf8_lossy(&pkt);
                        if body_str.contains("stale") {
                            let _ = send_ok(&mut stream, 1, 0);
                        } else if body_str.contains("lock_wait") {
                            let _ = send_err(&mut stream, 1, 1205, "Lock wait timeout exceeded");
                        } else {
                            let _ = send_ok(&mut stream, 1, 1);
                        }
                    } else {
                        let _ = send_ok(&mut stream, 1, 0);
                    }
                }
                COM_STMT_CLOSE => {
                    if pkt.len() >= 5 {
                        let sid = u32::from_le_bytes([pkt[1], pkt[2], pkt[3], pkt[4]]);
                        prepared_sql.remove(&sid);
                    }
                }
                _ => {
                    let _ = send_ok(&mut stream, 1, 0);
                }
            }
        }
    }

    pub(crate) fn spawn_mock_mysql(
        password: &str,
        plugin: &str,
    ) -> (
        SocketAddr,
        mpsc::Receiver<u32>,
        Arc<AtomicBool>,
        thread::JoinHandle<()>,
    ) {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind mock mysql");
        let addr = listener.local_addr().unwrap();
        let (kill_tx, kill_rx) = mpsc::channel();
        let stop = Arc::new(AtomicBool::new(false));
        let stop_flag = Arc::clone(&stop);
        let pw = password.to_string();
        let plug = plugin.to_string();
        let next_id = Arc::new(AtomicU32::new(100));
        let handle = thread::spawn(move || {
            let mut workers = Vec::new();
            for incoming in listener.incoming() {
                let Ok(stream) = incoming else { break };
                if stop_flag.load(Ordering::SeqCst) {
                    break;
                }
                let pw_c = pw.clone();
                let pl_c = plug.clone();
                let tx = kill_tx.clone();
                let nid = Arc::clone(&next_id);
                workers.push(thread::spawn(move || {
                    handle_mock_mysql_conn(stream, pw_c, pl_c, tx, nid)
                }));
            }
            for w in workers {
                let _ = w.join();
            }
        });
        (addr, kill_rx, stop, handle)
    }

    pub(crate) fn shutdown_mock_mysql(addr: SocketAddr, stop: &AtomicBool) {
        stop.store(true, Ordering::SeqCst);
        let _ = TcpStream::connect_timeout(&addr, Duration::from_secs(1));
    }

    fn cfg(addr: SocketAddr, pw: &str, ssl_mode: &str) -> MysqlConnectConfig {
        MysqlConnectConfig {
            host: "127.0.0.1".into(),
            port: addr.port(),
            addrs: vec![addr],
            database: Some("shop".into()),
            user: Some("root".into()),
            password: Some(pw.into()),
            ssl: SslConfig {
                mode: ssl_mode.into(),
                ..Default::default()
            },
            read_only: false,
            connect_timeout: Duration::from_secs(5),
        }
    }

    #[test]
    fn sha1_matches_fips_vectors_and_maps_mysql_types() {
        assert_eq!(
            hex_lower(&sha1_digest(b"abc")),
            "a9993e364706816aba3e25717850c26c9cd0d89d"
        );
        assert_eq!(
            mysql_column_type_from_code(0xf6, 63, 12, 2),
            "DECIMAL(10,2)"
        );
        assert_eq!(mysql_column_type_from_code(0xfc, 63, 64, 0), "BLOB");
        assert_eq!(mysql_column_type_from_code(0xfd, 45, 64, 0), "VARCHAR");
        assert_eq!(mysql_column_type_from_code(0x03, 63, 11, 0), "INTEGER");
    }

    #[test]
    fn mysql_auth_queries_explain_introspect_edits_and_kill_query() {
        // caching_sha2_password + prefer fallback + require refusal
        let (addr, kill_rx, stop, srv) = spawn_mock_mysql("pw-sha2", "caching_sha2_password");
        let req_err = MysqlClient::connect(&cfg(addr, "pw-sha2", "require"))
            .err()
            .unwrap();
        assert_eq!(req_err.step, Some("tls"));
        assert_eq!(req_err.fix, Some("tls-unsupported"));

        let bad_pw = MysqlClient::connect(&cfg(addr, "wrong", "prefer"))
            .err()
            .unwrap();
        assert_eq!(bad_pw.fix, Some("auth"));

        let mut client = MysqlClient::connect(&cfg(addr, "pw-sha2", "prefer")).unwrap();
        assert!(!client.is_encrypted());
        assert_eq!(client.version().unwrap(), "MySQL 8.4.3");
        assert_eq!(
            client.estimate_rows("DELETE FROM orders").unwrap(),
            Some(115)
        );

        let schemas = client.introspect(&SqlIntrospectRequest::Schemas).unwrap();
        assert_eq!(schemas["schemas"][0]["name"], "shop");

        let ok_edit = client
            .apply_edits(
                &[RowEditStatement {
                    sql: "UPDATE `shop`.`orders` SET `status` = ? WHERE `id` = ?".into(),
                    params: vec![Some("shipped".into()), Some("7".into())],
                }],
                Instant::now() + Duration::from_secs(5),
            )
            .unwrap();
        assert_eq!(ok_edit, 1);

        let conflict = client
            .apply_edits(
                &[RowEditStatement {
                    sql: "UPDATE `shop`.`orders` SET `status` = ? WHERE `id` = ?".into(),
                    params: vec![Some("stale".into()), Some("7".into())],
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
                    sql: "UPDATE `shop`.`orders` SET `status` = ? WHERE `id` = ?".into(),
                    params: vec![Some("lock_wait".into()), Some("7".into())],
                }],
                Instant::now() + Duration::from_secs(5),
            )
            .unwrap_err();
        assert!(matches!(too_slow.edit, Some(RowEditFailure::TooSlow)));
        client.quit();

        // Session pool streaming + KILL QUERY cancel hook
        let pool = MysqlSessionPool::default();
        let c = cfg(addr, "pw-sha2", "disable");
        let ctl1 = RunControl::new("m-1");
        let res = pool
            .run_query("m-1", &c, "SELECT id, total, raw FROM orders", false, &ctl1)
            .unwrap();
        let rows: Vec<Value> = res.rows.collect::<Result<Vec<_>, _>>().unwrap();
        assert_eq!(rows[0]["id"], 7);
        assert_eq!(rows[0]["total"], "49.95");
        assert_eq!(rows[0]["raw"], "AQI=");

        let ctl2 = Arc::new(RunControl::new("m-1"));
        let ctl2_c = Arc::clone(&ctl2);
        let cancel_t = thread::spawn(move || {
            thread::sleep(Duration::from_millis(40));
            ctl2_c.cancel();
        });
        let err = pool
            .run_query("m-1", &c, "SELECT SLEEP(10)", false, &ctl2)
            .err()
            .unwrap();
        cancel_t.join().unwrap();
        assert!(err.cancelled);
        assert!(kill_rx.recv_timeout(Duration::from_secs(2)).is_ok());

        pool.stop_all();
        shutdown_mock_mysql(addr, &stop);
        srv.join().unwrap();
    }

    fn write_lenenc_str_test(out: &mut Vec<u8>, s: &[u8]) {
        write_lenenc_int(out, s.len() as u64);
        out.extend_from_slice(s);
    }

    fn mock_handshake_v10(caps: u32, plugin: &str) -> Vec<u8> {
        let mut p = Vec::new();
        p.push(10); // protocol v10
        push_cstr(&mut p, "8.0.36");
        p.extend_from_slice(&99_u32.to_le_bytes()); // conn id
        p.extend_from_slice(b"12345678"); // auth part 1
        p.push(0); // filler
        p.extend_from_slice(&(caps as u16).to_le_bytes());
        p.push(45); // charset
        p.extend_from_slice(&2_u16.to_le_bytes()); // status
        p.extend_from_slice(&((caps >> 16) as u16).to_le_bytes());
        p.push(21); // auth plugin data len
        p.extend_from_slice(&[0u8; 10]); // reserved
        p.extend_from_slice(b"123456789012\0"); // auth part 2
        push_cstr(&mut p, plugin);
        p
    }

    fn mock_col_def(name: &str, col_type: u8) -> Vec<u8> {
        let mut c = Vec::new();
        write_lenenc_str_test(&mut c, b"def");
        write_lenenc_str_test(&mut c, b"db");
        write_lenenc_str_test(&mut c, b"t");
        write_lenenc_str_test(&mut c, b"t");
        write_lenenc_str_test(&mut c, name.as_bytes());
        write_lenenc_str_test(&mut c, name.as_bytes());
        c.push(0x0c); // len of fixed fields
        c.extend_from_slice(&45_u16.to_le_bytes()); // utf8mb4
        c.extend_from_slice(&64_u32.to_le_bytes()); // length
        c.push(col_type);
        c.extend_from_slice(&0_u16.to_le_bytes()); // flags
        c.push(0); // decimals
        c.extend_from_slice(&[0, 0]); // filler
        c
    }

    fn mock_err_pkt(code: u16, msg: &str) -> Vec<u8> {
        let mut e = vec![0xff];
        e.extend_from_slice(&code.to_le_bytes());
        e.push(b'#');
        e.extend_from_slice(b"HY000");
        e.extend_from_slice(msg.as_bytes());
        e
    }

    fn mock_ok_eof_with_info(info: &str) -> Vec<u8> {
        let mut p = vec![0xfe, 0x00, 0x00, 0x02, 0x00, 0x00, 0x00];
        p.extend_from_slice(info.as_bytes());
        p
    }

    #[test]
    fn mysql_caps_long_eof_fix_hints_error_split_and_bounds_safety() {
        // 1. CLIENT_FOUND_ROWS is set, >= 9-byte OK-EOF terminates both text & binary resultsets,
        //    and malformed packets mark healthy = false without panicking.
        let caps = CLIENT_LONG_PASSWORD
            | CLIENT_PROTOCOL_41
            | CLIENT_SECURE_CONNECTION
            | CLIENT_PLUGIN_AUTH
            | CLIENT_DEPRECATE_EOF
            | CLIENT_PLUGIN_AUTH_LENENC_CLIENT_DATA;
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let srv = thread::spawn(move || {
            let (mut s, _) = listener.accept().unwrap();
            write_mysql_packet(
                &mut s,
                0,
                &mock_handshake_v10(caps, "mysql_native_password"),
            )
            .unwrap();
            let mut r = BufReader::new(s.try_clone().unwrap());
            let (auth_pkt, _) = read_mysql_packet(&mut r).unwrap();
            let sent_caps =
                u32::from_le_bytes([auth_pkt[0], auth_pkt[1], auth_pkt[2], auth_pkt[3]]);
            assert_ne!(sent_caps & CLIENT_FOUND_ROWS, 0);
            assert_ne!(sent_caps & CLIENT_PLUGIN_AUTH_LENENC_CLIENT_DATA, 0);
            write_mysql_packet(&mut s, 2, &[0x00, 0x00, 0x00, 0x02, 0x00, 0x00, 0x00]).unwrap();

            // Text query returning 1 row + 12-byte 0xfe OK-EOF with info string.
            let _ = read_mysql_packet(&mut r).unwrap();
            write_mysql_packet(&mut s, 1, &[1]).unwrap();
            write_mysql_packet(&mut s, 2, &mock_col_def("name", 0xfd)).unwrap();
            let mut row = Vec::new();
            write_lenenc_str_test(&mut row, b"ok");
            write_mysql_packet(&mut s, 3, &row).unwrap();
            write_mysql_packet(&mut s, 4, &mock_ok_eof_with_info("info-ok")).unwrap();

            // Query 1044 -> query error (step: None).
            let _ = read_mysql_packet(&mut r).unwrap();
            write_mysql_packet(&mut s, 1, &mock_err_pkt(1044, "Access denied to db")).unwrap();

            // Prepared statement returning 1 binary row + 12-byte 0xfe OK-EOF.
            let _ = read_mysql_packet(&mut r).unwrap(); // COM_STMT_PREPARE
            write_mysql_packet(&mut s, 1, &[0x00, 1, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0]).unwrap();
            write_mysql_packet(&mut s, 2, &mock_col_def("v", 0xfd)).unwrap();
            let _ = read_mysql_packet(&mut r).unwrap(); // COM_STMT_EXECUTE
            write_mysql_packet(&mut s, 1, &[1]).unwrap();
            write_mysql_packet(&mut s, 2, &mock_col_def("v", 0xfd)).unwrap();
            let mut brow = vec![0x00, 0x00]; // header + null bitmap
            write_lenenc_str_test(&mut brow, b"bin");
            write_mysql_packet(&mut s, 3, &brow).unwrap();
            write_mysql_packet(&mut s, 4, &mock_ok_eof_with_info("bin-info")).unwrap();
            let _ = read_mysql_packet(&mut r).unwrap(); // COM_STMT_CLOSE

            // OOM column count packet (0xfe + u64::MAX) must fail cleanly without panic.
            let _ = read_mysql_packet(&mut r).unwrap();
            write_mysql_packet(
                &mut s,
                1,
                &[0xfe, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff],
            )
            .unwrap();
        });
        let mut c = MysqlClient::connect(&cfg(addr, "", "disable")).unwrap();
        let (_, text_rows, _) = c.query_all("SELECT 'ok' AS name").unwrap();
        assert_eq!(text_rows.len(), 1);
        assert_eq!(text_rows[0]["name"], "ok");

        let db_err = c.query_all("USE forbidden_db").unwrap_err();
        assert_eq!(db_err.step, None, "post-login 1044 must be sql-error");
        assert!(c.is_healthy());

        let (_, bin_rows, _) = c.prepared_query("SELECT 'bin' AS v", &[]).unwrap();
        assert_eq!(bin_rows.len(), 1);
        assert_eq!(bin_rows[0]["v"], "bin");

        assert!(c.query_all("SELECT bad").is_err());
        assert!(!c.is_healthy());
        srv.join().unwrap();

        // 2. Connect-time 3159 -> tls-unsupported; 1040 -> step: "server".
        for (code, exp_step, exp_fix) in [
            (3159, Some("tls"), Some("tls-unsupported")),
            (1040, Some("server"), Some("unknown")),
        ] {
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            let addr = listener.local_addr().unwrap();
            let srv = thread::spawn(move || {
                let (mut s, _) = listener.accept().unwrap();
                write_mysql_packet(&mut s, 0, &mock_err_pkt(code, "err")).unwrap();
            });
            let err = MysqlClient::connect(&cfg(addr, "pw", "disable"))
                .err()
                .unwrap();
            assert_eq!(err.step, exp_step, "{code}");
            assert_eq!(err.fix, exp_fix, "{code}");
            srv.join().unwrap();
        }

        // 3. caching_sha2_password full auth & mysql_clear_password without TLS -> "tls-unsupported".
        let err = compute_auth_response("mysql_clear_password", "pw", b"1234", false).unwrap_err();
        assert_eq!(err.fix, Some("tls-unsupported"));

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let srv = thread::spawn(move || {
            let (mut s, _) = listener.accept().unwrap();
            write_mysql_packet(
                &mut s,
                0,
                &mock_handshake_v10(caps, "caching_sha2_password"),
            )
            .unwrap();
            let mut r = BufReader::new(s.try_clone().unwrap());
            let _ = read_mysql_packet(&mut r).unwrap();
            write_mysql_packet(&mut s, 2, &[0x01, 0x04]).unwrap();
        });
        let err = MysqlClient::connect(&cfg(addr, "pw", "disable"))
            .err()
            .unwrap();
        assert_eq!(err.fix, Some("tls-unsupported"));
        srv.join().unwrap();

        // 4. Truncated/overflowing binary row & temporal formatting.
        let dt_def = MysqlColumnDef {
            name: "dt".into(),
            charset: 63,
            column_length: 19,
            column_type: 0x0c,
            flags: 0,
            decimals: 0,
        };
        let str_def = MysqlColumnDef {
            name: "s".into(),
            charset: 45,
            column_length: 10,
            column_type: 0xfd,
            flags: 0,
            decimals: 0,
        };
        assert!(parse_binary_row(&[0x00, 0x00], &[dt_def], &["dt".into()]).is_err());
        assert!(
            parse_binary_row(
                &[
                    0x00, 0x00, 0xfe, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff
                ],
                &[str_def],
                &["s".into()],
            )
            .is_err()
        );
        assert_eq!(
            format_mysql_binary_datetime(&[], false),
            "0000-00-00 00:00:00"
        );
        assert_eq!(
            format_mysql_binary_datetime(&[0xe9, 0x07, 0x03, 0x0f], false),
            "2025-03-15 00:00:00"
        );
        assert_eq!(
            format_mysql_binary_time(&[0, 1, 0, 0, 0, 2, 3, 4, 0x40, 0x42, 0x0f, 0x00]),
            "26:03:04.1000000"
        );
        // u32::MAX days must not overflow u32.
        let mut max_time = vec![0, 0xff, 0xff, 0xff, 0xff, 0, 0, 0];
        let formatted = format_mysql_binary_time(&max_time);
        assert!(formatted.ends_with(":00:00"), "{formatted}");
        max_time[0] = 1;
        assert!(format_mysql_binary_time(&max_time).starts_with('-'));

        // 5. introspect_mysql sets transactional: false when size_rows is empty.
        let detail = introspect_mysql(
            |sql, _| {
                if sql.contains("information_schema.COLUMNS") {
                    Ok(vec![
                        json!({ "name": "id", "type": "int", "nullable": "NO" }),
                    ])
                } else {
                    Ok(Vec::new())
                }
            },
            &SqlIntrospectRequest::Detail {
                schema: "shop".into(),
                name: "legacy".into(),
                kind: "table".into(),
                signature: None,
            },
        )
        .unwrap();
        assert_eq!(detail["detail"]["transactional"], false);

        // 6. Stale cancel hook does not send KILL QUERY after finished run.
        let (addr, kill_rx, stop, srv) = spawn_mock_mysql("pw-sha2", "caching_sha2_password");
        let pool = MysqlSessionPool::default();
        let c = cfg(addr, "pw-sha2", "disable");
        let ctl = RunControl::new("my-disarm");
        let res = pool
            .run_query(
                "my-disarm",
                &c,
                "SELECT id, total, raw FROM orders",
                false,
                &ctl,
            )
            .unwrap();
        let _ = res.rows.collect::<Result<Vec<_>, _>>().unwrap();
        ctl.cancel();
        assert!(kill_rx.recv_timeout(Duration::from_millis(120)).is_err());
        pool.stop_all();
        shutdown_mock_mysql(addr, &stop);
        srv.join().unwrap();
    }

    #[test]
    fn mysql_early_drop_kills_and_drains_keeping_session_and_tracks_temp_and_idle_close() {
        let caps = CLIENT_LONG_PASSWORD
            | CLIENT_PROTOCOL_41
            | CLIENT_SECURE_CONNECTION
            | CLIENT_PLUGIN_AUTH
            | CLIENT_DEPRECATE_EOF;
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let (kill_tx, kill_rx) = mpsc::channel();
        let srv = thread::spawn(move || {
            // Connection 1: serves 20 rows, receives KILL QUERY on side conn while draining,
            // then stays alive for a second query and name_context!
            let (mut s1, _) = listener.accept().unwrap();
            write_mysql_packet(
                &mut s1,
                0,
                &mock_handshake_v10(caps, "mysql_native_password"),
            )
            .unwrap();
            let mut r1 = BufReader::new(s1.try_clone().unwrap());
            let _ = read_mysql_packet(&mut r1).unwrap();
            write_mysql_packet(&mut s1, 2, &[0x00, 0x00, 0x00, 0x02, 0x00, 0x00, 0x00]).unwrap();

            // Query 1: send 20 text rows + OK-EOF (client drops after reading 1 row).
            let _ = read_mysql_packet(&mut r1).unwrap();
            write_mysql_packet(&mut s1, 1, &[1]).unwrap();
            write_mysql_packet(&mut s1, 2, &mock_col_def("n", 0xfd)).unwrap();
            let mut seq = 3u8;
            for i in 0..20 {
                let mut row = Vec::new();
                write_lenenc_str_test(&mut row, i.to_string().as_bytes());
                write_mysql_packet(&mut s1, seq, &row).unwrap();
                seq = seq.wrapping_add(1);
            }
            write_mysql_packet(&mut s1, seq, &mock_ok_eof_with_info("done")).unwrap();

            // Side connection receives KILL QUERY 99.
            let (mut ks, _) = listener.accept().unwrap();
            write_mysql_packet(
                &mut ks,
                0,
                &mock_handshake_v10(caps, "mysql_native_password"),
            )
            .unwrap();
            let mut kr = BufReader::new(ks.try_clone().unwrap());
            let _ = read_mysql_packet(&mut kr).unwrap();
            write_mysql_packet(&mut ks, 2, &[0x00, 0x00, 0x00, 0x02, 0x00, 0x00, 0x00]).unwrap();
            let (kill_pkt, _) = read_mysql_packet(&mut kr).unwrap();
            let kill_sql = String::from_utf8_lossy(&kill_pkt[1..]).into_owned();
            kill_tx.send(kill_sql).unwrap();
            write_mysql_packet(&mut ks, 1, &[0x00, 0x00, 0x00, 0x02, 0x00, 0x00, 0x00]).unwrap();
            let _ = read_mysql_packet(&mut kr); // COM_QUIT

            // Same Connection 1 serves CREATE TEMPORARY TABLE + name_context (SELECT DATABASE()).
            let _ = read_mysql_packet(&mut r1).unwrap();
            write_mysql_packet(&mut s1, 1, &[0x00, 0x00, 0x00, 0x02, 0x00, 0x00, 0x00]).unwrap();
            let _ = read_mysql_packet(&mut r1).unwrap();
            write_mysql_packet(&mut s1, 1, &[1]).unwrap();
            write_mysql_packet(&mut s1, 2, &mock_col_def("db", 0xfd)).unwrap();
            let mut db_row = Vec::new();
            write_lenenc_str_test(&mut db_row, b"shop");
            write_mysql_packet(&mut s1, 3, &db_row).unwrap();
            write_mysql_packet(&mut s1, 4, &mock_ok_eof_with_info("ok")).unwrap();
            let _ = s1.shutdown(Shutdown::Both);
            drop(s1);

            // Connection 2: transparent reconnect after Connection 1 closed idle.
            let (mut s2, _) = listener.accept().unwrap();
            write_mysql_packet(
                &mut s2,
                0,
                &mock_handshake_v10(caps, "mysql_native_password"),
            )
            .unwrap();
            let mut r2 = BufReader::new(s2.try_clone().unwrap());
            let _ = read_mysql_packet(&mut r2).unwrap();
            write_mysql_packet(&mut s2, 2, &[0x00, 0x00, 0x00, 0x02, 0x00, 0x00, 0x00]).unwrap();
            let _ = read_mysql_packet(&mut r2).unwrap();
            write_mysql_packet(&mut s2, 1, &[0x00, 0x00, 0x00, 0x02, 0x00, 0x00, 0x00]).unwrap();
            let _ = read_mysql_packet(&mut r2); // COM_QUIT
        });

        let pool = MysqlSessionPool::default();
        let c = cfg(addr, "", "disable");
        let ctl = RunControl::new("my-drain");
        let mut res = pool
            .run_query("my-drain", &c, "SELECT n FROM big", false, &ctl)
            .unwrap();
        assert_eq!(res.rows.next().unwrap().unwrap()["n"], "0");
        drop(res); // Early drop sends KILL QUERY and drains remaining 19 rows cleanly.
        assert_eq!(
            kill_rx.recv_timeout(Duration::from_secs(2)).unwrap(),
            "KILL QUERY 99"
        );

        // Same session handles CREATE TEMPORARY TABLE and records made_temporary = true.
        let ctl2 = RunControl::new("my-drain");
        pool.run_query(
            "my-drain",
            &c,
            "CREATE TEMPORARY TABLE tmp_x (id INT)",
            false,
            &ctl2,
        )
        .unwrap();
        let ctx = pool.editor_name_context("my-drain").unwrap().unwrap();
        assert_eq!(ctx, r#"["shop",true]"#);

        // Wait for server to close idle Connection 1, then reconnect transparently on Connection 2.
        thread::sleep(Duration::from_millis(40));
        let ctl3 = RunControl::new("my-drain");
        assert!(pool.run_query("my-drain", &c, "DO 1", false, &ctl3).is_ok());
        pool.stop_all();
        srv.join().unwrap();
    }
}
