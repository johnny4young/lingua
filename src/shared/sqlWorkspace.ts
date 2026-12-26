/**
 * SQL workspace schema (DuckDB-WASM).
 *
 * Mirror of the HTTP workspace schema for the SQL companion tab. Two
 * versioned shapes:
 *
 *   - `SqlQueryV1` — user-editable query: name + text. Persisted in
 *     `workspaceSqlStore` (CRUD identical to `workspaceToolStore` so
 *     Utility Pipelines can iterate over both stores
 *     uniformly).
 *   - `SqlResponseV1` — the result of a query execution. Wrapped
 *     into a `RunCapsuleV1` via `sqlResponseCapsule.ts` so share /
 *     CLI / AI surfaces inherit the existing capsule redaction +
 *     size discipline.
 *
 * Both shapes are pure data — no side effects, no IPC. The runtime
 * layer at `src/renderer/runtime/duckdbClient.ts` consumes the query
 * text and produces the response.
 *
 * Privacy posture:
 *
 *   - Result rows + column metadata are user-supplied content, but
 *     they live ONLY in localStorage of the user's device and never
 *     leave it unless the user explicitly exports a capsule. The
 *     sanitiser in `sqlResponseCapsule.ts` runs the row preview
 *     through the existing capsule sanitiser before any export.
 *   - Caps prevent both DoS and storage exhaustion: 256 KiB on the
 *     query text, 10 000 rows × 256 KiB preview on the result.
 *   - Telemetry events emit ONLY closed-enum status, row-count
 *     bucket, and duration bucket — no query text, no schema names,
 *     no column names on the wire.
 */

/**
 * Closed enum of SQL outcomes the workspace surfaces. Aligned with the
 * `RunCapsuleStatus` slots so the capsule mapping is trivial.
 *
 * Mirrored on `update-server/src/telemetry.ts` as `SQL_QUERY_STATUSES`
 * with a parity test.
 */
import { isSqlRemoteEngine, type SqlEngineKind } from './sqlConnections';
import { utf8ByteLength } from './utf8';

export const SQL_QUERY_STATUSES = [
  'success',
  'sql-error',
  'timeout',
  'too-large',
  'engine-load-failed',
  'cancelled',
  'connection-failed',
  'blocked-target',
] as const;
export type SqlQueryStatus = (typeof SQL_QUERY_STATUSES)[number];

/**
 * Closed enum for the `durationBucket` property on the
 * `sql.query_executed` telemetry event. Buckets the wall-clock
 * duration into coarse-grained classes so dashboards group by
 * shape (fast / slow / very-slow) without leaking the exact
 * timing.
 *
 * Mirrored on `update-server/src/telemetry.ts` with a parity test.
 */
export const SQL_DURATION_BUCKETS = [
  '<10ms',
  '<100ms',
  '<1s',
  '<5s',
  '<30s',
  '>=30s',
] as const;
export type SqlDurationBucket = (typeof SQL_DURATION_BUCKETS)[number];

/** Hard cap on the query text. 256 KiB. */
export const MAX_QUERY_BYTES = 256 * 1024;

/** Rows in a result's first window and its persisted preview; Load more reads past it up to the session cap. */
export const MAX_RESULT_ROWS = 10_000;

/**
 * Hard cap on the result preview JSON size. Even within the 10k row
 * limit, a single row with megabyte-sized BLOBs can blow up memory.
 * 256 KiB is enough for the columnar view + JSON tree without
 * over-allocating.
 */
export const MAX_RESULT_PREVIEW_BYTES = 256 * 1024;

/** Default query timeout (30 s). User can override per query, capped at 5 min. */
export const DEFAULT_QUERY_TIMEOUT_MS = 30_000;
export const MAX_QUERY_TIMEOUT_MS = 5 * 60 * 1000;

/**
 * Where the persistent DuckDB database
 * file lives in the origin's OPFS (Origin Private File System) when
 * the user opts into table persistence. The `opfs://` protocol is
 * understood natively by `@duckdb/duckdb-wasm`'s `db.open({ path })`.
 * Single fixed name — one persistent database per origin; switching
 * databases is out of scope for this change.
 */
