/**
 * `useNotebookRun` hook.
 *
 * Per-tab orchestration for Run cell / Run all / Run above / Stop.
 * Bypasses `useRunner` so notebook execution does NOT pollute the
 * user's regular execution history or capsule snapshots (mirror of
 * the `useRecipeRun` pattern).
 *
 * Concurrency: the hook blocks `'concurrent-run'` per tab. The
 * `runAll` / `runAbove` loops invoke `runNotebookCell` sequentially
 * with an early-stop when a cell errors (mirrors Jupyter's default
 * "stop on first failure" behavior).
 *
 * Stop semantics: clicking `Stop` flips `stopRequested = true` and
 * stops only the runner the in-flight cell holds, so the worker's
 * Promise rejects. The current cell's status becomes `'stopped'`;
 * subsequent cells in a `runAll` chain do not run.
 *
 * This hook also owns the per-cell latency (measured around
 * the `runNotebookCell` await) and the inter-cell variable flow
 * (`produces` from the kernel delta, `uses` from a pre-run sandbox
 * snapshot ∩ source token scan). Both land in TRANSIENT store maps —
 * `notebookSession` stays timing-free.
 */

import { e2eFixedDurationMs } from '../testing/e2eDurations';
import { useCallback, useRef, useState } from 'react';
import {
  isNotebookCodeCell,
  isValidNotebookOutputVar,
  type NotebookCellLanguage,
  type NotebookCellOutputV1,
  type NotebookCellV1,
  type NotebookV1,
} from '../../shared/notebook';
import { getDuckDbDataGeneration, subscribeDuckDbDataGeneration } from '../runtime/duckdbClient';
import {
  disposeNotebookSession,
  getNotebookSessionKeys,
  isNotebookRunnableLanguage,
  runNotebookCell,
  stopNotebookRun,
  type NotebookCellRunOutcome,
} from '../runtime/notebookSession';
import i18next from 'i18next';
import { runnerManager } from '../runners';
import { useEditorStore } from '../stores/editorStore';
import { flushNotebookDocumentDrafts } from '../stores/notebookDocumentDrafts';
import { useNotebookStore } from '../stores/notebookStore';
import { editorRunnerKey, notebookCellRunnerKey } from '../stores/notebookRunnerLockStore';
import { useResultStore } from '../stores/resultStore';
import { hasNotebookExecutionEvidence } from '../stores/notebookReactivity';
import { useUIStore } from '../stores/uiStore';
import { useAnnounce } from './useAnnounce';
import { trackNotebookCellExecuted } from './notebookTelemetry';
import { deriveUsesKeys } from '../utils/notebookVarFlow';

/**
 * Python and SQL keep no JS sandbox: what a cell can use is what the cells
 * above it in the same kernel made (Python names, DuckDB tables).
 */
function namesMadeBySameKernel(
  tabId: string,
  cellId: string,
  language: NotebookCellLanguage
): string[] {
  const slice = useNotebookStore.getState().notebooks[tabId];
  if (!slice) return [];
  const names = new Set<string>();
  for (const cell of slice.notebook.cells) {
    if (cell.id === cellId) break;
    if (cell.kind !== 'code') continue;
    if (cell.language === language) {
      const flow = slice.cellVarFlow?.[cell.id];
      // SQL cells below see tables, not the rows a cell bound with outputVar.
      for (const name of (language === 'sql' ? flow?.madeRelations : flow?.produces) ?? []) names.add(name);
    } else if (
      language === 'python' &&
      cell.language === 'sql' &&
      isValidNotebookOutputVar(cell.outputVar) &&
      slice.cellVarFlow?.[cell.id]?.produces?.includes(cell.outputVar)
    ) {
      names.add(cell.outputVar);
    }
  }
  return [...names];
}

/**
 * Tables and views a SQL cell made in this session; `replacedRelations` intersects with `effects.made`.
 * Never `produces`: its bound outputVar name could match a table made elsewhere, which would be dropped.
 */
