import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CallOptions } from '@electron-stagewright/host-supervisor';
import type { SecretStore } from '../../src/main/secretStore';
import { createConnectionCatalog } from '../../src/main/sqlConnectionCatalog';
import { createSqlDbService, type SqlDbServiceDeps } from '../../src/main/sqlDbService';
import { createSqlHost } from '../../src/main/sqlHost/host';
import type { SqlHostOps } from '../../src/main/sqlHost/protocol';
import { openSqlite } from '../../src/main/sqlHost/sqlite';
import type { DriverFactory } from '../../src/main/sqlHost/driver';

function memorySecrets(): SecretStore {
  const values = new Map<string, string>();
  return {
    status: () => ({ mode: 'encrypted' }),
    set: async (id, value) => {
      values.set(id, value);
      return { ok: true, mode: 'encrypted' };
    },
    get: async (id) => values.get(id) ?? null,
    has: async (id) => values.has(id),
    delete: async (id) => values.delete(id),
    list: async () => [...values.keys()],
  };
}

const unusedDriver: DriverFactory = async () => {
  throw new Error('unexpected driver');
};

describe('SQL session reset on owner reload (real SQLite)', () => {
  let dir: string;
  let dbPath: string;
  let sqlHost: ReturnType<typeof createSqlHost>;

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'lingua-sql-owner-reset-'));
    dbPath = path.join(dir, 'app.sqlite');
    const seed = new DatabaseSync(dbPath);
    seed.exec('CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT)');
    seed.close();
    sqlHost = createSqlHost({
      sqlite: openSqlite,
      postgres: unusedDriver,
      mysql: unusedDriver,
      duckdb: unusedDriver,
      sqlserver: unusedDriver,
      clickhouse: unusedDriver,
      libsql: unusedDriver,
      neon: unusedDriver,
      d1: unusedDriver,
    });
  });

  afterEach(async () => {
    await sqlHost.dispose();
    rmSync(dir, { recursive: true, force: true });
  });

  function createService() {
    const host = {
      call: vi.fn((op: keyof SqlHostOps, args: unknown[], options?: CallOptions) => {
        const handler = sqlHost.handlers[op] as (...params: unknown[]) => Promise<unknown>;
        return handler(...args, { signal: options?.signal ?? new AbortController().signal });
      }),
      kill: vi.fn(async () => {
        await sqlHost.dispose();
      }),
      state: 'running' as const,
    };
    const svc = createSqlDbService({
      catalog: createConnectionCatalog(path.join(dir, 'connections.json')),
      secrets: memorySecrets(),
      host: host as unknown as SqlDbServiceDeps['host'],
      tier: async () => 'pro',
      blockedPath: () => null,
    });
    return { svc, host };
  }

  async function saveSqliteConnection(
    svc: ReturnType<typeof createSqlDbService>,
    name = 'local-sqlite'
  ) {
    const saved = await svc.save(
      {
        name,
        engine: 'sqlite',
        path: dbPath,
        readOnly: false,
        passwordMode: 'none',
      },
      undefined,
      undefined
    );
    if (!saved.ok) throw new Error('expected sqlite connection save to succeed');
    return saved.connection.id;
  }

  it('disconnects an open transaction on reload, releases file locks, rolls back uncommitted writes, and reports a one-shot rolledBack notice', async () => {
    const { svc } = createService();
    const id = await saveSqliteConnection(svc, 'orders-sqlite');

    expect((await svc.execute(1, 'r1', id, 'BEGIN IMMEDIATE', { timeoutMs: 5_000 })).status).toBe(
      'success'
    );
    expect(
      (
        await svc.execute(1, 'r2', id, "INSERT INTO items VALUES (1, 'uncommitted')", {
          timeoutMs: 5_000,
        })
      ).status
    ).toBe('success');

    svc.releaseOwner(1);

    const notice = await svc.consumeSessionResetNotice(1);
    expect(notice).toEqual({ rolledBack: ['orders-sqlite'], unknown: [], restarted: [] });
    expect(await svc.consumeSessionResetNotice(1)).toBeNull();

    // Another independent handle can write immediately without SQLITE_BUSY and sees no uncommitted row.
    const external = new DatabaseSync(dbPath);
    try {
      external.exec("INSERT INTO items VALUES (2, 'from-other')");
      const rows = external.prepare('SELECT id, name FROM items ORDER BY id').all();
      expect(rows).toEqual([{ id: 2, name: 'from-other' }]);
    } finally {
      external.close();
    }

    // The reloaded owner reconnects cleanly on a fresh session outside the dropped transaction.
    const afterReload = await svc.execute(1, 'r3', id, 'SELECT id, name FROM items ORDER BY id', {
      timeoutMs: 5_000,
    });
    expect(afterReload.status).toBe('success');
    expect(afterReload.rows).toEqual([{ id: '2', name: 'from-other' }]);
  });

  it('reports a restarted notice without rollback when reloading a clean session and reconnects on the next query', async () => {
    const { svc } = createService();
    const id = await saveSqliteConnection(svc, 'clean-sqlite');

    expect((await svc.execute(1, 'r1', id, 'SELECT 1 AS ok', { timeoutMs: 5_000 })).status).toBe(
      'success'
    );

    svc.releaseOwner(1);

    expect(await svc.consumeSessionResetNotice(1)).toEqual({
      rolledBack: [],
      unknown: [],
      restarted: ['clean-sqlite'],
    });
    expect(await svc.consumeSessionResetNotice(1)).toBeNull();

    const next = await svc.execute(1, 'r2', id, 'SELECT 2 AS ok', { timeoutMs: 5_000 });
    expect(next.status).toBe('success');
    expect(next.rows).toEqual([{ ok: '2' }]);
  });

  it('keeps a shared session alive when only one window reloads, and rolls back once the last owner resets', async () => {
    const { svc } = createService();
    const id = await saveSqliteConnection(svc, 'shared-sqlite');

    expect((await svc.execute(1, 'r1', id, 'SELECT 1', { timeoutMs: 5_000 })).status).toBe(
      'success'
    );
    expect((await svc.execute(2, 'r2', id, 'BEGIN IMMEDIATE', { timeoutMs: 5_000 })).status).toBe(
      'success'
    );
    expect(
      (
        await svc.execute(2, 'r3', id, "INSERT INTO items VALUES (10, 'still-open')", {
          timeoutMs: 5_000,
        })
      ).status
    ).toBe('success');

    // Owner 1 reloads while owner 2 still holds the shared connection.
    svc.releaseOwner(1);
    expect(await svc.consumeSessionResetNotice(1)).toBeNull();

    // Owner 2's transaction is still intact.
    const insideTx = await svc.execute(2, 'r4', id, 'SELECT id, name FROM items', {
      timeoutMs: 5_000,
    });
    expect(insideTx.status).toBe('success');
    expect(insideTx.rows).toEqual([{ id: '10', name: 'still-open' }]);

    // Once owner 2 also reloads, the sole remaining owner resets and the session rolls back.
    svc.releaseOwner(2);
    expect(await svc.consumeSessionResetNotice(2)).toEqual({
      rolledBack: ['shared-sqlite'],
      unknown: [],
      restarted: [],
    });

    const external = new DatabaseSync(dbPath);
    try {
      expect(external.prepare('SELECT id FROM items').all()).toEqual([]);
    } finally {
      external.close();
    }
  });

  it('serializes a rapid execute immediately after releaseOwner without SQLITE_BUSY', async () => {
    const { svc } = createService();
    const id = await saveSqliteConnection(svc, 'rapid-sqlite');

    expect((await svc.execute(1, 'r1', id, 'BEGIN IMMEDIATE', { timeoutMs: 5_000 })).status).toBe(
      'success'
    );
    expect(
      (
        await svc.execute(1, 'r2', id, "INSERT INTO items VALUES (99, 'rolled-back')", {
          timeoutMs: 5_000,
        })
      ).status
    ).toBe('success');

    // Fire execute immediately on the next line without awaiting consumeSessionResetNotice first.
    svc.releaseOwner(1);
    const writeAfterReload = await svc.execute(
      1,
      'r3',
      id,
      "INSERT INTO items VALUES (100, 'fresh')",
      { timeoutMs: 5_000 }
    );
    expect(writeAfterReload.status).toBe('success');

    const rows = await svc.execute(1, 'r4', id, 'SELECT id, name FROM items ORDER BY id', {
      timeoutMs: 5_000,
    });
    expect(rows.rows).toEqual([{ id: '100', name: 'fresh' }]);
  });
});
