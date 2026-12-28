import { readdir as fsReaddir } from 'node:fs/promises';
import path from 'node:path';
import {
  BrowserWindow,
  ipcMain as electronIpcMain,
  MessageChannelMain,
  net as electronNet,
  session as electronSession,
  type IpcMain,
  type IpcMainEvent,
  type Session,
  type WebContents,
} from 'electron';
import { DESKTOP_RENDERER_ORIGIN } from '../shared/desktopRendererOrigin';
import {
  isOutOfMemoryGoneDetails,
  JS_SANDBOX_RUNNER_PATH,
  type JsSandboxEnsureReadyResult,
  type JsSandboxProcessGoneEvent,
} from '../shared/jsSandbox';
import { installOfflineSmokeFilter, isOfflineSmokeRequested } from './offlineSmoke';
import { installRendererProtocol, RENDERER_JS_RUNNER_URL } from './rendererProtocol';

const JS_SANDBOX_PARTITION = 'lingua-js-sandbox';
const JS_SANDBOX_HEAP_FLAG = '--js-flags=--max-old-space-size=512';
const DEFAULT_IDLE_TIMEOUT_MS = 10 * 60_000;
const PACKAGED_JS_WORKER_PATTERN = /^js-worker-[A-Za-z0-9_-]{8}\.js$/;

const managedRunnerWindows = new WeakSet<BrowserWindow>();

/** True when `win` is an internal hidden JS/TS runner window, not a user window. */
export function isJsSandboxRunnerWindow(win: BrowserWindow): boolean {
  return managedRunnerWindows.has(win);
}

export interface JsSandboxManager {
  ensureReady: (
    ownerWebContents: WebContents,
    handshakeToken: string
  ) => Promise<JsSandboxEnsureReadyResult>;
  restart: (ownerWebContentsId: number) => void;
  isRunnerWindow: (win: BrowserWindow) => boolean;
  disposeAll: () => void;
}

interface JsSandboxManagerOptions {
  rendererRoot: string;
  preloadPath: string;
  getDevRendererUrl: () => string | null;
  idleTimeoutMs?: number;
  isOfflineSmoke?: () => boolean;
  readdir?: (dir: string) => Promise<string[]>;
  net?: { fetch: (input: string) => Promise<Response> };
  getSessionFromPartition?: (partition: string) => Session;
  createBrowserWindow?: (options: Electron.BrowserWindowConstructorOptions) => BrowserWindow;
  createMessageChannel?: () => MessageChannelMain;
  ipcMain?: Pick<IpcMain, 'on' | 'removeListener'>;
}

interface OwnerState {
  readonly ownerId: number;
  readonly ownerWebContents: WebContents;
  runnerWindow: BrowserWindow | null;
  runnerWebContentsId: number | null;
  bootPromise: Promise<BrowserWindow> | null;
  activeRuns: number;
  idleTimer: ReturnType<typeof setTimeout> | null;
  intentionalClose: boolean;
  disposed: boolean;
  detachOwnerListeners: () => void;
}

function resolveIdleTimeoutMs(explicitMs?: number): number {
  if (typeof explicitMs === 'number' && Number.isFinite(explicitMs) && explicitMs > 0) {
    return explicitMs;
  }
  const raw = process.env.LINGUA_JS_SANDBOX_IDLE_MS;
  if (raw) {
    const parsed = Number.parseInt(raw, 10);
    if (Number.isInteger(parsed) && parsed > 0) {
      return parsed;
    }
  }
  return DEFAULT_IDLE_TIMEOUT_MS;
}

function normalizeExactUrl(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.username || parsed.password) return null;
    parsed.hash = '';
    return parsed.href;
  } catch {
    return null;
  }
}

