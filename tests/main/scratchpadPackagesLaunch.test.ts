import { EventEmitter } from 'node:events';
import type { SpawnOptions } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  clearScratchpadPackagesCache,
  installScratchpadPackages,
  removeScratchpadPackage,
} from '../../src/main/scratchpadPackages';
import {
  isValidScratchpadPackageName,
  isValidScratchpadPackageSpec,
} from '../../src/shared/scratchpadPackages';

vi.mock('electron', () => ({
  app: { getPath: () => '/tmp/lingua-scratchpad-launch-test' },
}));

interface SpawnCall {
  readonly command: string;
  readonly args: readonly string[];
  readonly options: SpawnOptions;
}

function fakeSpawn(calls: SpawnCall[], exitCode = 0, stderr = '') {
  return ((command: string, args: readonly string[], options: SpawnOptions) => {
    calls.push({ command, args, options });
    const child = new EventEmitter() as EventEmitter & {
      stdout: EventEmitter;
      stderr: EventEmitter;
      kill: () => void;
    };
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = vi.fn();
    queueMicrotask(() => {
      if (stderr) child.stderr.emit('data', stderr);
      child.emit('close', exitCode);
    });
    return child;
  }) as unknown as typeof import('node:child_process').spawn;
}

/** cmd.exe drops one caret level per parse; every quote here is escaped, so none toggles quoting. */
function cmdCaretPass(line: string): string {
  return line.replace(/\^(.)/gsu, '$1');
}

const roots: string[] = [];

afterEach(async () => {
  for (const root of roots.splice(0)) await clearScratchpadPackagesCache(root);
});

function tempUserData(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'lingua-scratchpad-launch-'));
  roots.push(dir);
  return dir;
}

describe('scratchpad npm launch on Windows', () => {
  it('runs the npm shim from a spaced install dir through COMSPEC and keeps ^ ranges', async () => {
    const userDataDir = tempUserData();
    const nodeDir = path.join(userDataDir, 'Program Files (x86)', 'nodejs');
    await mkdir(nodeDir, { recursive: true });
    const npmCmd = path.join(nodeDir, 'npm.cmd');
    await writeFile(npmCmd, '');
    const comspec = path.join(userDataDir, 'cmd.exe');
    const calls: SpawnCall[] = [];

    const result = await installScratchpadPackages(['dayjs@^1.11'], {
      userDataDir,
      platform: 'win32',
      hostEnv: { PATH: `relative${path.delimiter}${nodeDir}`, COMSPEC: comspec, PATHEXT: '.EXE;.CMD' },
      spawnImpl: fakeSpawn(calls),
    });

    expect(result.ok).toBe(true);
    expect(calls).toHaveLength(1);
    const { command, args, options } = calls[0]!;
    expect(command).toBe(comspec);
    expect(args.slice(0, 3)).toEqual(['/d', '/s', '/c']);
    expect(options.windowsVerbatimArguments).toBe(true);
    expect(options.shell).toBe(false);
    expect((options.env as NodeJS.ProcessEnv).NoDefaultCurrentDirectoryInExePath).toBe('1');

    // /s strips the outer quotes; the line then goes through cmd.exe and npm.cmd's %* parse.
    const line = args[3]!.slice(1, -1);
    const firstPass = cmdCaretPass(line);
    expect(firstPass.startsWith(`${npmCmd} `)).toBe(true);
    const shimLine = cmdCaretPass(firstPass.slice(npmCmd.length + 1));
    expect(shimLine.split(' ')).toContain('"dayjs@^1.11"');
    expect(shimLine.split(' ')).toContain('"--ignore-scripts"');
  });

  it('reads COMSPEC from the child env and reports a missing launcher as npm-not-found', async () => {
    const userDataDir = tempUserData();
    const calls: SpawnCall[] = [];
    const missingComspec = await installScratchpadPackages(['dayjs'], {
      userDataDir,
      platform: 'win32',
      hostEnv: { PATH: '' },
      spawnImpl: fakeSpawn(calls),
    });
    expect(missingComspec).toMatchObject({ ok: false, reason: 'npm-not-found' });
    expect(missingComspec.detail).toBeUndefined();
    expect(calls).toHaveLength(0);
  });
});

describe('scratchpad npm failure reasons', () => {
  it('returns reason codes and keeps raw npm stderr only as detail', async () => {
    const userDataDir = tempUserData();
    const binDir = path.join(userDataDir, 'bin');
    await mkdir(binDir, { recursive: true });
    await writeFile(path.join(binDir, 'npm'), '', { mode: 0o755 });
    const calls: SpawnCall[] = [];

    const invalid = await installScratchpadPackages(['--global'], { userDataDir });
    expect(invalid).toMatchObject({ ok: false, reason: 'invalid-spec' });

    const failed = await installScratchpadPackages(['left-pad'], {
      userDataDir,
      platform: 'linux',
      hostEnv: { PATH: binDir },
      spawnImpl: fakeSpawn(calls, 1, 'npm ERR! 404 Not Found\n'),
    });
    expect(failed).toMatchObject({
      ok: false,
      reason: 'npm-failed',
      detail: 'npm ERR! 404 Not Found',
    });
    expect(failed).not.toHaveProperty('error');

    const notFound = await removeScratchpadPackage('left-pad', {
      userDataDir,
      platform: 'linux',
      hostEnv: { PATH: '' },
    });
    expect(notFound).toMatchObject({ ok: false, reason: 'npm-not-found' });
    expect(await removeScratchpadPackage('../evil', { userDataDir })).toMatchObject({
      ok: false,
      reason: 'invalid-spec',
    });
  });

  it('accepts legacy mixed-case names the dependency detector also accepts', () => {
    expect(isValidScratchpadPackageName('JSONStream')).toBe(true);
    expect(isValidScratchpadPackageSpec('JSONStream@1.3.5')).toBe(true);
  });
});
