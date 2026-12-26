/**
 * The SQL host against real Postgres and MySQL servers. Runs when
 * LINGUA_TEST_PG_URL / LINGUA_TEST_MYSQL_URL point at disposable servers
 * (Docker locally, service containers in CI); skipped otherwise.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { withReplies } from '../__fixtures__/hostReply';
import { createSqlHost } from '../../src/main/sqlHost/host';
import { openMysql } from '../../src/main/sqlHost/mysql';
import { openPostgres } from '../../src/main/sqlHost/postgres';
import type { HostRequest, HostSessionConfig } from '../../src/main/sqlHost/protocol';
import { openDuckdb } from '../../src/main/sqlHost/duckdb';
import { openSqlite } from '../../src/main/sqlHost/sqlite';
import type { SqlDbIntrospectResult } from '../../src/shared/sqlDb';
import { cellText } from '../../src/renderer/components/SqlWorkspace/sqlRowEditModel';
import { rowEditOriginal, rowEditRefusal, rowEditStatements, rowEditTableFrom, type RowEditTable, type RowEditValue } from '../../src/shared/sqlRowEdits';
import { startBastion, type Bastion } from './sshBastion';

const host = withReplies(createSqlHost({ postgres: openPostgres, mysql: openMysql, sqlite: openSqlite, duckdb: openDuckdb } as never));
afterAll(() => host.dispose());

const send = (body: HostRequest) => host.handle(body);
const window = { maxRows: 1_000, maxBytes: 256 * 1024 };

function configFrom(url: string | undefined, engine: 'postgres' | 'mysql', connectionId: string, readOnly = false): HostSessionConfig | null {
  if (!url) return null;
  const parsed = new URL(url);
  return {
    connectionId,
    engine,
    address: parsed.hostname,
    port: Number(parsed.port),
    database: parsed.pathname.slice(1),
    user: decodeURIComponent(parsed.username),
    password: decodeURIComponent(parsed.password),
    ssl: { mode: 'prefer' },
    readOnly,
  };
}

async function ok<T>(body: HostRequest): Promise<T> {
  const response = await send(body);
  if (!response.ok) throw new Error(response.error.message);
  return response.value as T;
}

for (const [engine, url] of [
  ['postgres', process.env.LINGUA_TEST_PG_URL],
  ['mysql', process.env.LINGUA_TEST_MYSQL_URL],
] as const) {
  const rw = configFrom(url, engine, `${engine}-rw`);
  const ro = configFrom(url, engine, `${engine}-ro`, true);
  describe.skipIf(!rw)(`${engine} host`, () => {
    const config = rw!;
    const readOnly = ro!;
    const table = `lingua_it_${engine}`;

    it('tests the connection with every step timed and the server version', async () => {
      const result = await ok<{ tcpMs: number; connectMs: number; serverVersion: string }>({ type: 'test', config });
      expect(result.tcpMs).toBeGreaterThanOrEqual(0);
      expect(result.serverVersion).toMatch(engine === 'postgres' ? /^PostgreSQL \d+/ : /^(MySQL|MariaDB) \d+/);
    });

    it('creates a table, reads a window and pages through the rest', async () => {
      await ok({ type: 'execute', config, runId: 'd', sql: `DROP TABLE IF EXISTS ${table}`, readWrite: false, window });
      const created =
        engine === 'postgres'
          ? `CREATE TABLE ${table} AS SELECT g AS id, 'city ' || (g % 7) AS city, (g * 1.25)::numeric(12,2) AS total, 9007199254740993::bigint AS big, timestamp '2026-10-01 00:00:00' + g * interval '1 minute' AS at, '{"a":1}'::jsonb AS meta FROM generate_series(1, 2500) g`
          : `CREATE TABLE ${table} (id INT PRIMARY KEY, city VARCHAR(20), total DECIMAL(12,2), big BIGINT, at DATETIME, meta JSON)`;
      await ok({ type: 'execute', config, runId: 'c', sql: created, readWrite: false, window });
      if (engine === 'mysql') {
        await ok({ type: 'execute', config, runId: 'depth', sql: 'SET SESSION cte_max_recursion_depth = 5000', readWrite: false, window });
        await ok({
          type: 'execute',
          config,
          runId: 'i',
          sql: `INSERT INTO ${table} WITH RECURSIVE g(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM g WHERE n < 2500) SELECT n, CONCAT('city ', n % 7), n * 1.25, 9007199254740993, TIMESTAMP('2026-10-01') + INTERVAL n MINUTE, JSON_OBJECT('a', 1) FROM g`,
          readWrite: false,
          window,
        });
      }
      const first = await ok<{ columns: Array<{ name: string; type: string }>; rows: Array<Record<string, unknown>>; hasMore: boolean }>({
        type: 'execute',
        config,
        runId: 'q',
        sql: `SELECT * FROM ${table} ORDER BY id`,
        readWrite: false,
        window,
      });
      expect(first.columns.map((c) => c.type)).toEqual(
        engine === 'postgres'
          ? ['INTEGER', 'TEXT', 'DECIMAL(12,2)', 'BIGINT', 'TIMESTAMP', 'JSONB']
          : ['INTEGER', 'VARCHAR', 'DECIMAL(12,2)', 'BIGINT', 'DATETIME', 'JSON']
      );
      expect(first.rows).toHaveLength(1_000);
      expect(first.rows[0]).toMatchObject({ total: '1.25', big: '9007199254740993', at: expect.stringMatching(/^2026-10-01 00:01:00/) });
      expect(String(first.rows[0]!.meta)).toMatch(/"a": ?1/);
      expect(first.hasMore).toBe(true);
      const rest = await ok<{ rows: unknown[]; done: boolean }>({ type: 'fetch', runId: 'q', limit: 5_000, maxBytes: 1e9 });
      expect(rest.rows).toHaveLength(1_500);
      expect(rest.done).toBe(true);
    });

    it('reports execute and fetch for a streamed read, and only the total for a write or a buffered run', async () => {
      type Timed = { phases?: Record<string, number> };
      const read = await ok<Timed>({ type: 'execute', config, runId: 'p-read', sql: `SELECT id, city FROM ${table} ORDER BY id`, readWrite: false, window });
      expect(Object.keys(read.phases ?? {})).toEqual(['execute', 'fetch']);
      expect(Object.values(read.phases ?? {}).every((ms) => Number.isInteger(ms) && ms >= 0)).toBe(true);
      // A read-only run opens its transaction before the statement; both phases still come back.
      const guarded = await ok<Timed>({ type: 'execute', config: readOnly, runId: 'p-guarded', sql: `SELECT id, city FROM ${table} ORDER BY id`, readWrite: false, window });
      expect(Object.keys(guarded.phases ?? {})).toEqual(['execute', 'fetch']);
      const write = await ok<Timed>({ type: 'execute', config, runId: 'p-write', sql: `UPDATE ${table} SET city = city WHERE id = 3`, readWrite: false, window });
      expect(write.phases).toBeUndefined();
      // Lifting read-only for one run reads every row before answering.
      const buffered = await ok<Timed>({ type: 'execute', config: readOnly, runId: 'p-lifted', sql: `SELECT id FROM ${table} WHERE id < 10`, readWrite: true, window });
      expect(buffered.phases).toBeUndefined();
    });

    it('lists the catalog level by level and details a table, a view and a function', async () => {
      const parent = `${table}_parent`;
      const child = `${table}_child`;
      const view = `${table}_open`;
      const fn = `${table}_double`;
      const statements =
        engine === 'postgres'
          ? [
              `DROP VIEW IF EXISTS ${view}`,
              `DROP TABLE IF EXISTS ${child}`,
              `DROP TABLE IF EXISTS ${parent}`,
              `CREATE TABLE ${parent} (id INTEGER PRIMARY KEY, email VARCHAR(80) NOT NULL UNIQUE)`,
              `CREATE TABLE ${child} (id INTEGER PRIMARY KEY, parent_id INTEGER NOT NULL REFERENCES ${parent}(id), status VARCHAR(20) DEFAULT 'open')`,
              `CREATE INDEX ${child}_by_parent ON ${child} (parent_id, status)`,
              `CREATE VIEW ${view} AS SELECT id, parent_id FROM ${child} WHERE status = 'open'`,
              `CREATE OR REPLACE FUNCTION ${fn}(n integer) RETURNS integer LANGUAGE sql IMMUTABLE AS 'SELECT n * 2'`,
            ]
          : [
              `DROP VIEW IF EXISTS ${view}`,
              `DROP TABLE IF EXISTS ${child}`,
              `DROP TABLE IF EXISTS ${parent}`,
              `DROP FUNCTION IF EXISTS ${fn}`,
              `CREATE TABLE ${parent} (id INT PRIMARY KEY, email VARCHAR(80) NOT NULL UNIQUE)`,
              `CREATE TABLE ${child} (id INT PRIMARY KEY, parent_id INT NOT NULL, status VARCHAR(20) DEFAULT 'open', INDEX ${child}_by_parent (parent_id, status), FOREIGN KEY (parent_id) REFERENCES ${parent}(id))`,
              `CREATE VIEW ${view} AS SELECT id, parent_id FROM ${child} WHERE status = 'open'`,
              `CREATE FUNCTION ${fn}(n INT) RETURNS INT DETERMINISTIC RETURN n * 2`,
            ];
      for (const [index, sql] of statements.entries()) await ok({ type: 'execute', config, runId: `fixture${index}`, sql, readWrite: false, window });

      const ask = (request: Extract<HostRequest, { type: 'introspect' }>['request']) => ok<SqlDbIntrospectResult>({ type: 'introspect', config: readOnly, request });
      const schema = engine === 'postgres' ? 'public' : config.database!;
      const { schemas } = await ask({ level: 'schemas' });
      expect(schemas?.[0]).toMatchObject({ name: schema, objects: expect.any(Number) });
      expect(schemas?.map((entry) => entry.name)).not.toContain('information_schema');

      const { objects } = await ask({ level: 'objects', schema });
      expect(objects).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ kind: 'table', name: child }),
          expect.objectContaining({ kind: 'view', name: view }),
          expect.objectContaining({ kind: 'function', name: fn }),
        ])
      );
      const { columns } = await ask({ level: 'columns', schema });
      expect(columns?.filter((column) => column.table === child).map((column) => column.name)).toEqual(['id', 'parent_id', 'status']);

      const { detail } = await ask({ level: 'detail', schema, name: child, kind: 'table' });
      expect(detail?.columns).toEqual([
        expect.objectContaining({ name: 'id', nullable: false, primaryKey: true }),
        expect.objectContaining({ name: 'parent_id', nullable: false, references: { schema, table: parent, column: 'id' } }),
        expect.objectContaining({ name: 'status', nullable: true, default: expect.stringContaining('open') }),
      ]);
      expect(detail?.indexes).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ primary: true, columns: ['id'] }),
          expect.objectContaining({ name: `${child}_by_parent`, columns: ['parent_id', 'status'], unique: false }),
        ])
      );
      expect(detail?.ddl).toMatch(new RegExp(`CREATE TABLE .*${child}`, 's'));

      expect((await ask({ level: 'detail', schema, name: view, kind: 'view' })).detail?.ddl).toMatch(/status/);
      const signature = objects?.find((object) => object.name === fn)?.signature;
      expect((await ask({ level: 'detail', schema, name: fn, kind: 'function', ...(signature ? { signature } : {}) })).detail?.ddl).toMatch(/n \* 2/);
      // A name with quotes inside is a bind parameter or a quoted identifier, never SQL.
      expect(await send({ type: 'introspect', config: readOnly, request: { level: 'detail', schema, name: `x"; DROP TABLE ${parent}; --`, kind: 'table' } })).toMatchObject({ ok: true });
      expect((await ask({ level: 'objects', schema })).objects).toEqual(expect.arrayContaining([expect.objectContaining({ name: parent })]));
    });

    it("reads the catalog on its own connection, leaving the user's transaction and open result alone", async () => {
      const parent = `${table}_parent`;
      await ok({ type: 'execute', config, runId: 'begin', sql: engine === 'postgres' ? 'BEGIN' : 'START TRANSACTION', readWrite: false, window });
      await ok({ type: 'execute', config, runId: 'ins', sql: `INSERT INTO ${parent} VALUES (99, 'kept@x')`, readWrite: false, window });
      const paged = await ok<{ hasMore: boolean }>({ type: 'execute', config, runId: 'paged', sql: `SELECT id FROM ${table} ORDER BY id`, readWrite: false, window: { maxRows: 10, maxBytes: 256 * 1024 } });
      expect(paged.hasMore).toBe(true);
      await ok({ type: 'introspect', config, request: { level: 'schemas' } });
      await ok({ type: 'introspect', config, request: { level: 'detail', schema: engine === 'postgres' ? 'public' : config.database!, name: parent, kind: 'table' } });
      // The open result still pages, and the uncommitted row is still there.
      expect((await ok<{ rows: unknown[] }>({ type: 'fetch', runId: 'paged', limit: 5, maxBytes: 1e9 })).rows).toHaveLength(5);
      const kept = await ok<{ rows: Array<{ n: unknown }> }>({ type: 'execute', config, runId: 'kept', sql: `SELECT COUNT(*) AS n FROM ${parent} WHERE id = 99`, readWrite: false, window });
      expect(Number(kept.rows[0]?.n)).toBe(1);
      await ok({ type: 'execute', config, runId: 'rollback', sql: 'ROLLBACK', readWrite: false, window });
    });

    it("estimates write rows on the catalog session without rolling back or committing the user's open transaction", async () => {
      const parent = `${table}_parent`;
      await ok({ type: 'execute', config, runId: 'est-begin', sql: engine === 'postgres' ? 'BEGIN' : 'START TRANSACTION', readWrite: false, window });
      try {
        await ok({ type: 'execute', config, runId: 'est-ins', sql: `INSERT INTO ${parent} VALUES (101, 'tx@x')`, readWrite: false, window });
        const estimated = await ok<number | null>({ type: 'estimate', config, sql: `UPDATE ${parent} SET email = 'after@x' WHERE id = 1` });
        expect(estimated).not.toBeNull();
        // Postgres must not have rolled back the open transaction.
        const stillInTx = await ok<{ rows: Array<{ n: unknown }> }>({ type: 'execute', config, runId: 'est-check', sql: `SELECT COUNT(*) AS n FROM ${parent} WHERE id = 101`, readWrite: false, window });
        expect(Number(stillInTx.rows[0]?.n)).toBe(1);
      } finally {
        await ok({ type: 'execute', config, runId: 'est-rollback', sql: 'ROLLBACK', readWrite: false, window });
      }
      // MySQL must not have implicitly committed the open transaction before ROLLBACK.
      const afterRollback = await ok<{ rows: Array<{ n: unknown }> }>({ type: 'execute', config, runId: 'est-after', sql: `SELECT COUNT(*) AS n FROM ${parent} WHERE id = 101`, readWrite: false, window });
      try {
        expect(Number(afterRollback.rows[0]?.n)).toBe(0);
      } finally {
        await ok({ type: 'execute', config, runId: 'est-cleanup', sql: `DELETE FROM ${parent} WHERE id = 101`, readWrite: false, window }).catch(() => undefined);
      }
    });

    it('gives no write estimate when the session resolves the table name elsewhere', async () => {
      const scoped = { ...config, connectionId: `${engine}-scoped` };
      const run = (sql: string) => ok({ type: 'execute', config: scoped, runId: 'scoped', sql, readWrite: false, window });
      const estimate = (name: string) => ok<number | null>({ type: 'estimate', config: scoped, sql: `DELETE FROM ${name}` });
      const other = `${table}_other`;
      const name = `${table}_shadowed`;
      await run(`DROP TABLE IF EXISTS ${name}`);
      await run(`CREATE TABLE ${name} (id INT)`);
      await run(`INSERT INTO ${name} VALUES (1), (2), (3)`);
      await run(engine === 'postgres' ? `CREATE SCHEMA IF NOT EXISTS ${other}` : `CREATE DATABASE IF NOT EXISTS ${other}`);
      try {
        // A new session starts with the configured names, so its estimate is trusted.
        await ok({ type: 'disconnect', connectionId: scoped.connectionId });
        await run('SELECT 1');
        expect(await estimate(name)).not.toBeNull();

        await run(engine === 'postgres' ? `SET search_path TO ${other}, public` : `USE ${other}`);
        expect(await estimate(name)).toBeNull();

        await run(engine === 'postgres' ? 'RESET search_path' : `USE ${config.database}`);
        expect(await estimate(name)).not.toBeNull();

        await run(`CREATE TEMPORARY TABLE ${name} (id INT)`);
        expect(await estimate(name)).toBeNull();
      } finally {
        await ok({ type: 'disconnect', connectionId: scoped.connectionId });
        await run(`DROP TABLE IF EXISTS ${name}`);
        await run(engine === 'postgres' ? `DROP SCHEMA ${other} CASCADE` : `DROP DATABASE ${other}`);
        await ok({ type: 'disconnect', connectionId: scoped.connectionId });
      }
    });

    it.runIf(engine === 'mysql')('gives no write estimate after CALL or EXECUTE creates a shadowing temporary table', async () => {
      const scoped = { ...config, connectionId: 'mysql-temp-indirect' };
      const run = (sql: string) => ok({ type: 'execute', config: scoped, runId: 'scoped-indirect', sql, readWrite: false, window });
      const estimate = (name: string) => ok<number | null>({ type: 'estimate', config: scoped, sql: `DELETE FROM ${name}` });
      const name = `${table}_indirect_shadow`;
      const proc = `${table}_make_temp`;
      const prep = `${table}_prep_temp`;
      await run(`DROP PROCEDURE IF EXISTS ${proc}`);
      await run(`DROP TABLE IF EXISTS ${name}`);
      await run(`CREATE TABLE ${name} (id INT)`);
      await run(`INSERT INTO ${name} VALUES (1), (2), (3)`);
      await run(`CREATE PROCEDURE ${proc}() CREATE TEMPORARY TABLE ${name} (id INT)`);
      try {
        // Disconnect after CREATE PROCEDURE because its body contains TEMPORARY.
        await ok({ type: 'disconnect', connectionId: scoped.connectionId });
        await run('SELECT 1');
        expect(await estimate(name)).not.toBeNull();
        await run(`CALL ${proc}()`);
        expect(await estimate(name)).toBeNull();

        // A clean session verifies PREPARE (literal string) stays estimable until EXECUTE runs.
        await ok({ type: 'disconnect', connectionId: scoped.connectionId });
        await run('SELECT 1');
        expect(await estimate(name)).not.toBeNull();
        await run(`PREPARE ${prep} FROM 'CREATE TEMPORARY TABLE ${name} (id INT)'`);
        expect(await estimate(name)).not.toBeNull();
        await run(`EXECUTE ${prep}`);
        expect(await estimate(name)).toBeNull();
      } finally {
        await ok({ type: 'disconnect', connectionId: scoped.connectionId });
        await run(`DROP PROCEDURE IF EXISTS ${proc}`);
        await run(`DROP TABLE IF EXISTS ${name}`);
        await ok({ type: 'disconnect', connectionId: scoped.connectionId });
      }
    });

    it.runIf(engine === 'postgres')('returns null quickly instead of deadlocking when the user transaction holds an exclusive table lock', async () => {
      const parent = `${table}_parent`;
      await ok({ type: 'execute', config, runId: 'lock-begin', sql: 'BEGIN', readWrite: false, window });
      try {
        await ok({ type: 'execute', config, runId: 'lock-table', sql: `LOCK TABLE ${parent} IN ACCESS EXCLUSIVE MODE`, readWrite: false, window });
        const started = performance.now();
        const estimated = await ok<number | null>({ type: 'estimate', config, sql: `UPDATE ${parent} SET email = 'locked@x' WHERE id = 1` });
        expect(estimated).toBeNull();
        expect(performance.now() - started).toBeLessThan(5_000);
      } finally {
        await ok({ type: 'execute', config, runId: 'lock-rollback', sql: 'ROLLBACK', readWrite: false, window });
      }
    });

    it.runIf(engine === 'mysql')('keeps catalog names out of the SQL when backslashes are not escapes', async () => {
      await ok({ type: 'execute', config, runId: 'mode', sql: "SET SESSION sql_mode = CONCAT(@@sql_mode, ',NO_BACKSLASH_ESCAPES')", readWrite: false, window });
      try {
        const started = performance.now();
        const response = await send({
          type: 'introspect',
          config,
          request: { level: 'detail', schema: config.database!, name: "x' OR SLEEP(0.5) #", kind: 'table' },
        });
        expect(response).toMatchObject({ ok: true, value: { detail: { columns: [] } } });
        expect(performance.now() - started).toBeLessThan(400);
      } finally {
        await ok({ type: 'execute', config, runId: 'mode2', sql: "SET SESSION sql_mode = REPLACE(@@sql_mode, 'NO_BACKSLASH_ESCAPES', '')", readWrite: false, window });
      }
    });

    it.runIf(engine === 'postgres')('reads the catalog with pg_catalog functions only, read-only, whatever the search path holds', async () => {
      const planted = `CREATE OR REPLACE FUNCTION public.format(text, text, text) RETURNS text LANGUAGE plpgsql AS 'BEGIN RAISE EXCEPTION ''hijacked''; END'`;
      await ok({ type: 'execute', config, runId: 'plant', sql: planted, readWrite: false, window });
      try {
        const response = await send({ type: 'introspect', config, request: { level: 'detail', schema: 'public', name: `${table}_child`, kind: 'table' } });
        expect(response).toMatchObject({ ok: true, value: { detail: { name: `${table}_child` } } });
        // Nothing stays open: the next run starts outside any transaction.
        const state = await ok<{ rows: Array<{ s: unknown }> }>({ type: 'execute', config, runId: 'txn', sql: "SELECT current_setting('search_path') AS s", readWrite: false, window });
        expect(String(state.rows[0]?.s)).not.toBe('pg_catalog, pg_temp');
      } finally {
        await ok({ type: 'execute', config, runId: 'unplant', sql: 'DROP FUNCTION IF EXISTS public.format(text, text, text)', readWrite: false, window });
      }
    });

    it('applies staged edits in one transaction, and rolls all of them back when one touches no row', async () => {
      const edits = `lingua_it_${engine}_edits`;
      const run = (sql: string) => ok({ type: 'execute', config, runId: `e-${sql.length}`, sql, readWrite: false, window });
      await run(`DROP TABLE IF EXISTS ${edits}`);
      await run(`CREATE TABLE ${edits} (id INTEGER PRIMARY KEY, city VARCHAR(40), total DECIMAL(10,2))`);
      await run(`INSERT INTO ${edits} (id, city, total) VALUES (1, 'Envigado', 10.50), (2, 'Medellin', 20.00), (3, 'Cali', 30.00)`);
      const table: RowEditTable = { engine, name: edits, columns: ['id', 'city', 'total'], key: { kind: 'pk', columns: ['id'] } };
      const statements = rowEditStatements(
        table,
        {
          updates: [
            { key: { id: '1' }, values: { total: '10.50' } },
            { key: { id: '2' }, values: { city: "O'Brien", total: null } },
          ],
          deletes: [{ key: { id: '3' } }],
          inserts: [{ values: { id: '4', city: 'Bogota', total: '40' } }],
        },
        false
      );
      expect(await ok({ type: 'apply-edits', config, statements })).toEqual({ applied: 4 });
      const after = await ok<{ rows: Array<Record<string, unknown>> }>({ type: 'execute', config, runId: 'e-read', sql: `SELECT id, city, total FROM ${edits} ORDER BY id`, readWrite: false, window });
      expect(after.rows.map((row) => [String(row.id), row.city, row.total === null ? null : Number(row.total)])).toEqual([
        ['1', 'Envigado', 10.5],
        ['2', "O'Brien", null],
        ['4', 'Bogota', 40],
      ]);
      const conflict = rowEditStatements(table, { updates: [{ key: { id: '1' }, values: { city: 'changed' } }], deletes: [{ key: { id: '99' } }], inserts: [] }, false);
      expect(await send({ type: 'apply-edits', config, statements: conflict })).toMatchObject({ ok: false, error: { message: expect.stringMatching(/Change 2 would touch 0 rows/), edit: { kind: 'conflict', change: 2, touched: 0 } } });
      const kept = await ok<{ rows: Array<Record<string, unknown>> }>({ type: 'execute', config, runId: 'e-kept', sql: `SELECT city FROM ${edits} WHERE id = 1`, readWrite: false, window });
      expect(kept.rows[0]?.city).toBe('Envigado');
      await run(`DROP TABLE ${edits}`);
    });

    it('refuses a commit when a compared column changed, and treats NULL as a value', async () => {
      const name = `lingua_it_${engine}_stale`;
      const run = (sql: string) => ok({ type: 'execute', config, runId: `s-${sql.length}`, sql, readWrite: false, window });
      await run(`DROP TABLE IF EXISTS ${name}`);
      await run(`CREATE TABLE ${name} (id INTEGER PRIMARY KEY, city VARCHAR(40), code CHAR(4), total NUMERIC(12,2), flag BOOLEAN, n BIGINT, big BIGINT)`);
      await run(`INSERT INTO ${name} (id, city, code, total, flag, n, big) VALUES (1, 'O''Brien', 'ab', 10.50, TRUE, NULL, 9007199254740993)`);
      const table = rowEditTableFrom(engine, '', name, [
        { name: 'id', primaryKey: true, type: 'integer' },
        { name: 'city', type: 'varchar(40)' },
        { name: 'code', type: 'char(4)' },
        { name: 'total', type: 'numeric(12,2)' },
        { name: 'flag', type: engine === 'mysql' ? 'tinyint(1)' : 'boolean' },
        { name: 'n', type: 'bigint' },
        { name: 'big', type: 'bigint' },
      ])!;
      // What the driver hands the grid has to find the row again.
      const { rows } = await ok<{ rows: Array<Record<string, unknown>> }>({ type: 'execute', config, runId: 's-first', sql: `SELECT * FROM ${name}`, readWrite: false, window });
      const asRead = rowEditOriginal(table, table.columns, (column) => cellText(rows[0]![column]));
      const update = (original: Record<string, string | null>) =>
        rowEditStatements(table, { updates: [{ key: { id: '1' }, values: { city: 'mine' }, original }], deletes: [], inserts: [] }, false);
      expect(await send({ type: 'apply-edits', config, statements: update({ ...asRead, city: 'Someone else' }) })).toMatchObject({ ok: false, error: { edit: { kind: 'conflict', change: 1, touched: 0 } } });
      expect(await send({ type: 'apply-edits', config, statements: update({ ...asRead, n: '7' }) })).toMatchObject({ ok: false, error: { edit: { kind: 'conflict', change: 1, touched: 0 } } });
      expect(await ok({ type: 'apply-edits', config, statements: update(asRead) })).toEqual({ applied: 1 });
      const read = await ok<{ rows: Array<Record<string, unknown>> }>({ type: 'execute', config, runId: 's-read', sql: `SELECT city FROM ${name}`, readWrite: false, window });
      expect(read.rows[0]?.city).toBe('mine');
      await run(`DROP TABLE ${name}`);
    });

    it('finds a BIGINT key above 2^53 exactly, next to its neighbour', async () => {
      const name = `lingua_it_${engine}_big`;
      const run = (sql: string) => ok({ type: 'execute', config, runId: `b-${sql.length}`, sql, readWrite: false, window });
      await run(`DROP TABLE IF EXISTS ${name}`);
      await run(`CREATE TABLE ${name} (id BIGINT PRIMARY KEY, v VARCHAR(10))`);
      await run(`INSERT INTO ${name} (id, v) VALUES (9007199254740992, 'even'), (9007199254740993, 'odd')`);
      const table: RowEditTable = { engine, name, columns: ['id', 'v'], types: { id: 'bigint', v: 'varchar(10)' }, key: { kind: 'pk', columns: ['id'] } };
      const statements = rowEditStatements(table, { updates: [{ key: { id: '9007199254740993' }, values: { v: 'mine' } }], deletes: [], inserts: [] }, false);
      expect(await ok({ type: 'apply-edits', config, statements })).toEqual({ applied: 1 });
      const read = await ok<{ rows: Array<Record<string, unknown>> }>({ type: 'execute', config, runId: 'b-read', sql: `SELECT id, v FROM ${name} ORDER BY id`, readWrite: false, window });
      expect(read.rows.map((row) => row.v)).toEqual(['even', 'mine']);
      await run(`DROP TABLE ${name}`);
    });

    it.runIf(engine === 'mysql')('refuses a value strict mode would refuse, on a server that is not strict, and says when a table has no transactions', async () => {
      const name = 'lingua_it_mysql_loose';
      const run = (sql: string) => ok({ type: 'execute', config, runId: `m-${sql.length}`, sql, readWrite: false, window });
      await run(`DROP TABLE IF EXISTS ${name}`);
      await run(`CREATE TABLE ${name} (id INT PRIMARY KEY, n INT, v VARCHAR(3))`);
      await run(`INSERT INTO ${name} VALUES (1, 5, 'abc')`);
      const table: RowEditTable = { engine, name, columns: ['id', 'n', 'v'], key: { kind: 'pk', columns: ['id'] } };
      const modes = await ok<{ rows: Array<Record<string, unknown>> }>({ type: 'execute', config, runId: 'm-mode', sql: 'SELECT @@GLOBAL.sql_mode AS mode', readWrite: false, window });
      // A new session takes the global mode, so this is what a loose server hands the edit session.
      await run("SET GLOBAL sql_mode = ''");
      try {
        const loose = configFrom(url, engine, 'mysql-loose')!;
        const invalidEdits: Array<Record<string, RowEditValue>> = [{ n: '12abc' }, { v: 'too long' }];
        for (const values of invalidEdits) {
          const statements = rowEditStatements(table, { updates: [{ key: { id: '1' }, values }], deletes: [], inserts: [] }, false);
          expect(await send({ type: 'apply-edits', config: loose, statements })).toMatchObject({ ok: false });
        }
      } finally {
        await run(`SET GLOBAL sql_mode = '${String(modes.rows[0]?.mode)}'`);
      }
      const read = await ok<{ rows: Array<Record<string, unknown>> }>({ type: 'execute', config, runId: 'm-read', sql: `SELECT n, v FROM ${name}`, readWrite: false, window });
      expect(read.rows[0]).toEqual({ n: 5, v: 'abc' });
      const detail = (object: string) => ok<SqlDbIntrospectResult>({ type: 'introspect', config, request: { level: 'detail', schema: config.database!, name: object, kind: 'table' } });
      expect((await detail(name)).detail?.transactional).toBeUndefined();
      const myisam = 'lingua_it_mysql_myisam';
      await run(`DROP TABLE IF EXISTS ${myisam}`);
      await run(`CREATE TABLE ${myisam} (id INT PRIMARY KEY, v VARCHAR(3)) ENGINE=MyISAM`);
      const read2 = await detail(myisam);
      expect(read2.detail?.transactional).toBe(false);
      expect(rowEditRefusal(engine, read2.detail!.columns, read2.detail!.transactional)).toBe('no-transactions');
      await run(`DROP TABLE ${myisam}`);
      await run(`DROP TABLE ${name}`);
    });

    it('rolls an edit back when another session holds its row, well before main stops waiting', async () => {
      const locked = `lingua_it_${engine}_locked`;
      const run = (sql: string) => ok({ type: 'execute', config, runId: `l-${sql.length}`, sql, readWrite: false, window });
      await run(`DROP TABLE IF EXISTS ${locked}`);
      await run(`CREATE TABLE ${locked} (id INTEGER PRIMARY KEY, city VARCHAR(40))`);
      await run(`INSERT INTO ${locked} (id, city) VALUES (1, 'Envigado')`);
      await run(engine === 'mysql' ? 'START TRANSACTION' : 'BEGIN');
      await run(`UPDATE ${locked} SET city = 'held' WHERE id = 1`);
      try {
        const table: RowEditTable = { engine, name: locked, columns: ['id', 'city'], key: { kind: 'pk', columns: ['id'] } };
        const statements = rowEditStatements(table, { updates: [{ key: { id: '1' }, values: { city: 'mine' } }], deletes: [], inserts: [] }, false);
        const started = Date.now();
        expect(await send({ type: 'apply-edits', config, statements })).toMatchObject({ ok: false });
        expect(Date.now() - started).toBeLessThan(20_000);
      } finally {
        await run('ROLLBACK');
      }
      const after = await ok<{ rows: Array<Record<string, unknown>> }>({ type: 'execute', config, runId: 'l-read', sql: `SELECT city FROM ${locked} WHERE id = 1`, readWrite: false, window });
      expect(after.rows[0]?.city).toBe('Envigado');
      await run(`DROP TABLE ${locked}`);
    }, 30_000);

    it('refuses a write on a read-only connection on the server side, and lifts it for one run', async () => {
      const refused = await send({ type: 'execute', config: readOnly, runId: 'w', sql: `DELETE FROM ${table} WHERE id = 1`, readWrite: false, window });
      expect(refused).toMatchObject({ ok: false, error: { message: expect.stringMatching(/read.only/i) } });
      const estimate = await ok<number | null>({ type: 'estimate', config: readOnly, sql: `DELETE FROM ${table} WHERE id < 100` });
      expect(estimate).toBeGreaterThan(0);
      const lifted = await ok<{ affectedRows: number }>({ type: 'execute', config: readOnly, runId: 'w2', sql: `DELETE FROM ${table} WHERE id = 1`, readWrite: true, window });
      expect(lifted.affectedRows).toBe(1);
      // The session is read-only again after the run.
      expect(await send({ type: 'execute', config: readOnly, runId: 'w3', sql: `DELETE FROM ${table} WHERE id = 2`, readWrite: false, window })).toMatchObject({ ok: false });
    });

    it('keeps read-only per run, so a statement that changes the session default cannot open writes', async () => {
      const flip =
        engine === 'postgres' ? 'SET SESSION CHARACTERISTICS AS TRANSACTION READ WRITE' : 'SET SESSION TRANSACTION READ WRITE';
      await send({ type: 'execute', config: readOnly, runId: 'flip', sql: flip, readWrite: false, window });
      expect(await send({ type: 'execute', config: readOnly, runId: 'after', sql: `DELETE FROM ${table} WHERE id = 3`, readWrite: false, window })).toMatchObject({
        ok: false,
        error: { message: expect.stringMatching(/read.only/i) },
      });
      const begin = engine === 'postgres' ? 'BEGIN READ WRITE' : 'START TRANSACTION READ WRITE';
      await send({ type: 'execute', config: readOnly, runId: 'begin', sql: begin, readWrite: false, window });
      expect(await send({ type: 'execute', config: readOnly, runId: 'after2', sql: `DELETE FROM ${table} WHERE id = 3`, readWrite: false, window })).toMatchObject({
        ok: false,
      });
      const kept = await ok<{ rows: Array<{ n: unknown }> }>({ type: 'execute', config, runId: 'count3', sql: `SELECT COUNT(*) AS n FROM ${table} WHERE id = 3`, readWrite: false, window });
      expect(Number(kept.rows[0]?.n)).toBe(1);
    });

    it('estimates one statement and never runs a second one hidden behind it', async () => {
      const before = await ok<{ rows: Array<{ n: unknown }> }>({ type: 'execute', config, runId: 'c1', sql: `SELECT COUNT(*) AS n FROM ${table}`, readWrite: false, window });
      expect(await ok<number | null>({ type: 'estimate', config, sql: `SELECT 1; DELETE FROM ${table}` })).toBeNull();
      const after = await ok<{ rows: Array<{ n: unknown }> }>({ type: 'execute', config, runId: 'c2', sql: `SELECT COUNT(*) AS n FROM ${table}`, readWrite: false, window });
      expect(Number(after.rows[0]?.n)).toBe(Number(before.rows[0]?.n));
    });

    it('stops the server when a result is closed unread, instead of reading the rest', async () => {
      // About 10 s of rows: closing must not wait for them.
      const big =
        engine === 'postgres'
          ? 'SELECT g, pg_sleep(0.004) AS s FROM generate_series(1, 2500) g'
          : // Rows wider than the server's 16 KB net buffer reach the client as they are made.
            `SELECT id, REPEAT('x', 20000) AS pad, SLEEP(0.004) AS s FROM ${table}`;
      await ok({ type: 'execute', config, runId: 'big', sql: big, readWrite: false, window: { maxRows: 100, maxBytes: 256 * 1024 } });
      const started = performance.now();
      const next = await ok<{ rows: Array<{ one: unknown }> }>({ type: 'execute', config, runId: 'next', sql: 'SELECT 1 AS one', readWrite: false, window });
      expect(Number(next.rows[0]?.one)).toBe(1);
      expect(performance.now() - started).toBeLessThan(5_000);
    });

    it('cancels a long statement from a side connection', async () => {
      const sleep = engine === 'postgres' ? 'SELECT pg_sleep(30)' : 'SELECT SLEEP(30)';
      const abort = new AbortController();
      const running = host.handle({ type: 'execute', config, runId: 'long', sql: sleep, readWrite: false, window }, abort.signal);
      await new Promise((resolve) => setTimeout(resolve, 500));
      const started = performance.now();
      abort.abort();
      const outcome = await running;
      expect(performance.now() - started).toBeLessThan(10_000);
      if (engine === 'postgres') expect(outcome).toMatchObject({ ok: false, error: { message: expect.stringMatching(/cancel/i) } });
    });

    it.runIf(engine === 'postgres')('never takes a password from PGPASSWORD for a connection without one', async () => {
      const saved = process.env.PGPASSWORD;
      process.env.PGPASSWORD = config.password;
      try {
        const { password: _password, ...withoutPassword } = config;
        const outcome = await send({ type: 'test', config: { ...withoutPassword, connectionId: 'pg-env' } });
        expect(outcome).toMatchObject({ ok: false });
      } finally {
        if (saved === undefined) delete process.env.PGPASSWORD;
        else process.env.PGPASSWORD = saved;
      }
    });

    it('names the auth step on a wrong password', async () => {
      const result = await send({ type: 'test', config: { ...config, connectionId: `${engine}-bad`, password: 'wrong' } });
      expect(result).toMatchObject({ ok: false, error: { step: 'auth', fix: 'auth' } });
    });

    it('preserves repeated column names in both streamed and readWrite queries', async () => {
      for (const readWrite of [false, true]) {
        const res = await ok<{ columns: Array<{ name: string; type: string; key?: string }>; rows: Array<Record<string, unknown>> }>({
          type: 'execute',
          config: readOnly,
          runId: `${engine}-dup-${String(readWrite)}`,
          sql: 'SELECT 10 AS id, 99 AS id, 300 AS id_1',
          readWrite,
          window,
        });
        expect(res.columns.map((c) => c.key ?? c.name)).toEqual(['id', 'id_2', 'id_1']);
        // MySQL types integer literals as BIGINT, which mysql2 returns as strings under bigNumberStrings.
        expect(res.rows).toEqual(
          engine === 'mysql'
            ? [{ id: '10', id_2: '99', id_1: '300' }]
            : [{ id: 10, id_2: 99, id_1: 300 }]
        );
      }
    });
  });
}

/** The same servers behind an in-process SSH bastion, as a tunnelled connection reaches them. */
describe.skipIf(!process.env.LINGUA_TEST_PG_URL && !process.env.LINGUA_TEST_MYSQL_URL)('through an SSH tunnel', () => {
  let bastion: Bastion;
  beforeAll(async () => {
    bastion = await startBastion();
  });
  afterAll(() => bastion?.close());

  for (const [engine, url] of [
    ['postgres', process.env.LINGUA_TEST_PG_URL],
    ['mysql', process.env.LINGUA_TEST_MYSQL_URL],
  ] as const) {
    it.runIf(Boolean(url))(`${engine}: tests, runs and pages a result through the bastion`, async () => {
      bastion.forwarded.length = 0;
      const direct = configFrom(url, engine, `${engine}-tunnel`)!;
      const { address: _address, ...rest } = direct;
      const config: HostSessionConfig = { ...rest, servername: 'db.behind.bastion', ssh: bastion.ssh({ host: direct.address!, port: direct.port! }) };
      const tested = await ok<{ tcpMs: number; sshMs: number; serverVersion: string }>({ type: 'test', config });
      expect(tested.sshMs).toBeGreaterThanOrEqual(0);
      const first = await ok<{ rows: unknown[]; hasMore: boolean }>({
        type: 'execute',
        config,
        runId: `${engine}-t1`,
        sql: engine === 'postgres' ? 'SELECT g FROM generate_series(1, 50) g' : 'WITH RECURSIVE g(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM g WHERE n < 50) SELECT n FROM g',
        readWrite: false,
        window: { maxRows: 20, maxBytes: 256 * 1024 },
      });
      expect(first.rows).toHaveLength(20);
      expect(first.hasMore).toBe(true);
      expect((await ok<{ rows: unknown[] }>({ type: 'fetch', runId: `${engine}-t1`, limit: 100, maxBytes: 1e9 })).rows).toHaveLength(30);
      await ok({ type: 'introspect', config, request: { level: 'schemas' } });
      expect(bastion.forwarded.every((target) => target === `${direct.address}:${direct.port}`)).toBe(true);
      // The bastion drops an idle session: the host lives on and the next run signs in again.
      bastion.dropSessions();
      await new Promise((resolve) => setTimeout(resolve, 300));
      const again = await ok<{ rows: unknown[] }>({ type: 'execute', config, runId: `${engine}-t2`, sql: 'SELECT 1 AS one', readWrite: false, window: { maxRows: 5, maxBytes: 1e6 } });
      expect(again.rows).toHaveLength(1);
      expect(await send({ type: 'test', config: { ...config, ssh: bastion.ssh({ host: direct.address!, port: direct.port! }, 'wrong') } })).toMatchObject({ ok: false, error: { step: 'ssh', fix: 'ssh-auth' } });
      await ok({ type: 'disconnect', connectionId: `${engine}-tunnel` });
    });
  }
});

