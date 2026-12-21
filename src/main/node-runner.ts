/**
 * Desktop Node child-spawn backend.
 *
 * The renderer-side `NodeRunner` (`src/renderer/runners/nodeRunner.ts`)
 * calls `window.lingua.node.run(code, options)` and the preload
 * bridge forwards to `typedHandle('node:run', ...)` registered
 * by `registerNodeJSHandlers()` below.
 *
 * Security posture:
 *
 *   - `spawn()` only — never the shell-evaluating sibling. User
 *     code is passed either as an `-e` argv element (when ≤ 4 KB)
 *     or written to a freshly-created temp file and passed by path.
 *     We never interpolate user input into a shell command line,
 *     so command injection is impossible at this layer.
 *   - Env: `buildNativeRunnerEnv(['PATH', 'HOME', 'LANG',
 *     'TMPDIR'] + NODE_TOOLCHAIN_KEYS, userEnv)`. Host allowlist
 *     + user-tier env. Lingua's full host env is NOT
 *     forwarded.
 *   - Cwd: `app.getPath('temp')` for unsaved tabs (Scratchpad);
 *     `path.dirname(filePath)` for saved tabs (when a
 *     `node_modules/` neighbor exists, that dir wins so
 *     `require('lodash')` resolves).
 *   - Timeout: parent-owned. The renderer sets a per-call
 *     timeout; we send SIGTERM and escalate to SIGKILL after
 *     200 ms if the child hasn't exited.
 *   - Output caps: stdout / stderr each capped at
 *     `MAX_NATIVE_STDERR_BYTES` (1 MiB) of UTF-8, truncation marker
 *     included, by `spawnNativeRun` (see `runners/nativeOutputUtf8.ts`).
 *
 * Behavioral notes:
 *
 *   - `runtime.node_runner_used` adoption telemetry is
 *     emitted on the renderer side (where i18n lives); main just
 *     returns the kind + outcome.
 *   - module-resolution helper: `resolveNodeCwd()` walks
 *     up from the saved tab's `filePath` directory looking for
 *     `node_modules/`; if found, that dir is the cwd.
 *   - module-mode selection: explicit ESM/CJS extensions,
 *     source syntax (`import` / `export` / top-level `await` /
 *     `import.meta`), and the nearest `package.json#type` pick the
 *     `--input-type` mode used by inline snippets and temp files.
 */

