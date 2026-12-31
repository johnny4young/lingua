import i18next from 'i18next';
import { announce } from '../stores/announcerStore';
import { useConsoleStore } from '../stores/consoleStore';
import { useEditorStore } from '../stores/editorStore';
import { editorRunnerKey, runnerBusy } from '../stores/notebookRunnerLockStore';
import { useResultStore } from '../stores/resultStore';
import { useUIStore } from '../stores/uiStore';
import type { FileTab } from '../types/editor';

/** In-memory ownership only: never serialized into tabs, history or capsules. */
export interface ManualRunSession {
  readonly tabId: string | null;
  /** When the run was claimed; the run meter's clock falls back to it after a tab switch clears `ranCode`. */
  readonly startedAt: number;
  isCurrent: () => boolean;
  /** After Stop, whether the console still shows this run: no newer run and no clear since. */
  acceptsLateOutput: () => boolean;
  onCancel: (stop: () => void) => () => void;
  cancel: () => void;
  finish: () => void;
}

let latestSession: ManualRunSession | null = null;

/** Claim before any lazy import so Stop also owns the preparation window. */
export function beginManualRun(tab?: FileTab, debug = false): ManualRunSession | null {
  const state = useResultStore.getState();
  if (state.isManualRunning || state.manualRunSession) return null;
  if (tab && tab.kind !== 'notebook' && runnerBusy(editorRunnerKey(tab.language, tab.runtimeMode, debug))) {
    useUIStore.getState().pushStatusNotice({
      tone: 'info',
      messageKey: 'notebook.notice.runtimeHeldByNotebook',
    });
    return null;
  }
  const claimedAt = Date.now();
  const cancellations = new Set<() => void>();
  let unsubscribe: (() => void) | undefined;
  let revoked = false;
  let clearVersionAtStop = -1;
  const release = (stopped = false) => {
    unsubscribe?.();
    unsubscribe = undefined;
    useResultStore.setState({
      manualRunSession: null,
      isManualRunning: false,
      isManualInitializing: false,
      manualLoadingMessage: null,
      manualRunMode: null,
      ...(stopped ? { runDeadlineAt: null, runTermination: { kind: 'stopped' as const } } : {}),
    });
    // A stopped run still counts for the tab, timed from when it was claimed.
    if (stopped && tab) {
      useResultStore.getState().settleTabRun(tab.id, { kind: 'stopped' }, { durationMs: Date.now() - claimedAt });
    }
  };
  const session: ManualRunSession = {
    tabId: tab?.id ?? null,
    startedAt: claimedAt,
    isCurrent: () => !revoked && useResultStore.getState().manualRunSession === session,
    acceptsLateOutput: () =>
      revoked &&
      latestSession === session &&
      useConsoleStore.getState().clearVersion === clearVersionAtStop,
    onCancel: stop => {
      if (session.isCurrent()) cancellations.add(stop);
      return () => {
        cancellations.delete(stop);
      };
    },
    cancel: () => {
      if (!session.isCurrent()) return;
      // Revoke publication before stopping the worker: stop itself may resolve
      // its pending promise synchronously. Never dynamically import a global
      // stop function that could instead target the next run.
      revoked = true;
      clearVersionAtStop = useConsoleStore.getState().clearVersion;
      if (tab) useEditorStore.getState().setTabExecutionState(tab.id, 'idle');
      const message = i18next.t('runner.stopped.message');
      useConsoleStore.getState().addEntry({ type: 'warn', content: message });
      announce(i18next.t('console.run.announce.stopped'));
      for (const stop of cancellations) {
        try {
          stop();
        } catch {
          /* Publication remains revoked if teardown fails. */
        }
      }
      cancellations.clear();
      release(true);
    },
    finish: () => {
      if (!session.isCurrent()) return;
      cancellations.clear();
      release();
    },
  };
  latestSession = session;
  useResultStore.setState({
    manualRunSession: session,
    isManualRunning: true,
    manualRunMode: debug ? 'debug' : 'run',
  });
  // Direct smoke callers can execute a synthetic tab outside the editor. Only
  // subscribe when this run actually belongs to an open editor tab.
  if (tab && useEditorStore.getState().tabs.some(candidate => candidate.id === tab.id)) {
    unsubscribe = useEditorStore.subscribe(state => {
      if (!state.tabs.some(candidate => candidate.id === tab.id)) session.cancel();
    });
  }
  return session;
}
