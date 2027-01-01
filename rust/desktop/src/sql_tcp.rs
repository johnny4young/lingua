//! The TCP socket of a database session, which another thread can close at any time. Windows does
//! not wake a read when its socket is shut down, so nothing here waits for long in one call.

use std::cell::Cell;
use std::io::{self, Read, Write};
use std::net::{Shutdown, SocketAddr, TcpStream};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::thread;
use std::time::{Duration, Instant};

use socket2::{SockRef, TcpKeepalive};

use crate::sql_ssh::TunnelStream;

const WAKE: Duration = Duration::from_millis(50);
const WRITE_RETRY: Duration = Duration::from_millis(5);
/// A network that drops the connection without a word is noticed after about three minutes.
const KEEPALIVE: (Duration, Duration, u32) = (Duration::from_mins(1), Duration::from_secs(15), 8);

enum SocketBackend {
    Tcp(TcpStream),
    Tunnel(TunnelStream),
}

pub(crate) struct Socket {
    backend: SocketBackend,
    closer: SocketCloser,
    read_limit: Cell<Option<Duration>>,
    write_limit: Cell<Option<Duration>>,
}

#[derive(Clone)]
enum SocketCloserBackend {
    Tcp(Arc<(TcpStream, AtomicBool)>),
    Tunnel(TunnelStream),
}

/// Ends whatever the socket is doing, from any thread.
#[derive(Clone)]
pub(crate) struct SocketCloser(SocketCloserBackend);

impl SocketCloser {
    pub(crate) fn close(&self) {
        match &self.0 {
            SocketCloserBackend::Tcp(inner) => {
                inner.1.store(true, Ordering::SeqCst);
                let _ = inner.0.shutdown(Shutdown::Both);
            }
            SocketCloserBackend::Tunnel(tunnel) => tunnel.close(),
        }
    }

    fn check(&self) -> io::Result<()> {
        let closed = match &self.0 {
            SocketCloserBackend::Tcp(inner) => inner.1.load(Ordering::SeqCst),
            SocketCloserBackend::Tunnel(tunnel) => tunnel.is_closed(),
        };
        if closed {
            return Err(io::ErrorKind::ConnectionAborted.into());
        }
        Ok(())
    }
}

struct NonBlockingTunnelRead<'a>(&'a TunnelStream);

impl Read for NonBlockingTunnelRead<'_> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        self.0.read_nonblocking(buf)
    }
}

impl Socket {
    pub(crate) fn new(tcp: TcpStream) -> io::Result<Self> {
        let _ = tcp.set_nodelay(true);
        let (idle, interval, retries) = KEEPALIVE;
        let keepalive = TcpKeepalive::new()
            .with_time(idle)
            .with_interval(interval)
            .with_retries(retries);
        let _ = SockRef::from(&tcp).set_tcp_keepalive(&keepalive);
        tcp.set_read_timeout(Some(WAKE))?;
        let closer = SocketCloser(SocketCloserBackend::Tcp(Arc::new((
            tcp.try_clone()?,
            AtomicBool::new(false),
        ))));
        Ok(Self {
            backend: SocketBackend::Tcp(tcp),
            closer,
            read_limit: Cell::new(None),
            write_limit: Cell::new(None),
        })
    }

    pub(crate) fn from_tunnel(tunnel: TunnelStream) -> Self {
        let closer = SocketCloser(SocketCloserBackend::Tunnel(tunnel.clone()));
        Self {
            backend: SocketBackend::Tunnel(tunnel),
            closer,
            read_limit: Cell::new(None),
            write_limit: Cell::new(None),
        }
    }

    /// The same connection, with the same closer.
    pub(crate) fn try_clone(&self) -> io::Result<Self> {
        let backend = match &self.backend {
            SocketBackend::Tcp(tcp) => SocketBackend::Tcp(tcp.try_clone()?),
            SocketBackend::Tunnel(tunnel) => SocketBackend::Tunnel(tunnel.clone()),
        };
        Ok(Self {
            backend,
            closer: self.closer.clone(),
            read_limit: self.read_limit.clone(),
            write_limit: self.write_limit.clone(),
        })
    }

    pub(crate) fn closer(&self) -> SocketCloser {
        self.closer.clone()
    }

    pub(crate) fn peer_addr(&self) -> io::Result<SocketAddr> {
        match &self.backend {
            SocketBackend::Tcp(tcp) => tcp.peer_addr(),
            SocketBackend::Tunnel(_) => Err(io::ErrorKind::NotConnected.into()),
        }
    }

