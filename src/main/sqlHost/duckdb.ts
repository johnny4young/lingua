/**
 * Local `.duckdb` database files in the desktop SQL host via `@duckdb/node-api`.
 *
 * All sessions on the same `(path, readOnly)` pair share one reference-counted
 * `DuckDBInstance` (each with its own `DuckDBConnection` for MVCC isolation) so
 * catalog reads and staged row edits see committed changes immediately without
 * competing over the file's WAL. Before any user SQL runs, the instance locks
 * `allowed_paths` to the database file (plus its `.wal`/`.tmp`), restricts
 * `allowed_directories` to its private spill directory, disables external/network
 * access and extensions, and sets `lock_configuration=true`.
 */

import { accessSync, constants, realpathSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir, totalmem } from 'node:os';
import path from 'node:path';
import type { DuckDBConnection, DuckDBInstance, DuckDBResult } from '@duckdb/node-api';
import { duckdbExplainRowEstimate, introspectDuckdb } from '../../shared/sqlCatalog/duckdb';
import { editDeadline, expectOneRow, wholeRows, type DriverRows, type DriverSession } from '../../shared/sqlDriver';
import { isEstimableSqlStatement, isReadOnlySqlStatement } from '../../shared/sqlStatements';
import { cellConverter, chunkRows, columnsOf, type PointerReader } from '../sqlLocal/cells';
import { columnKey } from '../../shared/sqlWorkspace';
import type { HostSessionConfig } from './protocol';

type DuckDbApi = Pick<typeof import('@duckdb/node-api'), 'DuckDBInstance'> & {
  readUint8ArrayFromPointer?: PointerReader;
};

const RETURN_CHANGED_ROWS = 1;
const RETURN_NOTHING = 2;
const NAME_CONTEXT_SQL = `SELECT current_database() AS db, current_setting('search_path') AS path,
  EXISTS (SELECT 1 FROM duckdb_tables() WHERE temporary) OR EXISTS (SELECT 1 FROM duckdb_views() WHERE temporary AND NOT internal) AS temp`;

const literal = (value: string) => `'${value.replaceAll("'", "''")}'`;

const closeResult = (result: DuckDBResult | null | undefined): void => {
  if (!result) return;
  try {
    result.closeSync();
  } catch {
    /* already closed or invalidated with its connection */
  }
};

const realOrSelf = (target: string): string => {
  try {
    return realpathSync(target);
  } catch {
    return target;
  }
};

let cachedApi: Promise<DuckDbApi> | null = null;
function loadDefaultDuckDbApi(): Promise<DuckDbApi> {
  cachedApi ??= import('@duckdb/node-api') as Promise<DuckDbApi>;
  return cachedApi;
}

interface PoolClientHandle {
  waitIdle(): Promise<void>;
  detachForLift(): void;
  reconnect(instance: DuckDBInstance): Promise<void>;
}

interface PooledDuckDb {
  key: string;
  filePath: string;
  readOnly: boolean;
  tempDir: string;
  instance: DuckDBInstance;
  /** Baseline nameContext on a fresh locked connection with no temporary objects. */
  defaultNameContext: string;
  clients: Set<PoolClientHandle>;
  disposed: boolean;
  lifting: boolean;
  activeLift: Promise<void> | null;
  /** Serializes temporary read-write lifts on a read-only pool. */
  liftQueue: Promise<unknown>;
}

async function createLockedInstance(
  api: DuckDbApi,
  filePath: string,
  readOnly: boolean,
  tempDir: string
): Promise<{ instance: DuckDBInstance; defaultNameContext: string }> {
  const instance = await api.DuckDBInstance.create(filePath, {
    ...(readOnly ? { access_mode: 'READ_ONLY' } : {}),
    autoinstall_known_extensions: 'false',
    autoload_known_extensions: 'false',
    allow_persistent_secrets: 'false',
    temp_directory: tempDir,
    memory_limit: `${Math.max(512, Math.floor(totalmem() / 4 / 1024 / 1024))}MiB`,
    max_temp_directory_size: '8GiB',
  });
  const setup = await instance.connect();
  let defaultNameContext = '';
  try {
    const realFile = realOrSelf(filePath);
    const allowedFiles = [
      ...new Set([
        filePath,
        `${filePath}.wal`,
        `${filePath}.tmp`,
        realFile,
        `${realFile}.wal`,
        `${realFile}.tmp`,
      ]),
    ];
    const allowedDirs = [...new Set([tempDir, realOrSelf(tempDir)])];
    await setup.run(`SET allowed_paths=[${allowedFiles.map(literal).join(', ')}]`);
    await setup.run(`SET allowed_directories=[${allowedDirs.map(literal).join(', ')}]`);
    await setup.run('SET enable_external_access=false');
    await setup.run('SET lock_configuration=true');
    const ctxReader = await setup.runAndReadAll(NAME_CONTEXT_SQL);
    defaultNameContext = JSON.stringify(ctxReader.getRowObjects());
  } catch (err) {
    instance.closeSync();
    throw err;
  } finally {
    setup.closeSync();
  }
  return { instance, defaultNameContext };
}

