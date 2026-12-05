import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  __setDuckDbEngineFactoryForTests,
  runEditTransaction,
  type DuckDbConnection,
  type DuckDbEngineHandle,
} from '../../../src/renderer/runtime/duckdbClient';
import { runInstantPreview } from '../../../src/renderer/runtime/sqlInstantPreview';

afterEach(() => {
  __setDuckDbEngineFactoryForTests(null);
});

describe('runInstantPreview DuckDB session & edit-transaction mutual exclusion', () => {
  it('reuses a single DuckDB connection for both parser check and sampled SELECT', async () => {
    const connect = vi.fn();
    const close = vi.fn(async () => undefined);
    const query = vi.fn(async (sql: string) => {
      if (sql.includes('json_serialize_sql')) {
        return {
          columns: [{ name: 'j', type: 'VARCHAR' }],
          rows: [{ j: JSON.stringify({ error: false, statements: [{}] }), user_functions: '[]' }],
          rowCount: 1,
          tooLarge: false,
        };
      }
      return {
        columns: [{ name: 'n', type: 'BIGINT' }],
        rows: [{ n: 42 }],
        rowCount: 1,
        tooLarge: false,
      };
    });

    connect.mockImplementation(async (): Promise<DuckDbConnection> => ({ query, close }));
    const engine: DuckDbEngineHandle = {
      connect,
      terminate: async () => undefined,
      loadJsonExtension: async () => true,
    };
    __setDuckDbEngineFactoryForTests(async () => engine);

    const res = await runInstantPreview('SELECT 42 AS n', new AbortController().signal);
    expect(res).toMatchObject({
      kind: 'rows',
      rows: [{ n: 42 }],
    });
    expect(connect).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledTimes(1);
    expect(query).toHaveBeenCalledTimes(2);
  });

  it('waits until COMMIT finishes before starting Instant SQL and honors abort while waiting', async () => {
    let releaseCommit!: () => void;
    const commitGate = new Promise<void>((resolve) => {
      releaseCommit = resolve;
    });
    const events: string[] = [];

    const engine: DuckDbEngineHandle = {
      connect: async (): Promise<DuckDbConnection> => ({
        query: async (sql: string) => {
          events.push(sql);
          if (sql === 'COMMIT') {
            await commitGate;
            events.push('COMMIT_RELEASED');
          }
          if (sql.startsWith('UPDATE')) {
            return {
              columns: [{ name: 'Count', type: 'BIGINT' }],
              rows: [{ Count: 1 }],
              rowCount: 1,
              tooLarge: false,
            };
          }
          if (sql.includes('json_serialize_sql')) {
            return {
              columns: [{ name: 'j', type: 'VARCHAR' }],
              rows: [{ j: JSON.stringify({ error: false, statements: [{}] }), user_functions: '[]' }],
              rowCount: 1,
              tooLarge: false,
            };
          }
          return {
            columns: [{ name: 'v', type: 'INTEGER' }],
            rows: [{ v: 7 }],
            rowCount: 1,
            tooLarge: false,
          };
        },
        close: async () => undefined,
      }),
      terminate: async () => undefined,
      loadJsonExtension: async () => true,
    };
    __setDuckDbEngineFactoryForTests(async () => engine);

    const txPromise = runEditTransaction(['UPDATE "events" SET "orders" = 2 WHERE rowid = 1']);
    await vi.waitFor(() => expect(events).toContain('COMMIT'));

    const abortedController = new AbortController();
    const abortedPreview = runInstantPreview('SELECT 99 AS v', abortedController.signal);
    abortedController.abort();
    expect(await abortedPreview).toBeNull();

    const previewPromise = runInstantPreview('SELECT 7 AS v', new AbortController().signal);
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(events.some((entry) => entry.includes('json_serialize_sql'))).toBe(false);

    releaseCommit();
    await expect(txPromise).resolves.toEqual({ applied: 1 });
    await expect(previewPromise).resolves.toMatchObject({ kind: 'rows', rows: [{ v: 7 }] });
    expect(events.indexOf('COMMIT_RELEASED')).toBeGreaterThan(-1);
    expect(events.indexOf('COMMIT_RELEASED')).toBeLessThan(
      events.findIndex((entry) => entry.includes('json_serialize_sql'))
    );
  });

  it('cancels and awaits an in-flight Instant SQL preview before starting BEGIN TRANSACTION', async () => {
    let releasePreviewSample!: () => void;
    const sampleGate = new Promise<void>((resolve) => {
      releasePreviewSample = resolve;
    });
    const events: string[] = [];

    const engine: DuckDbEngineHandle = {
      connect: async (): Promise<DuckDbConnection> => ({
        query: async (sql: string) => {
          events.push(sql);
          if (sql === 'SELECT 7 AS v') {
            await sampleGate;
          }
          if (sql.includes('json_serialize_sql')) {
            return {
              columns: [{ name: 'j', type: 'VARCHAR' }],
              rows: [{ j: JSON.stringify({ error: false, statements: [{}] }), user_functions: '[]' }],
              rowCount: 1,
              tooLarge: false,
            };
          }
          if (sql.startsWith('UPDATE')) {
            return {
              columns: [{ name: 'Count', type: 'BIGINT' }],
              rows: [{ Count: 1 }],
              rowCount: 1,
              tooLarge: false,
            };
          }
          return {
            columns: [{ name: 'v', type: 'INTEGER' }],
            rows: [{ v: 7 }],
            rowCount: 1,
            tooLarge: false,
          };
        },
        cancel: async () => {
          events.push('PREVIEW_CANCELLED');
          releasePreviewSample();
          return true;
        },
        close: async () => {
          events.push('CONNECTION_CLOSED');
        },
      }),
      terminate: async () => undefined,
      loadJsonExtension: async () => true,
    };
    __setDuckDbEngineFactoryForTests(async () => engine);

    const previewPromise = runInstantPreview('SELECT 7 AS v', new AbortController().signal);
    await vi.waitFor(() => expect(events).toContain('SELECT 7 AS v'));

    const txPromise = runEditTransaction(['UPDATE "events" SET "orders" = 2 WHERE rowid = 1']);
    await expect(txPromise).resolves.toEqual({ applied: 1 });
    // The preempted preview reruns once COMMIT settles instead of resolving as superseded.
    expect(await previewPromise).toMatchObject({ kind: 'rows', rows: [{ v: 7 }] });
    expect(events.indexOf('CONNECTION_CLOSED')).toBeLessThan(
      events.indexOf('BEGIN TRANSACTION')
    );
    expect(events.lastIndexOf('SELECT 7 AS v')).toBeGreaterThan(events.indexOf('COMMIT'));
  });
});
