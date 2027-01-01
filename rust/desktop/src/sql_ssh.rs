//! Native in-memory SSH tunnels for `rust/desktop` SQL connections.
//!
//! Uses `russh` (pure Rust, Apache-2.0) to open multi-hop jump chains (`jumps` + bastion)
//! with OpenSSH `known_hosts` + `sql-ssh-host-keys.json` verification and password,
//! private-key (with optional passphrase), or SSH-agent authentication. Forwarded
//! `direct-tcpip` channels stay entirely in memory as `TunnelStream` objects—no local
//! TCP port is ever opened for another process to reach.

use std::collections::{HashMap, HashSet};
#[cfg(unix)]
use std::env;
use std::fs;
use std::future::Future;
use std::io::{self, Read, Write};
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::{Duration, Instant};

use russh::client::{self, AuthResult, Handle};
use russh::keys::agent::client::AgentClient;
use russh::keys::{
    Algorithm, HashAlg, PrivateKeyWithHashAlg, PublicKeyOrCertificate, decode_secret_key, ssh_key,
};
use russh::{AlgorithmKind, ChannelStream, Preferred};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio::io::{
    AsyncBufReadExt, AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, BufReader, ReadHalf,
    WriteHalf,
};
use tokio::net::TcpStream as TokioTcpStream;
use tokio::runtime::{Builder as RuntimeBuilder, Runtime};
use tokio::sync::{Mutex as AsyncMutex, watch};
use tokio::time::timeout as tokio_timeout;

use crate::fs_ops::base64_encode;
use crate::fs_permissions::{
    BlockedPathFamily, FsSandbox, normalize_lexical_path, real_path_or_ancestor, user_home_dir,
    without_macos_temp_firmlink,
};
use crate::ipc::write_private_file_atomic;
use crate::sql_engine::SqlDriverError;
use crate::sql_import::read_small_file;
use crate::sql_postgres::{base64_decode, hex_lower};

const HOST_KEYS_FILE: &str = "sql-ssh-host-keys.json";
const MAX_KNOWN_HOSTS_BYTES: usize = 4 * 1024 * 1024;
const MAX_KEY_BYTES: usize = 64 * 1024;
const READY_TIMEOUT: Duration = Duration::from_secs(15);
const KEEPALIVE_INTERVAL: Duration = Duration::from_secs(15);
const MAX_PENDING_KEYS: usize = 128;

static SSH_RUNTIME: LazyLock<Runtime> = LazyLock::new(|| {
    RuntimeBuilder::new_multi_thread()
        .worker_threads(2)
        .thread_name("lingua-ssh")
        .enable_all()
        .build()
        .expect("build tokio runtime for SSH tunnels")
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

/// The host key algorithms to ask for, so a server that holds several keys presents a known one.
fn known_key_algorithms(known: &[KnownHostKey]) -> Option<Vec<Algorithm>> {
    let asked: Vec<Algorithm> = Preferred::DEFAULT
        .key
        .iter()
        .filter(|alg| {
            let key_type = match alg {
                Algorithm::Rsa { .. } => "ssh-rsa",
                other => other.as_str(),
            };
            known.iter().any(|k| !k.revoked && k.key_type == key_type)
        })
        .cloned()
        .collect();
    (!asked.is_empty()).then_some(asked)
}

// ------------------------------------------- Host key store & key-path guard

/// Persists SSH host keys trusted inside Lingua (`sql-ssh-host-keys.json`, mode `0o600`),
/// tracks pending unknown keys from the last failed hop, and decides which key files a tunnel
/// may use.
pub struct SshTargetStore {
    store_path: PathBuf,
    home_dir: PathBuf,
    sandbox: Arc<FsSandbox>,
    lock: Mutex<()>,
    pending: Mutex<HashMap<String, KnownHostKey>>,
    /// Keys inside `~/.ssh` the user picked or `~/.ssh/config` names, by real path.
    chosen_keys: Mutex<HashSet<PathBuf>>,
    /// The tunnels the last import offered; each allows its key for that same tunnel only.
    imported: Mutex<HashSet<String>>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum KeyFamily {
    Free,
    Ssh,
    Blocked,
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
            chosen_keys: Mutex::new(HashSet::new()),
            imported: Mutex::new(HashSet::new()),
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
        let file = self.home_dir.join(".ssh").join("known_hosts");
        let raw = read_small_file(&file, MAX_KNOWN_HOSTS_BYTES)?;
        Some(String::from_utf8_lossy(&raw).into_owned())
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
        read_small_file(path, MAX_KEY_BYTES)
            .map(|raw| String::from_utf8_lossy(&raw).into_owned())
            .ok_or_else(|| {
                SqlDriverError::connect("ssh", "ssh-key", "The key file cannot be read.")
            })
    }

    pub fn is_ssh_key_path_blocked(&self, file: &Path) -> bool {
        self.key_family(file) == KeyFamily::Blocked
    }

    fn key_family(&self, file: &Path) -> KeyFamily {
        let Some(real) = real_path_or_ancestor(file) else {
            return KeyFamily::Blocked;
        };
        let families = [
            normalize_lexical_path(file),
            without_macos_temp_firmlink(&real),
        ]
        .map(|path| self.sandbox.blocked_path_family(&path));
        if families == [None, None] {
            KeyFamily::Free
        } else if families
            .iter()
            .all(|f| matches!(f, None | Some(BlockedPathFamily::Credentials)))
            && is_ssh_folder_file(file, &self.home_dir)
        {
            KeyFamily::Ssh
        } else {
            KeyFamily::Blocked
        }
    }

    /// Lets a draft name a key inside `~/.ssh` that the user chose.
    pub fn choose_key(&self, file: &Path) {
        if self.key_family(file) == KeyFamily::Ssh {
            self.chosen_keys
                .lock()
                .expect("ssh chosen keys mutex")
                .insert(real_or_same(file));
        }
    }

    /// Tunnels an import listed, so saving one of them may use its key without picking it again.
    pub fn offer_imported<'a>(&self, tunnels: impl Iterator<Item = &'a Value>) {
        *self.imported.lock().expect("ssh imported tunnels mutex") =
            tunnels.map(tunnel_identity).collect();
    }

    /// Whether a draft's tunnel may name its key: any outside the protected folders, and inside
    /// `~/.ssh` only one the user chose, one already saved, or the one of an imported tunnel.
    pub fn key_allowed<'a>(&self, ssh: &Value, mut saved: impl Iterator<Item = &'a str>) -> bool {
        let Some(file) = ssh["keyPath"].as_str().map(Path::new) else {
            return true;
        };
        match self.key_family(file) {
            KeyFamily::Free => true,
            KeyFamily::Blocked => false,
            KeyFamily::Ssh => {
                let real = real_or_same(file);
                self.chosen_keys
                    .lock()
                    .expect("ssh chosen keys mutex")
                    .contains(&real)
                    || saved.any(|path| real_or_same(Path::new(path)) == real)
                    || self
                        .imported
                        .lock()
                        .expect("ssh imported tunnels mutex")
                        .contains(&tunnel_identity(ssh))
            }
        }
    }
}

