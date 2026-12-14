/**
 * Go compilation IPC handler for the main process.
 *
 * Handles:
 * - Detecting local Go installation
 * - Compiling Go source code to WASM using GOOS=js GOARCH=wasm
 * - Locating wasm_exec.js from the Go installation
 *
 * The toolchain subprocess env is filtered through
 * `buildNativeRunnerEnv` so secrets in `process.env` cannot reach the
 * spawned `go build`. `GOOS=js` and `GOARCH=wasm` are runner-owned
 * overrides that the user env tier cannot shadow. Temp dirs use
 * `mkdtemp` for collision resistance, and compile output is capped at
 * 1 MiB before being surfaced to the renderer.
 */

import { typedHandle } from './ipc/typedHandle';
import type { WebContents } from 'electron';
import { createNativeRunLifecycle } from './runners/nativeRunLifecycle';
import { isNativeRunId, isStringRecord } from './runners/nativeRunRequest';
import { spawnNativeRun } from './runners/spawnNativeRun';
import { writeFile, readFile, stat } from 'node:fs/promises';
import { cleanupNativeRunTempDir, stageNativeRunTempDir } from './runners/nativeRunTempDirs';
import path from 'node:path';
import {
  MAX_COMPILE_OUTPUT_BYTES,
  MAX_GO_WASM_BYTES,
} from '../shared/runnerLimits';
import { truncateNativeOutputUtf8 } from './runners/nativeOutputUtf8';
import {
  GO_TOOLCHAIN_KEYS,
  buildNativeRunnerEnv,
  combinedAllowlist,
} from './runners/nativeEnv';
import type { GoCompileResult, GoDetectResult } from '../shared/nativeRuntimeTypes';
import {
  chooseToolchainBinary,
  chosenToolchainDisplayPath,
  clearChosenToolchainBinary,
  findToolchain,
  toolchainCandidates,
  toolchainSearchedPlaces,
  toolchainSpawnFailure,
  withBinaryDirOnPath,
  type ToolchainProbe,
} from './runners/toolchainBinary';
import { isHostEnvOnly } from './runners/nativeEnv';
import { buildTempGoMod, goProbeTimeoutMs, goToolchainFailure, goToolchainOverride, userGoToolchain } from './runners/toolchainVersions';

const WASM_EXEC_RELATIVE_PATHS = [
  ['lib', 'wasm', 'wasm_exec.js'],
  ['misc', 'wasm', 'wasm_exec.js'],
] as const;

const COMPILE_TRUNCATION_MARKER = '\n[Compile output truncated]';

function compileTruncationMarker(messages?: NativeRunnerMessages): string {
  return messages?.compileOutputTruncated
    ? `\n${messages.compileOutputTruncated}`
    : COMPILE_TRUNCATION_MARKER;
}

export function getWasmExecCandidatePaths(goRoot: string): string[] {
  return WASM_EXEC_RELATIVE_PATHS.map((segments) => path.join(goRoot, ...segments));
}

export async function readWasmExecJs(
  goRoot: string, signal?: AbortSignal, userToolchain = ''
): Promise<{ path: string; source: string }> {
  const checkedPaths: string[] = [];

  for (const candidatePath of getWasmExecCandidatePaths(goRoot)) {
    signal?.throwIfAborted();
    checkedPaths.push(candidatePath);

    try {
      const source = await readFile(candidatePath, 'utf-8');
      signal?.throwIfAborted();
      return { path: candidatePath, source };
    } catch (error) {
      const errorCode = (error as NodeJS.ErrnoException).code;
      if (errorCode === 'ENOENT') {
        continue;
      }

      // The message reaches the Console, so it names the file and the error code, never a local path.
      throw new Error(`Failed to read wasm_exec.js from the Go installation (${errorCode ?? 'unknown error'}).`, {
        cause: error,
      });
    }
  }

  // Toolchains that go downloads leave out misc/, the only place older versions keep this file.
  if (/^go\d/u.test(userToolchain)) {
    throw new Error(`GOTOOLCHAIN=${userToolchain} has no WebAssembly support file to run with. Use go1.24 or newer, or install that version.`);
  }
  throw new Error(
    `wasm_exec.js was not found in the Go installation (${checkedPaths.length} locations checked).`
  );
}

