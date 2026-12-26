/**
 * The Local SQL engine inside its utilityProcess: one DuckDB instance per
 * renderer, locked before any SQL runs. `enable_external_access=false` with
 * `allowed_directories` refuses every path but the renderer's files folder
 * (spilling to the temp folder needs no grant), network reads, INSTALL and LOAD; `lock_configuration` then fixes every
 * setting, so SQL cannot point the extension, secret or profiling paths
 * elsewhere. JSON, ICU and Parquet are compiled into the library.
 */

import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open as openFile, readdir, realpath, rm, stat, unlink, writeFile } from 'node:fs/promises';
import { totalmem } from 'node:os';
import path from 'node:path';
import type { DuckDBConnection, DuckDBInstance, DuckDBResult, DuckDBType } from '@duckdb/node-api';
import { isPathBlocked } from '../ipc/permissions';
import { prepareMountedLocalSql } from '../../shared/sqlMountedPaths';
import { createRowAccumulator } from '../../shared/sqlResultRows';
import { SQL_LOCAL_MAX_CONNECTIONS, SQL_LOCAL_MAX_READ_BYTES, SQL_LOCAL_MAX_STREAMS, type SqlLocalError, type SqlLocalOpened, type SqlLocalQueryResult, type SqlLocalStreamOpened } from '../../shared/sqlLocal';
import { columnKey, type SqlColumnMetadata, type SqlStorageMode } from '../../shared/sqlWorkspace';
import { cellConverter, chunkRows, columnsOf, type PointerReader } from './cells';
import { sizeOf } from './fileSize';
import { withoutFolder } from './messages';
import type { Handlers } from '@electron-stagewright/host-supervisor';
import { SqlHostError } from '../sqlHost/hostError';
import { ENGINE_GONE_MESSAGE, RESULT_CLOSED_MESSAGE, type LocalPaths, type LocalRequest, type LocalStreamItem, type SqlLocalOps } from './protocol';

type NodeApi = Pick<typeof import('@duckdb/node-api'), 'DuckDBInstance'>;

interface Stream {
  id: string;
  owner: number;
  result: DuckDBResult;
  keys: string[];
  types: DuckDBType[];
  converters: Array<ReturnType<typeof cellConverter>>;
  /** The chunk being sent and the next row of it; rows are converted only as a batch takes them. */
  pending: { rows: ReturnType<typeof chunkRows>; next: number } | null;
}

interface Connection {
  id: string;
  engineId: string;
  connection: DuckDBConnection;
  stream: Stream | null;
  /** Serializes DuckDB calls and stream teardown on one connection so closeSync() never races an in-flight call. */
  queue: Promise<unknown>;
}

interface Engine {
  id: string;
  owner: number;
  instance: DuckDBInstance;
  persistent: boolean;
  paths: LocalPaths;
  /** Canonical path of `paths.files` so error scrubbing strips DuckDB 2.0 realpath-resolved prefixes too. */
  realFilesDir: string;
  connections: Map<string, Connection>;
  pendingConnects: Set<Promise<unknown>>;
  /** Bytes of each registered file, against the engine's quota. */
  files: Map<string, number>;
}

class LocalError extends Error {
  constructor(
    message: string,
    readonly code?: SqlLocalError['code']
  ) {
    super(message);
  }
}

const gone = () => new LocalError(ENGINE_GONE_MESSAGE, 'engine-gone');
const closedConnection = () => new LocalError('The SQL connection is closed.');
const closedResult = () => new LocalError(RESULT_CLOSED_MESSAGE);

const literal = (value: string) => `'${value.replaceAll("'", "''")}'`;

/** One stream batch stays near this many bytes of JSON; a single larger row still goes alone. */
const BATCH_BYTES = 8 * 1024 * 1024;
/** Registered files one engine may hold at once. */
const ENGINE_FILE_BYTES = 1024 * 1024 * 1024;
const NO_FOLLOW_WRITE = constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | (constants.O_NOFOLLOW ?? 0);

