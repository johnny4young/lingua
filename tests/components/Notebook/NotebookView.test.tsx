/**
 * NotebookView component coverage.
 *
 * Validates the empty-state, toolbar handlers, code-cell render,
 * markdown-cell render, ES locale, and that the toolbar's `Run all`
 * dispatches the per-cell handler.
 */

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import i18next from 'i18next';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../src/renderer/runners', () => ({
  runnerManager: {
    execute: vi.fn(),
    stop: vi.fn(),
    // implementation Slice F — the run hook probes this before a cold
    // Python run; default false keeps existing run tests on the warm path.
    needsInitialization: vi.fn(() => false),
  },
}));
vi.mock('../../../src/renderer/utils/telemetry', () => ({
  trackEvent: vi.fn(),
}));
// Cells now host Monaco; jsdom needs the mock.
vi.mock('@monaco-editor/react', async () => {
  const m = await import('../../__fixtures__/monacoEditorMock');
  return m.makeMonacoEditorMock();
});

import { initI18n } from '../../../src/renderer/i18n';
import { NotebookView } from '../../../src/renderer/components/Notebook/NotebookView';
import {
  resetNotebookStoreForTests,
  useNotebookStore,
} from '../../../src/renderer/stores/notebookStore';
import { useEditorStore } from '../../../src/renderer/stores/editorStore';
import { useUIStore } from '../../../src/renderer/stores/uiStore';
import { runnerManager } from '../../../src/renderer/runners';
import type { NotebookCellV1 } from '../../../src/shared/notebook';
import {
  cellMockHarness,
  resetMonacoCellHarness,
  RUN_IN_PLACE_CHORD,
  RUN_ADVANCE_CHORD,
  RUN_INSERT_CHORD,
} from '../../__fixtures__/monacoEditorMock';

/**
 * Monaco cells: a code cell is a static colorized view until
 * edited. This enters edit mode on the last code cell (mounting the mocked
 * Monaco, which captures the run keybind commands) and fires one.
 */
function runLastCodeCellKeybind(chord: number) {
  fireEvent.mouseDown(screen.getAllByTestId('notebook-code-cell-static').at(-1)!);
  act(() => {
    cellMockHarness.commands.get(chord)?.();
  });
}

const mockExecute = runnerManager.execute as unknown as ReturnType<typeof vi.fn>;

const TAB_ID = 'tab-test';

function seedNotebookCells(
  cells: NotebookCellV1[],
  activeCellId = cells[0]?.id ?? null,
  cellRunStatus: Record<string, 'stale'> = {}
) {
  useNotebookStore.setState({
    notebooks: {
      [TAB_ID]: {
        notebook: {
          version: 1,
          id: 'notebook-test',
          title: 'Hello',
          createdAt: '2026-05-27T00:00:00.000Z',
          cells,
        },
        cellRunStatus,
        activeCellId,
      },
    },
  });
}

