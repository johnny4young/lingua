//! What the PostgreSQL, MySQL and SQL Server clients share: settings, sockets, the persistent
//! session of each connection, and how a stop reaches the statement that is running.

use std::collections::HashMap;
use std::fmt;
use std::io::{self, BufRead, Read, Write};
use std::net::{Shutdown, SocketAddr, TcpStream};
use std::sync::{Arc, Condvar, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use rustls::{ClientConnection, StreamOwned};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use url::Host;

use crate::sql_engine::{RunControl, SqlDriverError, SqlEditError};
use crate::sql_http::{HttpQueryResult, SslConfig};
use crate::sql_postgres::hex_lower;

const SESSION_WAIT_POLL: Duration = Duration::from_millis(20);
/// How long a server may take to end a statement after it accepted a cancel.
const CANCEL_GRACE: Duration = Duration::from_millis(if cfg!(test) { 400 } else { 5_000 });
/// A cancel that arrives between two statements of a run does nothing, so it is sent again.
const CANCEL_RETRY: Duration = Duration::from_millis(if cfg!(test) { 100 } else { 1_000 });
/// Bounds the network work that closes a result nobody reads any more.
pub(crate) const CLOSE_TIMEOUT: Duration = Duration::from_secs(5);

/// Settings of one connection; `addrs` was resolved and checked by the caller.
#[derive(Clone)]
pub struct SocketConfig {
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

impl fmt::Debug for SocketConfig {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("SocketConfig")
            .field("host", &self.host)
            .field("port", &self.port)
            .field("database", &self.database)
            .field("user", &self.user)
            .field("password", &self.password.as_ref().map(|_| "<redacted>"))
            .field("read_only", &self.read_only)
            .finish_non_exhaustive()
    }
}

impl SocketConfig {
    /// SHA-256 fingerprint so passwords never sit in plaintext as pool keys.
    fn fingerprint(&self) -> String {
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
        hex_lower(&Sha256::digest(fields.to_string().as_bytes()))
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

pub(crate) enum SocketStream {
    Plain(TcpStream),
    Tls(Box<StreamOwned<ClientConnection, TcpStream>>),
}

impl SocketStream {
    pub(crate) fn sock(&self) -> &TcpStream {
        match self {
            Self::Plain(s) => s,
            Self::Tls(s) => s.get_ref(),
        }
    }

    pub(crate) fn set_timeouts(&self, timeout: Option<Duration>) {
        let _ = self.sock().set_read_timeout(timeout);
        let _ = self.sock().set_write_timeout(timeout);
    }

    /// Whether an idle session can be used again: the server did not close it and nothing is left
    /// to read, except data that starts with a byte `expected` accepts.
    pub(crate) fn is_idle_alive(&mut self, expected: fn(u8) -> bool) -> bool {
        if self.sock().set_nonblocking(true).is_err() {
            return false;
        }
        let alive = match self {
            Self::Plain(s) => {
                let mut first = [0u8; 1];
                match s.peek(&mut first) {
                    Ok(n) => n == 1 && expected(first[0]),
                    Err(err) => err.kind() == io::ErrorKind::WouldBlock,
                }
            }
            // Under TLS 1.3 a close alert looks like data, so the records have to be read.
            Self::Tls(s) => tls_is_idle(s, expected),
        };
        self.sock().set_nonblocking(false).is_ok() && alive
    }
}

impl Read for SocketStream {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        match self {
            Self::Plain(s) => s.read(buf),
            Self::Tls(s) => s.read(buf),
        }
    }
}

impl Write for SocketStream {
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

fn tls_is_idle(
    tls: &mut StreamOwned<ClientConnection, TcpStream>,
    expected: fn(u8) -> bool,
) -> bool {
    loop {
        match tls.conn.read_tls(&mut tls.sock) {
            Ok(0) => return false,
            Ok(_) => match tls.conn.process_new_packets() {
                Ok(state) if !state.peer_has_closed() => {}
                _ => return false,
            },
            Err(err) if err.kind() == io::ErrorKind::WouldBlock => break,
            Err(_) => return false,
        }
    }
    match tls.conn.reader().fill_buf() {
        Ok(waiting) => waiting.first().is_some_and(|&b| expected(b)),
        Err(err) => err.kind() == io::ErrorKind::WouldBlock,
    }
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

pub(crate) fn classify_io_error(err: &io::Error) -> SqlDriverError {
    // A socket timeout is WouldBlock on Unix and TimedOut on Windows.
    if matches!(
        err.kind(),
        io::ErrorKind::TimedOut | io::ErrorKind::WouldBlock
    ) {
        let mut timeout =
            SqlDriverError::connect("tcp", "unreachable", "The server did not answer in time.");
        timeout.timed_out = true;
        return timeout;
    }
    if matches!(
        err.kind(),
        io::ErrorKind::ConnectionRefused
            | io::ErrorKind::HostUnreachable
            | io::ErrorKind::NetworkUnreachable
            | io::ErrorKind::ConnectionReset
            | io::ErrorKind::ConnectionAborted
            | io::ErrorKind::UnexpectedEof
            | io::ErrorKind::BrokenPipe
    ) {
        SqlDriverError::connect("tcp", "unreachable", err.to_string())
    } else {
        SqlDriverError::connect("server", "unknown", err.to_string())
    }
}

pub(crate) fn driver_to_edit_err(err: SqlDriverError) -> SqlEditError {
    SqlEditError {
        message: err.message,
        fix: err.fix,
        edit: None,
    }
}

/// The error of a COMMIT: a refused one rolled back, but without an answer in step nobody knows.
pub(crate) fn commit_error(err: SqlDriverError, healthy: bool) -> SqlEditError {
    if healthy && err.step.is_none() {
        return driver_to_edit_err(err);
    }
    SqlEditError {
        message: "The server did not confirm the commit, so the changes may or may not be saved. Reload the table before you apply them again.".to_string(),
        fix: err.fix,
        edit: None,
    }
}

// --------------------------------------------------------------------- Stop

/// Lets a stop break into a session only while something is being read from it. An idle open
/// result is closed by its owner, and a session back in its pool belongs to another run.
#[derive(Default)]
pub(crate) struct StopGate {
    state: Mutex<GateState>,
    changed: Condvar,
}

#[derive(Default)]
struct GateState {
    reading: bool,
    stopped: bool,
    /// A cancel is on its way to the server.
    asking: bool,
    /// The cancel failed or was not obeyed, so the socket was closed.
    broken: bool,
}

#[derive(Debug, PartialEq, Eq)]
enum Left {
    Undisturbed,
    /// The server took the cancel, so the session stays in step.
    Cancelled,
    Broken,
}

impl StopGate {
    fn state(&self) -> MutexGuard<'_, GateState> {
        self.state.lock().expect("stop gate")
    }

    fn enter(&self) -> Result<(), SqlDriverError> {
        let mut state = self.state();
        if state.stopped {
            return Err(SqlDriverError::cancelled("Query cancelled"));
        }
        state.reading = true;
        Ok(())
    }

    /// Waits for a cancel on its way, so it cannot reach the next statement of the session.
    fn leave(&self) -> Left {
        let mut state = self.state();
        state.reading = false;
        self.changed.notify_all();
        let state = self
            .changed
            .wait_while(state, |s| s.asking)
            .expect("stop gate");
        match (state.stopped, state.broken) {
            (_, true) => Left::Broken,
            (true, false) => Left::Cancelled,
            (false, false) => Left::Undisturbed,
        }
    }

    /// True once the statement being read should end.
    pub(crate) fn wants_cancel(&self) -> bool {
        let state = self.state();
        state.stopped && state.reading
    }

    /// Cancel hook: `ask` asks the server to cancel and says whether it took the request. The
    /// socket is closed when it did not, or when the read does not end within the grace period.
    fn hook(
        self: &Arc<Self>,
        sock: TcpStream,
        mut ask: Box<dyn FnMut() -> bool + Send>,
    ) -> Box<dyn FnOnce() + Send> {
        let gate = Arc::clone(self);
        Box::new(move || {
            let started = Instant::now();
            let mut state = gate.state();
            state.stopped = true;
            while state.reading {
                state.asking = true;
                drop(state);
                let taken = ask();
                state = gate.state();
                state.asking = false;
                state.broken = !taken || started.elapsed() > CANCEL_GRACE;
                gate.changed.notify_all();
                if state.broken {
                    let _ = sock.shutdown(Shutdown::Both);
                    return;
                }
                state = gate
                    .changed
                    .wait_timeout_while(state, CANCEL_RETRY, |s| s.reading)
                    .expect("stop gate")
                    .0;
            }
        })
    }
}

// ------------------------------------------------------ Persistent sessions

/// One signed-in connection of an engine.
pub trait SocketClient: Sized + Send + 'static {
    fn connect(config: &SocketConfig) -> Result<Self, SqlDriverError>;
    fn stream(&self) -> &SocketStream;
    fn set_io_timeout(&mut self, timeout: Option<Duration>) {
        self.stream().set_timeouts(timeout);
    }
    /// False once the wire can no longer be trusted to be in step.
    fn is_healthy(&self) -> bool;
    fn is_idle_alive(&mut self) -> bool;
    fn in_transaction(&self) -> bool;
    /// What decides which table a bare name means, to compare two sessions.
    fn name_context(&mut self) -> Result<String, SqlDriverError>;
    /// Asks the server that runs this session to cancel its statement.
    fn canceller(&self, config: &SocketConfig) -> Box<dyn FnMut() -> bool + Send>;
    /// For an engine whose cancel travels on the session's own socket.
    fn watch(&mut self, _gate: Option<Arc<StopGate>>) {}
    /// Takes in what a cancel may still leave behind.
    fn settle_cancel(&mut self) {}
    fn close(self);
}

/// The rows of a statement that are still on the server.
pub trait ServerRows<C>: Send + 'static {
    /// `None` once the result ended; the read-only transaction of the run ended with it.
    fn next_row(&mut self, client: &mut C) -> Result<Option<Value>, SqlDriverError>;
    /// Leaves an unread result, so the session can run the next statement.
    fn close(&mut self, client: &mut C);
}

pub enum Started<R> {
    Whole {
        columns: Vec<Value>,
        rows: Vec<Value>,
        affected_rows: Option<u64>,
    },
    Rows {
        columns: Vec<Value>,
        rows: R,
    },
}

struct SlotState<C> {
    busy: bool,
    fingerprint: String,
    client: Option<C>,
    active_raw: Option<TcpStream>,
    /// The session ended inside the user's transaction and nobody was told yet.
    lost_transaction: bool,
}

struct SessionSlot<C> {
    state: Mutex<SlotState<C>>,
    ready: Condvar,
}

impl<C> Default for SessionSlot<C> {
    fn default() -> Self {
        Self {
            state: Mutex::new(SlotState {
                busy: false,
                fingerprint: String::new(),
                client: None,
                active_raw: None,
                lost_transaction: false,
            }),
            ready: Condvar::new(),
        }
    }
}

impl<C> SessionSlot<C> {
    fn state(&self) -> MutexGuard<'_, SlotState<C>> {
        self.state.lock().expect("sql session slot")
    }
}

