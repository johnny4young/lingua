//! HTTP-based SQL database engines for the desktop shell:
//! - Cloudflare D1 (`/client/v4/accounts/:acc/d1/database/:db/raw`)
//! - Turso / libSQL (Hrana `/v2/pipeline`)
//! - Neon Postgres (`/sql`)
//! - ClickHouse (HTTP(S) `JSONCompactEachRowWithNamesAndTypes` + `JSONEachRow`)
//!
//! Every request goes through a pinned `SocketAddr` resolver (`ureq` + `rustls`,
//! no proxies, no redirects, 64 MiB cap on answers held whole) so DNS rebinding cannot bypass
//! the `allowPrivateHost` check performed before connecting.

use std::collections::{HashMap, HashSet};
use std::fmt;
use std::io::{self, BufRead, BufReader, Read};
use std::net::{IpAddr, SocketAddr};
use std::sync::{Arc, LazyLock, Weak};
use std::time::{Duration, Instant};

use regex::Regex;
use rustls::{CertificateError, InvalidMessage};
use serde_json::{Map, Number, Value, json};
use ureq::http::Response;
use ureq::unversioned::resolver::{ResolvedSocketAddrs, Resolver};
use ureq::unversioned::transport::{
    Buffers, ConnectionDetails, Connector, LazyBuffers, NextTimeout, ShutdownHandle, TcpConnector,
    Transport,
};
use ureq::{Body, Timeout};
use url::Url;

use crate::fs_ops::base64_encode;
use crate::ipc::generate_uuid_v4;
use crate::sql_engine::{
    MAX_INTROSPECT_COLUMNS, MAX_INTROSPECT_OBJECTS, ROW_EDIT_BUDGET_MS, RowEditFailure,
    RowEditStatement, SqlDriverError, SqlEditError, SqlIntrospectRequest,
    is_write_sql_statement_on, sqlite_column_type,
};
use crate::sql_http_tls::PinnedTls;
use crate::sql_ssh::{SshTunnel, TunnelStream};

pub const MAX_HTTP_SQL_RESPONSE_BYTES: usize = 64 * 1024 * 1024;
const EDIT_LOCK_WAIT_S: u64 = 10;
const KILL_TIMEOUT: Duration = Duration::from_secs(5);
const CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
/// Longest ClickHouse error shown; the parser's own list of expected tokens comes at its end.
const MAX_CLICKHOUSE_ERROR_BYTES: usize = 16 * 1024;
const CATALOG_TIMEOUT_S: u64 = 25;
const D1_NO_DATABASE: i64 = 7404;

#[derive(Debug, Clone)]
pub struct HttpSqlResponse {
    pub status: u16,
    pub headers: HashMap<String, String>,
    pub body: String,
}

#[derive(Debug, Clone)]
pub struct SslConfig {
    pub mode: String,
    pub ca_path: Option<String>,
    pub cert_path: Option<String>,
    pub key_path: Option<String>,
}

impl Default for SslConfig {
    fn default() -> Self {
        Self {
            mode: "verify-full".to_string(),
            ca_path: None,
            cert_path: None,
            key_path: None,
        }
    }
}

/// Requests to one validated origin and its resolved addresses (or SSH tunnel). Clones share the connections.
#[derive(Clone)]
pub struct PinnedHttpTransport {
    base: Url,
    host: String,
    port: u16,
    addrs: Vec<SocketAddr>,
    tunnel: Option<Arc<SshTunnel>>,
    tls: Option<PinnedTls>,
    agent: ureq::Agent,
    /// When everything sent through here has to be answered, however many requests it takes.
    deadline: Instant,
}

#[derive(Debug, Clone)]
struct PinnedAddrResolver {
    addrs: Vec<SocketAddr>,
}

impl Resolver for PinnedAddrResolver {
    fn resolve(
        &self,
        _uri: &ureq::http::Uri,
        _config: &ureq::config::Config,
        _timeout: NextTimeout,
    ) -> Result<ResolvedSocketAddrs, ureq::Error> {
        let mut out = self.empty();
        for addr in self.addrs.iter().take(16) {
            out.push(*addr);
        }
        if out.is_empty() {
            return Err(ureq::Error::HostNotFound);
        }
        Ok(out)
    }
}

#[derive(Debug, Clone)]
struct TunnelDummyResolver;

impl Resolver for TunnelDummyResolver {
    fn resolve(
        &self,
        _uri: &ureq::http::Uri,
        _config: &ureq::config::Config,
        _timeout: NextTimeout,
    ) -> Result<ResolvedSocketAddrs, ureq::Error> {
        let mut out = self.empty();
        out.push(SocketAddr::from(([127, 0, 0, 1], 1)));
        Ok(out)
    }
}

struct TunnelShutdown(TunnelStream);

impl ShutdownHandle for TunnelShutdown {
    fn shutdown(&self) {
        self.0.close();
    }
}

struct TunnelTransport {
    stream: Arc<TunnelShutdown>,
    buffers: LazyBuffers,
}

impl fmt::Debug for TunnelTransport {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("TunnelTransport").finish_non_exhaustive()
    }
}

impl Transport for TunnelTransport {
    fn buffers(&mut self) -> &mut dyn Buffers {
        &mut self.buffers
    }

    fn transmit_output(&mut self, amount: usize, timeout: NextTimeout) -> Result<(), ureq::Error> {
        let limit = timeout.not_zero().map(|d| *d);
        let mut written = 0usize;
        let data = &self.buffers.output()[..amount];
        while written < data.len() {
            match self.stream.0.write_with_timeout(&data[written..], limit) {
                Ok(0) => {
                    return Err(ureq::Error::Io(io::Error::new(
                        io::ErrorKind::WriteZero,
                        "SSH tunnel write returned 0 bytes",
                    )));
                }
                Ok(n) => written += n,
                Err(e) if e.kind() == io::ErrorKind::TimedOut => {
                    return Err(ureq::Error::Timeout(timeout.reason));
                }
                Err(e) => return Err(ureq::Error::Io(e)),
            }
        }
        Ok(())
    }

    fn await_input(&mut self, timeout: NextTimeout) -> Result<bool, ureq::Error> {
        let limit = timeout.not_zero().map(|d| *d);
        match self
            .stream
            .0
            .read_with_timeout(self.buffers.input_append_buf(), limit)
        {
            Ok(n) => {
                self.buffers.input_appended(n);
                Ok(n > 0)
            }
            Err(e) if e.kind() == io::ErrorKind::TimedOut => {
                Err(ureq::Error::Timeout(timeout.reason))
            }
            Err(e) => Err(ureq::Error::Io(e)),
        }
    }

    fn is_open(&mut self) -> bool {
        if self.stream.0.is_closed() {
            return false;
        }
        match self.stream.0.peek_nonblocking() {
            Ok(Some(_)) => true,
            Ok(None) => false,
            Err(e) => e.kind() == io::ErrorKind::WouldBlock,
        }
    }
}

#[derive(Clone)]
struct TunnelConnector {
    tunnel: Arc<SshTunnel>,
    host: String,
    port: u16,
}

impl fmt::Debug for TunnelConnector {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("TunnelConnector")
            .field("host", &self.host)
            .field("port", &self.port)
            .finish_non_exhaustive()
    }
}

impl Connector<()> for TunnelConnector {
    type Out = TunnelTransport;

    fn connect(
        &self,
        details: &ConnectionDetails,
        _chained: Option<()>,
    ) -> Result<Option<Self::Out>, ureq::Error> {
        let budget = details
            .timeout
            .not_zero()
            .map(|d| *d)
            .unwrap_or(CONNECT_TIMEOUT);
        let stream = self
            .tunnel
            .open_channel(&self.host, self.port, budget)
            .map_err(|err| {
                if err.timed_out {
                    ureq::Error::Timeout(Timeout::Connect)
                } else {
                    ureq::Error::Io(io::Error::new(
                        io::ErrorKind::ConnectionRefused,
                        err.message,
                    ))
                }
            })?;
        let buffers = LazyBuffers::new(
            details.config.input_buffer_size(),
            details.config.output_buffer_size(),
        );
        let stream = Arc::new(TunnelShutdown(stream));
        let handle = Arc::downgrade(&stream) as Weak<dyn ShutdownHandle>;
        (details.register_shutdown)(handle)?;
        Ok(Some(TunnelTransport { stream, buffers }))
    }
}

impl PinnedHttpTransport {
    pub fn new(
        host: &str,
        port: u16,
        addrs: Vec<SocketAddr>,
        secure: bool,
        ssl: &SslConfig,
        budget: Duration,
    ) -> Result<Self, SqlDriverError> {
        Self::new_with_tunnel(host, port, addrs, secure, ssl, budget, None)
    }

    pub fn new_with_tunnel(
        host: &str,
        port: u16,
        addrs: Vec<SocketAddr>,
        secure: bool,
        ssl: &SslConfig,
        budget: Duration,
        tunnel: Option<Arc<SshTunnel>>,
    ) -> Result<Self, SqlDriverError> {
        let no_address = || SqlDriverError::connect("resolve", "dns", "No address to connect to.");
        if host.is_empty() || (tunnel.is_none() && addrs.is_empty()) {
            return Err(no_address());
        }
        let scheme = if secure { "https" } else { "http" };
        let base = Url::parse(&format!("{scheme}://{}:{port}", format_host_for_url(host)))
            .map_err(|_| no_address())?;
        let name = base.host().ok_or_else(no_address)?.to_owned();
        let tls = secure.then(|| PinnedTls::new(&name, ssl)).transpose()?;
        let agent = pinned_agent(host, port, &addrs, tunnel.as_ref(), tls.as_ref());
        Ok(Self {
            agent,
            base,
            host: host.to_string(),
            port,
            addrs,
            tunnel,
            tls,
            deadline: Instant::now() + budget,
        })
    }

    /// The same endpoint on connections of its own, which `abort` on this one leaves alone.
    fn separate(&self, budget: Duration) -> Self {
        Self {
            agent: pinned_agent(
                &self.host,
                self.port,
                &self.addrs,
                self.tunnel.as_ref(),
                self.tls.as_ref(),
            ),
            deadline: Instant::now() + budget,
            ..self.clone()
        }
    }

    pub fn restart_budget(&mut self, budget: Duration) {
        self.deadline = Instant::now() + budget;
    }

    /// Closes the connections in use, so the server sees the client leave, and refuses new ones.
    pub fn abort(&self) {
        self.agent.clone().shutdown();
    }

    pub fn stop_hook(&self) -> Box<dyn FnOnce() + Send> {
        let running = self.clone();
        Box::new(move || running.abort())
    }

    pub fn origin(&self) -> String {
        self.base.origin().ascii_serialization()
    }

    pub fn is_secure(&self) -> bool {
        self.tls.is_some()
    }

    fn send(
        &self,
        url: &str,
        headers: &[(&str, &str)],
        body: &str,
        deadline: Option<Instant>,
    ) -> Result<Response<Body>, SqlDriverError> {
        let parsed = Url::parse(url).map_err(|e| SqlDriverError::sql(e.to_string()))?;
        if parsed.origin() != self.base.origin() {
            return Err(SqlDriverError::connect(
                "policy",
                "blocked-host",
                "A request left the checked host.",
            ));
        }
        let mut req = self.agent.post(url);
        for (k, v) in headers {
            req = req.header(*k, *v);
        }
        if let Some(deadline) = deadline {
            let left = deadline.saturating_duration_since(Instant::now());
            if left.is_zero() {
                return Err(SqlDriverError::timed_out());
            }
            req = req.config().timeout_global(Some(left)).build();
        }
        req.send(body).map_err(|err| classify_ureq_error(&err))
    }

    /// One answer held whole, whatever its status.
    pub fn post(
        &self,
        url: &str,
        headers: &[(&str, &str)],
        body: &str,
    ) -> Result<HttpSqlResponse, SqlDriverError> {
        self.post_until(url, headers, body, Some(self.deadline))
    }

    /// `post` with its own limit; `None` leaves the end to whoever closes the connection.
    fn post_until(
        &self,
        url: &str,
        headers: &[(&str, &str)],
        body: &str,
        deadline: Option<Instant>,
    ) -> Result<HttpSqlResponse, SqlDriverError> {
        let response = self.send(url, headers, body, deadline)?;
        let status = response.status().as_u16();
        let mut resp_headers = HashMap::new();
        for (name, value) in response.headers() {
            if let Ok(v) = value.to_str() {
                resp_headers.insert(name.as_str().to_ascii_lowercase(), v.to_string());
            }
        }
        let mut buf = Vec::new();
        response
            .into_body()
            .into_reader()
            .take((MAX_HTTP_SQL_RESPONSE_BYTES + 1) as u64)
            .read_to_end(&mut buf)
            .map_err(body_error)?;
        if buf.len() > MAX_HTTP_SQL_RESPONSE_BYTES {
            return Err(SqlDriverError::sql(format!(
                "The answer is larger than {} MB, which this engine sends whole. Add a LIMIT to read it in parts.",
                MAX_HTTP_SQL_RESPONSE_BYTES / (1024 * 1024)
            )));
        }
        Ok(HttpSqlResponse {
            status,
            headers: resp_headers,
            body: String::from_utf8_lossy(&buf).into_owned(),
        })
    }

    /// `post` for the engines that send a token with every request: a refusal is a failed sign-in.
    fn post_with_token(
        &self,
        url: &str,
        headers: &[(&str, &str)],
        body: &str,
    ) -> Result<HttpSqlResponse, SqlDriverError> {
        let resp = self.post(url, headers, body)?;
        if matches!(resp.status, 401 | 403) {
            let (status, detail) = (resp.status, summary(&resp.body));
            let message = format!("Authentication failed (HTTP {status}): {detail}");
            return Err(SqlDriverError::connect("auth", "auth", message));
        }
        Ok(resp)
    }
}

fn pinned_agent(
    host: &str,
    port: u16,
    addrs: &[SocketAddr],
    tunnel: Option<&Arc<SshTunnel>>,
    tls: Option<&PinnedTls>,
) -> ureq::Agent {
    let config = ureq::Agent::config_builder()
        .proxy(None)
        .timeout_connect(Some(CONNECT_TIMEOUT))
        .max_redirects(0)
        .http_status_as_error(false)
        .build();
    if let Some(tunnel) = tunnel {
        let connector = TunnelConnector {
            tunnel: Arc::clone(tunnel),
            host: host.to_string(),
            port,
        };
        let resolver = TunnelDummyResolver;
        return match tls {
            Some(tls) => ureq::Agent::with_parts(config, connector.chain(tls.clone()), resolver),
            None => ureq::Agent::with_parts(config, connector, resolver),
        };
    }
    let resolver = PinnedAddrResolver {
        addrs: addrs.to_vec(),
    };
    let tcp = ().chain(TcpConnector::default());
    match tls {
        Some(tls) => ureq::Agent::with_parts(config, tcp.chain(tls.clone()), resolver),
        None => ureq::Agent::with_parts(config, tcp, resolver),
    }
}

/// A body that stops arriving: the server had already accepted the request.
fn body_error(err: io::Error) -> SqlDriverError {
    match ureq::Error::from(err) {
        ureq::Error::Timeout(_) => SqlDriverError::timed_out(),
        err => SqlDriverError::sql(err.to_string()),
    }
}

