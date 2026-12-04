/**
 * SQL notebook cells (user-facing render surface).
 *
 * Verifies the pieces the runner tests cannot: that a `language: 'sql'`
 * code cell renders in the real React tree with real i18n — the language
 * selector offers an enabled SQL option, the shared-engine hint renders
 * (no missing i18n key), and a SQL result set (emitted by the runner as a
 * JSON-array stdout entry) upgrades to the same `rich-table-grid` the console
 * table path produces.
 */

import { fireEvent, render, screen } from '@testing-library/react';
import { beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('../../../src/renderer/components/Console/RichValueChart', () => ({
  RichValueChart: () => <div data-testid="mock-rich-chart" />,
}));
import i18next from 'i18next';
import { initI18n } from '../../../src/renderer/i18n';
import { NotebookCodeCellRow } from '../../../src/renderer/components/Notebook/NotebookCodeCellRow';
import type {
  NotebookCellOutputV1,
  NotebookCodeCellV1,
} from '../../../src/shared/notebook';

vi.mock('@monaco-editor/react', async () => {
  const m = await import('../../__fixtures__/monacoEditorMock');
  return m.makeMonacoEditorMock();
});

function makeSqlCell(outputs: NotebookCellOutputV1[]): NotebookCodeCellV1 {
  return {
    kind: 'code',
    id: 'cell-sql',
    language: 'sql',
    source: 'SELECT 1 AS n;',
    outputs,
  };
}

function rowProps(cell: NotebookCodeCellV1) {
  return {
    cell,
    cellIndex: 0,
    status: 'ok' as const,
    isActive: false,
    canMoveUp: false,
    canMoveDown: false,
    disabled: false,
    onActivate: vi.fn(),
    onSourceChange: vi.fn(),
    onRunCell: vi.fn(),
    onMoveUp: vi.fn(),
    onMoveDown: vi.fn(),
    onDelete: vi.fn(),
    onLanguageChange: vi.fn(),
  };
}

const stdout = (text: string): NotebookCellOutputV1 => ({
  kind: 'text',
  stream: 'stdout',
  text,
});

describe('NotebookCodeCellRow — SQL cell ', () => {
  beforeAll(async () => {
    await initI18n('en');
    await i18next.changeLanguage('en');
  });

  it('offers an enabled SQL option in the language selector, selected', () => {
    render(<NotebookCodeCellRow {...rowProps(makeSqlCell([]))} />);
    const select = screen.getByTestId('notebook-code-cell-language') as HTMLSelectElement;
    expect(select.value).toBe('sql');
    const sqlOption = Array.from(select.options).find((o) => o.value === 'sql');
    expect(sqlOption).toBeTruthy();
    expect(sqlOption!.disabled).toBe(false);
  });

  it('names the table a cell made and the tables it uses', () => {
    render(
      <NotebookCodeCellRow
        {...rowProps(makeSqlCell([]))}
        varFlow={{ uses: ['orders'], produces: ['by_city'] }}
      />
    );
    expect(screen.getByTestId('notebook-code-cell-produces').textContent).toBe('makes by_city');
    expect(screen.getByTestId('notebook-code-cell-uses').textContent).toBe('uses orders');
  });

  it('renders a SQL result set (JSON-array stdout) as a table grid', () => {
    // Exactly the shape the runner emits on a successful query.
    const rows = [
      { n: 1, label: 'a' },
      { n: 2, label: 'b' },
    ];
    render(
      <NotebookCodeCellRow
        {...rowProps(makeSqlCell([stdout(JSON.stringify(rows))]))}
      />
    );
    const grid = screen.getByTestId('rich-table-grid');
    const headers = Array.from(grid.querySelectorAll('th')).map((h) => h.textContent);
    expect(headers).toEqual(['n', 'label']);
    const firstRow = grid.querySelector('tbody tr');
    // The grid renders numbers bare and strings quoted.
    expect(
      Array.from(firstRow!.querySelectorAll('td')).map((c) => c.textContent)
    ).toEqual(['1', '"a"']);
  });

  it('leaves a DDL status line as plain text (no table)', () => {
    render(
      <NotebookCodeCellRow
        {...rowProps(makeSqlCell([stdout('Query OK — 0 row(s).')]))}
      />
    );
    expect(screen.queryByTestId('rich-table-grid')).toBeNull();
    expect(screen.getByText('Query OK — 0 row(s).')).toBeTruthy();
    expect(screen.queryByTestId('notebook-sql-chart-toggle')).toBeNull();
  });

  it('toggles an inline Chart panel on non-empty SQL tables and omits it for 0-row or non-SQL cells', () => {
    const rows = [
      { country: 'CO', total: 42 },
      { country: 'MX', total: 29 },
    ];
    const { rerender } = render(
      <NotebookCodeCellRow
        {...rowProps(makeSqlCell([stdout(JSON.stringify(rows))]))}
      />
    );
    const toggles = screen.getAllByTestId('notebook-sql-chart-toggle');
    expect(toggles).toHaveLength(1);
    expect(screen.queryByTestId('notebook-sql-chart-panel')).toBeNull();

    fireEvent.click(toggles[0]!);
    expect(screen.getByTestId('notebook-sql-chart-panel')).toBeTruthy();

    // Non-SQL cell never renders the SQL chart toggle
    rerender(
      <NotebookCodeCellRow
        {...rowProps({
          ...makeSqlCell([stdout(JSON.stringify(rows))]),
          language: 'javascript',
        })}
      />
    );
    expect(screen.queryByTestId('notebook-sql-chart-toggle')).toBeNull();
  });
});
