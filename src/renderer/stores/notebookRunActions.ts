import { withCellRunResults, type NotebookCellV1 } from '../../shared/notebook';
import type { NotebookState } from './notebookStore';
import type { NotebookSet } from './notebookStoreContext';
import { isNotebookCellRunStatus } from './notebookStorePrimitives';
import { markExecutedNotebookCellsStale } from './notebookReactivity';

function hasRunResults(
  cell: NotebookCellV1
): cell is Extract<NotebookCellV1, { kind: 'code' }> {
  return cell.kind === 'code' && (cell.outputs.length > 0 || cell.answers !== undefined);
}

/**
 * Notebook run-state action factory.
 *
 * Owns the outputs / run-status / duration / var-flow / execution-order writes
 * plus the clear + restart flows. Every action is a pure `set` update (plus
 * `restartNotebookSession`'s lazy runtime-dispose import), so the factory only
 * needs zustand `set`. Extracted verbatim from `notebookStore.ts`.
 */
export function createRunActions(
  set: NotebookSet
): Pick<
  NotebookState,
  | 'setCellOutputs'
  | 'setCellRunStatus'
  | 'setCellDurationMs'
  | 'setCellVarFlow'
  | 'setCellExecutionOrder'
  | 'markCellsStaleAfter'
  | 'clearAllOutputs'
  | 'clearCellOutput'
  | 'restartNotebookSession'
