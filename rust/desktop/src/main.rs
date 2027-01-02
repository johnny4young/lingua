mod bundle_ops;
mod cargo_workspace;
mod dap_client;
mod debugger_ops;
mod dependencies_ops;
mod fs_ops;
mod fs_permissions;
mod git_ops;
mod http_ops;
mod ipc;
mod license_ops;
mod local_mcp;
mod lsp_ops;
mod new_files;
mod project_test_reports;
mod project_tests;
mod protocol;
mod runners;
mod secrets_ops;
mod sql_duckdb;
mod sql_duckdb_common;
mod sql_engine;
mod sql_http;
mod sql_http_tls;
mod sql_import;
mod sql_local;
mod sql_mssql;
mod sql_mysql;
mod sql_ops;
mod sql_postgres;
mod sql_socket;
mod sql_ssh;
mod sql_tcp;
mod terminal_ops;
mod utf8_stream;
mod utility_popout;
mod zip_directory;

use std::borrow::Cow;
use std::collections::HashMap;
use std::env;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Condvar, Mutex, mpsc};
use std::thread;
use std::time::{Duration, Instant};

use serde_json::{Value, json};
use tao::dpi::LogicalSize;
use tao::event::{Event, WindowEvent};
use tao::event_loop::{ControlFlow, EventLoopBuilder};
use tao::window::WindowBuilder;
use url::Url;
use wry::http::{Response, StatusCode, header};
use wry::{NewWindowResponse, WebViewBuilder};

use crate::fs_ops::{
    DialogBackend, MainThreadDispatcher, NativeDialogBackend, PushSender, confirm_close_silent_page,
};
use crate::ipc::{
    DesktopState, IpcAction, SmokeProbeConfig, begin_lsp_request, desktop_platform_name,
    detect_system_languages, handle_wire_message_from,
};
use crate::lsp_ops::LspArrival;
use crate::protocol::{DESKTOP_RENDERER_SCHEME, RENDERER_ENTRY_URL, handle_protocol_request};
use crate::utility_popout::PopoutWindowHost;

const WRY_BRIDGE_SCRIPT: &str = include_str!("wry-bridge.js");

const SMOKE_PROBE_SCRIPT: &str = r#"
(function () {
  const errors = [];
  window.addEventListener('error', (event) => {
    errors.push(String(event && event.message ? event.message : 'window error'));
  });
  window.addEventListener('unhandledrejection', (event) => {
    const reason = event && event.reason;
    errors.push(String(reason && reason.message ? reason.message : reason));
  });
  const origError = console.error;
  console.error = function (...args) {
    errors.push(args.map((a) => String(a)).join(' '));
    return origError.apply(this, args);
  };

  async function runProbe() {
    try {
      const deadline = Date.now() + 10000;
      while (Date.now() < deadline) {
        const root = document.getElementById('root');
        if (root && root.childElementCount > 0 && window.lingua) {
          break;
        }
        await new Promise((r) => setTimeout(r, 100));
      }
      const root = document.getElementById('root');
      const mounted = Boolean(root && root.childElementCount > 0);
      const appInfo = await window.lingua.getAppInfo();
      const languages = await window.lingua.getSystemLanguages();
      const envSnapshot = await window.lingua.env.snapshot();
      const secretsStatus = await window.lingua.secrets.status();
      const licenseState = await window.lingua.license.getState();
      const updateState = await window.lingua.updates.getState();
      const localMcpState = await window.lingua.localMcp.getState();
      const invalidConsent = await window.lingua.consent.set('invalid');
      const blockedExternal = await window.lingua.openExternal('javascript:alert(1)');
      const blockedClass = await window.lingua.fs.classifyBlockedPath('/etc/passwd');
      const blockedReopen = await window.lingua.fs.reopenRoot('/etc');
      const gitDetect = await window.lingua.git.detect();
      const gitBlocked = await window.lingua.git.status('/etc', 'passwd');
      const nodeRun = await window.lingua.node.run('console.log(21 * 2);');
      const rustFmt = await window.lingua.format.rustfmt('fn  main(){}');
      const secretSet = await window.lingua.secrets.set('ai.api-key', 'probe-val');
      const secretGot = await window.lingua.secrets.get('ai.api-key');
      const secretDel = await window.lingua.secrets.delete('ai.api-key');
      const secretDbBlocked = await window.lingua.secrets.set('db.prod', 'nope');
      const httpPrivateBlocked = await window.lingua.http.execute(
        'probe-http-1',
        {
          version: 1,
          id: 'p1',
          name: 'probe',
          method: 'GET',
          url: 'http://127.0.0.1:9/',
          headers: [],
          createdAt: '',
          updatedAt: '',
        },
        { allowPrivateHosts: false, userSensitiveHeaders: [] }
      );
      const badLicense = await window.lingua.license.applyToken('bad.token');
      const lspGoStatus = await window.lingua.lsp.go.status();
      const lspRustStatus = await window.lingua.lsp.rust.status();
      const scratchpadList = await window.lingua.dependencies.scratchpad.list();
      const invalidPopout = await window.lingua.utilityPopout.open('not-a-tool');
      const sqlLocalStatus = await window.lingua.sqlLocal.status();
      const sqlCatalog = await window.lingua.db.catalog();
      const pyDbgUnapproved = await window.lingua.pythonDebugger.start({
        tabId: 'probe-tab',
        source: 'x = 1\n',
        fileName: 'main.py',
        rootId: 'unapproved-probe-root',
        breakpoints: [],
        watches: [],
      });
      const ok =
        mounted &&
        appInfo &&
        appInfo.productName === 'Lingua' &&
        Array.isArray(languages) &&
        languages.length > 0 &&
        envSnapshot &&
        Object.keys(envSnapshot).length === 0 &&
        secretsStatus &&
        secretsStatus.mode === 'session' &&
        licenseState &&
        licenseState.status &&
        licenseState.status.kind === 'free' &&
        updateState &&
        updateState.status === 'unavailable' &&
        localMcpState &&
        localMcpState.status === 'stopped' &&
        invalidConsent &&
        invalidConsent.ok === false &&
        invalidConsent.reason === 'invalid-value' &&
        blockedExternal === false &&
        blockedClass &&
        blockedClass.family === 'system' &&
        blockedReopen &&
        blockedReopen.ok === false &&
        blockedReopen.error === 'blocked' &&
        gitDetect &&
        typeof gitDetect.installed === 'boolean' &&
        gitBlocked &&
        gitBlocked.status === 'unknown' &&
        nodeRun &&
        nodeRun.kind === 'success' &&
        String(nodeRun.stdout || '').trim() === '42' &&
        rustFmt &&
        rustFmt.available === true &&
        rustFmt.success === true &&
        secretSet &&
        secretSet.ok === true &&
        secretGot === 'probe-val' &&
        secretDel &&
        secretDel.ok === true &&
        secretDbBlocked &&
        secretDbBlocked.ok === false &&
        secretDbBlocked.reason === 'invalid-id' &&
        httpPrivateBlocked &&
        httpPrivateBlocked.kind === 'network-error' &&
        badLicense &&
        badLicense.ok === false &&
        badLicense.reason === 'malformed' &&
        lspGoStatus &&
        lspGoStatus.kind === 'unknown' &&
        lspRustStatus &&
        typeof lspRustStatus.kind === 'string' &&
        scratchpadList &&
        Array.isArray(scratchpadList.packages) &&
        invalidPopout &&
        invalidPopout.ok === false &&
        invalidPopout.reason === 'invalid-utility' &&
        sqlLocalStatus &&
        sqlLocalStatus.available === true &&
        typeof sqlLocalStatus.version === 'string' &&
        sqlLocalStatus.version.length > 0 &&
        sqlCatalog &&
        Array.isArray(sqlCatalog.connections) &&
        sqlCatalog.vault === 'session' &&
        pyDbgUnapproved &&
        pyDbgUnapproved.kind === 'error' &&
        pyDbgUnapproved.reason === 'unapproved-path' &&
        errors.length === 0;

      window.ipc.postMessage(
        JSON.stringify({
          kind: 'smoke-probe-report',
          report: {
            ok,
            origin: window.location.origin,
            href: window.location.href,
            title: document.title,
            mounted,
            rootChildCount: root ? root.childElementCount : 0,
            appInfo,
            languages,
            secretsStatus,
            licenseKind: licenseState && licenseState.status ? licenseState.status.kind : null,
            updateStatus: updateState ? updateState.status : null,
            localMcpStatus: localMcpState ? localMcpState.status : null,
            invalidConsent,
            blockedExternal,
            blockedClass,
            blockedReopen,
            gitDetect,
            gitBlocked,
            nodeStdout: nodeRun ? String(nodeRun.stdout || '').trim() : null,
            rustFmtOk: Boolean(rustFmt && rustFmt.success),
            secretRoundtripOk: secretGot === 'probe-val' && Boolean(secretDel && secretDel.ok),
            secretDbBlocked,
            httpPrivateBlockedKind: httpPrivateBlocked ? httpPrivateBlocked.kind : null,
            badLicense,
            lspGoKind: lspGoStatus ? lspGoStatus.kind : null,
            lspRustKind: lspRustStatus ? lspRustStatus.kind : null,
            scratchpadCount: scratchpadList ? scratchpadList.packages.length : null,
            invalidPopout,
            sqlLocalAvailable: sqlLocalStatus ? sqlLocalStatus.available : null,
            sqlLocalVersion: sqlLocalStatus ? sqlLocalStatus.version : null,
            sqlCatalogVault: sqlCatalog ? sqlCatalog.vault : null,
            pyDbgUnapproved,
            consoleErrors: errors,
          },
        })
      );
    } catch (err) {
      window.ipc.postMessage(
        JSON.stringify({
          kind: 'smoke-probe-report',
          report: {
            ok: false,
            error: err && err.message ? err.message : String(err),
            consoleErrors: errors,
          },
        })
      );
    }
  }

  if (document.readyState === 'loading') {
    window.addEventListener('DOMContentLoaded', () => setTimeout(runProbe, 250), { once: true });
  } else {
    setTimeout(runProbe, 250);
  }
})();
"#;