export function createJsSandboxManager(options: JsSandboxManagerOptions): JsSandboxManager {
  const idleTimeoutMs = resolveIdleTimeoutMs(options.idleTimeoutMs);
  const readdir = options.readdir ?? ((dir: string) => fsReaddir(dir));
  const net = options.net ?? electronNet;
  const isOfflineSmoke = options.isOfflineSmoke ?? isOfflineSmokeRequested;
  const getSessionFromPartition =
    options.getSessionFromPartition ??
    ((partition: string) => electronSession.fromPartition(partition));
  const createBrowserWindow =
    options.createBrowserWindow ??
    ((winOptions: Electron.BrowserWindowConstructorOptions) => new BrowserWindow(winOptions));
  const createMessageChannel = options.createMessageChannel ?? (() => new MessageChannelMain());
  const ipc = options.ipcMain ?? electronIpcMain;

  const owners = new Map<number, OwnerState>();
  const ownRunnerWindows = new WeakSet<BrowserWindow>();
  let configuredSession: Session | null = null;
  let cachedPackagedWorkerUrl: string | null = null;
  let disposing = false;

  const ensureRunnerSession = (devRendererUrl: string | null): Session => {
    if (configuredSession) return configuredSession;
    const runnerSession = getSessionFromPartition(JS_SANDBOX_PARTITION);
    runnerSession.setPermissionRequestHandler((_webContents, _permission, callback) => {
      callback(false);
    });
    runnerSession.setPermissionCheckHandler(() => false);
    if (!devRendererUrl) {
      installRendererProtocol({
        protocol: runnerSession.protocol,
        net,
        rendererRoot: options.rendererRoot,
      });
    }
    if (isOfflineSmoke()) {
      installOfflineSmokeFilter(runnerSession);
    }
    configuredSession = runnerSession;
    return runnerSession;
  };

  const resolveWorkerUrl = async (
    devRendererUrl: string | null
  ): Promise<{ ok: true; url: string } | { ok: false; error: string }> => {
    if (devRendererUrl) {
      try {
        const origin = new URL(devRendererUrl).origin;
        return { ok: true, url: `${origin}/src/renderer/workers/js-worker.ts` };
      } catch {
        return { ok: false, error: 'Invalid dev renderer URL' };
      }
    }
    if (cachedPackagedWorkerUrl) {
      return { ok: true, url: cachedPackagedWorkerUrl };
    }
    try {
      const assetsDir = path.join(options.rendererRoot, 'assets');
      const entries = await readdir(assetsDir);
      const matches = entries.filter((name) => PACKAGED_JS_WORKER_PATTERN.test(name));
      if (matches.length !== 1) {
        return {
          ok: false,
          error: `Expected 1 packaged js-worker bundle, found ${matches.length}`,
        };
      }
      cachedPackagedWorkerUrl = `${DESKTOP_RENDERER_ORIGIN}/assets/${matches[0]}`;
      return { ok: true, url: cachedPackagedWorkerUrl };
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : 'Failed to inspect packaged worker assets',
      };
    }
  };

  const resolveRunnerDocumentUrl = (devRendererUrl: string | null): string | null => {
    if (!devRendererUrl) return RENDERER_JS_RUNNER_URL;
    try {
      const origin = new URL(devRendererUrl).origin;
      return `${origin}${JS_SANDBOX_RUNNER_PATH}`;
    } catch {
      return null;
    }
  };

  const clearIdleTimer = (owner: OwnerState): void => {
    if (owner.idleTimer !== null) {
      clearTimeout(owner.idleTimer);
      owner.idleTimer = null;
    }
  };

  const clearRunnerState = (owner: OwnerState): void => {
    clearIdleTimer(owner);
    owner.runnerWindow = null;
    owner.runnerWebContentsId = null;
    owner.bootPromise = null;
    owner.activeRuns = 0;
  };

  const destroyRunnerWindow = (win: BrowserWindow | null): void => {
    if (!win || win.isDestroyed()) return;
    try {
      win.destroy();
    } catch {
      /* ignore already-destroyed window */
    }
  };

  const evictOwner = (ownerId: number): void => {
    const owner = owners.get(ownerId);
    if (!owner || owner.disposed || owner.activeRuns > 0 || !owner.runnerWindow) return;
    const win = owner.runnerWindow;
    owner.intentionalClose = true;
    clearRunnerState(owner);
    destroyRunnerWindow(win);
    owner.intentionalClose = false;
    if (!owner.ownerWebContents.isDestroyed()) {
      owner.ownerWebContents.send('js-sandbox:evicted');
    }
  };

  const scheduleIdleTimer = (owner: OwnerState): void => {
    clearIdleTimer(owner);
    if (disposing || owner.disposed || !owner.runnerWindow || owner.activeRuns > 0) return;
    owner.idleTimer = setTimeout(() => {
      owner.idleTimer = null;
      evictOwner(owner.ownerId);
    }, idleTimeoutMs);
    owner.idleTimer.unref?.();
  };

  const handleActivity = (event: IpcMainEvent, rawPayload: unknown): void => {
    if (disposing) return;
    if (typeof rawPayload !== 'object' || rawPayload === null) return;
    const activeRuns = (rawPayload as { activeRuns?: unknown }).activeRuns;
    if (typeof activeRuns !== 'number' || !Number.isInteger(activeRuns) || activeRuns < 0) return;

    for (const owner of owners.values()) {
      if (owner.runnerWebContentsId !== event.sender.id) continue;
      owner.activeRuns = activeRuns;
      if (activeRuns > 0) {
        clearIdleTimer(owner);
      } else {
        scheduleIdleTimer(owner);
      }
      return;
    }
  };

  ipc.on('js-runner:activity', handleActivity);

  const getOrCreateOwner = (ownerWebContents: WebContents): OwnerState => {
    const ownerId = ownerWebContents.id;
    const existing = owners.get(ownerId);
    if (existing) return existing;

    const owner: OwnerState = {
      ownerId,
      ownerWebContents,
      runnerWindow: null,
      runnerWebContentsId: null,
      bootPromise: null,
      activeRuns: 0,
      idleTimer: null,
      intentionalClose: false,
      disposed: false,
      detachOwnerListeners: () => {},
    };

    const onOwnerDestroyed = () => {
      owner.disposed = true;
      const win = owner.runnerWindow;
      owner.intentionalClose = true;
      clearRunnerState(owner);
      owner.detachOwnerListeners();
      owners.delete(ownerId);
      destroyRunnerWindow(win);
    };

    const onOwnerReset = () => {
      // A navigation or reload drops the renderer's MessagePort; reset activeRuns
      // so the runner window can evict on schedule if nothing else runs.
      owner.activeRuns = 0;
      if (owner.runnerWindow && !owner.runnerWindow.isDestroyed()) {
        scheduleIdleTimer(owner);
      }
    };

    const onDidStartNavigation = (
      _event: Electron.Event,
      _url: string,
      isInPlace: boolean,
      isMainFrame: boolean
    ) => {
      if (isMainFrame && !isInPlace) {
        onOwnerReset();
      }
    };

    ownerWebContents.once('destroyed', onOwnerDestroyed);
    ownerWebContents.on('did-start-navigation', onDidStartNavigation);
    ownerWebContents.on('render-process-gone', onOwnerReset);
    owner.detachOwnerListeners = () => {
      ownerWebContents.removeListener('destroyed', onOwnerDestroyed);
      ownerWebContents.removeListener('did-start-navigation', onDidStartNavigation);
      ownerWebContents.removeListener('render-process-gone', onOwnerReset);
    };

    owners.set(ownerId, owner);
    return owner;
  };

  const bootRunnerWindow = (
    owner: OwnerState,
    runnerSession: Session,
    runnerDocUrl: string
  ): Promise<BrowserWindow> => {
    const normalizedDocUrl = normalizeExactUrl(runnerDocUrl);
    const runnerWin = createBrowserWindow({
      show: false,
      skipTaskbar: true,
      focusable: false,
      width: 1,
      height: 1,
      webPreferences: {
        preload: options.preloadPath,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        webSecurity: true,
        allowRunningInsecureContent: false,
        backgroundThrottling: false,
        session: runnerSession,
        additionalArguments: [JS_SANDBOX_HEAP_FLAG],
      },
    });
    managedRunnerWindows.add(runnerWin);
    ownRunnerWindows.add(runnerWin);

    runnerWin.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    runnerWin.webContents.on('will-attach-webview', (event) => {
      event.preventDefault();
    });
    runnerWin.webContents.on('will-navigate', (event, targetUrl) => {
      if (!normalizedDocUrl || normalizeExactUrl(targetUrl) !== normalizedDocUrl) {
        event.preventDefault();
      }
    });
    runnerWin.webContents.on('will-redirect', (event, targetUrl) => {
      if (!normalizedDocUrl || normalizeExactUrl(targetUrl) !== normalizedDocUrl) {
        event.preventDefault();
      }
    });

    runnerWin.webContents.on('render-process-gone', (_event, details) => {
      if (owner.runnerWindow !== runnerWin) return;
      if (owner.intentionalClose || disposing || owner.disposed) return;
      clearRunnerState(owner);
      destroyRunnerWindow(runnerWin);
      if (!owner.ownerWebContents.isDestroyed()) {
        const payload: JsSandboxProcessGoneEvent = {
          reason: details.reason,
          exitCode: details.exitCode,
          outOfMemory: isOutOfMemoryGoneDetails(details),
        };
        owner.ownerWebContents.send('js-sandbox:process-gone', payload);
      }
    });

    runnerWin.on('closed', () => {
      if (owner.runnerWindow !== runnerWin) return;
      clearRunnerState(owner);
      owner.intentionalClose = false;
    });

    owner.runnerWindow = runnerWin;
    owner.runnerWebContentsId = runnerWin.webContents.id;
    owner.intentionalClose = false;

    const bootPromise = runnerWin
      .loadURL(runnerDocUrl)
      .then(() => {
        if (owner.bootPromise === bootPromise) {
          owner.bootPromise = null;
        }
        if (
          disposing ||
          owner.disposed ||
          owner.ownerWebContents.isDestroyed() ||
          owner.runnerWindow !== runnerWin ||
          runnerWin.isDestroyed()
        ) {
          if (owner.runnerWindow === runnerWin) {
            clearRunnerState(owner);
          }
          destroyRunnerWindow(runnerWin);
          return runnerWin;
        }
        if (owner.activeRuns === 0) {
          scheduleIdleTimer(owner);
        }
        return runnerWin;
      })
      .catch((error) => {
        if (owner.bootPromise === bootPromise) {
          owner.bootPromise = null;
        }
        if (owner.runnerWindow === runnerWin) {
          owner.intentionalClose = true;
          clearRunnerState(owner);
          owner.intentionalClose = false;
        }
        destroyRunnerWindow(runnerWin);
        throw error;
      });

    owner.bootPromise = bootPromise;
    return bootPromise;
  };

  return {
    async ensureReady(ownerWebContents, handshakeToken) {
      if (disposing || ownerWebContents.isDestroyed()) {
        return { ok: false, error: 'Owner window closed' };
      }

      const devRendererUrl = options.getDevRendererUrl();
      const runnerDocUrl = resolveRunnerDocumentUrl(devRendererUrl);
      if (!runnerDocUrl) {
        return { ok: false, error: 'Invalid runner document URL' };
      }

      const workerResult = await resolveWorkerUrl(devRendererUrl);
      if (!workerResult.ok) {
        return { ok: false, error: workerResult.error };
      }
      if (disposing || ownerWebContents.isDestroyed()) {
        return { ok: false, error: 'Owner window closed' };
      }

      const owner = getOrCreateOwner(ownerWebContents);
      const runnerSession = ensureRunnerSession(devRendererUrl);

      let targetWin: BrowserWindow;
      try {
        if (owner.bootPromise) {
          targetWin = await owner.bootPromise;
        } else if (owner.runnerWindow && !owner.runnerWindow.isDestroyed()) {
          targetWin = owner.runnerWindow;
        } else {
          targetWin = await bootRunnerWindow(owner, runnerSession, runnerDocUrl);
        }
      } catch (error) {
        return {
          ok: false,
          error: error instanceof Error ? error.message : 'Failed to start isolated JS runner',
        };
      }

      if (disposing || owner.disposed || ownerWebContents.isDestroyed()) {
        destroyRunnerWindow(targetWin);
        return { ok: false, error: 'Owner window closed' };
      }
      if (owner.runnerWindow !== targetWin || targetWin.isDestroyed()) {
        return { ok: false, error: 'Runner restarted during boot' };
      }

      const { port1, port2 } = createMessageChannel();
      targetWin.webContents.postMessage('js-runner:attach-port', { workerUrl: workerResult.url }, [
        port2,
      ]);
      ownerWebContents.postMessage('js-sandbox:port', { handshakeToken }, [port1]);
      return { ok: true };
    },

    restart(ownerWebContentsId) {
      const owner = owners.get(ownerWebContentsId);
      if (!owner) return;
      const win = owner.runnerWindow;
      owner.intentionalClose = true;
      clearRunnerState(owner);
      destroyRunnerWindow(win);
      owner.intentionalClose = false;
    },

    isRunnerWindow(win) {
      return ownRunnerWindows.has(win);
    },

    disposeAll() {
      if (disposing) return;
      disposing = true;
      ipc.removeListener('js-runner:activity', handleActivity);
      for (const owner of owners.values()) {
        owner.disposed = true;
        owner.intentionalClose = true;
        const win = owner.runnerWindow;
        clearRunnerState(owner);
        owner.detachOwnerListeners();
        destroyRunnerWindow(win);
      }
      owners.clear();
    },
  };
}
