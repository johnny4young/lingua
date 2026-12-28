//! Pure Rust implementations of the remaining `lingua utility` adapters:
//! `diff-text`, `jwt-decode`, `timestamp`, `color-convert`, `uuid`,
//! `lorem-ipsum`, `string-inspect`, `cron-phrase`, `regex-replace`, and
//! `line-sort --option numeric=true`.

use std::cmp::Ordering;
use std::time::{SystemTime, UNIX_EPOCH};

use serde_json::Value;
use unicode_segmentation::UnicodeSegmentation;

use crate::cli::js_json::{JsVal, format_js_val, parse_js_json};
use crate::cli::utility_engine::{
    UtilityOutcome, base64_decode_forgiving, format_outcome, js_trim,
};

const DIFF_MAX_INPUT_CHARS: usize = 8 * 1024;
const DIFF_MAX_DP_CELLS: usize = 1_000_000;
const REGEX_MATCH_LIMIT: usize = 10_000;
const UUID_ADAPTER_MAX_COUNT: usize = 100;
const LOREM_IPSUM_MAX_WORDS: usize = 500;
const LOREM_IPSUM_MAX_SENTENCES: usize = 50;
const LOREM_IPSUM_MAX_PARAGRAPHS: usize = 20;
const JS_MAX_TIME_MS: f64 = 8_640_000_000_000_000.0;

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

fn parse_radix_f64(digits: &str, radix: u32) -> f64 {
    if digits.is_empty() {
        return f64::NAN;
    }
    let mut acc = 0.0_f64;
    let base = f64::from(radix);
    for b in digits.bytes() {
        let val = match b {
            b'0'..=b'9' => u32::from(b - b'0'),
            b'a'..=b'f' => u32::from(b - b'a') + 10,
            b'A'..=b'F' => u32::from(b - b'A') + 10,
            _ => return f64::NAN,
        };
        if val >= radix {
            return f64::NAN;
        }
        acc = acc * base + f64::from(val);
    }
    acc
}

fn js_to_number(raw: &str) -> f64 {
    let trimmed = js_trim(raw);
    if trimmed.is_empty() {
        return 0.0;
    }
    if trimmed == "Infinity" || trimmed == "+Infinity" {
        return f64::INFINITY;
    }
    if trimmed == "-Infinity" {
        return f64::NEG_INFINITY;
    }
    if let Some(hex) = trimmed
        .strip_prefix("0x")
        .or_else(|| trimmed.strip_prefix("0X"))
    {
        return parse_radix_f64(hex, 16);
    }
    if let Some(oct) = trimmed
        .strip_prefix("0o")
        .or_else(|| trimmed.strip_prefix("0O"))
    {
        return parse_radix_f64(oct, 8);
    }
    if let Some(bin) = trimmed
        .strip_prefix("0b")
        .or_else(|| trimmed.strip_prefix("0B"))
    {
        return parse_radix_f64(bin, 2);
    }
    // Reject Rust-accepted non-JS spellings like "inf", "nan", "_".
    if trimmed.contains('_')
        || trimmed.eq_ignore_ascii_case("inf")
        || trimmed.eq_ignore_ascii_case("+inf")
        || trimmed.eq_ignore_ascii_case("-inf")
        || trimmed.eq_ignore_ascii_case("nan")
        || trimmed.eq_ignore_ascii_case("+nan")
        || trimmed.eq_ignore_ascii_case("-nan")
    {
        return f64::NAN;
    }
    trimmed.parse::<f64>().unwrap_or(f64::NAN)
}

fn fill_random_bytes(buf: &mut [u8]) {
    if getrandom::getrandom(buf).is_ok() {
        return;
    }
    // Deterministic fallback only if OS CSPRNG is unreachable.
    let mut seed = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0x9e37_79b9_7f4a_7c15_u64, |d| d.as_nanos() as u64);
    for b in buf.iter_mut() {
        seed = seed.wrapping_mul(6364136223846793005).wrapping_add(1);
        *b = (seed >> 56) as u8;
    }
}

struct FastRng(u64);

impl FastRng {
    fn from_os() -> Self {
        let mut bytes = [0u8; 8];
        fill_random_bytes(&mut bytes);
        let seed = u64::from_le_bytes(bytes);
        Self(if seed == 0 {
            0x9e37_79b9_7f4a_7c15
        } else {
            seed
        })
    }

    fn next_u64(&mut self) -> u64 {
        let mut x = self.0;
        x ^= x << 13;
        x ^= x >> 7;
        x ^= x << 17;
        self.0 = x;
        x
    }

    fn range_inclusive(&mut self, min: usize, max: usize) -> usize {
        let span = max - min + 1;
        min + (self.next_u64() as usize % span)
    }
}

// ---------------------------------------------------------------------------
// 1. diff-text
// ---------------------------------------------------------------------------