function resolveGoToolchainEnv(
  userEnv?: Record<string, string>
): NodeJS.ProcessEnv {
  return buildNativeRunnerEnv(
    combinedAllowlist(GO_TOOLCHAIN_KEYS),
    userEnv,
    goToolchainOverride(userEnv)
  );
}

/**
 * Session cache for the default-env probe. `go:compile` calls detect on
 * EVERY run, and the probe costs two spawns (`go version` + `go env
 * GOROOT`) — 40–160 ms of fixed latency per run, worse behind
 * rustup/asdf-style shims. Only successful detects are cached (and only
 * for the default env) so installing Go mid-session is still picked up
 * by the next run, matching the node-runner convention.
 */
let cachedGoDetect: { result: GoDetectResult; command: string } | null = null;
// Bumped by choose-binary so a detect that started earlier cannot cache the old binary.
let detectGeneration = 0;

const GO_OLDER_THAN_DETECTED = /go\.mod requires go >= /;

type GoDetection = GoDetectResult & { timedOut?: boolean; command?: string };

async function probeGo(
  command: string, env: NodeJS.ProcessEnv, timeoutMs: number, signal?: AbortSignal
): Promise<ToolchainProbe<GoDetectResult>> {
  const outputs: string[] = [];
  for (const args of [['version'], ['env', 'GOROOT']]) {
    if (signal?.aborted) return { kind: 'failed' };
    const probe = await spawnNativeRun({
      command, args, env: withBinaryDirOnPath(env, command), signal, timeoutMs, killEscalationMs: 200,
      maxOutputBytes: MAX_COMPILE_OUTPUT_BYTES,
      stdoutTruncationMarker: COMPILE_TRUNCATION_MARKER,
      stderrTruncationMarker: COMPILE_TRUNCATION_MARKER,
    });
    if (signal?.aborted || probe.killed) return { kind: 'failed' };
    if (probe.spawnError || probe.timedOut || probe.exitCode !== 0) {
      const missing = (probe.spawnError as NodeJS.ErrnoException | undefined)?.code === 'ENOENT';
      return missing ? { kind: 'missing' } : { kind: 'failed', timedOut: probe.timedOut };
    }
    outputs.push(probe.stdout.trim());
  }
  return { kind: 'found', value: { installed: true, version: outputs[0], goRoot: outputs[1] } };
}

/** Detect with the same process ownership as compilation. */
async function detectGo(userEnv?: Record<string, string>, signal?: AbortSignal): Promise<GoDetection> {
  const cacheable = isHostEnvOnly(userEnv);
  const generation = detectGeneration;
  if (signal?.aborted) return { installed: false, reason: 'check-failed' };
  if (cacheable && cachedGoDetect) return { ...cachedGoDetect.result, command: cachedGoDetect.command };
  const env = resolveGoToolchainEnv(userEnv);
  const found = await findToolchain(await toolchainCandidates('go'), (command) => probeGo(command, env, goProbeTimeoutMs(userEnv), signal), signal);
  if (signal?.aborted) return { installed: false, reason: 'check-failed' };
  if (found.kind === 'found') {
    if (cacheable && generation === detectGeneration) {
      cachedGoDetect = { result: found.value, command: found.command };
    }
    return { ...found.value, command: found.command };
  }
  return found.kind === 'missing'
    ? { installed: false, reason: 'missing', searched: toolchainSearchedPlaces('go'), error: 'Go is not installed. Install it from https://go.dev/dl/' }
    : {
        installed: false, reason: 'check-failed', timedOut: found.timedOut,
        error: goToolchainFailure(userEnv)
          ?? 'Go toolchain check failed. Detect again or inspect your local Go installation.',
      };
}

/** The renderer gets availability, never the absolute binary path. */
function publicGoDetection({ command: _command, goRoot: _goRoot, ...result }: GoDetection): GoDetectResult {
  return result;
}

