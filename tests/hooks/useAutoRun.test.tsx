import { DEFAULT_RUN_POLICY_BY_GROUP } from '../../src/shared/runPolicy';
import { act, renderHook } from '@testing-library/react';
import { resetNativeToolchainStoreForTests, useNativeToolchainStore } from '@/stores/nativeToolchainStore';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAutoRun, AUTO_RUN_DEBOUNCE_MS, bucketAutoLogCount } from '@/hooks/useAutoRun';
import { runnerManager } from '@/runners';
import { useEditorStore } from '@/stores/editorStore';
import { useLicenseStore } from '@/stores/licenseStore';
import { useResultStore } from '@/stores/resultStore';
import { useConsoleStore } from '@/stores/consoleStore';
import { useSettingsStore } from '@/stores/settingsStore';
import { useExecutionHistoryStore } from '@/stores/executionHistoryStore';
import { useTimelineStore } from '@/stores/timelineStore';
import { useRunRegionStore } from '@/stores/runRegionStore';
import { loadAutoRunExecution } from '@/hooks/autoRunExecutionLoader';
import {
  claimNotebookRunner,
  resetNotebookRunnerLocksForTests,
} from '@/stores/notebookRunnerLockStore';

vi.mock('@/runners', () => ({
  runnerManager: {
    prepareRunner: vi.fn(),
    isSupported: vi.fn(),
    needsInitialization: vi.fn(),
    stop: vi.fn(),
  },
}));

function seedBrowserPreviewTab(content = 'document.body.textContent = "ready";') {
  useEditorStore.setState({
    tabs: [
      {
        id: 'tab-preview',
        name: 'preview.js',
        language: 'javascript',
        content,
        isDirty: false,
        runtimeMode: 'browser-preview',
        workflowMode: 'scratchpad',
      },
    ],
    activeTabId: 'tab-preview',
  });
}

function mockSuccessfulRunner() {
  const execute = vi.fn().mockResolvedValue({
    stdout: [],
    stderr: [],
    result: undefined,
    executionTime: 5,
    error: null,
  });
  vi.mocked(runnerManager.prepareRunner).mockResolvedValue({
    runner: { execute },
    initialized: false,
  });
  return execute;
}

