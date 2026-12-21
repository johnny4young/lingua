import { spawnSync } from 'node:child_process';
import process from 'node:process';

/**
 * Run `pnpm audit --json` (optionally `--prod`) and return its stdout.
 * Windows needs a shell to resolve the `pnpm.cmd` shim; the command is one
 * string of fixed tokens, so nothing needs escaping and Node DEP0190 stays quiet.
 * On timeout spawnSync closes its pipes, so a pnpm the shell leaves behind cannot hang it.
 *
 * @param {{
 *   prod: boolean;
 *   cwd: string;
 *   timeout: number;
 *   platform?: NodeJS.Platform;
 *   spawnImpl?: typeof spawnSync;
 * }} options
 * @returns {string}
 */
export function spawnPnpmAudit({
  prod,
  cwd,
  timeout,
  platform = process.platform,
  spawnImpl = spawnSync,
}) {
  const args = prod ? ['audit', '--prod', '--json'] : ['audit', '--json'];
  const options = {
    cwd,
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
    timeout,
  };
  const result =
    platform === 'win32'
      ? spawnImpl(`pnpm ${args.join(' ')}`, { ...options, shell: true })
      : spawnImpl('pnpm', args, options);

  if (result.error) {
    throw new Error(`Could not run pnpm audit: ${result.error.message}`);
  }
  if (result.signal) {
    throw new Error(`Could not run pnpm audit: terminated by signal ${result.signal}`);
  }
  if (!result.stdout || result.stdout.trim().length === 0) {
    const stderr = (result.stderr ?? '').trim();
    throw new Error(
      `pnpm audit produced no JSON output (exit ${result.status}).${stderr ? ` stderr: ${stderr}` : ''}`
    );
  }
  return result.stdout;
}
