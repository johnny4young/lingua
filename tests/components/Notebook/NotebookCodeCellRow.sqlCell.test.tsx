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

  it('offers an enabled SQL option in the full-name language picker and renders the Local DuckDB badge', () => {
    render(<NotebookCodeCellRow {...rowProps(makeSqlCell([]))} onOutputVarChange={vi.fn()} />);
    const trigger = screen.getByTestId('notebook-code-cell-language');
    expect(trigger.dataset.language).toBe('sql');
    expect(screen.getByTestId('notebook-code-cell-language-name').textContent).toBe('SQL');
    expect(screen.getByTestId('notebook-sql-engine-badge').textContent).toBe('Local · DuckDB');
    expect(screen.getByTestId('notebook-sql-output-var')).toBeTruthy();

    fireEvent.click(trigger);
    const sqlOption = screen.getByTestId('notebook-language-option-sql') as HTMLButtonElement;
    expect(sqlOption.disabled).toBe(false);
    expect(sqlOption.textContent).toContain('SQL');
    expect(screen.getByTestId('notebook-language-option-python').textContent).toContain('Python');
    expect(screen.getByTestId('notebook-language-option-javascript').textContent).toContain('JavaScript');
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

  it('shows upstream Available variable chips on Python/JS cells and inserts a starter snippet on click', () => {
    const onSourceChange = vi.fn();
    render(
      <NotebookCodeCellRow
        {...rowProps({
          kind: 'code',
          id: 'cell-py',
          language: 'python',
          source: '',
          outputs: [],
        })}
        onSourceChange={onSourceChange}
        availableVars={['by_country']}
        sqlOutputVars={new Set(['by_country'])}
      />
    );
    expect(screen.getByTestId('notebook-cell-available-vars').textContent).toContain('by_country');
    fireEvent.click(screen.getByTestId('notebook-insert-var-by_country'));
    expect(onSourceChange).toHaveBeenCalledWith('cell-py', 'len(by_country), by_country[:5]');
  });

  it('inserts a bare name for upstream variables that SQL did not bind', () => {
    const onSourceChange = vi.fn();
    render(
      <NotebookCodeCellRow
        {...rowProps({ kind: 'code', id: 'cell-js', language: 'javascript', source: '', outputs: [] })}
        onSourceChange={onSourceChange}
        availableVars={['total']}
        sqlOutputVars={new Set(['by_country'])}
      />
    );
    fireEvent.click(screen.getByTestId('notebook-insert-var-total'));
    expect(onSourceChange).toHaveBeenCalledWith('cell-js', 'total');
  });

  it('supports keyboard navigation on the language picker and accessible validation on SQL outputVar', () => {
    const onOutputVarChange = vi.fn();
    render(
      <NotebookCodeCellRow
        {...rowProps({ ...makeSqlCell([]), outputVar: 'prev_var' })}
        onOutputVarChange={onOutputVarChange}
      />
    );

    // Keyboard open + type-ahead + Tab close on NotebookLanguagePicker
    const trigger = screen.getByTestId('notebook-code-cell-language');
    fireEvent.keyDown(trigger, { key: 'ArrowDown' });
    const menu = screen.getByTestId('notebook-language-menu');
    fireEvent.keyDown(menu, { key: 'p' });
    expect(document.activeElement).toBe(screen.getByTestId('notebook-language-option-python'));
    fireEvent.keyDown(menu, { key: 'Tab' });
    expect(screen.queryByTestId('notebook-language-menu')).toBeNull();

    // Invalid outputVar sets aria-invalid + alert description, and clears stale prev_var on flush
    const varInput = screen.getByTestId('notebook-sql-output-var');
    fireEvent.change(varInput, { target: { value: '123bad' } });
    expect(varInput.getAttribute('aria-invalid')).toBe('true');
    expect(screen.getByRole('alert').textContent).toContain('valid identifier');
    fireEvent.blur(varInput);
    expect(onOutputVarChange).toHaveBeenCalledWith('cell-sql', null);

    // Valid outputVar commits on Enter
    fireEvent.change(varInput, { target: { value: 'clean_rows' } });
    expect(varInput.getAttribute('aria-invalid')).toBeNull();
    fireEvent.keyDown(varInput, { key: 'Enter' });
    expect(onOutputVarChange).toHaveBeenLastCalledWith('cell-sql', 'clean_rows');
  });
});
