// SPDX-License-Identifier: MIT

import { chmod, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runOpenCommand, sanitizeLauncherDetail } from '../../../src/cli/commands/open';
import { CLI_EXIT_CODES } from '../../../src/cli/exit-codes';
import { buildRunCapsule } from '../../../src/shared/runCapsule';
import { REDACTION_VERSION } from '../../../src/shared/redaction';
import { createFakeIo } from '../io-fake';

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'lingua-open-test-'));
  tempDirs.push(dir);
  return dir;
}

async function sampleCapsuleJson(overrides?: { name?: string; capsuleId?: string }): Promise<string> {
  const capsule = await buildRunCapsule({
    appVersion: '2.7.0',
    capsuleId: overrides?.capsuleId ?? 'cap-open-123',
    createdAtMs: Date.parse('2026-12-20T12:00:00.000Z'),
    tab: {
      name: overrides?.name ?? 'main.js',
      language: 'javascript',
      runtimeMode: 'node',
      workflowMode: 'run',
    },
    source: { content: 'console.log("ok");\n' },
    result: {
      status: 'success',
      durationMs: 10,
      stdout: 'ok\n',
      stderr: '',
    },
    environment: {
      platform: 'desktop',
      runner: 'node',
      runtime: 'node',
    },
  });
  return JSON.stringify(capsule, null, 2);
}

async function installFakeLauncher(name: string, body: string): Promise<void> {
  const binDir = await makeTempDir();
  const bin = path.join(binDir, name);
  await writeFile(bin, `#!/bin/sh\n${body}\n`, 'utf8');
  await chmod(bin, 0o755);
  vi.stubEnv('PATH', `${binDir}${path.delimiter}${process.env.PATH ?? ''}`);
}

afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(tempDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});

