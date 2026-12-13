/**
 * Desktop Ruby child-spawn backend.
 *
 * The renderer-side `DesktopRubySubprocessRunner` (folded into
 * `src/renderer/runners/ruby.ts`) calls
 * `window.lingua.ruby.run(source, options)` and the preload bridge
 * forwards to `typedHandle('ruby:run', ...)` registered by
 * `registerRubyHandlers()` below.
 *
 * Security posture (same shape as node-runner.ts and rust-compiler.ts):
 *
 *   - `spawn()` only — never the shell-evaluating sibling. User code
 *     is written to a freshly-created temp file under `mkdtemp()` and
 *     passed by path. We never interpolate user input into a shell
 *     command line, so command injection is impossible at this layer.
 *   - Env: `buildNativeRunnerEnv(combinedAllowlist(RUBY_TOOLCHAIN_KEYS),
 *     userEnv)`. Host allowlist + user-tier env.
 *     Lingua's full host env is NOT forwarded.
 *   - Cwd: `path.dirname(filePath)` for saved tabs, `app.getPath('temp')`
 *     for Scratchpad. The runner walks up looking for a `.ruby-version` file
 *     and threads the discovered version through `RBENV_VERSION` /
 *     PATH so per-project pins are honored on the desktop without
 *     needing rbenv shell-init.
 *   - Timeout: parent-owned. The renderer sets a per-call timeout; we
 *     send SIGTERM and escalate to SIGKILL after `KILL_ESCALATION_DELAY_MS`
 *     if the child has not exited.
 *   - Output caps: stdout / stderr each capped at
 *     `MAX_NATIVE_STDERR_BYTES` (1 MiB) of UTF-8, truncation marker
 *     included, by `spawnNativeRun` (see `runners/nativeOutputUtf8.ts`).
 *
 * Behavioral notes:
 *
 *   - `parseRubyVersion()` shape parser returned alongside
 *     `RubyDetectResult` so the Settings row can display "Ruby 3.3.6"
 *     instead of the full `ruby --version` line.
 *   - per-project `.ruby-version` discovery. Walks up to 8
 *     directories from the tab's `filePath`, reads the version pin,
 *     and threads it as `RBENV_VERSION` on the spawned process. If
 *     rbenv isn't installed, the version still influences the version
 *     the user sees in the status notice.
 *   - SIGTERM → SIGKILL escalation with a 1.5 s grace
 *     window (longer than node-runner's 200 ms because Ruby's
 *     `at_exit` hooks tend to run a beat slower).
 */

import { app } from 'electron';
import type { WebContents } from 'electron';
import { createNativeRunLifecycle } from './runners/nativeRunLifecycle';
import { typedHandle, typedSendTo } from './ipc/typedHandle';
import { readFile, writeFile } from 'node:fs/promises';
import { cleanupNativeRunTempDir, stageNativeRunTempDir } from './runners/nativeRunTempDirs';
import path from 'node:path';
import {
  MAX_NATIVE_STDERR_BYTES,
  MAX_STDIN_WRITE_BYTES,
} from '../shared/runnerLimits';
import {
  spawnNativeRun,
  type SpawnNativeRunResult,
} from './runners/spawnNativeRun';
import { detectNativeRuntimeVersion } from './runners/nativeRuntimeDetection';
import { resolveHostExecutable } from './runners/hostExecutable';
import {
  RUBY_TOOLCHAIN_KEYS,
  buildNativeRunnerEnv,
  combinedAllowlist,
} from './runners/nativeEnv';
import type {
  RubyDetectResult,
  RubyRunKind,
  RubyRunResult,
} from '../shared/nativeRuntimeTypes';
export type {
  RubyDetectResult,
} from '../shared/nativeRuntimeTypes';
import { isHostEnvOnly } from './runners/nativeEnv';

/**
 * SIGTERM → SIGKILL escalation window. Ruby's `at_exit` and
 * `ensure` blocks often need more than node-runner's 200 ms to drain
 * (especially when the user's code holds open file handles), so we
 * give 1500 ms before pulling the rug. The window is still short
 * enough that a Stop button feels responsive.
 */
