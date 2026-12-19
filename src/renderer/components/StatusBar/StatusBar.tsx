/**
 * Persistent 24px bottom status bar.
 *
 * A fixed-height flex strip mounted at the bottom of the app shell. It hosts
 * the project Git branch chip (A), a display-only encoding segment (B), the
 * focus-from-palette affordance (C), click-to-next-problem on the lint segment
 * (D), the toggle telemetry (E, in the store setter), the compact run-status
 * pill (F), and a per-model indent cycle (G). Fully unmounts when the
 * `showStatusBar` setting is OFF (default OFF web / ON desktop).
 *
 * Each segment is a focusable control with an `aria-label` + `data-testid`.
 * The Git segment self-hides when no posture is available; the cursor segment
 * renders a placeholder when no editor is focused. Mutations (language cycle,
 * indent cycle, next problem) drive the active editor / stores directly — the
 * bar reads, it does not own state.
 */

import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { CheckCircle2, GitBranch, Server } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { LANGUAGE_PACKS } from '../../../shared/languagePacks';
import { languageLabel } from '../../utils/languageMeta';
import { getActiveEditor } from '../../runtime/editorAccess';
import { useActiveTabFields } from '../../hooks/useActiveTab';
import { useOnlineStatus } from '../../hooks/useOnlineStatus';
import { useEditorStore } from '../../stores/editorStore';
import { useGitStore } from '../../stores/gitStore';
import { useResultStore } from '../../stores/resultStore';
import { useSettingsStore } from '../../stores/settingsStore';
import { usePresenterModeStore } from '../../stores/presenterModeStore';
import type { Language } from '../../types/language';
import { cn } from '../../utils/cn';
import { RunStatusPill } from '../Editor/RunStatusPill';
import { requestSettingsTarget } from '../Settings/pendingSettingsTab';
import { setStatusBarFocuser } from './statusBarAccess';
import { useLocalMcpStatus } from './useLocalMcpStatus';
import { useStatusBarModel } from './useStatusBarModel';

/**
 * The runnable-language cycle for the language segment. Same filter as
 * the Toolbar's new-file menu (`execution` is run/compile AND the pack ships
 * starter templates), so clicking the segment cycles through the exact set the
 * Toolbar offers, in declaration order.
 */
const CYCLEABLE_LANGUAGES: readonly Language[] = LANGUAGE_PACKS.filter(
  (pack) =>
    (pack.execution === 'run' || pack.execution === 'compile') &&
    pack.templateIds.length > 0
).map((pack) => pack.id as Language);

/** The indent cycle: spaces-2 → spaces-4 → tabs-4 → (wrap). */
interface IndentConfig {
  insertSpaces: boolean;
  tabSize: number;
}
const INDENT_SPACES_2: IndentConfig = { insertSpaces: true, tabSize: 2 };
const INDENT_CYCLE: readonly IndentConfig[] = [
  INDENT_SPACES_2,
  { insertSpaces: true, tabSize: 4 },
  { insertSpaces: false, tabSize: 4 },
];

function nextIndent(current: IndentConfig): IndentConfig {
  const index = INDENT_CYCLE.findIndex(
    (entry) =>
      entry.insertSpaces === current.insertSpaces &&
      entry.tabSize === current.tabSize
  );
  // Unknown current config (e.g. tabs-2) falls back to the start of the cycle.
  const nextIndex = index === -1 ? 0 : (index + 1) % INDENT_CYCLE.length;
  return INDENT_CYCLE[nextIndex] ?? INDENT_SPACES_2;
}

const SEGMENT_CLASS =
  'focus-ring flex h-full items-center gap-1 border-l border-border/60 px-2 text-fg-muted ' +
  'hover:text-fg-base focus-visible:text-fg-base';

