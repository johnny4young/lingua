import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { DuckDBInstance } from '@duckdb/node-api';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createDuckdbDriver } from '../../../src/main/sqlHost/duckdb';
import { openSqlite } from '../../../src/main/sqlHost/sqlite';
import type { HostSessionConfig } from '../../../src/main/sqlHost/protocol';

const pgMocks = vi.hoisted(() => ({
  cursorConfigs: [] as Array<Record<string, unknown>>,
  queryCalls: [] as unknown[],
}));

vi.mock('pg', () => {
  class FakeClient {
    on() {}
    async connect() {}
    async end() {}
    query(arg: unknown) {
      pgMocks.queryCalls.push(arg);
      if (arg && typeof arg === 'object' && 'read' in arg) {
        return arg;
      }
      if (typeof arg === 'string') {
        return Promise.resolve({ rows: [], fields: [], rowCount: 0 });
      }
      const cfg = arg as { rowMode?: string };
      return Promise.resolve({
        fields: [
          { name: 'id', dataTypeID: 23, dataTypeModifier: -1 },
          { name: 'id', dataTypeID: 23, dataTypeModifier: -1 },
          { name: 'id_1', dataTypeID: 23, dataTypeModifier: -1 },
        ],
        rows: cfg.rowMode === 'array' ? [[10, 99, 300]] : [{ id: 99, id_1: 300 }],
        rowCount: 1,
      });
    }
  }
  return {
    default: {
      Client: FakeClient,
      types: { getTypeParser: () => (v: string) => v },
    },
  };
});

vi.mock('pg-cursor', () => {
  class FakeCursor {
    private sent = false;
    private readonly rowMode?: string;
    constructor(_sql: string, _values?: unknown, config?: Record<string, unknown>) {
      pgMocks.cursorConfigs.push(config ?? {});
      this.rowMode = typeof config?.rowMode === 'string' ? config.rowMode : undefined;
    }
    read(limit: number, cb: (err: Error | null, rows: unknown[], result: unknown) => void) {
      const fields = [
        { name: 'id', dataTypeID: 23, dataTypeModifier: -1 },
        { name: 'id', dataTypeID: 23, dataTypeModifier: -1 },
        { name: 'id_1', dataTypeID: 23, dataTypeModifier: -1 },
      ];
      if (this.sent || limit <= 0) {
        cb(null, [], { fields, rowCount: 0 });
        return;
      }
      this.sent = true;
      const rows = this.rowMode === 'array' ? [[10, 99, 300]] : [{ id: 99, id_1: 300 }];
      cb(null, rows, { fields, rowCount: 1 });
    }
    async close() {}
  }
  return { default: FakeCursor };
});

vi.mock('mysql2', async () => {
  const { EventEmitter } = await import('node:events');
  class ResultSetHeader {
    affectedRows = 2;
  }
  return {
    default: {
      createConnection() {
        return {
          on() {},
          connect(cb: (err: Error | null) => void) {
            cb(null);
          },
          pause() {},
          resume() {},
          end(cb: () => void) {
            cb();
          },
          query(sqlOrOptions: unknown, valuesOrCb?: unknown, maybeCb?: unknown) {
            const cb =
              typeof valuesOrCb === 'function'
                ? valuesOrCb
                : typeof maybeCb === 'function'
                  ? maybeCb
                  : undefined;
            const opts =
              typeof sqlOrOptions === 'string'
                ? { sql: sqlOrOptions, rowsAsArray: false }
                : (sqlOrOptions as { sql: string; rowsAsArray?: boolean });
            const fields = [
              { name: 'id', type: 3, flags: 0, charsetNr: 63 },
              { name: 'id', type: 3, flags: 0, charsetNr: 63 },
              { name: 'id_1', type: 3, flags: 0, charsetNr: 63 },
            ];
            if (cb) {
              if (/^SELECT /i.test(opts.sql)) {
                const rows = opts.rowsAsArray ? [[10, 99, 300]] : [{ id: 99, id_1: 300 }];
                (cb as (err: Error | null, rows: unknown, fields: unknown) => void)(
                  null,
                  rows,
                  fields
                );
              } else {
                (cb as (err: Error | null, rows: unknown, fields: unknown) => void)(
                  null,
                  new ResultSetHeader(),
                  undefined
                );
              }
              return undefined;
            }
            const emitter = new EventEmitter();
            queueMicrotask(() => {
              if (/^UPDATE /i.test(opts.sql)) {
                emitter.emit('fields', undefined);
                emitter.emit('result', new ResultSetHeader());
                emitter.emit('end');
              } else {
                emitter.emit('fields', fields);
                emitter.emit('result', opts.rowsAsArray ? [10, 99, 300] : { id: 99, id_1: 300 });
                emitter.emit('end');
              }
            });
            return emitter;
          },
        };
      },
    },
  };
});