const MAX_IPC_BODY_BYTES: usize = 64 * 1024 * 1024;
const MAX_CONCURRENT_IPC_WORKERS: usize = 32;

enum UserEvent {
    DeliverJs(String),
    DeliverPopoutJs {
        utility_id: String,
        script: String,
    },
    BroadcastPushJs(String),
    RunMainThread(Box<dyn FnOnce() + Send>),
    PopoutOpen {
        utility_id: String,
        always_on_top: bool,
        reply: mpsc::SyncSender<bool>,
    },
    PopoutPin {
        utility_id: String,
        always_on_top: bool,
        reply: mpsc::SyncSender<bool>,
    },
    PopoutTitle {
        utility_id: String,
        title: String,
    },
    FocusMain(mpsc::SyncSender<bool>),
    CloseAllPopouts,
    #[cfg(target_os = "macos")]
    RequestClose,
    Exit(i32),
}

struct TaoPopoutHost {
    proxy: tao::event_loop::EventLoopProxy<UserEvent>,
}

impl PopoutWindowHost for TaoPopoutHost {
    fn open_or_focus(&self, utility_id: &str, always_on_top: bool) -> bool {
        let (tx, rx) = mpsc::sync_channel(1);
        if self
            .proxy
            .send_event(UserEvent::PopoutOpen {
                utility_id: utility_id.to_string(),
                always_on_top,
                reply: tx,
            })
            .is_err()
        {
            return false;
        }
        rx.recv_timeout(Duration::from_secs(5)).unwrap_or(false)
    }

    fn set_always_on_top(&self, utility_id: &str, always_on_top: bool) -> bool {
        let (tx, rx) = mpsc::sync_channel(1);
        if self
            .proxy
            .send_event(UserEvent::PopoutPin {
                utility_id: utility_id.to_string(),
                always_on_top,
                reply: tx,
            })
            .is_err()
        {
            return false;
        }
        rx.recv_timeout(Duration::from_secs(5)).unwrap_or(false)
    }

    fn focus_main(&self) -> bool {
        let (tx, rx) = mpsc::sync_channel(1);
        if self.proxy.send_event(UserEvent::FocusMain(tx)).is_err() {
            return false;
        }
        rx.recv_timeout(Duration::from_secs(5)).unwrap_or(false)
    }

    fn close_all(&self) {
        let _ = self.proxy.send_event(UserEvent::CloseAllPopouts);
    }
}

struct LaunchOptions {
    renderer_dir: PathBuf,
    user_data_dir: PathBuf,
    devtools: bool,
    smoke_probe: Option<SmokeProbeConfig>,
    smoke_timeout_ms: u64,
}

