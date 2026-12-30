use std::collections::{BTreeMap, BTreeSet};
use std::env;
use std::fs;
use std::io::{ErrorKind, Read};
use std::path::{Path, PathBuf};
use std::sync::atomic::{Ordering, compiler_fence};
use std::sync::{Arc, Mutex, MutexGuard, mpsc};
use std::thread;
use std::time::Duration;

use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use crate::ipc::{generate_uuid_v4, write_private_file_atomic};

struct SecretString(String);

impl SecretString {
    fn as_str(&self) -> &str {
        &self.0
    }
}

impl Drop for SecretString {
    fn drop(&mut self) {
        // Zeroize plaintext secret bytes before releasing heap allocation.
        let bytes = unsafe { self.0.as_bytes_mut() };
        for b in bytes.iter_mut() {
            unsafe { std::ptr::write_volatile(b, 0) };
        }
        compiler_fence(Ordering::SeqCst);
    }
}

const MAX_SECRET_VALUE_LENGTH: usize = 64 * 1024;
const MAX_SECRETS: usize = 512;
const MAX_INDEX_BYTES: usize = 256 * 1024;
const MAIN_ONLY_PREFIX: &str = "db.";
const SECRETS_DIR_NAME: &str = "secrets";
const INDEX_FILE_NAME: &str = "index.json";
const INDEX_LOCK_NAME: &str = "index.lock";
/// First credential of a value split over several, followed by `slot:count:nonce`.
const CHUNK_HEADER: &str = "lingua-chunked-v1:";
/// The OS store is probed at startup, so a stuck provider may not hold the window back.
const PROBE_TIMEOUT: Duration = Duration::from_secs(4);

pub fn is_valid_secret_value(val: &str) -> bool {
    val.encode_utf16().count() <= MAX_SECRET_VALUE_LENGTH
}

pub trait KeyringBackend: Send + Sync {
    fn backend_name(&self) -> &'static str;
    /// Whether the store can keep secrets at all; must never ask the user to unlock it.
    fn is_available(&self) -> bool {
        true
    }
    /// Largest value of one credential in UTF-16 units, when the OS has such a limit.
    fn max_value_units(&self) -> Option<usize> {
        None
    }
    fn set(&self, service: &str, account: &str, value: &str) -> Result<(), String>;
    fn get(&self, service: &str, account: &str) -> Result<Option<String>, String>;
    fn delete(&self, service: &str, account: &str) -> Result<bool, String>;
}

struct OsKeyringBackend;

impl KeyringBackend for OsKeyringBackend {
    fn backend_name(&self) -> &'static str {
        if cfg!(target_os = "macos") {
            "macos-keychain"
        } else if cfg!(target_os = "windows") {
            "windows-credential-manager"
        } else {
            "secret-service"
        }
    }

    #[cfg(all(unix, not(target_os = "macos")))]
    fn is_available(&self) -> bool {
        // Nothing is stored under this account, so the search has no item to unlock. `NoEntry`
        // proves that a provider answered and that it has the default collection writes need.
        self.get("dev.linguacode.lingua-rust.probe", "availability")
            .is_ok()
    }

    fn max_value_units(&self) -> Option<usize> {
        // CRED_MAX_CREDENTIAL_BLOB_SIZE is 2560 bytes.
        cfg!(target_os = "windows").then_some(1280)
    }

    fn set(&self, service: &str, account: &str, value: &str) -> Result<(), String> {
        let entry = keyring::Entry::new(service, account).map_err(|e| e.to_string())?;
        entry.set_password(value).map_err(|e| e.to_string())
    }

    fn get(&self, service: &str, account: &str) -> Result<Option<String>, String> {
        let entry = keyring::Entry::new(service, account).map_err(|e| e.to_string())?;
        match entry.get_password() {
            Ok(val) => Ok(Some(val)),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(err) => Err(err.to_string()),
        }
    }

    fn delete(&self, service: &str, account: &str) -> Result<bool, String> {
        let entry = keyring::Entry::new(service, account).map_err(|e| e.to_string())?;
        match entry.delete_credential() {
            Ok(()) => Ok(true),
            Err(keyring::Error::NoEntry) => Ok(false),
            Err(err) => Err(err.to_string()),
        }
    }
}

fn answers_in_time(backend: &Arc<dyn KeyringBackend>, limit: Duration) -> bool {
    let (tx, rx) = mpsc::channel();
    let backend = Arc::clone(backend);
    thread::spawn(move || tx.send(backend.is_available()));
    rx.recv_timeout(limit).unwrap_or(false)
}

/// Splits on character boundaries into pieces of at most `limit` UTF-16 units.
fn split_units(value: &str, limit: usize) -> Vec<&str> {
    let mut pieces = Vec::new();
    let (mut start, mut units) = (0, 0);
    for (at, ch) in value.char_indices() {
        if units + ch.len_utf16() > limit {
            pieces.push(&value[start..at]);
            (start, units) = (at, 0);
        }
        units += ch.len_utf16();
    }
    pieces.push(&value[start..]);
    pieces
}

/// A surrogate pair can leave one unit of each piece unused.
fn max_chunks(limit: usize) -> usize {
    MAX_SECRET_VALUE_LENGTH.div_ceil(limit - 1)
}

fn parse_chunk_header(raw: &str) -> Option<(char, usize)> {
    let mut parts = raw.strip_prefix(CHUNK_HEADER)?.split(':');
    let slot = match parts.next()? {
        "a" => 'a',
        "b" => 'b',
        _ => return None,
    };
    Some((slot, parts.next()?.parse().ok()?))
}

/// One secret in the OS store. A value over the credential limit goes into the slot that is not in
/// use, and rewriting the header credential switches to it, so a failed write keeps the old value.
struct StoredValue<'a> {
    backend: &'a dyn KeyringBackend,
    service: &'a str,
    id: &'a str,
}

