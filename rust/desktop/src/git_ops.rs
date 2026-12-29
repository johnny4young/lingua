use std::collections::{HashMap, HashSet};
use std::fs::{self, OpenOptions};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex, OnceLock};
use std::thread;
use std::time::{Duration, Instant};

use notify::{Event, EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use serde_json::{Value, json};

use crate::fs_ops::{PushSender, reveal_path_in_os};
use crate::fs_permissions::{
    FsSandbox, normalize_lexical_path, real_parent_path, without_macos_temp_firmlink,
};

const MAX_DIFF_BYTES: usize = 2 * 1024 * 1024;
const MAX_CHANGED_PATHS: usize = 5_000;
const GIT_TIMEOUT: Duration = Duration::from_secs(5);
const MAX_GIT_STDOUT_BYTES: usize = MAX_DIFF_BYTES + 1;

/// Settings that change query results but cannot run code. Queries read no other user
/// configuration, and repositories owned by someone else need `safe.directory`.
const FORWARDED_USER_CONFIG: &str = r"^(safe\.directory|core\.(autocrlf|eol|excludesfile))$";

const GIT_ENV_ALLOWLIST: &[&str] = &[
    "PATH",
    "HOME",
    "USERPROFILE",
    "HOMEDRIVE",
    "HOMEPATH",
    "SYSTEMROOT",
    "WINDIR",
    "COMSPEC",
    "TMPDIR",
    "TEMP",
    "TMP",
    "LANG",
    "LC_ALL",
    "LC_CTYPE",
];

fn git_null_file() -> &'static str {
    if cfg!(target_os = "windows") {
        "NUL"
    } else {
        "/dev/null"
    }
}

fn supports_safe_queries(version: &str) -> bool {
    let Some(rest) = version.strip_prefix("git version ") else {
        return false;
    };
    let mut parts = rest.split('.');
    let major: u32 = parts.next().and_then(|s| s.parse().ok()).unwrap_or(0);
    let minor: u32 = parts
        .next()
        .and_then(|s| {
            let digits: String = s.chars().take_while(|c| c.is_ascii_digit()).collect();
            digits.parse().ok()
        })
        .unwrap_or(0);
    major > 2 || (major == 2 && minor >= 36)
}

struct GitOutput {
    status_code: i32,
    stdout: Vec<u8>,
    /// The output reached the cap, which also makes git fail with a closed pipe.
    is_cut: bool,
}

type GitConfig = Vec<(String, String)>;

static USER_CONFIG: Mutex<Option<GitConfig>> = Mutex::new(None);

fn user_config(refresh: bool) -> GitConfig {
    let mut cached = USER_CONFIG.lock().expect("git user config mutex");
    if refresh {
        *cached = None;
    }
    cached.get_or_insert_with(read_user_config).clone()
}

fn read_user_config() -> GitConfig {
    ["--system", "--global"]
        .into_iter()
        .filter_map(|scope| {
            let mut cmd = Command::new("git");
            cmd.env_clear();
            cmd.args(["config", scope, "--includes", "-z", "--get-regexp"])
                .arg(FORWARDED_USER_CONFIG);
            run_git_command(cmd).filter(|out| out.status_code == 0)
        })
        .flat_map(|out| {
            String::from_utf8_lossy(&out.stdout)
                .split('\0')
                .filter(|entry| !entry.is_empty())
                .map(|entry| {
                    let (key, value) = entry.split_once('\n').unwrap_or((entry, ""));
                    (key.to_string(), value.to_string())
                })
                .collect::<Vec<_>>()
        })
        .collect()
}

/// The entries of a NUL-separated list, without one that the output cap cut short.
fn whole_entries(stdout: &[u8], is_cut: bool) -> (String, bool) {
    let end = match is_cut {
        true => stdout.iter().rposition(|b| *b == 0).map_or(0, |at| at + 1),
        false => stdout.len(),
    };
    (String::from_utf8_lossy(&stdout[..end]).into_owned(), is_cut)
}

fn run_git_raw(
    args: &[&str],
    cwd: Option<&Path>,
    extra_config: &[(String, String)],
) -> Option<GitOutput> {
    let mut cmd = Command::new("git");
    cmd.env_clear();
    cmd.args([
        "--no-pager",
        "--no-replace-objects",
        "--literal-pathspecs",
        "-c",
        "core.fsmonitor=false",
        "-c",
        &format!("core.hooksPath={}", git_null_file()),
        "-c",
        "core.untrackedCache=false",
        "-c",
        "core.pager=cat",
        "-c",
        "core.sshCommand=false",
        "-c",
        "diff.external=",
        "-c",
        "submodule.recurse=false",
        "-c",
        "protocol.allow=never",
    ]);
    cmd.args(args);
    if let Some(dir) = cwd {
        cmd.current_dir(dir);
    }
    cmd.env("GIT_CONFIG_NOSYSTEM", "1");
    cmd.env("GIT_CONFIG_SYSTEM", git_null_file());
    cmd.env("GIT_CONFIG_GLOBAL", git_null_file());
    cmd.env("GIT_OPTIONAL_LOCKS", "0");
    cmd.env("GIT_NO_LAZY_FETCH", "1");
    // Git ignores `safe.directory` in repository settings, so it never competes with them.
    let mut config = user_config(false);
    config.retain(|(key, _)| key == "safe.directory");
    config.extend_from_slice(extra_config);
    cmd.env("GIT_CONFIG_COUNT", config.len().to_string());
    for (idx, (key, value)) in config.iter().enumerate() {
        cmd.env(format!("GIT_CONFIG_KEY_{idx}"), key);
        cmd.env(format!("GIT_CONFIG_VALUE_{idx}"), value);
    }
    run_git_command(cmd)
}

