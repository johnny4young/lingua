/**
 * DuckDB-WASM client wrapper.
 *
 * Lazy-bootstrap layer between the renderer and `@duckdb/duckdb-wasm`.
 * Three responsibilities:
 *
 *   1. **Lazy instantiate**. The 7 MiB WASM blob + worker ship in a
 *      separate Vite chunk (`duckdb-wasm`) and are fetched only when
 *      the SQL workspace tab opens for the first time. The instance
 *      is shared per-session — closing + reopening the panel reuses
 *      it.
 *
 *   2. **Execute a query** with soft-timeout + result cap. DuckDB-WASM
 *      does not expose a native abort for in-flight queries, so the
 *      timeout is a `Promise.race` — the worker keeps running until
 *      the WASM finishes the query, but the renderer surfaces a
 *      `'timeout'` result and the user can close the tab to free the
 *      worker.
 *
 *   3. **Arrow → JSON row mapping** with `MAX_RESULT_ROWS` +
 *      `MAX_RESULT_PREVIEW_BYTES` caps. BigInts come back as strings
 *      so JSON-serialisation never throws.
 *
 * Privacy posture:
 *
 *   - WASM blob is bundled with the app — no CDN fetch, no
 *     third-party origin. Matches the precedent of
 *     same-origin copied runtime assets.
 *   - Result cells are user content and never leave the renderer
 *     unless the user explicitly exports a capsule.
 *   - The instance + connections are renderer-scoped. There is no
 *     IPC bridge to the main process — desktop builds run the
 *     same code path as web.
 */

import { DuckDbEngineLifecycle } from './duckdbEngineLifecycle';
import { openOwnedDuckDb } from './duckdbPersistence';
import { openNativeEngine } from './duckdbNativeEngine';
import { useSettingsStore } from '../stores/settingsStore';
import type { SqlLocalBridge } from '../../shared/sqlLocal';
import {
  DEFAULT_QUERY_TIMEOUT_MS,
  MAX_QUERY_TIMEOUT_MS,
  OPFS_SQL_DB_FILE,
  type SqlColumnMetadata,
  type SqlImportFormat,
  type SqlPhaseTimings,
  type SqlQueryStatus,
  type SqlStorageMode,
} from '../../shared/sqlWorkspace';
import { isClientAbortError, isConfirmedServerCancel, runClock } from '../../shared/sqlDriver';
import { isLocalWriteSql, isNonAtomicWriteBatch, sqlCodeOnly } from '../../shared/sqlStatements';
import type { RowEditFailure } from '../../shared/sqlRowEdits';
import type { LocalCopyColumn, LocalCopyOrigin } from '../../shared/sqlCopyToLocal';
import type {
  SqlImportColumnMap,
  SqlImportCsvOptions,
  SqlImportTarget,
} from '../../shared/sqlImportPlan';
import {
  CLOSE_EXTENSION_REPOSITORY_SQL,
  VENDORED_DUCKDB_EXTENSIONS,
  VENDORED_EXTENSIONS_DIR,
  createExtensionLoader,
  fetchRuntimeAssetWithRetry,
  fetchVerifiedWasmUrl,
  missingExtensionMessage,
  missingExtensionName,
  readExtensionToBlobUrl,
  runWithExtensions,
  type DuckDbExtensionLoaders,
  type VendoredDuckDbExtension,
} from './duckdbExtensions';
import {
  countSqlStatements,
  duckDbErrorDetail,
  errorMessageForUser,
  mapArrowTable,
  readResultStream,
  type ArrowTableLike,
  type SqlResultCursor,
} from './duckdbArrow';
import {
  DuckDbEngineLoadError,
  copyBatchesIntoTableWithEngine,
  importFileAsTableWithEngine,
  previewImportFileWithEngine,
  readCountValue,
  type ImportPreview,
  type ImportResult,
} from './duckdbImport';
export { DuckDbEngineLoadError };
import '../i18n/sqlLocalEngineCatalog';

export {
  VENDORED_DUCKDB_EXTENSIONS,
  countSqlStatements,
  createExtensionLoader,
  duckDbErrorDetail,
  fetchRuntimeAssetWithRetry,
  mapArrowTable,
  missingExtensionMessage,
  missingExtensionName,
  readExtensionToBlobUrl,
  readResultStream,
  runWithExtensions,
  type ArrowTableLike,
  type ImportPreview,
  type ImportResult,
  type SqlResultCursor,
};

// ---------------------------------------------------------------------------
// Public types — what the panel + tests consume.
// ---------------------------------------------------------------------------

/**
 * Outcome of an `executeQuery` call. Always resolves; the panel
 * checks `status` to dispatch on success vs error.
 */
export interface DuckDbExecuteOutcome {
  status: SqlQueryStatus;
  rows: Array<Record<string, unknown>>;
  columns: SqlColumnMetadata[];
  rowCount: number;
  durationMs: number;
  /** Execute and fetch milliseconds of a streamed statement. */
  phases?: SqlPhaseTimings;
  tooLarge: boolean;
  /** Reading stopped at the row window, so `rowCount` is a lower bound. */
  rowCountIsLowerBound?: boolean;
  /** Set on `cancelled` or `timeout`: DuckDB had not stopped within the settle window. */
  stillRunning?: boolean;
  /** The write finished before stop or timeout could abort it. */
  completedAfterCancel?: true;
  /** Stop, timeout, or engine crash happened before DuckDB confirmed whether a write committed. */
  outcomeUnknown?: true;
  /** With `keepCursor`, the open stream past the window; the caller must close it. */
  cursor?: SqlResultCursor;
  statementCount: number;
  errorMessage?: string;
  /** True when the result includes rows from an external/file database connection (`remote(...)` or connection run). */
  fromConnection?: true;
}

/**
 * Per-tab connection handle. The panel holds one of these for its
 * lifetime; `close()` on unmount releases the DuckDB connection back
 * to the engine.
 */
/** A single statement's result, read one Arrow batch at a time. */
export interface DuckDbResultStream {
  fields: () => ArrowTableLike['schema']['fields'];
  /** The next batch, or null once the result is exhausted. */
  next: () => Promise<ArrowTableLike | null>;
}

export interface DuckDbConnection {
  query: (sql: string) => Promise<{
    columns: SqlColumnMetadata[];
    rows: Array<Record<string, unknown>>;
    rowCount: number;
    tooLarge: boolean;
  }>;
  /** Streams one statement so reading can stop at the row window; absent on engines that cannot. */
  stream?: (sql: string) => Promise<DuckDbResultStream>;
  /** Asks DuckDB to stop the streamed query; cooperative, so a long operator may finish first. */
  cancel?: () => Promise<boolean>;
  close: () => Promise<void>;
}

