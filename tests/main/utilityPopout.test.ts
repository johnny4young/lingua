import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DeveloperUtilityId } from '../../src/shared/developerUtilityIds';
import { createUtilityPopoutTheme } from '../../src/shared/utilityPopout';
import type {
  PopoutWebContentsLike,
  PopoutWindowLike,
  UtilityPopoutBrowserWindowOptions,
} from '../../src/main/utilityPopout';
import { createUtilityPopoutManager } from '../../src/main/utilityPopout';

const mockedElectron = vi.hoisted(() => {
  const invokeHandlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();
  const sendHandlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();
  return {
    invokeHandlers,
    sendHandlers,
    reset() {
      invokeHandlers.clear();
      sendHandlers.clear();
    },
  };
});

vi.mock('electron', () => ({
  app: { getAppPath: () => '/tmp/lingua', isPackaged: false },
  screen: {
    getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1440, height: 900 } }),
  },
  BrowserWindow: vi.fn(),
  ipcMain: {
    handle: (channel: string, fn: (event: unknown, ...args: unknown[]) => unknown) => {
      mockedElectron.invokeHandlers.set(channel, fn);
    },
    on: (channel: string, fn: (event: unknown, ...args: unknown[]) => unknown) => {
      mockedElectron.sendHandlers.set(channel, fn);
    },
  },
}));

import {
  parseUtilityPopoutEmptyArgs,
  parseUtilityPopoutGetStateArgs,
  parseUtilityPopoutOpenArgs,
  parseUtilityPopoutPinArgs,
  registerUtilityPopoutHandlers,
} from '../../src/main/ipc/utilityPopout';

interface FakeWindow extends PopoutWindowLike {
  readonly options?: UtilityPopoutBrowserWindowOptions;
  readonly sentMessages: Array<{ channel: string; payload: unknown }>;
  readonly loadedUrls: string[];
  windowOpenHandler: (() => { action: 'deny' }) | null;
  shown: boolean;
  focused: boolean;
  minimized: boolean;
  alwaysOnTopState: boolean;
  backgroundColorState: string;
  emitWindow: (event: string, ...args: unknown[]) => void;
  emitWebContents: (event: string, ...args: unknown[]) => void;
}

function createFakeWindow(
  id: number,
  options?: UtilityPopoutBrowserWindowOptions,
  loadBehavior: 'resolve' | 'reject' = 'resolve'
): FakeWindow {
  const windowListeners = new Map<string, Array<(...args: unknown[]) => void>>();
  const webContentsListeners = new Map<string, Array<(...args: unknown[]) => void>>();
  const sentMessages: Array<{ channel: string; payload: unknown }> = [];
  const loadedUrls: string[] = [];
  let destroyed = false;
  let alwaysOnTopState = options?.alwaysOnTop ?? false;
  let backgroundColorState = options?.backgroundColor ?? '#0c1017';
  let minimized = false;
  let shown = false;
  let focused = false;

  const emitFrom = (
    map: Map<string, Array<(...args: unknown[]) => void>>,
    event: string,
    ...args: unknown[]
  ) => {
    for (const listener of [...(map.get(event) ?? [])]) {
      listener(...args);
    }
  };

  const registerWebContentsListener: PopoutWebContentsLike['on'] = (
    event: string,
    listener: (...args: never[]) => void
  ) => {
    const list = webContentsListeners.get(event) ?? [];
    list.push(listener as (...args: unknown[]) => void);
    webContentsListeners.set(event, list);
  };

  const registerWindowListener: PopoutWindowLike['on'] = (
    event: string,
    listener: (...args: never[]) => void
  ) => {
    const list = windowListeners.get(event) ?? [];
    list.push(listener as (...args: unknown[]) => void);
    windowListeners.set(event, list);
  };

  const fake: FakeWindow = {
    options,
    sentMessages,
    loadedUrls,
    windowOpenHandler: null,
    get shown() {
      return shown;
    },
    set shown(value: boolean) {
      shown = value;
    },
    get focused() {
      return focused;
    },
    set focused(value: boolean) {
      focused = value;
    },
    get minimized() {
      return minimized;
    },
    set minimized(value: boolean) {
      minimized = value;
    },
    get alwaysOnTopState() {
      return alwaysOnTopState;
    },
    get backgroundColorState() {
      return backgroundColorState;
    },
    webContents: {
      id,
      setWindowOpenHandler(handler: () => { action: 'deny' }) {
        fake.windowOpenHandler = handler;
      },
      on: registerWebContentsListener,
      send(channel: string, payload: unknown) {
        sentMessages.push({ channel, payload });
      },
      isDestroyed: () => destroyed,
      reload: vi.fn(),
    } satisfies PopoutWebContentsLike,
    isDestroyed: () => destroyed,
    isMinimized: () => minimized,
    restore: () => {
      minimized = false;
    },
    show: () => {
      shown = true;
    },
    focus: () => {
      focused = true;
    },
    close: () => {
      if (destroyed) return;
      destroyed = true;
      emitFrom(windowListeners, 'closed');
    },
    destroy: () => {
      if (destroyed) return;
      destroyed = true;
      emitFrom(windowListeners, 'closed');
    },
    setAlwaysOnTop: (flag: boolean) => {
      alwaysOnTopState = flag;
    },
    isAlwaysOnTop: () => alwaysOnTopState,
    setBackgroundColor: (color: string) => {
      backgroundColorState = color;
    },
    loadURL: async (url: string) => {
      loadedUrls.push(url);
      if (loadBehavior === 'reject') {
        throw new Error('load failed');
      }
    },
    on: registerWindowListener,
    once(event: 'ready-to-show', listener: () => void) {
      const wrapper = (...args: unknown[]) => {
        const list = windowListeners.get(event) ?? [];
        windowListeners.set(
          event,
          list.filter((fn) => fn !== wrapper)
        );
        listener(...(args as []));
      };
      registerWindowListener(event as 'closed', wrapper);
    },
    emitWindow: (event: string, ...args: unknown[]) => emitFrom(windowListeners, event, ...args),
    emitWebContents: (event: string, ...args: unknown[]) =>
      emitFrom(webContentsListeners, event, ...args),
  };

  return fake;
}

