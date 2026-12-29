use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use serde_json::{Map, Value, json};
use url::Url;

use crate::bundle_ops::BundleService;
use crate::debugger_ops::DebuggerService;
use crate::dependencies_ops::DependenciesService;
use crate::fs_ops::{DialogBackend, FsService, PushSender, reveal_path_in_os};
use crate::fs_permissions::FsSandbox;
use crate::git_ops::GitService;
use crate::http_ops::HttpService;
use crate::license_ops::LicenseService;
use crate::local_mcp::LocalMcpService;
use crate::lsp_ops::LspService;
use crate::project_tests::ProjectTestsService;
use crate::runners::RunnerService;
use crate::secrets_ops::SecretVault;
use crate::sql_ops::SqlService;
use crate::terminal_ops::ProjectTerminalService;
use crate::utility_popout::{PopoutWindowHost, UtilityPopoutService};

const ALLOWED_QUICK_LAUNCHER_PRESETS: &[&str] = &[
    "CommandOrControl+Shift+Space",
    "CommandOrControl+Alt+L",
    "CommandOrControl+Shift+L",
];

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum IpcAction {
    None,
    Quit(i32),
}

#[derive(Debug, Clone)]
pub struct SmokeProbeConfig {
    pub output_path: PathBuf,
}

pub struct DesktopState {
    pub user_data_dir: PathBuf,
    #[cfg(test)]
    pub device_id: String,
    pub smoke_probe: Option<SmokeProbeConfig>,
    pub allow_external_open: bool,
    pub smoke_probe_written: Arc<Mutex<bool>>,
    consent_lock: Mutex<()>,
    pub fs: Arc<FsService>,
    pub git: Arc<GitService>,
    pub runners: Arc<RunnerService>,
    pub http: Arc<HttpService>,
    pub secrets: Arc<SecretVault>,
    pub project_tests: Arc<ProjectTestsService>,
    pub local_mcp: Arc<LocalMcpService>,
    pub lsp: Arc<LspService>,
    pub license: Arc<LicenseService>,
    pub bundles: Arc<BundleService>,
    pub terminal: Arc<ProjectTerminalService>,
    pub dependencies: Arc<DependenciesService>,
    pub utility_popout: Arc<UtilityPopoutService>,
    pub debugger: Arc<DebuggerService>,
    pub sql: Arc<SqlService>,
}

impl DesktopState {
    #[cfg(test)]
    pub fn new(
        user_data_dir: PathBuf,
        smoke_probe: Option<SmokeProbeConfig>,
        push: PushSender,
        dialogs: Arc<dyn DialogBackend>,
    ) -> Self {
        Self::with_popout_host(
            user_data_dir,
            smoke_probe,
            push,
            dialogs,
            Arc::new(crate::utility_popout::NoopPopoutHost),
        )
    }

    pub fn with_popout_host(
        user_data_dir: PathBuf,
        smoke_probe: Option<SmokeProbeConfig>,
        push: PushSender,
        dialogs: Arc<dyn DialogBackend>,
        popout_host: Arc<dyn PopoutWindowHost>,
    ) -> Self {
        let device_id = load_or_create_device_id(&user_data_dir);
        let sandbox = Arc::new(FsSandbox::new(&user_data_dir));
        let fs = Arc::new(FsService::new(
            Arc::clone(&sandbox),
            Arc::clone(&dialogs),
            Arc::clone(&push),
        ));
        let git = Arc::new(GitService::new(Arc::clone(&sandbox), Arc::clone(&push)));
        let runners = Arc::new(RunnerService::new(
            user_data_dir.clone(),
            Arc::clone(&sandbox),
            Arc::clone(&dialogs),
        ));
        let http = Arc::new(HttpService::new(Arc::clone(&push)));
        let secrets = Arc::new(SecretVault::new());
        let project_tests = Arc::new(ProjectTestsService::new(
            Arc::clone(&sandbox),
            Arc::clone(&push),
        ));
        let local_mcp = Arc::new(LocalMcpService::new(
            Arc::clone(&sandbox),
            Arc::clone(&fs),
            Arc::clone(&push),
        ));
        let lsp = Arc::new(LspService::new(Arc::clone(&sandbox), Arc::clone(&push)));
        let license = Arc::new(LicenseService::new(
            user_data_dir.clone(),
            device_id.clone(),
        ));
        let bundles = Arc::new(BundleService::new(
            Arc::clone(&sandbox),
            Arc::clone(&dialogs),
        ));
        let terminal = Arc::new(ProjectTerminalService::new(
            Arc::clone(&sandbox),
            Arc::clone(&push),
        ));
        let dependencies = Arc::new(DependenciesService::new(
            user_data_dir.clone(),
            Arc::clone(&sandbox),
            Arc::clone(&push),
        ));
        let utility_popout = Arc::new(UtilityPopoutService::new(popout_host, push));
        let debugger = Arc::new(DebuggerService::new(Arc::clone(&sandbox)));
        let sql = Arc::new(SqlService::new(user_data_dir.clone(), sandbox, dialogs));
        Self {
            user_data_dir,
            #[cfg(test)]
            device_id,
            smoke_probe,
            allow_external_open: true,
            smoke_probe_written: Arc::new(Mutex::new(false)),
            consent_lock: Mutex::new(()),
            fs,
            git,
            runners,
            http,
            secrets,
            project_tests,
            local_mcp,
            lsp,
            license,
            bundles,
            terminal,
            dependencies,
            utility_popout,
            debugger,
            sql,
        }
    }

