use std::borrow::Cow;
use std::collections::{HashMap, HashSet};
use std::env;
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::sync::Mutex;

use serde_json::{Value, json};

use crate::ipc::generate_uuid_v4;

const FILESYSTEM_APPROVALS_FILENAME: &str = "filesystem-approvals.json";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BlockedPathFamily {
    System,
    Credentials,
    AppData,
    BrowserProfile,
    LinguaData,
}

impl BlockedPathFamily {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::System => "system",
            Self::Credentials => "credentials",
            Self::AppData => "app-data",
            Self::BrowserProfile => "browser-profile",
            Self::LinguaData => "lingua-data",
        }
    }
}

#[derive(Debug, Clone)]
struct BlockedPathEntry {
    family: BlockedPathFamily,
    path: PathBuf,
}

pub(crate) fn user_home_dir() -> PathBuf {
    #[cfg(target_os = "windows")]
    {
        if let Some(profile) = env::var_os("USERPROFILE") {
            return PathBuf::from(profile);
        }
    }
    if let Some(home) = env::var_os("HOME") {
        return PathBuf::from(home);
    }
    PathBuf::from("/")
}

fn static_blocked_paths() -> Vec<BlockedPathEntry> {
    let home = user_home_dir();
    vec![
        // macOS / Linux system paths
        BlockedPathEntry {
            family: BlockedPathFamily::System,
            path: PathBuf::from("/etc"),
        },
        BlockedPathEntry {
            family: BlockedPathFamily::System,
            path: PathBuf::from("/System"),
        },
        BlockedPathEntry {
            family: BlockedPathFamily::System,
            path: PathBuf::from("/private"),
        },
        BlockedPathEntry {
            family: BlockedPathFamily::System,
            path: PathBuf::from("/usr"),
        },
        BlockedPathEntry {
            family: BlockedPathFamily::System,
            path: PathBuf::from("/bin"),
        },
        BlockedPathEntry {
            family: BlockedPathFamily::System,
            path: PathBuf::from("/sbin"),
        },
        BlockedPathEntry {
            family: BlockedPathFamily::System,
            path: PathBuf::from("/lib"),
        },
        BlockedPathEntry {
            family: BlockedPathFamily::System,
            path: PathBuf::from("/lib64"),
        },
        BlockedPathEntry {
            family: BlockedPathFamily::System,
            path: PathBuf::from("/boot"),
        },
        BlockedPathEntry {
            family: BlockedPathFamily::System,
            path: PathBuf::from("/dev"),
        },
        BlockedPathEntry {
            family: BlockedPathFamily::System,
            path: PathBuf::from("/proc"),
        },
        BlockedPathEntry {
            family: BlockedPathFamily::System,
            path: PathBuf::from("/sys"),
        },
        // Windows system paths
        BlockedPathEntry {
            family: BlockedPathFamily::System,
            path: PathBuf::from(r"C:\Windows"),
        },
        BlockedPathEntry {
            family: BlockedPathFamily::System,
            path: PathBuf::from(r"C:\Program Files"),
        },
        BlockedPathEntry {
            family: BlockedPathFamily::System,
            path: PathBuf::from(r"C:\Program Files (x86)"),
        },
        // Credentials / key material
        BlockedPathEntry {
            family: BlockedPathFamily::Credentials,
            path: home.join(".ssh"),
        },
        BlockedPathEntry {
            family: BlockedPathFamily::Credentials,
            path: home.join(".gnupg"),
        },
        BlockedPathEntry {
            family: BlockedPathFamily::Credentials,
            path: home.join(".aws"),
        },
        BlockedPathEntry {
            family: BlockedPathFamily::Credentials,
            path: home.join(".kube"),
        },
        BlockedPathEntry {
            family: BlockedPathFamily::Credentials,
            path: home.join("Library").join("Keychains"),
        },
        // Application data roots
        BlockedPathEntry {
            family: BlockedPathFamily::AppData,
            path: home.join("Library").join("Application Support"),
        },
        BlockedPathEntry {
            family: BlockedPathFamily::AppData,
            path: home.join("Library").join("Safari"),
        },
        BlockedPathEntry {
            family: BlockedPathFamily::AppData,
            path: home.join("Library").join("Containers"),
        },
        BlockedPathEntry {
            family: BlockedPathFamily::AppData,
            path: home.join("AppData").join("Roaming"),
        },
        // Browser profiles
        BlockedPathEntry {
            family: BlockedPathFamily::BrowserProfile,
            path: home
                .join("AppData")
                .join("Local")
                .join("Google")
                .join("Chrome"),
        },
        BlockedPathEntry {
            family: BlockedPathFamily::BrowserProfile,
            path: home.join("AppData").join("Local").join("Chromium"),
        },
        BlockedPathEntry {
            family: BlockedPathFamily::BrowserProfile,
            path: home
                .join("AppData")
                .join("Local")
                .join("Microsoft")
                .join("Edge"),
        },
        BlockedPathEntry {
            family: BlockedPathFamily::BrowserProfile,
            path: home.join("AppData").join("Local").join("BraveSoftware"),
        },
        BlockedPathEntry {
            family: BlockedPathFamily::BrowserProfile,
            path: home.join(".config").join("google-chrome"),
        },
        BlockedPathEntry {
            family: BlockedPathFamily::BrowserProfile,
            path: home.join(".config").join("chromium"),
        },
        BlockedPathEntry {
            family: BlockedPathFamily::BrowserProfile,
            path: home.join(".config").join("microsoft-edge"),
        },
        BlockedPathEntry {
            family: BlockedPathFamily::BrowserProfile,
            path: home.join(".config").join("BraveSoftware"),
        },
        BlockedPathEntry {
            family: BlockedPathFamily::BrowserProfile,
            path: home.join(".mozilla"),
        },
    ]
}

