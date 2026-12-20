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
import { installNativeDependencies } from '../nativeDependencyInstall';
import { resolveNodeBinaryForNpm } from '../runners/nodeToolchain';
import {
  NODE_TOOLCHAIN_KEYS,
  buildNativeRunnerEnv,
  combinedAllowlist,
} from '../runners/nativeEnv';
import {
  clearScratchpadPackagesCache,
  installScratchpadPackages,
  listScratchpadPackages,
  removeScratchpadPackage,
} from '../scratchpadPackages';
import type { NativePackageLanguage } from '../../shared/dependencies/nativeDependencies';
import { isPathBlocked } from './permissions';

const NATIVE_INSTALL_LANGUAGES: ReadonlySet<string> = new Set(['go', 'rust', 'ruby']);

export const INSTALL_LOG_CHANNEL = 'dependencies:js:install:log';

export function registerDependencyHandlers(): void {
  typedHandle(
    'dependencies:js:resolve',
    async (
      _event,
      rawSpecifiers: unknown,
      rawFilePath: unknown
    ): Promise<DependencyResolveResult> => {
      const specifiers = Array.isArray(rawSpecifiers) ? rawSpecifiers : [];
      const filePath =
        typeof rawFilePath === 'string' ? rawFilePath : undefined;
      if (filePath && (!path.isAbsolute(filePath) || isPathBlocked(filePath, 'read'))) {
        return { statuses: {}, cwd: null, hasPackageJson: null };
      }
      return resolveJsDependencyBatch(specifiers, filePath);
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
      // Same defense in depth as the native install: never run npm under a denylisted path.
      if (isPathBlocked(filePath, 'read')) {
        return { statuses: {}, outcome: 'failed', failureReason: 'unknown', cwd: null, exitCode: -1 };
      }
      const sender = event.sender;
      const runnerEnv = buildNativeRunnerEnv(
        combinedAllowlist(NODE_TOOLCHAIN_KEYS),
        undefined
      );
      const nodeBinary = await resolveNodeBinaryForNpm({
        env: runnerEnv,
        hostEnv: process.env,
      });
      return installJsDependencyBatch({
        runId,
        filePath,
        specifiers,
        ...(nodeBinary ? { nodeBinary } : {}),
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
      // Defense in depth: never operate under a denylisted path even though
      // the cwd comes from the user's own saved tab.
      if (isPathBlocked(filePath, 'read')) {
        return { status: 'error', stdout: '', stderr: '', exitCode: -1, error: 'Path not permitted.' };
      }
      return installNativeDependencies({
        language,
        specifiers,
        cwd: path.dirname(filePath),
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
