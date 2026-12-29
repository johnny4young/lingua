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
        if let Some(family) = self.sandbox.blocked_path_family(&target_path) {
            return Err(format!(
                "Access denied: cannot save to protected {} path",
                family.as_str()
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
        let Some(zip_bytes) = decode_wire_bytes(args.first()) else {
            return Ok(json!({ "ok": false, "reason": "empty" }));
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
        if let Some(family) = self.sandbox.blocked_path_family(&target_dir) {
            return Err(format!(
                "Access denied: cannot import into protected {} path",
                family.as_str()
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

        for (rel_path, content) in &unpacked.files {
            let dest = target_dir.join(rel_path);
            if let Some(parent) = dest.parent()
                && fs::create_dir_all(parent).is_err()
            {
                return Ok(json!({ "ok": false, "reason": "write-failed" }));
            }
            if fs::write(&dest, content).is_err() {
                return Ok(json!({ "ok": false, "reason": "write-failed" }));
            }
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
            let bytes = fs::read(entry.path()).map_err(|_| "read-failed")?;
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

fn unpack_zip_bundle(zip_bytes: &[u8]) -> Result<UnpackedBundle, &'static str> {
    let mut archive = ZipArchive::new(Cursor::new(zip_bytes)).map_err(|_| "malformed-zip")?;
    let mut files = Vec::new();
    let mut total_uncompressed = 0usize;
    let mut entry_file: Option<String> = None;

    for i in 0..archive.len() {
        let mut entry = archive.by_index(i).map_err(|_| "malformed-zip")?;
        let name = entry.name().to_string();
        if entry.is_dir() || name.ends_with('/') {
            continue;
        }
        if !is_valid_bundle_entry_path(&name) {
            return Err("path-traversal");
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
                    .filter(|s| is_valid_bundle_entry_path(s))
                    .map(str::to_string);
            }
            continue;
        }

        if files.len() >= MAX_BUNDLE_FILES {
            return Err("too-many-files");
        }
        files.push((name, content));
    }

    if files.is_empty() {
        return Err("no-files");
    }
    Ok(UnpackedBundle { files, entry_file })
}

fn is_valid_bundle_entry_path(raw: &str) -> bool {
    if raw.is_empty() || raw.starts_with('/') || raw.contains('\\') || raw.contains('\0') {
        return false;
    }
    let bytes = raw.as_bytes();
    if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
        return false;
    }
    raw.split('/')
        .all(|seg| !seg.is_empty() && seg != "." && seg != "..")
}

fn decode_wire_bytes(val: Option<&Value>) -> Option<Vec<u8>> {
    let v = val?;
    if let Some(b64) = v.get("__linguaBytes").and_then(Value::as_str) {
        return decode_base64(b64);
    }
    if let Some(arr) = v.as_array() {
        let mut out = Vec::with_capacity(arr.len());
        for item in arr {
            let byte = item.as_u64()?;
            if byte > 255 {
                return None;
            }
            out.push(byte as u8);
        }
        return Some(out);
    }
    None
}

fn decode_base64(input: &str) -> Option<Vec<u8>> {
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
            b'+' | b'-' => 62,
            b'/' | b'_' => 63,
            b'\n' | b'\r' | b' ' | b'\t' => continue,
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
        fn confirm_delete(&self, _name: &str, _is_directory: bool) -> bool {
            false
        }
        fn confirm_three_way(&self, _title: &str, _message: &str, _detail: &str) -> i32 {
            2
        }
        fn confirm_yes_no(&self, _title: &str, _message: &str) -> i32 {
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

        let _ = fs::remove_file(&zip_file);
        let _ = fs::remove_dir_all(&user_data);
        let _ = fs::remove_dir_all(&src_proj);
        let _ = fs::remove_dir_all(&dst_proj);
    }
}
