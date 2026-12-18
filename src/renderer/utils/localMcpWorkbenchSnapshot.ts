/**
 * Builds the workbench context the desktop MCP server shares when the user turned sharing on.
 * Main bounds and redacts every answer; this module only reads the stores.
 */

import type {
  LocalMcpConsoleLine,
  LocalMcpDiagnostic,
  LocalMcpNotebookCell,
  LocalMcpPausedDebugFrame,
  LocalMcpProjectTestCase,
  LocalMcpProjectTestsSnapshot,
  LocalMcpProjectTestsSummary,
  LocalMcpRunStatus,
  LocalMcpTabDetail,
  LocalMcpTabKind,
  LocalMcpTabSummary,
  LocalMcpTimelineStepSummary,
  LocalMcpTimelineSummary,
  LocalMcpWorkbenchAnswer,
  LocalMcpWorkbenchRequest,
  LocalMcpWorkspaceSummary,
} from '../../shared/localMcp';
import { withoutConnectionOutputs } from '../../shared/notebook';
import { isRemoteSqlResponse } from '../../shared/sqlWorkspace';
import type { TimelineStep } from '../../shared/timeline';
import { isHiddenUndefinedLineResult } from '../hooks/inlineResultVisibility';
import { useConsoleStore } from '../stores/consoleStore';
import { useDebuggerStore } from '../stores/debuggerStore';
import { getActiveTab, useEditorStore } from '../stores/editorStore';
import { useNotebookStore } from '../stores/notebookStore';
import { isProjectTestRunFailure, useProjectTestStore, type ProjectTestDisplayCase } from '../stores/projectTestStore';
import { fingerprintRunInput, runInputKey, useResultStore } from '../stores/resultStore';
import { useTimelineStore } from '../stores/timelineStore';
import { useWorkspaceSqlStore } from '../stores/workspaceSqlStore';
import { useWorkspaceToolStore } from '../stores/workspaceToolStore';
import type { FileTab } from '../types/editor';

const CONSOLE_TYPES = new Set<LocalMcpConsoleLine['type']>(['log', 'warn', 'error', 'info', 'result']);
const TIMELINE_WINDOW_BEFORE = 5;
const TIMELINE_WINDOW_AFTER = 3;

function kindOf(tab: FileTab): LocalMcpTabKind {
  return tab.kind ?? 'code';
}

function isWorkspaceKind(kind: LocalMcpTabKind): boolean {
  return kind === 'sql' || kind === 'http' || kind === 'utilities';
}

function notebookLastRunOf(tabId: string): LocalMcpTabSummary['lastRun'] {
  const cellStatuses = Object.values(useNotebookStore.getState().notebooks[tabId]?.cellRunStatus ?? {});
  if (cellStatuses.includes('running')) return { status: 'running' };
  if (cellStatuses.includes('error')) return { status: 'error' };
  if (cellStatuses.includes('ok')) return { status: 'success' };
  return undefined;
}

function lastRunOf(tab: FileTab, active: boolean): LocalMcpTabSummary['lastRun'] {
  const kind = kindOf(tab);
  if (kind === 'notebook') return notebookLastRunOf(tab.id);
  const results = useResultStore.getState();
  if (tab.executionState === 'running' || (active && (results.isManualRunning || results.isAutoRunning))) {
    return { status: 'running' };
  }
  const run = results.tabRuns[tab.id]?.runs.at(-1);
  if (!run) return undefined;
  return {
    status: run.kind,
    ...(run.durationMs !== null ? { durationMs: run.durationMs } : {}),
    ...(run.line !== undefined ? { line: run.line } : {}),
  };
}

function summarize(tab: FileTab, activeTabId: string | null): LocalMcpTabSummary {
  const active = tab.id === activeTabId;
  const kind = kindOf(tab);
  const lastRun = lastRunOf(tab, active);
  const outsideProject = Boolean(tab.filePath && (!tab.rootId || !tab.relativePath));
  const pausedFrame = useDebuggerStore.getState().pausedFrame;
  const pausedAtLine = kind === 'code' && pausedFrame?.tabId === tab.id ? pausedFrame.line : undefined;
  const recording = useTimelineStore.getState().recording;
  const timelineSteps =
    kind === 'code' && recording?.tabId === tab.id && recording.steps.length > 0
      ? recording.steps.length
      : undefined;
  return {
    id: tab.id,
    title: tab.name,
    kind,
    language: tab.language,
    ...(tab.relativePath ? { file: tab.relativePath } : {}),
    ...(tab.relativePath && tab.rootId ? { rootId: tab.rootId } : {}),
    ...(outsideProject ? { outsideProject: true } : {}),
    unsaved: isWorkspaceKind(kind) ? false : tab.isDirty || !tab.relativePath,
    active,
    ...(lastRun ? { lastRun } : {}),
    ...(pausedAtLine !== undefined ? { pausedAtLine } : {}),
    ...(timelineSteps !== undefined ? { timelineSteps } : {}),
  };
}

