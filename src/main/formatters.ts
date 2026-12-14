/**
 * Format IPC handlers for gofmt, rustfmt, and Python (ruff with black fallback).
 *
 * - Detects the binary lazily and caches the result for the process lifetime
 * - Pipes source via stdin to avoid creating temp files on the filesystem
 * - Never throws — returns a discriminated result so the renderer can surface
 *   missing binaries with actionable messages without crashing the save path
 */

import { typedHandle } from './ipc/typedHandle';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import type { FormatIpcResult } from '../shared/formatterTypes';
import { buildNativeRunnerEnv, combinedAllowlist } from './runners/nativeEnv';
import { rustEditionFromProbe } from './runners/toolchainVersions';
import { sanitizeRustEditionPreference, type RustEditionPreference } from '../shared/rustEdition';
import { createUtf8ChunkDecoder } from './runners/utf8Chunks';

const execFileAsync = promisify(execFile);
const FORMATTER_TOOLCHAIN_KEYS = combinedAllowlist([]);
const MAX_FORMATTER_OUTPUT_BYTES = 1024 * 1024;

function resolveFormatterEnv(): NodeJS.ProcessEnv {
  return buildNativeRunnerEnv(FORMATTER_TOOLCHAIN_KEYS, undefined);
}

/**
 * Negative probe results expire so a user who installs a formatter while
 * Lingua is running recovers on the next format attempt instead of staying
 * stuck on binary-missing until an app restart. A found binary stays cached
 * for the process lifetime; its rustc version expires, since it can change.
 */
const PROBE_TTL_MS = 30_000;

const availabilityCache = new Map<
  string,
  { available: boolean; probedAt: number }
>();
let rustcVersionCache: { version: string | undefined; probedAt: number } | null = null;

// Probe `rustc` in the exact same env `rustfmt` runs in so edition selection
// never drifts from the `rustfmt` binary on PATH.
async function resolveRustfmtEdition(): Promise<'2021' | '2024'> {
  if (rustcVersionCache && Date.now() - rustcVersionCache.probedAt < PROBE_TTL_MS) {
    return rustEditionFromProbe(rustcVersionCache.version);
  }
  try {
    const output = await execFileAsync('rustc', ['--version'], {
      env: resolveFormatterEnv(),
      timeout: 5_000,
    });
    const stdout = typeof output === 'string' ? output : (output?.stdout ?? '');
    const version = stdout.trim() || undefined;
    rustcVersionCache = { version, probedAt: Date.now() };
    return rustEditionFromProbe(version);
  } catch {
    rustcVersionCache = { version: undefined, probedAt: Date.now() };
    return rustEditionFromProbe(undefined);
  }
}

async function isBinaryAvailable(binary: string): Promise<boolean> {
  const cached = availabilityCache.get(binary);
  if (cached !== undefined) {
    if (cached.available) return true;
    if (Date.now() - cached.probedAt < PROBE_TTL_MS) return false;
    // Negative entry expired — fall through and re-probe.
  }

  try {
    await execFileAsync(binary, ['--version'], {
      env: resolveFormatterEnv(),
      // A hung PATH shim must not wedge format-on-save forever. Matches
      // the LSP launchers' 5s probe convention.
      timeout: 5_000,
    });
    availabilityCache.set(binary, { available: true, probedAt: Date.now() });
    return true;
  } catch {
    availabilityCache.set(binary, { available: false, probedAt: Date.now() });
    return false;
  }
}

interface CappedCapture {
  text: string;
  bytes: number;
  truncated: boolean;
  /** Stateful, so a character split across two pipe reads is not corrupted. */
  decode: (chunk: Buffer) => string;
}

function createCapture(): CappedCapture {
  return { text: '', bytes: 0, truncated: false, decode: createUtf8ChunkDecoder() };
}

function appendCapped(capture: CappedCapture, chunk: Buffer): void {
  const remaining = MAX_FORMATTER_OUTPUT_BYTES - capture.bytes;
  if (remaining <= 0) {
    capture.truncated = true;
    return;
  }
  if (chunk.length > remaining) {
    capture.text += capture.decode(chunk.subarray(0, remaining));
    capture.bytes += remaining;
    capture.truncated = true;
    return;
  }
  capture.text += capture.decode(chunk);
  capture.bytes += chunk.length;
}

