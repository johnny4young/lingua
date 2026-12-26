/**
 * SQL workspace USABILITY upgrade — pure helpers for the result grid.
 *
 * In-memory client-side sort + filter over the preview rows. Kept
 * side-effect free so the grid interactions (sort toggle, filter box)
 * have focused unit coverage without React. The DuckDB result is the
 * source of truth; these only reorder / hide the already-fetched
 * preview rows — they never re-run a query.
 */

import { coerceSupportedLanguage } from '../../../shared/i18n/languages';
import { columnKey, readRowCell, type SqlColumnMetadata } from '../../../shared/sqlWorkspace';
import { arrowTypeToDuckDb, isNumericSqlType } from '../../../shared/sqlTypeNames';
import { nonFiniteNumber } from './sqlNonFinite';

type SqlSortDirection = 'asc' | 'desc';

export interface SqlSortState {
  /** Column name being sorted; `null` means original (insertion) order. */
  column: string | null;
  direction: SqlSortDirection;
}

/**
 * Toggle the sort state for a header click. First click on a column →
 * ascending; second click on the same column → descending; third click
 * → back to unsorted (original order). Clicking a different column
 * resets to ascending on the new column.
 */
export function nextSortState(
  current: SqlSortState,
  column: string
): SqlSortState {
  if (current.column !== column) return { column, direction: 'asc' };
  if (current.direction === 'asc') return { column, direction: 'desc' };
  return { column: null, direction: 'asc' };
}

type ComparableNumeric =
  | { kind: 'nan' }
  | { kind: 'inf'; sign: 1 | -1 }
  | { kind: 'finite'; neg: boolean; intPart: string; fracPart: string };

const CANONICAL_DECIMAL_STRING = /^(-?)(0|[1-9]\d*)(?:\.(\d+))?$/;
const SCIENTIFIC_NUMBER = /^(-?)(\d+)(?:\.(\d+))?[eE]([+-]?\d+)$/;

function normalizeFiniteParts(neg: boolean, rawInt: string, rawFrac: string): ComparableNumeric {
  const intPart = rawInt.replace(/^0+(?=\d)/, '') || '0';
  const fracPart = rawFrac.replace(/0+$/, '');
  const isZero = intPart === '0' && fracPart.length === 0;
  return { kind: 'finite', neg: isZero ? false : neg, intPart, fracPart };
}

function finiteFromNumber(value: number): ComparableNumeric {
  const text = String(value);
  const plain = CANONICAL_DECIMAL_STRING.exec(text);
  if (plain) {
    return normalizeFiniteParts(plain[1] === '-', plain[2]!, plain[3] ?? '');
  }
  const sci = SCIENTIFIC_NUMBER.exec(text);
  if (sci) {
    const neg = sci[1] === '-';
    const digits = `${sci[2]!}${sci[3] ?? ''}`;
    const fracLen = (sci[3] ?? '').length;
    const exp = Number(sci[4]!);
    const pointIndex = digits.length - fracLen + exp;
    if (pointIndex <= 0) {
      return normalizeFiniteParts(neg, '0', `${'0'.repeat(-pointIndex)}${digits}`);
    }
    if (pointIndex >= digits.length) {
      return normalizeFiniteParts(neg, `${digits}${'0'.repeat(pointIndex - digits.length)}`, '');
    }
    return normalizeFiniteParts(neg, digits.slice(0, pointIndex), digits.slice(pointIndex));
  }
  return normalizeFiniteParts(value < 0, String(Math.trunc(Math.abs(value))), '');
}

function toComparableNumeric(value: unknown): ComparableNumeric | null {
  if (typeof value === 'number') {
    if (Number.isNaN(value)) return { kind: 'nan' };
    if (!Number.isFinite(value)) return { kind: 'inf', sign: value < 0 ? -1 : 1 };
    return finiteFromNumber(value);
  }
  if (typeof value === 'bigint') {
    const neg = value < 0n;
    return normalizeFiniteParts(neg, (neg ? -value : value).toString(), '');
  }
  const nonFinite = nonFiniteNumber(value);
  if (nonFinite !== null) {
    if (Number.isNaN(nonFinite)) return { kind: 'nan' };
    return { kind: 'inf', sign: nonFinite < 0 ? -1 : 1 };
  }
  if (typeof value === 'string') {
    const match = CANONICAL_DECIMAL_STRING.exec(value);
    if (match) {
      return normalizeFiniteParts(match[1] === '-', match[2]!, match[3] ?? '');
    }
  }
  return null;
}

function compareComparableNumerics(a: ComparableNumeric, b: ComparableNumeric): number {
  if (a.kind === 'nan' || b.kind === 'nan') {
    return Number(a.kind === 'nan') - Number(b.kind === 'nan');
  }
  if (a.kind === 'inf' && b.kind === 'inf') {
    return a.sign === b.sign ? 0 : a.sign < b.sign ? -1 : 1;
  }
  if (a.kind === 'inf') return a.sign;
  if (b.kind === 'inf') return -b.sign;
  if (a.neg !== b.neg) return a.neg ? -1 : 1;
  let mag = 0;
  if (a.intPart.length !== b.intPart.length) {
    mag = a.intPart.length < b.intPart.length ? -1 : 1;
  } else if (a.intPart !== b.intPart) {
    mag = a.intPart < b.intPart ? -1 : 1;
  } else if (a.fracPart !== b.fracPart) {
    mag = a.fracPart < b.fracPart ? -1 : 1;
  }
  return mag === 0 ? 0 : a.neg ? -mag : mag;
}

