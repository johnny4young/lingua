/**
 * on-demand DuckDB column summaries.
 *
 * A profile intentionally re-runs only a single read query after an explicit
 * user action. It never writes a workspace response, run-history entry, or
 * ledger row: the returned data is derived UI state, not another user run.
 */

import {
  type ExecuteQueryOptions,
  countSqlStatements,
  executeQuery,
} from './duckdbClient';
import { prepareCrossSourceStatement } from './sqlCrossSourceClient';
import { MAX_QUERY_BYTES, utf8ByteLength, type SqlQueryStatus } from '../../shared/sqlWorkspace';
import { sqlCodeOnly, trimSqlComments } from '../../shared/sqlStatements';
import { isNumericSqlType } from '../../shared/sqlTypeNames';

export interface SqlColumnProfile {
  columnName: string;
  columnType: string;
  min: string | null;
  max: string | null;
  approximateUnique: string | null;
  average: string | null;
  standardDeviation: string | null;
  nullPercentage: string | null;
}

export type SqlColumnProfileOutcome =
  | {
      status: 'success' | 'too-large';
      profiles: SqlColumnProfile[];
      tooLarge: boolean;
    }
  | {
      status: 'not-profileable' | Exclude<SqlQueryStatus, 'success' | 'too-large'>;
      errorMessage?: string;
    };

const PROFILEABLE_QUERY_START = /^(?:select|with)\b/i;
// `replace` is deliberately absent: DuckDB's mutating spellings of REPLACE
// (CREATE OR REPLACE, INSERT OR REPLACE INTO) always co-occur with a keyword
// already in this list, while the scalar replace() function and
// SELECT * REPLACE (…) are common in read-only queries and must stay
// profileable.
const MUTATING_SQL_KEYWORDS =
  /\b(?:alter|analyze|attach|begin|call|checkpoint|commit|copy|create|delete|detach|drop|export|grant|import|insert|install|load|merge|pragma|revoke|rollback|set|truncate|update|use|vacuum)\b/i;

/**
 * The source as one read query that is safe to run again, without the
 * comments and terminator around it, or null. Keep this guard deliberately
 * conservative: a false negative merely hides an optional action, while a
 * false positive could repeat a user mutation.
 */
export function profileableReadSql(query: string): string | null {
  const trimmed = trimSqlComments(query);
  if (trimmed.length === 0 || !PROFILEABLE_QUERY_START.test(trimmed)) return null;
  if (countSqlStatements(trimmed) !== 1) return null;
  if (MUTATING_SQL_KEYWORDS.test(sqlCodeOnly(trimmed))) return null;
  return trimSqlComments(trimmed.replace(/;$/, ''));
}

const SUMMARIZE_NUMERIC_OVERFLOW = /STDDEV_SAMP is out of range|Overflow in HUGEINT\b/i;
const FLOAT_SQL_TYPE = /^(?:FLOAT|REAL|DOUBLE|FLOAT4|FLOAT8)$/i;
const TEMPORAL_AVG_SQL_TYPE =
  /^(?:DATE|TIMESTAMP(?:_[SMNU]?S|\s+WITH(?:OUT)?\s+TIME\s+ZONE)?|TIMESTAMPTZ|TIME(?:\s+WITH(?:OUT)?\s+TIME\s+ZONE)?|TIMETZ)$/i;
const SAFE_STDDEV_MAGNITUDE = '1e140';

function wrapSummarizeSql(withoutTrailingSemicolon: string): string {
  return `SELECT column_name, column_type, min, max, approx_unique, avg, std, CAST(null_percentage AS DOUBLE) AS null_percentage FROM (SUMMARIZE ${withoutTrailingSemicolon})`;
}

/**
 * DuckDB's `SUMMARIZE` accepts a query by prefixing it (`SUMMARIZE SELECT …`),
 * not by wrapping it in parentheses.
 */
export function buildColumnProfileQuery(query: string): string | null {
  const withoutTrailingSemicolon = profileableReadSql(query);
  if (withoutTrailingSemicolon === null) return null;

  // Wrap SUMMARIZE in a subquery to project a stable column set AND cast
  // null_percentage: SUMMARIZE emits it as DECIMAL(9,2), which arrives from
  // Arrow as a value object the presentation mapper cannot render (the Nulls
  // metric showed an em dash for every column). DOUBLE survives the mapping.
  const profileQuery = wrapSummarizeSql(withoutTrailingSemicolon);
  return utf8ByteLength(profileQuery) <= MAX_QUERY_BYTES ? profileQuery : null;
}

