import { app, BrowserWindow } from 'electron';
import { typedHandle } from './ipc/typedHandle';
import { isJsSandboxRunnerWindow } from './jsSandbox';
import type { AppUpdater, ProgressInfo, UpdateInfo } from 'electron-updater';

// electron-updater auto-installs from the platform's updater-native format:
// macOS (zip / Squirrel.Mac), Windows (NSIS), and Linux (AppImage). The feed
// itself is read from the `app-update.yml` electron-builder bakes in from the
// GitHub `publish` provider, so there is no feed URL to configure here.
const SUPPORTED_PLATFORMS = new Set(['darwin', 'win32', 'linux']);
const UPDATE_INTERVAL_MS = 60 * 60 * 1000; // 1 hour

let updateState: UpdateState = {
  status: 'unavailable',
  supported: false,
  enabled: false,
  message: 'Automatic updates are only available in packaged desktop builds.',
};

let registered = false;
let wiredUpdater: Promise<AppUpdater> | null = null;

function isoNow(): string {
  return new Date().toISOString();
}

function broadcastUpdateState(): void {
  for (const window of BrowserWindow.getAllWindows()) {
    if (isJsSandboxRunnerWindow(window)) continue;
    window.webContents.send('updates:state-changed', updateState);
  }
}

function setUpdateState(next: Partial<UpdateState>): void {
  updateState = { ...updateState, ...next };
  if (app.isReady()) {
    broadcastUpdateState();
  }
}

function isTerminalOrInFlightUpdateStatus(status: UpdateState['status']): boolean {
  return status === 'downloaded' || status === 'available';
}

function markCheckingForUpdates(): void {
  if (isTerminalOrInFlightUpdateStatus(updateState.status)) {
    setUpdateState({ lastCheckedAt: isoNow() });
    return;
  }

  setUpdateState({
    status: 'checking',
    message: 'Checking for updates...',
    lastCheckedAt: isoNow(),
  });
}

function markUpdateError(message: string): void {
  // A staged download stays installable when a later check fails, e.g. offline.
  if (updateState.status === 'downloaded') {
    setUpdateState({ lastCheckedAt: isoNow() });
    return;
  }
  setUpdateState({ status: 'error', message, lastCheckedAt: isoNow() });
}

/** UpdateInfo carries `version` plus an optional human `releaseName`. */
function resolveReleaseName(info: UpdateInfo): string {
  return info.releaseName?.trim() || info.version;
}

/** electron-updater release notes can be a string, a per-version array, or null. */
function resolveReleaseNotes(info: UpdateInfo): string | undefined {
  const notes = info.releaseNotes;
  if (typeof notes === 'string' && notes.length > 0) return notes;
  if (Array.isArray(notes)) {
    const joined = notes
      .map((entry) => entry.note ?? '')
      .filter((note) => note.length > 0)
      .join('\n\n');
    return joined.length > 0 ? joined : undefined;
  }
  return undefined;
}

/**
 * electron-updater loads with the first check, ten seconds after launch, not with main.
 * A native import() of this CommonJS package from CommonJS main puts its exports on `default`.
 */
function loadWiredUpdater(): Promise<AppUpdater> {
  wiredUpdater ??= import('electron-updater').then(
    mod => {
      const { autoUpdater } = 'autoUpdater' in mod ? mod : (mod as { default: typeof mod }).default;
      wireAutoUpdater(autoUpdater);
      return autoUpdater;
    },
    (error: unknown) => {
      // Let the next check try again instead of failing every check this session.
      wiredUpdater = null;
      throw error;
    }
  );
  return wiredUpdater;
}

