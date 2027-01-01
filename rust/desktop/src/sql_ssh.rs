//! Native in-memory SSH tunnels for `rust/desktop` SQL connections.
//!
//! Uses `russh` (pure Rust, Apache-2.0) to open multi-hop jump chains (`jumps` + bastion)
//! with OpenSSH `known_hosts` + `sql-ssh-host-keys.json` verification and password,
//! private-key (with optional passphrase), or SSH-agent authentication. Forwarded
//! `direct-tcpip` channels stay entirely in memory as `TunnelStream` objects—no local
//! TCP port is ever opened for another process to reach.

use std::collections::{HashMap, VecDeque};
#[cfg(unix)]
use std::env;
use std::fs;
use std::io::{self, Read, Write};
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, LazyLock, Mutex};
use std::time::{Duration, Instant};

use russh::client::{self, AuthResult, Handle};
use russh::keys::{
    HashAlg, PrivateKeyWithHashAlg, PublicKeyOrCertificate, decode_secret_key, ssh_key,
};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream as TokioTcpStream;
use tokio::runtime::{Builder as RuntimeBuilder, Runtime};
use tokio::sync::{Notify, mpsc};
use tokio::time::timeout as tokio_timeout;

use crate::fs_ops::base64_encode;
use crate::fs_permissions::{
    BlockedPathFamily, FsSandbox, normalize_lexical_path, real_path_or_ancestor, user_home_dir,
    without_macos_temp_firmlink,
};
use crate::ipc::write_private_file_atomic;
use crate::sql_engine::SqlDriverError;
use crate::sql_postgres::hex_lower;

const HOST_KEYS_FILE: &str = "sql-ssh-host-keys.json";
const MAX_KNOWN_HOSTS_BYTES: usize = 4 * 1024 * 1024;
const MAX_KEY_BYTES: usize = 64 * 1024;
const READY_TIMEOUT: Duration = Duration::from_secs(15);
const KEEPALIVE_INTERVAL: Duration = Duration::from_secs(15);
const TUNNEL_READ_HIGH_WATER: usize = 256 * 1024;
const TUNNEL_WRITE_QUEUE: usize = 64;
const MAX_PENDING_KEYS: usize = 128;

static SSH_RUNTIME: LazyLock<Arc<Runtime>> = LazyLock::new(|| {
    Arc::new(
        RuntimeBuilder::new_multi_thread()
            .worker_threads(2)
            .thread_name("lingua-ssh")
            .enable_all()
            .build()
            .expect("build tokio runtime for SSH tunnels"),
    )
});

// -------------------------------------------------- Host keys & known_hosts

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SshHostKeyInfo {
    pub host: String,
    pub port: u16,
    pub fingerprint: String,
    pub key_type: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct KnownHostKey {
    pub key_type: String,
    pub fingerprint: String,
    pub revoked: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HostKeyVerdict {
    Trusted,
    Unknown,
    Changed,
    Revoked,
}

/// The host token `known_hosts` uses: bare hostname on port 22, `[host]:port` otherwise.
pub fn known_host_token(host: &str, port: u16) -> String {
    let lower = host.trim().to_ascii_lowercase();
    if port == 22 {
        lower
    } else {
        format!("[{lower}]:{port}")
    }
}

/// `SHA256:` + unpadded base64 SHA-256 digest of the SSH wire-format public key.
pub fn ssh_fingerprint(key_blob: &[u8]) -> String {
    let digest = Sha256::digest(key_blob);
    let b64 = base64_encode(&digest);
    format!("SHA256:{}", b64.trim_end_matches('='))
}

/// Algorithm name at the start of an SSH wire-format public key blob.
pub fn ssh_key_type(key_blob: &[u8]) -> Option<String> {
    if key_blob.len() < 4 {
        return None;
    }
    let len = u32::from_be_bytes([key_blob[0], key_blob[1], key_blob[2], key_blob[3]]) as usize;
    if len == 0 || len > 64 || key_blob.len() < 4 + len {
        return None;
    }
    std::str::from_utf8(&key_blob[4..4 + len])
        .ok()
        .map(str::to_string)
}

fn is_valid_fingerprint(fp: &str) -> bool {
    let Some(rest) = fp.strip_prefix("SHA256:") else {
        return false;
    };
    rest.len() == 43
        && rest
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'+' || b == b'/')
}

fn is_valid_key_type(ty: &str) -> bool {
    (3..=64).contains(&ty.len())
        && ty.bytes().all(|b| {
            b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'@' | b'.' | b'-')
        })
}

fn glob_matches(pattern: &str, text: &str) -> bool {
    let p: Vec<char> = pattern.to_ascii_lowercase().chars().collect();
    let t: Vec<char> = text.to_ascii_lowercase().chars().collect();
    let (mut pi, mut ti) = (0usize, 0usize);
    let (mut star_p, mut star_t) = (None, 0usize);
    while ti < t.len() {
        if pi < p.len() && (p[pi] == '?' || p[pi] == t[ti]) {
            pi += 1;
            ti += 1;
        } else if pi < p.len() && p[pi] == '*' {
            star_p = Some(pi);
            pi += 1;
            star_t = ti;
        } else if let Some(sp) = star_p {
            pi = sp + 1;
            star_t += 1;
            ti = star_t;
        } else {
            return false;
        }
    }
    while pi < p.len() && p[pi] == '*' {
        pi += 1;
    }
    pi == p.len()
}

fn hmac_sha1(key: &[u8], data: &[u8]) -> [u8; 20] {
    let mut k_block = [0u8; 64];
    if key.len() > 64 {
        let h = crate::sql_mysql::sha1_digest(key);
        k_block[..20].copy_from_slice(&h);
    } else {
        k_block[..key.len()].copy_from_slice(key);
    }
    let mut ipad = [0x36u8; 64];
    let mut opad = [0x5cu8; 64];
    for i in 0..64 {
        ipad[i] ^= k_block[i];
        opad[i] ^= k_block[i];
    }
    let mut inner_in = Vec::with_capacity(64 + data.len());
    inner_in.extend_from_slice(&ipad);
    inner_in.extend_from_slice(data);
    let inner_hash = crate::sql_mysql::sha1_digest(&inner_in);

    let mut outer_in = Vec::with_capacity(84);
    outer_in.extend_from_slice(&opad);
    outer_in.extend_from_slice(&inner_hash);
    crate::sql_mysql::sha1_digest(&outer_in)
}

fn hashed_known_host_match(pattern: &str, token: &str) -> bool {
    let mut parts = pattern.split('|');
    if parts.next() != Some("") || parts.next() != Some("1") {
        return false;
    }
    let (Some(salt_b64), Some(hash_b64)) = (parts.next(), parts.next()) else {
        return false;
    };
    let (Some(salt), Some(expected)) = (base64_decode(salt_b64), base64_decode(hash_b64)) else {
        return false;
    };
    hmac_sha1(&salt, token.as_bytes()).as_slice() == expected.as_slice()
}

fn matches_known_host_patterns(patterns: &str, token: &str) -> bool {
    let mut matched = false;
    for raw in patterns.split(',') {
        let (negated, pat) = match raw.strip_prefix('!') {
            Some(rest) => (true, rest),
            None => (false, raw),
        };
        let hit = if pat.starts_with('|') {
            hashed_known_host_match(pat, token)
        } else {
            glob_matches(pat, token)
        };
        if hit && negated {
            return false;
        }
        if hit {
            matched = true;
        }
    }
    matched
}