fn parse_launch_options() -> Result<LaunchOptions, String> {
    let mut args = env::args().skip(1);
    let mut renderer_dir: Option<PathBuf> = env::var_os("LINGUA_RENDERER_DIR").map(PathBuf::from);
    let mut user_data_dir: Option<PathBuf> = env::var_os("LINGUA_USER_DATA_DIR").map(PathBuf::from);
    let mut devtools = env::var("LINGUA_DEVTOOLS").is_ok_and(|v| v == "1");
    let mut smoke_probe_path: Option<PathBuf> = None;
    let mut smoke_timeout_ms: u64 = 15_000;

    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--renderer-dir" => {
                let value = args
                    .next()
                    .ok_or_else(|| "--renderer-dir requires a path".to_string())?;
                renderer_dir = Some(PathBuf::from(value));
            }
            "--user-data-dir" => {
                let value = args
                    .next()
                    .ok_or_else(|| "--user-data-dir requires a path".to_string())?;
                user_data_dir = Some(PathBuf::from(value));
            }
            "--devtools" => devtools = true,
            "--smoke-probe" => {
                let value = args
                    .next()
                    .ok_or_else(|| "--smoke-probe requires an output path".to_string())?;
                smoke_probe_path = Some(PathBuf::from(value));
            }
            "--smoke-timeout-ms" => {
                let value = args
                    .next()
                    .ok_or_else(|| "--smoke-timeout-ms requires milliseconds".to_string())?;
                smoke_timeout_ms = value
                    .parse::<u64>()
                    .map_err(|_| format!("Invalid --smoke-timeout-ms value: {value}"))?;
            }
            other => return Err(format!("Unknown argument: {other}")),
        }
    }

    let resolved_renderer = match renderer_dir {
        Some(dir) => dir,
        None => discover_renderer_dir()?,
    };
    if !resolved_renderer.join("index.html").is_file() {
        return Err(format!(
            "Renderer directory '{}' does not contain index.html (run `pnpm run build:desktop-bundles` or pass --renderer-dir)",
            resolved_renderer.display()
        ));
    }

    let resolved_user_data = user_data_dir.unwrap_or_else(default_user_data_dir);
    let smoke_probe = smoke_probe_path.map(|output_path| SmokeProbeConfig { output_path });

    Ok(LaunchOptions {
        renderer_dir: resolved_renderer,
        user_data_dir: resolved_user_data,
        devtools,
        smoke_probe,
        smoke_timeout_ms,
    })
}

fn discover_renderer_dir() -> Result<PathBuf, String> {
    // Never the current directory: whatever loads here gets the full native bridge.
    let candidates = [
        Path::new(env!("CARGO_MANIFEST_DIR")).join("../../.vite/renderer/main_window"),
        Path::new(env!("CARGO_MANIFEST_DIR")).join("../../dist"),
    ];
    for candidate in candidates {
        if candidate.join("index.html").is_file() {
            return Ok(candidate);
        }
    }
    Err(
        "Could not locate built renderer index.html in .vite/renderer/main_window or dist; pass --renderer-dir"
            .to_string(),
    )
}

/// Separate from every Electron profile, so this shell cannot rewrite the installed app's data.
const USER_DATA_FOLDER: &str = "Lingua Rust";

fn default_user_data_dir() -> PathBuf {
    #[cfg(target_os = "macos")]
    {
        if let Some(home) = env::var_os("HOME") {
            return PathBuf::from(home)
                .join("Library/Application Support")
                .join(USER_DATA_FOLDER);
        }
    }
    #[cfg(target_os = "windows")]
    {
        if let Some(appdata) = env::var_os("APPDATA") {
            return PathBuf::from(appdata).join(USER_DATA_FOLDER);
        }
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        if let Some(xdg) = env::var_os("XDG_DATA_HOME") {
            return PathBuf::from(xdg).join(USER_DATA_FOLDER);
        }
        if let Some(home) = env::var_os("HOME") {
            return PathBuf::from(home)
                .join(".local/share")
                .join(USER_DATA_FOLDER);
        }
    }
    env::temp_dir().join("lingua-desktop-data")
}

fn build_initialization_script(include_smoke_probe: bool) -> String {
    let bootstrap = json!({
        "platform": desktop_platform_name(),
        "desktopSmokeEnabled": include_smoke_probe,
    });
    let mut script = format!(
        "window.__linguaDesktopBootstrap = {bootstrap};\n{WRY_BRIDGE_SCRIPT}\n{PAGE_ALIVE_SCRIPT}"
    );
    if include_smoke_probe {
        script.push_str(SMOKE_PROBE_SCRIPT);
        script.push('\n');
    }
    script
}

fn build_entry_url() -> &'static str {
    if cfg!(target_os = "windows") {
        "http://app.localhost/index.html"
    } else {
        RENDERER_ENTRY_URL
    }
}

/// Allow only the trusted Lingua renderer entry URLs for WebView navigation and IPC origin checks.
pub fn is_allowed_renderer_url(raw: &str) -> bool {
    let Ok(parsed) = Url::parse(raw) else {
        return false;
    };
    if !parsed.username().is_empty() || parsed.password().is_some() || parsed.port().is_some() {
        return false;
    }
    let host_ok = matches!(
        (parsed.scheme(), parsed.host_str()),
        ("app", Some("lingua")) | ("http", Some("app.localhost"))
    );
    if !host_ok {
        return false;
    }
    let path = parsed.path();
    if path != "/" && path != "/index.html" {
        return false;
    }
    if let Some(query) = parsed.query()
        && !query.is_empty()
        && query != "safeMode=1"
        && !query
            .strip_prefix("utility-popout=")
            .is_some_and(utility_popout::is_developer_utility_id)
    {
        return false;
    }
    true
}

/// Whether the WebView may load `raw` in some frame. Never use this to trust an IPC sender.
fn is_allowed_navigation(raw: &str) -> bool {
    // Only wry's macOS backend asks about subframes and still reports the calling frame to
    // the IPC handler. Linux reports the top page instead, so a sandbox frame there would
    // pass the IPC origin check; Windows never asks about subframes.
    is_allowed_renderer_url(raw) || (cfg!(target_os = "macos") && is_sandbox_frame_url(raw))
}

/// The bundled preview document, or the blank page the renderer resets its frame to.
fn is_sandbox_frame_url(raw: &str) -> bool {
    if raw == "about:blank" {
        return true;
    }
    let Ok(parsed) = Url::parse(raw) else {
        return false;
    };
    let is_document = parsed
        .path()
        .strip_prefix("/assets/lingua-sandbox-")
        .and_then(|rest| rest.strip_suffix(".htm"))
        .is_some_and(|hash| {
            !hash.is_empty()
                && hash
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
        });
    let mut query = parsed.query_pairs();
    is_document
        && parsed.scheme() == "app"
        && parsed.host_str() == Some("lingua")
        && parsed.username().is_empty()
        && parsed.password().is_none()
        && parsed.port().is_none()
        && query.next().is_some_and(|(key, _)| key == "load")
        && query.next().is_none()
}

/// Posted by a page whose scripts run, on request and when its language changes.
const PAGE_ALIVE_SCRIPT: &str = "window.__linguaPageAlive = () => window.ipc.postMessage(
  JSON.stringify({ kind: 'page-alive', language: document.documentElement?.lang }));
new MutationObserver(() => window.__linguaPageAlive()).observe(document, {
  attributeFilter: ['lang'], subtree: true });
";
const PAGE_ANSWER_LIMIT: Duration = Duration::from_secs(5);