// ---------------------------------------------------------------------------
// Pluggable engine seam. Production loads `@duckdb/duckdb-wasm` via a
// dynamic `import()` so the bundler emits it on a separate chunk;
// tests inject a synchronous in-memory stub.
// ---------------------------------------------------------------------------

/**
 * Minimal surface the wrapper depends on. Lets `duckdbClient.test.ts`
 * inject a mock without standing up the whole DuckDB engine. The
 * production loader resolves to the real instance.
 *
 * `registerFile` / `dropFile` are OPTIONAL on the
 * handle so the existing in-memory test stubs (which only implement
 * `connect` + `terminate`) keep type-checking. The import helpers fall
 * back gracefully (and tests opt in by implementing them).
 */
export interface DuckDbEngineHandle {
  connect: () => Promise<DuckDbConnection>;
  /** `force` stops an engine whose statement ignored Cancel; only the native engine needs it. */
  terminate: (options?: { force?: boolean }) => Promise<void>;
  /**
   * Register a virtual file from a byte buffer so `read_csv_auto` /
   * `read_json_auto` / `read_parquet` can read it by `name`. Maps onto
   * `AsyncDuckDB.registerFileBuffer`. Re-registering the same name
   * overwrites it.
   */
  registerFile?: (name: string, data: Uint8Array) => Promise<void>;
  /**
   * Drop a previously-registered virtual file. Maps onto
   * `AsyncDuckDB.dropFile`. Best-effort — a missing name resolves.
   */
  dropFile?: (name: string) => Promise<void>;
  /** An empty virtual file that `COPY … TO` can write into. */
  registerEmptyFile?: (name: string) => Promise<void>;
  /** The bytes of a virtual file, after `COPY … TO` wrote it. */
  readFile?: (name: string) => Promise<Uint8Array>;
  /** Loads Lingua's copy of the JSON extension; false when it could not. */
  loadJsonExtension?: () => Promise<boolean>;
  /** The path SQL names a registered file by; WASM reads the bare name, the native engine an absolute path. */
  filePath?: (name: string) => string;
  /** Desktop `sqlLocal` engine id when backed by the native utilityProcess, enabling direct main-process staging. */
  nativeEngineId?: string;
}

/**
 * Factory that produces an engine handle. Production: dynamic
 * `import('@duckdb/duckdb-wasm')` + worker spawn. Tests: in-memory
 * `Map` of name → response.
 */
export type DuckDbEngineFactory = () => Promise<DuckDbEngineHandle>;

let activeFactory: DuckDbEngineFactory | null = null;
let engineLifecycle = createEngineLifecycle();

function createEngineLifecycle(): DuckDbEngineLifecycle<DuckDbEngineHandle> {
  return new DuckDbEngineLifecycle(() => (activeFactory ?? productionEngineFactory)());
}

// ---------------------------------------------------------------------------
// opt-in table persistence.
//
// The engine is a session singleton. The user's persistence preference
// is captured into `desiredPersistence` BEFORE the first instantiate
// (the panel calls `configureDuckDbPersistence` on mount); the factory
// reads it once and resolves the actual backing into
// `resolvedStorageMode`. Changing the toggle therefore takes effect on
// the next reload — or immediately after `flushAndReleaseDuckDbEngine`
// drops the singleton (the Settings "Reconnect now" action).
// ---------------------------------------------------------------------------

/** The user's requested persistence preference, applied on next instantiate. */
let desiredPersistence = false;
/** The backing the live (or last) engine actually resolved to. */
let resolvedStorageMode: SqlStorageMode = 'memory';
/** The storage backing requested when the live (or last) engine resolved. */
let resolvedStorageRequestedMode: SqlStorageMode = 'memory';

/** Which engine the live (or last) generation runs, and why it is not the native one when it asked for it. */
export interface ResolvedLocalEngine {
  engine: 'native' | 'wasm';
  version?: string;
  fallback?: 'unavailable' | 'failed';
  reason?: string;
}
let resolvedLocalEngine: ResolvedLocalEngine | null = null;
const resolvedLocalEngineListeners = new Set<() => void>();

function setResolvedLocalEngine(next: ResolvedLocalEngine | null): void {
  resolvedLocalEngine = next;
  for (const listener of resolvedLocalEngineListeners) listener();
}

export function getResolvedLocalEngine(): ResolvedLocalEngine | null {
  return resolvedLocalEngine;
}

/** For `useSyncExternalStore`: Settings re-renders when an engine resolves. */
export function subscribeResolvedLocalEngine(listener: () => void): () => void {
  resolvedLocalEngineListeners.add(listener);
  return () => resolvedLocalEngineListeners.delete(listener);
}

// Bumped whenever the local engine's tables are lost, so a caller can tell tables it made are gone.
let dataGeneration = 0;
const dataGenerationListeners = new Set<() => void>();

export function getDuckDbDataGeneration(): number {
  return dataGeneration;
}

export function subscribeDuckDbDataGeneration(listener: () => void): () => void {
  dataGenerationListeners.add(listener);
  return () => dataGenerationListeners.delete(listener);
}

function bumpDataGeneration(): void {
  dataGeneration += 1;
  for (const listener of dataGenerationListeners) listener();
}

/** Releasing the live engine loses its tables unless they are in a file the next engine opens too. */
function bumpDataGenerationOnRelease(): void {
  if (engineLifecycle.isActive && !(resolvedStorageMode === 'opfs' && desiredPersistence)) bumpDataGeneration();
}

/** The desktop's native engine bridge; absent on web. */
function nativeBridge(): SqlLocalBridge | null {
  return typeof window === 'undefined' ? null : (window.lingua?.sqlLocal ?? null);
}

/**
 * OPFS file names DuckDB may create for the persistent database — the
 * database file plus its write-ahead-log sidecar. Derived from
 * `OPFS_SQL_DB_PATH` minus the `opfs://` protocol prefix. Used by the
 * clear-data action to remove every artifact.
 */
const OPFS_SQL_DB_FILE_NAMES: readonly string[] = (() => {
  const base = OPFS_SQL_DB_FILE;
  // Staged copies an interrupted storage migration can leave behind: earlier builds' names, then the package's.
  const leftovers = ['.lingua-migrating', '.wal.lingua-migrating', '.wal.lingua-previous', '.origin-migration-staging', '.wal.origin-migration-staging', '.wal.origin-migration-previous'];
  return [base, `${base}.wal`, ...leftovers.map(suffix => `${base}${suffix}`)];
})();

