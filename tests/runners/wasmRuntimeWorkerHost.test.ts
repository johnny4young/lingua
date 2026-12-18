import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  WasmRuntimeWorkerHost,
  type BootProgressReporter,
} from '../../src/renderer/runners/wasmRuntimeWorkerHost';
import type { ConsoleOutput, WorkerResponse } from '../../src/renderer/types/execution';

class FakeHostWorker {
  static instances: FakeHostWorker[] = [];
  terminated = false;
  posted: unknown[] = [];
  private listeners = new Map<string, Set<EventListener>>();

  constructor() {
    FakeHostWorker.instances.push(this);
  }

  addEventListener(type: string, fn: EventListener): void {
    const set = this.listeners.get(type) ?? new Set();
    set.add(fn);
    this.listeners.set(type, set);
  }

  removeEventListener(type: string, fn: EventListener): void {
    this.listeners.get(type)?.delete(fn);
  }

  postMessage(data: unknown): void {
    this.posted.push(data);
  }

  terminate(): void {
    this.terminated = true;
  }

  emitMessage(data: unknown): void {
    for (const fn of this.listeners.get('message') ?? []) {
      fn({ data } as MessageEvent);
    }
  }

  emitError(message?: string): void {
    const event = (message ? { message } : {}) as unknown as Event;
    for (const fn of this.listeners.get('error') ?? []) {
      fn(event);
    }
  }
}

const translate = (key: string) => key;

function createHost(overrides?: {
  idleEvictMs?: number;
  loadTimeoutMs?: number;
  isPinned?: (worker: Worker) => boolean;
  onWorkerTerminated?: (worker: Worker) => void;
  bootProgress?: BootProgressReporter;
}) {
  const bootProgress: BootProgressReporter = overrides?.bootProgress ?? {
    report: vi.fn(),
    clear: vi.fn(),
  };
  const host = new WasmRuntimeWorkerHost({
    language: 'python',
    createWorker: () => new FakeHostWorker() as unknown as Worker,
    translate,
    loadTimeoutMs: overrides?.loadTimeoutMs ?? 5_000,
    idleEvictMs: overrides?.idleEvictMs ?? 1_000,
    getBootProgress: () => bootProgress,
    isPinned: overrides?.isPinned,
    onWorkerTerminated: overrides?.onWorkerTerminated,
    loadErrorFallback: 'Worker failed to load',
    initErrorFallback: 'Init failed',
    crashErrorFallback: 'Worker crashed',
    loadFailurePrefix: 'Failed to load test runtime',
  });
  return { host, bootProgress };
}

function runEcho(host: WasmRuntimeWorkerHost, timeout = 2_000) {
  const received: WorkerResponse[] = [];
  const stdout: ConsoleOutput[] = [];
  const stderr: ConsoleOutput[] = [];
  const promise = host.run({
    timeout,
    timeoutPreset: 'override',
    prepare: (run) => ({
      payload: { type: 'execute', runId: run.runId },
      getStreams: () => ({ stdout, stderr }),
      onMessage: (msg) => {
        received.push(msg);
        if (msg.type === 'console') {
          stdout.push({ type: msg.method, args: msg.args });
        } else if (msg.type === 'done') {
          run.finish({
            stdout,
            stderr,
            result: undefined,
            executionTime: msg.executionTime,
            kind: 'success',
            timeoutPreset: 'override',
            timeoutMs: timeout,
          });
        }
      },
    }),
  });
  return { promise, received, stdout };
}

