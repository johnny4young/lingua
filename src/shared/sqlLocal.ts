/**
 * The desktop's native Local SQL engine: DuckDB through `@duckdb/node-api` in
 * its own utilityProcess. The renderer reaches it through `window.lingua.sqlLocal`;
 * web builds have no bridge and keep DuckDB-WASM.
 */

import type { SqlColumnMetadata, SqlStorageMode } from './sqlWorkspace';

/** Which engine runs Local SQL; `native` falls back to WASM when it cannot start. */
export type SqlLocalEnginePreference = 'native' | 'wasm';

export interface SqlLocalStatus {
  available: boolean;
  /** DuckDB's version once the engine has started, e.g. `v2.0.1`. */
  version?: string;
}

export interface SqlLocalMountedFolder {
  /** Display name of the mounted folder (its basename, never a raw home path). */
  name: string;
  readOnly: true;
}

export type SqlLocalMountResult =
  | { ok: true; folder: SqlLocalMountedFolder }
  | { ok: false; reason: 'canceled' | 'blocked' | 'invalid' | 'unavailable'; message?: string };

export interface SqlLocalOpened {
  engineId: string;
  storageMode: SqlStorageMode;
  version: string;
  /** Where registered files live; SQL names them by absolute path, the only kind DuckDB lets it read. */
  filesDir: string;
  /** Read-only folder mounted into Local DuckDB for zero-copy file/glob scans, if any. */
  mountedFolder?: SqlLocalMountedFolder | null;
}

export interface SqlLocalQueryResult {
  columns: SqlColumnMetadata[];
  rows: Array<Record<string, unknown>>;
  rowCount: number;
  tooLarge: boolean;
}

export interface SqlLocalStreamOpened {
  streamId: string;
  columns: SqlColumnMetadata[];
}

/**
 * `engine-gone` means the engine or its process ended; the next run starts a new one.
 * `database-busy` means a stopped statement still holds the saved database; a later open can succeed.
 */
export type SqlLocalErrorCode = 'engine-gone' | 'unavailable' | 'database-busy';

export interface SqlLocalError {
  message: string;
  code?: SqlLocalErrorCode;
}

/** Every bridge call settles to this, so DuckDB's message reaches the grid without Electron's IPC prefix. */
export type SqlLocalReply<T> = { ok: true; value: T } | { ok: false; error: SqlLocalError };

export interface SqlLocalBridge {
  status: () => Promise<SqlLocalStatus>;
  open: (persist: boolean) => Promise<SqlLocalReply<SqlLocalOpened>>;
  connect: (engineId: string) => Promise<SqlLocalReply<string>>;
  query: (connectionId: string, sql: string) => Promise<SqlLocalReply<SqlLocalQueryResult>>;
  stream: (connectionId: string, sql: string) => Promise<SqlLocalReply<SqlLocalStreamOpened>>;
  /** The next batch of a stream, null once DuckDB has no more rows. */
  next: (streamId: string) => Promise<SqlLocalReply<Array<Record<string, unknown>> | null>>;
  cancel: (connectionId: string) => Promise<SqlLocalReply<boolean>>;
  closeConnection: (connectionId: string) => Promise<SqlLocalReply<null>>;
  registerFile: (engineId: string, name: string, bytes: Uint8Array) => Promise<SqlLocalReply<null>>;
  registerEmptyFile: (engineId: string, name: string) => Promise<SqlLocalReply<null>>;
  dropFile: (engineId: string, name: string) => Promise<SqlLocalReply<null>>;
  readFile: (engineId: string, name: string) => Promise<SqlLocalReply<Uint8Array>>;
  /** `force` restarts the engine's process, for a statement that ignored Cancel. */
  terminate: (engineId: string, force: boolean) => Promise<SqlLocalReply<null>>;
  clearDatabase: () => Promise<SqlLocalReply<null>>;
  databaseBytes: () => Promise<SqlLocalReply<number | null>>;
  /** Returns the read-only folder currently mounted for this window, if any. */
  mountedFolder?: () => Promise<SqlLocalMountedFolder | null>;
  /** Mounts an approved project directory capability (`rootId`) read-only for zero-copy Local SQL scans. */
  mountProjectFolder?: (rootId: string) => Promise<SqlLocalMountResult>;
  /** Opens a native directory picker and mounts the chosen folder read-only for zero-copy Local SQL scans. */
  pickMountedFolder?: () => Promise<SqlLocalMountResult>;
  /** Detaches the currently mounted folder for this window. */
  unmountFolder?: () => Promise<{ ok: true }>;
}

/** Names the client generates for import, export, and cross-source staging files; nothing else is a file name. */
const SQL_LOCAL_FILE_NAME =
  /^lingua_(?:(?:import|export)_[A-Za-z0-9-]{1,64}\.(?:csv|tsv|json|ndjson|parquet|md|sql|xlsx)|remote_[A-Za-z0-9-]{1,64}\.ndjson)$/;

export const isSqlLocalFileName = (value: unknown): value is string =>
  typeof value === 'string' && SQL_LOCAL_FILE_NAME.test(value);

/** Ids main and the engine hand out. */
export const isSqlLocalId = (value: unknown): value is string =>
  typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value);

/** One registered file; import and Copy to Local stay well under it. */
export const SQL_LOCAL_MAX_FILE_BYTES = 256 * 1024 * 1024;
/** A file DuckDB wrote for an export; more than this stays a WASM-sized failure instead of a main-process spike. */
export const SQL_LOCAL_MAX_READ_BYTES = 1024 * 1024 * 1024;
export const SQL_LOCAL_MAX_CONNECTIONS = 64;
export const SQL_LOCAL_MAX_STREAMS = 64;
