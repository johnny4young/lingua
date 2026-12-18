/**
 * "Explain this error" request builder + redaction.
 *
 * The core is pure (no network); these tests pin the redaction posture and
 * the consent-preview construction that the AI feature's "no silent network
 * call" guarantee rests on.
 */

import { describe, expect, it } from 'vitest';
import { nextPrivateKeyState } from '../../src/shared/privateKeyBlock';
import {
  answerLanguageFor,
  redactSecretsFromOutput,
  buildExplainErrorRequest,
  redactSecretsFromCode,
  redactSecretsFromExcerpt,
  MAX_EXPLAIN_CODE_CHARS, formatRuntimeValues } from '../../src/shared/ai/explainError';
import { FAKE_DSN, FAKE_GITHUB_PAT, FAKE_JWT } from './secret.fixtures';

describe('redactSecretsFromExcerpt', () => {
  it('masks a SQL literal the line-based mask cannot read, only in SQL', () => {
    const sql = "CREATE USER app PASSWORD 'hunter2'";
    expect(redactSecretsFromExcerpt(sql, 'sql').code).not.toContain('hunter2');
    expect(redactSecretsFromExcerpt(sql, 'sql').redactedCount).toBe(1);
    expect(redactSecretsFromExcerpt(sql, 'python').code).toContain('hunter2');
  });

  it('reaches the request sent for an error', () => {
    const request = buildExplainErrorRequest({ errorMessage: 'boom', code: "CREATE USER app PASSWORD 'hunter2'", language: 'sql' });
    expect(JSON.stringify(request)).not.toContain('hunter2');
  });
});

describe('redactSecretsFromCode', () => {
  it('masks a string assigned to a secret-looking identifier', () => {
    const { code, redactedCount } = redactSecretsFromCode(
      'API_KEY = "super-secret-value"\nname = "alice"'
    );
    expect(code).toContain('API_KEY = "<redacted>"');
    expect(code).toContain('name = "alice"'); // non-secret name untouched
    expect(redactedCount).toBe(1);
  });

  it('masks secret assignments across = and : syntaxes', () => {
    const { code } = redactSecretsFromCode(
      "const password = 'p@ss'\npassword: 'other'"
    );
    expect(code).not.toContain('p@ss');
    expect(code).not.toContain("'other'");
    expect(code).toContain('<redacted>');
  });

  it('masks token-shaped values anywhere, regardless of name', () => {
    const { code, redactedCount } = redactSecretsFromCode(
      `client.use("sk-ant-abcdefghijklmnop1234")\n// ${FAKE_GITHUB_PAT}`
    );
    expect(code).not.toContain('sk-ant-abcdefghijklmnop1234');
    expect(code).not.toContain(FAKE_GITHUB_PAT);
    expect(redactedCount).toBeGreaterThanOrEqual(2);
  });

  it('leaves secret-free code untouched (no false positives on plain code)', () => {
    const src = 'def add(a, b):\n    return a + b\nprint(add(1, 2))';
    const { code, redactedCount } = redactSecretsFromCode(src);
    expect(code).toBe(src);
    expect(redactedCount).toBe(0);
  });
});

