import { splitSqlStatements } from '../../shared/sqlStatements';
import { canAliasKeysInDuckDb, type SqlColumnMetadata } from '../../shared/sqlWorkspace';
import { getDuckDbEngine, type DuckDbExecuteOutcome, type ExecuteQueryOptions } from './duckdbClient';
import { executeCrossSourceQuery, prepareCrossSourceStatement } from './sqlCrossSourceClient';

function hasCaseInsensitiveKeyCollision(keys: ReadonlyArray<string>): boolean {
  const seen = new Set<string>();
  for (const key of keys) {
    const lower = key.toLowerCase();
    if (seen.has(lower)) return true;
    seen.add(lower);
  }
  return false;
}

/** A full-result export that DuckDB stopped, refused or could not run. */
export class SqlExportError extends Error {
  constructor(
    readonly status: DuckDbExecuteOutcome['status'] | 'unsupported',
    message: string
  ) {
    super(message);
    this.name = 'SqlExportError';
  }
}

const failure = (outcome: DuckDbExecuteOutcome) =>
  new SqlExportError(outcome.status, outcome.errorMessage ?? outcome.status);

/** The statement without its semicolon or what follows it, so it can sit inside parentheses. */
const asSubquery = (sql: string) => splitSqlStatements(sql)[0]?.text ?? sql.trim();

/**
 * Writes the whole result with `COPY (sql) TO` into a virtual file and
 * returns its bytes. `copyOptions` is the option list inside `( … )`.
 */
export async function copyQueryToBytes(
  sql: string,
  copyOptions: string,
  extension: string,
  options: ExecuteQueryOptions & { columnKeys?: ReadonlyArray<string> } = {}
): Promise<{ bytes: Uint8Array; rowCount: number }> {
  const { columnKeys, ...queryOptions } = options;
  if (columnKeys && hasCaseInsensitiveKeyCollision(columnKeys)) {
    throw new SqlExportError(
      'unsupported',
      'Full export requires case-insensitively unique column keys'
    );
  }
  const engine = await getDuckDbEngine();
  if (!engine.registerEmptyFile || !engine.readFile) {
    throw new SqlExportError('unsupported', 'This engine cannot write files');
  }
  const name = `lingua_export_${crypto.randomUUID()}.${extension}`;
  await engine.registerEmptyFile(name);
  const prepared = await prepareCrossSourceStatement(asSubquery(sql), queryOptions);
  if (prepared.kind === 'failure') {
    await engine.dropFile?.(name).catch(() => {});
    throw failure(prepared.outcome);
  }
  const innerSql = prepared.kind === 'staged' ? prepared.rewrittenSql : prepared.sql;
  const aliasCols =
    columnKeys && canAliasKeysInDuckDb(columnKeys)
      ? columnKeys.map((key) => `"${key.replaceAll('"', '""')}"`).join(', ')
      : null;
  const copyBody = aliasCols
    ? `SELECT * FROM (\n${innerSql}\n) AS _lingua_export(${aliasCols})`
    : innerSql;
  try {
    // The newline keeps a trailing line comment from swallowing the closing parenthesis.
    const target = (engine.filePath?.(name) ?? name).replaceAll("'", "''");
    const outcome = await executeCrossSourceQuery(`COPY (\n${copyBody}\n) TO '${target}' (${copyOptions})`, queryOptions);
    if (outcome.status !== 'success') throw failure(outcome);
    const count = Number(outcome.rows[0]?.['Count'] ?? Number.NaN);
    const bytes = await engine.readFile(name);
    return { bytes, rowCount: Number.isFinite(count) ? count : 0 };
  } finally {
    if (prepared.kind === 'staged') await prepared.cleanup();
    await engine.dropFile?.(name).catch(() => {});
  }
}

/**
 * Reads the rows of one read statement until it ends or `cap` rows are in,
 * through the same stream the grid's Load more uses.
 */
export async function streamQueryRows(
  sql: string,
  options: ExecuteQueryOptions & {
    cap: number;
    /** Rows times columns; a wide result stops sooner. */
    maxCells?: number;
    /** JSON size of every row read. */
    maxBytes?: number;
    batchSize?: number;
    onProgress?: (rows: number) => void;
  }
): Promise<{ columns: SqlColumnMetadata[]; rows: Array<Record<string, unknown>>; truncated: boolean }> {
  const { batchSize = 5_000, onProgress, maxCells = Number.POSITIVE_INFINITY, maxBytes = Number.POSITIVE_INFINITY, ...rest } = options;
  const { cap: rowCap, ...query } = rest;
  const outcome = await executeCrossSourceQuery(sql, { ...query, keepCursor: true });
  if (outcome.status !== 'success' && outcome.status !== 'too-large') throw failure(outcome);
  const cap = Math.min(rowCap, Math.floor(maxCells / Math.max(1, outcome.columns.length)));
  let cursor = outcome.cursor;
  const rows = outcome.rows.slice(0, cap);
  let truncated = outcome.rows.length > cap;
  let bytes = 0;
  try {
    while (cursor && rows.length < cap) {
      if (query.signal?.aborted) throw new SqlExportError('cancelled', 'Query cancelled');
      onProgress?.(rows.length);
      const next = await cursor.next(Math.min(batchSize, cap - rows.length), maxBytes - bytes);
      for (const row of next.rows) rows.push(row);
      bytes += next.bytes;
      if (next.done) cursor = undefined;
      // No rows without the end of the stream means the byte budget is spent.
      else if (next.rows.length === 0) break;
    }
    if (cursor) truncated = true;
  } finally {
    await cursor?.close();
  }
  onProgress?.(rows.length);
  return { columns: outcome.columns, rows, truncated };
}
