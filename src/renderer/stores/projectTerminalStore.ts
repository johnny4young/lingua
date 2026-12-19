/** Transient renderer control state for up to 4 project-scoped terminal sessions. */

import { create } from 'zustand';
import type { RootId } from '../../shared/fs/brandedIds';
import type {
  ProjectTerminalExitEvent,
  ProjectTerminalStartFailureReason,
} from '../../shared/projectTerminal';
import { useNativeExecutionGateStore } from './nativeExecutionGateStore';
import {
  DEFAULT_TERMINAL_STREAM_KEY,
  projectTerminalStream,
} from './projectTerminalStream';
import { useSettingsStore } from './settingsStore';

export const MAX_PROJECT_TERMINAL_SESSIONS = 4;

export interface ProjectTerminalBinding {
  readonly rootId: RootId;
  readonly projectName: string;
}

type ProjectTerminalSessionStatus = 'starting' | 'running' | 'exited' | 'error';

type ProjectTerminalStatus = 'idle' | 'unavailable' | ProjectTerminalSessionStatus;

export interface ProjectTerminalSession {
  /** Stable renderer tab and stream key (persists across exit and restart). */
  readonly id: string;
  /** 1-based monotonic display index within the open project. */
  readonly number: number;
  readonly status: ProjectTerminalSessionStatus;
  /** Native main-process PTY session id while starting/running; null after exit or error. */
  readonly sessionId: string | null;
  readonly shellName: string | null;
  readonly exit: ProjectTerminalExitEvent | null;
  readonly error: ProjectTerminalStartFailureReason | null;
}

export interface ProjectTerminalSummary {
  readonly runningCount: number;
  readonly mountedCount: number;
  readonly primaryShell: string | null;
}

interface ProjectTerminalState {
  readonly rootId: RootId | null;
  readonly projectName: string | null;
  readonly sessions: readonly ProjectTerminalSession[];
  readonly activeSessionId: string | null;
  // Mirrors of the active session so existing single-session selectors remain coherent.
  readonly status: ProjectTerminalStatus;
  readonly sessionId: string | null;
  readonly shellName: string | null;
  readonly exit: ProjectTerminalExitEvent | null;
  readonly error: ProjectTerminalStartFailureReason | null;
  start: (
    binding: ProjectTerminalBinding,
    columns: number,
    rows: number
  ) => Promise<void>;
  createSession: (
    binding: ProjectTerminalBinding,
    columns: number,
    rows: number
  ) => Promise<void>;
  selectSession: (tabId: string) => void;
  write: (data: string, tabId?: string) => void;
  resize: (columns: number, rows: number, tabId?: string) => void;
  ack: (charCount: number, tabId?: string) => void;
  stop: (tabId?: string) => Promise<void>;
  closeSession: (tabId: string) => Promise<void>;
  restartSession: (
    tabId: string,
    binding: ProjectTerminalBinding,
    columns: number,
    rows: number
  ) => Promise<void>;
  clearBuffer: (tabId?: string) => void;
  reset: (binding?: ProjectTerminalBinding) => void;
}

let listenersAttached = false;
let nextTabSeq = 1;
let nextDisplayNumber = 1;
let inFlightStartCount = 0;
// The PTY's current size per tab id, so remounts or redundant fit ticks do not resend it.
const ptySizesByTabId = new Map<string, { columns: number; rows: number }>();
// Per-tab start generation prevents an older cancelled start from mutating a restarted tab.
const startGenerationsByTabId = new Map<string, number>();
// Early chunks/exits arriving before bridge.start() returns its native sessionId.
const earlyDataByNativeId = new Map<string, string[]>();
const earlyExitByNativeId = new Map<string, ProjectTerminalExitEvent>();
// Native sessionIds already stopped or exited so trailing IPC events never enter early buffers.
const retiredNativeIds = new Set<string>();
// Pending bridge.stop() calls so an immediate createSession after closing at cap 4 waits for main.
const pendingStops = new Set<Promise<unknown>>();
const MAX_EARLY_BUFFER_SESSIONS = 8;
const MAX_RETIRED_NATIVE_IDS = 64;

function allocateTabIdentity(): { id: string; number: number } {
  const seq = nextTabSeq++;
  const number = nextDisplayNumber++;
  return { id: `terminal-${seq}`, number };
}

