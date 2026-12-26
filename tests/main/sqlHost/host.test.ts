import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { asReply, withReplies } from '../../__fixtures__/hostReply';
import type { DriverRows, DriverSession } from '../../../src/shared/sqlDriver';
import { classifyConnectError, SqlConnectError, wholeRows } from '../../../src/shared/sqlDriver';
import type { SqlRemoteEngine } from '../../../src/shared/sqlConnections';
import { HttpPostSendError } from '../../../src/shared/sqlHttp/transport';
import { isNonAtomicWriteBatch } from '../../../src/shared/sqlStatements';
import { toJsonCell, type DriverFactory } from '../../../src/main/sqlHost/driver';
import { createSqlHost } from '../../../src/main/sqlHost/host';
import { SqlHostError } from '../../../src/main/sqlHost/hostError';
import { TunnelError } from '../../../src/main/sqlHost/tunnel';
import type { HostError, HostExecuteResult, HostRequest, HostSessionConfig } from '../../../src/main/sqlHost/protocol';
import type { SqlDbIntrospectResult } from '../../../src/shared/sqlDb';
import { openSqlite } from '../../../src/main/sqlHost/sqlite';
import { rowEditStatements, type RowEditTable } from '../../../src/shared/sqlRowEdits';

const window = { maxRows: 10_000, maxBytes: 256 * 1024 };

/** A fake engine whose statement yields `count` rows of `{ n }`. */
function fakeDriver(count: number, calls: string[] = []) {
  const session: DriverSession = {
    version: async () => 'Fake 1.0',
    async run(sql) {
      calls.push(sql);
      let sent = 0;
      return {
        columns: [{ name: 'n', type: 'BIGINT' }],
        async next(limit) {
          const rows = Array.from({ length: Math.min(limit, count - sent) }, (_, i) => ({ n: BigInt(sent + i) }));
          sent += rows.length;
          return { rows, done: sent >= count };
        },
        close: vi.fn(async () => undefined),
      };
    },
    cancel: vi.fn(async () => true),
    estimateRows: async () => 42,
    introspect: async () => ({ schemas: [] }),
    applyEdits: vi.fn(async () => undefined),
    close: vi.fn(async () => undefined),
  };
  return { session, open: vi.fn(async () => session) };
}

const pgConfig = (overrides: Partial<HostSessionConfig> = {}): HostSessionConfig => ({
  connectionId: 'c1',
  engine: 'postgres',
  readOnly: false,
  ...overrides,
});

type HostRequestBody = HostRequest;
const req = (body: HostRequest) => body;

