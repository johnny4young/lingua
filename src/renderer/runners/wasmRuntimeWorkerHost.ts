/**
 * Shared lifecycle host for persistent WebAssembly language workers (Python/Pyodide
 * and Ruby/ruby.wasm).
 *
 * Unlike `WorkerRunnerShell` (which spawns a fresh JS/TS worker per run), WASM
 * runtimes pay a multi-second bootstrap cost and persist across runs. This host
 * centralizes the lifecycle invariants both runners share: lazy worker creation,
 * a shared bootstrap promise with timeout and cancellation, idle eviction guarded
 * by an injectable `isPinned` predicate, sequence-guarded concurrent boots,
 * `runId`-scoped message dispatch, crash/timeout recovery, and `stop()`.
 */

import { useBootstrapProgressStore } from '../stores/bootstrapProgressStore';
import type {
  ConsoleOutput,
  ExecutionResult,
  WorkerResponse,
} from '../types/execution';
import type { RuntimeTimeoutPreset } from '../../shared/runtimeTimeoutPresets';
import {
  runnerStoppedResult,
  runnerTimeoutResult,
  type TranslateFn,
} from './limits';

export const DEFAULT_WASM_LOAD_TIMEOUT_MS = 90_000;
/** Evict idle WASM runtime workers after 10 minutes to release linear memory. */
export const DEFAULT_WASM_IDLE_EVICT_MS = 10 * 60 * 1000;

export type BootProgressReporter = Pick<
  ReturnType<typeof useBootstrapProgressStore.getState>,
  'report' | 'clear'
>;

export class WasmWorkerLoadCancelledError extends Error {
  constructor() {
    super('WASM worker load cancelled');
    this.name = 'WasmWorkerLoadCancelledError';
  }
}

export function workerLoadErrorMessage(event: Event, fallback: string): string {
  const maybeMessage = (event as { message?: unknown }).message;
  return typeof maybeMessage === 'string' && maybeMessage.length > 0
    ? maybeMessage
    : fallback;
}

export interface WasmRuntimeWorkerHostOptions {
  language: 'python' | 'ruby';
  createWorker: () => Worker;
  translate: TranslateFn;
  loadTimeoutMs?: number;
  idleEvictMs?: number;
  getBootProgress?: () => BootProgressReporter;
  /** Return true while the worker holds pinned state (active scopes, installs, holds). */
  isPinned?: (worker: Worker) => boolean;
  /** Called whenever a worker instance is terminated for any reason. */
  onWorkerTerminated?: (worker: Worker) => void;
  /** Message posted to bootstrap a newly created worker (default: `{ type: 'init' }`). */
  initMessage?: () => unknown;
  loadTimeoutMessage?: (timeoutMs: number) => string;
  loadErrorFallback: string;
  initErrorFallback: string;
  crashErrorFallback: string;
  loadFailurePrefix: string;
}

export interface WasmWorkerRunContext {
  worker: Worker;
  runId: string;
  isCurrentRun: () => boolean;
  pauseDeadline: () => void;
  resumeDeadline: () => void;
  finish: (result: ExecutionResult) => void;
  reportBootstrapProgress: (loadedBytes: number, totalBytes: number | null) => void;
  clearBootstrapProgress: () => void;
}

export interface WasmWorkerRunHooks {
  payload: unknown;
  onMessage: (msg: WorkerResponse) => void;
  getStreams: () => { stdout: ConsoleOutput[]; stderr: ConsoleOutput[] };
  onCleanup?: () => void;
}

export interface WasmWorkerRunOptions {
  timeout: number;
  timeoutPreset: RuntimeTimeoutPreset | 'override';
  /** Invoked when a prior run is still active; defaults to `host.stop()`. */
  stopPrevious?: () => void;
  prepare: (ctx: WasmWorkerRunContext) => WasmWorkerRunHooks;
}

