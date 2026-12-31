import { mkdtempSync, rmSync } from 'node:fs';
import { realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { WebContents } from 'electron';
import {
  MAX_RUST_DEBUG_ARGS,
  MAX_RUST_DEBUG_ARG_LENGTH,
  MAX_RUST_DEBUG_BREAKPOINTS,
  MAX_RUST_DEBUG_SOURCE_BYTES,
  MAX_RUST_DEBUG_WATCHES,
  MAX_RUST_DEBUG_WATCH_LENGTH,
  type RustDebuggerFailureReason,
  type RustDebuggerPauseFrame,
  type RustDebuggerResponse,
  type RustDebuggerStartRequest,
  type RustDebuggerStepCommand,
} from '../../shared/rustDebugger';
import {
  RustDebugSession,
  resolveLldbDapBinary,
  resolveRustCompiler,
  type RustDebuggerTransition,
} from '../rustDebugger';
import {
  RUST_TOOLCHAIN_KEYS,
  RUST_DEBUGGER_TOOLCHAIN_KEYS,
  buildNativeRunnerEnv,
  combinedAllowlist,
} from '../runners/nativeEnv';
import { DapRefusedError } from '../debugger/dapClient';
import { stoppedResponse, type NativeDapOutput } from '../debugger/nativeDapSession';
import { resolveCapabilityPath } from './projectCapabilities';
import { typedHandle } from './typedHandle';
import { onOwnerReset } from '../runners/ownerReset';
import { MAX_COMPILE_OUTPUT_BYTES } from '../../shared/runnerLimits';
import { truncateNativeOutputUtf8 } from '../runners/nativeOutputUtf8';
import { resolveRustEdition, sanitizeRustEditionPreference } from '../../shared/rustEdition';
import { DebuggerPreparationRegistry } from './debuggerPreparation';
import {
  DEFAULT_COMPILE_TRUNCATION_MARKER,
  normalizeBoundedEnvMap,
} from '../runners/nativeRunRequest';
import { spawnNativeRun } from '../runners/spawnNativeRun';

const RUST_COMPILE_TIMEOUT_MS = 60_000;
const RUST_COMPILE_KILL_ESCALATION_MS = 200;

interface RustDebuggerRecord {
  readonly id: string;
  readonly ownerId: number;
  readonly tabId: string;
  readonly tempDir: string;
  readonly session: RustDebugSession;
  breakpoints: Set<number>;
  watches: string[];
  paused: boolean;
  pauseReason: RustDebuggerPauseFrame['reason'];
  pauseGeneration: number;
  watchGeneration: number;
  stopOutput?: NativeDapOutput;
}

const sessions = new Map<string, RustDebuggerRecord>();
const preparations = new DebuggerPreparationRegistry();
const observedOwners = new WeakSet<WebContents>();

function errorResponse(
  reason: RustDebuggerFailureReason,
  message?: string,
  details?: { output?: string; outputTruncated?: boolean }
): RustDebuggerResponse {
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
    .slice(0, MAX_RUST_DEBUG_BREAKPOINTS);
}

function normalizeWatches(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const watches: string[] = [];
  const seen = new Set<string>();
  for (const candidate of value) {
    if (typeof candidate !== 'string') continue;
    const expression = candidate.trim().slice(0, MAX_RUST_DEBUG_WATCH_LENGTH);
    if (!expression || /[\r\n]/u.test(expression) || seen.has(expression)) continue;
    seen.add(expression);
    watches.push(expression);
    if (watches.length >= MAX_RUST_DEBUG_WATCHES) break;
  }
  return watches;
}

function normalizeProgramArgs(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((candidate): candidate is string => typeof candidate === 'string')
    .slice(0, MAX_RUST_DEBUG_ARGS)
    .map(candidate => candidate.slice(0, MAX_RUST_DEBUG_ARG_LENGTH));
}

function safeRustFileName(value: unknown): string {
  const base = typeof value === 'string' ? path.basename(value) : 'main.rs';
  const safe = base.replace(/[^a-zA-Z0-9_.-]/gu, '_').slice(0, 120);
  if (!safe || safe === '.' || safe === '..') return 'main.rs';
  return safe.toLowerCase().endsWith('.rs') ? safe : `${safe}.rs`;
}

async function approvedWorkingDirectory(
  request: RustDebuggerStartRequest,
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

async function removeRecord(record: RustDebuggerRecord, force = false): Promise<void> {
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

export function disposeRustDebuggerSessions(): void {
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

function ownedRecord(ownerId: number, sessionId: unknown): RustDebuggerRecord | null {
  if (typeof sessionId !== 'string') return null;
  const record = sessions.get(sessionId);
  return record?.ownerId === ownerId ? record : null;
}

function pauseReason(
  transition: Extract<RustDebuggerTransition, { kind: 'stopped' }>,
  command?: RustDebuggerStepCommand,
  hasBreakpoints = true
): RustDebuggerPauseFrame['reason'] {
  if (/exception|panic|fatal/u.test(transition.reason)) return 'exception';
  if (transition.reason === 'entry' || (!command && !hasBreakpoints)) return 'step';
  return command && command !== 'continue' ? 'step' : 'user-breakpoint';
}

async function responseForTransition(
  record: RustDebuggerRecord,
  transition: RustDebuggerTransition,
  command?: RustDebuggerStepCommand
): Promise<RustDebuggerResponse> {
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

export function classifyRustDebuggerStartFailure(
  error: unknown,
  platform: NodeJS.Platform = process.platform
): RustDebuggerFailureReason {
  const message = error instanceof Error ? error.message : String(error);
  if (
    platform === 'darwin' &&
    /initialized event timed out|launch timed out|developer mode|developer tools|operation not permitted|could not attach|not allowed to attach|attach failed/iu.test(
      message
    )
  ) {
    return 'permission-required';
  }
  return 'command-failed';
}

async function startSession(owner: WebContents, rawRequest: unknown): Promise<RustDebuggerResponse> {
  if (!rawRequest || typeof rawRequest !== 'object' || Array.isArray(rawRequest)) {
    return errorResponse('invalid-request');
  }
  const request = rawRequest as RustDebuggerStartRequest;
  if (
    typeof request.tabId !== 'string' ||
    request.tabId.length === 0 ||
    typeof request.source !== 'string'
  ) {
    return errorResponse('invalid-request');
  }
  if (Buffer.byteLength(request.source, 'utf8') > MAX_RUST_DEBUG_SOURCE_BYTES) {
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

    tempDir = mkdtempSync(path.join(tmpdir(), 'lingua-rust-debug-'));
    preparation.setCleanupPath(tempDir);
    tempDir = await realpath(tempDir);
    signal.throwIfAborted();
    const scriptPath = path.join(tempDir, safeRustFileName(request.fileName));
    await writeFile(scriptPath, request.source, { encoding: 'utf8', mode: 0o600, signal });
    signal.throwIfAborted();

    const userEnv = normalizeBoundedEnvMap(request.userEnv);
    const env = buildNativeRunnerEnv(
      combinedAllowlist([...RUST_TOOLCHAIN_KEYS, ...RUST_DEBUGGER_TOOLCHAIN_KEYS]),
      userEnv
    );
    const compiler = await resolveRustCompiler(env, process.platform, signal);
    signal.throwIfAborted();
    if (!compiler) {
      await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
      return errorResponse('rustc-missing');
    }
    const lldbDap = await resolveLldbDapBinary(env, process.platform, signal);
    signal.throwIfAborted();
    if (!lldbDap) {
      await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
      return errorResponse('lldb-dap-missing');
    }

    const binaryPath = path.join(
      tempDir,
      process.platform === 'win32' ? 'lingua-debug.exe' : 'lingua-debug'
    );
    const edition = resolveRustEdition(sanitizeRustEditionPreference(request.edition), compiler.version);
    const compiled = await spawnNativeRun({
      command: compiler.command,
      args: [
        '--edition',
        edition,
        '--crate-name',
        'lingua_debug',
        '-g',
        scriptPath,
        '-o',
        binaryPath,
      ],
      cwd: tempDir,
      env,
      signal,
      timeoutMs: RUST_COMPILE_TIMEOUT_MS,
      killEscalationMs: RUST_COMPILE_KILL_ESCALATION_MS,
      maxOutputBytes: MAX_COMPILE_OUTPUT_BYTES,
      stdoutTruncationMarker: DEFAULT_COMPILE_TRUNCATION_MARKER,
      stderrTruncationMarker: DEFAULT_COMPILE_TRUNCATION_MARKER,
    });
    signal.throwIfAborted();
    if (compiled.spawnError || compiled.timedOut || compiled.exitCode !== 0) {
      // Status lines go first so clipping capped compiler output cannot drop
      // the only explanation of a timeout or spawn failure.
      const raw = [
        compiled.spawnError?.message,
        compiled.timedOut ? `Rust compilation timed out after ${RUST_COMPILE_TIMEOUT_MS}ms` : '',
        compiled.stderr,
        compiled.stdout,
      ]
        .filter((value): value is string => typeof value === 'string' && value.length > 0)
        .join('\n');
      const outputTruncated =
        raw.includes(DEFAULT_COMPILE_TRUNCATION_MARKER) ||
        Buffer.byteLength(raw, 'utf8') > MAX_COMPILE_OUTPUT_BYTES;
      // stderr and stdout are each capped upstream, so their join can reach
      // twice the budget; bound the combined diagnostics in UTF-8 bytes too.
      const output = truncateNativeOutputUtf8(raw, MAX_COMPILE_OUTPUT_BYTES, DEFAULT_COMPILE_TRUNCATION_MARKER);
      await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
      return errorResponse('compile-failed', undefined, { output, outputTruncated });
    }

    const session = new RustDebugSession({
      lldbDapPath: lldbDap.command,
      scriptPath,
      binaryPath,
      cwd: approved.cwd || tempDir,
      env,
      programArgs: normalizeProgramArgs(request.programArgs),
    });
    const record: RustDebuggerRecord = {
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
      const stopped = sessions.get(id) !== record;
      await removeRecord(record, true);
      return stopped
        ? stoppedResponse(id, record.stopOutput ?? output)
        : errorResponse(
            classifyRustDebuggerStartFailure(error),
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
      error instanceof Error ? error.message : 'Could not prepare Rust debugger source'
    );
  } finally {
    preparation.finish();
  }
}

function isStepCommand(value: unknown): value is RustDebuggerStepCommand {
  return (
    value === 'continue' || value === 'step-over' || value === 'step-into' || value === 'step-out'
  );
}

async function runCommand(
  record: RustDebuggerRecord,
  command: RustDebuggerStepCommand
): Promise<RustDebuggerResponse> {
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
  record: RustDebuggerRecord,
  value: unknown
): Promise<RustDebuggerResponse> {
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
  record: RustDebuggerRecord,
  value: unknown
): Promise<RustDebuggerResponse> {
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

export function registerRustDebuggerHandlers(): void {
  typedHandle('debugger:rust:start', async (event, request: unknown) => {
    observeOwner(event.sender);
    return startSession(event.sender, request);
  });
  typedHandle('debugger:rust:command', async (event, sessionId: unknown, command: unknown) => {
    const record = ownedRecord(event.sender.id, sessionId);
    if (!record) return errorResponse('session-not-found');
    if (!isStepCommand(command)) return errorResponse('invalid-request');
    if (!record.paused) return errorResponse('invalid-request');
    return runCommand(record, command);
  });
  typedHandle('debugger:rust:sync-breakpoints', async (event, sessionId: unknown, value: unknown) => {
    const record = ownedRecord(event.sender.id, sessionId);
    if (!record) return errorResponse('session-not-found');
    return syncBreakpoints(record, value);
  });
  typedHandle('debugger:rust:sync-watches', async (event, sessionId: unknown, value: unknown) => {
    const record = ownedRecord(event.sender.id, sessionId);
    if (!record) return errorResponse('session-not-found');
    return syncWatches(record, value);
  });
  typedHandle('debugger:rust:stop', async (event, sessionId: unknown) => {
    const preparingId = preparations.stop(event.sender.id, sessionId);
    if (preparingId) return { kind: 'stopped', sessionId: preparingId };
    const record = ownedRecord(event.sender.id, sessionId);
    if (!record) return errorResponse('session-not-found');
    record.stopOutput = record.session.drainOutput();
    await removeRecord(record);
    return stoppedResponse(record.id, record.stopOutput);
  });
}