> {
  return {
    setCellOutputs: (tabId, cellId, outputs, answers) =>
      set((state) => {
        const slice = state.notebooks[tabId];
        if (!slice) return state;
        const idx = slice.notebook.cells.findIndex((c) => c.id === cellId);
        if (idx === -1) return state;
        const existing = slice.notebook.cells[idx]!;
        if (existing.kind !== 'code') return state;
        const next = slice.notebook.cells.slice();
        next[idx] = withCellRunResults(existing, outputs, answers);
        return {
          notebooks: {
            ...state.notebooks,
            [tabId]: {
              ...slice,
              notebook: { ...slice.notebook, cells: next },
            },
          },
        };
      }),

    setCellRunStatus: (tabId, cellId, status) =>
      set((state) => {
        const slice = state.notebooks[tabId];
        if (!slice) return state;
        if (!isNotebookCellRunStatus(status)) return state;
        if (slice.cellRunStatus[cellId] === status) return state;
        // A run starts from the current source, so the edit no longer explains a stale state.
        const { [cellId]: _edited, ...stillEdited } = slice.cellEditedSinceRun ?? {};
        return {
          notebooks: {
            ...state.notebooks,
            [tabId]: {
              ...slice,
              cellRunStatus: {
                ...slice.cellRunStatus,
                [cellId]: status,
              },
              ...(status === 'running' && _edited ? { cellEditedSinceRun: stillEdited } : {}),
            },
          },
        };
      }),

    setCellDurationMs: (tabId, cellId, ms) =>
      set((state) => {
        const slice = state.notebooks[tabId];
        if (!slice) return state;
        if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) {
          return state;
        }
        // Defensive: these transient maps may be absent on a slice
        // seeded outside `createNotebookForTab` (tests / legacy
        // rehydrate) — treat a missing map as empty rather than throw.
        const prev = slice.cellDurationMs ?? {};
        if (prev[cellId] === ms) return state;
        return {
          notebooks: {
            ...state.notebooks,
            [tabId]: {
              ...slice,
              cellDurationMs: { ...prev, [cellId]: ms },
            },
          },
        };
      }),

    setCellVarFlow: (tabId, cellId, varFlow) =>
      set((state) => {
        const slice = state.notebooks[tabId];
        if (!slice) return state;
        const prev = slice.cellVarFlow ?? {};
        return {
          notebooks: {
            ...state.notebooks,
            [tabId]: {
              ...slice,
              cellVarFlow: {
                ...prev,
                [cellId]: {
                  uses: varFlow.uses,
                  produces: varFlow.produces,
                  madeRelations: varFlow.madeRelations,
                  sqlEngineGeneration: varFlow.sqlEngineGeneration,
                },
              },
            },
          },
        };
      }),

    setCellExecutionOrder: (tabId, cellId) =>
      set((state) => {
        const slice = state.notebooks[tabId];
        if (!slice) return state;
        // Only stamp cells that actually exist in the notebook.
        if (!slice.notebook.cells.some((c) => c.id === cellId)) return state;
        const nextCounter = (slice.executionCounter ?? 0) + 1;
        return {
          notebooks: {
            ...state.notebooks,
            [tabId]: {
              ...slice,
              executionCounter: nextCounter,
              cellExecutionOrder: {
                ...(slice.cellExecutionOrder ?? {}),
                [cellId]: nextCounter,
              },
            },
          },
        };
      }),

    markCellsStaleAfter: (tabId, cellId) =>
      set((state) => {
        const slice = state.notebooks[tabId];
        if (!slice) return state;
        const index = slice.notebook.cells.findIndex(
          (cell) => cell.id === cellId
        );
        if (index === -1) return state;
        const cellRunStatus = markExecutedNotebookCellsStale(
          slice.notebook.cells,
          slice.cellRunStatus,
          slice.cellExecutionOrder,
          index + 1
        );
        if (cellRunStatus === slice.cellRunStatus) return state;
        return {
          notebooks: {
            ...state.notebooks,
            [tabId]: { ...slice, cellRunStatus },
          },
        };
      }),

    clearAllOutputs: (tabId) =>
      set((state) => {
        const slice = state.notebooks[tabId];
        if (!slice) return state;
        let mutated = false;
        const next = slice.notebook.cells.map((cell) => {
          if (!hasRunResults(cell)) return cell;
          mutated = true;
          return withCellRunResults(cell, []);
        });
        if (!mutated) return state;
        return {
          notebooks: {
            ...state.notebooks,
            [tabId]: {
              ...slice,
              notebook: { ...slice.notebook, cells: next },
            },
          },
        };
      }),

    clearCellOutput: (tabId, cellId) =>
      set((state) => {
        const slice = state.notebooks[tabId];
        if (!slice) return state;
        const idx = slice.notebook.cells.findIndex((c) => c.id === cellId);
        if (idx === -1) return state;
        const existing = slice.notebook.cells[idx]!;
        if (!hasRunResults(existing)) return state;
        const next = slice.notebook.cells.slice();
        next[idx] = withCellRunResults(existing, []);
        return {
          notebooks: {
            ...state.notebooks,
            [tabId]: {
              ...slice,
              notebook: { ...slice.notebook, cells: next },
            },
          },
        };
      }),

    restartNotebookSession: (tabId) => {
      // Dispose the runtime sandbox so the kernel is freed and a
      // concurrent run can't merge a delta into a sandbox we're about
      // to drop. Idempotent on an unknown tabId. Lazy import — keeps
      // the runner/`esbuild-wasm` chain out of `notebookStore`'s
      // static graph (see the import-site note above); mirrors
      // `editorStore.removeTab`.
      void import('../runtime/notebookSession').then((mod) =>
        mod.disposeNotebookSession(tabId)
      );
      set((state) => {
        const slice = state.notebooks[tabId];
        if (!slice) return state;
        const next = slice.notebook.cells.map((cell) =>
          hasRunResults(cell) ? withCellRunResults(cell, []) : cell
        );
        return {
          notebooks: {
            ...state.notebooks,
            [tabId]: {
              ...slice,
              notebook: { ...slice.notebook, cells: next },
              // Reset every transient map to its just-created state.
              cellRunStatus: {},
              cellDurationMs: {},
              cellVarFlow: {},
              cellEditedSinceRun: {},
              executionCounter: 0,
              cellExecutionOrder: {},
            },
          },
        };
      });
    },
  };
}