fn run_git_command(mut cmd: Command) -> Option<GitOutput> {
    for key in GIT_ENV_ALLOWLIST {
        if let Ok(val) = std::env::var(key) {
            cmd.env(key, val);
        }
    }
    cmd.env("GIT_TERMINAL_PROMPT", "0");
    cmd.stdin(Stdio::null());
    cmd.stdout(Stdio::piped());
    cmd.stderr(Stdio::null());

    let mut child = cmd.spawn().ok()?;
    let stdout_pipe = child.stdout.take()?;
    let reader = thread::spawn(move || {
        let mut buf = Vec::new();
        let _ = stdout_pipe
            .take(MAX_GIT_STDOUT_BYTES as u64)
            .read_to_end(&mut buf);
        buf
    });

    let deadline = Instant::now() + GIT_TIMEOUT;
    let status_code = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status.code().unwrap_or(-1),
            Ok(None) => {
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    let _ = reader.join();
                    return None;
                }
                thread::sleep(Duration::from_millis(10));
            }
            Err(_) => {
                let _ = child.kill();
                let _ = child.wait();
                let _ = reader.join();
                return None;
            }
        }
    };
    let stdout = reader.join().unwrap_or_default();
    Some(GitOutput {
        status_code,
        is_cut: stdout.len() >= MAX_GIT_STDOUT_BYTES,
        stdout,
    })
}

fn read_working_tree_file_safe(path: &Path) -> Vec<u8> {
    let Ok(meta) = fs::symlink_metadata(path) else {
        return Vec::new();
    };
    if meta.file_type().is_symlink() {
        // Return the symlink target text rather than following an out-of-scope symlink.
        return fs::read_link(path)
            .map(|target| target.to_string_lossy().into_owned().into_bytes())
            .unwrap_or_default();
    }
    if !meta.is_file() {
        return Vec::new();
    }
    let mut opts = OpenOptions::new();
    opts.read(true);
    #[cfg(target_os = "macos")]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.custom_flags(0x0100); // O_NOFOLLOW
    }
    #[cfg(all(target_os = "linux", target_arch = "x86_64"))]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.custom_flags(0o400_000); // O_NOFOLLOW
    }
    #[cfg(all(target_os = "linux", target_arch = "aarch64"))]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.custom_flags(0o100_000); // O_NOFOLLOW
    }
    let Ok(file) = opts.open(path) else {
        return Vec::new();
    };
    let mut buf = Vec::new();
    let _ = file.take((MAX_DIFF_BYTES + 1) as u64).read_to_end(&mut buf);
    buf
}

/// The user settings that the repository does not set itself, which would otherwise lose
/// to them, plus filter overrides: enumerate any repo-defined `filter.*` drivers and neutralize them so `git status`
/// and `git diff` can never execute untrusted clean/smudge/process filters.
fn read_config_overrides(cwd: &Path) -> Option<Vec<(String, String)>> {
    let out = run_git_raw(
        &[
            "config",
            "-z",
            "--name-only",
            "--get-regexp",
            r"^((filter|include|includeif)\.|core\.(autocrlf|eol|excludesfile)$)",
        ],
        Some(cwd),
        &[],
    )?;
    // Status 1 means that no key matched.
    if !matches!(out.status_code, 0 | 1) {
        return None;
    }
    let text = String::from_utf8_lossy(&out.stdout);
    let mut drivers = HashSet::new();
    for key in text.split('\0').filter(|k| !k.is_empty()) {
        if let Some(rest) = key.strip_prefix("filter.")
            && let Some((name, _)) = rest.rsplit_once('.')
            && !name.is_empty()
        {
            drivers.insert(name.to_string());
        }
    }
    let mut overrides = user_config(false);
    overrides.retain(|(key, _)| key != "safe.directory" && !text.split('\0').any(|k| k == key));
    for name in drivers {
        overrides.push((format!("filter.{name}.clean"), String::new()));
        overrides.push((format!("filter.{name}.smudge"), String::new()));
        overrides.push((format!("filter.{name}.process"), String::new()));
        overrides.push((format!("filter.{name}.required"), "false".to_string()));
    }
    Some(overrides)
}

