/**
 * Project replace store.
 *
 * Mirrors the shape of `useProjectSearchStore` but adds:
 *
 *   - A `replacement` query alongside the search `query`.
 *   - Per-match `replacement` + `replacedPreview` so the overlay can
 *     render a before/after diff inline (no client-side regex
 *     substitution; main provides both).
 *   - `applyToFile(relativePath)` + `applyToAll()` actions that
 *     dispatch through the IPC bridge. Apply queue progress
 *     surfaces via `applyProgress: { done, total } | null`.
 *   - Regex + case-sensitive toggles. Cooperative cancel
 *     is enforced main-side via `perLineTimeoutMs`.
 *
 * Store actions are isolated so the overlay can subscribe to the
 * slice it needs (preview list, progress strip, apply queue) without
 * forcing a re-render on every keystroke.
 */

import { create } from 'zustand';
import i18next from 'i18next';
import { compileProjectReplaceRegex } from '../../shared/projectReplaceRegex';
import { asRelativePath, asRootId } from '../../shared/fs/brandedIds';
import { useSettingsStore } from './settingsStore';

type ProjectReplaceStatus = 'idle' | 'loading' | 'ready' | 'error';

export interface ProjectReplaceMatch {
  readonly line: number;
  readonly column: number;
  readonly preview: string;
  readonly matchStart: number;
  readonly matchEnd: number;
  /** The full line after substitution (windowed for display). */
  readonly replacedPreview: string;
  /** The substituted text for THIS match only (Monaco edit payload). */
  readonly replacement: string;
}

export interface ProjectReplaceResult {
  readonly relativePath: string;
  readonly matches: readonly ProjectReplaceMatch[];
  /** SHA-256 hex digest of the file at preview time; sent back on apply to detect external edits. */
  readonly contentHash?: string;
  /** Exact number of matches in this file (may exceed `matches.length` when preview rows are capped). */
  readonly totalMatches?: number;
  /** True when the preview list shows only a subset of matches in this file. */
  readonly truncated?: boolean;
  /** True when the file exceeds the per-file replacement cap and cannot be auto-replaced. */
  readonly tooManyMatches?: boolean;
  /**
   * File was skipped during preview because
   * the regex deadline fired. The overlay marks the row with a
   * "regex took too long" notice and excludes it from apply-to-all.
   */
  readonly regexTimedOut?: boolean;
}

/**
 * apply-to-all progress strip. `null` when
 * idle; otherwise the overlay renders a thin progress bar with
 * `done / total files`. The strip persists for a brief moment after
 * completion so the user sees the final count.
 */
interface ProjectReplaceProgress {
  readonly done: number;
  readonly total: number;
}

interface ProjectReplaceState {
  readonly query: string;
  readonly replacement: string;
  readonly regex: boolean;
  readonly caseSensitive: boolean;
  readonly rootId: string | null;
  readonly status: ProjectReplaceStatus;
  readonly results: readonly ProjectReplaceResult[];
  readonly totalMatches: number;
  readonly filesCapped: boolean;
  readonly error: string | null;
  readonly requestId: number;
  /** Names currently being applied (apply-to-file or apply-to-all). */
  readonly applying: ReadonlySet<string>;
  readonly applyProgress: ProjectReplaceProgress | null;

  setQuery: (query: string) => void;
  setReplacement: (replacement: string) => void;
  setRegex: (regex: boolean) => void;
  setCaseSensitive: (caseSensitive: boolean) => void;
  preview: (rootId: string) => Promise<void>;
  applyToFile: (
    relativePath: string,
    options?: {
      readonly via?: 'ipc' | 'monaco';
      /**
       * Frozen search params captured when the user CONFIRMED the apply.
       * `applyToAll` passes these so the queue never re-reads the live
       * (still-editable) inputs mid-run — without it, typing the next
       * search while the queue drains rewrites the remaining files with
       * a half-typed query that was never previewed.
       */
      readonly params?: {
        readonly query: string;
        readonly replacement: string;
        readonly regex: boolean;
        readonly caseSensitive: boolean;
      };
      readonly expectedHash?: string;
    }
  ) => Promise<{ ok: boolean; replaced: number; reason?: FsApplyReplaceReason }>;
  applyToAll: () => Promise<{
    ok: number;
    failed: number;
    replaced: number;
    fileChangedPaths?: string[];
    tooManyMatchesPaths?: string[];
  }>;
  clear: () => void;
}