pub fn run_diff_text(input: &str, baseline: &str, json_mode: bool) -> UtilityOutcome {
    if baseline.is_empty() && input.is_empty() {
        return UtilityOutcome::Ok(String::new());
    }
    // Match JS `.slice(0, DIFF_MAX_INPUT_CHARS)` by UTF-16 code units,
    // including a lone high surrogate when a supplementary scalar straddles 8192.
    let left_units: Vec<u16> = baseline.encode_utf16().take(DIFF_MAX_INPUT_CHARS).collect();
    let right_units: Vec<u16> = input.encode_utf16().take(DIFF_MAX_INPUT_CHARS).collect();
    let left_lines: Vec<&[u16]> = if left_units.is_empty() {
        Vec::new()
    } else {
        left_units.split(|&u| u == u16::from(b'\n')).collect()
    };
    let right_lines: Vec<&[u16]> = if right_units.is_empty() {
        Vec::new()
    } else {
        right_units.split(|&u| u == u16::from(b'\n')).collect()
    };
    let m = left_lines.len();
    let n = right_lines.len();
    if (m + 1).saturating_mul(n + 1) > DIFF_MAX_DP_CELLS {
        return UtilityOutcome::Err {
            reason: "invalid-input",
            detail: format!(
                "Diff input has {m}+{n} lines; LCS table would exceed the 1,000,000-cell cap. Trim the baseline or input."
            ),
        };
    }

    let stride = n + 1;
    let mut dp = vec![0u32; (m + 1) * stride];
    for i in (0..m).rev() {
        for j in (0..n).rev() {
            dp[i * stride + j] = if left_lines[i] == right_lines[j] {
                dp[(i + 1) * stride + (j + 1)] + 1
            } else {
                dp[(i + 1) * stride + j].max(dp[i * stride + (j + 1)])
            };
        }
    }

    let mut entries: Vec<(&'static str, &[u16])> = Vec::with_capacity(m + n);
    let (mut i, mut j) = (0usize, 0usize);
    while i < m && j < n {
        if left_lines[i] == right_lines[j] {
            entries.push(("same", left_lines[i]));
            i += 1;
            j += 1;
        } else if dp[(i + 1) * stride + j] >= dp[i * stride + (j + 1)] {
            entries.push(("remove", left_lines[i]));
            i += 1;
        } else {
            entries.push(("add", right_lines[j]));
            j += 1;
        }
    }
    while i < m {
        entries.push(("remove", left_lines[i]));
        i += 1;
    }
    while j < n {
        entries.push(("add", right_lines[j]));
        j += 1;
    }

    if json_mode {
        let arr: Vec<JsVal> = entries
            .into_iter()
            .map(|(kind, text)| {
                JsVal::Obj(vec![
                    (
                        "kind".encode_utf16().collect(),
                        JsVal::Str(kind.encode_utf16().collect()),
                    ),
                    ("text".encode_utf16().collect(), JsVal::Str(text.to_vec())),
                ])
            })
            .collect();
        format_outcome(format_js_val(&JsVal::Arr(arr), 2))
    } else {
        let mut out_units: Vec<u16> = Vec::new();
        for (idx, (kind, text)) in entries.into_iter().enumerate() {
            if idx > 0 {
                out_units.push(u16::from(b'\n'));
            }
            let marker = match kind {
                "add" => u16::from(b'+'),
                "remove" => u16::from(b'-'),
                _ => u16::from(b' '),
            };
            out_units.push(marker);
            out_units.push(u16::from(b' '));
            out_units.extend_from_slice(text);
        }
        UtilityOutcome::OkUtf16(out_units)
    }
}

// ---------------------------------------------------------------------------
// 2. jwt-decode
// ---------------------------------------------------------------------------

fn decode_jwt_segment(segment: &str) -> Result<JsVal, String> {
    let mut base64 = String::with_capacity(segment.len() + 4);
    for ch in segment.chars() {
        match ch {
            '-' => base64.push('+'),
            '_' => base64.push('/'),
            _ => base64.push(ch),
        }
    }
    let utf16_len = segment.encode_utf16().count();
    let padded_len = utf16_len.div_ceil(4) * 4;
    for _ in utf16_len..padded_len {
        base64.push('=');
    }
    // WHATWG `atob` strips ASCII whitespace (\t, \n, \f, \r, space).
    let cleaned: String = base64
        .chars()
        .filter(|c| !matches!(c, '\t' | '\n' | '\x0C' | '\r' | ' '))
        .collect();
    let bytes = base64_decode_forgiving(&cleaned).map_err(str::to_string)?;
    let decoded = String::from_utf8_lossy(&bytes);
    let json_text = decoded.strip_prefix('\u{FEFF}').unwrap_or(&decoded);
    let val = parse_js_json(json_text)?;
    match val {
        JsVal::Obj(_) => Ok(val),
        _ => Err("segment is not a JSON object".to_string()),
    }
}

pub fn run_jwt_decode(input: &str) -> UtilityOutcome {
    let trimmed = js_trim(input);
    let segments: Vec<&str> = trimmed.split('.').collect();
    if segments.len() < 2 || segments[0].is_empty() || segments[1].is_empty() {
        return UtilityOutcome::Err {
            reason: "invalid-input",
            detail: "expected a JWT with header and payload segments".to_string(),
        };
    }
    let header = match decode_jwt_segment(segments[0]) {
        Ok(v) => v,
        Err(detail) => {
            return UtilityOutcome::Err {
                reason: "invalid-input",
                detail,
            };
        }
    };
    let payload = match decode_jwt_segment(segments[1]) {
        Ok(v) => v,
        Err(detail) => {
            return UtilityOutcome::Err {
                reason: "invalid-input",
                detail,
            };
        }
    };
    let root = JsVal::Obj(vec![
        ("header".encode_utf16().collect(), header),
        ("payload".encode_utf16().collect(), payload),
    ]);
    // The Node adapter formats inside the block that reports a bad token.
    match format_js_val(&root, 2) {
        Ok(text) => UtilityOutcome::Ok(text),
        Err(detail) => UtilityOutcome::Err {
            reason: "invalid-input",
            detail,
        },
    }
}

// ---------------------------------------------------------------------------
// 3. timestamp
// ---------------------------------------------------------------------------

fn days_from_civil(y: i64, m: i64, d: i64) -> i64 {
    let y = y - i64::from(m <= 2);
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let doy = (153 * (m + if m > 2 { -3 } else { 9 }) + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

fn civil_from_days(z: i64) -> (i64, u32, u32) {
    let z = z + 719_468;
    let era = z.div_euclid(146_097);
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146_096) / 365;
    let y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = (if mp < 10 { mp + 3 } else { mp - 9 }) as u32;
    (y + i64::from(m <= 2), m, d)
}

fn is_leap_year(y: i64) -> bool {
    (y % 4 == 0 && y % 100 != 0) || y % 400 == 0
}

fn format_js_iso_string(ms: i64) -> String {
    let days = ms.div_euclid(86_400_000);
    let rem = ms.rem_euclid(86_400_000);
    let (year, month, day) = civil_from_days(days);
    let hour = rem / 3_600_000;
    let minute = (rem % 3_600_000) / 60_000;
    let second = (rem % 60_000) / 1_000;
    let millis = rem % 1_000;
    let year_str = if (0..=9999).contains(&year) {
        format!("{year:04}")
    } else if year < 0 {
        format!("-{:06}", year.unsigned_abs())
    } else {
        format!("+{year:06}")
    };
    format!("{year_str}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}.{millis:03}Z")
}

/// Map any Gregorian year to an equivalent year in 2000..=2027 (matching leap-year
/// status and Jan-1 weekday, per ECMAScript `EquivalentYearForDST`).
fn equivalent_dst_year(year: i64) -> i64 {
    let leap = is_leap_year(year);
    let jan1_dow = (days_from_civil(year, 1, 1) + 4).rem_euclid(7);
    for cand in 2000..=2027 {
        if is_leap_year(cand) == leap && (days_from_civil(cand, 1, 1) + 4).rem_euclid(7) == jan1_dow
        {
            return cand;
        }
    }
    2000
}

#[cfg(unix)]
fn local_civil_to_utc_ms(
    year: i64,
    month: u32,
    day: u32,
    hour: u32,
    min: u32,
    sec: u32,
    ms: u32,
) -> Option<f64> {
    // Compute naive civil timestamp as UTC, then shift by the local timezone offset
    // computed via `libc::mktime` (using an equivalent year when outside 1902..=2037).
    let days = days_from_civil(year, i64::from(month), i64::from(day));
    let naive_utc_secs =
        days * 86_400 + i64::from(hour) * 3_600 + i64::from(min) * 60 + i64::from(sec);
    let query_year = if (1902..=2037).contains(&year) {
        year
    } else {
        equivalent_dst_year(year)
    };
    let query_days = days_from_civil(query_year, i64::from(month), i64::from(day));
    let query_naive_secs =
        query_days * 86_400 + i64::from(hour) * 3_600 + i64::from(min) * 60 + i64::from(sec);

    let call_mktime = |y: i64, m: u32, d: u32, h: u32, mn: u32, s: u32| -> libc::time_t {
        #[expect(unsafe_code, reason = "query local timezone offset via libc::mktime")]
        // SAFETY: `tm` is zeroed and passed exclusively to `libc::mktime`.
        unsafe {
            let mut tm: libc::tm = std::mem::zeroed();
            tm.tm_year = (y - 1900) as libc::c_int;
            tm.tm_mon = (m - 1) as libc::c_int;
            tm.tm_mday = d as libc::c_int;
            tm.tm_hour = h as libc::c_int;
            tm.tm_min = mn as libc::c_int;
            tm.tm_sec = s as libc::c_int;
            tm.tm_isdst = -1;
            libc::mktime(&mut tm)
        }
    };

    let mut epoch_secs = call_mktime(query_year, month, day, hour, min, sec);
    if epoch_secs == -1 {
        // Distinguish real epoch second -1 from `mktime` error by probing +1 second.
        let probe = call_mktime(query_year, month, day, hour, min, sec + 1);
        if probe != 0 {
            return Some((naive_utc_secs * 1000 + i64::from(ms)) as f64);
        }
        epoch_secs = -1;
    }
    let tz_shift_secs = epoch_secs - query_naive_secs;
    Some(((naive_utc_secs + tz_shift_secs) * 1000 + i64::from(ms)) as f64)
}

#[cfg(windows)]
fn local_civil_to_utc_ms(
    year: i64,
    month: u32,
    day: u32,
    hour: u32,
    min: u32,
    sec: u32,
    ms: u32,
) -> Option<f64> {
    let naive_secs = |y: i64| {
        days_from_civil(y, i64::from(month), i64::from(day)) * 86_400
            + i64::from(hour) * 3_600
            + i64::from(min) * 60
            + i64::from(sec)
    };
    let query_year = if (1902..=2037).contains(&year) {
        year
    } else {
        equivalent_dst_year(year)
    };
    let shift = windows_utc_shift_secs(naive_secs(query_year), std::ptr::null())?;
    Some(((naive_secs(year) + shift) * 1000 + i64::from(ms)) as f64)
}

/// Seconds to add to a local wall-clock time to get UTC in `zone`; null means the
/// machine's own zone.
#[cfg(windows)]
fn windows_utc_shift_secs(
    local_secs: i64,
    zone: *const windows_sys::Win32::System::Time::DYNAMIC_TIME_ZONE_INFORMATION,
) -> Option<i64> {
    use windows_sys::Win32::Foundation::SYSTEMTIME;
    use windows_sys::Win32::System::Time::TzSpecificLocalTimeToSystemTimeEx;

    let days = local_secs.div_euclid(86_400);
    let secs = local_secs.rem_euclid(86_400);
    let (year, month, day) = civil_from_days(days);
    let local = SYSTEMTIME {
        wYear: u16::try_from(year).ok()?,
        wMonth: month as u16,
        wDayOfWeek: 0,
        wDay: day as u16,
        wHour: (secs / 3_600) as u16,
        wMinute: (secs % 3_600 / 60) as u16,
        wSecond: (secs % 60) as u16,
        wMilliseconds: 0,
    };
    let mut utc = local;
    // SAFETY: `zone` is null or valid, and both times are live for the whole call.
    if unsafe { TzSpecificLocalTimeToSystemTimeEx(zone, &local, &mut utc) } == 0 {
        return None;
    }
    let utc_days = days_from_civil(
        i64::from(utc.wYear),
        i64::from(utc.wMonth),
        i64::from(utc.wDay),
    );
    let utc_secs = utc_days * 86_400
        + i64::from(utc.wHour) * 3_600
        + i64::from(utc.wMinute) * 60
        + i64::from(utc.wSecond);
    Some(utc_secs - local_secs)
}

fn parse_two_ascii_digits(bytes: &[u8]) -> Option<u32> {
    if bytes.len() != 2 || !bytes[0].is_ascii_digit() || !bytes[1].is_ascii_digit() {
        return None;
    }
    Some(u32::from(bytes[0] - b'0') * 10 + u32::from(bytes[1] - b'0'))
}

fn parse_iso_tz_offset_ms(tz: &str) -> Option<i64> {
    let bytes = tz.as_bytes();
    if bytes == b"Z" || bytes == b"z" {
        return Some(0);
    }
    let (&sign_b, rest) = bytes.split_first()?;
    let sign = match sign_b {
        b'+' => 1_i64,
        b'-' => -1_i64,
        _ => return None,
    };
    let (hh, mm) = if rest.len() == 5 && rest[2] == b':' {
        (
            i64::from(parse_two_ascii_digits(&rest[0..2])?),
            i64::from(parse_two_ascii_digits(&rest[3..5])?),
        )
    } else if rest.len() == 4 {
        (
            i64::from(parse_two_ascii_digits(&rest[0..2])?),
            i64::from(parse_two_ascii_digits(&rest[2..4])?),
        )
    } else {
        return None;
    };
    if hh > 23 || mm > 59 {
        return None;
    }
    Some(sign * (hh * 3_600_000 + mm * 60_000))
}

fn parse_rfc_tz_offset_ms(tz: &str) -> Option<i64> {
    let t = tz.trim();
    if t.eq_ignore_ascii_case("Z")
        || t.eq_ignore_ascii_case("GMT")
        || t.eq_ignore_ascii_case("UTC")
        || t.eq_ignore_ascii_case("UT")
    {
        return Some(0);
    }
    match t.to_ascii_uppercase().as_str() {
        "EST" => return Some(-5 * 3_600_000),
        "EDT" => return Some(-4 * 3_600_000),
        "CST" => return Some(-6 * 3_600_000),
        "CDT" => return Some(-5 * 3_600_000),
        "MST" => return Some(-7 * 3_600_000),
        "MDT" => return Some(-6 * 3_600_000),
        "PST" => return Some(-8 * 3_600_000),
        "PDT" => return Some(-7 * 3_600_000),
        _ => {}
    }
    let stripped = t
        .strip_prefix("GMT")
        .or_else(|| t.strip_prefix("UTC"))
        .or_else(|| t.strip_prefix("gmt"))
        .or_else(|| t.strip_prefix("utc"))
        .unwrap_or(t);
    parse_iso_tz_offset_ms(stripped)
}

fn parse_hms_frac(rest: &str) -> Option<(u32, u32, u32, u32, &str)> {
    let bytes = rest.as_bytes();
    if bytes.len() < 5 || bytes[2] != b':' {
        return None;
    }
    let hour = parse_two_ascii_digits(&bytes[0..2])?;
    let minute = parse_two_ascii_digits(&bytes[3..5])?;
    let mut rem = &rest[5..];
    let mut second = 0u32;
    let mut millis = 0u32;
    if let Some(after_s) = rem.strip_prefix(':') {
        let sb = after_s.as_bytes();
        if sb.len() < 2 {
            return None;
        }
        second = parse_two_ascii_digits(&sb[0..2])?;
        rem = &after_s[2..];
        if let Some(after_dot) = rem.strip_prefix('.') {
            let digits_len = after_dot.bytes().take_while(u8::is_ascii_digit).count();
            if digits_len == 0 {
                return None;
            }
            let frac = &after_dot[..digits_len];
            let mut m = 0u32;
            for (idx, b) in frac.bytes().take(3).enumerate() {
                let d = u32::from(b - b'0');
                m += d * match idx {
                    0 => 100,
                    1 => 10,
                    _ => 1,
                };
            }
            millis = m;
            rem = &after_dot[digits_len..];
        }
    }
    if hour > 24
        || minute > 59
        || second > 59
        || (hour == 24 && (minute != 0 || second != 0 || millis != 0))
    {
        return None;
    }
    Some((hour, minute, second, millis, rem))
}

fn parse_iso_date(s: &str) -> Option<f64> {
    let mut rest = s;
    let mut year: i64 = if rest.starts_with('+') || rest.starts_with('-') {
        let b = rest.as_bytes();
        if b.len() < 7 || !b[1..7].iter().all(u8::is_ascii_digit) {
            return None;
        }
        let y: i64 = rest[..7].parse().ok()?;
        if rest.starts_with('-') && y == 0 {
            return None;
        }
        rest = &rest[7..];
        y
    } else {
        let b = rest.as_bytes();
        if b.len() < 4 || !b[..4].iter().all(u8::is_ascii_digit) {
            return None;
        }
        let y: i64 = rest[..4].parse().ok()?;
        rest = &rest[4..];
        y
    };

    let mut month = 1u32;
    let mut day = 1u32;
    let mut is_strict_iso = true;
    if let Some(after) = rest.strip_prefix('-') {
        let m_len = after.bytes().take_while(u8::is_ascii_digit).count();
        if m_len == 0 || m_len > 2 {
            return None;
        }
        if m_len != 2 {
            is_strict_iso = false;
        }
        month = after[..m_len].parse().ok()?;
        if !(1..=12).contains(&month) {
            return None;
        }
        rest = &after[m_len..];
        if let Some(after_d) = rest.strip_prefix('-') {
            let d_len = after_d.bytes().take_while(u8::is_ascii_digit).count();
            if d_len == 0 || d_len > 2 {
                return None;
            }
            if d_len != 2 {
                is_strict_iso = false;
            }
            day = after_d[..d_len].parse().ok()?;
            // V8 allows day 1..=31 in ISO strings and rolls over (e.g. 2024-02-30 -> 2024-03-01).
            if !(1..=31).contains(&day) {
                return None;
            }
            rest = &after_d[d_len..];
        }
    }

    if !is_strict_iso || rest.starts_with(' ') {
        (year, month, day) = compose_legacy_date(None, &[year, i64::from(month), i64::from(day)])?;
    }
    if rest.is_empty() {
        // Strict ISO date-only strings (`YYYY`, `YYYY-MM`, `YYYY-MM-DD`) parse as UTC;
        // non-padded forms like `2024-1-5` parse as local time in V8.
        if is_strict_iso {
            let days = days_from_civil(year, i64::from(month), i64::from(day));
            return Some((days * 86_400_000) as f64);
        }
        return local_civil_to_utc_ms(year, month, day, 0, 0, 0, 0);
    }

    let first = rest.as_bytes()[0];
    // V8 takes a `T` separator only after a zero-padded date.
    if first != b' ' && !(is_strict_iso && matches!(first, b'T' | b't')) {
        return None;
    }
    let (hour, minute, second, millis, rem) = parse_hms_frac(&rest[1..])?;
    if rem.is_empty() {
        return local_civil_to_utc_ms(year, month, day, hour, minute, second, millis);
    }
    // Strict ISO time separator `T` only accepts `Z` or `[+-]HH:MM` / `[+-]HHMM`.
    let offset_ms = if first == b' ' {
        parse_rfc_tz_offset_ms(rem)?
    } else {
        parse_iso_tz_offset_ms(rem)?
    };
    let days = days_from_civil(year, i64::from(month), i64::from(day));
    let utc_ms = days * 86_400_000
        + i64::from(hour) * 3_600_000
        + i64::from(minute) * 60_000
        + i64::from(second) * 1_000
        + i64::from(millis)
        - offset_ms;
    Some(utc_ms as f64)
}

fn month_name_to_num(word: &str) -> Option<u32> {
    let lower = word.to_ascii_lowercase();
    let prefix = lower.get(..3)?;
    match prefix {
        "jan" => Some(1),
        "feb" => Some(2),
        "mar" => Some(3),
        "apr" => Some(4),
        "may" => Some(5),
        "jun" => Some(6),
        "jul" => Some(7),
        "aug" => Some(8),
        "sep" => Some(9),
        "oct" => Some(10),
        "nov" => Some(11),
        "dec" => Some(12),
        _ => None,
    }
}

fn is_weekday_word(word: &str) -> bool {
    matches!(
        word.to_ascii_lowercase().as_str(),
        "mon"
            | "tue"
            | "wed"
            | "thu"
            | "fri"
            | "sat"
            | "sun"
            | "monday"
            | "tuesday"
            | "wednesday"
            | "thursday"
            | "friday"
            | "saturday"
            | "sunday"
    )
}

fn parse_flexible_time(token: &str, ampm: Option<&str>) -> Option<(u32, u32, u32, u32)> {
    let tbits: Vec<&str> = token.split(':').collect();
    if tbits.len() < 2 || tbits.len() > 3 {
        return None;
    }
    let mut hour: u32 = tbits[0].parse().ok()?;
    let minute: u32 = tbits[1].parse().ok()?;
    let mut second = 0u32;
    let mut millis = 0u32;
    if let Some(sec_part) = tbits.get(2) {
        if let Some((sec_s, frac_s)) = sec_part.split_once('.') {
            second = sec_s.parse().ok()?;
            for (idx, b) in frac_s.bytes().take(3).enumerate() {
                if !b.is_ascii_digit() {
                    return None;
                }
                millis += u32::from(b - b'0')
                    * match idx {
                        0 => 100,
                        1 => 10,
                        _ => 1,
                    };
            }
        } else {
            second = sec_part.parse().ok()?;
        }
    }
    if let Some(mer) = ampm {
        if !(1..=12).contains(&hour) {
            return None;
        }
        if mer.eq_ignore_ascii_case("pm") && hour < 12 {
            hour += 12;
        } else if mer.eq_ignore_ascii_case("am") && hour == 12 {
            hour = 0;
        }
    }
    if hour > 23 || minute > 59 || second > 59 {
        return None;
    }
    Some((hour, minute, second, millis))
}

/// V8 reads a two-digit year of a non-ISO date as 1950 through 2049.
fn legacy_year(year: i64) -> i64 {
    match year {
        0..=49 => year + 2000,
        50..=99 => year + 1900,
        _ => year,
    }
}

/// Orders the numbers of a non-ISO date as V8's `DayComposer` does: a first
/// number that cannot be a day is the year. Returns `(year, month, day)`.
fn compose_legacy_date(named_month: Option<u32>, numbers: &[i64]) -> Option<(i64, u32, u32)> {
    let year_first = numbers.first().is_some_and(|n| !(1..=31).contains(n));
    let (year, month, day) = match (named_month, numbers) {
        (Some(month), &[year, day]) if year_first => (year, i64::from(month), day),
        (Some(month), &[day, year]) => (year, i64::from(month), day),
        (None, &[year, month, day]) if year_first => (year, month, day),
        (None, &[month, day, year]) => (year, month, day),
        _ => return None,
    };
    // A JavaScript date cannot hold a later year, and a huge one overflows the callers.
    let in_range = year.abs() <= 275_760 && (1..=12).contains(&month) && (1..=31).contains(&day);
    in_range.then_some((legacy_year(year), month as u32, day as u32))
}

fn parse_slash_date(s: &str) -> Option<f64> {
    let mut parts = s.split_ascii_whitespace();
    let date_tok = parts.next()?;
    let bits: Vec<&str> = date_tok.split('/').collect();
    if bits.len() != 3 {
        return None;
    }
    if !bits
        .iter()
        .all(|bit| bit.bytes().all(|b| b.is_ascii_digit()))
    {
        return None;
    }
    let numbers: Vec<i64> = bits.iter().map_while(|bit| bit.parse().ok()).collect();
    let (year, month, day) = compose_legacy_date(None, &numbers)?;
    let rest: Vec<&str> = parts.collect();
    let (mut hour, mut minute, mut second, mut millis) = (0, 0, 0, 0);
    let mut tz_idx = 0usize;
    if let Some(t) = rest.first()
        && t.contains(':')
    {
        let mer = rest
            .get(1)
            .copied()
            .filter(|w| w.eq_ignore_ascii_case("am") || w.eq_ignore_ascii_case("pm"));
        (hour, minute, second, millis) = parse_flexible_time(t, mer)?;
        tz_idx = if mer.is_some() { 2 } else { 1 };
    }
    if tz_idx >= rest.len() {
        return local_civil_to_utc_ms(year, month, day, hour, minute, second, millis);
    }
    let tz_joined = rest[tz_idx..].join(" ");
    let tz_clean = tz_joined.split('(').next().unwrap_or(&tz_joined).trim();
    let offset_ms = parse_rfc_tz_offset_ms(tz_clean)?;
    let days = days_from_civil(year, i64::from(month), i64::from(day));
    let utc_ms = days * 86_400_000
        + i64::from(hour) * 3_600_000
        + i64::from(minute) * 60_000
        + i64::from(second) * 1_000
        + i64::from(millis)
        - offset_ms;
    Some(utc_ms as f64)
}

fn parse_rfc2822_or_named_date(s: &str) -> Option<f64> {
    // Strip parenthesized timezone comment like "(Coordinated Universal Time)".
    let no_comment = s.split('(').next().unwrap_or(s).trim();
    // Split on whitespace, comma, or hyphen inside "15-Jan-2024" (only before time/tz).
    let raw_parts: Vec<&str> = no_comment
        .split(|c: char| c.is_ascii_whitespace() || c == ',')
        .filter(|p| !p.is_empty())
        .collect();
    if raw_parts.is_empty() {
        return None;
    }
    let mut parts: Vec<&str> = Vec::with_capacity(raw_parts.len() + 2);
    for (idx, p) in raw_parts.iter().enumerate() {
        if idx == 0 && is_weekday_word(p) {
            continue;
        }
        // Expand "15-Jan-2024" into ["15", "Jan", "2024"].
        if parts.is_empty() && p.matches('-').count() == 2 && !p.starts_with('-') {
            parts.extend(p.split('-'));
        } else {
            parts.push(p);
        }
    }
    if parts.len() < 3 {
        return None;
    }

    // Two orders: "DD Mon YYYY ..." or "Mon DD YYYY ..."
    let (named_month, first) = match month_name_to_num(parts[1]) {
        Some(month) => (month, parts[0]),
        None => (month_name_to_num(parts[0])?, parts[1]),
    };
    let numbers = [first.parse().ok()?, parts[2].parse().ok()?];
    let (year, month, day) = compose_legacy_date(Some(named_month), &numbers)?;
    let rest_idx = 3usize;

    let (mut hour, mut minute, mut second, mut millis) = (0u32, 0u32, 0u32, 0u32);
    let mut tz_idx = rest_idx;
    if let Some(time_part) = parts.get(rest_idx)
        && time_part.contains(':')
    {
        let mer = parts
            .get(rest_idx + 1)
            .copied()
            .filter(|w| w.eq_ignore_ascii_case("am") || w.eq_ignore_ascii_case("pm"));
        (hour, minute, second, millis) = parse_flexible_time(time_part, mer)?;
        tz_idx += if mer.is_some() { 2 } else { 1 };
    }

    if tz_idx >= parts.len() {
        return local_civil_to_utc_ms(year, month, day, hour, minute, second, millis);
    }
    let tz_joined = parts[tz_idx..].join(" ");
    let offset_ms = parse_rfc_tz_offset_ms(tz_joined.trim())?;
    let days = days_from_civil(year, i64::from(month), i64::from(day));
    let utc_ms = days * 86_400_000
        + i64::from(hour) * 3_600_000
        + i64::from(minute) * 60_000
        + i64::from(second) * 1_000
        + i64::from(millis)
        - offset_ms;
    Some(utc_ms as f64)
}

pub(crate) fn parse_js_date_string(s: &str) -> Option<f64> {
    parse_iso_date(s)
        .or_else(|| parse_slash_date(s))
        .or_else(|| parse_rfc2822_or_named_date(s))
}

fn to_epoch_ms(input: &str) -> Option<f64> {
    let trimmed = js_trim(input);
    if trimmed.is_empty() {
        return None;
    }
    let unsigned = trimmed.strip_prefix('-').unwrap_or(trimmed);
    if !unsigned.is_empty() && unsigned.bytes().all(|b| b.is_ascii_digit()) {
        let numeric = trimmed.parse::<f64>().ok()?;
        if !numeric.is_finite() {
            return None;
        }
        let ms = if unsigned.len() <= 11 {
            numeric * 1000.0
        } else {
            numeric
        };
        return Some(if ms == 0.0 { 0.0 } else { ms });
    }
    parse_js_date_string(trimmed)
}

pub fn run_timestamp(input: &str) -> UtilityOutcome {
    let Some(epoch_ms) = to_epoch_ms(input) else {
        return UtilityOutcome::Err {
            reason: "invalid-input",
            detail: "expected a Unix epoch or a parseable date string".to_string(),
        };
    };
    let clipped = epoch_ms.trunc();
    if !clipped.is_finite() || clipped.abs() > JS_MAX_TIME_MS {
        return UtilityOutcome::Err {
            reason: "invalid-input",
            detail: "out of range".to_string(),
        };
    }
    let iso = format_js_iso_string(clipped as i64);
    let ms_str = runcapsule_rs::js::number_to_string(if epoch_ms == 0.0 { 0.0 } else { epoch_ms });
    let sec = (epoch_ms / 1000.0).floor();
    let sec_str = runcapsule_rs::js::number_to_string(if sec == 0.0 { 0.0 } else { sec });
    UtilityOutcome::Ok(format!(
        "ISO 8601: {iso}\nEpoch ms: {ms_str}\nEpoch s:  {sec_str}"
    ))
}

// ---------------------------------------------------------------------------
// 4. color-convert
// ---------------------------------------------------------------------------

struct Rgb {
    r: f64,
    g: f64,
    b: f64,
    a: f64,
}

fn js_round_non_neg(v: f64) -> i64 {
    (v + 0.5).floor() as i64
}

fn clamp_byte(v: f64) -> u8 {
    js_round_non_neg(v).clamp(0, 255) as u8
}

fn parse_color(input: &str) -> Option<Rgb> {
    let trimmed = js_trim(input).to_lowercase();
    if let Some(hex) = trimmed.strip_prefix('#') {
        if !(3..=8).contains(&hex.len()) || !hex.bytes().all(|b| b.is_ascii_hexdigit()) {
            return None;
        }
        return match hex.len() {
            3 | 4 => {
                let bytes = hex.as_bytes();
                let dup = |b: u8| -> Option<f64> {
                    let s = [b, b];
                    u8::from_str_radix(std::str::from_utf8(&s).ok()?, 16)
                        .ok()
                        .map(f64::from)
                };
                let r = dup(bytes[0])?;
                let g = dup(bytes[1])?;
                let b = dup(bytes[2])?;
                let a = if hex.len() == 4 {
                    dup(bytes[3])? / 255.0
                } else {
                    1.0
                };
                Some(Rgb { r, g, b, a })
            }
            6 | 8 => {
                let r = f64::from(u8::from_str_radix(&hex[0..2], 16).ok()?);
                let g = f64::from(u8::from_str_radix(&hex[2..4], 16).ok()?);
                let b = f64::from(u8::from_str_radix(&hex[4..6], 16).ok()?);
                let a = if hex.len() == 8 {
                    f64::from(u8::from_str_radix(&hex[6..8], 16).ok()?) / 255.0
                } else {
                    1.0
                };
                Some(Rgb { r, g, b, a })
            }
            _ => None,
        };
    }

    if let Some(inner) = trimmed
        .strip_prefix("rgb(")
        .and_then(|s| s.strip_suffix(')'))
    {
        let parts: Vec<&str> = inner.split(',').collect();
        if parts.len() != 3 {
            return None;
        }
        let parse_chan = |s: &str| -> Option<f64> {
            let t = js_trim(s);
            if t.is_empty() || t.len() > 3 || !t.bytes().all(|b| b.is_ascii_digit()) {
                return None;
            }
            let n: u32 = t.parse().ok()?;
            (n <= 255).then_some(f64::from(n))
        };
        return Some(Rgb {
            r: parse_chan(parts[0])?,
            g: parse_chan(parts[1])?,
            b: parse_chan(parts[2])?,
            a: 1.0,
        });
    }

    if let Some(inner) = trimmed
        .strip_prefix("rgba(")
        .and_then(|s| s.strip_suffix(')'))
    {
        let parts: Vec<&str> = inner.split(',').collect();
        if parts.len() != 4 {
            return None;
        }
        let parse_chan = |s: &str| -> Option<f64> {
            let t = js_trim(s);
            if t.is_empty() || t.len() > 3 || !t.bytes().all(|b| b.is_ascii_digit()) {
                return None;
            }
            let n: u32 = t.parse().ok()?;
            (n <= 255).then_some(f64::from(n))
        };
        let a_str = js_trim(parts[3]);
        // Must match `[+-]?(?:\d+|\d*\.\d+)`
        let body = a_str
            .strip_prefix('+')
            .or_else(|| a_str.strip_prefix('-'))
            .unwrap_or(a_str);
        let valid_alpha_syntax = if let Some((whole, frac)) = body.split_once('.') {
            !frac.is_empty()
                && whole.bytes().all(|b| b.is_ascii_digit())
                && frac.bytes().all(|b| b.is_ascii_digit())
        } else {
            !body.is_empty() && body.bytes().all(|b| b.is_ascii_digit())
        };
        if !valid_alpha_syntax {
            return None;
        }
        let a: f64 = a_str.parse().ok()?;
        if !a.is_finite() || !(0.0..=1.0).contains(&a) {
            return None;
        }
        return Some(Rgb {
            r: parse_chan(parts[0])?,
            g: parse_chan(parts[1])?,
            b: parse_chan(parts[2])?,
            a,
        });
    }

    None
}

pub fn run_color_convert(input: &str) -> UtilityOutcome {
    let Some(rgb) = parse_color(input) else {
        return UtilityOutcome::Err {
            reason: "invalid-input",
            detail: "expected a hex or rgb()/rgba() color".to_string(),
        };
    };

    let rb = clamp_byte(rgb.r);
    let gb = clamp_byte(rgb.g);
    let bb = clamp_byte(rgb.b);
    let hex = if rgb.a < 1.0 {
        format!("#{rb:02x}{gb:02x}{bb:02x}{:02x}", clamp_byte(rgb.a * 255.0))
    } else {
        format!("#{rb:02x}{gb:02x}{bb:02x}")
    };

    let rn = rgb.r / 255.0;
    let gn = rgb.g / 255.0;
    let bn = rgb.b / 255.0;
    let max = rn.max(gn).max(bn);
    let min = rn.min(gn).min(bn);
    let delta = max - min;
    let l = (max + min) / 2.0;
    let mut h = 0.0_f64;
    let mut s = 0.0_f64;
    if delta != 0.0 {
        s = delta / (1.0 - (2.0 * l - 1.0).abs());
        if max == rn {
            h = ((gn - bn) / delta) % 6.0;
        } else if max == gn {
            h = (bn - rn) / delta + 2.0;
        } else {
            h = (rn - gn) / delta + 4.0;
        }
        h *= 60.0;
        if h < 0.0 {
            h += 360.0;
        }
    }
    let h_out = js_round_non_neg(h);
    let s_out = js_round_non_neg(s * 100.0);
    let l_out = js_round_non_neg(l * 100.0);

    let rgb_line = if rgb.a < 1.0 {
        // Exact ECMA-262 `Number(a.toFixed(3))`: only odd multiples of 1/16 are
        // exact dyadic half-thousandths where JS rounds up while Rust rounds half-to-even.
        let s16 = rgb.a * 16.0;
        let a_rounded = if s16.fract() == 0.0 && (s16 as i64) % 2 != 0 {
            ((rgb.a * 1000.0).floor() + 1.0) / 1000.0
        } else {
            format!("{:.3}", rgb.a).parse::<f64>().unwrap_or(0.0)
        };
        let a_str =
            runcapsule_rs::js::number_to_string(if a_rounded == 0.0 { 0.0 } else { a_rounded });
        format!("rgba({rb}, {gb}, {bb}, {a_str})")
    } else {
        format!("rgb({rb}, {gb}, {bb})")
    };

    UtilityOutcome::Ok(format!(
        "HEX: {hex}\nRGB: {rgb_line}\nHSL: hsl({h_out}, {s_out}%, {l_out}%)"
    ))
}

// ---------------------------------------------------------------------------
// 5. uuid
// ---------------------------------------------------------------------------

const CROCKFORD_ALPHABET: &[u8; 32] = b"0123456789ABCDEFGHJKMNPQRSTVWXYZ";

fn format_uuid_bytes(bytes: &[u8; 16]) -> String {
    let mut hex = String::with_capacity(36);
    for (i, &b) in bytes.iter().enumerate() {
        if matches!(i, 4 | 6 | 8 | 10) {
            hex.push('-');
        }
        const H: &[u8; 16] = b"0123456789abcdef";
        hex.push(H[(b >> 4) as usize] as char);
        hex.push(H[(b & 0x0f) as usize] as char);
    }
    hex
}

fn encode_crockford(mut value: u128, length: usize) -> String {
    let mut out = vec![b'0'; length];
    for slot in out.iter_mut().rev() {
        *slot = CROCKFORD_ALPHABET[(value & 31) as usize];
        value >>= 5;
    }
    String::from_utf8(out).unwrap_or_default()
}

fn now_unix_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_millis() as u64)
}