    #[cfg(test)]
    pub fn new_default(user_data_dir: PathBuf, smoke_probe: Option<SmokeProbeConfig>) -> Self {
        let noop_push: PushSender = Arc::new(|_, _| {});
        let dialogs: Arc<dyn DialogBackend> =
            Arc::new(crate::fs_ops::NativeDialogBackend::new(None));
        Self::new(user_data_dir, smoke_probe, noop_push, dialogs)
    }

    pub fn consent_mirror_path(&self) -> PathBuf {
        self.user_data_dir.join("telemetry-consent.json")
    }

    pub fn plugins_dir(&self) -> PathBuf {
        self.user_data_dir.join("plugins")
    }

    pub fn shutdown(&self) {
        self.fs.watchers.stop_all();
        self.git.stop_all();
        self.terminal.stop_all();
        self.lsp.stop_all();
        self.local_mcp.stop_all();
        self.runners.stop_all();
        self.project_tests.stop_all();
        self.http.stop_all();
        self.dependencies.stop_all();
        self.debugger.stop_all();
        self.sql.stop_all();
        self.utility_popout.close_all();
    }
}

pub fn desktop_platform_name() -> &'static str {
    if cfg!(target_os = "macos") {
        "darwin"
    } else if cfg!(target_os = "windows") {
        "win32"
    } else {
        "linux"
    }
}

fn load_or_create_device_id(user_data_dir: &Path) -> String {
    let path = user_data_dir.join("device-id");
    if let Ok(existing) = fs::read_to_string(&path) {
        let trimmed = existing.trim();
        if !trimmed.is_empty() && trimmed.len() <= 128 {
            return trimmed.to_string();
        }
    }
    let id = generate_uuid_v4();
    let _ = write_private_file_atomic(&path, format!("{id}\n").as_bytes());
    id
}

/// Atomically write sensitive state files with `0o600` permissions on Unix and a unique temp name.
pub fn write_private_file_atomic(target: &Path, bytes: &[u8]) -> Result<(), String> {
    if let Some(parent) = target.parent()
        && !parent.as_os_str().is_empty()
    {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let parent = target.parent().unwrap_or_else(|| Path::new("."));
    let file_name = target
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("state");
    let tmp_path = parent.join(format!(".{file_name}.{}.tmp", generate_uuid_v4()));

    let write_res = (|| -> Result<(), String> {
        use std::io::Write;
        let mut opts = fs::OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        let mut file = opts.open(&tmp_path).map_err(|e| e.to_string())?;
        file.write_all(bytes).map_err(|e| e.to_string())?;
        file.sync_all().map_err(|e| e.to_string())?;
        drop(file);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&tmp_path, fs::Permissions::from_mode(0o600))
                .map_err(|e| e.to_string())?;
        }
        fs::rename(&tmp_path, target).map_err(|e| e.to_string())?;
        Ok(())
    })();

    if write_res.is_err() {
        let _ = fs::remove_file(&tmp_path);
    }
    write_res
}