describe('SQL host', () => {
  it('reads a window, keeps the run open for more rows, and maps bigints to text', async () => {
    const { open } = fakeDriver(25_000);
    const host = withReplies(createSqlHost({ postgres: open, mysql: open, sqlite: open, duckdb: open, sqlserver: open, clickhouse: open, libsql: open, neon: open, d1: open }));
    const first = await host.handle(req({ type: 'execute', config: pgConfig(), runId: 'r1', sql: 'SELECT n', readWrite: false, window }));
    expect(first).toMatchObject({ ok: true, value: { rowCount: 10_000, hasMore: true, rowCountIsLowerBound: true } });
    const rows = (first as { value: { rows: Array<{ n: string }> } }).value.rows;
    expect(rows[0]).toEqual({ n: '0' });
    const more = await host.handle(req({ type: 'fetch', runId: 'r1', limit: 15_000, maxBytes: Number.MAX_SAFE_INTEGER }));
    expect(more).toMatchObject({ ok: true, value: { done: true } });
    expect((more as { value: { rows: Array<{ n: string }> } }).value.rows.at(-1)).toEqual({ n: '24999' });
    // The finished run is gone, and reading it again is an error rather than an empty end.
    expect(await host.handle(req({ type: 'fetch', runId: 'r1', limit: 1, maxBytes: 1 }))).toMatchObject({ ok: false });
  });

  it('connects again after the driver reports its connection dropped', async () => {
    const { open, session } = fakeDriver(1);
    let drop: (() => void) | undefined;
    session.onLost = (listener) => {
      drop = listener;
    };
    const host = withReplies(createSqlHost({ postgres: open, mysql: open, sqlite: open, duckdb: open, sqlserver: open, clickhouse: open, libsql: open, neon: open, d1: open }));
    await host.handle(req({ type: 'execute', config: pgConfig(), runId: 'r1', sql: 'SELECT n', readWrite: false, window }));
    expect(open).toHaveBeenCalledOnce();
    drop!();
    await vi.waitFor(() => expect(session.close).toHaveBeenCalled());
    await host.handle(req({ type: 'execute', config: pgConfig(), runId: 'r2', sql: 'SELECT n', readWrite: false, window }));
    expect(open).toHaveBeenCalledTimes(2);
  });

  it('closes a fully read run too, so a read-only run ends its transaction', async () => {
    const closes: Array<ReturnType<typeof vi.fn>> = [];
    const { open, session } = fakeDriver(10);
    const run = session.run.bind(session);
    session.run = async (sql, options) => {
      const rows = await run(sql, options);
      closes.push(rows.close as ReturnType<typeof vi.fn>);
      return rows;
    };
    const host = withReplies(createSqlHost({ postgres: open, mysql: open, sqlite: open, duckdb: open, sqlserver: open, clickhouse: open, libsql: open, neon: open, d1: open }));
    expect(await host.handle(req({ type: 'execute', config: pgConfig(), runId: 'r1', sql: 'SELECT n', readWrite: false, window }))).toMatchObject({
      value: { hasMore: false },
    });
    expect(closes[0]).toHaveBeenCalledOnce();
  });

  it('reports execute and fetch for a streamed result, plan when the driver prepares apart, and total only otherwise', async () => {
    const { open, session } = fakeDriver(3);
    const fast = session.run.bind(session);
    // A few milliseconds of statement time, since phases that all round to 0 ms are dropped.
    const run: typeof fast = async (sql, options) => {
      await new Promise((resolve) => setTimeout(resolve, 4));
      return fast(sql, options);
    };
    session.run = run;
    const host = withReplies(createSqlHost({ postgres: open, mysql: open, sqlite: open, duckdb: open, sqlserver: open, clickhouse: open, libsql: open, neon: open, d1: open }));
    const phasesOf = async (runId: string) =>
      ((await host.handle(req({ type: 'execute', config: pgConfig(), runId, sql: 'SELECT n', readWrite: false, window }))) as { value: { phases?: Record<string, number> } }).value.phases;

    expect(Object.keys((await phasesOf('streamed'))!)).toEqual(['execute', 'fetch']);

    session.run = async (sql, options) => ({ ...(await run(sql, options)), planMs: 3.4 });
    const planned = await phasesOf('planned');
    expect(Object.keys(planned!)).toEqual(['plan', 'execute', 'fetch']);
    expect(planned!.plan).toBe(3);

    // Rows read in full before run resolves leave a single phase, so only the total stands.
    session.run = async (sql, options) => ({ ...(await run(sql, options)), buffered: true });
    expect(await phasesOf('buffered')).toBeUndefined();

    // Setup before the statement, such as opening a read-only transaction, is not execute time.
    session.run = async (sql, options) => {
      await new Promise((resolve) => setTimeout(resolve, 40));
      const sentAt = performance.now();
      return { ...(await run(sql, options)), sentAt };
    };
    expect((await phasesOf('setup'))!.execute).toBeLessThan(30);

    // A write has no rows to fetch.
    session.run = async () => ({ columns: [], affectedRows: 1, next: async () => ({ rows: [], done: true }), close: async () => undefined });
    expect(await phasesOf('write')).toBeUndefined();
  });

  it('stops a page at the byte budget and keeps the rest', async () => {
    const { open } = fakeDriver(1_000);
    const host = withReplies(createSqlHost({ postgres: open, mysql: open, sqlite: open, duckdb: open, sqlserver: open, clickhouse: open, libsql: open, neon: open, d1: open }));
    const first = await host.handle(req({ type: 'execute', config: pgConfig(), runId: 'r1', sql: 'SELECT n', readWrite: false, window: { maxRows: 1_000, maxBytes: 100 } }));
    const rows = (first as { value: { rows: unknown[]; hasMore: boolean } }).value;
    expect(rows.rows.length).toBeGreaterThan(0);
    expect(rows.rows.length).toBeLessThan(20);
    expect(rows.hasMore).toBe(true);
  });

  it('reuses one session per connection and closes the previous run when the next starts', async () => {
    const calls: string[] = [];
    const { open, session } = fakeDriver(20_000, calls);
    const host = withReplies(createSqlHost({ postgres: open, mysql: open, sqlite: open, duckdb: open, sqlserver: open, clickhouse: open, libsql: open, neon: open, d1: open }));
    await host.handle(req({ type: 'execute', config: pgConfig(), runId: 'r1', sql: 'SELECT 1', readWrite: false, window }));
    await host.handle(req({ type: 'execute', config: pgConfig(), runId: 'r2', sql: 'SELECT 2', readWrite: false, window }));
    expect(open).toHaveBeenCalledOnce();
    expect(calls).toEqual(['SELECT 1', 'SELECT 2']);
    // r1 was replaced: its reader gets an error, so a cut-off result never passes for a whole one.
    expect(await host.handle(req({ type: 'fetch', runId: 'r1', limit: 5, maxBytes: 1e9 }))).toMatchObject({
      ok: false,
      error: { message: 'This result was closed by a newer run on the same connection.' },
    });
    // A changed config (a new password) opens a new session.
    await host.handle(req({ type: 'execute', config: pgConfig({ password: 'new' }), runId: 'r3', sql: 'SELECT 3', readWrite: false, window }));
    expect(open).toHaveBeenCalledTimes(2);
    expect(session.close).toHaveBeenCalled();
  });

  it('cancels an aborted statement from a side connection, or answers restart when the engine cannot', async () => {
    const { open, session } = fakeDriver(1);
    let stop = (_: Error) => undefined as void;
    vi.mocked(session).run = vi.fn(() => new Promise<never>((_, reject) => (stop = reject)));
    vi.mocked(session.cancel).mockImplementation(async () => (stop(new Error('canceling statement due to user request')), true));
    const host = withReplies(createSqlHost({ postgres: open, mysql: open, sqlite: open, duckdb: open, sqlserver: open, clickhouse: open, libsql: open, neon: open, d1: open }));
    const execute = (runId: string, signal: AbortSignal) => asReply(Promise.resolve(host.handlers.execute(pgConfig(), runId, 'SELECT pg_sleep(60)', false, window, { signal })));
    const first = new AbortController();
    const honoured = execute('r1', first.signal);
    await vi.waitFor(() => expect(session.run).toHaveBeenCalledOnce());
    first.abort();
    // The engine's own error answers a cancel it honoured.
    expect(await honoured).toMatchObject({ ok: false, error: { message: 'canceling statement due to user request' } });
    expect(session.cancel).toHaveBeenCalledOnce();
    vi.mocked(session.cancel).mockResolvedValueOnce(false);
    const second = new AbortController();
    const refused = execute('r2', second.signal);
    await vi.waitFor(() => expect(session.run).toHaveBeenCalledTimes(2));
    second.abort();
    expect(await refused).toMatchObject({ ok: false, error: { cancelled: true, restart: true } });
  });

  it('never runs a statement cancelled while it waited for its connection', async () => {
    const { session } = fakeDriver(1);
    vi.mocked(session).run = vi.fn(session.run);
    let connect!: () => void;
    const open = vi.fn(() => new Promise<DriverSession>(resolve => (connect = () => resolve(session))));
    const host = createSqlHost({ postgres: open, mysql: open, sqlite: open, duckdb: open, sqlserver: open, clickhouse: open, libsql: open, neon: open, d1: open });
    const abort = new AbortController();
    const running = asReply(Promise.resolve(host.handlers.execute(pgConfig(), 'r1', 'DELETE FROM t', true, window, { signal: abort.signal })));
    await vi.waitFor(() => expect(open).toHaveBeenCalledOnce());
    abort.abort();
    expect(await running).toMatchObject({ ok: false, error: { cancelled: true } });
    connect();
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(session.run).not.toHaveBeenCalled();
  });

  it('hands the driver the tunnel sockets without the SSH settings, and lets the tunnel go with the session', async () => {
    const seen: HostSessionConfig[] = [];
    const { session } = fakeDriver(1);
    const release = vi.fn(async () => undefined);
    const socket = vi.fn();
    const pool = { acquire: vi.fn(async () => ({ socket, release })), dispose: vi.fn() };
    const connectors: unknown[] = [];
    const open = vi.fn(async (config: HostSessionConfig, connect?: unknown) => {
      seen.push(config);
      connectors.push(connect);
      return session;
    });
    const host = withReplies(createSqlHost({ postgres: open, mysql: open, sqlite: open, duckdb: open, sqlserver: open, clickhouse: open, libsql: open, neon: open, d1: open }, pool));
    const ssh = { hops: [], auth: 'agent' as const, agent: '/tmp/agent.sock', target: { host: 'db.internal', port: 5432 } };
    await host.handle(req({ type: 'execute', config: pgConfig({ address: '10.0.0.9', port: 5432, ssh }), runId: 'r1', sql: 'SELECT n', readWrite: false, window }));
    expect(seen[0]).toMatchObject({ port: 5432 });
    expect(seen[0]).not.toHaveProperty('ssh');
    expect(seen[0]).not.toHaveProperty('address');
    expect(connectors[0]).toBe(socket);
    await host.handle(req({ type: 'disconnect', connectionId: 'c1' }));
    expect(release).toHaveBeenCalledOnce();
    // A tunnel that fails keeps its step and fix.
    pool.acquire.mockRejectedValueOnce(new TunnelError({ step: 'ssh', fix: 'ssh-auth', message: 'refused' }));
    expect(await host.handle(req({ type: 'test', config: pgConfig({ connectionId: 'c2', ssh }) }))).toMatchObject({ ok: false, error: { step: 'ssh', fix: 'ssh-auth' } });
  });

  it('names the failed step of a connection test', async () => {
    const failing = vi.fn(async () => {
      throw Object.assign(new Error('password authentication failed for user "app"'), { code: '28P01' });
    });
    const host = withReplies(createSqlHost({ postgres: failing, mysql: failing, sqlite: failing, duckdb: failing, sqlserver: failing, clickhouse: failing, libsql: failing, neon: failing, d1: failing }));
    const result = await host.handle(req({ type: 'test', config: pgConfig() }));
    expect(result).toMatchObject({ ok: false, error: { step: 'auth', fix: 'auth' } });
  });

  it('runs write row estimation on the catalog session instead of the user query session', async () => {
    const openedIds: string[] = [];
    const sessionsById = new Map<string, ReturnType<typeof fakeDriver>['session']>();
    const open = vi.fn(async (config: HostSessionConfig) => {
      openedIds.push(config.connectionId);
      const { session } = fakeDriver(20_000);
      session.estimateRows = vi.fn(async () => 7);
      sessionsById.set(config.connectionId, session);
      return session;
    });
    const host = withReplies(createSqlHost({ postgres: open, mysql: open, sqlite: open, duckdb: open, sqlserver: open, clickhouse: open, libsql: open, neon: open, d1: open }));

    await host.handle(req({ type: 'execute', config: pgConfig(), runId: 'r1', sql: 'BEGIN', readWrite: false, window }));
    const estimated = await host.handle(req({ type: 'estimate', config: pgConfig(), sql: 'UPDATE t SET x = 1' }));
    expect(estimated).toEqual({ ok: true, value: 7 });
    // Introspect reuses the same #catalog session rather than opening a third connection.
    await host.handle(req({ type: 'introspect', config: pgConfig(), request: { level: 'schemas' } }));

    expect(openedIds).toEqual(['c1', 'c1#catalog']);
    expect(sessionsById.get('c1')?.estimateRows).not.toHaveBeenCalled();
    expect(sessionsById.get('c1#catalog')?.estimateRows).toHaveBeenCalledWith('UPDATE t SET x = 1');

    // Disconnecting drops both the user session and the catalog session used by estimate.
    await host.handle(req({ type: 'disconnect', connectionId: 'c1' }));
    expect(sessionsById.get('c1')?.close).toHaveBeenCalledOnce();
    expect(sessionsById.get('c1#catalog')?.close).toHaveBeenCalledOnce();
  });

  it.each([
    ['the editor session resolves names elsewhere', async () => 'tenant_b', null],
    ['the editor context cannot be read', async () => Promise.reject(new Error('aborted transaction')), null],
    ['both sessions resolve names alike', async () => 'public', 7],
  ])('answers a write estimate when %s', async (_name, editorContext, expected) => {
    const open = vi.fn(async (config: HostSessionConfig) => {
      const { session } = fakeDriver(1);
      session.estimateRows = async () => 7;
      session.nameContext = config.connectionId === 'c1' ? editorContext : async () => 'public';
      return session;
    });
    const host = withReplies(createSqlHost({ postgres: open, mysql: open, sqlite: open, duckdb: open, sqlserver: open, clickhouse: open, libsql: open, neon: open, d1: open }));
    await host.handle(req({ type: 'execute', config: pgConfig(), runId: 'r1', sql: 'SET search_path TO tenant_b', readWrite: false, window }));
    expect(await host.handle(req({ type: 'estimate', config: pgConfig(), sql: 'DELETE FROM t' }))).toEqual({ ok: true, value: expected });
  });

  it('classifies connection failures during write row estimation', async () => {
    const failing = vi.fn(async () => {
      throw Object.assign(new Error('password authentication failed for user "app"'), { code: '28P01' });
    });
    const host = withReplies(createSqlHost({ postgres: failing, mysql: failing, sqlite: failing, duckdb: failing, sqlserver: failing, clickhouse: failing, libsql: failing, neon: failing, d1: failing }));
    const result = await host.handle(req({ type: 'estimate', config: pgConfig(), sql: 'UPDATE t SET x = 1' }));
    expect(result).toMatchObject({ ok: false, error: { step: 'auth', fix: 'auth' } });
  });
});