/// One session per connection, lent to one run at a time.
pub struct SessionPool<C> {
    slots: Mutex<HashMap<String, Arc<SessionSlot<C>>>>,
}

impl<C> Default for SessionPool<C> {
    fn default() -> Self {
        Self {
            slots: Mutex::default(),
        }
    }
}

struct SessionLease<C: SocketClient> {
    slot: Arc<SessionSlot<C>>,
    client: Option<C>,
    gate: Arc<StopGate>,
    /// Read-only sessions hold no transaction of the user.
    read_only: bool,
    broken: bool,
}

impl<C: SocketClient> SessionLease<C> {
    fn client(&mut self) -> &mut C {
        self.client.as_mut().expect("leased sql session")
    }

    /// Ends a read; an error that cost the session says so, because the outcome is then unknown.
    /// `more` rows stay unread; closing them settles a cancel too.
    fn end_read(&mut self, failed: Option<&mut SqlDriverError>, more: bool) {
        if let Some(err) = failed.filter(|err| err.step.is_none())
            && !self.client().is_healthy()
        {
            err.step = Some("server");
            err.fix = err.fix.or(Some("unknown"));
        }
        match self.gate.leave() {
            Left::Undisturbed => {}
            Left::Cancelled if more => {}
            Left::Cancelled => {
                let client = self.client();
                if client.is_healthy() {
                    client.set_io_timeout(Some(CLOSE_TIMEOUT));
                    client.settle_cancel();
                    client.set_io_timeout(None);
                }
            }
            Left::Broken => self.broken = true,
        }
    }
}