async function verifyChosenGo(binary: string): Promise<string | null> {
  const probe = await probeGo(binary, resolveGoToolchainEnv(), goProbeTimeoutMs());
  return probe.kind === 'found' && probe.value.version?.startsWith('go version') ? probe.value.version : null;
}

/**
 * Build the env passed to `go build`.
 *
 * Contract:
 *  - Only allowlisted host keys flow through (`buildNativeRunnerEnv`).
 *  - User env layers on top.
 *  - `GOOS=js` and `GOARCH=wasm` own the WASM pipeline: they apply last and
 *    user env cannot shadow them.
 *  - `GOTOOLCHAIN` is `local` unless user env sets it, so the temporary
 *    `go.mod` directive never triggers a toolchain download on its own.
 */
export function resolveGoCompileEnv(
  userEnv?: Record<string, string>
): NodeJS.ProcessEnv {
  return buildNativeRunnerEnv(
    combinedAllowlist(GO_TOOLCHAIN_KEYS),
    userEnv,
    { GOOS: 'js', GOARCH: 'wasm', ...goToolchainOverride(userEnv) }
  );
}

const activeCompiles = new Map<string, { owner?: WebContents; controller: AbortController }>();
const stopped = (): GoCompileResult => ({ success: false, kind: 'stopped' });
const failed = (error: string): GoCompileResult => ({ success: false, kind: 'error', error });

async function compileGoToWasm(
  sourceCode: string, userEnv: Record<string, string> | undefined,
  messages: NativeRunnerMessages | undefined, runId: string | undefined,
  owner?: WebContents
): Promise<GoCompileResult> {
  if (runId && activeCompiles.has(runId)) return failed('A Go compile with this ID is already active.');
  const lifecycle = createNativeRunLifecycle(owner);
  const { controller } = lifecycle;
  const { signal } = controller;
  const active = { owner, controller };
  if (runId) activeCompiles.set(runId, active);
  let tempDir: string | undefined;
  let goVersion: string | undefined;
  try {
    const goInfo = await detectGo(userEnv, signal);
    if (signal.aborted) return stopped();
    if (goInfo.timedOut) return { success: false, kind: 'timeout', timeoutMs: goProbeTimeoutMs(userEnv) };
    if (!goInfo.installed || !goInfo.goRoot || !goInfo.command) return failed(goInfo.error ?? 'Go is not installed.');
    goVersion = goInfo.version;
    tempDir = stageNativeRunTempDir('lingua-go-');
    if (signal.aborted) return stopped();
    const wasmFile = path.join(tempDir, 'main.wasm');
    await writeFile(path.join(tempDir, 'main.go'), sourceCode, 'utf-8');
    if (signal.aborted) return stopped();
    const goMod = path.join(tempDir, 'go.mod');
    const build = async (command: string, version: string | undefined) => {
      await writeFile(goMod, buildTempGoMod('lingua_temp', version), 'utf-8');
      return spawnNativeRun({
        command, args: ['build', '-o', wasmFile, '.'], cwd: path.dirname(goMod),
        env: withBinaryDirOnPath(resolveGoCompileEnv(userEnv), command), signal, timeoutMs: 30_000, killEscalationMs: 200,
        maxOutputBytes: MAX_COMPILE_OUTPUT_BYTES,
        stdoutTruncationMarker: compileTruncationMarker(messages),
        stderrTruncationMarker: compileTruncationMarker(messages),
      });
    };
    let goRoot = goInfo.goRoot;
    let compiled = await build(goInfo.command, goInfo.version);
    if (compiled.exitCode !== 0 && GO_OLDER_THAN_DETECTED.test(compiled.stderr) && !signal.aborted) {
      // The go on PATH was switched to an older one after the cached probe.
      cachedGoDetect = null;
      const current = await detectGo(userEnv, signal);
      if (current.goRoot && current.command && current.version !== goInfo.version) {
        ({ goRoot, version: goVersion } = current);
        compiled = await build(current.command, current.version);
      }
    }
    if (signal.aborted || compiled.killed) return stopped();
    if (compiled.timedOut) return { success: false, kind: 'timeout', timeoutMs: 30_000, goVersion };
    if (compiled.spawnError) {
      // The cached binary vanished or lost its permissions; the next run detects again.
      cachedGoDetect = null;
      return { ...failed(toolchainSpawnFailure('Go compiler', compiled.spawnError)), goVersion };
    }
    if (compiled.exitCode !== 0) {
      return { ...failed(compiled.stderr || `Go compiler exited with code ${compiled.exitCode}`), goVersion };
    }
    const wasmStat = await stat(wasmFile);
    if (signal.aborted) return stopped();
    if (wasmStat.size > MAX_GO_WASM_BYTES) {
      return { ...failed(`Compiled Go WASM exceeded ${MAX_GO_WASM_BYTES} byte limit.`), goVersion };
    }
    const wasmBuffer = await readFile(wasmFile);
    if (signal.aborted) return stopped();
    // Preserve the typed-array IPC/worker transfer, not an expanded number[].
    const wasmBytes = new Uint8Array(wasmBuffer.buffer, wasmBuffer.byteOffset, wasmBuffer.byteLength);
    const { source: wasmExecJs } = await readWasmExecJs(goRoot, signal, userGoToolchain(userEnv));
    if (signal.aborted) return stopped();
    return { success: true, kind: 'success', wasmBytes, wasmExecJs, goVersion };
  } catch (error) {
    if (signal.aborted) return stopped();
    const message = error instanceof Error ? error.message : String(error);
    return { ...failed(truncateNativeOutputUtf8(message, MAX_COMPILE_OUTPUT_BYTES, compileTruncationMarker(messages))), goVersion };
  } finally {
    if (tempDir) await cleanupNativeRunTempDir(tempDir);
    if (runId && activeCompiles.get(runId) === active) activeCompiles.delete(runId);
    lifecycle.release();
  }
}


