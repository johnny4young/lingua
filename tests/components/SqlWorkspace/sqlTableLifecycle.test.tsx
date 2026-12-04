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
});
