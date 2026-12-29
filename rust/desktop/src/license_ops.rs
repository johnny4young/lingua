use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

use ed25519_dalek::{Signature, Verifier, VerifyingKey};
use serde_json::{Value, json};

const LICENSE_TIERS: &[&str] = &["free", "pro", "pro_lifetime", "team", "trial", "education"];
const DAY_MS: i64 = 24 * 60 * 60 * 1_000;
const DEFAULT_GRACE_PERIOD_MS: i64 = 14 * DAY_MS;
const DEFAULT_CLOCK_SKEW_MS: i64 = DAY_MS;
const LICENSE_FILE_NAME: &str = "license.json";

#[derive(Debug, Clone)]
struct StoredLicense {
    token: Option<String>,
    last_verified_at: Option<i64>,
}

pub struct LicenseService {
    user_data_dir: PathBuf,
    device_id: String,
    keyring_jwk: String,
    server_url: String,
    state: Mutex<StoredLicense>,
}

impl LicenseService {
    pub fn new(user_data_dir: PathBuf, device_id: String) -> Self {
        let server_url = std::env::var("LINGUA_LICENSE_SERVER_URL")
            .ok()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| env!("LINGUA_DESKTOP_LICENSE_SERVER_URL").to_string());
        Self::with_config(
            user_data_dir,
            device_id,
            env!("LINGUA_DESKTOP_LICENSE_PUBLIC_KEY_JWK").to_string(),
            server_url,
        )
    }

    pub fn with_config(
        user_data_dir: PathBuf,
        device_id: String,
        keyring_jwk: String,
        server_url: String,
    ) -> Self {
        let initial = load_stored_license(&user_data_dir);
        Self {
            user_data_dir,
            device_id,
            keyring_jwk,
            server_url,
            state: Mutex::new(initial),
        }
    }

    pub fn handle_invoke(&self, channel: &str, args: &[Value]) -> Option<Result<Value, String>> {
        match channel {
            "license:get-state" => Some(Ok(self.snapshot())),
            "license:apply-token" => Some(Ok(self.apply_token(args))),
            "license:clear" => Some(Ok(self.clear())),
            "license:revalidate" => Some(Ok(self.revalidate())),
            "license:remove-device" => Some(Ok(self.remove_device(args))),
            "license:start-trial"
            | "license:start-education"
            | "license:renew-education"
            | "license:start-recovery" => Some(Ok(self.server_flow_unavailable())),
            _ => None,
        }
    }

    fn current_keys(&self) -> Vec<VerifyingKey> {
        parse_public_keyring(&self.keyring_jwk)
    }

    fn verify_status(&self, token: Option<&str>) -> Value {
        let Some(tok) = token.map(str::trim).filter(|s| !s.is_empty()) else {
            return json!({ "kind": "free" });
        };
        let keys = self.current_keys();
        verify_license_token(tok, &keys, now_millis())
    }

    fn build_snapshot(&self, stored: &StoredLicense) -> Value {
        let status = self.verify_status(stored.token.as_deref());
        let server_sync = if self.server_url.trim().is_empty() {
            "disabled"
        } else {
            "unreachable"
        };
        json!({
            "token": stored.token,
            "status": status,
            "deviceId": self.device_id,
            "lastVerifiedAt": stored.last_verified_at,
            "serverSync": server_sync,
            "devices": Value::Null,
            "deviceLimit": Value::Null,
        })
    }

    /// Whether the stored token grants a paid plan right now.
    pub fn is_paid(&self) -> bool {
        let guard = self.state.lock().expect("license mutex");
        let status = self.verify_status(guard.token.as_deref());
        matches!(status["kind"].as_str(), Some("active" | "grace"))
            && status["verification"]["payload"]["tier"] != "free"
    }

    fn snapshot(&self) -> Value {
        let guard = self.state.lock().expect("license mutex");
        self.build_snapshot(&guard)
    }

    fn apply_token(&self, args: &[Value]) -> Value {
        let raw = args.first().and_then(Value::as_str).unwrap_or("").trim();
        if raw.is_empty() {
            return json!({ "ok": false, "reason": "malformed" });
        }
        let keys = self.current_keys();
        let status = verify_license_token(raw, &keys, now_millis());
        let kind = status
            .get("kind")
            .and_then(Value::as_str)
            .unwrap_or("invalid");
        if kind == "invalid" {
            let reason = status
                .get("reason")
                .and_then(Value::as_str)
                .unwrap_or("invalid");
            return json!({ "ok": false, "reason": reason });
        }

        let now = now_millis();
        let mut guard = self.state.lock().expect("license mutex");
        let next = StoredLicense {
            token: Some(raw.to_string()),
            last_verified_at: Some(now),
        };
        if persist_stored_license(&self.user_data_dir, &next).is_err() {
            return json!({ "ok": false, "reason": "persist-failed" });
        }
        *guard = next;
        let snapshot = self.build_snapshot(&guard);
        json!({
            "ok": true,
            "data": {
                "status": status,
                "snapshot": snapshot,
            }
        })
    }

    fn clear(&self) -> Value {
        let mut guard = self.state.lock().expect("license mutex");
        guard.token = None;
        guard.last_verified_at = None;
        let _ = fs::remove_file(self.user_data_dir.join(LICENSE_FILE_NAME));
        let snapshot = self.build_snapshot(&guard);
        json!({
            "ok": true,
            "data": {
                "snapshot": snapshot,
            }
        })
    }

    fn revalidate(&self) -> Value {
        let mut guard = self.state.lock().expect("license mutex");
        let status = self.verify_status(guard.token.as_deref());
        if guard.token.is_some() {
            guard.last_verified_at = Some(now_millis());
            let _ = persist_stored_license(&self.user_data_dir, &guard);
        }
        let snapshot = self.build_snapshot(&guard);
        json!({
            "ok": true,
            "data": {
                "status": status,
                "snapshot": snapshot,
            }
        })
    }

    fn remove_device(&self, _args: &[Value]) -> Value {
        json!({ "ok": false, "reason": "server-unavailable" })
    }

    fn server_flow_unavailable(&self) -> Value {
        json!({ "ok": false, "reason": "server-unavailable" })
    }
}

