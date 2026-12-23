import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  findMissingDeadcodeDeps,
  main,
} from '../../scripts/run-deadcode.mjs';

const tempDirs: string[] = [];

async function createTempRoot(presentDeps: readonly string[]): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'lingua-run-deadcode-'));
  tempDirs.push(root);
  for (const rel of presentDeps) {
    await mkdir(path.join(root, rel), { recursive: true });
  }
  return root;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe('run-deadcode', () => {
  it('fails with exit 1 and actionable install commands without invoking Knip when any sub-project node_modules is missing', async () => {
    const root = await createTempRoot(['license-server/node_modules']);
    const spawnImpl = vi.fn();
    let stderrText = '';
    const stderr = { write: (chunk: string) => { stderrText += chunk; } };

    const code = main([], { cwd: root, spawnImpl, stderr });

    expect(code).toBe(1);
    expect(spawnImpl).not.toHaveBeenCalled();
    expect(findMissingDeadcodeDeps(root)).toEqual([
      'website/node_modules',
      'update-server/node_modules',
    ]);
    expect(stderrText).toContain('website/node_modules');
    expect(stderrText).toContain('npm --prefix website ci');
    expect(stderrText).toContain('update-server/node_modules');
    expect(stderrText).toContain('pnpm --dir update-server install --frozen-lockfile');
  });

  it('invokes node on knip.js with --treat-config-hints-as-errors and strips leading -- separator when all sub-project deps exist', async () => {
    const root = await createTempRoot([
      'website/node_modules',
      'license-server/node_modules',
      'update-server/node_modules',
    ]);
    const spawnImpl = vi.fn(() => ({ status: 0 }));
    let stderrText = '';
    const stderr = { write: (chunk: string) => { stderrText += chunk; } };

    const code = main(['--', '--reporter', 'compact'], { cwd: root, spawnImpl, stderr });

    expect(code).toBe(0);
    expect(stderrText).toBe('');
    expect(spawnImpl).toHaveBeenCalledTimes(1);
    expect(spawnImpl).toHaveBeenCalledWith(
      process.execPath,
      [
        path.join(root, 'node_modules/knip/bin/knip.js'),
        '--treat-config-hints-as-errors',
        '--reporter',
        'compact',
      ],
      expect.objectContaining({ cwd: root, stdio: 'inherit' })
    );
  });

  it('propagates non-zero Knip exit codes', async () => {
    const root = await createTempRoot([
      'website/node_modules',
      'license-server/node_modules',
      'update-server/node_modules',
    ]);
    const spawnImpl = vi.fn(() => ({ status: 1 }));
    const stderr = { write: () => {} };

    expect(main([], { cwd: root, spawnImpl, stderr })).toBe(1);
  });
});