/**
 * Set the persistence preference for the NEXT engine instantiate. A
 * no-op against an already-running engine — the caller reloads or calls
 * `flushAndReleaseDuckDbEngine` to re-resolve. Idempotent.
 */
export function configureDuckDbPersistence(persist: boolean): void {
  desiredPersistence = persist === true;
}

/** The storage backing of the live (or most recently resolved) engine. */
export function getResolvedSqlStorageMode(): SqlStorageMode {
  return resolvedStorageMode;
}

/** The storage backing requested for the live (or most recently resolved) engine. */
export function getResolvedSqlStorageRequestMode(): SqlStorageMode {
  return resolvedStorageRequestedMode;
}

/**
 * Whether this environment exposes OPFS. The presence of
 * `navigator.storage.getDirectory` on the main thread is a reliable
 * proxy for the worker-side sync-access-handle support DuckDB needs;
 * the actual `db.open` is still wrapped in a fallback in case the
 * handle acquisition fails at runtime (cross-tab lock, private mode).
 */
export function isOpfsStorageAvailable(): boolean {
  return (
    typeof navigator !== 'undefined' &&
    typeof navigator.storage !== 'undefined' &&
    typeof navigator.storage.getDirectory === 'function'
  );
}

/**
 * Reset the reported backing as the last step of a release transition.
 * A factory already in flight may resolve OPFS after release starts; doing
 * this earlier would leave its stale mode visible after the engine is gone.
 */
function resetResolvedStorageMode(): void {
  resolvedStorageMode = 'memory';
  resolvedStorageRequestedMode = 'memory';
}

/**
 * Flush + release on app/tab teardown (or the Settings
 * "Reconnect now" action). Checkpoints first when persistent so the WAL
 * lands in the OPFS file, then terminates so the handle releases
 * cleanly and the next session/tab re-opens without a stale-lock
 * fallback. Durability does not depend on this completing: the client
 * already checkpoints after every write.
 */
export async function flushAndReleaseDuckDbEngine(): Promise<void> {
  const checkpoint = resolvedStorageMode === 'opfs';
  bumpDataGenerationOnRelease();
  await engineLifecycle.release({
    beforeTerminate: checkpoint
      ? async engine => {
          const connection = await engine.connect();
          try {
            await connection.query('CHECKPOINT');
          } finally {
            await connection.close();
          }
        }
      : undefined,
    afterTerminate: async () => resetResolvedStorageMode(),
  });
}

/**
 * Delete the persisted DuckDB database from OPFS. Releases the engine
 * first (it holds an exclusive sync-access handle that would block
 * `removeEntry`), then removes the database file + WAL sidecar. The
 * next `getDuckDbEngine` re-instantiates; re-opening the (now absent)
 * OPFS path yields a fresh empty database. Idempotent — a missing file
 * is swallowed. Rejects when the native file could not be removed, e.g.
 * while another window's engine holds it.
 */
export async function clearPersistedSqlDatabase(): Promise<void> {
  bumpDataGeneration();
  await engineLifecycle.release({
    afterTerminate: async () => {
      // Either engine may have written: the native file and the OPFS copy both go.
      const bridge = nativeBridge();
      const native = bridge
        ? await bridge.clearDatabase().catch((error: unknown) => ({ ok: false as const, error: { message: error instanceof Error ? error.message : String(error) } }))
        : null;
      if (isOpfsStorageAvailable()) {
        try {
          const root = await navigator.storage.getDirectory();
          for (const name of OPFS_SQL_DB_FILE_NAMES) {
            try {
              await root.removeEntry(name);
            } catch {
              /* NotFoundError — never existed; idempotent */
            }
          }
        } catch {
          /* getDirectory failed — nothing to clear */
        }
      }
      resetResolvedStorageMode();
      if (native && !native.ok) throw new Error(native.error.message);
    },
  });
}

/**
 * Size of the persisted SQL database files in OPFS, in bytes: 0 when there are
 * none, null when the size cannot be read (no OPFS, or a live engine holds the
 * file's exclusive handle).
 */
export async function persistedSqlDatabaseBytes(): Promise<number | null> {
  const native = nativeBridge();
  const nativeBytes = native ? await native.databaseBytes().then(reply => (reply.ok ? reply.value : null), () => null) : 0;
  const opfsBytes = await persistedOpfsBytes();
  return nativeBytes === null || opfsBytes === null ? null : nativeBytes + opfsBytes;
}

async function persistedOpfsBytes(): Promise<number | null> {
  if (!isOpfsStorageAvailable()) return 0;
  try {
    const root = await navigator.storage.getDirectory();
    let total = 0;
    for (const name of OPFS_SQL_DB_FILE_NAMES) {
      try {
        const handle = await root.getFileHandle(name);
        total += (await handle.getFile()).size;
      } catch (error) {
        if ((error as { name?: string })?.name !== 'NotFoundError') return null;
      }
    }
    return total;
  } catch {
    return null;
  }
}

/**
 * Approximate origin storage in use, in bytes, via
 * `navigator.storage.estimate()`. This is ORIGIN-WIDE (OPFS + caches +
 * IndexedDB + localStorage), not the database file alone, so the UI
 * labels it as approximate. Returns `null` when the API is absent.
 */
export async function estimateOriginStorageBytes(): Promise<number | null> {
  if (
    typeof navigator === 'undefined' ||
    typeof navigator.storage === 'undefined' ||
    typeof navigator.storage.estimate !== 'function'
  ) {
    return null;
  }
  try {
    const { usage } = await navigator.storage.estimate();
    return typeof usage === 'number' ? usage : null;
  } catch {
    return null;
  }
}

/**
 * Test seam: swap the engine factory + reset the cached singleton.
 * The production code never calls this; vitest cases call it from
 * `beforeEach` to inject the in-memory mock.
 */
export function __setDuckDbEngineFactoryForTests(
  factory: DuckDbEngineFactory | null
): void {
  activeFactory = factory;
  engineLifecycle = createEngineLifecycle();
  resolvedStorageMode = 'memory';
  resolvedStorageRequestedMode = 'memory';
  setResolvedLocalEngine(null);
  desiredPersistence = false;
}

/**
 * Test seam — force the resolved storage mode so the CHECKPOINT-on-write
 * path can be exercised without a real OPFS-backed engine.
 */
export function __setResolvedSqlStorageModeForTests(
  mode: SqlStorageMode,
  requestedMode: SqlStorageMode = mode
): void {
  resolvedStorageMode = mode;
  resolvedStorageRequestedMode = requestedMode;
}

