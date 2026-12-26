import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { initI18n } from '../../../src/renderer/i18n';
import { SqlInstantTable, type InstantShown } from '../../../src/renderer/components/SqlWorkspace/SqlInstantTable';

const runExprBreakdown = vi.hoisted(() => vi.fn());
const runInstantPreview = vi.hoisted(() => vi.fn());
vi.mock('../../../src/renderer/runtime/sqlExprBreakdown', () => ({ runExprBreakdown }));
vi.mock('../../../src/renderer/runtime/sqlInstantPreview', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  runInstantPreview,
}));

const column = (name: string) => ({ class: 'COLUMN_REF', alias: '', column_names: [name] });
const TICKET = { class: 'FUNCTION', alias: 'ticket', function_name: '/', is_operator: true, children: [column('revenue'), column('orders')] };
const inner = { type: 'SELECT_NODE', select_list: [column('city'), TICKET], modifiers: [], group_expressions: [], aggregate_handling: 'STANDARD_HANDLING' };
const makeShown = (): InstantShown => ({
  kind: 'rows',
  columns: [{ name: 'city', type: 'Utf8' }, { name: 'ticket', type: 'Float64' }],
  rows: [{ city: 'Bogota', ticket: 2 }, { city: 'Cali', ticket: null }],
  capped: false,
  durationMs: 1,
  statements: [{ node: { type: 'SELECT_NODE', from_table: { type: 'SUBQUERY', subquery: { node: inner } } } }],
});
const breakdown = {
  column: 'ticket',
  total: 1000,
  nodes: [
    { label: 'revenue / orders', depth: 0, nulls: 1 },
    { label: 'revenue', depth: 1, nulls: 0 },
    { label: 'orders', depth: 1, nulls: 1, zeros: { rows: 1, of: 'ticket', gives: 'not-finite' } },
  ],
  rowsSql: (index: number) => `rows ${index}`,
};
const openBreakdown = async () => {
  fireEvent.click(screen.getByTestId('sql-instant-column-breakdown'));
  await screen.findAllByTestId('sql-instant-breakdown-node');
};

