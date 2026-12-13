/**
 * Main-process ownership for project-scoped pseudoterminal sessions.
 *
 * A terminal is deliberately more privileged than Lingua's worker runners:
 * it is the user's real login shell and can reach anything that OS user can.
 * Main therefore accepts only an already-resolved project capability, limits
 * sessions and payload sizes, filters inherited environment variables, and
 * tears sessions down with their root capability or renderer owner.
 */

import { constants as fsConstants } from 'node:fs';
import { access } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import type { IPty, IPtyForkOptions } from 'node-pty';
import type {
  ProjectTerminalDataEvent,
  ProjectTerminalExitEvent,
  ProjectTerminalStartResult,
} from '../shared/projectTerminal';
import {
  PROJECT_TERMINAL_FLOW_HIGH_WATERMARK_CHARS,
  PROJECT_TERMINAL_FLOW_LOW_WATERMARK_CHARS,
} from '../shared/projectTerminal';
import {
  buildNativeRunnerEnv,
  combinedAllowlist,
} from './runners/nativeEnv';
import { killPidTree, taskkillTreeThen } from '../shared/processTree';

const MIN_COLUMNS = 2;
const MAX_COLUMNS = 500;
const MIN_ROWS = 2;
const MAX_ROWS = 300;
const MAX_SESSIONS_PER_OWNER = 4;
const MAX_INPUT_CHARS = 64 * 1024;
const PTY_KILL_ESCALATION_MS = 500;
const OUTPUT_COALESCE_MS = 8;
const OUTPUT_COALESCE_MAX_CHARS = 32 * 1024;
// node-pty drops what a paused PTY still buffers 200 ms after the shell exits.
const PAUSED_EXIT_POLL_MS = 25;
const MAX_ACK_CHARS = 4 * 1024 * 1024;

interface ProjectShell {
  readonly executable: string;
  readonly args: readonly string[];
  readonly name: string;
}

interface ProjectTerminalCallbacks {
  readonly onData: (event: ProjectTerminalDataEvent) => void;
  readonly onExit: (event: ProjectTerminalExitEvent) => void;
}

interface ProjectTerminalRuntimeOptions {
  readonly platform?: NodeJS.Platform;
  readonly hostEnv?: NodeJS.ProcessEnv;
  readonly spawn?: (
    file: string,
    args: string[] | string,
    options: IPtyForkOptions
  ) => IPty;
}

interface ActiveProjectTerminal {
  readonly sessionId: string;
  readonly rootId: string;
  readonly ownerId: number;
  readonly platform: NodeJS.Platform;
  readonly process: IPty;
  readonly callbacks: ProjectTerminalCallbacks;
  exited: boolean;
  processExited: boolean;
  killEscalationTimer?: ReturnType<typeof setTimeout>;
  exitWaiters: Array<() => void>;
  coalesceChunks: string[];
  coalesceChars: number;
  coalesceTimer?: ReturnType<typeof setTimeout>;
  unackedChars: number;
  paused: boolean;
  pausedExitPoll?: ReturnType<typeof setInterval>;
  // Seen dead by the paused-exit poll; node-pty fires onExit only once the PTY is drained.
  shellGone?: boolean;
}

const sessions = new Map<string, ActiveProjectTerminal>();
// Starts await shell lookup and the node-pty import; reserve their slots up front.
const pendingStarts = new Map<number, number>();
const pendingStartsByRoot = new Map<string, number>();
const ownerGenerations = new Map<number, number>();
const rootGenerations = new Map<string, number>();
const activeEscalationTimers = new Set<ReturnType<typeof setTimeout>>();
const activeCoalesceTimers = new Set<ReturnType<typeof setTimeout>>();
const activePausedExitPolls = new Set<ReturnType<typeof setInterval>>();
// POSIX group SIGKILLs still owed; quit runs them before app.exit beats the unref'd timer.
const pendingGroupKills = new Set<() => void>();
let shutdownGeneration = 0;

function isValidDimension(
  value: unknown,
  minimum: number,
  maximum: number
): value is number {
  return Number.isInteger(value) && Number(value) >= minimum && Number(value) <= maximum;
}