function sumMatches(
  results: readonly ProjectReplaceResult[]
): number {
  return results.reduce(
    (total, result) =>
      result.regexTimedOut || result.tooManyMatches
        ? total
        : total + (result.totalMatches ?? result.matches.length),
    0
  );
}

function userFacingError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  if (message.includes('unknown-root')) {
    return i18next.t('fs.error.unknownRoot');
  }
  if (message.includes('escapes-root') || message.includes('unsafe-path')) {
    return i18next.t('fs.error.escapesRoot');
  }
  return message;
}

export const useProjectReplaceStore = create<ProjectReplaceState>(
  (set, get) => ({
    query: '',
    replacement: '',
    regex: false,
    caseSensitive: false,
    rootId: null,
    status: 'idle',
    results: [],
    totalMatches: 0,
    filesCapped: false,
    error: null,
    requestId: 0,
    applying: new Set<string>(),
    applyProgress: null,

    setQuery: (query) => set({ query }),
    setReplacement: (replacement) => set({ replacement }),
    setRegex: (regex) => set({ regex }),
    setCaseSensitive: (caseSensitive) => set({ caseSensitive }),

    preview: async (rootId) => {
      const { query, replacement, regex, caseSensitive } = get();
      const searchText = query;
      // Reviewer pass — every fast-path return must
      // bump `requestId` too. Otherwise, an in-flight non-empty
      // query's late response would still match the current
      // `requestId` and overwrite this freshly-cleared idle state
      // with stale results.
      if (searchText.length === 0) {
        set({
          rootId,
          status: 'idle',
          results: [],
          totalMatches: 0,
          filesCapped: false,
          error: null,
          requestId: get().requestId + 1,
        });
        return;
      }

      if (regex) {
        try {
          compileProjectReplaceRegex(searchText, caseSensitive);
        } catch (err) {
          const rawDetail = err instanceof Error ? err.message : String(err);
          const detail = rawDetail.replace(/^Invalid regular expression:\s*/i, '');
          set({
            rootId,
            status: 'error',
            results: [],
            totalMatches: 0,
            filesCapped: false,
            error: i18next.t('projectReplace.invalidRegex', {
              detail,
            }),
            requestId: get().requestId + 1,
          });
          return;
        }
      }

      const replaceInFiles = window.lingua?.fs?.replaceInFiles;
      if (!replaceInFiles) {
        set({
          rootId,
          status: 'ready',
          results: [],
          totalMatches: 0,
          filesCapped: false,
          error: null,
          requestId: get().requestId + 1,
        });
        return;
      }

      const requestId = get().requestId + 1;
      set({ rootId, status: 'loading', filesCapped: false, error: null, requestId });

      try {
        const includeGitIgnored = useSettingsStore.getState().searchIncludeGitIgnored;
        const rawResponse = await replaceInFiles(
          asRootId(rootId),
          asRelativePath(''),
          searchText,
          replacement,
          { regex, caseSensitive, ...(includeGitIgnored ? { includeGitIgnored: true } : {}) }
        );
        if (get().requestId !== requestId) return;
        const results: readonly FsReplaceResult[] = Array.isArray(rawResponse)
          ? rawResponse
          : rawResponse.results;
        const filesCapped = !Array.isArray(rawResponse) && rawResponse.filesCapped === true;
        const projectResults: ProjectReplaceResult[] = results.map(
          (result) => ({
            relativePath: result.relativePath,
            matches: result.matches.map((match) => ({
              line: match.line,
              column: match.column,
              preview: match.preview,
              matchStart: match.matchStart,
              matchEnd: match.matchEnd,
              replacedPreview: match.replacedPreview,
              replacement: match.replacement,
            })),
            ...(result.contentHash ? { contentHash: result.contentHash } : {}),
            ...(result.totalMatches !== undefined ? { totalMatches: result.totalMatches } : {}),
            ...(result.truncated ? { truncated: true } : {}),
            ...(result.tooManyMatches ? { tooManyMatches: true } : {}),
            ...(result.regexTimedOut ? { regexTimedOut: true } : {}),
          })
        );
        set({
          status: 'ready',
          results: projectResults,
          totalMatches: sumMatches(projectResults),
          filesCapped,
          error: null,
        });
      } catch (err) {
        if (get().requestId !== requestId) return;
        set({
          status: 'error',
          results: [],
          totalMatches: 0,
          filesCapped: false,
          error: userFacingError(err),
        });
      }
    },

    applyToFile: async (relativePath, options) => {
      const { rootId, applying } = get();
      const { query, replacement, regex, caseSensitive } =
        options?.params ?? get();
      if (!rootId || query.length === 0) {
        return { ok: false, replaced: 0 };
      }
      if (applying.has(relativePath)) {
        return { ok: false, replaced: 0 };
      }
      const expectedHash =
        options?.expectedHash ??
        get().results.find((r) => r.relativePath === relativePath)?.contentHash;
      const nextApplying = new Set(applying);
      nextApplying.add(relativePath);
      set({ applying: nextApplying });

      let outcome: { ok: boolean; replaced: number; reason?: FsApplyReplaceReason };
      try {
        if (options?.via === 'monaco') {
          // The caller is responsible for applying the Monaco edit;
          // the store only tracks the apply set. The caller reports
          // replaced count back through this branch.
          outcome = { ok: true, replaced: 0 };
        } else {
          const applyReplaceInFile =
            window.lingua?.fs?.applyReplaceInFile;
          if (!applyReplaceInFile) {
            outcome = { ok: false, replaced: 0 };
          } else {
            const result = await applyReplaceInFile(
              asRootId(rootId),
              asRelativePath(relativePath),
              query,
              replacement,
              { regex, caseSensitive, ...(expectedHash ? { expectedHash } : {}) }
            );
            outcome = {
              ok: result.ok,
              replaced: result.replaced,
              ...(result.reason ? { reason: result.reason } : {}),
            };
          }
        }
      } catch {
        outcome = { ok: false, replaced: 0 };
      }

      // Remove from preview when applied successfully so the user
      // sees the row disappear (matches no longer exist on disk).
      set((state) => {
        const stillApplying = new Set(state.applying);
        stillApplying.delete(relativePath);
        const trimmedResults = outcome.ok
          ? state.results.filter((r) => r.relativePath !== relativePath)
          : state.results;
        return {
          applying: stillApplying,
          results: trimmedResults,
          totalMatches: sumMatches(trimmedResults),
        };
      });
      return outcome;
    },

    applyToAll: async () => {
      const { results, query, replacement, regex, caseSensitive } = get();
      // Snapshot the params the user actually confirmed. The inputs stay
      // editable while the queue drains, and each applyToFile hop awaits
      // an IPC write — reading the live store per file would apply a
      // half-typed follow-up query to the remaining files.
      const frozenParams = { query, replacement, regex, caseSensitive };
      const eligible = results.filter(
        (r) => !r.regexTimedOut && !r.tooManyMatches && r.matches.length > 0
      );
      if (eligible.length === 0) {
        return { ok: 0, failed: 0, replaced: 0 };
      }
      // Apply queue progress.
      set({ applyProgress: { done: 0, total: eligible.length } });

      let okCount = 0;
      let failedCount = 0;
      let totalReplaced = 0;
      const fileChangedPaths: string[] = [];
      const tooManyMatchesPaths: string[] = [];

      for (let i = 0; i < eligible.length; i += 1) {
        const entry = eligible[i]!;
        const result = await get().applyToFile(entry.relativePath, {
          params: frozenParams,
          ...(entry.contentHash ? { expectedHash: entry.contentHash } : {}),
        });
        if (result.ok) {
          okCount += 1;
          totalReplaced += result.replaced;
        } else {
          failedCount += 1;
          if (result.reason === 'file-changed') {
            fileChangedPaths.push(entry.relativePath);
          } else if (result.reason === 'too-many-matches') {
            tooManyMatchesPaths.push(entry.relativePath);
          }
        }
        set({
          applyProgress: { done: i + 1, total: eligible.length },
        });
      }

      // Hold the strip for ~1s so the user sees the final count.
      setTimeout(() => {
        set((state) =>
          state.applyProgress &&
          state.applyProgress.done === state.applyProgress.total
            ? { applyProgress: null }
            : state
        );
      }, 1000);
      return {
        ok: okCount,
        failed: failedCount,
        replaced: totalReplaced,
        ...(fileChangedPaths.length > 0 ? { fileChangedPaths } : {}),
        ...(tooManyMatchesPaths.length > 0 ? { tooManyMatchesPaths } : {}),
      };
    },

    clear: () => {
      set({
        query: '',
        replacement: '',
        regex: false,
        caseSensitive: false,
        rootId: null,
        status: 'idle',
        results: [],
        totalMatches: 0,
        filesCapped: false,
        error: null,
        applying: new Set<string>(),
        applyProgress: null,
        requestId: get().requestId + 1,
      });
    },
  })
);
