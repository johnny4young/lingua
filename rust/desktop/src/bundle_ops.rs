use std::collections::{BTreeSet, HashSet};
use std::fs;
use std::io::{Cursor, ErrorKind, Read, Write};
use std::ops::Bound::{Included, Unbounded};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::SystemTime;

use icu_normalizer::ComposingNormalizerBorrowed;
use serde_json::{Value, json};
use zip::read::{ArchiveOffset, Config};
use zip::unstable::read::ZipIterable;
use zip::write::SimpleFileOptions;
use zip::{CompressionMethod, ZipArchive, ZipWriter};

use crate::fs_ops::{DialogBackend, system_time_to_iso};
use crate::fs_permissions::FsSandbox;

const MAX_BUNDLE_FILES: usize = 5_000;
const MAX_BUNDLE_BYTES: usize = 50 * 1024 * 1024;
const MAX_UNCOMPRESSED_BYTES: usize = 200 * 1024 * 1024;
const MAX_BUNDLE_ENTRY_BYTES: usize = 16 * 1024 * 1024;
const MANIFEST_ENTRY_NAME: &str = "lingua-bundle.json";

const EMPTY_DIR_IGNORE: &[&str] = &[
    ".DS_Store",
    ".localized",
    "Icon\r",
    ".AppleDouble",
    "Thumbs.db",
    "desktop.ini",
];

const HIDDEN_ENTRIES: &[&str] = &[
    ".git",
    ".svn",
    ".hg",
    "node_modules",
    "target",
    "__pycache__",
    ".DS_Store",
    "Thumbs.db",
    ".idea",
    ".vscode",
    "dist",
    "build",
    ".next",
    ".nuxt",
    ".turbo",
];

macro_rules! bundle_reasons {
    ($($variant:ident => $text:literal,)*) => {
        /// Every reason for a bundle to fail. The renderer has a text for each
        /// one, so a new one goes in `BUNDLE_REJECT_REASONS` first.
        #[derive(Clone, Copy, Debug, PartialEq, Eq)]
        enum BundleReason {
            $($variant,)*
        }

        impl BundleReason {
            #[cfg(test)]
            const ALL: &[Self] = &[$(Self::$variant,)*];

            fn as_str(self) -> &'static str {
                match self {
                    $(Self::$variant => $text,)*
                }
            }

            fn reply(self) -> Value {
                json!({ "ok": false, "reason": self.as_str() })
            }
        }
    };
}

bundle_reasons! {
    Empty => "empty",
    EntryTooLarge => "entry-too-large",
    MalformedZip => "malformed-zip",
    NoFiles => "no-files",
    NonEmptyDir => "non-empty-dir",
    PathTraversal => "path-traversal",
    ReadFailed => "read-failed",
    TooLarge => "too-large",
    TooManyFiles => "too-many-files",
    WriteFailed => "write-failed",
    ZipBomb => "zip-bomb",
}

pub struct BundleService {
    sandbox: Arc<FsSandbox>,
    dialogs: Arc<dyn DialogBackend>,
}

impl BundleService {
    pub fn new(sandbox: Arc<FsSandbox>, dialogs: Arc<dyn DialogBackend>) -> Self {
        Self { sandbox, dialogs }
    }

    pub fn handle_invoke(&self, channel: &str, args: &[Value]) -> Option<Result<Value, String>> {
        match channel {
            "fs:exportBundle" => Some(self.export_bundle(args)),
            "fs:importBundle" => Some(self.import_bundle(args)),
            _ => None,
        }
    }

    fn export_bundle(&self, args: &[Value]) -> Result<Value, String> {
        let root_id = args
            .first()
            .and_then(Value::as_str)
            .ok_or_else(|| "fs:exportBundle requires rootId".to_string())?;
        let opts = args.get(1).and_then(Value::as_object);
        let entry_file = opts
            .and_then(|o| o.get("entryFile"))
            .and_then(Value::as_str)
            .map(str::to_string);
        let language_hint = opts
            .and_then(|o| o.get("languageHint"))
            .and_then(Value::as_str)
            .map(str::to_string);

        let resolved = self
            .sandbox
            .resolve_capability_path(root_id, "")
            .map_err(|c| c.message())?;

        let mut files: Vec<(String, Vec<u8>)> = Vec::new();
        let mut total_bytes = 0usize;
        if let Err(reason) =
            collect_export_files(&resolved.absolute_path, "", &mut files, &mut total_bytes)
        {
            return Ok(reason.reply());
        }
        if files.is_empty() {
            return Ok(BundleReason::Empty.reply());
        }

        let zip_bytes =
            match pack_zip_bundle(&files, entry_file.as_deref(), language_hint.as_deref()) {
                Ok(bytes) => bytes,
                Err(reason) => return Ok(reason.reply()),
            };
        if zip_bytes.len() > MAX_BUNDLE_BYTES {
            return Ok(BundleReason::TooLarge.reply());
        }

        let default_name = format!(
            "{}.zip",
            resolved
                .absolute_path
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or("project")
        );
        let Some(target_path) = self.dialogs.save_file(&default_name, None) else {
            return Ok(json!({ "canceled": true }));
        };
        if self.sandbox.is_blocked_lexical_or_real(&target_path) {
            let family = self
                .sandbox
                .blocked_path_family(&target_path)
                .map(|f| f.as_str())
                .unwrap_or("system");
            return Err(format!(
                "Access denied: cannot save to protected {family} path"
            ));
        }
        if fs::write(&target_path, &zip_bytes).is_err() {
            return Ok(BundleReason::WriteFailed.reply());
        }

        Ok(json!({
            "ok": true,
            "fileCount": files.len(),
            "byteLength": zip_bytes.len(),
        }))
    }

    fn import_bundle(&self, args: &[Value]) -> Result<Value, String> {
        let zip_bytes = match decode_wire_bytes(args.first()) {
            Ok(bytes) => bytes,
            Err(reason) => return Ok(reason.reply()),
        };
        if zip_bytes.is_empty() {
            return Ok(BundleReason::Empty.reply());
        }
        if zip_bytes.len() > MAX_BUNDLE_BYTES {
            return Ok(BundleReason::TooLarge.reply());
        }

        let unpacked = match unpack_zip_bundle(&zip_bytes, cfg!(windows)) {
            Ok(u) => u,
            Err(reason) => return Ok(reason.reply()),
        };

        let Some(target_dir) = self.dialogs.pick_directory() else {
            return Ok(json!({ "canceled": true }));
        };
        if self.sandbox.is_blocked_lexical_or_real(&target_dir) {
            let family = self
                .sandbox
                .blocked_path_family(&target_dir)
                .map(|f| f.as_str())
                .unwrap_or("system");
            return Err(format!(
                "Access denied: cannot import into protected {family} path"
            ));
        }

        // Empty-dir guard ignoring OS metadata files.
        let existing = match fs::read_dir(&target_dir) {
            Ok(rd) => rd,
            Err(_) => return Ok(BundleReason::WriteFailed.reply()),
        };
        let mut existing_names = HashSet::new();
        for entry in existing.flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            if !EMPTY_DIR_IGNORE.contains(&name.as_str()) {
                return Ok(BundleReason::NonEmptyDir.reply());
            }
            existing_names.insert(name);
        }

        let canonical_target = fs::canonicalize(&target_dir).unwrap_or_else(|_| target_dir.clone());
        // Keep the OS metadata that the folder already has.
        let new_files: Vec<_> = unpacked
            .files
            .iter()
            .filter(|(path, _)| !existing_names.contains(path))
            .collect();
        if let Err(reason) = write_new_files(&canonical_target, &new_files) {
            return Ok(reason.reply());
        }

        self.sandbox.remember_approved_root(&target_dir);
        let mut res = json!({
            "ok": true,
            "rootPath": target_dir.to_string_lossy(),
            "fileCount": new_files.len(),
        });
        if let Some(entry) = unpacked.entry_file {
            res["entryFile"] = Value::String(entry);
        }
        Ok(res)
    }
}