#[derive(Debug, PartialEq)]
enum CloseStep {
    /// The page shows its own unsaved-changes prompt.
    AskPage,
    /// The page is silent, so a native dialog asks the user.
    AskUser,
    Close,
}

/// Whether the page can still show the unsaved-changes prompt.
#[derive(Default)]
struct PageLiveness {
    is_loaded: bool,
    unanswered_since: Option<Instant>,
    is_user_asked: bool,
    is_dialog_missing: bool,
    language: Option<String>,
}

impl PageLiveness {
    fn heard(&mut self) {
        self.is_loaded = true;
        self.unanswered_since = None;
        self.is_dialog_missing = false;
    }

    /// A page that never loaded or crashed has nothing to ask about. wry reports a crash
    /// only on macOS. Elsewhere silence can be a crash or an open prompt of the page, so
    /// a repeated request asks the user instead of closing. Without a dialog to ask in,
    /// one more request closes, or a dead page could never be closed.
    fn on_close_request(&mut self, now: Instant, are_crashes_reported: bool) -> CloseStep {
        let since = *self.unanswered_since.get_or_insert(now);
        if !self.is_loaded {
            CloseStep::Close
        } else if !are_crashes_reported
            && !self.is_user_asked
            && now.duration_since(since) >= PAGE_ANSWER_LIMIT
        {
            if self.is_dialog_missing {
                return CloseStep::Close;
            }
            self.is_user_asked = true;
            CloseStep::AskUser
        } else {
            CloseStep::AskPage
        }
    }
}

const MAX_PAGE_ALIVE_BYTES: usize = 4_096;

/// The language in a `page-alive` message, or `None` for any other message.
fn page_alive_language(body: &str) -> Option<Option<String>> {
    if body.len() > MAX_PAGE_ALIVE_BYTES || !body.starts_with(r#"{"kind":"page-alive""#) {
        return None;
    }
    let message: Value = serde_json::from_str(body).ok()?;
    Some(message["language"].as_str().map(str::to_string))
}

/// Ask on a thread of its own, so the page can still answer while the dialog is open.
/// Never reached on macOS, whose dialogs need the main thread.
fn ask_to_close_silent_page(
    page: &Arc<Mutex<PageLiveness>>,
    proxy: &tao::event_loop::EventLoopProxy<UserEvent>,
) {
    let (page, proxy) = (Arc::clone(page), proxy.clone());
    thread::spawn(move || {
        let language = page.lock().expect("page mutex").language.clone();
        let language = language.or_else(|| detect_system_languages().into_iter().next());
        let answer = confirm_close_silent_page(language.as_deref().unwrap_or("en"));
        if answer == Some(true) {
            let _ = proxy.send_event(UserEvent::Exit(0));
        }
        let mut page = page.lock().expect("page mutex");
        page.is_user_asked = false;
        page.is_dialog_missing = answer.is_none();
    });
}

/// Build a JS snippet that delivers `msg` via `JSON.parse(...)` so `"__proto__"` keys
/// stay own properties and U+2028/U+2029 cannot break script evaluation.
pub fn build_deliver_js(msg: &Value) -> Option<String> {
    let serialized = serde_json::to_string(msg).ok()?;
    let js_string_literal = serde_json::to_string(&serialized).ok()?;
    let escaped = js_string_literal
        .replace('\u{2028}', "\\u2028")
        .replace('\u{2029}', "\\u2029");
    Some(format!(
        "window.__linguaDesktopReceive?.(JSON.parse({escaped}));"
    ))
}

/// Channels whose messages must run in the order they were sent, one lane for each piece
/// of state, so a slow language server cannot hold up the terminal.
const ORDERED_LANES: [&str; 4] = ["lsp:rust:", "lsp:go:", "project-terminal:", "consent:set"];

fn ordered_lane(raw_body: &str) -> Option<&'static str> {
    let message = serde_json::from_str::<Value>(raw_body).ok()?;
    let channel = message.get("channel").and_then(Value::as_str)?;
    ORDERED_LANES
        .into_iter()
        .find(|lane| channel.starts_with(lane))
}

fn lsp_message_arrived(state: &DesktopState, raw_body: &str) -> Option<LspArrival> {
    let message = serde_json::from_str::<Value>(raw_body).ok()?;
    state
        .lsp
        .message_arrived(message.get("channel").and_then(Value::as_str)?)
}

type LaneTask = Box<dyn FnOnce() + Send>;

struct IpcLanes(Vec<(&'static str, mpsc::Sender<LaneTask>)>);

impl IpcLanes {
    fn start() -> Self {
        Self(
            ORDERED_LANES
                .into_iter()
                .map(|lane| {
                    let (tx, rx) = mpsc::channel::<LaneTask>();
                    thread::spawn(move || {
                        for task in rx {
                            // One failed message must not end the lane for all later ones.
                            let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(task));
                        }
                    });
                    (lane, tx)
                })
                .collect(),
        )
    }

    fn run(&self, lane: &str, task: impl FnOnce() + Send + 'static) {
        if let Some((_, tx)) = self.0.iter().find(|(name, _)| *name == lane) {
            let _ = tx.send(Box::new(task));
        }
    }
}

fn extract_invoke_id(raw_body: &str) -> Option<u64> {
    let val = serde_json::from_str::<Value>(raw_body).ok()?;
    if val.get("kind").and_then(Value::as_str) == Some("invoke") {
        val.get("id").and_then(Value::as_u64)
    } else {
        None
    }
}

struct WorkerSemaphore {
    active: Mutex<usize>,
    cvar: Condvar,
    max: usize,
}

impl WorkerSemaphore {
    fn new(max: usize) -> Self {
        Self {
            active: Mutex::new(0),
            cvar: Condvar::new(),
            max,
        }
    }

    fn acquire(&self) {
        let mut count = self.active.lock().unwrap_or_else(|e| e.into_inner());
        while *count >= self.max {
            count = self.cvar.wait(count).unwrap_or_else(|e| e.into_inner());
        }
        *count += 1;
    }

    fn release(&self) {
        let mut count = self.active.lock().unwrap_or_else(|e| e.into_inner());
        *count = count.saturating_sub(1);
        self.cvar.notify_one();
    }
}

/// `set_focus` does nothing on a minimized or hidden window.
fn bring_to_front(window: &tao::window::Window) {
    window.set_minimized(false);
    window.set_visible(true);
    window.set_focus();
}

/// Keep a new window only while its opener still waits. After a timeout it was already
/// reported as unavailable, and nothing would track it.
fn keep_if_awaited<T>(
    open: &mut HashMap<String, T>,
    id: String,
    item: T,
    reply: &mpsc::SyncSender<bool>,
) {
    if reply.send(true).is_ok() {
        open.insert(id, item);
    }
}

/// Pop-outs only hear about pop-outs. Terminal, project and install output stays in the main window.
fn push_event(channel: &str, script: String) -> UserEvent {
    if channel.starts_with("utility-popout:") {
        UserEvent::BroadcastPushJs(script)
    } else {
        UserEvent::DeliverJs(script)
    }
}

fn send_deliver_js(
    proxy: &tao::event_loop::EventLoopProxy<UserEvent>,
    sender_popout: Option<&str>,
    script: String,
) {
    let event = match sender_popout {
        Some(utility_id) => UserEvent::DeliverPopoutJs {
            utility_id: utility_id.to_string(),
            script,
        },
        None => UserEvent::DeliverJs(script),
    };
    let _ = proxy.send_event(event);
}

fn dispatch_wire_body(
    state: &DesktopState,
    proxy: &tao::event_loop::EventLoopProxy<UserEvent>,
    body: &str,
    sender_popout: Option<&str>,
) {
    let outcome = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        handle_wire_message_from(state, body, sender_popout)
    }));
    match outcome {
        Ok((response, action)) => {
            if let Some(msg) = response
                && let Some(js) = build_deliver_js(&msg)
            {
                send_deliver_js(proxy, sender_popout, js);
            }
            if sender_popout.is_none() {
                match action {
                    IpcAction::None => {}
                    IpcAction::Quit(code) => {
                        let _ = proxy.send_event(UserEvent::Exit(code));
                    }
                }
            }
        }
        Err(_) => {
            if let Some(id) = extract_invoke_id(body) {
                let err_msg = json!({
                    "kind": "response",
                    "id": id,
                    "ok": false,
                    "error": "Internal desktop host error",
                });
                if let Some(js) = build_deliver_js(&err_msg) {
                    send_deliver_js(proxy, sender_popout, js);
                }
            }
        }
    }
}

