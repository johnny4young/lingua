//! The Rust port of `src/shared/utilities/qrCapacity.ts`.

#![forbid(unsafe_code)]

const NUMERIC_M: [usize; 40] = [
    34, 63, 101, 149, 202, 255, 293, 365, 432, 513, 604, 691, 796, 871, 991, 1082, 1212, 1346,
    1500, 1600, 1708, 1872, 2059, 2188, 2395, 2544, 2701, 2857, 3035, 3289, 3486, 3693, 3909, 4134,
    4343, 4588, 4775, 5039, 5313, 5596,
];

const ALPHANUMERIC_M: [usize; 40] = [
    20, 38, 61, 90, 122, 154, 178, 221, 262, 311, 366, 419, 483, 528, 600, 656, 734, 816, 909, 970,
    1035, 1134, 1248, 1326, 1451, 1542, 1637, 1732, 1839, 1994, 2113, 2238, 2369, 2506, 2632, 2780,
    2894, 3054, 3220, 3391,
];

const BYTE_M: [usize; 40] = [
    14, 26, 42, 62, 84, 106, 122, 152, 180, 213, 251, 287, 331, 362, 412, 450, 504, 560, 624, 666,
    711, 779, 857, 911, 997, 1059, 1125, 1190, 1264, 1370, 1452, 1538, 1628, 1722, 1809, 1911,
    1989, 2099, 2213, 2331,
];

fn is_alphanumeric_byte(b: u8) -> bool {
    b.is_ascii_digit()
        || b.is_ascii_uppercase()
        || matches!(
            b,
            b' ' | b'$' | b'%' | b'*' | b'+' | b'-' | b'.' | b'/' | b':'
        )
}

/// Port of `qrVersionAtM` (`src/shared/utilities/qrCapacity.ts:30`).
pub fn qr_version_at_m(text: String) -> Result<Option<f64>, String> {
    if text.is_empty() {
        return Ok(None);
    }
    let bytes = text.as_bytes();
    let table: &[usize; 40] = if bytes.iter().all(u8::is_ascii_digit) {
        &NUMERIC_M
    } else if bytes.iter().all(|&b| is_alphanumeric_byte(b)) {
        &ALPHANUMERIC_M
    } else {
        &BYTE_M
    };
    let size = bytes.len();
    Ok(table
        .iter()
        .position(|&capacity| size <= capacity)
        .map(|idx| (idx + 1) as f64))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn selects_mode_and_boundaries() {
        assert_eq!(qr_version_at_m(String::new()).unwrap(), None);
        assert_eq!(qr_version_at_m("9".repeat(34)).unwrap(), Some(1.0));
        assert_eq!(qr_version_at_m("9".repeat(35)).unwrap(), Some(2.0));
        assert_eq!(qr_version_at_m("9".repeat(5597)).unwrap(), None);
        assert_eq!(qr_version_at_m("A".repeat(20)).unwrap(), Some(1.0));
        assert_eq!(qr_version_at_m("a".repeat(14)).unwrap(), Some(1.0));
        assert_eq!(qr_version_at_m("a".repeat(15)).unwrap(), Some(2.0));
        assert_eq!(qr_version_at_m("a".repeat(2332)).unwrap(), None);
    }
}
