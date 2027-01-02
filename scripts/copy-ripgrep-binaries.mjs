#!/usr/bin/env node

import { chmod, copyFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { isDirectInvocation } from './lib/isDirectInvocation.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const defaultRepoRoot = path.resolve(here, '..');

/**
 * Resolve the ripgrep platform/arch targets to stage for the current host.
 * Both macOS and Windows install both x64 and arm64 optional packages so
 * electron-builder's `${platform}-${arch}` macro always finds its binary.
 *
 * @param {NodeJS.Platform} [platform]
 * @param {string} [arch]
 * @returns {Array<{ platform: NodeJS.Platform; arch: string }>}
 */
export function defaultTargets(platform = process.platform, arch = process.arch) {
  if (platform === 'darwin') {
    return [
      { platform: 'darwin', arch: 'arm64' },
      { platform: 'darwin', arch: 'x64' },
    ];
  }
  if (platform === 'win32') {
    return [
      { platform: 'win32', arch: 'x64' },
      { platform: 'win32', arch: 'arm64' },
    ];
  }
  return [{ platform, arch }];
}

function binaryName(platform) {
  return platform === 'win32' ? 'rg.exe' : 'rg';
}

function packageBinaryPath(repoRoot, target) {
  return path.join(
    repoRoot,
    'node_modules',
    '@vscode',
    `ripgrep-${target.platform}-${target.arch}`,
    'bin',
    binaryName(target.platform)
  );
}

/**
 * Copy every desktop release target's ripgrep executable into an
 * architecture-specific build path. electron-builder selects the matching
 * directory with its ${platform}/${arch} macros and copies only that binary
 * outside app.asar.
 *
 * @param {{
 *   repoRoot?: string;
 *   targets?: Array<{ platform: NodeJS.Platform; arch: string }>;
 *   sourcePathForTarget?: (target: { platform: NodeJS.Platform; arch: string }) => string;
 * }} [options]
 * @returns {Promise<string[]>} the destination paths written, in target order
 */
export async function copyRipgrepBinaries({
  repoRoot = defaultRepoRoot,
  targets = defaultTargets(),
  sourcePathForTarget = (target) => packageBinaryPath(repoRoot, target),
} = {}) {
  const destinationPaths = [];

  for (const target of targets) {
    const destinationDirectory = path.join(
      repoRoot,
      '.vite',
      'native',
      'ripgrep',
      `${target.platform}-${target.arch}`
    );
    const destinationPath = path.join(
      destinationDirectory,
      binaryName(target.platform)
    );

    await mkdir(destinationDirectory, { recursive: true });
    await copyFile(sourcePathForTarget(target), destinationPath);
    if (target.platform !== 'win32') {
      await chmod(destinationPath, 0o755);
    }
    destinationPaths.push(destinationPath);
  }

  return destinationPaths;
}

if (isDirectInvocation(import.meta.url)) {
  const destinationPaths = await copyRipgrepBinaries();
  for (const destinationPath of destinationPaths) {
    process.stdout.write(
      `[copy-ripgrep-binaries] ${path.relative(defaultRepoRoot, destinationPath)}\n`
    );
  }
}