enum Created {
    File(PathBuf),
    Folder(PathBuf),
}

/// Writes files that must all be new. The volume decides which names are the
/// same: APFS merges `straße.txt` with `strasse.txt`, and case-insensitive ones
/// merge `LICENSE` with `license`. On any failure it removes what it created,
/// and only that.
fn write_new_files(root: &Path, files: &[&(String, Vec<u8>)]) -> Result<(), BundleReason> {
    let mut created = Vec::new();
    let result = files
        .iter()
        .try_for_each(|(path, content)| write_new_file(root, path, content, &mut created));
    if result.is_err() {
        for item in created.iter().rev() {
            let _ = match item {
                Created::File(path) => fs::remove_file(path),
                Created::Folder(path) => fs::remove_dir(path),
            };
        }
    }
    result
}

fn write_new_file(
    root: &Path,
    path: &str,
    content: &[u8],
    created: &mut Vec<Created>,
) -> Result<(), BundleReason> {
    let dest = root.join(path);
    if !dest.starts_with(root) {
        return Err(BundleReason::PathTraversal);
    }
    let mut folder = root.to_path_buf();
    if let Some((parents, _)) = path.rsplit_once('/') {
        for segment in parents.split('/') {
            folder.push(segment);
            match fs::create_dir(&folder) {
                Ok(()) => created.push(Created::Folder(folder.clone())),
                Err(error) if error.kind() == ErrorKind::AlreadyExists => {}
                Err(_) => return Err(BundleReason::WriteFailed),
            }
        }
    }
    let mut file = fs::File::create_new(&dest).map_err(|_| BundleReason::WriteFailed)?;
    created.push(Created::File(dest));
    file.write_all(content)
        .map_err(|_| BundleReason::WriteFailed)
}

fn should_hide(name: &str) -> bool {
    if HIDDEN_ENTRIES.contains(&name) {
        return true;
    }
    name.starts_with('.') && name != ".env" && name != ".gitignore"
}

fn collect_export_files(
    dir: &Path,
    rel: &str,
    files: &mut Vec<(String, Vec<u8>)>,
    total_bytes: &mut usize,
) -> Result<(), BundleReason> {
    let entries = fs::read_dir(dir).map_err(|_| BundleReason::ReadFailed)?;
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        if should_hide(&name) {
            continue;
        }
        let Ok(ft) = entry.file_type() else {
            return Err(BundleReason::ReadFailed);
        };
        if ft.is_symlink() {
            continue;
        }
        let next_rel = if rel.is_empty() {
            name
        } else {
            format!("{rel}/{name}")
        };
        if ft.is_dir() {
            collect_export_files(&entry.path(), &next_rel, files, total_bytes)?;
        } else if ft.is_file() {
            if next_rel == MANIFEST_ENTRY_NAME {
                continue;
            }
            if files.len() >= MAX_BUNDLE_FILES {
                return Err(BundleReason::TooManyFiles);
            }
            let meta = fs::metadata(entry.path()).map_err(|_| BundleReason::ReadFailed)?;
            let size = meta.len() as usize;
            if size > MAX_BUNDLE_ENTRY_BYTES {
                return Err(BundleReason::EntryTooLarge);
            }
            if *total_bytes + size > MAX_UNCOMPRESSED_BYTES {
                return Err(BundleReason::TooLarge);
            }
            let file = fs::File::open(entry.path()).map_err(|_| BundleReason::ReadFailed)?;
            let mut bytes = Vec::with_capacity(size.min(MAX_BUNDLE_ENTRY_BYTES));
            file.take((MAX_BUNDLE_ENTRY_BYTES + 1) as u64)
                .read_to_end(&mut bytes)
                .map_err(|_| BundleReason::ReadFailed)?;
            if bytes.len() > MAX_BUNDLE_ENTRY_BYTES {
                return Err(BundleReason::EntryTooLarge);
            }
            if *total_bytes + bytes.len() > MAX_UNCOMPRESSED_BYTES {
                return Err(BundleReason::TooLarge);
            }
            *total_bytes += bytes.len();
            files.push((next_rel, bytes));
        }
    }
    Ok(())
}

fn pack_zip_bundle(
    files: &[(String, Vec<u8>)],
    entry_file: Option<&str>,
    language_hint: Option<&str>,
) -> Result<Vec<u8>, BundleReason> {
    let mut buf = Cursor::new(Vec::new());
    {
        let mut writer = ZipWriter::new(&mut buf);
        let opts = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);

        let mut manifest = json!({
            "version": 1,
            "createdAt": system_time_to_iso(Some(SystemTime::now())),
        });
        if let Some(e) = entry_file {
            manifest["entryFile"] = Value::String(e.to_string());
        }
        if let Some(l) = language_hint {
            manifest["languageHint"] = Value::String(l.to_string());
        }

        writer
            .start_file(MANIFEST_ENTRY_NAME, opts)
            .map_err(|_| BundleReason::WriteFailed)?;
        writer
            .write_all(manifest.to_string().as_bytes())
            .map_err(|_| BundleReason::WriteFailed)?;

        for (rel_path, bytes) in files {
            // Electron also fails the export: skipping the file would lose it.
            if !is_valid_bundle_entry_path(rel_path, false) {
                return Err(BundleReason::WriteFailed);
            }
            writer
                .start_file(rel_path, opts)
                .map_err(|_| BundleReason::WriteFailed)?;
            writer
                .write_all(bytes)
                .map_err(|_| BundleReason::WriteFailed)?;
        }
        writer.finish().map_err(|_| BundleReason::WriteFailed)?;
    }
    Ok(buf.into_inner())
}

struct UnpackedBundle {
    files: Vec<(String, Vec<u8>)>,
    entry_file: Option<String>,
}

const MAX_ARCHIVE_ENTRIES: usize = MAX_BUNDLE_FILES * 2 + 128;
/// General purpose bit 11: the entry name is UTF-8.
const UTF8_NAME_FLAG: u16 = 0x0800;
/// General purpose bit 3: sizes and checksum follow the content.
const DATA_DESCRIPTOR_FLAG: u8 = 0x08;
const LOCAL_HEADER_SIGNATURE: &[u8] = b"PK\x03\x04";

/// The stored offset is exact unless something was prepended to the archive.
/// Trying it first matters: `Detect` assumes that nothing lies between the
/// directory and its end record, where some tools write a ZIP64 record.
fn open_archive(zip_bytes: &[u8]) -> Option<ZipArchive<Cursor<&[u8]>>> {
    [ArchiveOffset::Known(0), ArchiveOffset::Detect]
        .into_iter()
        .find_map(|archive_offset| {
            ZipArchive::with_config(Config { archive_offset }, Cursor::new(zip_bytes)).ok()
        })
}

