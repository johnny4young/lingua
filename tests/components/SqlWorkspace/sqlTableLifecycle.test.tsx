import { render, renderHook, screen, waitFor, act } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import i18next from 'i18next';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  resetWorkspaceSqlStoreForTests,
  useWorkspaceSqlStore,
} from '../../../src/renderer/stores/workspaceSqlStore';
import { SQL_WORKSPACE_STORAGE_KEY } from '../../../src/renderer/stores/sqlQueryTabCount';
import { SqlExplorer } from '../../../src/renderer/components/SqlWorkspace/SqlExplorer';
import { SqlExportDialog } from '../../../src/renderer/components/SqlWorkspace/SqlExportDialog';
import { SqlImportPreviewModal } from '../../../src/renderer/components/SqlWorkspace/SqlImportPreviewModal';
import { useSqlImport } from '../../../src/renderer/hooks/useSqlImport';

beforeEach(async () => {
  await i18next.changeLanguage('en');
  resetWorkspaceSqlStoreForTests();
});

describe('workspaceSqlStore table metadata & secret masking', () => {
  it('keeps tableSources and copiedTables mutually exclusive, case-insensitive, and masks secrets at rest', () => {
    const store = useWorkspaceSqlStore.getState();
    store.setTableSource('events', 'parquet');
    expect(useWorkspaceSqlStore.getState().tableSources).toEqual({ events: 'parquet' });

    // Replacing `EVENTS` via Copy to Local clears `tableSources.events`.
    store.setCopiedTable('EVENTS', {
      connectionId: 'conn-1',
      sql: "SET password = 'top-secret-password'",
    });
    expect(useWorkspaceSqlStore.getState().tableSources).toEqual({});
    expect(useWorkspaceSqlStore.getState().copiedTables['EVENTS']?.connectionId).toBe('conn-1');

    // Persisted JSON in localStorage masks the secret literal.
    const rawPersisted = localStorage.getItem(SQL_WORKSPACE_STORAGE_KEY) ?? '';
    expect(rawPersisted).not.toContain('top-secret-password');
    expect(rawPersisted).toContain('•••');

    // Renaming moves metadata to the new name; pruning canonicalizes case and drops deleted tables.
    useWorkspaceSqlStore.getState().renameTableMetadata('events', 'orgs_local');
    expect(useWorkspaceSqlStore.getState().copiedTables['orgs_local']?.connectionId).toBe('conn-1');
    expect(useWorkspaceSqlStore.getState().copiedTables['EVENTS']).toBeUndefined();

    useWorkspaceSqlStore.getState().pruneTableSources(['ORGS_LOCAL']);
    expect(Object.keys(useWorkspaceSqlStore.getState().copiedTables)).toEqual(['ORGS_LOCAL']);

    useWorkspaceSqlStore.getState().clearTableMetadata('orgs_local');
    expect(useWorkspaceSqlStore.getState().copiedTables).toEqual({});

    // Rejects prototype-polluting keys.
    useWorkspaceSqlStore.getState().setCopiedTable('__proto__', {
      connectionId: 'conn-1',
      sql: 'SELECT 1',
    });
    expect(Object.prototype.hasOwnProperty.call(useWorkspaceSqlStore.getState().copiedTables, '__proto__')).toBe(false);
    expect(({} as Record<string, unknown>)['connectionId']).toBeUndefined();
  });
});

