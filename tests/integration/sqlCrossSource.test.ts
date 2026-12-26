import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { DuckDBInstance } from '@duckdb/node-api';
import { createHost, inProcessTransport } from '@electron-stagewright/host-supervisor';
import { afterAll, beforeAll, describe, expect, it, vi, type Mock } from 'vitest';
import { createConnectionCatalog } from '../../src/main/sqlConnectionCatalog';
import { createCrossSourceStager } from '../../src/main/sqlCrossSource';
import { createSqlDbService } from '../../src/main/sqlDbService';
import type { DriverFactory } from '../../src/main/sqlHost/driver';
import { createDuckdbDriver } from '../../src/main/sqlHost/duckdb';
import { createSqlHost } from '../../src/main/sqlHost/host';
import { reviveSqlHostError, SQL_HOST_ERROR_DETAIL } from '../../src/main/sqlHost/hostError';
import { SQL_HOST_OPERATIONS, type SqlHostOps } from '../../src/main/sqlHost/protocol';
import { openSqlite } from '../../src/main/sqlHost/sqlite';
import { createSqlLocalEngine } from '../../src/main/sqlLocal/engine';
import { SQL_LOCAL_OPERATIONS, SQL_LOCAL_STREAMS, type SqlLocalOps } from '../../src/main/sqlLocal/protocol';
import { createSqlLocalService } from '../../src/main/sqlLocal/service';
import { toSqlResponse } from '../../src/renderer/hooks/useSqlRunner';
import { __setDuckDbEngineFactoryForTests } from '../../src/renderer/runtime/duckdbClient';
import { openNativeEngine } from '../../src/renderer/runtime/duckdbNativeEngine';
import {
  executeCrossSourceQuery,
  executeCrossSourceSqlScript,
} from '../../src/renderer/runtime/sqlCrossSourceClient';
import { buildSqlResponseCapsule } from '../../src/renderer/runtime/sqlResponseCapsule';
import { useSqlConnectionsStore } from '../../src/renderer/stores/sqlConnectionsStore';
import type { SqlDbBridge, SqlDbStageRemoteRequest, SqlDbStageRemoteResult } from '../../src/shared/sqlDb';
import type { SqlLocalBridge } from '../../src/shared/sqlLocal';
import { isRemoteSqlResponse } from '../../src/shared/sqlWorkspace';

const unused: DriverFactory = async () => {
  throw new Error('unused');
};

