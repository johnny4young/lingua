/**
 * Exhaustive coverage of the HTTP environment engine.
 *
 * The privacy-critical functions (`maskSecretsForCapsule`,
 * `collectSecretResolvedValues`, `maskSecretValuesInResponse`) get the
 * heaviest coverage: a leaked secret is the worst failure mode for this
 * slice.
 */

import { describe, expect, it } from 'vitest';
import {
  collectSecretResolvedValues,
  createBlankHttpEnvironment,
  createEnvVariable,
  findResolvedVariables,
  findUnresolvedVariables,
  httpUrlState,
  interpolateRequest,
  interpolateString,
  looksSecret,
  looksSecretValue,
  maskSecretsForCapsule,
  maskSecretValuesInResponse,
  maskSecretValuesInText,
  parseHttpEnvironment,
  splitVariableTokens,
  toExportableEnvironment,
  type HttpEnvironmentV1,
  type HttpEnvVariableV1,
} from '../../src/shared/httpEnvironment';
import {
  createBlankHttpRequest,
  type HttpRequestAuth,
  type HttpRequestV1,
  type HttpResponseV1,
} from '../../src/shared/httpWorkspace';

/**
 * Build a variable row from `{key, value, secret}` with a deterministic
 * opaque id (`HttpEnvVariableV1.id`). Tests assert on
 * key/value/secret semantics, not the opaque id, so a stable synthetic id
 * keeps the literals readable.
 */
function vars(
  rows: Array<Omit<HttpEnvVariableV1, 'id'>>
): HttpEnvVariableV1[] {
  return rows.map((row, i) => ({ id: `v${i}`, ...row }));
}

function env(
  variables: Array<Omit<HttpEnvVariableV1, 'id'>>,
  overrides: Partial<HttpEnvironmentV1> = {}
): HttpEnvironmentV1 {
  return {
    version: 1,
    id: 'env-1',
    name: 'Dev',
    variables: vars(variables),
    createdAt: '2026-06-16T00:00:00.000Z',
    updatedAt: '2026-06-16T00:00:00.000Z',
    ...overrides,
  };
}

function req(overrides: Partial<HttpRequestV1> = {}): HttpRequestV1 {
  return {
    ...createBlankHttpRequest({ id: 'r1', now: '2026-06-16T00:00:00.000Z' }),
    method: 'GET',
    url: 'https://{{host}}/users',
    ...overrides,
  };
}

function resp(overrides: Partial<HttpResponseV1> = {}): HttpResponseV1 {
  return {
    version: 1,
    kind: 'success',
    status: 200,
    statusText: 'OK',
    url: 'https://api.example.com/users',
    finalUrl: 'https://api.example.com/users',
    headers: [],
    body: '',
    contentType: 'application/json',
    sizeBytes: 0,
    durationMs: 1,
    tooLarge: false,
    redactedHeaders: [],
    recordedAt: '2026-06-16T00:00:00.000Z',
    ...overrides,
  };
}

describe('interpolateString', () => {
  it('replaces a known token with its value', () => {
    const lookup = new Map([['host', 'api.example.com']]);
    expect(interpolateString('https://{{host}}/x', lookup)).toBe(
      'https://api.example.com/x'
    );
  });

  it('tolerates inner whitespace around the key', () => {
    const lookup = new Map([['host', 'api.example.com']]);
    expect(interpolateString('https://{{  host  }}/x', lookup)).toBe(
      'https://api.example.com/x'
    );
  });

  it('leaves an unknown token verbatim', () => {
    const lookup = new Map([['host', 'api.example.com']]);
    expect(interpolateString('{{host}}/{{missing}}', lookup)).toBe(
      'api.example.com/{{missing}}'
    );
  });

  it('is single-pass: a value containing {{other}} is NOT recursively expanded', () => {
    const lookup = new Map([
      ['a', '{{b}}'],
      ['b', 'SHOULD_NOT_APPEAR'],
    ]);
    expect(interpolateString('{{a}}', lookup)).toBe('{{b}}');
  });

  it('does not loop on a self-referential value', () => {
    const lookup = new Map([['a', '{{a}}']]);
    expect(interpolateString('{{a}}', lookup)).toBe('{{a}}');
  });

  it('returns empty input unchanged', () => {
    expect(interpolateString('', new Map())).toBe('');
  });
});

describe('interpolateRequest (outbound — resolves ALL vars)', () => {
  it('resolves url, enabled + disabled header values, and body content', () => {
    const e = env([
      { key: 'host', value: 'api.example.com', secret: false },
      { key: 'token', value: 'sk-live-123', secret: true },
      { key: 'name', value: 'Ada', secret: false },
    ]);
    const r = req({
      url: 'https://{{host}}/users',
      headers: [
        { name: 'Authorization', value: 'Bearer {{token}}', enabled: true },
        { name: 'X-Off', value: '{{host}}', enabled: false },
      ],
      method: 'POST',
      body: { kind: 'json', content: '{"name":"{{name}}"}' },
    });
    const out = interpolateRequest(r, e);
    expect(out.url).toBe('https://api.example.com/users');
    // Secret resolves on the OUTBOUND request (it must reach the wire).
    expect(out.headers[0]?.value).toBe('Bearer sk-live-123');
    // Disabled rows are still interpolated structurally (they just are
    // not sent — composeRequestHeaders drops them).
    expect(out.headers[1]?.value).toBe('api.example.com');
    expect(out.body?.content).toBe('{"name":"Ada"}');
    // version / id pins preserved.
    expect(out.version).toBe(1);
    expect(out.id).toBe('r1');
  });

  it('returns the request unchanged when env is null', () => {
    const r = req({ url: 'https://{{host}}/x' });
    const out = interpolateRequest(r, null);
    expect(out.url).toBe('https://{{host}}/x');
    expect(out).not.toBe(r); // structurally cloned
  });
});