/// Parses OpenSSH `known_hosts` text for every key matching `host:port`.
pub fn known_host_keys(text: &str, host: &str, port: u16) -> Vec<KnownHostKey> {
    let token = known_host_token(host, port);
    let mut out = Vec::new();
    for line in text.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        let mut fields = trimmed.split_whitespace();
        let Some(first) = fields.next() else {
            continue;
        };
        let (marker, patterns) = if first.starts_with('@') {
            let Some(next) = fields.next() else {
                continue;
            };
            (Some(first), next)
        } else {
            (None, first)
        };
        if marker == Some("@cert-authority") {
            continue;
        }
        let (Some(ty), Some(encoded)) = (fields.next(), fields.next()) else {
            continue;
        };
        if !matches_known_host_patterns(patterns, &token) {
            continue;
        }
        let Some(blob) = base64_decode(encoded) else {
            continue;
        };
        if ssh_key_type(&blob).as_deref() != Some(ty) {
            continue;
        }
        out.push(KnownHostKey {
            key_type: ty.to_string(),
            fingerprint: ssh_fingerprint(&blob),
            revoked: marker == Some("@revoked"),
        });
    }
    out
}

pub fn judge_host_key(known: &[KnownHostKey], fingerprint: &str) -> HostKeyVerdict {
    if known
        .iter()
        .any(|k| k.revoked && k.fingerprint == fingerprint)
    {
        return HostKeyVerdict::Revoked;
    }
    if known
        .iter()
        .any(|k| !k.revoked && k.fingerprint == fingerprint)
    {
        return HostKeyVerdict::Trusted;
    }
    if known.iter().any(|k| !k.revoked) {
        HostKeyVerdict::Changed
    } else {
        HostKeyVerdict::Unknown
    }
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

// ------------------------------------------- Host key store & key-path guard

/// Persists SSH host keys trusted inside Lingua (`sql-ssh-host-keys.json`, mode `0o600`),
/// tracks pending unknown keys from the last failed hop, and validates `~/.ssh` key files.
pub struct SshTargetStore {
    store_path: PathBuf,
    home_dir: PathBuf,
    sandbox: Arc<FsSandbox>,
    lock: Mutex<()>,
    pending: Mutex<HashMap<String, KnownHostKey>>,
}

impl SshTargetStore {
    pub fn new(user_data_dir: &Path, sandbox: Arc<FsSandbox>) -> Self {
        Self::with_home(user_data_dir, user_home_dir(), sandbox)
    }

    pub fn with_home(user_data_dir: &Path, home_dir: PathBuf, sandbox: Arc<FsSandbox>) -> Self {
        Self {
            store_path: user_data_dir.join(HOST_KEYS_FILE),
            home_dir,
            sandbox,
            lock: Mutex::new(()),
            pending: Mutex::new(HashMap::new()),
        }
    }

    fn read_stored(&self) -> HashMap<String, Vec<KnownHostKey>> {
        let mut map = HashMap::new();
        let Ok(raw) = fs::read_to_string(&self.store_path) else {
            return map;
        };
        let Ok(val) = serde_json::from_str::<Value>(&raw) else {
            return map;
        };
        let Some(keys_obj) = val.get("keys").and_then(Value::as_object) else {
            return map;
        };
        for (token, list) in keys_obj {
            let Some(arr) = list.as_array() else { continue };
            let valid: Vec<KnownHostKey> = arr
                .iter()
                .filter_map(|item| {
                    let ty = item.get("type")?.as_str()?;
                    let fp = item.get("fingerprint")?.as_str()?;
                    if is_valid_key_type(ty) && is_valid_fingerprint(fp) {
                        Some(KnownHostKey {
                            key_type: ty.to_string(),
                            fingerprint: fp.to_string(),
                            revoked: false,
                        })
                    } else {
                        None
                    }
                })
                .collect();
            if !valid.is_empty() {
                map.insert(token.clone(), valid);
            }
        }
        map
    }

    fn persist_stored(&self, map: &HashMap<String, Vec<KnownHostKey>>) -> io::Result<()> {
        let mut obj = serde_json::Map::new();
        for (token, list) in map {
            let arr: Vec<Value> = list
                .iter()
                .map(|k| json!({ "type": k.key_type, "fingerprint": k.fingerprint }))
                .collect();
            obj.insert(token.clone(), Value::Array(arr));
        }
        let body = serde_json::to_string_pretty(&json!({ "version": 1, "keys": obj }))
            .map_err(io::Error::other)?;
        write_private_file_atomic(&self.store_path, format!("{body}\n").as_bytes())
            .map_err(io::Error::other)
    }

    fn known_hosts_text(&self) -> Option<String> {
        let p = self.home_dir.join(".ssh").join("known_hosts");
        let meta = fs::metadata(&p).ok()?;
        if !meta.is_file() || meta.len() > MAX_KNOWN_HOSTS_BYTES as u64 {
            return None;
        }
        fs::read_to_string(p).ok()
    }

    pub fn known_keys(&self, host: &str, port: u16) -> Vec<KnownHostKey> {
        let mut out = self
            .known_hosts_text()
            .map(|text| known_host_keys(&text, host, port))
            .unwrap_or_default();
        let token = known_host_token(host, port);
        let _guard = self.lock.lock().expect("ssh host-key store mutex");
        if let Some(stored) = self.read_stored().remove(&token) {
            out.extend(stored);
        }
        out
    }

    pub fn remember(&self, info: &SshHostKeyInfo) {
        if !is_valid_key_type(&info.key_type) || !is_valid_fingerprint(&info.fingerprint) {
            return;
        }
        let token = known_host_token(&info.host, info.port);
        let mut pending = self.pending.lock().expect("ssh pending keys mutex");
        if pending.len() >= MAX_PENDING_KEYS
            && !pending.contains_key(&token)
            && let Some(first) = pending.keys().next().cloned()
        {
            pending.remove(&first);
        }
        pending.insert(
            token,
            KnownHostKey {
                key_type: info.key_type.clone(),
                fingerprint: info.fingerprint.clone(),
                revoked: false,
            },
        );
    }

    /// Trusts a host key previously presented by a failed SSH hop, refusing changed/revoked keys.
    pub fn trust(&self, host: &str, port: u16, fingerprint: &str) -> bool {
        let token = known_host_token(host, port);
        let key = {
            let mut pending = self.pending.lock().expect("ssh pending keys mutex");
            match pending.get(&token) {
                Some(k) if k.fingerprint == fingerprint => pending.remove(&token),
                _ => None,
            }
        };
        let Some(key) = key else {
            return false;
        };
        if !is_valid_key_type(&key.key_type) || !is_valid_fingerprint(&key.fingerprint) {
            return false;
        }
        if judge_host_key(&self.known_keys(host, port), &key.fingerprint) != HostKeyVerdict::Unknown
        {
            return false;
        }
        let _guard = self.lock.lock().expect("ssh host-key store mutex");
        let mut stored = self.read_stored();
        let entry = stored.entry(token).or_default();
        entry.retain(|k| k.key_type != key.key_type);
        entry.push(key);
        self.persist_stored(&stored).is_ok()
    }

    /// Reads an SSH private key file, permitting `~/.ssh` (the one credentials exception)
    /// while refusing every other protected folder and files larger than 64 KiB.
    pub fn read_private_key(&self, key_path: &str) -> Result<String, SqlDriverError> {
        let path = Path::new(key_path);
        if self.is_ssh_key_path_blocked(path) {
            return Err(SqlDriverError::connect(
                "ssh",
                "ssh-key",
                "The key file is in a protected folder Lingua does not open.",
            ));
        }
        let meta = fs::metadata(path).map_err(|_| {
            SqlDriverError::connect("ssh", "ssh-key", "The key file cannot be read.")
        })?;
        if !meta.is_file() || meta.len() > MAX_KEY_BYTES as u64 {
            return Err(SqlDriverError::connect(
                "ssh",
                "ssh-key",
                "The key file cannot be read or exceeds 64 KiB.",
            ));
        }
        fs::read_to_string(path)
            .map_err(|_| SqlDriverError::connect("ssh", "ssh-key", "The key file cannot be read."))
    }

    pub fn is_ssh_key_path_blocked(&self, file: &Path) -> bool {
        let norm = normalize_lexical_path(file);
        let real = real_path_or_ancestor(file).map(|p| without_macos_temp_firmlink(&p));
        let is_in_ssh = is_ssh_folder_file(&norm, &self.home_dir)
            && real
                .as_ref()
                .is_some_and(|r| is_ssh_folder_file(r, &self.home_dir));
        let check = |candidate: &Path| match self.sandbox.blocked_path_family(candidate) {
            None => false,
            Some(BlockedPathFamily::Credentials) if is_in_ssh => false,
            Some(_) => true,
        };
        if check(&norm) {
            return true;
        }
        match real {
            Some(r) => check(&r),
            None => true,
        }
    }
}

fn is_ssh_folder_file(file: &Path, home: &Path) -> bool {
    let ssh_dir = normalize_lexical_path(&home.join(".ssh"));
    let real_ssh = fs::canonicalize(&ssh_dir)
        .map(|p| normalize_lexical_path(&without_macos_temp_firmlink(&p)))
        .unwrap_or_else(|_| ssh_dir.clone());
    let norm = normalize_lexical_path(file);
    let real = fs::canonicalize(file)
        .map(|p| normalize_lexical_path(&without_macos_temp_firmlink(&p)))
        .unwrap_or_else(|_| norm.clone());
    (norm.starts_with(&ssh_dir) && norm != ssh_dir)
        && (real.starts_with(&real_ssh) && real != real_ssh)
}

// --------------------------------------------------- TunnelStream (sync I/O)

struct TunnelReadState {
    buf: VecDeque<u8>,
    eof: bool,
    err: Option<String>,
    closed: bool,
}

struct TunnelStreamCore {
    read_state: Mutex<TunnelReadState>,
    read_cv: Condvar,
    read_space_notify: Notify,
    write_tx: mpsc::Sender<Vec<u8>>,
    cancel_notify: Notify,
    closed: AtomicBool,
}

/// Full-duplex synchronous `Read + Write` stream over an in-memory SSH `direct-tcpip` channel.
#[derive(Clone)]
pub(crate) struct TunnelStream {
    core: Arc<TunnelStreamCore>,
}

impl TunnelStream {
    fn from_channel(channel: russh::Channel<client::Msg>) -> Self {
        let (write_tx, mut write_rx) = mpsc::channel::<Vec<u8>>(TUNNEL_WRITE_QUEUE);
        let core = Arc::new(TunnelStreamCore {
            read_state: Mutex::new(TunnelReadState {
                buf: VecDeque::new(),
                eof: false,
                err: None,
                closed: false,
            }),
            read_cv: Condvar::new(),
            read_space_notify: Notify::new(),
            write_tx,
            cancel_notify: Notify::new(),
            closed: AtomicBool::new(false),
        });

        let stream = channel.into_stream();
        let (mut rd, mut wr) = tokio::io::split(stream);

        let rd_core = Arc::clone(&core);
        SSH_RUNTIME.spawn(async move {
            let mut tmp = [0u8; 16 * 1024];
            loop {
                // Backpressure when buffered unread bytes exceed high-water mark.
                loop {
                    let full = {
                        let st = rd_core.read_state.lock().expect("tunnel read mutex");
                        if st.closed {
                            return;
                        }
                        st.buf.len() >= TUNNEL_READ_HIGH_WATER
                    };
                    if !full {
                        break;
                    }
                    tokio::select! {
                        _ = rd_core.read_space_notify.notified() => {}
                        _ = rd_core.cancel_notify.notified() => return,
                    }
                }
                let res = tokio::select! {
                    r = rd.read(&mut tmp) => r,
                    _ = rd_core.cancel_notify.notified() => return,
                };
                let mut st = rd_core.read_state.lock().expect("tunnel read mutex");
                match res {
                    Ok(0) => {
                        st.eof = true;
                        rd_core.read_cv.notify_all();
                        return;
                    }
                    Ok(n) => {
                        st.buf.extend(&tmp[..n]);
                        rd_core.read_cv.notify_all();
                    }
                    Err(e) => {
                        st.err = Some(e.to_string());
                        rd_core.read_cv.notify_all();
                        return;
                    }
                }
            }
        });

        let wr_core = Arc::clone(&core);
        SSH_RUNTIME.spawn(async move {
            loop {
                let maybe = tokio::select! {
                    item = write_rx.recv() => item,
                    _ = wr_core.cancel_notify.notified() => None,
                };
                let Some(chunk) = maybe else {
                    let _ = wr.shutdown().await;
                    return;
                };
                if wr.write_all(&chunk).await.is_err() || wr.flush().await.is_err() {
                    wr_core.close();
                    return;
                }
            }
        });

        Self { core }
    }

    pub(crate) fn close(&self) {
        self.core.close();
    }

    pub(crate) fn is_closed(&self) -> bool {
        self.core.closed.load(Ordering::SeqCst)
    }

    /// Non-blocking peek of the first unread byte; `WouldBlock` when idle and alive.
    pub(crate) fn peek_nonblocking(&self) -> io::Result<Option<u8>> {
        let st = self.core.read_state.lock().expect("tunnel read mutex");
        if st.closed {
            return Err(io::ErrorKind::ConnectionAborted.into());
        }
        if let Some(&b) = st.buf.front() {
            return Ok(Some(b));
        }
        if let Some(ref e) = st.err {
            return Err(io::Error::other(e.clone()));
        }
        if st.eof {
            return Ok(None);
        }
        Err(io::ErrorKind::WouldBlock.into())
    }

    pub(crate) fn read_nonblocking(&self, buf: &mut [u8]) -> io::Result<usize> {
        let mut st = self.core.read_state.lock().expect("tunnel read mutex");
        if st.closed {
            return Err(io::ErrorKind::ConnectionAborted.into());
        }
        if !st.buf.is_empty() {
            let n = buf.len().min(st.buf.len());
            for slot in buf.iter_mut().take(n) {
                *slot = st.buf.pop_front().unwrap();
            }
            if st.buf.len() < TUNNEL_READ_HIGH_WATER / 2 {
                self.core.read_space_notify.notify_one();
            }
            return Ok(n);
        }
        if let Some(ref e) = st.err {
            return Err(io::Error::other(e.clone()));
        }
        if st.eof {
            return Ok(0);
        }
        Err(io::ErrorKind::WouldBlock.into())
    }

    pub(crate) fn read_with_timeout(
        &self,
        buf: &mut [u8],
        limit: Option<Duration>,
    ) -> io::Result<usize> {
        if buf.is_empty() {
            return Ok(0);
        }
        let started = Instant::now();
        let mut st = self.core.read_state.lock().expect("tunnel read mutex");
        loop {
            if st.closed {
                return Err(io::ErrorKind::ConnectionAborted.into());
            }
            if !st.buf.is_empty() {
                let n = buf.len().min(st.buf.len());
                for slot in buf.iter_mut().take(n) {
                    *slot = st.buf.pop_front().unwrap();
                }
                if st.buf.len() < TUNNEL_READ_HIGH_WATER / 2 {
                    self.core.read_space_notify.notify_one();
                }
                return Ok(n);
            }
            if let Some(ref e) = st.err {
                return Err(io::Error::other(e.clone()));
            }
            if st.eof {
                return Ok(0);
            }
            let wait = match limit {
                Some(lim) => {
                    let rem = lim.saturating_sub(started.elapsed());
                    if rem.is_zero() {
                        return Err(io::ErrorKind::TimedOut.into());
                    }
                    rem.min(Duration::from_millis(50))
                }
                None => Duration::from_millis(50),
            };
            st = self
                .core
                .read_cv
                .wait_timeout(st, wait)
                .expect("tunnel read condvar")
                .0;
        }
    }

    pub(crate) fn write_with_timeout(
        &self,
        buf: &[u8],
        limit: Option<Duration>,
    ) -> io::Result<usize> {
        if buf.is_empty() {
            return Ok(0);
        }
        if self.core.closed.load(Ordering::SeqCst) {
            return Err(io::ErrorKind::ConnectionAborted.into());
        }
        let chunk = buf.to_vec();
        let tx = self.core.write_tx.clone();
        let send_res = SSH_RUNTIME.block_on(async {
            match limit {
                Some(lim) => match tokio_timeout(lim, tx.send(chunk)).await {
                    Ok(Ok(())) => Ok(()),
                    Ok(Err(_)) => Err(io::ErrorKind::BrokenPipe.into()),
                    Err(_) => Err(io::ErrorKind::TimedOut.into()),
                },
                None => tx
                    .send(chunk)
                    .await
                    .map_err(|_| io::Error::from(io::ErrorKind::BrokenPipe)),
            }
        });
        send_res.map(|()| buf.len())
    }
}

impl TunnelStreamCore {
    fn close(&self) {
        self.closed.store(true, Ordering::SeqCst);
        let mut st = self.read_state.lock().expect("tunnel read mutex");
        st.closed = true;
        self.read_cv.notify_all();
        self.cancel_notify.notify_waiters();
    }
}

impl Read for TunnelStream {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        self.read_with_timeout(buf, None)
    }
}