export const OPFS_SQL_DB_PATH = 'opfs://lingua-sql.db';
/** The database and WAL names inside the origin's OPFS root. */
export const OPFS_SQL_DB_FILE = OPFS_SQL_DB_PATH.slice('opfs://'.length);
export const OPFS_SQL_WAL_FILE = `${OPFS_SQL_DB_FILE}.wal`;

/**
 * Resolved storage backing of the live
 * DuckDB session.
 *
 *   - `'opfs'`   — the database is persisted to OPFS; tables + rows
 *                  survive a reload / app restart.
 *   - `'memory'` — the database lives only in the worker heap and is
 *                  discarded on reload. This is the default and the
 *                  fallback whenever persistence is off or OPFS is
 *                  unavailable (old Safari, private mode, a cross-tab
 *                  lock, or an `open` failure).
 *
 * This is the *resolved* mode, not the user's *requested* preference:
 * a user who toggled persistence on but whose browser lacks OPFS
 * resolves to `'memory'`. The renderer compares requested vs resolved
 * to surface a "storage unavailable" hint.
 */
export type SqlStorageMode = 'opfs' | 'memory';

/** Closed enum of {@link SqlStorageMode} values — source of truth. */
export const SQL_STORAGE_MODES: readonly SqlStorageMode[] = ['opfs', 'memory'];

// ---------------------------------------------------------------------------
// File → DuckDB table
// import helpers.
//
// Pure, side-effect-free helpers shared by the renderer import flow and
// its unit tests. The renderer's `duckdbClient` registers the file bytes
// and runs `read_csv_auto` / `read_json_auto` / `read_parquet`; these
// helpers own the format detection, identifier sanitisation, and the
// collision de-duper so all the messy string logic stays unit-testable
// outside the DuckDB engine.
// ---------------------------------------------------------------------------

/**
 * Closed enum of file formats the SQL import flow accepts. Each maps to
 * a DuckDB `read_*` reader in `duckdbClient.importFileAsTable`:
 *
 *   - `'csv'`     → `read_csv_auto`  (UTF-8 text buffer)
 *   - `'json'`    → `read_json_auto` (JSON array OR newline-delimited)
 *   - `'parquet'` → `read_parquet`   (binary columnar buffer)
 *
 * Parquet's reader is a vendored extension that loads on first use (see
 * `duckdbClient.ts`); the other two are in the bundled WASM.
 *
 * INVARIANT: the renderer must never advertise, accept, or run a format
 * outside this list — adding one requires verifying its reader ships
 * with Lingua first.
 */
export type SqlImportFormat = 'csv' | 'json' | 'parquet';

/**
 * Source of truth for the accepted import formats. Drives the file
 * picker `accept` predicate AND the accept-attribute string, so the two
 * can never drift. Iteration order is irrelevant.
 */
export const SUPPORTED_IMPORT_FORMATS: readonly SqlImportFormat[] = [
  'csv',
  'json',
  'parquet',
];

/**
 * Hard cap on the byte size of an imported file. 25 MiB. Enforced
 * BEFORE the file bytes are read into memory so an oversized drop is
 * rejected cheaply (the `File.size` check), never after a multi-hundred-
 * MB `arrayBuffer()` has already blown the renderer heap. Mirrors the
 * size discipline of the result-preview caps above.
 */
export const MAX_IMPORT_BYTES = 25 * 1024 * 1024;

/**
 * Map of file extension → import format. Lower-cased extension WITHOUT
 * the leading dot. `.jsonl` / `.ndjson` route to `'json'` because
 * `read_json_auto` handles newline-delimited JSON as well as arrays.
 */
const IMPORT_EXTENSION_MAP: Readonly<Record<string, SqlImportFormat>> = {
  csv: 'csv',
  json: 'json',
  jsonl: 'json',
  ndjson: 'json',
  parquet: 'parquet',
  pq: 'parquet',
};

/**
 * Map of MIME type → import format, used as a fallback when a file has
 * no usable extension (a drag-drop of a blob, or a renamed file). Kept
 * deliberately small — only the MIME types browsers reliably set for
 * these formats. `application/x-ndjson` covers newline-delimited JSON.
 */
