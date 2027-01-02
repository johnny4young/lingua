/**
 * SqlWorkspacePanel tests.
 *
 * Mirror of `tests/components/HttpWorkspace/HttpWorkspacePanel.test.tsx`.
 * The DuckDB engine is injected via the `__setDuckDbEngineFactoryForTests`
 * seam so we never spin up a real WASM worker.
 */

import type { PropsWithChildren } from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import i18next from 'i18next';
import esLocalEngine from '../../../src/renderer/i18n/locales/es/sqlLocalEngine.json';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import enInstant from '../../../src/renderer/i18n/locales/en/sqlInstant.json';
import esInstant from '../../../src/renderer/i18n/locales/es/sqlInstant.json';
import { SqlWorkspacePanel } from '../../../src/renderer/components/SqlWorkspace/SqlWorkspacePanel';
import { resetSqlRunStateForTests } from '../../../src/renderer/hooks/useSqlRunner';
import { useExecutionHistoryStore } from '../../../src/renderer/stores/executionHistoryStore';
import {
  resetWorkspaceSqlStoreForTests,
  useWorkspaceSqlStore,
} from '../../../src/renderer/stores/workspaceSqlStore';
import { useEditorStore } from '../../../src/renderer/stores/editorStore';
import { useLicenseStore } from '../../../src/renderer/stores/licenseStore';
import { useSessionStore } from '../../../src/renderer/stores/sessionStore';
import { useSettingsStore } from '../../../src/renderer/stores/settingsStore';
import { useUIStore } from '../../../src/renderer/stores/uiStore';
import { useAnnouncerStore } from '../../../src/renderer/stores/announcerStore';
import { SqlLocalCallError } from '../../../src/renderer/runtime/duckdbNativeEngine';
import { createBlankSqlQuery } from '../../../src/shared/sqlWorkspace';
import {
  __setDuckDbEngineFactoryForTests,
  mapArrowTable,
  type ArrowTableLike,
  type DuckDbEngineHandle,
} from '../../../src/renderer/runtime/duckdbClient';

function arrowTable(
  columns: ReadonlyArray<{ name: string; type: string }>,
  rows: ReadonlyArray<Record<string, unknown>>
): ArrowTableLike {
  return {
    numRows: rows.length,
    schema: { fields: columns.map((c) => ({ name: c.name, type: { toString: () => c.type } })) },
    toArray: () => [...rows],
  };
}

function happyPathEngine(): DuckDbEngineHandle {
  return {
    connect: async () => ({
      query: async (_sql) => {
        return mapArrowTable(
          arrowTable(
            [{ name: 'a', type: 'INTEGER' }],
            [{ a: 1 }, { a: 2 }]
          )
        );
      },
      close: async () => undefined,
    }),
    terminate: async () => undefined,
  };
}

vi.mock('react-resizable-panels', () => ({
  Group: ({
    children,
    className,
    orientation,
  }: PropsWithChildren<{ className?: string; orientation?: string }>) => (
    <div
      className={className}
      data-testid="sql-workspace-layout"
      data-orientation={orientation}
    >
      {children}
    </div>
  ),
  Panel: ({ children, id }: PropsWithChildren<{ id?: string }>) => (
    <div data-panel-id={id}>{children}</div>
  ),
  Separator: () => <div data-testid="sql-resize-handle" />,
  useDefaultLayout: () => ({
    defaultLayout: undefined,
    onLayoutChanged: vi.fn(),
  }),
}));

// Monaco cannot mount in jsdom; the shared stand-in routes Cmd/Ctrl+Enter to the host's run command.
vi.mock('@monaco-editor/react', async () => (await import('../../__fixtures__/sqlMonacoMock')).sqlMonacoModule);

beforeEach(() => {
  localStorage.clear();
  resetWorkspaceSqlStoreForTests();
  resetSqlRunStateForTests();
  useExecutionHistoryStore.getState().clear();
  useSettingsStore.setState({
    sqlWorkspaceRowDisplayLimit: 1000,
    sqlWorkspaceQueryTimeoutMs: 30_000,
    sqlWorkspacePersistTables: false,
  });
  useUIStore.setState({ statusNotice: null });
  useAnnouncerStore.setState({ message: '', nonce: 0 });
  __setDuckDbEngineFactoryForTests(() => Promise.resolve(happyPathEngine()));
});

afterEach(() => {
  // Reset to a benign stub rather than `null`. A `null` factory routes
  // the lazy `getDuckDbEngine()` eager-load (fired by the panel's mount
  // effect) at the production `import('@duckdb/duckdb-wasm')` path, which
  // pulls esbuild-wasm and trips a jsdom TextEncoder invariant as an
  // unhandled rejection during teardown. Keeping the engine mocked
  // through teardown avoids that without changing any assertion.
  __setDuckDbEngineFactoryForTests(() => Promise.resolve(happyPathEngine()));
});

