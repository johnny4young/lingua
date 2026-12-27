import { createStartupGuard, loadStartupRenderer, startupFailureMessage } from './startup';
import { app, BrowserWindow, globalShortcut, ipcMain, net, protocol, session, dialog, safeStorage } from 'electron';
import { typedHandle } from './ipc/typedHandle';
import path from 'node:path';
import { extractLinguaDeepLinkUrl, type DeepLinkTarget } from '../shared/deepLinks';
import {
  consumePendingDeepLink,
  createDeepLinkRuntimeState,
  handleIncomingDeepLink,
  markDeepLinkRendererReady,
  primeDeepLinkFromArgv,
} from './deepLinkState';
import { createGlobalQuickLauncherController, createQuickLauncherTrigger } from './globalQuickLauncher';
import { createQuitDisposalHandler } from './quitDisposal';
import type { GlobalQuickLauncherConfig } from '../shared/globalQuickLauncher';
import { bootCrashReporter } from './crashReporter';
import { installPermissionHandlers } from './permissionHandlers';
import {
  readConsentMirror,
  registerConsentHandlers,
  resolveConsentMirrorPath,
} from './ipc/consent';
import { registerSecretHandlers } from './ipc/secrets';
import { createSecretStore, resolveSecretsDir } from './secretStore';
import { registerSqlDbHandlers } from './ipc/sqlDb';
import { registerSqlLocalHandlers } from './ipc/sqlLocal';
import { createCrossSourceStager } from './sqlCrossSource';
import { createSqlDbService } from './sqlDbService';
import { createConnectionCatalog, resolveConnectionCatalogPath } from './sqlConnectionCatalog';
import { createSystemSshTargets } from './sqlSsh/sshTargets';
import { disposeSqlHost, sqlHost } from './sqlHostProcess';
import { createSqlLocalHost } from './sqlLocalProcess';
import { createSqlLocalService, nativeSqlEngineAvailable, type SqlLocalService } from './sqlLocal/service';
import { licenseTier } from './licenseTier';
import { blockedPathFamily } from './ipc/permissions';
import { registerFormatterHandlers } from './formatters';
import { registerGoHandlers } from './go-compiler';
import { registerRustHandlers } from './rust-compiler';
import { configureToolchainBinaryStore } from './runners/toolchainBinary';
import { registerRubyHandlers } from './ruby-runner';
import { registerNodeJSHandlers } from './node-runner';
import { registerAltJsRuntimeHandlers } from './altJsRuntimes';
import { registerAppInfoHandlers } from './ipc/appInfo';
import { registerFileSystemHandlers } from './ipc/fileSystem';
import { registerLocaleHandlers } from './ipc/locale';
import { desktopSmokeRendererArguments, registerDesktopSmokeHandlers } from './ipc/desktopSmoke';
import { registerEnvHandlers } from './ipc/env';
import { registerTypeScriptHandlers } from './ipc/typescriptStrip';
import { registerLspHandlers, disposeLspBridge } from './ipc/lsp';
import { registerProfileHandlers } from './ipc/profile';
import { registerRecoveryHandlers } from './ipc/recovery';
import { registerDependencyHandlers } from './ipc/dependencies';
import { registerGitHandlers } from './ipc/git';
import { registerUtilityPopoutHandlers } from './ipc/utilityPopout';
import { createUtilityPopoutManager } from './utilityPopout';
import { registerJsSandboxHandlers } from './ipc/jsSandbox';
import { createJsSandboxManager } from './jsSandbox';
import { registerProjectTestHandlers } from './ipc/projectTests';
import { registerProjectTerminalHandlers } from './ipc/projectTerminal';
import { disposeLocalMcpServerIfLoaded, registerLocalMcpHandlers } from './ipc/localMcp';
import { disposeHttpRuns, registerHttpHandlers } from './ipc/http';
import {
  disposePythonDebuggerSessions,
  registerPythonDebuggerHandlers,
} from './ipc/pythonDebugger';
import { disposeGoDebuggerSessions, registerGoDebuggerHandlers } from './ipc/goDebugger';
import { disposeRustDebuggerSessions, registerRustDebuggerHandlers } from './ipc/rustDebugger';
import { disposeNativeRuns } from './runners/nativeRunLifecycle';
import { disposeNativeRunTempDirs } from './runners/nativeRunTempDirs';
import { disposeProjectTestRuns } from './projectTests';
import { disposeProjectTerminalSessions } from './projectTerminal';
import { registerPluginHandlers } from './plugins';
import { getTrustedRendererUrl, isAllowedNavigationTarget } from './security';
import { registerUpdater } from './updater';
import { createLicenseRuntime, parseEmbeddedPublicKey } from './license';
import { registerLicenseHandlers } from './ipc/license';
import { installOfflineSmokeFilter, isOfflineSmokeRequested } from './offlineSmoke';
import { installDirtyCloseGuard } from './windowCloseGuard';
import {
  crashLoopAction,
  crashLoopDialogMessage,
  createRendererCrashRecovery,
} from './rendererCrashRecovery';
import { hasSafeModeQuery, withSafeModeQuery } from '../shared/safeMode';
import {
  installRendererProtocol,
  registerRendererScheme,
  RENDERER_ENTRY_URL,
} from './rendererProtocol';
import { migrateRendererStorage, storageMigrationNoticeFor } from './rendererStorageMigration';
import type { StorageMigrationNotice } from '../shared/ipcContract';
import {
  readBuildChannel,
  resolveUserDataOverride,
  resolveUserDataProfile,
  shouldRegisterProtocolClient,
  type UserDataProfile,
} from './userDataProfile';