impl StoredValue<'_> {
    /// `~` cannot appear in a secret id, so a chunk never collides with another secret.
    fn chunk_account(&self, slot: char, n: usize) -> String {
        format!("{}~{slot}{n}", self.id)
    }

    /// Pieces are written upwards and deleted downwards, so piece 0 is there while any piece is.
    fn clear_slot(&self, slot: char, limit: usize) -> Result<(), String> {
        let first = self.chunk_account(slot, 0);
        if self.backend.get(self.service, &first)?.is_none() {
            return Ok(());
        }
        for n in (0..max_chunks(limit)).rev() {
            self.backend
                .delete(self.service, &self.chunk_account(slot, n))?;
        }
        Ok(())
    }

    /// On error the old value is intact; `Err(true)` means that new pieces were left behind.
    fn write(&self, value: &str) -> Result<(), bool> {
        let Some(limit) = self.backend.max_value_units() else {
            return self
                .backend
                .set(self.service, self.id, value)
                .map_err(|_| false);
        };
        let current = self
            .backend
            .get(self.service, self.id)
            .map_err(|_| false)?
            .map(SecretString);
        let used = current.and_then(|raw| parse_chunk_header(raw.as_str()));
        let pieces = split_units(value, limit);
        let slot = if pieces.len() == 1 && !value.starts_with(CHUNK_HEADER) {
            self.backend
                .set(self.service, self.id, value)
                .map_err(|_| false)?;
            None
        } else {
            let slot = if used.is_some_and(|(slot, _)| slot == 'a') {
                'b'
            } else {
                'a'
            };
            self.clear_slot(slot, limit).map_err(|_| false)?;
            let header = format!(
                "{CHUNK_HEADER}{slot}:{}:{}",
                pieces.len(),
                generate_uuid_v4()
            );
            pieces
                .iter()
                .enumerate()
                .try_for_each(|(n, piece)| {
                    self.backend
                        .set(self.service, &self.chunk_account(slot, n), piece)
                })
                .and_then(|()| self.backend.set(self.service, self.id, &header))
                .map_err(|_| self.clear_slot(slot, limit).is_err())?;
            Some(slot)
        };
        // Nothing points at the other pieces now; the next write or delete retries what stays.
        for stale in ['a', 'b'] {
            if Some(stale) != slot {
                let _ = self.clear_slot(stale, limit);
            }
        }
        Ok(())
    }

    fn read(&self) -> Result<Option<String>, String> {
        let header = self.backend.get(self.service, self.id)?;
        let Some(limit) = self.backend.max_value_units() else {
            return Ok(header);
        };
        let Some(mut header) = header else {
            return Ok(None);
        };
        // An overwrite can replace the pieces mid-read; an unchanged header proves it did not.
        for _ in 0..3 {
            let Some((slot, count)) = parse_chunk_header(&header) else {
                return Ok(Some(header));
            };
            let mut pieces = Vec::new();
            for n in 0..count.min(max_chunks(limit)) {
                let piece = self
                    .backend
                    .get(self.service, &self.chunk_account(slot, n))?;
                pieces.extend(piece.map(SecretString));
            }
            let Some(now) = self.backend.get(self.service, self.id)? else {
                return Ok(None);
            };
            if now == header {
                if pieces.len() != count {
                    break;
                }
                return Ok(Some(pieces.iter().map(SecretString::as_str).collect()));
            }
            header = now;
        }
        Err("incomplete secret".to_string())
    }

    fn purge(&self) -> Result<(), String> {
        self.backend.delete(self.service, self.id)?;
        if let Some(limit) = self.backend.max_value_units() {
            self.clear_slot('a', limit)?;
            self.clear_slot('b', limit)?;
        }
        Ok(())
    }
}