describe('driver helpers', () => {
  it('maps cells the way the grid takes them', () => {
    expect(toJsonCell(12n)).toBe('12');
    expect(toJsonCell(new Uint8Array([0x89, 0x50]))).toBe('iVA=');
    expect(toJsonCell(new Date('2026-10-21T10:00:00Z'))).toBe('2026-10-21T10:00:00.000Z');
    expect(toJsonCell({ a: [1n, null] })).toEqual({ a: ['1', null] });
  });

  it('classifies TLS, auth, database and network failures', () => {
    expect(classifyConnectError({ code: 'SELF_SIGNED_CERT_IN_CHAIN', message: 'self-signed certificate in certificate chain' })).toMatchObject({ step: 'tls', fix: 'tls-untrusted' });
    expect(classifyConnectError({ code: 'ER_ACCESS_DENIED_ERROR', message: 'Access denied' })).toMatchObject({ step: 'auth', fix: 'auth' });
    expect(classifyConnectError({ code: '3D000', message: 'database "x" does not exist' })).toMatchObject({ fix: 'database' });
    expect(classifyConnectError({ code: 'ECONNREFUSED', message: 'connect ECONNREFUSED' })).toMatchObject({ step: 'tcp', fix: 'unreachable' });
    expect(classifyConnectError(new Error('The server does not support SSL connections'))).toMatchObject({ step: 'tls', fix: 'tls-unsupported' });
    // SQL Server and ClickHouse name these in their messages rather than in codes.
    expect(classifyConnectError({ code: 'ELOGIN', message: "Login failed for user 'sa'." })).toMatchObject({ step: 'auth', fix: 'auth' });
    expect(classifyConnectError({ code: 'ELOGIN', message: 'Cannot open database "erp" requested by the login. The login failed.' })).toMatchObject({ fix: 'database' });
    expect(classifyConnectError({ code: '516', message: 'Code: 516. DB::Exception: lingua: Authentication failed' })).toMatchObject({ step: 'auth', fix: 'auth' });
    expect(classifyConnectError({ code: '81', message: 'Code: 81. DB::Exception: Database events does not exist. (UNKNOWN_DATABASE)' })).toMatchObject({ fix: 'database' });
    expect(classifyConnectError({ code: 'ESOCKET', message: 'Failed to connect to sql:1433 - self-signed certificate' })).toMatchObject({ step: 'tls', fix: 'tls-untrusted' });
    expect(classifyConnectError({ code: 'ESOCKET', message: 'Failed to connect to sql:1433 - connect ECONNREFUSED 10.0.0.5:1433' })).toMatchObject({ step: 'tcp', fix: 'unreachable' });
  });
});

