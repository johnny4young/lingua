/**
 * Instant SQL: a sampled preview of the statement under the cursor,
 * or of the CTE the cursor is in, that refreshes as you type. Local only;
 * anything that writes, reads remotely or has side effects never auto-runs.
 */

import { ChevronDown, ChevronRight, RefreshCw, X } from 'lucide-react';
import { Fragment, useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import { formatNumber } from '../../i18n/formatNumber';
import '../../i18n/sqlInstantCatalog';
import { INSTANT_SAMPLE_ROWS, type InstantBlockReason } from '../../../shared/sqlCtePreview';
import { INSTANT_TIMEOUT_MS, runInstantPreview } from '../../runtime/sqlInstantPreview';
import { useSettingsStore } from '../../stores/settingsStore';
import { useUIStore } from '../../stores/uiStore';
import { cn } from '../../utils/cn';
import { StatusBadge } from '../ui/StatusBadge';
import { instantPreviewVisible, type InstantSqlChannel, type InstantSqlDraft } from './instantSqlChannel';
import { SqlInstantTable, type InstantShown } from './SqlInstantTable';

export const INSTANT_DEBOUNCE_MS = 250;

type PreviewState =
  | { kind: 'idle'; shown?: InstantShown }
  | { kind: 'running'; shown?: InstantShown }
  | { kind: 'shown'; shown: InstantShown }
  | { kind: 'error'; message: string; shown?: InstantShown }
  | { kind: 'timeout'; shown?: InstantShown }
  | { kind: 'unavailable'; shown?: InstantShown }
  | { kind: 'rejected'; sql: string; shown?: InstantShown }
  | { kind: 'blocked'; reason: InstantBlockReason; sql: string; shown?: InstantShown }
  /** DuckDB did not stop the last sample; previews wait for the next Run. */
  | { kind: 'stuck'; ran: InstantSqlDraft | null; shown?: InstantShown };

export interface SqlInstantPreviewProps {
  channel: InstantSqlChannel;
  queryId: string;
  /** A Run is in flight; the preview waits for it. */
  busy: boolean;
  /** When true, no run result exists below, so the preview fills the results area instead of capping at 45%. */
  replacesEmptyResult?: boolean;
  collapsed?: boolean;
  onCollapsedChange?: (collapsed: boolean) => void;
}

export function SqlInstantPreview({
  channel,
  queryId,
  busy,
  replacesEmptyResult = false,
  collapsed: controlledCollapsed,
  onCollapsedChange,
}: SqlInstantPreviewProps) {
  const { t, i18n } = useTranslation();
  const [state, setState] = useState<PreviewState>({ kind: 'idle' });
  const [internalCollapsed, setInternalCollapsed] = useState(false);
  const collapsed = controlledCollapsed ?? internalCollapsed;
  const setCollapsed = useCallback(
    (next: boolean) => {
      if (controlledCollapsed === undefined) setInternalCollapsed(next);
      onCollapsedChange?.(next);
    },
    [controlledCollapsed, onCollapsedChange]
  );
  const snapshot = useSyncExternalStore(channel.subscribe, channel.snapshot);
  const plan = snapshot.draft?.plan ?? null;
  const visible = instantPreviewVisible(snapshot, queryId);
  const stuck = state.kind === 'stuck' && state.ran === snapshot.ran;
  const sql = visible && !collapsed && !busy && !stuck ? plan?.sql : undefined;
  const cte = plan?.cte;

  useEffect(() => {
    if (sql === undefined) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      setState((prev) => ({ kind: 'running', ...(prev.shown ? { shown: prev.shown } : {}) }));
      void runInstantPreview(sql, controller.signal).then((result) => {
        if (!result || controller.signal.aborted) return;
        setState((prev) => {
          const kept = prev.shown ? { shown: prev.shown } : {};
          if (result.kind === 'rows') return { kind: 'shown', shown: { ...result, ...(cte ? { cte } : {}) } };
          if (result.kind === 'error') return { kind: 'error', message: result.message, ...kept };
          if (result.kind === 'blocked') return { kind: 'blocked', reason: result.reason, sql, ...kept };
          if (result.kind === 'rejected') return { kind: 'rejected', sql, ...kept };
          if (result.kind === 'timeout' && result.stuck) return { kind: 'stuck', ran: channel.snapshot().ran, ...kept };
          return { kind: result.kind, ...kept };
        });
      });
    }, INSTANT_DEBOUNCE_MS);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [sql, cte, channel]);

  const pauseOnStuck = useCallback(() => {
    setState((prev) => ({ kind: 'stuck', ran: channel.snapshot().ran, ...(prev.shown ? { shown: prev.shown } : {}) }));
  }, [channel]);

  const handleTurnOff = useCallback(() => {
    useSettingsStore.getState().setSqlWorkspaceInstantPreview(false);
    useUIStore.getState().pushStatusNotice({
      tone: 'info',
      messageKey: 'sqlWorkspace.instant.turnedOffNotice',
    });
  }, []);

  if (!visible || !plan) return null;
  // A verdict on other SQL says nothing about this one.
  const verdict = (state.kind === 'rejected' || state.kind === 'blocked') && state.sql === plan.sql ? state : undefined;
  const blocked: InstantBlockReason | 'rejected' | undefined =
    plan.blocked ?? (verdict?.kind === 'blocked' ? verdict.reason : verdict?.kind);
  const shown = blocked ? undefined : state.shown;
  const rowsLabel = shown
    ? t(shown.capped ? 'sqlWorkspace.instant.rowsCapped' : 'sqlWorkspace.instant.rows', {
        count: shown.rows.length,
        rows: formatNumber(shown.rows.length, i18n.language),
      })
    : null;

  return (
    <section
      data-testid="sql-instant-preview"
      data-collapsed={collapsed || undefined}
      aria-label={t('sqlWorkspace.instant.label')}
      className={cn(
        'flex min-h-0 flex-col border-b border-border-subtle bg-bg-panel',
        collapsed
          ? 'shrink-0'
          : replacesEmptyResult
            ? 'flex-1'
            : 'max-h-[max(45%,9.5rem)] shrink-0 has-[[data-breakdown-open]]:max-h-[max(70%,9.5rem)]'
      )}
    >
      <header className="flex flex-wrap items-center gap-x-2.5 gap-y-1.5 px-3 py-1.5">
        <button
          type="button"
          data-testid="sql-instant-collapse"
          aria-expanded={!collapsed}
          aria-label={t(collapsed ? 'sqlWorkspace.instant.expand' : 'sqlWorkspace.instant.collapse')}
          title={t(collapsed ? 'sqlWorkspace.instant.expand' : 'sqlWorkspace.instant.collapse')}
          onClick={() => setCollapsed(!collapsed)}
          className="focus-ring inline-flex h-5 w-5 shrink-0 items-center justify-center rounded text-fg-muted transition-colors hover:bg-bg-panel-alt hover:text-fg-base"
        >
          {collapsed ? <ChevronRight size={13} aria-hidden="true" /> : <ChevronDown size={13} aria-hidden="true" />}
        </button>
        {blocked ? (
          <StatusBadge tone="warning">{t(`sqlWorkspace.instant.blocked.${blocked}`)}</StatusBadge>
        ) : (
          <StatusBadge tone="success">
            {t('sqlWorkspace.instant.badge', { rows: formatNumber(INSTANT_SAMPLE_ROWS, i18n.language) })}
          </StatusBadge>
        )}
        {shown ? (
          <span className="font-mono text-eyebrow uppercase tracking-[0.14em] text-fg-subtle" data-testid="sql-instant-target">
            {shown.cte ? t('sqlWorkspace.instant.cte', { name: shown.cte }) : t('sqlWorkspace.instant.result')}
          </span>
        ) : null}
        {shown && rowsLabel ? (
          <span className="font-mono text-eyebrow tabular-nums text-fg-subtle" data-testid="sql-instant-meta">
            {t('sqlWorkspace.instant.meta', { rows: rowsLabel, ms: formatNumber(shown.durationMs, i18n.language) })}
          </span>
        ) : null}
        {!blocked && state.kind === 'running' ? (
          <span className="text-caption text-fg-subtle" aria-live="polite">
            {t('sqlWorkspace.instant.updating')}
          </span>
        ) : null}
        {plan.crumbs.length > 0 ? (
          <nav aria-label={t('sqlWorkspace.instant.crumbs')} className="ml-auto flex flex-wrap items-center gap-1.5" data-testid="sql-instant-crumbs">
            {plan.crumbs.map((crumb, index) => {
              const label = crumb.label ?? t('sqlWorkspace.instant.resultCrumb');
              return (
                <Fragment key={crumb.key || '(result)'}>
                  {index > 0 ? (
                    <span aria-hidden className="text-caption text-fg-subtle">
                      →
                    </span>
                  ) : null}
                  <button
                    type="button"
                    aria-pressed={crumb.active}
                    data-testid="sql-instant-crumb"
                    data-dependent={crumb.dependent || undefined}
                    onClick={() => channel.jumpTo(crumb.offset)}
                    {...(crumb.dependent ? { title: t('sqlWorkspace.instant.dependent', { name: plan.cte ?? '' }) } : {})}
                    className={cn(
                      'focus-ring inline-flex h-6 items-center gap-1 rounded-full border px-2.5 font-mono text-caption transition-colors',
                      crumb.active ? 'border-accent bg-accent-tint text-accent-fg' : 'border-border-default text-fg-muted hover:text-fg-base'
                    )}
                  >
                    {label}
                    {crumb.dependent ? (
                      <>
                        <RefreshCw size={10} aria-hidden />
                        <span className="sr-only">{t('sqlWorkspace.instant.dependent', { name: plan.cte ?? '' })}</span>
                      </>
                    ) : null}
                  </button>
                </Fragment>
              );
            })}
          </nav>
        ) : null}
        <button
          type="button"
          data-testid="sql-instant-turn-off"
          aria-label={t('sqlWorkspace.instant.turnOff')}
          title={t('sqlWorkspace.instant.turnOff')}
          onClick={handleTurnOff}
          className={cn(
            'focus-ring inline-flex h-5 w-5 shrink-0 items-center justify-center rounded text-fg-subtle transition-colors hover:bg-bg-panel-alt hover:text-fg-base',
            plan.crumbs.length === 0 && 'ml-auto'
          )}
        >
          <X size={13} aria-hidden="true" />
        </button>
      </header>
      {!collapsed && !blocked && (state.kind === 'error' || state.kind === 'timeout' || state.kind === 'unavailable' || stuck) ? (
        <div
          role="status"
          tabIndex={0}
          data-testid="sql-instant-error"
          className="focus-ring mx-3 mb-2 max-h-28 shrink-0 overflow-y-auto rounded-md border border-error/30 bg-error/10 px-2.5 py-1.5 font-mono text-caption leading-relaxed whitespace-pre-wrap break-words text-error-fg"
        >
          {state.kind === 'error'
            ? state.message
            : state.kind === 'unavailable'
              ? t('sqlWorkspace.instant.unavailable')
              : stuck
                ? t('sqlWorkspace.instant.stuck')
                : t('sqlWorkspace.instant.timeout', { seconds: INSTANT_TIMEOUT_MS / 1000 })}
        </div>
      ) : null}
      {!collapsed && shown ? (
        <SqlInstantTable
          shown={shown}
          dimmed={state.kind !== 'shown'}
          busy={busy || stuck || state.kind === 'running'}
          onStuck={pauseOnStuck}
        />
      ) : null}
    </section>
  );
}
