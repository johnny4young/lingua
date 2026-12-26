/**
 * The SQL host's request handler, free of any process transport so tests
 * drive it directly. One session per connection id, reused while its config
 * is unchanged; one open run per connection, closed when the next one starts.
 */

import { createHash, randomUUID } from 'node:crypto';
import net from 'node:net';
import type { CallContext, Handlers } from '@electron-stagewright/host-supervisor';
import { isFileSqlEngine, type SqlRemoteEngine } from '../../shared/sqlConnections';
import type { SqlDbIntrospect, SqlDbIntrospectResult } from '../../shared/sqlDb';
import type { RowEditStatement } from '../../shared/sqlRowEdits';
import { classifyConnectError, EditFailedError, readRowPage, runClock, type DriverSession, type RowPager } from '../../shared/sqlDriver';
import { toJsonCell, type DriverFactory } from './driver';
import { SqlHostError } from './hostError';
import { createTunnelPool, TunnelError, type Tunnel, type TunnelPool } from './tunnel';
import { QUERY_CANCELLED_MESSAGE, type HostDisconnectResult, type HostError, type HostExecuteResult, type HostFetchResult, type HostRequest, type HostSessionConfig, type HostTestResult, type SqlHostOps } from './protocol';

const TCP_PROBE_MS = 10_000;
const PRIOR_DROP_WAIT_MS = 5_000;

interface Session {
  token: string;
  fingerprint: string;
  ready: Promise<DriverSession>;
  /** Lets go of the session's tunnel, if it has one. */
  release: () => Promise<void>;
  /** Statements on one connection run one after another. */
  queue: Promise<unknown>;
  cancelled: boolean;
}

interface Run extends RowPager {
  connectionId: string;
  ownerSession: Session;
  session: DriverSession;
}

const mapRow = (row: Record<string, unknown>) =>
  Object.fromEntries(Object.entries(row).map(([key, value]) => [key, toJsonCell(value)]));

// Hash the session config so DB/SSH passwords never stay in plaintext as map keys.
const fingerprintOf = (config: HostSessionConfig) =>
  createHash('sha256').update(JSON.stringify(config)).digest('hex');

const fail = (detail: HostError) => new SqlHostError<HostError>(detail);

function fileError(err: unknown): HostError {
  const code = (err as { code?: string }).code;
  return {
    message: err instanceof Error ? err.message : String(err),
    step: 'file',
    fix: code === 'ENOENT' ? 'file-missing' : 'file-unreadable',
  };
}

function probeTcp(address: string, port: number): Promise<number> {
  const start = performance.now();
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: address, port, timeout: TCP_PROBE_MS });
    socket.once('connect', () => {
      socket.destroy();
      resolve(Math.round(performance.now() - start));
    });
    socket.once('timeout', () => {
      socket.destroy();
      reject(Object.assign(new Error(`No answer from port ${port}`), { code: 'ETIMEDOUT' }));
    });
    socket.once('error', (err) => reject(err));
  });
}

const catalogSessionId = (connectionId: string) => `${connectionId}#catalog`;
const catalogConfig = (config: HostSessionConfig): HostSessionConfig => ({
  ...config,
  connectionId: catalogSessionId(config.connectionId),
  dedicatedCatalog: true,
});
/** Null when the engine keeps no name context between runs. */
const readNameContext = async (driver: DriverSession) => (await driver.nameContext?.()) ?? null;
/** Staged edits run on their own connection, so they never join a transaction the user opened in the editor. */
const editsSessionId = (connectionId: string) => `${connectionId}#edits`;
/** Cross-source `remote(...)` subqueries on a writable connection open a dedicated read-only session. */
const crossReadOnlySessionId = (connectionId: string) => `${connectionId}#xro`;

/** The config a driver gets behind a tunnel: no SSH settings and no address, since the tunnel makes its sockets. */
function behindTunnel(config: HostSessionConfig): HostSessionConfig {
  const direct: HostSessionConfig = { ...config };
  delete direct.ssh;
  delete direct.address;
  return direct;
}

/** A connect failure as the renderer sees it: the tunnel's own step, the file, or the driver's classification. */
function connectError(config: HostSessionConfig, err: unknown): HostError {
  if (err instanceof TunnelError) return err.detail;
  return isFileSqlEngine(config.engine) ? fileError(err) : classifyConnectError(err);
}