vi.mock('tedious', async () => {
  const { EventEmitter } = await import('node:events');
  class FakeRequest extends EventEmitter {
    constructor(
      public readonly sql: string,
      public readonly callback: (err: Error | null, rowCount?: number) => void
    ) {
      super();
    }
    pause() {}
    resume() {}
  }
  class FakeConnection extends EventEmitter {
    connect(cb?: (err?: Error | null) => void) {
      queueMicrotask(() => {
        cb?.(null);
        this.emit('connect');
      });
    }
    close() {
      this.emit('end');
    }
    cancel() {}
    execSqlBatch(request: FakeRequest) {
      queueMicrotask(() => {
        request.emit('columnMetadata', [
          { colName: 'id', type: { name: 'Int' } },
          { colName: 'id', type: { name: 'Int' } },
          { colName: 'id_1', type: { name: 'Int' } },
        ]);
        request.emit('row', [{ value: 10 }, { value: 99 }, { value: 300 }]);
        request.callback(null, 1);
      });
    }
  }
  const mod = {
    Connection: FakeConnection,
    Request: FakeRequest,
    TYPES: {},
  };
  return { ...mod, default: mod };
});

vi.mock('@clickhouse/client', () => ({
  createClient() {
    return {
      async query(args: { format?: string }) {
        if (args.format === 'JSONEachRow') {
          return { text: async () => '{"1":1}\n' };
        }
        return {
          stream() {
            const batches = [
              [
                { json: () => ['id', 'id', 'id_1'] },
                { json: () => ['Int32', 'Int32', 'Int32'] },
                { json: () => [10, 99, 300] },
              ],
            ];
            return {
              async *[Symbol.asyncIterator]() {
                for (const batch of batches) yield batch;
              },
            };
          },
        };
      },
      async close() {},
    };
  },
}));

