/**
 * @vitest-environment node
 *
 * Watcher lifecycle, failure-path, and `before-quit` cleanup.
 *
 * Runs under the `node` environment because the source module's
 * `node:fs` import cannot be intercepted via `vi.mock` from the
 * default `jsdom` environment. Complements `tests/ipc/fileSystem.test.ts`,
 * which exercises the happy path against real `node:fs`. This file
 * mocks `node:fs.watch` so we can drive the registration-failure
 * branch (EACCES / EMFILE / ENOENT) and verify that:
 *
 *   - The handler does not throw — it returns `{ ok: false, diagnostic }`.
 *   - The typed diagnostic is forwarded over IPC as `fs:watcher-failed`.
 *   - `before-quit` purges every active entry from the watcher registry.
 *   - Re-registering the same `(rootId, path)` stops the prior watcher
 *     (dedup) and switching projects keeps both registrations alive
 *     until the caller stops them.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, realpath, rm, symlink } from 'node:fs/promises';
import path from 'node:path';

interface FakeWatcher {
  close: ReturnType<typeof vi.fn>;
  // Real fs.FSWatcher is an EventEmitter; the handler registers an
  // 'error' listener so an async watcher failure cannot crash main.
  on: ReturnType<typeof vi.fn>;
  /** Test seam — invoke the registered 'error' listener. */
  emitError: (error: unknown) => void;
}

type WatchCallback = (eventType: string, filename: string | Buffer | null) => void;

const handlers = vi.hoisted(
  () => new Map<string, (...args: unknown[]) => unknown>()
);
const appListeners = vi.hoisted(
  () => new Map<string, Array<(...args: unknown[]) => void>>()
);
const appOnSpy = vi.hoisted(() =>
  vi.fn((event: string, listener: (...args: unknown[]) => void) => {
    const list = appListeners.get(event) ?? [];
    list.push(listener);
    appListeners.set(event, list);
  })
);
const fakeWatcherInstances = vi.hoisted(() => [] as FakeWatcher[]);
const watchCallbacks = vi.hoisted(() => [] as WatchCallback[]);
const watchImpl = vi.hoisted(() => vi.fn());

vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, handler: (...args: unknown[]) => unknown) => {
      handlers.set(channel, handler);
    },
  },
  dialog: {
    showOpenDialog: vi.fn(),
    showSaveDialog: vi.fn(),
    showMessageBox: vi.fn(),
  },
  BrowserWindow: { fromWebContents: vi.fn() },
  app: {
    on: appOnSpy,
  },
}));

vi.mock('node:fs', async (importActual) => {
  const actual = await importActual<typeof import('node:fs')>();
  return {
    ...actual,
    default: actual,
    watch: watchImpl,
  };
});

import {
  registerFileSystemHandlers,
  _resetBeforeQuitInstallStateForTests,
  _resetWatcherBurstTrackerForTests,
} from '../../src/main/ipc/fileSystem';
import {
  clearRegistryForTests,
  mintRootCapability,
} from '../../src/main/ipc/projectCapabilities';

let tmpRoot: string;
let altRoot: string;

interface FakeSender {
  id: number;
  isDestroyed: () => boolean;
  send: ReturnType<typeof vi.fn>;
  // The watch-start handler registers a one-time 'destroyed' listener to
  // tie watcher lifecycle to the sender . Capture it so tests can
  // fire it and assert the watchers are torn down.
  once: ReturnType<typeof vi.fn>;
  emitDestroyed: () => void;
}

let nextSenderId = 1;
function makeSender(): FakeSender {
  const destroyedListeners: Array<() => void> = [];
  return {
    id: nextSenderId++,
    isDestroyed: () => false,
    send: vi.fn(),
    once: vi.fn((event: string, listener: () => void) => {
      if (event === 'destroyed') destroyedListeners.push(listener);
    }),
    emitDestroyed: () => {
      for (const listener of destroyedListeners) listener();
    },
  };
}

async function invoke(
  channel: string,
  sender: FakeSender,
  ...args: unknown[]
): Promise<unknown> {
  const handler = handlers.get(channel);
  if (!handler) throw new Error(`No handler registered for ${channel}`);
  return handler({ sender }, ...args);
}

/** The item the handler produced at `index`; fails with a clear message when it never did. */
function nth<T>(items: readonly T[], index: number, what: string): T {
  const item = items[index];
  if (item === undefined) {
    throw new Error(`expected ${what} at index ${index}, found ${items.length}`);
  }
  return item;
}