impl<C: SocketClient> Drop for SessionLease<C> {
    fn drop(&mut self) {
        let _ = self.gate.leave();
        let client = self.client.take();
        let mut state = self.slot.state();
        state.active_raw = None;
        if let Some(mut client) = client {
            client.watch(None);
            if client.is_healthy() && !self.broken {
                state.client = Some(client);
            } else {
                state.lost_transaction = !self.read_only && client.in_transaction();
                client.close();
            }
        }
        state.busy = false;
        self.slot.ready.notify_all();
    }
}

struct SessionRows<C: SocketClient, R: ServerRows<C>> {
    lease: SessionLease<C>,
    rows: R,
    done: bool,
    /// Read as one piece with the statement, so a stop between two rows cannot hide a write.
    whole: bool,
}

impl<C: SocketClient, R: ServerRows<C>> Iterator for SessionRows<C, R> {
    type Item = Result<Value, SqlDriverError>;

    fn next(&mut self) -> Option<Self::Item> {
        if self.done {
            return None;
        }
        if !self.whole
            && let Err(stopped) = self.lease.gate.enter()
        {
            return Some(Err(stopped));
        }
        let mut row = self.rows.next_row(self.lease.client());
        self.done = !matches!(row, Ok(Some(_)));
        if self.done || !self.whole {
            self.lease.end_read(row.as_mut().err(), !self.done);
        }
        row.transpose()
    }
}