impl Write for TunnelStream {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        self.write_with_timeout(buf, None)
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

// -------------------------------------------------- Multi-hop SSH Tunnel

#[derive(Debug, Clone)]
pub struct SshHopSpec {
    pub host: String,
    pub port: u16,
    pub user: String,
    pub known: Vec<KnownHostKey>,
}

#[derive(Clone)]
pub enum SshAuthSpec {
    Password(String),
    Key {
        pem: String,
        passphrase: Option<String>,
    },
    Agent,
}

#[derive(Clone)]
pub struct SshTunnelConfig {
    /// Ordered hops: `jumps[0..N]` followed by the bastion. Hop 0 dials `first_addrs`.
    pub hops: Vec<SshHopSpec>,
    pub first_addrs: Vec<SocketAddr>,
    pub auth: SshAuthSpec,
    pub connect_timeout: Duration,
}

impl SshTunnelConfig {
    pub fn fingerprint(&self) -> String {
        let hops: Vec<Value> = self
            .hops
            .iter()
            .map(|h| {
                let keys: Vec<Value> = h
                    .known
                    .iter()
                    .map(|k| {
                        json!({
                            "t": k.key_type,
                            "f": k.fingerprint,
                            "r": k.revoked,
                        })
                    })
                    .collect();
                json!({ "h": h.host, "p": h.port, "u": h.user, "k": keys })
            })
            .collect();
        let auth_val = match &self.auth {
            SshAuthSpec::Password(pw) => json!({ "kind": "password", "pw": pw }),
            SshAuthSpec::Key { pem, passphrase } => {
                json!({ "kind": "key", "pem": pem, "pp": passphrase })
            }
            SshAuthSpec::Agent => json!({ "kind": "agent" }),
        };
        let payload = json!({ "hops": hops, "auth": auth_val }).to_string();
        hex_lower(&Sha256::digest(payload.as_bytes()))
    }
}

struct HopKeyCheckState {
    verdict: HostKeyVerdict,
    info: SshHostKeyInfo,
}

struct HopHandler {
    hop: SshHopSpec,
    seen: Arc<Mutex<Option<HopKeyCheckState>>>,
}

impl client::Handler for HopHandler {
    type Error = russh::Error;