describe('buildExplainErrorRequest', () => {
  it('builds system + user messages with the error and code', () => {
    const req = buildExplainErrorRequest({
      errorMessage: "NameError: name 'x' is not defined",
      code: 'print(x)',
      language: 'python',
      filename: 'main.py',
    });
    expect(req.messages).toHaveLength(2);
    expect(req.messages[0]!.role).toBe('system');
    expect(req.messages[1]!.role).toBe('user');
    expect(req.messages[1]!.content).toContain('NameError');
    expect(req.messages[1]!.content).toContain('print(x)');
    expect(req.messages[1]!.content).toContain('Language: python (main.py)');
  });

  it('redacts secrets in the code by default and flags it', () => {
    const req = buildExplainErrorRequest({
      errorMessage: 'boom',
      code: 'TOKEN = "sk-ant-abcdefghijklmnop1234"',
      language: 'python',
    });
    expect(req.redacted).toBe(true);
    // The consent surface renders "N secrets redacted" from the count, so the
    // request exposes the number — not just the boolean (Local AI ADR).
    expect(req.redactedCount).toBe(1);
    expect(req.messages[1]!.content).not.toContain('sk-ant-abcdefghijklmnop1234');
    // The preview shows exactly what would be sent — also redacted.
    expect(req.preview).not.toContain('sk-ant-abcdefghijklmnop1234');
  });

  it('can be told not to redact (redact: false)', () => {
    const req = buildExplainErrorRequest({
      errorMessage: 'boom',
      code: 'API_KEY = "keep-me"',
      language: 'javascript',
      redact: false,
    });
    expect(req.redacted).toBe(false);
    expect(req.messages[1]!.content).toContain('keep-me');
  });

  it('exposes a consent preview mirroring the message payload', () => {
    const req = buildExplainErrorRequest({
      errorMessage: 'boom',
      code: 'x',
      language: 'python',
    });
    expect(req.preview).toContain('will be sent to your configured AI endpoint');
    expect(req.preview).toContain('[system]');
    expect(req.preview).toContain('[user]');
  });

  it('bounds a huge code excerpt so it cannot be sent by accident', () => {
    const req = buildExplainErrorRequest({
      errorMessage: 'boom',
      code: 'a'.repeat(MAX_EXPLAIN_CODE_CHARS + 5000),
      language: 'python',
    });
    expect(req.messages[1]!.content).toContain('[truncated]');
    expect(req.messages[1]!.content.length).toBeLessThan(
      MAX_EXPLAIN_CODE_CHARS + 500
    );
  });

  it('passes a model id through when provided', () => {
    const req = buildExplainErrorRequest({
      errorMessage: 'boom',
      code: 'x',
      language: 'python',
      model: 'gpt-4o-mini',
    });
    expect(req.model).toBe('gpt-4o-mini');
  });

  it('includes the runtime note in the user content AND the consent preview', () => {
    const req = buildExplainErrorRequest({
      errorMessage: 'boom',
      code: 'x',
      language: 'python',
      runtimeNote: 'Python runs on Pyodide: micropip only.',
    });
    expect(req.messages[1]!.content).toContain(
      'Runtime: Python runs on Pyodide: micropip only.'
    );
    // Consent honesty: context added to the payload is context the user sees.
    expect(req.preview).toContain('Runtime: Python runs on Pyodide');
  });

  it('omits the Runtime line entirely when no note is provided', () => {
    const req = buildExplainErrorRequest({
      errorMessage: 'boom',
      code: 'x',
      language: 'python',
    });
    expect(req.messages[1]!.content).not.toContain('Runtime:');
  });
});

describe('answer language', () => {
  it('asks for the UI language only when it is not English', () => {
    expect(answerLanguageFor('es')).toBe('Spanish');
    expect(answerLanguageFor('es-MX')).toBe('Spanish');
    expect(answerLanguageFor('en')).toBeUndefined();
    const spanish = buildExplainErrorRequest({
      errorMessage: 'TypeError',
      code: 'x.y',
      language: 'javascript',
      answerLanguage: 'Spanish',
    });
    expect(spanish.messages[1]!.content).toContain('Answer in: Spanish\n');
    expect(spanish.preview).toContain('Answer in: Spanish');
    const english = buildExplainErrorRequest({ errorMessage: 'TypeError', code: 'x.y', language: 'javascript' });
    expect(english.messages[1]!.content).not.toContain('Answer in:');
  });
});

describe('runtime values', () => {
  it('hides secret names, masks token values and caps each value', () => {
    const { code, redactedCount } = formatRuntimeValues({
      apiKey: 'plain-looking',
      session: FAKE_JWT,
      user: '{ id: 7,\n  profile: null }',
      long: 'x'.repeat(300),
    });
    expect(code.split('\n')).toEqual([
      'apiKey = <redacted>',
      'session = <redacted>',
      'user = { id: 7, profile: null }',
      `long = ${'x'.repeat(200)}…`,
    ]);
    expect(redactedCount).toBe(2);
  });

  it('masks secret-named fields inside a serialized value', () => {
    const { code, redactedCount } = formatRuntimeValues({ config: '{"apiKey":"abc123","url":"x", password: hunter2}' });
    expect(code).toBe('config = {"apiKey":<redacted>,"url":"x", password: <redacted>}');
    expect(redactedCount).toBe(2);
  });

  it('masks secrets nested in objects, header-style keys, Ruby hashes and cut-off values', () => {
    const cases: [string, string][] = [
      ["{'db': {'password': 'correct horse battery'}, 'port': 5432}", "{'db': {'password': <redacted>}, 'port': 5432}"],
      ["{'X-Api-Key': 'k123', 'Authorization': 'Bearer abc'}", "{'X-Api-Key': <redacted>, 'Authorization': <redacted>}"],
      ['{"password"=>"x y", "name"=>"ok"}', '{"password"=><redacted>, "name"=>"ok"}'],
      ["{'password': 'correct horse batt", "{'password': <redacted>"],
      ['main.Config {APIKey: "s3cr3t-value", AWSSecret: "zz", Name: "a"}', 'main.Config {APIKey: <redacted>, AWSSecret: <redacted>, Name: "a"}'],
    ];
    for (const [raw, expected] of cases) expect(formatRuntimeValues({ value: raw }).code, raw).toBe(`value = ${expected}`);
  });

  it('masks URL credentials and more token shapes', () => {
    const stripe = ['sk', 'live', 'a'.repeat(20)].join('_');
    const { code } = formatRuntimeValues({ dsn: FAKE_DSN, key: stripe, header: `Bearer ${'t'.repeat(20)}` });
    expect(code).toBe('dsn = postgres://admin:<redacted>@db:5432/app\nkey = <redacted>\nheader = <redacted>');
  });

  it('adds them to the payload and the preview only when given', () => {
    const base = { errorMessage: 'TypeError: x', code: 'let user = null;', language: 'javascript' };
    expect(buildExplainErrorRequest(base).preview).not.toContain('Runtime values');
    const withValues = buildExplainErrorRequest({ ...base, runtimeValues: { user: 'null', token: 'abc' } });
    expect(withValues.messages[1]!.content).toContain('Runtime values:\nuser = null\ntoken = <redacted>');
    expect(withValues.preview).toContain('token = <redacted>');
    expect(withValues.redactedCount).toBe(1);
  });
});

