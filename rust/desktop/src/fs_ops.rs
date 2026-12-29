use std::cell::OnceCell;
use std::collections::HashMap;
use std::fs::{self, OpenOptions};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
#[cfg(any(target_os = "macos", target_os = "windows"))]
use std::process::Command;
use std::sync::{Arc, Mutex, mpsc};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use fancy_regex::{
    Captures as FancyCaptures, Regex as FancyRegex, RegexBuilder as FancyRegexBuilder, RegexInput,
};
use notify::event::ModifyKind;
use notify::{Event, EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use crate::fs_permissions::{CapabilityErrorCode, FsSandbox, is_safe_entry_name};
use crate::ipc::generate_uuid_v4;

/// How long the events of a move may take to arrive.
const OWN_MOVE_LIFETIME: Duration = Duration::from_secs(5);
const MAX_INDEXED_FILES: usize = 20_000;
const MAX_DOCUMENT_BYTES: usize = 16 * 1024 * 1024;
const MAX_READ_BYTES: usize = 64 * 1024 * 1024;
const MAX_QUERY_BYTES: usize = 65_536;
const MAX_LANGUAGE_BYTES: usize = 64;
const MAX_REPLACEMENT_BYTES: usize = 1_000_000;
const MAX_PREVIEW_REPLACEMENT_BYTES: usize = 4 * 1024;
const MAX_PROJECT_REPLACE_MATCHES: usize = 5_000;
const MAX_REGEX_TIMEOUTS: usize = 3;
/// Backtracks allowed to one start position at first; each later step allows four times more.
const REGEX_FIRST_BACKTRACK_LIMIT: usize = 1_000;
const REGEX_BACKTRACK_STEPS: usize = 8;
const REGEX_MAX_PROG_SIZE: usize = 10_000;
const REGEX_DELEGATE_SIZE_LIMIT: usize = 10 * 1024 * 1024;
const REGEX_DELEGATE_DFA_SIZE_LIMIT: usize = 2 * 1024 * 1024;
const REGEX_FILE_BUDGET: Duration = Duration::from_secs(2);
const PREVIEW_MAX_CHARS: usize = 200;

const OPENABLE_FILE_EXTENSIONS: &[&str] = &[
    "linguanb", "js", "jsx", "mjs", "cjs", "ts", "tsx", "go", "py", "rs", "lua", "txt", "md",
    "json", "csv", "css", "scss", "html", "htm", "xml", "env", "ini", "cfg", "conf", "yaml", "yml",
    "toml", "sh",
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

pub type PushSender = Arc<dyn Fn(&str, Value) + Send + Sync>;
pub type MainThreadDispatcher = Arc<dyn Fn(Box<dyn FnOnce() + Send>) + Send + Sync>;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ConfirmDialogCopy {
    pub title: String,
    pub message: String,
    pub detail: String,
    pub confirm_label: String,
    pub cancel_label: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ThreeWayDialogCopy {
    pub title: String,
    pub message: String,
    pub detail: String,
    pub primary_label: String,
    pub secondary_label: String,
    pub cancel_label: String,
}

pub trait DialogBackend: Send + Sync {
    fn pick_directory(&self) -> Option<PathBuf>;
    fn pick_file(&self) -> Option<PathBuf>;
    fn pick_executable(&self) -> Option<PathBuf> {
        self.pick_file()
    }
    fn save_file(&self, default_name: &str, default_dir: Option<&Path>) -> Option<PathBuf>;
    fn confirm_delete(&self, copy: &ConfirmDialogCopy) -> bool;
    fn confirm_three_way(&self, copy: &ThreeWayDialogCopy) -> i32;
    fn confirm_yes_no(&self, copy: &ConfirmDialogCopy) -> i32;
}

pub struct NativeDialogBackend {
    dispatch_main: Option<MainThreadDispatcher>,
}

impl NativeDialogBackend {
    pub fn new(dispatch_main: Option<MainThreadDispatcher>) -> Self {
        Self { dispatch_main }
    }

    fn run_on_ui<T: Send + 'static>(&self, f: impl FnOnce() -> T + Send + 'static) -> Option<T> {
        if let Some(dispatcher) = &self.dispatch_main {
            let (tx, rx) = mpsc::sync_channel(1);
            dispatcher(Box::new(move || {
                let _ = tx.send(f());
            }));
            rx.recv().ok()
        } else {
            Some(f())
        }
    }
}

/// rfd reports the pressed custom button by its label, and a dismissed or failed dialog as Cancel.
fn is_confirmed(result: &rfd::MessageDialogResult, confirm_label: &str) -> bool {
    match result {
        rfd::MessageDialogResult::Ok | rfd::MessageDialogResult::Yes => true,
        rfd::MessageDialogResult::Custom(label) => label == confirm_label,
        _ => false,
    }
}

/// 0 for the primary button, 1 for the secondary one, and 2 for anything else.
fn three_way_choice(
    result: &rfd::MessageDialogResult,
    primary_label: &str,
    secondary_label: &str,
) -> i32 {
    match result {
        rfd::MessageDialogResult::Yes => 0,
        rfd::MessageDialogResult::No => 1,
        rfd::MessageDialogResult::Custom(label) if label == primary_label => 0,
        rfd::MessageDialogResult::Custom(label) if label == secondary_label => 1,
        _ => 2,
    }
}

struct SilentPageCopy {
    title: &'static str,
    message: &'static str,
    keep: &'static str,
    close: &'static str,
    cancel: &'static str,
}

const SILENT_PAGE_EN: SilentPageCopy = SilentPageCopy {
    title: "Lingua is not responding",
    message: "Keep Lingua open? If you close it now, you lose unsaved changes.",
    keep: "Keep open",
    close: "Close without saving",
    cancel: "Cancel",
};

const SILENT_PAGE_ES: SilentPageCopy = SilentPageCopy {
    title: "Lingua no responde",
    message: "¿Quieres mantener Lingua abierto? Si lo cierras ahora, pierdes los cambios sin guardar.",
    keep: "Mantener abierto",
    close: "Cerrar sin guardar",
    cancel: "Cancelar",
};

fn silent_page_copy(language: &str) -> &'static SilentPageCopy {
    if language.to_ascii_lowercase().starts_with("es") {
        &SILENT_PAGE_ES
    } else {
        &SILENT_PAGE_EN
    }
}

/// Only the button that closes counts: a dismissed or failed dialog reports Cancel.
fn chose_to_close(result: &rfd::MessageDialogResult, copy: &SilentPageCopy) -> bool {
    match result {
        rfd::MessageDialogResult::No => true,
        rfd::MessageDialogResult::Custom(label) => label == copy.close,
        _ => false,
    }
}

/// Ask whether to close a window whose page does not answer. The first button, which is
/// the default, keeps it open. `None` means that no dialog can be shown: rfd reports a
/// missing `zenity` as a dismissed dialog.
pub fn confirm_close_silent_page(language: &str) -> Option<bool> {
    if cfg!(target_os = "linux") && !is_on_path("zenity") {
        return None;
    }
    let copy = silent_page_copy(language);
    let result = rfd::MessageDialog::new()
        .set_level(rfd::MessageLevel::Warning)
        .set_title(copy.title)
        .set_description(copy.message)
        .set_buttons(rfd::MessageButtons::YesNoCancelCustom(
            copy.keep.to_string(),
            copy.close.to_string(),
            copy.cancel.to_string(),
        ))
        .show();
    Some(chose_to_close(&result, copy))
}

fn is_on_path(program: &str) -> bool {
    let path = std::env::var_os("PATH").unwrap_or_default();
    std::env::split_paths(&path).any(|dir| dir.join(program).is_file())
}

impl DialogBackend for NativeDialogBackend {
    fn pick_directory(&self) -> Option<PathBuf> {
        self.run_on_ui(|| rfd::FileDialog::new().pick_folder())
            .flatten()
    }

    fn pick_file(&self) -> Option<PathBuf> {
        self.run_on_ui(|| {
            rfd::FileDialog::new()
                .add_filter("Code and text files", OPENABLE_FILE_EXTENSIONS)
                .pick_file()
        })
        .flatten()
    }

    fn pick_executable(&self) -> Option<PathBuf> {
        self.run_on_ui(|| rfd::FileDialog::new().pick_file())
            .flatten()
    }

    fn save_file(&self, default_name: &str, default_dir: Option<&Path>) -> Option<PathBuf> {
        let name = default_name.to_string();
        let dir = default_dir.map(Path::to_path_buf);
        self.run_on_ui(move || {
            let mut dialog = rfd::FileDialog::new().set_file_name(&name);
            if let Some(d) = dir {
                dialog = dialog.set_directory(d);
            }
            dialog.save_file()
        })
        .flatten()
    }

    fn confirm_delete(&self, copy: &ConfirmDialogCopy) -> bool {
        let title = copy.title.clone();
        let desc = format_dialog_description(&copy.message, &copy.detail);
        let confirm = copy.confirm_label.clone();
        let cancel = copy.cancel_label.clone();
        self.run_on_ui(move || {
            let result = rfd::MessageDialog::new()
                .set_level(rfd::MessageLevel::Warning)
                .set_title(title)
                .set_description(desc)
                .set_buttons(rfd::MessageButtons::OkCancelCustom(confirm.clone(), cancel))
                .show();
            is_confirmed(&result, &confirm)
        })
        .unwrap_or(false)
    }

    fn confirm_three_way(&self, copy: &ThreeWayDialogCopy) -> i32 {
        let title = copy.title.clone();
        let desc = format_dialog_description(&copy.message, &copy.detail);
        let primary = copy.primary_label.clone();
        let secondary = copy.secondary_label.clone();
        let cancel = copy.cancel_label.clone();
        self.run_on_ui(move || {
            let result = rfd::MessageDialog::new()
                .set_level(rfd::MessageLevel::Warning)
                .set_title(title)
                .set_description(desc)
                .set_buttons(rfd::MessageButtons::YesNoCancelCustom(
                    primary.clone(),
                    secondary.clone(),
                    cancel,
                ))
                .show();
            three_way_choice(&result, &primary, &secondary)
        })
        .unwrap_or(2)
    }

    fn confirm_yes_no(&self, copy: &ConfirmDialogCopy) -> i32 {
        let title = copy.title.clone();
        let desc = format_dialog_description(&copy.message, &copy.detail);
        let confirm = copy.confirm_label.clone();
        let cancel = copy.cancel_label.clone();
        self.run_on_ui(move || {
            let result = rfd::MessageDialog::new()
                .set_level(rfd::MessageLevel::Warning)
                .set_title(title)
                .set_description(desc)
                .set_buttons(rfd::MessageButtons::OkCancelCustom(confirm.clone(), cancel))
                .show();
            if is_confirmed(&result, &confirm) {
                0
            } else {
                1
            }
        })
        .unwrap_or(1)
    }
}

struct WatcherEntry {
    root_id: String,
    target_key: String,
    _watcher: RecommendedWatcher,
}

#[derive(Default)]
struct WatchState {
    watchers: HashMap<String, WatcherEntry>,
    by_target: HashMap<String, String>,
}

#[derive(Default)]
pub struct FsWatchRegistry {
    state: Mutex<WatchState>,
    own_moves: Arc<Mutex<HashMap<PathBuf, OwnMove>>>,
}

/// A file the app moved into place: its modification time, its size and when.
type OwnMove = (Option<SystemTime>, u64, Instant);

impl FsWatchRegistry {
    /// Move a file for the app itself. The tabs already know, so no reload is offered.
    fn move_own_file(&self, from: &Path, to: &Path) -> std::io::Result<()> {
        let stamp = fs::metadata(from)
            .ok()
            .map(|info| (info.modified().ok(), info.len(), Instant::now()));
        if let Some(stamp) = stamp {
            let mut moves = self.own_moves.lock().expect("own moves mutex");
            moves.retain(|_, (.., at)| at.elapsed() < OWN_MOVE_LIFETIME);
            moves.insert(own_move_key(to), stamp);
        }
        fs::rename(from, to)
    }

    pub fn start_watch(
        &self,
        root_id: &str,
        relative_path: &str,
        absolute_path: &Path,
        push: PushSender,
    ) -> Value {
        let target_key = format!("{root_id}\0{}", absolute_path.to_string_lossy());
        let watch_id = generate_uuid_v4();
        let root_id_owned = root_id.to_string();
        let rel_base = relative_path
            .replace('\\', "/")
            .trim_matches('/')
            .to_string();
        let watched_abs = absolute_path.to_path_buf();
        let watched_canonical =
            fs::canonicalize(absolute_path).unwrap_or_else(|_| watched_abs.clone());

        let event_root_id = root_id_owned.clone();
        let event_rel_base = rel_base.clone();
        let event_watched_abs = watched_abs.clone();
        let event_watched_canonical = watched_canonical.clone();
        let event_push = Arc::clone(&push);
        let own_moves = Arc::clone(&self.own_moves);

        let watcher_res = notify::recommended_watcher(move |res: Result<Event, notify::Error>| {
            let event = match res {
                Ok(ev) => ev,
                Err(err) => {
                    let diag =
                        build_watcher_diagnostic(&err.to_string(), &event_root_id, &event_rel_base);
                    event_push("fs:watcher-failed", diag);
                    return;
                }
            };
            let Some(event_type) = watch_event_type(&event.kind) else {
                return;
            };

            if event.paths.is_empty() {
                event_push(
                    "fs:changed",
                    json!({
                        "rootId": event_root_id,
                        "relativePath": event_rel_base,
                        "eventType": event_type,
                        "filename": Value::Null,
                    }),
                );
                return;
            }

            for changed in &event.paths {
                let rel_from_watch = changed
                    .strip_prefix(&event_watched_canonical)
                    .or_else(|_| changed.strip_prefix(&event_watched_abs))
                    .ok()
                    .map(|p| p.to_string_lossy().replace('\\', "/"));

                let Some(file_name) = rel_from_watch.filter(|s| !s.is_empty()) else {
                    continue;
                };
                let event_rel = join_relative(&event_rel_base, &file_name);
                let canonical_path = event_watched_abs.join(&file_name);
                // A file moved over another one has new content, which open tabs reload.
                // Cross-directory moves on Windows arrive as `Create` rather than `Modify(Name)`.
                let is_replaced = matches!(
                    event.kind,
                    EventKind::Modify(ModifyKind::Name(_)) | EventKind::Create(_)
                ) && changed.is_file()
                    && !is_own_move(&own_moves.lock().expect("own moves mutex"), changed);
                for event_type in is_replaced
                    .then_some("change")
                    .into_iter()
                    .chain([event_type])
                {
                    event_push(
                        "fs:changed",
                        json!({
                            "rootId": event_root_id,
                            "relativePath": event_rel,
                            "eventType": event_type,
                            "filename": file_name,
                            "canonicalPath": canonical_path.to_string_lossy(),
                        }),
                    );
                }
            }
        });

        let mut watcher = match watcher_res {
            Ok(w) => w,
            Err(err) => {
                let diag = build_watcher_diagnostic(&err.to_string(), root_id, relative_path);
                push("fs:watcher-failed", diag.clone());
                return json!({ "ok": false, "diagnostic": diag });
            }
        };

        if let Err(err) = watcher.watch(absolute_path, RecursiveMode::Recursive) {
            let diag = build_watcher_diagnostic(&err.to_string(), root_id, relative_path);
            push("fs:watcher-failed", diag.clone());
            return json!({ "ok": false, "diagnostic": diag });
        }

        let mut guard = self.state.lock().expect("watchers mutex");
        if let Some(old_id) = guard.by_target.insert(target_key.clone(), watch_id.clone()) {
            guard.watchers.remove(&old_id);
        }
        guard.watchers.insert(
            watch_id.clone(),
            WatcherEntry {
                root_id: root_id_owned,
                target_key,
                _watcher: watcher,
            },
        );
        Value::String(watch_id)
    }

    pub fn stop_watch(&self, watch_id: &str) -> bool {
        let mut guard = self.state.lock().expect("watchers mutex");
        if let Some(entry) = guard.watchers.remove(watch_id) {
            if guard
                .by_target
                .get(&entry.target_key)
                .is_some_and(|id| id == watch_id)
            {
                guard.by_target.remove(&entry.target_key);
            }
            true
        } else {
            false
        }
    }

    pub fn stop_for_root(&self, root_id: &str) -> usize {
        let mut guard = self.state.lock().expect("watchers mutex");
        let ids: Vec<String> = guard
            .watchers
            .iter()
            .filter(|(_, entry)| entry.root_id == root_id)
            .map(|(id, _)| id.clone())
            .collect();
        let mut stopped = 0;
        for id in ids {
            if let Some(entry) = guard.watchers.remove(&id) {
                if guard
                    .by_target
                    .get(&entry.target_key)
                    .is_some_and(|cur| cur == &id)
                {
                    guard.by_target.remove(&entry.target_key);
                }
                stopped += 1;
            }
        }
        stopped
    }

    pub fn stop_all(&self) {
        let mut guard = self.state.lock().expect("watchers mutex");
        guard.watchers.clear();
        guard.by_target.clear();
    }
}

fn build_watcher_diagnostic(message: &str, root_id: &str, relative_path: &str) -> Value {
    let lower = message.to_ascii_lowercase();
    let kind = if lower.contains("permission denied")
        || lower.contains("eacces")
        || lower.contains("eperm")
    {
        "permission-denied"
    } else if lower.contains("emfile")
        || lower.contains("too many open files")
        || lower.contains("enospc")
        || lower.contains("inotify")
    {
        "system-limit"
    } else if lower.contains("enoent")
        || lower.contains("no such file")
        || lower.contains("not found")
    {
        "path-not-found"
    } else {
        "unknown"
    };
    json!({
        "kind": kind,
        "rootId": root_id,
        "relativePath": relative_path,
        "errorMessage": message,
    })
}

pub struct FsService {
    pub sandbox: Arc<FsSandbox>,
    pub watchers: Arc<FsWatchRegistry>,
    pub dialogs: Arc<dyn DialogBackend>,
    pub push: PushSender,
    pub allow_reveal: bool,
    default_language: Mutex<String>,
    doc_locks: Mutex<HashMap<PathBuf, Arc<Mutex<()>>>>,
}

impl FsService {
    pub fn new(sandbox: Arc<FsSandbox>, dialogs: Arc<dyn DialogBackend>, push: PushSender) -> Self {
        Self {
            sandbox,
            watchers: Arc::new(FsWatchRegistry::default()),
            dialogs,
            push,
            allow_reveal: true,
            default_language: Mutex::new("en".to_string()),
            doc_locks: Mutex::new(HashMap::new()),
        }
    }

    pub fn set_default_language(&self, language: &str) {
        if language.is_empty() || language.len() > MAX_LANGUAGE_BYTES {
            return;
        }
        if let Ok(mut guard) = self.default_language.lock() {
            *guard = language.to_string();
        }
    }

    fn effective_language(&self, arg: Option<&Value>) -> String {
        if let Some(lang) = arg.and_then(Value::as_str).filter(|s| !s.is_empty()) {
            return lang.to_string();
        }
        self.default_language
            .lock()
            .map(|g| g.clone())
            .unwrap_or_else(|_| "en".to_string())
    }

    fn lock_for_path(&self, path: &Path) -> Arc<Mutex<()>> {
        let mut guard = self.doc_locks.lock().expect("doc_locks mutex");
        Arc::clone(
            guard
                .entry(path.to_path_buf())
                .or_insert_with(|| Arc::new(Mutex::new(()))),
        )
    }

    fn prune_lock_for_path(&self, path: &Path) {
        let mut guard = self.doc_locks.lock().expect("doc_locks mutex");
        if guard
            .get(path)
            .is_some_and(|arc| Arc::strong_count(arc) == 1)
        {
            guard.remove(path);
        }
    }

    pub fn handle_invoke(&self, channel: &str, args: &[Value]) -> Option<Result<Value, String>> {
        match channel {
            "fs:select-directory" => Some(self.select_directory()),
            "fs:select-file" => Some(self.select_file()),
            "fs:save-dialog" => Some(self.save_dialog(args)),
            "fs:classify-blocked-path" => Some(self.classify_blocked_path(args)),
            "fs:reopen-root" => Some(self.reopen_root(args)),
            "fs:reopen-file" => Some(self.reopen_file(args)),
            "fs:revoke-root" => Some(self.revoke_root(args)),
            "fs:readdir" => Some(self.readdir(args)),
            "fs:listAllFiles" => Some(self.list_all_files(args)),
            "fs:stat" => Some(self.stat(args)),
            "fs:read" => Some(self.read(args)),
            "fs:read-bytes" => Some(self.read_bytes(args)),
            "fs:write" => Some(self.write(args)),
            "fs:write-document" => Some(self.write_document(args)),
            "fs:delete" => Some(self.delete(args)),
            "fs:rename" => Some(self.rename(args)),
            "fs:mkdir" => Some(self.mkdir(args)),
            "fs:touch" => Some(self.touch(args)),
            "fs:reveal-in-finder" => Some(self.reveal_in_finder(args)),
            "fs:searchInFiles" => Some(self.search_in_files(args)),
            "fs:replaceInFiles" => Some(self.replace_in_files(args)),
            "fs:applyReplaceInFile" => Some(self.apply_replace_in_file(args)),
            "fs:watch-start" => Some(self.watch_start(args)),
            "fs:watch-stop" => Some(self.watch_stop(args)),
            "app:confirm-close" => Some(self.confirm_close(args)),
            "app:confirm-close-tab" => Some(self.confirm_close_tab(args)),
            "profile:confirm-replace" => Some(self.confirm_profile_replace(args)),
            "recovery:confirm-reset" => Some(self.confirm_recovery_reset(args)),
            _ => None,
        }
    }

    fn select_directory(&self) -> Result<Value, String> {
        let Some(chosen) = self.dialogs.pick_directory() else {
            return Ok(json!({ "canceled": true }));
        };
        if let Some(family) = self.sandbox.blocked_path_family(&chosen) {
            return Ok(json!({ "canceled": true, "blockedFamily": family.as_str() }));
        }
        let (root_id, root_path) = self.sandbox.mint_root(&chosen);
        self.sandbox.remember_approved_root(&chosen);
        Ok(json!({
            "canceled": false,
            "rootId": root_id,
            "rootPath": root_path.to_string_lossy(),
        }))
    }

    fn select_file(&self) -> Result<Value, String> {
        let Some(chosen) = self.dialogs.pick_file() else {
            return Ok(json!({ "canceled": true }));
        };
        if let Some(family) = self.sandbox.blocked_path_family(&chosen) {
            return Ok(json!({ "canceled": true, "blockedFamily": family.as_str() }));
        }
        let Some((root_id, root_path, file_rel)) = self.sandbox.mint_file(&chosen) else {
            return Ok(json!({ "canceled": true }));
        };
        let resolved = match self.sandbox.resolve_capability_path(&root_id, &file_rel) {
            Ok(r) => r,
            Err(code) => {
                self.sandbox.revoke_root(&root_id);
                return Err(code.message());
            }
        };
        let raw_bytes = match fs::read(&resolved.absolute_path) {
            Ok(bytes) => bytes,
            Err(err) => {
                self.sandbox.revoke_root(&root_id);
                return Err(err.to_string());
            }
        };
        self.sandbox.remember_approved_file(&chosen);
        let content = String::from_utf8_lossy(&raw_bytes).into_owned();
        let disk_hash = sha256_hex(&raw_bytes);
        Ok(json!({
            "canceled": false,
            "rootId": root_id,
            "rootPath": root_path.to_string_lossy(),
            "fileRelativePath": file_rel,
            "fileName": file_rel,
            "content": content,
            "diskHash": disk_hash,
        }))
    }

    fn save_dialog(&self, args: &[Value]) -> Result<Value, String> {
        let default_name = args
            .first()
            .and_then(Value::as_str)
            .ok_or_else(|| "fs:save-dialog requires defaultName".to_string())?;
        let safe_name = Path::new(default_name)
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("untitled.txt");
        let safe_dir = args
            .get(1)
            .and_then(Value::as_str)
            .map(PathBuf::from)
            .filter(|p| !self.sandbox.is_path_blocked(p));

        let Some(chosen) = self.dialogs.save_file(safe_name, safe_dir.as_deref()) else {
            return Ok(json!({ "canceled": true }));
        };
        if let Some(family) = self.sandbox.blocked_path_family(&chosen) {
            return Ok(json!({ "canceled": true, "blockedFamily": family.as_str() }));
        }
        let Some((root_id, root_path, file_rel)) = self.sandbox.mint_file(&chosen) else {
            return Ok(json!({ "canceled": true }));
        };
        self.sandbox.remember_approved_file(&chosen);
        Ok(json!({
            "canceled": false,
            "rootId": root_id,
            "rootPath": root_path.to_string_lossy(),
            "fileRelativePath": file_rel,
        }))
    }

    fn classify_blocked_path(&self, args: &[Value]) -> Result<Value, String> {
        let abs = req_str(args, 0, "fs:classify-blocked-path", "absolutePath")?;
        let family = self
            .sandbox
            .blocked_path_family(Path::new(abs))
            .map(|f| Value::String(f.as_str().to_string()))
            .unwrap_or(Value::Null);
        Ok(json!({ "family": family }))
    }

    fn reopen_root(&self, args: &[Value]) -> Result<Value, String> {
        let abs = req_str(args, 0, "fs:reopen-root", "absolutePath")?;
        let path = Path::new(abs);
        if self.sandbox.is_path_blocked(path) {
            return Ok(json!({ "ok": false, "error": "blocked" }));
        }
        if !self.sandbox.has_approved_root(path) {
            return Ok(json!({ "ok": false, "error": "not-approved" }));
        }
        let meta = match fs::metadata(path) {
            Ok(m) => m,
            Err(_) => return Ok(json!({ "ok": false, "error": "not-found" })),
        };
        if !meta.is_dir() {
            return Ok(json!({ "ok": false, "error": "not-a-directory" }));
        }
        let (root_id, root_path) = self.sandbox.mint_root(path);
        if let Err(code) = self.sandbox.resolve_capability_path(&root_id, "") {
            self.sandbox.revoke_root(&root_id);
            let error = if code == crate::fs_permissions::CapabilityErrorCode::BlockedPath {
                "blocked"
            } else {
                "not-found"
            };
            return Ok(json!({ "ok": false, "error": error }));
        }
        Ok(json!({
            "ok": true,
            "rootId": root_id,
            "rootPath": root_path.to_string_lossy(),
        }))
    }

    fn reopen_file(&self, args: &[Value]) -> Result<Value, String> {
        let abs = req_str(args, 0, "fs:reopen-file", "absolutePath")?;
        let path = Path::new(abs);
        if self.sandbox.is_path_blocked(path) {
            return Ok(json!({ "ok": false, "error": "blocked" }));
        }
        if !self.sandbox.has_approved_file(path) {
            return Ok(json!({ "ok": false, "error": "not-approved" }));
        }
        let meta = match fs::metadata(path) {
            Ok(m) => m,
            Err(_) => return Ok(json!({ "ok": false, "error": "not-found" })),
        };
        if !meta.is_file() {
            return Ok(json!({ "ok": false, "error": "not-a-file" }));
        }
        let Some((root_id, root_path, file_rel)) = self.sandbox.mint_file(path) else {
            return Ok(json!({ "ok": false, "error": "not-found" }));
        };
        if let Err(code) = self.sandbox.resolve_capability_path(&root_id, &file_rel) {
            self.sandbox.revoke_root(&root_id);
            let error = if code == crate::fs_permissions::CapabilityErrorCode::BlockedPath {
                "blocked"
            } else {
                "not-found"
            };
            return Ok(json!({ "ok": false, "error": error }));
        }
        Ok(json!({
            "ok": true,
            "rootId": root_id,
            "rootPath": root_path.to_string_lossy(),
            "fileRelativePath": file_rel,
        }))
    }

    fn revoke_root(&self, args: &[Value]) -> Result<Value, String> {
        let root_id = req_str(args, 0, "fs:revoke-root", "rootId")?;
        self.watchers.stop_for_root(root_id);
        Ok(Value::Bool(self.sandbox.revoke_root(root_id)))
    }

    fn resolve_or_err(&self, root_id: &str, relative_path: &str) -> Result<PathBuf, String> {
        self.sandbox
            .resolve_capability_path(root_id, relative_path)
            .map(|r| r.absolute_path)
            .map_err(|code| code.message())
    }

    /// Resolve an entry without following it, so delete and rename act on a link itself.
    fn resolve_entry_or_err(&self, root_id: &str, relative_path: &str) -> Result<PathBuf, String> {
        self.sandbox
            .resolve_capability_entry(root_id, relative_path)
            .map(|r| r.absolute_path)
            .map_err(|code| code.message())
    }

    fn readdir(&self, args: &[Value]) -> Result<Value, String> {
        let root_id = req_str(args, 0, "fs:readdir", "rootId")?;
        let rel = args.get(1).and_then(Value::as_str).unwrap_or("");
        let abs = self.resolve_or_err(root_id, rel)?;
        let read = fs::read_dir(&abs).map_err(|e| e.to_string())?;

        let mut items: Vec<(String, bool, String)> = Vec::new();
        for entry in read.flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            if should_hide(&name) {
                continue;
            }
            let is_dir = entry.file_type().map(|t| t.is_dir()).unwrap_or(false);
            let entry_rel = join_relative(rel, &name);
            items.push((name, is_dir, entry_rel));
        }
        items.sort_by(|a, b| {
            b.1.cmp(&a.1)
                .then_with(|| a.0.to_ascii_lowercase().cmp(&b.0.to_ascii_lowercase()))
                .then_with(|| a.0.cmp(&b.0))
        });

        let out: Vec<Value> = items
            .into_iter()
            .map(|(name, is_dir, entry_rel)| {
                json!({
                    "name": name,
                    "isDirectory": is_dir,
                    "relativePath": entry_rel,
                })
            })
            .collect();
        Ok(Value::Array(out))
    }

    fn list_all_files(&self, args: &[Value]) -> Result<Value, String> {
        let root_id = req_str(args, 0, "fs:listAllFiles", "rootId")?;
        let rel = args.get(1).and_then(Value::as_str).unwrap_or("");
        let abs = self.resolve_or_err(root_id, rel)?;

        let mut results: Vec<Value> = Vec::new();
        fn walk(dir: &Path, current_rel: &str, results: &mut Vec<Value>) {
            if results.len() >= MAX_INDEXED_FILES {
                return;
            }
            let Ok(read) = fs::read_dir(dir) else {
                return;
            };
            for entry in read.flatten() {
                if results.len() >= MAX_INDEXED_FILES {
                    return;
                }
                let name = entry.file_name().to_string_lossy().into_owned();
                if should_hide(&name) {
                    continue;
                }
                let Ok(ft) = entry.file_type() else {
                    continue;
                };
                if ft.is_symlink() {
                    continue;
                }
                let entry_rel = join_relative(current_rel, &name);
                if ft.is_dir() {
                    walk(&entry.path(), &entry_rel, results);
                } else if ft.is_file() {
                    results.push(json!({
                        "name": name,
                        "relativePath": entry_rel,
                    }));
                }
            }
        }
        walk(&abs, rel, &mut results);
        Ok(Value::Array(results))
    }

    fn stat(&self, args: &[Value]) -> Result<Value, String> {
        let root_id = req_str(args, 0, "fs:stat", "rootId")?;
        let rel = args.get(1).and_then(Value::as_str).unwrap_or("");
        let abs = self.resolve_or_err(root_id, rel)?;
        let meta = fs::metadata(&abs).map_err(|e| e.to_string())?;
        let mtime = system_time_to_iso(meta.modified().ok());
        let ctime = system_time_to_iso(meta.created().ok().or_else(|| meta.modified().ok()));
        Ok(json!({
            "size": meta.len(),
            "isDirectory": meta.is_dir(),
            "isFile": meta.is_file(),
            "mtime": mtime,
            "ctime": ctime,
        }))
    }

    fn read(&self, args: &[Value]) -> Result<Value, String> {
        let root_id = req_str(args, 0, "fs:read", "rootId")?;
        let rel = req_str(args, 1, "fs:read", "relativePath")?;
        let abs = self.resolve_or_err(root_id, rel)?;
        let meta = fs::metadata(&abs).map_err(|e| e.to_string())?;
        if meta.len() > MAX_READ_BYTES as u64 {
            return Err("File exceeds maximum readable size".to_string());
        }
        let file = fs::File::open(&abs).map_err(|e| e.to_string())?;
        let mut bytes = Vec::with_capacity((meta.len() as usize).min(MAX_READ_BYTES));
        file.take((MAX_READ_BYTES + 1) as u64)
            .read_to_end(&mut bytes)
            .map_err(|e| e.to_string())?;
        if bytes.len() > MAX_READ_BYTES {
            return Err("File exceeds maximum readable size".to_string());
        }
        let content = String::from_utf8(bytes).map_err(|e| e.to_string())?;
        Ok(Value::String(content))
    }

    fn read_bytes(&self, args: &[Value]) -> Result<Value, String> {
        let root_id = req_str(args, 0, "fs:read-bytes", "rootId")?;
        let rel = req_str(args, 1, "fs:read-bytes", "relativePath")?;
        let abs = self.resolve_or_err(root_id, rel)?;
        let meta = fs::metadata(&abs).map_err(|e| e.to_string())?;
        if meta.len() > MAX_READ_BYTES as u64 {
            return Err("File exceeds maximum readable size".to_string());
        }
        let file = fs::File::open(&abs).map_err(|e| e.to_string())?;
        let mut bytes = Vec::with_capacity((meta.len() as usize).min(MAX_READ_BYTES));
        file.take((MAX_READ_BYTES + 1) as u64)
            .read_to_end(&mut bytes)
            .map_err(|e| e.to_string())?;
        if bytes.len() > MAX_READ_BYTES {
            return Err("File exceeds maximum readable size".to_string());
        }
        Ok(json!({ "__linguaBytes": base64_encode(&bytes) }))
    }

    fn write(&self, args: &[Value]) -> Result<Value, String> {
        let root_id = req_str(args, 0, "fs:write", "rootId")?;
        let rel = req_str(args, 1, "fs:write", "relativePath")?;
        let content = req_str(args, 2, "fs:write", "content")?;
        if content.len() > MAX_READ_BYTES {
            return Err("Content exceeds maximum writable size".to_string());
        }
        let abs = self.resolve_or_err(root_id, rel)?;
        // Reject symlinks at target path even if newly created after capability check.
        if let Ok(meta) = fs::symlink_metadata(&abs)
            && meta.file_type().is_symlink()
        {
            return Err("Refusing to write through a symlink".to_string());
        }
        // `rename(2)` only checks the parent folder, so a read-only file needs its own check.
        if abs.exists() {
            OpenOptions::new()
                .write(true)
                .open(&abs)
                .map_err(|e| e.to_string())?;
        }
        let parent = abs
            .parent()
            .ok_or_else(|| "Target has no parent directory".to_string())?;
        let tmp_path = parent.join(format!(".lingua-write-{}.tmp", generate_uuid_v4()));
        #[cfg(unix)]
        let existing_mode = {
            use std::os::unix::fs::PermissionsExt;
            fs::metadata(&abs)
                .ok()
                .map(|m| m.permissions().mode() & 0o777)
        };
        let res = (|| -> Result<(), String> {
            let mut opts = OpenOptions::new();
            opts.write(true).create_new(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                if let Some(mode) = existing_mode {
                    opts.mode(mode);
                }
            }
            let mut file = opts.open(&tmp_path).map_err(|e| e.to_string())?;
            file.write_all(content.as_bytes())
                .map_err(|e| e.to_string())?;
            file.sync_all().map_err(|e| e.to_string())?;
            drop(file);
            #[cfg(unix)]
            if let Some(mode) = existing_mode {
                use std::os::unix::fs::PermissionsExt;
                fs::set_permissions(&tmp_path, fs::Permissions::from_mode(mode))
                    .map_err(|e| e.to_string())?;
            }
            let revalidated = self.resolve_or_err(root_id, rel)?;
            if revalidated != abs {
                return Err("Write destination changed.".to_string());
            }
            // Unlike document saves, this may replace a file open in another tab, which then
            // needs the change event.
            fs::rename(&tmp_path, &abs).map_err(|e| e.to_string())?;
            Ok(())
        })();
        if tmp_path.exists() {
            let _ = fs::remove_file(&tmp_path);
        }
        res?;
        Ok(Value::Bool(true))
    }

    fn write_document(&self, args: &[Value]) -> Result<Value, String> {
        let root_id = req_str(args, 0, "fs:write-document", "rootId")?;
        let rel = req_str(args, 1, "fs:write-document", "relativePath")?;
        let content = req_str(args, 2, "fs:write-document", "content")?;
        if content.len() > MAX_DOCUMENT_BYTES {
            return Err("Document exceeds maximum allowed size".to_string());
        }
        let expected_hash = parse_optional_sha256_hash(args.get(3))?;

        let abs = self.resolve_or_err(root_id, rel)?;
        let result = {
            let lock = self.lock_for_path(&abs);
            let _guard = lock.lock().expect("document write lock");

            let actual_hash = disk_hash(&abs)?;
            if actual_hash.as_deref() != expected_hash {
                return Ok(json!({
                    "status": "conflict",
                    "actualHash": actual_hash,
                }));
            }

            // On Unix `rename(2)` checks parent dir write permission, not target file writeability.
            if expected_hash.is_some() {
                OpenOptions::new()
                    .write(true)
                    .open(&abs)
                    .map_err(|e| e.to_string())?;
            }

            let parent = abs
                .parent()
                .ok_or_else(|| "Document has no parent directory".to_string())?;
            let tmp_path = parent.join(format!(".lingua-document-{}.tmp", generate_uuid_v4()));

            #[cfg(unix)]
            let existing_mode = if expected_hash.is_some() {
                use std::os::unix::fs::PermissionsExt;
                Some(
                    fs::metadata(&abs)
                        .map_err(|e| e.to_string())?
                        .permissions()
                        .mode()
                        & 0o777,
                )
            } else {
                None
            };

            let write_result = (|| -> Result<Value, String> {
                let mut opts = OpenOptions::new();
                opts.write(true).create_new(true);
                #[cfg(unix)]
                {
                    use std::os::unix::fs::OpenOptionsExt;
                    let default_mode = if abs
                        .to_string_lossy()
                        .to_ascii_lowercase()
                        .ends_with(".linguanb")
                    {
                        0o600
                    } else {
                        0o644
                    };
                    opts.mode(existing_mode.unwrap_or(default_mode));
                }
                let mut file = opts.open(&tmp_path).map_err(|e| e.to_string())?;
                file.write_all(content.as_bytes())
                    .map_err(|e| e.to_string())?;
                file.sync_all().map_err(|e| e.to_string())?;
                drop(file);

                #[cfg(unix)]
                if let Some(mode) = existing_mode {
                    use std::os::unix::fs::PermissionsExt;
                    fs::set_permissions(&tmp_path, fs::Permissions::from_mode(mode))
                        .map_err(|e| e.to_string())?;
                }

                let revalidated = self.resolve_or_err(root_id, rel)?;
                if revalidated != abs {
                    return Err("Document destination changed.".to_string());
                }
                let before_commit = disk_hash(&abs)?;
                if before_commit.as_deref() != expected_hash {
                    return Ok(json!({
                        "status": "conflict",
                        "actualHash": before_commit,
                    }));
                }
                self.watchers
                    .move_own_file(&tmp_path, &abs)
                    .map_err(|e| e.to_string())?;
                Ok(json!({
                    "status": "saved",
                    "hash": sha256_hex(content.as_bytes()),
                }))
            })();

            if tmp_path.exists() {
                let _ = fs::remove_file(&tmp_path);
            }
            write_result
        };
        self.prune_lock_for_path(&abs);
        result
    }

    fn delete(&self, args: &[Value]) -> Result<Value, String> {
        let root_id = req_str(args, 0, "fs:delete", "rootId")?;
        let rel = req_str(args, 1, "fs:delete", "relativePath")?;
        if rel.trim_matches(['/', '\\']).is_empty() {
            return Err("Cannot delete the approved project root.".to_string());
        }
        let is_directory = args.get(2).and_then(Value::as_bool).unwrap_or(false);
        let abs = self.resolve_entry_or_err(root_id, rel)?;

        if self.sandbox.contains_blocked_path(&abs) {
            return Err(CapabilityErrorCode::BlockedPath.message());
        }

        let name = abs
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_else(|| rel.to_string());
        let lang = self.effective_language(args.get(3));
        let copy = build_delete_dialog_copy(&name, is_directory, &lang);
        if !self.dialogs.confirm_delete(&copy) {
            return Ok(Value::Bool(false));
        }

        // Re-validate capability and entry kind after confirmation to prevent TOCTOU swaps.
        let confirmed_path = self.resolve_entry_or_err(root_id, rel)?;
        let confirmed_meta = fs::symlink_metadata(&confirmed_path).map_err(|e| e.to_string())?;
        if self.sandbox.contains_blocked_path(&confirmed_path) {
            return Err(CapabilityErrorCode::BlockedPath.message());
        }
        if confirmed_meta.is_dir() != is_directory {
            return Err("Delete target type changed during confirmation.".to_string());
        }
        if is_directory {
            fs::remove_dir_all(&confirmed_path).map_err(|e| e.to_string())?;
        } else {
            // Windows removes a directory link with `remove_dir`.
            #[cfg(windows)]
            let removed = {
                use std::os::windows::fs::FileTypeExt;
                if confirmed_meta.file_type().is_symlink_dir() {
                    fs::remove_dir(&confirmed_path)
                } else {
                    fs::remove_file(&confirmed_path)
                }
            };
            #[cfg(not(windows))]
            let removed = fs::remove_file(&confirmed_path);
            removed.map_err(|e| e.to_string())?;
        }
        Ok(Value::Bool(true))
    }

    fn rename(&self, args: &[Value]) -> Result<Value, String> {
        let root_id = req_str(args, 0, "fs:rename", "rootId")?;
        let old_rel = req_str(args, 1, "fs:rename", "relativeOldPath")?;
        let new_name = req_str(args, 2, "fs:rename", "newName")?;
        if !is_safe_entry_name(new_name) {
            return Err(format!("Invalid name for rename: \"{new_name}\""));
        }
        let old_rel = old_rel.trim_end_matches(['/', '\\']);
        if old_rel.trim_matches(['/', '\\']).is_empty() {
            return Err("Cannot rename the approved project root.".to_string());
        }
        let old_abs = self.resolve_entry_or_err(root_id, old_rel)?;
        let new_rel = join_relative(&dirname_relative(old_rel), new_name);
        // Validate capability and denylist for destination before building the exact target casing.
        let validated_new = self.resolve_or_err(root_id, &new_rel)?;
        let target_abs = old_abs
            .parent()
            .map(|p| p.join(new_name))
            .unwrap_or(validated_new);
        if !self.sandbox.is_real_path_authorized(root_id, &target_abs)
            || self.sandbox.contains_blocked_path(&old_abs)
            || self.sandbox.contains_blocked_path(&target_abs)
        {
            return Err(CapabilityErrorCode::BlockedPath.message());
        }

        if target_abs != old_abs && is_different_existing_entry(&old_abs, &target_abs)? {
            return Err(format!("Cannot rename: \"{new_name}\" already exists"));
        }
        self.watchers
            .move_own_file(&old_abs, &target_abs)
            .map_err(|e| e.to_string())?;
        Ok(Value::String(new_rel))
    }

    fn mkdir(&self, args: &[Value]) -> Result<Value, String> {
        let root_id = req_str(args, 0, "fs:mkdir", "rootId")?;
        let rel = req_str(args, 1, "fs:mkdir", "relativePath")?;
        let abs = self.resolve_or_err(root_id, rel)?;
        fs::create_dir_all(&abs).map_err(|e| e.to_string())?;
        Ok(Value::Bool(true))
    }

    fn touch(&self, args: &[Value]) -> Result<Value, String> {
        let root_id = req_str(args, 0, "fs:touch", "rootId")?;
        let rel = req_str(args, 1, "fs:touch", "relativePath")?;
        let abs = self.resolve_or_err(root_id, rel)?;
        match OpenOptions::new().write(true).create_new(true).open(&abs) {
            Ok(_) => Ok(Value::Bool(true)),
            Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => Ok(Value::Bool(false)),
            Err(err) => Err(err.to_string()),
        }
    }

    fn reveal_in_finder(&self, args: &[Value]) -> Result<Value, String> {
        let root_id = req_str(args, 0, "fs:reveal-in-finder", "rootId")?;
        let rel = args.get(1).and_then(Value::as_str).unwrap_or("");
        let abs = self.resolve_or_err(root_id, rel)?;
        if fs::metadata(&abs).is_err() {
            return Ok(Value::Bool(false));
        }
        if !self.allow_reveal {
            return Ok(Value::Bool(true));
        }
        Ok(Value::Bool(reveal_path_in_os(&abs)))
    }

    fn search_in_files(&self, args: &[Value]) -> Result<Value, String> {
        self.search_visible_files(args, |_| true)
    }

    /// Project search that skips files `is_visible` refuses before they count as matches.
    pub fn search_visible_files(
        &self,
        args: &[Value],
        is_visible: impl Fn(&str) -> bool,
    ) -> Result<Value, String> {
        let root_id = req_str(args, 0, "fs:searchInFiles", "rootId")?;
        let rel = args.get(1).and_then(Value::as_str).unwrap_or("");
        let query = args.get(2).and_then(Value::as_str).unwrap_or("");
        let opts = args.get(3).and_then(Value::as_object);
        let abs = self.resolve_or_err(root_id, rel)?;

        if query.is_empty() || query.len() > MAX_QUERY_BYTES {
            return Ok(json!({ "results": [] }));
        }

        let case_sensitive = opts
            .and_then(|o| o.get("caseSensitive"))
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let max_per_file = opt_usize(opts, "maxMatchesPerFile", 20, 200);
        let max_total = opt_usize(opts, "maxTotalMatches", 500, 5_000);
        let max_file_size = opt_usize(opts, "maxFileSize", 1_000_000, 1_000_000) as u64;
        let max_files = opt_usize(opts, "maxFilesScanned", 5_000, 20_000);

        let Ok(pattern) = compile_search_regex(query, false, case_sensitive) else {
            return Ok(json!({ "results": [] }));
        };

        let mut results: Vec<Value> = Vec::new();
        let mut total_matches = 0usize;
        let mut files_scanned = 0usize;
        let mut files_capped = false;

        walk_visible_files(
            &abs,
            rel,
            max_files,
            &mut files_scanned,
            &mut files_capped,
            |file_path, file_rel| {
                if !is_visible(file_rel) {
                    return true;
                }
                if total_matches >= max_total {
                    return false;
                }
                let Ok(meta) = fs::metadata(file_path) else {
                    return true;
                };
                if meta.len() > max_file_size {
                    return true;
                }
                let Ok(bytes) = fs::read(file_path) else {
                    return true;
                };
                if is_probably_binary(&bytes) {
                    return true;
                }
                let Ok(text) = std::str::from_utf8(&bytes) else {
                    return true;
                };

                let mut file_matches: Vec<Value> = Vec::new();
                for (line_idx, line) in text.split('\n').enumerate() {
                    let line = line.strip_suffix('\r').unwrap_or(line);
                    for mat_res in pattern.regex.find_iter(line) {
                        let Ok(mat) = mat_res else {
                            break;
                        };
                        if file_matches.len() >= max_per_file || total_matches >= max_total {
                            break;
                        }
                        let (preview, match_start, match_end) =
                            build_match_preview(line, mat.start(), mat.end());
                        let col = line[..mat.start()].encode_utf16().count() + 1;
                        file_matches.push(json!({
                            "line": line_idx + 1,
                            "column": col,
                            "preview": preview,
                            "matchStart": match_start,
                            "matchEnd": match_end,
                        }));
                        total_matches += 1;
                    }
                    if file_matches.len() >= max_per_file || total_matches >= max_total {
                        break;
                    }
                }

                if !file_matches.is_empty() {
                    results.push(json!({
                        "relativePath": file_rel,
                        "matches": file_matches,
                    }));
                }
                total_matches < max_total
            },
        );

        let mut response = json!({ "results": results });
        if files_capped {
            response["filesCapped"] = Value::Bool(true);
        }
        Ok(response)
    }

    fn replace_in_files(&self, args: &[Value]) -> Result<Value, String> {
        let root_id = req_str(args, 0, "fs:replaceInFiles", "rootId")?;
        let rel = args.get(1).and_then(Value::as_str).unwrap_or("");
        let query = args.get(2).and_then(Value::as_str).unwrap_or("");
        let replacement = args.get(3).and_then(Value::as_str).unwrap_or("");
        let opts = args.get(4).and_then(Value::as_object);
        let abs = self.resolve_or_err(root_id, rel)?;

        if query.is_empty() || query.len() > MAX_QUERY_BYTES {
            return Ok(Value::Array(Vec::new()));
        }

        let case_sensitive = opts
            .and_then(|o| o.get("caseSensitive"))
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let is_regex = opts
            .and_then(|o| o.get("regex"))
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let max_per_file = opt_usize(opts, "maxMatchesPerFile", 20, 200);
        let max_total = opt_usize(opts, "maxTotalMatches", 500, 5_000);
        let max_file_size = opt_usize(opts, "maxFileSize", 1_000_000, 1_000_000) as u64;
        let max_files = opt_usize(opts, "maxFilesScanned", 5_000, 20_000);

        let Ok(pattern) = compile_search_regex(query, is_regex, case_sensitive) else {
            return Ok(Value::Array(Vec::new()));
        };

        let mut results: Vec<Value> = Vec::new();
        let mut total_preview_matches = 0usize;
        let mut regex_timeouts = 0usize;
        let mut files_scanned = 0usize;
        let mut files_capped = false;

        walk_visible_files(
            &abs,
            rel,
            max_files,
            &mut files_scanned,
            &mut files_capped,
            |file_path, file_rel| {
                if total_preview_matches >= max_total || regex_timeouts >= MAX_REGEX_TIMEOUTS {
                    return false;
                }
                let Ok(meta) = fs::metadata(file_path) else {
                    return true;
                };
                if meta.len() > max_file_size {
                    return true;
                }
                let Ok(bytes) = fs::read(file_path) else {
                    return true;
                };
                if is_probably_binary(&bytes) {
                    return true;
                }
                let Ok(text) = std::str::from_utf8(&bytes) else {
                    return true;
                };

                let mut file_matches: Vec<Value> = Vec::new();
                let mut file_total_matches = 0usize;
                let mut file_timed_out = false;
                let file_deadline = Instant::now() + REGEX_FILE_BUDGET;
                'lines: for (line_idx, (line, _ending)) in
                    split_lines_with_endings(text).enumerate()
                {
                    if is_regex && Instant::now() >= file_deadline {
                        file_timed_out = true;
                        break 'lines;
                    }
                    for caps_res in pattern.captures_iter(line, file_deadline) {
                        if is_regex && Instant::now() >= file_deadline {
                            file_timed_out = true;
                            break 'lines;
                        }
                        let caps = match caps_res {
                            Ok(c) => c,
                            Err(_) => {
                                file_timed_out = true;
                                break 'lines;
                            }
                        };
                        let Some(mat) = caps.get(0) else {
                            continue;
                        };
                        file_total_matches += 1;
                        if file_total_matches > MAX_PROJECT_REPLACE_MATCHES {
                            break 'lines;
                        }
                        if file_matches.len() < max_per_file && total_preview_matches < max_total {
                            let (repl_text, _) = expand_replacement(
                                &pattern.regex,
                                &caps,
                                line,
                                replacement,
                                is_regex,
                                MAX_PREVIEW_REPLACEMENT_BYTES,
                            );
                            let (preview, match_start, match_end) =
                                build_match_preview(line, mat.start(), mat.end());
                            let replaced_line = format!(
                                "{}{}{}",
                                &line[..mat.start()],
                                repl_text,
                                &line[mat.end()..]
                            );
                            let (replaced_preview, _, _) = build_match_preview(
                                &replaced_line,
                                mat.start(),
                                mat.start() + repl_text.len(),
                            );
                            let col = line[..mat.start()].encode_utf16().count() + 1;
                            file_matches.push(json!({
                                "line": line_idx + 1,
                                "column": col,
                                "preview": preview,
                                "matchStart": match_start,
                                "matchEnd": match_end,
                                "replacement": repl_text,
                                "replacedPreview": replaced_preview,
                            }));
                            total_preview_matches += 1;
                        }
                    }
                }

                if file_timed_out {
                    regex_timeouts += 1;
                }
                if file_total_matches > 0 || file_timed_out {
                    let mut entry = json!({
                        "relativePath": file_rel,
                        "matches": file_matches,
                        "contentHash": sha256_hex(&bytes),
                        "totalMatches": file_total_matches,
                    });
                    if file_total_matches > file_matches.len() {
                        entry["truncated"] = Value::Bool(true);
                    }
                    if file_total_matches > MAX_PROJECT_REPLACE_MATCHES {
                        entry["tooManyMatches"] = Value::Bool(true);
                    }
                    if file_timed_out {
                        entry["regexTimedOut"] = Value::Bool(true);
                    }
                    results.push(entry);
                }
                total_preview_matches < max_total && regex_timeouts < MAX_REGEX_TIMEOUTS
            },
        );

        Ok(Value::Array(results))
    }

    fn apply_replace_in_file(&self, args: &[Value]) -> Result<Value, String> {
        let root_id = req_str(args, 0, "fs:applyReplaceInFile", "rootId")?;
        let rel = req_str(args, 1, "fs:applyReplaceInFile", "relativePath")?;
        let query = args.get(2).and_then(Value::as_str).unwrap_or("");
        let replacement = args.get(3).and_then(Value::as_str).unwrap_or("");
        let opts = args.get(4).and_then(Value::as_object);
        let abs = self.resolve_or_err(root_id, rel)?;

        if query.is_empty() {
            return Ok(json!({ "ok": false, "replaced": 0, "reason": "no-matches" }));
        }
        if query.len() > MAX_QUERY_BYTES {
            return Ok(json!({ "ok": false, "replaced": 0, "reason": "invalid-regex" }));
        }
        if replacement.len() > MAX_REPLACEMENT_BYTES {
            return Ok(json!({ "ok": false, "replaced": 0, "reason": "too-large" }));
        }

        let case_sensitive = opts
            .and_then(|o| o.get("caseSensitive"))
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let is_regex = opts
            .and_then(|o| o.get("regex"))
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let max_file_size = opt_usize(opts, "maxFileSize", 1_000_000, 1_000_000) as u64;
        let max_output_bytes = (max_file_size as usize).saturating_mul(2).max(2_000_000);
        let expected_hash = opts
            .and_then(|o| o.get("expectedHash"))
            .and_then(Value::as_str);

        let Ok(pattern) = compile_search_regex(query, is_regex, case_sensitive) else {
            return Ok(json!({ "ok": false, "replaced": 0, "reason": "invalid-regex" }));
        };

        let result = {
            let lock = self.lock_for_path(&abs);
            let _guard = lock.lock().expect("replace file lock");

            let meta = match fs::metadata(&abs) {
                Ok(m) if m.is_file() => m,
                _ => return Ok(json!({ "ok": false, "replaced": 0, "reason": "read-error" })),
            };
            if meta.len() > max_file_size {
                return Ok(json!({ "ok": false, "replaced": 0, "reason": "too-large" }));
            }
            let bytes = match fs::read(&abs) {
                Ok(b) => b,
                Err(_) => {
                    return Ok(json!({ "ok": false, "replaced": 0, "reason": "read-error" }));
                }
            };
            if is_probably_binary(&bytes) {
                return Ok(json!({ "ok": false, "replaced": 0, "reason": "binary" }));
            }
            if let Some(expected) = expected_hash
                && sha256_hex(&bytes) != expected
            {
                return Ok(json!({ "ok": false, "replaced": 0, "reason": "file-changed" }));
            }
            let Ok(text) = std::str::from_utf8(&bytes) else {
                return Ok(json!({ "ok": false, "replaced": 0, "reason": "binary" }));
            };

            // Match line-by-line with the same splitter as `replace_in_files` previews.
            let mut count = 0usize;
            let mut out = String::with_capacity(text.len());
            let file_deadline = Instant::now() + REGEX_FILE_BUDGET;
            for (line_body, ending) in split_lines_with_endings(text) {
                if is_regex && Instant::now() >= file_deadline {
                    return Ok(json!({ "ok": false, "replaced": 0, "reason": "regex-timeout" }));
                }
                let mut last = 0usize;
                for caps_res in pattern.captures_iter(line_body, file_deadline) {
                    if is_regex && Instant::now() >= file_deadline {
                        return Ok(
                            json!({ "ok": false, "replaced": 0, "reason": "regex-timeout" }),
                        );
                    }
                    let caps = match caps_res {
                        Ok(c) => c,
                        Err(_) => {
                            return Ok(
                                json!({ "ok": false, "replaced": 0, "reason": "regex-timeout" }),
                            );
                        }
                    };
                    let Some(mat) = caps.get(0) else {
                        continue;
                    };
                    count += 1;
                    if count > MAX_PROJECT_REPLACE_MATCHES {
                        return Ok(
                            json!({ "ok": false, "replaced": 0, "reason": "too-many-matches" }),
                        );
                    }
                    let budget = max_output_bytes.saturating_sub(out.len() + mat.start() - last);
                    let (repl, complete) = expand_replacement(
                        &pattern.regex,
                        &caps,
                        line_body,
                        replacement,
                        is_regex,
                        budget,
                    );
                    if !complete || out.len() + (mat.start() - last) > max_output_bytes {
                        return Ok(json!({ "ok": false, "replaced": 0, "reason": "too-large" }));
                    }
                    out.push_str(&line_body[last..mat.start()]);
                    out.push_str(&repl);
                    last = mat.end();
                }
                if out.len() + (line_body.len() - last) + ending.len() > max_output_bytes {
                    return Ok(json!({ "ok": false, "replaced": 0, "reason": "too-large" }));
                }
                out.push_str(&line_body[last..]);
                out.push_str(ending);
            }
            if count == 0 {
                return Ok(json!({ "ok": false, "replaced": 0, "reason": "no-matches" }));
            }

            let Some(parent) = abs.parent() else {
                return Ok(json!({ "ok": false, "replaced": 0, "reason": "write-error" }));
            };
            #[cfg(unix)]
            let existing_mode = {
                use std::os::unix::fs::PermissionsExt;
                meta.permissions().mode() & 0o777
            };
            let tmp = parent.join(format!(".lingua-replace-{}.tmp", generate_uuid_v4()));
            let write_res = (|| -> Result<Value, &'static str> {
                let mut opts = OpenOptions::new();
                opts.write(true).create_new(true);
                #[cfg(unix)]
                {
                    use std::os::unix::fs::OpenOptionsExt;
                    opts.mode(existing_mode);
                }
                let mut file = opts.open(&tmp).map_err(|_| "write-error")?;
                file.write_all(out.as_bytes()).map_err(|_| "write-error")?;
                file.sync_all().map_err(|_| "write-error")?;
                drop(file);
                #[cfg(unix)]
                {
                    use std::os::unix::fs::PermissionsExt;
                    fs::set_permissions(&tmp, fs::Permissions::from_mode(existing_mode))
                        .map_err(|_| "write-error")?;
                }
                let revalidated = self
                    .resolve_or_err(root_id, rel)
                    .map_err(|_| "write-error")?;
                if revalidated != abs {
                    return Err("file-changed");
                }
                if let Some(expected) = expected_hash {
                    let cur = disk_hash(&abs).map_err(|_| "read-error")?;
                    if cur.as_deref() != Some(expected) {
                        return Err("file-changed");
                    }
                }
                self.watchers
                    .move_own_file(&tmp, &abs)
                    .map_err(|_| "write-error")?;
                Ok(json!({ "ok": true, "replaced": count }))
            })();
            if tmp.exists() {
                let _ = fs::remove_file(&tmp);
            }
            match write_res {
                Ok(val) => Ok(val),
                Err(reason) => Ok(json!({ "ok": false, "replaced": 0, "reason": reason })),
            }
        };
        self.prune_lock_for_path(&abs);
        result
    }

    fn watch_start(&self, args: &[Value]) -> Result<Value, String> {
        let root_id = req_str(args, 0, "fs:watch-start", "rootId")?;
        let rel = args.get(1).and_then(Value::as_str).unwrap_or("");
        let abs = self.resolve_or_err(root_id, rel)?;
        Ok(self
            .watchers
            .start_watch(root_id, rel, &abs, Arc::clone(&self.push)))
    }

    fn watch_stop(&self, args: &[Value]) -> Result<Value, String> {
        let watch_id = req_str(args, 0, "fs:watch-stop", "watchId")?;
        Ok(Value::Bool(self.watchers.stop_watch(watch_id)))
    }

    fn confirm_close(&self, args: &[Value]) -> Result<Value, String> {
        let files: Vec<String> = args
            .first()
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(Value::as_str)
                    .map(str::to_string)
                    .collect()
            })
            .unwrap_or_default();
        let lang = self.effective_language(args.get(1));
        let mut copy = build_close_app_dialog_copy(&files, &lang);
        if cfg!(windows) {
            ask_to_save(&mut copy, &lang);
        }
        let choice = self.dialogs.confirm_three_way(&copy);
        Ok(json!(choice))
    }

    fn confirm_close_tab(&self, args: &[Value]) -> Result<Value, String> {
        let name = args.first().and_then(Value::as_str).unwrap_or("Untitled");
        let lang = self.effective_language(args.get(1));
        let copy = build_close_tab_dialog_copy(name, &lang);
        let choice = self.dialogs.confirm_three_way(&copy);
        Ok(json!(choice))
    }

    fn confirm_profile_replace(&self, args: &[Value]) -> Result<Value, String> {
        let snippets = args
            .first()
            .and_then(|v| v.get("snippets"))
            .and_then(Value::as_u64)
            .unwrap_or(0);
        let env_vars = args
            .first()
            .and_then(|v| v.get("envVars"))
            .and_then(Value::as_u64)
            .unwrap_or(0);
        let lang = self.effective_language(args.get(1));
        let copy = build_profile_replace_dialog_copy(snippets, env_vars, &lang);
        let choice = self.dialogs.confirm_yes_no(&copy);
        Ok(json!({ "ok": true, "data": choice }))
    }

    fn confirm_recovery_reset(&self, args: &[Value]) -> Result<Value, String> {
        let raw_scope = args.first().and_then(Value::as_str).unwrap_or("settings");
        let scope = match raw_scope {
            "settings" | "snippets" | "envVars" | "session" | "factory" => raw_scope,
            _ => "settings",
        };
        let lang = self.effective_language(args.get(1));
        let copy = build_recovery_reset_dialog_copy(scope, &lang);
        let choice = self.dialogs.confirm_yes_no(&copy);
        Ok(json!({ "ok": true, "data": choice }))
    }
}