fn format_host_for_url(host: &str) -> String {
    let bare = host.trim_matches(['[', ']']);
    if bare.parse::<IpAddr>().is_ok_and(|ip| ip.is_ipv6()) {
        format!("[{bare}]")
    } else {
        bare.to_string()
    }
}

fn classify_ureq_error(err: &ureq::Error) -> SqlDriverError {
    let msg = err.to_string();
    match err {
        // The server never answered the connection, so no query is running.
        ureq::Error::Timeout(Timeout::Connect) => {
            SqlDriverError::connect("tcp", "unreachable", "No answer from the server.")
        }
        ureq::Error::Timeout(_) => SqlDriverError::timed_out(),
        ureq::Error::HostNotFound => SqlDriverError::connect("resolve", "dns", msg),
        ureq::Error::Rustls(tls) => {
            let fix = match tls {
                rustls::Error::InvalidCertificate(
                    CertificateError::NotValidForName
                    | CertificateError::NotValidForNameContext { .. },
                ) => "tls-hostname",
                rustls::Error::InvalidCertificate(_) => "tls-untrusted",
                // A plain HTTP answer to the TLS hello; a reset or hang-up proves nothing.
                rustls::Error::InvalidMessage(InvalidMessage::InvalidContentType) => {
                    "tls-unsupported"
                }
                _ => "unknown",
            };
            SqlDriverError::connect("tls", fix, msg)
        }
        ureq::Error::Io(io_err) => {
            if matches!(
                io_err.kind(),
                std::io::ErrorKind::ConnectionRefused
                    | std::io::ErrorKind::TimedOut
                    | std::io::ErrorKind::HostUnreachable
                    | std::io::ErrorKind::NetworkUnreachable
                    | std::io::ErrorKind::ConnectionReset
            ) {
                SqlDriverError::connect("tcp", "unreachable", msg)
            } else {
                SqlDriverError::connect("server", "unknown", msg)
            }
        }
        _ => SqlDriverError::connect("server", "unknown", msg),
    }
}

fn summary(body: &str) -> String {
    let collapsed: String = body.split_whitespace().collect::<Vec<_>>().join(" ");
    if collapsed.is_empty() {
        return "no details".to_string();
    }
    let end = collapsed.floor_char_boundary(collapsed.len().min(300));
    collapsed[..end].to_string()
}

fn parse_json_response(resp: &HttpSqlResponse) -> Result<Value, SqlDriverError> {
    serde_json::from_str::<Value>(&resp.body).map_err(|_| {
        SqlDriverError::sql(format!(
            "The server answered HTTP {} with something other than JSON: {}",
            resp.status,
            summary(&resp.body)
        ))
    })
}

fn percent_encode_component(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for byte in raw.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~') {
            out.push(byte as char);
        } else {
            use std::fmt::Write as _;
            let _ = write!(&mut out, "%{byte:02X}");
        }
    }
    out
}

pub(crate) fn row_object(names: &[String], values: Vec<Value>) -> Value {
    let mut map = Map::with_capacity(names.len());
    for (idx, name) in names.iter().enumerate() {
        map.insert(
            name.clone(),
            values.get(idx).cloned().unwrap_or(Value::Null),
        );
    }
    Value::Object(map)
}

pub type HttpRows = Box<dyn Iterator<Item = Result<Value, SqlDriverError>> + Send>;

/// Result returned by HTTP and socket SQL engine runs before first-window paging.
pub struct HttpQueryResult {
    pub columns: Vec<Value>,
    pub rows: HttpRows,
    /// The rows are still arriving, so reading them takes time of its own.
    pub streamed: bool,
    pub affected_rows: Option<u64>,
    pub execute_ms: f64,
}

fn held_rows(rows: Vec<Value>) -> HttpRows {
    Box::new(rows.into_iter().map(Ok))
}

// ------------------------------------------------ Shared SQLite catalog over HTTP

fn introspect_sqlite_remote<F>(
    mut query: F,
    request: &SqlIntrospectRequest,
    cloudflare: bool,
) -> Result<Value, SqlDriverError>
where
    F: FnMut(&str, &[Option<String>]) -> Result<Vec<Value>, SqlDriverError>,
{
    let user_object = |alias: &str| {
        if cloudflare {
            format!(
                "{alias}type IN ('table','view') AND {alias}name NOT LIKE 'sqlite\\_%' ESCAPE '\\' AND {alias}name NOT LIKE '\\_cf\\_%' ESCAPE '\\'"
            )
        } else {
            format!(
                "{alias}type IN ('table','view') AND {alias}name NOT LIKE 'sqlite\\_%' ESCAPE '\\'"
            )
        }
    };
    match request {
        SqlIntrospectRequest::Schemas => {
            let sql = format!(
                "SELECT COUNT(*) AS objects FROM sqlite_master WHERE {}",
                user_object("")
            );
            let rows = query(&sql, &[])?;
            let count = rows
                .first()
                .and_then(|r| value_as_u64(r.get("objects")))
                .unwrap_or(0);
            Ok(json!({ "schemas": [{ "name": "main", "objects": count }] }))
        }
        SqlIntrospectRequest::Objects { schema } => {
            if schema != "main" {
                return Ok(json!({ "objects": [], "truncated": false }));
            }
            let sql = format!(
                "SELECT type AS kind, name FROM sqlite_master WHERE {} ORDER BY type, name LIMIT {}",
                user_object(""),
                MAX_INTROSPECT_OBJECTS + 1
            );
            let rows = query(&sql, &[])?;
            let truncated = rows.len() > MAX_INTROSPECT_OBJECTS;
            let objects: Vec<Value> = rows
                .into_iter()
                .take(MAX_INTROSPECT_OBJECTS)
                .map(|r| {
                    json!({
                        "kind": value_as_string(r.get("kind")),
                        "name": value_as_string(r.get("name")),
                    })
                })
                .collect();
            Ok(json!({ "objects": objects, "truncated": truncated }))
        }
        SqlIntrospectRequest::Columns { schema } => {
            if schema != "main" {
                return Ok(json!({ "columns": [], "truncated": false }));
            }
            let sql = format!(
                "SELECT m.name AS tbl, p.name AS name, p.type AS type FROM sqlite_master m JOIN pragma_table_info(m.name) p WHERE {} ORDER BY m.name, p.cid LIMIT {}",
                user_object("m."),
                MAX_INTROSPECT_COLUMNS + 1
            );
            let rows = query(&sql, &[])?;
            let truncated = rows.len() > MAX_INTROSPECT_COLUMNS;
            let columns: Vec<Value> = rows
                .into_iter()
                .take(MAX_INTROSPECT_COLUMNS)
                .map(|r| {
                    let ty = value_as_string(r.get("type"));
                    json!({
                        "table": value_as_string(r.get("tbl")),
                        "name": value_as_string(r.get("name")),
                        "type": if ty.is_empty() { "VALUE".to_string() } else { ty },
                    })
                })
                .collect();
            Ok(json!({ "columns": columns, "truncated": truncated }))
        }
        SqlIntrospectRequest::Detail { name, kind, .. } => {
            let p = [Some(name.clone())];
            let master_rows = query("SELECT sql FROM sqlite_master WHERE name = ?", &p)?;
            let col_rows = query(
                "SELECT name, type, \"notnull\" AS not_null, dflt_value AS dflt, pk FROM pragma_table_info(?) ORDER BY cid",
                &p,
            )?;
            let key_rows = query(
                "SELECT [from] AS col, [table] AS ref_table, [to] AS ref_column FROM pragma_foreign_key_list(?)",
                &p,
            )?;
            let idx_rows = query(
                "SELECT l.name AS name, l.\"unique\" AS uniq, l.origin AS origin, i.name AS col FROM pragma_index_list(?) l JOIN pragma_index_info(l.name) i ORDER BY l.name, i.seqno",
                &p,
            )?;

            let mut refs: HashMap<String, Value> = HashMap::new();
            for row in key_rows {
                let col = value_as_string(row.get("col"));
                refs.insert(
                    col,
                    json!({
                        "schema": "main",
                        "table": value_as_string(row.get("ref_table")),
                        "column": value_as_string(row.get("ref_column")),
                    }),
                );
            }

            let columns: Vec<Value> = col_rows
                .into_iter()
                .map(|row| {
                    let col_name = value_as_string(row.get("name"));
                    let ty = value_as_string(row.get("type"));
                    let mut obj = Map::new();
                    obj.insert("name".into(), json!(col_name));
                    obj.insert(
                        "type".into(),
                        json!(if ty.is_empty() { "VALUE" } else { &ty }),
                    );
                    obj.insert(
                        "nullable".into(),
                        json!(value_as_i64(row.get("not_null")).unwrap_or(0) == 0),
                    );
                    if let Some(dflt) = row.get("dflt").filter(|v| !v.is_null()) {
                        obj.insert("default".into(), json!(value_as_string(Some(dflt))));
                    }
                    if value_as_i64(row.get("pk")).unwrap_or(0) > 0 {
                        obj.insert("primaryKey".into(), json!(true));
                    }
                    if let Some(r) = refs.get(&col_name) {
                        obj.insert("references".into(), r.clone());
                    }
                    Value::Object(obj)
                })
                .collect();

            let mut idx_order: Vec<String> = Vec::new();
            let mut idx_map: HashMap<String, (Vec<String>, bool, bool)> = HashMap::new();
            for row in idx_rows {
                let idx_name = value_as_string(row.get("name"));
                let uniq = value_as_i64(row.get("uniq")).unwrap_or(0) == 1;
                let primary = value_as_string(row.get("origin")) == "pk";
                let col = value_as_string(row.get("col"));
                let entry = idx_map.entry(idx_name.clone()).or_insert_with(|| {
                    idx_order.push(idx_name);
                    (Vec::new(), uniq, primary)
                });
                if !col.is_empty() {
                    entry.0.push(col);
                }
            }
            let indexes: Vec<Value> = idx_order
                .into_iter()
                .filter_map(|idx_name| {
                    let (cols, unique, primary) = idx_map.remove(&idx_name)?;
                    Some(json!({
                        "name": idx_name,
                        "columns": cols,
                        "unique": unique,
                        "primary": primary,
                    }))
                })
                .collect();

            let mut detail = json!({
                "kind": kind,
                "schema": "main",
                "name": name,
                "columns": columns,
                "indexes": indexes,
            });
            if let Some(sql_str) = master_rows
                .first()
                .and_then(|r| r.get("sql"))
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
            {
                detail["ddl"] = json!(format!("{sql_str};"));
            }
            Ok(json!({ "detail": detail }))
        }
    }
}

// ----------------------------------------------------------- Cloudflare D1

type D1RawResult = (Vec<String>, Vec<Vec<Value>>, Option<u64>);

pub struct D1Client {
    pub transport: PinnedHttpTransport,
    url: String,
    auth_header: String,
    read_only: bool,
}

impl D1Client {
    pub fn new(
        transport: PinnedHttpTransport,
        account_id: &str,
        database_id: &str,
        token: &str,
        read_only: bool,
    ) -> Self {
        let origin = transport.origin();
        let url = format!(
            "{origin}/client/v4/accounts/{}/d1/database/{}/raw",
            percent_encode_component(account_id),
            percent_encode_component(database_id)
        );
        Self {
            transport,
            url,
            auth_header: format!("Bearer {token}"),
            read_only,
        }
    }

    fn raw(&self, sql: &str, params: &[Option<String>]) -> Result<D1RawResult, SqlDriverError> {
        let payload = json!({
            "sql": sql,
            "params": params,
        })
        .to_string();
        let headers = [
            ("content-type", "application/json"),
            ("authorization", self.auth_header.as_str()),
        ];
        let resp = self
            .transport
            .post_with_token(&self.url, &headers, &payload)?;
        let answer = parse_json_response(&resp)?;
        let ok = answer.get("success").and_then(Value::as_bool) == Some(true);
        if !ok || resp.status != 200 {
            let first_err = answer
                .get("errors")
                .and_then(Value::as_array)
                .and_then(|arr| arr.first());
            let code = first_err
                .and_then(|e| e.get("code"))
                .and_then(Value::as_i64);
            let msg = first_err
                .and_then(|e| e.get("message"))
                .and_then(Value::as_str);
            if code == Some(D1_NO_DATABASE) || resp.status == 404 {
                return Err(SqlDriverError::connect(
                    "auth",
                    "database",
                    msg.unwrap_or("D1 database not found."),
                ));
            }
            return Err(SqlDriverError::sql(msg.map(str::to_string).unwrap_or_else(
                || format!("D1 answered HTTP {}: {}", resp.status, summary(&resp.body)),
            )));
        }
        let last = answer
            .get("result")
            .and_then(Value::as_array)
            .and_then(|arr| arr.last());
        let cols: Vec<String> = last
            .and_then(|l| l.get("results"))
            .and_then(|r| r.get("columns"))
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .enumerate()
                    .map(|(i, v)| {
                        v.as_str()
                            .map(str::to_string)
                            .unwrap_or_else(|| format!("column{}", i + 1))
                    })
                    .collect()
            })
            .unwrap_or_default();
        let rows: Vec<Vec<Value>> = last
            .and_then(|l| l.get("results"))
            .and_then(|r| r.get("rows"))
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(|row| row.as_array().cloned())
                    .collect()
            })
            .unwrap_or_default();
        let changes = last
            .and_then(|l| l.get("meta"))
            .and_then(|m| m.get("changes"))
            .and_then(Value::as_u64);
        Ok((cols, rows, changes))
    }

    fn query_objects(
        &self,
        sql: &str,
        params: &[Option<String>],
    ) -> Result<Vec<Value>, SqlDriverError> {
        let (cols, rows, _) = self.raw(sql, params)?;
        Ok(rows
            .into_iter()
            .map(|row| row_object(&cols, row.into_iter().map(d1_cell).collect()))
            .collect())
    }

    pub fn version(&self) -> Result<String, SqlDriverError> {
        let rows = self.query_objects("SELECT sqlite_version() AS v", &[])?;
        let v = rows
            .first()
            .map(|r| value_as_string(r.get("v")))
            .unwrap_or_default();
        Ok(format!("D1 (SQLite {v})"))
    }

    pub fn run(&self, sql: &str, read_write: bool) -> Result<HttpQueryResult, SqlDriverError> {
        if self.read_only && !read_write && is_write_sql_statement_on("d1", sql) {
            return Err(SqlDriverError::sql(
                "This connection is read-only, and on D1 it runs one SELECT, WITH or VALUES statement at a time.",
            ));
        }
        let started = Instant::now();
        let (cols, raw_rows, changes) = self.raw(sql, &[])?;
        let execute_ms = started.elapsed().as_secs_f64() * 1000.0;
        let columns: Vec<Value> = cols
            .iter()
            .enumerate()
            .map(|(i, name)| json!({ "name": name, "type": d1_column_type(&raw_rows, i) }))
            .collect();
        let rows: Vec<Value> = raw_rows
            .into_iter()
            .map(|r| row_object(&cols, r.into_iter().map(d1_cell).collect()))
            .collect();
        let affected_rows = if columns.is_empty() { changes } else { None };
        Ok(HttpQueryResult {
            columns,
            rows: held_rows(rows),
            streamed: false,
            affected_rows,
            execute_ms,
        })
    }

    pub fn introspect(&self, request: &SqlIntrospectRequest) -> Result<Value, SqlDriverError> {
        introspect_sqlite_remote(|sql, params| self.query_objects(sql, params), request, true)
    }
}