describe('useAutoRun', () => {
  const initialEditor = useEditorStore.getState();
  const initialLicense = useLicenseStore.getState();
  const initialResult = useResultStore.getState();
  const initialSettings = useSettingsStore.getState();
  const initialHistory = useExecutionHistoryStore.getState();
  const originalLingua = window.lingua;

  beforeEach(async () => {
    vi.useFakeTimers();
    await loadAutoRunExecution();
    vi.clearAllMocks();
    useEditorStore.setState(initialEditor, true);
    useLicenseStore.setState(initialLicense, true);
    useSettingsStore.setState(initialSettings, true);
    useLicenseStore.setState({
      token: 'test.token',
      status: {
        kind: 'active',
        verification: {
          ok: true,
          state: 'active',
          supportWindowEndsAt: Date.now() + 86_400_000,
          payload: {
            productId: 'lingua-desktop',
            tier: 'pro',
            issuedTo: 'test@example.com',
            issuedAt: new Date().toISOString(),
            supportWindowEndsAt: new Date(Date.now() + 86_400_000).toISOString(),
            entitlements: [],
          },
        },
      },
      lastVerifiedAt: Date.now(),
    });
    useResultStore.setState(initialResult, true);
    useExecutionHistoryStore.setState(initialHistory, true);
    resetNotebookRunnerLocksForTests();
    // pre-acknowledge native execution so the existing
    // Go/Rust auto-run cases bypass the gate. The dedicated native-execution
    // test below explicitly resets this to `false` to exercise the
    // gate behaviour.
    useSettingsStore.setState({ nativeExecutionAcknowledged: true });
    vi.mocked(runnerManager.isSupported).mockReturnValue(true);
  });

  afterEach(() => {
    vi.runOnlyPendingTimers();
    vi.useRealTimers();
    useEditorStore.setState(initialEditor, true);
    useLicenseStore.setState(initialLicense, true);
    useResultStore.setState(initialResult, true);
    useSettingsStore.setState(initialSettings, true);
    useExecutionHistoryStore.setState(initialHistory, true);
    Object.defineProperty(window, 'lingua', {
      configurable: true,
      writable: true,
      value: originalLingua,
    });
  });

  it('never auto-runs a persisted notebook document or interferes with its kernel', async () => {
    const execute = mockSuccessfulRunner();
    const tab = {
      id: 'saved-notebook',
      name: 'saved.linguanb',
      kind: 'notebook' as const,
      language: 'typescript' as const,
      content: 'const persisted = 42;',
      isDirty: false,
      workflowMode: 'scratchpad' as const,
    };
    useEditorStore.setState({ tabs: [tab], activeTabId: tab.id });
    renderHook(() => useAutoRun());
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    expect(runnerManager.prepareRunner).not.toHaveBeenCalled();
    expect(runnerManager.stop).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
    await act(async () => {
      useEditorStore.setState({ tabs: [{ ...tab, content: 'const persisted = 43;' }] });
      await vi.advanceTimersByTimeAsync(2000);
    });
    expect(runnerManager.prepareRunner).not.toHaveBeenCalled();
    expect(runnerManager.stop).not.toHaveBeenCalled();
  });

  it('follows the run policy with Run state on: 500 ms for JS, never for Go', async () => {
    const execute = mockSuccessfulRunner();
    useEditorStore.setState({
      tabs: [{ id: 'tab-js', name: 'a.js', language: 'javascript', content: 'console.log(1)', isDirty: false, workflowMode: 'scratchpad' }],
      activeTabId: 'tab-js',
    });
    const { unmount } = renderHook(() => useAutoRun());
    await act(async () => {
      await vi.advanceTimersByTimeAsync(499);
    });
    expect(execute).not.toHaveBeenCalled();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(useResultStore.getState().ranCode).toMatchObject({ tabId: 'tab-js', code: 'console.log(1)' });
    unmount();

    useSettingsStore.setState({ runPolicyByGroup: { jsTs: 'manual', pythonRuby: 'pause', goRust: 'manual' } });
    renderHook(() => useAutoRun());
    act(() => useEditorStore.getState().updateContent('tab-js', 'console.log(2)'));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
    });
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it('stops an auto-run in flight when the policy turns Manual', async () => {
    const execute = vi.fn(() => new Promise(() => {}));
    vi.mocked(runnerManager.prepareRunner).mockResolvedValue({ runner: { execute }, initialized: false } as never);
    useSettingsStore.setState({ nativeExecutionAcknowledged: true });
    useEditorStore.setState({
      tabs: [{ id: 'tab-js', name: 'a.js', language: 'javascript', content: 'while (true) ;', isDirty: false, workflowMode: 'scratchpad' }],
      activeTabId: 'tab-js',
    });
    renderHook(() => useAutoRun());
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
    });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(useResultStore.getState().isAutoRunning).toBe(true);
    act(() => useSettingsStore.setState({ runPolicyByGroup: { jsTs: 'manual', pythonRuby: 'pause', goRust: 'manual' } }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(runnerManager.stop).toHaveBeenCalledWith('javascript', undefined);
    expect(useResultStore.getState().isAutoRunning).toBe(false);
  });

  it('runs again when an edit undone before the debounce aborted the run in flight', async () => {
    let settle: (value: unknown) => void = () => {};
    const execute = vi
      .fn()
      .mockImplementationOnce(() => new Promise(resolve => (settle = resolve)))
      .mockResolvedValue({ stdout: [], stderr: [], result: undefined, executionTime: 5, error: null });
    vi.mocked(runnerManager.prepareRunner).mockResolvedValue({ runner: { execute }, initialized: false } as never);
    const tab = { id: 'tab-js', name: 'a.js', language: 'javascript' as const, content: 'const a = 1;', isDirty: false, workflowMode: 'scratchpad' as const };
    useEditorStore.setState({ tabs: [tab], activeTabId: 'tab-js' });
    renderHook(() => useAutoRun());
    await act(async () => {
      await vi.advanceTimersByTimeAsync(AUTO_RUN_DEBOUNCE_MS);
    });
    expect(execute).toHaveBeenCalledTimes(1);
    act(() => useEditorStore.setState({ tabs: [{ ...tab, content: 'const a = 1;x' }] }));
    act(() => useEditorStore.setState({ tabs: [tab] }));
    await act(async () => {
      settle({ stdout: [], stderr: [], result: undefined, executionTime: 5, error: null });
      await vi.advanceTimersByTimeAsync(AUTO_RUN_DEBOUNCE_MS);
    });
    expect(execute).toHaveBeenCalledTimes(2);
    expect(useResultStore.getState().isAutoRunning).toBe(false);
  });

  it('drops the answers it kept once the run settles', async () => {
    mockSuccessfulRunner();
    useEditorStore.setState({
      tabs: [{ id: 'tab-js', name: 'a.js', language: 'javascript', content: 'const a = 2;', isDirty: false, workflowMode: 'scratchpad' }],
      activeTabId: 'tab-js',
    });
    renderHook(() => useAutoRun());
    act(() =>
      useResultStore.setState({
        lineResults: [{ line: 1, type: 'autoLog', value: '1' }],
        ranCode: { tabId: 'tab-js', code: 'const a = 1;', input: '', at: 0 },
        tabRuns: { 'tab-js': { count: 1, runs: [] } },
      })
    );
    const kept: unknown[] = [];
    const unsubscribe = useResultStore.subscribe(state => kept.push(state.keptAnswers));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(AUTO_RUN_DEBOUNCE_MS);
    });
    unsubscribe();
    expect(kept).toContainEqual({ tabId: 'tab-js', run: 1 });
    expect(useResultStore.getState().isAutoRunning).toBe(false);
    expect(useResultStore.getState().keptAnswers).toBeNull();
  });

  it('drops the tab recording when Scratchpad runs again', async () => {
    mockSuccessfulRunner();
    useEditorStore.setState({
      tabs: [{ id: 'tab-js', name: 'a.js', language: 'javascript', content: 'console.log(1)', isDirty: false, workflowMode: 'scratchpad' }],
      activeTabId: 'tab-js',
    });
    useTimelineStore.setState({ recording: { tabId: 'tab-js', steps: [], total: 0, truncated: false, limited: false }, current: 0 });
    const region = { index: 0, name: 'a', markerLine: 1, startLine: 1, endLine: 1 };
    useRunRegionStore.setState({ last: { tabId: 'tab-js', region, ranAt: 0, executionTime: 1, ok: true, message: '', rows: [] } });
    renderHook(() => useAutoRun());
    await act(async () => {
      await vi.advanceTimersByTimeAsync(AUTO_RUN_DEBOUNCE_MS);
    });
    expect(useTimelineStore.getState().recording).toBeNull();
    expect(useRunRegionStore.getState().last).toBeNull();
  });

  it('buckets auto-log counts into the telemetry allowlist', () => {
    expect(bucketAutoLogCount(0)).toBe('1');
    expect(bucketAutoLogCount(1)).toBe('1');
    expect(bucketAutoLogCount(5)).toBe('2-5');
    expect(bucketAutoLogCount(20)).toBe('6-20');
    expect(bucketAutoLogCount(21)).toBe('20-plus');
  });

  it('debounces rapid Browser preview edits into one 300 ms refresh without history', async () => {
    const execute = mockSuccessfulRunner();
    seedBrowserPreviewTab();
    useExecutionHistoryStore.getState().record({
      language: 'javascript',
      status: 'ok',
      durationMs: 1,
    });
    const historyBefore = useExecutionHistoryStore.getState().entries;

    renderHook(() => useAutoRun());

    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
      const tab = useEditorStore.getState().tabs[0]!;
      useEditorStore.setState({
        tabs: [{ ...tab, content: 'document.body.textContent = "first";' }],
        activeTabId: tab.id,
      });
      await vi.advanceTimersByTimeAsync(100);
      useEditorStore.setState({
        tabs: [{ ...tab, content: 'document.body.textContent = "second";' }],
        activeTabId: tab.id,
      });
      await vi.advanceTimersByTimeAsync(299);
    });

    expect(execute).not.toHaveBeenCalled();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });

    expect(runnerManager.prepareRunner).toHaveBeenCalledTimes(1);
    expect(runnerManager.prepareRunner).toHaveBeenCalledWith('javascript', 'browser-preview');
    expect(execute).toHaveBeenCalledTimes(1);
    expect(useExecutionHistoryStore.getState().entries).toEqual(historyBefore);
  });

  it('keeps the console when a live preview refresh finds no mounted panel', async () => {
    const execute = vi.fn().mockResolvedValue({
      stdout: [], stderr: [], executionTime: 0, error: null, cancelled: true, kind: 'stopped',
    });
    vi.mocked(runnerManager.prepareRunner).mockResolvedValue({ runner: { execute }, initialized: false });
    seedBrowserPreviewTab();
    useConsoleStore.getState().clear();
    useConsoleStore.getState().addEntries([{ type: 'log', args: ['kept'] } as never]);

    renderHook(() => useAutoRun());
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300);
    });

    expect(execute).toHaveBeenCalledTimes(1);
    expect(useConsoleStore.getState().entries).toHaveLength(1);
    expect(useResultStore.getState().runTermination).toBeNull();
  });

  it('names the running tab in the execution context', async () => {
    const execute = mockSuccessfulRunner();
    seedBrowserPreviewTab();

    renderHook(() => useAutoRun());
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300);
    });

    // Runners that need workspace state (Browser preview reads sibling
    // css / html tabs) look it up by this id instead of callers seeding it.
    expect(execute).toHaveBeenCalledTimes(1);
    expect(execute).toHaveBeenCalledWith(
      'document.body.textContent = "ready";',
      expect.objectContaining({ tabId: 'tab-preview' })
    );
  });

  it('Off leaves Browser preview manual-only', async () => {
    mockSuccessfulRunner();
    useSettingsStore.setState({ browserPreviewRefreshIntervalMs: 0 });
    seedBrowserPreviewTab();

    renderHook(() => useAutoRun());
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });

    expect(runnerManager.prepareRunner).not.toHaveBeenCalled();
    expect(useResultStore.getState().isAutoRunning).toBe(false);
  });

  it('a first-line 1000 override wins over the 300 ms setting', async () => {
    const execute = mockSuccessfulRunner();
    seedBrowserPreviewTab('// @preview-refresh 1000\ndocument.body.textContent = "slow";');

    renderHook(() => useAutoRun());
    await act(async () => {
      await vi.advanceTimersByTimeAsync(999);
    });
    expect(execute).not.toHaveBeenCalled();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it('switching runtime cancels an in-flight Browser preview refresh', async () => {
    const execute = vi.fn(() => new Promise(() => {}));
    vi.mocked(runnerManager.prepareRunner).mockResolvedValue({
      runner: { execute },
      initialized: false,
    });
    seedBrowserPreviewTab();

    renderHook(() => useAutoRun());
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300);
    });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(useResultStore.getState().isAutoRunning).toBe(true);

    await act(async () => {
      const tab = useEditorStore.getState().tabs[0]!;
      useEditorStore.setState({
        tabs: [{ ...tab, runtimeMode: 'worker' }],
        activeTabId: tab.id,
      });
      await Promise.resolve();
    });

    expect(runnerManager.stop).toHaveBeenCalledWith('javascript', 'browser-preview');
    expect(useResultStore.getState().isAutoRunning).toBe(false);
    expect(useResultStore.getState().executionSource).toBeNull();
  });

  it('does not auto-run desktop-only languages on the web build ', async () => {
    Object.defineProperty(window, 'lingua', {
      configurable: true,
      writable: true,
      value: { platform: 'web' },
    });
    useEditorStore.setState({
      tabs: [
        {
          id: 'tab-go',
          name: 'main.go',
          language: 'go',
          content: 'package main\nfunc main() {}\n',
          isDirty: false,
        },
      ],
      activeTabId: 'tab-go',
    });
    useResultStore.setState({
      fullOutput: 'stale output',
      executionSource: 'auto',
    });

    renderHook(() => useAutoRun());

    await act(async () => {
      await vi.advanceTimersByTimeAsync(AUTO_RUN_DEBOUNCE_MS + 50);
    });

    expect(runnerManager.prepareRunner).not.toHaveBeenCalled();
    expect(useResultStore.getState().fullOutput).toBe('');
    expect(useResultStore.getState().executionSource).toBeNull();
  });

  it('does not auto-run a restored desktop JS mode on the web build', async () => {
    Object.defineProperty(window, 'lingua', {
      configurable: true,
      writable: true,
      value: { platform: 'web' },
    });
    useEditorStore.setState({
      tabs: [
        {
          id: 'restored-node-web',
          name: 'main.js',
          language: 'javascript',
          content: 'console.log(1)',
          isDirty: false,
          runtimeMode: 'node',
          workflowMode: 'scratchpad',
        },
      ],
      activeTabId: 'restored-node-web',
    });
    renderHook(() => useAutoRun());
    await act(async () => {
      await vi.advanceTimersByTimeAsync(AUTO_RUN_DEBOUNCE_MS + 50);
    });
    expect(runnerManager.prepareRunner).not.toHaveBeenCalled();
  });

  it('still auto-runs desktop-only languages on the desktop build', async () => {
    Object.defineProperty(window, 'lingua', {
      configurable: true,
      writable: true,
      value: { platform: 'darwin' },
    });
    vi.mocked(runnerManager.prepareRunner).mockResolvedValue({
      runner: {
        execute: vi.fn().mockResolvedValue({
          stdout: [{ type: 'log', args: ['ok'] }],
          stderr: [],
          result: undefined,
          executionTime: 12,
          error: null,
        }),
      },
    });
    useEditorStore.setState({
      tabs: [
        {
          id: 'tab-go',
          name: 'main.go',
          language: 'go',
          content: 'package main\nfunc main() {}\n',
          isDirty: false,
        },
      ],
      activeTabId: 'tab-go',
    });
    // Go and Rust default to Manual; this covers a run policy that opts in.
    useSettingsStore.setState({ runPolicyByGroup: { ...DEFAULT_RUN_POLICY_BY_GROUP, goRust: 'keystroke' }, nativeExecutionAcknowledged: true });

    renderHook(() => useAutoRun());

    await act(async () => {
      await vi.advanceTimersByTimeAsync(AUTO_RUN_DEBOUNCE_MS + 50);
    });

    // prepareRunner gained an optional
    // runtimeMode arg. Non-JS/TS tabs leave runtimeMode undefined.
    expect(runnerManager.prepareRunner).toHaveBeenCalledWith('go', undefined);
    expect(useResultStore.getState().executionSource).toBe('auto');
  });

  it('does not let a pending auto-run cancel a manual execution', async () => {
    useResultStore.setState({ isManualRunning: true });
    useEditorStore.setState({
      tabs: [
        {
          id: 'tab-js',
          name: 'main.js',
          language: 'javascript',
          content: 'while (true) {}\n',
          isDirty: false,
        },
      ],
      activeTabId: 'tab-js',
    });

    renderHook(() => useAutoRun());

    await act(async () => {
      await vi.advanceTimersByTimeAsync(AUTO_RUN_DEBOUNCE_MS + 50);
    });

    expect(runnerManager.prepareRunner).not.toHaveBeenCalled();
    expect(useResultStore.getState().executionSource).toBeNull();
  });

  it('does not let an in-flight auto-run overwrite a manual execution', async () => {
    let resolveExecute!: (value: {
      stdout: Array<{ type: 'log'; args: string[] }>;
      stderr: [];
      result: undefined;
      executionTime: number;
      error: null;
    }) => void;
    const execute = vi.fn(
      () =>
        new Promise<{
          stdout: Array<{ type: 'log'; args: string[] }>;
          stderr: [];
          result: undefined;
          executionTime: number;
          error: null;
        }>(resolve => {
          resolveExecute = resolve;
        })
    );
    vi.mocked(runnerManager.prepareRunner).mockResolvedValue({
      runner: { execute },
    });
    useEditorStore.setState({
      tabs: [
        {
          id: 'tab-js',
          name: 'main.js',
          language: 'javascript',
          content: 'await new Promise(() => {})\n',
          isDirty: false,
        },
      ],
      activeTabId: 'tab-js',
    });

    renderHook(() => useAutoRun());

    await act(async () => {
      await vi.advanceTimersByTimeAsync(AUTO_RUN_DEBOUNCE_MS + 50);
    });
    expect(execute).toHaveBeenCalledTimes(1);

    useResultStore.setState({
      isManualRunning: true,
      executionSource: 'manual',
      fullOutput: 'manual output',
    });
    useResultStore.setState({ isManualRunning: false });

    await act(async () => {
      resolveExecute({
        stdout: [{ type: 'log', args: ['stale auto output'] }],
        stderr: [],
        result: undefined,
        executionTime: 12,
        error: null,
      });
      await Promise.resolve();
    });

    expect(useResultStore.getState().executionSource).toBe('manual');
    expect(useResultStore.getState().fullOutput).toBe('manual output');
  });

  it('does not let an older auto-run overwrite a newer auto-run', async () => {
    const resolvers: Array<
      (value: {
        stdout: Array<{ type: 'log'; args: string[] }>;
        stderr: [];
        result: undefined;
        executionTime: number;
        error: null;
      }) => void
    > = [];
    const execute = vi.fn(
      () =>
        new Promise<{
          stdout: Array<{ type: 'log'; args: string[] }>;
          stderr: [];
          result: undefined;
          executionTime: number;
          error: null;
        }>(resolve => {
          resolvers.push(resolve);
        })
    );
    vi.mocked(runnerManager.prepareRunner).mockResolvedValue({
      runner: { execute },
    });
    useEditorStore.setState({
      tabs: [
        {
          id: 'tab-js',
          name: 'main.js',
          language: 'javascript',
          content: 'console.log("first")\n',
          isDirty: false,
        },
      ],
      activeTabId: 'tab-js',
    });

    renderHook(() => useAutoRun());

    await act(async () => {
      await vi.advanceTimersByTimeAsync(AUTO_RUN_DEBOUNCE_MS + 50);
    });
    expect(execute).toHaveBeenCalledTimes(1);

    act(() => {
      useEditorStore.setState({
        tabs: [
          {
            id: 'tab-js',
            name: 'main.js',
            language: 'javascript',
            content: 'console.log("second")\n',
            isDirty: false,
          },
        ],
        activeTabId: 'tab-js',
      });
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(AUTO_RUN_DEBOUNCE_MS + 50);
    });
    expect(execute).toHaveBeenCalledTimes(2);

    await act(async () => {
      resolvers[1]?.({
        stdout: [{ type: 'log', args: ['second auto output'] }],
        stderr: [],
        result: undefined,
        executionTime: 9,
        error: null,
      });
      await Promise.resolve();
    });

    expect(useResultStore.getState().lineResults).toMatchObject([{ value: 'second auto output' }]);

    await act(async () => {
      resolvers[0]?.({
        stdout: [{ type: 'log', args: ['stale first output'] }],
        stderr: [],
        result: undefined,
        executionTime: 15,
        error: null,
      });
      await Promise.resolve();
    });

    expect(useResultStore.getState().lineResults).toMatchObject([{ value: 'second auto output' }]);
  });

  it('gates an incomplete JS buffer and never calls the runner', async () => {
    useEditorStore.setState({
      tabs: [
        {
          id: 'tab-js-incomplete',
          name: 'main.js',
          language: 'javascript',
          content: 'for (let i = ',
          isDirty: false,
        },
      ],
      activeTabId: 'tab-js-incomplete',
    });

    renderHook(() => useAutoRun());

    await act(async () => {
      await vi.advanceTimersByTimeAsync(AUTO_RUN_DEBOUNCE_MS + 50);
    });

    expect(runnerManager.prepareRunner).not.toHaveBeenCalled();
    expect(useResultStore.getState().autoRunGateReason).toBe('incomplete');
    expect(useResultStore.getState().isAutoRunning).toBe(false);
  });

  it('clears the gate reason when the buffer becomes complete', async () => {
    vi.mocked(runnerManager.prepareRunner).mockResolvedValue({
      runner: {
        execute: vi.fn().mockResolvedValue({
          stdout: [{ type: 'log', args: ['0'] }],
          stderr: [],
          result: undefined,
          executionTime: 4,
          error: null,
        }),
      },
    });
    useEditorStore.setState({
      tabs: [
        {
          id: 'tab-js-complete',
          name: 'main.js',
          language: 'javascript',
          content: 'console.log(0);',
          isDirty: false,
        },
      ],
      activeTabId: 'tab-js-complete',
    });

    renderHook(() => useAutoRun());

    await act(async () => {
      await vi.advanceTimersByTimeAsync(AUTO_RUN_DEBOUNCE_MS + 50);
    });

    expect(runnerManager.prepareRunner).toHaveBeenCalledWith('javascript', undefined);
    expect(useResultStore.getState().autoRunGateReason).toBe('ok');
  });

  it('restores the last successful snapshot on a gated keystroke', async () => {
    // Land a real run first so the snapshot captures naturally — the
    // tab-switch useEffect intentionally clears the snapshot on
    // mount, so we cannot just seed it via setState ahead of time.
    vi.mocked(runnerManager.prepareRunner).mockResolvedValue({
      runner: {
        execute: vi.fn().mockResolvedValue({
          stdout: [{ type: 'log', args: ['42'] }],
          stderr: [],
          result: undefined,
          stdinConsumed: { count: 1, total: 2 },
          executionTime: 7,
          error: null,
        }),
      },
    });
    useEditorStore.setState({
      tabs: [
        {
          id: 'tab-js-snapshot',
          name: 'main.js',
          language: 'javascript',
          content: 'const x = 1;',
          isDirty: false,
        },
      ],
      activeTabId: 'tab-js-snapshot',
    });

    renderHook(() => useAutoRun());

    // First debounce window: the complete buffer runs and the
    // snapshot captures.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(AUTO_RUN_DEBOUNCE_MS + 50);
    });
    const snapshotAfterRun = useResultStore.getState().lastSuccessfulSnapshot;
    expect(snapshotAfterRun).not.toBeNull();
    const goodLineResults = snapshotAfterRun!.lineResults;
    expect(snapshotAfterRun!.executionTime).toBe(7);
    expect(snapshotAfterRun!.stdinConsumed).toEqual({ count: 1, total: 2 });

    // Now flip the buffer to an obviously-incomplete shape; the
    // gate should short-circuit and restore the captured snapshot.
    act(() => {
      useEditorStore.setState({
        tabs: [
          {
            id: 'tab-js-snapshot',
            name: 'main.js',
            language: 'javascript',
            content: 'const x = ',
            isDirty: false,
          },
        ],
        activeTabId: 'tab-js-snapshot',
      });
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(AUTO_RUN_DEBOUNCE_MS + 50);
    });

    expect(runnerManager.prepareRunner).toHaveBeenCalledTimes(1);
    expect(useResultStore.getState().autoRunGateReason).toBe('incomplete');
    expect(useResultStore.getState().lineResults).toEqual(goodLineResults);
    expect(useResultStore.getState().executionTime).toBe(7);
    expect(useResultStore.getState().stdinConsumed).toEqual({
      count: 1,
      total: 2,
    });
  });

  it('does NOT auto-run when workflow mode is `run`', async () => {
    // A complete JS buffer in Run mode must not auto-execute. The
    // user opted out of Scratchpad behavior on this tab; the only
    // way to produce output is the manual Run gesture.
    useEditorStore.setState({
      tabs: [
        {
          id: 'tab-js-run',
          name: 'main.js',
          language: 'javascript',
          content: 'console.log("hello");',
          isDirty: false,
          workflowMode: 'run',
        },
      ],
      activeTabId: 'tab-js-run',
    });

    renderHook(() => useAutoRun());

    await act(async () => {
      await vi.advanceTimersByTimeAsync(AUTO_RUN_DEBOUNCE_MS + 50);
    });

    expect(runnerManager.prepareRunner).not.toHaveBeenCalled();
    expect(useResultStore.getState().executionSource).toBeNull();
    expect(useResultStore.getState().isAutoRunning).toBe(false);
  });

  it('does NOT auto-run when workflow mode is `debug`', async () => {
    useEditorStore.setState({
      tabs: [
        {
          id: 'tab-js-debug',
          name: 'main.js',
          language: 'javascript',
          content: 'console.log("hello");',
          isDirty: false,
          workflowMode: 'debug',
        },
      ],
      activeTabId: 'tab-js-debug',
    });

    renderHook(() => useAutoRun());

    await act(async () => {
      await vi.advanceTimersByTimeAsync(AUTO_RUN_DEBOUNCE_MS + 50);
    });

    expect(runnerManager.prepareRunner).not.toHaveBeenCalled();
    expect(useResultStore.getState().executionSource).toBeNull();
  });

  it('clears a visible Scratchpad gate when switching to Run mode', async () => {
    useEditorStore.setState({
      tabs: [
        {
          id: 'tab-js-gated-mode-switch',
          name: 'main.js',
          language: 'javascript',
          content: 'const x = ',
          isDirty: false,
          workflowMode: 'scratchpad',
        },
      ],
      activeTabId: 'tab-js-gated-mode-switch',
    });

    renderHook(() => useAutoRun());

    await act(async () => {
      await vi.advanceTimersByTimeAsync(AUTO_RUN_DEBOUNCE_MS + 50);
    });

    expect(runnerManager.prepareRunner).not.toHaveBeenCalled();
    expect(useResultStore.getState().autoRunGateReason).toBe('incomplete');

    act(() => {
      const tab = useEditorStore.getState().tabs[0]!;
      useEditorStore.setState({
        tabs: [{ ...tab, workflowMode: 'run' }],
        activeTabId: tab.id,
      });
    });

    expect(useResultStore.getState().autoRunGateReason).toBeNull();
    expect(useResultStore.getState().isAutoRunning).toBe(false);
    expect(useResultStore.getState().executionSource).toBeNull();
  });

  it('cancels an in-flight Scratchpad auto-run when switching to Run mode', async () => {
    let resolveExecute!: (value: {
      stdout: Array<{ type: 'log'; args: string[] }>;
      stderr: [];
      result: undefined;
      executionTime: number;
      error: null;
    }) => void;
    const execute = vi.fn(
      () =>
        new Promise<{
          stdout: Array<{ type: 'log'; args: string[] }>;
          stderr: [];
          result: undefined;
          executionTime: number;
          error: null;
        }>(resolve => {
          resolveExecute = resolve;
        })
    );
    vi.mocked(runnerManager.prepareRunner).mockResolvedValue({
      runner: { execute },
    });
    useEditorStore.setState({
      tabs: [
        {
          id: 'tab-js-inflight-mode-switch',
          name: 'main.js',
          language: 'javascript',
          content: 'console.log("stale auto");',
          isDirty: false,
          workflowMode: 'scratchpad',
        },
      ],
      activeTabId: 'tab-js-inflight-mode-switch',
    });

    renderHook(() => useAutoRun());

    await act(async () => {
      await vi.advanceTimersByTimeAsync(AUTO_RUN_DEBOUNCE_MS + 50);
    });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(useResultStore.getState().isAutoRunning).toBe(true);
    expect(useResultStore.getState().executionSource).toBe('auto');

    act(() => {
      const tab = useEditorStore.getState().tabs[0]!;
      useEditorStore.setState({
        tabs: [{ ...tab, workflowMode: 'run' }],
        activeTabId: tab.id,
      });
    });

    expect(useResultStore.getState().isAutoRunning).toBe(false);
    expect(useResultStore.getState().executionSource).toBeNull();

    await act(async () => {
      resolveExecute({
        stdout: [{ type: 'log', args: ['stale auto output'] }],
        stderr: [],
        result: undefined,
        executionTime: 12,
        error: null,
      });
      await Promise.resolve();
    });

    expect(useResultStore.getState().lineResults).toEqual([]);
    expect(useResultStore.getState().fullOutput).toBe('');
    expect(useResultStore.getState().executionSource).toBeNull();
  });

  it('cancels an in-flight Scratchpad auto-run when the buffer becomes empty', async () => {
    let resolveExecute!: (value: {
      stdout: Array<{ type: 'log'; args: string[] }>;
      stderr: [];
      result: undefined;
      executionTime: number;
      error: null;
    }) => void;
    const execute = vi.fn(
      () =>
        new Promise<{
          stdout: Array<{ type: 'log'; args: string[] }>;
          stderr: [];
          result: undefined;
          executionTime: number;
          error: null;
        }>(resolve => {
          resolveExecute = resolve;
        })
    );
    vi.mocked(runnerManager.prepareRunner).mockResolvedValue({
      runner: { execute },
    });
    useEditorStore.setState({
      tabs: [
        {
          id: 'tab-js-empty-inflight',
          name: 'main.js',
          language: 'javascript',
          content: 'console.log("pending");',
          isDirty: false,
          workflowMode: 'scratchpad',
        },
      ],
      activeTabId: 'tab-js-empty-inflight',
    });

    renderHook(() => useAutoRun());

    await act(async () => {
      await vi.advanceTimersByTimeAsync(AUTO_RUN_DEBOUNCE_MS + 50);
    });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(useResultStore.getState().isAutoRunning).toBe(true);
    expect(useResultStore.getState().executionSource).toBe('auto');

    act(() => {
      const tab = useEditorStore.getState().tabs[0]!;
      useEditorStore.setState({
        tabs: [{ ...tab, content: '' }],
        activeTabId: tab.id,
      });
    });

    expect(useResultStore.getState().isAutoRunning).toBe(false);
    expect(useResultStore.getState().executionSource).toBeNull();

    await act(async () => {
      resolveExecute({
        stdout: [{ type: 'log', args: ['stale auto output'] }],
        stderr: [],
        result: undefined,
        executionTime: 12,
        error: null,
      });
      await Promise.resolve();
    });

    expect(useResultStore.getState().lineResults).toEqual([]);
    expect(useResultStore.getState().fullOutput).toBe('');
    expect(useResultStore.getState().executionSource).toBeNull();
  });

  it('still auto-runs (and gates) when workflow mode is `scratchpad`', async () => {
    // Sanity check that the workflow-mode short-circuit doesn't
    // accidentally suppress Scratchpad-mode auto-run.
    vi.mocked(runnerManager.prepareRunner).mockResolvedValue({
      runner: {
        execute: vi.fn().mockResolvedValue({
          stdout: [{ type: 'log', args: ['7'] }],
          stderr: [],
          result: undefined,
          executionTime: 3,
          error: null,
        }),
      },
    });
    useEditorStore.setState({
      tabs: [
        {
          id: 'tab-js-scratch',
          name: 'main.js',
          language: 'javascript',
          content: 'console.log(7);',
          isDirty: false,
          workflowMode: 'scratchpad',
        },
      ],
      activeTabId: 'tab-js-scratch',
    });

    renderHook(() => useAutoRun());

    await act(async () => {
      await vi.advanceTimersByTimeAsync(AUTO_RUN_DEBOUNCE_MS + 50);
    });

    expect(runnerManager.prepareRunner).toHaveBeenCalledWith('javascript', undefined);
  });

  it('re-runs the same Scratchpad buffer when auto-log is toggled', async () => {
    const execute = vi.fn().mockResolvedValue({
      stdout: [],
      stderr: [],
      result: undefined,
      executionTime: 3,
      error: null,
    });
    vi.mocked(runnerManager.prepareRunner).mockResolvedValue({
      runner: { execute },
    });
    useSettingsStore.setState({
      scratchpadAutoLogByLanguage: { javascript: false, typescript: false },
    });
    useEditorStore.setState({
      tabs: [
        {
          id: 'tab-js-auto-log-toggle',
          name: 'main.js',
          language: 'javascript',
          content: 'const x = 1;\nx + 1',
          isDirty: false,
          workflowMode: 'scratchpad',
        },
      ],
      activeTabId: 'tab-js-auto-log-toggle',
    });

    renderHook(() => useAutoRun());

    await act(async () => {
      await vi.advanceTimersByTimeAsync(AUTO_RUN_DEBOUNCE_MS + 50);
    });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(execute).toHaveBeenLastCalledWith('const x = 1;\nx + 1', {
      autoLog: false,
      language: 'javascript',
      tabId: 'tab-js-auto-log-toggle',
      // auto-run requests a scope capture for
      // inspector-supported languages so the toggle lights up on
      // the first clean run.
      captureScope: true,
      scopeDepth: 1,      onConsole: expect.any(Function),
      onLive: expect.any(Function),
    });

    act(() => {
      useSettingsStore.setState({
        scratchpadAutoLogByLanguage: {
          javascript: true,
          typescript: false,
        },
      });
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(AUTO_RUN_DEBOUNCE_MS + 50);
    });
    expect(execute).toHaveBeenCalledTimes(2);
    expect(execute).toHaveBeenLastCalledWith('const x = 1;\nx + 1', {
      autoLog: 'assignments',
      language: 'javascript',
      tabId: 'tab-js-auto-log-toggle',
      captureScope: true,
      scopeDepth: 1,      onConsole: expect.any(Function),
      onLive: expect.any(Function),
    });
  });

  it('re-runs the same Scratchpad buffer when stdin changes', async () => {
    const execute = vi.fn().mockResolvedValue({
      stdout: [],
      stderr: [],
      result: undefined,
      executionTime: 3,
      error: null,
      stdinConsumed: { count: 1, total: 1 },
    });
    vi.mocked(runnerManager.prepareRunner).mockResolvedValue({
      runner: { execute },
    });
    useEditorStore.setState({
      tabs: [
        {
          id: 'tab-js-stdin-toggle',
          name: 'main.js',
          language: 'javascript',
          content: 'prompt()',
          isDirty: false,
          workflowMode: 'scratchpad',
        },
      ],
      activeTabId: 'tab-js-stdin-toggle',
    });

    renderHook(() => useAutoRun());

    await act(async () => {
      await vi.advanceTimersByTimeAsync(AUTO_RUN_DEBOUNCE_MS + 50);
    });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(execute).toHaveBeenLastCalledWith('prompt()', {
      autoLog: 'assignments',
      language: 'javascript',
      tabId: 'tab-js-stdin-toggle',
      captureScope: true,
      scopeDepth: 1,      onConsole: expect.any(Function),
      onLive: expect.any(Function),
    });

    act(() => {
      useEditorStore.setState({
        tabs: [
          {
            id: 'tab-js-stdin-toggle',
            name: 'main.js',
            language: 'javascript',
            content: 'prompt()',
            isDirty: false,
            workflowMode: 'scratchpad',
            stdinBuffer: 'Ada',
          },
        ],
        activeTabId: 'tab-js-stdin-toggle',
      });
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(AUTO_RUN_DEBOUNCE_MS + 50);
    });
    expect(execute).toHaveBeenCalledTimes(2);
    expect(execute).toHaveBeenLastCalledWith('prompt()', {
      autoLog: 'assignments',
      language: 'javascript',
      tabId: 'tab-js-stdin-toggle',
      stdin: 'Ada',
      captureScope: true,
      scopeDepth: 1,      onConsole: expect.any(Function),
      onLive: expect.any(Function),
    });
    expect(useResultStore.getState().stdinConsumed).toEqual({
      count: 1,
      total: 1,
    });
  });

  it('does NOT auto-run Go when native execution is unacknowledged', async () => {
    // The trust-boundary modal lives behind manual Run; auto-run on a
    // Go tab the user never opted into would silently invoke the
    // host toolchain. The gate must short-circuit before
    // `prepareRunner` is even reached.
    Object.defineProperty(window, 'lingua', {
      configurable: true,
      writable: true,
      value: { platform: 'darwin' },
    });
    useSettingsStore.setState({ nativeExecutionAcknowledged: false });
    useEditorStore.setState({
      tabs: [
        {
          id: 'tab-go-unacked',
          name: 'main.go',
          language: 'go',
          content: 'package main\nfunc main() {}\n',
          isDirty: false,
        },
      ],
      activeTabId: 'tab-go-unacked',
    });

    renderHook(() => useAutoRun());

    await act(async () => {
      await vi.advanceTimersByTimeAsync(AUTO_RUN_DEBOUNCE_MS + 50);
    });

    expect(runnerManager.prepareRunner).not.toHaveBeenCalled();
    expect(useResultStore.getState().executionSource).toBeNull();
  });

  it('does NOT auto-run a Go tab whose binary was reported missing', async () => {
    // Run is disabled there; Scratchpad must not spawn a detect on every edit.
    Object.defineProperty(window, 'lingua', {
      configurable: true,
      writable: true,
      value: { platform: 'darwin', go: { detect: vi.fn() } },
    });
    useNativeToolchainStore.getState().report('go', { installed: false, reason: 'missing' });
    useEditorStore.setState({
      tabs: [
        { id: 'tab-go-missing', name: 'main.go', language: 'go', content: 'package main\nfunc main() {}\n', isDirty: false },
      ],
      activeTabId: 'tab-go-missing',
    });

    try {
      renderHook(() => useAutoRun());
      await act(async () => {
        await vi.advanceTimersByTimeAsync(AUTO_RUN_DEBOUNCE_MS + 50);
      });
      expect(runnerManager.prepareRunner).not.toHaveBeenCalled();
    } finally {
      resetNativeToolchainStoreForTests();
    }
  });

  describe('in-flight run ownership', () => {
    function deferredRunner() {
      let resolveRun!: (result: unknown) => void;
      const execute = vi.fn(
        () => new Promise(resolve => {
          resolveRun = resolve;
        })
      );
      vi.mocked(runnerManager.prepareRunner).mockResolvedValue({
        runner: { execute },
        initialized: false,
      } as never);
      return { execute, resolve: (result: unknown) => resolveRun(result) };
    }

    const scratchpadTab = (id: string, content: string) => ({
      id,
      name: `${id}.js`,
      language: 'javascript' as const,
      content,
      isDirty: true,
      runtimeMode: 'worker' as const,
      workflowMode: 'scratchpad' as const,
    });

    it('keeps the run when the tab is replaced with the same input', async () => {
      const run = deferredRunner();
      useEditorStore.setState({ tabs: [scratchpadTab('same', '1 + 1')], activeTabId: 'same' });
      renderHook(() => useAutoRun());
      await act(async () => {
        await vi.advanceTimersByTimeAsync(AUTO_RUN_DEBOUNCE_MS + 50);
      });
      expect(run.execute).toHaveBeenCalledOnce();

      act(() => {
        // A save commit and arming a one-shot timeout both replace the tab object.
        useEditorStore.setState(state => ({
          tabs: state.tabs.map(tab => ({ ...tab, isDirty: false })),
        }));
        useEditorStore.getState().setTabNextRunTimeoutOverride('same', 60_000);
      });
      await act(async () => {
        run.resolve({ stdout: [{ type: 'log', args: ['2'], line: 1 }], stderr: [], executionTime: 1 });
        await vi.advanceTimersByTimeAsync(AUTO_RUN_DEBOUNCE_MS * 2);
      });

      expect(run.execute).toHaveBeenCalledOnce();
      expect(useResultStore.getState().lineResults).toEqual([{ line: 1, type: 'log', value: '2' }]);
      expect(useResultStore.getState().isAutoRunning).toBe(false);
    });

    it('runs a tab switched to even when it holds the same code as the last one', async () => {
      const execute = mockSuccessfulRunner();
      useEditorStore.setState({
        tabs: [scratchpadTab('first', '1 + 1'), scratchpadTab('second', '1 + 1')],
        activeTabId: 'first',
      });
      renderHook(() => useAutoRun());
      await act(async () => {
        await vi.advanceTimersByTimeAsync(AUTO_RUN_DEBOUNCE_MS + 50);
      });
      expect(execute).toHaveBeenCalledOnce();

      act(() => useEditorStore.setState({ activeTabId: 'second' }));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(AUTO_RUN_DEBOUNCE_MS + 50);
      });

      expect(execute).toHaveBeenCalledTimes(2);
    });

    it('auto-runs a tab switched to during a manual run once that run releases', async () => {
      const execute = mockSuccessfulRunner();
      useEditorStore.setState({
        tabs: [
          { ...scratchpadTab('manual', 'console.log(1)'), workflowMode: 'run' as const },
          scratchpadTab('scratch', '1 + 1'),
        ],
        activeTabId: 'manual',
      });
      useResultStore.setState({ isManualRunning: true });
      renderHook(() => useAutoRun());
      act(() => {
        useEditorStore.setState({ activeTabId: 'scratch' });
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(AUTO_RUN_DEBOUNCE_MS + 50);
      });
      expect(execute).not.toHaveBeenCalled();

      act(() => {
        useResultStore.setState({ isManualRunning: false });
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(AUTO_RUN_DEBOUNCE_MS + 50);
      });
      expect(execute).toHaveBeenCalledOnce();
      expect(execute).toHaveBeenCalledWith('1 + 1', expect.objectContaining({ tabId: 'scratch' }));
    });

    it('waits for a notebook Python cell to release the runner, then auto-runs', async () => {
      const execute = mockSuccessfulRunner();
      useEditorStore.setState({
        tabs: [{ ...scratchpadTab('py', 'print(1)'), name: 'py.py', language: 'python' as const }],
        activeTabId: 'py',
      });
      const release = claimNotebookRunner('python', 'notebook-tab')!;
      renderHook(() => useAutoRun());
      await act(async () => {
        await vi.advanceTimersByTimeAsync(AUTO_RUN_DEBOUNCE_MS * 3);
      });
      expect(execute).not.toHaveBeenCalled();
      expect(runnerManager.stop).not.toHaveBeenCalled();

      act(() => {
        release();
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(AUTO_RUN_DEBOUNCE_MS * 3);
      });
      expect(execute).toHaveBeenCalledOnce();
      expect(execute).toHaveBeenCalledWith('print(1)', expect.objectContaining({ tabId: 'py' }));
    });

    it('ignores a notebook claim on a different runner', async () => {
      const execute = mockSuccessfulRunner();
      useEditorStore.setState({ tabs: [scratchpadTab('js', '1 + 1')], activeTabId: 'js' });
      const release = claimNotebookRunner('python', 'notebook-tab')!;
      renderHook(() => useAutoRun());
      await act(async () => {
        await vi.advanceTimersByTimeAsync(AUTO_RUN_DEBOUNCE_MS + 50);
      });
      expect(execute).toHaveBeenCalledOnce();
      release();
    });

    it('discards and reruns an auto-run a notebook cell preempted mid-flight', async () => {
      const run = deferredRunner();
      useEditorStore.setState({ tabs: [scratchpadTab('pre', '2 + 2')], activeTabId: 'pre' });
      renderHook(() => useAutoRun());
      await act(async () => {
        await vi.advanceTimersByTimeAsync(AUTO_RUN_DEBOUNCE_MS + 50);
      });
      expect(run.execute).toHaveBeenCalledOnce();

      const release = claimNotebookRunner('javascript', 'notebook-tab')!;
      await act(async () => {
        run.resolve({ stdout: [], stderr: [], executionTime: 0, cancelled: true, kind: 'stopped' });
        await vi.advanceTimersByTimeAsync(AUTO_RUN_DEBOUNCE_MS * 3);
      });
      expect(run.execute).toHaveBeenCalledOnce();
      expect(useResultStore.getState().runTermination).toBeNull();
      expect(useResultStore.getState().isAutoRunning).toBe(false);

      act(() => {
        release();
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(AUTO_RUN_DEBOUNCE_MS + 50);
      });
      expect(run.execute).toHaveBeenCalledTimes(2);
    });

    it('leaves the countdown and pill of a manual run that preempted it', async () => {
      const run = deferredRunner();
      useEditorStore.setState({ tabs: [scratchpadTab('pill', 'while (x) {}')], activeTabId: 'pill' });
      renderHook(() => useAutoRun());
      await act(async () => {
        await vi.advanceTimersByTimeAsync(AUTO_RUN_DEBOUNCE_MS + 50);
      });
      expect(run.execute).toHaveBeenCalledOnce();

      const manualDeadline = Date.now() + 30_000;
      act(() => {
        useResultStore.setState({
          isManualRunning: true,
          runDeadlineAt: manualDeadline,
          runTermination: null,
        });
      });
      await act(async () => {
        run.resolve({
          stdout: [],
          stderr: [],
          executionTime: 0,
          cancelled: true,
          kind: 'stopped',
          error: { message: 'stopped' },
        });
        await vi.advanceTimersByTimeAsync(0);
      });

      expect(useResultStore.getState().runDeadlineAt).toBe(manualDeadline);
      expect(useResultStore.getState().runTermination).toBeNull();
    });

    it('falls back on corrupted timeout presets and omits malformed overrides from context.timeout', async () => {
      const run = deferredRunner();
      useSettingsStore.setState({
        runtimeTimeoutPresetByLanguage: {
          ...useSettingsStore.getState().runtimeTimeoutPresetByLanguage,
          javascript: 'broken' as never,
        },
      });
      useEditorStore.setState({
        tabs: [{ ...scratchpadTab('corrupt', '1 + 1'), nextRunTimeoutOverrideMs: -500 }],
        activeTabId: 'corrupt',
      });
      renderHook(() => useAutoRun());
      const before = Date.now();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(AUTO_RUN_DEBOUNCE_MS + 50);
      });

      expect(run.execute).toHaveBeenCalledOnce();
      const context = run.execute.mock.calls[0]?.[1] as Record<string, unknown>;
      expect(context).not.toHaveProperty('timeout');
      const deadline = useResultStore.getState().runDeadlineAt;
      expect(deadline).not.toBeNull();
      // Corrupted JS preset falls back to normal (30s) rather than NaN.
      expect(deadline! - before).toBeGreaterThanOrEqual(29_500);
      expect(deadline! - before).toBeLessThanOrEqual(31_000);
    });

    it('clamps valid huge timeout overrides on context.timeout and runDeadlineAt', async () => {
      const run = deferredRunner();
      useEditorStore.setState({
        tabs: [{ ...scratchpadTab('huge', '1 + 1'), nextRunTimeoutOverrideMs: 3_000_000_000 }],
        activeTabId: 'huge',
      });
      renderHook(() => useAutoRun());
      const before = Date.now();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(AUTO_RUN_DEBOUNCE_MS + 50);
      });

      expect(run.execute).toHaveBeenCalledOnce();
      const context = run.execute.mock.calls[0]?.[1] as Record<string, unknown>;
      expect(context.timeout).toBe(2_147_483_647);
      const deadline = useResultStore.getState().runDeadlineAt;
      expect(deadline).not.toBeNull();
      expect(deadline!).toBeGreaterThanOrEqual(before + 2_147_483_647);
      expect(deadline!).toBeLessThanOrEqual(Date.now() + 2_147_483_647);
    });

    it('falls through from a malformed one-shot override to a valid @timeout comment and clears it', async () => {
      const run = deferredRunner();
      useEditorStore.setState({
        tabs: [
          {
            ...scratchpadTab('fallthrough', '// @timeout 7s\n1 + 1'),
            nextRunTimeoutOverrideMs: 'bad' as unknown as number,
          },
        ],
        activeTabId: 'fallthrough',
      });
      renderHook(() => useAutoRun());
      await act(async () => {
        await vi.advanceTimersByTimeAsync(AUTO_RUN_DEBOUNCE_MS + 50);
      });

      expect(run.execute).toHaveBeenCalledOnce();
      const context = run.execute.mock.calls[0]?.[1] as Record<string, unknown>;
      expect(context.timeout).toBe(7_000);
      expect(useEditorStore.getState().tabs[0]?.nextRunTimeoutOverrideMs).toBeUndefined();
    });

    it('clears a stale runDeadlineAt to null when auto-running a language without timeout presets', async () => {
      Object.defineProperty(window, 'lingua', {
        configurable: true,
        writable: true,
        value: { platform: 'darwin' },
      });
      let resolveRun!: (result: unknown) => void;
      const execute = vi.fn(
        () => new Promise(resolve => {
          resolveRun = resolve;
        })
      );
      vi.mocked(runnerManager.prepareRunner).mockImplementation(async () => {
        // Seed after mount/holdVisibleResults so this asserts executeAutoRun itself clears it.
        useResultStore.setState({ runDeadlineAt: Date.now() + 25_000 });
        return { runner: { execute }, initialized: false } as never;
      });
      useSettingsStore.setState({
        runPolicyByGroup: { ...DEFAULT_RUN_POLICY_BY_GROUP, goRust: 'keystroke' },
        nativeExecutionAcknowledged: true,
      });
      useEditorStore.setState({
        tabs: [
          {
            id: 'tab-rust-auto',
            name: 'main.rs',
            language: 'rust',
            content: 'fn main() {}',
            isDirty: false,
            workflowMode: 'scratchpad',
          },
        ],
        activeTabId: 'tab-rust-auto',
      });

      renderHook(() => useAutoRun());
      await act(async () => {
        await vi.advanceTimersByTimeAsync(AUTO_RUN_DEBOUNCE_MS + 50);
      });

      expect(execute).toHaveBeenCalledOnce();
      expect(useResultStore.getState().runDeadlineAt).toBeNull();

      // A manual run preempting an unbounded Rust auto-run keeps its live countdown.
      const manualDeadline = Date.now() + 30_000;
      act(() => {
        useResultStore.setState({ isManualRunning: true, runDeadlineAt: manualDeadline });
      });
      await act(async () => {
        resolveRun({ stdout: [], stderr: [], executionTime: 0, cancelled: true, kind: 'stopped' });
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(useResultStore.getState().runDeadlineAt).toBe(manualDeadline);
    });
  });
});
