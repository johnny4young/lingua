import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  __setDuckDbEngineFactoryForTests,
  runEditTransaction,
  runWithInstantPreviewLock,
  type DuckDbConnection,
  type DuckDbEngineHandle,
} from '../../../src/renderer/runtime/duckdbClient';
import { runInstantPreview } from '../../../src/renderer/runtime/sqlInstantPreview';
import { runExprBreakdown } from '../../../src/renderer/runtime/sqlExprBreakdown';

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
    const lockedRun = vi.fn(async () => 'ran');
    const lockedPromise = runWithInstantPreviewLock(new AbortController().signal, lockedRun);
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(events.some((entry) => entry.includes('json_serialize_sql'))).toBe(false);
    expect(lockedRun).not.toHaveBeenCalled();

    releaseCommit();
    await expect(txPromise).resolves.toEqual({ applied: 1 });
    await expect(lockedPromise).resolves.toBe('ran');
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

  it('preempts an in-flight Expression Breakdown rebuild before BEGIN TRANSACTION and reruns after COMMIT', async () => {
    let releaseFirstRebuild!: () => void;
    let firstRebuildHit = false;
    const firstRebuildGate = new Promise<void>((resolve) => {
      releaseFirstRebuild = resolve;
    });
    const events: string[] = [];

    const engine: DuckDbEngineHandle = {
      connect: async (): Promise<DuckDbConnection> => ({
        query: async (sql: string) => {
          events.push(sql);
          if (sql.includes('json_deserialize_sql') && !firstRebuildHit) {
            firstRebuildHit = true;
            await firstRebuildGate;
          }
          if (sql.includes('json_deserialize_sql')) {
            return {
              columns: [{ name: 'inner_sql', type: 'VARCHAR' }],
              rows: [
                {
                  inner_sql: 'SELECT 10 AS revenue, 2 AS orders, 5 AS ticket, 5 AS lingua_e0, 10 AS lingua_e1, 2 AS lingua_e2',
                  label_0: 'SELECT (revenue / orders)',
                  label_1: 'SELECT revenue',
                  label_2: 'SELECT orders',
                },
              ],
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
          if (sql.startsWith('UPDATE')) {
            return {
              columns: [{ name: 'Count', type: 'BIGINT' }],
              rows: [{ Count: 1 }],
              rowCount: 1,
              tooLarge: false,
            };
          }
          return {
            columns: [{ name: 'total', type: 'BIGINT' }],
            rows: [{ total: 3, nulls_0: 0, nulls_1: 0, nulls_2: 0, zeros_2: 0 }],
            rowCount: 1,
            tooLarge: false,
          };
        },
        cancel: async () => {
          events.push('REBUILD_CANCELLED');
          releaseFirstRebuild();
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

    const col = (name: string) => ({ class: 'COLUMN_REF', alias: '', column_names: [name] });
    const expr = {
      class: 'FUNCTION',
      alias: 'ticket',
      function_name: '/',
      is_operator: true,
      children: [col('revenue'), col('orders')],
    };
    const source = {
      type: 'SELECT_NODE',
      select_list: [expr],
      modifiers: [],
      group_expressions: [],
      aggregate_handling: 'STANDARD_HANDLING',
    };

    const breakdownPromise = runExprBreakdown(source, expr, 'ticket', new AbortController().signal);
    await vi.waitFor(() =>
      expect(events.some((entry) => entry.includes('json_deserialize_sql'))).toBe(true)
    );

    const txPromise = runEditTransaction(['UPDATE "events" SET "orders" = 2 WHERE rowid = 1']);
    await expect(txPromise).resolves.toEqual({ applied: 1 });
    await expect(breakdownPromise).resolves.toMatchObject({
      kind: 'ready',
      breakdown: { column: 'ticket', total: 3 },
    });

    expect(events.indexOf('CONNECTION_CLOSED')).toBeLessThan(
      events.indexOf('BEGIN TRANSACTION')
    );
    const commitIndex = events.indexOf('COMMIT');
    const lastRebuildIndex = events.findLastIndex((entry) =>
      entry.includes('json_deserialize_sql')
    );
    expect(lastRebuildIndex).toBeGreaterThan(commitIndex);
  });
});