impl<C: SocketClient, R: ServerRows<C>> Drop for SessionRows<C, R> {
    fn drop(&mut self) {
        if self.done || self.lease.broken || !self.lease.client().is_healthy() {
            return;
        }
        let client = self.lease.client();
        client.set_io_timeout(Some(CLOSE_TIMEOUT));
        self.rows.close(client);
        client.set_io_timeout(None);
    }
}

fn lost_transaction() -> SqlDriverError {
    SqlDriverError::connect(
        "server",
        "unreachable",
        "The connection was lost while a transaction was open, so the changes that were not committed are gone. This statement was not run. Run it again to use a new session.",
    )
}

impl<C: SocketClient> SessionPool<C> {
    fn slot_for(&self, session_id: &str) -> Arc<SessionSlot<C>> {
        let mut slots = self.slots.lock().expect("sql session pool");
        Arc::clone(slots.entry(session_id.to_string()).or_default())
    }

    pub fn drop_session(&self, conn_id: &str) {
        let keys = [conn_id.to_string(), format!("{conn_id}#xro")];
        let removed: Vec<_> = {
            let mut slots = self.slots.lock().expect("sql session pool");
            keys.iter().filter_map(|k| slots.remove(k)).collect()
        };
        removed.iter().for_each(|slot| Self::end(slot));
    }

    pub fn stop_all(&self) {
        let removed: Vec<_> = {
            let mut slots = self.slots.lock().expect("sql session pool");
            slots.drain().map(|(_, slot)| slot).collect()
        };
        removed.iter().for_each(|slot| Self::end(slot));
    }

    fn end(slot: &SessionSlot<C>) {
        let mut state = slot.state();
        if let Some(client) = state.client.take() {
            client.close();
        }
        if let Some(sock) = state.active_raw.take() {
            let _ = sock.shutdown(Shutdown::Both);
        }
    }