    async fn check_server_key(
        &mut self,
        server_public_key: &PublicKeyOrCertificate,
    ) -> Result<bool, Self::Error> {
        let key = match server_public_key {
            PublicKeyOrCertificate::PublicKey { key, .. } => key.clone(),
            PublicKeyOrCertificate::Certificate(cert) => {
                ssh_key::PublicKey::from(cert.public_key().clone())
            }
        };
        let key_type = key.algorithm().as_str().to_string();
        let fp = key.fingerprint(HashAlg::Sha256).to_string();
        let verdict = judge_host_key(&self.hop.known, &fp);
        *self.seen.lock().expect("hop key check mutex") = Some(HopKeyCheckState {
            verdict,
            info: SshHostKeyInfo {
                host: self.hop.host.clone(),
                port: self.hop.port,
                fingerprint: fp,
                key_type,
            },
        });
        Ok(verdict == HostKeyVerdict::Trusted)
    }
}

fn hop_label(hop: &SshHopSpec) -> String {
    if hop.port == 22 {
        hop.host.clone()
    } else {
        format!("{}:{}", hop.host, hop.port)
    }
}

fn classify_hop_error(
    err: &str,
    hop: &SshHopSpec,
    seen: Option<HopKeyCheckState>,
) -> SqlDriverError {
    let name = hop_label(hop);
    if let Some(state) = seen
        && state.verdict != HostKeyVerdict::Trusted
    {
        if state.verdict == HostKeyVerdict::Unknown {
            let msg = format!(
                "{name} presented a host key no one trusts yet ({}).",
                state.info.fingerprint
            );
            let mut e = SqlDriverError::connect("ssh", "ssh-host-unknown", msg);
            e.host_key = Some(Box::new(state.info));
            return e;
        }
        let reason = if state.verdict == HostKeyVerdict::Revoked {
            "is revoked"
        } else {
            "is not the key known for it"
        };
        return SqlDriverError::connect(
            "ssh",
            "ssh-host-changed",
            format!(
                "{name} presented {} {}, which {reason}; the tunnel was not opened.",
                state.info.key_type, state.info.fingerprint
            ),
        );
    }
    SqlDriverError::connect("ssh", "ssh-unreachable", format!("{name}: {err}"))
}

async fn authenticate_hop(
    handle: &mut Handle<HopHandler>,
    hop: &SshHopSpec,
    auth: &SshAuthSpec,
) -> Result<(), SqlDriverError> {
    let name = hop_label(hop);
    match auth {
        SshAuthSpec::Password(pw) => {
            let res = handle
                .authenticate_password(&hop.user, pw)
                .await
                .map_err(|e| {
                    SqlDriverError::connect(
                        "ssh",
                        "ssh-auth",
                        format!("{name} refused the sign-in: {e}"),
                    )
                })?;
            if matches!(res, AuthResult::Success) {
                Ok(())
            } else {
                Err(SqlDriverError::connect(
                    "ssh",
                    "ssh-auth",
                    format!("{name} refused the SSH password."),
                ))
            }
        }
        SshAuthSpec::Key { pem, passphrase } => {
            let key = decode_secret_key(pem, passphrase.as_deref()).map_err(|e| {
                SqlDriverError::connect(
                    "ssh",
                    "ssh-key",
                    format!("Could not unlock SSH private key: {e}"),
                )
            })?;
            let hash_alg = if key.algorithm().is_rsa() {
                handle
                    .best_supported_rsa_hash()
                    .await
                    .ok()
                    .flatten()
                    .flatten()
            } else {
                None
            };
            let key_with_alg = PrivateKeyWithHashAlg::new(Arc::new(key), hash_alg);
            let res = handle
                .authenticate_publickey(&hop.user, key_with_alg)
                .await
                .map_err(|e| {
                    SqlDriverError::connect(
                        "ssh",
                        "ssh-auth",
                        format!("{name} refused the SSH key: {e}"),
                    )
                })?;
            if matches!(res, AuthResult::Success) {
                Ok(())
            } else {
                Err(SqlDriverError::connect(
                    "ssh",
                    "ssh-auth",
                    format!("{name} refused the SSH private key."),
                ))
            }
        }
        SshAuthSpec::Agent => authenticate_via_agent(handle, hop).await,
    }
}

#[cfg(unix)]
async fn authenticate_via_agent(
    handle: &mut Handle<HopHandler>,
    hop: &SshHopSpec,
) -> Result<(), SqlDriverError> {
    let name = hop_label(hop);
    let mut agent = russh::keys::agent::client::AgentClient::connect_env()
        .await
        .map_err(|_| {
            SqlDriverError::connect(
                "ssh",
                "ssh-auth",
                "No SSH agent is running for Lingua. Start one, or sign in with a key.",
            )
        })?;
    let identities = agent
        .request_identities()
        .await
        .map_err(|e| SqlDriverError::connect("ssh", "ssh-auth", format!("SSH agent error: {e}")))?;
    if identities.is_empty() {
        return Err(SqlDriverError::connect(
            "ssh",
            "ssh-auth",
            "The SSH agent has no keys loaded.",
        ));
    }
    let best_rsa = handle
        .best_supported_rsa_hash()
        .await
        .ok()
        .flatten()
        .flatten();
    for id in identities {
        let pub_key = id.public_key().into_owned();
        let hash_alg = if pub_key.algorithm().is_rsa() {
            best_rsa
        } else {
            None
        };
        if let Ok(AuthResult::Success) = handle
            .authenticate_publickey_with(&hop.user, pub_key, hash_alg, &mut agent)
            .await
        {
            return Ok(());
        }
    }
    Err(SqlDriverError::connect(
        "ssh",
        "ssh-auth",
        format!("{name} refused every key in the SSH agent."),
    ))
}

#[cfg(windows)]
async fn authenticate_via_agent(
    handle: &mut Handle<HopHandler>,
    hop: &SshHopSpec,
) -> Result<(), SqlDriverError> {
    let name = hop_label(hop);
    let mut agent =
        russh::keys::agent::client::AgentClient::connect_named_pipe(r"\\.\pipe\openssh-ssh-agent")
            .await
            .map_err(|_| {
                SqlDriverError::connect(
                    "ssh",
                    "ssh-auth",
                    "No SSH agent is running for Lingua. Start one, or sign in with a key.",
                )
            })?;
    let identities = agent
        .request_identities()
        .await
        .map_err(|e| SqlDriverError::connect("ssh", "ssh-auth", format!("SSH agent error: {e}")))?;
    if identities.is_empty() {
        return Err(SqlDriverError::connect(
            "ssh",
            "ssh-auth",
            "The SSH agent has no keys loaded.",
        ));
    }
    let best_rsa = handle
        .best_supported_rsa_hash()
        .await
        .ok()
        .flatten()
        .flatten();
    for id in identities {
        let pub_key = id.public_key().into_owned();
        let hash_alg = if pub_key.algorithm().is_rsa() {
            best_rsa
        } else {
            None
        };
        if let Ok(AuthResult::Success) = handle
            .authenticate_publickey_with(&hop.user, pub_key, hash_alg, &mut agent)
            .await
        {
            return Ok(());
        }
    }
    Err(SqlDriverError::connect(
        "ssh",
        "ssh-auth",
        format!("{name} refused every key in the SSH agent."),
    ))
}

pub fn ssh_agent_available() -> bool {
    #[cfg(unix)]
    {
        env::var_os("SSH_AUTH_SOCK").is_some_and(|v| !v.is_empty())
    }
    #[cfg(windows)]
    {
        Path::new(r"\\.\pipe\openssh-ssh-agent").exists()
    }
}

/// Probes the local SSH agent (within 1.5s) and returns `(available, key_count)`.
pub fn ssh_agent_status() -> (bool, Option<usize>) {
    if !ssh_agent_available() {
        return (false, None);
    }
    let res = SSH_RUNTIME.block_on(async {
        tokio_timeout(Duration::from_millis(1_500), async {
            #[cfg(unix)]
            let mut agent = russh::keys::agent::client::AgentClient::connect_env()
                .await
                .ok()?;
            #[cfg(windows)]
            let mut agent = russh::keys::agent::client::AgentClient::connect_named_pipe(
                r"\\.\pipe\openssh-ssh-agent",
            )
            .await
            .ok()?;
            let ids = agent.request_identities().await.ok()?;
            Some(ids.len())
        })
        .await
        .ok()
        .flatten()
    });
    match res {
        Some(n) => (true, Some(n)),
        None => (false, None),
    }
}

/// An open multi-hop SSH tunnel whose final hop forwards `direct-tcpip` channels.
pub struct SshTunnel {
    fingerprint: String,
    hops_handles: Mutex<Vec<Handle<HopHandler>>>,
    closed: AtomicBool,
}

impl SshTunnel {
    pub fn connect(config: &SshTunnelConfig) -> Result<Arc<Self>, SqlDriverError> {
        if config.hops.is_empty() || config.first_addrs.is_empty() {
            return Err(SqlDriverError::connect(
                "ssh",
                "ssh-unreachable",
                "SSH tunnel has no hops configured.",
            ));
        }
        // Fail fast on a bad private key before touching the network.
        if let SshAuthSpec::Key { pem, passphrase } = &config.auth {
            let _ = decode_secret_key(pem, passphrase.as_deref()).map_err(|e| {
                SqlDriverError::connect(
                    "ssh",
                    "ssh-key",
                    format!("Could not unlock SSH private key: {e}"),
                )
            })?;
        }

        let budget = config.connect_timeout.max(Duration::from_secs(1));
        let deadline = Instant::now() + budget;
        let fingerprint = config.fingerprint();
        let handles = SSH_RUNTIME.block_on(async {
            let mut open: Vec<Handle<HopHandler>> = Vec::with_capacity(config.hops.len());
            for (idx, hop) in config.hops.iter().enumerate() {
                let remaining = deadline
                    .saturating_duration_since(Instant::now())
                    .min(READY_TIMEOUT);
                if remaining.is_zero() {
                    return Err(SqlDriverError::connect(
                        "ssh",
                        "ssh-unreachable",
                        format!("{} timed out while opening the SSH tunnel.", hop_label(hop)),
                    ));
                }
                let mut ssh_cfg = client::Config::default();
                ssh_cfg.keepalive_interval = Some(KEEPALIVE_INTERVAL);
                ssh_cfg.inactivity_timeout = None;
                let ssh_cfg = Arc::new(ssh_cfg);

                let seen = Arc::new(Mutex::new(None));
                let handler = HopHandler {
                    hop: hop.clone(),
                    seen: Arc::clone(&seen),
                };

                let mut handle = if idx == 0 {
                    let tcp = connect_first_hop_tcp(&config.first_addrs, remaining)
                        .await
                        .map_err(|e| {
                            SqlDriverError::connect(
                                "ssh",
                                "ssh-unreachable",
                                format!("{}: {e}", hop_label(hop)),
                            )
                        })?;
                    match tokio_timeout(remaining, client::connect_stream(ssh_cfg, tcp, handler))
                        .await
                    {
                        Ok(Ok(h)) => h,
                        Ok(Err(e)) => {
                            let seen_val = seen.lock().expect("hop key check").take();
                            return Err(classify_hop_error(&e.to_string(), hop, seen_val));
                        }
                        Err(_) => {
                            return Err(SqlDriverError::connect(
                                "ssh",
                                "ssh-unreachable",
                                format!("{}: SSH handshake timed out.", hop_label(hop)),
                            ));
                        }
                    }
                } else {
                    let prev = open.last().expect("previous SSH hop");
                    let channel = match tokio_timeout(
                        remaining,
                        prev.channel_open_direct_tcpip(
                            &hop.host,
                            u32::from(hop.port),
                            "127.0.0.1",
                            0,
                        ),
                    )
                    .await
                    {
                        Ok(Ok(ch)) => ch,
                        Ok(Err(e)) => {
                            return Err(SqlDriverError::connect(
                                "ssh",
                                "ssh-unreachable",
                                format!("Could not forward to {}: {e}", hop_label(hop)),
                            ));
                        }
                        Err(_) => {
                            return Err(SqlDriverError::connect(
                                "ssh",
                                "ssh-unreachable",
                                format!("Timed out forwarding to {}.", hop_label(hop)),
                            ));
                        }
                    };
                    let stream = channel.into_stream();
                    match tokio_timeout(remaining, client::connect_stream(ssh_cfg, stream, handler))
                        .await
                    {
                        Ok(Ok(h)) => h,
                        Ok(Err(e)) => {
                            let seen_val = seen.lock().expect("hop key check").take();
                            return Err(classify_hop_error(&e.to_string(), hop, seen_val));
                        }
                        Err(_) => {
                            return Err(SqlDriverError::connect(
                                "ssh",
                                "ssh-unreachable",
                                format!("{}: SSH handshake timed out.", hop_label(hop)),
                            ));
                        }
                    }
                };

                let auth_remaining = deadline
                    .saturating_duration_since(Instant::now())
                    .max(Duration::from_secs(1));
                match tokio_timeout(
                    auth_remaining,
                    authenticate_hop(&mut handle, hop, &config.auth),
                )
                .await
                {
                    Ok(Ok(())) => open.push(handle),
                    Ok(Err(e)) => return Err(e),
                    Err(_) => {
                        return Err(SqlDriverError::connect(
                            "ssh",
                            "ssh-unreachable",
                            format!("{}: SSH authentication timed out.", hop_label(hop)),
                        ));
                    }
                }
            }
            Ok(open)
        })?;

        Ok(Arc::new(Self {
            fingerprint,
            hops_handles: Mutex::new(handles),
            closed: AtomicBool::new(false),
        }))
    }

