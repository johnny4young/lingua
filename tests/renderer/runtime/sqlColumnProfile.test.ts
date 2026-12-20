import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CANCEL_SETTLE_MS,
  __setDuckDbEngineFactoryForTests,
  type DuckDbConnection,
  type DuckDbEngineHandle,
} from '../../../src/renderer/runtime/duckdbClient';
import {
  buildColumnProfileQuery,
  profileSqlQuery,
} from '../../../src/renderer/runtime/sqlColumnProfile';
import { MAX_QUERY_BYTES } from '../../../src/shared/sqlWorkspace';

function profileEngine(
  query: (sql: string) => Promise<Awaited<ReturnType<DuckDbConnection['query']>>>
): DuckDbEngineHandle {
  return {
    connect: async (): Promise<DuckDbConnection> => ({
      query,
      close: async () => undefined,
    }),
    terminate: async () => undefined,
  };
}

afterEach(() => {
  __setDuckDbEngineFactoryForTests(null);
});

/** Mirrors the SUMMARIZE wrapper: stable projection + null_percentage cast. */
function summarizeWrapper(query: string): string {
  return `SELECT column_name, column_type, min, max, approx_unique, avg, std, CAST(null_percentage AS DOUBLE) AS null_percentage FROM (SUMMARIZE ${query})`;
}

describe('buildColumnProfileQuery', () => {
  it('wraps a single SELECT with DuckDB SUMMARIZE and drops only a trailing terminator', () => {
    expect(buildColumnProfileQuery(' SELECT id, name FROM people;  ')).toBe(
      summarizeWrapper('SELECT id, name FROM people')
    );
  });

  it('supports a single CTE query', () => {
    expect(buildColumnProfileQuery('WITH rows AS (SELECT 1 AS id) SELECT * FROM rows')).toBe(
      summarizeWrapper('WITH rows AS (SELECT 1 AS id) SELECT * FROM rows')
    );
  });

  it('refuses empty, mutating, and multi-statement input', () => {
    expect(buildColumnProfileQuery('')).toBeNull();
    expect(buildColumnProfileQuery('DELETE FROM people')).toBeNull();
    expect(
      buildColumnProfileQuery(
        'WITH candidates AS (SELECT id FROM people) DELETE FROM people USING candidates'
      )
    ).toBeNull();
    expect(
      buildColumnProfileQuery(
        'WITH candidates AS (SELECT id FROM people) MERGE INTO people USING candidates ON true WHEN MATCHED THEN DELETE'
      )
    ).toBeNull();
    expect(buildColumnProfileQuery('SELECT 1; SELECT 2')).toBeNull();
  });

  it('does not mistake a semicolon in a string literal for multiple statements', () => {
    expect(buildColumnProfileQuery("SELECT ';' AS separator;")).toBe(
      summarizeWrapper("SELECT ';' AS separator")
    );
  });

  it('ignores mutation words inside literals, quoted identifiers, and comments', () => {
    expect(buildColumnProfileQuery("SELECT 'delete' AS action")).toBe(
      summarizeWrapper("SELECT 'delete' AS action")
    );
    expect(buildColumnProfileQuery('SELECT "update" FROM metrics -- delete')).toBe(
      summarizeWrapper('SELECT "update" FROM metrics')
    );
  });

  it('offers a profile for a query that opens or ends with comments', () => {
    const query = 'WITH q AS (SELECT city FROM orders)\nSELECT city -- the label\nFROM q';
    expect(buildColumnProfileQuery(`-- revenue by city\n/* this quarter */\n${query};`)).toBe(
      summarizeWrapper(query)
    );
    expect(buildColumnProfileQuery('SELECT 1; -- trailing note')).toBe(summarizeWrapper('SELECT 1'));
    expect(buildColumnProfileQuery('-- only a note')).toBeNull();
    expect(buildColumnProfileQuery('-- select\nDELETE FROM people')).toBeNull();
    expect(buildColumnProfileQuery("SELECT '--' AS dashes")).toBe(summarizeWrapper("SELECT '--' AS dashes"));
    // Reads comments and strings like the statement splitter: dollar quotes and nested comments.
    expect(buildColumnProfileQuery('SELECT $$ -- x $$ AS s')).toBe(summarizeWrapper('SELECT $$ -- x $$ AS s'));
    expect(buildColumnProfileQuery('/* a /* b */ select 1 */ SELECT 2')).toBe(summarizeWrapper('SELECT 2'));
  });

  it('keeps the scalar replace() function profileable while refusing mutating REPLACE forms', () => {
    // DuckDB has no standalone REPLACE statement: its mutating spellings
    // (CREATE OR REPLACE, INSERT OR REPLACE INTO) always carry a keyword the
    // guard already blocks, so a bare replace() must not hide the action.
    expect(buildColumnProfileQuery("SELECT replace(name, 'a', 'b') FROM people")).toBe(
      summarizeWrapper("SELECT replace(name, 'a', 'b') FROM people")
    );
    expect(buildColumnProfileQuery('SELECT * REPLACE (id + 1 AS id) FROM people')).toBe(
      summarizeWrapper('SELECT * REPLACE (id + 1 AS id) FROM people')
    );
    expect(
      buildColumnProfileQuery(
        'WITH rows AS (SELECT 1) INSERT OR REPLACE INTO people SELECT * FROM rows'
      )
    ).toBeNull();
  });

  it('refuses a profile wrapper that would exceed the workspace query cap', () => {
    const source = `SELECT '${'x'.repeat(MAX_QUERY_BYTES)}' AS value`;
    expect(buildColumnProfileQuery(source)).toBeNull();
  });
});