fn is_safe_segment(seg: &str) -> bool {
    !seg.is_empty()
        && seg.len() <= 80
        && seg
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

pub fn is_valid_secret_id(id: &str) -> bool {
    let parts: Vec<&str> = id.split('.').collect();
    if parts.len() < 2 || parts.len() > 4 {
        return false;
    }
    if !matches!(parts[0], "ai" | "http-env" | "db") {
        return false;
    }
    parts[1..].iter().all(|seg| is_safe_segment(seg))
}

pub fn is_valid_secret_prefix(prefix: &str) -> bool {
    let Some(without_trailing) = prefix.strip_suffix('.') else {
        return false;
    };
    let parts: Vec<&str> = without_trailing.split('.').collect();
    if parts.is_empty() || parts.len() > 3 {
        return false;
    }
    if !matches!(parts[0], "ai" | "http-env" | "db") {
        return false;
    }
    parts[1..].iter().all(|seg| is_safe_segment(seg))
}

fn is_renderer_secret_id(id: &str) -> bool {
    is_valid_secret_id(id) && !id.starts_with(MAIN_ONLY_PREFIX)
}

fn is_renderer_secret_prefix(prefix: &str) -> bool {
    is_valid_secret_prefix(prefix) && !prefix.starts_with(MAIN_ONLY_PREFIX)
}

fn canonicalize_existing_ancestor(path: &Path) -> PathBuf {
    if let Ok(c) = fs::canonicalize(path) {
        return c;
    }
    let mut missing = Vec::new();
    let mut cur = path.to_path_buf();
    while !cur.exists() {
        let Some(name) = cur.file_name() else {
            return path.to_path_buf();
        };
        missing.push(name.to_os_string());
        if !cur.pop() {
            return path.to_path_buf();
        }
    }
    let mut resolved = fs::canonicalize(&cur).unwrap_or(cur);
    for seg in missing.into_iter().rev() {
        resolved.push(seg);
    }
    resolved
}

fn profile_service_name(user_data_dir: &Path) -> String {
    let canonical = canonicalize_existing_ancestor(user_data_dir);
    let mut hasher = Sha256::new();
    hasher.update(canonical.to_string_lossy().as_bytes());
    let digest = hasher.finalize();
    let mut hex = String::with_capacity(12);
    for byte in &digest[..6] {
        use std::fmt::Write as _;
        let _ = write!(&mut hex, "{byte:02x}");
    }
    format!("dev.linguacode.lingua-rust.{hex}")
}

fn should_use_os_keyring(allow_os_keyring: bool) -> bool {
    if cfg!(test) || !allow_os_keyring {
        return false;
    }
    if env::var("LINGUA_SECRET_STORE")
        .ok()
        .is_some_and(|v| v.eq_ignore_ascii_case("session"))
    {
        return false;
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        // Linux Secret Service requires a non-empty D-Bus user session address.
        if env::var_os("DBUS_SESSION_BUS_ADDRESS").is_none_or(|v| v.is_empty()) {
            return false;
        }
    }
    true
}

/// `Ok(None)` when there is no index yet. Anything unexpected is an error, because writing the ids
/// that could be read would drop the rest.
fn load_index(index_path: &Path) -> Result<Option<BTreeSet<String>>, String> {
    let file = match fs::File::open(index_path) {
        Ok(file) => file,
        Err(err) if err.kind() == ErrorKind::NotFound => return Ok(None),
        Err(err) => return Err(err.to_string()),
    };
    let mut raw = String::new();
    file.take((MAX_INDEX_BYTES + 1) as u64)
        .read_to_string(&mut raw)
        .map_err(|err| err.to_string())?;
    let damaged = || "damaged secret index".to_string();
    let parsed: Value = serde_json::from_str(&raw).map_err(|_| damaged())?;
    let ids = parsed["ids"]
        .as_array()
        .filter(|ids| parsed["version"] == 1 && ids.len() <= MAX_SECRETS)
        .ok_or_else(damaged)?;
    ids.iter()
        .map(|id| {
            id.as_str()
                .filter(|id| is_valid_secret_id(id))
                .map(str::to_string)
        })
        .collect::<Option<_>>()
        .map(Some)
        .ok_or_else(damaged)
}

/// Waits for every other app instance on this profile. The lock ends when the file is dropped.
/// Lock order: the connection catalog first, then the secret index.
pub fn lock_across_instances(path: &Path) -> Result<fs::File, String> {
    let file = fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .write(true)
        .open(path)
        .map_err(|err| err.to_string())?;
    file.lock().map_err(|err| err.to_string())?;
    Ok(file)
}

fn create_index_dir(index_path: &Path) -> Result<(), String> {
    let Some(parent) = index_path.parent() else {
        return Ok(());
    };
    fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(parent, fs::Permissions::from_mode(0o700))
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

fn persist_index(index_path: &Path, ids: &BTreeSet<String>) -> Result<(), String> {
    let payload = json!({
        "version": 1,
        "ids": ids.iter().collect::<Vec<_>>(),
    });
    let text = serde_json::to_string_pretty(&payload).map_err(|e| e.to_string())?;
    write_private_file_atomic(index_path, format!("{text}\n").as_bytes())
}

pub struct SecretVault {
    service_name: String,
    index_path: Option<PathBuf>,
    backend: Option<Arc<dyn KeyringBackend>>,
    /// Persisted secret IDs (never values) so `list` and `has` never prompt the OS keychain.
    /// Never held across a keychain call, which can wait on an unlock prompt.
    persisted_ids: Mutex<BTreeSet<String>>,
    /// Serializes writes, keychain calls included.
    write_lock: Mutex<()>,
    /// In-memory secrets for session-only mode.
    session_entries: Mutex<BTreeMap<String, SecretString>>,
}

impl Default for SecretVault {
    fn default() -> Self {
        Self::session_only()
    }
}

impl SecretVault {
    /// Session-only in-memory vault (used by tests and `--smoke-probe` to avoid OS keychain prompts).
    pub fn session_only() -> Self {
        Self {
            service_name: "dev.linguacode.lingua-rust.session".to_string(),
            index_path: None,
            backend: None,
            persisted_ids: Mutex::new(BTreeSet::new()),
            write_lock: Mutex::new(()),
            session_entries: Mutex::new(BTreeMap::new()),
        }
    }

    /// Persistent vault backed by the OS keychain when available, falling back to session-only mode.
    pub fn new(user_data_dir: &Path, allow_os_keyring: bool) -> Self {
        let backend: Option<Arc<dyn KeyringBackend>> =
            should_use_os_keyring(allow_os_keyring).then(|| Arc::new(OsKeyringBackend) as _);
        Self::open(user_data_dir, backend, PROBE_TIMEOUT)
    }

    /// A session vault still knows the ids an earlier keychain session left on this profile.
    fn open(
        user_data_dir: &Path,
        backend: Option<Arc<dyn KeyringBackend>>,
        probe_timeout: Duration,
    ) -> Self {
        let index_path = user_data_dir.join(SECRETS_DIR_NAME).join(INDEX_FILE_NAME);
        let persisted_ids = load_index(&index_path).ok().flatten().unwrap_or_default();
        Self {
            service_name: profile_service_name(user_data_dir),
            index_path: Some(index_path),
            backend: backend.filter(|backend| answers_in_time(backend, probe_timeout)),
            persisted_ids: Mutex::new(persisted_ids),
            write_lock: Mutex::new(()),
            session_entries: Mutex::new(BTreeMap::new()),
        }
    }

    #[cfg(test)]
    pub fn with_backend(user_data_dir: &Path, backend: Arc<dyn KeyringBackend>) -> Self {
        Self::open(user_data_dir, Some(backend), PROBE_TIMEOUT)
    }

    fn cached_ids(&self) -> MutexGuard<'_, BTreeSet<String>> {
        self.persisted_ids.lock().expect("persisted_ids mutex")
    }

    /// The ids on disk, where another instance may have written since; `None` if the file is missing.
    fn load_ids(&self) -> Result<Option<BTreeSet<String>>, String> {
        match &self.index_path {
            Some(path) => load_index(path),
            None => Ok(Some(BTreeSet::new())),
        }
    }

    fn read_ids(&self) -> Result<BTreeSet<String>, String> {
        Ok(self
            .load_ids()?
            .unwrap_or_else(|| self.cached_ids().clone()))
    }

    fn write_ids(&self, ids: &BTreeSet<String>) -> Result<(), String> {
        self.index_path
            .as_ref()
            .map_or(Ok(()), |path| persist_index(path, ids))
    }

    fn lock_index(&self) -> Result<Option<fs::File>, String> {
        let Some(path) = &self.index_path else {
            return Ok(None);
        };
        create_index_dir(path)?;
        lock_across_instances(&path.with_file_name(INDEX_LOCK_NAME)).map(Some)
    }

    /// Picks up ids that another instance stored.
    pub fn refresh_ids(&self) {
        let _write = self.write_lock.lock().expect("vault write mutex");
        if let Ok(Some(ids)) = self.load_ids() {
            *self.cached_ids() = ids;
        }
    }

    fn stored<'a>(&'a self, backend: &'a Arc<dyn KeyringBackend>, id: &'a str) -> StoredValue<'a> {
        StoredValue {
            backend: backend.as_ref(),
            service: &self.service_name,
            id,
        }
    }

    /// Every id the OS store may hold under `base`, itself included, in either mode.
    pub fn stored_ids_under(&self, base: &str) -> Result<Vec<String>, String> {
        let mut ids: Vec<String> = self.read_ids()?.into_iter().collect();
        ids.retain(|id| {
            id.strip_prefix(base)
                .is_some_and(|rest| rest.is_empty() || rest.starts_with('.'))
        });
        Ok(ids)
    }

    pub fn is_encrypted(&self) -> bool {
        self.backend.is_some()
    }

    pub fn mode_str(&self) -> &'static str {
        if self.is_encrypted() {
            "encrypted"
        } else {
            "session"
        }
    }

    pub fn status(&self) -> Value {
        if let Some(ref backend) = self.backend {
            json!({
                "mode": "encrypted",
                "backend": backend.backend_name(),
            })
        } else {
            json!({ "mode": "session" })
        }
    }

    pub fn handle_invoke(&self, channel: &str, args: &[Value]) -> Option<Result<Value, String>> {
        match channel {
            "secrets:status" => Some(Ok(self.status())),
            "secrets:set" => Some(Ok(self.set_renderer(args))),
            "secrets:get" => Some(Ok(self.get_renderer(args))),
            "secrets:delete" => Some(Ok(self.delete_renderer(args))),
            "secrets:list" => Some(Ok(self.list_renderer(args))),
            _ => None,
        }
    }

    /// Main-process write (allows `db.*` as well as renderer namespaces).
    pub fn set_internal(&self, id: &str, val: &str) -> Result<&'static str, &'static str> {
        if !is_valid_secret_id(id) {
            return Err("invalid-id");
        }
        if !is_valid_secret_value(val) {
            return Err("invalid-value");
        }
        if let Some(ref backend) = self.backend {
            let _write = self.write_lock.lock().expect("vault write mutex");
            let _index = self.lock_index().map_err(|_| "write-failed")?;
            let mut ids = self.read_ids().map_err(|_| "write-failed")?;
            let is_new = !ids.contains(id);
            if is_new && ids.len() >= MAX_SECRETS {
                return Err("write-failed");
            }
            // The id goes first: an id without a value is harmless, a value without an id is lost.
            ids.insert(id.to_string());
            if is_new || self.index_path.as_ref().is_some_and(|p| !p.is_file()) {
                self.write_ids(&ids).map_err(|_| "write-failed")?;
            }
            let written = self.stored(backend, id).write(val);
            if is_new && written == Err(false) {
                ids.remove(id);
                let _ = self.write_ids(&ids);
            }
            *self.cached_ids() = ids;
            written.map_err(|_| "write-failed")?;
            Ok("encrypted")
        } else {
            let mut entries = self.session_entries.lock().expect("secrets mutex");
            if !entries.contains_key(id) && entries.len() >= MAX_SECRETS {
                return Err("write-failed");
            }
            entries.insert(id.to_string(), SecretString(val.to_string()));
            Ok("session")
        }
    }

    /// Main-process read (allows `db.*`).
    #[allow(dead_code)]
    pub fn get_internal(&self, id: &str) -> Option<String> {
        if !is_valid_secret_id(id) {
            return None;
        }
        if let Some(ref backend) = self.backend {
            let ids = self
                .read_ids()
                .unwrap_or_else(|_| self.cached_ids().clone());
            if !ids.contains(id) {
                return None;
            }
            self.stored(backend, id).read().ok().flatten()
        } else {
            self.session_entries
                .lock()
                .expect("secrets mutex")
                .get(id)
                .map(|v| v.as_str().to_string())
        }
    }

    /// Metadata-only presence check (never triggers an OS keychain decrypt prompt).
    pub fn has_internal(&self, id: &str) -> bool {
        if !is_valid_secret_id(id) {
            return false;
        }
        if self.backend.is_some() {
            self.cached_ids().contains(id)
        } else {
            self.session_entries
                .lock()
                .expect("secrets mutex")
                .contains_key(id)
        }
    }

    /// Main-process delete (allows `db.*`). Idempotent for valid absent IDs; returns `Err` when
    /// the OS keyring or index persistence fails, or a session vault cannot reach the stored copy,
    /// so callers never assume a secret was purged.
    pub fn delete_internal(&self, id: &str) -> Result<bool, &'static str> {
        self.delete_stored(id, false)
    }

    /// Deletes an id that a saved record names. The index can be lost, rebuilt or damaged, so what
    /// it says about such an id does not count.
    pub fn delete_named(&self, id: &str) -> Result<bool, &'static str> {
        self.delete_stored(id, true)
    }

    fn delete_stored(&self, id: &str, named: bool) -> Result<bool, &'static str> {
        if !is_valid_secret_id(id) {
            return Err("invalid-id");
        }
        self.session_entries
            .lock()
            .expect("secrets mutex")
            .remove(id);
        let _write = self.write_lock.lock().expect("vault write mutex");
        if !named {
            let on_disk = self.load_ids().map_err(|_| "delete-failed")?;
            let ids = on_disk.unwrap_or_else(|| self.cached_ids().clone());
            // A rebuilt index can miss older ids, so with a backend the keychain decides.
            if !ids.contains(id) && self.backend.is_none() {
                *self.cached_ids() = ids;
                return Ok(true);
            }
        }
        let _index = self.lock_index().map_err(|_| "delete-failed")?;
        let purged = self
            .backend
            .as_ref()
            .is_some_and(|backend| self.stored(backend, id).purge().is_ok());
        let outcome = if purged {
            Ok(true)
        } else {
            Err("delete-failed")
        };
        let Ok(mut ids) = self.read_ids() else {
            return outcome;
        };
        // The record may be about to drop this id, so the index keeps it for a retry.
        let changed = if purged {
            ids.remove(id)
        } else {
            named && ids.len() < MAX_SECRETS && ids.insert(id.to_string())
        };
        if changed {
            self.write_ids(&ids).map_err(|_| "write-failed")?;
        }
        *self.cached_ids() = ids;
        outcome
    }

    fn list_internal(&self, prefix: &str) -> Vec<String> {
        if !is_valid_secret_prefix(prefix) {
            return Vec::new();
        }
        let mut merged = BTreeSet::new();
        for key in self
            .session_entries
            .lock()
            .expect("secrets mutex")
            .keys()
            .filter(|k| k.starts_with(prefix))
        {
            merged.insert(key.clone());
        }
        for key in self.cached_ids().iter().filter(|k| k.starts_with(prefix)) {
            merged.insert(key.clone());
        }
        merged.into_iter().collect()
    }

    fn set_renderer(&self, args: &[Value]) -> Value {
        let Some(id) = args.first().and_then(Value::as_str) else {
            return json!({ "ok": false, "reason": "invalid-id" });
        };
        if !is_renderer_secret_id(id) {
            return json!({ "ok": false, "reason": "invalid-id" });
        }
        let Some(val) = args.get(1).and_then(Value::as_str) else {
            return json!({ "ok": false, "reason": "invalid-value" });
        };
        match self.set_internal(id, val) {
            Ok(mode) => json!({ "ok": true, "mode": mode }),
            Err(reason) => json!({ "ok": false, "reason": reason }),
        }
    }

    fn get_renderer(&self, args: &[Value]) -> Value {
        let Some(id) = args.first().and_then(Value::as_str) else {
            return Value::Null;
        };
        if !is_renderer_secret_id(id) {
            return Value::Null;
        }
        match self.get_internal(id) {
            Some(v) => Value::String(v),
            None => Value::Null,
        }
    }

    fn delete_renderer(&self, args: &[Value]) -> Value {
        let Some(id) = args.first().and_then(Value::as_str) else {
            return json!({ "ok": false });
        };
        if !is_renderer_secret_id(id) {
            return json!({ "ok": false });
        }
        json!({ "ok": self.delete_internal(id).is_ok() })
    }

    fn list_renderer(&self, args: &[Value]) -> Value {
        let Some(prefix) = args.first().and_then(Value::as_str) else {
            return Value::Array(Vec::new());
        };
        if !is_renderer_secret_prefix(prefix) {
            return Value::Array(Vec::new());
        }
        Value::Array(
            self.list_internal(prefix)
                .into_iter()
                .map(Value::String)
                .collect(),
        )
    }
}

