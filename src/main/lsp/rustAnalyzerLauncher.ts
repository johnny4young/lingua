import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { homedir } from 'node:os';
import { access } from 'node:fs/promises';
import path from 'node:path';
import { buildNativeRunnerEnv, combinedAllowlist, RUST_TOOLCHAIN_KEYS } from '../runners/nativeEnv';
import type { JsonRpcNotification } from './lspProcess';
import { LspServerLauncher, pathToFileUri } from './lspLauncher';
import type { RustAnalyzerStatus } from '../../shared/lspLauncherTypes';
export type { RustAnalyzerStatus } from '../../shared/lspLauncherTypes';
export { pathToFileUri };

const execFileAsync = promisify(execFile);

export interface RustAnalyzerLauncherOptions {
  workspaceRoot?: string;
  onNotification?: (notification: JsonRpcNotification) => void;
  onStatus?: (status: RustAnalyzerStatus) => void;
}

const HOME_CARGO_BIN = path.join(homedir(), '.cargo', 'bin');
const RUST_ANALYZER_BIN = process.platform === 'win32' ? 'rust-analyzer.exe' : 'rust-analyzer';
const FALLBACK_BIN_PATHS = [path.join(HOME_CARGO_BIN, RUST_ANALYZER_BIN)] as const;

function buildLauncherEnv(): NodeJS.ProcessEnv {
  return buildNativeRunnerEnv(combinedAllowlist(RUST_TOOLCHAIN_KEYS), undefined);
}

function readVersionText(result: unknown): string | null {
  if (typeof result === 'string') {
    const trimmed = result.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  if (result && typeof result === 'object') {
    const stdout = (result as { stdout?: unknown }).stdout;
    if (typeof stdout === 'string') {
      const trimmed = stdout.trim();
      if (trimmed.length > 0) return trimmed;
    }
  }
  return null;
}

/**
 * Resolve the rust-analyzer binary path and capture its `--version` output so
 * startup does not spawn a second `--version` subprocess.
 */
export async function resolveRustAnalyzerBinary(): Promise<{
  command: string;
  source: 'path' | 'cargo-bin';
  prefetchedVersion: string | null;
} | null> {
  try {
    const result = await execFileAsync(RUST_ANALYZER_BIN, ['--version'], {
      env: buildLauncherEnv(),
      timeout: 5000,
    });
    return {
      command: RUST_ANALYZER_BIN,
      source: 'path',
      prefetchedVersion: readVersionText(result),
    };
  } catch {
    // Fall through to ~/.cargo/bin.
  }

  for (const fallback of FALLBACK_BIN_PATHS) {
    try {
      await access(fallback);
      const result = await execFileAsync(fallback, ['--version'], {
        env: buildLauncherEnv(),
        timeout: 5000,
      });
      return {
        command: fallback,
        source: 'cargo-bin',
        prefetchedVersion: readVersionText(result),
      };
    } catch {
      continue;
    }
  }

  return null;
}

async function detectRustAnalyzerVersion(command: string): Promise<string | null> {
  try {
    const result = await execFileAsync(command, ['--version'], {
      env: buildLauncherEnv(),
      timeout: 5000,
    });
    return readVersionText(result);
  } catch {
    return null;
  }
}

export class RustAnalyzerLauncher extends LspServerLauncher {
  constructor(options: RustAnalyzerLauncherOptions = {}) {
    super(
      {
        name: 'rust-analyzer',
        missingReason: 'rust-analyzer not found on PATH or in ~/.cargo/bin',
        versionEmptyError: 'rust-analyzer --version returned no output',
        buildEnv: buildLauncherEnv,
        resolveBinary: resolveRustAnalyzerBinary,
        detectVersion: detectRustAnalyzerVersion,
      },
      options
    );
  }
}
