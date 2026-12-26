import { rename } from 'node:fs/promises';
import type { RetryableRenameCode } from '../shared/documentWrite';

const RETRYABLE_RENAME_CODES: ReadonlySet<string> = new Set<RetryableRenameCode>([
  'EPERM',
  'EBUSY',
  'EACCES',
]);

type RetryableRenameError = NodeJS.ErrnoException & { code: RetryableRenameCode };

type RenameBeforeAttemptResult<TAbort> = { abort: TAbort } | { retry: RetryableRenameError } | void;

type RenameWithRetryResult<TAbort> =
  | { ok: true; attempts: number }
  | { ok: false; aborted: true; value: TAbort; attempts: number }
  | {
      ok: false;
      aborted: false;
      locked: true;
      code: RetryableRenameCode;
      error: RetryableRenameError;
      attempts: number;
    }
  | { ok: false; aborted: false; locked: false; error: unknown; attempts: number };

/** 5 attempts total, 4 waits (700 ms combined), zero sleep after the final attempt. */
export const DEFAULT_RENAME_RETRY_DELAYS_MS: readonly number[] = [25, 75, 200, 400];

export function isRetryableRenameError(error: unknown): error is RetryableRenameError {
  if (typeof error !== 'object' || error === null) return false;
  const code = (error as NodeJS.ErrnoException).code;
  return typeof code === 'string' && RETRYABLE_RENAME_CODES.has(code);
}

export interface RenameWithRetryOptions<TAbort = never> {
  beforeAttempt?: (attempt: number) => Promise<RenameBeforeAttemptResult<TAbort>>;
  delaysMs?: readonly number[];
  renameFn?: (from: string, to: string) => Promise<void>;
  sleepFn?: (ms: number) => Promise<void>;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

interface BusyRetryBudget {
  readonly delaysMs: readonly number[];
  readonly sleepFn: (ms: number) => Promise<void>;
  consumed: number;
}

export function createBusyRetryBudget(
  delaysMs: readonly number[] = DEFAULT_RENAME_RETRY_DELAYS_MS,
  sleepFn: (ms: number) => Promise<void> = defaultSleep
): BusyRetryBudget {
  return { delaysMs, sleepFn, consumed: 0 };
}

/**
 * Run `operation`, retrying transient `EBUSY` errors against a shared delay
 * budget so pre-staging reads and the subsequent rename share one `< 1 s` cap.
 */
export async function retryOnBusy<T>(
  budget: BusyRetryBudget,
  operation: (attempt: number) => Promise<T>
): Promise<
  | { ok: true; value: T }
  | { ok: false; locked: true; error: NodeJS.ErrnoException & { code: 'EBUSY' } }
> {
  let attempt = 0;
  while (true) {
    try {
      return { ok: true, value: await operation(attempt) };
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'EBUSY') {
        if (budget.consumed < budget.delaysMs.length) {
          await budget.sleepFn(budget.delaysMs[budget.consumed]!);
          budget.consumed += 1;
          attempt += 1;
          continue;
        }
        return {
          ok: false,
          locked: true,
          error: error as NodeJS.ErrnoException & { code: 'EBUSY' },
        };
      }
      throw error;
    }
  }
}

/**
 * Rename `from` to `to`, retrying only transient sharing/lock errors (`EPERM`,
 * `EBUSY`, `EACCES`). Runs `beforeAttempt` before every attempt so callers can
 * re-check capabilities and file hashes between retries.
 */
export async function renameWithRetry<TAbort = never>(
  from: string,
  to: string,
  options?: RenameWithRetryOptions<TAbort>
): Promise<RenameWithRetryResult<TAbort>> {
  const delaysMs = options?.delaysMs ?? DEFAULT_RENAME_RETRY_DELAYS_MS;
  const renameFn = options?.renameFn ?? rename;
  const sleepFn = options?.sleepFn ?? defaultSleep;

  for (let attempt = 0; attempt <= delaysMs.length; attempt += 1) {
    if (options?.beforeAttempt) {
      const decision = await options.beforeAttempt(attempt);
      if (decision && 'abort' in decision) {
        return { ok: false, aborted: true, value: decision.abort, attempts: attempt + 1 };
      }
      if (decision && 'retry' in decision) {
        if (attempt < delaysMs.length) {
          await sleepFn(delaysMs[attempt]!);
          continue;
        }
        return {
          ok: false,
          aborted: false,
          locked: true,
          code: decision.retry.code,
          error: decision.retry,
          attempts: attempt + 1,
        };
      }
    }

    try {
      await renameFn(from, to);
      return { ok: true, attempts: attempt + 1 };
    } catch (error) {
      if (!isRetryableRenameError(error)) {
        return { ok: false, aborted: false, locked: false, error, attempts: attempt + 1 };
      }
      if (attempt < delaysMs.length) {
        await sleepFn(delaysMs[attempt]!);
        continue;
      }
      return {
        ok: false,
        aborted: false,
        locked: true,
        code: error.code,
        error,
        attempts: attempt + 1,
      };
    }
  }

  throw new Error('Unreachable retry state.');
}