/**
 * Get-or-instantiate the engine. First call lazy-imports the
 * `@duckdb/duckdb-wasm` chunk; subsequent calls return the cached
 * Promise. Failed generations are dropped so the user-driven retry path
 * can start a new engine without replacing a newer live generation.
 */
export async function getDuckDbEngine(): Promise<DuckDbEngineHandle> {
  return engineLifecycle.get();
}

/**
 * Production factory. Dynamically imports `@duckdb/duckdb-wasm` so
 * the bundler emits it on the `duckdb-wasm` chunk (see
 * `vite.web.config.mts` + `vite.renderer.config.mts`). Desktop keeps
 * the WASM blob bundled; the standalone web build points the >25 MiB
 * WASM at the public R2 runtime prefix because Cloudflare Pages
 * rejects oversized single assets. The EH build, because the MVP one
 * fails on any C++ exception that DuckDB catches, including internal ones.
 */
async function productionEngineFactory(): Promise<DuckDbEngineHandle> {
  const bridge = useSettingsStore.getState().sqlWorkspaceLocalEngine === 'native' ? nativeBridge() : null;
  if (bridge) {
    try {
      const status = await bridge.status();
      if (status.available) return await nativeEngineFactory(bridge);
      setResolvedLocalEngine({ engine: 'wasm', fallback: 'unavailable' });
    } catch (error) {
      setResolvedLocalEngine({ engine: 'wasm', fallback: 'failed', reason: error instanceof Error ? error.message : String(error) });
    }
  } else {
    setResolvedLocalEngine({ engine: 'wasm' });
  }
  return wasmEngineFactory();
}

async function nativeEngineFactory(bridge: SqlLocalBridge): Promise<DuckDbEngineHandle> {
  const requested: SqlStorageMode = desiredPersistence ? 'opfs' : 'memory';
  const native = await openNativeEngine(bridge, desiredPersistence, gone => {
    void engineLifecycle.releaseIfCurrent(gone, {
      afterTerminate: async () => {
        // Only the live engine's death counts, and a dead process keeps only what its file holds.
        if (resolvedStorageMode !== 'opfs') bumpDataGeneration();
        resetResolvedStorageMode();
      },
    });
  });
  resolvedStorageMode = native.storageMode;
  resolvedStorageRequestedMode = requested;
  setResolvedLocalEngine({ engine: 'native', version: native.version });
  return native.handle;
}

async function wasmEngineFactory(): Promise<DuckDbEngineHandle> {
  const persist = desiredPersistence;
  const requestedStorageMode: SqlStorageMode = persist ? 'opfs' : 'memory';
  // Dynamic imports keep the chunk lazy. The browser fetches the
  // ~1 MiB JS shim first; the WASM only when DuckDB
  // actually instantiates.
  const duckdb = await import('@duckdb/duckdb-wasm');
  const workerModule = await import(
    '@duckdb/duckdb-wasm/dist/duckdb-browser-eh.worker.js?url'
  );
  const workerUrl: string = workerModule.default;
  let wasmUrl: string;
  let revokeWasmUrl: (() => void) | null = null;
  if (__LINGUA_DUCKDB_WASM_URL__) {
    const expectedSha256 = __LINGUA_DUCKDB_WASM_SHA256__;
    if (expectedSha256) {
      wasmUrl = await fetchVerifiedWasmUrl(
        __LINGUA_DUCKDB_WASM_URL__,
        expectedSha256
      );
      const blobUrl = wasmUrl;
      revokeWasmUrl = () => URL.revokeObjectURL(blobUrl);
    } else {
      wasmUrl = __LINGUA_DUCKDB_WASM_URL__;
    }
  } else {
    const wasmModule = await import(
      '@duckdb/duckdb-wasm/dist/duckdb-eh.wasm?url'
    );
    wasmUrl = wasmModule.default;
  }
  let terminateWorker: (() => void) | undefined;
  try {
    const opened = await openOwnedDuckDb(async () => {
      const worker = new Worker(workerUrl);
      // Worker.terminate is idempotent, so the handle and db.terminate may both call it.
      const terminateWorker = () => worker.terminate();
      try {
        const logger = new duckdb.ConsoleLogger(duckdb.LogLevel.WARNING);
        const db = new duckdb.AsyncDuckDB(logger, worker);
        await db.instantiate(wasmUrl);
        return { db, terminateWorker };
      } catch (error) {
        terminateWorker();
        throw error;
      }
    }, {
      persist,
      storage: isOpfsStorageAvailable() ? navigator.storage : undefined,
      protocol: duckdb.DuckDBDataProtocol.BROWSER_FSACCESS,
      accessMode: duckdb.DuckDBAccessMode.READ_WRITE,
    });
    const { db } = opened.instance;
    terminateWorker = opened.instance.terminateWorker;
    // A verified blob stays alive until both the persistent attempt and any clean fallback instantiate.
    revokeWasmUrl?.();
    revokeWasmUrl = null;
    const runAlone = async (sql: string) => {
      const connection = await db.connect();
      try {
        await connection.query(sql);
      } finally {
        await connection.close();
      }
    };
    // After the open above, which replaces the database and its settings.
    for (const sql of CLOSE_EXTENSION_REPOSITORY_SQL) await runAlone(sql);
    const extensionLoader = (name: VendoredDuckDbExtension) =>
      createExtensionLoader(runAlone, () =>
        readExtensionToBlobUrl(
          new URL(/* @vite-ignore */ `${VENDORED_EXTENSIONS_DIR}/${name}.duckdb_extension.wasm`, import.meta.url).href
        )
      );
    const extensions: DuckDbExtensionLoaders = {
      json: extensionLoader('json'),
      icu: extensionLoader('icu'),
      parquet: extensionLoader('parquet'),
    };
    // ICU cannot wait for first use: `now() - INTERVAL` fails without it and never asks for it.
    await Promise.all([extensions.json(), extensions.icu()]);
    resolvedStorageMode = opened.mode;
    resolvedStorageRequestedMode = requestedStorageMode;
    return {
      loadJsonExtension: extensions.json,
      connect: async (): Promise<DuckDbConnection> => {
        const connection = await db.connect();
        // A cancel during an extension load has no statement to stop yet.
        let stopped = false;
        const withExtensions = <T>(sql: string, run: () => Promise<T>) => {
          stopped = false;
          return runWithExtensions(sql, run, extensions, () => stopped);
        };
        return {
          query: async (sql: string) => {
            const arrowTable = await withExtensions(sql, () => connection.query(sql));
            return mapArrowTable(arrowTable);
          },
          stream: async (sql: string) => {
            const reader = await withExtensions(sql, async () => {
              const opened = await connection.send(sql, true);
              await opened.open();
              return opened;
            });
            return {
              fields: () => reader.schema?.fields ?? [],
              next: async () => {
                const step = await reader.next();
                return step.done ? null : (step.value as unknown as ArrowTableLike);
              },
            };
          },
          cancel: () => {
            stopped = true;
            return connection.cancelSent();
          },
          close: async () => {
            await connection.close();
          },
        };
      },
      // virtual-file registration surface. DuckDB's
      // `read_*` table functions read by registered `name`; the import
      // helpers register the file bytes here, run the reader, then drop
      // the file. `registerFileBuffer` accepts both text (CSV/JSON) and
      // binary (Parquet) payloads.
      registerFile: async (name: string, data: Uint8Array) => {
        await db.registerFileBuffer(name, data);
      },
      dropFile: async (name: string) => {
        await db.dropFile(name);
      },
      registerEmptyFile: async (name: string) => {
        await db.registerEmptyFileBuffer(name);
      },
      readFile: (name: string) => db.copyFileToBuffer(name),
      terminate: async () => {
        try {
          await db.terminate();
        } finally {
          terminateWorker?.();
        }
      },
    };
  } catch (err) {
    // Reclaim the worker (and any verified blob URL) before the
    // rejection propagates up to the `getDuckDbEngine` cache-reset path.
    revokeWasmUrl?.();
    try {
      terminateWorker?.();
    } catch {
      /* defensive — terminating a worker should never throw */
    }
    throw err;
  }
}

