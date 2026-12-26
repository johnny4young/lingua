import { BarChart3, LineChart, ScatterChart } from 'lucide-react';
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  buildSqlVegaLiteSpec,
  inferDefaultSqlChartConfig,
  MAX_BAR_CATEGORIES,
  toFiniteChartNumber,
  type SqlChartAggregate,
  type SqlChartColumn,
  type SqlChartConfig,
  type SqlChartMark,
} from '../../../shared/sqlChartSpec';
import { columnKey, readRowCell, repeatedColumnNames } from '../../../shared/sqlWorkspace';
import { cn } from '../../utils/cn';
import { RichValueChart } from '../Console/RichValueChart';
import { buildColumnDisplayLabels } from './sqlResultFilters';

export interface SqlChartViewProps {
  columns: ReadonlyArray<SqlChartColumn>;
  rows: ReadonlyArray<Record<string, unknown>>;
  columnLabels?: ReadonlyMap<string, string>;
  compact?: boolean;
}

const CHART_MARKS: ReadonlyArray<{
  id: SqlChartMark;
  labelKey: string;
  Icon: typeof BarChart3;
}> = [
  { id: 'bar', labelKey: 'sqlWorkspace.chart.typeBar', Icon: BarChart3 },
  { id: 'line', labelKey: 'sqlWorkspace.chart.typeLine', Icon: LineChart },
  { id: 'point', labelKey: 'sqlWorkspace.chart.typeScatter', Icon: ScatterChart },
];

const AGGREGATES: ReadonlyArray<{ id: SqlChartAggregate; labelKey: string }> = [
  { id: 'none', labelKey: 'sqlWorkspace.chart.aggNone' },
  { id: 'sum', labelKey: 'sqlWorkspace.chart.aggSum' },
  { id: 'avg', labelKey: 'sqlWorkspace.chart.aggAvg' },
  { id: 'count', labelKey: 'sqlWorkspace.chart.aggCount' },
];