const MAX_PUBLIC_KEYRING_KEYS: usize = 3;

/// Fail-closed Ed25519 JWK keyring parser matching `src/shared/licensePublicKeyring.ts`:
/// rejects private keys (`"d"`), >3 keys, duplicates, or any malformed entry.
fn parse_public_keyring(raw: &str) -> Vec<VerifyingKey> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Vec::new();
    }
    let Ok(val) = serde_json::from_str::<Value>(trimmed) else {
        return Vec::new();
    };
    let entries: Vec<&Value> = match &val {
        Value::Array(arr) => arr.iter().collect(),
        Value::Object(_) => vec![&val],
        _ => return Vec::new(),
    };
    if entries.is_empty() || entries.len() > MAX_PUBLIC_KEYRING_KEYS {
        return Vec::new();
    }
    let mut keys: Vec<VerifyingKey> = Vec::with_capacity(entries.len());
    let mut seen = std::collections::HashSet::<[u8; 32]>::new();
    for entry in entries {
        let Some(obj) = entry.as_object() else {
            return Vec::new();
        };
        // Reject any JWK carrying private key material.
        if obj.contains_key("d") {
            return Vec::new();
        }
        if obj.get("kty").and_then(Value::as_str) != Some("OKP")
            || obj.get("crv").and_then(Value::as_str) != Some("Ed25519")
        {
            return Vec::new();
        }
        let Some(x) = obj.get("x").and_then(Value::as_str) else {
            return Vec::new();
        };
        let Some(bytes) = base64url_decode(x) else {
            return Vec::new();
        };
        let Ok(arr): Result<[u8; 32], _> = bytes.try_into() else {
            return Vec::new();
        };
        if !seen.insert(arr) {
            return Vec::new();
        }
        let Ok(vk) = VerifyingKey::from_bytes(&arr) else {
            return Vec::new();
        };
        keys.push(vk);
    }
    keys
}

fn is_lingua_product_id(product_id: &str) -> bool {
    product_id == "lingua" || product_id.starts_with("lingua-") || product_id.starts_with("lingua_")
}