// ---------------------------------------------------------------------------
// Arrow → JSON mapping with caps. Extracted as a helper so tests can
// exercise it without the full DuckDB stack.
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// executeQuery — the public entry point the panel consumes.
// ---------------------------------------------------------------------------

export interface ExecuteQueryOptions {
  /** Per-call timeout override. Capped at `MAX_QUERY_TIMEOUT_MS`. */
  timeoutMs?: number;
  /** Aborting asks DuckDB to stop and resolves `cancelled`. */
  signal?: AbortSignal;
  /** Keep a windowed result's stream open as `outcome.cursor` instead of cancelling it. */
  keepCursor?: boolean;
}

/** How long a cancelled or timed-out query gets to actually stop before the outcome reports it still running. */
export const CANCEL_SETTLE_MS = 5_000;

interface QueryTimeoutSentinel {
  readonly __sqlWorkspaceTimeout: true;
}
/**
 * Private race marker for the soft-timeout path. Keep it object-shaped instead
 * of a string so a query result can never collide with it accidentally.
 */
const TIMEOUT_SENTINEL: QueryTimeoutSentinel = { __sqlWorkspaceTimeout: true };

function isTimeoutSentinel(value: unknown): value is QueryTimeoutSentinel {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as Partial<QueryTimeoutSentinel>).__sqlWorkspaceTimeout === true
  );
}

function emptyOutcome(
  status: DuckDbExecuteOutcome['status'],
  start: number,
  statementCount: number,
  errorMessage?: string
): DuckDbExecuteOutcome {
  return {
    status,
    rows: [],
    columns: [],
    rowCount: 0,
    durationMs: Math.round(performance.now() - start),
    tooLarge: false,
    statementCount,
    ...(errorMessage !== undefined ? { errorMessage } : {}),
  };
}

async function openConnection(
  start: number
): Promise<{ connection: DuckDbConnection } | { failure: DuckDbExecuteOutcome }> {
  let engine: DuckDbEngineHandle;
  try {
    engine = await getDuckDbEngine();
  } catch (err) {
    return { failure: emptyOutcome('engine-load-failed', start, 0, errorMessageForUser(err, 'unknown')) };
  }
  try {
    return { connection: await engine.connect() };
  } catch (err) {
    return {
      failure: emptyOutcome('engine-load-failed', start, 0, errorMessageForUser(err, 'connect failed')),
    };
  }
}

/** A query DuckDB may still be running blocks the worker, so its close is not awaited. */
const mayStillRun = (outcome: DuckDbExecuteOutcome | undefined) => outcome?.stillRunning === true;

async function closeQuietly(connection: DuckDbConnection, wait: boolean): Promise<void> {
  const closing = connection.close().catch(() => {
    /* defensive: closing twice should not propagate */
  });
  if (wait) await closing;
}

/**
 * Flush the WAL to the OPFS database file so a hard reload or crash does
 * not lose the writes. Best-effort: a failed CHECKPOINT never turns a
 * successful query into an error, and it is a cheap no-op on a read.
 */
async function checkpointIfPersistent(connection: DuckDbConnection): Promise<void> {
  if (resolvedStorageMode !== 'opfs') return;
  try {
    await connection.query('CHECKPOINT');
  } catch {
    /* durability is best-effort; the query already succeeded */
  }
}

const isResultStatus = (status: DuckDbExecuteOutcome['status']) =>
  status === 'success' || status === 'too-large';

const releasedConnections = new WeakSet<DuckDbConnection>();

/** Closing a cursor checkpoints what the run wrote, then frees the connection it kept. */
const releaseCursor = (connection: DuckDbConnection) => async () => {
  releasedConnections.add(connection);
  await checkpointIfPersistent(connection);
  await closeQuietly(connection, true);
};

interface RunOnConnectionOptions extends ExecuteQueryOptions {
  /** Statement runs inside an uncommitted transaction, so a late write must roll back rather than report completed. */
  inTransaction?: boolean;
}