fn strip_windows_device_prefix(raw: &str) -> Cow<'_, str> {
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
            return Cow::Owned(format!(r"\\{}", &rest[4..]));
        }
        Cow::Borrowed(rest)
    } else {
        Cow::Borrowed(raw)
    }
}

/// Lexically resolve and normalize a path (without touching the filesystem).
pub fn normalize_lexical_path(input: &Path) -> PathBuf {
    let raw = input.to_string_lossy();
    let stripped = if cfg!(target_os = "windows") {
        strip_windows_device_prefix(&raw)
    } else {
        Cow::Borrowed(raw.as_ref())
    };
    let candidate = Path::new(stripped.as_ref());
    let absolute = if candidate.is_absolute() {
        candidate.to_path_buf()
    } else {
        env::current_dir()
            .unwrap_or_else(|_| PathBuf::from("/"))
            .join(candidate)
    };

    let mut out = PathBuf::new();
    for component in absolute.components() {
        match component {
            Component::Prefix(p) => out.push(p.as_os_str()),
            Component::RootDir => out.push(component.as_os_str()),
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            Component::Normal(part) => out.push(part),
        }
    }
    out
}

fn canonical_compare_key(path: &Path) -> String {
    let norm = normalize_lexical_path(path);
    let text = norm.to_string_lossy();
    if cfg!(any(target_os = "windows", target_os = "macos")) {
        text.to_ascii_lowercase()
    } else {
        text.into_owned()
    }
}

pub fn is_path_within_project(file_path: &Path, project_root: &Path) -> bool {
    let file_key = canonical_compare_key(file_path);
    let root_key = canonical_compare_key(project_root);
    if file_key == root_key {
        return true;
    }
    let sep = std::path::MAIN_SEPARATOR;
    if root_key.ends_with(sep) {
        file_key.starts_with(&root_key)
    } else {
        file_key.starts_with(&format!("{root_key}{sep}"))
    }
}

/// Compare key for the denylist only. macOS and Windows open one entry under several
/// spellings, so this folds more than `is_path_within_project`, where folding too much
/// would grant access instead of refusing it.
fn blocked_compare_key(path: &Path) -> String {
    let norm = normalize_lexical_path(path);
    let text = norm.to_string_lossy();
    #[cfg(any(target_os = "windows", target_os = "macos"))]
    {
        // Upper then lower case is the full case fold: it maps U+017F and U+FB06 too.
        let folded = text.to_uppercase().to_lowercase();
        icu_normalizer::DecomposingNormalizerBorrowed::new_nfd()
            .normalize(&folded)
            .into_owned()
    }
    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    text.into_owned()
}

fn is_blocked_key_within(inner: &str, outer: &str) -> bool {
    inner.strip_prefix(outer).is_some_and(|rest| {
        rest.is_empty()
            || outer.ends_with(std::path::MAIN_SEPARATOR)
            || rest.starts_with(std::path::MAIN_SEPARATOR)
    })
}

pub fn is_safe_entry_name(name: &str) -> bool {
    let trimmed = name.trim();
    if trimmed.is_empty() || trimmed == "." || trimmed == ".." {
        return false;
    }
    if trimmed.contains('\0') || trimmed.contains('/') || trimmed.contains('\\') {
        return false;
    }
    Path::new(trimmed)
        .file_name()
        .and_then(|s| s.to_str())
        .is_some_and(|base| base == trimmed)
}

fn looks_like_absolute_path(value: &str) -> bool {
    if value.is_empty() {
        return false;
    }
    if Path::new(value).is_absolute() || value.starts_with('/') || value.starts_with('\\') {
        return true;
    }
    let bytes = value.as_bytes();
    bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':'
}

fn has_windows_device_prefix(value: &str) -> bool {
    strip_windows_device_prefix(value).len() != value.len()
}

fn contains_unsafe_segment(relative_path: &str) -> bool {
    if relative_path.is_empty() {
        return false;
    }
    if has_windows_device_prefix(relative_path) {
        return true;
    }
    relative_path
        .split(['/', '\\'])
        .filter(|segment| !segment.is_empty())
        .any(|segment| segment == ".." || !is_safe_entry_name(segment))
}

