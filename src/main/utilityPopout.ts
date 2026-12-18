import { BrowserWindow, screen } from 'electron';
import path from 'node:path';
import {
  isDeveloperUtilityId,
  type DeveloperUtilityId,
} from '../shared/developerUtilityIds';
import {
  buildUtilityPopoutUrl,
  computePopoutWindowBounds,
  DEFAULT_UTILITY_POPOUT_THEME,
  MAX_UTILITY_POPOUT_WINDOWS,
  POPOUT_MIN_HEIGHT,
  POPOUT_MIN_WIDTH,
  sanitizeUtilityPopoutTheme,
  type UtilityPopoutOpenOptions,
  type UtilityPopoutOpenResult,
  type UtilityPopoutPinResult,
  type UtilityPopoutState,
  type UtilityPopoutTheme,
  type UtilityPopoutWorkArea,
} from '../shared/utilityPopout';
import type { IpcPushChannel, IpcPushPayload } from '../shared/ipcContract';
import { desktopSmokeRendererArguments } from './ipc/desktopSmoke';
import { isAllowedNavigationTarget } from './security';

export interface PopoutWebContentsLike {
  readonly id: number;
  setWindowOpenHandler: (handler: () => { action: 'deny' }) => void;
  on: {
    (
      event: 'will-attach-webview',
      listener: (event: { preventDefault: () => void }) => void
    ): void;
    (
      event: 'will-navigate',
      listener: (event: { preventDefault: () => void }, url: string) => void
    ): void;
    (
      event: 'will-redirect',
      listener: (event: { preventDefault: () => void }, url: string) => void
    ): void;
    (
      event: 'render-process-gone',
      listener: (event: unknown, details: { reason?: string }) => void
    ): void;
  };
  send: (channel: string, payload: unknown) => void;
  isDestroyed: () => boolean;
  reload?: () => void;
}

interface PopoutMainWindowLike {
  readonly webContents: Pick<PopoutWebContentsLike, 'id' | 'send' | 'isDestroyed'>;
  isDestroyed: () => boolean;
  isMinimized: () => boolean;
  restore: () => void;
  show: () => void;
  focus: () => void;
}

export interface PopoutWindowLike {
  readonly webContents: PopoutWebContentsLike;
  isDestroyed: () => boolean;
  isMinimized: () => boolean;
  restore: () => void;
  show: () => void;
  focus: () => void;
  close: () => void;
  destroy: () => void;
  setAlwaysOnTop: (flag: boolean) => void;
  isAlwaysOnTop: () => boolean;
  setBackgroundColor: (color: string) => void;
  loadURL: (url: string) => Promise<void>;
  on: {
    (
      event: 'always-on-top-changed',
      listener: (event: unknown, isAlwaysOnTop: boolean) => void
    ): void;
    (event: 'close', listener: (event: { preventDefault: () => void }) => void): void;
    (event: 'closed', listener: () => void): void;
  };
  once: (event: 'ready-to-show', listener: () => void) => void;
}

export interface UtilityPopoutBrowserWindowOptions {
  readonly x?: number;
  readonly y?: number;
  readonly width: number;
  readonly height: number;
  readonly minWidth: number;
  readonly minHeight: number;
  readonly title: string;
  readonly titleBarStyle: 'hiddenInset';
  readonly trafficLightPosition: { readonly x: number; readonly y: number };
  readonly show: boolean;
  readonly alwaysOnTop: boolean;
  readonly backgroundColor: string;
  readonly webPreferences: {
    readonly preload: string;
    readonly contextIsolation: true;
    readonly nodeIntegration: false;
    readonly sandbox: true;
    readonly additionalArguments: string[];
    readonly webSecurity: true;
  };
}

export interface UtilityPopoutManagerDeps {
  readonly getMainWindow: () => PopoutMainWindowLike | null;
  readonly openMainWindow: () => boolean | void;
  readonly getDocumentBaseUrl: () => string;
  readonly shouldDeferCloseOnQuit?: () => boolean;
  readonly preloadPath?: string;
  readonly additionalArguments?: () => string[];
  readonly getWorkArea?: () => UtilityPopoutWorkArea | undefined;
  readonly createWindow?: (options: UtilityPopoutBrowserWindowOptions) => PopoutWindowLike;
  readonly maxWindows?: number;
  readonly now?: () => number;
}

