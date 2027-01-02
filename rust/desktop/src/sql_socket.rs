//! What the PostgreSQL, MySQL and SQL Server clients share: settings, sockets, the persistent
//! session of each connection, and how a stop reaches the statement that is running.

use std::collections::HashMap;
use std::fmt;
use std::io::{self, BufRead, Read, Write};
use std::net::SocketAddr;
use std::sync::{Arc, Condvar, Mutex, MutexGuard};
use std::thread;
use std::time::{Duration, Instant};

use rustls::{ClientConnection, StreamOwned};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use url::Host;

use crate::sql_engine::{RowEditFailure, RunControl, SqlDriverError, SqlEditError};
use crate::sql_http::{HttpQueryResult, SslConfig};
use crate::sql_postgres::hex_lower;
use crate::sql_ssh::SshTunnel;
use crate::sql_tcp::{Socket, SocketCloser};

const SESSION_WAIT_POLL: Duration = Duration::from_millis(20);
/// A stop that takes longer than this is answered while the server is still ending the statement.
pub(crate) const STOP_ANSWER: Duration =
    Duration::from_millis(if cfg!(test) { 400 } else { 5_000 });
/// Undoing a statement can take as long as it ran. Closing the socket before the server is done
/// would undo the whole transaction, so that waits much longer.
const STOP_LIMIT: Duration = if cfg!(test) {
    Duration::from_secs(3)
} else {
    Duration::from_mins(30)
};
/// A cancel can miss the statement, or end only one of a procedure, so it is sent again.
const CANCEL_RETRY: Duration = Duration::from_millis(if cfg!(test) { 100 } else { 1_000 });
/// The same once `STOP_ANSWER` is over, when it also tells whether the server is still there.
const SLOW_RETRY: Duration = Duration::from_millis(if cfg!(test) { 150 } else { 5_000 });
/// How long a server that takes no new connection has to answer on the session's own socket.
const SILENCE: Duration = Duration::from_millis(if cfg!(test) { 250 } else { 2_000 });
/// A server that leaves this many cancels in a row without an answer is gone.
const SILENT_LIMIT: u32 = 3;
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
    pub tunnel: Option<Arc<SshTunnel>>,
}

/// How to reach the server a session runs on again: its address, even if its name now means another
/// one, or through a tunnel its name, which the bastion looks up each time.
#[derive(Clone)]
pub(crate) enum Route {
    Direct(SocketAddr),
    Tunnel(Arc<SshTunnel>, String, u16),
}

impl Route {
    pub(crate) fn of(config: &SocketConfig, sock: &Socket) -> Result<Self, SqlDriverError> {
        match &config.tunnel {
            Some(tunnel) => Ok(Self::Tunnel(
                Arc::clone(tunnel),
                config.host.clone(),
                config.port,
            )),
            None => sock
                .peer_addr()
                .map(Self::Direct)
                .map_err(|err| classify_io_error(&err)),
        }
    }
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
            "ssh": self.tunnel.as_ref().map(|t| t.identity()),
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
    Plain(Socket),
    Tls(Box<StreamOwned<ClientConnection, Socket>>),
}

impl SocketStream {
    pub(crate) fn sock(&self) -> &Socket {
        match self {
            Self::Plain(s) => s,
            Self::Tls(s) => s.get_ref(),
        }
    }

