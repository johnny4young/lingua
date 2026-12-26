/**
 * What every engine session gives the SQL host, and the error classification
 * both the desktop host and the browser's HTTP engines use. No Node APIs, so
 * the web build runs the HTTP engines on the same contract.
 */

import type { SqlRemoteEngine } from './sqlConnections';
import type { SqlDbFixHint, SqlDbIntrospect, SqlDbIntrospectResult } from './sqlDb';
import { sqlPhaseTimings, type SqlColumnMetadata, type SqlPhaseTimings } from './sqlWorkspace';
import { ROW_EDIT_BUDGET_MS, type RowEditFailure, type RowEditStatement } from './sqlRowEdits';

/** A failure the renderer can act on: the step a connect failed at and the fix to show. */
export interface SqlDriverError {
  message: string;
  /** Step a test failed at. */
  step?: 'tcp' | 'ssh' | 'tls' | 'auth' | 'server' | 'file';
  fix?: SqlDbFixHint;
}

/** A connect failure whose step and fix are already known, as an HTTP engine's refused token. */
export class SqlConnectError extends Error {
  constructor(
    message: string,
    readonly detail: Required<Pick<SqlDriverError, 'step' | 'fix'>>
  ) {
    super(message);
  }
}

/** An edit transaction that rolled back: a change that would touch no row or several, or one past its budget. */
export class EditFailedError extends Error {
  constructor(readonly failure: RowEditFailure) {
    super(
      failure.kind === 'conflict'
        ? `Change ${failure.change} would touch ${failure.touched} rows instead of one: the table changed since it was read, so nothing was saved.`
        : 'Applying the changes took too long, so nothing was saved.'
    );
  }
}

/** Seconds an edit waits on another session's lock before its transaction rolls back. */
export const EDIT_LOCK_WAIT_S = 10;

/** Throws once an edit transaction runs past its budget, so it rolls back instead of committing after main gave up. */
export function editDeadline(now: () => number = Date.now): () => void {
  const end = now() + ROW_EDIT_BUDGET_MS;
  return () => {
    if (now() > end) throw new EditFailedError({ kind: 'too-slow' });
  };
}

/** Checks one statement's row count inside an edit transaction. */
export function expectOneRow(index: number, touched: number | null | undefined): void {
  if (touched !== 1) throw new EditFailedError({ kind: 'conflict', change: index + 1, touched: Number(touched ?? 0) });
}

export interface DriverRows {
  columns: SqlColumnMetadata[];
  /** Rows a write touched, when the statement returned no result set. */
  affectedRows?: number;
  /** Time `run` spent preparing the statement, for an engine that prepares apart from running it. */
  planMs?: number;
  /** Every row was read before `run` resolved, so reading pages measures no engine time. */
  buffered?: true;
  /** `performance.now()` when the statement went out, for a `run` that opens a transaction first. */
  sentAt?: number;
  /** Reads up to `limit` more rows in engine order; `done` when there are none left. */
  next(limit: number): Promise<{ rows: Array<Record<string, unknown>>; done: boolean }>;
  close(): Promise<void>;
}

export interface DriverSession {
  version(): Promise<string>;
  run(sql: string, options: { readWrite: boolean }): Promise<DriverRows>;
  /** Stops the running statement from a side connection; false when the engine cannot. */
  cancel(): Promise<boolean>;
  /** Rows the planner expects a statement to touch, or null. Never executes it. */
  estimateRows(sql: string): Promise<number | null>;
  /** What unqualified names resolve against on this session: database, search path, role, temporary tables. */
  nameContext?(): Promise<string>;
  tls?(): { subject?: string; validTo?: string } | undefined;
  /** False when the session ended up without TLS, as prefer allows. */
  encrypted?(): boolean;
  /** One level of the catalog, read with the engine's own catalog queries. */
  introspect(request: SqlDbIntrospect): Promise<SqlDbIntrospectResult>;
  /** Runs every statement in one transaction; each must touch exactly one row, or all of them roll back. */
  applyEdits(statements: ReadonlyArray<RowEditStatement>): Promise<void>;
  /** Calls `listener` when the connection drops on its own, as when its tunnel closes. */
  onLost?(listener: () => void): void;
  close(): Promise<void>;
}

/** An open result: rows read from the engine but not yet sent, and whether the engine has more. */
export interface RowPager {
  rows: DriverRows;
  pending: Array<Record<string, unknown>>;
  done: boolean;
}

const READ_BATCH = 500;