import { app } from 'electron';
import type { WebContents } from 'electron';
import { createNativeRunLifecycle } from './runners/nativeRunLifecycle';
import { typedHandle, typedSendTo } from './ipc/typedHandle';
import { access, readFile, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { cleanupNativeRunTempDir, stageNativeRunTempDir } from './runners/nativeRunTempDirs';
import path from 'node:path';
import {
  MAX_NATIVE_STDERR_BYTES,
  MAX_STDIN_WRITE_BYTES,
} from '../shared/runnerLimits';
import {
  NODE_TOOLCHAIN_KEYS,
  buildNativeRunnerEnv,
  combinedAllowlist,
} from './runners/nativeEnv';
import {
  spawnNativeRun,
  type SpawnNativeRunResult,
} from './runners/spawnNativeRun';
import { detectNativeRuntimeVersion } from './runners/nativeRuntimeDetection';
import { resolveHostExecutable } from './runners/hostExecutable';
import {
  homeDirForNodeCandidates,
  nodeBinaryCandidates,
} from './runners/nodeToolchain';
import type {
  NodeDetectResult,
  NodeRunKind,
  NodeRunResult,
} from '../shared/nativeRuntimeTypes';
import { withBinaryDirOnPath } from './runners/toolchainBinary';
import {
  buildScratchpadEsmImportArg,
  resolveScratchpadNodeModulesDir,
  resolveScratchpadPackagesDir,
} from './scratchpadPackages';
export type {
  NodeDetectResult,
} from '../shared/nativeRuntimeTypes';
import { isHostEnvOnly } from './runners/nativeEnv';

/**
 * Source-size threshold above which we write a temp file instead of
 * passing user code as an `-e` argv element. The 4 KB boundary is
 * generous — shell-arg limits on POSIX are typically 128 KB, but
 * Windows command lines top out at 8 KB and we want a single code
 * path for both platforms.
 */
const NODE_INLINE_CODE_MAX_BYTES = 4 * 1024;

/**
 * SIGTERM → SIGKILL escalation window. If the child has not exited
 * within this window of the timer firing, we escalate. Matches the
 * Rust runner's timeout semantics.
 */
const KILL_ESCALATION_DELAY_MS = 200;

/**
 * Default parent-owned timeout for a single Node run. The renderer
 * normally passes an explicit `timeout`, but main
 * defends with a sensible default if the IPC was malformed.
 */
const DEFAULT_NODE_TIMEOUT_MS = 30_000;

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

interface NodeRunOptions {
  /**
   * Renderer-minted correlation id. Lets `node:stop` terminate the
   * exact child process backing the active UI run.
   */
  runId?: string;
  /** Per-call timeout (ms). Defaults to 30 s when omitted. */
  timeoutMs?: number;
  /** Source-file path of the active tab. `undefined` for Scratchpad. */
  filePath?: string;
  /** Per-run user-env tier. */
  userEnv?: Record<string, string>;
  /** Stdin buffer. Empty or undefined closes stdin. */
  stdin?: string;
  /**
   * Interactive stdin. When `true` the child's stdin stays open
   * after the initial `stdin` buffer is written, so the renderer can
   * stream further lines via `node:stdin-write` (keyed by `runId`) and
   * close it with `node:stdin-close`. Requires a `runId`; ignored
   * otherwise. Default (`false`/undefined) keeps the request/response
   * behavior: the buffer is written and stdin is closed immediately.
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

let cachedDetect: NodeDetectResult | null = null;
const activeNodeRuns = new Map<string, () => void>();
/**
 * Open stdin streams for in-flight interactive runs, keyed by
 * `runId`. Populated only when a run is started with `interactive: true`;
 * cleared when the child exits. `node:stdin-write` / `node:stdin-close`
 * look the stream up here.
 */
const activeNodeStdins = new Map<string, NodeJS.WritableStream>();
// Stop and stdin follow the run's owner: another window must not drive it.
const nodeRunOwners = new Map<string, number | undefined>();

function ownsNodeRun(runId: string, ownerId: number | undefined): boolean {
  return nodeRunOwners.has(runId) && nodeRunOwners.get(runId) === ownerId;
}

async function pathExists(candidate: string): Promise<boolean> {
  try {
    await access(candidate);
    return true;
  } catch {
    return false;
  }
}

async function probeNodeBinary(
  binary: string,
  env: NodeJS.ProcessEnv,
  signal?: AbortSignal
): Promise<NodeDetectResult> {
  const probe = await detectNativeRuntimeVersion({
    command: binary,
    env,
    signal,
    killEscalationMs: KILL_ESCALATION_DELAY_MS,
  });
  if (probe.version === null) return { installed: false, reason: probe.reason };
  return { installed: true, binary, version: probe.version };
}

/**
 * Probe the local `node` binary. Result cached per main-process
 * lifetime so each Run does not re-spawn the detector. Cache
 * invalidates when the renderer opens Settings → Native
 * Toolchains (the renderer calls `detect()` with a `force` flag —
 * see `nodeRunner.ts`).
 */
export async function detectNode(
  userEnv?: Record<string, string>,
  force = false,
  signal?: AbortSignal
): Promise<NodeDetectResult> {
  const cacheable = isHostEnvOnly(userEnv);
  // A Run (it sends an env object) trusts only a found runtime: a missing one
  // may have been installed since, and Run is how the user finds out.
  if (cacheable && !force && cachedDetect && (cachedDetect.installed || userEnv === undefined)) {
    return cachedDetect;
  }
  const env = resolveNodeRunEnv(userEnv);
  let result = await probeNodeBinary('node', env, signal);
  let checkFailed = result.reason === 'check-failed';

  if (!result.installed && !signal?.aborted) {
    for (const candidate of await nodeBinaryCandidates(userEnv, signal)) {
      result = await probeNodeBinary(candidate, env, signal);
      if (result.installed) break;
      checkFailed ||= result.reason === 'check-failed';
      if (signal?.aborted) break;
    }
  }

  if (!result.installed) {
    result = checkFailed || signal?.aborted
      ? {
          installed: false,
          reason: 'check-failed',
          error: 'Node.js check failed. Retry detection or inspect your local Node.js installation.',
        }
      : {
          installed: false,
          reason: 'missing',
          error: 'Node.js is not installed. Install it from https://nodejs.org',
        };
  }
  // A failed check is not an answer: drop any earlier one so the next call probes.
  if (cacheable && !signal?.aborted) {
    cachedDetect = result.reason === 'check-failed' ? null : result;
  }
  return result;
}

function resolveNodeRunEnv(
  userEnv?: Record<string, string>
): NodeJS.ProcessEnv {
  return buildNativeRunnerEnv(combinedAllowlist(NODE_TOOLCHAIN_KEYS), userEnv);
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

function normalizeNodeRunOptions(value: unknown): NodeRunOptions {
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

function invalidNodeRunResult(message: string): NodeRunResult {
  return {
    kind: 'error',
    stdout: '',
    stderr: message,
    exitCode: -1,
    executionTime: 0,
    error: message,
    timeoutMs: DEFAULT_NODE_TIMEOUT_MS,
  };
}

async function isDirectoryPath(candidate: string): Promise<boolean> {
  try {
    return (await stat(candidate)).isDirectory();
  } catch {
    return false;
  }
}

async function classifyPackageJson(
  candidate: string
): Promise<'project' | 'dialect-only' | 'none'> {
  let info;
  try {
    info = await stat(candidate);
  } catch {
    return 'none';
  }
  if (!info.isFile()) return 'none';
  if (info.size > 64 * 1024) return 'project';
  try {
    const raw = await readFile(candidate, 'utf-8');
    const parsed: unknown = JSON.parse(raw);
    if (isRecord(parsed)) {
      const keys = Object.keys(parsed);
      if (keys.length === 1 && keys[0] === 'type') {
        return 'dialect-only';
      }
    }
    return 'project';
  } catch {
    return 'project';
  }
}

function nodeCwdStopBoundaries(): Set<string> {
  const boundaries = new Set<string>();
  const home = homeDirForNodeCandidates();
  if (home) boundaries.add(path.resolve(home));
  const osTmp = tmpdir();
  if (osTmp) boundaries.add(path.resolve(osTmp));
  try {
    const appTmp = app.getPath('temp');
    if (appTmp) boundaries.add(path.resolve(appTmp));
  } catch {
    /* Running outside initialized Electron app. */
  }
  return boundaries;
}

/**
 * Pick the subprocess cwd: the nearest `node_modules` folder, unless a closer
 * manifest exists, which then wins over any ancestor `node_modules` that lacks
 * its own manifest. Hoisted workspaces keep their root; a fresh clone anchors
 * at its manifest instead of a nested `src/` folder or a stray parent.
 */
export async function resolveNodeCwd(filePath?: string): Promise<string> {
  if (filePath) {
    const startDir = path.resolve(path.dirname(filePath));
    const stopBoundaries = nodeCwdStopBoundaries();
    let dir = startDir;
    let manifestDir: string | null = null;
    let dialectFallbackDir: string | null = null;
    for (let depth = 0; depth < 8; depth += 1) {
      if (dir !== startDir && stopBoundaries.has(dir)) break;
      const [pkgKind, hasNodeModules] = await Promise.all([
        classifyPackageJson(path.join(dir, 'package.json')),
        isDirectoryPath(path.join(dir, 'node_modules')),
      ]);
      if (hasNodeModules && (manifestDir === null || pkgKind === 'project')) return dir;
      if (pkgKind === 'project' && manifestDir === null) manifestDir = dir;
      if (pkgKind === 'dialect-only' && dialectFallbackDir === null) {
        dialectFallbackDir = dir;
      }
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
    return manifestDir ?? dialectFallbackDir ?? startDir;
  }
  return app.getPath('temp');
}

/**
 * Pick the source input type (CommonJS vs
 * ESM). Saved extension wins for the explicit Node suffixes
 * (`.mjs` / `.mts` / `.cjs` / `.cts`), then we sniff the inline
 * source for syntax that cannot run in CommonJS, then fall back to
 * the nearest `package.json#type`. ESM uses `--input-type=module`
 * so static imports, `import.meta`, and top-level await work from a
 * Scratchpad tab without asking users to add a package.json.
 */
type NodeInputType = 'commonjs' | 'module';

function inputTypeFromFileExtension(filePath?: string): NodeInputType | null {
  if (!filePath) return null;
  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.mjs' || ext === '.mts') return 'module';
  if (ext === '.cjs' || ext === '.cts') return 'commonjs';
  return null;
}

async function packageTypeFromNearestPackageJson(
  startDir: string
): Promise<NodeInputType | null> {
  let dir = startDir;
  for (let depth = 0; depth < 8; depth += 1) {
    const pkgPath = path.join(dir, 'package.json');
    try {
      const raw = await readFile(pkgPath, 'utf-8');
      const json = JSON.parse(raw) as { type?: unknown };
      if (json.type === 'module') return 'module';
      if (json.type === 'commonjs') return 'commonjs';
      return null;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return null;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

async function pickInputType(
  cwd: string,
  source: string,
  filePath?: string
): Promise<NodeInputType> {
  const extensionInputType = inputTypeFromFileExtension(filePath);
  if (extensionInputType) return extensionInputType;
  // acorn loads with the first extensionless Node run, not with every launch.
  const { sourceLooksCommonJs, sourceRequiresModuleInput } = await import('../shared/nodeSourceMode');
  if (sourceRequiresModuleInput(source)) return 'module';
  if (sourceLooksCommonJs(source)) return 'commonjs';
  const packageStartDir = filePath ? path.dirname(filePath) : cwd;
  return (await packageTypeFromNearestPackageJson(packageStartDir)) ?? 'commonjs';
}

async function spawnNode(
  source: string,
  options: NodeRunOptions,
  signal: AbortSignal,
  nodeBinary = 'node'
): Promise<NodeRunResult> {
  const timeoutMs = clampTimeout(options.timeoutMs);
  const cwd = await resolveNodeCwd(options.filePath);
  if (signal.aborted) return stoppedNodeRunResult(options);
  const inputType = await pickInputType(cwd, source, options.filePath);
  if (signal.aborted) return stoppedNodeRunResult(options);
  const env = withBinaryDirOnPath(resolveNodeRunEnv(options.userEnv), nodeBinary);
  // Only expose the isolated scratchpad package cache when no project package.json owns this run.
  const hasProjectManifest = Boolean(
    options.filePath && (await pathExists(path.join(cwd, 'package.json')))
  );
  const scratchpadDir = resolveScratchpadPackagesDir();
  const scratchpadNodeModules = resolveScratchpadNodeModulesDir();
  let esmImportArgs: string[] = [];
  if (!hasProjectManifest && scratchpadDir && scratchpadNodeModules && (await pathExists(scratchpadNodeModules))) {
    const existingNodePath = typeof env.NODE_PATH === 'string' ? env.NODE_PATH.trim() : '';
    env.NODE_PATH = existingNodePath
      ? `${existingNodePath}${path.delimiter}${scratchpadNodeModules}`
      : scratchpadNodeModules;
    if (inputType === 'module') {
      // Keep cwd untouched so relative writes never touch the cache manifest.
      esmImportArgs = [`--import=${buildScratchpadEsmImportArg(scratchpadDir)}`];
    }
  }
  const markers = truncationMarkers(options.messages);
  // Windows searches the spawn cwd (the user's project) before PATH for a bare name.
  const nodeCommand =
    process.platform === 'win32' && !path.isAbsolute(nodeBinary)
      ? await resolveHostExecutable(['node.exe'], env, 'win32')
      : nodeBinary;
  if (signal.aborted) return stoppedNodeRunResult(options);
  if (nodeCommand === null) {
    return {
      ...invalidNodeRunResult('Node.js is not installed. Install it from https://nodejs.org'),
      kind: 'missing-binary',
      timeoutMs,
    };
  }

  // Decide between inline `-e` invocation and temp-file fallback.
  // Both paths use `spawn` — no shell, no string interpolation.
  let args: string[];
  let cleanupTempDir: string | null = null;
  if (Buffer.byteLength(source, 'utf-8') <= NODE_INLINE_CODE_MAX_BYTES) {
    // `--eval=` prevents Node from reading a leading `-` as an option;
    // `-e ''` avoids `--eval=` rejecting empty (e.g. type-only TS) source.
    args = [
      ...esmImportArgs,
      `--input-type=${inputType}`,
      ...(source.length === 0 ? ['-e', ''] : [`--eval=${source}`]),
    ];
  } else {
    // Guarded so a failed write (disk full, tmp unwritable) neither leaks
    // the just-created directory nor escapes as a raw IPC rejection — the
    // renderer expects a structured NodeRunResult on every path. Matches
    // the finally { rm } posture of the rust/go compilers.
    let tempDir: string | null = null;
    try {
      tempDir = stageNativeRunTempDir('lingua-node-');
      if (signal.aborted) {
        await cleanupNativeRunTempDir(tempDir);
        return stoppedNodeRunResult(options);
      }
      const ext = inputType === 'module' ? 'mjs' : 'cjs';
      const tempFile = path.join(tempDir, `entry.${ext}`);
      await writeFile(tempFile, source, 'utf-8');
      args = [...esmImportArgs, tempFile];
      cleanupTempDir = tempDir;
    } catch (err) {
      if (tempDir) {
        await cleanupNativeRunTempDir(tempDir);
      }
      if (signal.aborted) return stoppedNodeRunResult(options);
      const message = err instanceof Error ? err.message : String(err);
      return invalidNodeRunResult(
        `Failed to stage the run's temp entry file: ${message}`
      );
    }
  }

  // Interactive mode keeps stdin open so the renderer can stream further
  // input via `node:stdin-write`. Requires a runId to key the stream registry;
  // without one there is no way to route later writes, so it falls back to the
  // request/response close-immediately posture.
  const interactive = options.interactive === true && Boolean(options.runId);

  try {
    const run = await spawnNativeRun({
      command: nodeCommand,
      args,
      cwd,
      env,
      timeoutMs,
      killEscalationMs: KILL_ESCALATION_DELAY_MS,
      maxOutputBytes: MAX_NATIVE_STDERR_BYTES,
      stdoutTruncationMarker: markers.stdout,
      stderrTruncationMarker: markers.stderr,
      // Stdin forwarding — write when non-empty, then close so
      // `process.stdin` reads hit EOF. Interactive runs instead keep stdin
      // open and register the stream so a later `node:stdin-write` can reach it.
      stdin: {
        data: options.stdin,
        keepOpen: interactive,
        onStream:
          interactive && options.runId
            ? (stdin) => activeNodeStdins.set(options.runId!, stdin)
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

    return mapNodeRunResult(run, timeoutMs);
  } finally {
    // Also clean staging on early cancellation or an unexpected spawn error.
    if (cleanupTempDir) {
      await cleanupNativeRunTempDir(cleanupTempDir);
    }
  }
}

/**
 * Map the neutral `spawnNativeRun` result into a `NodeRunResult`. Owns
 * the runner-specific `kind` classification and the user-facing error
 * strings (timeout copy, exit-code fallback, ENOENT → missing-binary)
 * that tests pin verbatim.
 */
function mapNodeRunResult(
  run: SpawnNativeRunResult,
  timeoutMs: number
): NodeRunResult {
  if (run.spawnError) {
    // `error` fires on spawn failure (e.g. ENOENT when `node` is not on
    // PATH). We surface this as `missing-binary` so the renderer can
    // render the right copy. The detector usually catches this earlier,
    // but the race window can produce a detector cache hit followed by a
    // `node` removal — defense in depth.
    const message = run.spawnError.message || 'Failed to spawn node';
    const missing: NodeRunKind =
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

  // The timer-kill path wins ('timeout'); the user-stop path wins
  // ('stopped'). A non-zero exit without either kill path is a runtime
  // error.
  let kind: NodeRunKind = 'success';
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
    return DEFAULT_NODE_TIMEOUT_MS;
  }
  if (timeoutMs < 100) return 100;
  // Hard ceiling matches the runtimeTimeoutPresets `extended` (5 min).
  if (timeoutMs > 5 * 60 * 1000) return 5 * 60 * 1000;
  return Math.floor(timeoutMs);
}

function stoppedNodeRunResult(options: NodeRunOptions): NodeRunResult {
  return {
    kind: 'stopped', stdout: '', stderr: '', exitCode: -1, executionTime: 0,
    timeoutMs: clampTimeout(options.timeoutMs),
  };
}

async function runNodeCode(
  source: string,
  options: NodeRunOptions,
  owner?: WebContents
): Promise<NodeRunResult> {
  // Reserve the identity synchronously, before detection, cwd lookup or staging.
  // Reusing a live identity must never replace another child's Stop/stdin owner.
  if (options.runId && activeNodeRuns.has(options.runId)) {
    return invalidNodeRunResult('A Node run with this identity is already active.');
  }
  const { controller, release } = createNativeRunLifecycle(owner);
  const stop = () => controller.abort();
  if (options.runId) {
    activeNodeRuns.set(options.runId, stop);
    nodeRunOwners.set(options.runId, owner?.id);
  }
  try {
    if (controller.signal.aborted) return stoppedNodeRunResult(options);
    const detect = await detectNode(options.userEnv, false, controller.signal);
    if (controller.signal.aborted) return stoppedNodeRunResult(options);
    if (!detect.installed) {
      return {
        kind: detect.reason === 'check-failed' ? 'error' : 'missing-binary',
        stdout: '',
        stderr: detect.error ?? 'Node.js is not installed.',
        exitCode: -1,
        executionTime: 0,
        error: detect.error,
        timeoutMs: clampTimeout(options.timeoutMs),
      };
    }
    return await spawnNode(source, options, controller.signal, detect.binary ?? 'node');
  } finally {
    release();
    if (options.runId && activeNodeRuns.get(options.runId) === stop) {
      activeNodeRuns.delete(options.runId);
      activeNodeStdins.delete(options.runId);
      nodeRunOwners.delete(options.runId);
    }
  }
}

function stopNodeRun(runId: unknown, ownerId?: number): { stopped: boolean } {
  const normalizedRunId = normalizeRunId(runId);
  if (!normalizedRunId) return { stopped: false };
  const stop = activeNodeRuns.get(normalizedRunId);
  if (!stop || !ownsNodeRun(normalizedRunId, ownerId)) return { stopped: false };
  stop();
  return { stopped: true };
}

/**
 * Write a chunk to an interactive run's stdin. Returns
 * `{ written: false }` when the runId is unknown (run already finished,
 * or was not started interactively) so the renderer can drop the input
 * quietly instead of throwing.
 */
export function writeNodeStdin(
  runId: unknown,
  data: unknown,
  ownerId?: number
): { written: boolean } {
  const normalizedRunId = normalizeRunId(runId);
  if (!normalizedRunId || typeof data !== 'string') return { written: false };
  // Bound a single write so a renderer bug cannot balloon the child's stdin
  // buffer in main-process memory if the child never reads it.
  if (data.length > MAX_STDIN_WRITE_BYTES) return { written: false };
  const stream = activeNodeStdins.get(normalizedRunId);
  if (!stream || !ownsNodeRun(normalizedRunId, ownerId)) return { written: false };
  try {
    stream.write(data);
    return { written: true };
  } catch {
    // EPIPE / destroyed — the child exited between the lookup and write.
    return { written: false };
  }
}

/** Close an interactive run's stdin (sends EOF to the child). */
export function closeNodeStdin(runId: unknown, ownerId?: number): { closed: boolean } {
  const normalizedRunId = normalizeRunId(runId);
  if (!normalizedRunId) return { closed: false };
  const stream = activeNodeStdins.get(normalizedRunId);
  if (!stream || !ownsNodeRun(normalizedRunId, ownerId)) return { closed: false };
  try {
    stream.end();
  } catch {
    // Already closed — treat as success.
  }
  activeNodeStdins.delete(normalizedRunId);
  return { closed: true };
}

/** Register all Node-related IPC handlers. */
export function registerNodeJSHandlers(): void {
  typedHandle(
    'node:detect',
    async (_event, userEnv?: unknown, force?: unknown) =>
      detectNode(normalizeStringMap(userEnv), force === true)
  );
  typedHandle(
    'node:run',
    async (event, source: unknown, options?: unknown) => {
      if (typeof source !== 'string') {
        return invalidNodeRunResult('Node runner received invalid source.');
      }
      const normalized = normalizeNodeRunOptions(options);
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
      return runNodeCode(source, normalized, event.sender);
    }
  );
  typedHandle(
    'node:stop',
    async (event, runId?: unknown) =>
      stopNodeRun(runId, event.sender?.id)
  );
  typedHandle(
    'node:stdin-write',
    async (event, runId: string, data: string) =>
      writeNodeStdin(runId, data, event.sender?.id)
  );
  typedHandle(
    'node:stdin-close',
    async (event, runId: string) =>
      closeNodeStdin(runId, event.sender?.id)
  );
}
