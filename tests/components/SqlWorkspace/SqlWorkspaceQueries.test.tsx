import type { PropsWithChildren } from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SqlWorkspacePanel } from '../../../src/renderer/components/SqlWorkspace/SqlWorkspacePanel';
import {
  SQL_SESSION_ROW_CAP,
  sessionRowCap,
  resetSqlRunStateForTests,
  sessionRunSources,
} from '../../../src/renderer/hooks/useSqlRunner';
import {
  CANCEL_SETTLE_MS,
  __setDuckDbEngineFactoryForTests,
  type DuckDbConnection,
  type DuckDbEngineHandle,
} from '../../../src/renderer/runtime/duckdbClient';
import { emitCommand } from '../../../src/renderer/stores/commandBus';
import { useEditorStore } from '../../../src/renderer/stores/editorStore';
import { useLicenseStore } from '../../../src/renderer/stores/licenseStore';
import { useSettingsStore } from '../../../src/renderer/stores/settingsStore';
import { useUIStore } from '../../../src/renderer/stores/uiStore';
import {
  resetWorkspaceSqlStoreForTests,
  useWorkspaceSqlStore,
} from '../../../src/renderer/stores/workspaceSqlStore';
import { createBlankSqlQuery } from '../../../src/shared/sqlWorkspace';
import { createDefaultTab } from '../../../src/renderer/stores/editorTabUtils';
import { moveSqlCursor, pressSqlChord } from '../../__fixtures__/sqlMonacoMock';
import { showColumnRail } from './columnRail.helpers';

vi.mock('react-resizable-panels', () => ({
  Group: ({ children, className }: PropsWithChildren<{ className?: string }>) => (
    <div className={className}>{children}</div>
  ),
  Panel: ({ children, id }: PropsWithChildren<{ id?: string }>) => <div data-panel-id={id}>{children}</div>,
  Separator: () => <div />,
  useDefaultLayout: () => ({ defaultLayout: undefined, onLayoutChanged: vi.fn() }),
}));

vi.mock('@monaco-editor/react', async () => (await import('../../__fixtures__/sqlMonacoMock')).sqlMonacoModule);

const PLAN = JSON.stringify({
  latency: 0,
  system_peak_buffer_memory: 0,
  children: [
    {
      operator_name: 'EXPLAIN_ANALYZE',
      children: [
        {
          operator_name: 'HASH_GROUP_BY',
          operator_timing: 0.002,
          operator_cardinality: 3,
          extra_info: { Groups: '#0' },
          children: [{ operator_name: 'TABLE_SCAN', operator_timing: 0.001, operator_cardinality: 9, children: [] }],
        },
      ],
    },
  ],
});

/** An engine whose `query` answers by SQL; `ran` records every statement. */
function scriptEngine(ran: string[], overrides: Partial<DuckDbConnection> = {}): DuckDbEngineHandle {
  return {
    connect: async () => ({
      query: async (sql: string) => {
        ran.push(sql);
        if (sql.startsWith('SELECT json_serialize_sql')) {
          const statements = sql.includes('smuggled') ? [{}, {}] : [{}];
          return { columns: [], rows: [{ j: JSON.stringify({ error: false, statements }) }], rowCount: 1, tooLarge: false };
        }
        if (sql.startsWith('EXPLAIN')) {
          return { columns: [], rows: [{ explain_key: 'analyzed_plan', explain_value: PLAN }], rowCount: 1, tooLarge: false };
        }
        if (sql.includes('broken')) throw new Error('Catalog Error: broken does not exist');
        return { columns: [{ name: 'a', type: 'INTEGER' }], rows: [{ a: 1 }], rowCount: 1, tooLarge: false };
      },
      close: async () => undefined,
      ...overrides,
    }),
    terminate: async () => undefined,
  };
}

function setFree() {
  useLicenseStore.setState({ token: null, status: { kind: 'free' }, lastVerifiedAt: null });
}

