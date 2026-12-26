/**
 * Renderer orchestrator for declarative cross-source queries (`remote('<conn>', 'SELECT ...')`)
 * running on Local DuckDB.
 *
 * On Desktop with the native `sqlLocal` engine, `stageRemote` runs entirely in main
 * (`sqlHost → sqlLocal` NDJSON staging) so remote rows never cross renderer IPC and
 * database secrets never enter DuckDB. On Web (Turso/Neon HTTP connections) or when
 * Desktop is pinned to DuckDB-WASM, batches stream into WASM's virtual filesystem
 * under the same row/byte caps and read-only subquery guards.
 */

import { localCopyColumns, localCopyLines } from '../../shared/sqlCopyToLocal';
import { columnKey } from '../../shared/sqlWorkspace';
import {
  buildStagedRelationSql,
  containsRemoteTableCall,
  CrossSourceQueryError,
  extractRemoteTableCalls,
  MAX_CROSS_SOURCE_BYTES,
  MAX_CROSS_SOURCE_ROWS,
  resolveConnectionByTarget,
  rewriteRemoteCalls,
  validateRemoteSubquery,
} from '../../shared/sqlCrossSource';
import type { SqlDbFixHint } from '../../shared/sqlDb';
import { DEFAULT_QUERY_TIMEOUT_MS } from '../../shared/sqlWorkspace';
import { useSqlConnectionsStore } from '../stores/sqlConnectionsStore';
import {
  executeQuery,
  executeSqlInTransaction,
  executeSqlScript,
  getDuckDbEngine,
  type DuckDbEngineHandle,
  type DuckDbExecuteOutcome,
  type ExecuteQueryOptions,
  type SqlResultCursor,
} from './duckdbClient';
import { sqlDbBridge } from './sqlRemote';

const WASM_FETCH_BATCH_ROWS = 5_000;
const WASM_FETCH_BATCH_BYTES = 16 * 1024 * 1024;
const MAX_CROSS_SOURCE_MIB = Math.round(MAX_CROSS_SOURCE_BYTES / (1024 * 1024));

interface CrossSourcePasswordHint {
  fix: SqlDbFixHint;
  connectionId: string;
  connectionName: string;
}

export type CrossSourceOutcome = DuckDbExecuteOutcome & {
  crossSourcePrompt?: CrossSourcePasswordHint;
};

function failedCrossSourceOutcome(
  status: DuckDbExecuteOutcome['status'],
  startedAt: number,
  errorMessage: string,
  crossSourcePrompt?: CrossSourcePasswordHint
): CrossSourceOutcome {
  return {
    status,
    rows: [],
    columns: [],
    rowCount: 0,
    durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
    tooLarge: false,
    statementCount: 1,
    errorMessage,
    fromConnection: true,
    ...(crossSourcePrompt ? { crossSourcePrompt } : {}),
  };
}

function wrapCursorWithCleanup(cursor: SqlResultCursor, cleanup: () => Promise<void>): SqlResultCursor {
  return {
    async next(limit, maxBytes) {
      try {
        const page = await cursor.next(limit, maxBytes);
        if (page.done) await cleanup();
        return page;
      } catch (err) {
        await cleanup();
        throw err;
      }
    },
    async close() {
      try {
        await cursor.close();
      } finally {
        await cleanup();
      }
    },
  };
}