pub fn reveal_path_in_os(path: &Path) -> bool {
    #[cfg(target_os = "macos")]
    {
        Command::new("open")
            .arg("-R")
            .arg(path)
            .status()
            .is_ok_and(|s| s.success())
    }
    #[cfg(target_os = "windows")]
    {
        let clean = crate::fs_permissions::normalize_lexical_path(path);
        // Explorer commonly exits with code 1 even on success; check spawn success.
        Command::new("explorer")
            .arg(format!("/select,\"{}\"", clean.to_string_lossy()))
            .spawn()
            .is_ok()
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let target = if path.is_dir() {
            path
        } else {
            path.parent().unwrap_or(path)
        };
        open::that_detached(target).is_ok()
    }
}

fn own_move_key(path: &Path) -> PathBuf {
    let resolved = fs::canonicalize(path)
        .or_else(|_| {
            path.parent()
                .and_then(|p| fs::canonicalize(p).ok())
                .and_then(|p| path.file_name().map(|n| p.join(n)))
                .ok_or(())
        })
        .unwrap_or_else(|_| path.to_path_buf());
    crate::fs_permissions::normalize_lexical_path(&resolved)
}

/// The entry stays until it expires, because one move can arrive as several events.
fn is_own_move(moves: &HashMap<PathBuf, OwnMove>, file: &Path) -> bool {
    let key = own_move_key(file);
    moves.get(&key).is_some_and(|(modified, size, at)| {
        at.elapsed() < OWN_MOVE_LIFETIME
            && fs::metadata(file)
                .is_ok_and(|info| info.modified().ok() == *modified && info.len() == *size)
    })
}

