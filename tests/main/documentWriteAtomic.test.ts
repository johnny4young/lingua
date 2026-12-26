import {
  chmodSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { rename } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { writeAtomicDocument } from '../../src/main/ipc/fs/documentWrite';

const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');

function errnoError(code: string, message = `simulated ${code}`): NodeJS.ErrnoException {
  return Object.assign(new Error(message), { code });
}

describe('writeAtomicDocument', () => {
  let dir: string | null = null;

  afterEach(() => {
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
      dir = null;
    }
  });

  it('returns conflict and leaves the disk file untouched when modified externally', async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'lingua-atomic-'));
    const target = path.join(dir, 'index.ts');
    writeFileSync(target, 'const v = 1;\n', 'utf8');
    const openedHash = sha256('const v = 1;\n');

    // External tool modifies the file before save.
    writeFileSync(target, 'const v = 2; // formatted externally\n', 'utf8');

    const result = await writeAtomicDocument(
      target,
      'const v = 3;\n',
      openedHash,
      async () => target
    );
    expect(result).toEqual({
      status: 'conflict',
      actualHash: sha256('const v = 2; // formatted externally\n'),
    });
    expect(readFileSync(target, 'utf8')).toBe('const v = 2; // formatted externally\n');
  });

  it('leaves the original file intact and cleans up the temp file if commit fails mid-write', async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'lingua-atomic-fail-'));
    const target = path.join(dir, 'index.ts');
    writeFileSync(target, 'original content\n', 'utf8');
    const originalHash = sha256('original content\n');

    await expect(
      writeAtomicDocument(target, 'partial new content\n', originalHash, async () => {
        throw new Error('simulated mid-write failure');
      })
    ).rejects.toThrow('simulated mid-write failure');

    expect(readFileSync(target, 'utf8')).toBe('original content\n');
    expect(readdirSync(dir)).toEqual(['index.ts']);
  });

  it('supports code files larger than the 512 KiB notebook cap', async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'lingua-atomic-large-'));
    const target = path.join(dir, 'big.ts');
    const initial = 'a'.repeat(600 * 1024);
    const updated = 'b'.repeat(600 * 1024);
    writeFileSync(target, initial, 'utf8');

    const result = await writeAtomicDocument(target, updated, sha256(initial), async () => target);
    expect(result).toEqual({ status: 'saved', hash: sha256(updated) });
    expect(readFileSync(target, 'utf8')).toBe(updated);
  });

  it.skipIf(process.platform === 'win32')('keeps the exact mode of an existing file', async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'lingua-atomic-mode-'));
    const target = path.join(dir, 'run.sh');
    writeFileSync(target, 'old', 'utf8');
    // Group-write is what the usual umask would strip.
    chmodSync(target, 0o775);

    await writeAtomicDocument(target, 'new', sha256('old'), async () => target);
    expect(statSync(target).mode & 0o777).toBe(0o775);
  });

  it.skipIf(process.platform === 'win32')(
    'creates a new file with the requested mode',
    async () => {
      dir = mkdtempSync(path.join(tmpdir(), 'lingua-atomic-new-'));
      const shared = path.join(dir, 'index.ts');
      const secret = path.join(dir, 'notes.linguanb');
      await writeAtomicDocument(shared, 'code', null, async () => shared, 0o666);
      await writeAtomicDocument(secret, '{}', null, async () => secret);
      expect(statSync(shared).mode & 0o777).toBe(0o666 & ~process.umask());
      expect(statSync(secret).mode & 0o777).toBe(0o600);
    }
  );

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'refuses to replace a read-only file',
    async () => {
      dir = mkdtempSync(path.join(tmpdir(), 'lingua-atomic-readonly-'));
      const target = path.join(dir, 'locked.ts');
      writeFileSync(target, 'old', 'utf8');
      chmodSync(target, 0o444);

      await expect(
        writeAtomicDocument(target, 'new', sha256('old'), async () => target)
      ).rejects.toMatchObject({ code: 'EACCES' });
      expect(readFileSync(target, 'utf8')).toBe('old');
      expect(readdirSync(dir)).toEqual(['locked.ts']);
    }
  );

  it('retries transient EPERM failures on rename, re-validates on each attempt, and cleans up temp files', async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'lingua-atomic-retry-'));
    const target = path.join(dir, 'index.ts');
    writeFileSync(target, 'old\n', 'utf8');
    const expectedHash = sha256('old\n');
    const revalidate = vi.fn(async () => target);
    const sleeps: number[] = [];
    let failures = 2;

    const result = await writeAtomicDocument(target, 'new\n', expectedHash, revalidate, 0o600, {
      delaysMs: [10, 20, 30],
      sleepFn: async (ms) => {
        sleeps.push(ms);
      },
      renameFn: async (from, to) => {
        if (failures > 0) {
          failures -= 1;
          throw errnoError('EPERM');
        }
        await rename(from, to);
      },
    });

    expect(result).toEqual({ status: 'saved', hash: sha256('new\n') });
    expect(revalidate).toHaveBeenCalledTimes(4);
    expect(sleeps).toEqual([10, 20]);
    expect(readFileSync(target, 'utf8')).toBe('new\n');
    expect(readdirSync(dir)).toEqual(['index.ts']);
  });

  it('retries transient EBUSY on initial diskHash and re-hash within a single delay budget, returning locked if exhausted', async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'lingua-atomic-ebusy-hash-'));
    const target = path.join(dir, 'index.ts');
    writeFileSync(target, 'v1\n', 'utf8');
    const hashV1 = sha256('v1\n');

    // Recover: 1 EBUSY on initial read + 1 EBUSY on pre-rename re-hash
    const sleeps: number[] = [];
    let hashCalls = 0;
    const recovered = await writeAtomicDocument(target, 'v2\n', hashV1, async () => target, 0o600, {
      delaysMs: [10, 20, 30],
      sleepFn: async (ms) => {
        sleeps.push(ms);
      },
      diskHashFn: async () => {
        hashCalls += 1;
        if (hashCalls === 1 || hashCalls === 3) throw errnoError('EBUSY');
        return hashV1;
      },
    });
    expect(recovered).toEqual({ status: 'saved', hash: sha256('v2\n') });
    expect(sleeps).toEqual([10, 20]);
    expect(readFileSync(target, 'utf8')).toBe('v2\n');

    // Exhausted on initial read
    sleeps.length = 0;
    const exhaustedInitial = await writeAtomicDocument(
      target,
      'v3\n',
      sha256('v2\n'),
      async () => target,
      0o600,
      {
        delaysMs: [10, 20],
        sleepFn: async (ms) => {
          sleeps.push(ms);
        },
        diskHashFn: async () => {
          throw errnoError('EBUSY');
        },
      }
    );
    expect(exhaustedInitial).toEqual({ status: 'locked', code: 'EBUSY' });
    expect(sleeps).toEqual([10, 20]);

    // Exhausted on re-hash (must return locked, never conflict)
    sleeps.length = 0;
    let calls = 0;
    const exhaustedRehash = await writeAtomicDocument(
      target,
      'v3\n',
      sha256('v2\n'),
      async () => target,
      0o600,
      {
        delaysMs: [10, 20],
        sleepFn: async (ms) => {
          sleeps.push(ms);
        },
        diskHashFn: async () => {
          calls += 1;
          if (calls === 1) return sha256('v2\n');
          throw errnoError('EBUSY');
        },
      }
    );
    expect(exhaustedRehash).toEqual({ status: 'locked', code: 'EBUSY' });
    expect(sleeps).toEqual([10, 20]);
    expect(readdirSync(dir)).toEqual(['index.ts']);
  });

  it('aborts with conflict when the file is modified or deleted between retry attempts', async () => {
    for (const mode of ['modified', 'deleted'] as const) {
      dir = mkdtempSync(path.join(tmpdir(), `lingua-atomic-${mode}-`));
      const target = path.join(dir, 'index.ts');
      writeFileSync(target, 'before\n', 'utf8');
      let renameCalls = 0;

      const result = await writeAtomicDocument(
        target,
        'ours\n',
        sha256('before\n'),
        async () => target,
        0o600,
        {
          delaysMs: [10, 20],
          sleepFn: async () => {
            if (mode === 'modified') writeFileSync(target, 'external\n', 'utf8');
            else unlinkSync(target);
          },
          renameFn: async () => {
            renameCalls += 1;
            throw errnoError('EPERM');
          },
        }
      );

      expect(renameCalls).toBe(1);
      expect(result).toEqual({
        status: 'conflict',
        actualHash: mode === 'modified' ? sha256('external\n') : null,
      });
      if (mode === 'modified') {
        expect(readFileSync(target, 'utf8')).toBe('external\n');
        expect(readdirSync(dir)).toEqual(['index.ts']);
      } else {
        expect(readdirSync(dir)).toEqual([]);
      }
      rmSync(dir, { recursive: true, force: true });
      dir = null;
    }
  });

  it('rejects immediately without retrying when revalidate throws or changes destination between attempts', async () => {
    for (const mode of ['throws', 'changes'] as const) {
      dir = mkdtempSync(path.join(tmpdir(), `lingua-atomic-reval-${mode}-`));
      const target = path.join(dir, 'index.ts');
      writeFileSync(target, 'before\n', 'utf8');
      let revoked = false;
      let renameCalls = 0;

      await expect(
        writeAtomicDocument(
          target,
          'ours\n',
          sha256('before\n'),
          async () => {
            if (revoked) {
              if (mode === 'throws') throw new Error('capability revoked');
              return path.join(dir!, 'other.ts');
            }
            return target;
          },
          0o600,
          {
            delaysMs: [10, 20],
            sleepFn: async () => {
              revoked = true;
            },
            renameFn: async () => {
              renameCalls += 1;
              throw errnoError('EPERM');
            },
          }
        )
      ).rejects.toThrow(mode === 'throws' ? 'capability revoked' : 'Document destination changed.');

      expect(renameCalls).toBe(1);
      expect(readFileSync(target, 'utf8')).toBe('before\n');
      expect(readdirSync(dir)).toEqual(['index.ts']);
      rmSync(dir, { recursive: true, force: true });
      dir = null;
    }
  });

  it('revalidates on lock entry and before every initial EBUSY retry without leaking conflict hashes', async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'lingua-atomic-reval-ebusy-'));
    const target = path.join(dir, 'index.ts');
    writeFileSync(target, 'before\n', 'utf8');

    let revoked = false;
    let hashCalls = 0;
    const sleeps: number[] = [];

    await expect(
      writeAtomicDocument(
        target,
        'ours\n',
        sha256('before\n'),
        async () => {
          if (revoked) throw new Error('capability revoked');
          return target;
        },
        0o600,
        {
          delaysMs: [10, 20],
          sleepFn: async (ms) => {
            sleeps.push(ms);
            revoked = true;
          },
          diskHashFn: async () => {
            hashCalls += 1;
            if (hashCalls === 1) throw errnoError('EBUSY');
            return 'other';
          },
        }
      )
    ).rejects.toThrow('capability revoked');

    expect(hashCalls).toBe(1);
    expect(sleeps).toEqual([10]);
    expect(readdirSync(dir)).toEqual(['index.ts']);

    // Also revalidates immediately on entry before calling diskHashFn.
    let entryHashCalls = 0;
    await expect(
      writeAtomicDocument(
        target,
        'ours\n',
        sha256('before\n'),
        async () => {
          throw new Error('capability revoked');
        },
        0o600,
        {
          diskHashFn: async () => {
            entryHashCalls += 1;
            return 'other';
          },
        }
      )
    ).rejects.toThrow('capability revoked');
    expect(entryHashCalls).toBe(0);
    expect(readdirSync(dir)).toEqual(['index.ts']);
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'rejects with EACCES without overwriting if the file becomes read-only between retry attempts',
    async () => {
      dir = mkdtempSync(path.join(tmpdir(), 'lingua-atomic-readonly-retry-'));
      const target = path.join(dir, 'locked.ts');
      writeFileSync(target, 'before\n', 'utf8');
      const sleeps: number[] = [];
      let renameCalls = 0;

      await expect(
        writeAtomicDocument(target, 'ours\n', sha256('before\n'), async () => target, 0o600, {
          delaysMs: [10, 20],
          sleepFn: async (ms) => {
            sleeps.push(ms);
            chmodSync(target, 0o444);
          },
          renameFn: async (from, to) => {
            renameCalls += 1;
            if (renameCalls === 1) throw errnoError('EPERM');
            await rename(from, to);
          },
        })
      ).rejects.toMatchObject({ code: 'EACCES' });

      expect(renameCalls).toBe(1);
      expect(sleeps).toEqual([10]);
      expect(readFileSync(target, 'utf8')).toBe('before\n');
      expect(readdirSync(dir)).toEqual(['locked.ts']);
    }
  );

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'rejects with EACCES instead of returning locked when EACCES or EPERM exhausts after the file becomes read-only',
    async () => {
      for (const code of ['EACCES', 'EPERM'] as const) {
        dir = mkdtempSync(path.join(tmpdir(), `lingua-atomic-readonly-exhaust-${code}-`));
        const target = path.join(dir, 'locked.ts');
        writeFileSync(target, 'before\n', 'utf8');
        const sleeps: number[] = [];
        let renameCalls = 0;

        await expect(
          writeAtomicDocument(target, 'ours\n', sha256('before\n'), async () => target, 0o600, {
            delaysMs: [10],
            sleepFn: async (ms) => {
              sleeps.push(ms);
            },
            renameFn: async () => {
              renameCalls += 1;
              if (renameCalls === 2) {
                chmodSync(target, 0o444);
              }
              throw errnoError(code);
            },
          })
        ).rejects.toMatchObject({ code: 'EACCES' });

        expect(renameCalls).toBe(2);
        expect(sleeps).toEqual([10]);
        expect(readFileSync(target, 'utf8')).toBe('before\n');
        expect(readdirSync(dir)).toEqual(['locked.ts']);
        rmSync(dir, { recursive: true, force: true });
        dir = null;
      }
    }
  );

  it('fails immediately with zero sleeps on non-retryable rename errors (ENOSPC, ENOENT)', async () => {
    for (const code of ['ENOSPC', 'ENOENT']) {
      dir = mkdtempSync(path.join(tmpdir(), `lingua-atomic-${code}-`));
      const target = path.join(dir, 'index.ts');
      writeFileSync(target, 'before\n', 'utf8');
      const sleeps: number[] = [];

      await expect(
        writeAtomicDocument(target, 'ours\n', sha256('before\n'), async () => target, 0o600, {
          delaysMs: [10, 20],
          sleepFn: async (ms) => {
            sleeps.push(ms);
          },
          renameFn: async () => {
            throw errnoError(code);
          },
        })
      ).rejects.toMatchObject({ code });

      expect(sleeps).toEqual([]);
      expect(readFileSync(target, 'utf8')).toBe('before\n');
      expect(readdirSync(dir)).toEqual(['index.ts']);
      rmSync(dir, { recursive: true, force: true });
      dir = null;
    }
  });

  it('returns locked with the final retryable code and zero trailing sleep when retries exhaust', async () => {
    for (const code of ['EBUSY', 'EPERM', 'EACCES'] as const) {
      dir = mkdtempSync(path.join(tmpdir(), `lingua-atomic-locked-${code}-`));
      const target = path.join(dir, 'index.ts');
      writeFileSync(target, 'before\n', 'utf8');
      const sleeps: number[] = [];
      let renameCalls = 0;

      const result = await writeAtomicDocument(
        target,
        'ours\n',
        sha256('before\n'),
        async () => target,
        0o600,
        {
          delaysMs: [10, 20],
          sleepFn: async (ms) => {
            sleeps.push(ms);
          },
          renameFn: async () => {
            renameCalls += 1;
            throw errnoError(code);
          },
        }
      );

      expect(result).toEqual({ status: 'locked', code });
      expect(renameCalls).toBe(3);
      expect(sleeps).toEqual([10, 20]);
      expect(readFileSync(target, 'utf8')).toBe('before\n');
      expect(readdirSync(dir)).toEqual(['index.ts']);
      rmSync(dir, { recursive: true, force: true });
      dir = null;
    }
  });

  it('serializes a concurrent writeAtomicDocument on the same file while the first save retries', async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'lingua-atomic-concurrent-'));
    const target = path.join(dir, 'index.ts');
    writeFileSync(target, 'v0\n', 'utf8');
    const hashV0 = sha256('v0\n');

    let firstAttempt = 0;
    let releaseRetry!: () => void;
    const enteredRetry = new Promise<void>((resolve) => {
      releaseRetry = resolve;
    });

    const first = writeAtomicDocument(target, 'v1\n', hashV0, async () => target, 0o600, {
      delaysMs: [10],
      sleepFn: async () => {
        releaseRetry();
        await new Promise((r) => setTimeout(r, 15));
      },
      renameFn: async (from, to) => {
        firstAttempt += 1;
        if (firstAttempt === 1) throw errnoError('EPERM');
        await rename(from, to);
      },
    });

    await enteredRetry;
    const second = writeAtomicDocument(target, 'v2\n', hashV0, async () => target);

    const [r1, r2] = await Promise.all([first, second]);
    expect(r1).toEqual({ status: 'saved', hash: sha256('v1\n') });
    expect(r2).toEqual({ status: 'conflict', actualHash: sha256('v1\n') });
    expect(readFileSync(target, 'utf8')).toBe('v1\n');
    expect(readdirSync(dir)).toEqual(['index.ts']);
  });

  it.runIf(process.platform === 'win32')(
    'recovers from a real Windows FILE_SHARE_READ lock released between retry attempts',
    async () => {
      dir = mkdtempSync(path.join(tmpdir(), 'lingua-atomic-win-lock-'));
      const target = path.join(dir, 'locked.ts');
      writeFileSync(target, 'before\n', 'utf8');

      const child = spawn(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          "$fs = [System.IO.File]::Open($env:TARGET, 'Open', 'Read', 'Read'); [Console]::Out.WriteLine('LOCKED'); [Console]::Out.Flush(); [void][Console]::In.ReadLine(); $fs.Dispose()",
        ],
        {
          env: { ...process.env, TARGET: target },
          stdio: ['pipe', 'pipe', 'pipe'],
        }
      );

      child.stdin.on('error', () => {});

      let stderr = '';
      child.stderr.on('data', (chunk: Buffer) => {
        stderr += chunk.toString('utf8');
      });

      let closed = false;
      const exitPromise = new Promise<void>((resolve) => {
        const finish = () => {
          closed = true;
          resolve();
        };
        child.once('close', finish);
        child.once('error', finish);
      });

      try {
        await new Promise<void>((resolve, reject) => {
          let stdout = '';
          let settled = false;
          const settle = (fn: () => void) => {
            if (settled) return;
            settled = true;
            clearTimeout(lockTimer);
            fn();
          };
          const lockTimer = setTimeout(() => {
            const detail = stderr.trim();
            settle(() =>
              reject(
                new Error(
                  `PowerShell lock helper timed out waiting for LOCKED${detail ? `: ${detail}` : ''}`
                )
              )
            );
          }, 8_000);
          child.stdout.on('data', (chunk: Buffer) => {
            stdout += chunk.toString('utf8');
            if (stdout.includes('LOCKED')) {
              settle(resolve);
            }
          });
          child.once('error', (error) => {
            settle(() => reject(error));
          });
          child.once('close', (code) => {
            if (!stdout.includes('LOCKED')) {
              const detail = stderr.trim();
              settle(() =>
                reject(
                  new Error(
                    `PowerShell lock helper exited early with code ${code}${detail ? `: ${detail}` : ''}`
                  )
                )
              );
            }
          });
        });

        const observedCodes: string[] = [];
        let attempts = 0;
        let released = false;

        const result = await writeAtomicDocument(
          target,
          'after\n',
          sha256('before\n'),
          async () => target,
          0o600,
          {
            delaysMs: [25, 75, 200],
            renameFn: async (from, to) => {
              attempts += 1;
              try {
                await rename(from, to);
              } catch (error) {
                const code = (error as NodeJS.ErrnoException)?.code;
                if (typeof code === 'string') observedCodes.push(code);
                throw error;
              }
            },
            sleepFn: async () => {
              if (!released) {
                released = true;
                child.stdin.end('\n');
                let exitTimer: ReturnType<typeof setTimeout> | undefined;
                try {
                  await Promise.race([
                    exitPromise,
                    new Promise<never>((_, reject) => {
                      exitTimer = setTimeout(() => {
                        const detail = stderr.trim();
                        reject(
                          new Error(
                            `PowerShell lock helper did not exit after stdin close${detail ? `: ${detail}` : ''}`
                          )
                        );
                      }, 4_000);
                    }),
                  ]);
                } finally {
                  if (exitTimer !== undefined) clearTimeout(exitTimer);
                }
              }
            },
          }
        );

        expect(
          observedCodes.some((code) => code === 'EPERM' || code === 'EBUSY' || code === 'EACCES')
        ).toBe(true);
        expect(attempts).toBeGreaterThanOrEqual(2);
        expect(result).toEqual({ status: 'saved', hash: sha256('after\n') });
        expect(readFileSync(target, 'utf8')).toBe('after\n');
        expect(readdirSync(dir)).toEqual(['locked.ts']);
      } finally {
        if (!closed) {
          child.kill();
          let timer: ReturnType<typeof setTimeout> | undefined;
          await Promise.race([
            exitPromise,
            new Promise<void>((resolve) => {
              timer = setTimeout(resolve, 2_000);
            }),
          ]);
          if (timer !== undefined) clearTimeout(timer);
        }
      }
    },
    15_000
  );
});
