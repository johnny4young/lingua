// SPDX-License-Identifier: MIT
/**
 * Off-main-thread utility execution for `lingua utility` using `worker_threads`.
 *
 * Mirrors `src/renderer/runtime/utilityComputeClient.ts`: a synchronous adapter
 * (such as catastrophic regex backtracking in `regex-replace`) starves the
 * worker's event loop so an in-thread timeout never fires. The parent-thread
 * watchdog terminates the worker and maps the stall through
 * `outcomeOfStalledRun` from `src/shared/utilityPipeline.ts`.
 */

import { Worker } from 'node:worker_threads';
import { getAdapter } from '../../shared/utilities/registry';
import type { UtilityAdapterId } from '../../shared/utilities/types';
import {
  outcomeOfStalledRun,
  STEP_TIMEOUT_MS,
  type UtilityPipelineV1,
} from '../../shared/utilityPipeline';
import type {
  CliUtilityOutcome,
  UtilityWorkerInput,
  UtilityWorkerMessage,
} from './utilityWorkerEntry';

declare const __LINGUA_UTILITY_WORKER_CODE__: string | undefined;

/** Past the worker's own step timeout so cooperative steps report first. */
const STALL_GRACE_MS = 1_000;

export interface UtilityWorkerHandle {
  on(event: 'message', listener: (message: UtilityWorkerMessage) => void): this;
  on(event: 'error', listener: (error: Error) => void): this;
  on(event: 'exit', listener: (code: number) => void): this;
  terminate(): Promise<number>;
}

export type CliUtilityWorkerFactory = (input: UtilityWorkerInput) => UtilityWorkerHandle | null;

function defaultWorkerFactory(input: UtilityWorkerInput): UtilityWorkerHandle | null {
  if (
    typeof __LINGUA_UTILITY_WORKER_CODE__ === 'string' &&
    __LINGUA_UTILITY_WORKER_CODE__.length > 0
  ) {
    return new Worker(__LINGUA_UTILITY_WORKER_CODE__, {
      eval: true,
      workerData: input,
    });
  }
  return null;
}

export interface RunUtilityInWorkerOptions {
  readonly utilityId: UtilityAdapterId;
  readonly input: string;
  readonly options: unknown;
  readonly stepTimeoutMs?: number;
  readonly stallGraceMs?: number;
  readonly workerFactory?: CliUtilityWorkerFactory;
}

function buildSingleStepPipeline(
  utilityId: UtilityAdapterId,
  options: unknown
): UtilityPipelineV1 {
  const now = new Date().toISOString();
  return {
    version: 1,
    id: `cli-utility-${utilityId}`,
    name: utilityId,
    steps: [
      {
        id: 'step-1',
        utilityId,
        options:
          options !== null && typeof options === 'object'
            ? (options as Record<string, unknown>)
            : {},
      },
    ],
    createdAt: now,
    updatedAt: now,
  };
}

/**
 * Execute one utility adapter inside a dedicated worker thread with a parent
 * stall watchdog. Falls back to direct adapter execution only when running
 * unbundled source (e.g., raw TypeScript unit tests without a workerFactory).
 */
export async function runUtilityInWorker(
  request: RunUtilityInWorkerOptions
): Promise<CliUtilityOutcome> {
  const stepTimeoutMs = request.stepTimeoutMs ?? STEP_TIMEOUT_MS;
  const stallGraceMs = request.stallGraceMs ?? STALL_GRACE_MS;
  const workerInput: UtilityWorkerInput = {
    utilityId: request.utilityId,
    input: request.input,
    options: request.options,
    stepTimeoutMs,
  };

  const factory = request.workerFactory ?? defaultWorkerFactory;
  const worker = factory(workerInput);
  if (!worker) {
    const adapter = getAdapter(request.utilityId);
    if (!adapter) {
      throw new Error(`Adapter "${request.utilityId}" is not available`);
    }
    return adapter.run(request.input, request.options);
  }

  const pipeline = buildSingleStepPipeline(request.utilityId, request.options);

  return await new Promise<CliUtilityOutcome>((resolve, reject) => {
    let settled = false;
    const startedAt = Date.now();
    let stallTimer: ReturnType<typeof setTimeout> | undefined;

    const cleanup = () => {
      if (stallTimer !== undefined) clearTimeout(stallTimer);
      void worker.terminate().catch(() => {});
    };

    const stopStalled = () => {
      if (settled) return;
      settled = true;
      cleanup();
      const stalled = outcomeOfStalledRun(pipeline, [], stepTimeoutMs, Date.now() - startedAt);
      const step = stalled.results[0];
      resolve({
        ok: false,
        reason: 'timeout',
        detail: step?.errorMessage ?? `Step exceeded ${stepTimeoutMs} ms`,
      });
    };

    const fail = (message: string) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error(message));
    };

    stallTimer = setTimeout(stopStalled, stepTimeoutMs + stallGraceMs);

    worker.on('message', (message: UtilityWorkerMessage) => {
      if (settled) return;
      if (message.type === 'outcome') {
        settled = true;
        cleanup();
        resolve(message.outcome);
        return;
      }
      if (message.type === 'error') {
        fail(message.message);
      }
    });

    worker.on('error', (error: Error) => {
      fail(error.message || 'Utility worker failed');
    });

    worker.on('exit', (code: number) => {
      if (!settled) {
        fail(`Utility worker exited before producing a result (code ${code})`);
      }
    });
  });
}