function mintFor(rootPath: string): { rootId: string; rootPath: string } {
  return mintRootCapability(rootPath);
}

beforeEach(async () => {
  handlers.clear();
  appListeners.clear();
  fakeWatcherInstances.length = 0;
  appOnSpy.mockClear();
  watchImpl.mockReset();
  // Default: behave like a real watcher that never fires.
  watchCallbacks.length = 0;
  watchImpl.mockImplementation((_path, _options, callback: WatchCallback) => {
    watchCallbacks.push(callback);
    const errorListeners: Array<(error: unknown) => void> = [];
    const fake: FakeWatcher = {
      close: vi.fn(),
      on: vi.fn((event: string, listener: (error: unknown) => void) => {
        if (event === 'error') errorListeners.push(listener);
      }),
      emitError: (error: unknown) => {
        for (const listener of errorListeners) listener(error);
      },
    };
    fakeWatcherInstances.push(fake);
    return fake;
  });
  clearRegistryForTests();
  _resetWatcherBurstTrackerForTests();
  _resetBeforeQuitInstallStateForTests();
  registerFileSystemHandlers();
  tmpRoot = await mkdtemp(path.join(process.cwd(), '.tmp-lingua-watch-'));
  altRoot = await mkdtemp(path.join(process.cwd(), '.tmp-lingua-watch-alt-'));
});

afterEach(async () => {
  clearRegistryForTests();
  await rm(tmpRoot, { recursive: true, force: true });
  await rm(altRoot, { recursive: true, force: true });
});

// ---------------------------------------------------------- happy path