describe('lingua open', () => {
  it('classifies a valid Run Capsule file and launches lingua://capsule?file=...', async () => {
    const dir = await makeTempDir();
    const capsulePath = path.join(dir, 'run.capsule.json');
    const capsuleText = await sampleCapsuleJson();
    await writeFile(capsulePath, capsuleText, 'utf8');
    const realCapsulePath = await realpath(capsulePath);

    const openUrl = vi.fn().mockResolvedValue(undefined);
    const { io, state } = createFakeIo({
      files: { [realCapsulePath]: capsuleText },
      realPaths: { [capsulePath]: realCapsulePath },
    });

    const code = await runOpenCommand(
      { targetPath: capsulePath, dryRun: false, json: true, quiet: false },
      io,
      { openUrl }
    );

    expect(code).toBe(CLI_EXIT_CODES.ok);
    expect(openUrl).toHaveBeenCalledTimes(1);
    expect(openUrl).toHaveBeenCalledWith(
      `lingua://capsule?file=${encodeURIComponent(realCapsulePath)}`
    );

    const parsed = JSON.parse(state.stdout);
    expect(parsed).toMatchObject({
      schemaVersion: 1,
      kind: 'open',
      ok: true,
      status: 'launched',
      command: 'open',
      targetKind: 'capsule',
      scheme: 'lingua',
      action: 'capsule',
      dryRun: false,
      launched: true,
      truncated: false,
      redaction: { version: REDACTION_VERSION, count: 0 },
      untrusted: ['target', 'capsule.id', 'capsule.summary'],
      capsule: { id: 'cap-open-123' },
    });
    expect(parsed.target).not.toContain(dir);
    expect(parsed.target).not.toContain(os.homedir());
    expect(state.stdout).not.toContain(realCapsulePath);
  });

  it('falls back to open-file for ordinary JSON and source files', async () => {
    const dir = await makeTempDir();
    const jsonPath = path.join(dir, 'package.json');
    const jsPath = path.join(dir, 'app.js');
    await writeFile(jsonPath, '{"name":"demo"}\n', 'utf8');
    await writeFile(jsPath, 'console.log(1);\n', 'utf8');
    const realJson = await realpath(jsonPath);
    const realJs = await realpath(jsPath);

    const openUrl = vi.fn().mockResolvedValue(undefined);
    const jsonIo = createFakeIo({
      files: { [realJson]: '{"name":"demo"}\n' },
      realPaths: { [jsonPath]: realJson },
    });
    expect(
      await runOpenCommand(
        { targetPath: jsonPath, dryRun: false, json: true, quiet: false },
        jsonIo.io,
        { openUrl }
      )
    ).toBe(CLI_EXIT_CODES.ok);
    expect(openUrl).toHaveBeenLastCalledWith(`lingua://open?file=${encodeURIComponent(realJson)}`);
    expect(JSON.parse(jsonIo.state.stdout).targetKind).toBe('file');

    const jsIo = createFakeIo({ realPaths: { [jsPath]: realJs } });
    expect(
      await runOpenCommand(
        { targetPath: jsPath, dryRun: false, json: true, quiet: false },
        jsIo.io,
        { openUrl }
      )
    ).toBe(CLI_EXIT_CODES.ok);
    expect(openUrl).toHaveBeenLastCalledWith(`lingua://open?file=${encodeURIComponent(realJs)}`);
    expect(JSON.parse(jsIo.state.stdout)).toMatchObject({
      targetKind: 'file',
      action: 'open',
      launched: true,
    });
  });

  it('classifies a directory as a project and honors --dry-run', async () => {
    const dir = await makeTempDir();
    const realDir = await realpath(dir);
    const openUrl = vi.fn().mockResolvedValue(undefined);
    const { io, state } = createFakeIo({ realPaths: { [dir]: realDir } });

    const code = await runOpenCommand(
      { targetPath: dir, dryRun: true, json: true, quiet: false },
      io,
      { openUrl }
    );

    expect(code).toBe(CLI_EXIT_CODES.ok);
    expect(openUrl).not.toHaveBeenCalled();
    const parsed = JSON.parse(state.stdout);
    expect(parsed).toMatchObject({
      schemaVersion: 1,
      kind: 'open',
      ok: true,
      status: 'dry-run',
      targetKind: 'project',
      action: 'project',
      dryRun: true,
      launched: false,
      truncated: false,
    });
    expect(parsed.target).not.toContain(os.homedir());
  });

  it('refuses symlinks and missing targets with exit code 1', async () => {
    const dir = await makeTempDir();
    const target = path.join(dir, 'real.js');
    const link = path.join(dir, 'link.js');
    await writeFile(target, '1\n', 'utf8');
    await symlink(target, link);

    const openUrl = vi.fn();
    const symlinkIo = createFakeIo();
    const symlinkCode = await runOpenCommand(
      { targetPath: link, dryRun: false, json: true, quiet: false },
      symlinkIo.io,
      { openUrl }
    );
    expect(symlinkCode).toBe(CLI_EXIT_CODES.userInputError);
    expect(JSON.parse(symlinkIo.state.stdout)).toMatchObject({
      schemaVersion: 1,
      kind: 'open',
      ok: false,
      status: 'error',
      reason: 'symlink-not-allowed',
      untrusted: ['detail'],
    });

    const missingIo = createFakeIo();
    const missingCode = await runOpenCommand(
      { targetPath: path.join(dir, 'nope.js'), dryRun: false, json: true, quiet: false },
      missingIo.io,
      { openUrl }
    );
    expect(missingCode).toBe(CLI_EXIT_CODES.userInputError);
    expect(JSON.parse(missingIo.state.stdout).reason).toBe('target-not-found');
    expect(openUrl).not.toHaveBeenCalled();
  });

  it('maps launcher errors and unsupported platforms cleanly', async () => {
    const dir = await makeTempDir();
    const filePath = path.join(dir, 'main.js');
    await writeFile(filePath, 'console.log(1);\n', 'utf8');
    const realFile = await realpath(filePath);

    const failedIo = createFakeIo({ realPaths: { [filePath]: realFile } });
    const failedCode = await runOpenCommand(
      { targetPath: filePath, dryRun: false, json: true, quiet: false },
      failedIo.io,
      { openUrl: vi.fn().mockRejectedValue(new Error('handler exited 1')) }
    );
    expect(failedCode).toBe(CLI_EXIT_CODES.runtimeError);
    expect(JSON.parse(failedIo.state.stdout)).toMatchObject({
      ok: false,
      reason: 'open-failed',
    });

    const unsupportedIo = createFakeIo({ realPaths: { [filePath]: realFile } });
    const unsupportedCode = await runOpenCommand(
      { targetPath: filePath, dryRun: false, json: true, quiet: false },
      unsupportedIo.io,
      { platform: 'freebsd' }
    );
    expect(unsupportedCode).toBe(CLI_EXIT_CODES.unsupportedCapability);
    expect(JSON.parse(unsupportedIo.state.stdout)).toMatchObject({
      ok: false,
      reason: 'unsupported-platform',
    });
  });

  it('redacts secrets in target path and skips stderr in quiet mode', async () => {
    const dir = await makeTempDir();
    const fakeToken = ['sk', 'test', '0123456789abcdef0123456789'].join('_');
    const capsulePath = path.join(dir, `secret-${fakeToken}.capsule.json`);
    const capsuleText = await sampleCapsuleJson();
    await writeFile(capsulePath, capsuleText, 'utf8');
    const realCapsule = await realpath(capsulePath);

    const { io, state } = createFakeIo({
      files: { [realCapsule]: capsuleText },
      realPaths: { [capsulePath]: realCapsule },
    });
    const code = await runOpenCommand(
      { targetPath: capsulePath, dryRun: true, json: true, quiet: true },
      io
    );
    expect(code).toBe(CLI_EXIT_CODES.ok);
    const parsed = JSON.parse(state.stdout);
    expect(parsed.targetKind).toBe('capsule');
    expect(parsed.redaction.count).toBeGreaterThan(0);
    expect(state.stdout).not.toContain(fakeToken);
    expect(state.stderr).toBe('');
  });

  it('strips percent-encoded lingua URLs from launcher error details', async () => {
    const raw =
      'Command failed: open lingua://open?file=%2FUsers%2Falice%2Fsecret.js: no application';
    expect(sanitizeLauncherDetail(raw, 'open')).toBe(
      'Command failed: open lingua://open no application'
    );

    const dir = await makeTempDir();
    const filePath = path.join(dir, 'secret.js');
    await writeFile(filePath, 'console.log(1);\n', 'utf8');
    const realFile = await realpath(filePath);
    const { io, state } = createFakeIo({ realPaths: { [filePath]: realFile } });
    const code = await runOpenCommand(
      { targetPath: filePath, dryRun: false, json: true, quiet: false },
      io,
      {
        openUrl: vi.fn().mockRejectedValue(
          new Error(`Command failed: open lingua://open?file=${encodeURIComponent(realFile)}`)
        ),
      }
    );
    expect(code).toBe(CLI_EXIT_CODES.runtimeError);
    expect(state.stdout).not.toContain(encodeURIComponent(realFile));
    expect(state.stdout).not.toContain(realFile);
    expect(JSON.parse(state.stdout)).toMatchObject({
      ok: false,
      reason: 'open-failed',
      untrusted: ['detail'],
    });
  });

  it('emits human-readable output when json is false and respects quiet mode', async () => {
    const dir = await makeTempDir();
    const filePath = path.join(dir, 'note.js');
    await writeFile(filePath, '1\n', 'utf8');
    const realFile = await realpath(filePath);

    const verboseIo = createFakeIo({ realPaths: { [filePath]: realFile } });
    expect(
      await runOpenCommand(
        { targetPath: filePath, dryRun: true, json: false, quiet: false },
        verboseIo.io
      )
    ).toBe(CLI_EXIT_CODES.ok);
    expect(verboseIo.state.stdout).toContain('lingua open: would open file');
    expect(verboseIo.state.stderr).toContain('already approved');

    const quietIo = createFakeIo({ realPaths: { [filePath]: realFile } });
    expect(
      await runOpenCommand(
        { targetPath: filePath, dryRun: true, json: false, quiet: true },
        quietIo.io
      )
    ).toBe(CLI_EXIT_CODES.ok);
    expect(quietIo.state.stdout).toBe('');
    expect(quietIo.state.stderr).toBe('');
  });

  it('preserves trailing spaces in target paths', async () => {
    const dir = await makeTempDir();
    const spacedPath = path.join(dir, 'notes.js ');
    await writeFile(spacedPath, 'console.log(1);\n', 'utf8');
    const realSpaced = await realpath(spacedPath);
    const openUrl = vi.fn().mockResolvedValue(undefined);
    const { io } = createFakeIo({ realPaths: { [spacedPath]: realSpaced } });

    const code = await runOpenCommand(
      { targetPath: spacedPath, dryRun: false, json: true, quiet: false },
      io,
      { openUrl }
    );
    expect(code).toBe(CLI_EXIT_CODES.ok);
    expect(openUrl).toHaveBeenCalledWith(`lingua://open?file=${encodeURIComponent(realSpaced)}`);
  });

  it.skipIf(process.platform === 'win32')(
    'treats a Linux launcher still running after the settle window as launched',
    async () => {
      const dir = await makeTempDir();
      const filePath = path.join(dir, 'main.js');
      await writeFile(filePath, '1\n', 'utf8');
      const realFile = await realpath(filePath);

      await installFakeLauncher('xdg-open', 'sleep 12');
      const { io, state } = createFakeIo({ realPaths: { [filePath]: realFile } });
      const code = await runOpenCommand(
        { targetPath: filePath, dryRun: false, json: true, quiet: false },
        io,
        { platform: 'linux' }
      );
      expect(code).toBe(CLI_EXIT_CODES.ok);
      expect(JSON.parse(state.stdout)).toMatchObject({ ok: true, launched: true });

      await installFakeLauncher('xdg-open', 'exit 4');
      const failedIo = createFakeIo({ realPaths: { [filePath]: realFile } });
      expect(
        await runOpenCommand(
          { targetPath: filePath, dryRun: false, json: true, quiet: false },
          failedIo.io,
          { platform: 'linux' }
        )
      ).toBe(CLI_EXIT_CODES.runtimeError);
      expect(JSON.parse(failedIo.state.stdout).reason).toBe('open-failed');
    },
    20_000
  );

  it.skipIf(process.platform === 'win32')(
    'never echoes launcher stderr that wraps the encoded target path',
    async () => {
      const dir = await makeTempDir();
      const filePath = path.join(dir, 'secret.js');
      await writeFile(filePath, '1\n', 'utf8');
      const realFile = await realpath(filePath);

      await installFakeLauncher(
        'powershell.exe',
        'printf \'Start-Process : cannot open\\n%s\\n\' "${LINGUA_OPEN_URL#lingua://open?file=}" >&2; exit 1'
      );
      const { io, state } = createFakeIo({ realPaths: { [filePath]: realFile } });
      const code = await runOpenCommand(
        { targetPath: filePath, dryRun: false, json: true, quiet: false },
        io,
        { platform: 'win32' }
      );
      expect(code).toBe(CLI_EXIT_CODES.runtimeError);
      expect(JSON.parse(state.stdout).reason).toBe('open-failed');
      expect(state.stdout).not.toContain(encodeURIComponent(realFile));
    }
  );

  it('scrubs the target parent from failures outside known roots', async () => {
    const missing = path.resolve('/nonexistent-lingua-open-root/acme/secret.ts');
    const { io, state } = createFakeIo();
    const code = await runOpenCommand(
      { targetPath: missing, dryRun: false, json: true, quiet: false },
      io,
      { openUrl: vi.fn() }
    );
    expect(code).toBe(CLI_EXIT_CODES.userInputError);
    expect(JSON.parse(state.stdout).reason).toBe('target-not-found');
    expect(state.stdout).not.toContain('nonexistent-lingua-open-root');
  });
});
