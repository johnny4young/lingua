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
  MANIFEST_BY_LANGUAGE,
  installNativeDependencies,
  type NativeInstallResult,
} from '../nativeDependencyInstall';
import { resolveNodeCwd } from '../node-runner';
import { realParentPath, realPathOrAncestor } from '../realPathOrAncestor';
import {
  clearScratchpadPackagesCache,
  installScratchpadPackages,
  listScratchpadPackages,
  removeScratchpadPackage,
} from '../scratchpadPackages';
import type { NativePackageLanguage } from '../../shared/dependencies/nativeDependencies';
import {
  hasApprovedRoot,
  pathInsideApprovedScope,
  pathIntersectsApprovedScope,
} from './fs/fsApprovals';
import { isPathBlocked, isPathWithinProject } from './permissions';

const NATIVE_INSTALL_LANGUAGES: ReadonlySet<string> = new Set(['go', 'rust', 'ruby']);
const LOCKFILES_BY_NATIVE_LANGUAGE: Record<NativePackageLanguage, string> = {
  go: 'go.sum',
  rust: 'Cargo.lock',
  ruby: 'Gemfile.lock',
};

export const INSTALL_LOG_CHANNEL = 'dependencies:js:install:log';

function isWithinPrefix(candidate: string, prefix: string): boolean {
  return candidate === prefix || candidate.startsWith(`${prefix}/`);
}

// On macOS, /var/folders and /tmp firmlink into /private; strip /private only
// when the lexical path itself starts under that same temp root, then re-check.
function isResolvedPathBlocked(lexicalNormalized: string, resolvedPath: string): boolean {
  const resolvedNormalized = path.normalize(path.resolve(resolvedPath));
  if (process.platform === 'darwin') {
    const matchesVarFolders =
      isWithinPrefix(lexicalNormalized, '/var/folders') &&
      isWithinPrefix(resolvedNormalized, '/private/var/folders');
    const matchesTmp =
      isWithinPrefix(lexicalNormalized, '/tmp') &&
      isWithinPrefix(resolvedNormalized, '/private/tmp');
    if (matchesVarFolders || matchesTmp) {
      return isPathBlocked(resolvedNormalized.slice('/private'.length), 'read');
    }
  }
  return isPathBlocked(resolvedNormalized, 'read');
}

async function isBlockedAfterSymlinks(lexicalPath: string): Promise<boolean> {
  if (isPathBlocked(lexicalPath, 'read')) return true;
  const lexicalNormalized = path.normalize(path.resolve(lexicalPath));
  const [named, target] = await Promise.all([
    realParentPath(lexicalPath),
    realPathOrAncestor(lexicalPath),
  ]);
  if (named === null || target === null) return true;
  return (
    isResolvedPathBlocked(lexicalNormalized, named) ||
    isResolvedPathBlocked(lexicalNormalized, target)
  );
}

async function isExistingEntrySafeInCwd(
  candidatePath: string,
  realCwd: string
): Promise<boolean> {
  try {
    await lstat(candidatePath);
  } catch (err) {
    return (err as NodeJS.ErrnoException | null)?.code === 'ENOENT';
  }
  if (await isBlockedAfterSymlinks(candidatePath)) return false;
  const realEntry = await realPathOrAncestor(candidatePath);
  return realEntry !== null && isPathWithinProject(realEntry, realCwd);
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

async function validateApprovedJsCwd(
  filePath: string,
  mode: 'resolve' | 'install'
): Promise<{ cwd: string; installAllowed: boolean } | null> {
  if (!(await isApprovedFileTarget(filePath))) return null;
  let blockedDuringWalk = false;
  const cwd = await resolveNodeCwd(filePath, {
    canInspectEntry: async (entryPath, dir) => {
      try {
        await lstat(entryPath);
      } catch (err) {
        return (err as NodeJS.ErrnoException | null)?.code === 'ENOENT';
      }
      const realDir = await realPathOrAncestor(dir);
      if (realDir === null || !(await isExistingEntrySafeInCwd(entryPath, realDir))) {
        blockedDuringWalk = true;
        return false;
      }
      return true;
    },
  });
  if (blockedDuringWalk) return null;
  const fileDir = path.resolve(path.dirname(filePath));
  if (await isBlockedAfterSymlinks(cwd)) return null;
  const realCwd = await realPathOrAncestor(cwd);
  if (realCwd === null) return null;
  const inInstallScope = (await pathInsideApprovedScope(cwd)) || cwd === fileDir;
  if (mode === 'install') {
    if (!inInstallScope) return null;
  } else if (!inInstallScope && !(await pathIntersectsApprovedScope(cwd))) {
    return null;
  }
  if (!(await isExistingEntrySafeInCwd(path.join(cwd, 'node_modules'), realCwd))) return null;
  if (!(await isExistingEntrySafeInCwd(path.join(cwd, 'package.json'), realCwd))) return null;
  if (
    mode === 'install' &&
    !(await isExistingEntrySafeInCwd(path.join(cwd, 'package-lock.json'), realCwd))
  ) {
    return null;
  }
  return { cwd, installAllowed: inInstallScope };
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
      if (typeof rawFilePath !== 'string') {
        return { statuses: {}, cwd: null, hasPackageJson: null, installAllowed: false };
      }
      const validated = await validateApprovedJsCwd(rawFilePath, 'resolve');
      if (!validated) {
        return { statuses: {}, cwd: null, hasPackageJson: null, installAllowed: false };
      }
      const resolved = await resolveJsDependencyBatch(specifiers, rawFilePath, {
        cwd: validated.cwd,
      });
      return { ...resolved, installAllowed: validated.installAllowed };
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
      const validated = await validateApprovedJsCwd(filePath, 'install');
      if (!validated) {
        return { statuses: {}, outcome: 'failed', failureReason: 'unknown', cwd: null, exitCode: -1 };
      }
      const sender = event.sender;
      return installJsDependencyBatch({
        runId,
        filePath,
        cwd: validated.cwd,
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
      if (!(await isApprovedFileTarget(filePath))) {
        return { status: 'error', stdout: '', stderr: '', exitCode: -1, error: 'Path not permitted.' };
      }
      const cwd = path.resolve(path.dirname(filePath));
      if (await isBlockedAfterSymlinks(cwd)) {
        return { status: 'error', stdout: '', stderr: '', exitCode: -1, error: 'Path not permitted.' };
      }
      const realCwd = await realPathOrAncestor(cwd);
      if (
        realCwd === null ||
        !(await isExistingEntrySafeInCwd(path.join(cwd, MANIFEST_BY_LANGUAGE[language]), realCwd)) ||
        !(await isExistingEntrySafeInCwd(
          path.join(cwd, LOCKFILES_BY_NATIVE_LANGUAGE[language]),
          realCwd
        ))
      ) {
        return { status: 'error', stdout: '', stderr: '', exitCode: -1, error: 'Path not permitted.' };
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