    pub fn fingerprint(&self) -> &str {
        &self.fingerprint
    }

    pub fn is_alive(&self) -> bool {
        if self.closed.load(Ordering::SeqCst) {
            return false;
        }
        let guard = self.hops_handles.lock().expect("ssh handles mutex");
        !guard.is_empty() && guard.iter().all(|h| !h.is_closed())
    }

    /// Opens an in-memory forwarded `direct-tcpip` channel to `target_host:target_port`.
    pub(crate) fn open_channel(
        &self,
        target_host: &str,
        target_port: u16,
        timeout: Duration,
    ) -> Result<TunnelStream, SqlDriverError> {
        if !self.is_alive() {
            return Err(SqlDriverError::connect(
                "ssh",
                "ssh-unreachable",
                "The SSH tunnel closed.",
            ));
        }
        let budget = timeout.max(Duration::from_secs(1));
        let host = target_host.to_string();
        let guard = self.hops_handles.lock().expect("ssh handles mutex");
        let Some(last) = guard.last() else {
            return Err(SqlDriverError::connect(
                "ssh",
                "ssh-unreachable",
                "The SSH tunnel closed.",
            ));
        };
        let channel = SSH_RUNTIME.block_on(async {
            match tokio_timeout(
                budget,
                last.channel_open_direct_tcpip(&host, u32::from(target_port), "127.0.0.1", 0),
            )
            .await
            {
                Ok(Ok(ch)) => Ok(ch),
                Ok(Err(e)) => Err(SqlDriverError::connect(
                    "ssh",
                    "ssh-unreachable",
                    format!("Could not forward to {host}:{target_port}: {e}"),
                )),
                Err(_) => Err(SqlDriverError::connect(
                    "ssh",
                    "ssh-unreachable",
                    format!("Timed out opening SSH channel to {host}:{target_port}."),
                )),
            }
        })?;
        Ok(TunnelStream::from_channel(channel))
    }

