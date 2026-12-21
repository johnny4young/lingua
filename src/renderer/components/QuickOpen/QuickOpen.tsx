import { Search } from 'lucide-react';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { useTranslation } from 'react-i18next';
import type { TranslateFn } from '../../../shared/i18n/languages';
import { useEditorStore } from '../../stores/editorStore';
import {
  useProjectIndexStore,
  type ProjectIndexEntry,
} from '../../stores/projectIndexStore';
import { useProjectStore, type FileTreeNode } from '../../stores/projectStore';
import { useRecentFilesStore } from '../../stores/recentFilesStore';
import { reopenRecentFile } from '../../utils/reopenRecentFile';
import { PLAINTEXT_LANGUAGE } from '../../utils/language';
import { joinAbsolute } from '../../utils/filePath';
import type { Language } from '../../types/language';
import { languageBadgeClass } from '../../utils/languageMeta';
import { EmptyState } from '../ui/EmptyState';
import { Kbd } from '../ui/chrome';
import { ModalShell } from '../ui/ModalShell';
import { ModalFooterLegend } from '../ui/ModalFooterLegend';
import { StatusBadge } from '../ui/StatusBadge';
import { getQuickOpenScope, matchesQuickOpenTerms, type QuickOpenScopeItem } from '../../utils/quickOpenScope';

interface FileResult {
  name: string;
  /** Disk path; empty for unsaved tabs, which open by `tabId`. */
  path: string;
  /** Second line; defaults to `path`. */
  detail?: string;
  tabId?: string;
  language?: Language;
  // Drives both result ordering and the open path: existing tabs activate by
  // id, recent files reopen through the approved-file bridge, and project
  // files open relative to the current root capability.
  source: 'open-tab' | 'recent' | 'project';
}

function unsavedDetail(
  lastEditedAt: number | undefined,
  now: number,
  t: TranslateFn
): string {
  if (lastEditedAt === undefined) return t('quickOpen.unsaved');
  const minutes = Math.floor(Math.max(0, now - lastEditedAt) / 60_000);
  const ago =
    minutes < 1
      ? t('quickOpen.ago.justNow')
      : minutes < 60
        ? t('quickOpen.ago.minutes', { count: minutes })
        : minutes < 1440
          ? t('quickOpen.ago.hours', { count: Math.floor(minutes / 60) })
          : t('quickOpen.ago.days', { count: Math.floor(minutes / 1440) });
  return t('quickOpen.unsavedEdited', { ago });
}

type QuickOpenRow = { type: 'object'; item: QuickOpenScopeItem } | { type: 'file'; file: FileResult };

/** Workspace rows shown at most, ahead of the files. */
const MAX_SCOPE_ROWS = 50;

// Fixed heights matched by CSS box-border classes so virtualized offsets never drift.
const SECTION_HEIGHT_PX = 34;
const COMPACT_ROW_HEIGHT_PX = 42;
const DETAIL_ROW_HEIGHT_PX = 58;
const DEFAULT_VIEWPORT_HEIGHT_PX = 420;
const OVERSCAN_ITEMS = 6;

type DisplayItem =
  | { kind: 'section'; key: string; label: string; height: number }
  | { kind: 'row'; key: string; row: QuickOpenRow; rowIndex: number; height: number };

interface VirtualLayout {
  items: DisplayItem[];
  prefixTops: number[];
  totalHeight: number;
  rowToDisplayIndex: number[];
}

function hasFileDetailLine(file: FileResult): boolean {
  const detail = file.detail ?? file.path;
  return Boolean(detail && detail !== file.name);
}

function rowHeightPx(row: QuickOpenRow): number {
  if (row.type === 'object') return COMPACT_ROW_HEIGHT_PX;
  return hasFileDetailLine(row.file) ? DETAIL_ROW_HEIGHT_PX : COMPACT_ROW_HEIGHT_PX;
}