    /// Whether an idle session can be used again: the server did not close it and nothing is left
    /// to read, except data that starts with a byte `expected` accepts.
    pub(crate) fn is_idle_alive(&mut self, expected: fn(u8) -> bool) -> bool {
        let alive = match self {
            Self::Plain(s) => match s.peek_nonblocking() {
                Ok(Some(first)) => Ok(expected(first)),
                Ok(None) => Ok(false),
                Err(err) => Ok(err.kind() == io::ErrorKind::WouldBlock),
            },
            // Under TLS 1.3 a close alert looks like data, so the records have to be read.
            Self::Tls(s) => {
                let StreamOwned { conn, sock } = &mut **s;
                sock.without_waiting_read(|mut reader| tls_is_idle(conn, &mut reader, expected))
            }
        };
        alive.unwrap_or(false)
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

fn tls_is_idle(conn: &mut ClientConnection, tcp: &mut impl Read, expected: fn(u8) -> bool) -> bool {
    loop {
        match conn.read_tls(tcp) {
            Ok(0) => return false,
            Ok(_) => match conn.process_new_packets() {
                Ok(state) if !state.peer_has_closed() => {}
                _ => return false,
            },
            Err(err) if err.kind() == io::ErrorKind::WouldBlock => break,
            Err(_) => return false,
        }
    }
    match conn.reader().fill_buf() {
        Ok(waiting) => waiting.first().is_some_and(|&b| expected(b)),
        Err(err) => err.kind() == io::ErrorKind::WouldBlock,
    }
}

/// One deadline for a whole sign-in. It holds by closing the socket, so no loop that reads from the
/// server can outlast it, and a stop ends the sign-in the same way.
pub(crate) struct SignIn {
    deadline: Instant,
    state: Mutex<SignInState>,
    over: Condvar,
}

#[derive(Default)]
struct SignInState {
    sock: Option<SocketCloser>,
    watched: bool,
    over: bool,
    late: bool,
    stopped: bool,
}

impl SignInState {
    fn close_socket(&self) {
        if let Some(sock) = &self.sock {
            sock.close();
        }
    }
}

impl SignIn {
    pub(crate) fn new(budget: Duration) -> Arc<Self> {
        Arc::new(Self {
            deadline: Instant::now() + budget,
            state: Mutex::default(),
            over: Condvar::new(),
        })
    }

    fn state(&self) -> MutexGuard<'_, SignInState> {
        self.state.lock().expect("sql sign-in")
    }

    pub(crate) fn time_left(&self) -> Duration {
        self.deadline.saturating_duration_since(Instant::now())
    }

    /// Connects to the first address that answers and watches that socket.
    pub(crate) fn connect(
        self: &Arc<Self>,
        addrs: &[SocketAddr],
    ) -> Result<Socket, SqlDriverError> {
        let sock = crate::sql_ops::connect_any(addrs, self.time_left())
            .and_then(Socket::new)
            .map_err(|err| SqlDriverError::connect("tcp", "unreachable", err.to_string()))?;
        self.watch_socket(sock)
    }

    /// Connects through the configured SSH tunnel, or directly to the resolved addresses.
    pub(crate) fn connect_config(
        self: &Arc<Self>,
        config: &SocketConfig,
    ) -> Result<Socket, SqlDriverError> {
        match &config.tunnel {
            Some(tunnel) => self.connect_tunnel(tunnel, &config.host, config.port),
            None => self.connect(&config.addrs),
        }
    }

    pub(crate) fn connect_route(self: &Arc<Self>, route: &Route) -> Result<Socket, SqlDriverError> {
        match route {
            Route::Direct(addr) => self.connect(&[*addr]),
            Route::Tunnel(tunnel, host, port) => self.connect_tunnel(tunnel, host, *port),
        }
    }

    fn connect_tunnel(
        self: &Arc<Self>,
        tunnel: &Arc<SshTunnel>,
        host: &str,
        port: u16,
    ) -> Result<Socket, SqlDriverError> {
        let stream = tunnel.open_channel(host, port, self.time_left())?;
        self.watch_socket(Socket::from_tunnel(stream))
    }

    fn watch_socket(self: &Arc<Self>, sock: Socket) -> Result<Socket, SqlDriverError> {
        sock.set_timeout(Some(self.time_left()));
        let mut state = self.state();
        if state.stopped {
            return Err(SqlDriverError::cancelled("Query cancelled"));
        }
        state.sock = Some(sock.closer());
        if !std::mem::replace(&mut state.watched, true) {
            let watch = Arc::clone(self);
            std::thread::spawn(move || {
                let left = watch.time_left();
                let waited = watch
                    .over
                    .wait_timeout_while(watch.state(), left, |s| !s.over);
                let mut state = waited.expect("sql sign-in").0;
                if !state.over {
                    state.late = true;
                    state.close_socket();
                }
            });
        }
        Ok(sock)
    }

    fn stop(&self) {
        let mut state = self.state();
        if !state.over {
            state.stopped = true;
            state.close_socket();
        }
    }

    /// Ends the watch; a socket closed on purpose reports why.
    pub(crate) fn finish<T>(
        &self,
        outcome: Result<T, SqlDriverError>,
    ) -> Result<T, SqlDriverError> {
        let mut state = self.state();
        state.over = true;
        state.sock = None;
        self.over.notify_all();
        if state.stopped {
            return Err(SqlDriverError::cancelled("Query cancelled"));
        }
        if state.late {
            return Err(classify_io_error(&io::ErrorKind::TimedOut.into()));
        }
        outcome
    }
}

/// Signs in within the connection's time; `control` can stop it.
pub(crate) fn sign_in<C: SocketClient>(
    config: &SocketConfig,
    control: Option<&RunControl>,
) -> Result<C, SqlDriverError> {
    let sign_in = SignIn::new(config.connect_timeout);
    if let Some(control) = control {
        let watched = Arc::clone(&sign_in);
        control.set_cancel_hook(Box::new(move || watched.stop()));
    }
    let client = C::open(config, &sign_in);
    sign_in.finish(client)
}

/// Reads past data that is too large to keep.
pub(crate) fn skip_bytes(from: &mut impl Read, len: u64) -> io::Result<()> {
    let skipped = io::copy(&mut from.by_ref().take(len), &mut io::sink())?;
    if skipped < len {
        return Err(io::ErrorKind::UnexpectedEof.into());
    }
    Ok(())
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

/// An error before COMMIT, so nothing was saved.
pub(crate) fn driver_to_edit_err(err: SqlDriverError) -> SqlEditError {
    if err.timed_out {
        return RowEditFailure::TooSlow.into();
    }
    SqlEditError {
        message: err.message,
        fix: err.fix,
        edit: None,
    }
}

/// What is left of a row edit's time, for the next read.
pub(crate) fn edit_time_left(deadline: Instant) -> Result<Duration, SqlEditError> {
    let left = deadline.saturating_duration_since(Instant::now());
    if left.is_zero() {
        return Err(RowEditFailure::TooSlow.into());
    }
    Ok(left)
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
    stopped_at: Option<Instant>,
    /// A cancel is on its way to the server.
    asking: bool,
    accepted: bool,
    /// The session cannot be used again, so the socket was closed or will be.
    broken: bool,
}

/// What became of a request to cancel.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Asked {
    Accepted,
    /// The server answered, but not to cancel.
    Refused,
    /// No server answered.
    Silent,
    /// Another server answered, so the cancel was not sent.
    Elsewhere,
    /// It was sent without an answer, so it could still reach the next statement of the session.
    Unconfirmed,
}

impl Asked {
    /// What a cancel that failed before it was sent tells about the server.
    pub(crate) fn unsent(err: &SqlDriverError) -> Self {
        if err.timed_out || matches!(err.fix, Some("unreachable" | "ssh-unreachable")) {
            Self::Silent
        } else {
            Self::Refused
        }
    }
}

/// Whether a server that takes a new connection also answers on it. One that cannot be reached says
/// nothing about a session that is open: a firewall may drop or refuse new connections only, and the
/// keepalive of the session's own socket ends it when the host is gone.
pub(crate) fn probe_server(
    route: &Route,
    budget: Duration,
    greet: impl FnOnce(&mut Socket) -> Result<(), SqlDriverError>,
) -> Asked {
    let sign_in = SignIn::new(budget);
    let Ok(mut sock) = sign_in.connect_route(route) else {
        return Asked::Accepted;
    };
    match sign_in.finish(greet(&mut sock)) {
        Err(err) if err.timed_out => Asked::Silent,
        _ => Asked::Accepted,
    }
}

/// For a stop that needs no new connection. Nothing has to be asked before the first wait.
pub(crate) fn watch_server(
    probe: impl Fn() -> Asked + Send + 'static,
) -> Box<dyn FnMut() -> Asked + Send> {
    let mut asked_before = false;
    Box::new(move || {
        if std::mem::replace(&mut asked_before, true) {
            probe()
        } else {
            Asked::Accepted
        }
    })
}

/// Lets `read` take up to `limit` while the server is there; closes the socket otherwise.
pub(crate) fn wait_while_alive(
    sock: SocketCloser,
    limit: Duration,
    probe: impl Fn() -> Asked + Send + 'static,
    read: impl FnOnce(),
) {
    let gate = Arc::<StopGate>::default();
    gate.state().reading = true;
    thread::spawn(gate.hook(sock, watch_server(probe), limit));
    read();
    gate.leave();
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
        if state.stopped_at.is_some() {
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
        match (state.accepted, state.broken) {
            (_, true) => Left::Broken,
            (true, false) => Left::Cancelled,
            (false, false) => Left::Undisturbed,
        }
    }

    /// True once the statement being read should end.
    pub(crate) fn wants_cancel(&self) -> bool {
        let state = self.state();
        state.stopped_at.is_some() && state.reading
    }

    /// True when the server has been ending the stopped statement for so long that nobody waits.
    /// A result that was only closed ends by itself, so the next statement does wait for it.
    fn is_overdue(&self) -> bool {
        let state = self.state();
        state.reading
            && state
                .stopped_at
                .is_some_and(|at| at.elapsed() > STOP_ANSWER)
    }

    /// Cancel hook: `ask` asks the server to cancel. The socket is closed when the server did not
    /// accept that, when it stops answering, or when it needs longer than `limit` to end the
    /// statement.
    fn hook(
        self: &Arc<Self>,
        sock: SocketCloser,
        mut ask: Box<dyn FnMut() -> Asked + Send>,
        limit: Duration,
    ) -> Box<dyn FnOnce() + Send> {
        let gate = Arc::clone(self);
        Box::new(move || {
            let started = Instant::now();
            let mut silent = 0;
            let mut state = gate.state();
            state.stopped_at = Some(started);
            while state.reading {
                state.asking = true;
                drop(state);
                let asked = ask();
                state = gate.state();
                state.asking = false;
                silent = match asked {
                    Asked::Silent | Asked::Unconfirmed => silent + 1,
                    Asked::Accepted | Asked::Refused | Asked::Elsewhere => 0,
                };
                // A statement that ended meanwhile leaves a session in step.
                let gone = state.reading && (silent == SILENT_LIMIT || started.elapsed() > limit);
                match asked {
                    Asked::Accepted => state.accepted = true,
                    Asked::Silent | Asked::Elsewhere if started.elapsed() < SILENCE => {}
                    Asked::Refused | Asked::Silent | Asked::Elsewhere => {
                        state.broken |= state.reading && !state.accepted;
                    }
                    Asked::Unconfirmed => state.broken = true,
                }
                state.broken |= gone;
                gate.changed.notify_all();
                if gone || (state.broken && !state.accepted) {
                    sock.close();
                    return;
                }
                let wait = if started.elapsed() < STOP_ANSWER {
                    CANCEL_RETRY
                } else {
                    SLOW_RETRY
                };
                state = gate
                    .changed
                    .wait_timeout_while(state, wait, |s| s.reading)
                    .expect("stop gate")
                    .0;
            }
        })
    }
}

// ------------------------------------------------------ Persistent sessions

/// One signed-in connection of an engine.
pub trait SocketClient: Sized + Send + 'static {
    /// Connects through `sign_in`, which bounds everything up to the first statement.
    fn open(config: &SocketConfig, sign_in: &Arc<SignIn>) -> Result<Self, SqlDriverError>;
    fn stream(&self) -> &SocketStream;
    fn set_io_timeout(&mut self, timeout: Option<Duration>) {
        self.stream().sock().set_timeout(timeout);
    }
    /// False once the wire can no longer be trusted to be in step.
    fn is_healthy(&self) -> bool;
    fn is_idle_alive(&mut self) -> bool;
    fn in_transaction(&self) -> bool;
    /// What decides which table a bare name means, to compare two sessions.
    fn name_context(&mut self) -> Result<String, SqlDriverError>;
    /// Asks the server that runs this session to cancel its statement.
    fn canceller(&self, config: &SocketConfig) -> Box<dyn FnMut() -> Asked + Send>;
    /// For an engine whose cancel travels on the session's own socket.
    fn watch(&mut self, _gate: Option<Arc<StopGate>>) {}
    /// Reads the answer that a cancel gets on this socket, while the stop is still being watched.
    fn finish_cancel(&mut self) {}
    /// Takes in what a cancel may still leave behind, once no more of them are sent.
    fn settle_cancel(&mut self) {}
    /// Why a value of the last reads could not be shown. The reply was still read in step.
    fn take_value_error(&mut self) -> Option<SqlDriverError>;
    fn close(self);
}