describe('redactSecretsFromOutput', () => {
  it('masks what printed env vars, objects and connection strings show', () => {
    const output = [
      'DATABASE_URL=postgres://admin:hunter2pass@db/app',
      "environ({'AWS_SECRET_ACCESS_KEY': 'wJalrXUtnFEMIabcdefghij', 'HOME': '/root'})",
      "{ password: 'hunter2', apiKey: 'abc', name: 'Ada' }",
      'API_KEY=abc123',
      'GET /cb?access_token=xyz789&page=2',
      'total = 3',
    ].join('\n');
    const { code, redactedCount } = redactSecretsFromOutput(output);
    for (const secret of ['hunter2pass', 'wJalrXUtnFEMIabcdefghij', 'hunter2', "'abc'", 'abc123', 'xyz789']) expect(code).not.toContain(secret);
    expect(code).toContain("'HOME': '/root'");
    expect(code).toContain("name: 'Ada'");
    expect(code).toContain('total = 3');
    expect(redactedCount).toBeGreaterThanOrEqual(6);
  });

  it('does not count a value twice', () => {
    expect(redactSecretsFromOutput('const API_KEY = "abcdefghijkl"').redactedCount).toBe(1);
  });

  it('masks secrets after non-secret prefixes, in logfmt, query strings, and quoted values', () => {
    const cases = [
      ['Error: api_key=mysecret123', 'mysecret123'],
      ['ValueError: failed with password=hunter2', 'hunter2'],
      ['user=alice password=hunter2', 'hunter2'],
      ['https://example.com?foo=1&api_key=mysecret123', 'mysecret123'],
      ['dsn = "host=db.prod password=hunter2"', 'hunter2'],
    ] as const;
    for (const [input, secret] of cases) {
      const { code, redactedCount } = redactSecretsFromOutput(input);
      expect(code, input).not.toContain(secret);
      expect(code, input).toContain('<redacted>');
      expect(redactedCount, input).toBeGreaterThanOrEqual(1);
    }
    expect(redactSecretsFromOutput('user=alice password=hunter2').code).toBe('user=alice password=<redacted>');
    expect(redactSecretsFromOutput('dsn = "host=db.prod password=hunter2"').code).toBe('dsn = "host=db.prod password=<redacted>"');
  });

  it('masks URL credentials, JSON keys, Go :=, backticks, Basic tokens, and truncated assignments in code', () => {
    const samples = [
      ['const url = "postgres://admin:secret@host/db"', 'secret'],
      ['{"api_key": "secret-val", "name": "ok"}', 'secret-val'],
      ['apiKey := "go-secret-val"', 'go-secret-val'],
      ['const API_KEY = `backtick-secret`', 'backtick-secret'],
      ['Authorization: Basic dXNlcjpwYXNz', 'dXNlcjpwYXNz'],
      ['const API_KEY = "unterminated-secret-near-cap', 'unterminated-secret-near-cap'],
    ] as const;
    for (const [input, secret] of samples) {
      const { code, redactedCount } = redactSecretsFromCode(input);
      expect(code, input).not.toContain(secret);
      expect(code, input).toContain('<redacted>');
      expect(redactedCount, input).toBeGreaterThanOrEqual(1);
    }
    expect(redactSecretsFromCode('Basic authentication is enabled').code).toBe('Basic authentication is enabled');
  });

  it('masks an unquoted value that contains spaces through the end of its delimiter', () => {
    expect(redactSecretsFromOutput('password: correct horse battery staple').code).toBe('password: <redacted>');
    expect(redactSecretsFromOutput('DB_PASSWORD=p@ss word123').code).toBe('DB_PASSWORD=<redacted>');
    expect(redactSecretsFromOutput('{"a": 1, token: abc def, ok: 2}').code).toBe('{"a": 1, token: <redacted>, ok: 2}');
  });

  it('masks a quoted assignment whose value holds an escaped quote', () => {
    const { code } = redactSecretsFromCode('const API_KEY = "abc\\"def";');
    expect(code).toBe('const API_KEY = "<redacted>";');
    expect(redactSecretsFromOutput('const API_KEY = "abc\\"def";').code).toBe('const API_KEY = "<redacted>";');
  });

  it('masks an unterminated private key only when key material follows, not a bare mention', () => {
    const begin = ['-----BEGIN', 'PRIVATE KEY-----'].join(' ');
    const body = 'MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7';
    const cut = redactSecretsFromCode(`before\n${begin}\n${body}\n${body}\n… [truncated]`);
    expect(cut.code).not.toContain(body);
    expect(cut.code).toContain('before');
    expect(cut.code).toContain('… [truncated]');
    const mention = `const MARKER = '${begin}';\nconst parsed = parse(input);\nreturn parsed;`;
    expect(redactSecretsFromCode(mention).code).toBe(mention);
    const commentOnly = `// header is ${begin}\nconst parsed = parse(input);`;
    expect(redactSecretsFromCode(commentOnly).code).toBe(commentOnly);
  });

  it('agrees with the private key state the workbench slicer uses', () => {
    const begin = ['-----BEGIN', 'PRIVATE KEY-----'].join(' ');
    const end = ['-----END', 'PRIVATE KEY-----'].join(' ');
    const body = 'MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7';
    const cases: Array<{ lines: string[]; redacts: boolean; tracks: boolean }> = [
      { lines: [begin, body, body], redacts: true, tracks: true },
      { lines: [begin, body, end], redacts: true, tracks: true },
      { lines: [begin, `  ${body}`, `  ${body}`], redacts: true, tracks: true },
      { lines: [begin, 'Proc-Type: 4,ENCRYPTED', 'DEK-Info: AES-128-CBC,0123456789ABCDEF', '', body, body], redacts: true, tracks: true },
      { lines: [begin, 'not_base64_but_terminated!', end], redacts: true, tracks: true },
      { lines: [`// ${begin}`, 'const parsed = parse(input);'], redacts: false, tracks: false },
      { lines: [`# ${begin}`, 'parsed = parse(input)'], redacts: false, tracks: false },
      { lines: [`// ${begin}`, `// ${body}`, end], redacts: true, tracks: true },
      { lines: [`# ${begin}`, `# ${body}`, `# ${body}`], redacts: true, tracks: true },
      { lines: [`// ${begin}`, `// ${body}`], redacts: true, tracks: true },
      { lines: [` * ${begin}`, ` * ${body}`], redacts: true, tracks: true },
      // Only a leading comment token exempts a header; a quote earlier on the line does not.
      { lines: [`const label = 'pem'; ${begin}`, 'const parsed = parse(input);'], redacts: false, tracks: true },
      // The redactor only masks material it can see; the tracker fails closed on a bare header.
      { lines: [begin, 'const parsed = parse(input);'], redacts: false, tracks: true },
      { lines: [begin], redacts: false, tracks: true },
    ];
    for (const { lines, redacts, tracks } of cases) {
      expect(nextPrivateKeyState(lines[0]!, false, lines, 0)).toBe(tracks);
      expect(redactSecretsFromCode(lines.join('\n')).code !== lines.join('\n')).toBe(redacts);
    }
    expect(nextPrivateKeyState(end, true, [end], 0)).toBe(false);
    expect(nextPrivateKeyState('plain', true, ['plain'], 0)).toBe(true);
  });

  it('redacts repeated --a sequences in linear time', () => {
    const adversarial = Array.from({ length: 200 }, () => '--a'.repeat(666)).join('\n');
    const started = performance.now();
    const res = redactSecretsFromOutput(adversarial);
    expect(res.redactedCount).toBe(0);
    expect(performance.now() - started).toBeLessThan(200);
  });
});