function rowItemKey(row: QuickOpenRow): string {
  return row.type === 'object'
    ? `object:${row.item.id}`
    : row.file.tabId ?? `${row.file.source}:${row.file.path}`;
}

function buildVirtualLayout(
  rows: QuickOpenRow[],
  query: string,
  t: TranslateFn,
  scopeTitle: string | undefined
): VirtualLayout {
  const items: DisplayItem[] = [];
  const rowToDisplayIndex = new Array<number>(rows.length);
  const isEmptyQuery = query.trim().length === 0;

  const pushRow = (row: QuickOpenRow, rowIndex: number) => {
    rowToDisplayIndex[rowIndex] = items.length;
    items.push({
      kind: 'row',
      key: rowItemKey(row),
      row,
      rowIndex,
      height: rowHeightPx(row),
    });
  };

  if (!isEmptyQuery) {
    for (let index = 0; index < rows.length; index += 1) {
      pushRow(rows[index]!, index);
    }
  } else {
    const objects: Array<{ row: QuickOpenRow; index: number }> = [];
    const buckets: Record<FileResult['source'], Array<{ row: QuickOpenRow; index: number }>> = {
      'open-tab': [],
      recent: [],
      project: [],
    };
    rows.forEach((row, index) => {
      if (row.type === 'object') objects.push({ row, index });
      else buckets[row.file.source].push({ row, index });
    });

    if (objects.length > 0 && scopeTitle) {
      items.push({
        kind: 'section',
        key: 'section-objects',
        label: scopeTitle,
        height: SECTION_HEIGHT_PX,
      });
    }
    for (const entry of objects) {
      pushRow(entry.row, entry.index);
    }

    for (const source of QUICK_OPEN_SECTION_ORDER) {
      const bucket = buckets[source];
      if (bucket.length === 0) continue;
      items.push({
        kind: 'section',
        key: `section-${source}`,
        label: t(QUICK_OPEN_SECTION_LABEL_KEY[source]),
        height: SECTION_HEIGHT_PX,
      });
      for (const entry of bucket) {
        pushRow(entry.row, entry.index);
      }
    }
  }

  const prefixTops = new Array<number>(items.length + 1);
  prefixTops[0] = 0;
  for (let i = 0; i < items.length; i += 1) {
    prefixTops[i + 1] = prefixTops[i]! + items[i]!.height;
  }

  return {
    items,
    prefixTops,
    totalHeight: prefixTops[items.length] ?? 0,
    rowToDisplayIndex,
  };
}