#[cfg(target_os = "macos")]
const MACOS_QUIT_MENU_ID: &str = "lingua.quit";

/// Build the standard macOS menu bar so WKWebView clipboard and undo/redo shortcuts
/// (`Cmd+C/V/X/A/Z/Shift+Z`) route through Cocoa's responder chain.
/// Uses a custom Quit item instead of `PredefinedMenuItem::quit` so `Cmd+Q` runs
/// the unsaved-changes close guard and `DesktopState::shutdown`.
#[cfg(target_os = "macos")]
fn build_macos_menu() -> Result<muda::Menu, muda::Error> {
    use muda::accelerator::{Accelerator, Code, Modifiers};
    use muda::{Menu, MenuItem, PredefinedMenuItem, Submenu};

    let menu = Menu::new();
    let quit_item = MenuItem::with_id(
        MACOS_QUIT_MENU_ID,
        "Quit Lingua",
        true,
        Some(Accelerator::new(Modifiers::META, Code::KeyQ)),
    );
    let app_menu = Submenu::new("Lingua", true);
    app_menu.append_items(&[
        &PredefinedMenuItem::about(Some("About Lingua"), None),
        &PredefinedMenuItem::separator(),
        &PredefinedMenuItem::services(None),
        &PredefinedMenuItem::separator(),
        &PredefinedMenuItem::hide(None),
        &PredefinedMenuItem::hide_others(None),
        &PredefinedMenuItem::show_all(None),
        &PredefinedMenuItem::separator(),
        &quit_item,
    ])?;

    let file_menu = Submenu::new("File", true);
    file_menu.append(&PredefinedMenuItem::close_window(None))?;

    let edit_menu = Submenu::new("Edit", true);
    edit_menu.append_items(&[
        &PredefinedMenuItem::undo(None),
        &PredefinedMenuItem::redo(None),
        &PredefinedMenuItem::separator(),
        &PredefinedMenuItem::cut(None),
        &PredefinedMenuItem::copy(None),
        &PredefinedMenuItem::paste(None),
        &PredefinedMenuItem::select_all(None),
    ])?;

    let window_menu = Submenu::new("Window", true);
    window_menu.append_items(&[
        &PredefinedMenuItem::minimize(None),
        &PredefinedMenuItem::maximize(None),
        &PredefinedMenuItem::separator(),
        &PredefinedMenuItem::fullscreen(None),
    ])?;

    menu.append_items(&[&app_menu, &file_menu, &edit_menu, &window_menu])?;
    Ok(menu)
}