async function stageFallbackViaBridge(
  engine: DuckDbEngineHandle,
  target: string,
  subquery: string,
  deadline: number,
  signal: AbortSignal | undefined,
  startedAt: number,
  stagedFiles: string[],
  budget: { bytes: number }
): Promise<{ ok: true; relationSql: string } | { ok: false; outcome: CrossSourceOutcome }> {
  const db = sqlDbBridge();
  if (!db) {
    return {
      ok: false,
      outcome: failedCrossSourceOutcome(
        'connection-failed',
        startedAt,
        'Database connections are unavailable in this environment.'
      ),
    };
  }

  if (useSqlConnectionsStore.getState().catalog === null) {
    await useSqlConnectionsStore.getState().refresh();
  }
  const catalog = useSqlConnectionsStore.getState().catalog;
  const allConnections = [...(catalog?.connections ?? []), ...(catalog?.adhoc ?? [])];
  const resolved = resolveConnectionByTarget(allConnections, target);
  if (!resolved.ok) {
    const message =
      resolved.reason === 'ambiguous'
        ? `Connection name "${target}" is ambiguous (${resolved.matches?.join(', ')}). Pass the exact connection ID.`
        : `Unknown connection "${target}". Save or open the connection first.`;
    return { ok: false, outcome: failedCrossSourceOutcome('connection-failed', startedAt, message) };
  }

  const connection = resolved.connection;
  const guardError = validateRemoteSubquery(subquery, connection.engine);
  if (guardError) {
    return {
      ok: false,
      outcome: failedCrossSourceOutcome('sql-error', startedAt, `[${connection.name}] ${guardError}`),
    };
  }

  if (!engine.registerFile) {
    return {
      ok: false,
      outcome: failedCrossSourceOutcome(
        'sql-error',
        startedAt,
        'The active Local SQL engine does not support virtual file staging.'
      ),
    };
  }

  if (signal?.aborted) {
    return { ok: false, outcome: failedCrossSourceOutcome('cancelled', startedAt, 'Query cancelled.') };
  }
  const execTimeoutMs = Math.round(deadline - performance.now());
  if (execTimeoutMs <= 0) {
    return {
      ok: false,
      outcome: failedCrossSourceOutcome('timeout', startedAt, `[${connection.name}] Query exceeded timeout`),
    };
  }

  const runId = crypto.randomUUID();
  const onAbort = () => void db.cancel(runId);
  signal?.addEventListener('abort', onAbort, { once: true });
  let runOpen = false;
  try {
    const first = await db.execute(runId, connection.id, subquery, {
      timeoutMs: execTimeoutMs,
      forceReadOnly: true,
    });
    runOpen = first.hasMore;

    if (signal?.aborted || first.status === 'cancelled') {
      return {
        ok: false,
        outcome: failedCrossSourceOutcome('cancelled', startedAt, first.errorMessage ?? 'Query cancelled.'),
      };
    }

    if (first.status === 'too-large' && !first.hasMore) {
      return {
        ok: false,
        outcome: failedCrossSourceOutcome(
          'too-large',
          startedAt,
          `[${connection.name}] ${first.errorMessage ?? 'Remote subquery exceeded the result size limit.'}`
        ),
      };
    }

    if (first.status !== 'success' && first.status !== 'too-large') {
      const prompt =
        first.fix === 'password-needed' || first.fix === 'ssh-password-needed'
          ? { fix: first.fix, connectionId: connection.id, connectionName: connection.name }
          : undefined;
      return {
        ok: false,
        outcome: failedCrossSourceOutcome(
          first.status,
          startedAt,
          `[${connection.name}] ${first.errorMessage ?? first.status}`,
          prompt
        ),
      };
    }

    if (first.columns.length === 0) {
      return {
        ok: false,
        outcome: failedCrossSourceOutcome(
          'sql-error',
          startedAt,
          `[${connection.name}] remote(connection, query) must return at least one column.`
        ),
      };
    }

    const columns = localCopyColumns(first.columns);
    const sourceNames = first.columns.map(columnKey);

    if (first.rows.length === 0 && !first.hasMore) {
      return { ok: true, relationSql: buildStagedRelationSql(columns, null) };
    }

    const encoder = new TextEncoder();
    const parts: Uint8Array[] = [];
    let totalRows = 0;
    let totalBytes = 0;

    const appendBatch = (rows: ReadonlyArray<Record<string, unknown>>): CrossSourceOutcome | null => {
      if (rows.length === 0) return null;
      if (totalRows + rows.length > MAX_CROSS_SOURCE_ROWS) {
        return failedCrossSourceOutcome(
          'too-large',
          startedAt,
          `[${connection.name}] Remote subquery exceeded the ${MAX_CROSS_SOURCE_ROWS.toLocaleString()}-row cross-source limit. Filter or aggregate inside remote('${connection.name}', 'SELECT ...') first.`
        );
      }
      const encoded = encoder.encode(localCopyLines(rows, sourceNames, columns));
      if (budget.bytes + encoded.byteLength > MAX_CROSS_SOURCE_BYTES) {
        return failedCrossSourceOutcome(
          'too-large',
          startedAt,
          `[${connection.name}] Remote subquery exceeded the ${MAX_CROSS_SOURCE_MIB} MiB cross-source staging limit. Project fewer columns or filter inside remote('${connection.name}', 'SELECT ...') first.`
        );
      }
      parts.push(encoded);
      totalRows += rows.length;
      totalBytes += encoded.byteLength;
      budget.bytes += encoded.byteLength;
      return null;
    };

    const firstOverflow = appendBatch(first.rows);
    if (firstOverflow) return { ok: false, outcome: firstOverflow };

    while (runOpen) {
      if (signal?.aborted) {
        return { ok: false, outcome: failedCrossSourceOutcome('cancelled', startedAt, 'Query cancelled.') };
      }
      if (performance.now() >= deadline) {
        return {
          ok: false,
          outcome: failedCrossSourceOutcome('timeout', startedAt, `[${connection.name}] Query exceeded timeout`),
        };
      }
      const remaining = Math.min(WASM_FETCH_BATCH_ROWS, MAX_CROSS_SOURCE_ROWS - totalRows + 1);
      const page = await db.fetch(runId, Math.max(1, remaining), WASM_FETCH_BATCH_BYTES);
      if (page.done) runOpen = false;
      if (page.errorMessage) {
        return {
          ok: false,
          outcome: failedCrossSourceOutcome(
            signal?.aborted ? 'cancelled' : 'sql-error',
            startedAt,
            `[${connection.name}] ${page.errorMessage}`
          ),
        };
      }
      const pageOverflow = appendBatch(page.rows);
      if (pageOverflow) return { ok: false, outcome: pageOverflow };
    }

    if (totalRows === 0) {
      return { ok: true, relationSql: buildStagedRelationSql(columns, null) };
    }

    await engine.loadJsonExtension?.();
    const fileName = `lingua_remote_${crypto.randomUUID()}.ndjson`;
    const merged = new Uint8Array(totalBytes);
    let offset = 0;
    for (const part of parts) {
      merged.set(part, offset);
      offset += part.byteLength;
    }
    parts.length = 0;
    await engine.registerFile(fileName, merged);
    stagedFiles.push(fileName);
    const filePath = engine.filePath ? engine.filePath(fileName) : fileName;
    return { ok: true, relationSql: buildStagedRelationSql(columns, filePath) };
  } finally {
    signal?.removeEventListener('abort', onAbort);
    if (runOpen) {
      await db.closeRun(runId).catch(() => undefined);
    }
  }
}

