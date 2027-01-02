import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  __setDuckDbEngineFactoryForTests,
  clearPersistedSqlDatabase,
  configureDuckDbPersistence,
  executeQuery,
  getDuckDbDataGeneration,
  getDuckDbEngine,
  getResolvedLocalEngine,
  restartDuckDbEngine,
  type DuckDbEngineHandle,
} from '../../../src/renderer/runtime/duckdbClient';
import { useSettingsStore } from '../../../src/renderer/stores/settingsStore';
import { DuckDbEngineLifecycle } from '../../../src/renderer/runtime/duckdbEngineLifecycle';
import { openNativeEngine } from '../../../src/renderer/runtime/duckdbNativeEngine';
import type { SqlLocalBridge, SqlLocalReply } from '../../../src/shared/sqlLocal';

const ok = <T>(value: T): Promise<SqlLocalReply<T>> => Promise.resolve({ ok: true, value });

function bridge(overrides: Partial<SqlLocalBridge> = {}): SqlLocalBridge {
  return {
    status: async () => ({ available: true }),
    open: () => ok({ engineId: 'e1', storageMode: 'memory', version: 'v1.4.3', filesDir: '/data/files/1' }),
    connect: () => ok('c1'),
    query: () => ok({ columns: [{ name: 'n', type: 'Int32' }], rows: [{ n: 1 }], rowCount: 1, tooLarge: false }),
    stream: () => ok({ streamId: 's1', columns: [{ name: 'n', type: 'Int32' }] }),
    next: vi.fn().mockResolvedValueOnce({ ok: true, value: [{ n: 1 }, { n: 2 }] }).mockResolvedValue({ ok: true, value: null }),
    cancel: () => ok(true),
    closeConnection: () => ok(null),
    registerFile: () => ok(null),
    registerEmptyFile: () => ok(null),
    dropFile: () => ok(null),
    readFile: () => ok(new Uint8Array([1])),
    terminate: vi.fn(() => ok(null)),
    clearDatabase: () => ok(null),
    databaseBytes: () => ok(0),
    ...overrides,
  };
}

afterEach(() => __setDuckDbEngineFactoryForTests(null));

describe('native Local engine handle', () => {
  it('runs a streamed query through executeQuery and names files by absolute path', async () => {
    const native = await openNativeEngine(bridge(), false, () => undefined);
    expect(native.handle.filePath?.('lingua_import_1.csv')).toBe('/data/files/1/lingua_import_1.csv');
    __setDuckDbEngineFactoryForTests(async () => native.handle);
    const outcome = await executeQuery('SELECT n FROM t');
    expect(outcome).toMatchObject({ status: 'success', rows: [{ n: 1 }, { n: 2 }], rowCount: 2, columns: [{ name: 'n', type: 'Int32' }] });
  });

  it('surfaces DuckDB’s message as is and reports an engine that stopped', async () => {
    const gone = vi.fn();
    const native = await openNativeEngine(
      bridge({ stream: () => Promise.resolve({ ok: false, error: { message: 'The SQL engine stopped. Run the query again to start a new one.', code: 'engine-gone' } }) }),
      false,
      gone
    );
    __setDuckDbEngineFactoryForTests(async () => native.handle);
    const outcome = await executeQuery('SELECT 1');
    expect(outcome).toMatchObject({ status: 'sql-error', errorMessage: 'The SQL engine stopped. Run the query again to start a new one.' });
    expect(gone).toHaveBeenCalledWith(native.handle);
  });

  it('asks main to restart the process only for a forced stop', async () => {
    const terminate = vi.fn(() => ok(null));
    const native = await openNativeEngine(bridge({ terminate }), false, () => undefined);
    await native.handle.terminate();
    await native.handle.terminate({ force: true });
    expect(terminate.mock.calls).toEqual([
      ['e1', false],
      ['e1', true],
    ]);
  });
});

describe('engine lifecycle after a lost engine', () => {
  it('drops the lost generation so the next use starts a new one, and never a newer one', async () => {
    let made = 0;
    const lifecycle = new DuckDbEngineLifecycle<DuckDbEngineHandle>(async () => ({ id: ++made, connect: vi.fn(), terminate: vi.fn(async () => undefined) }) as unknown as DuckDbEngineHandle);
    const first = await lifecycle.get();
    await lifecycle.releaseIfCurrent(first);
    const second = await lifecycle.get();
    expect(second).not.toBe(first);
    await lifecycle.releaseIfCurrent(first);
    expect(await lifecycle.get()).toBe(second);
  });

  it('keeps executeQuery usable once a test factory swaps engines', async () => {
    __setDuckDbEngineFactoryForTests(async () => (await openNativeEngine(bridge(), false, () => undefined)).handle);
    expect(await getDuckDbEngine()).toBeDefined();
  });
});