// ---------------------------------------------------------------------------
// Auth is a first-class env surface.
// ---------------------------------------------------------------------------

describe('auth interpolation ', () => {
  function authReq(auth: HttpRequestAuth): HttpRequestV1 {
    return req({ url: 'https://api.example.com', auth });
  }

  it('interpolateRequest resolves the bearer token (outbound)', () => {
    const e = env([{ key: 'token', value: 'sk-live-123', secret: false }]);
    const out = interpolateRequest(
      authReq({ kind: 'bearer', token: 'Bearer-prefix {{token}}' }),
      e
    );
    expect(out.auth?.token).toBe('Bearer-prefix sk-live-123');
    expect(out.auth?.kind).toBe('bearer');
  });

  it('interpolateRequest resolves basic username + password', () => {
    const e = env([
      { key: 'user', value: 'ada', secret: false },
      { key: 'pass', value: 'hunter2', secret: false },
    ]);
    const out = interpolateRequest(
      authReq({ kind: 'basic', username: '{{user}}', password: '{{pass}}' }),
      e
    );
    expect(out.auth?.username).toBe('ada');
    expect(out.auth?.password).toBe('hunter2');
  });

  it('interpolateRequest resolves apiKey header name + value', () => {
    const e = env([
      { key: 'hdr', value: 'X-Custom-Key', secret: false },
      { key: 'val', value: 'abc123', secret: false },
    ]);
    const out = interpolateRequest(
      authReq({ kind: 'apiKey', apiKeyHeader: '{{hdr}}', apiKeyValue: '{{val}}' }),
      e
    );
    expect(out.auth?.apiKeyHeader).toBe('X-Custom-Key');
    expect(out.auth?.apiKeyValue).toBe('abc123');
  });

  it('leaves auth untouched for kind none', () => {
    const e = env([{ key: 'token', value: 'x', secret: false }]);
    const out = interpolateRequest(authReq({ kind: 'none' }), e);
    expect(out.auth).toEqual({ kind: 'none' });
  });

  it('PRIVACY: a SECRET token in the Bearer field resolves OUTBOUND but maskSecretsForCapsule keeps it {{key}}', () => {
    const SECRET = 'sk-live-AUTHSECRET';
    const e = env([{ key: 'token', value: SECRET, secret: true }]);
    const r = authReq({ kind: 'bearer', token: '{{token}}' });

    // Outbound: the resolved secret MUST reach the wire to authenticate.
    const outbound = interpolateRequest(r, e);
    expect(outbound.auth?.token).toBe(SECRET);

    // Capsule-safe: the secret stays a placeholder — never the resolved value.
    const masked = maskSecretsForCapsule(r, e);
    expect(masked.auth?.token).toBe('{{token}}');
    expect(JSON.stringify(masked)).not.toContain(SECRET);
  });

  it('PRIVACY: a SECRET basic password is masked in the capsule but resolved outbound', () => {
    const SECRET = 'p@ss-SECRET';
    const e = env([{ key: 'pw', value: SECRET, secret: true }]);
    const r = authReq({ kind: 'basic', username: 'ada', password: '{{pw}}' });
    expect(interpolateRequest(r, e).auth?.password).toBe(SECRET);
    const masked = maskSecretsForCapsule(r, e);
    expect(masked.auth?.password).toBe('{{pw}}');
    expect(JSON.stringify(masked)).not.toContain(SECRET);
  });

  it('findUnresolvedVariables scans auth fields when present', () => {
    const e = env([{ key: 'known', value: 'x', secret: false }]);
    const r = authReq({
      kind: 'apiKey',
      apiKeyHeader: '{{known}}',
      apiKeyValue: '{{missingAuthVar}}',
    });
    expect(findUnresolvedVariables(r, e)).toEqual(['missingAuthVar']);
  });

  it('findResolvedVariables scans auth fields when present', () => {
    const e = env([
      { key: 'token', value: 'x', secret: true },
      { key: 'unused', value: 'y', secret: false },
    ]);
    const r = authReq({ kind: 'bearer', token: '{{token}}' });
    expect(findResolvedVariables(r, e)).toEqual(['token']);
  });

  it('does NOT scan auth fields for kind none', () => {
    const r = authReq({ kind: 'none', token: '{{ghost}}' });
    expect(findUnresolvedVariables(r, null)).toEqual([]);
  });
});

describe('findUnresolvedVariables', () => {
  it('collects distinct missing tokens in first-seen order, deduped', () => {
    const e = env([{ key: 'host', value: 'x', secret: false }]);
    const r = req({
      url: 'https://{{host}}/{{a}}/{{b}}',
      headers: [{ name: 'X', value: '{{a}} {{c}}', enabled: true }],
    });
    expect(findUnresolvedVariables(r, e)).toEqual(['a', 'b', 'c']);
  });

  it('treats an empty-valued binding as resolved (bound, just blank)', () => {
    const e = env([{ key: 'host', value: '', secret: false }]);
    expect(findUnresolvedVariables(req({ url: '{{host}}' }), e)).toEqual([]);
  });

  it('ignores disabled header rows', () => {
    const e = env([]);
    const r = req({
      url: 'https://example.com',
      headers: [{ name: 'X', value: '{{secretish}}', enabled: false }],
    });
    expect(findUnresolvedVariables(r, e)).toEqual([]);
  });

  it('with env null, ALL referenced tokens are unresolved', () => {
    const r = req({
      url: 'https://{{host}}/{{path}}',
      method: 'POST',
      body: { kind: 'text', content: '{{bodyvar}}' },
    });
    expect(findUnresolvedVariables(r, null)).toEqual([
      'host',
      'path',
      'bodyvar',
    ]);
  });
});

