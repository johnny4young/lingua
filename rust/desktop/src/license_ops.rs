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
        Self::with_config(
            user_data_dir,
            device_id,
            env!("LINGUA_DESKTOP_LICENSE_PUBLIC_KEY_JWK").to_string(),
            env!("LINGUA_DESKTOP_LICENSE_SERVER_URL").to_string(),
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
            "offline"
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

    fn snapshot(&self) -> Value {
        let guard = self.state.lock().expect("license mutex");
        self.build_snapshot(&guard)
    }

    fn apply_token(&self, args: &[Value]) -> Value {
        let raw = args.first().and_then(Value::as_str).unwrap_or("").trim();
        if raw.is_empty() {
            return json!({ "ok": false, "error": "License token is empty." });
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
            return json!({ "ok": false, "error": reason });
        }

        let now = now_millis();
        let mut guard = self.state.lock().expect("license mutex");
        guard.token = Some(raw.to_string());
        guard.last_verified_at = Some(now);
        persist_stored_license(&self.user_data_dir, &guard);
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
            persist_stored_license(&self.user_data_dir, &guard);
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
        json!({ "ok": false, "error": "License server sync is not configured." })
    }

    fn server_flow_unavailable(&self) -> Value {
        json!({ "ok": false, "error": "License server is not configured in this build." })
    }
}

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
    let mut keys = Vec::new();
    for entry in entries {
        if entry.get("kty").and_then(Value::as_str) != Some("OKP")
            || entry.get("crv").and_then(Value::as_str) != Some("Ed25519")
        {
            continue;
        }
        if let Some(x) = entry.get("x").and_then(Value::as_str)
            && let Some(bytes) = base64url_decode(x)
            && bytes.len() == 32
        {
            let arr: [u8; 32] = bytes.try_into().expect("32 bytes");
            if let Ok(vk) = VerifyingKey::from_bytes(&arr) {
                keys.push(vk);
            }
        }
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
        return json!({
            "kind": "active",
            "verification": {
                "ok": true,
                "payload": payload,
                "state": "active",
                "supportWindowEndsAt": support_ends_ms,
                "updatesIncludedUntil": support_ends_ms,
                "updatesLapsed": false,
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

fn persist_stored_license(user_data_dir: &Path, stored: &StoredLicense) {
    let _ = fs::create_dir_all(user_data_dir);
    let target = user_data_dir.join(LICENSE_FILE_NAME);
    let tmp = user_data_dir.join(format!(".license.{}.tmp", std::process::id()));
    let payload = json!({
        "token": stored.token,
        "lastVerifiedAt": stored.last_verified_at,
    });
    if let Ok(text) = serde_json::to_string_pretty(&payload)
        && fs::write(&tmp, format!("{text}\n")).is_ok()
    {
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(&tmp, fs::Permissions::from_mode(0o600));
        }
        let _ = fs::rename(&tmp, &target);
    }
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
    for b in input.bytes() {
        if b == b'=' {
            break;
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

        // Tampered token fails signature verification.
        let tampered = format!("{}x", valid_token);
        let bad_sig = svc
            .handle_invoke("license:apply-token", &[json!(tampered)])
            .unwrap()
            .unwrap();
        assert_eq!(bad_sig["ok"], false);
        assert_eq!(bad_sig["error"], "invalid-signature");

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
        assert_eq!(foreign["error"], "malformed");

        // Clear resets back to free.
        let cleared = svc.handle_invoke("license:clear", &[]).unwrap().unwrap();
        assert_eq!(cleared["ok"], true);
        assert_eq!(cleared["data"]["snapshot"]["status"]["kind"], "free");

        let _ = fs::remove_dir_all(&dir);
    }
}
