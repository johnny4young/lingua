/**
 * SQL workspace USABILITY upgrade — pure grid helper tests.
 *
 * Covers the in-memory sort (asc/desc/off toggle + type-aware
 * ordering + stability) and the result filter (substring match across
 * cells, what-you-see stringification).
 */

import { describe, expect, it } from 'vitest';
import {
  filterRows,
  nextSortState,
  sortRows,
  type SqlSortState,
} from '../../../src/renderer/components/SqlWorkspace/sqlResultGrid';

const UNSORTED: SqlSortState = { column: null, direction: 'asc' };

describe('nextSortState', () => {
  it('first click on a column sorts ascending', () => {
    expect(nextSortState(UNSORTED, 'a')).toEqual({
      column: 'a',
      direction: 'asc',
    });
  });

  it('second click on the same column flips to descending', () => {
    expect(nextSortState({ column: 'a', direction: 'asc' }, 'a')).toEqual({
      column: 'a',
      direction: 'desc',
    });
  });

  it('third click on the same column clears the sort', () => {
    expect(nextSortState({ column: 'a', direction: 'desc' }, 'a')).toEqual({
      column: null,
      direction: 'asc',
    });
  });

  it('clicking a different column resets to ascending on the new column', () => {
    expect(nextSortState({ column: 'a', direction: 'desc' }, 'b')).toEqual({
      column: 'b',
      direction: 'asc',
    });
  });
});

describe('sortRows', () => {
  it('returns rows unchanged when the sort column is null', () => {
    const rows = [{ a: 3 }, { a: 1 }, { a: 2 }];
    expect(sortRows(rows, UNSORTED)).toEqual(rows);
  });

  it('sorts numbers numerically ascending', () => {
    const rows = [{ a: 10 }, { a: 2 }, { a: 1 }];
    expect(sortRows(rows, { column: 'a', direction: 'asc' })).toEqual([
      { a: 1 },
      { a: 2 },
      { a: 10 },
    ]);
  });

  it('sorts numbers numerically descending', () => {
    const rows = [{ a: 1 }, { a: 10 }, { a: 2 }];
    expect(sortRows(rows, { column: 'a', direction: 'desc' })).toEqual([
      { a: 10 },
      { a: 2 },
      { a: 1 },
    ]);
  });

  it('sorts strings lexically and keeps nulls last when ascending', () => {
    const rows = [{ a: 'banana' }, { a: null }, { a: 'apple' }];
    expect(sortRows(rows, { column: 'a', direction: 'asc' })).toEqual([
      { a: 'apple' },
      { a: 'banana' },
      { a: null },
    ]);
  });

  it('orders bigint columns numerically, including integers beyond Number.MAX_SAFE_INTEGER', () => {
    const rows = [
      { a: 9007199254740993n },
      { a: 100n },
      { a: -100n },
      { a: -20n },
      { a: 9007199254740992n },
      { a: 9n },
    ];
    expect(sortRows(rows, { column: 'a', direction: 'asc' }).map((r) => r.a)).toEqual([
      -100n,
      -20n,
      9n,
      100n,
      9007199254740992n,
      9007199254740993n,
    ]);
  });

  it('orders negative and high-precision BIGINT/DECIMAL strings numerically while keeping zero-padded codes lexical', () => {
    const decimalRows = [
      { v: '-20' },
      { v: '-100' },
      { v: '-2.05' },
      { v: '-2.50' },
      { v: '0' },
      { v: '9007199254740993' },
      { v: '9007199254740992' },
      { v: '2.10' },
      { v: '2.05' },
      { v: 'Infinity' },
      { v: '-Infinity' },
      { v: 'NaN' },
      { v: null },
    ];
    expect(sortRows(decimalRows, { column: 'v', direction: 'asc' }).map((r) => r.v)).toEqual([
      '-Infinity',
      '-100',
      '-20',
      '-2.50',
      '-2.05',
      '0',
      '2.05',
      '2.10',
      '9007199254740992',
      '9007199254740993',
      'Infinity',
      'NaN',
      null,
    ]);

    const paddedCodes = [{ code: '012' }, { code: '007' }];
    expect(sortRows(paddedCodes, { column: 'code', direction: 'asc' }).map((r) => r.code)).toEqual([
      '007',
      '012',
    ]);

    // Mixed numeric-looking and non-numeric strings in a text column stay strictly transitive across permutations
    const mixedA = [{ v: '-5' }, { v: '-7x' }, { v: '-10' }];
    const mixedB = [{ v: '-7x' }, { v: '-10' }, { v: '-5' }];
    const sortedMixedA = sortRows(mixedA, { column: 'v', direction: 'asc' }).map((r) => r.v);
    const sortedMixedB = sortRows(mixedB, { column: 'v', direction: 'asc' }).map((r) => r.v);
    expect(sortedMixedA).toEqual(sortedMixedB);

    // Explicit VARCHAR column metadata keeps version strings in version order (`1.2` before `1.10`)
    const versions = [{ ver: '1.10' }, { ver: '1.2' }];
    expect(
      sortRows(versions, { column: 'ver', direction: 'asc' }, [{ name: 'ver', type: 'Utf8' }]).map(
        (r) => r.ver
      )
    ).toEqual(['1.2', '1.10']);
  });

  it('orders native numbers numerically when the column type is not a known numeric name', () => {
    const rows = [{ v: 1.5 }, { v: -2 }, { v: 1.25 }, { v: -10 }];
    expect(
      sortRows(rows, { column: 'v', direction: 'asc' }, [{ name: 'v', type: 'OID 16400' }]).map((r) => r.v)
    ).toEqual([-10, -2, 1.25, 1.5]);
  });

  it('is stable for equal keys', () => {
    const rows = [
      { a: 1, id: 'x' },
      { a: 1, id: 'y' },
      { a: 1, id: 'z' },
    ];
    expect(
      sortRows(rows, { column: 'a', direction: 'asc' }).map((r) => r.id)
    ).toEqual(['x', 'y', 'z']);
  });

  it('does not mutate the input array', () => {
    const rows = [{ a: 2 }, { a: 1 }];
    const copy = [...rows];
    sortRows(rows, { column: 'a', direction: 'asc' });
    expect(rows).toEqual(copy);
  });
});

