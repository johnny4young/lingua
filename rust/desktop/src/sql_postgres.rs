//! Native PostgreSQL v3.0 wire-protocol client and persistent session pool for `rust/desktop`.
//!
//! Uses DNS-pinned TCP sockets upgraded via `sql_http_tls::PinnedTls` (`rustls`),
//! supports Cleartext / MD5 / SCRAM-SHA-256 authentication, persistent per-connection
//! sessions, server-side portal streaming (`Execute(max_rows)`), out-of-band `CancelRequest`,
//! `EXPLAIN (FORMAT JSON)` row estimation, full `pg_catalog` introspection, and transactional
//! row edits with `lock_timeout` / `statement_timeout` and conflict detection.

use std::collections::VecDeque;
use std::io::{self, BufReader, Read, Write};
use std::net::SocketAddr;
use std::sync::Arc;
use std::time::{Duration, Instant};

use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use crate::fs_ops::base64_encode;
use crate::sql_engine::{
    ROW_EDIT_BUDGET_MS, RowEditFailure, RowEditStatement, RunControl, SqlDriverError, SqlEditError,
    SqlIntrospectRequest,
};
use crate::sql_http::{
    HttpQueryResult, explain_row_estimate, introspect_postgres_remote, postgres_column_type,
    postgres_text_cell, row_object,
};
use crate::sql_http_tls::{self, PinnedTls};
use crate::sql_socket::{
    Access, Asked, CLOSE_TIMEOUT, ServerRows, SessionPool, SignIn, SocketClient, SocketConfig,
    SocketStream, Started, classify_io_error, commit_error, driver_to_edit_err, edit_time_left,
    parse_host_for_tls, probe_server_target, sign_in, skip_bytes, wait_while_alive,
};
use crate::sql_ssh::SshTunnel;
use crate::sql_tcp::Socket;

const MAX_PG_MESSAGE_BYTES: usize = if cfg!(test) { 4 } else { 64 } * 1024 * 1024;
/// The first batch is small; what its rows weigh sets the size of the next ones.
const FIRST_BATCH_ROWS: u32 = 50;
const MAX_BATCH_ROWS: u32 = 500;
/// What a batch should weigh, and how much of the first one is read before its rows are shown.
const BATCH_BYTES: usize = 4 * 1024 * 1024;
/// Length 8, then the magic number 80877103.
const SSL_REQUEST: [u8; 8] = [0, 0, 0, 8, 0x04, 0xd2, 0x16, 0x2f];
/// How long a batch that nobody reads may take to end inside the user's transaction.
const BATCH_LIMIT: Duration = Duration::from_mins(30);
const CANCEL_TIMEOUT: Duration = Duration::from_secs(3);
/// Stands for a row that was too large to keep; no server message has this type.
const SKIPPED_ROW: u8 = 0;
const EDIT_LOCK_WAIT_S: u64 = 10;
const MAX_SCRAM_ITERATIONS: u32 = 1_000_000;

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
            "57P01" | "57P02" | "57P03" => SqlDriverError::connect("server", "unreachable", msg),
            _ => SqlDriverError::sql(msg),
        }
    }
}

pub struct PgClient {
    reader: BufReader<SocketStream>,
    peer_addr: Option<SocketAddr>,
    tunnel: Option<Arc<SshTunnel>>,
    target_host: String,
    target_port: u16,
    backend_pid: i32,
    backend_secret: i32,
    encrypted: bool,
    healthy: bool,
    server_version_param: Option<String>,
    tx_status: u8,
    value_error: Option<SqlDriverError>,
}

impl PgClient {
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
        let (stream, encrypted) = match pinned_tls {
            None => (SocketStream::Plain(tcp), false),
            Some(tls) => match request_tls(tcp, &tls)? {
                Ok(tls) => (tls, true),
                Err(tcp) if config.ssl.mode == "prefer" => (SocketStream::Plain(tcp), false),
                Err(_) => {
                    return Err(SqlDriverError::connect(
                        "tls",
                        "tls-unsupported",
                        "The server does not support SSL connections.",
                    ));
                }
            },
        };

        let mut client = Self {
            reader: BufReader::new(stream),
            peer_addr,
            tunnel: config.tunnel.clone(),
            target_host: config.host.clone(),
            target_port: config.port,
            backend_pid: 0,
            backend_secret: 0,
            encrypted,
            healthy: true,
            server_version_param: None,
            tx_status: b'I',
            value_error: None,
        };

