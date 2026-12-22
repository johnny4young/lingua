/**
 * IPC handlers for JS / TS dependency
 * resolution and installation.
 *
 * Channels:
 *   - `dependencies:js:resolve` — read-only batch resolver. Returns
 *     one status per name from the active tab's resolved cwd.
 *
 * Channels:
 *   - `dependencies:js:install` — `npm install` batch via
 *     `child_process.spawn` with `shell: false`. Streams log lines
 *     back to the renderer via `webContents.send('dependencies:js:install:log', …)`
 *     keyed by `runId`. Returns one final status per requested
 *     specifier plus the whole-batch outcome enum.
 *   - `dependencies:js:install:cancel` — SIGTERM → SIGKILL by
 *     `runId`.
 */

import { lstat, readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { typedHandle } from './typedHandle';
import {
  cancelJsDependencyInstall,
  installJsDependencyBatch,
  resolveJsDependencyBatch,
  type DependencyInstallLogStream,
  type DependencyInstallResult,
  type DependencyResolveResult,
} from '../dependencies';
import {
  findCargoWorkspaceRoot,
  findNpmWorkspaceRoot,
  listNpmWorkspaceFolders,
} from '../installWorkspaceRoot';
import { installNativeDependencies, type NativeInstallResult } from '../nativeDependencyInstall';
import { resolveNodeCwd } from '../node-runner';
import { realParentPath, realPathOrAncestor } from '../realPathOrAncestor';
import {
  clearScratchpadPackagesCache,
  installScratchpadPackages,
  listScratchpadPackages,
  removeScratchpadPackage,
} from '../scratchpadPackages';
import type { NativePackageLanguage } from '../../shared/dependencies/nativeDependencies';
import type { DependencyInstallBlock } from '../../shared/dependencies/types';
import { hasApprovedRoot, pathInsideApprovedScope } from './fs/fsApprovals';
import { isPathBlocked, isPathWithinProject } from './permissions';

const NATIVE_INSTALL_LANGUAGES: ReadonlySet<string> = new Set(['go', 'rust', 'ruby']);
type InstallTool = 'npm' | NativePackageLanguage;

// Files an install writes in place, following a link if one is there.
const INSTALL_FILES: Record<InstallTool, readonly string[]> = {
  npm: [
    'package.json',
    'package-lock.json',
    'npm-shrinkwrap.json',
    'yarn.lock',
    'node_modules',
    'node_modules/.package-lock.json',
  ],
  go: ['go.mod', 'go.sum'],
  rust: ['Cargo.toml', 'Cargo.lock'],
  ruby: ['Gemfile', 'Gemfile.lock'],
};

export const INSTALL_LOG_CHANNEL = 'dependencies:js:install:log';

// macOS firmlinks these temp roots into the denylisted /private.
const MACOS_TEMP_ROOTS = ['/var/folders', '/tmp'];

function withoutTempFirmlink(realPath: string): string {
  const viaFirmlink =
    process.platform === 'darwin' &&
    MACOS_TEMP_ROOTS.some((root) => isPathWithinProject(realPath, `/private${root}`));
  return viaFirmlink ? realPath.slice('/private'.length) : realPath;
}

async function isBlockedAfterSymlinks(lexicalPath: string): Promise<boolean> {
  if (isPathBlocked(lexicalPath, 'read')) return true;
  const resolved = await Promise.all([
    realParentPath(lexicalPath),
    realPathOrAncestor(lexicalPath),
  ]);
  return resolved.some(
    (real) => real === null || isPathBlocked(withoutTempFirmlink(real), 'read')
  );
}

/** A missing entry is safe; a link must land in its own folder or the approved scope. */
async function isEntryContained(entryPath: string): Promise<boolean> {
  try {
    await lstat(entryPath);
  } catch (err) {
    return (err as NodeJS.ErrnoException | null)?.code === 'ENOENT';
  }
  if (await isBlockedAfterSymlinks(entryPath)) return false;
  const [realEntry, realDir] = await Promise.all([
    realPathOrAncestor(entryPath),
    realPathOrAncestor(path.dirname(entryPath)),
  ]);
  if (realEntry === null || realDir === null) return false;
  return isPathWithinProject(realEntry, realDir) || pathInsideApprovedScope(realEntry);
}

async function isExistingDirectory(filePath: string): Promise<boolean> {
  try {
    return (await stat(filePath)).isDirectory();
  } catch (err) {
    return (err as NodeJS.ErrnoException | null)?.code !== 'ENOENT';
  }
}

async function isApprovedFileTarget(filePath: string): Promise<boolean> {
  if (!path.isAbsolute(filePath)) return false;
  if (await hasApprovedRoot(filePath)) return false;
  if (await isBlockedAfterSymlinks(filePath)) return false;
  if (!(await pathInsideApprovedScope(filePath))) return false;
  // Also verify the symlink target itself stays inside the approved scope.
  const realTarget = await realPathOrAncestor(filePath);
  if (realTarget === null || !(await pathInsideApprovedScope(realTarget))) return false;
  return !(await isExistingDirectory(filePath));
}

/** The folder whose lockfile an install in `cwd` updates, or null when it cannot be resolved. */
async function findInstallRoot(tool: InstallTool, cwd: string): Promise<string | null> {
  const realCwd = await realPathOrAncestor(cwd);
  if (realCwd === null) return null;
  let foundRoot: string | null = null;
  if (tool === 'npm') foundRoot = await findNpmWorkspaceRoot(realCwd);
  if (tool === 'rust') foundRoot = await findCargoWorkspaceRoot(cwd);
  const realRoot = foundRoot === null ? realCwd : await realPathOrAncestor(foundRoot);
  if (realRoot === null) return null;
  return realRoot === realCwd ? cwd : withoutTempFirmlink(realRoot);
}

/** Why an install in `cwd` could write outside the approved scope, or null when it cannot. */
async function findInstallBlock(
  tool: InstallTool,
  cwd: string
): Promise<DependencyInstallBlock | null> {
  const root = await findInstallRoot(tool, cwd);
  if (root === null) return 'outside-link';
  if (root !== cwd && !(await pathInsideApprovedScope(root))) return 'unopened-folder';
  for (const dir of new Set([cwd, root])) {
    for (const file of INSTALL_FILES[tool]) {
      if (!(await isEntryContained(path.join(dir, file)))) return 'outside-link';
    }
  }
  return null;
}

/**
 * npm adds `node_modules` to workspace members and finds members through linked
 * folders, so any link below `folder` that leaves the scope counts. Never walks
 * outside the scope.
 */
async function hasOutsideLink(folder: string, seen = new Set<string>()): Promise<boolean> {
  const entries = await readdir(folder, { withFileTypes: true }).catch(() => []);
  const isPackage = entries.some((entry) => entry.name === 'package.json');
  for (const entry of entries) {
    const entryPath = path.join(folder, entry.name);
    if (entry.name === '.git') continue;
    if (entry.name === 'node_modules') {
      if (isPackage && !(await isEntryContained(entryPath))) return true;
      continue;
    }
    if (entry.isSymbolicLink()) {
      if (!(await isExistingDirectory(entryPath))) continue;
      if (!(await isEntryContained(entryPath))) return true;
      const target = (await realPathOrAncestor(entryPath)) ?? entryPath;
      if (seen.has(target)) continue;
      seen.add(target);
    } else if (!entry.isDirectory()) {
      continue;
    }
    if (await hasOutsideLink(entryPath, seen)) return true;
  }
  return false;
}

/** Walks the workspace folders, so it runs before an install and not on every resolve. */
async function hasOutsideNpmMember(cwd: string): Promise<boolean> {
  const root = await findInstallRoot('npm', cwd);
  if (root === null) return true;
  for (const folder of await listNpmWorkspaceFolders(root)) {
    if (!(await isEntryContained(folder)) || (await hasOutsideLink(folder))) return true;
  }
  return false;
}

/** For a file `isApprovedFileTarget` refused: a link, or a folder that was never opened. */
async function refusedFileBlock(filePath: string): Promise<DependencyInstallBlock> {
  return (await pathInsideApprovedScope(filePath)) ? 'outside-link' : 'unopened-folder';
}

/** `cwd` is null when the project must not even be read. */
async function resolveApprovedJsCwd(
  filePath: string
): Promise<{ cwd: string | null; installBlockedBy: DependencyInstallBlock | null }> {
  if (!(await isApprovedFileTarget(filePath))) {
    return { cwd: null, installBlockedBy: await refusedFileBlock(filePath) };
  }
  const fileDir = path.resolve(path.dirname(filePath));
  const refusedDirs: string[] = [];
  const cwd = await resolveNodeCwd(filePath, {
    canInspectEntry: async (entryPath) => {
      const contained = await isEntryContained(entryPath);
      if (!contained) refusedDirs.push(path.dirname(entryPath));
      return contained;
    },
  });
  const [realCwd, realFileDir] = await Promise.all([
    realPathOrAncestor(cwd),
    realPathOrAncestor(fileDir),
  ]);
  if (
    realCwd === null ||
    realFileDir === null ||
    // A link that loops back in can put an unrelated folder between the two.
    !isPathWithinProject(realFileDir, realCwd) ||
    (await isBlockedAfterSymlinks(cwd)) ||
    // A refused entry further up did not affect the choice of `cwd`.
    refusedDirs.some((dir) => isPathWithinProject(dir, cwd))
  ) {
    return { cwd: null, installBlockedBy: 'outside-link' };
  }
  // Reading may climb above the approved folder or file; installing may not.
  const canWrite = cwd === fileDir || (await pathInsideApprovedScope(realCwd));
  return {
    cwd,
    installBlockedBy: canWrite ? await findInstallBlock('npm', cwd) : 'unopened-folder',
  };
}

export function registerDependencyHandlers(): void {
  typedHandle(
    'dependencies:js:resolve',
    async (
      _event,
      rawSpecifiers: unknown,
      rawFilePath: unknown
    ): Promise<DependencyResolveResult> => {
      const specifiers = Array.isArray(rawSpecifiers) ? rawSpecifiers : [];
      if (rawFilePath === undefined || rawFilePath === null) {
        return resolveJsDependencyBatch(specifiers, undefined);
      }
      const { cwd, installBlockedBy } = await resolveApprovedJsCwd(
        typeof rawFilePath === 'string' ? rawFilePath : ''
      );
      if (cwd === null) {
        return { statuses: {}, cwd: null, hasPackageJson: null, installBlockedBy };
      }
      const resolved = await resolveJsDependencyBatch(specifiers, rawFilePath as string, { cwd });
      return { ...resolved, installBlockedBy };
    }
  );

  typedHandle(
    'dependencies:js:install',
    async (
      event,
      rawRunId: unknown,
      rawSpecifiers: unknown,
      rawFilePath: unknown
    ): Promise<DependencyInstallResult> => {
      const runId = typeof rawRunId === 'string' ? rawRunId : '';
      const specifiers = Array.isArray(rawSpecifiers)
        ? rawSpecifiers.filter(
            (entry): entry is string => typeof entry === 'string'
          )
        : [];
      const filePath = typeof rawFilePath === 'string' ? rawFilePath : '';
      if (!runId || specifiers.length === 0 || !filePath) {
        return {
          statuses: {},
          outcome: 'failed',
          failureReason: 'invalid-specifier',
          cwd: null,
          exitCode: -1,
        };
      }
      const { cwd, installBlockedBy } = await resolveApprovedJsCwd(filePath);
      if (cwd === null || installBlockedBy !== null || (await hasOutsideNpmMember(cwd))) {
        return {
          installBlockedBy: installBlockedBy ?? 'outside-link',
          statuses: Object.fromEntries(specifiers.map((name) => [name, 'failed' as const])),
          outcome: 'failed',
          failureReason: 'unknown',
          cwd: null,
          exitCode: -1,
        };
      }
      const sender = event.sender;
      return installJsDependencyBatch({
        runId,
        filePath,
        cwd,
        specifiers,
        onLog: (stream: DependencyInstallLogStream, chunk: string) => {
          if (sender.isDestroyed()) return;
          try {
            sender.send(INSTALL_LOG_CHANNEL, { runId, stream, chunk });
          } catch {
            // A frame can disappear before WebContents emits destroyed.
          }
        },
      });
    }
  );

  typedHandle(
    'dependencies:js:install:cancel',
    async (_event, rawRunId: unknown): Promise<{ cancelled: boolean }> => {
      if (typeof rawRunId !== 'string' || rawRunId.length === 0) {
        return { cancelled: false };
      }
      return { cancelled: cancelJsDependencyInstall(rawRunId) };
    }
  );

  // Go / Rust / Ruby install (go get / cargo add / bundle add). The
  // cwd is the directory of the active tab's saved file; main derives it
  // and `installNativeDependencies` refuses without the project manifest.
  typedHandle(
    'dependencies:native:install',
    async (
      _event,
      rawLanguage: unknown,
      rawSpecifiers: unknown,
      rawFilePath: unknown
    ): Promise<NativeInstallResult> => {
      const language = rawLanguage as NativePackageLanguage;
      if (typeof rawLanguage !== 'string' || !NATIVE_INSTALL_LANGUAGES.has(rawLanguage)) {
        return { status: 'invalid-specifiers', stdout: '', stderr: '', exitCode: -1, error: 'Unsupported language.' };
      }
      const specifiers = Array.isArray(rawSpecifiers)
        ? rawSpecifiers.filter((s): s is string => typeof s === 'string')
        : [];
      const filePath = typeof rawFilePath === 'string' ? rawFilePath : '';
      if (!filePath) {
        return {
          status: 'missing-manifest',
          stdout: '',
          stderr: '',
          exitCode: -1,
          error: 'Save the file inside a project before installing.',
        };
      }
      const cwd = path.resolve(path.dirname(filePath));
      const failed = { status: 'error', stdout: '', stderr: '', exitCode: -1 } as const;
      try {
        const installBlockedBy = (await isApprovedFileTarget(filePath))
          ? await findInstallBlock(language, cwd)
          : await refusedFileBlock(filePath);
        if (installBlockedBy !== null) return { ...failed, installBlockedBy };
      } catch (err) {
        return { ...failed, error: err instanceof Error ? err.message : String(err) };
      }
      return installNativeDependencies({
        language,
        specifiers,
        cwd,
      });
    }
  );

  typedHandle('dependencies:scratchpad:list', async () => listScratchpadPackages());

  typedHandle('dependencies:scratchpad:install', async (_event, rawSpecifiers: unknown) => {
    const specifiers = Array.isArray(rawSpecifiers) ? rawSpecifiers : [];
    return installScratchpadPackages(specifiers);
  });

  typedHandle('dependencies:scratchpad:remove', async (_event, rawName: unknown) =>
    removeScratchpadPackage(rawName)
  );

  typedHandle('dependencies:scratchpad:clear', async () => clearScratchpadPackagesCache());
}