/// Resolve `path` via `fs::canonicalize`, or resolve its nearest existing ancestor
/// and re-append the non-existent tail. Fails closed (`None`) on dangling symlinks
/// or non-`NotFound` errors, mirroring `src/main/realPathOrAncestor.ts`.
pub fn real_path_or_ancestor(path: &Path) -> Option<PathBuf> {
    let norm = normalize_lexical_path(path);
    match fs::canonicalize(&norm) {
        Ok(real) => return Some(real),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            if !is_absent_entry(&norm) {
                return None;
            }
        }
        Err(_) => return None,
    }
    let mut tail: Vec<std::ffi::OsString> = Vec::new();
    let mut cursor = norm.as_path();
    while let Some(name) = cursor.file_name() {
        tail.push(name.to_os_string());
        let parent = cursor.parent()?;
        match fs::canonicalize(parent) {
            Ok(real_parent) => {
                let mut joined = real_parent;
                for part in tail.into_iter().rev() {
                    joined.push(part);
                }
                return Some(joined);
            }
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                if !is_absent_entry(parent) {
                    return None;
                }
            }
            Err(_) => return None,
        }
        cursor = parent;
    }
    None
}

fn is_absent_entry(path: &Path) -> bool {
    matches!(
        fs::symlink_metadata(path),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound
    )
}

/// Resolve the parent directory via `fs::canonicalize` while keeping the leaf name intact.
pub fn real_parent_path(path: &Path) -> Option<PathBuf> {
    let norm = normalize_lexical_path(path);
    let parent = norm.parent()?;
    let leaf = norm.file_name()?;
    let real_parent = fs::canonicalize(parent).ok()?;
    Some(real_parent.join(leaf))
}

#[derive(Debug, Clone)]
struct CapabilityEntry {
    root_path: PathBuf,
    real_root_path: Option<PathBuf>,
    allowed_relative_path: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CapabilityErrorCode {
    UnknownRoot,
    EscapesRoot,
    UnsafePath,
    BlockedPath,
}

impl CapabilityErrorCode {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::UnknownRoot => "unknown-root",
            Self::EscapesRoot => "escapes-root",
            Self::UnsafePath => "unsafe-path",
            Self::BlockedPath => "blocked-path",
        }
    }

    pub fn message(self) -> String {
        format!("Filesystem capability error: {}", self.as_str())
    }
}

#[derive(Debug, Clone)]
pub struct ResolvedCapability {
    pub absolute_path: PathBuf,
}

#[derive(Debug, Default)]
struct ApprovalsData {
    loaded: bool,
    roots: HashSet<PathBuf>,
    files: HashSet<PathBuf>,
}

/// Owns the capability sandbox registry, filesystem denylist, and persisted approvals.
pub struct FsSandbox {
    blocked_entries: Vec<BlockedPathEntry>,
    /// Compare key of each blocked entry, in the same order.
    blocked_keys: Vec<String>,
    approvals_file: PathBuf,
    registry: Mutex<HashMap<String, CapabilityEntry>>,
    approvals: Mutex<ApprovalsData>,
}

impl FsSandbox {
    pub fn new(user_data_dir: &Path) -> Self {
        let mut blocked_entries = static_blocked_paths();
        let norm_user_data = normalize_lexical_path(user_data_dir);
        blocked_entries.push(BlockedPathEntry {
            family: BlockedPathFamily::LinguaData,
            path: norm_user_data.clone(),
        });
        let blocked_keys = blocked_entries
            .iter()
            .map(|entry| blocked_compare_key(&entry.path))
            .collect();
        Self {
            blocked_entries,
            blocked_keys,
            approvals_file: norm_user_data.join(FILESYSTEM_APPROVALS_FILENAME),
            registry: Mutex::new(HashMap::new()),
            approvals: Mutex::new(ApprovalsData::default()),
        }
    }

    pub fn blocked_path_family(&self, candidate: &Path) -> Option<BlockedPathFamily> {
        let key = blocked_compare_key(candidate);
        self.current_blocked_keys()
            .find(|(_, blocked)| is_blocked_key_within(&key, blocked))
            .map(|(family, _)| family)
    }

    /// Each blocked path as named, then where it leads now: `~/.ssh` may be a link into
    /// a dotfiles repository.
    fn current_blocked_keys(&self) -> impl Iterator<Item = (BlockedPathFamily, Cow<'_, str>)> {
        let named = self
            .blocked_entries
            .iter()
            .zip(&self.blocked_keys)
            .map(|(entry, key)| (entry.family, Cow::Borrowed(key.as_str())));
        let real = self.blocked_entries.iter().filter_map(|entry| {
            let real = without_macos_temp_firmlink(&real_path_or_ancestor(&entry.path)?);
            Some((entry.family, Cow::Owned(blocked_compare_key(&real))))
        });
        named.chain(real)
    }

    /// Whether moving or deleting `real_path` would take a blocked path along with it.
    pub fn contains_blocked_path(&self, real_path: &Path) -> bool {
        let key = blocked_compare_key(&without_macos_temp_firmlink(real_path));
        self.current_blocked_keys()
            .any(|(_, blocked)| is_blocked_key_within(&blocked, &key))
    }