describe('fs:watch-start happy path', () => {
  it('returns a watchId and registers exactly one watcher', async () => {
    const { rootId } = mintFor(tmpRoot);
    const sender = makeSender();
    const id = await invoke('fs:watch-start', sender, rootId, '');
    expect(typeof id).toBe('string');
    expect(fakeWatcherInstances).toHaveLength(1);
  });

  it('dedups: a second watch on the same (rootId, path) stops the previous watcher', async () => {
    const { rootId } = mintFor(tmpRoot);
    const sender = makeSender();
    const idA = await invoke('fs:watch-start', sender, rootId, '');
    const firstFake = nth(fakeWatcherInstances, 0, 'a watcher');

    const idB = await invoke('fs:watch-start', sender, rootId, '');
    expect(idB).not.toBe(idA);
    expect(firstFake.close).toHaveBeenCalledTimes(1);
    expect(fakeWatcherInstances).toHaveLength(2);
  });

  it('keeps watchers from different projects alive in parallel', async () => {
    const { rootId: rootA } = mintFor(tmpRoot);
    const { rootId: rootB } = mintFor(altRoot);
    const sender = makeSender();
    await invoke('fs:watch-start', sender, rootA, '');
    await invoke('fs:watch-start', sender, rootB, '');
    expect(fakeWatcherInstances).toHaveLength(2);
    // Neither was closed by the other registration.
    expect(nth(fakeWatcherInstances, 0, 'a watcher').close).not.toHaveBeenCalled();
    expect(nth(fakeWatcherInstances, 1, 'a watcher').close).not.toHaveBeenCalled();
  });

  it('an async watcher error deregisters the watcher and emits fs:watcher-failed instead of crashing', async () => {
    const { rootId } = mintFor(tmpRoot);
    const sender = makeSender();
    const id = await invoke('fs:watch-start', sender, rootId, '');
    expect(typeof id).toBe('string');
    const fake = nth(fakeWatcherInstances, 0, 'a watcher');

    // Simulate the async EPERM/ENOSPC an FSWatcher emits after registration.
    fake.emitError(Object.assign(new Error('EPERM'), { code: 'EPERM' }));

    // The watcher was closed + a typed diagnostic reached the renderer.
    expect(fake.close).toHaveBeenCalledTimes(1);
    const failedEvents = sender.send.mock.calls.filter(
      ([channel]) => channel === 'fs:watcher-failed'
    );
    expect(failedEvents).toHaveLength(1);

    // The registration slot was freed: re-watching the same target does
    // NOT stop a stale watcher (there is none to stop).
    const idB = await invoke('fs:watch-start', sender, rootId, '');
    expect(idB).not.toBe(id);
    expect(nth(fakeWatcherInstances, 1, 'a watcher').close).not.toHaveBeenCalled();
  });

  it('disposes a sender-owned watcher when the webContents is destroyed ', async () => {
    const { rootId } = mintFor(tmpRoot);
    const sender = makeSender();
    await invoke('fs:watch-start', sender, rootId, '');
    const fake = nth(fakeWatcherInstances, 0, 'a watcher');

    // Window close / renderer reload → the sender's 'destroyed' fires.
    sender.emitDestroyed();

    expect(fake.close).toHaveBeenCalledTimes(1);
    // The slot is freed: re-watching the same target does not stop a
    // stale watcher (there is none left to stop).
    const idB = await invoke('fs:watch-start', sender, rootId, '');
    expect(typeof idB).toBe('string');
    expect(nth(fakeWatcherInstances, 1, 'a watcher').close).not.toHaveBeenCalled();
  });

  it('installs the destroyed listener at most once per sender across multiple watch-starts', async () => {
    const { rootId: rootA } = mintFor(tmpRoot);
    const { rootId: rootB } = mintFor(altRoot);
    const sender = makeSender();
    await invoke('fs:watch-start', sender, rootA, '');
    await invoke('fs:watch-start', sender, rootB, '');

    const destroyedRegistrations = sender.once.mock.calls.filter(
      ([event]) => event === 'destroyed'
    );
    expect(destroyedRegistrations).toHaveLength(1);

    // One destroyed event tears down BOTH watchers the sender owns.
    sender.emitDestroyed();
    expect(nth(fakeWatcherInstances, 0, 'a watcher').close).toHaveBeenCalledTimes(1);
    expect(nth(fakeWatcherInstances, 1, 'a watcher').close).toHaveBeenCalledTimes(1);
  });

  it('watch-stop closes the watcher and frees the registration slot', async () => {
    const { rootId } = mintFor(tmpRoot);
    const sender = makeSender();
    const id = await invoke('fs:watch-start', sender, rootId, '');
    const fake = nth(fakeWatcherInstances, 0, 'a watcher');
    const stopped = await invoke('fs:watch-stop', sender, id as string);
    expect(stopped).toBe(true);
    expect(fake.close).toHaveBeenCalledTimes(1);
    // Re-registering must succeed and produce a fresh watcher (not a
    // duplicate close on the original entry).
    fake.close.mockClear();
    await invoke('fs:watch-start', sender, rootId, '');
    expect(fake.close).not.toHaveBeenCalled();
    expect(fakeWatcherInstances).toHaveLength(2);
  });

  it('emits watcher-degraded once when null-filename events sustain within the burst window', async () => {
    const { rootId } = mintFor(tmpRoot);
    const sender = makeSender();
    await invoke('fs:watch-start', sender, rootId, '');
    expect(watchCallbacks).toHaveLength(1);

    for (let i = 0; i < 21; i += 1) {
      nth(watchCallbacks, 0, 'a watch callback')('rename', null);
    }

    expect(sender.send).toHaveBeenCalledWith(
      'fs:watcher-degraded',
      expect.objectContaining({
        kind: 'system-limit',
        rootId,
        relativePath: '',
      })
    );
    const degradedEvents = sender.send.mock.calls.filter(
      ([channel]) => channel === 'fs:watcher-degraded'
    );
    expect(degradedEvents).toHaveLength(1);
  });
});

// -------------------------------------------------------- failure paths