function relationsMadeBy(tabId: string, cellId: string): ReadonlyArray<string> {
  return useNotebookStore.getState().notebooks[tabId]?.cellVarFlow?.[cellId]?.madeRelations ?? [];
}

type NotebookSlice = NonNullable<ReturnType<typeof useNotebookStore.getState>['notebooks'][string]>;

/** A SQL cell ran fine against an engine whose tables have since been dropped. */
function ranOnDroppedEngine(slice: NotebookSlice, cellId: string): boolean {
  const generation = slice.cellVarFlow?.[cellId]?.sqlEngineGeneration;
  return slice.cellRunStatus[cellId] === 'ok' && generation !== undefined && generation !== getDuckDbDataGeneration();
}

/** When the engine drops its tables, every SQL cell that ran against them is stale. */
function markSqlCellsOfDroppedEngineStale(): void {
  const store = useNotebookStore.getState();
  for (const [tabId, slice] of Object.entries(store.notebooks)) {
    if (!slice) continue;
    for (const cell of slice.notebook.cells) {
      if (cell.kind === 'code' && cell.language === 'sql' && ranOnDroppedEngine(slice, cell.id)) {
        store.setCellRunStatus(tabId, cell.id, 'stale');
      }
    }
  }
}

subscribeDuckDbDataGeneration(markSqlCellsOfDroppedEngineStale);

/** A manual editor, Recipe or Debug run is executing on this cell's runner. */
function isRunnerUsedByManualRun(language: NotebookCellLanguage): boolean {
  const key = notebookCellRunnerKey(language);
  const { manualRunSession, manualRunMode } = useResultStore.getState();
  if (!key || !manualRunSession?.tabId) return false;
  const tab = useEditorStore
    .getState()
    .tabs.find((candidate) => candidate.id === manualRunSession.tabId);
  if (!tab) return false;
  return editorRunnerKey(tab.language, tab.runtimeMode, manualRunMode === 'debug') === key;
}

function pushRuntimeBusyNotice(): void {
  useUIStore.getState().pushStatusNotice({
    tone: 'info',
    messageKey: 'notebook.notice.runtimeBusy',
  });
}

export interface UseNotebookRunResult {
  /** True while any cell is in flight for this tab. */
  readonly isAnyCellRunning: boolean;
  /** Run a single cell by id. */
  runCell: (tabId: string, cellId: string) => Promise<void>;
  /** Run every code cell in order. Stops at first error. */
  runAll: (tabId: string) => Promise<void>;
  /** Run every cell from the top THROUGH the given cell id (inclusive). */
  runAbove: (tabId: string, cellId: string) => Promise<void>;
  /** Run the given cell + every code cell BELOW it (inclusive). Stops
   * at the first error, mirroring `runAll` / `runAbove`. */
  runFromHere: (tabId: string, cellId: string) => Promise<void>;
  /** Rebuild persistent notebook kernels and replay stale executed cells. */
  refreshStale: (tabId: string, throughCellId?: string) => Promise<void>;
  /** Signal the in-flight cell + the loop to abort. */
  stop: () => void;
}

