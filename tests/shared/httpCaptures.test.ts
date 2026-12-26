/**
 * HTTP request chaining. Pure tests for the capture model:
 * extraction per source, the apply-rules reducer, and persistence
 * round-tripping through parseHttpRequest.
 */

import { describe, expect, it, vi } from 'vitest';
import {
  applyCaptureRules,
  createBlankCaptureRule,
  extractCaptureValue,
  readJsonPath,
} from '../../src/shared/httpWorkspaceCaptures';
import { parseHttpRequest } from '../../src/shared/httpWorkspacePersistence';
import type {
  HttpCaptureRule,
  HttpResponseV1,
} from '../../src/shared/httpWorkspaceSchema';

function response(overrides: Partial<HttpResponseV1> = {}): HttpResponseV1 {
  return {
    version: 1,
    kind: 'success',
    status: 201,
    statusText: 'Created',
    url: 'https://api.example.com/login',
    finalUrl: 'https://api.example.com/login',
    headers: [
      { name: 'content-type', value: 'application/json', redacted: false },
      { name: 'X-Request-Id', value: 'req-42', redacted: false },
    ],
    body: JSON.stringify({
      data: { token: 'abc.def', count: 3, ok: true, nested: null },
      items: [{ id: 'i-0' }, { id: 'i-1' }],
    }),
    contentType: 'application/json',
    sizeBytes: 80,
    durationMs: 12,
    tooLarge: false,
    redactedHeaders: [],
    recordedAt: '2026-05-26T00:00:00.000Z',
    ...overrides,
  };
}

function rule(overrides: Partial<HttpCaptureRule> = {}): HttpCaptureRule {
  return {
    id: 'r1',
    source: 'body-json',
    path: 'data.token',
    targetVariable: 'TOKEN',
    enabled: true,
    ...overrides,
  };
}

describe('extractCaptureValue — body-json', () => {
  it('reads a nested string value', () => {
    expect(extractCaptureValue(response(), rule({ path: 'data.token' }))).toBe(
      'abc.def'
    );
  });

  it('stringifies numbers and booleans', () => {
    expect(extractCaptureValue(response(), rule({ path: 'data.count' }))).toBe('3');
    expect(extractCaptureValue(response(), rule({ path: 'data.ok' }))).toBe('true');
  });

  it('reads an array element by both index forms', () => {
    expect(extractCaptureValue(response(), rule({ path: 'items[1].id' }))).toBe(
      'i-1'
    );
    expect(extractCaptureValue(response(), rule({ path: 'items.0.id' }))).toBe(
      'i-0'
    );
  });

  it('returns null for a missing path', () => {
    expect(extractCaptureValue(response(), rule({ path: 'data.nope' }))).toBeNull();
    expect(extractCaptureValue(response(), rule({ path: 'items[9].id' }))).toBeNull();
  });

  it('returns null when the value is an object/array or JSON null', () => {
    expect(extractCaptureValue(response(), rule({ path: 'data' }))).toBeNull();
    expect(extractCaptureValue(response(), rule({ path: 'items' }))).toBeNull();
    expect(extractCaptureValue(response(), rule({ path: 'data.nested' }))).toBeNull();
  });

  it('returns null when the body is not JSON', () => {
    expect(
      extractCaptureValue(response({ body: 'not json' }), rule({ path: 'data.token' }))
    ).toBeNull();
  });

  it('returns null for an empty path', () => {
    expect(extractCaptureValue(response(), rule({ path: '' }))).toBeNull();
  });

  it('captures integers past 2^53 without rounding and canonicalizes lossless numbers', () => {
    const res = response({
      body: '{"order":{"id":1234567890123456789,"neg":-9007199254740993},"price":10.50,"whole":1.0,"sci":1e3}',
    });
    expect(extractCaptureValue(res, rule({ path: 'order.id' }))).toBe('1234567890123456789');
    expect(extractCaptureValue(res, rule({ path: 'order.neg' }))).toBe('-9007199254740993');
    expect(extractCaptureValue(res, rule({ path: 'price' }))).toBe('10.5');
    expect(extractCaptureValue(res, rule({ path: 'whole' }))).toBe('1');
    expect(extractCaptureValue(res, rule({ path: 'sci' }))).toBe('1000');
    expect(extractCaptureValue(res, rule({ path: 'order.id.rawJSON' }))).toBeNull();
  });
});

