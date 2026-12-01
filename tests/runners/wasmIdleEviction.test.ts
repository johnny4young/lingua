import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PythonRunner } from '../../src/renderer/runners/python';
import { RubyRunner } from '../../src/renderer/runners/ruby';

class FakeWasmWorker {
  static instances: FakeWasmWorker[] = [];
  static failInit = false;
  static executeDelayMs = 0;
  terminated = false;
  private listeners = new Map<string, Set<EventListener>>();

  constructor() {
    FakeWasmWorker.instances.push(this);
  }

  addEventListener(type: string, fn: EventListener): void {
    const set = this.listeners.get(type) ?? new Set();
    set.add(fn);
    this.listeners.set(type, set);
  }

  removeEventListener(type: string, fn: EventListener): void {
    this.listeners.get(type)?.delete(fn);
  }

  postMessage(data: { type: string; runId?: string }): void {
    if (data.type === 'init') {
      queueMicrotask(() => {
        if (this.terminated) return;
        if (FakeWasmWorker.failInit) {
          this.emit('message', {
            data: { type: 'error', error: { message: 'boom' } },
          } as MessageEvent);
        } else {
          this.emit('message', { data: { type: 'ready' } } as MessageEvent);
        }
      });
    } else if (data.type === 'execute') {
      const reply = () => {
        if (this.terminated) return;
        this.emit('message', {
          data: { type: 'done', runId: data.runId, executionTime: 2 },
        } as MessageEvent);
      };
      if (FakeWasmWorker.executeDelayMs > 0) {
        setTimeout(reply, FakeWasmWorker.executeDelayMs);
      } else {
        queueMicrotask(reply);
      }
    }
  }

  terminate(): void {
    this.terminated = true;
  }

  private emit(type: string, event: Event): void {
    for (const fn of this.listeners.get(type) ?? []) {
      fn(event);
    }
  }
}