const KILL_ESCALATION_DELAY_MS = 1500;

/** Default parent-owned timeout for a single Ruby run. */
const DEFAULT_RUBY_TIMEOUT_MS = 30_000;

const RUNTIME_STDOUT_TRUNCATION_MARKER = '\n[stdout truncated]';
const RUNTIME_STDERR_TRUNCATION_MARKER = '\n[stderr truncated]';

function truncationMarkers(messages?: NativeRunnerMessages) {
  return {
    stdout: messages?.stdoutTruncated
      ? `\n${messages.stdoutTruncated}`
      : RUNTIME_STDOUT_TRUNCATION_MARKER,
    stderr: messages?.stderrTruncated
      ? `\n${messages.stderrTruncated}`
      : RUNTIME_STDERR_TRUNCATION_MARKER,
  };
}

interface RubyRunOptions {
  /** Renderer-minted correlation id. Lets `ruby:stop` terminate the exact child. */
  runId?: string;
  /** Per-call timeout (ms). Defaults to 30 s when omitted. */
  timeoutMs?: number;
  /** Source-file path of the active tab. `undefined` for Scratchpad. */
  filePath?: string;
  /** Per-run user-env tier. */
  userEnv?: Record<string, string>;
  /** Stdin buffer. Empty / undefined closes stdin immediately. */
  stdin?: string;
  /**
   * Interactive stdin. When `true` (and a `runId` is present) the
   * child's stdin stays open after the initial buffer so the renderer can
   * stream input via `ruby:stdin-write` and close it with
   * `ruby:stdin-close`. Default closes stdin immediately.
   */
  interactive?: boolean;
  /**
   * Main-internal live-output sink. Set by the IPC handler (never
   * from the serialized IPC payload) to stream stdout/stderr chunks to the
   * renderer as they arrive during an interactive run. Only invoked when
   * `interactive` is true.
   */
  onOutput?: (stream: 'stdout' | 'stderr', chunk: string) => void;
  /** I18n-keyed truncation markers. */
  messages?: NativeRunnerMessages;
}

let cachedDetect: RubyDetectResult | null = null;
const activeRubyRuns = new Map<string, () => void>();
/** Open stdin streams for in-flight interactive Ruby runs. */
const activeRubyStdins = new Map<string, NodeJS.WritableStream>();
// Stop and stdin follow the run's owner: another window must not drive it.
const rubyRunOwners = new Map<string, number | undefined>();

function ownsRubyRun(runId: string, ownerId: number | undefined): boolean {
  return rubyRunOwners.has(runId) && rubyRunOwners.get(runId) === ownerId;
}

/**
 * Parse a `ruby --version` line into structured fields.
 *
 * Examples we accept:
 *   - `ruby 3.3.6 (2024-11-05 revision 75015a4f5e) [arm64-darwin23]`
 *   - `ruby 3.2.2p53 (2023-03-30 revision e51014f9c0) [x86_64-linux]`
 *   - `ruby 2.7.6p219 (2022-04-12 revision c9c2245c0a) [x86_64-darwin19]`
 *
 * Returns `{ semver, platform }` when both can be extracted, else
 * partial / empty so callers can still display the raw line.
 */
export function parseRubyVersion(line: string): { semver?: string; platform?: string } {
  const trimmed = line.trim();
  const semverMatch = trimmed.match(/^ruby\s+(\d+\.\d+\.\d+)/);
  const platformMatch = trimmed.match(/\[([^\]]+)\]\s*$/);
  return {
    ...(semverMatch ? { semver: semverMatch[1] } : {}),
    ...(platformMatch ? { platform: platformMatch[1] } : {}),
  };
}

/**
 * Probe the local `ruby` binary. Result cached per main-process
 * lifetime; the renderer can force a refresh by passing `force=true`
 * (Settings → "Ruby runtime" → re-detect button).
 */
