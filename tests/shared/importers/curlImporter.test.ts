/**
 * cURL importer adapter unit tests.
 *
 * Covers detect → preview → import phases plus the new lossy-flag
 * warning scanner + sensitive-header redaction layer that the
 * the original `tryParseCurl` did not have.
 */

import { describe, expect, it, vi } from 'vitest';
import {
  buildHttpRequestFromCurl,
  curlImporterAdapter,
  tryParseCurl,
  type CurlImporterPreview,
} from '../../../src/shared/importers/curlImporter';
import {
  detectProjectHttpSecretLiterals,
  projectHttpFingerprint,
  redactHttpBodyForShare,
  redactUrlSecretsForShare,
} from '../../../src/shared/projectLinguaSync';
import type { HttpRequestV1 } from '../../../src/shared/httpWorkspaceSchema';
import { SHARED_CURL_PARITY_CASES } from '../../__fixtures__/curlCases';

function expectPreview(
  source: string
): { preview: CurlImporterPreview } {
  const outcome = curlImporterAdapter.preview(source);
  if (!outcome.ok) {
    throw new Error(`expected preview to succeed; got reason=${outcome.reason}`);
  }
  return { preview: outcome.preview };
}

describe('curlImporterAdapter.detect', () => {
  it('matches a basic cURL line', () => {
    expect(curlImporterAdapter.detect('curl https://example.com')).toBe(true);
  });

  it('matches case-insensitively', () => {
    expect(curlImporterAdapter.detect('CURL https://example.com')).toBe(true);
  });

  it('rejects non-cURL input', () => {
    expect(curlImporterAdapter.detect('GET / HTTP/1.1')).toBe(false);
    expect(curlImporterAdapter.detect('https://example.com')).toBe(false);
  });

  it('rejects empty / non-string input', () => {
    expect(curlImporterAdapter.detect('')).toBe(false);
    expect(curlImporterAdapter.detect('   ')).toBe(false);
  });
});