function remainingOptions(
  base: ExecuteQueryOptions,
  deadlineMs: number | null
): ExecuteQueryOptions {
  if (deadlineMs === null) return base;
  return {
    ...base,
    timeoutMs: Math.max(1, Math.round(deadlineMs - performance.now())),
  };
}

function buildFallbackProfileSelect(
  baseSql: string,
  describedColumns: ReadonlyArray<{ name: string; type: string }>
): string | null {
  if (describedColumns.length === 0) return null;
  const aliases = describedColumns.map((_, index) => `"c${index}"`).join(', ');
  const projections: string[] = [];
  for (const [index, col] of describedColumns.entries()) {
    const ref = `"c${index}"`;
    const typeTrimmed = col.type.trim();
    const isArrayOrList = typeTrimmed.endsWith(']');
    projections.push(
      `CAST(min(${ref}) AS VARCHAR) AS min_${index}`,
      `CAST(max(${ref}) AS VARCHAR) AS max_${index}`,
      `CAST(approx_count_distinct(${ref}) AS VARCHAR) AS uniq_${index}`
    );
    if (!isArrayOrList && FLOAT_SQL_TYPE.test(typeTrimmed)) {
      projections.push(
        `CAST(avg(${ref}) AS VARCHAR) AS avg_${index}`,
        `CASE WHEN bool_or(isnan(${ref}) OR isinf(${ref}) OR abs(${ref}) >= ${SAFE_STDDEV_MAGNITUDE}) THEN NULL ELSE CAST(stddev_samp(CASE WHEN isfinite(${ref}) AND abs(${ref}) < ${SAFE_STDDEV_MAGNITUDE} THEN ${ref} END) AS VARCHAR) END AS std_${index}`
      );
    } else if (!isArrayOrList && isNumericSqlType(typeTrimmed)) {
      projections.push(
        `CAST(avg(CAST(${ref} AS DOUBLE)) AS VARCHAR) AS avg_${index}`,
        `CAST(stddev_samp(CAST(${ref} AS DOUBLE)) AS VARCHAR) AS std_${index}`
      );
    } else if (!isArrayOrList && TEMPORAL_AVG_SQL_TYPE.test(typeTrimmed)) {
      projections.push(`CAST(avg(${ref}) AS VARCHAR) AS avg_${index}`, `NULL AS std_${index}`);
    } else {
      projections.push(`NULL AS avg_${index}`, `NULL AS std_${index}`);
    }
    projections.push(
      `CASE WHEN count(*) = 0 THEN NULL ELSE round(100.0 * (count(*) - count(${ref})) / count(*), 2) END AS null_${index}`
    );
  }
  const fallbackSql = `SELECT ${projections.join(', ')} FROM (${baseSql}) AS __lingua_profile_src(${aliases})`;
  return utf8ByteLength(fallbackSql) <= MAX_QUERY_BYTES ? fallbackSql : null;
}

async function profileWithNumericOverflowFallback(
  localBaseSql: string,
  options: ExecuteQueryOptions,
  fallbackDeadlineMs: number | null
): Promise<SqlColumnProfileOutcome | null> {
  if (options.signal?.aborted) return { status: 'cancelled' };
  const describeSql = `DESCRIBE ${localBaseSql}`;
  if (utf8ByteLength(describeSql) > MAX_QUERY_BYTES) return null;
  const descOutcome = await executeQuery(
    describeSql,
    remainingOptions(options, fallbackDeadlineMs)
  );
  if (options.signal?.aborted || descOutcome.status === 'cancelled') {
    return { status: 'cancelled' };
  }
  if (descOutcome.status !== 'success' && descOutcome.status !== 'too-large') {
    return {
      status: descOutcome.status,
      ...(descOutcome.errorMessage !== undefined ? { errorMessage: descOutcome.errorMessage } : {}),
    };
  }
  const describedColumns = descOutcome.rows.map((row) => ({
    name: valueToText(row.column_name) ?? '',
    type: valueToText(row.column_type) ?? 'unknown',
  }));
  if (describedColumns.length === 0) {
    return { status: 'success', profiles: [], tooLarge: false };
  }
  const fallbackSql = buildFallbackProfileSelect(localBaseSql, describedColumns);
  if (fallbackSql === null) return null;
  const aggOutcome = await executeQuery(
    fallbackSql,
    remainingOptions(options, fallbackDeadlineMs)
  );
  if (options.signal?.aborted || aggOutcome.status === 'cancelled') {
    return { status: 'cancelled' };
  }
  if (aggOutcome.status !== 'success' && aggOutcome.status !== 'too-large') {
    return {
      status: aggOutcome.status,
      ...(aggOutcome.errorMessage !== undefined ? { errorMessage: aggOutcome.errorMessage } : {}),
    };
  }
  const aggRow = aggOutcome.rows[0] ?? {};
  const profiles: SqlColumnProfile[] = describedColumns.map((col, index) => ({
    columnName: col.name,
    columnType: col.type,
    min: valueToText(aggRow[`min_${index}`]),
    max: valueToText(aggRow[`max_${index}`]),
    approximateUnique: valueToText(aggRow[`uniq_${index}`]),
    average: valueToText(aggRow[`avg_${index}`]),
    standardDeviation: valueToText(aggRow[`std_${index}`]),
    nullPercentage: valueToText(aggRow[`null_${index}`]),
  }));
  return {
    status: aggOutcome.status,
    profiles,
    tooLarge: aggOutcome.tooLarge,
  };
}