const IMPORT_MIME_MAP: Readonly<Record<string, SqlImportFormat>> = {
  'text/csv': 'csv',
  'application/csv': 'csv',
  'application/json': 'json',
  'text/json': 'json',
  'application/x-ndjson': 'json',
  'application/x-parquet': 'parquet',
  'application/vnd.apache.parquet': 'parquet',
};

/**
 * Native file-picker `accept` string for the SQL import inputs. Mirrors
 * the extension + MIME maps above so the keyboard picker advertises the
 * same formats `detectImportFormat` accepts at runtime.
 */
export const SQL_IMPORT_FILE_ACCEPT =
  '.csv,.json,.jsonl,.ndjson,.parquet,.pq,text/csv,application/csv,application/json,text/json,application/x-ndjson,application/x-parquet,application/vnd.apache.parquet';

/**
 * Detect the import format for a file from its name (extension first)
 * and, failing that, its MIME type. Returns `null` when neither yields a
 * supported format — the caller surfaces an "unsupported file" notice and
 * imports nothing. Pure: no IO, no engine.
 *
 *   - `data.CSV`            → `'csv'`   (case-insensitive)
 *   - `events.jsonl`        → `'json'`
 *   - `blob` + `text/csv`   → `'csv'`   (extension-less, MIME fallback)
 *   - `notes.txt`           → `null`    (unsupported)
 */
export function detectImportFormat(
  fileName: string,
  mimeType?: string | null
): SqlImportFormat | null {
  const dot = fileName.lastIndexOf('.');
  if (dot !== -1 && dot < fileName.length - 1) {
    const ext = fileName.slice(dot + 1).toLowerCase();
    const byExt = IMPORT_EXTENSION_MAP[ext];
    if (byExt !== undefined) return byExt;
  }
  if (typeof mimeType === 'string' && mimeType.length > 0) {
    // MIME types can carry a `; charset=…` suffix — match on the base.
    const base = mimeType.split(';', 1)[0]?.trim().toLowerCase() ?? '';
    const byMime = IMPORT_MIME_MAP[base];
    if (byMime !== undefined) return byMime;
  }
  return null;
}

/**
 * Derive a valid DuckDB table identifier from a file name. The result is
 * always non-empty and safe to splice into `CREATE TABLE <ident> AS …`
 * after double-quote escaping at the call site.
 *
 * Transform (in order):
 *
 *   1. Strip the directory path + the file extension (`a/b/Sales.csv`
 *      → `Sales`).
 *   2. Lower-case.
 *   3. Replace every run of non `[a-z0-9_]` characters with a single
 *      `_` (spaces, dots, unicode, punctuation all collapse).
 *   4. Trim leading/trailing `_`.
 *   5. Fall back to `table` when nothing survives (the result is empty).
 *   6. Prefix `t_` when the result starts with a digit (DuckDB
 *      identifiers may not begin with a digit). The `table` fallback
 *      never starts with a digit, so it is returned as-is.
 *
 * Examples:
 *
 *   - `Q1 Sales.csv`     → `q1_sales`
 *   - `2024-report.json` → `t_2024_report`
 *   - `café data.csv`    → `caf_data`
 *   - `🙂.csv`           → `table`  (nothing survives → fallback)
 *
 * The result is NOT collision-checked here — pair it with
 * {@link dedupeTableName} against the live table set.
 */
export function sanitizeTableName(fileName: string): string {
  // Strip any directory component first so a path separator never leaks
  // into the identifier.
  const base = fileName.split(/[\\/]/).pop() ?? fileName;
  const dot = base.lastIndexOf('.');
  const stem = dot > 0 ? base.slice(0, dot) : base;
  let cleaned = stem
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, '_')
    .replace(/^_+|_+$/g, '');
  if (cleaned.length === 0) cleaned = 'table';
  if (/^[0-9]/.test(cleaned)) cleaned = `t_${cleaned}`;
  return cleaned;
}

