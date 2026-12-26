import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CANCEL_SETTLE_MS,
  __setDuckDbEngineFactoryForTests,
  executeQuery,
  executeSqlInTransaction,
  executeSqlScript,
  restartDuckDbEngine,
  getDuckDbEngine,
  __setResolvedSqlStorageModeForTests,
  readResultStream,
  type ArrowTableLike,
  type DuckDbConnection,
  type DuckDbResultStream,
} from '../../../src/renderer/runtime/duckdbClient';
import { MAX_RESULT_ROWS } from '../../../src/shared/sqlWorkspace';

const fields = [{ name: 'n', type: { toString: () => 'Int32' } }];

function batch(from: number, size: number): ArrowTableLike {
  return {
    numRows: size,
    schema: { fields },
    toArray: () => Array.from({ length: size }, (_, i) => ({ n: from + i })),
  };
}

/** A stream of `batches` batches of `size` rows; `pulled` counts the batches read. */
function stream(batches: number, size: number) {
  let index = 0;
  const state = { pulled: 0 };
  const result: DuckDbResultStream = {
    fields: () => fields,
    next: async () => {
      if (index >= batches) return null;
      state.pulled += 1;
      index += 1;
      return batch((index - 1) * size, size);
    },
  };
  return { result, state };
}

function engineWith(connection: Partial<DuckDbConnection>) {
  __setDuckDbEngineFactoryForTests(() =>
    Promise.resolve({
      connect: async () => ({
        query: async () => ({ columns: [], rows: [], rowCount: 0, tooLarge: false }),
        close: async () => undefined,
        ...connection,
      }),
      terminate: async () => undefined,
    })
  );
}

afterEach(() => {
  vi.useRealTimers();
  __setDuckDbEngineFactoryForTests(null);
});

describe('readResultStream', () => {
  it('reads every batch of a result that fits the window', async () => {
    const { result } = stream(3, 100);
    const cancel = vi.fn(async () => true);
    const out = await readResultStream(result, cancel);
    expect(out.rows).toHaveLength(300);
    expect(out).toMatchObject({ rowCount: 300, tooLarge: false, rowCountIsLowerBound: false });
    expect(cancel).not.toHaveBeenCalled();
  });

  it('stops at the row window, cancels the rest and reports a lower bound', async () => {
    const { result, state } = stream(1_000, 2_048);
    const cancel = vi.fn(async () => true);
    const out = await readResultStream(result, cancel);
    expect(out.rows).toHaveLength(MAX_RESULT_ROWS);
    expect(out.rowCountIsLowerBound).toBe(true);
    expect(out.rowCount).toBeGreaterThanOrEqual(MAX_RESULT_ROWS);
    expect(state.pulled).toBeLessThan(10);
    expect(cancel).toHaveBeenCalledOnce();
  });

  it('keeps a full window when the peek past it fails', async () => {
    let calls = 0;
    const failing: DuckDbResultStream = {
      fields: () => fields,
      next: async () => {
        calls += 1;
        // Five batches fill the window exactly, so only the peek can tell there is more.
        if (calls > 5) throw new Error('interrupted');
        return batch((calls - 1) * 2_000, 2_000);
      },
    };
    const out = await readResultStream(failing);
    expect(out.rows).toHaveLength(MAX_RESULT_ROWS);
    expect(out.rowCountIsLowerBound).toBe(true);
  });

  it('keeps the columns of an empty result', async () => {
    const out = await readResultStream(stream(0, 0).result);
    expect(out.columns).toEqual([{ name: 'n', type: 'Int32' }]);
    expect(out.rows).toEqual([]);
  });
});

