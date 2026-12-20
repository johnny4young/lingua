// SPDX-License-Identifier: MIT

import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { runDiffCapsuleCommand } from '../../../src/cli/commands/capsuleDiff';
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
});