describe('utilityPopout main manager & IPC handlers', () => {
  beforeEach(() => {
    mockedElectron.reset();
  });

  it('creates hardened pop-out windows, deduplicates by utility id, and cleans up on close', async () => {
    let nextId = 100;
    const mainWin = createFakeWindow(1);
    const createdWindows: FakeWindow[] = [];
    const openMainWindow = vi.fn(() => true);

    const manager = createUtilityPopoutManager({
      getMainWindow: () => mainWin,
      openMainWindow,
      getDocumentBaseUrl: () => 'app://lingua/index.html',
      preloadPath: '/app/.vite/build/preload.js',
      additionalArguments: () => [],
      getWorkArea: () => ({ x: 0, y: 24, width: 1440, height: 900 }),
      createWindow: (options) => {
        const win = createFakeWindow(nextId++, options);
        createdWindows.push(win);
        return win;
      },
    });

    const initial = await manager.open('json', {
      alwaysOnTop: true,
      theme: createUtilityPopoutTheme('light', 'paper', true),
    });

    expect(initial).toEqual({
      ok: true,
      reused: false,
      state: {
        utilityId: 'json',
        alwaysOnTop: true,
        theme: createUtilityPopoutTheme('light', 'paper', true),
      },
    });
    expect(createdWindows).toHaveLength(1);
    const popoutWin = createdWindows[0]!;
    expect(popoutWin.options?.webPreferences).toEqual({
      preload: '/app/.vite/build/preload.js',
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      additionalArguments: [],
      webSecurity: true,
    });
    expect(popoutWin.options?.backgroundColor).toBe('#ffffff');
    expect(popoutWin.loadedUrls).toEqual(['app://lingua/index.html?utility-popout=json']);

    // Show & focus occur cleanly once ready-to-show fires.
    popoutWin.emitWindow('ready-to-show');
    expect(popoutWin.shown).toBe(true);
    expect(popoutWin.focused).toBe(true);

    // Security gates: deny window.open, block webview, restrict navigation & redirects.
    expect(popoutWin.windowOpenHandler?.()).toEqual({ action: 'deny' });
    const webviewEvent = { preventDefault: vi.fn() };
    popoutWin.emitWebContents('will-attach-webview', webviewEvent);
    expect(webviewEvent.preventDefault).toHaveBeenCalledTimes(1);

    const blockedNav = { preventDefault: vi.fn() };
    popoutWin.emitWebContents('will-navigate', blockedNav, 'https://evil.example/');
    expect(blockedNav.preventDefault).toHaveBeenCalledTimes(1);

    const allowedNav = { preventDefault: vi.fn() };
    popoutWin.emitWebContents(
      'will-navigate',
      allowedNav,
      'app://lingua/index.html?utility-popout=json'
    );
    expect(allowedNav.preventDefault).not.toHaveBeenCalled();

    const blockedRedirect = { preventDefault: vi.fn() };
    popoutWin.emitWebContents('will-redirect', blockedRedirect, 'https://evil.example/');
    expect(blockedRedirect.preventDefault).toHaveBeenCalledTimes(1);

    // Deduplication: re-opening focuses existing window rather than spawning a second.
    popoutWin.minimized = true;
    popoutWin.focused = false;
    const secondOpen = await manager.open('json');
    expect(secondOpen).toMatchObject({ ok: true, reused: true });
    expect(createdWindows).toHaveLength(1);
    expect(popoutWin.minimized).toBe(false);
    expect(popoutWin.focused).toBe(true);

    // Close cleans tracking maps and notifies main window.
    popoutWin.emitWindow('closed');
    expect(manager.listOpen()).toEqual([]);
    expect(manager.hasOpenWindows()).toBe(false);
    expect(manager.isPopoutWindow(popoutWin)).toBe(false);
    expect(manager.isPopoutWebContents(popoutWin.webContents.id)).toBe(false);
    expect(mainWin.sentMessages.at(-1)).toEqual({
      channel: 'utility-popout:open-windows-changed',
      payload: [],
    });

    manager.disposeAll();
  });

  it('enforces window limits, owner-checked alwaysOnTop, live theme sync, and disposeAll cleanup', async () => {
    let nextId = 200;
    const createdWindows: FakeWindow[] = [];
    const openMainWindow = vi.fn(() => true);
    let mainWin: FakeWindow | null = createFakeWindow(1);

    const manager = createUtilityPopoutManager({
      getMainWindow: () => mainWin,
      openMainWindow,
      getDocumentBaseUrl: () => 'app://lingua/index.html',
      preloadPath: '/preload.js',
      additionalArguments: () => [],
      maxWindows: 2,
      createWindow: (options) => {
        const win = createFakeWindow(nextId++, options);
        createdWindows.push(win);
        return win;
      },
    });

    expect(await manager.open('json')).toMatchObject({ ok: true });
    expect(await manager.open('jwt')).toMatchObject({ ok: true });
    expect(await manager.open('base64')).toEqual({ ok: false, reason: 'window-limit' });

    const jsonWin = createdWindows[0]!;
    const jwtWin = createdWindows[1]!;

    // Main window cannot toggle always-on-top on behalf of popouts.
    expect(manager.setAlwaysOnTop(1, true)).toEqual({
      ok: false,
      reason: 'not-popout-window',
    });

    // Popout window toggles its own pin state and notifies renderer.
    expect(manager.setAlwaysOnTop(jwtWin.webContents.id, true)).toEqual({
      ok: true,
      alwaysOnTop: true,
    });
    expect(jwtWin.alwaysOnTopState).toBe(true);
    expect(jwtWin.sentMessages.at(-1)).toMatchObject({
      channel: 'utility-popout:state-changed',
      payload: { utilityId: 'jwt', alwaysOnTop: true },
    });

    // Native OS always-on-top-changed syncs state back.
    jwtWin.emitWindow('always-on-top-changed', {}, false);
    expect(manager.getState(jwtWin.webContents.id)?.alwaysOnTop).toBe(false);

    // Live theme synchronization updates native background color and pushes theme to open pop-outs.
    const nextTheme = createUtilityPopoutTheme('light', 'paper', false);
    manager.syncTheme(nextTheme);
    expect(jsonWin.backgroundColorState).toBe('#ffffff');
    expect(jwtWin.backgroundColorState).toBe('#ffffff');
    expect(
      jsonWin.sentMessages.some(
        (m) => m.channel === 'utility-popout:theme-changed'
      )
    ).toBe(true);

    // focusMain reopens main window if it was closed while popouts persisted.
    mainWin = null;
    expect(manager.focusMain()).toBe(true);
    expect(openMainWindow).toHaveBeenCalledTimes(1);

    // disposeAll destroys open popouts cleanly and disables further opens.
    manager.disposeAll();
    expect(jsonWin.isDestroyed()).toBe(true);
    expect(jwtWin.isDestroyed()).toBe(true);
    expect(manager.listOpen()).toEqual([]);
    expect(await manager.open('hash')).toEqual({ ok: false, reason: 'unavailable' });
  });

  it('cleans up failed loadURL attempts without leaving orphan entries', async () => {
    const manager = createUtilityPopoutManager({
      getMainWindow: () => null,
      openMainWindow: () => false,
      getDocumentBaseUrl: () => 'app://lingua/index.html',
      preloadPath: '/preload.js',
      additionalArguments: () => [],
      createWindow: (options) => createFakeWindow(300, options, 'reject'),
    });

    const result = await manager.open('json');
    expect(result).toEqual({ ok: false, reason: 'unavailable' });
    expect(manager.listOpen()).toEqual([]);
    expect(manager.hasOpenWindows()).toBe(false);
  });

  it('validates all IPC arguments strictly and isolates pop-out theme sync senders', async () => {
    expect(() => parseUtilityPopoutOpenArgs([])).toThrow(/arity/);
    expect(() => parseUtilityPopoutOpenArgs(['../etc/passwd'])).toThrow(/utilityId/);
    expect(() => parseUtilityPopoutOpenArgs(['json', []])).toThrow(/options/);
    expect(() =>
      parseUtilityPopoutOpenArgs(['json', { alwaysOnTop: 'yes' }])
    ).toThrow(/alwaysOnTop/);
    expect(() =>
      parseUtilityPopoutOpenArgs(['json', { theme: { theme: 'neon', palette: null } }])
    ).toThrow(/theme/);

    expect(() => parseUtilityPopoutGetStateArgs(['json', 'extra'])).toThrow(/arity/);
    expect(() => parseUtilityPopoutGetStateArgs(['bad-id'])).toThrow(/utilityId/);
    expect(parseUtilityPopoutGetStateArgs([])).toEqual([undefined]);

    expect(() => parseUtilityPopoutPinArgs([])).toThrow(/arity/);
    expect(() => parseUtilityPopoutPinArgs([1])).toThrow(/alwaysOnTop/);
    expect(parseUtilityPopoutPinArgs([true])).toEqual([true]);

    const emptyParser = parseUtilityPopoutEmptyArgs('utility-popout:list-open');
    expect(emptyParser([])).toEqual([]);
    expect(() => emptyParser(['extra'])).toThrow(/arity/);

    const popoutWin = createFakeWindow(501);
    const manager = createUtilityPopoutManager({
      getMainWindow: () => null,
      openMainWindow: () => true,
      getDocumentBaseUrl: () => 'app://lingua/index.html',
      preloadPath: '/preload.js',
      additionalArguments: () => [],
      createWindow: () => popoutWin,
    });
    registerUtilityPopoutHandlers(manager);

    const openHandler = mockedElectron.invokeHandlers.get('utility-popout:open')!;
    const pinHandler = mockedElectron.invokeHandlers.get('utility-popout:set-always-on-top')!;
    const listHandler = mockedElectron.invokeHandlers.get('utility-popout:list-open')!;
    const syncHandler = mockedElectron.sendHandlers.get('utility-popout:sync-theme')!;

    await openHandler({ sender: { id: 1 } }, 'json');
    expect(await listHandler({ sender: { id: 1 } })).toEqual(['json' satisfies DeveloperUtilityId]);

    // Untrusted popout sender cannot spoof sync-theme, nor can malformed objects mutate theme.
    syncHandler({ sender: { id: popoutWin.webContents.id } }, createUtilityPopoutTheme('light', 'paper', true));
    expect(manager.getTheme().theme).toBe('dark');

    syncHandler({ sender: { id: 1 } }, { theme: 'bogus', palette: null });
    expect(manager.getTheme().theme).toBe('dark');

    // Main window sender updates theme cleanly.
    syncHandler({ sender: { id: 1 } }, createUtilityPopoutTheme('light', 'paper', false));
    expect(manager.getTheme()).toEqual(createUtilityPopoutTheme('light', 'paper', false));

    // Only owning popout sender can flip alwaysOnTop.
    expect(await pinHandler({ sender: { id: 1 } }, true)).toEqual({
      ok: false,
      reason: 'not-popout-window',
    });
    expect(await pinHandler({ sender: { id: popoutWin.webContents.id } }, true)).toEqual({
      ok: true,
      alwaysOnTop: true,
    });

    // Popout sender calling open cannot overwrite global theme or flip another popout's pin state.
    const jwtWin = createFakeWindow(502);
    const isolatedManager = createUtilityPopoutManager({
      getMainWindow: () => null,
      openMainWindow: () => true,
      getDocumentBaseUrl: () => 'app://lingua/index.html',
      preloadPath: '/preload.js',
      additionalArguments: () => [],
      createWindow: (() => {
        let i = 0;
        return () => (i++ === 0 ? createFakeWindow(510) : jwtWin);
      })(),
    });
    registerUtilityPopoutHandlers(isolatedManager);
    const isoOpen = mockedElectron.invokeHandlers.get('utility-popout:open')!;
    await isoOpen({ sender: { id: 1 } }, 'json');
    await isoOpen({ sender: { id: 1 } }, 'jwt');
    await isoOpen(
      { sender: { id: 510 } },
      'jwt',
      { alwaysOnTop: true, theme: createUtilityPopoutTheme('light', 'paper', true) }
    );
    expect(isolatedManager.getTheme().theme).toBe('dark');
    expect(jwtWin.alwaysOnTopState).toBe(false);

    isolatedManager.disposeAll();
    manager.disposeAll();
  });

  it('defers pop-out close during main-window quit confirmation and survives teardown in syncTheme', async () => {
    let deferClose = true;
    const winA = createFakeWindow(601);
    const winB = createFakeWindow(602);
    winA.setBackgroundColor = () => {
      throw new Error('Object has been destroyed');
    };
    let nextWin = 0;
    const manager = createUtilityPopoutManager({
      getMainWindow: () => null,
      openMainWindow: () => false,
      getDocumentBaseUrl: () => 'app://lingua/index.html',
      shouldDeferCloseOnQuit: () => deferClose,
      preloadPath: '/preload.js',
      additionalArguments: () => [],
      createWindow: () => (nextWin++ === 0 ? winA : winB),
    });

    await manager.open('json');
    await manager.open('jwt');

    let prevented = false;
    winA.emitWindow('close', { preventDefault: () => { prevented = true; } });
    expect(prevented).toBe(true);

    deferClose = false;
    prevented = false;
    winA.emitWindow('close', { preventDefault: () => { prevented = true; } });
    expect(prevented).toBe(false);

    // syncTheme must catch setBackgroundColor errors on winA and still update winB.
    const lightTheme = createUtilityPopoutTheme('light', 'paper', false);
    expect(() => manager.syncTheme(lightTheme)).not.toThrow();
    expect(winB.backgroundColorState).toBe('#ffffff');
    manager.disposeAll();
  });

  it('awaits in-flight loadURL on concurrent open calls before reporting reuse', async () => {
    let resolveLoad!: () => void;
    let rejectLoad!: (err: Error) => void;
    const firstWin = createFakeWindow(701);
    firstWin.loadURL = () =>
      new Promise<void>((resolve, reject) => {
        resolveLoad = resolve;
        rejectLoad = reject;
      });

    const manager = createUtilityPopoutManager({
      getMainWindow: () => null,
      openMainWindow: () => false,
      getDocumentBaseUrl: () => 'app://lingua/index.html',
      preloadPath: '/preload.js',
      additionalArguments: () => [],
      createWindow: () => firstWin,
    });

    const p1 = manager.open('json');
    const p2 = manager.open('json');
    expect(firstWin.shown).toBe(false);

    rejectLoad(new Error('load failed'));
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1).toEqual({ ok: false, reason: 'unavailable' });
    expect(r2).toEqual({ ok: false, reason: 'unavailable' });
    expect(firstWin.shown).toBe(false);

    // Now test successful concurrent open.
    const secondWin = createFakeWindow(702);
    secondWin.loadURL = () =>
      new Promise<void>((resolve) => {
        resolveLoad = resolve;
      });
    const manager2 = createUtilityPopoutManager({
      getMainWindow: () => null,
      openMainWindow: () => false,
      getDocumentBaseUrl: () => 'app://lingua/index.html',
      preloadPath: '/preload.js',
      additionalArguments: () => [],
      createWindow: () => secondWin,
    });
    const q1 = manager2.open('json');
    const q2 = manager2.open('json');
    secondWin.emitWindow('ready-to-show');
    resolveLoad();
    const [s1, s2] = await Promise.all([q1, q2]);
    expect(s1.ok).toBe(true);
    expect(s2.ok).toBe(true);
    expect(s2.ok && s2.reused).toBe(true);
    expect(secondWin.shown).toBe(true);
    manager2.disposeAll();
  });
});
