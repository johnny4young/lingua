/**
 * HTTP response assertions. Pure tests for the assertion model:
 * per-source extraction, every comparator, the runAssertions reducer,
 * and persistence round-tripping through parseHttpRequest.
 */

import { describe, expect, it } from 'vitest';
import {
  createBlankAssertion,
  evaluateAssertion,
  runAssertions,
} from '../../src/shared/httpWorkspaceAssertions';
import { parseHttpRequest } from '../../src/shared/httpWorkspacePersistence';
import {
  createBlankHttpRequest,
  type HttpAssertion,
  type HttpResponseV1,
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
    body: JSON.stringify({ data: { token: 'abc.def', count: 3 }, items: [{ id: 'i-0' }] }),
    contentType: 'application/json',
    sizeBytes: 80,
    durationMs: 42,
    tooLarge: false,
    redactedHeaders: [],
    recordedAt: '2026-07-17T00:00:00.000Z',
    ...overrides,
  };
}

function assertion(overrides: Partial<HttpAssertion> = {}): HttpAssertion {
  return { ...createBlankAssertion(), id: 'a1', ...overrides };
}

describe('evaluateAssertion', () => {
  it('status equals', () => {
    expect(
      evaluateAssertion(response(), assertion({ source: 'status', comparator: 'equals', expected: '201' })).pass
    ).toBe(true);
    expect(
      evaluateAssertion(response(), assertion({ source: 'status', comparator: 'equals', expected: '200' })).pass
    ).toBe(false);
  });

  it('header exists / not-exists', () => {
    expect(
      evaluateAssertion(response(), assertion({ source: 'header', path: 'x-request-id', comparator: 'exists' })).pass
    ).toBe(true);
    expect(
      evaluateAssertion(response(), assertion({ source: 'header', path: 'x-missing', comparator: 'not-exists' })).pass
    ).toBe(true);
  });

  it('body-json path contains + equals + reports the actual value', () => {
    const contains = evaluateAssertion(
      response(),
      assertion({ source: 'body-json', path: 'data.token', comparator: 'contains', expected: 'abc' })
    );
    expect(contains.pass).toBe(true);
    expect(contains.actual).toBe('abc.def');
    expect(
      evaluateAssertion(response(), assertion({ source: 'body-json', path: 'data.count', comparator: 'equals', expected: '3' })).pass
    ).toBe(true);
  });

  it('response-time less-than / greater-than reads durationMs', () => {
    expect(
      evaluateAssertion(response({ durationMs: 42 }), assertion({ source: 'response-time', comparator: 'less-than', expected: '100' })).pass
    ).toBe(true);
    expect(
      evaluateAssertion(response({ durationMs: 250 }), assertion({ source: 'response-time', comparator: 'less-than', expected: '100' })).pass
    ).toBe(false);
    expect(
      evaluateAssertion(response({ durationMs: 250 }), assertion({ source: 'response-time', comparator: 'greater-than', expected: '100' })).pass
    ).toBe(true);
  });

  it('numeric comparators fail cleanly on non-numeric actual/expected', () => {
    expect(
      evaluateAssertion(response(), assertion({ source: 'body-json', path: 'data.token', comparator: 'less-than', expected: '5' })).pass
    ).toBe(false);
  });

  it('not-equals passes on a miss (null actual)', () => {
    expect(
      evaluateAssertion(response(), assertion({ source: 'body-json', path: 'nope.missing', comparator: 'not-equals', expected: 'x' })).pass
    ).toBe(true);
  });

  it('evaluates equals, not-equals, contains, less-than, and greater-than on integers past 2^53', () => {
    const res = response({ body: '{"order":{"id":1234567890123456789},"price":10.50}' });
    const eq = evaluateAssertion(
      res,
      assertion({ source: 'body-json', path: 'order.id', comparator: 'equals', expected: '1234567890123456789' })
    );
    expect(eq).toMatchObject({ pass: true, actual: '1234567890123456789' });
    expect(
      evaluateAssertion(
        res,
        assertion({ source: 'body-json', path: 'order.id', comparator: 'not-equals', expected: '1234567890123456790' })
      ).pass
    ).toBe(true);
    expect(
      evaluateAssertion(
        res,
        assertion({ source: 'body-json', path: 'order.id', comparator: 'contains', expected: '6789' })
      ).pass
    ).toBe(true);
    expect(
      evaluateAssertion(
        res,
        assertion({ source: 'body-json', path: 'order.id', comparator: 'less-than', expected: '1234567890123456790' })
      ).pass
    ).toBe(true);
    expect(
      evaluateAssertion(
        res,
        assertion({ source: 'body-json', path: 'order.id', comparator: 'less-than', expected: '1234567890123456790.0' })
      ).pass
    ).toBe(true);
    expect(
      evaluateAssertion(
        res,
        assertion({ source: 'body-json', path: 'order.id', comparator: 'greater-than', expected: '1234567890123456788' })
      ).pass
    ).toBe(true);
    expect(
      evaluateAssertion(
        res,
        assertion({ source: 'body-json', path: 'price', comparator: 'equals', expected: '10.5' })
      ).pass
    ).toBe(true);
  });

  it('evaluates exact arbitrary-decimal <, >, equals, and not-equals without IEEE-754 loss', () => {
    const res = response({
      body: JSON.stringify({
        strZip: '00123',
      }).replace(
        '}',
        ',"big":1234567890123456789,"safePlusOne":9007199254740993,"safePlusOneDot":9007199254740993.0,"tiny":1.00000000000000001,"underflow":1e-400,"negUnderflow":-1e-400,"huge":1e309,"negHuge":-1e310,"negBig":-1234567890123456789.5,"negZero":-0,"overflow":1e400,"longFrac":0.100000000000000005550,"giant":1e999999999998}'
      ),
    });

    expect(
      evaluateAssertion(
        res,
        assertion({ source: 'body-json', path: 'big', comparator: 'less-than', expected: '1234567890123456789.5' })
      ).pass
    ).toBe(true);
    expect(
      evaluateAssertion(
        res,
        assertion({ source: 'body-json', path: 'safePlusOne', comparator: 'greater-than', expected: '9007199254740992.5' })
      ).pass
    ).toBe(true);
    expect(
      evaluateAssertion(
        res,
        assertion({ source: 'body-json', path: 'tiny', comparator: 'greater-than', expected: '1' })
      ).pass
    ).toBe(true);
    expect(
      evaluateAssertion(
        res,
        assertion({ source: 'body-json', path: 'underflow', comparator: 'greater-than', expected: '0' })
      ).pass
    ).toBe(true);
    expect(
      evaluateAssertion(
        res,
        assertion({ source: 'body-json', path: 'negUnderflow', comparator: 'less-than', expected: '0' })
      ).pass
    ).toBe(true);
    expect(
      evaluateAssertion(
        res,
        assertion({ source: 'body-json', path: 'huge', comparator: 'less-than', expected: '1e310' })
      ).pass
    ).toBe(true);
    expect(
      evaluateAssertion(
        res,
        assertion({ source: 'body-json', path: 'negHuge', comparator: 'less-than', expected: '-1e309' })
      ).pass
    ).toBe(true);
    expect(
      evaluateAssertion(
        res,
        assertion({ source: 'body-json', path: 'big', comparator: 'less-than', expected: '+1234567890123456790' })
      ).pass
    ).toBe(true);
    expect(
      evaluateAssertion(
        res,
        assertion({ source: 'body-json', path: 'negBig', comparator: 'less-than', expected: '-1234567890123456789' })
      ).pass
    ).toBe(true);
    expect(
      evaluateAssertion(
        res,
        assertion({ source: 'body-json', path: 'negZero', comparator: 'less-than', expected: '0' })
      ).pass
    ).toBe(false);
    expect(
      evaluateAssertion(
        res,
        assertion({ source: 'body-json', path: 'negZero', comparator: 'greater-than', expected: '0' })
      ).pass
    ).toBe(false);
    expect(
      evaluateAssertion(
        res,
        assertion({ source: 'body-json', path: 'giant', comparator: 'less-than', expected: '1e999999999999' })
      ).pass
    ).toBe(true);
    expect(
      evaluateAssertion(
        res,
        assertion({ source: 'body-json', path: 'big', comparator: 'less-than', expected: 'not-a-number' })
      ).pass
    ).toBe(false);
    expect(
      evaluateAssertion(
        res,
        assertion({ source: 'body-json', path: 'big', comparator: 'greater-than', expected: 'Infinity' })
      ).pass
    ).toBe(false);

    // Precision-losing equivalent JSON number spellings match on equals / not-equals
    expect(
      evaluateAssertion(
        res,
        assertion({ source: 'body-json', path: 'safePlusOneDot', comparator: 'equals', expected: '9007199254740993' })
      ).pass
    ).toBe(true);
    expect(
      evaluateAssertion(
        res,
        assertion({ source: 'body-json', path: 'safePlusOneDot', comparator: 'not-equals', expected: '9007199254740993' })
      ).pass
    ).toBe(false);
    expect(
      evaluateAssertion(
        res,
        assertion({ source: 'body-json', path: 'overflow', comparator: 'equals', expected: '1E+400' })
      ).pass
    ).toBe(true);
    expect(
      evaluateAssertion(
        res,
        assertion({ source: 'body-json', path: 'longFrac', comparator: 'equals', expected: '0.10000000000000000555' })
      ).pass
    ).toBe(true);

    // JSON strings keep exact text equality and are never coerced numerically
    expect(
      evaluateAssertion(
        res,
        assertion({ source: 'body-json', path: 'strZip', comparator: 'equals', expected: '123' })
      ).pass
    ).toBe(false);
  });
});