    pub fn close(&self) {
        self.closed.store(true, Ordering::SeqCst);
        let handles: Vec<Handle<HopHandler>> = {
            let mut guard = self.hops_handles.lock().expect("ssh handles mutex");
            std::mem::take(&mut *guard)
        };
        if !handles.is_empty() {
            SSH_RUNTIME.spawn(async move {
                for h in handles.into_iter().rev() {
                    let _ = h
                        .disconnect(russh::Disconnect::ByApplication, "", "en")
                        .await;
                }
            });
        }
    }
}

impl Drop for SshTunnel {
    fn drop(&mut self) {
        self.close();
    }
}

async fn connect_first_hop_tcp(
    addrs: &[SocketAddr],
    budget: Duration,
) -> io::Result<TokioTcpStream> {
    let mut last_err = None;
    let deadline = Instant::now() + budget;
    for &addr in addrs {
        let rem = deadline.saturating_duration_since(Instant::now());
        if rem.is_zero() {
            break;
        }
        match tokio_timeout(rem, TokioTcpStream::connect(addr)).await {
            Ok(Ok(sock)) => {
                let _ = sock.set_nodelay(true);
                return Ok(sock);
            }
            Ok(Err(e)) => last_err = Some(e),
            Err(_) => last_err = Some(io::Error::from(io::ErrorKind::TimedOut)),
        }
    }
    Err(last_err.unwrap_or_else(|| io::Error::other("No addresses available.")))
}

// --------------------------------------------------- Shared tunnel pool

#[derive(Default)]
pub struct SshTunnelPool {
    /// Pooled tunnels keyed by connection ID (or config fingerprint).
    by_conn: Mutex<HashMap<String, Arc<SshTunnel>>>,
}

impl SshTunnelPool {
    pub fn acquire(
        &self,
        conn_id: &str,
        config: &SshTunnelConfig,
    ) -> Result<Arc<SshTunnel>, SqlDriverError> {
        let fp = config.fingerprint();
        {
            let mut guard = self.by_conn.lock().expect("ssh pool mutex");
            if let Some(existing) = guard.get(conn_id) {
                if existing.fingerprint() == fp && existing.is_alive() {
                    return Ok(Arc::clone(existing));
                }
                let old = guard.remove(conn_id);
                if let Some(t) = old {
                    t.close();
                }
            }
        }
        let tunnel = SshTunnel::connect(config)?;
        if !conn_id.is_empty() {
            let mut guard = self.by_conn.lock().expect("ssh pool mutex");
            if let Some(old) = guard.insert(conn_id.to_string(), Arc::clone(&tunnel)) {
                old.close();
            }
        }
        Ok(tunnel)
    }