/**
 * Profile a read query through the same capped, time-bounded DuckDB client as
 * ordinary SQL execution. The caller owns the UI state and decides whether to
 * retry; this helper never persists the derived result.
 */
export async function profileSqlQuery(
  query: string,
  options: ExecuteQueryOptions = {}
): Promise<SqlColumnProfileOutcome> {
  const baseSql = profileableReadSql(query);
  if (baseSql === null || buildColumnProfileQuery(query) === null) {
    return { status: 'not-profileable' };
  }
  if (options.signal?.aborted) {
    return { status: 'cancelled' };
  }

  const deadlineMs =
    typeof options.timeoutMs === 'number' ? performance.now() + options.timeoutMs : null;
  const prepared = await prepareCrossSourceStatement(baseSql, options);
  if (prepared.kind === 'failure') {
    if (options.signal?.aborted) return { status: 'cancelled' };
    const status =
      prepared.outcome.status === 'success' || prepared.outcome.status === 'too-large'
        ? 'sql-error'
        : prepared.outcome.status;
    return {
      status,
      ...(prepared.outcome.errorMessage !== undefined
        ? { errorMessage: prepared.outcome.errorMessage }
        : {}),
    };
  }

  const localBaseSql = prepared.kind === 'staged' ? prepared.rewrittenSql : prepared.sql;
  const localProfileQuery = wrapSummarizeSql(localBaseSql);
  if (utf8ByteLength(localProfileQuery) > MAX_QUERY_BYTES) {
    if (prepared.kind === 'staged') await prepared.cleanup();
    return { status: 'not-profileable' };
  }

  try {
    if (options.signal?.aborted) return { status: 'cancelled' };
    const runOpts =
      prepared.kind === 'staged'
        ? { ...options, timeoutMs: prepared.remainingTimeoutMs() }
        : remainingOptions(options, deadlineMs);
    const outcome = await executeQuery(localProfileQuery, runOpts);
    if (options.signal?.aborted || outcome.status === 'cancelled') {
      return { status: 'cancelled' };
    }
    if (outcome.status !== 'success' && outcome.status !== 'too-large') {
      if (
        outcome.status === 'sql-error' &&
        SUMMARIZE_NUMERIC_OVERFLOW.test(outcome.errorMessage ?? '')
      ) {
        // Give the fallback its own execution budget so a late SUMMARIZE overflow
        // does not starve DESCRIBE + the single-scan aggregate into a false timeout.
        const fallbackDeadlineMs =
          typeof options.timeoutMs === 'number' ? performance.now() + options.timeoutMs : null;
        const fallback = await profileWithNumericOverflowFallback(
          localBaseSql,
          options,
          fallbackDeadlineMs
        );
        if (fallback !== null) return fallback;
      }
      return {
        status: outcome.status,
        ...(outcome.errorMessage !== undefined
          ? { errorMessage: outcome.errorMessage }
          : {}),
      };
    }

    return {
      status: outcome.status,
      profiles: outcome.rows.map(toSqlColumnProfile),
      tooLarge: outcome.tooLarge,
    };
  } finally {
    if (prepared.kind === 'staged') {
      await prepared.cleanup();
    }
  }
}

function toSqlColumnProfile(row: Record<string, unknown>): SqlColumnProfile {
  return {
    columnName: valueToText(row.column_name) ?? '',
    columnType: valueToText(row.column_type) ?? 'unknown',
    min: valueToText(row.min),
    max: valueToText(row.max),
    approximateUnique: valueToText(row.approx_unique),
    average: valueToText(row.avg),
    standardDeviation: valueToText(row.std),
    nullPercentage: valueToText(row.null_percentage),
  };
}

function valueToText(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') {
    return String(value);
  }
  return null;
}