fn generate_uuid_v4() -> String {
    let mut bytes = [0u8; 16];
    fill_random_bytes(&mut bytes);
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    format_uuid_bytes(&bytes)
}

fn generate_uuid_v7() -> String {
    let ms = now_unix_ms();
    let mut bytes = [0u8; 16];
    for i in 0..6 {
        bytes[5 - i] = ((ms >> (8 * i)) & 0xff) as u8;
    }
    fill_random_bytes(&mut bytes[6..16]);
    bytes[6] = (bytes[6] & 0x0f) | 0x70;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    format_uuid_bytes(&bytes)
}

fn generate_ulid() -> String {
    let ms = u128::from(now_unix_ms());
    let ts = encode_crockford(ms, 10);
    let mut rand_bytes = [0u8; 10];
    fill_random_bytes(&mut rand_bytes);
    let mut rand_val = 0u128;
    for &b in &rand_bytes {
        rand_val = (rand_val << 8) | u128::from(b);
    }
    let rand_part = encode_crockford(rand_val, 16);
    format!("{ts}{rand_part}")
}

pub fn run_uuid(format: &str, count_raw: &str, hyphens: bool) -> UtilityOutcome {
    let num = js_to_number(count_raw);
    let count = if !num.is_finite() || num <= 0.0 {
        0
    } else {
        (num.floor() as usize).min(UUID_ADAPTER_MAX_COUNT)
    };
    let mut ids = Vec::with_capacity(count);
    for _ in 0..count {
        let mut id = match format {
            "v7" => generate_uuid_v7(),
            "ulid" => generate_ulid(),
            _ => generate_uuid_v4(),
        };
        if !hyphens {
            id.retain(|c| c != '-');
        }
        ids.push(id);
    }
    UtilityOutcome::Ok(ids.join("\n"))
}

