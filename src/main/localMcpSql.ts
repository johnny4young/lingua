import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import type { LocalMcpApprovalPreview } from '../shared/localMcp';
import {
  containsRemoteTableCall,
  MAX_CROSS_SOURCE_BYTES,
  MAX_CROSS_SOURCE_ROWS,
  resolveConnectionByTarget,
  validateRemoteSubquery,
} from '../shared/sqlCrossSource';
import type { SqlColumnMetadata } from '../shared/sqlWorkspace';
import type { SqlDbService } from './sqlDbService';
import type { SqlLocalService } from './sqlLocal/service';

export const MAX_MCP_SQL_CHARS = 65_536;
export const DEFAULT_MCP_SQL_MAX_ROWS = 100;
export const MAX_MCP_SQL_ROWS = 1_000;
const MAX_MCP_SQL_BYTES = 512 * 1024;
export const DEFAULT_MCP_SQL_TIMEOUT_MS = 10_000;
export const MAX_MCP_SQL_TIMEOUT_MS = 30_000;

const FETCH_PAGE_ROWS = 250;
const FETCH_PAGE_BYTES = 256 * 1024;

const BLOCKED_DUCKDB_EXACT = new Set(['query', 'query_table', 'current_setting', 'getenv']);

function isBlockedDuckDbIdentifier(name: string): boolean {
  const lower = name.toLowerCase();
  return (
    lower.startsWith('duckdb_') || lower.startsWith('pragma_') || BLOCKED_DUCKDB_EXACT.has(lower)
  );
}

/**
 * Lexes DuckDB SQL (skipping single-quoted strings, dollar-quoted strings,
 * `--` comments, and nested `/* ... *\/` comments) and returns the first
 * blocked introspection view/table/function identifier, or `null` when clean.
 */