describe('runAssertions', () => {
  it('skips disabled rows and preserves order', () => {
    const results = runAssertions(response(), [
      assertion({ id: 'a', source: 'status', comparator: 'equals', expected: '201' }),
      assertion({ id: 'b', enabled: false, source: 'status', comparator: 'equals', expected: '500' }),
      assertion({ id: 'c', source: 'header', path: 'x-request-id', comparator: 'equals', expected: 'req-42' }),
    ]);
    expect(results.map((r) => r.id)).toEqual(['a', 'c']);
    expect(results.every((r) => r.pass)).toBe(true);
  });
});

describe('assertions persistence', () => {
  it('round-trips through parseHttpRequest', () => {
    const req = {
      ...createBlankHttpRequest({ id: crypto.randomUUID(), name: 'r' }),
      assertions: [assertion({ source: 'status', comparator: 'equals', expected: '200' })],
    };
    const parsed = parseHttpRequest(JSON.parse(JSON.stringify(req)));
    expect(parsed).not.toBeNull();
    expect(parsed?.assertions).toHaveLength(1);
    expect(parsed?.assertions?.[0]?.comparator).toBe('equals');
  });

  it('rejects a structurally invalid assertion row', () => {
    const req = {
      ...createBlankHttpRequest({ id: crypto.randomUUID(), name: 'r' }),
      assertions: [{ id: 'x', source: 'nope', path: '', comparator: 'equals', expected: '', enabled: true }],
    };
    expect(parseHttpRequest(JSON.parse(JSON.stringify(req)))).toBeNull();
  });

  it('loads a request with no assertions field (back-compat)', () => {
    const req = createBlankHttpRequest({ id: crypto.randomUUID(), name: 'r' });
    const parsed = parseHttpRequest(JSON.parse(JSON.stringify(req)));
    expect(parsed).not.toBeNull();
    expect(parsed?.assertions).toBeUndefined();
  });
});
