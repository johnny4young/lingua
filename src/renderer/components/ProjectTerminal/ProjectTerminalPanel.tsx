import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Play, Search, ShieldCheck, Square } from 'lucide-react';
import { Terminal as XtermTerminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';
import {
  attachProjectTerminalSearch,
  attachProjectTerminalWebgl,
  isValidTerminalRegex,
  loadProjectTerminalAddons,
  type ProjectTerminalSearchHandle,
  type ProjectTerminalWebglHandle,
} from './terminalAddons';
import {
  DEFAULT_TERMINAL_FONT_SIZE,
  resolveProjectTerminalAppearance,
  type ProjectTerminalAppearance,
} from './terminalTheme';
import { TerminalSearchBar, type TerminalSearchMatchState } from './TerminalSearchBar';
import { registerE2eProjectTerminalReader } from '../../testing/e2eHooks';
import type { ProjectTerminalBinding } from '../../stores/projectTerminalStore';
import { useProjectTerminalStore } from '../../stores/projectTerminalStore';
import { projectTerminalStream } from '../../stores/projectTerminalStream';
import { useSettingsStore } from '../../stores/settingsStore';
import { PROJECT_TERMINAL_FLOW_LOW_WATERMARK_CHARS } from '../../../shared/projectTerminal';

interface ProjectTerminalPanelProps {
  readonly binding: ProjectTerminalBinding;
  /** Take keyboard focus; false while Terminal only sits beside Tests. */
  readonly autoFocus?: boolean;
  /** False while the dock keeps a live session mounted behind another tab or collapsed dock. */
  readonly visible?: boolean;
}

const INITIAL_COLUMNS = 100;
const INITIAL_ROWS = 30;
const MIN_COLUMNS = 2;
const MAX_COLUMNS = 500;
const MIN_ROWS = 2;
const MAX_ROWS = 300;
// Approximate JetBrains Mono 12px (lineHeight 1.25) cell box plus header/padding chrome.
const APPROX_CELL_WIDTH_PX = 7.25;
const APPROX_CELL_HEIGHT_PX = 15;
const HEADER_CHROME_HEIGHT_PX = 32;
const CONTAINER_PADDING_X_PX = 16;
const CONTAINER_PADDING_Y_PX = 12;
// rAF pauses in a hidden window, so output is handed to xterm before main would stay paused.
const MAX_PENDING_WRITE_CHARS = PROJECT_TERMINAL_FLOW_LOW_WATERMARK_CHARS;
const EMPTY_SEARCH_MATCHES: TerminalSearchMatchState = { resultIndex: -1, resultCount: 0 };

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function estimateInitialDimensions(
  host: HTMLElement | null,
  includesHeaderChrome: boolean,
  fontSize = DEFAULT_TERMINAL_FONT_SIZE
): { cols: number; rows: number } {
  if (!host || host.clientWidth <= 0 || host.clientHeight <= 0) {
    return { cols: INITIAL_COLUMNS, rows: INITIAL_ROWS };
  }
  const usableWidth = Math.max(0, host.clientWidth - CONTAINER_PADDING_X_PX);
  const usableHeight = Math.max(
    0,
    host.clientHeight - (includesHeaderChrome ? HEADER_CHROME_HEIGHT_PX : 0) - CONTAINER_PADDING_Y_PX
  );
  if (usableWidth <= 0 || usableHeight <= 0) {
    return { cols: INITIAL_COLUMNS, rows: INITIAL_ROWS };
  }
  const scale = fontSize / DEFAULT_TERMINAL_FONT_SIZE;
  return {
    cols: clamp(Math.floor(usableWidth / (APPROX_CELL_WIDTH_PX * scale)), MIN_COLUMNS, MAX_COLUMNS),
    rows: clamp(Math.floor(usableHeight / (APPROX_CELL_HEIGHT_PX * scale)), MIN_ROWS, MAX_ROWS),
  };
}

export function ProjectTerminalPanel({
  binding,
  autoFocus = true,
  visible = true,
}: ProjectTerminalPanelProps) {
  const { t } = useTranslation();
  const emptyHostRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const terminalRef = useRef<XtermTerminal | null>(null);
  const webglRef = useRef<ProjectTerminalWebglHandle | null>(null);
  const searchRef = useRef<ProjectTerminalSearchHandle | null>(null);
  const appliedAppearanceRef = useRef<ProjectTerminalAppearance | null>(null);
  const mountedSessionRef = useRef<string | null>(null);
  const autoFocusRef = useRef(autoFocus);
  const visibleRef = useRef(visible);
  const scheduleFitRef = useRef<(() => void) | null>(null);
  const cancelPendingWritesRef = useRef<(() => void) | null>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [searchCaseSensitive, setSearchCaseSensitive] = useState(false);
  const [searchRegex, setSearchRegex] = useState(false);
  const [searchMatches, setSearchMatches] = useState<TerminalSearchMatchState>(EMPTY_SEARCH_MATCHES);
  const [searchFocusTick, setSearchFocusTick] = useState(0);
  const searchOpenRef = useRef(false);
  const searchQueryRef = useRef('');
  const searchCaseSensitiveRef = useRef(false);
  const searchRegexRef = useRef(false);
  const openSearchRef = useRef<() => void>(() => undefined);
  const theme = useSettingsStore(state => state.theme);
  const editorTheme = useSettingsStore(state => state.editorTheme);
  const editorFontSize = useSettingsStore(state => state.fontSize);
  const editorFontFamily = useSettingsStore(state => state.fontFamily);
  const appearance = useMemo(
    () =>
      resolveProjectTerminalAppearance({
        theme,
        editorTheme,
        fontFamily: editorFontFamily,
        fontSize: editorFontSize,
      }),
    [editorFontFamily, editorFontSize, editorTheme, theme]
  );
  const isMac = window.lingua?.platform === 'darwin';
  const invalidSearchRegex =
    searchRegex && searchQuery.length > 0 && !isValidTerminalRegex(searchQuery);
  const status = useProjectTerminalStore(state => state.status);
  const sessionId = useProjectTerminalStore(state => state.sessionId);
  const terminalVisible = status === 'running' || status === 'exited';
  const rootId = useProjectTerminalStore(state => state.rootId);
  const shellName = useProjectTerminalStore(state => state.shellName);
  const exit = useProjectTerminalStore(state => state.exit);
  const error = useProjectTerminalStore(state => state.error);
  const start = useProjectTerminalStore(state => state.start);
  const write = useProjectTerminalStore(state => state.write);
  const resize = useProjectTerminalStore(state => state.resize);
  const ack = useProjectTerminalStore(state => state.ack);
  const stop = useProjectTerminalStore(state => state.stop);
  const clearBuffer = useProjectTerminalStore(state => state.clearBuffer);
  const reset = useProjectTerminalStore(state => state.reset);

  useEffect(() => {
    if (rootId !== binding.rootId) {
      searchOpenRef.current = false;
      setSearchOpen(false);
      setSearchQuery('');
      setSearchMatches(EMPTY_SEARCH_MATCHES);
      searchRef.current?.clear();
      reset(binding);
    }
  }, [binding, reset, rootId]);

  useEffect(() => {
    if (!terminalVisible) {
      searchOpenRef.current = false;
      setSearchOpen(false);
      setSearchMatches(EMPTY_SEARCH_MATCHES);
      searchRef.current?.clear();
    }
  }, [terminalVisible]);

  const handleStart = useCallback(() => {
    const { cols, rows } = estimateInitialDimensions(emptyHostRef.current, true, appearance.fontSize);
    void start(binding, cols, rows);
  }, [appearance.fontSize, binding, start]);

  const handleRestart = useCallback(async () => {
    const target = containerRef.current ?? panelRef.current;
    const { cols, rows } = estimateInitialDimensions(
      target,
      target !== containerRef.current,
      appearance.fontSize
    );
    searchOpenRef.current = false;
    setSearchOpen(false);
    setSearchMatches(EMPTY_SEARCH_MATCHES);
    searchRef.current?.clear();
    await stop();
    reset(binding);
    await useProjectTerminalStore
      .getState()
      .start(binding, cols, rows);
  }, [appearance.fontSize, binding, reset, stop]);

  const runTerminalSearch = useCallback(
    (
      direction: 'next' | 'previous',
      term: string,
      caseSensitive: boolean,
      regex: boolean,
      incremental = false
    ) => {
      if (!term || (regex && !isValidTerminalRegex(term))) {
        searchRef.current?.clear();
        setSearchMatches(EMPTY_SEARCH_MATCHES);
        return;
      }
      const options = { caseSensitive, regex, incremental };
      const matched =
        direction === 'next'
          ? searchRef.current?.findNext(term, options)
          : searchRef.current?.findPrevious(term, options);
      if (!matched) setSearchMatches(EMPTY_SEARCH_MATCHES);
    },
    []
  );

  const handleOpenSearch = useCallback(() => {
    if (!terminalVisible) return;
    const wasOpen = searchOpenRef.current;
    searchOpenRef.current = true;
    setSearchOpen(true);
    setSearchFocusTick(tick => tick + 1);
    if (!wasOpen && searchQuery) {
      runTerminalSearch('next', searchQuery, searchCaseSensitive, searchRegex, true);
    }
  }, [runTerminalSearch, searchCaseSensitive, searchQuery, searchRegex, terminalVisible]);

  useEffect(() => {
    openSearchRef.current = handleOpenSearch;
  }, [handleOpenSearch]);

  useEffect(() => {
    searchQueryRef.current = searchQuery;
    searchCaseSensitiveRef.current = searchCaseSensitive;
    searchRegexRef.current = searchRegex;
  }, [searchCaseSensitive, searchQuery, searchRegex]);

  const handleCloseSearch = useCallback(() => {
    searchOpenRef.current = false;
    setSearchOpen(false);
    searchRef.current?.clear();
    setSearchMatches(EMPTY_SEARCH_MATCHES);
    if (visibleRef.current) terminalRef.current?.focus();
  }, []);

  const handleSearchQueryChange = useCallback(
    (nextQuery: string) => {
      setSearchQuery(nextQuery);
      runTerminalSearch('next', nextQuery, searchCaseSensitive, searchRegex, true);
    },
    [runTerminalSearch, searchCaseSensitive, searchRegex]
  );

  const handleToggleSearchCaseSensitive = useCallback(() => {
    const next = !searchCaseSensitive;
    setSearchCaseSensitive(next);
    runTerminalSearch('next', searchQuery, next, searchRegex, true);
  }, [runTerminalSearch, searchCaseSensitive, searchQuery, searchRegex]);

  const handleToggleSearchRegex = useCallback(() => {
    const next = !searchRegex;
    setSearchRegex(next);
    runTerminalSearch('next', searchQuery, searchCaseSensitive, next, true);
  }, [runTerminalSearch, searchCaseSensitive, searchQuery, searchRegex]);

  const handleFindNext = useCallback(() => {
    runTerminalSearch('next', searchQuery, searchCaseSensitive, searchRegex, false);
  }, [runTerminalSearch, searchCaseSensitive, searchQuery, searchRegex]);

  const handleFindPrevious = useCallback(() => {
    runTerminalSearch('previous', searchQuery, searchCaseSensitive, searchRegex, false);
  }, [runTerminalSearch, searchCaseSensitive, searchQuery, searchRegex]);

  const handleClear = useCallback(() => {
    cancelPendingWritesRef.current?.();
    searchRef.current?.clear();
    setSearchMatches(EMPTY_SEARCH_MATCHES);
    terminalRef.current?.clear();
    clearBuffer();
  }, [clearBuffer]);

  useEffect(() => {
    if (!terminalVisible || !containerRef.current) return;
    const container = containerRef.current;
    const initialAppearance = resolveProjectTerminalAppearance(useSettingsStore.getState());
    const terminal = new XtermTerminal({
      allowProposedApi: true,
      convertEol: false,
      cursorBlink: true,
      cursorStyle: 'bar',
      fontFamily: initialAppearance.fontFamily,
      fontSize: initialAppearance.fontSize,
      lineHeight: 1.25,
      minimumContrastRatio: 4.5,
      scrollback: 5_000,
      theme: initialAppearance.xtermTheme,
    });
    appliedAppearanceRef.current = initialAppearance;
    const fitAddon = new FitAddon();
    terminal.loadAddon(fitAddon);
    loadProjectTerminalAddons(terminal);
    terminal.open(container);
    const search = attachProjectTerminalSearch(
      terminal,
      event => {
        setSearchMatches({ resultIndex: event.resultIndex, resultCount: event.resultCount });
      },
      { decorations: initialAppearance.searchDecorations }
    );
    searchRef.current = search;
    const webgl = attachProjectTerminalWebgl(terminal, {
      onFallback: () => {
        container.dataset.renderer = 'dom';
      },
    });
    webglRef.current = webgl;
    container.dataset.renderer = webgl.active ? 'webgl' : 'dom';
    registerE2eProjectTerminalReader(() => {
      const active = terminal.buffer?.active;
      if (!active) return '';
      const lines: string[] = [];
      for (let i = 0; i < active.length; i += 1) {
        const line = active.getLine(i);
        if (line) lines.push(line.translateToString(true));
      }
      return lines.join('\n');
    });
    terminalRef.current = terminal;
    mountedSessionRef.current = useProjectTerminalStore.getState().sessionId;
    // Allow Shift+Escape to leave the terminal for keyboard users, Cmd/Ctrl+F to open scrollback search,
    // and core app shortcuts to bubble. Keep plain Ctrl+P inside the PTY for readline on non-macOS.
    const platformIsMac = window.lingua?.platform === 'darwin';
    terminal.attachCustomKeyEventHandler?.(event => {
      if (event.type !== 'keydown') return true;
      if (event.key === 'Escape' && event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey) {
        event.preventDefault();
        // The panel, not its first button: that is Stop while the shell runs, one Enter from killing it.
        panelRef.current?.focus();
        return false;
      }
      const lower = event.key.toLowerCase();
      if (platformIsMac) {
        if (event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey && lower === 'f') {
          event.preventDefault();
          event.stopPropagation();
          openSearchRef.current();
          return false;
        }
        if (
          event.metaKey &&
          !event.ctrlKey &&
          !event.altKey &&
          (lower === 'p' || lower === ',' || (lower === 'f' && event.shiftKey))
        ) {
          return false;
        }
      } else if (event.ctrlKey && !event.metaKey && !event.altKey) {
        if (!event.shiftKey && lower === 'f') {
          // Leave Ctrl+F for full-screen TUIs (vim, less) on non-macOS; header Search button still opens search.
          if (terminal.buffer?.active?.type === 'alternate') return true;
          event.preventDefault();
          event.stopPropagation();
          openSearchRef.current();
          return false;
        }
        if ((lower === 'p' && event.shiftKey) || (lower === 'f' && event.shiftKey) || lower === ',') {
          return false;
        }
      }
      return true;
    });

    // Coalesce high-frequency PTY chunks into one xterm.write() per painted frame
    // and acknowledge processed characters so main-process flow control can resume.
    let pendingWrites: string[] = [];
    let pendingChars = 0;
    // Written but not yet parsed; xterm drops these callbacks when it is disposed.
    let inFlightChars = 0;
    let disposed = false;
    let writeFrameId: number | null = null;
    const cancelPendingWrites = () => {
      if (writeFrameId !== null) {
        cancelAnimationFrame(writeFrameId);
        writeFrameId = null;
      }
      if (pendingWrites.length > 0) {
        let droppedChars = 0;
        for (const chunk of pendingWrites) droppedChars += chunk.length;
        pendingWrites = [];
        if (droppedChars > 0) ack(droppedChars);
      }
      pendingChars = 0;
    };
    const flushWrites = () => {
      writeFrameId = null;
      if (pendingWrites.length === 0) return;
      const batch = pendingWrites.length === 1 ? pendingWrites[0]! : pendingWrites.join('');
      pendingWrites = [];
      pendingChars = 0;
      const batchLength = batch.length;
      inFlightChars += batchLength;
      terminal.write(batch, () => {
        if (disposed) return;
        inFlightChars -= batchLength;
        ack(batchLength);
      });
    };
    const enqueueWrite = (data: string) => {
      pendingWrites.push(data);
      pendingChars += data.length;
      if (pendingChars >= MAX_PENDING_WRITE_CHARS) {
        if (writeFrameId !== null) cancelAnimationFrame(writeFrameId);
        flushWrites();
        return;
      }
      if (writeFrameId === null) {
        writeFrameId = requestAnimationFrame(flushWrites);
      }
    };
    cancelPendingWritesRef.current = cancelPendingWrites;

    // Replayed output was acknowledged when it first arrived.
    const snapshot = projectTerminalStream.readSnapshot();
    if (snapshot) terminal.write(snapshot);
    const unsubscribeStream = projectTerminalStream.subscribe(enqueueWrite, cancelPendingWrites);

    const input = terminal.onData(data => {
      if (useProjectTerminalStore.getState().status === 'running') write(data);
    });

    const fit = () => {
      if (
        !visibleRef.current ||
        !container.isConnected ||
        container.clientWidth === 0 ||
        container.clientHeight === 0
      ) {
        return;
      }
      try {
        // A terminal opened while hidden has no cell size until xterm measures it on reveal.
        if (!fitAddon.proposeDimensions()) return;
        fitAddon.fit();
        resize(terminal.cols, terminal.rows);
      } catch {
        // The drawer can be between layout frames while it is resized.
      }
    };
    let resizeFrameId: number | null = null;
    const scheduleFit = () => {
      if (resizeFrameId !== null) cancelAnimationFrame(resizeFrameId);
      resizeFrameId = requestAnimationFrame(() => {
        resizeFrameId = null;
        fit();
      });
    };
    scheduleFitRef.current = scheduleFit;

    const observer = new ResizeObserver(scheduleFit);
    observer.observe(container);
    resizeFrameId = requestAnimationFrame(() => {
      resizeFrameId = null;
      fit();
      if (autoFocusRef.current && visibleRef.current && !searchOpenRef.current) terminal.focus();
    });
    let fontSyncCancelled = false;
    if (typeof document !== 'undefined' && document.fonts && document.fonts.status !== 'loaded') {
      const targetFamily = initialAppearance.fontFamily;
      const fontLoads =
        typeof document.fonts.load === 'function'
          ? [
              document.fonts.load(`${initialAppearance.fontSize}px ${targetFamily}`),
              document.fonts.load(`bold ${initialAppearance.fontSize}px ${targetFamily}`),
            ]
          : [];
      void Promise.allSettled([...fontLoads, document.fonts.ready]).then(() => {
        if (
          fontSyncCancelled ||
          disposed ||
          appliedAppearanceRef.current?.fontFamily !== targetFamily
        ) {
          return;
        }
        // Toggle fontFamily so xterm re-measures character cell metrics once the webfont settles.
        terminal.options.fontFamily = 'monospace';
        terminal.options.fontFamily = targetFamily;
        webgl.clearTextureAtlas();
        scheduleFit();
      });
    }
    return () => {
      fontSyncCancelled = true;
      if (resizeFrameId !== null) cancelAnimationFrame(resizeFrameId);
      scheduleFitRef.current = null;
      cancelPendingWrites();
      cancelPendingWritesRef.current = null;
      disposed = true;
      if (inFlightChars > 0) ack(inFlightChars);
      unsubscribeStream();
      observer.disconnect();
      input.dispose();
      registerE2eProjectTerminalReader(null);
      delete container.dataset.renderer;
      searchOpenRef.current = false;
      setSearchOpen(false);
      setSearchMatches(EMPTY_SEARCH_MATCHES);
      search.dispose();
      searchRef.current = null;
      webgl.dispose();
      webglRef.current = null;
      appliedAppearanceRef.current = null;
      fitAddon.dispose();
      terminal.dispose();
      terminalRef.current = null;
      mountedSessionRef.current = null;
    };
  }, [ack, resize, terminalVisible, write]);

  // Apply Lingua theme and typography changes live without restarting the PTY.
  useEffect(() => {
    const terminal = terminalRef.current;
    const previous = appliedAppearanceRef.current;
    if (!terminal || !previous) return;
    const themeChanged = previous.id !== appearance.id;
    const decorationsChanged = previous.searchDecorations !== appearance.searchDecorations;
    const fontFamilyChanged = previous.fontFamily !== appearance.fontFamily;
    const fontSizeChanged = previous.fontSize !== appearance.fontSize;
    if (!themeChanged && !fontFamilyChanged && !fontSizeChanged) return;

    if (themeChanged) {
      terminal.options.theme = appearance.xtermTheme;
    }
    if (decorationsChanged) {
      searchRef.current?.setDecorations(appearance.searchDecorations);
      if (searchOpenRef.current && searchQueryRef.current) {
        runTerminalSearch(
          'next',
          searchQueryRef.current,
          searchCaseSensitiveRef.current,
          searchRegexRef.current,
          true
        );
      }
    }
    if (fontFamilyChanged) terminal.options.fontFamily = appearance.fontFamily;
    if (fontSizeChanged) terminal.options.fontSize = appearance.fontSize;

    appliedAppearanceRef.current = appearance;
    webglRef.current?.clearTextureAtlas();
    if (!fontFamilyChanged && !fontSizeChanged) return;

    scheduleFitRef.current?.();
    if (!fontFamilyChanged || typeof document === 'undefined' || !document.fonts) return;

    let cancelled = false;
    const targetFamily = appearance.fontFamily;
    const fontLoads =
      typeof document.fonts.load === 'function'
        ? [
            document.fonts.load(`${appearance.fontSize}px ${targetFamily}`),
            document.fonts.load(`bold ${appearance.fontSize}px ${targetFamily}`),
          ]
        : [];
    void Promise.allSettled([...fontLoads, document.fonts.ready]).then(() => {
      if (
        cancelled ||
        terminalRef.current !== terminal ||
        appliedAppearanceRef.current?.fontFamily !== targetFamily
      ) {
        return;
      }
      terminal.options.fontFamily = 'monospace';
      terminal.options.fontFamily = targetFamily;
      webglRef.current?.clearTextureAtlas();
      scheduleFitRef.current?.();
    });
    return () => {
      cancelled = true;
    };
  }, [appearance, runTerminalSearch]);

  // If a new session replaces a running/exited one without passing through starting, reset scrollback.
  useEffect(() => {
    if (!sessionId || !terminalRef.current) return;
    if (mountedSessionRef.current !== null && mountedSessionRef.current !== sessionId) {
      cancelPendingWritesRef.current?.();
      searchRef.current?.clear();
      setSearchMatches(EMPTY_SEARCH_MATCHES);
      terminalRef.current.reset?.();
    }
    mountedSessionRef.current = sessionId;
  }, [sessionId]);

  useEffect(() => {
    visibleRef.current = visible;
    if (!visible) return;
    scheduleFitRef.current?.();
    if (!autoFocusRef.current) return;
    if (searchOpenRef.current) setSearchFocusTick(tick => tick + 1);
    else terminalRef.current?.focus();
  }, [visible]);

  useEffect(() => {
    autoFocusRef.current = autoFocus;
    if (!autoFocus || !visibleRef.current) return;
    if (searchOpenRef.current) setSearchFocusTick(tick => tick + 1);
    else terminalRef.current?.focus();
  }, [autoFocus]);

  if (status === 'idle' || status === 'unavailable' || status === 'error') {
    return (
      <div
        ref={emptyHostRef}
        data-testid="project-terminal-empty"
        className="flex h-full min-h-0 items-center justify-center overflow-auto p-5"
      >
        <div className="surface-panel w-full max-w-2xl p-5">
          <div className="flex items-start gap-4">
            <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-primary/30 bg-primary/10 text-primary">
              <ShieldCheck size={18} aria-hidden="true" />
            </div>
            <div className="min-w-0 flex-1">
              <p className="text-eyebrow font-bold uppercase tracking-[0.14em] text-primary">
                {t('projectTerminal.eyebrow')}
              </p>
              <h3 className="mt-1 font-display text-h3 font-semibold text-foreground">
                {t('projectTerminal.title', { project: binding.projectName })}
              </h3>
              <p className="mt-2 max-w-xl text-body leading-6 text-muted">
                {t('projectTerminal.description')}
              </p>
              <p className="mt-3 rounded-lg border border-warning-border/60 bg-warning-bg px-3 py-2 text-caption leading-5 text-warning-fg">
                {t('projectTerminal.trustBoundary')}
              </p>
              {status === 'unavailable' ? (
                <p className="mt-3 text-caption text-muted">
                  {t('projectTerminal.unavailable')}
                </p>
              ) : status === 'error' && error ? (
                <p role="alert" className="mt-3 text-caption text-danger">
                  {t(`projectTerminal.errors.${error}`)}
                </p>
              ) : null}
              <button
                type="button"
                onClick={handleStart}
                disabled={status === 'unavailable'}
                data-testid="project-terminal-start"
                className="button-primary mt-4 inline-flex items-center gap-2"
              >
                <Play size={12} aria-hidden="true" />
                {t('projectTerminal.start')}
              </button>
            </div>
          </div>
        </div>
      </div>
    );
  }

  return (
    <section
      ref={panelRef}
      tabIndex={-1}
      aria-label={t('projectTerminal.panelLabel')}
      data-testid="project-terminal-panel"
      data-terminal-theme={appearance.id}
      style={{ backgroundColor: appearance.background }}
      onKeyDown={event => {
        if (
          !terminalVisible ||
          event.nativeEvent.isComposing ||
          event.keyCode === 229 ||
          containerRef.current?.contains(event.target as Node)
        ) {
          return;
        }
        const lower = event.key.toLowerCase();
        const isTerminalFind = isMac
          ? event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey && lower === 'f'
          : event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey && lower === 'f';
        if (isTerminalFind) {
          event.preventDefault();
          event.stopPropagation();
          handleOpenSearch();
        }
      }}
      className="flex h-full min-h-0 flex-col focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent-fg"
    >
      <div className="flex min-h-8 shrink-0 flex-wrap items-center gap-x-2.5 bg-bg-inset px-4 text-caption">
        <h3 className="min-w-0 truncate text-eyebrow font-semibold uppercase tracking-[0.09em] text-fg-subtle">
          {t('projectTerminal.title', { project: binding.projectName })}
        </h3>
        <span
          data-testid="project-terminal-status"
          className={`shrink-0 ${status === 'running' ? 'text-success-fg' : 'text-fg-muted'}`}
        >
          {status === 'starting'
            ? t('projectTerminal.status.starting')
            : status === 'running'
              ? t('projectTerminal.status.running', { shell: shellName ?? '' })
              : t('projectTerminal.status.exited', {
                  code: exit?.exitCode ?? '—',
                })}
        </span>
        <div className="ml-auto flex shrink-0 items-center gap-0.5 text-fg-muted">
          <button
            type="button"
            onClick={handleOpenSearch}
            disabled={!terminalVisible}
            aria-expanded={searchOpen}
            aria-label={t('projectTerminal.search.open')}
            title={t('projectTerminal.search.open')}
            className="focus-ring inline-flex h-6 w-6 items-center justify-center rounded hover:bg-bg-panel-alt hover:text-fg-base disabled:opacity-50"
            data-testid="project-terminal-search-trigger"
          >
            <Search size={12} aria-hidden="true" />
          </button>
          {status === 'running' ? (
            <button
              type="button"
              onClick={() => void stop()}
              aria-label={t('projectTerminal.stop')}
              title={t('projectTerminal.stop')}
              className="focus-ring inline-flex h-6 w-6 items-center justify-center rounded hover:bg-bg-panel-alt hover:text-error-fg"
              data-testid="project-terminal-stop"
            >
              <Square size={10} aria-hidden="true" />
            </button>
          ) : null}
          <button
            type="button"
            onClick={() => void handleRestart()}
            disabled={status === 'starting'}
            className="focus-ring h-6 rounded px-1.5 hover:bg-bg-panel-alt hover:text-fg-base disabled:opacity-50"
            data-testid="project-terminal-restart"
          >
            {t('projectTerminal.restart')}
          </button>
          <button
            type="button"
            onClick={handleClear}
            className="focus-ring h-6 rounded px-1.5 hover:bg-bg-panel-alt hover:text-fg-base"
            data-testid="project-terminal-clear"
          >
            {t('projectTerminal.clear')}
          </button>
        </div>
      </div>
      <div className="relative min-h-0 flex-1 overflow-hidden">
        <div
          ref={containerRef}
          aria-keyshortcuts={isMac ? 'Shift+Escape Meta+F' : 'Shift+Escape Control+F'}
          data-testid="project-terminal-xterm"
          className="h-full w-full overflow-hidden px-2 py-1.5"
        />
        {searchOpen && terminalVisible ? (
          <TerminalSearchBar
            query={searchQuery}
            caseSensitive={searchCaseSensitive}
            regex={searchRegex}
            invalidRegex={invalidSearchRegex}
            matches={searchMatches}
            focusTick={searchFocusTick}
            isMac={isMac}
            onQueryChange={handleSearchQueryChange}
            onToggleCaseSensitive={handleToggleSearchCaseSensitive}
            onToggleRegex={handleToggleSearchRegex}
            onFindNext={handleFindNext}
            onFindPrevious={handleFindPrevious}
            onClose={handleCloseSearch}
          />
        ) : null}
      </div>
    </section>
  );
}
