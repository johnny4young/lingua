import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import i18next from 'i18next';
import {
  SqlResultTabs,
  SqlRunMessages,
} from '../../../src/renderer/components/SqlWorkspace/SqlRunOutput';
import type { SqlRunSet } from '../../../src/renderer/hooks/useSqlRunner';
import type { SqlResponseV1 } from '../../../src/shared/sqlWorkspace';

function makeResponse(overrides: Partial<SqlResponseV1> = {}): SqlResponseV1 {
  return {
    version: 1,
    status: 'success',
    rows: [],
    columns: [],
    rowCount: 0,
    durationMs: 25,
    tooLarge: false,
    statementCount: 1,
    recordedAt: '2026-12-26T00:00:00.000Z',
    ...overrides,
  };
}

afterEach(async () => {
  cleanup();
  await i18next.changeLanguage('en');
});

describe('SqlRunOutput write cancel and unknown-outcome states', () => {
  it('shows Outcome unknown in SqlResultTabs and suppresses raw cancelled error text in SqlRunMessages', () => {
    const runSet: SqlRunSet = {
      queryId: 'q1',
      results: [
        {
          sql: 'UPDATE orders SET paid = 1',
          response: makeResponse({
            status: 'success',
            rows: [{ Count: '4' }],
            columns: [{ name: 'Count', type: 'BIGINT' }],
            rowCount: 1,
            completedAfterCancel: true,
          }),
        },
        {
          sql: 'DELETE FROM orders WHERE archived = 1',
          response: makeResponse({
            status: 'cancelled',
            errorMessage: 'The query was cancelled.',
            outcomeUnknown: true,
          }),
        },
      ],
      notRun: ['SELECT 1'],
    };

    render(
      <>
        <SqlResultTabs
          runSet={runSet}
          hasPlan={false}
          view={{ kind: 'messages' }}
          onSelect={vi.fn()}
        />
        <SqlRunMessages runSet={runSet} />
      </>
    );

    expect(screen.getByTestId('sql-result-tab-result-1').textContent).toContain('Outcome unknown');

    const messages = screen.getAllByTestId('sql-run-message');
    expect(messages[0]?.textContent).toContain('This write finished before it could be stopped.');
    expect(messages[1]?.textContent).toContain('Outcome unknown');
    expect(messages[1]?.textContent).toContain('did not confirm whether this write was cancelled');
    expect(messages[1]?.textContent).not.toContain('The query was cancelled.');
  });

  it('renders Spanish tuteo copy without missing keys', async () => {
    await i18next.changeLanguage('es');
    const runSet: SqlRunSet = {
      queryId: 'q1',
      results: [
        {
          sql: 'UPDATE orders SET paid = 1',
          response: makeResponse({ status: 'success', completedAfterCancel: true }),
        },
        {
          sql: 'DELETE FROM orders',
          response: makeResponse({
            status: 'cancelled',
            errorMessage: 'The query was cancelled.',
            outcomeUnknown: true,
          }),
        },
      ],
      notRun: [],
    };
    render(<SqlRunMessages runSet={runSet} />);
    const text = screen.getByTestId('sql-run-messages').textContent ?? '';
    expect(text).toContain('Resultado incierto');
    expect(text).toContain('Revisa el resultado');
    expect(text).toContain('Revisa la base de datos');
    expect(text).not.toContain('Revisá');
    expect(text).not.toContain('sqlWorkspace.');
  });
});
