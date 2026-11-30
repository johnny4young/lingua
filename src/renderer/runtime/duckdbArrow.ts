import i18next from 'i18next';
import { createRowAccumulator } from '../../shared/sqlResultRows';
import { splitSqlStatements } from '../../shared/sqlStatements';
import type { SqlColumnMetadata } from '../../shared/sqlWorkspace';
import { missingExtensionMessage } from './duckdbExtensions';

/**
 * Minimal Arrow Table-like shape we depend on. The real DuckDB-WASM
 * returns an `apache-arrow` `Table`; tests pass a fixture that
 * matches this surface.
 */
export interface ArrowTableLike {
  numRows: number;
  schema: { fields: Array<{ name: string; type: { toString(): string } }> };
  toArray: () => Array<Record<string, unknown>>;
}

export interface DuckDbResultStreamLike {
  fields(): ArrowTableLike['schema']['fields'];
  next(): Promise<ArrowTableLike | null>;
}

/** Convert an Arrow Table to the JSON-serialisable preview row set with caps applied. */
export function mapArrowTable(table: ArrowTableLike): {
  columns: SqlColumnMetadata[];
  rows: Array<Record<string, unknown>>;
  rowCount: number;
  tooLarge: boolean;
} {
  const accumulator = createRowAccumulator(table.schema.fields);
  const allRows = table.toArray();
  accumulator.add(allRows);
  const rowCount = allRows.length;
  return {
    columns: accumulator.columns,
    rows: accumulator.rows,
    rowCount,
    tooLarge: accumulator.isFull() && accumulator.rows.length < rowCount,
  };
}

/** Rows past the window of a result whose stream stays open, read on demand ("Load more"). */
export interface SqlResultCursor {
  next(limit: number, maxBytes?: number): Promise<{ rows: Array<Record<string, unknown>>; done: boolean; bytes: number }>;
  close(): Promise<void>;
}

function createResultCursor(
  fields: ArrowTableLike['schema']['fields'],
  pending: Array<Record<string, unknown>>,
  stream: DuckDbResultStreamLike,
  release: () => Promise<void>
): SqlResultCursor {
  let buffered = pending;
  let done = false;
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    done = true;
    buffered = [];
    await release().catch(() => {});
  };
  return {
    async next(limit, maxBytes = Number.POSITIVE_INFINITY) {
      const accumulator = createRowAccumulator(fields, { maxRows: limit, maxBytes });
      while (!accumulator.isFull() && !closed) {
        if (buffered.length === 0) {
          if (done) break;
          const batch = await stream.next();
          if (batch === null) {
            done = true;
            break;
          }
          buffered = batch.toArray();
          continue;
        }
        const taken = accumulator.add(buffered);
        buffered = buffered.slice(taken);
      }
      const exhausted = done && buffered.length === 0;
      if (exhausted) await close();
      return { rows: accumulator.rows, done: exhausted || closed, bytes: accumulator.bytes() };
    },
    close,
  };
}

export async function readResultStream(
  stream: DuckDbResultStreamLike,
  cancel?: () => Promise<boolean>,
  options: { keepOpen?: () => Promise<void> } = {}
): Promise<{
  columns: SqlColumnMetadata[];
  rows: Array<Record<string, unknown>>;
  rowCount: number;
  tooLarge: boolean;
  rowCountIsLowerBound: boolean;
  cursor?: SqlResultCursor;
}> {
  let accumulator: ReturnType<typeof createRowAccumulator> | null = null;
  let seen = 0;
  let stoppedEarly = false;
  let pending: Array<Record<string, unknown>> = [];
  for (let batch = await stream.next(); batch !== null; batch = await stream.next()) {
    accumulator ??= createRowAccumulator(batch.schema.fields);
    const rows = batch.toArray();
    seen += rows.length;
    const taken = accumulator.add(rows);
    if (accumulator.isFull()) {
      pending = rows.slice(taken);
      const peek = taken < rows.length ? null : await stream.next().catch(() => true as const);
      if (peek !== null && peek !== true) pending = peek.toArray();
      stoppedEarly = taken < rows.length || peek !== null;
      break;
    }
  }
  accumulator ??= createRowAccumulator(stream.fields());
  const keepOpen = options.keepOpen;
  const cursor =
    stoppedEarly && keepOpen
      ? createResultCursor(stream.fields(), pending, stream, async () => {
          await cancel?.().catch(() => false);
          await keepOpen();
        })
      : undefined;
  if (stoppedEarly && !cursor) {
    try {
      await cancel?.();
    } catch {
      /* the window is already read; a failed cancel only wastes engine time */
    }
  }
  const rowCount = stoppedEarly ? Math.max(seen, accumulator.rows.length) : seen;
  return {
    columns: accumulator.columns,
    rows: accumulator.rows,
    rowCount,
    tooLarge: stoppedEarly || accumulator.rows.length < rowCount,
    rowCountIsLowerBound: stoppedEarly,
    ...(cursor ? { cursor } : {}),
  };
}

function readableDuckDbError(raw: string): string {
  if (raw.startsWith('{"exception_type"')) {
    try {
      const { exception_type: type, exception_message: message } = JSON.parse(raw) as Record<string, string>;
      return `${type} Error: ${message}`;
    } catch {
      return raw;
    }
  }
  return raw.replace(/(\n\nLINE [\s\S]*)\1$/, '$1');
}

const LOCKED_SETTING_ERROR = /Cannot change configuration option "([^"]+)" - the configuration has been locked/;

export function errorMessageForUser(err: unknown, fallback: string): string {
  const missing = missingExtensionMessage(err);
  if (missing) return missing;
  const locked = LOCKED_SETTING_ERROR.exec(err instanceof Error ? err.message : String(err ?? ''));
  if (locked) return i18next.t('sqlWorkspace.nativeEngine.settingFixed', { name: locked[1] });
  return readableDuckDbError(err instanceof Error ? err.message : String(err ?? fallback));
}

export function duckDbErrorDetail(err: unknown): string | undefined {
  const message = errorMessageForUser(err, '');
  return message.trim() === '' ? undefined : message;
}

export function countSqlStatements(query: string): number {
  return splitSqlStatements(query).length;
}
