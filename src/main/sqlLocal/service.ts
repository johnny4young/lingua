/**
 * Main's side of the native Local SQL engine. Main decides every path, stamps
 * each request with the renderer that sent it and starts one utilityProcess per
 * renderer on its first request, so a forced restart or a crash ends only that
 * window's engine. Main also decides which window gets the database file. A
 * build without the DuckDB binding answers `unavailable` and the renderer keeps
 * DuckDB-WASM.
 */

import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { rm } from 'node:fs/promises';
import path from 'node:path';
import type {
  SqlLocalError,
  SqlLocalMountedFolder,
  SqlLocalMountResult,
  SqlLocalOpened,
  SqlLocalQueryResult,
  SqlLocalReply,
  SqlLocalStatus,
  SqlLocalStreamOpened,
} from '../../shared/sqlLocal';
import { isHostError, type Host } from '@electron-stagewright/host-supervisor';
import { settle, SqlHostError } from '../sqlHostClient';
import { sizeOf } from './fileSize';
import { withoutFolder } from './messages';
import {
  ENGINE_GONE_MESSAGE,
  RESULT_CLOSED_MESSAGE,
  type LocalPaths,
  type LocalStreamItem,
  type SqlLocalOps,
} from './protocol';

type SqlLocalHost = Pick<Host<SqlLocalOps>, 'call' | 'stream' | 'kill' | 'close' | 'state'>;

interface OpenStream {
  owner: number;
  connectionId: string;
  engineId?: string;
  items: AsyncIterator<LocalStreamItem>;
}

/** Whether this build ships the binding for this platform; resolving reads no native code. */
export function nativeSqlEngineAvailable(
  resolve: (id: string) => string = createRequire(__filename).resolve
): boolean {
  try {
    resolve('@duckdb/node-api');
    resolve(`@duckdb/node-bindings-${process.platform}-${process.arch}/package.json`);
    return true;
  } catch {
    return false;
  }
}

export interface SqlLocalServiceDeps {
  /** One window's process; it forks nothing until its first call. */
  createHost: () => SqlLocalHost;
  /** Lingua's folder for the engine, inside the app's user data. */
  root: string;
  available: () => boolean;
}

const home = homedir();

const engineGone = (message?: string): SqlLocalError => ({
  message: message ?? ENGINE_GONE_MESSAGE,
  code: 'engine-gone',
});
const isRunning = (host: SqlLocalHost | undefined) =>
  host?.state === 'running' || host?.state === 'starting';

const unavailable: SqlLocalReply<never> = {
  ok: false,
  error: { message: 'This build does not include the native SQL engine.', code: 'unavailable' },
};

