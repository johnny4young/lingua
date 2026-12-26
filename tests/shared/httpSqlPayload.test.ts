import { describe, expect, it } from 'vitest';
import {
  canQueryHttpResponseInSql,
  deriveHttpSqlTableName,
  extractHttpSqlPayload,
} from '../../src/shared/httpSqlPayload';
import type { HttpResponseV1 } from '../../src/shared/httpWorkspaceSchema';
import { MAX_IMPORT_BYTES } from '../../src/shared/sqlWorkspace';

function makeResponse(overrides: Partial<HttpResponseV1> = {}): HttpResponseV1 {
  return {
    version: 1,
    kind: 'success',
    status: 200,
    statusText: 'OK',
    url: 'https://api.github.com/repos/duckdb/duckdb/releases',
    finalUrl: 'https://api.github.com/repos/duckdb/duckdb/releases',
    headers: [],
    body: JSON.stringify([{ id: 1, tag_name: 'v2.0.0' }]),
    contentType: 'application/json; charset=utf-8',
    sizeBytes: 34,
    durationMs: 10,
    tooLarge: false,
    redactedHeaders: [],
    recordedAt: '2026-12-04T00:00:00.000Z',
    ...overrides,
  };
}

function decodeJson(bytes: Uint8Array): unknown {
  return JSON.parse(new TextDecoder().decode(bytes));
}

