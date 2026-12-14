/**
 * Mode-aware action button + workflow picker for the
 * floating action pill. The main button fires the active workflow (or
 * stops a running task); the chevron opens a dropdown that switches the
 * per-tab workflow AND fires it in one click. Extracted verbatim.
 */

import { useCallback, useRef, type ReactNode } from 'react';
import { useMenuKeyboard } from '../../hooks/useMenuKeyboard';
import { useResultStore } from '../../stores/resultStore';
import {
  formatBootstrapProgress,
  useBootstrapProgressStore,
} from '../../stores/bootstrapProgressStore';
import { getInitializationMessage } from '../../hooks/runnerOutput';
import { useRunStale } from '../../hooks/useRunStale';
import { RecordRunMenuItem } from './RecordRunMenuItem';
import { useTranslation } from 'react-i18next';
import { Bug, ChevronDown, FlaskConical, Loader2, Play, Plus, Sparkles, Square } from 'lucide-react';
import type { EditorState, FileTab } from '../../types/editor';
import type { Language } from '../../types/language';
import type { WorkflowMode } from '../../../shared/workflowMode';
import type { RunOptions } from '../../hooks/useRunner';
import { Kbd } from '../ui/chrome';
import { useShortcutLabel } from '../../hooks/useShortcutLabel';
import { MonoBadge } from '../ui/primitives';
import type { ActionPillMenu, ActionPillMenuSetter } from './useFloatingActionPill';
import type { ProjectTestFileRun } from '../../stores/commandBarSlotStore';
import {
  executionDisabledTooltipKey,
  type ExecutionControlPolicy,
} from './executionControlPolicy';

interface RunGroupProps {
  openMenu: ActionPillMenu | null;
  setOpenMenu: ActionPillMenuSetter;
  currentWorkflow: WorkflowMode;
  isRunning: boolean;
  isInitializing: boolean;
  /** Live bootstrap text (static message or MB counter). */
  loadingMessage: string | null;
  runDisabled: boolean;
  runDisabledTooltip: string | undefined;
  workflowChip: { icon: ReactNode; label: string };
  handleRunClick: () => void;
  run: (options?: RunOptions) => unknown;
  workflowAvailability: ExecutionControlPolicy['actions'];
  noActiveTab: boolean;
  language: Language;
  ensureTabForLanguage: (lang: Language) => FileTab;
  setTabWorkflowMode: EditorState['setTabWorkflowMode'];
  /** Run tests in file, when the tab is a test file of the open project. */
  testFileRun?: ProjectTestFileRun | null;
}

