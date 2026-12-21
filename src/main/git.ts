/**
 * Read-only project Git queries. Repository configuration is untrusted:
 * every invocation uses the same restricted environment and disables hooks,
 * filter drivers, external diff/text conversion, lazy network fetches and
 * optional writes.
 * Native execution remains a separate, explicit user action.
 */

import * as childProc from 'node:child_process';
import {
  constants as fsConstants,
  existsSync,
  promises as fsAsync,
  watch as fsWatch,
} from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { shell } from 'electron';
import { buildNativeRunnerEnv, combinedAllowlist } from './runners/nativeEnv';
import type {
  GitChangedPath,
  GitDetectResult,
  GitFileDiff,
  GitFolderChanges,
  GitFileStatus,
  GitHeadChangePayload,
  GitHeadWatcherDiagnostic,
  GitIndexChangePayload,
} from '../shared/gitTypes';
export type {
  GitDetectResult,
  GitFileDiff,
  GitFolderChanges,
  GitFileStatus,
  GitHeadChangePayload,
  GitHeadWatcherDiagnostic,
  GitIndexChangePayload,
} from '../shared/gitTypes';

const execFileAsync = promisify(childProc.execFile);

/**
 * Per-invocation timeout. Generous enough that a cold-cache `git diff`
 * on a 100k-line file completes; tight enough that a hung filesystem
 * (NFS / SMB / sleep-pinned external drive) does not block IPC.
 */
const GIT_INVOCATION_TIMEOUT_MS = 5_000;
const GIT_NULL_FILE = process.platform === 'win32' ? 'NUL' : '/dev/null';

type GitConfigEntry = readonly [key: string, value: string];

// Protected-scope settings that change query results but cannot run code.
// Forwarded from global/system config, which queries otherwise do not read.
const FORWARDED_USER_CONFIG = /^(safe\.directory|core\.(autocrlf|eol|excludesfile))$/u;
let forwardedUserConfig: GitConfigEntry[] = [];

function runGit(
  binary: string,
  args: string[],
  options: {
    cwd?: string;
    maxBuffer?: number;
    config?: readonly GitConfigEntry[];
  }
): Promise<{ stdout: string; stderr: string }> {
  const { config = [], ...execOptions } = options;
  // Environment entries avoid `-c key=value` parsing of attacker-chosen names.
  const injected = [...forwardedUserConfig, ...config];
  const configEnv = Object.fromEntries(
    injected.flatMap(([key, value], index) => [
      [`GIT_CONFIG_KEY_${index}`, key],
      [`GIT_CONFIG_VALUE_${index}`, value],
    ])
  );
  return execFileAsync(
    binary,
    [
      '--no-pager',
      '--no-replace-objects',
      '--literal-pathspecs',
      '-c',
      'core.fsmonitor=false',
      '-c',
      `core.hooksPath=${GIT_NULL_FILE}`,
      '-c',
      'core.untrackedCache=false',
      '-c',
      'submodule.recurse=false',
      '-c',
      'protocol.allow=never',
      ...args,
    ],
    {
      ...execOptions,
      timeout: GIT_INVOCATION_TIMEOUT_MS,
      env: buildNativeRunnerEnv(combinedAllowlist([]), undefined, {
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_SYSTEM: GIT_NULL_FILE,
        GIT_CONFIG_GLOBAL: GIT_NULL_FILE,
        GIT_TERMINAL_PROMPT: '0',
        GIT_OPTIONAL_LOCKS: '0',
        GIT_NO_LAZY_FETCH: '1',
        GIT_CONFIG_COUNT: String(injected.length),
        ...configEnv,
      }),
    }
  );
}

function parseConfigList(stdout: string): GitConfigEntry[] {
  return stdout
    .split('\0')
    .filter(Boolean)
    .map(entry => {
      const newline = entry.indexOf('\n');
      return newline === -1 ? [entry, ''] : [entry.slice(0, newline), entry.slice(newline + 1)];
    });
}

async function readForwardedUserConfig(binary: string): Promise<GitConfigEntry[]> {
  const entries: GitConfigEntry[] = [];
  for (const scope of ['--system', '--global']) {
    try {
      const { stdout } = await execFileAsync(
        binary,
        ['config', scope, '--includes', '-z', '--get-regexp', FORWARDED_USER_CONFIG.source],
        {
          timeout: GIT_INVOCATION_TIMEOUT_MS,
          env: buildNativeRunnerEnv(combinedAllowlist([]), undefined, { GIT_TERMINAL_PROMPT: '0' }),
        }
      );
      entries.push(...parseConfigList(stdout).filter(([key]) => FORWARDED_USER_CONFIG.test(key)));
    } catch {
      // Missing file or no matching keys.
    }
  }
  return entries;
}

/**
 * Repository config can define clean/process filters that status and diff run
 * on stat-dirty files. Null means the drivers could not be enumerated.
 */
async function readFilterOverrides(
  binary: string,
  cwd: string
): Promise<{ overrides: GitConfigEntry[]; includes: boolean } | null> {
  try {
    const { stdout } = await runGit(
      binary,
      ['config', '-z', '--name-only', '--get-regexp', '^(filter|include|includeif)\\.'],
      { cwd }
    );
    const keys = stdout.split('\0').filter(Boolean);
    const drivers = new Set(
      keys
        .filter(key => key.startsWith('filter.') && key.lastIndexOf('.') > 'filter.'.length)
        .map(key => key.slice('filter.'.length, key.lastIndexOf('.')))
    );
    return {
      overrides: [...drivers].flatMap((name): GitConfigEntry[] => [
        [`filter.${name}.clean`, ''],
        [`filter.${name}.smudge`, ''],
        [`filter.${name}.process`, ''],
        [`filter.${name}.required`, 'false'],
      ]),
      includes: keys.some(key => key.startsWith('include')),
    };
  } catch (error) {
    return (error as { code?: unknown }).code === 1 ? { overrides: [], includes: false } : null;
  }
}