        client.startup_and_auth(config)?;
        if config.read_only {
            client.exec_simple("SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY")?;
        }
        // Clear connect timeout; queries use per-run watchdog + CancelRequest instead.
        client.set_io_timeout(None);
        Ok(client)
    }

    pub fn is_encrypted(&self) -> bool {
        self.encrypted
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
        self.set_io_timeout(Some(edit_time_left(deadline)?));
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
                self.set_io_timeout(Some(edit_time_left(deadline)?));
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
            self.set_io_timeout(Some(edit_time_left(deadline)?));
            self.commit()
                .map_err(|err| commit_error(err, self.healthy))?;
            Ok(statements.len())
        })();
        // A server that stopped answering will not answer this either.
        if res.is_err() && self.healthy {
            self.set_io_timeout(Some(CLOSE_TIMEOUT));
            let _ = self.exec_simple("ROLLBACK");
        }
        res
    }

    /// Commits, unless the server rolls back because the transaction had already failed.
    fn commit(&mut self) -> Result<(), SqlDriverError> {
        if self.exec_simple_tag("COMMIT")? == "ROLLBACK" {
            return Err(rolled_back_error());
        }
        Ok(())
    }

    /// Ends the transaction that a run opened around its statement.
    fn end_access(&mut self, access: Access, failed: bool) -> Result<(), SqlDriverError> {
        let ended = match access {
            Access::ReadWrite => return Ok(()),
            Access::ConfirmedWrite if !failed => self.commit(),
            _ => Ok(()),
        };
        let open = failed || access == Access::ReadOnly || self.tx_status != b'I';
        if open {
            // A late cancel can end the first try.
            self.healthy &= (0..2).any(|_| self.healthy && self.exec_simple("ROLLBACK").is_ok());
        }
        ended
    }

    pub fn terminate(mut self) {
        let _ = self.write_all_flushed(&[b'X', 0, 0, 0, 4]);
    }

    // --------------------------------------------------- Protocol internals

    fn startup_and_auth(&mut self, config: &SocketConfig) -> Result<(), SqlDriverError> {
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
                            "unknown",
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
                                    "unknown",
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
                                    "unknown",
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
                                    "unknown",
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
                                    "unknown",
                                    "Invalid UTF-8 in SCRAM server-first message.",
                                )
                            })?;
                            let scram = scram_state.as_mut().ok_or_else(|| {
                                SqlDriverError::connect(
                                    "auth",
                                    "unknown",
                                    "Unexpected SCRAM continue message.",
                                )
                            })?;
                            if scram.expected_server_sig.is_some() {
                                self.healthy = false;
                                return Err(SqlDriverError::connect(
                                    "auth",
                                    "unknown",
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
                                    "unknown",
                                    "Invalid UTF-8 in SCRAM server-final message.",
                                )
                            })?;
                            let scram = scram_state.as_ref().ok_or_else(|| {
                                SqlDriverError::connect(
                                    "auth",
                                    "unknown",
                                    "Unexpected SCRAM final message.",
                                )
                            })?;
                            scram.verify_server_final(server_final)?;
                            scram_verified = true;
                        }
                        other => {
                            return Err(SqlDriverError::connect(
                                "auth",
                                "unknown",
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
                            "unknown",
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
        self.exec_simple_tag(sql).map(|_| ())
    }

    /// Returns the tag of the last command, such as `COMMIT`.
    fn exec_simple_tag(&mut self, sql: &str) -> Result<String, SqlDriverError> {
        if sql.contains('\0') {
            return Err(SqlDriverError::sql(
                "SQL statement cannot contain NUL bytes.",
            ));
        }
        let mut payload = Vec::with_capacity(sql.len() + 1);
        push_cstr(&mut payload, sql);
        self.write_msg_flushed(b'Q', &payload)?;
        let mut err: Option<PgServerError> = None;
        let mut command = String::new();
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
                b'C' => command = read_cstr(&body).to_string(),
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
                    return Ok(command);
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
        // No Close here: a COPY would take it as an error and leave two replies to one Sync.
        append_execute(&mut buf, "", 0);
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
                    if let Some(reason) = self.value_error.take() {
                        return Err(PgExecError::Driver(reason));
                    }
                    let columns = fields_to_metadata(&fields);
                    return Ok((columns, rows, affected));
                }
                _ => {}
            }
        }
    }

    fn start_portal(
        &mut self,
        sql: &str,
        access: Access,
        config: &SocketConfig,
    ) -> Result<PortalStart, SqlDriverError> {
        if sql.contains('\0') {
            return Err(SqlDriverError::sql(
                "SQL statement cannot contain NUL bytes.",
            ));
        }
        match access {
            Access::ReadWrite => {}
            Access::ReadOnly => self.exec_simple("BEGIN READ ONLY")?,
            Access::ConfirmedWrite => self.exec_simple("BEGIN READ WRITE")?,
        }
        let mut buf = Vec::new();
        append_parse(&mut buf, "", sql);
        append_bind(&mut buf, "", "", &[]);
        append_describe_portal(&mut buf, "");
        append_execute(&mut buf, "", FIRST_BATCH_ROWS);
        append_flush(&mut buf);
        if let Err(err) = self.write_all_flushed(&buf) {
            self.healthy = false;
            return Err(err);
        }

        let mut fields: Vec<PgField> = Vec::new();
        let mut names: Vec<String> = Vec::new();
        let mut rows: VecDeque<Value> = VecDeque::new();
        let mut weight = RowWeight::default();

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
                b'D' | SKIPPED_ROW | b's' => {
                    if tag == b'D' {
                        weight.add(body.len());
                        rows.push_back(self.portal_row(&body, &fields, &names)?);
                        if weight.bytes < BATCH_BYTES {
                            continue;
                        }
                    }
                    return Ok(PortalStart::Suspended {
                        columns: fields_to_metadata(&fields),
                        rows: PgPortalRows {
                            fields,
                            names,
                            buf: rows,
                            in_batch: tag != b's',
                            weight,
                            access,
                            config: Box::new(config.clone()),
                        },
                    });
                }
                b'C' => {
                    let cmd = read_cstr(&body);
                    let affected = if fields.is_empty() {
                        parse_command_tag_rows(cmd)
                    } else {
                        None
                    };
                    let undone = cmd == "ROLLBACK" && !asks_for_rollback(sql);
                    self.finish_portal_sync(access)?;
                    if undone {
                        return Err(rolled_back_error());
                    }
                    let columns = fields_to_metadata(&fields);
                    return Ok(PortalStart::Finished {
                        columns,
                        rows: rows.into_iter().collect(),
                        affected_rows: affected,
                    });
                }
                b'I' => {
                    self.finish_portal_sync(access)?;
                    return Ok(PortalStart::Finished {
                        columns: Vec::new(),
                        rows: Vec::new(),
                        affected_rows: None,
                    });
                }
                b'G' | b'W' => {
                    self.fail_copy_in(false)?;
                }
                b'E' => return Err(self.portal_error(&body, access)),
                _ => {}
            }
        }
    }

    fn portal_row(
        &mut self,
        body: &[u8],
        fields: &[PgField],
        names: &[String],
    ) -> Result<Value, SqlDriverError> {
        parse_data_row(body, fields, names).inspect_err(|_| self.healthy = false)
    }

    /// The error that ended a portal; the session is ready for its next statement again.
    fn portal_error(&mut self, body: &[u8], access: Access) -> SqlDriverError {
        let se = parse_pg_error(body);
        if se.is_fatal() {
            self.healthy = false;
            return se.into_query_error();
        }
        if self.sync_and_drain().is_err() {
            self.healthy = false;
        }
        let _ = self.end_access(access, true);
        se.into_query_error()
    }

    fn finish_portal_sync(&mut self, access: Access) -> Result<(), SqlDriverError> {
        let refused = self.close_portal()?;
        let ended = self.end_access(access, refused.is_some());
        refused.map_or(ended, |se| Err(se.into_query_error()))
    }

    fn close_portal(&mut self) -> Result<Option<PgServerError>, SqlDriverError> {
        let mut buf = Vec::new();
        append_close_portal(&mut buf, "");
        append_sync(&mut buf);
        self.write_all_flushed(&buf)?;
        self.drain_until_ready()
    }

    fn sync_and_drain(&mut self) -> Result<(), SqlDriverError> {
        let mut buf = Vec::new();
        append_sync(&mut buf);
        self.write_all_flushed(&buf)?;
        self.drain_until_ready().map(|_| ())
    }

    /// Returns the error of the commit that Sync makes, such as a deferred constraint.
    fn drain_until_ready(&mut self) -> Result<Option<PgServerError>, SqlDriverError> {
        let mut refused = None;
        loop {
            let (tag, body) = self.read_msg()?;
            match tag {
                b'E' if refused.is_none() => {
                    let se = parse_pg_error(&body);
                    self.healthy &= !se.is_fatal();
                    refused = Some(se);
                }
                b'Z' => {
                    self.tx_status = body.first().copied().unwrap_or(b'I');
                    return Ok(refused);
                }
                _ => {}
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
            let too_large = SqlDriverError::sql(format!(
                "A PostgreSQL message exceeded the {} MB limit.",
                MAX_PG_MESSAGE_BYTES / (1024 * 1024)
            ));
            if tag != b'D' {
                self.healthy = false;
                return Err(too_large);
            }
            skip_bytes(&mut self.reader, payload_len as u64).map_err(|err| {
                self.healthy = false;
                classify_io_error(&err)
            })?;
            self.value_error.get_or_insert(too_large);
            return Ok((SKIPPED_ROW, Vec::new()));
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
        rows: PgPortalRows,
    },
}

/// PostgreSQL's SSLRequest. Gives the socket back when the server declines to encrypt.
fn request_tls(
    mut tcp: Socket,
    tls: &PinnedTls,
) -> Result<Result<SocketStream, Socket>, SqlDriverError> {
    tcp.write_all(&SSL_REQUEST)
        .and_then(|()| tcp.flush())
        .map_err(|e| SqlDriverError::connect("tls", "unreachable", e.to_string()))?;
    let mut reply = [0u8; 1];
    tcp.read_exact(&mut reply)
        .map_err(|e| classify_io_error(&e))?;
    match reply[0] {
        b'S' => Ok(Ok(SocketStream::Tls(Box::new(tls.wrap_stream(tcp)?)))),
        b'N' => Ok(Err(tcp)),
        other => Err(SqlDriverError::connect(
            "tls",
            "tls-unsupported",
            format!("Unexpected SSL negotiation response byte 0x{other:02x}."),
        )),
    }
}

/// Sends PostgreSQL's out-of-band `CancelRequest` over a fresh connection to the same server, with
/// `tls` when the session is encrypted: whoever sees the key can cancel later statements too.
fn send_cancel_request(
    addr: Option<SocketAddr>,
    tunnel: Option<&Arc<SshTunnel>>,
    host: &str,
    port: u16,
    tls: Option<&PinnedTls>,
    pid: i32,
    secret: i32,
) -> Asked {
    let sign_in = SignIn::new(CANCEL_TIMEOUT);
    let connected = sign_in
        .connect_target(addr, tunnel, host, port)
        .and_then(|tcp| match tls {
            None => Ok(SocketStream::Plain(tcp)),
            Some(tls) => request_tls(tcp, tls)?
                .map_err(|_| SqlDriverError::sql("The server declined to encrypt the cancel.")),
        });
    let mut stream = match connected {
        Ok(stream) => stream,
        Err(err) => return Asked::unsent(&sign_in.finish::<()>(Err(err)).unwrap_err()),
    };
    let mut req = [0u8; 16];
    req[0..4].copy_from_slice(&16_i32.to_be_bytes());
    req[4..8].copy_from_slice(&80_877_102_i32.to_be_bytes());
    req[8..12].copy_from_slice(&pid.to_be_bytes());
    req[12..16].copy_from_slice(&secret.to_be_bytes());
    let sent = stream.write_all(&req).and_then(|()| stream.flush());
    // The server closes this connection once it has passed the cancel on, without a TLS goodbye.
    let closed = sent.is_ok()
        && match stream.read(&mut [0u8; 1]) {
            Ok(read) => read == 0,
            Err(err) => matches!(
                err.kind(),
                io::ErrorKind::UnexpectedEof | io::ErrorKind::ConnectionReset
            ),
        };
    if sign_in.finish(Ok(())).is_ok() && closed {
        Asked::Accepted
    } else {
        Asked::Unconfirmed
    }
}

// ------------------------------------------------------ Persistent sessions

impl SocketClient for PgClient {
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
        // Notices, settings and notifications arrive at any time; an error means a shutdown.
        let expected = |tag: u8| matches!(tag, b'N' | b'S' | b'A');
        self.healthy
            && self.reader.buffer().first().is_none_or(|&b| expected(b))
            && self.reader.get_mut().is_idle_alive(expected)
    }

    fn in_transaction(&self) -> bool {
        self.tx_status != b'I'
    }

    fn name_context(&mut self) -> Result<String, SqlDriverError> {
        Self::name_context(self)
    }

    fn canceller(&self, config: &SocketConfig) -> Box<dyn FnMut() -> Asked + Send> {
        let (addr, pid, secret) = (self.peer_addr, self.backend_pid, self.backend_secret);
        let tunnel = self.tunnel.clone();
        let host = self.target_host.clone();
        let port = self.target_port;
        let tls = self.encrypted.then(|| {
            parse_host_for_tls(&config.host).and_then(|host| PinnedTls::new(&host, &config.ssl))
        });
        Box::new(move || match &tls {
            Some(Err(_)) => Asked::Refused,
            _ if pid == 0 => Asked::Refused,
            tls => {
                let tls = tls.as_ref().and_then(|tls| tls.as_ref().ok());
                send_cancel_request(addr, tunnel.as_ref(), &host, port, tls, pid, secret)
            }
        })
    }

    fn take_value_error(&mut self) -> Option<SqlDriverError> {
        self.value_error.take()
    }

    /// An idle server ignores a cancel, so one round trip outlasts it.
    fn settle_cancel(&mut self) {
        let _ = self.sync_and_drain();
    }

    fn close(self) {
        self.terminate();
    }
}