describe('<NotebookView />', () => {
  beforeAll(async () => {
    await initI18n();
  });
  beforeEach(async () => {
    resetMonacoCellHarness();
    resetNotebookStoreForTests();
    useEditorStore.setState({
      tabs: [
        {
          id: TAB_ID,
          name: 'Hello.linguanb',
          language: 'javascript',
          content: '',
          isDirty: false,
          kind: 'notebook',
        },
      ],
      activeTabId: TAB_ID,
    });
    localStorage.clear();
    useUIStore.setState({ statusNotice: null });
    mockExecute.mockReset();
    await i18next.changeLanguage('en');
    useNotebookStore.getState().createNotebookForTab(TAB_ID, 'Hello');
  });
  afterEach(async () => {
    resetNotebookStoreForTests();
    useEditorStore.setState({ tabs: [], activeTabId: null });
    useUIStore.setState({ statusNotice: null });
    localStorage.clear();
    await i18next.changeLanguage('en');
  });

  it('renders the notebook title + cells', () => {
    render(<NotebookView tabId={TAB_ID} />);
    const title = screen.getByTestId('notebook-title') as HTMLInputElement;
    expect(title.value).toBe('Hello');
    expect(screen.getAllByTestId(/^notebook-(code|markdown)-cell-row$/)).toHaveLength(2);
  });

  it('gives every cell-row action button the shared focus ring (accessibility pass)', () => {
    render(<NotebookView tabId={TAB_ID} />);
    for (const testId of [
      'notebook-code-cell-run',
      'notebook-code-cell-move-up',
      'notebook-code-cell-move-down',
      'notebook-code-cell-delete',
      'notebook-markdown-cell-toggle-edit',
      'notebook-markdown-cell-move-up',
      'notebook-markdown-cell-move-down',
      'notebook-markdown-cell-delete',
      'notebook-toolbar-run-all',
      'notebook-toolbar-stop',
      'notebook-cells-append-code',
      'notebook-cells-append-markdown',
    ]) {
      expect(screen.getByTestId(testId).className).toContain('focus-ring');
    }
    // Icon buttons carry the ring through the shared IconButton primitive.
    expect(screen.getByTestId('notebook-toolbar-shortcuts').className).toContain('icon-button');
  });

  it('gives the code-output collapse toggle the shared focus ring (accessibility pass)', () => {
    seedNotebookCells([
      {
        kind: 'code',
        id: 'cell-output',
        language: 'javascript',
        source: 'console.log(1)',
        outputs: [{ kind: 'text', stream: 'stdout', text: '1' }],
      },
    ]);
    render(<NotebookView tabId={TAB_ID} />);
    expect(screen.getByTestId('notebook-code-cell-output-toggle').className).toContain(
      'focus-ring'
    );
  });

  it('renders the not-found state when the notebook is missing', () => {
    render(<NotebookView tabId="does-not-exist" />);
    expect(screen.getByTestId('notebook-view-empty')).toBeTruthy();
  });

  it('adds a markdown cell from the foot of the list', async () => {
    const user = userEvent.setup();
    render(<NotebookView tabId={TAB_ID} />);
    await user.click(screen.getByTestId('notebook-cells-append-markdown'));
    expect(screen.getAllByTestId('notebook-markdown-cell-row')).toHaveLength(2);
  });

  it('adds a code cell from the foot of the list', async () => {
    const user = userEvent.setup();
    render(<NotebookView tabId={TAB_ID} />);
    await user.click(screen.getByTestId('notebook-cells-append-code'));
    expect(screen.getAllByTestId('notebook-code-cell-row')).toHaveLength(2);
  });

  it('adds new code cells in the notebook tab language for imported Python notebooks', async () => {
    useEditorStore.setState({
      tabs: [
        {
          id: TAB_ID,
          name: 'Hello.linguanb',
          language: 'python',
          content: '',
          isDirty: false,
          kind: 'notebook',
        },
      ],
      activeTabId: TAB_ID,
    });
    const user = userEvent.setup();
    render(<NotebookView tabId={TAB_ID} />);

    await user.click(screen.getByTestId('notebook-cells-append-code'));

    const codeCells = useNotebookStore
      .getState()
      .getNotebookForTab(TAB_ID)!
      .cells.filter((cell) => cell.kind === 'code');
    expect(codeCells.at(-1)).toMatchObject({ language: 'python' });
    // The new empty cell is a static view showing the language-aware
    // placeholder copy until it is edited.
    const lastStatic = screen.getAllByTestId('notebook-code-cell-static').at(-1)!;
    expect(lastStatic.textContent).toContain('Python');
  });

  it('deletes a cell via the row action', async () => {
    const user = userEvent.setup();
    render(<NotebookView tabId={TAB_ID} />);
    const before = screen.getAllByTestId(/^notebook-(code|markdown)-cell-row$/).length;
    await user.click(screen.getAllByTestId('notebook-markdown-cell-delete')[0]!);
    const after = screen.getAllByTestId(/^notebook-(code|markdown)-cell-row$/).length;
    expect(after).toBe(before - 1);
  });

  it('moves a cell down via the row action', async () => {
    const user = userEvent.setup();
    render(<NotebookView tabId={TAB_ID} />);
    const idsBefore = useNotebookStore
      .getState()
      .getNotebookForTab(TAB_ID)!
      .cells.map((c) => c.id);
    await user.click(screen.getByTestId('notebook-markdown-cell-move-down'));
    const idsAfter = useNotebookStore
      .getState()
      .getNotebookForTab(TAB_ID)!
      .cells.map((c) => c.id);
    expect(idsAfter[0]).toBe(idsBefore[1]);
    expect(idsAfter[1]).toBe(idsBefore[0]);
  });

  it('Run cell calls the runner via the orchestrator', async () => {
    mockExecute.mockResolvedValue({
      kind: 'ok',
      structuredResult: { stdout: ['42'], stderr: [], sessionDelta: { v: 42 } },
      stdout: [],
      stderr: [],
    });
    const user = userEvent.setup();
    render(<NotebookView tabId={TAB_ID} />);
    await user.click(screen.getByTestId('notebook-code-cell-run'));
    // The run path now awaits a lazy `import('typescript')`
    // before reaching the runner, so wait for the call (matching the other
    // run-cell assertions in this file).
    await waitFor(() => expect(mockExecute).toHaveBeenCalledTimes(1));
  });

  it('surfaces stale outputs and explicitly refreshes the executed prefix', async () => {
    seedNotebookCells(
      [
        {
          kind: 'code',
          id: 'cell-one',
          language: 'javascript',
          source: 'const first = 1',
          outputs: [{ kind: 'text', stream: 'stdout', text: 'old first' }],
        },
        {
          kind: 'code',
          id: 'cell-two',
          language: 'javascript',
          source: 'console.log(first)',
          outputs: [{ kind: 'text', stream: 'stdout', text: 'old second' }],
        },
      ],
      'cell-one',
      { 'cell-one': 'stale', 'cell-two': 'stale' }
    );
    mockExecute.mockResolvedValue({
      kind: 'ok',
      structuredResult: { stdout: ['fresh'], stderr: [], sessionDelta: {} },
      stdout: [],
      stderr: [],
    });
    const user = userEvent.setup();
    render(<NotebookView tabId={TAB_ID} />);

    expect(screen.getByTestId('notebook-reactivity-banner').textContent).toMatch(
      /2 cells are stale/i
    );
    // One banner for the notebook; each stale cell says so in its status.
    const staleStatuses = screen.getAllByTestId('notebook-code-cell-status');
    expect(staleStatuses.map((status) => status.getAttribute('data-status'))).toEqual([
      'stale',
      'stale',
    ]);
    expect(staleStatuses[0]!.getAttribute('title')).toMatch(/may be out of date/i);
    const refresh = screen.getByTestId('notebook-toolbar-refresh-stale');
    expect(refresh.textContent).toMatch(/refresh 2/i);

    await user.click(refresh);

    await waitFor(() => expect(mockExecute).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.queryByTestId('notebook-reactivity-banner')).toBeNull());
    // The live region stays mounted and empty, ready to announce the next notice.
    const slot = screen.getByTestId('notebook-stale-notice-slot');
    expect(slot.getAttribute('role')).toBe('status');
    expect(slot.childElementCount).toBe(0);
  });

  it('the cell language selector switches JS to TS and emits the adoption event', async () => {
    const telemetry = await import('../../../src/renderer/utils/telemetry');
    render(<NotebookView tabId={TAB_ID} />);
    const trigger = screen.getByTestId('notebook-code-cell-language');
    expect(trigger.dataset.language).toBe('javascript');
    fireEvent.click(trigger);
    fireEvent.click(screen.getByTestId('notebook-language-option-typescript'));
    const codeCell = useNotebookStore
      .getState()
      .getNotebookForTab(TAB_ID)!
      .cells.find((c) => c.kind === 'code')!;
    expect(codeCell.kind).toBe('code');
    if (codeCell.kind === 'code') expect(codeCell.language).toBe('typescript');
    expect(telemetry.trackEvent).toHaveBeenCalledWith('notebook.cell_language_changed', {
      to: 'typescript',
    });
  });

  it('the cell language selector enables Python and switches to it ', async () => {
    const telemetry = await import('../../../src/renderer/utils/telemetry');
    vi.mocked(telemetry.trackEvent).mockClear();
    render(<NotebookView tabId={TAB_ID} />);
    const trigger = screen.getByTestId('notebook-code-cell-language');
    fireEvent.click(trigger);
    const python = screen.getByTestId('notebook-language-option-python') as HTMLButtonElement;
    expect(python.disabled).toBe(false);

    fireEvent.click(python);
    const codeCell = useNotebookStore
      .getState()
      .getNotebookForTab(TAB_ID)!
      .cells.find((c) => c.kind === 'code')!;
    expect(codeCell.kind).toBe('code');
    if (codeCell.kind !== 'code') return;
    expect(codeCell.language).toBe('python');
    expect(telemetry.trackEvent).toHaveBeenCalledWith('notebook.cell_language_changed', {
      to: 'python',
    });
  });

  it('the export menu offers script + Jupyter .ipynb and the .ipynb action fires the export ', async () => {
    const telemetry = await import('../../../src/renderer/utils/telemetry');
    vi.mocked(telemetry.trackEvent).mockClear();
    // jsdom has no URL.createObjectURL — stub it so the blob download path
    // succeeds and the export reaches the telemetry call.
    (URL as unknown as { createObjectURL: () => string }).createObjectURL = vi.fn(
      () => 'blob:mock'
    );
    (URL as unknown as { revokeObjectURL: () => void }).revokeObjectURL = vi.fn();
    const user = userEvent.setup();
    render(<NotebookView tabId={TAB_ID} />);
    // The seeded notebook has a code cell, so export is enabled.
    await user.click(screen.getByTestId('notebook-toolbar-export'));
    expect(screen.getByTestId('notebook-export-menu')).toBeTruthy();
    expect(screen.getByTestId('notebook-export-script')).toBeTruthy();
    await user.click(screen.getByTestId('notebook-export-ipynb'));
    expect(telemetry.trackEvent).toHaveBeenCalledWith('notebook.exported', {
      format: 'ipynb',
    });
    expect(useUIStore.getState().statusNotice?.messageKey).toBe('notebook.notice.exportIpynbOk');
    // The menu closes after an export action.
    expect(screen.queryByTestId('notebook-export-menu')).toBeNull();
  });

  it('warns with kernel and 1-based incompatible cells when exporting a mixed-language .ipynb', async () => {
    (URL as unknown as { createObjectURL: () => string }).createObjectURL = vi.fn(
      () => 'blob:mock'
    );
    (URL as unknown as { revokeObjectURL: () => void }).revokeObjectURL = vi.fn();
    seedNotebookCells([
      { kind: 'markdown', id: 'm1', source: '# Notes' },
      { kind: 'code', id: 'p1', language: 'python', source: 'x = 1', outputs: [] },
      { kind: 'code', id: 's1', language: 'sql', source: 'SELECT 1;', outputs: [] },
    ]);
    const user = userEvent.setup();
    render(<NotebookView tabId={TAB_ID} />);
    await user.click(screen.getByTestId('notebook-toolbar-export'));
    await user.click(screen.getByTestId('notebook-export-ipynb'));

    const notice = useUIStore.getState().statusNotice;
    expect(notice?.tone).toBe('warning');
    expect(notice?.messageKey).toBe('notebook.notice.exportIpynbIncompatible');
    expect(notice?.values).toMatchObject({
      count: 1,
      kernel: 'Python 3',
      cells: 'Cell 3 (SQL)',
    });
    const rendered = i18next.t(notice!.messageKey, notice!.values as Record<string, unknown>);
    expect(rendered).toContain('Python 3');
    expect(rendered).toContain('Cell 3 (SQL)');
    expect(rendered).not.toBe(notice!.messageKey);
  });

  it('renders the mixed-language .ipynb export warning in Spanish without missing keys', async () => {
    (URL as unknown as { createObjectURL: () => string }).createObjectURL = vi.fn(
      () => 'blob:mock'
    );
    (URL as unknown as { revokeObjectURL: () => void }).revokeObjectURL = vi.fn();
    await i18next.changeLanguage('es');
    seedNotebookCells([
      { kind: 'markdown', id: 'm1', source: '# Notas' },
      { kind: 'code', id: 'p1', language: 'python', source: 'x = 1', outputs: [] },
      { kind: 'code', id: 's1', language: 'sql', source: 'SELECT 1;', outputs: [] },
    ]);
    const user = userEvent.setup();
    render(<NotebookView tabId={TAB_ID} />);
    await user.click(screen.getByTestId('notebook-toolbar-export'));
    await user.click(screen.getByTestId('notebook-export-ipynb'));

    const notice = useUIStore.getState().statusNotice;
    expect(notice?.tone).toBe('warning');
    expect(notice?.messageKey).toBe('notebook.notice.exportIpynbIncompatible');
    const rendered = i18next.t(notice!.messageKey, notice!.values as Record<string, unknown>);
    expect(rendered).toContain('Python 3');
    expect(rendered).toContain('Celda 3 (SQL)');
    expect(rendered).not.toContain('notebook.notice.');
  });

  it('truncates incompatible cells in the .ipynb export warning after 5 entries', async () => {
    (URL as unknown as { createObjectURL: () => string }).createObjectURL = vi.fn(
      () => 'blob:mock'
    );
    (URL as unknown as { revokeObjectURL: () => void }).revokeObjectURL = vi.fn();
    seedNotebookCells([
      { kind: 'code', id: 'p1', language: 'python', source: 'x = 1', outputs: [] },
      { kind: 'code', id: 's1', language: 'sql', source: 'SELECT 1;', outputs: [] },
      { kind: 'code', id: 's2', language: 'sql', source: 'SELECT 2;', outputs: [] },
      { kind: 'code', id: 's3', language: 'sql', source: 'SELECT 3;', outputs: [] },
      { kind: 'code', id: 's4', language: 'sql', source: 'SELECT 4;', outputs: [] },
      { kind: 'code', id: 's5', language: 'sql', source: 'SELECT 5;', outputs: [] },
      { kind: 'code', id: 's6', language: 'sql', source: 'SELECT 6;', outputs: [] },
      { kind: 'code', id: 's7', language: 'sql', source: 'SELECT 7;', outputs: [] },
    ]);
    const user = userEvent.setup();
    render(<NotebookView tabId={TAB_ID} />);
    await user.click(screen.getByTestId('notebook-toolbar-export'));
    await user.click(screen.getByTestId('notebook-export-ipynb'));

    const notice = useUIStore.getState().statusNotice;
    expect(notice?.tone).toBe('warning');
    expect(notice?.values).toMatchObject({
      count: 7,
      kernel: 'Python 3',
    });
    expect(String(notice?.values?.cells)).toBe(
      'Cell 2 (SQL), Cell 3 (SQL), Cell 4 (SQL), Cell 5 (SQL), Cell 6 (SQL), +2 more'
    );
  });

  it('lists all 5 incompatible cells with no overflow suffix at the exact cap boundary', async () => {
    (URL as unknown as { createObjectURL: () => string }).createObjectURL = vi.fn(
      () => 'blob:mock'
    );
    (URL as unknown as { revokeObjectURL: () => void }).revokeObjectURL = vi.fn();
    seedNotebookCells([
      { kind: 'code', id: 'p1', language: 'python', source: 'x = 1', outputs: [] },
      { kind: 'code', id: 's1', language: 'sql', source: 'SELECT 1;', outputs: [] },
      { kind: 'code', id: 's2', language: 'sql', source: 'SELECT 2;', outputs: [] },
      { kind: 'code', id: 's3', language: 'sql', source: 'SELECT 3;', outputs: [] },
      { kind: 'code', id: 's4', language: 'sql', source: 'SELECT 4;', outputs: [] },
      { kind: 'code', id: 's5', language: 'sql', source: 'SELECT 5;', outputs: [] },
    ]);
    const user = userEvent.setup();
    render(<NotebookView tabId={TAB_ID} />);
    await user.click(screen.getByTestId('notebook-toolbar-export'));
    await user.click(screen.getByTestId('notebook-export-ipynb'));

    const notice = useUIStore.getState().statusNotice;
    expect(notice?.tone).toBe('warning');
    expect(notice?.values).toMatchObject({ count: 5, kernel: 'Python 3' });
    expect(String(notice?.values?.cells)).toBe(
      'Cell 2 (SQL), Cell 3 (SQL), Cell 4 (SQL), Cell 5 (SQL), Cell 6 (SQL)'
    );
  });

  it('renders Spanish plural and overflow suffix when more than 5 cells are incompatible', async () => {
    (URL as unknown as { createObjectURL: () => string }).createObjectURL = vi.fn(
      () => 'blob:mock'
    );
    (URL as unknown as { revokeObjectURL: () => void }).revokeObjectURL = vi.fn();
    await i18next.changeLanguage('es');
    seedNotebookCells([
      { kind: 'code', id: 'p1', language: 'python', source: 'x = 1', outputs: [] },
      { kind: 'code', id: 's1', language: 'sql', source: 'SELECT 1;', outputs: [] },
      { kind: 'code', id: 's2', language: 'sql', source: 'SELECT 2;', outputs: [] },
      { kind: 'code', id: 's3', language: 'sql', source: 'SELECT 3;', outputs: [] },
      { kind: 'code', id: 's4', language: 'sql', source: 'SELECT 4;', outputs: [] },
      { kind: 'code', id: 's5', language: 'sql', source: 'SELECT 5;', outputs: [] },
      { kind: 'code', id: 's6', language: 'sql', source: 'SELECT 6;', outputs: [] },
      { kind: 'code', id: 's7', language: 'sql', source: 'SELECT 7;', outputs: [] },
    ]);
    const user = userEvent.setup();
    render(<NotebookView tabId={TAB_ID} />);
    await user.click(screen.getByTestId('notebook-toolbar-export'));
    await user.click(screen.getByTestId('notebook-export-ipynb'));

    const notice = useUIStore.getState().statusNotice;
    expect(notice?.tone).toBe('warning');
    expect(String(notice?.values?.cells)).toBe(
      'Celda 2 (SQL), Celda 3 (SQL), Celda 4 (SQL), Celda 5 (SQL), Celda 6 (SQL), +2 más'
    );
    const rendered = i18next.t(notice!.messageKey, notice!.values as Record<string, unknown>);
    expect(rendered).toContain('7 celdas');
    expect(rendered).toContain('+2 más');
  });

  it('the export menu offers .linguanb and it fires the lossless export ', async () => {
    const telemetry = await import('../../../src/renderer/utils/telemetry');
    vi.mocked(telemetry.trackEvent).mockClear();
    (URL as unknown as { createObjectURL: () => string }).createObjectURL = vi.fn(
      () => 'blob:mock'
    );
    (URL as unknown as { revokeObjectURL: () => void }).revokeObjectURL = vi.fn();
    const user = userEvent.setup();
    render(<NotebookView tabId={TAB_ID} />);
    await user.click(screen.getByTestId('notebook-toolbar-export'));
    expect(screen.getByTestId('notebook-export-linguanb')).toBeTruthy();
    await user.click(screen.getByTestId('notebook-export-linguanb'));
    // Web build (no window.lingua.fs) falls back to the blob download.
    await waitFor(() => {
      expect(telemetry.trackEvent).toHaveBeenCalledWith('notebook.exported', {
        format: 'linguanb',
      });
    });
    expect(useUIStore.getState().statusNotice?.messageKey).toBe('notebook.notice.exportLinguanbOk');
  });

  it('runs the focused code cell on Cmd+Enter without falling through to the global runner', async () => {
    mockExecute.mockResolvedValue({
      kind: 'ok',
      structuredResult: { stdout: ['42'], stderr: [], sessionDelta: { v: 42 } },
      stdout: [],
      stderr: [],
    });
    render(<NotebookView tabId={TAB_ID} />);
    runLastCodeCellKeybind(RUN_IN_PLACE_CHORD);
    await waitFor(() => expect(mockExecute).toHaveBeenCalledTimes(1));
  });

  it('Shift+Enter on the last code cell runs it and appends a fresh code cell (Jupyter parity)', async () => {
    mockExecute.mockResolvedValue({
      kind: 'ok',
      structuredResult: { stdout: [], stderr: [], sessionDelta: {} },
      stdout: [],
      stderr: [],
    });
    render(<NotebookView tabId={TAB_ID} />);
    // Seed notebook has one code cell (the last cell). Shift+Enter on
    // it runs + appends a new code cell below.
    const before = screen.getAllByTestId('notebook-code-cell-row').length;
    runLastCodeCellKeybind(RUN_ADVANCE_CHORD);
    await waitFor(() => expect(mockExecute).toHaveBeenCalledTimes(1));
    await waitFor(() =>
      expect(screen.getAllByTestId('notebook-code-cell-row').length).toBe(before + 1)
    );
  });

  it('Alt+Enter runs the cell and inserts a code cell directly below', async () => {
    mockExecute.mockResolvedValue({
      kind: 'ok',
      structuredResult: { stdout: [], stderr: [], sessionDelta: {} },
      stdout: [],
      stderr: [],
    });
    render(<NotebookView tabId={TAB_ID} />);
    const before = screen.getAllByTestId('notebook-code-cell-row').length;
    runLastCodeCellKeybind(RUN_INSERT_CHORD);
    await waitFor(() => expect(mockExecute).toHaveBeenCalledTimes(1));
    await waitFor(() =>
      expect(screen.getAllByTestId('notebook-code-cell-row').length).toBe(before + 1)
    );
  });

  it('Shift+Enter runs a Python cell and appends a new cell preserving its language', async () => {
    mockExecute.mockResolvedValue({
      kind: 'ok',
      result: '',
      stdout: [{ args: ['hi'] }],
      stderr: [],
    });
    seedNotebookCells([
      {
        kind: 'code',
        id: 'cell-py',
        language: 'python',
        source: 'print("hi")',
        outputs: [],
      },
    ]);
    render(<NotebookView tabId={TAB_ID} />);

    fireEvent.mouseDown(screen.getAllByTestId('notebook-code-cell-static').at(-1)!);
    await act(async () => {
      cellMockHarness.commands.get(RUN_ADVANCE_CHORD)?.();
    });

    // Python runs now, so Shift+Enter executes the cell
    // through the python runner (it no longer no-ops on an unsupported
    // language) before appending the language-preserving cell below.
    expect(mockExecute).toHaveBeenCalledWith(
      'python',
      expect.any(String),
      expect.objectContaining({ language: 'python' })
    );
    await waitFor(() => {
      const codeCells = useNotebookStore
        .getState()
        .getNotebookForTab(TAB_ID)!
        .cells.filter((cell) => cell.kind === 'code');
      expect(codeCells).toHaveLength(2);
    });
    const codeCells = useNotebookStore
      .getState()
      .getNotebookForTab(TAB_ID)!
      .cells.filter((cell) => cell.kind === 'code');
    expect(codeCells[1]).toMatchObject({ language: 'python' });
  });

  it('Run above uses the active cell instead of always targeting the last code cell', async () => {
    mockExecute.mockResolvedValue({
      kind: 'ok',
      structuredResult: { stdout: [], stderr: [], sessionDelta: {} },
      stdout: [],
      stderr: [],
    });
    seedNotebookCells([
      {
        kind: 'code',
        id: 'cell-one',
        language: 'javascript',
        source: 'console.log(1)',
        outputs: [],
      },
      {
        kind: 'code',
        id: 'cell-two',
        language: 'javascript',
        source: 'console.log(2)',
        outputs: [],
      },
    ]);
    render(<NotebookView tabId={TAB_ID} />);

    // Activate the first code cell (the seed already selects it, but make the
    // intent explicit) so Run above targets the range through it. Use the
    // store action directly instead of relying on row focus timing: the full
    // suite can still have queued async focus updates from earlier notebook
    // tests, and this assertion is about the toolbar's active-cell target.
    act(() => {
      useNotebookStore.getState().setActiveCell(TAB_ID, 'cell-one');
    });
    const user = userEvent.setup();
    await user.click(screen.getByTestId('notebook-command-bar-run-menu'));
    const runAboveButton = screen.getByTestId(
      'notebook-command-bar-run-above'
    ) as HTMLButtonElement;
    await waitFor(() => expect(runAboveButton.disabled).toBe(false));
    await user.click(runAboveButton);

    await waitFor(() => expect(mockExecute).toHaveBeenCalledTimes(1));
  });

  it('renames the backing tab and notebook title from the title field', async () => {
    const user = userEvent.setup();
    render(<NotebookView tabId={TAB_ID} />);
    const title = screen.getByTestId('notebook-title') as HTMLInputElement;
    await user.clear(title);
    await user.type(title, 'Analysis{Enter}');

    expect(useEditorStore.getState().tabs[0]).toMatchObject({
      name: 'Analysis.linguanb',
      kind: 'notebook',
      isDirty: true,
    });
    expect(useNotebookStore.getState().getNotebookForTab(TAB_ID)?.title).toBe('Analysis');
  });

  it('previews the markdown cell from its toggle after an edit', async () => {
    const user = userEvent.setup();
    render(<NotebookView tabId={TAB_ID} />);
    await user.click(screen.getByTestId('notebook-markdown-cell-toggle-edit'));
    await user.click(screen.getByTestId('notebook-markdown-cell-source'));
    await user.keyboard('X');
    await user.click(screen.getByTestId('notebook-markdown-cell-toggle-edit'));
    await act(async () => {
      await new Promise((resolve) => requestAnimationFrame(resolve));
    });
    expect(screen.queryByTestId('notebook-markdown-cell-source')).toBeNull();
    const markdown = useNotebookStore
      .getState()
      .getNotebookForTab(TAB_ID)!
      .cells.find((c) => c.kind === 'markdown');
    expect(markdown?.source.endsWith('X')).toBe(true);
  });

  it('counts a single cell in the singular', async () => {
    seedNotebookCells([
      {
        kind: 'code',
        id: 'c1',
        language: 'javascript',
        source: '1',
        outputs: [],
      } as NotebookCellV1,
    ]);
    render(<NotebookView tabId={TAB_ID} />);
    expect(screen.getByTestId('notebook-toolbar-summary').textContent).toBe('1 cell · 1 code');
    await act(async () => {
      await i18next.changeLanguage('es');
    });
    expect(screen.getByTestId('notebook-toolbar-summary').textContent).toBe('1 celda · 1 código');
  });

  it('toggles the markdown cell into edit mode and persists edits', async () => {
    const user = userEvent.setup();
    render(<NotebookView tabId={TAB_ID} />);
    await user.click(screen.getByTestId('notebook-markdown-cell-toggle-edit'));
    const textarea = screen.getByTestId('notebook-markdown-cell-source');
    fireEvent.change(textarea, { target: { value: '# Updated' } });
    // The store write is debounced (like code cells); blur flushes it
    // synchronously (markdown leaves edit mode on blur).
    fireEvent.blur(textarea);
    const stored = useNotebookStore
      .getState()
      .getNotebookForTab(TAB_ID)!
      .cells.find((c) => c.kind === 'markdown');
    expect(stored?.source).toBe('# Updated');
  });

  it('renders ES locale copy when language is set to es', async () => {
    await i18next.changeLanguage('es');
    render(<NotebookView tabId={TAB_ID} />);
    expect(screen.getByRole('button', { name: 'Agregar código' }).textContent).toContain('Código');
    expect(screen.getByRole('button', { name: 'Agregar markdown' }).textContent).toContain(
      'Markdown'
    );
    expect(screen.getByTestId('notebook-toolbar-restart').textContent).toContain(
      'Reiniciar el kernel'
    );
    expect(screen.getByTestId('notebook-toolbar-run-all').textContent).toContain('Ejecutar todo');
  });

  it('renders the lazy reactivity guidance in neutral Spanish', async () => {
    seedNotebookCells(
      [
        {
          kind: 'code',
          id: 'cell-stale',
          language: 'javascript',
          source: 'console.log(1)',
          outputs: [{ kind: 'text', stream: 'stdout', text: '1' }],
        },
      ],
      'cell-stale',
      { 'cell-stale': 'stale' }
    );
    await i18next.changeLanguage('es');
    render(<NotebookView tabId={TAB_ID} />);

    expect(screen.getByTestId('notebook-reactivity-banner').textContent).toMatch(
      /1 celda desactualizada/i
    );
    expect(screen.getByTestId('notebook-toolbar-refresh-stale').textContent).toMatch(
      /actualizar 1/i
    );
    expect(screen.getByTestId('notebook-code-cell-status').getAttribute('title')).toMatch(
      /puede estar desactualizado/i
    );
  });

  it('renders the summary chip with the current cell counts', () => {
    render(<NotebookView tabId={TAB_ID} />);
    // Two cells: one code + one markdown.
    expect(document.body.textContent).toMatch(/2 cells/);
  });
});
