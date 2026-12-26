import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  createBusyRetryBudget,
  DEFAULT_RENAME_RETRY_DELAYS_MS,
  isRetryableRenameError,
  renameWithRetry,
  retryOnBusy,
} from '../../src/main/renameWithRetry';

function errnoError(code: string, message = `simulated ${code}`): NodeJS.ErrnoException {
  return Object.assign(new Error(message), { code });
}

describe('renameWithRetry', () => {
  it('uses a default delay budget strictly under 1000 ms', () => {
    const total = DEFAULT_RENAME_RETRY_DELAYS_MS.reduce((sum, ms) => sum + ms, 0);
    expect(DEFAULT_RENAME_RETRY_DELAYS_MS).toEqual([25, 75, 200, 400]);
    expect(total).toBeLessThan(1000);
  });

  it('classifies only EPERM, EBUSY, and EACCES as retryable rename errors', () => {
    expect(isRetryableRenameError(errnoError('EPERM'))).toBe(true);
    expect(isRetryableRenameError(errnoError('EBUSY'))).toBe(true);
    expect(isRetryableRenameError(errnoError('EACCES'))).toBe(true);
    expect(isRetryableRenameError(errnoError('ENOSPC'))).toBe(false);
    expect(isRetryableRenameError(errnoError('ENOENT'))).toBe(false);
    expect(isRetryableRenameError(errnoError('EXDEV'))).toBe(false);
    expect(isRetryableRenameError(errnoError('EISDIR'))).toBe(false);
    expect(isRetryableRenameError(new Error('plain'))).toBe(false);
    expect(isRetryableRenameError(null)).toBe(false);
  });

  it('retries transient EPERM, EBUSY, and EACCES failures and stops on success', async () => {
    const sleeps: number[] = [];
    const attemptsSeen: number[] = [];
    const errors = [errnoError('EPERM'), errnoError('EBUSY'), errnoError('EACCES')];
    const renameFn = vi.fn(async () => {
      const next = errors.shift();
      if (next) throw next;
    });

    const result = await renameWithRetry('/tmp/a.tmp', '/tmp/a.ts', {
      delaysMs: [10, 20, 30, 40],
      renameFn,
      sleepFn: async (ms) => {
        sleeps.push(ms);
      },
      beforeAttempt: async (attempt) => {
        attemptsSeen.push(attempt);
      },
    });

    expect(result).toEqual({ ok: true, attempts: 4 });
    expect(renameFn).toHaveBeenCalledTimes(4);
    expect(attemptsSeen).toEqual([0, 1, 2, 3]);
    expect(sleeps).toEqual([10, 20, 30]);
  });

  it('fails immediately with zero sleeps on non-retryable errors', async () => {
    for (const code of ['ENOSPC', 'ENOENT', 'EXDEV', 'EISDIR']) {
      const sleeps: number[] = [];
      const err = errnoError(code);
      const renameFn = vi.fn(async () => {
        throw err;
      });

      const result = await renameWithRetry('/tmp/a.tmp', '/tmp/a.ts', {
        delaysMs: [10, 20, 30],
        renameFn,
        sleepFn: async (ms) => {
          sleeps.push(ms);
        },
      });

      expect(result).toEqual({ ok: false, aborted: false, locked: false, error: err, attempts: 1 });
      expect(renameFn).toHaveBeenCalledTimes(1);
      expect(sleeps).toEqual([]);
    }
  });

  it('returns the last retryable error with narrowed code and never sleeps after the final attempt', async () => {
    const sleeps: number[] = [];
    const e1 = errnoError('EPERM', 'first');
    const e2 = errnoError('EBUSY', 'second');
    const e3 = errnoError('EACCES', 'last');
    const sequence = [e1, e2, e3];
    const renameFn = vi.fn(async () => {
      throw sequence.shift()!;
    });

    const result = await renameWithRetry('/tmp/a.tmp', '/tmp/a.ts', {
      delaysMs: [15, 35],
      renameFn,
      sleepFn: async (ms) => {
        sleeps.push(ms);
      },
    });

    expect(result).toEqual({
      ok: false,
      aborted: false,
      locked: true,
      code: 'EACCES',
      error: e3,
      attempts: 3,
    });
    expect(renameFn).toHaveBeenCalledTimes(3);
    expect(sleeps).toEqual([15, 35]);
  });

  it('aborts before calling rename when beforeAttempt returns abort', async () => {
    const sleeps: number[] = [];
    const renameFn = vi.fn(async () => {
      throw errnoError('EPERM');
    });

    const result = await renameWithRetry<'conflict'>('/tmp/a.tmp', '/tmp/a.ts', {
      delaysMs: [10, 20],
      renameFn,
      sleepFn: async (ms) => {
        sleeps.push(ms);
      },
      beforeAttempt: async (attempt) => {
        if (attempt === 1) return { abort: 'conflict' as const };
      },
    });

    expect(result).toEqual({ ok: false, aborted: true, value: 'conflict', attempts: 2 });
    expect(renameFn).toHaveBeenCalledTimes(1);
    expect(sleeps).toEqual([10]);
  });

  it('retries and exhausts cleanly when beforeAttempt returns retry', async () => {
    const sleeps: number[] = [];
    const renameFn = vi.fn(async () => {});
    const firstErr = errnoError('EBUSY', 'read-lock-1') as NodeJS.ErrnoException & {
      code: 'EBUSY';
    };
    const lastErr = errnoError('EBUSY', 'read-lock-2') as NodeJS.ErrnoException & {
      code: 'EBUSY';
    };

    const recovered = await renameWithRetry('/tmp/a.tmp', '/tmp/a.ts', {
      delaysMs: [10, 20],
      renameFn,
      sleepFn: async (ms) => {
        sleeps.push(ms);
      },
      beforeAttempt: async (attempt) => (attempt === 0 ? { retry: firstErr } : undefined),
    });
    expect(recovered).toEqual({ ok: true, attempts: 2 });
    expect(renameFn).toHaveBeenCalledTimes(1);
    expect(sleeps).toEqual([10]);

    sleeps.length = 0;
    renameFn.mockClear();
    const exhausted = await renameWithRetry('/tmp/a.tmp', '/tmp/a.ts', {
      delaysMs: [10],
      renameFn,
      sleepFn: async (ms) => {
        sleeps.push(ms);
      },
      beforeAttempt: async (attempt) => ({ retry: attempt === 0 ? firstErr : lastErr }),
    });
    expect(exhausted).toEqual({
      ok: false,
      aborted: false,
      locked: true,
      code: 'EBUSY',
      error: lastErr,
      attempts: 2,
    });
    expect(renameFn).not.toHaveBeenCalled();
    expect(sleeps).toEqual([10]);
  });

  it('propagates errors thrown by beforeAttempt without retrying', async () => {
    const sleeps: number[] = [];
    const renameFn = vi.fn(async () => {});

    await expect(
      renameWithRetry('/tmp/a.tmp', '/tmp/a.ts', {
        delaysMs: [10, 20],
        renameFn,
        sleepFn: async (ms) => {
          sleeps.push(ms);
        },
        beforeAttempt: async () => {
          throw errnoError('EPERM', 'capability revoked');
        },
      })
    ).rejects.toThrow('capability revoked');

    expect(renameFn).not.toHaveBeenCalled();
    expect(sleeps).toEqual([]);
  });

  it('retryOnBusy consumes a shared delay budget on EBUSY and rethrows non-EBUSY errors', async () => {
    const sleeps: number[] = [];
    const budget = createBusyRetryBudget([10, 20], async (ms) => {
      sleeps.push(ms);
    });
    let calls = 0;

    const recovered = await retryOnBusy(budget, async () => {
      calls += 1;
      if (calls === 1) throw errnoError('EBUSY');
      return 'ok';
    });
    expect(recovered).toEqual({ ok: true, value: 'ok' });
    expect(budget.consumed).toBe(1);
    expect(sleeps).toEqual([10]);

    const exhausted = await retryOnBusy(budget, async () => {
      throw errnoError('EBUSY');
    });
    expect(exhausted).toMatchObject({ ok: false, locked: true });
    expect(budget.consumed).toBe(2);
    expect(sleeps).toEqual([10, 20]);

    await expect(
      retryOnBusy(createBusyRetryBudget([10]), async () => {
        throw errnoError('EACCES');
      })
    ).rejects.toMatchObject({ code: 'EACCES' });
  });
});

describe('atomic document commit rename guard', () => {
  it('routes documentWrite and fsSearchReplace through renameWithRetry instead of direct fs rename', () => {
    const repoRoot = process.cwd();
    for (const relPath of [
      'src/main/ipc/fs/documentWrite.ts',
      'src/main/ipc/fs/fsSearchReplace.ts',
    ]) {
      const source = readFileSync(path.join(repoRoot, relPath), 'utf8');
      expect(source, `${relPath} must not import rename or renameSync from node:fs`).not.toMatch(
        /import\s+[^;]*\b(?:rename|renameSync)\b[^;]*from\s+['"]node:fs(?:\/promises)?['"]/u
      );
      expect(source, `${relPath} must not invoke .rename( or .renameSync(`).not.toMatch(
        /\.(?:rename|renameSync)\s*\(/u
      );
      expect(source, `${relPath} must use renameWithRetry`).toMatch(/\brenameWithRetry\b/u);
    }
  });
});