registerRendererScheme(protocol);

let forceQuit = false;
let quitInitiated = false;
let mainWindowCloseApproved = false;
let mainWindow: BrowserWindow | null = null;
let rendererStorageMigration: Promise<void> | null = null;
let storageMigrationNotice: StorageMigrationNotice | null = null;
const crashLoopPromptsInFlight = new WeakSet<BrowserWindow>();
const rendererCrashRecovery = createRendererCrashRecovery({
  onCrashLoop: (_details, win) => {
    if (win.isDestroyed() || crashLoopPromptsInFlight.has(win)) return;
    crashLoopPromptsInFlight.add(win);
    let languages: string[] = [];
    try {
      languages = app.getPreferredSystemLanguages();
    } catch {
      /* English fallback before readiness. */
    }
    let alreadyInSafeMode = false;
    try {
      alreadyInSafeMode = !win.webContents.isDestroyed() && hasSafeModeQuery(win.webContents.getURL());
    } catch {
      alreadyInSafeMode = false;
    }
    const copy = crashLoopDialogMessage(languages);
    try {
      void dialog
        .showMessageBox(win, {
          type: 'error',
          buttons: [...copy.buttons],
          defaultId: alreadyInSafeMode ? 2 : 0,
          cancelId: 2,
          title: copy.title,
          message: copy.message,
          detail: copy.detail,
        })
        .then(({ response }) => {
          const action = crashLoopAction(
            response,
            !win.isDestroyed() && !win.webContents.isDestroyed()
          );
          if (action === 'safe-mode') {
            if (!alreadyInSafeMode) {
              rendererCrashRecovery.reset();
            }
            void win
              .loadURL(withSafeModeQuery(resolveRendererDocumentUrl()))
              .catch(() => {});
          } else if (action === 'reload') {
            win.webContents.reload();
          } else if (action === 'quit') {
            forceQuit = true;
            app.quit();
          }
        })
        .catch(() => {})
        .finally(() => {
          crashLoopPromptsInFlight.delete(win);
        });
    } catch {
      crashLoopPromptsInFlight.delete(win);
    }
  },
});
// Generous for a large SQL database, but a launch never waits on the copy forever.
const ORIGIN_MIGRATION_DEADLINE_MS = 5 * 60_000;
let initialized = false;
let mainWindowReady = false;
const deepLinkState = createDeepLinkRuntimeState();
const quickLauncher = createGlobalQuickLauncherController(globalShortcut);

function focusMainWindow() {
  if (!mainWindow || mainWindow.isDestroyed() || !mainWindowReady) {
    return;
  }

  if (mainWindow.isMinimized()) {
    mainWindow.restore();
  }

  if (!mainWindow.isVisible()) {
    mainWindow.show();
  }

  mainWindow.focus();
}

/** Same path as `activate`: recreate the window when the app outlived it on macOS. */
function ensureMainWindow(): boolean {
  if (!initialized || startup.signal.aborted) return false;
  if (mainWindow && !mainWindow.isDestroyed()) return false;
  const hasNonPopoutWindow = BrowserWindow.getAllWindows().some(
    win => !utilityPopoutManager.isPopoutWindow(win) && !jsSandboxManager.isRunnerWindow(win)
  );
  if (hasNonPopoutWindow) return false;
  void startup.run('renderer-load', createWindow);
  return true;
}