fn d1_cell(val: Value) -> Value {
    match val {
        Value::Array(bytes) => {
            let raw: Vec<u8> = bytes
                .iter()
                .map(|b| b.as_u64().unwrap_or(0) as u8)
                .collect();
            Value::String(base64_encode(&raw))
        }
        other => other,
    }
}

fn d1_column_type(rows: &[Vec<Value>], idx: usize) -> &'static str {
    let sample = rows
        .iter()
        .filter_map(|r| r.get(idx))
        .find(|v| !v.is_null());
    match sample {
        None => "VALUE",
        Some(Value::Number(n)) => {
            if n.is_i64() || n.is_u64() {
                "BIGINT"
            } else {
                "DOUBLE"
            }
        }
        Some(Value::Array(_)) => "BLOB",
        Some(_) => "TEXT",
    }
}

// --------------------------------------------------------- libSQL / Turso

pub struct LibsqlClient {
    pub transport: PinnedHttpTransport,
    url: String,
    auth_header: Option<String>,
    read_only: bool,
}

impl LibsqlClient {
    pub fn new(transport: PinnedHttpTransport, token: Option<&str>, read_only: bool) -> Self {
        let origin = transport.origin();
        let url = format!("{origin}/v2/pipeline");
        Self {
            transport,
            url,
            auth_header: token
                .filter(|t| !t.is_empty())
                .map(|t| format!("Bearer {t}")),
            read_only,
        }
    }

    fn pipeline(&self, requests: Vec<Value>, baton: Option<&str>) -> Result<Value, SqlDriverError> {
        let body = json!({
            "baton": baton,
            "requests": requests,
        })
        .to_string();
        let mut headers = vec![("content-type", "application/json")];
        if let Some(ref auth) = self.auth_header {
            headers.push(("authorization", auth.as_str()));
        }
        let resp = self.transport.post_with_token(&self.url, &headers, &body)?;
        if resp.status == 404 {
            return Err(SqlDriverError::sql(format!(
                "No libSQL server answers at {} (HTTP 404).",
                self.transport.origin()
            )));
        }
        if resp.status != 200 {
            return Err(SqlDriverError::sql(format!(
                "The libSQL server answered HTTP {}: {}",
                resp.status,
                summary(&resp.body)
            )));
        }
        parse_json_response(&resp)
    }

    fn execute_stmt(&self, sql: &str, params: &[Option<String>]) -> Result<Value, SqlDriverError> {
        let args: Vec<Value> = params.iter().map(hrana_arg).collect();
        let mut stmt = json!({ "sql": sql, "want_rows": true });
        if !args.is_empty() {
            stmt["args"] = Value::Array(args);
        }
        let answer = self.pipeline(
            vec![
                json!({ "type": "execute", "stmt": stmt }),
                json!({ "type": "close" }),
            ],
            None,
        )?;
        hrana_ok_result(
            answer
                .get("results")
                .and_then(Value::as_array)
                .and_then(|a| a.first()),
        )
    }

    fn query_objects(
        &self,
        sql: &str,
        params: &[Option<String>],
    ) -> Result<Vec<Value>, SqlDriverError> {
        let result = self.execute_stmt(sql, params)?;
        Ok(hrana_rows_objects(&result))
    }

    pub fn version(&self) -> Result<String, SqlDriverError> {
        let rows = self.query_objects("SELECT sqlite_version() AS v", &[])?;
        let v = rows
            .first()
            .map(|r| value_as_string(r.get("v")))
            .unwrap_or_default();
        Ok(format!("libSQL (SQLite {v})"))
    }

    pub fn run(&self, sql: &str, read_write: bool) -> Result<HttpQueryResult, SqlDriverError> {
        let started = Instant::now();
        let result = if self.read_only && !read_write {
            let desc_resp = self.pipeline(
                vec![
                    json!({ "type": "describe", "sql": sql }),
                    json!({ "type": "close" }),
                ],
                None,
            )?;
            let desc = hrana_ok_result(
                desc_resp
                    .get("results")
                    .and_then(Value::as_array)
                    .and_then(|a| a.first()),
            )?;
            if desc.get("is_readonly").and_then(Value::as_bool) != Some(true) {
                return Err(SqlDriverError::sql(
                    "This connection is read-only, and this statement may write.",
                ));
            }
            let answer = self.pipeline(
                vec![
                    json!({ "type": "execute", "stmt": { "sql": "BEGIN" } }),
                    json!({ "type": "execute", "stmt": { "sql": sql, "want_rows": true } }),
                    json!({ "type": "execute", "stmt": { "sql": "ROLLBACK" } }),
                    json!({ "type": "close" }),
                ],
                None,
            )?;
            let results = answer.get("results").and_then(Value::as_array);
            let _ = hrana_ok_result(results.and_then(|a| a.first()))?;
            hrana_ok_result(results.and_then(|a| a.get(1)))?
        } else {
            self.execute_stmt(sql, &[])?
        };
        let execute_ms = started.elapsed().as_secs_f64() * 1000.0;

        let cols_raw = result
            .get("cols")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        let columns: Vec<Value> = cols_raw
            .iter()
            .enumerate()
            .map(|(i, c)| {
                let name = c
                    .get("name")
                    .and_then(Value::as_str)
                    .map(str::to_string)
                    .unwrap_or_else(|| format!("column{}", i + 1));
                let decl = c.get("decltype").and_then(Value::as_str);
                json!({ "name": name, "type": sqlite_column_type(decl) })
            })
            .collect();
        let rows = hrana_rows_objects(&result);
        let affected_rows = if columns.is_empty() {
            result.get("affected_row_count").and_then(Value::as_u64)
        } else {
            None
        };
        Ok(HttpQueryResult {
            columns,
            rows: held_rows(rows),
            streamed: false,
            affected_rows,
            execute_ms,
        })
    }

    pub fn introspect(&self, request: &SqlIntrospectRequest) -> Result<Value, SqlDriverError> {
        introspect_sqlite_remote(
            |sql, params| self.query_objects(sql, params),
            request,
            false,
        )
    }

    pub fn apply_edits(
        &mut self,
        statements: &[RowEditStatement],
        budget: Duration,
    ) -> Result<usize, SqlEditError> {
        let deadline = Instant::now() + budget;
        // A commit that starts in time still gets its answer.
        self.transport.restart_budget(budget * 2);
        let mut steps = Vec::with_capacity(statements.len() + 1);
        steps.push(json!({ "stmt": { "sql": "BEGIN IMMEDIATE" } }));
        for (idx, stmt) in statements.iter().enumerate() {
            let args: Vec<Value> = stmt.params.iter().map(hrana_arg).collect();
            steps.push(json!({
                "condition": { "type": "ok", "step": idx },
                "stmt": { "sql": stmt.sql, "args": args },
            }));
        }
        let opened = self
            .pipeline(
                vec![json!({ "type": "batch", "batch": { "steps": steps } })],
                None,
            )
            .map_err(driver_to_edit_err)?;
        let baton = opened
            .get("baton")
            .and_then(Value::as_str)
            .map(str::to_string);

        let end_tx = |cmd: &str| -> Result<Value, SqlDriverError> {
            self.pipeline(
                vec![
                    json!({ "type": "execute", "stmt": { "sql": cmd } }),
                    json!({ "type": "close" }),
                ],
                baton.as_deref(),
            )
        };

        let check = (|| -> Result<(), SqlEditError> {
            let batch_res = hrana_ok_result(
                opened
                    .get("results")
                    .and_then(Value::as_array)
                    .and_then(|a| a.first()),
            )
            .map_err(driver_to_edit_err)?;
            if let Some(errs) = batch_res.get("step_errors").and_then(Value::as_array)
                && let Some(first_err) = errs.iter().find(|e| !e.is_null())
            {
                let msg = first_err
                    .get("message")
                    .and_then(Value::as_str)
                    .unwrap_or("libSQL batch edit failed");
                return Err(SqlEditError {
                    message: msg.to_string(),
                    fix: None,
                    edit: None,
                });
            }
            let step_results = batch_res.get("step_results").and_then(Value::as_array);
            for idx in 0..statements.len() {
                let touched = step_results
                    .and_then(|arr| arr.get(idx + 1))
                    .and_then(|r| r.get("affected_row_count"))
                    .and_then(Value::as_u64)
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
            if baton.is_none() {
                return Err(SqlEditError {
                    message: "The libSQL server closed the transaction before it could commit."
                        .to_string(),
                    fix: None,
                    edit: None,
                });
            }
            Ok(())
        })();

        if let Err(err) = check {
            if baton.is_some() {
                let _ = end_tx("ROLLBACK");
            }
            return Err(err);
        }

        let committed = end_tx("COMMIT").map_err(driver_to_edit_err)?;
        let _ = hrana_ok_result(
            committed
                .get("results")
                .and_then(Value::as_array)
                .and_then(|a| a.first()),
        )
        .map_err(driver_to_edit_err)?;
        Ok(statements.len())
    }
}

fn hrana_arg(value: &Option<String>) -> Value {
    match value {
        None => json!({ "type": "null" }),
        Some(s) => json!({ "type": "text", "value": s }),
    }
}

fn hrana_ok_result(result: Option<&Value>) -> Result<Value, SqlDriverError> {
    let Some(res) = result else {
        return Err(SqlDriverError::sql(
            "The libSQL server sent fewer results than requests.",
        ));
    };
    if res.get("type").and_then(Value::as_str) == Some("error") {
        let msg = res
            .get("error")
            .and_then(|e| e.get("message"))
            .and_then(Value::as_str)
            .unwrap_or("libSQL error");
        return Err(SqlDriverError::sql(msg));
    }
    Ok(res
        .get("response")
        .and_then(|r| r.get("result"))
        .cloned()
        .unwrap_or(Value::Null))
}

fn hrana_cell(val: Option<&Value>) -> Value {
    const MAX_SAFE_INT: i64 = 9_007_199_254_740_991;
    let Some(obj) = val.and_then(Value::as_object) else {
        return Value::Null;
    };
    match obj.get("type").and_then(Value::as_str).unwrap_or("") {
        "integer" => {
            let s = obj.get("value").and_then(Value::as_str).unwrap_or("0");
            if let Ok(n) = s.parse::<i64>()
                && (-MAX_SAFE_INT..=MAX_SAFE_INT).contains(&n)
            {
                json!(n)
            } else {
                Value::String(s.to_string())
            }
        }
        "float" => obj.get("value").cloned().unwrap_or(Value::Null),
        "text" => obj.get("value").cloned().unwrap_or(Value::Null),
        "blob" => {
            let b64 = obj.get("base64").and_then(Value::as_str).unwrap_or("");
            let pad = (4 - (b64.len() % 4)) % 4;
            let mut out = String::with_capacity(b64.len() + pad);
            out.push_str(b64);
            for _ in 0..pad {
                out.push('=');
            }
            Value::String(out)
        }
        _ => Value::Null,
    }
}

fn hrana_rows_objects(result: &Value) -> Vec<Value> {
    let names: Vec<String> = result
        .get("cols")
        .and_then(Value::as_array)
        .map(|cols| {
            cols.iter()
                .enumerate()
                .map(|(i, c)| {
                    c.get("name")
                        .and_then(Value::as_str)
                        .map(str::to_string)
                        .unwrap_or_else(|| format!("column{}", i + 1))
                })
                .collect()
        })
        .unwrap_or_default();
    result
        .get("rows")
        .and_then(Value::as_array)
        .map(|rows| {
            rows.iter()
                .map(|row| {
                    let vals = row
                        .as_array()
                        .map(|arr| arr.iter().map(|c| hrana_cell(Some(c))).collect())
                        .unwrap_or_default();
                    row_object(&names, vals)
                })
                .collect()
        })
        .unwrap_or_default()
}

// ------------------------------------------------------------- Neon Postgres

pub struct NeonClient {
    pub transport: PinnedHttpTransport,
    url: String,
    connection_string: String,
    read_only: bool,
}

impl NeonClient {
    pub fn new(
        transport: PinnedHttpTransport,
        db_host: &str,
        database: Option<&str>,
        user: Option<&str>,
        password: Option<&str>,
        read_only: bool,
    ) -> Self {
        let origin = transport.origin();
        let url = format!("{origin}/sql");
        let creds = match password {
            Some(pw) => format!(
                "{}:{}",
                percent_encode_component(user.unwrap_or("")),
                percent_encode_component(pw)
            ),
            None => percent_encode_component(user.unwrap_or("")),
        };
        let connection_string = format!(
            "postgresql://{creds}@{db_host}/{}?sslmode=require",
            percent_encode_component(database.unwrap_or(""))
        );
        Self {
            transport,
            url,
            connection_string,
            read_only,
        }
    }

    fn post_json(
        &self,
        body: &Value,
        batch_read_only: Option<bool>,
    ) -> Result<Value, SqlDriverError> {
        let mut headers = vec![
            ("content-type", "application/json"),
            ("neon-connection-string", self.connection_string.as_str()),
            ("neon-raw-text-output", "true"),
            ("neon-array-mode", "true"),
        ];
        let ro_str = batch_read_only.map(|b| if b { "true" } else { "false" });
        if let Some(ro) = ro_str {
            headers.push(("neon-batch-read-only", ro));
        }
        let resp = self
            .transport
            .post_with_token(&self.url, &headers, &body.to_string())?;
        if resp.status == 200 {
            return parse_json_response(&resp);
        }
        if let Ok(err_json) = serde_json::from_str::<Value>(&resp.body)
            && let Some(msg) = err_json.get("message").and_then(Value::as_str)
        {
            // Only without a SQLSTATE does the message decide: a query can name any relation.
            let code = err_json.get("code").and_then(Value::as_str);
            let refused = code.map_or_else(
                || {
                    msg.to_ascii_lowercase()
                        .contains("password authentication failed")
                },
                |code| matches!(code, "28P01" | "28000"),
            );
            if refused {
                return Err(SqlDriverError::connect("auth", "auth", msg));
            }
            static NO_DATABASE: LazyLock<Regex> =
                LazyLock::new(|| Regex::new(r"(?i)\bdatabase \S+ does not exist").expect("regex"));
            if code.map_or_else(|| NO_DATABASE.is_match(msg), |code| code == "3D000") {
                return Err(SqlDriverError::connect("auth", "database", msg));
            }
            return Err(SqlDriverError::sql(msg));
        }
        Err(SqlDriverError::sql(format!(
            "Neon answered HTTP {}: {}",
            resp.status,
            summary(&resp.body)
        )))
    }

    fn batch(&self, queries: Vec<Value>, read_only: bool) -> Result<Value, SqlDriverError> {
        let count = queries.len();
        let answer = self.post_json(&json!({ "queries": queries }), Some(read_only))?;
        answer
            .get("results")
            .and_then(Value::as_array)
            .and_then(|arr| arr.get(count.saturating_sub(1)))
            .cloned()
            .ok_or_else(|| SqlDriverError::sql("Neon sent fewer results than queries."))
    }

