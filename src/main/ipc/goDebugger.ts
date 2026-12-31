import { mkdtempSync, rmSync } from 'node:fs';
import { realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { WebContents } from 'electron';
import {
  MAX_GO_DEBUG_ARGS,
  MAX_GO_DEBUG_ARG_LENGTH,
  MAX_GO_DEBUG_BREAKPOINTS,
  MAX_GO_DEBUG_SOURCE_BYTES,
  MAX_GO_DEBUG_WATCHES,
  MAX_GO_DEBUG_WATCH_LENGTH,
  type GoDebuggerFailureReason,
  type GoDebuggerPauseFrame,
  type GoDebuggerResponse,
  type GoDebuggerStartRequest,
  type GoDebuggerStepCommand,
} from '../../shared/goDebugger';
import {
  GoDebugSession,
  resolveDelveBinary,
  type GoDebuggerTransition,
} from '../goDebugger';
import {
  GO_TOOLCHAIN_KEYS,
  buildNativeRunnerEnv,
  combinedAllowlist,
} from '../runners/nativeEnv';
import { spawnNativeRun } from '../runners/spawnNativeRun';
import { normalizeBoundedEnvMap } from '../runners/nativeRunRequest';
import { buildTempGoMod, goProbeTimeoutMs, goToolchainFailure, goToolchainOverride } from '../runners/toolchainVersions';
import { DapRefusedError } from '../debugger/dapClient';
import { stoppedResponse, type NativeDapOutput } from '../debugger/nativeDapSession';
import { resolveCapabilityPath } from './projectCapabilities';
import { typedHandle } from './typedHandle';
import { onOwnerReset } from '../runners/ownerReset';
import { DebuggerPreparationRegistry } from './debuggerPreparation';

interface GoDebuggerRecord {
  readonly id: string;
  readonly ownerId: number;
  readonly tabId: string;
  readonly tempDir: string;
  readonly session: GoDebugSession;
  breakpoints: Set<number>;
  watches: string[];
  paused: boolean;
  pauseReason: GoDebuggerPauseFrame['reason'];
  pauseGeneration: number;
  watchGeneration: number;
  stopOutput?: NativeDapOutput;
}

/** Go skips or rejects some file names, such as main_test.go, so the tab's name is not used. */
const STAGED_FILE_NAME = 'main.go';

const sessions = new Map<string, GoDebuggerRecord>();
const preparations = new DebuggerPreparationRegistry();
const observedOwners = new WeakSet<WebContents>();

function errorResponse(
  reason: GoDebuggerFailureReason,
  message?: string,
  details?: { output?: string; outputTruncated?: boolean }
): GoDebuggerResponse {
  return {
    kind: 'error',
    reason,
    ...(message ? { message: message.slice(0, 1_024) } : {}),
    ...(details?.output ? { output: details.output } : {}),
    ...(details?.outputTruncated ? { outputTruncated: true } : {}),
  };
}

function normalizeBreakpoints(value: unknown): number[] {
  if (!Array.isArray(value)) return [];
  return [
    ...new Set(
      value.filter(
        (line): line is number => typeof line === 'number' && Number.isInteger(line) && line > 0
      )
    ),
  ]
    .sort((left, right) => left - right)
    .slice(0, MAX_GO_DEBUG_BREAKPOINTS);
}

function normalizeWatches(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const watches: string[] = [];
  const seen = new Set<string>();
  for (const candidate of value) {
    if (typeof candidate !== 'string') continue;
    const expression = candidate.trim().slice(0, MAX_GO_DEBUG_WATCH_LENGTH);
    if (!expression || /[\r\n]/u.test(expression) || seen.has(expression)) continue;
    seen.add(expression);
    watches.push(expression);
    if (watches.length >= MAX_GO_DEBUG_WATCHES) break;
  }
  return watches;
}

function normalizeProgramArgs(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((candidate): candidate is string => typeof candidate === 'string')
    .slice(0, MAX_GO_DEBUG_ARGS)
    .map(candidate => candidate.slice(0, MAX_GO_DEBUG_ARG_LENGTH));
}

async function approvedWorkingDirectory(
  request: GoDebuggerStartRequest,
  signal: AbortSignal
): Promise<{ ok: true; cwd: string } | { ok: false }> {
  signal.throwIfAborted();
  if (request.rootId === undefined && request.relativePath === undefined) {
    return { ok: true, cwd: '' };
  }
  if (request.rootId === undefined || request.relativePath === undefined) return { ok: false };
  const resolved = await resolveCapabilityPath(request.rootId, request.relativePath, 'read');
  signal.throwIfAborted();
  if (!resolved.ok) return { ok: false };
  return { ok: true, cwd: path.dirname(resolved.absolutePath) };
}

async function removeRecord(record: GoDebuggerRecord, force = false): Promise<void> {
  if (sessions.get(record.id) === record) sessions.delete(record.id);
  record.session.terminate(force);
  await rm(record.tempDir, { recursive: true, force: true }).catch(() => undefined);
}

function disposeForOwner(ownerId: number): void {
  for (const record of [...sessions.values()]) {
    if (record.ownerId === ownerId) void removeRecord(record, true);
  }
}

function observeOwner(sender: WebContents): void {
  if (observedOwners.has(sender)) return;
  observedOwners.add(sender);
  onOwnerReset(sender, () => disposeForOwner(sender.id));
}

export function disposeGoDebuggerSessions(): void {
  preparations.disposeAll();
  for (const record of [...sessions.values()]) {
    sessions.delete(record.id);
    record.session.terminate(true);
    try {
      rmSync(record.tempDir, { recursive: true, force: true });
    } catch {
      // Best effort during process teardown; owner paths await cleanup.
    }
  }
}

function ownedRecord(ownerId: number, sessionId: unknown): GoDebuggerRecord | null {
  if (typeof sessionId !== 'string') return null;
  const record = sessions.get(sessionId);
  return record?.ownerId === ownerId ? record : null;
}

function pauseReason(
  transition: Extract<GoDebuggerTransition, { kind: 'stopped' }>,
  command?: GoDebuggerStepCommand,
  hasBreakpoints = true
): GoDebuggerPauseFrame['reason'] {
  if (/exception|panic|fatal/u.test(transition.reason)) return 'exception';
  if (transition.reason === 'entry' || (!command && !hasBreakpoints)) return 'step';
  return command && command !== 'continue' ? 'step' : 'user-breakpoint';
}

async function responseForTransition(
  record: GoDebuggerRecord,
  transition: GoDebuggerTransition,
  command?: GoDebuggerStepCommand
): Promise<GoDebuggerResponse> {
  if (transition.kind === 'finished') {
    // Stays registered while cleaning up, so a late breakpoint sync still finds its session.
    record.session.terminate();
    await rm(record.tempDir, { recursive: true, force: true }).catch(() => undefined);
    if (sessions.get(record.id) === record) sessions.delete(record.id);
    if (record.stopOutput) return stoppedResponse(record.id, record.stopOutput);
    const output = record.session.drainOutput();
    return {
      kind: 'finished',
      sessionId: record.id,
      output: output.output,
      ...(output.outputTruncated ? { outputTruncated: true } : {}),
    };
  }
  record.paused = true;
  record.pauseReason = pauseReason(transition, command, record.breakpoints.size > 0);
  record.pauseGeneration += 1;
  const frame = await record.session.inspect(record.tabId, record.watches, record.pauseReason);
  // A failed watch does not reject, so a Stop during the inspection can end up here.
  if (record.stopOutput) return stoppedResponse(record.id, record.stopOutput);
  const output = record.session.drainOutput();
  return {
    kind: 'paused',
    sessionId: record.id,
    frame,
    output: output.output,
    ...(output.outputTruncated ? { outputTruncated: true } : {}),
  };
}

export function classifyGoDebuggerStartFailure(
  error: unknown,
  platform: NodeJS.Platform = process.platform
): GoDebuggerFailureReason {
  const message = error instanceof Error ? error.message : String(error);
  if (
    platform === 'darwin' &&
    /initialized event timed out|launch timed out|developer mode|developer tools|operation not permitted|could not attach/iu.test(
      message
    )
  ) {
    return 'permission-required';
  }
  return 'command-failed';
}

// Always probe the `go` binary Delve itself will invoke under `env` so
// `go.mod` never requests a newer language version than Delve's Go binary.
async function resolveGoDebugVersion(
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
  signal: AbortSignal
): Promise<string | undefined> {
  const command = process.platform === 'win32' ? 'go.exe' : 'go';
  const probe = await spawnNativeRun({
    command,
    args: ['version'],
    env,
    signal,
    timeoutMs,
    killEscalationMs: 200,
    maxOutputBytes: 4_096,
    stdoutTruncationMarker: '',
    stderrTruncationMarker: '',
  });
  signal.throwIfAborted();
  if (probe.spawnError || probe.timedOut || probe.killed || probe.exitCode !== 0) {
    return undefined;
  }
  const version = probe.stdout.trim();
  return version || undefined;
}

async function startSession(owner: WebContents, rawRequest: unknown): Promise<GoDebuggerResponse> {
  if (!rawRequest || typeof rawRequest !== 'object' || Array.isArray(rawRequest)) {
    return errorResponse('invalid-request');
  }
  const request = rawRequest as GoDebuggerStartRequest;
  if (
    typeof request.tabId !== 'string' ||
    request.tabId.length === 0 ||
    typeof request.source !== 'string'
  ) {
    return errorResponse('invalid-request');
  }
  if (Buffer.byteLength(request.source, 'utf8') > MAX_GO_DEBUG_SOURCE_BYTES) {
    return errorResponse('source-too-large');
  }
  const breakpoints = normalizeBreakpoints(request.breakpoints);

  const preparation = preparations.reserve(owner, request.sessionId, id => sessions.has(id));
  if (!preparation) return errorResponse('invalid-request');
  const { id, signal } = preparation;
  let tempDir: string | null = null;
  let transferred = false;
  try {
    const approved = await approvedWorkingDirectory(request, signal);
    if (!approved.ok) return errorResponse('unapproved-path');
    signal.throwIfAborted();
    disposeForOwner(owner.id);

    tempDir = mkdtempSync(path.join(tmpdir(), 'lingua-go-debug-'));
    preparation.setCleanupPath(tempDir);
    tempDir = await realpath(tempDir);
    signal.throwIfAborted();
    const scriptPath = path.join(tempDir, STAGED_FILE_NAME);
    await writeFile(scriptPath, request.source, { encoding: 'utf8', mode: 0o600, signal });
    signal.throwIfAborted();

    const userEnv = normalizeBoundedEnvMap(request.userEnv);
    const env = buildNativeRunnerEnv(
      combinedAllowlist(GO_TOOLCHAIN_KEYS),
      userEnv,
      goToolchainOverride(userEnv)
    );
    const delve = await resolveDelveBinary(env, process.platform, signal);
    signal.throwIfAborted();
    if (!delve) {
      await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
      return errorResponse('binary-missing');
    }

    const goVersion = await resolveGoDebugVersion(env, goProbeTimeoutMs(userEnv), signal);
    const toolchainFailure = goVersion ? null : goToolchainFailure(userEnv);
    if (toolchainFailure) {
      await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
      return errorResponse('command-failed', toolchainFailure);
    }
    await writeFile(path.join(tempDir, 'go.mod'), buildTempGoMod('lingua_debug', goVersion), {
      encoding: 'utf8',
      mode: 0o600,
      signal,
    });
    signal.throwIfAborted();

    const session = new GoDebugSession({
      dlvPath: delve.command,
      scriptPath,
      programDir: tempDir,
      cwd: approved.cwd || tempDir,
      env,
      programArgs: normalizeProgramArgs(request.programArgs),
    });
    const record: GoDebuggerRecord = {
      id,
      ownerId: owner.id,
      tabId: request.tabId,
      tempDir,
      session,
      breakpoints: new Set(breakpoints),
      watches: normalizeWatches(request.watches),
      paused: false,
      pauseReason: breakpoints.length === 0 ? 'step' : 'user-breakpoint',
      pauseGeneration: 0,
      watchGeneration: 0,
    };
    sessions.set(id, record);
    transferred = true;
    preparation.finish();
    try {
      const transition = await session.start(breakpoints);
      return await responseForTransition(record, transition);
    } catch (error) {
      const output = session.drainOutput();
      const stopped = signal.aborted || sessions.get(id) !== record;
      await removeRecord(record, true);
      return stopped
        ? stoppedResponse(id, record.stopOutput ?? output)
        : errorResponse(
            classifyGoDebuggerStartFailure(error),
            error instanceof Error ? error.message : String(error),
            output
          );
    }
  } catch (error) {
    if (!transferred && tempDir) {
      await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
    }
    if (signal.aborted) return { kind: 'stopped', sessionId: id };
    return errorResponse(
      'command-failed',
      error instanceof Error ? error.message : 'Could not prepare Go debugger source'
    );
  } finally {
    preparation.finish();
  }
}

function isStepCommand(value: unknown): value is GoDebuggerStepCommand {
  return (
    value === 'continue' || value === 'step-over' || value === 'step-into' || value === 'step-out'
  );
}

async function runCommand(
  record: GoDebuggerRecord,
  command: GoDebuggerStepCommand
): Promise<GoDebuggerResponse> {
  try {
    record.paused = false;
    record.pauseGeneration += 1;
    return await responseForTransition(record, await record.session.command(command), command);
  } catch (error) {
    const output = record.session.drainOutput();
    const stopped = sessions.get(record.id) !== record;
    await removeRecord(record);
    if (stopped) return { kind: 'stopped', sessionId: record.id };
    return errorResponse('command-failed', error instanceof Error ? error.message : String(error), output);
  }
}

async function syncBreakpoints(
  record: GoDebuggerRecord,
  value: unknown
): Promise<GoDebuggerResponse> {
  const requested = normalizeBreakpoints(value);
  try {
    record.breakpoints = new Set(await record.session.setBreakpoints(requested));
    return { kind: 'synced', sessionId: record.id };
  } catch (error) {
    if (error instanceof DapRefusedError) record.breakpoints = new Set();
    // A finished program still has a command reply on its way with the last output.
    if (error instanceof DapRefusedError || record.session.hasFinished) {
      return { kind: 'synced', sessionId: record.id };
    }
    await removeRecord(record);
    return errorResponse('command-failed', error instanceof Error ? error.message : String(error));
  }
}

async function syncWatches(
  record: GoDebuggerRecord,
  value: unknown
): Promise<GoDebuggerResponse> {
  record.watches = normalizeWatches(value);
  const watchGeneration = ++record.watchGeneration;
  if (!record.paused) return { kind: 'synced', sessionId: record.id };
  const pauseGeneration = record.pauseGeneration;
  try {
    const frame = await record.session.inspect(record.tabId, record.watches, record.pauseReason);
    if (
      !record.paused ||
      pauseGeneration !== record.pauseGeneration ||
      watchGeneration !== record.watchGeneration
    ) {
      return { kind: 'synced', sessionId: record.id };
    }
    return {
      kind: 'paused',
      sessionId: record.id,
      frame,
      output: '',
    };
  } catch (error) {
    if (
      !record.paused ||
      pauseGeneration !== record.pauseGeneration ||
      watchGeneration !== record.watchGeneration
    ) {
      return { kind: 'synced', sessionId: record.id };
    }
    await removeRecord(record);
    return errorResponse('command-failed', error instanceof Error ? error.message : String(error));
  }
}

export function registerGoDebuggerHandlers(): void {
  typedHandle('debugger:go:start', async (event, request: unknown) => {
    observeOwner(event.sender);
    return startSession(event.sender, request);
  });
  typedHandle('debugger:go:command', async (event, sessionId: unknown, command: unknown) => {
    const record = ownedRecord(event.sender.id, sessionId);
    if (!record) return errorResponse('session-not-found');
    if (!isStepCommand(command)) return errorResponse('invalid-request');
    if (!record.paused) return errorResponse('invalid-request');
    return runCommand(record, command);
  });
  typedHandle('debugger:go:sync-breakpoints', async (event, sessionId: unknown, value: unknown) => {
    const record = ownedRecord(event.sender.id, sessionId);
    if (!record) return errorResponse('session-not-found');
    return syncBreakpoints(record, value);
  });
  typedHandle('debugger:go:sync-watches', async (event, sessionId: unknown, value: unknown) => {
    const record = ownedRecord(event.sender.id, sessionId);
    if (!record) return errorResponse('session-not-found');
    return syncWatches(record, value);
  });
  typedHandle('debugger:go:stop', async (event, sessionId: unknown) => {
    const preparingId = preparations.stop(event.sender.id, sessionId);
    if (preparingId) return { kind: 'stopped', sessionId: preparingId };
    const record = ownedRecord(event.sender.id, sessionId);
    if (!record) return errorResponse('session-not-found');
    record.stopOutput = record.session.drainOutput();
    await removeRecord(record);
    return stoppedResponse(record.id, record.stopOutput);
  });
}
