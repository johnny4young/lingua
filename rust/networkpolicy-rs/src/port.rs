//! The Rust port of `src/shared/networkPolicy.ts`.

#![forbid(unsafe_code)]

use serde_json::Value;

fn is_valid_host_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'~' | b'%' | b':' | b'[' | b']' | b'-')
}

/// Port of `isNetworkHost` (`src/shared/networkPolicy.ts:60`).
pub fn is_network_host(value: Value) -> Result<bool, String> {
    let Value::String(host) = value else {
        return Ok(false);
    };
    Ok(!host.is_empty() && host.len() <= 262 && host.bytes().all(is_valid_host_byte))
}

/// Port of `networkBlockedMessage` (`src/shared/networkPolicy.ts:64`).
pub fn network_blocked_message(host: String) -> Result<String, String> {
    Ok(format!(
        "Lingua blocked a network request to {host} (Settings \u{203a} Privacy \u{203a} Network from running code)."
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn validates_network_hosts_and_formats_blocked_message() {
        assert!(is_network_host(json!("example.com:443")).unwrap());
        assert!(is_network_host(json!("[::1]:8080")).unwrap());
        assert!(!is_network_host(json!("")).unwrap());
        assert!(!is_network_host(json!("a".repeat(263))).unwrap());
        assert!(!is_network_host(json!("bad host")).unwrap());
        assert!(!is_network_host(json!(null)).unwrap());
        assert_eq!(
            network_blocked_message("example.com".into()).unwrap(),
            "Lingua blocked a network request to example.com (Settings › Privacy › Network from running code)."
        );
    }
}