/** DuckDB's message without the binding's prefix or the files folder WASM never shows; main hides the home folder. */
function messageOf(error: unknown, filesDirs: readonly string[] = []): string {
  let message = error instanceof Error ? error.message : String(error);
  message = message.replace(/^Failed to extract statements: /, '');
  for (const folder of filesDirs) message = withoutFolder(message, folder, '', true);
  return message;
}

const GLOB_CHAR_RE = /[*?[\]]/;
const MAX_MOUNTED_SCAN_ENTRIES = 50_000;

function withinRoot(candidate: string, root: string): boolean {
  return candidate === root || candidate.startsWith(root + path.sep);
}

async function assertRealTargetWithin(candidate: string, realRoot: string): Promise<void> {
  try {
    const resolved = path.normalize(await realpath(candidate));
    if (!withinRoot(resolved, realRoot)) {
      throw new LocalError('Permission Error: Symbolic links outside the mounted folder are not allowed.');
    }
  } catch (err) {
    if (err instanceof LocalError) throw err;
    // Check whether the leaf itself is a dangling symlink pointing outside, or walk up to an existing ancestor.
    const linkStat = await lstat(candidate).catch(() => null);
    if (linkStat?.isSymbolicLink()) {
      throw new LocalError('Permission Error: Symbolic links outside the mounted folder are not allowed.');
    }
    let parent = path.dirname(candidate);
    while (withinRoot(parent, realRoot) && parent !== realRoot) {
      try {
        const resolvedParent = path.normalize(await realpath(parent));
        if (!withinRoot(resolvedParent, realRoot)) {
          throw new LocalError('Permission Error: Symbolic links outside the mounted folder are not allowed.');
        }
        break;
      } catch (inner) {
        if (inner instanceof LocalError) throw inner;
        const next = path.dirname(parent);
        if (next === parent) break;
        parent = next;
      }
    }
  }
}

async function walkMountedDirGuard(
  dir: string,
  realRoot: string,
  lexicalRoot: string,
  recursive: boolean,
  budget: { count: number },
  visited: Set<string> = new Set()
): Promise<void> {
  const realDir = await realpath(dir).then((p) => path.normalize(p), () => path.normalize(dir));
  if (visited.has(realDir)) return;
  visited.add(realDir);

  const entries = await readdir(dir, { withFileTypes: true }).catch(() => null);
  if (!entries) return;
  for (const entry of entries) {
    budget.count += 1;
    if (budget.count > MAX_MOUNTED_SCAN_ENTRIES) {
      throw new LocalError('Permission Error: Mounted folder glob matched too many directory entries.');
    }
    const full = path.join(dir, entry.name);
    const rel = path.relative(realRoot, full);
    if (isPathBlocked(path.join(lexicalRoot, rel), 'read')) {
      throw new LocalError('Permission Error: Access to protected folders inside the mounted directory is blocked.');
    }
    if (entry.isSymbolicLink()) {
      await assertRealTargetWithin(full, realRoot);
      if (recursive) {
        const targetInfo = await stat(full).catch(() => null);
        if (targetInfo?.isDirectory()) {
          await walkMountedDirGuard(full, realRoot, lexicalRoot, true, budget, visited);
        }
      }
    } else if (recursive && entry.isDirectory()) {
      await walkMountedDirGuard(full, realRoot, lexicalRoot, true, budget, visited);
    }
  }
}