function openQuery(sql: string, extra: Partial<Parameters<typeof createBlankSqlQuery>[0]> = {}) {
  useWorkspaceSqlStore.getState().createQuery(createBlankSqlQuery({ id: 'q1', name: 'Report', query: sql, ...extra }));
}

let ran: string[] = [];

beforeEach(() => {
  localStorage.clear();
  resetWorkspaceSqlStoreForTests();
  resetSqlRunStateForTests();
  useEditorStore.setState({ tabs: [], activeTabId: null });
  useUIStore.setState({ statusNotice: null });
  useSettingsStore.setState({ sqlWorkspaceQueryTimeoutMs: 30_000, sqlWorkspacePersistTables: false });
  setFree();
  ran = [];
  __setDuckDbEngineFactoryForTests(() => Promise.resolve(scriptEngine(ran)));
});

afterEach(() => {
  vi.useRealTimers();
  __setDuckDbEngineFactoryForTests(() => Promise.resolve(scriptEngine([])));
});

describe('SQL query tabs and the Free budget', () => {
  it('counts query tabs toward the three Free tabs and shows the hint', async () => {
    const user = userEvent.setup();
    useEditorStore.getState().addTab(createDefaultTab('javascript'));
    useEditorStore.getState().addSqlTab();
    openQuery('SELECT 1');
    render(<SqlWorkspacePanel />);
    expect(screen.getByTestId('sql-query-tabs-free-hint').textContent).toBe('Free: 3 open tabs, SQL included');

    await user.click(screen.getByTestId('sql-query-tabs-create'));
    expect(useWorkspaceSqlStore.getState().openQueryIds).toHaveLength(2);
    expect(screen.getAllByTestId('sql-query-tab')[1]?.textContent).toContain('Scratch 1');

    await user.click(screen.getByTestId('sql-query-tabs-create'));
    expect(useWorkspaceSqlStore.getState().openQueryIds).toHaveLength(2);
    expect(useUIStore.getState().statusNotice?.messageKey).toBe('upsell.freeCeilingReached');
    // And a code tab cannot squeeze in past the SQL query tabs either.
    useEditorStore.getState().addTab(createDefaultTab('python'));
    expect(useEditorStore.getState().tabs.filter((tab) => tab.kind !== 'sql')).toHaveLength(1);
  });

  it('asks before closing a scratch with text, and Discard drops it', async () => {
    const user = userEvent.setup();
    openQuery('SELECT 1', { kind: 'scratch', name: 'Scratch 1' });
    render(<SqlWorkspacePanel />);
    expect(screen.getByTestId('sql-query-tab-unsaved')).toBeTruthy();
    await user.click(screen.getByTestId('sql-query-tab-close'));
    expect(screen.getByTestId('sql-close-scratch')).toBeTruthy();
    await user.click(screen.getByTestId('sql-close-scratch-confirm'));
    expect(useWorkspaceSqlStore.getState().queries).toHaveLength(0);
    expect(screen.getByTestId('sql-workspace-empty')).toBeTruthy();
  });

  it('saves a scratch into a new folder with Mod+S', async () => {
    const user = userEvent.setup();
    openQuery('SELECT 1', { kind: 'scratch', name: 'Scratch 1' });
    render(<SqlWorkspacePanel />);
    act(() => pressSqlChord('save'));
    const popover = screen.getByTestId('sql-save-popover');
    expect(within(popover).getByTestId('sql-save-connection').textContent).toBe('Local · DuckDB');
    await user.clear(screen.getByTestId('sql-save-name'));
    await user.type(screen.getByTestId('sql-save-name'), 'Orders by city');
    await user.selectOptions(screen.getByTestId('sql-save-folder'), 'New folder…');
    await user.type(screen.getByTestId('sql-save-new-folder'), 'Reports');
    await user.click(screen.getByTestId('sql-save-confirm'));
    expect(useWorkspaceSqlStore.getState().getQuery('q1')).toMatchObject({ name: 'Orders by city', folder: 'Reports' });
    expect(useWorkspaceSqlStore.getState().getQuery('q1')?.kind).toBeUndefined();
    expect(screen.getByTestId('sql-query-folder').textContent).toContain('Reports');
  });

  it('closes the save popover when another tab becomes active, so it never saves that one', async () => {
    const user = userEvent.setup();
    useWorkspaceSqlStore.getState().createQuery(createBlankSqlQuery({ id: 'saved', name: 'Report', query: 'SELECT 9' }));
    openQuery('SELECT 1', { kind: 'scratch', name: 'Scratch 1' });
    render(<SqlWorkspacePanel />);
    act(() => pressSqlChord('save'));
    expect(screen.getByTestId('sql-save-popover')).toBeTruthy();
    await user.click(screen.getAllByRole('tab', { name: 'Report' })[0]!);
    expect(screen.queryByTestId('sql-save-popover')).toBeNull();
    await user.click(screen.getAllByRole('tab', { name: /Scratch 1/ })[0]!);
    expect(screen.queryByTestId('sql-save-popover')).toBeNull();
    expect(useWorkspaceSqlStore.getState().getQuery('saved')).toMatchObject({ name: 'Report' });
  });

  it('saves a copy with Save as from the app shortcut', async () => {
    const user = userEvent.setup();
    openQuery('SELECT 1');
    render(<SqlWorkspacePanel />);
    act(() => {
      emitCommand('workspace.save', { kind: 'sql', as: true });
    });
    expect((screen.getByTestId('sql-save-name') as HTMLInputElement).value).toBe('Report copy');
    await user.click(screen.getByTestId('sql-save-confirm'));
    const state = useWorkspaceSqlStore.getState();
    expect(state.queries).toHaveLength(2);
    expect(state.openQueryIds).toEqual([state.activeQueryId]);
    expect(state.getQuery(state.activeQueryId!)?.name).toBe('Report copy');
  });

  it('focuses the name only once the save popover is placed, since a hidden field cannot take focus', () => {
    openQuery('SELECT 1');
    render(<SqlWorkspacePanel />);
    const popoverStateAtFocus: string[] = [];
    const nativeFocus = HTMLElement.prototype.focus;
    const focus = vi.spyOn(HTMLElement.prototype, 'focus').mockImplementation(function (this: HTMLElement, options) {
      if (this.dataset.testid === 'sql-save-name') {
        popoverStateAtFocus.push(this.closest<HTMLElement>('[data-testid="sql-save-popover"]')!.style.visibility);
      }
      nativeFocus.call(this, options);
    });
    act(() => {
      emitCommand('workspace.save', { kind: 'sql', as: true });
    });
    focus.mockRestore();
    const name = screen.getByTestId('sql-save-name');
    expect(popoverStateAtFocus.length).toBeGreaterThan(0);
    expect(popoverStateAtFocus).not.toContain('hidden');
    expect(document.activeElement).toBe(name);
  });

  it('saves a copy with the text typed just before Save as', () => {
    openQuery('SELECT 1');
    render(<SqlWorkspacePanel />);
    fireEvent.change(screen.getByTestId('sql-query-editor-textarea'), { target: { value: 'SELECT 2' } });
    act(() => {
      emitCommand('workspace.save', { kind: 'sql', as: true });
    });
    fireEvent.click(screen.getByTestId('sql-save-confirm'));
    const state = useWorkspaceSqlStore.getState();
    expect(state.getQuery(state.activeQueryId!)).toMatchObject({ name: 'Report copy', query: 'SELECT 2' });
  });
});