    pub fn is_path_blocked(&self, candidate: &Path) -> bool {
        self.blocked_path_family(candidate).is_some()
    }

    pub fn is_path_blocked_after_firmlink(&self, real_path: &Path) -> bool {
        self.is_path_blocked(&without_macos_temp_firmlink(real_path))
    }

    pub fn is_blocked_lexical_or_real(&self, absolute_path: &Path) -> bool {
        if self.is_path_blocked(absolute_path) {
            return true;
        }
        let Some(named) = real_parent_path(absolute_path) else {
            return true;
        };
        if self.is_path_blocked_after_firmlink(&named) {
            return true;
        }
        if let Some(target) = real_path_or_ancestor(absolute_path)
            && self.is_path_blocked_after_firmlink(&target)
        {
            return true;
        }
        false
    }

    pub fn mint_root(&self, absolute_root: &Path) -> (String, PathBuf) {
        let root_path = normalize_lexical_path(absolute_root);
        let root_id = generate_uuid_v4();
        let mut guard = self.registry.lock().expect("registry mutex");
        guard.insert(
            root_id.clone(),
            CapabilityEntry {
                root_path: root_path.clone(),
                real_root_path: None,
                allowed_relative_path: None,
            },
        );
        (root_id, root_path)
    }

    pub fn mint_file(&self, absolute_file: &Path) -> Option<(String, PathBuf, String)> {
        let norm_file = normalize_lexical_path(absolute_file);
        let root_path = norm_file.parent()?.to_path_buf();
        let file_name = norm_file.file_name()?.to_string_lossy().into_owned();
        let root_id = generate_uuid_v4();
        let mut guard = self.registry.lock().expect("registry mutex");
        guard.insert(
            root_id.clone(),
            CapabilityEntry {
                root_path: root_path.clone(),
                real_root_path: None,
                allowed_relative_path: Some(file_name.clone()),
            },
        );
        Some((root_id, root_path, file_name))
    }

    pub fn revoke_root(&self, root_id: &str) -> bool {
        let mut guard = self.registry.lock().expect("registry mutex");
        guard.remove(root_id).is_some()
    }

    pub fn resolve_capability_path(
        &self,
        root_id: &str,
        relative_path: &str,
    ) -> Result<ResolvedCapability, CapabilityErrorCode> {
        self.resolve_capability(root_id, relative_path, true)
    }

    /// Whether a real path that is about to be written stays inside the root and off the denylist.
    pub fn is_real_path_authorized(&self, root_id: &str, real_path: &Path) -> bool {
        self.resolve_capability(root_id, "", true)
            .is_ok_and(|root| is_path_within_project(real_path, &root.absolute_path))
            && !self.is_path_blocked_after_firmlink(real_path)
    }

    /// Like `resolve_capability_path`, but a link in the last segment is not followed.
    pub fn resolve_capability_entry(
        &self,
        root_id: &str,
        relative_path: &str,
    ) -> Result<ResolvedCapability, CapabilityErrorCode> {
        self.resolve_capability(root_id, relative_path, false)
    }

    fn resolve_capability(
        &self,
        root_id: &str,
        relative_path: &str,
        follow_leaf: bool,
    ) -> Result<ResolvedCapability, CapabilityErrorCode> {
        if root_id.is_empty() {
            return Err(CapabilityErrorCode::UnknownRoot);
        }

        let (root_path, real_root, allowed_rel) = {
            let mut guard = self.registry.lock().expect("registry mutex");
            let Some(entry) = guard.get_mut(root_id) else {
                return Err(CapabilityErrorCode::UnknownRoot);
            };
            if entry.real_root_path.is_none() {
                let resolved =
                    fs::canonicalize(&entry.root_path).unwrap_or_else(|_| entry.root_path.clone());
                entry.real_root_path = Some(resolved);
            }
            (
                entry.root_path.clone(),
                entry
                    .real_root_path
                    .clone()
                    .unwrap_or_else(|| entry.root_path.clone()),
                entry.allowed_relative_path.clone(),
            )
        };

        if looks_like_absolute_path(relative_path) || contains_unsafe_segment(relative_path) {
            return Err(CapabilityErrorCode::UnsafePath);
        }

        let normalized_rel = relative_path
            .replace('\\', "/")
            .trim_start_matches('/')
            .to_string();
        if let Some(allowed) = &allowed_rel
            && normalized_rel != *allowed
        {
            return Err(CapabilityErrorCode::UnsafePath);
        }

        let candidate = if normalized_rel.is_empty() {
            root_path.clone()
        } else {
            let mut joined = root_path.clone();
            for segment in normalized_rel.split('/').filter(|s| !s.is_empty()) {
                joined.push(segment);
            }
            normalize_lexical_path(&joined)
        };

        if !is_path_within_project(&candidate, &root_path) {
            return Err(CapabilityErrorCode::EscapesRoot);
        }
        if self.is_path_blocked(&candidate) {
            return Err(CapabilityErrorCode::BlockedPath);
        }

        // Resolve symlinks to defeat symlink-escape and dangling-symlink attacks.
        let leaf_is_link = !follow_leaf
            && candidate != root_path
            && fs::symlink_metadata(&candidate).is_ok_and(|meta| meta.is_symlink());
        let real_candidate = match candidate.parent().filter(|_| leaf_is_link) {
            Some(parent) => {
                let real_parent = resolve_real_candidate(&root_path, &real_root, parent)?;
                let name = stored_link_name(&candidate).ok_or(CapabilityErrorCode::EscapesRoot)?;
                real_parent.join(name)
            }
            None => resolve_real_candidate(&root_path, &real_root, &candidate)?,
        };
        if !is_path_within_project(&real_candidate, &real_root) {
            return Err(CapabilityErrorCode::EscapesRoot);
        }
        if self.is_path_blocked_after_firmlink(&real_candidate) {
            return Err(CapabilityErrorCode::BlockedPath);
        }

        Ok(ResolvedCapability {
            absolute_path: real_candidate,
        })
    }

