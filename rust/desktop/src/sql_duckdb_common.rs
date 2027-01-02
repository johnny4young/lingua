//! Shared DuckDB / Arrow conversion, SQL statement splitting, mounted-folder
//! path validation & rewriting, and error scrubbing for `sql_local.rs` and
//! `sql_duckdb.rs`.

use std::collections::HashSet;
use std::path::Path;
use std::sync::{LazyLock, mpsc};
use std::thread;
use std::time::Duration;

use duckdb::arrow::array::{
    Array, ArrayRef, BinaryArray, BinaryViewArray, BooleanArray, Date32Array, Date64Array,
    Decimal128Array, Decimal256Array, DictionaryArray, FixedSizeBinaryArray, FixedSizeListArray,
    Float32Array, Float64Array, Int8Array, Int16Array, Int32Array, Int64Array,
    IntervalDayTimeArray, IntervalMonthDayNanoArray, IntervalYearMonthArray, LargeBinaryArray,
    LargeListArray, LargeStringArray, ListArray, MapArray, StringArray, StringViewArray,
    StructArray, Time32MillisecondArray, Time32SecondArray, Time64MicrosecondArray,
    Time64NanosecondArray, TimestampMicrosecondArray, TimestampMillisecondArray,
    TimestampNanosecondArray, TimestampSecondArray, UInt8Array, UInt16Array, UInt32Array,
    UInt64Array, UnionArray,
};
use duckdb::arrow::datatypes::{
    DataType, IntervalUnit, SchemaRef, TimeUnit, UInt8Type, UInt16Type, UInt32Type,
};
use duckdb::arrow::record_batch::RecordBatch;
use duckdb::core::LogicalTypeId;
use duckdb::{ArrowStream, Connection, Statement};
use regex::Regex;
use serde_json::{Map, Number, Value, json};

use crate::fs_ops::base64_encode;
use crate::sql_engine::MAX_RESULT_PREVIEW_BYTES;

/// Max raw bytes encoded to base64 so top-level BLOB cells stay under the preview window.
const BLOB_PREVIEW_BYTES: usize = (MAX_RESULT_PREVIEW_BYTES / 4) * 3;
const STREAM_BATCH_BYTES: usize = 8 * 1024 * 1024;
const MS_PER_DAY: i64 = 86_400_000;

static SQL_LOCAL_FILE_NAME_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"^lingua_(?:(?:import|export)_[A-Za-z0-9-]{1,64}\.(?:csv|tsv|json|ndjson|parquet|md|sql|xlsx)|remote_[A-Za-z0-9-]{1,64}\.ndjson)$",
    )
    .expect("sql local filename regex")
});

static SQL_LOCAL_UUID_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")
        .expect("sql local uuid regex")
});

pub fn is_sql_local_file_name(name: &str) -> bool {
    SQL_LOCAL_FILE_NAME_RE.is_match(name)
}

pub fn is_sql_local_id(id: &str) -> bool {
    SQL_LOCAL_UUID_RE.is_match(id)
}

pub fn duckdb_literal(value: &str) -> String {
    format!("'{}'", value.replace('\'', "''"))
}

/// Converts a filesystem path into a DuckDB-safe path string, stripping Windows
/// `\\?\` / `\\?\UNC\` extended-length prefixes emitted by `fs::canonicalize`.
pub fn duckdb_path_str(path: &Path) -> String {
    let raw = path.to_string_lossy();
    let bytes = raw.as_bytes();
    if bytes.len() >= 4
        && (bytes[0] == b'\\' || bytes[0] == b'/')
        && (bytes[1] == b'\\' || bytes[1] == b'/')
        && (bytes[2] == b'?' || bytes[2] == b'.')
        && (bytes[3] == b'\\' || bytes[3] == b'/')
    {
        let rest = &raw[4..];
        if rest.len() >= 4
            && rest[..3].eq_ignore_ascii_case("UNC")
            && (rest.as_bytes()[3] == b'\\' || rest.as_bytes()[3] == b'/')
        {
            return format!(r"\\{}", &rest[4..]);
        }
        return rest.to_string();
    }
    raw.into_owned()
}

/// Strips DuckDB wrapper prefixes, private files dirs, and home dir from error strings.
pub fn scrub_duckdb_error(raw: &str, strip_dirs: &[String], home_dir: Option<&str>) -> String {
    let mut msg = raw
        .strip_prefix("Failed to extract statements: ")
        .unwrap_or(raw)
        .to_string();
    let mut dirs = strip_dirs.to_vec();
    dirs.sort_by_key(|d| std::cmp::Reverse(d.len()));
    for dir in dirs {
        if !dir.is_empty() {
            msg = without_folder(&msg, &dir, "", true);
        }
    }
    if let Some(home) = home_dir
        && !home.is_empty()
    {
        msg = without_folder(&msg, home, "~", false);
    }
    msg
}

fn without_folder(text: &str, folder: &str, replacement: &str, strip_sep: bool) -> String {
    let trimmed = folder.trim_end_matches(['/', '\\']);
    if trimmed.is_empty() {
        return text.to_string();
    }
    let mut out = text.to_string();
    let mut variants = vec![trimmed.to_string()];
    let forward = trimmed.replace('\\', "/");
    if forward != trimmed {
        variants.push(forward);
    }
    for v in variants {
        if strip_sep {
            out = out.replace(&format!("{v}/"), replacement);
            out = out.replace(&format!("{v}\\"), replacement);
        }
        out = out.replace(&v, replacement);
    }
    out
}

// ------------------------------------------------ Arrow schema & cell format

/// Maps Arrow `DataType`s exported by DuckDB into the type names Lingua's grid expects.
pub fn arrow_type_name(dt: &DataType) -> String {
    match dt {
        DataType::Boolean => "Bool".to_string(),
        DataType::Int8 => "Int8".to_string(),
        DataType::Int16 => "Int16".to_string(),
        DataType::Int32 => "Int32".to_string(),
        DataType::Int64 => "Int64".to_string(),
        DataType::UInt8 => "Uint8".to_string(),
        DataType::UInt16 => "Uint16".to_string(),
        DataType::UInt32 => "Uint32".to_string(),
        DataType::UInt64 => "Uint64".to_string(),
        DataType::Float16 | DataType::Float32 => "Float32".to_string(),
        DataType::Float64 => "Float64".to_string(),
        DataType::Decimal128(p, s) | DataType::Decimal256(p, s) => {
            if *s > 0 {
                format!("Decimal[{p}e+{s}]")
            } else {
                format!("Decimal[{p}e{s}]")
            }
        }
        DataType::Utf8 | DataType::LargeUtf8 | DataType::Utf8View => "Utf8".to_string(),
        DataType::Binary | DataType::LargeBinary | DataType::BinaryView => "Binary".to_string(),
        DataType::FixedSizeBinary(n) => format!("FixedSizeBinary[{n}]"),
        DataType::Date32 => "Date32<DAY>".to_string(),
        DataType::Date64 => "Date64<MILLISECOND>".to_string(),
        DataType::Time32(TimeUnit::Second) | DataType::Time64(TimeUnit::Microsecond) => {
            "Time64<MICROSECOND>".to_string()
        }
        DataType::Time32(TimeUnit::Millisecond) => "Time64<MICROSECOND>".to_string(),
        DataType::Time64(TimeUnit::Nanosecond) => "Time64<NANOSECOND>".to_string(),
        DataType::Time32(_) | DataType::Time64(_) => "Time64<MICROSECOND>".to_string(),
        DataType::Timestamp(unit, tz) => {
            let u = match unit {
                TimeUnit::Second => "SECOND",
                TimeUnit::Millisecond => "MILLISECOND",
                TimeUnit::Microsecond => "MICROSECOND",
                TimeUnit::Nanosecond => "NANOSECOND",
            };
            match tz {
                Some(_) => format!("Timestamp<{u}, UTC>"),
                None => format!("Timestamp<{u}>"),
            }
        }
        DataType::Interval(_) => "Interval<MONTH_DAY_NANO>".to_string(),
        DataType::Dictionary(k, _) => {
            let kname = match k.as_ref() {
                DataType::UInt8 | DataType::Int8 => "Uint8",
                DataType::UInt16 | DataType::Int16 => "Uint16",
                _ => "Uint32",
            };
            format!("Dictionary<{kname}, Utf8>")
        }
        DataType::List(f)
        | DataType::LargeList(f)
        | DataType::ListView(f)
        | DataType::LargeListView(f) => format!("List<{}>", arrow_type_name(f.data_type())),
        DataType::FixedSizeList(f, n) => {
            format!("FixedSizeList[{n}]<{}>", arrow_type_name(f.data_type()))
        }
        DataType::Struct(fields) => {
            let inner: Vec<String> = fields
                .iter()
                .map(|f| format!("{}:{}", f.name(), arrow_type_name(f.data_type())))
                .collect();
            format!("Struct<{{{}}}>", inner.join(", "))
        }
        DataType::Map(entry, _) => {
            if let DataType::Struct(kv) = entry.data_type()
                && kv.len() == 2
            {
                return format!(
                    "Map<{{key:{}, value:{}}}>",
                    arrow_type_name(kv[0].data_type()),
                    arrow_type_name(kv[1].data_type())
                );
            }
            "Map<{key:Utf8, value:Utf8}>".to_string()
        }
        DataType::Union(fields, _) => {
            let members: Vec<String> = fields
                .iter()
                .map(|(_, f)| arrow_type_name(f.data_type()))
                .collect();
            format!("Union<{}>", members.join(" | "))
        }
        DataType::Null => "Null".to_string(),
        other => format!("{other}"),
    }
}

