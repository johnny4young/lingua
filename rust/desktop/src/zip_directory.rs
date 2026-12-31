//! Reads a zip's central directory, which decides what entries exist and where
//! their data starts and ends. Any local header that disagrees with it, or that
//! it does not list, makes the archive malformed: another reader would show
//! different files. `src/shared/zipDirectory.ts` is the same algorithm for the
//! preview and Electron; change both together.

use flate2::Crc;

use crate::bundle_ops::BundleReason;

const LOCAL_HEADER: u32 = 0x0403_4b50;
const CENTRAL_HEADER: u32 = 0x0201_4b50;
const END_RECORD: u32 = 0x0605_4b50;
const ZIP64_END_RECORD: u32 = 0x0606_4b50;
const ZIP64_LOCATOR: u32 = 0x0706_4b50;

const LOCAL_HEADER_BYTES: usize = 30;
const CENTRAL_HEADER_BYTES: usize = 46;
const END_RECORD_BYTES: usize = 22;
const ZIP64_END_RECORD_BYTES: usize = 56;
const ZIP64_LOCATOR_BYTES: usize = 20;

const ENCRYPTED_FLAG: u16 = 0x0001;
/// Sizes and checksum follow the content instead of being in the local header.
const DATA_DESCRIPTOR_FLAG: u16 = 0x0008;
const UTF8_NAME_FLAG: u16 = 0x0800;

const ZIP64_FIELD: u16 = 0x0001;
const UNICODE_PATH_FIELD: u16 = 0x7075;
/// A 32-bit field with this value has its real value in the ZIP64 field.
const IN_ZIP64_FIELD: usize = 0xffff_ffff;

const CP437_UPPER: &str = "ÇüéâäàåçêëèïîìÄÅÉæÆôöòûùÿÖÜ¢£¥₧ƒáíóúñÑªº¿⌐¬½¼¡«»░▒▓│┤╡╢╖╕╣║╗╝╜╛┐\
    └┴┬├─┼╞╟╚╔╩╦╠═╬╧╨╤╥╙╘╒╓╫╪┘┌█▄▌▐▀αßΓπΣσµτΦΘΩδ∞φε∩≡±≥≤⌠⌡÷≈°∙·√ⁿ²■\u{a0}";

pub struct ZipEntry<'a> {
    pub name: String,
    /// Compression method: 0 is stored, 8 is DEFLATE.
    pub method: u16,
    pub crc32: u32,
    pub original_size: usize,
    pub data: &'a [u8],
}

/// Offset of the first header, and the value to add to every stored offset.
struct DirectoryLocation {
    start: usize,
    count: usize,
    prefix: usize,
}

struct HeaderFields<'a> {
    name: &'a [u8],
    flags: u16,
    method: u16,
    crc32: u32,
    compressed_size: usize,
    original_size: usize,
    offset: usize,
    unicode_path: Option<&'a [u8]>,
    end: usize,
}

/// Lists the archive's entries in central directory order. Checks the number of
/// entries before reading them.
pub fn read_zip_directory(
    bytes: &[u8],
    max_entries: usize,
) -> Result<Vec<ZipEntry<'_>>, BundleReason> {
    let directory = locate_directory(bytes).ok_or(BundleReason::MalformedZip)?;
    if directory.count > max_entries {
        return Err(BundleReason::TooManyFiles);
    }
    read_entries(bytes, &directory).ok_or(BundleReason::MalformedZip)
}

fn read_entries<'a>(bytes: &'a [u8], directory: &DirectoryLocation) -> Option<Vec<ZipEntry<'a>>> {
    let mut headers = Vec::with_capacity(directory.count);
    let mut at = directory.start;
    for index in 0..directory.count {
        let central = read_header(bytes, at, true)?;
        at = central.end;
        headers.push((index, central));
    }

    // In file order each byte is read once, and an entry that starts before the
    // previous one ends would expand the same data twice.
    headers.sort_by_key(|(_, central)| central.offset);
    let mut entries = Vec::with_capacity(headers.len());
    let mut previous_end = 0;
    for (index, central) in headers {
        let start = central.offset.checked_add(directory.prefix)?;
        let local = read_header(bytes, start, false)?;
        // `get` also refuses an entry that starts before the previous one ends.
        if !headers_agree(&local, &central) || has_local_header(bytes.get(previous_end..start)?) {
            return None;
        }
        previous_end = local.end.checked_add(central.compressed_size)?;
        if previous_end > directory.start {
            return None;
        }
        let entry = ZipEntry {
            name: decode_name(&central)?,
            method: central.method,
            crc32: central.crc32,
            original_size: central.original_size,
            data: bytes.get(local.end..previous_end)?,
        };
        entries.push((index, entry));
    }
    if has_local_header(bytes.get(previous_end..)?) {
        return None;
    }
    entries.sort_by_key(|(index, _)| *index);
    Some(entries.into_iter().map(|(_, entry)| entry).collect())
}

