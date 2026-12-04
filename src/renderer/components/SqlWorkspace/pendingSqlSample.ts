import { useEffect } from 'react';
import { pushInfoNotice } from '../../utils/statusNotice';

/** One-shot ask, from outside the lazy SQL panel, to create the sample table once its catalog loads. */
const MAX_QUEUED_IMPORT_FILES = 20;

let requested = false;
let pendingQuery: string | null = null;
let pendingImportFiles: File[] = [];
let pendingImportOverflow = 0;
const queryListeners = new Set<() => void>();
const importFileListeners = new Set<() => void>();

export function requestSqlSample(): void {
  requested = true;
}

export function consumeSqlSampleRequest(): boolean {
  const was = requested;
  requested = false;
  return was;
}

export function requestSqlQuery(sql: string): void {
  pendingQuery = sql;
  for (const listener of queryListeners) listener();
}

export function consumeSqlQueryRequest(): string | null {
  const sql = pendingQuery;
  pendingQuery = null;
  return sql;
}

export function requestSqlImportFile(file: File): void {
  requestSqlImportFiles([file]);
}

export function requestSqlImportFiles(files: ReadonlyArray<File>): void {
  if (files.length === 0) return;
  const queued = [...pendingImportFiles, ...files];
  pendingImportOverflow += Math.max(0, queued.length - MAX_QUEUED_IMPORT_FILES);
  pendingImportFiles = queued.slice(0, MAX_QUEUED_IMPORT_FILES);
  for (const listener of importFileListeners) listener();
}

function consumeSqlImportFileRequests(): { files: File[]; overflow: number } {
  const files = pendingImportFiles;
  const overflow = pendingImportOverflow;
  pendingImportFiles = [];
  pendingImportOverflow = 0;
  return { files, overflow };
}

/** Once the panel is `ready`, answers a pending ask with `create`; a null `create` drops the ask. */
export function useSqlSampleRequest(ready: boolean, create: (() => Promise<void>) | null): void {
  useEffect(() => {
    if (ready && consumeSqlSampleRequest()) void create?.();
  }, [ready, create]);
}

/** Seeds a SQL query passed from the Start prompt on mount or when already mounted. */
export function useSqlQueryRequest(apply: (sql: string) => void): void {
  useEffect(() => {
    const flush = () => {
      const sql = consumeSqlQueryRequest();
      if (sql !== null) apply(sql);
    };
    flush();
    queryListeners.add(flush);
    return () => {
      queryListeners.delete(flush);
    };
  }, [apply]);
}

export type SqlImportFileBlock = 'busy' | 'remote';

/**
 * Opens the SQL import preview for a CSV/Parquet file dropped anywhere in the app window.
 * While `blocked`, a drop is consumed with a notice so it cannot replace an open preview
 * or start a second import.
 */
export function useSqlImportFileRequest(
  apply: (file: File) => void,
  blocked: SqlImportFileBlock | null,
  ready = true,
  applyBatch?: (files: ReadonlyArray<File>) => void
): void {
  useEffect(() => {
    if (!ready) return;
    const flush = () => {
      const { files, overflow } = consumeSqlImportFileRequests();
      if (files.length === 0) return;
      if (blocked === null) {
        if (applyBatch) applyBatch(files);
        else apply(files[0]!);
        if (overflow > 0) {
          pushInfoNotice('universalDrop.sqlImportQueueFull', {
            values: { limit: MAX_QUEUED_IMPORT_FILES, count: overflow },
          });
        }
        return;
      }
      pushInfoNotice(
        blocked === 'busy' ? 'universalDrop.sqlImportBusy' : 'universalDrop.sqlImportRemote',
        { values: { name: files[0]!.name } }
      );
    };
    flush();
    importFileListeners.add(flush);
    return () => {
      importFileListeners.delete(flush);
    };
  }, [apply, applyBatch, blocked, ready]);
}
