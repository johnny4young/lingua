import { describe, expect, it, vi } from 'vitest';

const queries: string[] = [];

vi.mock('mysql2', () => ({
  default: {
    createConnection: vi.fn(() => ({
      threadId: 1,
      connect: (cb: (err: Error | null) => void) => cb(null),
      on: vi.fn(),
      query: (sqlOrOpts: string | { sql: string }, valuesOrCb: unknown, maybeCb?: (err: Error | null, rows: unknown) => void) => {
        const sql = typeof sqlOrOpts === 'string' ? sqlOrOpts : sqlOrOpts.sql;
        const cb = typeof valuesOrCb === 'function' ? (valuesOrCb as (err: Error | null, rows: unknown) => void) : maybeCb!;
        queries.push(sql);
        if (sql.startsWith('EXPLAIN ')) cb(null, [{ rows: 12 }]);
        else if (sql === 'SELECT DATABASE() AS db') cb(null, [{ db: 'app' }]);
        else cb(null, []);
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

describe('MySQL session temporary-table tracking', () => {
  it('marks the name context for good once a statement may create a temporary table', async () => {
    // A read-write run on a read-only connection answers by callback, which the mock serves.
    const session = await openMysql({ connectionId: 'c2', engine: 'mysql', readOnly: true, ssl: { mode: 'disable' } });
    try {
      for (const [sql, made] of [["SELECT 'it\\'s temporary'", false], ['CALL seed_temp_table()', true], ['SELECT 1', true]] as const) {
        await session.run(sql, { readWrite: true });
        expect(await session.nameContext?.(), sql).toBe(JSON.stringify(['app', made]));
      }
    } finally {
      await session.close();
    }
  });
});