async function isExecutable(filePath: string, platform: NodeJS.Platform): Promise<boolean> {
  try {
    await access(filePath, platform === 'win32' ? fsConstants.F_OK : fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Resolve only an absolute OS/user-configured shell, never from project cwd. */
export async function resolveProjectShell(
  platform: NodeJS.Platform = process.platform,
  hostEnv: NodeJS.ProcessEnv = process.env
): Promise<ProjectShell | null> {
  const candidates: string[] = [];
  if (platform === 'win32') {
    if (typeof hostEnv.COMSPEC === 'string' && path.isAbsolute(hostEnv.COMSPEC)) {
      candidates.push(hostEnv.COMSPEC);
    }
    if (typeof hostEnv.SYSTEMROOT === 'string' && path.isAbsolute(hostEnv.SYSTEMROOT)) {
      candidates.push(path.join(hostEnv.SYSTEMROOT, 'System32', 'cmd.exe'));
    }
  } else {
    if (typeof hostEnv.SHELL === 'string' && path.isAbsolute(hostEnv.SHELL)) {
      candidates.push(hostEnv.SHELL);
    }
    candidates.push(...(platform === 'darwin' ? ['/bin/zsh', '/bin/bash', '/bin/sh'] : ['/bin/bash', '/bin/sh']));
  }

  for (const executable of [...new Set(candidates)]) {
    if (!(await isExecutable(executable, platform))) continue;
    const name = path.basename(executable);
    const loginShells = new Set(['bash', 'fish', 'ksh', 'sh', 'zsh']);
    return {
      executable,
      args: platform !== 'win32' && loginShells.has(name) ? ['-l'] : [],
      name,
    };
  }
  return null;
}

/** Build a useful shell environment without forwarding inherited secrets. */
export function buildProjectTerminalEnv(
  platform: NodeJS.Platform = process.platform,
  hostEnv: NodeJS.ProcessEnv = process.env
): Record<string, string> {
  const keys = combinedAllowlist(
    ['USER', 'LOGNAME', 'LC_ALL', 'LC_CTYPE', 'SHELL', 'COMSPEC'],
    platform
  );
  return buildNativeRunnerEnv(
    keys,
    undefined,
    {
      TERM: 'xterm-256color',
      COLORTERM: 'truecolor',
      TERM_PROGRAM: 'Lingua',
    },
    hostEnv
  ) as Record<string, string>;
}

function ownerSessionCount(ownerId: number): number {
  let count = 0;
  for (const session of sessions.values()) {
    if (session.ownerId === ownerId) count += 1;
  }
  return count;
}

function clearCoalesceTimer(session: ActiveProjectTerminal): void {
  if (!session.coalesceTimer) return;
  clearTimeout(session.coalesceTimer);
  activeCoalesceTimers.delete(session.coalesceTimer);
  session.coalesceTimer = undefined;
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function resumeSessionPty(session: ActiveProjectTerminal): void {
  if (session.pausedExitPoll) {
    clearInterval(session.pausedExitPoll);
    activePausedExitPolls.delete(session.pausedExitPoll);
    session.pausedExitPoll = undefined;
  }
  if (!session.paused) return;
  session.paused = false;
  try {
    session.process.resume();
  } catch {
    // The PTY can exit right before resume().
  }
}

function pauseSessionPty(session: ActiveProjectTerminal): void {
  session.paused = true;
  try {
    session.process.pause();
  } catch {
    // The PTY can exit right before pause().
  }
  const pid = session.process.pid;
  if (typeof pid !== 'number' || pid <= 0) return;
  // Drain once the shell is gone so its last output is read before node-pty closes the PTY.
  const poll = setInterval(() => {
    if (isPidAlive(pid)) return;
    session.shellGone = true;
    resumeSessionPty(session);
  }, PAUSED_EXIT_POLL_MS);
  poll.unref?.();
  session.pausedExitPoll = poll;
  activePausedExitPolls.add(poll);
}

function emitOutput(session: ActiveProjectTerminal, data: string): void {
  if (data.length === 0 || session.exited || sessions.get(session.sessionId) !== session) {
    return;
  }
  session.unackedChars += data.length;
  // Once the shell is gone, its remaining output drains without pausing again.
  if (
    !session.paused &&
    !session.processExited &&
    !session.shellGone &&
    session.unackedChars >= PROJECT_TERMINAL_FLOW_HIGH_WATERMARK_CHARS
  ) {
    pauseSessionPty(session);
  }
  session.callbacks.onData({ sessionId: session.sessionId, data });
}

function flushBufferedOutput(session: ActiveProjectTerminal): void {
  if (session.coalesceChunks.length === 0) return;
  const payload =
    session.coalesceChunks.length === 1
      ? session.coalesceChunks[0]!
      : session.coalesceChunks.join('');
  session.coalesceChunks = [];
  session.coalesceChars = 0;
  emitOutput(session, payload);
}

function armCoalesceWindow(session: ActiveProjectTerminal): void {
  if (session.coalesceTimer || session.exited) return;
  const timer = setTimeout(() => {
    activeCoalesceTimers.delete(timer);
    if (session.coalesceTimer === timer) {
      session.coalesceTimer = undefined;
    }
    if (session.exited || sessions.get(session.sessionId) !== session) return;
    if (session.coalesceChunks.length > 0) {
      flushBufferedOutput(session);
      armCoalesceWindow(session);
    }
  }, OUTPUT_COALESCE_MS);
  timer.unref?.();
  session.coalesceTimer = timer;
  activeCoalesceTimers.add(timer);
}

function queueSessionOutput(session: ActiveProjectTerminal, data: string): void {
  if (data.length === 0 || session.exited || sessions.get(session.sessionId) !== session) {
    return;
  }
  // Leading-edge flush while idle keeps interactive typing echo at zero added latency.
  if (!session.coalesceTimer && session.coalesceChunks.length === 0) {
    emitOutput(session, data);
    armCoalesceWindow(session);
    return;
  }
  session.coalesceChunks.push(data);
  session.coalesceChars += data.length;
  if (session.coalesceChars >= OUTPUT_COALESCE_MAX_CHARS) {
    flushBufferedOutput(session);
    return;
  }
  armCoalesceWindow(session);
}

function terminateSessionProcess(
  session: ActiveProjectTerminal,
  reason: Exclude<ProjectTerminalExitEvent['reason'], 'exited'>
): Promise<void> | null {
  if (session.exited) return null;
  session.exited = true;
  clearCoalesceTimer(session);
  session.coalesceChunks = [];
  session.coalesceChars = 0;
  sessions.delete(session.sessionId);
  // A paused ConPTY can block kill() until its output is read, so drain before stopping.
  resumeSessionPty(session);
  const pid = typeof session.process.pid === 'number' && session.process.pid > 0 ? session.process.pid : undefined;
  let exitPromise: Promise<void> | null = null;
  const isWin = session.platform === 'win32';
  if (isWin) {
    // On Windows, run taskkill /T before pty.kill() so parent-child ancestry stays intact.
    if (pid !== undefined && !session.processExited) {
      // node-pty closes the conpty only from kill(), so it runs whatever taskkill reports.
      taskkillTreeThen(pid, () => session.process.kill());
      exitPromise = new Promise<void>(resolve => {
        session.exitWaiters.push(() => resolve());
        const timer = setTimeout(() => {
          activeEscalationTimers.delete(timer);
          session.killEscalationTimer = undefined;
          if (!session.processExited) {
            killPidTree(pid, 'SIGKILL', () => session.process.kill('SIGKILL'), session.platform);
          }
          resolve();
        }, PTY_KILL_ESCALATION_MS);
        timer.unref?.();
        session.killEscalationTimer = timer;
        activeEscalationTimers.add(timer);
      });
    } else if (!session.processExited) {
      try {
        session.process.kill();
      } catch {
        // Already exited.
      }
    }
  } else {
    // POSIX: send SIGHUP via pty.kill() first so job-control shells forward hangup to their jobs.
    try {
      session.process.kill();
    } catch {
      // The PTY may already have exited between the map lookup and kill.
    }
    if (pid !== undefined) {
      killPidTree(pid, 'SIGTERM', undefined, session.platform);
      exitPromise = new Promise<void>(resolve => {
        const escalate = () => {
          if (!pendingGroupKills.delete(escalate)) return;
          clearTimeout(timer);
          activeEscalationTimers.delete(timer);
          session.killEscalationTimer = undefined;
          // Signal the process group even if the shell exited so surviving group members do not leak.
          try {
            process.kill(-pid, 'SIGKILL');
          } catch {
            // Group already gone (ESRCH).
          }
          if (!session.processExited) {
            try {
              session.process.kill('SIGKILL');
            } catch {
              // Already exited.
            }
          }
          resolve();
        };
        pendingGroupKills.add(escalate);
        const timer = setTimeout(escalate, PTY_KILL_ESCALATION_MS);
        timer.unref?.();
        session.killEscalationTimer = timer;
        activeEscalationTimers.add(timer);
        if (session.processExited) {
          resolve();
        } else {
          session.exitWaiters.push(() => resolve());
        }
      });
    }
  }
  session.callbacks.onExit({
    sessionId: session.sessionId,
    exitCode: null,
    signal: null,
    reason,
  });
  return exitPromise ?? Promise.resolve();
}

function killSession(
  session: ActiveProjectTerminal,
  reason: Exclude<ProjectTerminalExitEvent['reason'], 'exited'>
): boolean {
  return terminateSessionProcess(session, reason) !== null;
}

export async function startProjectTerminal(
  rootId: string,
  rootPath: string,
  ownerId: number,
  columns: unknown,
  rows: unknown,
  callbacks: ProjectTerminalCallbacks,
  options: ProjectTerminalRuntimeOptions = {}
): Promise<ProjectTerminalStartResult> {
  if (
    !isValidDimension(columns, MIN_COLUMNS, MAX_COLUMNS) ||
    !isValidDimension(rows, MIN_ROWS, MAX_ROWS)
  ) {
    return { ok: false, reason: 'invalid-dimensions' };
  }
  const pending = pendingStarts.get(ownerId) ?? 0;
  if (ownerSessionCount(ownerId) + pending >= MAX_SESSIONS_PER_OWNER) {
    return { ok: false, reason: 'session-limit' };
  }
  pendingStarts.set(ownerId, pending + 1);
  pendingStartsByRoot.set(rootId, (pendingStartsByRoot.get(rootId) ?? 0) + 1);
  const ownerGeneration = ownerGenerations.get(ownerId) ?? 0;
  const rootGeneration = rootGenerations.get(rootId) ?? 0;
  const globalGeneration = shutdownGeneration;
  try {
    return await spawnProjectTerminal(
      rootId,
      rootPath,
      ownerId,
      columns,
      rows,
      callbacks,
      options,
      ownerGeneration,
      rootGeneration,
      globalGeneration
    );
  } finally {
    // A generation outlives its last pending start only: a start still in
    // flight compares against it to learn its owner or root was reset meanwhile.
    const remaining = (pendingStarts.get(ownerId) ?? 1) - 1;
    if (remaining > 0) pendingStarts.set(ownerId, remaining);
    else {
      pendingStarts.delete(ownerId);
      ownerGenerations.delete(ownerId);
    }
    const remainingRoot = (pendingStartsByRoot.get(rootId) ?? 1) - 1;
    if (remainingRoot > 0) pendingStartsByRoot.set(rootId, remainingRoot);
    else {
      pendingStartsByRoot.delete(rootId);
      rootGenerations.delete(rootId);
    }
  }
}

async function spawnProjectTerminal(
  rootId: string,
  rootPath: string,
  ownerId: number,
  columns: number,
  rows: number,
  callbacks: ProjectTerminalCallbacks,
  options: ProjectTerminalRuntimeOptions,
  ownerGeneration: number,
  rootGeneration: number,
  globalGeneration: number
): Promise<ProjectTerminalStartResult> {
  const platform = options.platform ?? process.platform;
  const hostEnv = options.hostEnv ?? process.env;
  const shell = await resolveProjectShell(platform, hostEnv);
  if (!shell) return { ok: false, reason: 'shell-not-found' };

  let spawn = options.spawn;
  if (!spawn) {
    try {
      const nodePty = await import('node-pty');
      spawn = nodePty.spawn;
    } catch {
      return { ok: false, reason: 'spawn-failed' };
    }
  }

  // The owner, root, or app shut down while this start was awaiting.
  if (
    (ownerGenerations.get(ownerId) ?? 0) !== ownerGeneration ||
    (rootGenerations.get(rootId) ?? 0) !== rootGeneration ||
    shutdownGeneration !== globalGeneration
  ) {
    return { ok: false, reason: 'spawn-failed' };
  }

  const sessionId = randomUUID();
  try {
    const terminal = spawn(shell.executable, [...shell.args], {
      name: 'xterm-256color',
      cols: columns,
      rows,
      cwd: rootPath,
      env: buildProjectTerminalEnv(platform, hostEnv),
    });
    const session: ActiveProjectTerminal = {
      sessionId,
      rootId,
      ownerId,
      platform,
      process: terminal,
      callbacks,
      exited: false,
      processExited: false,
      exitWaiters: [],
      coalesceChunks: [],
      coalesceChars: 0,
      unackedChars: 0,
      paused: false,
    };
    sessions.set(sessionId, session);
    terminal.onData(data => {
      queueSessionOutput(session, data);
    });
    terminal.onExit(({ exitCode, signal }) => {
      session.processExited = true;
      clearCoalesceTimer(session);
      resumeSessionPty(session);
      if (session.platform === 'win32' && session.killEscalationTimer) {
        clearTimeout(session.killEscalationTimer);
        activeEscalationTimers.delete(session.killEscalationTimer);
        session.killEscalationTimer = undefined;
      }
      for (const resolve of session.exitWaiters.splice(0)) resolve();
      if (session.exited) return;
      flushBufferedOutput(session);
      session.exited = true;
      sessions.delete(sessionId);
      callbacks.onExit({
        sessionId,
        exitCode,
        signal: signal ?? null,
        reason: 'exited',
      });
    });
    return { ok: true, sessionId, shellName: shell.name };
  } catch {
    return { ok: false, reason: 'spawn-failed' };
  }
}

export function writeProjectTerminal(
  sessionId: unknown,
  ownerId: number,
  data: unknown
): boolean {
  if (
    typeof sessionId !== 'string' ||
    typeof data !== 'string' ||
    data.length === 0 ||
    data.length > MAX_INPUT_CHARS
  ) {
    return false;
  }
  const session = sessions.get(sessionId);
  if (!session || session.ownerId !== ownerId || session.exited) return false;
  try {
    session.process.write(data);
    return true;
  } catch {
    // The PTY can exit between the ownership lookup and the write call.
    return false;
  }
}

export function resizeProjectTerminal(
  sessionId: unknown,
  ownerId: number,
  columns: unknown,
  rows: unknown
): boolean {
  if (
    typeof sessionId !== 'string' ||
    !isValidDimension(columns, MIN_COLUMNS, MAX_COLUMNS) ||
    !isValidDimension(rows, MIN_ROWS, MAX_ROWS)
  ) {
    return false;
  }
  const session = sessions.get(sessionId);
  if (!session || session.ownerId !== ownerId || session.exited) return false;
  try {
    session.process.resize(columns, rows);
    return true;
  } catch {
    return false;
  }
}

export function ackProjectTerminal(
  sessionId: unknown,
  ownerId: number,
  charCount: unknown
): boolean {
  if (
    typeof sessionId !== 'string' ||
    typeof charCount !== 'number' ||
    !Number.isInteger(charCount) ||
    charCount <= 0 ||
    charCount > MAX_ACK_CHARS
  ) {
    return false;
  }
  const session = sessions.get(sessionId);
  if (!session || session.ownerId !== ownerId || session.exited) return false;
  session.unackedChars = Math.max(0, session.unackedChars - charCount);
  if (session.paused && session.unackedChars <= PROJECT_TERMINAL_FLOW_LOW_WATERMARK_CHARS) {
    resumeSessionPty(session);
  }
  return true;
}

export function stopProjectTerminal(sessionId: unknown, ownerId: number): boolean {
  if (typeof sessionId !== 'string') return false;
  const session = sessions.get(sessionId);
  if (!session || session.ownerId !== ownerId) return false;
  return killSession(session, 'stopped');
}

export function disposeProjectTerminalSessionsForRoot(rootId: string): number {
  if ((pendingStartsByRoot.get(rootId) ?? 0) > 0) {
    rootGenerations.set(rootId, (rootGenerations.get(rootId) ?? 0) + 1);
  }
  const owned = [...sessions.values()].filter(session => session.rootId === rootId);
  for (const session of owned) killSession(session, 'root-revoked');
  return owned.length;
}

export function disposeProjectTerminalSessionsForOwner(ownerId: number): number {
  if ((pendingStarts.get(ownerId) ?? 0) > 0) {
    ownerGenerations.set(ownerId, (ownerGenerations.get(ownerId) ?? 0) + 1);
  }
  const owned = [...sessions.values()].filter(session => session.ownerId === ownerId);
  for (const session of owned) killSession(session, 'owner-destroyed');
  return owned.length;
}

export async function disposeProjectTerminalSessions(): Promise<void> {
  shutdownGeneration += 1;
  const waiters: Promise<void>[] = [];
  for (const session of [...sessions.values()]) {
    const wait = terminateSessionProcess(session, 'app-quit');
    if (wait) waiters.push(wait);
  }
  await Promise.allSettled(waiters);
  // A shell that exited promptly leaves its group escalation on an unref'd timer.
  for (const escalate of [...pendingGroupKills]) escalate();
}

export function _resetProjectTerminalSessionsForTests(): void {
  for (const session of [...sessions.values()]) {
    session.exited = true;
    session.processExited = true;
    sessions.delete(session.sessionId);
    for (const resolve of session.exitWaiters.splice(0)) resolve();
  }
  for (const timer of activeEscalationTimers) clearTimeout(timer);
  activeEscalationTimers.clear();
  for (const timer of activeCoalesceTimers) clearTimeout(timer);
  activeCoalesceTimers.clear();
  for (const poll of activePausedExitPolls) clearInterval(poll);
  activePausedExitPolls.clear();
  pendingGroupKills.clear();
  pendingStarts.clear();
  pendingStartsByRoot.clear();
  ownerGenerations.clear();
  rootGenerations.clear();
  shutdownGeneration = 0;
}
