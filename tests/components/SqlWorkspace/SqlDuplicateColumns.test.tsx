import { fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SqlResponseV1 } from '../../../src/shared/sqlWorkspace';
import { SqlResultPreview } from '../../../src/renderer/components/SqlWorkspace/SqlResultPreview';
import { NO_EDITS } from '../../../src/renderer/components/SqlWorkspace/sqlRowEditModel';

const exportFullResultMock = vi.fn();

vi.mock('../../../src/renderer/components/SqlWorkspace/sqlFullExport', async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import('../../../src/renderer/components/SqlWorkspace/sqlFullExport')
    >();
  return {
    ...actual,
    exportFullResult: (...args: unknown[]) => exportFullResultMock(...args),
  };
});

vi.mock('../../../src/renderer/components/Console/RichValueChart', () => ({
  RichValueChart: ({ payload }: { payload: { spec: Record<string, unknown> } }) => (
    <div data-testid="mock-vega-chart">{JSON.stringify(payload.spec.data)}</div>
  ),
}));

const dupResponse: SqlResponseV1 = {
  version: 1,
  status: 'success',
  columns: [
    { name: 'id', type: 'Int32' },
    { name: 'id', type: 'Int32', key: 'id_2' },
    { name: 'id_1', type: 'Int32' },
    { name: 'name', type: 'Utf8' },
  ],
  rows: [
    { id: 10, id_2: 100, id_1: 300, name: 'Ada' },
    { id: 11, id_2: 99, id_1: 301, name: 'Grace' },
  ],
  rowCount: 2,
  durationMs: 3,
  tooLarge: false,
  statementCount: 1,
  recordedAt: '2026-12-26T00:00:00.000Z',
};