describe('executeQuery streaming and cancel', () => {
  it('streams a single statement and marks a windowed total', async () => {
    const query = vi.fn();
    engineWith({ query, stream: async () => stream(1_000, 2_048).result, cancel: async () => true });
    const outcome = await executeQuery('SELECT * FROM range(100000000)');
    expect(outcome.status).toBe('too-large');
    expect(outcome.rowCountIsLowerBound).toBe(true);
    expect(query).not.toHaveBeenCalled();
  });

  it('splits a streamed statement into execute and fetch', async () => {
    const { result } = stream(3, 10);
    // Batches that take whole milliseconds, since phases that all round to 0 ms are dropped.
    const slow: DuckDbResultStream = { ...result, next: () => new Promise((resolve) => setTimeout(() => resolve(result.next()), 3)) };
    engineWith({ stream: async () => slow, cancel: async () => true });
    const outcome = await executeQuery('SELECT * FROM range(30)');
    expect(Object.keys(outcome.phases ?? {})).toEqual(['execute', 'fetch']);
  });

  it('keeps several statements on the query path', async () => {
    const stream = vi.fn();
    const query = vi.fn(async () => ({ columns: [], rows: [], rowCount: 0, tooLarge: false }));
    engineWith({ query, stream });
    const outcome = await executeQuery('SELECT 1; SELECT 2;');
    // One call answers for every statement, so there is nothing to split.
    expect(outcome.phases).toBeUndefined();
    expect(query).toHaveBeenCalledOnce();
    expect(stream).not.toHaveBeenCalled();
  });

  it('cancels a running query on abort and resolves cancelled', async () => {
    let release!: () => void;
    const cancel = vi.fn(async () => {
      release();
      return true;
    });
    engineWith({
      stream: async () => ({
        fields: () => fields,
        next: () => new Promise<null>((resolve) => (release = () => resolve(null))),
      }),
      cancel,
    });
    const controller = new AbortController();
    const pending = executeQuery('SELECT * FROM big', { signal: controller.signal });
    await new Promise((resolve) => setTimeout(resolve, 0));
    controller.abort();
    const outcome = await pending;
    expect(outcome.status).toBe('cancelled');
    expect(outcome.stillRunning).toBeUndefined();
    expect(cancel).toHaveBeenCalledOnce();
  });

  it('sends nothing when the signal aborted while the connection opened', async () => {
    const send = vi.fn(async () => ({ fields: () => fields, next: async () => null }));
    const query = vi.fn(async () => ({ columns: [], rows: [], rowCount: 0, tooLarge: false }));
    engineWith({ stream: send, query });
    const controller = new AbortController();
    controller.abort();
    await expect(executeQuery('SELECT 1', { signal: controller.signal })).resolves.toMatchObject({ status: 'cancelled' });
    expect(send).not.toHaveBeenCalled();
    expect(query).not.toHaveBeenCalled();
  });

  it('reports a cancelled query that has not stopped after the settle window', async () => {
    vi.useFakeTimers();
    engineWith({
      stream: async () => ({ fields: () => fields, next: () => new Promise(() => {}) }),
      cancel: async () => true,
    });
    const controller = new AbortController();
    const pending = executeQuery('SELECT * FROM stuck', { signal: controller.signal });
    await vi.advanceTimersByTimeAsync(0);
    controller.abort();
    await vi.advanceTimersByTimeAsync(CANCEL_SETTLE_MS);
    const outcome = await pending;
    expect(outcome).toMatchObject({ status: 'cancelled', stillRunning: true });
  });

  it('times out like a cancel: stops the statement and settles when DuckDB obeys', async () => {
    let release: () => void = () => {};
    const cancel = vi.fn(async () => {
      release();
      return true;
    });
    engineWith({
      stream: async () => ({
        fields: () => fields,
        next: () => new Promise<null>((resolve) => (release = () => resolve(null))),
      }),
      cancel,
    });
    const outcome = await executeQuery('SELECT * FROM big', { timeoutMs: 20 });
    expect(outcome.status).toBe('timeout');
    expect(outcome.stillRunning).toBeUndefined();
    expect(cancel).toHaveBeenCalledOnce();
  });

  it('does not wait on the close of a query DuckDB is still running', async () => {
    vi.useFakeTimers();
    engineWith({
      stream: async () => ({ fields: () => fields, next: () => new Promise(() => {}) }),
      cancel: async () => true,
      // A busy worker answers close only after the query ends.
      close: () => new Promise<void>(() => {}),
    });
    const controller = new AbortController();
    const pending = executeQuery('SELECT * FROM stuck', { signal: controller.signal });
    await vi.advanceTimersByTimeAsync(0);
    controller.abort();
    await vi.advanceTimersByTimeAsync(CANCEL_SETTLE_MS);
    await expect(pending).resolves.toMatchObject({ status: 'cancelled', stillRunning: true });
  });
});

