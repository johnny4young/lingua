#!/usr/bin/env node

import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import process from 'node:process';
import { parseArgs } from 'node:util';

import { stripArgSeparator } from './lib/cli-args.mjs';
import { isDirectInvocation } from './lib/isDirectInvocation.mjs';

const SUPPORTED_ARCHES = new Set(['x64', 'arm64']);

/**
 * Resolve electron-builder CLI arguments for a single-architecture local
 * Windows build. Passing `--win nsis:<arch>` keeps electron-builder from
 * falling back to `electron-builder.yml`'s full `[x64, arm64]` arch list.
 *
 * @param {string[]} [argv]
 * @param {string} [defaultArch]
 * @returns {{ arch: 'x64' | 'arm64'; args: string[] }}
 */
export function resolveMakeDesktopWinArgs(argv = [], defaultArch = process.arch) {
  const { values } = parseArgs({
    args: stripArgSeparator(argv),
    options: {
      arch: { type: 'string' },
    },
    allowPositionals: false,
  });

  const arch = values.arch ?? defaultArch;
  if (!SUPPORTED_ARCHES.has(arch)) {
    throw new Error(`Unsupported Windows architecture "${arch}". Expected one of: x64, arm64.`);
  }

  return {
    arch: /** @type {'x64' | 'arm64'} */ (arch),
    args: [
      '--win',
      `nsis:${arch}`,
      '--publish',
      'never',
      '-c.extraMetadata.linguaBuildChannel=local',
      '-c.appId=com.lingua.app.local',
    ],
  };
}

if (isDirectInvocation(import.meta.url)) {
  const { args } = resolveMakeDesktopWinArgs(process.argv.slice(2));
  const require = createRequire(import.meta.url);
  const builderCli = require.resolve('electron-builder/cli.js');
  const result = spawnSync(process.execPath, [builderCli, ...args], {
    stdio: 'inherit',
  });
  if (result.error) {
    console.error(`make-desktop-win: ${result.error.message}`);
    process.exit(1);
  }
  if (result.signal) {
    process.kill(process.pid, result.signal);
    process.exit(1);
  }
  process.exit(result.status ?? 1);
}
