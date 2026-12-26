#!/usr/bin/env node

import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import process from 'node:process';

import { stripArgSeparator } from './lib/cli-args.mjs';
import { isDirectInvocation } from './lib/isDirectInvocation.mjs';

const SUPPORTED_ARCHES = new Set(['x64', 'arm64']);
const BASE_LOCAL_ARGS = [
  '--publish',
  'never',
  '-c.extraMetadata.linguaBuildChannel=local',
  '-c.appId=com.lingua.app.local',
];
const NON_WINDOWS_PLATFORM_RE = /^(?:--mac(?:os)?|--linux)(?:=|$)/u;
const WINDOWS_PLATFORM_RE = /^(?:-w|--win(?:dows)?)(?:=|$)/u;
const SHORT_OPTION_CLUSTER_RE = /^-[a-zA-Z]+$/u;
const ARCH_FLAG_RE = /^--(x64|arm64|ia32|armv7l|universal)$/u;

/**
 * Inspect forwarded electron-builder CLI flags to determine whether the caller
 * already selected a target, non-Windows platform, or architecture.
 *
 * @param {string[]} forwarded
 */
function inspectForwardedArgs(forwarded) {
  let hasDir = false;
  let hasNonWindowsPlatform = false;
  let hasExplicitWindowsTarget = false;
  const archFlags = new Set();

  for (let i = 0; i < forwarded.length; i += 1) {
    const token = forwarded[i];
    if (token === '--dir' || token === '--dir=true') {
      hasDir = true;
    } else if (NON_WINDOWS_PLATFORM_RE.test(token)) {
      hasNonWindowsPlatform = true;
    } else if (SHORT_OPTION_CLUSTER_RE.test(token)) {
      const letters = token.slice(1);
      if (/[mol]/u.test(letters)) {
        hasNonWindowsPlatform = true;
      }
      if (letters.includes('w')) {
        const next = forwarded[i + 1];
        if (next && !next.startsWith('-')) {
          hasExplicitWindowsTarget = true;
        }
      }
    } else if (WINDOWS_PLATFORM_RE.test(token)) {
      if (token.includes('=')) {
        if (token.slice(token.indexOf('=') + 1).length > 0) {
          hasExplicitWindowsTarget = true;
        }
      } else {
        const next = forwarded[i + 1];
        if (next && !next.startsWith('-')) {
          hasExplicitWindowsTarget = true;
        }
      }
    } else {
      const archMatch = ARCH_FLAG_RE.exec(token);
      if (archMatch) {
        archFlags.add(archMatch[1]);
      }
    }
  }

  return { hasDir, hasNonWindowsPlatform, hasExplicitWindowsTarget, archFlags };
}

/**
 * Resolve electron-builder CLI arguments for a single-architecture local
 * Windows build while forwarding extra electron-builder flags.
 *
 * @param {string[]} [argv]
 * @param {string} [defaultArch]
 * @returns {{ arch: 'x64' | 'arm64'; args: string[] }}
 */
export function resolveMakeDesktopWinArgs(argv = [], defaultArch = process.arch) {
  const cleaned = stripArgSeparator(argv);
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

  const { hasDir, hasNonWindowsPlatform, hasExplicitWindowsTarget, archFlags } =
    inspectForwardedArgs(forwarded);

  const singleForwardedWinArch =
    explicitArch === undefined &&
    archFlags.size === 1 &&
    (archFlags.has('x64') || archFlags.has('arm64'))
      ? [...archFlags][0]
      : undefined;

  const resolvedArch = explicitArch ?? singleForwardedWinArch ?? defaultArch;
  if (!SUPPORTED_ARCHES.has(resolvedArch)) {
    throw new Error(
      `Unsupported Windows architecture "${resolvedArch}". Expected one of: x64, arm64.`
    );
  }
  const arch = /** @type {'x64' | 'arm64'} */ (resolvedArch);

  if (hasNonWindowsPlatform) {
    const archArg = explicitArch && !archFlags.has(arch) ? [`--${arch}`] : [];
    return { arch, args: [...BASE_LOCAL_ARGS, ...archArg, ...forwarded] };
  }

  if (hasDir) {
    const archArg = archFlags.size === 0 ? [`--${arch}`] : [];
    return { arch, args: [...BASE_LOCAL_ARGS, ...forwarded, ...archArg] };
  }

  if (hasExplicitWindowsTarget) {
    const archArg = explicitArch && !archFlags.has(arch) ? [`--${arch}`] : [];
    return { arch, args: [...BASE_LOCAL_ARGS, ...forwarded, ...archArg] };
  }

  // Keep explicit multi-arch or non-Windows arch flags untouched when the caller asks for them.
  if (explicitArch === undefined && archFlags.size > 0 && singleForwardedWinArch === undefined) {
    return { arch, args: [...BASE_LOCAL_ARGS, ...forwarded] };
  }

  // Strip bare --win/--windows/-w and the absorbed --x64/--arm64 flag so --win nsis:<arch> is authoritative.
  const rest = forwarded.filter(
    (token) =>
      token !== '-w' &&
      token !== '--win' &&
      token !== '--windows' &&
      (singleForwardedWinArch === undefined || token !== `--${singleForwardedWinArch}`)
  );

  return {
    arch,
    args: ['--win', `nsis:${arch}`, ...BASE_LOCAL_ARGS, ...rest],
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