function InformativeStatus({
  children,
  id,
  live = 'off',
}: {
  children: ReactNode;
  id: string;
  live?: 'off' | 'polite';
}) {
  return (
    <span
      id={id}
      role="status"
      aria-live={live}
      aria-atomic="true"
      data-testid={id}
      className="sr-only"
    >
      {children}
    </span>
  );
}

export function StatusBar({ onOpenSettings }: { onOpenSettings?: () => void } = {}) {
  const showStatusBar = useSettingsStore((state) => state.showStatusBar);
  // Presenter mode hides the status bar without touching the
  // user's showStatusBar preference.
  const presenterActive = usePresenterModeStore((state) => state.active);
  if (!showStatusBar || presenterActive) return null;
  return <StatusBarContent onOpenSettings={onOpenSettings} />;
}

function StatusBarContent({ onOpenSettings }: { onOpenSettings?: () => void }) {
  const { t } = useTranslation();
  const model = useStatusBarModel();
  const mcpState = useLocalMcpStatus();
  const posture = useGitStore((state) => state.posture);
  const activeTab = useActiveTabFields('id', 'language');
  const activeTabId = activeTab?.id ?? null;
  const activeLanguage = activeTab?.language;
  const setTabLanguage = useEditorStore((state) => state.setTabLanguage);
  const isOnline = useOnlineStatus();
  const runTermination = useResultStore((state) => state.runTermination);
  const runDeadlineAt = useResultStore((state) => state.runDeadlineAt);
  const showTimeoutCountdown = useSettingsStore((state) => state.showTimeoutCountdown);

  const firstSegmentRef = useRef<HTMLButtonElement | null>(null);
  // A render bump so the indent segment reflects the new model
  // options immediately after a click (Monaco's `updateOptions` does not fire a
  // cursor-change event the model hook would otherwise key off).
  const [, setIndentBump] = useState(0);

  // Register a focuser that moves keyboard focus to the first
  // segment button. Cleared on unmount so a stale closure never fires.
  useEffect(() => {
    setStatusBarFocuser(() => firstSegmentRef.current?.focus());
    return () => setStatusBarFocuser(null);
  }, []);

  const cycleLanguage = useCallback(() => {
    if (!activeTabId || !activeLanguage) return;
    const index = CYCLEABLE_LANGUAGES.indexOf(activeLanguage);
    const next =
      CYCLEABLE_LANGUAGES[(index + 1) % CYCLEABLE_LANGUAGES.length] ??
      CYCLEABLE_LANGUAGES[0];
    if (next) setTabLanguage(activeTabId, next);
  }, [activeTabId, activeLanguage, setTabLanguage]);

  const focusNextProblem = useCallback(() => {
    getActiveEditor()?.trigger(
      'lingua-status-bar',
      'editor.action.marker.next',
      {}
    );
  }, []);

  const cycleIndent = useCallback(() => {
    const editorModel = getActiveEditor()?.getModel();
    if (!editorModel) return;
    const options = editorModel.getOptions();
    const next = nextIndent({
      insertSpaces: options.insertSpaces,
      tabSize: options.tabSize,
    });
    editorModel.updateOptions(next);
    // Force the segment to re-read the model options on this same tick.
    setIndentBump((value) => value + 1);
  }, []);

  // Read indent live from the model so the click-driven bump
  // surfaces the new value even before the model hook re-fires.
  const liveIndent = getActiveEditor()?.getModel()?.getOptions() ?? null;
  const indent = liveIndent
    ? { insertSpaces: liveIndent.insertSpaces, tabSize: liveIndent.tabSize }
    : model.indent;

  const lintClean = model.lintErrors + model.lintWarnings === 0;
  const lintLabel = lintClean
    ? t('statusBar.lint.clean')
    : `${t('statusBar.lint.errors', { count: model.lintErrors })}, ${t('statusBar.lint.warnings', { count: model.lintWarnings })}`;

  const languageDisplay = activeLanguage ? languageLabel(activeLanguage) : '';
  const gitBranchLabel =
    posture?.branch ?? t('editor.git.tooltip.detachedHead');
  const gitTooltip = posture?.commit
    ? `${gitBranchLabel} · ${posture.commit.slice(0, 7)}`
    : gitBranchLabel;
  const runStatusValue =
    showTimeoutCountdown && runDeadlineAt !== null
      ? t('runtime.statusPill.countdown.tooltip', { label: '…' })
      : runTermination?.kind === 'timeout'
        ? t('runtime.statusPill.timeout.label')
        : runTermination?.kind === 'stopped'
          ? t('runtime.statusPill.stopped.label')
          : runTermination?.kind === 'error'
            ? t('runtime.statusPill.error.label')
            : '';
  const runStatusLabel = runStatusValue
    ? `${t('statusBar.run.tooltip')}: ${runStatusValue}`
    : t('statusBar.run.tooltip');

  return (
    <div
      data-testid="status-bar"
      className="flex h-6 shrink-0 items-stretch border-t border-border bg-bg-base text-caption"
    >
      {/* 1 — Language (click cycles the active tab's language). */}
      <button
        ref={firstSegmentRef}
        type="button"
        data-testid="status-bar-language"
        className={cn(SEGMENT_CLASS, '!border-l-0')}
        title={t('statusBar.language.tooltip', { language: languageDisplay })}
        aria-label={t('statusBar.language.tooltip', {
          language: languageDisplay,
        })}
        onClick={cycleLanguage}
        disabled={!activeTabId}
      >
        {languageDisplay}
      </button>

      {/* 2 — Lint (click jumps to the next problem). */}
      <button
        type="button"
        data-testid="status-bar-lint"
        data-lint-errors={model.lintErrors}
        data-lint-warnings={model.lintWarnings}
        className={SEGMENT_CLASS}
        title={lintLabel}
        aria-labelledby="status-bar-lint-status"
        onClick={focusNextProblem}
      >
        {lintLabel}
      </button>
      <InformativeStatus id="status-bar-lint-status" live="polite">
        {lintLabel}
      </InformativeStatus>

      {/* 3 — Cursor position. */}
      <button
        type="button"
        data-testid="status-bar-cursor"
        className={SEGMENT_CLASS}
        title={
          model.cursor
            ? t('statusBar.cursor', {
                line: model.cursor.line,
                column: model.cursor.column,
              })
            : undefined
        }
        aria-labelledby="status-bar-cursor-status"
      >
        {model.cursor
          ? t('statusBar.cursor', {
              line: model.cursor.line,
              column: model.cursor.column,
            })
          : t('statusBar.cursor', { line: '—', column: '—' })}
      </button>
      <InformativeStatus id="status-bar-cursor-status">
        {model.cursor
          ? t('statusBar.cursor', {
              line: model.cursor.line,
              column: model.cursor.column,
            })
          : t('statusBar.cursor', { line: '—', column: '—' })}
      </InformativeStatus>

      {/* 4 — Encoding: display-only but still keyboard-focusable. */}
      <button
        type="button"
        data-testid="status-bar-encoding"
        className={cn(SEGMENT_CLASS, 'cursor-default')}
        title={t('statusBar.encoding')}
        aria-labelledby="status-bar-encoding-status"
      >
        {t('statusBar.encoding')}
      </button>
      <InformativeStatus id="status-bar-encoding-status">
        {t('statusBar.encoding')}
      </InformativeStatus>

      {/* 5 — Indent: click cycles the active model's indentation. */}
      <button
        type="button"
        data-testid="status-bar-indent"
        className={SEGMENT_CLASS}
        title={
          indent
            ? indent.insertSpaces
              ? t('statusBar.indent.spaces', { width: indent.tabSize })
              : t('statusBar.indent.tabs', { width: indent.tabSize })
            : undefined
        }
        aria-label={
          indent
            ? indent.insertSpaces
              ? t('statusBar.indent.spaces', { width: indent.tabSize })
              : t('statusBar.indent.tabs', { width: indent.tabSize })
            : t('statusBar.indent.spaces', { width: '—' })
        }
        onClick={cycleIndent}
        disabled={!indent}
      >
        {indent
          ? indent.insertSpaces
            ? t('statusBar.indent.spaces', { width: indent.tabSize })
            : t('statusBar.indent.tabs', { width: indent.tabSize })
          : null}
      </button>

      {/* 6 — Git branch: self-hides when no posture is available. */}
      {posture?.available ? (
        <>
          <button
            type="button"
            data-testid="status-bar-git"
            data-git-branch={posture.branch ?? null}
            className={cn(SEGMENT_CLASS, 'cursor-default')}
            title={gitTooltip}
            aria-labelledby="status-bar-git-status"
          >
            <GitBranch size={11} aria-hidden="true" className="shrink-0 opacity-70" />
            <span className="max-w-[160px] truncate">{gitBranchLabel}</span>
          </button>
          <InformativeStatus id="status-bar-git-status">{gitTooltip}</InformativeStatus>
        </>
      ) : null}

      {/* Offline is a positive local-capability state, not an alert. */}
      {!isOnline ? (
        <>
          <button
            type="button"
            data-testid="status-bar-offline"
            className={cn(
              SEGMENT_CLASS,
              'ml-auto whitespace-nowrap border-success-border bg-success-bg text-success-fg hover:text-success-fg focus-visible:text-success-fg'
            )}
            title={t('statusBar.offline.tooltip')}
            aria-labelledby="status-bar-offline-status"
          >
            <CheckCircle2 size={11} aria-hidden="true" />
            <span>{t('statusBar.offline.label')}</span>
          </button>
          <InformativeStatus id="status-bar-offline-status" live="polite">
            {t('statusBar.offline.label')}. {t('statusBar.offline.tooltip')}
          </InformativeStatus>
        </>
      ) : null}

      {/* Local MCP status: click jumps straight to Settings › Integrations. */}
      {mcpState ? (
        <>
          <button
            type="button"
            data-testid="status-bar-mcp"
            data-mcp-calls={mcpState.toolCallCount}
            className={cn(
              SEGMENT_CLASS,
              isOnline && 'ml-auto',
              'whitespace-nowrap border-success-border bg-success-bg text-success-fg hover:text-success-fg focus-visible:text-success-fg'
            )}
            title={t('statusBar.mcp.tooltip', {
              project: mcpState.projectName,
              count: mcpState.toolCallCount,
            })}
            aria-labelledby="status-bar-mcp-status"
            onClick={() =>
              requestSettingsTarget('integrations', 'section-local-mcp', onOpenSettings)
            }
          >
            <Server size={11} aria-hidden="true" />
            <span>
              {mcpState.toolCallCount > 0
                ? t('statusBar.mcp.labelCalls', { count: mcpState.toolCallCount })
                : t('statusBar.mcp.label')}
            </span>
          </button>
          <InformativeStatus id="status-bar-mcp-status" live="polite">
            {t('statusBar.mcp.tooltip', {
              project: mcpState.projectName,
              count: mcpState.toolCallCount,
            })}
          </InformativeStatus>
        </>
      ) : null}

      {/* 7 — Run status: compact icon-only pill, pushed right. */}
      <button
        type="button"
        data-testid="status-bar-run"
        className={cn(
          'focus-ring flex h-full items-center border-l border-border/60 px-2 text-fg-muted focus-visible:text-fg-base',
          isOnline && !mcpState && 'ml-auto'
        )}
        title={t('statusBar.run.tooltip')}
        aria-labelledby="status-bar-run-status"
      >
        <RunStatusPill compact />
      </button>
      <InformativeStatus id="status-bar-run-status" live="polite">
        {runStatusLabel}
      </InformativeStatus>
    </div>
  );
}