    fn one(&self, sql: &str) -> Result<Value, SqlDriverError> {
        if self.read_only {
            self.batch(vec![json!({ "query": sql, "params": [] })], true)
        } else {
            self.post_json(&json!({ "query": sql, "params": [] }), None)
        }
    }

    pub fn version(&self) -> Result<String, SqlDriverError> {
        let shown = self.one("SHOW server_version")?;
        let raw = shown
            .get("rows")
            .and_then(Value::as_array)
            .and_then(|r| r.first())
            .and_then(Value::as_array)
            .and_then(|r| r.first())
            .and_then(Value::as_str)
            .unwrap_or("");
        let short = raw.split(' ').next().unwrap_or("");
        Ok(format!("PostgreSQL {short} (Neon)"))
    }

    pub fn run(&self, sql: &str, read_write: bool) -> Result<HttpQueryResult, SqlDriverError> {
        let started = Instant::now();
        let result = if self.read_only && !read_write {
            self.batch(vec![json!({ "query": sql, "params": [] })], true)?
        } else {
            self.post_json(&json!({ "query": sql, "params": [] }), None)?
        };
        let execute_ms = started.elapsed().as_secs_f64() * 1000.0;
        let fields = result
            .get("fields")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        let columns: Vec<Value> = fields
            .iter()
            .map(|f| {
                let name = f.get("name").and_then(Value::as_str).unwrap_or("");
                let oid = f.get("dataTypeID").and_then(Value::as_u64).unwrap_or(25) as u32;
                let modifier = f
                    .get("dataTypeModifier")
                    .and_then(Value::as_i64)
                    .unwrap_or(-1) as i32;
                json!({ "name": name, "type": postgres_column_type(oid, modifier) })
            })
            .collect();
        let rows = neon_rows_objects(&result);
        let affected_rows = if columns.is_empty() {
            result.get("rowCount").and_then(Value::as_u64)
        } else {
            None
        };
        Ok(HttpQueryResult {
            columns,
            rows: held_rows(rows),
            streamed: false,
            affected_rows,
            execute_ms,
        })
    }

    pub fn estimate_rows(&self, sql: &str) -> Result<Option<u64>, SqlDriverError> {
        let res = match self.batch(
            vec![json!({ "query": format!("EXPLAIN (FORMAT JSON) {sql}"), "params": [] })],
            true,
        ) {
            Ok(v) => v,
            Err(_) => return Ok(None),
        };
        let plan_cell = res
            .get("rows")
            .and_then(Value::as_array)
            .and_then(|r| r.first())
            .and_then(Value::as_array)
            .and_then(|r| r.first());
        Ok(explain_row_estimate(plan_cell))
    }

    pub fn introspect(&self, request: &SqlIntrospectRequest) -> Result<Value, SqlDriverError> {
        introspect_postgres_remote(
            |sql, params| {
                let res = self.batch(
                    vec![
                        json!({ "query": "SET LOCAL search_path = pg_catalog, pg_temp", "params": [] }),
                        json!({ "query": "SET LOCAL statement_timeout = 25000", "params": [] }),
                        json!({ "query": sql, "params": params }),
                    ],
                    true,
                )?;
                Ok(neon_rows_objects(&res))
            },
            request,
        )
    }