/// Uses the last end record that leads to a directory.
fn locate_directory(bytes: &[u8]) -> Option<DirectoryLocation> {
    let last = bytes.len().checked_sub(END_RECORD_BYTES)?;
    (last.saturating_sub(0xffff)..=last).rev().find_map(|at| {
        // The signature can also be part of the archive comment.
        let end = at + END_RECORD_BYTES + usize::from(read_u16(bytes, at + 20)?);
        if read_u32(bytes, at)? != END_RECORD || end > bytes.len() {
            return None;
        }
        read_end_record(bytes, at)
    })
}

fn read_end_record(bytes: &[u8], at: usize) -> Option<DirectoryLocation> {
    let zip64_at = locate_zip64_record(bytes, at);
    let count = usize::from(read_u16(bytes, at + 10)?);
    let size = read_u32(bytes, at + 12)? as usize;
    let offset = read_u32(bytes, at + 16)? as usize;
    if let Some(zip64_at) = zip64_at
        && (count == 0xffff || size == IN_ZIP64_FIELD || offset == IN_ZIP64_FIELD)
    {
        return read_zip64_end_record(bytes, zip64_at);
    }
    let spans_disks =
        read_u32(bytes, at + 4)? != 0 || usize::from(read_u16(bytes, at + 8)?) != count;
    if spans_disks {
        return None;
    }
    find_directory(bytes, zip64_at.unwrap_or(at), count, size, offset)
}

fn read_zip64_end_record(bytes: &[u8], at: usize) -> Option<DirectoryLocation> {
    let count = read_u64(bytes, at + 32)?;
    let spans_disks = read_u32(bytes, at + 16)? != 0
        || read_u32(bytes, at + 20)? != 0
        || read_u64(bytes, at + 24)? != count;
    if spans_disks {
        return None;
    }
    find_directory(
        bytes,
        at,
        count,
        read_u64(bytes, at + 40)?,
        read_u64(bytes, at + 48)?,
    )
}

/// Finds the directory that ends at `end`. The stored offset is exact unless
/// something was prepended to the archive, so it goes first.
fn find_directory(
    bytes: &[u8],
    end: usize,
    count: usize,
    size: usize,
    offset: usize,
) -> Option<DirectoryLocation> {
    if count == 0 {
        return (offset <= end).then_some(DirectoryLocation {
            start: end,
            count,
            prefix: 0,
        });
    }
    [Some(offset), end.checked_sub(size)]
        .into_iter()
        .flatten()
        .find(|start| {
            *start >= offset
                && start
                    .checked_add(CENTRAL_HEADER_BYTES)
                    .is_some_and(|header_end| header_end <= end)
                && read_u32(bytes, *start) == Some(CENTRAL_HEADER)
        })
        .map(|start| DirectoryLocation {
            start,
            count,
            prefix: start - offset,
        })
}

/// Some writers add this record without needing it.
fn locate_zip64_record(bytes: &[u8], end_record_at: usize) -> Option<usize> {
    let locator = end_record_at.checked_sub(ZIP64_LOCATOR_BYTES)?;
    if read_u32(bytes, locator)? != ZIP64_LOCATOR {
        return None;
    }
    let stored = read_u64(bytes, locator + 8)?;
    // A prefix before the archive shifts the record from its stored offset.
    [Some(stored), locator.checked_sub(ZIP64_END_RECORD_BYTES)]
        .into_iter()
        .flatten()
        .find(|at| {
            *at >= stored
                && read_u32(bytes, *at) == Some(ZIP64_END_RECORD)
                && read_u64(bytes, *at + 4)
                    .and_then(|size| size.checked_add(*at + 12))
                    .is_some_and(|end| end == locator && *at + ZIP64_END_RECORD_BYTES <= locator)
        })
}

