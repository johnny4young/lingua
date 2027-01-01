#!/usr/bin/env node

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

import { isDirectInvocation } from './lib/isDirectInvocation.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export function buildRustDesktopCheckSteps(root = repoRoot) {
  const manifest = path.join('rust', 'desktop', 'Cargo.toml');
  if (!fs.existsSync(path.join(root, manifest))) {
    throw new Error(`Missing expected Rust desktop manifest: ${manifest}`);
  }
  return [
    {
      label: 'desktop: wry-bridge sync',
      command: process.execPath,
      args: [path.join('scripts', 'build-rust-desktop-bridge.mjs'), '--check'],
    },
    {
      label: 'desktop: fmt',
      command: 'cargo',
      args: ['fmt', '--manifest-path', manifest, '--check'],
    },
    {
      label: 'desktop: clippy',
      command: 'cargo',
      args: [
        'clippy',
        '--locked',
        '--manifest-path',
        manifest,
        '--all-targets',
        '--profile',
        'test',
        '--',
        '-D',
        'warnings',
      ],
    },
    {
      label: 'desktop: test',
      command: 'cargo',
      args: ['test', '--locked', '--manifest-path', manifest],
    },
  ];
}

export function main({
  cwd = repoRoot,
  spawnImpl = spawnSync,
  stdout = process.stdout,
  stderr = process.stderr,
} = {}) {
  let steps;
  try {
    steps = buildRustDesktopCheckSteps(cwd);
  } catch (error) {
    stderr.write(`check:rust-desktop: ${error.message}\n`);
    return 1;
  }

  for (const step of steps) {
    stdout.write(`==> ${step.label}\n`);
    const result = spawnImpl(step.command, step.args, { cwd, stdio: 'inherit' });
    if (result.error) {
      stderr.write(
        `check:rust-desktop: failed to run ${step.command} (${step.label}): ${result.error.message}\n`
      );
      return 1;
    }
    if ((result.status ?? 1) !== 0) {
      stderr.write(`check:rust-desktop: step failed: ${step.label}\n`);
      return result.status ?? 1;
    }
  }
  stdout.write(`check:rust-desktop: ${steps.length} check(s) passed.\n`);
  return 0;
}

if (isDirectInvocation(import.meta.url)) {
  process.exitCode = main();
}
