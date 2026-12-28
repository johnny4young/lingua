import { createServer, type Server } from 'node:http';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { dispatch } from '../../src/cli/lingua';
import { CLI_EXIT_CODES } from '../../src/cli/exit-codes';
import type { CliIo } from '../../src/cli/io';
import type { HttpRunFileResult } from '../../src/cli/commands/httpRun';

function createFakeIo(envVars: Record<string, string | undefined> = {}): {
  io: CliIo;
  stdout: string;
  stderr: string;
} {
  const state = { stdout: '', stderr: '' };
  const io: CliIo = {
    writeStdout(text) {
      state.stdout += text;
    },
    writeStderr(text) {
      state.stderr += text;
    },
    async readFile(filePath) {
      return readFile(filePath, 'utf8');
    },
    async readFileBytes(filePath) {
      return readFile(filePath);
    },
    async realPath(filePath) {
      return filePath;
    },
    async readStdin() {
      return null;
    },
    stdoutSupportsColor: false,
    stderrSupportsColor: false,
    getEnvironmentValue(name) {
      return envVars[name];
    },
    async confirm() {
      return null;
    },
  };
  return {
    io,
    get stdout() {
      return state.stdout;
    },
    get stderr() {
      return state.stderr;
    },
  };
}

describe('lingua http run', () => {
  let server: Server;
  let baseUrl = '';
  let requestCount = 0;
  let lastAuthHeader: string | undefined;
  const tempDirs: string[] = [];

  beforeAll(async () => {
    server = createServer((req, res) => {
      requestCount += 1;
      lastAuthHeader = req.headers.authorization;
      if (req.url === '/health') {
        res.writeHead(200, {
          'content-type': 'application/json',
          'x-echo-auth': req.headers.authorization ?? '',
        });
        res.end(
          JSON.stringify({
            status: 'ok',
            authSeen: req.headers.authorization ?? null,
            token: ['eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9', 'eyJzdWIiOiIxIn0', 'signature12345'].join('.'),
            itemId: 'item-42',
          })
        );
        return;
      }
      if (req.url === '/ids') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            partition: '1',
            orderId: '1024',
            session: 'fake-session-77aa',
            copy: 'id fake-session-77aa',
            pinned: 'pin 77',
          })
        );
        return;
      }
      if (req.url === '/otp') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ otp: '482913', padded: ' 482913\n', blank: ' ' }));
        return;
      }
      if (req.url === '/large') {
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end('A'.repeat(2048));
        return;
      }
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'not found' }));
    });
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('expected TCP address');
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  afterEach(async () => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) await rm(dir, { recursive: true, force: true });
    }
  });

  async function writeFixture(name: string, content: unknown): Promise<string> {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'lingua-http-run-'));
    tempDirs.push(dir);
    const filePath = path.join(dir, name);
    await writeFile(filePath, JSON.stringify(content, null, 2), 'utf8');
    return filePath;
  }

  it('sends secrets on the wire but scrubs them from echoed request, response body/headers, assertions, and captures', async () => {
    const envPath = await writeFixture('local.env.json', {
      version: 1,
      name: 'Local',
      variables: [
        { key: 'baseUrl', value: baseUrl, secret: false },
        { key: 'API_TOKEN', value: '', secret: true },
      ],
    });
    const reqPath = await writeFixture('health.json', {
      kind: 'lingua-http-request',
      schemaVersion: 1,
      name: 'Health',
      method: 'GET',
      url: '{{baseUrl}}/health',
      headers: [{ name: 'Authorization', value: 'Bearer {{API_TOKEN}}', enabled: true }],
      assertions: [
        { id: 'a1', source: 'status', path: '', comparator: 'equals', expected: '200', enabled: true },
        { id: 'a2', source: 'body-json', path: 'status', comparator: 'equals', expected: 'ok', enabled: true },
        {
          id: 'a3',
          source: 'body-json',
          path: 'authSeen',
          comparator: 'contains',
          expected: 'Bearer',
          enabled: true,
        },
      ],
      captures: [
        { id: 'c1', source: 'body-json', path: 'itemId', targetVariable: 'itemId', enabled: true },
        { id: 'c2', source: 'body-json', path: 'token', targetVariable: 'sessionToken', enabled: true },
      ],
    });

    const secret = 'super-secret-token-value-99';
    const fake = createFakeIo({ API_TOKEN: secret });
    const code = await dispatch(
      ['http', 'run', reqPath, '--env', envPath, '--var-from-env', 'API_TOKEN', '--json'],
      fake.io
    );
    expect(code).toBe(CLI_EXIT_CODES.ok);
    // Secret actually reached the wire:
    expect(lastAuthHeader).toBe(`Bearer ${secret}`);
    // ...and NEVER appears anywhere in stdout (body, headers, request echo, assertions, captures):
    expect(fake.stdout).not.toContain(secret);
    expect(fake.stdout).not.toContain('signature12345');

    const payload = JSON.parse(fake.stdout) as { ok: boolean; results: HttpRunFileResult[] };
    expect(payload.ok).toBe(true);
    const result = payload.results[0]!;
    expect(result.response?.status).toBe(200);
    expect(result.request?.headers[0]?.value).toBe('Bearer {{API_TOKEN}}');
    expect(result.assertions?.[2]?.pass).toBe(true);
    expect(result.assertions?.[2]?.actual).toBe('Bearer <redacted>');
    expect(result.captures).toEqual([
      { targetVariable: 'itemId', value: 'item-42', masked: false },
      { targetVariable: 'sessionToken', value: '[REDACTED]', masked: true },
    ]);
  });

  it.each([
    ['no surrounding whitespace', '', ''],
    ['a trailing LF', '', '\n'],
    ['a trailing CRLF', '', '\r\n'],
    ['a trailing space and tab', '', ' \t'],
    ['leading whitespace', ' \t\r\n', ''],
  ])('scrubs an echoed secret passed with %s', async (_label, lead, trail) => {
    const reqPath = await writeFixture('echo.json', {
      kind: 'lingua-http-request',
      schemaVersion: 1,
      name: 'Echo',
      method: 'GET',
      url: `${baseUrl}/health`,
      headers: [{ name: 'Authorization', value: '{{API_TOKEN}}', enabled: true }],
      assertions: [
        { id: 'a1', source: 'body-json', path: 'authSeen', comparator: 'contains', expected: 'fake', enabled: true },
      ],
      captures: [{ id: 'c1', source: 'header', path: 'x-echo-auth', targetVariable: 'seen', enabled: true }],
    });

    const fake = createFakeIo({ API_TOKEN: `${lead}fake-echo-value-42${trail}` });
    const code = await dispatch(
      ['http', 'run', reqPath, '--var-from-env', 'API_TOKEN', '--json'],
      fake.io
    );
    expect(code).toBe(CLI_EXIT_CODES.ok);
    expect(lastAuthHeader).toBe('fake-echo-value-42');
    expect(fake.stdout).not.toContain('fake-echo-value-42');
    const result = (JSON.parse(fake.stdout) as { results: HttpRunFileResult[] }).results[0]!;
    expect(result.response?.headers.find((h) => h.name === 'x-echo-auth')?.value).toBe('<redacted>');
    expect(result.assertions?.[0]?.actual).toBe('<redacted>');
    expect(result.captures).toEqual([{ targetVariable: 'seen', value: '<redacted>', masked: true }]);
  });

  it('scrubs captures against known secrets and only long values from masked captures', async () => {
    const capture = (id: string, path: string, targetVariable: string) => ({
      id,
      source: 'body-json',
      path,
      targetVariable,
      enabled: true,
    });
    const reqPath = await writeFixture('ids.json', {
      kind: 'lingua-http-request',
      schemaVersion: 1,
      name: 'Ids',
      method: 'GET',
      url: `${baseUrl}/ids`,
      headers: [{ name: 'X-Pin', value: '{{PIN}}', enabled: true }],
      captures: [
        capture('c1', 'partition', 'partition_key'),
        capture('c2', 'orderId', 'orderId'),
        capture('c3', 'session', 'session'),
        capture('c4', 'copy', 'copy'),
        capture('c5', 'pinned', 'pinned'),
      ],
    });

    const fake = createFakeIo({ PIN: '77' });
    const code = await dispatch(['http', 'run', reqPath, '--var-from-env', 'PIN', '--json'], fake.io);
    expect(code).toBe(CLI_EXIT_CODES.ok);
    const result = (JSON.parse(fake.stdout) as { results: HttpRunFileResult[] }).results[0]!;
    expect(result.captures).toEqual([
      { targetVariable: 'partition_key', value: '[REDACTED]', masked: true },
      { targetVariable: 'orderId', value: '1024', masked: false },
      { targetVariable: 'session', value: '[REDACTED]', masked: true },
      { targetVariable: 'copy', value: 'id <redacted>', masked: true },
      { targetVariable: 'pinned', value: 'pin <redacted>', masked: true },
    ]);
  });

  it('masks a capture equal to a masked one whatever its length, but not a blank one', async () => {
    const capture = (path: string, targetVariable: string) => ({
      id: targetVariable,
      source: 'body-json',
      path,
      targetVariable,
      enabled: true,
    });
    const reqPath = await writeFixture('otp.json', {
      kind: 'lingua-http-request',
      schemaVersion: 1,
      name: 'Otp',
      method: 'GET',
      url: `${baseUrl}/otp`,
      captures: [
        capture('otp', 'login_token'),
        capture('otp', 'code'),
        capture('padded', 'paddedCode'),
        capture('blank', 'blank_token'),
        capture('blank', 'note'),
      ],
    });

    const fake = createFakeIo();
    const code = await dispatch(['http', 'run', reqPath, '--json'], fake.io);
    expect(code).toBe(CLI_EXIT_CODES.ok);
    const result = (JSON.parse(fake.stdout) as { results: HttpRunFileResult[] }).results[0]!;
    expect(result.captures).toEqual([
      { targetVariable: 'login_token', value: '[REDACTED]', masked: true },
      { targetVariable: 'code', value: '[REDACTED]', masked: true },
      { targetVariable: 'paddedCode', value: '[REDACTED]', masked: true },
      { targetVariable: 'blank_token', value: '[REDACTED]', masked: true },
      { targetVariable: 'note', value: ' ', masked: false },
    ]);
  });

  it('redacts literal secrets embedded in the request file from the echoed request', async () => {
    const syntheticToken = ['ghp', 'literalSecretToken1234567890'].join('_');
    const reqPath = await writeFixture('literal.json', {
      kind: 'lingua-http-request',
      schemaVersion: 1,
      name: 'Literal',
      method: 'GET',
      url: `${baseUrl}/health`,
      auth: { kind: 'bearer', token: syntheticToken },
      variables: [{ id: 'v1', key: 'API_TOKEN', value: 'plain-literal-secret', secret: false }],
    });

    const fake = createFakeIo();
    const code = await dispatch(['http', 'run', reqPath, '--json'], fake.io);
    expect(code).toBe(CLI_EXIT_CODES.ok);
    expect(fake.stdout).not.toContain(syntheticToken);
    expect(fake.stdout).not.toContain('plain-literal-secret');
  });

  it('exits 1 before network access when a referenced variable is missing or a blank secret', async () => {
    const envPath = await writeFixture('blank-secret.env.json', {
      version: 1,
      name: 'Blank',
      variables: [
        { key: 'baseUrl', value: baseUrl, secret: false },
        { key: 'API_TOKEN', value: '', secret: true },
      ],
    });
    const reqPath = await writeFixture('needs-secret.json', {
      kind: 'lingua-http-request',
      schemaVersion: 1,
      name: 'Needs secret',
      method: 'GET',
      url: '{{baseUrl}}/health',
      headers: [{ name: 'Authorization', value: 'Bearer {{API_TOKEN}}', enabled: true }],
    });

    const before = requestCount;
    const fake = createFakeIo();
    const code = await dispatch(['http', 'run', reqPath, '--env', envPath, '--json'], fake.io);
    expect(code).toBe(CLI_EXIT_CODES.userInputError);
    expect(requestCount).toBe(before);
    const payload = JSON.parse(fake.stdout) as { results: HttpRunFileResult[] };
    expect(payload.results[0]?.reason).toBe('unresolved-variables');
  });

  it('evaluates assertions on 4xx/5xx responses so 404 contracts can pass (and fails 404 without assertions)', async () => {
    const contract404 = await writeFixture('expect-404.json', {
      kind: 'lingua-http-request',
      schemaVersion: 1,
      name: 'Expect 404',
      method: 'GET',
      url: `${baseUrl}/missing`,
      assertions: [
        { id: 'a1', source: 'status', path: '', comparator: 'equals', expected: '404', enabled: true },
      ],
    });
    const fakeOk = createFakeIo();
    expect(await dispatch(['http', 'run', contract404, '--json'], fakeOk.io)).toBe(CLI_EXIT_CODES.ok);
    const okPayload = JSON.parse(fakeOk.stdout) as { ok: boolean; results: HttpRunFileResult[] };
    expect(okPayload.ok).toBe(true);
    expect(okPayload.results[0]?.response?.status).toBe(404);

    const bare404 = await writeFixture('bare-404.json', {
      kind: 'lingua-http-request',
      schemaVersion: 1,
      name: 'Bare 404',
      method: 'GET',
      url: `${baseUrl}/missing`,
    });
    const fakeFail = createFakeIo();
    expect(await dispatch(['http', 'run', bare404, '--json'], fakeFail.io)).toBe(
      CLI_EXIT_CODES.runtimeError
    );
  });

  it('exits 5 when an assertion fails', async () => {
    const reqPath = await writeFixture('fail-assert.json', {
      kind: 'lingua-http-request',
      schemaVersion: 1,
      name: 'Expect 201',
      method: 'GET',
      url: `${baseUrl}/health`,
      assertions: [
        { id: 'a1', source: 'status', path: '', comparator: 'equals', expected: '201', enabled: true },
      ],
    });

    const fake = createFakeIo();
    const code = await dispatch(['http', 'run', reqPath, '--json'], fake.io);
    expect(code).toBe(CLI_EXIT_CODES.verificationFailed);
    const payload = JSON.parse(fake.stdout) as { ok: boolean; results: HttpRunFileResult[] };
    expect(payload.ok).toBe(false);
    expect(payload.results[0]?.assertions?.[0]?.pass).toBe(false);
  });

  it('truncates response bodies past --max-body and reports bodyTruncated and bodyBytes', async () => {
    const reqPath = await writeFixture('large.json', {
      kind: 'lingua-http-request',
      schemaVersion: 1,
      name: 'Large',
      method: 'GET',
      url: `${baseUrl}/large`,
    });

    const fake = createFakeIo();
    const code = await dispatch(['http', 'run', reqPath, '--max-body', '128', '--json'], fake.io);
    expect(code).toBe(CLI_EXIT_CODES.ok);
    const payload = JSON.parse(fake.stdout) as { results: HttpRunFileResult[] };
    const response = payload.results[0]!.response!;
    expect(response.body.length).toBe(128);
    expect(response.bodyTruncated).toBe(true);
    expect(response.bodyBytes).toBe(2048);
  });

  it('exits 3 when targeting a non-loopback private or cloud metadata host without --allow-private-hosts', async () => {
    const reqPath = await writeFixture('metadata.json', {
      kind: 'lingua-http-request',
      schemaVersion: 1,
      name: 'Metadata',
      method: 'GET',
      url: 'http://169.254.169.254/latest/meta-data/',
    });

    const fake = createFakeIo();
    const code = await dispatch(['http', 'run', reqPath, '--json'], fake.io);
    expect(code).toBe(CLI_EXIT_CODES.unsupportedCapability);
    const payload = JSON.parse(fake.stdout) as { results: HttpRunFileResult[] };
    expect(payload.results[0]?.reason).toBe('private-host-blocked');
  });
});
