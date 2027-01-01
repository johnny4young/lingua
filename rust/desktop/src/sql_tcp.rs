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

const WAKE: Duration = Duration::from_millis(50);
const WRITE_RETRY: Duration = Duration::from_millis(5);
/// A network that drops the connection without a word is noticed after about three minutes.
const KEEPALIVE: (Duration, Duration, u32) = (Duration::from_mins(1), Duration::from_secs(15), 8);

pub(crate) struct Socket {
    tcp: TcpStream,
    closer: SocketCloser,
    read_limit: Cell<Option<Duration>>,
    write_limit: Cell<Option<Duration>>,
}

/// Ends whatever the socket is doing, from any thread.
#[derive(Clone)]
pub(crate) struct SocketCloser(Arc<(TcpStream, AtomicBool)>);

impl SocketCloser {
    pub(crate) fn close(&self) {
        self.0.1.store(true, Ordering::SeqCst);
        let _ = self.0.0.shutdown(Shutdown::Both);
    }

    fn check(&self) -> io::Result<()> {
        if self.0.1.load(Ordering::SeqCst) {
            return Err(io::ErrorKind::ConnectionAborted.into());
        }
        Ok(())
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
        let closer = SocketCloser(Arc::new((tcp.try_clone()?, AtomicBool::new(false))));
        Ok(Self {
            tcp,
            closer,
            read_limit: Cell::new(None),
            write_limit: Cell::new(None),
        })
    }

    /// The same connection, with the same closer.
    pub(crate) fn try_clone(&self) -> io::Result<Self> {
        Ok(Self {
            tcp: self.tcp.try_clone()?,
            closer: self.closer.clone(),
            read_limit: self.read_limit.clone(),
            write_limit: self.write_limit.clone(),
        })
    }

    pub(crate) fn closer(&self) -> SocketCloser {
        self.closer.clone()
    }

    pub(crate) fn peer_addr(&self) -> io::Result<SocketAddr> {
        self.tcp.peer_addr()
    }

    /// How long one read or write may wait for the other side.
    pub(crate) fn set_timeout(&self, limit: Option<Duration>) {
        self.write_limit.set(limit);
        self.set_read_timeout(limit);
    }

    pub(crate) fn set_read_timeout(&self, limit: Option<Duration>) {
        self.read_limit.set(limit);
        let wake = limit.map_or(WAKE, |t| t.clamp(Duration::from_millis(1), WAKE));
        let _ = self.tcp.set_read_timeout(Some(wake));
    }

    /// Calls `look` on the bare socket, whose reads then return at once.
    pub(crate) fn without_waiting<T>(&self, look: impl FnOnce(&TcpStream) -> T) -> io::Result<T> {
        self.tcp.set_nonblocking(true)?;
        let seen = look(&self.tcp);
        self.tcp.set_nonblocking(false)?;
        Ok(seen)
    }

    /// Fails once the socket was closed or the time of this call is over.
    fn check(&self, started: Instant, limit: Option<Duration>) -> io::Result<()> {
        self.closer.check()?;
        if limit.is_some_and(|limit| started.elapsed() >= limit) {
            return Err(io::ErrorKind::TimedOut.into());
        }
        Ok(())
    }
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
        loop {
            // Only looks, so a wait that ends early cannot lose a byte.
            match self.tcp.peek(&mut [0]) {
                Ok(_) => return self.tcp.read(buf),
                Err(err) if is_wait(&err) => self.check(started, self.read_limit.get())?,
                Err(err) => return Err(err),
            }
        }
    }
}

impl Write for Socket {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        let started = Instant::now();
        self.closer.check()?;
        // A write that times out may have sent a part without saying so; one that never waits tells.
        self.without_waiting(|mut tcp| {
            loop {
                match tcp.write(buf) {
                    Err(err) if is_wait(&err) => {
                        self.check(started, self.write_limit.get())?;
                        thread::sleep(WRITE_RETRY);
                    }
                    written => return written,
                }
            }
        })?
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
        assert!(SockRef::from(&socket.tcp).keepalive().unwrap());
    }
}
