/**
 * `httpResponseCapsule.ts` mapping rules.
 *
 * Pinned coverage:
 *   - 2xx → capsule status 'success'.
 *   - 4xx / 5xx → 'error'.
 *   - network-error / cors-error → 'error'.
 *   - timeout → 'timeout'.
 *   - `environment.runner === 'http-client'`.
 *   - `tab.language === 'http'`.
 *   - Source content is a deterministic serialization (method + URL +
 *     sorted headers + body).
 */

import { describe, expect, it } from 'vitest';
import { buildHttpResponseCapsule } from '../../../src/renderer/runtime/httpResponseCapsule';
import {
  createBlankHttpRequest,
  type HttpRequestV1,
  type HttpResponseV1,
} from '../../../src/shared/httpWorkspace';

function makeReq(overrides: Partial<HttpRequestV1> = {}): HttpRequestV1 {
  return {
    ...createBlankHttpRequest({
      id: 'r1',
      now: '2026-05-26T00:00:00.000Z',
      name: 'My request',
    }),
    method: 'POST',
    url: 'https://example.com/api',
    ...overrides,
  };
}

function makeRes(overrides: Partial<HttpResponseV1> = {}): HttpResponseV1 {
  return {
    version: 1,
    kind: 'success',
    status: 200,
    statusText: 'OK',
    url: 'https://example.com/api',
    finalUrl: 'https://example.com/api',
    headers: [],
    body: '{}',
    contentType: 'application/json',
    sizeBytes: 2,
    durationMs: 100,
    tooLarge: false,
    redactedHeaders: [],
    recordedAt: '2026-05-26T00:00:00.000Z',
    ...overrides,
  };
}