/// A folder may be listed more than once, but the crate keeps one entry per
/// name and then reports the others as hidden. Returns a copy without the
/// repeats; files are left for the crate to refuse.
fn without_repeated_folders(zip_bytes: &[u8], archive_offset: u64) -> Option<Vec<u8>> {
    let config = Config {
        archive_offset: ArchiveOffset::Known(archive_offset),
    };
    let mut iterable = ZipIterable::try_new(Cursor::new(zip_bytes), config).ok()?;
    let mut bytes = zip_bytes.to_vec();
    let mut seen_folders = HashSet::<Box<[u8]>>::new();
    let mut central_start = None;
    let mut central = Vec::new();
    let mut count = 0u16;
    for entry in iterable.files().ok()? {
        let entry = entry.ok()?;
        let central_header = usize::try_from(entry.central_header_start()).ok()?;
        central_start.get_or_insert(central_header);
        let name = entry.name_raw();
        if entry.is_dir() && !seen_folders.insert(name.into()) {
            // Only erase a local header that is really this folder's.
            let local = usize::try_from(entry.header_start()).ok()?;
            let name_start = local.checked_add(30)?;
            if usize::from(read_u16(zip_bytes, local.checked_add(26)?)?) != name.len()
                || !zip_bytes.get(name_start..)?.starts_with(name)
            {
                return None;
            }
            bytes[local..local + LOCAL_HEADER_SIGNATURE.len()].fill(0);
            continue;
        }
        let variable = [28, 30, 32].into_iter().try_fold(0usize, |total, field| {
            Some(total + usize::from(read_u16(zip_bytes, central_header + field)?))
        })?;
        let end = central_header.checked_add(46 + variable)?;
        central.extend_from_slice(zip_bytes.get(central_header..end)?);
        count = count.checked_add(1)?;
    }

    let central_start = central_start?;
    // The old tail is replaced below, so look for hidden headers in it now.
    if has_local_header(&zip_bytes[central_start..]) {
        return None;
    }
    let central_offset = u32::try_from((central_start as u64).checked_sub(archive_offset)?).ok()?;
    let central_size = u32::try_from(central.len()).ok()?;
    bytes.truncate(central_start);
    bytes.extend_from_slice(&central);
    // End of central directory: one disk, no comment.
    bytes.extend_from_slice(b"PK\x05\x06\0\0\0\0");
    bytes.extend_from_slice(&count.to_le_bytes());
    bytes.extend_from_slice(&count.to_le_bytes());
    bytes.extend_from_slice(&central_size.to_le_bytes());
    bytes.extend_from_slice(&central_offset.to_le_bytes());
    bytes.extend_from_slice(&[0, 0]);
    Some(bytes)
}

fn has_local_header(bytes: &[u8]) -> bool {
    bytes
        .windows(LOCAL_HEADER_SIGNATURE.len())
        .any(|window| window == LOCAL_HEADER_SIGNATURE)
}

fn read_u16(bytes: &[u8], at: usize) -> Option<u16> {
    let field = bytes.get(at..at.checked_add(2)?)?;
    Some(u16::from_le_bytes(field.try_into().ok()?))
}

/// The central directory decides which entries exist, here and in the preview
/// (`src/shared/zipDirectory.ts`). An archive is refused when a local header
/// disagrees with it or is missing from it, or when entries repeat or overlap.
///
/// `fflate` can write a different time and data-descriptor bit in each header,
/// so both are aligned first.
fn with_consistent_headers(
    archive: &ZipArchive<Cursor<&[u8]>>,
    zip_bytes: &[u8],
) -> Option<ZipArchive<Cursor<Vec<u8>>>> {
    let mut bytes = zip_bytes.to_vec();
    for i in 0..archive.len() {
        let entry = archive.by_index_data(i).ok()?;
        let local = usize::try_from(entry.header_start()).ok()?;
        let central = usize::try_from(entry.central_header_start()).ok()?;
        let descriptor_bit = zip_bytes.get(local..)?.get(6)? & DATA_DESCRIPTOR_FLAG;
        let central_header = bytes.get_mut(central..)?;
        let flags = central_header.get_mut(8)?;
        *flags = (*flags & !DATA_DESCRIPTOR_FLAG) | descriptor_bit;
        let time: [u8; 4] = central_header.get(12..16)?.try_into().ok()?;
        bytes
            .get_mut(local..)?
            .get_mut(10..14)?
            .copy_from_slice(&time);
    }
    let config = Config {
        archive_offset: ArchiveOffset::Known(archive.offset()),
    };
    let mut aligned = ZipArchive::with_config(config, Cursor::new(bytes)).ok()?;
    aligned.validate_header_consistency().ok()?;
    if has_local_header_outside_entries(&mut aligned, zip_bytes)? {
        return None;
    }
    Some(aligned)
}

/// The crate looks for unlisted headers only before the central directory and
/// skips those that run past their gap; other readers list both.
fn has_local_header_outside_entries(
    archive: &mut ZipArchive<Cursor<Vec<u8>>>,
    zip_bytes: &[u8],
) -> Option<bool> {
    let mut entries = Vec::with_capacity(archive.len());
    for i in 0..archive.len() {
        let entry = archive.by_index_raw(i).ok()?;
        let end = entry.data_start()?.checked_add(entry.compressed_size())?;
        entries.push((
            usize::try_from(entry.header_start()).ok()?,
            usize::try_from(end).ok()?,
        ));
    }
    entries.sort_unstable();
    let mut gap_start = 0;
    for (start, end) in entries.into_iter().chain([(zip_bytes.len(), 0)]) {
        let gap = zip_bytes.get(gap_start..start)?;
        if has_local_header(gap) {
            return Some(true);
        }
        gap_start = end;
    }
    Some(false)
}

/// The archive's files and folders; folders end in `/`.
#[derive(Default)]
struct SeenPaths {
    paths: BTreeSet<String>,
    file_keys: HashSet<String>,
}

impl SeenPaths {
    fn normalized(path: &str) -> String {
        ComposingNormalizerBorrowed::new_nfc()
            .normalize(path)
            .into_owned()
    }

    /// False when the archive already has a file with this name. Case is
    /// ignored because case-insensitive volumes merge both.
    fn insert_file(&mut self, path: &str) -> bool {
        let path = Self::normalized(path);
        let is_new = self.file_keys.insert(path.to_lowercase());
        self.paths.insert(path);
        is_new
    }

    fn insert_folder(&mut self, path: &str) {
        self.paths.insert(Self::normalized(path) + "/");
    }

    /// `LICENSE` with `license/index.ts` is a valid project on a case-sensitive
    /// volume, so case counts here; on others the write fails.
    ///
    /// Compares neighbors instead of storing parents, whose total size is
    /// quadratic in the length of a deep path.
    fn has_file_used_as_folder(&self) -> bool {
        let mut files = self.paths.iter().filter(|path| !path.ends_with('/'));
        files.any(|file| {
            let folder = format!("{file}/");
            self.paths
                .range::<str, _>((Included(folder.as_str()), Unbounded))
                .next()
                .is_some_and(|next| next.starts_with(&folder))
        })
    }
}

fn without_dot_segments(path: &str) -> String {
    let segments: Vec<&str> = path.split('/').filter(|segment| *segment != ".").collect();
    segments.join("/")
}

