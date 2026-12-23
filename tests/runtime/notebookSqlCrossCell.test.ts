import { beforeEach, describe, expect, it, vi } from 'vitest';

const { mockExecuteQuery, mockRunnerExecute } = vi.hoisted(() => ({
  mockExecuteQuery: vi.fn(),
  mockRunnerExecute: vi.fn(),
}));

vi.mock('../../src/renderer/runtime/duckdbClient', () => ({
  executeQuery: (...args: unknown[]) => mockExecuteQuery(...args),
  executeSqlInTransaction: vi.fn(),
  getDuckDbDataGeneration: () => 1,
  subscribeDuckDbDataGeneration: () => () => {},
}));

vi.mock('../../src/renderer/runners', () => ({
  runnerManager: {
    execute: (...args: unknown[]) => mockRunnerExecute(...args),
    stop: vi.fn(),
    needsInitialization: () => false,
    getPythonRunner: () => ({ resetScope: vi.fn() }),
  },
}));

vi.mock('../../src/renderer/runners/esbuildLoader', () => ({
  loadEsbuild: vi.fn(),
}));

import {
  isValidNotebookOutputVar,
  parseNotebook,
  serializeNotebook,
} from '../../src/shared/notebook';
import {
  getNotebookSessionSnapshotForTests,
  normalizeSqlRowsForCrossCell,
  resetNotebookSessionsForTests,
  runNotebookCell,
} from '../../src/renderer/runtime/notebookSession';
import { computeAvailableVarsByCell } from '../../src/renderer/utils/notebookVarFlow';

