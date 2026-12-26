/**
 * Main-process cross-source staging bridge (`sqlHost → sqlLocal`).
 *
 * Streams a read-only `remote('<connection>', 'SELECT ...')` subquery directly
 * from `SqlDbService` into the calling window's native `SqlLocalService`
 * staging folder (`lingua_remote_<uuid>.ndjson`). Remote rows never cross
 * renderer IPC, and database credentials/SSH secrets never enter DuckDB.
 */

import { randomUUID } from 'node:crypto';
import { localCopyColumns, localCopyLines } from '../shared/sqlCopyToLocal';
import { columnKey } from '../shared/sqlWorkspace';
import {
  MAX_CROSS_SOURCE_BYTES,
  MAX_CROSS_SOURCE_ROWS,
  resolveConnectionByTarget,
  validateRemoteSubquery,
} from '../shared/sqlCrossSource';
import type { SqlDbStageRemoteRequest, SqlDbStageRemoteResult } from '../shared/sqlDb';
import type { SqlDbService } from './sqlDbService';
import type { SqlLocalService } from './sqlLocal/service';

const FETCH_BATCH_ROWS = 5_000;
const FETCH_BATCH_BYTES = 16 * 1024 * 1024;
const MAX_REMEMBERED_CANCELS = 128;
const MAX_CROSS_SOURCE_MIB = Math.round(MAX_CROSS_SOURCE_BYTES / (1024 * 1024));

export interface CrossSourceStagerDeps {
  dbService: Pick<SqlDbService, 'catalog' | 'execute' | 'fetch' | 'cancel' | 'closeRun'>;
  getLocalService: () => Pick<SqlLocalService, 'ownsEngine' | 'registerFile' | 'dropFile'> | null;
}

interface ActiveStage {
  owner: number;
  runId: string;
  aborted: boolean;
}

