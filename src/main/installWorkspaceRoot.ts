/**
 * Finds the workspace folders an installer writes to outside its cwd.
 * `npm install` and `cargo add` run in a member update the root's lockfile,
 * and npm can add `node_modules` to the root and to every member. `go get`
 * and `bundle add` stay in the cwd.
 */

import { execFile } from 'node:child_process';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { resolveWindowsLaunch } from './runners/hostExecutable';
import { RUST_TOOLCHAIN_KEYS, buildNativeInstallEnv } from './runners/nativeEnv';

const execFileAsync = promisify(execFile);
// rustup may fetch the toolchain a project pins before cargo answers.
const CARGO_LOCATE_TIMEOUT_MS = 60_000;

function ancestorsOf(dir: string): string[] {
  const parent = path.dirname(dir);
  return parent === dir ? [] : [parent, ...ancestorsOf(parent)];
}

/** Folder patterns as npm reads them, except that an excluded folder still counts as a member. */
async function readNpmWorkspacePatterns(dir: string): Promise<string[]> {
  try {
    const manifestPath = path.join(dir, 'package.json');
    if (!(await stat(manifestPath)).isFile()) return [];
    // npm accepts a byte order mark, and ignores a manifest it cannot parse.
    const text = (await readFile(manifestPath, 'utf-8')).replace(/^\uFEFF/u, '');
    const { workspaces } = JSON.parse(text) as { workspaces?: unknown };
    const patterns = Array.isArray(workspaces)
      ? workspaces
      : (workspaces as { packages?: unknown } | undefined)?.packages;
    if (!Array.isArray(patterns)) return [];
    return patterns.map((pattern) =>
      String(pattern)
        .replace(/\\/gu, '/')
        .replace(/^!*(?:\.?\/+)?/u, '')
        .replace(/\/+$/u, '')
    );
  } catch {
    return [];
  }
}

/** `realCwd` must have its symlinks resolved: npm climbs the physical path. */
export async function findNpmWorkspaceRoot(realCwd: string): Promise<string | null> {
  for (const dir of ancestorsOf(realCwd)) {
    const member = path.relative(dir, realCwd).split(path.sep).join('/');
    const patterns = await readNpmWorkspacePatterns(dir);
    if (patterns.some((p) => path.matchesGlob(`${member}/package.json`, `${p}/package.json`))) {
      return dir;
    }
  }
  return null;
}

/**
 * Folders directly in `root`, or `root` itself, that hold every member npm can
 * write to. npm links a member above `root` but never writes in it.
 */
export async function listNpmWorkspaceFolders(root: string): Promise<string[]> {
  const folders = (await readNpmWorkspacePatterns(root)).map((pattern) => {
    const first = pattern.split('/')[0]!;
    // Braces can spell `..`, so neither is trusted to stay in the first folder.
    const isPlain = /^[^*?[\]()!+]+$/u.test(first) && !/\.\.|\{/u.test(pattern);
    return isPlain ? path.join(root, first) : root;
  });
  return folders.includes(root) ? [root] : [...new Set(folders)];
}

/**
 * Asks cargo, so its own TOML, `exclude` and `package.workspace` rules apply.
 * Null when cargo is not installed; rejects with cargo's message when it fails.
 */
export async function findCargoWorkspaceRoot(
  cwd: string,
  platform: NodeJS.Platform = process.platform
): Promise<string | null> {
  const env = buildNativeInstallEnv(RUST_TOOLCHAIN_KEYS, platform);
  const args = ['locate-project', '--workspace', '--message-format', 'plain'];
  const launch =
    platform === 'win32'
      ? await resolveWindowsLaunch('cargo', args, env, { escapeShimArgs: true })
      : { command: 'cargo', args };
  if (launch === null) return null;
  try {
    const { stdout } = await execFileAsync(launch.command, launch.args, {
      cwd,
      env,
      timeout: CARGO_LOCATE_TIMEOUT_MS,
      windowsHide: true,
      windowsVerbatimArguments: launch.windowsVerbatimArguments,
    });
    const manifest = stdout.trim();
    if (!path.isAbsolute(manifest)) throw new Error('cargo did not report a workspace root.');
    return path.dirname(manifest);
  } catch (err) {
    const failure = err as NodeJS.ErrnoException & { stderr?: string };
    if (failure.code === 'ENOENT') return null;
    throw new Error(failure.stderr?.trim() || failure.message, { cause: err });
  }
}