export async function prepareCrossSourceStatement(
  sql: string,
  options: Pick<ExecuteQueryOptions, 'timeoutMs' | 'signal'> = {}
): Promise<
  | { kind: 'local'; sql: string }
  | {
      kind: 'staged';
      rewrittenSql: string;
      remainingTimeoutMs: () => number;
      cleanup: () => Promise<void>;
      finalizeOutcome: (outcome: DuckDbExecuteOutcome) => Promise<CrossSourceOutcome>;
    }
  | { kind: 'failure'; outcome: CrossSourceOutcome }
> {
  if (!containsRemoteTableCall(sql)) return { kind: 'local', sql };
  const startedAt = performance.now();

  let calls;
  try {
    calls = extractRemoteTableCalls(sql);
  } catch (err) {
    const message = err instanceof CrossSourceQueryError ? err.message : String(err);
    return { kind: 'failure', outcome: failedCrossSourceOutcome('sql-error', startedAt, message) };
  }
  if (calls.length === 0) return { kind: 'local', sql };

  const db = sqlDbBridge();
  if (!db) {
    return {
      kind: 'failure',
      outcome: failedCrossSourceOutcome(
        'connection-failed',
        startedAt,
        'Database connections are unavailable in this environment.'
      ),
    };
  }

  let engine: DuckDbEngineHandle;
  try {
    engine = await getDuckDbEngine();
  } catch (err) {
    return {
      kind: 'failure',
      outcome: failedCrossSourceOutcome(
        'sql-error',
        startedAt,
        err instanceof Error ? err.message : String(err)
      ),
    };
  }

  const stagedFiles: string[] = [];
  let cleanedUp = false;
  const cleanup = async () => {
    if (cleanedUp) return;
    cleanedUp = true;
    await Promise.allSettled(stagedFiles.map((name) => engine.dropFile?.(name)));
  };

  const timeoutMs = options.timeoutMs ?? DEFAULT_QUERY_TIMEOUT_MS;
  const deadline = startedAt + timeoutMs;
  const signal = options.signal;
  const relations: string[] = [];
  const wasmByteBudget = { bytes: 0 };

  try {
    for (const call of calls) {
      if (signal?.aborted) {
        await cleanup();
        return { kind: 'failure', outcome: failedCrossSourceOutcome('cancelled', startedAt, 'Query cancelled.') };
      }
      const callTimeoutMs = Math.round(deadline - performance.now());
      if (callTimeoutMs <= 0) {
        await cleanup();
        return {
          kind: 'failure',
          outcome: failedCrossSourceOutcome('timeout', startedAt, 'Query exceeded timeout'),
        };
      }

      if (engine.nativeEngineId && db.stageRemote) {
        const stageId = crypto.randomUUID();
        const onAbort = () => void db.cancelStageRemote?.(stageId);
        signal?.addEventListener('abort', onAbort, { once: true });
        let staged;
        try {
          staged = await db.stageRemote({
            stageId,
            engineId: engine.nativeEngineId,
            target: call.target,
            sql: call.query,
            timeoutMs: callTimeoutMs,
          });
        } finally {
          signal?.removeEventListener('abort', onAbort);
        }

        if (!staged.ok) {
          await cleanup();
          const prompt =
            (staged.fix === 'password-needed' || staged.fix === 'ssh-password-needed') &&
            staged.connectionId &&
            staged.connectionName
              ? { fix: staged.fix, connectionId: staged.connectionId, connectionName: staged.connectionName }
              : undefined;
          return {
            kind: 'failure',
            outcome: failedCrossSourceOutcome(staged.status, startedAt, staged.errorMessage, prompt),
          };
        }

        if (staged.fileName) {
          stagedFiles.push(staged.fileName);
          const filePath = engine.filePath ? engine.filePath(staged.fileName) : staged.fileName;
          relations.push(buildStagedRelationSql(staged.columns, filePath));
        } else {
          relations.push(buildStagedRelationSql(staged.columns, null));
        }
      } else {
        const fallback = await stageFallbackViaBridge(
          engine,
          call.target,
          call.query,
          deadline,
          signal,
          startedAt,
          stagedFiles,
          wasmByteBudget
        );
        if (!fallback.ok) {
          await cleanup();
          return { kind: 'failure', outcome: fallback.outcome };
        }
        relations.push(fallback.relationSql);
      }
    }

    if (signal?.aborted) {
      await cleanup();
      return { kind: 'failure', outcome: failedCrossSourceOutcome('cancelled', startedAt, 'Query cancelled.') };
    }
    if (performance.now() >= deadline) {
      await cleanup();
      return {
        kind: 'failure',
        outcome: failedCrossSourceOutcome('timeout', startedAt, 'Query exceeded timeout'),
      };
    }
  } catch (err) {
    await cleanup();
    return {
      kind: 'failure',
      outcome: failedCrossSourceOutcome(
        signal?.aborted ? 'cancelled' : 'sql-error',
        startedAt,
        err instanceof Error ? err.message : String(err)
      ),
    };
  }

  const rewrittenSql = rewriteRemoteCalls(sql, calls, relations);

  return {
    kind: 'staged',
    rewrittenSql,
    remainingTimeoutMs: () => Math.max(1, Math.round(deadline - performance.now())),
    cleanup,
    finalizeOutcome: async (outcome: DuckDbExecuteOutcome): Promise<CrossSourceOutcome> => {
      const stageMs = Math.max(0, Math.round(performance.now() - startedAt));
      const stamped: CrossSourceOutcome = {
        ...outcome,
        durationMs: Math.max(outcome.durationMs, stageMs),
        fromConnection: true,
      };
      if (stamped.cursor) {
        stamped.cursor = wrapCursorWithCleanup(stamped.cursor, cleanup);
      } else {
        await cleanup();
      }
      return stamped;
    },
  };
}