pub fn columns_from_schema(schema: &SchemaRef) -> Vec<Value> {
    schema
        .fields()
        .iter()
        .map(|f| {
            json!({
                "name": f.name(),
                "type": arrow_type_name(f.data_type()),
            })
        })
        .collect()
}

pub fn batch_row_to_json(batch: &RecordBatch, row: usize) -> Value {
    batch_row_to_json_with_limit(batch, row, true)
}

pub fn batch_row_to_json_untruncated(batch: &RecordBatch, row: usize) -> Value {
    batch_row_to_json_with_limit(batch, row, false)
}

fn batch_row_to_json_with_limit(batch: &RecordBatch, row: usize, truncate_preview: bool) -> Value {
    let schema = batch.schema();
    let mut map = Map::with_capacity(batch.num_columns());
    for (col_idx, field) in schema.fields().iter().enumerate() {
        let col = batch.column(col_idx);
        let val = array_cell_to_json(col, row, truncate_preview);
        map.insert(field.name().clone(), val);
    }
    Value::Object(map)
}

fn truncate_utf8(s: &str, max_bytes: usize) -> String {
    if s.len() <= max_bytes {
        return s.to_string();
    }
    let end = s.floor_char_boundary(max_bytes);
    s[..end].to_string()
}

fn format_decimal_i128(unscaled: i128, scale: i8) -> String {
    let neg = unscaled < 0;
    let abs = unscaled.unsigned_abs();
    let mut digits = abs.to_string();
    if scale > 0 {
        let s = scale as usize;
        if digits.len() <= s {
            let pad = "0".repeat(s + 1 - digits.len());
            digits = format!("{pad}{digits}");
        }
        let split = digits.len() - s;
        digits.insert(split, '.');
    } else if scale < 0 {
        digits.push_str(&"0".repeat(scale.unsigned_abs() as usize));
    }
    if neg { format!("-{digits}") } else { digits }
}

fn format_decimal_256(val: duckdb::arrow::datatypes::i256, scale: i8) -> String {
    let raw = val.to_string();
    let (neg, body) = match raw.strip_prefix('-') {
        Some(rest) => (true, rest),
        None => (false, raw.as_str()),
    };
    let mut digits = body.to_string();
    if scale > 0 {
        let s = scale as usize;
        if digits.len() <= s {
            let pad = "0".repeat(s + 1 - digits.len());
            digits = format!("{pad}{digits}");
        }
        let split = digits.len() - s;
        digits.insert(split, '.');
    } else if scale < 0 {
        digits.push_str(&"0".repeat(scale.unsigned_abs() as usize));
    }
    if neg { format!("-{digits}") } else { digits }
}

fn civil_from_days_since_epoch(days: i64) -> (i64, u32, u32) {
    // Howard Hinnant's civil-from-days algorithm (exact for proleptic Gregorian).
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = if m <= 2 { y + 1 } else { y };
    (year, m as u32, d as u32)
}

fn format_date_days(days: i64) -> Option<String> {
    let (y, m, d) = civil_from_days_since_epoch(days);
    if !(-9999..=9999).contains(&y) {
        return None;
    }
    if y < 0 {
        Some(format!("-{:04}-{m:02}-{d:02}", y.unsigned_abs()))
    } else {
        Some(format!("{y:04}-{m:02}-{d:02}"))
    }
}

fn format_iso_epoch_ms(ms: i64, zoned: bool) -> Option<String> {
    let days = ms.div_euclid(MS_PER_DAY);
    let rem = ms.rem_euclid(MS_PER_DAY);
    let date = format_date_days(days)?;
    let hours = rem / 3_600_000;
    let mins = (rem % 3_600_000) / 60_000;
    let secs = (rem % 60_000) / 1_000;
    let millis = rem % 1_000;
    let suffix = if zoned { "Z" } else { "" };
    Some(format!(
        "{date}T{hours:02}:{mins:02}:{secs:02}.{millis:03}{suffix}"
    ))
}

fn finite_f64_json(v: f64) -> Value {
    if v.is_nan() {
        Value::String("NaN".to_string())
    } else if v.is_infinite() {
        Value::String(if v.is_sign_positive() {
            "Infinity".to_string()
        } else {
            "-Infinity".to_string()
        })
    } else {
        Number::from_f64(v).map_or(Value::Null, Value::Number)
    }
}

