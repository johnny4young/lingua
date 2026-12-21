import type { spawnSync } from 'node:child_process';
import { describe, expect, it, vi } from 'vitest';

import { spawnPnpmAudit } from '../../scripts/lib/pnpm-audit-spawn.mjs';

const OPTIONS = {
  cwd: '/repo',
  encoding: 'utf8',
  maxBuffer: 32 * 1024 * 1024,
  timeout: 1_000,
};

function run(
  result: Record<string, unknown>,
  { prod = true, platform = 'linux' as NodeJS.Platform } = {}
) {
  const spawnImpl = vi.fn(() => ({
    status: 0,
    signal: null,
    stderr: '',
    ...result,
  }));
  const output = () =>
    spawnPnpmAudit({
      prod,
      cwd: '/repo',
      timeout: 1_000,
      platform,
      spawnImpl: spawnImpl as unknown as typeof spawnSync,
    });
  return { spawnImpl, output };
}

describe('scripts/lib/pnpm-audit-spawn.mjs', () => {
  it.each([
    [true, 'pnpm audit --prod --json', ['audit', '--prod', '--json']],
    [false, 'pnpm audit --json', ['audit', '--json']],
  ])('prod=%s spawns through a shell only on win32', (prod, command, args) => {
    const win = run({ stdout: '{}' }, { prod, platform: 'win32' });
    expect(win.output()).toBe('{}');
    expect(win.spawnImpl).toHaveBeenCalledWith(command, {
      ...OPTIONS,
      shell: true,
    });

    const posix = run({ stdout: '{}' }, { prod, platform: 'darwin' });
    posix.output();
    expect(posix.spawnImpl).toHaveBeenCalledWith('pnpm', args, OPTIONS);
  });

  it('returns the payload when pnpm exits non-zero for found advisories', () => {
    expect(run({ status: 1, stdout: '{"advisories":{}}' }).output()).toBe('{"advisories":{}}');
  });

  it.each([
    [
      'a spawn error',
      { status: null, stdout: '', error: new Error('spawn pnpm ENOENT') },
      'Could not run pnpm audit: spawn pnpm ENOENT',
    ],
    [
      'a signal',
      { status: null, signal: 'SIGKILL', stdout: '{"partial":' },
      'terminated by signal SIGKILL',
    ],
    [
      'blank stdout',
      { status: 1, stdout: '  \n', stderr: 'registry unreachable' },
      'no JSON output (exit 1). stderr: registry unreachable',
    ],
  ])('fails closed on %s', (_label, result, message) => {
    expect(run(result).output).toThrow(message);
  });
});
