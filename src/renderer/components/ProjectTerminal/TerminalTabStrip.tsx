import { useImperativeHandle, useRef, type Ref } from 'react';
import { useTranslation } from 'react-i18next';
import { AlertCircle, Plus, X } from 'lucide-react';
import {
  MAX_PROJECT_TERMINAL_SESSIONS,
  type ProjectTerminalSession,
} from '../../stores/projectTerminalStore';
import { cn } from '../../utils/cn';

export interface TerminalTabStripHandle {
  readonly focusTab: (tabId: string) => void;
  readonly contains: (node: Node | null) => boolean;
}

interface TerminalTabStripProps {
  readonly ref?: Ref<TerminalTabStripHandle>;
  readonly sessions: readonly ProjectTerminalSession[];
  readonly activeSessionId: string;
  readonly canCreate: boolean;
  readonly idPrefix: string;
  readonly onSelect: (tabId: string, viaKeyboard: boolean) => void;
  readonly onCreate: () => void;
  readonly onClose: (tabId: string) => void;
}

export function TerminalTabStrip({
  ref,
  sessions,
  activeSessionId,
  canCreate,
  idPrefix,
  onSelect,
  onCreate,
  onClose,
}: TerminalTabStripProps) {
  const { t } = useTranslation();
  const containerRef = useRef<HTMLDivElement>(null);
  const tabRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const atLimit = sessions.length >= MAX_PROJECT_TERMINAL_SESSIONS;
  const addLabel = atLimit
    ? t('projectTerminal.tabs.limitReached', { max: MAX_PROJECT_TERMINAL_SESSIONS })
    : t('projectTerminal.tabs.new');

  useImperativeHandle(
    ref,
    () => ({
      focusTab: tabId => {
        tabRefs.current.get(tabId)?.focus();
      },
      contains: node => Boolean(node && containerRef.current?.contains(node)),
    }),
    []
  );

  const activeSession =
    sessions.find(session => session.id === activeSessionId) ?? sessions[0] ?? null;
  const labelFor = (session: ProjectTerminalSession) =>
    `${session.shellName ?? t('projectTerminal.tabs.defaultLabel')} ${session.number}`;

  const statusTextFor = (session: ProjectTerminalSession) => {
    if (session.status === 'running') {
      return t('projectTerminal.status.running', { shell: session.shellName ?? '' });
    }
    if (session.status === 'starting') return t('projectTerminal.status.starting');
    if (session.status === 'error') {
      return t(`projectTerminal.errors.${session.error ?? 'spawn-failed'}`);
    }
    return t('projectTerminal.status.exited', { code: session.exit?.exitCode ?? '—' });
  };

  const focusAndSelectTab = (tabId: string) => {
    onSelect(tabId, true);
    tabRefs.current.get(tabId)?.focus();
  };

  return (
    <div ref={containerRef} className="flex min-w-0 items-center gap-1 overflow-x-auto py-0.5">
      <div
        role="tablist"
        aria-label={t('projectTerminal.tabs.listLabel')}
        data-testid="project-terminal-tablist"
        className="flex min-w-0 items-center gap-1"
      >
        {sessions.map((session, index) => {
          const selected = session.id === activeSessionId;
          const label = labelFor(session);
          return (
            <button
              key={session.id}
              ref={node => {
                if (node) tabRefs.current.set(session.id, node);
                else tabRefs.current.delete(session.id);
              }}
              id={`${idPrefix}-tab-${session.id}`}
              type="button"
              role="tab"
              aria-selected={selected}
              aria-controls={`${idPrefix}-panel-${session.id}`}
              tabIndex={selected ? 0 : -1}
              data-testid={`project-terminal-tab-${session.number}`}
              onClick={() => onSelect(session.id, false)}
              onAuxClick={event => {
                if (event.button === 1) {
                  event.preventDefault();
                  onClose(session.id);
                }
              }}
              onKeyDown={event => {
                if (event.key === 'Delete' || event.key === 'Backspace') {
                  event.preventDefault();
                  onClose(session.id);
                  return;
                }
                if (sessions.length <= 1) return;
                if (event.key === 'ArrowRight') {
                  event.preventDefault();
                  focusAndSelectTab(sessions[(index + 1) % sessions.length]!.id);
                } else if (event.key === 'ArrowLeft') {
                  event.preventDefault();
                  focusAndSelectTab(sessions[(index - 1 + sessions.length) % sessions.length]!.id);
                } else if (event.key === 'Home') {
                  event.preventDefault();
                  focusAndSelectTab(sessions[0]!.id);
                } else if (event.key === 'End') {
                  event.preventDefault();
                  focusAndSelectTab(sessions[sessions.length - 1]!.id);
                }
              }}
              className={cn(
                'focus-ring inline-flex h-6 shrink-0 items-center gap-1.5 rounded border px-2 text-caption transition-colors',
                selected
                  ? 'border-border-default bg-bg-panel-alt text-fg-base font-medium'
                  : 'border-transparent text-fg-muted hover:bg-bg-panel-alt/60 hover:text-fg-base'
              )}
            >
              {session.status === 'error' ? (
                <AlertCircle size={11} aria-hidden="true" className="shrink-0 text-error-fg" />
              ) : session.status === 'exited' ? (
                <span
                  className="h-1.5 w-1.5 shrink-0 rounded-full border border-fg-subtle"
                  aria-hidden="true"
                />
              ) : (
                <span
                  className={cn(
                    'h-1.5 w-1.5 shrink-0 rounded-full',
                    session.status === 'running' ? 'bg-success-fg' : 'bg-accent animate-pulse'
                  )}
                  aria-hidden="true"
                />
              )}
              <span className="max-w-28 truncate">{label}</span>
              <span className="sr-only">{`, ${statusTextFor(session)}`}</span>
            </button>
          );
        })}
      </div>
      <button
        type="button"
        onClick={onCreate}
        disabled={!canCreate || atLimit}
        aria-label={addLabel}
        title={addLabel}
        data-testid="project-terminal-new-tab"
        className="focus-ring inline-flex h-6 w-6 shrink-0 items-center justify-center rounded text-fg-muted hover:bg-bg-panel-alt hover:text-fg-base disabled:opacity-40"
      >
        <Plus size={12} aria-hidden="true" />
      </button>
      {activeSession ? (
        <button
          type="button"
          onClick={() => onClose(activeSession.id)}
          aria-label={t('projectTerminal.tabs.close', { name: labelFor(activeSession) })}
          title={t('projectTerminal.tabs.close', { name: labelFor(activeSession) })}
          data-testid="project-terminal-close-tab"
          className="focus-ring inline-flex h-6 w-6 shrink-0 items-center justify-center rounded text-fg-muted hover:bg-bg-panel-alt hover:text-fg-base"
        >
          <X size={12} aria-hidden="true" />
        </button>
      ) : null}
    </div>
  );
}