    /// `None` when the connection has no session yet.
    pub fn editor_name_context(&self, conn_id: &str) -> Option<Result<String, SqlDriverError>> {
        let slot = {
            let slots = self.slots.lock().expect("sql session pool");
            slots.get(conn_id).cloned()?
        };
        let deadline = Instant::now() + Duration::from_millis(200);
        let mut state = slot.state();
        while state.busy {
            let left = deadline.saturating_duration_since(Instant::now());
            if left.is_zero() {
                return Some(Err(SqlDriverError::sql("Editor session busy.")));
            }
            state = slot
                .ready
                .wait_timeout(state, left.min(SESSION_WAIT_POLL))
                .expect("sql session slot")
                .0;
        }
        if state.lost_transaction {
            return Some(Err(lost_transaction()));
        }
        let mut client = state.client.take()?;
        if !client.is_idle_alive() {
            if client.in_transaction() {
                // Kept for the next run, which reports the loss.
                state.client = Some(client);
                return Some(Err(lost_transaction()));
            }
            client.close();
            return None;
        }
        state.busy = true;
        drop(state);
        client.set_io_timeout(Some(Duration::from_secs(3)));
        let context = client.name_context();
        client.set_io_timeout(None);
        let mut state = slot.state();
        if client.is_healthy() {
            state.client = Some(client);
        } else {
            state.lost_transaction = client.in_transaction();
            client.close();
        }
        state.busy = false;
        slot.ready.notify_all();
        Some(context)
    }

    /// The connection's session, or a new one. A session lost inside the user's transaction fails
    /// the run once, so its statement never commits on its own in a new session.
    fn acquire(
        &self,
        session_id: &str,
        config: &SocketConfig,
        control: &RunControl,
    ) -> Result<SessionLease<C>, SqlDriverError> {
        let slot = self.slot_for(session_id);
        let fingerprint = config.fingerprint();
        let mut state = slot.state();
        while state.busy {
            control.check()?;
            state = slot
                .ready
                .wait_timeout(state, SESSION_WAIT_POLL)
                .expect("sql session slot")
                .0;
        }
        control.check()?;
        let same = state.fingerprint == fingerprint;
        let mut lost = std::mem::take(&mut state.lost_transaction);
        let mut idle = state.client.take();
        if let Some(client) = idle.take_if(|c| !same || !c.is_idle_alive()) {
            lost |= !config.read_only && client.in_transaction();
            client.close();
        }
        if lost && same {
            return Err(lost_transaction());
        }
        state.fingerprint = fingerprint;
        state.busy = true;
        drop(state);
        let mut lease = SessionLease {
            slot,
            client: idle,
            gate: Arc::default(),
            read_only: config.read_only,
            broken: false,
        };
        if lease.client.is_none() {
            lease.client = Some(C::connect(config)?);
        }
        let raw = lease.client().stream().sock().try_clone();
        lease.slot.state().active_raw = Some(raw.map_err(|err| classify_io_error(&err))?);
        Ok(lease)
    }

    /// Runs `work` on the connection's session. A stop reaches it from its first byte until its
    /// last row, and never before the statement is sent or after the session is given back.
    pub(crate) fn run<R: ServerRows<C>>(
        &self,
        session_id: &str,
        config: &SocketConfig,
        control: &RunControl,
        work: impl FnOnce(&mut C) -> Result<Started<R>, SqlDriverError>,
    ) -> Result<HttpQueryResult, SqlDriverError> {
        let mut lease = self.acquire(session_id, config, control)?;
        let gate = Arc::clone(&lease.gate);
        let client = lease.client();
        let sock = client.stream().sock().try_clone();
        let sock = sock.map_err(|err| classify_io_error(&err))?;
        control.set_cancel_hook(gate.hook(sock, client.canceller(config)));
        client.watch(Some(Arc::clone(&gate)));
        control.begin_statement()?;
        gate.enter()?;
        let started = Instant::now();
        let mut outcome = work(client);
        let more = matches!(outcome, Ok(Started::Rows { .. }));
        let whole = more && control.writes();
        if !whole {
            lease.end_read(outcome.as_mut().err(), more);
        }
        let execute_ms = started.elapsed().as_secs_f64() * 1000.0;
        Ok(match outcome? {
            Started::Whole {
                columns,
                rows,
                affected_rows,
            } => HttpQueryResult {
                columns,
                rows: Box::new(rows.into_iter().map(Ok)),
                streamed: false,
                affected_rows,
                execute_ms,
            },
            Started::Rows { columns, rows } => HttpQueryResult {
                columns,
                rows: Box::new(SessionRows {
                    lease,
                    rows,
                    done: false,
                    whole,
                }),
                streamed: true,
                affected_rows: None,
                execute_ms,
            },
        })
    }
}

