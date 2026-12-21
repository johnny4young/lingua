import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { initI18n } from '@/i18n';
import {
  BENCHMARK_MAX_ITERATIONS,
  clampIterations,
  computeBenchmarkStats,
  runBenchmark,
} from '@/runtime/benchmarkRun';
import { runnerManager } from '@/runners';
import { useCommandPaletteCommands } from '@/components/CommandPalette/useCommandPaletteCommands';
import { useConsoleStore } from '@/stores/consoleStore';
import { useEditorStore } from '@/stores/editorStore';
import { useLicenseStore } from '@/stores/licenseStore';
import { useUIStore } from '@/stores/uiStore';

describe('clampIterations', () => {
  it('clamps below the minimum up to 1', () => {
    expect(clampIterations(0)).toBe(1);
    expect(clampIterations(-10)).toBe(1);
  });

  it('clamps above the maximum down to the ceiling', () => {
    expect(clampIterations(BENCHMARK_MAX_ITERATIONS + 100)).toBe(BENCHMARK_MAX_ITERATIONS);
  });

  it('floors fractional counts', () => {
    expect(clampIterations(12.9)).toBe(12);
  });

  it('falls back to the default for non-finite input', () => {
    expect(clampIterations(Number.NaN)).toBe(20);
  });
});

describe('computeBenchmarkStats', () => {
  it('returns null for an empty sample set', () => {
    expect(computeBenchmarkStats([])).toBeNull();
  });

  it('computes exact stats for a known sample', () => {
    const stats = computeBenchmarkStats([2, 4, 4, 4, 5, 5, 7, 9]);
    expect(stats).not.toBeNull();
    expect(stats!.runs).toBe(8);
    expect(stats!.min).toBe(2);
    expect(stats!.max).toBe(9);
    expect(stats!.total).toBe(40);
    expect(stats!.mean).toBe(5);
    // Even count → average of the two middle values (4 and 5).
    expect(stats!.median).toBe(4.5);
    // Population stdev of this classic sample is 2.
    expect(stats!.stdev).toBeCloseTo(2, 6);
  });

  it('computes median for an odd-length sample', () => {
    const stats = computeBenchmarkStats([10, 30, 20]);
    expect(stats!.median).toBe(20);
    expect(stats!.min).toBe(10);
    expect(stats!.max).toBe(30);
  });

  it('uses nearest-rank for p95', () => {
    const samples = Array.from({ length: 100 }, (_, i) => i + 1); // 1..100
    const stats = computeBenchmarkStats(samples);
    // ceil(0.95 * 100) - 1 = 94 → sorted[94] = 95.
    expect(stats!.p95).toBe(95);
  });

  it('is order-independent', () => {
    const a = computeBenchmarkStats([1, 2, 3, 4, 5]);
    const b = computeBenchmarkStats([5, 3, 1, 4, 2]);
    expect(a).toEqual(b);
  });
});

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeOkResult(executionTime = 1.5) {
  return {
    logs: [],
    executionTime,
    error: undefined,
  };
}

function setProTierForBenchmark() {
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
          issuedTo: 'bench@example.com',
          issuedAt: new Date().toISOString(),
          supportWindowEndsAt: new Date(Date.now() + 86_400_000).toISOString(),
          entitlements: [],
        },
      },
    },
    lastVerifiedAt: Date.now(),
  });
}

function makeMockRunner(
  execute: ReturnType<typeof vi.fn>,
  stop: ReturnType<typeof vi.fn> = vi.fn()
) {
  return {
    language: 'javascript',
    initialize: vi.fn().mockResolvedValue(undefined),
    isReady: () => true,
    execute,
    stop,
    dispose: vi.fn(),
  };
}