describe('SQL run modes', () => {
  it('runs every statement on one connection with a result tab each, and stops at the first error', async () => {
    openQuery('SELECT 1; SELECT broken; SELECT 3');
    render(<SqlWorkspacePanel />);
    act(() => pressSqlChord('all'));
    await screen.findByTestId('sql-result-tabs');
    expect(ran.filter((sql) => !sql.startsWith('SELECT table_schema') && !sql.includes('duckdb_'))).toEqual([
      'SELECT 1',
      'SELECT broken',
    ]);
    expect(screen.getByTestId('sql-result-tab-result-0').textContent).toBe('Result 1 · 1 row');
    expect(screen.getByTestId('sql-result-tab-result-1').textContent).toBe('Result 2 · SQL error');
    fireEvent.click(screen.getByTestId('sql-result-tab-messages'));
    const statuses = screen.getAllByTestId('sql-run-message').map((line) => line.dataset.status);
    expect(statuses).toEqual(['success', 'sql-error', 'not-run']);
    const history = useWorkspaceSqlStore.getState().history;
    expect(history.map((entry) => [entry.sql, entry.status])).toEqual([
      ['SELECT broken', 'sql-error'],
      ['SELECT 1', 'success'],
    ]);
    expect(history[0]).not.toHaveProperty('rows');
  });

  it('opens Explain in the Plan view without touching the query', async () => {
    openQuery('SELECT city, count(*) FROM t GROUP BY 1');
    render(<SqlWorkspacePanel />);
    fireEvent.click(screen.getByTestId('sql-query-editor-run-menu'));
    fireEvent.click(screen.getByTestId('sql-run-menu-explain'));
    await screen.findByTestId('sql-plan-view');
    expect(ran).toContain('EXPLAIN (ANALYZE, FORMAT JSON) SELECT city, count(*) FROM t GROUP BY 1');
    const nodes = screen.getAllByTestId('sql-plan-node');
    expect(nodes.map((node) => node.querySelector('span')?.textContent)).toEqual(['HASH_GROUP_BY', 'TABLE_SCAN']);
    expect(nodes[0]?.dataset.slowest).toBe('true');
    expect(screen.getByTestId('sql-plan-total').textContent).toBe('Total 3.00 ms');
    expect(useWorkspaceSqlStore.getState().getQuery('q1')?.query).toBe('SELECT city, count(*) FROM t GROUP BY 1');
    expect(useWorkspaceSqlStore.getState().history).toEqual([]);
  });

  it('only plans a statement DuckDB reads as more than one SELECT', async () => {
    openQuery('SELECT 1 AS smuggled');
    render(<SqlWorkspacePanel />);
    fireEvent.click(screen.getByTestId('sql-query-editor-run-menu'));
    fireEvent.click(screen.getByTestId('sql-run-menu-explain'));
    await screen.findByTestId('sql-plan-view');
    expect(ran).toContain('EXPLAIN (FORMAT JSON) SELECT 1 AS smuggled');
    expect(ran.some((sql) => sql.startsWith('EXPLAIN (ANALYZE'))).toBe(false);
  });

  it('masks credentials before a run reaches History', async () => {
    openQuery("CREATE SECRET s (TYPE S3, KEY_ID 'AKIA1', SECRET 'shh')");
    render(<SqlWorkspacePanel />);
    act(() => pressSqlChord('statement'));
    await waitFor(() => expect(useWorkspaceSqlStore.getState().history).toHaveLength(1));
    expect(useWorkspaceSqlStore.getState().history[0]?.sql).toBe("CREATE SECRET s (TYPE S3, KEY_ID '•••', SECRET '•••')");
  });

  it('runs the statement under the cursor and the gutter-free default is the first one', async () => {
    const sql = 'SELECT 1;\nSELECT 2';
    openQuery(sql);
    render(<SqlWorkspacePanel />);
    act(() => moveSqlCursor(sql.length));
    act(() => pressSqlChord('statement'));
    await waitFor(() => expect(useWorkspaceSqlStore.getState().history).toHaveLength(1));
    expect(useWorkspaceSqlStore.getState().history[0]?.sql).toBe('SELECT 2');
    expect(screen.queryByTestId('sql-result-tabs')).toBeNull();
    expect((await screen.findByTestId('sql-result-preview-statement-count')).textContent).toBe('statement 2 of 2');
  });

  it('names no statement position when the editor holds one statement', async () => {
    openQuery('SELECT 1');
    render(<SqlWorkspacePanel />);
    act(() => pressSqlChord('statement'));
    await screen.findByTestId('sql-status-pill');
    expect(screen.queryByTestId('sql-result-preview-statement-count')).toBeNull();
  });

  it('cancels a running query, records it, and the next query still runs', async () => {
    let release: () => void = () => {};
    let first = true;
    __setDuckDbEngineFactoryForTests(() =>
      Promise.resolve(
        scriptEngine(ran, {
          stream: async () => ({
            fields: () => [],
            next: () =>
              first
                ? new Promise<null>((resolve) => {
                    release = () => resolve(null);
                  })
                : Promise.resolve(null),
          }),
          cancel: async () => {
            first = false;
            release();
            return true;
          },
        })
      )
    );
    openQuery('SELECT * FROM range(100000000)');
    render(<SqlWorkspacePanel />);
    act(() => pressSqlChord('statement'));
    fireEvent.click(await screen.findByTestId('sql-query-editor-cancel'));
    await screen.findByTestId('sql-result-preview-cancelled');
    expect(useWorkspaceSqlStore.getState().history[0]?.status).toBe('cancelled');
    expect(screen.queryByTestId('sql-stuck-band')).toBeNull();
    await screen.findByTestId('sql-query-editor-run');
    act(() => pressSqlChord('statement'));
    await waitFor(() => expect(useWorkspaceSqlStore.getState().history[0]?.status).toBe('success'));
  });

  it('keeps a running query cancellable after the SQL tab unmounts and comes back', async () => {
    let release: () => void = () => {};
    __setDuckDbEngineFactoryForTests(() =>
      Promise.resolve(
        scriptEngine(ran, {
          stream: async () => ({
            fields: () => [],
            next: () => new Promise<null>((resolve) => (release = () => resolve(null))),
          }),
          cancel: async () => {
            release();
            return true;
          },
        })
      )
    );
    openQuery('SELECT * FROM slow');
    const first = render(<SqlWorkspacePanel />);
    act(() => pressSqlChord('statement'));
    await screen.findByTestId('sql-query-editor-cancel');
    first.unmount();
    render(<SqlWorkspacePanel />);
    fireEvent.click(await screen.findByTestId('sql-query-editor-cancel'));
    await screen.findByTestId('sql-result-preview-cancelled');
    expect(useWorkspaceSqlStore.getState().history[0]?.status).toBe('cancelled');
  });

  it('forgets the run source of a query that no longer exists', async () => {
    openQuery('SELECT 1');
    useWorkspaceSqlStore.getState().createQuery(createBlankSqlQuery({ id: 'q2', name: 'Other', query: 'SELECT 2' }));
    sessionRunSources.set('gone', { recordedAt: 'x', query: 'SELECT 0' });
    render(<SqlWorkspacePanel />);
    act(() => pressSqlChord('statement'));
    await waitFor(() => expect(sessionRunSources.has('q2')).toBe(true));
    expect(sessionRunSources.has('gone')).toBe(false);
  });

  it('offers to restart the engine when a query ignores Cancel', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const terminate = vi.fn(async () => undefined);
    __setDuckDbEngineFactoryForTests(() =>
      Promise.resolve({
        ...scriptEngine(ran, {
          stream: async () => ({ fields: () => [], next: () => new Promise<null>(() => {}) }),
          cancel: async () => true,
          close: () => new Promise<void>(() => {}),
        }),
        terminate,
      })
    );
    openQuery('SELECT * FROM stuck');
    render(<SqlWorkspacePanel />);
    act(() => pressSqlChord('statement'));
    fireEvent.click(await screen.findByTestId('sql-query-editor-cancel'));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(CANCEL_SETTLE_MS);
    });
    fireEvent.click(await screen.findByTestId('sql-restart-engine'));
    await waitFor(() => expect(terminate).toHaveBeenCalled());
    await waitFor(() => expect(screen.queryByTestId('sql-stuck-band')).toBeNull());
  });

  it('offers the engine restart when a cancelled profile keeps DuckDB running', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const base = scriptEngine(ran);
    __setDuckDbEngineFactoryForTests(() =>
      Promise.resolve({
        ...base,
        connect: async () => {
          const connection = await base.connect();
          return {
            ...connection,
            query: (sql: string) => (sql.includes('SUMMARIZE') ? new Promise<never>(() => {}) : connection.query(sql)),
            cancel: async () => true,
          };
        },
      })
    );
    openQuery('SELECT a FROM t');
    render(<SqlWorkspacePanel />);
    act(() => pressSqlChord('statement'));
    fireEvent.click(await screen.findByRole('button', { name: 'Profile' }));
    fireEvent.click(await screen.findByTestId('sql-column-profile-cancel'));
    expect(screen.queryByTestId('sql-stuck-band')).toBeNull();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(CANCEL_SETTLE_MS);
    });
    expect(await screen.findByTestId('sql-stuck-band')).toBeTruthy();
    expect(screen.getByTestId('sql-column-profile-cancelled')).toBeTruthy();
  });
});

