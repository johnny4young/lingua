use std::collections::BTreeMap;
use std::sync::Mutex;
use std::sync::atomic::{Ordering, compiler_fence};

use serde_json::{Value, json};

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
const MAIN_ONLY_PREFIX: &str = "db.";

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

#[derive(Default)]
pub struct SecretVault {
    entries: Mutex<BTreeMap<String, SecretString>>,
}

impl SecretVault {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn handle_invoke(&self, channel: &str, args: &[Value]) -> Option<Result<Value, String>> {
        match channel {
            "secrets:status" => Some(Ok(json!({ "mode": "session" }))),
            "secrets:set" => Some(Ok(self.set(args))),
            "secrets:get" => Some(Ok(self.get(args))),
            "secrets:delete" => Some(Ok(self.delete(args))),
            "secrets:list" => Some(Ok(self.list(args))),
            _ => None,
        }
    }

    fn set(&self, args: &[Value]) -> Value {
        let Some(id) = args.first().and_then(Value::as_str) else {
            return json!({ "ok": false, "reason": "invalid-id" });
        };
        if !is_renderer_secret_id(id) {
            return json!({ "ok": false, "reason": "invalid-id" });
        }
        let Some(val) = args.get(1).and_then(Value::as_str) else {
            return json!({ "ok": false, "reason": "invalid-value" });
        };
        if val.encode_utf16().count() > MAX_SECRET_VALUE_LENGTH {
            return json!({ "ok": false, "reason": "invalid-value" });
        }
        self.entries
            .lock()
            .expect("secrets mutex")
            .insert(id.to_string(), SecretString(val.to_string()));
        json!({ "ok": true, "mode": "session" })
    }

    fn get(&self, args: &[Value]) -> Value {
        let Some(id) = args.first().and_then(Value::as_str) else {
            return Value::Null;
        };
        if !is_renderer_secret_id(id) {
            return Value::Null;
        }
        match self.entries.lock().expect("secrets mutex").get(id) {
            Some(v) => Value::String(v.as_str().to_string()),
            None => Value::Null,
        }
    }

    fn delete(&self, args: &[Value]) -> Value {
        let Some(id) = args.first().and_then(Value::as_str) else {
            return json!({ "ok": false });
        };
        if !is_renderer_secret_id(id) {
            return json!({ "ok": false });
        }
        let removed = self
            .entries
            .lock()
            .expect("secrets mutex")
            .remove(id)
            .is_some();
        json!({ "ok": removed })
    }

    fn list(&self, args: &[Value]) -> Value {
        let Some(prefix) = args.first().and_then(Value::as_str) else {
            return Value::Array(Vec::new());
        };
        if !is_renderer_secret_prefix(prefix) {
            return Value::Array(Vec::new());
        }
        let keys: Vec<Value> = self
            .entries
            .lock()
            .expect("secrets mutex")
            .keys()
            .filter(|k| k.starts_with(prefix))
            .map(|k| Value::String(k.clone()))
            .collect();
        Value::Array(keys)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stores_lists_and_deletes_renderer_secrets_while_blocking_db_namespace() {
        let vault = SecretVault::new();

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
}