    fn ensure_approvals_loaded<'a>(&self, data: &'a mut ApprovalsData) -> &'a mut ApprovalsData {
        if data.loaded {
            return data;
        }
        data.loaded = true;
        if let Ok(raw) = fs::read_to_string(&self.approvals_file) {
            if let Ok(parsed) = serde_json::from_str::<Value>(&raw)
                && parsed.get("version").and_then(Value::as_u64) == Some(1)
            {
                if let Some(roots) = parsed.get("roots").and_then(Value::as_array) {
                    for entry in roots.iter().filter_map(Value::as_str) {
                        data.roots.insert(normalize_lexical_path(Path::new(entry)));
                    }
                }
                if let Some(files) = parsed.get("files").and_then(Value::as_array) {
                    for entry in files.iter().filter_map(Value::as_str) {
                        data.files.insert(normalize_lexical_path(Path::new(entry)));
                    }
                }
            } else {
                // Preserve corrupt approvals file as backup instead of silently destroying it.
                let backup = self.approvals_file.with_extension("json.corrupt");
                let _ = fs::copy(&self.approvals_file, backup);
            }
        }
        data
    }

    fn persist_approvals(&self, data: &ApprovalsData) {
        let mut roots: Vec<String> = data
            .roots
            .iter()
            .map(|p| p.to_string_lossy().into_owned())
            .collect();
        roots.sort();
        let mut files: Vec<String> = data
            .files
            .iter()
            .map(|p| p.to_string_lossy().into_owned())
            .collect();
        files.sort();
        let payload = json!({
            "version": 1,
            "roots": roots,
            "files": files,
        });
        if let Ok(pretty) = serde_json::to_string_pretty(&payload) {
            let _ = crate::ipc::write_private_file_atomic(
                &self.approvals_file,
                format!("{pretty}\n").as_bytes(),
            );
        }
    }

    pub fn remember_approved_root(&self, absolute_path: &Path) {
        let mut guard = self.approvals.lock().expect("approvals mutex");
        let data = self.ensure_approvals_loaded(&mut guard);
        let norm = normalize_lexical_path(absolute_path);
        let key = canonical_compare_key(&norm);
        if !data.roots.iter().any(|p| canonical_compare_key(p) == key) {
            data.roots.insert(norm);
        }
        self.persist_approvals(data);
    }

    pub fn remember_approved_file(&self, absolute_path: &Path) {
        let mut guard = self.approvals.lock().expect("approvals mutex");
        let data = self.ensure_approvals_loaded(&mut guard);
        let norm = normalize_lexical_path(absolute_path);
        let key = canonical_compare_key(&norm);
        if !data.files.iter().any(|p| canonical_compare_key(p) == key) {
            data.files.insert(norm);
        }
        self.persist_approvals(data);
    }

    pub fn has_approved_root(&self, absolute_path: &Path) -> bool {
        let mut guard = self.approvals.lock().expect("approvals mutex");
        let data = self.ensure_approvals_loaded(&mut guard);
        let key = canonical_compare_key(absolute_path);
        data.roots.iter().any(|p| canonical_compare_key(p) == key)
    }

    pub fn has_approved_file(&self, absolute_path: &Path) -> bool {
        let normalized = normalize_lexical_path(absolute_path);
        let target_key = canonical_compare_key(&normalized);
        let roots_snapshot: Vec<PathBuf> = {
            let mut guard = self.approvals.lock().expect("approvals mutex");
            let data = self.ensure_approvals_loaded(&mut guard);
            if data
                .files
                .iter()
                .any(|p| canonical_compare_key(p) == target_key)
            {
                return true;
            }
            data.roots.iter().cloned().collect()
        };
        for root in roots_snapshot {
            if !is_path_within_project(&normalized, &root) {
                continue;
            }
            if real_path_stays_inside(&normalized, &root) {
                return true;
            }
        }
        false
    }

    /// True when `absolute_path` IS an approved root/file, lives INSIDE an approved root,
    /// or is an ANCESTOR of an approved root (monorepo git toplevel case).
    pub fn path_intersects_approved_scope(&self, absolute_path: &Path) -> bool {
        let normalized = normalize_lexical_path(absolute_path);
        let (roots, files) = {
            let mut guard = self.approvals.lock().expect("approvals mutex");
            let data = self.ensure_approvals_loaded(&mut guard);
            if data.roots.contains(&normalized) || data.files.contains(&normalized) {
                return true;
            }
            (
                data.roots.iter().cloned().collect::<Vec<_>>(),
                data.files.iter().cloned().collect::<Vec<_>>(),
            )
        };
        let Some(real_candidate) = real_path_or_ancestor(&normalized) else {
            return false;
        };
        matches_approved_scope(&roots, &files, &real_candidate, true)
    }

    /// Containment-only check for content-reading git operations (`git:status`, `git:diff`).
    pub fn path_inside_approved_scope(&self, absolute_path: &Path) -> bool {
        let normalized = normalize_lexical_path(absolute_path);
        let (roots, files) = {
            let mut guard = self.approvals.lock().expect("approvals mutex");
            let data = self.ensure_approvals_loaded(&mut guard);
            if data.roots.contains(&normalized) || data.files.contains(&normalized) {
                return true;
            }
            (
                data.roots.iter().cloned().collect::<Vec<_>>(),
                data.files.iter().cloned().collect::<Vec<_>>(),
            )
        };
        let Some(real_candidate) = real_parent_path(&normalized) else {
            return false;
        };
        matches_approved_scope(&roots, &files, &real_candidate, false)
    }

    pub fn real_path_inside_approved_scope(&self, absolute_path: &Path) -> bool {
        let normalized = normalize_lexical_path(absolute_path);
        let (roots, files) = {
            let mut guard = self.approvals.lock().expect("approvals mutex");
            let data = self.ensure_approvals_loaded(&mut guard);
            (
                data.roots.iter().cloned().collect::<Vec<_>>(),
                data.files.iter().cloned().collect::<Vec<_>>(),
            )
        };
        for root in roots {
            if real_path_stays_inside(&normalized, &root) {
                return true;
            }
        }
        if !files.is_empty()
            && let Ok(real_target) = fs::canonicalize(&normalized)
        {
            for file in files {
                if fs::canonicalize(&file).is_ok_and(|real_file| real_target == real_file) {
                    return true;
                }
            }
        }
        false
    }
}