// ---------------------------------------------------------------------------
// 6. lorem-ipsum
// ---------------------------------------------------------------------------

const CLASSIC_OPENING_WORDS: &str = "Lorem ipsum dolor sit amet, consectetur adipiscing elit";

const LOREM_CORPUS: &[&str] = &[
    "lorem",
    "ipsum",
    "dolor",
    "sit",
    "amet",
    "consectetur",
    "adipiscing",
    "elit",
    "sed",
    "do",
    "eiusmod",
    "tempor",
    "incididunt",
    "ut",
    "labore",
    "et",
    "dolore",
    "magna",
    "aliqua",
    "enim",
    "ad",
    "minim",
    "veniam",
    "quis",
    "nostrud",
    "exercitation",
    "ullamco",
    "laboris",
    "nisi",
    "aliquip",
    "ex",
    "ea",
    "commodo",
    "consequat",
    "duis",
    "aute",
    "irure",
    "in",
    "reprehenderit",
    "voluptate",
    "velit",
    "esse",
    "cillum",
    "eu",
    "fugiat",
    "nulla",
    "pariatur",
    "excepteur",
    "sint",
    "occaecat",
    "cupidatat",
    "non",
    "proident",
    "sunt",
    "culpa",
    "qui",
    "officia",
    "deserunt",
    "mollit",
    "anim",
    "id",
    "est",
    "laborum",
    "curabitur",
    "pretium",
    "tincidunt",
    "lacus",
    "gravida",
    "orci",
    "vivamus",
    "placerat",
    "suscipit",
    "purus",
    "donec",
    "aliquet",
    "faucibus",
    "augue",
    "vitae",
    "mauris",
];

