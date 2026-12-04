import { renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { executeQuery, exportCapsuleOnDemand } = vi.hoisted(() => ({
  executeQuery: vi.fn(),
  exportCapsuleOnDemand: vi.fn(),
}));
vi.mock('../../../src/renderer/runtime/duckdbClient', async importOriginal => ({
  ...(await importOriginal<object>()),
  executeQuery,
}));
vi.mock('../../../src/renderer/components/Editor/runCapsuleExportLoader', () => ({
  exportCapsuleOnDemand,
}));
vi.mock('../../../src/renderer/runtime/sqlResponseCapsule', () => ({
  buildSqlResponseCapsule: async (input: { query: { query: string }; platform: string }) => ({
    sql: input.query.query,
    platform: input.platform,
  }),
}));

import { useSqlResultHandoffs } from '../../../src/renderer/hooks/useSqlResultHandoffs';
import { useEditorStore } from '../../../src/renderer/stores/editorStore';
import { useUIStore } from '../../../src/renderer/stores/uiStore';
import type { SqlResponseV1 } from '../../../src/shared/sqlWorkspace';

const response: SqlResponseV1 = {
  version: 1,
  status: 'success',
  rows: [{ city: 'Lima', orders: '7' }],
  columns: [
    { name: 'city', type: 'Utf8' },
    { name: 'orders', type: 'Int64' },
  ],
  rowCount: 1,
  durationMs: 3,
  tooLarge: false,
  statementCount: 1,
  recordedAt: '2026-10-20T00:00:00.000Z',
};

function handoffs(
  sql: string | undefined,
  onTableCreated = vi.fn(),
  tableName?: string
) {
  return renderHook(() =>
    useSqlResultHandoffs({
      response,
      source:
        sql === undefined
          ? undefined
          : tableName !== undefined
            ? { origin: 'table', sql, tableName }
            : { origin: 'editor', sql },
      query: undefined,
      existingTableNames: ['cities', 'result'],
      timeoutMs: 1000,
      onTableCreated,
    })
  ).result.current;
}

import { MAX_QUERY_BYTES } from '../../../src/shared/sqlWorkspace';

describe('SQL result hand-offs', () => {
  beforeEach(() => {
    executeQuery.mockReset();
    exportCapsuleOnDemand.mockReset();
    useEditorStore.setState({ tabs: [], activeTabId: null });
    useUIStore.setState({ statusNotice: null });
  });

  it('re-runs the source without the comments around it, and not a source near the size cap', async () => {
    executeQuery.mockResolvedValue({ status: 'success' });
    const commented = handoffs('-- top cities\nSELECT city FROM cities; -- done');
    await commented.saveAsTable!.onSave('top');
    expect(executeQuery.mock.calls[0]?.[0]).toBe('CREATE TABLE "top" AS SELECT city FROM cities;');
    const nearCap = `SELECT '${'x'.repeat(MAX_QUERY_BYTES - 60)}' AS v`;
    expect(handoffs(nearCap).saveAsTable).toBeUndefined();
    expect(handoffs(nearCap).fullResult).toBeUndefined();
  });

  it('saves a single read query as a new table and refreshes the Explorer', async () => {
    executeQuery.mockResolvedValue({ status: 'success' });
    const onTableCreated = vi.fn();
    const result = handoffs('SELECT city FROM cities;', onTableCreated);
    expect(result.saveAsTable?.suggestedName).toBe('result_2');
    await expect(result.saveAsTable!.onSave('top cities')).resolves.toBe(true);
    expect(executeQuery).toHaveBeenCalledWith(
      'CREATE TABLE "top cities" AS SELECT city FROM cities;',
      {
        timeoutMs: 1000,
      }
    );
    expect(onTableCreated).toHaveBeenCalledOnce();
  });

  it('never offers to replace an opened table with its own preview rows', async () => {
    const result = renderHook(() =>
      useSqlResultHandoffs({
        response,
        source: { origin: 'table', sql: 'SELECT * FROM "cities" LIMIT 100', tableName: 'cities' },
        query: undefined,
        existingTableNames: ['cities', 'result'],
        replaceableTableNames: ['cities', 'result'],
        timeoutMs: 1000,
        onTableCreated: vi.fn(),
      })
    ).result.current;
    expect(result.saveAsTable?.replaceableNames).toEqual(['result']);
    await expect(result.saveAsTable!.onSave('CITIES', { replace: true })).resolves.toBe(false);
    expect(executeQuery).not.toHaveBeenCalled();
    expect(useUIStore.getState().statusNotice?.messageKey).toBe('sqlWorkspace.import.nameTaken');
  });

  it('offers no Save as table for a mutating or unknown source', () => {
    expect(handoffs('DELETE FROM cities').saveAsTable).toBeUndefined();
    expect(handoffs(undefined).saveAsTable).toBeUndefined();
    expect(handoffs(undefined).onSaveCapsule).toBeUndefined();
  });

  it('opens a Python tab with the rows as dicts', () => {
    handoffs('SELECT 1').onSendToPython!(response.rows);
    const tab = useEditorStore.getState().tabs[0]!;
    expect(tab.language).toBe('python');
    expect(tab.content).toContain('{"city": "Lima", "orders": 7}');
    expect(useUIStore.getState().statusNotice?.messageKey).toBe('sqlWorkspace.handoff.pythonSent');
  });

  it('copies a run capsule built from the SQL behind the rows', async () => {
    exportCapsuleOnDemand.mockResolvedValue(true);
    handoffs('SELECT city FROM cities').onSaveCapsule!();
    await waitFor(() =>
      expect(exportCapsuleOnDemand).toHaveBeenCalledWith({ sql: 'SELECT city FROM cities', platform: 'web' })
    );
  });

  it('labels the copied capsule desktop when the preload reports an OS platform', async () => {
    exportCapsuleOnDemand.mockResolvedValue(true);
    (window as unknown as { lingua?: unknown }).lingua = { platform: 'darwin' };
    try {
      handoffs('SELECT 1').onSaveCapsule!();
      await waitFor(() =>
        expect(exportCapsuleOnDemand).toHaveBeenCalledWith({ sql: 'SELECT 1', platform: 'desktop' })
      );
    } finally {
      delete (window as unknown as { lingua?: unknown }).lingua;
    }
  });

  it('keeps a table name with line breaks inside the Python header comment', () => {
    handoffs('SELECT 1', vi.fn(), 'x\nimport js\n#').onSendToPython!(response.rows);
    const [header, second] = useEditorStore.getState().tabs[0]!.content.split('\n');
    expect(header).toBe('# Rows from x import js #: 1 of 1');
    expect(second).toBe('rows = [');
  });

  it('offers Copy to Local only for one statement that reads on the connection the result came from', () => {
    (window as { lingua?: unknown }).lingua = { platform: 'darwin', db: {} };
    const remote = { ...response, engine: 'postgres' as const };
    const copy = (sql: string, engine: 'postgres' | 'd1' = 'postgres') =>
      renderHook(() =>
        useSqlResultHandoffs({
          response: remote,
          copySource: { connectionId: 'c_dev', connectionName: 'orders-dev', sql, name: 'result', engine },
          source: { origin: 'editor', sql },
          query: undefined,
          existingTableNames: ['result'],
          timeoutMs: 1000,
          onTableCreated: vi.fn(),
        })
      ).result.current.saveAsTable;
    try {
      expect(copy('SELECT * FROM orders;')).toMatchObject({ copy: true, suggestedName: 'result_2' });
      expect(copy("UPDATE orders SET city = 'Lima'")).toBeUndefined();
      expect(copy('SELECT 1; SELECT 2')).toBeUndefined();
      // The connection's own engine decides: D1 reads only SELECT, WITH or VALUES.
      expect(copy('PRAGMA table_list', 'd1')).toBeUndefined();
    } finally {
      delete (window as { lingua?: unknown }).lingua;
    }
  });
});