export function createSqlLocalService(deps: SqlLocalServiceDeps) {
  const database = path.join(deps.root, 'lingua-sql.duckdb');
  let version: string | undefined;
  /** Which window opened each engine, so a forced restart answers only to that window. */
  const owners = new Map<string, number>();
  const hosts = new Map<number, SqlLocalHost>();
  /** A released window's process still stopping; that window's next process waits for it. */
  const stopping = new Map<number, Promise<void>>();
  /** Results main hands out by id; each one pulls its host stream one batch at a time. */
  const streams = new Map<string, OpenStream>();
  /** Maps `${owner}\0${connectionId}` to its owning `engineId` so terminate closes only that engine's streams. */
  const connectionEngines = new Map<string, string>();
  const connectionGenerations = new Map<string, number>();
  const ownerGenerations = new Map<number, number>();
  const pendingOwnerOps = new Map<number, number>();
  const pendingConnStreams = new Map<string, number>();
  let disposed = false;
  const connectionKey = (owner: number, connectionId: string) => `${owner}\0${connectionId}`;
  const bumpConnectionGen = (key: string): number => {
    const next = (connectionGenerations.get(key) ?? 0) + 1;
    connectionGenerations.set(key, next);
    return next;
  };
  const trackOwnerOp = (owner: number, delta: 1 | -1) => {
    const next = (pendingOwnerOps.get(owner) ?? 0) + delta;
    if (next <= 0) {
      pendingOwnerOps.delete(owner);
      if (!hosts.has(owner) && !stopping.has(owner)) ownerGenerations.delete(owner);
    } else {
      pendingOwnerOps.set(owner, next);
    }
  };
  const trackConnStream = (connKey: string, delta: 1 | -1) => {
    const next = (pendingConnStreams.get(connKey) ?? 0) + delta;
    if (next <= 0) {
      pendingConnStreams.delete(connKey);
      if (!connectionEngines.has(connKey)) connectionGenerations.delete(connKey);
    } else {
      pendingConnStreams.set(connKey, next);
    }
  };
  /** The window whose engine holds the database file; one at a time, as a second WASM tab. */
  let persistentOwner: number | null = null;
  /** Set while that window's open is in flight, before its process runs. */
  let claiming: number | null = null;
  /** Set while the persistent owner's engine/process is closing its database checkpoint. */
  let persistentReleasing: Promise<void> | null = null;

  /** Optional read-only folder approved by main for each window's zero-copy Local SQL scans. */
  const mountedFolders = new Map<number, { path: string; realPath: string; name: string }>();

  const filesOf = (owner: number) => path.join(deps.root, 'files', String(owner));
  const tempOf = (owner: number) => path.join(deps.root, 'tmp', String(owner));
  const pathsFor = (owner: number): LocalPaths => {
    const mounted = mountedFolders.get(owner);
    return {
      database,
      files: filesOf(owner),
      temp: tempOf(owner),
      ...(mounted
        ? { mountedDir: mounted.path, realMountedDir: mounted.realPath, mountedName: mounted.name }
        : {}),
    };
  };

  const sweep = (folders: string[]) =>
    Promise.all(folders.map((folder) => rm(folder, { recursive: true, force: true }))).then(
      () => undefined
    );
  // No process is alive yet: every window's leftover files and spill go.
  const swept = sweep([path.join(deps.root, 'files'), path.join(deps.root, 'tmp')]).catch(
    () => undefined
  );

  const holder = () =>
    persistentOwner !== null &&
    (claiming === persistentOwner || isRunning(hosts.get(persistentOwner)))
      ? persistentOwner
      : null;

  function hostFor(owner: number): SqlLocalHost {
    let host = hosts.get(owner);
    if (!host) {
      host = deps.createHost();
      hosts.set(owner, host);
    }
    return host;
  }

  const failure = (error: unknown): SqlLocalReply<never> => {
    const detail: SqlLocalError =
      error instanceof SqlHostError
        ? (error.detail as SqlLocalError)
        : { message: error instanceof Error ? error.message : String(error) };
    return {
      ok: false,
      error: {
        ...detail,
        message: home ? withoutFolder(detail.message, home, '~') : detail.message,
      },
    };
  };

  async function call<T>(
    owner: number,
    ask: (host: SqlLocalHost) => Promise<T>
  ): Promise<SqlLocalReply<T>> {
    if (!deps.available()) return unavailable;
    if (disposed) return failure(new SqlHostError(engineGone()));
    const startOwnerGen = ownerGenerations.get(owner) ?? 0;
    trackOwnerOp(owner, 1);
    try {
      await swept;
      await stopping.get(owner);
      if (disposed || (ownerGenerations.get(owner) ?? 0) !== startOwnerGen) {
        return failure(new SqlHostError(engineGone()));
      }
      return { ok: true, value: await settle(ask(hostFor(owner)), () => engineGone()) };
    } catch (error) {
      return failure(error);
    } finally {
      trackOwnerOp(owner, -1);
    }
  }

  /** Lets go of a result early, so the engine stops holding it. */
  function closeStream(streamId: string): void {
    const open = streams.get(streamId);
    if (!open) return;
    streams.delete(streamId);
    void open.items.return?.().catch(() => undefined);
  }

  function closeStreamsOf(
    owner: number,
    filter?: { connectionId?: string; engineId?: string }
  ): void {
    for (const [streamId, open] of streams) {
      if (open.owner !== owner) continue;
      if (filter?.connectionId !== undefined && open.connectionId !== filter.connectionId) continue;
      if (filter?.engineId !== undefined && open.engineId !== filter.engineId) continue;
      closeStream(streamId);
    }
  }

  /** Stops the process cleanly (its serveHost stop hook disposes and checkpoints engines once) and sweeps its folders. */
  async function shutdown(owner: number, host: SqlLocalHost): Promise<void> {
    await host.close().catch(() => undefined);
    await sweep([filesOf(owner), tempOf(owner)]).catch(() => undefined);
  }

  function forget(owner: number): void {
    if (pendingOwnerOps.has(owner)) {
      ownerGenerations.set(owner, (ownerGenerations.get(owner) ?? 0) + 1);
    } else {
      ownerGenerations.delete(owner);
    }
    closeStreamsOf(owner);
    const prefix = `${owner}\0`;
    for (const key of connectionEngines.keys())
      if (key.startsWith(prefix)) connectionEngines.delete(key);
    for (const key of connectionGenerations.keys()) {
      if (key.startsWith(prefix) && !pendingConnStreams.has(key)) connectionGenerations.delete(key);
    }
    for (const [engineId, holder] of owners) if (holder === owner) owners.delete(engineId);
    if (persistentOwner === owner) persistentOwner = null;
    if (claiming === owner) claiming = null;
  }

  function release(owner: number): Promise<void> {
    const heldFile = persistentOwner === owner;
    forget(owner);
    const host = hosts.get(owner);
    if (!host) return stopping.get(owner) ?? Promise.resolve();
    hosts.delete(owner);
    const done = (stopping.get(owner) ?? Promise.resolve()).then(() => shutdown(owner, host));
    stopping.set(owner, done);
    if (heldFile) {
      const waitFile = done
        .catch(() => undefined)
        .finally(() => {
          if (persistentReleasing === waitFile) persistentReleasing = null;
        });
      persistentReleasing = waitFile;
    }
    void done.finally(() => {
      if (stopping.get(owner) === done) stopping.delete(owner);
      if (!pendingOwnerOps.has(owner) && !hosts.has(owner)) ownerGenerations.delete(owner);
    });
    return done;
  }

  return {
    status: (): SqlLocalStatus => ({
      available: deps.available(),
      ...(version ? { version } : {}),
    }),

    async open(owner: number, persist: boolean): Promise<SqlLocalReply<SqlLocalOpened>> {
      const heldBySelf = persistentOwner === owner && hosts.has(owner);
      if (heldBySelf) {
        // Re-opening the same owner: its existing persistent engine is released inside `engine.open(releaseOwner)`.
        persistentOwner = null;
      }
      forget(owner);
      const startOwnerGen = ownerGenerations.get(owner) ?? 0;
      if (persist && persistentReleasing) await persistentReleasing;
      // Claimed before the await, so two windows opening at once never both ask for the file.
      const claims = persist && holder() === null;
      if (claims) persistentOwner = claiming = owner;
      const reply = await call<SqlLocalOpened>(owner, (host) =>
        host.call('open', [owner, claims, pathsFor(owner)])
      );
      if (claims && claiming === owner) claiming = null;
      if (disposed || (ownerGenerations.get(owner) ?? 0) !== startOwnerGen) {
        if (claims && persistentOwner === owner) persistentOwner = null;
        return failure(new SqlHostError(engineGone()));
      }
      if (claims && persistentOwner === owner && !(reply.ok && reply.value.storageMode === 'opfs'))
        persistentOwner = null;
      if (reply.ok) {
        version = reply.value.version;
        owners.set(reply.value.engineId, owner);
      }
      return reply;
    },
    async connect(owner: number, engineId: string): Promise<SqlLocalReply<string>> {
      const startOwnerGen = ownerGenerations.get(owner) ?? 0;
      const reply = await call<string>(owner, (host) => host.call('connect', [owner, engineId]));
      if (reply.ok) {
        if (
          disposed ||
          (ownerGenerations.get(owner) ?? 0) !== startOwnerGen ||
          owners.get(engineId) !== owner
        ) {
          const liveHost = hosts.get(owner);
          if (liveHost && isRunning(liveHost)) {
            void liveHost.call('closeConnection', [owner, reply.value]).catch(() => undefined);
          }
          return failure(new SqlHostError(engineGone()));
        }
        connectionEngines.set(connectionKey(owner, reply.value), engineId);
      }
      return reply;
    },
    query(
      owner: number,
      connectionId: string,
      sql: string
    ): Promise<SqlLocalReply<SqlLocalQueryResult>> {
      // A new statement ends the connection's open result, as it does in DuckDB.
      const connKey = connectionKey(owner, connectionId);
      if (pendingConnStreams.has(connKey)) bumpConnectionGen(connKey);
      closeStreamsOf(owner, { connectionId });
      return call(owner, (host) => host.call('query', [owner, connectionId, sql]));
    },

    async stream(
      owner: number,
      connectionId: string,
      sql: string
    ): Promise<SqlLocalReply<SqlLocalStreamOpened>> {
      const connKey = connectionKey(owner, connectionId);
      const streamGen = bumpConnectionGen(connKey);
      const startOwnerGen = ownerGenerations.get(owner) ?? 0;
      const startEngineId = connectionEngines.get(connKey);
      closeStreamsOf(owner, { connectionId });
      if (!deps.available()) return unavailable;
      if (disposed) return failure(new SqlHostError(engineGone()));
      trackOwnerOp(owner, 1);
      trackConnStream(connKey, 1);
      let items: AsyncIterator<LocalStreamItem> | undefined;
      try {
        await swept;
        await stopping.get(owner);
        if (
          disposed ||
          (ownerGenerations.get(owner) ?? 0) !== startOwnerGen ||
          connectionGenerations.get(connKey) !== streamGen ||
          (startEngineId !== undefined &&
            (owners.get(startEngineId) !== owner ||
              connectionEngines.get(connKey) !== startEngineId))
        ) {
          return {
            ok: false,
            error:
              !disposed && isRunning(hosts.get(owner))
                ? { message: RESULT_CLOSED_MESSAGE }
                : engineGone(),
          };
        }
        const host = hostFor(owner);
        items = host.stream('rows', [owner, connectionId, sql])[Symbol.asyncIterator]();
        const first = await items.next();
        const invalidated =
          disposed ||
          (ownerGenerations.get(owner) ?? 0) !== startOwnerGen ||
          connectionGenerations.get(connKey) !== streamGen ||
          hosts.get(owner) !== host ||
          !isRunning(host) ||
          (startEngineId !== undefined &&
            (owners.get(startEngineId) !== owner ||
              connectionEngines.get(connKey) !== startEngineId));
        if (invalidated) {
          void items.return?.().catch(() => undefined);
          return {
            ok: false,
            error:
              !disposed && isRunning(hosts.get(owner))
                ? { message: RESULT_CLOSED_MESSAGE }
                : engineGone(),
          };
        }
        if (!first.done && 'columns' in first.value) {
          const streamId = randomUUID();
          streams.set(streamId, {
            owner,
            connectionId,
            ...(startEngineId !== undefined ? { engineId: startEngineId } : {}),
            items,
          });
          return { ok: true, value: { streamId, columns: first.value.columns } };
        }
        // An unread failure keeps the stream pending in the supervisor and the host.
        void items.return?.().catch(() => undefined);
        if (first.done) return { ok: false, error: { message: RESULT_CLOSED_MESSAGE } };
        return failure(new Error('The SQL engine sent rows before columns.'));
      } catch (error) {
        void items?.return?.().catch(() => undefined);
        return failure(isHostError(error) ? new SqlHostError(engineGone()) : error);
      } finally {
        trackConnStream(connKey, -1);
        trackOwnerOp(owner, -1);
      }
    },

    async next(
      owner: number,
      streamId: string
    ): Promise<SqlLocalReply<Array<Record<string, unknown>> | null>> {
      const open = streams.get(streamId);
      if (!open || open.owner !== owner) {
        return {
          ok: false,
          error: isRunning(hosts.get(owner)) ? { message: RESULT_CLOSED_MESSAGE } : engineGone(),
        };
      }
      try {
        const item = await open.items.next();
        // Closed underneath the pull (a new statement, a closed connection, a forced restart): not the end of the rows.
        if (streams.get(streamId) !== open) {
          return {
            ok: false,
            error: isRunning(hosts.get(owner)) ? { message: RESULT_CLOSED_MESSAGE } : engineGone(),
          };
        }
        if (item.done) {
          streams.delete(streamId);
          return { ok: true, value: null };
        }
        return { ok: true, value: 'rows' in item.value ? item.value.rows : [] };
      } catch (error) {
        closeStream(streamId);
        return failure(isHostError(error) ? new SqlHostError(engineGone()) : error);
      }
    },

    cancel: (owner: number, connectionId: string) =>
      call<boolean>(owner, (host) => host.call('cancel', [owner, connectionId])),
    closeConnection(owner: number, connectionId: string): Promise<SqlLocalReply<null>> {
      const connKey = connectionKey(owner, connectionId);
      closeStreamsOf(owner, { connectionId });
      connectionEngines.delete(connKey);
      if (pendingConnStreams.has(connKey)) bumpConnectionGen(connKey);
      else connectionGenerations.delete(connKey);
      return call(owner, (host) => host.call('closeConnection', [owner, connectionId]));
    },
    registerFile: (owner: number, engineId: string, name: string, bytes: Uint8Array) =>
      call<null>(owner, (host) => host.call('registerFile', [owner, engineId, name, bytes])),
    registerEmptyFile: (owner: number, engineId: string, name: string) =>
      call<null>(owner, (host) => host.call('registerEmptyFile', [owner, engineId, name])),
    dropFile: (owner: number, engineId: string, name: string) =>
      call<null>(owner, (host) => host.call('dropFile', [owner, engineId, name])),
    readFile: (owner: number, engineId: string, name: string) =>
      call<Uint8Array>(owner, (host) => host.call('readFile', [owner, engineId, name])),
    ownsEngine: (owner: number, engineId: string): boolean => owners.get(engineId) === owner,

    /** Returns the currently open engine id for `owner` without opening or restarting it. */
    activeEngineId(owner: number): string | null {
      if (disposed || !deps.available()) return null;
      const host = hosts.get(owner);
      if (!host || !isRunning(host)) return null;
      for (const [engineId, holder] of owners) {
        if (holder === owner) return engineId;
      }
      return null;
    },

    async terminate(owner: number, engineId: string, force: boolean): Promise<SqlLocalReply<null>> {
      if (owners.get(engineId) !== owner) return { ok: true, value: null };
      owners.delete(engineId);
      for (const [key, mappedEngineId] of connectionEngines) {
        if (mappedEngineId === engineId && key.startsWith(`${owner}\0`)) {
          connectionEngines.delete(key);
          if (pendingConnStreams.has(key)) bumpConnectionGen(key);
          else connectionGenerations.delete(key);
        }
      }
      const heldFile = persistentOwner === owner;
      if (heldFile) persistentOwner = null;
      const host = hosts.get(owner);
      if (!host || !isRunning(host)) return { ok: true, value: null };
      // A statement that ignored Cancel holds a DuckDB thread; only a new process frees it.
      if (force) {
        closeStreamsOf(owner);
        const killed = host.kill().catch(() => undefined);
        if (heldFile) {
          const waitFile = killed.finally(() => {
            if (persistentReleasing === waitFile) persistentReleasing = null;
          });
          persistentReleasing = waitFile;
        }
        return { ok: true, value: null };
      }
      closeStreamsOf(owner, { engineId });
      const terminated = call<null>(owner, (host) => host.call('terminate', [owner, engineId]));
      if (heldFile) {
        const waitFile = terminated
          .then(
            () => undefined,
            () => undefined
          )
          .finally(() => {
            if (persistentReleasing === waitFile) persistentReleasing = null;
          });
        persistentReleasing = waitFile;
      }
      return terminated;
    },

    /** The renderer reloaded, navigated or closed: its process, engine and files go with it. */
    releaseOwner(owner: number): void {
      mountedFolders.delete(owner);
      void release(owner);
    },

    mountedFolder(owner: number): SqlLocalMountedFolder | null {
      const current = mountedFolders.get(owner);
      return current ? { name: current.name, readOnly: true } : null;
    },

    async mountFolder(
      owner: number,
      target: { path: string; realPath: string }
    ): Promise<SqlLocalMountResult> {
      if (!deps.available())
        return {
          ok: false,
          reason: 'unavailable',
          message: 'This build does not include the native SQL engine.',
        };
      const name = path.basename(target.path) || path.basename(target.realPath);
      if (!name) return { ok: false, reason: 'invalid' };
      mountedFolders.set(owner, { path: target.path, realPath: target.realPath, name });
      await release(owner);
      return { ok: true, folder: { name, readOnly: true } };
    },

    async unmountFolder(owner: number): Promise<{ ok: true }> {
      const had = mountedFolders.delete(owner);
      if (had) await release(owner);
      return { ok: true };
    },

    async clearDatabase(): Promise<SqlLocalReply<null>> {
      if (persistentReleasing) await persistentReleasing;
      // The process holding the file answers, refusing while its engine is open.
      const owner = holder();
      if (owner !== null)
        return call<null>(owner, (host) => host.call('clearDatabase', [database]));
      try {
        await Promise.all([rm(database, { force: true }), rm(`${database}.wal`, { force: true })]);
        return { ok: true, value: null };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return {
          ok: false,
          error: { message: home ? withoutFolder(message, home, '~') : message },
        };
      }
    },

    async databaseBytes(): Promise<SqlLocalReply<number | null>> {
      try {
        return { ok: true, value: (await sizeOf(database)) + (await sizeOf(`${database}.wal`)) };
      } catch {
        return { ok: true, value: null };
      }
    },

    async dispose(): Promise<void> {
      disposed = true;
      const toStop = new Set([...hosts.keys(), ...stopping.keys()]);
      await Promise.all([...toStop].map(release));
    },
  };
}

export type SqlLocalService = ReturnType<typeof createSqlLocalService>;
