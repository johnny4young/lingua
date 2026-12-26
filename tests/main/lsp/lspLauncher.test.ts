import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

interface FakeLsp {
  start: ReturnType<typeof vi.fn<() => void>>;
  dispose: ReturnType<typeof vi.fn<() => void>>;
  isAlive: ReturnType<typeof vi.fn<() => boolean>>;
  sendRequest: ReturnType<typeof vi.fn<(method: string) => Promise<unknown>>>;
  sendNotification: ReturnType<typeof vi.fn<(method: string, params?: unknown) => void>>;
  emitExit: (code: number | null, signal: NodeJS.Signals | null) => void;
}

const createdInstances = vi.hoisted(() => [] as FakeLsp[]);
let nextInitializeDeferred: {
  resolve: (value: unknown) => void;
  reject: (reason: unknown) => void;
} | null = null;

vi.mock('../../../src/main/lsp/lspProcess', () => ({
  LspProcess: class MockLspProcess {
    private alive = false;
    private readonly onExit?: (code: number | null, signal: NodeJS.Signals | null) => void;
    readonly start = vi.fn(() => {
      this.alive = true;
    });
    readonly dispose = vi.fn(() => {
      this.alive = false;
    });
    readonly isAlive = vi.fn(() => this.alive);
    readonly sendNotification = vi.fn();
    readonly sendRequest = vi.fn((method: string) => {
      if (method === 'shutdown') return Promise.reject(new Error('disposed'));
      if (method === 'initialize' && nextInitializeDeferred) {
        const current = nextInitializeDeferred;
        nextInitializeDeferred = null;
        return new Promise((resolve, reject) => {
          current.resolve = resolve;
          current.reject = reject;
        });
      }
      return Promise.resolve({ capabilities: {} });
    });

    constructor(opts: { onExit?: (code: number | null, signal: NodeJS.Signals | null) => void }) {
      this.onExit = opts.onExit;
      createdInstances.push(this as unknown as FakeLsp);
    }

    emitExit(code: number | null, signal: NodeJS.Signals | null): void {
      this.alive = false;
      this.onExit?.(code, signal);
    }
  },
}));

import { LspServerLauncher } from '../../../src/main/lsp/lspLauncher';

function createLauncher(overrides: { resolveBinary?: () => Promise<{ command: string; prefetchedVersion: string | null } | null> } = {}) {
  return new LspServerLauncher({
    name: 'test-lsp',
    missingReason: 'missing',
    versionEmptyError: 'empty version',
    buildEnv: () => ({}),
    resolveBinary:
      overrides.resolveBinary ??
      vi.fn(async () => ({ command: 'test-lsp', prefetchedVersion: '1.0.0' })),
    detectVersion: vi.fn(async () => '1.0.0'),
  });
}

describe('LspServerLauncher concurrency and teardown', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    createdInstances.length = 0;
    nextInitializeDeferred = null;
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('cancels a pending crash-recovery backoff timer when restart() runs first', async () => {
    const launcher = createLauncher();
    const first = await launcher.start();
    expect(first.kind).toBe('running');
    expect(createdInstances).toHaveLength(1);

    // Trigger crash recovery (schedules 500ms backoff timer).
    createdInstances[0]!.emitExit(1, null);
    expect(launcher.status()).toEqual({ kind: 'starting' });

    // User manually restarts within the 500ms window.
    const restarted = await launcher.restart();
    expect(restarted.kind).toBe('running');
    expect(createdInstances).toHaveLength(2);

    // Advancing past the old backoff timer must NOT spawn a third orphaned server.
    await vi.advanceTimersByTimeAsync(1_000);
    expect(createdInstances).toHaveLength(2);
    expect(createdInstances[1]!.isAlive()).toBe(true);
    launcher.dispose();
  });

  it('starts a fresh server when restart() is called while initialize is still in flight', async () => {
    let rejectFirstInit!: (err: Error) => void;
    nextInitializeDeferred = {
      resolve: () => {},
      reject: () => {},
    };
    const initHandle = nextInitializeDeferred;

    const launcher = createLauncher();
    const firstStart = launcher.start();
    await Promise.resolve();
    await Promise.resolve();
    expect(createdInstances).toHaveLength(1);
    rejectFirstInit = initHandle.reject;

    // Restart while the first initialize handshake is still pending.
    const restarted = await launcher.restart();
    expect(restarted.kind).toBe('running');
    expect(createdInstances).toHaveLength(2);
    expect(createdInstances[0]!.dispose).toHaveBeenCalled();

    // When the stale initialize rejects, it must NOT tear down the live replacement.
    rejectFirstInit(new Error('first process killed'));
    await firstStart;
    expect(launcher.status().kind).toBe('running');
    expect(createdInstances[1]!.isAlive()).toBe(true);
    expect(createdInstances[1]!.dispose).not.toHaveBeenCalled();
    launcher.dispose();
  });

  it('prevents a pending recovery timer from spawning after dispose()', async () => {
    const launcher = createLauncher();
    await launcher.start();
    createdInstances[0]!.emitExit(1, null);
    launcher.dispose();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(createdInstances).toHaveLength(1);
  });
});
