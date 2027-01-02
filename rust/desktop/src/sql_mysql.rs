//! Native MySQL / MariaDB Protocol 10 wire client and persistent session pool for `rust/desktop`.
//!
//! Uses DNS-pinned TCP sockets upgraded via `sql_http_tls::PinnedTls` (`rustls`),
//! supports `mysql_native_password`, `caching_sha2_password`, and `mysql_clear_password`,
//! persistent per-connection sessions, streaming result sets, `KILL QUERY` cancellation,
//! `EXPLAIN` row estimation, full `information_schema` introspection, and transactional
//! prepared-statement row edits with strict mode and conflict detection.

use std::collections::{BTreeMap, HashMap};
use std::io::{BufReader, Read, Write};
use std::net::SocketAddr;
use std::sync::Arc;
use std::time::{Duration, Instant};

use serde_json::{Map, Number, Value, json};
use sha2::{Digest, Sha256};

use crate::fs_ops::base64_encode;
use crate::sql_engine::{
    MAX_INTROSPECT_COLUMNS, MAX_INTROSPECT_OBJECTS, RowEditFailure, RowEditStatement, RunControl,
    SqlDriverError, SqlEditError, SqlIntrospectRequest, may_create_mysql_temporary_table,
};
use crate::sql_http::{HttpQueryResult, row_object};
use crate::sql_http_tls::{self, PinnedTls};
use crate::sql_socket::{
    Access, Asked, CLOSE_TIMEOUT, ServerRows, SessionPool, SignIn, SocketClient, SocketConfig,
    SocketStream, Started, classify_io_error, commit_error, driver_to_edit_err, edit_time_left,
    parse_host_for_tls, sign_in, skip_bytes,
};

const MAX_MYSQL_PACKET_BYTES: usize = 64 * 1024 * 1024;
const MAX_MYSQL_COLUMNS: u64 = 65_535;
/// How many cancels go together to a statement that outlived the first one.
const KILL_BURST: usize = 100;
const KILL_TIMEOUT: Duration = Duration::from_secs(3);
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
const CLIENT_MULTI_RESULTS: u32 = 0x0002_0000;
const CLIENT_PLUGIN_AUTH: u32 = 0x0008_0000;
const CLIENT_PLUGIN_AUTH_LENENC_CLIENT_DATA: u32 = 0x0020_0000;
const CLIENT_DEPRECATE_EOF: u32 = 0x0100_0000;

const SERVER_STATUS_IN_TRANS: u16 = 0x0001;
const SERVER_MORE_RESULTS_EXISTS: u16 = 0x0008;

const COM_QUIT: u8 = 0x01;
const COM_QUERY: u8 = 0x03;
const COM_STMT_PREPARE: u8 = 0x16;
const COM_STMT_EXECUTE: u8 = 0x17;
const COM_STMT_CLOSE: u8 = 0x19;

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
        SqlDriverError::sql(self.message)
    }

    /// The server closes the session after these: shutdown, KILL, idle too long.
    fn ends_session(&self) -> bool {
        matches!(self.code, 1053 | 1079 | 1927 | 3169 | 4031)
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
    reader: BufReader<SocketStream>,
    peer_addr: Option<SocketAddr>,
    connection_id: u32,
    /// Tells this server from others of the same name. Empty without a tunnel.
    server_identity: String,
    server_version_greeting: String,
    capabilities: u32,
    encrypted: bool,
    healthy: bool,
    made_temporary: bool,
    in_transaction: bool,
    value_error: Option<SqlDriverError>,
}

impl MysqlClient {
    pub fn connect(config: &SocketConfig) -> Result<Self, SqlDriverError> {
        sign_in(config, None)
    }

    fn open_with(config: &SocketConfig, sign_in: &Arc<SignIn>) -> Result<Self, SqlDriverError> {
        sql_http_tls::check_settings(&config.ssl)?;
        let pinned_tls = if config.ssl.mode != "disable" {
            let parsed_host = parse_host_for_tls(&config.host)?;
            Some(PinnedTls::new(&parsed_host, &config.ssl)?)
        } else {
            None
        };

        let tcp = sign_in.connect_config(config)?;
        let peer_addr = tcp.peer_addr().ok();
        let mut reader = BufReader::new(SocketStream::Plain(tcp));

        // 1. Read Initial Handshake v10 packet (seq 0).
        let (pkt, mut seq) = read_mysql_packet(&mut reader)?.ok_or_else(packet_too_large)?;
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
            | CLIENT_MULTI_RESULTS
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

                let SocketStream::Plain(sock) = reader.into_inner() else {
                    unreachable!();
                };
                let wrapped = tls.wrap_stream(sock)?;
                reader = BufReader::new(SocketStream::Tls(Box::new(wrapped)));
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
            peer_addr,
            connection_id: hs.connection_id,
            server_identity: String::new(),
            server_version_greeting: hs.server_version,
            capabilities: client_caps,
            encrypted,
            healthy: true,
            made_temporary: false,
            in_transaction: false,
            value_error: None,
        };

