// SPDX-License-Identifier: MIT

import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { runDiffCapsuleCommand } from '../../../src/cli/commands/capsuleDiff';
import { runVerifyCapsuleCommand } from '../../../src/cli/commands/capsuleVerify';
import { runTargetCommand } from '../../../src/cli/commands/run';
import { CLI_EXIT_CODES } from '../../../src/cli/exit-codes';
import { buildEvidenceEnvelope } from '../../../src/cli/presentation';
import { sanitizeWorkbenchTab, sanitizeWorkbenchTests } from '../../../src/main/localMcpWorkbench';
import { REDACTION_VERSION } from '../../../src/shared/redaction';
import { buildRunCapsule } from '../../../src/shared/runCapsule';
import { createFakeIo } from '../io-fake';

const roots: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'lingua-capsule-diff-'));
  roots.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});

async function makeCapsuleJson(overrides: {
  capsuleId?: string;
  source?: string;
  stdout?: string;
  stderr?: string;
  status?: 'success' | 'error';
  runtime?: string;
}) {
  const capsule = await buildRunCapsule({
    appVersion: '2.7.0',
    capsuleId: overrides.capsuleId ?? 'cap-1',
    createdAtMs: 1_700_000_000_000,
    tab: { name: 'main.js', language: 'javascript', runtimeMode: 'node', workflowMode: 'run' },
    source: { content: overrides.source ?? 'console.log("ok");\n' },
    result: {
      status: overrides.status ?? 'success',
      durationMs: 10,
      stdout: overrides.stdout ?? 'ok\n',
      stderr: overrides.stderr ?? '',
    },
    environment: { platform: 'desktop', runner: 'node', runtime: overrides.runtime ?? 'node' },
  });
  return JSON.stringify(capsule);
}

describe('evidence envelope contract', () => {
  it('shares the same envelope keys as Desktop MCP workbench responses', () => {
    const cli = buildEvidenceEnvelope({
      kind: 'capsule-diff',
      ok: false,
      status: 'changed',
      redaction: { version: REDACTION_VERSION, count: 1 },
      truncated: true,
      truncatedFields: ['diff.stdout'],
      untrusted: ['diff.stdout'],
      budget: { maxBytes: 512, usedBytes: 400, truncated: true },
      data: {},
    });
    const mcpTab = sanitizeWorkbenchTab(
      { id: 't1', title: 'a.js', kind: 'code', language: 'javascript', content: 'x'.repeat(70_000) },
      { rootId: 'r1', isSensitivePath: () => false }
    )!;
    const mcpTests = sanitizeWorkbenchTests(
      { rootId: 'r1', status: 'ready', framework: 'vitest', summary: { passed: 0, failed: 1, skipped: 0 }, cases: [], output: 'x'.repeat(20_000) },
      { rootId: 'r1', isSensitivePath: () => false },
      { includeOutput: true }
    );
    for (const key of ['schemaVersion', 'redaction', 'truncated', 'truncatedFields', 'untrusted']) {
      expect(cli).toHaveProperty(key);
      expect(mcpTab).toHaveProperty(key);
      expect(mcpTests).toHaveProperty(key);
    }
    expect(cli.redaction.version).toBe(REDACTION_VERSION);

    const clobbered = buildEvidenceEnvelope({
      kind: 'capsule-diff',
      ok: false,
      status: 'changed',
      redaction: { version: REDACTION_VERSION, count: 2 },
      truncated: true,
      untrusted: ['diff.stdout'],
      data: { schemaVersion: 99, ok: true, status: 'same', redaction: { version: 'x', count: 0 } },
    });
    expect(clobbered.schemaVersion).toBe(1);
    expect(clobbered.ok).toBe(false);
    expect(clobbered.status).toBe('changed');
    expect(clobbered.redaction).toEqual({ version: REDACTION_VERSION, count: 2 });
  });
});