/** Rows read in full before `run` returns, served in pages. */
export function wholeRows(columns: SqlColumnMetadata[], rows: Array<Record<string, unknown>>, affectedRows?: number): DriverRows {
  let left = rows;
  return {
    columns,
    ...(affectedRows !== undefined ? { affectedRows } : {}),
    buffered: true,
    async next(limit) {
      const page = left.slice(0, limit);
      left = left.slice(page.length);
      return { rows: page, done: left.length === 0 };
    },
    async close() {
      left = [];
    },
  };
}

/**
 * Times one run: start it before `run`, call `ran` once `run` returns, and
 * `phases` once the first page is read. Execute is `run` from the statement's
 * send, less any plan time;
 * a buffered result or one without columns has no fetch.
 */
export function runClock() {
  const start = performance.now();
  let ran = start;
  return {
    ran: () => {
      ran = performance.now();
    },
    phases: (rows: Pick<DriverRows, 'columns' | 'planMs' | 'buffered' | 'sentAt'>): SqlPhaseTimings | undefined =>
      sqlPhaseTimings({
        plan: rows.planMs,
        execute: Math.max(0, ran - (rows.sentAt ?? start) - (rows.planMs ?? 0)),
        fetch: rows.buffered || rows.columns.length === 0 ? undefined : performance.now() - ran,
      }),
  };
}

/** Fills a page within `maxRows` and `maxBytes`, keeping what did not fit for the next one. */
export async function readRowPage(
  run: RowPager,
  maxRows: number,
  maxBytes: number,
  cells: (row: Record<string, unknown>) => Record<string, unknown>,
  size: (row: Record<string, unknown>) => number
): Promise<{ rows: Array<Record<string, unknown>>; done: boolean; bytes: number }> {
  const rows: Array<Record<string, unknown>> = [];
  let bytes = 0;
  while (rows.length < maxRows) {
    if (run.pending.length === 0) {
      if (run.done) break;
      const page = await run.rows.next(Math.min(READ_BATCH, maxRows - rows.length));
      run.pending = page.rows.map(cells);
      run.done = page.done;
      if (run.pending.length === 0) break;
    }
    const row = run.pending[0]!;
    const rowSize = size(row);
    if (rows.length > 0 && bytes + rowSize > maxBytes) break;
    rows.push(row);
    bytes += rowSize;
    run.pending.shift();
  }
  return { rows, done: run.done && run.pending.length === 0, bytes };
}

const TLS_UNTRUSTED = new Set([
  'SELF_SIGNED_CERT_IN_CHAIN',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'CERT_HAS_EXPIRED',
  'CERT_UNTRUSTED',
]);
const AUTH_CODES = new Set(['28P01', '28000', 'ER_ACCESS_DENIED_ERROR', 'ER_DBACCESS_DENIED_ERROR']);
const DATABASE_CODES = new Set(['3D000', 'ER_BAD_DB_ERROR']);
const UNREACHABLE = new Set(['ECONNREFUSED', 'ETIMEDOUT', 'EHOSTUNREACH', 'ENETUNREACH', 'ECONNRESET']);

/** Names the step a connect failed at, and the fix to show, from a driver error. */
export function classifyConnectError(err: unknown): SqlDriverError {
  if (err instanceof SqlConnectError) return { message: err.message, ...err.detail };
  const record = (err ?? {}) as { code?: unknown; message?: unknown };
  const code = typeof record.code === 'string' ? record.code : '';
  const message = typeof record.message === 'string' ? record.message : String(err);
  if (TLS_UNTRUSTED.has(code) || /self[- ]signed certificate|unable to verify the first certificate|certificate has expired/i.test(message)) {
    return { message, step: 'tls', fix: 'tls-untrusted' };
  }
  if (code === 'ERR_TLS_CERT_ALTNAME_INVALID' || /Hostname\/IP does not match certificate/i.test(message)) return { message, step: 'tls', fix: 'tls-hostname' };
  if (/does not support SSL|SSL connection is required|server does not allow insecure/i.test(message)) {
    return { message, step: 'tls', fix: 'tls-unsupported' };
  }
  // SQL Server reports a missing database as a failed login too, so the database check comes first.
  if (DATABASE_CODES.has(code) || /Cannot open database|Database \S+ does not exist|UNKNOWN_DATABASE/i.test(message)) return { message, step: 'auth', fix: 'database' };
  if (AUTH_CODES.has(code) || /password authentication failed|Access denied for user|Login failed for user|Authentication failed|AUTHENTICATION_FAILED/i.test(message)) {
    return { message, step: 'auth', fix: 'auth' };
  }
  if (/password must be a string|no password|client password must be/i.test(message)) {
    return { message, step: 'auth', fix: 'password-needed' };
  }
  if (UNREACHABLE.has(code) || /\b(?:ECONNREFUSED|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH)\b/.test(message)) return { message, step: 'tcp', fix: 'unreachable' };
  return { message, step: 'server', fix: 'unknown' };
}

