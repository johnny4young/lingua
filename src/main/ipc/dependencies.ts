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

import { lstat, stat } from 'node:fs/promises';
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
  listNpmWorkspaceMembers,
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

/** A link must land in `dir`, the folder that holds it, or in the approved scope. */
async function landsInside(target: string, dir: string): Promise<boolean> {
  const [realTarget, realDir] = await Promise.all([
    realPathOrAncestor(target),
    realPathOrAncestor(dir),
  ]);
  if (realTarget === null || realDir === null) return false;
  return isPathWithinProject(realTarget, realDir) || pathInsideApprovedScope(realTarget);
}

/** A missing entry is safe. */
async function isEntryContained(entryPath: string): Promise<boolean> {
  try {
    await lstat(entryPath);
  } catch (err) {
    return (err as NodeJS.ErrnoException | null)?.code === 'ENOENT';
  }
  if (await isBlockedAfterSymlinks(entryPath)) return false;
  return landsInside(entryPath, path.dirname(entryPath));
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

/** Why an install in `cwd` could write outside the approved scope, or null when it cannot. */
async function findInstallBlock(
  tool: InstallTool,
  cwd: string
): Promise<DependencyInstallBlock | null> {
  const realCwd = await realPathOrAncestor(cwd);
  if (realCwd === null) return 'outside-link';
  let foundRoot: string | null = null;
  if (tool === 'npm') foundRoot = await findNpmWorkspaceRoot(realCwd);
  if (tool === 'rust') foundRoot = await findCargoWorkspaceRoot(cwd);
  const realRoot = foundRoot === null ? realCwd : await realPathOrAncestor(foundRoot);
  if (realRoot === null) return 'outside-link';
  const root = realRoot === realCwd ? cwd : withoutTempFirmlink(realRoot);
  if (root !== cwd && !(await pathInsideApprovedScope(realRoot))) return 'unopened-folder';

  const written = [...new Set([cwd, root])].flatMap((dir) =>
    INSTALL_FILES[tool].map((file) => path.join(dir, file))
  );
  if (tool === 'npm') {
    for (const member of await listNpmWorkspaceMembers(root)) {
      if (!(await landsInside(member, root))) return 'outside-link';
      written.push(path.join(member, 'node_modules'));
    }
  }
  for (const entry of written) {
    if (!(await isEntryContained(entry))) return 'outside-link';
  }
  return null;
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
      if (cwd === null || installBlockedBy !== null) {
        return {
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
