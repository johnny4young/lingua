/**
 * Grid filters, sort and column layout over the loaded rows, plus the SQL
 * that does the same in the result's engine dialect, shown under the grid with Apply to query.
 */

import type { SqlEngineKind } from '../../../shared/sqlConnections';
import { sqlDialect, type SqlDialect } from '../../../shared/sqlDialect';
import { splitSqlStatements } from '../../../shared/sqlStatements';
import {
  caseInsensitiveRepeatedColumnNames,
  columnKey,
  readRowCell,
  type SqlColumnMetadata,
} from '../../../shared/sqlWorkspace';
import { arrowTypeToDuckDb, isNumericSqlType } from '../../../shared/sqlTypeNames';
import { compareNumbers, nonFiniteNumber } from './sqlNonFinite';
import type { SqlSortState } from './sqlResultGrid';

export type SqlFilterOp = '=' | '!=' | '>' | '>=' | '<' | '<=' | 'contains' | 'is-null' | 'not-null';

export const SQL_FILTER_OPS: ReadonlyArray<SqlFilterOp> = ['=', '!=', '>', '>=', '<', '<=', 'contains', 'is-null', 'not-null'];

export const opTakesValue = (op: SqlFilterOp) => op !== 'is-null' && op !== 'not-null';

export interface SqlFilterCondition {
  id: string;
  column: string;
  op: SqlFilterOp;
  value: string;
}

/** Column order and the hidden ones; columns a new result adds are appended visible. */
export interface SqlColumnLayout {
  order: ReadonlyArray<string>;
  hidden: ReadonlyArray<string>;
}

type Row = Record<string, unknown>;

function cellString(value: unknown): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') return String(value);
  try {
    return JSON.stringify(value) ?? '';
  } catch {
    return String(value);
  }
}

function asNumber(value: unknown): number | null {
  if (typeof value === 'number') return value;
  if (typeof value === 'bigint') return Number(value);
  if (typeof value === 'string' && value.trim() !== '') {
    const text = value.trim();
    const parsed = Number(text);
    return Number.isFinite(parsed) ? parsed : nonFiniteNumber(text);
  }
  return null;
}

function matches(value: unknown, condition: SqlFilterCondition, numeric: boolean): boolean {
  const isNull = value === null || value === undefined;
  if (condition.op === 'is-null') return isNull;
  if (condition.op === 'not-null') return !isNull;
  if (isNull) return false;
  if (condition.op === 'contains') {
    return cellString(value).toLowerCase().includes(condition.value.toLowerCase());
  }
  const left = numeric ? asNumber(value) : null;
  const right = numeric ? asNumber(condition.value) : null;
  const cmp =
    left !== null && right !== null
      ? compareNumbers(left, right)
      : cellString(value).localeCompare(condition.value, undefined, { numeric: true });
  switch (condition.op) {
    case '=':
      return cmp === 0;
    case '!=':
      return cmp !== 0;
    case '>':
      return cmp > 0;
    case '>=':
      return cmp >= 0;
    case '<':
      return cmp < 0;
    case '<=':
      return cmp <= 0;
  }
}

const numericColumns = (columns: ReadonlyArray<SqlColumnMetadata>) =>
  new Set(columns.filter((column) => isNumericSqlType(arrowTypeToDuckDb(column.type))).map(columnKey));

/** Rows that pass every condition on a column the result still has. */
export function applyConditions<T extends Row>(
  rows: ReadonlyArray<T>,
  conditions: ReadonlyArray<SqlFilterCondition>,
  columns: ReadonlyArray<SqlColumnMetadata>
): T[] {
  const keys = new Set(columns.map(columnKey));
  const live = conditions.filter((condition) => keys.has(condition.column));
  if (live.length === 0) return [...rows];
  const numeric = numericColumns(columns);
  return rows.filter((row) =>
    live.every((condition) => matches(readRowCell(row, condition.column), condition, numeric.has(condition.column)))
  );
}

/** The visible columns in layout order. */
export function visibleColumns(
  columns: ReadonlyArray<SqlColumnMetadata>,
  layout: SqlColumnLayout
): SqlColumnMetadata[] {
  const byKey = new Map(columns.map((column) => [columnKey(column), column]));
  const ordered = [
    ...layout.order.filter((key) => byKey.has(key)),
    ...columns.map(columnKey).filter((key) => !layout.order.includes(key)),
  ];
  return ordered.filter((key) => !layout.hidden.includes(key)).map((key) => byKey.get(key)!);
}

/**
 * Display labels anchored to full result columns: unique names stay as-is,
 * repeated names carry their 1-based original position (`id (#1)`, `id (#2)`).
 */