async function prepareAndValidateSql(engine: Engine, sql: string): Promise<string> {
  const { mountedDir, realMountedDir, files } = engine.paths;
  if (!mountedDir || !realMountedDir) return sql;
  const lexicalRoot = path.normalize(mountedDir);
  const realRoot = path.normalize(realMountedDir);
  let prepared;
  try {
    prepared = prepareMountedLocalSql(sql, realRoot, files);
  } catch (err) {
    throw new LocalError(err instanceof Error ? err.message : String(err));
  }
  for (const rawRef of prepared.referencedPaths) {
    const candidate = path.normalize(rawRef);
    const inReal = withinRoot(candidate, realRoot);
    const inLexical = withinRoot(candidate, lexicalRoot);
    if (!inReal && !inLexical) {
      throw new LocalError('Permission Error: File path is outside the mounted folder.');
    }
    const rel = inReal ? path.relative(realRoot, candidate) : path.relative(lexicalRoot, candidate);
    if (isPathBlocked(path.join(lexicalRoot, rel), 'read')) {
      throw new LocalError('Permission Error: Access to protected folders is blocked.');
    }
    const segments = rel.split(/[\\/]/).filter(Boolean);
    const globIndex = segments.findIndex((seg) => GLOB_CHAR_RE.test(seg));
    if (globIndex < 0) {
      await assertRealTargetWithin(path.join(realRoot, rel), realRoot);
    } else {
      const prefixRel = segments.slice(0, globIndex).join(path.sep);
      const baseDir = prefixRel ? path.join(realRoot, prefixRel) : realRoot;
      await assertRealTargetWithin(baseDir, realRoot);
      const recursive = segments.slice(globIndex).some((seg) => seg.includes('**')) || globIndex < segments.length - 1;
      await walkMountedDirGuard(baseDir, realRoot, lexicalRoot, recursive, { count: 0 });
    }
  }
  return prepared.sql;
}

async function freshFolder(folder: string): Promise<void> {
  await rm(folder, { recursive: true, force: true });
  await mkdir(folder, { recursive: true });
}