fn array_cell_to_json(array: &ArrayRef, row: usize, top_level: bool) -> Value {
    if array.is_null(row) {
        return Value::Null;
    }
    match array.data_type() {
        DataType::Null => Value::Null,
        DataType::Boolean => {
            let a = array.as_any().downcast_ref::<BooleanArray>().unwrap();
            Value::Bool(a.value(row))
        }
        DataType::Int8 => {
            let a = array.as_any().downcast_ref::<Int8Array>().unwrap();
            json!(a.value(row))
        }
        DataType::Int16 => {
            let a = array.as_any().downcast_ref::<Int16Array>().unwrap();
            json!(a.value(row))
        }
        DataType::Int32 => {
            let a = array.as_any().downcast_ref::<Int32Array>().unwrap();
            json!(a.value(row))
        }
        DataType::Int64 => {
            let a = array.as_any().downcast_ref::<Int64Array>().unwrap();
            Value::String(a.value(row).to_string())
        }
        DataType::UInt8 => {
            let a = array.as_any().downcast_ref::<UInt8Array>().unwrap();
            json!(a.value(row))
        }
        DataType::UInt16 => {
            let a = array.as_any().downcast_ref::<UInt16Array>().unwrap();
            json!(a.value(row))
        }
        DataType::UInt32 => {
            let a = array.as_any().downcast_ref::<UInt32Array>().unwrap();
            json!(a.value(row))
        }
        DataType::UInt64 => {
            let a = array.as_any().downcast_ref::<UInt64Array>().unwrap();
            Value::String(a.value(row).to_string())
        }
        DataType::Float32 => {
            let a = array.as_any().downcast_ref::<Float32Array>().unwrap();
            finite_f64_json(f64::from(a.value(row)))
        }
        DataType::Float64 => {
            let a = array.as_any().downcast_ref::<Float64Array>().unwrap();
            finite_f64_json(a.value(row))
        }
        DataType::Decimal128(_, scale) => {
            let a = array.as_any().downcast_ref::<Decimal128Array>().unwrap();
            Value::String(format_decimal_i128(a.value(row), *scale))
        }
        DataType::Decimal256(_, scale) => {
            let a = array.as_any().downcast_ref::<Decimal256Array>().unwrap();
            Value::String(format_decimal_256(a.value(row), *scale))
        }
        DataType::Utf8 => {
            let a = array.as_any().downcast_ref::<StringArray>().unwrap();
            let s = a.value(row);
            Value::String(if top_level {
                truncate_utf8(s, MAX_RESULT_PREVIEW_BYTES)
            } else {
                s.to_string()
            })
        }
        DataType::LargeUtf8 => {
            let a = array.as_any().downcast_ref::<LargeStringArray>().unwrap();
            let s = a.value(row);
            Value::String(if top_level {
                truncate_utf8(s, MAX_RESULT_PREVIEW_BYTES)
            } else {
                s.to_string()
            })
        }
        DataType::Utf8View => {
            let a = array.as_any().downcast_ref::<StringViewArray>().unwrap();
            let s = a.value(row);
            Value::String(if top_level {
                truncate_utf8(s, MAX_RESULT_PREVIEW_BYTES)
            } else {
                s.to_string()
            })
        }
        DataType::Binary => {
            let a = array.as_any().downcast_ref::<BinaryArray>().unwrap();
            let b = a.value(row);
            let slice = if top_level && b.len() > BLOB_PREVIEW_BYTES {
                &b[..BLOB_PREVIEW_BYTES]
            } else {
                b
            };
            Value::String(base64_encode(slice))
        }
        DataType::LargeBinary => {
            let a = array.as_any().downcast_ref::<LargeBinaryArray>().unwrap();
            let b = a.value(row);
            let slice = if top_level && b.len() > BLOB_PREVIEW_BYTES {
                &b[..BLOB_PREVIEW_BYTES]
            } else {
                b
            };
            Value::String(base64_encode(slice))
        }
        DataType::BinaryView => {
            let a = array.as_any().downcast_ref::<BinaryViewArray>().unwrap();
            let b = a.value(row);
            let slice = if top_level && b.len() > BLOB_PREVIEW_BYTES {
                &b[..BLOB_PREVIEW_BYTES]
            } else {
                b
            };
            Value::String(base64_encode(slice))
        }
        DataType::FixedSizeBinary(_) => {
            let a = array
                .as_any()
                .downcast_ref::<FixedSizeBinaryArray>()
                .unwrap();
            Value::String(base64_encode(a.value(row)))
        }
        DataType::Date32 => {
            let a = array.as_any().downcast_ref::<Date32Array>().unwrap();
            let days = i64::from(a.value(row));
            if top_level {
                format_date_days(days)
                    .map(Value::String)
                    .unwrap_or_else(|| json!(days.saturating_mul(MS_PER_DAY)))
            } else {
                json!(days.saturating_mul(MS_PER_DAY))
            }
        }
        DataType::Date64 => {
            let a = array.as_any().downcast_ref::<Date64Array>().unwrap();
            let ms = a.value(row);
            if top_level {
                format_iso_epoch_ms(ms, true)
                    .map(Value::String)
                    .unwrap_or_else(|| json!(ms))
            } else {
                json!(ms)
            }
        }
        DataType::Time32(TimeUnit::Second) => {
            let a = array.as_any().downcast_ref::<Time32SecondArray>().unwrap();
            Value::String((i64::from(a.value(row)) * 1_000_000).to_string())
        }
        DataType::Time32(TimeUnit::Millisecond) => {
            let a = array
                .as_any()
                .downcast_ref::<Time32MillisecondArray>()
                .unwrap();
            Value::String((i64::from(a.value(row)) * 1_000).to_string())
        }
        DataType::Time64(TimeUnit::Microsecond) => {
            let a = array
                .as_any()
                .downcast_ref::<Time64MicrosecondArray>()
                .unwrap();
            Value::String(a.value(row).to_string())
        }
        DataType::Time64(TimeUnit::Nanosecond) => {
            let a = array
                .as_any()
                .downcast_ref::<Time64NanosecondArray>()
                .unwrap();
            Value::String(a.value(row).to_string())
        }
        DataType::Timestamp(unit, tz) => {
            let zoned = tz.is_some();
            let ms_f64: f64 = match unit {
                TimeUnit::Second => {
                    let a = array
                        .as_any()
                        .downcast_ref::<TimestampSecondArray>()
                        .unwrap();
                    (a.value(row) as f64) * 1_000.0
                }
                TimeUnit::Millisecond => {
                    let a = array
                        .as_any()
                        .downcast_ref::<TimestampMillisecondArray>()
                        .unwrap();
                    a.value(row) as f64
                }
                TimeUnit::Microsecond => {
                    let a = array
                        .as_any()
                        .downcast_ref::<TimestampMicrosecondArray>()
                        .unwrap();
                    (a.value(row) as f64) / 1_000.0
                }
                TimeUnit::Nanosecond => {
                    let a = array
                        .as_any()
                        .downcast_ref::<TimestampNanosecondArray>()
                        .unwrap();
                    (a.value(row) as f64) / 1_000_000.0
                }
            };
            if top_level {
                let ms_i = ms_f64.trunc() as i64;
                format_iso_epoch_ms(ms_i, zoned)
                    .map(Value::String)
                    .unwrap_or_else(|| finite_f64_json(ms_f64))
            } else {
                finite_f64_json(ms_f64)
            }
        }
        DataType::Interval(IntervalUnit::MonthDayNano) => {
            let a = array
                .as_any()
                .downcast_ref::<IntervalMonthDayNanoArray>()
                .unwrap();
            let v = a.value(row);
            Value::String(format_interval(v.months, v.days, v.nanoseconds))
        }
        DataType::Interval(IntervalUnit::YearMonth) => {
            let a = array
                .as_any()
                .downcast_ref::<IntervalYearMonthArray>()
                .unwrap();
            Value::String(format_interval(a.value(row), 0, 0))
        }
        DataType::Interval(IntervalUnit::DayTime) => {
            let a = array
                .as_any()
                .downcast_ref::<IntervalDayTimeArray>()
                .unwrap();
            let v = a.value(row);
            Value::String(format_interval(
                0,
                v.days,
                i64::from(v.milliseconds) * 1_000_000,
            ))
        }
        DataType::Dictionary(key_type, _) => match key_type.as_ref() {
            DataType::UInt8 => dict_cell_to_json::<UInt8Type>(array, row, top_level),
            DataType::UInt16 => dict_cell_to_json::<UInt16Type>(array, row, top_level),
            DataType::UInt32 => dict_cell_to_json::<UInt32Type>(array, row, top_level),
            _ => Value::Null,
        },
        DataType::List(_) => {
            let a = array.as_any().downcast_ref::<ListArray>().unwrap();
            let sub = a.value(row);
            Value::Array(
                (0..sub.len())
                    .map(|i| array_cell_to_json(&sub, i, false))
                    .collect(),
            )
        }
        DataType::LargeList(_) => {
            let a = array.as_any().downcast_ref::<LargeListArray>().unwrap();
            let sub = a.value(row);
            Value::Array(
                (0..sub.len())
                    .map(|i| array_cell_to_json(&sub, i, false))
                    .collect(),
            )
        }
        DataType::FixedSizeList(_, _) => {
            let a = array.as_any().downcast_ref::<FixedSizeListArray>().unwrap();
            let sub = a.value(row);
            Value::Array(
                (0..sub.len())
                    .map(|i| array_cell_to_json(&sub, i, false))
                    .collect(),
            )
        }
        DataType::Struct(fields) => {
            let a = array.as_any().downcast_ref::<StructArray>().unwrap();
            let mut obj = Map::with_capacity(fields.len());
            for (idx, field) in fields.iter().enumerate() {
                let col = a.column(idx);
                obj.insert(field.name().clone(), array_cell_to_json(col, row, false));
            }
            Value::Object(obj)
        }
        DataType::Map(_, _) => {
            let a = array.as_any().downcast_ref::<MapArray>().unwrap();
            let entries = a.value(row);
            let mut obj = Map::new();
            if let Some(struct_arr) = entries.as_any().downcast_ref::<StructArray>()
                && struct_arr.num_columns() == 2
            {
                let keys = struct_arr.column(0);
                let vals = struct_arr.column(1);
                for i in 0..struct_arr.len() {
                    let k = match array_cell_to_json(keys, i, false) {
                        Value::String(s) => s,
                        Value::Null => "null".to_string(),
                        other => other.to_string(),
                    };
                    obj.insert(k, array_cell_to_json(vals, i, false));
                }
            }
            Value::Object(obj)
        }
        DataType::Union(_, _) => {
            let a = array.as_any().downcast_ref::<UnionArray>().unwrap();
            let type_id = a.type_id(row);
            let offset = a.value_offset(row);
            let child = a.child(type_id);
            array_cell_to_json(child, offset, false)
        }
        _ => Value::Null,
    }
}

