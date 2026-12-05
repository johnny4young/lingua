import {
  localCopyCheck,
  localCopyCheckFailure,
  localCopyComment,
  localCopyCreate,
  localCopyInsert,
  localCopyLines,
  type LocalCopyColumn,
  type LocalCopyOrigin,
} from '../../shared/sqlCopyToLocal';
import {
  buildImportStatements,
  readerSql,
  type SqlImportColumnMap,
  type SqlImportCsvOptions,
  type SqlImportTarget,
} from '../../shared/sqlImportPlan';
import { quoteSqlTableReference } from '../../shared/sqlQuote';
import type { SqlColumnMetadata, SqlImportFormat } from '../../shared/sqlWorkspace';

const IMPORT_PREVIEW_SAMPLE_ROWS = 10;

interface DuckDbImportConnection {
  query(sql: string): Promise<{
    columns: SqlColumnMetadata[];
    rows: Array<Record<string, unknown>>;
    rowCount: number;
    tooLarge: boolean;
  }>;
  close(): Promise<void>;
}

export interface DuckDbImportEngine {
  connect(): Promise<DuckDbImportConnection>;
  registerFile?: (name: string, bytes: Uint8Array) => Promise<void>;
  filePath?: (name: string) => string;
  dropFile?: (name: string) => Promise<void>;
}

/** Thrown when the Local SQL engine itself fails to instantiate before reading the file. */
export class DuckDbEngineLoadError extends Error {
  constructor(readonly causeError: unknown) {
    super(causeError instanceof Error ? causeError.message : String(causeError ?? 'unknown'));
    this.name = 'DuckDbEngineLoadError';
  }
}

/** Outcome of {@link previewImportFile}. */
export interface ImportPreview {
  columns: string[];
  types: string[];
  sampleRows: unknown[][];
  rowCount: number;
}

/** Outcome of {@link importFileAsTable}. */
export interface ImportResult {
  table: string;
  rowCount: number;
}

async function registerFileCopy(
  engine: DuckDbImportEngine,
  name: string,
  bytes: Uint8Array
): Promise<void> {
  await engine.registerFile!(name, bytes.slice());
}

function virtualFileName(format: SqlImportFormat): string {
  const id =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  return `lingua_import_${id}.${format}`;
}

export function readCountValue(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return Math.max(0, Math.trunc(value));
  }
  if (typeof value === 'bigint') {
    return Number(value);
  }
  if (typeof value === 'string') {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? Math.max(0, Math.trunc(parsed)) : 0;
  }
  return 0;
}

export async function previewImportFileWithEngine(
  getEngine: () => Promise<DuckDbImportEngine>,
  args: {
    fileName: string;
    format: SqlImportFormat;
    bytes: Uint8Array;
    csv?: SqlImportCsvOptions;
  }
): Promise<ImportPreview> {
  let engine: DuckDbImportEngine;
  let connection: DuckDbImportConnection;
  try {
    engine = await getEngine();
    if (typeof engine.registerFile !== 'function') {
      throw new Error('This SQL engine cannot register files for import.');
    }
    connection = await engine.connect();
  } catch (err) {
    throw new DuckDbEngineLoadError(err);
  }
  const name = virtualFileName(args.format);
  try {
    await registerFileCopy(engine, name, args.bytes);
    const reader = readerSql(args.format, engine.filePath?.(name) ?? name, args.csv);
    const sample = await connection.query(
      `SELECT * FROM ${reader} LIMIT ${IMPORT_PREVIEW_SAMPLE_ROWS}`
    );
    const countResult = await connection.query(`SELECT count(*) AS n FROM ${reader}`);
    const columns = sample.columns.map((column) => column.name);
    const sampleRows: unknown[][] = sample.rows.map((row) =>
      columns.map((column) => row[column] ?? null)
    );
    const rowCount = readCountValue(countResult.rows[0]?.['n']);
    return { columns, types: sample.columns.map((column) => column.type), sampleRows, rowCount };
  } finally {
    try {
      await connection.close();
    } catch {
      /* defensive */
    }
    try {
      await engine.dropFile?.(name);
    } catch {
      /* best-effort */
    }
  }
}

