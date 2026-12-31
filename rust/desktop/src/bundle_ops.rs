use std::fs;
use std::io::{Cursor, Read, Write};
use std::path::Path;
use std::sync::Arc;
use std::time::SystemTime;

use serde_json::{Value, json};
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
            return Ok(json!({ "ok": false, "reason": reason }));
        }
        if files.is_empty() {
            return Ok(json!({ "ok": false, "reason": "empty" }));
        }

        let zip_bytes =
            match pack_zip_bundle(&files, entry_file.as_deref(), language_hint.as_deref()) {
                Ok(bytes) => bytes,
                Err(reason) => return Ok(json!({ "ok": false, "reason": reason })),
            };
        if zip_bytes.len() > MAX_BUNDLE_BYTES {
            return Ok(json!({ "ok": false, "reason": "too-large" }));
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
            return Ok(json!({ "ok": false, "reason": "write-failed" }));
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
            Err(reason) => return Ok(json!({ "ok": false, "reason": reason })),
        };
        if zip_bytes.is_empty() {
            return Ok(json!({ "ok": false, "reason": "empty" }));
        }
        if zip_bytes.len() > MAX_BUNDLE_BYTES {
            return Ok(json!({ "ok": false, "reason": "too-large" }));
        }

        let unpacked = match unpack_zip_bundle(&zip_bytes) {
            Ok(u) => u,
            Err(reason) => return Ok(json!({ "ok": false, "reason": reason })),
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
            Err(_) => return Ok(json!({ "ok": false, "reason": "write-failed" })),
        };
        for entry in existing.flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            if !EMPTY_DIR_IGNORE.contains(&name.as_str()) {
                return Ok(json!({ "ok": false, "reason": "non-empty-dir" }));
            }
        }

        let canonical_target = fs::canonicalize(&target_dir).unwrap_or_else(|_| target_dir.clone());
        let mut created_files: Vec<std::path::PathBuf> = Vec::new();
        for (rel_path, content) in &unpacked.files {
            let dest = canonical_target.join(rel_path);
            if !dest.starts_with(&canonical_target) {
                for f in &created_files {
                    let _ = fs::remove_file(f);
                }
                return Ok(json!({ "ok": false, "reason": "path-traversal" }));
            }
            if let Some(parent) = dest.parent()
                && fs::create_dir_all(parent).is_err()
            {
                for f in &created_files {
                    let _ = fs::remove_file(f);
                }
                return Ok(json!({ "ok": false, "reason": "write-failed" }));
            }
            if fs::write(&dest, content).is_err() {
                for f in &created_files {
                    let _ = fs::remove_file(f);
                }
                return Ok(json!({ "ok": false, "reason": "write-failed" }));
            }
            created_files.push(dest);
        }

        self.sandbox.remember_approved_root(&target_dir);
        let mut res = json!({
            "ok": true,
            "rootPath": target_dir.to_string_lossy(),
            "fileCount": unpacked.files.len(),
        });
        if let Some(entry) = unpacked.entry_file {
            res["entryFile"] = Value::String(entry);
        }
        Ok(res)
    }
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
) -> Result<(), &'static str> {
    let entries = fs::read_dir(dir).map_err(|_| "read-failed")?;
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        if should_hide(&name) {
            continue;
        }
        let Ok(ft) = entry.file_type() else {
            return Err("read-failed");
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
                return Err("too-many-files");
            }
            let meta = fs::metadata(entry.path()).map_err(|_| "read-failed")?;
            let size = meta.len() as usize;
            if size > MAX_BUNDLE_ENTRY_BYTES {
                return Err("entry-too-large");
            }
            if *total_bytes + size > MAX_UNCOMPRESSED_BYTES {
                return Err("too-large");
            }
            let file = fs::File::open(entry.path()).map_err(|_| "read-failed")?;
            let mut bytes = Vec::with_capacity(size.min(MAX_BUNDLE_ENTRY_BYTES));
            file.take((MAX_BUNDLE_ENTRY_BYTES + 1) as u64)
                .read_to_end(&mut bytes)
                .map_err(|_| "read-failed")?;
            if bytes.len() > MAX_BUNDLE_ENTRY_BYTES {
                return Err("entry-too-large");
            }
            if *total_bytes + bytes.len() > MAX_UNCOMPRESSED_BYTES {
                return Err("too-large");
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
) -> Result<Vec<u8>, &'static str> {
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
            .map_err(|_| "write-failed")?;
        writer
            .write_all(manifest.to_string().as_bytes())
            .map_err(|_| "write-failed")?;

        for (rel_path, bytes) in files {
            writer
                .start_file(rel_path, opts)
                .map_err(|_| "write-failed")?;
            writer.write_all(bytes).map_err(|_| "write-failed")?;
        }
        writer.finish().map_err(|_| "write-failed")?;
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

