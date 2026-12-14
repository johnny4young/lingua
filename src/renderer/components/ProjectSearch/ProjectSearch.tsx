import { Search, X } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useListWindow } from '../../hooks/useListWindow';
import type { KeyboardEvent as ReactKeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { useEditorStore } from '../../stores/editorStore';
import {
  PROJECT_SEARCH_MAX_MATCHES,
  useProjectSearchStore,
  type ProjectSearchMatch,
  type ProjectSearchResult,
} from '../../stores/projectSearchStore';
import { useProjectStore } from '../../stores/projectStore';
import { useSettingsStore } from '../../stores/settingsStore';
import { useAnnounce } from '../../hooks/useAnnounce';
import { PLAINTEXT_LANGUAGE, languageFromPath } from '../../utils/language';
import { joinAbsolute } from '../../utils/filePath';
import { Kbd, OverlayBackdrop, OverlayCard } from '../ui/chrome';
import { handleCloseOnEscape } from '../ui/keyboard';

// Long enough to coalesce typing bursts without making search feel stale.
const SEARCH_DEBOUNCE_MS = 220;
/** Fallback row height for the windowed result list (CSS px). */
const SEARCH_ROW_ESTIMATE_PX = 36;

interface ProjectSearchProps {
  onClose: () => void;
}

interface FlatRow {
  kind: 'file' | 'match';
  key: string;
  result: ProjectSearchResult;
  match?: ProjectSearchMatch;
}

/**
 * Flatten grouped-by-file results into a single navigable list. File headers
 * are still rendered but only match rows are selectable so arrow-key navigation
 * feels natural.
 */
function buildFlatRows(results: ProjectSearchResult[]): FlatRow[] {
  const rows: FlatRow[] = [];
  for (const result of results) {
    rows.push({ kind: 'file', key: `file:${result.relativePath}`, result });
    for (const match of result.matches) {
      rows.push({
        kind: 'match',
        key: `match:${result.relativePath}:${match.line}:${match.column}`,
        result,
        match,
      });
    }
  }
  return rows;
}

function MatchPreview({ match }: { match: ProjectSearchMatch }) {
  const before = match.preview.slice(0, match.matchStart);
  const hit = match.preview.slice(match.matchStart, match.matchEnd);
  const after = match.preview.slice(match.matchEnd);

  return (
    <span className="block truncate font-mono text-body-sm leading-6 text-muted">
      {before}
      <mark className="rounded-sm bg-primary/30 px-0.5 text-foreground">{hit}</mark>
      {after}
    </span>
  );
}

export function ProjectSearch({ onClose }: ProjectSearchProps) {
  const { t } = useTranslation();
  const announce = useAnnounce();
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const [preferredMatchKey, setPreferredMatchKey] = useState<string | null>(null);

  const openFile = useEditorStore((state) => state.openFile);
  const requestReveal = useEditorStore((state) => state.requestReveal);
  const clearPendingReveal = useEditorStore((state) => state.clearPendingReveal);
  const currentProject = useProjectStore((state) => state.currentProject);

  const query = useProjectSearchStore((state) => state.query);
  const setQuery = useProjectSearchStore((state) => state.setQuery);
  const search = useProjectSearchStore((state) => state.search);
  const clear = useProjectSearchStore((state) => state.clear);
  const status = useProjectSearchStore((state) => state.status);
  const resultsQuery = useProjectSearchStore((state) => state.resultsQuery);
  const results = useProjectSearchStore((state) => state.results);
  const totalMatches = useProjectSearchStore((state) => state.totalMatches);
  const truncated = useProjectSearchStore((state) => state.truncated);
  const filesCapped = useProjectSearchStore((state) => state.filesCapped);
  const timedOut = useProjectSearchStore((state) => state.timedOut);
  const error = useProjectSearchStore((state) => state.error);
  const searchIncludeGitIgnored = useSettingsStore((state) => state.searchIncludeGitIgnored);

  // Debounce query → search. Disabled when no project is active.
  useEffect(() => {
    if (!currentProject) return;
    // Snapshot the root id so a late timeout cannot route an old query into a
    // newly selected project after the effect has been scheduled.
    const rootId = currentProject.rootId;
    const timeout = window.setTimeout(() => {
      void search(rootId, query);
    }, SEARCH_DEBOUNCE_MS);

    return () => window.clearTimeout(timeout);
  }, [query, currentProject, search, searchIncludeGitIgnored]);

  // Focus the input on mount.
  useEffect(() => {
    inputRef.current?.focus();
    return () => {
      clear();
    };
  }, [clear]);

  // The rendered list keeps file headers for grouping, while selection and
  // Enter handling operate only on concrete match rows.
  const rows = useMemo(() => buildFlatRows(results), [results]);
  const matchRows = useMemo(() => rows.filter((row) => row.kind === 'match'), [rows]);
  // A capped result set can still be 500 match rows plus file headers;
  // window them like the file tree so the overlay mounts only what the
  // 28rem list can show.
  const rowKeys = useMemo(() => rows.map((row) => row.key), [rows]);
  const { listWindow, measureRef, scrollToIndex } = useListWindow({
    scrollRef: listRef,
    keys: rowKeys,
    estimate: SEARCH_ROW_ESTIMATE_PX,
  });
  // Keep user intent as the only state. The effective selection is derived so
  // a changed result set immediately falls back to its first match without a
  // second render or an effect-driven state repair.
  const selectedMatchKey =
    preferredMatchKey && matchRows.some((row) => row.key === preferredMatchKey)
      ? preferredMatchKey
      : matchRows[0]?.key ?? null;

  // Scroll the selected row into view so arrow navigation on long result lists
  // does not run off the visible area. We iterate children manually instead of
  // using a CSS attribute selector so the lookup stays safe regardless of
  // exotic characters in file paths and avoids relying on `CSS.escape` (which
  // is not part of the jsdom surface used in tests).
  useEffect(() => {
    if (!selectedMatchKey) return;
    const list = listRef.current;
    if (!list) return;
    const revealMounted = () => {
      for (const child of Array.from(list.children) as HTMLElement[]) {
        if (child.dataset.rowKey === selectedMatchKey) {
          child.scrollIntoView({ block: 'nearest' });
          return true;
        }
      }
      return false;
    };
    if (revealMounted()) return;
    // Only a changed selection should scroll. Window bounds change during
    // manual scrolling and must never pull the viewport back to selection.
    const rowIndex = rows.findIndex((row) => row.key === selectedMatchKey);
    if (rowIndex === -1) return;
    scrollToIndex(rowIndex);
    const frame = requestAnimationFrame(revealMounted);
    return () => cancelAnimationFrame(frame);
  }, [selectedMatchKey, rows, scrollToIndex]);

  const openMatch = async (row: FlatRow) => {
    if (!row.match) return;
    if (!currentProject) return;
    const language =
      languageFromPath(row.result.relativePath) ?? PLAINTEXT_LANGUAGE;
    const name =
      row.result.relativePath.split(/[\\/]/).pop() ?? row.result.relativePath;
    // Editor markers/reveal requests use absolute display paths; the file
    // bridge still opens by project root id plus relative path.
    const displayPath = joinAbsolute(
      currentProject.rootPath,
      row.result.relativePath
    );
    // Queue the reveal BEFORE opening so CodeEditor's effect catches it
    // whether the target file is already open (openFile just activates the
    // existing tab) or a fresh tab is being created. openFile is idempotent,
    // so this ordering is safe for both paths.
    requestReveal({
      filePath: displayPath,
      line: row.match.line,
      column: row.match.column,
    });
    try {
      await openFile(
        currentProject.rootId,
        row.result.relativePath,
        name,
        language,
        displayPath
      );
    } catch {
      clearPendingReveal();
      return;
    }
    onClose();
  };

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      if (matchRows.length === 0) return;
      event.preventDefault();
      const currentIndex = Math.max(
        0,
        matchRows.findIndex((row) => row.key === selectedMatchKey)
      );
      // Clamp instead of wrapping so repeated arrows stop predictably at the
      // first/last visible match in the current result set.
      const nextIndex =
        event.key === 'ArrowDown'
          ? Math.min(currentIndex + 1, matchRows.length - 1)
          : Math.max(currentIndex - 1, 0);
      setPreferredMatchKey(matchRows[nextIndex]?.key ?? null);
      return;
    }

    if (event.key === 'Enter') {
      event.preventDefault();
      const target = matchRows.find((row) => row.key === selectedMatchKey);
      if (target) void openMatch(target);
      return;
    }

    handleCloseOnEscape(event, onClose);
  };

  const hasQuery = query.trim().length > 0;
  const resultsSettledForQuery = resultsQuery === query;
  const partialNoticeText = timedOut
    ? t('projectSearch.partial.timedOut')
    : filesCapped
      ? t('projectSearch.partial.filesCapped')
      : null;
  const showEmptyState =
    status === 'ready' && resultsSettledForQuery && results.length === 0 && hasQuery;

  // accessibility pass — the match count is shown only visually. Announce the settled
  // result count / empty / error to screen readers so a non-sighted user knows
  // the search resolved. Loading is intentionally silent to avoid per-keystroke
  // spam during the debounced search.
  useEffect(() => {
    if (!resultsSettledForQuery) return;
    if (status === 'error') {
      announce(t('projectSearch.error', { message: error ?? '' }));
    } else if (status === 'ready' && hasQuery) {
      const baseAnnouncement =
        results.length === 0
          ? t('projectSearch.empty.noMatch', { query })
          : truncated
            ? t('projectSearch.truncated', { count: PROJECT_SEARCH_MAX_MATCHES })
            : t('projectSearch.count', {
              count: totalMatches,
              files: results.length,
            });
      announce(
        partialNoticeText ? `${baseAnnouncement} ${partialNoticeText}` : baseAnnouncement
      );
    }
  }, [
    status,
    totalMatches,
    truncated,
    partialNoticeText,
    results.length,
    error,
    query,
    hasQuery,
    resultsSettledForQuery,
    announce,
    t,
  ]);
  const showNoProject = !currentProject;

  return (
    <OverlayBackdrop align="top" onClose={onClose}>
      <OverlayCard
        role="dialog"
        aria-modal="true"
        aria-label={t('shortcuts.item.projectSearch.label')}
        className="w-full max-w-3xl"
      >
        <div className="surface-header flex items-center gap-3 px-4 py-3">
          <Search size={16} className="shrink-0 text-muted" />
          <input
            ref={inputRef}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={handleKeyDown}
            placeholder={t('projectSearch.placeholder')}
            aria-label={t('projectSearch.placeholder')}
            className="min-w-0 flex-1 bg-transparent text-body text-foreground outline-none placeholder:text-muted"
          />
          {query && (
            <button
              type="button"
              onClick={() => setQuery('')}
              className="icon-button"
              aria-label={t('projectSearch.clear')}
            >
              <X size={12} />
            </button>
          )}
          <Kbd>esc</Kbd>
        </div>

        {status === 'ready' && resultsSettledForQuery && hasQuery && partialNoticeText && (
          <div
            data-testid="project-search-partial-notice"
            className="mx-3 mt-2 flex items-center gap-2 rounded-lg border border-warning/30 bg-warning/10 px-3 py-2 text-caption text-foreground"
          >
            <span className="font-semibold text-warning">{t('projectSearch.partial.badge')}</span>
            <span className="text-muted">{partialNoticeText}</span>
          </div>
        )}

        <div ref={listRef} className="max-h-[28rem] overflow-y-auto px-2 py-2">
          {showNoProject ? (
            <p className="px-4 py-10 text-center text-body text-muted">
              {t('projectSearch.empty.noProject')}
            </p>
          ) : status === 'error' ? (
            <p className="px-4 py-10 text-center text-body text-danger">
              {t('projectSearch.error', { message: error ?? '' })}
            </p>
          ) : showEmptyState ? (
            <p className="px-4 py-10 text-center text-body text-muted">
              {t('projectSearch.empty.noMatch', { query })}
            </p>
          ) : !hasQuery ? (
            <p className="px-4 py-10 text-center text-body text-muted">
              {t('projectSearch.empty.hint')}
            </p>
          ) : (
            <>
              {listWindow.topSpacer > 0 && (
                <div style={{ height: `${listWindow.topSpacer}px` }} aria-hidden role="presentation" />
              )}
              {rows.slice(listWindow.startIndex, listWindow.endIndex + 1).map((row) => {
                if (row.kind === 'file') {
                  return (
                    <div
                      key={row.key}
                      ref={measureRef(row.key)}
                      data-row-key={row.key}
                      className="px-3 pt-4 pb-1 text-body-sm font-semibold uppercase tracking-[0.14em] text-muted"
                    >
                      {row.result.relativePath}
                    </div>
                  );
                }

                const isSelected = row.key === selectedMatchKey;
                return (
                  <button
                    key={row.key}
                    ref={measureRef(row.key)}
                    type="button"
                    data-row-key={row.key}
                    onClick={() => void openMatch(row)}
                    onMouseEnter={() => setPreferredMatchKey(row.key)}
                    className={`focus-ring flex w-full items-start gap-3 rounded-4xl px-3 py-2 text-left transition-colors ${
                      isSelected ? 'bg-primary-soft' : 'hover:bg-surface-strong/68'
                    }`}
                  >
                    <span className="mt-[0.2rem] w-12 shrink-0 text-right font-mono text-body-sm text-muted">
                      {row.match?.line}:{row.match?.column}
                    </span>
                    {row.match && <MatchPreview match={row.match} />}
                  </button>
                );
              })}
              {listWindow.bottomSpacer > 0 && (
                <div style={{ height: `${listWindow.bottomSpacer}px` }} aria-hidden role="presentation" />
              )}
            </>
          )}
        </div>

        <div className="surface-header flex items-center gap-4 px-4 py-3 text-caption text-muted">
          <span>
            <Kbd>↑↓</Kbd> {t('projectSearch.hint.navigate')}
          </span>
          <span>
            <Kbd>↵</Kbd> {t('projectSearch.hint.open')}
          </span>
          <span className="ml-auto">
            {status === 'loading'
              ? t('projectSearch.loading')
              : truncated
                ? t('projectSearch.truncated', { count: PROJECT_SEARCH_MAX_MATCHES })
                : t('projectSearch.count', {
                    count: totalMatches,
                    files: results.length,
                  })}
          </span>
        </div>
      </OverlayCard>
    </OverlayBackdrop>
  );
}
