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

const EXPLICIT_TARGET_OR_ARCH_RE =
  /^(?:-w|--win(?:dows)?|-m|-o|--mac(?:os)?|-l|--linux|--(?:x64|arm64|ia32|armv7l|universal))(?:=|$)/u;

/**
 * Resolve electron-builder arguments for local host-platform builds.
 * Routes Windows through single-arch `nsis:<arch>` unless the caller passes
 * an explicit platform/target/arch flag, forwarding all extra CLI arguments.
 *
 * @param {string[]} [argv]
 * @param {{ platform?: string; arch?: string }} [env]
 * @returns {string[]}
 */
export function resolveMakeDesktopArgs(
  argv = [],
  { platform = process.platform, arch = process.arch } = {}
) {
  const cleaned = stripArgSeparator(argv);
  if (platform !== 'win32') {
    return [...BASE_LOCAL_ARGS, ...cleaned];
  }

  /** @type {string | undefined} */
  let explicitArch;
  /** @type {string[]} */
  const forwarded = [];
  for (let i = 0; i < cleaned.length; i += 1) {
    const token = cleaned[i];
    if (token === '--arch') {
      explicitArch = cleaned[i + 1];
      if (!explicitArch) {
        throw new Error('Missing value for --arch. Expected one of: x64, arm64.');
      }
      i += 1;
    } else if (token.startsWith('--arch=')) {
      explicitArch = token.slice('--arch='.length);
    } else {
      forwarded.push(token);
    }
  }

  if (explicitArch === undefined && forwarded.some((arg) => EXPLICIT_TARGET_OR_ARCH_RE.test(arg))) {
    return [...BASE_LOCAL_ARGS, ...forwarded];
  }

  const winArgs = resolveMakeDesktopWinArgs(
    explicitArch === undefined ? [] : ['--arch', explicitArch],
    arch
  ).args;
  return [...winArgs, ...forwarded];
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