function bumpTabGeneration(tabId: string): number {
  const next = (startGenerationsByTabId.get(tabId) ?? 0) + 1;
  startGenerationsByTabId.set(tabId, next);
  return next;
}

function retireNativeSession(nativeId: string): void {
  if (retiredNativeIds.size >= MAX_RETIRED_NATIVE_IDS) {
    const oldest = retiredNativeIds.values().next().value;
    if (oldest !== undefined) retiredNativeIds.delete(oldest);
  }
  retiredNativeIds.add(nativeId);
  earlyDataByNativeId.delete(nativeId);
  earlyExitByNativeId.delete(nativeId);
}

function trackStop(promise: Promise<unknown>): Promise<unknown> {
  pendingStops.add(promise);
  void promise.finally(() => pendingStops.delete(promise));
  return promise;
}

function deriveMirrorFields(
  sessions: readonly ProjectTerminalSession[],
  activeSessionId: string | null,
  hasBridge: boolean
): Pick<ProjectTerminalState, 'status' | 'sessionId' | 'shellName' | 'exit' | 'error'> {
  if (!hasBridge && sessions.length === 0) {
    return {
      status: 'unavailable',
      sessionId: null,
      shellName: null,
      exit: null,
      error: null,
    };
  }
  const active =
    (activeSessionId ? sessions.find(session => session.id === activeSessionId) : undefined) ??
    sessions[0] ??
    null;
  if (!active) {
    return {
      status: hasBridge ? 'idle' : 'unavailable',
      sessionId: null,
      shellName: null,
      exit: null,
      error: null,
    };
  }
  return {
    status: active.status,
    sessionId: active.sessionId,
    shellName: active.shellName,
    exit: active.exit,
    error: active.error,
  };
}

function patchSessions(
  sessions: readonly ProjectTerminalSession[],
  requestedActiveId: string | null
): Pick<
  ProjectTerminalState,
  'sessions' | 'activeSessionId' | 'status' | 'sessionId' | 'shellName' | 'exit' | 'error'
> {
  const activeSessionId =
    requestedActiveId && sessions.some(session => session.id === requestedActiveId)
      ? requestedActiveId
      : (sessions[0]?.id ?? null);
  return {
    sessions,
    activeSessionId,
    ...deriveMirrorFields(sessions, activeSessionId, Boolean(window.lingua?.projectTerminal)),
  };
}

function findSessionByTabId(
  state: ProjectTerminalState,
  tabId?: string
): ProjectTerminalSession | null {
  if (state.sessions.length === 0) return null;
  const targetId = tabId ?? state.activeSessionId;
  if (!targetId) return state.sessions[0] ?? null;
  return state.sessions.find(session => session.id === targetId) ?? null;
}

function findSessionByNativeId(
  state: ProjectTerminalState,
  nativeSessionId: string
): ProjectTerminalSession | null {
  return state.sessions.find(session => session.sessionId === nativeSessionId) ?? null;
}

function isLegacySingleSessionState(state: ProjectTerminalState): boolean {
  return (
    state.sessions.length === 0 &&
    (state.status === 'running' || state.status === 'exited' || state.status === 'starting')
  );
}

/**
 * Summarize live/mounted project terminal sessions for chrome badges (dock tab and file tree).
 * Supports both multi-session state and legacy single-session test fixtures.
 */
export function selectProjectTerminalSummary(
  state: Pick<
    ProjectTerminalState,
    'rootId' | 'sessions' | 'activeSessionId' | 'status' | 'shellName'
  >,
  rootId: RootId | null
): ProjectTerminalSummary {
  if (rootId === null || state.rootId !== rootId) {
    return { runningCount: 0, mountedCount: 0, primaryShell: null };
  }
  if (state.sessions.length > 0) {
    let runningCount = 0;
    let mountedCount = 0;
    let firstRunningShell: string | null = null;
    for (const session of state.sessions) {
      if (session.status === 'running') {
        runningCount += 1;
        if (firstRunningShell === null && session.shellName) {
          firstRunningShell = session.shellName;
        }
      }
      if (
        session.status === 'running' ||
        session.status === 'exited' ||
        session.status === 'starting'
      ) {
        mountedCount += 1;
      }
    }
    const active = state.sessions.find(session => session.id === state.activeSessionId);
    const primaryShell =
      (active?.status === 'running' ? active.shellName : null) ?? firstRunningShell;
    return { runningCount, mountedCount, primaryShell };
  }
  const runningCount = state.status === 'running' ? 1 : 0;
  const mountedCount = state.status === 'running' || state.status === 'exited' ? 1 : 0;
  return {
    runningCount,
    mountedCount,
    primaryShell: runningCount > 0 ? (state.shellName ?? '') : null,
  };
}