/// Makes the open fail when the last path component is a symbolic link.
pub fn no_follow(opts: &mut fs::OpenOptions) {
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        // O_NOFOLLOW per platform; the crate does not depend on `libc`.
        opts.custom_flags(if cfg!(target_os = "macos") {
            0x0100
        } else if cfg!(target_arch = "aarch64") {
            0o100_000
        } else {
            0o400_000
        });
    }
    #[cfg(not(unix))]
    let _ = opts;
}

pub fn without_macos_temp_firmlink(real_path: &Path) -> PathBuf {
    #[cfg(target_os = "macos")]
    {
        for root in ["/var/folders", "/tmp"] {
            let private_root = format!("/private{root}");
            if is_path_within_project(real_path, Path::new(&private_root))
                && let Some(raw) = real_path.to_str()
                && raw.len() >= "/private".len()
                && raw[.."/private".len()].eq_ignore_ascii_case("/private")
            {
                return PathBuf::from(&raw["/private".len()..]);
            }
        }
    }
    real_path.to_path_buf()
}

fn real_path_stays_inside(file_path: &Path, root: &Path) -> bool {
    let Ok(real_file) = fs::canonicalize(file_path) else {
        return false;
    };
    let Ok(real_root) = fs::canonicalize(root) else {
        return false;
    };
    is_path_within_project(&real_file, &real_root)
}

fn matches_approved_scope(
    roots: &[PathBuf],
    files: &[PathBuf],
    real_candidate: &Path,
    allow_ancestor: bool,
) -> bool {
    for root in roots {
        if let Some(real_root) = real_path_or_ancestor(root)
            && (is_path_within_project(real_candidate, &real_root)
                || (allow_ancestor && is_path_within_project(&real_root, real_candidate)))
        {
            return true;
        }
    }
    let leaf = real_candidate
        .file_name()
        .map(|n| n.to_string_lossy().to_ascii_lowercase());
    if let Some(leaf) = leaf {
        for file in files {
            let file_leaf = file
                .file_name()
                .map(|n| n.to_string_lossy().to_ascii_lowercase());
            if file_leaf.as_deref() != Some(leaf.as_str()) {
                continue;
            }
            if let Some(real_file) = real_parent_path(file)
                && is_path_within_project(real_candidate, &real_file)
                && is_path_within_project(&real_file, real_candidate)
            {
                return true;
            }
        }
    }
    false
}