export class WasmRuntimeWorkerHost {
  private worker: Worker | null = null;
  private loaded = false;
  private loadingPromise: Promise<void> | null = null;
  private loadingCancel: (() => void) | null = null;
  /**
   * Opaque token of the currently-running execution. Worker replies whose
   * `runId` does not match are dropped so stale output from a killed run
   * cannot leak into the next call.
   */
  private currentRunId: string | null = null;
  private cancelInFlight: (() => void) | null = null;
  /**
   * Sequence number of the newest `run()` call. A call still awaiting worker
   * boot has no `runId` or `cancelInFlight` yet, so the stop guard cannot see
   * it; comparing against `latestExecuteSeq` ensures only the newest caller
   * reaches the worker while keeping the shared boot intact.
   */
  private latestExecuteSeq = 0;
  private idleEvictTimer: ReturnType<typeof setTimeout> | null = null;

  private readonly language: 'python' | 'ruby';
  private readonly createWorker: () => Worker;
  private readonly translate: TranslateFn;
  private readonly loadTimeoutMs: number;
  private readonly idleEvictMs: number;
  private readonly getBootProgress: () => BootProgressReporter;
  private readonly isPinned: (worker: Worker) => boolean;
  private readonly onWorkerTerminated?: (worker: Worker) => void;
  private readonly initMessage: () => unknown;
  private readonly loadTimeoutMessage: (timeoutMs: number) => string;
  private readonly loadErrorFallback: string;
  private readonly initErrorFallback: string;
  private readonly crashErrorFallback: string;
  private readonly loadFailurePrefix: string;

  constructor(options: WasmRuntimeWorkerHostOptions) {
    this.language = options.language;
    this.createWorker = options.createWorker;
    this.translate = options.translate;
    this.loadTimeoutMs = options.loadTimeoutMs ?? DEFAULT_WASM_LOAD_TIMEOUT_MS;
    this.idleEvictMs = options.idleEvictMs ?? DEFAULT_WASM_IDLE_EVICT_MS;
    this.getBootProgress =
      options.getBootProgress ?? (() => useBootstrapProgressStore.getState());
    this.isPinned = options.isPinned ?? (() => false);
    this.onWorkerTerminated = options.onWorkerTerminated;
    this.initMessage = options.initMessage ?? (() => ({ type: 'init' }));
    this.loadTimeoutMessage =
      options.loadTimeoutMessage ??
      ((timeoutMs) =>
        `Timed out loading ${this.language} runtime after ${timeoutMs / 1000}s`);
    this.loadErrorFallback = options.loadErrorFallback;
    this.initErrorFallback = options.initErrorFallback;
    this.crashErrorFallback = options.crashErrorFallback;
    this.loadFailurePrefix = options.loadFailurePrefix;
  }

  isLoaded(): boolean {
    return this.loaded;
  }

  isRunning(): boolean {
    return this.currentRunId !== null;
  }

  getWorker(): Worker | null {
    return this.worker;
  }

  clearIdleEviction(): void {
    if (this.idleEvictTimer !== null) {
      clearTimeout(this.idleEvictTimer);
      this.idleEvictTimer = null;
    }
  }

  scheduleIdleEviction(): void {
    this.clearIdleEviction();
    if (this.idleEvictMs <= 0 || !this.worker || this.isPinned(this.worker)) {
      return;
    }
    this.idleEvictTimer = setTimeout(() => {
      this.idleEvictTimer = null;
      if (
        this.currentRunId !== null ||
        !this.loaded ||
        !this.worker ||
        this.isPinned(this.worker)
      ) {
        return;
      }
      this.disposeWorker(this.worker);
    }, this.idleEvictMs);
  }

  private disposeWorker(worker: Worker): void {
    if (this.worker === worker) {
      this.worker = null;
      this.loaded = false;
      this.loadingPromise = null;
    }
    worker.terminate();
    this.onWorkerTerminated?.(worker);
  }