function resolveRendererDocumentUrl(): string {
  const rendererUrl = getTrustedRendererUrl(
    process.env.LINGUA_RENDERER_URL ?? MAIN_WINDOW_VITE_DEV_SERVER_URL
  );
  return rendererUrl ?? RENDERER_ENTRY_URL;
}

const utilityPopoutManager = createUtilityPopoutManager({
  getMainWindow: () => mainWindow,
  openMainWindow: ensureMainWindow,
  getDocumentBaseUrl: resolveRendererDocumentUrl,
  shouldDeferCloseOnQuit: () =>
    quitInitiated && !forceQuit && Boolean(mainWindow && !mainWindow.isDestroyed()),
});

const jsSandboxManager = createJsSandboxManager({
  rendererRoot: path.join(__dirname, `../renderer/${MAIN_WINDOW_VITE_NAME}`),
  preloadPath: path.join(__dirname, 'jsRunnerPreload.js'),
  getDevRendererUrl: () =>
    getTrustedRendererUrl(process.env.LINGUA_RENDERER_URL ?? MAIN_WINDOW_VITE_DEV_SERVER_URL),
});

const quickLauncherTrigger = createQuickLauncherTrigger({
  isRendererReady: () =>
    Boolean(mainWindow && !mainWindow.isDestroyed() && mainWindowReady && deepLinkState.rendererReady),
  hasWindow: () => Boolean(mainWindow && !mainWindow.isDestroyed()),
  createWindow: ensureMainWindow,
  focusWindow: focusMainWindow,
  sendOpen: () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('app:quick-launcher-open');
    }
  },
});

function dispatchDeepLinkToRenderer(target: DeepLinkTarget): boolean {
  if (!mainWindow || mainWindow.isDestroyed()) {
    return false;
  }

  mainWindow.webContents.send('app:deep-link', target);
  return true;
}

function handleDeepLink(rawUrl: string) {
  const target = handleIncomingDeepLink(deepLinkState, rawUrl, dispatchDeepLinkToRenderer);
  if (!target) {
    return;
  }

  focusMainWindow();
}

function registerProtocolClient(profile: UserDataProfile) {
  if (!shouldRegisterProtocolClient(profile, process.env.LINGUA_DEV_PROTOCOL_CLIENT === '1')) {
    return;
  }
  if (!app.isPackaged && !process.defaultApp) {
    return;
  }

  if (process.defaultApp && process.argv[1]) {
    app.setAsDefaultProtocolClient('lingua', process.execPath, [path.resolve(process.argv[1])]);
    return;
  }

  app.setAsDefaultProtocolClient('lingua');
}

let sqlLocalService: SqlLocalService | null = null;
const disposeSqlLocalService = () => sqlLocalService?.dispose();

const SHUTDOWN_DISPOSE_DEADLINE_MS = 3_500;