fn capitalize_ascii(word: &str) -> String {
    let mut chars = word.chars();
    let Some(first) = chars.next() else {
        return String::new();
    };
    let mut out = first.to_uppercase().to_string();
    out.push_str(chars.as_str());
    out
}

fn build_lorem_sentence(rng: &mut FastRng, leading: Option<&str>) -> String {
    if let Some(lead) = leading {
        return format!("{lead}.");
    }
    let length = rng.range_inclusive(5, 12);
    let mut words: Vec<String> = Vec::with_capacity(length);
    for _ in 0..length {
        let idx = rng.range_inclusive(0, LOREM_CORPUS.len() - 1);
        words.push(LOREM_CORPUS[idx].to_string());
    }
    words[0] = capitalize_ascii(&words[0]);
    if length >= 6 {
        let comma_at = rng.range_inclusive(2, length - 3);
        words[comma_at].push(',');
    }
    format!("{}.", words.join(" "))
}

fn build_lorem_paragraph(rng: &mut FastRng, leading: Option<&str>) -> String {
    let length = rng.range_inclusive(3, 6);
    let mut sentences = Vec::with_capacity(length);
    for i in 0..length {
        if i == 0 && leading.is_some() {
            sentences.push(build_lorem_sentence(rng, leading));
        } else {
            sentences.push(build_lorem_sentence(rng, None));
        }
    }
    sentences.join(" ")
}

