import { spawnSync } from 'node:child_process';
import process from 'node:process';

const ALLOWED_AUDIT_ARGS = [
  ['audit', '--json'],
  ['audit', '--prod', '--json'],
];

function matchAllowedAuditArgs(args) {
  if (!Array.isArray(args)) return null;
  return (
    ALLOWED_AUDIT_ARGS.find(
      (allowed) =>
        allowed.length === args.length &&
        allowed.every((token, index) => args[index] === token)
    ) ?? null
  );
}

/**
 * Run `pnpm audit` safely across POSIX and Windows.
 * On Windows, invoke a single allowlisted command string with `shell: true`
 * (without a separate args array) so `.cmd` shims resolve without Node DEP0190.
 *
 * @param {{
 *   args: readonly string[];
 *   cwd: string;
 *   timeout: number;
 *   platform?: NodeJS.Platform;
 *   spawnImpl?: typeof spawnSync;
 * }} options
 * @returns {string}
 */
export function runPnpmAuditCommand({
  args,
  cwd,
  timeout,
  platform = process.platform,
  spawnImpl = spawnSync,
}) {
  const matched = matchAllowedAuditArgs(args);
  if (!matched) {
    throw new Error(`Unsupported pnpm audit arguments: ${Array.isArray(args) ? args.join(' ') : String(args)}`);
  }

  const baseOptions = {
    cwd,
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
    timeout,
  };

  const result =
    platform === 'win32'
      ? spawnImpl(`pnpm ${matched.join(' ')}`, { ...baseOptions, shell: true })
      : spawnImpl('pnpm', [...matched], baseOptions);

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