pub fn generate_uuid_v4() -> String {
    let mut bytes = [0u8; 16];
    if getrandom::getrandom(&mut bytes).is_err() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        bytes.copy_from_slice(&nanos.to_le_bytes());
    }
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    format!(
        "{:02x}{:02x}{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}{:02x}{:02x}{:02x}{:02x}",
        bytes[0],
        bytes[1],
        bytes[2],
        bytes[3],
        bytes[4],
        bytes[5],
        bytes[6],
        bytes[7],
        bytes[8],
        bytes[9],
        bytes[10],
        bytes[11],
        bytes[12],
        bytes[13],
        bytes[14],
        bytes[15]
    )
}

pub fn normalize_external_url(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let parsed = Url::parse(trimmed).ok()?;
    if parsed.scheme() != "http" && parsed.scheme() != "https" {
        return None;
    }
    // Credentials in a URL can disguise the real host behind a userinfo prefix.
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return None;
    }
    Some(parsed.to_string())
}

pub fn resolve_license_type(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return "Unknown".to_string();
    }
    let lower = trimmed.to_ascii_lowercase();
    if lower.starts_with("see ") && lower.contains("license") {
        return "Commercial".to_string();
    }
    if trimmed.eq_ignore_ascii_case("UNLICENSED") {
        return "Commercial".to_string();
    }
    trimmed.to_string()
}

pub fn build_app_info() -> Value {
    let product_name = env!("LINGUA_DESKTOP_PRODUCT_NAME");
    let version = env!("LINGUA_DESKTOP_VERSION");
    let license_raw = env!("LINGUA_DESKTOP_LICENSE");
    let build_date_raw = env!("LINGUA_DESKTOP_BUILD_DATE");
    let website_raw = env!("LINGUA_DESKTOP_WEBSITE_URL");
    let repo_raw = env!("LINGUA_DESKTOP_REPOSITORY_URL");

    let build_date = if build_date_raw.trim().is_empty() {
        Value::Null
    } else {
        Value::String(build_date_raw.trim().to_string())
    };
    let repository_url = normalize_external_url(repo_raw);
    let website_url = normalize_external_url(website_raw);
    let license_url = repository_url
        .as_ref()
        .map(|repo| format!("{}/blob/main/LICENSE", repo.trim_end_matches('/')));

    json!({
        "productName": product_name,
        "version": version,
        "buildDate": build_date,
        "licenseType": resolve_license_type(license_raw),
        "repositoryUrl": repository_url,
        "websiteUrl": website_url,
        "licenseUrl": license_url,
    })
}

pub fn detect_system_languages() -> Vec<String> {
    for var in ["LC_ALL", "LC_MESSAGES", "LANG"] {
        if let Ok(raw) = std::env::var(var)
            && let Some(tag) = normalize_locale_tag(&raw)
        {
            return vec![tag];
        }
    }
    vec!["en-US".to_string()]
}

fn normalize_locale_tag(raw: &str) -> Option<String> {
    let base = raw.trim().split(['.', '@']).next()?.trim();
    if base.is_empty() || base.eq_ignore_ascii_case("C") || base.eq_ignore_ascii_case("POSIX") {
        return None;
    }
    Some(base.replace('_', "-"))
}

fn write_consent_mirror(mirror_path: &Path, value: &str) -> Result<(), String> {
    if !matches!(value, "granted" | "declined" | "unset") {
        return Err(format!("Refusing to write unknown consent value: {value}"));
    }
    let written_at = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    let payload = format!(
        "{}\n",
        json!({ "telemetryConsent": value, "writtenAt": written_at })
    );
    write_private_file_atomic(mirror_path, payload.as_bytes())
}

const POPOUT_ALLOWED_INVOKE_CHANNELS: &[&str] = &[
    "app:get-info",
    "app:get-system-languages",
    "utility-popout:get-state",
    "utility-popout:set-always-on-top",
    "utility-popout:focus-main",
    "utility-popout:list-open",
];

/// Handle a raw JSON message posted from `window.ipc.postMessage(...)`.
/// Returns `(optional_response_json_for_renderer, host_action)`.
#[cfg_attr(not(test), allow(dead_code))]
pub fn handle_wire_message(state: &DesktopState, raw: &str) -> (Option<Value>, IpcAction) {
    handle_wire_message_from(state, raw, None)
}