/** Runs one piece of SQL on an open connection, racing the timeout and the abort signal. */
async function runOnConnection(
  connection: DuckDbConnection,
  trimmed: string,
  options: RunOnConnectionOptions
): Promise<DuckDbExecuteOutcome> {
  const start = performance.now();
  const statementCount = countSqlStatements(trimmed);
  const timeoutMs = Math.min(options.timeoutMs ?? DEFAULT_QUERY_TIMEOUT_MS, MAX_QUERY_TIMEOUT_MS);
  const isWrite = isLocalWriteSql(trimmed);
  const preserveWrite = isWrite && !options.inTransaction;
  let timeoutHandle: ReturnType<typeof setTimeout> | null = null;
  let settleHandle: ReturnType<typeof setTimeout> | null = null;
  const timeoutPromise = new Promise<QueryTimeoutSentinel>((resolve) => {
    timeoutHandle = setTimeout(() => resolve(TIMEOUT_SENTINEL), timeoutMs);
  });
  let removeAbortListener = () => {};
  const abortPromise = new Promise<'aborted'>((resolve) => {
    if (options.signal?.aborted) {
      resolve('aborted');
      return;
    }
    const onAbort = () => resolve('aborted');
    options.signal?.addEventListener('abort', onAbort, { once: true });
    removeAbortListener = () => options.signal?.removeEventListener('abort', onAbort);
  });
  const stopped = (status: 'timeout' | 'cancelled', stillRunning: boolean, outcomeUnknown?: true): DuckDbExecuteOutcome => ({
    ...emptyOutcome(
      status,
      start,
      statementCount,
      status === 'timeout' ? 'Query exceeded timeout' : 'Query cancelled'
    ),
    ...(stillRunning ? { stillRunning } : {}),
    ...(outcomeUnknown ? { outcomeUnknown } : {}),
  });
  // Aborted while the connection opened: send nothing.
  if (options.signal?.aborted) {
    if (timeoutHandle !== null) clearTimeout(timeoutHandle);
    removeAbortListener();
    return stopped('cancelled', false);
  }
  try {
    // One statement streams, so it can stop at the row window and be cancelled.
    const stream = statementCount === 1 ? connection.stream : undefined;
    // A stream answers once DuckDB has a result to read: execute ends there and fetch begins.
    const clock = stream ? runClock() : undefined;
    type QueryValue = {
      columns: SqlColumnMetadata[];
      rows: Array<Record<string, unknown>>;
      rowCount: number;
      tooLarge: boolean;
      rowCountIsLowerBound?: boolean;
      cursor?: SqlResultCursor;
    };
    const queryPromise: Promise<QueryValue> = stream
      ? stream(trimmed).then((result) => {
          clock?.ran();
          return readResultStream(result, connection.cancel, options.keepCursor ? { keepOpen: releaseCursor(connection) } : {});
        })
      : connection.query(trimmed);
    // The connection closes after the caller is done, so a query that loses the race rejects late.
    void queryPromise.catch(() => {});
    const raceResult = await Promise.race([queryPromise, timeoutPromise, abortPromise]);
    if (isTimeoutSentinel(raceResult) || raceResult === 'aborted') {
      const status = raceResult === 'aborted' ? 'cancelled' : 'timeout';
      // A timeout stops the statement like Cancel does, then waits to learn whether DuckDB stopped.
      await connection.cancel?.().catch(() => false);
      const settled = await Promise.race<
        { kind: 'resolved'; value: QueryValue } | { kind: 'rejected'; error: unknown } | { kind: 'pending' }
      >([
        queryPromise.then(
          (value) => ({ kind: 'resolved' as const, value }),
          (error: unknown) => ({ kind: 'rejected' as const, error })
        ),
        new Promise<{ kind: 'pending' }>((resolve) => {
          settleHandle = setTimeout(() => resolve({ kind: 'pending' }), CANCEL_SETTLE_MS);
        }),
      ]);
      if (settled.kind === 'resolved') {
        if (settled.value.cursor) {
          await settled.value.cursor.close().catch(() => undefined);
        }
        if (preserveWrite) {
          if (settled.value.rowCountIsLowerBound) {
            return stopped(status, false, true);
          }
          const { columns, rows, rowCount, tooLarge } = settled.value;
          const phases = clock?.phases({ columns });
          return {
            status: tooLarge ? 'too-large' : 'success',
            rows,
            columns,
            rowCount,
            durationMs: Math.round(performance.now() - start),
            ...(phases ? { phases } : {}),
            tooLarge,
            completedAfterCancel: true,
            statementCount,
          };
        }
        return stopped(status, false);
      }
      if (settled.kind === 'rejected') {
        const normalizedMsg = errorMessageForUser(settled.error, 'sql failed');
        const confirmedLocalCancel =
          isConfirmedServerCancel('duckdb', new Error(normalizedMsg)) || normalizedMsg === 'Query cancelled';
        if (confirmedLocalCancel) {
          const nonAtomicWrite = preserveWrite && (statementCount > 1 || isNonAtomicWriteBatch('duckdb', trimmed));
          return stopped(status, false, nonAtomicWrite ? true : undefined);
        }
        if (preserveWrite) {
          if ((settled.error as { code?: string } | null)?.code === 'engine-gone' || isClientAbortError(settled.error)) {
            return stopped(status, false, true);
          }
          return emptyOutcome('sql-error', start, statementCount, normalizedMsg);
        }
        return stopped(status, false);
      }
      // Still running past the settle window: close any cursor that arrives later.
      void queryPromise.then((late) => late.cursor?.close(), () => {});
      return stopped(status, true, preserveWrite ? true : undefined);
    }
    const { columns, rows, rowCount, tooLarge } = raceResult;
    const phases = clock?.phases({ columns });
    return {
      status: tooLarge ? 'too-large' : 'success',
      rows,
      columns,
      rowCount,
      durationMs: Math.round(performance.now() - start),
      ...(phases ? { phases } : {}),
      tooLarge,
      ...(raceResult.rowCountIsLowerBound ? { rowCountIsLowerBound: true } : {}),
      ...(raceResult.cursor ? { cursor: raceResult.cursor } : {}),
      statementCount,
    };
  } catch (err) {
    const outcome = emptyOutcome('sql-error', start, statementCount, errorMessageForUser(err, 'sql failed'));
    if (preserveWrite && (err as { code?: string } | null)?.code === 'engine-gone') {
      return { ...outcome, outcomeUnknown: true };
    }
    return outcome;
  } finally {
    if (timeoutHandle !== null) clearTimeout(timeoutHandle);
    if (settleHandle !== null) clearTimeout(settleHandle);
    removeAbortListener();
  }
}

/**
 * Run a SQL query against the lazy-loaded DuckDB engine. Always
 * settles to a `DuckDbExecuteOutcome` — never throws. The caller
 * checks `outcome.status` to dispatch on success vs error.
 *
 * Connection lifecycle: a fresh connection is opened per call and
 * closed on settle. DuckDB's `connect` is cheap (~ms) so we don't
 * hold one open between user-driven runs.
 */
export async function executeQuery(
  query: string,
  options: ExecuteQueryOptions = {}
): Promise<DuckDbExecuteOutcome> {
  const trimmed = query.trim();
  if (trimmed.length === 0) return { ...emptyOutcome('success', performance.now(), 0), durationMs: 0 };
  const opened = await openConnection(performance.now());
  if ('failure' in opened) return opened.failure;
  let outcome: DuckDbExecuteOutcome | undefined;
  try {
    outcome = await runOnConnection(opened.connection, trimmed, options);
    // An open cursor still reads on this connection; it checkpoints and closes it later.
    if (outcome.cursor) return outcome;
    if (isResultStatus(outcome.status) && !releasedConnections.has(opened.connection)) {
      await checkpointIfPersistent(opened.connection);
    }
    return outcome;
  } finally {
    if (!outcome?.cursor && !releasedConnections.has(opened.connection)) {
      await closeQuietly(opened.connection, !mayStillRun(outcome));
    }
  }
}