fn watch_event_type(kind: &EventKind) -> Option<&'static str> {
    match kind {
        EventKind::Create(_) | EventKind::Remove(_) | EventKind::Modify(ModifyKind::Name(_)) => {
            Some("rename")
        }
        EventKind::Modify(_) => Some("change"),
        _ => None,
    }
}

fn req_str<'a>(
    args: &'a [Value],
    idx: usize,
    channel: &str,
    name: &str,
) -> Result<&'a str, String> {
    args.get(idx)
        .and_then(Value::as_str)
        .ok_or_else(|| format!("{channel} requires string argument '{name}'"))
}

fn opt_usize(
    opts: Option<&serde_json::Map<String, Value>>,
    key: &str,
    fallback: usize,
    max: usize,
) -> usize {
    opts.and_then(|o| o.get(key))
        .and_then(Value::as_u64)
        .map(|v| (v as usize).clamp(1, max))
        .unwrap_or(fallback)
}

fn should_hide(name: &str) -> bool {
    if HIDDEN_ENTRIES.contains(&name) {
        return true;
    }
    name.starts_with('.') && name != ".env" && name != ".gitignore"
}

fn join_relative(base: &str, child: &str) -> String {
    let b = base.replace('\\', "/").trim_matches('/').to_string();
    let c = child.replace('\\', "/").trim_matches('/').to_string();
    match (b.is_empty(), c.is_empty()) {
        (true, true) => String::new(),
        (true, false) => c,
        (false, true) => b,
        (false, false) => format!("{b}/{c}"),
    }
}