export function createDuckdbDriver(load: () => Promise<DuckDbApi> = loadDefaultDuckDbApi) {
  const pools = new Map<string, Promise<PooledDuckDb>>();

  const poolKey = (filePath: string, readOnly: boolean) => `${filePath}\0${readOnly ? 'ro' : 'rw'}`;

  async function acquirePoolAndRegister(
    api: DuckDbApi,
    filePath: string,
    readOnly: boolean,
    clientHandle: PoolClientHandle,
    beginConnect: (instance: DuckDBInstance) => Promise<void>
  ): Promise<PooledDuckDb> {
    const key = poolKey(filePath, readOnly);
    for (;;) {
      let pending = pools.get(key);
      if (!pending) {
        pending = (async () => {
          const tempDir = await mkdtemp(path.join(tmpdir(), 'lingua-sqlhost-duckdb-'));
          try {
            const { instance, defaultNameContext } = await createLockedInstance(api, filePath, readOnly, tempDir);
            return {
              key,
              filePath,
              readOnly,
              tempDir,
              instance,
              defaultNameContext,
              clients: new Set(),
              disposed: false,
              lifting: false,
              activeLift: null,
              liftQueue: Promise.resolve(),
            };
          } catch (err) {
            await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
            throw err;
          }
        })();
        pending.catch(() => {
          if (pools.get(key) === pending) pools.delete(key);
        });
        pools.set(key, pending);
      }
      const pool = await pending;
      if (pool.disposed) {
        if (pools.get(key) === pending) pools.delete(key);
        continue;
      }
      while (pool.activeLift) {
        await pool.activeLift;
      }
      if (pool.disposed) continue;
      // Register and start `connect()` synchronously so neither `releasePoolIfIdle` nor `runOneShotReadWrite` races it.
      pool.clients.add(clientHandle);
      try {
        await beginConnect(pool.instance);
      } catch (err) {
        pool.clients.delete(clientHandle);
        await releasePoolIfIdle(pool);
        throw err;
      }
      return pool;
    }
  }

  async function disposePoolNow(pool: PooledDuckDb): Promise<void> {
    if (pool.disposed) return;
    pool.disposed = true;
    pools.delete(pool.key);
    try {
      pool.instance.closeSync();
    } catch {
      /* checkpoint best-effort */
    }
    await rm(pool.tempDir, { recursive: true, force: true }).catch(() => undefined);
  }

  async function releasePoolIfIdle(pool: PooledDuckDb): Promise<void> {
    if (pool.clients.size > 0 || pool.lifting || pool.disposed) return;
    await disposePoolNow(pool);
  }

  return async function openDuckdb(config: HostSessionConfig): Promise<DriverSession> {
    const filePath = config.path ?? '';
    accessSync(filePath, constants.R_OK);
    const api = await load();
    const readPointer = api.readUint8ArrayFromPointer;

    let connection: DuckDBConnection | null = null;
    let activeResult: DuckDBResult | null = null;
    let releaseActiveStream: ((preempted?: boolean) => void) | null = null;
    let activeLiftConn: DuckDBConnection | null = null;
    let activeLiftPromise: Promise<unknown> | null = null;
    let cancelActiveLift: (() => void) | null = null;
    let mayHaveTempObjects = false;
    let cachedNameContext: string | null = null;
    let connecting: Promise<void> | null = null;
    let sessionQueue: Promise<unknown> = Promise.resolve();
    let inFlight: Promise<unknown> | null = null;
    let closed = false;

    const closeActiveResult = (preempted = false): void => {
      if (releaseActiveStream) {
        const release = releaseActiveStream;
        releaseActiveStream = null;
        release(preempted);
        return;
      }
      const current = activeResult;
      activeResult = null;
      closeResult(current);
    };

    const clientHandle: PoolClientHandle = {
      async waitIdle() {
        if (connecting) await connecting.catch(() => undefined);
        while (inFlight) {
          await inFlight.catch(() => undefined);
        }
      },
      detachForLift() {
        closeActiveResult(true);
        try {
          connection?.closeSync();
        } catch {
          /* already closed */
        }
        connection = null;
      },
      async reconnect(nextInstance: DuckDBInstance) {
        if (closed || pool.disposed) return;
        const nextConn = await nextInstance.connect();
        if (closed || pool.disposed) {
          try {
            nextConn.closeSync();
          } catch {
            /* already closed */
          }
          return;
        }
        connection = nextConn;
        mayHaveTempObjects = false;
        cachedNameContext = null;
      },
    };

    const pool = await acquirePoolAndRegister(api, filePath, config.readOnly, clientHandle, (instance) => {
      const pendingConnect = instance.connect().then((conn) => {
        connection = conn;
      });
      connecting = pendingConnect.finally(() => {
        if (connecting === pendingConnect) connecting = null;
      });
      return connecting;
    });

    const activeConnection = (): DuckDBConnection => {
      if (!connection || closed || pool.disposed) throw new Error('The DuckDB connection is closed.');
      return connection;
    };

    function track<T>(work: () => Promise<T>): Promise<T> {
      const run = async (): Promise<T> => {
        while (pool.activeLift) await pool.activeLift;
        const active = work();
        inFlight = active;
        try {
          return await active;
        } finally {
          if (inFlight === active) inFlight = null;
        }
      };
      const next = sessionQueue.then(run, run);
      sessionQueue = next.catch(() => undefined);
      return next;
    }

    async function queryObjects(conn: DuckDBConnection, sql: string, params: unknown[] = []): Promise<Array<Record<string, unknown>>> {
      if (conn === connection) closeActiveResult(true);
      const stmt = await conn.prepare(sql);
      try {
        for (let i = 0; i < params.length; i += 1) {
          const val = params[i];
          if (val === null || val === undefined) stmt.bindNull(i + 1);
          else if (typeof val === 'number' && Number.isInteger(val)) stmt.bindInteger(i + 1, val);
          else stmt.bindVarchar(i + 1, String(val));
        }
        const result = await stmt.run();
        try {
          const names = result.columnNames();
          const types = result.columnTypes();
          const converters = types.map(cellConverter);
          const out: Array<Record<string, unknown>> = [];
          for (let chunk = await result.fetchChunk(); chunk && chunk.rowCount > 0; chunk = await result.fetchChunk()) {
            const rows = chunkRows(chunk, names, types, converters, readPointer);
            for (let r = 0; r < rows.rowCount; r += 1) out.push(rows.row(r));
          }
          return out;
        } finally {
          closeResult(result);
        }
      } finally {
        try {
          stmt.destroySync();
        } catch {
          /* already destroyed */
        }
      }
    }

    async function streamRowsOn(conn: DuckDBConnection, sql: string, bufferedAll: boolean): Promise<DriverRows> {
      // On DuckDB 2.0, an undrained streaming result blocks its connection until `closeSync()`.
      if (!bufferedAll) closeActiveResult();
      const result = await conn.stream(sql);
      if (!bufferedAll && (result.returnType === RETURN_CHANGED_ROWS || result.returnType === RETURN_NOTHING || !isReadOnlySqlStatement(sql))) {
        mayHaveTempObjects = true;
        cachedNameContext = null;
      }
      if (result.returnType === RETURN_CHANGED_ROWS || result.returnType === RETURN_NOTHING) {
        try {
          for (let chunk = await result.fetchChunk(); chunk && chunk.rowCount > 0; chunk = await result.fetchChunk()) {
            /* status chunk */
          }
          return {
            columns: [],
            ...(result.returnType === RETURN_CHANGED_ROWS ? { affectedRows: Number(result.rowsChanged) } : {}),
            next: async () => ({ rows: [], done: true }),
            close: async () => undefined,
          };
        } finally {
          closeResult(result);
        }
      }

      let names: string[];
      let types: ReturnType<DuckDBResult['columnTypes']>;
      let columns: ReturnType<typeof columnsOf>;
      let keys: string[];
      let converters: Array<ReturnType<typeof cellConverter>>;
      try {
        names = result.columnNames();
        types = result.columnTypes();
        columns = columnsOf(names, types);
        keys = columns.map(columnKey);
        converters = types.map(cellConverter);
      } catch (err) {
        closeResult(result);
        throw err;
      }

      if (bufferedAll) {
        const all: Array<Record<string, unknown>> = [];
        try {
          for (let chunk = await result.fetchChunk(); chunk && chunk.rowCount > 0; chunk = await result.fetchChunk()) {
            const rows = chunkRows(chunk, keys, types, converters, readPointer);
            for (let index = 0; index < rows.rowCount; index += 1) all.push(rows.row(index));
          }
        } finally {
          closeResult(result);
        }
        return wholeRows(columns, all);
      }

      activeResult = result;
      let active: { rows: ReturnType<typeof chunkRows>; index: number } | null = null;
      let done = false;
      let preempted = false;
      let resultClosed = false;
      const releaseResult = (wasPreempted = false): void => {
        if (wasPreempted && !done) preempted = true;
        done = true;
        active = null;
        if (resultClosed) return;
        resultClosed = true;
        closeResult(result);
        if (activeResult === result) activeResult = null;
        if (releaseActiveStream === releaseResult) releaseActiveStream = null;
      };
      releaseActiveStream = releaseResult;
      return {
        columns,
        next: (limit) =>
          track(async () => {
            if (preempted) {
              throw new Error('This result was closed by another operation on the same DuckDB connection.');
            }
            const out: Array<Record<string, unknown>> = [];
            while (out.length < limit && !done) {
              if (!active || active.index >= active.rows.rowCount) {
                let chunk;
                try {
                  chunk = await result.fetchChunk();
                } catch (err) {
                  releaseResult();
                  throw err;
                }
                if (!chunk || chunk.rowCount === 0) {
                  releaseResult();
                  break;
                }
                active = { rows: chunkRows(chunk, keys, types, converters, readPointer), index: 0 };
              }
              out.push(active.rows.row(active.index));
              active.index += 1;
            }
            return { rows: out, done };
          }),
        async close() {
          done = true;
          active = null;
          if (resultClosed) return;
          if (closed) {
            await sessionQueue.catch(() => undefined);
            releaseResult();
            return;
          }
          await track(async () => {
            releaseResult();
          });
        },
      };
    }

    async function runOneShotReadWrite(sql: string): Promise<DriverRows> {
      let liftCancelled = false;
      const onCancelLift = (): void => {
        liftCancelled = true;
      };
      cancelActiveLift = onCancelLift;
      const executeLift = async (): Promise<DriverRows> => {
        if (closed || liftCancelled) {
          if (cancelActiveLift === onCancelLift) cancelActiveLift = null;
          throw new Error('The DuckDB query was cancelled.');
        }
        let resolveLift!: () => void;
        pool.lifting = true;
        pool.activeLift = new Promise<void>((resolve) => {
          resolveLift = resolve;
        });
        try {
          // Wait for every sibling client's active query/chunk to settle before detaching handles.
          await Promise.all([...pool.clients].map((client) => client.waitIdle()));
          if (closed || liftCancelled) {
            throw new Error('The DuckDB query was cancelled.');
          }
          for (const client of pool.clients) client.detachForLift();
          try {
            pool.instance.closeSync();
          } catch {
            /* ignore */
          }
          const rwTempDir = await mkdtemp(path.join(tmpdir(), 'lingua-sqlhost-duckdb-rw-'));
          let rwInstance: DuckDBInstance | null = null;
          let rows: DriverRows | null = null;
          let reopenFailure: unknown = null;
          try {
            if (closed || liftCancelled) {
              throw new Error('The DuckDB query was cancelled.');
            }
            const openedRw = await createLockedInstance(api, filePath, false, rwTempDir);
            rwInstance = openedRw.instance;
            const rwConn = await rwInstance.connect();
            activeLiftConn = rwConn;
            try {
              if (closed || liftCancelled) {
                throw new Error('The DuckDB query was cancelled.');
              }
              rows = await streamRowsOn(rwConn, sql, true);
            } finally {
              if (activeLiftConn === rwConn) activeLiftConn = null;
              rwConn.closeSync();
            }
          } finally {
            try {
              rwInstance?.closeSync();
            } catch {
              /* ignore */
            }
            await rm(rwTempDir, { recursive: true, force: true }).catch(() => undefined);
            if (pool.clients.size === 0) {
              await disposePoolNow(pool);
            } else {
              try {
                const reopened = await createLockedInstance(api, filePath, true, pool.tempDir);
                pool.instance = reopened.instance;
                pool.defaultNameContext = reopened.defaultNameContext;
                await Promise.all([...pool.clients].map((client) => client.reconnect(pool.instance)));
              } catch (reopenErr) {
                await disposePoolNow(pool);
                reopenFailure = reopenErr;
              }
            }
          }
          if (reopenFailure !== null) throw reopenFailure;
          return rows!;
        } finally {
          if (cancelActiveLift === onCancelLift) cancelActiveLift = null;
          pool.lifting = false;
          pool.activeLift = null;
          resolveLift();
          await releasePoolIfIdle(pool);
        }
      };
      const next = pool.liftQueue.then(executeLift, executeLift);
      const settled = next.catch(() => undefined);
      pool.liftQueue = settled;
      activeLiftPromise = settled;
      void settled.finally(() => {
        if (activeLiftPromise === settled) activeLiftPromise = null;
      });
      return next;
    }

    return {
      async version() {
        return track(async () => {
          const rows = await queryObjects(activeConnection(), 'SELECT version() AS v');
          const ver = String(rows[0]?.v ?? '').replace(/^v/i, '');
          return `DuckDB ${ver}`;
        });
      },

      async run(sql, { readWrite }) {
        if (readWrite && config.readOnly) {
          return runOneShotReadWrite(sql);
        }
        return track(() => streamRowsOn(activeConnection(), sql, false));
      },

      async cancel() {
        let interrupted = false;
        if (cancelActiveLift) {
          cancelActiveLift();
          interrupted = true;
        }
        for (const target of [activeLiftConn, connection]) {
          if (!target) continue;
          try {
            target.interrupt();
            interrupted = true;
          } catch {
            /* ignore */
          }
        }
        return interrupted;
      },

      async estimateRows(sql) {
        if (!isEstimableSqlStatement(sql, 'duckdb')) return null;
        return track(async () => {
          try {
            const rows = await queryObjects(activeConnection(), `EXPLAIN (FORMAT JSON) ${sql}`);
            return duckdbExplainRowEstimate(rows);
          } catch {
            return null;
          }
        });
      },

      async nameContext() {
        return track(async () => {
          if (activeResult !== null) {
            if (cachedNameContext !== null) return cachedNameContext;
            if (!mayHaveTempObjects) return pool.defaultNameContext;
            throw new Error('The DuckDB connection has an open result.');
          }
          const value = JSON.stringify(await queryObjects(activeConnection(), NAME_CONTEXT_SQL));
          cachedNameContext = value;
          return value;
        });
      },

      async applyEdits(statements) {
        return track(async () => {
          const conn = activeConnection();
          closeActiveResult(true);
          const checkDeadline = editDeadline();
          await conn.run('BEGIN TRANSACTION');
          try {
            for (const [index, statement] of statements.entries()) {
              checkDeadline();
              const prepared = await conn.prepare(statement.sql);
              try {
                for (let p = 0; p < statement.params.length; p += 1) {
                  const param = statement.params[p];
                  if (param === null || param === undefined) prepared.bindNull(p + 1);
                  else prepared.bindVarchar(p + 1, param);
                }
                const res = await prepared.runAndReadAll();
                expectOneRow(index, Number(res.rowsChanged));
              } finally {
                try {
                  prepared.destroySync();
                } catch {
                  /* already destroyed */
                }
              }
            }
            checkDeadline();
            await conn.run('COMMIT');
          } catch (err) {
            await conn.run('ROLLBACK').catch(() => undefined);
            throw err;
          }
        });
      },

      introspect: (request) =>
        track(() => introspectDuckdb((sql, values) => queryObjects(activeConnection(), sql, values), request)),

      async close() {
        if (closed) return;
        closed = true;
        pool.clients.delete(clientHandle);
        cancelActiveLift?.();
        try {
          activeLiftConn?.interrupt();
          connection?.interrupt();
        } catch {
          /* nothing running */
        }
        await Promise.all([sessionQueue.catch(() => undefined), activeLiftPromise?.catch(() => undefined)]);
        closeActiveResult();
        try {
          connection?.closeSync();
        } catch {
          /* already closed */
        }
        connection = null;
        await releasePoolIfIdle(pool);
      },
    };
  };
}

export const openDuckdb = createDuckdbDriver();
