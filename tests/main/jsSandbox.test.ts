// @vitest-environment node

import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { JS_SANDBOX_RUNNER_CSP, JS_SANDBOX_RUNNER_PATH } from '../../src/shared/jsSandbox';
import {
  createRendererProtocolHandler,
  RENDERER_JS_RUNNER_URL,
} from '../../src/main/rendererProtocol';
import {
  __resetOfflineSmokeState,
  getBlockedOfflineSmokeUrls,
  installOfflineSmokeFilter,
} from '../../src/main/offlineSmoke';
import { createJsSandboxManager } from '../../src/main/jsSandbox';

class FakeWebContents extends EventEmitter {
  readonly id: number;
  destroyed = false;
  posted: Array<{ channel: string; message: unknown; ports: unknown[] }> = [];
  sent: Array<{ channel: string; args: unknown[] }> = [];
  windowOpenHandler: ((details: { url: string }) => { action: string }) | null = null;
  loadedUrls: string[] = [];
  loadResolver: (() => void) | null = null;
  deferLoad = false;

  constructor(id: number) {
    super();
    this.id = id;
  }

  isDestroyed(): boolean {
    return this.destroyed;
  }

  postMessage(channel: string, message: unknown, transfer?: unknown[]): void {
    this.posted.push({ channel, message, ports: transfer ?? [] });
  }

  send(channel: string, ...args: unknown[]): void {
    this.sent.push({ channel, args });
  }

  setWindowOpenHandler(handler: (details: { url: string }) => { action: string }): void {
    this.windowOpenHandler = handler;
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.emit('destroyed');
  }
}

class FakeBrowserWindow extends EventEmitter {
  readonly options: unknown;
  readonly webContents: FakeWebContents;
  destroyed = false;
  destroyCount = 0;

  constructor(options: unknown, id: number) {
    super();
    this.options = options;
    this.webContents = new FakeWebContents(id);
  }

  isDestroyed(): boolean {
    return this.destroyed;
  }

  async loadURL(url: string): Promise<void> {
    this.webContents.loadedUrls.push(url);
    if (this.webContents.deferLoad) {
      await new Promise<void>((resolve) => {
        this.webContents.loadResolver = resolve;
      });
    }
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.destroyCount += 1;
    this.webContents.destroy();
    this.emit('closed');
  }
}

function createFakeSession() {
  let permRequestHandler:
    | ((wc: unknown, perm: string, cb: (allowed: boolean) => void, details: unknown) => void)
    | null = null;
  let permCheckHandler:
    | ((wc: unknown, perm: string, origin: string, details: unknown) => boolean)
    | null = null;
  const protocolHandlers = new Map<string, (req: Request) => Promise<Response> | Response>();
  const webRequestListeners: Array<
    (details: { url: string }, cb: (res: { cancel: boolean }) => void) => void
  > = [];

  return {
    protocol: {
      handle: vi.fn((scheme: string, handler: (req: Request) => Promise<Response> | Response) => {
        protocolHandlers.set(scheme, handler);
      }),
    },
    setPermissionRequestHandler: vi.fn(
      (
        handler: (
          wc: unknown,
          perm: string,
          cb: (allowed: boolean) => void,
          details: unknown
        ) => void
      ) => {
        permRequestHandler = handler;
      }
    ),
    setPermissionCheckHandler: vi.fn(
      (handler: (wc: unknown, perm: string, origin: string, details: unknown) => boolean) => {
        permCheckHandler = handler;
      }
    ),
    webRequest: {
      onBeforeRequest: vi.fn(
        (listener: (details: { url: string }, cb: (res: { cancel: boolean }) => void) => void) => {
          webRequestListeners.push(listener);
        }
      ),
    },
    get permRequestHandler() {
      return permRequestHandler;
    },
    get permCheckHandler() {
      return permCheckHandler;
    },
    protocolHandlers,
    webRequestListeners,
  };
}

