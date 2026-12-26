import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { SqlResultPreview } from '../../../src/renderer/components/SqlWorkspace/SqlResultPreview';
import type { SqlResponseV1 } from '../../../src/shared/sqlWorkspace';

function response(overrides: Partial<SqlResponseV1> = {}): SqlResponseV1 {
  return {
    version: 1,
    status: 'success',
    rows: [
      { city: 'Medellín', orders: 5412 },
      { city: 'Bogotá', orders: 4977 },
    ],
    columns: [
      { name: 'city', type: 'VARCHAR' },
      { name: 'orders', type: 'BIGINT' },
    ],
    rowCount: 2,
    durationMs: 38,
    tooLarge: false,
    statementCount: 1,
    recordedAt: '2026-11-11T14:02:00.000Z',
    ...overrides,
  };
}

describe('SQL result header', () => {
  it('turns compact on a pane too short for the full header and a grid row', () => {
    const height = vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(104);
    try {
      const { rerender } = render(<SqlResultPreview response={response()} isExecuting={false} rowDisplayLimit={1000} />);
      expect(screen.getByTestId('result-header').dataset.density).toBe('compact');
      height.mockReturnValue(480);
      rerender(<SqlResultPreview response={response({ durationMs: 40 })} isExecuting={false} rowDisplayLimit={1000} />);
      expect(screen.getByTestId('result-header').dataset.density).toBe('pane');
    } finally {
      height.mockRestore();
    }
  });

  it('reads the row count as the numeral, then time and the statement on screen', () => {
    render(
      <SqlResultPreview response={response()} isExecuting={false} rowDisplayLimit={1000} statementPosition={{ index: 1, total: 2 }} />
    );
    expect(screen.getByTestId('result-header-workspace').textContent).toBe('SQL');
    const numeral = screen.getByTestId('sql-status-pill');
    expect(numeral.textContent).toBe('2rows');
    expect(numeral.getAttribute('title')).toBe('Success');
    expect(numeral.dataset.status).toBe('success');
    const statement = screen.getByTestId('sql-result-preview-statement-count');
    expect(statement.textContent).toBe('statement 1 of 2');
    expect(statement.parentElement?.textContent).toBe('38 ms · statement 1 of 2');
    // A narrow pane breaks the line only after a separator, never inside a reading.
    expect(statement.previousElementSibling?.className).toBe('whitespace-normal');
  });

  it('keeps the status badge when there is no row count', () => {
    render(<SqlResultPreview response={response({ status: 'sql-error', rows: [], errorMessage: 'boom' })} isExecuting={false} rowDisplayLimit={1000} />);
    expect(document.querySelector('.result-numeral')).toBeNull();
    expect(screen.getByTestId('sql-status-pill').textContent).toBe('SQL error');
  });

  it('names the statement without a leading separator when no metrics precede it', () => {
    render(
      <SqlResultPreview
        response={response({ status: 'sql-error', rows: [], errorMessage: 'boom' })}
        isExecuting={false}
        rowDisplayLimit={1000}
        statementPosition={{ index: 2, total: 3 }}
      />
    );
    expect(screen.getByTestId('sql-result-preview-statement-count').parentElement?.textContent).toBe('statement 2 of 3');
  });

  it('opens and closes the filter bar from the header, and never closes it on rows it narrows', async () => {
    const user = userEvent.setup();
    render(<SqlResultPreview response={response()} isExecuting={false} rowDisplayLimit={1000} />);
    const toggle = screen.getByTestId('sql-result-filter-toggle');
    expect(screen.queryByTestId('sql-result-preview-filter')).toBeNull();
    expect(toggle.getAttribute('aria-pressed')).toBe('false');

    await user.click(toggle);
    const search = screen.getByTestId('sql-result-preview-filter');
    await vi.waitFor(() => expect(document.activeElement).toBe(search));
    expect(toggle.getAttribute('aria-pressed')).toBe('true');

    await user.type(search, 'Bog');
    await user.click(toggle);
    expect(screen.getByTestId('sql-result-preview-filter')).toBeTruthy();

    await user.clear(screen.getByTestId('sql-result-preview-filter'));
    await user.click(toggle);
    expect(screen.queryByTestId('sql-result-preview-filter')).toBeNull();
  });

  it('opens the filter bar when the grid sorts, so the sort chip stays in sight', async () => {
    const user = userEvent.setup();
    render(<SqlResultPreview response={response()} isExecuting={false} rowDisplayLimit={1000} />);
    if (screen.queryByTestId('sql-result-preview-filter')) await user.click(screen.getByTestId('sql-result-filter-toggle'));
    await user.click(screen.getByRole('button', { name: /orders/ }));
    expect(screen.getByTestId('sql-sort-chip')).toBeTruthy();
  });

  it('exports from the header action, also from the Profile view', async () => {
    const user = userEvent.setup();
    render(
      <SqlResultPreview
        response={response()}
        isExecuting={false}
        rowDisplayLimit={1000}
        onProfileQuery={() => new Promise(() => {})}
        profileQuerySource="SELECT 1"
      />
    );
    await user.click(screen.getByRole('button', { name: 'Profile' }));
    expect(screen.queryByTestId('sql-result-filter-toggle')).toBeNull();
    await user.click(screen.getByTestId('sql-result-preview-export'));
    expect(screen.getByRole('dialog')).toBeTruthy();
  });

  it('switches the header pill to warning Outcome unknown for unconfirmed cancelled writes', () => {
    render(
      <SqlResultPreview
        response={response({ status: 'cancelled', rows: [], columns: [], rowCount: 0, outcomeUnknown: true })}
        isExecuting={false}
        rowDisplayLimit={1000}
      />
    );
    const pill = screen.getByTestId('sql-status-pill');
    expect(pill.textContent).toBe('Outcome unknown');
    expect(pill.dataset.tone).toBe('warning');
  });

  it('shows warning dot and Outcome unknown label for unconfirmed cancelled runs in SqlRunPicker', async () => {
    const user = userEvent.setup();
    const runs = [
      response({ status: 'cancelled', rows: [], columns: [], rowCount: 0, outcomeUnknown: true, recordedAt: '2026-11-11T14:03:00.000Z' }),
      response({ status: 'cancelled', rows: [], columns: [], rowCount: 0, recordedAt: '2026-11-11T14:02:00.000Z' }),
    ];
    render(
      <SqlResultPreview
        response={runs[0]!}
        isExecuting={false}
        rowDisplayLimit={1000}
        responses={runs}
        selectedResponseIndex={0}
        onSelectResponse={() => {}}
      />
    );
    await user.click(screen.getByTestId('sql-run-picker'));
    const entries = screen.getAllByTestId('sql-run-picker-entry');
    expect(entries).toHaveLength(2);
    expect(entries[0]?.textContent).toContain('Outcome unknown');
    expect(entries[0]?.querySelector('span')?.className).toContain('bg-warning-fg');
    expect(entries[1]?.textContent).toContain('Cancelled');
    expect(entries[1]?.querySelector('span')?.className).toContain('bg-fg-subtle');
  });
});