describe('executeSqlScript', () => {
  it('runs every statement on one connection and stops at the first error', async () => {
    const connect = vi.fn();
    const ran: string[] = [];
    __setDuckDbEngineFactoryForTests(() =>
      Promise.resolve({
        connect: async () => {
          connect();
          return {
            query: async (sql: string) => {
              ran.push(sql);
              if (sql.startsWith('BAD')) throw new Error('Parser Error: syntax error');
              return { columns: [], rows: [], rowCount: 0, tooLarge: false };
            },
            close: async () => undefined,
          };
        },
        terminate: async () => undefined,
      })
    );
    const seen: number[] = [];
    const outcomes = await executeSqlScript(['CREATE TEMP TABLE t(a INT)', 'BAD', 'SELECT 1'], {
      onStatement: (index) => seen.push(index),
    });
    expect(connect).toHaveBeenCalledOnce();
    expect(ran).toEqual(['CREATE TEMP TABLE t(a INT)', 'BAD']);
    expect(outcomes.map((outcome) => outcome.status)).toEqual(['success', 'sql-error']);
    expect(seen).toEqual([0, 1]);
  });

  it('returns nothing for an empty script', async () => {
    expect(await executeSqlScript(['  ', ''])).toEqual([]);
  });
});

describe('executeSqlInTransaction', () => {
  function recordingEngine(ran: string[], failing = 'BAD') {
    __setDuckDbEngineFactoryForTests(() =>
      Promise.resolve({
        connect: async () => ({
          query: async (sql: string) => {
            ran.push(sql);
            if (sql.startsWith(failing)) throw new Error('Parser Error: syntax error');
            return { columns: [], rows: [], rowCount: 0, tooLarge: false };
          },
          close: async () => undefined,
        }),
        terminate: async () => undefined,
      })
    );
  }

  it('commits when every statement returns a result', async () => {
    const ran: string[] = [];
    recordingEngine(ran);
    const outcomes = await executeSqlInTransaction(['DROP TABLE IF EXISTS t', 'CREATE TABLE t AS SELECT 1']);
    expect(ran).toEqual(['BEGIN TRANSACTION', 'DROP TABLE IF EXISTS t', 'CREATE TABLE t AS SELECT 1', 'COMMIT']);
    expect(outcomes.map((outcome) => outcome.status)).toEqual(['success', 'success']);
  });

  it('rolls back at the first statement that fails and runs nothing after it', async () => {
    const ran: string[] = [];
    recordingEngine(ran);
    const outcomes = await executeSqlInTransaction(['DROP TABLE IF EXISTS t', 'BAD', 'SELECT 1']);
    expect(ran).toEqual(['BEGIN TRANSACTION', 'DROP TABLE IF EXISTS t', 'BAD', 'ROLLBACK']);
    expect(outcomes.map((outcome) => outcome.status)).toEqual(['success', 'sql-error']);
  });

  it('rolls back and reports a COMMIT that fails', async () => {
    const ran: string[] = [];
    recordingEngine(ran, 'COMMIT');
    const outcomes = await executeSqlInTransaction(['CREATE TABLE t AS SELECT 1']);
    expect(ran).toEqual(['BEGIN TRANSACTION', 'CREATE TABLE t AS SELECT 1', 'COMMIT', 'ROLLBACK']);
    expect(outcomes.map((outcome) => outcome.status)).toEqual(['success', 'sql-error']);
  });
});

describe('restartDuckDbEngine', () => {
  it('terminates the engine so the next run boots a fresh one', async () => {
    const terminate = vi.fn(async () => undefined);
    const factory = vi.fn(() =>
      Promise.resolve({
        connect: async () => ({
          query: async () => ({ columns: [], rows: [], rowCount: 0, tooLarge: false }),
          close: async () => undefined,
        }),
        terminate,
      })
    );
    __setDuckDbEngineFactoryForTests(factory);
    await getDuckDbEngine();
    await restartDuckDbEngine();
    expect(terminate).toHaveBeenCalledOnce();
    await getDuckDbEngine();
    expect(factory).toHaveBeenCalledTimes(2);
  });
});