/** Test seam for replacing the preload bridge between isolated store cases. */
export function _resetProjectTerminalListenersForTests(): void {
  listenersAttached = false;
  nextTabSeq = 1;
  nextDisplayNumber = 1;
  inFlightStartCount = 0;
  ptySizesByTabId.clear();
  startGenerationsByTabId.clear();
  earlyDataByNativeId.clear();
  earlyExitByNativeId.clear();
  retiredNativeIds.clear();
  pendingStops.clear();
  projectTerminalStream.clearAll();
}

function appendToTabStream(tabId: string, nativeSessionId: string, data: string): void {
  projectTerminalStream.append(data, tabId);
  // With no terminal mounted the bounded buffer drops old output, so main must not wait for it.
  if (!projectTerminalStream.hasSubscribers(tabId)) {
    window.lingua?.projectTerminal?.ack?.(nativeSessionId, data.length);
  }
}

function ensureTerminalListeners(): void {
  const bridge = window.lingua?.projectTerminal;
  if (!bridge || listenersAttached) return;
  listenersAttached = true;

  bridge.onData(event => {
    if (retiredNativeIds.has(event.sessionId)) return;
    const state = useProjectTerminalStore.getState();
    const matched = findSessionByNativeId(state, event.sessionId);
    if (matched) {
      if (matched.status !== 'starting' && matched.status !== 'running') return;
      appendToTabStream(matched.id, event.sessionId, event.data);
      return;
    }

    // Legacy single-session fallback for tests that inject sessionId without sessions[].
    if (
      state.sessions.length === 0 &&
      state.sessionId === event.sessionId &&
      (state.status === 'starting' || state.status === 'running')
    ) {
      appendToTabStream(DEFAULT_TERMINAL_STREAM_KEY, event.sessionId, event.data);
      return;
    }

    // Never guess which starting tab owns an unknown native sessionId; buffer by native id
    // until bridge.start() resolves with the exact sessionId, preserving chunk order.
    if (inFlightStartCount > 0) {
      if (
        !earlyDataByNativeId.has(event.sessionId) &&
        earlyDataByNativeId.size >= MAX_EARLY_BUFFER_SESSIONS
      ) {
        bridge.ack?.(event.sessionId, event.data.length);
        return;
      }
      const pending = earlyDataByNativeId.get(event.sessionId) ?? [];
      pending.push(event.data);
      earlyDataByNativeId.set(event.sessionId, pending);
    }
  });

  bridge.onExit(event => {
    if (retiredNativeIds.has(event.sessionId)) return;
    useProjectTerminalStore.setState(state => {
      if (state.sessions.length === 0) {
        if (
          state.sessionId === event.sessionId ||
          (state.status === 'starting' && state.sessionId === null)
        ) {
          retireNativeSession(event.sessionId);
          return {
            status: 'exited',
            sessionId: null,
            exit: event,
          };
        }
        return state;
      }

      const matched = findSessionByNativeId(state, event.sessionId);
      if (matched) {
        retireNativeSession(event.sessionId);
        const nextSessions = state.sessions.map(session =>
          session.id === matched.id
            ? { ...session, status: 'exited' as const, sessionId: null, exit: event }
            : session
        );
        return patchSessions(nextSessions, state.activeSessionId);
      }

      if (inFlightStartCount > 0 && earlyExitByNativeId.size < MAX_EARLY_BUFFER_SESSIONS) {
        earlyExitByNativeId.set(event.sessionId, event);
      }
      return state;
    });
  });
}