export async function detectRuby(
  userEnv?: Record<string, string>,
  force = false,
  signal?: AbortSignal
): Promise<RubyDetectResult> {
  const cacheable = isHostEnvOnly(userEnv);
  // A Run (it sends an env object) trusts only a found runtime: a missing one
  // may have been installed since, and Run is how the user finds out.
  if (cacheable && !force && cachedDetect && (cachedDetect.installed || userEnv === undefined)) {
    return cachedDetect;
  }
  let result: RubyDetectResult;
  const probe = await detectNativeRuntimeVersion({
    command: 'ruby',
    env: resolveRubyRunEnv(userEnv),
    signal,
    killEscalationMs: KILL_ESCALATION_DELAY_MS,
  });
  if (probe.version !== null) {
    const { version } = probe;
    const { semver, platform } = parseRubyVersion(version);
    result = {
      installed: true,
      version,
      ...(semver ? { semver } : {}),
      ...(platform ? { platform } : {}),
    };
  } else {
    result = {
      installed: false,
      reason: probe.reason,
      error: probe.reason === 'check-failed'
        ? 'Could not check Ruby. Review the local runtime and retry detection.'
        : 'Ruby is not installed. Install it from https://www.ruby-lang.org/en/downloads/',
    };
  }
  // A failed check is not an answer: drop any earlier one so the next call probes.
  if (cacheable && !signal?.aborted) {
    cachedDetect = result.reason === 'check-failed' ? null : result;
  }
  return result;
}

function resolveRubyRunEnv(
  userEnv?: Record<string, string>,
  overrides: Record<string, string> = {}
): NodeJS.ProcessEnv {
  return buildNativeRunnerEnv(
    combinedAllowlist(RUBY_TOOLCHAIN_KEYS),
    userEnv,
    overrides
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normalizeStringMap(value: unknown): Record<string, string> | undefined {
  if (!isRecord(value)) return undefined;
  const out: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry === 'string') out[key] = entry;
  }
  return out;
}

function normalizeNativeMessages(value: unknown): NativeRunnerMessages | undefined {
  if (!isRecord(value)) return undefined;
  return {
    ...(typeof value.stdoutTruncated === 'string'
      ? { stdoutTruncated: value.stdoutTruncated }
      : {}),
    ...(typeof value.stderrTruncated === 'string'
      ? { stderrTruncated: value.stderrTruncated }
      : {}),
  };
}

function normalizeRunId(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > 128) return undefined;
  return trimmed;
}

function normalizeRubyRunOptions(value: unknown): RubyRunOptions {
  if (!isRecord(value)) return {};
  return {
    runId: normalizeRunId(value.runId),
    timeoutMs:
      typeof value.timeoutMs === 'number' ? value.timeoutMs : undefined,
    filePath: typeof value.filePath === 'string' ? value.filePath : undefined,
    userEnv: normalizeStringMap(value.userEnv),
    stdin: typeof value.stdin === 'string' ? value.stdin : undefined,
    interactive: value.interactive === true,
    messages: normalizeNativeMessages(value.messages),
  };
}

function invalidRubyRunResult(message: string): RubyRunResult {
  return {
    kind: 'error',
    stdout: '',
    stderr: message,
    exitCode: -1,
    executionTime: 0,
    error: message,
    timeoutMs: DEFAULT_RUBY_TIMEOUT_MS,
  };
}

/**
 * Discover a per-project `.ruby-version` pin. Walks up to 8
 * directories from `startDir` looking for the dotfile. Returns the
 * trimmed first line when found (rbenv / asdf both write the version
 * on the first line). Returns `null` for Scratchpad tabs (no
 * `filePath`) or when no pin exists anywhere up the tree.
 */