describe('curlImporterAdapter.preview', () => {
  it('returns empty-input on a blank source', () => {
    const outcome = curlImporterAdapter.preview('   ');
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.reason).toBe('empty-input');
  });

  it('returns unrecognized-format on non-cURL source', () => {
    const outcome = curlImporterAdapter.preview('GET / HTTP/1.1');
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.reason).toBe('unrecognized-format');
  });

  it('returns malformed when the parser cannot find a URL', () => {
    const outcome = curlImporterAdapter.preview('curl');
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.reason).toBe('malformed');
  });

  it('parses a minimal GET', () => {
    const { preview } = expectPreview('curl https://example.com/path');
    expect(preview.original.method).toBe('GET');
    expect(preview.original.url).toBe('https://example.com/path');
    expect(preview.warnings).toEqual([]);
  });

  it('parses POST with JSON body and infers Content-Type', () => {
    const { preview } = expectPreview(
      'curl -X POST https://api.example.com/items -d \'{"name":"foo"}\''
    );
    expect(preview.original.method).toBe('POST');
    expect(preview.original.body?.kind).toBe('json');
    expect(preview.original.body?.content).toBe('{"name":"foo"}');
    expect(
      preview.original.headers.some(
        (h) => h.name.toLowerCase() === 'content-type'
      )
    ).toBe(true);
  });

  it('redacts Authorization in the preview but keeps the original', () => {
    const { preview } = expectPreview(
      'curl -H "Authorization: Bearer secret-token" https://api.example.com/me'
    );
    const redactedAuth = preview.redacted.headers.find(
      (h) => h.name.toLowerCase() === 'authorization'
    );
    const originalAuth = preview.original.headers.find(
      (h) => h.name.toLowerCase() === 'authorization'
    );
    expect(redactedAuth?.value).toBe('<redacted>');
    expect(originalAuth?.value).toBe('Bearer secret-token');
  });

  it('redacts Cookie + X-API-Key case-insensitively', () => {
    const { preview } = expectPreview(
      'curl -H "cookie: session=xyz" -H "X-Api-Key: kkk" https://example.com'
    );
    const values = preview.redacted.headers.map((h) => h.value);
    expect(values).toContain('<redacted>');
    expect(values.filter((v) => v === '<redacted>')).toHaveLength(2);
  });

  it('does NOT redact non-sensitive headers like Accept', () => {
    const { preview } = expectPreview(
      'curl -H "Accept: application/json" https://example.com'
    );
    const accept = preview.redacted.headers.find(
      (h) => h.name.toLowerCase() === 'accept'
    );
    expect(accept?.value).toBe('application/json');
  });

  it('emits curl-basic-auth warning for -u', () => {
    const { preview } = expectPreview(
      'curl -u user:pass https://api.example.com'
    );
    expect(preview.warnings).toContain('curl-basic-auth');
  });

  it('skips the argument of lossy flags so the real URL is preserved', () => {
    // Regression: previously `-u admin:hunter2` left `admin:hunter2`
    // dangling, and the parser misread it as the URL (dropping
    // `https://api.example.com/upload`).
    const { preview } = expectPreview(
      'curl -u admin:hunter2 -F file=@photo.jpg https://api.example.com/upload'
    );
    expect(preview.original.url).toBe('https://api.example.com/upload');
    expect(preview.warnings).toEqual(
      expect.arrayContaining(['curl-basic-auth', 'curl-multipart-form'])
    );
  });

  it('preserves URL even with -o /path/to/output', () => {
    const { preview } = expectPreview(
      'curl -o /tmp/out.json https://api.example.com/items'
    );
    expect(preview.original.url).toBe('https://api.example.com/items');
    expect(preview.warnings).toContain('curl-output-file');
  });

  it('emits curl-multipart-form warning for -F', () => {
    const { preview } = expectPreview(
      'curl -F file=@photo.jpg https://api.example.com/upload'
    );
    expect(preview.warnings).toContain('curl-multipart-form');
  });

  it('emits curl-cookie-jar warning for -b', () => {
    const { preview } = expectPreview(
      'curl -b "session=abc" https://api.example.com'
    );
    expect(preview.warnings).toContain('curl-cookie-jar');
  });

  it('emits curl-data-binary-file warning for --data-binary @file', () => {
    const { preview } = expectPreview(
      'curl --data-binary @payload.bin https://api.example.com'
    );
    expect(preview.warnings).toContain('curl-data-binary-file');
    expect(preview.original.body).toBeUndefined();
  });

  it('imports --data-binary inline text as a regular text body', () => {
    const { preview } = expectPreview(
      'curl --data-binary "literal text" https://api.example.com'
    );
    expect(preview.warnings).not.toContain('curl-data-binary-file');
    expect(preview.original.method).toBe('POST');
    expect(preview.original.body).toEqual({
      kind: 'text',
      content: 'literal text',
    });
  });

  it('imports --data-binary=value inline text as a regular text body', () => {
    const { preview } = expectPreview(
      'curl --data-binary=literal https://api.example.com'
    );
    expect(preview.warnings).not.toContain('curl-data-binary-file');
    expect(preview.original.body).toEqual({
      kind: 'text',
      content: 'literal',
    });
  });

  it('preserves an explicitly empty data body without stealing the URL', () => {
    const { preview } = expectPreview(`curl -d '' https://api.example.com/empty`);
    expect(preview.original.method).toBe('POST');
    expect(preview.original.url).toBe('https://api.example.com/empty');
    expect(preview.original.body).toEqual({ kind: 'text', content: '' });
  });

  it('emits lossy warnings for long flags with inline values', () => {
    const { preview } = expectPreview(
      'curl --user=admin:hunter2 --output=/tmp/out.json --data-binary=@payload.bin https://api.example.com'
    );
    expect(preview.original.url).toBe('https://api.example.com');
    expect(preview.warnings).toEqual(
      expect.arrayContaining([
        'curl-basic-auth',
        'curl-output-file',
        'curl-data-binary-file',
      ])
    );
  });

  it('emits curl-output-file warning for -o', () => {
    const { preview } = expectPreview(
      'curl -o /tmp/out.json https://api.example.com'
    );
    expect(preview.warnings).toContain('curl-output-file');
  });
});