#[cfg(test)]
mod tests {
    use std::net::TcpListener;
    use std::thread;

    use super::*;

    /// What a scripted session does; shared, so a test can look at it from outside.
    #[derive(Default)]
    struct Script {
        /// Whether the server takes a cancel, which then ends the read.
        obeys: bool,
        connects: usize,
        cancels: usize,
        settled: usize,
        closed_rows: usize,
        in_transaction: bool,
        dead: bool,
        hanging: bool,
        /// Stopped while the session connects.
        stop_on_connect: Option<Arc<RunControl>>,
    }

    static SCRIPTS: Mutex<Vec<(u16, Arc<Mutex<Script>>)>> = Mutex::new(Vec::new());

    struct Fake {
        stream: SocketStream,
        script: Arc<Mutex<Script>>,
        cancelled: Arc<(Mutex<bool>, Condvar)>,
        healthy: bool,
    }

    impl Fake {
        /// Reads until a cancel ends it or the socket is closed.
        fn hang(&mut self) -> SqlDriverError {
            self.script.lock().unwrap().hanging = true;
            let (lock, changed) = &*self.cancelled;
            loop {
                let state = lock.lock().unwrap();
                let wait = Duration::from_millis(5);
                if *changed.wait_timeout(state, wait).unwrap().0 {
                    *lock.lock().unwrap() = false;
                    return SqlDriverError::sql("cancelled by the server");
                }
                if !self.stream.is_idle_alive(|_| true) {
                    self.healthy = false;
                    return SqlDriverError::connect("tcp", "unreachable", "socket closed");
                }
            }
        }
    }

    impl SocketClient for Fake {
        fn connect(config: &SocketConfig) -> Result<Self, SqlDriverError> {
            let (tcp, _) = connect_pinned_tcp(&config.addrs, config.connect_timeout)?;
            let scripts = SCRIPTS.lock().unwrap();
            let script = &scripts.iter().find(|(p, _)| *p == config.port).unwrap().1;
            let mut seen = script.lock().unwrap();
            seen.connects += 1;
            if let Some(run) = seen.stop_on_connect.take() {
                run.cancel();
            }
            drop(seen);
            Ok(Self {
                stream: SocketStream::Plain(tcp),
                script: Arc::clone(script),
                cancelled: Arc::default(),
                healthy: true,
            })
        }
        fn stream(&self) -> &SocketStream {
            &self.stream
        }
        fn is_healthy(&self) -> bool {
            self.healthy
        }
        fn is_idle_alive(&mut self) -> bool {
            self.healthy && !self.script.lock().unwrap().dead
        }
        fn in_transaction(&self) -> bool {
            self.script.lock().unwrap().in_transaction
        }
        fn name_context(&mut self) -> Result<String, SqlDriverError> {
            Ok(String::new())
        }
        fn canceller(&self, _: &SocketConfig) -> Box<dyn FnMut() -> bool + Send> {
            let (script, cancelled) = (Arc::clone(&self.script), Arc::clone(&self.cancelled));
            Box::new(move || {
                let mut script = script.lock().unwrap();
                script.cancels += 1;
                if script.obeys {
                    *cancelled.0.lock().unwrap() = true;
                    cancelled.1.notify_all();
                }
                script.obeys
            })
        }
        fn settle_cancel(&mut self) {
            self.script.lock().unwrap().settled += 1;
        }
        fn close(self) {}
    }

    /// One row, and then a read that does not end by itself.
    struct OneRow(bool);

    impl ServerRows<Fake> for OneRow {
        fn next_row(&mut self, client: &mut Fake) -> Result<Option<Value>, SqlDriverError> {
            if std::mem::replace(&mut self.0, true) {
                return Err(client.hang());
            }
            Ok(Some(json!({ "n": 1 })))
        }
        fn close(&mut self, client: &mut Fake) {
            client.script.lock().unwrap().closed_rows += 1;
        }
    }

    type Outcome = Result<Started<OneRow>, SqlDriverError>;

