// @vitest-environment node
/**
 * Real `@duckdb/node-api` tests for duplicate-column profile (`SUMMARIZE`) and
 * case-colliding full `COPY` export guards.
 */

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHost, inProcessTransport } from '@electron-stagewright/host-supervisor';
import { reviveSqlHostError, SQL_HOST_ERROR_DETAIL } from '../../../src/main/sqlHost/hostError';
import { createSqlLocalEngine, type SqlLocalEngine } from '../../../src/main/sqlLocal/engine';
import {
  SQL_LOCAL_OPERATIONS,
  SQL_LOCAL_STREAMS,
  type SqlLocalOps,
} from '../../../src/main/sqlLocal/protocol';
import { createSqlLocalService, type SqlLocalService } from '../../../src/main/sqlLocal/service';
import {
  __setDuckDbEngineFactoryForTests,
  executeQuery,
  type DuckDbEngineHandle,
} from '../../../src/renderer/runtime/duckdbClient';
import { SqlExportError, copyQueryToBytes } from '../../../src/renderer/runtime/duckdbExport';
import { openNativeEngine } from '../../../src/renderer/runtime/duckdbNativeEngine';
import {
  buildColumnProfileQuery,
  profileSqlQuery,
} from '../../../src/renderer/runtime/sqlColumnProfile';
import type { SqlLocalBridge } from '../../../src/shared/sqlLocal';
import { assignColumnKeys, columnKey } from '../../../src/shared/sqlWorkspace';

let native: DuckDbEngineHandle;
let localEngine: SqlLocalEngine;
let localService: SqlLocalService;
let tempDir: string;

beforeAll(async () => {
  tempDir = await mkdtemp(path.join(tmpdir(), 'lingua-profile-real-'));
  localEngine = createSqlLocalEngine(() => import('@duckdb/node-api'));
  localService = createSqlLocalService({
    root: tempDir,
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
  const owner = 1;
  const bridge: SqlLocalBridge = {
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
    terminate: (engineId) => localService.terminate(owner, engineId, false),
    clearDatabase: async () => ({ ok: true, value: null }),
    databaseBytes: async () => ({ ok: true, value: 0 }),
  };
  native = (await openNativeEngine(bridge, false, () => undefined)).handle;
  __setDuckDbEngineFactoryForTests(async () => native);
}, 30_000);

afterAll(async () => {
  __setDuckDbEngineFactoryForTests(null);
  await native?.terminate();
  await localService?.dispose();
  if (tempDir) await rm(tempDir, { recursive: true, force: true });
});

describe('real DuckDB duplicate-column profiling and case-colliding export guards', () => {
  it('profiles each duplicate column independently instead of repeating the first column stats', async () => {
    const sql = "SELECT 1 AS id, 'Ada' AS id";
    const queryRes = await executeQuery(sql);
    expect(queryRes.status).toBe('success');

    const outcome = await profileSqlQuery(sql, { columns: queryRes.columns });
    expect(outcome.status).toBe('success');
    if (outcome.status !== 'success') return;
    expect(outcome.profiles).toHaveLength(2);
    expect(outcome.profiles[0]).toMatchObject({
      columnName: 'id (#1)',
      min: '1',
      max: '1',
    });
    expect(outcome.profiles[1]).toMatchObject({
      columnName: 'id (#2)',
      min: 'Ada',
      max: 'Ada',
    });
  });

  it('refuses profiling when column keys collide case-insensitively or are empty', async () => {
    const caseCols = assignColumnKeys([
      { name: 'id', type: 'INTEGER' },
      { name: 'ID', type: 'INTEGER' },
    ]);
    expect(buildColumnProfileQuery('SELECT 1 AS id, 2 AS ID', caseCols)).toBeNull();
    await expect(
      profileSqlQuery('SELECT 1 AS id, 2 AS ID', { columns: caseCols })
    ).resolves.toEqual({ status: 'not-profileable' });

    const emptyCols = assignColumnKeys([
      { name: '', type: 'INTEGER' },
      { name: '', type: 'INTEGER' },
    ]);
    expect(buildColumnProfileQuery('SELECT 1, 2', emptyCols)).toBeNull();
    await expect(profileSqlQuery('SELECT 1, 2', { columns: emptyCols })).resolves.toEqual({
      status: 'not-profileable',
    });
  });

  it('rejects full COPY when columnKeys collide case-insensitively instead of silently renaming columns', async () => {
    const sql = 'SELECT 1 AS id, 2 AS ID, 3 AS id';
    const queryRes = await executeQuery(sql);
    expect(queryRes.columns.map(columnKey)).toEqual(['id', 'ID', 'id_1']);

    const err = await copyQueryToBytes(sql, 'FORMAT json, ARRAY true', 'json', {
      columnKeys: queryRes.columns.map(columnKey),
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SqlExportError);
    expect((err as SqlExportError).status).toBe('unsupported');
  });
});
