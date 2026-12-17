/**
 * Builds the workbench context the desktop MCP server shares when the user turned sharing on.
 * Main bounds and redacts every answer; this module only reads the stores.
 */

import type {
  LocalMcpConsoleLine,
  LocalMcpNotebookCell,
  LocalMcpRunStatus,
  LocalMcpTabDetail,
  LocalMcpTabKind,
  LocalMcpTabSummary,
  LocalMcpWorkbenchAnswer,
  LocalMcpWorkbenchRequest,
} from '../../shared/localMcp';
import { useConsoleStore } from '../stores/consoleStore';
import { getActiveTab, useEditorStore } from '../stores/editorStore';
import { useNotebookStore } from '../stores/notebookStore';
import { useResultStore } from '../stores/resultStore';
import type { FileTab } from '../types/editor';

const CONSOLE_TYPES = new Set<LocalMcpConsoleLine['type']>(['log', 'warn', 'error', 'info', 'result']);

function kindOf(tab: FileTab): LocalMcpTabKind {
  return tab.kind ?? 'code';
}

function lastRunOf(tab: FileTab): LocalMcpTabSummary['lastRun'] {
  if (tab.executionState === 'running') return { status: 'running' };
  const run = useResultStore.getState().tabRuns[tab.id]?.runs.at(-1);
  if (!run) return undefined;
  return {
    status: run.kind,
    ...(run.durationMs !== null ? { durationMs: run.durationMs } : {}),
    ...(run.line !== undefined ? { line: run.line } : {}),
  };
}

function summarize(tab: FileTab, activeTabId: string | null): LocalMcpTabSummary {
  const lastRun = lastRunOf(tab);
  return {
    id: tab.id,
    title: tab.name,
    kind: kindOf(tab),
    language: tab.language,
    ...(tab.relativePath ? { file: tab.relativePath } : {}),
    ...(tab.relativePath && tab.rootId ? { rootId: tab.rootId } : {}),
    unsaved: tab.isDirty || !tab.relativePath,
    active: tab.id === activeTabId,
    ...(lastRun ? { lastRun } : {}),
  };
}

function inputOf(tab: FileTab): LocalMcpTabDetail['input'] {
  const set = tab.inputSets?.find(candidate => candidate.id === tab.activeInputSetId);
  const stdin = set?.stdin ?? tab.stdinBuffer;
  const args = set?.args ?? tab.inputArgs;
  if (!stdin && !args?.length && !set) return undefined;
  return { ...(stdin ? { stdin } : {}), ...(args?.length ? { args } : {}), ...(set ? { inputSet: set.name } : {}) };
}

function notebookCells(tabId: string): LocalMcpNotebookCell[] | undefined {
  const state = useNotebookStore.getState().notebooks[tabId];
  if (!state) return undefined;
  return state.notebook.cells.map(cell =>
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
  // Only the active tab keeps its full result in the store; other tabs keep their last answers.
  const lineValues = (active ? results.lineResults : (results.tabAnswers[tab.id]?.latest.results ?? []))
    .filter(result => result.type !== 'magic')
    .map(result => ({ line: result.line, value: result.name ? `${result.name} = ${result.value}` : result.value }));
  const error = active ? results.error : null;
  const status: LocalMcpRunStatus | undefined = lastRun?.status ?? (error ? 'error' : undefined);
  if (!status && consoleLines.length === 0 && lineValues.length === 0) return undefined;
  return {
    status: status ?? 'success',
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
    ...(consoleLines.length ? { console: consoleLines } : {}),
    ...(lineValues.length ? { lineValues } : {}),
    ...(active && results.fullOutput ? { output: results.fullOutput } : {}),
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
  const input = kind === 'code' ? inputOf(tab) : undefined;
  const cells = kind === 'notebook' ? notebookCells(tab.id) : undefined;
  const run = kind === 'code' ? runOf(tab, summary.active, summary.lastRun) : undefined;
  return {
    ok: true,
    tab: {
      ...summary,
      ...(kind === 'code' ? { content: tab.content } : {}),
      ...(cells ? { notebookCells: cells } : {}),
      ...(input ? { input } : {}),
      ...(run ? { run } : {}),
    },
  };
}