describe('buildHttpResponseCapsule (HTTP capsule bridge)', () => {
  const ARGS = {
    appVersion: '0.4.0',
    requestName: 'My request',
    platform: 'web' as const,
  };

  it('maps 2xx response to capsule status "success"', async () => {
    const capsule = await buildHttpResponseCapsule({
      ...ARGS,
      request: makeReq(),
      response: makeRes({ status: 200, kind: 'success' }),
    });
    expect(capsule.result.status).toBe('success');
  });

  it('maps 4xx response to capsule status "error"', async () => {
    const capsule = await buildHttpResponseCapsule({
      ...ARGS,
      request: makeReq(),
      response: makeRes({ status: 404, kind: 'client-error' }),
    });
    expect(capsule.result.status).toBe('error');
  });

  it('maps 5xx response to capsule status "error"', async () => {
    const capsule = await buildHttpResponseCapsule({
      ...ARGS,
      request: makeReq(),
      response: makeRes({ status: 500, kind: 'server-error' }),
    });
    expect(capsule.result.status).toBe('error');
  });

  it('maps network-error to "error"', async () => {
    const capsule = await buildHttpResponseCapsule({
      ...ARGS,
      request: makeReq(),
      response: makeRes({
        status: 0,
        kind: 'network-error',
        errorMessage: 'Failed to fetch',
      }),
    });
    expect(capsule.result.status).toBe('error');
    expect(capsule.result.stderr).toBe('Failed to fetch');
  });

  it('maps timeout to capsule status "timeout"', async () => {
    const capsule = await buildHttpResponseCapsule({
      ...ARGS,
      request: makeReq(),
      response: makeRes({ status: 0, kind: 'timeout' }),
    });
    expect(capsule.result.status).toBe('timeout');
  });

  it('pins tab.language and environment.runner', async () => {
    const capsule = await buildHttpResponseCapsule({
      ...ARGS,
      request: makeReq(),
      response: makeRes(),
    });
    expect(capsule.tab.language).toBe('http');
    expect(capsule.environment.runner).toBe('http-client');
  });

  it('serializes headers in lexicographic order (content-hash stability)', async () => {
    const capsule = await buildHttpResponseCapsule({
      ...ARGS,
      request: makeReq({
        headers: [
          { name: 'Z-Last', value: 'z', enabled: true },
          { name: 'A-First', value: 'a', enabled: true },
        ],
      }),
      response: makeRes(),
    });
    const aIdx = capsule.source.content.indexOf('A-First: a');
    const zIdx = capsule.source.content.indexOf('Z-Last: z');
    expect(aIdx).toBeGreaterThan(-1);
    expect(zIdx).toBeGreaterThan(aIdx);
  });

  it('redacts sensitive header values in source.content', async () => {
    const capsule = await buildHttpResponseCapsule({
      ...ARGS,
      request: makeReq({
        headers: [
          {
            name: 'Authorization',
            value: 'Bearer sk-secret-token',
            enabled: true,
          },
          { name: 'X-Custom-Token', value: 'plain-text', enabled: true },
        ],
      }),
      response: makeRes(),
      userSensitiveHeaders: ['x-custom-token'],
    });
    // Baseline name (Authorization) — value redacted regardless of user list.
    expect(capsule.source.content).toContain('Authorization: <redacted>');
    expect(capsule.source.content).not.toContain('Bearer sk-secret-token');
    // User-added name — value redacted because the user listed it.
    expect(capsule.source.content).toContain('X-Custom-Token: <redacted>');
    expect(capsule.source.content).not.toContain('plain-text');
  });

  it('redacts an apiKey auth value even under a CUSTOM header name not in any list (leak regression)', async () => {
    const capsule = await buildHttpResponseCapsule({
      ...ARGS,
      request: makeReq({
        auth: {
          kind: 'apiKey',
          apiKeyHeader: 'X-Custom-Auth',
          apiKeyValue: 'super-secret-key',
        },
      }),
      response: makeRes(),
      // The user did NOT list X-Custom-Auth as sensitive — the auth
      // injection must redact it on its own.
      userSensitiveHeaders: [],
    });
    expect(capsule.source.content).toContain('X-Custom-Auth: <redacted>');
    expect(capsule.source.content).not.toContain('super-secret-key');
  });

  it('redacts a Bearer token injected via the Auth tab (no manual header row)', async () => {
    const capsule = await buildHttpResponseCapsule({
      ...ARGS,
      request: makeReq({
        auth: { kind: 'bearer', token: 'sk-bearer-secret' },
      }),
      response: makeRes(),
      userSensitiveHeaders: [],
    });
    expect(capsule.source.content).toContain('Authorization: <redacted>');
    expect(capsule.source.content).not.toContain('sk-bearer-secret');
  });

  it('redacts only secret query values and leaves the rest of the URL byte-identical', async () => {
    const url = 'https://u:pw@api.example.com/v1/{{id}}?q=a b&API_KEY=sk_live_1&page=%7B1%7D&sig=x#top';
    const capsule = await buildHttpResponseCapsule({ ...ARGS, request: makeReq({ url }), response: makeRes() });
    expect(capsule.source.content).toContain(
      'POST https://u:<redacted>@api.example.com/v1/{{id}}?q=a b&API_KEY=<redacted>&page=%7B1%7D&sig=<redacted>#top'
    );
    const plain = 'https://example.com/{{id}}?q=a b';
    const untouched = await buildHttpResponseCapsule({ ...ARGS, request: makeReq({ url: plain }), response: makeRes() });
    expect(untouched.source.content).toContain(`POST ${plain}`);
  });

  it('redacts secrets in the error message it keeps as stderr', async () => {
    const capsule = await buildHttpResponseCapsule({
      ...ARGS,
      request: makeReq(),
      response: makeRes({ kind: 'network-error', body: '', errorMessage: 'fetch failed: https://h/x?access_token=tok_123 (Bearer abcdefghijk)' }),
    });
    expect(capsule.result.stderr).not.toContain('tok_123');
    expect(capsule.result.stderr).not.toContain('abcdefghijk');
    expect(capsule.result.stderr).toContain('access_token=<redacted>');
  });

  it('blanks vendor-prefixed presigned URL signatures, credentials, and tokens in request URLs and error stderr', async () => {
    const presigned =
      'https://bucket.s3.amazonaws.com/obj?X-Amz-Credential=AKIAEXAMPLE&X-Amz-Security-Token=sts-1&X-Amz-Signature=abc123sig&X-Goog-Signature=goog-sig&private_token=glpat-xyz&page=2';
    const capsule = await buildHttpResponseCapsule({
      ...ARGS,
      request: makeReq({ url: presigned }),
      response: makeRes({ kind: 'network-error', body: '', errorMessage: `GET ${presigned} failed` }),
    });
    for (const secret of ['AKIAEXAMPLE', 'sts-1', 'abc123sig', 'goog-sig', 'glpat-xyz']) {
      expect(capsule.source.content).not.toContain(secret);
      expect(capsule.result.stderr).not.toContain(secret);
    }
    expect(capsule.source.content).toContain('page=2');
    expect(capsule.source.content).toContain('X-Amz-Signature=<redacted>');
    expect(capsule.result.stderr).toContain('X-Amz-Signature=<redacted>');
  });

  it('hides a URL password that itself contains @ in the request URL and in stderr', async () => {
    const url = 'https://user:p@ssw0rd@api.example.com/v1';
    const capsule = await buildHttpResponseCapsule({
      ...ARGS,
      request: makeReq({ url }),
      response: makeRes({ kind: 'network-error', body: '', errorMessage: `connect failed for ${url}` }),
    });
    expect(capsule.source.content).not.toContain('ssw0rd');
    expect(capsule.result.stderr).not.toContain('ssw0rd');
    expect(capsule.source.content).toContain('https://user:<redacted>@api.example.com/v1');
  });

  it('redacts a large unbroken error text in linear time', async () => {
    const huge = 'ab-'.repeat(80_000) + 'a'.repeat(80_000);
    const started = performance.now();
    await buildHttpResponseCapsule({
      ...ARGS,
      request: makeReq(),
      response: makeRes({ kind: 'network-error', body: '', errorMessage: huge }),
    });
    expect(performance.now() - started).toBeLessThan(1_000);
  });
});