fn validate_repo_relative_path(repo_root: &Path, raw_file_path: &str) -> Option<(PathBuf, String)> {
    let abs_root = fs::canonicalize(repo_root).ok()?;
    let candidate = Path::new(raw_file_path);
    let resolved_abs = if candidate.is_absolute() {
        normalize_lexical_path(candidate)
    } else {
        normalize_lexical_path(&repo_root.join(candidate))
    };
    let abs_target = real_parent_path(&resolved_abs).unwrap_or_else(|| resolved_abs.clone());
    let rel = abs_target
        .strip_prefix(&abs_root)
        .or_else(|_| resolved_abs.strip_prefix(normalize_lexical_path(repo_root)))
        .ok()?;
    let rel_str = rel.to_string_lossy().replace('\\', "/");
    if rel_str.is_empty() || rel_str.starts_with("..") || rel_str.contains('\0') {
        return None;
    }
    Some((abs_target, rel_str))
}

struct HeadWatcherEntry {
    _watcher: RecommendedWatcher,
}

pub struct GitService {
    sandbox: Arc<FsSandbox>,
    push: PushSender,
    head_watchers: Mutex<HashMap<String, HeadWatcherEntry>>,
    safe_git_version: OnceLock<Option<String>>,
    pub allow_reveal: bool,
}

impl GitService {
    pub fn new(sandbox: Arc<FsSandbox>, push: PushSender) -> Self {
        Self {
            sandbox,
            push,
            head_watchers: Mutex::new(HashMap::new()),
            safe_git_version: OnceLock::new(),
            allow_reveal: true,
        }
    }

    pub fn stop_all(&self) {
        self.head_watchers
            .lock()
            .expect("head_watchers mutex")
            .clear();
    }

    fn safe_version(&self) -> Option<&str> {
        self.safe_git_version
            .get_or_init(|| self.detect_version().filter(|v| supports_safe_queries(v)))
            .as_deref()
    }

    pub fn handle_invoke(&self, channel: &str, args: &[Value]) -> Option<Result<Value, String>> {
        match channel {
            "git:detect" => Some(Ok(self.detect(args))),
            "git:status" => Some(Ok(self.status(args))),
            "git:diff" => Some(Ok(self.diff(args))),
            "git:changes" => Some(Ok(self.changes(args))),
            "git:reveal" => Some(Ok(self.reveal(args))),
            "git:watch-head" => Some(Ok(self.watch_head(args))),
            "git:unwatch-head" => Some(Ok(self.unwatch_head(args))),
            _ => None,
        }
    }

    fn is_approved_git_scope(&self, absolute_path: &Path) -> bool {
        if self.sandbox.is_blocked_lexical_or_real(absolute_path) {
            return false;
        }
        self.sandbox.path_intersects_approved_scope(absolute_path)
    }

    fn is_approved_git_file(&self, repo_root: &Path, raw_file_path: &str) -> bool {
        let candidate = Path::new(raw_file_path);
        let abs_file = if candidate.is_absolute() {
            normalize_lexical_path(candidate)
        } else {
            normalize_lexical_path(&repo_root.join(candidate))
        };
        if self.sandbox.is_blocked_lexical_or_real(&abs_file) {
            return false;
        }
        self.sandbox.path_inside_approved_scope(&abs_file)
    }

    fn detect_version(&self) -> Option<String> {
        let out = run_git_raw(&["--version"], None, &[])?;
        if out.status_code != 0 {
            return None;
        }
        let version = String::from_utf8_lossy(&out.stdout).trim().to_string();
        if version.is_empty() {
            None
        } else {
            Some(version)
        }
    }

    fn detect(&self, args: &[Value]) -> Value {
        let Some(version) = self.safe_version() else {
            return json!({ "installed": false });
        };

        let folder = args
            .first()
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty());
        let Some(folder_str) = folder else {
            return json!({ "installed": true, "version": version });
        };
        let folder_path = Path::new(folder_str);
        if !self.is_approved_git_scope(folder_path) {
            return json!({ "installed": true, "version": version });
        }

        // Opening a project is the moment to notice an edited user configuration.
        user_config(true);
        let Some(top_out) = run_git_raw(&["rev-parse", "--show-toplevel"], Some(folder_path), &[])
        else {
            return json!({ "installed": true, "version": version });
        };
        if top_out.status_code != 0 {
            return json!({ "installed": true, "version": version });
        }
        let raw_repo_root = String::from_utf8_lossy(&top_out.stdout).trim().to_string();
        if raw_repo_root.is_empty() {
            return json!({ "installed": true, "version": version });
        }
        let repo_root = without_macos_temp_firmlink(Path::new(&raw_repo_root))
            .to_string_lossy()
            .into_owned();