export function FloatingActionPillRunGroup({
  openMenu,
  setOpenMenu,
  currentWorkflow,
  isRunning,
  isInitializing,
  loadingMessage,
  runDisabled,
  runDisabledTooltip,
  workflowChip,
  handleRunClick,
  run,
  workflowAvailability,
  noActiveTab,
  language,
  ensureTabForLanguage,
  setTabWorkflowMode,
  testFileRun = null,
}: RunGroupProps) {
  const { t } = useTranslation();
  const runButtonRef = useRef<HTMLButtonElement>(null);
  const menuTriggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const menuOpen = openMenu === 'run';
  const closeMenu = useCallback(() => {
    setOpenMenu(null);
    if (menuTriggerRef.current && !menuTriggerRef.current.disabled) {
      menuTriggerRef.current.focus();
    } else {
      runButtonRef.current?.focus();
    }
  }, [setOpenMenu]);
  useMenuKeyboard(menuOpen, menuRef, closeMenu);
  const { stale } = useRunStale();
  const runShortcut = useShortcutLabel('run-toggle');
  const stopShortcut = useShortcutLabel('run-stop');
  const isAutoRunning = useResultStore(state => state.isAutoRunning);
  // Live runtime-bootstrap progress, path-agnostic: the
  // store is fed by the worker whether the boot started from a manual
  // run's initialization window OR the scratchpad auto-run, so the
  // pill shows the download counter either way.
  const bootstrapProgress = useBootstrapProgressStore(state =>
    state.progress?.language === language ? state.progress : null
  );
  // Start has nothing to run, so the verb makes the scratch file instead.
  const newScratch = noActiveTab && !isRunning;
  const bootstrapLabel = bootstrapProgress && (isRunning || isInitializing || isAutoRunning)
    ? formatBootstrapProgress(
        getInitializationMessage(bootstrapProgress.language),
        bootstrapProgress
      )
    : null;

  return (
    <div
      className="action-pill-run-group relative inline-flex items-stretch"
      data-workflow={currentWorkflow}
    >
      <button
        ref={runButtonRef}
        type="button"
        onClick={() => {
          setOpenMenu(null);
          if (newScratch) ensureTabForLanguage(language);
          else handleRunClick();
        }}
        disabled={!newScratch && runDisabled}
        data-running={isRunning ? 'true' : 'false'}
        data-stale={stale && !isRunning ? 'true' : undefined}
        data-workflow={currentWorkflow}
        data-verb={newScratch ? 'new-scratch' : undefined}
        data-tour-id="run-button"
        data-testid="action-pill-run"
        aria-label={
          isRunning
            ? t('toolbar.run.stop')
            : newScratch
              ? t('actionPill.newScratch')
              : (bootstrapLabel ??
                (isInitializing && loadingMessage ? loadingMessage : workflowChip.label))
        }
        aria-keyshortcuts={(isRunning ? stopShortcut : !newScratch ? runShortcut : null) ?? undefined}
        title={newScratch ? undefined : runDisabledTooltip}
        className="action-pill-run action-pill-run-main rounded-l-none"
      >
        {isRunning ? (
          <Square size={11} fill="currentColor" aria-hidden />
        ) : newScratch ? (
          <Plus size={13} aria-hidden />
        ) : bootstrapLabel !== null || isInitializing ? (
          <Loader2 size={11} className="animate-spin" aria-hidden />
        ) : (
          <span aria-hidden>{workflowChip.icon}</span>
        )}
        <span className="max-w-[260px] truncate">
          {isRunning
            ? t('toolbar.run.stop')
            : newScratch
              ? t('actionPill.newScratch')
              : (bootstrapLabel ??
              (isInitializing && loadingMessage ? loadingMessage : workflowChip.label))}
        </span>
        {isRunning && (bootstrapLabel ?? (isInitializing ? loadingMessage : null)) ? (
          <span className="max-w-[180px] truncate text-caption opacity-80" aria-hidden>
            {bootstrapLabel ?? loadingMessage}
          </span>
        ) : null}
        {isRunning ? (
          stopShortcut ? (
            <Kbd className="action-pill-kbd" decorative={stopShortcut} />
          ) : null
        ) : !newScratch && runShortcut ? (
          <Kbd className="action-pill-kbd" decorative={runShortcut} />
        ) : null}
      </button>
      <button
        ref={menuTriggerRef}
        type="button"
        aria-haspopup="menu"
        aria-expanded={menuOpen}
        aria-label={t('actionPill.workflowMenu')}
        data-workflow={currentWorkflow}
        data-testid="action-pill-run-menu"
        className="action-pill-run action-pill-run-menu rounded-r-lg"
        disabled={isRunning}
        onClick={() => setOpenMenu(menuOpen ? null : 'run')}
      >
        <ChevronDown size={16} aria-hidden />
      </button>
      {menuOpen ? (
        <div ref={menuRef} className="dropdown-rich absolute right-0 top-[calc(100%+0.4rem)] z-50 w-[320px]" role="menu">
          {(
            [
              {
                k: 'run',
                icon: <Play size={13} />,
                label: t('actionPill.run'),
                desc: t('actionPill.workflow.run'),
                kbd: runShortcut || null,
                availability: workflowAvailability.run,
                fire: () => void run(),
              },
              {
                k: 'debug',
                icon: <Bug size={13} />,
                label: t('toolbar.debug.label'),
                desc: t('actionPill.workflow.debug'),
                kbd: null as string | null,
                availability: workflowAvailability.debug,
                fire: () => void run({ debug: true }),
              },
              {
                k: 'scratchpad',
                icon: <Sparkles size={13} />,
                label: t('workflowMode.scratchpad.label'),
                desc: t('actionPill.workflow.scratchpad'),
                kbd: null as string | null,
                availability: workflowAvailability.scratchpad,
                fire: () => undefined,
              },
            ] as const
          ).map((item) => {
            const isActive = currentWorkflow === item.k;
            const itemDisabled = isRunning || item.availability.disabled;
            const disabledTooltipKey = executionDisabledTooltipKey(
              item.k,
              item.availability.reason,
            );
            const description =
              item.availability.disabled && disabledTooltipKey
                ? t(disabledTooltipKey)
                : item.desc;
            return (
              <button
                key={item.k}
                type="button"
                role="menuitemradio"
                aria-checked={isActive}
                className="dropdown-rich-row w-full disabled:cursor-not-allowed disabled:hover:bg-transparent disabled:[&_.row-icon]:opacity-45 disabled:[&_.row-label]:opacity-50"
                data-active={isActive ? 'true' : 'false'}
                data-workflow={item.k}
                data-testid={`action-pill-workflow-option-${item.k}`}
                disabled={itemDisabled}
                title={disabledTooltipKey ? t(disabledTooltipKey) : undefined}
                onClick={() => {
                  setOpenMenu(null);
                  if (itemDisabled) return;
                  // Same fallback as the
                  // Runtime chip: create a tab in the chip's
                  // current language if there's none so the
                  // workflow picker always advances the user.
                  const target = ensureTabForLanguage(language);
                  if (target.workflowMode !== item.k) {
                    setTabWorkflowMode(target.id, item.k as WorkflowMode);
                  }
                  // Switching INTO scratchpad doesn't fire a manual
                  // run (scratchpad re-evaluates automatically as
                  // the user edits). Run / Debug fire the action so
                  // "switch + run" stays one click — but only when
                  // we already had a real tab; a freshly-created
                  // tab is empty so firing would just log "nothing
                  // to run".
                  if (item.k !== 'scratchpad' && !noActiveTab) {
                    item.fire();
                  }
                }}
              >
                <span className="row-icon self-start mt-0.5">{item.icon}</span>
                <span>
                  <span className="row-label block">{item.label}</span>
                  <span className="row-desc block">{description}</span>
                </span>
                {item.kbd ? (
                  <MonoBadge tone="accent" className={itemDisabled ? 'opacity-45' : undefined}>
                    {item.kbd}
                  </MonoBadge>
                ) : isActive ? (
                  <MonoBadge tone="accent">{t('actionPill.badgeActive')}</MonoBadge>
                ) : (
                  <span />
                )}
              </button>
            );
          })}
          {testFileRun ? (
            <button
              type="button"
              role="menuitem"
              className="dropdown-rich-row w-full disabled:cursor-not-allowed disabled:hover:bg-transparent disabled:[&_.row-label]:opacity-50"
              data-testid="action-pill-run-test-file"
              disabled={isRunning || testFileRun.disabled}
              onClick={() => {
                setOpenMenu(null);
                testFileRun.run();
              }}
            >
              <span className="row-icon self-start mt-0.5">
                <FlaskConical size={13} />
              </span>
              <span>
                <span className="row-label block">{t('actionPill.runTestsInFile')}</span>
                <span className="row-desc block">{t('actionPill.runTestsInFileDesc')}</span>
              </span>
              <span />
            </button>
          ) : null}
          <RecordRunMenuItem
            disabled={isRunning || noActiveTab || workflowAvailability.run.disabled}
            onRecord={() => {
              setOpenMenu(null);
              void run({ record: true });
            }}
          />
        </div>
      ) : null}
    </div>
  );
}