describe('SQLite driver (node:sqlite)', () => {
  let dir: string;
  let file: string;
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'lingua-sqlite-'));
    file = path.join(dir, 'app.db');
    const db = new DatabaseSync(file);
    db.exec("CREATE TABLE t (id INTEGER PRIMARY KEY, name TEXT, big INTEGER, bytes BLOB, price NUMERIC); INSERT INTO t VALUES (1, 'a', 9007199254740993, x'8950', 1.5), (2, 'b', 2, NULL, NULL)");
    db.close();
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const sqliteConfig = (readOnly: boolean): HostSessionConfig => ({ connectionId: 's1', engine: 'sqlite', path: file, readOnly });
  const createSqlHostSupervisorless = () => withReplies(createSqlHost({ postgres: openSqlite, mysql: openSqlite, sqlite: openSqlite, duckdb: openSqlite, sqlserver: openSqlite, clickhouse: openSqlite, libsql: openSqlite, neon: openSqlite, d1: openSqlite }));

  it('reads rows with types the grid knows and keeps large integers exact', async () => {
    const host = withReplies(createSqlHost({ postgres: openSqlite, mysql: openSqlite, sqlite: openSqlite, duckdb: openSqlite, sqlserver: openSqlite, clickhouse: openSqlite, libsql: openSqlite, neon: openSqlite, d1: openSqlite }));
    const result = await host.handle(req({ type: 'execute', config: sqliteConfig(false), runId: 'r', sql: 'SELECT * FROM t ORDER BY id', readWrite: false, window }));
    expect(result).toMatchObject({
      ok: true,
      value: {
        columns: [
          { name: 'id', type: 'INTEGER' },
          { name: 'name', type: 'TEXT' },
          { name: 'big', type: 'INTEGER' },
          { name: 'bytes', type: 'BLOB' },
          { name: 'price', type: 'DECIMAL' },
        ],
        rows: [
          { id: '1', name: 'a', big: '9007199254740993', bytes: 'iVA=', price: 1.5 },
          { id: '2', name: 'b', big: '2', bytes: null, price: null },
        ],
        hasMore: false,
      },
    });
    await host.dispose();
  });

  it('splits a run into plan, execute and fetch, without a fetch for a write or a run on its own handle', async () => {
    const host = createSqlHostSupervisorless();
    const phasesOf = async (sql: string, readOnly: boolean, readWrite: boolean) =>
      ((await host.handle(req({ type: 'execute', config: sqliteConfig(readOnly), runId: sql, sql, readWrite, window }))) as { value: { phases?: Record<string, number> } }).value.phases;
    // Enough rows to take whole milliseconds, since phases that all round to 0 ms are dropped.
    const counted = 'WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < 300000) SELECT count(*) AS n FROM c';
    expect(Object.keys((await phasesOf(counted, false, false))!)).toEqual(['plan', 'execute', 'fetch']);
    expect(Object.keys((await phasesOf(`CREATE TABLE big AS ${counted}`, false, false))!)).toEqual(['plan', 'execute']);
    expect(Object.keys((await phasesOf(counted, true, true))!)).toEqual(['plan', 'execute']);
    // A statement too quick to measure reports its total only; a frozen clock keeps a loaded runner from timing it.
    const now = vi.spyOn(performance, 'now').mockReturnValue(1_000);
    try {
      expect(await phasesOf('SELECT 1', false, false)).toBeUndefined();
    } finally {
      now.mockRestore();
    }
    await host.dispose();
  });

  it('applies staged edits in one transaction on their own connection, and rolls back a change that touches no row', async () => {
    const host = createSqlHostSupervisorless();
    const table: RowEditTable = { engine: 'sqlite', name: 't', columns: ['id', 'name', 'price'], key: { kind: 'pk', columns: ['id'] } };
    const edits = rowEditStatements(table, { updates: [{ key: { id: '1' }, values: { name: "O'Hare" } }], deletes: [{ key: { id: '2' } }], inserts: [{ values: { id: '3', name: 'c' } }] }, false);
    expect(await host.handle(req({ type: 'apply-edits', config: sqliteConfig(false), statements: edits }))).toEqual({ ok: true, value: { applied: 3 } });
    const conflict = rowEditStatements(table, { updates: [{ key: { id: '1' }, values: { name: 'lost' } }], deletes: [{ key: { id: '42' } }], inserts: [] }, false);
    expect(await host.handle(req({ type: 'apply-edits', config: sqliteConfig(false), statements: conflict }))).toMatchObject({ ok: false, error: { message: expect.stringMatching(/Change 2 would touch 0 rows/), edit: { kind: 'conflict', change: 2, touched: 0 } } });
    const rows = await host.handle(req({ type: 'execute', config: sqliteConfig(false), runId: 'r', sql: 'SELECT id, name FROM t ORDER BY id', readWrite: false, window }));
    expect(rows).toMatchObject({ value: { rows: [{ id: '1', name: "O'Hare" }, { id: '3', name: 'c' }] } });
    await host.dispose();
  });

  it('refuses writes on a read-only file, and lifts read-only for one run', async () => {
    const host = withReplies(createSqlHost({ postgres: openSqlite, mysql: openSqlite, sqlite: openSqlite, duckdb: openSqlite, sqlserver: openSqlite, clickhouse: openSqlite, libsql: openSqlite, neon: openSqlite, d1: openSqlite }));
    const refused = await host.handle(req({ type: 'execute', config: sqliteConfig(true), runId: 'w', sql: "UPDATE t SET name = 'z'", readWrite: false, window }));
    expect(refused).toMatchObject({ ok: false, error: { message: expect.stringMatching(/readonly/i) } });
    const lifted = await host.handle(req({ type: 'execute', config: sqliteConfig(true), runId: 'w2', sql: "UPDATE t SET name = 'z'", readWrite: true, window }));
    expect(lifted).toMatchObject({ ok: true, value: { affectedRows: 2, columns: [] } });
    await host.dispose();
  });

  it('refuses ATTACH and VACUUM INTO, which could reach other files', async () => {
    const host = createSqlHostSupervisorless();
    for (const sql of [`ATTACH '${path.join(dir, 'other.db')}' AS other`, `VACUUM INTO '${path.join(dir, 'copy.db')}'`]) {
      const result = await host.handle(req({ type: 'execute', config: sqliteConfig(false), runId: 'a', sql, readWrite: false, window }));
      expect(result).toMatchObject({ ok: false, error: { message: expect.stringMatching(/not authorized|authorization denied/) } });
    }
    await host.dispose();
  });

  it('lists the catalog of a file and details a table with keys, indexes and DDL', async () => {
    const db = new DatabaseSync(file);
    db.exec(`CREATE TABLE customers (id INTEGER PRIMARY KEY, email TEXT NOT NULL UNIQUE);
      CREATE TABLE orders (id INTEGER PRIMARY KEY, customer_id INTEGER NOT NULL REFERENCES customers(id), status TEXT DEFAULT 'open');
      CREATE INDEX orders_by_customer ON orders(customer_id, status);
      CREATE VIEW open_orders AS SELECT * FROM orders WHERE status = 'open';`);
    db.close();
    const host = createSqlHostSupervisorless();
    const ask = async (request: Extract<HostRequestBody, { type: 'introspect' }>['request']) => {
      const response = await host.handle(req({ type: 'introspect', config: sqliteConfig(true), request }));
      if (!response.ok) throw new Error(response.error.message);
      return response.value as SqlDbIntrospectResult;
    };
    expect(await ask({ level: 'schemas' })).toEqual({ schemas: [{ name: 'main', objects: 4 }] });
    expect((await ask({ level: 'objects', schema: 'main' })).objects).toEqual([
      { kind: 'table', name: 'customers' },
      { kind: 'table', name: 'orders' },
      { kind: 'table', name: 't' },
      { kind: 'view', name: 'open_orders' },
    ]);
    expect((await ask({ level: 'columns', schema: 'main' })).columns).toContainEqual({ table: 'orders', name: 'customer_id', type: 'INTEGER' });
    const { detail } = await ask({ level: 'detail', schema: 'main', name: 'orders', kind: 'table' });
    expect(detail?.columns).toEqual([
      { name: 'id', type: 'INTEGER', nullable: true, primaryKey: true },
      { name: 'customer_id', type: 'INTEGER', nullable: false, references: { schema: 'main', table: 'customers', column: 'id' } },
      { name: 'status', type: 'TEXT', nullable: true, default: "'open'" },
    ]);
    expect(detail?.indexes).toEqual([{ name: 'orders_by_customer', columns: ['customer_id', 'status'], unique: false, primary: false }]);
    expect(detail?.ddl).toMatch(/^CREATE TABLE orders .*;$/s);
    await host.dispose();
  });

  it('tests the file: version on success, file-missing when it is gone', async () => {
    const host = withReplies(createSqlHost({ postgres: openSqlite, mysql: openSqlite, sqlite: openSqlite, duckdb: openSqlite, sqlserver: openSqlite, clickhouse: openSqlite, libsql: openSqlite, neon: openSqlite, d1: openSqlite }));
    expect(await host.handle(req({ type: 'test', config: sqliteConfig(true) }))).toMatchObject({ ok: true, value: { serverVersion: expect.stringMatching(/^SQLite 3\./) } });
    expect(await host.handle(req({ type: 'test', config: { ...sqliteConfig(true), path: path.join(dir, 'nope.db') } }))).toMatchObject({
      ok: false,
      error: { step: 'file', fix: 'file-missing' },
    });
  });
});

