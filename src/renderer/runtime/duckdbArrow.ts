import i18next from 'i18next';
import { createRowAccumulator } from '../../shared/sqlResultRows';
import { splitSqlStatements } from '../../shared/sqlStatements';
import { columnKey, rowFromValues, type SqlColumnMetadata } from '../../shared/sqlWorkspace';
import { missingExtensionMessage } from './duckdbExtensions';

interface ArrowColumnVectorLike {
  get(rowIndex: number): unknown;
}

/**
 * Minimal Arrow Table-like shape we depend on. The real DuckDB-WASM
 * returns an `apache-arrow` `Table`; tests and the native stream bridge
 * pass a fixture matching this surface. When `toArray` is used without
 * `getChildAt`, its pre-keyed row objects must match `assignColumnKeys(fields)`.
 */
export interface ArrowTableLike {
  numRows: number;
  schema: { fields: Array<{ name: string; type: { toString(): string } }> };
  getChildAt?: (index: number) => ArrowColumnVectorLike | null | undefined;
  toArray: () => Array<Record<string, unknown>>;
}

export interface DuckDbResultStreamLike {
  fields(): ArrowTableLike['schema']['fields'];
  next(): Promise<ArrowTableLike | null>;
}

type PendingBatch =
  | {
      kind: 'vectors';
      vectors: ReadonlyArray<ArrowColumnVectorLike | null | undefined>;
      numRows: number;
      nextRowIndex: number;
    }
  | {
      kind: 'rows';
      rows: Array<Record<string, unknown>>;
      nextRowIndex: number;
    };

function resolveColumnVectors(
  table: ArrowTableLike,
  columnCount: number
): ReadonlyArray<ArrowColumnVectorLike | null | undefined> {
  const vectors: Array<ArrowColumnVectorLike | null | undefined> = [];
  for (let index = 0; index < columnCount; index += 1) {
    vectors.push(table.getChildAt!(index));
  }
  return vectors;
}

function pendingFromTable(table: ArrowTableLike, columnCount: number): PendingBatch {
  if (typeof table.getChildAt === 'function') {
    return {
      kind: 'vectors',
      vectors: resolveColumnVectors(table, columnCount),
      numRows: table.numRows,
      nextRowIndex: 0,
    };
  }
  return {
    kind: 'rows',
    rows: table.toArray(),
    nextRowIndex: 0,
  };
}

function pendingLength(pending: PendingBatch): number {
  return pending.kind === 'vectors' ? pending.numRows : pending.rows.length;
}

function drainPendingBatch(
  pending: PendingBatch,
  keys: ReadonlyArray<string>,
  accumulator: ReturnType<typeof createRowAccumulator>
): void {
  if (pending.kind === 'rows') {
    if (pending.nextRowIndex >= pending.rows.length) return;
    const slice = pending.nextRowIndex === 0 ? pending.rows : pending.rows.slice(pending.nextRowIndex);
    const taken = accumulator.add(slice);
    pending.nextRowIndex += taken;
    return;
  }
  const values = new Array<unknown>(keys.length);
  while (pending.nextRowIndex < pending.numRows && !accumulator.isFull()) {
    const rowIndex = pending.nextRowIndex;
    for (let col = 0; col < keys.length; col += 1) {
      values[col] = pending.vectors[col]?.get(rowIndex) ?? null;
    }
    const taken = accumulator.add([rowFromValues(keys, values)]);
    pending.nextRowIndex += taken;
    if (taken === 0) break;
  }
}

/** Convert an Arrow Table to the JSON-serialisable preview row set with caps applied. */
export function mapArrowTable(table: ArrowTableLike): {
  columns: SqlColumnMetadata[];
  rows: Array<Record<string, unknown>>;
  rowCount: number;
  tooLarge: boolean;
} {
  const accumulator = createRowAccumulator(table.schema.fields);
  const keys = accumulator.columns.map(columnKey);
  const batch = pendingFromTable(table, keys.length);
  drainPendingBatch(batch, keys, accumulator);
  const rowCount = pendingLength(batch);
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
  keys: ReadonlyArray<string>,
  pending: PendingBatch | null,
  stream: DuckDbResultStreamLike,
  release: () => Promise<void>
): SqlResultCursor {
  let buffered: PendingBatch | null = pending;
  let done = false;
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    done = true;
    buffered = null;
    await release().catch(() => {});
  };
  return {
    async next(limit, maxBytes = Number.POSITIVE_INFINITY) {
      const accumulator = createRowAccumulator(fields, { maxRows: limit, maxBytes });
      while (!accumulator.isFull() && !closed) {
        if (buffered === null || buffered.nextRowIndex >= pendingLength(buffered)) {
          buffered = null;
          if (done) break;
          const batch = await stream.next();
          if (batch === null) {
            done = true;
            break;
          }
          buffered = pendingFromTable(batch, keys.length);
          continue;
        }
        drainPendingBatch(buffered, keys, accumulator);
      }
      if (buffered !== null && buffered.nextRowIndex >= pendingLength(buffered)) {
        buffered = null;
      }
      const exhausted = done && buffered === null;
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
  let keys: string[] | null = null;
  let seen = 0;
  let stoppedEarly = false;
  let pending: PendingBatch | null = null;
  for (let batch = await stream.next(); batch !== null; batch = await stream.next()) {
    if (accumulator === null) {
      accumulator = createRowAccumulator(batch.schema.fields);
      keys = accumulator.columns.map(columnKey);
    }
    const current = pendingFromTable(batch, keys!.length);
    const batchRows = pendingLength(current);
    seen += batchRows;
    drainPendingBatch(current, keys!, accumulator);
    if (accumulator.isFull()) {
      const hasRemaining = current.nextRowIndex < batchRows;
      if (hasRemaining) {
        pending = current;
        stoppedEarly = true;
      } else {
        const peek = await stream.next().catch(() => true as const);
        if (peek !== null && peek !== true) {
          pending = pendingFromTable(peek, keys!.length);
          stoppedEarly = true;
        } else if (peek === true) {
          stoppedEarly = true;
        }
      }
      break;
    }
  }
  if (accumulator === null) {
    accumulator = createRowAccumulator(stream.fields());
    keys = accumulator.columns.map(columnKey);
  }
  const keepOpen = options.keepOpen;
  const cursor =
    stoppedEarly && keepOpen
      ? createResultCursor(stream.fields(), keys!, pending, stream, async () => {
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
