import { Columns3 } from 'lucide-react';
import type { ComponentProps } from 'react';
import { useTranslation } from 'react-i18next';
import type { SqlResponseV1 } from '../../../shared/sqlWorkspace';
import type { SqlStatementPosition } from './SqlQueryEditor';
import { formatNumber } from '../../i18n/formatNumber';
import { cn } from '../../utils/cn';
import { ResultHeader, ResultMetaBreak, type ResultHeaderProps, type ResultHeaderTab } from '../ui/ResultHeader';
import { StatusBadge } from '../ui/StatusBadge';
import { sqlPhaseSplit } from './sqlPhaseSplit';
import { toneForSqlStatus } from './sqlStatusTone';
import { SqlRunPicker } from './SqlRunPicker';

/** The grid's controls in the header, present while the grid is on screen. */
interface SqlResultHeaderGrid {
  filterShown: boolean;
  onToggleFilter: () => void;
  railShown: boolean;
  onToggleRail: () => void;
}

export interface SqlResultHeaderProps {
  response: SqlResponseV1;
  /** Rows known so far, and whether more may follow. */
  total: { count: number; lowerBound: boolean };
  /** Rows the grid shows, when fewer than the total. */
  shownInView: number | null;
  statementPosition?: SqlStatementPosition | undefined;
  /** `compact` on a pane too short for the full header and a row of the grid. */
  density?: ResultHeaderProps['density'];
  tabs?: ReadonlyArray<ResultHeaderTab> | undefined;
  activeTab: string;
  onTabChange: (id: string) => void;
  grid?: SqlResultHeaderGrid | undefined;
  /** Present whenever the result has rows, on every view. */
  onExport?: (() => void) | undefined;
  /** The query's runs, newest first, once there is more than one to pick from. */
  runs?: ComponentProps<typeof SqlRunPicker> | undefined;
}

/** Narrower than this, the views fold into a menu so the header keeps one row. */
const SQL_HEADER_ONE_ROW_WIDTH = 640;

/** SQL, the row count, time and statement over the phase bar, the views and the grid's actions. */
export function SqlResultHeader({ response, total, shownInView, statementPosition, density, tabs, activeTab, onTabChange, grid, onExport, runs }: SqlResultHeaderProps) {
  const { t, i18n } = useTranslation();
  const num = (value: number) => formatNumber(value, i18n.language);
  const outcomeUnknownCancelled = response.outcomeUnknown === true && response.status === 'cancelled';
  const tone = outcomeUnknownCancelled ? 'warning' : toneForSqlStatus(response.status);
  const hasRows = response.status === 'success' || response.status === 'too-large';
  const statusLabel = outcomeUnknownCancelled
    ? t('sqlWorkspace.statusPill.outcomeUnknown')
    : t(`sqlWorkspace.statusPill.${response.status}`);
  const statusAttributes = { 'data-testid': 'sql-status-pill', 'data-tone': tone, 'data-status': response.status };
  const statementLabel =
    statementPosition && statementPosition.total > 1
      ? t('sqlWorkspace.response.statementOf', { n: statementPosition.index, total: statementPosition.total })
      : response.statementCount > 1
        ? t('sqlWorkspace.response.statementCount', { count: response.statementCount })
        : null;
  const phases = hasRows ? response.phases : undefined;

  return (
    <ResultHeader
      workspace="sql"
      density={density}
      numeral={
        hasRows
          ? {
              value: `${total.lowerBound ? '≥ ' : ''}${num(total.count)}`,
              unit: t('sqlWorkspace.response.rowsUnit', { count: total.count }),
              title: statusLabel,
              attributes: statusAttributes,
            }
          : undefined
      }
      status={
        hasRows ? undefined : (
          <span {...statusAttributes}>
            <StatusBadge tone={tone} dot>
              {statusLabel}
            </StatusBadge>
          </span>
        )
      }
      meta={
        hasRows
          ? [
              `${Math.max(0, Math.round(response.durationMs))} ms`,
              ...(shownInView !== null ? [t('sqlWorkspace.response.shownInView', { shown: num(shownInView) })] : []),
            ].join(' · ')
          : undefined
      }
      metaTrailing={
        statementLabel !== null || runs ? (
          <>
            {statementLabel !== null ? (
              <>
                {hasRows ? <ResultMetaBreak /> : null}
                <span data-testid="sql-result-preview-statement-count">{statementLabel}</span>
              </>
            ) : null}
            {runs ? <>{hasRows || statementLabel !== null ? <ResultMetaBreak /> : null}<SqlRunPicker {...runs} /></> : null}
          </>
        ) : undefined
      }
      phases={phases ? sqlPhaseSplit(phases, t) : undefined}
      foldViewsBelow={SQL_HEADER_ONE_ROW_WIDTH}
      tabs={tabs}
      activeTab={activeTab}
      onTabChange={onTabChange}
      actions={[
        ...(grid
          ? [
              {
                id: 'filter',
                glyph: 'filter' as const,
                label: t('sqlWorkspace.grid.filterToggle'),
                pressed: grid.filterShown,
                onClick: grid.onToggleFilter,
                testId: 'sql-result-filter-toggle',
              },
            ]
          : []),
        ...(onExport
          ? [{ id: 'export', glyph: 'export' as const, label: t('sqlWorkspace.export.open'), onClick: onExport, testId: 'sql-result-preview-export' }]
          : []),
      ]}
      trailing={
        grid ? (folded: boolean) => (
          <button
            type="button"
            aria-pressed={grid.railShown}
            onClick={grid.onToggleRail}
            data-testid="sql-column-rail-toggle"
            title={t('sqlWorkspace.rail.toggle')}
            className={cn(
              'focus-ring inline-flex h-7 items-center gap-1 rounded-md px-1.5 text-caption transition-colors',
              grid.railShown ? 'bg-bg-panel-alt text-fg-base' : 'text-fg-muted hover:text-fg-base'
            )}
          >
            <Columns3 size={12} aria-hidden="true" />
            <span className={folded ? 'sr-only' : undefined}>{t('sqlWorkspace.rail.label')}</span>
          </button>
        ) : undefined
      }
    />
  );
}