  async ensureLoaded(): Promise<Worker> {
    if (this.worker && this.loaded) {
      return this.worker;
    }

    if (!this.worker) {
      this.worker = this.createWorker();
    }
    const worker = this.worker;

    let loadingPromise = this.loadingPromise;
    if (!loadingPromise) {
      const initPayload = this.initMessage();
      let cleanupLoading: () => void = () => {};
      loadingPromise = new Promise<void>((resolve, reject) => {
        let timeoutId: ReturnType<typeof globalThis.setTimeout> | null =
          globalThis.setTimeout(() => {
            cleanup();
            this.getBootProgress().clear(this.language);
            this.disposeWorker(worker);
            reject(new Error(this.loadTimeoutMessage(this.loadTimeoutMs)));
          }, this.loadTimeoutMs);

        const cleanup = () => {
          worker.removeEventListener('message', handler);
          worker.removeEventListener('error', errorHandler);
          if (timeoutId !== null) {
            globalThis.clearTimeout(timeoutId);
            timeoutId = null;
          }
          if (this.loadingCancel === cancelLoading) {
            this.loadingCancel = null;
          }
        };
        cleanupLoading = cleanup;

        const cancelLoading = () => {
          cleanup();
          this.getBootProgress().clear(this.language);
          this.disposeWorker(worker);
          reject(new WasmWorkerLoadCancelledError());
        };

        const handler = (event: MessageEvent) => {
          const msg = event.data;
          if (!msg || typeof msg !== 'object') return;
          if (msg.type === 'bootstrap-progress') {
            this.getBootProgress().report({
              language: this.language,
              loadedBytes: msg.loadedBytes,
              totalBytes: msg.totalBytes,
            });
          } else if (msg.type === 'ready') {
            this.getBootProgress().clear(this.language);
            this.loaded = true;
            this.loadingPromise = null;
            cleanup();
            resolve();
          } else if (msg.type === 'error') {
            cleanup();
            this.getBootProgress().clear(this.language);
            this.disposeWorker(worker);
            reject(new Error(msg.error?.message ?? this.initErrorFallback));
          }
        };

        const errorHandler = (event: Event) => {
          cleanup();
          this.getBootProgress().clear(this.language);
          this.disposeWorker(worker);
          reject(new Error(workerLoadErrorMessage(event, this.loadErrorFallback)));
        };

        this.loadingCancel = cancelLoading;
        worker.addEventListener('message', handler);
        worker.addEventListener('error', errorHandler);
      });
      this.loadingPromise = loadingPromise;
      try {
        worker.postMessage(initPayload);
      } catch (err) {
        cleanupLoading();
        this.getBootProgress().clear(this.language);
        this.disposeWorker(worker);
        throw err;
      }
    }

    await loadingPromise;
    if (this.worker !== worker || !this.loaded) {
      throw new WasmWorkerLoadCancelledError();
    }
    return worker;
  }

