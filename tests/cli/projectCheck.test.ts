import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { dispatch } from '../../src/cli/lingua';
import { CLI_EXIT_CODES } from '../../src/cli/exit-codes';
import type { CliIo } from '../../src/cli/io';
import type { ProjectCheckReport } from '../../src/cli/commands/projectCheck';

function createFakeIo(): { io: CliIo; stdout: string; stderr: string } {
  const state = { stdout: '', stderr: '' };
  const io: CliIo = {
    writeStdout(text) {
      state.stdout += text;
    },
    writeStderr(text) {
      state.stderr += text;
    },
    async readFile() {
      throw new Error('unused');
    },
    async readFileBytes() {
      throw new Error('unused');
    },
    async realPath(p) {
      return p;
    },
    async readStdin() {
      return null;
    },
    stdoutSupportsColor: false,
    stderrSupportsColor: false,
    getEnvironmentValue() {
      return undefined;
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

describe('lingua project check', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) await rm(dir, { recursive: true, force: true });
    }
  });

  async function makeProject(): Promise<string> {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'lingua-project-check-'));
    tempDirs.push(dir);
    await mkdir(path.join(dir, '.lingua', 'http'), { recursive: true });
    await mkdir(path.join(dir, '.lingua', 'sql'), { recursive: true });
    return dir;
  }

  it('exits 0 when all HTTP and SQL files are valid and flags secret literals as warnings only', async () => {
    const dir = await makeProject();
    await writeFile(
      path.join(dir, '.lingua', 'http', 'health.json'),
      JSON.stringify({
        kind: 'lingua-http-request',
        schemaVersion: 1,
        name: 'Health',
        method: 'GET',
        url: '{{baseUrl}}/health',
        headers: [{ name: 'Authorization', value: 'Bearer sk-live-1234567890abcdef', enabled: true }],
      }),
      'utf8'
    );
    await writeFile(
      path.join(dir, '.lingua', 'sql', 'orders.sql'),
      '-- lingua-sql-v1\n-- name: Orders\nSELECT id FROM orders LIMIT 10;\n',
      'utf8'
    );

    const fake = createFakeIo();
    const code = await dispatch(['project', 'check', dir, '--json'], fake.io);
    expect(code).toBe(CLI_EXIT_CODES.ok);
    const report = JSON.parse(fake.stdout) as ProjectCheckReport;
    expect(report.ok).toBe(true);
    expect(report.summary).toEqual({
      total: 2,
      ok: 2,
      degraded: 0,
      invalid: 0,
      warnings: 1,
    });
    expect(report.files[0]?.warnings[0]?.code).toBe('secret-literal');
  });

  it('exits 1 when an HTTP file is degraded or invalid, or when a SQL file has no query', async () => {
    const dir = await makeProject();
    await writeFile(
      path.join(dir, '.lingua', 'http', 'degraded.json'),
      JSON.stringify({
        kind: 'lingua-http-request',
        schemaVersion: 1,
        name: 'Degraded',
        method: 'GET',
        url: 'https://api.example.com/v1',
        assertions: [{ source: 'not-a-source', comparator: 'equals', expected: '200', enabled: true }],
      }),
      'utf8'
    );
    await writeFile(
      path.join(dir, '.lingua', 'http', 'broken.json'),
      '{ not valid json',
      'utf8'
    );
    await writeFile(
      path.join(dir, '.lingua', 'sql', 'empty.sql'),
      '-- lingua-sql-v1\n-- name: Empty\n',
      'utf8'
    );

    const fake = createFakeIo();
    const code = await dispatch(['project', 'check', dir, '--json'], fake.io);
    expect(code).toBe(CLI_EXIT_CODES.userInputError);
    const report = JSON.parse(fake.stdout) as ProjectCheckReport;
    expect(report.ok).toBe(false);
    expect(report.summary).toEqual({
      total: 3,
      ok: 0,
      degraded: 1,
      invalid: 2,
      warnings: 0,
    });
    const degraded = report.files.find((f) => f.path.endsWith('degraded.json'));
    expect(degraded?.status).toBe('degraded');
    expect(degraded?.dropped).toEqual(['assertions']);
  });

  it('exits 1 when an HTTP file has an invalid method, non-string url, or malformed headers/variables', async () => {
    const dir = await makeProject();
    await writeFile(
      path.join(dir, '.lingua', 'http', 'bad-method.json'),
      JSON.stringify({ kind: 'lingua-http-request', schemaVersion: 1, method: 'FETCH', url: 7 }),
      'utf8'
    );
    await writeFile(
      path.join(dir, '.lingua', 'http', 'bad-vars.json'),
      JSON.stringify({
        kind: 'lingua-http-request',
        schemaVersion: 1,
        name: 'Bad vars',
        method: 'GET',
        url: 'https://api.example.com/v1',
        headers: 'not-an-array',
        variables: 'nope',
      }),
      'utf8'
    );

    const fake = createFakeIo();
    const code = await dispatch(['project', 'check', dir, '--json'], fake.io);
    expect(code).toBe(CLI_EXIT_CODES.userInputError);
    const report = JSON.parse(fake.stdout) as ProjectCheckReport;
    expect(report.files.find((f) => f.path.endsWith('bad-method.json'))?.status).toBe('invalid');
    const badVars = report.files.find((f) => f.path.endsWith('bad-vars.json'));
    expect(badVars?.status).toBe('degraded');
    expect(badVars?.dropped).toEqual(expect.arrayContaining(['headers', 'variables']));
  });

  it('flags secret literals in INSERT VALUES SQL files as warnings', async () => {
    const dir = await makeProject();
    await writeFile(
      path.join(dir, '.lingua', 'sql', 'seed.sql'),
      "-- lingua-sql-v1\n-- name: Seed\nINSERT INTO users (email, password) VALUES ('a@b.c', 'clave');\n",
      'utf8'
    );

    const fake = createFakeIo();
    const code = await dispatch(['project', 'check', dir, '--json'], fake.io);
    expect(code).toBe(CLI_EXIT_CODES.ok);
    const report = JSON.parse(fake.stdout) as ProjectCheckReport;
    expect(report.ok).toBe(true);
    expect(report.summary.warnings).toBe(1);
    expect(report.files[0]?.warnings[0]?.code).toBe('secret-literal');
  });

  it('exits 1 when the target directory does not exist', async () => {
    const fake = createFakeIo();
    const code = await dispatch(
      ['project', 'check', path.join(os.tmpdir(), 'lingua-nonexistent-dir-xyz'), '--json'],
      fake.io
    );
    expect(code).toBe(CLI_EXIT_CODES.userInputError);
    expect(JSON.parse(fake.stdout)).toMatchObject({ ok: false, reason: 'directory-unreadable' });
  });
});
