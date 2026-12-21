import { useTimelineStore } from '../stores/timelineStore';
import { useRunRegionStore } from '../stores/runRegionStore';
import { executionKind, primaryExecutionError } from '../utils/executionOutcome';
import { webExecutionBoundary } from '../utils/runtimeModeSupport';
import { isLanguageAllowed } from '../../shared/entitlements';
import { isNativeToolchainMissing } from '../stores/nativeToolchainStore';
import { isLikelyComplete } from '../../shared/autoRunGating';
import { isWorkerRunnerLanguage } from '../../shared/languageFamilies';
import {
  firstValidTimeoutOverride,
  isRuntimeTimeoutSupportedLanguage,
  resolveRunnerTimeout,
} from '../../shared/runtimeTimeoutPresets';
import { runnerManager } from '../runners';
import { useEditorStore } from '../stores/editorStore';
import { runInputKey, useResultStore } from '../stores/resultStore';
import { holdVisibleResults } from '../stores/holdVisibleResults';
import { useSettingsStore } from '../stores/settingsStore';
import type { FileTab } from '../types/editor';
import { executionModeForLanguage } from '../utils/languageMeta';
import { extractTimeoutMagicComment } from '../utils/magicComments';
import { requiresNativeExecutionAcknowledgement } from '../utils/nativeExecution';
import { trackEvent } from '../utils/telemetry';
import { validateDocument } from '../validation';
import type { AutoRunInput } from './autoRunModel';
import { applyAutoRunResult } from './autoRunResult';
import { beginAutoRunConsole } from './autoRunConsole';
import { currentEffectiveTier } from './useEntitlement';
import { trackBrowserPreviewAutoRefreshOnce } from './browserPreviewRefreshTelemetry';
import type { TelemetryTrack } from './useTelemetry';
import { reportLiveRun } from '../stores/liveRunStore';
import { dropRunStateWithItsTab } from '../stores/dropRunStateWithItsTab';

interface ExecuteAutoRunOptions {
  input: AutoRunInput;
  activeTab: FileTab;
  activeTabId: string | null;
  shouldDiscard: () => boolean;
  finish: () => void;
  track: TelemetryTrack;
}

