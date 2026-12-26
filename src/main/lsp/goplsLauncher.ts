import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { homedir } from 'node:os';
import { access } from 'node:fs/promises';
import path from 'node:path';
import { buildNativeRunnerEnv, combinedAllowlist, GO_TOOLCHAIN_KEYS } from '../runners/nativeEnv';
import type { JsonRpcNotification } from './lspProcess';
import { LspServerLauncher } from './lspLauncher';
import type { GoplsStatus } from '../../shared/lspLauncherTypes';
export type { GoplsStatus } from '../../shared/lspLauncherTypes';

const execFileAsync = promisify(execFile);

export interface GoplsLauncherOptions {
  workspaceRoot?: string;
  onNotification?: (notification: JsonRpcNotification) => void;
  onStatus?: (status: GoplsStatus) => void;
}

const GOPLS_BIN = process.platform === 'win32' ? 'gopls.exe' : 'gopls';

function defaultFallbackPaths(): string[] {
  const home = homedir();
  const gopathEnv = process.env.GOPATH;
  const candidates: string[] = [];
  if (gopathEnv && gopathEnv.length > 0) {
    const firstEntry = gopathEnv.split(path.delimiter)[0];
    if (firstEntry && firstEntry.length > 0) {
      candidates.push(path.join(firstEntry, 'bin', GOPLS_BIN));
    }
  }
  candidates.push(path.join(home, 'go', 'bin', GOPLS_BIN));
  return candidates;
}

function firstLineOrNull(text: string): string | null {
  const firstLine = text.split('\n')[0]?.trim();
  return firstLine && firstLine.length > 0 ? firstLine : null;
}

function execFileOutputText(result: unknown): string {
  if (typeof result === 'string') return result;
  if (result && typeof result === 'object') {
    const stdout = (result as { stdout?: unknown }).stdout;
    const stderr = (result as { stderr?: unknown }).stderr;
    if (typeof stdout === 'string' && stdout.trim().length > 0) return stdout;
    if (typeof stderr === 'string') return stderr;
  }
  return '';
}

function buildLauncherEnv(): NodeJS.ProcessEnv {
  return buildNativeRunnerEnv(combinedAllowlist(GO_TOOLCHAIN_KEYS), undefined);
}

export async function resolveGoplsBinary(): Promise<{
  command: string;
  source: 'path' | 'gopath-bin' | 'home-go-bin';
  prefetchedVersion: string | null;
} | null> {
  try {
    const result = await execFileAsync(GOPLS_BIN, ['version'], {
      env: buildLauncherEnv(),
      timeout: 5000,
    });
    return {
      command: GOPLS_BIN,
      source: 'path',
      prefetchedVersion: firstLineOrNull(execFileOutputText(result)),
    };
  } catch {
    // Fall through to GOPATH/bin and ~/go/bin.
  }

  const fallbacks = defaultFallbackPaths();
  for (let i = 0; i < fallbacks.length; i += 1) {
    const fallback = fallbacks[i]!;
    try {
      await access(fallback);
      return {
        command: fallback,
        source: i === 0 && process.env.GOPATH ? 'gopath-bin' : 'home-go-bin',
        prefetchedVersion: null,
      };
    } catch {
      continue;
    }
  }

  return null;
}

export async function detectGoplsVersion(command: string): Promise<string | null> {
  try {
    const result = await execFileAsync(command, ['version'], {
      env: buildLauncherEnv(),
      timeout: 5000,
    });
    return firstLineOrNull(execFileOutputText(result));
  } catch {
    return null;
  }
}

export class GoplsLauncher extends LspServerLauncher {
  constructor(options: GoplsLauncherOptions = {}) {
    super(
      {
        name: 'gopls',
        missingReason: 'gopls not found on PATH, in $GOPATH/bin, or in ~/go/bin',
        versionEmptyError: 'gopls version returned no output',
        args: [],
        buildEnv: buildLauncherEnv,
        resolveBinary: resolveGoplsBinary,
        detectVersion: detectGoplsVersion,
      },
      options
    );
  }
}
