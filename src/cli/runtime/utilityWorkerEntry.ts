// SPDX-License-Identifier: MIT
/**
 * Node `worker_threads` entry for executing one utility adapter off the main
 * CLI thread. Bundled in memory by `scripts/build-cli.mjs` and injected as
 * `__LINGUA_UTILITY_WORKER_CODE__` so both `dist/cli/lingua.cjs` and Node SEA
 * standalone binaries stay single-file without re-loading `undici` in workers.
 */

import { parentPort, workerData } from 'node:worker_threads';
import { getAdapter } from '../../shared/utilities/registry';
import type { AdapterRunOutcome, UtilityAdapterId } from '../../shared/utilities/types';

export type CliUtilityOutcome =
  | AdapterRunOutcome<string>
  | { readonly ok: false; readonly reason: 'timeout'; readonly detail: string };

export interface UtilityWorkerInput {
  readonly utilityId: UtilityAdapterId;
  readonly input: string;
  readonly options: unknown;
  readonly stepTimeoutMs: number;
}

export type UtilityWorkerMessage =
  | { readonly type: 'outcome'; readonly outcome: CliUtilityOutcome }
  | { readonly type: 'error'; readonly message: string };

const TIMEOUT = Symbol('timeout');

async function runWorkerEntry(): Promise<void> {
  if (!parentPort) return;
  const data = workerData as UtilityWorkerInput | undefined;
  if (!data || !data.utilityId) {
    const message: UtilityWorkerMessage = {
      type: 'error',
      message: 'Utility worker started without utility input',
    };
    parentPort.postMessage(message);
    return;
  }

  const adapter = getAdapter(data.utilityId);
  if (!adapter) {
    const message: UtilityWorkerMessage = {
      type: 'error',
      message: `Adapter "${data.utilityId}" is not available`,
    };
    parentPort.postMessage(message);
    return;
  }

  let timeoutHandle: ReturnType<typeof setTimeout> | null = null;
  try {
    const timeoutPromise = new Promise<typeof TIMEOUT>((resolve) => {
      timeoutHandle = setTimeout(() => resolve(TIMEOUT), data.stepTimeoutMs);
    });
    const result = await Promise.race([adapter.run(data.input, data.options), timeoutPromise]);
    const outcome: CliUtilityOutcome =
      result === TIMEOUT
        ? {
            ok: false,
            reason: 'timeout',
            detail: `Step exceeded ${data.stepTimeoutMs} ms`,
          }
        : result;
    const doneMsg: UtilityWorkerMessage = { type: 'outcome', outcome };
    parentPort.postMessage(doneMsg);
  } catch (error) {
    const errMsg: UtilityWorkerMessage = {
      type: 'error',
      message: error instanceof Error ? error.message : String(error),
    };
    parentPort.postMessage(errMsg);
  } finally {
    if (timeoutHandle !== null) clearTimeout(timeoutHandle);
  }
}

void runWorkerEntry();