function inputOf(tab: FileTab): LocalMcpTabDetail['input'] {
  const set = tab.inputSets?.find(candidate => candidate.id === tab.activeInputSetId);
  // Active buffer/args are what the runners actually execute; inputSet is metadata or fallback.
  const stdin = tab.stdinBuffer ?? set?.stdin;
  const args = tab.inputArgs ?? set?.args;
  if (!stdin && !args?.length && !set) return undefined;
  return { ...(stdin ? { stdin } : {}), ...(args?.length ? { args } : {}), ...(set ? { inputSet: set.name } : {}) };
}

function notebookCells(tabId: string): LocalMcpNotebookCell[] | undefined {
  const state = useNotebookStore.getState().notebooks[tabId];
  if (!state) return undefined;
  const safeNotebook = withoutConnectionOutputs(state.notebook);
  return safeNotebook.cells.map(cell =>
    cell.kind === 'markdown'
      ? { id: cell.id, kind: 'markdown', source: cell.source }
      : {
          id: cell.id,
          kind: 'code',
          language: cell.language,
          source: cell.source,
          status: state.cellRunStatus[cell.id] ?? 'idle',
          output: [
            ...cell.outputs.map(output => output.text),
            ...(cell.answers ?? []).map(answer => `line ${answer.line}: ${answer.text}`),
          ].join('\n'),
        }
  );
}

function debugOf(tabId: string): LocalMcpPausedDebugFrame | undefined {
  const { pausedFrame, session } = useDebuggerStore.getState();
  if (!pausedFrame || pausedFrame.tabId !== tabId) return undefined;
  const watches = Object.entries(pausedFrame.watchResults).map(([expression, result]) => ({
    expression,
    ...(result.value !== undefined ? { value: result.value } : {}),
    ...(result.error !== undefined ? { error: result.error } : {}),
    ...(result.pending ? { pending: true as const } : {}),
  }));
  return {
    line: pausedFrame.line,
    reason: pausedFrame.reason,
    ...(session?.tabId === tabId ? { runtime: session.runtime } : {}),
    locals: pausedFrame.locals,
    callStack: pausedFrame.callStack.map(frame => ({
      functionName: frame.functionName,
      line: frame.line,
      ...(frame.declarationLine !== undefined ? { declarationLine: frame.declarationLine } : {}),
    })),
    ...(watches.length ? { watches } : {}),
  };
}

function formatTimelineStep(step: TimelineStep, index: number): LocalMcpTimelineStepSummary {
  const vars: Record<string, string> = {};
  for (const [name, value] of step.vars) {
    if (name) vars[name] = value;
  }
  return {
    index,
    line: step.line,
    ...(step.end !== undefined ? { end: step.end } : {}),
    frames: step.frames.map(frame => ({ name: frame.name, line: frame.line })),
    ...(step.depth !== undefined ? { depth: step.depth } : {}),
    ...(step.call !== undefined ? { call: step.call } : {}),
    vars,
    ...(step.log ? { log: step.log } : {}),
    ...(step.error ? { error: true as const } : {}),
    ...(step.ms !== undefined ? { ms: step.ms } : {}),
  };
}