fn dirname_relative(relative_path: &str) -> String {
    let norm = relative_path.replace('\\', "/");
    match norm.rfind('/') {
        Some(idx) => norm[..idx].to_string(),
        None => String::new(),
    }
}

fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    let digest = hasher.finalize();
    let mut out = String::with_capacity(64);
    for byte in digest {
        use std::fmt::Write as _;
        let _ = write!(&mut out, "{byte:02x}");
    }
    out
}

fn disk_hash(file: &Path) -> Result<Option<String>, String> {
    let mut handle = match fs::File::open(file) {
        Ok(f) => f,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(err) => return Err(err.to_string()),
    };
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 16 * 1024];
    let mut total = 0usize;
    loop {
        let n = handle.read(&mut buf).map_err(|e| e.to_string())?;
        if n == 0 {
            break;
        }
        total += n;
        if total > MAX_DOCUMENT_BYTES {
            return Err("Existing document exceeds its size limit.".to_string());
        }
        hasher.update(&buf[..n]);
    }
    let digest = hasher.finalize();
    let mut out = String::with_capacity(64);
    for byte in digest {
        use std::fmt::Write as _;
        let _ = write!(&mut out, "{byte:02x}");
    }
    Ok(Some(out))
}

fn is_different_existing_entry(source: &Path, target: &Path) -> Result<bool, String> {
    let target_meta = match fs::symlink_metadata(target) {
        Ok(m) => m,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(false),
        Err(err) => return Err(err.to_string()),
    };
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let source_meta = fs::symlink_metadata(source).map_err(|e| e.to_string())?;
        Ok(source_meta.ino() != target_meta.ino() || source_meta.dev() != target_meta.dev())
    }
    #[cfg(not(unix))]
    {
        let _ = target_meta;
        if source.parent() == target.parent()
            && let (Some(src_name), Some(dst_name)) = (source.file_name(), target.file_name())
            && src_name
                .to_string_lossy()
                .eq_ignore_ascii_case(&dst_name.to_string_lossy())
        {
            return Ok(false);
        }
        Ok(true)
    }
}