/** Runs a single Local DuckDB query supporting `remote('<connection>', 'SELECT ...')`. */
export async function executeCrossSourceQuery(
  sql: string,
  options: ExecuteQueryOptions = {}
): Promise<CrossSourceOutcome> {
  const prepared = await prepareCrossSourceStatement(sql, options);
  if (prepared.kind === 'local') return executeQuery(prepared.sql, options);
  if (prepared.kind === 'failure') return prepared.outcome;
  try {
    const outcome = await executeQuery(prepared.rewrittenSql, {
      ...options,
      timeoutMs: prepared.remainingTimeoutMs(),
    });
    return await prepared.finalizeOutcome(outcome);
  } catch (err) {
    await prepared.cleanup();
    throw err;
  }
}

/** Runs a Local DuckDB script supporting `remote('<connection>', 'SELECT ...')` per statement. */
export async function executeCrossSourceSqlScript(
  statements: ReadonlyArray<string>,
  options: ExecuteQueryOptions & {
    onStatement?: (index: number, outcome: CrossSourceOutcome) => void;
  } = {}
): Promise<CrossSourceOutcome[]> {
  if (!statements.some(containsRemoteTableCall)) {
    return executeSqlScript(statements, options);
  }
  return executeSqlScript(statements, {
    ...options,
    transformStatement: async (statement) => {
      const prepared = await prepareCrossSourceStatement(statement, options);
      if (prepared.kind === 'local') return { sql: prepared.sql };
      if (prepared.kind === 'failure') return { failure: prepared.outcome };
      return {
        sql: prepared.rewrittenSql,
        onSettled: prepared.finalizeOutcome,
        onError: prepared.cleanup,
      };
    },
  });
}