describe('result cursor (Load more)', () => {
  it('keeps the stream open past the window and continues from the next row', async () => {
    const { result } = stream(10, 2_048);
    const cancel = vi.fn(async () => true);
    const release = vi.fn(async () => undefined);
    const out = await readResultStream(result, cancel, { keepOpen: release });
    expect(out.rows).toHaveLength(MAX_RESULT_ROWS);
    expect(out.cursor).toBeDefined();
    expect(cancel).not.toHaveBeenCalled();
    const more = await out.cursor!.next(1_000);
    expect(more.rows.map((row) => row.n)).toEqual(Array.from({ length: 1_000 }, (_, i) => MAX_RESULT_ROWS + i));
    expect(more.done).toBe(false);
  });

  it('reports done at the end and releases the connection once', async () => {
    const { result } = stream(5, 2_100);
    const cancel = vi.fn(async () => true);
    const release = vi.fn(async () => undefined);
    const out = await readResultStream(result, cancel, { keepOpen: release });
    const rest = await out.cursor!.next(5_000);
    expect(rest).toMatchObject({ done: true });
    expect(rest.rows).toHaveLength(5 * 2_100 - MAX_RESULT_ROWS);
    await out.cursor!.close();
    expect(release).toHaveBeenCalledOnce();
    expect(cancel).toHaveBeenCalledOnce();
  });

  it('holds the connection until the cursor closes, and only the last statement keeps one', async () => {
    const close = vi.fn(async () => undefined);
    engineWith({ stream: async () => stream(10, 2_048).result, cancel: async () => true, close });
    const outcome = await executeQuery('SELECT * FROM range(100000)', { keepCursor: true });
    expect(outcome.cursor).toBeDefined();
    expect(close).not.toHaveBeenCalled();
    await outcome.cursor!.close();
    expect(close).toHaveBeenCalledOnce();

    const scriptClose = vi.fn(async () => undefined);
    engineWith({ stream: async () => stream(10, 2_048).result, cancel: async () => true, close: scriptClose });
    const outcomes = await executeSqlScript(['SELECT * FROM a', 'SELECT * FROM b'], { keepCursor: true });
    expect(outcomes[0]?.cursor).toBeUndefined();
    expect(outcomes[1]?.cursor).toBeDefined();
    await outcomes[1]!.cursor!.close();
    expect(scriptClose).toHaveBeenCalledOnce();
  });

  it('stops a cursor read at its byte budget and keeps the rest for the next read', async () => {
    engineWith({ stream: async () => stream(10, 2_048).result, cancel: async () => true });
    const outcome = await executeQuery('SELECT * FROM range(100000)', { keepCursor: true });
    const small = await outcome.cursor!.next(5_000, 200);
    expect(small.rows.length).toBeGreaterThan(0);
    expect(small.rows.length).toBeLessThan(50);
    expect(small.bytes).toBeLessThanOrEqual(200);
    expect(small.done).toBe(false);
    const rest = await outcome.cursor!.next(1);
    expect(rest.rows[0]).toEqual({ n: Number(outcome.rows.length) + small.rows.length });
    await outcome.cursor!.close();
  });

  it('checkpoints what earlier statements wrote before the last one keeps its stream', async () => {
    const ran: string[] = [];
    engineWith({
      query: async (sql: string) => {
        ran.push(sql);
        return { columns: [], rows: [], rowCount: 0, tooLarge: false };
      },
      stream: async (sql: string) => {
        ran.push(sql);
        return stream(10, 2_048).result;
      },
      cancel: async () => true,
    });
    __setResolvedSqlStorageModeForTests('opfs');
    try {
      const outcomes = await executeSqlScript(['INSERT INTO t VALUES (1)', 'SELECT * FROM big'], { keepCursor: true });
      expect(outcomes[1]?.cursor).toBeDefined();
      expect(ran).toEqual(['INSERT INTO t VALUES (1)', 'CHECKPOINT', 'SELECT * FROM big']);
      await outcomes[1]!.cursor!.close();
    } finally {
      __setResolvedSqlStorageModeForTests('memory');
    }
  });

  it('closes a window that arrives after the run was cancelled', async () => {
    let releaseWindow: () => void = () => {};
    const close = vi.fn(async () => undefined);
    engineWith({
      stream: () =>
        new Promise<DuckDbResultStream>((resolve) => {
          releaseWindow = () => resolve(stream(10, 2_048).result);
        }),
      cancel: async () => {
        releaseWindow();
        return true;
      },
      close,
    });
    const controller = new AbortController();
    const pending = executeQuery('SELECT * FROM big', { keepCursor: true, signal: controller.signal });
    await new Promise((resolve) => setTimeout(resolve, 0));
    controller.abort();
    expect(await pending).toMatchObject({ status: 'cancelled' });
    await vi.waitFor(() => expect(close).toHaveBeenCalledTimes(1));
  });
});