export function createCrossSourceStager(deps: CrossSourceStagerDeps) {
  const activeStages = new Map<string, ActiveStage>();
  const earlyCancels = new Set<string>();

  const stageKey = (owner: number, stageId: string) => `${owner}:${stageId}`;

  function rememberEarlyCancel(key: string): void {
    earlyCancels.add(key);
    if (earlyCancels.size > MAX_REMEMBERED_CANCELS) {
      const oldest = earlyCancels.values().next().value;
      if (oldest !== undefined) earlyCancels.delete(oldest);
    }
  }

  return {
    async stageRemote(owner: number, request: SqlDbStageRemoteRequest): Promise<SqlDbStageRemoteResult> {
      const key = stageKey(owner, request.stageId);
      if (earlyCancels.delete(key)) {
        return { ok: false, status: 'cancelled', errorMessage: 'Query cancelled.' };
      }
      if (activeStages.has(key)) {
        return { ok: false, status: 'sql-error', errorMessage: 'Duplicate cross-source stage ID.' };
      }

      const initialLocalService = deps.getLocalService();
      if (!initialLocalService || !initialLocalService.ownsEngine(owner, request.engineId)) {
        return {
          ok: false,
          status: 'sql-error',
          errorMessage: 'The native Local SQL engine is not open for this window.',
        };
      }

      const deadline = performance.now() + request.timeoutMs;
      const runId = `xsrc_${randomUUID().replaceAll('-', '')}`;
      const state: ActiveStage = { owner, runId, aborted: false };
      activeStages.set(key, state);
      if (earlyCancels.delete(key)) {
        activeStages.delete(key);
        return { ok: false, status: 'cancelled', errorMessage: 'Query cancelled.' };
      }

      let runOpen = false;
      let registeredFile: string | undefined;
      let connectionLabel: { id: string; name: string } | undefined;

      try {
        const catalog = await deps.dbService.catalog();
        if (state.aborted || earlyCancels.delete(key)) {
          return { ok: false, status: 'cancelled', errorMessage: 'Query cancelled.' };
        }

        const localService = deps.getLocalService();
        if (!localService || !localService.ownsEngine(owner, request.engineId)) {
          return {
            ok: false,
            status: 'sql-error',
            errorMessage: 'The native Local SQL engine is not open for this window.',
          };
        }

        const resolved = resolveConnectionByTarget(
          [...catalog.connections, ...catalog.adhoc],
          request.target
        );
        if (!resolved.ok) {
          const errorMessage =
            resolved.reason === 'ambiguous'
              ? `Connection name "${request.target}" is ambiguous (${resolved.matches?.join(', ')}). Pass the exact connection ID.`
              : `Unknown connection "${request.target}". Save or open the connection first.`;
          return { ok: false, status: 'connection-failed', errorMessage };
        }

        const connection = resolved.connection;
        connectionLabel = { id: connection.id, name: connection.name };
        const subqueryProblem = validateRemoteSubquery(request.sql, connection.engine);
        if (subqueryProblem) {
          return {
            ok: false,
            status: 'sql-error',
            errorMessage: `[${connection.name}] ${subqueryProblem}`,
            connectionId: connection.id,
            connectionName: connection.name,
          };
        }

        const execTimeoutMs = Math.round(deadline - performance.now());
        if (execTimeoutMs <= 0) {
          return {
            ok: false,
            status: 'timeout',
            errorMessage: `[${connection.name}] Query exceeded timeout`,
            connectionId: connection.id,
            connectionName: connection.name,
          };
        }

        const first = await deps.dbService.execute(owner, runId, connection.id, request.sql, {
          timeoutMs: execTimeoutMs,
          forceReadOnly: true,
        });
        runOpen = first.hasMore;

        if (state.aborted || first.status === 'cancelled') {
          return {
            ok: false,
            status: 'cancelled',
            errorMessage: first.errorMessage ?? 'Query cancelled.',
            connectionId: connection.id,
            connectionName: connection.name,
          };
        }

        if (first.status === 'too-large' && !first.hasMore) {
          return {
            ok: false,
            status: 'too-large',
            errorMessage: `[${connection.name}] ${first.errorMessage ?? 'Remote subquery exceeded the result size limit.'}`,
            connectionId: connection.id,
            connectionName: connection.name,
          };
        }

        if (first.status !== 'success' && first.status !== 'too-large') {
          return {
            ok: false,
            status: first.status,
            errorMessage: `[${connection.name}] ${first.errorMessage ?? first.status}`,
            ...(first.fix ? { fix: first.fix } : {}),
            connectionId: connection.id,
            connectionName: connection.name,
          };
        }

        if (first.columns.length === 0) {
          return {
            ok: false,
            status: 'sql-error',
            errorMessage: `[${connection.name}] remote(connection, query) must return at least one column.`,
            connectionId: connection.id,
            connectionName: connection.name,
          };
        }

        const columns = localCopyColumns(first.columns);
        const sourceNames = first.columns.map(columnKey);

        if (first.rows.length === 0 && !first.hasMore) {
          return {
            ok: true,
            columns,
            rowCount: 0,
            connectionId: connection.id,
            connectionName: connection.name,
          };
        }

        const chunks: Buffer[] = [];
        let totalRows = 0;
        let totalBytes = 0;

        const appendRows = (rows: ReadonlyArray<Record<string, unknown>>): SqlDbStageRemoteResult | null => {
          if (rows.length === 0) return null;
          if (totalRows + rows.length > MAX_CROSS_SOURCE_ROWS) {
            return {
              ok: false,
              status: 'too-large',
              errorMessage: `[${connection.name}] Remote subquery exceeded the ${MAX_CROSS_SOURCE_ROWS.toLocaleString()}-row cross-source limit. Filter or aggregate inside remote('${connection.name}', 'SELECT ...') first.`,
              connectionId: connection.id,
              connectionName: connection.name,
            };
          }
          const encoded = Buffer.from(localCopyLines(rows, sourceNames, columns), 'utf8');
          if (totalBytes + encoded.byteLength > MAX_CROSS_SOURCE_BYTES) {
            return {
              ok: false,
              status: 'too-large',
              errorMessage: `[${connection.name}] Remote subquery exceeded the ${MAX_CROSS_SOURCE_MIB} MiB cross-source staging limit. Project fewer columns or filter inside remote('${connection.name}', 'SELECT ...') first.`,
              connectionId: connection.id,
              connectionName: connection.name,
            };
          }
          chunks.push(encoded);
          totalRows += rows.length;
          totalBytes += encoded.byteLength;
          return null;
        };

        const firstOverflow = appendRows(first.rows);
        if (firstOverflow) return firstOverflow;

        while (runOpen) {
          if (state.aborted) {
            return {
              ok: false,
              status: 'cancelled',
              errorMessage: 'Query cancelled.',
              connectionId: connection.id,
              connectionName: connection.name,
            };
          }
          if (performance.now() >= deadline) {
            return {
              ok: false,
              status: 'timeout',
              errorMessage: `[${connection.name}] Query exceeded timeout`,
              connectionId: connection.id,
              connectionName: connection.name,
            };
          }
          const remainingRows = Math.min(FETCH_BATCH_ROWS, MAX_CROSS_SOURCE_ROWS - totalRows + 1);
          const page = await deps.dbService.fetch(owner, runId, Math.max(1, remainingRows), FETCH_BATCH_BYTES);
          if (page.done) runOpen = false;
          if (page.errorMessage) {
            return {
              ok: false,
              status: state.aborted ? 'cancelled' : 'sql-error',
              errorMessage: `[${connection.name}] ${page.errorMessage}`,
              connectionId: connection.id,
              connectionName: connection.name,
            };
          }
          const pageOverflow = appendRows(page.rows);
          if (pageOverflow) return pageOverflow;
        }

        if (totalRows === 0) {
          return {
            ok: true,
            columns,
            rowCount: 0,
            connectionId: connection.id,
            connectionName: connection.name,
          };
        }

        const fileName = `lingua_remote_${randomUUID()}.ndjson`;
        const combined = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, totalBytes);
        // Copy out of Node's shared 8 KiB Buffer slab pool into an isolated ArrayBuffer.
        const bytes = new Uint8Array(combined.byteLength);
        bytes.set(combined);
        chunks.length = 0;

        const activeLocal = deps.getLocalService();
        if (!activeLocal || !activeLocal.ownsEngine(owner, request.engineId)) {
          return {
            ok: false,
            status: 'sql-error',
            errorMessage: 'The native Local SQL engine is not open for this window.',
            connectionId: connection.id,
            connectionName: connection.name,
          };
        }

        const registered = await activeLocal.registerFile(owner, request.engineId, fileName, bytes);
        if (!registered.ok) {
          return {
            ok: false,
            status: 'sql-error',
            errorMessage: registered.error.message,
            connectionId: connection.id,
            connectionName: connection.name,
          };
        }
        registeredFile = fileName;

        if (state.aborted) {
          await activeLocal.dropFile(owner, request.engineId, fileName).catch(() => undefined);
          registeredFile = undefined;
          return {
            ok: false,
            status: 'cancelled',
            errorMessage: 'Query cancelled.',
            connectionId: connection.id,
            connectionName: connection.name,
          };
        }

        return {
          ok: true,
          columns,
          fileName,
          rowCount: totalRows,
          connectionId: connection.id,
          connectionName: connection.name,
        };
      } catch (err) {
        if (registeredFile) {
          const activeLocal = deps.getLocalService();
          await activeLocal?.dropFile(owner, request.engineId, registeredFile).catch(() => undefined);
        }
        const prefix = connectionLabel ? `[${connectionLabel.name}] ` : '';
        return {
          ok: false,
          status: state.aborted ? 'cancelled' : 'sql-error',
          errorMessage: `${prefix}${err instanceof Error ? err.message : String(err)}`,
          ...(connectionLabel
            ? { connectionId: connectionLabel.id, connectionName: connectionLabel.name }
            : {}),
        };
      } finally {
        if (activeStages.get(key) === state) {
          activeStages.delete(key);
        }
        if (runOpen) {
          await deps.dbService.closeRun(owner, runId).catch(() => undefined);
        }
      }
    },

    async cancelStageRemote(owner: number, stageId: string): Promise<{ cancelled: boolean }> {
      const key = stageKey(owner, stageId);
      const active = activeStages.get(key);
      if (!active) {
        rememberEarlyCancel(key);
        return { cancelled: false };
      }
      active.aborted = true;
      return deps.dbService.cancel(owner, active.runId);
    },

    releaseOwner(owner: number): void {
      const prefix = `${owner}:`;
      for (const key of earlyCancels) {
        if (key.startsWith(prefix)) earlyCancels.delete(key);
      }
      for (const [key, active] of activeStages) {
        if (active.owner !== owner) continue;
        active.aborted = true;
        activeStages.delete(key);
        void deps.dbService.cancel(owner, active.runId).catch(() => undefined);
      }
    },
  };
}

export type CrossSourceStager = ReturnType<typeof createCrossSourceStager>;