describe('WASM worker idle eviction', () => {
  const originalWorker = globalThis.Worker;

  beforeEach(() => {
    FakeWasmWorker.instances = [];
    FakeWasmWorker.failInit = false;
    FakeWasmWorker.executeDelayMs = 0;
    vi.useFakeTimers();
    (globalThis as unknown as { Worker: unknown }).Worker = FakeWasmWorker;
  });

  afterEach(() => {
    vi.useRealTimers();
    (globalThis as unknown as { Worker: unknown }).Worker = originalWorker;
  });

  it('terminates an idle Pyodide worker after the TTL and boots fresh on next run', async () => {
    const runner = new PythonRunner(false, 5_000);
    await runner.init();

    const first = await runner.execute('print(1)');
    expect(first.kind).toBe('success');
    expect(FakeWasmWorker.instances).toHaveLength(1);
    expect(FakeWasmWorker.instances[0]!.terminated).toBe(false);

    vi.advanceTimersByTime(4_999);
    expect(FakeWasmWorker.instances[0]!.terminated).toBe(false);

    vi.advanceTimersByTime(1);
    expect(FakeWasmWorker.instances[0]!.terminated).toBe(true);

    const second = await runner.execute('print(2)');
    expect(second.kind).toBe('success');
    expect(FakeWasmWorker.instances).toHaveLength(2);
    expect(FakeWasmWorker.instances[1]!.terminated).toBe(false);
    runner.stop();
  });

  it('skips Pyodide eviction while a notebook scope is active and resumes once reset', async () => {
    const runner = new PythonRunner(false, 5_000);
    await runner.init();

    const result = await runner.execute('x = 42', { scopeId: 'nb-1' });
    expect(result.kind).toBe('success');

    vi.advanceTimersByTime(60_000);
    expect(FakeWasmWorker.instances[0]!.terminated).toBe(false);

    runner.resetScope('nb-1');
    vi.advanceTimersByTime(4_999);
    expect(FakeWasmWorker.instances[0]!.terminated).toBe(false);
    vi.advanceTimersByTime(1);
    expect(FakeWasmWorker.instances[0]!.terminated).toBe(true);
    runner.stop();
  });

  it('keeps a notebook scope tracked when its run replaces one in flight', async () => {
    const runner = new PythonRunner(false, 5_000);
    await runner.init();
    FakeWasmWorker.executeDelayMs = 1_000;

    const first = runner.execute('print(1)', { timeout: 10_000 });
    await vi.advanceTimersByTimeAsync(10);
    const second = runner.execute('x = 1', { scopeId: 'nb-1', timeout: 10_000 });
    expect((await first).kind).not.toBe('success');
    await vi.advanceTimersByTimeAsync(1_000);
    expect((await second).kind).toBe('success');

    const kernel = FakeWasmWorker.instances.at(-1)!;
    vi.advanceTimersByTime(60_000);
    expect(kernel.terminated).toBe(false);
    runner.resetScope('nb-1');
    vi.advanceTimersByTime(5_000);
    expect(kernel.terminated).toBe(true);
    runner.stop();
  });

  it('holds Pyodide eviction while an installer call is in flight and re-arms after', async () => {
    const runner = new PythonRunner(false, 5_000);
    await runner.init();
    await runner.execute('print(1)');

    vi.advanceTimersByTime(4_000);
    let settle!: () => void;
    const call = runner.usePyodideWorker(
      () => new Promise<void>((resolve) => { settle = resolve; })
    );
    await vi.advanceTimersByTimeAsync(0);
    vi.advanceTimersByTime(60_000);
    expect(FakeWasmWorker.instances[0]!.terminated).toBe(false);

    settle();
    await call;
    vi.advanceTimersByTime(4_999);
    expect(FakeWasmWorker.instances[0]!.terminated).toBe(false);
    vi.advanceTimersByTime(1);
    expect(FakeWasmWorker.instances[0]!.terminated).toBe(true);
    runner.stop();
  });

  it('never evicts the Pyodide worker that holds installed packages', async () => {
    const runner = new PythonRunner(false, 5_000);
    await runner.init();

    await runner.usePyodideWorker(async (worker) => {
      runner.keepWorkerForInstalledPackages(worker);
    });
    await runner.execute('import attrs');
    vi.advanceTimersByTime(60_000);
    expect(FakeWasmWorker.instances).toHaveLength(1);
    expect(FakeWasmWorker.instances[0]!.terminated).toBe(false);

    // A stop replaces the worker, so the fresh one is evictable again.
    runner.stop();
    expect((runner as unknown as { packageWorker: Worker | null }).packageWorker).toBeNull();
    await runner.execute('print(1)');
    vi.advanceTimersByTime(5_000);
    expect(FakeWasmWorker.instances[1]!.terminated).toBe(true);
  });

  it('does not evict a run that takes longer than the idle TTL', async () => {
    const runner = new PythonRunner(false, 2_000);
    await runner.init();
    FakeWasmWorker.executeDelayMs = 4_000;

    const pending = runner.execute('print(1)', { timeout: 10_000 });
    await vi.advanceTimersByTimeAsync(3_000);
    expect(FakeWasmWorker.instances[0]!.terminated).toBe(false);

    await vi.advanceTimersByTimeAsync(1_000);
    const result = await pending;
    expect(result.kind).toBe('success');
    expect(FakeWasmWorker.instances[0]!.terminated).toBe(false);
    runner.stop();
  });

  it('clears the idle timer on stop() and leaves no stray timer on failed init', async () => {
    const runner = new PythonRunner(false, 5_000);
    await runner.init();

    FakeWasmWorker.failInit = true;
    const failed = await runner.execute('print(1)');
    expect(failed.kind).toBe('error');
    expect(vi.getTimerCount()).toBe(0);

    FakeWasmWorker.failInit = false;
    await runner.execute('print(2)');
    expect(vi.getTimerCount()).toBe(1);
    runner.stop();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('resets the idle timer on subsequent Ruby WASM runs and evicts once quiet', async () => {
    const runner = new RubyRunner(5_000);
    await runner.init();

    const first = await runner.execute('puts 1');
    expect(first.kind).toBe('success');
    expect(FakeWasmWorker.instances).toHaveLength(1);

    vi.advanceTimersByTime(3_000);
    const second = await runner.execute('puts 2');
    expect(second.kind).toBe('success');
    expect(FakeWasmWorker.instances).toHaveLength(1);

    vi.advanceTimersByTime(3_000);
    expect(FakeWasmWorker.instances[0]!.terminated).toBe(false);

    vi.advanceTimersByTime(2_000);
    expect(FakeWasmWorker.instances[0]!.terminated).toBe(true);
    runner.stop();
  });
});