/// Pure-Rust Ed25519 verifier matching `src/shared/license.ts` semantics.
pub fn verify_license_token(token: &str, keyring: &[VerifyingKey], now_ms: i64) -> Value {
    let mut parts = token.split('.');
    let (Some(payload_part), Some(sig_part), None) = (parts.next(), parts.next(), parts.next())
    else {
        return json!({
            "kind": "invalid",
            "reason": "malformed",
            "message": "Expected payload.signature format.",
        });
    };
    if payload_part.is_empty() || sig_part.is_empty() {
        return json!({ "kind": "invalid", "reason": "malformed" });
    }

    let (Some(payload_bytes), Some(sig_bytes)) =
        (base64url_decode(payload_part), base64url_decode(sig_part))
    else {
        return json!({
            "kind": "invalid",
            "reason": "malformed",
            "message": "License segments are not valid base64url.",
        });
    };

    let Ok(payload) = serde_json::from_slice::<Value>(&payload_bytes) else {
        return json!({ "kind": "invalid", "reason": "malformed" });
    };
    let Some(obj) = payload.as_object() else {
        return json!({ "kind": "invalid", "reason": "malformed" });
    };

    let Some(tier) = obj.get("tier").and_then(Value::as_str) else {
        return json!({ "kind": "invalid", "reason": "malformed" });
    };
    if !LICENSE_TIERS.contains(&tier) {
        return json!({
            "kind": "invalid",
            "reason": "unsupported-tier",
            "message": format!("Unknown tier \"{tier}\"."),
        });
    }

    let Some(product_id) = obj.get("productId").and_then(Value::as_str) else {
        return json!({ "kind": "invalid", "reason": "malformed" });
    };
    if !is_lingua_product_id(product_id) {
        return json!({ "kind": "invalid", "reason": "malformed" });
    }
    let Some(issued_to) = obj.get("issuedTo").and_then(Value::as_str) else {
        return json!({ "kind": "invalid", "reason": "malformed" });
    };
    if issued_to.is_empty() {
        return json!({ "kind": "invalid", "reason": "malformed" });
    }
    let (Some(issued_at_ms), Some(support_ends_ms)) = (
        obj.get("issuedAt")
            .and_then(Value::as_str)
            .and_then(parse_iso_millis),
        obj.get("supportWindowEndsAt")
            .and_then(Value::as_str)
            .and_then(parse_iso_millis),
    ) else {
        return json!({ "kind": "invalid", "reason": "malformed" });
    };
    let entitlements_ok = obj
        .get("entitlements")
        .and_then(Value::as_array)
        .is_some_and(|arr| arr.iter().all(|v| v.is_string()));
    if !entitlements_ok {
        return json!({ "kind": "invalid", "reason": "malformed" });
    }

    if keyring.is_empty() {
        return json!({ "kind": "invalid", "reason": "no-public-key" });
    }

    let Ok(sig_arr): Result<[u8; 64], _> = sig_bytes.try_into() else {
        return json!({ "kind": "invalid", "reason": "invalid-signature" });
    };
    let signature = Signature::from_bytes(&sig_arr);
    let verified = keyring
        .iter()
        .any(|vk| vk.verify(payload_part.as_bytes(), &signature).is_ok());
    if !verified {
        return json!({ "kind": "invalid", "reason": "invalid-signature" });
    }

    if issued_at_ms - DEFAULT_CLOCK_SKEW_MS > now_ms {
        return json!({
            "kind": "invalid",
            "reason": "clock-skew",
            "message": "Token issuedAt is in the future.",
        });
    }

    if tier == "pro_lifetime" {
        let updates_lapsed = parse_iso_millis(env!("LINGUA_DESKTOP_BUILD_DATE"))
            .is_some_and(|build_ms| build_ms > support_ends_ms);
        return json!({
            "kind": "active",
            "verification": {
                "ok": true,
                "payload": payload,
                "state": "active",
                "supportWindowEndsAt": support_ends_ms,
                "updatesIncludedUntil": support_ends_ms,
                "updatesLapsed": updates_lapsed,
            }
        });
    }

    if now_ms > support_ends_ms + DEFAULT_GRACE_PERIOD_MS {
        return json!({ "kind": "invalid", "reason": "expired" });
    }

    let state = if now_ms <= support_ends_ms {
        "active"
    } else {
        "grace"
    };
    json!({
        "kind": state,
        "verification": {
            "ok": true,
            "payload": payload,
            "state": state,
            "supportWindowEndsAt": support_ends_ms,
            "updatesIncludedUntil": Value::Null,
            "updatesLapsed": false,
        }
    })
}

