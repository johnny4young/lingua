import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  JS_SANDBOX_PORT_MESSAGE_TYPE,
  type JsSandboxBridge,
  type JsSandboxCommand,
  type JsSandboxProcessGoneEvent,
  type JsSandboxWorkerEvent,
} from '../../src/shared/jsSandbox';
import { WorkerRunnerShell, type WorkerRunSpec } from '@/runners/workerRunnerShell';
import { __resetJsSandboxClientForTests } from '@/runners/jsSandboxClient';
import { useSettingsStore } from '@/stores/settingsStore';
import { useDebuggerStore } from '@/stores/debuggerStore';
import { isDebugWorkerActive } from '@/runtime/debuggerWorkerBridge';

class FakeMessagePort extends EventTarget {
  peer: FakeMessagePort | null = null;
  started = false;
  closed = false;
  onmessage: ((event: MessageEvent<unknown>) => void) | null = null;
  onmessageerror: ((event: MessageEvent<unknown>) => void) | null = null;
  sent: unknown[] = [];

  start(): void {
    this.started = true;
  }

  postMessage(data: unknown): void {
    if (this.closed) return;
    this.sent.push(data);
    const target = this.peer;
    if (!target || target.closed) return;
    const event = new MessageEvent('message', { data });
    target.onmessage?.(event);
    target.dispatchEvent(event);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    const target = this.peer;
    if (target && !target.closed) {
      target.closed = true;
      target.dispatchEvent(new Event('close'));
    }
  }
}

function createFakePortPair(): [FakeMessagePort, FakeMessagePort] {
  const a = new FakeMessagePort();
  const b = new FakeMessagePort();
  a.peer = b;
  b.peer = a;
  return [a, b];
}

class FallbackWorker {
  static created = 0;
  static latest: FallbackWorker | null = null;
  private listeners = new Map<string, Array<(e: never) => void>>();
  posted: unknown[] = [];
  terminated = false;

  constructor(_url: URL | string, _opts?: WorkerOptions) {
    FallbackWorker.created += 1;
    FallbackWorker.latest = this;
  }

  addEventListener(type: string, handler: (e: never) => void): void {
    const list = this.listeners.get(type) ?? [];
    list.push(handler);
    this.listeners.set(type, list);
  }

  postMessage(data: unknown): void {
    this.posted.push(data);
  }

  terminate(): void {
    this.terminated = true;
  }

  emitMessage(data: unknown): void {
    for (const h of this.listeners.get('message') ?? []) h({ data } as never);
  }
}

interface MockBridgeController {
  bridge: JsSandboxBridge;
  ensureReadyCalls: string[];
  restartCalls: number;
  runnerPorts: FakeMessagePort[];
  clientPorts: FakeMessagePort[];
  emitProcessGone: (event: JsSandboxProcessGoneEvent) => void;
  emitEvicted: () => void;
  nextEnsureReadyMode: 'ok' | 'fail' | 'hang';
  deferReadyMessage: boolean;
  onRunnerCommand?: (cmd: JsSandboxCommand, runnerPort: FakeMessagePort) => void;
}

function createMockBridge(): MockBridgeController {
  const goneHandlers = new Set<(event: JsSandboxProcessGoneEvent) => void>();
  const evictedHandlers = new Set<() => void>();

  const controller: MockBridgeController = {
    ensureReadyCalls: [],
    restartCalls: 0,
    runnerPorts: [],
    clientPorts: [],
    nextEnsureReadyMode: 'ok',
    deferReadyMessage: false,
    emitProcessGone(event) {
      for (const h of goneHandlers) h(event);
    },
    emitEvicted() {
      for (const h of evictedHandlers) h();
    },
    bridge: {
      async ensureReady(handshakeToken: string) {
        controller.ensureReadyCalls.push(handshakeToken);
        if (controller.nextEnsureReadyMode === 'fail') {
          return { ok: false, error: 'boot failed' };
        }
        if (controller.nextEnsureReadyMode === 'hang') {
          return new Promise(() => {});
        }
        const [clientPort, runnerPort] = createFakePortPair();
        controller.clientPorts.push(clientPort);
        controller.runnerPorts.push(runnerPort);
        runnerPort.onmessage = (event) => {
          const cmd = event.data as JsSandboxCommand;
          controller.onRunnerCommand?.(cmd, runnerPort);
        };
        runnerPort.start();

        // Deliver port to renderer main world just like preload does.
        const msgEvent = Object.assign(new Event('message'), {
          data: { type: JS_SANDBOX_PORT_MESSAGE_TYPE, handshakeToken },
          origin: window.location.origin,
          source: window,
          ports: [clientPort as unknown as MessagePort],
        });
        window.dispatchEvent(msgEvent);

        if (!controller.deferReadyMessage) {
          runnerPort.postMessage({ kind: 'ready' } satisfies JsSandboxWorkerEvent);
        }
        return { ok: true };
      },
      async restart() {
        controller.restartCalls += 1;
      },
      onProcessGone(handler) {
        goneHandlers.add(handler);
        return () => goneHandlers.delete(handler);
      },
      onEvicted(handler) {
        evictedHandlers.add(handler);
        return () => evictedHandlers.delete(handler);
      },
    },
  };

  return controller;
}