export async function importFileAsTableWithEngine(
  getEngine: () => Promise<DuckDbImportEngine>,
  isPersistent: () => boolean,
  args: {
    fileName: string;
    tableName: string;
    format: SqlImportFormat;
    bytes: Uint8Array;
    csv?: SqlImportCsvOptions;
    target?: SqlImportTarget;
    mapping?: ReadonlyArray<SqlImportColumnMap>;
  }
): Promise<ImportResult> {
  let engine: DuckDbImportEngine;
  let connection: DuckDbImportConnection;
  try {
    engine = await getEngine();
    if (typeof engine.registerFile !== 'function') {
      throw new Error('This SQL engine cannot register files for import.');
    }
    connection = await engine.connect();
  } catch (err) {
    throw new DuckDbEngineLoadError(err);
  }
  const name = virtualFileName(args.format);
  const file = engine.filePath?.(name) ?? name;
  const target: SqlImportTarget = args.target ?? { mode: 'new', table: args.tableName };
  let inTransaction = false;
  try {
    await registerFileCopy(engine, name, args.bytes);
    let mapping = args.mapping;
    if (!mapping) {
      const probe = await connection.query(`SELECT * FROM ${readerSql(args.format, file, args.csv)} LIMIT 0`);
      mapping = probe.columns.map((column) => ({ source: column.name, target: column.name }));
    }
    let inserted: number | null = null;
    for (const statement of buildImportStatements({ format: args.format, file, csv: args.csv, target, mapping })) {
      if (statement === 'BEGIN TRANSACTION') inTransaction = true;
      const result = await connection.query(statement);
      if (statement.startsWith('INSERT INTO')) inserted = readCountValue(result.rows[0]?.['Count']);
      if (statement === 'COMMIT') inTransaction = false;
    }
    const ident = quoteSqlTableReference(target.table, target.mode === 'existing' ? target.schema : undefined);
    const rowCount =
      inserted ?? readCountValue((await connection.query(`SELECT count(*) AS n FROM ${ident}`)).rows[0]?.['n']);
    if (isPersistent()) {
      try {
        await connection.query('CHECKPOINT');
      } catch {
        /* durability is best-effort; the table already exists */
      }
    }
    return { table: target.table, rowCount };
  } catch (err) {
    if (inTransaction) await connection.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    try {
      await connection.close();
    } catch {
      /* defensive */
    }
    try {
      await engine.dropFile?.(name);
    } catch {
      /* best-effort */
    }
  }
}

export async function copyBatchesIntoTableWithEngine(
  getEngine: () => Promise<DuckDbImportEngine>,
  isPersistent: () => boolean,
  args: {
    table: string;
    columns: ReadonlyArray<LocalCopyColumn>;
    sourceNames: ReadonlyArray<string>;
    batches: AsyncIterable<ReadonlyArray<Record<string, unknown>>>;
    origin: LocalCopyOrigin;
    replace?: boolean;
    signal?: AbortSignal;
  }
): Promise<{ rowCount: number }> {
  let engine: DuckDbImportEngine;
  let connection: DuckDbImportConnection;
  try {
    engine = await getEngine();
    if (typeof engine.registerFile !== 'function') {
      throw new Error('This SQL engine cannot register files for import.');
    }
    connection = await engine.connect();
  } catch (err) {
    throw new DuckDbEngineLoadError(err);
  }
  const encoder = new TextEncoder();
  let rowCount = 0;
  let open = false;
  try {
    await connection.query('BEGIN TRANSACTION');
    open = true;
    if (args.replace) {
      await connection.query(`DROP TABLE IF EXISTS ${quoteSqlTableReference(args.table)}`);
    }
    await connection.query(localCopyCreate(args.table, args.columns));
    for await (const batch of args.batches) {
      if (args.signal?.aborted) throw new DOMException('The copy was cancelled.', 'AbortError');
      if (batch.length === 0) continue;
      const name = virtualFileName('json');
      await engine.registerFile(name, encoder.encode(localCopyLines(batch, args.sourceNames, args.columns)));
      try {
        const file = engine.filePath?.(name) ?? name;
        const check = localCopyCheck(args.columns, file);
        if (check) {
          const failure = localCopyCheckFailure(args.columns, (await connection.query(check)).rows[0]);
          if (failure) throw failure;
        }
        await connection.query(localCopyInsert(args.table, args.columns, file));
      } finally {
        await engine.dropFile?.(name).catch(() => undefined);
      }
      rowCount += batch.length;
    }
    if (args.signal?.aborted) throw new DOMException('The copy was cancelled.', 'AbortError');
    await connection.query(localCopyComment(args.table, args.origin));
    await connection.query('COMMIT');
    open = false;
    if (isPersistent()) await connection.query('CHECKPOINT').catch(() => undefined);
    return { rowCount };
  } catch (err) {
    if (open) await connection.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    await connection.close().catch(() => undefined);
  }
}
