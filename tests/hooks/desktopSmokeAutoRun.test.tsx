import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadAutoRunExecution } from '@/hooks/autoRunExecutionLoader';
import { createSmokeTab } from '@/hooks/desktopSmokeRunner';
import { useAutoRun } from '@/hooks/useAutoRun';
import { runnerManager } from '@/runners';
import { useConsoleStore } from '@/stores/consoleStore';
import { useEditorStore } from '@/stores/editorStore';
import { useResultStore } from '@/stores/resultStore';
import { useSettingsStore } from '@/stores/settingsStore';
import type { FileTab } from '@/types/editor';

vi.mock('@/runners', () => ({
  runnerManager: {
    prepareRunner: vi.fn(),
    isSupported: vi.fn(),
    needsInitialization: vi.fn(),
    stop: vi.fn(),
  },
}));

const SOURCE = 'console.log("smoke-javascript");\n';
const pastEveryRunPolicy = 5_000;

/** Open the tab, leave a settled manual run's output in the console, then let the debounce elapse. */
async function settleManualRunThenWait(tab: FileTab): Promise<string[]> {
  useEditorStore.getState().addTab(tab);
  const hook = renderHook(() => useAutoRun());
  useConsoleStore.getState().addEntry({ type: 'log', content: 'smoke-javascript' });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(pastEveryRunPolicy);
  });
  const contents = useConsoleStore.getState().entries.map(entry => entry.content);
  hook.unmount();
  return contents;
}

describe('desktop smoke tabs and Scratchpad auto-run', () => {
  const initialEditor = useEditorStore.getState();
  const initialResult = useResultStore.getState();
  const initialSettings = useSettingsStore.getState();

  beforeEach(async () => {
    vi.useFakeTimers();
    await loadAutoRunExecution();
    vi.clearAllMocks();
    useEditorStore.setState({ ...initialEditor, tabs: [], activeTabId: null }, true);
    useResultStore.setState(initialResult, true);
    useSettingsStore.setState(initialSettings, true);
    useConsoleStore.getState().clear();
    vi.mocked(runnerManager.isSupported).mockReturnValue(true);
    // The auto-run is still in flight when the harness reads the console.
    vi.mocked(runnerManager.prepareRunner).mockResolvedValue({
      runner: { execute: vi.fn(() => new Promise(() => {})) },
      initialized: false,
    } as never);
  });

  afterEach(() => {
    vi.runOnlyPendingTimers();
    vi.useRealTimers();
    useEditorStore.setState(initialEditor, true);
    useResultStore.setState(initialResult, true);
    useSettingsStore.setState(initialSettings, true);
    useConsoleStore.getState().clear();
  });

  it('keeps the manual run output in the console for a smoke tab', async () => {
    const contents = await settleManualRunThenWait(
      createSmokeTab('javascript', 'smoke-javascript.js', SOURCE)
    );

    expect(runnerManager.prepareRunner).not.toHaveBeenCalled();
    expect(contents).toEqual(['smoke-javascript']);
  });

  it('would lose that output to the auto-run of a Scratchpad tab', async () => {
    const contents = await settleManualRunThenWait({
      ...createSmokeTab('javascript', 'smoke-javascript.js', SOURCE),
      workflowMode: 'scratchpad',
    });

    expect(runnerManager.prepareRunner).toHaveBeenCalled();
    expect(contents).toEqual([]);
  });
});