describe('Notebook SQL cross-cell variables', () => {
  beforeEach(() => {
    resetNotebookSessionsForTests();
    mockExecuteQuery.mockReset();
    mockRunnerExecute.mockReset();
  });

  it('validates outputVar identifiers and drops malformed or non-SQL outputVar fields on parse without rejecting the notebook', () => {
    expect(isValidNotebookOutputVar('by_country')).toBe(true);
    expect(isValidNotebookOutputVar('_rows_2026')).toBe(true);
    expect(isValidNotebookOutputVar('123bad')).toBe(false);
    expect(isValidNotebookOutputVar('class')).toBe(false);
    expect(isValidNotebookOutputVar('and')).toBe(false);
    expect(isValidNotebookOutputVar('__proto__')).toBe(false);
    expect(isValidNotebookOutputVar('const')).toBe(false);
    expect(isValidNotebookOutputVar('__lingua_secret')).toBe(false);

    const validParsed = parseNotebook({
      version: 1,
      id: 'nb-1',
      title: 'SQL vars',
      cells: [
        {
          kind: 'code',
          id: 'c-sql',
          language: 'sql',
          source: 'SELECT 1 AS n;',
          outputs: [],
          outputVar: 'summary_rows',
        },
      ],
    });
    expect(validParsed.ok).toBe(true);
    if (validParsed.ok) {
      const roundTripped = parseNotebook(serializeNotebook(validParsed.notebook)!);
      expect(roundTripped.ok).toBe(true);
      if (roundTripped.ok && roundTripped.notebook.cells[0]?.kind === 'code') {
        expect(roundTripped.notebook.cells[0].outputVar).toBe('summary_rows');
      }
    }

    // Malformed, reserved, non-string, or non-SQL `outputVar` fields are dropped while keeping the notebook intact.
    const resilientParsed = parseNotebook({
      version: 1,
      id: 'nb-2',
      title: 'Resilient load',
      cells: [
        {
          kind: 'code',
          id: 'c-js',
          language: 'javascript',
          source: '1 + 1',
          outputs: [],
          outputVar: 'summary_rows',
        },
        {
          kind: 'code',
          id: 'c-sql-bad',
          language: 'sql',
          source: 'SELECT 1;',
          outputs: [],
          outputVar: '123-invalid!',
        },
        {
          kind: 'code',
          id: 'c-sql-nonstring',
          language: 'sql',
          source: 'SELECT 2;',
          outputs: [],
          outputVar: 42,
        },
      ],
    });
    expect(resilientParsed.ok).toBe(true);
    if (resilientParsed.ok) {
      expect(resilientParsed.notebook.cells).toHaveLength(3);
      for (const cell of resilientParsed.notebook.cells) {
        if (cell.kind === 'code') {
          expect(cell.outputVar).toBeUndefined();
        }
      }
    }
  });

  it('normalizes BigInt, Date, and non-finite numbers in cross-cell SQL rows', () => {
    const normalized = normalizeSqlRowsForCrossCell([
      {
        city: 'Medellín',
        count: 42n,
        huge: 9007199254740993123n,
        created: new Date('2026-11-01T00:00:00.000Z'),
        ratio: Number.POSITIVE_INFINITY,
      },
    ]);
    expect(normalized).toEqual([
      {
        city: 'Medellín',
        count: 42,
        huge: '9007199254740993123',
        created: '2026-11-01T00:00:00.000Z',
        ratio: null,
      },
    ]);
  });

  it('injects SQL outputVar rows into both the JS sandbox and the Python per-tab scope without extra Python calls when idle', async () => {
    mockExecuteQuery.mockResolvedValue({
      status: 'success',
      columns: [
        { name: 'country', type: 'VARCHAR' },
        { name: 'n', type: 'BIGINT' },
      ],
      rows: [
        { country: 'CO', n: 31250n },
        { country: 'MX', n: 18400n },
      ],
      rowCount: 2,
      durationMs: 3,
      tooLarge: false,
    });

    const sqlRes = await runNotebookCell({
      tabId: 'tab-sql-py',
      cellId: 'c-sql-1',
      language: 'sql',
      source: 'SELECT country, count(*) AS n FROM events GROUP BY country;',
      outputVar: 'by_country',
    });
    expect(sqlRes.ok).toBe(true);
    if (!sqlRes.ok) return;
    expect(sqlRes.outcome.producedKeys).toEqual(['by_country']);
    // A bound variable is not a relation the cell made, so the next run must not replace it.
    expect(sqlRes.outcome.madeRelations).toEqual([]);
    expect(getNotebookSessionSnapshotForTests('tab-sql-py')).toEqual({
      by_country: [
        { country: 'CO', n: 31250 },
        { country: 'MX', n: 18400 },
      ],
    });

    // First Python run flushes the queued SQL variable preamble, then executes user source untouched
    mockRunnerExecute.mockResolvedValue({
      stdout: [{ args: ['49650'] }],
      stderr: [],
    });
    const pyRes = await runNotebookCell({
      tabId: 'tab-sql-py',
      language: 'python',
      source: 'print(sum(r["n"] for r in by_country))',
    });
    expect(pyRes.ok).toBe(true);
    expect(mockRunnerExecute).toHaveBeenCalledTimes(2);
    expect(mockRunnerExecute.mock.calls[0]?.[1]).toContain('by_country = __lingua_sql_json.loads(');
    expect(mockRunnerExecute.mock.calls[1]?.[1]).toBe('print(sum(r["n"] for r in by_country))');

    // Second Python run has no dirty SQL vars -> single execute call
    mockRunnerExecute.mockClear();
    await runNotebookCell({
      tabId: 'tab-sql-py',
      language: 'python',
      source: 'len(by_country)',
    });
    expect(mockRunnerExecute).toHaveBeenCalledTimes(1);
  });

  it('computes available upstream variables for downstream JS and Python cells', () => {
    const map = computeAvailableVarsByCell(
      [
        {
          kind: 'code',
          id: 'c1',
          language: 'sql',
          source: 'SELECT 1 AS n;',
          outputs: [],
          outputVar: 'by_country',
        },
        {
          kind: 'code',
          id: 'c2',
          language: 'python',
          source: 'total = len(by_country)',
          outputs: [],
        },
        {
          kind: 'code',
          id: 'c3',
          language: 'javascript',
          source: 'by_country.length',
          outputs: [],
        },
      ],
      undefined
    );
    expect(map.c1).toEqual([]);
    expect(map.c2).toEqual(['by_country']);
    expect(map.c3).toEqual(['by_country']);
  });

  it('caps SQL cross-cell rows at 1000, injects into JS cells, evicts renamed outputVar bindings, and surfaces Python injection errors', async () => {
    const bigRows = Array.from({ length: 1205 }, (_, idx) => ({ idx }));
    expect(normalizeSqlRowsForCrossCell(bigRows)).toHaveLength(1000);

    mockExecuteQuery.mockResolvedValue({
      status: 'success',
      columns: [{ name: 'n', type: 'INTEGER' }],
      rows: [{ n: 7 }],
      rowCount: 1,
      durationMs: 2,
      tooLarge: false,
    });

    await runNotebookCell({
      tabId: 'tab-rename',
      cellId: 'c-sql',
      language: 'sql',
      source: 'SELECT 7 AS n;',
      outputVar: 'old_rows',
    });
    expect(getNotebookSessionSnapshotForTests('tab-rename')).toEqual({ old_rows: [{ n: 7 }] });

    // A JS cell receives the rows as an input it can reassign.
    mockRunnerExecute.mockResolvedValue({
      structuredResult: {
        stdout: ['7'],
        stderr: [],
        stdoutLines: [1],
        stderrLines: [],
        answers: [],
        sessionDelta: {},
        thrown: null,
      },
    });
    const jsRes = await runNotebookCell({
      tabId: 'tab-rename',
      cellId: 'c-js',
      language: 'javascript',
      source: 'console.log(old_rows[0].n);',
    });
    expect(jsRes.ok).toBe(true);
    expect(mockRunnerExecute.mock.calls[0]?.[1]).toContain('let old_rows = __lingua_inputs.old_rows;');
    expect(mockRunnerExecute.mock.calls[0]?.[2]).toMatchObject({
      structuredInputs: { old_rows: [{ n: 7 }] },
    });

    // Renaming outputVar to `new_rows` evicts `old_rows` from JS sandbox and queues `del old_rows` in Python
    await runNotebookCell({
      tabId: 'tab-rename',
      cellId: 'c-sql',
      language: 'sql',
      source: 'SELECT 7 AS n;',
      outputVar: 'new_rows',
    });
    expect(getNotebookSessionSnapshotForTests('tab-rename')).toEqual({ new_rows: [{ n: 7 }] });

    // Simulate Python preamble failure -> returns error immediately without executing user source
    mockRunnerExecute.mockReset();
    mockRunnerExecute.mockResolvedValueOnce({
      stdout: [],
      stderr: [],
      error: { message: 'MemoryError: out of memory' },
    });
    const pyErr = await runNotebookCell({
      tabId: 'tab-rename',
      cellId: 'c-py',
      language: 'python',
      source: 'len(new_rows)',
    });
    expect(pyErr.ok).toBe(true);
    if (pyErr.ok) {
      expect(pyErr.outcome.status).toBe('error');
      expect(pyErr.outcome.errorMessage).toContain('MemoryError');
    }
    expect(mockRunnerExecute).toHaveBeenCalledTimes(1);
    expect(mockRunnerExecute.mock.calls[0]?.[1]).toContain('del old_rows');
  });
});