describe('Local DuckDB write cancel and unknown-outcome handling', () => {
  it('preserves a standalone UPDATE that resolves during cancel settle window with completedAfterCancel and no double close', async () => {
    let releaseUpdate!: () => void;
    const close = vi.fn(async () => undefined);
    const checkpoints = vi.fn(async () => ({ columns: [], rows: [], rowCount: 0, tooLarge: false }));
    engineWith({
      query: async (sql: string) => {
        if (sql === 'CHECKPOINT') return checkpoints();
        return { columns: [{ name: 'Count', type: 'BIGINT' }], rows: [{ Count: '7' }], rowCount: 1, tooLarge: false };
      },
      stream: () =>
        new Promise<DuckDbResultStream>((resolve) => {
          releaseUpdate = () =>
            resolve({
              fields: () => [{ name: 'Count', type: { toString: () => 'Int64' } }],
              next: (() => {
                let sent = false;
                return async () => {
                  if (sent) return null;
                  sent = true;
                  return {
                    numRows: 1,
                    schema: { fields: [{ name: 'Count', type: { toString: () => 'Int64' } }] },
                    toArray: () => [{ Count: 7n }],
                  };
                };
              })(),
            });
        }),
      cancel: async () => {
        releaseUpdate();
        return true;
      },
      close,
    });
    __setResolvedSqlStorageModeForTests('opfs');
    try {
      const controller = new AbortController();
      const pending = executeQuery('UPDATE orders SET paid = true', { keepCursor: true, signal: controller.signal });
      await new Promise((resolve) => setTimeout(resolve, 0));
      controller.abort();
      const outcome = await pending;
      expect(outcome).toMatchObject({
        status: 'success',
        rows: [{ Count: '7' }],
        rowCount: 1,
        completedAfterCancel: true,
      });
      expect(outcome.cursor).toBeUndefined();
      expect(close).toHaveBeenCalledTimes(1);
    } finally {
      __setResolvedSqlStorageModeForTests('memory');
    }
  });

  it('keeps WASM raw Interrupt JSON and extension-load Query cancelled as confirmed cancelled without outcomeUnknown', async () => {
    for (const msg of [
      '{"exception_type":"Interrupt","exception_message":"Interrupted!"}',
      'Query cancelled',
    ]) {
      let rejectRun!: (err: Error) => void;
      engineWith({
        stream: () =>
          new Promise<DuckDbResultStream>((_resolve, reject) => {
            rejectRun = reject;
          }),
        cancel: async () => {
          rejectRun(new Error(msg));
          return true;
        },
      });
      const controller = new AbortController();
      const pending = executeQuery('DELETE FROM orders', { signal: controller.signal });
      await new Promise((resolve) => setTimeout(resolve, 0));
      controller.abort();
      const outcome = await pending;
      expect(outcome.status).toBe('cancelled');
      expect(outcome.outcomeUnknown).toBeUndefined();
    }
  });

  it('treats commented EXPLAIN SELECT as read-only and discards it on cancel', async () => {
    let releaseExplain!: () => void;
    engineWith({
      stream: () =>
        new Promise<DuckDbResultStream>((resolve) => {
          releaseExplain = () => resolve(stream(1, 1).result);
        }),
      cancel: async () => {
        releaseExplain();
        return true;
      },
    });
    const controller = new AbortController();
    const pending = executeQuery('-- plan\nEXPLAIN SELECT 1', { signal: controller.signal });
    await new Promise((resolve) => setTimeout(resolve, 0));
    controller.abort();
    const outcome = await pending;
    expect(outcome.status).toBe('cancelled');
    expect(outcome.completedAfterCancel).toBeUndefined();
  });

  it('marks still-running writes past CANCEL_SETTLE_MS and engine-gone rejections as outcomeUnknown', async () => {
    vi.useFakeTimers();
    try {
      engineWith({
        stream: () => new Promise<DuckDbResultStream>(() => undefined),
        cancel: async () => false,
      });
      const controller = new AbortController();
      const pending = executeQuery('UPDATE orders SET paid = true', { signal: controller.signal });
      await vi.advanceTimersByTimeAsync(0);
      controller.abort();
      await vi.advanceTimersByTimeAsync(5_000);
      expect(await pending).toMatchObject({ status: 'cancelled', stillRunning: true, outcomeUnknown: true });
    } finally {
      vi.useRealTimers();
    }

    engineWith({
      stream: async () => {
        throw Object.assign(new Error('The Local SQL engine stopped.'), { code: 'engine-gone' });
      },
    });
    const gone = await executeQuery('UPDATE orders SET paid = true');
    expect(gone).toMatchObject({ status: 'sql-error', outcomeUnknown: true });
  });

  it('rolls back late-resolving body writes in executeSqlInTransaction and preserves late COMMIT without changing outcomes length', async () => {
    // 1. Late-resolving body write -> rolled back even though signal is already aborted.
    const ran1: string[] = [];
    let releaseBody!: () => void;
    engineWith({
      query: async (sql: string) => {
        ran1.push(sql);
        return { columns: [], rows: [], rowCount: 0, tooLarge: false };
      },
      stream: async (sql: string) => {
        ran1.push(sql);
        if (sql.startsWith('UPDATE')) {
          return new Promise<DuckDbResultStream>((resolve) => {
            releaseBody = () => resolve(stream(1, 1).result);
          });
        }
        return stream(1, 1).result;
      },
      cancel: async () => {
        releaseBody?.();
        return true;
      },
    });
    const ac1 = new AbortController();
    const tx1 = executeSqlInTransaction(['UPDATE t SET a = 1'], { signal: ac1.signal });
    await vi.waitFor(() => expect(ran1).toContain('UPDATE t SET a = 1'));
    ac1.abort();
    const outcomes1 = await tx1;
    expect(outcomes1.map((o) => o.status)).toEqual(['cancelled']);
    expect(outcomes1[0]?.completedAfterCancel).toBeUndefined();
    expect(ran1).toContain('ROLLBACK');

    // 2. Late-resolving COMMIT -> stamps completedAfterCancel on last body outcome, keeps outcomes.length unchanged, no ROLLBACK.
    const ran2: string[] = [];
    let releaseCommit!: () => void;
    engineWith({
      query: async (sql: string) => {
        ran2.push(sql);
        return { columns: [], rows: [], rowCount: 0, tooLarge: false };
      },
      stream: async (sql: string) => {
        ran2.push(sql);
        if (sql === 'COMMIT') {
          return new Promise<DuckDbResultStream>((resolve) => {
            releaseCommit = () => resolve(stream(1, 1).result);
          });
        }
        return stream(1, 1).result;
      },
      cancel: async () => {
        releaseCommit?.();
        return true;
      },
    });
    const ac2 = new AbortController();
    const tx2 = executeSqlInTransaction(['DROP TABLE IF EXISTS t', 'CREATE TABLE t AS SELECT 1'], { signal: ac2.signal });
    await vi.waitFor(() => expect(ran2).toContain('COMMIT'));
    ac2.abort();
    const outcomes2 = await tx2;
    expect(outcomes2).toHaveLength(2);
    expect(outcomes2[1]).toMatchObject({ status: 'success', completedAfterCancel: true });
    expect(ran2).not.toContain('ROLLBACK');
  });

  it('handles user BEGIN/UPDATE/COMMIT/END/ROLLBACK transactions inside executeSqlScript', async () => {
    const ran: string[] = [];
    let releaseTarget!: () => void;
    engineWith({
      query: async (sql: string) => {
        ran.push(sql);
        return { columns: [], rows: [], rowCount: 0, tooLarge: false };
      },
      stream: async (sql: string) => {
        ran.push(sql);
        if (sql === 'UPDATE t SET a = 1' || sql === 'COMMIT') {
          return new Promise<DuckDbResultStream>((resolve) => {
            releaseTarget = () => resolve(stream(1, 1).result);
          });
        }
        return stream(1, 1).result;
      },
      cancel: async () => {
        releaseTarget?.();
        return true;
      },
    });

    // Late UPDATE inside user BEGIN stays cancelled (not committed yet).
    const ac1 = new AbortController();
    const s1 = executeSqlScript(['BEGIN', 'UPDATE t SET a = 1', 'COMMIT'], { signal: ac1.signal });
    await vi.waitFor(() => expect(ran).toContain('UPDATE t SET a = 1'));
    ac1.abort();
    const out1 = await s1;
    expect(out1.map((o) => o.status)).toEqual(['success', 'cancelled']);
    expect(out1[1]?.completedAfterCancel).toBeUndefined();

    // Late COMMIT after user BEGIN preserves completedAfterCancel and stops before any trailing statement.
    ran.length = 0;
    const ac2 = new AbortController();
    const s2 = executeSqlScript(['BEGIN', 'SELECT 1', 'COMMIT', 'SELECT 2'], { signal: ac2.signal });
    await vi.waitFor(() => expect(ran).toContain('COMMIT'));
    ac2.abort();
    const out2 = await s2;
    expect(out2).toHaveLength(3);
    expect(out2[2]).toMatchObject({ status: 'success', completedAfterCancel: true });
    expect(ran).not.toContain('SELECT 2');
  });

  it('reports outcomeUnknown instead of completedAfterCancel when a streaming RETURNING write exceeds the preview window on cancel', async () => {
    for (const keepCursor of [true, false]) {
      let releaseStream!: () => void;
      const close = vi.fn(async () => undefined);
      engineWith({
        stream: () =>
          new Promise<DuckDbResultStream>((resolve) => {
            // More rows than MAX_RESULT_ROWS so readResultStream stops early with rowCountIsLowerBound: true.
            releaseStream = () => resolve(stream(2, MAX_RESULT_ROWS).result);
          }),
        cancel: async () => {
          releaseStream();
          return true;
        },
        close,
      });
      const ac = new AbortController();
      const pending = executeQuery('UPDATE t SET a = 1 RETURNING *', { signal: ac.signal, keepCursor });
      await new Promise((resolve) => setTimeout(resolve, 0));
      ac.abort();
      const outcome = await pending;
      expect(outcome).toMatchObject({ status: 'cancelled', outcomeUnknown: true });
      expect(outcome.completedAfterCancel).toBeUndefined();
      expect(outcome.cursor).toBeUndefined();
    }
  });

  it('marks multi-statement write batches interrupted mid-batch as outcomeUnknown while keeping multi-statement reads clean cancelled', async () => {
    for (const [sql, expectUnknown] of [
      ['INSERT INTO t VALUES (1); UPDATE big SET x = 2', true],
      ['SELECT 1; SELECT 2', false],
    ] as const) {
      let rejectQuery!: (err: Error) => void;
      engineWith({
        query: () =>
          new Promise((_resolve, reject) => {
            rejectQuery = reject;
          }),
        cancel: async () => {
          rejectQuery(new Error('Interrupt Error: Interrupted!'));
          return true;
        },
      });
      const ac = new AbortController();
      const pending = executeQuery(sql, { signal: ac.signal });
      await new Promise((resolve) => setTimeout(resolve, 0));
      ac.abort();
      const outcome = await pending;
      expect(outcome.status).toBe('cancelled');
      expect(outcome.outcomeUnknown).toBe(expectUnknown ? true : undefined);
    }
  });
});