/// The name a link has on disk: a short name or a case-folded spelling opens the
/// same entry but would not match the denylist.
fn stored_link_name(link: &Path) -> Option<std::ffi::OsString> {
    let typed = link.file_name()?;
    let names: Vec<_> = fs::read_dir(link.parent()?).ok()?.flatten().collect();
    if names.iter().any(|e| e.file_name() == typed) {
        return Some(typed.to_owned());
    }
    let entries = names.into_iter();
    #[cfg(unix)]
    {
        use std::os::unix::fs::{DirEntryExt, MetadataExt};
        let inode = fs::symlink_metadata(link).ok()?.ino();
        entries
            .filter(|e| e.ino() == inode)
            .map(|e| e.file_name())
            .next()
    }
    #[cfg(not(unix))]
    {
        let wanted = typed.to_string_lossy().to_lowercase();
        entries
            .map(|e| e.file_name())
            .find(|name| name.to_string_lossy().to_lowercase() == wanted)
    }
}

fn resolve_real_candidate(
    root_path: &Path,
    real_root: &Path,
    candidate: &Path,
) -> Result<PathBuf, CapabilityErrorCode> {
    match fs::canonicalize(candidate) {
        Ok(real) => return Ok(real),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            // Dangling symlink: `canonicalize` returns NotFound, but `symlink_metadata` succeeds.
            if !is_absent_entry(candidate) {
                return Err(CapabilityErrorCode::EscapesRoot);
            }
        }
        Err(_) => return Err(CapabilityErrorCode::EscapesRoot),
    }

    let mut probe = candidate.parent();
    while let Some(dir) = probe {
        if !is_path_within_project(dir, root_path) {
            break;
        }
        match fs::canonicalize(dir) {
            Ok(real_probe) => {
                if let Ok(rel) = candidate.strip_prefix(dir) {
                    return Ok(real_probe.join(rel));
                }
                return Err(CapabilityErrorCode::EscapesRoot);
            }
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                if !is_absent_entry(dir) {
                    return Err(CapabilityErrorCode::EscapesRoot);
                }
            }
            Err(_) => return Err(CapabilityErrorCode::EscapesRoot),
        }
        if dir == root_path {
            break;
        }
        probe = dir.parent();
    }
    if let Ok(rel) = candidate.strip_prefix(root_path) {
        Ok(real_root.join(rel))
    } else {
        Err(CapabilityErrorCode::EscapesRoot)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn make_temp_dir(prefix: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock")
            .as_nanos();
        // Use std::env::temp_dir() directly (note on macOS /var/folders is not lexically under /private).
        let dir = env::temp_dir().join(format!("{prefix}-{nanos}"));
        fs::create_dir_all(&dir).expect("create temp dir");
        dir
    }

    #[test]
    fn classifies_denylist_families_and_blocks_user_data() {
        let user_data = make_temp_dir("lingua-fs-userdata");
        let sandbox = FsSandbox::new(&user_data);

        assert_eq!(
            sandbox.blocked_path_family(Path::new("/etc/passwd")),
            Some(BlockedPathFamily::System)
        );
        let ssh_key = user_home_dir().join(".ssh").join("id_rsa");
        assert_eq!(
            sandbox.blocked_path_family(&ssh_key),
            Some(BlockedPathFamily::Credentials)
        );
        // Sibling ~/.sshconfig is NOT blocked.
        let ssh_sibling = user_home_dir().join(".sshconfig");
        assert_eq!(sandbox.blocked_path_family(&ssh_sibling), None);

        assert_eq!(
            sandbox.blocked_path_family(&user_data.join("secrets")),
            Some(BlockedPathFamily::LinguaData)
        );

        // Windows UNC device prefix normalization must preserve `\\server\share`.
        assert_eq!(
            strip_windows_device_prefix(r"\\?\UNC\server\share\dir").as_ref(),
            r"\\server\share\dir"
        );
        assert_eq!(
            strip_windows_device_prefix(r"\\?\C:\Users\dev").as_ref(),
            r"C:\Users\dev"
        );

        #[cfg(target_os = "macos")]
        {
            assert_eq!(
                sandbox.blocked_path_family(Path::new("/ETC/passwd")),
                Some(BlockedPathFamily::System)
            );
            assert_eq!(
                sandbox.blocked_path_family(Path::new("/system/Library")),
                Some(BlockedPathFamily::System)
            );
            assert_eq!(
                sandbox.blocked_path_family(&user_home_dir().join(".SSH").join("id_rsa")),
                Some(BlockedPathFamily::Credentials)
            );
        }

        let _ = fs::remove_dir_all(&user_data);
    }

    #[cfg(unix)]
    #[test]
    fn blocks_dangling_symlink_sandbox_escape() {
        let user_data = make_temp_dir("lingua-dangling-userdata");
        let project = make_temp_dir("lingua-dangling-proj");
        let outside = make_temp_dir("lingua-dangling-outside");
        let dangling_target = outside.join("should-never-be-created.txt");
        std::os::unix::fs::symlink(&dangling_target, project.join("dangling.txt"))
            .expect("create dangling symlink");

        let sandbox = FsSandbox::new(&user_data);
        let (root_id, _) = sandbox.mint_root(&project);

        assert_eq!(
            sandbox
                .resolve_capability_path(&root_id, "dangling.txt")
                .unwrap_err(),
            CapabilityErrorCode::EscapesRoot
        );
        assert!(real_path_or_ancestor(&project.join("dangling.txt")).is_none());

        let _ = fs::remove_dir_all(&user_data);
        let _ = fs::remove_dir_all(&project);
        let _ = fs::remove_dir_all(&outside);
    }

    #[test]
    fn capability_sandbox_enforces_containment_single_file_and_symlink_escape() {
        let user_data = make_temp_dir("lingua-cap-userdata");
        let project = make_temp_dir("lingua-cap-proj");
        let outside = make_temp_dir("lingua-cap-outside");
        fs::write(project.join("hello.ts"), "export const x = 1;\n").expect("write hello");
        fs::write(outside.join("secret.txt"), "top-secret\n").expect("write outside");

        let sandbox = FsSandbox::new(&user_data);
        let (root_id, _) = sandbox.mint_root(&project);

        // Normal file & non-existent new file inside root succeed.
        assert!(
            sandbox
                .resolve_capability_path(&root_id, "hello.ts")
                .is_ok()
        );
        assert!(
            sandbox
                .resolve_capability_path(&root_id, "src/new.ts")
                .is_ok()
        );
        assert!(sandbox.resolve_capability_path(&root_id, "").is_ok());

        // Traversal, absolute path, and unknown root fail.
        assert_eq!(
            sandbox
                .resolve_capability_path(&root_id, "../outside/secret.txt")
                .unwrap_err(),
            CapabilityErrorCode::UnsafePath
        );
        assert_eq!(
            sandbox
                .resolve_capability_path(&root_id, "/etc/passwd")
                .unwrap_err(),
            CapabilityErrorCode::UnsafePath
        );
        assert_eq!(
            sandbox
                .resolve_capability_path("nope", "hello.ts")
                .unwrap_err(),
            CapabilityErrorCode::UnknownRoot
        );

        // Single-file capability blocks sibling access.
        let (file_root_id, _, rel) = sandbox
            .mint_file(&project.join("hello.ts"))
            .expect("mint file");
        assert!(sandbox.resolve_capability_path(&file_root_id, &rel).is_ok());
        assert_eq!(
            sandbox
                .resolve_capability_path(&file_root_id, "other.ts")
                .unwrap_err(),
            CapabilityErrorCode::UnsafePath
        );

        // Symlink escaping project root is blocked on realpath check.
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(outside.join("secret.txt"), project.join("escape.txt"))
                .expect("create symlink");
            assert_eq!(
                sandbox
                    .resolve_capability_path(&root_id, "escape.txt")
                    .unwrap_err(),
                CapabilityErrorCode::EscapesRoot
            );
        }

        // Revoking root invalidates it.
        assert!(sandbox.revoke_root(&root_id));
        assert_eq!(
            sandbox
                .resolve_capability_path(&root_id, "hello.ts")
                .unwrap_err(),
            CapabilityErrorCode::UnknownRoot
        );

        let _ = fs::remove_dir_all(&user_data);
        let _ = fs::remove_dir_all(&project);
        let _ = fs::remove_dir_all(&outside);
    }

    #[test]
    fn approvals_persist_and_enforce_git_scope_distinction() {
        let user_data = make_temp_dir("lingua-appr-userdata");
        let monorepo = make_temp_dir("lingua-appr-mono");
        let pkg_a = monorepo.join("packages").join("app");
        let pkg_b = monorepo.join("packages").join("other");
        fs::create_dir_all(&pkg_a).expect("pkg_a");
        fs::create_dir_all(&pkg_b).expect("pkg_b");
        fs::write(pkg_a.join("index.ts"), "").expect("a index");
        fs::write(pkg_b.join("secret.env"), "").expect("b secret");

        let sandbox = FsSandbox::new(&user_data);
        sandbox.remember_approved_root(&pkg_a);
        assert!(sandbox.has_approved_root(&pkg_a));
        assert!(sandbox.has_approved_file(&pkg_a.join("index.ts")));
        assert!(!sandbox.has_approved_file(&pkg_b.join("secret.env")));

        // Ancestor monorepo intersects scope (for git:detect / repoRoot),
        // but sibling file is NOT inside approved scope (for git:diff / git:status).
        assert!(sandbox.path_intersects_approved_scope(&monorepo));
        assert!(sandbox.path_inside_approved_scope(&pkg_a.join("index.ts")));
        assert!(!sandbox.path_inside_approved_scope(&pkg_b.join("secret.env")));

        // Fresh sandbox reloads persisted approvals from disk.
        let reloaded = FsSandbox::new(&user_data);
        assert!(reloaded.has_approved_root(&pkg_a));

        let _ = fs::remove_dir_all(&user_data);
        let _ = fs::remove_dir_all(&monorepo);
    }
}