    pub fn apply_edits(&mut self, statements: &[RowEditStatement]) -> Result<usize, SqlEditError> {
        self.transport
            .restart_budget(Duration::from_millis(ROW_EDIT_BUDGET_MS));
        let budget = ROW_EDIT_BUDGET_MS / 2;
        let mut queries = Vec::with_capacity(statements.len() + 3);
        queries.push(json!({
            "query": format!("SET LOCAL lock_timeout = '{EDIT_LOCK_WAIT_S}s'"),
            "params": [],
        }));
        queries.push(json!({
            "query": format!("SET LOCAL statement_timeout = '{budget}ms'"),
            "params": [],
        }));
        for (idx, stmt) in statements.iter().enumerate() {
            queries.push(json!({
                "query": format!(
                    "WITH changed AS ({} RETURNING 1) SELECT CASE WHEN count(*) = 1 THEN 1 ELSE CAST('lingua-edit-conflict-{}-' || count(*) AS integer) END FROM changed",
                    stmt.sql,
                    idx + 1
                ),
                "params": stmt.params,
            }));
        }
        queries.push(json!({
            "query": format!(
                "SELECT CASE WHEN clock_timestamp() - transaction_timestamp() < interval '{budget} milliseconds' THEN 1 ELSE CAST('lingua-edit-too-slow ' || clock_timestamp() AS integer) END"
            ),
            "params": [],
        }));

        if let Err(err) = self.batch(queries, false) {
            if let Some(conflict) = parse_neon_edit_conflict(&err.message) {
                return Err(conflict.into());
            }
            if err.message.contains("lingua-edit-too-slow") {
                return Err(RowEditFailure::TooSlow.into());
            }
            return Err(driver_to_edit_err(err));
        }
        Ok(statements.len())
    }
}

fn parse_neon_edit_conflict(msg: &str) -> Option<RowEditFailure> {
    let idx = msg.find("lingua-edit-conflict-")?;
    let rest = &msg[idx + "lingua-edit-conflict-".len()..];
    let dash = rest.find('-')?;
    let change = rest[..dash].parse::<usize>().ok()?;
    let after = &rest[dash + 1..];
    let digits: String = after.chars().take_while(|c| c.is_ascii_digit()).collect();
    let touched = digits.parse::<u64>().ok()?;
    Some(RowEditFailure::Conflict { change, touched })
}

pub fn postgres_column_type(oid: u32, modifier: i32) -> String {
    if oid == 1700 && modifier > 4 {
        let m = modifier - 4;
        return format!("DECIMAL({},{})", (m >> 16) & 0xffff, m & 0xffff);
    }
    match oid {
        16 => "BOOLEAN".into(),
        17 => "BLOB".into(),
        18 | 1042 => "CHAR".into(),
        19 => "NAME".into(),
        20 => "BIGINT".into(),
        21 => "SMALLINT".into(),
        23 => "INTEGER".into(),
        25 => "TEXT".into(),
        26 => "OID".into(),
        114 => "JSON".into(),
        142 => "XML".into(),
        700 => "REAL".into(),
        701 => "DOUBLE".into(),
        790 => "MONEY".into(),
        1043 => "VARCHAR".into(),
        1082 => "DATE".into(),
        1083 => "TIME".into(),
        1114 => "TIMESTAMP".into(),
        1184 => "TIMESTAMP WITH TIME ZONE".into(),
        1186 => "INTERVAL".into(),
        1266 => "TIME WITH TIME ZONE".into(),
        1700 => "DECIMAL".into(),
        2950 => "UUID".into(),
        3802 => "JSONB".into(),
        other => format!("OID {other}"),
    }
}

pub fn explain_row_estimate(plan: Option<&Value>) -> Option<u64> {
    let val = plan?;
    let parsed: Value = match val {
        Value::String(s) => serde_json::from_str(s).ok()?,
        other => other.clone(),
    };
    let plan0 = parsed.as_array()?.first()?.get("Plan")?;
    let node = if plan0.get("Node Type").and_then(Value::as_str) == Some("ModifyTable")
        && let Some(sub) = plan0
            .get("Plans")
            .and_then(Value::as_array)
            .and_then(|a| a.first())
    {
        sub
    } else {
        plan0
    };
    node.get("Plan Rows")
        .and_then(|v| v.as_u64().or_else(|| v.as_f64().map(|f| f.max(0.0) as u64)))
}

pub(crate) fn postgres_text_cell(val: Option<&str>, oid: u32) -> Value {
    let Some(s) = val else {
        return Value::Null;
    };
    if oid == 16 {
        return Value::Bool(s == "t");
    }
    if matches!(oid, 21 | 23 | 26 | 700 | 701) {
        if let Ok(i) = s.parse::<i64>() {
            return json!(i);
        }
        if let Ok(f) = s.parse::<f64>()
            && f.is_finite()
            && let Some(num) = Number::from_f64(f)
        {
            return Value::Number(num);
        }
        return Value::String(s.to_string());
    }
    if oid == 17 {
        let bytes = match s.strip_prefix("\\x") {
            Some(hex) => decode_hex(hex),
            None => decode_bytea_escape(s),
        };
        if let Some(bytes) = bytes {
            return Value::String(base64_encode(&bytes));
        }
    }
    Value::String(s.to_string())
}

fn neon_cell(val: Option<&Value>, oid: u32) -> Value {
    postgres_text_cell(val.and_then(Value::as_str), oid)
}

/// `bytea_output = 'escape'`: a backslash is doubled, and other bytes may be three octal digits.
fn decode_bytea_escape(text: &str) -> Option<Vec<u8>> {
    let mut out = Vec::with_capacity(text.len());
    let mut rest = text.as_bytes();
    while let Some((&byte, after)) = rest.split_first() {
        rest = after;
        if byte != b'\\' {
            out.push(byte);
        } else if let Some(after) = rest.strip_prefix(b"\\") {
            out.push(byte);
            rest = after;
        } else {
            let (digits, after) = rest.split_at_checked(3)?;
            let digits = std::str::from_utf8(digits).ok()?;
            out.push(u8::from_str_radix(digits, 8).ok()?);
            rest = after;
        }
    }
    Some(out)
}

fn decode_hex(hex: &str) -> Option<Vec<u8>> {
    if !hex.len().is_multiple_of(2) {
        return None;
    }
    let mut out = Vec::with_capacity(hex.len() / 2);
    for chunk in hex.as_bytes().as_chunks::<2>().0 {
        let s = std::str::from_utf8(chunk).ok()?;
        out.push(u8::from_str_radix(s, 16).ok()?);
    }
    Some(out)
}

fn neon_rows_objects(result: &Value) -> Vec<Value> {
    let fields = result
        .get("fields")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let names: Vec<String> = fields
        .iter()
        .map(|f| {
            f.get("name")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string()
        })
        .collect();
    let oids: Vec<u32> = fields
        .iter()
        .map(|f| f.get("dataTypeID").and_then(Value::as_u64).unwrap_or(25) as u32)
        .collect();
    result
        .get("rows")
        .and_then(Value::as_array)
        .map(|rows| {
            rows.iter()
                .map(|row| {
                    let vals = row
                        .as_array()
                        .map(|arr| {
                            arr.iter()
                                .enumerate()
                                .map(|(i, cell)| {
                                    let oid = oids.get(i).copied().unwrap_or(25);
                                    neon_cell(Some(cell), oid)
                                })
                                .collect()
                        })
                        .unwrap_or_default();
                    row_object(&names, vals)
                })
                .collect()
        })
        .unwrap_or_default()
}

fn parse_pg_text_array(raw: &str) -> Vec<String> {
    let inner = raw
        .strip_prefix('{')
        .and_then(|s| s.strip_suffix('}'))
        .unwrap_or(raw);
    if inner.is_empty() {
        return Vec::new();
    }
    let mut out = Vec::new();
    let mut cur = String::new();
    let mut in_quotes = false;
    let mut chars = inner.chars().peekable();
    while let Some(c) = chars.next() {
        if in_quotes {
            if c == '\\' {
                if let Some(next) = chars.next() {
                    cur.push(next);
                }
            } else if c == '"' {
                in_quotes = false;
            } else {
                cur.push(c);
            }
        } else if c == '"' {
            in_quotes = true;
        } else if c == ',' {
            out.push(std::mem::take(&mut cur));
        } else {
            cur.push(c);
        }
    }
    out.push(cur);
    out
}

fn pg_quote(name: &str) -> String {
    format!("\"{}\"", name.replace('"', "\"\""))
}

pub fn introspect_postgres_remote<F>(
    mut query: F,
    request: &SqlIntrospectRequest,
) -> Result<Value, SqlDriverError>
where
    F: FnMut(&str, &[Option<String>]) -> Result<Vec<Value>, SqlDriverError>,
{
    match request {
        SqlIntrospectRequest::Schemas => {
            let sql = format!(
                "SELECT n.nspname AS name, \
                 (SELECT count(*) FROM pg_class c WHERE c.relnamespace = n.oid AND c.relkind IN ('r','p','v','m','S') AND NOT c.relispartition) \
                 + (SELECT count(*) FROM pg_proc p WHERE p.pronamespace = n.oid AND p.prokind IN ('f','p') \
                    AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = p.oid AND d.deptype = 'e')) AS objects \
                 FROM pg_namespace n \
                 WHERE n.nspname NOT LIKE 'pg\\_%' AND n.nspname <> 'information_schema' AND has_schema_privilege(n.oid, 'USAGE') \
                 ORDER BY n.nspname = 'public' DESC, n.nspname LIMIT {}",
                MAX_INTROSPECT_OBJECTS + 1
            );
            let rows = query(&sql, &[])?;
            let truncated = rows.len() > MAX_INTROSPECT_OBJECTS;
            let schemas: Vec<Value> = rows
                .into_iter()
                .take(MAX_INTROSPECT_OBJECTS)
                .map(|r| {
                    json!({
                        "name": value_as_string(r.get("name")),
                        "objects": value_as_u64(r.get("objects")).unwrap_or(0),
                    })
                })
                .collect();
            Ok(json!({ "schemas": schemas, "truncated": truncated }))
        }
        SqlIntrospectRequest::Objects { schema } => {
            let sql = format!(
                "SELECT * FROM ( \
                   SELECT CASE c.relkind WHEN 'v' THEN 'view' WHEN 'm' THEN 'matview' WHEN 'S' THEN 'sequence' ELSE 'table' END AS kind, \
                     c.relname AS name, \
                     CASE WHEN c.relkind IN ('r','p','m') AND c.reltuples >= 0 THEN c.reltuples::bigint END AS rows, \
                     NULL::text AS signature \
                   FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace \
                   WHERE n.nspname = $1 AND c.relkind IN ('r','p','v','m','S') AND NOT c.relispartition \
                   UNION ALL \
                   SELECT CASE p.prokind WHEN 'p' THEN 'procedure' ELSE 'function' END, p.proname, NULL, oidvectortypes(p.proargtypes) \
                   FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace \
                   WHERE n.nspname = $1 AND p.prokind IN ('f','p') \
                     AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = p.oid AND d.deptype = 'e') \
                   UNION ALL \
                   SELECT 'extension', e.extname, NULL, e.extversion \
                   FROM pg_extension e JOIN pg_namespace n ON n.oid = e.extnamespace WHERE n.nspname = $1 \
                 ) objects ORDER BY kind, name LIMIT {}",
                MAX_INTROSPECT_OBJECTS + 1
            );
            let rows = query(&sql, &[Some(schema.clone())])?;
            let truncated = rows.len() > MAX_INTROSPECT_OBJECTS;
            let objects: Vec<Value> = rows
                .into_iter()
                .take(MAX_INTROSPECT_OBJECTS)
                .map(|r| {
                    let mut obj = json!({
                        "kind": value_as_string(r.get("kind")),
                        "name": value_as_string(r.get("name")),
                    });
                    if let Some(est) = value_as_u64(r.get("rows")) {
                        obj["rowEstimate"] = json!(est);
                    }
                    if let Some(sig) = r.get("signature").filter(|v| !v.is_null()) {
                        obj["signature"] = json!(value_as_string(Some(sig)));
                    }
                    obj
                })
                .collect();
            Ok(json!({ "objects": objects, "truncated": truncated }))
        }
        SqlIntrospectRequest::Columns { schema } => {
            let sql = format!(
                "SELECT c.relname AS \"table\", a.attname AS name, format_type(a.atttypid, a.atttypmod) AS type \
                 FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace \
                 WHERE n.nspname = $1 AND c.relkind IN ('r','p','v','m') AND a.attnum > 0 AND NOT a.attisdropped \
                 ORDER BY c.relname, a.attnum LIMIT {}",
                MAX_INTROSPECT_COLUMNS + 1
            );
            let rows = query(&sql, &[Some(schema.clone())])?;
            let truncated = rows.len() > MAX_INTROSPECT_COLUMNS;
            let columns: Vec<Value> = rows
                .into_iter()
                .take(MAX_INTROSPECT_COLUMNS)
                .map(|r| {
                    json!({
                        "table": value_as_string(r.get("table")),
                        "name": value_as_string(r.get("name")),
                        "type": value_as_string(r.get("type")),
                    })
                })
                .collect();
            Ok(json!({ "columns": columns, "truncated": truncated }))
        }
        SqlIntrospectRequest::Detail {
            schema,
            name,
            kind,
            signature,
        } => {
            let qualified = format!("{}.{}", pg_quote(schema), pg_quote(name));
            if kind == "function" || kind == "procedure" {
                let rows = query(
                    "SELECT pg_get_functiondef(to_regprocedure(format('%I.%I(%s)', $1::text, $2::text, $3::text))) AS def",
                    &[
                        Some(schema.clone()),
                        Some(name.clone()),
                        Some(signature.clone().unwrap_or_default()),
                    ],
                )?;
                let mut detail = json!({
                    "kind": kind,
                    "schema": schema,
                    "name": name,
                    "columns": [],
                    "indexes": [],
                });
                if let Some(def) = rows
                    .first()
                    .and_then(|r| r.get("def"))
                    .filter(|v| !v.is_null())
                {
                    detail["ddl"] = json!(value_as_string(Some(def)));
                }
                return Ok(json!({ "detail": detail }));
            }
            if kind == "sequence" {
                let rows = query(
                    "SELECT start_value, increment_by, min_value, max_value, cycle FROM pg_sequences WHERE schemaname = $1 AND sequencename = $2",
                    &[Some(schema.clone()), Some(name.clone())],
                )?;
                let mut detail = json!({
                    "kind": kind,
                    "schema": schema,
                    "name": name,
                    "columns": [],
                    "indexes": [],
                });
                if let Some(row) = rows.first() {
                    let cyc = if row.get("cycle").and_then(Value::as_bool) == Some(true) {
                        " CYCLE"
                    } else {
                        ""
                    };
                    detail["ddl"] = json!(format!(
                        "CREATE SEQUENCE {qualified}\n  START WITH {} INCREMENT BY {}\n  MINVALUE {} MAXVALUE {}{cyc};",
                        value_as_string(row.get("start_value")),
                        value_as_string(row.get("increment_by")),
                        value_as_string(row.get("min_value")),
                        value_as_string(row.get("max_value")),
                    ));
                }
                return Ok(json!({ "detail": detail }));
            }
            if kind == "extension" {
                let rows = query(
                    "SELECT e.extversion AS version FROM pg_extension e JOIN pg_namespace n ON n.oid = e.extnamespace WHERE n.nspname = $1 AND e.extname = $2",
                    &[Some(schema.clone()), Some(name.clone())],
                )?;
                let ver_clause = rows
                    .first()
                    .and_then(|r| r.get("version"))
                    .filter(|v| !v.is_null())
                    .map(|v| {
                        format!(
                            " VERSION '{}'",
                            value_as_string(Some(v)).replace('\'', "''")
                        )
                    })
                    .unwrap_or_default();
                return Ok(json!({
                    "detail": {
                        "kind": kind,
                        "schema": schema,
                        "name": name,
                        "columns": [],
                        "indexes": [],
                        "ddl": format!("CREATE EXTENSION {}{ver_clause} SCHEMA {};", pg_quote(name), pg_quote(schema)),
                    }
                }));
            }

            let params = [Some(schema.clone()), Some(name.clone())];
            let col_rows = query(
                "SELECT a.attname AS name, format_type(a.atttypid, a.atttypmod) AS type, NOT a.attnotnull AS nullable, \
                 pg_get_expr(d.adbin, d.adrelid) AS \"default\" \
                 FROM pg_attribute a LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum \
                 WHERE a.attrelid = to_regclass(format('%I.%I', $1::text, $2::text)) AND a.attnum > 0 AND NOT a.attisdropped ORDER BY a.attnum",
                &params,
            )?;
            let key_rows = query(
                "SELECT con.contype AS type, a.attname AS \"column\", nf.nspname AS ref_schema, cf.relname AS ref_table, af.attname AS ref_column \
                 FROM pg_constraint con \
                 CROSS JOIN LATERAL unnest(con.conkey) WITH ORDINALITY AS k(attnum, ord) \
                 JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = k.attnum \
                 LEFT JOIN pg_class cf ON cf.oid = con.confrelid \
                 LEFT JOIN pg_namespace nf ON nf.oid = cf.relnamespace \
                 LEFT JOIN pg_attribute af ON af.attrelid = con.confrelid AND af.attnum = con.confkey[k.ord] \
                 WHERE con.conrelid = to_regclass(format('%I.%I', $1::text, $2::text)) AND con.contype IN ('p','f') AND (con.contype = 'p' OR array_length(con.conkey, 1) = 1)",
                &params,
            )?;
            let idx_rows = query(
                "SELECT i.relname AS name, ix.indisunique AS \"unique\", ix.indisprimary AS \"primary\", \
                 ARRAY(SELECT pg_get_indexdef(ix.indexrelid, k, true) FROM generate_series(1, ix.indnkeyatts) k) AS columns \
                 FROM pg_index ix JOIN pg_class i ON i.oid = ix.indexrelid \
                 WHERE ix.indrelid = to_regclass(format('%I.%I', $1::text, $2::text)) ORDER BY ix.indisprimary DESC, i.relname",
                &params,
            )?;
            let size_rows = query(
                "SELECT pg_total_relation_size(c.oid) AS size, CASE WHEN c.reltuples >= 0 THEN c.reltuples::bigint END AS rows, c.relkind AS kind, \
                 CASE WHEN c.relkind IN ('v','m') THEN pg_get_viewdef(c.oid, true) END AS viewdef \
                 FROM pg_class c WHERE c.oid = to_regclass(format('%I.%I', $1::text, $2::text))",
                &params,
            )?;
            let con_rows = query(
                "SELECT conname AS name, pg_get_constraintdef(oid, true) AS def FROM pg_constraint \
                 WHERE conrelid = to_regclass(format('%I.%I', $1::text, $2::text)) ORDER BY contype = 'p' DESC, conname",
                &params,
            )?;

            let primary: HashSet<String> = key_rows
                .iter()
                .filter(|r| value_as_string(r.get("type")) == "p")
                .map(|r| value_as_string(r.get("column")))
                .collect();
            let mut refs: HashMap<String, Value> = HashMap::new();
            for row in &key_rows {
                if value_as_string(row.get("type")) == "f"
                    && let Some(rt) = row.get("ref_table").filter(|v| !v.is_null())
                {
                    refs.insert(
                        value_as_string(row.get("column")),
                        json!({
                            "schema": value_as_string(row.get("ref_schema")),
                            "table": value_as_string(Some(rt)),
                            "column": value_as_string(row.get("ref_column")),
                        }),
                    );
                }
            }

            let columns: Vec<Value> = col_rows
                .iter()
                .map(|r| {
                    let col_name = value_as_string(r.get("name"));
                    let mut obj = Map::new();
                    obj.insert("name".into(), json!(col_name));
                    obj.insert("type".into(), json!(value_as_string(r.get("type"))));
                    obj.insert(
                        "nullable".into(),
                        json!(r.get("nullable").and_then(Value::as_bool) == Some(true)),
                    );
                    if let Some(d) = r.get("default").filter(|v| !v.is_null()) {
                        obj.insert("default".into(), json!(value_as_string(Some(d))));
                    }
                    if primary.contains(&col_name) {
                        obj.insert("primaryKey".into(), json!(true));
                    }
                    if let Some(rf) = refs.get(&col_name) {
                        obj.insert("references".into(), rf.clone());
                    }
                    Value::Object(obj)
                })
                .collect();

            let indexes: Vec<Value> = idx_rows
                .iter()
                .map(|r| {
                    let cols: Vec<String> = match r.get("columns") {
                        Some(Value::String(s)) => parse_pg_text_array(s),
                        _ => Vec::new(),
                    };
                    json!({
                        "name": value_as_string(r.get("name")),
                        "columns": cols,
                        "unique": r.get("unique").and_then(Value::as_bool) == Some(true),
                        "primary": r.get("primary").and_then(Value::as_bool) == Some(true),
                    })
                })
                .collect();

            let size_row = size_rows.first();
            let ddl = if kind == "view" || kind == "matview" {
                size_row
                    .and_then(|r| r.get("viewdef"))
                    .filter(|v| !v.is_null())
                    .map(|v| {
                        format!(
                            "CREATE {}VIEW {qualified} AS\n{}",
                            if kind == "matview" {
                                "MATERIALIZED "
                            } else {
                                ""
                            },
                            value_as_string(Some(v)).trim_end()
                        )
                    })
            } else {
                let mut lines: Vec<String> = columns
                    .iter()
                    .map(|c| {
                        let cn = c["name"].as_str().unwrap_or("");
                        let ct = c["type"].as_str().unwrap_or("");
                        let nn = if c["nullable"].as_bool() == Some(true) {
                            ""
                        } else {
                            " NOT NULL"
                        };
                        let df = c
                            .get("default")
                            .and_then(Value::as_str)
                            .map(|d| format!(" DEFAULT {d}"))
                            .unwrap_or_default();
                        format!("  {} {ct}{nn}{df}", pg_quote(cn))
                    })
                    .collect();
                for con in &con_rows {
                    lines.push(format!(
                        "  CONSTRAINT {} {}",
                        pg_quote(&value_as_string(con.get("name"))),
                        value_as_string(con.get("def"))
                    ));
                }
                let mut ddl_text = format!("CREATE TABLE {qualified} (\n{}\n);", lines.join(",\n"));
                let con_names: HashSet<String> = con_rows
                    .iter()
                    .map(|r| value_as_string(r.get("name")))
                    .collect();
                let extra: Vec<String> = indexes
                    .iter()
                    .filter(|ix| {
                        ix["primary"].as_bool() != Some(true)
                            && !con_names.contains(ix["name"].as_str().unwrap_or(""))
                    })
                    .map(|ix| {
                        let cols = ix["columns"]
                            .as_array()
                            .map(|a| {
                                a.iter()
                                    .filter_map(Value::as_str)
                                    .collect::<Vec<_>>()
                                    .join(", ")
                            })
                            .unwrap_or_default();
                        format!("-- index {} ({cols})", ix["name"].as_str().unwrap_or(""))
                    })
                    .collect();
                if !extra.is_empty() {
                    ddl_text.push('\n');
                    ddl_text.push_str(&extra.join("\n"));
                }
                Some(ddl_text)
            };

            let mut detail = json!({
                "kind": kind,
                "schema": schema,
                "name": name,
                "columns": columns,
                "indexes": indexes,
            });
            if let Some(est) = size_row.and_then(|r| value_as_u64(r.get("rows"))) {
                detail["rowEstimate"] = json!(est);
            }
            if let Some(sz) = size_row.and_then(|r| value_as_u64(r.get("size"))) {
                detail["sizeBytes"] = json!(sz);
            }
            if let Some(d) = ddl {
                detail["ddl"] = json!(d);
            }
            Ok(json!({ "detail": detail }))
        }
    }
}

// -------------------------------------------------------------- ClickHouse

#[derive(Clone)]
pub struct ClickHouseClient {
    transport: PinnedHttpTransport,
    auth_header: String,
    database: Option<String>,
    read_only: bool,
}

impl ClickHouseClient {
    #[allow(clippy::too_many_arguments)]
    pub fn connect(
        host: &str,
        port: u16,
        addrs: Vec<SocketAddr>,
        ssl: &SslConfig,
        user: Option<&str>,
        password: Option<&str>,
        database: Option<&str>,
        read_only: bool,
        budget: Duration,
    ) -> Result<Self, SqlDriverError> {
        Self::connect_with_tunnel(
            host, port, addrs, ssl, user, password, database, read_only, budget, None,
        )
    }

    #[allow(clippy::too_many_arguments)]
    pub fn connect_with_tunnel(
        host: &str,
        port: u16,
        addrs: Vec<SocketAddr>,
        ssl: &SslConfig,
        user: Option<&str>,
        password: Option<&str>,
        database: Option<&str>,
        read_only: bool,
        budget: Duration,
        tunnel: Option<Arc<SshTunnel>>,
    ) -> Result<Self, SqlDriverError> {
        let user_str = user.filter(|u| !u.is_empty()).unwrap_or("default");
        let pw_str = password.unwrap_or("");
        let auth_header = format!(
            "Basic {}",
            base64_encode(format!("{user_str}:{pw_str}").as_bytes())
        );
        let deadline = Instant::now() + budget;
        let open = |secure: bool| -> Result<Self, SqlDriverError> {
            let left = deadline.saturating_duration_since(Instant::now());
            let client = Self {
                transport: PinnedHttpTransport::new_with_tunnel(
                    host,
                    port,
                    addrs.clone(),
                    secure,
                    ssl,
                    left,
                    tunnel.clone(),
                )?,
                auth_header: auth_header.clone(),
                database: database.filter(|d| !d.is_empty()).map(str::to_string),
                read_only,
            };
            client.sign_in()?;
            Ok(client)
        };
        match open(ssl.mode != "disable") {
            Err(err) if ssl.mode == "prefer" && err.fix == Some("tls-unsupported") => open(false),
            opened => opened,
        }
    }

    pub fn is_secure(&self) -> bool {
        self.transport.is_secure()
    }

    fn build_url(&self, extra_params: &[(&str, String)]) -> String {
        let mut pairs: Vec<String> = vec![
            "output_format_json_quote_64bit_integers=1".to_string(),
            "output_format_json_quote_decimals=1".to_string(),
        ];
        if let Some(ref db) = self.database {
            pairs.push(format!("database={}", percent_encode_component(db)));
        }
        for (k, v) in extra_params {
            pairs.push(format!(
                "{}={}",
                percent_encode_component(k),
                percent_encode_component(v)
            ));
        }
        format!("{}/?{}", self.transport.origin(), pairs.join("&"))
    }

    fn headers(&self) -> [(&str, &str); 3] {
        [
            ("authorization", self.auth_header.as_str()),
            ("content-type", "text/plain; charset=utf-8"),
            ("user-agent", "Lingua"),
        ]
    }

    /// Once signed in, a refusal is about the statement: the password stays.
    fn send_sql(
        &self,
        sql: &str,
        extra_params: &[(&str, String)],
    ) -> Result<HttpSqlResponse, SqlDriverError> {
        self.send_sql_until(sql, extra_params, Some(self.transport.deadline))
    }