describe('httpSqlPayload', () => {
  it('accepts JSON arrays, wrapped JSON envelopes, single JSON objects, NDJSON, and CSV', () => {
    expect(canQueryHttpResponseInSql(makeResponse())).toBe(true);
    expect(
      canQueryHttpResponseInSql(
        makeResponse({ contentType: 'text/csv', body: 'id,name\n1,Ada\n' })
      )
    ).toBe(true);
    expect(
      canQueryHttpResponseInSql(
        makeResponse({ contentType: 'application/x-ndjson', body: '{"id":1}\n{"id":2}\n' })
      )
    ).toBe(true);
  });

  it('rejects empty arrays/objects, HTML, XML, images, transport errors, and oversized bodies', () => {
    expect(canQueryHttpResponseInSql(makeResponse({ body: '[]' }))).toBe(false);
    expect(canQueryHttpResponseInSql(makeResponse({ body: '{}' }))).toBe(false);
    expect(canQueryHttpResponseInSql(makeResponse({ contentType: 'text/html', body: '<html></html>' }))).toBe(false);
    expect(canQueryHttpResponseInSql(makeResponse({ contentType: 'application/xml', body: '<r/>' }))).toBe(false);
    expect(canQueryHttpResponseInSql(makeResponse({ contentType: 'image/png', body: 'png' }))).toBe(false);
    expect(canQueryHttpResponseInSql(makeResponse({ kind: 'network-error', status: 0 }))).toBe(false);
    expect(canQueryHttpResponseInSql(makeResponse({ sizeBytes: MAX_IMPORT_BYTES + 1 }))).toBe(false);
  });

  it('keeps integers past 2^53 exact in arrays, envelopes and NDJSON', () => {
    const big = '1234567890123456789';
    const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
    for (const res of [
      extractHttpSqlPayload(makeResponse({ body: `[{"id":${big}}]` })),
      extractHttpSqlPayload(makeResponse({ body: `{"data":[{"id":${big}}],"total":1}` })),
      extractHttpSqlPayload(makeResponse({ contentType: 'application/x-ndjson', body: `{"id":${big}}\n{"id":1}` })),
    ]) {
      expect(res.ok && text(res.bytes)).toContain(`"id":${big}`);
    }

    const scalarArray = extractHttpSqlPayload(makeResponse({ body: `[${big}]` }));
    expect(scalarArray.ok).toBe(true);
    if (scalarArray.ok) {
      expect(text(scalarArray.bytes)).toBe(`[{"value":${big}}]`);
    }

    const decimalRow = extractHttpSqlPayload(makeResponse({ body: '[{"ratio":1.0}]' }));
    expect(decimalRow.ok).toBe(true);
    if (decimalRow.ok) {
      expect(text(decimalRow.bytes)).toBe('[{"ratio":1.0}]');
    }

    expect(extractHttpSqlPayload(makeResponse({ body: big }))).toEqual({
      ok: false,
      reason: 'unsupported',
    });
  });

  it('unwraps collection envelopes such as { items: [...] } and { data: [...] }', () => {
    const res = extractHttpSqlPayload(
      makeResponse({
        body: JSON.stringify({
          items: [
            { id: 101, name: 'runtime' },
            { id: 102, name: 'editor' },
          ],
          page: 1,
        }),
      })
    );
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.format).toBe('json');
    expect(res.unwrappedKey).toBe('items');
    expect(decodeJson(res.bytes)).toEqual([
      { id: 101, name: 'runtime' },
      { id: 102, name: 'editor' },
    ]);
  });

  it('wraps a single JSON object into a 1-row array and rejects { items: [] } as empty-rows', () => {
    const single = extractHttpSqlPayload(
      makeResponse({ body: JSON.stringify({ status: 'healthy', uptime: 99.9 }) })
    );
    expect(single.ok).toBe(true);
    if (single.ok) {
      expect(decodeJson(single.bytes)).toEqual([{ status: 'healthy', uptime: 99.9 }]);
    }

    const emptyEnvelope = extractHttpSqlPayload(
      makeResponse({ body: JSON.stringify({ items: [], total: 0, page: 1 }) })
    );
    expect(emptyEnvelope).toEqual({ ok: false, reason: 'empty-rows' });

    const primitiveArray = extractHttpSqlPayload(
      makeResponse({ body: JSON.stringify(['alpha', 'beta']) })
    );
    expect(primitiveArray.ok).toBe(true);
    if (primitiveArray.ok) {
      expect(decodeJson(primitiveArray.bytes)).toEqual([{ value: 'alpha' }, { value: 'beta' }]);
    }

    expect(extractHttpSqlPayload(makeResponse({ body: '{"broken": ' }))).toEqual({
      ok: false,
      reason: 'unsupported',
    });
    expect(extractHttpSqlPayload(makeResponse({ tooLarge: true }))).toEqual({
      ok: false,
      reason: 'too-large',
    });
  });

  it('parses NDJSON lines into a clean JSON array and passes CSV bytes directly', () => {
    const ndjson = extractHttpSqlPayload(
      makeResponse({
        contentType: 'application/x-ndjson',
        body: '{"event":"open","n":1}\n{"event":"close","n":2}\n',
      })
    );
    expect(ndjson.ok).toBe(true);
    if (ndjson.ok) {
      expect(ndjson.format).toBe('json');
      expect(decodeJson(ndjson.bytes)).toEqual([
        { event: 'open', n: 1 },
        { event: 'close', n: 2 },
      ]);
    }

    const csv = extractHttpSqlPayload(
      makeResponse({ contentType: 'text/csv', body: 'city,orders\nCali,12\n' })
    );
    expect(csv.ok).toBe(true);
    if (csv.ok) {
      expect(csv.format).toBe('csv');
      expect(new TextDecoder().decode(csv.bytes)).toBe('city,orders\nCali,12');
    }
  });

  it('derives clean table names from saved request names or URL path segments', () => {
    expect(
      deriveHttpSqlTableName({
        requestName: 'DuckDB Releases',
        url: 'https://api.github.com/repos/duckdb/duckdb/releases',
      })
    ).toBe('duckdb_releases');

    expect(
      deriveHttpSqlTableName({
        requestName: 'Untitled request',
        url: 'https://api.github.com/repos/duckdb/duckdb/releases',
      })
    ).toBe('releases');

    expect(
      deriveHttpSqlTableName({
        requestName: '',
        url: 'https://api.example.com/v2/orders/42',
      })
    ).toBe('orders');

    // Malformed percent-encoding in one segment does not abort URL path derivation
    expect(
      deriveHttpSqlTableName({
        requestName: '',
        url: 'https://api.example.com/%E0%A4%A/customers',
      })
    ).toBe('customers');
  });
});
