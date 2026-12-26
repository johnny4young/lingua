import { describe, expect, it, vi } from 'vitest';
import { introspectClickHouse } from '../../../src/main/sqlHost/clickhouseCatalog';
import { introspectMysql } from '../../../src/main/sqlHost/mysqlCatalog';
import { introspectSqlServer } from '../../../src/main/sqlHost/sqlserverCatalog';
import { MAX_INTROSPECT_COLUMNS, MAX_INTROSPECT_OBJECTS } from '../../../src/shared/sqlDb';
import type { CatalogQuery } from '../../../src/shared/sqlCatalog/postgres';

describe('SQL host catalog introspectors (offline deterministic)', () => {
  describe('ClickHouse catalog', () => {
    it('flags schema and column truncation at configured limits', async () => {
      const schemaRows = Array.from({ length: MAX_INTROSPECT_OBJECTS + 1 }, (_, i) => ({
        name: `db_${i}`,
        objects: i,
      }));
      const columnRows = Array.from({ length: MAX_INTROSPECT_COLUMNS + 1 }, (_, i) => ({
        tbl: 'events',
        name: `c_${i}`,
        type: 'String',
      }));
      const query: CatalogQuery = vi.fn(async sql =>
        sql.includes('system.databases') ? schemaRows : columnRows
      );

      const schemas = await introspectClickHouse(query, { level: 'schemas' });
      expect(schemas.schemas).toHaveLength(MAX_INTROSPECT_OBJECTS);
      expect(schemas.truncated).toBe(true);

      const columns = await introspectClickHouse(query, { level: 'columns', schema: 'analytics' });
      expect(columns.columns).toHaveLength(MAX_INTROSPECT_COLUMNS);
      expect(columns.truncated).toBe(true);
    });

    it('detects Nullable types, parses primary key, and degrades gracefully when skipping indices fail', async () => {
      const query: CatalogQuery = vi.fn(async sql => {
        if (sql.includes('system.tables')) {
          return [
            {
              engine: 'MergeTree',
              total_rows: '42',
              total_bytes: '1024',
              primary_key: 'tenant_id, id',
              create_table_query: 'CREATE TABLE analytics.events (...) ENGINE = MergeTree',
            },
          ];
        }
        if (sql.includes('system.columns')) {
          return [
            { name: 'tenant_id', type: 'UInt64', default_kind: '', default_expression: '', is_in_primary_key: 1 },
            { name: 'note', type: 'Nullable(String)', default_kind: 'DEFAULT', default_expression: "''", is_in_primary_key: 0 },
          ];
        }
        throw new Error('system.data_skipping_indices not readable');
      });

      const result = await introspectClickHouse(query, {
        level: 'detail',
        schema: 'analytics',
        name: 'events',
        kind: 'table',
      });

      expect(result.detail).toMatchObject({
        rowEstimate: 42,
        sizeBytes: 1024,
        columns: [
          { name: 'tenant_id', nullable: false, primaryKey: true },
          { name: 'note', nullable: true, default: "DEFAULT ''" },
        ],
        indexes: [{ name: 'PRIMARY KEY', columns: ['tenant_id', 'id'], unique: false, primary: true }],
      });
    });
  });

  describe('MySQL catalog', () => {
    it('escapes backticks in SHOW CREATE, maps foreign keys/indexes, and marks non-transactional tables', async () => {
      const executedSql: string[] = [];
      const query: CatalogQuery = vi.fn(async sql => {
        executedSql.push(sql);
        if (sql.startsWith('SHOW CREATE TABLE')) {
          return [{ 'Create Table': 'CREATE TABLE `weird``tbl` (`id` int PRIMARY KEY)' }];
        }
        if (sql.includes('information_schema.COLUMNS')) {
          return [
            { name: 'id', type: 'int', nullable: 'NO', dflt: null, col_key: 'PRI' },
            { name: 'user_id', type: 'int', nullable: 'YES', dflt: '0', col_key: 'MUL' },
          ];
        }
        if (sql.includes('KEY_COLUMN_USAGE')) {
          return [{ col: 'user_id', ref_schema: 'app', ref_table: 'users', ref_column: 'id' }];
        }
        if (sql.includes('STATISTICS')) {
          return [
            { name: 'PRIMARY', col: 'id', non_unique: 0 },
            { name: 'idx_user', col: 'user_id', non_unique: 1 },
          ];
        }
        return [{ est_rows: 10, size: 4096, transactions: 'NO' }];
      });

      const result = await introspectMysql(query, {
        level: 'detail',
        schema: 'my`db',
        name: 'weird`tbl',
        kind: 'table',
      });

      expect(executedSql[0]).toBe('SHOW CREATE TABLE `my``db`.`weird``tbl`');
      expect(result.detail).toMatchObject({
        transactional: false,
        rowEstimate: 10,
        sizeBytes: 4096,
        columns: [
          { name: 'id', nullable: false, primaryKey: true },
          {
            name: 'user_id',
            nullable: true,
            default: '0',
            references: { schema: 'app', table: 'users', column: 'id' },
          },
        ],
        indexes: [
          { name: 'PRIMARY', columns: ['id'], unique: true, primary: true },
          { name: 'idx_user', columns: ['user_id'], unique: false, primary: false },
        ],
      });
    });

    it('keeps routine detail when SHOW CREATE fails for insufficient privileges', async () => {
      const query: CatalogQuery = vi.fn(async () => {
        throw new Error('access denied');
      });
      const result = await introspectMysql(query, {
        level: 'detail',
        schema: 'app',
        name: 'calc',
        kind: 'procedure',
      });
      expect(result.detail).toEqual({
        kind: 'procedure',
        schema: 'app',
        name: 'calc',
        columns: [],
        indexes: [],
      });
    });
  });

  describe('SQL Server catalog', () => {
    it('synthesizes T-SQL table DDL with bracket escaping, max lengths, decimal precision, and PK constraint', async () => {
      const query: CatalogQuery = vi.fn(async sql => {
        if (sql.includes('INFORMATION_SCHEMA.COLUMNS')) {
          return [
            { name: 'id', type: 'int', len: null, prec: 10, scale: 0, nullable: 'NO', dflt: null },
            { name: 'bio', type: 'nvarchar', len: -1, prec: null, scale: null, nullable: 'YES', dflt: null },
            { name: 'amount', type: 'decimal', len: null, prec: 12, scale: 2, nullable: 'NO', dflt: '(0)' },
          ];
        }
        if (sql.includes('sys.foreign_key_columns')) return [];
        if (sql.includes('sys.indexes')) {
          return [{ name: 'PK_orders', col: 'id', is_unique: 1, is_primary: 1 }];
        }
        return [{ est_rows: 5, size: 16384 }];
      });

      const result = await introspectSqlServer(query, {
        level: 'detail',
        schema: 'dbo',
        name: 'ord]ers',
        kind: 'table',
      });

      expect(result.detail?.columns.map(c => [c.name, c.type, c.primaryKey ?? false])).toEqual([
        ['id', 'int', true],
        ['bio', 'nvarchar(max)', false],
        ['amount', 'decimal(12,2)', false],
      ]);
      expect(result.detail?.ddl).toContain('CREATE TABLE [dbo].[ord]]ers]');
      expect(result.detail?.ddl).toContain('[amount] decimal(12,2) NOT NULL DEFAULT (0)');
      expect(result.detail?.ddl).toContain('CONSTRAINT [PK_orders] PRIMARY KEY ([id])');
    });

    it('formats sequence DDL from sys.sequences', async () => {
      const query: CatalogQuery = vi.fn(async () => [{ type: 'bigint', start: '100', step: '5' }]);
      const result = await introspectSqlServer(query, {
        level: 'detail',
        schema: 'dbo',
        name: 'invoice_seq',
        kind: 'sequence',
      });
      expect(result.detail?.ddl).toBe(
        'CREATE SEQUENCE [dbo].[invoice_seq] AS bigint START WITH 100 INCREMENT BY 5;'
      );
    });
  });
});
