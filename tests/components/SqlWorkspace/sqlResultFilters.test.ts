import { describe, expect, it } from 'vitest';
import {
  applyConditions,
  buildColumnDisplayLabels,
  buildGridSql,
  fixedRowWindow,
  hasActiveGridTransforms,
  visibleColumns,
  type SqlFilterCondition,
} from '../../../src/renderer/components/SqlWorkspace/sqlResultFilters';

const columns = [
  { name: 'id', type: 'Int64' },
  { name: 'city', type: 'Utf8' },
  { name: 'total', type: 'Float64' },
];
const rows = [
  { id: '1', city: 'Medellin', total: 3410 },
  { id: '2', city: 'Cali', total: 88 },
  { id: '3', city: 'Medellin', total: 77.9 },
  { id: '4', city: null, total: 230 },
];
const cond = (column: string, op: SqlFilterCondition['op'], value = ''): SqlFilterCondition => ({
  id: `${column}${op}${value}`,
  column,
  op,
  value,
});

describe('applyConditions', () => {
  it('ANDs conditions and compares numeric columns as numbers', () => {
    const out = applyConditions(rows, [cond('city', '=', 'Medellin'), cond('total', '>', '100')], columns);
    expect(out.map((row) => row.id)).toEqual(['1']);
    // BIGINT arrives as a string but still compares numerically.
    expect(applyConditions(rows, [cond('id', '>=', '3')], columns).map((row) => row.id)).toEqual(['3', '4']);
  });

  it('handles null tests, exclusions and contains', () => {
    expect(applyConditions(rows, [cond('city', 'is-null')], columns).map((row) => row.id)).toEqual(['4']);
    expect(applyConditions(rows, [cond('city', '!=', 'Medellin')], columns).map((row) => row.id)).toEqual(['2']);
    expect(applyConditions(rows, [cond('city', 'contains', 'MED')], columns)).toHaveLength(2);
  });

  it('ignores conditions on a column the result no longer has', () => {
    expect(applyConditions(rows, [cond('gone', '=', 'x')], columns)).toHaveLength(4);
  });
});

describe('visibleColumns', () => {
  it('follows the layout order, appends new columns and drops hidden ones', () => {
    expect(visibleColumns(columns, { order: ['total', 'id'], hidden: ['id'] }).map((c) => c.name)).toEqual(['total', 'city']);
  });
});

describe('buildGridSql', () => {
  const layout = { order: [], hidden: [] };

  it('returns null when the grid adds nothing', () => {
    expect(buildGridSql('SELECT * FROM t', [], { column: null, direction: 'asc' }, columns, layout)).toBeNull();
  });

  it('wraps the query with filters, sort and the shown columns', () => {
    const sql = buildGridSql(
      'SELECT * FROM orders;',
      [cond('city', '=', "O'Hare"), cond('total', '>', '100'), cond('city', 'contains', '50%')],
      { column: 'total', direction: 'desc' },
      columns,
      { order: [], hidden: ['id'] }
    );
    expect(sql).toBe(
      [
        'SELECT "city", "total"',
        'FROM (',
        'SELECT * FROM orders',
        ') AS result',
        `WHERE "city" = 'O''Hare'`,
        '  AND "total" > 100',
        `  AND CAST("city" AS VARCHAR) ILIKE '%50\\%%' ESCAPE '\\'`,
        'ORDER BY "total" DESC',
      ].join('\n')
    );
  });

  it('keeps MySQL and ClickHouse backslash-escaped quotes intact when building grid SQL', () => {
    const sql = buildGridSql(
      "SELECT 'can\\'t; x' AS city FROM t;",
      [cond('city', '=', 'x')],
      { column: null, direction: 'asc' },
      columns,
      layout,
      'mysql'
    );
    expect(sql).toContain("SELECT 'can\\'t; x' AS city FROM t");
  });
});

describe('buildGridSql with large integers', () => {
  it('writes a numeric value as typed, so a BIGINT past 2^53 keeps every digit', () => {
    const sql = buildGridSql('SELECT * FROM t', [cond('id', '=', ' 9007199254740993 ')], { column: null, direction: 'asc' }, columns, {
      order: [],
      hidden: [],
    });
    expect(sql).toContain('WHERE "id" = 9007199254740993');
    expect(buildGridSql('SELECT * FROM t', [cond('id', '>', 'x')], { column: null, direction: 'asc' }, columns, { order: [], hidden: [] })).toContain(
      `"id" > 'x'`
    );
  });
});