/// What the rows of a result weigh, to ask for as many as fit in `BATCH_BYTES`.
#[derive(Default)]
struct RowWeight {
    rows: usize,
    bytes: usize,
}

impl RowWeight {
    fn add(&mut self, bytes: usize) {
        self.rows += 1;
        self.bytes += bytes;
    }

    fn next_batch(&self) -> u32 {
        let each = self.bytes.div_ceil(self.rows.max(1)).max(1);
        u32::try_from(BATCH_BYTES / each).map_or(MAX_BATCH_ROWS, |n| n.clamp(1, MAX_BATCH_ROWS))
    }
}

/// A portal whose rows are taken from the socket one by one, so a batch is never held in memory.
struct PgPortalRows {
    fields: Vec<PgField>,
    names: Vec<String>,
    /// The start of the first batch.
    buf: VecDeque<Value>,
    /// The server is still sending a batch.
    in_batch: bool,
    weight: RowWeight,
    access: Access,
    config: Box<SocketConfig>,
}

impl ServerRows<PgClient> for PgPortalRows {
    fn next_row(&mut self, client: &mut PgClient) -> Result<Option<Value>, SqlDriverError> {
        if let Some(row) = self.buf.pop_front() {
            return Ok(Some(row));
        }
        loop {
            if !self.in_batch {
                let mut buf = Vec::new();
                append_execute(&mut buf, "", self.weight.next_batch());
                append_flush(&mut buf);
                client.write_all_flushed(&buf)?;
                self.in_batch = true;
            }
            let (tag, body) = client.read_msg()?;
            match tag {
                b'D' => {
                    self.weight.add(body.len());
                    return client
                        .portal_row(&body, &self.fields, &self.names)
                        .map(Some);
                }
                // The session holds the reason.
                SKIPPED_ROW => return Ok(Some(Value::Null)),
                b's' => self.in_batch = false,
                b'C' | b'I' => {
                    client.finish_portal_sync(self.access)?;
                    return Ok(None);
                }
                b'G' | b'W' => client.fail_copy_in(false)?,
                b'E' => return Err(client.portal_error(&body, self.access)),
                _ => {}
            }
        }
    }