describe('native engine errors and clears', () => {
  it('reports only engine-gone as a lost engine; a closed id is an ordinary error', async () => {
    const gone = vi.fn();
    const native = await openNativeEngine(
      bridge({ query: () => Promise.resolve({ ok: false, error: { message: 'The SQL connection is closed.' } }) }),
      false,
      gone
    );
    const connection = await native.handle.connect();
    await expect(connection.query('SELECT 1')).rejects.toThrow('The SQL connection is closed.');
    expect(gone).not.toHaveBeenCalled();
  });

  it('keeps the data generation when a persistent engine dies, even on late engine-gone replies', async () => {
    const original = (window as { lingua?: unknown }).lingua;
    const engineGone = () => Promise.resolve({ ok: false as const, error: { message: 'gone', code: 'engine-gone' as const } });
    Object.defineProperty(window, 'lingua', {
      configurable: true,
      value: {
        sqlLocal: bridge({
          open: () => ok({ engineId: 'e1', storageMode: 'opfs', version: 'v1.4.3', filesDir: '/data/files/1' }),
          stream: engineGone,
          closeConnection: engineGone,
          terminate: vi.fn(engineGone),
        }),
      },
    });
    const previousEngine = useSettingsStore.getState().sqlWorkspaceLocalEngine;
    useSettingsStore.setState({ sqlWorkspaceLocalEngine: 'native' });
    configureDuckDbPersistence(true);
    try {
      await restartDuckDbEngine();
      const before = getDuckDbDataGeneration();
      const engine = await getDuckDbEngine();
      const connection = await engine.connect();
      await expect(connection.stream('SELECT 1')).rejects.toThrow('gone');
      await new Promise((resolve) => setTimeout(resolve, 0));
      await expect(connection.close()).rejects.toThrow('gone');
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(getDuckDbDataGeneration()).toBe(before);
    } finally {
      configureDuckDbPersistence(false);
      useSettingsStore.setState({ sqlWorkspaceLocalEngine: previousEngine });
      Object.defineProperty(window, 'lingua', { configurable: true, value: original });
    }
  });

  it('reports a saved database that is still busy instead of opening an empty one, and retries', async () => {
    const original = (window as { lingua?: unknown }).lingua;
    const open = vi
      .fn<SqlLocalBridge['open']>()
      .mockResolvedValueOnce({ ok: false, error: { message: 'engine text', code: 'database-busy' } })
      .mockImplementation(() => ok({ engineId: 'e1', storageMode: 'opfs', version: 'v1.4.3', filesDir: '/data/files/1' }));
    Object.defineProperty(window, 'lingua', { configurable: true, value: { sqlLocal: bridge({ open }) } });
    const previousEngine = useSettingsStore.getState().sqlWorkspaceLocalEngine;
    useSettingsStore.setState({ sqlWorkspaceLocalEngine: 'native' });
    configureDuckDbPersistence(true);
    try {
      await restartDuckDbEngine();
      expect(await executeQuery('SELECT n FROM t')).toMatchObject({
        status: 'engine-load-failed',
        errorCode: 'database-busy',
        errorMessage:
          'A stopped statement still has the saved SQL database open. Run the query again in a moment. If it stays busy, turn off "Persist tables across sessions" in Settings and choose "Reconnect now", or restart Lingua.',
      });
      expect(getResolvedLocalEngine()?.engine).not.toBe('wasm');
      expect(await executeQuery('SELECT n FROM t')).toMatchObject({ status: 'success', rowCount: 2 });
      expect(getResolvedLocalEngine()?.engine).toBe('native');
    } finally {
      await restartDuckDbEngine();
      configureDuckDbPersistence(false);
      useSettingsStore.setState({ sqlWorkspaceLocalEngine: previousEngine });
      Object.defineProperty(window, 'lingua', { configurable: true, value: original });
    }
  });

  it('fails a clear the native engine refused, after clearing what it could', async () => {
    const original = (window as { lingua?: unknown }).lingua;
    Object.defineProperty(window, 'lingua', {
      configurable: true,
      value: { sqlLocal: bridge({ clearDatabase: () => Promise.resolve({ ok: false, error: { message: 'The SQL database is in use.' } }) }) },
    });
    try {
      await expect(clearPersistedSqlDatabase()).rejects.toThrow('The SQL database is in use.');
      Object.defineProperty(window, 'lingua', { configurable: true, value: { sqlLocal: bridge() } });
      await expect(clearPersistedSqlDatabase()).resolves.toBeUndefined();
    } finally {
      Object.defineProperty(window, 'lingua', { configurable: true, value: original });
    }
  });
});