fn unpack_zip_bundle(
    zip_bytes: &[u8],
    windows_target: bool,
) -> Result<UnpackedBundle, BundleReason> {
    let archive = open_archive(zip_bytes).ok_or(BundleReason::MalformedZip)?;
    if archive.len() > MAX_ARCHIVE_ENTRIES {
        return Err(BundleReason::TooManyFiles);
    }
    let deduplicated;
    let (archive, zip_bytes) = if archive.has_duplicate_names() {
        deduplicated = without_repeated_folders(zip_bytes, archive.offset())
            .ok_or(BundleReason::MalformedZip)?;
        let archive = open_archive(&deduplicated).ok_or(BundleReason::MalformedZip)?;
        (archive, &deduplicated[..])
    } else {
        (archive, zip_bytes)
    };
    let mut archive =
        with_consistent_headers(&archive, zip_bytes).ok_or(BundleReason::MalformedZip)?;
    let mut files = Vec::new();
    let mut seen_paths = SeenPaths::default();
    let mut total_uncompressed = 0usize;
    let mut entry_file: Option<String> = None;

    for i in 0..archive.len() {
        let mut entry = archive
            .by_index(i)
            .map_err(|_| BundleReason::MalformedZip)?;
        // `name()` falls back to CP437, which would garble a broken UTF-8 name.
        if entry.flags().as_u16() & UTF8_NAME_FLAG != 0
            && std::str::from_utf8(entry.name_raw()).is_err()
        {
            return Err(BundleReason::MalformedZip);
        }
        let raw_name = entry
            .name()
            .map_err(|_| BundleReason::MalformedZip)?
            .into_owned();
        let is_folder = entry.is_dir();
        let name = without_dot_segments(if is_folder {
            raw_name.trim_end_matches('/')
        } else {
            &raw_name
        });
        if is_folder && name.is_empty() {
            continue;
        }
        if !is_valid_bundle_entry_path(&name, windows_target) {
            return Err(BundleReason::PathTraversal);
        }
        if is_folder {
            seen_paths.insert_folder(&name);
            continue;
        }
        let is_manifest = raw_name == MANIFEST_ENTRY_NAME;
        if !is_manifest && files.len() >= MAX_BUNDLE_FILES {
            return Err(BundleReason::TooManyFiles);
        }
        if !seen_paths.insert_file(&name) {
            return Err(BundleReason::MalformedZip);
        }

        let declared_size = entry.size();
        if declared_size > MAX_BUNDLE_ENTRY_BYTES as u64 {
            return Err(BundleReason::EntryTooLarge);
        }
        let mut content = Vec::new();
        let mut chunk = [0u8; 16 * 1024];
        loop {
            let n = entry
                .read(&mut chunk)
                .map_err(|_| BundleReason::MalformedZip)?;
            if n == 0 {
                break;
            }
            if content.len() + n > MAX_BUNDLE_ENTRY_BYTES {
                return Err(BundleReason::EntryTooLarge);
            }
            total_uncompressed += n;
            if total_uncompressed > MAX_UNCOMPRESSED_BYTES {
                return Err(BundleReason::ZipBomb);
            }
            content.extend_from_slice(&chunk[..n]);
        }
        // The crate refuses only content past the declared size.
        if content.len() as u64 != declared_size {
            return Err(BundleReason::MalformedZip);
        }

        if is_manifest {
            if let Ok(parsed) = serde_json::from_slice::<Value>(&content) {
                entry_file = parsed
                    .get("entryFile")
                    .and_then(Value::as_str)
                    .filter(|s| is_valid_bundle_entry_path(s, windows_target))
                    .map(str::to_string);
            }
            continue;
        }

        files.push((name, content));
    }

    if seen_paths.has_file_used_as_folder() {
        return Err(BundleReason::MalformedZip);
    }
    if files.is_empty() {
        return Err(BundleReason::NoFiles);
    }
    let validated_entry_file = entry_file.filter(|ef| files.iter().any(|(path, _)| path == ef));
    Ok(UnpackedBundle {
        files,
        entry_file: validated_entry_file,
    })
}

fn contains_repository_metadata(raw: &str) -> bool {
    for seg in raw.split('/') {
        let stripped: String = seg
            .chars()
            .filter(|c| !matches!(*c, '\u{200B}'..='\u{200F}' | '\u{202A}'..='\u{202E}' | '\u{2066}'..='\u{206F}' | '\u{FEFF}'))
            .collect();
        let before_ads = stripped.split(':').next().unwrap_or(&stripped);
        let lower = before_ads.trim_end_matches(['.', ' ']).to_ascii_lowercase();
        let is_short_name = lower.strip_prefix("git~").is_some_and(|number| {
            !number.is_empty() && number.bytes().all(|byte| byte.is_ascii_digit())
        });
        if is_short_name || matches!(lower.as_str(), ".git" | ".hg" | ".svn") {
            return true;
        }
    }
    false
}

fn is_windows_reserved_device_name(segment: &str) -> bool {
    let base = segment.split('.').next().unwrap_or(segment);
    let upper = base.trim_end_matches(' ').to_ascii_uppercase();
    if matches!(
        upper.as_str(),
        "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$"
    ) {
        return true;
    }
    // Windows also reads the superscript digits as port numbers.
    ["COM", "LPT"].iter().any(|port| {
        upper.strip_prefix(port).is_some_and(|number| {
            matches!(
                number,
                "1" | "2"
                    | "3"
                    | "4"
                    | "5"
                    | "6"
                    | "7"
                    | "8"
                    | "9"
                    | "\u{b9}"
                    | "\u{b2}"
                    | "\u{b3}"
            )
        })
    })
}

/// Names that a Windows volume refuses, renames, or sends to a device or an
/// alternate data stream.
fn is_windows_only_unsafe(segment: &str) -> bool {
    segment.ends_with(['.', ' '])
        || segment
            .contains(|c: char| c < ' ' || matches!(c, '<' | '>' | ':' | '"' | '|' | '?' | '*'))
        || is_windows_reserved_device_name(segment)
}

/// A drive prefix and `\` are refused on every platform, like Electron does: a
/// bundle travels between platforms, and on Windows they leave the target
/// folder. Names that are only unusable there are refused only there.
fn is_valid_bundle_entry_path(raw: &str, windows_target: bool) -> bool {
    let has_drive_prefix =
        matches!(raw.as_bytes(), [drive, b':', ..] if drive.is_ascii_alphabetic());
    if has_drive_prefix || raw.contains(['\\', '\0']) || contains_repository_metadata(raw) {
        return false;
    }
    raw.split('/').all(|segment| {
        !matches!(segment, "" | "." | "..") && !(windows_target && is_windows_only_unsafe(segment))
    })
}

fn decode_wire_bytes(val: Option<&Value>) -> Result<Vec<u8>, BundleReason> {
    let Some(v) = val else {
        return Err(BundleReason::Empty);
    };
    if let Some(b64) = v.get("__linguaBytes").and_then(Value::as_str) {
        let max_b64_len = (MAX_BUNDLE_BYTES + 1) * 4 / 3 + 32;
        if b64.len() > max_b64_len {
            return Err(BundleReason::TooLarge);
        }
        return decode_base64(b64).ok_or(BundleReason::MalformedZip);
    }
    if let Some(arr) = v.as_array() {
        if arr.len() > MAX_BUNDLE_BYTES {
            return Err(BundleReason::TooLarge);
        }
        let mut out = Vec::with_capacity(arr.len());
        for item in arr {
            let Some(byte) = item.as_u64() else {
                return Err(BundleReason::MalformedZip);
            };
            if byte > 255 {
                return Err(BundleReason::MalformedZip);
            }
            out.push(byte as u8);
        }
        return Ok(out);
    }
    Err(BundleReason::Empty)
}