describe('fs:watch-start failure paths', () => {
  it('returns a typed permission-denied diagnostic on EACCES and emits fs:watcher-failed', async () => {
    const { rootId } = mintFor(tmpRoot);
    const sender = makeSender();
    const error = Object.assign(new Error('permission denied'), { code: 'EACCES' });
    watchImpl.mockImplementationOnce(() => {
      throw error;
    });

    const result = await invoke('fs:watch-start', sender, rootId, '');
    expect(result).toEqual({
      ok: false,
      diagnostic: {
        kind: 'permission-denied',
        rootId,
        relativePath: '',
        errorMessage: expect.stringContaining('permission denied'),
      },
    });
    expect(sender.send).toHaveBeenCalledWith('fs:watcher-failed', {
      kind: 'permission-denied',
      rootId,
      relativePath: '',
      errorMessage: expect.stringContaining('permission denied'),
    });
    // No watcher registered means none to close.
    expect(fakeWatcherInstances).toHaveLength(0);
  });

  it('classifies EMFILE as system-limit', async () => {
    const { rootId } = mintFor(tmpRoot);
    const sender = makeSender();
    const error = Object.assign(new Error('too many open files'), { code: 'EMFILE' });
    watchImpl.mockImplementationOnce(() => {
      throw error;
    });

    const result = await invoke('fs:watch-start', sender, rootId, '');
    expect(result).toMatchObject({
      ok: false,
      diagnostic: { kind: 'system-limit', rootId, relativePath: '' },
    });
    expect(sender.send).toHaveBeenCalledWith(
      'fs:watcher-failed',
      expect.objectContaining({ kind: 'system-limit' })
    );
  });

  it('classifies ENOSPC as system-limit', async () => {
    const { rootId } = mintFor(tmpRoot);
    const sender = makeSender();
    const error = Object.assign(new Error('inotify exhausted'), { code: 'ENOSPC' });
    watchImpl.mockImplementationOnce(() => {
      throw error;
    });

    const result = await invoke('fs:watch-start', sender, rootId, '');
    expect(result).toMatchObject({
      ok: false,
      diagnostic: { kind: 'system-limit' },
    });
  });

  it('classifies ENOENT as path-not-found', async () => {
    const { rootId } = mintFor(tmpRoot);
    const sender = makeSender();
    const error = Object.assign(new Error('no such file'), { code: 'ENOENT' });
    watchImpl.mockImplementationOnce(() => {
      throw error;
    });

    const result = await invoke('fs:watch-start', sender, rootId, '');
    expect(result).toMatchObject({
      ok: false,
      diagnostic: { kind: 'path-not-found' },
    });
  });

  it('falls back to unknown for unrecognized errno', async () => {
    const { rootId } = mintFor(tmpRoot);
    const sender = makeSender();
    const error = Object.assign(new Error('mystery'), { code: 'EWHATEVER' });
    watchImpl.mockImplementationOnce(() => {
      throw error;
    });

    const result = await invoke('fs:watch-start', sender, rootId, '');
    expect(result).toMatchObject({
      ok: false,
      diagnostic: { kind: 'unknown' },
    });
  });

  it('does not crash when sender is destroyed mid-failure', async () => {
    const { rootId } = mintFor(tmpRoot);
    const destroyedSender: FakeSender = { ...makeSender(), isDestroyed: () => true };
    watchImpl.mockImplementationOnce(() => {
      throw Object.assign(new Error('boom'), { code: 'EACCES' });
    });

    const result = await invoke('fs:watch-start', destroyedSender, rootId, '');
    expect(result).toMatchObject({ ok: false });
    expect(destroyedSender.send).not.toHaveBeenCalled();
  });
});

describe('watcher IPC runtime validation', () => {
  it('rejects malformed stop tokens without touching active watchers', async () => {
    const { rootId } = mintFor(tmpRoot);
    const sender = makeSender();
    const watchId = await invoke('fs:watch-start', sender, rootId, '');
    const watcher = nth(fakeWatcherInstances, 0, 'a watcher');

    await expect(
      invoke('fs:watch-stop', sender, ['not-a-watch-id'])
    ).rejects.toThrow(/Invalid IPC arguments/u);
    expect(watcher.close).not.toHaveBeenCalled();

    await expect(invoke('fs:watch-stop', sender, watchId)).resolves.toBe(true);
    expect(watcher.close).toHaveBeenCalledTimes(1);
  });
});

// -------------------------------------------------- will-quit cleanup

