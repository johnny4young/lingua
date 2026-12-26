import { fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import type { RichOutputChart } from '../../../src/shared/richOutput';

const { capturedPayloads } = vi.hoisted(() => ({
  capturedPayloads: [] as RichOutputChart[],
}));

vi.mock('../../../src/renderer/components/Console/RichValueChart', () => ({
  RichValueChart: ({ payload }: { payload: RichOutputChart }) => {
    capturedPayloads.push(payload);
    return <div data-testid="mock-rich-chart" />;
  },
}));

import { SqlChartView } from '../../../src/renderer/components/SqlWorkspace/SqlChartView';
import { SqlResultPreview } from '../../../src/renderer/components/SqlWorkspace/SqlResultPreview';

describe('SqlChartView and SqlResultPreview Chart tab', () => {
  const columns = [
    { name: 'country', type: 'VARCHAR' },
    { name: 'gross_total', type: 'DECIMAL(12,2)' },
  ];
  const rows = [
    { country: 'US', gross_total: '430.50' },
    { country: 'MX', gross_total: '210.00' },
    { country: 'CO', gross_total: '85.00' },
  ];

  it('renders Bar by default and updates Vega-Lite spec on Line, Scatter, and Count switches', async () => {
    capturedPayloads.length = 0;
    const user = userEvent.setup();
    render(<SqlChartView columns={columns} rows={rows} />);

    expect(screen.getByTestId('mock-rich-chart')).toBeTruthy();
    expect(screen.getByTestId('sql-chart-type-bar').getAttribute('aria-pressed')).toBe('true');
    const initialSpec = capturedPayloads.at(-1)!.spec as { mark: { type: string } };
    expect(initialSpec.mark.type).toBe('bar');

    // Switch to Line via keyboard ArrowRight
    screen.getByTestId('sql-chart-type-bar').focus();
    await user.keyboard('{ArrowRight}');
    expect(screen.getByTestId('sql-chart-type-line').getAttribute('aria-pressed')).toBe('true');
    expect((capturedPayloads.at(-1)!.spec as { mark: { type: string } }).mark.type).toBe('line');

    // Switch Metric to Count -> hides Y selector, then keyboard ArrowRight into Scatter restores Y
    fireEvent.change(screen.getByTestId('sql-chart-agg-select'), { target: { value: 'count' } });
    expect(screen.queryByTestId('sql-chart-y-select')).toBeNull();

    screen.getByTestId('sql-chart-type-line').focus();
    await user.keyboard('{ArrowRight}');
    expect(screen.getByTestId('sql-chart-type-point').getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByTestId('sql-chart-y-select')).toBeTruthy();
    expect((capturedPayloads.at(-1)!.spec as { mark: { type: string } }).mark.type).toBe('point');
  });

  it('shows empty state on 0-row input and renders top-40 cap note on wide bar charts', () => {
    const { rerender } = render(<SqlChartView columns={columns} rows={[]} />);
    expect(screen.getByTestId('sql-chart-empty').textContent).toContain('No rows available');

    const manyRows = Array.from({ length: 45 }, (_, idx) => ({
      country: `C_${idx}`,
      gross_total: String(100 - idx),
    }));
    rerender(<SqlChartView columns={columns} rows={manyRows} />);
    expect(screen.getByTestId('sql-chart-capped-note').textContent).toContain('40');
  });

  it('mounts the Chart tab in SqlResultPreview when rows are present and hides it on 0-row results', async () => {
    const user = userEvent.setup();
    const { rerender } = render(
      <SqlResultPreview
        response={{
          version: 1,
          status: 'success',
          columns,
          rows,
          rowCount: 3,
          durationMs: 4,
          tooLarge: false,
          statementCount: 1,
          recordedAt: '2026-12-04T00:00:00.000Z',
        }}
        isExecuting={false}
        rowDisplayLimit={1000}
      />
    );

    await user.click(screen.getByRole('button', { name: 'Chart' }));
    expect(screen.getByTestId('sql-chart-view')).toBeTruthy();

    // 0-row result falls back to Table and omits Chart tab
    rerender(
      <SqlResultPreview
        response={{
          version: 1,
          status: 'success',
          columns,
          rows: [],
          rowCount: 0,
          durationMs: 2,
          tooLarge: false,
          statementCount: 1,
          recordedAt: '2026-12-04T00:00:01.000Z',
        }}
        isExecuting={false}
        rowDisplayLimit={1000}
      />
    );
    expect(screen.queryByRole('button', { name: 'Chart' })).toBeNull();
    expect(screen.queryByTestId('sql-chart-view')).toBeNull();
  });

  it('charts repeated column names with distinct option keys, positional labels, and distinct values', () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const dupCols = [
      { name: 'id', type: 'INTEGER' },
      { name: 'id', type: 'INTEGER', key: 'id_1' },
      { name: 'label', type: 'VARCHAR' },
    ];
    const dupRows = [
      { id: 10, id_1: 99, label: 'Ada' },
      { id: 11, id_1: 100, label: 'Grace' },
    ];
    render(<SqlChartView columns={dupCols} rows={dupRows} />);
    const ySelect = screen.getByTestId('sql-chart-y-select') as HTMLSelectElement;
    const optionValues = [...ySelect.options].map((o) => o.value);
    const optionTexts = [...ySelect.options].map((o) => o.textContent);
    expect(optionValues).toEqual(['id', 'id_1']);
    expect(optionTexts).toEqual(['id (#1)', 'id (#2)']);

    fireEvent.change(ySelect, { target: { value: 'id_1' } });
    expect(ySelect.value).toBe('id_1');

    const keyErrors = errorSpy.mock.calls.filter((args) => String(args[0]).includes('same key'));
    expect(keyErrors).toEqual([]);
    errorSpy.mockRestore();
  });

  it('keeps an empty-string column key selectable on the Y axis without resetting to null', () => {
    const cols = [
      { name: 'cat', type: 'VARCHAR' },
      { name: '', type: 'INTEGER' },
      { name: '', type: 'INTEGER', key: '_1' },
    ];
    const rows = [
      { cat: 'A', '': 10, _1: 20 },
      { cat: 'B', '': 30, _1: 40 },
    ];
    render(<SqlChartView columns={cols} rows={rows} />);
    const ySelect = screen.getByTestId('sql-chart-y-select') as HTMLSelectElement;
    expect(ySelect.value).toBe('');
    expect(screen.getByTestId('sql-chart-canvas')).toBeTruthy();

    fireEvent.change(ySelect, { target: { value: '_1' } });
    expect(ySelect.value).toBe('_1');
    fireEvent.change(ySelect, { target: { value: '' } });
    expect(ySelect.value).toBe('');
    expect(screen.getByTestId('sql-chart-canvas')).toBeTruthy();
  });
});