describe('runBenchmark cancellation and error guards', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('returns aborted immediately without resolving runner or executing when already aborted', async () => {
    const getRunnerSpy = vi.spyOn(runnerManager, 'getRunner');
    const controller = new AbortController();
    controller.abort();

    const result = await runBenchmark({
      code: '1 + 1',
      language: 'javascript',
      iterations: 3,
      warmup: 1,
      signal: controller.signal,
    });

    expect(result).toEqual({ ok: false, reason: 'aborted' });
    expect(getRunnerSpy).not.toHaveBeenCalled();
  });

  it('aborts while runnerManager.getRunner is still initializing without ever invoking runner.execute', async () => {
    const controller = new AbortController();
    const executeSpy = vi.fn().mockResolvedValue(makeOkResult(2));
    const stopSpy = vi.fn();
    const runnerDeferred = createDeferred<ReturnType<typeof makeMockRunner>>();
    vi.spyOn(runnerManager, 'getRunner').mockReturnValue(
      runnerDeferred.promise as unknown as ReturnType<typeof runnerManager.getRunner>
    );

    const runPromise = runBenchmark({
      code: '1 + 1',
      language: 'typescript',
      iterations: 3,
      warmup: 1,
      signal: controller.signal,
    });

    controller.abort();
    runnerDeferred.resolve(makeMockRunner(executeSpy, stopSpy));

    await expect(runPromise).resolves.toEqual({ ok: false, reason: 'aborted' });
    expect(executeSpy).not.toHaveBeenCalled();
    expect(stopSpy).not.toHaveBeenCalled();
  });

  it('aborts cleanly between iterations and on final-iteration onProgress without calling runner.stop', async () => {
    const controller = new AbortController();
    const executeSpy = vi.fn().mockResolvedValue(makeOkResult(2));
    const stopSpy = vi.fn();
    vi.spyOn(runnerManager, 'getRunner').mockResolvedValue(
      makeMockRunner(executeSpy, stopSpy) as never
    );

    const result = await runBenchmark({
      code: '1 + 1',
      language: 'javascript',
      iterations: 5,
      warmup: 0,
      signal: controller.signal,
      onProgress: (completed) => {
        if (completed === 1) controller.abort();
      },
    });

    expect(result).toEqual({ ok: false, reason: 'aborted' });
    expect(executeSpy).toHaveBeenCalledTimes(1);
    expect(stopSpy).not.toHaveBeenCalled();

    // Aborting inside onProgress on the final iteration still returns aborted.
    const finalController = new AbortController();
    executeSpy.mockClear();
    const finalResult = await runBenchmark({
      code: '1 + 1',
      language: 'javascript',
      iterations: 2,
      warmup: 0,
      signal: finalController.signal,
      onProgress: (completed, total) => {
        if (completed === total) finalController.abort();
      },
    });
    expect(finalResult).toEqual({ ok: false, reason: 'aborted' });
    expect(stopSpy).not.toHaveBeenCalled();
  });

  it('calls runner.stop once when aborted mid-execution on JS/TS and maps rejection to aborted', async () => {
    const controller = new AbortController();
    const pending = createDeferred<ReturnType<typeof makeOkResult>>();
    const executeSpy = vi.fn().mockReturnValue(pending.promise);
    const stopSpy = vi.fn(() => {
      pending.reject(new Error('Execution stopped'));
    });
    vi.spyOn(runnerManager, 'getRunner').mockResolvedValue(
      makeMockRunner(executeSpy, stopSpy) as never
    );

    const runPromise = runBenchmark({
      code: 'while (true) {}',
      language: 'javascript',
      iterations: 3,
      warmup: 1,
      signal: controller.signal,
    });

    await waitFor(() => expect(executeSpy).toHaveBeenCalledTimes(1));
    controller.abort();

    await expect(runPromise).resolves.toEqual({ ok: false, reason: 'aborted' });
    expect(stopSpy).toHaveBeenCalledTimes(1);
  });

  it('does NOT call runner.stop when aborted mid-execution on python to preserve Pyodide scopes', async () => {
    const controller = new AbortController();
    const pending = createDeferred<ReturnType<typeof makeOkResult>>();
    const executeSpy = vi.fn().mockReturnValue(pending.promise);
    const stopSpy = vi.fn();
    vi.spyOn(runnerManager, 'getRunner').mockResolvedValue(
      makeMockRunner(executeSpy, stopSpy) as never
    );

    const runPromise = runBenchmark({
      code: 'x = 1',
      language: 'python',
      iterations: 5,
      warmup: 0,
      signal: controller.signal,
    });

    await waitFor(() => expect(executeSpy).toHaveBeenCalledTimes(1));
    controller.abort();
    expect(stopSpy).not.toHaveBeenCalled();

    pending.resolve(makeOkResult(4));
    await expect(runPromise).resolves.toEqual({ ok: false, reason: 'aborted' });
    expect(executeSpy).toHaveBeenCalledTimes(1);
    expect(stopSpy).not.toHaveBeenCalled();
  });

  it('falls back to default warmup for NaN, filters non-finite times, and surfaces run-error on rejection', async () => {
    const executeSpy = vi
      .fn()
      .mockResolvedValueOnce(makeOkResult(1))
      .mockResolvedValueOnce(makeOkResult(1))
      .mockResolvedValueOnce(makeOkResult(1))
      .mockResolvedValueOnce(makeOkResult(Number.NaN))
      .mockResolvedValueOnce(makeOkResult(3));
    vi.spyOn(runnerManager, 'getRunner').mockResolvedValue(
      makeMockRunner(executeSpy) as never
    );

    const partial = await runBenchmark({
      code: '1',
      language: 'javascript',
      iterations: 2,
      warmup: Number.NaN,
    });
    expect(executeSpy).toHaveBeenCalledTimes(5);
    expect(partial).toMatchObject({ ok: true, samples: [3] });

    executeSpy.mockRejectedValueOnce(new Error('worker crashed'));
    const failed = await runBenchmark({
      code: '1',
      language: 'javascript',
      iterations: 1,
      warmup: 0,
    });
    expect(failed).toEqual({
      ok: false,
      reason: 'run-error',
      message: 'worker crashed',
    });
  });
});

