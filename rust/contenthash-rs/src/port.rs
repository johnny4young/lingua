//! The Rust port of `src/shared/contentHash.ts`.

#![forbid(unsafe_code)]

use sha2::{Digest, Sha256};

const HEX: &[u8; 16] = b"0123456789abcdef";

fn sha256_hex(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    let mut out = String::with_capacity(64);
    for byte in digest {
        out.push(HEX[(byte >> 4) as usize] as char);
        out.push(HEX[(byte & 0x0f) as usize] as char);
    }
    out
}

/// Port of `computeContentHash` (`src/shared/contentHash.ts:21`).
pub async fn compute_content_hash(content: String) -> Result<String, String> {
    Ok(sha256_hex(content.as_bytes()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn computes_canonical_utf8_sha256() {
        assert_eq!(
            sha256_hex(b""),
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
        assert_eq!(
            sha256_hex(b"const x = 1 + 2; console.log(x);"),
            "8502d5f0da07a61c2fe53eb873e2230064f5ce475828d5493e97cb1a1969ae18"
        );
        assert_eq!(
            futures::executor::block_on(compute_content_hash("🚀".into())).unwrap(),
            "ebbc0b2870eb323f2b6cffa5c493ceef81ae7eb36afc73d4e0367301631daec5"
        );
    }
}