fn read_header(bytes: &[u8], at: usize, is_central: bool) -> Option<HeaderFields<'_>> {
    let (signature, fixed_bytes) = if is_central {
        (CENTRAL_HEADER, CENTRAL_HEADER_BYTES)
    } else {
        (LOCAL_HEADER, LOCAL_HEADER_BYTES)
    };
    let header = bytes.get(at..at.checked_add(fixed_bytes)?)?;
    if read_u32(header, 0)? != signature {
        return None;
    }
    // From the flags to the extra field length both headers hold the same fields.
    let shared = &header[if is_central { 8 } else { 6 }..];
    let name_start = at + fixed_bytes;
    let name_end = name_start + usize::from(read_u16(shared, 20)?);
    let extra_end = name_end + usize::from(read_u16(shared, 22)?);
    let comment_bytes = if is_central {
        usize::from(read_u16(header, 32)?)
    } else {
        0
    };
    let end = extra_end + comment_bytes;
    if end > bytes.len() {
        return None;
    }
    let extra = read_extra_fields(&bytes[name_end..extra_end])?;

    let mut original_size = read_u32(shared, 16)? as usize;
    let mut compressed_size = read_u32(shared, 12)? as usize;
    let mut offset = if is_central {
        read_u32(header, 42)? as usize
    } else {
        0
    };
    if let Some(zip64) = extra.zip64 {
        // The field holds only the values that did not fit, in this order.
        let mut start = 0;
        for value in [&mut original_size, &mut compressed_size, &mut offset] {
            if *value == IN_ZIP64_FIELD {
                *value = read_u64(zip64, start)?;
                start += 8;
            }
        }
    }
    Some(HeaderFields {
        name: &bytes[name_start..name_end],
        flags: read_u16(shared, 0)?,
        method: read_u16(shared, 2)?,
        crc32: read_u32(shared, 8)?,
        compressed_size,
        original_size,
        offset,
        unicode_path: extra.unicode_path,
        end,
    })
}

#[derive(Default)]
struct ExtraFields<'a> {
    zip64: Option<&'a [u8]>,
    unicode_path: Option<&'a [u8]>,
}

/// Finds the fields that change how an entry is read; each may appear once.
fn read_extra_fields(bytes: &[u8]) -> Option<ExtraFields<'_>> {
    let mut fields = ExtraFields::default();
    let mut at = 0;
    while at + 4 <= bytes.len() {
        let id = read_u16(bytes, at)?;
        let end = at + 4 + usize::from(read_u16(bytes, at + 2)?);
        let content = bytes.get(at + 4..end)?;
        let slot = match id {
            ZIP64_FIELD => Some(&mut fields.zip64),
            UNICODE_PATH_FIELD => Some(&mut fields.unicode_path),
            _ => None,
        };
        if let Some(slot) = slot
            && slot.replace(content).is_some()
        {
            return None;
        }
        at = end;
    }
    Some(fields)
}

fn headers_agree(local: &HeaderFields, central: &HeaderFields) -> bool {
    let streamed = local.flags & DATA_DESCRIPTOR_FLAG != 0;
    let same_value = |local: usize, central: usize| local == central || (streamed && local == 0);
    local.method == central.method
        && (local.flags | central.flags) & ENCRYPTED_FLAG == 0
        && same_value(local.crc32 as usize, central.crc32 as usize)
        && same_value(local.compressed_size, central.compressed_size)
        && same_value(local.original_size, central.original_size)
        && local.name == central.name
        && (local.unicode_path.is_none() || local.unicode_path == central.unicode_path)
}

/// A Unicode path field that belongs to this name replaces it, as in bsdtar and
/// Python. Without the UTF-8 flag, a name that is not UTF-8 uses the original
/// charset.
fn decode_name(header: &HeaderFields) -> Option<String> {
    let utf8 = std::str::from_utf8(header.name).ok().map(str::to_string);
    if utf8.is_none() && header.flags & UTF8_NAME_FLAG != 0 {
        return None;
    }
    let unicode_path = header
        .unicode_path
        .and_then(|field| read_unicode_path(field, header.name));
    unicode_path.or(utf8).or_else(|| {
        let upper: Vec<char> = CP437_UPPER.chars().collect();
        let decode = |byte: &u8| match byte.checked_sub(0x80) {
            Some(index) => upper[usize::from(index)],
            None => char::from(*byte),
        };
        Some(header.name.iter().map(decode).collect())
    })
}

/// The field holds a version, the checksum of the name it replaces and a path.
fn read_unicode_path(field: &[u8], name: &[u8]) -> Option<String> {
    let mut checksum = Crc::new();
    checksum.update(name);
    if *field.first()? != 1 || read_u32(field, 1)? != checksum.sum() {
        return None;
    }
    let path = field.get(5..).filter(|path| !path.is_empty())?;
    std::str::from_utf8(path).ok().map(str::to_string)
}

fn has_local_header(bytes: &[u8]) -> bool {
    let signature = LOCAL_HEADER.to_le_bytes();
    bytes
        .windows(signature.len())
        .any(|window| window == signature)
}

fn read_u16(bytes: &[u8], at: usize) -> Option<u16> {
    let field = bytes.get(at..at.checked_add(2)?)?;
    Some(u16::from_le_bytes(field.try_into().ok()?))
}

fn read_u32(bytes: &[u8], at: usize) -> Option<u32> {
    let field = bytes.get(at..at.checked_add(4)?)?;
    Some(u32::from_le_bytes(field.try_into().ok()?))
}

/// A value past the address space cannot be a size or offset here.
fn read_u64(bytes: &[u8], at: usize) -> Option<usize> {
    let field = bytes.get(at..at.checked_add(8)?)?;
    usize::try_from(u64::from_le_bytes(field.try_into().ok()?)).ok()
}