function formatFailureText(
  stderr: CappedCapture,
  fallback: string
): string {
  const text = stderr.text.trim() || fallback;
  return stderr.truncated
    ? `${text}\n[formatter stderr truncated at ${MAX_FORMATTER_OUTPUT_BYTES} bytes]`
    : text;
}

function runFormatter(
  binary: string,
  args: readonly string[],
  source: string
): Promise<FormatIpcResult> {
  return new Promise((resolve) => {
    const child = spawn(binary, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      timeout: 15_000,
      env: resolveFormatterEnv(),
    });

    const stdout = createCapture();
    const stderr = createCapture();

    child.stdout.on('data', (chunk: Buffer) => {
      appendCapped(stdout, chunk);
    });
    child.stderr.on('data', (chunk: Buffer) => {
      appendCapped(stderr, chunk);
    });

    child.on('error', (err) => {
      resolve({
        available: true,
        success: false,
        error: err instanceof Error ? err.message : String(err),
      });
    });

    child.on('close', (code) => {
      if (code === 0) {
        if (stdout.truncated) {
          resolve({
            available: true,
            success: false,
            error: `Formatter output exceeded ${MAX_FORMATTER_OUTPUT_BYTES} byte limit.`,
          });
          return;
        }
        resolve({ available: true, success: true, formatted: stdout.text });
        return;
      }

      resolve({
        available: true,
        success: false,
        error: formatFailureText(
          stderr,
          `Formatter exited with code ${code ?? -1}`
        ),
      });
    });

    child.stdin.on('error', () => {
      // Swallow EPIPE — the close handler resolves with stderr context
    });

    child.stdin.end(source, 'utf-8');
  });
}

async function formatWithGofmt(source: string): Promise<FormatIpcResult> {
  if (!(await isBinaryAvailable('gofmt'))) {
    return {
      available: false,
      reason: 'binary-missing',
      error:
        'gofmt is not available on PATH. Install Go from https://go.dev/dl/ to enable Go formatting.',
    };
  }
  return runFormatter('gofmt', [], source);
}

async function formatWithRustfmt(
  source: string,
  preference: RustEditionPreference
): Promise<FormatIpcResult> {
  if (!(await isBinaryAvailable('rustfmt'))) {
    return {
      available: false,
      reason: 'binary-missing',
      error:
        'rustfmt is not available on PATH. Install it via `rustup component add rustfmt` to enable Rust formatting.',
    };
  }
  const edition = preference === 'auto' ? await resolveRustfmtEdition() : preference;
  return runFormatter(
    'rustfmt',
    ['--emit', 'stdout', '--edition', edition],
    source
  );
}

/**
 * Python formatting prefers `ruff format` (single binary, no deps, fast) and
 * falls back to `black` when ruff is not installed. Both binaries support
 * stdin → stdout with `-` as the target, so the runner contract is identical.
 */
async function formatWithPython(source: string): Promise<FormatIpcResult> {
  if (await isBinaryAvailable('ruff')) {
    return runFormatter('ruff', ['format', '-'], source);
  }
  if (await isBinaryAvailable('black')) {
    return runFormatter('black', ['--quiet', '-'], source);
  }
  return {
    available: false,
    reason: 'binary-missing',
    error:
      'No Python formatter available on PATH. Install ruff (https://docs.astral.sh/ruff/) or black (https://pypi.org/project/black/) to enable Python formatting.',
  };
}

/** Primarily for tests — lets suites reset the cached binary probe between cases. */
export function resetFormatterAvailabilityCache(): void {
  availabilityCache.clear();
  rustcVersionCache = null;
}

export function registerFormatterHandlers(): void {
  typedHandle('format:gofmt', async (_event, source: unknown) => {
    if (typeof source !== 'string') {
      return {
        available: true,
        success: false,
        error: 'gofmt formatter received invalid source.',
      } satisfies FormatIpcResult;
    }
    return formatWithGofmt(source);
  });
  typedHandle('format:rustfmt', async (_event, source: unknown, edition?: unknown) => {
    if (typeof source !== 'string') {
      return {
        available: true,
        success: false,
        error: 'rustfmt formatter received invalid source.',
      } satisfies FormatIpcResult;
    }
    return formatWithRustfmt(source, sanitizeRustEditionPreference(edition));
  });
  typedHandle('format:python', async (_event, source: unknown) => {
    if (typeof source !== 'string') {
      return {
        available: true,
        success: false,
        error: 'Python formatter received invalid source.',
      } satisfies FormatIpcResult;
    }
    return formatWithPython(source);
  });
}
