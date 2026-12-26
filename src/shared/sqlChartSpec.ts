import type { RichOutputTable } from './richOutput';
import type { ScopeValue } from './scopeSnapshot';
import { assignColumnKeys, columnKey, readRowCell, rowFromValues } from './sqlWorkspace';

export interface SqlChartColumn {
  readonly name: string;
  readonly type: string;
  readonly key?: string;
}

export type SqlChartMark = 'bar' | 'line' | 'point';
export type SqlChartAggregate = 'none' | 'sum' | 'avg' | 'count';

export interface SqlChartConfig {
  mark: SqlChartMark;
  xColumn: string;
  yColumn: string | null;
  aggregate: SqlChartAggregate;
}

type ColumnKind = 'numeric' | 'temporal' | 'categorical';

const MAX_CHART_POINTS = 500;
export const MAX_BAR_CATEGORIES = 40;

const NUMERIC_TYPE_RE = /\b(?:int|bigint|smallint|tinyint|hugeint|ubigint|uint|usmallint|utinyint|float|double|real|decimal|numeric|number)\b/iu;
const TEMPORAL_TYPE_RE = /\b(?:date|time|timestamp|timestamptz|datetime)\b/iu;
const NUMERIC_STRING_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/iu;
const ISO_TEMPORAL_RE = /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}|\b)/u;

export function toFiniteChartNumber(value: unknown): number | null {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value === 'bigint') {
    const num = Number(value);
    return Number.isFinite(num) ? num : null;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!NUMERIC_STRING_RE.test(trimmed)) return null;
    const num = Number(trimmed);
    return Number.isFinite(num) ? num : null;
  }
  return null;
}

function classifyColumn(
  column: SqlChartColumn,
  rows: ReadonlyArray<Record<string, unknown>>
): ColumnKind {
  const type = column.type ?? '';
  if (TEMPORAL_TYPE_RE.test(type)) return 'temporal';
  if (NUMERIC_TYPE_RE.test(type)) return 'numeric';

  let sampleCount = 0;
  let numericHits = 0;
  let temporalHits = 0;
  const colKey = columnKey(column);
  for (const row of rows) {
    const raw = readRowCell(row, colKey);
    if (raw === null || raw === undefined || raw === '') continue;
    sampleCount += 1;
    if (
      raw instanceof Date ||
      (typeof raw === 'string' && ISO_TEMPORAL_RE.test(raw.trim()))
    ) {
      temporalHits += 1;
    } else if (toFiniteChartNumber(raw) !== null) {
      numericHits += 1;
    }
    if (sampleCount >= 32) break;
  }
  if (sampleCount > 0 && temporalHits === sampleCount) return 'temporal';
  if (sampleCount > 0 && numericHits === sampleCount) return 'numeric';
  return 'categorical';
}

function hasDuplicateNonNullKeys(
  rows: ReadonlyArray<Record<string, unknown>>,
  columnName: string
): boolean {
  const seen = new Set<string>();
  for (const row of rows) {
    const val = readRowCell(row, columnName);
    if (val === null || val === undefined) continue;
    const key = String(val);
    if (seen.has(key)) return true;
    seen.add(key);
  }
  return false;
}

function unwrapScopeValue(cell: ScopeValue): unknown {
  if (cell.kind !== 'primitive') {
    if (cell.kind === 'error') return cell.message;
    if (cell.kind === 'function') return `[Function ${cell.name}]`;
    return `[${cell.kind}]`;
  }
  switch (cell.type) {
    case 'null':
    case 'undefined':
      return null;
    case 'number':
      return toFiniteChartNumber(cell.repr);
    case 'bigint':
      return toFiniteChartNumber(cell.repr.replace(/n$/u, ''));
    case 'boolean':
      return cell.repr === 'true';
    case 'string': {
      try {
        const parsed: unknown = JSON.parse(cell.repr);
        if (typeof parsed === 'string') return parsed;
      } catch {
        // Unquoted string repr
      }
      return cell.repr;
    }
    default:
      return cell.repr;
  }
}

/**
 * Convert a Notebook `RichOutputTable` into SQL columns + row records so SQL Workspace
 * and Notebook SQL cells share the exact same Vega-Lite chart spec builder.
 */