fn parse_optional_sha256_hash(arg: Option<&Value>) -> Result<Option<&str>, String> {
    match arg {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(s))
            if s.len() == 64 && s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')) =>
        {
            Ok(Some(s.as_str()))
        }
        _ => Err("Invalid expectedHash for fs:write-document".to_string()),
    }
}

fn is_probably_binary(bytes: &[u8]) -> bool {
    let probe = &bytes[..bytes.len().min(8192)];
    probe.contains(&0)
}

fn is_spanish(language: &str) -> bool {
    language.to_ascii_lowercase().starts_with("es")
}

fn format_dialog_description(message: &str, detail: &str) -> String {
    if detail.is_empty() {
        message.to_string()
    } else {
        format!("{message}\n\n{detail}")
    }
}

fn build_delete_dialog_copy(name: &str, is_directory: bool, language: &str) -> ConfirmDialogCopy {
    if is_spanish(language) {
        ConfirmDialogCopy {
            title: "Confirmar eliminación".to_string(),
            message: format!("¿Eliminar \"{name}\"?"),
            detail: if is_directory {
                "Esto eliminará permanentemente la carpeta y todo su contenido. Esta acción no se puede deshacer."
            } else {
                "Esta acción no se puede deshacer."
            }
            .to_string(),
            confirm_label: "Eliminar".to_string(),
            cancel_label: "Cancelar".to_string(),
        }
    } else {
        ConfirmDialogCopy {
            title: "Confirm Delete".to_string(),
            message: format!("Delete \"{name}\"?"),
            detail: if is_directory {
                "This will permanently delete the folder and all its contents. This action cannot be undone."
            } else {
                "This action cannot be undone."
            }
            .to_string(),
            confirm_label: "Delete".to_string(),
            cancel_label: "Cancel".to_string(),
        }
    }
}

fn build_close_app_dialog_copy(files: &[String], language: &str) -> ThreeWayDialogCopy {
    let count = files.len();
    let detail = files.join(", ");
    if is_spanish(language) {
        let message = if count == 1 {
            "Tienes cambios sin guardar en 1 archivo.".to_string()
        } else {
            format!("Tienes cambios sin guardar en {count} archivos.")
        };
        ThreeWayDialogCopy {
            title: "Cambios sin guardar".to_string(),
            message,
            detail,
            primary_label: "Guardar todo".to_string(),
            secondary_label: "Descartar".to_string(),
            cancel_label: "Cancelar".to_string(),
        }
    } else {
        let message = if count == 1 {
            "You have unsaved changes in 1 file.".to_string()
        } else {
            format!("You have unsaved changes in {count} files.")
        };
        ThreeWayDialogCopy {
            title: "Unsaved Changes".to_string(),
            message,
            detail,
            primary_label: "Save All".to_string(),
            secondary_label: "Discard".to_string(),
            cancel_label: "Cancel".to_string(),
        }
    }
}

/// Windows quit prompts end with the question that their buttons answer.
fn ask_to_save(copy: &mut ThreeWayDialogCopy, language: &str) {
    let question = build_close_tab_dialog_copy("", language).detail;
    copy.detail = format_dialog_description(&copy.detail, &question);
}

fn build_close_tab_dialog_copy(name: &str, language: &str) -> ThreeWayDialogCopy {
    if is_spanish(language) {
        ThreeWayDialogCopy {
            title: "Cambios sin guardar".to_string(),
            message: format!("\"{name}\" tiene cambios sin guardar."),
            detail: "¿Quieres guardar antes de cerrar?".to_string(),
            primary_label: "Guardar".to_string(),
            secondary_label: "Descartar".to_string(),
            cancel_label: "Cancelar".to_string(),
        }
    } else {
        ThreeWayDialogCopy {
            title: "Unsaved Changes".to_string(),
            message: format!("\"{name}\" has unsaved changes."),
            detail: "Do you want to save before closing?".to_string(),
            primary_label: "Save".to_string(),
            secondary_label: "Discard".to_string(),
            cancel_label: "Cancel".to_string(),
        }
    }
}

fn build_profile_replace_dialog_copy(
    snippets: u64,
    env_vars: u64,
    language: &str,
) -> ConfirmDialogCopy {
    if is_spanish(language) {
        ConfirmDialogCopy {
            title: "¿Reemplazar los datos del perfil?".to_string(),
            message: "Reemplazar descartará los datos actuales.".to_string(),
            detail: format!(
                "{snippets} fragmentos, {env_vars} variables de entorno y los ajustes del editor serán reemplazados."
            ),
            confirm_label: "Reemplazar".to_string(),
            cancel_label: "Cancelar".to_string(),
        }
    } else {
        ConfirmDialogCopy {
            title: "Replace profile data?".to_string(),
            message: "Replace will discard the current data.".to_string(),
            detail: format!(
                "{snippets} snippets, {env_vars} env vars, and editor settings will be replaced."
            ),
            confirm_label: "Replace".to_string(),
            cancel_label: "Cancel".to_string(),
        }
    }
}

fn build_recovery_reset_dialog_copy(scope: &str, language: &str) -> ConfirmDialogCopy {
    if is_spanish(language) {
        let (scope_label, hint) = match scope {
            "snippets" => ("los fragmentos", "Elimina cada fragmento guardado."),
            "envVars" => (
                "las variables de entorno",
                "Limpia las variables de ámbito global, de proyecto y de pestaña.",
            ),
            "session" => (
                "la sesión y el estado reciente",
                "Limpia proyectos recientes, historial de ejecución y restauración de pestañas.",
            ),
            "factory" => (
                "todo excepto la licencia",
                "Borra todos los almacenes excepto tu licencia. Reinicia después.",
            ),
            _ => (
                "los ajustes del editor",
                "Restaura tema, fuente, diseño y atajos de teclado.",
            ),
        };
        ConfirmDialogCopy {
            title: format!("¿Restablecer {scope_label}?"),
            message: "Esta acción no se puede deshacer.".to_string(),
            detail: hint.to_string(),
            confirm_label: "Restablecer".to_string(),
            cancel_label: "Cancelar".to_string(),
        }
    } else {
        let (scope_label, hint) = match scope {
            "snippets" => ("snippets", "Removes every saved snippet."),
            "envVars" => (
                "environment variables",
                "Clears global, project, and tab-scoped env vars.",
            ),
            "session" => (
                "session and recent state",
                "Clears recent projects, execution history, and tab restore data.",
            ),
            "factory" => (
                "everything except license",
                "Wipes every store except your license. Restart afterwards.",
            ),
            _ => (
                "editor settings",
                "Restores theme, font, layout, and keyboard shortcuts.",
            ),
        };
        ConfirmDialogCopy {
            title: format!("Reset {scope_label}?"),
            message: "This action cannot be undone.".to_string(),
            detail: hint.to_string(),
            confirm_label: "Reset".to_string(),
            cancel_label: "Cancel".to_string(),
        }
    }
}

/// Splits `text` into `(line_body, line_ending)` pairs matching JS `matchLines`
/// (including a trailing empty line after a final `\n` and a single empty line for `""`).
fn split_lines_with_endings(text: &str) -> impl Iterator<Item = (&str, &str)> {
    let mut rest = Some(text);
    std::iter::from_fn(move || {
        let current = rest?;
        match current.find('\n') {
            Some(lf) => {
                rest = Some(&current[lf + 1..]);
                if lf > 0 && current.as_bytes()[lf - 1] == b'\r' {
                    Some((&current[..lf - 1], "\r\n"))
                } else {
                    Some((&current[..lf], "\n"))
                }
            }
            None => {
                rest = None;
                Some((current, ""))
            }
        }
    })
}

/// Lookaround and backreferences run on a backtracking engine that cannot be interrupted, so
/// those patterns are tried one start position at a time, with the clock checked in between.
struct SearchRegex {
    body: String,
    case_sensitive: bool,
    /// Built with `REGEX_FIRST_BACKTRACK_LIMIT`; `later_steps` holds the larger limits.
    regex: FancyRegex,
    later_steps: [OnceCell<FancyRegex>; REGEX_BACKTRACK_STEPS - 1],
    is_linear: bool,
}

struct RegexTimedOut;

impl SearchRegex {
    fn captures_iter<'a>(
        &'a self,
        line: &'a str,
        deadline: Instant,
    ) -> Box<dyn Iterator<Item = Result<FancyCaptures<'a, str>, RegexTimedOut>> + 'a> {
        if self.is_linear {
            let matches = self.regex.captures_iter(line);
            return Box::new(matches.map(|caps| caps.map_err(|_| RegexTimedOut)));
        }
        let after = |at: usize| at + line[at..].chars().next().map_or(1, char::len_utf8);
        let mut pos = 0usize;
        let mut last_end = None;
        Box::new(std::iter::from_fn(move || {
            while pos <= line.len() {
                let caps = match self.captures_at(line, pos, deadline) {
                    Ok(Some(caps)) => caps,
                    Ok(None) => {
                        pos = after(pos);
                        continue;
                    }
                    Err(timed_out) => {
                        pos = line.len() + 1;
                        return Some(Err(timed_out));
                    }
                };
                let (start, end) = caps.get(0).map_or((pos, pos), |m| (m.start(), m.end()));
                pos = if start == end { after(end) } else { end };
                // An empty match right after another match is not a new one.
                if start == end && last_end == Some(end) {
                    continue;
                }
                last_end = Some(end);
                return Some(Ok(caps));
            }
            None
        }))
    }

    fn captures_at<'a>(
        &self,
        line: &'a str,
        pos: usize,
        deadline: Instant,
    ) -> Result<Option<FancyCaptures<'a, str>>, RegexTimedOut> {
        let mut started = Instant::now();
        for step in 0..REGEX_BACKTRACK_STEPS {
            if started >= deadline {
                break;
            }
            let input = RegexInput::new(line).from_pos(pos).anchored(true);
            if let Ok(caps) = self.at_step(step)?.captures_input(input) {
                return Ok(caps);
            }
            let now = Instant::now();
            // Each backtrack can rescan the line, so four times more of them can take 16 times as long.
            if now + (now - started) * 16 > deadline {
                break;
            }
            started = now;
        }
        Err(RegexTimedOut)
    }

    fn at_step(&self, step: usize) -> Result<&FancyRegex, RegexTimedOut> {
        let Some(later) = step.checked_sub(1) else {
            return Ok(&self.regex);
        };
        if let Some(regex) = self.later_steps[later].get() {
            return Ok(regex);
        }
        let limit = REGEX_FIRST_BACKTRACK_LIMIT << (2 * step);
        let regex =
            build_regex(&self.body, self.case_sensitive, limit).map_err(|_| RegexTimedOut)?;
        Ok(self.later_steps[later].get_or_init(|| regex))
    }
}

fn compile_search_regex(
    query: &str,
    is_regex: bool,
    case_sensitive: bool,
) -> Result<SearchRegex, fancy_regex::Error> {
    let body = if is_regex {
        query.to_string()
    } else {
        fancy_regex::escape(query).into_owned()
    };
    let regex = build_regex(&body, case_sensitive, REGEX_FIRST_BACKTRACK_LIMIT)?;
    Ok(SearchRegex {
        is_linear: is_linear_regex(&regex),
        body,
        case_sensitive,
        regex,
        later_steps: Default::default(),
    })
}

fn build_regex(
    body: &str,
    case_sensitive: bool,
    backtrack_limit: usize,
) -> Result<FancyRegex, fancy_regex::Error> {
    FancyRegexBuilder::new(body)
        .multi_line(true)
        .case_insensitive(!case_sensitive)
        .backtrack_limit(backtrack_limit)
        .max_prog_size(REGEX_MAX_PROG_SIZE)
        .delegate_size_limit(REGEX_DELEGATE_SIZE_LIMIT)
        .delegate_dfa_size_limit(REGEX_DELEGATE_DFA_SIZE_LIMIT)
        .delegate_dfa_skip_cache_capacity_check(false)
        .build()
}

/// Whether fancy-regex hands the whole pattern to the `regex` engine. Only its debug
/// output tells.
fn is_linear_regex(regex: &FancyRegex) -> bool {
    struct Program<'a>(&'a FancyRegex);
    impl std::fmt::Display for Program<'_> {
        fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
            self.0.debug_print(f)
        }
    }
    Program(regex).to_string().starts_with("wrapped Regex")
}

/// Append as much of `part` as fits in `max_bytes`; false when it had to be cut.
fn push_bounded(out: &mut String, part: &str, max_bytes: usize) -> bool {
    let room = max_bytes.saturating_sub(out.len());
    if part.len() <= room {
        out.push_str(part);
        return true;
    }
    let mut end = room;
    while !part.is_char_boundary(end) {
        end -= 1;
    }
    out.push_str(&part[..end]);
    false
}

/// Expand `replacement` with JavaScript's `String.replace` rules; `Captures::expand`
/// reads `$1New` as a group named `1New` and would drop the captured text.
/// Returns the text and whether it is complete within `max_bytes`.
fn expand_replacement(
    pattern: &FancyRegex,
    caps: &FancyCaptures<'_, str>,
    line: &str,
    replacement: &str,
    is_regex: bool,
    max_bytes: usize,
) -> (String, bool) {
    let mut out = String::new();
    let Some(matched) = caps.get(0).filter(|_| is_regex) else {
        let complete = push_bounded(&mut out, replacement, max_bytes);
        return (out, complete);
    };
    let group = |idx: usize| caps.get(idx).map_or("", |m| m.as_str());
    let has_named_groups = pattern.capture_names().flatten().next().is_some();
    let mut rest = replacement;
    while let Some(pos) = rest.find('$') {
        let token = &rest[pos + 1..];
        let bytes = token.as_bytes();
        let digit = |idx: usize| {
            bytes
                .get(idx)
                .filter(|b| b.is_ascii_digit())
                .map(|b| usize::from(b - b'0'))
        };
        let valid = |idx: &usize| (1..caps.len()).contains(idx);
        let (part, used) = match bytes.first() {
            Some(b'$') => ("$", 1),
            Some(b'&') => (matched.as_str(), 1),
            Some(b'`') => (&line[..matched.start()], 1),
            Some(b'\'') => (&line[matched.end()..], 1),
            Some(b'<') if has_named_groups && token.contains('>') => {
                let close = token.find('>').unwrap_or(0);
                let value = caps.name(&token[1..close]).map_or("", |m| m.as_str());
                (value, close + 1)
            }
            _ => {
                let one = digit(0);
                let two = one.zip(digit(1)).map(|(a, b)| a * 10 + b);
                if let Some(idx) = two.filter(valid) {
                    (group(idx), 2)
                } else if let Some(idx) = one.filter(valid) {
                    (group(idx), 1)
                } else {
                    ("$", 0)
                }
            }
        };
        if !push_bounded(&mut out, &rest[..pos], max_bytes)
            || !push_bounded(&mut out, part, max_bytes)
        {
            return (out, false);
        }
        rest = &token[used..];
    }
    let complete = push_bounded(&mut out, rest, max_bytes);
    (out, complete)
}