/** Execute one accepted auto-run input and publish it only while still current. */
export async function executeAutoRun({
  input,
  activeTab,
  activeTabId,
  shouldDiscard,
  finish,
  track,
}: ExecuteAutoRunOptions): Promise<void> {
  dropRunStateWithItsTab();
  const {
    clear,
    setLineResults,
    setFullOutput,
    setError,
    setDiagnostics,
    setExecutionTime,
    setExecutionSource,
    setIsAutoRunning,
    setAutoRunGateReason,
    setRunDeadlineAt,
    restoreLastSuccessfulSnapshot,
  } = useResultStore.getState();
  const {
    code,
    language,
    runtimeMode,
    autoLogEnabled,
    browserPreviewRefreshIntervalMs,
    stdinBuffer,
  } = input;
  const executionMode = executionModeForLanguage(language);
  const isWebBuild =
    typeof window !== 'undefined' && window.lingua?.platform === 'web';
  const proLanguageGate =
    executionMode === 'run' &&
    !isLanguageAllowed(currentEffectiveTier(), language);
  const desktopOnlyGate =
    executionMode === 'run' && webExecutionBoundary(language, runtimeMode, isWebBuild) !== null;

  // A missing Go or Rust binary keeps Run disabled; Scratchpad must not re-probe on every edit.
  if (executionMode === 'view' || desktopOnlyGate || proLanguageGate || isNativeToolchainMissing(language)) {
    clear();
    return;
  }

  // Native trust acknowledgement is a manual gesture; auto-run stays silent.
  if (
    executionMode === 'run' &&
    requiresNativeExecutionAcknowledgement(language) &&
    !useSettingsStore.getState().nativeExecutionAcknowledged
  ) {
    clear();
    return;
  }

  if (executionMode === 'validate') {
    setIsAutoRunning(true);
    clear();
    setExecutionSource('auto');
    try {
      const validation = validateDocument(language, code);
      if (shouldDiscard()) {
        finish();
        return;
      }
      setLineResults([]);
      setFullOutput(validation.fullOutput);
      setError(null);
      setDiagnostics(validation.diagnostics);
      setExecutionTime(validation.executionTime);
    } catch (error) {
      if (!shouldDiscard()) {
        setError({
          message: error instanceof Error ? error.message : String(error),
        });
        setDiagnostics([]);
      }
    } finally {
      finish();
    }
    return;
  }

  if (!runnerManager.isSupported(language)) {
    clear();
    return;
  }

  const gate = isLikelyComplete(language, code);
  if (!gate.ready && gate.reason === 'incomplete') {
    const restored = restoreLastSuccessfulSnapshot();
    if (!restored) {
      setError(null);
      setDiagnostics([]);
    }
    setAutoRunGateReason('incomplete');
    setIsAutoRunning(false);
    void trackEvent('runtime.auto_run_gated', {
      language,
      reason: 'incomplete',
    });
    return;
  }

  holdVisibleResults(activeTab.id);
  setIsAutoRunning(true);
  setExecutionSource('auto');
  setAutoRunGateReason(gate.reason);
  useResultStore.getState().setRanCode({ tabId: activeTab.id, code, input: runInputKey(stdinBuffer, activeTab.inputArgs), at: Date.now() });
  useTimelineStore.getState().clearTab(activeTab.id);
  useRunRegionStore.getState().clearTab(activeTab.id);
  const consoleRun = beginAutoRunConsole(activeTab.id, language, () => !shouldDiscard(), runtimeMode !== 'browser-preview');

  let armedDeadlineAt: number | null = null;
  let settled = false;
  let published = false;
  try {
    const { runner } = await runnerManager.prepareRunner(language, runtimeMode);
    if (!runner || shouldDiscard()) {
      finish();
      return;
    }

    const magicTimeoutMs = extractTimeoutMagicComment(language, code);
    const overrideMs = firstValidTimeoutOverride(
      activeTab.nextRunTimeoutOverrideMs,
      magicTimeoutMs
    );
    const settings = useSettingsStore.getState();
    const resolved = resolveRunnerTimeout(
      language,
      overrideMs,
      settings.runtimeTimeoutPresetByLanguage
    );
    const deadlineAt =
      resolved.timeoutPreset === 'override' || isRuntimeTimeoutSupportedLanguage(language)
        ? Date.now() + resolved.timeoutMs
        : null;
    setRunDeadlineAt(deadlineAt);
    armedDeadlineAt = deadlineAt;

    if (activeTab.nextRunTimeoutOverrideMs !== undefined && activeTabId) {
      useEditorStore
        .getState()
        .setTabNextRunTimeoutOverride(activeTabId, null);
    }

    const capturesScope = isWorkerRunnerLanguage(language);
    const scopeDepth = settings.variableInspectorScopeDepth;
    if (
      runtimeMode === 'browser-preview' &&
      browserPreviewRefreshIntervalMs !== null &&
      browserPreviewRefreshIntervalMs !== 0
    ) {
      trackBrowserPreviewAutoRefreshOnce(
        track,
        language,
        browserPreviewRefreshIntervalMs
      );
    }
    const live = reportLiveRun(activeTab.id, code);
    const result = await runner.execute(code, {
      language,
      ...(activeTab.filePath ? { filePath: activeTab.filePath } : {}),
      tabId: activeTab.id,
      // Scratchpad auto-runs also answer top-level bindings.
      autoLog: autoLogEnabled && 'assignments',
      // Settings-level per-line timing; the runner also honors
      // an in-buffer // @time directive on its own.
      ...(useSettingsStore.getState().showLineTiming ? { lineTiming: true } : {}),
      ...(stdinBuffer !== undefined ? { stdin: stdinBuffer } : {}),
      ...(activeTab.inputArgs && activeTab.inputArgs.length > 0
        ? { args: activeTab.inputArgs }
        : {}),
      ...(resolved.timeoutPreset === 'override' ? { timeout: resolved.timeoutMs } : {}),
      ...(runtimeMode === 'browser-preview'
        ? { preserveBrowserPreviewOnFailure: true }
        : {}),
      ...(capturesScope ? { captureScope: true } : {}),
      ...(capturesScope && typeof scopeDepth === 'number'
        ? { scopeDepth }
        : {}),
      onConsole: consoleRun.onConsole,
      onLive: live.onLive,
    }).finally(live.end);

    if (shouldDiscard()) {
      // A newer run owns the pill now; only retract the countdown this run armed.
      if (deadlineAt !== null && useResultStore.getState().runDeadlineAt === deadlineAt) setRunDeadlineAt(null);
      finish();
      return;
    }
    setRunDeadlineAt(null);
    // A live refresh with no mounted preview panel settles as a quiet stop;
    // publishing it would wipe the console on every keystroke.
    if (runtimeMode === 'browser-preview' && result.cancelled) {
      return;
    }
    const failedLine = primaryExecutionError(result)?.line;
    settled = true;
    const runNumber = useResultStore.getState().settleTabRun(
      activeTab.id,
      { kind: executionKind(result), timeoutPreset: result.timeoutPreset, timeoutMs: result.timeoutMs },
      { durationMs: result.executionTime ?? null, ...(failedLine ? { line: failedLine } : {}) }
    );
    published = true;
    applyAutoRunResult({
      streamedConsole: consoleRun.settle(runNumber),
      autoLogEnabled,
      code,
      language,
      result,
      tabId: activeTab.id,
    });
  } catch (error) {
    if (armedDeadlineAt !== null && useResultStore.getState().runDeadlineAt === armedDeadlineAt) {
      setRunDeadlineAt(null);
    }
    if (!shouldDiscard()) {
      // Counts like a manual run that throws, so the meter never keeps the previous run's state.
      if (!settled) useResultStore.getState().settleTabRun(activeTab.id, { kind: 'error' }, { durationMs: null });
      setError({
        message: error instanceof Error ? error.message : String(error),
      });
      setDiagnostics([]);
    }
  } finally {
    if (!published) consoleRun.revert();
    // A run that settled drops the answers it kept; a discarded one leaves them to the run replacing it.
    if (!shouldDiscard()) useResultStore.setState({ keptAnswers: null });
    finish();
  }
}