export interface UtilityPopoutManager {
  open: (
    utilityId: DeveloperUtilityId,
    options?: UtilityPopoutOpenOptions,
    senderWebContentsId?: number
  ) => Promise<UtilityPopoutOpenResult>;
  getState: (
    senderWebContentsId?: number,
    utilityId?: DeveloperUtilityId
  ) => UtilityPopoutState | null;
  setAlwaysOnTop: (
    senderWebContentsId: number,
    alwaysOnTop: boolean
  ) => UtilityPopoutPinResult;
  focusMain: () => boolean;
  listOpen: () => DeveloperUtilityId[];
  hasOpenWindows: () => boolean;
  syncTheme: (theme: UtilityPopoutTheme) => void;
  getTheme: () => UtilityPopoutTheme;
  isPopoutWindow: (win: unknown) => boolean;
  isPopoutWebContents: (webContentsId: number) => boolean;
  disposeAll: () => void;
}

interface PopoutRecord {
  readonly utilityId: DeveloperUtilityId;
  readonly window: PopoutWindowLike;
  readonly webContentsId: number;
  alwaysOnTop: boolean;
  loaded: boolean;
  painted: boolean;
  loadPromise: Promise<boolean>;
  readonly closed: AbortController;
}

const POPOUT_CRASH_WINDOW_MS = 60_000;
const MAX_POPOUT_AUTO_RELOADS = 2;

function sendPush<C extends IpcPushChannel>(
  win: PopoutMainWindowLike | PopoutWindowLike | null,
  channel: C,
  payload: IpcPushPayload<C>
): void {
  if (!win || win.isDestroyed() || win.webContents.isDestroyed()) return;
  try {
    win.webContents.send(channel, payload);
  } catch {
    // Window can be torn down concurrently between isDestroyed() and send().
  }
}

