import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SEEDED_SCRATCHPAD_VERSION } from '../../src/renderer/onboarding/seedScratchpadMetadata';
import { prepareDesktopSmokeWorkspace, SMOKE_CASES } from '../../src/renderer/hooks/desktopSmokeRunner';
import { useSettingsStore } from '../../src/renderer/stores/settingsStore';
import { useUIStore } from '../../src/renderer/stores/uiStore';

describe('desktop smoke workspace preparation', () => {
  const initialSettings = useSettingsStore.getState();
  const initialUi = useUIStore.getState();
  const noticeDismiss = vi.fn();

  beforeEach(() => {
    noticeDismiss.mockReset();
    localStorage.clear();
    useSettingsStore.setState(initialSettings, true);
    useUIStore.setState(initialUi, true);
    useSettingsStore.setState({
      telemetryConsent: 'unset',
      hasCompletedOnboardingWelcome: false,
      hasCompletedOnboardingFirstRun: false,
      hasCompletedOnboardingFirstSnippet: false,
      onboardingWelcomeSeedVersion: 0,
      nativeExecutionAcknowledged: false,
    });
    useUIStore.getState().pushStatusNotice({
      tone: 'success',
      messageKey: 'onboarding.firstRun.message',
      onDismiss: noticeDismiss,
    });
  });

  afterEach(() => {
    useSettingsStore.setState(initialSettings, true);
    useUIStore.setState(initialUi, true);
    localStorage.clear();
  });

  it('uses a private, onboarding-free profile with unobstructed output chrome', () => {
    prepareDesktopSmokeWorkspace();

    expect(useSettingsStore.getState()).toMatchObject({
      telemetryConsent: 'declined',
      hasCompletedOnboardingWelcome: true,
      hasCompletedOnboardingFirstRun: true,
      hasCompletedOnboardingFirstSnippet: true,
      onboardingWelcomeSeedVersion: SEEDED_SCRATCHPAD_VERSION,
      nativeExecutionAcknowledged: true,
      layoutPreset: 'horizontal',
    });
    expect(useUIStore.getState()).toMatchObject({
      sidebarVisible: false,
      consoleVisible: true,
      statusNotice: null,
    });
    expect(noticeDismiss).toHaveBeenCalledOnce();
    expect(noticeDismiss).toHaveBeenCalledWith('auto');
  });
});

describe('desktop smoke cases', () => {
  it('lifts the loop guard on parent-timeout cases so the kill timer fires first', () => {
    const timeoutCases = SMOKE_CASES.filter(smokeCase => smokeCase.caseId.endsWith('-timeout'));
    expect(timeoutCases.map(smokeCase => smokeCase.caseId)).toEqual(['javascript-timeout', 'python-timeout']);
    for (const smokeCase of timeoutCases) {
      expect(smokeCase.maxLoopIterations, smokeCase.caseId).toBeGreaterThanOrEqual(1_000_000_000);
    }
    const jsTimeout = timeoutCases.find(smokeCase => smokeCase.caseId === 'javascript-timeout');
    expect(jsTimeout?.maxLoopIterations).toBe(Number.MAX_SAFE_INTEGER);
  });
});