    /// How long one read or write may wait for the other side.
    pub(crate) fn set_timeout(&self, limit: Option<Duration>) {
        self.write_limit.set(limit);
        self.set_read_timeout(limit);
    }

    pub(crate) fn set_read_timeout(&self, limit: Option<Duration>) {
        self.read_limit.set(limit);
        if let SocketBackend::Tcp(ref tcp) = self.backend {
            let wake = limit.map_or(WAKE, |t| t.clamp(Duration::from_millis(1), WAKE));
            let _ = tcp.set_read_timeout(Some(wake));
        }
    }

    /// Non-blocking peek of the first unread byte; `WouldBlock` when idle and alive.
    pub(crate) fn peek_nonblocking(&self) -> io::Result<Option<u8>> {
        match &self.backend {
            SocketBackend::Tcp(tcp) => {
                tcp.set_nonblocking(true)?;
                let mut first = [0u8; 1];
                let seen = match tcp.peek(&mut first) {
                    Ok(0) => Ok(None),
                    Ok(_) => Ok(Some(first[0])),
                    Err(err) => Err(err),
                };
                tcp.set_nonblocking(false)?;
                seen
            }
            SocketBackend::Tunnel(tunnel) => tunnel.peek_nonblocking(),
        }
    }

    /// Calls `look` with a non-blocking reader over the underlying transport.
    pub(crate) fn without_waiting_read<T>(
        &self,
        look: impl FnOnce(&mut dyn Read) -> T,
    ) -> io::Result<T> {
        match &self.backend {
            SocketBackend::Tcp(tcp) => {
                tcp.set_nonblocking(true)?;
                let mut reader = tcp;
                let seen = look(&mut reader);
                tcp.set_nonblocking(false)?;
                Ok(seen)
            }
            SocketBackend::Tunnel(tunnel) => {
                let mut reader = NonBlockingTunnelRead(tunnel);
                Ok(look(&mut reader))
            }
        }
    }
}

fn check_deadline(
    closer: &SocketCloser,
    started: Instant,
    limit: Option<Duration>,
) -> io::Result<()> {
    closer.check()?;
    if limit.is_some_and(|limit| started.elapsed() >= limit) {
        return Err(io::ErrorKind::TimedOut.into());
    }
    Ok(())
}

fn is_wait(err: &io::Error) -> bool {
    // A read that timed out is WouldBlock on Unix and TimedOut on Windows.
    matches!(
        err.kind(),
        io::ErrorKind::WouldBlock | io::ErrorKind::TimedOut | io::ErrorKind::Interrupted
    )
}

impl Read for Socket {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        let started = Instant::now();
        self.closer.check()?;
        let limit = self.read_limit.get();
        let closer = &self.closer;
        match &mut self.backend {
            SocketBackend::Tcp(tcp) => loop {
                // Only looks, so a wait that ends early cannot lose a byte.
                match tcp.peek(&mut [0]) {
                    Ok(_) => return tcp.read(buf),
                    Err(err) if is_wait(&err) => check_deadline(closer, started, limit)?,
                    Err(err) => return Err(err),
                }
            },
            SocketBackend::Tunnel(tunnel) => tunnel.read_with_timeout(buf, limit),
        }
    }
}

impl Write for Socket {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        let started = Instant::now();
        self.closer.check()?;
        let limit = self.write_limit.get();
        let closer = &self.closer;
        match &mut self.backend {
            SocketBackend::Tcp(tcp) => {
                // A write that times out may have sent a part without saying so; one that never waits tells.
                tcp.set_nonblocking(true)?;
                let mut writer = &*tcp;
                let res = loop {
                    match writer.write(buf) {
                        Err(err) if is_wait(&err) => {
                            if let Err(check_err) = check_deadline(closer, started, limit) {
                                break Err(check_err);
                            }
                            thread::sleep(WRITE_RETRY);
                        }
                        written => break written,
                    }
                };
                tcp.set_nonblocking(false)?;
                res
            }
            SocketBackend::Tunnel(tunnel) => tunnel.write_with_timeout(buf, limit),
        }
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use std::net::TcpListener;
    use std::sync::mpsc;

    use super::*;

