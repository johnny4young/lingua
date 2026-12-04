// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DuckDBInstance, type DuckDBConnection } from '@duckdb/node-api';
import { loadSqlCatalog } from '../../../src/renderer/runtime/sqlExplorerCatalog';
import type { DuckDbConnection } from '../../../src/renderer/runtime/duckdbClient';

// The catalog probes are plain SQL, so a real engine catches what row mocks cannot.
let native: DuckDBConnection;
let connection: DuckDbConnection;

beforeAll(async () => {
  native = await (await DuckDBInstance.create(':memory:')).connect();
  connection = {
    query: async (sql: string) => {
      const rows = (await native.runAndReadAll(sql)).getRowObjectsJS() as Array<Record<string, unknown>>;
      return { columns: [], rows, rowCount: rows.length, tooLarge: false };
    },
    close: async () => undefined,
  };
  await native.run("ATTACH ':memory:' AS other");
  await native.run('CREATE MACRO add_tax(amount) AS amount * 1.1');
  await native.run('CREATE MACRO other.main.twice(x) AS x * 2');
});

afterAll(() => {
  native.closeSync();
});

describe('loadSqlCatalog on DuckDB', () => {
  it('lists user macros from every attached database and builtin function metadata', async () => {
    const catalog = await loadSqlCatalog(connection);
    expect(catalog.macros).toEqual(
      expect.arrayContaining([
        { schemaName: 'main', name: 'add_tax' },
        { schemaName: 'main', name: 'twice' },
      ])
    );
    const sum = catalog.functions?.find((fn) => fn.name === 'sum' && fn.schemaName === undefined);
    expect(sum).toMatchObject({ kind: 'aggregate' });
    expect(catalog.functions?.some((fn) => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(fn.name))).toBe(false);
  });
});
