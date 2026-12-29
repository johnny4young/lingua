mod bundle_ops;
mod fs_ops;
mod fs_permissions;
mod git_ops;
mod http_ops;
mod ipc;
mod license_ops;
mod local_mcp;
mod lsp_ops;
mod project_tests;
mod protocol;
mod runners;
mod secrets_ops;
mod terminal_ops;

use std::borrow::Cow;
use std::env;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::thread;
use std::time::Duration;

use serde_json::json;
use tao::dpi::LogicalSize;
use tao::event::{Event, WindowEvent};
use tao::event_loop::{ControlFlow, EventLoopBuilder};
use tao::window::WindowBuilder;
use wry::WebViewBuilder;
use wry::http::{Response, StatusCode, header};

use crate::fs_ops::{DialogBackend, MainThreadDispatcher, NativeDialogBackend, PushSender};
use crate::ipc::{
    DesktopState, IpcAction, SmokeProbeConfig, desktop_platform_name, handle_wire_message,
};
use crate::protocol::{DESKTOP_RENDERER_SCHEME, RENDERER_ENTRY_URL, handle_protocol_request};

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
      let unportedRejected = false;
      try {
        await window.lingua.db.catalog();
      } catch (err) {
        unportedRejected = String(err && err.message ? err.message : err).startsWith(
          'NOT_IMPLEMENTED:'
        );
      }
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
        badLicense.error === 'malformed' &&
        lspGoStatus &&
        lspGoStatus.kind === 'unknown' &&
        lspRustStatus &&
        typeof lspRustStatus.kind === 'string' &&
        unportedRejected &&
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
            unportedRejected,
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

enum UserEvent {
    DeliverJs(String),
    RunMainThread(Box<dyn FnOnce() + Send>),
    Exit(i32),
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
    let cwd = env::current_dir().map_err(|e| e.to_string())?;
    let candidates = [
        cwd.join(".vite/renderer/main_window"),
        cwd.join("dist"),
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

fn default_user_data_dir() -> PathBuf {
    #[cfg(target_os = "macos")]
    {
        if let Some(home) = env::var_os("HOME") {
            return PathBuf::from(home).join("Library/Application Support/Lingua");
        }
    }
    #[cfg(target_os = "windows")]
    {
        if let Some(appdata) = env::var_os("APPDATA") {
            return PathBuf::from(appdata).join("Lingua");
        }
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        if let Some(xdg) = env::var_os("XDG_DATA_HOME") {
            return PathBuf::from(xdg).join("lingua");
        }
        if let Some(home) = env::var_os("HOME") {
            return PathBuf::from(home).join(".local/share/lingua");
        }
    }
    env::temp_dir().join("lingua-desktop-data")
}

fn build_initialization_script(include_smoke_probe: bool) -> String {
    let bootstrap = json!({
        "platform": desktop_platform_name(),
        "desktopSmokeEnabled": include_smoke_probe,
    });
    let mut script =
        format!("window.__linguaDesktopBootstrap = {bootstrap};\n{WRY_BRIDGE_SCRIPT}\n");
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

    let push_proxy = proxy.clone();
    let push_sender: PushSender = Arc::new(move |channel, payload| {
        let msg = json!({
            "kind": "push",
            "channel": channel,
            "payload": payload,
        });
        if let Ok(serialized) = serde_json::to_string(&msg) {
            let js = format!("window.__linguaDesktopReceive?.({serialized});");
            let _ = push_proxy.send_event(UserEvent::DeliverJs(js));
        }
    });

    let main_thread_proxy = proxy.clone();
    let main_thread_dispatcher: MainThreadDispatcher = Arc::new(move |task| {
        let _ = main_thread_proxy.send_event(UserEvent::RunMainThread(task));
    });
    let dialogs: Arc<dyn DialogBackend> =
        Arc::new(NativeDialogBackend::new(Some(main_thread_dispatcher)));

    let state = Arc::new(DesktopState::new(
        options.user_data_dir.clone(),
        options.smoke_probe.clone(),
        push_sender,
        dialogs,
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
    let ipc_proxy = proxy.clone();

    let init_script = build_initialization_script(is_smoke_probe);

    let webview = WebViewBuilder::new()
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
                    .header(header::CONTENT_TYPE, resp.content_type);
                if let Some(csp) = resp.csp {
                    builder = builder.header("content-security-policy", csp);
                }
                builder
                    .body(Cow::Owned(resp.body))
                    .unwrap_or_else(|_| Response::new(Cow::Borrowed(b"" as &[u8])))
            },
        )
        .with_initialization_script(&init_script)
        .with_ipc_handler(move |request| {
            let body = request.into_body();
            let state = Arc::clone(&ipc_state);
            let proxy = ipc_proxy.clone();
            thread::spawn(move || {
                let (response, action) = handle_wire_message(&state, &body);
                if let Some(msg) = response
                    && let Ok(serialized) = serde_json::to_string(&msg)
                {
                    let js = format!("window.__linguaDesktopReceive?.({serialized});");
                    let _ = proxy.send_event(UserEvent::DeliverJs(js));
                }
                if let IpcAction::Quit(code) = action {
                    let _ = proxy.send_event(UserEvent::Exit(code));
                }
            });
        })
        .with_devtools(options.devtools)
        .with_url(build_entry_url())
        .build(&window)
        .expect("failed to build native WebView");

    event_loop.run(move |event, _, control_flow| {
        *control_flow = ControlFlow::Wait;
        match event {
            Event::WindowEvent {
                event: WindowEvent::CloseRequested,
                ..
            } => {
                *control_flow = ControlFlow::Exit;
            }
            Event::UserEvent(UserEvent::DeliverJs(script)) => {
                let _ = webview.evaluate_script(&script);
            }
            Event::UserEvent(UserEvent::RunMainThread(task)) => {
                task();
            }
            Event::UserEvent(UserEvent::Exit(code)) => {
                *control_flow = ControlFlow::ExitWithCode(code);
            }
            _ => {}
        }
    });
}