fn build_match_preview(line: &str, start_byte: usize, end_byte: usize) -> (String, usize, usize) {
    let total_chars = line.chars().count();
    if total_chars <= PREVIEW_MAX_CHARS {
        let match_start = line[..start_byte].encode_utf16().count();
        let match_end = line[..end_byte].encode_utf16().count();
        return (line.to_string(), match_start, match_end);
    }

    let match_char_start = line[..start_byte].chars().count();
    let window_start_char = match_char_start.saturating_sub(40);
    let window_end_char = (window_start_char + PREVIEW_MAX_CHARS).min(total_chars);

    let start_idx = char_to_byte_idx(line, window_start_char);
    let end_idx = char_to_byte_idx(line, window_end_char);
    let slice = &line[start_idx..end_idx];

    let rel_start_byte = start_byte.saturating_sub(start_idx).min(slice.len());
    let rel_end_byte = end_byte.saturating_sub(start_idx).min(slice.len());
    let match_start = slice[..rel_start_byte].encode_utf16().count();
    let match_end = slice[..rel_end_byte].encode_utf16().count();
    (slice.to_string(), match_start, match_end)
}

fn char_to_byte_idx(s: &str, char_idx: usize) -> usize {
    s.char_indices()
        .nth(char_idx)
        .map(|(idx, _)| idx)
        .unwrap_or(s.len())
}

fn walk_visible_files<F>(
    dir: &Path,
    current_rel: &str,
    max_files: usize,
    files_scanned: &mut usize,
    files_capped: &mut bool,
    mut on_file: F,
) where
    F: FnMut(&Path, &str) -> bool,
{
    fn inner<F>(
        dir: &Path,
        current_rel: &str,
        max_files: usize,
        files_scanned: &mut usize,
        files_capped: &mut bool,
        on_file: &mut F,
    ) -> bool
    where
        F: FnMut(&Path, &str) -> bool,
    {
        if *files_scanned >= max_files {
            *files_capped = true;
            return false;
        }
        let Ok(read) = fs::read_dir(dir) else {
            return true;
        };
        let mut entries: Vec<_> = read.flatten().collect();
        entries.sort_by_key(|e| e.file_name());
        for entry in entries {
            if *files_scanned >= max_files {
                *files_capped = true;
                return false;
            }
            let name = entry.file_name().to_string_lossy().into_owned();
            if should_hide(&name) {
                continue;
            }
            let Ok(ft) = entry.file_type() else {
                continue;
            };
            if ft.is_symlink() {
                continue;
            }
            let entry_rel = join_relative(current_rel, &name);
            if ft.is_dir() {
                if !inner(
                    &entry.path(),
                    &entry_rel,
                    max_files,
                    files_scanned,
                    files_capped,
                    on_file,
                ) {
                    return false;
                }
            } else if ft.is_file() {
                *files_scanned += 1;
                if !on_file(&entry.path(), &entry_rel) {
                    return false;
                }
            }
        }
        true
    }
    inner(
        dir,
        current_rel,
        max_files,
        files_scanned,
        files_capped,
        &mut on_file,
    );
}

pub fn base64_encode(input: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    for chunk in input.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = if chunk.len() > 1 { chunk[1] as u32 } else { 0 };
        let b2 = if chunk.len() > 2 { chunk[2] as u32 } else { 0 };
        let triple = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[((triple >> 18) & 0x3f) as usize] as char);
        out.push(TABLE[((triple >> 12) & 0x3f) as usize] as char);
        if chunk.len() > 1 {
            out.push(TABLE[((triple >> 6) & 0x3f) as usize] as char);
        } else {
            out.push('=');
        }
        if chunk.len() > 2 {
            out.push(TABLE[(triple & 0x3f) as usize] as char);
        } else {
            out.push('=');
        }
    }
    out
}

pub fn system_time_to_iso(time: Option<SystemTime>) -> String {
    let secs = time
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);
    let (year, month, day, hour, min, sec) = unix_secs_to_utc(secs);
    format!("{year:04}-{month:02}-{day:02}T{hour:02}:{min:02}:{sec:02}.000Z")
}