fn real_or_same(file: &Path) -> PathBuf {
    fs::canonicalize(file).unwrap_or_else(|_| file.to_path_buf())
}

fn tunnel_identity(ssh: &Value) -> String {
    let hop = |hop: &Value| json!([hop["host"], hop["port"], hop["user"]]);
    let jumps: Vec<Value> = ssh["jumps"]
        .as_array()
        .into_iter()
        .flatten()
        .map(hop)
        .collect();
    let key = ssh["keyPath"].as_str().map(|p| real_or_same(Path::new(p)));
    json!([hop(ssh), key, jumps]).to_string()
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

type TunnelIo = ChannelStream<client::Msg>;

struct TunnelStreamCore {
    reader: AsyncMutex<Option<BufReader<ReadHalf<TunnelIo>>>>,
    writer: AsyncMutex<Option<WriteHalf<TunnelIo>>>,
    closed: watch::Sender<bool>,
    /// A replaced tunnel stays up while one of its streams is in use.
    _tunnel: Arc<SshTunnel>,
}

impl Drop for TunnelStreamCore {
    fn drop(&mut self) {
        // russh tells the server that the channel is gone from a task of its own.
        let _runtime = SSH_RUNTIME.enter();
        self.reader.get_mut().take();
        self.writer.get_mut().take();
    }
}

/// Full-duplex blocking `Read + Write` stream over an in-memory SSH `direct-tcpip` channel. The
/// channel closes with `close`, or with the last clone.
#[derive(Clone)]
pub(crate) struct TunnelStream {
    core: Arc<TunnelStreamCore>,
}

impl TunnelStream {
    fn new(io: TunnelIo, tunnel: Arc<SshTunnel>) -> Self {
        let (reader, writer) = tokio::io::split(io);
        Self {
            core: Arc::new(TunnelStreamCore {
                reader: AsyncMutex::new(Some(BufReader::new(reader))),
                writer: AsyncMutex::new(Some(writer)),
                closed: watch::Sender::new(false),
                _tunnel: tunnel,
            }),
        }
    }

    /// Ends a read or write in progress, from any thread, and then the channel.
    pub(crate) fn close(&self) {
        if self.core.closed.send_replace(true) {
            return;
        }
        let core = Arc::clone(&self.core);
        SSH_RUNTIME.spawn(async move {
            core.reader.lock().await.take();
            core.writer.lock().await.take();
        });
    }

    pub(crate) fn is_closed(&self) -> bool {
        *self.core.closed.borrow()
    }

    fn wait<T>(
        &self,
        limit: Option<Duration>,
        io: impl Future<Output = io::Result<T>>,
    ) -> io::Result<T> {
        let mut closed = self.core.closed.subscribe();
        SSH_RUNTIME.block_on(async {
            tokio::select! {
                biased;
                _ = closed.wait_for(|closed| *closed) => Err(io::ErrorKind::ConnectionAborted.into()),
                done = tokio_timeout(limit.unwrap_or(Duration::MAX), io) => {
                    done.unwrap_or_else(|_| Err(io::ErrorKind::TimedOut.into()))
                }
            }
        })
    }

    /// Non-blocking peek of the first unread byte; `WouldBlock` when idle and alive.
    pub(crate) fn peek_nonblocking(&self) -> io::Result<Option<u8>> {
        self.wait(Some(Duration::ZERO), async {
            let mut reader = self.core.reader.lock().await;
            let reader = reader.as_mut().ok_or(io::ErrorKind::ConnectionAborted)?;
            Ok(reader.fill_buf().await?.first().copied())
        })
        .map_err(would_block)
    }

    pub(crate) fn read_nonblocking(&self, buf: &mut [u8]) -> io::Result<usize> {
        self.read_with_timeout(buf, Some(Duration::ZERO))
            .map_err(would_block)
    }

    pub(crate) fn read_with_timeout(
        &self,
        buf: &mut [u8],
        limit: Option<Duration>,
    ) -> io::Result<usize> {
        self.wait(limit, async {
            let mut reader = self.core.reader.lock().await;
            let reader = reader.as_mut().ok_or(io::ErrorKind::ConnectionAborted)?;
            reader.read(buf).await
        })
    }

    pub(crate) fn write_with_timeout(
        &self,
        buf: &[u8],
        limit: Option<Duration>,
    ) -> io::Result<usize> {
        if buf.is_empty() {
            return Ok(0);
        }
        self.wait(limit, async {
            let mut writer = self.core.writer.lock().await;
            let writer = writer.as_mut().ok_or(io::ErrorKind::ConnectionAborted)?;
            writer.write(buf).await
        })
    }
}

fn would_block(err: io::Error) -> io::Error {
    if err.kind() == io::ErrorKind::TimedOut {
        io::ErrorKind::WouldBlock.into()
    } else {
        err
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
    /// The hops and sign-in the connection names. What the sign-in found on disk is left out: a
    /// host key learned or a key file rewritten meanwhile does not make it another connection.
    fn identity(&self) -> Value {
        let hops: Vec<Value> = self
            .hops
            .iter()
            .map(|h| json!([h.host, h.port, h.user]))
            .collect();
        let auth = match &self.auth {
            SshAuthSpec::Password(_) => "password",
            SshAuthSpec::Key { .. } => "key",
            SshAuthSpec::Agent => "agent",
        };
        json!({ "hops": hops, "auth": auth })
    }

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
    err: &russh::Error,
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
    // Asked only for the known key types, a server with none of them fails before it shows a key.
    if matches!(
        err,
        russh::Error::NoCommonAlgo {
            kind: AlgorithmKind::Key,
            ..
        }
    ) && known_key_algorithms(&hop.known).is_some()
    {
        return SqlDriverError::connect(
            "ssh",
            "ssh-host-changed",
            format!("{name} has no key of the type known for it; the tunnel was not opened."),
        );
    }
    unreachable_hop(format!("{name}: {err}"))
}

fn unreachable_hop(message: String) -> SqlDriverError {
    SqlDriverError::connect("ssh", "ssh-unreachable", message)
}

fn unlock_key(pem: &str, passphrase: Option<&str>) -> Result<ssh_key::PrivateKey, SqlDriverError> {
    decode_secret_key(pem, passphrase).map_err(|e| {
        SqlDriverError::connect(
            "ssh",
            "ssh-key",
            format!("Could not unlock SSH private key: {e}"),
        )
    })
}

async fn authenticate_hop(
    handle: &mut Handle<HopHandler>,
    hop: &SshHopSpec,
    auth: &SshAuthSpec,
) -> Result<(), SqlDriverError> {
    let (answer, secret) = match auth {
        SshAuthSpec::Password(pw) => (
            handle.authenticate_password(&hop.user, pw).await,
            "SSH password",
        ),
        SshAuthSpec::Key { pem, passphrase } => {
            let key = unlock_key(pem, passphrase.as_deref())?;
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
            let key = PrivateKeyWithHashAlg::new(Arc::new(key), hash_alg);
            (
                handle.authenticate_publickey(&hop.user, key).await,
                "SSH private key",
            )
        }
        SshAuthSpec::Agent => return authenticate_via_agent(handle, hop).await,
    };
    let name = hop_label(hop);
    match answer {
        Ok(AuthResult::Success) => Ok(()),
        // russh also reports a session that ended as a refusal, one that leaves no other method.
        Ok(AuthResult::Failure {
            remaining_methods, ..
        }) if !remaining_methods.is_empty() || !has_ended(handle).await => Err(
            SqlDriverError::connect("ssh", "ssh-auth", format!("{name} refused the {secret}.")),
        ),
        Ok(_) => Err(unreachable_hop(format!(
            "{name} closed the connection during the SSH sign-in."
        ))),
        Err(e) => Err(unreachable_hop(format!("{name}: {e}"))),
    }
}

/// Whether the session is over, with a moment for its task to finish.
async fn has_ended(handle: &mut Handle<HopHandler>) -> bool {
    tokio_timeout(Duration::from_millis(200), handle)
        .await
        .is_ok()
}

#[cfg(unix)]
async fn connect_agent()
-> Result<AgentClient<impl AsyncRead + AsyncWrite + Send + Unpin + 'static>, russh::keys::Error> {
    AgentClient::connect_env().await
}

#[cfg(windows)]
async fn connect_agent()
-> Result<AgentClient<impl AsyncRead + AsyncWrite + Send + Unpin + 'static>, russh::keys::Error> {
    AgentClient::connect_named_pipe(r"\\.\pipe\openssh-ssh-agent").await
}

