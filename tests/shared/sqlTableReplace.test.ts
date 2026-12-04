import { createRequire } from 'node:module';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildImportStatements, defaultMapping } from '../../src/shared/sqlImportPlan';
import { localCopyColumns, parseLocalCopyOrigin } from '../../src/shared/sqlCopyToLocal';
import {
  copyBatchesIntoTableWithEngine,
  importFileAsTableWithEngine,
  type DuckDbImportEngine,
} from '../../src/renderer/runtime/duckdbImport';

type Blocking = {
  createDuckDB: (bundles: unknown, logger: unknown, runtime: unknown) => Promise<{
    instantiate(): Promise<void>;
    connect(): {
      query(sql: string): {
        toArray(): Array<{ toJSON(): Record<string, unknown> }>;
        schema: { fields: Array<{ name: string; type: unknown }> };
      };
      close(): void;
    };
    registerFileText(name: string, text: string): void;
    dropFile(name: string): void;
  }>;
  ConsoleLogger: new (level: number) => unknown;
  LogLevel: { ERROR: number };
  NODE_RUNTIME: unknown;
};

let duckEngine: DuckDbImportEngine;
let queryRows: (sql: string) => Array<Record<string, unknown>>;
let closeShared: (() => void) | undefined;

beforeAll(async () => {
  const require = createRequire(import.meta.url);
  const entry = require.resolve('@duckdb/duckdb-wasm/dist/duckdb-node-blocking.cjs');
  const dist = path.dirname(entry);
  const duck = require(entry) as Blocking;
  const db = await duck.createDuckDB(
    {
      mvp: { mainModule: path.join(dist, 'duckdb-mvp.wasm'), mainWorker: '' },
      eh: { mainModule: path.join(dist, 'duckdb-eh.wasm'), mainWorker: '' },
    },
    new duck.ConsoleLogger(duck.LogLevel.ERROR),
    duck.NODE_RUNTIME
  );
  await db.instantiate();
  const toRows = (table: ReturnType<ReturnType<typeof db.connect>['query']>) =>
    table
      .toArray()
      .map(
        (row) =>
          JSON.parse(
            JSON.stringify(row.toJSON(), (_k, v) => (typeof v === 'bigint' ? v.toString() : v))
          ) as Record<string, unknown>
      );
  duckEngine = {
    connect: async () => {
      const connection = db.connect();
      return {
        query: async (sql: string) => {
          const result = connection.query(sql);
          const rows = toRows(result);
          const columns = result.schema.fields.map((field) => ({
            name: field.name,
            type: String(field.type),
          }));
          return { columns, rows, rowCount: rows.length, tooLarge: false };
        },
        close: async () => connection.close(),
      };
    },
    registerFile: async (name, bytes) => db.registerFileText(name, new TextDecoder().decode(bytes)),
    dropFile: async (name) => db.dropFile(name),
  };
  const shared = db.connect();
  queryRows = (sql) => toRows(shared.query(sql));
  closeShared = () => shared.close();
});

afterAll(() => {
  closeShared?.();
});

describe('sqlImportPlan replace mode', () => {
  it('wraps DROP + CREATE TABLE AS inside one transaction', () => {
    const target = { mode: 'replace' as const, table: 'orgs_sqlite' };
    const mapping = defaultMapping(['id', 'plan', 'secret'], target);
    mapping[2] = { source: 'secret', target: null };
    expect(
      buildImportStatements({
        format: 'csv',
        file: 'orgs.csv',
        target,
        mapping,
      })
    ).toEqual([
      'BEGIN TRANSACTION',
      'DROP TABLE IF EXISTS "orgs_sqlite"',
      `CREATE TABLE "orgs_sqlite" AS SELECT "id" AS "id", "plan" AS "plan" FROM read_csv('orgs.csv', header = true, delim = ',', auto_detect = true)`,
      'COMMIT',
    ]);
  });
});