export function sqlChartInputFromRichTable(table: RichOutputTable): {
  columns: SqlChartColumn[];
  rows: Array<Record<string, unknown>>;
} {
  const columns: SqlChartColumn[] = assignColumnKeys(table.columns.map((name) => ({ name, type: '' })));
  const keys = columns.map(columnKey);
  const rows = table.rows.map((cells) =>
    rowFromValues(
      keys,
      table.columns.map((_, idx) => (cells[idx] !== undefined ? unwrapScopeValue(cells[idx]!) : null))
    )
  );
  return { columns, rows };
}

export function inferDefaultSqlChartConfig(
  columns: ReadonlyArray<SqlChartColumn>,
  rows: ReadonlyArray<Record<string, unknown>>
): SqlChartConfig | null {
  if (columns.length === 0) return null;
  const kinds = new Map<string, ColumnKind>();
  for (const col of columns) {
    kinds.set(columnKey(col), classifyColumn(col, rows));
  }

  const temporalCols = columns.filter((c) => kinds.get(columnKey(c)) === 'temporal');
  const categoricalCols = columns.filter((c) => kinds.get(columnKey(c)) === 'categorical');
  const numericCols = columns.filter((c) => kinds.get(columnKey(c)) === 'numeric');

  // Pure numeric table (>= 2 numeric columns, no categorical/temporal): scatter plot
  if (temporalCols.length === 0 && categoricalCols.length === 0 && numericCols.length >= 2) {
    return {
      mark: 'point',
      xColumn: columnKey(numericCols[0]!),
      yColumn: columnKey(numericCols[1]!),
      aggregate: 'none',
    };
  }

  const xCol = temporalCols[0] ?? categoricalCols[0] ?? columns[0]!;
  const xKey = columnKey(xCol);
  const xKind = kinds.get(xKey) ?? 'categorical';
  const yCol = numericCols.find((c) => columnKey(c) !== xKey) ?? null;

  if (yCol === null) {
    return {
      mark: 'bar',
      xColumn: xKey,
      yColumn: null,
      aggregate: 'count',
    };
  }

  const duplicates = hasDuplicateNonNullKeys(rows, xKey);
  return {
    mark: xKind === 'temporal' && rows.length >= 2 ? 'line' : 'bar',
    xColumn: xKey,
    yColumn: columnKey(yCol),
    aggregate: duplicates ? 'sum' : 'none',
  };
}

export interface BuiltSqlChartSpec {
  spec: Record<string, unknown>;
  pointCount: number;
  cappedCategories: boolean;
}

function formatXLabel(raw: unknown): string {
  if (raw === null || raw === undefined) return '(null)';
  if (raw instanceof Date) {
    return Number.isNaN(raw.getTime()) ? '(invalid date)' : raw.toISOString();
  }
  if (typeof raw === 'object') {
    try {
      return JSON.stringify(raw, (_key, val: unknown) =>
        typeof val === 'bigint' ? val.toString() : val
      );
    } catch {
      return '[object]';
    }
  }
  return String(raw);
}

/**
 * Build a clean, self-contained Vega-Lite v5 specification from SQL columns, rows,
 * and user-adjustable chart controls. Aggregates and caps data in TypeScript so
 * Vega-Lite never receives `BigInt`, `NaN`, `±Infinity`, or unbounded thousands of bars.
 */