describe('buildGridSql with comments', () => {
  it('drops a comment after the semicolon so it cannot swallow the closing parenthesis', () => {
    const sql = buildGridSql('SELECT * FROM orders -- recent\n; -- trailing', [], { column: 'total', direction: 'asc' }, columns, {
      order: [],
      hidden: [],
    });
    expect(sql).toBe('SELECT *\nFROM (\nSELECT * FROM orders -- recent\n) AS result\nORDER BY "total" ASC');
  });
});

describe('fixedRowWindow', () => {
  it('mounts the visible rows plus overscan and pads the rest', () => {
    expect(fixedRowWindow({ count: 100_000, rowHeight: 26, scrollTop: 26 * 500, viewportHeight: 260, overscan: 5 })).toEqual({
      start: 495,
      end: 515,
      top: 495 * 26,
      bottom: (100_000 - 1 - 515) * 26,
    });
  });

  it('handles an empty list and an unmeasured viewport', () => {
    expect(fixedRowWindow({ count: 0, rowHeight: 26, scrollTop: 0, viewportHeight: 0, overscan: 5 }).end).toBe(-1);
    expect(fixedRowWindow({ count: 1_000, rowHeight: 26, scrollTop: 0, viewportHeight: 0, overscan: 5 }).end).toBe(45);
  });
});

describe('repeated column names in filters, layout, and buildGridSql', () => {
  const dupColumns = [
    { name: 'id', type: 'INTEGER' },
    { name: 'id', type: 'INTEGER', key: 'id_2' },
    { name: 'id_1', type: 'INTEGER' },
  ];
  const dupRows = [
    { id: 10, id_2: 99, id_1: 1 },
    { id: 11, id_2: 100, id_1: 2 },
  ];

  it('preserves repeated columns in visibleColumns and allows hiding or reordering one independently', () => {
    expect(visibleColumns(dupColumns, { order: [], hidden: [] })).toEqual(dupColumns);
    expect(visibleColumns(dupColumns, { order: ['id_2', 'id', 'id_1'], hidden: [] }).map((c) => c.key ?? c.name)).toEqual([
      'id_2',
      'id',
      'id_1',
    ]);
    expect(visibleColumns(dupColumns, { order: [], hidden: ['id'] }).map((c) => c.key ?? c.name)).toEqual([
      'id_2',
      'id_1',
    ]);
  });

  it('filters on a targeted repeated column key independently', () => {
    const filtered = applyConditions(
      dupRows,
      [{ id: 'c1', column: 'id_2', op: '=', value: '100' }],
      dupColumns
    );
    expect(filtered).toEqual([dupRows[1]]);
  });

  it('returns null from buildGridSql when names repeat and reports active transforms accurately', () => {
    expect(
      buildGridSql(
        'SELECT 10 AS id, 99 AS id, 1 AS id_1',
        [{ id: 'c1', column: 'id_2', op: '=', value: '99' }],
        { column: 'id_2', direction: 'desc' },
        dupColumns,
        { order: [], hidden: [] }
      )
    ).toBeNull();

    // Identity layout.order and stale conditions are not active transforms.
    expect(
      hasActiveGridTransforms(
        [{ id: 'stale', column: 'missing', op: '=', value: '1' }],
        { column: 'missing', direction: 'asc' },
        dupColumns,
        { order: ['id', 'id_2', 'id_1'], hidden: [] }
      )
    ).toBe(false);
    expect(
      hasActiveGridTransforms(
        [{ id: 'c1', column: 'id_2', op: '=', value: '99' }],
        { column: null, direction: 'asc' },
        dupColumns,
        { order: [], hidden: [] }
      )
    ).toBe(true);
    expect(
      hasActiveGridTransforms(
        [],
        { column: 'id_2', direction: 'asc' },
        dupColumns,
        { order: [], hidden: [] }
      )
    ).toBe(true);
    expect(
      hasActiveGridTransforms(
        [],
        { column: null, direction: 'asc' },
        dupColumns,
        { order: ['id_2', 'id', 'id_1'], hidden: [] }
      )
    ).toBe(true);
  });

  it('builds 1-based positional display labels only for repeated names', () => {
    const labels = buildColumnDisplayLabels(dupColumns, new Set(['id']));
    expect(labels.get('id')).toBe('id (#1)');
    expect(labels.get('id_2')).toBe('id (#2)');
    expect(labels.get('id_1')).toBe('id_1');
  });
});
