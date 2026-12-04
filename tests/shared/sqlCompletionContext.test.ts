import { describe, expect, it } from 'vitest';
import {
  analyzeSqlStatementScope,
  extractDotQualifier,
  formatFunctionDetail,
  formatFunctionHoverMarkdown,
  scanSqlMask,
  type SqlCompletionTable,
} from '../../src/shared/sqlCompletionContext';

const CATALOG: ReadonlyArray<SqlCompletionTable> = [
  {
    name: 'events',
    sqlName: 'events',
    rowCount: 250_000,
    columns: [
      { name: 'event_id', type: 'BIGINT' },
      { name: 'country', type: 'VARCHAR' },
      { name: 'gross_amount', type: 'DECIMAL(22,2)' },
      { name: 'discount_amount', type: 'DECIMAL(21,1)' },
    ],
  },
  {
    name: 'marketing_campaigns',
    sqlName: 'marketing_campaigns',
    columns: [
      { name: 'campaign_id', type: 'BIGINT' },
      { name: 'channel', type: 'VARCHAR' },
    ],
  },
  {
    name: 'lingua_ledger.runs',
    sqlName: 'runs',
    schemaName: 'lingua_ledger',
    columns: [{ name: 'run_id', type: 'UUID' }],
  },
];

describe('sqlCompletionContext', () => {
  it('masks comments and single-quoted strings while preserving character offsets and quoted identifiers', () => {
    const sql = `SELECT 'from events e' AS s, "a--b" FROM events -- comment e.`;
    const insideString = scanSqlMask(sql, sql.indexOf('events e'));
    expect(insideString.insideLiteralOrComment).toBe(true);
    expect(insideString.masked.length).toBe(sql.length);
    expect(insideString.masked).toContain('"a--b"');

    const outside = scanSqlMask(sql, sql.indexOf('FROM events') + 5);
    expect(outside.insideLiteralOrComment).toBe(false);

    const insideComment = scanSqlMask(sql, sql.length - 1);
    expect(insideComment.insideLiteralOrComment).toBe(true);
  });

  it('keeps offsets aligned after astral characters in literals and comments', () => {
    expect(scanSqlMask(`'😀' x`, 0).masked).toBe('     x');
    const sql = `SELECT '😀😀😀' AS s, (SELECT * FROM marketing_campaigns m WHERE m.) FROM events e`;
    const { scope } = analyzeSqlStatementScope(sql, sql.indexOf('m.)') + 2, CATALOG);
    expect(scope.relationsByAlias.get('m')).toMatchObject({ kind: 'table' });
  });

  it('resolves FROM and JOIN table aliases without treating SQL clauses as aliases', () => {
    const sql =
      'SELECT e. FROM events e LEFT JOIN marketing_campaigns AS mc ON mc.campaign_id = e.event_id WHERE e.country IS NOT NULL';
    const { scope, insideLiteralOrComment } = analyzeSqlStatementScope(
      sql,
      sql.indexOf('e.') + 2,
      CATALOG
    );
    expect(insideLiteralOrComment).toBe(false);
    expect(scope.relationsByAlias.get('e')).toEqual({ kind: 'table', table: CATALOG[0] });
    expect(scope.relationsByAlias.get('mc')).toEqual({ kind: 'table', table: CATALOG[1] });
    expect(scope.relationsByAlias.has('where')).toBe(false);
    expect(scope.relationsByAlias.has('left')).toBe(false);
    expect(scope.referencedTableKeys.has('events')).toBe(true);
    expect(scope.referencedTableKeys.has('marketing_campaigns')).toBe(true);
  });

  it('isolates sibling CTE aliases and infers projected CTE columns', () => {
    const sql = [
      'WITH clean_events AS (',
      '  SELECT t.event_id, t.gross_amount - t.discount_amount AS net_amount FROM events t',
      '),',
      'campaign_rows AS (',
      '  SELECT t.campaign_id FROM marketing_campaigns t',
      ')',
      'SELECT ce. FROM clean_events ce',
    ].join('\n');

    const firstCteOffset = sql.indexOf('t.event_id') + 2;
    const firstScope = analyzeSqlStatementScope(sql, firstCteOffset, CATALOG).scope;
    expect(firstScope.relationsByAlias.get('t')).toEqual({ kind: 'table', table: CATALOG[0] });

    const secondCteOffset = sql.indexOf('t.campaign_id') + 2;
    const secondScope = analyzeSqlStatementScope(sql, secondCteOffset, CATALOG).scope;
    expect(secondScope.relationsByAlias.get('t')).toEqual({ kind: 'table', table: CATALOG[1] });

    const outerOffset = sql.indexOf('ce.') + 3;
    const outerScope = analyzeSqlStatementScope(sql, outerOffset, CATALOG).scope;
    const ceRelation = outerScope.relationsByAlias.get('ce');
    expect(ceRelation?.kind).toBe('cte');
    if (ceRelation?.kind === 'cte') {
      expect(ceRelation.cte.columns).toEqual([
        { name: 'event_id', type: 'BIGINT' },
        { name: 'net_amount', type: 'EXPR' },
      ]);
    }
  });

  it('extracts identifier and schema qualifiers before a dot and rejects numeric decimals', () => {
    expect(extractDotQualifier('SELECT e.')).toBe('e');
    expect(extractDotQualifier('WHERE "events".')).toBe('"events"');
    expect(extractDotQualifier('FROM lingua_ledger.runs.')).toBe('lingua_ledger.runs');
    expect(extractDotQualifier('SELECT 1250.')).toBeNull();
    expect(extractDotQualifier('WHERE ratio > 0.')).toBeNull();
    expect(extractDotQualifier('SELECT e')).toBeNull();
  });

  it('formats DuckDB function detail and hover markdown concisely across long parameter lists', () => {
    const agg = {
      name: 'approx_quantile',
      kind: 'aggregate' as const,
      params: 'x, pos',
      returnType: 'DECIMAL',
      description: 'Computes the approximate quantile using T-Digest.',
      overloads: 24,
    };
    expect(formatFunctionDetail(agg)).toBe('(x, pos) → DECIMAL · aggregate');
    expect(formatFunctionHoverMarkdown(agg)).toContain('**`approx_quantile(x, pos)`** → `DECIMAL`');
    expect(formatFunctionHoverMarkdown(agg)).toContain('aggregate · 24 overloads');
    expect(formatFunctionHoverMarkdown(agg)).toContain('T-Digest');

    const tableFn = {
      name: 'read_parquet',
      kind: 'table' as const,
      params: 'file_name, binary_as_string, filename, file_row_number, hive_partitioning, union_by_name',
    };
    expect(formatFunctionDetail(tableFn)).toBe(
      '(file_name, binary_as_string, filename, …) · table'
    );
  });
});