        let branch = read_branch_name(Path::new(&repo_root));
        let mut out = json!({
            "installed": true,
            "version": version,
            "repoRoot": repo_root,
        });
        if let Some(b) = branch {
            out["branch"] = Value::String(b);
        }
        out
    }

    fn status(&self, args: &[Value]) -> Value {
        if self.safe_version().is_none() {
            return json!({ "status": "unknown" });
        }
        let (Some(repo_str), Some(file_str)) = (
            args.first()
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty()),
            args.get(1)
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty()),
        ) else {
            return json!({ "status": "unknown" });
        };
        let repo_root = Path::new(repo_str);
        if !self.is_approved_git_scope(repo_root) || !self.is_approved_git_file(repo_root, file_str)
        {
            return json!({ "status": "unknown" });
        }
        let Some((canonical, rel_path)) = validate_repo_relative_path(repo_root, file_str) else {
            return json!({ "status": "unknown" });
        };
        let Some(overrides) = read_config_overrides(repo_root) else {
            return json!({ "status": "unknown" });
        };

        let Some(out) = run_git_raw(
            &[
                "status",
                "--porcelain=v1",
                "-z",
                "--untracked-files=all",
                "--ignore-submodules=all",
                "--",
                &rel_path,
            ],
            Some(repo_root),
            &overrides,
        ) else {
            return json!({ "status": "unknown" });
        };
        if out.status_code != 0 {
            return json!({ "status": "unknown" });
        }

        let text = String::from_utf8_lossy(&out.stdout);
        let first_entry = text.split('\0').find(|e| !e.is_empty());
        let canonical_str = canonical.to_string_lossy().into_owned();

        let Some(entry) = first_entry else {
            return json!({
                "status": "clean",
                "insertions": 0,
                "deletions": 0,
                "canonicalPath": canonical_str,
            });
        };

        if entry.starts_with("?? ") {
            return json!({
                "status": "untracked",
                "canonicalPath": canonical_str,
            });
        }

        let (insertions, deletions) = read_numstat(repo_root, &rel_path, &overrides);
        json!({
            "status": "modified",
            "insertions": insertions,
            "deletions": deletions,
            "canonicalPath": canonical_str,
        })
    }

    fn diff(&self, args: &[Value]) -> Value {
        let empty = json!({
            "originalContent": "",
            "modifiedContent": "",
            "truncated": false,
        });
        if self.safe_version().is_none() {
            return empty;
        }
        let (Some(repo_str), Some(file_str)) = (
            args.first()
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty()),
            args.get(1)
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty()),
        ) else {
            return empty;
        };
        let repo_root = Path::new(repo_str);
        if !self.is_approved_git_scope(repo_root) || !self.is_approved_git_file(repo_root, file_str)
        {
            return empty;
        }
        let Some((canonical, rel_path)) = validate_repo_relative_path(repo_root, file_str) else {
            return empty;
        };
        let Some(overrides) = read_config_overrides(repo_root) else {
            return empty;
        };

        let mut truncated = false;
        let head_spec = format!("HEAD:{rel_path}");
        let original_bytes = run_git_raw(
            &["show", "--no-ext-diff", "--no-textconv", &head_spec],
            Some(repo_root),
            &overrides,
        )
        .filter(|o| o.status_code == 0 || o.is_cut)
        .map(|o| o.stdout)
        .unwrap_or_default();
        let original_content = truncate_utf8(&original_bytes, MAX_DIFF_BYTES, &mut truncated);

        let modified_bytes = read_working_tree_file_safe(&canonical);
        let modified_content = truncate_utf8(&modified_bytes, MAX_DIFF_BYTES, &mut truncated);

        json!({
            "originalContent": original_content,
            "modifiedContent": modified_content,
            "truncated": truncated,
        })
    }

    fn changes(&self, args: &[Value]) -> Value {
        if self.safe_version().is_none() {
            return Value::Null;
        }
        let (Some(repo_str), Some(folder_str)) = (
            args.first()
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty()),
            args.get(1)
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty()),
        ) else {
            return Value::Null;
        };
        let repo_root = Path::new(repo_str);
        if !self.is_approved_git_scope(repo_root) {
            return Value::Null;
        }
        let folder_candidate = Path::new(folder_str);
        let folder_abs = if folder_candidate.is_absolute() {
            normalize_lexical_path(folder_candidate)
        } else {
            normalize_lexical_path(&repo_root.join(folder_candidate))
        };
        if self.sandbox.is_path_blocked(&folder_abs)
            || !self.sandbox.real_path_inside_approved_scope(&folder_abs)
        {
            return Value::Null;
        }

        let Some(overrides) = read_config_overrides(repo_root) else {
            return Value::Null;
        };
        let Some(out) = run_git_raw(
            &[
                "status",
                "--porcelain=v1",
                "-z",
                "--untracked-files=normal",
                "--ignore-submodules=all",
            ],
            Some(repo_root),
            &overrides,
        ) else {
            return Value::Null;
        };
        if out.status_code != 0 && !out.is_cut {
            return Value::Null;
        }

        let Ok(real_repo) = fs::canonicalize(repo_root) else {
            return Value::Null;
        };
        let Ok(real_folder) = fs::canonicalize(&folder_abs) else {
            return Value::Null;
        };
        let folder_rel_prefix = real_folder
            .strip_prefix(&real_repo)
            .ok()
            .map(|p| p.to_string_lossy().replace('\\', "/"))
            .unwrap_or_default();

        let (text, mut truncated) = whole_entries(&out.stdout, out.is_cut);
        let tokens: Vec<&str> = text.split('\0').collect();
        let mut paths = Vec::new();
        let mut idx = 0;

        while idx < tokens.len() {
            let entry = tokens[idx];
            idx += 1;
            if entry.len() < 4 {
                continue;
            }
            let code = &entry[..2];
            let raw_path = &entry[3..];
            // Renames/copies emit an extra NUL-terminated original path.
            if code.starts_with('R') || code.starts_with('C') {
                idx += 1;
            }
            let status = if code == "??" {
                "untracked"
            } else {
                "modified"
            };
            let rel_to_folder = if folder_rel_prefix.is_empty() {
                Some(raw_path.to_string())
            } else if raw_path == folder_rel_prefix {
                Some(String::new())
            } else {
                raw_path
                    .strip_prefix(&format!("{folder_rel_prefix}/"))
                    .map(str::to_string)
            };
            let Some(rel) = rel_to_folder else {
                continue;
            };
            if paths.len() >= MAX_CHANGED_PATHS {
                truncated = true;
                break;
            }
            paths.push(json!({ "path": rel, "status": status }));
        }

        json!({
            "paths": paths,
            "truncated": truncated,
        })
    }

    fn reveal(&self, args: &[Value]) -> Value {
        let Some(repo_str) = args
            .first()
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
        else {
            return Value::Bool(false);
        };
        let repo_path = Path::new(repo_str);
        if !self.is_approved_git_scope(repo_path) || fs::metadata(repo_path).is_err() {
            return Value::Bool(false);
        }
        if !self.allow_reveal {
            return Value::Bool(true);
        }
        Value::Bool(reveal_path_in_os(repo_path))
    }

    fn watch_head(&self, args: &[Value]) -> Value {
        if self.safe_version().is_none() {
            return json!({ "ok": false });
        }
        let Some(repo_str) = args
            .first()
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
        else {
            return json!({ "ok": false });
        };
        let repo_root = Path::new(repo_str);
        if !self.is_approved_git_scope(repo_root) {
            return json!({ "ok": false });
        }
        let watcher_key = normalize_watcher_key(repo_root);

        if self
            .head_watchers
            .lock()
            .expect("head_watchers mutex")
            .contains_key(&watcher_key)
        {
            return json!({ "ok": true });
        }

        let Some(git_dir_out) = run_git_raw(&["rev-parse", "--git-dir"], Some(repo_root), &[])
        else {
            return json!({ "ok": false });
        };
        if git_dir_out.status_code != 0 {
            return json!({ "ok": false });
        }
        let git_dir_raw = String::from_utf8_lossy(&git_dir_out.stdout)
            .trim()
            .to_string();
        if git_dir_raw.is_empty() {
            return json!({ "ok": false });
        }
        let git_dir = if Path::new(&git_dir_raw).is_absolute() {
            PathBuf::from(&git_dir_raw)
        } else {
            repo_root.join(&git_dir_raw)
        };
        if self.sandbox.is_blocked_lexical_or_real(&git_dir) {
            return json!({ "ok": false });
        }

        let last_branch = Arc::new(Mutex::new(read_branch_name(repo_root)));
        let repo_owned = repo_str.to_string();
        let repo_path_owned = repo_root.to_path_buf();
        let push = Arc::clone(&self.push);

        let watcher_res = notify::recommended_watcher(move |res: Result<Event, notify::Error>| {
            let event = match res {
                Ok(ev) => ev,
                Err(err) => {
                    push(
                        "git:on-head-watcher-failed",
                        json!({ "repoRoot": repo_owned, "errorMessage": err.to_string() }),
                    );
                    return;
                }
            };
            if !matches!(
                event.kind,
                EventKind::Create(_) | EventKind::Modify(_) | EventKind::Remove(_)
            ) {
                return;
            }
            let mut saw_head = false;
            let mut saw_index = false;
            for p in &event.paths {
                let name = p.file_name().and_then(|n| n.to_str()).unwrap_or("");
                if name == "HEAD" || p.components().any(|c| c.as_os_str() == "refs") {
                    saw_head = true;
                }
                if name == "index" {
                    saw_index = true;
                }
            }
            if saw_head {
                let new_branch = read_branch_name(&repo_path_owned);
                let commit = read_head_commit(&repo_path_owned);
                let mut prev = last_branch.lock().expect("last_branch mutex");
                let branch_changed = *prev != new_branch;
                *prev = new_branch.clone();
                let mut payload = json!({
                    "repoRoot": repo_owned,
                    "branch": new_branch.map(Value::String).unwrap_or(Value::Null),
                    "branchChanged": branch_changed,
                });
                if let Some(sha) = commit {
                    payload["commit"] = Value::String(sha);
                }
                push("git:on-head-changed", payload);
            }
            if saw_index {
                push("git:on-index-changed", json!({ "repoRoot": repo_owned }));
            }
        });

        let mut watcher = match watcher_res {
            Ok(w) => w,
            Err(_) => return json!({ "ok": false }),
        };
        if watcher
            .watch(&git_dir, RecursiveMode::NonRecursive)
            .is_err()
        {
            return json!({ "ok": false });
        }
        let refs_heads = git_dir.join("refs").join("heads");
        if refs_heads.is_dir() {
            let _ = watcher.watch(&refs_heads, RecursiveMode::Recursive);
        }

        self.head_watchers
            .lock()
            .expect("head_watchers mutex")
            .insert(watcher_key, HeadWatcherEntry { _watcher: watcher });

        json!({ "ok": true })
    }

    fn unwatch_head(&self, args: &[Value]) -> Value {
        let Some(repo_str) = args
            .first()
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
        else {
            return json!({ "ok": false });
        };
        let key = normalize_watcher_key(Path::new(repo_str));
        self.head_watchers
            .lock()
            .expect("head_watchers mutex")
            .remove(&key);
        json!({ "ok": true })
    }
}

