import { beforeEach, describe, expect, it } from 'vitest';
import { answerWorkbenchRequest } from '../../../src/renderer/utils/localMcpWorkbenchSnapshot';
import { useConsoleStore } from '../../../src/renderer/stores/consoleStore';
import { useEditorStore } from '../../../src/renderer/stores/editorStore';
import { useNotebookStore } from '../../../src/renderer/stores/notebookStore';
import { useResultStore } from '../../../src/renderer/stores/resultStore';
import type { FileTab } from '../../../src/renderer/types/editor';

const scratch: FileTab = {
  id: 'scratch',
  name: 'Untitled-1',
  language: 'python',
  content: 'n = int(input())\nprint(n * 2)\n',
  isDirty: true,
  stdinBuffer: 'ignored',
  inputSets: [{ id: 'set-1', name: 'edge case', stdin: 'twelve\n', args: ['--strict'] }],
  activeInputSetId: 'set-1',
};
const file: FileTab = {
  id: 'file',
  name: 'report.js',
  language: 'javascript',
  content: 'console.log(1)',
  isDirty: false,
  rootId: 'root',
  relativePath: 'src/report.js',
};
const notebook: FileTab = { id: 'nb', name: 'Explore', language: 'python', content: '', isDirty: false, kind: 'notebook' };

beforeEach(() => {
  useEditorStore.setState({ tabs: [scratch, file, notebook], activeTabId: 'scratch' });
  useResultStore.setState({
    tabRuns: { scratch: { count: 2, runs: [{ kind: 'error', number: 2, durationMs: 15, line: 1 }] } },
    tabAnswers: { file: { latest: { number: 1, results: [{ line: 1, value: '1', type: 'log' }], sources: {} } } },
    error: { message: "ValueError: invalid literal for int() with base 10: 'twelve'", line: 1 },
    lineResults: [{ line: 1, value: "'twelve'", type: 'result', name: 'raw' }],
    fullOutput: '',
  });
  useConsoleStore.setState({
    currentRun: { tabId: 'scratch', number: 2, startedAt: 1 },
    entries: [{ id: 'c1', type: 'error', content: 'Traceback (most recent call last)', timestamp: 1, line: 1 }],
  });
  useNotebookStore.setState({
    notebooks: {
      nb: {
        notebook: {
          version: 1,
          id: 'nb',
          title: 'Explore',
          cells: [
            { kind: 'markdown', id: 'm1', source: '# Notes' },
            { kind: 'code', id: 'c1', language: 'python', source: 'x = 2', outputs: [{ kind: 'text', text: '2', stream: 'stdout' }] },
          ],
        },
        cellRunStatus: { c1: 'ok' },
      } as never,
    },
  });
});