describe('SqlInstantTable', () => {
  beforeEach(async () => {
    await initI18n('en');
    runExprBreakdown.mockReset();
    runInstantPreview.mockReset();
    runExprBreakdown.mockResolvedValue({ kind: 'ready', breakdown });
    runInstantPreview.mockResolvedValue({ kind: 'rows', rows: [{ city: 'Cali', ticket: null }] });
  });

  it('makes only computed columns open a breakdown, and runs nothing until asked', () => {
    render(<SqlInstantTable shown={makeShown()} dimmed={false} busy={false} />);
    expect(screen.getAllByTestId('sql-instant-column-breakdown').map((button) => button.textContent)).toEqual(['ticket']);
    expect(runExprBreakdown).not.toHaveBeenCalled();
    expect(screen.getByTestId('sql-instant-table').textContent).toContain('ticket DOUBLE');
  });

  it('shows no buttons for a parse it cannot use', () => {
    render(<SqlInstantTable shown={{ ...makeShown(), statements: [] }} dimmed={false} busy={false} />);
    expect(screen.queryByTestId('sql-instant-column-breakdown')).toBeNull();
  });

  it('shows each node with its NULL share, a rare share as under 1%, and a divisor zero', async () => {
    render(<SqlInstantTable shown={makeShown()} dimmed={false} busy={false} />);
    await openBreakdown();
    expect(screen.getByTestId('sql-instant-column-breakdown').getAttribute('aria-expanded')).toBe('true');
    const nodes = screen.getAllByTestId('sql-instant-breakdown-node');
    expect(nodes[0]!.textContent).toBe('revenue / orders<1% null');
    expect(nodes[1]!.textContent).toBe('revenue0% null');
    expect((nodes[1] as HTMLButtonElement).disabled).toBe(true);
    expect(nodes[2]!.textContent).toBe('orders<1% null1 row = 0 → ticket ±∞ / NaN');
    expect(nodes[2]!.style.paddingLeft).toBe('14px');
  });

  it('narrows the table to a node and back', async () => {
    render(<SqlInstantTable shown={makeShown()} dimmed={false} busy={false} />);
    await openBreakdown();
    fireEvent.click(screen.getAllByTestId('sql-instant-breakdown-node')[2]!);
    await waitFor(() => expect(screen.getByTestId('sql-instant-table').querySelectorAll('tbody tr')).toHaveLength(1));
    expect(runInstantPreview.mock.calls[0]![0]).toBe('rows 2');
    expect(screen.getByTestId('sql-instant-narrowed').textContent).toContain('Rows where orders is NULL or 0');
    expect(screen.getAllByTestId('sql-instant-breakdown-node')[2]!.getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(screen.getByTestId('sql-instant-narrowed-clear'));
    expect(screen.getByTestId('sql-instant-table').querySelectorAll('tbody tr')).toHaveLength(2);
    expect(screen.queryByTestId('sql-instant-narrowed')).toBeNull();
  });

  it('says NULL only for a node that is not a divisor, and a second click clears it', async () => {
    render(<SqlInstantTable shown={makeShown()} dimmed={false} busy={false} />);
    await openBreakdown();
    fireEvent.click(screen.getAllByTestId('sql-instant-breakdown-node')[0]!);
    await waitFor(() => expect(screen.getByTestId('sql-instant-narrowed').textContent).toContain('Rows where revenue / orders is NULL'));
    expect(screen.getByTestId('sql-instant-narrowed').textContent).not.toContain('or 0');
    fireEvent.click(screen.getAllByTestId('sql-instant-breakdown-node')[0]!);
    expect(screen.queryByTestId('sql-instant-narrowed')).toBeNull();
  });

  it('refreshes for a new sample, keeps the column open and drops the narrowing', async () => {
    const { rerender } = render(<SqlInstantTable shown={makeShown()} dimmed={false} busy={false} />);
    await openBreakdown();
    fireEvent.click(screen.getAllByTestId('sql-instant-breakdown-node')[2]!);
    await screen.findByTestId('sql-instant-narrowed');
    rerender(<SqlInstantTable shown={makeShown()} dimmed={false} busy={false} />);
    expect(screen.queryByTestId('sql-instant-narrowed')).toBeNull();
    await waitFor(() => expect(runExprBreakdown).toHaveBeenCalledTimes(2));
    expect(screen.getByTestId('sql-instant-breakdown')).toBeTruthy();
  });

  it('waits for a Run and cancels what is running', async () => {
    let signal: AbortSignal | undefined;
    runExprBreakdown.mockImplementation((_source, _expr, _column, abort: AbortSignal) => {
      signal = abort;
      return new Promise(() => {});
    });
    const shown = makeShown();
    const { rerender } = render(<SqlInstantTable shown={shown} dimmed={false} busy={false} />);
    fireEvent.click(screen.getByTestId('sql-instant-column-breakdown'));
    expect(runExprBreakdown).toHaveBeenCalledTimes(1);
    rerender(<SqlInstantTable shown={shown} dimmed={false} busy />);
    expect(signal?.aborted).toBe(true);
    runExprBreakdown.mockClear();
    fireEvent.click(screen.getByTestId('sql-instant-column-breakdown'));
    fireEvent.click(screen.getByTestId('sql-instant-column-breakdown'));
    expect(runExprBreakdown).not.toHaveBeenCalled();
  });

  it('holds the narrowing back until a Run ends', async () => {
    const shown = makeShown();
    const { rerender } = render(<SqlInstantTable shown={shown} dimmed={false} busy={false} />);
    await openBreakdown();
    rerender(<SqlInstantTable shown={shown} dimmed={false} busy />);
    fireEvent.click(screen.getAllByTestId('sql-instant-breakdown-node')[2]!);
    expect(runInstantPreview).not.toHaveBeenCalled();
    rerender(<SqlInstantTable shown={shown} dimmed={false} busy={false} />);
    await waitFor(() => expect(runInstantPreview).toHaveBeenCalledTimes(1));
  });

  it.each([
    [{ kind: 'error', message: 'Binder Error' }, 'Binder Error'],
    [{ kind: 'timeout' }, 'The preview stopped after 3 s. Run the statement to see it.'],
    [{ kind: 'blocked', reason: 'remote' }, 'Remote reads never auto-run'],
    [{ kind: 'rejected' }, 'Only a single SELECT previews'],
  ])('reports %j instead of a tree', async (result, text) => {
    runExprBreakdown.mockResolvedValue(result);
    render(<SqlInstantTable shown={makeShown()} dimmed={false} busy={false} />);
    fireEvent.click(screen.getByTestId('sql-instant-column-breakdown'));
    expect((await screen.findByTestId('sql-instant-breakdown-error')).textContent).toBe(text);
    expect(screen.queryByTestId('sql-instant-breakdown-node')).toBeNull();
  });

  it('keeps the sample and says so when the rows cannot be read', async () => {
    runInstantPreview.mockResolvedValue({ kind: 'timeout' });
    render(<SqlInstantTable shown={makeShown()} dimmed={false} busy={false} />);
    await openBreakdown();
    await act(async () => {
      fireEvent.click(screen.getAllByTestId('sql-instant-breakdown-node')[0]!);
    });
    expect((await screen.findByTestId('sql-instant-narrowed-error')).textContent).toBe('These rows could not be read.');
    expect(screen.getByTestId('sql-instant-table').querySelectorAll('tbody tr')).toHaveLength(2);
  });

  it('reports a query DuckDB did not stop, from the breakdown and from the narrowing', async () => {
    const onStuck = vi.fn();
    runExprBreakdown.mockResolvedValueOnce({ kind: 'timeout', stuck: true });
    const shown = makeShown();
    const { unmount } = render(<SqlInstantTable shown={shown} dimmed={false} busy={false} onStuck={onStuck} />);
    fireEvent.click(screen.getByTestId('sql-instant-column-breakdown'));
    await waitFor(() => expect(onStuck).toHaveBeenCalledTimes(1));
    unmount();
    runInstantPreview.mockResolvedValue({ kind: 'timeout', stuck: true });
    render(<SqlInstantTable shown={shown} dimmed={false} busy={false} onStuck={onStuck} />);
    await openBreakdown();
    fireEvent.click(screen.getAllByTestId('sql-instant-breakdown-node')[0]!);
    await waitFor(() => expect(onStuck).toHaveBeenCalledTimes(2));
  });

  it('dims the rows while they are stale', () => {
    render(<SqlInstantTable shown={makeShown()} dimmed busy={false} />);
    expect(screen.getByTestId('sql-instant-table').parentElement!.className).toContain('opacity-60');
  });

  it('flags computed column breakdown pills when the sample contains NULL or non-finite values', () => {
    const { rerender } = render(<SqlInstantTable shown={makeShown()} dimmed={false} busy={false} />);
    expect(screen.getByTestId('sql-instant-column-breakdown').getAttribute('data-flagged')).toBe('true');

    rerender(
      <SqlInstantTable
        shown={{ ...makeShown(), rows: [{ city: 'Bogota', ticket: 42 }, { city: 'Medellin', ticket: 15 }] }}
        dimmed={false}
        busy={false}
      />
    );
    expect(screen.getByTestId('sql-instant-column-breakdown').getAttribute('data-flagged')).toBeNull();

    rerender(
      <SqlInstantTable
        shown={{ ...makeShown(), rows: [{ city: 'Envigado', ticket: Infinity }] }}
        dimmed={false}
        busy={false}
      />
    );
    expect(screen.getByTestId('sql-instant-column-breakdown').getAttribute('data-flagged')).toBe('true');

    // Text column yielding literal string 'NaN' is not misclassified as non-finite numeric
    const textComputed = { class: 'FUNCTION', alias: 'label_out', function_name: '||', is_operator: true, children: [column('city'), column('city')] };
    const textInner = { type: 'SELECT_NODE', select_list: [textComputed], modifiers: [], group_expressions: [], aggregate_handling: 'STANDARD_HANDLING' };
    rerender(
      <SqlInstantTable
        shown={{
          ...makeShown(),
          columns: [{ name: 'label_out', type: 'Utf8' }],
          rows: [{ label_out: 'NaN' }],
          statements: [{ node: { type: 'SELECT_NODE', from_table: { type: 'SUBQUERY', subquery: { node: textInner } } } }],
        }}
        dimmed={false}
        busy={false}
      />
    );
    expect(screen.getByTestId('sql-instant-column-breakdown').getAttribute('data-flagged')).toBeNull();
  });

  it('renders repeated column names with distinct values and skips ambiguous breakdown buttons', () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const expr = { class: 'FUNCTION', alias: 'id', function_name: '+', is_operator: true, children: [column('id'), column('id')] };
    const inner = { type: 'SELECT_NODE', select_list: [column('id'), expr], modifiers: [], group_expressions: [], aggregate_handling: 'STANDARD_HANDLING' };
    render(
      <SqlInstantTable
        shown={{
          ...makeShown(),
          columns: [
            { name: 'id', type: 'Int32' },
            { name: 'id', type: 'Int32', key: 'id_1' },
          ],
          rows: [{ id: 10, id_1: 20 }],
          statements: [{ node: { type: 'SELECT_NODE', from_table: { type: 'SUBQUERY', subquery: { node: inner } } } }],
        }}
        dimmed={false}
        busy={false}
        onStuck={vi.fn()}
      />
    );
    const cells = screen.getAllByRole('cell');
    expect(cells.map((c) => c.textContent)).toEqual(['10', '20']);
    expect(screen.queryByTestId('sql-instant-column-breakdown')).toBeNull();
    const keyErrors = errorSpy.mock.calls.filter((args) => String(args[0]).includes('same key'));
    expect(keyErrors).toEqual([]);
    errorSpy.mockRestore();
  });

  it('closes an open breakdown when its column becomes case-insensitively repeated', async () => {
    const ticketMixed = { class: 'FUNCTION', alias: 'Ticket', function_name: '/', is_operator: true, children: [column('revenue'), column('orders')] };
    const uniqueInner = { type: 'SELECT_NODE', select_list: [column('city'), ticketMixed], modifiers: [], group_expressions: [], aggregate_handling: 'STANDARD_HANDLING' };
    const repeatedInner = {
      type: 'SELECT_NODE',
      select_list: [column('city'), ticketMixed, { ...ticketMixed, alias: 'TICKET' }],
      modifiers: [],
      group_expressions: [],
      aggregate_handling: 'STANDARD_HANDLING',
    };
    const { container, rerender } = render(
      <SqlInstantTable
        shown={{
          ...makeShown(),
          columns: [
            { name: 'city', type: 'Utf8' },
            { name: 'Ticket', type: 'Float64' },
          ],
          rows: [{ city: 'Bogota', Ticket: 2 }],
          statements: [{ node: { type: 'SELECT_NODE', from_table: { type: 'SUBQUERY', subquery: { node: uniqueInner } } } }],
        }}
        dimmed={false}
        busy={false}
        onStuck={vi.fn()}
      />
    );
    await openBreakdown();
    expect(screen.getByTestId('sql-instant-breakdown')).toBeTruthy();
    expect(container.querySelector('[data-breakdown-open]')).not.toBeNull();

    rerender(
      <SqlInstantTable
        shown={{
          ...makeShown(),
          columns: [
            { name: 'city', type: 'Utf8' },
            { name: 'Ticket', type: 'Float64' },
            { name: 'TICKET', type: 'Float64' },
          ],
          rows: [{ city: 'Bogota', Ticket: 2, TICKET: 4 }],
          statements: [{ node: { type: 'SELECT_NODE', from_table: { type: 'SUBQUERY', subquery: { node: repeatedInner } } } }],
        }}
        dimmed={false}
        busy={false}
        onStuck={vi.fn()}
      />
    );

    expect(screen.queryByTestId('sql-instant-breakdown')).toBeNull();
    expect(screen.queryByTestId('sql-instant-column-breakdown')).toBeNull();
    expect(container.querySelector('[data-breakdown-open]')).toBeNull();
  });
});
