import { spawnSync } from 'node:child_process';
import process from 'node:process';

import { shellSpawnArgs } from './shell-spawn.mjs';

/**
 * Run `npm audit` for website/package-lock.json and return its JSON stdout.
 *
 * @param {{
 *   cwd: string;
 *   platform?: NodeJS.Platform;
 *   spawnImpl?: typeof spawnSync;
 * }} options
 * @returns {string}
 */
export function spawnWebsiteAudit({ cwd, platform = process.platform, spawnImpl = spawnSync }) {
  const result = spawnImpl(
    ...shellSpawnArgs(
      'npm',
      ['--prefix', 'website', 'audit', '--package-lock-only', '--omit=dev', '--json'],
      { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
      platform
    )
  );
  if (result.error) throw result.error;
  // npm uses 1 for a completed audit containing vulnerabilities. Other exits
  // (including signals) do not prove that the returned graph is complete.
  if (result.status !== 0 && result.status !== 1) {
    throw new Error(
      `npm audit did not complete (status ${result.status}, signal ${result.signal ?? 'none'})`
    );
  }
  return result.stdout;
}