describe('WasmRuntimeWorkerHost', () => {
  beforeEach(() => {
    FakeHostWorker.instances = [];
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('does not evict while isPinned() is true and evicts once unpinned', async () => {
    let pinned = true;
    const onTerminated = vi.fn();
    const { host } = createHost({
      idleEvictMs: 1_000,
      isPinned: () => pinned,
      onWorkerTerminated: onTerminated,
    });

    const run = runEcho(host);
    const worker = FakeHostWorker.instances[0]!;
    worker.emitMessage({ type: 'ready' });
    await vi.advanceTimersByTimeAsync(0);
    const execMsg = worker.posted.find((m) => (m as { type?: string }).type === 'execute') as {
      runId: string;
    };
    worker.emitMessage({ type: 'done', runId: execMsg.runId, executionTime: 1 });
    expect((await run.promise).kind).toBe('success');

    // Pinned: stays alive well past TTL.
    vi.advanceTimersByTime(10_000);
    expect(worker.terminated).toBe(false);
    expect(onTerminated).not.toHaveBeenCalled();

    // Unpinned and re-armed: evicts exactly at TTL.
    pinned = false;
    host.scheduleIdleEviction();
    vi.advanceTimersByTime(999);
    expect(worker.terminated).toBe(false);
    vi.advanceTimersByTime(1);
    expect(worker.terminated).toBe(true);
    expect(onTerminated).toHaveBeenCalledWith(worker);
    expect(host.isLoaded()).toBe(false);
    expect(host.getWorker()).toBeNull();
  });

  it('does not evict during an active execution even past the idle TTL', async () => {
    const { host } = createHost({ idleEvictMs: 500 });
    const run = runEcho(host, 5_000);
    const worker = FakeHostWorker.instances[0]!;
    worker.emitMessage({ type: 'ready' });
    await vi.advanceTimersByTimeAsync(0);

    // Explicitly re-arm while running to prove the timer callback checks isRunning.
    host.scheduleIdleEviction();
    vi.advanceTimersByTime(2_000);
    expect(worker.terminated).toBe(false);

    const execMsg = worker.posted.find((m) => (m as { type?: string }).type === 'execute') as {
      runId: string;
    };
    worker.emitMessage({ type: 'done', runId: execMsg.runId, executionTime: 5 });
    expect((await run.promise).kind).toBe('success');

    // Idle timer arms once the run completes.
    vi.advanceTimersByTime(500);
    expect(worker.terminated).toBe(true);
  });

  it('discards worker responses carrying a stale or missing runId', async () => {
    const { host } = createHost();
    const run = runEcho(host);
    const worker = FakeHostWorker.instances[0]!;
    worker.emitMessage({ type: 'ready' });
    await vi.advanceTimersByTimeAsync(0);
    const execMsg = worker.posted.find((m) => (m as { type?: string }).type === 'execute') as {
      runId: string;
    };

    worker.emitMessage({ type: 'console', runId: 'stale-run', method: 'log', args: ['leak'] });
    worker.emitMessage({ type: 'console', method: 'log', args: ['no-id'] });
    worker.emitMessage({ type: 'done', runId: 'stale-run', executionTime: 99 });
    worker.emitMessage({ type: 'console', runId: execMsg.runId, method: 'log', args: ['fresh'] });
    worker.emitMessage({ type: 'done', runId: execMsg.runId, executionTime: 3 });

    const result = await run.promise;
    expect(result.kind).toBe('success');
    expect(result.stdout.map((entry) => entry.args[0])).toEqual(['fresh']);
    expect(run.received.every((msg) => 'runId' in msg && msg.runId === execMsg.runId)).toBe(true);
  });

  it('restarts cleanly with a new worker after crash, execution timeout, and boot timeout', async () => {
    const onTerminated = vi.fn();
    const { host } = createHost({ loadTimeoutMs: 1_000, onWorkerTerminated: onTerminated });

    // 1. Boot timeout terminates worker 0.
    const bootTimedOut = runEcho(host);
    vi.advanceTimersByTime(1_000);
    const bootResult = await bootTimedOut.promise;
    expect(bootResult.kind).toBe('error');
    expect(bootResult.error?.message).toContain('Timed out');
    expect(FakeHostWorker.instances[0]!.terminated).toBe(true);

    // 2. Crash during run terminates worker 1.
    const crashed = runEcho(host);
    const worker1 = FakeHostWorker.instances[1]!;
    worker1.emitMessage({ type: 'ready' });
    await vi.advanceTimersByTimeAsync(0);
    worker1.emitError('oom');
    const crashResult = await crashed.promise;
    expect(crashResult.kind).toBe('error');
    expect(crashResult.error?.message).toBe('oom');
    expect(worker1.terminated).toBe(true);

    // 3. Execution timeout terminates worker 2.
    const timedOut = runEcho(host, 400);
    const worker2 = FakeHostWorker.instances[2]!;
    worker2.emitMessage({ type: 'ready' });
    await vi.advanceTimersByTimeAsync(0);
    vi.advanceTimersByTime(400);
    const timeoutResult = await timedOut.promise;
    expect(timeoutResult.kind).toBe('timeout');
    expect(worker2.terminated).toBe(true);

    // 4. Subsequent run boots fresh worker 3 and succeeds.
    const recovered = runEcho(host);
    const worker3 = FakeHostWorker.instances[3]!;
    worker3.emitMessage({ type: 'ready' });
    await vi.advanceTimersByTimeAsync(0);
    const execMsg = worker3.posted.find((m) => (m as { type?: string }).type === 'execute') as {
      runId: string;
    };
    worker3.emitMessage({ type: 'done', runId: execMsg.runId, executionTime: 4 });
    expect((await recovered.promise).kind).toBe('success');
    expect(onTerminated).toHaveBeenCalledTimes(3);
  });

  it('shares a single boot across overlapping runs and only executes the newest call', async () => {
    const { host } = createHost();
    const first = runEcho(host);
    const second = runEcho(host);
    expect(FakeHostWorker.instances).toHaveLength(1);

    const worker = FakeHostWorker.instances[0]!;
    worker.emitMessage({ type: 'ready' });
    await vi.advanceTimersByTimeAsync(0);

    expect((await first.promise).kind).toBe('stopped');
    const executeMessages = worker.posted.filter(
      (m) => (m as { type?: string }).type === 'execute'
    ) as Array<{ runId: string }>;
    expect(executeMessages).toHaveLength(1);

    worker.emitMessage({ type: 'done', runId: executeMessages[0]!.runId, executionTime: 2 });
    expect((await second.promise).kind).toBe('success');
  });

  it('cancels an in-flight boot on stop() and clears bootstrap progress', async () => {
    const { host, bootProgress } = createHost();
    const run = runEcho(host);
    const worker = FakeHostWorker.instances[0]!;
    worker.emitMessage({ type: 'bootstrap-progress', loadedBytes: 10, totalBytes: 100 });
    expect(bootProgress.report).toHaveBeenCalledWith({
      language: 'python',
      loadedBytes: 10,
      totalBytes: 100,
    });

    host.stop();
    expect((await run.promise).kind).toBe('stopped');
    expect(worker.terminated).toBe(true);
    expect(bootProgress.clear).toHaveBeenCalledWith('python');
  });

  it('settles as stopped when stop() is called synchronously on a warm worker before postMessage', async () => {
    const { host } = createHost();
    const warmup = runEcho(host);
    const worker = FakeHostWorker.instances[0]!;
    worker.emitMessage({ type: 'ready' });
    await vi.advanceTimersByTimeAsync(0);
    const warmupExec = worker.posted.find((m) => (m as { type?: string }).type === 'execute') as {
      runId: string;
    };
    worker.emitMessage({ type: 'done', runId: warmupExec.runId, executionTime: 1 });
    expect((await warmup.promise).kind).toBe('success');

    // Start a second run on the warm worker and stop in the same tick before ensureLoaded() resumes.
    const aborted = runEcho(host, 5_000);
    host.stop();
    const result = await aborted.promise;
    expect(result.kind).toBe('stopped');
    expect(worker.terminated).toBe(true);
    expect(worker.posted.filter((m) => (m as { type?: string }).type === 'execute')).toHaveLength(1);
  });

  it('clears active scopes and allows eviction on the replacement worker after a scoped run times out', async () => {
    const activeScopes = new Set<string>();
    const { host } = createHost({
      idleEvictMs: 1_000,
      isPinned: () => activeScopes.size > 0,
      onWorkerTerminated: () => {
        activeScopes.clear();
      },
    });

    activeScopes.add('nb-timeout');
    const timedOut = runEcho(host, 400);
    const worker0 = FakeHostWorker.instances[0]!;
    worker0.emitMessage({ type: 'ready' });
    await vi.advanceTimersByTimeAsync(0);
    vi.advanceTimersByTime(400);
    expect((await timedOut.promise).kind).toBe('timeout');
    expect(worker0.terminated).toBe(true);
    expect(activeScopes.size).toBe(0);

    // Next unscoped run boots worker 1 and should evict normally once idle.
    const nextRun = runEcho(host);
    const worker1 = FakeHostWorker.instances[1]!;
    worker1.emitMessage({ type: 'ready' });
    await vi.advanceTimersByTimeAsync(0);
    const execMsg = worker1.posted.find((m) => (m as { type?: string }).type === 'execute') as {
      runId: string;
    };
    worker1.emitMessage({ type: 'done', runId: execMsg.runId, executionTime: 2 });
    expect((await nextRun.promise).kind).toBe('success');

    vi.advanceTimersByTime(1_000);
    expect(worker1.terminated).toBe(true);
  });

  it('cleans up listeners and reschedules eviction when prepare() throws', async () => {
    const { host } = createHost({ idleEvictMs: 500 });
    const warmup = runEcho(host);
    const worker = FakeHostWorker.instances[0]!;
    worker.emitMessage({ type: 'ready' });
    await vi.advanceTimersByTimeAsync(0);
    const execMsg = worker.posted.find((m) => (m as { type?: string }).type === 'execute') as {
      runId: string;
    };
    worker.emitMessage({ type: 'done', runId: execMsg.runId, executionTime: 1 });
    await warmup.promise;

    await expect(
      host.run({
        timeout: 2_000,
        timeoutPreset: 'override',
        prepare: () => {
          throw new Error('prepare failed');
        },
      })
    ).rejects.toThrow('prepare failed');

    expect(host.isRunning()).toBe(false);
    vi.advanceTimersByTime(500);
    expect(worker.terminated).toBe(true);
  });
});
