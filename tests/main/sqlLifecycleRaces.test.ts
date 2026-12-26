import { mkdtempSync, rmSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HostError, type CallOptions } from '@electron-stagewright/host-supervisor';
import { asReply, withReplies } from '../__fixtures__/hostReply';
import type { SecretStore } from '../../src/main/secretStore';
import { createConnectionCatalog } from '../../src/main/sqlConnectionCatalog';
import { createSqlDbService, type SqlDbServiceDeps } from '../../src/main/sqlDbService';
import { createSqlHost } from '../../src/main/sqlHost/host';
import type { HostRequest, HostSessionConfig } from '../../src/main/sqlHost/protocol';
import { createSqlLocalEngine } from '../../src/main/sqlLocal/engine';
import type { LocalPaths } from '../../src/main/sqlLocal/protocol';
import { createSqlLocalService } from '../../src/main/sqlLocal/service';
import type { DriverSession } from '../../src/shared/sqlDriver';

function memorySecrets(): SecretStore {
  const values = new Map<string, string>();
  return {
    status: () => ({ mode: 'encrypted' }),
    set: async (id, value) => {
      values.set(id, value);
      return { ok: true, mode: 'encrypted' };
    },
    get: async id => values.get(id) ?? null,
    has: async id => values.has(id),
    delete: async id => values.delete(id),
    list: async () => [...values.keys()],
  };
}

const hostBodies: Record<string, (args: unknown[]) => Record<string, unknown>> = {
  test: ([config]) => ({ type: 'test', config }),
  execute: ([config, runId, sql, readWrite, window]) => ({ type: 'execute', config, runId, sql, readWrite, window }),
  fetch: ([runId, limit, maxBytes]) => ({ type: 'fetch', runId, limit, maxBytes }),
  closeRun: ([runId]) => ({ type: 'close-run', runId }),
  estimate: ([config, sql]) => ({ type: 'estimate', config, sql }),
  introspect: ([config, request]) => ({ type: 'introspect', config, request }),
  applyEdits: ([config, statements]) => ({ type: 'apply-edits', config, statements }),
  disconnect: ([connectionId, scope]) => ({ type: 'disconnect', connectionId, scope }),
};

