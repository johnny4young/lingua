import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DuckDBInstance } from '@duckdb/node-api';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { withReplies } from '../../__fixtures__/hostReply';
import { createDuckdbDriver } from '../../../src/main/sqlHost/duckdb';
import { createSqlHost } from '../../../src/main/sqlHost/host';
import type { DriverFactory } from '../../../src/main/sqlHost/driver';
import type { HostRequest, HostSessionConfig } from '../../../src/main/sqlHost/protocol';
import type { StringDataReader } from '../../../src/main/sqlLocal/cells';
import * as stringReaderModule from '../../../src/main/sqlLocal/stringReader';
import type { SqlDbIntrospectResult } from '../../../src/shared/sqlDb';
import { rowEditStatements, type RowEditTable } from '../../../src/shared/sqlRowEdits';
import { MAX_RESULT_PREVIEW_BYTES } from '../../../src/shared/sqlWorkspace';

const unused: DriverFactory = async () => {
  throw new Error('unused');
};

describe('sqlHost duckdb file driver', () => {
  let root = '';
  let dbPath = '';
  let secretCsv = '';
  const openDuckdb = createDuckdbDriver();
  const host = withReplies(
    createSqlHost({
      postgres: unused,
      mysql: unused,
      sqlite: unused,
      duckdb: openDuckdb,
      sqlserver: unused,
      clickhouse: unused,
      libsql: unused,
      neon: unused,
      d1: unused,
    })
  );

  beforeAll(async () => {
    root = mkdtempSync(path.join(tmpdir(), 'lingua-duckdb-host-test-'));
    dbPath = path.join(root, 'warehouse.duckdb');
    secretCsv = path.join(root, 'outside-secret.csv');
    writeFileSync(secretCsv, 'k,v\ntoken,TOPSECRET\n');

    const seed = await DuckDBInstance.create(dbPath);
    const conn = await seed.connect();
    await conn.run(`
      CREATE SEQUENCE seq_order_id START 10;
      CREATE TABLE orgs (id INTEGER PRIMARY KEY, name VARCHAR NOT NULL DEFAULT 'Acme', slug VARCHAR UNIQUE);
      CREATE TABLE events (id INTEGER PRIMARY KEY, org_id INTEGER NOT NULL REFERENCES orgs(id), amount DECIMAL(10,2));
      CREATE INDEX idx_events_org ON events(org_id);
      CREATE VIEW v_events AS SELECT e.id, o.name AS org_name, e.amount FROM events e JOIN orgs o ON o.id = e.org_id;
      INSERT INTO orgs VALUES (1, 'Acme', 'acme'), (2, 'Globex', 'globex');
      INSERT INTO events SELECT i, CASE WHEN i % 2 = 0 THEN 1 ELSE 2 END, (i * 1.5)::DECIMAL(10,2) FROM range(1, 1501) t(i);
    `);
    conn.closeSync();
    seed.closeSync();
  });

  afterAll(async () => {
    await host.dispose();
    if (root) rmSync(root, { recursive: true, force: true });
  });

  const window = { maxRows: 500, maxBytes: 256 * 1024 };
  const rwConfig = (): HostSessionConfig => ({
    connectionId: 'ddb-rw',
    engine: 'duckdb',
    path: dbPath,
    readOnly: false,
  });
  const roConfig = (): HostSessionConfig => ({
    connectionId: 'ddb-ro',
    engine: 'duckdb',
    path: dbPath,
    readOnly: true,
  });

  async function ok<T>(req: HostRequest): Promise<T> {
    const res = await host.handle(req);
    if (!res.ok) throw new Error(res.error.message);
    return res.value as T;
  }

  it('tests an existing .duckdb file and reports file-missing when absent', async () => {
    const tested = await ok<{ connectMs: number; serverVersion: string }>({ type: 'test', config: roConfig() });
    expect(tested.connectMs).toBeGreaterThanOrEqual(0);
    expect(tested.serverVersion).toMatch(/^DuckDB \d+\.\d+/);

    const missing = await host.handle({
      type: 'test',
      config: { connectionId: 'ddb-missing', engine: 'duckdb', path: path.join(root, 'nope.duckdb'), readOnly: true },
    });
    expect(missing).toMatchObject({ ok: false, error: { step: 'file', fix: 'file-missing' } });
  });

  it('streams paged results and shares committed MVCC state with catalog introspection and row edits', async () => {
    const first = await ok<{ columns: Array<{ name: string; type: string }>; rows: Array<Record<string, unknown>>; hasMore: boolean }>({
      type: 'execute',
      config: rwConfig(),
      runId: 'r1',
      sql: 'SELECT id, org_id, amount FROM events ORDER BY id',
      readWrite: false,
      window,
    });
    expect(first.rows).toHaveLength(500);
    expect(first.hasMore).toBe(true);
    expect(first.rows[0]).toEqual({ id: 1, org_id: 2, amount: '1.50' });

    const second = await ok<{ rows: unknown[]; done: boolean }>({ type: 'fetch', runId: 'r1', limit: 2000, maxBytes: 4 * 1024 * 1024 });
    expect(second.rows).toHaveLength(1000);
    expect(second.done).toBe(true);

    // Create a new table on the main connection and confirm #catalog sees it immediately on the shared DuckDBInstance.
    await ok({
      type: 'execute',
      config: rwConfig(),
      runId: 'r-ddl',
      sql: 'CREATE TABLE live_notes (id INTEGER PRIMARY KEY, body VARCHAR)',
      readWrite: false,
      window,
    });

    const schemas = await ok<SqlDbIntrospectResult>({ type: 'introspect', config: rwConfig(), request: { level: 'schemas' } });
    expect(schemas.schemas?.[0]).toMatchObject({ name: 'main' });

    const objects = await ok<SqlDbIntrospectResult>({ type: 'introspect', config: rwConfig(), request: { level: 'objects', schema: 'main' } });
    expect(objects.objects).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: 'table', name: 'orgs' }),
        expect.objectContaining({ kind: 'table', name: 'events' }),
        expect.objectContaining({ kind: 'table', name: 'live_notes' }),
        expect.objectContaining({ kind: 'view', name: 'v_events' }),
        expect.objectContaining({ kind: 'sequence', name: 'seq_order_id' }),
      ])
    );

    const detail = await ok<SqlDbIntrospectResult>({
      type: 'introspect',
      config: rwConfig(),
      request: { level: 'detail', schema: 'main', name: 'events', kind: 'table' },
    });
    expect(detail.detail?.columns).toEqual([
      expect.objectContaining({ name: 'id', primaryKey: true, nullable: false }),
      expect.objectContaining({ name: 'org_id', nullable: false, references: { schema: 'main', table: 'orgs', column: 'id' } }),
      expect.objectContaining({ name: 'amount', nullable: true }),
    ]);
    expect(detail.detail?.indexes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ primary: true, columns: ['id'] }),
        expect.objectContaining({ name: 'idx_events_org', columns: ['org_id'], unique: false }),
      ])
    );

    // Transactional applyEdits on #edits rolls back on conflict and commits cleanly on exact match.
    const table: RowEditTable = { engine: 'duckdb', name: 'orgs', columns: ['id', 'name', 'slug'], key: { kind: 'pk', columns: ['id'] } };
    const conflict = rowEditStatements(
      table,
      { updates: [{ key: { id: '1' }, values: { name: 'Changed' } }], deletes: [{ key: { id: '999' } }], inserts: [] },
      false
    );
    expect(await host.handle({ type: 'apply-edits', config: rwConfig(), statements: conflict })).toMatchObject({
      ok: false,
      error: { edit: { kind: 'conflict', change: 2, touched: 0 } },
    });

    const validEdits = rowEditStatements(
      table,
      {
        updates: [{ key: { id: '1' }, values: { name: 'Acme Corp' } }],
        deletes: [],
        inserts: [{ values: { id: '3', name: 'Initech', slug: 'initech' } }],
      },
      false
    );
    expect(await ok({ type: 'apply-edits', config: rwConfig(), statements: validEdits })).toEqual({ applied: 2 });

    const orgRows = await ok<{ rows: Array<Record<string, unknown>> }>({
      type: 'execute',
      config: rwConfig(),
      runId: 'r-orgs',
      sql: 'SELECT id, name FROM orgs ORDER BY id',
      readWrite: false,
      window,
    });
    expect(orgRows.rows).toEqual([
      { id: 1, name: 'Acme Corp' },
      { id: 2, name: 'Globex' },
      { id: 3, name: 'Initech' },
    ]);

    await ok({ type: 'disconnect', connectionId: 'ddb-rw' });
  });

  it('enforces read-only mode, supports EXPLAIN row estimation, and lifts read-only for a single confirmed write', async () => {
    const refused = await host.handle({
      type: 'execute',
      config: roConfig(),
      runId: 'ro-write',
      sql: "DELETE FROM orgs WHERE id = 3",
      readWrite: false,
      window,
    });
    expect(refused).toMatchObject({ ok: false, error: { message: expect.stringMatching(/read-only/i) } });

    const estimate = await ok<number | null>({
      type: 'estimate',
      config: roConfig(),
      sql: 'SELECT * FROM events WHERE id <= 50',
    });
    expect(estimate).not.toBeNull();

    // A temporary table can shadow the real one, so the count could be about the wrong table.
    await ok({ type: 'disconnect', connectionId: roConfig().connectionId });
    const temporary = { ...roConfig(), readOnly: false, connectionId: 'ddb-temp' };
    await ok({ type: 'execute', config: temporary, runId: 'temp', sql: 'CREATE TEMP TABLE events AS SELECT 1 AS id', readWrite: false, window });
    expect(await ok({ type: 'estimate', config: temporary, sql: 'SELECT * FROM events WHERE id <= 50' })).toBeNull();
    await ok({ type: 'disconnect', connectionId: 'ddb-temp' });

    const lifted = await ok<{ affectedRows?: number }>({
      type: 'execute',
      config: roConfig(),
      runId: 'ro-lifted',
      sql: 'DELETE FROM orgs WHERE id = 3',
      readWrite: true,
      window,
    });
    expect(lifted.affectedRows).toBe(1);

    // Still read-only on the very next unconfirmed write.
    const refusedAgain = await host.handle({
      type: 'execute',
      config: roConfig(),
      runId: 'ro-write-2',
      sql: 'DELETE FROM orgs WHERE id = 2',
      readWrite: false,
      window,
    });
    expect(refusedAgain).toMatchObject({ ok: false, error: { message: expect.stringMatching(/read-only/i) } });
  });

  it('coordinates sibling read-only sessions across a one-shot readWrite lift without losing pool access', async () => {
    const siblingRo: HostSessionConfig = {
      connectionId: 'ddb-ro-sibling',
      engine: 'duckdb',
      path: dbPath,
      readOnly: true,
    };

    const [siblingRead, liftedInsert] = await Promise.all([
      ok<{ rows: Array<Record<string, unknown>> }>({
        type: 'execute',
        config: siblingRo,
        runId: 'ro-sib-before',
        sql: 'SELECT count(*)::INTEGER AS total FROM events',
        readWrite: false,
        window,
      }),
      ok<{ affectedRows?: number }>({
        type: 'execute',
        config: roConfig(),
        runId: 'ro-sib-lift',
        sql: "INSERT INTO orgs VALUES (4, 'Umbrella', 'umbrella')",
        readWrite: true,
        window,
      }),
    ]);

    expect(siblingRead.rows).toEqual([{ total: 1500 }]);
    expect(liftedInsert.affectedRows).toBe(1);

    const siblingAfter = await ok<{ rows: Array<Record<string, unknown>> }>({
      type: 'execute',
      config: siblingRo,
      runId: 'ro-sib-after',
      sql: 'SELECT id, name FROM orgs WHERE id = 4',
      readWrite: false,
      window,
    });
    expect(siblingAfter.rows).toEqual([{ id: 4, name: 'Umbrella' }]);

    await ok({ type: 'disconnect', connectionId: 'ddb-ro-sibling' });
    await ok({ type: 'disconnect', connectionId: 'ddb-ro' });
  });

  it('locks external file reads, COPY TO outside paths, ATTACH, and INSTALL on .duckdb connections', async () => {
    for (const sql of [
      `SELECT * FROM read_csv_auto('${secretCsv.replaceAll("'", "''")}')`,
      `COPY orgs TO '${path.join(root, 'leak.parquet').replaceAll("'", "''")}'`,
      `ATTACH '${path.join(root, 'other.duckdb').replaceAll("'", "''")}' AS ext`,
      'INSTALL httpfs',
      'SET enable_external_access=true',
    ]) {
      const attempt = await host.handle({
        type: 'execute',
        config: rwConfig(),
        runId: `sec-${sql.slice(0, 8)}`,
        sql,
        readWrite: false,
        window,
      });
      expect(attempt.ok, `expected blocked SQL: ${sql}`).toBe(false);
    }
  });

  it('closes an undrained streaming result cleanly before running another query on the same connection', async () => {
    const paged = await ok<{ rows: Array<Record<string, unknown>>; hasMore: boolean }>({
      type: 'execute',
      config: rwConfig(),
      runId: 'undrained-1',
      sql: 'SELECT id FROM events ORDER BY id',
      readWrite: false,
      window: { maxRows: 100, maxBytes: 256 * 1024 },
    });
    expect(paged.rows).toHaveLength(100);
    expect(paged.hasMore).toBe(true);

    // Estimate on the same connection while a paged stream is open must not fail or close the cursor.
    const est = await ok<number | null>({
      type: 'estimate',
      config: rwConfig(),
      sql: 'SELECT * FROM events WHERE id <= 50',
    });
    expect(est).not.toBeNull();
    const more = await ok<{ rows: Array<Record<string, unknown>>; done: boolean }>({
      type: 'fetch',
      runId: 'undrained-1',
      limit: 50,
      maxBytes: 256 * 1024,
    });
    expect(more.rows).toHaveLength(50);

    // Starting a new execute closes the undrained stream; on DuckDB 2.0 omitting closeSync() fails with Resource In Use.
    const next = await ok<{ rows: Array<Record<string, unknown>> }>({
      type: 'execute',
      config: rwConfig(),
      runId: 'undrained-2',
      sql: 'SELECT count(*)::INTEGER AS total FROM orgs',
      readWrite: false,
      window,
    });
    expect(next.rows[0]?.total).toBeGreaterThanOrEqual(2);
    await ok({ type: 'disconnect', connectionId: 'ddb-rw' });
  });

  it('lazily resolves the default string reader when opening a session, not when creating the driver', async () => {
    const spy = vi.spyOn(stringReaderModule, 'resolveDuckDbStringReader');
    try {
      const openDefault = createDuckdbDriver();
      expect(spy).not.toHaveBeenCalled();
      const session = await openDefault(roConfig());
      try {
        expect(spy).toHaveBeenCalledTimes(1);
        expect(spy.mock.results[0]?.value).toBeDefined();
      } finally {
        await session.close();
      }
    } finally {
      spy.mockRestore();
    }
  });

  it('routes queryObjects, bufferedAll, and paged streaming through vector_get_string_data for >12-byte cells', async () => {
    const realReader = stringReaderModule.resolveDuckDbStringReader();
    expect(realReader).toBeDefined();
    const vectorColumns = new Map<unknown, number>();
    const readColumns: number[] = [];
    const spiedReader: StringDataReader = {
      getVector(chunk, column) {
        const rawVector = realReader!.getVector(chunk, column);
        vectorColumns.set(rawVector, column);
        return rawVector;
      },
      getStringData(vector, rowIndex) {
        const column = vectorColumns.get(vector);
        if (column !== undefined) readColumns.push(column);
        return realReader!.getStringData(vector, rowIndex);
      },
    };
    const spiedHost = withReplies(
      createSqlHost({
        postgres: unused,
        mysql: unused,
        sqlite: unused,
        duckdb: createDuckdbDriver(undefined, () => spiedReader),
        sqlserver: unused,
        clickhouse: unused,
        libsql: unused,
        neon: unused,
        d1: unused,
      })
    );
    const okSpied = async <T>(req: HostRequest): Promise<T> => {
      const res = await spiedHost.handle(req);
      if (!res.ok) throw new Error(res.error.message);
      return res.value as T;
    };

    try {
      // 1. queryObjects (EXPLAIN JSON returns a >12-byte VARCHAR plan payload).
      readColumns.length = 0;
      const estimated = await okSpied<number | null>({
        type: 'estimate',
        config: { ...roConfig(), connectionId: 'ddb-spied-ro' },
        sql: 'SELECT * FROM events WHERE id <= 50',
      });
      expect(estimated).not.toBeNull();
      expect(readColumns.length).toBeGreaterThan(0);

      const previewSql =
        "SELECT repeat('x', 500000) AS big, repeat('ab', 200000)::BLOB AS bin, 'short' AS s, chr(65279) || 'bom' AS bomShort, chr(65279) || repeat('x', 20) AS bomLong";

      // 2. bufferedAll (streamRowsOn(..., true) via one-shot readWrite lift on a read-only session).
      readColumns.length = 0;
      const buffered = await okSpied<{
        rows: Array<{ big: string; bin: string; s: string; bomShort: string; bomLong: string }>;
      }>({
        type: 'execute',
        config: { ...roConfig(), connectionId: 'ddb-spied-ro' },
        runId: 'spied-buffered',
        sql: previewSql,
        readWrite: true,
        window: { maxRows: 10, maxBytes: 4 * 1024 * 1024 },
      });
      expect(buffered.rows[0]!.big).toHaveLength(MAX_RESULT_PREVIEW_BYTES);
      expect(buffered.rows[0]!.bin.length).toBeLessThanOrEqual(MAX_RESULT_PREVIEW_BYTES);
      expect(Buffer.from(buffered.rows[0]!.bin, 'base64').toString('latin1')).toMatch(/^(ab)+a?$/);
      expect(buffered.rows[0]!.s).toBe('short');
      expect(buffered.rows[0]!.bomShort).toBe('\uFEFFbom');
      expect(buffered.rows[0]!.bomLong).toBe(`\uFEFF${'x'.repeat(20)}`);
      expect(readColumns).toEqual([0, 1, 4]);
      await okSpied({ type: 'disconnect', connectionId: 'ddb-spied-ro' });

      // 3. Paged streaming (next()).
      readColumns.length = 0;
      const paged = await okSpied<{
        rows: Array<{ big: string; bin: string; s: string; bomShort: string; bomLong: string }>;
      }>({
        type: 'execute',
        config: { ...rwConfig(), connectionId: 'ddb-spied-rw' },
        runId: 'spied-paged',
        sql: previewSql,
        readWrite: false,
        window: { maxRows: 10, maxBytes: 4 * 1024 * 1024 },
      });
      expect(paged.rows[0]!.big).toHaveLength(MAX_RESULT_PREVIEW_BYTES);
      expect(paged.rows[0]!.bin.length).toBeLessThanOrEqual(MAX_RESULT_PREVIEW_BYTES);
      expect(Buffer.from(paged.rows[0]!.bin, 'base64').toString('latin1')).toMatch(/^(ab)+a?$/);
      expect(paged.rows[0]!.s).toBe('short');
      expect(paged.rows[0]!.bomShort).toBe('\uFEFFbom');
      expect(paged.rows[0]!.bomLong).toBe(`\uFEFF${'x'.repeat(20)}`);
      expect(readColumns).toEqual([0, 1, 4]);

      // 4. Prepared statement lifecycle + interrupt/close under 2.0.1-r.2.
      const detail = await okSpied<SqlDbIntrospectResult>({
        type: 'introspect',
        config: { ...rwConfig(), connectionId: 'ddb-spied-rw' },
        request: { level: 'detail', schema: 'main', name: 'orgs', kind: 'table' },
      });
      expect(detail.detail?.columns.map(c => c.name)).toEqual(['id', 'name', 'slug']);
      const abort = new AbortController();
      const running = spiedHost.handle(
        {
          type: 'execute',
          config: { ...rwConfig(), connectionId: 'ddb-spied-rw' },
          runId: 'spied-cancel',
          sql: 'SELECT count(*) FROM range(100000000000) a',
          readWrite: false,
          window,
        },
        abort.signal
      );
      await new Promise(resolve => setTimeout(resolve, 150));
      abort.abort();
      const cancelled = await running;
      expect(cancelled.ok).toBe(false);
    } finally {
      await spiedHost.dispose();
    }
  });
});