fn dict_cell_to_json<K: duckdb::arrow::datatypes::ArrowDictionaryKeyType>(
    array: &ArrayRef,
    row: usize,
    top_level: bool,
) -> Value {
    let Some(dict) = array.as_any().downcast_ref::<DictionaryArray<K>>() else {
        return Value::Null;
    };
    let Some(key_idx) = dict.key(row) else {
        return Value::Null;
    };
    array_cell_to_json(dict.values(), key_idx, top_level)
}

fn format_interval(months: i32, days: i32, nanos: i64) -> String {
    let mut parts = Vec::new();
    if months != 0 {
        let years = months / 12;
        let rem_months = months % 12;
        if years != 0 {
            parts.push(format!(
                "{years} year{}",
                if years.abs() == 1 { "" } else { "s" }
            ));
        }
        if rem_months != 0 {
            parts.push(format!(
                "{rem_months} month{}",
                if rem_months.abs() == 1 { "" } else { "s" }
            ));
        }
    }
    if days != 0 {
        parts.push(format!(
            "{days} day{}",
            if days.abs() == 1 { "" } else { "s" }
        ));
    }
    if nanos != 0 || parts.is_empty() {
        let neg = nanos < 0;
        let abs = nanos.unsigned_abs();
        let total_secs = abs / 1_000_000_000;
        let frac_us = (abs % 1_000_000_000) / 1_000;
        let h = total_secs / 3_600;
        let m = (total_secs % 3_600) / 60;
        let s = total_secs % 60;
        let sign = if neg { "-" } else { "" };
        if frac_us > 0 {
            let frac = format!("{frac_us:06}").trim_end_matches('0').to_string();
            parts.push(format!("{sign}{h:02}:{m:02}:{s:02}.{frac}"));
        } else {
            parts.push(format!("{sign}{h:02}:{m:02}:{s:02}"));
        }
    }
    parts.join(" ")
}

// ------------------------------------------------ SQL splitter & mount guard

#[derive(Debug, Clone, PartialEq, Eq)]
enum TokKind {
    Word,
    Str,
    Ident,
    Dollar,
    Symbol,
}

#[derive(Debug, Clone)]
struct SqlTok {
    kind: TokKind,
    value: String,
    start: usize,
    end: usize,
}

fn read_quoted_literal(
    bytes: &[u8],
    sql: &str,
    quote_start: usize,
    backslash_escapes: bool,
) -> (String, usize) {
    let n = bytes.len();
    let mut i = quote_start + 1;
    let mut out = String::new();
    while i < n {
        if backslash_escapes && bytes[i] == b'\\' {
            if i + 1 >= n {
                i += 1;
                break;
            }
            let ch = sql[i + 1..].chars().next().unwrap();
            out.push(ch);
            i += 1 + ch.len_utf8();
            continue;
        }
        if bytes[i] == b'\'' {
            if i + 1 < n && bytes[i + 1] == b'\'' {
                out.push('\'');
                i += 2;
                continue;
            }
            i += 1;
            break;
        }
        let ch = sql[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    (out, i)
}

fn tokenize_sql(sql: &str) -> Vec<SqlTok> {
    let mut tokens = Vec::new();
    let bytes = sql.as_bytes();
    let n = bytes.len();
    let mut i = 0usize;

    while i < n {
        let b = bytes[i];
        if b.is_ascii_whitespace() {
            i += 1;
            continue;
        }
        if b == b'-' && i + 1 < n && bytes[i + 1] == b'-' {
            i += 2;
            while i < n && bytes[i] != b'\n' {
                i += 1;
            }
            continue;
        }
        if b == b'/' && i + 1 < n && bytes[i + 1] == b'*' {
            let mut depth = 1usize;
            i += 2;
            while i < n && depth > 0 {
                if bytes[i] == b'/' && i + 1 < n && bytes[i + 1] == b'*' {
                    depth += 1;
                    i += 2;
                } else if bytes[i] == b'*' && i + 1 < n && bytes[i + 1] == b'/' {
                    depth -= 1;
                    i += 2;
                } else {
                    i += 1;
                }
            }
            continue;
        }
        if matches!(b, b'E' | b'e' | b'B' | b'b' | b'X' | b'x')
            && i + 1 < n
            && bytes[i + 1] == b'\''
        {
            let start = i;
            let backslash = matches!(b, b'E' | b'e');
            let (value, end) = read_quoted_literal(bytes, sql, i + 1, backslash);
            tokens.push(SqlTok {
                kind: TokKind::Str,
                value,
                start,
                end,
            });
            i = end;
            continue;
        }
        if b == b'\'' {
            let start = i;
            let (value, end) = read_quoted_literal(bytes, sql, i, false);
            tokens.push(SqlTok {
                kind: TokKind::Str,
                value,
                start,
                end,
            });
            i = end;
            continue;
        }
        if b == b'"' {
            let start = i;
            i += 1;
            let mut val = String::new();
            while i < n {
                if bytes[i] == b'"' {
                    if i + 1 < n && bytes[i + 1] == b'"' {
                        val.push('"');
                        i += 2;
                        continue;
                    }
                    i += 1;
                    break;
                }
                let ch = sql[i..].chars().next().unwrap();
                val.push(ch);
                i += ch.len_utf8();
            }
            tokens.push(SqlTok {
                kind: TokKind::Ident,
                value: val,
                start,
                end: i,
            });
            continue;
        }
        if b == b'$'
            && let Some((tag_len, body_end, total_end)) = match_dollar_quote(bytes, i)
        {
            let start = i;
            let value = sql[i + tag_len..body_end].to_string();
            tokens.push(SqlTok {
                kind: TokKind::Dollar,
                value,
                start,
                end: total_end,
            });
            i = total_end;
            continue;
        }
        if b.is_ascii_alphabetic() || b == b'_' {
            let start = i;
            i += 1;
            while i < n
                && (bytes[i].is_ascii_alphanumeric() || bytes[i] == b'_' || bytes[i] == b'$')
            {
                i += 1;
            }
            tokens.push(SqlTok {
                kind: TokKind::Word,
                value: sql[start..i].to_ascii_uppercase(),
                start,
                end: i,
            });
            continue;
        }
        if matches!(
            b,
            b'(' | b')' | b',' | b'[' | b']' | b';' | b':' | b'=' | b'.'
        ) {
            if b == b':' && i + 1 < n && bytes[i + 1] == b'=' {
                tokens.push(SqlTok {
                    kind: TokKind::Symbol,
                    value: ":=".to_string(),
                    start: i,
                    end: i + 2,
                });
                i += 2;
            } else {
                tokens.push(SqlTok {
                    kind: TokKind::Symbol,
                    value: (b as char).to_string(),
                    start: i,
                    end: i + 1,
                });
                i += 1;
            }
            continue;
        }
        let ch = sql[i..].chars().next().unwrap();
        i += ch.len_utf8();
    }
    tokens
}

fn match_dollar_quote(bytes: &[u8], start: usize) -> Option<(usize, usize, usize)> {
    let n = bytes.len();
    let mut j = start + 1;
    if j < n && bytes[j] != b'$' {
        if !(bytes[j].is_ascii_alphabetic() || bytes[j] == b'_') {
            return None;
        }
        j += 1;
        while j < n && (bytes[j].is_ascii_alphanumeric() || bytes[j] == b'_') {
            j += 1;
        }
    }
    if j >= n || bytes[j] != b'$' {
        return None;
    }
    let tag = &bytes[start..=j];
    let tag_len = tag.len();
    let body_start = start + tag_len;
    let mut k = body_start;
    while k + tag_len <= n {
        if &bytes[k..k + tag_len] == tag {
            return Some((tag_len, k, k + tag_len));
        }
        k += 1;
    }
    None
}

/// Splits a DuckDB SQL string on top-level semicolons into non-empty statement slices.
pub fn split_sql_statements(sql: &str) -> Vec<&str> {
    let tokens = tokenize_sql(sql);
    let mut out = Vec::new();
    let mut start = 0usize;
    let mut depth = 0usize;
    for tok in &tokens {
        if tok.kind == TokKind::Symbol {
            match tok.value.as_str() {
                "(" => depth += 1,
                ")" => depth = depth.saturating_sub(1),
                ";" if depth == 0 => {
                    let piece = sql[start..tok.start].trim();
                    if !piece.is_empty() && !tokenize_sql(piece).is_empty() {
                        out.push(piece);
                    }
                    start = tok.end;
                }
                _ => {}
            }
        }
    }
    let tail = sql[start..].trim();
    if !tail.is_empty() && !tokenize_sql(tail).is_empty() {
        out.push(tail);
    }
    out
}

/// Starts a thread that runs SQL. DuckDB parses and plans on the caller's stack, and a long query
/// overflows the default 2 MiB, which would end the whole app.
pub fn spawn_sql_thread(work: impl FnOnce() + Send + 'static) -> thread::JoinHandle<()> {
    thread::Builder::new()
        .stack_size(16 << 20)
        .spawn(work)
        .expect("SQL thread")
}

/// Runs `work` on its own thread and waits for it at most `limit`; it goes on in the background.
pub fn finish_within(limit: Duration, work: impl FnOnce() + Send + 'static) {
    let (done_tx, done_rx) = mpsc::channel();
    thread::spawn(move || {
        work();
        let _ = done_tx.send(());
    });
    let _ = done_rx.recv_timeout(limit);
}

// ------------------------------------------------ Result streaming

pub enum StreamPull {
    Next(mpsc::Sender<Result<Option<Vec<Value>>, String>>),
    Close,
}

pub fn run_prefix_statements<'a>(
    conn: &Connection,
    sql: &'a str,
) -> Result<Option<&'a str>, duckdb::Error> {
    let stmts = split_sql_statements(sql);
    if stmts.is_empty() {
        return Ok(None);
    }
    for stmt in &stmts[..stmts.len() - 1] {
        conn.execute_batch(stmt)?;
    }
    Ok(Some(stmts[stmts.len() - 1]))
}