    fn send_sql_until(
        &self,
        sql: &str,
        extra_params: &[(&str, String)],
        deadline: Option<Instant>,
    ) -> Result<HttpSqlResponse, SqlDriverError> {
        let url = self.build_url(extra_params);
        let resp = self
            .transport
            .post_until(&url, &self.headers(), sql, deadline)?;
        if resp.status != 200 {
            return Err(SqlDriverError::sql(clickhouse_error(&resp)));
        }
        Ok(resp)
    }

    fn sign_in(&self) -> Result<(), SqlDriverError> {
        let url = self.build_url(&[]);
        let resp = self
            .transport
            .post(&url, &self.headers(), "SELECT 1 FORMAT JSONEachRow")?;
        if resp.status == 200 {
            return Ok(());
        }
        let message = clickhouse_error(&resp);
        let has = |text: &str| message.contains(text);
        Err(if has("UNKNOWN_DATABASE") {
            SqlDriverError::connect("auth", "database", message)
        } else if has("AUTHENTICATION_FAILED")
            || has("Authentication failed")
            || resp.status == 401
            || (resp.status == 403 && !has("ACCESS_DENIED"))
        {
            SqlDriverError::connect("auth", "auth", message)
        } else {
            SqlDriverError::connect("server", "unknown", message)
        })
    }

    pub fn version(&self) -> Result<String, SqlDriverError> {
        let resp = self.send_sql("SELECT version() AS v FORMAT JSONEachRow", &[])?;
        let rows = parse_json_each_row(&resp.body)?;
        let v = rows
            .first()
            .map(|r| value_as_string(r.get("v")))
            .unwrap_or_default();
        Ok(format!("ClickHouse {v}").trim().to_string())
    }

    /// Leaves the running request, then stops the query on connections of its own.
    fn stop(&self, query_id: &str) {
        self.transport.abort();
        let url = format!(
            "{}/?param_id={}&max_execution_time={}",
            self.transport.origin(),
            percent_encode_component(query_id),
            KILL_TIMEOUT.as_secs()
        );
        let _ = self.transport.separate(KILL_TIMEOUT).post(
            &url,
            &self.headers(),
            "KILL QUERY WHERE query_id = {id:String} ASYNC",
        );
    }

    pub fn stop_hook(&self, query_id: String) -> Box<dyn FnOnce() + Send> {
        let client = self.clone();
        Box::new(move || client.stop(&query_id))
    }

    pub fn run_with_query_id(
        &self,
        sql: &str,
        read_write: bool,
        query_id: &str,
    ) -> Result<HttpQueryResult, SqlDriverError> {
        let started = Instant::now();
        let guarded = self.read_only && !read_write;
        let mut params = vec![("query_id", query_id.to_string())];
        if guarded {
            params.push(("readonly", "2".to_string()));
        }
        if !is_clickhouse_rows_statement(sql) {
            // Only the run's own timer ends this: a limit here could win, and then nothing
            // would send the KILL QUERY.
            let resp = self.send_sql_until(sql, &params, None)?;
            let execute_ms = started.elapsed().as_secs_f64() * 1000.0;
            let written = resp
                .headers
                .get("x-clickhouse-summary")
                .and_then(|raw| serde_json::from_str::<Value>(raw).ok())
                .and_then(|v| value_as_u64(v.get("written_rows")))
                .unwrap_or(0);
            return Ok(HttpQueryResult {
                columns: Vec::new(),
                rows: held_rows(Vec::new()),
                streamed: false,
                affected_rows: Some(written),
                execute_ms,
            });
        }
        params.push((
            "cancel_http_readonly_queries_on_client_close",
            "1".to_string(),
        ));
        let cleaned = strip_trailing_format(sql);
        let body = format!("{cleaned}\nFORMAT JSONCompactEachRowWithNamesAndTypes");
        // The run's own timer covers the first page; later pages take as long as the user pages.
        let url = self.build_url(&params);
        let response = self.transport.send(&url, &self.headers(), &body, None)?;
        let status = response.status().as_u16();
        let mut lines = BufReader::new(response.into_body().into_reader());
        if status != 200 {
            let mut body = Vec::new();
            lines
                .take(MAX_CLICKHOUSE_ERROR_BYTES as u64)
                .read_to_end(&mut body)
                .map_err(body_error)?;
            return Err(SqlDriverError::sql(clickhouse_error(&HttpSqlResponse {
                status,
                headers: HashMap::new(),
                body: String::from_utf8_lossy(&body).into_owned(),
            })));
        }
        let mut header = || -> Result<Vec<String>, SqlDriverError> {
            let cells = next_clickhouse_row(&mut lines)?.unwrap_or_default();
            Ok(cells.iter().map(|v| value_as_string(Some(v))).collect())
        };
        let (names, types) = (header()?, header()?);
        let execute_ms = started.elapsed().as_secs_f64() * 1000.0;
        let columns: Vec<Value> = names
            .iter()
            .enumerate()
            .map(|(i, n)| {
                let raw_ty = types.get(i).map(String::as_str).unwrap_or("");
                json!({ "name": n, "type": clickhouse_type(raw_ty) })
            })
            .collect();
        let rows = std::iter::from_fn(move || {
            let row = next_clickhouse_row(&mut lines).transpose()?;
            Some(row.map(|cells| row_object(&names, cells)))
        });
        Ok(HttpQueryResult {
            columns,
            rows: Box::new(rows),
            streamed: true,
            affected_rows: None,
            execute_ms,
        })
    }

    pub fn estimate_rows(&self, sql: &str) -> Result<Option<u64>, SqlDriverError> {
        let params = vec![("readonly", "2".to_string())];
        let body = format!("EXPLAIN ESTIMATE {sql}\nFORMAT JSONEachRow");
        let resp = match self.send_sql(&body, &params) {
            Ok(r) => r,
            Err(_) => return Ok(None),
        };
        let rows = match parse_json_each_row(&resp.body) {
            Ok(r) => r,
            Err(_) => return Ok(None),
        };
        if rows.is_empty() {
            return Ok(None);
        }
        let total: u64 = rows
            .iter()
            .map(|r| value_as_u64(r.get("rows")).unwrap_or(0))
            .sum();
        Ok(Some(total))
    }

    pub fn introspect(&self, request: &SqlIntrospectRequest) -> Result<Value, SqlDriverError> {
        let query = |sql: &str, values: &[&str]| -> Result<Vec<Value>, SqlDriverError> {
            let mut params = vec![
                ("readonly", "2".to_string()),
                ("max_execution_time", CATALOG_TIMEOUT_S.to_string()),
            ];
            let mut owned_keys: Vec<(String, String)> = Vec::with_capacity(values.len());
            for (i, val) in values.iter().enumerate() {
                owned_keys.push((format!("param_p{}", i + 1), (*val).to_string()));
            }
            for (k, v) in &owned_keys {
                params.push((k.as_str(), v.clone()));
            }
            let body = format!("{sql}\nFORMAT JSONEachRow");
            let resp = self.send_sql(&body, &params)?;
            parse_json_each_row(&resp.body)
        };

        const SYSTEM_DBS: &str = "('system', 'INFORMATION_SCHEMA', 'information_schema')";
        match request {
            SqlIntrospectRequest::Schemas => {
                let sql = format!(
                    "SELECT d.name AS name, countIf(t.name != '' AND NOT startsWith(t.name, '.inner')) AS objects \
                     FROM system.databases d LEFT JOIN system.tables t ON t.database = d.name \
                     WHERE d.name NOT IN {SYSTEM_DBS} \
                     GROUP BY d.name ORDER BY d.name = currentDatabase() DESC, d.name LIMIT {}",
                    MAX_INTROSPECT_OBJECTS + 1
                );
                let rows = query(&sql, &[])?;
                let truncated = rows.len() > MAX_INTROSPECT_OBJECTS;
                let schemas: Vec<Value> = rows
                    .into_iter()
                    .take(MAX_INTROSPECT_OBJECTS)
                    .map(|r| {
                        json!({
                            "name": value_as_string(r.get("name")),
                            "objects": value_as_u64(r.get("objects")).unwrap_or(0),
                        })
                    })
                    .collect();
                Ok(json!({ "schemas": schemas, "truncated": truncated }))
            }
            SqlIntrospectRequest::Objects { schema } => {
                let sql = format!(
                    "SELECT multiIf(engine = 'View', 'view', engine = 'MaterializedView', 'matview', 'table') AS kind, name, total_rows AS est_rows \
                     FROM system.tables WHERE database = {{p1:String}} AND NOT is_temporary AND NOT startsWith(name, '.inner') \
                     ORDER BY kind, name LIMIT {}",
                    MAX_INTROSPECT_OBJECTS + 1
                );
                let rows = query(&sql, &[schema.as_str()])?;
                let truncated = rows.len() > MAX_INTROSPECT_OBJECTS;
                let objects: Vec<Value> = rows
                    .into_iter()
                    .take(MAX_INTROSPECT_OBJECTS)
                    .map(|r| {
                        let mut obj = json!({
                            "kind": value_as_string(r.get("kind")),
                            "name": value_as_string(r.get("name")),
                        });
                        if let Some(est) = value_as_u64(r.get("est_rows")) {
                            obj["rowEstimate"] = json!(est);
                        }
                        obj
                    })
                    .collect();
                Ok(json!({ "objects": objects, "truncated": truncated }))
            }
            SqlIntrospectRequest::Columns { schema } => {
                let sql = format!(
                    "SELECT table AS tbl, name, type FROM system.columns WHERE database = {{p1:String}} \
                     ORDER BY table, position LIMIT {}",
                    MAX_INTROSPECT_COLUMNS + 1
                );
                let rows = query(&sql, &[schema.as_str()])?;
                let truncated = rows.len() > MAX_INTROSPECT_COLUMNS;
                let columns: Vec<Value> = rows
                    .into_iter()
                    .take(MAX_INTROSPECT_COLUMNS)
                    .map(|r| {
                        json!({
                            "table": value_as_string(r.get("tbl")),
                            "name": value_as_string(r.get("name")),
                            "type": value_as_string(r.get("type")),
                        })
                    })
                    .collect();
                Ok(json!({ "columns": columns, "truncated": truncated }))
            }
            SqlIntrospectRequest::Detail {
                schema, name, kind, ..
            } => {
                let params = [schema.as_str(), name.as_str()];
                let table_rows = query(
                    "SELECT engine, total_rows, total_bytes, primary_key, create_table_query FROM system.tables WHERE database = {p1:String} AND name = {p2:String}",
                    &params,
                )?;
                let col_rows = query(
                    "SELECT name, type, default_kind, default_expression, is_in_primary_key FROM system.columns WHERE database = {p1:String} AND table = {p2:String} ORDER BY position",
                    &params,
                )?;
                let skipping = query(
                    "SELECT name, expr FROM system.data_skipping_indices WHERE database = {p1:String} AND table = {p2:String} ORDER BY name",
                    &params,
                )
                .unwrap_or_default();
                let columns: Vec<Value> = col_rows
                    .iter()
                    .map(|r| {
                        let ty = value_as_string(r.get("type"));
                        let mut obj = Map::new();
                        obj.insert("name".into(), json!(value_as_string(r.get("name"))));
                        obj.insert("type".into(), json!(ty));
                        obj.insert("nullable".into(), json!(ty.starts_with("Nullable(")));
                        let dk = value_as_string(r.get("default_kind"));
                        let de = value_as_string(r.get("default_expression"));
                        if !dk.is_empty() && !de.is_empty() {
                            obj.insert("default".into(), json!(format!("{dk} {de}")));
                        }
                        if value_as_i64(r.get("is_in_primary_key")).unwrap_or(0) == 1 {
                            obj.insert("primaryKey".into(), json!(true));
                        }
                        Value::Object(obj)
                    })
                    .collect();
                let table = table_rows.first();
                let primary: Vec<String> = table
                    .map(|t| value_as_string(t.get("primary_key")))
                    .unwrap_or_default()
                    .split(',')
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string)
                    .collect();
                let mut indexes = Vec::new();
                if !primary.is_empty() {
                    indexes.push(json!({
                        "name": "PRIMARY KEY",
                        "columns": primary,
                        "unique": false,
                        "primary": true,
                    }));
                }
                for row in skipping {
                    indexes.push(json!({
                        "name": value_as_string(row.get("name")),
                        "columns": [value_as_string(row.get("expr"))],
                        "unique": false,
                        "primary": false,
                    }));
                }
                let mut detail = json!({
                    "kind": kind,
                    "schema": schema,
                    "name": name,
                    "columns": columns,
                    "indexes": indexes,
                });
                if kind == "table" {
                    if let Some(est) = table.and_then(|t| value_as_u64(t.get("total_rows"))) {
                        detail["rowEstimate"] = json!(est);
                    }
                    if let Some(sz) = table.and_then(|t| value_as_u64(t.get("total_bytes"))) {
                        detail["sizeBytes"] = json!(sz);
                    }
                }
                if let Some(ddl) = table
                    .and_then(|t| t.get("create_table_query"))
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                {
                    detail["ddl"] = json!(ddl);
                }
                Ok(json!({ "detail": detail }))
            }
        }
    }
}

fn clickhouse_error(resp: &HttpSqlResponse) -> String {
    clickhouse_exception(&resp.body).unwrap_or_else(|| {
        let (status, detail) = (resp.status, summary(&resp.body));
        format!("ClickHouse answered HTTP {status}: {detail}")
    })
}

/// The server's own error in an answer. A query that fails once its rows are on the way has
/// already sent HTTP 200, so the error follows them in the body.
fn clickhouse_exception(body: &str) -> Option<String> {
    let as_json = body.lines().find_map(|line| {
        let line: Value = serde_json::from_str(line).ok()?;
        Some(line.get("exception")?.as_str()?.to_string())
    });
    let text = as_json.or_else(|| {
        let at = body.find("DB::Exception")?;
        let start = body[..at].rfind("Code: ").unwrap_or(at);
        // Newer servers close it with its length and a marker.
        let text = match body[start..].split_once("__exception__") {
            Some((text, _)) => text.trim_end().rsplit_once('\n').map_or(text, |(t, _)| t),
            None => &body[start..],
        };
        Some(text.trim().to_string())
    })?;
    let end = text.floor_char_boundary(text.len().min(MAX_CLICKHOUSE_ERROR_BYTES));
    Some(text[..end].to_string())
}

/// The next line of a streamed answer, which holds one row as an array.
fn next_clickhouse_row(lines: &mut impl BufRead) -> Result<Option<Vec<Value>>, SqlDriverError> {
    loop {
        let mut line = Vec::new();
        lines
            .take((MAX_HTTP_SQL_RESPONSE_BYTES + 1) as u64)
            .read_until(b'\n', &mut line)
            .map_err(body_error)?;
        if line.is_empty() {
            return Ok(None);
        }
        if line.len() > MAX_HTTP_SQL_RESPONSE_BYTES {
            return Err(SqlDriverError::sql("A row of the answer is too large."));
        }
        if line.trim_ascii().is_empty() {
            continue;
        }
        // A String column may hold any bytes, and ClickHouse sends them as they are.
        if let Ok(cells) = serde_json::from_str(&String::from_utf8_lossy(&line)) {
            return Ok(Some(cells));
        }
        let _ = lines
            .take(MAX_CLICKHOUSE_ERROR_BYTES as u64)
            .read_to_end(&mut line);
        let text = String::from_utf8_lossy(&line);
        let message = clickhouse_exception(&text).unwrap_or_else(|| {
            format!("ClickHouse sent a row that is not JSON: {}", summary(&text))
        });
        return Err(SqlDriverError::sql(message));
    }
}