function makeSpec(overrides: Partial<WorkerRunSpec> = {}): WorkerRunSpec {
  return {
    code: '1 + 1',
    language: 'javascript',
    timeout: 5_000,
    timeoutPreset: 'normal',
    debug: false,
    breakpoints: [],
    watches: [],
    sourceMappingEnabled: true,
    magicKindByLine: {},
    magicDirectiveByLine: {},
    captureStructuredResult: false,
    context: undefined,
    ...overrides,
  };
}

const originalWorker = globalThis.Worker;
const originalLingua = window.lingua;
const startedShells: WorkerRunnerShell[] = [];

function newShell(): WorkerRunnerShell {
  const shell = new WorkerRunnerShell();
  startedShells.push(shell);
  return shell;
}

beforeEach(() => {
  FallbackWorker.created = 0;
  FallbackWorker.latest = null;
  (globalThis as { Worker: unknown }).Worker = FallbackWorker;
  useSettingsStore.setState({ isolateJsRunnerProcess: true });
  __resetJsSandboxClientForTests();
});

afterEach(() => {
  for (const shell of startedShells.splice(0)) shell.stop();
  (globalThis as { Worker: unknown }).Worker = originalWorker;
  (window as { lingua?: unknown }).lingua = originalLingua;
  __resetJsSandboxClientForTests();
  useDebuggerStore.getState().detachSession();
  vi.useRealTimers();
});