/// Electron reads local headers and this crate the central directory, so an
/// archive where they disagree, repeat a name or overlap is refused. `fflate`
/// can write a different time and data-descriptor bit in each header; neither
/// changes what is extracted, so both are aligned before the check.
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
    let mut aligned = ZipArchive::new(Cursor::new(bytes)).ok()?;
    aligned.validate_header_consistency().ok()?;
    Some(aligned)
}

fn unpack_zip_bundle(zip_bytes: &[u8]) -> Result<UnpackedBundle, &'static str> {
    let archive = ZipArchive::new(Cursor::new(zip_bytes)).map_err(|_| "malformed-zip")?;
    if archive.len() > MAX_ARCHIVE_ENTRIES {
        return Err("too-many-files");
    }
    let mut archive = with_consistent_headers(&archive, zip_bytes).ok_or("malformed-zip")?;
    let mut files = Vec::new();
    let mut seen_paths = std::collections::HashSet::<String>::new();
    let mut seen_dirs = std::collections::HashSet::<String>::new();
    let mut total_uncompressed = 0usize;
    let mut entry_file: Option<String> = None;

    for i in 0..archive.len() {
        let mut entry = archive.by_index(i).map_err(|_| "malformed-zip")?;
        // `name()` falls back to CP437, which would garble a broken UTF-8 name.
        if entry.flags().as_u16() & UTF8_NAME_FLAG != 0
            && std::str::from_utf8(entry.name_raw()).is_err()
        {
            return Err("malformed-zip");
        }
        let name = entry.name().map_err(|_| "malformed-zip")?.into_owned();
        let trimmed = name.trim_end_matches('/');
        if entry.is_dir() || name.ends_with('/') {
            if !trimmed.is_empty() {
                if !is_valid_bundle_entry_path(trimmed) {
                    return Err("path-traversal");
                }
                if contains_repository_metadata(trimmed) {
                    return Err("repo-metadata");
                }
            }
            continue;
        }
        if !is_valid_bundle_entry_path(&name) {
            return Err("path-traversal");
        }
        if contains_repository_metadata(&name) {
            return Err("repo-metadata");
        }
        if name != MANIFEST_ENTRY_NAME && files.len() >= MAX_BUNDLE_FILES {
            return Err("too-many-files");
        }

        let mut content = Vec::new();
        let mut chunk = [0u8; 16 * 1024];
        loop {
            let n = entry.read(&mut chunk).map_err(|_| "malformed-zip")?;
            if n == 0 {
                break;
            }
            if content.len() + n > MAX_BUNDLE_ENTRY_BYTES {
                return Err("entry-too-large");
            }
            total_uncompressed += n;
            if total_uncompressed > MAX_UNCOMPRESSED_BYTES {
                return Err("zip-bomb");
            }
            content.extend_from_slice(&chunk[..n]);
        }

        if name == MANIFEST_ENTRY_NAME {
            if let Ok(parsed) = serde_json::from_slice::<Value>(&content) {
                entry_file = parsed
                    .get("entryFile")
                    .and_then(Value::as_str)
                    .filter(|s| is_valid_bundle_entry_path(s) && !contains_repository_metadata(s))
                    .map(str::to_string);
            }
            continue;
        }

        let key = name.to_lowercase();
        if !seen_paths.insert(key.clone()) || seen_dirs.contains(&key) {
            return Err("duplicate-entry");
        }
        let mut prefix = String::new();
        let parts: Vec<&str> = key.split('/').collect();
        for dir_seg in &parts[..parts.len().saturating_sub(1)] {
            if !prefix.is_empty() {
                prefix.push('/');
            }
            prefix.push_str(dir_seg);
            if seen_paths.contains(&prefix) {
                return Err("duplicate-entry");
            }
            seen_dirs.insert(prefix.clone());
        }

        files.push((name, content));
    }

    if files.is_empty() {
        return Err("no-files");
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
            .filter(|c| !matches!(*c, '\u{200B}'..='\u{200F}' | '\u{202A}'..='\u{202E}' | '\u{2066}'..='\u{2069}' | '\u{FEFF}'))
            .collect();
        let trimmed = stripped.trim_end_matches(['.', ' ']);
        let before_ads = trimmed.split(':').next().unwrap_or(trimmed);
        let lower = before_ads.to_ascii_lowercase();
        if lower == ".git" || lower == ".hg" || lower == ".svn" || lower.starts_with("git~") {
            return true;
        }
    }
    false
}