function startUpdater(): void {
  if (!app.isPackaged) {
    setUpdateState({
      status: 'unavailable',
      supported: false,
      enabled: false,
      message: 'Automatic updates are disabled in development builds.',
    });
    return;
  }

  if (!SUPPORTED_PLATFORMS.has(process.platform)) {
    setUpdateState({
      status: 'unavailable',
      supported: false,
      enabled: false,
      message: `Automatic updates are not supported on ${process.platform}.`,
    });
    return;
  }

  setUpdateState({
    status: 'idle',
    supported: true,
    enabled: true,
    message: 'Automatic updates are enabled for this packaged build.',
  });

  // Initial check shortly after launch, then every hour. checkForUpdates()
  // rejects on a transient network/feed error — funnel that into the error
  // state instead of an unhandled rejection.
  const runCheck = () => {
    void loadWiredUpdater()
      .then(autoUpdater => autoUpdater.checkForUpdates())
      .catch((error: unknown) => {
        markUpdateError(error instanceof Error ? error.message : String(error));
      });
  };
  // Neither timer should keep the event loop alive or start a check during
  // shutdown, including a quit before the first ten seconds have elapsed.
  const initialCheck = setTimeout(runCheck, 10_000);
  initialCheck.unref?.();
  const poll = setInterval(runCheck, UPDATE_INTERVAL_MS);
  poll.unref?.();
  // Not before-quit: the dirty-tab prompt can still cancel the quit there.
  app.once('will-quit', () => {
    clearTimeout(initialCheck);
    clearInterval(poll);
  });
}

function wireAutoUpdater(autoUpdater: AppUpdater): void {
  // Download in the background and stage the install for the next quit; the
  // user still gets an explicit "Restart to update" affordance.
  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = true;

  autoUpdater.on('checking-for-update', markCheckingForUpdates);

  autoUpdater.on('update-available', (info: UpdateInfo) => {
    setUpdateState({
      status: 'available',
      message: 'Update available. Downloading...',
      releaseName: resolveReleaseName(info),
      lastCheckedAt: isoNow(),
    });
  });

  autoUpdater.on('update-not-available', () => {
    // Once an update is staged ('available' = in-flight download, 'downloaded'
    // = ready to install), a later "no new update" response is relative to the
    // STAGED version, not the running binary. Overwriting the terminal state
    // would strand the user on the old build, so preserve it.
    if (isTerminalOrInFlightUpdateStatus(updateState.status)) {
      setUpdateState({ lastCheckedAt: isoNow() });
      return;
    }
    setUpdateState({
      status: 'not-available',
      message: 'You are up to date.',
      lastCheckedAt: isoNow(),
      releaseName: undefined,
      releaseNotes: undefined,
      updateURL: undefined,
    });
  });

  autoUpdater.on('download-progress', (progress: ProgressInfo) => {
    setUpdateState({
      status: 'available',
      message: `Downloading update... ${Math.round(progress.percent)}%`,
    });
  });

  autoUpdater.on('update-downloaded', (info: UpdateInfo) => {
    setUpdateState({
      status: 'downloaded',
      message: 'An update has been downloaded and is ready to install.',
      releaseName: resolveReleaseName(info),
      releaseNotes: resolveReleaseNotes(info),
      lastCheckedAt: isoNow(),
    });
  });

  autoUpdater.on('error', (error: Error) => {
    markUpdateError(error?.message || 'Automatic update failed.');
  });
}

export function registerUpdater(): void {
  if (!registered) {
    typedHandle('updates:get-state', async () => updateState);
    typedHandle('updates:check', async () => {
      if (!updateState.enabled) return updateState;

      try {
        markCheckingForUpdates();
        await (await loadWiredUpdater()).checkForUpdates();
      } catch (error) {
        markUpdateError(error instanceof Error ? error.message : String(error));
      }

      return updateState;
    });
    typedHandle('updates:restart', async () => {
      // Defensive recovery: even when local `updateState.status` is not
      // 'downloaded' (e.g. lost to a future state-machine bug),
      // `quitAndInstall()` is safe — electron-updater no-ops when no staged
      // install exists. Only short-circuit when updates are disabled outright.
      if (!updateState.enabled) return false;
      try {
        (await loadWiredUpdater()).quitAndInstall();
        return true;
      } catch {
        return false;
      }
    });
    registered = true;
  }

  if (app.isReady()) {
    startUpdater();
  } else {
    app.once('ready', startUpdater);
  }
}