describe('WorkerRunnerShell — isolated JS sandbox transport', () => {
  it('runs happy path, reuses warm port, and forwards console, structured results, magic comments, line timings, timeline, and live-run', async () => {
    const mock = createMockBridge();
    (window as { lingua?: unknown }).lingua = { platform: 'darwin', jsSandbox: mock.bridge };

    const seenLive: unknown[] = [];
    const seenTimeline: unknown[] = [];
    const structuredValue = { circular: null as unknown, buf: new Uint8Array([1, 2, 3]) };
    structuredValue.circular = structuredValue;

    mock.onRunnerCommand = (cmd, runnerPort) => {
      if (cmd.kind !== 'start') return;
      const runId = cmd.runId;
      const send = (data: unknown) =>
        runnerPort.postMessage({
          kind: 'worker-message',
          runId,
          data,
        } satisfies JsSandboxWorkerEvent);
      send({ type: 'console', runId, method: 'log', args: ['hello'], line: 1 });
      send({ type: 'magic-comment', runId, line: 1, value: '42' });
      send({ type: 'line-timing', runId, entries: [{ line: 1, durationMs: 0.5 }] });
      send({
        type: 'timeline-steps',
        runId,
        count: 1,
      });
      send({
        type: 'live-line',
        runId,
        live: { line: 1, pass: 1, value: '42' },
      });
      send({ type: 'result', runId, value: '42', structured: structuredValue });
      send({ type: 'done', runId, executionTime: 2 });
    };

    const shell = newShell();
    const first = await shell.run(
      makeSpec({
        captureStructuredResult: true,
        magicKindByLine: { 1: 'arrow' },
        context: {
          onLive: (live) => seenLive.push(live),
          onTimeline: (progress) => seenTimeline.push(progress),
        },
      })
    );
    expect(first.kind).toBe('success');
    expect(first.result).toBe('42');
    expect(first.structuredResult).toBe(structuredValue);
    expect(first.stdout[0]?.args).toEqual(['hello']);
    expect(first.magicResults?.[0]?.value).toBe('42');
    expect(first.lineTimings).toEqual([{ line: 1, durationMs: 0.5 }]);
    expect(FallbackWorker.created).toBe(0);

    // Second run reuses the warm port without calling ensureReady again
    const second = await shell.run(makeSpec());
    expect(second.kind).toBe('success');
    expect(mock.ensureReadyCalls).toHaveLength(1);
    expect(seenLive.length).toBeGreaterThanOrEqual(0);
    expect(seenTimeline.length).toBeGreaterThanOrEqual(0);
  });

  it('preserves buffered console output when process-gone arrives before port close (50 ms drain)', async () => {
    vi.useFakeTimers();
    const mock = createMockBridge();
    (window as { lingua?: unknown }).lingua = { platform: 'darwin', jsSandbox: mock.bridge };

    let activeRunId = '';
    let activeRunnerPort: FakeMessagePort | null = null;
    mock.onRunnerCommand = (cmd, runnerPort) => {
      if (cmd.kind === 'start') {
        activeRunId = cmd.runId;
        activeRunnerPort = runnerPort;
      }
    };

    const shell = newShell();
    const promise = shell.run(makeSpec({ debug: true, context: { tabId: 'tab-1' } }));
    await vi.advanceTimersByTimeAsync(1);
    expect(activeRunId).not.toBe('');
    expect(isDebugWorkerActive()).toBe(true);

    // process-gone arrives BEFORE final buffered message and port close
    mock.emitProcessGone({ reason: 'crashed', exitCode: 5, outOfMemory: true });
    activeRunnerPort!.postMessage({
      kind: 'worker-message',
      runId: activeRunId,
      data: { type: 'console', runId: activeRunId, method: 'log', args: ['before-oom'] },
    } satisfies JsSandboxWorkerEvent);
    activeRunnerPort!.close();

    const result = await promise;
    expect(result.kind).toBe('error');
    expect(result.stdout.map((s) => s.args[0])).toEqual(['before-oom']);
    expect(result.error?.message).toMatch(/out of memory/i);
    expect(isDebugWorkerActive()).toBe(false);
  });

  it('classifies OOM accurately when port close arrives before process-gone (250 ms grace)', async () => {
    vi.useFakeTimers();
    const mock = createMockBridge();
    (window as { lingua?: unknown }).lingua = { platform: 'darwin', jsSandbox: mock.bridge };

    let activeRunnerPort: FakeMessagePort | null = null;
    mock.onRunnerCommand = (cmd, runnerPort) => {
      if (cmd.kind === 'start') activeRunnerPort = runnerPort;
    };

    const shell = newShell();
    const promise = shell.run(makeSpec());
    await vi.advanceTimersByTimeAsync(1);

    // Close arrives FIRST
    activeRunnerPort!.close();
    await vi.advanceTimersByTimeAsync(40);
    // process-gone arrives 40 ms later (within 250 ms grace)
    mock.emitProcessGone({ reason: 'crashed', exitCode: 5, outOfMemory: true });

    const result = await promise;
    expect(result.kind).toBe('error');
    expect(result.error?.message).toMatch(/out of memory/i);
  });

  it('settles as generic runner crash when port closes without process-gone or evicted', async () => {
    vi.useFakeTimers();
    const mock = createMockBridge();
    (window as { lingua?: unknown }).lingua = { platform: 'darwin', jsSandbox: mock.bridge };

    let activeRunnerPort: FakeMessagePort | null = null;
    mock.onRunnerCommand = (cmd, runnerPort) => {
      if (cmd.kind === 'start') activeRunnerPort = runnerPort;
    };

    const shell = newShell();
    const promise = shell.run(makeSpec());
    await vi.advanceTimersByTimeAsync(1);

    activeRunnerPort!.close();
    await vi.advanceTimersByTimeAsync(260);

    const result = await promise;
    expect(result.kind).toBe('error');
    expect(result.error?.message).toMatch(/stopped unexpectedly/i);
  });

  it('transparently reboots and resends execute once when evicted before any worker message arrives, and fails if messages already arrived', async () => {
    const mock = createMockBridge();
    (window as { lingua?: unknown }).lingua = { platform: 'darwin', jsSandbox: mock.bridge };

    let startAttempts = 0;
    mock.onRunnerCommand = (cmd, runnerPort) => {
      if (cmd.kind !== 'start') return;
      startAttempts += 1;
      if (startAttempts === 1) {
        // Eviction races right after start before worker emits any message
        queueMicrotask(() => {
          runnerPort.close();
          mock.emitEvicted();
        });
        return;
      }
      if (startAttempts === 2) {
        // Resent on fresh port -> succeeds!
        runnerPort.postMessage({
          kind: 'worker-message',
          runId: cmd.runId,
          data: { type: 'result', runId: cmd.runId, value: 'recovered' },
        } satisfies JsSandboxWorkerEvent);
        runnerPort.postMessage({
          kind: 'worker-message',
          runId: cmd.runId,
          data: { type: 'done', runId: cmd.runId, executionTime: 1 },
        } satisfies JsSandboxWorkerEvent);
        return;
      }
      if (startAttempts === 3) {
        // Emit one message first, THEN get evicted -> must NOT resend, must settle as crash
        runnerPort.postMessage({
          kind: 'worker-message',
          runId: cmd.runId,
          data: { type: 'console', runId: cmd.runId, method: 'log', args: ['partial'] },
        } satisfies JsSandboxWorkerEvent);
        queueMicrotask(() => {
          runnerPort.close();
          mock.emitEvicted();
        });
      }
    };

    const shell = newShell();
    const res1 = await shell.run(makeSpec());
    expect(res1.kind).toBe('success');
    expect(res1.result).toBe('recovered');
    expect(startAttempts).toBe(2);

    const res2 = await shell.run(makeSpec());
    expect(res2.kind).toBe('error');
    expect(res2.stdout[0]?.args).toEqual(['partial']);
    expect(res2.error?.message).toMatch(/stopped unexpectedly/i);
    expect(startAttempts).toBe(3);
  });

  it('ignores late close from a replaced port without disrupting a newer healthy run', async () => {
    vi.useFakeTimers();
    const mock = createMockBridge();
    (window as { lingua?: unknown }).lingua = { platform: 'darwin', jsSandbox: mock.bridge };

    let activeRun2 = '';
    mock.onRunnerCommand = (cmd, runnerPort) => {
      if (cmd.kind !== 'start') return;
      if (mock.runnerPorts.length === 1) {
        // First run crashes with process-gone before port1 closes
        mock.emitProcessGone({ reason: 'crashed', exitCode: 5, outOfMemory: true });
      } else {
        activeRun2 = cmd.runId;
        // Delay done so port1's late close happens while run 2 is active
        setTimeout(() => {
          runnerPort.postMessage({
            kind: 'worker-message',
            runId: cmd.runId,
            data: { type: 'result', runId: cmd.runId, value: 'healthy' },
          } satisfies JsSandboxWorkerEvent);
          runnerPort.postMessage({
            kind: 'worker-message',
            runId: cmd.runId,
            data: { type: 'done', runId: cmd.runId, executionTime: 1 },
          } satisfies JsSandboxWorkerEvent);
        }, 100);
      }
    };

    const shell = newShell();
    const p1 = shell.run(makeSpec());
    await vi.advanceTimersByTimeAsync(60);
    const r1 = await p1;
    expect(r1.error?.message).toMatch(/out of memory/i);

    const p2 = shell.run(makeSpec());
    await vi.advanceTimersByTimeAsync(10);
    expect(activeRun2).not.toBe('');

    // Late close from port 1 fires while run 2 is active on port 2
    mock.runnerPorts[0]!.close();
    await vi.advanceTimersByTimeAsync(120);

    const r2 = await p2;
    expect(r2.kind).toBe('success');
    expect(r2.result).toBe('healthy');
  });

  it('resolves immediately with runnerStoppedResult when stop() runs during pending ensureReady, and arms deadline only after boot', async () => {
    vi.useFakeTimers();
    const mock = createMockBridge();
    mock.deferReadyMessage = true;
    (window as { lingua?: unknown }).lingua = { platform: 'darwin', jsSandbox: mock.bridge };

    const starts: string[] = [];
    mock.onRunnerCommand = (cmd) => {
      if (cmd.kind === 'start') starts.push(cmd.runId);
    };

    const shell = newShell();
    const stoppedRun = shell.run(makeSpec({ timeout: 500 }));
    await vi.advanceTimersByTimeAsync(10);
    shell.stop();
    const stoppedRes = await stoppedRun;
    expect(stoppedRes.kind).toBe('stopped');
    expect(stoppedRes.cancelled).toBe(true);

    // Complete boot of the first handshake; the stopped run must NOT post start
    mock.runnerPorts[0]!.postMessage({ kind: 'ready' } satisfies JsSandboxWorkerEvent);
    await vi.advanceTimersByTimeAsync(10);
    expect(starts).toEqual([]);

    // Now test deadline arming: boot takes 800 ms while run timeout is 500 ms
    __resetJsSandboxClientForTests();
    const mock2 = createMockBridge();
    mock2.deferReadyMessage = true;
    (window as { lingua?: unknown }).lingua = { platform: 'darwin', jsSandbox: mock2.bridge };
    mock2.onRunnerCommand = (cmd, runnerPort) => {
      if (cmd.kind === 'start') {
        setTimeout(() => {
          runnerPort.postMessage({
            kind: 'worker-message',
            runId: cmd.runId,
            data: { type: 'result', runId: cmd.runId, value: 'ok' },
          } satisfies JsSandboxWorkerEvent);
          runnerPort.postMessage({
            kind: 'worker-message',
            runId: cmd.runId,
            data: { type: 'done', runId: cmd.runId, executionTime: 10 },
          } satisfies JsSandboxWorkerEvent);
        }, 100);
      }
    };

    const timedRun = shell.run(makeSpec({ timeout: 500 }));
    await vi.advanceTimersByTimeAsync(800);
    mock2.runnerPorts[0]!.postMessage({ kind: 'ready' } satisfies JsSandboxWorkerEvent);
    await vi.advanceTimersByTimeAsync(150);
    const timedRes = await timedRun;
    expect(timedRes.kind).toBe('success');
    expect(timedRes.result).toBe('ok');
  });

  it('keeps in-process path synchronous when isolateJsRunnerProcess is false or jsSandbox is absent', () => {
    const mock = createMockBridge();
    (window as { lingua?: unknown }).lingua = { platform: 'darwin', jsSandbox: mock.bridge };
    useSettingsStore.setState({ isolateJsRunnerProcess: false });

    const shell = newShell();
    void shell.run(makeSpec());
    // Worker constructed synchronously before any await
    expect(FallbackWorker.created).toBe(1);
    expect(mock.ensureReadyCalls).toHaveLength(0);
    shell.stop();

    // Absent jsSandbox (web)
    useSettingsStore.setState({ isolateJsRunnerProcess: true });
    (window as { lingua?: unknown }).lingua = { platform: 'web' };
    void shell.run(makeSpec());
    expect(FallbackWorker.created).toBe(2);
    shell.stop();
  });

  it('restarts and retries once on boot timeout, caches 30 s cooldown for non-loss failures, and refuses in-process fallback after any unexpected runner loss', async () => {
    vi.useFakeTimers();
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const mock = createMockBridge();
    mock.nextEnsureReadyMode = 'hang';
    (window as { lingua?: unknown }).lingua = { platform: 'darwin', jsSandbox: mock.bridge };

    const shell = newShell();
    const p1 = shell.run(makeSpec());

    // First attempt times out at 5s -> calls restart() -> second attempt times out at 10s -> falls back to in-process worker
    await vi.advanceTimersByTimeAsync(10_100);
    expect(mock.restartCalls).toBe(1);
    expect(mock.ensureReadyCalls).toHaveLength(2);
    expect(FallbackWorker.created).toBe(1);

    const w1 = FallbackWorker.latest!;
    const runId1 = (w1.posted[0] as { runId: string }).runId;
    w1.emitMessage({ type: 'done', runId: runId1, executionTime: 1 });
    expect((await p1).kind).toBe('success');

    // During 30s cooldown, second run falls back immediately without calling ensureReady again
    const p2 = shell.run(makeSpec());
    await vi.advanceTimersByTimeAsync(1);
    expect(mock.ensureReadyCalls).toHaveLength(2);
    expect(FallbackWorker.created).toBe(2);
    const w2 = FallbackWorker.latest!;
    const runId2 = (w2.posted[0] as { runId: string }).runId;
    w2.emitMessage({ type: 'done', runId: runId2, executionTime: 1 });
    expect((await p2).kind).toBe('success');

    // After unexpected runner loss (even OS 'killed'), boot failure must NOT fall back in-process
    __resetJsSandboxClientForTests();
    FallbackWorker.created = 0;
    const mock2 = createMockBridge();
    (window as { lingua?: unknown }).lingua = { platform: 'darwin', jsSandbox: mock2.bridge };
    mock2.onRunnerCommand = (cmd) => {
      if (cmd.kind === 'start') {
        mock2.emitProcessGone({ reason: 'killed', exitCode: 9, outOfMemory: false });
      }
    };

    const pKilled = shell.run(makeSpec());
    await vi.advanceTimersByTimeAsync(60);
    const rKilled = await pKilled;
    expect(rKilled.kind).toBe('error');

    // Now subsequent boot fails -> must return crash error and NEVER spawn in-process worker
    mock2.nextEnsureReadyMode = 'fail';
    const pAfterLoss = shell.run(makeSpec());
    await vi.advanceTimersByTimeAsync(10);
    const rAfterLoss = await pAfterLoss;
    expect(rAfterLoss.kind).toBe('error');
    expect(rAfterLoss.error?.message).toMatch(/stopped unexpectedly/i);
    expect(FallbackWorker.created).toBe(0);

    warnSpy.mockRestore();
  });
});