describe('curlImporterAdapter.import', () => {
  it('round-trips the ORIGINAL (un-redacted) values on confirm', () => {
    const { preview } = expectPreview(
      'curl -H "Authorization: Bearer secret-token" https://api.example.com/me'
    );
    const result = curlImporterAdapter.import(preview);
    const auth = result.headers.find(
      (h) => h.name.toLowerCase() === 'authorization'
    );
    expect(auth?.value).toBe('Bearer secret-token');
  });

  it('preserves method, URL, and body kind', () => {
    const { preview } = expectPreview(
      'curl -X POST --json \'{"a":1}\' https://api.example.com/items'
    );
    const result = curlImporterAdapter.import(preview);
    expect(result.method).toBe('POST');
    expect(result.url).toBe('https://api.example.com/items');
    expect(result.body?.kind).toBe('json');
    expect(result.body?.content).toBe('{"a":1}');
  });
});

describe('adapter contract surface', () => {
  it('declares the closed id + i18n keys', () => {
    expect(curlImporterAdapter.id).toBe('curl-http');
    expect(curlImporterAdapter.titleKey).toBe(
      'importPreview.importer.curlHttp.title'
    );
    expect(curlImporterAdapter.descriptionKey).toBe(
      'importPreview.importer.curlHttp.description'
    );
  });
});