    fn setup(obeys: bool) -> (SessionPool<Fake>, SocketConfig, Arc<Mutex<Script>>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        thread::spawn(move || {
            let mut open = Vec::new();
            while let Ok((sock, _)) = listener.accept() {
                open.push(sock);
            }
        });
        let script = Arc::new(Mutex::new(Script {
            obeys,
            ..Script::default()
        }));
        let entry = (addr.port(), Arc::clone(&script));
        SCRIPTS.lock().unwrap().push(entry);
        let config = SocketConfig {
            host: "127.0.0.1".into(),
            port: addr.port(),
            addrs: vec![addr],
            database: None,
            user: Some("u".into()),
            password: Some("hunter2".into()),
            ssl: SslConfig::default(),
            read_only: false,
            connect_timeout: Duration::from_secs(5),
            allow_private_host: true,
        };
        (SessionPool::default(), config, script)
    }

    fn whole() -> Outcome {
        Ok(Started::Whole {
            columns: Vec::new(),
            rows: Vec::new(),
            affected_rows: Some(1),
        })
    }

    fn streaming() -> Outcome {
        Ok(Started::Rows {
            columns: Vec::new(),
            rows: OneRow(false),
        })
    }

    /// Stops the run once its read hangs.
    fn stop_when_it_hangs(
        control: &Arc<RunControl>,
        script: &Arc<Mutex<Script>>,
    ) -> thread::JoinHandle<()> {
        let (control, script) = (Arc::clone(control), Arc::clone(script));
        thread::spawn(move || {
            while !script.lock().unwrap().hanging {
                thread::sleep(Duration::from_millis(2));
            }
            control.cancel();
        })
    }

    #[test]
    fn a_cancel_the_server_takes_keeps_the_session_and_one_it_does_not_take_ends_it() {
        for obeys in [true, false] {
            let (pool, config, script) = setup(obeys);
            let control = Arc::new(RunControl::new("c"));
            let stop = stop_when_it_hangs(&control, &script);
            let run = pool.run("c", &config, &control, |c| -> Outcome { Err(c.hang()) });
            stop.join().unwrap();
            assert!(control.failure(run.err().unwrap()).cancelled);

            let next = RunControl::new("c");
            assert!(pool.run("c", &config, &next, |_| whole()).is_ok());
            let script = script.lock().unwrap();
            assert_eq!(script.connects, if obeys { 1 } else { 2 });
            assert_eq!(script.settled, usize::from(obeys));
        }
    }

    #[test]
    fn a_stop_reaches_a_later_page_and_never_a_session_that_was_given_back() {
        let (pool, config, script) = setup(true);
        let control = Arc::new(RunControl::new("c"));
        let mut rows = pool
            .run("c", &config, &control, |_| streaming())
            .unwrap()
            .rows;
        assert!(rows.next().unwrap().is_ok());
        let stop = stop_when_it_hangs(&control, &script);
        assert!(rows.next().unwrap().is_err());
        stop.join().unwrap();
        drop(rows);
        assert_eq!(script.lock().unwrap().cancels, 1);

        // An idle open result is closed by its owner, not by a cancel.
        let idle = RunControl::new("c");
        let mut rows = pool.run("c", &config, &idle, |_| streaming()).unwrap().rows;
        assert!(rows.next().unwrap().is_ok());
        idle.cancel();
        thread::sleep(Duration::from_millis(30));
        assert!(rows.next().unwrap().unwrap_err().cancelled);
        drop(rows);

        let finished = RunControl::new("c");
        pool.run("c", &config, &finished, |_| whole()).unwrap();
        finished.cancel();
        thread::sleep(Duration::from_millis(30));
        let script = script.lock().unwrap();
        assert_eq!(
            (script.cancels, script.closed_rows, script.connects),
            (1, 1, 1)
        );
    }

    /// A write that finished on the server although it was stopped between two rows.
    struct Written(usize);

    impl ServerRows<Fake> for Written {
        fn next_row(&mut self, _: &mut Fake) -> Result<Option<Value>, SqlDriverError> {
            self.0 += 1;
            Ok((self.0 < 3).then(|| json!({ "n": self.0 })))
        }
        fn close(&mut self, _: &mut Fake) {}
    }