fn is_windows_reserved_device_name(segment: &str) -> bool {
    let base = segment.split('.').next().unwrap_or(segment);
    let upper = base.to_ascii_uppercase();
    matches!(
        upper.as_str(),
        "CON"
            | "PRN"
            | "AUX"
            | "NUL"
            | "COM1"
            | "COM2"
            | "COM3"
            | "COM4"
            | "COM5"
            | "COM6"
            | "COM7"
            | "COM8"
            | "COM9"
            | "LPT1"
            | "LPT2"
            | "LPT3"
            | "LPT4"
            | "LPT5"
            | "LPT6"
            | "LPT7"
            | "LPT8"
            | "LPT9"
    )
}

fn is_valid_bundle_entry_path(raw: &str) -> bool {
    if raw.is_empty()
        || raw.starts_with('/')
        || raw.contains('\\')
        || raw.contains('\0')
        || raw.contains(':')
    {
        return false;
    }
    raw.split('/').all(|seg| {
        !seg.is_empty()
            && seg != "."
            && seg != ".."
            && !seg.ends_with('.')
            && !seg.ends_with(' ')
            && !is_windows_reserved_device_name(seg)
    })
}

fn decode_wire_bytes(val: Option<&Value>) -> Result<Vec<u8>, &'static str> {
    let Some(v) = val else {
        return Err("empty");
    };
    if let Some(b64) = v.get("__linguaBytes").and_then(Value::as_str) {
        let max_b64_len = (MAX_BUNDLE_BYTES + 1) * 4 / 3 + 32;
        if b64.len() > max_b64_len {
            return Err("too-large");
        }
        return decode_base64(b64).ok_or("malformed-zip");
    }
    if let Some(arr) = v.as_array() {
        if arr.len() > MAX_BUNDLE_BYTES {
            return Err("too-large");
        }
        let mut out = Vec::with_capacity(arr.len());
        for item in arr {
            let Some(byte) = item.as_u64() else {
                return Err("malformed-zip");
            };
            if byte > 255 {
                return Err("malformed-zip");
            }
            out.push(byte as u8);
        }
        return Ok(out);
    }
    Err("empty")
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
    use std::path::PathBuf;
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

        // Repository metadata (.git / git~1 / .GIT/), Windows ADS, and case-insensitive duplicates are blocked.
        for (entry_name, expected_reason) in [
            (".git/config", "repo-metadata"),
            (".GIT/hooks/pre-commit", "repo-metadata"),
            ("git~1/config", "repo-metadata"),
            ("sub/file.txt:ads", "path-traversal"),
            ("CON.txt", "path-traversal"),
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
        assert_eq!(dup_res, json!({ "ok": false, "reason": "duplicate-entry" }));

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
    const LOCAL_HEADER: &[u8] = b"PK\x03\x04";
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
        unpack_zip_bundle(zip).err()
    }

    fn unpacked_names(zip: &[u8]) -> Vec<String> {
        let unpacked = unpack_zip_bundle(zip).unwrap_or_else(|reason| panic!("{reason}"));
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
        patch_headers(&mut utf8, LOCAL_HEADER, 6, &[0, 0]);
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
            "src/./a.txt",
            "a\0.txt",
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
            patch_headers(&mut zip, LOCAL_HEADER, offset, bytes);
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
        patch_headers(&mut zip, LOCAL_HEADER, 10, &[1, 0, 0x21, 0x5d]);
        assert_eq!(unpacked_names(&zip), ["a.txt"]);
        patch_headers(&mut zip, LOCAL_HEADER, 6, &[DATA_DESCRIPTOR_FLAG]);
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
        patch_headers(&mut zip, LOCAL_HEADER, 22, &declared);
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
            .unwrap_or_else(|reason| panic!("{reason}"));
        for (label, zip) in [
            ("electron", ELECTRON_EXPORT),
            ("rust", RUST_EXPORT),
            ("fresh", &fresh),
        ] {
            let mut unpacked =
                unpack_zip_bundle(zip).unwrap_or_else(|reason| panic!("{label}: {reason}"));
            unpacked.files.sort();
            assert_eq!(unpacked.files, files, "failed for {label}");
            assert_eq!(unpacked.entry_file.as_deref(), Some("src/índice.ts"));
        }
    }
}
