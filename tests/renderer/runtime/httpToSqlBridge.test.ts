import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { HttpResponseV1 } from '../../../src/shared/httpWorkspaceSchema';
import { createBlankSqlQuery } from '../../../src/shared/sqlWorkspace';
import { useEditorStore } from '../../../src/renderer/stores/editorStore';
import { useLicenseStore } from '../../../src/renderer/stores/licenseStore';
import {
  resetWorkspaceSqlStoreForTests,
  useWorkspaceSqlStore,
} from '../../../src/renderer/stores/workspaceSqlStore';

const { importFileAsTableMock, getDuckDbEngineMock, notices } = vi.hoisted(() => ({
  importFileAsTableMock: vi.fn(),
  getDuckDbEngineMock: vi.fn(),
  notices: {
    success: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
  },
}));

vi.mock('../../../src/renderer/runtime/duckdbClient', () => ({
  getDuckDbEngine: getDuckDbEngineMock,
  importFileAsTable: importFileAsTableMock,
}));

vi.mock('../../../src/renderer/utils/statusNotice', () => ({
  pushSuccessNotice: notices.success,
  pushErrorNotice: notices.error,
  pushInfoNotice: notices.info,
  pushWarningNotice: vi.fn(),
}));

import { queryHttpResponseInSql } from '../../../src/renderer/runtime/httpToSqlBridge';

function makeResponse(overrides: Partial<HttpResponseV1> = {}): HttpResponseV1 {
  return {
    version: 1,
    kind: 'success',
    status: 200,
    statusText: 'OK',
    url: 'https://api.github.com/repos/duckdb/duckdb/releases',
    finalUrl: 'https://api.github.com/repos/duckdb/duckdb/releases',
    headers: [],
    body: JSON.stringify([{ id: 1, tag_name: 'v2.0.0' }]),
    contentType: 'application/json',
    sizeBytes: 34,
    durationMs: 12,
    tooLarge: false,
    redactedHeaders: [],
    recordedAt: '2026-12-04T00:00:00.000Z',
    ...overrides,
  };
}

describe('queryHttpResponseInSql', () => {
  let existingTables: string[] = [];

  beforeEach(() => {
    existingTables = [];
    importFileAsTableMock.mockReset().mockResolvedValue({ tableName: 'releases', rowCount: 3 });
    getDuckDbEngineMock.mockReset().mockResolvedValue({
      connect: async () => ({
        query: async () => ({
          rows: existingTables.map((name) => ({ table_name: name })),
          columns: [],
          rowCount: existingTables.length,
          tooLarge: false,
        }),
        close: async () => undefined,
      }),
    });
    notices.success.mockClear();
    notices.error.mockClear();
    notices.info.mockClear();
    useEditorStore.setState({ tabs: [], activeTabId: null });
    useLicenseStore.setState({ token: null, status: { kind: 'free' }, lastVerifiedAt: null });
    resetWorkspaceSqlStoreForTests();
  });

  it('imports into a deduplicated Local table and opens a Local scratch even when a remote tab was active', async () => {
    existingTables = ['releases'];
    useWorkspaceSqlStore
      .getState()
      .createQuery({ ...createBlankSqlQuery({ id: 'q_remote', name: 'Remote' }), connectionId: 'c_prod' });

    const outcome = await queryHttpResponseInSql({ response: makeResponse() });

    expect(outcome).toEqual({
      ok: true,
      tableName: 'releases_2',
      rowCount: 3,
      openedScratch: true,
    });
    expect(importFileAsTableMock).toHaveBeenCalledWith(
      expect.objectContaining({
        tableName: 'releases_2',
        format: 'json',
      })
    );
    const sqlState = useWorkspaceSqlStore.getState();
    const active = sqlState.queries.find((q) => q.id === sqlState.activeQueryId);
    expect(active?.name).toBe('releases_2');
    expect(active?.connectionId).toBeUndefined();
    expect(active?.query).toBe('SELECT *\nFROM "releases_2"\nLIMIT 100;');
    expect(useEditorStore.getState().tabs.some((t) => t.kind === 'sql')).toBe(true);
    expect(notices.success).toHaveBeenCalledWith('httpWorkspace.response.queryInSqlSuccess', {
      values: { table: 'releases_2', count: 3 },
    });
  });

  it('quotes reserved SQL keyword table names and respects the Free 3-tab ceiling', async () => {
    // Fill Free 3-tab budget with 3 existing SQL tabs
    for (const id of ['q1', 'q2', 'q3']) {
      useWorkspaceSqlStore.getState().createQuery(createBlankSqlQuery({ id, name: id }));
    }

    const outcome = await queryHttpResponseInSql({
      response: makeResponse({ url: 'https://api.example.com/order' }),
    });

    expect(outcome).toEqual({
      ok: true,
      tableName: 'order',
      rowCount: 3,
      openedScratch: false,
    });
    expect(useWorkspaceSqlStore.getState().openQueryIds).toHaveLength(3);
  });

  it('reports error and empty notices cleanly when DuckDB import fails or payload has 0 rows', async () => {
    importFileAsTableMock.mockRejectedValueOnce(new Error('disk full'));
    const failed = await queryHttpResponseInSql({ response: makeResponse() });
    expect(failed).toEqual({ ok: false, reason: 'import-failed' });
    expect(notices.error).toHaveBeenCalledWith('httpWorkspace.response.queryInSqlFailed', {
      values: { detail: 'disk full' },
    });

    const empty = await queryHttpResponseInSql({
      response: makeResponse({ body: JSON.stringify({ data: [], page: 1 }) }),
    });
    expect(empty).toEqual({ ok: false, reason: 'empty-rows' });
    expect(notices.info).toHaveBeenCalledWith('httpWorkspace.response.queryInSqlEmpty');
  });
});