export function buildSqlVegaLiteSpec(
  columns: ReadonlyArray<SqlChartColumn>,
  rows: ReadonlyArray<Record<string, unknown>>,
  config: SqlChartConfig,
  options?: { height?: number }
): BuiltSqlChartSpec | null {
  if (columns.length === 0 || rows.length === 0) return null;
  const xMeta = columns.find((c) => columnKey(c) === config.xColumn) ?? columns[0]!;
  const xKey = columnKey(xMeta);
  const xKind = classifyColumn(xMeta, rows);
  const effectiveAggregate: SqlChartAggregate =
    config.mark === 'point'
      ? 'none'
      : config.yColumn === null
        ? 'count'
        : config.aggregate;

  const yColKey = effectiveAggregate === 'count' ? null : config.yColumn;
  if (effectiveAggregate !== 'count' && yColKey === null) return null;
  const yMeta = yColKey !== null ? columns.find((c) => columnKey(c) === yColKey) : undefined;
  const yDisplayName = yMeta?.name ?? yColKey ?? '';

  let values: Array<{ x: string | number; y: number }> = [];
  let cappedCategories = false;

  if (effectiveAggregate === 'none') {
    const sortTemporalLine = xKind === 'temporal' && config.mark === 'line';
    for (const row of rows) {
      const yVal = toFiniteChartNumber(readRowCell(row, yColKey!));
      if (yVal === null) continue;
      const rawX = readRowCell(row, xKey);
      if (config.mark === 'point' && xKind === 'numeric') {
        const xNum = toFiniteChartNumber(rawX);
        if (xNum === null) continue;
        values.push({ x: xNum, y: yVal });
      } else {
        values.push({ x: formatXLabel(rawX), y: yVal });
      }
      if (!sortTemporalLine && values.length >= MAX_CHART_POINTS) break;
    }
    if (sortTemporalLine) {
      values.sort((a, b) => String(a.x).localeCompare(String(b.x)));
      if (values.length > MAX_CHART_POINTS) {
        values = values.slice(0, MAX_CHART_POINTS);
      }
    } else if (config.mark === 'bar' && values.length > MAX_BAR_CATEGORIES) {
      values = values.slice(0, MAX_BAR_CATEGORIES);
      cappedCategories = true;
    }
  } else {
    const buckets = new Map<string, { sum: number; count: number }>();
    for (const row of rows) {
      const key = formatXLabel(readRowCell(row, xKey));
      if (effectiveAggregate === 'count') {
        const cur = buckets.get(key) ?? { sum: 0, count: 0 };
        cur.count += 1;
        buckets.set(key, cur);
      } else {
        const yVal = toFiniteChartNumber(readRowCell(row, yColKey!));
        if (yVal === null) continue;
        const cur = buckets.get(key) ?? { sum: 0, count: 0 };
        cur.sum += yVal;
        cur.count += 1;
        buckets.set(key, cur);
      }
    }
    values = [];
    for (const [x, acc] of buckets.entries()) {
      const y =
        effectiveAggregate === 'count'
          ? acc.count
          : effectiveAggregate === 'avg'
            ? acc.sum / Math.max(1, acc.count)
            : acc.sum;
      if (Number.isFinite(y)) {
        values.push({ x, y });
      }
    }
    if (config.mark === 'bar') {
      values.sort((a, b) => b.y - a.y);
      if (values.length > MAX_BAR_CATEGORIES) {
        values = values.slice(0, MAX_BAR_CATEGORIES);
        cappedCategories = true;
      }
    } else {
      if (xKind === 'temporal') {
        values.sort((a, b) => String(a.x).localeCompare(String(b.x)));
      }
      if (values.length > MAX_CHART_POINTS) {
        values = values.slice(0, MAX_CHART_POINTS);
      }
    }
  }

  if (values.length === 0) return null;

  const yTitle =
    effectiveAggregate === 'count'
      ? 'count'
      : effectiveAggregate === 'none'
        ? yDisplayName
        : `${effectiveAggregate}(${yDisplayName})`;

  const xVegaType =
    config.mark === 'point' && xKind === 'numeric'
      ? 'quantitative'
      : xKind === 'temporal' && config.mark === 'line'
        ? 'temporal'
        : 'nominal';

  const markDef =
    config.mark === 'line'
      ? { type: 'line', point: true, color: '#22d3ee', strokeWidth: 2 }
      : config.mark === 'point'
        ? { type: 'point', filled: true, size: 64, color: '#22d3ee', opacity: 0.85 }
        : { type: 'bar', cornerRadiusEnd: 3, color: '#22d3ee' };

  const spec: Record<string, unknown> = {
    $schema: 'https://vega.github.io/schema/vega-lite/v6.json',
    width: 'container',
    height: options?.height ?? 220,
    background: 'transparent',
    data: { values },
    mark: markDef,
    encoding: {
      x: {
        field: 'x',
        type: xVegaType,
        title: xMeta.name,
        ...(config.mark === 'bar' && effectiveAggregate !== 'none' ? { sort: '-y' } : { sort: null }),
        axis: { labelAngle: xVegaType === 'nominal' && values.length > 6 ? -30 : 0, labelLimit: 120 },
      },
      y: {
        field: 'y',
        type: 'quantitative',
        title: yTitle,
      },
      tooltip: [
        { field: 'x', type: xVegaType, title: xMeta.name },
        { field: 'y', type: 'quantitative', title: yTitle },
      ],
    },
    config: {
      view: { stroke: 'transparent' },
    },
  };

  return { spec, pointCount: values.length, cappedCategories };
}
