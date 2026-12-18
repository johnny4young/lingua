import { afterEach, describe, expect, it, vi } from 'vitest';
import {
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
});
