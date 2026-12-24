import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { GATES } from '../../scripts/preflight.mjs';
import { main } from '../../scripts/run-deadcode.mjs';

const REQUIRED: readonly string[] = GATES.find(gate => gate.name === 'deadcode')?.requires ?? [];

let root: string;
beforeEach(() => {
  root = mkdtempSync(path.join(os.tmpdir(), 'lingua-run-deadcode-'));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function run(installed: readonly string[], argv: string[] = [], status = 0) {
  for (const entry of installed) mkdirSync(path.join(root, entry), { recursive: true });
  const spawnImpl = vi.fn(() => ({ status }));
  const stderr = { write: vi.fn() };
  return { code: main(argv, { cwd: root, spawnImpl, stderr }), spawnImpl, stderr };
}

describe('run-deadcode', () => {
  it('names the install command of every missing sub-project and does not start Knip', () => {
    const { code, spawnImpl, stderr } = run([]);
    expect(code).toBe(1);
    expect(spawnImpl).not.toHaveBeenCalled();
    expect(REQUIRED).toHaveLength(3);
    expect(stderr.write).toHaveBeenCalledWith(
      [
        'check:deadcode needs the sub-project dependencies. Run:',
        '  npm --prefix website ci',
        '  pnpm --dir license-server install --frozen-lockfile',
        '  pnpm --dir update-server install --frozen-lockfile',
        '',
      ].join('\n')
    );
  });

  it('runs Knip with the strict flag and the extra arguments, and returns its exit code', () => {
    const { code, spawnImpl, stderr } = run(REQUIRED, ['--', '--reporter', 'compact'], 2);
    expect(code).toBe(2);
    expect(stderr.write).not.toHaveBeenCalled();
    expect(spawnImpl).toHaveBeenCalledWith(
      process.execPath,
      [
        path.join(root, 'node_modules/knip/bin/knip.js'),
        '--treat-config-hints-as-errors',
        '--reporter',
        'compact',
      ],
      { cwd: root, stdio: 'inherit' }
    );
  });
});