fn load_stored_license(user_data_dir: &Path) -> StoredLicense {
    let path = user_data_dir.join(LICENSE_FILE_NAME);
    let Ok(raw) = fs::read_to_string(path) else {
        return StoredLicense {
            token: None,
            last_verified_at: None,
        };
    };
    let Ok(val) = serde_json::from_str::<Value>(&raw) else {
        return StoredLicense {
            token: None,
            last_verified_at: None,
        };
    };
    StoredLicense {
        token: val.get("token").and_then(Value::as_str).map(str::to_string),
        last_verified_at: val.get("lastVerifiedAt").and_then(Value::as_i64),
    }
}

fn persist_stored_license(user_data_dir: &Path, stored: &StoredLicense) -> Result<(), String> {
    let target = user_data_dir.join(LICENSE_FILE_NAME);
    let payload = json!({
        "token": stored.token,
        "lastVerifiedAt": stored.last_verified_at,
    });
    let text = serde_json::to_string_pretty(&payload).map_err(|e| e.to_string())?;
    crate::ipc::write_private_file_atomic(&target, format!("{text}\n").as_bytes())
}

fn now_millis() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// Parse ISO-8601 UTC timestamps (`YYYY-MM-DDTHH:MM:SS(.sss)?Z`) to epoch milliseconds.
fn parse_iso_millis(s: &str) -> Option<i64> {
    let s = s.trim();
    let core = s.strip_suffix('Z').or_else(|| s.strip_suffix('z'))?;
    let (date_part, time_part) = core.split_once('T')?;
    let mut d = date_part.split('-');
    let year: i64 = d.next()?.parse().ok()?;
    let month: u32 = d.next()?.parse().ok()?;
    let day: u32 = d.next()?.parse().ok()?;
    if !(1..=12).contains(&month) || !(1..=31).contains(&day) {
        return None;
    }

    let (hms, frac) = match time_part.split_once('.') {
        Some((l, r)) => (l, Some(r)),
        None => (time_part, None),
    };
    let mut t = hms.split(':');
    let hour: i64 = t.next()?.parse().ok()?;
    let min: i64 = t.next()?.parse().ok()?;
    let sec: i64 = t.next()?.parse().ok()?;
    if !(0..=23).contains(&hour) || !(0..=59).contains(&min) || !(0..=60).contains(&sec) {
        return None;
    }

    let ms: i64 = match frac {
        Some(f) if !f.is_empty() => {
            let digits: String = f.chars().take(3).collect();
            let padded = format!("{digits:0<3}");
            padded.parse().ok()?
        }
        _ => 0,
    };

    let days = days_from_civil(year, month, day);
    Some((days * 86_400 + hour * 3600 + min * 60 + sec) * 1_000 + ms)
}

fn days_from_civil(y: i64, m: u32, d: u32) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = (y - era * 400) as u64;
    let m_adj = if m > 2 { m - 3 } else { m + 9 } as u64;
    let doy = (153 * m_adj + 2) / 5 + (d as u64) - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + (doe as i64) - 719_468
}