async function disposeMainResources(): Promise<void> {
  // A failed disposer must not strand the remaining children or prevent exit.
  const tasks: Promise<unknown>[] = [];
  for (const dispose of [
    disposeNativeRuns,
    disposeNativeRunTempDirs,
    disposeLspBridge,
    disposeProjectTestRuns,
    disposeProjectTerminalSessions,
    disposeLocalMcpServerIfLoaded,
    disposeHttpRuns,
    disposePythonDebuggerSessions,
    disposeGoDebuggerSessions,
    disposeRustDebuggerSessions,
    disposeSqlHost,
    disposeSqlLocalService,
    () => quickLauncher.dispose(),
    () => utilityPopoutManager.disposeAll(),
    () => jsSandboxManager.disposeAll(),
  ]) {
    try {
      tasks.push(
        Promise.resolve(dispose()).catch(() => {
          console.warn('[lingua] shutdown cleanup failed');
        })
      );
    } catch {
      console.warn('[lingua] shutdown cleanup failed');
    }
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      Promise.allSettled(tasks),
      new Promise<void>(resolve => {
        timer = setTimeout(resolve, SHUTDOWN_DISPOSE_DEADLINE_MS);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

const startup = createStartupGuard(
  failure => {
    forceQuit = true;
    markDeepLinkRendererReady(deepLinkState, false);
    disposeMainResources();
    console.error(`[lingua] startup failed: ${failure.stage}/${failure.code}`);
    let languages: string[] = [];
    try {
      languages = app.getPreferredSystemLanguages();
    } catch {
      /* English fallback before readiness. */
    }
    const message = startupFailureMessage(failure, languages);
    dialog.showErrorBox(message.title, message.content);
  },
  () => app.exit(1)
);

/** Runs before the first built-renderer load; a failure is logged and the app still opens. */
function migrateRendererStorageOnce(
  window: BrowserWindow,
  startupSignal: AbortSignal
): Promise<void> {
  const signal = AbortSignal.any([
    startupSignal,
    AbortSignal.timeout(ORIGIN_MIGRATION_DEADLINE_MS),
  ]);
  // The window stays hidden until the renderer loads; the Dock or taskbar shows the copy.
  const progress = (fraction: number) => {
    if (!window.isDestroyed()) window.setProgressBar(fraction);
  };
  rendererStorageMigration ??= migrateRendererStorage({
    userDataDir: app.getPath('userData'),
    BrowserWindow,
    session: session.defaultSession,
    onProgress: (done, total) => progress(total > 0 ? done / total : -1),
    signal,
  })
    .then(
      result => {
        storageMigrationNotice = storageMigrationNoticeFor(result);
        if (result.status === 'failed') {
          console.warn(`[lingua] renderer storage migration failed: ${result.marker.error}`);
        }
      },
      () => console.warn('[lingua] renderer storage migration failed')
    )
    .finally(() => progress(-1));
  return rendererStorageMigration;
}

const createWindow = async () => {
  if (startup.signal.aborted) return;
  const rendererUrl = getTrustedRendererUrl(
    process.env.LINGUA_RENDERER_URL ?? MAIN_WINDOW_VITE_DEV_SERVER_URL
  );
  const rendererDocumentUrl = rendererUrl ?? RENDERER_ENTRY_URL;
  const window = new BrowserWindow({
    width: 1400,
    height: 900,
    minWidth: 1024,
    minHeight: 768,
    title: 'Lingua',
    titleBarStyle: 'hiddenInset',
    // Centres the macOS traffic lights in the 48 px command bar.
    trafficLightPosition: { x: 16, y: 16 },
    show: false, // Show only when content is ready to avoid white flash
    backgroundColor: '#0a0a0f',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      additionalArguments: desktopSmokeRendererArguments(),
      // Pin the Electron default so a future edit cannot silently disable it.
      webSecurity: true,
    },
  });
  mainWindow = window;
  mainWindowReady = false;
  mainWindowCloseApproved = false;
  if (!forceQuit) {
    quitInitiated = false;
  }
  let loaded = false;
  let painted = false;
  const closed = new AbortController();
  markDeepLinkRendererReady(deepLinkState, false);

  // Dirty-close intercept: ask the renderer to check for unsaved tabs. A
  // crashed renderer can never answer `app:force-close`, so the guard lets
  // that window close instead of blocking `app.quit()` / `quitAndInstall()`.
  installDirtyCloseGuard(
    window,
    () => forceQuit || mainWindowCloseApproved || !loaded
  );
  rendererCrashRecovery.attach(window, {
    shouldAutoReload: () => loaded && !forceQuit,
    // The window itself stays usable; the reloaded renderer reports ready again.
    onRendererGone: () => {
      markDeepLinkRendererReady(deepLinkState, false);
      if (!forceQuit) {
        quitInitiated = false;
      }
    },
  });
  window.webContents.on('unresponsive', () => {
    // Unresponsive is recoverable (Electron pairs it with `responsive`),
    // so don't flip forceQuit here — but log it for diagnosis.
    console.warn('[lingua] renderer became unresponsive');
  });

  // Show window once the renderer is ready
  window.once('ready-to-show', () => {
    painted = true;
    if (loaded && !startup.signal.aborted && !window.isDestroyed()) window.show();
  });

  window.on('closed', () => {
    closed.abort();
    if (mainWindow === window) {
      markDeepLinkRendererReady(deepLinkState, false);
      quickLauncherTrigger.clearPending();
      mainWindow = null;
      mainWindowReady = false;
    }
  });

  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-attach-webview', event => {
    event.preventDefault();
  });
  window.webContents.on('will-navigate', (event, targetUrl) => {
    if (!isAllowedNavigationTarget(targetUrl, rendererDocumentUrl)) {
      event.preventDefault();
    }
  });
  // Server-issued 3xx redirects fire `will-redirect`, which `will-navigate`
  // does not cover — gate them with the identical allowlist so a redirect
  // cannot reach an origin a direct navigation would be denied.
  window.webContents.on('will-redirect', (event, targetUrl) => {
    if (!isAllowedNavigationTarget(targetUrl, rendererDocumentUrl)) {
      event.preventDefault();
    }
  });

  try {
    const loadSignal = AbortSignal.any([startup.signal, closed.signal]);
    // The window already exists, so closing the hidden migration pages cannot end the app.
    if (!rendererUrl) await migrateRendererStorageOnce(window, loadSignal);
    await loadStartupRenderer(
      () => window.loadURL(rendererDocumentUrl),
      loadSignal,
      Boolean(rendererUrl)
    );
    if (startup.signal.aborted || window.isDestroyed()) return;
    loaded = true;
    mainWindowReady = true;
    if (painted) window.show();
    quickLauncherTrigger.rendererReady();
  } catch (error) {
    // Closing a not-yet-loaded window is cancellation, not a startup failure.
    if (!closed.signal.aborted) throw error;
  }

  // DevTools available via Cmd+Option+I but not opened automatically
};

function registerPrimaryInstance() {
  configureToolchainBinaryStore(app.getPath('userData'));
  registerGoHandlers();
  registerRustHandlers();
  registerRubyHandlers();
  registerNodeJSHandlers();
  registerAltJsRuntimeHandlers();
  registerFormatterHandlers();
  registerAppInfoHandlers();
  registerDesktopSmokeHandlers();
  registerEnvHandlers();
  registerTypeScriptHandlers();
  registerFileSystemHandlers();
  registerLocaleHandlers();
  registerLspHandlers();
  registerPluginHandlers();
  registerProfileHandlers();
  registerRecoveryHandlers();
  registerDependencyHandlers();
  registerGitHandlers();
  registerProjectTestHandlers();
  registerProjectTerminalHandlers();
  registerLocalMcpHandlers(() => app.getVersion());
  registerHttpHandlers();
  registerPythonDebuggerHandlers();
  registerGoDebuggerHandlers();
  registerRustDebuggerHandlers();
  registerUtilityPopoutHandlers(utilityPopoutManager);
  registerJsSandboxHandlers(jsSandboxManager);

  ipcMain.on('app:force-close', event => {
    if (!mainWindow || mainWindow.isDestroyed() || event.sender !== mainWindow.webContents) {
      return;
    }
    if (!quitInitiated && utilityPopoutManager.hasOpenWindows()) {
      mainWindowCloseApproved = true;
      mainWindow.close();
      return;
    }
    forceQuit = true;
    app.quit();
  });

  ipcMain.on('app:cancel-close', event => {
    if (!mainWindow || mainWindow.isDestroyed() || event.sender !== mainWindow.webContents) {
      return;
    }
    quitInitiated = false;
    mainWindowCloseApproved = false;
  });

  typedHandle('app:consume-pending-deep-link', () => consumePendingDeepLink(deepLinkState));
  typedHandle('app:consume-storage-migration-notice', () => {
    const notice = storageMigrationNotice;
    storageMigrationNotice = null;
    return notice;
  });
  typedHandle('app:consume-renderer-recovery', () => rendererCrashRecovery.consumePendingNotice());
  typedHandle('app:get-global-quick-launcher', () => quickLauncher.getState());
  typedHandle('app:set-global-quick-launcher', (_event, rawConfig: unknown) => {
    const cfg =
      typeof rawConfig === 'object' && rawConfig !== null
        ? (rawConfig as Partial<GlobalQuickLauncherConfig>)
        : {};
    const config: GlobalQuickLauncherConfig = {
      enabled: cfg.enabled === true,
      shortcut: typeof cfg.shortcut === 'string' ? cfg.shortcut : '',
    };
    return quickLauncher.apply(config, () => quickLauncherTrigger.trigger());
  });
  ipcMain.on('app:deep-link-renderer-ready', () => {
    markDeepLinkRendererReady(deepLinkState, true);
    // The palette subscription is registered in the same commit as this signal.
    quickLauncherTrigger.rendererReady();
  });

  const requestAppQuit = () => {
    if (app.isReady()) {
      app.quit();
      return;
    }

    app.once('ready', () => {
      app.quit();
    });
  };

  process.once('SIGINT', requestAppQuit);
  process.once('SIGTERM', requestAppQuit);

  primeDeepLinkFromArgv(deepLinkState, process.argv);

  app.on('second-instance', (_event, argv) => {
    focusMainWindow();
    const deepLinkUrl = extractLinguaDeepLinkUrl(argv);
    if (deepLinkUrl) {
      handleDeepLink(deepLinkUrl);
    }
  });

  app.on('open-url', (event, url) => {
    event.preventDefault();
    handleDeepLink(url);
  });

  app.once('ready', () => {
    void startup.run('initialization', async signal => {
      // deny-by-default permission posture. Install before any
      // window loads so the very first renderer request is already gated. Only the
      // main-frame clipboard read/write grants in `permissionHandlers` are allowed;
      // media / geolocation / notifications / subframe requests / etc. are refused.
      installPermissionHandlers(session.defaultSession);
      installRendererProtocol({
        protocol,
        net,
        rendererRoot: path.join(__dirname, `../renderer/${MAIN_WINDOW_VITE_NAME}`),
      });

      // Install the offline-smoke webRequest filter
      // before any window loads, so the very first renderer request is
      // already gated. Production sessions never set the env var.
      if (isOfflineSmokeRequested()) {
        installOfflineSmokeFilter(session.defaultSession);
      }

      const userDataDir = app.getPath('userData');
      const mirrorPath = resolveConsentMirrorPath(userDataDir);
      // Register the IPC writer first so the renderer's `setTelemetryConsent`
      // always has a live handler by the time the window loads.
      registerConsentHandlers(mirrorPath);
      // Boot the crash reporter BEFORE `createWindow()` so the reporter is
      // attached for the renderer process from its first tick — fixes the
      // early-crash-coverage gap the staged-diff review flagged.
      await bootCrashReporter({
        appVersion: app.getVersion(),
        readConsentAtBoot: () => readConsentMirror(mirrorPath),
      });

      if (signal.aborted) return;

      // Start the internal runtime before the window, but do not keep its
      // disk read + token verification on the first-paint critical path. The IPC
      // handlers register synchronously against the shared promise; a renderer
      // getState call that wins the race waits for the verified snapshot instead
      // of observing an unregistered channel or a free-tier sentinel.
      const licenseRuntime = createLicenseRuntime({
        userDataDir,
        publicKeyJwk: parseEmbeddedPublicKey(__LINGUA_LICENSE_PUBLIC_KEY_JWK__),
      });
      registerLicenseHandlers(licenseRuntime);
      const secretStore = createSecretStore({ dir: resolveSecretsDir(userDataDir), safeStorage });
      registerSecretHandlers(secretStore);
      const sqlLocalAvailable = nativeSqlEngineAvailable();
      sqlLocalService = createSqlLocalService({ createHost: createSqlLocalHost, root: path.join(userDataDir, 'sql-local'), available: () => sqlLocalAvailable });
      const sqlDbService = createSqlDbService({
        catalog: createConnectionCatalog(resolveConnectionCatalogPath(userDataDir)),
        secrets: secretStore,
        host: sqlHost,
        tier: async () => licenseTier((await licenseRuntime).getSnapshot()),
        blockedPath: blockedPathFamily,
        ssh: createSystemSshTargets(userDataDir, blockedPathFamily),
      });
      registerSqlDbHandlers(
        sqlDbService,
        blockedPathFamily,
        createCrossSourceStager({ dbService: sqlDbService, getLocalService: () => sqlLocalService })
      );
      registerSqlLocalHandlers(sqlLocalService, blockedPathFamily);

      registerProtocolClient(userDataProfile);
      registerUpdater();
      initialized = true;
      await startup.run('renderer-load', createWindow);
    });
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') {
      app.quit();
    }
  });

  app.on('before-quit', () => {
    quitInitiated = true;
    if (!initialized) startup.stop();
  });
  // Not before-quit: the dirty-tab prompt can still cancel the quit there.
  const handleWillQuit = createQuitDisposalHandler(disposeMainResources, () => app.exit(0));
  app.on('will-quit', event => {
    startup.stop();
    handleWillQuit(event);
  });

  app.on('activate', () => {
    if (!initialized || startup.signal.aborted) return;
    if (mainWindow && !mainWindow.isDestroyed()) {
      focusMainWindow();
      return;
    }
    ensureMainWindow();
  });
}

const userDataProfile = resolveUserDataProfile({
  isPackaged: app.isPackaged,
  buildChannel: readBuildChannel(app.getAppPath()),
});

void startup.run('initialization', () => {
  // Test, dev and local builds do not contend with or mutate the installed application's data.
  const userDataOverride = resolveUserDataOverride({
    profile: userDataProfile,
    defaultUserDataDir: app.getPath('userData'),
    smokeUserDataDir: process.env.LINGUA_SMOKE_USER_DATA_DIR,
  });
  if (userDataOverride) app.setPath('userData', userDataOverride);
  if (!app.requestSingleInstanceLock()) {
    startup.stop();
    app.quit();
    return;
  }
  registerPrimaryInstance();
});