        // 3. Send HandshakeResponse41 and complete auth exchange.
        client.authenticate(config, &hs.scramble, &hs.auth_plugin, seq)?;
        if config.tunnel.is_some() {
            client.server_identity = client.read_server_identity()?;
        }
        if config.read_only {
            client.exec_query_discard("SET SESSION TRANSACTION READ ONLY")?;
        }
        client.set_io_timeout(None);
        Ok(client)
    }

    /// `SHOW` leaves out the variables a server does not have: MariaDB has no `server_uuid`.
    fn read_server_identity(&mut self) -> Result<String, SqlDriverError> {
        match self.query_all(
            "SHOW GLOBAL VARIABLES WHERE Variable_name IN \
             ('server_uuid', 'server_uid', 'server_id', 'hostname', 'port')",
        ) {
            Ok((_, rows, _)) => {
                let mut rows: Vec<_> = rows.iter().map(Value::to_string).collect();
                rows.sort_unstable();
                Ok(rows.concat())
            }
            // A server that refuses this can still run queries.
            Err(_) if self.healthy => Ok(String::new()),
            Err(err) => Err(err),
        }
    }

    pub fn is_encrypted(&self) -> bool {
        self.encrypted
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

    /// Puts the session of a read-only connection back in order after a statement.
    fn end_access(&mut self, access: Access) {
        let sql = match access {
            Access::ReadWrite => return,
            Access::ReadOnly => "ROLLBACK",
            Access::ConfirmedWrite => "SET SESSION TRANSACTION READ ONLY",
        };
        // A late cancel can end the first try.
        self.healthy &= (0..2).any(|_| self.healthy && self.exec_query_discard(sql).is_ok());
    }

    /// Reads what a killed statement still sends; the session is not reused if that takes too long.
    fn drain_remaining_text_rows(&mut self, deadline: Instant) {
        while let Ok((pkt, _)) = self.read_pkt() {
            if pkt.first() == Some(&0xff) {
                return;
            }
            if is_result_end(&pkt) {
                let _ = self.skip_more_results(pkt);
                return;
            }
            if Instant::now() > deadline {
                self.healthy = false;
                return;
            }
        }
    }

    /// Reaches the server that runs this session, even if its name now means another one. Through a
    /// tunnel the bastion looks the name up again, so `send_kill_query` checks who answered.
    fn side_config(&self, config: &SocketConfig) -> SocketConfig {
        SocketConfig {
            addrs: self.peer_addr.into_iter().collect(),
            database: None,
            read_only: false,
            connect_timeout: KILL_TIMEOUT,
            ..config.clone()
        }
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
        self.set_io_timeout(Some(edit_time_left(deadline)?));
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
                self.set_io_timeout(Some(edit_time_left(deadline)?));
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
            self.set_io_timeout(Some(edit_time_left(deadline)?));
            self.exec_query_discard("COMMIT")
                .map_err(|err| commit_error(err, self.healthy))?;
            Ok(statements.len())
        })();
        // A server that stopped answering will not answer this either.
        if res.is_err() && self.healthy {
            self.set_io_timeout(Some(CLOSE_TIMEOUT));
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
        config: &SocketConfig,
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
        // The greeting names the server's default plugin, not this user's, so the server still asks
        // for the right one when that default cannot be used here.
        let native = "mysql_native_password";
        let (plugin, auth_resp) =
            match compute_auth_response(initial_plugin, pw, initial_scramble, self.encrypted) {
                Ok(resp) if !initial_plugin.is_empty() => (initial_plugin, resp),
                _ => (
                    native,
                    compute_auth_response(native, pw, initial_scramble, self.encrypted)?,
                ),
            };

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
                "unknown",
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
                        "unknown",
                        format!("Unsupported MySQL auth continuation byte (0x{marker:02x})."),
                    ));
                }
                other => {
                    self.healthy = false;
                    return Err(SqlDriverError::connect(
                        "auth",
                        "unknown",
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
                if let Some(reason) = self.value_error.take() {
                    return Err(reason);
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
                self.skip_more_results(pkt)?;
                Ok(TextQueryStart::Ok {
                    affected_rows: affected,
                })
            }
            Some(0xff) => Err(self.server_error(&pkt).into_query_error()),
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
                        return Err(self.server_error(&eof_pkt).into_query_error());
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
            None => {
                self.healthy = false;
                Err(SqlDriverError::sql("Empty MySQL response packet."))
            }
        }
    }

    /// Notes whether the session is in a transaction; true when another result follows.
    fn end_result(&mut self, end: &[u8]) -> bool {
        let status = if end[0] == 0xfe && (self.capabilities & CLIENT_DEPRECATE_EOF) == 0 {
            // EOF: marker, warnings, status.
            end.get(3..5)
        } else {
            // OK: marker, affected rows, last insert id, status.
            skip_lenenc_int(end, 1)
                .and_then(|pos| skip_lenenc_int(end, pos))
                .and_then(|pos| end.get(pos..pos + 2))
        };
        let status = status.map_or(0, |b| u16::from_le_bytes([b[0], b[1]]));
        self.in_transaction = status & SERVER_STATUS_IN_TRANS != 0;
        status & SERVER_MORE_RESULTS_EXISTS != 0
    }

    fn server_error(&mut self, pkt: &[u8]) -> MysqlServerError {
        let err = parse_err_packet(pkt);
        self.healthy &= !err.ends_session();
        // An error carries no status, and one such as a deadlock rolls the transaction back.
        if self.in_transaction && self.healthy {
            let asked = self
                .write_pkt(0, b"\x03DO 0")
                .and_then(|()| self.read_pkt());
            if let Ok((end, _)) = asked
                && end.first() == Some(&0x00)
            {
                self.end_result(&end);
            }
        }
        err
    }

    /// A procedure can return several results and always ends with a status; the grid shows the
    /// first result, so the others are read and dropped.
    fn skip_more_results(&mut self, end: Vec<u8>) -> Result<(), SqlDriverError> {
        let shown = self.value_error.take();
        let skipped = self.read_more_results(end);
        self.value_error = shown;
        skipped
    }

    fn read_more_results(&mut self, mut end: Vec<u8>) -> Result<(), SqlDriverError> {
        while self.end_result(&end) {
            let mut pkt = self.read_pkt()?.0;
            if !matches!(pkt.first(), Some(0x00 | 0xff)) {
                let (columns, _) = read_lenenc_int(&pkt).ok_or_else(|| {
                    self.healthy = false;
                    SqlDriverError::sql("Malformed MySQL resultset column count.")
                })?;
                let eof = u64::from((self.capabilities & CLIENT_DEPRECATE_EOF) == 0);
                for _ in 0..columns.saturating_add(eof) {
                    self.read_pkt()?;
                }
                loop {
                    pkt = self.read_pkt()?.0;
                    if pkt.first() == Some(&0xff) || is_result_end(&pkt) {
                        break;
                    }
                }
            }
            if pkt.first() == Some(&0xff) {
                return Err(self.server_error(&pkt).into_query_error());
            }
            end = pkt;
        }
        Ok(())
    }

    fn read_next_text_row(
        &mut self,
        defs: &[MysqlColumnDef],
        names: &[String],
    ) -> Result<Option<Value>, SqlDriverError> {
        let (pkt, _) = self.read_row_pkt()?;
        if pkt.is_empty() {
            self.healthy = false;
            return Err(SqlDriverError::sql("Empty MySQL row packet."));
        }
        if pkt[0] == 0xff {
            return Err(self.server_error(&pkt).into_query_error());
        }
        if is_result_end(&pkt) {
            self.skip_more_results(pkt)?;
            return Ok(None);
        }
        let mut pos = 0usize;
        let mut vals = Vec::with_capacity(defs.len());
        for def in defs {
            if pkt.get(pos) == Some(&0xfb) {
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
            return Err(MysqlExecError::Server(self.server_error(&pkt)));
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
                self.skip_more_results(pkt)
                    .map_err(MysqlExecError::Driver)?;
                Ok((Vec::new(), Vec::new(), Some(affected)))
            }
            Some(0xff) => Err(MysqlExecError::Server(self.server_error(&pkt))),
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
                        return Err(MysqlExecError::Server(self.server_error(&eof_pkt)));
                    }
                }
                let columns: Vec<Value> = defs
                    .iter()
                    .map(|d| json!({ "name": d.name, "type": mysql_column_type(d) }))
                    .collect();
                let names: Vec<String> = defs.iter().map(|d| d.name.clone()).collect();
                let mut rows = Vec::new();
                loop {
                    let (rp, _) = self.read_row_pkt().map_err(MysqlExecError::Driver)?;
                    if is_result_end(&rp) {
                        self.skip_more_results(rp).map_err(MysqlExecError::Driver)?;
                        if let Some(reason) = self.value_error.take() {
                            return Err(MysqlExecError::Driver(reason));
                        }
                        break;
                    }
                    if rp.first() == Some(&0xff) {
                        return Err(MysqlExecError::Server(self.server_error(&rp)));
                    }
                    let row = parse_binary_row(&rp, &defs, &names).map_err(|e| {
                        self.healthy = false;
                        MysqlExecError::Driver(e)
                    })?;
                    rows.push(row);
                }
                Ok((columns, rows, None))
            }
            None => {
                self.healthy = false;
                Err(MysqlExecError::Driver(SqlDriverError::sql(
                    "Empty prepared statement response.",
                )))
            }
        }
    }

    fn write_pkt(&mut self, seq: u8, payload: &[u8]) -> Result<(), SqlDriverError> {
        write_mysql_packet(self.reader.get_mut(), seq, payload).inspect_err(|_| {
            self.healthy = false;
        })
    }

    /// A packet over the size limit is read past and comes back empty; `value_error` says why.
    fn read_pkt(&mut self) -> Result<(Vec<u8>, u8), SqlDriverError> {
        let pkt = read_mysql_packet(&mut self.reader).inspect_err(|_| {
            self.healthy = false;
        })?;
        Ok(pkt.unwrap_or_else(|| {
            self.value_error.get_or_insert_with(packet_too_large);
            (Vec::new(), 0)
        }))
    }

    /// The next row that fits, or the end of the result.
    fn read_row_pkt(&mut self) -> Result<(Vec<u8>, u8), SqlDriverError> {
        loop {
            let pkt = self.read_pkt()?;
            if !pkt.0.is_empty() || self.value_error.is_none() {
                return Ok(pkt);
            }
        }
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

/// Sends `KILL QUERY` over a short connection and waits until the server has carried it out.
/// SLEEP swallows one without an error, so a procedure can need several in a row.
fn send_kill_query(
    side: &SocketConfig,
    server_identity: &str,
    connection_id: u32,
    times: usize,
) -> Asked {
    let mut side = match MysqlClient::connect(side) {
        Ok(side) => side,
        Err(err) => return Asked::unsent(&err),
    };
    // The same id may belong to an unrelated session there.
    if side.server_identity != server_identity {
        side.quit();
        return Asked::Elsewhere;
    }
    side.set_io_timeout(Some(KILL_TIMEOUT));
    let kill = [
        &[COM_QUERY],
        format!("KILL QUERY {connection_id}").as_bytes(),
    ]
    .concat();
    let killed = (0..times)
        .try_for_each(|_| side.write_pkt(0, &kill))
        .and_then(|()| {
            (0..times).try_for_each(|_| match side.read_pkt()? {
                (answer, _) if answer.first() == Some(&0xff) => {
                    Err(parse_err_packet(&answer).into_query_error())
                }
                _ => Ok(()),
            })
        });
    let answered = side.healthy;
    side.quit();
    match killed {
        Ok(_) => Asked::Accepted,
        Err(_) if answered => Asked::Refused,
        Err(_) => Asked::Unconfirmed,
    }
}

// ------------------------------------------------------ Persistent sessions

impl SocketClient for MysqlClient {
    fn open(config: &SocketConfig, sign_in: &Arc<SignIn>) -> Result<Self, SqlDriverError> {
        Self::open_with(config, sign_in)
    }

    fn stream(&self) -> &SocketStream {
        self.reader.get_ref()
    }

    fn is_healthy(&self) -> bool {
        self.healthy
    }

    fn is_idle_alive(&mut self) -> bool {
        // An idle server only speaks to say goodbye.
        self.healthy
            && self.reader.buffer().is_empty()
            && self.reader.get_mut().is_idle_alive(|_| false)
    }

    fn in_transaction(&self) -> bool {
        self.in_transaction
    }

    fn name_context(&mut self) -> Result<String, SqlDriverError> {
        Self::name_context(self)
    }

    fn canceller(&self, config: &SocketConfig) -> Box<dyn FnMut() -> Asked + Send> {
        let (side, id) = (self.side_config(config), self.connection_id);
        let server = self.server_identity.clone();
        let mut times = 1;
        Box::new(move || {
            let asked = send_kill_query(&side, &server, id, times);
            times = KILL_BURST;
            asked
        })
    }

    /// A KILL that came too late ends the next statement instead, so give it one.
    fn settle_cancel(&mut self) {
        let _ = self.exec_query_discard("DO 0");
    }

    fn take_value_error(&mut self) -> Option<SqlDriverError> {
        self.value_error.take()
    }

    fn close(self) {
        self.quit();
    }
}

struct MysqlTextRows {
    side: SocketConfig,
    defs: Vec<MysqlColumnDef>,
    names: Vec<String>,
    access: Access,
}

impl ServerRows<MysqlClient> for MysqlTextRows {
    fn next_row(&mut self, client: &mut MysqlClient) -> Result<Option<Value>, SqlDriverError> {
        let row = client.read_next_text_row(&self.defs, &self.names);
        if !matches!(row, Ok(Some(_))) {
            client.end_access(self.access);
        }
        row
    }

    fn close(&mut self, client: &mut MysqlClient) {
        let asked = send_kill_query(&self.side, &client.server_identity, client.connection_id, 1);
        if asked == Asked::Unconfirmed {
            // It could still end the next statement of this session.
            client.healthy = false;
            return;
        }
        client.drain_remaining_text_rows(Instant::now() + CLOSE_TIMEOUT);
        if client.healthy {
            client.settle_cancel();
        }
        client.end_access(self.access);
    }
}

pub type MysqlSessionPool = SessionPool<MysqlClient>;

impl SessionPool<MysqlClient> {
    pub fn run_query(
        &self,
        session_id: &str,
        config: &SocketConfig,
        sql: &str,
        host_read_write: bool,
        control: &RunControl,
    ) -> Result<HttpQueryResult, SqlDriverError> {
        control.describe("mysql", sql);
        self.run(session_id, config, control, |client| {
            client.made_temporary |= may_create_mysql_temporary_table(sql);
            let access = Access::of(config, host_read_write);
            match access {
                Access::ReadWrite => {}
                Access::ReadOnly => {
                    client.exec_query_discard("SET SESSION TRANSACTION READ ONLY")?;
                    client.exec_query_discard("START TRANSACTION READ ONLY")?;
                }
                Access::ConfirmedWrite => {
                    client.exec_query_discard("SET SESSION TRANSACTION READ WRITE")?;
                }
            }
            let start = client.start_text_query(sql);
            if !matches!(start, Ok(TextQueryStart::Rows { .. })) {
                client.end_access(access);
            }
            Ok(match start? {
                TextQueryStart::Ok { affected_rows } => Started::Whole {
                    columns: Vec::new(),
                    rows: Vec::new(),
                    affected_rows: Some(affected_rows),
                },
                TextQueryStart::Rows {
                    defs,
                    columns,
                    names,
                } => Started::Rows {
                    columns,
                    rows: MysqlTextRows {
                        side: client.side_config(config),
                        defs,
                        names,
                        access,
                    },
                },
            })
        })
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

/// EOF or OK packet after the last row; a row that starts with 0xfe holds a value of 16 MiB or more.
fn is_result_end(pkt: &[u8]) -> bool {
    pkt.first() == Some(&0xfe) && pkt.len() < 0x0100_0000
}

fn skip_lenenc_int(buf: &[u8], pos: usize) -> Option<usize> {
    read_lenenc_int(buf.get(pos..)?).map(|(_, used)| pos + used)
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

fn packet_too_large() -> SqlDriverError {
    SqlDriverError::sql(format!(
        "A MySQL packet exceeded the {} MB limit.",
        MAX_MYSQL_PACKET_BYTES / (1024 * 1024)
    ))
}

/// `None` for a packet over the size limit, which is read to its end so the next one is in step.
fn read_mysql_packet<R: Read>(r: &mut R) -> Result<Option<(Vec<u8>, u8)>, SqlDriverError> {
    const MAX_CHUNK: usize = 0xff_ffff;
    let mut out = Vec::new();
    let mut too_large = false;
    let last_seq = loop {
        let mut hdr = [0u8; 4];
        r.read_exact(&mut hdr).map_err(|e| classify_io_error(&e))?;
        let len = u32::from_le_bytes([hdr[0], hdr[1], hdr[2], 0]) as usize;
        too_large |= out.len() + len > MAX_MYSQL_PACKET_BYTES;
        if too_large {
            out = Vec::new();
            skip_bytes(r, len as u64).map_err(|e| classify_io_error(&e))?;
        } else if len > 0 {
            let start = out.len();
            out.resize(start + len, 0);
            r.read_exact(&mut out[start..])
                .map_err(|e| classify_io_error(&e))?;
        }
        if len < MAX_CHUNK {
            break hdr[3];
        }
    };
    Ok((!too_large).then_some((out, last_seq)))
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
        "mysql_clear_password" | "sha256_password" => {
            if !encrypted {
                return Err(SqlDriverError::connect(
                    "auth",
                    "tls-unsupported",
                    format!("{plugin} requires TLS."),
                ));
            }
            let mut out = password.as_bytes().to_vec();
            out.push(0);
            Ok(out)
        }
        other => Err(SqlDriverError::connect(
            "auth",
            "unknown",
            format!("Unsupported MySQL authentication plugin: {other}"),
        )),
    }
}

/// FIPS 180-4 SHA-1 solely for `mysql_native_password` authentication.
pub(crate) fn sha1_digest(input: &[u8]) -> [u8; 20] {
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
    use std::net::{Shutdown, TcpStream};
    use std::sync::Arc;
    use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
    use std::sync::mpsc;
    use std::thread;

    use super::*;

    fn read_packet<R: Read>(r: &mut R) -> Result<(Vec<u8>, u8), SqlDriverError> {
        read_mysql_packet(r)?.ok_or_else(packet_too_large)
    }
    use crate::sql_http::SslConfig;
    use crate::sql_postgres::hex_lower;
    use std::io;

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

        let Ok((auth_pkt, seq)) = read_packet(&mut stream) else {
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

        while let Ok((pkt, _)) = read_packet(&mut stream) {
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

    fn cfg(addr: SocketAddr, pw: &str, ssl_mode: &str) -> SocketConfig {
        SocketConfig {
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
            allow_private_host: true,
            tunnel: None,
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
        assert!(ctl2.failure(err).cancelled);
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
            let (auth_pkt, _) = read_packet(&mut r).unwrap();
            let sent_caps =
                u32::from_le_bytes([auth_pkt[0], auth_pkt[1], auth_pkt[2], auth_pkt[3]]);
            assert_ne!(sent_caps & CLIENT_FOUND_ROWS, 0);
            assert_ne!(sent_caps & CLIENT_PLUGIN_AUTH_LENENC_CLIENT_DATA, 0);
            write_mysql_packet(&mut s, 2, &[0x00, 0x00, 0x00, 0x02, 0x00, 0x00, 0x00]).unwrap();

            // Text query returning 1 row + 12-byte 0xfe OK-EOF with info string.
            let _ = read_packet(&mut r).unwrap();
            write_mysql_packet(&mut s, 1, &[1]).unwrap();
            write_mysql_packet(&mut s, 2, &mock_col_def("name", 0xfd)).unwrap();
            let mut row = Vec::new();
            write_lenenc_str_test(&mut row, b"ok");
            write_mysql_packet(&mut s, 3, &row).unwrap();
            write_mysql_packet(&mut s, 4, &mock_ok_eof_with_info("info-ok")).unwrap();

            // Query 1044 -> query error (step: None).
            let _ = read_packet(&mut r).unwrap();
            write_mysql_packet(&mut s, 1, &mock_err_pkt(1044, "Access denied to db")).unwrap();

            // Prepared statement returning 1 binary row + 12-byte 0xfe OK-EOF.
            let _ = read_packet(&mut r).unwrap(); // COM_STMT_PREPARE
            write_mysql_packet(&mut s, 1, &[0x00, 1, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0]).unwrap();
            write_mysql_packet(&mut s, 2, &mock_col_def("v", 0xfd)).unwrap();
            let _ = read_packet(&mut r).unwrap(); // COM_STMT_EXECUTE
            write_mysql_packet(&mut s, 1, &[1]).unwrap();
            write_mysql_packet(&mut s, 2, &mock_col_def("v", 0xfd)).unwrap();
            let mut brow = vec![0x00, 0x00]; // header + null bitmap
            write_lenenc_str_test(&mut brow, b"bin");
            write_mysql_packet(&mut s, 3, &brow).unwrap();
            write_mysql_packet(&mut s, 4, &mock_ok_eof_with_info("bin-info")).unwrap();
            let _ = read_packet(&mut r).unwrap(); // COM_STMT_CLOSE

            // OOM column count packet (0xfe + u64::MAX) must fail cleanly without panic.
            let _ = read_packet(&mut r).unwrap();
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
            let _ = read_packet(&mut r).unwrap();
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
    fn a_procedure_that_outlives_a_kill_gets_many_and_its_session_stays() {
        let caps = CLIENT_PROTOCOL_41
            | CLIENT_SECURE_CONNECTION
            | CLIENT_PLUGIN_AUTH
            | CLIENT_DEPRECATE_EOF;
        /// Signs in and answers each statement with OK, or with what `special` says.
        fn serve(sock: TcpStream, caps: u32, mut special: impl FnMut(&str) -> Option<Vec<u8>>) {
            let (mut sock, mut reader) = (sock.try_clone().unwrap(), BufReader::new(sock));
            let hello = mock_handshake_v10(caps, "mysql_native_password");
            write_mysql_packet(&mut sock, 0, &hello).unwrap();
            let ok = vec![0, 0, 0, 2, 0, 0, 0];
            read_packet(&mut reader).unwrap();
            write_mysql_packet(&mut sock, 2, &ok).unwrap();
            while let Ok((packet, _)) = read_packet(&mut reader) {
                if packet[0] != COM_QUERY {
                    break;
                }
                let sql = String::from_utf8_lossy(&packet[1..]).into_owned();
                let answer = special(&sql).unwrap_or_else(|| ok.clone());
                if write_mysql_packet(&mut sock, 1, &answer).is_err() {
                    break;
                }
            }
        }
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let (many, killed) = mpsc::channel();
        let (log, statements) = mpsc::channel();
        let server = thread::spawn(move || {
            let (session, _) = listener.accept().unwrap();
            let session = thread::spawn(move || {
                let interrupted = b"\xff\x25\x05#70100Query execution was interrupted";
                let mut rollbacks = 0;
                serve(session, caps, |sql| {
                    log.send(sql.to_string()).unwrap();
                    rollbacks += usize::from(sql == "ROLLBACK");
                    let ends = match sql {
                        "CALL p()" => killed.recv_timeout(Duration::from_secs(5)).is_ok(),
                        // The last KILL came late.
                        "ROLLBACK" => rollbacks == 1,
                        _ => false,
                    };
                    ends.then(|| interrupted.to_vec())
                });
            });
            let mut counts = Vec::new();
            for _ in 0..2 {
                let (side, _) = listener.accept().unwrap();
                let mut kills = 0;
                serve(side, caps, |sql| {
                    kills += usize::from(sql == "KILL QUERY 99");
                    if kills == KILL_BURST {
                        many.send(()).unwrap();
                    }
                    None
                });
                counts.push(kills);
            }
            session.join().unwrap();
            counts
        });
        let pool = MysqlSessionPool::default();
        let mut config = cfg(addr, "", "disable");
        config.read_only = true;
        let control = Arc::new(RunControl::new("c"));
        let stopper = Arc::clone(&control);
        let stop = thread::spawn(move || {
            while !stopper.was_sent() {
                thread::sleep(Duration::from_millis(2));
            }
            thread::sleep(Duration::from_millis(50));
            stopper.cancel();
        });
        assert!(
            pool.run_query("c", &config, "CALL p()", false, &control)
                .is_err()
        );
        stop.join().unwrap();
        let next = RunControl::new("c");
        pool.run_query("c", &config, "DO 1", false, &next).unwrap();
        pool.stop_all();
        assert_eq!(server.join().unwrap(), [1, KILL_BURST]);
        // A new session would have found nobody to sign it in.
        assert!(statements.iter().any(|sql| sql == "DO 1"));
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
            let _ = read_packet(&mut r1).unwrap();
            write_mysql_packet(&mut s1, 2, &[0x00, 0x00, 0x00, 0x02, 0x00, 0x00, 0x00]).unwrap();

            // Query 1: send 20 text rows + OK-EOF (client drops after reading 1 row).
            let _ = read_packet(&mut r1).unwrap();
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
            let _ = read_packet(&mut kr).unwrap();
            write_mysql_packet(&mut ks, 2, &[0x00, 0x00, 0x00, 0x02, 0x00, 0x00, 0x00]).unwrap();
            let (kill_pkt, _) = read_packet(&mut kr).unwrap();
            let kill_sql = String::from_utf8_lossy(&kill_pkt[1..]).into_owned();
            kill_tx.send(kill_sql).unwrap();
            write_mysql_packet(&mut ks, 1, &[0x00, 0x00, 0x00, 0x02, 0x00, 0x00, 0x00]).unwrap();
            let _ = read_packet(&mut kr); // COM_QUIT

            // A statement that absorbs the KILL if it came late.
            let _ = read_packet(&mut r1).unwrap();
            write_mysql_packet(&mut s1, 1, &[0x00, 0x00, 0x00, 0x02, 0x00, 0x00, 0x00]).unwrap();

            // Same Connection 1 serves CREATE TEMPORARY TABLE + name_context (SELECT DATABASE()).
            let _ = read_packet(&mut r1).unwrap();
            write_mysql_packet(&mut s1, 1, &[0x00, 0x00, 0x00, 0x02, 0x00, 0x00, 0x00]).unwrap();
            let _ = read_packet(&mut r1).unwrap();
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
            let _ = read_packet(&mut r2).unwrap();
            write_mysql_packet(&mut s2, 2, &[0x00, 0x00, 0x00, 0x02, 0x00, 0x00, 0x00]).unwrap();
            let _ = read_packet(&mut r2).unwrap();
            write_mysql_packet(&mut s2, 1, &[0x00, 0x00, 0x00, 0x02, 0x00, 0x00, 0x00]).unwrap();
            let _ = read_packet(&mut r2); // COM_QUIT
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

    /// Signs in one client, answers each packet with the next of `replies`, and returns the last
    /// packet it read.
    fn scripted_mysql(
        replies: Vec<Vec<Vec<u8>>>,
    ) -> (SocketAddr, std::thread::JoinHandle<Vec<u8>>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let server = thread::spawn(move || {
            let caps = CLIENT_PROTOCOL_41
                | CLIENT_SECURE_CONNECTION
                | CLIENT_PLUGIN_AUTH
                | CLIENT_DEPRECATE_EOF;
            let (mut sock, _) = listener.accept().unwrap();
            let greeting = mock_handshake_v10(caps, "mysql_native_password");
            write_mysql_packet(&mut sock, 0, &greeting).unwrap();
            let mut reader = BufReader::new(sock.try_clone().unwrap());
            read_packet(&mut reader).unwrap();
            write_mysql_packet(&mut sock, 2, &ok_status(0x0002)).unwrap();
            for reply in replies {
                read_packet(&mut reader).unwrap();
                for (i, packet) in reply.iter().enumerate() {
                    write_mysql_packet(&mut sock, i as u8 + 1, packet).unwrap();
                }
            }
            // Then it only listens, until the client goes.
            let last = read_packet(&mut reader).map_or(Vec::new(), |p| p.0);
            let _ = reader.read(&mut [0; 1]);
            last
        });
        (addr, server)
    }

    fn ok_status(status: u16) -> Vec<u8> {
        let [low, high] = status.to_le_bytes();
        vec![0x00, 0, 0, low, high, 0, 0]
    }

    fn one_column(value: &str, status: u16) -> Vec<Vec<u8>> {
        let mut row = Vec::new();
        write_lenenc_str_test(&mut row, value.as_bytes());
        let mut end = ok_status(status);
        end[0] = 0xfe;
        vec![vec![1], mock_col_def("n", 0xfd), row, end]
    }

    #[test]
    fn a_geometry_stays_base64_however_large_or_nested_it_is() {
        let mut column = parse_column_def(&mock_col_def("g", 0xff)).unwrap();
        column.charset = BINARY_CHARSET;
        // A line of a million points would take far more memory as one object per point.
        let line = [
            &[0, 0, 0, 0, 1, 2, 0, 0, 0],
            1_000_000_u32.to_le_bytes().as_slice(),
        ]
        .concat();
        let large = [line, vec![0; 16_000_000]].concat();
        let nested = [vec![0; 4], [1, 7, 0, 0, 0, 1, 0, 0, 0].repeat(100_000)].concat();
        for raw in [large, nested] {
            assert_eq!(decode_mysql_text_cell(&raw, &column), base64_encode(&raw));
        }
    }

    #[test]
    fn a_row_over_the_limit_keeps_the_session_and_its_transaction() {
        let mut large = one_column("fits", 0x0003);
        large.insert(3, vec![b'x'; MAX_MYSQL_PACKET_BYTES + 1]);
        let started = vec![ok_status(0x0003)];
        let (addr, server) = scripted_mysql(vec![
            started,
            large.clone(),
            one_column("next", 0x0003),
            large,
        ]);
        let pool = MysqlSessionPool::default();
        let config = cfg(addr, "", "disable");
        let run = |sql: &str| {
            let control = RunControl::new("c");
            control.set_writes(true);
            let started = pool.run_query("c", &config, sql, false, &control);
            let rows = started.and_then(|answer| answer.rows.collect::<Result<Vec<_>, _>>());
            rows.map_err(|err| control.failure(err).message)
        };
        run("START TRANSACTION").unwrap();
        let reason = run("SELECT n FROM t FOR UPDATE").unwrap_err();
        assert!(
            reason.contains("The statement finished") && reason.contains("64 MB"),
            "{reason}"
        );
        assert_eq!(run("SELECT n").unwrap(), [json!({ "n": "next" })]);
        run("SELECT n FROM t FOR UPDATE").unwrap_err();
        pool.stop_all();
        server.join().unwrap();
    }

    #[test]
    fn an_error_that_ends_the_transaction_is_noticed() {
        for (status, still_open) in [(0x0002, false), (0x0003, true)] {
            let (addr, server) = scripted_mysql(vec![
                vec![ok_status(0x0003)],
                vec![mock_err_pkt(1213, "Deadlock found")],
                vec![ok_status(status)],
            ]);
            let mut client = MysqlClient::connect(&cfg(addr, "", "disable")).unwrap();
            client.exec_query_discard("BEGIN").unwrap();
            let err = client.exec_query_discard("UPDATE t SET a = 1").unwrap_err();
            assert_eq!(err.message, "Deadlock found");
            assert_eq!(client.in_transaction(), still_open);
            client.quit();
            assert_eq!(server.join().unwrap(), [COM_QUIT]);
        }
    }

    #[test]
    fn a_server_that_stalls_after_sign_in_does_not_hang_a_read_only_connection() {
        let (addr, server) = scripted_mysql(Vec::new());
        let config = SocketConfig {
            read_only: true,
            connect_timeout: Duration::from_millis(300),
            ..cfg(addr, "", "disable")
        };
        let started = Instant::now();
        assert!(MysqlClient::connect(&config).err().unwrap().timed_out);
        assert!(started.elapsed() < Duration::from_secs(3));
        assert_eq!(server.join().unwrap()[0], COM_QUERY);
    }

    #[test]
    fn a_confirmed_write_streams_its_rows_and_then_goes_back_to_read_only() {
        let ok = || vec![ok_status(0x0002)];
        let (addr, server) = scripted_mysql(vec![ok(), ok(), one_column("deleted", 0x0002), ok()]);
        let mut config = cfg(addr, "", "disable");
        config.read_only = true;
        let pool = MysqlSessionPool::default();
        let sql = "DELETE FROM t RETURNING n";
        let mut answer = pool
            .run_query("c", &config, sql, true, &RunControl::new("c"))
            .unwrap();
        assert!(!server.is_finished());
        assert_eq!(
            answer.rows.next().unwrap().unwrap(),
            json!({ "n": "deleted" })
        );
        assert!(answer.rows.next().is_none());
        drop(answer);
        pool.stop_all();
        // All four statements were sent before the goodbye, the last one to end the write access.
        assert_eq!(server.join().unwrap(), [COM_QUIT]);
    }

    #[test]
    fn an_edit_on_a_silent_server_ends_at_its_deadline() {
        let ok = || vec![ok_status(0x0003)];
        let (addr, server) = scripted_mysql(vec![ok(), ok(), ok()]);
        let mut client = MysqlClient::connect(&cfg(addr, "", "disable")).unwrap();
        let edit = RowEditStatement {
            sql: "UPDATE t SET a = ?".into(),
            params: vec![Some("1".into())],
        };
        let started = Instant::now();
        let err = client.apply_edits(&[edit], started + Duration::from_millis(300));
        assert!(matches!(
            err.unwrap_err().edit,
            Some(RowEditFailure::TooSlow)
        ));
        assert!(started.elapsed() < Duration::from_secs(3));
        assert!(!client.is_healthy());
        drop(client);
        assert_eq!(server.join().unwrap()[0], COM_STMT_PREPARE);
    }

    /// Signs in clients of a server whose default plugin is `greeting`; each user has `plugin`.
    /// Returns the plugin of the first answer and the answer to the switch.
    fn switched_sign_in(
        greeting: &'static str,
        plugin: &'static str,
    ) -> (Vec<u8>, Option<Vec<u8>>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let server = thread::spawn(move || {
            let caps = CLIENT_PROTOCOL_41 | CLIENT_SECURE_CONNECTION | CLIENT_PLUGIN_AUTH;
            let (mut sock, _) = listener.accept().unwrap();
            write_mysql_packet(&mut sock, 0, &mock_handshake_v10(caps, greeting)).unwrap();
            let (first, _) = read_packet(&mut sock).unwrap();
            let switch = [b"\xfe", plugin.as_bytes(), b"\0", &[7; 20], b"\0"].concat();
            write_mysql_packet(&mut sock, 2, &switch).unwrap();
            let second = read_packet(&mut sock).ok().map(|p| p.0);
            let _ = write_mysql_packet(&mut sock, 4, &ok_status(0x0002));
            let _ = sock.read(&mut [0; 1]);
            (first, second)
        });
        let _ = MysqlClient::connect(&cfg(addr, "pw-in-clear", "disable"));
        server.join().unwrap()
    }

    #[test]
    fn a_greeting_plugin_that_cannot_be_used_waits_for_the_one_of_the_user() {
        for greeting in ["sha256_password", "authentication_ldap_sasl", ""] {
            let (first, second) = switched_sign_in(greeting, "caching_sha2_password");
            assert!(first.ends_with(b"mysql_native_password\0"), "{greeting}");
            let hash =
                compute_auth_response("caching_sha2_password", "pw-in-clear", &[7; 20], false);
            assert_eq!(second, hash.ok());
            // Without TLS the password itself never goes out, whoever asks for it.
            for clear in ["sha256_password", "mysql_clear_password"] {
                let (first, second) = switched_sign_in(greeting, clear);
                assert!(!first.windows(11).any(|w| w == b"pw-in-clear"));
                assert_eq!(second, None);
            }
        }
    }

    #[test]
    fn a_result_whose_kill_was_not_confirmed_ends_its_session() {
        let (addr, server) = scripted_mysql(vec![one_column("first", 0x0002)]);
        let mut client = MysqlClient::connect(&cfg(addr, "", "disable")).unwrap();
        let start = client.start_text_query("SELECT n").unwrap();
        let TextQueryStart::Rows { defs, names, .. } = start else {
            panic!("expected rows");
        };
        // Takes the KILL and never says what became of it.
        let (side, killer) = scripted_mysql(Vec::new());
        let mut rows = MysqlTextRows {
            side: cfg(side, "", "disable"),
            defs,
            names,
            access: Access::ReadWrite,
        };
        rows.close(&mut client);
        assert!(!client.is_healthy());
        drop(client);
        server.join().unwrap();
        assert!(killer.join().unwrap().starts_with(b"\x03KILL QUERY"));
    }

    #[test]
    fn a_procedure_shows_its_first_result_and_leaves_no_reply_behind() {
        let mut call = one_column("first", 0x000A);
        call.extend(one_column("second", 0x000A));
        call.push(ok_status(0x0002));
        let (addr, server) = scripted_mysql(vec![call, one_column("next", 0x0002)]);
        let mut client = MysqlClient::connect(&cfg(addr, "", "disable")).unwrap();
        let (_, rows, _) = client.query_all("CALL two_results()").unwrap();
        assert_eq!(rows, [json!({ "n": "first" })]);
        let (_, rows, _) = client.query_all("SELECT n").unwrap();
        assert_eq!(rows, [json!({ "n": "next" })]);
        client.quit();
        assert_eq!(server.join().unwrap(), [COM_QUIT]);
    }

    #[test]
    fn the_session_knows_its_transaction_and_when_the_server_ends_it() {
        let killed = vec![mock_err_pkt(3169, "Session was killed")];
        let replies = vec![vec![ok_status(0x0003)], vec![ok_status(0x0002)], killed];
        let (addr, server) = scripted_mysql(replies);
        let mut client = MysqlClient::connect(&cfg(addr, "", "disable")).unwrap();
        client.query_all("BEGIN").unwrap();
        assert!(client.in_transaction());
        client.query_all("COMMIT").unwrap();
        assert!(!client.in_transaction());
        assert!(client.query_all("SELECT 1").is_err());
        assert!(!client.is_healthy());
        client.quit();
        server.join().unwrap();
    }

    #[test]
    fn a_kill_goes_to_the_server_that_runs_the_session() {
        let (addr, server) = scripted_mysql(Vec::new());
        let config = cfg(addr, "", "disable");
        let client = MysqlClient::connect(&config).unwrap();
        let moved = SocketConfig {
            addrs: vec!["127.0.0.2:1".parse().unwrap()],
            ..config
        };
        assert_eq!(client.side_config(&moved).addrs, [addr]);
        client.quit();
        server.join().unwrap();
    }

    #[test]
    fn a_kill_through_a_tunnel_is_sent_only_to_the_server_of_the_session() {
        use crate::sql_ssh::{
            SshTunnel,
            tests::{MockSshAuth, MockSshServer, config as ssh},
        };
        let bastion = MockSshServer::spawn(MockSshAuth::Password("pw".into()));
        let keys = vec![bastion.known_key()];
        let tunnel = SshTunnel::connect(&ssh(&[(&bastion, keys)], None)).unwrap();
        let refused = vec![mock_err_pkt(1142, "SHOW command denied")];
        for (session, side, asked) in [
            (one_column("a", 2), one_column("a", 2), Asked::Accepted),
            (one_column("a", 2), one_column("b", 2), Asked::Elsewhere),
            (one_column("a", 2), refused.clone(), Asked::Elsewhere),
            (refused.clone(), refused.clone(), Asked::Accepted),
        ] {
            let (addr, server) = scripted_mysql(vec![session]);
            let mut config = cfg(addr, "", "disable");
            config.tunnel = Some(Arc::clone(&tunnel));
            let client = MysqlClient::connect(&config).unwrap();
            // The bastion now finds this one under the same name.
            let killed = asked == Asked::Accepted;
            let mut replies = vec![side];
            replies.extend(killed.then(|| vec![ok_status(2)]));
            let (addr, other) = scripted_mysql(replies);
            config.port = addr.port();
            assert_eq!(client.canceller(&config)(), asked);
            assert_eq!(other.join().unwrap(), [COM_QUIT]);
            client.quit();
            server.join().unwrap();
        }
    }
}