function timelineOf(tabId: string): LocalMcpTimelineSummary | undefined {
  const { recording, current } = useTimelineStore.getState();
  if (!recording || recording.tabId !== tabId || recording.steps.length === 0) return undefined;
  const currentIndex = Math.min(recording.steps.length - 1, Math.max(0, current));
  const currentRaw = recording.steps[currentIndex]!;
  const start = Math.max(0, currentIndex - TIMELINE_WINDOW_BEFORE);
  const end = Math.min(recording.steps.length, currentIndex + TIMELINE_WINDOW_AFTER + 1);
  return {
    currentIndex,
    totalSteps: recording.total,
    recordedSteps: recording.steps.length,
    truncated: recording.truncated || recording.limited,
    ...(recording.live ? { live: true as const } : {}),
    ...(recording.ms !== undefined ? { ms: recording.ms } : {}),
    currentStep: formatTimelineStep(currentRaw, currentIndex),
    window: recording.steps.slice(start, end).map((step, offset) => formatTimelineStep(step, start + offset)),
  };
}

function safeOriginPath(rawUrl: string): string | undefined {
  if (!rawUrl || rawUrl.includes('{{')) return undefined;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:' && parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') {
      return undefined;
    }
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return undefined;
  }
}

function workspaceOf(kind: LocalMcpTabKind): LocalMcpWorkspaceSummary | undefined {
  if (kind === 'sql') {
    const sqlState = useWorkspaceSqlStore.getState();
    const active = sqlState.queries.find(query => query.id === sqlState.activeQueryId);
    const latest = active ? sqlState.responsesByQueryId[active.id]?.[0] : undefined;
    const isRemote = Boolean(active?.connectionId) || (latest !== undefined && isRemoteSqlResponse(latest));
    const localSql = active && !isRemote ? active.query : undefined;
    return {
      kind: 'sql',
      ...(active ? { activeQueryName: active.name } : {}),
      engine: isRemote ? 'remote' : 'local-duckdb',
      storageMode: sqlState.storageMode,
      openQueryCount: sqlState.openQueryIds.length,
      ...(localSql !== undefined ? { sql: localSql } : {}),
      ...(latest
        ? {
            lastResponse: {
              status: latest.status,
              durationMs: latest.durationMs,
              rowCount: latest.rowCount,
              ...(latest.rowCountIsLowerBound ? { rowCountIsLowerBound: true } : {}),
              ...(latest.tooLarge ? { tooLarge: true } : {}),
              ...(latest.columns.length > 0
                ? { columns: latest.columns.map(col => ({ name: col.name, type: col.type })) }
                : {}),
              ...(!isRemote && latest.errorMessage ? { errorMessage: latest.errorMessage } : {}),
            },
          }
        : {}),
    };
  }
  if (kind === 'http') {
    const httpState = useWorkspaceToolStore.getState();
    const active = httpState.requests.find(req => req.id === httpState.activeRequestId);
    const latest = active ? httpState.responsesByRequestId[active.id]?.[0] : undefined;
    const urlTarget = active ? safeOriginPath(active.url) : undefined;
    return {
      kind: 'http',
      ...(active ? { activeRequestName: active.name } : {}),
      method: active?.method ?? 'GET',
      transport: active?.transport ?? 'http',
      ...(urlTarget ? { urlTarget } : {}),
      requestCount: httpState.requests.length,
      executing: httpState.executingRequestId !== null,
      ...(latest
        ? {
            lastResponse: {
              kind: latest.kind,
              status: latest.status,
              statusText: latest.statusText,
              sizeBytes: latest.sizeBytes,
              durationMs: latest.durationMs,
              ...(latest.tooLarge ? { tooLarge: true } : {}),
              ...(latest.errorMessage ? { errorMessage: latest.errorMessage } : {}),
            },
          }
        : {}),
    };
  }
  return undefined;
}

function effectiveTestStatus(entry: ProjectTestDisplayCase): LocalMcpProjectTestCase['status'] {
  if (isProjectTestRunFailure(entry)) return 'failed';
  return entry.status;
}

function testsSummaryOf(): (LocalMcpProjectTestsSummary & { readonly rootId?: string }) | undefined {
  const testState = useProjectTestStore.getState();
  const rawCases = testState.cases ?? testState.result?.cases ?? [];
  if (testState.status === 'idle' && !testState.result && rawCases.length === 0) return undefined;
  let passed = 0;
  let failed = 0;
  let skipped = 0;
  for (const entry of rawCases) {
    const status = effectiveTestStatus(entry);
    if (status === 'passed') passed += 1;
    else if (status === 'failed') failed += 1;
    else skipped += 1;
  }
  const isRunning = testState.status === 'running';
  return {
    ...(testState.rootId ? { rootId: testState.rootId } : {}),
    status: testState.status,
    framework: testState.selectedFramework ?? testState.result?.framework ?? null,
    ...(!isRunning && testState.result?.kind ? { kind: testState.result.kind } : {}),
    passed,
    failed,
    skipped,
    ...(!isRunning && testState.result?.executionTime !== undefined
      ? { durationMs: testState.result.executionTime }
      : {}),
  };
}