describe('SQL cancellation, cursor ownership, and Local stream lifecycle races', () => {
  describe('sqlDbService run replacement and fetch guards', () => {
    let dir: string;

    beforeEach(() => {
      dir = mkdtempSync(path.join(tmpdir(), 'lingua-sqldb-races-'));
    });

    afterEach(() => {
      rmSync(dir, { recursive: true, force: true });
    });

    function createFixture(
      respond: (body: Record<string, unknown>, options?: CallOptions) => unknown
    ) {
      const sent: Array<Record<string, unknown>> = [];
      const host = {
        call: vi.fn((op: string, args: unknown[], options?: CallOptions) => {
          const body = hostBodies[op]!(args);
          sent.push(body);
          return Promise.resolve().then(() => respond(body, options));
        }),
        kill: vi.fn(async () => undefined),
        state: 'running' as const,
      };
      const catalog = createConnectionCatalog(path.join(dir, 'connections.json'));
      const svc = createSqlDbService({
        catalog,
        secrets: memorySecrets(),
        host: host as unknown as SqlDbServiceDeps['host'],
        tier: async () => 'pro',
        blockedPath: () => null,
      });
      return { svc, sent, host };
    }

    it('isolates overlapping runs reusing the same (owner, runId) and keeps the replacement cursor alive', async () => {
      let rejectFirst!: (err: Error) => void;
      const executeRunIds: string[] = [];
      const { svc, sent } = createFixture((body, options) => {
        if (body.type === 'execute') {
          const id = String(body.runId);
          executeRunIds.push(id);
          if (executeRunIds.length === 1) {
            return new Promise((_resolve, reject) => {
              rejectFirst = reject;
              options?.signal?.addEventListener(
                'abort',
                () => setTimeout(() => rejectFirst(new HostError('HOST_CALL_ABORTED', 'aborted')), 15),
                { once: true }
              );
            });
          }
          return {
            columns: [{ name: 'n', type: 'INTEGER' }],
            rows: [{ n: 1 }],
            rowCount: 1,
            tooLarge: true,
            rowCountIsLowerBound: true,
            hasMore: true,
          };
        }
        if (body.type === 'fetch') {
          return { rows: [{ n: 2 }], done: false, bytes: 12 };
        }
        return {};
      });

      const saved = await svc.save(
        {
          name: 'local-sqlite',
          engine: 'sqlite',
          path: path.join(dir, 'a.sqlite'),
          readOnly: false,
          passwordMode: 'none',
        },
        undefined,
        undefined
      );
      if (!saved.ok) throw new Error('save failed');

      // Start first run on (1, 'shared-run'), then immediately replace with a second run on the same (1, 'shared-run').
      const first = svc.execute(1, 'shared-run', saved.connection.id, 'SELECT 1', { timeoutMs: 30_000 });
      await vi.waitFor(() => expect(executeRunIds).toHaveLength(1));

      const second = await svc.execute(1, 'shared-run', saved.connection.id, 'SELECT 2', { timeoutMs: 30_000 });
      expect(second.status).toBe('too-large');
      expect(executeRunIds).toHaveLength(2);
      expect(executeRunIds[0]).not.toBe(executeRunIds[1]);

      // Wait for the superseded first run to settle; it must NOT delete the replacement run from `runs`.
      expect(await first).toMatchObject({ status: 'cancelled' });

      const page = await svc.fetch(1, 'shared-run', 50, 65_536);
      expect(page).toEqual({ rows: [{ n: 2 }], done: false, bytes: 12 });
      expect(sent.find(b => b.type === 'fetch')?.runId).toBe(executeRunIds[1]);

      expect(await svc.cancel(1, 'shared-run')).toEqual({ cancelled: true });
    });

    it('rejects premature fetch while execute is still in flight without clobbering execute cancellation', async () => {
      let executeSignal: AbortSignal | undefined;
      let finishExecute!: (err: Error) => void;
      const { svc } = createFixture((body, options) => {
        if (body.type === 'execute') {
          executeSignal = options?.signal;
          return new Promise((_resolve, reject) => {
            finishExecute = reject;
            options?.signal?.addEventListener(
              'abort',
              () => finishExecute(new HostError('HOST_CALL_ABORTED', 'aborted')),
              { once: true }
            );
          });
        }
        return {};
      });

      const saved = await svc.save(
        {
          name: 'local-sqlite',
          engine: 'sqlite',
          path: path.join(dir, 'b.sqlite'),
          readOnly: false,
          passwordMode: 'none',
        },
        undefined,
        undefined
      );
      if (!saved.ok) throw new Error('save failed');

      const running = svc.execute(1, 'tab-run', saved.connection.id, 'SELECT 1', { timeoutMs: 30_000 });
      await vi.waitFor(() => expect(executeSignal).toBeDefined());

      // Premature fetch before execute returns must report closed without deleting the active run or replacing its AbortController.
      const premature = await svc.fetch(1, 'tab-run', 50, 65_536);
      expect(premature.done).toBe(true);
      expect(premature.errorMessage).toMatch(/closed|no longer available/i);
      expect(executeSignal?.aborted).toBe(false);

      expect(await svc.cancel(1, 'tab-run')).toEqual({ cancelled: true });
      expect(executeSignal?.aborted).toBe(true);
      expect(await running).toMatchObject({ status: 'cancelled' });

      // Immediate synchronous cancel() before `await connection(connectionId)` resolves must still abort the run.
      const instantRun = svc.execute(1, 'instant-cancel', saved.connection.id, 'SELECT 1', { timeoutMs: 30_000 });
      expect(await svc.cancel(1, 'instant-cancel')).toEqual({ cancelled: true });
      expect(await instantRun).toMatchObject({ status: 'cancelled' });
    });

    it('keeps hostKey reserved across answerOrRelease early release on Postgres, closes cancelled fetch cursors, and aborts liveRuns on releaseOwner', async () => {
      vi.useFakeTimers();
      try {
        let resolveFirstPostgres!: (val: unknown) => void;
        let fetchAborted = false;
        const { svc, sent } = createFixture((body, options) => {
          if (body.type === 'execute' && body.sql === 'SELECT pg_sleep(60)') {
            return new Promise(resolve => {
              resolveFirstPostgres = resolve;
            });
          }
          if (body.type === 'execute') {
            return {
              columns: [{ name: 'n', type: 'INTEGER' }],
              rows: [{ n: 1 }],
              rowCount: 1,
              tooLarge: true,
              rowCountIsLowerBound: true,
              hasMore: true,
            };
          }
          if (body.type === 'fetch') {
            return new Promise((_resolve, reject) => {
              options?.signal?.addEventListener(
                'abort',
                () => {
                  fetchAborted = true;
                  reject(new HostError('HOST_CALL_ABORTED', 'aborted'));
                },
                { once: true }
              );
            });
          }
          return {};
        });

        const saved = await svc.save(
          {
            name: 'orders-pg',
            engine: 'postgres',
            host: '127.0.0.1',
            port: 5432,
            database: 'orders',
            user: 'app',
            ssl: { mode: 'disable' },
            readOnly: false,
            passwordMode: 'none',
            allowPrivateHost: true,
          },
          undefined,
          undefined
        );
        if (!saved.ok) throw new Error('save failed');

        // Postgres graceMs (30s) > CANCEL_ANSWER_MS (3s): early release keeps '1:pg-run' reserved until late reply settles.
        const slowPg = svc.execute(1, 'pg-run', saved.connection.id, 'SELECT pg_sleep(60)', { timeoutMs: 60_000 });
        await vi.waitFor(() => expect(resolveFirstPostgres).toBeTypeOf('function'));

        await svc.cancel(1, 'pg-run');
        await vi.advanceTimersByTimeAsync(3_100);
        expect(await slowPg).toMatchObject({ status: 'cancelled' });

        // Immediate reuse of (1, 'pg-run') while first call is still draining on host gets a distinct hostKey.
        const secondPg = await svc.execute(1, 'pg-run', saved.connection.id, 'SELECT * FROM orders', { timeoutMs: 10_000 });
        expect(secondPg.hasMore).toBe(true);
        const execIds = sent.filter(b => b.type === 'execute').map(b => b.runId);
        expect(execIds).toEqual(['1:pg-run', '1:pg-run#1']);

        // Late completion of the first call closes '1:pg-run' without touching '1:pg-run#1'.
        resolveFirstPostgres({
          columns: [],
          rows: [],
          rowCount: 0,
          tooLarge: true,
          rowCountIsLowerBound: true,
          hasMore: true,
        });
        await vi.waitFor(() => expect(sent).toContainEqual({ type: 'close-run', runId: '1:pg-run' }));

        // Cancelling an in-flight fetch via releaseOwner aborts the fetch AND sends closeRun for '1:pg-run#1'.
        const pendingFetch = svc.fetch(1, 'pg-run', 100, 65_536);
        await vi.advanceTimersByTimeAsync(1);
        svc.releaseOwner(1);
        expect(fetchAborted).toBe(true);
        expect((await pendingFetch).done).toBe(true);
        await vi.waitFor(() => expect(sent).toContainEqual({ type: 'close-run', runId: '1:pg-run#1' }));
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe('sqlHost serialized cursor close and scoped cancellation', () => {
    const window = { maxRows: 2, maxBytes: 256 * 1024 };
    const pgConfig = (overrides: Partial<HostSessionConfig> = {}): HostSessionConfig => ({
      connectionId: 'c1',
      engine: 'postgres',
      readOnly: false,
      ...overrides,
    });

    it('keeps a connection open cursor intact when a queued replacement execute aborts before its turn', async () => {
      let releaseSlowFetch!: () => void;
      let fetchCalls = 0;
      const closeRows = vi.fn(async () => undefined);
      const cancelDriver = vi.fn(async () => true);

      const session: DriverSession = {
        version: async () => 'Fake 1.0',
        async run() {
          let sent = 0;
          return {
            columns: [{ name: 'n', type: 'BIGINT' }],
            async next(limit) {
              fetchCalls += 1;
              if (fetchCalls === 2) {
                await new Promise<void>(resolve => {
                  releaseSlowFetch = resolve;
                });
              }
              const take = Math.min(limit, 10 - sent);
              const rows = Array.from({ length: take }, (_, i) => ({ n: BigInt(sent + i) }));
              sent += take;
              return { rows, done: sent >= 10 };
            },
            close: closeRows,
          };
        },
        cancel: cancelDriver,
        estimateRows: async () => 10,
        introspect: async () => ({ schemas: [] }),
        applyEdits: vi.fn(async () => undefined),
        close: vi.fn(async () => undefined),
      };

      const open = vi.fn(async () => session);
      const host = withReplies(
        createSqlHost({
          postgres: open,
          mysql: open,
          sqlite: open,
          duckdb: open,
          sqlserver: open,
          clickhouse: open,
          libsql: open,
          neon: open,
          d1: open,
        })
      );

      // Open r1 with remaining rows (`hasMore: true`).
      const opened = await host.handle({
        type: 'execute',
        config: pgConfig(),
        runId: 'r1',
        sql: 'SELECT n FROM t',
        readWrite: false,
        window,
      } satisfies HostRequest);
      expect(opened).toMatchObject({ ok: true, value: { hasMore: true } });

      // Start an in-flight fetch on r1 so the session queue is occupied.
      const inFlightFetch = host.handle({
        type: 'fetch',
        runId: 'r1',
        limit: 2,
        maxBytes: 65_536,
      } satisfies HostRequest);
      await vi.waitFor(() => expect(releaseSlowFetch).toBeTypeOf('function'));

      // Queue r2 on the same connection and abort r2 BEFORE r1's fetch finishes.
      const r2Abort = new AbortController();
      const queuedR2 = asReply(
        Promise.resolve(
          host.handlers.execute(pgConfig(), 'r2', 'SELECT 99', false, window, {
            signal: r2Abort.signal,
          })
        )
      );
      r2Abort.abort();
      expect(await queuedR2).toMatchObject({ ok: false, error: { cancelled: true } });
      expect(cancelDriver).not.toHaveBeenCalled();

      // Finish r1's in-flight fetch; r1's cursor must STILL be open for a third page!
      releaseSlowFetch();
      expect(await inFlightFetch).toMatchObject({ ok: true, value: { done: false } });
      expect(closeRows).not.toHaveBeenCalled();

      const thirdPage = await host.handle({
        type: 'fetch',
        runId: 'r1',
        limit: 2,
        maxBytes: 65_536,
      } satisfies HostRequest);
      expect(thirdPage).toMatchObject({ ok: true, value: { done: false } });
    });

    it('never runs driver.run if signal aborts while closing a prior cursor and clears inflight before post-page closeRun', async () => {
      let releaseCloseRows!: () => void;
      let runCalls = 0;
      const cancelDriver = vi.fn(async () => false);

      const session: DriverSession = {
        version: async () => 'Fake 1.0',
        async run() {
          runCalls += 1;
          let sent = 0;
          return {
            columns: [{ name: 'n', type: 'BIGINT' }],
            async next(limit) {
              const take = Math.min(limit, 10 - sent);
              const rows = Array.from({ length: take }, (_, i) => ({ n: BigInt(sent + i) }));
              sent += take;
              return { rows, done: sent >= 10 };
            },
            close: vi.fn(
              () =>
                new Promise<void>(resolve => {
                  releaseCloseRows = resolve;
                })
            ),
          };
        },
        cancel: cancelDriver,
        estimateRows: async () => 10,
        introspect: async () => ({ schemas: [] }),
        applyEdits: vi.fn(async () => undefined),
        close: vi.fn(async () => undefined),
      };

      const open = vi.fn(async () => session);
      const host = withReplies(
        createSqlHost({
          postgres: open,
          mysql: open,
          sqlite: open,
          duckdb: open,
          sqlserver: open,
          clickhouse: open,
          libsql: open,
          neon: open,
          d1: open,
        })
      );

      await host.handle({
        type: 'execute',
        config: pgConfig(),
        runId: 'r1',
        sql: 'SELECT n FROM t',
        readWrite: false,
        window,
      } satisfies HostRequest);
      expect(runCalls).toBe(1);

      const r2Abort = new AbortController();
      const r2 = asReply(
        Promise.resolve(
          host.handlers.execute(pgConfig(), 'r2', 'DELETE FROM t', true, window, {
            signal: r2Abort.signal,
          })
        )
      );
      await vi.waitFor(() => expect(releaseCloseRows).toBeTypeOf('function'));
      r2Abort.abort();
      releaseCloseRows();

      expect(await r2).toMatchObject({ ok: false, error: { cancelled: true } });
      expect(runCalls).toBe(1);
      expect(cancelDriver).not.toHaveBeenCalled();
    });
  });

  describe('sqlLocal serialized engine.dispose and invalidated stream startup', () => {
    let root: string;

    beforeEach(async () => {
      root = await mkdtemp(path.join(tmpdir(), 'lingua-sqllocal-races-'));
    });

    afterEach(async () => {
      await rm(root, { recursive: true, force: true });
    });

    it('serializes engine.dispose behind an in-flight open and closes the created DuckDB instance once', async () => {
      let unblockCreate!: () => void;
      const closeInstance = vi.fn();
      const closeSetupConn = vi.fn();

      const fakeApi = async () => ({
        DuckDBInstance: {
          create: vi.fn(async () => {
            await new Promise<void>(resolve => {
              unblockCreate = resolve;
            });
            return {
              connect: async () => ({
                run: async () => undefined,
                runAndReadAll: async () => ({ getRows: () => [['v2.0.1']] }),
                closeSync: closeSetupConn,
              }),
              closeSync: closeInstance,
            };
          }),
        },
      });

      const engine = createSqlLocalEngine(fakeApi as never);
      const paths: LocalPaths = {
        database: path.join(root, 'lingua-sql.duckdb'),
        files: path.join(root, 'files', '1'),
        temp: path.join(root, 'tmp', '1'),
      };

      const opening = engine.handle({ type: 'open', owner: 1, persist: false, paths });
      await vi.waitFor(() => expect(unblockCreate).toBeTypeOf('function'));

      // Call engine.dispose() concurrently twice while open() is still creating the instance.
      const disposeA = engine.dispose();
      const disposeB = engine.dispose();
      expect(disposeA).toBe(disposeB);

      unblockCreate();
      await opening;
      await Promise.all([disposeA, disposeB]);

      expect(closeInstance).toHaveBeenCalledTimes(1);

      // Any subsequent open after dispose rejects with engine-gone instead of leaking a post-stop instance.
      await expect(
        engine.handle({ type: 'open', owner: 1, persist: false, paths })
      ).rejects.toMatchObject({ detail: { code: 'engine-gone' } });
    });

    it('closes a Local stream invalidated by terminate during initial columns pull and awaits stopping hosts on dispose', async () => {
      let resolveColumns!: () => void;
      let iteratorReturned = 0;
      let unblockClose!: () => void;

      let hostState: 'idle' | 'running' | 'closed' = 'idle';
      const service = createSqlLocalService({
        root,
        available: () => true,
        createHost: () => ({
          get state() {
            return hostState;
          },
          kill: vi.fn(async () => {
            hostState = 'idle';
          }),
          close: vi.fn(async () => {
            await new Promise<void>(resolve => {
              unblockClose = resolve;
            });
            hostState = 'closed';
          }),
          call: vi.fn(async (op: string) => {
            hostState = 'running';
            if (op === 'open') {
              return { engineId: 'eng-1', storageMode: 'memory', version: 'v2.0.1', filesDir: root };
            }
            if (op === 'connect') return 'conn-1';
            return null;
          }) as never,
          stream: vi.fn(() => ({
            [Symbol.asyncIterator]() {
              return {
                next: () =>
                  new Promise(resolve => {
                    resolveColumns = () =>
                      resolve({ done: false, value: { columns: [{ name: 'x', type: 'INTEGER' }] } });
                  }),
                return: () => {
                  iteratorReturned += 1;
                  return Promise.resolve({ done: true, value: undefined });
                },
              };
            },
          })) as never,
        }),
      });

      const opened = await service.open(1, false);
      expect(opened.ok).toBe(true);
      const conn = await service.connect(1, 'eng-1');
      expect(conn).toEqual({ ok: true, value: 'conn-1' });

      const pendingStream = service.stream(1, 'conn-1', 'SELECT 1 AS x');
      await vi.waitFor(() => expect(resolveColumns).toBeTypeOf('function'));

      // Terminate the engine while stream() is still awaiting its initial columns item.
      await service.terminate(1, 'eng-1', false);
      resolveColumns();

      const streamReply = await pendingStream;
      expect(streamReply).toEqual({
        ok: false,
        error: { message: 'The SQL result is closed.' },
      });
      await vi.waitFor(() => expect(iteratorReturned).toBe(1));

      // Verify service.dispose() waits for an already-in-flight releaseOwner() shutdown.
      service.releaseOwner(1);
      await vi.waitFor(() => expect(unblockClose).toBeTypeOf('function'));

      let disposedResolved = false;
      const disposing = service.dispose().then(() => {
        disposedResolved = true;
      });
      await new Promise(resolve => setTimeout(resolve, 20));
      expect(disposedResolved).toBe(false);

      unblockClose();
      await disposing;
      expect(disposedResolved).toBe(true);

      // Post-dispose open/query calls must fail cleanly with engine-gone without spawning a new host.
      expect(await service.open(1, false)).toMatchObject({
        ok: false,
        error: { code: 'engine-gone' },
      });
    });
  });
});