export function createUtilityPopoutManager(
  deps: UtilityPopoutManagerDeps
): UtilityPopoutManager {
  const maxWindows = deps.maxWindows ?? MAX_UTILITY_POPOUT_WINDOWS;
  const preloadPath = deps.preloadPath ?? path.join(__dirname, 'preload.js');
  const getAdditionalArguments =
    deps.additionalArguments ?? desktopSmokeRendererArguments;
  const getWorkArea =
    deps.getWorkArea ?? (() => screen.getPrimaryDisplay().workArea);
  const createWindow =
    deps.createWindow ??
    ((options: UtilityPopoutBrowserWindowOptions): PopoutWindowLike =>
      new BrowserWindow(options));
  const now = deps.now ?? (() => Date.now());

  const windowsByUtilityId = new Map<DeveloperUtilityId, PopoutRecord>();
  const utilityByWebContentsId = new Map<number, DeveloperUtilityId>();
  let currentTheme: UtilityPopoutTheme = DEFAULT_UTILITY_POPOUT_THEME;
  let disposed = false;

  const snapshotState = (record: PopoutRecord): UtilityPopoutState => ({
    utilityId: record.utilityId,
    alwaysOnTop: record.alwaysOnTop,
    theme: currentTheme,
  });

  const pruneDeadRecords = (): boolean => {
    let removed = false;
    for (const [utilityId, record] of windowsByUtilityId.entries()) {
      if (record.window.isDestroyed()) {
        record.closed.abort();
        windowsByUtilityId.delete(utilityId);
        utilityByWebContentsId.delete(record.webContentsId);
        removed = true;
      }
    }
    return removed;
  };

  const listOpen = (): DeveloperUtilityId[] => {
    pruneDeadRecords();
    return [...windowsByUtilityId.keys()];
  };

  const broadcastOpenWindows = (): void => {
    if (disposed) return;
    const openIds = listOpen();
    sendPush(deps.getMainWindow(), 'utility-popout:open-windows-changed', openIds);
    for (const record of windowsByUtilityId.values()) {
      sendPush(record.window, 'utility-popout:open-windows-changed', openIds);
    }
  };

  const removeRecord = (utilityId: DeveloperUtilityId, expected: PopoutRecord): void => {
    const active = windowsByUtilityId.get(utilityId);
    if (active !== expected) return;
    expected.closed.abort();
    windowsByUtilityId.delete(utilityId);
    utilityByWebContentsId.delete(expected.webContentsId);
    broadcastOpenWindows();
  };

  const syncTheme = (theme: UtilityPopoutTheme): void => {
    const nextTheme = sanitizeUtilityPopoutTheme(theme);
    if (
      nextTheme.theme === currentTheme.theme &&
      nextTheme.palette === currentTheme.palette &&
      nextTheme.recursiveCode === currentTheme.recursiveCode
    ) {
      return;
    }
    currentTheme = nextTheme;
    for (const record of windowsByUtilityId.values()) {
      if (record.window.isDestroyed()) continue;
      try {
        record.window.setBackgroundColor(nextTheme.backgroundColor);
      } catch {
        // Window can be torn down concurrently between isDestroyed() and setBackgroundColor().
        continue;
      }
      sendPush(record.window, 'utility-popout:theme-changed', nextTheme);
      sendPush(record.window, 'utility-popout:state-changed', snapshotState(record));
    }
  };

  const open = async (
    utilityId: DeveloperUtilityId,
    options?: UtilityPopoutOpenOptions,
    senderWebContentsId?: number
  ): Promise<UtilityPopoutOpenResult> => {
    if (disposed) {
      return { ok: false, reason: 'unavailable' };
    }
    if (!isDeveloperUtilityId(utilityId)) {
      return { ok: false, reason: 'invalid-utility' };
    }
    const senderIsPopout =
      senderWebContentsId !== undefined && utilityByWebContentsId.has(senderWebContentsId);
    if (options?.theme !== undefined && !senderIsPopout) {
      syncTheme(options.theme);
    }
    pruneDeadRecords();

    const existing = windowsByUtilityId.get(utilityId);
    if (existing && !existing.window.isDestroyed()) {
      if (!existing.loaded) {
        const ok = await existing.loadPromise;
        if (!ok || disposed || existing.window.isDestroyed() || windowsByUtilityId.get(utilityId) !== existing) {
          return { ok: false, reason: 'unavailable' };
        }
      }
      const canMutatePin =
        !senderIsPopout || senderWebContentsId === existing.webContentsId;
      if (
        canMutatePin &&
        typeof options?.alwaysOnTop === 'boolean' &&
        existing.alwaysOnTop !== options.alwaysOnTop
      ) {
        existing.alwaysOnTop = options.alwaysOnTop;
        existing.window.setAlwaysOnTop(existing.alwaysOnTop);
        sendPush(
          existing.window,
          'utility-popout:state-changed',
          snapshotState(existing)
        );
      }
      if (existing.window.isMinimized()) {
        existing.window.restore();
      }
      if (existing.loaded && existing.painted) {
        existing.window.show();
        existing.window.focus();
      }
      return {
        ok: true,
        reused: true,
        state: snapshotState(existing),
      };
    }

    if (windowsByUtilityId.size >= maxWindows) {
      return { ok: false, reason: 'window-limit' };
    }

    const bounds = computePopoutWindowBounds(
      windowsByUtilityId.size,
      getWorkArea()
    );
    const popoutUrl = buildUtilityPopoutUrl(deps.getDocumentBaseUrl(), utilityId);
    const initialAlwaysOnTop = options?.alwaysOnTop === true;

    const window = createWindow({
      ...bounds,
      minWidth: POPOUT_MIN_WIDTH,
      minHeight: POPOUT_MIN_HEIGHT,
      title: 'Lingua',
      titleBarStyle: 'hiddenInset',
      trafficLightPosition: { x: 16, y: 16 },
      show: false,
      alwaysOnTop: initialAlwaysOnTop,
      backgroundColor: currentTheme.backgroundColor,
      webPreferences: {
        preload: preloadPath,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        additionalArguments: getAdditionalArguments(),
        webSecurity: true,
      },
    });

    let settleLoad!: (ok: boolean) => void;
    const loadPromise = new Promise<boolean>((resolve) => {
      settleLoad = resolve;
    });

    const record: PopoutRecord = {
      utilityId,
      window,
      webContentsId: window.webContents.id,
      alwaysOnTop: initialAlwaysOnTop,
      loaded: false,
      painted: false,
      loadPromise,
      closed: new AbortController(),
    };

    windowsByUtilityId.set(utilityId, record);
    utilityByWebContentsId.set(record.webContentsId, utilityId);

    window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    window.webContents.on('will-attach-webview', (event: { preventDefault: () => void }) => {
      event.preventDefault();
    });
    window.webContents.on(
      'will-navigate',
      (event: { preventDefault: () => void }, targetUrl: string) => {
        if (!isAllowedNavigationTarget(targetUrl, popoutUrl)) {
          event.preventDefault();
        }
      }
    );
    window.webContents.on(
      'will-redirect',
      (event: { preventDefault: () => void }, targetUrl: string) => {
        if (!isAllowedNavigationTarget(targetUrl, popoutUrl)) {
          event.preventDefault();
        }
      }
    );

    let recentCrashes: number[] = [];
    window.webContents.on(
      'render-process-gone',
      (_event: unknown, details: { reason?: string }) => {
        if (details?.reason === 'clean-exit' || disposed) return;
        const timestamp = now();
        recentCrashes = recentCrashes.filter(t => timestamp - t < POPOUT_CRASH_WINDOW_MS);
        if (recentCrashes.length >= MAX_POPOUT_AUTO_RELOADS) {
          console.error('[lingua] pop-out utility crash loop detected; closing window', details);
          if (!window.isDestroyed()) window.close();
          return;
        }
        recentCrashes.push(timestamp);
        console.error('[lingua] pop-out utility renderer gone; reloading', details);
        if (!window.isDestroyed()) {
          window.webContents.reload?.();
        }
      }
    );

    window.on('always-on-top-changed', (_event: unknown, isAlwaysOnTop: boolean) => {
      if (disposed || window.isDestroyed()) return;
      const nextFlag = Boolean(isAlwaysOnTop);
      if (record.alwaysOnTop === nextFlag) return;
      record.alwaysOnTop = nextFlag;
      sendPush(window, 'utility-popout:state-changed', snapshotState(record));
    });

    window.once('ready-to-show', () => {
      record.painted = true;
      if (record.loaded && !disposed && !record.closed.signal.aborted && !window.isDestroyed()) {
        window.show();
        window.focus();
      }
    });

    window.on('close', (event: { preventDefault: () => void }) => {
      if (!disposed && deps.shouldDeferCloseOnQuit?.()) {
        event.preventDefault();
      }
    });

    window.on('closed', () => {
      settleLoad(false);
      removeRecord(utilityId, record);
    });

    broadcastOpenWindows();

    try {
      await window.loadURL(popoutUrl);
      if (disposed || record.closed.signal.aborted || window.isDestroyed()) {
        settleLoad(false);
        removeRecord(utilityId, record);
        return { ok: false, reason: 'unavailable' };
      }
      record.loaded = true;
      settleLoad(true);
      if (record.painted) {
        window.show();
        window.focus();
      }
      sendPush(window, 'utility-popout:state-changed', snapshotState(record));
      return {
        ok: true,
        reused: false,
        state: snapshotState(record),
      };
    } catch (error) {
      settleLoad(false);
      if (!record.closed.signal.aborted) {
        console.warn('[lingua] pop-out utility failed to load', error);
      }
      if (!window.isDestroyed()) {
        window.destroy();
      }
      removeRecord(utilityId, record);
      return { ok: false, reason: 'unavailable' };
    }
  };

  const getState = (
    senderWebContentsId?: number,
    utilityId?: DeveloperUtilityId
  ): UtilityPopoutState | null => {
    pruneDeadRecords();
    const senderUtility =
      senderWebContentsId !== undefined
        ? utilityByWebContentsId.get(senderWebContentsId)
        : undefined;
    const resolvedId = senderUtility ?? utilityId;
    if (!resolvedId) return null;
    const record = windowsByUtilityId.get(resolvedId);
    return record ? snapshotState(record) : null;
  };

  const setAlwaysOnTop = (
    senderWebContentsId: number,
    alwaysOnTop: boolean
  ): UtilityPopoutPinResult => {
    pruneDeadRecords();
    const utilityId = utilityByWebContentsId.get(senderWebContentsId);
    if (!utilityId) {
      return { ok: false, reason: 'not-popout-window' };
    }
    const record = windowsByUtilityId.get(utilityId);
    if (!record || record.window.isDestroyed()) {
      return { ok: false, reason: 'not-popout-window' };
    }
    const flag = Boolean(alwaysOnTop);
    record.alwaysOnTop = flag;
    record.window.setAlwaysOnTop(flag);
    sendPush(record.window, 'utility-popout:state-changed', snapshotState(record));
    return { ok: true, alwaysOnTop: record.alwaysOnTop };
  };

  const focusMain = (): boolean => {
    if (disposed) return false;
    const main = deps.getMainWindow();
    if (main && !main.isDestroyed()) {
      if (main.isMinimized()) main.restore();
      main.show();
      main.focus();
      return true;
    }
    return Boolean(deps.openMainWindow());
  };

  const hasOpenWindows = (): boolean => {
    pruneDeadRecords();
    return windowsByUtilityId.size > 0;
  };

  const isPopoutWindow = (win: unknown): boolean => {
    for (const record of windowsByUtilityId.values()) {
      if (record.window === win) return true;
    }
    return false;
  };

  const isPopoutWebContents = (webContentsId: number): boolean =>
    utilityByWebContentsId.has(webContentsId);

  const disposeAll = (): void => {
    disposed = true;
    const records = [...windowsByUtilityId.values()];
    windowsByUtilityId.clear();
    utilityByWebContentsId.clear();
    for (const record of records) {
      record.closed.abort();
      if (!record.window.isDestroyed()) {
        record.window.destroy();
      }
    }
  };

  return {
    open,
    getState,
    setAlwaysOnTop,
    focusMain,
    listOpen,
    hasOpenWindows,
    syncTheme,
    getTheme: () => currentTheme,
    isPopoutWindow,
    isPopoutWebContents,
    disposeAll,
  };
}