    fn close(&mut self, client: &mut PgClient) {
        // What is left of a batch comes before the answer to the close.
        let mut waits = self.in_batch;
        if self.in_batch && self.access != Access::ReadWrite {
            // This run is rolled back below, so a cancel loses nothing.
            match client.canceller(&self.config)() {
                Asked::Unconfirmed => {
                    // It could still end the next statement of this session.
                    client.healthy = false;
                    return;
                }
                asked => waits = asked != Asked::Accepted,
            }
        }
        if waits {
            // The batch has to end by itself. A cancel was not possible, or it would undo the
            // user's transaction, or what a function wrote for the rows already shown.
            client.set_io_timeout(None);
            let (sock, addr) = (client.stream().sock().closer(), client.peer_addr);
            let tunnel = client.tunnel.clone();
            let host = client.target_host.clone();
            let port = client.target_port;
            wait_while_alive(
                sock,
                BATCH_LIMIT,
                move || {
                    probe_server_target(
                        addr,
                        tunnel.as_ref(),
                        &host,
                        port,
                        CANCEL_TIMEOUT,
                        |sock| {
                            sock.write_all(&SSL_REQUEST)
                                .and_then(|()| sock.read_exact(&mut [0]))
                                .map_err(|err| classify_io_error(&err))
                        },
                    )
                },
                || {
                    let _ = client.close_portal();
                },
            );
            client.set_io_timeout(Some(CLOSE_TIMEOUT));
        } else {
            let _ = client.close_portal();
        }
        // Nobody saw this result to its end, so a confirmed write is not committed either.
        let _ = client.end_access(self.access, true);
    }
}

pub type PgSessionPool = SessionPool<PgClient>;

