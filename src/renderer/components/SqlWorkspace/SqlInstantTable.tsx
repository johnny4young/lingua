/**
 * The rows of an Instant SQL sample. A computed column's header opens its
 * breakdown, and a sub-expression narrows the table to the rows behind it.
 */

import { Sigma } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { formatNumber } from '../../i18n/formatNumber';
import '../../i18n/sqlInstantCatalog';
import { breakdownSource, computedColumns } from '../../../shared/sqlExprBreakdown';
import { arrowTypeToDuckDb, isNumericSqlType } from '../../../shared/sqlTypeNames';
import { caseInsensitiveRepeatedColumnNames, columnKey, readRowCell } from '../../../shared/sqlWorkspace';
import { runInstantPreview, type InstantPreviewResult } from '../../runtime/sqlInstantPreview';
import { cn } from '../../utils/cn';
import { SqlExprBreakdown, type BreakdownSelection } from './SqlExprBreakdown';
import { renderCell } from './sqlResultFormatters';

function isFlaggedSampleValue(value: unknown, numeric: boolean): boolean {
  if (value === null || value === undefined) return true;
  if (typeof value === 'number') return !Number.isFinite(value);
  if (numeric && typeof value === 'string') {
    return value === 'Infinity' || value === '-Infinity' || value === 'NaN';
  }
  return false;
}

const RENDERED_ROWS = 100;

export type InstantShown = Extract<InstantPreviewResult, { kind: 'rows' }> & { cte?: string };

export interface SqlInstantTableProps {
  shown: InstantShown;
  dimmed: boolean;
  /** A Run or a newer sample is in flight, so nothing new starts and what runs stops. */
  busy: boolean;
  /** DuckDB did not stop a query this table started. */
  onStuck: () => void;
}