/**
 * Resolve a collision-free table name given the set of names already in
 * the database. Returns `name` unchanged when free; otherwise appends
 * the lowest available `_N` suffix starting at `_2`:
 *
 *   - `sales` (free)              → `sales`
 *   - `sales` (taken)             → `sales_2`
 *   - `sales`, `sales_2` (taken)  → `sales_3`
 *
 * Comparison is case-insensitive because DuckDB identifiers are
 * case-insensitive unless quoted-and-mixed; this avoids `Sales` and
 * `sales` silently clobbering one another. The returned name preserves
 * the lower-cased form produced by {@link sanitizeTableName}.
 */
export function dedupeTableName(
  name: string,
  existingNames: Iterable<string>
): string {
  const taken = new Set<string>();
  for (const existing of existingNames) {
    taken.add(existing.toLowerCase());
  }
  if (!taken.has(name.toLowerCase())) return name;
  for (let suffix = 2; ; suffix += 1) {
    const candidate = `${name}_${suffix}`;
    if (!taken.has(candidate.toLowerCase())) return candidate;
  }
}

/**
 * Validate a user-edited table name from the import preview modal.
 * Mirrors the contract DuckDB enforces on an unquoted identifier so the
 * modal can disable Import + show an inline hint live, BEFORE a bad name
 * reaches `CREATE TABLE`:
 *
 *   - non-empty after trimming
 *   - matches `^[A-Za-z_][A-Za-z0-9_]*$`
 *
 * Returns `true` only for a name safe to splice into the DDL.
 */
export function isValidTableName(name: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(name.trim());
}

/** UTF-8 byte count helper. Matches `utf8ByteLength` in httpWorkspaceSchema.ts. */
export { utf8ByteLength } from './utf8';

/**
 * Heuristic: does the SQL text contain a schema-changing (DDL) statement?
 * Used to auto-refresh the table browser + autocomplete after a run, so
 * a `CREATE TABLE` / `DROP` / `ATTACH` is reflected without a manual
 * Refresh. Line + block comments are stripped first so a keyword inside
 * a comment does not trigger a needless refresh; false positives here
 * are harmless (an extra `SHOW TABLES`), so the check stays deliberately
 * permissive rather than parsing the grammar.
 */