describe('SQL history section', () => {
  it('searches runs and opens one in a new scratch without running it', async () => {
    const user = userEvent.setup();
    openQuery('SELECT 1');
    useWorkspaceSqlStore.getState().recordHistory({
      version: 1,
      id: 'h1',
      sql: 'SELECT * FROM orders',
      status: 'success',
      durationMs: 4,
      rowCount: 2,
      recordedAt: '2026-10-20T10:00:00.000Z',
    });
    useWorkspaceSqlStore.getState().recordHistory({
      version: 1,
      id: 'h2',
      sql: 'SELECT * FROM cities',
      status: 'sql-error',
      durationMs: 1,
      rowCount: 0,
      recordedAt: '2026-10-20T10:01:00.000Z',
    });
    render(<SqlWorkspacePanel />);
    await user.click(screen.getByTestId('sql-history-toggle'));
    await user.type(screen.getByTestId('sql-history-search'), 'orders');
    const rows = screen.getAllByTestId('sql-history-row');
    expect(rows).toHaveLength(1);
    await user.click(rows[0]!);
    const state = useWorkspaceSqlStore.getState();
    const opened = state.getQuery(state.activeQueryId!);
    expect(opened).toMatchObject({ kind: 'scratch', query: 'SELECT * FROM orders' });
    expect(ran.filter((sql) => sql === 'SELECT * FROM orders')).toEqual([]);
  });
});