/// The Arrow name `src/main/sqlLocal/cells.ts` gives a column whose Arrow export loses the value.
fn lossy_type_name(stmt: &Statement<'_>, column: usize) -> Option<&'static str> {
    match stmt.column_logical_type(column).try_id().ok()? {
        LogicalTypeId::TimeTZ => Some("Time64<MICROSECOND>"),
        LogicalTypeId::Bit | LogicalTypeId::Bignum => Some("Binary"),
        LogicalTypeId::UHugeint => Some("FixedSizeBinary[16]"),
        LogicalTypeId::Variant => Some("VARIANT"),
        _ => None,
    }
}

/// A prepared statement that reads the columns Arrow would damage as DuckDB's own text.
pub struct ResultStatement<'conn> {
    stmt: Statement<'conn>,
    text_columns: Vec<Option<&'static str>>,
}

impl<'conn> ResultStatement<'conn> {
    pub fn prepare(conn: &'conn Connection, sql: &str) -> Result<Self, duckdb::Error> {
        let stmt = conn.prepare(sql)?;
        let lossy: Vec<_> = (0..stmt.column_count())
            .map(|column| lossy_type_name(&stmt, column))
            .collect();
        if lossy.iter().any(Option::is_some)
            && let Some(as_text) = Self::prepare_as_text(conn, sql, &lossy)
        {
            return Ok(Self {
                stmt: as_text,
                text_columns: lossy,
            });
        }
        Ok(Self {
            stmt,
            text_columns: Vec::new(),
        })
    }

    /// None when DuckDB does not take the statement as a subquery, such as INSERT ... RETURNING.
    fn prepare_as_text(
        conn: &'conn Connection,
        sql: &str,
        lossy: &[Option<&'static str>],
    ) -> Option<Statement<'conn>> {
        if !is_subquery(sql) {
            return None;
        }
        let titles: Vec<String> = conn
            .prepare(&format!("DESCRIBE {sql}"))
            .ok()?
            .query_map([], |row| row.get(0))
            .ok()?
            .collect::<Result<_, _>>()
            .ok()?;
        if titles.len() != lossy.len() {
            return None;
        }
        let names: Vec<String> = (0..lossy.len()).map(|i| format!("c{i}")).collect();
        let cells: Vec<String> = titles
            .iter()
            .zip(lossy)
            .zip(&names)
            .map(|((title, lossy), name)| {
                let title = title.replace('"', "\"\"");
                match lossy {
                    Some(_) => format!("CAST({name} AS VARCHAR) AS \"{title}\""),
                    None => format!("{name} AS \"{title}\""),
                }
            })
            .collect();
        conn.prepare(&format!(
            "SELECT {} FROM (\n{sql}\n) AS t({})",
            cells.join(", "),
            names.join(", ")
        ))
        .ok()
    }

    pub fn open(&mut self) -> Result<(Vec<Value>, ArrowStream<'_>), duckdb::Error> {
        let stream = self.stmt.stream_arrow([])?;
        let mut columns = columns_from_schema(&stream.get_schema());
        for (column, text) in columns.iter_mut().zip(&self.text_columns) {
            if let Some(name) = text {
                column["type"] = json!(name);
            }
        }
        Ok((columns, stream))
    }
}

/// The first word of a statement, in upper case.
pub fn leading_word(sql: &str) -> Option<String> {
    tokenize_sql(sql)
        .into_iter()
        .find(|tok| matches!(tok.kind, TokKind::Word))
        .map(|tok| tok.value)
}

/// True when DuckDB takes `sql`, which it has already prepared, as a subquery. Read from the
/// words: a refusal would abort the open transaction, and DuckDB's own syntax tree of a long query
/// overflows its worker threads. In doubt the answer is no, which only leaves the raw values.
fn is_subquery(sql: &str) -> bool {
    const LEADS: &[&str] = &[
        "SELECT", "WITH", "FROM", "VALUES", "TABLE", "PIVOT", "UNPIVOT",
    ];
    let tokens = tokenize_sql(sql);
    let is = |at: usize, kind: TokKind, values: &[&str]| {
        tokens
            .get(at)
            .is_some_and(|tok| tok.kind == kind && values.contains(&tok.value.as_str()))
    };
    let named = |at: usize| {
        tokens
            .get(at)
            .is_some_and(|tok| matches!(tok.kind, TokKind::Word | TokKind::Ident))
    };
    let Some(lead) = (0..tokens.len()).find(|&at| !is(at, TokKind::Symbol, &["("])) else {
        return false;
    };
    is(lead, TokKind::Word, LEADS)
        && !(1..tokens.len()).any(|at| {
            // A CTE that writes, or a write after WITH. Both follow a parenthesis.
            is(at - 1, TokKind::Symbol, &["(", ")"])
                && (is(at, TokKind::Word, &["INSERT", "MERGE"])
                    && is(at + 1, TokKind::Word, &["INTO", "OR"])
                    || is(at, TokKind::Word, &["DELETE"]) && is(at + 1, TokKind::Word, &["FROM"])
                    || is(at, TokKind::Word, &["UPDATE"]) && named(at + 1)
                    || is(at, TokKind::Word, &["COPY"])
                        && (named(at + 1) || is(at + 1, TokKind::Symbol, &["("])))
        })
        // Without IN, a PIVOT looks its values up first, in a statement of its own.
        && (0..tokens.len())
            .filter(|&at| is(at, TokKind::Word, &["PIVOT", "PIVOT_WIDER"]))
            .all(|at| (at + 1..tokens.len()).any(|next| is(next, TokKind::Word, &["IN"])))
}