export function queryChangesSchema(sql: string): boolean {
  if (typeof sql !== 'string' || sql.length === 0) return false;
  const withoutComments = sql
    .replace(/--[^\n]*/g, ' ')
    .replace(/\/\*[\s\S]*?\*\//g, ' ');
  return /\b(create|drop|alter|attach|detach|truncate|rename)\b/i.test(
    withoutComments
  );
}

/**
 * Bucket a wall-clock duration into the closed-enum bucket. Used by
 * the telemetry helper + by tests verifying the bucketing contract.
 * `<0` is defensive — should never happen for a real Date.now() diff.
 */
export function bucketSqlDuration(durationMs: number): SqlDurationBucket {
  if (!Number.isFinite(durationMs) || durationMs < 0) return '<10ms';
  if (durationMs < 10) return '<10ms';
  if (durationMs < 100) return '<100ms';
  if (durationMs < 1_000) return '<1s';
  if (durationMs < 5_000) return '<5s';
  if (durationMs < 30_000) return '<30s';
  return '>=30s';
}

/**
 * One column in a result set. `type` carries the DuckDB SQL type
 * name as a string (e.g. `'INTEGER'`, `'VARCHAR'`, `'DOUBLE'`) so
 * the preview can render type chips alongside header cells.
 * When a result contains repeated column names, later occurrences
 * carry a collision-free `key` used to address row cells.
 */
export interface SqlColumnMetadata {
  name: string;
  type: string;
  key?: string;
}

/** Row property key for a column (`column.key ?? column.name`). */
export function columnKey(column: Pick<SqlColumnMetadata, 'name' | 'key'>): string {
  return column.key ?? column.name;
}

/** Column names that appear more than once in a result set. */
export function repeatedColumnNames(columns: ReadonlyArray<Pick<SqlColumnMetadata, 'name'>>): ReadonlySet<string> {
  const seen = new Set<string>();
  const repeated = new Set<string>();
  for (const column of columns) {
    if (seen.has(column.name)) repeated.add(column.name);
    else seen.add(column.name);
  }
  return repeated;
}

/**
 * Column names whose lowercase spelling collides with another column in the
 * result set (for example `id` and `id`, or `id` and `ID`).
 */
export function caseInsensitiveRepeatedColumnNames(
  columns: ReadonlyArray<Pick<SqlColumnMetadata, 'name'>>
): ReadonlySet<string> {
  const counts = new Map<string, number>();
  for (const column of columns) {
    const lower = column.name.toLowerCase();
    counts.set(lower, (counts.get(lower) ?? 0) + 1);
  }
  const repeated = new Set<string>();
  for (const column of columns) {
    if ((counts.get(column.name.toLowerCase()) ?? 0) > 1) repeated.add(column.name);
  }
  return repeated;
}

/** Whether every column key is non-empty and case-insensitively unique for DuckDB alias lists. */
export function canAliasKeysInDuckDb(keys: ReadonlyArray<string>): boolean {
  if (keys.length === 0) return false;
  const seen = new Set<string>();
  for (const key of keys) {
    if (key.length === 0) return false;
    const lower = key.toLowerCase();
    if (seen.has(lower)) return false;
    seen.add(lower);
  }
  return true;
}

/** Reads an own cell property from a row, preventing Object.prototype leakage on sparse rows. */
export function readRowCell(row: Readonly<Record<string, unknown>>, key: string): unknown {
  return Object.hasOwn(row, key) ? row[key] : undefined;
}

/**
 * Assigns collision-free `key`s to repeated column names while leaving unique
 * columns without a `key` property. Generated suffixes avoid colliding with any
 * existing column name or earlier generated key case-insensitively.
 */
export function assignColumnKeys<T extends SqlColumnMetadata>(columns: ReadonlyArray<T>): T[] {
  const seenExact = new Set<string>();
  const reservedLower = new Set<string>();
  let hasDuplicate = false;
  for (const column of columns) {
    if (seenExact.has(column.name)) hasDuplicate = true;
    else seenExact.add(column.name);
    reservedLower.add(column.name.toLowerCase());
  }
  if (!hasDuplicate) {
    return columns.map((column) => {
      if (!('key' in column)) return column;
      const { key: _ignored, ...rest } = column;
      return rest as T;
    });
  }
  const usedExact = new Set<string>();
  const usedLower = new Set<string>();
  return columns.map((column) => {
    if (!usedExact.has(column.name)) {
      usedExact.add(column.name);
      usedLower.add(column.name.toLowerCase());
      if (!('key' in column)) return column;
      const { key: _ignored, ...rest } = column;
      return rest as T;
    }
    let suffix = 1;
    let candidate = `${column.name}_${suffix}`;
    while (reservedLower.has(candidate.toLowerCase()) || usedLower.has(candidate.toLowerCase())) {
      suffix += 1;
      candidate = `${column.name}_${suffix}`;
    }
    usedLower.add(candidate.toLowerCase());
    return { ...column, key: candidate };
  });
}

/** Builds a row object positionally from `keys` and `values`, safely handling `__proto__`. */
export function rowFromValues(keys: ReadonlyArray<string>, values: ReadonlyArray<unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (let index = 0; index < keys.length; index += 1) {
    const key = keys[index]!;
    const value = values[index];
    if (key === '__proto__') {
      Object.defineProperty(out, key, { value, enumerable: true, writable: true, configurable: true });
    } else {
      out[key] = value;
    }
  }
  return out;
}

/**
 * A query the user has authored. Mirrors `HttpRequestV1` shape.
 */
export interface SqlQueryV1 {
  /** Hard-coded `1`. `parseSqlQuery` rejects any other value. */
  version: 1;
  /** UUIDv4 from `crypto.randomUUID()`. */
  id: string;
  /** User-editable label shown in the query list. */
  name: string;
  /** Query text. Capped at `MAX_QUERY_BYTES`. */
  query: string;
  /** Optional per-query timeout override. Capped at `MAX_QUERY_TIMEOUT_MS`. */
  timeoutMs?: number;
  /** `scratch` for an unsaved scratch (Scratch N); absent for a saved query. */
  kind?: 'scratch';
  /** Saved-queries folder; absent means unfiled. */
  folder?: string;
  /** Saved database connection the query runs on; absent means Local DuckDB. */
  connectionId?: string;
  /** Relative `.lingua/sql/*.sql` source path when synced with a project; updates re-sync in place. */
  projectSourcePath?: string;
  /** Project root identifier owning `projectSourcePath`, so separate projects never collide. */
  projectSourceRoot?: string;
  /** Deterministic fingerprint of the last synced disk file for 3-way re-import checks. */
  projectSourceHash?: string;
  /** Hash of the whole project file at the last sync, so an edit to masked text shows. */
  projectSourceFileHash?: string;
  /** ISO timestamp (millisecond precision). */
  createdAt: string;
  updatedAt: string;
}

/** Longest folder name a saved query may carry. */
export const MAX_SQL_FOLDER_LENGTH = 64;

/** The phases of one statement, in the order they run. */
export const SQL_PHASES = ['plan', 'execute', 'fetch'] as const;
export type SqlPhase = (typeof SQL_PHASES)[number];

/** Milliseconds per phase of one statement: only the phases its engine measured apart. */
export type SqlPhaseTimings = Partial<Record<SqlPhase, number>>;

/**
 * Rounds measured phases and drops the rest. Fewer than two phases split
 * nothing, so they come back undefined and the total stands alone.
 */
export function sqlPhaseTimings(measured: Partial<Record<SqlPhase, unknown>>): SqlPhaseTimings | undefined {
  const timings: SqlPhaseTimings = {};
  for (const phase of SQL_PHASES) {
    const ms = measured[phase];
    if (typeof ms === 'number' && Number.isFinite(ms) && ms >= 0) timings[phase] = Math.round(ms);
  }
  const values = Object.values(timings);
  // Two phases split the total; all of them under half a millisecond split nothing.
  return values.length >= 2 && values.some((ms) => ms > 0) ? timings : undefined;
}

/**
 * The execution result. Mirrors `HttpResponseV1` shape; the
 * `status` field is the SqlQueryStatus closed enum.
 */
export interface SqlResponseV1 {
  /** Hard-coded `1`. `parseSqlResponse` rejects any other value. */
  version: 1;
  /** Closed-enum outcome. */
  status: SqlQueryStatus;
  /**
   * Row preview as JSON-serialisable values. Cell values are the
   * direct JSON projection of the DuckDB row (numbers stay numbers;
   * strings stay strings; BigInts come back as strings to preserve
   * precision when serialised; null is null). Capped at
   * `MAX_RESULT_ROWS` entries and `MAX_RESULT_PREVIEW_BYTES` total.
   */
  rows: ReadonlyArray<Readonly<Record<string, unknown>>>;
  /** Column metadata for the result set. Empty for DDL / 0-row results. */
  columns: ReadonlyArray<SqlColumnMetadata>;
  /**
   * Row count from DuckDB. Equals `rows.length` for results under the
   * cap; exceeds it when `tooLarge: true`. It is the exact total, or a
   * lower bound when `rowCountIsLowerBound` is set.
   */
  rowCount: number;
  /** Wall-clock duration from execute call to settle, in ms. */
  durationMs: number;
  /** Set when the result hit `MAX_RESULT_ROWS` or `MAX_RESULT_PREVIEW_BYTES`. */
  tooLarge: boolean;
  /**
   * Set when reading stopped at the row window, so `rowCount` is a lower
   * bound ("≥ N") rather than the exact total.
   */
  rowCountIsLowerBound?: boolean;
  /**
   * Statements in the piece of SQL that produced this response. The
   * workspace now runs statements one at a time (1); responses saved
   * before that may hold several, shown as the "N statements executed" badge.
   */
  statementCount: number;
  /** ISO timestamp the response was recorded. */
  recordedAt: string;
  /**
   * Diagnostic message for the failure statuses
   * (`sql-error` / `timeout` / `too-large` / `engine-load-failed`).
   * Absent on `success` (where rows + rowCount carry the signal).
   */
  errorMessage?: string;
  /** Engine that produced the response; absent means Local DuckDB. */
  engine?: SqlEngineKind;
  /** True when the response came from a saved or session connection (including a `.duckdb` file connection). */
  fromConnection?: boolean;
  /** Plan, execute and fetch milliseconds, when the engine measured them apart. */
  phases?: SqlPhaseTimings;
}

/** A result that came from a database connection rather than the local engine. */
export function isRemoteSqlResponse(response: Pick<SqlResponseV1, 'engine' | 'fromConnection'>): boolean {
  return response.fromConnection === true || (response.engine !== undefined && response.engine !== 'duckdb');
}

// ---------------------------------------------------------------------------
// Parsers — defense in depth at the localStorage rehydrate boundary.
// ---------------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isSqlQueryStatus(value: unknown): value is SqlQueryStatus {
  return (
    typeof value === 'string' &&
    (SQL_QUERY_STATUSES as readonly string[]).includes(value)
  );
}