/// Handle a wire message with explicit sender identity (`Some(utility_id)` for a pop-out window).
pub fn handle_wire_message_from(
    state: &DesktopState,
    raw: &str,
    sender_popout: Option<&str>,
) -> (Option<Value>, IpcAction) {
    let parsed: Value = match serde_json::from_str(raw) {
        Ok(v) => v,
        Err(_) => return (None, IpcAction::None),
    };
    let Some(obj) = parsed.as_object() else {
        return (None, IpcAction::None);
    };
    let kind = obj.get("kind").and_then(Value::as_str).unwrap_or("");
    let channel = obj.get("channel").and_then(Value::as_str).unwrap_or("");
    let args = obj
        .get("args")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();

    match kind {
        "invoke" => {
            let Some(id) = obj.get("id").and_then(Value::as_u64) else {
                return (None, IpcAction::None);
            };
            if sender_popout.is_some() && !POPOUT_ALLOWED_INVOKE_CHANNELS.contains(&channel) {
                return (
                    Some(invoke_response(
                        id,
                        Err(format!(
                            "IPC channel '{channel}' is not permitted from a utility pop-out window"
                        )),
                    )),
                    IpcAction::None,
                );
            }
            let (result, action) = dispatch_invoke(state, sender_popout, channel, &args);
            (Some(invoke_response(id, result)), action)
        }
        "send" => {
            if sender_popout.is_some() {
                return (None, IpcAction::None);
            }
            let action = dispatch_send(state, sender_popout, channel, &args);
            (None, action)
        }
        "smoke-probe-report" => {
            if sender_popout.is_some() {
                return (None, IpcAction::None);
            }
            let action = handle_smoke_probe_report(state, obj);
            (None, action)
        }
        _ => (None, IpcAction::None),
    }
}

fn invoke_response(id: u64, result: Result<Value, String>) -> Value {
    match result {
        Ok(value) => json!({ "kind": "response", "id": id, "ok": true, "value": value }),
        Err(error) => json!({ "kind": "response", "id": id, "ok": false, "error": error }),
    }
}

/// Send a language-server request in order and return the step that waits for its answer.
/// `None` for any other message.
pub fn begin_lsp_request(
    state: &DesktopState,
    raw: &str,
) -> Option<impl FnOnce() -> Value + Send + use<>> {
    let parsed: Value = serde_json::from_str(raw).ok()?;
    if parsed["kind"] != "invoke" {
        return None;
    }
    let id = parsed["id"].as_u64()?;
    let args = parsed["args"].as_array().cloned().unwrap_or_default();
    let started = state
        .lsp
        .begin_request(parsed["channel"].as_str()?, &args)?;
    Some(move || {
        let value = started.map_or_else(|refusal| refusal, |pending| pending.wait());
        invoke_response(id, Ok(value))
    })
}

fn handle_smoke_probe_report(state: &DesktopState, obj: &Map<String, Value>) -> IpcAction {
    let Some(probe) = &state.smoke_probe else {
        return IpcAction::None;
    };
    let report = obj.get("report").cloned().unwrap_or(Value::Null);
    let ok = report.get("ok").and_then(Value::as_bool).unwrap_or(false);
    if let Some(parent) = probe.output_path.parent()
        && !parent.as_os_str().is_empty()
    {
        let _ = fs::create_dir_all(parent);
    }
    if let Ok(pretty) = serde_json::to_string_pretty(&report) {
        let _ = fs::write(&probe.output_path, format!("{pretty}\n"));
    }
    if let Ok(mut guard) = state.smoke_probe_written.lock() {
        *guard = true;
    }
    IpcAction::Quit(if ok { 0 } else { 1 })
}

fn dispatch_send(
    state: &DesktopState,
    sender_popout: Option<&str>,
    channel: &str,
    args: &[Value],
) -> IpcAction {
    match channel {
        "app:force-close" => IpcAction::Quit(0),
        // The window stays open unless the renderer forces it, so cancelling needs no action.
        "app:cancel-close" | "app:deep-link-renderer-ready" => IpcAction::None,
        "desktop-smoke:finish" => {
            if state.smoke_probe.is_none() {
                return IpcAction::None;
            }
            let success = args.first().and_then(Value::as_bool).unwrap_or(false);
            IpcAction::Quit(if success { 0 } else { 1 })
        }
        _ => {
            if !state.lsp.handle_send(channel, args) && !state.terminal.handle_send(channel, args) {
                let _ = state
                    .utility_popout
                    .handle_send_from(sender_popout, channel, args);
            }
            IpcAction::None
        }
    }
}