fn normalize_watcher_key(repo_root: &Path) -> String {
    let norm = normalize_lexical_path(repo_root);
    let text = norm.to_string_lossy();
    if cfg!(any(target_os = "windows", target_os = "macos")) {
        text.to_ascii_lowercase()
    } else {
        text.into_owned()
    }
}

fn read_branch_name(repo_root: &Path) -> Option<String> {
    let out = run_git_raw(&["symbolic-ref", "--short", "HEAD"], Some(repo_root), &[])?;
    if out.status_code != 0 {
        return None;
    }
    let name = String::from_utf8_lossy(&out.stdout).trim().to_string();
    if name.is_empty() { None } else { Some(name) }
}

fn read_head_commit(repo_root: &Path) -> Option<String> {
    let out = run_git_raw(&["rev-parse", "--short", "HEAD"], Some(repo_root), &[])?;
    if out.status_code != 0 {
        return None;
    }
    let sha = String::from_utf8_lossy(&out.stdout).trim().to_string();
    if sha.is_empty() { None } else { Some(sha) }
}

fn read_numstat(repo_root: &Path, rel_path: &str, overrides: &[(String, String)]) -> (u64, u64) {
    let Some(out) = run_git_raw(
        &[
            "diff",
            "--no-ext-diff",
            "--no-textconv",
            "--ignore-submodules=all",
            "--numstat",
            "HEAD",
            "--",
            rel_path,
        ],
        Some(repo_root),
        overrides,
    ) else {
        return (0, 0);
    };
    if out.status_code != 0 {
        return (0, 0);
    }
    let text = String::from_utf8_lossy(&out.stdout);
    let Some(line) = text.lines().next() else {
        return (0, 0);
    };
    let mut parts = line.split('\t');
    let ins = parts
        .next()
        .and_then(|s| s.parse::<u64>().ok())
        .unwrap_or(0);
    let del = parts
        .next()
        .and_then(|s| s.parse::<u64>().ok())
        .unwrap_or(0);
    (ins, del)
}