#[cfg(test)]
pub(crate) mod test_support {
    use super::*;

    #[derive(Default)]
    pub struct MockKeyringBackend {
        pub entries: Mutex<BTreeMap<(String, String), String>>,
        pub fail_writes: Mutex<bool>,
        pub fail_deletes: Mutex<bool>,
        /// Writes allowed before the keychain locks.
        pub writes_left: Mutex<Option<usize>>,
        /// Existing credentials that can be deleted before the keychain locks.
        pub deletes_left: Mutex<Option<usize>>,
        /// Largest value one credential takes, in UTF-16 units.
        pub limit: Option<usize>,
        pub calls: Mutex<Vec<String>>,
        /// A test that holds this keeps every write waiting, like an unlock prompt.
        pub prompt: Mutex<()>,
    }

    impl MockKeyringBackend {
        pub fn values(&self) -> Vec<String> {
            let mut values: Vec<String> = self.entries.lock().unwrap().values().cloned().collect();
            values.sort();
            values
        }

        fn log(&self, op: &str, account: &str) {
            self.calls.lock().unwrap().push(format!("{op} {account}"));
        }
    }

    impl KeyringBackend for MockKeyringBackend {
        fn backend_name(&self) -> &'static str {
            "mock-keychain"
        }

        fn max_value_units(&self) -> Option<usize> {
            self.limit
        }

