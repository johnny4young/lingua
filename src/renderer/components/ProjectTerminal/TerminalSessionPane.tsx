import {
  useCallback,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
  type Ref,
  type RefObject,
} from 'react';
import { useTranslation } from 'react-i18next';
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
  resolveProjectTerminalAppearance,
  type ProjectTerminalAppearance,
} from './terminalTheme';
import { TerminalSearchBar, type TerminalSearchMatchState } from './TerminalSearchBar';
import { registerE2eProjectTerminalReader } from '../../testing/e2eHooks';
import {
  useProjectTerminalStore,
  type ProjectTerminalSession,
} from '../../stores/projectTerminalStore';
import { projectTerminalStream } from '../../stores/projectTerminalStream';
import { useSettingsStore } from '../../stores/settingsStore';
import { PROJECT_TERMINAL_FLOW_LOW_WATERMARK_CHARS } from '../../../shared/projectTerminal';

export interface TerminalSessionPaneHandle {
  readonly openSearch: () => void;
  readonly clear: () => void;
  readonly getHostElement: () => HTMLDivElement | null;
}

interface TerminalSessionPaneProps {
  readonly ref?: Ref<TerminalSessionPaneHandle>;
  readonly session: ProjectTerminalSession;
  readonly appearance: ProjectTerminalAppearance;
  readonly active: boolean;
  readonly visible: boolean;
  readonly autoFocus: boolean;
  readonly isMac: boolean;
  readonly panelRef: RefObject<HTMLElement | null>;
  readonly suppressFocusRef: RefObject<boolean>;
  readonly onSearchOpenChange?: (open: boolean) => void;
  readonly onRestart: () => void;
}

// rAF pauses in a hidden window, so output is handed to xterm before main would stay paused.
const MAX_PENDING_WRITE_CHARS = PROJECT_TERMINAL_FLOW_LOW_WATERMARK_CHARS;
const EMPTY_SEARCH_MATCHES: TerminalSearchMatchState = { resultIndex: -1, resultCount: 0 };