/// How a run may use its session.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Access {
    ReadWrite,
    ReadOnly,
    /// One confirmed write on a read-only connection.
    ConfirmedWrite,
}

impl Access {
    pub(crate) fn of(config: &SocketConfig, host_read_write: bool) -> Self {
        match (config.read_only, host_read_write) {
            (false, _) => Self::ReadWrite,
            (true, false) => Self::ReadOnly,
            (true, true) => Self::ConfirmedWrite,
        }
    }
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
    active_raw: Option<SocketCloser>,
    /// The stop of the run that holds the session.
    gate: Option<Arc<StopGate>>,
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
                gate: None,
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
    /// The statement can be saved in parts, and no transaction was open when it started.
    in_parts: bool,
}

impl<C: SocketClient> SessionLease<C> {
    fn client(&mut self) -> &mut C {
        self.client.as_mut().expect("leased sql session")
    }

    /// Ends a read; an error that cost the session says so, because the outcome is then unknown.
    /// `more` rows stay unread; closing them settles a cancel too.
    fn end_read(&mut self, mut failed: Option<&mut SqlDriverError>, more: bool) {
        if let Some(err) = failed.as_mut().filter(|err| err.step.is_none())
            && !self.client().is_healthy()
        {
            err.step = Some("server");
            err.fix = err.fix.or(Some("unknown"));
        }
        if !more && self.client().is_healthy() {
            self.client().finish_cancel();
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
        if let Some(err) = failed
            && self.in_parts
            && self.gate.state().stopped_at.is_some()
            && err.step.is_none()
            && !err.explained
        {
            *err = stopped_in_parts();
        }
    }

    /// The error of a result with a value that cannot be shown. A write is read to its end, so its
    /// error can say that it finished; any other result is left.
    fn leave_unshown<R: ServerRows<C>>(
        &mut self,
        rows: Option<&mut R>,
        reason: SqlDriverError,
        writes: bool,
    ) -> SqlDriverError {
        let client = self.client();
        if let Some(rows) = rows {
            if writes {
                loop {
                    match rows.next_row(client) {
                        Ok(Some(_)) => {}
                        Ok(None) => break,
                        Err(err) => return err,
                    }
                }
            } else {
                client.set_io_timeout(Some(CLOSE_TIMEOUT));
                rows.close(client);
                client.set_io_timeout(None);
            }
            client.take_value_error();
        }
        if !writes {
            return reason;
        }
        SqlDriverError {
            explained: true,
            ..SqlDriverError::sql(format!(
                "The statement finished, but its result cannot be shown. {}",
                reason.message
            ))
        }
    }
}

impl<C: SocketClient> Drop for SessionLease<C> {
    fn drop(&mut self) {
        let _ = self.gate.leave();
        let client = self.client.take();
        let mut state = self.slot.state();
        state.active_raw = None;
        state.gate = None;
        if let Some(mut client) = client {
            client.watch(None);
            // Left by rows that nobody saw.
            client.take_value_error();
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
        if row.is_ok()
            && let Some(reason) = self.lease.client().take_value_error()
        {
            let rest = matches!(row, Ok(Some(_))).then_some(&mut self.rows);
            row = Err(self.lease.leave_unshown(rest, reason, self.whole));
        }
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

fn stopped_in_parts() -> SqlDriverError {
    SqlDriverError {
        explained: true,
        ..SqlDriverError::connect(
            "server",
            "unknown",
            "The statement was stopped partway, so its changes may or may not be saved. Check the data before you run it again.",
        )
    }
}

fn still_ending() -> SqlDriverError {
    SqlDriverError::sql(
        "The server is still ending a statement that was stopped on this connection, so this statement was not run. Run it again when the server has finished.",
    )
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
            sock.close();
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
            if state.gate.as_ref().is_some_and(|gate| gate.is_overdue()) {
                return Err(still_ending());
            }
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
            in_parts: false,
        };
        if lease.client.is_none() {
            lease.client = Some(sign_in(config, Some(control))?);
        }
        let raw = lease.client().stream().sock().closer();
        let mut state = lease.slot.state();
        state.active_raw = Some(raw);
        state.gate = Some(Arc::clone(&lease.gate));
        drop(state);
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
        lease.in_parts = control.saves_in_parts() && !lease.client().in_transaction();
        let client = lease.client();
        let sock = client.stream().sock().closer();
        control.set_cancel_hook(gate.hook(sock, client.canceller(config), STOP_LIMIT));
        client.watch(Some(Arc::clone(&gate)));
        control.begin_statement()?;
        gate.enter()?;
        let started = Instant::now();
        client.take_value_error();
        let mut outcome = work(client);
        if let Ok(begun) = &mut outcome
            && let Some(reason) = client.take_value_error()
        {
            let rest = match begun {
                Started::Rows { rows, .. } => Some(rows),
                Started::Whole { .. } => None,
            };
            outcome = Err(lease.leave_unshown(rest, reason, control.writes()));
        }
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
    use std::net::{TcpListener, TcpStream};

    use super::*;

    /// What a scripted session does; shared, so a test can look at it from outside.
    #[derive(Default)]
    struct Script {
        /// Whether the server takes a cancel, which then ends the read.
        obeys: bool,
        /// What a cancel reports, when that differs from what the server does.
        asked: Option<Asked>,
        /// Ends a read that ignored its cancel.
        undone: bool,
        /// Connects and then says nothing.
        silent: bool,
        value_error: Option<SqlDriverError>,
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
                if self.script.lock().unwrap().undone {
                    return SqlDriverError::sql("undone by the server");
                }
                if !self.stream.is_idle_alive(|_| true) {
                    self.healthy = false;
                    return SqlDriverError::connect("tcp", "unreachable", "socket closed");
                }
            }
        }
    }