describe('DuckDB atomic table replace & rollback', () => {
  it('replaces an existing copied table and rolls back cleanly if a replacement batch fails', async () => {
    const colsV1 = localCopyColumns([
      { name: 'org_id', type: 'BIGINT' },
      { name: 'mrr_usd', type: 'DOUBLE' },
    ]);
    async function* v1Batches() {
      yield [
        { org_id: 1, mrr_usd: 49 },
        { org_id: 2, mrr_usd: 299 },
      ];
    }
    await copyBatchesIntoTableWithEngine(
      async () => duckEngine,
      () => false,
      {
        table: 'orgs_copy_test',
        columns: colsV1,
        sourceNames: ['org_id', 'mrr_usd'],
        batches: v1Batches(),
        origin: { connection: 'app_prod', at: '2026-12-03T10:00:00.000Z' },
      }
    );

    // Failed replace (invalid BIGINT in batch) must roll back and leave v1 intact!
    async function* badBatches() {
      yield [{ org_id: 'not-a-number', mrr_usd: 999 }];
    }
    await expect(
      copyBatchesIntoTableWithEngine(
        async () => duckEngine,
        () => false,
        {
          table: 'orgs_copy_test',
          columns: colsV1,
          sourceNames: ['org_id', 'mrr_usd'],
          batches: badBatches(),
          origin: { connection: 'app_prod', at: '2026-12-03T11:00:00.000Z' },
          replace: true,
        }
      )
    ).rejects.toThrow(/org_id/);

    expect(queryRows('SELECT org_id::VARCHAR AS org_id, mrr_usd FROM orgs_copy_test ORDER BY org_id')).toEqual([
      { org_id: '1', mrr_usd: 49 },
      { org_id: '2', mrr_usd: 299 },
    ]);
    const [keptComment] = queryRows(
      "SELECT comment FROM duckdb_tables() WHERE table_name = 'orgs_copy_test'"
    );
    expect(parseLocalCopyOrigin(keptComment?.comment)).toEqual({
      connection: 'app_prod',
      at: '2026-12-03T10:00:00.000Z',
    });

    // Valid replace updates rows, schema, and origin comment atomically.
    const colsV2 = localCopyColumns([
      { name: 'org_id', type: 'BIGINT' },
      { name: 'mrr_usd', type: 'DOUBLE' },
      { name: 'plan', type: 'TEXT' },
    ]);
    async function* v2Batches() {
      yield [{ org_id: 1, mrr_usd: 1200, plan: 'enterprise' }];
    }
    const replaced = await copyBatchesIntoTableWithEngine(
      async () => duckEngine,
      () => false,
      {
        table: 'orgs_copy_test',
        columns: colsV2,
        sourceNames: ['org_id', 'mrr_usd', 'plan'],
        batches: v2Batches(),
        origin: { connection: 'app_prod', at: '2026-12-03T12:00:00.000Z' },
        replace: true,
      }
    );
    expect(replaced.rowCount).toBe(1);
    expect(queryRows('SELECT org_id::VARCHAR AS org_id, mrr_usd, plan FROM orgs_copy_test')).toEqual([
      { org_id: '1', mrr_usd: 1200, plan: 'enterprise' },
    ]);

    // File import in replace mode also overwrites atomically.
    const csvBytes = new TextEncoder().encode('org_id,plan\n10,pro\n20,team\n');
    const imported = await importFileAsTableWithEngine(
      async () => duckEngine,
      () => false,
      {
        fileName: 'orgs.csv',
        tableName: 'orgs_copy_test',
        format: 'csv',
        bytes: csvBytes,
        target: { mode: 'replace', table: 'orgs_copy_test' },
      }
    );
    expect(imported).toEqual({ table: 'orgs_copy_test', rowCount: 2 });
    expect(queryRows('SELECT org_id::VARCHAR AS org_id, plan FROM orgs_copy_test ORDER BY org_id')).toEqual([
      { org_id: '10', plan: 'pro' },
      { org_id: '20', plan: 'team' },
    ]);

    // Failed file import in replace mode rolls back and preserves the existing table.
    const corruptJson = new TextEncoder().encode('{not-valid-json');
    await expect(
      importFileAsTableWithEngine(
        async () => duckEngine,
        () => false,
        {
          fileName: 'broken.json',
          tableName: 'orgs_copy_test',
          format: 'json',
          bytes: corruptJson,
          target: { mode: 'replace', table: 'orgs_copy_test' },
          mapping: [{ source: 'org_id', target: 'org_id' }],
        }
      )
    ).rejects.toThrow();

    expect(queryRows('SELECT org_id::VARCHAR AS org_id, plan FROM orgs_copy_test ORDER BY org_id')).toEqual([
      { org_id: '10', plan: 'pro' },
      { org_id: '20', plan: 'team' },
    ]);
  });
});
