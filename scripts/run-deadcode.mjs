#!/usr/bin/env node

// Knip reports a workspace without node_modules as unlisted binaries, which
// reads like a dead-code finding. Name the missing install instead.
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

export function main(
  argv = process.argv.slice(2),
  { cwd = repoRoot, spawnImpl = spawnSync, stderr = process.stderr } = {}
) {
  const gate = GATES.find(({ name }) => name === 'deadcode');
  const missing = missingRequirements(gate, cwd);
  if (missing.length > 0) {
    const commands = missing.map(entry => `  ${INSTALL_COMMANDS[entry] ?? `install ${entry}`}`);
    stderr.write(`check:deadcode needs the sub-project dependencies. Run:\n${commands.join('\n')}\n`);
    return 1;
  }

  const knip = path.join(cwd, 'node_modules/knip/bin/knip.js');
  const result = spawnImpl(
    process.execPath,
    [knip, '--treat-config-hints-as-errors', ...stripArgSeparator(argv)],
    { cwd, stdio: 'inherit' }
  );
  if (result.error) throw result.error;
  return result.status ?? 1;
}

if (isDirectInvocation(import.meta.url)) {
  process.exitCode = main();
}