fn parse_json_each_row(body: &str) -> Result<Vec<Value>, SqlDriverError> {
    let mut rows = Vec::new();
    for line in body.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let val: Value = serde_json::from_str(trimmed).map_err(|e| {
            SqlDriverError::sql(clickhouse_exception(body).unwrap_or_else(|| e.to_string()))
        })?;
        rows.push(val);
    }
    Ok(rows)
}

fn is_clickhouse_rows_statement(sql: &str) -> bool {
    let bytes = sql.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i].is_ascii_whitespace() {
            i += 1;
        } else if bytes[i] == b'-' && bytes.get(i + 1) == Some(&b'-') {
            i += 2;
            while i < bytes.len() && bytes[i] != b'\n' {
                i += 1;
            }
        } else if bytes[i] == b'/' && bytes.get(i + 1) == Some(&b'*') {
            i += 2;
            while i + 1 < bytes.len() && !(bytes[i] == b'*' && bytes[i + 1] == b'/') {
                i += 1;
            }
            i = (i + 2).min(bytes.len());
        } else {
            break;
        }
    }
    let rest = &sql[i..];
    if rest.starts_with('(') {
        return true;
    }
    let lead: String = rest
        .chars()
        .take_while(|c| c.is_ascii_alphabetic())
        .map(|c| c.to_ascii_uppercase())
        .collect();
    matches!(
        lead.as_str(),
        "SELECT" | "WITH" | "SHOW" | "DESC" | "DESCRIBE" | "EXPLAIN" | "EXISTS" | "CHECK"
    )
}

fn strip_trailing_format(sql: &str) -> String {
    let trimmed = sql.trim_end().trim_end_matches(';').trim_end();
    let mut tokens = trimmed.rsplitn(2, char::is_whitespace);
    let Some(fmt_name) = tokens.next() else {
        return trimmed.to_string();
    };
    if !fmt_name.is_empty()
        && fmt_name.bytes().all(|b| b.is_ascii_alphanumeric())
        && let Some(before_fmt) = tokens.next()
    {
        let before_trimmed = before_fmt.trim_end();
        let mut kw_split = before_trimmed.rsplitn(2, char::is_whitespace);
        if let Some(kw) = kw_split.next()
            && kw.eq_ignore_ascii_case("FORMAT")
        {
            return kw_split.next().unwrap_or("").trim_end().to_string();
        }
    }
    trimmed.to_string()
}

pub fn clickhouse_type(raw: &str) -> String {
    let ty = raw.trim();
    if let Some(inner) = ty
        .strip_prefix("Nullable(")
        .or_else(|| ty.strip_prefix("LowCardinality("))
        .and_then(|s| s.strip_suffix(')'))
    {
        return clickhouse_type(inner);
    }
    match ty {
        "UInt8" => return "UTINYINT".into(),
        "UInt16" => return "USMALLINT".into(),
        "UInt32" => return "UINTEGER".into(),
        "UInt64" => return "UBIGINT".into(),
        "Int8" => return "TINYINT".into(),
        "Int16" => return "SMALLINT".into(),
        "Int32" => return "INTEGER".into(),
        "Int64" => return "BIGINT".into(),
        "Float32" => return "FLOAT".into(),
        "Float64" => return "DOUBLE".into(),
        "Bool" => return "BOOLEAN".into(),
        "String" => return "VARCHAR".into(),
        "UUID" => return "UUID".into(),
        "Date" | "Date32" => return "DATE".into(),
        "Int128" | "Int256" | "UInt128" | "UInt256" => return "HUGEINT".into(),
        _ => {}
    }
    if let Some(inner) = ty
        .strip_prefix("Decimal(")
        .and_then(|s| s.strip_suffix(')'))
    {
        let mut parts = inner.split(',').map(str::trim);
        if let Some(p) = parts.next()
            && !p.is_empty()
            && p.bytes().all(|b| b.is_ascii_digit())
        {
            let s = parts.next().unwrap_or("0");
            if s.bytes().all(|b| b.is_ascii_digit()) {
                return format!("DECIMAL({p},{s})");
            }
        }
    }
    for (prefix, prec) in [
        ("Decimal32(", 9),
        ("Decimal64(", 18),
        ("Decimal128(", 38),
        ("Decimal256(", 76),
    ] {
        if let Some(scale) = ty.strip_prefix(prefix).and_then(|s| s.strip_suffix(')'))
            && !scale.is_empty()
            && scale.bytes().all(|b| b.is_ascii_digit())
        {
            return format!("DECIMAL({prec},{scale})");
        }
    }
    if ty == "DateTime"
        || ty == "DateTime64"
        || ty.starts_with("DateTime(")
        || ty.starts_with("DateTime64(")
    {
        return "TIMESTAMP".into();
    }
    if ty.starts_with("FixedString(")
        || ty.starts_with("Enum(")
        || ty.starts_with("Enum8(")
        || ty.starts_with("Enum16(")
    {
        return "VARCHAR".into();
    }
    if let Some(inner) = ty.strip_prefix("Array(").and_then(|s| s.strip_suffix(')')) {
        return format!("{}[]", clickhouse_type(inner));
    }
    ty.to_string()
}

pub fn fresh_clickhouse_query_id() -> String {
    generate_uuid_v4()
}

// ---------------------------------------------------------------- Helpers

fn driver_to_edit_err(err: SqlDriverError) -> SqlEditError {
    SqlEditError {
        message: err.message,
        fix: err.fix,
        edit: None,
    }
}

fn value_as_string(v: Option<&Value>) -> String {
    match v {
        None | Some(Value::Null) => String::new(),
        Some(Value::String(s)) => s.clone(),
        Some(Value::Number(n)) => n.to_string(),
        Some(Value::Bool(b)) => b.to_string(),
        Some(other) => other.to_string(),
    }
}

fn value_as_u64(v: Option<&Value>) -> Option<u64> {
    match v? {
        Value::Number(n) => n.as_u64().or_else(|| n.as_i64().map(|i| i.max(0) as u64)),
        Value::String(s) => s.trim().parse::<u64>().ok(),
        _ => None,
    }
}