impl SessionPool<PgClient> {
    /// Runs one statement on the connection's session. A large result stays on the server in a
    /// portal and is read page by page.
    pub fn run_query(
        &self,
        session_id: &str,
        config: &SocketConfig,
        sql: &str,
        host_read_write: bool,
        control: &RunControl,
    ) -> Result<HttpQueryResult, SqlDriverError> {
        let access = Access::of(config, host_read_write);
        if access == Access::ReadWrite {
            // The others run in one transaction, which a stop undoes whole.
            control.describe("postgres", sql);
        }
        self.run(session_id, config, control, |client| {
            Ok(match client.start_portal(sql, access, config)? {
                PortalStart::Finished {
                    columns,
                    rows,
                    affected_rows,
                } => Started::Whole {
                    columns,
                    rows,
                    affected_rows,
                },
                PortalStart::Suspended { columns, rows } => Started::Rows { columns, rows },
            })
        })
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

fn rolled_back_error() -> SqlDriverError {
    SqlDriverError::sql(
        "The transaction had already failed, so the server rolled it back. None of its changes were saved.",
    )
}

/// Whether the statement itself rolls back, once its leading comments are skipped.
fn asks_for_rollback(sql: &str) -> bool {
    let mut rest = sql.trim_start();
    loop {
        if let Some(comment) = rest.strip_prefix("--") {
            rest = comment.split_once('\n').map_or("", |(_, after)| after);
        } else if let Some(comment) = rest.strip_prefix("/*") {
            let mut depth = 1;
            let mut chars = comment.char_indices();
            let mut end = comment.len();
            while let Some((at, _)) = chars.next() {
                let nested = comment[at..].starts_with("/*");
                if !nested && !comment[at..].starts_with("*/") {
                    continue;
                }
                chars.next();
                depth = if nested { depth + 1 } else { depth - 1 };
                if depth == 0 {
                    end = at + 2;
                    break;
                }
            }
            rest = &comment[end..];
        } else {
            break;
        }
        rest = rest.trim_start();
    }
    let word = rest.split(|c: char| !c.is_ascii_alphabetic()).next();
    word.is_some_and(|word| {
        word.eq_ignore_ascii_case("rollback") || word.eq_ignore_ascii_case("abort")
    })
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
                | '\u{200C}' | '\u{200D}'
                | '\u{2060}'
                | '\u{FE00}'..='\u{FE0F}'
                | '\u{FEFF}'
        ) {
            continue;
        }
        if matches!(
            ch,
            '\u{00A0}' | '\u{1680}' | '\u{2000}'
                ..='\u{200B}' | '\u{202F}' | '\u{205F}' | '\u{3000}'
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
                "unknown",
                "Malformed SCRAM-SHA-256 server-first message.",
            ));
        };
        if !server_nonce.starts_with(&self.client_nonce)
            || server_nonce.len() <= self.client_nonce.len()
        {
            return Err(SqlDriverError::connect(
                "auth",
                "unknown",
                "Server nonce did not extend the client nonce.",
            ));
        }
        if iters == 0 || iters > MAX_SCRAM_ITERATIONS {
            return Err(SqlDriverError::connect(
                "auth",
                "unknown",
                format!("Unsupported SCRAM iteration count ({iters})."),
            ));
        }
        let salt = base64_decode(salt_b64).ok_or_else(|| {
            SqlDriverError::connect("auth", "unknown", "Invalid base64 salt in SCRAM message.")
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
                "unknown",
                "Missing expected SCRAM server signature.",
            ));
        };
        let Some(v_b64) = server_final
            .split(',')
            .find_map(|part| part.strip_prefix("v="))
        else {
            return Err(SqlDriverError::connect(
                "auth",
                "unknown",
                "Missing server signature in SCRAM final message.",
            ));
        };
        let got = base64_decode(v_b64).ok_or_else(|| {
            SqlDriverError::connect("auth", "unknown", "Invalid base64 SCRAM server signature.")
        })?;
        if !constant_time_eq(&got, &expected) {
            return Err(SqlDriverError::connect(
                "auth",
                "unknown",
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
    use std::net::{Shutdown, TcpListener, TcpStream};
    use std::sync::Arc;
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    use std::sync::mpsc;
    use std::thread;

    use super::*;
    use crate::sql_http::SslConfig;
    use std::io;
    use url::Host;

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

    fn base_config(addr: SocketAddr, pw: Option<&str>, ssl_mode: &str) -> SocketConfig {
        SocketConfig {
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
            allow_private_host: true,
            tunnel: None,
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
    fn bytea_reads_the_same_in_both_output_forms() {
        let hex = postgres_text_cell(Some("\\x61005cff"), 17);
        assert_eq!(hex, "YQBc/w==");
        assert_eq!(postgres_text_cell(Some("a\\000\\\\\\377"), 17), hex);
        assert_eq!(postgres_text_cell(Some("a\\9"), 17), "a\\9");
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
        assert!(ctl4.failure(err).cancelled);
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

    fn write_pg_frame(stream: &mut impl Write, tag: u8, payload: &[u8]) {
        try_pg_frame(stream, tag, payload).unwrap();
    }

    /// For a client that may have hung up already.
    fn try_pg_frame(stream: &mut impl Write, tag: u8, payload: &[u8]) -> io::Result<()> {
        let len = (payload.len() + 4) as i32;
        stream.write_all(&[tag])?;
        stream.write_all(&len.to_be_bytes())?;
        stream.write_all(payload)?;
        stream.flush()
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
            let _ = try_pg_frame(&mut s, b'Z', b"I");
        });
        let err = PgClient::connect(&base_config(addr, Some("pw"), "disable"))
            .err()
            .unwrap();
        assert_eq!(err.step, Some("auth"));
        // The server did not refuse the password, so nothing may clear it.
        assert_eq!(err.fix, Some("unknown"));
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
        assert_eq!(err.fix, Some("unknown"));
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
        assert_eq!(err.fix, Some("unknown"));
        srv.join().unwrap();

        // 4. SASLprep normalizes NFD + NBSP + soft hyphen + superscript 2.
        assert_eq!(
            saslprep_password("cafe\u{0301}\u{200b}\u{00ad}\u{00b2}"),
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
        // 1. CopyInResponse (b'G') is refused with one Sync, so its reply is the only one.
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
            assert_eq!(read_pg_tagged(&mut s).0, b'f');
            write_pg_frame(
                &mut s,
                b'E',
                &pg_err_payload("ERROR", "0A000", "COPY aborted"),
            );
            assert_eq!(read_pg_tagged(&mut s).0, b'S');
            write_pg_frame(&mut s, b'Z', b"I");
            assert_eq!(read_pg_tagged(&mut s).0, b'X');
        });
        let config = base_config(addr, None, "disable");
        let mut c = PgClient::connect(&config).unwrap();
        let err = c
            .start_portal("COPY t FROM STDIN", Access::ReadWrite, &config)
            .err()
            .unwrap();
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
            for _ in 0..5 {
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
                        let _ = s.read(&mut [0u8; 64]);
                        let _ = s.read_to_end(&mut Vec::new());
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
            while !ctl_hang_c.was_sent() {
                thread::sleep(Duration::from_millis(2));
            }
            ctl_hang_c.cancel();
        });
        let err = bh_pool
            .run_query("pg-bh", &bh_cfg, "SELECT 1", false, &ctl_hang)
            .err()
            .unwrap();
        assert!(ctl_hang.failure(err).cancelled);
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

            // name_context query_params (5 msgs)
            for _ in 0..5 {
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

    /// Signs in one client and hands its socket to `script`.
    fn scripted_pg(
        script: impl FnOnce(&mut TcpStream) + Send + 'static,
    ) -> (SocketAddr, std::thread::JoinHandle<()>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let server = thread::spawn(move || {
            let (mut sock, _) = listener.accept().unwrap();
            read_pg_startup(&mut sock);
            write_pg_frame(&mut sock, b'R', &0_i32.to_be_bytes());
            write_pg_frame(&mut sock, b'Z', b"I");
            script(&mut sock);
        });
        (addr, server)
    }

    #[test]
    fn a_deferred_constraint_that_fails_at_commit_is_an_error() {
        let (addr, server) = scripted_pg(|sock| {
            while read_pg_tagged(sock).0 != b'H' {}
            write_pg_frame(sock, b'n', &[]);
            write_pg_frame(sock, b'C', b"INSERT 0 1\0");
            while read_pg_tagged(sock).0 != b'S' {}
            let refused = pg_err_payload("ERROR", "23503", "violates foreign key");
            write_pg_frame(sock, b'E', &refused);
            write_pg_frame(sock, b'Z', b"I");
            assert_eq!(read_pg_tagged(sock).0, b'X');
        });
        let config = base_config(addr, None, "disable");
        let mut client = PgClient::connect(&config).unwrap();
        let err = client
            .start_portal("INSERT INTO t VALUES (1)", Access::ReadWrite, &config)
            .err();
        assert!(err.unwrap().message.contains("violates foreign key"));
        assert!(client.healthy);
        client.terminate();
        server.join().unwrap();
    }

    fn wait_for(sock: &mut impl Read, tag: u8) {
        while read_pg_tagged(sock).0 != tag {}
    }

    /// Answers a simple query.
    fn answer_simple(sock: &mut TcpStream, sql: &str, tag: &str, status: u8) {
        let (kind, body) = read_pg_tagged(sock);
        assert_eq!((kind, read_cstr(&body)), (b'Q', sql));
        write_pg_frame(sock, b'C', &[tag.as_bytes(), b"\0"].concat());
        write_pg_frame(sock, b'Z', &[status]);
    }

    fn one_text_column(sock: &mut TcpStream) {
        let mut column = 1_i16.to_be_bytes().to_vec();
        push_cstr(&mut column, "n");
        column.extend_from_slice(&[0; 6]);
        column.extend_from_slice(&25_i32.to_be_bytes());
        column.extend_from_slice(&[0xff; 6]);
        column.extend_from_slice(&[0, 0]);
        write_pg_frame(sock, b'T', &column);
    }

    fn text_row(text: &[u8]) -> Vec<u8> {
        let len = (text.len() as i32).to_be_bytes();
        [&1_i16.to_be_bytes(), len.as_slice(), text].concat()
    }

    fn run_rows(
        pool: &PgSessionPool,
        config: &SocketConfig,
        sql: &str,
        (writes, confirmed): (bool, bool),
    ) -> Result<Vec<Value>, String> {
        let control = RunControl::new("c");
        control.set_writes(writes);
        let started = pool.run_query("c", config, sql, confirmed, &control);
        let rows = started.and_then(|answer| answer.rows.collect::<Result<Vec<_>, _>>());
        rows.map_err(|err| control.failure(err).message)
    }

    #[test]
    fn a_row_over_the_limit_keeps_the_session_and_its_transaction() {
        let (addr, server) = scripted_pg(|sock| {
            for _ in 0..2 {
                wait_for(sock, b'H');
                one_text_column(sock);
                write_pg_frame(sock, b'D', &text_row(b"fits"));
                write_pg_frame(sock, b'D', &text_row(&vec![b'x'; MAX_PG_MESSAGE_BYTES]));
                write_pg_frame(sock, b'C', b"SELECT 2\0");
                wait_for(sock, b'S');
                write_pg_frame(sock, b'Z', b"T");
            }
            wait_for(sock, b'H');
            one_text_column(sock);
            write_pg_frame(sock, b'D', &text_row(b"next"));
            write_pg_frame(sock, b'C', b"SELECT 1\0");
            wait_for(sock, b'S');
            write_pg_frame(sock, b'Z', b"T");
            wait_for(sock, b'X');
        });
        let pool = PgSessionPool::default();
        let config = base_config(addr, None, "disable");
        for writes in [false, true] {
            let reason = run_rows(&pool, &config, "SELECT n", (writes, false)).unwrap_err();
            assert!(reason.contains("4 MB"), "{reason}");
            assert_eq!(reason.contains("The statement finished"), writes);
        }
        let next = run_rows(&pool, &config, "SELECT n", (false, false));
        assert_eq!(next.unwrap(), [json!({ "n": "next" })]);
        pool.stop_all();
        server.join().unwrap();
    }

    #[test]
    fn wide_rows_are_shown_before_their_batch_ends() {
        let (seen, first_row) = mpsc::channel();
        let batch_size = |sock: &mut TcpStream| loop {
            let (tag, body) = read_pg_tagged(sock);
            if tag == b'E' {
                return read_i32(&body[1..5]);
            }
        };
        let (addr, server) = scripted_pg(move |sock| {
            assert_eq!(batch_size(sock), 50);
            one_text_column(sock);
            let wide = text_row(&vec![b'x'; BATCH_BYTES * 2 / 3]);
            write_pg_frame(sock, b'D', &wide);
            write_pg_frame(sock, b'D', &wide);
            first_row.recv_timeout(Duration::from_secs(5)).unwrap();
            write_pg_frame(sock, b'D', &text_row(b"third"));
            write_pg_frame(sock, b's', &[]);
            assert_eq!(batch_size(sock), 2);
            write_pg_frame(sock, b'D', &text_row(b"fourth"));
            write_pg_frame(sock, b'C', b"SELECT 4\0");
            wait_for(sock, b'S');
            write_pg_frame(sock, b'Z', b"I");
            wait_for(sock, b'X');
        });
        let pool = PgSessionPool::default();
        let config = base_config(addr, None, "disable");
        let control = RunControl::new("c");
        let answer = pool
            .run_query("c", &config, "SELECT n", false, &control)
            .unwrap();
        let mut rows = answer.rows.map(Result::unwrap);
        rows.next().unwrap();
        seen.send(()).unwrap();
        rows.next().unwrap();
        assert_eq!(rows.next().unwrap(), json!({ "n": "third" }));
        assert_eq!(rows.next().unwrap(), json!({ "n": "fourth" }));
        assert!(rows.next().is_none());
        drop(rows);
        pool.stop_all();
        server.join().unwrap();
    }

    #[test]
    fn a_result_closed_inside_a_batch_leaves_the_session_in_step() {
        let (addr, server) = scripted_pg(|sock| {
            wait_for(sock, b'H');
            one_text_column(sock);
            let wide = text_row(&vec![b'x'; BATCH_BYTES / 2 + 1]);
            for _ in 0..4 {
                write_pg_frame(sock, b'D', &wide);
            }
            write_pg_frame(sock, b's', &[]);
            wait_for(sock, b'S');
            write_pg_frame(sock, b'Z', b"I");
            wait_for(sock, b'H');
            one_text_column(sock);
            write_pg_frame(sock, b'D', &text_row(b"next"));
            write_pg_frame(sock, b'C', b"SELECT 1\0");
            wait_for(sock, b'S');
            write_pg_frame(sock, b'Z', b"I");
            wait_for(sock, b'X');
        });
        let pool = PgSessionPool::default();
        let config = base_config(addr, None, "disable");
        let control = RunControl::new("c");
        let mut wide = pool
            .run_query("c", &config, "SELECT n", false, &control)
            .unwrap()
            .rows;
        wide.next().unwrap().unwrap();
        drop(wide);
        let next = run_rows(&pool, &config, "SELECT n", (false, false));
        assert_eq!(next.unwrap(), [json!({ "n": "next" })]);
        pool.stop_all();
        server.join().unwrap();
    }

    /// Like `scripted_pg`, and passes on the cancels that come on other connections, or refuses
    /// those.
    fn cancellable_pg(
        refuses: bool,
        script: impl FnOnce(&mut TcpStream, &mpsc::Receiver<()>) + Send + 'static,
    ) -> (SocketAddr, std::thread::JoinHandle<()>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let server = thread::spawn(move || {
            let (mut sock, _) = listener.accept().unwrap();
            read_pg_startup(&mut sock);
            write_pg_frame(&mut sock, b'R', &0_i32.to_be_bytes());
            write_pg_frame(&mut sock, b'K', &[0, 0, 0, 7, 0, 0, 0, 9]);
            write_pg_frame(&mut sock, b'Z', b"I");
            let (cancel, cancels) = mpsc::channel();
            let listener = (!refuses).then_some(listener);
            thread::spawn(move || {
                let Some(listener) = listener else { return };
                for mut side in listener.incoming().map_while(Result::ok) {
                    let mut start = [0; 8];
                    side.read_exact(&mut start).unwrap();
                    if start == SSL_REQUEST {
                        side.write_all(b"N").unwrap();
                    } else if cancel.send(()).is_err() {
                        return;
                    }
                }
            });
            script(&mut sock, &cancels);
        });
        (addr, server)
    }

    #[test]
    fn a_result_left_inside_a_slow_batch_keeps_the_session_and_its_work() {
        thread::scope(|scope| {
            for (in_transaction, read_only, refuses) in [
                (true, false, false),
                // A function can write for the rows already shown.
                (false, false, false),
                (false, true, false),
                // The cancel cannot be sent.
                (false, true, true),
            ] {
                scope.spawn(move || leave_a_slow_batch(in_transaction, read_only, refuses));
            }
        });
    }

    fn leave_a_slow_batch(in_transaction: bool, read_only: bool, refuses: bool) {
        let (addr, server) = cancellable_pg(refuses, move |sock, cancels| {
            let status = if in_transaction { b"T" } else { b"I" };
            if in_transaction {
                wait_for(sock, b'H');
                write_pg_frame(sock, b'C', b"BEGIN\0");
                wait_for(sock, b'S');
                write_pg_frame(sock, b'Z', status);
            }
            if read_only {
                let sql = "SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY";
                answer_simple(sock, sql, "SET", b'I');
                answer_simple(sock, "BEGIN READ ONLY", "BEGIN", b'T');
            }
            wait_for(sock, b'H');
            one_text_column(sock);
            let wide = text_row(&vec![b'x'; BATCH_BYTES * 2 / 3]);
            write_pg_frame(sock, b'D', &wide);
            write_pg_frame(sock, b'D', &wide);
            if read_only && !refuses {
                cancels.recv_timeout(Duration::from_secs(4)).unwrap();
                let ended = pg_err_payload("ERROR", "57014", "canceling statement");
                write_pg_frame(sock, b'E', &ended);
            } else {
                let slow = CLOSE_TIMEOUT + Duration::from_millis(500);
                if refuses {
                    thread::sleep(slow);
                } else {
                    assert!(cancels.recv_timeout(slow).is_err());
                }
                write_pg_frame(sock, b's', &[]);
            }
            wait_for(sock, b'S');
            write_pg_frame(sock, b'Z', status);
            if read_only {
                answer_simple(sock, "ROLLBACK", "ROLLBACK", b'I');
                answer_simple(sock, "BEGIN READ ONLY", "BEGIN", b'T');
            }
            wait_for(sock, b'H');
            one_text_column(sock);
            write_pg_frame(sock, b'D', &text_row(b"next"));
            write_pg_frame(sock, b'C', b"SELECT 1\0");
            wait_for(sock, b'S');
            write_pg_frame(sock, b'Z', status);
            if read_only {
                answer_simple(sock, "ROLLBACK", "ROLLBACK", b'I');
            }
            wait_for(sock, b'X');
        });
        let pool = PgSessionPool::default();
        let mut config = base_config(addr, None, "disable");
        config.read_only = read_only;
        if in_transaction {
            run_rows(&pool, &config, "BEGIN", (false, false)).unwrap();
        }
        let control = RunControl::new("c");
        let left = pool.run_query("c", &config, "SELECT n", false, &control);
        let mut rows = left.unwrap().rows;
        rows.next().unwrap().unwrap();
        // As when the next statement closes the result that is still open.
        control.cancel();
        thread::scope(|scope| {
            let (closing, closes) = mpsc::channel();
            scope.spawn(move || {
                closing.send(()).unwrap();
                drop(rows);
            });
            closes.recv().unwrap();
            let next = run_rows(&pool, &config, "SELECT n", (false, false));
            let case = (in_transaction, read_only, refuses);
            assert_eq!(next, Ok(vec![json!({ "n": "next" })]), "{case:?}");
        });
        pool.stop_all();
        server.join().unwrap();
    }

    #[test]
    fn a_stopped_block_is_saved_in_parts_only_when_it_can_commit() {
        for confirmed in [true, false] {
            let (addr, server) = cancellable_pg(false, move |sock, cancels| {
                if confirmed {
                    let read_only = "SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY";
                    answer_simple(sock, read_only, "SET", b'I');
                    answer_simple(sock, "BEGIN READ WRITE", "BEGIN", b'T');
                }
                wait_for(sock, b'H');
                cancels.recv_timeout(Duration::from_secs(4)).unwrap();
                let ended = pg_err_payload("ERROR", "57014", "canceling statement");
                write_pg_frame(sock, b'E', &ended);
                wait_for(sock, b'S');
                write_pg_frame(sock, b'Z', if confirmed { b"E" } else { b"I" });
                if confirmed {
                    answer_simple(sock, "ROLLBACK", "ROLLBACK", b'I');
                }
                while read_pg_tagged(sock).0 != b'X' {
                    write_pg_frame(sock, b'Z', b"I");
                }
            });
            let mut config = base_config(addr, None, "disable");
            config.read_only = confirmed;
            let control = Arc::new(RunControl::new("c"));
            control.set_writes(true);
            let stopper = Arc::clone(&control);
            let stop = thread::spawn(move || {
                while !stopper.was_sent() {
                    thread::sleep(Duration::from_millis(2));
                }
                thread::sleep(Duration::from_millis(50));
                stopper.cancel();
            });
            let pool = PgSessionPool::default();
            let run = pool.run_query("c", &config, "DO $$ BEGIN END $$", confirmed, &control);
            stop.join().unwrap();
            let err = control.failure(run.err().unwrap());
            assert_eq!(err.cancelled, confirmed, "{}", err.message);
            assert_eq!(err.message.contains("may or may not be saved"), !confirmed);
            pool.stop_all();
            server.join().unwrap();
        }
    }

    #[test]
    fn a_confirmed_write_streams_its_rows_and_commits_after_the_last_one() {
        for commits in [true, false] {
            let (addr, server) = scripted_pg(move |sock| {
                answer_simple(
                    sock,
                    "SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY",
                    "SET",
                    b'I',
                );
                answer_simple(sock, "BEGIN READ WRITE", "BEGIN", b'T');
                wait_for(sock, b'H');
                one_text_column(sock);
                write_pg_frame(sock, b'D', &text_row(b"one"));
                write_pg_frame(sock, b's', &[]);
                // The next page is asked for before anything is committed.
                assert_eq!(read_pg_tagged(sock).0, b'E');
                wait_for(sock, b'H');
                write_pg_frame(sock, b'D', &text_row(b"two"));
                write_pg_frame(sock, b'C', b"DELETE 2\0");
                wait_for(sock, b'S');
                write_pg_frame(sock, b'Z', b"T");
                let tag = if commits { "COMMIT" } else { "ROLLBACK" };
                answer_simple(sock, "COMMIT", tag, b'I');
                wait_for(sock, b'X');
            });
            let config = SocketConfig {
                read_only: true,
                ..base_config(addr, None, "disable")
            };
            let pool = PgSessionPool::default();
            let rows = run_rows(&pool, &config, "DELETE FROM t RETURNING n", (true, true));
            if commits {
                assert_eq!(
                    rows.unwrap(),
                    [json!({ "n": "one" }), json!({ "n": "two" })]
                );
            } else {
                assert!(rows.unwrap_err().contains("rolled it back"));
            }
            pool.stop_all();
            server.join().unwrap();
        }
    }

    #[test]
    fn a_commit_that_rolls_back_is_an_error_and_a_rollback_is_not() {
        let statements = [
            ("COMMIT", false),
            ("-- keep it\nEND", false),
            ("ROLLBACK", true),
            ("/* a /* b */ */ abort", true),
        ];
        let (addr, server) = scripted_pg(move |sock| {
            for _ in statements {
                wait_for(sock, b'H');
                write_pg_frame(sock, b'n', &[]);
                write_pg_frame(sock, b'C', b"ROLLBACK\0");
                wait_for(sock, b'S');
                write_pg_frame(sock, b'Z', b"I");
            }
            wait_for(sock, b'X');
        });
        let pool = PgSessionPool::default();
        let config = base_config(addr, None, "disable");
        for (sql, asked) in statements {
            let run = run_rows(&pool, &config, sql, (true, false));
            assert_eq!(run.is_ok(), asked, "{sql}: {run:?}");
        }
        pool.stop_all();
        server.join().unwrap();
    }

    #[test]
    fn an_edit_ends_at_its_deadline_or_when_its_commit_rolls_back() {
        let edit = || {
            [RowEditStatement {
                sql: "UPDATE t SET a = $1".into(),
                params: vec![Some("1".into())],
            }]
        };
        let (addr, server) = scripted_pg(|sock| {
            for status in [b"T", b"T", b"T"] {
                assert_eq!(read_pg_tagged(sock).0, b'Q');
                write_pg_frame(sock, b'Z', status);
            }
            while sock.read(&mut [0; 512]).is_ok_and(|n| n > 0) {}
        });
        let mut client = PgClient::connect(&base_config(addr, None, "disable")).unwrap();
        let started = Instant::now();
        let err = client.apply_edits(&edit(), started + Duration::from_millis(300));
        assert!(matches!(
            err.unwrap_err().edit,
            Some(RowEditFailure::TooSlow)
        ));
        assert!(started.elapsed() < Duration::from_secs(3));
        assert!(!client.is_healthy());
        drop(client);
        server.join().unwrap();

        let (addr, server) = scripted_pg(|sock| {
            for _ in 0..3 {
                assert_eq!(read_pg_tagged(sock).0, b'Q');
                write_pg_frame(sock, b'Z', b"T");
            }
            wait_for(sock, b'S');
            write_pg_frame(sock, b'C', b"UPDATE 1\0");
            write_pg_frame(sock, b'Z', b"T");
            answer_simple(sock, "COMMIT", "ROLLBACK", b'I');
            assert_eq!(read_pg_tagged(sock).0, b'Q');
            write_pg_frame(sock, b'Z', b"I");
        });
        let mut client = PgClient::connect(&base_config(addr, None, "disable")).unwrap();
        let err = client.apply_edits(&edit(), Instant::now() + Duration::from_secs(5));
        let message = err.unwrap_err().message;
        assert!(message.contains("rolled it back"), "{message}");
        server.join().unwrap();
    }

    #[test]
    fn a_cancel_is_encrypted_when_its_session_is() {
        const VERSIONS: &[&rustls::SupportedProtocolVersion] = &[&rustls::version::TLS13];
        let (tls, _, dir) =
            crate::sql_mssql::tests::make_self_signed_server_config("pg.local", VERSIONS, 2);
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let server = thread::spawn(move || {
            let accept = || {
                let mut sock = listener.accept().unwrap().0;
                let mut head = [0; 8];
                sock.read_exact(&mut head).unwrap();
                assert_eq!(head, [0, 0, 0, 8, 0x04, 0xd2, 0x16, 0x2f]);
                sock.write_all(b"S").unwrap();
                let conn = rustls::ServerConnection::new(Arc::clone(&tls)).unwrap();
                rustls::StreamOwned::new(conn, sock)
            };
            let mut session = accept();
            read_pg_startup(&mut session);
            write_pg_frame(&mut session, b'R', &0_i32.to_be_bytes());
            write_pg_frame(&mut session, b'K', &[0, 0, 0, 7, 0, 0, 0, 9]);
            write_pg_frame(&mut session, b'Z', b"I");
            session.flush().unwrap();
            let mut request = [0; 16];
            accept().read_exact(&mut request).unwrap();
            request
        });
        let config = SocketConfig {
            host: "pg.local".into(),
            ..base_config(addr, None, "require")
        };
        let client = PgClient::connect(&config).unwrap();
        assert!(client.is_encrypted());
        assert_eq!(client.canceller(&config)(), Asked::Accepted);
        let request = server.join().unwrap();
        assert_eq!(request[4..], [4, 210, 22, 46, 0, 0, 0, 7, 0, 0, 0, 9]);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn a_refused_copy_leaves_no_reply_behind() {
        let (addr, server) = scripted_pg(|sock| {
            // A COPY ignores the Sync sent with it and fails on any other message.
            let sent: Vec<u8> = (0..5).map(|_| read_pg_tagged(sock).0).collect();
            assert_eq!(sent, b"PBDES");
            write_pg_frame(sock, b'G', &[0, 0, 0]);
            assert_eq!(read_pg_tagged(sock).0, b'f');
            assert_eq!(read_pg_tagged(sock).0, b'S');
            let refused = pg_err_payload("ERROR", "57014", "COPY failed");
            write_pg_frame(sock, b'E', &refused);
            write_pg_frame(sock, b'Z', b"T");
            assert_eq!(read_pg_tagged(sock).0, b'X');
        });
        let mut client = PgClient::connect(&base_config(addr, None, "disable")).unwrap();
        assert!(client.query_params("COPY t FROM STDIN", &[]).is_err());
        assert!(client.healthy && client.in_transaction());
        client.terminate();
        server.join().unwrap();
    }

    #[test]
    fn a_server_that_stalls_after_sign_in_does_not_hang_a_read_only_connection() {
        let (addr, server) = scripted_pg(|sock| {
            assert_eq!(read_pg_tagged(sock).0, b'Q');
            let _ = sock.read(&mut [0; 1]);
        });
        let config = SocketConfig {
            read_only: true,
            connect_timeout: Duration::from_millis(200),
            ..base_config(addr, None, "disable")
        };
        assert!(PgClient::connect(&config).err().unwrap().timed_out);
        // The deadline can also end a slow sign-in, which the script does not expect.
        let _ = server.join();
    }
}