describe('filterRows', () => {
  const rows = [
    { name: 'lingua', kind: 'app' },
    { name: 'duckdb', kind: 'engine' },
    { name: 'react', kind: 'lib' },
  ];

  it('returns all rows for an empty needle', () => {
    expect(filterRows(rows, '')).toEqual(rows);
    expect(filterRows(rows, '   ')).toEqual(rows);
  });

  it('matches a substring across any cell, case-insensitively', () => {
    expect(filterRows(rows, 'ENGINE')).toEqual([
      { name: 'duckdb', kind: 'engine' },
    ]);
  });

  it('takes the needle literally, so regex characters match only themselves', () => {
    const odd = [{ v: 'a.b (x)' }, { v: 'axb x' }];
    expect(filterRows(odd, 'a.b')).toEqual([{ v: 'a.b (x)' }]);
    expect(filterRows(odd, '(X)')).toEqual([{ v: 'a.b (x)' }]);
  });

  it('matches numeric and boolean cells via their rendered form', () => {
    const mixed = [
      { a: 42, ok: true },
      { a: 7, ok: false },
    ];
    expect(filterRows(mixed, '42')).toEqual([{ a: 42, ok: true }]);
    expect(filterRows(mixed, 'false')).toEqual([{ a: 7, ok: false }]);
  });

  it('returns an empty array when nothing matches', () => {
    expect(filterRows(rows, 'zzz')).toEqual([]);
  });

  it('matches a number typed as the grid shows it in the app language', () => {
    const sales = [{ orders: 5412, avg: 1.5 }, { orders: 912, avg: 2 }];
    expect(filterRows(sales, '5,412', 'en')).toEqual([sales[0]]);
    expect(filterRows(sales, '1,5', 'es')).toEqual([sales[0]]);
    expect(filterRows(sales, '5,412')).toEqual([]);
  });

  it('sorts repeated columns independently using columnKey for numeric metadata lookup', () => {
    const columns = [
      { name: 'val', type: 'Utf8' },
      { name: 'val', type: 'Int64', key: 'val_1' },
    ];
    const data = [
      { val: '1e2', val_1: '1e2' },
      { val: '20', val_1: '20' },
    ];
    // Text column sorts '1e2' before '20', while numeric column (matched via key val_1) sorts 20 before 100.
    expect(sortRows(data, { column: 'val', direction: 'asc' }, columns)).toEqual([data[0], data[1]]);
    expect(sortRows(data, { column: 'val_1', direction: 'asc' }, columns)).toEqual([data[1], data[0]]);
  });
});