export async function findRubyVersionFile(
  filePath?: string
): Promise<string | null> {
  if (!filePath) return null;
  let dir = path.dirname(filePath);
  for (let depth = 0; depth < 8; depth += 1) {
    const candidate = path.join(dir, '.ruby-version');
    try {
      const raw = await readFile(candidate, 'utf-8');
      const firstLine = raw.split('\n')[0]?.trim();
      if (firstLine && firstLine.length > 0 && firstLine.length <= 64) {
        // Defensive: reject anything that looks like a path injection
        // or non-version glob. rbenv accepts strings like `3.3.6`,
        // `ruby-3.3.6`, `truffleruby-23.0.0`, `system`. Anything with
        // a path separator is suspicious.
        if (!/[/\\]/.test(firstLine)) return firstLine;
      }
    } catch {
      // Missing/unreadable .ruby-version — fall through to the next parent.
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

/**
 * Pick the cwd for the spawned `ruby` process. Saved tabs use the
 * file's directory so relative `require_relative` paths resolve;
 * Scratchpad falls back to the OS temp directory.
 */
function resolveRubyCwd(filePath?: string): string {
  if (filePath) return path.dirname(filePath);
  return app.getPath('temp');
}

async function spawnRuby(source: string, options: RubyRunOptions, signal: AbortSignal): Promise<RubyRunResult> {
  const timeoutMs = clampTimeout(options.timeoutMs);
  const cwd = resolveRubyCwd(options.filePath);

  // Thread the discovered .ruby-version through RBENV_VERSION
  // so rbenv shims pick the right interpreter. Without rbenv installed,
  // RBENV_VERSION is silently ignored by the spawned `ruby` and we just
  // fall back to whichever binary `PATH` resolved.
  const rubyVersionPin = await findRubyVersionFile(options.filePath);
  if (signal.aborted) return stoppedRubyRunResult(options);
  const env = resolveRubyRunEnv(
    options.userEnv,
    rubyVersionPin ? { RBENV_VERSION: rubyVersionPin, ASDF_RUBY_VERSION: rubyVersionPin } : {}
  );
  const markers = truncationMarkers(options.messages);
  // Windows searches the spawn cwd (the user's project) before PATH for a bare name.
  const rubyCommand =
    process.platform === 'win32' ? await resolveHostExecutable(['ruby.exe'], env, 'win32') : 'ruby';
  if (signal.aborted) return stoppedRubyRunResult(options);
  if (rubyCommand === null) {
    return {
      ...invalidRubyRunResult('Ruby is not installed. Install it from https://www.ruby-lang.org/en/downloads/'),
      kind: 'missing-binary',
      timeoutMs,
    };
  }

  // Always write source to a tempfile + pass by path. `-e` would mangle
  // multi-line heredocs and quoting edge cases; the tempfile path is
  // robust on all platforms. Guarded so a failed write (disk full, tmp
  // unwritable) neither leaks the just-created directory nor escapes as
  // a raw IPC rejection — the renderer expects a structured RubyRunResult
  // on every path.
  let tempDir: string;
  try {
    tempDir = stageNativeRunTempDir('lingua-ruby-');
  } catch (err) {
    if (signal.aborted) return stoppedRubyRunResult(options);
    const message = err instanceof Error ? err.message : String(err);
    return invalidRubyRunResult(`Failed to stage the run's temp dir: ${message}`);
  }
  if (signal.aborted) {
    await cleanupNativeRunTempDir(tempDir);
    return stoppedRubyRunResult(options);
  }
  const tempFile = path.join(tempDir, 'script.rb');
  try {
    await writeFile(tempFile, source, 'utf-8');
  } catch (err) {
    await cleanupNativeRunTempDir(tempDir);
    if (signal.aborted) return stoppedRubyRunResult(options);
    const message = err instanceof Error ? err.message : String(err);
    return invalidRubyRunResult(`Failed to stage the run's temp script: ${message}`);
  }
  const args = [tempFile];

  // Interactive mode keeps stdin open so the renderer can stream further
  // input via `ruby:stdin-write`. Requires a runId to key the stream registry;
  // without one there is no way to route later writes, so it falls back to the
  // request/response close-immediately posture.
  const interactive = options.interactive === true && Boolean(options.runId);

  try {
    const run = await spawnNativeRun({
      command: rubyCommand,
      args,
      cwd,
      env,
      timeoutMs,
      killEscalationMs: KILL_ESCALATION_DELAY_MS,
      maxOutputBytes: MAX_NATIVE_STDERR_BYTES,
      stdoutTruncationMarker: markers.stdout,
      stderrTruncationMarker: markers.stderr,
      // Forward the pre-set stdin buffer. Empty or undefined closes
      // immediately so `gets` hits EOF on first read. Interactive runs keep
      // stdin open and register the stream for a later `ruby:stdin-write`.
      stdin: {
        data: options.stdin,
        keepOpen: interactive,
        onStream:
          interactive && options.runId
            ? (stdin) => activeRubyStdins.set(options.runId!, stdin)
            : undefined,
      },
      // Stream live output to the renderer before buffering/truncation.
      onStdout:
        interactive && options.onOutput
          ? (chunk) => options.onOutput?.('stdout', chunk)
          : undefined,
      onStderr:
        interactive && options.onOutput
          ? (chunk) => options.onOutput?.('stderr', chunk)
          : undefined,
      signal,
    });

    return mapRubyRunResult(run, timeoutMs);
  } finally {
    // A completed run replies before filesystem teardown; the staging registry
    // still owns the directory, so shutdown removes it if this has not finished.
    const cleanup = cleanupNativeRunTempDir(tempDir);
    if (signal.aborted) await cleanup;
  }
}

/**
 * Map the neutral `spawnNativeRun` result into a `RubyRunResult`. Owns
 * the runner-specific `kind` classification and the user-facing error
 * strings (timeout copy, exit-code fallback, ENOENT → missing-binary)
 * that tests pin verbatim.
 */
function mapRubyRunResult(
  run: SpawnNativeRunResult,
  timeoutMs: number
): RubyRunResult {
  if (run.spawnError) {
    // `error` fires on spawn failure (e.g. ENOENT when `ruby` is not on
    // PATH). Surface as `missing-binary` so the renderer renders the
    // right copy + falls back to the WASM worker.
    const message = run.spawnError.message || 'Failed to spawn ruby';
    const missing: RubyRunKind =
      /ENOENT/.test(message) || /not found/i.test(message)
        ? 'missing-binary'
        : 'error';
    return {
      kind: missing,
      stdout: run.stdout,
      stderr: run.stderr || message,
      exitCode: -1,
      executionTime: run.executionTime,
      error: message,
      timeoutMs,
    };
  }

  let kind: RubyRunKind = 'success';
  if (run.timedOut) kind = 'timeout';
  else if (run.killed) kind = 'stopped';
  else if (run.exitCode !== 0) kind = 'error';
  const errorText =
    kind === 'timeout'
      ? `Run timed out after ${Math.round(timeoutMs / 1000)}s`
      : kind === 'error'
        ? run.stderr || `Process exited with code ${run.exitCode}`
        : undefined;
  return {
    kind,
    stdout: run.stdout,
    stderr: run.stderr,
    exitCode: run.exitCode,
    executionTime: run.executionTime,
    error: errorText,
    timeoutMs,
  };
}

function clampTimeout(timeoutMs: number | undefined): number {
  if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs)) {
    return DEFAULT_RUBY_TIMEOUT_MS;
  }
  if (timeoutMs < 100) return 100;
  // Hard ceiling matches the runtimeTimeoutPresets `extended` (5 min).
  if (timeoutMs > 5 * 60 * 1000) return 5 * 60 * 1000;
  return Math.floor(timeoutMs);
}

function stoppedRubyRunResult(options: RubyRunOptions): RubyRunResult {
  return {
    kind: 'stopped', stdout: '', stderr: '', exitCode: -1, executionTime: 0,
    timeoutMs: clampTimeout(options.timeoutMs),
  };
}

async function runRubyCode(
  source: string,
  options: RubyRunOptions,
  owner?: WebContents
): Promise<RubyRunResult> {
  if (options.runId && activeRubyRuns.has(options.runId)) {
    return invalidRubyRunResult('A Ruby run with this identity is already active.');
  }
  // Own detection, version selection and staging, not just the spawned child.
  const { controller, release } = createNativeRunLifecycle(owner);
  const stop = () => controller.abort();
  if (options.runId) {
    activeRubyRuns.set(options.runId, stop);
    rubyRunOwners.set(options.runId, owner?.id);
  }
  try {
    if (controller.signal.aborted) return stoppedRubyRunResult(options);
    const detect = await detectRuby(options.userEnv, false, controller.signal);
    if (controller.signal.aborted) return stoppedRubyRunResult(options);
    if (!detect.installed) {
      return {
        kind: detect.reason === 'check-failed' ? 'error' : 'missing-binary',
        stdout: '',
        stderr: detect.error ?? 'Ruby is not installed.',
        exitCode: -1,
        executionTime: 0,
        error: detect.error,
        timeoutMs: clampTimeout(options.timeoutMs),
      };
    }
    return await spawnRuby(source, options, controller.signal);
  } finally {
    release();
    if (options.runId && activeRubyRuns.get(options.runId) === stop) {
      activeRubyRuns.delete(options.runId);
      activeRubyStdins.delete(options.runId);
      rubyRunOwners.delete(options.runId);
    }
  }
}

function stopRubyRun(runId: unknown, ownerId?: number): { stopped: boolean } {
  const normalizedRunId = normalizeRunId(runId);
  if (!normalizedRunId) return { stopped: false };
  const stop = activeRubyRuns.get(normalizedRunId);
  if (!stop || !ownsRubyRun(normalizedRunId, ownerId)) return { stopped: false };
  stop();
  return { stopped: true };
}

/** Write a chunk to an interactive Ruby run's stdin. */
function writeRubyStdin(runId: unknown, data: unknown, ownerId?: number): { written: boolean } {
  const normalizedRunId = normalizeRunId(runId);
  if (!normalizedRunId || typeof data !== 'string') return { written: false };
  // Bound a single write so a renderer bug cannot balloon the child's stdin
  // buffer in main-process memory if the child never reads it.
  if (data.length > MAX_STDIN_WRITE_BYTES) return { written: false };
  const stream = activeRubyStdins.get(normalizedRunId);
  if (!stream || !ownsRubyRun(normalizedRunId, ownerId)) return { written: false };
  try {
    stream.write(data);
    return { written: true };
  } catch {
    return { written: false };
  }
}

/** Close an interactive Ruby run's stdin (EOF). */
function closeRubyStdin(runId: unknown, ownerId?: number): { closed: boolean } {
  const normalizedRunId = normalizeRunId(runId);
  if (!normalizedRunId) return { closed: false };
  const stream = activeRubyStdins.get(normalizedRunId);
  if (!stream || !ownsRubyRun(normalizedRunId, ownerId)) return { closed: false };
  try {
    stream.end();
  } catch {
    // Already closed — success.
  }
  activeRubyStdins.delete(normalizedRunId);
  return { closed: true };
}

/** Register all Ruby-related IPC handlers. */
export function registerRubyHandlers(): void {
  typedHandle(
    'ruby:detect',
    async (_event, userEnv?: unknown, force?: unknown) =>
      detectRuby(normalizeStringMap(userEnv), force === true)
  );
  typedHandle(
    'ruby:run',
    async (event, source: unknown, options?: unknown) => {
      if (typeof source !== 'string') {
        return invalidRubyRunResult('Ruby runner received invalid source.');
      }
      const normalized = normalizeRubyRunOptions(options);
      // Stream live output to the renderer for interactive runs.
      if (normalized.interactive && normalized.runId) {
        const runId = normalized.runId;
        const sender = event.sender;
        normalized.onOutput = (stream, chunk) => {
          if (sender.isDestroyed()) return;
          try {
            typedSendTo(sender, 'runtime:output-chunk', { runId, stream, chunk });
          } catch {
            /* sender gone */
          }
        };
      }
      return runRubyCode(source, normalized, event.sender);
    }
  );
  typedHandle('ruby:stop', async (event, runId?: unknown) =>
    stopRubyRun(runId, event.sender?.id)
  );
  typedHandle('ruby:stdin-write', async (event, runId: string, data: string) =>
    writeRubyStdin(runId, data, event.sender?.id)
  );
  typedHandle('ruby:stdin-close', async (event, runId: string) =>
    closeRubyStdin(runId, event.sender?.id)
  );
}

/**
 * Test-only: reset the detection cache. Imported by
 * `tests/main/ruby-runner.test.ts`.
 */
export function __resetRubyDetectCache(): void {
  cachedDetect = null;
  activeRubyRuns.clear();
  rubyRunOwners.clear();
}
