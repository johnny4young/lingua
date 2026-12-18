import { beforeEach, describe, expect, it } from 'vitest';
import { answerWorkbenchRequest } from '../../../src/renderer/utils/localMcpWorkbenchSnapshot';
import { useConsoleStore } from '../../../src/renderer/stores/consoleStore';
import { useDebuggerStore } from '../../../src/renderer/stores/debuggerStore';
import { useEditorStore } from '../../../src/renderer/stores/editorStore';
import { useNotebookStore } from '../../../src/renderer/stores/notebookStore';
import { useProjectTestStore } from '../../../src/renderer/stores/projectTestStore';
import { isHiddenUndefinedLineResult } from '../../../src/renderer/hooks/inlineResultVisibility';
import { runInputKey, useResultStore } from '../../../src/renderer/stores/resultStore';
import { useTimelineStore } from '../../../src/renderer/stores/timelineStore';
import { useWorkspaceSqlStore } from '../../../src/renderer/stores/workspaceSqlStore';
import { useWorkspaceToolStore } from '../../../src/renderer/stores/workspaceToolStore';
import type { FileTab } from '../../../src/renderer/types/editor';

const scratch: FileTab = {
  id: 'scratch',
  name: 'Untitled-1',
  language: 'python',
  content: 'n = int(input())\nprint(n * 2)\n',
  isDirty: true,
  stdinBuffer: 'twelve\n',
  inputArgs: ['--strict'],
  inputSets: [{ id: 'set-1', name: 'edge case', stdin: 'saved-fallback\n', args: ['--saved'] }],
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
  useDebuggerStore.setState({ pausedFrame: null, session: null });
  useTimelineStore.setState({ recording: null, current: 0, blocked: 0 });
  useProjectTestStore.setState({
    rootId: null,
    status: 'idle',
    selectedFramework: null,
    result: null,
    cases: null,
    casesTruncated: false,
    focusedFailure: null,
  });
  useWorkspaceSqlStore.setState({ queries: [], responsesByQueryId: {}, activeQueryId: null, openQueryIds: [] });
  useWorkspaceToolStore.setState({ requests: [], responsesByRequestId: {}, activeRequestId: null, executingRequestId: null });
  useEditorStore.setState({ tabs: [scratch, file, notebook], activeTabId: 'scratch' });
  useResultStore.setState({
    ranCode: null,
    isAutoRunning: false,
    isManualRunning: false,
    diagnostics: [],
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
  it('lists every tab with its kind, file, unsaved state, workspace status, and last run', () => {
    useEditorStore.setState({
      tabs: [
        scratch,
        file,
        notebook,
        { id: 'sql-ws', name: 'SQL', language: 'sql', content: '', isDirty: false, kind: 'sql' },
        { id: 'http-ws', name: 'HTTP', language: 'http', content: '', isDirty: false, kind: 'http' },
        { id: 'util-ws', name: 'Utilities', language: 'utilities', content: '', isDirty: false, kind: 'utilities' },
      ],
    });
    expect(answerWorkbenchRequest({ kind: 'tabs' })).toEqual({
      ok: true,
      tabs: [
        { id: 'scratch', title: 'Untitled-1', kind: 'code', language: 'python', unsaved: true, active: true, lastRun: { status: 'error', durationMs: 15, line: 1 } },
        { id: 'file', title: 'report.js', kind: 'code', language: 'javascript', file: 'src/report.js', rootId: 'root', unsaved: false, active: false },
        { id: 'nb', title: 'Explore', kind: 'notebook', language: 'python', unsaved: true, active: false, lastRun: { status: 'success' } },
        { id: 'sql-ws', title: 'SQL', kind: 'sql', language: 'sql', unsaved: false, active: false },
        { id: 'http-ws', title: 'HTTP', kind: 'http', language: 'http', unsaved: false, active: false },
        { id: 'util-ws', title: 'Utilities', kind: 'utilities', language: 'utilities', unsaved: false, active: false },
      ],
    });
  });

  it('prefers live stdinBuffer/inputArgs over saved inputSets and falls back when buffer is absent', () => {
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

    useEditorStore.setState({
      tabs: [
        {
          id: 'fallback',
          name: 'fallback.py',
          language: 'python',
          content: 'print(input())',
          isDirty: true,
          inputSets: [{ id: 's1', name: 'saved', stdin: 'from-set\n', args: ['--from-set'] }],
          activeInputSetId: 's1',
        },
      ],
      activeTabId: 'fallback',
    });
    const fb = answerWorkbenchRequest({ kind: 'tab' });
    if (!fb.ok || !('tab' in fb)) throw new Error('expected a tab');
    expect(fb.tab.input).toEqual({ stdin: 'from-set\n', args: ['--from-set'], inputSet: 'saved' });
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
      ranCode: { tabId: 'other-tab', code: 'x', input: '["",[]]', at: 1 },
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

  it('flags an inactive tab run as stale once the buffer no longer matches the lines that ran', () => {
    useEditorStore.setState({ tabs: [scratch, file], activeTabId: 'scratch' });
    useResultStore.setState({
      ranCode: null,
      tabRuns: { file: { count: 1, runs: [{ kind: 'success', number: 1, durationMs: 3 }] } },
      tabAnswers: {
        file: { latest: { number: 1, results: [{ line: 1, value: '1', type: 'log' }], sources: { 1: 'console.log(0)' } } },
      },
    });
    const edited = answerWorkbenchRequest({ kind: 'tab', tabId: 'file' });
    if (!edited.ok || !('tab' in edited)) throw new Error('expected tab');
    expect(edited.tab.run?.stale).toBe(true);

    useResultStore.setState({
      tabAnswers: {
        file: { latest: { number: 1, results: [{ line: 1, value: '1', type: 'log' }], sources: { 1: 'console.log(1)' } } },
      },
    });
    const fresh = answerWorkbenchRequest({ kind: 'tab', tabId: 'file' });
    if (!fresh.ok || !('tab' in fresh)) throw new Error('expected tab');
    expect(fresh.tab.run?.stale).toBeUndefined();
  });

  it('flags an inactive tab run as stale when its stdin or args changed after the run,', () => {
    const ran: FileTab = { ...file, stdinBuffer: 'secret-token\n', inputArgs: ['--mode', 'a'] };
    useEditorStore.setState({ tabs: [scratch, ran], activeTabId: 'scratch' });
    useResultStore.setState({ ranCode: null, tabRuns: { file: { count: 1, runs: [{ kind: 'success', number: 1, durationMs: 3 }] } }, tabAnswers: {} });
    useResultStore
      .getState()
      .recordTabAnswers('file', [{ line: 1, value: '1', type: 'log' }], ran.content, runInputKey(ran.stdinBuffer, ran.inputArgs));
    const staleOf = () => {
      const answer = answerWorkbenchRequest({ kind: 'tab', tabId: 'file' });
      if (!answer.ok || !('tab' in answer)) throw new Error('expected tab');
      return answer.tab.run?.stale;
    };
    expect(staleOf()).toBeUndefined();
    expect(JSON.stringify(useResultStore.getState().tabAnswers)).not.toContain('secret-token');

    useEditorStore.setState({ tabs: [scratch, { ...ran, stdinBuffer: 'other\n' }], activeTabId: 'scratch' });
    expect(staleOf()).toBe(true);
    useEditorStore.setState({ tabs: [scratch, { ...ran, inputArgs: ['--mode', 'b'] }], activeTabId: 'scratch' });
    expect(staleOf()).toBe(true);
    useEditorStore.setState({ tabs: [scratch, ran], activeTabId: 'scratch' });
    expect(staleOf()).toBeUndefined();
  });

  it('captures isAutoRunning, stale runs, validation diagnostics, notebook errors, and paused debug frames', () => {
    useResultStore.setState({
      isAutoRunning: true,
      isManualRunning: false,
      ranCode: { tabId: 'scratch', code: 'old code', input: '["twelve\\n",["--strict"]]', at: 10 },
      tabRuns: {},
      error: null,
      fullOutput: '',
      diagnostics: [],
      lineResults: [],
    });
    const runningTabs = answerWorkbenchRequest({ kind: 'tabs' });
    if (!runningTabs.ok || !('tabs' in runningTabs)) throw new Error('expected tabs');
    expect(runningTabs.tabs.find(t => t.id === 'scratch')?.lastRun).toEqual({ status: 'running' });

    useResultStore.setState({
      isAutoRunning: false,
      tabRuns: { scratch: { count: 1, runs: [{ kind: 'success', number: 1, durationMs: 4 }] } },
    });
    useDebuggerStore.setState({
      session: { runtime: 'python', tabId: 'scratch', attachedAt: 1 },
      pausedFrame: {
        tabId: 'scratch',
        line: 2,
        reason: 'user-breakpoint',
        locals: { raw: "'twelve'" },
        callStack: [{ functionName: '<module>', line: 2 }],
        watchResults: { 'len(raw)': { value: '6' } },
      },
    });
    const stalePaused = answerWorkbenchRequest({ kind: 'tab' });
    if (!stalePaused.ok || !('tab' in stalePaused)) throw new Error('expected tab');
    expect(stalePaused.tab.pausedAtLine).toBe(2);
    expect(stalePaused.tab.run?.stale).toBe(true);
    expect(stalePaused.tab.debug).toEqual({
      line: 2,
      reason: 'user-breakpoint',
      runtime: 'python',
      locals: { raw: "'twelve'" },
      callStack: [{ functionName: '<module>', line: 2 }],
      watches: [{ expression: 'len(raw)', value: '6' }],
    });

    // Validate-only tab (JSON/YAML) without tabRuns surfaces diagnostics and fullOutput.
    useEditorStore.setState({
      tabs: [{ id: 'json-1', name: 'bad.json', language: 'json', content: '{bad}', isDirty: true }],
      activeTabId: 'json-1',
    });
    useResultStore.setState({
      ranCode: { tabId: 'json-1', code: '{bad}', input: '["",[]]', at: 1 },
      tabRuns: {},
      error: null,
      diagnostics: [{ line: 1, column: 2, severity: 'error', message: 'Expected property name' }],
      fullOutput: 'Invalid JSON at line 1, column 2',
      lineResults: [],
    });
    const validated = answerWorkbenchRequest({ kind: 'tab' });
    if (!validated.ok || !('tab' in validated)) throw new Error('expected tab');
    expect(validated.tab.run).toMatchObject({
      status: 'error',
      output: 'Invalid JSON at line 1, column 2',
      diagnostics: [{ line: 1, column: 2, severity: 'error', message: 'Expected property name' }],
    });
    expect(validated.tab.run?.stale).toBeUndefined();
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
          cellRunStatus: { 'sql-1': 'error' },
        } as never,
      },
    });
    const nb = answerWorkbenchRequest({ kind: 'tab', tabId: 'nb' });
    expect(JSON.stringify(nb)).not.toContain('alice@corp.com');
    const listed = answerWorkbenchRequest({ kind: 'tabs' });
    if (!listed.ok || !('tabs' in listed)) throw new Error('expected tabs');
    expect(listed.tabs.find(t => t.id === 'nb')?.lastRun).toEqual({ status: 'error' });
  });

  it('captures project tests, recorded timelines, and safe SQL/HTTP workspace metadata', () => {
    useTimelineStore.setState({
      recording: {
        tabId: 'scratch',
        steps: [
          { line: 1, frames: [{ name: '<module>', line: 1 }], vars: [['x', '1']] },
          { line: 2, frames: [{ name: '<module>', line: 2 }], vars: [['x', '2']], log: 'log' },
        ],
        total: 2,
        truncated: false,
        limited: false,
        entitled: true,
        code: scratch.content,
        ms: 11,
      },
      current: 1,
    });
    const tabWithTimeline = answerWorkbenchRequest({ kind: 'tab', tabId: 'scratch' });
    if (!tabWithTimeline.ok || !('tab' in tabWithTimeline)) throw new Error('expected tab');
    expect(tabWithTimeline.tab.timelineSteps).toBe(2);
    expect(tabWithTimeline.tab.timeline?.currentIndex).toBe(1);
    expect(tabWithTimeline.tab.timeline?.currentStep.vars).toEqual({ x: '2' });

    useProjectTestStore.setState({
      rootId: 'root-1' as never,
      status: 'ready',
      selectedFramework: 'vitest',
      result: {
        kind: 'failed',
        framework: 'vitest',
        command: 'npx vitest run',
        stdout: 'raw',
        stderr: '',
        exitCode: 1,
        executionTime: 85,
        timeoutMs: 30_000,
      },
      cases: [
        { file: 'tests/a.test.ts', path: ['suite', 'works'], status: 'passed' },
        { file: 'tests/b.test.ts', path: ['suite', 'fails'], status: 'failed', failureLine: 10, failureMessage: 'boom', expected: '1', received: '2' },
      ],
      focusedFailure: { file: 'tests/b.test.ts', path: ['suite', 'fails'] },
    });
    const testsAnswer = answerWorkbenchRequest({ kind: 'tests' });
    if (!testsAnswer.ok || !('tests' in testsAnswer)) throw new Error('expected tests');
    expect(testsAnswer.tests.summary).toEqual({ passed: 1, failed: 1, skipped: 0 });
    expect(testsAnswer.tests.focusedFailure).toEqual({ file: 'tests/b.test.ts', path: ['suite', 'fails'] });

    useEditorStore.setState({
      tabs: [
        { id: 'sql-ws', name: 'SQL', language: 'sql', content: '', isDirty: false, kind: 'sql' },
        { id: 'http-ws', name: 'HTTP', language: 'http', content: '', isDirty: false, kind: 'http' },
      ],
      activeTabId: 'sql-ws',
    });
    useWorkspaceSqlStore.setState({
      queries: [{ version: 1, id: 'q1', name: 'Orders', query: 'SELECT 1', createdAt: '2026-01-01', updatedAt: '2026-01-01' }],
      activeQueryId: 'q1',
      openQueryIds: ['q1'],
      storageMode: 'memory',
      responsesByQueryId: {
        q1: [{ version: 1, status: 'success', rows: [{ secret: 'drop-me' }], columns: [{ name: 'c', type: 'INT' }], rowCount: 1, durationMs: 4, tooLarge: false, statementCount: 1, recordedAt: '2026-01-01' }],
      },
    });
    const sqlWs = answerWorkbenchRequest({ kind: 'tab', tabId: 'sql-ws' });
    if (!sqlWs.ok || !('tab' in sqlWs)) throw new Error('expected sql tab');
    expect(sqlWs.tab.workspace).toMatchObject({ kind: 'sql', engine: 'local-duckdb', sql: 'SELECT 1', lastResponse: { rowCount: 1 } });
    expect(JSON.stringify(sqlWs)).not.toContain('drop-me');

    useWorkspaceToolStore.setState({
      requests: [{ version: 1, id: 'r1', name: 'Login', method: 'POST', url: 'https://user:pass@api.dev/login?token=abc', headers: [{ name: 'Authorization', value: 'Bearer xyz', enabled: true }], body: { kind: 'json', content: '{"secret":1}' }, createdAt: '2026-01-01', updatedAt: '2026-01-01' }],
      activeRequestId: 'r1',
      responsesByRequestId: {
        r1: [{ version: 1, kind: 'success', status: 200, statusText: 'OK', url: 'https://api.dev/login', finalUrl: 'https://api.dev/login', headers: [], body: 'private-body', contentType: 'application/json', sizeBytes: 12, durationMs: 18, tooLarge: false, redactedHeaders: [], recordedAt: '2026-01-01' }],
      },
    });
    const httpWs = answerWorkbenchRequest({ kind: 'tab', tabId: 'http-ws' });
    if (!httpWs.ok || !('tab' in httpWs)) throw new Error('expected http tab');
    expect(httpWs.tab.workspace).toMatchObject({ kind: 'http', method: 'POST', urlTarget: 'https://api.dev/login', lastResponse: { status: 200 } });
    expect(JSON.stringify(httpWs)).not.toContain('Bearer xyz');
    expect(JSON.stringify(httpWs)).not.toContain('private-body');
  });
});
