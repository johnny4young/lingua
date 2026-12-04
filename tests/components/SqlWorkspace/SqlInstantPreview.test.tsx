import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { initI18n } from '../../../src/renderer/i18n';
import { INSTANT_DEBOUNCE_MS, SqlInstantPreview } from '../../../src/renderer/components/SqlWorkspace/SqlInstantPreview';
import { createInstantSqlChannel, type InstantSqlChannel } from '../../../src/renderer/components/SqlWorkspace/instantSqlChannel';
import { planInstantPreview } from '../../../src/shared/sqlCtePreview';
import type { InstantPreviewResult } from '../../../src/renderer/runtime/sqlInstantPreview';

const runInstantPreview = vi.hoisted(() => vi.fn());
vi.mock('../../../src/renderer/runtime/sqlInstantPreview', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  runInstantPreview,
}));
const runExprBreakdown = vi.hoisted(() => vi.fn());
vi.mock('../../../src/renderer/runtime/sqlExprBreakdown', () => ({ runExprBreakdown }));

const SQL = 'WITH a AS (SELECT 1 AS x), b AS (SELECT x FROM a) SELECT * FROM b';
const rows = (value: number): InstantPreviewResult => ({
  kind: 'rows',
  columns: [{ name: 'x', type: 'INTEGER' }],
  rows: [{ x: value }],
  capped: false,
  durationMs: 4,
});

function publish(channel: InstantSqlChannel, text: string, offset: number, queryId = 'q1') {
  act(() => channel.publish({ queryId, text, plan: planInstantPreview(text, offset) }));
}

async function settle() {
  await act(async () => {
    vi.advanceTimersByTime(INSTANT_DEBOUNCE_MS);
  });
}