export function createSqlHost(drivers: Record<SqlRemoteEngine, DriverFactory>, tunnels: TunnelPool = createTunnelPool()) {
  const hostInstanceId = randomUUID();
  let sessionSeq = 0;
  const sessions = new Map<string, Session>();
  const dropping = new Map<string, Promise<void>>();
  const runs = new Map<string, Run>();
  /** Statements still waiting for their first page, so Cancel can reach them. */
  const inflight = new Map<string, DriverSession>();

  function collectRuns(connectionId: string, ownerSession?: Session): Run[] {
    const openRuns: Run[] = [];
    for (const [runId, run] of runs) {
      if (run.connectionId === connectionId && (!ownerSession || run.ownerSession === ownerSession)) {
        runs.delete(runId);
        openRuns.push(run);
      }
    }
    return openRuns;
  }

  async function dropSession(connectionId: string, expected?: Session): Promise<HostDisconnectResult> {
    const session = sessions.get(connectionId);
    if (!session || (expected && session !== expected)) {
      if (!expected) await waitPriorDrop(dropping.get(connectionId));
      return { disconnected: false };
    }
    session.cancelled = true;
    sessions.delete(connectionId);
    const openRuns = collectRuns(connectionId, session);
    // Close this session immediately without waiting on an older hung socket's teardown.
    const own = (async (): Promise<HostDisconnectResult> => {
      await session.queue.catch(() => undefined);
      const lateRuns = collectRuns(connectionId, session);
      await Promise.all([...openRuns, ...lateRuns].map(run => run.rows.close().catch(() => undefined)));
      const driver = await session.ready.catch(() => null);
      let inTransaction: boolean | undefined;
      if (driver?.inTransaction) {
        try {
          inTransaction = driver.inTransaction();
        } catch {
          inTransaction = undefined;
        }
      }
      if (driver) await driver.close().catch(() => undefined);
      await session.release().catch(() => undefined);
      return {
        disconnected: driver !== null,
        ...(inTransaction !== undefined ? { inTransaction } : {}),
      };
    })();
    const settled = own.then(() => undefined, () => undefined);
    dropping.set(connectionId, settled);
    void settled.finally(() => {
      if (dropping.get(connectionId) === settled) dropping.delete(connectionId);
    });
    return own;
  }

  function waitPriorDrop(priorDrop: Promise<void> | undefined): Promise<void> {
    if (!priorDrop) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, PRIOR_DROP_WAIT_MS);
      priorDrop
        .catch(() => undefined)
        .finally(() => {
          clearTimeout(timer);
          resolve();
        });
    });
  }

  /** A driver whose sockets are the tunnel's channels; the tunnel is let go when the driver cannot start. */
  async function throughTunnel(config: HostSessionConfig): Promise<{ driver: DriverSession; tunnel: Tunnel }> {
    const tunnel = await tunnels.acquire(config.ssh!);
    try {
      return { driver: await drivers[config.engine](behindTunnel(config), tunnel.socket), tunnel };
    } catch (err) {
      await tunnel.release();
      throw err;
    }
  }

  function sessionFor(config: HostSessionConfig): Session {
    const fingerprint = fingerprintOf(config);
    const current = sessions.get(config.connectionId);
    if (current && current.fingerprint === fingerprint) return current;
    if (current) void dropSession(config.connectionId, current);
    const priorDrop = dropping.get(config.connectionId);
    let tunnel: Tunnel | undefined;
    const session: Session = {
      token: `${hostInstanceId}:${++sessionSeq}`,
      fingerprint,
      ready: Promise.resolve() as unknown as Promise<DriverSession>,
      queue: Promise.resolve(),
      cancelled: false,
      release: async () => tunnel?.release(),
    };
    sessions.set(config.connectionId, session);
    const openDriver = async (): Promise<DriverSession> => {
      await waitPriorDrop(priorDrop);
      if (session.cancelled || sessions.get(config.connectionId) !== session) {
        throw fail({ message: QUERY_CANCELLED_MESSAGE, cancelled: true });
      }
      if (config.ssh) {
        const opened = await throughTunnel(config);
        tunnel = opened.tunnel;
        return opened.driver;
      }
      return drivers[config.engine](config);
    };
    const ready = openDriver();
    session.ready = ready;
    // A failed connect is retried by the next request.
    ready.catch(() => {
      if (sessions.get(config.connectionId)?.ready === ready) sessions.delete(config.connectionId);
    });
    // A dropped connection is let go, so the next request connects again.
    void ready.then(
      (driver) =>
        driver.onLost?.(() => {
          if (sessions.get(config.connectionId) === session) void dropSession(config.connectionId, session);
        }),
      () => undefined
    );
    return session;
  }

  function serialize<T>(session: Session, work: () => Promise<T>): Promise<T> {
    const next = session.queue.then(work, work);
    session.queue = next.catch(() => undefined);
    return next;
  }

  /** Closes a run's rows even when fully read: a read-only run ends its transaction there. */
  async function closeRun(runId: string): Promise<void> {
    const run = runs.get(runId);
    runs.delete(runId);
    if (run) await run.rows.close().catch(() => undefined);
  }

  const readPage = (run: Run, maxRows: number, maxBytes: number): Promise<HostFetchResult> =>
    readRowPage(run, maxRows, maxBytes, mapRow, (row) => Buffer.byteLength(JSON.stringify(row)));

  async function execute(request: Extract<HostRequest, { type: 'execute' }>, signal?: AbortSignal): Promise<HostExecuteResult> {
    if (signal?.aborted) throw fail({ message: QUERY_CANCELLED_MESSAGE, cancelled: true });
    const { config, runId, sql, readWrite, window } = request;
    const session = sessionFor(config);
    return serialize(session, async () => {
      let driver: DriverSession;
      try {
        driver = await session.ready;
      } catch (err) {
        if (err instanceof SqlHostError) throw err;
        // A failed connect names its step, so the renderer can tell it from a SQL error.
        throw fail(connectError(config, err));
      }
      // Cancelled while waiting for its connection or turn: keep any prior open cursor intact.
      if (signal?.aborted || sessions.get(config.connectionId) !== session) {
        throw fail({ message: QUERY_CANCELLED_MESSAGE, cancelled: true });
      }
      for (const [id, prior] of runs) {
        if (prior.connectionId === config.connectionId && prior.ownerSession === session) await closeRun(id);
      }
      if (signal?.aborted || sessions.get(config.connectionId) !== session) {
        throw fail({ message: QUERY_CANCELLED_MESSAGE, cancelled: true });
      }
      inflight.set(runId, driver);
      const clock = runClock();
      let rowsClosed = false;
      try {
        const rows = await driver.run(sql, { readWrite });
        if (signal?.aborted || sessions.get(config.connectionId) !== session) {
          rowsClosed = true;
          await rows.close().catch(() => undefined);
          throw fail({ message: QUERY_CANCELLED_MESSAGE, cancelled: true });
        }
        clock.ran();
        const run: Run = { connectionId: config.connectionId, ownerSession: session, session: driver, rows, pending: [], done: false };
        runs.set(runId, run);
        const page = await readPage(run, window.maxRows, window.maxBytes);
        inflight.delete(runId);
        if (signal?.aborted || sessions.get(config.connectionId) !== session) {
          rowsClosed = true;
          await closeRun(runId);
          throw fail({ message: QUERY_CANCELLED_MESSAGE, cancelled: true });
        }
        const phases = clock.phases(rows);
        const hasMore = !page.done;
        if (!hasMore) {
          rowsClosed = true;
          await closeRun(runId);
        }
        return {
          columns: rows.columns,
          rows: page.rows,
          rowCount: page.rows.length,
          tooLarge: hasMore,
          rowCountIsLowerBound: hasMore,
          hasMore,
          sessionToken: session.token,
          ...(rows.affectedRows !== undefined ? { affectedRows: rows.affectedRows } : {}),
          ...(phases ? { phases } : {}),
        };
      } catch (err) {
        inflight.delete(runId);
        if (!rowsClosed && runs.has(runId)) await closeRun(runId);
        throw err;
      } finally {
        inflight.delete(runId);
      }
    });
  }

  async function fetch(request: Extract<HostRequest, { type: 'fetch' }>, signal?: AbortSignal): Promise<HostFetchResult> {
    if (signal?.aborted) throw fail({ message: QUERY_CANCELLED_MESSAGE, cancelled: true });
    const initial = runs.get(request.runId);
    // A newer run on the connection closed it; an empty page would pass for the end of the result.
    if (!initial) throw fail({ message: 'This result was closed by a newer run on the same connection.' });
    const readNextPage = async (): Promise<HostFetchResult> => {
      const run = runs.get(request.runId);
      if (!run) throw fail({ message: 'This result was closed by a newer run on the same connection.' });
      if (signal?.aborted) throw fail({ message: QUERY_CANCELLED_MESSAGE, cancelled: true });
      inflight.set(request.runId, run.session);
      try {
        const page = await readPage(run, request.limit, request.maxBytes);
        inflight.delete(request.runId);
        if (page.done) await closeRun(request.runId);
        return page;
      } catch (err) {
        inflight.delete(request.runId);
        await closeRun(request.runId);
        throw err;
      } finally {
        inflight.delete(request.runId);
      }
    };
    const session = sessions.get(initial.connectionId);
    return session ? serialize(session, readNextPage) : readNextPage();
  }

  /**
   * Runs `work` until the caller aborts, then cancels the run's statement. The engine's own error
   * answers a cancel it honoured; one it could not honour answers with `restart` at once.
   */
  function untilAborted<T>(runId: string, signal: AbortSignal | undefined, work: () => Promise<T>): Promise<T> {
    if (!signal) return work();
    let onAbort: () => void = () => undefined;
    const refused = new Promise<never>((_, reject) => {
      const stuck = () => reject(fail({ message: 'The query was cancelled, but the engine could not stop it.', cancelled: true, restart: true }));
      onAbort = () => {
        const target = inflight.get(runId);
        // Nothing runs on the driver for this runId yet (queued, or already idle): never cancel another run's shared session.
        if (!target) return reject(fail({ message: QUERY_CANCELLED_MESSAGE, cancelled: true }));
        void target.cancel().then(cancelled => cancelled || stuck(), stuck);
      };
    });
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
    return Promise.race([work(), refused]).finally(() => signal.removeEventListener('abort', onAbort));
  }

  async function test(config: HostSessionConfig): Promise<HostTestResult> {
    let tcpMs: number | undefined;
    // Through a tunnel, the first hop is what this machine reaches.
    const first = config.ssh?.hops[0];
    const probe = first ? { address: first.host, port: first.port } : config.address ? { address: config.address, port: config.port ?? 0 } : null;
    if (!isFileSqlEngine(config.engine) && probe) {
      try {
        tcpMs = await probeTcp(probe.address, probe.port);
      } catch (err) {
        throw fail({ ...classifyConnectError(err), step: 'tcp', fix: first ? 'ssh-unreachable' : 'unreachable' });
      }
    }
    let sshMs: number | undefined;
    let tunnel: Tunnel | undefined;
    let driverConfig = config;
    if (config.ssh) {
      const sshStart = performance.now();
      try {
        tunnel = await tunnels.acquire(config.ssh);
      } catch (err) {
        throw fail(connectError(config, err));
      }
      sshMs = Math.round(performance.now() - sshStart);
      driverConfig = behindTunnel(config);
    }
    const start = performance.now();
    let driver: DriverSession;
    try {
      driver = await drivers[config.engine](driverConfig, tunnel?.socket);
    } catch (err) {
      await tunnel?.release();
      throw fail(connectError(config, err));
    }
    const connectMs = Math.round(performance.now() - start);
    try {
      const serverStart = performance.now();
      const serverVersion = await driver.version();
      const tls = driver.tls?.();
      const encrypted = driver.encrypted?.();
      return {
        ...(tcpMs !== undefined ? { tcpMs } : {}),
        ...(sshMs !== undefined ? { sshMs } : {}),
        connectMs,
        serverMs: Math.round(performance.now() - serverStart),
        serverVersion,
        ...(tls ? { tls } : {}),
        ...(encrypted !== undefined ? { encrypted } : {}),
      };
    } finally {
      await driver.close().catch(() => undefined);
      await tunnel?.release();
    }
  }

  const nameContext = (session: Session) =>
    serialize(session, async () => readNameContext(await session.ready)).catch(() => undefined);

  async function estimate(config: HostSessionConfig, sql: string): Promise<number | null> {
    // Its own connection, so write row estimation never rolls back or commits the user's open transaction.
    const editor = sessions.get(config.connectionId);
    const editorContext = editor && (await nameContext(editor));
    const session = sessionFor(catalogConfig(config));
    return serialize(session, async () => {
      let driver: DriverSession;
      try {
        driver = await session.ready;
      } catch (err) {
        if (err instanceof SqlHostError) throw err;
        throw fail(connectError(config, err));
      }
      // After USE or SET search_path the same name can be another table; no estimate beats a wrong one.
      if (editor && editorContext !== (await readNameContext(driver).catch(() => undefined))) return null;
      return driver.estimateRows(sql);
    });
  }

  async function introspect(config: HostSessionConfig, request: SqlDbIntrospect): Promise<SqlDbIntrospectResult> {
    // Its own connection, so a catalog read never ends the user's transaction or open result.
    const session = sessionFor(catalogConfig(config));
    return serialize(session, async () => {
      let driver: DriverSession;
      try {
        driver = await session.ready;
      } catch (err) {
        if (err instanceof SqlHostError) throw err;
        throw fail(connectError(config, err));
      }
      return driver.introspect(request);
    });
  }

  async function applyEdits(config: HostSessionConfig, statements: RowEditStatement[]): Promise<{ applied: number }> {
    const session = sessionFor({ ...config, connectionId: editsSessionId(config.connectionId) });
    return serialize(session, async () => {
      let driver: DriverSession;
      try {
        driver = await session.ready;
      } catch (err) {
        if (err instanceof SqlHostError) throw err;
        throw fail(connectError(config, err));
      }
      try {
        await driver.applyEdits(statements);
      } catch (err) {
        if (err instanceof EditFailedError) throw fail({ message: err.message, edit: err.failure });
        throw err;
      }
      return { applied: statements.length };
    });
  }

  /** One operation as data; a failure throws `SqlHostError`. */
  async function handle(request: HostRequest, signal?: AbortSignal): Promise<unknown> {
    switch (request.type) {
      case 'test':
        return test(request.config);
      case 'execute':
        return untilAborted(request.runId, signal, () => execute(request, signal));
      case 'fetch':
        return untilAborted(request.runId, signal, () => fetch(request, signal));
      case 'close-run': {
        const target = runs.get(request.runId);
        const ownerSession = target ? sessions.get(target.connectionId) : undefined;
        if (ownerSession) await serialize(ownerSession, () => closeRun(request.runId));
        else await closeRun(request.runId);
        return null;
      }
      case 'estimate':
        return estimate(request.config, request.sql);
      case 'introspect':
        return introspect(request.config, request.request);
      case 'apply-edits':
        return applyEdits(request.config, request.statements);
      case 'disconnect': {
        if (request.scope === 'session') {
          return dropSession(request.connectionId);
        }
        const [primary] = await Promise.all([
          dropSession(request.connectionId),
          dropSession(catalogSessionId(request.connectionId)),
          dropSession(editsSessionId(request.connectionId)),
          dropSession(crossReadOnlySessionId(request.connectionId)),
        ]);
        return primary;
      }
    }
  }

  async function dispose(): Promise<void> {
    await Promise.all([...sessions.keys()].map(id => dropSession(id)));
    tunnels.dispose();
  }

  const answer = <T>(request: HostRequest, context?: CallContext) => handle(request, context?.signal) as Promise<T>;
  /** The operations `serveHost` answers; each one is a request to `handle`. */
  const handlers: Handlers<SqlHostOps> = {
    test: config => answer({ type: 'test', config }),
    execute: (config, runId, sql, readWrite, window, context) => answer({ type: 'execute', config, runId, sql, readWrite, window }, context),
    fetch: (runId, limit, maxBytes, context) => answer({ type: 'fetch', runId, limit, maxBytes }, context),
    closeRun: runId => answer({ type: 'close-run', runId }),
    estimate: (config, sql) => answer({ type: 'estimate', config, sql }),
    introspect: (config, request) => answer({ type: 'introspect', config, request }),
    applyEdits: (config, statements) => answer({ type: 'apply-edits', config, statements }),
    disconnect: (connectionId, scope) => answer({ type: 'disconnect', connectionId, scope: scope === 'session' ? 'session' : 'all' }),
  };

  return { handle, handlers, dispose };
}