pub fn run_lorem_ipsum(unit: &str, count_raw: &str, start_with_classic: bool) -> UtilityOutcome {
    let num = js_to_number(count_raw);
    let max = match unit {
        "words" => LOREM_IPSUM_MAX_WORDS,
        "sentences" => LOREM_IPSUM_MAX_SENTENCES,
        _ => LOREM_IPSUM_MAX_PARAGRAPHS,
    };
    let count = if !num.is_finite() || num <= 0.0 {
        0
    } else {
        (num.floor() as usize).min(max)
    };
    if count == 0 {
        return UtilityOutcome::Ok(String::new());
    }

    let mut rng = FastRng::from_os();
    match unit {
        "words" => {
            let mut words: Vec<String> = Vec::with_capacity(count);
            if start_with_classic {
                let classic = CLASSIC_OPENING_WORDS.replace(',', "");
                for w in classic.split(' ') {
                    if words.len() >= count {
                        break;
                    }
                    words.push(w.to_string());
                }
            }
            while words.len() < count {
                let w = LOREM_CORPUS[rng.range_inclusive(0, LOREM_CORPUS.len() - 1)];
                if words.is_empty() {
                    words.push(capitalize_ascii(w));
                } else {
                    words.push(w.to_string());
                }
            }
            UtilityOutcome::Ok(words.join(" "))
        }
        "sentences" => {
            let mut sentences = Vec::with_capacity(count);
            for i in 0..count {
                if i == 0 && start_with_classic {
                    sentences.push(build_lorem_sentence(&mut rng, Some(CLASSIC_OPENING_WORDS)));
                } else {
                    sentences.push(build_lorem_sentence(&mut rng, None));
                }
            }
            UtilityOutcome::Ok(sentences.join(" "))
        }
        _ => {
            let mut paragraphs = Vec::with_capacity(count);
            for i in 0..count {
                if i == 0 && start_with_classic {
                    paragraphs.push(build_lorem_paragraph(&mut rng, Some(CLASSIC_OPENING_WORDS)));
                } else {
                    paragraphs.push(build_lorem_paragraph(&mut rng, None));
                }
            }
            UtilityOutcome::Ok(paragraphs.join("\n\n"))
        }
    }
}

// ---------------------------------------------------------------------------
// 7. string-inspect
// ---------------------------------------------------------------------------

fn in_bidi_range(cp: u32) -> bool {
    (0x202A..=0x202E).contains(&cp) || (0x2066..=0x2069).contains(&cp)
}

fn in_zero_width_range(cp: u32) -> bool {
    (0x200B..=0x200F).contains(&cp)
        || (0x2028..=0x202F).contains(&cp)
        || (0x2060..=0x206F).contains(&cp)
        || cp == 0xFEFF
}

pub fn run_string_inspect(input: &str) -> UtilityOutcome {
    let graphemes = UnicodeSegmentation::graphemes(input, true).count();
    let code_points = input.chars().count();
    let utf16 = input.encode_utf16().count();
    let utf8 = input.len();
    let mut zero_width = 0usize;
    let mut bidi = 0usize;
    for ch in input.chars() {
        let cp = ch as u32;
        if in_bidi_range(cp) {
            bidi += 1;
        } else if in_zero_width_range(cp) {
            zero_width += 1;
        }
    }
    UtilityOutcome::Ok(format!(
        "Graphemes: {graphemes}\nCode points: {code_points}\nUTF-16 units: {utf16}\nUTF-8 bytes: {utf8}\nWarnings: zero-width {zero_width}, bidi-control {bidi}"
    ))
}

// ---------------------------------------------------------------------------
// 8. cron-phrase (backed by gated `cronphrase-rs`)
// ---------------------------------------------------------------------------