describe('findResolvedVariables', () => {
  it('collects distinct resolved tokens, deduped, in first-seen order', () => {
    const e = env([
      { key: 'host', value: 'x', secret: false },
      { key: 'token', value: 'y', secret: true },
    ]);
    const r = req({
      url: 'https://{{host}}/{{host}}',
      headers: [{ name: 'A', value: '{{token}} {{missing}}', enabled: true }],
    });
    expect(findResolvedVariables(r, e)).toEqual(['host', 'token']);
  });

  it('returns [] when env is null', () => {
    expect(findResolvedVariables(req(), null)).toEqual([]);
  });
});

describe('maskSecretsForCapsule (non-secret resolved, secret left as {{key}})', () => {
  it('resolves non-secret vars but keeps secret tokens verbatim', () => {
    const e = env([
      { key: 'host', value: 'api.example.com', secret: false },
      { key: 'token', value: 'sk-live-XYZ', secret: true },
    ]);
    const r = req({
      url: 'https://{{host}}/users',
      headers: [
        { name: 'Authorization', value: 'Bearer {{token}}', enabled: true },
      ],
      method: 'POST',
      body: { kind: 'json', content: '{"h":"{{host}}","t":"{{token}}"}' },
    });
    const masked = maskSecretsForCapsule(r, e);
    expect(masked.url).toBe('https://api.example.com/users');
    // The resolved secret value must NEVER appear.
    expect(masked.headers[0]?.value).toBe('Bearer {{token}}');
    expect(masked.headers[0]?.value).not.toContain('sk-live-XYZ');
    expect(masked.body?.content).toBe('{"h":"api.example.com","t":"{{token}}"}');
    expect(masked.body?.content).not.toContain('sk-live-XYZ');
  });

  it('leaves unknown tokens verbatim', () => {
    const e = env([{ key: 'host', value: 'x', secret: false }]);
    const masked = maskSecretsForCapsule(req({ url: '{{host}}/{{unknown}}' }), e);
    expect(masked.url).toBe('x/{{unknown}}');
  });

  it('uses the final duplicate binding when masking secrets', () => {
    const e = env([
      { key: 'token', value: 'old-public-value', secret: false },
      { key: 'token', value: 'sk-final-secret', secret: true },
    ]);
    const masked = maskSecretsForCapsule(
      req({ url: 'https://x.dev/{{token}}' }),
      e
    );
    expect(masked.url).toBe('https://x.dev/{{token}}');
    expect(masked.url).not.toContain('old-public-value');
    expect(masked.url).not.toContain('sk-final-secret');
  });

  it('returns the request unchanged when env is null', () => {
    const masked = maskSecretsForCapsule(req({ url: '{{host}}' }), null);
    expect(masked.url).toBe('{{host}}');
  });
});

describe('collectSecretResolvedValues', () => {
  it('returns resolved values of non-empty secret vars only', () => {
    const e = env([
      { key: 'a', value: 'secretA', secret: true },
      { key: 'b', value: 'notSecret', secret: false },
      { key: 'c', value: '', secret: true }, // empty secret skipped
    ]);
    expect(collectSecretResolvedValues(e)).toEqual(['secretA']);
  });

  it('collects only final secret duplicate bindings for response scrubbing', () => {
    const e = env([
      { key: 'token', value: 'shadowed-secret', secret: true },
      { key: 'token', value: 'public-final', secret: false },
      { key: 'apiKey', value: 'sent-secret', secret: true },
    ]);
    expect(collectSecretResolvedValues(e)).toEqual(['sent-secret']);
  });

  it('returns [] for a null env', () => {
    expect(collectSecretResolvedValues(null)).toEqual([]);
  });
});

describe('maskSecretValuesInResponse', () => {
  it('scrubs secret values from every URL-bearing + text field', () => {
    const r = resp({
      body: 'echo: sk-live-XYZ here',
      // `url` is the ORIGINAL (resolved outbound) URL — a secret in a
      // query param lands here verbatim. This is the field the live
      // smoke caught leaking; the regression must pin it.
      url: 'https://x.dev/anything?token=sk-live-XYZ',
      finalUrl: 'https://x.dev/cb?token=sk-live-XYZ',
      statusText: 'sk-live-XYZ',
      errorMessage: 'Failed to fetch https://x.dev/anything?token=sk-live-XYZ',
      headers: [
        { name: 'X-Echo', value: 'sk-live-XYZ', redacted: false },
        { name: 'X-Other', value: 'plain', redacted: false },
      ],
    });
    const scrubbed = maskSecretValuesInResponse(r, ['sk-live-XYZ']);
    expect(scrubbed.body).toBe('echo: <redacted> here');
    expect(scrubbed.url).toBe('https://x.dev/anything?token=<redacted>');
    expect(scrubbed.finalUrl).toBe('https://x.dev/cb?token=<redacted>');
    expect(scrubbed.statusText).toBe('<redacted>');
    expect(scrubbed.errorMessage).toBe(
      'Failed to fetch https://x.dev/anything?token=<redacted>'
    );
    expect(scrubbed.headers[0]?.value).toBe('<redacted>');
    expect(scrubbed.headers[1]?.value).toBe('plain');
    // No occurrence of the secret survives ANYWHERE in the response.
    expect(JSON.stringify(scrubbed)).not.toContain('sk-live-XYZ');
  });

  it('scrubs every occurrence (global), and handles regex-metachar secrets literally', () => {
    const r = resp({ body: 'a.b a.b a.b' });
    const scrubbed = maskSecretValuesInResponse(r, ['a.b']);
    // Literal replace: only the literal "a.b" is matched, not the regex
    // "any char between a and b". Here every token is literally "a.b".
    expect(scrubbed.body).toBe('<redacted> <redacted> <redacted>');
  });

  it('is a no-op (same reference) when secretValues is empty', () => {
    const r = resp({ body: 'unchanged' });
    expect(maskSecretValuesInResponse(r, [])).toBe(r);
  });
});