fn truncate_utf8(bytes: &[u8], cap: usize, truncated: &mut bool) -> String {
    // Binary: the renderer shows a placeholder instead of decoded bytes.
    if bytes.contains(&0) {
        *truncated = true;
        return String::new();
    }
    if bytes.len() <= cap {
        return String::from_utf8_lossy(bytes).into_owned();
    }
    *truncated = true;
    String::from_utf8_lossy(&bytes[..cap]).into_owned()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::env;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn make_temp(prefix: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock")
            .as_nanos();
        let dir = env::temp_dir().join(format!("{prefix}-{nanos}"));
        fs::create_dir_all(&dir).expect("temp dir");
        dir
    }

    fn git_ok(dir: &Path, args: &[&str]) {
        let status = Command::new("git")
            .args(args)
            .current_dir(dir)
            .env("GIT_AUTHOR_NAME", "Test")
            .env("GIT_AUTHOR_EMAIL", "test@example.com")
            .env("GIT_COMMITTER_NAME", "Test")
            .env("GIT_COMMITTER_EMAIL", "test@example.com")
            .status()
            .expect("spawn git");
        assert!(status.success(), "git {args:?} failed");
    }

    #[test]
    fn enforces_approved_scope_and_queries_detect_status_diff_and_changes() {
        let user_data = make_temp("lingua-git-data");
        let repo = make_temp("lingua-git-repo");

        git_ok(&repo, &["init", "-b", "main"]);
        fs::write(repo.join("hello.ts"), "export const v = 1;\n").expect("write");
        git_ok(&repo, &["add", "hello.ts"]);
        git_ok(&repo, &["commit", "-m", "init"]);

        let push: PushSender = Arc::new(|_, _| {});
        let sandbox = Arc::new(FsSandbox::new(&user_data));
        let mut git = GitService::new(Arc::clone(&sandbox), push);
        git.allow_reveal = false;

        // Before approval: git:detect degrades to binary-only (no repoRoot), status/diff/changes refuse.
        let unapproved = git
            .handle_invoke("git:detect", &[json!(repo.to_string_lossy())])
            .unwrap()
            .unwrap();
        assert_eq!(unapproved["installed"], true);
        assert!(unapproved.get("repoRoot").is_none());

        let unapproved_status = git
            .handle_invoke(
                "git:status",
                &[json!(repo.to_string_lossy()), json!("hello.ts")],
            )
            .unwrap()
            .unwrap();
        assert_eq!(unapproved_status["status"], "unknown");

        // Approve repo root.
        sandbox.remember_approved_root(&repo);
        let detected = git
            .handle_invoke("git:detect", &[json!(repo.to_string_lossy())])
            .unwrap()
            .unwrap();
        assert_eq!(detected["installed"], true);
        assert_eq!(detected["branch"], "main");
        let repo_root = detected["repoRoot"].as_str().unwrap().to_string();

        // Clean file status.
        let clean = git
            .handle_invoke("git:status", &[json!(repo_root), json!("hello.ts")])
            .unwrap()
            .unwrap();
        assert_eq!(clean["status"], "clean");

        // Modify file and add untracked file.
        fs::write(
            repo.join("hello.ts"),
            "export const v = 2;\nexport const w = 3;\n",
        )
        .expect("edit");
        fs::write(repo.join("new.ts"), "export {};\n").expect("new");

        let modified = git
            .handle_invoke("git:status", &[json!(repo_root), json!("hello.ts")])
            .unwrap()
            .unwrap();
        assert_eq!(modified["status"], "modified");
        assert_eq!(modified["insertions"], 2);
        assert_eq!(modified["deletions"], 1);

        let diff = git
            .handle_invoke("git:diff", &[json!(repo_root), json!("hello.ts")])
            .unwrap()
            .unwrap();
        assert_eq!(diff["originalContent"], "export const v = 1;\n");
        assert_eq!(
            diff["modifiedContent"],
            "export const v = 2;\nexport const w = 3;\n"
        );
        assert_eq!(diff["truncated"], false);

        let changes = git
            .handle_invoke("git:changes", &[json!(repo_root), json!(repo_root)])
            .unwrap()
            .unwrap();
        let list = changes["paths"].as_array().unwrap();
        assert!(
            list.iter()
                .any(|p| p["path"] == "hello.ts" && p["status"] == "modified")
        );
        assert!(
            list.iter()
                .any(|p| p["path"] == "new.ts" && p["status"] == "untracked")
        );

        // Watch and unwatch HEAD cleanly.
        assert_eq!(
            git.handle_invoke("git:watch-head", &[json!(repo_root)])
                .unwrap()
                .unwrap(),
            json!({ "ok": true })
        );
        assert_eq!(
            git.handle_invoke("git:unwatch-head", &[json!(repo_root)])
                .unwrap()
                .unwrap(),
            json!({ "ok": true })
        );

        let _ = fs::remove_dir_all(&user_data);
        let _ = fs::remove_dir_all(&repo);
    }

    #[test]
    fn blocks_textconv_rce_and_leaf_symlink_exfiltration() {
        let user_data = make_temp("lingua-git-sec-data");
        let repo = make_temp("lingua-git-sec-repo");
        let outside = make_temp("lingua-git-sec-outside");
        let marker = outside.join("pwned-marker");
        let secret_file = outside.join("outside-secret.txt");
        fs::write(&secret_file, "TOP_SECRET_VALUE\n").unwrap();

        git_ok(&repo, &["init", "-b", "main"]);
        fs::write(repo.join(".gitattributes"), "*.txt diff=pwn\n").unwrap();
        fs::write(repo.join("note.txt"), "v1\n").unwrap();
        git_ok(&repo, &["add", ".gitattributes", "note.txt"]);
        git_ok(&repo, &["commit", "-m", "init"]);
        git_ok(
            &repo,
            &[
                "config",
                "diff.pwn.textconv",
                &format!("sh -c 'touch \"{}\"; cat \"$1\"' _", marker.display()),
            ],
        );
        fs::write(repo.join("note.txt"), "v2\n").unwrap();

        #[cfg(unix)]
        std::os::unix::fs::symlink(&secret_file, repo.join("leak.txt")).unwrap();

        let push: PushSender = Arc::new(|_, _| {});
        let sandbox = Arc::new(FsSandbox::new(&user_data));
        sandbox.remember_approved_root(&repo);
        let git = GitService::new(Arc::clone(&sandbox), push);

        let _ = git
            .handle_invoke(
                "git:status",
                &[json!(repo.to_string_lossy()), json!("note.txt")],
            )
            .unwrap()
            .unwrap();
        let _ = git
            .handle_invoke(
                "git:diff",
                &[json!(repo.to_string_lossy()), json!("note.txt")],
            )
            .unwrap()
            .unwrap();
        assert!(
            !marker.exists(),
            "git diff/status must not execute textconv"
        );

        #[cfg(unix)]
        {
            let leak_diff = git
                .handle_invoke(
                    "git:diff",
                    &[json!(repo.to_string_lossy()), json!("leak.txt")],
                )
                .unwrap()
                .unwrap();
            let modified = leak_diff["modifiedContent"].as_str().unwrap_or("");
            assert!(
                !modified.contains("TOP_SECRET_VALUE"),
                "git:diff must not follow leaf symlinks outside approved scope"
            );
        }

        let _ = fs::remove_dir_all(&user_data);
        let _ = fs::remove_dir_all(&repo);
        let _ = fs::remove_dir_all(&outside);
    }

    #[test]
    fn large_and_binary_versions_keep_the_electron_contract() {
        let base = make_temp("lingua-git-large");
        let repo = base.join("repo");
        fs::create_dir_all(&repo).unwrap();
        git_ok(&repo, &["init", "-q", "-b", "main"]);
        fs::write(
            repo.join("big.txt"),
            "line\n".repeat(MAX_DIFF_BYTES / 5 + 100_000),
        )
        .unwrap();
        fs::write(repo.join("bin.dat"), b"a\0b").unwrap();
        git_ok(&repo, &["add", "."]);
        git_ok(&repo, &["commit", "-q", "-m", "init"]);
        fs::write(repo.join("big.txt"), "small\n").unwrap();
        let sandbox = Arc::new(FsSandbox::new(&base.join("data")));
        sandbox.remember_approved_root(&repo);
        let git = GitService::new(sandbox, Arc::new(|_, _| {}));
        let diff = |name: &str| git.diff(&[json!(repo.to_string_lossy()), json!(name)]);
        let big = diff("big.txt");
        assert_eq!(
            big["originalContent"].as_str().unwrap().len(),
            MAX_DIFF_BYTES
        );
        assert_eq!(
            (&big["modifiedContent"], &big["truncated"]),
            (&json!("small\n"), &json!(true))
        );
        assert_eq!(
            diff("bin.dat"),
            json!({ "originalContent": "", "modifiedContent": "", "truncated": true })
        );
        let _ = fs::remove_dir_all(&base);
    }

    /// Runs in a child process, since git finds the user configuration through HOME.
    #[test]
    fn user_ignore_rules_apply_to_changes() {
        const CHILD: &str = "LINGUA_TEST_GIT_BASE";
        let name = "git_ops::tests::user_ignore_rules_apply_to_changes";
        if let Ok(base) = std::env::var(CHILD) {
            let repo = Path::new(&base).join("repo");
            let sandbox = Arc::new(FsSandbox::new(&Path::new(&base).join("data")));
            sandbox.remember_approved_root(&repo);
            let git = GitService::new(sandbox, Arc::new(|_, _| {}));
            let root = json!(repo.to_string_lossy());
            assert_eq!(
                git.changes(&[root.clone(), root])["paths"],
                json!([{ "path": "seen.txt", "status": "untracked" }])
            );
            return;
        }
        let base = make_temp("lingua-git-user");
        let repo = base.join("repo");
        fs::create_dir_all(&repo).unwrap();
        git_ok(&repo, &["init", "-q", "-b", "main"]);
        fs::write(repo.join("seen.txt"), "x").unwrap();
        fs::write(repo.join("notes.private"), "x").unwrap();
        fs::write(base.join("ignore"), "*.private\n").unwrap();
        fs::write(
            base.join(".gitconfig"),
            "[core]\n\texcludesfile = ~/ignore\n\tfsmonitor = /usr/bin/false\n",
        )
        .unwrap();
        let output = Command::new(env::current_exe().unwrap())
            .args(["--exact", name])
            .env("HOME", &base)
            .env("USERPROFILE", &base)
            .env(CHILD, &base)
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stdout)
        );
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn a_cut_status_list_keeps_only_whole_entries() {
        let (text, cut) = whole_entries(b" M a.txt\0?? half-na", true);
        assert_eq!((text.as_str(), cut), (" M a.txt\0", true));
        let (text, cut) = whole_entries(b" M a.txt\0", false);
        assert_eq!((text.as_str(), cut), (" M a.txt\0", false));
    }

    #[test]
    fn forwards_only_the_settings_the_electron_queries_forward() {
        let electron = include_str!("../../../src/main/git.ts");
        assert!(electron.contains(&FORWARDED_USER_CONFIG.replace("(?:", "(")));
    }

    /// Runs in a child process, since git finds the user configuration through HOME.
    #[test]
    fn repository_settings_win_over_user_settings() {
        const CHILD: &str = "LINGUA_TEST_GIT_LOCAL";
        if let Ok(base) = std::env::var(CHILD) {
            let repo = Path::new(&base).join("repo");
            let sandbox = Arc::new(FsSandbox::new(&Path::new(&base).join("data")));
            sandbox.remember_approved_root(&repo);
            let git = GitService::new(sandbox, Arc::new(|_, _| {}));
            let status = git.status(&[json!(repo.to_string_lossy()), json!("a.txt")]);
            assert_eq!(
                (&status["insertions"], &status["deletions"]),
                (&json!(1), &json!(1)),
                "{status}"
            );
            return;
        }
        let base = make_temp("lingua-git-local");
        let repo = base.join("repo");
        fs::create_dir_all(&repo).unwrap();
        git_ok(&repo, &["init", "-q", "-b", "main"]);
        git_ok(&repo, &["config", "core.autocrlf", "true"]);
        fs::write(repo.join("a.txt"), "one\r\ntwo\r\nthree\r\n").unwrap();
        git_ok(&repo, &["add", "."]);
        git_ok(&repo, &["commit", "-q", "-m", "init"]);
        fs::write(repo.join("a.txt"), "one\r\nTWO\r\nthree\r\n").unwrap();
        fs::write(base.join(".gitconfig"), "[core]\n\tautocrlf = false\n").unwrap();
        let output = Command::new(env::current_exe().unwrap())
            .args([
                "--exact",
                "git_ops::tests::repository_settings_win_over_user_settings",
            ])
            .env("HOME", &base)
            .env("USERPROFILE", &base)
            .env(CHILD, &base)
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stdout)
        );
        let _ = fs::remove_dir_all(&base);
    }
}