    #[test]
    fn a_stop_between_two_rows_of_a_write_waits_for_its_outcome() {
        let (pool, config, script) = setup(true);
        let manager = crate::sql_engine::SqlRunManager::default();
        let run = manager.register("r", "c");
        let work = move |control: &RunControl| {
            let started = pool.run("c", &config, control, |_| {
                Ok(Started::Rows {
                    columns: vec![json!({ "name": "n", "type": "INTEGER" })],
                    rows: Written(0),
                })
            });
            control.cancel();
            thread::sleep(Duration::from_millis(30));
            started
        };
        let answer = manager.execute_http_run(&run, "postgres", true, 5_000, work);
        assert_eq!(answer.unwrap()["rowCount"], 2);
        let script = script.lock().unwrap();
        assert!(script.cancels > 0);
        assert_eq!(script.settled, 1);
    }

    #[test]
    fn a_run_stopped_while_it_connects_never_sends_its_statement() {
        let (pool, config, script) = setup(true);
        let control = Arc::new(RunControl::new("c"));
        script.lock().unwrap().stop_on_connect = Some(Arc::clone(&control));
        let mut sent = false;
        let run = pool.run("c", &config, &control, |_| {
            sent = true;
            whole()
        });
        assert!(run.err().unwrap().cancelled);
        assert!(!sent);
        assert_eq!(script.lock().unwrap().connects, 1);
    }

    #[test]
    fn a_session_lost_inside_a_transaction_fails_the_next_run_once() {
        let (pool, config, script) = setup(true);
        let run = || pool.run("c", &config, &RunControl::new("c"), |_| whole());
        let error = |res: Result<HttpQueryResult, SqlDriverError>| res.err().unwrap().message;
        run().unwrap();
        script.lock().unwrap().in_transaction = true;
        // Found dead while idle.
        script.lock().unwrap().dead = true;
        assert!(error(run()).contains("while a transaction was open"));
        script.lock().unwrap().dead = false;
        run().unwrap();

        // Broken by its own statement.
        let broken = pool.run("c", &config, &RunControl::new("c"), |c| -> Outcome {
            c.healthy = false;
            Err(SqlDriverError::sql("malformed reply"))
        });
        assert_eq!(broken.err().unwrap().step, Some("server"));
        assert!(error(run()).contains("while a transaction was open"));
        run().unwrap();

        script.lock().unwrap().in_transaction = false;
        script.lock().unwrap().dead = true;
        run().unwrap();
        assert_eq!(script.lock().unwrap().connects, 4);
    }

    #[test]
    fn an_unconfirmed_commit_is_not_reported_as_undone() {
        let refused = commit_error(SqlDriverError::sql("deferred constraint"), true);
        assert_eq!(refused.message, "deferred constraint");
        let mut slow = SqlDriverError::connect("tcp", "unreachable", "timed out");
        slow.timed_out = true;
        for (err, healthy) in [(slow, true), (SqlDriverError::sql("malformed"), false)] {
            let unknown = commit_error(err, healthy);
            assert!(unknown.edit.is_none());
            assert!(unknown.message.contains("may or may not be saved"));
        }
    }

    #[test]
    fn a_session_with_an_unexpected_byte_or_a_closed_peer_is_not_reused() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let mut client =
            SocketStream::Plain(TcpStream::connect(listener.local_addr().unwrap()).unwrap());
        let (mut server, _) = listener.accept().unwrap();
        assert!(client.is_idle_alive(|_| false));
        server.write_all(b"N").unwrap();
        thread::sleep(Duration::from_millis(30));
        assert!(client.is_idle_alive(|b| b == b'N'));
        assert!(!client.is_idle_alive(|_| false));
        client.read_exact(&mut [0]).unwrap();
        drop(server);
        thread::sleep(Duration::from_millis(30));
        assert!(!client.is_idle_alive(|_| true));
    }

    #[test]
    fn debug_output_never_shows_the_password() {
        let (_, config, _) = setup(true);
        let text = format!("{config:?}");
        assert!(
            !text.contains("hunter2") && text.contains("redacted"),
            "{text}"
        );
    }
}