fn dispatch_invoke(
    state: &DesktopState,
    sender_popout: Option<&str>,
    channel: &str,
    args: &[Value],
) -> (Result<Value, String>, IpcAction) {
    let result = match channel {
        "app:get-info" => Ok(build_app_info()),
        "app:get-system-languages" => Ok(json!(detect_system_languages())),
        "app:open-external" => {
            let opened = args
                .first()
                .and_then(Value::as_str)
                .and_then(normalize_external_url)
                .map(|url| {
                    if !state.allow_external_open {
                        true
                    } else {
                        open::that_detached(url).is_ok()
                    }
                })
                .unwrap_or(false);
            Ok(Value::Bool(opened))
        }
        "app:consume-storage-migration-notice"
        | "app:consume-renderer-recovery"
        | "app:consume-pending-deep-link" => Ok(Value::Null),
        "app:get-global-quick-launcher" => Ok(json!({
            "ok": true,
            "enabled": false,
            "shortcut": Value::Null,
            "reason": "unavailable",
        })),
        "app:set-global-quick-launcher" => {
            let shortcut = args
                .first()
                .and_then(|v| v.get("shortcut"))
                .and_then(Value::as_str);
            let reason = match shortcut {
                Some(s) if ALLOWED_QUICK_LAUNCHER_PRESETS.contains(&s) => "unavailable",
                _ => "invalid-shortcut",
            };
            Ok(json!({
                "ok": false,
                "enabled": false,
                "shortcut": Value::Null,
                "reason": reason,
            }))
        }
        // Host process.env never crosses into the renderer.
        "env:snapshot" => Ok(Value::Object(Map::new())),
        "consent:set" => {
            let value = args.first().and_then(Value::as_str);
            match value {
                Some(v @ ("granted" | "declined" | "unset")) => {
                    let _guard = state.consent_lock.lock().expect("consent mutex");
                    match write_consent_mirror(&state.consent_mirror_path(), v) {
                        Ok(()) => Ok(json!({ "ok": true })),
                        Err(message) => Ok(json!({
                            "ok": false,
                            "reason": "write-failed",
                            "message": message,
                        })),
                    }
                }
                _ => Ok(json!({
                    "ok": false,
                    "reason": "invalid-value",
                })),
            }
        }
        "updates:get-state" | "updates:check" => Ok(json!({
            "status": "unavailable",
            "supported": false,
            "enabled": false,
            "message": "",
        })),
        "updates:restart" | "updates:restart-to-apply" => Ok(Value::Bool(false)),
        "plugins:get-install-directory" => Ok(Value::String(
            state.plugins_dir().to_string_lossy().into_owned(),
        )),
        "plugins:list" => Ok(Value::Array(Vec::new())),
        "fs:revoke-root" => {
            // Revoked first, so nothing can start for the project while its services stop.
            let revoked = state
                .fs
                .handle_invoke(channel, args)
                .unwrap_or(Ok(Value::Bool(false)));
            if let Some(root_id) = args.first().and_then(Value::as_str) {
                state.terminal.stop_for_root(root_id);
                state.lsp.stop_for_root(root_id);
                state.local_mcp.stop_for_root(root_id);
                state.project_tests.stop_for_root(root_id);
                state.debugger.stop_for_root(root_id);
                state.sql.stop_for_root(root_id);
            }
            revoked
        }
        "desktop-smoke:get-config" => Ok(Value::Null),
        "desktop-smoke:get-offline-blocks" => Ok(Value::Array(Vec::new())),
        "desktop-smoke:get-memory-snapshot" => Ok(json!({
            "ok": false,
            "reason": "smoke-disabled",
        })),
        "recovery:reveal-folder" => {
            if !state.allow_external_open || reveal_path_in_os(&state.user_data_dir) {
                Ok(json!({ "ok": true, "data": Value::Null }))
            } else {
                Ok(json!({ "ok": false, "reason": "open-failed" }))
            }
        }
        _ => {
            if let Some(res) = state.fs.handle_invoke(channel, args) {
                res
            } else if let Some(res) = state.bundles.handle_invoke(channel, args) {
                res
            } else if let Some(res) = state.git.handle_invoke(channel, args) {
                res
            } else if let Some(res) = state.runners.handle_invoke(channel, args) {
                res
            } else if let Some(res) = state.http.handle_invoke(channel, args) {
                res
            } else if let Some(res) = state.secrets.handle_invoke(channel, args) {
                res
            } else if let Some(res) = state.project_tests.handle_invoke(channel, args) {
                res
            } else if let Some(res) = state.local_mcp.handle_invoke(channel, args) {
                res
            } else if let Some(res) = state.lsp.handle_invoke(channel, args) {
                res
            } else if let Some(res) = state.license.handle_invoke(channel, args) {
                res
            } else if let Some(res) = state.terminal.handle_invoke(channel, args) {
                res
            } else if let Some(res) = state.dependencies.handle_invoke(channel, args) {
                res
            } else if let Some(res) =
                state
                    .utility_popout
                    .handle_invoke_from(sender_popout, channel, args)
            {
                res
            } else if let Some(res) = state.debugger.handle_invoke(channel, args) {
                res
            } else if let Some(res) = state.sql.handle_invoke(channel, args) {
                res
            } else {
                Err(format!(
                    "NOT_IMPLEMENTED: IPC channel '{channel}' is not yet implemented in the Rust desktop shell"
                ))
            }
        }
    };

    (result, IpcAction::None)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_state() -> (DesktopState, PathBuf) {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock")
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("lingua-desktop-ipc-{nanos}"));
        fs::create_dir_all(&dir).expect("temp userData dir");
        let mut state = DesktopState::new_default(dir.clone(), None);
        state.allow_external_open = false;
        (state, dir)
    }

    fn invoke(state: &DesktopState, id: u64, channel: &str, args: Value) -> Value {
        let frame = json!({
            "kind": "invoke",
            "id": id,
            "channel": channel,
            "args": args,
        });
        let (resp, _action) = handle_wire_message(state, &frame.to_string());
        resp.expect("invoke should produce response")
    }

    #[test]
    fn handles_core_app_env_license_secrets_updates_and_plugins() {
        let (state, dir) = test_state();

        let info = invoke(&state, 1, "app:get-info", json!([]));
        assert_eq!(info["ok"], true);
        assert_eq!(info["value"]["productName"], "Lingua");
        assert_eq!(info["value"]["licenseType"], "FSL-1.1-MIT");
        assert!(
            info["value"]["version"]
                .as_str()
                .is_some_and(|v| !v.is_empty())
        );

        let langs = invoke(&state, 2, "app:get-system-languages", json!([]));
        assert_eq!(langs["ok"], true);
        assert!(langs["value"].as_array().is_some_and(|a| !a.is_empty()));

        let env_snap = invoke(&state, 3, "env:snapshot", json!([]));
        assert_eq!(env_snap["ok"], true);
        assert_eq!(env_snap["value"], json!({}));

        let secrets = invoke(&state, 4, "secrets:status", json!([]));
        assert_eq!(secrets["value"], json!({ "mode": "session" }));

        let license = invoke(&state, 5, "license:get-state", json!([]));
        assert_eq!(license["value"]["status"]["kind"], "free");
        assert!(matches!(
            license["value"]["serverSync"].as_str(),
            Some("disabled" | "unreachable")
        ));
        assert_eq!(license["value"]["deviceId"], state.device_id);

        let updates = invoke(&state, 6, "updates:get-state", json!([]));
        assert_eq!(updates["value"]["status"], "unavailable");
        assert_eq!(updates["value"]["supported"], false);

        let plugins = invoke(&state, 7, "plugins:list", json!([]));
        assert_eq!(plugins["value"], json!([]));

        let mcp = invoke(&state, 8, "local-mcp:get-state", json!([]));
        assert_eq!(mcp["value"]["status"], "stopped");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn enforces_external_url_and_consent_validation() {
        let (state, dir) = test_state();

        assert_eq!(
            invoke(
                &state,
                1,
                "app:open-external",
                json!(["https://lingua.dev"])
            )["value"],
            true
        );
        let with_userinfo = format!("https://demo{}@lingua.dev", ":example");
        for bad in [
            "file:///etc/passwd",
            "javascript:alert(1)",
            with_userinfo.as_str(),
            "ftp://example.com",
            "",
        ] {
            assert_eq!(
                invoke(&state, 2, "app:open-external", json!([bad]))["value"],
                false,
                "expected reject for {bad}"
            );
        }

        let bad_consent = invoke(&state, 3, "consent:set", json!(["maybe"]));
        assert_eq!(
            bad_consent["value"],
            json!({ "ok": false, "reason": "invalid-value" })
        );

        let ok_consent = invoke(&state, 4, "consent:set", json!(["declined"]));
        assert_eq!(ok_consent["value"], json!({ "ok": true }));
        let raw = fs::read_to_string(state.consent_mirror_path()).expect("consent file written");
        let parsed: Value = serde_json::from_str(&raw).expect("valid json");
        assert_eq!(parsed["telemetryConsent"], "declined");

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(state.consent_mirror_path())
                .expect("metadata")
                .permissions()
                .mode()
                & 0o777;
            assert_eq!(mode, 0o600);
        }

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn returns_not_implemented_for_unported_channels_and_handles_force_close() {
        let (state, dir) = test_state();

        let unknown = invoke(&state, 99, "unknown:nonexistent-channel", json!([]));
        assert_eq!(unknown["ok"], false);
        assert!(
            unknown["error"]
                .as_str()
                .is_some_and(|msg| msg.starts_with("NOT_IMPLEMENTED:"))
        );

        let (resp, action) = handle_wire_message(
            &state,
            &json!({ "kind": "send", "channel": "app:force-close", "args": [] }).to_string(),
        );
        assert!(resp.is_none());
        assert_eq!(action, IpcAction::Quit(0));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_revoked_project_is_unusable_before_its_services_stop() {
        use std::sync::OnceLock;
        let (_, dir) = test_state();
        let project = dir.join("project");
        fs::create_dir_all(&project).unwrap();
        let sandbox: Arc<OnceLock<(Arc<FsSandbox>, String)>> = Arc::new(OnceLock::new());
        let usable_at_stop = Arc::new(Mutex::new(None));
        let (known, seen) = (Arc::clone(&sandbox), Arc::clone(&usable_at_stop));
        let push: PushSender = Arc::new(move |_, payload| {
            if payload["reason"] == "project-revoked" {
                let (sandbox, root_id) = known.get().unwrap();
                *seen.lock().unwrap() = Some(sandbox.resolve_capability_path(root_id, "").is_ok());
            }
        });
        let dialogs = Arc::new(crate::fs_ops::NativeDialogBackend::new(None));
        let state = DesktopState::new(dir.join("data"), None, push, dialogs);
        let (root_id, _) = state.fs.sandbox.mint_root(&project);
        let _ = sandbox.set((Arc::clone(&state.fs.sandbox), root_id.clone()));
        let acknowledged = json!([root_id, { "readOnlySourceAccess": true }]);
        let started = invoke(&state, 1, "local-mcp:start", acknowledged);
        assert_eq!(started["value"]["ok"], true, "{started}");
        let revoked = invoke(&state, 2, "fs:revoke-root", json!([root_id]));
        assert_eq!(revoked["value"], true, "{revoked}");
        assert_eq!(*usable_at_stop.lock().unwrap(), Some(false));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn popout_windows_are_restricted_to_safe_ipc_allowlist() {
        let (state, dir) = test_state();

        let (blocked, _) = handle_wire_message_from(
            &state,
            &json!({ "kind": "invoke", "id": 1, "channel": "secrets:status", "args": [] })
                .to_string(),
            Some("json"),
        );
        let blocked = blocked.expect("response");
        assert_eq!(blocked["ok"], false);
        assert!(
            blocked["error"]
                .as_str()
                .is_some_and(|m| m.contains("not permitted"))
        );

        let (allowed, _) = handle_wire_message_from(
            &state,
            &json!({ "kind": "invoke", "id": 2, "channel": "app:get-system-languages", "args": [] })
                .to_string(),
            Some("json"),
        );
        assert_eq!(allowed.expect("response")["ok"], true);

        let (send_resp, action) = handle_wire_message_from(
            &state,
            &json!({ "kind": "send", "channel": "app:force-close", "args": [] }).to_string(),
            Some("json"),
        );
        assert!(send_resp.is_none());
        assert_eq!(action, IpcAction::None);

        let _ = fs::remove_dir_all(&dir);
    }
}