export function buildColumnDisplayLabels(
  columns: ReadonlyArray<SqlColumnMetadata>,
  repeated: ReadonlySet<string>
): ReadonlyMap<string, string> {
  const labels = new Map<string, string>();
  columns.forEach((column, index) => {
    labels.set(columnKey(column), repeated.has(column.name) ? `${column.name} (#${index + 1})` : column.name);
  });
  return labels;
}

/** Whether filters, sort, or visible column layout differ from the raw query output. */
export function hasActiveGridTransforms(
  conditions: ReadonlyArray<SqlFilterCondition>,
  sort: SqlSortState,
  columns: ReadonlyArray<SqlColumnMetadata>,
  layout: SqlColumnLayout
): boolean {
  const keys = new Set(columns.map(columnKey));
  const live = conditions.filter((condition) => keys.has(condition.column));
  const shown = visibleColumns(columns, layout);
  const reshaped =
    shown.length !== columns.length ||
    shown.some((column, index) => columnKey(column) !== columnKey(columns[index]!));
  const sorted = sort.column !== null && keys.has(sort.column);
  return live.length > 0 || sorted || reshaped;
}

const NUMBER_TEXT = /^-?\d+(\.\d+)?([eE][-+]?\d+)?$/;

// The typed text goes in as written: a round trip through Number() would round BIGINT values.
const sqlLiteral = (value: string, numeric: boolean, dialect: SqlDialect) =>
  numeric && NUMBER_TEXT.test(value.trim()) ? value.trim() : dialect.stringLiteral(value);

function conditionSql(condition: SqlFilterCondition, numeric: boolean, dialect: SqlDialect): string {
  const column = dialect.quoteIdentifier(condition.column);
  switch (condition.op) {
    case 'is-null':
      return `${column} IS NULL`;
    case 'not-null':
      return `${column} IS NOT NULL`;
    case 'contains':
      return dialect.contains(column, condition.value);
    default:
      return `${column} ${condition.op === '!=' ? '<>' : condition.op} ${sqlLiteral(condition.value, numeric, dialect)}`;
  }
}

/**
 * The query as a subquery with the grid's filters, sort and columns, or null
 * when the grid adds nothing to it. The free-text search has no SQL form, so
 * it is left out.
 */
export function buildGridSql(
  baseSql: string,
  conditions: ReadonlyArray<SqlFilterCondition>,
  sort: SqlSortState,
  columns: ReadonlyArray<SqlColumnMetadata>,
  layout: SqlColumnLayout,
  engine?: SqlEngineKind
): string | null {
  if (caseInsensitiveRepeatedColumnNames(columns).size > 0) return null;
  if (!hasActiveGridTransforms(conditions, sort, columns, layout)) return null;
  const dialect = sqlDialect(engine);
  const keys = new Set(columns.map(columnKey));
  const live = conditions.filter((condition) => keys.has(condition.column));
  const shown = visibleColumns(columns, layout);
  const reshaped =
    shown.length !== columns.length ||
    shown.some((column, index) => columnKey(column) !== columnKey(columns[index]!));
  const sorted = sort.column !== null && keys.has(sort.column);
  const numeric = numericColumns(columns);
  const select = reshaped ? shown.map((column) => dialect.quoteIdentifier(column.name)).join(', ') : '*';
  // Without its semicolon or a trailing comment, which would end the subquery early.
  const body = splitSqlStatements(baseSql, engine)[0]?.text ?? baseSql.trim();
  const parts = [`SELECT ${select}\nFROM (\n${body}\n) AS result`];
  if (live.length > 0) {
    parts.push(`WHERE ${live.map((condition) => conditionSql(condition, numeric.has(condition.column), dialect)).join('\n  AND ')}`);
  }
  if (sorted) parts.push(`ORDER BY ${dialect.quoteIdentifier(sort.column!)} ${sort.direction === 'asc' ? 'ASC' : 'DESC'}`);
  return parts.join('\n');
}

/** Fixed-height row window: what to mount and the spacer heights around it. */
export function fixedRowWindow(params: {
  count: number;
  rowHeight: number;
  scrollTop: number;
  viewportHeight: number;
  overscan: number;
}): { start: number; end: number; top: number; bottom: number } {
  const { count, rowHeight, scrollTop, viewportHeight, overscan } = params;
  if (count === 0) return { start: 0, end: -1, top: 0, bottom: 0 };
  // Without a measured viewport (jsdom, first paint) mount a screenful.
  const height = viewportHeight > 0 ? viewportHeight : rowHeight * 40;
  const first = Math.floor(Math.max(0, scrollTop) / rowHeight);
  const start = Math.max(0, first - overscan);
  const end = Math.min(count - 1, first + Math.ceil(height / rowHeight) + overscan);
  return { start, end, top: start * rowHeight, bottom: (count - 1 - end) * rowHeight };
}