function testsOf(): LocalMcpProjectTestsSnapshot & { readonly rootId?: string } {
  const testState = useProjectTestStore.getState();
  const rawCases: readonly ProjectTestDisplayCase[] = testState.cases ?? testState.result?.cases ?? [];
  let passed = 0;
  let failed = 0;
  let skipped = 0;
  const cases: LocalMcpProjectTestCase[] = [];
  for (const entry of rawCases) {
    const status = effectiveTestStatus(entry);
    if (status === 'passed') passed += 1;
    else if (status === 'failed') failed += 1;
    else skipped += 1;
    cases.push({
      file: entry.file,
      path: [...entry.path],
      status,
      ...(entry.stale ? { stale: true as const } : {}),
      ...(entry.durationMs !== undefined ? { durationMs: entry.durationMs } : {}),
      ...(entry.declarationLine !== undefined ? { declarationLine: entry.declarationLine } : {}),
      ...(entry.failureFile ? { failureFile: entry.failureFile } : {}),
      ...(entry.failureLine !== undefined ? { failureLine: entry.failureLine } : {}),
      ...(entry.failureMessage ? { failureMessage: entry.failureMessage } : {}),
      ...(entry.expected !== undefined ? { expected: entry.expected } : {}),
      ...(entry.received !== undefined ? { received: entry.received } : {}),
    });
  }
  const isRunning = testState.status === 'running';
  const output = isRunning
    ? [testState.liveOutput.stdout, testState.liveOutput.stderr].filter(Boolean).join('\n')
    : (testState.result?.orderedOutput ||
        [testState.result?.stdout, testState.result?.stderr].filter(Boolean).join('\n'));
  return {
    ...(testState.rootId ? { rootId: testState.rootId } : {}),
    status: testState.status,
    framework: testState.selectedFramework ?? testState.result?.framework ?? null,
    ...(!isRunning && testState.result?.kind ? { kind: testState.result.kind } : {}),
    ...(!isRunning && testState.result?.executionTime !== undefined
      ? { durationMs: testState.result.executionTime }
      : {}),
    summary: { passed, failed, skipped },
    ...(testState.focusedFailure
      ? { focusedFailure: { file: testState.focusedFailure.file, path: [...testState.focusedFailure.path] } }
      : {}),
    cases,
    ...(testState.casesTruncated ? { casesTruncated: true } : {}),
    ...(output ? { output } : {}),
  };
}

