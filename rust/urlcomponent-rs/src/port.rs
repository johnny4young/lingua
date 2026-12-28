//! The Rust port of `src/shared/utilities/urlComponent.ts`.

#![forbid(unsafe_code)]

const HEX_UPPER: &[u8; 16] = b"0123456789ABCDEF";

fn is_uri_component_unescaped(b: u8) -> bool {
    b.is_ascii_alphanumeric()
        || matches!(
            b,
            b'-' | b'_' | b'.' | b'!' | b'~' | b'*' | b'\'' | b'(' | b')'
        )
}

fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

fn read_pct_byte(bytes: &[u8], pos: usize) -> Option<u8> {
    if pos + 2 >= bytes.len() || bytes[pos] != b'%' {
        return None;
    }
    let hi = hex_val(bytes[pos + 1])?;
    let lo = hex_val(bytes[pos + 2])?;
    Some((hi << 4) | lo)
}

/// Port of `encodeUrlComponent` (`src/shared/utilities/urlComponent.ts:30`).
pub fn encode_url_component(value: String) -> Result<String, String> {
    let mut out = String::with_capacity(value.len());
    for &b in value.as_bytes() {
        if is_uri_component_unescaped(b) {
            out.push(b as char);
        } else {
            out.push('%');
            out.push(HEX_UPPER[(b >> 4) as usize] as char);
            out.push(HEX_UPPER[(b & 0x0f) as usize] as char);
        }
    }
    Ok(out)
}

/// Port of `decodeUrlComponentSafe` (`src/shared/utilities/urlComponent.ts:38`).
pub fn decode_url_component_safe(value: String) -> Result<Option<String>, String> {
    let bytes = value.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;

    while i < bytes.len() {
        if bytes[i] != b'%' {
            out.push(bytes[i]);
            i += 1;
            continue;
        }
        let Some(first) = read_pct_byte(bytes, i) else {
            return Ok(None);
        };
        if first < 0x80 {
            out.push(first);
            i += 3;
            continue;
        }
        let seq_len = match first {
            0xC2..=0xDF => 2,
            0xE0..=0xEF => 3,
            0xF0..=0xF4 => 4,
            _ => return Ok(None),
        };
        let mut seq = [0u8; 4];
        seq[0] = first;
        for slot in seq.iter_mut().take(seq_len).skip(1) {
            i += 3;
            let Some(next) = read_pct_byte(bytes, i) else {
                return Ok(None);
            };
            if (next & 0xC0) != 0x80 {
                return Ok(None);
            }
            *slot = next;
        }
        if std::str::from_utf8(&seq[..seq_len]).is_err() {
            return Ok(None);
        }
        out.extend_from_slice(&seq[..seq_len]);
        i += 3;
    }

    match String::from_utf8(out) {
        Ok(decoded) => Ok(Some(decoded)),
        Err(_) => Ok(None),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn encodes_reserved_and_unicode() {
        assert_eq!(
            encode_url_component("a b&c=1/é".to_string()).unwrap(),
            "a%20b%26c%3D1%2F%C3%A9"
        );
        assert_eq!(
            encode_url_component("-_.!~*'()".to_string()).unwrap(),
            "-_.!~*'()"
        );
    }

    #[test]
    fn decodes_valid_and_rejects_malformed() {
        assert_eq!(
            decode_url_component_safe("a%20b%26c%3D1%2F%C3%A9+z".to_string()).unwrap(),
            Some("a b&c=1/é+z".to_string())
        );
        assert_eq!(
            decode_url_component_safe("%C0%AF".to_string()).unwrap(),
            None
        );
        assert_eq!(
            decode_url_component_safe("%ED%A0%80".to_string()).unwrap(),
            None
        );
        assert_eq!(
            decode_url_component_safe("%E0%A4%A".to_string()).unwrap(),
            None
        );
    }
}