interface FilterOverrideEntry {
  readonly gitDir: string;
  readonly fingerprint: string;
  readonly overrides: GitConfigEntry[];
}

// Keyed by toplevel. Each hit re-stats the config files, and the HEAD watcher drops the entry.
const filterOverrideCache = new Map<string, FilterOverrideEntry>();
const MAX_FILTER_OVERRIDE_ENTRIES = 16;

/** Where Git itself reads this repository's config, from the toplevel check's rev-parse. */
interface GitRepoDirs {
  readonly gitDir: string;
  readonly commonDir: string;
}

interface RepoDirsCacheEntry {
  readonly dirs: GitRepoDirs;
  readonly dotGitFingerprint: string;
  readonly commondirFingerprint: string;
}

const repoDirsCache = new Map<string, RepoDirsCacheEntry>();

/** Identity of `<repoRoot>/.git`; symlinks fall back to uncached reads to prevent target swaps. */
async function dotGitFingerprint(repoRoot: string): Promise<string | null> {
  const dotGitPath = path.join(repoRoot, '.git');
  try {
    const stat = await fsAsync.lstat(dotGitPath, { bigint: true });
    if (stat.isDirectory()) {
      // Omit mtimeNs/ctimeNs because git status touches index.lock inside .git/.
      return `dir:${stat.dev}:${stat.ino}:${stat.birthtimeNs}`;
    }
    if (stat.isFile()) {
      return `file:${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
    }
    return null;
  } catch {
    return null;
  }
}

async function commondirFingerprint(gitDir: string): Promise<string | null> {
  return fsAsync.stat(path.join(gitDir, 'commondir'), { bigint: true }).then(
    stat => `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`,
    (error: { code?: unknown }) => (error.code === 'ENOENT' ? '-' : null)
  );
}

async function cacheRepoDirs(
  repoRoot: string,
  dirs: GitRepoDirs,
  expectedDotGitFp?: string | null
): Promise<void> {
  const key = path.resolve(repoRoot);
  const currentDotGitFp = await dotGitFingerprint(key);
  if (!currentDotGitFp || (expectedDotGitFp !== undefined && currentDotGitFp !== expectedDotGitFp)) {
    repoDirsCache.delete(key);
    return;
  }
  const commonFp = await commondirFingerprint(dirs.gitDir);
  if (!commonFp) {
    repoDirsCache.delete(key);
    return;
  }
  if (repoDirsCache.size >= MAX_FILTER_OVERRIDE_ENTRIES && !repoDirsCache.has(key)) {
    repoDirsCache.delete(repoDirsCache.keys().next().value as string);
  }
  repoDirsCache.set(key, {
    dirs,
    dotGitFingerprint: currentDotGitFp,
    commondirFingerprint: commonFp,
  });
}

/** Identity of the repository config files; null when the main config cannot be read. */
async function configFingerprint({ gitDir, commonDir }: GitRepoDirs): Promise<string | null> {
  const [commonConfig, worktreeConfig] = await Promise.all([
    fsAsync.stat(path.join(commonDir, 'config'), { bigint: true }).then(
      stat => `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`,
      () => null
    ),
    fsAsync.stat(path.join(gitDir, 'config.worktree'), { bigint: true }).then(
      stat => `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`,
      (error: { code?: unknown }) => (error.code === 'ENOENT' ? '-' : null)
    ),
  ]);
  return commonConfig && worktreeConfig ? `${commonConfig}|${worktreeConfig}` : null;
}

/**
 * Overrides for every repository filter driver. With the directories Git
 * reported for `cwd`, they are reused while the config files are unchanged; a
 * config with includes is read every time, since an included file can change
 * on its own.
 */
async function repositoryFilterOverrides(
  binary: string,
  cwd: string,
  dirs?: GitRepoDirs | null
): Promise<GitConfigEntry[] | null> {
  const key = path.resolve(cwd);
  const fingerprint = dirs ? await configFingerprint(dirs) : null;
  const cached = filterOverrideCache.get(key);
  if (dirs && fingerprint && cached?.gitDir === dirs.gitDir && cached.fingerprint === fingerprint) {
    return cached.overrides;
  }
  // No fingerprint means nothing proves the config is unchanged, and a stale
  // override would let a filter driver run: read again and forget the entry.
  filterOverrideCache.delete(key);
  if (dirs && !fingerprint) forgetFilterOverrides([dirs.gitDir, dirs.commonDir]);
  const read = await readFilterOverrides(binary, cwd);
  if (!read) return null;
  if (dirs && fingerprint && !read.includes) {
    if (filterOverrideCache.size >= MAX_FILTER_OVERRIDE_ENTRIES) {
      filterOverrideCache.delete(filterOverrideCache.keys().next().value as string);
    }
    filterOverrideCache.set(key, { gitDir: dirs.gitDir, fingerprint, overrides: read.overrides });
  }
  return read.overrides;
}

function forgetFilterOverrides(gitDirs: readonly string[]): void {
  // Git reports forward slashes on Windows; path.resolve gives both sides one separator.
  const watched = gitDirs.map(dir => path.resolve(dir));
  for (const [key, entry] of filterOverrideCache) {
    if (watched.includes(path.resolve(entry.gitDir))) filterOverrideCache.delete(key);
  }
  for (const [key, entry] of repoDirsCache) {
    if (
      watched.includes(path.resolve(entry.dirs.gitDir)) ||
      watched.includes(path.resolve(entry.dirs.commonDir))
    ) {
      repoDirsCache.delete(key);
    }
  }
}

// Older Git versions interpret fsmonitor=false as an executable hook name.
// Do not run repository queries unless boolean fsmonitor support is known.
function supportsSafeQueries(version: string): boolean {
  const match = /^git version (\d+)\.(\d+)(?:\.|$)/u.exec(version);
  return Boolean(
    match && (Number(match[1]) > 2 || (Number(match[1]) === 2 && Number(match[2]) >= 36))
  );
}

/**
 * Hard cap on each side of the diff payload. A 64 KiB ceiling keeps
 * the Monaco diff editor responsive and prevents a runaway file from
 * blocking the renderer. The renderer surfaces a `truncated` hint when
 * either side hits the cap so the user knows what they are looking at
 * is partial.
 */
const MAX_DIFF_BYTES = 64 * 1024;

/**
 * macOS Electron GUI launches inherit a minimal PATH
 * (`/usr/bin:/bin:/usr/sbin:/sbin`), missing the shell-extended PATH
 * that Homebrew installs into. Apple ships `/usr/bin/git`, but it is
 * the Xcode Command Line Tools stub that prompts the user to install
 * the full toolchain on first invocation — for a smoother UX we also
 * probe the conventional Homebrew + custom install locations and
 * pick the first that exists. The renderer-visible behavior is just
 * "git found / not found"; this walker only changes WHICH binary the
 * exec uses when multiple are installed.
 */
const MAC_GUI_FALLBACK_PATHS = [
  '/opt/homebrew/bin/git',
  '/usr/local/bin/git',
  '/usr/bin/git',
];

/**
 * Resolved binary path + version. Cached for the main-process
 * lifetime; the user has to restart the app to pick up a freshly
 * installed git (rare enough that this is acceptable; matches
 * `cachedDetect` in ruby-runner.ts).
 */
interface CachedBinaryProbe {
  binary: string | null;
  version: string | null;
}
let cachedBinary: CachedBinaryProbe | null = null;
/**
 * Reviewer pass — in-flight probe promise so two concurrent boot
 * detects (e.g. one per tab on cold start) share a single
 * `git --version` invocation instead of racing to fill the cache.
 * Cleared on resolve / reject so a future probe (after
 * `resetGitProbeCacheForTests`) re-runs cleanly.
 */
let probeInFlight: Promise<CachedBinaryProbe> | null = null;

async function probeGitBinary(): Promise<CachedBinaryProbe> {
  if (cachedBinary) return cachedBinary;
  if (probeInFlight) return probeInFlight;
  probeInFlight = (async () => {
    // 1. Try whatever PATH resolves first. On every well-configured
    //    machine this is the only path that matters.
    try {
      const { stdout } = await runGit('git', ['--version'], {
      });
      const version = stdout.trim();
      cachedBinary = { binary: supportsSafeQueries(version) ? 'git' : null, version };
      if (cachedBinary.binary) forwardedUserConfig = await readForwardedUserConfig('git');
      return cachedBinary;
    } catch {
      // fall through to the fallback walker
    }

    // 2. macOS GUI launches: probe the conventional Homebrew / system
    //    paths. The renderer only sees `installed: true | false`, so
    //    transparently picking up a Homebrew install keeps the UI
    //    correct without a Settings row.
    if (process.platform === 'darwin') {
      for (const candidate of MAC_GUI_FALLBACK_PATHS) {
        if (!existsSync(candidate)) continue;
        try {
          const { stdout } = await runGit(candidate, ['--version'], {
          });
          const version = stdout.trim();
          cachedBinary = { binary: supportsSafeQueries(version) ? candidate : null, version };
          if (cachedBinary.binary) forwardedUserConfig = await readForwardedUserConfig(candidate);
          return cachedBinary;
        } catch {
          // try the next path
        }
      }
    }

    cachedBinary = { binary: null, version: null };
    return cachedBinary;
  })();
  try {
    return await probeInFlight;
  } finally {
    probeInFlight = null;
  }
}

/**
 * Resolve the binary path + record the probe result. Lazy
 * memoised; called by every `git*` entry point so callers don't have
 * to thread the binary themselves.
 */
async function getGitBinary(): Promise<string | null> {
  const probe = await probeGitBinary();
  return probe.binary;
}

/**
 * Probe whether the opened folder is a git working tree. Returns the
 * repo root (a parent of `folderPath` when the folder sits inside a
 * worktree subdirectory) or `null` when it is not.
 */
async function resolveRepoRoot(
  binary: string,
  folderPath: string
): Promise<{ toplevel: string; dirs: GitRepoDirs | null } | null> {
  try {
    const { stdout } = await runGit(
      binary,
      ['rev-parse', '--path-format=absolute', '--show-toplevel', '--absolute-git-dir', '--git-common-dir'],
      {
        cwd: folderPath,
      }
    );
    const lines = stdout.replace(/\n$/u, '').split('\n');
    const [first, gitDir, commonDir] = lines;
    if (lines.length <= 3) {
      const toplevel = (first ?? '').trim();
      if (toplevel.length === 0) return null;
      return { toplevel, dirs: lines.length === 3 && gitDir && commonDir ? { gitDir, commonDir } : null };
    }
    // A path holding a newline makes the lines ambiguous; ask for the toplevel alone and cache nothing.
    const { stdout: alone } = await runGit(binary, ['rev-parse', '--show-toplevel'], {
      cwd: folderPath,
    });
    const toplevel = alone.trim();
    return toplevel.length === 0 ? null : { toplevel, dirs: null };
  } catch {
    // Not a repo, permissions error, or git error. The renderer
    // treats this as "no git posture" and suppresses the pill.
    return null;
  }
}

/**
 * Probe the current branch via `--abbrev-ref HEAD`. Returns `null`
 * on detached HEAD (the command prints `HEAD` literally) or any
 * error — the renderer treats `branch` as optional.
 */
async function resolveBranch(
  binary: string,
  repoRoot: string
): Promise<string | null> {
  try {
    const { stdout } = await runGit(
      binary,
      ['rev-parse', '--abbrev-ref', 'HEAD'],
      {
        cwd: repoRoot,
      }
    );
    const branch = stdout.trim();
    if (branch.length === 0 || branch === 'HEAD') return null;
    return branch;
  } catch {
    return null;
  }
}

/**
 * Top-level detect entry point. Resolves the binary, repo root, and
 * branch in one IPC roundtrip so the renderer's mount-time call is a
 * single await.
 */
export async function detectGit(folderPath?: string): Promise<GitDetectResult> {
  const probe = await probeGitBinary();
  if (!probe.binary) {
    return {
      installed: false,
      error:
        probe.version
          ? 'Git 2.36 or newer is required for safe project queries. Upgrade from https://git-scm.com/downloads'
          : 'Git is not installed. Install it from https://git-scm.com/downloads',
    };
  }
  const version = probe.version ?? undefined;
  if (typeof folderPath !== 'string' || folderPath.length === 0) {
    return { installed: true, ...(version ? { version } : {}) };
  }
  const repoRoot = (await resolveRepoRoot(probe.binary, folderPath))?.toplevel;
  if (!repoRoot) {
    return { installed: true, ...(version ? { version } : {}) };
  }
  const branch = await resolveBranch(probe.binary, repoRoot);
  return {
    installed: true,
    ...(version ? { version } : {}),
    repoRoot,
    ...(branch ? { branch } : {}),
  };
}

/**
 * Validate that `filePath` lives under `repoRoot`. Without this, a
 * compromised renderer could pass `/etc/passwd` and have main run
 * `git status -- /etc/passwd` from the repo root — git ignores
 * out-of-tree paths, but the path-traversal posture is the same
 * conservative one used in `resolveJsDependencyBatch`.
 *
 * Returns the path RELATIVE to `repoRoot`, suitable for git's `-- <relPath>`
 * argv slot, or `null` when validation fails.
 */
function validateRepoRelativePath(
  repoRoot: string,
  filePath: string
): string | null {
  if (typeof repoRoot !== 'string' || repoRoot.length === 0) return null;
  if (typeof filePath !== 'string' || filePath.length === 0) return null;
  let absoluteRoot: string;
  let absoluteFile: string;
  try {
    absoluteRoot = path.resolve(repoRoot);
    absoluteFile = path.resolve(filePath);
  } catch {
    return null;
  }
  const relative = path.relative(absoluteRoot, absoluteFile);
  if (relative.length === 0) return null;
  if (relative.startsWith('..') || path.isAbsolute(relative)) return null;
  return relative;
}

async function realpathOrResolved(targetPath: string): Promise<string> {
  const resolved = path.resolve(targetPath);
  try {
    return await fsAsync.realpath(resolved);
  } catch {
    return resolved;
  }
}

async function validateGitRepoRoot(
  binary: string,
  repoRoot: string
): Promise<{ root: string; dirs: GitRepoDirs | null } | null> {
  if (typeof repoRoot !== 'string' || repoRoot.length === 0) return null;
  const claimedRoot = path.resolve(repoRoot);
  const fingerprintBeforeProbe = await dotGitFingerprint(claimedRoot);
  const resolved = await resolveRepoRoot(binary, claimedRoot);
  if (!resolved) return null;
  const [claimedReal, resolvedReal] = await Promise.all([
    realpathOrResolved(claimedRoot),
    realpathOrResolved(resolved.toplevel),
  ]);
  if (claimedReal !== resolvedReal) return null;
  if (resolved.dirs) await cacheRepoDirs(claimedRoot, resolved.dirs, fingerprintBeforeProbe);
  return { root: claimedRoot, dirs: resolved.dirs };
}

async function resolveCachedRepoDirs(
  binary: string,
  repoRoot: string
): Promise<GitRepoDirs | null> {
  const key = path.resolve(repoRoot);
  const fingerprint = await dotGitFingerprint(key);
  const cached = repoDirsCache.get(key);
  if (fingerprint && cached && cached.dotGitFingerprint === fingerprint) {
    const commonFp = await commondirFingerprint(cached.dirs.gitDir);
    if (commonFp && commonFp === cached.commondirFingerprint) {
      return cached.dirs;
    }
  }
  repoDirsCache.delete(key);
  if (!fingerprint) return null;
  const validated = await validateGitRepoRoot(binary, key);
  if (!validated?.dirs) {
    repoDirsCache.delete(key);
    return null;
  }
  return validated.dirs;
}

/**
 * Parse `git diff --numstat HEAD -- <file>` output to extract
 * insertion / deletion counts. Returns `{ insertions: 0, deletions: 0 }`
 * when the file has no diff (clean) or when parsing fails (graceful
 * degradation — the renderer falls back to the porcelain status).
 *
 * Example numstat line: `5\t3\tsrc/main/git.ts` → insertions=5, deletions=3.
 * Binary files show `-\t-\t<file>` → both default to 0.
 */
function parseNumstat(stdout: string): {
  insertions: number;
  deletions: number;
} {
  const line = stdout.split('\n').find((l) => l.trim().length > 0);
  if (!line) return { insertions: 0, deletions: 0 };
  const parts = line.split('\t');
  if (parts.length < 2) return { insertions: 0, deletions: 0 };
  const ins = Number.parseInt(parts[0] ?? '', 10);
  const del = Number.parseInt(parts[1] ?? '', 10);
  return {
    insertions: Number.isFinite(ins) ? ins : 0,
    deletions: Number.isFinite(del) ? del : 0,
  };
}

/**
 * Resolve the porcelain status for `filePath`. Used by the renderer's
 * watcher-driven hook to flip the chip color.
 */
export async function getFileStatus(
  repoRoot: string,
  filePath: string
): Promise<GitFileStatus> {
  const binary = await getGitBinary();
  if (!binary) return { status: 'unknown' };
  const relative = validateRepoRelativePath(repoRoot, filePath);
  if (!relative) return { status: 'unknown' };
  try {
    const dirs = await resolveCachedRepoDirs(binary, repoRoot);
    const filters = await repositoryFilterOverrides(binary, repoRoot, dirs);
    if (!filters) return { status: 'unknown' };
    // `--porcelain=v1` is the stable, parser-friendly format; `-z`
    // would use NUL separators but the single-file query already
    // returns at most one record, so the standard newline output is
    // simpler to consume.
    const { stdout } = await runGit(
      binary,
      ['status', '--porcelain=v1', '--ignore-submodules=all', '--', relative],
      {
        cwd: repoRoot,
        config: filters,
      }
    );
    const trimmed = stdout.trim();
    if (trimmed.length === 0) {
      return { status: 'clean', insertions: 0, deletions: 0 };
    }
    // First two characters: X = staged status, Y = worktree status.
    // `??` is the universal untracked marker.
    const prefix = trimmed.slice(0, 2);
    if (prefix === '??') {
      return { status: 'untracked' };
    }
    // Anything else with a porcelain line means "tracked + changed
    // in some way (modified, deleted, renamed, added)". Bucket all
    // of these as `modified` for now — a later change can split them.
    const counts = await getNumstatForFile(binary, repoRoot, relative, filters);
    return { status: 'modified', ...counts };
  } catch {
    return { status: 'unknown' };
  }
}

/** Cap on changed paths per folder, so a huge untracked tree cannot flood IPC. */
export const MAX_FOLDER_CHANGES = 2_000;

/** Parse `git status --porcelain=v1 -z` into folder-relative paths. */
export function parseFolderChanges(stdout: string, folderPrefix: string): GitFolderChanges {
  const fields = stdout.split('\0');
  const paths: GitChangedPath[] = [];
  for (let index = 0; index < fields.length; index += 1) {
    const field = fields[index] ?? '';
    if (field.length < 4) continue;
    const code = field.slice(0, 2);
    // Renames and copies carry the original path as the next field.
    if (code.includes('R') || code.includes('C')) index += 1;
    const repoPath = field.slice(3);
    if (!repoPath.startsWith(folderPrefix)) continue;
    const relative = repoPath.slice(folderPrefix.length);
    // An empty path means the folder itself is untracked.
    if (relative.length === 0 && code !== '??') continue;
    if (paths.length === MAX_FOLDER_CHANGES) return { paths, truncated: true };
    paths.push({ path: relative, status: code === '??' ? 'untracked' : 'modified' });
  }
  return { paths, truncated: false };
}

/**
 * Every changed path under `folderPath`, which must sit inside `repoRoot`.
 * Untracked folders are reported once, not file by file.
 */
export async function getFolderChanges(
  repoRoot: string,
  folderPath: string
): Promise<GitFolderChanges | null> {
  const binary = await getGitBinary();
  if (!binary || typeof repoRoot !== 'string' || typeof folderPath !== 'string') return null;
  // Porcelain paths are relative to the toplevel, so the claimed root must be it.
  const validated = await validateGitRepoRoot(binary, repoRoot);
  if (!validated) return null;
  const [root, folder] = await Promise.all([realpathOrResolved(validated.root), realpathOrResolved(folderPath)]);
  const relative = path.relative(root, folder);
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return null;
  const folderPrefix = relative.length === 0 ? '' : `${relative.split(path.sep).join('/')}/`;
  try {
    const filters = await repositoryFilterOverrides(binary, root, validated.dirs);
    if (!filters) return null;
    const { stdout } = await runGit(
      binary,
      ['status', '--porcelain=v1', '-z', '--untracked-files=normal', '--ignore-submodules=all', '--', relative.length === 0 ? '.' : relative],
      { cwd: root, maxBuffer: 4 * 1024 * 1024, config: filters }
    );
    return parseFolderChanges(stdout, folderPrefix);
  } catch (error) {
    // Past the buffer, keep the complete records instead of dropping every mark.
    const { code, stdout } = (error ?? {}) as { code?: unknown; stdout?: unknown };
    if (code !== 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' || typeof stdout !== 'string') return null;
    const complete = stdout.slice(0, stdout.lastIndexOf('\0') + 1);
    return { paths: parseFolderChanges(complete, folderPrefix).paths, truncated: true };
  }
}

async function getNumstatForFile(
  binary: string,
  repoRoot: string,
  relative: string,
  filters: readonly GitConfigEntry[]
): Promise<{ insertions: number; deletions: number }> {
  try {
    const { stdout } = await runGit(
      binary,
      ['diff', '--no-ext-diff', '--no-textconv', '--ignore-submodules=all', '--numstat', 'HEAD', '--', relative],
      {
        cwd: repoRoot,
        config: filters,
      }
    );
    return parseNumstat(stdout);
  } catch {
    return { insertions: 0, deletions: 0 };
  }
}

/**
 * Resolve the diff payload for `filePath`. Returns both sides as
 * strings so the renderer can feed Monaco's diff editor directly
 * (Monaco computes the visual diff client-side from the two strings;
 * we don't need to ship unified-diff hunks across the IPC boundary).
 *
 * For untracked files: `originalContent` is empty (no HEAD entry).
 * For deleted files: `modifiedContent` is empty (no disk entry).
 * For binary files: both sides come back empty + `truncated: true`
 *   so the renderer surfaces a "binary diff" placeholder instead of
 *   rendering garbage bytes.
 */
export async function getFileDiff(
  repoRoot: string,
  filePath: string
): Promise<GitFileDiff> {
  const binary = await getGitBinary();
  if (!binary) {
    return { originalContent: '', modifiedContent: '', truncated: false };
  }
  const relative = validateRepoRelativePath(repoRoot, filePath);
  if (!relative) {
    return { originalContent: '', modifiedContent: '', truncated: false };
  }
  const trustedRepoRoot = (await validateGitRepoRoot(binary, repoRoot))?.root;
  if (!trustedRepoRoot) {
    return { originalContent: '', modifiedContent: '', truncated: false };
  }

  const [originalContent, originalTruncated] = await readHeadVersion(
    binary,
    trustedRepoRoot,
    relative
  );
  const [modifiedContent, modifiedTruncated] = await readWorkingTreeVersion(
    trustedRepoRoot,
    relative
  );

  return {
    originalContent,
    modifiedContent,
    truncated: originalTruncated || modifiedTruncated,
  };
}

/**
 * Read `git show HEAD:<relPath>` capped at `MAX_DIFF_BYTES`. The
 * second tuple member is `true` when the cap was hit.
 *
 * Capping post-execFile is safe because Node's `execFile` enforces
 * `maxBuffer` (default 1 MiB). We override to `MAX_DIFF_BYTES + 1`
 * to differentiate "fit in cap" vs "exceeded cap" without paying
 * the full file size when a 100 MiB file is requested.
 */
async function readHeadVersion(
  binary: string,
  repoRoot: string,
  relative: string
): Promise<[string, boolean]> {
  try {
    const { stdout } = await runGit(
      binary,
      ['show', '--no-ext-diff', '--no-textconv', `HEAD:${relative}`],
      {
        cwd: repoRoot,
        maxBuffer: MAX_DIFF_BYTES + 1,
      }
    );
    if (typeof stdout !== 'string') return ['', false];
    // Binary: the renderer shows a placeholder instead of decoded bytes.
    if (stdout.includes('\0')) return ['', true];
    if (stdout.length > MAX_DIFF_BYTES) {
      return [stdout.slice(0, MAX_DIFF_BYTES), true];
    }
    return [stdout, false];
  } catch (err) {
    // `git show` exits non-zero when the path is not in HEAD
    // (untracked) or the `maxBuffer` triggered (binary / huge file).
    // On maxBuffer, Node attaches the partial stdout to the error;
    // keep that capped prefix instead of rendering an empty left side.
    const message = err instanceof Error ? err.message : '';
    const hitBuffer = /maxBuffer/i.test(message);
    if (!hitBuffer || !err || typeof err !== 'object') {
      return ['', hitBuffer];
    }
    const partial = (err as { stdout?: unknown }).stdout;
    if (Buffer.isBuffer(partial) && partial.includes(0)) return ['', true];
    const text =
      typeof partial === 'string'
        ? partial
        : Buffer.isBuffer(partial)
          ? partial.toString('utf-8')
          : '';
    if (text.includes('\0')) return ['', true];
    return [text.slice(0, MAX_DIFF_BYTES), true];
  }
}

/**
 * Read the working-tree (disk) version capped at `MAX_DIFF_BYTES`.
 * Returns `['', false]` when the file does not exist (deleted) or
 * fails to read.
 */
async function readWorkingTreeVersion(
  repoRoot: string,
  relative: string
): Promise<[string, boolean]> {
  const absolute = path.join(repoRoot, relative);
  try {
    // A symlinked parent directory must not lead the read outside the repo.
    const [realRoot, realParent] = await Promise.all([
      fsAsync.realpath(repoRoot),
      fsAsync.realpath(path.dirname(absolute)),
    ]);
    const parentRelative = path.relative(realRoot, realParent);
    if (
      parentRelative === '..' ||
      parentRelative.startsWith(`..${path.sep}`) ||
      path.isAbsolute(parentRelative)
    ) {
      return ['', false];
    }
    const stat = await fsAsync.lstat(absolute);
    if (stat.isSymbolicLink()) {
      const target = await fsAsync.readlink(absolute);
      return [
        target.slice(0, MAX_DIFF_BYTES),
        target.length > MAX_DIFF_BYTES,
      ];
    }
    if (!stat.isFile()) return ['', false];
    const buf = await readPrefix(absolute, MAX_DIFF_BYTES + 1);
    if (buf.includes(0)) return ['', true];
    if (buf.length > MAX_DIFF_BYTES) {
      return [buf.subarray(0, MAX_DIFF_BYTES).toString('utf-8'), true];
    }
    return [buf.toString('utf-8'), false];
  } catch {
    return ['', false];
  }
}

/** Read at most `limit` bytes, refusing to follow a leaf symlink swapped in after `lstat`. */
async function readPrefix(absolute: string, limit: number): Promise<Buffer> {
  const noFollow = fsConstants.O_NOFOLLOW ?? 0;
  const handle = await fsAsync.open(absolute, fsConstants.O_RDONLY | noFollow);
  try {
    const buffer = Buffer.alloc(limit);
    let filled = 0;
    while (filled < limit) {
      const { bytesRead } = await handle.read(buffer, filled, limit - filled, filled);
      if (bytesRead === 0) break;
      filled += bytesRead;
    }
    return buffer.subarray(0, filled);
  } finally {
    await handle.close();
  }
}

/**
 * Test seam — reset cached binary so unit tests can re-probe with a
 * fresh mock without leaking state across cases.
 *
 * NOT exported by the IPC module; main consumers should not call
 * this. Visibility is `export` (rather than internal-only) so the
 * vitest cases can import it without going through a side-channel.
 */
export function resetGitProbeCacheForTests(): void {
  cachedBinary = null;
  forwardedUserConfig = [];
  probeInFlight = null;
  filterOverrideCache.clear();
  repoDirsCache.clear();
}

// ---------------------------------------------------------------------------
// `.git/HEAD` watcher + `Reveal in Source Control` action.
// ---------------------------------------------------------------------------

/**
 * Debounce window for the HEAD watcher. Git often touches multiple
 * files during a `checkout` (HEAD, ORIG_HEAD, packed-refs, index);
 * we coalesce rapid watch events into a single resolve. 300 ms is
 * short enough that a sibling-terminal checkout surfaces within one
 * human reaction cycle and long enough to absorb the burst.
 */
const HEAD_WATCH_DEBOUNCE_MS = 300;

/**
 * Restart backoff schedule (ms) for the HEAD watcher. When the
 * filesystem watcher throws (parent dir does not exist, EPERM,
 * permission change), we retry on this schedule and surface a
 * `give-up` payload to the renderer after the last attempt. Chosen
 * so a transient race (e.g. user runs `git init` after opening the
 * folder) resolves on the second attempt; a permanent problem (no
 * `.git` because the project genuinely isn't a repo any more) bows
 * out within ~14 s rather than hot-looping.
 */
const HEAD_WATCH_RESTART_BACKOFF_MS = [1_000, 3_000, 10_000] as const;
const HEAD_WATCH_MAX_RETRIES = HEAD_WATCH_RESTART_BACKOFF_MS.length;

/**
 * Disposable handle returned by `watchRepoHead`. Calling `dispose()`
 * is idempotent — repeat calls are safe.
 */
export interface GitHeadWatcher {
  dispose: () => void;
}

interface HeadWatchCallbacks {
  onChange: (payload: GitHeadChangePayload) => void;
  onDiagnostic?: (diagnostic: GitHeadWatcherDiagnostic) => void;
  onIndexChange?: (payload: GitIndexChangePayload) => void;
}

/**
 * Resolve the real `.git/HEAD` path for `repoRoot`. Handles the
 * three forms `.git` can take:
 *
 *   1. A real directory at `<repoRoot>/.git` — HEAD is at `.git/HEAD`.
 *   2. A regular file at `<repoRoot>/.git` containing
 *      `gitdir: <abs or rel path to worktree dir>` — used by linked
 *      worktrees. We follow the pointer and HEAD lives at
 *      `<gitdir>/HEAD`. A relative `gitdir:` is resolved against
 *      `repoRoot` (older git versions emit relative paths).
 *   3. Neither exists — the folder is not a repo. Returns `null`.
 *
 * The returned path is always absolute.
 */
export async function resolveRepoHeadPath(
  repoRoot: string
): Promise<string | null> {
  if (typeof repoRoot !== 'string' || repoRoot.length === 0) return null;
  let absoluteRoot: string;
  try {
    absoluteRoot = path.resolve(repoRoot);
  } catch {
    return null;
  }
  const dotGit = path.join(absoluteRoot, '.git');
  let stat: import('node:fs').Stats;
  try {
    stat = await fsAsync.stat(dotGit);
  } catch {
    return null;
  }
  if (stat.isDirectory()) {
    return path.join(dotGit, 'HEAD');
  }
  if (!stat.isFile()) return null;
  let contents: string;
  try {
    contents = await fsAsync.readFile(dotGit, 'utf-8');
  } catch {
    return null;
  }
  const match = /^gitdir:\s*(.+?)\s*$/m.exec(contents);
  if (!match) return null;
  const pointer = match[1] ?? '';
  if (pointer.length === 0) return null;
  const resolvedDir = path.isAbsolute(pointer)
    ? pointer
    : path.resolve(absoluteRoot, pointer);
  return path.join(resolvedDir, 'HEAD');
}

/**
 * Re-resolve `{ branch, commit }` for a repo root. Reuses the
 * existing `resolveBranch` helper for the branch piece and adds a
 * single rev-parse spawn for the commit hash. Returns `null` when
 * the binary is missing — the caller treats that as "give up this
 * round, try next watch event."
 */
async function resolveHeadSummary(
  repoRoot: string
): Promise<{ branch?: string; commit?: string } | null> {
  const binary = await getGitBinary();
  if (!binary) return null;
  const branch = await resolveBranch(binary, repoRoot);
  let commit: string | undefined;
  // Watch refreshes use the same trust boundary as foreground queries.
  try {
    const { stdout } = await runGit(binary, ['rev-parse', 'HEAD'], {
      cwd: repoRoot,
    });
    const trimmed = stdout.trim();
    if (trimmed.length > 0 && trimmed !== 'HEAD') commit = trimmed;
  } catch {
    // Detached HEAD or transient — keep commit undefined.
  }
  return {
    ...(branch ? { branch } : {}),
    ...(commit ? { commit } : {}),
  };
}

/**
 * Watch `.git/HEAD` and emit `{ branch, commit, branchChanged }` on
 * each settled change. The watcher follows linked-worktree pointer
 * files so a checkout inside the worktree also surfaces.
 *
 * Lifecycle:
 *
 *   1. Resolve the real HEAD path. On failure → return a disposable
 *      that surfaces a `resolve-error` diagnostic and sits idle.
 *   2. Watch the PARENT directory of HEAD (file-level `fs.watch` is
 *      unreliable on macOS when git atomic-rewrites HEAD via rename;
 *      the parent-dir + basename filter is the documented Node
 *      workaround).
 *   3. On each watch event whose filename is `HEAD` (or whose
 *      filename is absent — some platforms drop it under load),
 *      debounce `HEAD_WATCH_DEBOUNCE_MS`. After the debounce, resolve
 *      the fresh summary and emit `onChange`.
 *   4. If the watcher itself throws (parent dir vanished — e.g.
 *      `rm -rf .git`), retry on the exponential backoff schedule.
 *      After `HEAD_WATCH_MAX_RETRIES` failures we surface a
 *      `give-up` diagnostic and park.
 *
 * The returned `dispose()` clears the debounce, the backoff timer,
 * and stops the watcher. Idempotent.
 */
export async function watchRepoHead(
  repoRoot: string,
  callbacks: HeadWatchCallbacks
): Promise<GitHeadWatcher> {
  const headPath = await resolveRepoHeadPath(repoRoot);
  let cancelled = false;
  let debounceTimer: NodeJS.Timeout | null = null;
  let indexTimer: NodeJS.Timeout | null = null;
  let retryTimer: NodeJS.Timeout | null = null;
  let watcher: import('node:fs').FSWatcher | null = null;
  let retryCount = 0;
  let lastBranch: string | undefined;
  let initialised = false;

  const surfaceDiagnostic = (
    reason: GitHeadWatcherDiagnostic['reason']
  ): void => {
    try {
      callbacks.onDiagnostic?.({ repoRoot, reason });
    } catch {
      // Diagnostic delivery is best effort, including from recovery handlers.
      // A failing observer must not turn a handled error into a rejection.
    }
  };

  const clearTimers = (): void => {
    if (debounceTimer) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    if (indexTimer) {
      clearTimeout(indexTimer);
      indexTimer = null;
    }
    if (retryTimer) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
  };

  const dispose = (): void => {
    if (cancelled) return;
    cancelled = true;
    clearTimers();
    if (watcher) {
      try {
        watcher.close();
      } catch {
        /* watcher already closed */
      }
      watcher = null;
    }
  };

  if (!headPath) {
    surfaceDiagnostic('resolve-error');
    return { dispose };
  }

  const headDir = path.dirname(headPath);
  // Git reports its directory with symlinks resolved.
  const headDirs = [headDir, await realpathOrResolved(headDir)];
  const headBasename = path.basename(headPath);

  // Called fire-and-forget from the debounce timer and from startWatcher, so
  // it must never reject: an exception here would be an unhandled rejection
  // in the main process, fired on every HEAD change. `onChange` is supplied
  // by the IPC layer and can throw once the subscribing webContents is gone;
  // that is a diagnostic for this subscription, not a crash for the app.
  const resolveAndEmit = async (): Promise<void> => {
    if (cancelled) return;
    try {
      const summary = await resolveHeadSummary(repoRoot);
      if (cancelled || !summary) return;
      const branchChanged = initialised ? summary.branch !== lastBranch : false;
      lastBranch = summary.branch;
      initialised = true;
      callbacks.onChange({
        repoRoot,
        branchChanged,
        branch: summary.branch ?? null,
        ...(summary.commit ? { commit: summary.commit } : {}),
      });
    } catch {
      if (!cancelled) surfaceDiagnostic('resolve-error');
    }
  };

  const scheduleResolve = (): void => {
    if (cancelled) return;
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      void resolveAndEmit();
    }, HEAD_WATCH_DEBOUNCE_MS);
  };

  const scheduleIndexChange = (): void => {
    if (cancelled || !callbacks.onIndexChange) return;
    if (indexTimer) clearTimeout(indexTimer);
    indexTimer = setTimeout(() => {
      indexTimer = null;
      if (cancelled) return;
      try {
        callbacks.onIndexChange?.({ repoRoot });
      } catch {
        // The subscribing webContents can be gone; the next event retries.
      }
    }, HEAD_WATCH_DEBOUNCE_MS);
  };

  const scheduleRestart = (): void => {
    if (cancelled) return;
    if (retryCount >= HEAD_WATCH_MAX_RETRIES) {
      surfaceDiagnostic('give-up');
      return;
    }
    const delay = HEAD_WATCH_RESTART_BACKOFF_MS[retryCount] ?? 10_000;
    retryCount += 1;
    if (retryTimer) clearTimeout(retryTimer);
    retryTimer = setTimeout(() => {
      retryTimer = null;
      startWatcher();
    }, delay);
  };

  const startWatcher = (): void => {
    if (cancelled) return;
    try {
      // Top-level `fsWatch` import lets the test harness mock the
      // module via `vi.mock('node:fs', …)` like every other main
      // module that wraps node:fs primitives — the reviewer pass
      // pointed out the previous lazy-require pattern was both
      // non-idiomatic and untestable against the actual watch path.
      watcher = fsWatch(headDir, (_eventType, filename) => {
        // Some platforms drop the filename in the callback under
        // load — when absent, schedule the resolve
        // unconditionally and let the diff vs `lastBranch` decide
        // whether to fire. When present, only fire for `HEAD` to
        // avoid double-firing on sibling-file noise (`ORIG_HEAD`,
        // `FETCH_HEAD`, `packed-refs`).
        if (filename && filename !== headBasename) {
          if (filename === 'config' || filename === 'config.worktree') forgetFilterOverrides(headDirs);
          // The project folder's own watcher misses the index when the project is a repo subfolder.
          if (filename === 'index') scheduleIndexChange();
          return;
        }
        forgetFilterOverrides(headDirs);
        if (!filename) scheduleIndexChange();
        scheduleResolve();
      });
      watcher.on('error', () => {
        if (cancelled) return;
        try {
          watcher?.close();
        } catch {
          /* ignored */
        }
        watcher = null;
        scheduleRestart();
      });
      // Reset the retry counter on a successful start — a previously
      // recovered watcher gets a fresh quota when it next fails.
      retryCount = 0;
    } catch {
      scheduleRestart();
      return;
    }
    // Emit an initial summary so the renderer's branch indicator
    // refreshes immediately on subscription (covers the case where
    // the project was reopened mid-checkout). No `branchChanged`
    // event fires for the first emit — `initialised` is false until
    // the first resolveAndEmit completes.
    void resolveAndEmit();
  };

  startWatcher();
  return { dispose };
}

/**
 * Reveal the repo root in the OS file manager. Returns `true` when
 * the shell handled the open, `false` when it refused (path
 * disappeared between context-menu open and click, or the OS
 * rejected the request).
 *
 * Uses `shell.openPath` (same primitive `fs:reveal-in-finder` uses)
 * rather than probing for an installed Source Control GUI client.
 * Cross-platform SC-client detection is brittle (different bundle
 * ids on Linux / Windows, fingerprinting risk per anti-feature
 * §A-008) — opening the working tree in Finder / Explorer is the
 * generic action a developer expects.
 */
export async function revealRepo(repoRoot: string): Promise<boolean> {
  if (typeof repoRoot !== 'string' || repoRoot.length === 0) return false;
  let absoluteRoot: string;
  try {
    absoluteRoot = path.resolve(repoRoot);
  } catch {
    return false;
  }
  // Defense in depth — make sure the path still exists. The diff path's
  // `validateGitRepoRoot` re-runs `git rev-parse --show-toplevel` on
  // every diff call; reveal is a cheaper action so we settle for an
  // `fs.stat` existence probe.
  try {
    const stat = await fsAsync.stat(absoluteRoot);
    if (!stat.isDirectory()) return false;
  } catch {
    return false;
  }
  try {
    const error = await shell.openPath(absoluteRoot);
    // `openPath` returns an empty string on success and an OS-level
    // error string on failure.
    return typeof error === 'string' && error.length === 0;
  } catch {
    return false;
  }
}
