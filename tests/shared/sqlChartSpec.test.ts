import { describe, expect, it } from 'vitest';
import pkg from '../../package.json';
import { assignColumnKeys } from '../../src/shared/sqlWorkspace';
import {
  buildSqlVegaLiteSpec,
  inferDefaultSqlChartConfig,
  sqlChartInputFromRichTable,
  toFiniteChartNumber,
} from '../../src/shared/sqlChartSpec';

describe('sqlChartSpec', () => {
  it('declares the Vega-Lite major the app bundles', () => {
    const spec = buildSqlVegaLiteSpec([{ name: 'k', type: 'VARCHAR' }, { name: 'v', type: 'INTEGER' }], [{ k: 'a', v: 1 }], {
      mark: 'bar',
      xColumn: 'k',
      yColumn: 'v',
      aggregate: 'none',
    })!.spec;
    const major = pkg.devDependencies['vega-lite'].match(/\d+/u)?.[0];
    expect(spec['$schema']).toBe(`https://vega.github.io/schema/vega-lite/v${major}.json`);
  });

  it('coerces numbers, BigInts, and DECIMAL strings while rejecting NaN, Infinity, booleans, and blanks', () => {
    expect(toFiniteChartNumber(42)).toBe(42);
    expect(toFiniteChartNumber(120n)).toBe(120);
    expect(toFiniteChartNumber('28770.90')).toBe(28770.9);
    expect(toFiniteChartNumber('-1.5e2')).toBe(-150);
    expect(toFiniteChartNumber(Number.NaN)).toBeNull();
    expect(toFiniteChartNumber(Number.POSITIVE_INFINITY)).toBeNull();
    expect(toFiniteChartNumber('')).toBeNull();
    expect(toFiniteChartNumber(true)).toBeNull();
    expect(toFiniteChartNumber(null)).toBeNull();
  });

  it('infers bar (none vs sum), line (temporal), scatter (numeric-only), and count fallback', () => {
    // Unique grouped categories -> bar + none
    expect(
      inferDefaultSqlChartConfig(
        [
          { name: 'country', type: 'VARCHAR' },
          { name: 'revenue', type: 'DECIMAL(12,2)' },
        ],
        [
          { country: 'US', revenue: '430.50' },
          { country: 'CO', revenue: '210.00' },
        ]
      )
    ).toEqual({ mark: 'bar', xColumn: 'country', yColumn: 'revenue', aggregate: 'none' });

    // Duplicate categories -> bar + sum
    expect(
      inferDefaultSqlChartConfig(
        [
          { name: 'country', type: 'VARCHAR' },
          { name: 'revenue', type: 'DOUBLE' },
        ],
        [
          { country: 'CO', revenue: 100 },
          { country: 'CO', revenue: 50 },
        ]
      )
    ).toEqual({ mark: 'bar', xColumn: 'country', yColumn: 'revenue', aggregate: 'sum' });

    // Temporal X + numeric Y -> line
    expect(
      inferDefaultSqlChartConfig(
        [
          { name: 'day', type: 'DATE' },
          { name: 'signups', type: 'BIGINT' },
        ],
        [
          { day: '2026-11-01', signups: '12' },
          { day: '2026-11-02', signups: '19' },
        ]
      )
    ).toEqual({ mark: 'line', xColumn: 'day', yColumn: 'signups', aggregate: 'none' });

    // Numeric-only -> scatter ('point')
    expect(
      inferDefaultSqlChartConfig(
        [
          { name: 'latency_ms', type: 'DOUBLE' },
          { name: 'payload_kb', type: 'DOUBLE' },
        ],
        [
          { latency_ms: 12, payload_kb: 4 },
          { latency_ms: 35, payload_kb: 18 },
        ]
      )
    ).toEqual({ mark: 'point', xColumn: 'latency_ms', yColumn: 'payload_kb', aggregate: 'none' });

    // Text-only -> bar + count
    expect(
      inferDefaultSqlChartConfig(
        [
          { name: 'country', type: 'VARCHAR' },
          { name: 'channel', type: 'VARCHAR' },
        ],
        [
          { country: 'CO', channel: 'email' },
          { country: 'MX', channel: 'video' },
        ]
      )
    ).toEqual({ mark: 'bar', xColumn: 'country', yColumn: null, aggregate: 'count' });
  });

  it('aggregates, filters non-finite numbers, and caps bar categories at 40', () => {
    const columns = [
      { name: 'cat', type: 'VARCHAR' },
      { name: 'val', type: 'DOUBLE' },
    ];
    const rows = Array.from({ length: 55 }, (_, i) => ({
      cat: `c_${i}`,
      val: i === 0 ? Number.POSITIVE_INFINITY : 100 - i,
    }));

    const built = buildSqlVegaLiteSpec(columns, rows, {
      mark: 'bar',
      xColumn: 'cat',
      yColumn: 'val',
      aggregate: 'sum',
    });
    expect(built).not.toBeNull();
    expect(built!.pointCount).toBe(40);
    expect(built!.cappedCategories).toBe(true);
    expect(JSON.stringify(built!.spec)).not.toContain('Infinity');
  });

  it('converts Notebook RichOutputTable ScopeValue cells including quoted strings, BigInt, and non-finite numbers', () => {
    const converted = sqlChartInputFromRichTable({
      kind: 'table',
      columns: ['country', 'n'],
      rows: [
        [
          { kind: 'primitive', type: 'string', repr: '"CO"' },
          { kind: 'primitive', type: 'bigint', repr: '31250n' },
        ],
        [
          { kind: 'primitive', type: 'string', repr: '"MX"' },
          { kind: 'primitive', type: 'number', repr: 'Infinity' },
        ],
      ],
    });
    expect(converted.rows).toEqual([
      { country: 'CO', n: 31250 },
      { country: 'MX', n: null },
    ]);
    const config = inferDefaultSqlChartConfig(converted.columns, converted.rows);
    expect(config).toEqual({ mark: 'bar', xColumn: 'country', yColumn: 'n', aggregate: 'none' });
  });

  it('handles BigInt nested in struct X values, Date instances, small floats, and descending temporal line order', () => {
    const columns = [
      { name: 'day', type: '' },
      { name: 'rate', type: 'DOUBLE' },
      { name: 'meta', type: 'STRUCT' },
    ];
    const d1 = new Date('2026-11-01T00:00:00.000Z');
    const d2 = new Date('2026-11-03T00:00:00.000Z');
    const d3 = new Date('2026-11-02T00:00:00.000Z');

    // Date instances infer temporal line chart even when column.type is blank
    const inferred = inferDefaultSqlChartConfig(columns, [
      { day: d2, rate: 0.000012, meta: { id: 99n } },
      { day: d1, rate: 0.000024, meta: { id: 100n } },
      { day: d3, rate: 0.000018, meta: { id: 101n } },
    ]);
    expect(inferred).toEqual({ mark: 'line', xColumn: 'day', yColumn: 'rate', aggregate: 'none' });

    // Temporal line with aggregate: 'none' sorts chronologically even when rows arrive DESC
    const lineSpec = buildSqlVegaLiteSpec(
      columns,
      [
        { day: d2, rate: 0.000012, meta: { id: 99n } },
        { day: d1, rate: 0.000024, meta: { id: 100n } },
        { day: d3, rate: 0.000018, meta: { id: 101n } },
      ],
      inferred!
    );
    const lineValues = (lineSpec!.spec.data as { values: Array<{ x: string; y: number }> }).values;
    expect(lineValues.map((v) => v.x)).toEqual([
      '2026-11-01T00:00:00.000Z',
      '2026-11-02T00:00:00.000Z',
      '2026-11-03T00:00:00.000Z',
    ]);

    // Small floats survive sum/avg without collapsing to 0, and BigInt-bearing object X serializes safely
    const structSpec = buildSqlVegaLiteSpec(
      columns,
      [
        { day: d1, rate: 0.000012, meta: { id: 99n } },
        { day: d2, rate: 0.000012, meta: { id: 99n } },
      ],
      { mark: 'bar', xColumn: 'meta', yColumn: 'rate', aggregate: 'avg' }
    );
    const structValues = (structSpec!.spec.data as { values: Array<{ x: string; y: number }> }).values;
    expect(structValues).toEqual([{ x: '{"id":"99"}', y: 0.000012 }]);
  });

  it('charts repeated column names by columnKey and preserves distinct values in sqlChartInputFromRichTable', () => {
    const rich = sqlChartInputFromRichTable({
      kind: 'table',
      columns: ['id', 'id', 'label'],
      rows: [
        [
          { kind: 'primitive', type: 'number', repr: '10' },
          { kind: 'primitive', type: 'number', repr: '99' },
          { kind: 'primitive', type: 'string', repr: '"Ada"' },
        ],
        [
          { kind: 'primitive', type: 'number', repr: '11' },
          { kind: 'primitive', type: 'number', repr: '100' },
          { kind: 'primitive', type: 'string', repr: '"Grace"' },
        ],
      ],
    });
    expect(rich.columns).toEqual([
      { name: 'id', type: '' },
      { name: 'id', type: '', key: 'id_1' },
      { name: 'label', type: '' },
    ]);
    expect(rich.rows).toEqual([
      { id: 10, id_1: 99, label: 'Ada' },
      { id: 11, id_1: 100, label: 'Grace' },
    ]);

    const inferred = inferDefaultSqlChartConfig(rich.columns, rich.rows);
    expect(inferred).toEqual({
      mark: 'bar',
      xColumn: 'label',
      yColumn: 'id',
      aggregate: 'none',
    });

    const built = buildSqlVegaLiteSpec(rich.columns, rich.rows, {
      mark: 'bar',
      xColumn: 'label',
      yColumn: 'id_1',
      aggregate: 'none',
    });
    expect(built).not.toBeNull();
    expect((built!.spec.data as { values: Array<{ x: string; y: number }> }).values).toEqual([
      { x: 'Ada', y: 99 },
      { x: 'Grace', y: 100 },
    ]);
    expect((built!.spec.encoding as { y: { title: string } }).y.title).toBe('id');
  });

  it('infers and builds a Vega-Lite spec when the selected numeric column key is empty string', () => {
    const cols = assignColumnKeys([
      { name: 'cat', type: 'VARCHAR' },
      { name: '', type: 'INTEGER' },
      { name: '', type: 'INTEGER' },
    ]);
    const rows = [
      { cat: 'A', '': 10, _1: 20 },
      { cat: 'B', '': 30, _1: 40 },
    ];
    const config = inferDefaultSqlChartConfig(cols, rows);
    expect(config).toEqual({
      mark: 'bar',
      xColumn: 'cat',
      yColumn: '',
      aggregate: 'none',
    });
    const built = buildSqlVegaLiteSpec(cols, rows, config!);
    expect(built).not.toBeNull();
    expect((built!.spec.data as { values: Array<{ x: string; y: number }> }).values).toEqual([
      { x: 'A', y: 10 },
      { x: 'B', y: 30 },
    ]);
  });

  it('does not leak Object.prototype properties on sparse rows', () => {
    const cols = [
      { name: '__proto__', type: 'VARCHAR' },
      { name: 'toString', type: 'VARCHAR' },
      { name: 'n', type: 'INTEGER' },
    ];
    const rows: Array<Record<string, unknown>> = [{ n: 5 }];
    const built = buildSqlVegaLiteSpec(cols, rows, {
      mark: 'bar',
      xColumn: 'toString',
      yColumn: 'n',
      aggregate: 'none',
    });
    expect(built).not.toBeNull();
    expect((built!.spec.data as { values: Array<{ x: string; y: number }> }).values).toEqual([
      { x: '(null)', y: 5 },
    ]);
  });
});