        fn set(&self, service: &str, account: &str, value: &str) -> Result<(), String> {
            self.log("set", account);
            let _prompt = self.prompt.lock().expect("prompt mutex");
            if *self.fail_writes.lock().expect("fail_writes mutex") {
                return Err("keychain locked".to_string());
            }
            if let Some(left) = self.writes_left.lock().unwrap().as_mut() {
                if *left == 0 {
                    return Err("keychain locked".to_string());
                }
                *left -= 1;
            }
            if self
                .limit
                .is_some_and(|limit| value.encode_utf16().count() > limit)
            {
                return Err("value too long".to_string());
            }
            self.entries.lock().expect("mock entries").insert(
                (service.to_string(), account.to_string()),
                value.to_string(),
            );
            Ok(())
        }

        fn get(&self, service: &str, account: &str) -> Result<Option<String>, String> {
            self.log("get", account);
            Ok(self
                .entries
                .lock()
                .expect("mock entries")
                .get(&(service.to_string(), account.to_string()))
                .cloned())
        }

        fn delete(&self, service: &str, account: &str) -> Result<bool, String> {
            self.log("delete", account);
            if *self.fail_deletes.lock().expect("fail_deletes mutex") {
                return Err("keychain locked".to_string());
            }
            let key = (service.to_string(), account.to_string());
            let mut entries = self.entries.lock().expect("mock entries");
            if entries.contains_key(&key)
                && let Some(left) = self.deletes_left.lock().unwrap().as_mut()
            {
                if *left == 0 {
                    return Err("keychain locked".to_string());
                }
                *left -= 1;
            }
            Ok(entries.remove(&key).is_some())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::test_support::MockKeyringBackend;
    use super::*;

    #[test]
    fn stores_lists_and_deletes_renderer_secrets_while_blocking_db_namespace() {
        let vault = SecretVault::session_only();

        assert_eq!(
            vault.handle_invoke("secrets:status", &[]).unwrap().unwrap(),
            json!({ "mode": "session" })
        );

        assert_eq!(
            vault
                .handle_invoke("secrets:set", &[json!("ai.api-key"), json!("sk-test")])
                .unwrap()
                .unwrap(),
            json!({ "ok": true, "mode": "session" })
        );
        assert_eq!(
            vault
                .handle_invoke(
                    "secrets:set",
                    &[json!("http-env.dev.token"), json!("tok-1")]
                )
                .unwrap()
                .unwrap(),
            json!({ "ok": true, "mode": "session" })
        );
        assert_eq!(
            vault
                .handle_invoke("secrets:get", &[json!("ai.api-key")])
                .unwrap()
                .unwrap(),
            json!("sk-test")
        );
        assert_eq!(
            vault
                .handle_invoke("secrets:list", &[json!("http-env.")])
                .unwrap()
                .unwrap(),
            json!(["http-env.dev.token"])
        );

        // Main-only `db.` namespace is blocked from renderer.
        assert_eq!(
            vault
                .handle_invoke("secrets:set", &[json!("db.prod"), json!("secret")])
                .unwrap()
                .unwrap(),
            json!({ "ok": false, "reason": "invalid-id" })
        );
        assert_eq!(
            vault
                .handle_invoke("secrets:list", &[json!("db.")])
                .unwrap()
                .unwrap(),
            json!([])
        );

        // Invalid ids and oversized values are rejected.
        assert_eq!(
            vault
                .handle_invoke("secrets:set", &[json!("../etc"), json!("x")])
                .unwrap()
                .unwrap(),
            json!({ "ok": false, "reason": "invalid-id" })
        );
        let huge = "a".repeat(MAX_SECRET_VALUE_LENGTH + 1);
        assert_eq!(
            vault
                .handle_invoke("secrets:set", &[json!("ai.api-key"), json!(huge)])
                .unwrap()
                .unwrap(),
            json!({ "ok": false, "reason": "invalid-value" })
        );

        assert_eq!(
            vault
                .handle_invoke("secrets:delete", &[json!("ai.api-key")])
                .unwrap()
                .unwrap(),
            json!({ "ok": true })
        );
        assert_eq!(
            vault
                .handle_invoke("secrets:get", &[json!("ai.api-key")])
                .unwrap()
                .unwrap(),
            Value::Null
        );
    }

    #[test]
    fn keyring_vault_persists_ids_without_writing_values_and_survives_restart() {
        let user_data = env::temp_dir().join(format!("lingua-keyring-{}", generate_uuid_v4()));
        fs::create_dir_all(&user_data).unwrap();
        let mock = Arc::new(MockKeyringBackend::default());

        {
            let vault =
                SecretVault::with_backend(&user_data, Arc::clone(&mock) as Arc<dyn KeyringBackend>);
            assert_eq!(
                vault.handle_invoke("secrets:status", &[]).unwrap().unwrap(),
                json!({ "mode": "encrypted", "backend": "mock-keychain" })
            );
            assert_eq!(
                vault
                    .handle_invoke("secrets:set", &[json!("ai.api-key"), json!("sk-persist-1")])
                    .unwrap()
                    .unwrap(),
                json!({ "ok": true, "mode": "encrypted" })
            );
            assert_eq!(
                vault.set_internal("db.conn-1", "pg-secret"),
                Ok("encrypted")
            );

            // Index file on disk contains IDs only, never secret values.
            let raw_index = fs::read_to_string(user_data.join("secrets/index.json")).unwrap();
            assert!(raw_index.contains("ai.api-key"));
            assert!(raw_index.contains("db.conn-1"));
            assert!(!raw_index.contains("sk-persist-1"));
            assert!(!raw_index.contains("pg-secret"));
        }

        // Reopen vault with the same backing keyring: secrets and IDs survive restart.
        let reopened =
            SecretVault::with_backend(&user_data, Arc::clone(&mock) as Arc<dyn KeyringBackend>);
        assert_eq!(
            reopened
                .handle_invoke("secrets:list", &[json!("ai.")])
                .unwrap()
                .unwrap(),
            json!(["ai.api-key"])
        );
        assert_eq!(
            reopened
                .handle_invoke("secrets:get", &[json!("ai.api-key")])
                .unwrap()
                .unwrap(),
            json!("sk-persist-1")
        );
        assert!(reopened.has_internal("db.conn-1"));
        assert_eq!(
            reopened.get_internal("db.conn-1").as_deref(),
            Some("pg-secret")
        );

        // Locked keychain fails closed with write-failed rather than leaking to disk.
        *mock.fail_writes.lock().unwrap() = true;
        assert_eq!(
            reopened
                .handle_invoke("secrets:set", &[json!("ai.other"), json!("nope")])
                .unwrap()
                .unwrap(),
            json!({ "ok": false, "reason": "write-failed" })
        );
        assert!(!reopened.has_internal("ai.other"));
        *mock.fail_writes.lock().unwrap() = false;

        // Delete failure preserves persisted_ids and reports ok: false instead of masking failure.
        *mock.fail_deletes.lock().unwrap() = true;
        assert_eq!(
            reopened
                .handle_invoke("secrets:delete", &[json!("ai.api-key")])
                .unwrap()
                .unwrap(),
            json!({ "ok": false })
        );
        assert!(reopened.has_internal("ai.api-key"));
        *mock.fail_deletes.lock().unwrap() = false;

        // Successful delete updates index and removes from keyring; repeating delete is idempotent.
        assert_eq!(
            reopened
                .handle_invoke("secrets:delete", &[json!("ai.api-key")])
                .unwrap()
                .unwrap(),
            json!({ "ok": true })
        );
        assert!(!reopened.has_internal("ai.api-key"));
        assert_eq!(
            reopened
                .handle_invoke("secrets:delete", &[json!("ai.api-key")])
                .unwrap()
                .unwrap(),
            json!({ "ok": true })
        );

        let _ = fs::remove_dir_all(&user_data);
    }

    #[test]
    fn updating_existing_secret_keeps_the_old_value_if_the_index_is_unusable() {
        let user_data = env::temp_dir().join(format!("lingua-kr-update-{}", generate_uuid_v4()));
        fs::create_dir_all(&user_data).unwrap();
        let mock = Arc::new(MockKeyringBackend::default());
        let vault =
            SecretVault::with_backend(&user_data, Arc::clone(&mock) as Arc<dyn KeyringBackend>);
        assert_eq!(vault.set_internal("ai.api-key", "old-val"), Ok("encrypted"));

        // A folder in the way makes the index unusable.
        let index_path = user_data.join("secrets/index.json");
        fs::remove_file(&index_path).unwrap();
        fs::create_dir_all(&index_path).unwrap();

        assert_eq!(
            vault.set_internal("ai.api-key", "new-val"),
            Err("write-failed")
        );
        assert!(vault.has_internal("ai.api-key"));
        assert_eq!(vault.get_internal("ai.api-key").as_deref(), Some("old-val"));

        let _ = fs::remove_dir_all(&user_data);
    }

    #[test]
    fn profile_service_name_is_stable_before_and_after_dir_creation() {
        let base = env::temp_dir().join(format!("lingua-kr-svc-{}", generate_uuid_v4()));
        let child = base.join("profile-a");
        fs::create_dir_all(&base).unwrap();
        let before = profile_service_name(&child);
        fs::create_dir_all(&child).unwrap();
        let after = profile_service_name(&child);
        assert_eq!(before, after);
        let _ = fs::remove_dir_all(&base);
    }

    #[cfg(unix)]
    #[test]
    fn secrets_directory_uses_0700_permissions() {
        use std::os::unix::fs::PermissionsExt;
        let user_data = env::temp_dir().join(format!("lingua-kr-perm-{}", generate_uuid_v4()));
        fs::create_dir_all(&user_data).unwrap();
        let mock = Arc::new(MockKeyringBackend::default());
        let vault =
            SecretVault::with_backend(&user_data, Arc::clone(&mock) as Arc<dyn KeyringBackend>);
        assert_eq!(vault.set_internal("ai.api-key", "val"), Ok("encrypted"));
        let mode = fs::metadata(user_data.join("secrets"))
            .unwrap()
            .permissions()
            .mode()
            & 0o777;
        assert_eq!(mode, 0o700);
        let _ = fs::remove_dir_all(&user_data);
    }

    fn temp_profile(label: &str) -> PathBuf {
        let dir = env::temp_dir().join(format!("lingua-kr-{label}-{}", generate_uuid_v4()));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn vault_on(dir: &Path, mock: &Arc<MockKeyringBackend>) -> SecretVault {
        SecretVault::with_backend(dir, Arc::clone(mock) as Arc<dyn KeyringBackend>)
    }

    #[test]
    fn a_session_vault_shows_earlier_ids_and_never_claims_to_delete_them() {
        let dir = temp_profile("session");
        let mock = Arc::new(MockKeyringBackend::default());
        vault_on(&dir, &mock)
            .set_internal("ai.api-key", "kept")
            .unwrap();

        let session = SecretVault::new(&dir, false);
        assert_eq!(session.list_internal("ai."), ["ai.api-key"]);
        assert!(!session.has_internal("ai.api-key"));
        assert_eq!(
            session.delete_renderer(&[json!("ai.api-key")]),
            json!({ "ok": false })
        );
        assert_eq!(session.set_internal("ai.other", "temp"), Ok("session"));
        assert_eq!(session.delete_internal("ai.other"), Ok(true));
        assert!(vault_on(&dir, &mock).has_internal("ai.api-key"));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn deleting_an_unlisted_id_asks_the_keychain_but_reading_it_does_not() {
        let dir = temp_profile("absent");
        let mock = Arc::new(MockKeyringBackend::default());
        let vault = vault_on(&dir, &mock);
        vault.set_internal("ai.api-key", "v").unwrap();
        mock.calls.lock().unwrap().clear();
        assert_eq!(vault.get_internal("ai.none"), None);
        assert!(mock.calls.lock().unwrap().is_empty());
        assert_eq!(vault.delete_internal("ai.none"), Ok(true));
        *mock.fail_deletes.lock().unwrap() = true;
        assert_eq!(vault.delete_internal("ai.none"), Err("delete-failed"));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_lost_index_does_not_turn_a_surviving_value_into_a_reported_delete() {
        let dir = temp_profile("lost");
        let mock = Arc::new(MockKeyringBackend::default());
        for id in ["ai.one", "ai.two"] {
            vault_on(&dir, &mock).set_internal(id, "v").unwrap();
        }
        fs::remove_file(dir.join("secrets/index.json")).unwrap();

        let vault = vault_on(&dir, &mock);
        assert_eq!(vault.get_internal("ai.one"), None);
        *mock.fail_deletes.lock().unwrap() = true;
        assert_eq!(vault.delete_internal("ai.one"), Err("delete-failed"));
        *mock.fail_deletes.lock().unwrap() = false;
        assert_eq!(vault.delete_internal("ai.one"), Ok(true));
        // Another write rebuilds the index without the second value, which must still be purged.
        vault.set_internal("ai.new", "v").unwrap();
        assert_eq!(vault.delete_internal("ai.new"), Ok(true));
        assert_eq!(vault.delete_internal("ai.two"), Ok(true));
        assert!(mock.values().is_empty());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_pending_keychain_prompt_does_not_block_readers() {
        let dir = temp_profile("prompt");
        let mock = Arc::new(MockKeyringBackend::default());
        let vault = Arc::new(vault_on(&dir, &mock));
        vault.set_internal("ai.first", "one").unwrap();
        mock.calls.lock().unwrap().clear();

        let prompt = mock.prompt.lock().unwrap();
        let writer = std::thread::spawn({
            let vault = Arc::clone(&vault);
            move || vault.set_internal("ai.second", "two")
        });
        while mock.calls.lock().unwrap().is_empty() {
            std::thread::yield_now();
        }
        let (tx, rx) = std::sync::mpsc::channel();
        std::thread::spawn({
            let vault = Arc::clone(&vault);
            move || {
                tx.send((
                    vault.has_internal("ai.first"),
                    vault.list_internal("ai.").len(),
                ))
            }
        });
        let read = rx.recv_timeout(std::time::Duration::from_secs(5));
        drop(prompt);
        assert_eq!(writer.join().unwrap(), Ok("encrypted"));
        assert!(read.is_ok_and(|(has, _)| has));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_damaged_index_is_kept_and_blocks_writes() {
        for damaged in [
            "{ not json",
            "",
            r#"{"version":1,"ids":["ai.good","../bad"]}"#,
            r#"{"version":2,"ids":[]}"#,
        ] {
            let dir = temp_profile("damaged");
            let mock = Arc::new(MockKeyringBackend::default());
            let index = dir.join("secrets/index.json");
            fs::create_dir_all(index.parent().unwrap()).unwrap();
            fs::write(&index, damaged).unwrap();
            let vault = vault_on(&dir, &mock);
            assert_eq!(vault.set_internal("ai.new", "v"), Err("write-failed"));
            assert!(vault.delete_internal("ai.good").is_err());
            assert_eq!(fs::read_to_string(&index).unwrap(), damaged);
            assert!(mock.calls.lock().unwrap().is_empty());
            let _ = fs::remove_dir_all(&dir);
        }
    }

    #[test]
    fn two_instances_on_one_profile_keep_each_others_ids() {
        let dir = temp_profile("shared");
        let mock = Arc::new(MockKeyringBackend::default());
        let (a, b) = (vault_on(&dir, &mock), vault_on(&dir, &mock));
        std::thread::scope(|scope| {
            for (name, vault) in [("a", &a), ("b", &b)] {
                scope.spawn(move || {
                    for n in 0..20 {
                        vault.set_internal(&format!("ai.{name}{n}"), "v").unwrap();
                    }
                });
            }
        });
        assert_eq!(vault_on(&dir, &mock).list_internal("ai.").len(), 40);

        a.delete_internal("ai.a0").unwrap();
        b.set_internal("ai.late", "v").unwrap();
        assert!(!vault_on(&dir, &mock).has_internal("ai.a0"));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn long_values_fit_a_backend_with_a_small_credential_limit() {
        let dir = temp_profile("long");
        let mock = Arc::new(MockKeyringBackend {
            limit: Some(1280),
            ..Default::default()
        });
        let vault = vault_on(&dir, &mock);
        // An odd offset puts surrogate pairs across the 1280-unit boundary.
        let long = format!("x{}", "\u{1F600}".repeat(MAX_SECRET_VALUE_LENGTH / 2 - 1));
        let medium = "m".repeat(3000);
        let marker = format!("{CHUNK_HEADER}a:9:fake");
        for value in [&long, &medium, &marker, &"short".to_string(), &medium] {
            assert_eq!(vault.set_internal("ai.api-key", value), Ok("encrypted"));
            assert_eq!(vault.get_internal("ai.api-key").as_ref(), Some(value));
        }
        // Shrinking left no piece of a longer value behind.
        assert_eq!(mock.entries.lock().unwrap().len(), 4);

        // A keychain that locks at any point of an overwrite keeps the old value whole.
        for writes in 0..4 {
            *mock.writes_left.lock().unwrap() = Some(writes);
            assert_eq!(
                vault.set_internal("ai.api-key", &"n".repeat(3000)),
                Err("write-failed")
            );
            assert_eq!(vault.get_internal("ai.api-key").as_ref(), Some(&medium));
            assert_eq!(mock.entries.lock().unwrap().len(), 4);
        }
        *mock.writes_left.lock().unwrap() = None;

        vault.delete_internal("ai.api-key").unwrap();
        assert!(mock.entries.lock().unwrap().is_empty());

        // Pieces that could not be cleaned up stay tracked, so a later delete removes them.
        *mock.writes_left.lock().unwrap() = Some(2);
        *mock.fail_deletes.lock().unwrap() = true;
        let failed = vault.set_internal("ai.other", &medium);
        assert_eq!(failed, Err("write-failed"));
        assert_eq!(vault.get_internal("ai.other"), None);
        *mock.fail_deletes.lock().unwrap() = false;
        vault.delete_internal("ai.other").unwrap();
        assert!(mock.entries.lock().unwrap().is_empty());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_later_short_write_clears_the_pieces_an_earlier_one_left() {
        let dir = temp_profile("pieces");
        let mock = Arc::new(MockKeyringBackend {
            limit: Some(1280),
            ..Default::default()
        });
        let vault = vault_on(&dir, &mock);
        // The keychain locks before the cleanup, and also half way through it.
        for deletes in [0, 1] {
            vault.set_internal("ai.api-key", &"m".repeat(3000)).unwrap();
            *mock.deletes_left.lock().unwrap() = Some(deletes);
            vault.set_internal("ai.api-key", "short").unwrap();
            assert!(mock.entries.lock().unwrap().len() > 1);
            *mock.deletes_left.lock().unwrap() = None;
            vault.set_internal("ai.api-key", "again").unwrap();
            assert_eq!(mock.values(), ["again"]);
        }
        let _ = fs::remove_dir_all(&dir);
    }

    struct ProbedBackend(Box<dyn Fn() -> bool + Send + Sync>);

    impl KeyringBackend for ProbedBackend {
        fn backend_name(&self) -> &'static str {
            "probed"
        }
        fn is_available(&self) -> bool {
            (self.0)()
        }
        fn set(&self, _: &str, _: &str, _: &str) -> Result<(), String> {
            Ok(())
        }
        fn get(&self, _: &str, _: &str) -> Result<Option<String>, String> {
            Ok(None)
        }
        fn delete(&self, _: &str, _: &str) -> Result<bool, String> {
            Ok(false)
        }
    }

    #[test]
    fn a_store_without_a_working_provider_falls_back_to_the_session() {
        let dir = temp_profile("probe");
        let mode = |limit: Duration, probe: Box<dyn Fn() -> bool + Send + Sync>| {
            let vault = SecretVault::open(&dir, Some(Arc::new(ProbedBackend(probe))), limit);
            assert_eq!(vault.set_internal("ai.api-key", "v"), Ok(vault.mode_str()));
            vault.mode_str()
        };
        let long = Duration::from_secs(5);
        assert_eq!(mode(long, Box::new(|| false)), "session");
        let hangs = Box::new(|| {
            thread::sleep(Duration::from_secs(1));
            true
        });
        assert_eq!(mode(Duration::from_millis(50), hangs), "session");
        assert_eq!(mode(long, Box::new(|| true)), "encrypted");
        let _ = fs::remove_dir_all(&dir);
    }
}