describe('SqlExplorer table lifecycle actions', () => {
  it('exposes Refresh, single-fire inline Rename, and Drop for Local tables and views', async () => {
    const user = userEvent.setup();
    const onDropTable = vi.fn();
    const onRenameTable = vi.fn();
    const onRefreshTable = vi.fn();

    render(
      <SqlExplorer
        catalog={{
          tables: [
            {
              name: 'orgs_sqlite',
              sqlName: 'orgs_sqlite',
              kind: 'table',
              rowCount: 80,
              copiedFrom: { connection: 'app_prod', at: '2026-12-03T10:00:00.000Z' },
              columns: [{ name: 'org_id', type: 'BIGINT' }],
            },
            {
              name: 'active_orgs',
              sqlName: 'active_orgs',
              kind: 'view',
              columns: [{ name: 'org_id', type: 'BIGINT' }],
            },
          ],
          macros: [],
          systemViews: [],
        }}
        isLoading={false}
        onRefresh={vi.fn()}
        onOpenTable={vi.fn()}
        onFold={vi.fn()}
        onImportFile={vi.fn()}
        isImportBusy={false}
        onDropTable={onDropTable}
        onRenameTable={onRenameTable}
        canRefreshTable={(table) => table.name === 'orgs_sqlite'}
        onRefreshTable={onRefreshTable}
        onTrySample={vi.fn()}
        storageMode="memory"
        persistRequested={false}
        storageUsageLabel={null}
        filter=""
        onFilterChange={vi.fn()}
      />
    );

    // Expand Views group so both table and view rows are rendered.
    await user.click(screen.getByTestId('sql-explorer-group-views'));

    // Refresh fires for copied table, not offered on view
    const refreshButtons = screen.getAllByTestId('sql-explorer-table-refresh');
    expect(refreshButtons).toHaveLength(1);
    await user.click(refreshButtons[0]!);
    expect(onRefreshTable).toHaveBeenCalledWith(expect.objectContaining({ name: 'orgs_sqlite' }));

    // Inline Rename commits once on Enter (even though Enter blurs the input)
    const renameButtons = screen.getAllByTestId('sql-explorer-table-rename');
    await user.click(renameButtons[0]!);
    const input = screen.getByTestId('sql-explorer-table-rename-input');
    await user.clear(input);
    await user.type(input, 'orgs_cached{Enter}');
    expect(onRenameTable).toHaveBeenCalledTimes(1);
    expect(onRenameTable).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'orgs_sqlite' }),
      'orgs_cached'
    );

    // Escape cancels rename without calling onRenameTable
    await user.click(screen.getAllByTestId('sql-explorer-table-rename')[0]!);
    const cancelInput = screen.getByTestId('sql-explorer-table-rename-input');
    await user.type(cancelInput, 'ignored{Escape}');
    expect(onRenameTable).toHaveBeenCalledTimes(1);

    // Drop triggers with the clicked table or view
    const dropButtons = screen.getAllByTestId('sql-explorer-table-drop');
    expect(dropButtons).toHaveLength(2);
    await user.click(dropButtons[1]!);
    expect(onDropTable).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'active_orgs', kind: 'view' })
    );
  });
});

describe('SqlExportDialog Replace existing option', () => {
  it('enables Replace for a colliding base table, resets on edit, and stays blocked on views', async () => {
    const user = userEvent.setup();
    const onSave = vi.fn(async () => true);
    render(
      <SqlExportDialog
        columns={[{ name: 'org_id', type: 'Int64' }]}
        rows={[{ org_id: '1' }]}
        totalRowCount={1}
        handoffs={{
          saveAsTable: {
            copy: true,
            suggestedName: 'orgs_2',
            existingNames: ['orgs', 'orgs_view'],
            replaceableNames: ['orgs'],
            onSave,
          },
        }}
        onClose={vi.fn()}
      />
    );

    const nameInput = screen.getByTestId('sql-export-save-table-name');
    const saveButton = screen.getByTestId('sql-export-save-table') as HTMLButtonElement;

    // Colliding with a view (`orgs_view`) keeps Replace hidden and button disabled.
    await user.clear(nameInput);
    await user.type(nameInput, 'orgs_view');
    expect(screen.queryByTestId('sql-export-replace-table')).toBeNull();
    expect(saveButton.disabled).toBe(true);

    // Colliding with base table `orgs` surfaces Replace existing checkbox.
    await user.clear(nameInput);
    await user.type(nameInput, 'orgs');
    const replaceBox = screen.getByTestId('sql-export-replace-table');
    expect(saveButton.disabled).toBe(true);

    await user.click(replaceBox);
    expect(saveButton.disabled).toBe(false);
    expect(saveButton.textContent).toContain('Replace');

    // Editing the name resets replaceExisting so another table is never clobbered accidentally.
    await user.type(nameInput, '_x');
    await user.clear(nameInput);
    await user.type(nameInput, 'orgs');
    expect((screen.getByTestId('sql-export-replace-table') as HTMLInputElement).checked).toBe(false);

    await user.click(screen.getByTestId('sql-export-replace-table'));
    await user.click(saveButton);
    await waitFor(() =>
      expect(onSave).toHaveBeenCalledWith(
        'orgs',
        expect.objectContaining({ replace: true })
      )
    );
  });
});