describe('profileSqlQuery', () => {
  it('runs the correct DuckDB query and maps summary rows for presentation', async () => {
    const observedQueries: string[] = [];
    __setDuckDbEngineFactoryForTests(() =>
      Promise.resolve(
        profileEngine(async (sql) => {
          observedQueries.push(sql);
          return {
            columns: [],
            rows: [
              {
                column_name: 'score',
                column_type: 'INTEGER',
                min: 1,
                max: 9,
                approx_unique: 3,
                avg: 5,
                std: 2.5,
                null_percentage: 25,
              },
            ],
            rowCount: 1,
            tooLarge: false,
          };
        })
      )
    );

    await expect(profileSqlQuery('SELECT score FROM metrics')).resolves.toEqual({
      status: 'success',
      tooLarge: false,
      profiles: [
        {
          columnName: 'score',
          columnType: 'INTEGER',
          min: '1',
          max: '9',
          approximateUnique: '3',
          average: '5',
          standardDeviation: '2.5',
          nullPercentage: '25',
        },
      ],
    });
    expect(observedQueries).toEqual([summarizeWrapper('SELECT score FROM metrics')]);
  });

  it('returns a typed non-profileable outcome without loading DuckDB', async () => {
    const engineFactory = vi.fn();
    __setDuckDbEngineFactoryForTests(engineFactory);

    await expect(profileSqlQuery('CREATE TABLE metrics AS SELECT 1')).resolves.toEqual({
      status: 'not-profileable',
    });
    expect(engineFactory).not.toHaveBeenCalled();
  });

  it('surfaces a secondary SQL error without throwing', async () => {
    __setDuckDbEngineFactoryForTests(() =>
      Promise.resolve(
        profileEngine(async () => {
          throw new Error('profile failed');
        })
      )
    );

    await expect(profileSqlQuery('SELECT score FROM metrics')).resolves.toMatchObject({
      status: 'sql-error',
      errorMessage: 'profile failed',
    });
  });

  it('profiles non-finite doubles natively on DuckDB 2.0 and falls back cleanly when SUMMARIZE overflows STDDEV_SAMP', async () => {
    const duckdb = await import('@duckdb/node-api');
    const instance = await duckdb.DuckDBInstance.create(':memory:');
    let failSummarizeWithOverflow = false;
    try {
      __setDuckDbEngineFactoryForTests(async () => ({
        connect: async (): Promise<DuckDbConnection> => {
          const conn = await instance.connect();
          return {
            query: async (sql: string) => {
              if (failSummarizeWithOverflow && /\bSUMMARIZE\b/i.test(sql)) {
                throw new Error('Out of Range Error: STDDEV_SAMP is out of range');
              }
              const reader = await conn.runAndReadAll(sql);
              const colNames = reader.columnNames();
              const rawRows = reader.getRowObjects();
              const rows = rawRows.map((row) => {
                const out: Record<string, unknown> = {};
                for (const [k, v] of Object.entries(row)) {
                  out[k] = typeof v === 'bigint' ? Number(v) : v;
                }
                return out;
              });
              return {
                columns: colNames.map((name) => ({ name, type: 'VARCHAR' })),
                rows,
                rowCount: rows.length,
                tooLarge: false,
              };
            },
            close: async () => {
              conn.closeSync();
            },
          };
        },
        terminate: async () => undefined,
      }));

      const query = `
        WITH sample AS (
          SELECT 'CO' AS country, 1.0::DOUBLE AS inf_metric, 10.0::DOUBLE AS ok_metric, [1.0, 2.0]::DOUBLE[] AS arr_col, TIMESTAMP_NS '2026-01-01 00:00:00' AS ts_col
          UNION ALL
          SELECT 'US', 'Infinity'::DOUBLE, 20.0::DOUBLE, [3.0]::DOUBLE[], TIMESTAMP_NS '2026-01-01 00:00:00'
          UNION ALL
          SELECT 'MX', NULL::DOUBLE, 30.0::DOUBLE, NULL::DOUBLE[], TIMESTAMP_NS '2026-01-01 00:00:00'
        )
        SELECT * FROM sample;
      `;

      // DuckDB 2.0 handles ±Infinity in SUMMARIZE natively without overflowing.
      const nativeOutcome = await profileSqlQuery(query);
      expect(nativeOutcome.status).toBe('success');
      if (nativeOutcome.status === 'success') {
        expect(nativeOutcome.profiles).toEqual([
          {
            columnName: 'country',
            columnType: 'VARCHAR',
            min: 'CO',
            max: 'US',
            approximateUnique: '3',
            average: null,
            standardDeviation: null,
            nullPercentage: '0',
          },
          {
            columnName: 'inf_metric',
            columnType: 'DOUBLE',
            min: '1.0',
            max: 'inf',
            approximateUnique: '2',
            average: 'inf',
            // IEEE-754 quiet NaN sign bit differs across ARM64 ("nan") and x86_64 ("-nan").
            standardDeviation: expect.stringMatching(/^-?nan$/),
            nullPercentage: '33.33',
          },
          {
            columnName: 'ok_metric',
            columnType: 'DOUBLE',
            min: '10.0',
            max: '30.0',
            approximateUnique: '3',
            average: '20.0',
            standardDeviation: '10.0',
            nullPercentage: '0',
          },
          {
            columnName: 'arr_col',
            columnType: 'DOUBLE[]',
            min: '[1.0, 2.0]',
            max: '[3.0]',
            approximateUnique: '2',
            average: null,
            standardDeviation: null,
            nullPercentage: '33.33',
          },
          {
            columnName: 'ts_col',
            columnType: 'TIMESTAMP_NS',
            min: '2026-01-01 00:00:00',
            max: '2026-01-01 00:00:00',
            approximateUnique: '1',
            average: '2026-01-01 00:00:00',
            standardDeviation: null,
            nullPercentage: '0',
          },
        ]);
      }

      // DuckDB-WASM 1.4.3 still throws STDDEV_SAMP out-of-range; verify the fallback SQL path still succeeds.
      failSummarizeWithOverflow = true;
      const fallbackOutcome = await profileSqlQuery(query);
      expect(fallbackOutcome.status).toBe('success');
      if (fallbackOutcome.status === 'success') {
        expect(fallbackOutcome.profiles).toEqual([
          {
            columnName: 'country',
            columnType: 'VARCHAR',
            min: 'CO',
            max: 'US',
            approximateUnique: '3',
            average: null,
            standardDeviation: null,
            nullPercentage: '0',
          },
          {
            columnName: 'inf_metric',
            columnType: 'DOUBLE',
            min: '1.0',
            max: 'inf',
            approximateUnique: '2',
            average: 'inf',
            standardDeviation: null,
            nullPercentage: '33.33',
          },
          {
            columnName: 'ok_metric',
            columnType: 'DOUBLE',
            min: '10.0',
            max: '30.0',
            approximateUnique: '3',
            average: '20.0',
            standardDeviation: '10.0',
            nullPercentage: '0',
          },
          {
            columnName: 'arr_col',
            columnType: 'DOUBLE[]',
            min: '[1.0, 2.0]',
            max: '[3.0]',
            approximateUnique: '2',
            average: null,
            standardDeviation: null,
            nullPercentage: '33.33',
          },
          {
            columnName: 'ts_col',
            columnType: 'TIMESTAMP_NS',
            min: '2026-01-01 00:00:00',
            max: '2026-01-01 00:00:00',
            approximateUnique: '1',
            average: '2026-01-01 00:00:00',
            standardDeviation: null,
            nullPercentage: '0',
          },
        ]);
      }
    } finally {
      instance.closeSync();
    }
  });

  it('falls back cleanly on real DuckDB DECIMAL(38) and HUGEINT SUMMARIZE addition overflows', async () => {
    const duckdb = await import('@duckdb/node-api');
    const instance = await duckdb.DuckDBInstance.create(':memory:');
    try {
      __setDuckDbEngineFactoryForTests(async () => ({
        connect: async (): Promise<DuckDbConnection> => {
          const conn = await instance.connect();
          return {
            query: async (sql: string) => {
              const reader = await conn.runAndReadAll(sql);
              const colNames = reader.columnNames();
              const rawRows = reader.getRowObjects();
              const rows = rawRows.map((row) => {
                const out: Record<string, unknown> = {};
                for (const [k, v] of Object.entries(row)) {
                  out[k] = typeof v === 'bigint' ? v.toString() : v;
                }
                return out;
              });
              return {
                columns: colNames.map((name) => ({ name, type: 'VARCHAR' })),
                rows,
                rowCount: rows.length,
                tooLarge: false,
              };
            },
            close: async () => {
              conn.closeSync();
            },
          };
        },
        terminate: async () => undefined,
      }));

      const query = `
        SELECT * FROM (
          VALUES
            (CAST('99999999999999999999999999999999999999' AS DECIMAL(38,0)), CAST('170141183460469231731687303715884105727' AS HUGEINT)),
            (CAST('99999999999999999999999999999999999999' AS DECIMAL(38,0)), CAST('170141183460469231731687303715884105727' AS HUGEINT))
        ) AS t(big_dec, big_huge)
      `;
      const outcome = await profileSqlQuery(query);
      expect(outcome.status).toBe('success');
      if (outcome.status === 'success') {
        expect(outcome.profiles).toEqual([
          {
            columnName: 'big_dec',
            columnType: 'DECIMAL(38,0)',
            min: '99999999999999999999999999999999999999',
            max: '99999999999999999999999999999999999999',
            approximateUnique: '1',
            average: '1e+38',
            standardDeviation: '0.0',
            nullPercentage: '0',
          },
          {
            columnName: 'big_huge',
            columnType: 'HUGEINT',
            min: '170141183460469231731687303715884105727',
            max: '170141183460469231731687303715884105727',
            approximateUnique: '1',
            average: '1.7014118346046923e+38',
            standardDeviation: '0.0',
            nullPercentage: '0',
          },
        ]);
      }
    } finally {
      instance.closeSync();
    }
  });

  it('grants the fallback a fresh timeout budget when SUMMARIZE fails near its deadline', async () => {
    let now = 1_000;
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
    try {
      __setDuckDbEngineFactoryForTests(async () =>
        profileEngine(async (sql) => {
          if (/\bSUMMARIZE\b/i.test(sql)) {
            // Simulate SUMMARIZE consuming 4,995 ms of a 5,000 ms budget before overflowing.
            now += 4_995;
            throw new Error('Out of Range Error: STDDEV_SAMP is out of range');
          }
          if (/^DESCRIBE\b/i.test(sql)) {
            now += 50;
            return {
              columns: [],
              rows: [{ column_name: 'x', column_type: 'DOUBLE' }],
              rowCount: 1,
              tooLarge: false,
            };
          }
          // Fallback aggregate takes 2,000 ms: exceeds the 5 ms leftover from SUMMARIZE,
          // but fits inside the 2,505 ms left before the capped fallback deadline.
          await new Promise((resolve) => setTimeout(resolve, 15));
          now += 2_000;
          return {
            columns: [],
            rows: [
              {
                min_0: '1.0',
                max_0: 'inf',
                uniq_0: '2',
                avg_0: 'inf',
                std_0: null,
                null_0: 0,
              },
            ],
            rowCount: 1,
            tooLarge: false,
          };
        })
      );

      const outcome = await profileSqlQuery('SELECT x FROM metrics', { timeoutMs: 5_000 });
      expect(outcome).toEqual({
        status: 'success',
        tooLarge: false,
        profiles: [
          {
            columnName: 'x',
            columnType: 'DOUBLE',
            min: '1.0',
            max: 'inf',
            approximateUnique: '2',
            average: 'inf',
            standardDeviation: null,
            nullPercentage: '0',
          },
        ],
      });
    } finally {
      clock.mockRestore();
    }
  });

  it('honors AbortSignal cancellation before and during SUMMARIZE and fallback queries', async () => {
    const preAborted = new AbortController();
    preAborted.abort();
    const factory = vi.fn();
    __setDuckDbEngineFactoryForTests(factory);
    await expect(
      profileSqlQuery('SELECT score FROM metrics', { signal: preAborted.signal })
    ).resolves.toEqual({ status: 'cancelled' });
    expect(factory).not.toHaveBeenCalled();

    // 1. Abort mid-SUMMARIZE
    const sumController = new AbortController();
    let markSummarizeStarted!: () => void;
    const summarizeStarted = new Promise<void>((resolve) => {
      markSummarizeStarted = resolve;
    });
    const sumCancelSpy = vi.fn(async () => true);
    __setDuckDbEngineFactoryForTests(async () => ({
      connect: async (): Promise<DuckDbConnection> => ({
        query: async () => {
          markSummarizeStarted();
          await new Promise<void>((resolve) => {
            sumController.signal.addEventListener('abort', () => resolve(), { once: true });
          });
          return { columns: [], rows: [], rowCount: 0, tooLarge: false };
        },
        cancel: sumCancelSpy,
        close: async () => undefined,
      }),
      terminate: async () => undefined,
    }));
    const pendingSum = profileSqlQuery('SELECT score FROM metrics', {
      signal: sumController.signal,
    });
    await summarizeStarted;
    sumController.abort();
    await expect(pendingSum).resolves.toEqual({ status: 'cancelled', errorMessage: 'Query cancelled' });
    expect(sumCancelSpy).toHaveBeenCalledTimes(1);

    // 2. Abort mid-fallback DESCRIBE after SUMMARIZE overflow
    const midController = new AbortController();
    let markDescribeStarted!: () => void;
    const describeStarted = new Promise<void>((resolve) => {
      markDescribeStarted = resolve;
    });
    const cancelSpy = vi.fn(async () => true);
    __setDuckDbEngineFactoryForTests(async () => ({
      connect: async (): Promise<DuckDbConnection> => ({
        query: async (sql) => {
          if (/\bSUMMARIZE\b/i.test(sql)) {
            throw new Error('Out of Range Error: Overflow in HUGEINT addition');
          }
          markDescribeStarted();
          await new Promise<void>((resolve) => {
            midController.signal.addEventListener('abort', () => resolve(), { once: true });
          });
          return { columns: [], rows: [], rowCount: 0, tooLarge: false };
        },
        cancel: cancelSpy,
        close: async () => undefined,
      }),
      terminate: async () => undefined,
    }));

    const pending = profileSqlQuery('SELECT big_dec FROM metrics', { signal: midController.signal });
    await describeStarted;
    midController.abort();
    await expect(pending).resolves.toEqual({ status: 'cancelled', errorMessage: 'Query cancelled' });
    expect(cancelSpy).toHaveBeenCalledTimes(1);
  });

  it('caps the fallback at half a timeout past the original deadline', async () => {
    let now = 1_000;
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
    try {
      __setDuckDbEngineFactoryForTests(async () =>
        profileEngine(async (sql) => {
          if (/\bSUMMARIZE\b/i.test(sql)) {
            now += 4_995;
            throw new Error('Out of Range Error: Overflow in HUGEINT addition');
          }
          if (/^DESCRIBE\b/i.test(sql)) {
            // Past the cap (deadline + 2,500 ms), though a fresh 5,000 ms budget would remain.
            now += 2_600;
            return { columns: [], rows: [{ column_name: 'x', column_type: 'HUGEINT' }], rowCount: 1, tooLarge: false };
          }
          await new Promise((resolve) => setTimeout(resolve, 50));
          return { columns: [], rows: [{ min_0: '1' }], rowCount: 1, tooLarge: false };
        })
      );
      await expect(profileSqlQuery('SELECT x FROM metrics', { timeoutMs: 5_000 })).resolves.toMatchObject({
        status: 'timeout',
      });
    } finally {
      clock.mockRestore();
    }
  });

  it('keeps stillRunning when DuckDB ignores a cancelled profile', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const controller = new AbortController();
      let markStarted!: () => void;
      const started = new Promise<void>((resolve) => {
        markStarted = resolve;
      });
      __setDuckDbEngineFactoryForTests(async () => ({
        connect: async (): Promise<DuckDbConnection> => ({
          query: () => {
            markStarted();
            return new Promise(() => {});
          },
          cancel: async () => true,
          close: async () => undefined,
        }),
        terminate: async () => undefined,
      }));
      const pending = profileSqlQuery('SELECT score FROM metrics', { signal: controller.signal });
      await started;
      controller.abort();
      await vi.advanceTimersByTimeAsync(CANCEL_SETTLE_MS);
      await expect(pending).resolves.toMatchObject({ status: 'cancelled', stillRunning: true });
    } finally {
      vi.useRealTimers();
    }
  });
});
