import { spawnSync as realSpawnSync, type spawn, type spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';

import { describe, expect, it, vi } from 'vitest';

import { runStep } from '../../scripts/preflight.mjs';
import { shellSpawnArgs } from '../../scripts/lib/shell-spawn.mjs';
import { spawnWebsiteAudit } from '../../scripts/lib/website-audit-spawn.mjs';

const NPM_ARGS = ['--prefix', 'website', 'audit', '--package-lock-only', '--omit=dev', '--json'];

describe('scripts/lib/shell-spawn.mjs', () => {
  it('joins fixed tokens into one shell command on win32 and keeps argv elsewhere', () => {
    expect(shellSpawnArgs('pnpm', ['run', 'lint'], { cwd: '/r' }, 'win32')).toEqual([
      'pnpm run lint',
      { cwd: '/r', shell: true },
    ]);
    for (const platform of ['linux', 'darwin'] as const) {
      expect(shellSpawnArgs('pnpm', ['run', 'lint'], { cwd: '/r' }, platform)).toEqual([
        'pnpm',
        ['run', 'lint'],
        { cwd: '/r' },
      ]);
    }
  });

  it('refuses tokens cmd.exe would interpret instead of passing them through', () => {
    for (const token of ['a b', 'x&calc', '"q"', '%PATH%', '']) {
      expect(() => shellSpawnArgs('pnpm', [token], {}, 'win32')).toThrow(/Windows shell/u);
    }
    expect(shellSpawnArgs('pnpm', ['a b'], {}, 'linux')[1]).toEqual(['a b']);
  });
});

describe('shellSpawnArgs on the host platform', () => {
  // Real spawn: only the hosted Windows job proves cmd.exe resolves pnpm.cmd.
  it('resolves the pnpm launcher without a spawn error', () => {
    const result = realSpawnSync(
      ...(shellSpawnArgs('pnpm', ['--version'], { encoding: 'utf8', timeout: 15_000 }) as [
        string,
        string[],
        object,
      ])
    );
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(0);
    expect(result.stdout.trim()).toMatch(/^\d+\.\d+\.\d+/u);
  }, 20_000);
});

describe('scripts/lib/website-audit-spawn.mjs', () => {
  function run(platform: NodeJS.Platform, result: Record<string, unknown> = {}) {
    const spawnImpl = vi.fn(() => ({ status: 1, signal: null, stdout: '{}', ...result }));
    const out = spawnWebsiteAudit({
      cwd: '/repo',
      platform,
      spawnImpl: spawnImpl as unknown as typeof spawnSync,
    });
    return { spawnImpl, out };
  }
  const base = { cwd: '/repo', encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 };

  it('spawns one shell string on win32 and an argv array on posix', () => {
    const win = run('win32');
    expect(win.out).toBe('{}');
    expect(win.spawnImpl).toHaveBeenCalledWith(`npm ${NPM_ARGS.join(' ')}`, {
      ...base,
      shell: true,
    });
    const posix = run('linux');
    expect(posix.spawnImpl).toHaveBeenCalledWith('npm', NPM_ARGS, base);
  });

  it('keeps failing closed on an incomplete audit', () => {
    expect(() => run('win32', { status: 2 })).toThrow('npm audit did not complete (status 2');
    expect(() => run('linux', { status: null, signal: 'SIGKILL' })).toThrow('signal SIGKILL');
    expect(() => run('linux', { error: new Error('spawn npm ENOENT') })).toThrow('ENOENT');
  });
});

describe('scripts/preflight.mjs runStep', () => {
  function run(platform: NodeJS.Platform) {
    const child = Object.assign(new EventEmitter(), {
      stdout: new EventEmitter(),
      stderr: new EventEmitter(),
    });
    const spawnImpl = vi.fn(() => child);
    const done = runStep(
      ['pnpm', 'run', 'lint'],
      { cwd: '/repo', env: { A: '1' } },
      { platform, spawnImpl: spawnImpl as unknown as typeof spawn }
    );
    child.stdout.emit('data', 'ok');
    child.emit('close', 0);
    return { spawnImpl, done };
  }

  it('spawns one shell string on win32 and an argv array on posix', async () => {
    const win = run('win32');
    await expect(win.done).resolves.toEqual({ code: 0, output: 'ok' });
    expect(win.spawnImpl).toHaveBeenCalledWith(
      'pnpm run lint',
      expect.objectContaining({ cwd: '/repo', shell: true })
    );

    const posix = run('linux');
    await posix.done;
    const call = posix.spawnImpl.mock.calls[0] as unknown[];
    expect(call.slice(0, 2)).toEqual(['pnpm', ['run', 'lint']]);
    expect(call[2]).not.toHaveProperty('shell');
  });
});