fn value_as_i64(v: Option<&Value>) -> Option<i64> {
    match v? {
        Value::Number(n) => n.as_i64(),
        Value::String(s) => s.trim().parse::<i64>().ok(),
        _ => None,
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use std::io::{BufRead, BufReader, Write};
    use std::net::TcpListener;
    use std::thread;

    /// Path, headers and body of the next request; `None` once the client is gone.
    pub(crate) fn read_request(
        reader: &mut impl BufRead,
    ) -> Option<(String, HashMap<String, String>, String)> {
        let mut line = String::new();
        if reader.read_line(&mut line).unwrap_or(0) == 0 {
            return None;
        }
        let path = line.split_whitespace().nth(1).unwrap_or("/").to_string();
        let mut headers = HashMap::new();
        loop {
            line.clear();
            if reader.read_line(&mut line).unwrap_or(0) == 0 || line.trim().is_empty() {
                break;
            }
            if let Some((name, value)) = line.split_once(':') {
                headers.insert(name.trim().to_ascii_lowercase(), value.trim().to_string());
            }
        }
        let length = headers
            .get("content-length")
            .and_then(|value| value.parse().ok());
        let mut body = vec![0u8; length.unwrap_or(0)];
        let _ = reader.read_exact(&mut body);
        Some((path, headers, String::from_utf8_lossy(&body).into_owned()))
    }

    pub(crate) fn local(addr: SocketAddr, budget: Duration) -> PinnedHttpTransport {
        let ssl = SslConfig::default();
        PinnedHttpTransport::new("127.0.0.1", addr.port(), vec![addr], false, &ssl, budget).unwrap()
    }

    pub(crate) fn spawn_mock_http<F>(handler: F) -> (SocketAddr, thread::JoinHandle<()>)
    where
        F: Fn(&str, &HashMap<String, String>, &str) -> (u16, Vec<(String, String)>, String)
            + Send
            + 'static,
    {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let handle = thread::spawn(move || {
            for stream_res in listener.incoming() {
                let Ok(mut stream) = stream_res else { break };
                let mut peek = [0u8; 1];
                if stream.peek(&mut peek).unwrap_or(0) == 1 && peek[0] == 0x16 {
                    // Drain the ClientHello before replying so Windows Winsock sends FIN
                    // instead of RST (os error 10054) when the socket closes.
                    let mut drain = [0u8; 4096];
                    let _ = stream.read(&mut drain);
                    let _ = stream.write_all(
                        b"HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                    );
                    let _ = stream.flush();
                    let _ = stream.shutdown(std::net::Shutdown::Write);
                    let _ = stream.read(&mut drain);
                    continue;
                }
                let mut reader = BufReader::new(stream.try_clone().unwrap());
                let Some((path, headers, body_str)) = read_request(&mut reader) else {
                    break;
                };
                if path == "/__shutdown" {
                    let _ = stream.write_all(
                        b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok",
                    );
                    break;
                }
                let (status, extra_headers, resp_body) = handler(&path, &headers, &body_str);
                let mut raw = format!(
                    "HTTP/1.1 {status} OK\r\nContent-Length: {}\r\nConnection: close\r\n",
                    resp_body.len()
                );
                for (k, v) in extra_headers {
                    raw.push_str(&format!("{k}: {v}\r\n"));
                }
                raw.push_str("\r\n");
                let _ = stream.write_all(raw.as_bytes());
                let _ = stream.write_all(resp_body.as_bytes());
                let _ = stream.flush();
                let _ = stream.shutdown(std::net::Shutdown::Write);
            }
        });
        (addr, handle)
    }

    fn read_all(res: HttpQueryResult) -> Vec<Value> {
        res.rows.map(|row| row.unwrap()).collect()
    }

    pub(crate) fn shutdown_mock(addr: SocketAddr) {
        if let Ok(mut s) = std::net::TcpStream::connect(addr) {
            let _ = s.write_all(b"GET /__shutdown HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n");
        }
    }

    #[test]
    fn d1_client_executes_introspects_enforces_readonly_and_classifies_errors() {
        let (addr, server) = spawn_mock_http(|path, headers, body| {
            if headers.get("authorization").map(String::as_str) != Some("Bearer good-token") {
                return (401, vec![], r#"{"success":false}"#.into());
            }
            if path.contains("missing-db") {
                return (
                    404,
                    vec![],
                    r#"{"success":false,"errors":[{"code":7404,"message":"Database not found"}]}"#
                        .into(),
                );
            }
            let parsed: Value = serde_json::from_str(body).unwrap();
            let sql = parsed["sql"].as_str().unwrap_or("");
            if sql.contains("sqlite_version") {
                (
                    200,
                    vec![],
                    json!({ "success": true, "result": [{ "results": { "columns": ["v"], "rows": [["3.45.1"]] } }] }).to_string(),
                )
            } else if sql.contains("COUNT(*)") {
                (
                    200,
                    vec![],
                    json!({ "success": true, "result": [{ "results": { "columns": ["objects"], "rows": [[2]] } }] }).to_string(),
                )
            } else {
                (
                    200,
                    vec![],
                    json!({ "success": true, "result": [{ "results": { "columns": ["id", "raw"], "rows": [[42, [137, 80]]] } }] }).to_string(),
                )
            }
        });

        let make = |db_id: &str, token: &str| {
            let transport = PinnedHttpTransport::new(
                "127.0.0.1",
                addr.port(),
                vec![addr],
                false,
                &SslConfig::default(),
                Duration::from_secs(5),
            )
            .unwrap();
            D1Client::new(transport, "acc1", db_id, token, true)
        };

        let d1 = make("db1", "good-token");
        assert_eq!(d1.version().unwrap(), "D1 (SQLite 3.45.1)");
        let res = d1.run("SELECT id, raw FROM t", false).unwrap();
        let columns = res.columns.clone();
        let rows = read_all(res);
        assert_eq!(rows[0]["id"], 42);
        assert_eq!(rows[0]["raw"], "iVA=");
        assert_eq!(columns[1]["type"], "BLOB");

        // Read-only D1 refuses writes before hitting the API.
        assert!(d1.run("DELETE FROM t", false).is_err());

        // Introspect omits _cf_ tables and returns main schema count.
        let schemas = d1.introspect(&SqlIntrospectRequest::Schemas).unwrap();
        assert_eq!(schemas["schemas"][0]["objects"], 2);

        // 401 maps to auth fix; 7404 maps to database fix.
        let bad_auth = make("db1", "bad").version().unwrap_err();
        assert_eq!(bad_auth.fix, Some("auth"));
        let bad_db = make("missing-db", "good-token").version().unwrap_err();
        assert_eq!(bad_db.fix, Some("database"));

        shutdown_mock(addr);
        server.join().unwrap();
    }

    #[test]
    fn libsql_client_runs_readonly_checks_and_transactional_edits() {
        let (addr, server) = spawn_mock_http(|_path, _headers, body| {
            let parsed: Value = serde_json::from_str(body).unwrap();
            let reqs = parsed["requests"].as_array().unwrap();
            let kind = reqs[0]["type"].as_str().unwrap_or("");
            match kind {
                "describe" => {
                    let sql = reqs[0]["sql"].as_str().unwrap_or("");
                    let ro = sql.starts_with("SELECT");
                    (
                        200,
                        vec![],
                        json!({ "baton": null, "base_url": null, "results": [
                            { "type": "ok", "response": { "type": "describe", "result": { "is_readonly": ro } } },
                            { "type": "ok", "response": { "type": "close" } }
                        ] })
                        .to_string(),
                    )
                }
                "batch" => {
                    let steps = reqs[0]["batch"]["steps"].as_array().unwrap();
                    let conflict = steps
                        .iter()
                        .any(|s| s["stmt"]["args"].to_string().contains("stale"));
                    let affected = if conflict { 0 } else { 1 };
                    (
                        200,
                        vec![],
                        json!({ "baton": "b-1", "base_url": null, "results": [
                            { "type": "ok", "response": { "type": "batch", "result": {
                                "step_results": [
                                    { "cols": [], "rows": [], "affected_row_count": 0 },
                                    { "cols": [], "rows": [], "affected_row_count": affected }
                                ],
                                "step_errors": [null, null]
                            } } }
                        ] })
                        .to_string(),
                    )
                }
                _ => {
                    let sql = reqs[0]["stmt"]["sql"].as_str().unwrap_or("");
                    if sql == "BEGIN" {
                        (
                            200,
                            vec![],
                            json!({ "baton": null, "base_url": null, "results": [
                                { "type": "ok", "response": { "type": "execute", "result": { "cols": [], "rows": [], "affected_row_count": 0 } } },
                                { "type": "ok", "response": { "type": "execute", "result": {
                                    "cols": [{ "name": "n", "decltype": "INTEGER" }, { "name": "b", "decltype": "BLOB" }],
                                    "rows": [[{ "type": "integer", "value": "9007199254740993" }, { "type": "blob", "base64": "iVA" }]],
                                    "affected_row_count": 0
                                } } },
                                { "type": "ok", "response": { "type": "execute", "result": { "cols": [], "rows": [], "affected_row_count": 0 } } },
                                { "type": "ok", "response": { "type": "close" } }
                            ] })
                            .to_string(),
                        )
                    } else if sql.contains("sqlite_version") {
                        (
                            200,
                            vec![],
                            json!({ "baton": null, "base_url": null, "results": [
                                { "type": "ok", "response": { "type": "execute", "result": {
                                    "cols": [{ "name": "v", "decltype": "TEXT" }],
                                    "rows": [[{ "type": "text", "value": "3.45.0" }]],
                                    "affected_row_count": 0
                                } } },
                                { "type": "ok", "response": { "type": "close" } }
                            ] })
                            .to_string(),
                        )
                    } else {
                        (
                            200,
                            vec![],
                            json!({ "baton": null, "base_url": null, "results": [
                                { "type": "ok", "response": { "type": "execute", "result": { "cols": [], "rows": [], "affected_row_count": 0 } } },
                                { "type": "ok", "response": { "type": "close" } }
                            ] })
                            .to_string(),
                        )
                    }
                }
            }
        });

        let transport = PinnedHttpTransport::new(
            "127.0.0.1",
            addr.port(),
            vec![addr],
            false,
            &SslConfig::default(),
            Duration::from_secs(5),
        )
        .unwrap();
        let mut client = LibsqlClient::new(transport, Some("tok"), true);
        assert_eq!(client.version().unwrap(), "libSQL (SQLite 3.45.0)");
        let res = client.run("SELECT n, b FROM t", false).unwrap();
        let rows = read_all(res);
        assert_eq!(rows[0]["n"], "9007199254740993");
        assert_eq!(rows[0]["b"], "iVA=");
        assert!(client.run("DELETE FROM t", false).is_err());

        let ok_edit = client
            .apply_edits(
                &[RowEditStatement {
                    sql: "UPDATE \"t\" SET \"a\" = ? WHERE \"id\" = ?".into(),
                    params: vec![Some("ok".into()), Some("1".into())],
                }],
                Duration::from_secs(5),
            )
            .unwrap();
        assert_eq!(ok_edit, 1);

        let conflict = client
            .apply_edits(
                &[RowEditStatement {
                    sql: "UPDATE \"t\" SET \"a\" = ? WHERE \"id\" = ?".into(),
                    params: vec![Some("stale".into()), Some("1".into())],
                }],
                Duration::from_secs(5),
            )
            .unwrap_err();
        assert!(matches!(
            conflict.edit,
            Some(RowEditFailure::Conflict {
                change: 1,
                touched: 0
            })
        ));

        shutdown_mock(addr);
        server.join().unwrap();
    }

    #[test]
    fn neon_client_decodes_pg_types_estimates_rows_and_detects_edit_conflicts() {
        let (addr, server) = spawn_mock_http(|_path, headers, body| {
            assert!(
                headers
                    .get("neon-connection-string")
                    .is_some_and(|s| s.contains(".neon.tech"))
            );
            let parsed: Value = serde_json::from_str(body).unwrap();
            if let Some(queries) = parsed.get("queries").and_then(Value::as_array) {
                let last_q = queries.last().unwrap()["query"].as_str().unwrap_or("");
                if last_q.contains("lingua-edit-too-slow")
                    && queries
                        .iter()
                        .any(|q| q["params"].to_string().contains("bad"))
                {
                    return (
                        400,
                        vec![],
                        json!({ "message": "invalid input syntax for type integer: \"lingua-edit-conflict-1-0\"", "code": "22P02" }).to_string(),
                    );
                }
                if last_q.starts_with("EXPLAIN") {
                    let plan = json!([{ "Plan": { "Node Type": "ModifyTable", "Plans": [{ "Plan Rows": 123 }] } }]).to_string();
                    return (
                        200,
                        vec![],
                        json!({ "results": [{ "fields": [{ "name": "QUERY PLAN", "dataTypeID": 114 }], "rows": [[plan]], "rowCount": 1 }] }).to_string(),
                    );
                }
                if last_q == "SHOW server_version" {
                    return (
                        200,
                        vec![],
                        json!({ "results": [{ "fields": [{ "name": "server_version", "dataTypeID": 25 }], "rows": [["16.4 (Debian)"]], "rowCount": 1 }] }).to_string(),
                    );
                }
                return (
                    200,
                    vec![],
                    json!({ "results": queries.iter().map(|_| json!({
                        "fields": [
                            { "name": "ok", "dataTypeID": 16 },
                            { "name": "id", "dataTypeID": 23 },
                            { "name": "raw", "dataTypeID": 17 }
                        ],
                        "rows": [["t", "7", "\\x8950"]],
                        "rowCount": 1
                    })).collect::<Vec<_>>() })
                    .to_string(),
                );
            }
            (
                200,
                vec![],
                json!({ "fields": [], "rows": [], "rowCount": 0 }).to_string(),
            )
        });

        let transport = PinnedHttpTransport::new(
            "127.0.0.1",
            addr.port(),
            vec![addr],
            false,
            &SslConfig::default(),
            Duration::from_secs(5),
        )
        .unwrap();
        let mut neon = NeonClient::new(
            transport,
            "ep-demo.us-east-2.aws.neon.tech",
            Some("app"),
            Some("pguser"),
            Some("pgpass"),
            true,
        );
        assert_eq!(neon.version().unwrap(), "PostgreSQL 16.4 (Neon)");
        let res = neon.run("SELECT ok, id, raw FROM t", false).unwrap();
        let rows = read_all(res);
        assert_eq!(rows[0]["ok"], true);
        assert_eq!(rows[0]["id"], 7);
        assert_eq!(rows[0]["raw"], "iVA=");
        assert_eq!(neon.estimate_rows("DELETE FROM t").unwrap(), Some(123));

        let err = neon
            .apply_edits(&[RowEditStatement {
                sql: "UPDATE \"public\".\"t\" SET \"a\" = $1 WHERE \"id\" = $2".into(),
                params: vec![Some("bad".into()), Some("1".into())],
            }])
            .unwrap_err();
        assert!(matches!(
            err.edit,
            Some(RowEditFailure::Conflict {
                change: 1,
                touched: 0
            })
        ));

        shutdown_mock(addr);
        server.join().unwrap();
    }

    #[test]
    fn clickhouse_client_handles_prefer_fallback_types_and_queries() {
        let (addr, server) = spawn_mock_http(|_path, _headers, body| {
            if body.contains("SELECT 1") {
                (200, vec![], "{\"1\":1}\n".into())
            } else if body.contains("SELECT version()") {
                (200, vec![], "{\"v\":\"24.8.1\"}\n".into())
            } else if body.starts_with("EXPLAIN ESTIMATE") {
                (200, vec![], "{\"rows\":\"42\"}\n{\"rows\":\"8\"}\n".into())
            } else if body.contains("JSONCompactEachRowWithNamesAndTypes") {
                (
                    200,
                    vec![],
                    "[\"id\",\"score\"]\n[\"UInt64\",\"Nullable(Decimal64(4))\"]\n[\"9007199254740993\",\"12.3400\"]\n".into(),
                )
            } else {
                (
                    200,
                    vec![(
                        "X-ClickHouse-Summary".into(),
                        r#"{"written_rows":"3"}"#.into(),
                    )],
                    String::new(),
                )
            }
        });

        let ssl = SslConfig {
            mode: "prefer".into(),
            ..Default::default()
        };
        let ch = ClickHouseClient::connect(
            "127.0.0.1",
            addr.port(),
            vec![addr],
            &ssl,
            Some("default"),
            Some(""),
            Some("analytics"),
            true,
            Duration::from_secs(5),
        )
        .unwrap();
        assert!(!ch.is_secure());
        assert_eq!(ch.version().unwrap(), "ClickHouse 24.8.1");
        let res = ch
            .run_with_query_id("SELECT id, score FROM events FORMAT Pretty", false, "q1")
            .unwrap();
        let columns = res.columns.clone();
        let rows = read_all(res);
        assert_eq!(columns[0]["type"], "UBIGINT");
        assert_eq!(columns[1]["type"], "DECIMAL(18,4)");
        assert_eq!(rows[0]["id"], "9007199254740993");
        assert_eq!(ch.estimate_rows("SELECT * FROM events").unwrap(), Some(50));

        assert_eq!(clickhouse_type("LowCardinality(String)"), "VARCHAR");
        assert_eq!(clickhouse_type("Array(Float64)"), "DOUBLE[]");
        assert_eq!(clickhouse_type("DateTime64(3)"), "TIMESTAMP");

        // `require` must never downgrade to plain HTTP on a non-TLS server.
        let require_ssl = SslConfig {
            mode: "require".into(),
            ..Default::default()
        };
        assert!(
            ClickHouseClient::connect(
                "127.0.0.1",
                addr.port(),
                vec![addr],
                &require_ssl,
                Some("default"),
                Some(""),
                None,
                true,
                Duration::from_secs(5),
            )
            .is_err()
        );
        shutdown_mock(addr);
        server.join().unwrap();
    }

    #[test]
    fn one_budget_covers_every_request_of_an_operation() {
        let (addr, server) = spawn_mock_http(|_, _, _| {
            thread::sleep(Duration::from_millis(600));
            (200, vec![], "{}".into())
        });
        let transport = local(addr, Duration::from_millis(1_000));
        let url = format!("{}/", transport.origin());
        assert!(transport.post(&url, &[], "a").is_ok());
        assert!(transport.post(&url, &[], "b").unwrap_err().timed_out);
        shutdown_mock(addr);
        server.join().unwrap();
    }

    #[test]
    fn a_host_written_in_another_form_is_still_the_checked_host() {
        let (addr, server) = spawn_mock_http(|_, _, _| (200, vec![], "{}".into()));
        let open = |host: &str, port: u16| {
            let (ssl, budget) = (SslConfig::default(), Duration::from_secs(5));
            PinnedHttpTransport::new(host, port, vec![addr], false, &ssl, budget).unwrap()
        };
        let short = open("127.1", addr.port());
        let url = format!("http://127.1:{}/", addr.port());
        assert_eq!(short.post(&url, &[], "").unwrap().status, 200);
        assert_eq!(
            open("2001:0db8::1", 8123).origin(),
            "http://[2001:db8::1]:8123"
        );
        let elsewhere = short.post("http://127.0.0.2/", &[], "").unwrap_err();
        assert_eq!(elsewhere.fix, Some("blocked-host"));
        shutdown_mock(addr);
        server.join().unwrap();
    }

    #[test]
    fn a_connection_nobody_answers_is_unreachable_and_not_a_slow_query() {
        let connect = classify_ureq_error(&ureq::Error::Timeout(Timeout::Connect));
        assert_eq!(
            (connect.step, connect.fix),
            (Some("tcp"), Some("unreachable"))
        );
        assert!(classify_ureq_error(&ureq::Error::Timeout(Timeout::RecvResponse)).timed_out);
    }

    #[test]
    fn prefer_never_falls_back_to_plain_http_after_a_hang_up() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        thread::spawn(move || {
            drop(listener.accept());
            // A second connection would be the downgrade, and this answer would accept it.
            while let Ok((mut stream, _)) = listener.accept() {
                let _ = stream.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n");
            }
        });
        let ssl = SslConfig {
            mode: "prefer".into(),
            ..Default::default()
        };
        let budget = Duration::from_secs(5);
        let opened = ClickHouseClient::connect(
            "127.0.0.1",
            addr.port(),
            vec![addr],
            &ssl,
            None,
            None,
            None,
            true,
            budget,
        );
        assert!(opened.is_err());
    }

    #[test]
    fn neon_keeps_arrays_as_text_and_names_only_a_missing_database() {
        let (addr, server) = spawn_mock_http(|_, _, body| {
            let failed = |message: &str, code: Value| {
                (
                    400,
                    vec![],
                    json!({ "message": message, "code": code }).to_string(),
                )
            };
            if body.contains("database_jobs") {
                return failed("relation \"database_jobs\" does not exist", json!("42P01"));
            }
            if body.contains("startup") {
                return failed("database \"nope\" does not exist", Value::Null);
            }
            let fields = json!([{ "name": "a", "dataTypeID": 1009 }]);
            let answer = json!({ "fields": fields, "rows": [["{{a,b},{c,NULL}}"]], "rowCount": 1 });
            (200, vec![], answer.to_string())
        });
        let transport = local(addr, Duration::from_secs(5));
        let neon = NeonClient::new(transport, "ep.neon.tech", None, None, None, false);
        let rows = read_all(neon.run("SELECT a FROM t", false).unwrap());
        assert_eq!(rows[0]["a"], "{{a,b},{c,NULL}}");
        let fix = |sql: &str| neon.run(sql, false).err().unwrap().fix;
        assert_eq!(fix("SELECT * FROM database_jobs"), None);
        assert_eq!(fix("SELECT 'startup'"), Some("database"));
        shutdown_mock(addr);
        server.join().unwrap();
    }

    #[test]
    fn a_clickhouse_error_keeps_its_end_also_after_the_rows() {
        let long = format!(
            "Code: 62. DB::Exception: {}\nExpected one of: FROM",
            "x ".repeat(400)
        );
        let error = long.clone();
        let (addr, server) = spawn_mock_http(move |_, _, body| {
            let rows = "[\"n\"]\n[\"UInt8\"]\n[1]\n";
            let late = "Code: 395. DB::Exception: boom (FUNCTION_THROW)";
            if body.starts_with("SELECT 1") {
                (200, vec![], String::new())
            } else if body.contains("typo") {
                (400, vec![], error.clone())
            } else if body.contains("tagged") {
                let tail =
                    format!("\r\n__exception__\r\nabc\r\n{late}\r\n48 abc\r\n__exception__\r\n");
                (200, vec![], format!("{rows}{tail}"))
            } else if body.contains("object") {
                (
                    200,
                    vec![],
                    format!("{rows}{{\"exception\": \"{late}\"}}\n"),
                )
            } else {
                (200, vec![], format!("{rows}[2,\"cut {late}\n"))
            }
        });
        let (ssl, budget) = (
            SslConfig {
                mode: "disable".into(),
                ..Default::default()
            },
            Duration::from_secs(5),
        );
        let ch = ClickHouseClient::connect(
            "127.0.0.1",
            addr.port(),
            vec![addr],
            &ssl,
            None,
            None,
            None,
            true,
            budget,
        )
        .unwrap();
        let typo = ch
            .run_with_query_id("SELECT typo", false, "q")
            .err()
            .unwrap();
        assert_eq!(typo.message, long);
        for sql in ["SELECT tagged", "SELECT object", "SELECT plain"] {
            let mut rows = ch.run_with_query_id(sql, false, "q").unwrap().rows;
            assert_eq!(rows.next().unwrap().unwrap()["n"], 1);
            let failed = rows.next().unwrap().unwrap_err();
            assert_eq!(
                failed.message,
                "Code: 395. DB::Exception: boom (FUNCTION_THROW)"
            );
        }
        shutdown_mock(addr);
        server.join().unwrap();
    }
}