describe('Cross-source SQL queries (remote(connection, query) across SQLite + .duckdb + Local DuckDB)', () => {
  let root = '';
  let sqlitePath = '';
  let warehouseDuckPath = '';
  let mountedDir = '';
  let localRoot = '';
  let disposeAll: () => Promise<void> = async () => undefined;

  let dbBridge!: SqlDbBridge;
  let stageSpy!: Mock<(request: SqlDbStageRemoteRequest) => Promise<SqlDbStageRemoteResult>>;

  beforeAll(async () => {
    root = mkdtempSync(path.join(tmpdir(), 'lingua-cross-source-int-'));
    sqlitePath = path.join(root, 'app_prod.sqlite');
    warehouseDuckPath = path.join(root, 'warehouse.duckdb');
    mountedDir = path.join(root, 'mounted');
    localRoot = path.join(root, 'sql-local');
    mkdirSync(mountedDir, { recursive: true });

    // 1. Seed SQLite (`app_prod`)
    const sqlite = new DatabaseSync(sqlitePath);
    sqlite.exec(`
      CREATE TABLE orgs (id INTEGER PRIMARY KEY, name TEXT NOT NULL, plan TEXT NOT NULL, active INTEGER NOT NULL);
      INSERT INTO orgs VALUES (1, 'Acme', 'enterprise', 1), (2, 'Globex', 'pro', 1), (3, 'Dormant', 'free', 0);
    `);
    sqlite.close();

    // 2. Seed external `.duckdb` connection (`warehouse`) + a local Parquet file inside `mountedDir`
    const duckSeed = await DuckDBInstance.create(warehouseDuckPath);
    const duckConn = await duckSeed.connect();
    await duckConn.run(`
      CREATE TABLE subscriptions (org_id INTEGER, mrr_usd DECIMAL(10,2));
      INSERT INTO subscriptions VALUES (1, 1250.50), (2, 490.00), (3, 99.00);
      CREATE TABLE big_series AS SELECT i::INTEGER AS seq, ('row-' || i) AS label FROM range(1, 10501) t(i);
    `);
    const parquetPath = path.join(mountedDir, 'events.parquet').replaceAll("'", "''");
    await duckConn.run(`
      COPY (
        SELECT 101 AS event_id, 1 AS org_id, 'CO' AS country
        UNION ALL SELECT 102, 1, 'CO'
        UNION ALL SELECT 103, 2, 'MX'
        UNION ALL SELECT 104, 3, 'US'
      ) TO '${parquetPath}' (FORMAT PARQUET);
    `);
    duckConn.closeSync();
    duckSeed.closeSync();

    // 3. Wire real `sqlHost` + `SqlDbService` + `SqlLocalService` + `CrossSourceStager` via `inProcessTransport`
    const sqlHostImpl = createSqlHost({
      postgres: unused,
      mysql: unused,
      sqlite: openSqlite,
      duckdb: createDuckdbDriver(),
      sqlserver: unused,
      clickhouse: unused,
      libsql: unused,
      neon: unused,
      d1: unused,
    });
    const sqlHostSupervisor = createHost<SqlHostOps>({
      operations: SQL_HOST_OPERATIONS,
      transport: inProcessTransport<SqlHostOps>({
        operations: SQL_HOST_OPERATIONS,
        start: () => sqlHostImpl.handlers,
        errors: SQL_HOST_ERROR_DETAIL,
      }),
      errors: { revive: reviveSqlHostError },
    });

    const secretsMap = new Map<string, string>();
    const dbService = createSqlDbService({
      catalog: createConnectionCatalog(path.join(root, 'connections.json')),
      secrets: {
        status: () => ({ mode: 'session' }),
        get: async (id) => secretsMap.get(id) ?? null,
        has: async (id) => secretsMap.has(id),
        set: async (id, val) => {
          secretsMap.set(id, val);
          return { ok: true, mode: 'session' };
        },
        delete: async (id) => secretsMap.delete(id),
        list: async () => [...secretsMap.keys()],
      },
      host: sqlHostSupervisor,
      tier: async () => 'pro',
      blockedPath: () => null,
    });

    await dbService.save(
      { name: 'app_prod', engine: 'sqlite', path: sqlitePath, readOnly: true, env: 'prod', passwordMode: 'none' },
      undefined,
      undefined
    );
    await dbService.save(
      { name: 'warehouse', engine: 'duckdb', path: warehouseDuckPath, readOnly: true, passwordMode: 'none' },
      undefined,
      undefined
    );

    const localEngine = createSqlLocalEngine(() => import('@duckdb/node-api'));
    const localService = createSqlLocalService({
      root: localRoot,
      available: () => true,
      createHost: () =>
        createHost<SqlLocalOps>({
          operations: SQL_LOCAL_OPERATIONS,
          streams: SQL_LOCAL_STREAMS,
          transport: inProcessTransport<SqlLocalOps>({
            operations: SQL_LOCAL_OPERATIONS,
            streams: SQL_LOCAL_STREAMS,
            start: () => localEngine.handlers,
            errors: SQL_HOST_ERROR_DETAIL,
          }),
          errors: { revive: reviveSqlHostError },
        }),
    });

    const owner = 11;
    await localService.mountFolder(owner, {
      path: mountedDir,
      realPath: realpathSync(mountedDir),
    });

    const stager = createCrossSourceStager({
      dbService,
      getLocalService: () => localService,
    });
    stageSpy = vi.fn<(request: SqlDbStageRemoteRequest) => Promise<SqlDbStageRemoteResult>>((req) =>
      stager.stageRemote(owner, req)
    );

    const localBridge: SqlLocalBridge = {
      status: async () => localService.status(),
      open: (persist) => localService.open(owner, persist),
      connect: (engineId) => localService.connect(owner, engineId),
      query: (connectionId, sql) => localService.query(owner, connectionId, sql),
      stream: (connectionId, sql) => localService.stream(owner, connectionId, sql),
      next: (streamId) => localService.next(owner, streamId),
      cancel: (connectionId) => localService.cancel(owner, connectionId),
      closeConnection: (connectionId) => localService.closeConnection(owner, connectionId),
      registerFile: (engineId, name, bytes) => localService.registerFile(owner, engineId, name, bytes),
      registerEmptyFile: (engineId, name) => localService.registerEmptyFile(owner, engineId, name),
      dropFile: (engineId, name) => localService.dropFile(owner, engineId, name),
      readFile: (engineId, name) => localService.readFile(owner, engineId, name),
      terminate: (engineId, force) => localService.terminate(owner, engineId, force),
      clearDatabase: () => localService.clearDatabase(),
      databaseBytes: () => localService.databaseBytes(),
    };

    dbBridge = {
      catalog: () => dbService.catalog(),
      save: (d, id, pw, sshPw) => dbService.save(d, id, pw, sshPw),
      delete: (id) => dbService.remove(id),
      openAdhoc: (d, pw, sshPw) => dbService.openAdhoc(d, pw, sshPw),
      sessionPassword: (id, pw, kind) => dbService.sessionPassword(id, pw, kind),
      trustHostKey: async () => ({ ok: true }),
      sshInfo: async () => ({ config: null, agent: { available: false } }),
      test: (t) => dbService.test(t),
      execute: (runId, connId, sql, opts) => dbService.execute(owner, runId, connId, sql, opts),
      fetch: (runId, limit, maxBytes) => dbService.fetch(owner, runId, limit, maxBytes),
      cancel: (runId) => dbService.cancel(owner, runId),
      closeRun: async (runId) => {
        await dbService.closeRun(owner, runId);
        return { ok: true };
      },
      estimate: (connId, sql) => dbService.estimate(connId, sql),
      pickFile: async () => ({ canceled: true }),
      introspect: (connId, req) => dbService.introspect(connId, req),
      importFile: async () => ({ canceled: true }),
      importEnv: async () => ({ canceled: true }),
      exportCatalog: async () => ({ canceled: true }),
      applyEdits: (connId, tbl, ch, cn) => dbService.applyEdits(connId, tbl, ch, cn),
      stageRemote: stageSpy,
      cancelStageRemote: (stageId) => stager.cancelStageRemote(owner, stageId),
    };

    (globalThis as unknown as { window: { lingua: { platform: string; db: SqlDbBridge; sqlLocal: SqlLocalBridge } } }).window = {
      ...(globalThis as unknown as { window?: object }).window,
      lingua: {
        ...((globalThis as unknown as { window?: { lingua?: object } }).window?.lingua ?? {}),
        platform: 'darwin',
        db: dbBridge,
        sqlLocal: localBridge,
      },
    } as never;

    const nativeHandle = (await openNativeEngine(localBridge, false, () => undefined)).handle;
    __setDuckDbEngineFactoryForTests(async () => nativeHandle);
    await useSqlConnectionsStore.getState().refresh();

    disposeAll = async () => {
      __setDuckDbEngineFactoryForTests(null);
      await localService.dispose();
      await localEngine.dispose();
      await sqlHostSupervisor.close().catch(() => undefined);
      await sqlHostImpl.dispose();
    };
  });

  afterAll(async () => {
    await disposeAll();
    if (root) rmSync(root, { recursive: true, force: true });
  });

  it('joins SQLite + external .duckdb + mounted Parquet in one Local SQL query without crossing remote rows over renderer IPC', async () => {
    stageSpy.mockClear();
    const sql = `
      SELECT
        e.country,
        o.plan,
        count(*)::INTEGER AS event_count,
        max(w.mrr_usd) AS mrr_usd
      FROM 'events.parquet' e
      JOIN remote('app_prod', 'SELECT id, plan FROM orgs WHERE active = 1') o
        ON o.id = e.org_id
      JOIN remote('warehouse', 'SELECT org_id, mrr_usd FROM subscriptions') w
        ON w.org_id = o.id
      GROUP BY 1, 2
      ORDER BY mrr_usd DESC
    `;

    const outcomes = await executeCrossSourceSqlScript([sql], { timeoutMs: 15_000, keepCursor: true });
    expect(outcomes).toHaveLength(1);
    const outcome = outcomes[0]!;
    expect(outcome.errorMessage).toBeUndefined();
    expect(outcome.status).toBe('success');
    expect(outcome.fromConnection).toBe(true);
    expect(outcome.rows).toEqual([
      { country: 'CO', plan: 'enterprise', event_count: 2, mrr_usd: '1250.50' },
      { country: 'MX', plan: 'pro', event_count: 1, mrr_usd: '490.00' },
    ]);

    // Verify `stageRemote` returned ONLY metadata (zero row arrays crossed IPC to the renderer!).
    expect(stageSpy).toHaveBeenCalledTimes(2);
    for (const result of stageSpy.mock.results) {
      const value = await result.value;
      expect(value).toMatchObject({ ok: true });
      expect('rows' in value).toBe(false);
    }

    // Verify all temporary `lingua_remote_*.ndjson` staging files were dropped immediately.
    const ownerFilesDir = path.join(localRoot, 'files', '11');
    expect(readdirSync(ownerFilesDir).filter((f) => f.startsWith('lingua_remote_'))).toEqual([]);

    // Verify privacy: response is marked remote so rows are redacted from Run Capsules.
    const response = toSqlResponse(outcome);
    expect(isRemoteSqlResponse(response)).toBe(true);
    const capsule = await buildSqlResponseCapsule({
      appVersion: '2.5.0',
      platform: 'desktop',
      query: {
        version: 1,
        id: '00000000-0000-4000-8000-000000000077',
        name: 'Cross-source MRR',
        query: sql,
        createdAt: '2026-12-04T00:00:00.000Z',
        updatedAt: '2026-12-04T00:00:00.000Z',
      },
      response,
    });
    expect(capsule.result.stdout).toBeUndefined();
    expect(JSON.stringify(capsule)).not.toContain('1250.50');
  });

  it('keeps staged files alive while a >10000-row stream cursor is open and drops them on close', async () => {
    const outcomes = await executeCrossSourceSqlScript(
      ["SELECT seq, label FROM remote('warehouse', 'SELECT seq, label FROM big_series ORDER BY seq')"],
      { timeoutMs: 15_000, keepCursor: true }
    );
    const outcome = outcomes[0]!;
    expect(outcome.errorMessage).toBeUndefined();
    expect(outcome.status).toBe('too-large');
    expect(outcome.rows.length).toBeGreaterThan(0);
    expect(outcome.rows.length).toBeLessThan(10_500);
    expect(outcome.cursor).toBeDefined();

    try {
      const page = await outcome.cursor!.next(5_000);
      expect(outcome.rows.length + page.rows.length).toBe(10_500);
      expect(page.done).toBe(true);
    } finally {
      await outcome.cursor?.close();
    }

    const ownerFilesDir = path.join(localRoot, 'files', '11');
    expect(readdirSync(ownerFilesDir).filter((f) => f.startsWith('lingua_remote_'))).toEqual([]);
  });

  it('preserves exact column schema on 0-row remote results and blocks write attempts inside remote(...)', async () => {
    const emptyRes = await executeCrossSourceQuery(
      "SELECT id, plan FROM remote('app_prod', 'SELECT id, plan FROM orgs WHERE id = -999')"
    );
    expect(emptyRes.errorMessage).toBeUndefined();
    expect(emptyRes.status).toBe('success');
    expect(emptyRes.rows).toEqual([]);
    expect(emptyRes.columns.map((c) => c.name)).toEqual(['id', 'plan']);

    const blockedWrite = await executeCrossSourceQuery(
      "SELECT * FROM remote('app_prod', 'DELETE FROM orgs WHERE id = 1')"
    );
    expect(blockedWrite.status).toBe('sql-error');
    expect(blockedWrite.errorMessage).toMatch(/read-only/i);

    const checkUnchanged = await executeCrossSourceQuery(
      "SELECT count(*)::INTEGER AS n FROM remote('app_prod', 'SELECT id FROM orgs')"
    );
    expect(checkUnchanged.rows).toEqual([{ n: 3 }]);

    // Even when a saved connection is configured as writable (`readOnly: false`), `remote(...)` opens a dedicated `#xro` read-only session.
    const savedWritable = await dbBridge.save(
      { name: 'app_writable', engine: 'sqlite', path: sqlitePath, readOnly: false, passwordMode: 'none' },
      undefined,
      undefined
    );
    expect(savedWritable.ok).toBe(true);
    if (savedWritable.ok) {
      await useSqlConnectionsStore.getState().refresh();
      const writableRead = await executeCrossSourceQuery(
        "SELECT replace(name, 'me', 'ME') AS norm_name FROM remote('app_writable', 'SELECT name FROM orgs WHERE id = 1')"
      );
      expect(writableRead.errorMessage).toBeUndefined();
      expect(writableRead.status).toBe('success');
      expect(writableRead.rows).toEqual([{ norm_name: 'AcME' }]);

      await dbBridge.delete(savedWritable.connection.id);
      await useSqlConnectionsStore.getState().refresh();
    }
  });

  it('falls back cleanly to virtual-file staging when stageRemote IPC is absent (Web / WASM mode)', async () => {
    const savedStageRemote = dbBridge.stageRemote;
    delete dbBridge.stageRemote;
    try {
      const res = await executeCrossSourceQuery(
        "SELECT o.name, w.mrr_usd FROM remote('app_prod', 'SELECT id, name FROM orgs WHERE id = 1') o JOIN remote('warehouse', 'SELECT org_id, mrr_usd FROM subscriptions') w ON w.org_id = o.id"
      );
      expect(res.errorMessage).toBeUndefined();
      expect(res.status).toBe('success');
      expect(res.rows).toEqual([{ name: 'Acme', mrr_usd: '1250.50' }]);

      const ownerFilesDir = path.join(localRoot, 'files', '11');
      expect(readdirSync(ownerFilesDir).filter((f) => f.startsWith('lingua_remote_'))).toEqual([]);
    } finally {
      dbBridge.stageRemote = savedStageRemote;
    }
  });

  it('preserves distinct values when a remote() subquery returns repeated column names', async () => {
    const query =
      "SELECT id, id_2 FROM remote('app_prod', 'SELECT 10 AS id, 99 AS id')";
    const stagedIpc = await executeCrossSourceQuery(query);
    expect(stagedIpc.errorMessage).toBeUndefined();
    expect(stagedIpc.status).toBe('success');
    expect(stagedIpc.rows).toEqual([{ id: '10', id_2: '99' }]);

    const savedStageRemote = dbBridge.stageRemote;
    delete dbBridge.stageRemote;
    try {
      const stagedVirtual = await executeCrossSourceQuery(query);
      expect(stagedVirtual.errorMessage).toBeUndefined();
      expect(stagedVirtual.status).toBe('success');
      expect(stagedVirtual.rows).toEqual([{ id: '10', id_2: '99' }]);
    } finally {
      dbBridge.stageRemote = savedStageRemote;
    }
  });
});