describe('parseHttpEnvironment', () => {
  it('parses a valid environment', () => {
    const parsed = parseHttpEnvironment({
      version: 1,
      id: 'e1',
      name: 'Prod',
      variables: [{ key: 'host', value: 'x', secret: true }],
      createdAt: '2026-06-16T00:00:00.000Z',
      updatedAt: '2026-06-16T00:00:00.000Z',
    });
    expect(parsed).not.toBeNull();
    expect(parsed?.variables[0]).toMatchObject({
      key: 'host',
      value: 'x',
      secret: true,
    });
    // A row with no `id` is backfilled with a fresh UUID.
    expect(typeof parsed?.variables[0]?.id).toBe('string');
    expect(parsed?.variables[0]?.id.length).toBeGreaterThan(0);
  });

  it('keeps a non-empty persisted variable id, backfills a missing one', () => {
    const parsed = parseHttpEnvironment({
      version: 1,
      id: 'e1',
      name: 'Prod',
      variables: [
        { id: 'keep-me', key: 'a', value: '1', secret: false },
        { key: 'b', value: '2', secret: false },
      ],
      createdAt: '2026-06-16T00:00:00.000Z',
      updatedAt: '2026-06-16T00:00:00.000Z',
    });
    expect(parsed?.variables[0]?.id).toBe('keep-me');
    expect(parsed?.variables[1]?.id).toBeTruthy();
    expect(parsed?.variables[1]?.id).not.toBe('keep-me');
  });

  it('rejects a wrong version', () => {
    expect(
      parseHttpEnvironment({
        version: 2,
        id: 'e1',
        name: 'Prod',
        variables: [],
        createdAt: 'a',
        updatedAt: 'b',
      })
    ).toBeNull();
  });

  it('drops invalid variable rows but keeps the environment', () => {
    const parsed = parseHttpEnvironment({
      version: 1,
      id: 'e1',
      name: 'Prod',
      variables: [
        { key: 'ok', value: 'v', secret: false },
        { key: 123, value: 'bad-key' }, // dropped
        { value: 'no-key' }, // dropped
        { key: 'noSecretFlag', value: 'v' }, // kept, secret defaults false
      ],
      createdAt: 'a',
      updatedAt: 'b',
    });
    // Ignore the backfilled opaque ids — assert on the semantic fields.
    expect(
      parsed?.variables.map((v) => ({
        key: v.key,
        value: v.value,
        secret: v.secret,
      }))
    ).toEqual([
      { key: 'ok', value: 'v', secret: false },
      { key: 'noSecretFlag', value: 'v', secret: false },
    ]);
  });

  it('returns null on a hard top-level shape failure', () => {
    expect(parseHttpEnvironment(null)).toBeNull();
    expect(parseHttpEnvironment('nope')).toBeNull();
    expect(
      parseHttpEnvironment({ version: 1, id: 'e1', name: 'x', variables: 'no' })
    ).toBeNull();
  });
});

describe('createBlankHttpEnvironment', () => {
  it('builds a v1 environment with empty variables', () => {
    const e = createBlankHttpEnvironment({
      id: 'e1',
      name: 'Dev',
      now: '2026-06-16T00:00:00.000Z',
    });
    expect(e).toEqual({
      version: 1,
      id: 'e1',
      name: 'Dev',
      variables: [],
      createdAt: '2026-06-16T00:00:00.000Z',
      updatedAt: '2026-06-16T00:00:00.000Z',
    });
  });
});

describe('createEnvVariable ', () => {
  it('mints a fresh id and carries the fields through', () => {
    const a = createEnvVariable({ key: 'k', value: 'v', secret: true });
    const b = createEnvVariable({ key: 'k', value: 'v', secret: true });
    expect(a).toMatchObject({ key: 'k', value: 'v', secret: true });
    expect(typeof a.id).toBe('string');
    expect(a.id.length).toBeGreaterThan(0);
    expect(a.id).not.toBe(b.id); // unique per call
  });
});