export function TerminalSessionPane({
  ref,
  session,
  appearance,
  active,
  visible,
  autoFocus,
  isMac,
  panelRef,
  suppressFocusRef,
  onSearchOpenChange,
  onRestart,
}: TerminalSessionPaneProps) {
  const { t } = useTranslation();
  const containerRef = useRef<HTMLDivElement>(null);
  const terminalRef = useRef<XtermTerminal | null>(null);
  const webglRef = useRef<ProjectTerminalWebglHandle | null>(null);
  const searchRef = useRef<ProjectTerminalSearchHandle | null>(null);
  const appliedAppearanceRef = useRef<ProjectTerminalAppearance | null>(null);
  const mountedSessionIdRef = useRef<string | null>(null);
  const paneVisible = visible && active;
  const paneAutoFocus = autoFocus && active;
  const visibleRef = useRef(paneVisible);
  const autoFocusRef = useRef(paneAutoFocus);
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

  const write = useProjectTerminalStore(state => state.write);
  const resize = useProjectTerminalStore(state => state.resize);
  const ack = useProjectTerminalStore(state => state.ack);
  const clearBuffer = useProjectTerminalStore(state => state.clearBuffer);

  const tabId = session.id;
  const nativeSessionId = session.sessionId;
  const terminalMounted = session.status === 'running' || session.status === 'exited';
  const invalidSearchRegex =
    searchRegex && searchQuery.length > 0 && !isValidTerminalRegex(searchQuery);

  const updateSearchOpen = useCallback(
    (next: boolean) => {
      searchOpenRef.current = next;
      setSearchOpen(next);
      onSearchOpenChange?.(next);
    },
    [onSearchOpenChange]
  );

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
    if (!terminalMounted) return;
    const wasOpen = searchOpenRef.current;
    updateSearchOpen(true);
    setSearchFocusTick(tick => tick + 1);
    if (!wasOpen && searchQuery) {
      runTerminalSearch('next', searchQuery, searchCaseSensitive, searchRegex, true);
    }
  }, [
    runTerminalSearch,
    searchCaseSensitive,
    searchQuery,
    searchRegex,
    terminalMounted,
    updateSearchOpen,
  ]);

  const handleCloseSearch = useCallback(() => {
    updateSearchOpen(false);
    searchRef.current?.clear();
    setSearchMatches(EMPTY_SEARCH_MATCHES);
    if (visibleRef.current) terminalRef.current?.focus();
  }, [updateSearchOpen]);

  const handleClear = useCallback(() => {
    cancelPendingWritesRef.current?.();
    searchRef.current?.clear();
    setSearchMatches(EMPTY_SEARCH_MATCHES);
    terminalRef.current?.clear();
    clearBuffer(tabId);
  }, [clearBuffer, tabId]);

  useImperativeHandle(
    ref,
    () => ({
      openSearch: handleOpenSearch,
      clear: handleClear,
      getHostElement: () => containerRef.current,
    }),
    [handleClear, handleOpenSearch]
  );

  useEffect(() => {
    openSearchRef.current = handleOpenSearch;
  }, [handleOpenSearch]);

  useEffect(() => {
    searchQueryRef.current = searchQuery;
    searchCaseSensitiveRef.current = searchCaseSensitive;
    searchRegexRef.current = searchRegex;
  }, [searchCaseSensitive, searchQuery, searchRegex]);

  useEffect(() => {
    if (!terminalMounted) {
      updateSearchOpen(false);
      setSearchMatches(EMPTY_SEARCH_MATCHES);
      searchRef.current?.clear();
    }
  }, [terminalMounted, updateSearchOpen]);

  useEffect(() => {
    if (active) onSearchOpenChange?.(searchOpenRef.current);
  }, [active, onSearchOpenChange]);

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

  useEffect(() => {
    if (!terminalMounted || !containerRef.current) return;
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
    terminalRef.current = terminal;
    mountedSessionIdRef.current = nativeSessionId;

    const platformIsMac = window.lingua?.platform === 'darwin';
    terminal.attachCustomKeyEventHandler?.(event => {
      if (event.type !== 'keydown') return true;
      if (event.key === 'Escape' && event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey) {
        event.preventDefault();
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

    let pendingWrites: string[] = [];
    let pendingChars = 0;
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
        if (droppedChars > 0) ack(droppedChars, tabId);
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
        ack(batchLength, tabId);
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

    const snapshot = projectTerminalStream.readSnapshot(tabId);
    if (snapshot) terminal.write(snapshot);
    const unsubscribeStream = projectTerminalStream.subscribe(enqueueWrite, cancelPendingWrites, tabId);

    const input = terminal.onData(data => {
      const latest = useProjectTerminalStore.getState();
      const target = latest.sessions.find(entry => entry.id === tabId);
      const isRunning = target ? target.status === 'running' : latest.status === 'running';
      if (isRunning) write(data, tabId);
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
        if (!fitAddon.proposeDimensions()) return;
        fitAddon.fit();
        resize(terminal.cols, terminal.rows, tabId);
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
      const focusTarget = document.activeElement;
      const focusInsidePanelOrBody =
        !focusTarget ||
        focusTarget === document.body ||
        Boolean(panelRef.current?.contains(focusTarget));
      if (
        autoFocusRef.current &&
        visibleRef.current &&
        !searchOpenRef.current &&
        !suppressFocusRef.current &&
        focusInsidePanelOrBody
      ) {
        terminal.focus();
      }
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
      if (inFlightChars > 0) ack(inFlightChars, tabId);
      unsubscribeStream();
      observer.disconnect();
      input.dispose();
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
      mountedSessionIdRef.current = null;
    };
  }, [ack, panelRef, resize, suppressFocusRef, tabId, terminalMounted, write]);

  // Register E2E buffer reader for whichever live session tab is currently active.
  useEffect(() => {
    if (!active || !terminalMounted || !terminalRef.current) return;
    const terminal = terminalRef.current;
    registerE2eProjectTerminalReader(() => {
      const activeBuffer = terminal.buffer?.active;
      if (!activeBuffer) return '';
      const lines: string[] = [];
      for (let i = 0; i < activeBuffer.length; i += 1) {
        const line = activeBuffer.getLine(i);
        if (line) lines.push(line.translateToString(true));
      }
      return lines.join('\n');
    });
    return () => registerE2eProjectTerminalReader(null);
  }, [active, terminalMounted]);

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

  // Reset scrollback if a new native session replaces this slot without passing through starting.
  useEffect(() => {
    if (!nativeSessionId || !terminalRef.current) return;
    if (mountedSessionIdRef.current !== null && mountedSessionIdRef.current !== nativeSessionId) {
      cancelPendingWritesRef.current?.();
      searchRef.current?.clear();
      setSearchMatches(EMPTY_SEARCH_MATCHES);
      terminalRef.current.reset?.();
    }
    mountedSessionIdRef.current = nativeSessionId;
  }, [nativeSessionId]);

  useEffect(() => {
    visibleRef.current = paneVisible;
    if (!paneVisible) return;
    scheduleFitRef.current?.();
    if (!autoFocusRef.current || suppressFocusRef.current) return;
    if (searchOpenRef.current) setSearchFocusTick(tick => tick + 1);
    else terminalRef.current?.focus();
  }, [paneVisible, suppressFocusRef]);

  useEffect(() => {
    autoFocusRef.current = paneAutoFocus;
    if (!paneAutoFocus || !visibleRef.current || suppressFocusRef.current) return;
    if (searchOpenRef.current) setSearchFocusTick(tick => tick + 1);
    else terminalRef.current?.focus();
  }, [paneAutoFocus, suppressFocusRef]);

  if (session.status === 'error') {
    return (
      <div className="flex h-full min-h-0 flex-1 flex-col items-center justify-center gap-3 p-5 text-center">
        <p role="alert" className="text-body-sm text-error-fg">
          {t(`projectTerminal.errors.${session.error ?? 'spawn-failed'}`)}
        </p>
        <button
          type="button"
          onClick={onRestart}
          className="button-primary inline-flex items-center gap-1.5"
        >
          {t('projectTerminal.restart')}
        </button>
      </div>
    );
  }

  return (
    <div className="relative h-full min-h-0 w-full flex-1 overflow-hidden">
      <div
        ref={containerRef}
        aria-keyshortcuts={isMac ? 'Shift+Escape Meta+F' : 'Shift+Escape Control+F'}
        data-testid={active ? 'project-terminal-xterm' : `project-terminal-xterm-${session.number}`}
        data-terminal-tab-id={session.id}
        className="h-full w-full overflow-hidden px-2 py-1.5"
      />
      {searchOpen && terminalMounted ? (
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
  );
}