async function spawnIntoTab(
  tabId: string,
  binding: ProjectTerminalBinding,
  columns: number,
  rows: number,
  generation: number
): Promise<void> {
  const bridge = window.lingua?.projectTerminal;
  if (!bridge) return;
  ptySizesByTabId.set(tabId, { columns, rows });

  const isCurrentAttempt = () => {
    const state = useProjectTerminalStore.getState();
    const session = state.sessions.find(entry => entry.id === tabId);
    return (
      state.rootId === binding.rootId &&
      startGenerationsByTabId.get(tabId) === generation &&
      session?.status === 'starting'
    );
  };

  if (pendingStops.size > 0) {
    await Promise.allSettled([...pendingStops]);
    if (!isCurrentAttempt()) return;
  }

  inFlightStartCount += 1;
  try {
    const result = await bridge.start(binding.rootId, columns, rows);
    if (!isCurrentAttempt()) {
      if (result.ok) {
        retireNativeSession(result.sessionId);
        await trackStop(bridge.stop(result.sessionId).catch(() => ({ stopped: false })));
      }
      return;
    }

    if (!result.ok) {
      useProjectTerminalStore.setState(state => {
        const nextSessions = state.sessions.map(session =>
          session.id === tabId
            ? { ...session, status: 'error' as const, sessionId: null, error: result.reason }
            : session
        );
        return patchSessions(nextSessions, state.activeSessionId);
      });
      return;
    }

    const bufferedData = earlyDataByNativeId.get(result.sessionId);
    earlyDataByNativeId.delete(result.sessionId);
    const bufferedExit = earlyExitByNativeId.get(result.sessionId);
    earlyExitByNativeId.delete(result.sessionId);

    if (bufferedData) {
      for (const chunk of bufferedData) {
        appendToTabStream(tabId, result.sessionId, chunk);
      }
    }

    if (bufferedExit) {
      retireNativeSession(result.sessionId);
    }

    useProjectTerminalStore.setState(state => {
      const nextSessions = state.sessions.map(session =>
        session.id === tabId
          ? bufferedExit
            ? {
                ...session,
                status: 'exited' as const,
                sessionId: null,
                shellName: result.shellName,
                exit: bufferedExit,
                error: null,
              }
            : {
                ...session,
                status: 'running' as const,
                sessionId: result.sessionId,
                shellName: result.shellName,
                exit: null,
                error: null,
              }
          : session
      );
      return patchSessions(nextSessions, state.activeSessionId);
    });
  } catch {
    if (!isCurrentAttempt()) return;
    useProjectTerminalStore.setState(state => {
      const nextSessions = state.sessions.map(session =>
        session.id === tabId
          ? { ...session, status: 'error' as const, sessionId: null, error: 'spawn-failed' as const }
          : session
      );
      return patchSessions(nextSessions, state.activeSessionId);
    });
  } finally {
    inFlightStartCount = Math.max(0, inFlightStartCount - 1);
    if (inFlightStartCount === 0) {
      earlyDataByNativeId.clear();
      earlyExitByNativeId.clear();
    }
  }
}