export function SqlChartView({ columns, rows, columnLabels, compact = false }: SqlChartViewProps) {
  const { t } = useTranslation();
  const labels = useMemo(
    () => columnLabels ?? buildColumnDisplayLabels(columns, repeatedColumnNames(columns)),
    [columnLabels, columns]
  );
  const columnSig = useMemo(() => columns.map((c) => `${columnKey(c)}:${c.type}`).join('|'), [columns]);
  const inferred = useMemo(() => inferDefaultSqlChartConfig(columns, rows), [columns, rows]);

  const [overrideState, setOverrideState] = useState<{
    key: string;
    patch: Partial<SqlChartConfig>;
  } | null>(null);

  const numericColumns = useMemo(
    () =>
      columns.filter((col) => {
        const key = columnKey(col);
        return rows.some((row) => toFiniteChartNumber(readRowCell(row, key)) !== null);
      }),
    [columns, rows]
  );

  const activePatch = overrideState?.key === columnSig ? overrideState.patch : {};
  const updatePatch = (next: Partial<SqlChartConfig>) => {
    setOverrideState((prev) => ({
      key: columnSig,
      patch: { ...(prev?.key === columnSig ? prev.patch : {}), ...next },
    }));
  };

  const config: SqlChartConfig | null = useMemo(() => {
    if (!inferred) return null;
    const merged: SqlChartConfig = { ...inferred, ...activePatch };
    if (!columns.some((c) => columnKey(c) === merged.xColumn)) {
      merged.xColumn = inferred.xColumn;
    }
    if (merged.yColumn !== null && !columns.some((c) => columnKey(c) === merged.yColumn)) {
      merged.yColumn = inferred.yColumn;
    }
    if (merged.mark === 'point' && merged.yColumn === null && numericColumns.length > 0) {
      merged.yColumn = columnKey(numericColumns[0]!);
    }
    return merged;
  }, [inferred, activePatch, columns, numericColumns]);

  const built = useMemo(
    () =>
      config
        ? buildSqlVegaLiteSpec(columns, rows, config, { height: compact ? 185 : 225 })
        : null,
    [columns, rows, config, compact]
  );

  if (rows.length === 0 || !config) {
    return (
      <div
        data-testid="sql-chart-empty"
        className="grid min-h-[10rem] flex-1 place-items-center px-4 py-8 text-center text-body-sm text-fg-subtle"
      >
        {t('sqlWorkspace.chart.empty')}
      </div>
    );
  }

  const ySelectOptions = numericColumns.length > 0 ? numericColumns : columns;
  const ySelectValue =
    config.yColumn !== null && ySelectOptions.some((c) => columnKey(c) === config.yColumn)
      ? config.yColumn
      : (ySelectOptions[0] ? columnKey(ySelectOptions[0]) : '');

  const selectMark = (nextMark: SqlChartMark) => {
    updatePatch({
      mark: nextMark,
      ...(nextMark === 'point' && config.aggregate === 'count' && numericColumns[0]
        ? { aggregate: 'none', yColumn: columnKey(numericColumns[0]) }
        : {}),
    });
  };

  return (
    <div
      data-testid="sql-chart-view"
      className="flex min-h-0 flex-1 flex-col bg-bg-base"
    >
      <div className="flex flex-wrap items-center gap-2 border-b border-border-subtle bg-bg-panel px-3 py-1.5 text-caption">
        <div
          role="group"
          aria-label={t('sqlWorkspace.chart.typeLabel')}
          className="inline-flex items-center gap-0.5 rounded-md border border-border-subtle bg-bg-inset p-0.5"
        >
          {CHART_MARKS.map(({ id, labelKey, Icon }, idx) => {
            const selected = config.mark === id;
            return (
              <button
                key={id}
                type="button"
                tabIndex={selected ? 0 : -1}
                aria-pressed={selected}
                data-testid={`sql-chart-type-${id}`}
                onClick={() => selectMark(id)}
                onKeyDown={(event) => {
                  let nextIdx: number | null = null;
                  if (event.key === 'ArrowRight') nextIdx = (idx + 1) % CHART_MARKS.length;
                  else if (event.key === 'ArrowLeft')
                    nextIdx = (idx - 1 + CHART_MARKS.length) % CHART_MARKS.length;
                  else if (event.key === 'Home') nextIdx = 0;
                  else if (event.key === 'End') nextIdx = CHART_MARKS.length - 1;
                  if (nextIdx === null) return;
                  event.preventDefault();
                  const nextMark = CHART_MARKS[nextIdx]!.id;
                  selectMark(nextMark);
                  event.currentTarget.parentElement
                    ?.querySelector<HTMLButtonElement>(`[data-testid="sql-chart-type-${nextMark}"]`)
                    ?.focus();
                }}
                className={cn(
                  'focus-ring inline-flex h-6 items-center gap-1 rounded px-2 font-medium transition-colors',
                  selected
                    ? 'bg-bg-panel text-fg-base shadow-2xs'
                    : 'text-fg-subtle hover:text-fg-base'
                )}
              >
                <Icon size={12} aria-hidden="true" />
                {t(labelKey)}
              </button>
            );
          })}
        </div>

        <label className="inline-flex items-center gap-1.5 text-fg-muted">
          <span className="font-mono text-micro uppercase tracking-wider text-fg-subtle">
            {t('sqlWorkspace.chart.xAxis')}
          </span>
          <select
            data-testid="sql-chart-x-select"
            aria-label={t('sqlWorkspace.chart.xAxis')}
            value={config.xColumn}
            onChange={(e) => updatePatch({ xColumn: e.target.value })}
            className="focus-ring h-6 rounded border border-border-default bg-bg-inset px-1.5 font-mono text-caption text-fg-base"
          >
            {columns.map((col) => {
              const key = columnKey(col);
              return (
                <option key={key} value={key}>
                  {labels.get(key) ?? col.name}
                </option>
              );
            })}
          </select>
        </label>

        {config.mark !== 'point' ? (
          <label className="inline-flex items-center gap-1.5 text-fg-muted">
            <span className="font-mono text-micro uppercase tracking-wider text-fg-subtle">
              {t('sqlWorkspace.chart.aggLabel')}
            </span>
            <select
              data-testid="sql-chart-agg-select"
              aria-label={t('sqlWorkspace.chart.aggLabel')}
              value={config.aggregate}
              onChange={(e) => {
                const nextAgg = e.target.value as SqlChartAggregate;
                updatePatch({
                  aggregate: nextAgg,
                  ...(nextAgg !== 'count' && config.yColumn === null && numericColumns[0]
                    ? { yColumn: columnKey(numericColumns[0]) }
                    : {}),
                });
              }}
              className="focus-ring h-6 rounded border border-border-default bg-bg-inset px-1.5 font-mono text-caption text-fg-base"
            >
              {AGGREGATES.map((agg) => (
                <option
                  key={agg.id}
                  value={agg.id}
                  disabled={agg.id !== 'count' && numericColumns.length === 0}
                >
                  {t(agg.labelKey)}
                </option>
              ))}
            </select>
          </label>
        ) : null}

        {config.aggregate !== 'count' || config.mark === 'point' ? (
          <label className="inline-flex items-center gap-1.5 text-fg-muted">
            <span className="font-mono text-micro uppercase tracking-wider text-fg-subtle">
              {t('sqlWorkspace.chart.yAxis')}
            </span>
            <select
              data-testid="sql-chart-y-select"
              aria-label={t('sqlWorkspace.chart.yAxis')}
              value={ySelectValue}
              onChange={(e) => {
                const next = e.target.value;
                const exists = ySelectOptions.some((c) => columnKey(c) === next);
                updatePatch({ yColumn: exists ? next : null });
              }}
              className="focus-ring h-6 rounded border border-border-default bg-bg-inset px-1.5 font-mono text-caption text-fg-base"
            >
              {ySelectOptions.map((col) => {
                const key = columnKey(col);
                return (
                  <option key={key} value={key}>
                    {labels.get(key) ?? col.name}
                  </option>
                );
              })}
            </select>
          </label>
        ) : null}

        {built?.cappedCategories ? (
          <span
            data-testid="sql-chart-capped-note"
            className="ml-auto font-mono text-micro text-fg-subtle"
          >
            {t('sqlWorkspace.chart.topCategoriesNote', { count: MAX_BAR_CATEGORIES })}
          </span>
        ) : null}
      </div>

      {built ? (
        <div className="min-h-0 flex-1 overflow-auto p-3" data-testid="sql-chart-canvas">
          <RichValueChart payload={{ kind: 'chart', spec: built.spec }} />
        </div>
      ) : (
        <div
          data-testid="sql-chart-empty"
          className="grid min-h-[10rem] flex-1 place-items-center px-4 py-8 text-center text-body-sm text-fg-subtle"
        >
          {t('sqlWorkspace.chart.noNumericRows')}
        </div>
      )}
    </div>
  );
}
