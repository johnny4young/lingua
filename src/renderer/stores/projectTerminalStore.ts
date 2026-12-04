/** Transient renderer control state for one project-scoped terminal session. */

import { create } from 'zustand';
import type { RootId } from '../../shared/fs/brandedIds';
import type {
  ProjectTerminalExitEvent,
  ProjectTerminalStartFailureReason,
} from '../../shared/projectTerminal';
import { useNativeExecutionGateStore } from './nativeExecutionGateStore';
import { projectTerminalStream } from './projectTerminalStream';
import { useSettingsStore } from './settingsStore';

export interface ProjectTerminalBinding {
  readonly rootId: RootId;
  readonly projectName: string;
}

type ProjectTerminalStatus =
  | 'idle'
  | 'starting'
  | 'running'
  | 'exited'
  | 'error'
  | 'unavailable';

interface ProjectTerminalState {
  readonly rootId: RootId | null;
  readonly projectName: string | null;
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
  write: (data: string) => void;
  resize: (columns: number, rows: number) => void;
  ack: (charCount: number) => void;
  stop: () => Promise<void>;
  clearBuffer: () => void;
  reset: (binding?: ProjectTerminalBinding) => void;
}

let listenersAttached = false;
// The PTY's current size, whichever panel mount sent it, so a remount does not resend it.
let ptySize: { columns: number; rows: number } | null = null;

/** Test seam for replacing the preload bridge between isolated store cases. */
export function _resetProjectTerminalListenersForTests(): void {
  listenersAttached = false;
  ptySize = null;
  projectTerminalStream.clear();
}

function ensureTerminalListeners(): void {
  const bridge = window.lingua?.projectTerminal;
  if (!bridge || listenersAttached) return;
  listenersAttached = true;
  bridge.onData(event => {
    const state = useProjectTerminalStore.getState();
    const isPendingFirstChunk =
      state.status === 'starting' && state.sessionId === null;
    if (
      (!isPendingFirstChunk && state.sessionId !== event.sessionId) ||
      (state.status !== 'starting' && state.status !== 'running')
    ) {
      return;
    }
    // Capture sessionId once if output arrives before start() resolves; steady-state
    // chunks bypass Zustand completely so React never re-renders on PTY output.
    if (isPendingFirstChunk) {
      useProjectTerminalStore.setState({ sessionId: event.sessionId });
    }
    projectTerminalStream.append(event.data);
    // With no terminal mounted the bounded buffer drops old output, so main must not wait for it.
    if (!projectTerminalStream.hasSubscribers()) {
      useProjectTerminalStore.getState().ack(event.data.length);
    }
  });
  bridge.onExit(event => {
    useProjectTerminalStore.setState(state =>
      state.sessionId === event.sessionId ||
      (state.status === 'starting' && state.sessionId === null)
        ? {
            status: 'exited',
            sessionId: null,
            exit: event,
          }
        : state
    );
  });
}

export const useProjectTerminalStore = create<ProjectTerminalState>((set, get) => ({
  rootId: null,
  projectName: null,
  status: window.lingua?.projectTerminal ? 'idle' : 'unavailable',
  sessionId: null,
  shellName: null,
  exit: null,
  error: null,

  start: async (binding, columns, rows) => {
    const bridge = window.lingua?.projectTerminal;
    if (!bridge) {
      set({ status: 'unavailable', rootId: binding.rootId, projectName: binding.projectName });
      return;
    }
    const state = get();
    if (state.status === 'starting' || state.status === 'running') return;
    if (!useSettingsStore.getState().nativeExecutionAcknowledged) {
      useNativeExecutionGateStore.getState().request('project-terminal', () => {
        void get().start(binding, columns, rows);
      });
      return;
    }

    ensureTerminalListeners();
    projectTerminalStream.clear();
    set({
      rootId: binding.rootId,
      projectName: binding.projectName,
      status: 'starting',
      sessionId: null,
      shellName: null,
      exit: null,
      error: null,
    });
    ptySize = { columns, rows };
    try {
      const result = await bridge.start(binding.rootId, columns, rows);
      if (get().rootId !== binding.rootId || get().status !== 'starting') {
        if (result.ok) await bridge.stop(result.sessionId).catch(() => ({ stopped: false }));
        return;
      }
      if (!result.ok) {
        set({ status: 'error', error: result.reason });
        return;
      }
      set({
        status: 'running',
        sessionId: result.sessionId,
        shellName: result.shellName,
      });
    } catch {
      if (get().rootId === binding.rootId) {
        set({ status: 'error', error: 'spawn-failed' });
      }
    }
  },

  write: data => {
    const bridge = window.lingua?.projectTerminal;
    const sessionId = get().sessionId;
    if (!bridge || !sessionId || get().status !== 'running') return;
    void bridge.write(sessionId, data);
  },

  resize: (columns, rows) => {
    const bridge = window.lingua?.projectTerminal;
    const sessionId = get().sessionId;
    if (!bridge || !sessionId || get().status !== 'running') return;
    if (ptySize?.columns === columns && ptySize.rows === rows) return;
    ptySize = { columns, rows };
    void bridge.resize(sessionId, columns, rows);
  },

  ack: charCount => {
    if (!Number.isInteger(charCount) || charCount <= 0) return;
    const bridge = window.lingua?.projectTerminal;
    const { sessionId, status } = get();
    // Output that arrives before start() resolves counts against the PTY too.
    if (!bridge?.ack || !sessionId || (status !== 'running' && status !== 'starting')) return;
    bridge.ack(sessionId, charCount);
  },

  stop: async () => {
    const bridge = window.lingua?.projectTerminal;
    const sessionId = get().sessionId;
    if (!bridge || !sessionId) return;
    await bridge.stop(sessionId).catch(() => ({ stopped: false }));
    if (get().sessionId === sessionId) {
      set({
        status: 'exited',
        sessionId: null,
        exit: {
          sessionId,
          exitCode: null,
          signal: null,
          reason: 'stopped',
        },
      });
    }
  },

  clearBuffer: () => {
    projectTerminalStream.clear();
  },

  reset: binding => {
    const previousSessionId = get().sessionId;
    if (previousSessionId) void get().stop();
    ptySize = null;
    projectTerminalStream.clear();
    set({
      rootId: binding?.rootId ?? null,
      projectName: binding?.projectName ?? null,
      status: window.lingua?.projectTerminal ? 'idle' : 'unavailable',
      sessionId: null,
      shellName: null,
      exit: null,
      error: null,
    });
  },
}));