/** Validate wire values before probing, allocating files or spawning. */
export function registerGoHandlers(): void {
  typedHandle('go:detect', async (event, userEnv?: unknown) => {
    if (userEnv !== undefined && !isStringRecord(userEnv)) return { installed: false, reason: 'check-failed', error: 'Invalid Go environment.' };
    const lifecycle = createNativeRunLifecycle(event.sender);
    // Stop only cancels a compile, so a toolchain download waits for that step.
    const { GOTOOLCHAIN: _toolchain, ...env } = userEnv ?? {};
    try { return publicGoDetection(await detectGo(env, lifecycle.controller.signal)); }
    finally { lifecycle.release(); }
  });
  typedHandle('go:choose-binary', async (event) => {
    try { return await chooseToolchainBinary('go', event.sender, verifyChosenGo); }
    finally { cachedGoDetect = null; detectGeneration += 1; }
  });
  typedHandle('go:chosen-binary', async () => ({ path: await chosenToolchainDisplayPath('go') }));
  typedHandle('go:clear-binary', async () => {
    try { return { cleared: await clearChosenToolchainBinary('go') }; }
    finally { cachedGoDetect = null; detectGeneration += 1; }
  });
  typedHandle('go:compile', async (event, source: unknown, userEnv?: unknown, messages?: unknown, runId?: unknown) => {
    if (typeof source !== 'string') return failed('Go compiler received invalid source.');
    if ((userEnv !== undefined && !isStringRecord(userEnv))
      || (messages !== undefined && !isStringRecord(messages))
      || (runId !== undefined && !isNativeRunId(runId))) return failed('Invalid Go compile request.');
    return compileGoToWasm(source, userEnv, messages, runId, event.sender);
  });
  typedHandle('go:stop', async (event, runId: unknown) => {
    if (!isNativeRunId(runId)) return { stopped: false };
    const active = activeCompiles.get(runId);
    if (!active || active.owner !== event.sender) return { stopped: false };
    active.controller.abort();
    return { stopped: true };
  });
}
