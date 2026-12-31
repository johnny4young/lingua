import { useTimelineStore } from '../stores/timelineStore';
import { useRunRegionStore } from '../stores/runRegionStore';
import { dropRunStateWithItsTab } from '../stores/dropRunStateWithItsTab';
import { runRegionSource, type RunRegion } from '../utils/runRegions';
import { beginManualRun } from './manualRunSession';
import { runnerManager } from '../runners';
import { useEditorStore } from '../stores/editorStore';
import { useConsoleStore } from '../stores/consoleStore';
import { useResultStore } from '../stores/resultStore';
import { toConsoleEntry } from '../hooks/runnerOutput';
import { useSettingsStore } from '../stores/settingsStore';
import type { FileTab } from '../types/editor';
import type { ExecutionResult } from '../types/execution';
import { acquireRunner, announceCompilation, startRunnerBootstrap } from './execute/prepareRun';
import {
  publishCancelledRun,
  publishCompletedRun,
  publishFailedRun,
  publishMissingRunner,
  publishRunFailure,
  publishRunStart,
  publishUnsupportedRunner,
  publishValidation,
  publishValidationStart,
  publishViewOnly,
} from './execute/publishRunResult';
import { snapshotGitPosture } from './execute/recordRunHistory';
import { resolveRunExecution, resolveRunPlan } from './execute/resolveRunPlan';
import { createRunConsole, runAndCollect } from './execute/runAndCollect';
import type { ManualExecutionLifecycle, ManualExecutionSummary } from './execute/types';

type StdinRequest = NonNullable<ExecutionResult['stdinRequest']>;

export type { ManualExecutionLifecycle, ManualExecutionSummary } from './execute/types';

/**
 * Shared manual execution orchestrator for toolbar Run, command-palette run,
 * history replay, desktop smoke, and debug entry points.
 *
 * One run goes through four steps, each in `runtime/execute/`:
 *
 *   1. `resolveRunPlan` decides the mode, debug path, timeout and execution
 *      context without touching state.
 *   2. `prepareRun` shows the runtime bootstrap and gets the runner.
 *   3. `runAndCollect` runs it, streaming output and arming the deadline.
 *   4. `publishRunResult` shows the outcome and records history and telemetry.
 *
 * Every lifecycle callback, console flush and bootstrap outcome is issued
 * here, so each exit's teardown is visible in one function.
 *
 * Keep feature hooks in these steps only when they must observe the exact
 * code string passed to `runner.execute`; otherwise prefer a narrower
 * hook/store module so this path does not become incidental glue.
 */
export async function executeTabManually(
  activeTab: FileTab,
  lifecycle: ManualExecutionLifecycle = {}
): Promise<ManualExecutionSummary> {
  dropRunStateWithItsTab();
  const session = lifecycle.session ?? beginManualRun(activeTab, lifecycle.debug);
  if (!session || !session.isCurrent()) return cancelledSummary();
  const guardedLifecycle: ManualExecutionLifecycle = {
    ...lifecycle,
    session,
    setIsRunning: value => {
      if (session.isCurrent()) lifecycle.setIsRunning?.(value);
    },
    setIsInitializing: value => {
      if (session.isCurrent()) lifecycle.setIsInitializing?.(value);
    },
    setLoadingMessage: value => {
      if (session.isCurrent()) lifecycle.setLoadingMessage?.(value);
    },
    setCurrentLanguage: value => {
      if (session.isCurrent()) lifecycle.setCurrentLanguage?.(value);
    },
  };
  try {
    return await executeOwnedTab(activeTab, guardedLifecycle);
  } finally {
    if (!lifecycle.session) session.finish();
  }
}

function cancelledSummary(): ManualExecutionSummary {
  return {
    mode: 'run',
    ok: false,
    cancelled: true,
    executionTime: null,
    diagnosticsCount: 0,
    message: '',
  };
}