describe('SQL host write cancel and unknown-outcome handling', () => {
  const ALL_ENGINES: readonly SqlRemoteEngine[] = [
    'postgres',
    'mysql',
    'sqlite',
    'duckdb',
    'sqlserver',
    'clickhouse',
    'libsql',
    'neon',
    'd1',
  ];

  function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  }

  function engineConfig(engine: SqlRemoteEngine, connectionId = 'c1'): HostSessionConfig {
    return { connectionId, engine, readOnly: false };
  }

  function driversWith(factory: DriverFactory): Record<SqlRemoteEngine, DriverFactory> {
    return Object.fromEntries(ALL_ENGINES.map((engine) => [engine, factory])) as Record<SqlRemoteEngine, DriverFactory>;
  }

  function makeDriver(overrides: Partial<DriverSession> = {}): DriverSession {
    return {
      version: async () => 'test 1.0',
      run: async () => wholeRows([], [], 0),
      cancel: async () => true,
      estimateRows: async () => null,
      introspect: async () => ({}),
      applyEdits: async () => undefined,
      close: async () => undefined,
      ...overrides,
    };
  }

  const DEFAULT_WINDOW = { maxRows: 1_000, maxBytes: 1_000_000 };

  async function captureHostError(promise: Promise<unknown>): Promise<HostError> {
    try {
      await promise;
      throw new Error('Expected promise to reject with SqlHostError');
    } catch (err) {
      expect(err).toBeInstanceOf(SqlHostError);
      return (err as SqlHostError<HostError>).detail;
    }
  }

  describe.each(ALL_ENGINES)('engine %s', (engine) => {
    it('preserves a completed UPDATE result with completedAfterCancel when abort arrives as it finishes', async () => {
      const started = deferred<void>();
      const runDone = deferred<DriverRows>();
      const host = createSqlHost(
        driversWith(async () =>
          makeDriver({
            run: () => {
              started.resolve();
              return runDone.promise;
            },
            cancel: async () => true,
          })
        )
      );
      const ac = new AbortController();
      const pending = host.handle(
        { type: 'execute', config: engineConfig(engine), runId: 'r1', sql: 'UPDATE orders SET paid = 1', readWrite: true, window: DEFAULT_WINDOW },
        ac.signal
      ) as Promise<HostExecuteResult>;
      await started.promise;
      ac.abort();
      runDone.resolve(wholeRows([], [], 42));
      const result = await pending;
      expect(result).toMatchObject({
        affectedRows: 42,
        hasMore: false,
        tooLarge: false,
        rowCountIsLowerBound: false,
        completedAfterCancel: true,
      });
    });

    it('preserves a completed DELETE result with completedAfterCancel when explicit disconnect happens mid-run', async () => {
      const started = deferred<void>();
      const runDone = deferred<DriverRows>();
      const host = createSqlHost(
        driversWith(async () =>
          makeDriver({
            run: () => {
              started.resolve();
              return runDone.promise;
            },
          })
        )
      );
      const pending = host.handle({
        type: 'execute',
        config: engineConfig(engine),
        runId: 'r1',
        sql: 'DELETE FROM orders WHERE id = 7',
        readWrite: true,
        window: DEFAULT_WINDOW,
      }) as Promise<HostExecuteResult>;
      await started.promise;
      const disconnecting = host.handle({ type: 'disconnect', connectionId: 'c1' });
      runDone.resolve(wholeRows([], [], 1));
      const result = await pending;
      await disconnecting;
      expect(result).toMatchObject({
        affectedRows: 1,
        hasMore: false,
        completedAfterCancel: true,
      });
    });

    it('still discards a SELECT that resolves after abort', async () => {
      const started = deferred<void>();
      const runDone = deferred<DriverRows>();
      const closeRows = vi.fn(async () => undefined);
      const host = createSqlHost(
        driversWith(async () =>
          makeDriver({
            run: () => {
              started.resolve();
              return runDone.promise;
            },
          })
        )
      );
      const ac = new AbortController();
      const pending = host.handle(
        { type: 'execute', config: engineConfig(engine), runId: 'r1', sql: 'SELECT 1 AS n', readWrite: false, window: DEFAULT_WINDOW },
        ac.signal
      );
      await started.promise;
      ac.abort();
      runDone.resolve({
        columns: [{ name: 'n', type: 'INTEGER' }],
        next: async () => ({ rows: [{ n: 1 }], done: true }),
        close: closeRows,
      });
      const detail = await captureHostError(pending);
      expect(detail.cancelled).toBe(true);
      expect(detail.outcomeUnknown).toBeUndefined();
      expect(closeRows).toHaveBeenCalledTimes(1);
    });
  });

  it('distinguishes driver.onLost from explicit disconnect on both completed and unfinished streaming writes', async () => {
    let fireLost!: () => void;
    const started1 = deferred<void>();
    const runDone1 = deferred<DriverRows>();
    const started2 = deferred<void>();
    const runDone2 = deferred<DriverRows>();
    let call = 0;
    const closeIncomplete = vi.fn(async () => undefined);

    const host = createSqlHost(
      driversWith(async () =>
        makeDriver({
          onLost: (listener) => {
            fireLost = listener;
          },
          run: () => {
            call += 1;
            if (call === 1) {
              started1.resolve();
              return runDone1.promise;
            }
            started2.resolve();
            return runDone2.promise;
          },
        })
      )
    );

    const completed = host.handle({
      type: 'execute',
      config: engineConfig('postgres'),
      runId: 'r1',
      sql: 'UPDATE t SET a = 1',
      readWrite: true,
      window: DEFAULT_WINDOW,
    }) as Promise<HostExecuteResult>;
    await started1.promise;
    fireLost();
    runDone1.resolve(wholeRows([], [], 5));
    const result = await completed;
    expect(result.affectedRows).toBe(5);
    expect(result.hasMore).toBe(false);
    expect(result.completedAfterCancel).toBeUndefined();

    const streaming = host.handle({
      type: 'execute',
      config: engineConfig('postgres'),
      runId: 'r2',
      sql: 'UPDATE t SET a = 2 RETURNING id',
      readWrite: true,
      window: { maxRows: 1, maxBytes: 1_000_000 },
    });
    await started2.promise;
    fireLost();
    runDone2.resolve({
      columns: [{ name: 'id', type: 'INTEGER' }],
      next: async () => ({ rows: [{ id: 1 }], done: false }),
      close: closeIncomplete,
    });
    const detail = await captureHostError(streaming);
    expect(detail.step).toBe('tcp');
    expect(detail.outcomeUnknown).toBe(true);
    expect(detail.cancelled).toBeUndefined();
    expect(closeIncomplete).toHaveBeenCalledTimes(1);
  });

  it('handles row-returning writes: complete first page preserves rows; incomplete streaming page marks outcomeUnknown', async () => {
    const startedComplete = deferred<void>();
    const completeRun = deferred<DriverRows>();
    const startedPartial = deferred<void>();
    const partialRun = deferred<DriverRows>();
    const closePartial = vi.fn(async () => undefined);
    let idx = 0;

    const host = createSqlHost(
      driversWith(async () =>
        makeDriver({
          run: () => {
            idx += 1;
            if (idx === 1) {
              startedComplete.resolve();
              return completeRun.promise;
            }
            startedPartial.resolve();
            return partialRun.promise;
          },
        })
      )
    );

    const ac1 = new AbortController();
    const p1 = host.handle(
      {
        type: 'execute',
        config: engineConfig('postgres'),
        runId: 'r1',
        sql: 'UPDATE orders SET paid = true RETURNING id',
        readWrite: true,
        window: DEFAULT_WINDOW,
      },
      ac1.signal
    ) as Promise<HostExecuteResult>;
    await startedComplete.promise;
    ac1.abort();
    completeRun.resolve(wholeRows([{ name: 'id', type: 'INTEGER' }], [{ id: 1 }, { id: 2 }]));
    const res1 = await p1;
    expect(res1).toMatchObject({
      rows: [{ id: 1 }, { id: 2 }],
      rowCount: 2,
      hasMore: false,
      completedAfterCancel: true,
    });

    const ac2 = new AbortController();
    const p2 = host.handle(
      {
        type: 'execute',
        config: engineConfig('sqlserver'),
        runId: 'r2',
        sql: 'INSERT INTO orders OUTPUT inserted.id VALUES (1), (2)',
        readWrite: true,
        window: { maxRows: 1, maxBytes: 1_000_000 },
      },
      ac2.signal
    );
    await startedPartial.promise;
    ac2.abort();
    partialRun.resolve({
      columns: [{ name: 'id', type: 'INTEGER' }],
      next: async () => ({ rows: [{ id: 1 }], done: false }),
      close: closePartial,
    });
    const detail = await captureHostError(p2);
    expect(detail.cancelled).toBe(true);
    expect(detail.outcomeUnknown).toBe(true);
    expect(closePartial).toHaveBeenCalledTimes(1);
  });

  it('does not let a deferred cancel() => false reject restart:true after the write already finished', async () => {
    const started = deferred<void>();
    const runDone = deferred<DriverRows>();
    const cancelDone = deferred<boolean>();
    const closeDone = deferred<void>();

    const host = createSqlHost(
      driversWith(async () =>
        makeDriver({
          run: () => {
            started.resolve();
            return runDone.promise;
          },
          cancel: () => cancelDone.promise,
        })
      )
    );

    const ac = new AbortController();
    const pending = host.handle(
      { type: 'execute', config: engineConfig('sqlite'), runId: 'r1', sql: 'UPDATE t SET a = 1', readWrite: true, window: DEFAULT_WINDOW },
      ac.signal
    ) as Promise<HostExecuteResult>;
    await started.promise;
    ac.abort();
    runDone.resolve({
      columns: [],
      affectedRows: 3,
      next: async () => ({ rows: [], done: true }),
      close: () => closeDone.promise,
    });
    await Promise.resolve();
    await Promise.resolve();
    cancelDone.resolve(false);
    await Promise.resolve();
    closeDone.resolve();

    const result = await pending;
    expect(result).toMatchObject({ affectedRows: 3, completedAfterCancel: true });
  });

  it('keeps pre-send aborted writes as confirmed cancelled without outcomeUnknown', async () => {
    const connectReady = deferred<DriverSession>();
    const host = createSqlHost(driversWith(() => connectReady.promise));
    const ac = new AbortController();
    const pending = host.handle(
      { type: 'execute', config: engineConfig('postgres'), runId: 'r1', sql: 'DELETE FROM t', readWrite: true, window: DEFAULT_WINDOW },
      ac.signal
    );
    ac.abort();
    connectReady.resolve(makeDriver());
    const detail = await captureHostError(pending);
    expect(detail.cancelled).toBe(true);
    expect(detail.outcomeUnknown).toBeUndefined();
  });

  it('classifies confirmed server cancels per atomic vs non-atomic statement and readPage errors', async () => {
    const atomicCases: Array<{ engine: SqlRemoteEngine; sql: string; err: Error }> = [
      { engine: 'postgres', sql: 'UPDATE t SET a = 1', err: Object.assign(new Error('canceling statement due to user request'), { code: '57014' }) },
      { engine: 'postgres', sql: 'INSERT INTO t VALUES (1) ON CONFLICT (id) DO UPDATE SET a = 2', err: Object.assign(new Error('canceling statement due to user request'), { code: '57014' }) },
      { engine: 'mysql', sql: 'DELETE FROM t WHERE id = 1', err: Object.assign(new Error('Query execution was interrupted'), { code: 'ER_QUERY_INTERRUPTED', errno: 1317 }) },
      { engine: 'sqlserver', sql: 'UPDATE t SET a = 1', err: Object.assign(new Error('Canceled.'), { code: 'ECANCEL' }) },
      { engine: 'sqlserver', sql: 'INSERT INTO t SELECT a FROM s', err: Object.assign(new Error('Canceled.'), { code: 'ECANCEL' }) },
      {
        engine: 'sqlserver',
        sql: 'MERGE INTO t USING s ON t.id = s.id WHEN MATCHED THEN UPDATE SET a = 1 WHEN NOT MATCHED THEN INSERT (id) VALUES (s.id)',
        err: Object.assign(new Error('Canceled.'), { code: 'ECANCEL' }),
      },
      { engine: 'duckdb', sql: 'UPDATE t SET a = 1', err: new Error('Interrupt Error: Interrupted!') },
    ];

    for (const tc of atomicCases) {
      expect(isNonAtomicWriteBatch(tc.engine, tc.sql)).toBe(false);
      const host = createSqlHost(
        driversWith(async () =>
          makeDriver({
            run: async () => {
              throw tc.err;
            },
          })
        )
      );
      const detail = await captureHostError(
        host.handle({ type: 'execute', config: engineConfig(tc.engine), runId: 'r1', sql: tc.sql, readWrite: true, window: DEFAULT_WINDOW })
      );
      expect(detail.cancelled).toBe(true);
      expect(detail.outcomeUnknown).toBeUndefined();
    }

    const nonAtomicCases: Array<{ engine: SqlRemoteEngine; sql: string; err: Error }> = [
      { engine: 'sqlserver', sql: 'UPDATE t SET a = 1 DELETE FROM t WHERE b = 2', err: Object.assign(new Error('Canceled.'), { code: 'ECANCEL' }) },
      { engine: 'sqlserver', sql: 'EXEC dbo.rebuild_totals', err: Object.assign(new Error('Canceled.'), { code: 'ECANCEL' }) },
      { engine: 'postgres', sql: 'CALL refresh_mv()', err: Object.assign(new Error('canceling statement due to user request'), { code: '57014' }) },
      { engine: 'postgres', sql: 'DO $$ BEGIN UPDATE t SET a = 1; END $$', err: Object.assign(new Error('canceling statement due to user request'), { code: '57014' }) },
      { engine: 'clickhouse', sql: 'INSERT INTO events VALUES (1)', err: Object.assign(new Error('Code: 394. QUERY_WAS_CANCELLED'), { code: '394', type: 'QUERY_WAS_CANCELLED' }) },
    ];

    for (const tc of nonAtomicCases) {
      expect(isNonAtomicWriteBatch(tc.engine, tc.sql)).toBe(true);
      const host = createSqlHost(
        driversWith(async () =>
          makeDriver({
            run: async () => {
              throw tc.err;
            },
          })
        )
      );
      const detail = await captureHostError(
        host.handle({ type: 'execute', config: engineConfig(tc.engine), runId: 'r1', sql: tc.sql, readWrite: true, window: DEFAULT_WINDOW })
      );
      expect(detail.cancelled).toBe(true);
      expect(detail.outcomeUnknown).toBe(true);
    }

    const readPageHost = createSqlHost(
      driversWith(async () =>
        makeDriver({
          run: async () => ({
            columns: [{ name: 'id', type: 'INTEGER' }],
            next: async () => {
              throw Object.assign(new Error('canceling statement due to user request'), { code: '57014' });
            },
            close: async () => undefined,
          }),
        })
      )
    );
    const readPageDetail = await captureHostError(
      readPageHost.handle({
        type: 'execute',
        config: engineConfig('postgres'),
        runId: 'r1',
        sql: 'UPDATE t SET a = 1 RETURNING id',
        readWrite: true,
        window: DEFAULT_WINDOW,
      })
    );
    expect(readPageDetail.cancelled).toBe(true);
    expect(readPageDetail.outcomeUnknown).toBeUndefined();
  });

  it('marks lost connection, client AbortError, HttpPostSendError, and refused cancel on writes as outcomeUnknown while preserving HTTP 401 auth errors', async () => {
    const errors: Array<{ engine: SqlRemoteEngine; err: unknown; expectStep?: string; expectCancelled?: boolean }> = [
      { engine: 'postgres', err: Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }), expectStep: 'tcp' },
      { engine: 'mysql', err: Object.assign(new Error('Connection lost'), { code: 'PROTOCOL_CONNECTION_LOST' }), expectStep: 'tcp' },
      { engine: 'postgres', err: Object.assign(new Error('terminating connection'), { code: '57P01' }), expectStep: 'tcp' },
      { engine: 'libsql', err: new Error('Query cancelled', { cause: new DOMException('aborted', 'AbortError') }), expectCancelled: true },
      { engine: 'neon', err: new HttpPostSendError('Neon answered HTTP 502: Bad Gateway') },
    ];

    for (const tc of errors) {
      const host = createSqlHost(
        driversWith(async () =>
          makeDriver({
            run: async () => {
              throw tc.err;
            },
          })
        )
      );
      const detail = await captureHostError(
        host.handle({ type: 'execute', config: engineConfig(tc.engine), runId: 'r1', sql: 'UPDATE t SET a = 1', readWrite: true, window: DEFAULT_WINDOW })
      );
      expect(detail.outcomeUnknown).toBe(true);
      if (tc.expectStep) expect(detail.step).toBe(tc.expectStep);
      if (tc.expectCancelled) expect(detail.cancelled).toBe(true);
    }

    const authHost = createSqlHost(
      driversWith(async () =>
        makeDriver({
          run: async () => {
            throw new SqlConnectError('Authentication failed (HTTP 401): Unauthorized', { step: 'auth', fix: 'auth' });
          },
        })
      )
    );
    const authDetail = await captureHostError(
      authHost.handle({ type: 'execute', config: engineConfig('libsql'), runId: 'r1', sql: 'UPDATE t SET a = 1', readWrite: true, window: DEFAULT_WINDOW })
    );
    expect(authDetail).toMatchObject({ step: 'auth', fix: 'auth' });
    expect(authDetail.outcomeUnknown).toBeUndefined();

    const started = deferred<void>();
    const stuckHost = createSqlHost(
      driversWith(async () =>
        makeDriver({
          run: () => {
            started.resolve();
            return new Promise<DriverRows>(() => undefined);
          },
          cancel: async () => false,
        })
      )
    );
    const ac = new AbortController();
    const pending = stuckHost.handle(
      { type: 'execute', config: engineConfig('sqlite'), runId: 'r1', sql: 'UPDATE t SET a = 1', readWrite: true, window: DEFAULT_WINDOW },
      ac.signal
    );
    await started.promise;
    ac.abort();
    const stuckDetail = await captureHostError(pending);
    expect(stuckDetail.cancelled).toBe(true);
    expect(stuckDetail.restart).toBe(true);
    expect(stuckDetail.outcomeUnknown).toBe(true);
  });

  it('marks ClickHouse client-side HTTP abort errors on writes as outcomeUnknown while keeping reads plain cancelled', async () => {
    for (const [sql, readWrite, expectUnknown] of [
      ['INSERT INTO t VALUES (1)', true, true],
      ['SELECT 1', false, false],
    ] as const) {
      let rejectRun!: (err: Error) => void;
      const started = deferred<void>();
      const host = createSqlHost(
        driversWith(async () =>
          makeDriver({
            run: () => {
              started.resolve();
              return new Promise<DriverRows>((_resolve, reject) => {
                rejectRun = reject;
              });
            },
            cancel: async () => {
              rejectRun(new Error('The user aborted a request.'));
              return true;
            },
          })
        )
      );
      const ac = new AbortController();
      const pending = host.handle(
        { type: 'execute', config: engineConfig('clickhouse'), runId: 'ch1', sql, readWrite, window: DEFAULT_WINDOW },
        ac.signal
      );
      await started.promise;
      ac.abort();
      const detail = await captureHostError(pending);
      expect(detail.cancelled).toBe(true);
      expect(detail.outcomeUnknown).toBe(expectUnknown ? true : undefined);
    }
  });

  it('preserves outcomeUnknown when signal aborts while closeRun is pending after readPage ECONNRESET or onLost on a RETURNING write', async () => {
    // 1. readPage rejects with ECONNRESET and rows.close() awaits a deferred promise; abort arrives before close resolves.
    {
      const closing = deferred<void>();
      const releaseClose = deferred<void>();
      const host = createSqlHost(
        driversWith(async () =>
          makeDriver({
            run: async () => ({
              columns: [{ name: 'id', type: 'INTEGER' }],
              next: async () => {
                throw Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' });
              },
              close: async () => {
                closing.resolve();
                await releaseClose.promise;
              },
            }),
            cancel: async () => true,
          })
        )
      );
      const ac = new AbortController();
      const pending = host.handle(
        { type: 'execute', config: engineConfig('postgres'), runId: 'r-close-err', sql: 'UPDATE t SET a = 1 RETURNING *', readWrite: true, window: DEFAULT_WINDOW },
        ac.signal
      );
      await closing.promise;
      ac.abort();
      await Promise.resolve();
      releaseClose.resolve();
      const detail = await captureHostError(pending);
      expect(detail.outcomeUnknown).toBe(true);
    }

    // 2. onLost fires before readPage returns page.done: false and rows.close() awaits a deferred promise; abort arrives before close resolves.
    {
      const closing = deferred<void>();
      const releaseClose = deferred<void>();
      let triggerLost: (() => void) | undefined;
      const host = createSqlHost(
        driversWith(async () =>
          makeDriver({
            onLost: (listener) => {
              triggerLost = listener;
            },
            run: async () => {
              triggerLost?.();
              return {
                columns: [{ name: 'id', type: 'INTEGER' }],
                next: async () => ({ rows: [{ id: 1 }], done: false }),
                close: async () => {
                  closing.resolve();
                  await releaseClose.promise;
                },
              };
            },
            cancel: async () => true,
          })
        )
      );
      const ac = new AbortController();
      const pending = host.handle(
        {
          type: 'execute',
          config: engineConfig('postgres'),
          runId: 'r-close-lost',
          sql: 'UPDATE t SET a = 1 RETURNING *',
          readWrite: true,
          window: { maxRows: 1, maxBytes: 1_000_000 },
        },
        ac.signal
      );
      await closing.promise;
      ac.abort();
      await Promise.resolve();
      releaseClose.resolve();
      const detail = await captureHostError(pending);
      expect(detail.outcomeUnknown).toBe(true);
    }
  });

  it('preserves step: tcp when HttpPostSendError wraps ECONNRESET or ETIMEDOUT, marking outcomeUnknown only on writes', async () => {
    for (const [label, cause] of [
      ['ECONNRESET', Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' })],
      ['ETIMEDOUT', Object.assign(new Error('No answer from the server.'), { code: 'ETIMEDOUT' })],
    ] as const) {
      for (const [sql, readWrite, expectUnknown] of [
        ['UPDATE t SET a = 1', true, true],
        ['SELECT 1', false, false],
      ] as const) {
        const host = createSqlHost(
          driversWith(async () =>
            makeDriver({
              run: async () => {
                throw new HttpPostSendError(cause.message, { cause });
              },
            })
          )
        );
        const detail = await captureHostError(
          host.handle({
            type: 'execute',
            config: engineConfig('libsql'),
            runId: `${label}-${readWrite}`,
            sql,
            readWrite,
            window: DEFAULT_WINDOW,
          })
        );
        expect(detail.step).toBe('tcp');
        expect(detail.outcomeUnknown).toBe(expectUnknown ? true : undefined);
      }
    }
  });

  it('never triggers cancel() or restart when signal aborts during pending rows.close() after ECONNRESET, onLost, or confirmed readPage sql-error', async () => {
    // (a) ECONNRESET on a write while rows.close() is pending and cancel() returns false
    {
      const closing = deferred<void>();
      const releaseClose = deferred<void>();
      const cancel = vi.fn(async () => false);
      const host = createSqlHost(
        driversWith(async () =>
          makeDriver({
            run: async () => ({
              columns: [{ name: 'id', type: 'INTEGER' }],
              next: async () => {
                throw Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' });
              },
              close: async () => {
                closing.resolve();
                await releaseClose.promise;
              },
            }),
            cancel,
          })
        )
      );
      const ac = new AbortController();
      const pending = host.handle(
        { type: 'execute', config: engineConfig('postgres'), runId: 'r-close-rst', sql: 'UPDATE t SET a = 1 RETURNING *', readWrite: true, window: DEFAULT_WINDOW },
        ac.signal
      );
      await closing.promise;
      ac.abort();
      await Promise.resolve();
      releaseClose.resolve();
      const detail = await captureHostError(pending);
      expect(detail.outcomeUnknown).toBe(true);
      expect(detail.restart).toBeUndefined();
      expect(cancel).not.toHaveBeenCalled();
    }

    // (a2) onLost before incomplete page while rows.close() is pending and cancel() returns false
    {
      const closing = deferred<void>();
      const releaseClose = deferred<void>();
      const cancel = vi.fn(async () => false);
      let triggerLost: (() => void) | undefined;
      const host = createSqlHost(
        driversWith(async () =>
          makeDriver({
            onLost: (listener) => {
              triggerLost = listener;
            },
            run: async () => {
              triggerLost?.();
              return {
                columns: [{ name: 'id', type: 'INTEGER' }],
                next: async () => ({ rows: [{ id: 1 }], done: false }),
                close: async () => {
                  closing.resolve();
                  await releaseClose.promise;
                },
              };
            },
            cancel,
          })
        )
      );
      const ac = new AbortController();
      const pending = host.handle(
        {
          type: 'execute',
          config: engineConfig('postgres'),
          runId: 'r-close-lost-norestart',
          sql: 'UPDATE t SET a = 1 RETURNING *',
          readWrite: true,
          window: { maxRows: 1, maxBytes: 1_000_000 },
        },
        ac.signal
      );
      await closing.promise;
      ac.abort();
      await Promise.resolve();
      releaseClose.resolve();
      const detail = await captureHostError(pending);
      expect(detail.outcomeUnknown).toBe(true);
      expect(detail.restart).toBeUndefined();
      expect(cancel).not.toHaveBeenCalled();
    }

    // (b) confirmed readPage sql-error on a write while rows.close() is pending and cancel() returns false
    {
      const closing = deferred<void>();
      const releaseClose = deferred<void>();
      const cancel = vi.fn(async () => false);
      const host = createSqlHost(
        driversWith(async () =>
          makeDriver({
            run: async () => ({
              columns: [{ name: 'id', type: 'INTEGER' }],
              next: async () => {
                throw new Error('division by zero');
              },
              close: async () => {
                closing.resolve();
                await releaseClose.promise;
              },
            }),
            cancel,
          })
        )
      );
      const ac = new AbortController();
      const pending = host.handle(
        { type: 'execute', config: engineConfig('postgres'), runId: 'r-close-sqlerr', sql: 'UPDATE t SET a = 1 RETURNING *', readWrite: true, window: DEFAULT_WINDOW },
        ac.signal
      );
      await closing.promise;
      ac.abort();
      await Promise.resolve();
      releaseClose.resolve();
      const detail = await captureHostError(pending);
      expect(detail.restart).toBeUndefined();
      expect(detail.outcomeUnknown).toBeUndefined();
      expect(cancel).not.toHaveBeenCalled();
    }
  });
});
