// SPDX-License-Identifier: MIT

import { link, lstat, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { runVerifyCapsuleCommand } from '../../../src/cli/commands/capsuleVerify';
import { runTargetCommand } from '../../../src/cli/commands/run';
import { CLI_EXIT_CODES } from '../../../src/cli/exit-codes';
import { createFakeIo } from '../io-fake';

const roots: string[] = [];

async function writeScript(source: string, extension = 'js'): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'lingua-cli-run-'));
  roots.push(root);
  const file = path.join(root, `script.${extension}`);
  await writeFile(file, source, 'utf8');
  return file;
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
});

describe('lingua run command', () => {
  it('executes a source file with stdin, args, and explicit environment', async () => {
    const script = await writeScript(
      'let s=""; process.stdin.on("data", c => s += c); process.stdin.on("end", () => console.log(`${process.env.MODE}:${process.argv[2]}:${s}`));'
    );
    const { io, state } = createFakeIo({ stdin: 'payload' });
    const code = await runTargetCommand(
      {
        target: script,
        timeoutMs: 2_000,
        env: [{ key: 'MODE', value: 'ci' }],
        programArgs: ['Lingua'],
        json: false,
        quiet: false,
      },
      io
    );
    expect(code).toBe(CLI_EXIT_CODES.ok);
    expect(state.stdout).toBe('ci:Lingua:payload\n');
    expect(state.stderr).toBe('');
  });

  it('bounds the wait on a piped stdin that never closes', async () => {
    const script = await writeScript('console.log("never")');
    const { io, state } = createFakeIo();
    let released = false;
    io.readStdin = options =>
      new Promise((_resolve, reject) => {
        options?.signal?.addEventListener('abort', () => {
          released = true;
          reject(new Error('aborted'));
        });
      });
    const startedAt = Date.now();
    const code = await runTargetCommand(
      { target: script, timeoutMs: 200, env: [], programArgs: [], json: true, quiet: false },
      io
    );
    expect(code).toBe(CLI_EXIT_CODES.runtimeError);
    expect(Date.now() - startedAt).toBeLessThan(2_000);
    expect(released).toBe(true);
    expect(JSON.parse(state.stdout)).toMatchObject({ ok: false, reason: 'timeout' });
  });

  it('starts the program clock after a slow stdin producer closes', async () => {
    const script = await writeScript('setTimeout(() => console.log("done"), 500)');
    const { io, state } = createFakeIo();
    io.readStdin = () => new Promise(resolve => setTimeout(() => resolve('input'), 700));
    const code = await runTargetCommand(
      { target: script, timeoutMs: 1_000, env: [], programArgs: [], json: true, quiet: false },
      io
    );
    expect(JSON.parse(state.stdout)).toMatchObject({ ok: true });
    expect(code).toBe(CLI_EXIT_CODES.ok);
  });

  it('emits one machine-readable JSON body', async () => {
    const script = await writeScript('console.log("json-run")');
    const { io, state } = createFakeIo();
    const code = await runTargetCommand(
      {
        target: script,
        env: [],
        programArgs: [],
        json: true,
        quiet: false,
      },
      io
    );
    expect(code).toBe(CLI_EXIT_CODES.ok);
    expect(JSON.parse(state.stdout)).toMatchObject({
      ok: true,
      run: {
        status: 'success',
        runtime: 'node',
        stdout: 'json-run\n',
      },
    });
    expect(state.stderr).toBe('');
  });

  it('promotes runtime failure reason and detail into the stable JSON envelope', async () => {
    const script = await writeScript('process.stderr.write("boom\\n"); process.exit(7)');
    const { io, state } = createFakeIo();
    const code = await runTargetCommand(
      {
        target: script,
        env: [],
        programArgs: [],
        json: true,
        quiet: false,
      },
      io
    );
    expect(code).toBe(CLI_EXIT_CODES.runtimeError);
    expect(JSON.parse(state.stdout)).toMatchObject({
      ok: false,
      reason: 'non-zero-exit',
      detail: expect.any(String),
      run: { status: 'error', reason: 'non-zero-exit', exitCode: 7, stderr: 'boom\n' },
    });
    expect(state.stderr).toBe('');
  });

  it('returns a runtime exit and a timeout envelope for a hanging program', async () => {
    const script = await writeScript('setInterval(() => {}, 1_000)');
    const { io, state } = createFakeIo();
    const code = await runTargetCommand(
      {
        target: script,
        timeoutMs: 100,
        env: [],
        programArgs: [],
        json: true,
        quiet: false,
      },
      io
    );

    expect(code).toBe(CLI_EXIT_CODES.runtimeError);
    expect(JSON.parse(state.stdout)).toMatchObject({
      ok: false,
      reason: 'timeout',
      run: { status: 'timeout', reason: 'timeout', runtime: 'node' },
    });
    expect(state.stderr).toBe('');
  });

  it('maps missing and unsupported targets to stable preflight exits', async () => {
    const missing = createFakeIo();
    expect(
      await runTargetCommand(
        {
          target: '/definitely/not/a/lingua-target',
          env: [],
          programArgs: [],
          json: false,
          quiet: false,
        },
        missing.io
      )
    ).toBe(CLI_EXIT_CODES.userInputError);
    expect(missing.state.stderr).toContain('target-not-found');

    const text = await writeScript('not executable', 'txt');
    const unsupported = createFakeIo();
    expect(
      await runTargetCommand(
        {
          target: text,
          env: [],
          programArgs: [],
          json: false,
          quiet: false,
        },
        unsupported.io
      )
    ).toBe(CLI_EXIT_CODES.unsupportedCapability);
    expect(unsupported.state.stderr).toContain('unsupported-file-type');
  });

  it('refuses loader-injection environment variables before execution', async () => {
    const script = await writeScript('console.log("must-not-run")');
    const { io, state } = createFakeIo();
    const code = await runTargetCommand(
      {
        target: script,
        env: [{ key: 'NODE_OPTIONS', value: '--require=./inject.cjs' }],
        programArgs: [],
        json: true,
        quiet: false,
      },
      io
    );
    expect(code).toBe(CLI_EXIT_CODES.userInputError);
    expect(JSON.parse(state.stdout)).toMatchObject({
      ok: false,
      reason: 'blocked-environment-variable',
    });
  });

  it('saves a redacted, host-path-scrubbed Run Capsule with --save-capsule', async () => {
    const fakeToken = ['sk', 'test', '1234567890abcdef1234567890'].join('_');
    const script = await writeScript(
      `console.log(${JSON.stringify(`${os.homedir()}/secret token=${fakeToken}`)});`
    );
    const outPath = path.join(path.dirname(script), 'saved.capsule.json');
    const { io, state } = createFakeIo();
    const code = await runTargetCommand(
      {
        target: script,
        saveCapsulePath: outPath,
        cliVersion: '2.7.0',
        env: [],
        programArgs: [],
        json: true,
        quiet: false,
      },
      io
    );
    expect(code).toBe(CLI_EXIT_CODES.ok);
    const parsed = JSON.parse(state.stdout);
    expect(parsed.savedCapsule).toMatchObject({ path: outPath });
    expect(parsed.savedCapsule.redaction.count).toBeGreaterThan(0);
    const written = state.writtenFiles[outPath]!;
    expect(written).toBeDefined();
    const capsule = JSON.parse(written);
    expect(capsule.result.stdout).toBe('<home>/secret token=<redacted>\n');
    expect(capsule.result.stdout).not.toContain(fakeToken);
    expect(capsule.result.stdout).not.toContain(os.homedir());
    expect(capsule).toMatchObject({
      version: 1,
      tab: { language: 'javascript', runtimeMode: 'node', workflowMode: 'run' },
      environment: { platform: 'desktop', runner: 'node', runtime: 'node' },
      result: { status: 'success' },
    });
  });

  it.each([
    ['inline', ''],
    ['staged', `// ${'x'.repeat(1_200_000)}\n`],
  ])('verifies a saved capsule that reads process.argv.slice(2) (%s)', async (_mode, padding) => {
    const script = await writeScript(`${padding}console.log(JSON.stringify(process.argv.slice(2)));`);
    const outPath = path.join(path.dirname(script), 'argv.capsule.json');
    const save = createFakeIo();
    expect(
      await runTargetCommand(
        { target: script, saveCapsulePath: outPath, env: [], programArgs: ['one', '--two'], json: true, quiet: false },
        save.io
      )
    ).toBe(CLI_EXIT_CODES.ok);
    const written = save.state.writtenFiles[outPath]!;
    expect(JSON.parse(written).input).toMatchObject({ args: ['one', '--two'], argvConvention: 'file' });
    expect(JSON.parse(written).result.stdout).toBe('["one","--two"]\n');

    const verify = createFakeIo({ files: { [outPath]: written } });
    const exit = await runVerifyCapsuleCommand(
      { filePath: outPath, json: true, quiet: false, env: [], timeoutMs: 10_000 },
      verify.io
    );
    expect(exit).toBe(CLI_EXIT_CODES.ok);
    expect(JSON.parse(verify.state.stdout)).toMatchObject({ verdict: 'pass' });
  });

  it('verifies a small saved capsule guarded by require.main', async () => {
    const script = await writeScript(
      'if (require.main === module) console.log(JSON.stringify(process.argv.slice(2)));'
    );
    const outPath = path.join(path.dirname(script), 'main.capsule.json');
    const save = createFakeIo();
    await runTargetCommand(
      { target: script, saveCapsulePath: outPath, env: [], programArgs: ['a'], json: true, quiet: false },
      save.io
    );
    const written = save.state.writtenFiles[outPath]!;
    expect(JSON.parse(written).result.stdout).toBe('["a"]\n');
    const verify = createFakeIo({ files: { [outPath]: written } });
    expect(
      await runVerifyCapsuleCommand(
        { filePath: outPath, json: true, quiet: false, env: [], timeoutMs: 10_000 },
        verify.io
      )
    ).toBe(CLI_EXIT_CODES.ok);
    expect(JSON.parse(verify.state.stdout)).toMatchObject({ verdict: 'pass' });
  });

  it('records only the inputs that saving actually redacted', async () => {
    const script = await writeScript('process.stdin.pipe(process.stdout)');
    const outPath = path.join(path.dirname(script), 'stdin.capsule.json');
    const { io, state } = createFakeIo({ stdin: `${os.homedir()}/notes.txt\n` });
    expect(
      await runTargetCommand(
        { target: script, saveCapsulePath: outPath, env: [], programArgs: ['plain'], json: true, quiet: false },
        io
      )
    ).toBe(CLI_EXIT_CODES.ok);
    const privacy = JSON.parse(state.writtenFiles[outPath]!).privacy;
    expect(privacy.redactedInputs).toEqual(['stdin']);
    // Older verifiers ignore redactedInputs but fail closed on input.* omissions.
    expect(privacy.omittedFields).toContain('input.stdin');
    expect(privacy.omittedFields).not.toContain('input.args');
  });

  it('refuses --save-capsule on directories and symlink destinations', async () => {
    const script = await writeScript('console.log("ok")');
    const dir = path.dirname(script);
    const dirResult = createFakeIo();
    expect(
      await runTargetCommand(
        { target: dir, saveCapsulePath: path.join(dir, 'out.json'), env: [], programArgs: [], json: true, quiet: false },
        dirResult.io
      )
    ).toBe(CLI_EXIT_CODES.userInputError);
    expect(JSON.parse(dirResult.state.stdout)).toMatchObject({ ok: false, reason: 'save-capsule-requires-file' });

    const realOut = path.join(dir, 'real.json');
    const linkOut = path.join(dir, 'link.json');
    await writeFile(realOut, '{}', 'utf8');
    await symlink(realOut, linkOut);
    expect((await lstat(linkOut)).isSymbolicLink()).toBe(true);
    const linkResult = createFakeIo();
    expect(
      await runTargetCommand(
        { target: script, saveCapsulePath: linkOut, env: [], programArgs: [], json: true, quiet: false },
        linkResult.io
      )
    ).toBe(CLI_EXIT_CODES.userInputError);
    expect(JSON.parse(linkResult.state.stdout)).toMatchObject({ ok: false, reason: 'capsule-write-refused' });
    expect(await readFile(realOut, 'utf8')).toBe('{}');
  });

  it('refuses --save-capsule onto the source file itself or a hard link to it', async () => {
    const source = 'console.log("keep me")';
    const script = await writeScript(source);
    const hardLink = path.join(path.dirname(script), 'alias.js');
    await link(script, hardLink);
    for (const destination of [script, hardLink]) {
      const { io, state } = createFakeIo();
      expect(
        await runTargetCommand(
          { target: script, saveCapsulePath: destination, env: [], programArgs: [], json: true, quiet: false },
          io
        )
      ).toBe(CLI_EXIT_CODES.userInputError);
      expect(JSON.parse(state.stdout)).toMatchObject({ ok: false, reason: 'capsule-write-refused' });
      expect(state.writtenFiles[destination]).toBeUndefined();
    }
    expect(await readFile(script, 'utf8')).toBe(source);
  });

  it('fails the envelope and exits 2 when a successful run cannot save its capsule', async () => {
    const script = await writeScript('console.log("ok")');
    const outPath = path.join(path.dirname(script), 'out.capsule.json');
    const writeFileError = Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
    const { io, state } = createFakeIo({ writeFileError });
    const code = await runTargetCommand(
      { target: script, saveCapsulePath: outPath, env: [], programArgs: [], json: true, quiet: false },
      io
    );
    expect(code).toBe(CLI_EXIT_CODES.runtimeError);
    const parsed = JSON.parse(state.stdout);
    expect(parsed).toMatchObject({
      ok: false,
      reason: 'capsule-write-failed',
      saveCapsuleError: { reason: 'capsule-write-failed' },
      run: { status: 'success' },
    });
    expect(parsed.savedCapsule).toBeUndefined();
  });

  it('reports a skipped capsule save when the runtime never launches', async () => {
    const script = await writeScript('print("hello")', 'lua');
    const outPath = path.join(path.dirname(script), 'out.capsule.json');
    const { io, state } = createFakeIo();
    const originalPath = process.env.PATH;
    process.env.PATH = '/nonexistent-lingua-path';
    let code;
    try {
      code = await runTargetCommand(
        { target: script, saveCapsulePath: outPath, env: [], programArgs: [], json: true, quiet: false },
        io
      );
    } finally {
      process.env.PATH = originalPath;
    }
    expect(code).toBe(CLI_EXIT_CODES.unsupportedCapability);
    expect(JSON.parse(state.stdout)).toMatchObject({
      ok: false,
      reason: 'missing-runtime',
      saveCapsuleSkipped: { reason: 'launch-failed' },
    });
    expect(state.writtenFiles[outPath]).toBeUndefined();
  });
});