fn main() {
    let options = match parse_launch_options() {
        Ok(opts) => opts,
        Err(msg) => {
            eprintln!("lingua-desktop: {msg}");
            std::process::exit(2);
        }
    };

    let is_smoke_probe = options.smoke_probe.is_some();

    let event_loop = EventLoopBuilder::<UserEvent>::with_user_event().build();
    let proxy = event_loop.create_proxy();

    #[cfg(target_os = "macos")]
    let _macos_menu = build_macos_menu().ok().inspect(|menu| {
        let menu_proxy = proxy.clone();
        muda::MenuEvent::set_event_handler(Some(Arc::new(move |event: muda::MenuEvent| {
            if event.id.0 == MACOS_QUIT_MENU_ID {
                let _ = menu_proxy.send_event(UserEvent::RequestClose);
            }
        })));
        menu.init_for_nsapp();
    });

    let push_proxy = proxy.clone();
    let push_sender: PushSender = Arc::new(move |channel, payload| {
        let msg = json!({
            "kind": "push",
            "channel": channel,
            "payload": payload,
        });
        if let Some(js) = build_deliver_js(&msg) {
            let _ = push_proxy.send_event(push_event(channel, js));
        }
    });

    let main_thread_proxy = proxy.clone();
    let main_thread_dispatcher: MainThreadDispatcher = Arc::new(move |task| {
        let _ = main_thread_proxy.send_event(UserEvent::RunMainThread(task));
    });
    let dialogs: Arc<dyn DialogBackend> =
        Arc::new(NativeDialogBackend::new(Some(main_thread_dispatcher)));

    let popout_host: Arc<dyn PopoutWindowHost> = Arc::new(TaoPopoutHost {
        proxy: proxy.clone(),
    });
    let state = Arc::new(DesktopState::with_popout_host(
        options.user_data_dir.clone(),
        options.smoke_probe.clone(),
        Arc::clone(&push_sender),
        dialogs,
        popout_host,
    ));

    if is_smoke_probe {
        let timeout_proxy = proxy.clone();
        let timeout_ms = options.smoke_timeout_ms;
        let written_flag = Arc::clone(&state.smoke_probe_written);
        let output_path = options.smoke_probe.as_ref().map(|p| p.output_path.clone());
        thread::spawn(move || {
            thread::sleep(Duration::from_millis(timeout_ms));
            let already_written = written_flag.lock().map(|g| *g).unwrap_or(false);
            if !already_written {
                if let Some(path) = output_path {
                    let _ = std::fs::write(
                        path,
                        format!(
                            "{}\n",
                            json!({
                                "ok": false,
                                "error": format!("Timed out after {timeout_ms}ms waiting for renderer probe")
                            })
                        ),
                    );
                }
                let _ = timeout_proxy.send_event(UserEvent::Exit(1));
            }
        });
    }

    let window = WindowBuilder::new()
        .with_title("Lingua")
        .with_inner_size(LogicalSize::new(1280.0, 820.0))
        .with_visible(!is_smoke_probe)
        .build(&event_loop)
        .expect("failed to build native desktop window");

    let renderer_root = Arc::new(options.renderer_dir);
    let protocol_root = Arc::clone(&renderer_root);
    let ipc_state = Arc::clone(&state);
    let page_state = Arc::clone(&state);
    let ipc_proxy = proxy.clone();

    let lanes = IpcLanes::start();
    let worker_sem = Arc::new(WorkerSemaphore::new(MAX_CONCURRENT_IPC_WORKERS));
    let popout_worker_sem = Arc::clone(&worker_sem);

    let init_script = build_initialization_script(is_smoke_probe);

    // Set by the first message from the page, so it also covers a page that failed to load.
    let page = Arc::new(Mutex::new(PageLiveness::default()));
    let ipc_page = Arc::clone(&page);

    let builder = WebViewBuilder::new()
        .with_custom_protocol(
            DESKTOP_RENDERER_SCHEME.into(),
            move |_webview_id, request| {
                let method = request.method().as_str();
                let uri = request.uri().to_string();
                let resp = handle_protocol_request(&protocol_root, method, &uri);
                let status =
                    StatusCode::from_u16(resp.status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
                let mut builder = Response::builder()
                    .status(status)
                    .header(header::CONTENT_TYPE, resp.content_type)
                    .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff");
                if let Some(csp) = resp.csp {
                    builder = builder.header("content-security-policy", csp);
                }
                builder
                    .body(Cow::Owned(resp.body))
                    .unwrap_or_else(|_| Response::new(Cow::Borrowed(b"" as &[u8])))
            },
        )
        .with_navigation_handler(|url| is_allowed_navigation(&url))
        .with_new_window_req_handler(|_, _| NewWindowResponse::Deny)
        .with_initialization_script(&init_script)
        .with_on_page_load_handler(move |event, _| {
            // A reloaded page has forgotten its debug sessions and SQL runs, and nothing else would end them.
            if matches!(event, wry::PageLoadEvent::Started) {
                page_state.debugger.stop_all();
                page_state.sql.release_page();
            }
        })
        .with_ipc_handler(move |request| {
            let origin_uri = request.uri().to_string();
            if !is_allowed_renderer_url(&origin_uri) {
                return;
            }
            let body = request.into_body();
            {
                let mut page = ipc_page.lock().expect("page mutex");
                page.heard();
                if let Some(language) = page_alive_language(&body) {
                    if let Some(lang) = language.as_deref() {
                        ipc_state.fs.set_default_language(lang);
                    }
                    page.language = language;
                    return;
                }
            }
            if body.len() > MAX_IPC_BODY_BYTES {
                if let Some(id) = extract_invoke_id(&body) {
                    let err_msg = json!({
                        "kind": "response",
                        "id": id,
                        "ok": false,
                        "error": "IPC payload exceeds maximum size",
                    });
                    if let Some(js) = build_deliver_js(&err_msg) {
                        let _ = ipc_proxy.send_event(UserEvent::DeliverJs(js));
                    }
                }
                return;
            }
            let state = Arc::clone(&ipc_state);
            let proxy = ipc_proxy.clone();
            if let Some(lane) = ordered_lane(&body) {
                let arrival = lsp_message_arrived(&state, &body);
                lanes.run(lane, move || {
                    if let Some(arrival) = arrival {
                        state.lsp.begin_message(arrival);
                    }
                    if let Some(wait_for_answer) = begin_lsp_request(&state, &body) {
                        thread::spawn(move || {
                            if let Some(js) = build_deliver_js(&wait_for_answer()) {
                                let _ = proxy.send_event(UserEvent::DeliverJs(js));
                            }
                        });
                    } else {
                        dispatch_wire_body(&state, &proxy, &body, None);
                    }
                });
                return;
            }
            let sem = Arc::clone(&worker_sem);
            thread::spawn(move || {
                sem.acquire();
                dispatch_wire_body(&state, &proxy, &body, None);
                sem.release();
            });
        })
        .with_devtools(options.devtools)
        .with_url(build_entry_url());
    #[cfg(target_os = "macos")]
    let builder = {
        use wry::WebViewBuilderExtDarwin;
        let page = Arc::clone(&page);
        builder.with_on_web_content_process_terminate_handler(move || {
            page.lock().expect("page mutex").is_loaded = false;
        })
    };
    let webview = builder
        .build(&window)
        .expect("failed to build native WebView");

    let close_push = Arc::clone(&push_sender);
    let shutdown_state = Arc::clone(&state);
    let popout_renderer_root = Arc::clone(&renderer_root);
    let popout_init_script = build_initialization_script(false);
    let popout_devtools = options.devtools;
    let popout_ipc_state = Arc::clone(&state);
    let popout_proxy = proxy.clone();
    let mut popouts: HashMap<String, (tao::window::Window, wry::WebView)> = HashMap::new();

    event_loop.run(move |event, target, control_flow| {
        *control_flow = ControlFlow::Wait;
        let request_main_close =
            |popouts: &mut HashMap<String, (tao::window::Window, wry::WebView)>,
             control_flow: &mut ControlFlow| {
                let step = if is_smoke_probe {
                    CloseStep::Close
                } else {
                    page.lock()
                        .expect("page mutex")
                        .on_close_request(Instant::now(), cfg!(target_os = "macos"))
                };
                match step {
                    CloseStep::Close => {
                        popouts.clear();
                        shutdown_state.shutdown();
                        *control_flow = ControlFlow::Exit;
                    }
                    CloseStep::AskUser => ask_to_close_silent_page(&page, &proxy),
                    CloseStep::AskPage => {
                        let _ = webview.evaluate_script("window.__linguaPageAlive();");
                        close_push("app:before-close", Value::Null);
                    }
                }
            };
        match event {
            Event::WindowEvent {
                window_id,
                event: WindowEvent::CloseRequested,
                ..
            } => {
                if window_id != window.id() {
                    let closed_id = popouts
                        .iter()
                        .find(|(_, (w, _))| w.id() == window_id)
                        .map(|(k, _)| k.clone());
                    if let Some(uid) = closed_id {
                        popouts.remove(&uid);
                        shutdown_state.utility_popout.notify_closed(&uid);
                    }
                    return;
                }
                request_main_close(&mut popouts, control_flow);
            }
            #[cfg(target_os = "macos")]
            Event::UserEvent(UserEvent::RequestClose) => {
                request_main_close(&mut popouts, control_flow);
            }
            Event::UserEvent(UserEvent::DeliverJs(script)) => {
                let _ = webview.evaluate_script(&script);
            }
            Event::UserEvent(UserEvent::DeliverPopoutJs { utility_id, script }) => {
                if let Some((_, pop_wv)) = popouts.get(&utility_id) {
                    let _ = pop_wv.evaluate_script(&script);
                }
            }
            Event::UserEvent(UserEvent::BroadcastPushJs(script)) => {
                let _ = webview.evaluate_script(&script);
                for (_, pop_wv) in popouts.values() {
                    let _ = pop_wv.evaluate_script(&script);
                }
            }
            Event::UserEvent(UserEvent::RunMainThread(task)) => {
                task();
            }
            Event::UserEvent(UserEvent::PopoutOpen {
                utility_id,
                always_on_top,
                reply,
            }) => {
                if let Some((win, _)) = popouts.get(&utility_id) {
                    win.set_always_on_top(always_on_top);
                    bring_to_front(win);
                    let _ = reply.send(true);
                    return;
                }
                let Ok(pop_win) = WindowBuilder::new()
                    .with_title("Lingua")
                    .with_inner_size(LogicalSize::new(760.0, 640.0))
                    .with_min_inner_size(LogicalSize::new(440.0, 420.0))
                    .with_always_on_top(always_on_top)
                    .build(target)
                else {
                    let _ = reply.send(false);
                    return;
                };
                let proto_root = Arc::clone(&popout_renderer_root);
                let pop_state = Arc::clone(&popout_ipc_state);
                let pop_ev_proxy = popout_proxy.clone();
                let pop_sem = Arc::clone(&popout_worker_sem);
                let sender_id = utility_id.clone();
                let title_proxy = popout_proxy.clone();
                let title_id = utility_id.clone();
                let pop_url = format!("{}?utility-popout={utility_id}", build_entry_url());
                let pop_wv_res = WebViewBuilder::new()
                    .with_custom_protocol(
                        DESKTOP_RENDERER_SCHEME.into(),
                        move |_webview_id, request| {
                            let resp = handle_protocol_request(
                                &proto_root,
                                request.method().as_str(),
                                &request.uri().to_string(),
                            );
                            let status = StatusCode::from_u16(resp.status)
                                .unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
                            let mut builder = Response::builder()
                                .status(status)
                                .header(header::CONTENT_TYPE, resp.content_type)
                                .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff");
                            if let Some(csp) = resp.csp {
                                builder = builder.header("content-security-policy", csp);
                            }
                            builder
                                .body(Cow::Owned(resp.body))
                                .unwrap_or_else(|_| Response::new(Cow::Borrowed(b"" as &[u8])))
                        },
                    )
                    .with_navigation_handler(|url| is_allowed_navigation(&url))
                    .with_new_window_req_handler(|_, _| NewWindowResponse::Deny)
                    .with_initialization_script(&popout_init_script)
                    .with_document_title_changed_handler(move |title| {
                        let _ = title_proxy.send_event(UserEvent::PopoutTitle {
                            utility_id: title_id.clone(),
                            title,
                        });
                    })
                    .with_ipc_handler(move |request| {
                        if !is_allowed_renderer_url(&request.uri().to_string()) {
                            return;
                        }
                        let body = request.into_body();
                        if body.len() > MAX_IPC_BODY_BYTES {
                            if let Some(id) = extract_invoke_id(&body) {
                                let err_msg = json!({
                                    "kind": "response",
                                    "id": id,
                                    "ok": false,
                                    "error": "IPC payload exceeds maximum size",
                                });
                                if let Some(js) = build_deliver_js(&err_msg) {
                                    send_deliver_js(&pop_ev_proxy, Some(&sender_id), js);
                                }
                            }
                            return;
                        }
                        let s = Arc::clone(&pop_state);
                        let p = pop_ev_proxy.clone();
                        let sem = Arc::clone(&pop_sem);
                        let uid = sender_id.clone();
                        thread::spawn(move || {
                            sem.acquire();
                            dispatch_wire_body(&s, &p, &body, Some(&uid));
                            sem.release();
                        });
                    })
                    .with_devtools(popout_devtools)
                    .with_url(&pop_url)
                    .build(&pop_win);
                match pop_wv_res {
                    Ok(pop_wv) => {
                        keep_if_awaited(&mut popouts, utility_id, (pop_win, pop_wv), &reply);
                    }
                    Err(_) => {
                        let _ = reply.send(false);
                    }
                }
            }
            Event::UserEvent(UserEvent::PopoutPin {
                utility_id,
                always_on_top,
                reply,
            }) => {
                if let Some((win, _)) = popouts.get(&utility_id) {
                    win.set_always_on_top(always_on_top);
                    let _ = reply.send(true);
                } else {
                    let _ = reply.send(false);
                }
            }
            Event::UserEvent(UserEvent::PopoutTitle { utility_id, title }) => {
                if let Some((win, _)) = popouts.get(&utility_id) {
                    win.set_title(&title);
                }
            }
            Event::UserEvent(UserEvent::FocusMain(reply)) => {
                bring_to_front(&window);
                let _ = reply.send(true);
            }
            Event::UserEvent(UserEvent::CloseAllPopouts) => {
                popouts.clear();
            }
            Event::UserEvent(UserEvent::Exit(code)) => {
                popouts.clear();
                shutdown_state.shutdown();
                *control_flow = ControlFlow::ExitWithCode(code);
            }
            Event::LoopDestroyed => {
                popouts.clear();
                shutdown_state.shutdown();
            }
            _ => {}
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_renderer_navigation_and_ipc_origins() {
        assert!(is_allowed_renderer_url("app://lingua/index.html"));
        assert!(is_allowed_renderer_url(
            "app://lingua/index.html?safeMode=1#tab"
        ));
        assert!(is_allowed_renderer_url("app://lingua/"));
        assert!(is_allowed_renderer_url("http://app.localhost/index.html"));
        assert!(!is_allowed_renderer_url("https://evil.example/index.html"));
        assert!(!is_allowed_renderer_url("file:///etc/passwd"));
        assert!(!is_allowed_renderer_url("app://other/index.html"));
        let with_userinfo = format!("app://demo{}@lingua/index.html", ":example");
        assert!(!is_allowed_renderer_url(&with_userinfo));
        assert!(!is_allowed_renderer_url(
            "http://app.localhost:8080/index.html"
        ));
        assert!(!is_allowed_renderer_url("app://lingua/assets/app.js"));
        assert!(!is_allowed_renderer_url("app://lingua/index.html?evil=1"));
        assert!(is_allowed_renderer_url(
            "app://lingua/index.html?utility-popout=json"
        ));
        assert!(!is_allowed_renderer_url(
            "app://lingua/index.html?utility-popout=not-a-tool"
        ));
    }

    #[test]
    fn delivers_js_payloads_via_json_parse_and_escapes_line_separators() {
        let js = build_deliver_js(&json!({
            "kind": "response",
            "id": 1,
            "ok": true,
            "value": { "__proto__": { "polluted": true }, "sep": "a\u{2028}b\u{2029}c" },
        }))
        .expect("deliver js");
        assert!(js.starts_with("window.__linguaDesktopReceive?.(JSON.parse("));
        assert!(!js.contains('\u{2028}'));
        assert!(!js.contains('\u{2029}'));
    }

    #[test]
    fn sandbox_frames_may_load_but_never_count_as_the_renderer() {
        let frames = [
            "app://lingua/assets/lingua-sandbox-NCvUt9nY.htm?load=5f0c",
            "about:blank",
        ];
        for url in frames {
            assert!(!is_allowed_renderer_url(url), "{url} must not reach IPC");
            assert_eq!(
                is_allowed_navigation(url),
                cfg!(target_os = "macos"),
                "{url}"
            );
        }
        for url in [
            "app://lingua/assets/lingua-sandbox-NCvUt9nY.htm",
            "app://lingua/assets/lingua-sandbox-NCvUt9nY.htm?load=1&next=2",
            "app://lingua/assets/lingua-sandbox-x/../evil.htm?load=1",
            "app://other/assets/lingua-sandbox-NCvUt9nY.htm?load=1",
            "https://evil.example/assets/lingua-sandbox-NCvUt9nY.htm?load=1",
            "about:srcdoc",
            "data:text/html,hi",
        ] {
            assert!(!is_allowed_navigation(url), "{url}");
        }
    }

    #[test]
    fn a_silent_page_never_closes_without_asking() {
        let start = Instant::now();
        let at = |secs: u64| start + Duration::from_secs(secs);
        assert_eq!(
            PageLiveness::default().on_close_request(start, false),
            CloseStep::Close
        );

        // A slow Save All: the page answers every check but does not close yet.
        let mut page = PageLiveness::default();
        page.heard();
        for secs in [0, 1, 20, 21, 90] {
            assert_eq!(page.on_close_request(at(secs), false), CloseStep::AskPage);
            page.heard();
        }

        // Its own confirm blocks the page, or it crashed: the user decides, one dialog at a time.
        assert_eq!(page.on_close_request(at(100), false), CloseStep::AskPage);
        assert_eq!(page.on_close_request(at(104), false), CloseStep::AskPage);
        assert_eq!(page.on_close_request(at(105), false), CloseStep::AskUser);
        assert_eq!(page.on_close_request(at(106), false), CloseStep::AskPage);
        page.is_user_asked = false;
        assert_eq!(page.on_close_request(at(107), false), CloseStep::AskUser);

        // No dialog could be shown: one more request closes, unless the page answers first.
        page.is_user_asked = false;
        page.is_dialog_missing = true;
        assert_eq!(page.on_close_request(at(108), false), CloseStep::Close);
        page.heard();
        assert_eq!(page.on_close_request(at(120), false), CloseStep::AskPage);
        assert_eq!(page.on_close_request(at(130), false), CloseStep::AskUser);
        page.is_user_asked = false;

        // macOS reports crashes, so silence alone means nothing there.
        assert_eq!(page.on_close_request(at(200), true), CloseStep::AskPage);
        page.is_loaded = false;
        assert_eq!(page.on_close_request(at(201), true), CloseStep::Close);
    }

    #[test]
    fn page_alive_messages_carry_the_language_of_the_app() {
        let alive = page_alive_language(r#"{"kind":"page-alive","language":"es"}"#);
        assert_eq!(alive, Some(Some("es".to_string())));
        assert_eq!(page_alive_language(r#"{"kind":"page-alive"}"#), Some(None));
        assert_eq!(page_alive_language(r#"{"kind":"invoke","id":1}"#), None);
    }

    #[test]
    fn default_user_data_is_not_an_electron_profile() {
        let folder = default_user_data_dir();
        let name = folder.file_name().unwrap().to_string_lossy();
        for electron in ["Lingua", "Lingua Dev", "Lingua Local"] {
            assert!(!name.eq_ignore_ascii_case(electron), "{name}");
        }
    }

    #[test]
    fn a_busy_lane_delays_only_its_own_messages() {
        let lane = |channel: &str| ordered_lane(&json!({ "channel": channel }).to_string());
        assert_eq!(lane("lsp:rust:notify"), lane("lsp:rust:request"));
        assert_ne!(lane("lsp:rust:notify"), lane("lsp:go:notify"));
        assert_ne!(lane("lsp:rust:notify"), lane("project-terminal:write"));
        assert!(lane("consent:set").is_some() && lane("project-terminal:ack").is_some());
        assert_eq!(lane("lsp:resolve-target"), None);
        assert_eq!(lane("fs:read"), None);

        let lanes = IpcLanes::start();
        let (tx, rx) = mpsc::channel();
        let (release, blocked) = mpsc::channel::<()>();
        lanes.run("project-terminal:", move || {
            let _ = blocked.recv();
        });
        for step in 0..3 {
            let tx = tx.clone();
            lanes.run("lsp:rust:", move || tx.send(step).unwrap());
        }
        let seen: Vec<i32> = (0..3)
            .map(|_| rx.recv_timeout(Duration::from_secs(2)).unwrap())
            .collect();
        assert_eq!(seen, [0, 1, 2]);
        release.send(()).unwrap();
    }

    #[test]
    fn popouts_only_receive_popout_pushes() {
        for channel in [
            "project-terminal:data",
            "project-tests:output",
            "dependencies:js:install:log",
        ] {
            let event = push_event(channel, String::new());
            assert!(matches!(event, UserEvent::DeliverJs(_)), "{channel}");
        }
        let event = push_event("utility-popout:theme-changed", String::new());
        assert!(matches!(event, UserEvent::BroadcastPushJs(_)));
    }

    #[test]
    fn a_window_nobody_waits_for_is_not_kept() {
        let mut open = HashMap::new();
        let (reply, waiting) = mpsc::sync_channel(1);
        keep_if_awaited(&mut open, "json".to_string(), (), &reply);
        assert_eq!(waiting.recv(), Ok(true));
        drop(waiting);
        keep_if_awaited(&mut open, "uuid".to_string(), (), &reply);
        assert_eq!(open.keys().collect::<Vec<_>>(), ["json"]);
    }

    #[test]
    fn page_alive_ignores_oversized_bodies() {
        let huge = format!(
            r#"{{"kind":"page-alive","language":"es","pad":"{}"}}"#,
            "x".repeat(8192)
        );
        assert_eq!(page_alive_language(&huge), None);
    }
}