describe('SqlInstantPreview', () => {
  let channel: InstantSqlChannel;
  beforeEach(async () => {
    await initI18n('en');
    vi.useFakeTimers();
    runInstantPreview.mockReset();
    runInstantPreview.mockResolvedValue(rows(1));
    channel = createInstantSqlChannel();
  });
  afterEach(() => vi.useRealTimers());

  it('runs once the typing settles and cancels the stale preview', async () => {
    render(<SqlInstantPreview channel={channel} queryId="q1" busy={false} />);
    publish(channel, 'SELECT 1', 8);
    act(() => vi.advanceTimersByTime(INSTANT_DEBOUNCE_MS - 1));
    publish(channel, 'SELECT 12', 9);
    await settle();
    expect(runInstantPreview).toHaveBeenCalledTimes(1);
    expect(runInstantPreview.mock.calls[0]![0]).toContain('SELECT 12');
    expect(screen.getByTestId('sql-instant-table').textContent).toContain('x INTEGER');
    expect(screen.getByTestId('sql-instant-meta').textContent).toBe('1 row · 4 ms');

    runInstantPreview.mockImplementationOnce(() => new Promise(() => {}));
    publish(channel, 'SELECT 123', 10);
    await settle();
    const signal = runInstantPreview.mock.calls[1]![1] as AbortSignal;
    publish(channel, 'SELECT 1234', 11);
    expect(signal.aborted).toBe(true);
  });

  it('shows the CTE under the cursor and marks what reads it', async () => {
    render(<SqlInstantPreview channel={channel} queryId="q1" busy={false} />);
    publish(channel, SQL, SQL.indexOf('1 AS x'));
    await settle();
    expect(screen.getByTestId('sql-instant-target').textContent).toBe('CTE · a');
    const crumbs = screen.getAllByTestId('sql-instant-crumb');
    expect(crumbs.map((crumb) => [crumb.textContent, crumb.getAttribute('aria-pressed'), crumb.hasAttribute('data-dependent')])).toEqual([
      ['a', 'true', false],
      ['bReads a, refreshes with it', 'false', true],
      ['resultReads a, refreshes with it', 'false', true],
    ]);
    const jump = vi.spyOn(channel, 'jumpTo');
    fireEvent.click(crumbs[1]!);
    expect(jump).toHaveBeenCalledWith(SQL.indexOf('b AS'));
  });

  it('waits for a Run in flight and hides once the draft ran', async () => {
    const { rerender } = render(<SqlInstantPreview channel={channel} queryId="q1" busy />);
    publish(channel, 'SELECT 1', 8);
    await settle();
    expect(runInstantPreview).not.toHaveBeenCalled();
    rerender(<SqlInstantPreview channel={channel} queryId="q1" busy={false} />);
    await settle();
    expect(runInstantPreview).toHaveBeenCalledTimes(1);
    act(() => channel.markRun());
    expect(screen.queryByTestId('sql-instant-preview')).toBeNull();
    publish(channel, 'SELECT 2', 8);
    expect(screen.getByTestId('sql-instant-preview')).toBeTruthy();
  });

  it('comes back after a Run when the cursor moves to another part', () => {
    render(<SqlInstantPreview channel={channel} queryId="q1" busy={false} />);
    publish(channel, SQL, SQL.indexOf('1 AS x'));
    act(() => channel.markRun());
    publish(channel, SQL, SQL.indexOf('AS x') + 1);
    expect(screen.queryByTestId('sql-instant-preview')).toBeNull();
    publish(channel, SQL, SQL.indexOf('x FROM a'));
    expect(screen.getByTestId('sql-instant-preview')).toBeTruthy();
  });

  it('ignores a draft from another query', async () => {
    render(<SqlInstantPreview channel={channel} queryId="q1" busy={false} />);
    publish(channel, 'SELECT 1', 8, 'q2');
    await settle();
    expect(screen.queryByTestId('sql-instant-preview')).toBeNull();
    expect(runInstantPreview).not.toHaveBeenCalled();
  });

  it.each([
    ['DELETE FROM t', 'DML / DDL never auto-run'],
    ["SELECT nextval('s')", 'Side-effect functions never auto-run'],
  ])('never runs %j', async (sql, badge) => {
    render(<SqlInstantPreview channel={channel} queryId="q1" busy={false} />);
    publish(channel, sql, 0);
    await settle();
    expect(runInstantPreview).not.toHaveBeenCalled();
    expect(screen.getByTestId('sql-instant-preview').textContent).toContain(badge);
  });

  it('says what the parse blocked and hides the last sample', async () => {
    render(<SqlInstantPreview channel={channel} queryId="q1" busy={false} />);
    publish(channel, 'SELECT 1', 8);
    await settle();
    runInstantPreview.mockResolvedValueOnce({ kind: 'blocked', reason: 'computed-path' });
    publish(channel, "SELECT * FROM read_csv('a' || '.csv')", 8);
    await settle();
    expect(screen.getByTestId('sql-instant-preview').textContent).toContain('Computed file paths never auto-run');
    expect(screen.queryByTestId('sql-instant-table')).toBeNull();
  });

  it('drops a verdict once the SQL changes', async () => {
    runInstantPreview.mockResolvedValueOnce({ kind: 'blocked', reason: 'remote' });
    const { rerender } = render(<SqlInstantPreview channel={channel} queryId="q1" busy={false} />);
    publish(channel, "SELECT * FROM 's3://b/a.csv'", 0);
    await settle();
    expect(screen.getByTestId('sql-instant-preview').textContent).toContain('Remote reads never auto-run');
    rerender(<SqlInstantPreview channel={channel} queryId="q1" busy />);
    publish(channel, 'SELECT 1', 8);
    expect(screen.getByTestId('sql-instant-preview').textContent).not.toContain('Remote reads never auto-run');
  });

  it('says the preview could not load what it needs', async () => {
    runInstantPreview.mockResolvedValueOnce({ kind: 'unavailable' });
    render(<SqlInstantPreview channel={channel} queryId="q1" busy={false} />);
    publish(channel, 'SELECT 1', 8);
    await settle();
    expect(screen.getByTestId('sql-instant-error').textContent).toBe('Previews need a file that did not load. The next edit tries again.');
  });

  it('pauses while DuckDB is stuck on a sample, until the next Run', async () => {
    runInstantPreview.mockResolvedValueOnce({ kind: 'timeout', stuck: true });
    render(<SqlInstantPreview channel={channel} queryId="q1" busy={false} />);
    publish(channel, 'SELECT 1', 8);
    await settle();
    expect(screen.getByTestId('sql-instant-error').textContent).toBe('DuckDB is still busy with the last preview, so previews wait for the next Run.');
    publish(channel, 'SELECT 2', 8);
    await settle();
    expect(runInstantPreview).toHaveBeenCalledTimes(1);
    act(() => channel.markRun());
    publish(channel, 'SELECT 3', 8);
    await settle();
    expect(runInstantPreview).toHaveBeenCalledTimes(2);
  });

  it('stops a breakdown once a newer sample is running', async () => {
    const inner = { type: 'SELECT_NODE', modifiers: [], select_list: [{ class: 'FUNCTION', alias: 'x', function_name: '+', is_operator: true, children: [] }] };
    runInstantPreview.mockResolvedValueOnce({ ...rows(1), statements: [{ node: { from_table: { type: 'SUBQUERY', subquery: { node: inner } } } }] });
    runExprBreakdown.mockImplementationOnce(() => new Promise(() => {}));
    render(<SqlInstantPreview channel={channel} queryId="q1" busy={false} />);
    publish(channel, 'SELECT 1 + 1 AS x', 8);
    await settle();
    fireEvent.click(screen.getByTestId('sql-instant-column-breakdown'));
    const signal = runExprBreakdown.mock.calls[0]![3] as AbortSignal;
    expect(signal.aborted).toBe(false);
    runInstantPreview.mockImplementationOnce(() => new Promise(() => {}));
    publish(channel, 'SELECT 1 + 2 AS x', 8);
    await settle();
    expect(signal.aborted).toBe(true);
  });

  it('pauses too when DuckDB is stuck on a breakdown', async () => {
    const inner = { type: 'SELECT_NODE', modifiers: [], select_list: [{ class: 'FUNCTION', alias: 'x', function_name: '+', is_operator: true, children: [] }] };
    runInstantPreview.mockResolvedValueOnce({ ...rows(1), statements: [{ node: { from_table: { type: 'SUBQUERY', subquery: { node: inner } } } }] });
    runExprBreakdown.mockResolvedValueOnce({ kind: 'timeout', stuck: true });
    render(<SqlInstantPreview channel={channel} queryId="q1" busy={false} />);
    publish(channel, 'SELECT 1 + 1 AS x', 8);
    await settle();
    await act(async () => {
      fireEvent.click(screen.getByTestId('sql-instant-column-breakdown'));
    });
    expect(screen.getByTestId('sql-instant-error').textContent).toBe('DuckDB is still busy with the last preview, so previews wait for the next Run.');
    publish(channel, 'SELECT 2', 8);
    await settle();
    expect(runInstantPreview).toHaveBeenCalledTimes(1);
    // A click on a stuck engine would only queue behind it.
    runExprBreakdown.mockClear();
    fireEvent.click(screen.getByTestId('sql-instant-column-breakdown'));
    fireEvent.click(screen.getByTestId('sql-instant-column-breakdown'));
    expect(runExprBreakdown).not.toHaveBeenCalled();
  });

  it('says when DuckDB will not preview it', async () => {
    runInstantPreview.mockResolvedValue({ kind: 'rejected' });
    render(<SqlInstantPreview channel={channel} queryId="q1" busy={false} />);
    publish(channel, 'SELECT 1', 8);
    await settle();
    expect(screen.getByTestId('sql-instant-preview').textContent).toContain('Only a single SELECT previews');
  });

  it('keeps the last sample, dimmed, under an error or a timeout', async () => {
    render(<SqlInstantPreview channel={channel} queryId="q1" busy={false} />);
    publish(channel, 'SELECT 1', 8);
    await settle();
    runInstantPreview.mockResolvedValueOnce({ kind: 'error', message: 'Parser Error: oops' });
    publish(channel, 'SELECT 1 +', 10);
    await settle();
    expect(screen.getByTestId('sql-instant-error').textContent).toBe('Parser Error: oops');
    expect(screen.getByTestId('sql-instant-table').parentElement!.className).toContain('opacity-60');
    runInstantPreview.mockResolvedValueOnce({ kind: 'timeout' });
    publish(channel, 'SELECT 1 + 2', 12);
    await settle();
    expect(screen.getByTestId('sql-instant-error').textContent).toBe('The preview stopped after 3 s. Run the statement to see it.');
    expect(screen.getByTestId('sql-instant-table').textContent).toContain('1');
  });

  it('names DuckDB types and right-aligns numbers that arrive as text', async () => {
    runInstantPreview.mockResolvedValue({
      ...rows(0),
      columns: [{ name: 'city', type: 'Utf8' }, { name: 'revenue', type: 'Decimal[38e+2]' }],
      rows: [{ city: 'Bogota', revenue: '5021.75' }],
    });
    render(<SqlInstantPreview channel={channel} queryId="q1" busy={false} />);
    publish(channel, 'SELECT 1', 8);
    await settle();
    const table = screen.getByTestId('sql-instant-table');
    expect([...table.querySelectorAll('th')].map((th) => th.textContent)).toEqual(['city VARCHAR', 'revenue DECIMAL(38,2)']);
    const cells = table.querySelectorAll('td');
    expect(cells[0]!.className).not.toContain('text-right');
    expect(cells[1]!.className).toContain('text-right');
  });

  it('renders the first 100 rows of a capped sample', async () => {
    runInstantPreview.mockResolvedValue({ ...rows(0), rows: Array.from({ length: 1000 }, (_, x) => ({ x })), capped: true });
    render(<SqlInstantPreview channel={channel} queryId="q1" busy={false} />);
    publish(channel, 'SELECT 1', 8);
    await settle();
    expect(screen.getByTestId('sql-instant-table').querySelectorAll('tbody tr')).toHaveLength(100);
    expect(screen.getByTestId('sql-instant-meta').textContent).toBe('1,000+ rows · 4 ms');
    expect(screen.getByTestId('sql-instant-preview').textContent).toContain('900 more rows in the sample');
  });

  it('wraps multi-line DuckDB errors cleanly, collapses/expands, and turns off Instant SQL', async () => {
    const multilineError =
      'Binder Error: Referenced column "budget_usd" not found in FROM clause!\nCandidate bindings: "event_id", "country"\nLINE 1: SELECT budget_usd FROM events';
    runInstantPreview.mockResolvedValueOnce({ kind: 'error', message: multilineError });
    render(<SqlInstantPreview channel={channel} queryId="q1" busy={false} replacesEmptyResult />);
    publish(channel, 'SELECT budget_usd FROM events', 10);
    await settle();

    const preview = screen.getByTestId('sql-instant-preview');
    expect(preview.className).toContain('flex-1');
    const errorEl = screen.getByTestId('sql-instant-error');
    expect(errorEl.className).not.toContain('truncate');
    expect(errorEl.className).toContain('whitespace-pre-wrap');
    expect(errorEl.textContent).toBe(multilineError);

    // Collapse hides the error/table body and pauses new runs while collapsed
    fireEvent.click(screen.getByTestId('sql-instant-collapse'));
    expect(preview.getAttribute('data-collapsed')).toBe('true');
    expect(screen.queryByTestId('sql-instant-error')).toBeNull();
    runInstantPreview.mockClear();
    publish(channel, 'SELECT 42 AS answer', 10);
    await settle();
    expect(runInstantPreview).not.toHaveBeenCalled();

    // Expanding immediately runs the pending preview
    runInstantPreview.mockResolvedValueOnce(rows(42));
    fireEvent.click(screen.getByTestId('sql-instant-collapse'));
    await settle();
    expect(runInstantPreview).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('sql-instant-table')).toBeTruthy();

    // Turn-off flips the setting off
    fireEvent.click(screen.getByTestId('sql-instant-turn-off'));
    const { useSettingsStore } = await import('../../../src/renderer/stores/settingsStore');
    expect(useSettingsStore.getState().sqlWorkspaceInstantPreview).toBe(false);
    useSettingsStore.getState().setSqlWorkspaceInstantPreview(true);
  });
});
