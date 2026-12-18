/**
 * Builds the workbench context the desktop MCP server shares when the user turned sharing on.
 * Main bounds and redacts every answer; this module only reads the stores.
 */

import type {
  LocalMcpConsoleLine,
  LocalMcpDiagnostic,
  LocalMcpNotebookCell,
  LocalMcpPausedDebugFrame,
  LocalMcpRunStatus,
  LocalMcpTabDetail,
  LocalMcpTabKind,
  LocalMcpTabSummary,
  LocalMcpWorkbenchAnswer,
  LocalMcpWorkbenchRequest,
} from '../../shared/localMcp';
import { withoutConnectionOutputs } from '../../shared/notebook';
import { isHiddenUndefinedLineResult } from '../hooks/inlineResultVisibility';
import { useConsoleStore } from '../stores/consoleStore';
import { useDebuggerStore } from '../stores/debuggerStore';
import { getActiveTab, useEditorStore } from '../stores/editorStore';
import { useNotebookStore } from '../stores/notebookStore';
import { fingerprintRunInput, runInputKey, useResultStore } from '../stores/resultStore';
import type { FileTab } from '../types/editor';

const CONSOLE_TYPES = new Set<LocalMcpConsoleLine['type']>(['log', 'warn', 'error', 'info', 'result']);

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
  const state = useEditorStore.getState();
  const { tabs, activeTabId } = state;
  if (request.kind === 'tabs') {
    return { ok: true, tabs: tabs.map(tab => summarize(tab, activeTabId)) };
  }
  const tab = request.tabId ? tabs.find(candidate => candidate.id === request.tabId) : getActiveTab(state);
  if (!tab) return { ok: false, reason: 'no-tab' };
  const summary = summarize(tab, activeTabId);
  const kind = kindOf(tab);
  const debug = kind === 'code' ? debugOf(tab.id) : undefined;
  const input = kind === 'code' ? inputOf(tab) : undefined;
  const cells = kind === 'notebook' ? notebookCells(tab.id) : undefined;
  const run = kind === 'code' ? runOf(tab, summary.active, summary.lastRun) : undefined;
  return {
    ok: true,
    tab: {
      ...summary,
      ...(debug ? { debug } : {}),
      ...(run ? { run } : {}),
      ...(input ? { input } : {}),
      ...(kind === 'code' ? { content: tab.content } : {}),
      ...(cells ? { notebookCells: cells } : {}),
    },
  };
}