describe('will-quit cleanup', () => {
  it('installs a single will-quit listener idempotently', () => {
    // registerFileSystemHandlers was called once in beforeEach.
    const willQuitCalls = appOnSpy.mock.calls.filter(
      ([event]) => event === 'will-quit'
    );
    expect(willQuitCalls).toHaveLength(1);

    // Calling registerFileSystemHandlers again WITHOUT resetting the
    // install-state flag must be a no-op for the will-quit listener.
    clearRegistryForTests();
    registerFileSystemHandlers();
    const afterSecondRegistration = appOnSpy.mock.calls.filter(
      ([event]) => event === 'will-quit'
    );
    expect(afterSecondRegistration).toHaveLength(1);
  });

  it('closes every active watcher when will-quit fires', async () => {
    const { rootId: rootA } = mintFor(tmpRoot);
    const { rootId: rootB } = mintFor(altRoot);
    const sender = makeSender();
    await invoke('fs:watch-start', sender, rootA, '');
    await invoke('fs:watch-start', sender, rootB, '');
    expect(fakeWatcherInstances).toHaveLength(2);

    const listeners = appListeners.get('will-quit') ?? [];
    expect(listeners.length).toBeGreaterThan(0);
    for (const listener of listeners) {
      listener();
    }

    expect(nth(fakeWatcherInstances, 0, 'a watcher').close).toHaveBeenCalledTimes(1);
    expect(nth(fakeWatcherInstances, 1, 'a watcher').close).toHaveBeenCalledTimes(1);
  });

  it('stops watchers owned by a revoked project root', async () => {
    const { rootId: rootA } = mintFor(tmpRoot);
    const { rootId: rootB } = mintFor(altRoot);
    const sender = makeSender();
    await invoke('fs:watch-start', sender, rootA, '');
    await invoke('fs:watch-start', sender, rootB, '');
    await invoke('fs:revoke-root', sender, rootA);

    expect(nth(fakeWatcherInstances, 0, 'watcher A').close).toHaveBeenCalledTimes(1);
    expect(nth(fakeWatcherInstances, 1, 'watcher B').close).toHaveBeenCalledTimes(0);
  });

  it('emits canonicalPath for symlinked roots, subdirectory watchers, and deleted files without duplicating prefixes', async () => {
    const subDir = path.join(tmpRoot, 'nested');
    const linkDir = path.join(altRoot, 'linked-root');
    await mkdir(subDir, { recursive: true });
    await symlink(tmpRoot, linkDir, 'dir');

    const realRoot = await realpath(tmpRoot);
    const realSub = await realpath(subDir);

    const { rootId } = mintFor(linkDir);
    const sender = makeSender();
    await invoke('fs:watch-start', sender, rootId, '');
    const rootCb = nth(watchCallbacks, 0, 'root watcher callback');
    rootCb('change', 'deleted.ts');
    expect(sender.send).toHaveBeenLastCalledWith('fs:changed', {
      rootId,
      relativePath: 'deleted.ts',
      eventType: 'change',
      filename: 'deleted.ts',
      canonicalPath: path.join(realRoot, 'deleted.ts'),
    });

    await invoke('fs:watch-start', sender, rootId, 'nested');
    const subCb = nth(watchCallbacks, 1, 'subdir watcher callback');
    subCb('change', 'file.ts');
    expect(sender.send).toHaveBeenLastCalledWith('fs:changed', {
      rootId,
      relativePath: 'nested/file.ts',
      eventType: 'change',
      filename: 'file.ts',
      canonicalPath: path.join(realSub, 'file.ts'),
    });
  });

  it('keeps a single active watcher when concurrent fs:watch-start calls race on the same target', async () => {
    const { rootId } = mintFor(tmpRoot);
    const sender = makeSender();

    const [idA, idB] = await Promise.all([
      invoke('fs:watch-start', sender, rootId, ''),
      invoke('fs:watch-start', sender, rootId, ''),
    ]);

    expect(idA).not.toBe(idB);
    expect(fakeWatcherInstances).toHaveLength(2);
    expect(nth(fakeWatcherInstances, 0, 'first watcher').close).toHaveBeenCalledTimes(1);
    expect(nth(fakeWatcherInstances, 1, 'second watcher').close).toHaveBeenCalledTimes(0);
  });

  it('does not install a watcher when the sender is already destroyed', async () => {
    const { rootId } = mintFor(tmpRoot);
    const sender = makeSender();
    sender.isDestroyed = () => true;

    const result = await invoke('fs:watch-start', sender, rootId, '');
    expect(result).toMatchObject({ ok: false });
    expect(fakeWatcherInstances).toHaveLength(0);
  });

  it('tolerates a watcher that throws on close', async () => {
    const { rootId } = mintFor(tmpRoot);
    const sender = makeSender();
    watchImpl.mockImplementationOnce(() => {
      const fake: FakeWatcher = {
        close: vi.fn(() => {
          throw new Error('close failed');
        }),
        on: vi.fn(),
        emitError: () => {},
      };
      fakeWatcherInstances.push(fake);
      return fake;
    });
    await invoke('fs:watch-start', sender, rootId, '');

    const listeners = appListeners.get('will-quit') ?? [];
    expect(() => listeners.forEach((l) => l())).not.toThrow();
  });
});
