import process from 'node:process';

const SAFE_TOKEN = /^[\w@%+=:,./-]+$/u;

/**
 * Spread into spawn/spawnSync. win32 gets one command string (shell: true with
 * an args array triggers DEP0190); other platforms keep the args array.
 *
 * @param {string} command
 * @param {readonly string[]} args
 * @param {import('node:child_process').SpawnOptions} options
 * @param {NodeJS.Platform} [platform]
 * @returns {[string, import('node:child_process').SpawnOptions] | [string, string[], import('node:child_process').SpawnOptions]}
 */
export function shellSpawnArgs(command, args, options, platform = process.platform) {
  if (platform !== 'win32') return [command, [...args], options];
  const tokens = [command, ...args];
  const unsafe = tokens.find((token) => !SAFE_TOKEN.test(token));
  if (unsafe !== undefined) {
    throw new Error(`Refusing to pass ${JSON.stringify(unsafe)} through the Windows shell`);
  }
  return [tokens.join(' '), { ...options, shell: true }];
}