describe('SqlResultPreview with repeated column names', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    exportFullResultMock.mockReset();
  });

  it('renders both duplicate headers with distinct values, positional titles, and zero React key errors', () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    render(<SqlResultPreview response={dupResponse} isExecuting={false} rowDisplayLimit={100} />);

    const sortButtons = screen.getAllByTestId('sql-result-preview-sort');
    expect(sortButtons).toHaveLength(4);
    expect(sortButtons[0]!.getAttribute('data-column')).toBe('id');
    expect(sortButtons[1]!.getAttribute('data-column')).toBe('id_2');
    expect(sortButtons[0]!.textContent).toContain('id');
    expect(sortButtons[1]!.textContent).toContain('id');
    expect(sortButtons[0]!.getAttribute('title')).toContain('id (#1)');
    expect(sortButtons[1]!.getAttribute('title')).toContain('id (#2)');
    expect(sortButtons[0]!.getAttribute('aria-label')).toContain('id (#1)');
    expect(sortButtons[1]!.getAttribute('aria-label')).toContain('id (#2)');

    const rows = screen.getAllByTestId('sql-result-preview-row');
    expect(rows).toHaveLength(2);
    const firstCells = within(rows[0]!).getAllByRole('gridcell');
    expect(firstCells.map((c) => c.textContent)).toEqual(['10', '100', '300', 'Ada']);
    const secondCells = within(rows[1]!).getAllByRole('gridcell');
    expect(secondCells.map((c) => c.textContent)).toEqual(['11', '99', '301', 'Grace']);

    const keyErrors = errorSpy.mock.calls.filter((args) => String(args[0]).includes('same key'));
    expect(keyErrors).toEqual([]);
  });

  it('sorts the second repeated column independently and displays its positional label in ValueViewer', async () => {
    const user = userEvent.setup();
    render(<SqlResultPreview response={dupResponse} isExecuting={false} rowDisplayLimit={100} />);

    const sortButtons = screen.getAllByTestId('sql-result-preview-sort');
    await user.click(sortButtons[1]!);

    const rows = screen.getAllByTestId('sql-result-preview-row');
    expect(
      within(rows[0]!)
        .getAllByRole('gridcell')
        .map((c) => c.textContent)
    ).toEqual(['11', '99', '301', 'Grace']);

    // Double-click the 2nd id cell in row 0 -> opens SqlValueViewer with label "id (#2)" and value 99 (not internal key id_2).
    const secondIdCell = within(rows[0]!).getAllByRole('gridcell')[1]!;
    await user.dblClick(secondIdCell);
    const viewer = screen.getByTestId('sql-value-viewer');
    expect(viewer.textContent).toContain('id (#2)');
    expect(viewer.textContent).not.toContain('id_2');
    expect(viewer.textContent).toContain('99');
  });

  it('keeps positional labels stable when columns are reordered and keeps rail predicate insertion disabled even after hiding one duplicate', async () => {
    const user = userEvent.setup();
    const onInsertPredicate = vi.fn();
    render(
      <SqlResultPreview
        response={dupResponse}
        isExecuting={false}
        rowDisplayLimit={100}
        onInsertPredicate={onInsertPredicate}
      />
    );

    // Open column rail.
    await user.click(screen.getByTestId('sql-column-rail-toggle'));
    const rail = screen.getByTestId('sql-column-rail');
    const railItems = within(rail).getAllByTestId('sql-rail-column');
    expect(railItems.map((el) => el.getAttribute('data-column'))).toEqual([
      'id',
      'id_2',
      'id_1',
      'name',
    ]);
    expect(railItems[0]!.textContent).toContain('id (#1)');
    expect(railItems[1]!.textContent).toContain('id (#2)');

    // Repeated columns have disabled histogram bins; unique text column remains clickable.
    const binsInFirstId = within(railItems[0]!).getAllByTestId('sql-rail-bin');
    expect(binsInFirstId.every((btn) => (btn as HTMLButtonElement).disabled)).toBe(true);
    const nameChips = within(railItems[3]!).getAllByTestId('sql-rail-value');
    expect((nameChips[0] as HTMLButtonElement).disabled).toBe(false);
    await user.click(nameChips[0]!);
    expect(onInsertPredicate).toHaveBeenCalledTimes(1);

    // Open column picker -> reorder 2nd id up and hide 1st id.
    await user.click(screen.getByTestId('sql-columns-chip'));
    const picker = screen.getByTestId('sql-column-picker');
    const moveUpButtons = within(picker).getAllByRole('button', { name: /move/i });
    // Move second item (id_2) up -> swaps with id.
    await user.click(moveUpButtons[2]!);
    // Toggle off the first id (data-column="id").
    const toggles = within(picker).getAllByTestId('sql-column-toggle');
    const firstIdToggle = toggles.find((el) => el.getAttribute('data-column') === 'id')!;
    await user.click(firstIdToggle);

    // Remaining id column (id_2) still shows "id (#2)" and still has disabled predicate insertion in the rail.
    const remainingRailItems = within(screen.getByTestId('sql-column-rail')).getAllByTestId(
      'sql-rail-column'
    );
    expect(remainingRailItems[0]!.getAttribute('data-column')).toBe('id_2');
    expect(remainingRailItems[0]!.textContent).toContain('id (#2)');
    const remainingBins = within(remainingRailItems[0]!).getAllByTestId('sql-rail-bin');
    expect(remainingBins.every((btn) => (btn as HTMLButtonElement).disabled)).toBe(true);
  });

  it('disables row editing and hides SqlRowEditBar when column names repeat', () => {
    render(
      <SqlResultPreview
        response={dupResponse}
        isExecuting={false}
        rowDisplayLimit={100}
        source={{ sql: 'SELECT * FROM orders', origin: 'table' }}
        rowEdits={{
          target: {
            table: { schema: 'main', name: 'orders', label: 'orders' },
            keyColumns: ['id'],
            columns: [
              { name: 'id', type: 'INTEGER', nullable: false, primaryKey: true, hasDefault: false },
              {
                name: 'name',
                type: 'VARCHAR',
                nullable: true,
                primaryKey: false,
                hasDefault: false,
              },
            ],
            engine: 'duckdb',
          },
          edits: NO_EDITS,
          update: vi.fn(),
          onCommit: vi.fn(),
          onDiscard: vi.fn(),
          committing: false,
        }}
      />
    );

    expect(screen.queryByTestId('sql-row-edit-bar')).toBeNull();
  });

  it('allows full export on unmodified repeated-column results and disables fullSql once filtered or sorted', async () => {
    const user = userEvent.setup();
    render(
      <SqlResultPreview
        response={{ ...dupResponse, rowCount: 50, tooLarge: true }}
        isExecuting={false}
        rowDisplayLimit={100}
        source={{
          sql: 'SELECT o.id, c.id, o.id_1, c.name FROM orders o JOIN customers c ON o.id = c.id',
          origin: 'editor',
        }}
        handoffs={{
          fullResult: {
            sql: 'SELECT o.id, c.id, o.id_1, c.name FROM orders o JOIN customers c ON o.id = c.id',
            timeoutMs: 10_000,
          },
        }}
      />
    );

    // Unmodified: Parquet is allowed (fullSql is passed).
    await user.click(screen.getByTestId('sql-result-preview-export'));
    await user.click(screen.getByTestId('sql-export-format-parquet'));
    expect((screen.getByTestId('sql-export-download') as HTMLButtonElement).disabled).toBe(false);
    fireEvent.keyDown(document, { key: 'Escape' });

    // Sort by 2nd id -> now transformed, fullSql omitted, Parquet blocked.
    const sortButtons = screen.getAllByTestId('sql-result-preview-sort');
    await user.click(sortButtons[1]!);
    await user.click(screen.getByTestId('sql-result-preview-export'));
    await user.click(screen.getByTestId('sql-export-format-parquet'));
    expect((screen.getByTestId('sql-export-download') as HTMLButtonElement).disabled).toBe(true);
  });

  it('treats case-insensitive duplicate names as ambiguous for buildGridSql, rail predicates, full export, and profile', async () => {
    const user = userEvent.setup();
    const { buildGridSql } = await import(
      '../../../src/renderer/components/SqlWorkspace/sqlResultFilters'
    );
    const caseCols = [
      { name: 'id', type: 'INTEGER' },
      { name: 'ID', type: 'INTEGER' },
      { name: 'name', type: 'VARCHAR' },
    ];
    expect(
      buildGridSql(
        'SELECT 1 AS id, 2 AS ID, \'Ada\' AS name',
        [{ id: '1', column: 'ID', op: '=', value: '2' }],
        { column: null, direction: 'asc' },
        caseCols,
        { order: [], hidden: [] }
      )
    ).toBeNull();

    const onInsertPredicate = vi.fn();
    const onProfileQuery = vi.fn();
    render(
      <SqlResultPreview
        response={{
          version: 1,
          status: 'success',
          columns: caseCols,
          rows: [
            { id: 1, ID: 2, name: 'Ada' },
            { id: 3, ID: 4, name: 'Grace' },
          ],
          rowCount: 50,
          durationMs: 2,
          tooLarge: true,
          statementCount: 1,
          recordedAt: '2026-12-26T00:00:01.000Z',
        }}
        isExecuting={false}
        rowDisplayLimit={100}
        onInsertPredicate={onInsertPredicate}
        profileQuerySource="SELECT 1 AS id, 2 AS ID, 'Ada' AS name"
        onProfileQuery={onProfileQuery}
        handoffs={{
          fullResult: {
            sql: "SELECT 1 AS id, 2 AS ID, 'Ada' AS name",
            timeoutMs: 10_000,
          },
        }}
      />
    );

    // Profile button must be disabled/hidden when keys collide case-insensitively.
    expect(screen.queryByRole('button', { name: 'Profile' })).toBeNull();

    // Column rail disables predicate insertion on both `id` and `ID`, leaving `name` clickable.
    if (!screen.queryByTestId('sql-column-rail')) {
      await user.click(screen.getByTestId('sql-column-rail-toggle'));
    }
    const railItems = within(screen.getByTestId('sql-column-rail')).getAllByTestId('sql-rail-column');
    expect(within(railItems[0]!).getAllByTestId('sql-rail-bin').every((b) => (b as HTMLButtonElement).disabled)).toBe(true);
    expect(within(railItems[1]!).getAllByTestId('sql-rail-bin').every((b) => (b as HTMLButtonElement).disabled)).toBe(true);
    const nameChips = within(railItems[2]!).getAllByTestId('sql-rail-value');
    expect((nameChips[0] as HTMLButtonElement).disabled).toBe(false);

    // Full COPY / Parquet is disabled even without grid transforms so DuckDB cannot silently rename ID -> ID_1.
    await user.click(screen.getByTestId('sql-result-preview-export'));
    await user.click(screen.getByTestId('sql-export-format-parquet'));
    expect((screen.getByTestId('sql-export-download') as HTMLButtonElement).disabled).toBe(true);
  });

  it('selects cells whose column key is empty string on click in SqlVirtualGrid', async () => {
    const user = userEvent.setup();
    render(
      <SqlResultPreview
        response={{
          version: 1,
          status: 'success',
          columns: [
            { name: '', type: 'INTEGER' },
            { name: '', type: 'INTEGER', key: '_1' },
          ],
          rows: [{ '': 10, _1: 20 }],
          rowCount: 1,
          durationMs: 1,
          tooLarge: false,
          statementCount: 1,
          recordedAt: '2026-12-26T00:00:02.000Z',
        }}
        isExecuting={false}
        rowDisplayLimit={100}
      />
    );

    const cells = within(screen.getAllByTestId('sql-result-preview-row')[0]!).getAllByRole('gridcell');
    expect(cells[0]!.getAttribute('data-column')).toBe('');
    await user.click(cells[0]!);
    expect(cells[0]!.getAttribute('aria-selected')).toBe('true');
  });

  it('submits a filter condition on an empty-string column key in SqlResultToolbar', async () => {
    const user = userEvent.setup();
    render(
      <SqlResultPreview
        response={{
          version: 1,
          status: 'success',
          columns: [
            { name: '', type: 'INTEGER' },
            { name: '', type: 'INTEGER', key: '_1' },
          ],
          rows: [
            { '': 10, _1: 20 },
            { '': 30, _1: 40 },
          ],
          rowCount: 2,
          durationMs: 1,
          tooLarge: false,
          statementCount: 1,
          recordedAt: '2026-12-26T00:00:02.500Z',
        }}
        isExecuting={false}
        rowDisplayLimit={100}
      />
    );

    await user.click(screen.getByTestId('sql-condition-new'));
    expect((screen.getByTestId('sql-condition-column') as HTMLSelectElement).value).toBe('');
    await user.type(screen.getByTestId('sql-condition-value'), '10');
    await user.click(screen.getByTestId('sql-condition-add'));

    expect(screen.getAllByTestId('sql-condition-chip')).toHaveLength(1);
    const rows = screen.getAllByTestId('sql-result-preview-row');
    expect(rows).toHaveLength(1);
    expect(within(rows[0]!).getAllByRole('gridcell').map((cell) => cell.textContent)).toEqual(['10', '20']);
  });

  it('passes repeated columns into onProfileQuery and hides Profile when a column key is empty', async () => {
    const user = userEvent.setup();
    const onProfileQuery = vi.fn().mockResolvedValue({
      status: 'success',
      profiles: [],
      tooLarge: false,
    });
    const { rerender } = render(
      <SqlResultPreview
        response={dupResponse}
        isExecuting={false}
        rowDisplayLimit={100}
        profileQuerySource="SELECT 10 AS id, 100 AS id, 300 AS id_1, 'Ada' AS name"
        onProfileQuery={onProfileQuery}
      />
    );

    await user.click(screen.getByRole('button', { name: 'Profile' }));
    expect(onProfileQuery).toHaveBeenCalledWith(
      "SELECT 10 AS id, 100 AS id, 300 AS id_1, 'Ada' AS name",
      expect.any(AbortSignal),
      dupResponse.columns
    );

    rerender(
      <SqlResultPreview
        response={{
          ...dupResponse,
          columns: [
            { name: '', type: 'INTEGER' },
            { name: '', type: 'INTEGER', key: '_1' },
          ],
          rows: [{ '': 10, _1: 20 }],
          recordedAt: '2026-12-26T00:00:03.000Z',
        }}
        isExecuting={false}
        rowDisplayLimit={100}
        profileQuerySource="SELECT 10, 20"
        onProfileQuery={onProfileQuery}
      />
    );
    expect(screen.queryByRole('button', { name: 'Profile' })).toBeNull();
  });
});