    fn pair() -> (Socket, TcpStream) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let tcp = TcpStream::connect(listener.local_addr().unwrap()).unwrap();
        (Socket::new(tcp).unwrap(), listener.accept().unwrap().0)
    }

    /// Runs `wait` on another thread and returns how it ended after `act`.
    fn ended_by<T: Send + 'static>(
        act: impl FnOnce(),
        wait: impl FnOnce() -> T + Send + 'static,
    ) -> T {
        let (done, seen) = mpsc::channel();
        thread::spawn(move || done.send(wait()));
        thread::sleep(Duration::from_millis(150));
        act();
        seen.recv_timeout(Duration::from_secs(2)).unwrap()
    }

    #[test]
    fn closing_it_ends_a_read_and_a_write_that_wait_without_a_limit() {
        let (mut socket, _peer) = pair();
        let closer = socket.closer();
        let read = ended_by(|| closer.close(), move || socket.read(&mut [0; 8]));
        assert!(!matches!(read, Ok(1..)));

        // The peer reads nothing, so the buffers fill up. Windows takes one write whole.
        let (mut socket, _peer) = pair();
        let closer = socket.closer();
        let part = vec![0; 1024 * 1024];
        let failed = ended_by(
            || closer.close(),
            move || loop {
                if let Err(err) = socket.write(&part) {
                    return err;
                }
            },
        );
        assert!(!is_wait(&failed));
    }

    #[test]
    fn a_wait_ends_after_its_limit() {
        let (mut socket, peer) = pair();
        let limit = Duration::from_millis(120);
        socket.set_timeout(Some(limit));
        let started = Instant::now();
        let waited = socket.read(&mut [0; 8]).unwrap_err().kind();
        let took = started.elapsed();
        assert_eq!(waited, io::ErrorKind::TimedOut);
        // How late it is depends on the system.
        assert!(took >= limit && took < Duration::from_secs(3), "{took:?}");
        drop(peer);
        assert_eq!(socket.read(&mut [0; 8]).unwrap(), 0);
    }

    #[test]
    fn a_wait_that_ends_loses_no_byte() {
        let (mut socket, mut peer) = pair();
        socket.set_timeout(Some(Duration::from_millis(20)));
        let sent: Vec<u8> = (0..30_000_u32).map(|n| (n / 7) as u8).collect();
        let bytes = sent.clone();
        let (timed_out, go_on) = mpsc::channel();
        let sender = thread::spawn(move || {
            for part in bytes.chunks(5_000) {
                // Only after a wait, however long this system makes one last.
                go_on.recv_timeout(Duration::from_secs(10)).unwrap();
                for piece in part.chunks(997) {
                    peer.write_all(piece).unwrap();
                    thread::sleep(Duration::from_millis(7));
                }
            }
            peer
        });
        let (mut got, mut asked) = (Vec::new(), 0);
        while got.len() < sent.len() {
            let mut piece = [0; 300];
            match socket.read(&mut piece) {
                Ok(0) => break,
                Ok(n) => got.extend_from_slice(&piece[..n]),
                Err(err) => {
                    assert_eq!(err.kind(), io::ErrorKind::TimedOut);
                    if got.len() == asked {
                        asked += 5_000;
                        timed_out.send(()).unwrap();
                    }
                }
            }
        }
        sender.join().unwrap();
        let differs = got.iter().zip(&sent).position(|(a, b)| a != b);
        assert_eq!((got.len(), differs), (sent.len(), None));
    }

    #[test]
    fn a_large_write_to_a_slow_reader_arrives_whole() {
        let (mut socket, mut peer) = pair();
        let sent: Vec<u8> = (0..6_000_000_u32).map(|n| (n >> 7) as u8).collect();
        let bytes = sent.clone();
        let writer = thread::spawn(move || socket.write_all(&bytes));
        let mut got = Vec::new();
        let mut part = vec![0; 250_000];
        while got.len() < sent.len() {
            thread::sleep(Duration::from_millis(3));
            let n = peer.read(&mut part).unwrap();
            got.extend_from_slice(&part[..n]);
        }
        writer.join().unwrap().unwrap();
        assert!(got == sent);
    }

    #[test]
    fn it_notices_a_network_that_drops_the_connection() {
        let (socket, _peer) = pair();
        match &socket.backend {
            SocketBackend::Tcp(tcp) => assert!(SockRef::from(tcp).keepalive().unwrap()),
            SocketBackend::Tunnel(_) => panic!("expected TCP socket"),
        }
    }
}