describe('Load more', () => {
  /** A stream of `batches` batches of `size` rows numbered from 0; `cancelled` counts when it is let go. */
  function streamingEngine(batches: number, size: number, failAt = Number.POSITIVE_INFINITY) {
    const state = { closed: 0, cancelled: 0 };
    __setDuckDbEngineFactoryForTests(() =>
      Promise.resolve(
        scriptEngine(ran, {
          stream: async () => {
            let index = 0;
            return {
              fields: () => [{ name: 'n', type: { toString: () => 'Int64' } }],
              next: async () => {
                if (index >= batches) return null;
                index += 1;
                if (index >= failAt) throw new Error('Connection closed');
                const from = (index - 1) * size;
                return {
                  numRows: size,
                  schema: { fields: [{ name: 'n', type: { toString: () => 'Int64' } }] },
                  toArray: () => Array.from({ length: size }, (_, i) => ({ n: from + i })),
                };
              },
            };
          },
          cancel: async () => {
            state.cancelled += 1;
            return true;
          },
          close: async () => {
            state.closed += 1;
          },
        })
      )
    );
    return state;
  }

  it('pages through the window, then keeps reading the open stream', async () => {
    const user = userEvent.setup();
    useSettingsStore.setState({ sqlWorkspaceRowDisplayLimit: 5000 });
    const stream = streamingEngine(20, 2_000);
    openQuery('SELECT * FROM big');
    render(<SqlWorkspacePanel />);
    act(() => pressSqlChord('statement'));
    expect(await screen.findByText(/5,000 in view/)).toBeTruthy();
    expect(screen.getByTestId('sql-status-pill').textContent).toBe('≥ 10,000rows');
    expect(stream.cancelled).toBe(0);
    await user.click(screen.getByTestId('sql-result-load-more'));
    expect(await screen.findByText(/10,000 in view/)).toBeTruthy();
    await user.click(screen.getByTestId('sql-result-load-more'));
    expect(await screen.findByText(/15,000 in view/)).toBeTruthy();
    expect(screen.getByTestId('sql-status-pill').textContent).toBe('≥ 15,000rows');
    // The first rows of the stream follow the window without a gap.
    showColumnRail();
    expect(screen.getByTestId('sql-column-rail-sample').textContent).toContain('15,000');
    while (screen.queryByTestId('sql-result-load-more')) {
      await user.click(screen.getByTestId('sql-result-load-more'));
      await waitFor(() => expect(screen.queryByTestId('sql-result-loading-more')).toBeNull());
    }
    // Once the stream is drained the total is exact.
    await waitFor(() => expect(screen.getByTestId('sql-status-pill').textContent).toBe('40,000rows'));
    expect(screen.queryByText(/in view/)).toBeNull();
    await waitFor(() => expect(stream.cancelled).toBe(1));
    expect(screen.queryByTestId('sql-result-load-more')).toBeNull();
  });

  // Twenty dependent Load more round trips, each re-profiling up to 100k rows; coverage runs pass 5 s.
  it('stops reading at the session cap and lets the stream go', async () => {
    const user = userEvent.setup();
    useSettingsStore.setState({ sqlWorkspaceRowDisplayLimit: 5000 });
    const stream = streamingEngine(1_000, 2_000);
    openQuery('SELECT * FROM huge');
    render(<SqlWorkspacePanel />);
    act(() => pressSqlChord('statement'));
    await screen.findByTestId('sql-result-load-more');
    for (let page = 0; page < SQL_SESSION_ROW_CAP / 5000 + 2; page += 1) {
      const more = screen.queryByTestId('sql-result-load-more');
      if (!more) break;
      await user.click(more);
      await waitFor(() => expect(screen.queryByTestId('sql-result-loading-more')).toBeNull());
    }
    expect(screen.queryByTestId('sql-result-load-more')).toBeNull();
    showColumnRail();
    expect(screen.getByTestId('sql-column-rail-sample').textContent).toContain('100,000');
    await waitFor(() => expect(stream.cancelled).toBe(1));
  }, 15_000);

  it('holds fewer rows of a wide result', () => {
    expect(sessionRowCap(4)).toBe(SQL_SESSION_ROW_CAP);
    expect(sessionRowCap(100)).toBe(40_000);
  });

  it('says when reading more rows fails and keeps the total a lower bound', async () => {
    const user = userEvent.setup();
    useSettingsStore.setState({ sqlWorkspaceRowDisplayLimit: 5000 });
    streamingEngine(20, 2_000, 8);
    openQuery('SELECT * FROM big');
    render(<SqlWorkspacePanel />);
    act(() => pressSqlChord('statement'));
    await screen.findByText(/5,000 in view/);
    await user.click(screen.getByTestId('sql-result-load-more'));
    await screen.findByText(/10,000 in view/);
    await user.click(screen.getByTestId('sql-result-load-more'));
    await waitFor(() =>
      expect(useUIStore.getState().statusNotice).toMatchObject({
        messageKey: 'sqlWorkspace.grid.loadMoreFailed',
        detail: 'Connection closed',
      })
    );
    expect(screen.queryByTestId('sql-result-load-more')).toBeNull();
    expect(screen.getByTestId('sql-status-pill').textContent).toMatch(/^≥ 1\d,\d{3}rows$/);
  });

  it('lets the open stream go when another query runs', async () => {
    const stream = streamingEngine(20, 2_000);
    openQuery('SELECT * FROM big');
    render(<SqlWorkspacePanel />);
    act(() => pressSqlChord('statement'));
    await screen.findByTestId('sql-result-load-more');
    expect(stream.cancelled).toBe(0);
    act(() => pressSqlChord('statement'));
    await waitFor(() => expect(stream.cancelled).toBeGreaterThanOrEqual(1));
  });
});
