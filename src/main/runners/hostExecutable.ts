import { constants as fsConstants } from 'node:fs';
import { access } from 'node:fs/promises';
import path from 'node:path';
import { cmdShimVerbatimArgs } from '../../shared/windowsCmdShim';

async function isHostFile(candidate: string, executable: boolean): Promise<boolean> {
  try {
    await access(candidate, executable ? fsConstants.X_OK : fsConstants.F_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Find the first of `names` on the absolute entries of `env.PATH`. Empty and
 * relative entries resolve against the untrusted project cwd, and Windows also
 * searches the spawn cwd before PATH for bare names, so both allow binary planting.
 */
function readEnvPath(env: NodeJS.ProcessEnv): string {
  for (const [key, value] of Object.entries(env)) {
    if (key.toUpperCase() === 'PATH' && typeof value === 'string' && value.length > 0) {
      return value;
    }
  }
  return '';
}

export async function resolveHostExecutable(
  names: readonly string[],
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform
): Promise<string | null> {
  // A copied Windows env keeps the native `Path` spelling, which loses
  // process.env's case-insensitive lookup.
  const rawPath = readEnvPath(env);
  const windowsExtensions =
    platform === 'win32'
      ? (typeof env.PATHEXT === 'string' ? env.PATHEXT : '.EXE;.CMD;.BAT;.COM')
          .split(';')
          .filter(Boolean)
      : [''];

  for (const directory of rawPath.split(path.delimiter)) {
    if (!path.isAbsolute(directory)) continue;
    for (const name of names) {
      const variants =
        platform === 'win32' && path.extname(name) === ''
          ? windowsExtensions.map(extension => `${name}${extension.toLowerCase()}`)
          : [name];
      for (const variant of variants) {
        const candidate = path.join(directory, variant);
        if (await isHostFile(candidate, platform !== 'win32')) return candidate;
      }
    }
  }
  return null;
}

export interface WindowsLaunch {
  command: string;
  args: string[];
  windowsVerbatimArguments?: boolean;
}

/**
 * Windows launch plan for a PATH tool: its absolute path, or the allowlisted
 * COMSPEC for `.cmd`/`.bat` shims, which cannot spawn without a command
 * interpreter. Null means missing; never fall back to the bare name.
 * `escapeShimArgs` builds a verbatim, escaped cmd line so shim paths with
 * spaces and arguments with cmd metacharacters such as `^` survive.
 */
export async function resolveWindowsLaunch(
  name: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  options: { escapeShimArgs?: boolean } = {}
): Promise<WindowsLaunch | null> {
  const resolved = await resolveHostExecutable([name], env, 'win32');
  if (resolved === null) return null;
  if (!/\.(?:cmd|bat)$/iu.test(resolved)) return { command: resolved, args: [...args] };
  const comspec = typeof env.COMSPEC === 'string' ? env.COMSPEC : '';
  if (!path.isAbsolute(comspec)) return null;
  if (options.escapeShimArgs) {
    return {
      command: comspec,
      args: cmdShimVerbatimArgs(resolved, args),
      windowsVerbatimArguments: true,
    };
  }
  return { command: comspec, args: ['/d', '/c', resolved, ...args] };
}
