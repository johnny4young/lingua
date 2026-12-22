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

// macOS firmlinks these temp roots into the denylisted /private.
const MACOS_TEMP_ROOTS = ['/var/folders', '/tmp'];

function isResolvedPathBlocked(lexicalPath: string, resolvedPath: string): boolean {
  const viaTempFirmlink =
    process.platform === 'darwin' &&
    MACOS_TEMP_ROOTS.some(
      (root) =>
        isPathWithinProject(lexicalPath, root) &&
        isPathWithinProject(resolvedPath, `/private${root}`)
    );
  return isPathBlocked(
    viaTempFirmlink ? resolvedPath.slice('/private'.length) : resolvedPath,
    'read'
  );
}

async function isBlockedAfterSymlinks(lexicalPath: string): Promise<boolean> {
  if (isPathBlocked(lexicalPath, 'read')) return true;
  const resolved = await Promise.all([
    realParentPath(lexicalPath),
    realPathOrAncestor(lexicalPath),
  ]);
  return resolved.some((real) => real === null || isResolvedPathBlocked(lexicalPath, real));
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

async function resolveApprovedJsCwd(
  filePath: string
): Promise<{ cwd: string; installAllowed: boolean } | null> {
  if (!(await isApprovedFileTarget(filePath))) return null;
  let refusedEntry = false;
  const cwd = await resolveNodeCwd(filePath, {
    canInspectEntry: async (entryPath) => {
      const contained = await isEntryContained(entryPath);
      if (!contained) refusedEntry = true;
      return contained;
    },
  });
  if (refusedEntry || (await isBlockedAfterSymlinks(cwd))) return null;
  const realCwd = await realPathOrAncestor(cwd);
  if (realCwd === null) return null;
  // An approved standalone file may install next to itself.
  const installAllowed =
    cwd === path.resolve(path.dirname(filePath)) || (await pathInsideApprovedScope(realCwd));
  // Reading may climb to a hoisted workspace root above the approved folder.
  if (!installAllowed && !(await pathIntersectsApprovedScope(cwd))) return null;
  return { cwd, installAllowed };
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
      const validated = await resolveApprovedJsCwd(rawFilePath);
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
      const validated = await resolveApprovedJsCwd(filePath);
      if (
        !validated?.installAllowed ||
        !(await isEntryContained(path.join(validated.cwd, 'package-lock.json')))
      ) {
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
      const cwd = path.resolve(path.dirname(filePath));
      if (
        !(await isApprovedFileTarget(filePath)) ||
        !(await isEntryContained(path.join(cwd, MANIFEST_BY_LANGUAGE[language]))) ||
        !(await isEntryContained(path.join(cwd, LOCKFILES_BY_NATIVE_LANGUAGE[language])))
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