  async run(options: WasmWorkerRunOptions): Promise<ExecutionResult> {
    this.clearIdleEviction();

    if (this.currentRunId !== null || this.cancelInFlight !== null) {
      if (options.stopPrevious) {
        options.stopPrevious();
      } else {
        this.stop();
      }
    }
    const executeSeq = ++this.latestExecuteSeq;

    let worker: Worker;
    try {
      worker = await this.ensureLoaded();
    } catch (err) {
      if (
        err instanceof WasmWorkerLoadCancelledError ||
        executeSeq !== this.latestExecuteSeq
      ) {
        return runnerStoppedResult(this.translate, { stdout: [], stderr: [] });
      }
      return {
        stdout: [],
        stderr: [],
        result: undefined,
        executionTime: 0,
        error: {
          message: `${this.loadFailurePrefix}: ${err instanceof Error ? err.message : String(err)}`,
        },
        kind: 'error',
      };
    }

    // A newer run() or stop() arrived while this one awaited bootstrap; yield
    // cleanly without touching a terminated or replaced worker.
    if (
      executeSeq !== this.latestExecuteSeq ||
      this.worker !== worker ||
      !this.loaded
    ) {
      return runnerStoppedResult(this.translate, { stdout: [], stderr: [] });
    }

    const runId = crypto.randomUUID();
    this.currentRunId = runId;

    return new Promise<ExecutionResult>((resolve, reject) => {
      let timeoutHandle: ReturnType<typeof setTimeout> | null = null;
      let resolved = false;
      let hooks: WasmWorkerRunHooks | null = null;

      const clearDeadline = () => {
        if (timeoutHandle !== null) {
          clearTimeout(timeoutHandle);
          timeoutHandle = null;
        }
      };

      const getStreams = () =>
        hooks?.getStreams() ?? { stdout: [], stderr: [] };

      const finish = (value: ExecutionResult) => {
        if (resolved) return;
        resolved = true;
        clearDeadline();
        hooks?.onCleanup?.();
        worker.removeEventListener('message', handler);
        worker.removeEventListener('error', crashHandler);
        if (this.currentRunId === runId) {
          this.currentRunId = null;
        }
        if (this.cancelInFlight === cancelInFlight) {
          this.cancelInFlight = null;
        }
        this.scheduleIdleEviction();
        resolve(value);
      };

      const cancelInFlight = () => {
        finish(runnerStoppedResult(this.translate, getStreams()));
      };
      this.cancelInFlight = cancelInFlight;

      const crashHandler = (event: Event) => {
        if (this.currentRunId !== runId) return;
        this.getBootProgress().clear(this.language);
        this.disposeWorker(worker);
        const { stdout, stderr } = getStreams();
        finish({
          stdout,
          stderr,
          result: undefined,
          executionTime: 0,
          error: {
            message: workerLoadErrorMessage(event, this.crashErrorFallback),
          },
          kind: 'error',
          timeoutPreset: options.timeoutPreset,
          timeoutMs: options.timeout,
        });
      };

      const armDeadline = () => {
        clearDeadline();
        timeoutHandle = setTimeout(() => {
          this.getBootProgress().clear(this.language);
          worker.removeEventListener('message', handler);
          worker.removeEventListener('error', crashHandler);
          if (this.currentRunId === runId) {
            this.currentRunId = null;
          }
          this.disposeWorker(worker);
          finish(
            runnerTimeoutResult(
              options.timeout,
              this.translate,
              getStreams(),
              options.timeoutPreset
            )
          );
        }, options.timeout);
      };

      const handler = (event: MessageEvent<WorkerResponse>) => {
        const msg = event.data;
        if (
          !msg ||
          typeof msg !== 'object' ||
          !('runId' in msg) ||
          msg.runId !== runId
        ) {
          return;
        }
        if (this.currentRunId !== runId) return;
        hooks?.onMessage(msg);
      };

      try {
        hooks = options.prepare({
          worker,
          runId,
          isCurrentRun: () => this.currentRunId === runId,
          pauseDeadline: clearDeadline,
          resumeDeadline: () => {
            if (!resolved) armDeadline();
          },
          finish,
          reportBootstrapProgress: (loadedBytes, totalBytes) => {
            this.getBootProgress().report({
              language: this.language,
              loadedBytes,
              totalBytes,
            });
          },
          clearBootstrapProgress: () => {
            this.getBootProgress().clear(this.language);
          },
        });
        if (resolved) return;
        worker.addEventListener('message', handler);
        worker.addEventListener('error', crashHandler);
        armDeadline();
        worker.postMessage(hooks.payload);
      } catch (err) {
        clearDeadline();
        worker.removeEventListener('message', handler);
        worker.removeEventListener('error', crashHandler);
        hooks?.onCleanup?.();
        if (this.currentRunId === runId) {
          this.currentRunId = null;
        }
        if (this.cancelInFlight === cancelInFlight) {
          this.cancelInFlight = null;
        }
        this.scheduleIdleEviction();
        reject(err);
      }
    });
  }

  stop(): void {
    this.latestExecuteSeq += 1;
    this.clearIdleEviction();
    this.getBootProgress().clear(this.language);
    this.currentRunId = null;
    if (this.loadingCancel) {
      const cancelLoading = this.loadingCancel;
      this.loadingCancel = null;
      cancelLoading();
    }
    if (this.worker) {
      this.disposeWorker(this.worker);
    }
    if (this.cancelInFlight) {
      const cancel = this.cancelInFlight;
      this.cancelInFlight = null;
      cancel();
    }
  }
}