/// True for CREATE [OR REPLACE] TEMP ...
pub fn creates_temporary(sql: &str) -> bool {
    let mut words = tokenize_sql(sql)
        .into_iter()
        .filter(|tok| matches!(tok.kind, TokKind::Word))
        .map(|tok| tok.value);
    words.next().is_some_and(|lead| lead == "CREATE")
        && words
            .find(|word| !matches!(word.as_str(), "OR" | "REPLACE" | "LOCAL"))
            .is_some_and(|word| matches!(word.as_str(), "TEMP" | "TEMPORARY"))
}

/// True when DuckDB answers `sql` with a row count or a success flag instead of rows.
pub fn returns_no_rows(sql: &str, columns: &[Value]) -> bool {
    const READS: &[&str] = &[
        "SELECT",
        "FROM",
        "VALUES",
        "TABLE",
        "PIVOT",
        "UNPIVOT",
        "SUMMARIZE",
        "DESCRIBE",
        "DESC",
        "SHOW",
        "EXPLAIN",
    ];
    let status = matches!(columns, [only]
        if (only["name"] == "Count" && only["type"] == "Int64")
            || (only["name"] == "Success" && only["type"] == "Bool"));
    if !status {
        return false;
    }
    let mut depth = 0usize;
    let mut words = Vec::new();
    for tok in tokenize_sql(sql) {
        match (&tok.kind, tok.value.as_str()) {
            (TokKind::Symbol, "(") => depth += 1,
            (TokKind::Symbol, ")") => depth = depth.saturating_sub(1),
            (TokKind::Word, _) if depth == 0 => words.push(tok.value),
            _ => {}
        }
    }
    let has = |names: &[&str]| words.iter().any(|word| names.contains(&word.as_str()));
    match words.first().map(String::as_str) {
        None => false,
        Some("WITH") => has(&["INSERT", "UPDATE", "DELETE", "MERGE"]) && !has(&["RETURNING"]),
        Some(first) => !READS.contains(&first) && !has(&["RETURNING"]),
    }
}

/// Runs `sql` and serves its rows to `pull_rx` one batch at a time, holding `conn` until the
/// result ends or the reader closes it.
pub fn serve_stream(
    conn: &Connection,
    sql: &str,
    open_reply: mpsc::Sender<Result<Vec<Value>, String>>,
    pull_rx: mpsc::Receiver<StreamPull>,
    scrub: &dyn Fn(duckdb::Error) -> String,
) {
    let opening = run_prefix_statements(conn, sql).and_then(|last| {
        last.map(|last| ResultStatement::prepare(conn, last))
            .transpose()
    });
    let mut stmt = match opening {
        Ok(Some(stmt)) => stmt,
        Ok(None) => {
            let _ = open_reply.send(Ok(Vec::new()));
            if let Ok(StreamPull::Next(tx)) = pull_rx.recv() {
                let _ = tx.send(Ok(None));
            }
            return;
        }
        Err(err) => {
            let _ = open_reply.send(Err(scrub(err)));
            return;
        }
    };
    match stmt.open() {
        Ok((columns, stream)) => {
            if open_reply.send(Ok(columns)).is_ok() {
                serve_rows(conn, stream, &pull_rx, scrub);
            }
        }
        Err(err) => {
            let _ = open_reply.send(Err(scrub(err)));
        }
    }
}

pub fn serve_rows(
    conn: &Connection,
    mut stream: ArrowStream<'_>,
    pull_rx: &mpsc::Receiver<StreamPull>,
    scrub: &dyn Fn(duckdb::Error) -> String,
) {
    let mut pending_batch: Option<RecordBatch> = None;
    let mut pending_row = 0usize;

    loop {
        match pull_rx.recv().unwrap_or(StreamPull::Close) {
            StreamPull::Close => {
                // Dropping a result waits for the tasks still computing it.
                conn.interrupt_handle().interrupt();
                break;
            }
            StreamPull::Next(reply) => {
                if pending_batch
                    .as_ref()
                    .is_none_or(|b| pending_row >= b.num_rows())
                {
                    let filled = |batch: &Result<RecordBatch, duckdb::Error>| {
                        batch.as_ref().map_or(true, |b| b.num_rows() > 0)
                    };
                    match stream.by_ref().find(filled) {
                        Some(Ok(b)) => {
                            pending_batch = Some(b);
                            pending_row = 0;
                        }
                        Some(Err(e)) => {
                            let _ = reply.send(Err(scrub(e)));
                            break;
                        }
                        None => {
                            let _ = reply.send(Ok(None));
                            break;
                        }
                    }
                }
                let batch_ref = pending_batch.as_ref().expect("pending batch");
                let mut out = Vec::new();
                let mut bytes = 0usize;
                while pending_row < batch_ref.num_rows()
                    && (out.is_empty() || bytes < STREAM_BATCH_BYTES)
                {
                    let row_val = batch_row_to_json(batch_ref, pending_row);
                    pending_row += 1;
                    bytes += row_val.to_string().len();
                    out.push(row_val);
                }
                if reply.send(Ok(Some(out))).is_err() {
                    break;
                }
            }
        }
    }
}

pub struct PreparedMountedSql {
    pub sql: String,
    pub referenced_paths: Vec<String>,
}

const FILE_READER_FUNCTIONS: &[&str] = &[
    "READ_PARQUET",
    "PARQUET_SCAN",
    "PARQUET_METADATA",
    "PARQUET_SCHEMA",
    "PARQUET_FILE_METADATA",
    "PARQUET_KV_METADATA",
    "READ_CSV",
    "READ_CSV_AUTO",
    "CSV_SNIFFER",
    "SNIFF_CSV",
    "READ_JSON",
    "READ_JSON_AUTO",
    "READ_JSON_OBJECTS",
    "READ_NDJSON",
    "READ_NDJSON_AUTO",
    "READ_NDJSON_OBJECTS",
    "READ_TEXT",
    "READ_BLOB",
    "GLOB",
];

const DIRECT_FILE_KEYWORDS: &[&str] = &["FROM", "JOIN", "DESCRIBE", "SUMMARIZE"];
const FROM_ARGUMENT_FUNCTIONS: &[&str] = &["EXTRACT", "TRIM", "SUBSTRING", "SUBSTR", "OVERLAY"];
const TABLE_NAME_PREFIXES: &[&str] = &["INTO", "TABLE", "JOIN", "FROM", "UPDATE", "AS", "EXISTS"];
const QUERY_START_KEYWORDS: &[&str] = &["SELECT", "FROM", "WITH", "VALUES", "TABLE"];
const FROM_CLAUSE_END_KEYWORDS: &[&str] = &[
    "WHERE",
    "GROUP",
    "HAVING",
    "ORDER",
    "LIMIT",
    "OFFSET",
    "QUALIFY",
    "WINDOW",
    "UNION",
    "INTERSECT",
    "EXCEPT",
    "VALUES",
    "SET",
    "INTO",
    "RETURNING",
    "SAMPLE",
    "USING",
];

fn normalize_slashes(v: &str) -> String {
    v.replace('\\', "/").trim_end_matches('/').to_string()
}

fn is_absolute_or_scheme(raw: &str) -> bool {
    if raw.starts_with('/') || raw.starts_with('\\') {
        return true;
    }
    let bytes = raw.as_bytes();
    if bytes.len() >= 2
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && (bytes.len() == 2 || bytes[2] == b'/' || bytes[2] == b'\\')
    {
        return true;
    }
    if let Some(pos) = raw.find("://")
        && pos > 0
        && raw[..pos]
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'.' | b'-'))
    {
        return true;
    }
    false
}

fn assert_no_parent_traversal(raw: &str) -> Result<(), String> {
    if raw.bytes().any(|b| b <= 0x1f) {
        return Err("Permission Error: File path contains invalid control characters.".to_string());
    }
    if raw.trim().split(['/', '\\']).any(|seg| seg == "..") {
        return Err(
            "Permission Error: File paths cannot contain parent traversal (..) segments."
                .to_string(),
        );
    }
    Ok(())
}