describe('Multi-file import queue & Replace existing in modal', () => {
  it('steps through multiple dropped files in order and de-collides names across the batch', async () => {
    const previewSpy = vi.spyOn(await import('../../../src/renderer/runtime/duckdbClient'), 'previewImportFile');
    const importSpy = vi.spyOn(await import('../../../src/renderer/runtime/duckdbClient'), 'importFileAsTable');

    try {
      previewSpy.mockResolvedValue({
        columns: ['id', 'name'],
        types: ['BIGINT', 'VARCHAR'],
        sampleRows: [[1, 'alpha']],
        rowCount: 1,
      });
      importSpy.mockImplementation(async (args) => ({ table: args.tableName, rowCount: 1 }));

      const onImported = vi.fn();
      const { result } = renderHook(() =>
        useSqlImport({
          existingTableNames: [],
          tables: [],
          onImported,
        })
      );

      const file1 = new File(['id,name\n1,alpha\n'], 'events.csv', { type: 'text/csv' });
      const file2 = new File(['id,name\n2,beta\n'], 'events.json', { type: 'application/json' });

      await act(async () => {
        await result.current.startImports([file1, file2], 'drop');
      });

      expect(result.current.modal?.tableName).toBe('events');
      expect(result.current.queuePosition).toEqual({ index: 1, total: 2 });

      // Confirming file 1 imports `events` and immediately advances to file 2 with `events_2`!
      await act(async () => {
        await result.current.confirmImport();
      });

      expect(onImported).toHaveBeenCalledWith({ tableName: 'events', format: 'csv', created: true });
      expect(result.current.modal?.tableName).toBe('events_2');
      expect(result.current.replaceableTableNames).toContain('events');
      expect(result.current.queuePosition).toEqual({ index: 2, total: 2 });

      // Cancel clears the remaining modal cleanly.
      act(() => {
        result.current.cancelImport();
      });
      expect(result.current.modal).toBeNull();
      expect(result.current.queuePosition).toBeNull();

      // Cancelling while previewImportFile is in-flight must not resurrect a cancelled modal.
      let resolveSlowPreview: ((value: {
        columns: string[];
        types: string[];
        sampleRows: unknown[][];
        rowCount: number;
      }) => void) | null = null;
      previewSpy.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveSlowPreview = resolve;
          })
      );
      let pendingStart!: Promise<void>;
      act(() => {
        pendingStart = result.current.startImport(file1, 'drop');
      });
      await waitFor(() => expect(resolveSlowPreview).not.toBeNull());
      act(() => {
        result.current.cancelImport();
      });
      await act(async () => {
        resolveSlowPreview!({
          columns: ['id'],
          types: ['BIGINT'],
          sampleRows: [[1]],
          rowCount: 1,
        });
        await pendingStart;
      });
      expect(result.current.modal).toBeNull();
    } finally {
      previewSpy.mockRestore();
      importSpy.mockRestore();
    }
  });

  it('renders queue badge, Skip file, and Replace existing table in SqlImportPreviewModal', async () => {
    const user = userEvent.setup();
    const onReplace = vi.fn();
    const onSkip = vi.fn();
    render(
      <SqlImportPreviewModal
        format="csv"
        preview={{ columns: ['id'], types: ['BIGINT'], sampleRows: [[1]], rowCount: 5 }}
        tableName="events"
        existingTableNames={['events']}
        replaceableTableNames={['events']}
        tables={[{ name: 'events', sqlName: 'events', kind: 'table', columns: [{ name: 'id', type: 'BIGINT' }] }]}
        target={{ mode: 'new' }}
        replaceExisting={false}
        queuePosition={{ index: 1, total: 2 }}
        mapping={[{ source: 'id', target: 'id' }]}
        csv={{ header: true, delimiter: ',' }}
        isImporting={false}
        onTableNameChange={vi.fn()}
        onReplaceExistingChange={onReplace}
        onTargetChange={vi.fn()}
        onMappingChange={vi.fn()}
        onCsvChange={vi.fn()}
        onConfirm={vi.fn()}
        onSkip={onSkip}
        onCancel={vi.fn()}
      />
    );

    expect(screen.getByTestId('sql-import-modal-queue').textContent).toBe('1 of 2');
    await user.click(screen.getByTestId('sql-import-modal-skip'));
    expect(onSkip).toHaveBeenCalledTimes(1);

    await user.click(screen.getByTestId('sql-import-replace-existing'));
    expect(onReplace).toHaveBeenCalledWith(true);
  });

  it('guards Replace/Append with lifecycle locks, supports in-place Refresh cancellation, reports engine-load vs parse errors, and scopes tab connection inheritance away from prod', async () => {
    const duckdbMod = await import('../../../src/renderer/runtime/duckdbClient');
    const copyMod = await import('../../../src/renderer/runtime/sqlCopyToLocal');
    const remoteMod = await import('../../../src/renderer/runtime/sqlRemote');
    const { useSqlTableLifecycle } = await import('../../../src/renderer/hooks/useSqlTableLifecycle');
    const { useSqlQueryTabActions } = await import('../../../src/renderer/hooks/useSqlQueryTabActions');
    const { useSqlConnectionsStore } = await import('../../../src/renderer/stores/sqlConnectionsStore');
    const { useUIStore } = await import('../../../src/renderer/stores/uiStore');
    const { deriveHttpSqlTableName } = await import('../../../src/shared/httpSqlPayload');

    // 1. Localized untitled HTTP request names match diacritic- and case-insensitively.
    expect(
      deriveHttpSqlTableName({
        requestName: 'Solicitud sin titulo',
        url: 'https://api.example.com/v1/releases',
        untitledNames: ['Solicitud sin título'],
      })
    ).toBe('releases');

    // 2. clearCopiedTable drops only copiedTables while keeping tableSources intact.
    useWorkspaceSqlStore.getState().setTableSource('imported_tbl', 'csv');
    useWorkspaceSqlStore.getState().setCopiedTable('copied_tbl', {
      connectionId: 'c_dev',
      sql: 'SELECT 1 AS id',
    });
    useWorkspaceSqlStore.getState().clearCopiedTable('COPIED_TBL');
    expect(useWorkspaceSqlStore.getState().copiedTables).toEqual({});
    expect(useWorkspaceSqlStore.getState().tableSources).toEqual({ imported_tbl: 'csv' });

    // 3. DuckDbEngineLoadError surfaces `engineLoadFailedBand`, while real CSV parse errors pass DuckDB's detail.
    const previewSpy = vi.spyOn(duckdbMod, 'previewImportFile');
    try {
      previewSpy.mockRejectedValueOnce(new duckdbMod.DuckDbEngineLoadError(new Error('WASM fetch 503')));
      const { result: importHook } = renderHook(() =>
        useSqlImport({
          existingTableNames: [],
          tables: [],
          onImported: vi.fn(),
        })
      );
      await act(async () => {
        await importHook.current.startImport(
          new File(['id\n1\n'], 'broken.csv', { type: 'text/csv' }),
          'picker'
        );
      });
      expect(useUIStore.getState().statusNotice?.messageKey).toBe(
        'sqlWorkspace.response.engineLoadFailedBand'
      );

      previewSpy.mockRejectedValueOnce(new Error('CSV Error on Line 4: Expected 3 columns'));
      await act(async () => {
        await importHook.current.startImport(
          new File(['a,b,c\n1\n'], 'malformed.csv', { type: 'text/csv' }),
          'picker'
        );
      });
      expect(useUIStore.getState().statusNotice?.messageKey).toBe('sqlWorkspace.import.errorParse');
      expect(useUIStore.getState().statusNotice?.detail).toContain('Line 4');
      useUIStore.getState().dismissStatusNotice();
    } finally {
      previewSpy.mockRestore();
    }

    // 4. Refresh cancellation aborts in-flight copyConnectionResultToLocal and blocks concurrent Replace/Append.
    useSqlConnectionsStore.setState({
      catalog: {
        connections: [
          { id: 'c_dev', name: 'orders-dev', engine: 'postgres', env: 'dev', readOnly: true, hasPassword: false, passwordMode: 'none' },
          { id: 'c_prod', name: 'orders-prod', engine: 'postgres', env: 'prod', readOnly: true, hasPassword: false, passwordMode: 'none' },
        ],
        adhoc: [],
        used: 2,
        limit: null,
        vault: 'safeStorage',
      } as never,
    });
    useWorkspaceSqlStore.getState().setCopiedTable('orgs_sqlite', {
      connectionId: 'c_dev',
      sql: 'SELECT id FROM orgs',
    });

    const bridgeSpy = vi.spyOn(remoteMod, 'sqlDbBridge').mockReturnValue({} as never);
    let capturedAbortSignal: AbortSignal | undefined;
    const copySpy = vi.spyOn(copyMod, 'copyConnectionResultToLocal').mockImplementation(
      ({ signal }) =>
        new Promise((_resolve, reject) => {
          capturedAbortSignal = signal;
          signal?.addEventListener(
            'abort',
            () => reject(new copyMod.CopyToLocalError('The copy was cancelled.', true)),
            { once: true }
          );
        })
    );

    try {
      let allowLeave = false;
      const { result: lifecycle } = renderHook(() =>
        useSqlTableLifecycle({
          tables: [{ name: 'orgs_sqlite', sqlName: 'orgs_sqlite', kind: 'table' }],
          openedLocalTableName: 'orgs_sqlite',
          timeoutMs: 5_000,
          canLeaveTable: () => allowLeave,
          onCloseOpenedTable: vi.fn(),
          onSchemaChanged: vi.fn(),
        })
      );

      // Refuses mutation while opened preview has dirty edits (`canLeaveTable() === false`).
      expect(lifecycle.current.beginTableMutation('orgs_sqlite')).toBeNull();

      allowLeave = true;
      let pendingRefresh!: Promise<void>;
      act(() => {
        pendingRefresh = lifecycle.current.refreshTable({
          name: 'orgs_sqlite',
          sqlName: 'orgs_sqlite',
          kind: 'table',
        });
      });
      await waitFor(() => expect(capturedAbortSignal).toBeDefined());
      expect(lifecycle.current.refreshingTables.has('orgs_sqlite')).toBe(true);

      // While Refresh is in flight, `beginTableMutation` blocks concurrent Replace/Append on `orgs_sqlite`.
      expect(lifecycle.current.beginTableMutation('ORGS_SQLITE')).toBeNull();
      expect(useUIStore.getState().statusNotice?.messageKey).toBe('sqlWorkspace.explorer.tableBusy');

      // Clicking Cancel refresh aborts the in-flight copy cleanly.
      act(() => {
        lifecycle.current.cancelRefreshTable({ name: 'orgs_sqlite', sqlName: 'orgs_sqlite', kind: 'table' });
      });
      await act(async () => {
        await pendingRefresh;
      });
      expect(capturedAbortSignal?.aborted).toBe(true);
      expect(lifecycle.current.refreshingTables.has('orgs_sqlite')).toBe(false);
      expect(useUIStore.getState().statusNotice?.messageKey).toBe('sqlWorkspace.handoff.copyCancelled');
    } finally {
      copySpy.mockRestore();
      bridgeSpy.mockRestore();
    }

    // 5. New scratch inherits `dev`, falls back to Local on `prod` or deleted connection, and explicit `null` forces Local.
    const { result: tabActions } = renderHook(() => useSqlQueryTabActions(vi.fn()));
    act(() => {
      tabActions.current.create('SELECT 1;', 'Dev tab', 'c_dev');
    });
    act(() => {
      tabActions.current.create();
    });
    const afterDevPlus = useWorkspaceSqlStore.getState();
    expect(afterDevPlus.openQueryIds).toHaveLength(2);
    expect(afterDevPlus.getQuery(afterDevPlus.activeQueryId!)?.connectionId).toBe('c_dev');

    // Close one tab so the Free 3-tab ceiling does not block the next `+` click.
    act(() => {
      tabActions.current.discard(afterDevPlus.openQueryIds[0]!);
    });
    act(() => {
      tabActions.current.create('SELECT 1;', 'Prod tab', 'c_prod');
    });
    act(() => {
      tabActions.current.create();
    });
    const afterProdPlus = useWorkspaceSqlStore.getState();
    expect(afterProdPlus.openQueryIds).toHaveLength(3);
    expect(afterProdPlus.getQuery(afterProdPlus.activeQueryId!)?.connectionId).toBeUndefined();
  });
});