describe('extractCaptureValue — header + status', () => {
  it('reads a header case-insensitively', () => {
    expect(
      extractCaptureValue(response(), rule({ source: 'header', path: 'x-request-id' }))
    ).toBe('req-42');
  });

  it('returns null for a missing header', () => {
    expect(
      extractCaptureValue(response(), rule({ source: 'header', path: 'x-nope' }))
    ).toBeNull();
  });

  it('reads the numeric status (path ignored)', () => {
    expect(
      extractCaptureValue(response(), rule({ source: 'status', path: '' }))
    ).toBe('201');
  });
});

describe('applyCaptureRules', () => {
  it('collects writes for enabled, targeted, resolving rules only', () => {
    const writes = applyCaptureRules(response(), [
      rule({ id: 'a', path: 'data.token', targetVariable: 'TOKEN' }),
      rule({ id: 'b', path: 'data.token', targetVariable: 'X', enabled: false }),
      rule({ id: 'c', path: 'data.token', targetVariable: '  ' }),
      rule({ id: 'd', path: 'data.miss', targetVariable: 'Y' }),
      rule({ id: 'e', source: 'status', path: '', targetVariable: ' CODE ' }),
    ]);
    expect(writes.map(({ targetVariable, value, rule }) => ({ targetVariable, value, rule: rule.id }))).toEqual([
      { targetVariable: 'TOKEN', value: 'abc.def', rule: 'a' },
      { targetVariable: 'CODE', value: '201', rule: 'e' },
    ]);
  });

  it('returns an empty list when nothing resolves', () => {
    expect(applyCaptureRules(response(), [])).toEqual([]);
  });
});

describe('parseHttpRequest — captures persistence', () => {
  const base = {
    version: 1 as const,
    id: 'req-1',
    name: 'Login',
    method: 'POST' as const,
    url: 'https://api.example.com/login',
    headers: [],
    createdAt: '2026-05-26T00:00:00.000Z',
    updatedAt: '2026-05-26T00:00:00.000Z',
  };

  it('round-trips valid capture rules', () => {
    const captures: HttpCaptureRule[] = [rule()];
    const parsed = parseHttpRequest({ ...base, captures });
    expect(parsed?.captures).toEqual(captures);
  });

  it('is back-compat: absent captures parse to a request without the field', () => {
    const parsed = parseHttpRequest(base);
    expect(parsed).not.toBeNull();
    expect(parsed?.captures).toBeUndefined();
  });

  it('rejects an invalid capture source', () => {
    expect(
      parseHttpRequest({ ...base, captures: [{ ...rule(), source: 'xml-path' }] })
    ).toBeNull();
  });

  it('rejects a non-array captures field', () => {
    expect(parseHttpRequest({ ...base, captures: 'nope' })).toBeNull();
  });
});

describe('createBlankCaptureRule', () => {
  it('produces an enabled body-json rule with empty path/target', () => {
    const blank = createBlankCaptureRule();
    expect(blank).toMatchObject({
      source: 'body-json',
      path: '',
      targetVariable: '',
      enabled: true,
    });
    expect(blank.id.length).toBeGreaterThan(0);
  });
});

describe('JSON path reading', () => {
  it('parses a response body once for every rule read against it, and again for another response', () => {
    const parse = vi.spyOn(JSON, 'parse');
    try {
      const response = { status: 200, headers: [], body: '{"a":{"b":1},"items":[{"id":7}]}' };
      const rule = (path: string) => ({ ...createBlankCaptureRule(), source: 'body-json' as const, path });
      expect(extractCaptureValue(response, rule('a.b'))).toBe('1');
      expect(extractCaptureValue(response, rule('items[0].id'))).toBe('7');
      expect(extractCaptureValue(response, rule('items.length'))).toBe('1');
      expect(parse).toHaveBeenCalledTimes(1);
      extractCaptureValue({ ...response }, rule('a.b'));
      expect(parse).toHaveBeenCalledTimes(2);
    } finally {
      parse.mockRestore();
    }
  });

  it('reads a typed value and tells a miss from a null', () => {
    const root = { next: null, list: [1, 2], nested: { x: 'y' } };
    expect(readJsonPath(root, 'next')).toEqual({ found: true, value: null });
    expect(readJsonPath(root, 'nested')).toEqual({ found: true, value: { x: 'y' } });
    expect(readJsonPath(root, 'list[1]')).toEqual({ found: true, value: 2 });
    expect(readJsonPath(root, 'gone')).toEqual({ found: false });
    expect(readJsonPath(root, 'nested.x.y')).toEqual({ found: false });
    expect(readJsonPath(root, 'constructor')).toEqual({ found: false });
  });
});