describe('workbench snapshot', () => {
  it('lists every tab with its kind, file, unsaved state and last run', () => {
    expect(answerWorkbenchRequest({ kind: 'tabs' })).toEqual({
      ok: true,
      tabs: [
        { id: 'scratch', title: 'Untitled-1', kind: 'code', language: 'python', unsaved: true, active: true, lastRun: { status: 'error', durationMs: 15, line: 1 } },
        { id: 'file', title: 'report.js', kind: 'code', language: 'javascript', file: 'src/report.js',
          rootId: 'root', unsaved: false, active: false },
        { id: 'nb', title: 'Explore', kind: 'notebook', language: 'python', unsaved: true, active: false },
      ],
    });
  });

  it('reads the active tab with the input set it ran with, its error, console and inline values', () => {
    const answer = answerWorkbenchRequest({ kind: 'tab' });
    if (!answer.ok || !('tab' in answer)) throw new Error('expected a tab');
    expect(answer.tab.content).toBe(scratch.content);
    expect(answer.tab.input).toEqual({ stdin: 'twelve\n', args: ['--strict'], inputSet: 'edge case' });
    expect(answer.tab.run).toMatchObject({
      status: 'error',
      number: 2,
      error: { line: 1, message: expect.stringContaining('ValueError') },
      console: [{ type: 'error', text: 'Traceback (most recent call last)', line: 1 }],
      lineValues: [{ line: 1, value: "raw = 'twelve'" }],
    });
  });

  it('reads an inactive tab from its kept answers, and a notebook from its cells', () => {
    const fileAnswer = answerWorkbenchRequest({ kind: 'tab', tabId: 'file' });
    expect(fileAnswer).toMatchObject({ ok: true, tab: { run: { lineValues: [{ line: 1, value: '1' }] } } });
    expect(JSON.stringify(fileAnswer)).not.toContain('ValueError');

    const notebookAnswer = answerWorkbenchRequest({ kind: 'tab', tabId: 'nb' });
    expect(notebookAnswer).toMatchObject({
      ok: true,
      tab: { notebookCells: [{ id: 'm1', kind: 'markdown' }, { id: 'c1', kind: 'code', status: 'ok', output: '2' }] },
    });
    expect(answerWorkbenchRequest({ kind: 'tab', tabId: 'gone' })).toEqual({ ok: false, reason: 'no-tab' });
  });

  it('preserves magic comments, falls back to tabAnswers on tab switch, and flags limited inactive errors', () => {
    useEditorStore.setState({
      tabs: [
        scratch,
        { ...file, id: 'file-err', name: 'fail.py', language: 'python', relativePath: 'src/fail.py' },
        { id: 'ext', name: 'restored.csv', language: 'csv', content: 'secret', isDirty: true, filePath: '/tmp/restored.csv' },
      ],
      activeTabId: 'scratch',
    });
    useResultStore.setState({
      ranCode: { tabId: 'other-tab', code: 'x' } as never,
      tabRuns: {
        scratch: { count: 1, runs: [{ kind: 'success', number: 1, durationMs: 5 }] },
        'file-err': { count: 1, runs: [{ kind: 'error', number: 1, durationMs: 7, line: 2 }] },
      },
      tabAnswers: {
        scratch: {
          latest: {
            number: 1,
            results: [
              { line: 1, value: '42', type: 'magic' },
              { line: 2, value: 'undefined', type: 'result' },
            ],
            sources: {},
          },
        },
      },
      error: { message: 'Should not leak across tabs', line: 9 },
      lineResults: [],
      fullOutput: 'stale output',
    });

    const listed = answerWorkbenchRequest({ kind: 'tabs' });
    if (!listed.ok || !('tabs' in listed)) throw new Error('expected tabs');
    expect(listed.tabs.find(t => t.id === 'ext')?.outsideProject).toBe(true);

    const activeMagic = answerWorkbenchRequest({ kind: 'tab' });
    if (!activeMagic.ok || !('tab' in activeMagic)) throw new Error('expected tab');
    expect(activeMagic.tab.run?.lineValues).toEqual([{ line: 1, value: '42' }]);
    expect(activeMagic.tab.run?.error).toBeUndefined();
    expect(activeMagic.tab.run?.output).toBeUndefined();

    const inactiveErr = answerWorkbenchRequest({ kind: 'tab', tabId: 'file-err' });
    if (!inactiveErr.ok || !('tab' in inactiveErr)) throw new Error('expected tab');
    expect(inactiveErr.tab.run?.status).toBe('error');
    expect(inactiveErr.tab.run?.detailsLimitedToActiveTab).toBe(true);
  });

  it('strips remote database outputs from notebook cells', () => {
    useNotebookStore.setState({
      notebooks: {
        nb: {
          notebook: {
            version: 1,
            id: 'nb',
            title: 'Explore',
            cells: [
              {
                kind: 'code',
                id: 'sql-1',
                language: 'sql',
                source: 'SELECT * FROM users',
                outputs: [{ kind: 'text', text: 'alice@corp.com', stream: 'stdout', fromConnection: true }],
                answers: [{ line: 1, text: 'alice@corp.com' }],
              },
            ],
          },
          cellRunStatus: { 'sql-1': 'ok' },
        } as never,
      },
    });
    const nb = answerWorkbenchRequest({ kind: 'tab', tabId: 'nb' });
    expect(JSON.stringify(nb)).not.toContain('alice@corp.com');
  });
});