describe('sqlHost drivers preserve repeated column names', () => {
  let root = '';
  let sqlitePath = '';
  let duckdbPath = '';

  beforeAll(async () => {
    root = mkdtempSync(path.join(tmpdir(), 'lingua-dup-cols-'));
    sqlitePath = path.join(root, 'sample.sqlite');
    duckdbPath = path.join(root, 'sample.duckdb');

    const db = new DatabaseSync(sqlitePath);
    db.exec(`
      CREATE TABLE orders (id INTEGER PRIMARY KEY, customer_id INTEGER);
      CREATE TABLE customers (id INTEGER PRIMARY KEY, name TEXT);
      INSERT INTO orders VALUES (10, 99), (11, 100);
      INSERT INTO customers VALUES (99, 'Ada'), (100, 'Grace');
    `);
    db.close();

    const instance = await DuckDBInstance.create(duckdbPath);
    const conn = await instance.connect();
    await conn.run(`
      CREATE TABLE orders (id INTEGER, customer_id INTEGER);
      CREATE TABLE customers (id INTEGER, name VARCHAR);
      INSERT INTO orders VALUES (10, 99), (11, 100);
      INSERT INTO customers VALUES (99, 'Ada'), (100, 'Grace');
    `);
    conn.closeSync();
    instance.closeSync();
  });

  afterAll(() => {
    if (root) rmSync(root, { recursive: true, force: true });
  });

  it('preserves repeated column names in real SQLite (streamed and readWrite)', async () => {
    const config: HostSessionConfig = {
      connectionId: 'sqlite-dup',
      engine: 'sqlite',
      path: sqlitePath,
      readOnly: true,
    };
    const session = await openSqlite(config);
    try {
      for (const readWrite of [false, true]) {
        const joined = await session.run(
          'SELECT o.id, c.id, c.name FROM orders o JOIN customers c ON o.customer_id = c.id ORDER BY o.id',
          { readWrite }
        );
        expect(joined.columns).toEqual([
          { name: 'id', type: 'INTEGER' },
          { name: 'id', type: 'INTEGER', key: 'id_1' },
          { name: 'name', type: 'TEXT' },
        ]);
        expect((await joined.next(10)).rows).toEqual([
          { id: 10n, id_1: 99n, name: 'Ada' },
          { id: 11n, id_1: 100n, name: 'Grace' },
        ]);
        await joined.close();

        const triple = await session.run('SELECT 1 AS a, 2 AS a, 3 AS a, 4 AS a_1', { readWrite });
        expect(triple.columns.map((c) => c.key ?? c.name)).toEqual(['a', 'a_2', 'a_3', 'a_1']);
        expect((await triple.next(10)).rows).toEqual([{ a: 1n, a_2: 2n, a_3: 3n, a_1: 4n }]);
        await triple.close();
      }
    } finally {
      await session.close();
    }
  });

  it('preserves repeated column names in real file DuckDB (streamed and readWrite)', async () => {
    const openDuckdb = createDuckdbDriver();
    const config: HostSessionConfig = {
      connectionId: 'duckdb-dup',
      engine: 'duckdb',
      path: duckdbPath,
      readOnly: true,
    };
    const session = await openDuckdb(config);
    try {
      for (const readWrite of [false, true]) {
        const joined = await session.run(
          'SELECT o.id, c.id, c.name FROM orders o JOIN customers c ON o.customer_id = c.id ORDER BY o.id',
          { readWrite }
        );
        expect(joined.columns).toEqual([
          { name: 'id', type: 'Int32' },
          { name: 'id', type: 'Int32', key: 'id_1' },
          { name: 'name', type: 'Utf8' },
        ]);
        expect((await joined.next(10)).rows).toEqual([
          { id: 10, id_1: 99, name: 'Ada' },
          { id: 11, id_1: 100, name: 'Grace' },
        ]);
        await joined.close();

        const triple = await session.run('SELECT 1 AS a, 2 AS a, 3 AS a, 4 AS a_1', { readWrite });
        expect(triple.columns.map((c) => c.key ?? c.name)).toEqual(['a', 'a_2', 'a_3', 'a_1']);
        expect((await triple.next(10)).rows).toEqual([{ a: 1, a_2: 2, a_3: 3, a_1: 4 }]);
        await triple.close();
      }
    } finally {
      await session.close();
    }
  });

  it('uses array mode in Postgres for both streaming Cursor and readWrite queries', async () => {
    const { openPostgres } = await import('../../../src/main/sqlHost/postgres');
    const session = await openPostgres({
      connectionId: 'pg-dup',
      engine: 'postgres',
      address: '127.0.0.1',
      port: 5432,
      readOnly: true,
      ssl: { mode: 'disable' },
    });
    try {
      for (const readWrite of [false, true]) {
        const res = await session.run('SELECT 10 AS id, 99 AS id, 300 AS id_1', { readWrite });
        expect(res.columns).toEqual([
          { name: 'id', type: 'INTEGER' },
          { name: 'id', type: 'INTEGER', key: 'id_2' },
          { name: 'id_1', type: 'INTEGER' },
        ]);
        expect((await res.next(10)).rows).toEqual([{ id: 10, id_2: 99, id_1: 300 }]);
        await res.close();
      }
      expect(pgMocks.cursorConfigs.some((cfg) => cfg.rowMode === 'array')).toBe(true);
    } finally {
      await session.close();
    }
  });

  it('uses rowsAsArray in MySQL for streaming, readWrite, and ResultSetHeader writes', async () => {
    const { openMysql } = await import('../../../src/main/sqlHost/mysql');
    const session = await openMysql({
      connectionId: 'mysql-dup',
      engine: 'mysql',
      address: '127.0.0.1',
      port: 3306,
      readOnly: true,
      ssl: { mode: 'disable' },
    });
    try {
      for (const readWrite of [false, true]) {
        const res = await session.run('SELECT 10 AS id, 99 AS id, 300 AS id_1', { readWrite });
        expect(res.columns).toEqual([
          { name: 'id', type: 'INTEGER' },
          { name: 'id', type: 'INTEGER', key: 'id_2' },
          { name: 'id_1', type: 'INTEGER' },
        ]);
        expect((await res.next(10)).rows).toEqual([{ id: 10, id_2: 99, id_1: 300 }]);
        await res.close();
      }
      const write = await session.run('UPDATE items SET x = 1', { readWrite: false });
      expect(write.columns).toEqual([]);
      expect(write.affectedRows).toBe(2);
      await write.close();
    } finally {
      await session.close();
    }
  });

  it('preserves repeated column names in SQL Server', async () => {
    const { openSqlServer } = await import('../../../src/main/sqlHost/sqlserver');
    const session = await openSqlServer({
      connectionId: 'mssql-dup',
      engine: 'sqlserver',
      address: '127.0.0.1',
      port: 1433,
      readOnly: false,
      ssl: { mode: 'disable' },
    });
    try {
      const res = await session.run('SELECT 10 AS id, 99 AS id, 300 AS id_1', { readWrite: false });
      expect(res.columns).toEqual([
        { name: 'id', type: 'INTEGER' },
        { name: 'id', type: 'INTEGER', key: 'id_2' },
        { name: 'id_1', type: 'INTEGER' },
      ]);
      expect((await res.next(10)).rows).toEqual([{ id: 10, id_2: 99, id_1: 300 }]);
      await res.close();
    } finally {
      await session.close();
    }
  });

  it('preserves repeated column names in ClickHouse', async () => {
    const { openClickHouse } = await import('../../../src/main/sqlHost/clickhouse');
    const session = await openClickHouse({
      connectionId: 'ch-dup',
      engine: 'clickhouse',
      address: '127.0.0.1',
      port: 8123,
      readOnly: false,
      ssl: { mode: 'disable' },
    });
    try {
      const res = await session.run('SELECT 10 AS id, 99 AS id, 300 AS id_1', { readWrite: false });
      expect(res.columns).toEqual([
        { name: 'id', type: 'INTEGER' },
        { name: 'id', type: 'INTEGER', key: 'id_2' },
        { name: 'id_1', type: 'INTEGER' },
      ]);
      expect((await res.next(10)).rows).toEqual([{ id: 10, id_2: 99, id_1: 300 }]);
      await res.close();
    } finally {
      await session.close();
    }
  });
});