    impl SocketClient for Fake {
        fn open(config: &SocketConfig, sign_in: &Arc<SignIn>) -> Result<Self, SqlDriverError> {
            let mut tcp = sign_in.connect(&config.addrs)?;
            let scripts = SCRIPTS.lock().unwrap();
            let script = &scripts.iter().find(|(p, _)| *p == config.port).unwrap().1;
            let mut seen = script.lock().unwrap();
            seen.connects += 1;
            if let Some(run) = seen.stop_on_connect.take() {
                run.cancel();
            }
            let silent = seen.silent;
            drop(seen);
            if silent {
                tcp.read_exact(&mut [0])
                    .map_err(|err| classify_io_error(&err))?;
            }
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
        fn canceller(&self, _: &SocketConfig) -> Box<dyn FnMut() -> Asked + Send> {
            let (script, cancelled) = (Arc::clone(&self.script), Arc::clone(&self.cancelled));
            Box::new(move || {
                let mut script = script.lock().unwrap();
                script.cancels += 1;
                let obeys = script.obeys;
                let by_deed = if obeys {
                    Asked::Accepted
                } else {
                    Asked::Refused
                };
                let asked = script.asked.unwrap_or(by_deed);
                drop(script);
                if obeys {
                    *cancelled.0.lock().unwrap() = true;
                    cancelled.1.notify_all();
                    // The read may end before the answer about its cancel arrives.
                    thread::sleep(Duration::from_millis(20));
                }
                asked
            })
        }
        fn settle_cancel(&mut self) {
            self.script.lock().unwrap().settled += 1;
        }
        fn take_value_error(&mut self) -> Option<SqlDriverError> {
            self.script.lock().unwrap().value_error.take()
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
            tunnel: None,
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
    fn a_host_key_learned_meanwhile_keeps_the_session_and_its_transaction() {
        use crate::sql_ssh::tests::{MockSshAuth, MockSshServer, config as ssh, other_key};
        let server = MockSshServer::spawn(MockSshAuth::Password("pw".into()));
        let known = server.known_key();
        let (pool, mut config, script) = setup(true);
        for keys in [vec![known.clone()], vec![known, other_key("ssh-rsa")]] {
            config.tunnel = Some(SshTunnel::connect(&ssh(&[(&server, keys)], None)).unwrap());
            pool.run("c", &config, &RunControl::new("c"), |_| whole())
                .unwrap();
            script.lock().unwrap().in_transaction = true;
        }
        assert_eq!(script.lock().unwrap().connects, 1);
    }

    #[test]
    fn a_cancel_that_cannot_reach_the_server_is_not_refused_by_it() {
        for fix in ["unreachable", "ssh-unreachable"] {
            let err = SqlDriverError::connect("tcp", fix, "no answer");
            assert_eq!(Asked::unsent(&err), Asked::Silent);
        }
    }

    #[test]
    fn a_cancel_that_met_another_server_is_tried_again_before_the_session_ends() {
        for (finds_it, connects) in [(true, 1), (false, 2)] {
            let (pool, config, script) = setup(true);
            script.lock().unwrap().obeys = false;
            script.lock().unwrap().asked = Some(Asked::Elsewhere);
            let control = Arc::new(RunControl::new("c"));
            let stop = stop_when_it_hangs(&control, &script);
            thread::scope(|scope| {
                let run = scope
                    .spawn(|| pool.run("c", &config, &control, |c| -> Outcome { Err(c.hang()) }));
                stop.join().unwrap();
                while script.lock().unwrap().cancels == 0 {
                    thread::sleep(Duration::from_millis(2));
                }
                if finds_it {
                    let mut script = script.lock().unwrap();
                    script.obeys = true;
                    script.asked = Some(Asked::Accepted);
                }
                assert!(run.join().unwrap().is_err());
            });
            pool.run("c", &config, &RunControl::new("c"), |_| whole())
                .unwrap();
            assert_eq!(script.lock().unwrap().connects, connects);
        }
    }

    #[test]
    fn a_long_undo_keeps_its_session_and_gives_later_runs_a_reason() {
        for ends in [true, false] {
            let (pool, config, script) = setup(false);
            script.lock().unwrap().asked = Some(Asked::Accepted);
            let control = Arc::new(RunControl::new("c"));
            let stop = stop_when_it_hangs(&control, &script);
            thread::scope(|scope| {
                let run = scope
                    .spawn(|| pool.run("c", &config, &control, |c| -> Outcome { Err(c.hang()) }));
                stop.join().unwrap();
                let waits = pool.run("c", &config, &RunControl::new("c"), |_| whole());
                let reason = waits.err().unwrap().message;
                assert!(reason.contains("still ending"), "{reason}");
                assert!(!run.is_finished());
                script.lock().unwrap().undone = ends;
                assert!(run.join().unwrap().is_err());
            });
            script.lock().unwrap().undone = true;
            pool.run("c", &config, &RunControl::new("c"), |_| whole())
                .unwrap();
            assert_eq!(script.lock().unwrap().connects, if ends { 1 } else { 2 });
        }
    }

    #[test]
    fn a_stopped_procedure_says_that_a_part_may_be_saved() {
        const INSERT: &str = "INSERT INTO t VALUES (1)";
        for (sql, writes, in_transaction, unsure) in [
            ("CALL p()", true, false, true),
            ("CALL p()", true, true, false),
            ("CALL p()", false, false, false),
            (INSERT, true, false, false),
        ] {
            for streamed in [false, true] {
                let (pool, config, script) = setup(true);
                script.lock().unwrap().in_transaction = in_transaction;
                let control = Arc::new(RunControl::new("c"));
                control.set_writes(writes);
                control.describe("mysql", sql);
                let stop = stop_when_it_hangs(&control, &script);
                let run = pool.run("c", &config, &control, |c| {
                    if !streamed {
                        return Err(c.hang());
                    }
                    Ok(Started::Rows {
                        columns: Vec::new(),
                        rows: OneRow(false),
                    })
                });
                let rows = run.and_then(|answer| answer.rows.collect::<Result<Vec<_>, _>>());
                stop.join().unwrap();
                let err = control.failure(rows.unwrap_err());
                assert_eq!(err.cancelled, !unsure, "{sql} {streamed}");
                assert_eq!(err.message.contains("may or may not be saved"), unsure);
            }
        }
    }

    /// Nothing answers in this documentation network, as behind a firewall that drops packets.
    const UNREACHED: &str = "192.0.2.1:1433";

    fn probe(addr: SocketAddr) -> Asked {
        probe_server(&Route::Direct(addr), Duration::from_millis(100), |sock| {
            sock.read_exact(&mut [0])
                .map_err(|err| classify_io_error(&err))
        })
    }

    #[test]
    fn only_a_server_that_takes_a_connection_and_says_nothing_is_silent() {
        let frozen = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = frozen.local_addr().unwrap();
        assert_eq!(probe(addr), Asked::Silent);
        drop(frozen);
        assert_eq!(probe(addr), Asked::Accepted);
        assert_eq!(probe(UNREACHED.parse().unwrap()), Asked::Accepted);
    }

    #[test]
    fn a_wait_for_an_unreached_server_keeps_the_session_and_still_ends() {
        for (limit, kept) in [(60_000, true), (700, false)] {
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            let sock = TcpStream::connect(listener.local_addr().unwrap()).unwrap();
            let mut sock = Socket::new(sock).unwrap();
            let mut peer = listener.accept().unwrap().0;
            let (done, ended) = std::sync::mpsc::channel();
            let waiter = thread::spawn(move || {
                let limit = Duration::from_millis(limit);
                let probe = || probe(UNREACHED.parse().unwrap());
                wait_while_alive(sock.closer(), limit, probe, || {
                    let _ = done.send(sock.read_exact(&mut [0]).is_ok());
                });
            });
            // Long enough for more probes than a silent server gets.
            let early = ended.recv_timeout(Duration::from_secs(3));
            assert_eq!(early.is_err(), kept, "{early:?}");
            if kept {
                peer.write_all(b"x").unwrap();
                assert!(ended.recv().unwrap());
            }
            waiter.join().unwrap();
        }
    }

    #[test]
    fn a_server_that_goes_away_while_it_undoes_a_statement_frees_the_connection() {
        for (later, freed) in [
            (Asked::Silent, true),
            (Asked::Unconfirmed, true),
            (Asked::Refused, false),
            (Asked::Elsewhere, false),
        ] {
            let (pool, config, script) = setup(false);
            script.lock().unwrap().asked = Some(Asked::Accepted);
            let control = Arc::new(RunControl::new("c"));
            let stop = stop_when_it_hangs(&control, &script);
            thread::scope(|scope| {
                let run = scope
                    .spawn(|| pool.run("c", &config, &control, |c| -> Outcome { Err(c.hang()) }));
                stop.join().unwrap();
                while script.lock().unwrap().cancels == 0 {
                    thread::sleep(Duration::from_millis(2));
                }
                script.lock().unwrap().asked = Some(later);
                thread::sleep(STOP_ANSWER + CANCEL_RETRY);
                let cancels = script.lock().unwrap().cancels;
                // Well before the limit for a server that is still at work.
                thread::sleep(Duration::from_secs(1));
                assert_eq!(run.is_finished(), freed, "{later:?}");
                // A procedure can go on after a cancel, so they never stop coming.
                assert!(freed || script.lock().unwrap().cancels > cancels + 2);
                script.lock().unwrap().undone = true;
                assert!(run.join().unwrap().is_err());
            });
            pool.run("c", &config, &RunControl::new("c"), |_| whole())
                .unwrap();
            let connects = script.lock().unwrap().connects;
            assert_eq!(connects, if freed { 2 } else { 1 }, "{later:?}");
        }
    }

    #[test]
    fn a_stop_is_answered_while_the_server_still_undoes_the_statement() {
        for writes in [false, true] {
            let (pool, config, script) = setup(false);
            script.lock().unwrap().asked = Some(Asked::Accepted);
            let manager = crate::sql_engine::SqlRunManager::default();
            let run = manager.register("r", "c");
            let stopper = Arc::clone(&script);
            let work = move |control: &RunControl| {
                let session = pool.run("c", &config, control, |c| -> Outcome { Err(c.hang()) });
                stopper.lock().unwrap().closed_rows = 1;
                session
            };
            let answer = thread::scope(|scope| {
                scope.spawn(|| {
                    while !script.lock().unwrap().hanging {
                        thread::sleep(Duration::from_millis(2));
                    }
                    manager.cancel("r");
                });
                manager.execute_http_run(&run, "mysql", writes, 60_000, work)
            });
            let err = answer.unwrap_err();
            assert!(
                err.message.contains("not finished ending"),
                "{}",
                err.message
            );
            assert_eq!(err.cancelled, !writes);
            assert_eq!(err.message.contains("may or may not"), writes);
            // The run itself still waits for the server.
            assert_eq!(script.lock().unwrap().closed_rows, 0);
            script.lock().unwrap().undone = true;
        }
    }

    #[test]
    fn a_cancel_that_fails_after_the_read_ended_only_ends_a_session_it_could_still_reach() {
        for (asked, connects) in [
            (Asked::Refused, 1),
            (Asked::Silent, 1),
            (Asked::Unconfirmed, 2),
        ] {
            let (pool, config, script) = setup(true);
            script.lock().unwrap().asked = Some(asked);
            let control = Arc::new(RunControl::new("c"));
            let stop = stop_when_it_hangs(&control, &script);
            let run = pool.run("c", &config, &control, |c| -> Outcome { Err(c.hang()) });
            stop.join().unwrap();
            assert!(run.is_err());
            pool.run("c", &config, &RunControl::new("c"), |_| whole())
                .unwrap();
            assert_eq!(script.lock().unwrap().connects, connects, "{asked:?}");
        }
    }

    #[test]
    fn a_stop_ends_a_sign_in_that_waits_for_the_server() {
        let (pool, config, script) = setup(true);
        script.lock().unwrap().silent = true;
        let control = Arc::new(RunControl::new("c"));
        let (stopper, seen) = (Arc::clone(&control), Arc::clone(&script));
        let started = Instant::now();
        let stop = thread::spawn(move || {
            while seen.lock().unwrap().connects == 0 {
                thread::sleep(Duration::from_millis(2));
            }
            stopper.cancel();
        });
        let run = pool.run("c", &config, &control, |_| whole());
        stop.join().unwrap();
        assert!(run.err().unwrap().cancelled);
        assert!(started.elapsed() < Duration::from_secs(3));
    }

    /// A server that sends one byte at a time, so no single read ever times out.
    fn dripping(start: &'static [u8], rest: &'static [u8]) -> SocketConfig {
        let (_, mut config, _) = setup(true);
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        config.addrs = vec![listener.local_addr().unwrap()];
        config.connect_timeout = Duration::from_millis(400);
        config.ssl.mode = "disable".into();
        thread::spawn(move || {
            let mut sock = listener.accept().unwrap().0;
            for byte in start.iter().chain(rest.iter().cycle()) {
                if sock.write_all(&[*byte]).is_err() {
                    return;
                }
                thread::sleep(Duration::from_millis(5));
            }
        });
        config
    }

    #[test]
    fn a_server_that_keeps_talking_cannot_outlast_the_sign_in_deadline() {
        let notice = b"N\0\0\0\x05\0";
        let started = Instant::now();
        let ends = [
            sign_in::<crate::sql_postgres::PgClient>(&dripping(b"", notice), None).err(),
            sign_in::<crate::sql_mysql::MysqlClient>(&dripping(b"\0\0\x7f\0", b"\x0a"), None).err(),
            sign_in::<crate::sql_mssql::MssqlClient>(
                &dripping(b"\x04\x01\x7f\0\0\0\0\0", b"\0"),
                None,
            )
            .err(),
        ];
        for err in ends {
            let err = err.unwrap();
            assert!(err.timed_out, "{err:?}");
        }
        assert!(started.elapsed() < Duration::from_secs(4));
    }

    #[test]
    fn one_silent_address_leaves_time_for_the_next() {
        let (_, config, _) = setup(true);
        // Nothing answers in these documentation networks.
        let mut addrs: Vec<SocketAddr> = vec!["192.0.2.1:5432".parse().unwrap()];
        addrs.push(config.addrs[0]);
        let connected = SignIn::new(Duration::from_millis(1_000)).connect(&addrs);
        assert_eq!(connected.unwrap().peer_addr().unwrap(), config.addrs[0]);

        let started = Instant::now();
        let silent = ["192.0.2.1:1", "198.51.100.1:1", "203.0.113.1:1"];
        let addrs: Vec<SocketAddr> = silent.iter().map(|a| a.parse().unwrap()).collect();
        let err = SignIn::new(Duration::from_millis(250)).connect(&addrs);
        assert_eq!(err.err().unwrap().step, Some("tcp"));
        assert!(started.elapsed() < Duration::from_millis(900));
    }

    #[test]
    fn a_value_that_cannot_be_shown_gives_its_reason_and_keeps_the_session() {
        for writes in [false, true] {
            let (pool, config, script) = setup(true);
            let control = RunControl::new("c");
            control.set_writes(writes);
            script.lock().unwrap().value_error = None;
            let mut started = pool
                .run("c", &config, &control, |_| {
                    Ok(Started::Rows {
                        columns: Vec::new(),
                        rows: Written(0),
                    })
                })
                .unwrap();
            script.lock().unwrap().value_error = Some(SqlDriverError::sql("too large"));
            let err = control.failure(started.rows.next().unwrap().unwrap_err());
            assert!(err.message.contains("too large"), "{}", err.message);
            assert_eq!(err.message.contains("The statement finished"), writes);
            assert!(started.rows.next().is_none());
            drop(started);
            pool.run("c", &config, &RunControl::new("c"), |_| whole())
                .unwrap();
            assert_eq!(script.lock().unwrap().connects, 1);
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

    /// Rows that never end; a page of them takes a moment.
    struct Endless(usize);

    impl ServerRows<Fake> for Endless {
        fn next_row(&mut self, client: &mut Fake) -> Result<Option<Value>, SqlDriverError> {
            client.script.lock().unwrap().hanging = true;
            self.0 += 1;
            if self.0.is_multiple_of(1_000) {
                thread::sleep(Duration::from_millis(15));
            }
            Ok(Some(json!({ "n": 1 })))
        }
        fn close(&mut self, client: &mut Fake) {
            client.script.lock().unwrap().closed_rows += 1;
        }
    }

    #[test]
    fn a_waiting_run_ends_an_idle_open_result_but_not_a_page_being_read() {
        let (pool, config, script) = setup(true);
        let pool = Arc::new(pool);
        let manager = crate::sql_engine::SqlRunManager::default();
        let select = |id: &str| {
            let run = manager.register(id, "c");
            let (pool, config) = (Arc::clone(&pool), config.clone());
            manager.execute_http_run(&run, "postgres", false, 5_000, move |control| {
                pool.run("c", &config, control, |_| {
                    Ok(Started::Rows {
                        columns: vec![json!({ "name": "n", "type": "INTEGER" })],
                        rows: Endless(0),
                    })
                })
            })
        };
        let reading = || {
            script.lock().unwrap().hanging = false;
            while !script.lock().unwrap().hanging {
                thread::sleep(Duration::from_millis(1));
            }
        };
        thread::scope(|scope| {
            // The second run starts while the first one still reads its first page.
            let first = scope.spawn(|| select("a"));
            reading();
            let second = select("b");
            assert_eq!(first.join().unwrap().unwrap()["hasMore"], true);
            assert_eq!(second.unwrap()["hasMore"], true);
            assert_eq!(script.lock().unwrap().closed_rows, 1);

            // The third one starts while a page of the second is on its way.
            let page = scope.spawn(|| manager.fetch("b", 5_000, 1_000_000));
            reading();
            assert_eq!(select("d").unwrap()["hasMore"], true);
            let page = page.join().unwrap();
            assert_eq!(page["rows"].as_array().unwrap().len(), 5_000);
            assert_eq!(script.lock().unwrap().closed_rows, 2);
            assert_eq!(script.lock().unwrap().cancels, 0);
        });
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
        let mut client = SocketStream::Plain(
            Socket::new(TcpStream::connect(listener.local_addr().unwrap()).unwrap()).unwrap(),
        );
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
