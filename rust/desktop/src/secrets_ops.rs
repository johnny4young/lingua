use std::collections::{BTreeMap, BTreeSet};
use std::env;
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::atomic::{Ordering, compiler_fence};
use std::sync::{Arc, Mutex};

use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use crate::ipc::write_private_file_atomic;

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

pub fn is_valid_secret_value(val: &str) -> bool {
    val.encode_utf16().count() <= MAX_SECRET_VALUE_LENGTH
}

pub trait KeyringBackend: Send + Sync {
    fn backend_name(&self) -> &'static str;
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

fn load_index(index_path: &Path) -> BTreeSet<String> {
    let Ok(file) = fs::File::open(index_path) else {
        return BTreeSet::new();
    };
    let mut raw = String::new();
    if file
        .take((MAX_INDEX_BYTES + 1) as u64)
        .read_to_string(&mut raw)
        .is_err()
        || raw.len() > MAX_INDEX_BYTES
    {
        return BTreeSet::new();
    }
    let Ok(Value::Object(obj)) = serde_json::from_str::<Value>(&raw) else {
        return BTreeSet::new();
    };
    let Some(ids) = obj.get("ids").and_then(Value::as_array) else {
        return BTreeSet::new();
    };
    ids.iter()
        .filter_map(Value::as_str)
        .filter(|id| is_valid_secret_id(id))
        .take(MAX_SECRETS)
        .map(str::to_string)
        .collect()
}

fn persist_index(index_path: &Path, ids: &BTreeSet<String>) -> Result<(), String> {
    if let Some(parent) = index_path.parent()
        && !parent.as_os_str().is_empty()
    {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(parent, fs::Permissions::from_mode(0o700))
                .map_err(|e| e.to_string())?;
        }
    }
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
    persisted_ids: Mutex<BTreeSet<String>>,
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
            session_entries: Mutex::new(BTreeMap::new()),
        }
    }

    /// Persistent vault backed by the OS keychain when available, falling back to session-only mode.
    pub fn new(user_data_dir: &Path, allow_os_keyring: bool) -> Self {
        if !should_use_os_keyring(allow_os_keyring) {
            return Self::session_only();
        }
        Self::with_backend(user_data_dir, Arc::new(OsKeyringBackend))
    }

    pub fn with_backend(user_data_dir: &Path, backend: Arc<dyn KeyringBackend>) -> Self {
        let index_path = user_data_dir.join(SECRETS_DIR_NAME).join(INDEX_FILE_NAME);
        let persisted_ids = load_index(&index_path);
        Self {
            service_name: profile_service_name(user_data_dir),
            index_path: Some(index_path),
            backend: Some(backend),
            persisted_ids: Mutex::new(persisted_ids),
            session_entries: Mutex::new(BTreeMap::new()),
        }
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
            let mut ids = self.persisted_ids.lock().expect("persisted_ids mutex");
            let was_present = ids.contains(id);
            if !was_present && ids.len() >= MAX_SECRETS {
                return Err("write-failed");
            }
            backend
                .set(&self.service_name, id, val)
                .map_err(|_| "write-failed")?;
            let needs_index_write =
                !was_present || self.index_path.as_ref().is_some_and(|p| !p.is_file());
            if needs_index_write {
                let mut next = ids.clone();
                next.insert(id.to_string());
                if let Some(ref path) = self.index_path
                    && persist_index(path, &next).is_err()
                {
                    // Only roll back newly created entries; never delete a previously valid secret.
                    if !was_present {
                        let _ = backend.delete(&self.service_name, id);
                    }
                    return Err("write-failed");
                }
                *ids = next;
            }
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
            match backend.get(&self.service_name, id) {
                Ok(Some(val)) => Some(val),
                _ => None,
            }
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
            self.persisted_ids
                .lock()
                .expect("persisted_ids mutex")
                .contains(id)
        } else {
            self.session_entries
                .lock()
                .expect("secrets mutex")
                .contains_key(id)
        }
    }

    /// Main-process delete (allows `db.*`). Idempotent for valid absent IDs; returns `Err` when
    /// the OS keyring or index persistence fails so callers never assume a secret was purged.
    pub fn delete_internal(&self, id: &str) -> Result<bool, &'static str> {
        if !is_valid_secret_id(id) {
            return Err("invalid-id");
        }
        self.session_entries
            .lock()
            .expect("secrets mutex")
            .remove(id);
        if let Some(ref backend) = self.backend {
            let mut ids = self.persisted_ids.lock().expect("persisted_ids mutex");
            backend
                .delete(&self.service_name, id)
                .map_err(|_| "delete-failed")?;
            if ids.contains(id) {
                let mut next = ids.clone();
                next.remove(id);
                if let Some(ref path) = self.index_path {
                    persist_index(path, &next).map_err(|_| "write-failed")?;
                }
                *ids = next;
            }
        }
        Ok(true)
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
        for key in self
            .persisted_ids
            .lock()
            .expect("persisted_ids mutex")
            .iter()
            .filter(|k| k.starts_with(prefix))
        {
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
    }

    impl KeyringBackend for MockKeyringBackend {
        fn backend_name(&self) -> &'static str {
            "mock-keychain"
        }

        fn set(&self, service: &str, account: &str, value: &str) -> Result<(), String> {
            if *self.fail_writes.lock().expect("fail_writes mutex") {
                return Err("keychain locked".to_string());
            }
            self.entries.lock().expect("mock entries").insert(
                (service.to_string(), account.to_string()),
                value.to_string(),
            );
            Ok(())
        }

        fn get(&self, service: &str, account: &str) -> Result<Option<String>, String> {
            Ok(self
                .entries
                .lock()
                .expect("mock entries")
                .get(&(service.to_string(), account.to_string()))
                .cloned())
        }

        fn delete(&self, service: &str, account: &str) -> Result<bool, String> {
            if *self.fail_deletes.lock().expect("fail_deletes mutex") {
                return Err("keychain locked".to_string());
            }
            Ok(self
                .entries
                .lock()
                .expect("mock entries")
                .remove(&(service.to_string(), account.to_string()))
                .is_some())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::test_support::MockKeyringBackend;
    use super::*;
    use crate::ipc::generate_uuid_v4;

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
    fn updating_existing_secret_does_not_delete_it_if_index_persist_fails() {
        let user_data = env::temp_dir().join(format!("lingua-kr-update-{}", generate_uuid_v4()));
        fs::create_dir_all(&user_data).unwrap();
        let mock = Arc::new(MockKeyringBackend::default());
        let vault =
            SecretVault::with_backend(&user_data, Arc::clone(&mock) as Arc<dyn KeyringBackend>);
        assert_eq!(vault.set_internal("ai.api-key", "old-val"), Ok("encrypted"));

        // Replace secrets/index.json with a directory so persist_index fails.
        let index_path = user_data.join("secrets/index.json");
        fs::remove_file(&index_path).unwrap();
        fs::create_dir_all(&index_path).unwrap();

        assert_eq!(
            vault.set_internal("ai.api-key", "new-val"),
            Err("write-failed")
        );
        assert!(vault.has_internal("ai.api-key"));
        assert_eq!(vault.get_internal("ai.api-key").as_deref(), Some("new-val"));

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
}
