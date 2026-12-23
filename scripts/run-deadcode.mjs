#!/usr/bin/env node

import { spawnSync } from 'node:child_process';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

import { stripArgSeparator } from './lib/cli-args.mjs';
import { isDirectInvocation } from './lib/isDirectInvocation.mjs';
import { GATES, missingRequirements } from './preflight.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const INSTALL_COMMANDS = {
  'website/node_modules': 'npm --prefix website ci',
  'license-server/node_modules': 'pnpm --dir license-server install --frozen-lockfile',
  'update-server/node_modules': 'pnpm --dir update-server install --frozen-lockfile',
};

export function findMissingDeadcodeDeps(root = repoRoot) {
  const deadcodeGate = GATES.find(gate => gate.name === 'deadcode');
  if (!deadcodeGate) return [];
  return missingRequirements(deadcodeGate, root);
}

export function formatMissingDepsMessage(missing) {
  const lines = [
    `check:deadcode: missing sub-project dependencies: ${missing.join(', ')}`,
    'Install them before running Knip so workspace binaries and imports resolve:',
  ];
  for (const entry of missing) {
    const cmd = INSTALL_COMMANDS[entry];
    lines.push(cmd ? `  ${cmd}` : `  install ${entry}`);
  }
  return `${lines.join('\n')}\n`;
}

export function main(
  argv = process.argv.slice(2),
  { cwd = repoRoot, spawnImpl = spawnSync, stderr = process.stderr } = {}
) {
  const missing = findMissingDeadcodeDeps(cwd);
  if (missing.length > 0) {
    stderr.write(formatMissingDepsMessage(missing));
    return 1;
  }

  const knipEntry = path.join(cwd, 'node_modules/knip/bin/knip.js');
  const args = [knipEntry, '--treat-config-hints-as-errors', ...stripArgSeparator(argv)];
  const result = spawnImpl(process.execPath, args, {
    cwd,
    env: process.env,
    stdio: 'inherit',
  });
  if (result.error) {
    stderr.write(`check:deadcode: failed to invoke Knip: ${result.error.message}\n`);
    return 1;
  }
  return result.status ?? 1;
}

if (isDirectInvocation(import.meta.url)) {
  process.exitCode = main();
}