/**
 * Runs statements one by one on a single connection, so temp tables,
 * settings and transactions carry from one to the next. Stops at the
 * first statement that does not return a result; the outcomes cover
 * only the statements that ran.
 */
export interface SqlStatementTransformResult {
  sql: string;
  onSettled?: (outcome: DuckDbExecuteOutcome) => Promise<DuckDbExecuteOutcome>;
  onError?: () => Promise<void>;
}

export async function executeSqlScript(
  statements: ReadonlyArray<string>,
  options: ExecuteQueryOptions & {
    onStatement?: (index: number, outcome: DuckDbExecuteOutcome) => void;
    transformStatement?: (
      statement: string,
      index: number
    ) => Promise<SqlStatementTransformResult | { failure: DuckDbExecuteOutcome }>;
  } = {}
): Promise<DuckDbExecuteOutcome[]> {
  const pieces = statements.map((statement) => statement.trim()).filter((s) => s.length > 0);
  if (pieces.length === 0) return [];
  const opened = await openConnection(performance.now());
  if ('failure' in opened) return [opened.failure];
  const outcomes: DuckDbExecuteOutcome[] = [];
  let inUserTx = false;
  try {
    for (const [index, piece] of pieces.entries()) {
      // Only the last statement may keep its stream: the next one would invalidate it.
      const keepCursor = options.keepCursor === true && index === pieces.length - 1;
      // A kept stream defers the closing checkpoint, so flush what the earlier statements wrote first.
      if (keepCursor && index > 0) await checkpointIfPersistent(opened.connection);
      let sqlToRun = piece;
      let onSettled: SqlStatementTransformResult['onSettled'];
      let onError: SqlStatementTransformResult['onError'];
      if (options.transformStatement) {
        const transformed = await options.transformStatement(piece, index);
        if ('failure' in transformed) {
          outcomes.push(transformed.failure);
          options.onStatement?.(index, transformed.failure);
          break;
        }
        sqlToRun = transformed.sql;
        onSettled = transformed.onSettled;
        onError = transformed.onError;
      }
      const code = sqlCodeOnly(sqlToRun).trim();
      const opensTx = /^(?:begin|start\s+transaction)\b/i.test(code);
      const commitsTx = /^(?:commit|end)\b/i.test(code);
      const abortsTx = /^(?:rollback|abort)\b/i.test(code);
      const inTransaction = opensTx || abortsTx || (inUserTx && !commitsTx);
      let outcome: DuckDbExecuteOutcome;
      try {
        outcome = await runOnConnection(opened.connection, sqlToRun, { ...options, keepCursor, inTransaction });
        if (onSettled) {
          outcome = await onSettled(outcome);
        }
      } catch (err) {
        await onError?.();
        throw err;
      }
      if (isResultStatus(outcome.status)) {
        if (opensTx) inUserTx = true;
        else if (commitsTx || abortsTx) inUserTx = false;
      }
      outcomes.push(outcome);
      options.onStatement?.(index, outcome);
      if (!isResultStatus(outcome.status) || outcome.completedAfterCancel) break;
    }
    const last = outcomes[outcomes.length - 1];
    if (last?.cursor) return outcomes;
    if (!mayStillRun(last) && !releasedConnections.has(opened.connection) && outcomes.some((outcome) => isResultStatus(outcome.status))) {
      await checkpointIfPersistent(opened.connection);
    }
    return outcomes;
  } finally {
    if (!outcomes[outcomes.length - 1]?.cursor && !releasedConnections.has(opened.connection)) {
      await closeQuietly(opened.connection, !mayStillRun(outcomes[outcomes.length - 1]));
    }
  }
}

/**
 * Runs statements in one transaction on one connection. The first statement
 * that does not return a result rolls everything back; the outcomes cover the
 * statements that ran, plus a failed BEGIN or COMMIT.
 */
export async function executeSqlInTransaction(
  statements: ReadonlyArray<string>,
  options: Pick<ExecuteQueryOptions, 'timeoutMs' | 'signal'> = {}
): Promise<DuckDbExecuteOutcome[]> {
  const opened = await openConnection(performance.now());
  if ('failure' in opened) return [opened.failure];
  const { connection } = opened;
  let last: DuckDbExecuteOutcome | undefined;
  const run = async (sql: string, runOptions: RunOnConnectionOptions) =>
    (last = await runOnConnection(connection, sql.trim(), runOptions));
  const rollbackOptions: RunOnConnectionOptions =
    options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {};
  const outcomes: DuckDbExecuteOutcome[] = [];
  try {
    const begin = await run('BEGIN TRANSACTION', { ...options, inTransaction: true });
    if (!isResultStatus(begin.status)) return [begin];
    for (const statement of statements) {
      const outcome = await run(statement, { ...options, inTransaction: true });
      outcomes.push(outcome);
      if (!isResultStatus(outcome.status)) {
        if (!mayStillRun(outcome)) await run('ROLLBACK', rollbackOptions);
        return outcomes;
      }
    }
    const commit = await run('COMMIT', options);
    if (!isResultStatus(commit.status)) {
      if (!mayStillRun(commit) && !commit.outcomeUnknown) await run('ROLLBACK', rollbackOptions);
      return [...outcomes, commit];
    }
    if (commit.completedAfterCancel && outcomes.length > 0) {
      outcomes[outcomes.length - 1] = { ...outcomes[outcomes.length - 1]!, completedAfterCancel: true };
    }
    await checkpointIfPersistent(connection);
    return outcomes;
  } finally {
    await closeQuietly(connection, !mayStillRun(last));
  }
}

let activeEditTransactions = 0;
const editTransactionWaiters = new Set<() => void>();
const activeInstantPreviews = new Set<{ controller: AbortController; done: Promise<void> }>();

export function waitForIdleEditTransactions(signal?: AbortSignal): Promise<void> {
  if (activeEditTransactions === 0 || signal?.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const done = () => {
      editTransactionWaiters.delete(onTransactionIdle);
      signal?.removeEventListener('abort', done);
      resolve();
    };
    const onTransactionIdle = () => {
      if (activeEditTransactions === 0) done();
    };
    editTransactionWaiters.add(onTransactionIdle);
    signal?.addEventListener('abort', done, { once: true });
  });
}