/** Runs a single Local DuckDB query or transactional cell supporting `remote('<connection>', 'SELECT ...')`. */
export async function executeCrossSourceCellQuery(
  source: string,
  dropStatements: ReadonlyArray<string>,
  options: { timeoutMs?: number; signal?: AbortSignal } = {}
): Promise<CrossSourceOutcome> {
  const prepared = await prepareCrossSourceStatement(source, options);
  if (prepared.kind === 'failure') return prepared.outcome;
  const sqlToRun = prepared.kind === 'staged' ? prepared.rewrittenSql : prepared.sql;
  const execOptions =
    prepared.kind === 'staged' ? { ...options, timeoutMs: prepared.remainingTimeoutMs() } : options;

  try {
    let outcome: DuckDbExecuteOutcome;
    if (dropStatements.length === 0) {
      outcome = await executeQuery(sqlToRun, execOptions);
    } else {
      const outcomes = await executeSqlInTransaction([...dropStatements, sqlToRun], execOptions);
      const failed = outcomes.find((item) => item.status !== 'success' && item.status !== 'too-large');
      outcome = failed ?? outcomes[dropStatements.length]!;
    }
    return prepared.kind === 'staged' ? await prepared.finalizeOutcome(outcome) : outcome;
  } catch (err) {
    if (prepared.kind === 'staged') await prepared.cleanup();
    throw err;
  }
}