async function executeOwnedTab(
  activeTab: FileTab,
  lifecycle: ManualExecutionLifecycle
): Promise<ManualExecutionSummary> {
  const session = lifecycle.session!;
  const runConsole = createRunConsole(session.isCurrent);
  const showsResults = () => session.isCurrent() && isTabInView(activeTab.id);
  const plan = resolveRunPlan(activeTab, lifecycle);
  const { language } = activeTab;

  lifecycle.setCurrentLanguage?.(language);

  if (plan.mode === 'view') {
    const summary = publishViewOnly(activeTab, runConsole, showsResults);
    lifecycle.setCurrentLanguage?.(null);
    runConsole.flush();
    return summary;
  }
  if (plan.mode === 'validate') {
    publishValidationStart(activeTab, runConsole, showsResults);
    lifecycle.setIsRunning?.(true);
    try {
      return publishValidation(activeTab, runConsole, showsResults);
    } finally {
      runConsole.flush();
      useResultStore.getState().setIsManualRunning(false);
      lifecycle.setIsRunning?.(false);
      lifecycle.setCurrentLanguage?.(null);
    }
  }
  if (!runnerManager.isSupported(language)) {
    const summary = publishUnsupportedRunner(language, runConsole);
    lifecycle.setCurrentLanguage?.(null);
    runConsole.flush();
    return summary;
  }

  publishRunStart(activeTab, plan, runConsole, showsResults);
  // A new run leaves the tab's recording behind; only Record run replaces it.
  useTimelineStore.getState().clearTab(activeTab.id);
  useRunRegionStore.getState().clearTab(activeTab.id);
  // The run state still compares against the whole tab, so only what runs is cut.
  const runTab = plan.region ? { ...activeTab, content: runRegionSource(activeTab.content, plan.region) } : activeTab;
  lifecycle.setIsRunning?.(true);
  const bootstrap = startRunnerBootstrap(activeTab, plan, lifecycle, runConsole);
  let runnerPrepared = false;
  // Snapshot the git posture at run START, before
  // runner preparation can await. The same value is reused on the outer throw
  // path so a long failed prepare / execute cannot capture a later
  // sibling-terminal checkout instead.
  const gitSnapshot = snapshotGitPosture();
  // runAndCollect settles the tab's run; a later throw must not count it twice.
  let collected = false;

  try {
    const runner = await acquireRunner(activeTab, plan, lifecycle);
    if (!session.isCurrent()) return cancelledSummary();
    if (!runner) {
      bootstrap.fail();
      // Settled so the Console's run number is not handed to the next run too.
      useResultStore.getState().settleTabRun(activeTab.id, { kind: 'error' }, { durationMs: null, publish: showsResults() });
      return publishMissingRunner(language, runConsole);
    }
    runnerPrepared = true;
    bootstrap.complete();
    announceCompilation(language, lifecycle, runConsole);

    const execution = resolveRunExecution(activeTab, plan, lifecycle, useSettingsStore.getState());
    // Consume the one-shot tab override immediately so a subsequent run
    // reverts to the persisted preset (or to a fresh magic comment if the
    // buffer still carries one).
    if (execution.clearsTimeoutOverride) {
      useEditorStore.getState().setTabNextRunTimeoutOverride(activeTab.id, null);
    }

    const unregisterStop = plan.usesNativeDebugger
      ? () => {}
      : session.onCancel(() => runnerManager.stop(language, activeTab.runtimeMode));
    let run;
    try {
      run = await runAndCollect(
        runner,
        runTab,
        execution,
        runConsole,
        session.isCurrent,
        showsResults,
        plan.usesNativeDebugger
          ? output => {
              if (!session.acceptsLateOutput()) return;
              useConsoleStore.getState().addEntry(toConsoleEntry(output, language));
            }
          : undefined
      );
    } finally {
      unregisterStop();
    }
    collected = true;
    if (!session.isCurrent()) return cancelledSummary();
    if (run.result.cancelled) {
      return publishCancelledRun(runTab, run, runConsole, showsResults);
    }
    const summary = await publishCompletedRun(
      runTab,
      plan,
      run,
      gitSnapshot,
      runConsole,
      session.isCurrent,
      showsResults
    );
    if (plan.region && session.isCurrent()) {
      publishRegion(activeTab.id, plan.region, summary.ok ? '' : summary.message, summary.executionTime, showsResults(), run.result.stdinRequest);
    }
    return summary;
  } catch (error) {
    if (!session.isCurrent()) return cancelledSummary();
    const message = await publishRunFailure(
      runTab,
      plan,
      error,
      gitSnapshot,
      session.isCurrent,
      showsResults,
      collected
    );
    if (!session.isCurrent()) return cancelledSummary();
    if (plan.region) publishRegion(activeTab.id, plan.region, message, null, false);
    if (!runnerPrepared) {
      bootstrap.fail();
    }
    return publishFailedRun(language, message, runnerPrepared, runConsole, showsResults);
  } finally {
    bootstrap.dispose();
    runConsole.flush();
    // The settled run drops the answers it kept.
    if (session.isCurrent()) useResultStore.setState({ isManualRunning: false, keptAnswers: null });
    lifecycle.setIsRunning?.(false);
    lifecycle.setIsInitializing?.(false);
    lifecycle.setLoadingMessage?.(null);
    lifecycle.setCurrentLanguage?.(null);
  }
}

function publishRegion(
  tabId: string,
  region: RunRegion,
  message: string,
  executionTime: number | null,
  withRows: boolean,
  request?: StdinRequest
): void {
  const rows = withRows ? useResultStore.getState().lineResults.filter(row => row.line >= region.startLine && row.line <= region.endLine) : [];
  useRunRegionStore.getState().publish({ tabId, region, ranAt: Date.now(), executionTime, ok: message === '', message, rows, ...(request ? { request } : {}) });
}

/** The result store mirrors the active tab; synthetic tabs (smoke) always own it. */
function isTabInView(tabId: string): boolean {
  const { activeTabId, tabs } = useEditorStore.getState();
  return activeTabId === tabId || !tabs.some(tab => tab.id === tabId);
}