function findFirstVisibleIndex(prefixTops: readonly number[], itemCount: number, offset: number): number {
  let lo = 0;
  let hi = itemCount - 1;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (prefixTops[mid + 1]! <= offset) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function findLastVisibleIndex(prefixTops: readonly number[], itemCount: number, offset: number): number {
  let lo = 0;
  let hi = itemCount - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >>> 1;
    if (prefixTops[mid]! < offset) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

function measureListTopOffset(listEl: HTMLElement, scrollEl: HTMLElement): number {
  // jsdom reports all-zero rects regardless of scrollTop, so adding scrollTop would feed back into itself.
  if (scrollEl.clientHeight <= 0) return 0;
  const raw =
    listEl.getBoundingClientRect().top -
    scrollEl.getBoundingClientRect().top +
    scrollEl.scrollTop;
  return Number.isFinite(raw) && raw > 0 ? raw : 0;
}

interface QuickOpenProps {
  onClose: () => void;
  /** Typed in on open, from the command palette. */
  initialQuery?: string;
}

export function QuickOpen({ onClose, initialQuery = '' }: QuickOpenProps) {
  const [query, setQuery] = useState(initialQuery);
  const [selectedIndex, setSelectedIndex] = useState(0);
  // "edited N min ago" is relative to when the overlay opened.
  const [openedAt] = useState(() => Date.now());
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const lastScrolledTargetRef = useRef<string | null>(null);
  const [listTopOffset, setListTopOffset] = useState(0);
  const [scrollTop, setScrollTop] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(DEFAULT_VIEWPORT_HEIGHT_PX);
  const labelId = useId();
  // accessibility pass — combobox/listbox semantics: the input is the combobox,
  // the results are its listbox, and aria-activedescendant points at the
  // active option so a screen reader announces the highlighted row as the
  // user arrows through (focus stays in the input).
  const listboxId = useId();
  const optionId = (index: number) => `${listboxId}-opt-${index}`;

  const { t } = useTranslation();
  // Read once: the rows describe the workspace as it was when Quick Open opened.
  const [scope] = useState(getQuickOpenScope);
  const [scopeItems] = useState(() => scope?.items() ?? []);
  const { tabs, setActiveTab, openFile } = useEditorStore(
    useShallow((state) => ({
      tabs: state.tabs,
      setActiveTab: state.setActiveTab,
      openFile: state.openFile,
    }))
  );
  const nodes = useProjectStore((state) => state.nodes);
  const projectRootId = useProjectStore((state) => state.currentProject?.rootId);
  const recentFiles = useRecentFilesStore((state) => state.recentFiles);
  const indexEntries = useProjectIndexStore((state) => state.entries);
  const indexStatus = useProjectIndexStore((state) => state.status);

  const projectFiles = useMemo<FileResult[]>(() => {
    // Prefer the project-wide index when it's ready — it covers every file in
    // the project root, not only the expanded portion of the tree. We only
    // fall back to the tree walk when the index hasn't produced results yet
    // (first paint on project open, or runtimes without listAllFiles) so the
    // feature never hard-fails, it just degrades.
    if (indexStatus === 'ready' && indexEntries.length > 0) {
      return indexEntries.map<FileResult>((entry: ProjectIndexEntry) => ({
        name: entry.name,
        path: entry.relativePath,
        language: entry.language,
        source: 'project',
      }));
    }

    const results: FileResult[] = [];

    function walk(treeNodes: FileTreeNode[]) {
      for (const node of treeNodes) {
        if (!node.isDirectory) {
          results.push({
            name: node.name,
            path: node.path,
            language: node.language,
            source: 'project',
          });
        } else if (node.children) {
          walk(node.children);
        }
      }
    }

    walk(nodes);
    return results;
  }, [indexEntries, indexStatus, nodes]);

  const allFiles = useMemo<FileResult[]>(() => {
    const openPaths = new Set(tabs.map((tab) => tab.filePath).filter(Boolean) as string[]);

    // Order is intentional: open tabs win, recent files fill in previous
    // context, and indexed project files provide the long tail. Later buckets
    // are deduped so a path never appears with two different open semantics.
    const now = openedAt;
    const openTabs: FileResult[] = tabs.map((tab) => ({
      name: tab.name,
      path: tab.filePath ?? '',
      // Project-relative only for project files; a single-file open keeps its full path.
      detail: tab.filePath
        ? tab.relativePath && tab.rootId !== undefined && tab.rootId === projectRootId
          ? tab.relativePath
          : tab.filePath
        : unsavedDetail(tab.lastEditedAt, now, t),
      tabId: tab.id,
      language: tab.language,
      source: 'open-tab',
    }));

    const recentOnly: FileResult[] = recentFiles
      .filter((f) => !openPaths.has(f.filePath))
      .map((f) => ({
        name: f.name,
        path: f.filePath,
        language: f.language,
        source: 'recent',
      }));

    const seenPaths = new Set([...openPaths, ...recentOnly.map((f) => f.path)]);
    const projectOnly = projectFiles.filter((file) => !seenPaths.has(file.path));
    return [...openTabs, ...recentOnly, ...projectOnly];
  }, [tabs, projectFiles, recentFiles, t, openedAt, projectRootId]);

  const filtered = useMemo<FileResult[]>(() => {
    const normalizedQuery = query.trim().toLowerCase();
    if (!normalizedQuery) return allFiles;

    return allFiles.filter(
      (file) =>
        file.name.toLowerCase().includes(normalizedQuery) ||
        file.path.toLowerCase().includes(normalizedQuery)
    );
  }, [allFiles, query]);

  const rows = useMemo<QuickOpenRow[]>(
    () => [
      ...scopeItems
        .filter((item) => matchesQuickOpenTerms(query, item.name, item.detail))
        .slice(0, MAX_SCOPE_ROWS)
        .map((item) => ({ type: 'object' as const, item })),
      ...filtered.map((file) => ({ type: 'file' as const, file })),
    ],
    [scopeItems, query, filtered]
  );

  const activeSelectedIndex =
    rows.length === 0 ? 0 : Math.max(0, Math.min(selectedIndex, rows.length - 1));

  const layout = useMemo(
    () => buildVirtualLayout(rows, query, t, scope?.title),
    [rows, query, t, scope?.title]
  );

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  useEffect(() => {
    const listEl = listRef.current;
    const scrollEl = listEl?.closest<HTMLElement>('[data-modal-scroll-region]') ?? null;
    if (!listEl || !scrollEl) return;

    const syncGeometry = () => {
      const measuredHeight = scrollEl.clientHeight;
      const nextHeight = measuredHeight > 0 ? measuredHeight : DEFAULT_VIEWPORT_HEIGHT_PX;
      const nextOffset = measureListTopOffset(listEl, scrollEl);
      setViewportHeight((prev) => (prev === nextHeight ? prev : nextHeight));
      setListTopOffset((prev) => (prev === nextOffset ? prev : nextOffset));
    };

    const handleScroll = () => {
      const nextScrollTop = scrollEl.scrollTop;
      setScrollTop((prev) => (prev === nextScrollTop ? prev : nextScrollTop));
      const nextOffset = measureListTopOffset(listEl, scrollEl);
      setListTopOffset((prev) => (prev === nextOffset ? prev : nextOffset));
    };

    const rafId = requestAnimationFrame(syncGeometry);
    scrollEl.addEventListener('scroll', handleScroll, { passive: true });

    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(syncGeometry);
      observer.observe(scrollEl);
    }

    return () => {
      cancelAnimationFrame(rafId);
      scrollEl.removeEventListener('scroll', handleScroll);
      observer?.disconnect();
    };
  }, []);

  useEffect(() => {
    const listEl = listRef.current;
    const scrollEl = listEl?.closest<HTMLElement>('[data-modal-scroll-region]') ?? null;
    if (!listEl || !scrollEl) return;

    if (rows.length === 0) {
      if (lastScrolledTargetRef.current === 'empty') return;
      lastScrolledTargetRef.current = 'empty';
      if (scrollEl.scrollTop !== 0) {
        scrollEl.scrollTop = 0;
        scrollEl.dispatchEvent(new Event('scroll'));
      }
      return;
    }

    const displayIndex = layout.rowToDisplayIndex[activeSelectedIndex];
    if (displayIndex === undefined) return;

    const rawTop = layout.prefixTops[displayIndex]!;
    const rawBottom = layout.prefixTops[displayIndex + 1]!;
    const targetKey = `${activeSelectedIndex}:${rawTop}:${rawBottom}`;
    // Skip re-aligning when neither selection nor its geometry changed so manual wheel scroll sticks.
    if (lastScrolledTargetRef.current === targetKey) return;
    lastScrolledTargetRef.current = targetKey;

    const measuredOffset = measureListTopOffset(listEl, scrollEl);
    const viewHeight =
      scrollEl.clientHeight > 0 ? scrollEl.clientHeight : DEFAULT_VIEWPORT_HEIGHT_PX;
    const itemTop = measuredOffset + rawTop;
    const itemBottom = measuredOffset + rawBottom;
    let nextScrollTop = scrollEl.scrollTop;

    if (
      activeSelectedIndex === 0 &&
      displayIndex <= 1 &&
      itemTop <= nextScrollTop + measuredOffset + SECTION_HEIGHT_PX
    ) {
      nextScrollTop = 0;
    } else if (itemTop < nextScrollTop) {
      nextScrollTop = itemTop;
    } else if (itemBottom > nextScrollTop + viewHeight) {
      nextScrollTop = itemBottom - viewHeight;
    }
    nextScrollTop = Math.max(0, nextScrollTop);

    if (scrollEl.scrollTop !== nextScrollTop) {
      scrollEl.scrollTop = nextScrollTop;
      // Dispatch scroll so handleScroll syncs React state in jsdom too.
      scrollEl.dispatchEvent(new Event('scroll'));
    }
  }, [activeSelectedIndex, layout, rows.length]);

  const select = async (file: FileResult) => {
    if (file.source === 'open-tab') {
      if (file.tabId) setActiveTab(file.tabId);
      onClose();
      return;
    }

    if (file.source === 'project') {
      // Project files: rootId comes from the active project's capability;
      // file.path is already the relative path inside that root.
      const { currentProject } = useProjectStore.getState();
      if (!currentProject) {
        onClose();
        return;
      }
      const displayPath = joinAbsolute(currentProject.rootPath, file.path);
      await openFile(
        currentProject.rootId,
        file.path,
        file.name,
        file.language ?? PLAINTEXT_LANGUAGE,
        displayPath
      );
      onClose();
      return;
    }

    await reopenRecentFile(file, openFile);
    onClose();
  };

  // The overlay closes first, so an action that focuses the editor keeps the focus.
  const activate = (row: QuickOpenRow, action: 'open' | 'structure' | 'insert' = 'open') => {
    if (row.type === 'file') {
      void select(row.file);
      return;
    }
    onClose();
    (row.item[action] ?? row.item.open)();
  };

  const handleKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      // Clamp instead of wrapping so keyboard navigation matches the visible
      // top-to-bottom order in both sectioned and filtered modes.
      setSelectedIndex((currentIndex) =>
        rows.length === 0 ? 0 : Math.min(currentIndex + 1, rows.length - 1)
      );
      return;
    }

    if (event.key === 'ArrowUp') {
      event.preventDefault();
      setSelectedIndex((currentIndex) => Math.max(currentIndex - 1, 0));
      return;
    }

    if (event.key === 'Enter') {
      event.preventDefault();
      const row = rows[activeSelectedIndex];
      if (row) activate(row, event.metaKey || event.ctrlKey ? 'structure' : event.altKey ? 'insert' : 'open');
      return;
    }

    // Escape closing is owned by ModalShell's scrim/key handler; the
    // surrounding shell catches it even while the input is focused.
  };

  return (
    <ModalShell
      onClose={onClose}
      icon={<Search size={16} aria-hidden="true" />}
      labelledById={labelId}
      headerClose="esc"
      header={
        <>
          <span id={labelId} className="sr-only">
            {t('shortcuts.item.quickOpen.label')}
          </span>
          <input
            ref={inputRef}
            value={query}
            onChange={(event) => {
              setQuery(event.target.value);
              setSelectedIndex(0);
            }}
            onKeyDown={handleKeyDown}
            placeholder={t('quickOpen.placeholder')}
            role="combobox"
            aria-expanded={rows.length > 0}
            aria-controls={listboxId}
            aria-autocomplete="list"
            aria-activedescendant={
              rows.length > 0 ? optionId(activeSelectedIndex) : undefined
            }
            className="min-w-0 flex-1 bg-transparent text-body text-fg-base outline-none placeholder:text-fg-subtle"
          />
        </>
      }
      footerLegend={
        scope ? (
          <div data-testid="quick-open-scope-legend" className="flex min-w-0 flex-1 items-center gap-[14px] text-caption text-fg-subtle">
            {scope.legend.map(([glyph, label]) => (
              <span key={glyph} className="flex shrink-0 items-center gap-[6px]">
                <Kbd>{glyph}</Kbd>
                {label}
              </span>
            ))}
            {scope.note ? <span className="ml-auto truncate pr-4">{scope.note}</span> : null}
          </div>
        ) : (
          <ModalFooterLegend navigate open select={false} close={false} />
        )
      }
      trailing={
        // accessibility pass — polite live region so the result count is announced
        // to screen readers as the query narrows (covers the empty state too).
        <span
          role="status"
          aria-live="polite"
          aria-atomic="true"
          data-testid="quick-open-result-count"
          className="font-mono text-caption text-fg-subtle"
        >
          {scope ? scope.countLabel(rows.length) : t('quickOpen.count', { count: rows.length })}
        </span>
      }
    >
      <div
        ref={listRef}
        id={listboxId}
        role="listbox"
        aria-label={t('shortcuts.item.quickOpen.label')}
      >
        {rows.length === 0 ? (
          <EmptyState
            className="py-10"
            icon={<Search size={18} aria-hidden="true" />}
            title={
              allFiles.length === 0 && scopeItems.length === 0
                ? t('quickOpen.empty.noProject')
                : t('quickOpen.empty.noMatch', { query })
            }
            description={
              allFiles.length === 0 && scopeItems.length === 0
                ? t('quickOpen.empty.noProject.hint')
                : t('quickOpen.empty.noMatch.hint')
            }
          />
        ) : (
          renderVirtualQuickOpenResults(
            layout,
            rows.length,
            activeSelectedIndex,
            scrollTop,
            viewportHeight,
            listTopOffset,
            setSelectedIndex,
            activate,
            t,
            optionId
          )
        )}
      </div>
    </ModalShell>
  );
}