function createHarness(
  options: {
    devRendererUrl?: string | null;
    assets?: string[];
    idleMs?: number;
    offlineSmoke?: boolean;
    deferLoad?: boolean;
  } = {}
) {
  const runnerSession = createFakeSession();
  const createdWindows: FakeBrowserWindow[] = [];
  let nextWcId = 100;
  let nextPortPairId = 1;
  const ipcListeners = new Map<
    string,
    Array<(event: { sender: FakeWebContents }, ...args: unknown[]) => void>
  >();

  const ipcMainStub = {
    on: vi.fn(
      (
        channel: string,
        listener: (event: { sender: FakeWebContents }, ...args: unknown[]) => void
      ) => {
        const list = ipcListeners.get(channel) ?? [];
        list.push(listener);
        ipcListeners.set(channel, list);
      }
    ),
    removeListener: vi.fn(
      (
        channel: string,
        listener: (event: { sender: FakeWebContents }, ...args: unknown[]) => void
      ) => {
        const list = ipcListeners.get(channel) ?? [];
        ipcListeners.set(
          channel,
          list.filter((fn) => fn !== listener)
        );
      }
    ),
  };

  const emitIpc = (channel: string, sender: FakeWebContents, ...args: unknown[]) => {
    for (const listener of ipcListeners.get(channel) ?? []) {
      listener({ sender }, ...args);
    }
  };

  const manager = createJsSandboxManager({
    rendererRoot: '/opt/lingua/renderer/main_window',
    preloadPath: '/opt/lingua/build/jsRunnerPreload.js',
    getDevRendererUrl: () => options.devRendererUrl ?? null,
    idleTimeoutMs: options.idleMs ?? 600_000,
    isOfflineSmoke: () => options.offlineSmoke === true,
    readdir: vi.fn(async () => options.assets ?? ['js-worker-Ab12Cd34.js']),
    net: { fetch: vi.fn(async () => new Response('ok')) },
    getSessionFromPartition: vi.fn(() => runnerSession as never),
    createBrowserWindow: (opts: unknown) => {
      const win = new FakeBrowserWindow(opts, nextWcId++);
      win.webContents.deferLoad = options.deferLoad === true;
      createdWindows.push(win);
      return win as never;
    },
    createMessageChannel: () => {
      const id = nextPortPairId++;
      return {
        port1: { id, side: 1, close: vi.fn() },
        port2: { id, side: 2, close: vi.fn() },
      } as never;
    },
    ipcMain: ipcMainStub as never,
  });

  return { manager, runnerSession, createdWindows, ipcMainStub, emitIpc };
}

afterEach(() => {
  vi.useRealTimers();
  __resetOfflineSmokeState();
});