export function useNotebookRun(): UseNotebookRunResult {
  const [isAnyCellRunning, setIsAnyCellRunning] = useState(false);
  const busyCountRef = useRef(0);
  const stopRequestedRef = useRef(false);
  // Counted: a rejected concurrent click must not untrack the cell in flight.
  const runningTabIdsRef = useRef(new Map<string, number>());
  const announce = useAnnounce();
  const beginBusy = useCallback(() => {
    busyCountRef.current += 1;
    setIsAnyCellRunning(true);
  }, []);
  const endBusy = useCallback(() => {
    busyCountRef.current = Math.max(0, busyCountRef.current - 1);
    setIsAnyCellRunning(busyCountRef.current > 0);
  }, []);

  const runCellInternal = useCallback(
    async (
      tabId: string,
      cellId: string,
      manageBusyState = true
    ): Promise<NotebookCellRunOutcome | null> => {
      const notebook = useNotebookStore.getState().getNotebookForTab(tabId);
      if (!notebook) return null;
      const cell = notebook.cells.find((c) => c.id === cellId);
      if (!cell || !isNotebookCodeCell(cell)) return null;
      if (!isNotebookRunnableLanguage(cell.language)) {
        useUIStore.getState().pushStatusNotice({
          tone: 'info',
          messageKey: 'notebook.notice.languageNotSupported',
        });
        return null;
      }

      if (isRunnerUsedByManualRun(cell.language)) {
        pushRuntimeBusyNotice();
        return null;
      }

      const store = useNotebookStore.getState();
      store.setCellRunStatus(tabId, cellId, 'running');
      if (manageBusyState) beginBusy();
      const running = runningTabIdsRef.current;
      running.set(tabId, (running.get(tabId) ?? 0) + 1);

      // implementation Slice F — the first Python cell run boots Pyodide
      // (web) / the native runtime, which can take a few seconds. Surface
      // a one-shot info notice so a freshly-clicked Python cell doesn't
      // read as hung. `needsInitialization` is false on every subsequent
      // run, so the notice only fires on the cold start.
      if (
        cell.language === 'python' &&
        runnerManager.needsInitialization('python')
      ) {
        useUIStore.getState().pushStatusNotice({
          tone: 'info',
          messageKey: 'notebook.notice.pythonStarting',
        });
      }

      // Snapshot the sandbox keys BEFORE the run so the
      // `uses` chip reflects what this cell consumed from earlier
      // cells (the run itself will add this cell's own declarations).
      const priorSandboxKeys = notebookCellRunnerKey(cell.language) === 'javascript'
        ? getNotebookSessionKeys(tabId)
        : namesMadeBySameKernel(tabId, cell.id, cell.language);
      const startedAt = performance.now();

      try {
        const result = await runNotebookCell({
          tabId,
          cellId: cell.id,
          language: cell.language,
          source: cell.source,
          ...(cell.language === 'sql'
            ? {
                replaces: relationsMadeBy(tabId, cell.id),
                ...(cell.outputVar ? { outputVar: cell.outputVar } : {}),
              }
            : {}),
        });
        // Measure only the kernel round-trip; timing lives in
        // the hook, never in `notebookSession`, to keep the kernel file
        // minimal (GAP A).
        const durationMs = e2eFixedDurationMs(performance.now() - startedAt);

        if (!result.ok) {
          // Disposal can race an in-flight cell. The old run no longer owns
          // this tab id: a same-id notebook may already be restored, so even
          // resetting its status to idle would mutate the new notebook.
          if (result.reason === 'session-disposed') return null;
          if (result.reason === 'concurrent-run') {
            useUIStore.getState().pushStatusNotice({
              tone: 'warning',
              messageKey: 'notebook.notice.concurrentRun',
            });
          } else if (result.reason === 'runtime-busy') {
            pushRuntimeBusyNotice();
          } else if (result.reason === 'language-not-supported') {
            useUIStore.getState().pushStatusNotice({
              tone: 'info',
              messageKey: 'notebook.notice.languageNotSupported',
            });
          }
          store.setCellRunStatus(tabId, cellId, 'idle');
          return null;
        }

        const outcome = result.outcome;
        const remote = outcome.fromConnection ? { fromConnection: true as const } : {};
        const outputs: NotebookCellOutputV1[] = [
          ...outcome.stdout.map<NotebookCellOutputV1>((text) => ({
            kind: 'text',
            stream: 'stdout',
            text,
            ...remote,
          })),
          ...outcome.stderr.map<NotebookCellOutputV1>((text) => ({
            kind: 'text',
            stream: 'stderr',
            text,
            ...remote,
          })),
        ];
        store.setCellOutputs(tabId, cellId, outputs, outcome.answers);
        store.setCellRunStatus(tabId, cellId, outcome.status);
        // Signal-Slate — stamp the Jupyter `[N]` execution number on
        // every settled run (ok / error / stopped). A `stopped` run
        // still consumed a slot in the kernel, so it earns a number
        // too, matching Jupyter's interrupted-cell behavior.
        store.setCellExecutionOrder(tabId, cellId);
        // Thread the transient latency + variable-flow into
        // the store. `produces` comes straight from the kernel's
        // delta keys; `uses` is the cheap pre-run snapshot ∩ token
        // scan. Recorded for every terminal outcome (ok / error /
        // stopped) so a failed cell still shows how long it ran.
        store.setCellDurationMs(tabId, cellId, durationMs);
        store.setCellVarFlow(tabId, cellId, {
          uses: deriveUsesKeys(cell.source, priorSandboxKeys, cell.language),
          produces: outcome.producedKeys,
          madeRelations: outcome.madeRelations,
          sqlEngineGeneration: outcome.sqlEngineGeneration,
        });
        // The engine dropped its tables while the cell ran, after the drop marked cells stale.
        const settled = useNotebookStore.getState().notebooks[tabId];
        if (outcome.status === 'ok' && settled && ranOnDroppedEngine(settled, cellId)) {
          store.setCellRunStatus(tabId, cellId, 'stale');
        }
        // Lazy reactivity: a settled cell may have changed persistent
        // runtime state. Preserve downstream outputs, but mark every
        // previously-executed cell below it stale across languages.
        store.markCellsStaleAfter(tabId, cellId);
        trackNotebookCellExecuted({
          language: cell.language,
          status: outcome.status,
        });
        return outcome;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        store.setCellOutputs(tabId, cellId, [
          { kind: 'text', stream: 'stderr', text: message.slice(0, 16 * 1024) },
        ]);
        store.setCellRunStatus(tabId, cellId, 'error');
        // Signal-Slate — an errored run still earns a `[N]` stamp.
        store.setCellExecutionOrder(tabId, cellId);
        // Even an unexpected throw gets its latency + a
        // (produces-empty) var-flow entry so the header stays coherent.
        store.setCellDurationMs(tabId, cellId, e2eFixedDurationMs(performance.now() - startedAt));
        store.setCellVarFlow(tabId, cellId, {
          uses: deriveUsesKeys(cell.source, priorSandboxKeys, cell.language),
          produces: [],
        });
        store.markCellsStaleAfter(tabId, cellId);
        trackNotebookCellExecuted({
          language: cell.language,
          status: 'error',
        });
        return {
          status: 'error',
          stdout: [],
          stderr: [message],
          sandboxKeyCount: 0,
          producedKeys: [],
        };
      } finally {
        const remaining = (running.get(tabId) ?? 1) - 1;
        if (remaining > 0) running.set(tabId, remaining);
        else running.delete(tabId);
        if (manageBusyState) endBusy();
      }
    },
    [beginBusy, endBusy]
  );

  // Every run reads the cells' source, so an edit still in a cell's debounced draft lands first.
  const beginRun = useCallback((tabId: string) => {
    stopRequestedRef.current = false;
    flushNotebookDocumentDrafts(tabId);
  }, []);

  const runCell = useCallback(
    async (tabId: string, cellId: string): Promise<void> => {
      beginRun(tabId);
      const outcome = await runCellInternal(tabId, cellId);
      // accessibility pass — announce the cell-run result to screen readers; the
      // `[N]` stamp + output region only convey it visually. Resolve the
      // copy off the global i18next instance so the hook stays render-light.
      if (outcome) {
        announce(
          outcome.status === 'ok'
            ? i18next.t('notebook.cell.announce.ok')
            : outcome.status === 'stopped'
              ? i18next.t('notebook.cell.announce.stopped')
              : i18next.t('notebook.cell.announce.error')
        );
      }
    },
    [beginRun, runCellInternal, announce]
  );

  /**
   * Run a contiguous slice of cells `[startIdx, stopIdx]` (both
   * inclusive, ascending) in order, stopping at the first error /
   * stopped / rejected outcome. Backs `runAll` (whole notebook),
   * `runAbove` (top → cell), and `runFromHere` (cell → bottom). The
   * three public entry points pin `startCellId` / `throughCellId` to
   * carve out their range; the unsupported-language notice fires only
   * when EVERY code cell in the range was skipped.
   */
  const runRange = useCallback(
    async (
      tabId: string,
      startCellId: string | null,
      throughCellId: string | null
    ): Promise<void> => {
      beginRun(tabId);
      const notebook: NotebookV1 | undefined = useNotebookStore
        .getState()
        .getNotebookForTab(tabId);
      if (!notebook) return;
      const startIdx =
        startCellId === null
          ? 0
          : notebook.cells.findIndex((c) => c.id === startCellId);
      const stopIdx =
        throughCellId === null
          ? notebook.cells.length - 1
          : notebook.cells.findIndex((c) => c.id === throughCellId);
      if (startIdx === -1 || stopIdx === -1) return;
      let ranRunnableCell = false;
      let skippedUnsupportedCodeCell = false;
      let runCount = 0;
      let terminalStatus: NotebookCellRunOutcome['status'] | null = null;
      beginBusy();
      try {
        for (let i = startIdx; i <= stopIdx; i += 1) {
          if (stopRequestedRef.current) break;
          const cell = notebook.cells[i]!;
          if (cell.kind !== 'code') continue;
          if (!isNotebookRunnableLanguage(cell.language as NotebookCellLanguage)) {
            // Keep mixed-language notebooks moving, but do not let an
            // all-Python import make Run all look like a broken button.
            skippedUnsupportedCodeCell = true;
            continue;
          }
          ranRunnableCell = true;
          const outcome = await runCellInternal(tabId, cell.id, false);
          if (outcome === null) break;
          runCount += 1;
          terminalStatus = outcome.status;
          if (outcome.status === 'error' || outcome.status === 'stopped') break;
        }
        if (!ranRunnableCell && skippedUnsupportedCodeCell) {
          useUIStore.getState().pushStatusNotice({
            tone: 'info',
            messageKey: 'notebook.notice.languageNotSupported',
          });
        }
        if (runCount > 0 && terminalStatus) {
          announce(
            terminalStatus === 'ok'
              ? i18next.t('notebook.range.announce.ok', { count: runCount })
              : terminalStatus === 'stopped'
                ? i18next.t('notebook.range.announce.stopped', { count: runCount })
                : i18next.t('notebook.range.announce.error', { count: runCount })
          );
        }
      } finally {
        endBusy();
      }
    },
    [beginRun, runCellInternal, announce, beginBusy, endBusy]
  );

  const runAll = useCallback(
    (tabId: string) => runRange(tabId, null, null),
    [runRange]
  );
  const runAbove = useCallback(
    (tabId: string, cellId: string) => runRange(tabId, null, cellId),
    [runRange]
  );
  const runFromHere = useCallback(
    (tabId: string, cellId: string) => runRange(tabId, cellId, null),
    [runRange]
  );

  const refreshStale = useCallback(
    async (tabId: string, throughCellId?: string): Promise<void> => {
      beginRun(tabId);
      const slice = useNotebookStore.getState().notebooks[tabId];
      if (!slice) return;
      const staleIndexes = slice.notebook.cells
        .map((cell, index) =>
          cell.kind === 'code' && slice.cellRunStatus[cell.id] === 'stale'
            ? index
            : -1
        )
        .filter((index) => index >= 0);
      if (staleIndexes.length === 0) return;
      const requestedIndex =
        throughCellId === undefined
          ? -1
          : slice.notebook.cells.findIndex(
              (cell) => cell.id === throughCellId
            );
      const lastStaleIndex =
        requestedIndex >= 0
          ? requestedIndex
          : Math.max(...staleIndexes);
      if (
        !staleIndexes.some((index) => index <= lastStaleIndex)
      ) {
        return;
      }
      // The JS/TS sandbox and Python scope are rebuilt, so every executed cell
      // of theirs replays. DuckDB is shared and survives the rebuild: a current
      // SQL cell's tables are still there unless the engine dropped them, and
      // only stale SQL cells or those whose tables are gone run again.
      const keepsSql = (cell: NotebookCellV1) =>
        !(cell.kind === 'code' && isValidNotebookOutputVar(cell.outputVar)) &&
        slice.cellRunStatus[cell.id] !== 'stale' &&
        !ranOnDroppedEngine(slice, cell.id);
      const replay = slice.notebook.cells
        .slice(0, lastStaleIndex + 1)
        .filter(
          (cell) =>
            cell.kind === 'code' &&
            (cell.language !== 'sql' || !keepsSql(cell)) &&
            hasNotebookExecutionEvidence(
              cell,
              slice.cellRunStatus[cell.id],
              slice.cellExecutionOrder?.[cell.id]
            )
        );
      if (replay.length === 0) return;
      // Current SQL cells read only DuckDB, so the JS/Python replay above them leaves them current.
      const currentSql = slice.notebook.cells.flatMap((cell, index) => {
        const status = slice.cellRunStatus[cell.id];
        return cell.kind === 'code' && cell.language === 'sql' && status !== undefined && keepsSql(cell)
          ? [{ id: cell.id, index, status }]
          : [];
      });
      let firstRerunSqlIndex = Infinity;

      disposeNotebookSession(tabId);
      let runCount = 0;
      let terminalStatus: NotebookCellRunOutcome['status'] | null = null;
      beginBusy();
      try {
        for (const cell of replay) {
          if (stopRequestedRef.current) break;
          if (cell.kind === 'code' && cell.language === 'sql') {
            firstRerunSqlIndex = Math.min(firstRerunSqlIndex, slice.notebook.cells.indexOf(cell));
          }
          const outcome = await runCellInternal(tabId, cell.id, false);
          if (!outcome) break;
          runCount += 1;
          terminalStatus = outcome.status;
          if (outcome.status === 'error' || outcome.status === 'stopped') {
            break;
          }
        }
        const store = useNotebookStore.getState();
        const sameNotebook = store.notebooks[tabId]?.notebook.id === slice.notebook.id;
        for (const kept of sameNotebook ? currentSql : []) {
          // A SQL cell that ran again above it may have changed what it reads.
          if (kept.index > firstRerunSqlIndex) continue;
          if (store.getCellRunStatus(tabId, kept.id) === 'stale') {
            store.setCellRunStatus(tabId, kept.id, kept.status);
          }
        }
        if (sameNotebook) {
          for (const cell of slice.notebook.cells.slice(lastStaleIndex + 1)) {
            if (
              cell.kind === 'code' &&
              cell.language === 'sql' &&
              isValidNotebookOutputVar(cell.outputVar) &&
              hasNotebookExecutionEvidence(
                cell,
                slice.cellRunStatus[cell.id],
                slice.cellExecutionOrder?.[cell.id]
              )
            ) {
              store.setCellRunStatus(tabId, cell.id, 'stale');
            }
          }
        }
        if (runCount > 0 && terminalStatus) {
          announce(
            terminalStatus === 'ok'
              ? i18next.t('notebook.reactivity.announce.ok', {
                  count: runCount,
                })
              : terminalStatus === 'stopped'
                ? i18next.t('notebook.reactivity.announce.stopped', {
                    count: runCount,
                  })
                : i18next.t('notebook.reactivity.announce.error', {
                    count: runCount,
                  })
          );
        }
      } finally {
        endBusy();
      }
    },
    [announce, beginRun, runCellInternal, beginBusy, endBusy]
  );

  const stop = useCallback(() => {
    stopRequestedRef.current = true;
    // Only the runner this notebook's cell holds: the other one may be
    // serving an editor run. `runNotebookCell` maps the hard abort to
    // `status: 'stopped'`.
    for (const tabId of runningTabIdsRef.current.keys()) stopNotebookRun(tabId);
  }, []);

  return {
    isAnyCellRunning,
    runCell,
    runAll,
    runAbove,
    runFromHere,
    refreshStale,
    stop,
  };
}