describe('unified cURL parity & HTTP mapper contracts', () => {
  it.each(SHARED_CURL_PARITY_CASES)('$label', (testCase) => {
    const built = buildHttpRequestFromCurl(testCase.input);
    expect(built.ok).toBe(true);
    if (!built.ok) return;

    expect(built.request.url).toBe(testCase.expectedUrl);
    expect(built.request.method).toBe(testCase.expectedMethod);
    expect(built.request.body?.content ?? null).toBe(testCase.expectedBody);

    if (testCase.expectedHttpContentType) {
      const ct = built.request.headers.find(
        (h) => h.name.toLowerCase() === 'content-type'
      );
      expect(ct?.value).toBe(testCase.expectedHttpContentType);
    }
    if (testCase.expectedUserAgent) {
      const ua = built.request.headers.find(
        (h) => h.name.toLowerCase() === 'user-agent'
      );
      expect(ua?.value).toBe(testCase.expectedUserAgent);
    }
    if (testCase.expectedDroppedFlags) {
      expect(built.droppedFlags).toEqual(
        expect.arrayContaining([...testCase.expectedDroppedFlags])
      );
    } else {
      expect(built.droppedFlags).toEqual([]);
    }

    const preview = expectPreview(testCase.input).preview;
    expect(preview.original.url).toBe(testCase.expectedUrl);
    expect(preview.original.method).toBe(testCase.expectedMethod);
  });

  it.each([
    '-d @body.json',
    '--data-binary @payload.bin',
    '--data-urlencode @body.txt',
    '--data-urlencode note@body.txt',
    '--json @body.json',
  ])('rejects a file body from %s but keeps the overlay preview with a warning', (flag) => {
    const source = `curl ${flag} https://api.example.com/items`;
    const { preview } = expectPreview(source);
    expect(preview.original.method).toBe('POST');
    expect(preview.original.url).toBe('https://api.example.com/items');
    expect(preview.original.body).toBeUndefined();
    expect(preview.warnings).toContain('curl-data-binary-file');

    expect(buildHttpRequestFromCurl(source)).toMatchObject({ ok: true, fileBodyRejected: true });
    expect(tryParseCurl(source)).toBeNull();
  });

  it.each([
    ['-d grant_type=cc -d client_secret=zzz', 'form'],
    ["--data-urlencode 'email=a@b.co'", 'form'],
    ["-H 'Content-Type: application/x-www-form-urlencoded' -d token", 'form'],
    ["-H 'Content-Type: text/plain' -d a=1", 'text'],
    ["-d '<a b=\"1\"/>'", 'text'],
    ["-d 'client_secret=zzz&'", 'form'],
    ["-d 'remember&client_secret=zzz'", 'form'],
    ["-d 'plain words'", 'text'],
  ])('maps %s to a %s body', (flags, kind) => {
    expect(tryParseCurl(`curl ${flags} https://a.b`)?.body?.kind).toBe(kind);
  });

  it.each([
    ["-d 'client_secret=zzz&&remember&'", 'client_secret=&&remember&'],
    // Everything but the secret is kept byte for byte.
    [
      "-d 'grant_type=cc&client_secret={{secret}}&scope={{scope}}'",
      'grant_type=cc&client_secret={{secret}}&scope={{scope}}',
    ],
    ["-d 'name=caf%E9&q=a%20b&password=x'", 'name=caf%E9&q=a%20b&password='],
    ["-d 'authorization=Bearer {{token}}'", 'authorization=Bearer {{token}}'],
    ["--data-binary 'cpu,host=a value=1 1434'", 'cpu,host=a value=1 1434'],
    ['-d YWJj/ZGVm+g==', 'YWJj/ZGVm+g=='],
    // Tokens under a harmless or missing name.
    ["-d 'a=1&note=Bearer abcdefgh12&password=x'", 'a=1&note=&password='],
    ['-d a=1 -d note=Bearer+abcdefgh12', 'a=1&note='],
    ['-d a=1 -d note=x%20eyJhbGciOiJI.eyJzdWIiOi.c2lnbmF0dXI', 'a=1&note='],
    ['-d eyJhbGciOiJI.eyJzdWIiOi.c2lnbmF0dXI -d password=x', '&password='],
    ["-d 'note=Bearer+abcdefgh12+tail/9='", 'note='],
    ["-d 'note=Bearer%20abcd%2Befgh12%2Btail'", 'note='],
    // Names a server decodes to a secret one.
    ["-d 'new+password=a@b'", 'new+password='],
    ["-d 'password%20=a@b'", 'password%20='],
    ["--data-urlencode 'my password=hunter2'", 'my password='],
    [`--data-urlencode "user['password']=hunter2"`, "user['password']="],
    ['-d sid=abc', 'sid='],
    // JSON pieces, alone or beside fields.
    [`-d '{"password":"a&b"}' -d '{"password":"c"}'`, '{"password":""}&{"password":""}'],
    [`-d a=1 -d '{"password":"hunter2"}'`, 'a=1&{"password":""}'],
    [`-d '{"password":"hunter2","password":""}' -d b=2`, '{"password":""}&b=2'],
    [`-d '{"n": 1.0, "u": "caf\\u00e9:"}' -d b=2`, '{"n": 1.0, "u": "caf\\u00e9:"}&b=2'],
    // Not JSON after all, so a field.
    ["-d '{token}=hunter2'", '{token}='],
    [`-d '["token"]=hunter2'`, '["token"]='],
    [`-d '{"password": {{pw}}, "url": "x?a=1"}'`, '{"password": {{pw}}, "url": "x?a=1"}'],
    [`-d '{"password": "{{pw}}"}' -d b=2`, '{"password": "{{pw}}"}&b=2'],
  ])('writes %s to the project as %s', (flags, written) => {
    const parsed = tryParseCurl(`curl ${flags} https://a.b/token`);
    expect(redactHttpBodyForShare(parsed!.body!)?.content).toBe(written);
  });

  it.each([
    ['form', 'a=1&note=Bearer abcdefgh12', true],
    ['form', 'note=Bearer+abcdefgh12', true],
    ['form', 'note=Bearer%20abcdefgh12', true],
    ['form', 'sid=abc', true],
    ['form', 'client_secret={{secret}}&scope=read%20all', false],
    ['json', '{"session_data":"hunter2"}', true],
    ['json', '{"password":"o"}&{"password":"x"}', true],
    ['json', '{"id": {{id}}, "url": "x?a=1"}', false],
  ])('checks a project file %s body %s for secrets', (kind, content, found) => {
    const file = JSON.stringify({ body: { kind, content } });
    const expected = found ? ['body contains a literal secret or token'] : [];
    expect(detectProjectHttpSecretLiterals(file)).toEqual(expected);
    // The token pattern keeps no position between files.
    expect(detectProjectHttpSecretLiterals(file)).toEqual(expected);
  });

  it('keeps an ordinary query parameter whose name mentions a session', () => {
    expect(redactUrlSecretsForShare('{{base}}/x?session_page=2')).toBe('{{base}}/x?session_page=2');
  });

  it.each(['{&', '{}}&', '{"a":1}}&'])('bounds the JSON parses of a body repeating %s', (piece) => {
    const content = piece.repeat(20_000);
    const parse = vi.spyOn(JSON, 'parse');
    try {
      expect(redactHttpBodyForShare({ kind: 'form', content })?.content).toBe(content);
      expect(parse.mock.calls.length).toBeLessThanOrEqual(2_000);
    } finally {
      parse.mockRestore();
    }
  });

  it('matches a project file whose form body an older version re-encoded', () => {
    const request = (content: string): HttpRequestV1 => ({
      version: 1,
      id: 'r1',
      name: 'Token',
      method: 'POST',
      url: 'https://a.b/token',
      headers: [],
      body: { kind: 'form', content },
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    });
    expect(projectHttpFingerprint(request('scope={{scope}}&q=a%20b&password=x'))).toBe(
      projectHttpFingerprint(request('scope=%7B%7Bscope%7D%7D&q=a+b&password='))
    );
  });

  it('refuses uploads and multipart forms, whose body would be lost', () => {
    const upload = 'curl -T report.csv https://a.b';
    expect(tryParseCurl(upload)).toBeNull();
    expect(expectPreview(upload).preview).toMatchObject({
      original: { method: 'PUT', url: 'https://a.b' },
      warnings: ['curl-data-binary-file'],
    });
    const form = 'curl -F a=1 https://a.b';
    expect(tryParseCurl(form)).toBeNull();
    expect(expectPreview(form).preview).toMatchObject({
      original: { method: 'POST' },
      warnings: ['curl-multipart-form'],
    });
  });

  it.each([
    '--dns-servers 1.1.1.1',
    '--preproxy socks5://proxy.example:1080',
    '--haproxy-clientip 10.0.0.1',
    '-P ftp.example.com',
  ])('does not read the value of %s as the URL', (flag) => {
    const built = buildHttpRequestFromCurl(`curl ${flag} https://a.b`);
    expect(built).toMatchObject({
      ok: true,
      request: { url: 'https://a.b' },
      droppedFlags: [flag.split(' ')[0]],
    });
  });

  it.each([
    "curl -#H 'Authorization: Bearer sekret' https://a.b",
    'curl -jb session=sekret https://a.b',
    'curl -pU user:sekret https://a.b',
    'curl --new-flag eyJ.sekret.sig https://a.b',
    "curl --new-flag '-----BEGIN sekret' https://a.b",
    'curl -9u user:sekret https://a.b',
    'curl --new-flag eyJ.sekret.sig --new-bool https://a.b',
    'curl https://a.b https://user:sekret@c.d',
  ])('keeps the credential out of the URL and the notice: %s', (source) => {
    const built = buildHttpRequestFromCurl(source);
    expect(built).toMatchObject({ ok: true, request: { url: 'https://a.b' } });
    expect(JSON.stringify(built.ok && built.droppedFlags)).not.toContain('sekret');
  });

  it('takes the word after an unknown flag as the URL only when nothing else is', () => {
    expect(tryParseCurl('curl --new-flag {{baseUrl}}/x')?.url).toBe('{{baseUrl}}/x');
    expect(tryParseCurl('curl --new-flag sekret')).toBeNull();
  });

  it.each([
    ['curl -H “X-Api-Key: sekret” https://a.b', 'https://a.b'],
    ['curl -u $(cat user.txt) https://a.b', 'https://a.b'],
    ['curl <body.json {{baseUrl}}/x', '{{baseUrl}}/x'],
    ['curl api:8080/x https://a.b', 'api:8080/x'],
    ['curl api.example.com https://a.b', 'api.example.com'],
    ['curl web $OPTS', 'web'],
    ["curl 'https://a.b/x?q=a b' https://c.d", 'https://a.b/x?q=a b'],
  ])('lets a certain URL replace only a stray first word: %s', (source, url) => {
    expect(buildHttpRequestFromCurl(source)).toMatchObject({
      request: { url },
      droppedFlags: expect.arrayContaining(['--url']),
    });
  });

  it('previews no partial body next to a file body', () => {
    const { preview } = expectPreview('curl -X DELETE -d scope=all -d @ids.txt https://a.b');
    expect(preview.original.body).toBeUndefined();
  });

  it('names an unsupported method instead of changing it silently', () => {
    const source = 'curl -X PURGE https://a.b';
    expect(buildHttpRequestFromCurl(source)).toMatchObject({ droppedFlags: ['-X'] });
    expect(expectPreview(source).preview.warnings).toContain('curl-other-flag');
  });

  it('flags a body over the stored-request cap', () => {
    const source = `curl -d '${'x'.repeat(1_048_577)}' https://a.b`;
    expect(buildHttpRequestFromCurl(source)).toMatchObject({ bodyTooLarge: true });
    expect(curlImporterAdapter.preview(source)).toEqual({
      ok: false,
      reason: 'unsupported-feature',
      detail: 'oversized',
    });
  });

  it('falls back to HEAD/POST/GET for non-standard -X methods while keeping valid HTTP_METHODS', () => {
    const bare = buildHttpRequestFromCurl('curl -X PROPFIND https://api.example.com/dav');
    expect(bare.ok).toBe(true);
    if (bare.ok) expect(bare.request.method).toBe('GET');

    const withBody = buildHttpRequestFromCurl(
      "curl -X PROPFIND -d 'a=1' https://api.example.com/dav"
    );
    expect(withBody.ok).toBe(true);
    if (withBody.ok) expect(withBody.request.method).toBe('POST');

    const withQuery = buildHttpRequestFromCurl('curl -G -X PROPFIND -d a=1 https://a.b');
    expect(withQuery.ok && withQuery.request.method).toBe('GET');

    const withHead = buildHttpRequestFromCurl('curl -I -X PROPFIND https://api.example.com/dav');
    expect(withHead.ok).toBe(true);
    if (withHead.ok) expect(withHead.request.method).toBe('HEAD');
  });

  it('preserves repeated -H headers and sets Accept: application/json for --json', () => {
    const built = buildHttpRequestFromCurl(
      `curl --json '{"a":1}' -H 'X-Tag: one' -H 'X-Tag: two' https://api.example.com`
    );
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    expect(built.request.headers.filter((h) => h.name === 'X-Tag').map((h) => h.value)).toEqual([
      'one',
      'two',
    ]);
    expect(
      built.request.headers.find((h) => h.name.toLowerCase() === 'accept')?.value
    ).toBe('application/json');
  });

  it('sanitizes droppedFlags so attached secrets and option values never leak', () => {
    const built = buildHttpRequestFromCurl(
      'curl --oauth2-bearer=SUPER_SECRET -u alice:hunter2 -b session=tok -o/tmp/out https://api.example.com'
    );
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    expect(built.request.url).toBe('https://api.example.com');
    expect(built.droppedFlags).toEqual([
      '--oauth2-bearer',
      '-o',
      '-u',
      '-b',
    ]);
    const joined = built.droppedFlags.join(' ');
    expect(joined).not.toContain('SUPER_SECRET');
    expect(joined).not.toContain('hunter2');
    expect(joined).not.toContain('session=tok');
  });

  it('accepts cURL commands larger than 50 KB without a 50 KB cap', () => {
    const bigBody = 'x'.repeat(60 * 1024);
    const parsed = tryParseCurl(`curl -d '${bigBody}' https://api.example.com/large`);
    expect(parsed).not.toBeNull();
    expect(parsed?.body?.content).toBe(bigBody);
    expect(parsed?.url).toBe('https://api.example.com/large');
  });

  it('places -G query data before #fragment, handles trailing ?/& and empty -d, and preserves explicit -X', () => {
    const withHash = buildHttpRequestFromCurl('curl -G https://a.b#results -d q=hola');
    expect(withHash.ok && withHash.request.url).toBe('https://a.b?q=hola#results');
    expect(withHash.ok && withHash.request.body).toBeUndefined();

    const withQueryAndHash = buildHttpRequestFromCurl(
      "curl -G 'https://a.b?page=1#top' -d q=hola"
    );
    expect(withQueryAndHash.ok && withQueryAndHash.request.url).toBe(
      'https://a.b?page=1&q=hola#top'
    );

    const trailingQ = buildHttpRequestFromCurl("curl -G 'https://a.b?' -d q=hola");
    expect(trailingQ.ok && trailingQ.request.url).toBe('https://a.b?q=hola');

    const trailingAmp = buildHttpRequestFromCurl("curl -G 'https://a.b?a=1&' -d q=hola");
    expect(trailingAmp.ok && trailingAmp.request.url).toBe('https://a.b?a=1&q=hola');

    const emptyData = buildHttpRequestFromCurl("curl -G https://a.b -d ''");
    expect(emptyData.ok && emptyData.request.url).toBe('https://a.b');
    expect(emptyData.ok && emptyData.request.method).toBe('GET');
    expect(emptyData.ok && emptyData.request.body).toBeUndefined();

    const explicitDelete = buildHttpRequestFromCurl('curl -G -X DELETE -d id=42 https://a.b');
    expect(explicitDelete.ok && explicitDelete.request.method).toBe('DELETE');
    expect(explicitDelete.ok && explicitDelete.request.url).toBe('https://a.b?id=42');
    expect(explicitDelete.ok && explicitDelete.request.body).toBeUndefined();
  });

  it.each([
    {
      label: '--pass secret passphrase',
      cmd: 'curl --pass my.cert.pass https://a.b',
      expectedUrl: 'https://a.b',
      expectedFlag: '--pass',
      secret: 'my.cert.pass',
    },
    {
      label: '--proxy-header bearer token',
      cmd: "curl --proxy-header 'Proxy-Authorization: Bearer eyJ.eyJ.sig' https://a.b",
      expectedUrl: 'https://a.b',
      expectedFlag: '--proxy-header',
      secret: 'eyJ.eyJ.sig',
    },
    {
      label: '-D dump-header file',
      cmd: 'curl -D headers.txt https://a.b',
      expectedUrl: 'https://a.b',
      expectedFlag: '-D',
      secret: 'headers.txt',
    },
    {
      label: '--unix-socket path',
      cmd: 'curl --unix-socket /var/run/docker.sock http://localhost/info',
      expectedUrl: 'http://localhost/info',
      expectedFlag: '--unix-socket',
      secret: 'docker.sock',
    },
    {
      label: '--socks5 proxy host',
      cmd: 'curl --socks5 127.0.0.1:1080 https://a.b',
      expectedUrl: 'https://a.b',
      expectedFlag: '--socks5',
      secret: '127.0.0.1:1080',
    },
  ])(
    'skips secret-bearing and common value flag $label without hijacking URL or leaking secrets',
    ({ cmd, expectedUrl, expectedFlag, secret }) => {
      const built = buildHttpRequestFromCurl(cmd);
      expect(built.ok).toBe(true);
      if (!built.ok) return;
      expect(built.request.url).toBe(expectedUrl);
      expect(built.request.url).not.toContain(secret);
      expect(built.droppedFlags).toContain(expectedFlag);
      expect(built.droppedFlags.join(' ')).not.toContain(secret);
    }
  );

  it('decodes non-zero ANSI-C octal escapes and ignores empty -X / --request=', () => {
    const octal = buildHttpRequestFromCurl("curl -d $'\\101\\102\\12' https://a.b");
    expect(octal.ok).toBe(true);
    if (octal.ok) expect(octal.request.body?.content).toBe('AB\n');

    const emptyX = buildHttpRequestFromCurl("curl -X '' https://a.b");
    expect(emptyX.ok).toBe(true);
    if (emptyX.ok) expect(emptyX.request.method).toBe('GET');

    const emptyReq = buildHttpRequestFromCurl("curl --request= -d 'a=1' https://a.b");
    expect(emptyReq.ok).toBe(true);
    if (emptyReq.ok) expect(emptyReq.request.method).toBe('POST');
  });

  it('recognizes --basic as a boolean auth flag without emitting curl-other-flag', () => {
    const { preview } = expectPreview('curl -u user:pass --basic https://a.b');
    expect(preview.original.url).toBe('https://a.b');
    expect(preview.warnings).toEqual(['curl-basic-auth']);
  });
});