fn canonical_absolute_literal(raw: &str) -> Result<String, String> {
    assert_no_parent_traversal(raw)?;
    let trimmed = raw.trim().replace('\\', "/");
    let bytes = trimmed.as_bytes();
    if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
        let drive = &trimmed[..2];
        let rest: Vec<&str> = trimmed[2..]
            .split('/')
            .filter(|s| !s.is_empty() && *s != ".")
            .collect();
        return Ok(if rest.is_empty() {
            drive.to_string()
        } else {
            format!("{drive}/{}", rest.join("/"))
        });
    }
    if trimmed.contains("://") {
        return Ok(trimmed);
    }
    let parts: Vec<&str> = trimmed
        .split('/')
        .filter(|s| !s.is_empty() && *s != ".")
        .collect();
    Ok(format!("/{}", parts.join("/")))
}

fn is_allowed_export_target(target: &str, files_prefix: &str) -> bool {
    let Ok(normalized) = canonical_absolute_literal(target) else {
        return false;
    };
    let Some(slash) = normalized.rfind('/') else {
        return false;
    };
    if slash == 0 {
        return false;
    }
    let dir = &normalized[..slash];
    let base = &normalized[slash + 1..];
    dir == files_prefix && base.starts_with("lingua_export_") && is_sql_local_file_name(base)
}

fn is_inside_prefix(candidate: &str, prefix: &str) -> bool {
    let norm = normalize_slashes(candidate);
    norm == prefix || norm.starts_with(&format!("{prefix}/"))
}

fn resolve_relative_mount_path(raw: &str, mounted_prefix: &str) -> Result<String, String> {
    assert_no_parent_traversal(raw)?;
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(raw.to_string());
    }
    let segs: Vec<&str> = trimmed
        .split(['/', '\\'])
        .filter(|s| !s.is_empty() && *s != ".")
        .collect();
    if segs.is_empty() {
        return Ok(mounted_prefix.to_string());
    }
    Ok(format!("{mounted_prefix}/{}", segs.join("/")))
}

fn from_argument_owner(tokens: &[SqlTok], paren_idx: usize) -> bool {
    if paren_idx == 0 {
        return false;
    }
    let owner = &tokens[paren_idx - 1];
    if owner.kind != TokKind::Word || !FROM_ARGUMENT_FUNCTIONS.contains(&owner.value.as_str()) {
        return false;
    }
    if paren_idx >= 2 {
        let before = &tokens[paren_idx - 2];
        if (before.kind == TokKind::Word && TABLE_NAME_PREFIXES.contains(&before.value.as_str()))
            || (before.kind == TokKind::Symbol && before.value == ".")
        {
            return false;
        }
    }
    if let Some(first) = tokens.get(paren_idx + 1)
        && first.kind == TokKind::Word
        && QUERY_START_KEYWORDS.contains(&first.value.as_str())
    {
        return false;
    }
    true
}