/// Howard Hinnant's civil-from-days algorithm for UTC ISO-8601 formatting without extra crates.
fn unix_secs_to_utc(secs: i64) -> (i64, u32, u32, u32, u32, u32) {
    let days = secs.div_euclid(86_400);
    let rem = secs.rem_euclid(86_400);
    let hour = (rem / 3600) as u32;
    let min = ((rem % 3600) / 60) as u32;
    let sec = (rem % 60) as u32;

    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u32;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146_096) / 365;
    let y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = if m <= 2 { y + 1 } else { y };
    (year, m, d, hour, min, sec)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::env;

    struct MockDialogs {
        dir: Option<PathBuf>,
        file: Option<PathBuf>,
        save: Option<PathBuf>,
        confirm_delete: bool,
    }

    impl DialogBackend for MockDialogs {
        fn pick_directory(&self) -> Option<PathBuf> {
            self.dir.clone()
        }
        fn pick_file(&self) -> Option<PathBuf> {
            self.file.clone()
        }
        fn save_file(&self, _default_name: &str, _default_dir: Option<&Path>) -> Option<PathBuf> {
            self.save.clone()
        }
        fn confirm_delete(&self, _copy: &ConfirmDialogCopy) -> bool {
            self.confirm_delete
        }
        fn confirm_three_way(&self, _copy: &ThreeWayDialogCopy) -> i32 {
            0
        }
        fn confirm_yes_no(&self, _copy: &ConfirmDialogCopy) -> i32 {
            0
        }
    }

    fn make_temp(prefix: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock")
            .as_nanos();
        let dir = env::temp_dir().join(format!("{prefix}-{nanos}"));
        fs::create_dir_all(&dir).expect("temp dir");
        dir
    }

    #[test]
    fn crud_optimistic_write_search_replace_and_delete_confirmation_work() {
        let user_data = make_temp("lingua-fsops-data");
        let project = make_temp("lingua-fsops-proj");
        fs::create_dir_all(project.join("src")).expect("src dir");
        fs::create_dir_all(project.join("node_modules/pkg")).expect("ignored dir");
        fs::write(
            project.join("src/app.ts"),
            "const foo = 1;\nconst bar = foo + 2;\n",
        )
        .expect("app.ts");
        fs::write(project.join("node_modules/pkg/index.js"), "foo").expect("ignored file");

        let pushed = Arc::new(Mutex::new(Vec::<(String, Value)>::new()));
        let pushed_clone = Arc::clone(&pushed);
        let push: PushSender = Arc::new(move |ch, payload| {
            pushed_clone
                .lock()
                .expect("push")
                .push((ch.to_string(), payload));
        });

        let sandbox = Arc::new(FsSandbox::new(&user_data));
        let dialogs: Arc<dyn DialogBackend> = Arc::new(MockDialogs {
            dir: Some(project.clone()),
            file: Some(project.join("src/app.ts")),
            save: None,
            confirm_delete: true,
        });
        let mut svc = FsService::new(Arc::clone(&sandbox), dialogs, push);
        svc.allow_reveal = false;

        // Pick directory mints root capability & persists approval.
        let picked = svc
            .handle_invoke("fs:select-directory", &[])
            .expect("handled")
            .expect("ok");
        assert_eq!(picked["canceled"], false);
        let root_id = picked["rootId"].as_str().expect("rootId").to_string();

        // readdir hides node_modules and returns directories first.
        let entries = svc
            .handle_invoke("fs:readdir", &[json!(root_id), json!("")])
            .expect("handled")
            .expect("ok");
        let arr = entries.as_array().expect("array");
        assert_eq!(arr.len(), 1);
        assert_eq!(arr[0]["name"], "src");
        assert_eq!(arr[0]["isDirectory"], true);

        // read + read-bytes roundtrip.
        let text = svc
            .handle_invoke("fs:read", &[json!(root_id), json!("src/app.ts")])
            .unwrap()
            .unwrap();
        assert!(text.as_str().unwrap().contains("const foo = 1;"));
        let raw = svc
            .handle_invoke("fs:read-bytes", &[json!(root_id), json!("src/app.ts")])
            .unwrap()
            .unwrap();
        assert!(raw.get("__linguaBytes").and_then(Value::as_str).is_some());

        // Optimistic writeDocument detects conflict and saves when expectedHash matches.
        let wrong_hash = "0".repeat(64);
        let conflict = svc
            .handle_invoke(
                "fs:write-document",
                &[
                    json!(root_id),
                    json!("src/app.ts"),
                    json!("new"),
                    json!(wrong_hash),
                ],
            )
            .unwrap()
            .unwrap();
        assert_eq!(conflict["status"], "conflict");
        let actual_hash = conflict["actualHash"].as_str().unwrap().to_string();

        let saved = svc
            .handle_invoke(
                "fs:write-document",
                &[
                    json!(root_id),
                    json!("src/app.ts"),
                    json!("const foo = 42;\nconst bar = foo + 1;\n"),
                    json!(actual_hash),
                ],
            )
            .unwrap()
            .unwrap();
        assert_eq!(saved["status"], "saved");

        // touch never truncates existing file; creates new file cleanly.
        assert_eq!(
            svc.handle_invoke("fs:touch", &[json!(root_id), json!("src/app.ts")])
                .unwrap()
                .unwrap(),
            json!(false)
        );
        assert_eq!(
            svc.handle_invoke("fs:touch", &[json!(root_id), json!("src/extra.ts")])
                .unwrap()
                .unwrap(),
            json!(true)
        );

        // Search and replace preview + apply.
        let search = svc
            .handle_invoke(
                "fs:searchInFiles",
                &[json!(root_id), json!(""), json!("foo")],
            )
            .unwrap()
            .unwrap();
        assert_eq!(search["results"].as_array().unwrap().len(), 1);
        assert_eq!(search["results"][0]["matches"].as_array().unwrap().len(), 2);

        let preview = svc
            .handle_invoke(
                "fs:replaceInFiles",
                &[json!(root_id), json!(""), json!("foo"), json!("baz")],
            )
            .unwrap()
            .unwrap();
        let hash_before = preview[0]["contentHash"].as_str().unwrap().to_string();
        assert_eq!(preview[0]["totalMatches"], 2);

        let applied = svc
            .handle_invoke(
                "fs:applyReplaceInFile",
                &[
                    json!(root_id),
                    json!("src/app.ts"),
                    json!("foo"),
                    json!("baz"),
                    json!({ "expectedHash": hash_before }),
                ],
            )
            .unwrap()
            .unwrap();
        assert_eq!(applied, json!({ "ok": true, "replaced": 2 }));

        // Rename & delete.
        let renamed = svc
            .handle_invoke(
                "fs:rename",
                &[json!(root_id), json!("src/extra.ts"), json!("renamed.ts")],
            )
            .unwrap()
            .unwrap();
        assert_eq!(renamed, json!("src/renamed.ts"));

        let deleted = svc
            .handle_invoke(
                "fs:delete",
                &[json!(root_id), json!("src/renamed.ts"), json!(false)],
            )
            .unwrap()
            .unwrap();
        assert_eq!(deleted, json!(true));
        assert!(!project.join("src/renamed.ts").exists());

        // Watcher starts and stops cleanly.
        let watch_id = svc
            .handle_invoke("fs:watch-start", &[json!(root_id), json!("")])
            .unwrap()
            .unwrap();
        let watch_id_str = watch_id.as_str().expect("watchId string");
        assert_eq!(
            svc.handle_invoke("fs:watch-stop", &[json!(watch_id_str)])
                .unwrap()
                .unwrap(),
            json!(true)
        );

        let _ = fs::remove_dir_all(&user_data);
        let _ = fs::remove_dir_all(&project);
    }

    #[test]
    fn enforces_case_only_rename_readonly_doc_permissions_and_root_delete_guard() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let user_data = env::temp_dir().join(format!("lingua-fs-edge-ud-{nanos}"));
        let project = env::temp_dir().join(format!("lingua-fs-edge-proj-{nanos}"));
        fs::create_dir_all(&user_data).unwrap();
        fs::create_dir_all(&project).unwrap();
        fs::write(project.join("foo.ts"), "export const v = 1;\n").unwrap();
        fs::write(project.join("secret.env"), "TOKEN=old\n").unwrap();

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(
                project.join("secret.env"),
                fs::Permissions::from_mode(0o600),
            )
            .unwrap();
        }

        let sandbox = Arc::new(FsSandbox::new(&user_data));
        let (root_id, _) = sandbox.mint_root(&project);
        let dialogs: Arc<dyn DialogBackend> = Arc::new(MockDialogs {
            dir: None,
            file: None,
            save: None,
            confirm_delete: true,
        });
        let push: PushSender = Arc::new(|_, _| {});
        let svc = FsService::new(sandbox, dialogs, push);

        // Case-only rename actually updates on-disk entry casing.
        let renamed = svc
            .handle_invoke(
                "fs:rename",
                &[json!(root_id), json!("foo.ts"), json!("Foo.ts")],
            )
            .unwrap()
            .unwrap();
        assert_eq!(renamed, json!("Foo.ts"));
        let names: Vec<String> = fs::read_dir(&project)
            .unwrap()
            .flatten()
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .collect();
        assert!(names.contains(&"Foo.ts".to_string()));

        // applyReplaceInFile preserves 0o600 permissions on Unix.
        let applied = svc
            .handle_invoke(
                "fs:applyReplaceInFile",
                &[
                    json!(root_id),
                    json!("secret.env"),
                    json!("old"),
                    json!("new"),
                ],
            )
            .unwrap()
            .unwrap();
        assert_eq!(applied, json!({ "ok": true, "replaced": 1 }));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(project.join("secret.env"))
                .unwrap()
                .permissions()
                .mode()
                & 0o777;
            assert_eq!(mode, 0o600);
        }

        // Cannot delete the approved project root itself.
        assert!(
            svc.handle_invoke("fs:delete", &[json!(root_id), json!(""), json!(true)])
                .unwrap()
                .is_err()
        );

        // Malformed expectedHash is rejected.
        assert!(
            svc.handle_invoke(
                "fs:write-document",
                &[
                    json!(root_id),
                    json!("Foo.ts"),
                    json!("x"),
                    json!("not-a-hash")
                ]
            )
            .unwrap()
            .is_err()
        );

        // Read-only file cannot be overwritten via fs:write-document on Unix.
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let ro = project.join("readonly.txt");
            fs::write(&ro, "locked").unwrap();
            let ro_hash = sha256_hex(b"locked");
            fs::set_permissions(&ro, fs::Permissions::from_mode(0o444)).unwrap();
            assert!(
                svc.handle_invoke(
                    "fs:write-document",
                    &[
                        json!(root_id),
                        json!("readonly.txt"),
                        json!("mutated"),
                        json!(ro_hash)
                    ]
                )
                .unwrap()
                .is_err()
            );
            fs::set_permissions(&ro, fs::Permissions::from_mode(0o644)).unwrap();
        }

        let _ = fs::remove_dir_all(&user_data);
        let _ = fs::remove_dir_all(&project);
    }

    fn approved_project(prefix: &str) -> (FsService, String, PathBuf, PathBuf) {
        let user_data = make_temp(&format!("{prefix}-data"));
        let project = make_temp(&format!("{prefix}-proj"));
        let sandbox = Arc::new(FsSandbox::new(&user_data));
        let (root_id, _) = sandbox.mint_root(&project);
        let dialogs: Arc<dyn DialogBackend> = Arc::new(MockDialogs {
            dir: None,
            file: None,
            save: None,
            confirm_delete: true,
        });
        let svc = FsService::new(sandbox, dialogs, Arc::new(|_, _| {}));
        (svc, root_id, project, user_data)
    }

    #[test]
    fn regex_replacement_follows_javascript_substitution_rules() {
        let (svc, root_id, project, user_data) = approved_project("lingua-js-replace");
        let cases = [
            (r"(\w+)Old", "$1New", "fooOld", "fooNew"),
            (r"(\w+)=(\w+)", "$1_x:$2", "foo=bar", "foo_x:bar"),
            ("b+", "[$&|$`|$']", "abbc", "a[bb|a|c]c"),
            ("(b)", "$$1 $2 $0 $01", "b", "$1 $2 $0 b"),
            ("(?<first>a)(b)?", "$<first>$<none>$2!", "a", "a!"),
            ("(a)", "$<first>", "a", "$<first>"),
        ];
        for (query, replacement, before, after) in cases {
            fs::write(project.join("f.txt"), before).unwrap();
            let opts = json!({ "regex": true, "caseSensitive": true });
            let args = [
                json!(root_id),
                json!("f.txt"),
                json!(query),
                json!(replacement),
                opts,
            ];
            let applied = svc
                .handle_invoke("fs:applyReplaceInFile", &args)
                .unwrap()
                .unwrap();
            assert_eq!(applied["ok"], true, "{query}");
            assert_eq!(
                fs::read_to_string(project.join("f.txt")).unwrap(),
                after,
                "{query} -> {replacement}"
            );
        }
        let _ = fs::remove_dir_all(&project);
        let _ = fs::remove_dir_all(&user_data);
    }

    #[cfg(unix)]
    #[test]
    fn delete_and_rename_act_on_a_symlink_not_on_its_target() {
        use std::os::unix::fs::symlink;
        let (svc, root_id, project, user_data) = approved_project("lingua-link-ops");
        let outside = make_temp("lingua-link-outside");
        fs::create_dir_all(project.join("docs")).unwrap();
        fs::write(project.join("docs/real.txt"), "keep").unwrap();
        symlink(project.join("docs/real.txt"), project.join("link.txt")).unwrap();
        symlink(project.join("docs"), project.join("dirlink")).unwrap();
        symlink(project.join("gone"), project.join("dangling")).unwrap();
        symlink(&outside, project.join("up")).unwrap();
        fs::write(outside.join("theirs.txt"), "keep").unwrap();

        svc.handle_invoke(
            "fs:rename",
            &[json!(root_id), json!("link.txt"), json!("alias.txt")],
        )
        .unwrap()
        .unwrap();
        assert!(project.join("docs/real.txt").is_file());
        assert!(
            fs::symlink_metadata(project.join("alias.txt"))
                .unwrap()
                .is_symlink()
        );

        for link in ["alias.txt", "dirlink", "dangling"] {
            svc.handle_invoke("fs:delete", &[json!(root_id), json!(link), json!(false)])
                .unwrap()
                .unwrap();
            assert!(fs::symlink_metadata(project.join(link)).is_err(), "{link}");
        }
        assert_eq!(
            fs::read_to_string(project.join("docs/real.txt")).unwrap(),
            "keep"
        );

        // A link used as a parent folder still cannot reach outside the root.
        for channel in ["fs:delete", "fs:rename"] {
            let last = if channel == "fs:delete" {
                json!(false)
            } else {
                json!("x.txt")
            };
            assert!(
                svc.handle_invoke(channel, &[json!(root_id), json!("up/theirs.txt"), last])
                    .unwrap()
                    .is_err()
            );
        }
        assert!(outside.join("theirs.txt").is_file());
        for dir in [&project, &user_data, &outside] {
            let _ = fs::remove_dir_all(dir);
        }
    }

    #[cfg(unix)]
    #[test]
    fn write_refuses_a_read_only_file() {
        use std::os::unix::fs::PermissionsExt;
        let (svc, root_id, project, user_data) = approved_project("lingua-readonly");
        let file = project.join("locked.txt");
        fs::write(&file, "original").unwrap();
        fs::set_permissions(&file, fs::Permissions::from_mode(0o444)).unwrap();
        assert!(
            svc.handle_invoke(
                "fs:write",
                &[json!(root_id), json!("locked.txt"), json!("changed")]
            )
            .unwrap()
            .is_err()
        );
        assert_eq!(fs::read_to_string(&file).unwrap(), "original");
        let _ = fs::remove_dir_all(&project);
        let _ = fs::remove_dir_all(&user_data);
    }

    #[test]
    fn file_moves_are_reported_as_renames() {
        use notify::event::{DataChange, ModifyKind, RenameMode};
        let name = EventKind::Modify(ModifyKind::Name(RenameMode::Any));
        let data = EventKind::Modify(ModifyKind::Data(DataChange::Any));
        assert_eq!(watch_event_type(&name), Some("rename"));
        assert_eq!(watch_event_type(&data), Some("change"));
    }

    /// APFS folds U+017F to `s`, so `\u{17f}tate` opens the folder named `state`.
    #[cfg(target_os = "macos")]
    #[test]
    fn unicode_aliases_of_a_blocked_entry_stay_blocked() {
        let project = make_temp("lingua-alias-proj");
        let elsewhere = make_temp("lingua-alias-target");
        for is_link in [false, true] {
            let blocked = project.join("state");
            if is_link {
                std::os::unix::fs::symlink(&elsewhere, &blocked).unwrap();
            } else {
                fs::create_dir_all(&blocked).unwrap();
            }
            assert!(
                fs::symlink_metadata(project.join("\u{17f}tate")).is_ok(),
                "the alias must reach the same entry for this test to mean anything"
            );
            let sandbox = Arc::new(FsSandbox::new(&blocked));
            let (root_id, _) = sandbox.mint_root(&project);
            let dialogs: Arc<dyn DialogBackend> = Arc::new(MockDialogs {
                dir: None,
                file: None,
                save: None,
                confirm_delete: true,
            });
            let svc = FsService::new(sandbox, dialogs, Arc::new(|_, _| {}));
            for name in ["state", "STATE", "\u{17f}tate"] {
                for (channel, last) in [
                    ("fs:delete", json!(!is_link)),
                    ("fs:rename", json!("taken")),
                ] {
                    let res = svc
                        .handle_invoke(channel, &[json!(root_id), json!(name), last])
                        .unwrap();
                    assert!(res.is_err(), "{channel} {name} link={is_link}: {res:?}");
                }
            }
            assert!(fs::symlink_metadata(&blocked).is_ok());
            if is_link {
                fs::remove_file(&blocked).unwrap();
            } else {
                fs::remove_dir_all(&blocked).unwrap();
            }
        }
        let _ = fs::remove_dir_all(&project);
        let _ = fs::remove_dir_all(&elsewhere);
    }

    #[test]
    fn rename_checks_the_exact_path_it_writes() {
        let (svc, root_id, project, user_data) = approved_project("lingua-rename-exact");
        let rename = |old: &str, new: &str| {
            svc.handle_invoke("fs:rename", &[json!(root_id), json!(old), json!(new)])
                .unwrap()
        };
        for root_alias in ["", "/", "//"] {
            assert!(rename(root_alias, "moved").is_err(), "{root_alias:?}");
        }
        assert!(project.is_dir());

        fs::create_dir_all(project.join("a/b")).unwrap();
        assert_eq!(rename("a/b/", "c").unwrap(), json!("a/c"));
        assert!(project.join("a/c").is_dir());

        // The folder being renamed sits next to the shell's own data folder.
        let sibling = user_data.parent().unwrap().to_path_buf();
        let nested = sibling.join(format!(
            "{}-parent",
            user_data.file_name().unwrap().to_string_lossy()
        ));
        let data = nested.join("data");
        fs::create_dir_all(nested.join("other")).unwrap();
        let sandbox = Arc::new(FsSandbox::new(&data));
        let (nested_root, _) = sandbox.mint_root(&nested);
        let dialogs: Arc<dyn DialogBackend> = Arc::new(MockDialogs {
            dir: None,
            file: None,
            save: None,
            confirm_delete: true,
        });
        let guarded = FsService::new(sandbox, dialogs, Arc::new(|_, _| {}));
        for old in ["other", "other/"] {
            assert!(
                guarded
                    .handle_invoke(
                        "fs:rename",
                        &[json!(nested_root), json!(old), json!("data")]
                    )
                    .unwrap()
                    .is_err(),
                "{old}"
            );
        }
        assert!(nested.join("other").is_dir());
        for dir in [&project, &user_data, &nested] {
            let _ = fs::remove_dir_all(dir);
        }
    }

    #[test]
    fn replacement_growth_stops_at_the_byte_budget() {
        let pattern = FancyRegex::new("b").unwrap();
        let line = format!("{}b", "é".repeat(50_000));
        let caps = pattern.captures(line.as_str()).unwrap().unwrap();
        let template = "$`".repeat(10_000);
        let (text, complete) = expand_replacement(&pattern, &caps, &line, &template, true, 4_097);
        assert!(!complete);
        assert_eq!(text.len(), 4_096);

        let (svc, root_id, project, user_data) = approved_project("lingua-replace-budget");
        fs::write(project.join("f.txt"), format!("{}b", "a".repeat(500_000))).unwrap();
        let opts = json!({ "regex": true });
        let applied = svc
            .handle_invoke(
                "fs:applyReplaceInFile",
                &[
                    json!(root_id),
                    json!("f.txt"),
                    json!("b"),
                    json!("$`".repeat(8)),
                    opts,
                ],
            )
            .unwrap()
            .unwrap();
        assert_eq!(applied["reason"], "too-large");
        let _ = fs::remove_dir_all(&project);
        let _ = fs::remove_dir_all(&user_data);
    }

    fn guarded_project(project: &Path, blocked: &Path) -> (FsService, String) {
        let sandbox = Arc::new(FsSandbox::new(blocked));
        let (root_id, _) = sandbox.mint_root(project);
        let dialogs: Arc<dyn DialogBackend> = Arc::new(MockDialogs {
            dir: None,
            file: None,
            save: None,
            confirm_delete: true,
        });
        let svc = FsService::new(sandbox, dialogs, Arc::new(|_, _| {}));
        (svc, root_id)
    }

    #[test]
    fn a_folder_holding_a_blocked_path_cannot_be_moved_or_deleted() {
        let project = make_temp("lingua-holder-proj");
        let blocked = project.join("outer/inner/state");
        fs::create_dir_all(&blocked).unwrap();
        fs::create_dir_all(project.join("free")).unwrap();
        let (svc, root_id) = guarded_project(&project, &blocked);
        for name in ["outer", "outer/inner"] {
            for (channel, last) in [("fs:delete", json!(true)), ("fs:rename", json!("taken"))] {
                assert!(
                    svc.handle_invoke(channel, &[json!(root_id), json!(name), last])
                        .unwrap()
                        .is_err(),
                    "{channel} {name}"
                );
            }
        }
        assert!(blocked.is_dir());
        fs::remove_dir_all(project.join("outer")).unwrap();
        assert!(
            svc.handle_invoke(
                "fs:rename",
                &[json!(root_id), json!("free"), json!("outer")]
            )
            .unwrap()
            .is_err()
        );
        assert_eq!(
            svc.handle_invoke("fs:delete", &[json!(root_id), json!("free"), json!(true)])
                .unwrap(),
            Ok(json!(true))
        );
        let _ = fs::remove_dir_all(&project);
    }

    #[cfg(any(target_os = "macos", windows))]
    #[test]
    fn aliases_of_a_missing_blocked_path_cannot_be_created() {
        for (stored, alias) in [("state", "\u{17f}tate"), ("\u{e9}tat", "E\u{301}tat")] {
            let project = make_temp("lingua-missing-alias");
            let (svc, root_id) = guarded_project(&project, &project.join(stored));
            fs::create_dir_all(project.join("free")).unwrap();
            for (channel, args) in [
                ("fs:rename", [json!("free"), json!(alias)]),
                ("fs:mkdir", [json!(alias), Value::Null]),
                ("fs:write", [json!(alias), json!("x")]),
                ("fs:touch", [json!(alias), Value::Null]),
            ] {
                let [first, second] = args;
                let res = svc
                    .handle_invoke(channel, &[json!(root_id), first, second])
                    .unwrap();
                assert!(res.is_err(), "{channel} {alias}: {res:?}");
            }
            assert!(fs::symlink_metadata(project.join(stored)).is_err());
            let _ = fs::remove_dir_all(&project);
        }
    }

    #[cfg(unix)]
    #[test]
    fn a_blocked_link_also_protects_the_folder_it_points_to() {
        let project = make_temp("lingua-dotfiles");
        let home = make_temp("lingua-linked-home");
        fs::create_dir_all(project.join("ssh")).unwrap();
        fs::write(project.join("ssh/id_rsa"), "key").unwrap();
        fs::write(project.join("free.txt"), "free").unwrap();
        let blocked = home.join("dot-ssh");
        let (svc, root_id) = guarded_project(&project, &blocked);
        // Linked after the sandbox exists: the target has to be read at check time.
        std::os::unix::fs::symlink(project.join("ssh"), &blocked).unwrap();
        for (channel, name, last) in [
            ("fs:read", "ssh/id_rsa", Value::Null),
            ("fs:write", "ssh/id_rsa", json!("changed")),
            ("fs:write", "ssh/new", json!("x")),
            ("fs:delete", "ssh/id_rsa", json!(false)),
            ("fs:delete", "ssh", json!(true)),
            ("fs:rename", "ssh/id_rsa", json!("taken")),
        ] {
            let res = svc
                .handle_invoke(channel, &[json!(root_id), json!(name), last])
                .unwrap();
            assert!(res.is_err(), "{channel} {name}: {res:?}");
        }
        assert_eq!(
            fs::read_to_string(project.join("ssh/id_rsa")).unwrap(),
            "key"
        );
        let free = svc
            .handle_invoke("fs:read", &[json!(root_id), json!("free.txt")])
            .unwrap();
        assert!(free.is_ok(), "{free:?}");
        let _ = fs::remove_dir_all(&project);
        let _ = fs::remove_dir_all(&home);
    }

    #[test]
    fn own_saves_do_not_ask_open_tabs_to_reload() {
        // The watcher reports recent writes to a path again, so the files arrive by a move.
        let staging = make_temp("lingua-watch-own");
        let dir = staging.with_extension("moved");
        fs::create_dir_all(staging.join("z")).unwrap();
        for name in ["b.ts", "c.ts", "end.ts", "open.ts", "z/b.ts"] {
            fs::write(staging.join(name), "old").unwrap();
        }
        fs::rename(&staging, &dir).unwrap();
        std::thread::sleep(std::time::Duration::from_millis(1_500));
        let events = Arc::new(Mutex::new(Vec::<(String, String)>::new()));
        let sink = Arc::clone(&events);
        let push: PushSender = Arc::new(move |_, event| {
            let text = |key: &str| event[key].as_str().unwrap_or("").to_string();
            sink.lock()
                .unwrap()
                .push((text("relativePath"), text("eventType")));
        });
        let sandbox = Arc::new(FsSandbox::new(&dir.join("data")));
        let (root_id, _) = sandbox.mint_root(&dir);
        let svc = FsService::new(sandbox, Arc::new(NativeDialogBackend::new(None)), push);
        let call = |channel: &str, mut args: Vec<Value>| {
            args.insert(0, json!(root_id));
            svc.handle_invoke(channel, &args).unwrap().unwrap()
        };
        assert!(call("fs:watch-start", vec![json!("")]).is_string());
        let hash = json!(sha256_hex(b"old"));
        let saved = call(
            "fs:write-document",
            vec![json!("b.ts"), json!("typed"), hash],
        );
        assert_eq!(saved["status"], "saved");
        call("fs:rename", vec![json!("c.ts"), json!("d.ts")]);
        // Save As over a file open in another tab, which Electron reports as a change.
        call("fs:write", vec![json!("open.ts"), json!("typed")]);
        // Another program moves a file with the same name, size and time elsewhere.
        fs::copy(dir.join("b.ts"), dir.join("end.tmp")).unwrap();
        let time = fs::metadata(dir.join("b.ts")).unwrap().modified().unwrap();
        fs::File::options()
            .write(true)
            .open(dir.join("end.tmp"))
            .unwrap()
            .set_modified(time)
            .unwrap();
        fs::rename(dir.join("end.tmp"), dir.join("z/b.ts")).unwrap();
        fs::write(dir.join("end.tmp"), "new").unwrap();
        fs::rename(dir.join("end.tmp"), dir.join("end.ts")).unwrap();
        let expected = [
            ("b.ts", "rename"),
            ("d.ts", "rename"),
            ("end.ts", "change"),
            ("open.ts", "change"),
            ("z/b.ts", "change"),
        ]
        .map(|(path, kind)| (path.to_string(), kind.to_string()));
        for _ in 0..80 {
            if expected.iter().all(|e| events.lock().unwrap().contains(e)) {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(50));
        }
        let seen = events.lock().unwrap().clone();
        assert!(expected.iter().all(|e| seen.contains(e)), "{seen:?}");
        for name in ["b.ts", "d.ts"] {
            let change = (name.to_string(), "change".to_string());
            assert!(!seen.contains(&change), "{seen:?}");
        }
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn replacing_a_file_by_a_move_reports_its_new_content() {
        let dir = make_temp("lingua-watch-replace");
        fs::write(dir.join("a.ts"), "old").unwrap();
        std::thread::sleep(std::time::Duration::from_millis(1_500));
        let events = Arc::new(Mutex::new(Vec::<(String, String)>::new()));
        let sink = Arc::clone(&events);
        let registry = FsWatchRegistry::default();
        let started = registry.start_watch(
            "root",
            "",
            &dir,
            Arc::new(move |_, event| {
                let text = |key: &str| event[key].as_str().unwrap_or("").to_string();
                sink.lock()
                    .unwrap()
                    .push((text("relativePath"), text("eventType")));
            }),
        );
        assert!(started.is_string(), "{started}");
        fs::write(dir.join("a.tmp"), "new").unwrap();
        fs::rename(dir.join("a.tmp"), dir.join("a.ts")).unwrap();
        let expected = [("a.ts", "change"), ("a.ts", "rename")]
            .map(|(path, kind)| (path.to_string(), kind.to_string()));
        for _ in 0..60 {
            if expected.iter().all(|e| events.lock().unwrap().contains(e)) {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(50));
        }
        let seen = events.lock().unwrap().clone();
        assert!(expected.iter().all(|e| seen.contains(e)), "{seen:?}");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn only_the_close_button_closes_a_silent_page() {
        use rfd::MessageDialogResult as Choice;
        for language in ["es", "es-CO", "en-US", "fr"] {
            let copy = silent_page_copy(language);
            assert_eq!(
                copy.close == "Cerrar sin guardar",
                language.starts_with("es")
            );
            for closes in [Choice::No, Choice::Custom(copy.close.to_string())] {
                assert!(chose_to_close(&closes, copy), "{closes:?}");
            }
            for keeps in [
                Choice::Yes,
                Choice::Ok,
                Choice::Cancel,
                Choice::Custom(copy.keep.to_string()),
                Choice::Custom(copy.cancel.to_string()),
            ] {
                assert!(!chose_to_close(&keeps, copy), "{keeps:?}");
            }
        }
    }

    #[cfg(unix)]
    #[test]
    fn a_missing_dialog_program_is_noticed() {
        assert!(is_on_path("sh"));
        assert!(!is_on_path("lingua-no-such-program"));
    }

    #[test]
    fn regex_replace_supports_lookaround_backreferences_and_bounds_backtracking() {
        let (svc, root_id, project, user_data) = approved_project("lingua-fancy-regex");
        fs::write(
            project.join("sample.ts"),
            "const foo = 100px;\nconst dup = 'word word';\n",
        )
        .unwrap();

        // Lookahead + lookbehind preview and apply.
        let preview = svc
            .handle_invoke(
                "fs:replaceInFiles",
                &[
                    json!(root_id),
                    json!(""),
                    json!(r"(?<=\b)\d+(?=px)"),
                    json!("200"),
                    json!({ "regex": true, "caseSensitive": true }),
                ],
            )
            .unwrap()
            .unwrap();
        let files = preview.as_array().unwrap();
        assert_eq!(files.len(), 1);
        assert_eq!(files[0]["matches"][0]["replacement"], "200");
        assert!(
            files[0]["matches"][0]["replacedPreview"]
                .as_str()
                .unwrap()
                .contains("200px")
        );

        // Backreference (\1) preview and apply.
        let back_applied = svc
            .handle_invoke(
                "fs:applyReplaceInFile",
                &[
                    json!(root_id),
                    json!("sample.ts"),
                    json!(r"\b(\w+)\s+\1\b"),
                    json!("$1"),
                    json!({ "regex": true }),
                ],
            )
            .unwrap()
            .unwrap();
        assert_eq!(back_applied, json!({ "ok": true, "replaced": 1 }));
        assert!(
            fs::read_to_string(project.join("sample.ts"))
                .unwrap()
                .contains("const dup = 'word';")
        );

        // Catastrophic backtracking in fancy-regex VM stops safely with regexTimedOut / regex-timeout.
        fs::write(project.join("evil.txt"), format!("{}!", "a".repeat(35))).unwrap();
        let evil_preview = svc
            .handle_invoke(
                "fs:replaceInFiles",
                &[
                    json!(root_id),
                    json!(""),
                    json!(r"(a+)+\1$"),
                    json!("b"),
                    json!({ "regex": true }),
                ],
            )
            .unwrap()
            .unwrap();
        let evil_entry = evil_preview
            .as_array()
            .unwrap()
            .iter()
            .find(|e| e["relativePath"] == "evil.txt")
            .expect("evil.txt timeout entry");
        assert_eq!(evil_entry["regexTimedOut"], true);

        let evil_apply = svc
            .handle_invoke(
                "fs:applyReplaceInFile",
                &[
                    json!(root_id),
                    json!("evil.txt"),
                    json!(r"(a+)+\1$"),
                    json!("b"),
                    json!({ "regex": true }),
                ],
            )
            .unwrap()
            .unwrap();
        assert_eq!(evil_apply["reason"], "regex-timeout");

        let _ = fs::remove_dir_all(&project);
        let _ = fs::remove_dir_all(&user_data);
    }

    #[test]
    fn a_long_line_does_not_count_as_a_regex_timeout() {
        let line = "const alpha=bar(12em,$x);b.baz;return someLongIdentifier+value;".repeat(15_800);
        assert!((990_000..1_000_000).contains(&line.len()));
        // Generous, because this only checks that no limit but the clock stops the search.
        let deadline = Instant::now() + Duration::from_secs(120);
        for query in [
            r"(?<!\.)foo",
            r"(?!a)\d+px",
            r"\b(\w+)\s+\1\b",
            r"(\w+) \1",
            r"\d+px",
        ] {
            let pattern = compile_search_regex(query, true, true).unwrap();
            let mut matches = pattern.captures_iter(&line, deadline);
            assert!(matches.all(|m| m.is_ok()), "{query}");
        }
    }

    #[test]
    fn one_slow_search_stops_near_the_file_budget() {
        let line = "const alpha=bar(12em,$x);b.baz;return someLongIdentifier+value;".repeat(3_200);
        for query in [r"(?=.*zzz)const", r"(?!.*const)\w+"] {
            let pattern = compile_search_regex(query, true, true).unwrap();
            let started = Instant::now();
            let last = pattern
                .captures_iter(&line, started + REGEX_FILE_BUDGET)
                .last();
            assert!(matches!(last, Some(Err(_))), "{query}");
            assert!(started.elapsed() < REGEX_FILE_BUDGET * 2, "{query}");
        }
    }

    #[test]
    fn stepping_through_a_line_finds_what_the_engine_finds() {
        let line = "a1 áé a1a1  x\u{301}foo bar bar, ab";
        let deadline = Instant::now() + Duration::from_secs(60);
        for (query, is_linear) in [
            (r"\w+", true),
            (r"(?=\w)", true),
            (r"(?<=a)\d?", false),
            (r"(?<!b)", false),
            (r"(\w+) \1", false),
            (r"(?!a)\w*", false),
            (r"^(?=a)|(?<=b)$", false),
        ] {
            let pattern = compile_search_regex(query, true, true).unwrap();
            assert_eq!(pattern.is_linear, is_linear, "{query}");
            let range = |caps: FancyCaptures<'_, str>| {
                let found = caps.get(0).unwrap();
                (found.start(), found.end())
            };
            let engine: Vec<_> = pattern
                .regex
                .captures_iter(line)
                .map(|caps| range(caps.unwrap()))
                .collect();
            let stepped: Vec<_> = pattern
                .captures_iter(line, deadline)
                .map(|caps| range(caps.ok().unwrap()))
                .collect();
            assert_eq!(stepped, engine, "{query}");
            assert!(!engine.is_empty(), "{query}");
        }
    }

    #[test]
    fn only_the_button_that_acts_counts_in_every_dialog() {
        use rfd::MessageDialogResult::{Cancel, Custom};
        let pressed = |label: &str| Custom(label.to_string());
        for language in ["en", "es"] {
            for copy in [
                build_delete_dialog_copy("a.ts", false, language),
                build_profile_replace_dialog_copy(1, 1, language),
                build_recovery_reset_dialog_copy("factory", language),
            ] {
                let confirm = &copy.confirm_label;
                assert!(is_confirmed(&pressed(confirm), confirm));
                assert!(!is_confirmed(&pressed(&copy.cancel_label), confirm));
                assert!(!is_confirmed(&Cancel, confirm));
            }
            let files = ["a.ts".to_string()];
            for copy in [
                build_close_app_dialog_copy(&files, language),
                build_close_tab_dialog_copy("a.ts", language),
            ] {
                let choice =
                    |result| three_way_choice(&result, &copy.primary_label, &copy.secondary_label);
                assert_eq!(choice(pressed(&copy.primary_label)), 0);
                assert_eq!(choice(pressed(&copy.secondary_label)), 1);
                assert_eq!(choice(pressed(&copy.cancel_label)), 2);
                assert_eq!(choice(Cancel), 2);
            }
            let copy = silent_page_copy(language);
            assert!(chose_to_close(&pressed(copy.close), copy));
            assert!(!chose_to_close(&pressed(copy.keep), copy));
            assert!(!chose_to_close(&pressed(copy.cancel), copy));
            assert!(!chose_to_close(&Cancel, copy));
        }
    }

    #[test]
    fn the_windows_quit_prompt_asks_a_question() {
        for (language, question) in [
            ("en", "Do you want to save before closing?"),
            ("es", "¿Quieres guardar antes de cerrar?"),
        ] {
            let mut copy = build_close_app_dialog_copy(&["a.ts".to_string()], language);
            ask_to_save(&mut copy, language);
            assert_eq!(copy.detail, format!("a.ts\n\n{question}"));
        }
    }

    #[test]
    fn native_dialog_copy_matches_the_electron_catalogs() {
        let catalogs = [
            (
                "en-US",
                include_str!("../../../src/renderer/i18n/locales/en/common.json"),
            ),
            (
                "es-CO",
                include_str!("../../../src/renderer/i18n/locales/es/common.json"),
            ),
        ];
        for (language, catalog) in catalogs {
            let catalog: Value = serde_json::from_str(catalog).unwrap();
            let t = |key: &str, vars: &[(&str, &str)]| {
                let text = catalog[key].as_str().expect(key).to_string();
                vars.iter().fold(text, |text, (name, value)| {
                    text.replace(&format!("{{{{{name}}}}}"), value)
                })
            };

            for (is_directory, detail) in [(false, "file"), (true, "directory")] {
                assert_eq!(
                    build_delete_dialog_copy("a.ts", is_directory, language),
                    ConfirmDialogCopy {
                        title: t("dialogs.delete.title", &[]),
                        message: t("dialogs.delete.message", &[("name", "a.ts")]),
                        detail: t(&format!("dialogs.delete.detail.{detail}"), &[]),
                        confirm_label: t("dialogs.actions.delete", &[]),
                        cancel_label: t("dialogs.actions.cancel", &[]),
                    }
                );
            }

            let files = ["a.ts".to_string(), "b.ts".to_string()];
            for (count, plural) in [(1, "one"), (2, "other")] {
                assert_eq!(
                    build_close_app_dialog_copy(&files[..count], language),
                    ThreeWayDialogCopy {
                        title: t("dialogs.closeApp.title", &[]),
                        message: t(
                            &format!("dialogs.closeApp.message_{plural}"),
                            &[("count", &count.to_string())]
                        ),
                        detail: files[..count].join(", "),
                        primary_label: t("dialogs.actions.saveAll", &[]),
                        secondary_label: t("dialogs.actions.discard", &[]),
                        cancel_label: t("dialogs.actions.cancel", &[]),
                    }
                );
            }

            assert_eq!(
                build_close_tab_dialog_copy("a.ts", language),
                ThreeWayDialogCopy {
                    title: t("dialogs.closeTab.title", &[]),
                    message: t("dialogs.closeTab.message", &[("name", "a.ts")]),
                    detail: t("dialogs.closeTab.detail", &[]),
                    primary_label: t("dialogs.actions.save", &[]),
                    secondary_label: t("dialogs.actions.discard", &[]),
                    cancel_label: t("dialogs.actions.cancel", &[]),
                }
            );

            assert_eq!(
                build_profile_replace_dialog_copy(3, 2, language),
                ConfirmDialogCopy {
                    title: t("profile.replaceConfirm.title", &[]),
                    message: t("profile.replaceConfirm.message", &[]),
                    detail: t(
                        "profile.replaceConfirm.detail",
                        &[("snippets", "3"), ("envVars", "2")]
                    ),
                    confirm_label: t("profile.replaceConfirm.replace", &[]),
                    cancel_label: t("profile.replaceConfirm.cancel", &[]),
                }
            );

            for scope in ["settings", "snippets", "envVars", "session", "factory"] {
                let label = t(&format!("recovery.scope.{scope}"), &[]);
                let hint = t(&format!("recovery.action.{scope}.hint"), &[]);
                assert_eq!(
                    build_recovery_reset_dialog_copy(scope, language),
                    ConfirmDialogCopy {
                        title: t("recovery.confirm.title", &[("scope", &label)]),
                        message: t("recovery.confirm.message", &[]),
                        detail: t("recovery.confirm.detail", &[("hint", &hint)]),
                        confirm_label: t("recovery.confirm.reset", &[]),
                        cancel_label: t("recovery.confirm.cancel", &[]),
                    }
                );
            }
        }
    }

    #[test]
    fn regex_replace_aligns_trailing_newlines_alternation_and_safety_caps() {
        let (svc, root_id, project, user_data) = approved_project("lingua-regex-safety");

        // Preview and apply agree on trailing-newline empty-line matches (^$).
        fs::write(project.join("nl.txt"), "foo\n").unwrap();
        let preview = svc
            .handle_invoke(
                "fs:replaceInFiles",
                &[
                    json!(root_id),
                    json!(""),
                    json!("^$"),
                    json!("x"),
                    json!({ "regex": true }),
                ],
            )
            .unwrap()
            .unwrap();
        let nl_entry = preview
            .as_array()
            .unwrap()
            .iter()
            .find(|e| e["relativePath"] == "nl.txt")
            .expect("nl.txt preview");
        assert_eq!(nl_entry["totalMatches"], 1);
        let applied = svc
            .handle_invoke(
                "fs:applyReplaceInFile",
                &[
                    json!(root_id),
                    json!("nl.txt"),
                    json!("^$"),
                    json!("x"),
                    json!({ "regex": true }),
                ],
            )
            .unwrap()
            .unwrap();
        assert_eq!(applied, json!({ "ok": true, "replaced": 1 }));
        assert_eq!(
            fs::read_to_string(project.join("nl.txt")).unwrap(),
            "foo\nx"
        );

        // Case-insensitive alternation applies to every branch, not only the first.
        fs::write(project.join("alt.txt"), "BAR\n").unwrap();
        let alt_applied = svc
            .handle_invoke(
                "fs:applyReplaceInFile",
                &[
                    json!(root_id),
                    json!("alt.txt"),
                    json!("foo|bar"),
                    json!("ok"),
                    json!({ "regex": true, "caseSensitive": false }),
                ],
            )
            .unwrap()
            .unwrap();
        assert_eq!(alt_applied, json!({ "ok": true, "replaced": 1 }));

        // Oversized fancy-regex VM program is rejected at compile time by max_prog_size.
        let complex_pattern = "a(?=a)".repeat(4_000);
        let complex_res = svc
            .handle_invoke(
                "fs:applyReplaceInFile",
                &[
                    json!(root_id),
                    json!("alt.txt"),
                    json!(complex_pattern),
                    json!("x"),
                    json!({ "regex": true }),
                ],
            )
            .unwrap()
            .unwrap();
        assert_eq!(complex_res["reason"], "invalid-regex");

        // Oversized query (> 65_536 bytes) is rejected without compiling.
        let huge_query = "a".repeat(70_000);
        let huge_res = svc
            .handle_invoke(
                "fs:applyReplaceInFile",
                &[
                    json!(root_id),
                    json!("alt.txt"),
                    json!(huge_query),
                    json!("x"),
                    json!({ "regex": true }),
                ],
            )
            .unwrap()
            .unwrap();
        assert_eq!(huge_res["reason"], "invalid-regex");

        // Preview breaks early on tooManyMatches instead of counting every match in a huge file.
        fs::write(project.join("many.txt"), "a".repeat(8_000)).unwrap();
        let many_preview = svc
            .handle_invoke(
                "fs:replaceInFiles",
                &[
                    json!(root_id),
                    json!(""),
                    json!("a"),
                    json!("b"),
                    json!({ "regex": true }),
                ],
            )
            .unwrap()
            .unwrap();
        let many_entry = many_preview
            .as_array()
            .unwrap()
            .iter()
            .find(|e| e["relativePath"] == "many.txt")
            .expect("many.txt preview");
        assert_eq!(many_entry["tooManyMatches"], true);
        assert_eq!(many_entry["totalMatches"], MAX_PROJECT_REPLACE_MATCHES + 1);

        // Preview caps timed-out files across the project at 3 (MAX_REGEX_TIMEOUTS).
        let evil_content = format!("{}!", "a".repeat(35));
        for i in 0..5 {
            fs::write(project.join(format!("evil_{i}.txt")), &evil_content).unwrap();
        }
        let timeout_preview = svc
            .handle_invoke(
                "fs:replaceInFiles",
                &[
                    json!(root_id),
                    json!(""),
                    json!(r"(a+)+\1$"),
                    json!("b"),
                    json!({ "regex": true }),
                ],
            )
            .unwrap()
            .unwrap();
        let timed_out_count = timeout_preview
            .as_array()
            .unwrap()
            .iter()
            .filter(|e| e["regexTimedOut"] == true)
            .count();
        assert_eq!(timed_out_count, 3);

        let _ = fs::remove_dir_all(&project);
        let _ = fs::remove_dir_all(&user_data);
    }
}