describe('lingua capsule diff command', () => {
  it('compares two matching capsules without executing and exits 0', async () => {
    const base = await makeCapsuleJson({ capsuleId: 'base', stdout: 'hello\n' });
    const cand = await makeCapsuleJson({ capsuleId: 'cand', stdout: 'hello\n' });
    const { io, state } = createFakeIo({ files: { '/base.capsule.json': base, '/cand.capsule.json': cand } });
    const code = await runDiffCapsuleCommand(
      { baselinePath: '/base.capsule.json', candidatePath: '/cand.capsule.json', env: [], json: true, quiet: false },
      io
    );
    expect(code).toBe(CLI_EXIT_CODES.ok);
    const parsed = JSON.parse(state.stdout);
    expect(parsed).toMatchObject({
      schemaVersion: 1,
      kind: 'capsule-diff',
      ok: true,
      status: 'same',
      mode: 'capsule-pair',
      truncated: false,
      untrusted: [],
      diff: { stdout: { matches: true, firstDiffLine: null, hunks: [] } },
    });
  });

  it('redacts secrets and host paths, enforces --max-bytes, and reserves stderr budget', async () => {
    const home = os.homedir();
    const fakeToken = ['sk', 'test', '1234567890abcdef1234567890'].join('_');
    const secretLine = `${home}/secret.txt token=${fakeToken}`;
    const manyLines = Array.from({ length: 40 }, (_, i) => `diff-row-${i} ${secretLine}`).join('\n');
    const base = await makeCapsuleJson({ capsuleId: 'base', stdout: 'ok\n', stderr: '' });
    const cand = await makeCapsuleJson({ capsuleId: 'cand', stdout: manyLines, stderr: 'err-line\n' });
    const { io, state } = createFakeIo({ files: { '/base.capsule.json': base, '/cand.capsule.json': cand } });
    const code = await runDiffCapsuleCommand(
      {
        baselinePath: '/base.capsule.json',
        candidatePath: '/cand.capsule.json',
        maxBytes: 1024,
        env: [],
        json: true,
        quiet: false,
      },
      io
    );
    expect(code).toBe(CLI_EXIT_CODES.verificationFailed);
    const parsed = JSON.parse(state.stdout);
    expect(parsed.status).toBe('changed');
    expect(parsed.redaction.count).toBeGreaterThan(0);
    expect(parsed.truncated).toBe(true);
    expect(parsed.truncatedFields).toContain('diff.stdout');
    expect(parsed.budget.usedBytes).toBeLessThanOrEqual(1024);
    expect(parsed.diff.stderr.hunks.length).toBeGreaterThan(0);
    expect(state.stdout).not.toContain(fakeToken);
    expect(state.stdout).not.toContain(`${home}/secret.txt`);
  });

  it('diffs a baseline capsule against a live --target file and returns exit 5 on drift', async () => {
    const dir = await makeTempDir();
    const targetFile = path.join(dir, 'main.js');
    await writeFile(targetFile, 'console.log("alpha");\nconsole.log("beta-changed");\n', 'utf8');
    const base = await makeCapsuleJson({
      capsuleId: 'base-live',
      source: 'console.log("alpha");\nconsole.log("beta");\n',
      stdout: 'alpha\nbeta\n',
    });
    const { io, state } = createFakeIo({ files: { '/base.capsule.json': base } });
    const code = await runDiffCapsuleCommand(
      {
        baselinePath: '/base.capsule.json',
        targetPath: 'main.js',
        rootDirectory: dir,
        env: [],
        json: true,
        quiet: false,
      },
      io
    );
    expect(code).toBe(CLI_EXIT_CODES.verificationFailed);
    const parsed = JSON.parse(state.stdout);
    expect(parsed).toMatchObject({
      kind: 'capsule-diff',
      ok: false,
      status: 'changed',
      mode: 'target',
      source: { matches: false },
      diff: { stdout: { matches: false, firstDiffLine: 2 } },
    });
  });

  it('rejects a capsule whose source contentHash was tampered', async () => {
    const tampered = JSON.parse(await makeCapsuleJson({ capsuleId: 't' }));
    tampered.source.content = 'console.log("tampered");\n';
    const { io, state } = createFakeIo({
      files: { '/a.capsule.json': JSON.stringify(tampered), '/b.capsule.json': await makeCapsuleJson({}) },
    });
    const code = await runDiffCapsuleCommand(
      { baselinePath: '/a.capsule.json', candidatePath: '/b.capsule.json', env: [], json: true, quiet: false },
      io
    );
    expect(code).toBe(CLI_EXIT_CODES.userInputError);
    expect(JSON.parse(state.stdout)).toMatchObject({ ok: false, reason: 'content-hash-mismatch' });
  });

  it('keeps capsule-pair verdicts on streams when a capsule omitted redacted inputs', async () => {
    const a = JSON.parse(await makeCapsuleJson({ capsuleId: 'in-a', stdout: 'same\n' }));
    a.privacy.omittedFields = ['input.args'];
    a.privacy.redactedInputs = ['args'];
    const b = await makeCapsuleJson({ capsuleId: 'in-b', stdout: 'same\n' });
    const { io, state } = createFakeIo({ files: { '/in-a.json': JSON.stringify(a), '/in-b.json': b } });
    expect(
      await runDiffCapsuleCommand(
        { baselinePath: '/in-a.json', candidatePath: '/in-b.json', env: [], json: true, quiet: false },
        io
      )
    ).toBe(CLI_EXIT_CODES.ok);
    expect(JSON.parse(state.stdout)).toMatchObject({ status: 'same' });
  });

  it('treats capsule-pair streams that differ only by host path as the same', async () => {
    const base = await makeCapsuleJson({ capsuleId: 'hp-a', stdout: `${os.homedir()}/project/out.txt\n` });
    const cand = await makeCapsuleJson({ capsuleId: 'hp-b', stdout: '<home>/project/out.txt\n' });
    const { io, state } = createFakeIo({ files: { '/hp-a.json': base, '/hp-b.json': cand } });
    const code = await runDiffCapsuleCommand(
      { baselinePath: '/hp-a.json', candidatePath: '/hp-b.json', env: [], json: true, quiet: false },
      io
    );
    expect(code).toBe(CLI_EXIT_CODES.ok);
    expect(JSON.parse(state.stdout)).toMatchObject({
      status: 'same',
      comparison: { matches: true, stdout: true },
      diff: { stdout: { matches: true, hunks: [] } },
    });
  });

  it('redacts multi-line PEM private keys before diffing and returns inconclusive on omitted streams', async () => {
    const pemHeader = ['-----BEGIN', 'PRIVATE', 'KEY-----'].join(' ');
    const pemFooter = ['-----END', 'PRIVATE', 'KEY-----'].join(' ');
    const keyBody = 'MIIEvgIBADANBgkqhkiG9w0BAQEFAASCBKgwggSk';
    const baseOut = `before\n${pemHeader}\n${keyBody}\n${pemFooter}\nafter\n`;
    const candOut = `before\n${pemHeader}\n${keyBody}ZZ\n${pemFooter}\nafter\n`;
    const base = await makeCapsuleJson({ capsuleId: 'pem-a', stdout: baseOut });
    const cand = await makeCapsuleJson({ capsuleId: 'pem-b', stdout: candOut });
    const pemIo = createFakeIo({ files: { '/a.json': base, '/b.json': cand } });
    const pemCode = await runDiffCapsuleCommand(
      { baselinePath: '/a.json', candidatePath: '/b.json', env: [], json: true, quiet: false },
      pemIo.io
    );
    // Both keys redact to the same placeholder, so a secret-only difference is not drift.
    expect(pemCode).toBe(CLI_EXIT_CODES.ok);
    expect(pemIo.state.stdout).not.toContain(keyBody);

    const omittedA = JSON.parse(await makeCapsuleJson({ capsuleId: 'om-a', stdout: 'same' }));
    omittedA.privacy.omittedFields = ['result.stdout'];
    const omittedB = JSON.parse(await makeCapsuleJson({ capsuleId: 'om-b', stdout: 'same' }));
    const omIo = createFakeIo({
      files: { '/oa.json': JSON.stringify(omittedA), '/ob.json': JSON.stringify(omittedB) },
    });
    const omCode = await runDiffCapsuleCommand(
      { baselinePath: '/oa.json', candidatePath: '/ob.json', env: [], json: true, quiet: false },
      omIo.io
    );
    expect(omCode).toBe(CLI_EXIT_CODES.verificationInconclusive);
    const omParsed = JSON.parse(omIo.state.stdout);
    expect(omParsed).toMatchObject({
      ok: false,
      status: 'inconclusive',
      truncated: false,
      incompleteFields: ['baseline.stdout'],
      budget: { truncated: false },
    });
    expect(omParsed.truncatedFields).toBeUndefined();

    const xorIo = createFakeIo();
    expect(
      await runDiffCapsuleCommand({ baselinePath: '/a.json', env: [], json: true, quiet: false }, xorIo.io)
    ).toBe(CLI_EXIT_CODES.userInputError);
  });

  it('matches a run --save-capsule baseline against the same script printing cwd and a secret, and slices oversized hunks', async () => {
    const dir = await makeTempDir();
    const fakeToken = ['sk', 'test', '9876543210fedcba9876543210'].join('_');
    const script = path.join(dir, 'emit.js');
    await writeFile(script, `console.log(process.cwd()); console.log(${JSON.stringify(`token=${fakeToken}`)});\n`, 'utf8');
    const capPath = path.join(dir, 'base.capsule.json');
    const saveIo = createFakeIo();
    const saveCode = await runTargetCommand(
      { target: script, saveCapsulePath: capPath, env: [], programArgs: [], json: true, quiet: false },
      saveIo.io
    );
    expect(saveCode).toBe(CLI_EXIT_CODES.ok);

    const diffIo = createFakeIo({ files: { [capPath]: saveIo.state.writtenFiles[capPath]! } });
    const diffCode = await runDiffCapsuleCommand(
      { baselinePath: capPath, targetPath: 'emit.js', rootDirectory: dir, env: [], json: true, quiet: false },
      diffIo.io
    );
    expect(diffCode).toBe(CLI_EXIT_CODES.ok);
    expect(JSON.parse(diffIo.state.stdout)).toMatchObject({ ok: true, status: 'same' });

    const bigLine = `line-${'x'.repeat(800)}`;
    const a = await makeCapsuleJson({ capsuleId: 'big-a', stdout: 'a\n' });
    const b = await makeCapsuleJson({ capsuleId: 'big-b', stdout: `${bigLine}\n` });
    const sliceIo = createFakeIo({ files: { '/a.json': a, '/b.json': b } });
    const sliceCode = await runDiffCapsuleCommand(
      { baselinePath: '/a.json', candidatePath: '/b.json', maxBytes: 256, env: [], json: true, quiet: false },
      sliceIo.io
    );
    expect(sliceCode).toBe(CLI_EXIT_CODES.verificationFailed);
    const sliced = JSON.parse(sliceIo.state.stdout);
    expect(sliced.truncated).toBe(true);
    expect(sliced.diff.stdout.hunks.length).toBe(1);
    expect(sliced.budget.usedBytes).toBeLessThanOrEqual(256);
  });

  async function saveEchoCapsule(programArgs: string[]) {
    const dir = await makeTempDir();
    const script = path.join(dir, 'echo.js');
    await writeFile(script, 'console.log(process.argv[process.argv.length - 1]);\n', 'utf8');
    const capPath = path.join(dir, 'echo.capsule.json');
    const saveIo = createFakeIo();
    expect(
      await runTargetCommand(
        { target: script, saveCapsulePath: capPath, env: [], programArgs, json: true, quiet: false },
        saveIo.io
      )
    ).toBe(CLI_EXIT_CODES.ok);
    return { dir, capPath, saved: saveIo.state.writtenFiles[capPath]!, envelope: JSON.parse(saveIo.state.stdout) };
  }

  it('returns inconclusive from diff --target and verify when saving redacted an argument', async () => {
    const { dir, capPath, saved, envelope } = await saveEchoCapsule([`${os.homedir()}/notes.txt`]);
    expect(JSON.parse(saved).privacy).toMatchObject({ redactedInputs: ['args'], omittedFields: ['input.args'] });
    expect(envelope.savedCapsule.redactedInputs).toEqual(['args']);

    const diffIo = createFakeIo({ files: { [capPath]: saved } });
    expect(
      await runDiffCapsuleCommand(
        { baselinePath: capPath, targetPath: 'echo.js', rootDirectory: dir, env: [], json: true, quiet: false },
        diffIo.io
      )
    ).toBe(CLI_EXIT_CODES.verificationInconclusive);
    const diffParsed = JSON.parse(diffIo.state.stdout);
    expect(diffParsed).toMatchObject({ ok: false, reason: 'redacted-inputs' });
    expect(diffParsed.detail).toContain('args');

    const verifyIo = createFakeIo({ files: { [capPath]: saved } });
    expect(
      await runVerifyCapsuleCommand({ filePath: capPath, env: [], json: true, quiet: false }, verifyIo.io)
    ).toBe(CLI_EXIT_CODES.verificationInconclusive);
    expect(JSON.parse(verifyIo.state.stdout)).toMatchObject({ ok: false, reason: 'redacted-inputs' });
  });

  it('keeps replaying faithful inputs when saving changed nothing', async () => {
    const { dir, capPath, saved } = await saveEchoCapsule(['plain']);
    expect(JSON.parse(saved).privacy.redactedInputs).toBeUndefined();

    const diffIo = createFakeIo({ files: { [capPath]: saved } });
    expect(
      await runDiffCapsuleCommand(
        { baselinePath: capPath, targetPath: 'echo.js', rootDirectory: dir, env: [], json: true, quiet: false },
        diffIo.io
      )
    ).toBe(CLI_EXIT_CODES.ok);
    const verifyIo = createFakeIo({ files: { [capPath]: saved } });
    expect(
      await runVerifyCapsuleCommand({ filePath: capPath, env: [], json: true, quiet: false }, verifyIo.io)
    ).toBe(CLI_EXIT_CODES.ok);
  });
});