    pub fn drop_connection(&self, conn_id: &str) {
        let old = self.by_conn.lock().expect("ssh pool mutex").remove(conn_id);
        if let Some(t) = old {
            t.close();
        }
    }

    pub fn stop_all(&self) {
        let all: Vec<Arc<SshTunnel>> = {
            let mut guard = self.by_conn.lock().expect("ssh pool mutex");
            guard.drain().map(|(_, t)| t).collect()
        };
        for t in all {
            t.close();
        }
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use std::sync::atomic::AtomicU64;

    use russh::keys::ssh_key::{LineEnding, PrivateKey};
    use russh::server::{self, Auth, ChannelOpenHandle, Msg, Session, VerifiedPublicKey};
    use tokio::net::TcpListener as TokioTcpListener;

    use super::*;

    struct TestRng(u64);

    impl TestRng {
        fn fresh() -> Self {
            static SEED: AtomicU64 = AtomicU64::new(0x9e37_79b9_7f4a_7c15);
            Self(SEED.fetch_add(0x517c_c1b7_2722_0a95, Ordering::Relaxed))
        }
    }

    impl ssh_key::rand_core::TryRng for TestRng {
        type Error = std::convert::Infallible;

        fn try_next_u32(&mut self) -> Result<u32, Self::Error> {
            Ok(self.step() as u32)
        }
        fn try_next_u64(&mut self) -> Result<u64, Self::Error> {
            Ok(self.step())
        }
        fn try_fill_bytes(&mut self, dst: &mut [u8]) -> Result<(), Self::Error> {
            for chunk in dst.chunks_mut(8) {
                let b = self.step().to_le_bytes();
                chunk.copy_from_slice(&b[..chunk.len()]);
            }
            Ok(())
        }
    }

    impl ssh_key::rand_core::TryCryptoRng for TestRng {}

    impl TestRng {
        fn step(&mut self) -> u64 {
            self.0 = self
                .0
                .wrapping_mul(6_364_136_223_846_793_005)
                .wrapping_add(1_442_695_040_888_963_407);
            self.0
        }
    }

    #[derive(Clone)]
    pub(crate) enum MockSshAuth {
        Password(String),
        PublicKey(String),
    }

    struct MockSshServerHandler {
        auth: MockSshAuth,
    }

    impl server::Handler for MockSshServerHandler {
        type Error = russh::Error;

        async fn auth_password(
            &mut self,
            _user: &str,
            password: &str,
        ) -> Result<Auth, Self::Error> {
            match &self.auth {
                MockSshAuth::Password(want) if password == want => Ok(Auth::Accept),
                _ => Ok(Auth::Reject {
                    proceed_with_methods: None,
                    partial_success: false,
                }),
            }
        }

        async fn auth_publickey(
            &mut self,
            _user: &str,
            verified: VerifiedPublicKey<'_>,
        ) -> Result<Auth, Self::Error> {
            let fp = verified.public_key.fingerprint(HashAlg::Sha256).to_string();
            match &self.auth {
                MockSshAuth::PublicKey(want_fp) if fp == *want_fp => Ok(Auth::Accept),
                _ => Ok(Auth::Reject {
                    proceed_with_methods: None,
                    partial_success: false,
                }),
            }
        }

        async fn channel_open_direct_tcpip(
            &mut self,
            channel: russh::Channel<Msg>,
            host_to_connect: &str,
            port_to_connect: u32,
            _originator_address: &str,
            _originator_port: u32,
            reply: ChannelOpenHandle,
            _session: &mut Session,
        ) -> Result<(), Self::Error> {
            let target = format!("{host_to_connect}:{port_to_connect}");
            match TokioTcpStream::connect(&target).await {
                Ok(mut upstream) => {
                    let _ = reply.accept().await;
                    let mut ch_stream = channel.into_stream();
                    tokio::spawn(async move {
                        let _ = tokio::io::copy_bidirectional(&mut ch_stream, &mut upstream).await;
                    });
                    Ok(())
                }
                Err(_) => {
                    let _ = reply.reject(russh::ChannelOpenFailure::ConnectFailed).await;
                    Ok(())
                }
            }
        }
    }

    pub(crate) struct MockSshServer {
        pub addr: SocketAddr,
        pub host_fingerprint: String,
        pub host_key_type: String,
        stop: Arc<Notify>,
    }

    impl MockSshServer {
        pub(crate) fn spawn(auth: MockSshAuth) -> Self {
            let mut rng = TestRng::fresh();
            let host_key = PrivateKey::random(&mut rng, ssh_key::Algorithm::Ed25519)
                .expect("generate ed25519 host key");
            let host_pub = host_key.public_key().clone();
            let host_fingerprint = host_pub.fingerprint(HashAlg::Sha256).to_string();
            let host_key_type = host_pub.algorithm().as_str().to_string();

            let mut cfg = server::Config::default();
            cfg.auth_rejection_time = Duration::from_millis(50);
            cfg.auth_rejection_time_initial = Some(Duration::from_millis(0));
            cfg.keys.push(host_key);
            let cfg = Arc::new(cfg);

            let stop = Arc::new(Notify::new());
            let stop_c = Arc::clone(&stop);

            let addr = SSH_RUNTIME.block_on(async {
                let listener = TokioTcpListener::bind("127.0.0.1:0")
                    .await
                    .expect("bind mock ssh");
                let addr = listener.local_addr().unwrap();
                tokio::spawn(async move {
                    loop {
                        let accepted = tokio::select! {
                            r = listener.accept() => r,
                            _ = stop_c.notified() => break,
                        };
                        let Ok((stream, _)) = accepted else { break };
                        let c = Arc::clone(&cfg);
                        let a = auth.clone();
                        tokio::spawn(async move {
                            let _ = server::run_stream(c, stream, MockSshServerHandler { auth: a })
                                .await;
                        });
                    }
                });
                addr
            });

            Self {
                addr,
                host_fingerprint,
                host_key_type,
                stop,
            }
        }

        pub(crate) fn known_key(&self) -> KnownHostKey {
            KnownHostKey {
                key_type: self.host_key_type.clone(),
                fingerprint: self.host_fingerprint.clone(),
                revoked: false,
            }
        }
    }

    impl Drop for MockSshServer {
        fn drop(&mut self) {
            self.stop.notify_waiters();
        }
    }

    #[test]
    fn parses_known_hosts_globs_negation_hashed_and_revoked() {
        let mut rng = TestRng::fresh();
        let key = PrivateKey::random(&mut rng, ssh_key::Algorithm::Ed25519).unwrap();
        let openssh = key.public_key().to_openssh().unwrap();
        let parts: Vec<&str> = openssh.split_whitespace().collect();
        let (ty, b64) = (parts[0], parts[1]);
        let fp = key.public_key().fingerprint(HashAlg::Sha256).to_string();

        // Build a hashed entry for `[127.0.0.1]:2222`.
        let salt = b"0123456789abcdef";
        let hash = hmac_sha1(salt, b"[127.0.0.1]:2222");
        let hashed = format!("|1|{}|{}", base64_encode(salt), base64_encode(&hash));

        let text = format!(
            "# comment\n\
             @cert-authority *.example.com {ty} {b64}\n\
             *.prod.local,!blocked.prod.local {ty} {b64}\n\
             {hashed} {ty} {b64}\n\
             @revoked revoked.local {ty} {b64}\n"
        );

        let prod = known_host_keys(&text, "db.prod.local", 22);
        assert_eq!(prod.len(), 1);
        assert_eq!(judge_host_key(&prod, &fp), HostKeyVerdict::Trusted);
        assert_eq!(
            judge_host_key(&prod, "SHA256:other"),
            HostKeyVerdict::Changed
        );

        // Negated host is excluded.
        assert!(known_host_keys(&text, "blocked.prod.local", 22).is_empty());

        // Hashed non-22 port matches.
        let h_keys = known_host_keys(&text, "127.0.0.1", 2222);
        assert_eq!(h_keys.len(), 1);
        assert_eq!(judge_host_key(&h_keys, &fp), HostKeyVerdict::Trusted);

        // Revoked wins over trusted.
        let rev = known_host_keys(&text, "revoked.local", 22);
        assert_eq!(judge_host_key(&rev, &fp), HostKeyVerdict::Revoked);

        // Unknown when no keys exist.
        assert_eq!(judge_host_key(&[], &fp), HostKeyVerdict::Unknown);
    }

    #[test]
    fn ssh_tunnel_checks_host_keys_authenticates_key_and_forwards_multihop() {
        // Echo target behind the second SSH hop.
        let echo_listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let echo_addr = echo_listener.local_addr().unwrap();
        let echo_thread = std::thread::spawn(move || {
            if let Ok((mut s, _)) = echo_listener.accept() {
                let mut buf = [0u8; 32];
                if let Ok(n) = s.read(&mut buf) {
                    let _ = s.write_all(&buf[..n]);
                }
            }
        });

        let mut rng = TestRng::fresh();
        let client_key = PrivateKey::random(&mut rng, ssh_key::Algorithm::Ed25519).unwrap();
        let client_fp = client_key
            .public_key()
            .fingerprint(HashAlg::Sha256)
            .to_string();
        let enc_pem = client_key
            .encrypt(&mut rng, "pass123")
            .unwrap()
            .to_openssh(LineEnding::LF)
            .unwrap()
            .to_string();

        let hop1 = MockSshServer::spawn(MockSshAuth::PublicKey(client_fp.clone()));
        let hop2 = MockSshServer::spawn(MockSshAuth::PublicKey(client_fp));

        // 1. Unknown host key returns ssh-host-unknown with host_key metadata.
        let unknown_cfg = SshTunnelConfig {
            hops: vec![SshHopSpec {
                host: "127.0.0.1".into(),
                port: hop1.addr.port(),
                user: "alice".into(),
                known: vec![],
            }],
            first_addrs: vec![hop1.addr],
            auth: SshAuthSpec::Key {
                pem: enc_pem.clone(),
                passphrase: Some("pass123".into()),
            },
            connect_timeout: Duration::from_secs(5),
        };
        let err = SshTunnel::connect(&unknown_cfg).err().unwrap();
        assert_eq!(err.fix, Some("ssh-host-unknown"));
        assert_eq!(
            err.host_key.as_ref().map(|k| k.fingerprint.as_str()),
            Some(hop1.host_fingerprint.as_str())
        );

        // 2. Changed host key returns ssh-host-changed.
        let changed_cfg = SshTunnelConfig {
            hops: vec![SshHopSpec {
                host: "127.0.0.1".into(),
                port: hop1.addr.port(),
                user: "alice".into(),
                known: vec![KnownHostKey {
                    key_type: "ssh-ed25519".into(),
                    fingerprint: "SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA".into(),
                    revoked: false,
                }],
            }],
            first_addrs: vec![hop1.addr],
            auth: SshAuthSpec::Key {
                pem: enc_pem.clone(),
                passphrase: Some("pass123".into()),
            },
            connect_timeout: Duration::from_secs(5),
        };
        assert_eq!(
            SshTunnel::connect(&changed_cfg).err().unwrap().fix,
            Some("ssh-host-changed")
        );

        // 3. Multi-hop jump (hop1 -> hop2) forwards direct-tcpip to echo target.
        let multi_cfg = SshTunnelConfig {
            hops: vec![
                SshHopSpec {
                    host: "127.0.0.1".into(),
                    port: hop1.addr.port(),
                    user: "alice".into(),
                    known: vec![hop1.known_key()],
                },
                SshHopSpec {
                    host: "127.0.0.1".into(),
                    port: hop2.addr.port(),
                    user: "alice".into(),
                    known: vec![hop2.known_key()],
                },
            ],
            first_addrs: vec![hop1.addr],
            auth: SshAuthSpec::Key {
                pem: enc_pem,
                passphrase: Some("pass123".into()),
            },
            connect_timeout: Duration::from_secs(5),
        };
        let tunnel = SshTunnel::connect(&multi_cfg).expect("open multi-hop tunnel");
        let mut ch = tunnel
            .open_channel("127.0.0.1", echo_addr.port(), Duration::from_secs(5))
            .expect("open direct-tcpip channel");
        ch.write_all(b"hello-ssh").unwrap();
        let mut got = [0u8; 9];
        ch.read_exact(&mut got).unwrap();
        assert_eq!(&got, b"hello-ssh");
        ch.close();
        tunnel.close();
        let _ = echo_thread.join();
    }
}