describe('looksSecret ', () => {
  it('matches token-like keys (suffix + whole-word, case-insensitive)', () => {
    for (const key of [
      'API_TOKEN',
      'api_token',
      'TOKEN',
      'token',
      'STRIPE_SECRET_KEY',
      'apiKey',
      'API_KEY',
      'KEY',
      'SECRET',
      'client_secret',
      'PASSWORD',
      'password',
      'DB_PASSWORD',
    ]) {
      expect(looksSecret(key)).toBe(true);
    }
  });

  it('keeps a variable that looks secret as a placeholder in a capsule, marked or not', () => {
    const request = { ...createBlankHttpRequest({ id: 'r' }), url: 'https://{{host}}/x?t={{API_TOKEN}}&j={{me}}' };
    const env = { version: 1 as const, id: 'e', name: 'e', createdAt: '', updatedAt: '', variables: [
      { id: '1', key: 'host', value: 'api.test', secret: false },
      { id: '2', key: 'API_TOKEN', value: 'abc', secret: false },
      { id: '3', key: 'me', value: 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig', secret: false },
    ] };
    expect(maskSecretsForCapsule(request, env).url).toBe('https://api.test/x?t={{API_TOKEN}}&j={{me}}');
  });

  it('matches the credential names a chain tag or capture often uses', () => {
    for (const key of ['jwt', 'authToken', 'auth', 'bearer', 'session', 'sessionId', 'sid', 'cookie', 'csrf', 'xsrf', 'apikey']) {
      expect(looksSecret(key)).toBe(true);
    }
    for (const key of ['author', 'sessions', 'inside', 'cookies_count']) {
      expect(looksSecret(key)).toBe(false);
    }
  });

  it('treats a JSON Web Token shape as secret, not any dotted value', () => {
    expect(looksSecretValue('eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abc-_1')).toBe(true);
    expect(looksSecretValue('api.example.com')).toBe(false);
    expect(looksSecretValue('')).toBe(false);
  });

  it('does NOT match non-secret keys (no false positives)', () => {
    for (const key of [
      'host',
      'HOST',
      'name',
      'baseUrl',
      'base_url',
      'path',
      'id',
      'MONKEY', // KEY inside a word
      'BROKER', // KER inside a word
      'version',
      '',
    ]) {
      expect(looksSecret(key)).toBe(false);
    }
  });
});

describe('toExportableEnvironment (privacy)', () => {
  it('blanks secret values, keeps non-secret values, strips all ids', () => {
    const e = env(
      [
        { key: 'host', value: 'api.example.com', secret: false },
        { key: 'token', value: 'sk-live-EXPORTSECRET', secret: true },
      ],
      { id: 'env-local', name: 'Dev' }
    );
    const exported = toExportableEnvironment(e);
    expect(exported).toEqual({
      version: 1,
      name: 'Dev',
      variables: [
        { key: 'host', value: 'api.example.com', secret: false },
        // Secret value blanked; key + flag preserved.
        { key: 'token', value: '', secret: true },
      ],
    });
    // No env id, no variable ids, and absolutely no resolved secret value.
    const json = JSON.stringify(exported);
    expect(json).not.toContain('env-local');
    expect(json).not.toContain('sk-live-EXPORTSECRET');
    expect('id' in exported).toBe(false);
    for (const v of exported.variables) {
      expect('id' in v).toBe(false);
    }
  });

  it('round-trips through parseHttpEnvironment (re-pinned id + timestamps), secret value stays blank', () => {
    const e = env([{ key: 'token', value: 'sk-SECRET', secret: true }], {
      name: 'Prod',
    });
    const exported = toExportableEnvironment(e);
    // Mirror the store importer: layer a fresh id + timestamps onto the
    // exported shape, then parse (which backfills variable ids).
    const reparsed = parseHttpEnvironment({
      ...exported,
      id: 'fresh-id',
      createdAt: '2026-06-16T00:00:00.000Z',
      updatedAt: '2026-06-16T00:00:00.000Z',
    });
    expect(reparsed?.name).toBe('Prod');
    expect(reparsed?.variables[0]).toMatchObject({
      key: 'token',
      value: '', // still blank — a shared secret is never carried
      secret: true,
    });
    expect(reparsed?.variables[0]?.id).toBeTruthy();
  });
});

describe('splitVariableTokens', () => {
  it('splits text around its tokens, keeping every character', () => {
    expect(splitVariableTokens('{{ base }}/users?id={{id}}')).toEqual([
      { text: '{{ base }}', key: 'base' },
      { text: '/users?id=' },
      { text: '{{id}}', key: 'id' },
    ]);
    expect(splitVariableTokens('https://x.dev/{oops}')).toEqual([{ text: 'https://x.dev/{oops}' }]);
    expect(splitVariableTokens('')).toEqual([]);
  });
});

describe('httpUrlState', () => {
  const vars = env([
    { key: 'base', value: 'https://api.example.com', secret: false },
    { key: 'token', value: 'shh', secret: true },
    { key: 'blank', value: '', secret: false },
  ]);

  it('sends once the URL parses with its transport scheme after the environment fills it', () => {
    expect(httpUrlState('{{base}}/users?t={{token}}', 'http', vars)).toEqual({ ok: true });
    expect(httpUrlState('  https://x.dev  ', 'sse', null)).toEqual({ ok: true });
    expect(httpUrlState('wss://x.dev/socket', 'websocket', null)).toEqual({ ok: true });
  });

  it('says why it cannot send yet', () => {
    expect(httpUrlState('   ', 'http', vars)).toEqual({ ok: false, reason: 'empty' });
    expect(httpUrlState('{{host}}/users', 'http', vars)).toEqual({ ok: false, reason: 'unresolved', key: 'host' });
    expect(httpUrlState('{{base}}/users', 'http', null)).toEqual({ ok: false, reason: 'unresolved', key: 'base' });
    expect(httpUrlState('api.example.com/users', 'http', null)).toEqual({ ok: false, reason: 'invalid' });
    expect(httpUrlState('{{blank}}/users', 'http', vars)).toEqual({ ok: false, reason: 'invalid' });
    expect(httpUrlState('ftp://x.dev', 'http', null)).toEqual({ ok: false, reason: 'invalid' });
    expect(httpUrlState('https://x.dev', 'websocket', null)).toEqual({ ok: false, reason: 'invalid' });
  });

  it('names only variables the typed URL lacks, never token-shaped text inside a value', () => {
    const tricky = env([
      { key: 'base', value: 'https://api.example.com', secret: false },
      { key: 'token', value: 'abc{{def}}', secret: true },
    ]);
    expect(httpUrlState('{{base}}/users?t={{token}}', 'http', tricky)).toEqual({ ok: true });
    expect(JSON.stringify(httpUrlState('{{base}}/{{missing}}?t={{token}}', 'http', tricky))).not.toContain('def');
  });

  it('never returns the resolved URL, which can hold a secret', () => {
    expect(JSON.stringify(httpUrlState('https://x.dev/{{token}}', 'http', vars))).not.toContain('shh');
    expect(JSON.stringify(httpUrlState('{{token}}', 'http', vars))).not.toContain('shh');
  });
});

describe('send-time form body encoding and single-pass secret scrubbing', () => {
  it('percent-encodes resolved variables in key=value form pairs including templated and bracket keys', () => {
    const e = env([
      { key: 'secret', value: 'a+b&c=d e%', secret: true },
      { key: 'pre', value: 'a%2Bb', secret: false },
      { key: 'k', value: 'user name', secret: false },
      { key: 'v', value: 'x&y=z', secret: false },
      { key: 'payload', value: 'grant_type=client_credentials&scope=read', secret: false },
      { key: 'extra', value: 'b=2&c=3', secret: false },
      { key: 'obj', value: '{"ok":true}', secret: false },
    ]);

    const pairReq = interpolateRequest(
      req({
        method: 'POST',
        url: 'https://api.example.com/token',
        body: {
          kind: 'form',
          content: 'client_secret={{secret}}&pre={{pre}}&missing={{missing}}',
        },
      }),
      e
    );
    expect(pairReq.body?.content).toBe(
      'client_secret=a%2Bb%26c%3Dd%20e%25&pre=a%252Bb&missing={{missing}}'
    );

    const templatedKeyReq = interpolateRequest(
      req({
        method: 'POST',
        url: 'https://api.example.com/token',
        body: {
          kind: 'form',
          content: '{{k}}={{v}}&client_secret={{secret}}',
        },
      }),
      e
    );
    expect(templatedKeyReq.body?.content).toBe(
      'user%20name=x%26y%3Dz&client_secret=a%2Bb%26c%3Dd%20e%25'
    );

    const mixedKeyReq = interpolateRequest(
      req({
        method: 'POST',
        url: 'https://api.example.com/token',
        body: {
          kind: 'form',
          content: 'a=1&{{k}}={{v}}&[0]={{v}}',
        },
      }),
      e
    );
    expect(mixedKeyReq.body?.content).toBe('a=1&user%20name=x%26y%3Dz&[0]=x%26y%3Dz');

    // Whole-fragment tokens and JSON templates stored as kind:'form' stay unencoded.
    const wholeFragmentReq = interpolateRequest(
      req({
        method: 'POST',
        url: 'https://api.example.com/token',
        body: { kind: 'form', content: '{{payload}}' },
      }),
      e
    );
    expect(wholeFragmentReq.body?.content).toBe(
      'grant_type=client_credentials&scope=read'
    );

    const trailingFragmentReq = interpolateRequest(
      req({
        method: 'POST',
        url: 'https://api.example.com/token',
        body: { kind: 'form', content: 'a=1&{{extra}}' },
      }),
      e
    );
    expect(trailingFragmentReq.body?.content).toBe('a=1&b=2&c=3');

    const jsonAsFormReq = interpolateRequest(
      req({
        method: 'POST',
        url: 'https://api.example.com/json',
        body: { kind: 'form', content: '{"n": {{obj}}}' },
      }),
      e
    );
    expect(jsonAsFormReq.body?.content).toBe('{"n": {"ok":true}}');

    const jsonStringAndValueReq = interpolateRequest(
      req({
        method: 'POST',
        url: 'https://api.example.com/json',
        body: {
          kind: 'form',
          content: '{"a":"{{v}}","b":{{obj}},"c":"escaped \\"{{v}}\\"","d":"slash\\\\"}',
        },
      }),
      e
    );
    expect(jsonStringAndValueReq.body?.content).toBe(
      '{"a":"x&y=z","b":{"ok":true},"c":"escaped \\"x&y=z\\"","d":"slash\\\\"}'
    );

    const jsonArrayAsFormReq = interpolateRequest(
      req({
        method: 'POST',
        url: 'https://api.example.com/json',
        body: { kind: 'form', content: '[{"k":"{{v}}"}]' },
      }),
      e
    );
    expect(jsonArrayAsFormReq.body?.content).toBe('[{"k":"x&y=z"}]');

    // Form keys starting with `{` or `[[` are not valid JSON bodies and must still be form-encoded.
    const braceKeyFormReq = interpolateRequest(
      req({
        method: 'POST',
        url: 'https://api.example.com/token',
        body: { kind: 'form', content: '{k}=1&secret={{secret}}' },
      }),
      e
    );
    expect(braceKeyFormReq.body?.content).toBe('{k}=1&secret=a%2Bb%26c%3Dd%20e%25');

    const jsonPrefixSmuggleReq = interpolateRequest(
      req({
        method: 'POST',
        url: 'https://api.example.com/token',
        body: { kind: 'form', content: '{"a":1}&secret={{secret}}' },
      }),
      e
    );
    expect(jsonPrefixSmuggleReq.body?.content).toBe(
      '{"a":1}&secret=a%2Bb%26c%3Dd%20e%25'
    );

    const nestedBracketKeyFormReq = interpolateRequest(
      req({
        method: 'POST',
        url: 'https://api.example.com/token',
        body: { kind: 'form', content: '[[0]]=1&secret={{secret}}' },
      }),
      e
    );
    expect(nestedBracketKeyFormReq.body?.content).toBe(
      '[[0]]=1&secret=a%2Bb%26c%3Dd%20e%25'
    );

    const nestedBracketEndFormReq = interpolateRequest(
      req({
        method: 'POST',
        url: 'https://api.example.com/token',
        body: { kind: 'form', content: '[[0]]=1&secret={{secret}}]' },
      }),
      e
    );
    expect(nestedBracketEndFormReq.body?.content).toBe(
      '[[0]]=1&secret=a%2Bb%26c%3Dd%20e%25]'
    );

    const braceSinglePairReq = interpolateRequest(
      req({
        method: 'POST',
        url: 'https://api.example.com/token',
        body: { kind: 'form', content: '{k}={{v}}' },
      }),
      e
    );
    expect(braceSinglePairReq.body?.content).toBe('{k}=x%26y%3Dz');

    // Non-form bodies are never percent-encoded.
    const jsonReq = interpolateRequest(
      req({
        method: 'POST',
        url: 'https://api.example.com/json',
        body: { kind: 'json', content: '{"s":"{{secret}}"}' },
      }),
      e
    );
    expect(jsonReq.body?.content).toBe('{"s":"a+b&c=d e%"}');

    const textReq = interpolateRequest(
      req({
        method: 'POST',
        url: 'https://api.example.com/text',
        body: { kind: 'text', content: 'client_secret={{secret}}' },
      }),
      e
    );
    expect(textReq.body?.content).toBe('client_secret=a+b&c=d e%');
  });

  it('encodes resolved non-secret values in maskSecretsForCapsule while keeping secret tokens literal', () => {
    const e = env([
      { key: 'client', value: 'a+b&c=d', secret: false },
      { key: 'secret', value: 's+1&2', secret: true },
    ]);
    const masked = maskSecretsForCapsule(
      req({
        method: 'POST',
        url: 'https://api.example.com/token',
        body: { kind: 'form', content: 'client={{client}}&secret={{secret}}' },
      }),
      e
    );
    expect(masked.body?.content).toBe('client=a%2Bb%26c%3Dd&secret={{secret}}');
  });

  it('scrubs raw, percent-encoded, and plus-space-encoded secrets in one pass without leaking substrings or re-scanning <redacted>', () => {
    const baseResponse = resp({
      headers: [
        { name: 'X-Echo-Raw', value: 'val=a b+c', redacted: false },
        { name: 'X-Echo-Pct', value: 'val=a%20b%2Bc', redacted: false },
        { name: 'X-Echo-Plus', value: 'val=a+b%2Bc', redacted: false },
      ],
      body: 'raw=a b+c pct=a%20b%2Bc plus=a+b%2Bc overlap=alice+1 and alice lt=<',
      contentType: 'text/plain',
      durationMs: 12,
      sizeBytes: 64,
      url: 'https://api.example.com?s=a%20b%2Bc',
      finalUrl: 'https://api.example.com?s=a+b%2Bc',
    });

    const scrubbed = maskSecretValuesInResponse(baseResponse, [
      'alice',
      'alice+1',
      'a b+c',
      '<',
    ]);

    expect(scrubbed.headers[0]?.value).toBe('val=<redacted>');
    expect(scrubbed.headers[1]?.value).toBe('val=<redacted>');
    expect(scrubbed.headers[2]?.value).toBe('val=<redacted>');
    expect(scrubbed.url).toBe('https://api.example.com?s=<redacted>');
    expect(scrubbed.finalUrl).toBe('https://api.example.com?s=<redacted>');
    // Longest match wins (`alice+1` scrubbed as one token, not `<redacted>+1`),
    // and `<` does not corrupt previously emitted `<redacted>` sentinels.
    expect(scrubbed.body).toBe(
      'raw=<redacted> pct=<redacted> plus=<redacted> overlap=<redacted> and <redacted> lt=<redacted>'
    );
  });

  it('scrubs URLSearchParams, RFC 3986, and lowercase/mixed-case hex form echoes without case-folding literals', () => {
    const uspEcho = new URLSearchParams({ secret: 'p@ss!word' }).toString();
    expect(maskSecretValuesInText(uspEcho, ['p@ss!word'])).toBe('secret=<redacted>');

    const specialSecret = "a !'()*~+b";
    const uspFull = new URLSearchParams({ s: specialSecret }).toString();
    expect(maskSecretValuesInText(uspFull, [specialSecret])).toBe('s=<redacted>');

    const rfc3986Upper = 'a%20%21%27%28%29%2A~%2Bb';
    const rfc3986Plus = 'a+%21%27%28%29%2A~%2Bb';
    const rfc3986Lower = 'a+%21%27%28%29%2a%7e%2bb';
    const mixedHex = 'a%20%21%27%28%29%2A%7e%2Bb';
    const uspPct20 = 'a%20%21%27%28%29*%7E%2Bb';
    const encodeUriPct20 = "a%20!'()*~%2Bb";
    const encodeUriPlus = "a+!'()*~%2Bb";
    expect(
      maskSecretValuesInText(
        `u=${rfc3986Upper} rp=${rfc3986Plus} l=${rfc3986Lower} m=${mixedHex} up=${uspPct20} e1=${encodeUriPct20} e2=${encodeUriPlus}`,
        [specialSecret]
      )
    ).toBe('u=<redacted> rp=<redacted> l=<redacted> m=<redacted> up=<redacted> e1=<redacted> e2=<redacted>');

    // Exact case is preserved for literal characters outside `%XX` hex digits.
    expect(maskSecretValuesInText('Abc abc a%2Bb A%2Bb a%2bb', ['Abc', 'a+b'])).toBe(
      '<redacted> abc <redacted> A%2Bb <redacted>'
    );
    expect(maskSecretValuesInText('abc', ['Abc'])).toBe('abc');
    expect(maskSecretValuesInText('x%ab x%2b%2b', ['AB', 'B+'])).toBe('x%ab x%2b%2b');

    // WHATWG URL query serialization, mixed %20/+ spaces, double-encoding, and literal + boundaries.
    expect(
      maskSecretValuesInText(
        new URL("https://api.example.com/v1?key=it's!secret").href,
        ["it's!secret"]
      )
    ).toBe('https://api.example.com/v1?key=<redacted>');
    expect(
      maskSecretValuesInText(
        new URL(`https://api.example.com/v1?s=${encodeURIComponent(specialSecret)}`).href,
        [specialSecret]
      )
    ).toBe('https://api.example.com/v1?s=<redacted>');
    expect(
      maskSecretValuesInText(
        new URL("https://api.example.com/v1?key=p@ss'word").href,
        ["p@ss'word"]
      )
    ).toBe('https://api.example.com/v1?key=<redacted>');
    expect(
      maskSecretValuesInText(
        new URL("https://api.example.com/v1?key=it's+secret").href,
        ["it's+secret"]
      )
    ).toBe('https://api.example.com/v1?key=<redacted>');
    expect(
      maskSecretValuesInText(
        new URL('https://api.example.com/v1?key=p@ss"word<1>').href,
        ['p@ss"word<1>']
      )
    ).toBe('https://api.example.com/v1?key=<redacted>');
    expect(
      maskSecretValuesInText(
        new URL('https://api.example.com/v1?a=café@1&b=café+1').href,
        ['café@1', 'café+1']
      )
    ).toBe('https://api.example.com/v1?a=<redacted>&b=<redacted>');
    expect(maskSecretValuesInText('a%20b+c', ['a b c'])).toBe('<redacted>');
    expect(maskSecretValuesInText('a+b%20c+d%20e', ['a b c d e'])).toBe('<redacted>');
    expect(maskSecretValuesInText('a%2520b', ['a b'])).toBe('a%2520b');
    expect(maskSecretValuesInText('a%2520b', ['a%20b'])).toBe('<redacted>');
    expect(maskSecretValuesInText('a%2Bb', ['a b'])).toBe('a%2Bb');
    expect(maskSecretValuesInText('a%2b+b', ['a+b'])).toBe('a%2b+b');
    expect(maskSecretValuesInText('a%21', ['a'])).toBe('<redacted>%21');
    expect(maskSecretValuesInText('a%21', ['a!'])).toBe('<redacted>');

    // Lone UTF-16 surrogates are scrubbed in raw and UTF-8 replacement-encoded forms without throwing.
    const loneSurrogate = 'a\uD800b';
    expect(
      maskSecretValuesInText(`raw=${loneSurrogate} pct=a%EF%BF%BDb lower=a%ef%bf%bdb`, [
        loneSurrogate,
      ])
    ).toBe('raw=<redacted> pct=<redacted> lower=<redacted>');
  });

  it('scrubs overlapping and self-overlapping secrets without leaking trailing suffixes while preserving adjacent boundaries', () => {
    const overlappingCases: ReadonlyArray<[string, readonly string[]]> = [
      ['a!@b', ['a!', 'a!@b']],
      ['pass!!@', ['pass!!', 'pass!!@']],
      ['a+bc', ['a b', 'a+bc']],
      ['a+b+c', ['a b', 'a+b+c']],
      ['!!!x+y', ['!!!', '!!!x+y']],
      ['foo*bar/', ['foo*bar', 'foo*bar/']],
      ['foo~bar/', ['foo~bar', 'foo~bar/']],
      ['(secret)/x', ['(secret)', '(secret)/x']],
      ["'a'/b", ["'a'", "'a'/b"]],
      ['a%21%40b', ['a!', 'a!@b']],
      ['abcd', ['abc', 'bcd']],
      ['ababa', ['ab', 'aba']],
      ['ababa', ['aba']],
      ['tok_123tok_123tok', ['tok_123', 'tok_123tok']],
      ['a+a+a', ['a ', 'a+a']],
      ['aaaa', ['aa']],
    ];
    for (const [text, secrets] of overlappingCases) {
      expect(maskSecretValuesInText(text, secrets)).toBe('<redacted>');
      expect(maskSecretValuesInText(text, [...secrets].reverse())).toBe('<redacted>');
    }

    // Adjacent non-overlapping secrets stay distinct redacted tokens.
    expect(maskSecretValuesInText('secret1secret2', ['secret1', 'secret2'])).toBe(
      '<redacted><redacted>'
    );
    expect(maskSecretValuesInText('abab', ['ab'])).toBe('<redacted><redacted>');
  });

  it('handles very long and repetitive secrets in linear time without RegExp compilation errors', () => {
    const longSpaces = 'a '.repeat(5000) + 'z';
    expect(maskSecretValuesInText(longSpaces, [longSpaces])).toBe('<redacted>');
    expect(maskSecretValuesInText(encodeURIComponent(longSpaces), [longSpaces])).toBe('<redacted>');

    const longOptional = 'a !()*~'.repeat(1000) + 'Z';
    const nonMatchingHaystack = 'a !()*~'.repeat(2000);
    expect(maskSecretValuesInText(nonMatchingHaystack, [longOptional])).toBe(nonMatchingHaystack);
    expect(maskSecretValuesInText(longOptional, [longOptional])).toBe('<redacted>');
    expect(
      maskSecretValuesInText(new URLSearchParams({ s: longOptional }).toString(), [longOptional])
    ).toBe('s=<redacted>');

    const repeated = 'a'.repeat(50_000);
    const repeatedNeedle = 'a'.repeat(25_000);
    expect(maskSecretValuesInText(repeated, [repeatedNeedle])).toBe('<redacted>');
    expect(maskSecretValuesInText(repeated, [`${repeatedNeedle}b`])).toBe(repeated);

    const repeatedEncoded = '%20'.repeat(10_000);
    const repeatedSpaceNeedle = ' '.repeat(5_000);
    expect(maskSecretValuesInText(repeatedEncoded, [repeatedSpaceNeedle])).toBe('<redacted>');
  });
});
