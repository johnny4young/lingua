import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Play, Search, ShieldCheck, Square } from 'lucide-react';
import {
  DEFAULT_TERMINAL_FONT_SIZE,
  resolveProjectTerminalAppearance,
} from './terminalTheme';
import {
  TerminalSessionPane,
  type TerminalSessionPaneHandle,
} from './TerminalSessionPane';
import {
  TerminalTabStrip,
  type TerminalTabStripHandle,
} from './TerminalTabStrip';
import {
  useProjectTerminalStore,
  type ProjectTerminalBinding,
  type ProjectTerminalSession,
} from '../../stores/projectTerminalStore';
import { DEFAULT_TERMINAL_STREAM_KEY } from '../../stores/projectTerminalStream';
import { useSettingsStore } from '../../stores/settingsStore';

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
  const idPrefix = useId();
  const emptyHostRef = useRef<HTMLDivElement>(null);
  const startButtonRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLElement>(null);
  const tabStripRef = useRef<TerminalTabStripHandle>(null);
  const suppressPaneFocusRef = useRef(false);
  const paneHandlesRef = useRef<Map<string, TerminalSessionPaneHandle>>(new Map());
  const [activeSearchOpen, setActiveSearchOpen] = useState(false);

  const isMac = window.lingua?.platform === 'darwin';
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

  const rootId = useProjectTerminalStore(state => state.rootId);
  const sessions = useProjectTerminalStore(state => state.sessions);
  const activeSessionId = useProjectTerminalStore(state => state.activeSessionId);
  const status = useProjectTerminalStore(state => state.status);
  const sessionId = useProjectTerminalStore(state => state.sessionId);
  const shellName = useProjectTerminalStore(state => state.shellName);
  const exit = useProjectTerminalStore(state => state.exit);
  const error = useProjectTerminalStore(state => state.error);
  const start = useProjectTerminalStore(state => state.start);
  const createSession = useProjectTerminalStore(state => state.createSession);
  const selectSession = useProjectTerminalStore(state => state.selectSession);
  const stop = useProjectTerminalStore(state => state.stop);
  const closeSession = useProjectTerminalStore(state => state.closeSession);
  const restartSession = useProjectTerminalStore(state => state.restartSession);
  const reset = useProjectTerminalStore(state => state.reset);

  useEffect(() => {
    if (rootId !== binding.rootId) reset(binding);
  }, [binding, reset, rootId]);

  // Support legacy single-session test fixtures that seed status/sessionId without sessions[].
  const effectiveSessions: readonly ProjectTerminalSession[] = useMemo(() => {
    if (sessions.length > 0) return sessions;
    if (status === 'starting' || status === 'running' || status === 'exited') {
      return [
        {
          id: DEFAULT_TERMINAL_STREAM_KEY,
          number: 1,
          status,
          sessionId,
          shellName,
          exit,
          error,
        },
      ];
    }
    return [];
  }, [error, exit, sessionId, sessions, shellName, status]);

  const activeSession =
    effectiveSessions.find(entry => entry.id === activeSessionId) ??
    effectiveSessions[0] ??
    null;

  const activeTerminalVisible =
    activeSession !== null &&
    (activeSession.status === 'running' || activeSession.status === 'exited');

  const measureCurrentDimensions = useCallback(() => {
    const activeHost = activeSession
      ? (paneHandlesRef.current.get(activeSession.id)?.getHostElement() ?? null)
      : null;
    const target = activeHost ?? panelRef.current ?? emptyHostRef.current;
    return estimateInitialDimensions(target, target !== activeHost, appearance.fontSize);
  }, [activeSession, appearance.fontSize]);

  const handleStart = useCallback(() => {
    const { cols, rows } = estimateInitialDimensions(emptyHostRef.current, true, appearance.fontSize);
    void start(binding, cols, rows);
  }, [appearance.fontSize, binding, start]);

  const handleSelectSession = useCallback(
    (tabId: string, viaKeyboard: boolean) => {
      suppressPaneFocusRef.current = viaKeyboard;
      selectSession(tabId);
      if (viaKeyboard) {
        requestAnimationFrame(() => {
          suppressPaneFocusRef.current = false;
        });
      }
    },
    [selectSession]
  );

  const handleCreateSession = useCallback(() => {
    suppressPaneFocusRef.current = false;
    const { cols, rows } = measureCurrentDimensions();
    void createSession(binding, cols, rows);
  }, [binding, createSession, measureCurrentDimensions]);

  const handleRestartActive = useCallback(() => {
    if (!activeSession) return;
    suppressPaneFocusRef.current = false;
    const { cols, rows } = measureCurrentDimensions();
    setActiveSearchOpen(false);
    void restartSession(activeSession.id, binding, cols, rows);
  }, [activeSession, binding, measureCurrentDimensions, restartSession]);

  const handleCloseTab = useCallback(
    (tabId: string) => {
      if (sessions.length === 0) {
        void stop().then(() => {
          reset(binding);
          requestAnimationFrame(() => startButtonRef.current?.focus());
        });
        return;
      }
      const closingFromTabStrip = tabStripRef.current?.contains(document.activeElement) ?? false;
      const index = sessions.findIndex(entry => entry.id === tabId);
      const remaining = sessions.filter(entry => entry.id !== tabId);
      const survivingId =
        remaining.length > 0
          ? remaining[Math.min(Math.max(index, 0), remaining.length - 1)]!.id
          : null;
      suppressPaneFocusRef.current = closingFromTabStrip;
      void closeSession(tabId).then(() => {
        requestAnimationFrame(() => {
          if (survivingId) {
            if (closingFromTabStrip) tabStripRef.current?.focusTab(survivingId);
            suppressPaneFocusRef.current = false;
          } else {
            suppressPaneFocusRef.current = false;
            startButtonRef.current?.focus();
          }
        });
      });
    },
    [binding, closeSession, reset, sessions, stop]
  );

  const handleOpenSearch = useCallback(() => {
    if (!activeSession || !activeTerminalVisible) return;
    paneHandlesRef.current.get(activeSession.id)?.openSearch();
  }, [activeSession, activeTerminalVisible]);

  const handleClearActive = useCallback(() => {
    if (!activeSession) return;
    paneHandlesRef.current.get(activeSession.id)?.clear();
  }, [activeSession]);

  // Single failed first-start session still shows the full trust-boundary empty screen with its error.
  const showEmptySurface =
    effectiveSessions.length === 0 ||
    (effectiveSessions.length === 1 && effectiveSessions[0]!.status === 'error');

  if (showEmptySurface) {
    const emptyError = effectiveSessions[0]?.error ?? error;
    const emptyStatus = effectiveSessions[0]?.status ?? status;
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
              {emptyStatus === 'unavailable' ? (
                <p className="mt-3 text-caption text-muted">
                  {t('projectTerminal.unavailable')}
                </p>
              ) : emptyStatus === 'error' && emptyError ? (
                <p role="alert" className="mt-3 text-caption text-danger">
                  {t(`projectTerminal.errors.${emptyError}`)}
                </p>
              ) : null}
              <button
                ref={startButtonRef}
                type="button"
                onClick={handleStart}
                disabled={emptyStatus === 'unavailable'}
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
          !activeTerminalVisible ||
          !activeSession ||
          event.nativeEvent.isComposing ||
          event.keyCode === 229
        ) {
          return;
        }
        const activeHost = paneHandlesRef.current.get(activeSession.id)?.getHostElement();
        if (activeHost?.contains(event.target as Node)) return;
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
      <div className="flex min-h-8 shrink-0 flex-wrap items-center gap-x-2.5 gap-y-1 bg-bg-inset px-3 text-caption">
        <TerminalTabStrip
          ref={tabStripRef}
          sessions={effectiveSessions}
          activeSessionId={activeSession!.id}
          canCreate={Boolean(window.lingua?.projectTerminal)}
          idPrefix={idPrefix}
          onSelect={handleSelectSession}
          onCreate={handleCreateSession}
          onClose={handleCloseTab}
        />
        <span
          role="status"
          aria-live="polite"
          data-testid="project-terminal-status"
          className={`shrink-0 ${activeSession!.status === 'running' ? 'text-success-fg' : 'text-fg-muted'}`}
        >
          {activeSession!.status === 'starting'
            ? t('projectTerminal.status.starting')
            : activeSession!.status === 'running'
              ? t('projectTerminal.status.running', { shell: activeSession!.shellName ?? '' })
              : activeSession!.status === 'error'
                ? t(`projectTerminal.errors.${activeSession!.error ?? 'spawn-failed'}`)
                : t('projectTerminal.status.exited', {
                    code: activeSession!.exit?.exitCode ?? '—',
                  })}
        </span>
        <div className="ml-auto flex shrink-0 items-center gap-0.5 text-fg-muted">
          <button
            type="button"
            onClick={handleOpenSearch}
            disabled={!activeTerminalVisible}
            aria-expanded={activeSearchOpen}
            aria-label={t('projectTerminal.search.open')}
            title={t('projectTerminal.search.open')}
            className="focus-ring inline-flex h-6 w-6 items-center justify-center rounded hover:bg-bg-panel-alt hover:text-fg-base disabled:opacity-50"
            data-testid="project-terminal-search-trigger"
          >
            <Search size={12} aria-hidden="true" />
          </button>
          {activeSession!.status === 'running' ? (
            <button
              type="button"
              onClick={() => void stop(activeSession!.id)}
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
            onClick={handleRestartActive}
            disabled={activeSession!.status === 'starting'}
            className="focus-ring h-6 rounded px-1.5 hover:bg-bg-panel-alt hover:text-fg-base disabled:opacity-50"
            data-testid="project-terminal-restart"
          >
            {t('projectTerminal.restart')}
          </button>
          <button
            type="button"
            onClick={handleClearActive}
            disabled={!activeTerminalVisible}
            className="focus-ring h-6 rounded px-1.5 hover:bg-bg-panel-alt hover:text-fg-base disabled:opacity-50"
            data-testid="project-terminal-clear"
          >
            {t('projectTerminal.clear')}
          </button>
        </div>
      </div>
      <div className="relative flex min-h-0 flex-1 overflow-hidden">
        {effectiveSessions.map(entry => {
          const isActive = entry.id === activeSession!.id;
          return (
            <div
              key={entry.id}
              id={`${idPrefix}-panel-${entry.id}`}
              role="tabpanel"
              aria-labelledby={`${idPrefix}-tab-${entry.id}`}
              hidden={!isActive}
              className={isActive ? 'flex min-h-0 flex-1 overflow-hidden' : 'hidden'}
            >
              <TerminalSessionPane
                ref={handle => {
                  if (handle) paneHandlesRef.current.set(entry.id, handle);
                  else paneHandlesRef.current.delete(entry.id);
                }}
                session={entry}
                appearance={appearance}
                active={isActive}
                visible={visible}
                autoFocus={autoFocus}
                isMac={isMac}
                panelRef={panelRef}
                suppressFocusRef={suppressPaneFocusRef}
                onSearchOpenChange={isActive ? setActiveSearchOpen : undefined}
                onRestart={() => {
                  const { cols, rows } = measureCurrentDimensions();
                  void restartSession(entry.id, binding, cols, rows);
                }}
              />
            </div>
          );
        })}
      </div>
    </section>
  );
}