interface DriverErrorLike {
  name?: unknown;
  code?: unknown;
  errno?: unknown;
  sqlState?: unknown;
  type?: unknown;
  message?: unknown;
  cause?: unknown;
}

const asErrorLike = (err: unknown): DriverErrorLike => (err && typeof err === 'object' ? (err as DriverErrorLike) : {});
const errorText = (err: unknown): string => {
  const message = asErrorLike(err).message;
  return typeof message === 'string' ? message : String(err ?? '');
};

/**
 * True only when the database engine itself confirmed it aborted the statement.
 * Engines that cannot confirm server-side abort over HTTP or in-process (SQLite, libSQL, D1) return false.
 */
export function isConfirmedServerCancel(engine: SqlRemoteEngine | undefined, err: unknown): boolean {
  const record = asErrorLike(err);
  const code = typeof record.code === 'string' || typeof record.code === 'number' ? String(record.code) : '';
  const errno = typeof record.errno === 'number' ? record.errno : undefined;
  const sqlState = typeof record.sqlState === 'string' ? record.sqlState : '';
  const type = typeof record.type === 'string' ? record.type : '';
  const message = errorText(err);

  switch (engine) {
    case 'postgres':
    case 'neon':
      return code === '57014' || /canceling statement due to (?:user request|statement timeout)/i.test(message);
    case 'mysql':
      return code === 'ER_QUERY_INTERRUPTED' || errno === 1317 || sqlState === '70100' || /query execution was interrupted/i.test(message);
    case 'sqlserver':
      return code === 'ECANCEL';
    case 'clickhouse':
      return code === '394' || type === 'QUERY_WAS_CANCELLED' || /\bQUERY_WAS_CANCELLED\b/.test(message);
    case 'duckdb':
      return /^Interrupt Error:|The DuckDB query was cancelled\./i.test(message);
    case 'sqlite':
    case 'libsql':
    case 'd1':
    default:
      return false;
  }
}

const hasAbortMarker = (err: unknown): boolean => {
  const record = asErrorLike(err);
  return (
    record.name === 'AbortError' ||
    record.code === 'ABORT_ERR' ||
    // @clickhouse/client rejects aborted requests with a plain Error carrying this exact message.
    (record.name === 'Error' && record.code === undefined && record.message === 'The user aborted a request.')
  );
};

/** True when an error (or its cause) represents a client-side AbortController cancellation. */
export function isClientAbortError(err: unknown): boolean {
  return hasAbortMarker(err) || hasAbortMarker(asErrorLike(err).cause);
}

const LOST_CONNECTION_CODES = new Set([
  'ECONNRESET',
  'ETIMEDOUT',
  'EPIPE',
  'PROTOCOL_CONNECTION_LOST',
  'PROTOCOL_ENQUEUE_AFTER_FATAL_ERROR',
  'ESOCKET',
  'ECLOSE',
  'ETIMEOUT',
  'CR_SERVER_LOST',
  'CR_SERVER_GONE_ERROR',
  '57P01',
  '57P02',
  '57P03',
  '08000',
  '08003',
  '08006',
  '08P01',
]);

const LOST_CONNECTION_MESSAGE =
  /connection terminated unexpectedly|connection lost|socket hang up|server closed the connection|client has encountered a connection error|no answer from the server/i;

/** True when a mid-flight transport or server-shutdown error dropped an active connection. */
export function isLostConnectionError(err: unknown): boolean {
  if (err instanceof SqlConnectError) return err.detail.step === 'tcp';
  const record = asErrorLike(err);
  const code = typeof record.code === 'string' ? record.code : '';
  const cause = record.cause;
  if (cause instanceof SqlConnectError && cause.detail.step === 'tcp') return true;
  const causeCode = typeof asErrorLike(cause).code === 'string' ? String(asErrorLike(cause).code) : '';
  if (LOST_CONNECTION_CODES.has(code) || LOST_CONNECTION_CODES.has(causeCode)) return true;
  if (LOST_CONNECTION_MESSAGE.test(errorText(err))) return true;
  return cause !== undefined && cause !== err && LOST_CONNECTION_MESSAGE.test(errorText(cause));
}