async fn authenticate_via_agent(
    handle: &mut Handle<HopHandler>,
    hop: &SshHopSpec,
) -> Result<(), SqlDriverError> {
    let name = hop_label(hop);
    let mut agent = connect_agent().await.map_err(|_| {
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
            let mut agent = connect_agent().await.ok()?;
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

/// Signs in to `hop` over `stream`, once its host key checks out.
async fn open_hop(
    stream: impl AsyncRead + AsyncWrite + Unpin + Send + 'static,
    hop: &SshHopSpec,
    auth: &SshAuthSpec,
    deadline: Instant,
) -> Result<Handle<HopHandler>, SqlDriverError> {
    let mut config = client::Config::default();
    config.keepalive_interval = Some(KEEPALIVE_INTERVAL);
    if let Some(asked) = known_key_algorithms(&hop.known) {
        config.preferred.key = asked.into();
    }
    let seen = Arc::new(Mutex::new(None));
    let handler = HopHandler {
        hop: hop.clone(),
        seen: Arc::clone(&seen),
    };
    let signed_in = tokio_timeout(time_left(deadline), async {
        let mut handle = client::connect_stream(Arc::new(config), stream, handler)
            .await
            .map_err(|e| {
                let seen = seen.lock().expect("hop key check mutex").take();
                classify_hop_error(&e, hop, seen)
            })?;
        authenticate_hop(&mut handle, hop, auth).await?;
        Ok(handle)
    });
    signed_in.await.unwrap_or_else(|_| {
        Err(unreachable_hop(format!(
            "{}: the SSH sign-in timed out.",
            hop_label(hop)
        )))
    })
}

/// One channel through `from`, whose server connects to `host:port`.
async fn forward(
    from: &Handle<HopHandler>,
    host: &str,
    port: u16,
    budget: Duration,
) -> Result<TunnelIo, SqlDriverError> {
    let opening = from.channel_open_direct_tcpip(host, u32::from(port), "127.0.0.1", 0);
    match tokio_timeout(budget, opening).await {
        Ok(Ok(channel)) => Ok(channel.into_stream()),
        Ok(Err(e)) => Err(unreachable_hop(format!(
            "Could not forward to {host}:{port}: {e}"
        ))),
        Err(_) => Err(unreachable_hop(format!(
            "Timed out opening SSH channel to {host}:{port}."
        ))),
    }
}

/// What is left of a connect, of which one sign-in or channel gets at most `READY_TIMEOUT`.
fn time_left(deadline: Instant) -> Duration {
    deadline
        .saturating_duration_since(Instant::now())
        .min(READY_TIMEOUT)
}

/// An open multi-hop SSH tunnel whose final hop forwards `direct-tcpip` channels.
pub struct SshTunnel {
    identity: Value,
    hops: Arc<Vec<Handle<HopHandler>>>,
    closed: AtomicBool,
    /// The bastion stopped answering. Its streams may recover, but nothing new uses the tunnel.
    silent: AtomicBool,
}

impl SshTunnel {
    pub fn connect(config: &SshTunnelConfig) -> Result<Arc<Self>, SqlDriverError> {
        if config.hops.is_empty() || config.first_addrs.is_empty() {
            return Err(unreachable_hop("SSH tunnel has no hops configured.".into()));
        }
        // Fail fast on a bad private key before touching the network.
        if let SshAuthSpec::Key { pem, passphrase } = &config.auth {
            unlock_key(pem, passphrase.as_deref())?;
        }

        let deadline = Instant::now() + config.connect_timeout.max(Duration::from_secs(1));
        let hops = SSH_RUNTIME.block_on(async {
            let mut open = Vec::with_capacity(config.hops.len());
            for hop in &config.hops {
                let next = match open.last() {
                    None => {
                        let tcp = connect_first_hop_tcp(&config.first_addrs, time_left(deadline))
                            .await
                            .map_err(|e| unreachable_hop(format!("{}: {e}", hop_label(hop))))?;
                        open_hop(tcp, hop, &config.auth, deadline).await?
                    }
                    Some(from) => {
                        let io = forward(from, &hop.host, hop.port, time_left(deadline)).await?;
                        open_hop(io, hop, &config.auth, deadline).await?
                    }
                };
                open.push(next);
            }
            Ok::<_, SqlDriverError>(open)
        })?;

        Ok(Arc::new(Self {
            identity: config.identity(),
            hops: Arc::new(hops),
            closed: AtomicBool::new(false),
            silent: AtomicBool::new(false),
        }))
    }

    /// What tells a session through this tunnel from one of a connection edited since.
    pub fn identity(&self) -> &Value {
        &self.identity
    }

    pub fn is_alive(&self) -> bool {
        !self.closed.load(Ordering::SeqCst) && self.hops.iter().all(|h| !h.is_closed())
    }

    /// Opens an in-memory forwarded `direct-tcpip` channel to `target_host:target_port`.
    pub(crate) fn open_channel(
        self: &Arc<Self>,
        target_host: &str,
        target_port: u16,
        timeout: Duration,
    ) -> Result<TunnelStream, SqlDriverError> {
        let bastion = self
            .hops
            .last()
            .filter(|_| self.is_alive())
            .ok_or_else(|| unreachable_hop("The SSH tunnel closed.".into()))?;
        let budget = timeout.max(Duration::from_secs(1));
        let started = Instant::now();
        let io = SSH_RUNTIME.block_on(async {
            // A slow database also leaves the channel waiting; then the bastion still answers.
            let mut answered = false;
            let ping = bastion.send_ping();
            let opening = forward(bastion, target_host, target_port, budget);
            tokio::pin!(ping, opening);
            let opened = loop {
                tokio::select! {
                    biased;
                    _ = &mut ping, if !answered => answered = true,
                    opened = &mut opening => break opened,
                }
            };
            if opened.is_err() && !answered && started.elapsed() >= budget {
                self.silent.store(true, Ordering::SeqCst);
            }
            opened
        })?;
        Ok(TunnelStream::new(io, Arc::clone(self)))
    }

    pub fn close(&self) {
        if self.closed.swap(true, Ordering::SeqCst) {
            return;
        }
        let hops = Arc::clone(&self.hops);
        SSH_RUNTIME.spawn(async move {
            for hop in hops.iter().rev() {
                let _ = hop
                    .disconnect(russh::Disconnect::ByApplication, "", "en")
                    .await;
            }
        });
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
    let mut last = Err(io::ErrorKind::AddrNotAvailable.into());
    let deadline = Instant::now() + budget;
    for (index, addr) in addrs.iter().enumerate() {
        let left = deadline.saturating_duration_since(Instant::now());
        // One that never answers uses only its share of the time left.
        let share = left / (addrs.len() - index) as u32;
        last = match tokio_timeout(share, TokioTcpStream::connect(addr)).await {
            Ok(Ok(sock)) => {
                let _ = sock.set_nodelay(true);
                return Ok(sock);
            }
            Ok(Err(err)) => Err(err),
            Err(_) => Err(io::ErrorKind::TimedOut.into()),
        };
    }
    last
}

// --------------------------------------------------- Shared tunnel pool

#[derive(Default)]
pub struct SshTunnelPool {
    /// The tunnel of each connection, by connection ID.
    by_conn: Mutex<HashMap<String, Arc<TunnelSlot>>>,
}

/// One tunnel config of a connection, from before its sign-in until the connection goes.
struct TunnelSlot {
    fingerprint: String,
    /// The connection was edited or deleted.
    dropped: AtomicBool,
    /// Held while the tunnel opens, so runs that start together share one sign-in.
    state: Mutex<SlotState>,
}

#[derive(Default)]
struct SlotState {
    tunnel: Option<Arc<SshTunnel>>,
    /// The last sign-in that failed, for the runs that were waiting for it.
    failed: Option<(Instant, SqlDriverError)>,
}

impl TunnelSlot {
    fn open(&self, config: &SshTunnelConfig) -> Result<Arc<SshTunnel>, SqlDriverError> {
        let asked = Instant::now();
        let mut state = self.state.lock().expect("ssh tunnel slot mutex");
        if let Some((at, err)) = &state.failed
            && asked < *at
        {
            return Err(err.clone());
        }
        if let Some(tunnel) = state
            .tunnel
            .take()
            .filter(|t| t.is_alive() && !t.silent.load(Ordering::SeqCst))
        {
            return Ok(Arc::clone(state.tunnel.insert(tunnel)));
        }
        match SshTunnel::connect(config) {
            Ok(tunnel) => Ok(Arc::clone(state.tunnel.insert(tunnel))),
            Err(err) => {
                state.failed = Some((Instant::now(), err.clone()));
                Err(err)
            }
        }
    }

    fn end(&self) {
        self.dropped.store(true, Ordering::SeqCst);
        // A run that holds the lock sees `dropped` once it lets go, and closes the tunnel itself.
        if let Ok(mut state) = self.state.try_lock()
            && let Some(tunnel) = state.tunnel.take()
        {
            tunnel.close();
        }
    }
}

impl SshTunnelPool {
    /// The connection's tunnel, or a new one. A tunnel it replaces closes with its last stream, so
    /// a query that still runs through it can finish.
    pub fn acquire(
        &self,
        conn_id: &str,
        config: &SshTunnelConfig,
    ) -> Result<Arc<SshTunnel>, SqlDriverError> {
        let fingerprint = config.fingerprint();
        let slot = {
            let mut slots = self.by_conn.lock().expect("ssh pool mutex");
            match slots.get(conn_id) {
                Some(slot) if slot.fingerprint == fingerprint => Arc::clone(slot),
                _ => {
                    let slot = Arc::new(TunnelSlot {
                        fingerprint,
                        dropped: AtomicBool::new(false),
                        state: Mutex::default(),
                    });
                    slots.insert(conn_id.to_string(), Arc::clone(&slot));
                    slot
                }
            }
        };
        let tunnel = slot.open(config)?;
        if slot.dropped.load(Ordering::SeqCst) {
            tunnel.close();
            return Err(unreachable_hop(
                "The connection changed while its SSH tunnel opened.".into(),
            ));
        }
        Ok(tunnel)
    }

    pub fn drop_connection(&self, conn_id: &str) {
        let slot = self.by_conn.lock().expect("ssh pool mutex").remove(conn_id);
        if let Some(slot) = slot {
            slot.end();
        }
    }

    pub fn stop_all(&self) {
        let slots: Vec<_> = {
            let mut slots = self.by_conn.lock().expect("ssh pool mutex");
            slots.drain().map(|(_, slot)| slot).collect()
        };
        slots.iter().for_each(|slot| slot.end());
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use std::sync::atomic::{AtomicU64, AtomicUsize};

    use russh::keys::ssh_key::{LineEnding, PrivateKey};
    use russh::server::{self, Auth, ChannelOpenHandle, Msg, Session, VerifiedPublicKey};
    use tokio::net::TcpListener as TokioTcpListener;
    use tokio::sync::Notify;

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
        /// Takes half a second to accept any password.
        Slow,
        /// Ends the connection instead of answering.
        HangUp,
    }

    struct MockSshServerHandler {
        auth: MockSshAuth,
        attempts: Arc<AtomicUsize>,
    }

    impl server::Handler for MockSshServerHandler {
        type Error = russh::Error;

        async fn auth_password(
            &mut self,
            _user: &str,
            password: &str,
        ) -> Result<Auth, Self::Error> {
            self.attempts.fetch_add(1, Ordering::SeqCst);
            match &self.auth {
                MockSshAuth::Password(want) if password == want => Ok(Auth::Accept),
                MockSshAuth::Slow => {
                    tokio::time::sleep(Duration::from_millis(500)).await;
                    Ok(Auth::Accept)
                }
                MockSshAuth::HangUp => Err(russh::Error::Disconnect),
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
            if host_to_connect == "slow.test" {
                tokio::spawn(async move {
                    tokio::time::sleep(Duration::from_secs(5)).await;
                    drop(reply);
                });
                return Ok(());
            }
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
        attempts: Arc<AtomicUsize>,
        stop: Arc<Notify>,
    }

    impl MockSshServer {
        pub(crate) fn spawn(auth: MockSshAuth) -> Self {
            Self::spawn_with_keys(auth, &[Algorithm::Ed25519])
        }

        /// A server that holds one key of each algorithm; the last one is the one it reports.
        fn spawn_with_keys(auth: MockSshAuth, algorithms: &[Algorithm]) -> Self {
            let mut rng = TestRng::fresh();
            let keys: Vec<PrivateKey> = algorithms
                .iter()
                .map(|alg| PrivateKey::random(&mut rng, alg.clone()).expect("generate host key"))
                .collect();
            let host_pub = keys.last().expect("a host key").public_key().clone();
            let host_fingerprint = host_pub.fingerprint(HashAlg::Sha256).to_string();
            let host_key_type = host_pub.algorithm().as_str().to_string();

            let mut cfg = server::Config::default();
            cfg.auth_rejection_time = Duration::from_millis(50);
            cfg.auth_rejection_time_initial = Some(Duration::from_millis(0));
            cfg.keys = keys;
            let cfg = Arc::new(cfg);

            let attempts = Arc::new(AtomicUsize::new(0));
            let tries = Arc::clone(&attempts);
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
                        let handler = MockSshServerHandler {
                            auth: auth.clone(),
                            attempts: Arc::clone(&tries),
                        };
                        tokio::spawn(async move {
                            let _ = server::run_stream(c, stream, handler).await;
                        });
                    }
                });
                addr
            });

            Self {
                addr,
                host_fingerprint,
                host_key_type,
                attempts,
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

    fn password_auth() -> MockSshAuth {
        MockSshAuth::Password("pw".into())
    }

    pub(crate) fn config(
        hops: &[(&MockSshServer, Vec<KnownHostKey>)],
        auth: Option<SshAuthSpec>,
    ) -> SshTunnelConfig {
        SshTunnelConfig {
            hops: hops
                .iter()
                .map(|(server, known)| SshHopSpec {
                    host: "127.0.0.1".into(),
                    port: server.addr.port(),
                    user: "alice".into(),
                    known: known.clone(),
                })
                .collect(),
            first_addrs: vec![hops[0].0.addr],
            auth: auth.unwrap_or(SshAuthSpec::Password("pw".into())),
            connect_timeout: Duration::from_secs(5),
        }
    }

    pub(crate) fn other_key(key_type: &str) -> KnownHostKey {
        KnownHostKey {
            key_type: key_type.into(),
            fingerprint: format!("SHA256:{}", "A".repeat(43)),
            revoked: false,
        }
    }

    /// Echoes what one client sends, and ends when that client is gone.
    fn echo_target() -> (SocketAddr, std::thread::JoinHandle<()>) {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let echo = std::thread::spawn(move || {
            let (mut sock, _) = listener.accept().unwrap();
            let mut buf = [0u8; 32];
            while let Ok(n) = sock.read(&mut buf)
                && n > 0
            {
                sock.write_all(&buf[..n]).unwrap();
            }
        });
        (addr, echo)
    }

    fn assert_echoes(stream: &mut TunnelStream) {
        stream.write_all(b"hello-ssh").unwrap();
        let mut got = [0u8; 9];
        stream.read_exact(&mut got).unwrap();
        assert_eq!(&got, b"hello-ssh");
    }

    const WAIT: Duration = Duration::from_secs(5);

    #[test]
    fn ssh_tunnel_checks_host_keys_authenticates_key_and_forwards_multihop() {
        let (target, echo) = echo_target();
        let mut rng = TestRng::fresh();
        let client_key = PrivateKey::random(&mut rng, Algorithm::Ed25519).unwrap();
        let client_fp = client_key
            .public_key()
            .fingerprint(HashAlg::Sha256)
            .to_string();
        let auth = SshAuthSpec::Key {
            pem: client_key
                .encrypt(&mut rng, "pass123")
                .unwrap()
                .to_openssh(LineEnding::LF)
                .unwrap()
                .to_string(),
            passphrase: Some("pass123".into()),
        };
        let hop1 = MockSshServer::spawn(MockSshAuth::PublicKey(client_fp.clone()));
        let hop2 = MockSshServer::spawn(MockSshAuth::PublicKey(client_fp));

        let unknown = config(&[(&hop1, vec![])], Some(auth.clone()));
        let err = SshTunnel::connect(&unknown).err().unwrap();
        assert_eq!(err.fix, Some("ssh-host-unknown"));
        assert_eq!(
            err.host_key.as_ref().map(|k| k.fingerprint.as_str()),
            Some(hop1.host_fingerprint.as_str())
        );

        let changed = config(
            &[(&hop1, vec![other_key("ssh-ed25519")])],
            Some(auth.clone()),
        );
        let err = SshTunnel::connect(&changed).err().unwrap();
        assert_eq!(err.fix, Some("ssh-host-changed"));

        let hops = [
            (&hop1, vec![hop1.known_key()]),
            (&hop2, vec![hop2.known_key()]),
        ];
        let tunnel = SshTunnel::connect(&config(&hops, Some(auth))).expect("open the tunnel");
        let mut stream = tunnel
            .open_channel("127.0.0.1", target.port(), WAIT)
            .expect("open a channel");
        assert_echoes(&mut stream);
        stream.close();
        echo.join().unwrap();
    }

    #[test]
    fn a_server_with_several_host_keys_is_asked_for_the_known_one() {
        let p256 = Algorithm::Ecdsa {
            curve: ssh_key::EcdsaCurve::NistP256,
        };
        let server = MockSshServer::spawn_with_keys(password_auth(), &[Algorithm::Ed25519, p256]);
        SshTunnel::connect(&config(&[(&server, vec![server.known_key()])], None))
            .expect("the known key is trusted");

        // With no key of the known type, the server may be another machine.
        let rsa = config(&[(&server, vec![other_key("ssh-rsa")])], None);
        let err = SshTunnel::connect(&rsa).err().unwrap();
        assert_eq!(err.fix, Some("ssh-host-changed"), "{}", err.message);
    }

    #[test]
    fn a_dropped_stream_closes_its_channel() {
        let (target, echo) = echo_target();
        let server = MockSshServer::spawn(password_auth());
        let tunnel =
            SshTunnel::connect(&config(&[(&server, vec![server.known_key()])], None)).unwrap();
        let mut stream = tunnel
            .open_channel("127.0.0.1", target.port(), WAIT)
            .unwrap();
        assert_echoes(&mut stream);
        drop(stream);
        let until = Instant::now() + WAIT;
        while !echo.is_finished() && Instant::now() < until {
            std::thread::sleep(Duration::from_millis(10));
        }
        assert!(echo.is_finished(), "the target still holds the connection");
    }

    #[test]
    fn a_slow_channel_does_not_hold_up_the_tunnel() {
        let (target, echo) = echo_target();
        let server = MockSshServer::spawn(password_auth());
        let tunnel =
            SshTunnel::connect(&config(&[(&server, vec![server.known_key()])], None)).unwrap();
        let slow = {
            let tunnel = Arc::clone(&tunnel);
            std::thread::spawn(move || tunnel.open_channel("slow.test", 1, Duration::from_secs(3)))
        };
        std::thread::sleep(Duration::from_millis(200));
        let mut stream = tunnel
            .open_channel("127.0.0.1", target.port(), WAIT)
            .unwrap();
        assert_echoes(&mut stream);
        assert!(!slow.is_finished(), "the slow channel was waited for");
        assert!(slow.join().unwrap().is_err());
        drop(stream);
        echo.join().unwrap();
    }

    #[test]
    fn a_replaced_tunnel_stays_up_while_a_stream_uses_it() {
        let (target, echo) = echo_target();
        let server = MockSshServer::spawn(password_auth());
        let known = server.known_key();
        let pool = SshTunnelPool::default();
        let first = pool
            .acquire("conn", &config(&[(&server, vec![known.clone()])], None))
            .unwrap();
        let mut stream = first
            .open_channel("127.0.0.1", target.port(), WAIT)
            .unwrap();
        drop(first);
        let more_keys = config(&[(&server, vec![known, other_key("ssh-rsa")])], None);
        pool.acquire("conn", &more_keys).unwrap();
        assert_echoes(&mut stream);
        drop(stream);
        echo.join().unwrap();
    }

    #[test]
    fn runs_that_start_together_share_one_sign_in() {
        for (auth, signs_in) in [
            (MockSshAuth::Slow, true),
            (MockSshAuth::Password("another".into()), false),
        ] {
            let server = MockSshServer::spawn(auth);
            let config = config(&[(&server, vec![server.known_key()])], None);
            let pool = SshTunnelPool::default();
            std::thread::scope(|scope| {
                let runs = [(); 3].map(|()| scope.spawn(|| pool.acquire("conn", &config)));
                for run in runs {
                    assert_eq!(run.join().unwrap().is_ok(), signs_in);
                }
            });
            assert_eq!(server.attempts.load(Ordering::SeqCst), 1);
        }
    }

    #[test]
    fn a_connection_deleted_during_its_sign_in_keeps_no_tunnel() {
        let server = MockSshServer::spawn(MockSshAuth::Slow);
        let config = config(&[(&server, vec![server.known_key()])], None);
        let pool = SshTunnelPool::default();
        std::thread::scope(|scope| {
            let run = scope.spawn(|| pool.acquire("conn", &config));
            while server.attempts.load(Ordering::SeqCst) == 0 {
                std::thread::sleep(Duration::from_millis(5));
            }
            pool.drop_connection("conn");
            assert!(run.join().unwrap().is_err());
        });
        assert!(pool.by_conn.lock().unwrap().is_empty());
    }

    #[test]
    fn a_connection_that_drops_during_the_sign_in_is_not_a_refused_secret() {
        let server = MockSshServer::spawn(MockSshAuth::HangUp);
        let config = config(&[(&server, vec![server.known_key()])], None);
        let err = SshTunnel::connect(&config).err().unwrap();
        assert_eq!(err.fix, Some("ssh-unreachable"), "{}", err.message);
    }

    #[test]
    fn a_bastion_address_that_never_answers_leaves_time_for_the_next() {
        let server = MockSshServer::spawn(password_auth());
        let mut config = config(&[(&server, vec![server.known_key()])], None);
        // Nothing answers in this documentation network.
        config
            .first_addrs
            .insert(0, "192.0.2.1:22".parse().unwrap());
        config.connect_timeout = Duration::from_secs(2);
        SshTunnel::connect(&config).expect("the second address answers");
    }

    /// Forwards to `to` until the network of its open connections is cut; new ones work.
    fn cuttable_proxy(to: SocketAddr) -> (SocketAddr, Arc<AtomicUsize>) {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let cuts = Arc::new(AtomicUsize::new(0));
        let seen = Arc::clone(&cuts);
        std::thread::spawn(move || {
            while let Ok((near, _)) = listener.accept() {
                let far = std::net::TcpStream::connect(to).unwrap();
                let pairs = [
                    (near.try_clone().unwrap(), far.try_clone().unwrap()),
                    (far, near),
                ];
                for (mut from, mut into) in pairs {
                    let cuts = Arc::clone(&seen);
                    let born = cuts.load(Ordering::SeqCst);
                    std::thread::spawn(move || {
                        let mut buf = [0u8; 4096];
                        while let Ok(n) = from.read(&mut buf)
                            && n > 0
                        {
                            if cuts.load(Ordering::SeqCst) == born {
                                let _ = into.write_all(&buf[..n]);
                            }
                        }
                    });
                }
            }
        });
        (addr, cuts)
    }

    #[test]
    fn a_tunnel_whose_bastion_stopped_answering_is_replaced() {
        let server = MockSshServer::spawn(password_auth());
        let (proxy, cuts) = cuttable_proxy(server.addr);
        let mut config = config(&[(&server, vec![server.known_key()])], None);
        config.first_addrs = vec![proxy];
        let pool = SshTunnelPool::default();
        let first = pool.acquire("conn", &config).unwrap();
        let second = Duration::from_secs(1);

        // A database that does not answer says nothing about the bastion.
        assert!(first.open_channel("slow.test", 1, second).is_err());
        assert!(Arc::ptr_eq(&first, &pool.acquire("conn", &config).unwrap()));

        cuts.fetch_add(1, Ordering::SeqCst);
        assert!(first.open_channel("slow.test", 1, second).is_err());
        let next = pool.acquire("conn", &config).unwrap();
        assert!(!Arc::ptr_eq(&first, &next));
        assert!(next.is_alive());
    }
}