describe('SqlWorkspacePanel', () => {
  it('gives the empty state the whole area when there is no query or opened table', () => {
    render(<SqlWorkspacePanel />);
    expect(screen.getByTestId('sql-workspace-empty')).toBeTruthy();
    expect(screen.queryByTestId('sql-result-preview')).toBeNull();
    expect(screen.queryByTestId('sql-query-editor')).toBeNull();
    expect(screen.getByTestId('sql-query-list')).toBeTruthy();
  });

  it('puts the Explorer beside the editor and the results below it', () => {
    useWorkspaceSqlStore.getState().createQuery(
      createBlankSqlQuery({ id: 'q', name: 'q', query: 'SELECT 1' })
    );
    render(<SqlWorkspacePanel />);
    const [sidebar, main] = screen.getAllByTestId('sql-workspace-layout');
    expect(sidebar!.dataset.orientation).toBe('horizontal');
    expect(sidebar!.querySelector('[data-panel-id="sql-explorer-pane"]')).toBeTruthy();
    expect(main!.dataset.orientation).toBe('vertical');
    const panels = [...main!.querySelectorAll('[data-panel-id]')].map(
      (panel) => panel.getAttribute('data-panel-id')
    );
    expect(panels).toEqual(['sql-editor-pane', 'sql-results-pane']);
    expect(screen.getByTestId('sql-connection-pill').textContent).toContain('Local');
  });

  it('folds the Explorer to its rail and back', async () => {
    const user = userEvent.setup();
    render(<SqlWorkspacePanel />);
    await user.click(screen.getByTestId('sql-explorer-fold'));
    expect(screen.queryByTestId('sql-explorer')).toBeNull();
    expect(screen.getByTestId('sql-explorer-rail')).toBeTruthy();
    expect(useWorkspaceSqlStore.getState().explorerFolded).toBe(true);
    await user.click(screen.getByTestId('sql-explorer-unfold'));
    expect(screen.getByTestId('sql-explorer')).toBeTruthy();
  });

  it('createQuery makes the editor available', async () => {
    const user = userEvent.setup();
    render(<SqlWorkspacePanel />);
    await user.click(screen.getByTestId('sql-query-list-create'));
    await waitFor(() => {
      expect(screen.getByTestId('sql-query-editor')).toBeTruthy();
    });
  });

  it('runs a query and records a SQL capsule', async () => {
    const user = userEvent.setup();
    render(<SqlWorkspacePanel />);
    await user.click(screen.getByTestId('sql-query-list-create'));
    const textarea = screen.getByTestId(
      'sql-query-editor-textarea'
    ) as HTMLTextAreaElement;
    await user.type(textarea, 'SELECT 1');
    useEditorStore.setState({ tabs: [], activeTabId: null });
    useEditorStore.getState().addSqlTab();
    const record = vi.spyOn(useExecutionHistoryStore.getState(), 'record');
    await user.click(screen.getByTestId('sql-query-editor-run'));
    await waitFor(() => {
      expect(record).toHaveBeenCalledWith(expect.objectContaining({ summary: expect.objectContaining({ kind: 'rows', count: 2 }) }));
    });
    record.mockRestore();
    await waitFor(() => expect(useEditorStore.getState().tabs[0]?.lastAnswer).toMatchObject({ kind: 'sql', status: 'ok', numeral: '2', unit: 'rows', context: 'DuckDB' }));
    useEditorStore.setState({ tabs: [], activeTabId: null });
    await waitFor(() => {
      expect(useWorkspaceSqlStore.getState().getLatestResponse(
        useWorkspaceSqlStore.getState().queries[0]!.id
      )?.status).toBe('success');
    });
    await waitFor(() => {
      const latestCapsule = useExecutionHistoryStore.getState().latestCapsule();
      expect(latestCapsule?.tab.language).toBe('sql');
      expect(latestCapsule?.environment.runner).toBe('duckdb-wasm');
    });
    // accessibility pass — a successful run is announced to screen readers.
    expect(useAnnouncerStore.getState().message).toMatch(/returned/i);
  });

  it('labels the SQL capsule desktop when the preload reports an OS platform', async () => {
    (window as unknown as { lingua?: unknown }).lingua = { platform: 'win32' };
    try {
      const user = userEvent.setup();
      render(<SqlWorkspacePanel />);
      await user.click(screen.getByTestId('sql-query-list-create'));
      await user.type(
        screen.getByTestId('sql-query-editor-textarea') as HTMLTextAreaElement,
        'SELECT 1'
      );
      await user.click(screen.getByTestId('sql-query-editor-run'));
      await waitFor(() => {
        expect(
          useExecutionHistoryStore.getState().latestCapsule()?.environment.platform
        ).toBe('desktop');
      });
    } finally {
      delete (window as unknown as { lingua?: unknown }).lingua;
    }
  });

  it('renders the result table after a successful run', async () => {
    const user = userEvent.setup();
    render(<SqlWorkspacePanel />);
    await user.click(screen.getByTestId('sql-query-list-create'));
    const textarea = screen.getByTestId(
      'sql-query-editor-textarea'
    ) as HTMLTextAreaElement;
    await user.type(textarea, 'SELECT 1');
    await user.click(screen.getByTestId('sql-query-editor-run'));
    await waitFor(() => {
      expect(screen.getByTestId('sql-result-preview-table')).toBeTruthy();
    });
  });

  it('keeps the profile action for the last run across a panel remount', async () => {
    const user = userEvent.setup();
    const { unmount } = render(<SqlWorkspacePanel />);
    await user.click(screen.getByTestId('sql-query-list-create'));
    await user.type(screen.getByTestId('sql-query-editor-textarea'), 'SELECT 1');
    await user.click(screen.getByTestId('sql-query-editor-run'));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Profile' })).toBeTruthy());
    unmount();
    render(<SqlWorkspacePanel />);
    expect(screen.getByRole('button', { name: 'Profile' })).toBeTruthy();
  });

  it('renders the error band on a SQL error', async () => {
    __setDuckDbEngineFactoryForTests(() =>
      Promise.resolve({
        connect: async () => ({
          query: async () => {
            throw new Error('Catalog Error: nonexistent');
          },
          close: async () => undefined,
        }),
        terminate: async () => undefined,
      })
    );
    const user = userEvent.setup();
    render(<SqlWorkspacePanel />);
    await user.click(screen.getByTestId('sql-query-list-create'));
    await user.type(
      screen.getByTestId('sql-query-editor-textarea'),
      'SELECT * FROM nonexistent;'
    );
    await user.click(screen.getByTestId('sql-query-editor-run'));
    await waitFor(() => {
      expect(screen.getByTestId('sql-result-preview-error-sql-error')).toBeTruthy();
    });
    // accessibility pass — a failed run announces the failure, not a row count.
    expect(useAnnouncerStore.getState().message).toMatch(/failed/i);
  });

  it('recovers an engine-load failure through the existing Run action without reloading', async () => {
    let available = false;
    const factory = vi.fn(async () => {
      if (!available) throw new Error('runtime asset unavailable');
      return happyPathEngine();
    });
    __setDuckDbEngineFactoryForTests(factory);
    const user = userEvent.setup();
    render(<SqlWorkspacePanel />);
    await user.click(screen.getByTestId('sql-query-list-create'));
    await user.type(screen.getByTestId('sql-query-editor-textarea'), 'SELECT 1');
    await user.click(screen.getByTestId('sql-query-editor-run'));
    const error = await screen.findByTestId('sql-result-preview-error-engine-load-failed');
    expect(error.textContent).toContain('Run query again');

    available = true;
    await user.click(screen.getByTestId('sql-query-editor-run'));
    await waitFor(() => {
      expect(screen.getByTestId('sql-result-preview-table')).toBeTruthy();
    });
    // Mount-time schema probing can also instantiate the engine; the
    // observable contract is that the second user Run succeeds in-place.
    expect(factory.mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  it.each([
    {
      language: 'en',
      texts: ['A stopped statement', 'turn off "Persist tables across sessions" in Settings', 'choose "Reconnect now"'],
      storage: 'Saved database busy',
      connectionHint: 'Check your connection',
    },
    {
      language: 'es',
      texts: ['Una sentencia detenida', 'desactiva "Conserva las tablas entre sesiones" en Ajustes', 'elige "Reconecta ahora"'],
      storage: 'Base de datos guardada ocupada',
      connectionHint: 'Revisa la conexión',
    },
  ])('shows a busy saved database as unavailable and loads its tables once it opens ($language)', async ({ language, texts, storage, connectionHint }) => {
    i18next.addResourceBundle('es', 'common', esLocalEngine, true, false);
    await i18next.changeLanguage(language);
    let busy = true;
    __setDuckDbEngineFactoryForTests(async () => {
      if (busy) throw new SqlLocalCallError('engine text', 'database-busy');
      return importEngine([], ['kept']);
    });
    const user = userEvent.setup();
    try {
      useWorkspaceSqlStore.getState().createQuery(createBlankSqlQuery({ id: 'q', name: 'q', query: 'SELECT 1' }));
      render(<SqlWorkspacePanel />);
      await user.click(screen.getByTestId('sql-query-editor-run'));
      const error = await screen.findByTestId('sql-result-preview-error-engine-load-failed');
      for (const text of texts) expect(error.textContent).toContain(text);
      expect(error.textContent).not.toContain(connectionHint);
      expect(screen.getByTestId('sql-explorer-storage').textContent).toBe(storage);
      expect(screen.getByTestId('sql-explorer-busy')).toBeTruthy();
      expect(screen.queryByTestId('sql-explorer-empty')).toBeNull();
      expect(screen.queryByTestId('sql-explorer-schema')).toBeNull();

      busy = false;
      await user.click(screen.getByTestId('sql-query-editor-run'));
      expect((await screen.findByTestId('sql-explorer-table')).getAttribute('data-table-name')).toBe('kept');
      expect(screen.queryByTestId('sql-explorer-busy')).toBeNull();
    } finally {
      await i18next.changeLanguage('en');
    }
  });

  it('renames a saved query via double-click input', async () => {
    const user = userEvent.setup();
    useWorkspaceSqlStore.getState().createQuery(createBlankSqlQuery({ id: 'saved', name: 'saved' }));
    render(<SqlWorkspacePanel />);
    const row = screen.getByTestId('sql-query-list-row');
    // Double-click on the name span (the truncate span inside the row).
    // userEvent.dblClick on the row triggers the inline rename input.
    const renameTarget = row.querySelector('span.min-w-0') as HTMLElement | null;
    if (renameTarget !== null) {
      await user.dblClick(renameTarget);
    }
    const input = await screen.findByTestId('sql-query-list-rename-input');
    await user.clear(input);
    await user.type(input, 'my-query');
    input.blur();
    await waitFor(() => {
      expect(useWorkspaceSqlStore.getState().queries[0]?.name).toBe('my-query');
    });
  });

  it('Cmd+Enter inside the editor triggers Run', async () => {
    const user = userEvent.setup();
    render(<SqlWorkspacePanel />);
    await user.click(screen.getByTestId('sql-query-list-create'));
    const textarea = screen.getByTestId(
      'sql-query-editor-textarea'
    ) as HTMLTextAreaElement;
    await user.type(textarea, 'SELECT 1');
    await user.type(textarea, '{Meta>}{Enter}{/Meta}');
    await waitFor(() => {
      expect(useExecutionHistoryStore.getState().latestCapsule()?.tab.language).toBe('sql');
    });
  });
});

/**
 * SQL/HTTP MODEL rework — collection workspace path. The SQL surface is
 * ONE TablePlus-style collection workspace tab, not one editor tab per
 * query. The in-panel rail is the single source of collection navigation:
 * create / select / delete operate on `useWorkspaceSqlStore` rows
 * (`activeQueryId`), and closing the single workspace tab leaves the
 * collection intact (it rehydrates from its own store). No per-query
 * FileTab is ever minted.
 */
describe('SqlWorkspacePanel — collection workspace (rail-driven)', () => {
  function seedProLicense(): void {
    useLicenseStore.setState({
      token: 'test.token',
      status: {
        kind: 'active',
        verification: {
          ok: true,
          state: 'active',
          supportWindowEndsAt: Date.now() + 86_400_000,
          payload: {
            productId: 'lingua-desktop',
            tier: 'pro',
            issuedTo: 'test@example.com',
            issuedAt: new Date().toISOString(),
            supportWindowEndsAt: new Date(
              Date.now() + 86_400_000
            ).toISOString(),
            entitlements: [],
          },
        },
      },
      lastVerifiedAt: Date.now(),
    });
  }

  beforeEach(() => {
    localStorage.clear();
    resetWorkspaceSqlStoreForTests();
    useEditorStore.setState({ tabs: [], activeTabId: null });
    useSessionStore.setState({ savedTabs: [], savedActiveIndex: -1 });
    seedProLicense();
    useSettingsStore.setState({ sqlWorkspacePersistTables: false });
    __setDuckDbEngineFactoryForTests(() =>
      Promise.resolve(happyPathEngine())
    );
    // `closeTab` → `removeTab` reaches `window.lingua` only for dirty /
    // disk-backed tabs; freshly-minted workspace tabs skip it. Attach a
    // minimal stub onto the existing jsdom `window` (do NOT replace the
    // whole object, or Testing Library loses the document) so any
    // defensive path resolves cleanly.
    (window as unknown as { lingua: unknown }).lingua = {
      fs: {
        revokeRoot: vi.fn().mockResolvedValue(true),
      },
      confirmCloseTab: vi.fn().mockResolvedValue(1),
    };
  });

  afterEach(() => {
    // Benign stub (not `null`) — see the top-level afterEach note: a
    // `null` factory lets a late eager-load hit the production WASM
    // import and trip esbuild-wasm in jsdom.
    __setDuckDbEngineFactoryForTests(() =>
      Promise.resolve(happyPathEngine())
    );
    useEditorStore.setState({ tabs: [], activeTabId: null });
  });

  it('the single workspace tab carries the stable id; create + adopt never mint a second tab', () => {
    const first = useEditorStore.getState().addSqlTab();
    const second = useEditorStore.getState().addSqlTab();
    // Idempotent: focus-or-create returns the same stable id, never a
    // second SQL tab.
    expect(first).toBe(second);
    expect(
      useEditorStore.getState().tabs.filter((t) => t.kind === 'sql').length
    ).toBe(1);
  });

  it('in-panel create adds a query row, NOT a new FileTab, and selects it', async () => {
    const user = userEvent.setup();
    // One workspace tab as production has it.
    useEditorStore.getState().addSqlTab();
    render(<SqlWorkspacePanel />);

    const tabsBefore = useEditorStore.getState().tabs.length;
    const queriesBefore = useWorkspaceSqlStore.getState().queries.length;
    await user.click(screen.getByTestId('sql-query-list-create'));

    await waitFor(() => {
      expect(useWorkspaceSqlStore.getState().queries.length).toBe(
        queriesBefore + 1
      );
    });
    // The collection grew but the tab strip did not — no per-query tab.
    expect(useEditorStore.getState().tabs.length).toBe(tabsBefore);
    expect(
      useEditorStore.getState().tabs.filter((t) => t.kind === 'sql').length
    ).toBe(1);
    // The new query is the store's active selection (rail-driven).
    const newId = useWorkspaceSqlStore.getState().queries[0]!.id;
    expect(useWorkspaceSqlStore.getState().activeQueryId).toBe(newId);
  });

  it('deleting the active rail row removes the query and re-points active; the workspace tab survives', async () => {
    const user = userEvent.setup();
    useEditorStore.getState().addSqlTab();
    render(<SqlWorkspacePanel />);

    // Create two queries via the rail; the second is active.
    await user.click(screen.getByTestId('sql-query-list-create'));
    const firstQueryId = useWorkspaceSqlStore.getState().queries[0]!.id;
    await user.click(screen.getByTestId('sql-query-list-create'));
    const secondQueryId = useWorkspaceSqlStore.getState().queries[0]!.id;
    expect(useWorkspaceSqlStore.getState().activeQueryId).toBe(secondQueryId);

    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true);
    const deleteButtons = screen.getAllByTestId('sql-query-list-delete');
    // Rows are newest-first → the active (second) query is row 0.
    await user.click(deleteButtons[0]!);
    confirmSpy.mockRestore();

    await waitFor(() => {
      expect(
        useWorkspaceSqlStore.getState().getQuery(secondQueryId)
      ).toBeUndefined();
    });
    // Active re-points to the surviving query; the workspace tab is intact.
    expect(useWorkspaceSqlStore.getState().activeQueryId).toBe(firstQueryId);
    expect(
      useEditorStore.getState().tabs.filter((t) => t.kind === 'sql').length
    ).toBe(1);
  });

  it('closing the workspace tab keeps the collection (it rehydrates on reopen)', async () => {
    const user = userEvent.setup();
    const tabId = useEditorStore.getState().addSqlTab()!;
    render(<SqlWorkspacePanel />);
    await user.click(screen.getByTestId('sql-query-list-create'));
    const queryId = useWorkspaceSqlStore.getState().queries[0]!.id;

    // Close the single workspace tab.
    await useEditorStore.getState().closeTab(tabId);

    // The tab is gone but the collection persists in its own store.
    expect(
      useEditorStore.getState().tabs.some((t) => t.id === tabId)
    ).toBe(false);
    expect(useWorkspaceSqlStore.getState().getQuery(queryId)).toBeDefined();

    // Reopening focus-or-creates the same stable tab; the rail rehydrates.
    const reopened = useEditorStore.getState().addSqlTab();
    expect(reopened).toBe(tabId);
    expect(useWorkspaceSqlStore.getState().getQuery(queryId)).toBeDefined();
  });

  it('renders the Explorer with the queries under it', async () => {
    const user = userEvent.setup();
    useEditorStore.getState().addSqlTab();
    render(<SqlWorkspacePanel />);
    await user.click(screen.getByTestId('sql-query-list-create'));
    const explorer = screen.getByTestId('sql-explorer');
    expect(explorer.querySelector('[data-testid="sql-explorer-refresh"]')).toBeTruthy();
    expect(explorer.querySelector('[data-testid="sql-query-list"]')).toBeTruthy();
  });

  it('does not label a pending persistence toggle as unavailable before reconnect', () => {
    useEditorStore.getState().addSqlTab();
    useSettingsStore.setState({ sqlWorkspacePersistTables: true });
    useWorkspaceSqlStore.getState().setStorageMode('memory', 'memory');

    render(<SqlWorkspacePanel />);

    const chip = screen.getByTestId('sql-explorer-storage');
    expect(chip.textContent).toContain('this session');
    expect(chip.textContent).not.toContain('storage unavailable');
  });

  it('duplicating a rail row clones the query in the store and selects the clone', async () => {
    const user = userEvent.setup();
    useEditorStore.getState().addSqlTab();
    // A saved query with some text (scratches are not duplicated).
    useWorkspaceSqlStore.getState().createQuery(createBlankSqlQuery({ id: 'source' }));
    const sourceId = 'source';
    render(<SqlWorkspacePanel />);

    useWorkspaceSqlStore.getState().updateQuery(sourceId, {
      name: 'source',
      query: 'SELECT clone_me;',
    });

    const queriesBefore = useWorkspaceSqlStore.getState().queries.length;
    const tabsBefore = useEditorStore.getState().tabs.length;

    // Duplicate the (only) row.
    await user.click(screen.getByTestId('sql-query-list-duplicate'));

    await waitFor(() => {
      expect(useWorkspaceSqlStore.getState().queries.length).toBe(
        queriesBefore + 1
      );
    });
    const state = useWorkspaceSqlStore.getState();
    const clone = state.queries[0]!;
    // Clone copies the text under a new id and is the active selection.
    expect(clone.id).not.toBe(sourceId);
    expect(clone.query).toBe('SELECT clone_me;');
    expect(state.activeQueryId).toBe(clone.id);
    // No per-query FileTab minted by the clone.
    expect(useEditorStore.getState().tabs.length).toBe(tabsBefore);
    expect(
      useEditorStore.getState().tabs.filter((t) => t.kind === 'sql').length
    ).toBe(1);
  });

  it('selecting a rail row moves the store active query (no FileTab focus dance)', async () => {
    const user = userEvent.setup();
    useEditorStore.getState().addSqlTab();
    render(<SqlWorkspacePanel />);

    await user.click(screen.getByTestId('sql-query-list-create'));
    const firstId = useWorkspaceSqlStore.getState().queries[0]!.id;
    useWorkspaceSqlStore.getState().updateQuery(firstId, {
      query: 'SELECT first_marker',
    });
    await user.click(screen.getByTestId('sql-query-list-create'));
    const secondId = useWorkspaceSqlStore.getState().queries[0]!.id;
    expect(useWorkspaceSqlStore.getState().activeQueryId).toBe(secondId);

    // Click the row for the first query.
    const rows = screen.getAllByTestId('sql-query-list-row');
    const firstRow = rows.find(
      (r) => r.getAttribute('data-query-id') === firstId
    );
    expect(firstRow).toBeDefined();
    await user.click(firstRow!);

    await waitFor(() => {
      expect(useWorkspaceSqlStore.getState().activeQueryId).toBe(firstId);
    });
    // The editor area never gained a per-query tab.
    expect(
      useEditorStore.getState().tabs.filter((t) => t.kind === 'sql').length
    ).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// keyboard-only import flow + preview modal a11y.
// ---------------------------------------------------------------------------

/**
 * An import-capable engine: implements `registerFile` / `dropFile` and
 * canned responses for the preview (`LIMIT`), count, and CREATE TABLE
 * paths. `createCalls` records each CREATE TABLE statement so the test
 * can assert the edited table name reached the DDL.
 */
function importEngine(
  createCalls: string[],
  existingTables: readonly string[] = [],
  options: { readonly createDelay?: Promise<void> } = {}
): DuckDbEngineHandle {
  const tables = [...existingTables];
  return {
    registerFile: async () => undefined,
    dropFile: async () => undefined,
    connect: async () => ({
      query: async (sql: string) => {
        if (/CREATE TABLE/i.test(sql)) {
          createCalls.push(sql);
          const created = /CREATE TABLE "?(\w+)/i.exec(sql)?.[1];
          if (created) tables.push(created);
          if (options.createDelay) await options.createDelay;
          return mapArrowTable(arrowTable([], []));
        }
        if (/count\(\*\)/i.test(sql)) {
          return mapArrowTable(
            arrowTable([{ name: 'n', type: 'BIGINT' }], [{ n: 3n }])
          );
        }
        // The browser now lists schema-qualified tables from
        // information_schema.tables (SHOW TABLES only saw `main`).
        if (/FROM information_schema\.tables/i.test(sql)) {
          return mapArrowTable(
            arrowTable(
              [
                { name: 'table_schema', type: 'VARCHAR' },
                { name: 'table_name', type: 'VARCHAR' },
              ],
              tables.map((name) => ({ table_schema: 'main', table_name: name }))
            )
          );
        }
        if (/PRAGMA table_info/i.test(sql)) {
          return mapArrowTable(
            arrowTable([{ name: 'cid', type: 'INTEGER' }], [{ cid: 0 }])
          );
        }
        // The preview sample read (read_csv_auto … LIMIT 10).
        return mapArrowTable(
          arrowTable(
            [
              { name: 'id', type: 'INTEGER' },
              { name: 'label', type: 'VARCHAR' },
            ],
            [
              { id: 1, label: 'one' },
              { id: 2, label: 'two' },
            ]
          )
        );
      },
      close: async () => undefined,
    }),
    terminate: async () => undefined,
  };
}

function csvFile(name = 'Sales Data.csv'): File {
  return new File(['id,label\n1,one\n2,two\n'], name, { type: 'text/csv' });
}

describe('SqlWorkspacePanel — opening tables from the Explorer', () => {
  /** Lists `slow` and `fast`; reading `slow` waits until the test releases it. */
  function tablesEngine(releaseSlow: Promise<void>): DuckDbEngineHandle {
    return {
      connect: async () => ({
        query: async (sql: string) => {
          if (/FROM information_schema\.tables/i.test(sql)) {
            return mapArrowTable(
              arrowTable(
                [
                  { name: 'table_schema', type: 'VARCHAR' },
                  { name: 'table_name', type: 'VARCHAR' },
                ],
                [
                  { table_schema: 'main', table_name: 'slow' },
                  { table_schema: 'main', table_name: 'fast' },
                ]
              )
            );
          }
          if (/"slow"/.test(sql)) {
            await releaseSlow;
            return mapArrowTable(arrowTable([{ name: 's', type: 'INTEGER' }], [{ s: 1 }]));
          }
          return mapArrowTable(arrowTable([{ name: 'f', type: 'INTEGER' }], [{ f: 2 }]));
        },
        close: async () => undefined,
      }),
      terminate: async () => undefined,
    };
  }

  it('shows the results of a table opened before any query exists', async () => {
    __setDuckDbEngineFactoryForTests(() => Promise.resolve(tablesEngine(Promise.resolve())));
    const user = userEvent.setup();
    render(<SqlWorkspacePanel />);
    await user.click(screen.getByTestId('sql-explorer-refresh'));
    await user.click(await screen.findByText('fast'));
    await waitFor(() => expect(screen.getByTestId('sql-result-strip')).toBeTruthy());
    expect(screen.getByTestId('sql-workspace-empty')).toBeTruthy();
  });

  it('keeps the last table opened when an earlier open finishes later', async () => {
    let release!: () => void;
    const releaseSlow = new Promise<void>((resolve) => (release = resolve));
    __setDuckDbEngineFactoryForTests(() => Promise.resolve(tablesEngine(releaseSlow)));
    const user = userEvent.setup();
    render(<SqlWorkspacePanel />);
    await user.click(screen.getByTestId('sql-explorer-refresh'));
    const slow = await screen.findByText('slow');
    await user.click(slow);
    await user.click(screen.getByText('fast'));
    await waitFor(() =>
      expect(screen.getByTestId('sql-result-strip-sql').textContent).toContain('"fast"')
    );
    release();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.getByTestId('sql-result-strip-sql').textContent).toContain('"fast"');
  });

  it('opens the connection bar picker from the folded rail', async () => {
    const user = userEvent.setup();
    useWorkspaceSqlStore.setState({ explorerFolded: true });
    render(<SqlWorkspacePanel />);
    const input = screen.getByTestId('sql-workspace-import-input') as HTMLInputElement;
    const click = vi.spyOn(input, 'click');
    await user.click(screen.getByTestId('sql-explorer-rail-import'));
    expect(click).toHaveBeenCalledOnce();
  });
});

describe('SqlWorkspacePanel — file import', () => {
  it('keyboard path: Import button is a real focusable button with an aria-label', () => {
    render(<SqlWorkspacePanel />);
    const button = screen.getByTestId('sql-workspace-import');
    expect(button.tagName).toBe('BUTTON');
    expect(button.getAttribute('aria-label')).toBeTruthy();
    expect(button.className).toContain('focus-ring');
  });

  it('keyboard path: activating Import → picking a file opens the preview dialog with columns + rows', async () => {
    const createCalls: string[] = [];
    __setDuckDbEngineFactoryForTests(() => Promise.resolve(importEngine(createCalls)));
    const user = userEvent.setup();
    render(<SqlWorkspacePanel />);

    // Focus the toolbar Import button and activate it by keyboard.
    const importButton = screen.getByTestId('sql-workspace-import');
    importButton.focus();
    expect(document.activeElement).toBe(importButton);
    // Simulate the file selection the native dialog would deliver.
    await user.upload(screen.getByTestId('sql-workspace-import-input'), csvFile());

    // The preview dialog appears with role=dialog + an accessible name.
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toBeTruthy();
    expect(dialog.getAttribute('aria-labelledby')).toBeTruthy();
    expect(screen.getByTestId('sql-import-modal-confirm').className).toContain(
      'focus-ring'
    );
    expect(screen.getByTestId('sql-import-modal-cancel').className).toContain(
      'focus-ring'
    );
    expect(screen.getByTestId('sql-import-modal-name').className).toContain(
      'focus-ring'
    );
    const labelEl = document.getElementById(
      dialog.getAttribute('aria-labelledby')!
    );
    expect(labelEl?.textContent?.length).toBeGreaterThan(0);

    expect(
      (screen.getByTestId('sql-workspace-import') as HTMLButtonElement).disabled
    ).toBe(true);
    expect(
      (screen.getByTestId('sql-workspace-import-input') as HTMLInputElement)
        .disabled
    ).toBe(true);

    // Detected columns + sample rows render.
    const columns = screen.getByTestId('sql-import-modal-columns');
    expect(columns.textContent).toContain('id');
    expect(columns.textContent).toContain('label');
    expect(screen.getByTestId('sql-import-modal-sample').textContent).toContain(
      'one'
    );
    // Pre-filled, sanitized table name from "Sales Data.csv".
    expect(
      (screen.getByTestId('sql-import-modal-name') as HTMLInputElement).value
    ).toBe('sales_data');
  });

  it('keyboard path: editing the name then Confirm imports under the edited name', async () => {
    const createCalls: string[] = [];
    __setDuckDbEngineFactoryForTests(() => Promise.resolve(importEngine(createCalls)));
    const user = userEvent.setup();
    render(<SqlWorkspacePanel />);

    await user.upload(screen.getByTestId('sql-workspace-import-input'), csvFile());
    await screen.findByRole('dialog');

    const nameInput = screen.getByTestId('sql-import-modal-name');
    await user.clear(nameInput);
    await user.type(nameInput, 'custom_table');
    await user.click(screen.getByTestId('sql-import-modal-confirm'));

    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull();
    });
    const createStmt = createCalls.find((q) => /CREATE TABLE/i.test(q));
    expect(createStmt).toContain('"custom_table"');
  });

  it('invalid name disables Import + shows the inline hint', async () => {
    __setDuckDbEngineFactoryForTests(() => Promise.resolve(importEngine([])));
    const user = userEvent.setup();
    render(<SqlWorkspacePanel />);
    await user.upload(screen.getByTestId('sql-workspace-import-input'), csvFile());
    await screen.findByRole('dialog');

    const nameInput = screen.getByTestId('sql-import-modal-name');
    await user.clear(nameInput);
    await user.type(nameInput, '1bad name');

    expect(
      (screen.getByTestId('sql-import-modal-confirm') as HTMLButtonElement)
        .disabled
    ).toBe(true);
    expect(nameInput.getAttribute('aria-invalid')).toBe('true');
  });

  it('dedupes suggested names and blocks editing back to an existing table', async () => {
    const createCalls: string[] = [];
    __setDuckDbEngineFactoryForTests(() =>
      Promise.resolve(importEngine(createCalls, ['sales_data']))
    );
    const user = userEvent.setup();
    render(<SqlWorkspacePanel />);

    await user.click(screen.getByTestId('sql-explorer-refresh'));
    await waitFor(() =>
      expect(
        screen
          .getByTestId('sql-explorer-table')
          .getAttribute('data-table-name')
      ).toBe('sales_data')
    );

    await user.upload(screen.getByTestId('sql-workspace-import-input'), csvFile());
    await screen.findByRole('dialog');

    const nameInput = screen.getByTestId(
      'sql-import-modal-name'
    ) as HTMLInputElement;
    expect(nameInput.value).toBe('sales_data_2');
    await user.clear(nameInput);
    await user.type(nameInput, 'sales_data');

    expect(
      (screen.getByTestId('sql-import-modal-confirm') as HTMLButtonElement)
        .disabled
    ).toBe(true);
    expect(screen.getByTestId('sql-import-modal-name-hint').textContent).toContain(
      'already exists'
    );
    expect(createCalls.filter((q) => /CREATE TABLE/i.test(q))).toHaveLength(0);
  });

  it('Esc / cancel closes the modal and fires no import', async () => {
    const createCalls: string[] = [];
    __setDuckDbEngineFactoryForTests(() => Promise.resolve(importEngine(createCalls)));
    const user = userEvent.setup();
    render(<SqlWorkspacePanel />);

    await user.upload(screen.getByTestId('sql-workspace-import-input'), csvFile());
    await screen.findByRole('dialog');

    // Put focus inside the dialog (where it lands on open) so Escape
    // routes through ModalShell's keydown handler, then press it.
    const nameInput = screen.getByTestId('sql-import-modal-name');
    nameInput.focus();
    await user.keyboard('{Escape}');
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull();
    });
    expect(createCalls.filter((q) => /CREATE TABLE/i.test(q))).toHaveLength(0);
  });

  it('keeps the modal open and disables Cancel while Confirm is importing', async () => {
    const createCalls: string[] = [];
    let releaseCreate!: () => void;
    const createDelay = new Promise<void>((resolve) => {
      releaseCreate = resolve;
    });
    __setDuckDbEngineFactoryForTests(() =>
      Promise.resolve(importEngine(createCalls, [], { createDelay }))
    );
    const user = userEvent.setup();
    render(<SqlWorkspacePanel />);

    await user.upload(screen.getByTestId('sql-workspace-import-input'), csvFile());
    const dialog = await screen.findByRole('dialog');
    await user.click(screen.getByTestId('sql-import-modal-confirm'));
    await waitFor(() =>
      expect(createCalls.filter((q) => /CREATE TABLE/i.test(q))).toHaveLength(1)
    );

    const cancel = screen.getByTestId(
      'sql-import-modal-cancel'
    ) as HTMLButtonElement;
    expect(cancel.disabled).toBe(true);
    await user.keyboard('{Escape}');
    expect(screen.getByRole('dialog')).toBe(dialog);

    releaseCreate();
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull();
    });
  });

  it('rejects an unsupported file type with a specific notice and no dialog', async () => {
    __setDuckDbEngineFactoryForTests(() => Promise.resolve(importEngine([])));
    render(<SqlWorkspacePanel />);

    // `fireEvent.change` bypasses the input's `accept` filter (which the
    // OS dialog enforces) so we can prove the runtime guard ALSO rejects a
    // type that slipped through — defence in depth.
    const txt = new File(['hello'], 'notes.txt', { type: 'text/plain' });
    const input = screen.getByTestId(
      'sql-workspace-import-input'
    ) as HTMLInputElement;
    fireEvent.change(input, { target: { files: [txt] } });

    await waitFor(() => {
      expect(useUIStore.getState().statusNotice?.messageKey).toBe(
        'sqlWorkspace.import.errorUnsupported'
      );
    });
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  /** Lists an `orders` table with columns; the INSERT fails when `failInsert` is set. */
  function existingTableEngine(queries: string[], failInsert = false): DuckDbEngineHandle {
    return {
      registerFile: async () => undefined,
      dropFile: async () => undefined,
      connect: async () => ({
        query: async (sql: string) => {
          queries.push(sql);
          if (/FROM information_schema\.tables/i.test(sql)) {
            return mapArrowTable(
              arrowTable(
                [
                  { name: 'table_schema', type: 'VARCHAR' },
                  { name: 'table_name', type: 'VARCHAR' },
                ],
                [{ table_schema: 'main', table_name: 'orders' }]
              )
            );
          }
          if (/FROM information_schema\.columns/i.test(sql)) {
            return mapArrowTable(
              arrowTable(
                [
                  { name: 'table_schema', type: 'VARCHAR' },
                  { name: 'table_name', type: 'VARCHAR' },
                  { name: 'column_name', type: 'VARCHAR' },
                  { name: 'data_type', type: 'VARCHAR' },
                ],
                [
                  { table_schema: 'main', table_name: 'orders', column_name: 'id', data_type: 'INTEGER' },
                  { table_schema: 'main', table_name: 'orders', column_name: 'note', data_type: 'VARCHAR' },
                ]
              )
            );
          }
          if (/^INSERT INTO/i.test(sql)) {
            if (failInsert) throw new Error('Conversion Error: Could not convert string to INT32');
            return mapArrowTable(arrowTable([{ name: 'Count', type: 'BIGINT' }], [{ Count: 2n }]));
          }
          if (/count\(\*\)/i.test(sql)) {
            return mapArrowTable(arrowTable([{ name: 'n', type: 'BIGINT' }], [{ n: 2n }]));
          }
          if (/read_csv/i.test(sql)) {
            return mapArrowTable(
              arrowTable(
                [
                  { name: 'id', type: 'INTEGER' },
                  { name: 'label', type: 'VARCHAR' },
                ],
                [
                  { id: 1, label: 'one' },
                  { id: 2, label: 'two' },
                ]
              )
            );
          }
          return mapArrowTable(arrowTable([], []));
        },
        close: async () => undefined,
      }),
      terminate: async () => undefined,
    };
  }

  it('adds rows to an existing table through the column mapping, in one transaction', async () => {
    const queries: string[] = [];
    __setDuckDbEngineFactoryForTests(() => Promise.resolve(existingTableEngine(queries)));
    const user = userEvent.setup();
    render(<SqlWorkspacePanel />);
    await screen.findByText('orders');
    await user.upload(screen.getByTestId('sql-workspace-import-input'), csvFile('orders.csv'));
    await screen.findByRole('dialog');

    await user.click(screen.getByTestId('sql-import-target-existing'));
    expect((screen.getByTestId('sql-import-modal-table') as HTMLSelectElement).value).toBe('orders');
    const targets = screen.getAllByTestId('sql-import-map-target') as HTMLSelectElement[];
    expect(targets.map((select) => select.value)).toEqual(['id', '']);
    expect(screen.getByTestId('sql-import-modal-summary').textContent).toBe('Add 2 rows to orders · 1 of 2 columns');
    await user.selectOptions(targets[1]!, 'note');

    await user.click(screen.getByTestId('sql-import-modal-confirm'));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    const insert = queries.findIndex((sql) => sql.startsWith('INSERT INTO'));
    expect(queries[insert - 1]).toBe('BEGIN TRANSACTION');
    expect(queries[insert]).toMatch(
      /^INSERT INTO "orders" \("id", "note"\) SELECT CAST\("id" AS INTEGER\), CAST\("label" AS VARCHAR\) FROM read_csv\('lingua_import_[\w-]+\.csv', header = true, delim = ',', auto_detect = true\)$/
    );
    expect(queries[insert + 1]).toBe('COMMIT');
    expect(useUIStore.getState().statusNotice).toMatchObject({
      messageKey: 'sqlWorkspace.import.successInto',
      values: { name: 'orders', count: 2 },
    });
    expect(useWorkspaceSqlStore.getState().tableSources).toEqual({});
  });

  it('rolls back a failed insert, keeps the modal open and says nothing changed', async () => {
    const queries: string[] = [];
    __setDuckDbEngineFactoryForTests(() => Promise.resolve(existingTableEngine(queries, true)));
    const user = userEvent.setup();
    render(<SqlWorkspacePanel />);
    await screen.findByText('orders');
    await user.upload(screen.getByTestId('sql-workspace-import-input'), csvFile('orders.csv'));
    await screen.findByRole('dialog');
    await user.click(screen.getByTestId('sql-import-target-existing'));
    await user.click(screen.getByTestId('sql-import-modal-confirm'));

    await waitFor(() =>
      expect(useUIStore.getState().statusNotice).toMatchObject({
        messageKey: 'sqlWorkspace.import.errorInsert',
        values: { name: 'orders' },
        detail: expect.stringContaining('Could not convert'),
      })
    );
    expect(queries).toContain('ROLLBACK');
    expect(queries).not.toContain('COMMIT');
    expect(screen.getByRole('dialog')).toBeTruthy();
  });

  it('leaves out the detail when the wasm build lost DuckDB\'s reason', async () => {
    const queries: string[] = [];
    const engine = existingTableEngine(queries);
    const connect = engine.connect;
    engine.connect = async () => {
      const connection = await connect();
      return {
        ...connection,
        query: async (sql: string) => {
          if (/^INSERT INTO/i.test(sql)) throw new Error('');
          return connection.query(sql);
        },
      };
    };
    __setDuckDbEngineFactoryForTests(() => Promise.resolve(engine));
    const user = userEvent.setup();
    render(<SqlWorkspacePanel />);
    await screen.findByText('orders');
    await user.upload(screen.getByTestId('sql-workspace-import-input'), csvFile('orders.csv'));
    await screen.findByRole('dialog');
    await user.click(screen.getByTestId('sql-import-target-existing'));
    await user.click(screen.getByTestId('sql-import-modal-confirm'));
    await waitFor(() => expect(useUIStore.getState().statusNotice?.messageKey).toBe('sqlWorkspace.import.errorInsert'));
    expect(useUIStore.getState().statusNotice?.detail).toBeUndefined();
    expect(screen.getByRole('dialog')).toBeTruthy();
  });

  it('reads a CSV again with the chosen delimiter and blocks an empty mapping', async () => {
    const queries: string[] = [];
    __setDuckDbEngineFactoryForTests(() => Promise.resolve(existingTableEngine(queries)));
    const user = userEvent.setup();
    render(<SqlWorkspacePanel />);
    await user.upload(screen.getByTestId('sql-workspace-import-input'), csvFile('orders.csv'));
    await screen.findByRole('dialog');

    await user.selectOptions(screen.getByTestId('sql-import-csv-delimiter'), ';');
    await waitFor(() => expect(queries.some((sql) => sql.includes("delim = ';'"))).toBe(true));
    for (const include of screen.getAllByTestId('sql-import-map-include')) await user.click(include);
    expect(screen.getByTestId('sql-import-modal-summary').textContent).toBe('Map at least one column to import.');
    expect((screen.getByTestId('sql-import-modal-confirm') as HTMLButtonElement).disabled).toBe(true);
  });

  it('records the source format of an imported table for the Explorer tag', async () => {
    const createCalls: string[] = [];
    __setDuckDbEngineFactoryForTests(() => Promise.resolve(importEngine(createCalls)));
    const user = userEvent.setup();
    render(<SqlWorkspacePanel />);
    await user.upload(screen.getByTestId('sql-workspace-import-input'), csvFile());
    await screen.findByRole('dialog');
    await user.click(screen.getByTestId('sql-import-modal-confirm'));
    await waitFor(() =>
      expect(useWorkspaceSqlStore.getState().tableSources).toEqual({ sales_data: 'csv' })
    );
  });
});

describe('SqlWorkspacePanel Instant SQL', () => {
  const seen: string[] = [];
  beforeEach(() => {
    seen.length = 0;
    __setDuckDbEngineFactoryForTests(() =>
      Promise.resolve({
        connect: async () => ({
          query: async (sql: string) => {
            seen.push(sql);
            return sql.startsWith('SELECT json_serialize_sql')
              ? mapArrowTable(arrowTable([{ name: 'j', type: 'VARCHAR' }], [{ j: JSON.stringify({ error: false, statements: [{}] }) }]))
              : mapArrowTable(arrowTable([{ name: 'v', type: 'INTEGER' }], [{ v: 7 }]));
          },
          close: async () => undefined,
        }),
        terminate: async () => undefined,
      })
    );
    useWorkspaceSqlStore.getState().createQuery(createBlankSqlQuery({ id: 'q', name: 'q', query: 'SELECT 7 AS v' }));
  });
  it('samples the statement above the results on Local', async () => {
    render(<SqlWorkspacePanel />);
    const preview = await screen.findByTestId('sql-instant-table');
    expect(preview.textContent).toContain('v INTEGER');
    expect(seen).toContain('SELECT * FROM (\nSELECT 7 AS v\n) AS lingua_instant LIMIT 1000');
    const results = document.querySelector('[data-panel-id="sql-results-pane"]')!;
    expect(results.contains(screen.getByTestId('sql-instant-preview'))).toBe(true);
    // Collapses the unrun empty-result placeholder to a compact footer bar while Instant SQL fills the pane
    expect(screen.getByTestId('sql-result-preview').getAttribute('data-state')).toBe('empty');
    expect(screen.getByTestId('sql-result-preview').getAttribute('data-compact')).toBe('true');

    // The hint states the real sample size, so it cannot drift from INSTANT_SAMPLE_ROWS.
    expect(screen.getByTestId('sql-editor-instant-toggle').getAttribute('title')).toContain('samples 1,000 rows');
    for (const catalog of [enInstant, esInstant]) {
      expect(catalog['sqlWorkspace.instant.toggleOnHint']).toContain('{{rows}}');
    }

    // Toggling Instant off from the editor header brings back the full empty-result state
    fireEvent.click(screen.getByTestId('sql-editor-instant-toggle'));
    expect(screen.queryByTestId('sql-instant-preview')).toBeNull();
    expect(screen.getByTestId('sql-result-preview').getAttribute('data-compact')).toBeNull();
    expect(screen.getByTestId('sql-result-preview-run')).toBeTruthy();
    useSettingsStore.setState({ sqlWorkspaceInstantPreview: true });
  });

  it('keeps the empty-result Run CTA visible below blocked DDL/DML Instant SQL badges', async () => {
    useWorkspaceSqlStore.getState().updateQuery('q', { query: 'CREATE TABLE probe AS SELECT 1 AS x' });
    render(<SqlWorkspacePanel />);
    const preview = await screen.findByTestId('sql-instant-preview');
    expect(preview.textContent).toContain('DML / DDL never auto-run');
    expect(screen.getByTestId('sql-result-preview').getAttribute('data-compact')).toBeNull();
    expect(screen.getByTestId('sql-result-preview-run')).toBeTruthy();
  });

  it('stays off with its setting off', async () => {
    useSettingsStore.setState({ sqlWorkspaceInstantPreview: false });
    render(<SqlWorkspacePanel />);
    await screen.findByTestId('sql-query-editor');
    expect(screen.queryByTestId('sql-instant-preview')).toBeNull();
    expect(seen.some((sql) => sql.includes('lingua_instant'))).toBe(false);
    useSettingsStore.setState({ sqlWorkspaceInstantPreview: true });
  });
});
