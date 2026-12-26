import { describe, expect, it } from 'vitest';
import {
  DEFAULT_EXPORT_OPTIONS,
  PYTHON_HANDOFF_ROW_CAP,
  rowsToDelimited,
  rowsToPythonSource,
  rowsToSqlInsert,
  serializeRows,
} from '../../../src/renderer/components/SqlWorkspace/sqlResultExport';

const columns = [
  { name: 'city', type: 'Utf8' },
  { name: 'orders', type: 'Int64' },
  { name: 'note', type: 'Utf8' },
];
const rows = [
  { city: 'Bogotá', orders: '412', note: 'says "hi", twice' },
  { city: null, orders: null, note: 'line\nbreak' },
];

describe('SQL result export', () => {
  it('writes RFC 4180 CSV with a header, and empty cells for NULL by default', () => {
    expect(serializeRows('csv', columns, rows, DEFAULT_EXPORT_OPTIONS)).toBe(
      'city,orders,note\nBogotá,412,"says ""hi"", twice"\n,,"line\nbreak"'
    );
  });

  it('honours the header, delimiter and NULL options', () => {
    expect(
      rowsToDelimited(columns, rows, { header: false, nullAsEmpty: false, delimiter: ';' })
    ).toBe('Bogotá;412;"says ""hi"", twice"\nNULL;NULL;"line\nbreak"');
    expect(
      rowsToDelimited(columns, [{ city: 'a,b', orders: '1', note: 'x' }], {
        header: false,
        nullAsEmpty: true,
        delimiter: ';',
      })
    ).toBe('a,b;1;x');
  });

  it('writes JSON and NDJSON with only the exported columns, in their order', () => {
    const shown = [columns[1]!, columns[0]!];
    expect(serializeRows('json', shown, rows.slice(0, 1), DEFAULT_EXPORT_OPTIONS)).toBe(
      '[\n  {\n    "orders": "412",\n    "city": "Bogotá"\n  }\n]'
    );
    expect(serializeRows('ndjson', shown, rows, DEFAULT_EXPORT_OPTIONS)).toBe(
      '{"orders":"412","city":"Bogotá"}\n{"orders":null,"city":null}'
    );
  });

  it('flattens tabs and newlines inside TSV cells', () => {
    expect(serializeRows('tsv', columns, rows, DEFAULT_EXPORT_OPTIONS).split('\n')).toEqual([
      'city\torders\tnote',
      'Bogotá\t412\tsays "hi", twice',
      '\t\tline break',
    ]);
  });

  it('writes one INSERT, quoting strings and keeping numbers bare', () => {
    expect(rowsToSqlInsert(columns, rows, 'top cities')).toBe(
      'INSERT INTO "top cities" ("city", "orders", "note") VALUES\n' +
        "  ('Bogotá', 412, 'says \"hi\", twice'),\n" +
        "  (NULL, NULL, 'line\nbreak');"
    );
    expect(rowsToSqlInsert(columns, [{ city: "O'Hare", orders: 'x', note: true }], '')).toContain(
      "('O''Hare', 'x', TRUE)"
    );
  });

  it('writes Markdown with pipes escaped', () => {
    expect(
      serializeRows(
        'markdown',
        [{ name: 'a|b', type: 'Utf8' }],
        [{ 'a|b': 'x|y' }],
        DEFAULT_EXPORT_OPTIONS
      )
    ).toBe('| a\\|b |\n| --- |\n| x\\|y |');
  });

  it('turns rows into Python dicts with None, booleans and numbers', () => {
    const { source, included } = rowsToPythonSource(
      [...columns, { name: 'ok', type: 'Bool' }],
      [{ city: 'Lima', orders: '7', note: null, ok: false }],
      () => '# header'
    );
    expect(included).toBe(1);
    expect(source).toContain(
      'rows = [\n    {"city": "Lima", "orders": 7, "note": None, "ok": False},\n]'
    );
    expect(source.startsWith('# header\n')).toBe(true);
  });

  it('stops at the Python row cap', () => {
    const many = Array.from({ length: PYTHON_HANDOFF_ROW_CAP + 5 }, (_, i) => ({ id: i }));
    expect(rowsToPythonSource([{ name: 'id', type: 'Int32' }], many, () => '#').included).toBe(
      PYTHON_HANDOFF_ROW_CAP
    );
  });

  it('names in the header the rows the byte cap let in', () => {
    const wide = Array.from({ length: 900 }, () => ({ text: 'x'.repeat(1024) }));
    const { source, included } = rowsToPythonSource(
      [{ name: 'text', type: 'Utf8' }],
      wide,
      (shown) => `# ${shown} rows`
    );
    expect(included).toBeLessThan(900);
    expect(source.startsWith(`# ${included} rows\n`)).toBe(true);
  });

  it('exports repeated column names using original headers for tabular formats and disambiguated keys for keyed formats', () => {
    const columns = [
      { name: 'id', type: 'INTEGER' },
      { name: 'id', type: 'INTEGER', key: 'id_2' },
      { name: 'id_1', type: 'INTEGER' },
    ];
    const rows = [{ id: 10, id_2: 99, id_1: 300 }];

    expect(serializeRows('csv', columns, rows, DEFAULT_EXPORT_OPTIONS)).toBe('id,id,id_1\n10,99,300');
    expect(serializeRows('tsv', columns, rows, DEFAULT_EXPORT_OPTIONS)).toBe('id\tid\tid_1\n10\t99\t300');
    expect(serializeRows('markdown', columns, rows, DEFAULT_EXPORT_OPTIONS)).toBe(
      '| id | id | id_1 |\n| --- | --- | --- |\n| 10 | 99 | 300 |'
    );
    expect(JSON.parse(serializeRows('json', columns, rows, DEFAULT_EXPORT_OPTIONS))).toEqual([
      { id: 10, id_2: 99, id_1: 300 },
    ]);
    expect(JSON.parse(serializeRows('ndjson', columns, rows, DEFAULT_EXPORT_OPTIONS))).toEqual({
      id: 10,
      id_2: 99,
      id_1: 300,
    });
    expect(serializeRows('sql-insert', columns, rows, DEFAULT_EXPORT_OPTIONS)).toBe(
      'INSERT INTO "result" ("id", "id_2", "id_1") VALUES\n  (10, 99, 300);'
    );
    const py = rowsToPythonSource(columns, rows, (n) => `# ${n}`);
    expect(py.source).toContain('{"id": 10, "id_2": 99, "id_1": 300}');
  });

  it('does not leak Object.prototype values when sparse rows omit reserved column names', async () => {
    const { parseSqlResponse } = await import('../../../src/shared/sqlWorkspace');
    const { rowsToXlsx } = await import('../../../src/renderer/components/SqlWorkspace/sqlXlsx');
    const parsed = parseSqlResponse({
      version: 1,
      status: 'success',
      columns: [
        { name: '__proto__', type: 'VARCHAR' },
        { name: 'toString', type: 'VARCHAR' },
      ],
      rows: [{}],
      rowCount: 1,
      durationMs: 1,
      tooLarge: false,
      statementCount: 1,
      recordedAt: '2026-12-26T00:00:00.000Z',
    });
    expect(parsed).not.toBeNull();
    const { columns, rows } = parsed!;

    const json = serializeRows('json', columns, rows, DEFAULT_EXPORT_OPTIONS);
    expect(JSON.parse(json)).toEqual([{}]);
    expect(json).not.toContain('[Function');
    expect(serializeRows('csv', columns, rows, DEFAULT_EXPORT_OPTIONS)).toBe('__proto__,toString\n,');
    expect(serializeRows('markdown', columns, rows, DEFAULT_EXPORT_OPTIONS)).toBe(
      '| __proto__ | toString |\n| --- | --- |\n|  |  |'
    );
    expect(serializeRows('sql-insert', columns, rows, DEFAULT_EXPORT_OPTIONS)).toBe(
      'INSERT INTO "result" ("__proto__", "toString") VALUES\n  (NULL, NULL);'
    );
    const py = rowsToPythonSource(columns, rows, (n) => `# ${n}`);
    expect(py.source).toContain('{"__proto__": None, "toString": None}');
    const xlsx = rowsToXlsx(columns, rows);
    expect(new TextDecoder().decode(xlsx)).not.toContain('function toString');
  });
});
