#!/usr/bin/env node

import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import process from 'node:process';

import { stripArgSeparator } from './lib/cli-args.mjs';
import { isDirectInvocation } from './lib/isDirectInvocation.mjs';
import { resolveMakeDesktopWinArgs } from './make-desktop-win.mjs';

const BASE_LOCAL_ARGS = [
  '--publish',
  'never',
  '-c.extraMetadata.linguaBuildChannel=local',
  '-c.appId=com.lingua.app.local',
];

/**
 * Resolve electron-builder arguments for local host-platform builds.
 * Routes Windows through `resolveMakeDesktopWinArgs` so `electron-builder.yml`'s
 * `[x64, arm64]` list does not cross-build both architectures on one host.
 *
 * @param {string[]} [argv]
 * @param {{ platform?: string; arch?: string }} [env]
 * @returns {string[]}
 */
export function resolveMakeDesktopArgs(
  argv = [],
  { platform = process.platform, arch = process.arch } = {}
) {
  if (platform === 'win32') {
    return resolveMakeDesktopWinArgs(argv, arch).args;
  }
  return [...BASE_LOCAL_ARGS, ...stripArgSeparator(argv)];
}

if (isDirectInvocation(import.meta.url)) {
  const args = resolveMakeDesktopArgs(process.argv.slice(2));
  const require = createRequire(import.meta.url);
  const builderCli = require.resolve('electron-builder/cli.js');
  const result = spawnSync(process.execPath, [builderCli, ...args], {
    stdio: 'inherit',
  });
  if (result.error) {
    console.error(`make-desktop: ${result.error.message}`);
    process.exit(1);
  }
  if (result.signal) {
    process.kill(process.pid, result.signal);
    process.exit(1);
  }
  process.exit(result.status ?? 1);
}