export function SqlInstantTable({ shown, dimmed, busy, onStuck }: SqlInstantTableProps) {
  const { t, i18n } = useTranslation();
  const [openColumn, setOpenColumn] = useState<string | null>(null);
  // Each stays valid only for the sample it was asked on.
  const [selection, setSelection] = useState<{ shown: InstantShown; pick: BreakdownSelection } | null>(null);
  const [narrowed, setNarrowed] = useState<{ pick: BreakdownSelection; result: InstantPreviewResult } | null>(null);

  const source = useMemo(() => breakdownSource(shown.statements, shown.cte), [shown]);
  const repeated = useMemo(() => caseInsensitiveRepeatedColumnNames(shown.columns), [shown.columns]);
  const computed = useMemo(
    () =>
      source
        ? computedColumns(source, shown.columns.map((column) => column.name)).filter(
            (entry) => !repeated.has(entry.column)
          )
        : [],
    [source, shown, repeated]
  );
  const opened = computed.find((column) => column.column === openColumn);
  const pick = opened && selection?.shown === shown ? selection.pick : null;
  const pickSql = pick?.sql;

  useEffect(() => {
    if (!pick || pickSql === undefined || busy) return;
    const controller = new AbortController();
    void runInstantPreview(pickSql, controller.signal).then((result) => {
      if (!result || controller.signal.aborted) return;
      setNarrowed({ pick, result });
      if (result.kind === 'timeout' && result.stuck) onStuck();
    });
    return () => controller.abort();
  }, [pick, pickSql, busy, onStuck]);

  const outcome = pick && narrowed?.pick === pick ? narrowed.result : null;
  const rows = pick && outcome?.kind === 'rows' ? outcome.rows : shown.rows;
  const columns = shown.columns.map((column) => {
    const key = columnKey(column);
    const type = arrowTypeToDuckDb(column.type);
    const numeric = isNumericSqlType(type);
    const isComputed = computed.some((entry) => entry.column === column.name);
    const flagged =
      isComputed && shown.rows.some((row) => isFlaggedSampleValue(readRowCell(row, key), numeric));
    return { key, name: column.name, type, numeric, computed: isComputed, flagged };
  });
  const select = (next: BreakdownSelection | null) => setSelection(next ? { shown, pick: next } : null);

  return (
    <div {...(opened ? { 'data-breakdown-open': true } : {})} className="@container flex min-h-0 min-w-0 flex-col px-3 pb-2">
      <div className="flex min-h-0 min-w-0 flex-col gap-x-4 gap-y-2 @2xl:flex-row">
        <div className={cn('min-h-0 min-w-0 flex-1 overflow-auto', dimmed && 'opacity-60')}>
          {pick ? (
            <p data-testid="sql-instant-narrowed" className="flex items-baseline gap-3 pb-1 font-mono text-caption text-fg-muted">
              <span className="min-w-0 truncate">
                {t(pick.divisor ? 'sqlWorkspace.instant.breakdown.filterZero' : 'sqlWorkspace.instant.breakdown.filter', { label: pick.label })}
              </span>
              <button type="button" data-testid="sql-instant-narrowed-clear" onClick={() => select(null)} className="focus-ring shrink-0 rounded-sm text-accent-fg hover:underline">
                {t('sqlWorkspace.instant.breakdown.clear')}
              </button>
            </p>
          ) : null}
          <table data-testid="sql-instant-table" className="w-full border-collapse font-mono text-caption">
            <thead className="sticky top-0 bg-bg-panel text-left text-fg-subtle">
              <tr>
                {columns.map((column) => (
                  <th key={column.key} scope="col" className={cn('whitespace-nowrap py-1 pr-4 font-normal', column.numeric && 'text-right')}>
                    {column.computed ? (
                      <button
                        type="button"
                        data-testid="sql-instant-column-breakdown"
                        data-flagged={column.flagged || undefined}
                        aria-expanded={openColumn === column.name}
                        aria-label={t('sqlWorkspace.instant.breakdown.open', { name: column.name })}
                        aria-description={
                          column.flagged
                            ? t('sqlWorkspace.instant.breakdown.openFlaggedHint', { name: column.name })
                            : undefined
                        }
                        title={t(
                          column.flagged
                            ? 'sqlWorkspace.instant.breakdown.openFlaggedHint'
                            : 'sqlWorkspace.instant.breakdown.openHint',
                          { name: column.name }
                        )}
                        onClick={() => {
                          setOpenColumn(openColumn === column.name ? null : column.name);
                          setSelection(null);
                        }}
                        className={cn(
                          'focus-ring inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 font-medium transition-colors',
                          openColumn === column.name
                            ? 'border-accent bg-accent-tint text-accent-fg'
                            : column.flagged
                              ? 'border-warning/50 bg-warning/10 text-warning-fg hover:border-warning hover:bg-warning/15'
                              : 'border-border-strong bg-bg-panel-alt text-fg-base hover:border-accent/60 hover:text-accent-fg'
                        )}
                      >
                        <Sigma size={10} aria-hidden="true" />
                        <span>{column.name}</span>
                      </button>
                    ) : (
                      column.name
                    )}{' '}
                    <span className="text-accent-fg">{column.type}</span>
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.slice(0, RENDERED_ROWS).map((row, index) => (
                <tr key={index} className="border-t border-border-subtle">
                  {columns.map((column) => (
                    <td key={column.key} className={cn('whitespace-nowrap py-1 pr-4 text-fg-base', column.numeric && 'text-right tabular-nums')}>
                      {renderCell(readRowCell(row, column.key))}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
          {rows.length > RENDERED_ROWS ? (
            <p className="pt-1 text-caption text-fg-subtle">
              {t('sqlWorkspace.instant.moreRows', { count: rows.length - RENDERED_ROWS, rows: formatNumber(rows.length - RENDERED_ROWS, i18n.language) })}
            </p>
          ) : null}
          {outcome && outcome.kind !== 'rows' ? (
            <p role="status" data-testid="sql-instant-narrowed-error" className="pt-1 font-mono text-caption text-error-fg">
              {outcome.kind === 'error' ? outcome.message : t('sqlWorkspace.instant.breakdown.narrowFailed')}
            </p>
          ) : null}
        </div>
        {opened && source ? (
          <SqlExprBreakdown source={source} expr={opened.expr} column={opened.column} busy={busy} selected={pick?.index ?? null} onSelect={select} onStuck={onStuck} />
        ) : null}
      </div>
    </div>
  );
}