/**
 * Section order for the empty-query overview. Open tabs first because
 * the user is most likely jumping back to something already on screen,
 * recent files second for "what I touched yesterday", project tail
 * last as the catalog. On any non-empty query the renderer flattens to
 * a single ranked list so search results are not split across sections.
 */
const QUICK_OPEN_SECTION_ORDER: readonly FileResult['source'][] = [
  'open-tab',
  'recent',
  'project',
];

const QUICK_OPEN_SECTION_LABEL_KEY: Record<FileResult['source'], string> = {
  'open-tab': 'quickOpen.scope.openTabs',
  recent: 'quickOpen.scope.recent',
  project: 'quickOpen.scope.project',
};

function renderVirtualQuickOpenResults(
  layout: VirtualLayout,
  totalRows: number,
  selectedIndex: number,
  scrollTop: number,
  viewportHeight: number,
  listTopOffset: number,
  setSelectedIndex: (index: number) => void,
  activate: (row: QuickOpenRow) => void,
  t: TranslateFn,
  optionId: (index: number) => string
) {
  const itemCount = layout.items.length;
  if (itemCount === 0) return null;

  const visibleStart = Math.max(0, scrollTop - listTopOffset);
  const visibleEnd = visibleStart + viewportHeight;
  const firstVisible = findFirstVisibleIndex(layout.prefixTops, itemCount, visibleStart);
  const lastVisible = findLastVisibleIndex(layout.prefixTops, itemCount, visibleEnd);
  const startIdx = Math.max(0, firstVisible - OVERSCAN_ITEMS);
  const endIdx = Math.min(itemCount - 1, lastVisible + OVERSCAN_ITEMS);

  const mountedIndices: number[] = [];
  const activeDisplayIndex = layout.rowToDisplayIndex[selectedIndex];
  if (activeDisplayIndex !== undefined && activeDisplayIndex < startIdx) {
    mountedIndices.push(activeDisplayIndex);
  }
  for (let i = startIdx; i <= endIdx; i += 1) {
    mountedIndices.push(i);
  }
  if (activeDisplayIndex !== undefined && activeDisplayIndex > endIdx) {
    mountedIndices.push(activeDisplayIndex);
  }

  const rowClass = (index: number, heightClass: string) =>
    `focus-ring box-border flex w-full ${heightClass} items-center gap-3 rounded-lg border px-3 text-left transition-colors ${
      index === selectedIndex ? 'border-accent/40 bg-primary-soft' : 'border-transparent hover:bg-bg-panel-alt'
    }`;

  return (
    <div className="relative" style={{ height: `${layout.totalHeight}px` }}>
      {mountedIndices.map((displayIndex) => {
        const item = layout.items[displayIndex]!;
        const topStyle = { top: `${layout.prefixTops[displayIndex]!}px` };

        if (item.kind === 'section') {
          return (
            <p
              key={item.key}
              style={topStyle}
              className="absolute inset-x-0 box-border flex h-[34px] items-end truncate px-3 pb-1.5 pt-3 font-mono text-eyebrow uppercase tracking-[0.14em] text-fg-subtle"
              role="presentation"
            >
              {item.label}
            </p>
          );
        }

        const { row, rowIndex } = item;
        if (row.type === 'object') {
          const scopeItem = row.item;
          return (
            <button
              key={item.key}
              id={optionId(rowIndex)}
              role="option"
              aria-selected={rowIndex === selectedIndex}
              aria-setsize={totalRows}
              aria-posinset={rowIndex + 1}
              tabIndex={-1}
              style={topStyle}
              onClick={() => activate(row)}
              onMouseEnter={() => setSelectedIndex(rowIndex)}
              data-result-index={rowIndex}
              data-testid="quick-open-object"
              className={`absolute inset-x-0 ${rowClass(rowIndex, 'h-[42px]')}`}
            >
              <span className="min-w-16 shrink-0 font-mono text-micro font-semibold uppercase tracking-[0.06em] text-fg-muted">{scopeItem.badge}</span>
              <span className="min-w-0 flex-1 truncate font-mono text-body-sm text-fg-base">{scopeItem.name}</span>
              <span className={`max-w-[40%] shrink-0 truncate font-mono text-caption ${rowIndex === selectedIndex ? 'text-fg-muted' : 'text-fg-subtle'}`}>{scopeItem.detail}</span>
            </button>
          );
        }

        const { file } = row;
        const showDetail = hasFileDetailLine(file);
        return (
          <button
            key={item.key}
            id={optionId(rowIndex)}
            role="option"
            aria-selected={rowIndex === selectedIndex}
            aria-setsize={totalRows}
            aria-posinset={rowIndex + 1}
            // The combobox input is the single tab stop; options are reached via
            // the arrow keys + aria-activedescendant, not the Tab sequence.
            tabIndex={-1}
            style={topStyle}
            onClick={() => activate(row)}
            onMouseEnter={() => setSelectedIndex(rowIndex)}
            data-result-index={rowIndex}
            className={`absolute inset-x-0 ${rowClass(rowIndex, showDetail ? 'h-[58px]' : 'h-[42px]')}`}
          >
            <div className="flex min-w-0 flex-1 flex-col justify-center">
              <span className="truncate text-body font-medium text-fg-base">{file.name}</span>
              {showDetail ? (
                <span className={`truncate text-body-sm ${rowIndex === selectedIndex ? 'text-fg-muted' : 'text-fg-subtle'}`}>{file.detail ?? file.path}</span>
              ) : null}
            </div>
            <div className="flex shrink-0 items-center gap-2">
              {file.source === 'recent' && (
                <StatusBadge tone="neutral">{t('quickOpen.badge.recent')}</StatusBadge>
              )}
              {file.language && (
                <span
                  className={`rounded-full px-2 py-0.5 text-eyebrow font-bold uppercase tracking-[0.14em] ${languageBadgeClass(file.language)}`}
                >
                  {file.language}
                </span>
              )}
            </div>
          </button>
        );
      })}
    </div>
  );
}