describe('rendererProtocol — JS runner document', () => {
  it('serves RENDERER_JS_RUNNER_URL with strict CSP and no disk touch', async () => {
    const fetch = vi.fn(async () => new Response('disk'));
    const handle = createRendererProtocolHandler({
      net: { fetch },
      rendererRoot: '/opt/lingua/renderer/main_window',
    });

    const response = await handle(new Request(RENDERER_JS_RUNNER_URL));
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('text/html; charset=utf-8');
    expect(response.headers.get('content-security-policy')).toBe(JS_SANDBOX_RUNNER_CSP);
    expect(await response.text()).not.toContain('<script');
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe('offlineSmoke — multi-session WeakSet support', () => {
  it('installs independently on both defaultSession and runnerSession and records blocks from both', () => {
    const defaultSess = createFakeSession();
    const runnerSess = createFakeSession();

    installOfflineSmokeFilter(defaultSess as never);
    installOfflineSmokeFilter(defaultSess as never); // idempotent per session
    installOfflineSmokeFilter(runnerSess as never);

    expect(defaultSess.webRequest.onBeforeRequest).toHaveBeenCalledTimes(1);
    expect(runnerSess.webRequest.onBeforeRequest).toHaveBeenCalledTimes(1);

    let res1: { cancel: boolean } | null = null;
    defaultSess.webRequestListeners[0]!({ url: 'https://a.example.com/' }, (r) => {
      res1 = r;
    });
    let res2: { cancel: boolean } | null = null;
    runnerSess.webRequestListeners[0]!({ url: 'https://b.example.com/' }, (r) => {
      res2 = r;
    });

    expect(res1).toEqual({ cancel: true });
    expect(res2).toEqual({ cancel: true });
    expect(getBlockedOfflineSmokeUrls()).toEqual([
      'https://a.example.com/',
      'https://b.example.com/',
    ]);
  });
});

describe('createJsSandboxManager', () => {
  it('creates a hidden sandboxed BrowserWindow with 512 MB JS heap cap, deny-all permissions, and locked navigation', async () => {
    const { manager, runnerSession, createdWindows } = createHarness({ offlineSmoke: true });
    const owner = new FakeWebContents(1);

    const result = await manager.ensureReady(owner as never, 'token-1');
    expect(result).toEqual({ ok: true });
    expect(createdWindows).toHaveLength(1);

    const runnerWin = createdWindows[0]!;
    expect(manager.isRunnerWindow(runnerWin as never)).toBe(true);
    expect(runnerWin.options).toMatchObject({
      show: false,
      skipTaskbar: true,
      focusable: false,
      width: 1,
      height: 1,
      webPreferences: {
        preload: '/opt/lingua/build/jsRunnerPreload.js',
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        webSecurity: true,
        allowRunningInsecureContent: false,
        backgroundThrottling: false,
        session: runnerSession,
        additionalArguments: ['--js-flags=--max-old-space-size=512'],
      },
    });
    expect(runnerWin.webContents.loadedUrls).toEqual([RENDERER_JS_RUNNER_URL]);

    // Deny-all permissions
    expect(runnerSession.permCheckHandler).not.toBeNull();
    expect(
      runnerSession.permCheckHandler!(null, 'clipboard-read', 'app://lingua', { isMainFrame: true })
    ).toBe(false);
    const cb = vi.fn();
    runnerSession.permRequestHandler!(null, 'clipboard-read', cb, { isMainFrame: true });
    expect(cb).toHaveBeenCalledWith(false);

    // Protocol & offline smoke filter installed on runnerSession
    expect(runnerSession.protocol.handle).toHaveBeenCalledWith('app', expect.any(Function));
    expect(runnerSession.webRequest.onBeforeRequest).toHaveBeenCalledTimes(1);

    // Window open, webview, navigate, redirect locks
    expect(runnerWin.webContents.windowOpenHandler!({ url: 'https://example.com' })).toEqual({
      action: 'deny',
    });

    const webviewEvent = { preventDefault: vi.fn() };
    runnerWin.webContents.emit('will-attach-webview', webviewEvent);
    expect(webviewEvent.preventDefault).toHaveBeenCalledTimes(1);

    const badNav = { preventDefault: vi.fn() };
    runnerWin.webContents.emit('will-navigate', badNav, 'https://evil.example.com/');
    expect(badNav.preventDefault).toHaveBeenCalledTimes(1);

    const goodNav = { preventDefault: vi.fn() };
    runnerWin.webContents.emit('will-navigate', goodNav, RENDERER_JS_RUNNER_URL);
    expect(goodNav.preventDefault).not.toHaveBeenCalled();

    const badRedirect = { preventDefault: vi.fn() };
    runnerWin.webContents.emit('will-redirect', badRedirect, 'app://lingua/index.html');
    expect(badRedirect.preventDefault).toHaveBeenCalledTimes(1);

    // Ports posted to both sides with allowlisted worker URL
    expect(runnerWin.webContents.posted).toHaveLength(1);
    expect(runnerWin.webContents.posted[0]).toMatchObject({
      channel: 'js-runner:attach-port',
      message: { workerUrl: 'app://lingua/assets/js-worker-Ab12Cd34.js' },
    });
    expect(owner.posted).toHaveLength(1);
    expect(owner.posted[0]).toMatchObject({
      channel: 'js-sandbox:port',
      message: { handshakeToken: 'token-1' },
    });

    manager.disposeAll();
  });

  it('uses dev origin runner URL and worker module URL in dev mode', async () => {
    const { manager, createdWindows } = createHarness({
      devRendererUrl: 'http://localhost:5174/index.html',
    });
    const owner = new FakeWebContents(1);

    const result = await manager.ensureReady(owner as never, 'dev-tok');
    expect(result).toEqual({ ok: true });
    expect(createdWindows[0]!.webContents.loadedUrls).toEqual([
      `http://localhost:5174${JS_SANDBOX_RUNNER_PATH}`,
    ]);
    expect(createdWindows[0]!.webContents.posted[0]?.message).toEqual({
      workerUrl: 'http://localhost:5174/src/renderer/workers/js-worker.ts',
    });
    manager.disposeAll();
  });

  it('fails cleanly when 0 or >1 js-worker-*.js bundles exist in packaged assets', async () => {
    const empty = createHarness({ assets: ['index-Ab12Cd34.js'] });
    const owner1 = new FakeWebContents(1);
    const res0 = await empty.manager.ensureReady(owner1 as never, 't0');
    expect(res0.ok).toBe(false);
    expect(empty.createdWindows).toHaveLength(0);

    const multi = createHarness({
      assets: ['js-worker-Ab12Cd34.js', 'js-worker-Ef56Gh78.js'],
    });
    const owner2 = new FakeWebContents(2);
    const res2 = await multi.manager.ensureReady(owner2 as never, 't2');
    expect(res2.ok).toBe(false);
    expect(multi.createdWindows).toHaveLength(0);

    empty.manager.disposeAll();
    multi.manager.disposeAll();
  });

  it('handles activity-aware idle eviction and ignores invalid activeRuns payloads', async () => {
    vi.useFakeTimers();
    const { manager, createdWindows, emitIpc } = createHarness({ idleMs: 1_000 });
    const owner = new FakeWebContents(1);

    await manager.ensureReady(owner as never, 'tok-1');
    const runnerWin = createdWindows[0]!;

    // Invalid payloads do not cancel the idle timer
    emitIpc('js-runner:activity', runnerWin.webContents, { activeRuns: -1 });
    emitIpc('js-runner:activity', runnerWin.webContents, { activeRuns: 1.5 });
    emitIpc('js-runner:activity', owner, { activeRuns: 1 }); // wrong sender

    // Mark active (> 0) before idle fires -> must NOT evict even past idleMs
    emitIpc('js-runner:activity', runnerWin.webContents, { activeRuns: 1 });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(runnerWin.destroyed).toBe(false);
    expect(owner.sent).toEqual([]);

    // Return to idle (0) -> evicts after idleMs and sends js-sandbox:evicted (NOT process-gone)
    emitIpc('js-runner:activity', runnerWin.webContents, { activeRuns: 0 });
    await vi.advanceTimersByTimeAsync(999);
    expect(runnerWin.destroyed).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(runnerWin.destroyed).toBe(true);
    expect(owner.sent).toEqual([{ channel: 'js-sandbox:evicted', args: [] }]);

    // Next ensureReady boots a fresh runner window
    await manager.ensureReady(owner as never, 'tok-2');
    expect(createdWindows).toHaveLength(2);
    expect(createdWindows[1]!.destroyed).toBe(false);

    manager.disposeAll();
  });

  it('scopes bootPromise to window creation so concurrent callers each get a port with their own handshakeToken', async () => {
    const { manager, createdWindows } = createHarness({ deferLoad: true });
    const owner = new FakeWebContents(1);

    const p1 = manager.ensureReady(owner as never, 'tok-A');
    const p2 = manager.ensureReady(owner as never, 'tok-B');
    await new Promise((resolve) => setImmediate(resolve));
    expect(createdWindows).toHaveLength(1);
    createdWindows[0]!.webContents.loadResolver!();

    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1).toEqual({ ok: true });
    expect(r2).toEqual({ ok: true });
    expect(
      owner.posted.map((p) => (p.message as { handshakeToken: string }).handshakeToken)
    ).toEqual(['tok-A', 'tok-B']);
    manager.disposeAll();
  });

  it('destroys a newly booted runner window immediately when owner closes mid-boot', async () => {
    const { manager, createdWindows } = createHarness({ deferLoad: true });
    const owner = new FakeWebContents(1);

    const boot = manager.ensureReady(owner as never, 'tok-mid');
    await new Promise((resolve) => setImmediate(resolve));
    expect(createdWindows).toHaveLength(1);

    owner.destroy();
    createdWindows[0]!.webContents.loadResolver!();

    const res = await boot;
    expect(res.ok).toBe(false);
    expect(createdWindows[0]!.destroyed).toBe(true);
    manager.disposeAll();
  });

  it('invalidates bootPromise on restart() and does not emit process-gone on intentional close', async () => {
    const { manager, createdWindows } = createHarness({ deferLoad: true });
    const owner = new FakeWebContents(1);

    const stuck = manager.ensureReady(owner as never, 'tok-stuck');
    await new Promise((resolve) => setImmediate(resolve));
    const firstWin = createdWindows[0]!;

    manager.restart(owner.id);
    expect(firstWin.destroyed).toBe(true);
    firstWin.webContents.loadResolver!();
    const stuckRes = await stuck;
    expect(stuckRes.ok).toBe(false);

    // No process-gone sent on intentional restart
    expect(owner.sent.filter((s) => s.channel === 'js-sandbox:process-gone')).toEqual([]);

    // Subsequent ensureReady creates a new window
    const next = manager.ensureReady(owner as never, 'tok-fresh');
    await new Promise((resolve) => setImmediate(resolve));
    expect(createdWindows).toHaveLength(2);
    createdWindows[1]!.webContents.loadResolver!();
    expect(await next).toEqual({ ok: true });

    manager.disposeAll();
  });

  it('clears owner state on runner closed without render-process-gone and boots fresh next time', async () => {
    const { manager, createdWindows } = createHarness();
    const owner = new FakeWebContents(1);

    await manager.ensureReady(owner as never, 'tok-1');
    const first = createdWindows[0]!;
    // Simulate cancelled app.quit() closing unguarded hidden window
    first.destroyed = true;
    first.emit('closed');

    await manager.ensureReady(owner as never, 'tok-2');
    expect(createdWindows).toHaveLength(2);
    expect(createdWindows[1]!.destroyed).toBe(false);
    manager.disposeAll();
  });

  it('emits js-sandbox:process-gone with outOfMemory flag on unexpected render-process-gone and destroys dead window', async () => {
    const { manager, createdWindows } = createHarness();
    const owner = new FakeWebContents(1);

    await manager.ensureReady(owner as never, 'tok-1');
    const runnerWin = createdWindows[0]!;

    runnerWin.webContents.emit('render-process-gone', {}, { reason: 'crashed', exitCode: 5 });

    expect(runnerWin.destroyed).toBe(true);
    expect(owner.sent).toEqual([
      {
        channel: 'js-sandbox:process-gone',
        args: [{ reason: 'crashed', exitCode: 5, outOfMemory: true }],
      },
    ]);

    // Subsequent ensureReady creates a fresh runner
    await manager.ensureReady(owner as never, 'tok-2');
    expect(createdWindows).toHaveLength(2);
    manager.disposeAll();
  });
});