/// Port of `src/shared/sqlMountedPaths.ts::prepareMountedLocalSql`.
pub fn prepare_mounted_local_sql(
    sql: &str,
    mounted_dir: &str,
    files_dir: &str,
) -> Result<PreparedMountedSql, String> {
    let mounted_prefix = normalize_slashes(mounted_dir);
    let files_prefix = normalize_slashes(files_dir);
    let tokens = tokenize_sql(sql);
    let mut replacements: Vec<(usize, usize, String)> = Vec::new();
    let mut referenced: HashSet<String> = HashSet::new();
    let mut handled_starts: HashSet<usize> = HashSet::new();

    let mut record_or_rewrite = |tok: &SqlTok, rewrite: bool| -> Result<(), String> {
        if !handled_starts.insert(tok.start) {
            return Ok(());
        }
        let raw = tok.value.as_str();
        if raw.trim().is_empty() {
            return Ok(());
        }
        if is_absolute_or_scheme(raw) {
            let canonical = canonical_absolute_literal(raw)?;
            if !is_inside_prefix(&canonical, &files_prefix) {
                referenced.insert(canonical);
            }
            return Ok(());
        }
        if is_sql_local_file_name(raw.trim()) {
            return Ok(());
        }
        let resolved = resolve_relative_mount_path(raw, &mounted_prefix)?;
        referenced.insert(resolved.clone());
        if rewrite {
            replacements.push((tok.start, tok.end, duckdb_literal(&resolved)));
        }
        Ok(())
    };

    // 1. Per-statement write guards.
    let mut stmt_start = 0usize;
    for idx in 0..=tokens.len() {
        let is_end = idx == tokens.len()
            || (tokens[idx].kind == TokKind::Symbol && tokens[idx].value == ";");
        if !is_end {
            continue;
        }
        let stmt = &tokens[stmt_start..idx];
        stmt_start = idx + 1;
        if stmt.is_empty() {
            continue;
        }
        let mut depth = 0usize;
        for (j, tok) in stmt.iter().enumerate() {
            if tok.kind == TokKind::Symbol && tok.value == "(" {
                depth += 1;
                continue;
            }
            if tok.kind == TokKind::Symbol && tok.value == ")" {
                depth = depth.saturating_sub(1);
                continue;
            }
            let upper = match tok.kind {
                TokKind::Word => tok.value.as_str(),
                TokKind::Ident => "",
                _ => "",
            };
            let ident_upper = if tok.kind == TokKind::Ident {
                tok.value.to_ascii_uppercase()
            } else {
                String::new()
            };
            let name = if !upper.is_empty() {
                upper
            } else {
                ident_upper.as_str()
            };
            if matches!(name, "IMPORT_DATABASE" | "EXPORT_DATABASE") {
                return Err("Permission Error: EXPORT DATABASE and IMPORT DATABASE are disabled while a folder is mounted.".to_string());
            }
            if depth != 0 || tok.kind != TokKind::Word {
                continue;
            }
            if matches!(tok.value.as_str(), "EXPORT" | "IMPORT")
                && stmt
                    .get(j + 1)
                    .is_some_and(|n| n.kind == TokKind::Word && n.value == "DATABASE")
            {
                return Err("Permission Error: EXPORT DATABASE and IMPORT DATABASE are disabled while a folder is mounted.".to_string());
            }
            if tok.value == "ATTACH" {
                let target = stmt[j + 1..]
                    .iter()
                    .find(|t| matches!(t.kind, TokKind::Str | TokKind::Dollar));
                if !target.is_some_and(|t| t.value.trim().eq_ignore_ascii_case(":memory:")) {
                    return Err("Permission Error: Attached database files are disabled in Local SQL while a folder is mounted. Open .duckdb files as a connection instead.".to_string());
                }
            }
            if tok.value == "COPY" {
                let mut copy_depth = 0usize;
                let mut to_index = None;
                for (k, inner) in stmt.iter().enumerate().skip(j + 1) {
                    if inner.kind == TokKind::Symbol && inner.value == "(" {
                        copy_depth += 1;
                    } else if inner.kind == TokKind::Symbol && inner.value == ")" {
                        copy_depth = copy_depth.saturating_sub(1);
                    } else if copy_depth == 0 && inner.kind == TokKind::Word && inner.value == "TO"
                    {
                        to_index = Some(k);
                        break;
                    } else if copy_depth == 0
                        && inner.kind == TokKind::Word
                        && inner.value == "FROM"
                    {
                        break;
                    }
                }
                if let Some(ti) = to_index {
                    let target_tok = stmt.get(ti + 1);
                    if !target_tok.is_some_and(|t| {
                        t.kind == TokKind::Str && is_allowed_export_target(&t.value, &files_prefix)
                    }) {
                        return Err("Permission Error: Mounted folders are read-only in Local SQL. Use Export to save results.".to_string());
                    }
                }
            }
        }
    }

    // 2. Rewrite relative file/glob paths in FROM/JOIN/DESCRIBE/SUMMARIZE and file-reader functions.
    let mut from_depths: Vec<usize> = Vec::new();
    let mut paren_owners: Vec<bool> = Vec::new();
    let mut paren_depth = 0usize;

    for i in 0..tokens.len() {
        let tok = &tokens[i];
        let next = tokens.get(i + 1);

        if tok.kind == TokKind::Symbol {
            match tok.value.as_str() {
                "(" => {
                    paren_depth += 1;
                    paren_owners.push(from_argument_owner(&tokens, i));
                }
                ")" => {
                    paren_owners.pop();
                    while from_depths.last().is_some_and(|&d| d >= paren_depth) {
                        from_depths.pop();
                    }
                    paren_depth = paren_depth.saturating_sub(1);
                }
                ";" => {
                    from_depths.clear();
                    paren_owners.clear();
                    paren_depth = 0;
                }
                "," if from_depths.last() == Some(&paren_depth) => {
                    let mut k = i + 1;
                    while k < tokens.len()
                        && tokens[k].kind == TokKind::Symbol
                        && tokens[k].value == "("
                    {
                        k += 1;
                    }
                    if let Some(cand) = tokens.get(k)
                        && matches!(cand.kind, TokKind::Str | TokKind::Dollar)
                    {
                        record_or_rewrite(cand, true)?;
                    }
                }
                _ => {}
            }
            continue;
        }

        if tok.kind == TokKind::Word
            && FROM_CLAUSE_END_KEYWORDS.contains(&tok.value.as_str())
            && from_depths.last() == Some(&paren_depth)
        {
            from_depths.pop();
        }

        if tok.kind == TokKind::Word
            && tok.value == "FROM"
            && paren_depth > 0
            && paren_owners.get(paren_depth - 1).copied().unwrap_or(false)
        {
            let mut k = i + 1;
            while k < tokens.len() && tokens[k].kind == TokKind::Symbol && tokens[k].value == "(" {
                k += 1;
            }
            if let Some(cand) = tokens.get(k)
                && matches!(cand.kind, TokKind::Str | TokKind::Dollar)
            {
                record_or_rewrite(cand, false)?;
            }
            continue;
        }

        if tok.kind == TokKind::Word && DIRECT_FILE_KEYWORDS.contains(&tok.value.as_str()) {
            if tok.value == "FROM" && from_depths.last() != Some(&paren_depth) {
                from_depths.push(paren_depth);
            }
            let mut k = i + 1;
            while k < tokens.len() && tokens[k].kind == TokKind::Symbol && tokens[k].value == "(" {
                k += 1;
            }
            if let Some(cand) = tokens.get(k)
                && matches!(cand.kind, TokKind::Str | TokKind::Dollar)
            {
                record_or_rewrite(cand, true)?;
                continue;
            }
        }

        if tok.kind == TokKind::Word
            && FILE_READER_FUNCTIONS.contains(&tok.value.as_str())
            && next.is_some_and(|n| n.kind == TokKind::Symbol && n.value == "(")
        {
            let mut depth = 1usize;
            let mut bracket_depth = 0usize;
            let mut arg_tokens: Vec<&SqlTok> = Vec::new();
            let mut j = i + 2;
            while j < tokens.len() && depth > 0 {
                let cur = &tokens[j];
                if cur.kind == TokKind::Symbol && cur.value == "(" {
                    depth += 1;
                } else if cur.kind == TokKind::Symbol && cur.value == ")" {
                    depth -= 1;
                    if depth == 0 {
                        break;
                    }
                } else if cur.kind == TokKind::Symbol && cur.value == "[" {
                    bracket_depth += 1;
                } else if cur.kind == TokKind::Symbol && cur.value == "]" {
                    bracket_depth = bracket_depth.saturating_sub(1);
                } else if depth == 1
                    && bracket_depth == 0
                    && cur.kind == TokKind::Symbol
                    && cur.value == ","
                {
                    break;
                }
                arg_tokens.push(cur);
                j += 1;
            }

            if arg_tokens.len() == 1 && matches!(arg_tokens[0].kind, TokKind::Str | TokKind::Dollar)
            {
                record_or_rewrite(arg_tokens[0], true)?;
                continue;
            }

            let is_bracket_list = arg_tokens.len() >= 2
                && arg_tokens[0].kind == TokKind::Symbol
                && arg_tokens[0].value == "["
                && arg_tokens[arg_tokens.len() - 1].kind == TokKind::Symbol
                && arg_tokens[arg_tokens.len() - 1].value == "]";
            let is_list_value_call = arg_tokens.len() >= 3
                && arg_tokens[0].kind == TokKind::Word
                && arg_tokens[0].value == "LIST_VALUE"
                && arg_tokens[1].kind == TokKind::Symbol
                && arg_tokens[1].value == "("
                && arg_tokens[arg_tokens.len() - 1].kind == TokKind::Symbol
                && arg_tokens[arg_tokens.len() - 1].value == ")";

            let inner = if is_bracket_list {
                Some(&arg_tokens[1..arg_tokens.len() - 1])
            } else if is_list_value_call {
                Some(&arg_tokens[2..arg_tokens.len() - 1])
            } else {
                None
            };
            if let Some(items) = inner
                && !items.is_empty()
                && items.iter().all(|it| {
                    matches!(it.kind, TokKind::Str | TokKind::Dollar)
                        || (it.kind == TokKind::Symbol && it.value == ",")
                })
            {
                for it in items {
                    if matches!(it.kind, TokKind::Str | TokKind::Dollar) {
                        record_or_rewrite(it, true)?;
                    }
                }
                continue;
            }

            return Err(
                "Permission Error: File reader paths must be string literals when a folder is mounted."
                    .to_string(),
            );
        }
    }

    if replacements.is_empty() {
        return Ok(PreparedMountedSql {
            sql: sql.to_string(),
            referenced_paths: referenced.into_iter().collect(),
        });
    }
    replacements.sort_by_key(|a| std::cmp::Reverse(a.0));
    let mut rewritten = sql.to_string();
    for (start, end, text) in replacements {
        rewritten.replace_range(start..end, &text);
    }
    Ok(PreparedMountedSql {
        sql: rewritten,
        referenced_paths: referenced.into_iter().collect(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn splits_multi_statement_sql_respecting_quotes_and_comments() {
        let sql = "-- lead\nCREATE TABLE t(a INT); /* ; inside /* nested ; */ */\nINSERT INTO t VALUES (';'), ($tag$;$tag$); SELECT * FROM t;";
        let parts = split_sql_statements(sql);
        assert_eq!(parts.len(), 3, "{parts:?}");
        assert!(parts[0].contains("CREATE TABLE"));
        assert!(parts[1].contains("INSERT INTO"));
        assert_eq!(parts[2], "SELECT * FROM t");
    }

    #[test]
    fn prepares_mounted_sql_and_enforces_read_only_guards() {
        let ok = prepare_mounted_local_sql(
            "SELECT * FROM 'data/*.parquet' JOIN read_csv('sub/a.csv') ON true",
            "/proj",
            "/tmp/files",
        )
        .unwrap();
        assert!(ok.sql.contains("'/proj/data/*.parquet'"), "{}", ok.sql);
        assert!(ok.sql.contains("'/proj/sub/a.csv'"), "{}", ok.sql);
        assert_eq!(ok.referenced_paths.len(), 2);

        // COPY TO mounted dir is refused; COPY TO lingua_export_* inside filesDir is allowed.
        assert!(
            prepare_mounted_local_sql("COPY (SELECT 1) TO '/proj/out.csv'", "/proj", "/tmp/files")
                .is_err()
        );
        assert!(
            prepare_mounted_local_sql(
                "COPY (SELECT 1) TO '/tmp/files/lingua_export_abc.csv'",
                "/proj",
                "/tmp/files"
            )
            .is_ok()
        );
        // ATTACH file refused; :memory: allowed.
        assert!(
            prepare_mounted_local_sql("ATTACH '/proj/a.duckdb'", "/proj", "/tmp/files").is_err()
        );
        assert!(prepare_mounted_local_sql("ATTACH ':memory:' AS m", "/proj", "/tmp/files").is_ok());
        // Parent traversal refused.
        assert!(
            prepare_mounted_local_sql("SELECT * FROM '../secret.csv'", "/proj", "/tmp/files")
                .is_err()
        );
    }
}