function runOf(tab: FileTab, active: boolean, lastRun: LocalMcpTabSummary['lastRun']): LocalMcpTabDetail['run'] {
  const results = useResultStore.getState();
  const consoleState = useConsoleStore.getState();
  const runLog = results.tabRuns[tab.id];
  const consoleLines =
    consoleState.currentRun?.tabId === tab.id
      ? consoleState.entries.flatMap(entry =>
          CONSOLE_TYPES.has(entry.type)
            ? [{ type: entry.type, text: entry.content, ...(entry.line !== undefined ? { line: entry.line } : {}) }]
            : []
        )
      : [];
  const ownsVisible = active && (results.ranCode === null || results.ranCode.tabId === tab.id);
  // Only the active tab (matching ranCode) keeps its full result in the store; other tabs fall back to kept answers.
  const rawLineValues =
    ownsVisible && results.lineResults.length > 0
      ? results.lineResults
      : (results.tabAnswers[tab.id]?.latest.results ?? []);
  const lineValues = rawLineValues
    .filter(result => !isHiddenUndefinedLineResult(result))
    .map(result => ({ line: result.line, value: result.name ? `${result.name} = ${result.value}` : result.value }));
  const error = ownsVisible ? results.error : null;
  const output = ownsVisible ? results.fullOutput : '';
  const diagnostics: LocalMcpDiagnostic[] = ownsVisible
    ? results.diagnostics.map(diag => ({
        line: diag.line,
        ...(diag.column !== undefined ? { column: diag.column } : {}),
        severity: diag.severity,
        message: diag.message,
      }))
    : [];
  const hasDiagError = diagnostics.some(diag => diag.severity === 'error');
  const status: LocalMcpRunStatus | undefined =
    lastRun?.status ?? (error ? 'error' : hasDiagError ? 'error' : output || diagnostics.length > 0 ? 'success' : undefined);
  if (!status && consoleLines.length === 0 && lineValues.length === 0 && diagnostics.length === 0 && !output) {
    return undefined;
  }
  const keptAnswers = ownsVisible ? undefined : results.tabAnswers[tab.id]?.latest;
  const keptLines = keptAnswers ? tab.content.split('\n') : [];
  // Kept answers remember the source of each line they answered and the input fingerprint; a change to either makes them stale.
  const keptStale =
    keptAnswers !== undefined &&
    (keptAnswers.results.some(result => {
      const source = keptAnswers.sources[result.line];
      return source !== undefined && source !== (keptLines[result.line - 1] ?? '');
    }) ||
      (keptAnswers.inputHash !== undefined &&
        keptAnswers.inputHash !== fingerprintRunInput(runInputKey(tab.stdinBuffer, tab.inputArgs))));
  const stale =
    keptStale ||
    (ownsVisible &&
      results.ranCode !== null &&
      results.ranCode.tabId === tab.id &&
      !results.isManualRunning &&
      !results.isAutoRunning &&
      (tab.content !== results.ranCode.code || runInputKey(tab.stdinBuffer, tab.inputArgs) !== results.ranCode.input));
  const detailsLimitedToActiveTab =
    !ownsVisible && status !== undefined && !error && consoleLines.length === 0 && !output && diagnostics.length === 0
      ? true
      : undefined;
  return {
    status: status ?? 'success',
    ...(stale ? { stale: true as const } : {}),
    ...(runLog?.runs.at(-1)?.number !== undefined ? { number: runLog.runs.at(-1)!.number } : {}),
    ...(lastRun?.durationMs !== undefined ? { durationMs: lastRun.durationMs } : {}),
    ...(error
      ? {
          error: {
            message: error.message,
            ...(error.line !== undefined ? { line: error.line } : {}),
            ...(error.column !== undefined ? { column: error.column } : {}),
            ...(error.stack ? { stack: error.stack } : {}),
          },
        }
      : {}),
    ...(diagnostics.length ? { diagnostics } : {}),
    ...(consoleLines.length ? { console: consoleLines } : {}),
    ...(lineValues.length ? { lineValues } : {}),
    ...(output ? { output } : {}),
    ...(detailsLimitedToActiveTab ? { detailsLimitedToActiveTab: true as const } : {}),
  };
}

export function answerWorkbenchRequest(request: LocalMcpWorkbenchRequest): LocalMcpWorkbenchAnswer {
  if (request.kind === 'tests') {
    return { ok: true, tests: testsOf() };
  }
  const state = useEditorStore.getState();
  const { tabs, activeTabId } = state;
  if (request.kind === 'tabs') {
    const tests = testsSummaryOf();
    return {
      ok: true,
      tabs: tabs.map(tab => summarize(tab, activeTabId)),
      ...(tests ? { tests } : {}),
    };
  }
  const tab = request.tabId ? tabs.find(candidate => candidate.id === request.tabId) : getActiveTab(state);
  if (!tab) return { ok: false, reason: 'no-tab' };
  const summary = summarize(tab, activeTabId);
  const kind = kindOf(tab);
  const debug = kind === 'code' ? debugOf(tab.id) : undefined;
  const run = kind === 'code' ? runOf(tab, summary.active, summary.lastRun) : undefined;
  const timeline = kind === 'code' ? timelineOf(tab.id) : undefined;
  const workspace = workspaceOf(kind);
  const input = kind === 'code' ? inputOf(tab) : undefined;
  const cells = kind === 'notebook' ? notebookCells(tab.id) : undefined;
  return {
    ok: true,
    tab: {
      ...summary,
      ...(debug ? { debug } : {}),
      ...(run ? { run } : {}),
      ...(timeline ? { timeline } : {}),
      ...(workspace ? { workspace } : {}),
      ...(input ? { input } : {}),
      ...(kind === 'code' ? { content: tab.content } : {}),
      ...(cells ? { notebookCells: cells } : {}),
    },
  };
}