export const useProjectTerminalStore = create<ProjectTerminalState>((set, get) => ({
  rootId: null,
  projectName: null,
  sessions: [],
  activeSessionId: null,
  status: window.lingua?.projectTerminal ? 'idle' : 'unavailable',
  sessionId: null,
  shellName: null,
  exit: null,
  error: null,

  start: async (binding, columns, rows) => {
    const bridge = window.lingua?.projectTerminal;
    if (!bridge) {
      set({
        rootId: binding.rootId,
        projectName: binding.projectName,
        sessions: [],
        activeSessionId: null,
        status: 'unavailable',
        sessionId: null,
        shellName: null,
        exit: null,
        error: null,
      });
      return;
    }
    const state = get();
    if (
      state.rootId === binding.rootId &&
      state.sessions.some(session => session.status === 'starting' || session.status === 'running')
    ) {
      return;
    }
    // Check native execution acknowledgement before discarding existing exited/error sessions.
    if (!useSettingsStore.getState().nativeExecutionAcknowledged) {
      useNativeExecutionGateStore.getState().request('project-terminal', () => {
        void get().start(binding, columns, rows);
      });
      return;
    }
    if (state.rootId === binding.rootId && state.sessions.length > 0) {
      for (const session of state.sessions) {
        projectTerminalStream.dispose(session.id);
        ptySizesByTabId.delete(session.id);
        startGenerationsByTabId.delete(session.id);
      }
      set(patchSessions([], null));
    }
    await get().createSession(binding, columns, rows);
  },

  createSession: async (binding, columns, rows) => {
    const bridge = window.lingua?.projectTerminal;
    if (!bridge) {
      set({
        rootId: binding.rootId,
        projectName: binding.projectName,
        sessions: [],
        activeSessionId: null,
        status: 'unavailable',
        sessionId: null,
        shellName: null,
        exit: null,
        error: null,
      });
      return;
    }
    if (!useSettingsStore.getState().nativeExecutionAcknowledged) {
      useNativeExecutionGateStore.getState().request('project-terminal', () => {
        void get().createSession(binding, columns, rows);
      });
      return;
    }

    const current = get();
    if (current.rootId !== null && current.rootId !== binding.rootId) {
      get().reset(binding);
    }
    const stateAfterReset = get();
    if (stateAfterReset.sessions.length >= MAX_PROJECT_TERMINAL_SESSIONS) return;

    ensureTerminalListeners();
    if (stateAfterReset.sessions.length === 0) nextDisplayNumber = 1;
    const { id: tabId, number } = allocateTabIdentity();
    const generation = bumpTabGeneration(tabId);
    projectTerminalStream.clear(tabId);

    const created: ProjectTerminalSession = {
      id: tabId,
      number,
      status: 'starting',
      sessionId: null,
      shellName: null,
      exit: null,
      error: null,
    };
    const nextSessions = [...stateAfterReset.sessions, created];
    set({
      rootId: binding.rootId,
      projectName: binding.projectName,
      ...patchSessions(nextSessions, tabId),
    });

    await spawnIntoTab(tabId, binding, columns, rows, generation);
  },

  selectSession: tabId => {
    const state = get();
    if (!state.sessions.some(session => session.id === tabId)) return;
    if (state.activeSessionId === tabId) return;
    set(patchSessions(state.sessions, tabId));
  },

  write: (data, tabId) => {
    const bridge = window.lingua?.projectTerminal;
    if (!bridge) return;
    const state = get();
    const session = findSessionByTabId(state, tabId);
    if (session) {
      if (!session.sessionId || session.status !== 'running') return;
      void bridge.write(session.sessionId, data);
      return;
    }
    if (isLegacySingleSessionState(state) && state.sessionId && state.status === 'running') {
      void bridge.write(state.sessionId, data);
    }
  },

  resize: (columns, rows, tabId) => {
    const bridge = window.lingua?.projectTerminal;
    if (!bridge) return;
    const state = get();
    const session = findSessionByTabId(state, tabId);
    if (session) {
      if (!session.sessionId || session.status !== 'running') return;
      const lastSize = ptySizesByTabId.get(session.id);
      if (lastSize?.columns === columns && lastSize.rows === rows) return;
      ptySizesByTabId.set(session.id, { columns, rows });
      void bridge.resize(session.sessionId, columns, rows);
      return;
    }
    if (isLegacySingleSessionState(state) && state.sessionId && state.status === 'running') {
      const lastSize = ptySizesByTabId.get(DEFAULT_TERMINAL_STREAM_KEY);
      if (lastSize?.columns === columns && lastSize.rows === rows) return;
      ptySizesByTabId.set(DEFAULT_TERMINAL_STREAM_KEY, { columns, rows });
      void bridge.resize(state.sessionId, columns, rows);
    }
  },

  ack: (charCount, tabId) => {
    if (!Number.isInteger(charCount) || charCount <= 0) return;
    const bridge = window.lingua?.projectTerminal;
    if (!bridge?.ack) return;
    const state = get();
    const session = findSessionByTabId(state, tabId);
    if (session) {
      if (!session.sessionId || (session.status !== 'running' && session.status !== 'starting')) {
        return;
      }
      bridge.ack(session.sessionId, charCount);
      return;
    }
    if (
      isLegacySingleSessionState(state) &&
      state.sessionId &&
      (state.status === 'running' || state.status === 'starting')
    ) {
      bridge.ack(state.sessionId, charCount);
    }
  },

  stop: async tabId => {
    const bridge = window.lingua?.projectTerminal;
    if (!bridge) return;
    const state = get();
    const session = findSessionByTabId(state, tabId);
    if (session) {
      const nativeId = session.sessionId;
      if (!nativeId) return;
      retireNativeSession(nativeId);
      await trackStop(bridge.stop(nativeId).catch(() => ({ stopped: false })));
      set(latest => {
        const current = latest.sessions.find(entry => entry.id === session.id);
        if (!current || current.sessionId !== nativeId) return latest;
        const nextSessions = latest.sessions.map(entry =>
          entry.id === session.id
            ? {
                ...entry,
                status: 'exited' as const,
                sessionId: null,
                exit: {
                  sessionId: nativeId,
                  exitCode: null,
                  signal: null,
                  reason: 'stopped' as const,
                },
              }
            : entry
        );
        return patchSessions(nextSessions, latest.activeSessionId);
      });
      return;
    }
    const nativeId = state.sessionId;
    if (!nativeId) return;
    retireNativeSession(nativeId);
    await trackStop(bridge.stop(nativeId).catch(() => ({ stopped: false })));
    if (get().sessionId === nativeId) {
      set({
        status: 'exited',
        sessionId: null,
        exit: {
          sessionId: nativeId,
          exitCode: null,
          signal: null,
          reason: 'stopped',
        },
      });
    }
  },

  closeSession: async tabId => {
    const bridge = window.lingua?.projectTerminal;
    const state = get();
    const index = state.sessions.findIndex(session => session.id === tabId);
    if (index === -1) return;
    const target = state.sessions[index]!;
    startGenerationsByTabId.delete(tabId);
    ptySizesByTabId.delete(tabId);
    projectTerminalStream.dispose(tabId);

    const nextSessions = state.sessions.filter(session => session.id !== tabId);
    let nextActive = state.activeSessionId;
    if (nextActive === tabId) {
      const neighbor = nextSessions[Math.min(index, nextSessions.length - 1)];
      nextActive = neighbor?.id ?? null;
    }
    if (nextSessions.length === 0) nextDisplayNumber = 1;
    set(patchSessions(nextSessions, nextActive));

    if (bridge && target.sessionId) {
      retireNativeSession(target.sessionId);
      await trackStop(bridge.stop(target.sessionId).catch(() => ({ stopped: false })));
    }
  },

  restartSession: async (tabId, binding, columns, rows) => {
    const bridge = window.lingua?.projectTerminal;
    if (!bridge) return;
    if (!useSettingsStore.getState().nativeExecutionAcknowledged) {
      useNativeExecutionGateStore.getState().request('project-terminal', () => {
        void get().restartSession(tabId, binding, columns, rows);
      });
      return;
    }

    const state = get();
    const target = state.sessions.find(session => session.id === tabId);
    if (!target) {
      await get().createSession(binding, columns, rows);
      return;
    }

    ensureTerminalListeners();
    const previousNativeId = target.sessionId;
    const generation = bumpTabGeneration(tabId);
    projectTerminalStream.clear(tabId);
    ptySizesByTabId.delete(tabId);

    set(latest => {
      const nextSessions = latest.sessions.map(session =>
        session.id === tabId
          ? {
              ...session,
              status: 'starting' as const,
              sessionId: null,
              shellName: null,
              exit: null,
              error: null,
            }
          : session
      );
      return patchSessions(nextSessions, tabId);
    });

    if (previousNativeId) {
      retireNativeSession(previousNativeId);
      await trackStop(bridge.stop(previousNativeId).catch(() => ({ stopped: false })));
    }

    const afterStop = get();
    const currentTab = afterStop.sessions.find(session => session.id === tabId);
    if (
      afterStop.rootId !== binding.rootId ||
      startGenerationsByTabId.get(tabId) !== generation ||
      currentTab?.status !== 'starting'
    ) {
      return;
    }

    await spawnIntoTab(tabId, binding, columns, rows, generation);
  },

  clearBuffer: tabId => {
    const state = get();
    const session = findSessionByTabId(state, tabId);
    if (session) {
      projectTerminalStream.clear(session.id);
      return;
    }
    projectTerminalStream.clear(DEFAULT_TERMINAL_STREAM_KEY);
  },

  reset: binding => {
    const bridge = window.lingua?.projectTerminal;
    const state = get();
    const nativeIds = new Set<string>();
    for (const session of state.sessions) {
      if (session.sessionId) nativeIds.add(session.sessionId);
    }
    if (state.sessionId) nativeIds.add(state.sessionId);
    if (bridge) {
      for (const nativeId of nativeIds) {
        retireNativeSession(nativeId);
        void trackStop(bridge.stop(nativeId).catch(() => ({ stopped: false })));
      }
    }
    nextDisplayNumber = 1;
    startGenerationsByTabId.clear();
    ptySizesByTabId.clear();
    earlyDataByNativeId.clear();
    earlyExitByNativeId.clear();
    projectTerminalStream.clearAll();
    set({
      rootId: binding?.rootId ?? null,
      projectName: binding?.projectName ?? null,
      sessions: [],
      activeSessionId: null,
      status: bridge ? 'idle' : 'unavailable',
      sessionId: null,
      shellName: null,
      exit: null,
      error: null,
    });
  },
}));