function parseColumn(value: unknown): SqlColumnMetadata | null {
  if (!isRecord(value)) return null;
  if (typeof value.name !== 'string') return null;
  if (typeof value.type !== 'string') return null;
  if (value.key !== undefined && typeof value.key !== 'string') return null;
  const key = value.key !== undefined && value.key !== value.name ? value.key : undefined;
  return key !== undefined ? { name: value.name, type: value.type, key } : { name: value.name, type: value.type };
}

function parseRow(value: unknown): Record<string, unknown> | null {
  if (!isRecord(value)) return null;
  // Preserve every key/value pair. No deep validation — cell values
  // are arbitrary JSON-serialisable shapes (numbers, strings, null,
  // arrays, nested objects). The capsule sanitiser does the
  // PII-defense pass at export time.
  return { ...value };
}

/**
 * Strict parser for a persisted query. Returns `null` on ANY shape
 * mismatch so the rehydrate path drops invalid entries silently.
 */
export function parseSqlQuery(value: unknown): SqlQueryV1 | null {
  if (!isRecord(value)) return null;
  if (value.version !== 1) return null;
  if (typeof value.id !== 'string' || value.id.length === 0) return null;
  if (typeof value.name !== 'string') return null;
  // Query text can be empty on a blank-template query.
  if (typeof value.query !== 'string') return null;
  if (utf8ByteLength(value.query) > MAX_QUERY_BYTES) return null;
  if (typeof value.createdAt !== 'string') return null;
  if (typeof value.updatedAt !== 'string') return null;
  let timeoutMs: number | undefined;
  if (value.timeoutMs !== undefined) {
    if (typeof value.timeoutMs !== 'number') return null;
    if (!Number.isFinite(value.timeoutMs)) return null;
    if (value.timeoutMs <= 0) return null;
    timeoutMs = Math.min(value.timeoutMs, MAX_QUERY_TIMEOUT_MS);
  }
  // Unknown kinds and malformed folders fall back to a plain saved query.
  const folder =
    typeof value.folder === 'string' && value.folder.trim().length > 0
      ? value.folder.trim().slice(0, MAX_SQL_FOLDER_LENGTH)
      : undefined;
  const projectSourcePath =
    typeof value.projectSourcePath === 'string' &&
    value.projectSourcePath.length <= 256 &&
    /^\.lingua\/sql\/[^/\\]+\.sql$/iu.test(value.projectSourcePath) &&
    value.projectSourcePath.toLowerCase() !== '.lingua/sql/..sql'
      ? value.projectSourcePath
      : undefined;
  const projectSourceRoot =
    typeof value.projectSourceRoot === 'string' &&
    value.projectSourceRoot.length > 0 &&
    value.projectSourceRoot.length <= 1024
      ? value.projectSourceRoot
      : undefined;
  const projectSourceHash =
    typeof value.projectSourceHash === 'string' && /^[0-9a-f]{16}$/u.test(value.projectSourceHash)
      ? value.projectSourceHash
      : undefined;
  const projectSourceFileHash =
    typeof value.projectSourceFileHash === 'string' && /^[0-9a-f]{64}$/u.test(value.projectSourceFileHash)
      ? value.projectSourceFileHash
      : undefined;
  return {
    version: 1,
    id: value.id,
    name: value.name,
    query: value.query,
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    ...(value.kind === 'scratch' ? { kind: 'scratch' as const } : {}),
    ...(folder !== undefined ? { folder } : {}),
    ...(typeof value.connectionId === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(value.connectionId)
      ? { connectionId: value.connectionId }
      : {}),
    ...(projectSourcePath !== undefined ? { projectSourcePath } : {}),
    ...(projectSourceRoot !== undefined ? { projectSourceRoot } : {}),
    ...(projectSourceHash !== undefined ? { projectSourceHash } : {}),
    ...(projectSourceFileHash !== undefined ? { projectSourceFileHash } : {}),
    createdAt: value.createdAt,
    updatedAt: value.updatedAt,
  };
}