fn cron_note_template(key: &str) -> Option<&'static str> {
    match key {
        "utilities.tool.cron.phrase.assumption.minuteZero" => Some("Assumed minute 0."),
        "utilities.tool.cron.phrase.assumption.midnight" => Some("No time given; assumed 00:00."),
        "utilities.tool.cron.phrase.assumption.monday" => Some("No weekday given; assumed Monday."),
        "utilities.tool.cron.phrase.assumption.firstOfMonth" => Some("Assumed day 1 of the month."),
        "utilities.tool.cron.phrase.assumption.daily" => Some("Runs every day at that time."),
        "utilities.tool.cron.phrase.assumption.hourlyWindow" => Some("Hourly within the window."),
        "utilities.tool.cron.phrase.assumption.pmWindowEnd" => {
            Some("Read the window end as {{shifted}}:00 ({{end}} pm).")
        }
        "utilities.tool.cron.phrase.assumption.january" => {
            Some("A yearly schedule needs a date; assumed January 1.")
        }
        "utilities.tool.cron.phrase.caveat.noYearField" => Some(
            "Cron has no year field, so an every-{{step}}-years cadence cannot be expressed. This fires every January 1 instead.",
        ),
        "utilities.tool.cron.phrase.caveat.nonstandardNthWeekday" => {
            Some("The # operator (nth weekday of the month) is a Quartz extension, not POSIX cron.")
        }
        "utilities.tool.cron.phrase.caveat.nonstandardLastWeekday" => Some(
            "The L operator on a weekday (last one of the month) is a Quartz extension, not POSIX cron.",
        ),
        "utilities.tool.cron.phrase.assumption.semiMonthly" => {
            Some("A fortnightly cadence has no single cron form; read as the 1st and the 15th.")
        }
        "utilities.tool.cron.phrase.caveat.semiMonthlyGap" => Some(
            "The gap is not uniform: 14 days from the 1st to the 15th, then 14 to 17 days from the 15th to the next 1st.",
        ),
        "utilities.tool.cron.phrase.caveat.domStepReset" => Some(
            "The {{step}}-day step restarts at the start of every month, so the gap breaks at month boundaries.",
        ),
        "utilities.tool.cron.phrase.caveat.domDowUnion" => Some(
            "Cron treats day-of-month plus weekday as either/or: this fires on those dates AND on those weekdays.",
        ),
        "utilities.tool.cron.phrase.caveat.nonstandardLast" => {
            Some("L (last day) is not POSIX-standard cron; check your scheduler accepts it.")
        }
        "utilities.tool.cron.phrase.caveat.minuteStepUneven" => Some(
            "60 is not divisible by {{step}}; the count restarts each hour, leaving a {{tail}}-minute gap.",
        ),
        "utilities.tool.cron.phrase.caveat.hourStepUneven" => Some(
            "24 is not divisible by {{step}}; the count restarts at midnight, leaving a {{tail}}-hour gap.",
        ),
        "utilities.tool.cron.phrase.caveat.monthStepUneven" => Some(
            "12 is not divisible by {{step}}; the count restarts each January, leaving a {{tail}}-month gap.",
        ),
        "utilities.tool.cron.phrase.unsupported.multiWeek" => Some(
            "Cron cannot express a continuous every-{{step}}-weeks schedule. Closest options: fixed days like 1,15, or run weekly and skip inside the job.",
        ),
        "utilities.tool.cron.phrase.unsupported.mixedTimes" => Some(
            "One cron expression cannot combine times with different minutes (the fields multiply). Create one expression per time.",
        ),
        "utilities.tool.cron.phrase.unsupported.stepOutOfRange" => Some(
            "A step of {{step}} does not fit this cron field (maximum {{max}}). Express it with the next larger unit.",
        ),
        "utilities.tool.cron.phrase.unsupported.conflictingIntervals" => Some(
            "The phrase asks for two competing cadences at once. Keep one interval per expression.",
        ),
        _ => None,
    }
}

fn render_cron_note(note: &Value) -> String {
    let key = note.get("key").and_then(Value::as_str).unwrap_or("");
    let template = cron_note_template(key).unwrap_or(key);
    let values = note.get("values").and_then(Value::as_object);
    let mut out = String::with_capacity(template.len());
    let mut rest = template;
    while let Some(open) = rest.find("{{") {
        out.push_str(&rest[..open]);
        let after = &rest[open + 2..];
        if let Some(close) = after.find("}}") {
            let name = &after[..close];
            if !name.is_empty() && name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_') {
                if let Some(val) = values.and_then(|m| m.get(name)) {
                    match val {
                        Value::String(s) => out.push_str(s),
                        Value::Number(n) => out.push_str(&n.to_string()),
                        other => out.push_str(&other.to_string()),
                    }
                } else {
                    out.push_str("{{");
                    out.push_str(name);
                    out.push_str("}}");
                }
                rest = &after[close + 2..];
                continue;
            }
        }
        out.push_str("{{");
        rest = after;
    }
    out.push_str(rest);
    out
}

pub fn run_cron_phrase(input: &str, annotate: bool) -> UtilityOutcome {
    let result = match cronphrase_rs::port::phrase_to_cron(input.to_string()) {
        Ok(v) => v,
        Err(detail) => {
            return UtilityOutcome::Err {
                reason: "execution-error",
                detail,
            };
        }
    };
    if result.get("ok").and_then(Value::as_bool) != Some(true) {
        let reason = result.get("reason").and_then(Value::as_str).unwrap_or("");
        return match reason {
            "empty" => UtilityOutcome::Err {
                reason: "invalid-input",
                detail: "Empty phrase.".to_string(),
            },
            "unrecognized" => {
                let leftover: Vec<&str> = result
                    .get("leftover")
                    .and_then(Value::as_array)
                    .map(|arr| arr.iter().filter_map(Value::as_str).collect())
                    .unwrap_or_default();
                let suffix = if leftover.is_empty() {
                    String::new()
                } else {
                    format!(" Not understood: {}.", leftover.join(", "))
                };
                UtilityOutcome::Err {
                    reason: "invalid-input",
                    detail: format!("Could not turn the phrase into a schedule.{suffix}"),
                }
            }
            _ => {
                let detail = result
                    .get("detail")
                    .map(render_cron_note)
                    .unwrap_or_else(|| "Unsupported schedule.".to_string());
                UtilityOutcome::Err {
                    reason: "unsupported",
                    detail,
                }
            }
        };
    }

    let expr = result
        .get("expression")
        .and_then(Value::as_str)
        .unwrap_or("");
    if !annotate {
        return UtilityOutcome::Ok(expr.to_string());
    }
    let mut lines = vec![expr.to_string()];
    if let Some(assumptions) = result.get("assumptions").and_then(Value::as_array) {
        for note in assumptions {
            lines.push(format!("# assumption: {}", render_cron_note(note)));
        }
    }
    if let Some(caveats) = result.get("caveats").and_then(Value::as_array) {
        for note in caveats {
            lines.push(format!("# caveat: {}", render_cron_note(note)));
        }
    }
    UtilityOutcome::Ok(lines.join("\n"))
}

// ---------------------------------------------------------------------------
// 9. regex-replace (ECMA-262 via `regress`)
// ---------------------------------------------------------------------------

fn expand_js_replacement(input: &str, m: &regress::Match, replacement: &str) -> String {
    let mut out = String::with_capacity(replacement.len());
    let bytes = replacement.as_bytes();
    let num_groups = m.captures.len();
    let has_named = m.named_groups().next().is_some();
    let mut i = 0usize;

    while i < bytes.len() {
        if bytes[i] != b'$' || i + 1 >= bytes.len() {
            let ch = replacement[i..].chars().next().unwrap();
            out.push(ch);
            i += ch.len_utf8();
            continue;
        }
        match bytes[i + 1] {
            b'$' => {
                out.push('$');
                i += 2;
            }
            b'&' => {
                out.push_str(&input[m.range()]);
                i += 2;
            }
            b'`' => {
                out.push_str(&input[..m.start()]);
                i += 2;
            }
            b'\'' => {
                out.push_str(&input[m.end()..]);
                i += 2;
            }
            b'<' if has_named => {
                if let Some(close_rel) = replacement[i + 2..].find('>') {
                    let name = &replacement[i + 2..i + 2 + close_rel];
                    if let Some((_, Some(range))) = m.named_groups().find(|(k, _)| *k == name) {
                        out.push_str(&input[range]);
                    }
                    i += 2 + close_rel + 1;
                } else {
                    out.push('$');
                    i += 1;
                }
            }
            d if d.is_ascii_digit() => {
                let d1 = usize::from(d - b'0');
                let mut consumed = 0usize;
                let mut group_idx = 0usize;
                if let Some(&d2_b) = bytes.get(i + 2)
                    && d2_b.is_ascii_digit()
                {
                    let nn = d1 * 10 + usize::from(d2_b - b'0');
                    if nn >= 1 && nn <= num_groups {
                        group_idx = nn;
                        consumed = 3;
                    }
                }
                if consumed == 0 && d1 >= 1 && d1 <= num_groups {
                    group_idx = d1;
                    consumed = 2;
                }
                if consumed > 0 {
                    if let Some(range) = m.group(group_idx) {
                        out.push_str(&input[range]);
                    }
                    i += consumed;
                } else {
                    out.push('$');
                    i += 1;
                }
            }
            _ => {
                out.push('$');
                i += 1;
            }
        }
    }
    out
}

