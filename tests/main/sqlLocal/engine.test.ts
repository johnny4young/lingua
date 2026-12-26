import { existsSync, realpathSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import type { DuckDBDataChunk, DuckDBType } from '@duckdb/node-api';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { withReplies, type Replying } from '../../__fixtures__/hostReply';
import { cellConverter, chunkRows, type StringDataReader } from '../../../src/main/sqlLocal/cells';
import { createSqlLocalEngine, type SqlLocalEngine } from '../../../src/main/sqlLocal/engine';
import type { LocalPaths, LocalRequest } from '../../../src/main/sqlLocal/protocol';
import { resolveDuckDbStringReader } from '../../../src/main/sqlLocal/stringReader';
import { SQL_LOCAL_MAX_STREAMS, type SqlLocalOpened, type SqlLocalQueryResult, type SqlLocalStreamOpened } from '../../../src/shared/sqlLocal';
import { MAX_RESULT_PREVIEW_BYTES } from '../../../src/shared/sqlWorkspace';

type Body = LocalRequest;

const stringReader = resolveDuckDbStringReader();

let root: string;
let outside: string;
let engine: Replying<SqlLocalEngine>;

const pathsFor = (owner: number): LocalPaths => ({
  database: path.join(root, 'lingua-sql.duckdb'),
  files: path.join(root, 'files', String(owner)),
  temp: path.join(root, 'tmp', String(owner)),
});

async function ok<T>(body: Body): Promise<T> {
  const response = await engine.handle(body);
  if (!response.ok) throw Object.assign(new Error(response.error.message), { code: response.error.code });
  return response.value as T;
}

async function failure(body: Body): Promise<{ message: string; code?: string }> {
  const response = await engine.handle(body);
  if (response.ok) throw new Error(`expected ${body.type} to fail`);
  return response.error;
}

async function openEngine(owner = 1, persist = false) {
  const opened = await ok<SqlLocalOpened>({ type: 'open', owner, persist, paths: pathsFor(owner) });
  const connectionId = await ok<string>({ type: 'connect', owner, engineId: opened.engineId });
  const query = (sql: string) => ok<SqlLocalQueryResult>({ type: 'query', owner, connectionId, sql });
  return { opened, connectionId, query };
}

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'lingua-sql-local-'));
  outside = await mkdtemp(path.join(tmpdir(), 'lingua-sql-outside-'));
  engine = withReplies(createSqlLocalEngine(() => import('@duckdb/node-api'), stringReader));
});

afterEach(async () => {
  await engine.dispose();
  await rm(root, { recursive: true, force: true });
  await rm(outside, { recursive: true, force: true });
});

