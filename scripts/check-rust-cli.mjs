#!/usr/bin/env node

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

import { stripArgSeparator } from './lib/cli-args.mjs';
import { isDirectInvocation } from './lib/isDirectInvocation.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export const LIFTED_LIBRARY_CRATES = [
  'capsuleverification-rs',
  'cronphrase-rs',
  'envvarscopes-rs',
  'helpcatalog-rs',
  'httpworkspaceheaders-rs',
  'repropolicy-rs',
  'runcapsule-rs',
  'rustedition-rs',
  'sensitivequeryparam-rs',
  'urlcomponent-rs',
  'windowscmdshim-rs',
];

export function buildRustCheckSteps(root = repoRoot, { skipTrycmd = false } = {}) {
  const steps = [];
  for (const crate of LIFTED_LIBRARY_CRATES) {
    const manifest = path.join('rust', crate, 'Cargo.toml');
    if (!fs.existsSync(path.join(root, manifest))) {
      throw new Error(`Missing expected lifted crate manifest: ${manifest}`);
    }
    steps.push({ label: `${crate}: fmt`, args: ['fmt', '--manifest-path', manifest, '--check'] });
    steps.push({
      label: `${crate}: clippy`,
      args: ['clippy', '--manifest-path', manifest, '--all-targets', '--', '-D', 'warnings'],
    });
    steps.push({ label: `${crate}: test`, args: ['test', '--manifest-path', manifest] });
  }

  const appManifest = path.join('rust', 'app', 'Cargo.toml');
  if (!fs.existsSync(path.join(root, appManifest))) {
    throw new Error(`Missing expected CLI app manifest: ${appManifest}`);
  }
  steps.push({ label: 'app: fmt', args: ['fmt', '--manifest-path', appManifest, '--check'] });
  steps.push({
    label: 'app: clippy',
    args: ['clippy', '--manifest-path', appManifest, '--all-targets', '--', '-D', 'warnings'],
  });
  steps.push({
    label: 'app: test',
    args: skipTrycmd
      ? ['test', '--manifest-path', appManifest, '--bins']
      : ['test', '--manifest-path', appManifest],
  });
  return steps;
}

export function main(
  argv = process.argv.slice(2),
  { cwd = repoRoot, spawnImpl = spawnSync, stdout = process.stdout, stderr = process.stderr } = {}
) {
  const args = stripArgSeparator(argv);
  const skipTrycmd = args.includes('--skip-trycmd');

  let steps;
  try {
    steps = buildRustCheckSteps(cwd, { skipTrycmd });
  } catch (error) {
    stderr.write(`check:rust-cli: ${error.message}\n`);
    return 1;
  }

  for (const step of steps) {
    stdout.write(`==> ${step.label}\n`);
    const result = spawnImpl('cargo', step.args, { cwd, stdio: 'inherit' });
    if (result.error) {
      stderr.write(`check:rust-cli: failed to run cargo (${step.label}): ${result.error.message}\n`);
      return 1;
    }
    if ((result.status ?? 1) !== 0) {
      stderr.write(`check:rust-cli: step failed: ${step.label}\n`);
      return result.status ?? 1;
    }
  }
  stdout.write(`check:rust-cli: ${steps.length} check(s) passed.\n`);
  return 0;
}

if (isDirectInvocation(import.meta.url)) {
  process.exitCode = main();
}