/** `readPointer` lets text and blob cells be cut before their whole value is read. */
export function createSqlLocalEngine(load: () => Promise<NodeApi>, readPointer?: PointerReader) {
  const engines = new Map<string, Engine>();
  const connections = new Map<string, Connection>();
  const streams = new Map<string, { owner: number; connection: Connection }>();

  const engineFor = (owner: number, engineId: string): Engine => {
    const engine = engines.get(engineId);
    if (!engine || engine.owner !== owner) throw gone();
    return engine;
  };

  // An id this process never handed the owner means its engine is gone (a new process); otherwise the id was closed.
  const ownsEngine = (owner: number) => [...engines.values()].some(engine => engine.owner === owner);

  const connectionFor = (owner: number, connectionId: string): Connection => {
    const entry = connections.get(connectionId);
    if (entry && engines.get(entry.engineId)?.owner === owner) return entry;
    throw ownsEngine(owner) ? closedConnection() : gone();
  };

  const filesDirsFor = (engine: Engine | undefined): string[] => {
    if (!engine) return [];
    if (engine.realFilesDir === engine.paths.files) return [engine.paths.files];
    // Longest first so `/private/var/...` is stripped before its `/var/...` suffix on macOS.
    return [engine.realFilesDir, engine.paths.files].sort((a, b) => b.length - a.length);
  };
  const filesDirsOf = (owner: number) => [...engines.values()].filter(engine => engine.owner === owner).flatMap(filesDirsFor);
  const filesDirOf = (connection: Connection) => filesDirsFor(engines.get(connection.engineId));
  // Opens, terminations and releases run one at a time, so two opens never both claim the database file.
  let lifecycle: Promise<unknown> = Promise.resolve();
  let disposed = false;
  let disposing: Promise<void> | null = null;
  const serially = <T>(work: () => Promise<T>): Promise<T> => {
    const next = lifecycle.then(work, work);
    lifecycle = next.catch(() => undefined);
    return next;
  };

  function enqueue<T>(entry: Connection, work: () => Promise<T>): Promise<T> {
    const next = entry.queue.then(work, work);
    entry.queue = next.catch(() => undefined);
    return next;
  }

  function run<T>(entry: Connection, work: () => Promise<T>): Promise<T> {
    return enqueue(entry, async () => {
      try {
        return await work();
      } catch (error) {
        throw new LocalError(messageOf(error, filesDirOf(entry)));
      }
    });
  }

  function closeResult(result: DuckDBResult | undefined): void {
    if (!result) return;
    try {
      result.closeSync();
    } catch {
      /* already closed or invalidated with its connection */
    }
  }

  function detachStream(entry: Connection): Stream | null {
    const current = entry.stream;
    if (!current) return null;
    streams.delete(current.id);
    entry.stream = null;
    return current;
  }

  // On DuckDB 2.0, an undrained streaming result blocks its connection until `closeSync()`.
  // Call only from inside `enqueue(entry, ...)` or after draining `entry.queue`.
  function closeActiveStreamSync(entry: Connection): void {
    const current = detachStream(entry);
    closeResult(current?.result);
  }

  async function closeConnection(entry: Connection): Promise<void> {
    if (!connections.delete(entry.id)) return;
    const active = detachStream(entry);
    engines.get(entry.engineId)?.connections.delete(entry.id);
    try {
      entry.connection.interrupt();
    } catch {
      /* nothing was running */
    }
    await entry.queue.catch(() => undefined);
    closeResult(active?.result);
    try {
      entry.connection.closeSync();
    } catch {
      /* already closed with its instance */
    }
  }

  async function closeEngine(engine: Engine): Promise<void> {
    if (!engines.delete(engine.id)) return;
    if (engine.pendingConnects.size > 0) {
      await Promise.allSettled([...engine.pendingConnects]);
    }
    await Promise.all([...engine.connections.values()].map(closeConnection));
    try {
      engine.instance.closeSync();
    } catch {
      /* closing writes the last checkpoint; a failure leaves the WAL for the next open */
    }
    await Promise.all([rm(engine.paths.files, { recursive: true, force: true }), rm(engine.paths.temp, { recursive: true, force: true })]);
  }

  async function releaseOwner(owner: number): Promise<void> {
    await Promise.all([...engines.values()].filter(engine => engine.owner === owner).map(closeEngine));
  }

  async function open(owner: number, persist: boolean, paths: LocalPaths): Promise<SqlLocalOpened> {
    if (disposed) throw gone();
    await releaseOwner(owner);
    const { DuckDBInstance } = await load();
    await Promise.all([freshFolder(paths.files), freshFolder(paths.temp)]);
    const realFilesDir = await realpath(paths.files).catch(() => paths.files);
    if (disposed) throw gone();
    const config = {
      autoinstall_known_extensions: 'false',
      autoload_known_extensions: 'false',
      // Persistent secrets live in a folder shared with the user's own DuckDB, outside every check.
      allow_persistent_secrets: 'false',
      temp_directory: paths.temp,
      // SQL cannot change these once the configuration locks, so they are set to app-sized values here.
      memory_limit: `${Math.max(512, Math.floor(totalmem() / 2 / 1024 / 1024))}MiB`,
      max_temp_directory_size: '16GiB',
    };
    let instance: DuckDBInstance | null = null;
    let storageMode: SqlStorageMode = 'memory';
    // One engine at a time holds the file; another falls back to memory, as a second WASM tab does.
    if (persist && ![...engines.values()].some(engine => engine.persistent)) {
      try {
        await mkdir(path.dirname(paths.database), { recursive: true });
        instance = await DuckDBInstance.create(paths.database, config);
        storageMode = 'opfs';
      } catch {
        instance = null;
      }
    }
    instance ??= await DuckDBInstance.create(':memory:', config);
    let version = '';
    const setup = await instance.connect();
    try {
      const allowedDirs = [
        ...new Set([
          paths.files,
          ...(paths.mountedDir ? [paths.mountedDir] : []),
          ...(paths.realMountedDir ? [paths.realMountedDir] : []),
        ]),
      ];
      await setup.run(`SET allowed_directories=[${allowedDirs.map(literal).join(', ')}]`);
      await setup.run('SET enable_external_access=false');
      // Last: profiling_output writes outside DuckDB's file checks, and extension_directory could aim INSTALL at an allowed folder.
      await setup.run('SET lock_configuration=true');
      version = String((await setup.runAndReadAll('SELECT version()')).getRows()[0]?.[0] ?? '');
    } catch (error) {
      instance.closeSync();
      throw error;
    } finally {
      setup.closeSync();
    }
    const engine: Engine = {
      id: randomUUID(),
      owner,
      instance,
      persistent: storageMode === 'opfs',
      paths,
      realFilesDir,
      connections: new Map(),
      pendingConnects: new Set(),
      files: new Map(),
    };
    engines.set(engine.id, engine);
    return {
      engineId: engine.id,
      storageMode,
      version,
      filesDir: paths.files,
      mountedFolder: paths.mountedName ? { name: paths.mountedName, readOnly: true } : null,
    };
  }

  async function connect(owner: number, engineId: string): Promise<string> {
    if (disposed) throw gone();
    const engine = engineFor(owner, engineId);
    if (engine.connections.size >= SQL_LOCAL_MAX_CONNECTIONS) throw new LocalError('Too many open SQL connections.');
    const connecting = engine.instance.connect();
    engine.pendingConnects.add(connecting);
    let rawConnection: DuckDBConnection;
    try {
      rawConnection = await connecting;
    } finally {
      engine.pendingConnects.delete(connecting);
    }
    const entry: Connection = { id: randomUUID(), engineId, connection: rawConnection, stream: null, queue: Promise.resolve() };
    // The engine may have closed while DuckDB connected.
    if (disposed || !engines.has(engineId)) {
      entry.connection.closeSync();
      throw gone();
    }
    engine.connections.set(entry.id, entry);
    connections.set(entry.id, entry);
    return entry.id;
  }

  const fieldsOf = (columns: SqlColumnMetadata[]) => columns.map(column => ({ name: column.name, type: { toString: () => column.type } }));

  async function query(owner: number, connectionId: string, sql: string): Promise<SqlLocalQueryResult> {
    const entry = connectionFor(owner, connectionId);
    const engine = engines.get(entry.engineId)!;
    return run(entry, async () => {
      if (connections.get(entry.id) !== entry) throw closedConnection();
      closeActiveStreamSync(entry);
      const preparedSql = await prepareAndValidateSql(engine, sql);
      if (connections.get(entry.id) !== entry) throw closedConnection();
      const result = await entry.connection.run(preparedSql);
      try {
        const names = result.columnNames();
        const types: DuckDBType[] = result.columnTypes();
        const columns = columnsOf(names, types);
        const keys = columns.map(columnKey);
        const converters = types.map(cellConverter);
        const accumulator = createRowAccumulator(fieldsOf(columns));
        let rowCount = 0;
        for (let chunk = await result.fetchChunk(); chunk && chunk.rowCount > 0; chunk = await result.fetchChunk()) {
          rowCount += chunk.rowCount;
          const rows = chunkRows(chunk, keys, types, converters, readPointer);
          for (let index = 0; index < rows.rowCount && !accumulator.isFull(); index += 1) accumulator.add([rows.row(index)]);
        }
        return { columns, rows: accumulator.rows, rowCount, tooLarge: accumulator.isFull() && accumulator.rows.length < rowCount };
      } finally {
        closeResult(result);
      }
    });
  }

  async function stream(owner: number, connectionId: string, sql: string): Promise<SqlLocalStreamOpened> {
    const entry = connectionFor(owner, connectionId);
    const engine = engines.get(entry.engineId)!;
    return run(entry, async () => {
      if (connections.get(entry.id) !== entry) throw closedConnection();
      closeActiveStreamSync(entry);
      if ([...streams.values()].filter(found => found.owner === owner).length >= SQL_LOCAL_MAX_STREAMS) throw new LocalError('Too many open SQL results.');
      const preparedSql = await prepareAndValidateSql(engine, sql);
      if (connections.get(entry.id) !== entry) throw closedConnection();
      const result = await entry.connection.stream(preparedSql);
      try {
        if (connections.get(entry.id) !== entry) throw closedConnection();
        const names = result.columnNames();
        const types = result.columnTypes();
        const columns = columnsOf(names, types);
        const opened: Stream = { id: randomUUID(), owner, result, keys: columns.map(columnKey), types, converters: types.map(cellConverter), pending: null };
        entry.stream = opened;
        streams.set(opened.id, { owner, connection: entry });
        return { streamId: opened.id, columns };
      } catch (error) {
        closeResult(result);
        throw error;
      }
    });
  }

  async function next(owner: number, streamId: string): Promise<Array<Record<string, unknown>> | null> {
    const found = streams.get(streamId);
    if (!found || found.owner !== owner || found.connection.stream?.id !== streamId) throw ownsEngine(owner) ? closedResult() : gone();
    const entry = found.connection;
    const current = entry.stream!;
    return run(entry, async () => {
      if (connections.get(entry.id) !== entry) throw closedConnection();
      if (entry.stream !== current) throw closedResult();
      if (!current.pending || current.pending.next >= current.pending.rows.rowCount) {
        let chunk;
        try {
          chunk = await current.result.fetchChunk();
        } catch (error) {
          if (entry.stream === current) closeActiveStreamSync(entry);
          throw error;
        }
        if (!chunk || chunk.rowCount === 0) {
          if (entry.stream === current) closeActiveStreamSync(entry);
          return null;
        }
        current.pending = { rows: chunkRows(chunk, current.keys, current.types, current.converters, readPointer), next: 0 };
      }
      // A chunk of wide rows crosses in several batches instead of one message of any size.
      const pending = current.pending;
      const batch: Array<Record<string, unknown>> = [];
      let bytes = 0;
      while (pending.next < pending.rows.rowCount && (batch.length === 0 || bytes < BATCH_BYTES)) {
        const row = pending.rows.row(pending.next);
        pending.next += 1;
        bytes += JSON.stringify(row).length;
        batch.push(row);
      }
      return batch;
    });
  }

  function cancel(owner: number, connectionId: string): boolean {
    const entry = connectionFor(owner, connectionId);
    entry.connection.interrupt();
    return true;
  }

  function fileIn(engine: Engine, name: string): string {
    // Main checked the name; this keeps the engine safe on its own.
    if (path.basename(name) !== name) throw new LocalError('Invalid file name.');
    return path.join(engine.paths.files, name);
  }

  async function writeEngineFile(engine: Engine, name: string, bytes: Uint8Array): Promise<void> {
    const file = fileIn(engine, name);
    const used = [...engine.files.entries()].reduce((total, [other, size]) => (other === name ? total : total + size), 0);
    if (used + bytes.byteLength > ENGINE_FILE_BYTES) throw new LocalError('The SQL engine holds too many registered files.');
    // Reserved before the write, so two writes in flight cannot both pass the quota.
    const previous = engine.files.get(name);
    const reserved = bytes.byteLength;
    engine.files.set(name, reserved);
    try {
      await writeFile(file, bytes, { flag: NO_FOLLOW_WRITE });
    } catch (error) {
      if (engine.files.get(name) === reserved) {
        if (previous === undefined) engine.files.delete(name);
        else engine.files.set(name, previous);
      }
      throw error;
    }
  }

  async function readEngineFile(engine: Engine, name: string): Promise<Uint8Array> {
    // One handle for the size check and the read, so the file cannot grow in between.
    const handle = await openFile(fileIn(engine, name), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const { size } = await handle.stat();
      if (size > SQL_LOCAL_MAX_READ_BYTES) throw new LocalError('The file DuckDB wrote is too large to read back.');
      const data = new Uint8Array(size);
      let offset = 0;
      while (offset < size) {
        const { bytesRead } = await handle.read(data, offset, size - offset, offset);
        if (bytesRead === 0) break;
        offset += bytesRead;
      }
      return data.subarray(0, offset);
    } finally {
      await handle.close();
    }
  }

  async function handle(request: LocalRequest): Promise<unknown> {
    switch (request.type) {
      case 'open':
        return serially(() => open(request.owner, request.persist, request.paths));
      case 'connect':
        return connect(request.owner, request.engineId);
      case 'query':
        return query(request.owner, request.connectionId, request.sql);
      case 'stream':
        return stream(request.owner, request.connectionId, request.sql);
      case 'next':
        return next(request.owner, request.streamId);
      case 'close-stream': {
        const found = streams.get(request.streamId);
        if (found && found.owner === request.owner) {
          const entry = found.connection;
          await enqueue(entry, async () => {
            if (entry.stream?.id === request.streamId) closeActiveStreamSync(entry);
          });
        }
        return null;
      }
      case 'cancel':
        return cancel(request.owner, request.connectionId);
      case 'close-connection': {
        const entry = connections.get(request.connectionId);
        if (entry && engines.get(entry.engineId)?.owner === request.owner) await closeConnection(entry);
        return null;
      }
      case 'register-file':
        await writeEngineFile(engineFor(request.owner, request.engineId), request.name, request.bytes);
        return null;
      case 'register-empty-file':
        await writeEngineFile(engineFor(request.owner, request.engineId), request.name, new Uint8Array());
        return null;
      case 'drop-file': {
        const engine = engineFor(request.owner, request.engineId);
        await rm(fileIn(engine, request.name), { force: true });
        engine.files.delete(request.name);
        return null;
      }
      case 'read-file':
        return readEngineFile(engineFor(request.owner, request.engineId), request.name);
      case 'terminate': {
        const engine = engines.get(request.engineId);
        if (engine && engine.owner === request.owner) await serially(() => closeEngine(engine));
        return null;
      }
      case 'release-owner':
        await serially(() => releaseOwner(request.owner));
        return null;
      case 'dispose':
        await dispose();
        return null;
      case 'clear-database':
        await serially(async () => {
          if ([...engines.values()].some(engine => engine.persistent)) throw new LocalError('The SQL database is in use.');
          await Promise.all([unlink(request.database), unlink(`${request.database}.wal`)].map(removal => removal.catch(() => undefined)));
        });
        return null;
      case 'database-bytes':
        try {
          return (await sizeOf(request.database)) + (await sizeOf(`${request.database}.wal`));
        } catch {
          return null;
        }
    }
  }

  function dispose(): Promise<void> {
    disposed = true;
    disposing ??= serially(async () => {
      await Promise.all([...engines.values()].map(closeEngine));
    });
    return disposing;
  }

  /** One operation as data; a failure throws `SqlHostError` with the folders taken out of its message. */
  async function answer<T>(request: LocalRequest): Promise<T> {
    try {
      return (await handle(request)) as T;
    } catch (error) {
      const code = error instanceof LocalError ? error.code : undefined;
      const folders = 'owner' in request ? filesDirsOf(request.owner) : [];
      throw new SqlHostError<SqlLocalError>({ message: messageOf(error, folders), ...(code ? { code } : {}) });
    }
  }

  async function* rows(owner: number, connectionId: string, sql: string): AsyncGenerator<LocalStreamItem> {
    const opened = await answer<SqlLocalStreamOpened>({ type: 'stream', owner, connectionId, sql });
    try {
      yield { columns: opened.columns };
      for (;;) {
        const batch = await answer<Array<Record<string, unknown>> | null>({ type: 'next', owner, streamId: opened.streamId });
        if (batch === null) return;
        yield { rows: batch };
      }
    } finally {
      // Main let go of the stream early; it no longer counts toward the open-results limit.
      await handle({ type: 'close-stream', owner, streamId: opened.streamId });
    }
  }

  /** The operations `serveHost` answers. */
  const handlers: Handlers<SqlLocalOps> = {
    open: (owner, persist, paths) => answer({ type: 'open', owner, persist, paths }),
    connect: (owner, engineId) => answer({ type: 'connect', owner, engineId }),
    query: (owner, connectionId, sql) => answer({ type: 'query', owner, connectionId, sql }),
    rows,
    cancel: (owner, connectionId) => answer({ type: 'cancel', owner, connectionId }),
    closeConnection: (owner, connectionId) => answer({ type: 'close-connection', owner, connectionId }),
    registerFile: (owner, engineId, name, bytes) => answer({ type: 'register-file', owner, engineId, name, bytes }),
    registerEmptyFile: (owner, engineId, name) => answer({ type: 'register-empty-file', owner, engineId, name }),
    dropFile: (owner, engineId, name) => answer({ type: 'drop-file', owner, engineId, name }),
    readFile: (owner, engineId, name) => answer({ type: 'read-file', owner, engineId, name }),
    terminate: (owner, engineId) => answer({ type: 'terminate', owner, engineId }),
    releaseOwner: owner => answer({ type: 'release-owner', owner }),
    dispose: () => answer({ type: 'dispose' }),
    clearDatabase: database => answer({ type: 'clear-database', database }),
    databaseBytes: database => answer({ type: 'database-bytes', database }),
  };

  return { handle: answer, handlers, dispose };
}

export type SqlLocalEngine = ReturnType<typeof createSqlLocalEngine>;