pub fn run_regex_replace(
    input: &str,
    pattern: &str,
    flags: &str,
    replacement: &str,
) -> UtilityOutcome {
    if pattern.is_empty() {
        return UtilityOutcome::Ok(input.to_string());
    }
    // Validate ECMA-262 RegExp flags strictly (regress ignores unknown flags).
    let mut seen = [false; 8]; // d, g, i, m, s, u, v, y
    let mut global = false;
    let mut sticky = false;
    let mut regress_flags = regress::Flags::default();
    for ch in flags.chars() {
        let slot = match ch {
            'd' => 0,
            'g' => {
                global = true;
                1
            }
            'i' => {
                regress_flags.icase = true;
                2
            }
            'm' => {
                regress_flags.multiline = true;
                3
            }
            's' => {
                regress_flags.dot_all = true;
                4
            }
            'u' => {
                regress_flags.unicode = true;
                5
            }
            'v' => {
                regress_flags.unicode_sets = true;
                6
            }
            'y' => {
                sticky = true;
                7
            }
            _ => {
                return UtilityOutcome::Err {
                    reason: "invalid-options",
                    detail: format!("Invalid flags supplied to RegExp constructor '{flags}'"),
                };
            }
        };
        if seen[slot] {
            return UtilityOutcome::Err {
                reason: "invalid-options",
                detail: format!("Invalid flags supplied to RegExp constructor '{flags}'"),
            };
        }
        seen[slot] = true;
    }
    if regress_flags.unicode && regress_flags.unicode_sets {
        return UtilityOutcome::Err {
            reason: "invalid-options",
            detail: format!("Invalid flags supplied to RegExp constructor '{flags}'"),
        };
    }

    let regex = match regress::Regex::with_flags(pattern, regress_flags) {
        Ok(r) => r,
        Err(err) => {
            return UtilityOutcome::Err {
                reason: "invalid-options",
                detail: format!("Invalid regular expression: /{pattern}/{flags}: {err}"),
            };
        }
    };

    if !global {
        let found = regex
            .find_from(input, 0)
            .next()
            .filter(|m| !sticky || m.start() == 0);
        let Some(m) = found else {
            return UtilityOutcome::Ok(input.to_string());
        };
        let mut out = String::with_capacity(input.len() + replacement.len());
        out.push_str(&input[..m.start()]);
        out.push_str(&expand_js_replacement(input, &m, replacement));
        out.push_str(&input[m.end()..]);
        return UtilityOutcome::Ok(out);
    }

    let mut matches: Vec<regress::Match> = Vec::new();
    let mut pos = 0usize;
    loop {
        let next = regex.find_from(input, pos).next();
        let Some(m) = next else { break };
        if sticky && m.start() != pos {
            break;
        }
        matches.push(m.clone());
        if matches.len() > REGEX_MATCH_LIMIT {
            return UtilityOutcome::Err {
                reason: "execution-error",
                detail: "Match count exceeded 10,000 cap".to_string(),
            };
        }
        if m.start() == m.end() {
            if m.end() >= input.len() {
                break;
            }
            let ch = input[m.end()..].chars().next().unwrap();
            pos = m.end() + ch.len_utf8();
        } else {
            pos = m.end();
        }
    }

    let mut out = String::with_capacity(input.len());
    let mut last = 0usize;
    for m in &matches {
        out.push_str(&input[last..m.start()]);
        out.push_str(&expand_js_replacement(input, m, replacement));
        last = m.end();
    }
    out.push_str(&input[last..]);
    UtilityOutcome::Ok(out)
}

// ---------------------------------------------------------------------------
// 10. ICU4X CLDR `en` collation (line-sort `numeric: true` + `localeCompare`)
// ---------------------------------------------------------------------------

use std::sync::LazyLock;

use icu_collator::options::CollatorOptions;
use icu_collator::preferences::CollationNumericOrdering;
use icu_collator::{Collator, CollatorBorrowed, CollatorPreferences};

static EN_NUMERIC_COLLATOR: LazyLock<CollatorBorrowed<'static>> = LazyLock::new(|| {
    let mut prefs = CollatorPreferences::default();
    prefs.numeric_ordering = Some(CollationNumericOrdering::True);
    Collator::try_new(prefs, CollatorOptions::default()).expect("built-in ICU collation data")
});

static EN_LOCALE_COLLATOR: LazyLock<CollatorBorrowed<'static>> = LazyLock::new(|| {
    Collator::try_new(CollatorPreferences::default(), CollatorOptions::default())
        .expect("built-in ICU collation data")
});

/// Natural numeric collation matching `a.localeCompare(b, 'en', { numeric: true })`.
pub fn compare_en_numeric(a: &str, b: &str) -> Ordering {
    EN_NUMERIC_COLLATOR.compare(a, b)
}

/// Default English locale collation matching `a.localeCompare(b)`.
pub fn compare_en_locale(a: &str, b: &str) -> Ordering {
    EN_LOCALE_COLLATOR.compare(a, b)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(windows)]
    #[test]
    fn local_time_uses_the_time_zone_offset() {
        use windows_sys::Win32::System::Time::DYNAMIC_TIME_ZONE_INFORMATION;
        // Windows reads the rules from the registry by key name and fails without one.
        let mut eastern = DYNAMIC_TIME_ZONE_INFORMATION::default();
        for (slot, unit) in eastern
            .TimeZoneKeyName
            .iter_mut()
            .zip("Eastern Standard Time".encode_utf16())
        {
            *slot = unit;
        }
        let local = |month| days_from_civil(2024, month, 15) * 86_400 + 10 * 3_600;
        assert_eq!(windows_utc_shift_secs(local(1), &eastern), Some(18_000));
        assert_eq!(windows_utc_shift_secs(local(7), &eastern), Some(14_400));
        // Production passes null for the machine's own zone.
        let own = windows_utc_shift_secs(local(1), std::ptr::null());
        assert!(own.is_some_and(|shift| shift.abs() <= 14 * 3_600));
    }

    #[test]
    fn numeric_collation_matches_node_en() {
        assert_eq!(compare_en_numeric("item2", "item10"), Ordering::Less);
        assert_eq!(compare_en_numeric("item01", "item1"), Ordering::Equal);
        assert_eq!(compare_en_numeric("a", "A"), Ordering::Less);
        assert_eq!(compare_en_numeric("A", "b"), Ordering::Less);
        assert_eq!(compare_en_numeric("file-2", "file_10"), Ordering::Greater);
        assert_eq!(compare_en_numeric("café", "cafe"), Ordering::Greater);
        assert_eq!(compare_en_numeric("café", "caff"), Ordering::Less);
    }

    #[test]
    fn color_and_timestamp_and_diff() {
        match run_color_convert("#0f8") {
            UtilityOutcome::Ok(v) => {
                assert!(v.contains("HEX: #00ff88") && v.contains("rgb(0, 255, 136)"))
            }
            _ => panic!("expected color ok"),
        }
        match run_timestamp("1700000000") {
            UtilityOutcome::Ok(v) => {
                assert!(v.contains("ISO 8601: 2023-11-14T22:13:20.000Z"));
                assert!(v.contains("Epoch ms: 1700000000000"));
                assert!(v.contains("Epoch s:  1700000000"));
            }
            _ => panic!("expected timestamp ok"),
        }
        match run_diff_text("a\nc", "a\nb", false) {
            UtilityOutcome::OkUtf16(u) => assert_eq!(String::from_utf16_lossy(&u), "  a\n- b\n+ c"),
            _ => panic!("expected diff ok"),
        }
    }

    #[test]
    fn regex_replace_and_string_inspect() {
        match run_regex_replace("foo 123 bar 456", r"(?<num>\d+)", "g", "[$<num>:$1]") {
            UtilityOutcome::Ok(v) => assert_eq!(v, "foo [123:123] bar [456:456]"),
            _ => panic!("expected regex replace ok"),
        }
        match run_string_inspect("a\u{200B}b\u{202E}c") {
            UtilityOutcome::Ok(v) => assert!(v.contains("Warnings: zero-width 1, bidi-control 1")),
            _ => panic!("expected string inspect ok"),
        }
    }
}