/**
 * Strict parser for a persisted response. Same null-on-mismatch
 * discipline as `parseSqlQuery`.
 */
export function parseSqlResponse(value: unknown): SqlResponseV1 | null {
  if (!isRecord(value)) return null;
  if (value.version !== 1) return null;
  if (!isSqlQueryStatus(value.status)) return null;
  if (!Array.isArray(value.rows)) return null;
  if (value.rows.length > MAX_RESULT_ROWS) return null;
  const rows: Record<string, unknown>[] = [];
  let previewBytes = 0;
  for (const raw of value.rows) {
    const parsed = parseRow(raw);
    if (parsed === null) return null;
    let serialised: string;
    try {
      serialised = JSON.stringify(parsed);
    } catch {
      return null;
    }
    previewBytes += utf8ByteLength(serialised);
    if (previewBytes > MAX_RESULT_PREVIEW_BYTES) return null;
    rows.push(parsed);
  }
  if (!Array.isArray(value.columns)) return null;
  const columns: SqlColumnMetadata[] = [];
  const seenKeys = new Set<string>();
  for (const raw of value.columns) {
    const parsed = parseColumn(raw);
    if (parsed === null) return null;
    const key = columnKey(parsed);
    if (seenKeys.has(key)) return null;
    seenKeys.add(key);
    columns.push(parsed);
  }
  if (
    typeof value.rowCount !== 'number' ||
    !Number.isFinite(value.rowCount) ||
    value.rowCount < 0
  ) {
    return null;
  }
  if (value.rowCount < rows.length) return null;
  if (
    typeof value.durationMs !== 'number' ||
    !Number.isFinite(value.durationMs) ||
    value.durationMs < 0
  ) {
    return null;
  }
  if (typeof value.tooLarge !== 'boolean') return null;
  const rowCountIsLowerBound = value.rowCountIsLowerBound === true;
  if (
    typeof value.statementCount !== 'number' ||
    !Number.isFinite(value.statementCount) ||
    value.statementCount < 0
  ) {
    return null;
  }
  if (typeof value.recordedAt !== 'string') return null;
  let errorMessage: string | undefined;
  if (value.errorMessage !== undefined) {
    if (typeof value.errorMessage !== 'string') return null;
    errorMessage = value.errorMessage;
  }
  const phases = isRecord(value.phases) ? sqlPhaseTimings(value.phases) : undefined;
  return {
    version: 1,
    status: value.status,
    rows,
    columns,
    rowCount: value.rowCount,
    durationMs: value.durationMs,
    tooLarge: value.tooLarge,
    ...(rowCountIsLowerBound ? { rowCountIsLowerBound } : {}),
    statementCount: value.statementCount,
    recordedAt: value.recordedAt,
    ...(errorMessage !== undefined ? { errorMessage } : {}),
    ...(isSqlRemoteEngine(value.engine) ? { engine: value.engine } : {}),
    ...(value.fromConnection === true ? { fromConnection: true } : {}),
    ...(phases ? { phases } : {}),
  };
}

/**
 * Helper: build a fresh `SqlQueryV1` with sensible defaults. Used
 * by the "New query" affordance in the UI.
 */
export function createBlankSqlQuery(options: {
  id: string;
  name?: string;
  query?: string;
  now?: string;
  kind?: 'scratch';
}): SqlQueryV1 {
  const now = options.now ?? new Date().toISOString();
  return {
    version: 1,
    id: options.id,
    name: options.name ?? '',
    query: options.query ?? '',
    ...(options.kind ? { kind: options.kind } : {}),
    createdAt: now,
    updatedAt: now,
  };
}
