import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';

const queries: string[] = [];

vi.mock('mysql2', () => ({
  default: {
    createConnection: vi.fn(() => ({
      threadId: 1,
      connect: (cb: (err: Error | null) => void) => cb(null),
      on: vi.fn(),
      pause: vi.fn(),
      resume: vi.fn(),
      query: (sql: string, valuesOrCb?: unknown, maybeCb?: (err: Error | null, rows: unknown) => void) => {
        queries.push(sql);
        if (valuesOrCb === undefined && maybeCb === undefined) {
          const emitter = new EventEmitter();
          queueMicrotask(() => {
            emitter.emit('fields', undefined);
            emitter.emit('end');
          });
          return emitter;
        }
        const cb = typeof valuesOrCb === 'function' ? (valuesOrCb as (err: Error | null, rows: unknown) => void) : maybeCb!;
        if (sql.startsWith('EXPLAIN ')) cb(null, [{ rows: 12 }]);
        else if (sql === 'SELECT DATABASE() AS db') cb(null, [{ db: 'app' }]);
        else cb(null, []);
        return undefined;
      },
      end: (cb: () => void) => cb(),
    })),
  },
}));

import { openMysql } from '../../../src/main/sqlHost/mysql';

describe('MySQL write row estimation transaction guard', () => {
  it('avoids START TRANSACTION on a non-dedicated writable session so an open user transaction is not committed', async () => {
    queries.length = 0;
    const session = await openMysql({ connectionId: 'c1', engine: 'mysql', readOnly: false, ssl: { mode: 'disable' } });
    expect(await session.estimateRows('UPDATE items SET active = 0')).toBe(12);
    expect(queries).toEqual(['EXPLAIN UPDATE items SET active = 0']);
    await session.close();
  });

  it('avoids START TRANSACTION on a non-dedicated read-only session too', async () => {
    queries.length = 0;
    const session = await openMysql({ connectionId: 'c1', engine: 'mysql', readOnly: true, ssl: { mode: 'disable' } });
    expect(await session.estimateRows('UPDATE items SET active = 0')).toBe(12);
    expect(queries).toEqual([
      'SET SESSION TRANSACTION READ ONLY',
      'EXPLAIN UPDATE items SET active = 0',
    ]);
    await session.close();
  });

  it('wraps EXPLAIN in a bounded rolled-back read-write transaction on the dedicated catalog session', async () => {
    queries.length = 0;
    const session = await openMysql({
      connectionId: 'c1#catalog',
      engine: 'mysql',
      readOnly: false,
      dedicatedCatalog: true,
      ssl: { mode: 'disable' },
    });
    expect(await session.estimateRows('UPDATE items SET active = 0')).toBe(12);
    expect(queries).toEqual([
      'SET SESSION lock_wait_timeout = 2',
      'START TRANSACTION READ WRITE',
      'EXPLAIN UPDATE items SET active = 0',
      'ROLLBACK',
      'SET SESSION lock_wait_timeout = DEFAULT',
    ]);
    await session.close();
  });
});

describe('MySQL session temporary-table nameContext tracking', () => {
  it('keeps madeTemporary false for benign queries including escaped quotes and comments', async () => {
    const session = await openMysql({ connectionId: 'c2', engine: 'mysql', readOnly: false, ssl: { mode: 'disable' } });
    try {
      expect(await session.nameContext?.()).toBe('["app",false]');
      for (const sql of [
        "SELECT 'CALL foo()' /* temporary */ # execute",
        'SELECT `call` FROM `temporary_logs`',
        "SELECT 'it\\'s fine' AS note",
      ]) {
        const rows = await session.run(sql, { readWrite: false });
        await rows.close();
        expect(await session.nameContext?.(), sql).toBe('["app",false]');
      }
    } finally {
      await session.close();
    }
  });

  it.each([
    'CREATE TEMPORARY TABLE tmp (id INT)',
    'CALL seed_temp_table()',
    'EXECUTE prepared_stmt',
    '/*!50000 CREATE TEMPORARY TABLE tmp (id INT) */',
    '/*M!100100 CREATE TEMPORARY TABLE tmp (id INT) */',
  ])('marks madeTemporary true in nameContext after %j', async (sql) => {
    const session = await openMysql({ connectionId: 'c3', engine: 'mysql', readOnly: false, ssl: { mode: 'disable' } });
    try {
      expect(await session.nameContext?.()).toBe('["app",false]');
      const rows = await session.run(sql, { readWrite: false });
      await rows.close();
      expect(await session.nameContext?.()).toBe('["app",true]');
    } finally {
      await session.close();
    }
  });
});