interface DecoratedSortRow<T> {
  row: T;
  index: number;
  isNil: boolean;
  num: ComparableNumeric | null;
  /** The cell is a JS number or bigint, so it orders numerically whatever the column type says. */
  native: boolean;
  bool: boolean | null;
  str: string;
}

function compareNumericMode<T>(left: DecoratedSortRow<T>, right: DecoratedSortRow<T>): number {
  if (left.isNil && right.isNil) return 0;
  if (left.isNil) return 1;
  if (right.isNil) return -1;
  if (left.num !== null || right.num !== null) {
    if (left.num === null) return 1;
    if (right.num === null) return -1;
    return compareComparableNumerics(left.num, right.num);
  }
  return left.str.localeCompare(right.str, undefined, { numeric: true, sensitivity: 'base' });
}

function compareTextMode<T>(left: DecoratedSortRow<T>, right: DecoratedSortRow<T>): number {
  if (left.isNil && right.isNil) return 0;
  if (left.isNil) return 1;
  if (right.isNil) return -1;
  if (left.native && right.native && left.num !== null && right.num !== null) {
    return compareComparableNumerics(left.num, right.num);
  }
  if (left.bool !== null || right.bool !== null) {
    if (left.bool === null) return 1;
    if (right.bool === null) return -1;
    return left.bool === right.bool ? 0 : left.bool ? 1 : -1;
  }
  return left.str.localeCompare(right.str, undefined, { numeric: true, sensitivity: 'base' });
}

function stringifyForCompare(value: unknown): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'number' || typeof value === 'boolean') {
    return String(value);
  }
  try {
    return JSON.stringify(value) ?? '';
  } catch {
    return String(value);
  }
}

/**
 * Sort rows by the given column. Stable: equal cells keep their
 * original relative order. Returns a new array; the input is not
 * mutated. A `null` column returns the rows unchanged (original order).
 */
export function sortRows<T extends Record<string, unknown>>(
  rows: ReadonlyArray<T>,
  sort: SqlSortState,
  columns?: ReadonlyArray<SqlColumnMetadata>
): T[] {
  if (sort.column === null) return [...rows];
  const column = sort.column;
  const factor = sort.direction === 'asc' ? 1 : -1;
  const colMeta = columns?.find((candidate) => columnKey(candidate) === column);
  const decorated: DecoratedSortRow<T>[] = rows.map((row, index) => {
    const raw = readRowCell(row, column);
    const isNil = raw === null || raw === undefined;
    const num = isNil ? null : toComparableNumeric(raw);
    const native = typeof raw === 'number' || typeof raw === 'bigint';
    const bool = typeof raw === 'boolean' ? raw : null;
    const str = isNil ? '' : stringifyForCompare(raw);
    return { row, index, isNil, num, native, bool, str };
  });

  const numericMode =
    colMeta !== undefined
      ? isNumericSqlType(arrowTypeToDuckDb(colMeta.type))
      : (() => {
          let sawNonNil = false;
          for (const item of decorated) {
            if (item.isNil) continue;
            sawNonNil = true;
            if (item.num === null) return false;
          }
          return sawNonNil;
        })();

  const comparator = numericMode ? compareNumericMode : compareTextMode;
  return decorated
    .sort((left, right) => {
      const cmp = comparator(left, right);
      if (cmp !== 0) return cmp * factor;
      return left.index - right.index;
    })
    .map((entry) => entry.row);
}

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** A number typed as the grid shows it (`5,412.5`, `5.412,5` in es), back in the raw form the cells hold. */
function rawNumberNeedle(needle: string, language: string): string | null {
  const parts = new Intl.NumberFormat(coerceSupportedLanguage(language)).formatToParts(12345.6);
  const group = parts.find((part) => part.type === 'group')?.value ?? ',';
  const decimal = parts.find((part) => part.type === 'decimal')?.value ?? '.';
  const raw = needle.split(group).join('').replace(decimal, '.');
  return raw !== needle && /^-?\d+(\.\d*)?$/.test(raw) ? raw : null;
}

/**
 * Filter rows to those where ANY cell value contains the (lowercased)
 * needle as a substring. An empty / whitespace needle returns the rows
 * unchanged. Cell values are stringified close to how the grid renders
 * them (strings as-is, numbers/booleans/bigints via `String`, objects
 * via `JSON.stringify`). Note: null / undefined stringify to the JSON
 * token `null` here, whereas the grid paints them as an em dash — so
 * typing `null` matches empty cells the user sees as `—`.
 */
export function filterRows<T extends Record<string, unknown>>(
  rows: ReadonlyArray<T>,
  needle: string,
  language?: string
): T[] {
  const trimmed = needle.trim();
  if (trimmed.length === 0) return [...rows];
  // One case-insensitive pattern instead of lower-casing every cell; a number also matches its raw digits.
  const raw = language ? rawNumberNeedle(trimmed, language) : null;
  const pattern = new RegExp(raw ? `${escapeRegExp(trimmed)}|${escapeRegExp(raw)}` : escapeRegExp(trimmed), 'i');
  return rows.filter((row) => {
    for (const key in row) {
      if (pattern.test(stringifyForCompare(row[key]))) return true;
    }
    return false;
  });
}