export function findBlockedDuckDbIntrospection(sql: string): string | null {
  const n = sql.length;
  let i = 0;

  while (i < n) {
    const ch = sql[i]!;
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    if (ch === '-' && sql[i + 1] === '-') {
      const nl = sql.indexOf('\n', i + 2);
      i = nl < 0 ? n : nl + 1;
      continue;
    }
    if (ch === '/' && sql[i + 1] === '*') {
      let depth = 1;
      i += 2;
      while (i < n && depth > 0) {
        if (sql[i] === '/' && sql[i + 1] === '*') {
          depth += 1;
          i += 2;
        } else if (sql[i] === '*' && sql[i + 1] === '/') {
          depth -= 1;
          i += 2;
        } else {
          i += 1;
        }
      }
      continue;
    }
    if (
      (ch === 'E' || ch === 'e' || ch === 'B' || ch === 'b' || ch === 'X' || ch === 'x') &&
      sql[i + 1] === "'"
    ) {
      const backslashEscapes = ch === 'E' || ch === 'e';
      i += 2;
      while (i < n) {
        if (backslashEscapes && sql[i] === '\\') {
          i += 2;
          continue;
        }
        if (sql[i] === "'") {
          if (sql[i + 1] === "'") {
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }
    if (ch === "'") {
      i += 1;
      while (i < n) {
        if (sql[i] === "'") {
          if (sql[i + 1] === "'") {
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }
    if (ch === '$') {
      const match = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(sql.slice(i));
      if (match) {
        const tag = match[0];
        const close = sql.indexOf(tag, i + tag.length);
        if (close >= 0) {
          i = close + tag.length;
          continue;
        }
      }
    }
    if (ch === '"' || ch === '`') {
      const quote = ch;
      i += 1;
      let ident = '';
      while (i < n) {
        if (sql[i] === quote) {
          if (sql[i + 1] === quote) {
            ident += quote;
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        ident += sql[i]!;
        i += 1;
      }
      if (isBlockedDuckDbIdentifier(ident)) return ident;
      continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      const start = i;
      i += 1;
      while (i < n && /[A-Za-z0-9_$]/.test(sql[i]!)) i += 1;
      const word = sql.slice(start, i);
      if (isBlockedDuckDbIdentifier(word)) return word;
      continue;
    }
    i += 1;
  }

  return null;
}

function expandLocalPrefixes(prefixes: ReadonlyArray<string | null | undefined>): string[] {
  const expanded = new Set<string>();
  for (const raw of prefixes) {
    if (!raw) continue;
    const trimmed = raw.trim().replace(/[\\/]+$/, '');
    if (trimmed.length < 2) continue;
    expanded.add(trimmed);
    const posix = trimmed.replace(/\\/g, '/');
    expanded.add(posix);
    if (posix.startsWith('/')) {
      expanded.add(`file://${posix}`);
    } else if (/^[A-Za-z]:\//.test(posix)) {
      expanded.add(`file:///${posix}`);
      expanded.add(posix.replace(/\//g, '\\'));
    }
  }
  return [...expanded].sort((left, right) => right.length - left.length);
}

function scrubKnownPrefixes(
  text: string,
  prefixes: readonly string[]
): { value: string; changed: boolean } {
  let out = text;
  let changed = false;
  for (const prefix of prefixes) {
    if (!out.includes(prefix)) continue;
    let cursor = 0;
    let next = '';
    while (cursor < out.length) {
      const idx = out.indexOf(prefix, cursor);
      if (idx < 0) {
        next += out.slice(cursor);
        break;
      }
      const after = out[idx + prefix.length];
      const boundary = after === undefined || /[\s/\\'",;:)\]}?]/.test(after);
      if (boundary) {
        next += `${out.slice(cursor, idx)}<redacted-path>`;
        cursor = idx + prefix.length;
        changed = true;
      } else {
        next += out.slice(cursor, idx + 1);
        cursor = idx + 1;
      }
    }
    out = next;
  }
  return { value: out, changed };
}

function redactNestedValue(
  value: unknown,
  prefixes: readonly string[],
  markRedacted: () => void
): unknown {
  if (typeof value === 'string') {
    const scrubbed = scrubKnownPrefixes(value, prefixes);
    if (scrubbed.changed) markRedacted();
    return scrubbed.value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactNestedValue(item, prefixes, markRedacted));
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      const scrubbedKey = scrubKnownPrefixes(key, prefixes);
      if (scrubbedKey.changed) markRedacted();
      out[scrubbedKey.value] = redactNestedValue(entry, prefixes, markRedacted);
    }
    return out;
  }
  return value;
}

/**
 * Surgically scrubs only known local path prefixes from DuckDB columns and cell
 * values (including nested lists/structs) so valid query data such as `/api/users`
 * survives unchanged.
 */
export function redactDuckDbSqlOutput(
  columns: ReadonlyArray<SqlColumnMetadata>,
  rows: ReadonlyArray<Record<string, unknown>>,
  localPrefixes: ReadonlyArray<string | null | undefined>
): {
  readonly columns: SqlColumnMetadata[];
  readonly rows: Array<Record<string, unknown>>;
  readonly redacted: boolean;
} {
  const prefixes = expandLocalPrefixes(localPrefixes);
  if (prefixes.length === 0) {
    return {
      columns: [...columns],
      rows: [...rows],
      redacted: false,
    };
  }
  let redacted = false;
  const mark = () => {
    redacted = true;
  };

  const nextColumns = columns.map((col) => {
    const scrubbed = scrubKnownPrefixes(col.name, prefixes);
    if (scrubbed.changed) mark();
    return scrubbed.changed ? { ...col, name: scrubbed.value } : col;
  });

  const nextRows = rows.map((row) => {
    const nextRow: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(row)) {
      const scrubbedKey = scrubKnownPrefixes(key, prefixes);
      if (scrubbedKey.changed) mark();
      nextRow[scrubbedKey.value] = redactNestedValue(value, prefixes, mark);
    }
    return nextRow;
  });

  return { columns: nextColumns, rows: nextRows, redacted };
}

/** Scrubs host paths, home directories, DSNs, and credential pairs from SQL errors. */
export function sanitizeSqlErrorMessage(
  message: string,
  localPrefixes: ReadonlyArray<string | null | undefined> = []
): string {
  const prefixes = expandLocalPrefixes([homedir(), ...localPrefixes]);
  let text = scrubKnownPrefixes(message, prefixes).value;
  text = text.replace(
    /\b(?:postgres(?:ql)?|mysql|mariadb|sqlserver|mssql|clickhouse|libsql|https?):\/\/[^\s'"<>]+/gi,
    '<redacted-dsn>'
  );
  text = text.replace(
    /\b(?:password|passwd|pwd|secret|token|apikey|api_key)\s*[:=]\s*[^\s;,'"]+/gi,
    '<redacted-credential>'
  );
  text = text.replace(/[A-Za-z]:\\[^\s'"<>]+/g, '<redacted-path>');
  text = text.replace(
    /(?:^|[\s'":(])\/(?:Users|home|private|var|tmp|etc|opt|Volumes|Library|root)(?:\/[^\s'"<>),;]*)*/g,
    (match) => `${match[0] === '/' ? '' : match[0]}<redacted-path>`
  );
  return text.slice(0, 500);
}

export type PreparedLocalMcpSqlPlan =
  | {
      readonly kind: 'connection';
      readonly connectionId: string;
      readonly targetLabel: string;
      readonly engine: string;
      readonly filePath?: string;
      readonly sql: string;
      readonly maxRows: number;
      readonly timeoutMs: number;
    }
  | {
      readonly kind: 'local';
      readonly expectedEngineId: string;
      readonly targetLabel: 'Local DuckDB';
      readonly engine: 'duckdb';
      readonly sql: string;
      readonly maxRows: number;
      readonly timeoutMs: number;
    };

export type PrepareLocalMcpSqlResult =
  | {
      readonly ok: true;
      readonly plan: PreparedLocalMcpSqlPlan;
      readonly preview: Extract<
        LocalMcpApprovalPreview,
        { readonly tool: 'lingua_run_sql_readonly' }
      >;
    }
  | { readonly ok: false; readonly message: string };

export async function prepareLocalMcpSql(args: {
  readonly sql: string;
  readonly connection?: string;
  readonly maxRows: number;
  readonly timeoutMs: number;
  readonly ownerId: number;
  readonly sqlDbService: SqlDbService | null;
  readonly sqlLocalService: SqlLocalService | null;
}): Promise<PrepareLocalMcpSqlResult> {
  const sql = args.sql.trim();
  if (!sql) return { ok: false, message: 'SQL query must not be empty.' };
  if (args.sql.length > MAX_MCP_SQL_CHARS) {
    return { ok: false, message: `SQL query exceeds the ${MAX_MCP_SQL_CHARS}-character limit.` };
  }
  if (containsRemoteTableCall(sql)) {
    return {
      ok: false,
      message: 'Cross-source remote(...) calls are not permitted through the local MCP SQL tool.',
    };
  }

  const maxRows = Math.min(Math.max(1, args.maxRows), MAX_MCP_SQL_ROWS, MAX_CROSS_SOURCE_ROWS);
  const timeoutMs = Math.min(Math.max(500, args.timeoutMs), MAX_MCP_SQL_TIMEOUT_MS);

  if (args.connection !== undefined) {
    if (!args.sqlDbService) {
      return { ok: false, message: 'Database connections service is not available.' };
    }
    const catalog = await args.sqlDbService.catalog();
    const resolved = resolveConnectionByTarget(
      [...catalog.connections, ...catalog.adhoc],
      args.connection
    );
    if (!resolved.ok) {
      if (resolved.reason === 'ambiguous') {
        return {
          ok: false,
          message: 'Multiple connections match that name. Specify the exact connection ID.',
        };
      }
      return { ok: false, message: 'The requested SQL connection was not found.' };
    }
    const conn = resolved.connection;
    const problem = validateRemoteSubquery(sql, conn.engine);
    if (problem) {
      return {
        ok: false,
        message: problem.replace(/^remote\(connection, query\)/, 'Read-only SQL'),
      };
    }
    if (conn.engine === 'duckdb') {
      const blocked = findBlockedDuckDbIntrospection(sql);
      if (blocked) {
        return {
          ok: false,
          message: `DuckDB introspection or dynamic query identifier "${blocked}" is blocked by Lingua’s MCP SQL policy.`,
        };
      }
    }
    const plan: PreparedLocalMcpSqlPlan = {
      kind: 'connection',
      connectionId: conn.id,
      targetLabel: conn.name,
      engine: conn.engine,
      ...(conn.path ? { filePath: conn.path } : {}),
      sql,
      maxRows,
      timeoutMs,
    };
    return {
      ok: true,
      plan,
      preview: {
        tool: 'lingua_run_sql_readonly',
        targetKind: 'connection',
        targetLabel: conn.name,
        engine: conn.engine,
        sql,
        maxRows,
        timeoutMs,
      },
    };
  }

  if (!args.sqlLocalService) {
    return { ok: false, message: 'Local DuckDB service is not available.' };
  }
  if (args.sqlLocalService.mountedFolder(args.ownerId) !== null) {
    return {
      ok: false,
      message:
        'Local DuckDB has a mounted folder. Unmount the folder or target a saved connection instead.',
    };
  }
  const engineId = args.sqlLocalService.activeEngineId(args.ownerId);
  if (!engineId) {
    return {
      ok: false,
      message:
        'No Local DuckDB session is open in this Lingua window. Open the SQL workspace first or specify a saved connection.',
    };
  }
  const problem = validateRemoteSubquery(sql, 'duckdb');
  if (problem) {
    return { ok: false, message: problem.replace(/^remote\(connection, query\)/, 'Read-only SQL') };
  }
  const blocked = findBlockedDuckDbIntrospection(sql);
  if (blocked) {
    return {
      ok: false,
      message: `DuckDB introspection or dynamic query identifier "${blocked}" is blocked by Lingua’s MCP SQL policy.`,
    };
  }

  const plan: PreparedLocalMcpSqlPlan = {
    kind: 'local',
    expectedEngineId: engineId,
    targetLabel: 'Local DuckDB',
    engine: 'duckdb',
    sql,
    maxRows,
    timeoutMs,
  };
  return {
    ok: true,
    plan,
    preview: {
      tool: 'lingua_run_sql_readonly',
      targetKind: 'local',
      targetLabel: 'Local DuckDB',
      engine: 'duckdb',
      sql,
      maxRows,
      timeoutMs,
    },
  };
}

export type ExecuteLocalMcpSqlResult =
  | {
      readonly ok: true;
      readonly target: string;
      readonly engine: string;
      readonly columns: SqlColumnMetadata[];
      readonly rows: Array<Record<string, unknown>>;
      readonly rowCount: number;
      readonly truncated: boolean;
      readonly redacted?: boolean;
      readonly durationMs: number;
    }
  | { readonly ok: false; readonly message: string; readonly timedOut?: boolean };

function appendBoundedRows(
  target: Array<Record<string, unknown>>,
  incoming: ReadonlyArray<Record<string, unknown>>,
  rowCap: number,
  byteCap: number,
  currentBytes: number
): { bytes: number; truncated: boolean } {
  let bytes = currentBytes;
  let truncated = false;
  for (const row of incoming) {
    if (target.length >= rowCap) {
      truncated = true;
      break;
    }
    const rowBytes = Buffer.byteLength(JSON.stringify(row), 'utf8');
    if (bytes + rowBytes > byteCap && target.length > 0) {
      truncated = true;
      break;
    }
    if (rowBytes > byteCap) {
      truncated = true;
      break;
    }
    target.push(row);
    bytes += rowBytes;
  }
  return { bytes, truncated };
}

export async function executeLocalMcpSql(args: {
  readonly plan: PreparedLocalMcpSqlPlan;
  readonly ownerId: number;
  readonly signal: AbortSignal;
  readonly remainingMs: () => number;
  readonly sqlDbService: SqlDbService | null;
  readonly sqlLocalService: SqlLocalService | null;
  readonly localPrefixes: ReadonlyArray<string | null | undefined>;
}): Promise<ExecuteLocalMcpSqlResult> {
  const { plan, ownerId, signal } = args;
  const started = Date.now();
  const rowCap = Math.min(plan.maxRows, MAX_MCP_SQL_ROWS, MAX_CROSS_SOURCE_ROWS);
  const byteCap = Math.min(MAX_MCP_SQL_BYTES, MAX_CROSS_SOURCE_BYTES);
  const effectiveTimeoutMs = Math.min(plan.timeoutMs, Math.max(100, args.remainingMs()));
  const allPrefixes = [
    ...args.localPrefixes,
    ...(plan.kind === 'connection' && plan.filePath ? [plan.filePath] : []),
  ];

  if (signal.aborted) {
    return { ok: false, message: 'SQL execution was cancelled.' };
  }

  if (plan.kind === 'connection') {
    const db = args.sqlDbService;
    if (!db) return { ok: false, message: 'Database connections service is not available.' };

    // Post-approval re-verification: connection must still exist with the same engine.
    const catalog = await db.catalog();
    const liveConn = [...catalog.connections, ...catalog.adhoc].find(
      (c) => c.id === plan.connectionId
    );
    if (!liveConn || liveConn.engine !== plan.engine) {
      return {
        ok: false,
        message: 'The approved SQL connection changed or is no longer available.',
      };
    }

    const runId = `mcp-${randomUUID()}`;
    const onAbort = () => {
      void db.cancel(ownerId, runId).catch(() => undefined);
    };
    signal.addEventListener('abort', onAbort, { once: true });

    let columns: SqlColumnMetadata[] = [];
    const rows: Array<Record<string, unknown>> = [];
    let totalBytes = 0;
    let truncated = false;

    try {
      const first = await db.execute(ownerId, runId, plan.connectionId, plan.sql, {
        timeoutMs: effectiveTimeoutMs,
        forceReadOnly: true,
        sessionTag: 'mcp',
      });
      if (first.status !== 'success' && first.status !== 'too-large') {
        return {
          ok: false,
          message: sanitizeSqlErrorMessage(
            first.errorMessage ?? `Query failed (${first.status}).`,
            allPrefixes
          ),
          timedOut: first.status === 'timeout',
        };
      }
      columns = first.columns;
      const firstAppend = appendBoundedRows(rows, first.rows, rowCap, byteCap, totalBytes);
      totalBytes = firstAppend.bytes;
      truncated =
        firstAppend.truncated ||
        first.status === 'too-large' ||
        (first.hasMore && rows.length >= rowCap);

      let hasMore = first.hasMore;
      while (hasMore && !truncated) {
        if (signal.aborted) {
          return { ok: false, message: 'SQL execution was cancelled.' };
        }
        if (args.remainingMs() <= 0) {
          return { ok: false, message: 'SQL execution timed out.', timedOut: true };
        }
        const needRows = Math.min(FETCH_PAGE_ROWS, Math.max(1, rowCap - rows.length + 1));
        const page = await db.fetch(ownerId, runId, needRows, Math.min(FETCH_PAGE_BYTES, byteCap));
        if (page.errorMessage) {
          return {
            ok: false,
            message: sanitizeSqlErrorMessage(page.errorMessage, allPrefixes),
          };
        }
        const pageAppend = appendBoundedRows(rows, page.rows, rowCap, byteCap, totalBytes);
        totalBytes = pageAppend.bytes;
        if (pageAppend.truncated) {
          truncated = true;
          break;
        }
        hasMore = !page.done;
      }
    } catch (error) {
      return {
        ok: false,
        message: sanitizeSqlErrorMessage(
          error instanceof Error ? error.message : 'SQL execution failed.',
          allPrefixes
        ),
      };
    } finally {
      signal.removeEventListener('abort', onAbort);
      await db.closeRun(ownerId, runId).catch(() => undefined);
    }

    if (plan.engine === 'duckdb') {
      const scrubbed = redactDuckDbSqlOutput(columns, rows, allPrefixes);
      return {
        ok: true,
        target: plan.targetLabel,
        engine: plan.engine,
        columns: scrubbed.columns,
        rows: scrubbed.rows,
        rowCount: scrubbed.rows.length,
        truncated,
        ...(scrubbed.redacted ? { redacted: true } : {}),
        durationMs: Math.max(0, Date.now() - started),
      };
    }

    return {
      ok: true,
      target: plan.targetLabel,
      engine: plan.engine,
      columns,
      rows,
      rowCount: rows.length,
      truncated,
      durationMs: Math.max(0, Date.now() - started),
    };
  }

  // Local DuckDB path
  const local = args.sqlLocalService;
  if (!local) return { ok: false, message: 'Local DuckDB service is not available.' };

  // Post-approval recheck: mounted folder must still be null and engine id unchanged.
  if (local.mountedFolder(ownerId) !== null) {
    return {
      ok: false,
      message: 'Local DuckDB mounted a folder before execution; query aborted.',
    };
  }
  if (local.activeEngineId(ownerId) !== plan.expectedEngineId) {
    return {
      ok: false,
      message: 'The Local DuckDB session changed or closed before execution.',
    };
  }

  const connReply = await local.connect(ownerId, plan.expectedEngineId);
  if (!connReply.ok) {
    return {
      ok: false,
      message: sanitizeSqlErrorMessage(connReply.error.message, allPrefixes),
    };
  }
  const connectionId = connReply.value;
  let timedOut = false;

  const cancelLocal = () => {
    void local.cancel(ownerId, connectionId).catch(() => undefined);
  };
  signal.addEventListener('abort', cancelLocal, { once: true });
  const timeoutTimer = setTimeout(() => {
    timedOut = true;
    cancelLocal();
  }, effectiveTimeoutMs);
  timeoutTimer.unref?.();

  let columns: SqlColumnMetadata[] = [];
  const rows: Array<Record<string, unknown>> = [];
  let totalBytes = 0;
  let truncated = false;

  try {
    const streamReply = await local.stream(ownerId, connectionId, plan.sql);
    if (!streamReply.ok) {
      return {
        ok: false,
        message: timedOut
          ? 'Local DuckDB query timed out.'
          : sanitizeSqlErrorMessage(streamReply.error.message, allPrefixes),
        timedOut,
      };
    }
    columns = streamReply.value.columns;
    const streamId = streamReply.value.streamId;

    while (!truncated) {
      if (signal.aborted) {
        return { ok: false, message: 'SQL execution was cancelled.' };
      }
      if (timedOut || args.remainingMs() <= 0) {
        return { ok: false, message: 'Local DuckDB query timed out.', timedOut: true };
      }
      const nextReply = await local.next(ownerId, streamId);
      if (!nextReply.ok) {
        return {
          ok: false,
          message: timedOut
            ? 'Local DuckDB query timed out.'
            : sanitizeSqlErrorMessage(nextReply.error.message, allPrefixes),
          timedOut,
        };
      }
      if (nextReply.value === null) break;
      const appended = appendBoundedRows(rows, nextReply.value, rowCap, byteCap, totalBytes);
      totalBytes = appended.bytes;
      if (appended.truncated) {
        truncated = true;
        break;
      }
    }
  } finally {
    clearTimeout(timeoutTimer);
    signal.removeEventListener('abort', cancelLocal);
    await local.closeConnection(ownerId, connectionId).catch(() => undefined);
  }

  const scrubbed = redactDuckDbSqlOutput(columns, rows, allPrefixes);
  return {
    ok: true,
    target: plan.targetLabel,
    engine: plan.engine,
    columns: scrubbed.columns,
    rows: scrubbed.rows,
    rowCount: scrubbed.rows.length,
    truncated,
    ...(scrubbed.redacted ? { redacted: true } : {}),
    durationMs: Math.max(0, Date.now() - started),
  };
}