describe('useCommandPaletteCommands serialized benchmarks', () => {
  beforeEach(() => {
    initI18n('en');
    setProTierForBenchmark();
    useConsoleStore.getState().clear();
    useUIStore.setState({ activeBottomPanel: null });
    useEditorStore.setState({
      tabs: [
        {
          id: 'tab-bench',
          name: 'bench.js',
          language: 'javascript',
          content: 'const x = 1 + 1;',
          isDirty: false,
        },
      ],
      activeTabId: 'tab-bench',
      pendingReveal: null,
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('serializes overlapping triggers across unmount without parallel runner calls, duplicate starts, or false errors', async () => {
    let inFlightCount = 0;
    let maxConcurrent = 0;
    const firstPending = createDeferred<ReturnType<typeof makeOkResult>>();
    let callIndex = 0;

    const executeSpy = vi.fn().mockImplementation(async () => {
      inFlightCount += 1;
      maxConcurrent = Math.max(maxConcurrent, inFlightCount);
      callIndex += 1;
      try {
        if (callIndex === 1) {
          return await firstPending.promise;
        }
        return makeOkResult(2);
      } finally {
        inFlightCount -= 1;
      }
    });
    const stopSpy = vi.fn(() => {
      firstPending.reject(new Error('stopped'));
    });
    vi.spyOn(runnerManager, 'getRunner').mockResolvedValue(
      makeMockRunner(executeSpy, stopSpy) as never
    );

    const noop = () => {};
    const makeProps = () => ({
      onClose: noop,
      onOpenSettings: noop,
      onOpenWhatsNew: noop,
      onStartGuidedTour: noop,
      onOpenSnippets: noop,
    });

    const firstMount = renderHook(() => useCommandPaletteCommands(makeProps()));
    const benchCmd1 = firstMount.result.current.find(c => c.id === 'action-benchmark-tab');
    expect(benchCmd1).toBeDefined();

    // Trigger run 1, then unmount CommandPalette just like the real UI does.
    act(() => {
      benchCmd1!.action();
    });
    firstMount.unmount();

    await waitFor(() => expect(executeSpy).toHaveBeenCalledTimes(1));

    // Remount and trigger run 2 and run 3 back-to-back while run 1 is still settling.
    const secondMount = renderHook(() => useCommandPaletteCommands(makeProps()));
    const benchCmd2 = secondMount.result.current.find(c => c.id === 'action-benchmark-tab');
    act(() => {
      benchCmd2!.action();
      benchCmd2!.action();
    });
    secondMount.unmount();

    await waitFor(() => {
      const entries = useConsoleStore.getState().entries;
      expect(entries.some(e => e.type === 'result')).toBe(true);
    });

    const entries = useConsoleStore.getState().entries;
    expect(maxConcurrent).toBe(1);
    expect(stopSpy).toHaveBeenCalledTimes(1);
    expect(entries.filter(e => e.type === 'error')).toHaveLength(0);
    // Run 1 printed start, Run 2 was superseded before starting, Run 3 printed start + result.
    expect(entries.filter(e => e.type === 'info')).toHaveLength(2);
    expect(entries.filter(e => e.type === 'result')).toHaveLength(1);
  });
});