/**
 * Runs `fn` as a preview a row-edit Commit can preempt; the idle check and the
 * registration share one synchronous step, and a preempted run reruns after it.
 */
export async function runWithInstantPreviewLock<T>(
  outerSignal: AbortSignal,
  fn: (signal: AbortSignal) => Promise<T | null>
): Promise<T | null> {
  for (;;) {
    while (activeEditTransactions > 0) {
      if (outerSignal.aborted) return null;
      await waitForIdleEditTransactions(outerSignal);
    }
    if (outerSignal.aborted) return null;
    const controller = new AbortController();
    const forwardAbort = () => controller.abort();
    outerSignal.addEventListener('abort', forwardAbort, { once: true });
    let markDone!: () => void;
    const done = new Promise<void>((resolve) => {
      markDone = resolve;
    });
    const entry = { controller, done };
    activeInstantPreviews.add(entry);
    let result: T | null;
    try {
      result = await fn(controller.signal);
    } finally {
      outerSignal.removeEventListener('abort', forwardAbort);
      activeInstantPreviews.delete(entry);
      markDone();
    }
    if (result !== null || outerSignal.aborted || activeEditTransactions === 0) return result;
  }
}

async function cancelAndAwaitActiveInstantPreviews(): Promise<void> {
  if (activeInstantPreviews.size === 0) return;
  const pending = [...activeInstantPreviews];
  for (const item of pending) item.controller.abort();
  await Promise.allSettled(pending.map((item) => item.done));
}

export interface DuckDbReadSession {
  query: (
    sql: string,
    options?: Omit<ExecuteQueryOptions, 'keepCursor'>
  ) => Promise<DuckDbExecuteOutcome>;
}

/**
 * Opens a single DuckDB connection so multi-step read probes (such as Instant
 * SQL's parser check + sampled SELECT) share one connection and close it once.
 */
export async function withDuckDbReadSession<T>(
  fn: (session: DuckDbReadSession) => Promise<T>
): Promise<{ ok: true; value: T } | { ok: false; failure: DuckDbExecuteOutcome }> {
  const opened = await openConnection(performance.now());
  if ('failure' in opened) return { ok: false, failure: opened.failure };
  let anyStillRunning = false;
  try {
    const value = await fn({
      query: async (sql: string, options: Omit<ExecuteQueryOptions, 'keepCursor'> = {}) => {
        const trimmed = sql.trim();
        if (trimmed.length === 0) {
          return { ...emptyOutcome('success', performance.now(), 0), durationMs: 0 };
        }
        const outcome = await runOnConnection(opened.connection, trimmed, options);
        if (mayStillRun(outcome)) anyStillRunning = true;
        return outcome;
      },
    });
    return { ok: true, value };
  } finally {
    await closeQuietly(opened.connection, !anyStillRunning);
  }
}

/**
 * Staged edits on one connection inside one transaction: each statement must
 * touch exactly one row, or everything is rolled back and nothing changes.
 */
export async function runEditTransaction(statements: ReadonlyArray<string>): Promise<{ applied: number } | { errorMessage: string } | { edit: RowEditFailure }> {
  activeEditTransactions += 1;
  try {
    await cancelAndAwaitActiveInstantPreviews();
    const opened = await openConnection(performance.now());
    if ('failure' in opened) return { errorMessage: opened.failure.errorMessage ?? 'The SQL engine could not start.' };
    const { connection } = opened;
    try {
      await connection.query('BEGIN TRANSACTION');
      for (const [index, statement] of statements.entries()) {
        const touched = readCountValue((await connection.query(statement)).rows[0]?.['Count']);
        if (touched !== 1) {
          await connection.query('ROLLBACK').catch(() => undefined);
          return { edit: { kind: 'conflict', change: index + 1, touched } };
        }
      }
      await connection.query('COMMIT');
      await checkpointIfPersistent(connection);
      return { applied: statements.length };
    } catch (err) {
      await connection.query('ROLLBACK').catch(() => undefined);
      return { errorMessage: errorMessageForUser(err, 'unknown') };
    } finally {
      await closeQuietly(connection, true);
    }
  } finally {
    activeEditTransactions = Math.max(0, activeEditTransactions - 1);
    if (activeEditTransactions === 0) {
      for (const waiter of [...editTransactionWaiters]) waiter();
    }
  }
}

/**
 * Drops the engine without a checkpoint, for a query that ignored Cancel.
 * In-memory tables are lost; the next run starts a fresh engine.
 */
export async function restartDuckDbEngine(): Promise<void> {
  bumpDataGenerationOnRelease();
  await engineLifecycle.release({ force: true, afterTerminate: async () => resetResolvedStorageMode() });
}

// ---------------------------------------------------------------------------
// File → DuckDB table.
//
// `previewImportFile` registers the file bytes and reads a 10-row sample
// + a total count WITHOUT creating a table, so the preview modal can show
// the user exactly what they're about to import. `importFileAsTable`
// registers the bytes (idempotent if the preview already did) and runs
// `CREATE TABLE … AS SELECT * FROM read_*(…)`. Both DROP the registered
// virtual file on settle (success OR failure) so a cancelled / errored
// import never leaves a phantom file pinned in the engine.
// ---------------------------------------------------------------------------

export async function previewImportFile(args: {
  fileName: string;
  format: SqlImportFormat;
  bytes: Uint8Array;
  csv?: SqlImportCsvOptions;
}): Promise<ImportPreview> {
  return previewImportFileWithEngine(getDuckDbEngine, args);
}

export async function importFileAsTable(args: {
  fileName: string;
  tableName: string;
  format: SqlImportFormat;
  bytes: Uint8Array;
  csv?: SqlImportCsvOptions;
  target?: SqlImportTarget;
  mapping?: ReadonlyArray<SqlImportColumnMap>;
}): Promise<ImportResult> {
  return importFileAsTableWithEngine(getDuckDbEngine, () => resolvedStorageMode === 'opfs', args);
}

export async function copyBatchesIntoTable(args: {
  table: string;
  columns: ReadonlyArray<LocalCopyColumn>;
  sourceNames: ReadonlyArray<string>;
  batches: AsyncIterable<ReadonlyArray<Record<string, unknown>>>;
  origin: LocalCopyOrigin;
  replace?: boolean;
  signal?: AbortSignal;
}): Promise<{ rowCount: number }> {
  return copyBatchesIntoTableWithEngine(getDuckDbEngine, () => resolvedStorageMode === 'opfs', args);
}