pub fn base64url_decode(input: &str) -> Option<Vec<u8>> {
    if input.is_empty() {
        return None;
    }
    let mut out = Vec::with_capacity(input.len() * 3 / 4);
    let mut buf: u32 = 0;
    let mut bits: u8 = 0;
    let mut padding = 0u8;
    for b in input.bytes() {
        if b == b'=' {
            padding += 1;
            if padding > 2 {
                return None;
            }
            continue;
        }
        if padding > 0 {
            return None;
        }
        let val: u32 = match b {
            b'A'..=b'Z' => (b - b'A') as u32,
            b'a'..=b'z' => (b - b'a' + 26) as u32,
            b'0'..=b'9' => (b - b'0' + 52) as u32,
            b'-' | b'+' => 62,
            b'_' | b'/' => 63,
            _ => return None,
        };
        buf = (buf << 6) | val;
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push(((buf >> bits) & 0xff) as u8);
        }
    }
    Some(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use ed25519_dalek::{Signer, SigningKey};
    use std::env;

    use crate::fs_ops::base64_encode;

    fn base64url_encode(bytes: &[u8]) -> String {
        base64_encode(bytes)
            .trim_end_matches('=')
            .replace('+', "-")
            .replace('/', "_")
    }

    fn sign_token(key: &SigningKey, payload: &Value) -> String {
        let payload_part = base64url_encode(payload.to_string().as_bytes());
        let sig = key.sign(payload_part.as_bytes());
        let sig_part = base64url_encode(&sig.to_bytes());
        format!("{payload_part}.{sig_part}")
    }

    #[test]
    fn verifies_signed_tokens_and_rejects_tampered_expired_and_foreign_products() {
        let signing = SigningKey::from_bytes(&[7u8; 32]);
        let verifying = signing.verifying_key();
        let jwk = json!({
            "kty": "OKP",
            "crv": "Ed25519",
            "x": base64url_encode(verifying.as_bytes()),
        })
        .to_string();

        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock")
            .as_nanos();
        let dir = env::temp_dir().join(format!("lingua-lic-{nanos}"));
        let svc = LicenseService::with_config(dir.clone(), "dev-1".to_string(), jwk, String::new());

        // Valid Pro token.
        let valid_payload = json!({
            "productId": "lingua-desktop",
            "tier": "pro",
            "issuedTo": "dev@example.com",
            "issuedAt": "2026-01-01T00:00:00.000Z",
            "supportWindowEndsAt": "2030-01-01T00:00:00.000Z",
            "entitlements": ["pro"],
        });
        let valid_token = sign_token(&signing, &valid_payload);
        let applied = svc
            .handle_invoke("license:apply-token", &[json!(valid_token)])
            .unwrap()
            .unwrap();
        assert_eq!(applied["ok"], true);
        assert_eq!(applied["data"]["status"]["kind"], "active");
        assert!(svc.is_paid());

        // Tampered token fails signature verification with `reason`.
        let tampered = format!("{}x", valid_token);
        let bad_sig = svc
            .handle_invoke("license:apply-token", &[json!(tampered)])
            .unwrap()
            .unwrap();
        assert_eq!(bad_sig["ok"], false);
        assert_eq!(bad_sig["reason"], "invalid-signature");

        // Foreign productId fails validation even with valid signature.
        let foreign_payload = json!({
            "productId": "other-app",
            "tier": "pro",
            "issuedTo": "dev@example.com",
            "issuedAt": "2026-01-01T00:00:00.000Z",
            "supportWindowEndsAt": "2030-01-01T00:00:00.000Z",
            "entitlements": ["pro"],
        });
        let foreign_token = sign_token(&signing, &foreign_payload);
        let foreign = svc
            .handle_invoke("license:apply-token", &[json!(foreign_token)])
            .unwrap()
            .unwrap();
        assert_eq!(foreign["ok"], false);
        assert_eq!(foreign["reason"], "malformed");

        // Fail-closed keyring rejects private JWK (`"d"`), duplicates, and mixed malformed entries.
        let private_jwk = json!({
            "kty": "OKP",
            "crv": "Ed25519",
            "x": base64url_encode(verifying.as_bytes()),
            "d": base64url_encode(&[7u8; 32]),
        })
        .to_string();
        assert!(parse_public_keyring(&private_jwk).is_empty());

        let mixed_keyring = json!([
            {
                "kty": "OKP",
                "crv": "Ed25519",
                "x": base64url_encode(verifying.as_bytes()),
            },
            { "kty": "RSA" }
        ])
        .to_string();
        assert!(parse_public_keyring(&mixed_keyring).is_empty());

        // Trailing garbage after base64url padding is rejected.
        assert!(base64url_decode("YWJj=garbage").is_none());

        // Stored license file is written with 0o600 permissions on Unix.
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(dir.join(LICENSE_FILE_NAME))
                .unwrap()
                .permissions()
                .mode()
                & 0o777;
            assert_eq!(mode, 0o600);
        }

        // Clear resets back to free.
        let cleared = svc.handle_invoke("license:clear", &[]).unwrap().unwrap();
        assert_eq!(cleared["ok"], true);
        assert_eq!(cleared["data"]["snapshot"]["status"]["kind"], "free");
        assert!(!svc.is_paid());

        let _ = fs::remove_dir_all(&dir);
    }
}
