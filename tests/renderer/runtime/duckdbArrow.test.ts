import { describe, expect, it, vi } from 'vitest';
import {
  mapArrowTable,
  readResultStream,
  type ArrowTableLike,
  type DuckDbResultStreamLike,
} from '../../../src/renderer/runtime/duckdbArrow';
import { MAX_RESULT_PREVIEW_BYTES, MAX_RESULT_ROWS } from '../../../src/shared/sqlWorkspace';

function makeVectorTable(
  fields: Array<{ name: string; type: string }>,
  columnsData: unknown[][],
  spies?: { getChildAt?: ReturnType<typeof vi.fn>; get?: ReturnType<typeof vi.fn> }
): ArrowTableLike {
  const numRows = columnsData[0]?.length ?? 0;
  const vectors = columnsData.map((colValues, colIndex) => ({
    get(rowIndex: number) {
      spies?.get?.(colIndex, rowIndex);
      return colValues[rowIndex];
    },
  }));
  return {
    numRows,
    schema: {
      fields: fields.map((f) => ({ name: f.name, type: { toString: () => f.type } })),
    },
    getChildAt(index: number) {
      spies?.getChildAt?.(index);
      return vectors[index] ?? null;
    },
    toArray() {
      throw new Error('toArray should not be called when getChildAt is available');
    },
  };
}

describe('duckdbArrow lazy vector reading and duplicate column names', () => {
  it('reads repeated columns positionally via getChildAt without calling toArray', () => {
    const getChildAt = vi.fn();
    const get = vi.fn();
    const table = makeVectorTable(
      [
        { name: 'id', type: 'Int32' },
        { name: 'id', type: 'Int32' },
        { name: 'id_1', type: 'Utf8' },
      ],
      [
        [10, 11],
        [99, 100],
        ['Ada', 'Grace'],
      ],
      { getChildAt, get }
    );

    const mapped = mapArrowTable(table);
    expect(mapped.columns).toEqual([
      { name: 'id', type: 'Int32' },
      { name: 'id', type: 'Int32', key: 'id_2' },
      { name: 'id_1', type: 'Utf8' },
    ]);
    expect(mapped.rows).toEqual([
      { id: 10, id_2: 99, id_1: 'Ada' },
      { id: 11, id_2: 100, id_1: 'Grace' },
    ]);
    expect(mapped.rowCount).toBe(2);
    expect(mapped.tooLarge).toBe(false);
    // Child vectors are resolved once per column, never per cell.
    expect(getChildAt).toHaveBeenCalledTimes(3);
    expect(get).toHaveBeenCalledTimes(6);
  });

  it('stops reading vectors at MAX_RESULT_ROWS in mapArrowTable', () => {
    const total = MAX_RESULT_ROWS + 50;
    const getChildAt = vi.fn();
    let maxReadRow = -1;
    const get = vi.fn((_col: number, row: number) => {
      if (row > maxReadRow) maxReadRow = row;
    });
    const colA = Array.from({ length: total }, (_, i) => i);
    const colB = Array.from({ length: total }, (_, i) => i + 100_000);
    const table = makeVectorTable(
      [
        { name: 'id', type: 'Int32' },
        { name: 'id', type: 'Int32' },
      ],
      [colA, colB],
      { getChildAt, get }
    );

    const mapped = mapArrowTable(table);
    expect(mapped.rows).toHaveLength(MAX_RESULT_ROWS);
    expect(mapped.rowCount).toBe(total);
    expect(mapped.tooLarge).toBe(true);
    expect(mapped.rows[0]).toEqual({ id: 0, id_1: 100_000 });
    expect(mapped.rows[MAX_RESULT_ROWS - 1]).toEqual({
      id: MAX_RESULT_ROWS - 1,
      id_1: MAX_RESULT_ROWS - 1 + 100_000,
    });
    expect(getChildAt).toHaveBeenCalledTimes(2);
    expect(maxReadRow).toBe(MAX_RESULT_ROWS - 1);
  });

  it('preserves every row across row-cap and peek boundaries in readResultStream + cursor.next', async () => {
    const fields = [
      { name: 'id', type: 'Int32' },
      { name: 'id', type: 'Int32' },
    ];
    // Batch 1 fills MAX_RESULT_ROWS exactly so readResultStream peeks Batch 2.
    const b1A = Array.from({ length: MAX_RESULT_ROWS }, (_, i) => i);
    const b1B = Array.from({ length: MAX_RESULT_ROWS }, (_, i) => i + 50_000);
    const b2A = [MAX_RESULT_ROWS, MAX_RESULT_ROWS + 1, MAX_RESULT_ROWS + 2];
    const b2B = [MAX_RESULT_ROWS + 50_000, MAX_RESULT_ROWS + 50_001, MAX_RESULT_ROWS + 50_002];
    const batches = [makeVectorTable(fields, [b1A, b1B]), makeVectorTable(fields, [b2A, b2B])];
    let idx = 0;
    const stream: DuckDbResultStreamLike = {
      fields: () => batches[0]!.schema.fields,
      next: async () => batches[idx++] ?? null,
    };

    const first = await readResultStream(stream, undefined, { keepOpen: async () => {} });
    expect(first.tooLarge).toBe(true);
    expect(first.rows).toHaveLength(MAX_RESULT_ROWS);
    expect(first.cursor).toBeDefined();

    const page2 = await first.cursor!.next(2);
    expect(page2.rows).toEqual([
      { id: MAX_RESULT_ROWS, id_1: MAX_RESULT_ROWS + 50_000 },
      { id: MAX_RESULT_ROWS + 1, id_1: MAX_RESULT_ROWS + 50_001 },
    ]);
    expect(page2.done).toBe(false);

    const page3 = await first.cursor!.next(10);
    expect(page3.rows).toEqual([{ id: MAX_RESULT_ROWS + 2, id_1: MAX_RESULT_ROWS + 50_002 }]);
    expect(page3.done).toBe(true);
  });

  it('retries a row rejected by the byte cap on the next cursor page without losing or duplicating rows', async () => {
    const fields = [
      { name: 'id', type: 'Int32' },
      { name: 'id', type: 'Utf8' },
    ];
    // Make each row ~60 KiB so the 256 KiB preview cap stops mid-batch (after 4 rows).
    const pad = 'x'.repeat(60_000);
    const total = 7;
    const batch = makeVectorTable(fields, [
      Array.from({ length: total }, (_, i) => i),
      Array.from({ length: total }, (_, i) => `${i}:${pad}`),
    ]);
    let sent = false;
    const stream: DuckDbResultStreamLike = {
      fields: () => batch.schema.fields,
      next: async () => {
        if (sent) return null;
        sent = true;
        return batch;
      },
    };

    const first = await readResultStream(stream, undefined, { keepOpen: async () => {} });
    expect(first.tooLarge).toBe(true);
    expect(first.rows.length).toBeGreaterThan(0);
    expect(first.rows.length).toBeLessThan(total);
    expect(first.cursor).toBeDefined();

    const collected = [...first.rows];
    let done = false;
    while (!done) {
      const page = await first.cursor!.next(10, MAX_RESULT_PREVIEW_BYTES);
      collected.push(...page.rows);
      done = page.done;
    }

    expect(collected.map((r) => r['id'])).toEqual([0, 1, 2, 3, 4, 5, 6]);
    expect(collected.map((r) => String(r['id_1']).split(':')[0])).toEqual([
      '0',
      '1',
      '2',
      '3',
      '4',
      '5',
      '6',
    ]);
  });
});