describe('native Local SQL engine', () => {
  it('opens in memory with DuckDB 2.0.1 and the extensions WASM loads', async () => {
    const { opened, query } = await openEngine();
    expect(opened).toMatchObject({ storageMode: 'memory', version: 'v2.0.1', filesDir: pathsFor(1).files });
    const result = await query("SELECT now() - INTERVAL 1 DAY > TIMESTAMPTZ '2000-01-01' AS icu, '{\"a\":1}'::JSON->>'a' AS json, current_setting('TimeZone') AS tz");
    expect(result.rows).toEqual([{ icu: true, json: '1', tz: expect.any(String) }]);
    expect(result.rows[0]?.tz).not.toBe('');
    expect(result.columns).toEqual([
      { name: 'icu', type: 'Bool' },
      { name: 'json', type: 'Utf8' },
      { name: 'tz', type: 'Utf8' },
    ]);
  });

  it('refuses every path outside the files folder, network reads, INSTALL and LOAD', async () => {
    const secret = path.join(outside, 'secret.csv');
    await writeFile(secret, 'a\n1\n');
    const { query } = await openEngine();
    const refused = [
      `SELECT * FROM read_csv('${secret}')`,
      `COPY (SELECT 1) TO '${path.join(outside, 'out.csv')}'`,
      `ATTACH '${path.join(outside, 'x.duckdb')}' AS x`,
      `SELECT * FROM glob('${outside}/*')`,
      "SELECT * FROM read_csv('https://example.com/data.csv')",
      'INSTALL spatial',
      'LOAD spatial',
      "SELECT * FROM read_text('/etc/hosts')",
      `ATTACH '${pathsFor(1).database}' AS main_copy`,
    ];
    for (const sql of refused) await expect(query(sql), sql).rejects.toThrow(/disabled|Permission/i);
    expect(existsSync(path.join(outside, 'out.csv'))).toBe(false);
    expect(existsSync(path.join(outside, 'x.duckdb'))).toBe(false);
  });

  it('keeps the lock: the settings that open it cannot change while the database runs', async () => {
    const { query } = await openEngine();
    for (const sql of [
      'SET enable_external_access = true',
      "SET allowed_directories = ['/']",
      "SET allowed_paths = ['/etc/hosts']",
      'SET allow_unsigned_extensions = true',
      "SET temp_directory = '/tmp'",
      'SET lock_configuration = false',
      'RESET enable_external_access',
      `SET extension_directory = '${pathsFor(1).files}'`,
      `SET profiling_output = '${path.join(outside, 'profile.json')}'`,
    ]) {
      await expect(query(sql), sql).rejects.toThrow();
    }
    await expect(query(`SELECT * FROM read_text('/etc/hosts')`)).rejects.toThrow(/disabled/);
    expect(existsSync(path.join(outside, 'profile.json'))).toBe(false);
    // What SQL still owns: variables, the schema search path, catalog pragmas and EXPLAIN.
    expect((await query("SET VARIABLE v = 5; SELECT getvariable('v') AS v")).rows).toEqual([{ v: 5 }]);
    await query('CREATE SCHEMA s; USE s; CREATE TABLE t (a INTEGER); USE main');
    expect((await query("PRAGMA table_info('s.t')")).rowCount).toBe(1);
    expect((await query('EXPLAIN (FORMAT JSON) SELECT 1')).rowCount).toBe(1);
  });

  it('never reaches an extension repository, even one SQL names', async () => {
    const hits: string[] = [];
    const server = http.createServer((request, response) => {
      hits.push(request.url ?? '');
      response.statusCode = 404;
      response.end();
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const repository = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      const { query } = await openEngine();
      for (const sql of ['INSTALL httpfs', `FORCE INSTALL httpfs FROM '${repository}'`, "SELECT * FROM read_csv('https://example.com/x.csv')", "SELECT * FROM read_json('s3://bucket/key.json')"]) {
        await expect(query(sql), sql).rejects.toThrow(/disabled|Permission/i);
      }
      expect(hits).toEqual([]);
    } finally {
      server.close();
    }
  });

  it('refuses persistent secrets, so nothing lands in the shared ~/.duckdb folder', async () => {
    const { query } = await openEngine();
    const planted = path.join(homedir(), '.duckdb', 'stored_secrets', 'lingua_probe_planted.duckdb_secret');
    await expect(query("CREATE PERSISTENT SECRET lingua_probe_planted (TYPE http, BEARER_TOKEN 'x')")).rejects.toThrow(/persistent secrets|disabled/i);
    expect(existsSync(planted)).toBe(false);
    // Secrets the user stored for their own DuckDB are not read either.
    expect((await query("SELECT count(*)::INTEGER AS n FROM duckdb_secrets() WHERE persistent")).rows).toEqual([{ n: 0 }]);
  });

  it('gives the database file to one of two windows that open at the same time', async () => {
    const [a, b] = await Promise.all([
      ok<SqlLocalOpened>({ type: 'open', owner: 1, persist: true, paths: pathsFor(1) }),
      ok<SqlLocalOpened>({ type: 'open', owner: 2, persist: true, paths: pathsFor(2) }),
    ]);
    expect([a.storageMode, b.storageMode].sort()).toEqual(['memory', 'opfs']);
  });

  it('splits a chunk of wide rows into byte-sized batches', async () => {
    const owner = 1;
    const { connectionId } = await openEngine(owner);
    const wide = "repeat('x', 250000)";
    const opened = await ok<SqlLocalStreamOpened>({ type: 'stream', owner, connectionId, sql: `SELECT range AS n, ${wide} AS a, ${wide} AS b, ${wide} AS c, ${wide} AS d FROM range(20)` });
    const sizes: number[] = [];
    for (let batch = await ok<unknown[] | null>({ type: 'next', owner, streamId: opened.streamId }); batch; batch = await ok<unknown[] | null>({ type: 'next', owner, streamId: opened.streamId })) {
      sizes.push(batch.length);
    }
    expect(sizes.reduce((total, size) => total + size, 0)).toBe(20);
    expect(Math.max(...sizes)).toBeLessThan(20);
  });

  it('caps the registered files one engine holds', async () => {
    const owner = 1;
    const { opened } = await openEngine(owner);
    const chunk = new Uint8Array(200 * 1024 * 1024);
    for (let index = 0; index < 4; index += 1) {
      await ok({ type: 'register-file', owner, engineId: opened.engineId, name: `lingua_import_cap${index}.csv`, bytes: chunk });
    }
    // Two writes in flight: only one of them fits the quota.
    const racing = await Promise.all(
      [4, 5].map(index => engine.handle({ type: 'register-file', owner, engineId: opened.engineId, name: `lingua_import_cap${index}.csv`, bytes: chunk }))
    );
    expect(racing.filter(response => response.ok)).toHaveLength(1);
    const refused = racing.find(response => !response.ok);
    expect(refused && !refused.ok && refused.error.message).toMatch(/too many registered files/);
    if (racing[1]!.ok) await ok({ type: 'drop-file', owner, engineId: opened.engineId, name: 'lingua_import_cap5.csv' });
    else await ok({ type: 'drop-file', owner, engineId: opened.engineId, name: 'lingua_import_cap4.csv' });
    await ok({ type: 'register-file', owner, engineId: opened.engineId, name: 'lingua_import_cap4.csv', bytes: chunk });
    expect((await failure({ type: 'register-file', owner, engineId: opened.engineId, name: 'lingua_import_cap5.csv', bytes: chunk })).message).toMatch(/too many registered files/);
    await ok({ type: 'drop-file', owner, engineId: opened.engineId, name: 'lingua_import_cap0.csv' });
    await ok({ type: 'register-file', owner, engineId: opened.engineId, name: 'lingua_import_cap5.csv', bytes: chunk });
  });

  it('reads and writes registered files by absolute path and drops them', async () => {
    const owner = 1;
    const { opened, query } = await openEngine(owner);
    const name = 'lingua_import_0f1e2d3c.csv';
    await ok({ type: 'register-file', owner, engineId: opened.engineId, name, bytes: new TextEncoder().encode('a,b\n1,x\n2,y\n') });
    const file = path.join(opened.filesDir, name);
    expect((await query(`SELECT * FROM read_csv('${file}') ORDER BY a`)).rows).toEqual([
      { a: '1', b: 'x' },
      { a: '2', b: 'y' },
    ]);
    const out = 'lingua_export_5a6b7c.csv';
    await ok({ type: 'register-empty-file', owner, engineId: opened.engineId, name: out });
    await query(`COPY (SELECT 42 AS n) TO '${path.join(opened.filesDir, out)}' (FORMAT csv, HEADER true)`);
    const bytes = await ok<Uint8Array>({ type: 'read-file', owner, engineId: opened.engineId, name: out });
    expect(new TextDecoder().decode(bytes)).toBe('n\n42\n');
    await ok({ type: 'drop-file', owner, engineId: opened.engineId, name });
    expect(existsSync(file)).toBe(false);
    // A parse error names the file as WASM does, without the folder.
    await ok({ type: 'register-file', owner, engineId: opened.engineId, name, bytes: new Uint8Array([0xff, 0xfe, 0x00]) });
    const error = await query(`SELECT * FROM read_parquet('${file}')`).catch((err: Error) => err.message);
    expect(error).toContain(name);
    expect(error).not.toContain(opened.filesDir);
  });

  it('rejects a file name that climbs out of the folder', async () => {
    const owner = 1;
    const { opened } = await openEngine(owner);
    const error = await failure({ type: 'register-file', owner, engineId: opened.engineId, name: '../escape.csv', bytes: new Uint8Array([1]) });
    expect(error.message).toMatch(/Invalid file name/);
    expect(existsSync(path.join(root, 'files', 'escape.csv'))).toBe(false);
  });

  it('serves an id only to the owner it was opened for', async () => {
    const a = await openEngine(1);
    await openEngine(2);
    expect(await failure({ type: 'query', owner: 2, connectionId: a.connectionId, sql: 'SELECT 1' })).toEqual({ message: 'The SQL connection is closed.' });
    expect(await failure({ type: 'connect', owner: 2, engineId: a.opened.engineId })).toMatchObject({ code: 'engine-gone' });
    expect(await failure({ type: 'read-file', owner: 2, engineId: a.opened.engineId, name: 'lingua_export_1.csv' })).toMatchObject({ code: 'engine-gone' });
  });

  it('streams one DuckDB chunk per batch and ends with null', async () => {
    const owner = 1;
    const { connectionId } = await openEngine(owner);
    const opened = await ok<SqlLocalStreamOpened>({ type: 'stream', owner, connectionId, sql: 'SELECT range AS n FROM range(5000)' });
    expect(opened.columns).toEqual([{ name: 'n', type: 'Int64' }]);
    const sizes: number[] = [];
    for (let batch = await ok<unknown[] | null>({ type: 'next', owner, streamId: opened.streamId }); batch; batch = await ok<unknown[] | null>({ type: 'next', owner, streamId: opened.streamId })) {
      sizes.push(batch.length);
    }
    expect(sizes).toEqual([2048, 2048, 904]);
    expect(await failure({ type: 'next', owner, streamId: opened.streamId })).toEqual({ message: 'The SQL result is closed.' });
  });

  it('serves a stream as columns, then batches, and lets go of it when the reader stops early', async () => {
    const context = { signal: new AbortController().signal };
    const owner = 1;
    const { connectionId } = await openEngine(owner);
    const items: unknown[] = [];
    for await (const item of engine.handlers.rows(owner, connectionId, 'SELECT range AS n FROM range(5000)', context)) {
      items.push('columns' in item ? item.columns : item.rows.length);
    }
    expect(items).toEqual([[{ name: 'n', type: 'Int64' }], 2048, 2048, 904]);
    // Each early stop frees the result, so the open-results cap is never reached.
    for (let index = 0; index < SQL_LOCAL_MAX_STREAMS + 1; index += 1) {
      for await (const item of engine.handlers.rows(owner, connectionId, 'SELECT range FROM range(5000)', context)) {
        expect(item).toHaveProperty('columns');
        break;
      }
    }
    const failed = (async () => {
      for await (const item of engine.handlers.rows(owner, connectionId, 'SELECT * FROM missing_table', context)) void item;
    })();
    await expect(failed).rejects.toMatchObject({ name: 'SqlHostError', detail: { message: expect.stringContaining('missing_table') } });

    // Concurrent queries, streams, next, and close-stream on one connection serialize cleanly without Resource In Use errors.
    const [q1, s1, q2] = await Promise.all([
      ok<SqlLocalQueryResult>({ type: 'query', owner, connectionId, sql: 'SELECT 1 AS n' }),
      ok<SqlLocalStreamOpened>({ type: 'stream', owner, connectionId, sql: 'SELECT range AS n FROM range(3000)' }),
      ok<SqlLocalQueryResult>({ type: 'query', owner, connectionId, sql: 'SELECT 2 AS n' }),
    ]);
    expect(q1.rows).toEqual([{ n: 1 }]);
    expect(s1.columns).toEqual([{ name: 'n', type: 'Int64' }]);
    expect(q2.rows).toEqual([{ n: 2 }]);

    const s2 = await ok<SqlLocalStreamOpened>({ type: 'stream', owner, connectionId, sql: 'SELECT range AS n FROM range(5000)' });
    const [batch, q3] = await Promise.all([
      ok<unknown[] | null>({ type: 'next', owner, streamId: s2.streamId }),
      ok<SqlLocalQueryResult>({ type: 'query', owner, connectionId, sql: 'SELECT 3 AS n' }),
      ok({ type: 'close-stream', owner, streamId: s2.streamId }),
    ]);
    expect(batch?.length).toBeGreaterThan(0);
    expect(q3.rows).toEqual([{ n: 3 }]);
  });

  it('answers a closed id with an ordinary error and only a missing engine with engine-gone', async () => {
    const owner = 1;
    const { connectionId } = await openEngine(owner);
    await ok({ type: 'close-connection', owner, connectionId });
    expect(await failure({ type: 'query', owner, connectionId, sql: 'SELECT 1' })).toEqual({ message: 'The SQL connection is closed.' });
    expect(await failure({ type: 'stream', owner, connectionId, sql: 'SELECT 1' })).toEqual({ message: 'The SQL connection is closed.' });
    // A new process knows nothing of the owner: its engine is gone.
    const fresh = withReplies(createSqlLocalEngine(() => import('@duckdb/node-api'), stringReader));
    const reply = await fresh.handle({ type: 'query', owner, connectionId, sql: 'SELECT 1' });
    expect(reply).toMatchObject({ ok: false, error: { code: 'engine-gone' } });
    const next = await fresh.handle({ type: 'next', owner, streamId: connectionId });
    expect(next).toMatchObject({ ok: false, error: { code: 'engine-gone' } });
  });

  it('cuts huge text and blob cells to the preview window before building them', async () => {
    expect(stringReader).toBeDefined();
    const vectorColumns = new Map<unknown, number>();
    const readColumns: number[] = [];
    const spiedReader: StringDataReader = {
      getVector(chunk, column) {
        const rawVector = stringReader!.getVector(chunk, column);
        vectorColumns.set(rawVector, column);
        return rawVector;
      },
      getStringData(vector, rowIndex) {
        const column = vectorColumns.get(vector);
        if (column !== undefined) readColumns.push(column);
        return stringReader!.getStringData(vector, rowIndex);
      },
    };
    await engine.dispose();
    engine = withReplies(createSqlLocalEngine(() => import('@duckdb/node-api'), spiedReader));
    const owner = 1;
    const { connectionId, query } = await openEngine(owner);
    const sql =
      "SELECT repeat('x', 50000000) AS big, repeat('ab', 4000000)::BLOB AS bin, 'short' AS s, chr(65279) || 'bom' AS bomShort, chr(65279) || repeat('x', 20) AS bomLong, NULL::VARCHAR AS nv, NULL::BLOB AS nb";
    const result = await query(sql);
    expect(result.rowCount).toBe(1);
    expect(result.tooLarge).toBe(true);
    readColumns.length = 0;
    const opened = await ok<SqlLocalStreamOpened>({ type: 'stream', owner, connectionId, sql });
    const batch = await ok<
      Array<{
        big: string;
        bin: string;
        s: string;
        bomShort: string;
        bomLong: string;
        nv: string | null;
        nb: string | null;
      }>
    >({ type: 'next', owner, streamId: opened.streamId });
    expect(batch[0]!.big).toHaveLength(MAX_RESULT_PREVIEW_BYTES);
    expect(batch[0]!.bin.length).toBeLessThanOrEqual(MAX_RESULT_PREVIEW_BYTES);
    expect(Buffer.from(batch[0]!.bin, 'base64').toString('latin1')).toMatch(/^(ab)+a?$/);
    expect(batch[0]!.s).toBe('short');
    expect(batch[0]!.bomShort).toBe('\uFEFFbom');
    expect(batch[0]!.bomLong).toBe(`\uFEFF${'x'.repeat(20)}`);
    expect(batch[0]!.nv).toBeNull();
    expect(batch[0]!.nb).toBeNull();
    expect(JSON.stringify(batch).length).toBeLessThan(3 * MAX_RESULT_PREVIEW_BYTES);
    // Out-of-line (>12 bytes) columns invoke getStringData; inline (<=12 bytes) and NULL columns stay on the fast path.
    expect(readColumns).toEqual([0, 1, 4]);

    // Truncation drops incomplete trailing UTF-8 sequences without stripping genuine U+FFFD codepoints.
    const splitRes = await ok<SqlLocalStreamOpened>({
      type: 'stream',
      owner,
      connectionId,
      sql: [
        "SELECT 'a' || repeat('é', 200000) AS splitUtf8",
        "repeat('a', 262143) || 'é' AS split2Byte",
        "repeat('a', 262143) || '😀' || 'z' AS splitEmoji",
        "repeat('a', 262140) || '😀' || 'z' AS exactEmoji",
        "repeat('a', 262141) || chr(65533) || 'tail' AS genuineFffd",
        "repeat('a', 262140) || chr(65533) || 'é' AS fffdBeforeSplit",
      ].join(', '),
    });
    const splitBatch = await ok<
      Array<{
        splitUtf8: string;
        split2Byte: string;
        splitEmoji: string;
        exactEmoji: string;
        genuineFffd: string;
        fffdBeforeSplit: string;
      }>
    >({ type: 'next', owner, streamId: splitRes.streamId });
    const splitRow = splitBatch[0]!;
    expect(splitRow.splitUtf8.endsWith('\uFFFD')).toBe(false);
    expect(Buffer.byteLength(splitRow.splitUtf8, 'utf8')).toBeLessThanOrEqual(
      MAX_RESULT_PREVIEW_BYTES
    );
    expect(splitRow.splitUtf8.startsWith('aéé')).toBe(true);
    expect(splitRow.split2Byte).toBe('a'.repeat(262143));
    expect(splitRow.splitEmoji).toBe('a'.repeat(262143));
    expect(splitRow.exactEmoji).toBe(`${'a'.repeat(262140)}😀`);
    expect(splitRow.genuineFffd).toBe(`${'a'.repeat(262141)}\uFFFD`);
    expect(splitRow.fffdBeforeSplit).toBe(`${'a'.repeat(262140)}\uFFFD`);
  });

  it('cuts a huge cell even without the string reader', async () => {
    await engine.dispose();
    engine = withReplies(createSqlLocalEngine(() => import('@duckdb/node-api')));
    const owner = 1;
    const { connectionId } = await openEngine(owner);
    const opened = await ok<SqlLocalStreamOpened>({
      type: 'stream',
      owner,
      connectionId,
      sql: [
        "SELECT repeat('é', 400000) AS big",
        "repeat('ab', 400000)::BLOB AS bin",
        'NULL::BLOB AS nb',
        "repeat('a', 262143) || '😀' || 'z' AS splitEmoji",
        "repeat('a', 262140) || '😀' || 'z' AS exactEmoji",
        "repeat('a', 262141) || chr(65533) || 'tail' AS genuineFffd",
      ].join(', '),
    });
    const batch = await ok<
      Array<{
        big: string;
        bin: string;
        nb: string | null;
        splitEmoji: string;
        exactEmoji: string;
        genuineFffd: string;
      }>
    >({ type: 'next', owner, streamId: opened.streamId });
    const row = batch[0]!;
    const hasLoneSurrogate = (s: string) =>
      /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(s);
    expect(Buffer.byteLength(row.big, 'utf8')).toBe(MAX_RESULT_PREVIEW_BYTES);
    expect(row.big).toBe('é'.repeat(MAX_RESULT_PREVIEW_BYTES / 2));
    expect(row.bin.length).toBeLessThanOrEqual(MAX_RESULT_PREVIEW_BYTES);
    expect(Buffer.from(row.bin, 'base64').toString('latin1')).toMatch(/^(ab)+a?$/);
    expect(row.nb).toBeNull();
    expect(row.splitEmoji).toBe('a'.repeat(262143));
    expect(hasLoneSurrogate(row.splitEmoji)).toBe(false);
    expect(Buffer.byteLength(row.splitEmoji, 'utf8')).toBeLessThanOrEqual(MAX_RESULT_PREVIEW_BYTES);
    expect(row.exactEmoji).toBe(`${'a'.repeat(262140)}😀`);
    expect(hasLoneSurrogate(row.exactEmoji)).toBe(false);
    expect(Buffer.byteLength(row.exactEmoji, 'utf8')).toBe(MAX_RESULT_PREVIEW_BYTES);
    expect(row.genuineFffd).toBe(`${'a'.repeat(262141)}\uFFFD`);
  });

  it('falls back to getStringData when vector layout lacks dataView/validity and prefers getItemBytes on blob fallback', () => {
    const rawVector = Symbol('raw-vector');
    const getStringData = vi.fn((_vector: unknown, row: number) =>
      row === 0 ? new TextEncoder().encode('\uFEFFhello') : null
    );
    const getItem = vi.fn(() => 'should-not-be-called');
    const fakeChunk = {
      rowCount: 2,
      chunk: Symbol('raw-chunk'),
      getColumnVector: () => ({ getItem }),
    } as unknown as DuckDBDataChunk;
    const varcharType = { typeId: 17, toString: () => 'VARCHAR' } as unknown as DuckDBType;
    const reader: StringDataReader = { getVector: () => rawVector, getStringData };
    const rows = chunkRows(fakeChunk, ['s'], [varcharType], [cellConverter(varcharType)], reader);
    expect(rows.row(0)).toEqual({ s: '\uFEFFhello' });
    expect(rows.row(1)).toEqual({ s: null });
    expect(getStringData).toHaveBeenCalledTimes(2);
    expect(getItem).not.toHaveBeenCalled();

    const getItemBytes = vi.fn((row: number) => (row === 0 ? new Uint8Array([0x61, 0x62]) : null));
    const blobGetItem = vi.fn(() => ({ bytes: new Uint8Array([0xff]) }));
    const blobChunk = {
      rowCount: 2,
      getColumnVector: () => ({ getItemBytes, getItem: blobGetItem }),
    } as unknown as DuckDBDataChunk;
    const blobType = { typeId: 18, toString: () => 'BLOB' } as unknown as DuckDBType;
    const blobRows = chunkRows(blobChunk, ['b'], [blobType], [cellConverter(blobType)]);
    expect(blobRows.row(0)).toEqual({ b: Buffer.from('ab').toString('base64') });
    expect(blobRows.row(1)).toEqual({ b: null });
    expect(getItemBytes).toHaveBeenCalledTimes(2);
    expect(blobGetItem).not.toHaveBeenCalled();
  });

  it('grants only the files folder; DuckDB adds its own spill folder and nothing past it', async () => {
    const { query } = await openEngine();
    const paths = pathsFor(1);
    const granted = (await query("SELECT current_setting('allowed_directories')::VARCHAR AS dirs")).rows[0]!.dirs as string;
    expect(granted.slice(1, -1).split(', ').sort()).toEqual([`${realpathSync(paths.files)}${path.sep}`, `${realpathSync(paths.temp)}${path.sep}`].sort());
    await expect(query(`COPY (SELECT 1) TO '${path.join(paths.temp, '..', 'x.csv')}'`)).rejects.toThrow(/Permission/i);
    expect((await query('SELECT count(*)::INTEGER AS n FROM (SELECT range FROM range(1000) ORDER BY random())')).rows).toEqual([{ n: 1000 }]);
  });

  it('does not follow a link planted where a registered file is read back', async () => {
    const owner = 1;
    const { opened } = await openEngine(owner);
    const secret = path.join(outside, 'secret.csv');
    await writeFile(secret, 'secret');
    await mkdir(opened.filesDir, { recursive: true });
    await symlink(secret, path.join(opened.filesDir, 'lingua_export_link.csv'));
    expect(await failure({ type: 'read-file', owner, engineId: opened.engineId, name: 'lingua_export_link.csv' })).toMatchObject({ message: expect.stringMatching(/ELOOP|symbolic|link/i) });
  });

  it('stops a running query on cancel and keeps the connection usable', async () => {
    const owner = 1;
    const { connectionId, query } = await openEngine(owner);
    const running = query('SELECT count(*) FROM range(100000000000) a');
    await new Promise(resolve => setTimeout(resolve, 200));
    expect(await ok<boolean>({ type: 'cancel', owner, connectionId })).toBe(true);
    await expect(running).rejects.toThrow(/Interrupt/i);
    expect((await query('SELECT 7 AS n')).rows).toEqual([{ n: 7 }]);
  });

  it('caps a materialized result like the WASM preview and still counts every row', async () => {
    const { query } = await openEngine();
    const result = await query('CREATE TABLE t AS SELECT range AS n FROM range(25000); SELECT * FROM t');
    expect(result.rowCount).toBe(25000);
    expect(result.rows).toHaveLength(10_000);
    expect(result.tooLarge).toBe(true);
  });

  it('persists tables in the database file, gives the file to one engine and clears it', async () => {
    const first = await openEngine(1, true);
    expect(first.opened.storageMode).toBe('opfs');
    await first.query('CREATE TABLE kept AS SELECT 1 AS n; CHECKPOINT');
    // A second renderer cannot share the file and works in memory.
    const second = await openEngine(2, true);
    expect(second.opened.storageMode).toBe('memory');
    expect(await failure({ type: 'clear-database', database: pathsFor(1).database })).toMatchObject({ message: 'The SQL database is in use.' });
    expect(await ok<number>({ type: 'database-bytes', database: pathsFor(1).database })).toBeGreaterThan(0);
    await ok({ type: 'terminate', owner: 1, engineId: first.opened.engineId });
    expect(existsSync(pathsFor(1).files)).toBe(false);
    const reopened = await openEngine(1, true);
    expect(reopened.opened.storageMode).toBe('opfs');
    expect((await reopened.query('SELECT n FROM kept')).rows).toEqual([{ n: 1 }]);
    await ok({ type: 'release-owner', owner: 1 });
    await ok({ type: 'clear-database', database: pathsFor(1).database });
    expect(await ok<number>({ type: 'database-bytes', database: pathsFor(1).database })).toBe(0);
  });

  it('closes every engine on dispose, so another process can take the file', async () => {
    const first = await openEngine(1, true);
    await first.query('CREATE TABLE kept AS SELECT 1 AS n');
    await ok({ type: 'dispose' });
    expect(existsSync(pathsFor(1).files)).toBe(false);
    const other = withReplies(createSqlLocalEngine(() => import('@duckdb/node-api'), stringReader));
    const reply = await other.handle({ type: 'open', owner: 2, persist: true, paths: pathsFor(2) });
    expect(reply).toMatchObject({ ok: true, value: { storageMode: 'opfs' } });
    await other.dispose();
  });

  it('keeps the database file usable under the lock: writes, checkpoints and a reopen', async () => {
    const first = await openEngine(1, true);
    await first.query('CREATE TABLE big AS SELECT range AS n, repeat(\'x\', 100) AS pad FROM range(200000)');
    await first.query('CHECKPOINT');
    await ok({ type: 'release-owner', owner: 1 });
    const again = await openEngine(1, true);
    expect((await again.query('SELECT count(*)::INTEGER AS n FROM big')).rows).toEqual([{ n: 200000 }]);
    expect(await readFile(pathsFor(1).database).then(bytes => bytes.byteLength)).toBeGreaterThan(0);
  });
});

describe('native Local SQL engine races', () => {
  it('does not register a stream whose connection closed while DuckDB started it', async () => {
    let release!: (value: unknown) => void;
    const connection = {
      run: async () => undefined,
      runAndReadAll: async () => ({ getRows: () => [['v1.4.3']] }),
      stream: () => new Promise(resolve => (release = resolve)),
      interrupt: vi.fn(),
      closeSync: vi.fn(),
    };
    const instance = { connect: async () => connection, closeSync: vi.fn() };
    const fake = withReplies(createSqlLocalEngine(async () => ({ DuckDBInstance: { create: async () => instance } }) as never));
    const send = (body: Body) => fake.handle(body);
    const opened = await send({ type: 'open', owner: 1, persist: false, paths: pathsFor(1) });
    const engineId = (opened as { value: SqlLocalOpened }).value.engineId;
    const connectionId = (await send({ type: 'connect', owner: 1, engineId }) as { value: string }).value;
    const streaming = send({ type: 'stream', owner: 1, connectionId, sql: 'SELECT 1' });
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    const closing = send({ type: 'close-connection', owner: 1, connectionId });
    release({ columnNames: () => ['n'], columnTypes: () => [{ typeId: 4 }] });
    expect(await streaming).toMatchObject({ ok: false, error: { message: 'The SQL connection is closed.' } });
    expect(await closing).toMatchObject({ ok: true });
    await fake.dispose();
  });
});

describe('resolveDuckDbStringReader', () => {
  it('resolves data_chunk_get_vector and vector_get_string_data from installed @duckdb/node-api', () => {
    const reader = resolveDuckDbStringReader();
    expect(reader).toBeDefined();
    expect(reader?.getVector).toBeTypeOf('function');
    expect(reader?.getStringData).toBeTypeOf('function');
  });

  it('returns undefined when resolution throws or the binding export is missing', () => {
    expect(
      resolveDuckDbStringReader({
        resolve: () => {
          throw new Error('missing package');
        },
      })
    ).toBeUndefined();
    expect(
      resolveDuckDbStringReader({
        resolve: () => '/fake/node-api.js',
        loadBindings: () => ({ data_chunk_get_vector: () => null }),
      })
    ).toBeUndefined();
  });

  it('logs a one-time warning when default binding resolution fails', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.resetModules();
    vi.doMock('node:module', () => ({
      createRequire: () => ({
        resolve: () => {
          throw new Error('missing');
        },
      }),
    }));
    try {
      const fresh = await import('../../../src/main/sqlLocal/stringReader');
      expect(fresh.resolveDuckDbStringReader()).toBeUndefined();
      expect(fresh.resolveDuckDbStringReader()).toBeUndefined();
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith(
        '[sqlLocal] DuckDB vector_get_string_data binding unavailable; falling back to vector.getItem()'
      );
    } finally {
      vi.doUnmock('node:module');
      vi.resetModules();
      warn.mockRestore();
    }
  });
});