fn decode_base64(input: &str) -> Option<Vec<u8>> {
    let mut out = Vec::with_capacity(input.len() * 3 / 4);
    let mut buf: u32 = 0;
    let mut bits: u8 = 0;
    let mut padding = 0u8;
    for b in input.bytes() {
        if matches!(b, b'\n' | b'\r' | b' ' | b'\t') {
            continue;
        }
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
            b'+' | b'-' => 62,
            b'/' | b'_' => 63,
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
    use std::env;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::time::UNIX_EPOCH;

    use crate::fs_ops::base64_encode;

    struct StubDialogs {
        save_to: Option<PathBuf>,
        pick_dir: Option<PathBuf>,
    }

    impl DialogBackend for StubDialogs {
        fn pick_directory(&self) -> Option<PathBuf> {
            self.pick_dir.clone()
        }
        fn pick_file(&self) -> Option<PathBuf> {
            None
        }
        fn save_file(&self, _default_name: &str, _default_dir: Option<&Path>) -> Option<PathBuf> {
            self.save_to.clone()
        }
        fn confirm_delete(&self, _copy: &crate::fs_ops::ConfirmDialogCopy) -> bool {
            false
        }
        fn confirm_three_way(&self, _copy: &crate::fs_ops::ThreeWayDialogCopy) -> i32 {
            2
        }
        fn confirm_yes_no(&self, _copy: &crate::fs_ops::ConfirmDialogCopy) -> i32 {
            1
        }
    }

    #[test]
    fn exports_imports_project_bundle_and_blocks_zip_slip() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock")
            .as_nanos();
        let user_data = env::temp_dir().join(format!("lingua-bundle-data-{nanos}"));
        let src_proj = env::temp_dir().join(format!("lingua-bundle-src-{nanos}"));
        let dst_proj = env::temp_dir().join(format!("lingua-bundle-dst-{nanos}"));
        let zip_file = env::temp_dir().join(format!("lingua-bundle-{nanos}.zip"));
        fs::create_dir_all(src_proj.join("src")).expect("src");
        fs::create_dir_all(&dst_proj).expect("dst");
        fs::write(src_proj.join("src/index.ts"), "export const x = 7;\n").expect("index.ts");

        let sandbox = Arc::new(FsSandbox::new(&user_data));
        let (root_id, _) = sandbox.mint_root(&src_proj);
        let dialogs: Arc<dyn DialogBackend> = Arc::new(StubDialogs {
            save_to: Some(zip_file.clone()),
            pick_dir: Some(dst_proj.clone()),
        });
        let svc = BundleService::new(Arc::clone(&sandbox), dialogs);

        let exported = svc
            .handle_invoke(
                "fs:exportBundle",
                &[json!(root_id), json!({ "entryFile": "src/index.ts" })],
            )
            .unwrap()
            .unwrap();
        assert_eq!(exported["ok"], true);
        assert_eq!(exported["fileCount"], 1);

        let raw_zip = fs::read(&zip_file).expect("read zip");
        let imported = svc
            .handle_invoke(
                "fs:importBundle",
                &[json!({ "__linguaBytes": base64_encode(&raw_zip) })],
            )
            .unwrap()
            .unwrap();
        assert_eq!(imported["ok"], true);
        assert_eq!(imported["fileCount"], 1);
        assert_eq!(imported["entryFile"], "src/index.ts");
        assert_eq!(
            fs::read_to_string(dst_proj.join("src/index.ts")).unwrap(),
            "export const x = 7;\n"
        );
        assert!(sandbox.has_approved_root(&dst_proj));

        // Zip-slip archive is rejected before touching disk.
        let mut bad_buf = Cursor::new(Vec::new());
        {
            let mut w = ZipWriter::new(&mut bad_buf);
            w.start_file("../escape.txt", SimpleFileOptions::default())
                .unwrap();
            w.write_all(b"evil").unwrap();
            w.finish().unwrap();
        }
        let bad_zip = bad_buf.into_inner();
        let rejected = svc
            .handle_invoke(
                "fs:importBundle",
                &[json!({ "__linguaBytes": base64_encode(&bad_zip) })],
            )
            .unwrap()
            .unwrap();
        assert_eq!(rejected, json!({ "ok": false, "reason": "path-traversal" }));

        // Repository metadata (.git / git~1 / .GIT/), drive prefixes, and case-insensitive duplicates are blocked.
        for (entry_name, expected_reason) in [
            (".git/config", "path-traversal"),
            (".GIT/hooks/pre-commit", "path-traversal"),
            ("git~1/config", "path-traversal"),
            ("C:/file.txt", "path-traversal"),
        ] {
            let mut buf = Cursor::new(Vec::new());
            {
                let mut w = ZipWriter::new(&mut buf);
                w.start_file(entry_name, SimpleFileOptions::default())
                    .unwrap();
                w.write_all(b"x").unwrap();
                w.finish().unwrap();
            }
            let res = svc
                .handle_invoke(
                    "fs:importBundle",
                    &[json!({ "__linguaBytes": base64_encode(&buf.into_inner()) })],
                )
                .unwrap()
                .unwrap();
            assert_eq!(
                res,
                json!({ "ok": false, "reason": expected_reason }),
                "failed for {entry_name}"
            );
        }

        let mut dup_buf = Cursor::new(Vec::new());
        {
            let mut w = ZipWriter::new(&mut dup_buf);
            w.start_file("README.md", SimpleFileOptions::default())
                .unwrap();
            w.write_all(b"a").unwrap();
            w.start_file("readme.md", SimpleFileOptions::default())
                .unwrap();
            w.write_all(b"b").unwrap();
            w.finish().unwrap();
        }
        let dup_res = svc
            .handle_invoke(
                "fs:importBundle",
                &[json!({ "__linguaBytes": base64_encode(&dup_buf.into_inner()) })],
            )
            .unwrap()
            .unwrap();
        assert_eq!(dup_res, json!({ "ok": false, "reason": "malformed-zip" }));

        // Trailing garbage after base64 padding is rejected.
        assert!(decode_base64("YWJj=garbage").is_none());

        let _ = fs::remove_file(&zip_file);
        let _ = fs::remove_dir_all(&user_data);
        let _ = fs::remove_dir_all(&src_proj);
        let _ = fs::remove_dir_all(&dst_proj);
    }

    /// Exported by `packBundle` and by `pack_zip_bundle`; both hold `SHARED_FILES`.
    const ELECTRON_EXPORT: &[u8] =
        include_bytes!("../../../tests/fixtures/project-bundle/electron-export.zip");
    const RUST_EXPORT: &[u8] =
        include_bytes!("../../../tests/fixtures/project-bundle/rust-export.zip");
    const SHARED_FILES: &[(&str, &[u8])] = &[
        ("assets/blob.bin", &[0, 255, 80, 75, 3, 4, 10, 13]),
        ("src/índice.ts", b"export const x = 7;\n"),
        ("vacío.txt", b""),
    ];
    const CENTRAL_HEADER: &[u8] = b"PK\x01\x02";

    fn zip_of(entries: &[(&str, &[u8])]) -> Vec<u8> {
        let opts = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
        let mut writer = ZipWriter::new(Cursor::new(Vec::new()));
        for (name, content) in entries {
            writer.start_file(*name, opts).expect("start file");
            writer.write_all(content).expect("write file");
        }
        writer.finish().expect("finish zip").into_inner()
    }

    /// Overwrites `bytes` at `offset` from every header with this signature.
    fn patch_headers(zip: &mut [u8], signature: &[u8], offset: usize, bytes: &[u8]) {
        let starts: Vec<usize> = zip
            .windows(signature.len())
            .enumerate()
            .filter_map(|(at, window)| (window == signature).then_some(at))
            .collect();
        assert!(!starts.is_empty(), "no header to patch");
        for start in starts {
            zip[start + offset..start + offset + bytes.len()].copy_from_slice(bytes);
        }
    }

    fn replace_all(zip: &mut [u8], from: &[u8], to: &[u8]) {
        assert_eq!(from.len(), to.len());
        patch_headers(zip, from, 0, to);
    }

    fn reject_reason(zip: &[u8]) -> Option<&'static str> {
        unpack_zip_bundle(zip, false)
            .err()
            .map(BundleReason::as_str)
    }

    fn unpacked_names(zip: &[u8]) -> Vec<String> {
        let unpacked = unpack_zip_bundle(zip, false).unwrap_or_else(|reason| panic!("{reason:?}"));
        unpacked.files.into_iter().map(|(name, _)| name).collect()
    }

    #[test]
    fn refuses_a_name_that_is_not_the_utf8_it_claims_to_be() {
        let mut zip = zip_of(&[("caé.txt", b"x"), ("ok.txt", b"y")]);
        replace_all(&mut zip, "é".as_bytes(), b"\xff\xfe");
        assert_eq!(reject_reason(&zip), Some("malformed-zip"));
    }

    #[test]
    fn decodes_names_without_the_utf8_flag() {
        let mut utf8 = zip_of(&[("caé.txt", b"x")]);
        patch_headers(&mut utf8, LOCAL_HEADER_SIGNATURE, 6, &[0, 0]);
        patch_headers(&mut utf8, CENTRAL_HEADER, 8, &[0, 0]);
        assert_eq!(unpacked_names(&utf8), ["caé.txt"]);

        let mut cp437 = utf8;
        replace_all(&mut cp437, "é".as_bytes(), b"\x82\xa4");
        assert_eq!(unpacked_names(&cp437), ["caéñ.txt"]);
    }

    #[test]
    fn refuses_names_that_leave_the_target_folder() {
        for name in [
            "../escape.txt",
            "src/../../escape.txt",
            "..",
            "../",
            "/etc/escape.txt",
            "//server/share.txt",
            "C:/escape.txt",
            "..\\escape.txt",
            "src\\",
            "./../escape.txt",
            ".//etc/escape.txt",
            ".",
        ] {
            // Same-length placeholder, so the writer cannot normalize the name.
            let placeholder = "p".repeat(name.len());
            let mut zip = zip_of(&[("ok.txt", b"y"), (&placeholder, b"x")]);
            replace_all(&mut zip, placeholder.as_bytes(), name.as_bytes());
            assert_eq!(
                reject_reason(&zip),
                Some("path-traversal"),
                "failed for {name:?}"
            );
        }
        assert_eq!(
            reject_reason(&raw_zip_of(&["a\0.txt"])),
            Some("malformed-zip")
        );
    }

    #[test]
    fn refuses_archives_whose_local_and_central_headers_disagree() {
        let valid = zip_of(&[("safe.txt", b"content"), ("other.txt", b"y")]);
        assert_eq!(reject_reason(&valid), None);
        // Offsets of the field in the local header: name, method, sizes.
        for (label, offset, bytes) in [
            ("name", 30, b"evil".as_slice()),
            ("method", 8, &[0, 0]),
            ("compressed size", 18, &[1, 0, 0, 0]),
            ("uncompressed size", 22, &[1, 0, 0, 0]),
        ] {
            let mut zip = valid.clone();
            patch_headers(&mut zip, LOCAL_HEADER_SIGNATURE, offset, bytes);
            assert_eq!(
                reject_reason(&zip),
                Some("malformed-zip"),
                "failed for {label}"
            );
        }
    }

    #[test]
    fn accepts_the_header_differences_fflate_writes() {
        // Its two headers can fall on both sides of a clock tick, and its
        // streaming writer sets the data-descriptor bit only in the local one.
        let mut zip = zip_of(&[("a.txt", b"content")]);
        patch_headers(&mut zip, LOCAL_HEADER_SIGNATURE, 10, &[1, 0, 0x21, 0x5d]);
        assert_eq!(unpacked_names(&zip), ["a.txt"]);
        patch_headers(&mut zip, LOCAL_HEADER_SIGNATURE, 6, &[DATA_DESCRIPTOR_FLAG]);
        assert_eq!(unpacked_names(&zip), ["a.txt"]);
    }

    #[test]
    fn refuses_two_entries_with_the_same_name() {
        let mut zip = zip_of(&[("a.txt", b"first"), ("b.txt", b"second")]);
        replace_all(&mut zip, b"b.txt", b"a.txt");
        assert_eq!(reject_reason(&zip), Some("malformed-zip"));
    }

    #[test]
    fn refuses_more_content_than_the_headers_declare() {
        let mut zip = zip_of(&[("a.txt", &[b'x'; 4096])]);
        let declared = 16u32.to_le_bytes();
        patch_headers(&mut zip, LOCAL_HEADER_SIGNATURE, 22, &declared);
        patch_headers(&mut zip, CENTRAL_HEADER, 24, &declared);
        assert_eq!(reject_reason(&zip), Some("malformed-zip"));
    }

    #[test]
    fn enforces_the_entry_count_and_size_limits() {
        let names: Vec<String> = (0..=MAX_BUNDLE_FILES).map(|i| format!("{i}.txt")).collect();
        let mut entries: Vec<(&str, &[u8])> =
            names.iter().map(|n| (n.as_str(), &b""[..])).collect();
        assert_eq!(reject_reason(&zip_of(&entries)), Some("too-many-files"));
        entries.pop();
        assert_eq!(reject_reason(&zip_of(&entries)), None);

        let big = zip_of(&[("big.bin", &vec![0u8; MAX_BUNDLE_ENTRY_BYTES + 1])]);
        assert_eq!(reject_reason(&big), Some("entry-too-large"));

        let full = zip_of(&[("full.bin", &vec![0u8; MAX_BUNDLE_ENTRY_BYTES])]);
        let mut source = ZipArchive::new(Cursor::new(full)).expect("open zip");
        let mut writer = ZipWriter::new(Cursor::new(Vec::new()));
        for name in &names[..=MAX_UNCOMPRESSED_BYTES / MAX_BUNDLE_ENTRY_BYTES] {
            let entry = source.by_index_raw(0).expect("raw entry");
            writer
                .raw_copy_file_rename(entry, name.as_str())
                .expect("copy entry");
        }
        let bomb = writer.finish().expect("finish zip").into_inner();
        assert_eq!(reject_reason(&bomb), Some("zip-bomb"));
    }

    #[test]
    fn imports_a_symlink_entry_as_a_regular_file() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock")
            .as_nanos();
        let base = env::temp_dir().join(format!("lingua-bundle-link-{nanos}"));
        let target = base.join("target");
        fs::create_dir_all(&target).expect("target");
        let mut writer = ZipWriter::new(Cursor::new(Vec::new()));
        writer
            .add_symlink("link", "../outside", SimpleFileOptions::default())
            .expect("symlink");
        let zip = writer.finish().expect("finish zip").into_inner();

        let dialogs: Arc<dyn DialogBackend> = Arc::new(StubDialogs {
            save_to: None,
            pick_dir: Some(target.clone()),
        });
        let svc = BundleService::new(Arc::new(FsSandbox::new(&base.join("data"))), dialogs);
        let imported = svc
            .handle_invoke(
                "fs:importBundle",
                &[json!({ "__linguaBytes": base64_encode(&zip) })],
            )
            .unwrap()
            .unwrap();
        assert_eq!(imported["ok"], true);
        let link = target.join("link");
        assert!(fs::symlink_metadata(&link).expect("link").is_file());
        assert_eq!(fs::read_to_string(&link).expect("read link"), "../outside");
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn reads_bundles_exported_by_electron_and_by_rust() {
        let files: Vec<(String, Vec<u8>)> = SHARED_FILES
            .iter()
            .map(|(name, content)| (name.to_string(), content.to_vec()))
            .collect();
        let fresh = pack_zip_bundle(&files, Some("src/índice.ts"), Some("typescript"))
            .unwrap_or_else(|reason| panic!("{reason:?}"));
        for (label, zip) in [
            ("electron", ELECTRON_EXPORT),
            ("rust", RUST_EXPORT),
            ("fresh", &fresh),
        ] {
            let mut unpacked = unpack_zip_bundle(zip, false)
                .unwrap_or_else(|reason| panic!("{label}: {reason:?}"));
            unpacked.files.sort();
            assert_eq!(unpacked.files, files, "failed for {label}");
            assert_eq!(unpacked.entry_file.as_deref(), Some("src/índice.ts"));
        }
    }

    /// Stored entry whose extra fields can differ between its two headers.
    #[derive(Default)]
    struct RawEntry<'a> {
        name: &'a [u8],
        content: &'a [u8],
        local_extra: Vec<u8>,
        central_extra: Vec<u8>,
    }

    fn raw_entry(name: &str) -> RawEntry<'_> {
        RawEntry {
            name: name.as_bytes(),
            ..RawEntry::default()
        }
    }

    fn crc32(bytes: &[u8]) -> u32 {
        !bytes.iter().fold(!0, |crc, byte| {
            (0..8).fold(crc ^ u32::from(*byte), |crc, _| {
                (crc >> 1) ^ (0xedb8_8320 & (crc & 1).wrapping_neg())
            })
        })
    }

    fn extra_field(id: u16, content: &[u8]) -> Vec<u8> {
        let length = content.len() as u16;
        [&id.to_le_bytes(), &length.to_le_bytes(), content].concat()
    }

    fn header(signature: &[u8], version: &[u8], entry: &RawEntry, extra: &[u8]) -> Vec<u8> {
        let size = (entry.content.len() as u32).to_le_bytes();
        [
            signature,
            version,
            &[0x14, 0, 0, 0, 0, 0, 0, 0, 0x21, 0],
            &crc32(entry.content).to_le_bytes(),
            &size,
            &size,
            &(entry.name.len() as u16).to_le_bytes(),
            &(extra.len() as u16).to_le_bytes(),
        ]
        .concat()
    }

    fn local_entry(entry: &RawEntry) -> Vec<u8> {
        let mut bytes = header(LOCAL_HEADER_SIGNATURE, &[], entry, &entry.local_extra);
        bytes.extend([entry.name, &entry.local_extra, entry.content].concat());
        bytes
    }

    /// Each entry comes with the unlisted bytes that go before it.
    fn raw_zip(entries: &[(&[u8], RawEntry)], comment: &[u8]) -> Vec<u8> {
        let mut bytes = Vec::new();
        let mut central = Vec::new();
        for (gap, entry) in entries {
            bytes.extend_from_slice(gap);
            let offset = (bytes.len() as u32).to_le_bytes();
            bytes.extend(local_entry(entry));
            central.extend(header(
                CENTRAL_HEADER,
                &[0x14, 0],
                entry,
                &entry.central_extra,
            ));
            central.extend([0; 10]);
            central.extend(offset);
            central.extend([entry.name, &entry.central_extra].concat());
        }
        let count = (entries.len() as u16).to_le_bytes();
        let central_start = (bytes.len() as u32).to_le_bytes();
        let central_size = (central.len() as u32).to_le_bytes();
        bytes.extend(central);
        bytes.extend(b"PK\x05\x06\0\0\0\0");
        bytes.extend([count, count].concat());
        bytes.extend([central_size, central_start].concat());
        bytes.extend((comment.len() as u16).to_le_bytes());
        bytes.extend_from_slice(comment);
        bytes
    }

    fn raw_zip_of(names: &[&str]) -> Vec<u8> {
        let entries: Vec<(&[u8], RawEntry)> = names
            .iter()
            .map(|name| (&b""[..], raw_entry(name)))
            .collect();
        raw_zip(&entries, b"")
    }

    #[test]
    fn accepts_a_full_local_timestamp_field_with_fewer_flags() {
        for flags in [0x01, 0x03, 0x07] {
            let entry = RawEntry {
                local_extra: extra_field(0x5455, &[&[flags][..], &[0; 12]].concat()),
                central_extra: extra_field(0x5455, &[flags, 0, 0, 0, 0]),
                ..raw_entry("a.txt")
            };
            assert_eq!(unpacked_names(&raw_zip(&[(b"", entry)], b"")), ["a.txt"]);
        }
    }

    #[test]
    fn accepts_a_folder_listed_more_than_once() {
        let names = ["src/", "src/", "src/a.txt", "src/", "b.txt"];
        let zip = raw_zip_of(&names);
        assert_eq!(unpacked_names(&zip), ["src/a.txt", "b.txt"]);
        let prefixed = [b"#!/usr/bin/env python3\n", &zip[..]].concat();
        assert_eq!(unpacked_names(&prefixed), ["src/a.txt", "b.txt"]);

        // A repeat whose local header names a file would hide that file.
        let mut hiding = raw_zip_of(&["src/", "evil", "a.txt"]);
        let central = hiding
            .windows(4)
            .rposition(|window| window == b"evil")
            .expect("central name");
        hiding[central..central + 4].copy_from_slice(b"src/");
        assert_eq!(reject_reason(&hiding), Some("malformed-zip"));
    }

    #[test]
    fn refuses_paths_that_would_overwrite_each_other() {
        for (names, reason) in [
            (&["src/", "src/", "a.txt", "a.txt"][..], "malformed-zip"),
            (&["src", "src/a.txt"], "malformed-zip"),
            (&["src/a.txt", "src-b.txt", "src"], "malformed-zip"),
            (&["\u{e9}/a.txt", "e\u{301}"], "malformed-zip"),
            (&["src", "src/"], "malformed-zip"),
            (&["\u{e9}.txt", "e\u{301}.txt"], "malformed-zip"),
            (&["\u{c9}.txt", "e\u{301}.txt"], "malformed-zip"),
            (&["a.txt", "./a.txt"], "malformed-zip"),
            (
                &["lingua-bundle.json", "./Lingua-Bundle.json"],
                "malformed-zip",
            ),
        ] {
            assert_eq!(reject_reason(&raw_zip_of(names)), Some(reason), "{names:?}");
        }
        let siblings = ["src-b.txt", "src/a.txt", "src.txt"];
        assert_eq!(unpacked_names(&raw_zip_of(&siblings)), siblings);
    }

    /// Imports into a new folder that already has a `.DS_Store`, and returns
    /// the reply and everything the folder holds afterwards.
    fn import_next_to_metadata(names: &[&str]) -> (Value, Vec<String>) {
        fn list(folder: &Path, prefix: &str, found: &mut Vec<String>) {
            for entry in fs::read_dir(folder).expect("folder").flatten() {
                let name = format!("{prefix}{}", entry.file_name().to_string_lossy());
                if entry.path().is_dir() {
                    list(&entry.path(), &format!("{name}/"), found);
                }
                found.push(name);
            }
        }

        static NEXT: AtomicUsize = AtomicUsize::new(0);
        let base = env::temp_dir().join(format!(
            "lingua-bundle-new-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        let target = base.join("target");
        fs::create_dir_all(&target).expect("target");
        fs::write(target.join(".DS_Store"), "mine").expect("metadata");
        let dialogs = Arc::new(StubDialogs {
            save_to: None,
            pick_dir: Some(target.clone()),
        });
        let service = BundleService::new(Arc::new(FsSandbox::new(&base.join("data"))), dialogs);
        let bytes = json!({ "__linguaBytes": base64_encode(&raw_zip_of(names)) });
        let reply = service
            .handle_invoke("fs:importBundle", &[bytes])
            .unwrap()
            .unwrap();
        assert_eq!(
            fs::read_to_string(target.join(".DS_Store")).expect("metadata"),
            "mine"
        );
        let mut found = Vec::new();
        list(&target, "", &mut found);
        found.sort();
        let _ = fs::remove_dir_all(&base);
        (reply, found)
    }

    #[test]
    fn a_failed_import_removes_only_what_it_created() {
        let too_long = "x".repeat(300);
        let (reply, found) = import_next_to_metadata(&["src/lib/a.txt", "b.txt", &too_long]);
        assert_eq!(reply["reason"], "write-failed");
        assert_eq!(found, [".DS_Store"]);
    }

    #[test]
    fn keeps_the_metadata_files_that_the_folder_already_has() {
        let (reply, found) = import_next_to_metadata(&[".DS_Store", "a.txt"]);
        assert_eq!(reply["ok"], true);
        assert_eq!(reply["fileCount"], 1);
        assert_eq!(found, [".DS_Store", "a.txt"]);
    }

    /// Which names are the same depends on the volume, so both results are
    /// valid; losing one of the files is not.
    #[test]
    fn never_replaces_a_file_with_another_from_the_same_bundle() {
        for names in [
            &["stra\u{df}e.txt", "strasse.txt"][..],
            &["\u{fb01}le.txt", "file.txt"],
            &["LICENSE", "license/index.ts"],
            &["license/index.ts", "LICENSE"],
        ] {
            let (reply, found) = import_next_to_metadata(names);
            if reply["ok"] == true {
                assert!(names.iter().all(|name| found.iter().any(|f| f == name)));
            } else {
                assert_eq!(reply["reason"], "write-failed", "{names:?}");
                assert_eq!(found, [".DS_Store"], "{names:?}");
            }
        }
    }

    #[test]
    fn deep_paths_store_only_their_own_length() {
        let deep = "a/".repeat(32_000) + "b.txt";
        let mut seen = SeenPaths::default();
        assert!(seen.insert_file(&deep));
        seen.insert_folder("c");
        assert_eq!(
            seen.paths.iter().map(String::len).sum::<usize>(),
            deep.len() + "c/".len()
        );
        assert!(!seen.has_file_used_as_folder());
        assert!(seen.insert_file("a/a/a"));
        assert!(seen.has_file_used_as_folder());
    }

    #[test]
    fn refuses_local_headers_missing_from_the_central_directory() {
        let hidden = local_entry(&RawEntry {
            content: b"hidden",
            ..raw_entry("hidden.txt")
        });
        // Its extra field claims to run into the next entry.
        let mut overrun = hidden.clone();
        overrun[28..30].copy_from_slice(&60u16.to_le_bytes());
        for (label, zip) in [
            ("before", raw_zip(&[(&hidden, raw_entry("a.txt"))], b"")),
            (
                "between",
                raw_zip(
                    &[(b"", raw_entry("a.txt")), (&hidden, raw_entry("b.txt"))],
                    b"",
                ),
            ),
            (
                "overrun",
                raw_zip(
                    &[(b"", raw_entry("a.txt")), (&overrun, raw_entry("b.txt"))],
                    b"",
                ),
            ),
            ("comment", raw_zip(&[(b"", raw_entry("a.txt"))], &hidden)),
            (
                "comment with repeated folders",
                raw_zip(
                    &[
                        (b"", raw_entry("a/")),
                        (b"", raw_entry("a/")),
                        (b"", raw_entry("b")),
                    ],
                    &hidden,
                ),
            ),
            ("after", [raw_zip_of(&["a.txt"]), hidden.clone()].concat()),
        ] {
            assert_eq!(reject_reason(&zip), Some("malformed-zip"), "{label}");
        }
    }

    #[test]
    fn accepts_a_harmless_prefix_gap_or_comment() {
        let entries = [
            (&b"#!/usr/bin/env python3\n"[..], raw_entry("a.txt")),
            (b"padding", raw_entry("b.txt")),
        ];
        let zip = raw_zip(&entries, b"made by hand");
        assert_eq!(unpacked_names(&zip), ["a.txt", "b.txt"]);
        // Offsets counted from the start of the archive instead of the file.
        let shifted = [&b"MZ stub"[..], &raw_zip_of(&["a.txt"])].concat();
        assert_eq!(unpacked_names(&shifted), ["a.txt"]);
    }

    #[test]
    fn checks_the_unicode_path_field_against_the_name() {
        let with_unicode_path = |name: &'static [u8], path: &str| {
            let mut content = vec![1];
            content.extend(crc32(name).to_le_bytes());
            content.extend(path.as_bytes());
            let extra = extra_field(0x7075, &content);
            let entry = RawEntry {
                name,
                local_extra: extra.clone(),
                central_extra: extra,
                ..RawEntry::default()
            };
            raw_zip(&[(b"", entry)], b"")
        };
        let renamed = with_unicode_path(b"safe.txt", "evil.txt");
        assert_eq!(reject_reason(&renamed), Some("malformed-zip"));
        let same = with_unicode_path(b"safe.txt", "safe.txt");
        assert_eq!(unpacked_names(&same), ["safe.txt"]);
        // CP437 name with its Unicode spelling, as Info-ZIP writes on Windows.
        let legacy = with_unicode_path(b"caf\x82.txt", "caf\u{e9}.txt");
        assert_eq!(unpacked_names(&legacy), ["caf\u{e9}.txt"]);
    }

    #[test]
    fn drops_current_folder_segments() {
        let zip = raw_zip_of(&["./", "./src/", "./src/./a.txt", "./b.txt"]);
        assert_eq!(unpacked_names(&zip), ["src/a.txt", "b.txt"]);
        assert_eq!(
            reject_reason(&raw_zip_of(&["./.git/config"])),
            Some("path-traversal")
        );
        // Like Electron, only the exact name is the manifest.
        let manifest = raw_zip_of(&["./lingua-bundle.json"]);
        assert_eq!(unpacked_names(&manifest), ["lingua-bundle.json"]);
    }

    #[test]
    fn recognizes_the_repository_metadata_names_electron_refuses() {
        let names: Vec<String> = serde_json::from_str(include_str!(
            "../../../tests/fixtures/project-bundle/repository-metadata-paths.json"
        ))
        .expect("metadata paths");
        assert!(!names.is_empty());
        for name in &names {
            assert!(contains_repository_metadata(name), "{name:?}");
            let zip = raw_zip_of(&["safe.js", name]);
            assert!(reject_reason(&zip).is_some(), "{name:?}");
        }
        assert!(!contains_repository_metadata(".github/workflows/test.yml"));
    }

    fn shared_fixture(path: &str) -> Value {
        let folder = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../tests/fixtures/project-bundle/"
        );
        let text = fs::read_to_string(format!("{folder}{path}")).expect("shared fixture");
        serde_json::from_str(&text).expect("fixture JSON")
    }

    fn shared_names(list: &str) -> Vec<String> {
        let names: Vec<String> =
            serde_json::from_value(shared_fixture("entry-names.json")[list].clone())
                .expect("name list");
        assert!(!names.is_empty());
        names
    }

    #[test]
    fn applies_the_windows_name_rules_only_to_a_windows_target() {
        for (list, off_windows, on_windows) in [
            ("refused", false, false),
            ("refusedOnWindows", true, false),
            ("accepted", true, true),
        ] {
            for name in shared_names(list) {
                for (windows_target, accepted) in [(false, off_windows), (true, on_windows)] {
                    let unpacked = unpack_zip_bundle(&raw_zip_of(&[&name]), windows_target);
                    let expected = if accepted {
                        Ok(vec![name.clone()])
                    } else {
                        Err("path-traversal")
                    };
                    let names = unpacked
                        .map(|bundle| bundle.files.into_iter().map(|(name, _)| name).collect())
                        .map_err(BundleReason::as_str);
                    assert_eq!(names, expected, "{name:?} on Windows: {windows_target}");
                }
            }
        }
    }

    #[test]
    fn exports_only_names_that_it_can_import() {
        let pack = |name: String| pack_zip_bundle(&[(name, b"x".to_vec())], None, None);
        for list in ["refusedOnWindows", "accepted"] {
            for name in shared_names(list) {
                let zip = pack(name.clone()).unwrap_or_else(|reason| panic!("{reason:?}: {name}"));
                assert_eq!(unpacked_names(&zip), [name]);
            }
        }
        for name in shared_names("refused") {
            assert_eq!(
                pack(name.clone()).err(),
                Some(BundleReason::WriteFailed),
                "{name}"
            );
        }
    }

    #[test]
    fn returns_only_reasons_the_renderer_can_explain() {
        let source = include_str!("../../../src/shared/projectBundle.ts");
        let (_, list) = source
            .split_once("export const BUNDLE_REJECT_REASONS = [")
            .expect("shared list");
        let (list, _) = list.split_once(']').expect("end of the shared list");
        let shared: Vec<&str> = list.split('\'').skip(1).step_by(2).collect();
        // The renderer handles these outcomes by name; they do not reject an archive.
        let outcomes = ["non-empty-dir", "read-failed", "write-failed"];
        let runtime = include_str!("../../../src/renderer/hooks/projectBundleRuntime.ts");
        for outcome in outcomes {
            assert!(runtime.contains(&format!("'{outcome}'")), "{outcome}");
        }
        for reason in BundleReason::ALL {
            let reason = reason.as_str();
            assert!(
                shared.contains(&reason) || outcomes.contains(&reason),
                "{reason} has no text in the renderer"
            );
        }
    }

    #[test]
    fn reads_the_shared_archives_like_electron() {
        let expected = shared_fixture("archives/expected.json");
        for (archive, expected) in expected.as_object().expect("archives") {
            let zip = fs::read(format!(
                "{}/../../tests/fixtures/project-bundle/archives/{archive}",
                env!("CARGO_MANIFEST_DIR")
            ))
            .expect("archive");
            let actual = match unpack_zip_bundle(&zip, false) {
                Ok(bundle) => {
                    let sizes: serde_json::Map<String, Value> = bundle
                        .files
                        .into_iter()
                        .map(|(name, content)| (name, json!(content.len())))
                        .collect();
                    json!({ "files": sizes })
                }
                Err(reason) => json!({ "reason": reason.as_str() }),
            };
            assert_eq!(&actual, expected, "{archive}");
        }
    }
}
