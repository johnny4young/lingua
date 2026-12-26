import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { chmod, mkdtemp, readdir, readFile, rename, rm, unlink, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';

const { handlers } = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
}));

vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, handler: (...args: unknown[]) => unknown) => {
      handlers.set(channel, handler);
    },
  },
}));

import { registerSearchReplaceHandlers } from '../../src/main/ipc/fs/fsSearchReplace';
import {
  clearRegistryForTests,
  mintRootCapability,
  revokeRoot,
  type RootId,
} from '../../src/main/ipc/projectCapabilities';

const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');

function errnoError(code: string, message = `simulated ${code}`): NodeJS.ErrnoException {
  return Object.assign(new Error(message), { code });
}

async function invokeApply(
  rootId: string,
  relativePath: string,
  query: string,
  replacement: string,
  options: Record<string, unknown> = {}
): Promise<FsApplyReplaceResult> {
  const handler = handlers.get('fs:applyReplaceInFile');
  if (!handler) throw new Error('Missing handler for fs:applyReplaceInFile');
  return (await handler(
    {
      sender: {
        id: 1,
        isDestroyed: () => false,
        send: vi.fn(),
        once: vi.fn(),
      },
    },
    rootId,
    relativePath,
    query,
    replacement,
    options
  )) as FsApplyReplaceResult;
}

describe('fs:applyReplaceInFile retry and TOCTOU behavior', () => {
  let rootDir: string;
  let rootId: RootId;

  beforeEach(async () => {
    handlers.clear();
    clearRegistryForTests();
    rootDir = await mkdtemp(path.join(process.cwd(), '.tmp-lingua-replace-retry-'));
    rootId = mintRootCapability(rootDir).rootId;
  });

  afterEach(async () => {
    clearRegistryForTests();
    await rm(rootDir, { recursive: true, force: true });
  });

  it('retries transient EPERM failures and commits cleanly with no leftover temp file', async () => {
    const file = path.join(rootDir, 'app.ts');
    await writeFile(file, 'const oldName = 1;\n', 'utf8');
    const sleeps: number[] = [];
    let failures = 2;

    registerSearchReplaceHandlers({
      renameOptions: {
        delaysMs: [5, 10, 20],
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
      },
    });

    const result = await invokeApply(rootId, 'app.ts', 'oldName', 'newName', {
      expectedHash: sha256('const oldName = 1;\n'),
    });

    expect(result).toEqual({ ok: true, replaced: 1 });
    expect(sleeps).toEqual([5, 10]);
    expect(await readFile(file, 'utf8')).toBe('const newName = 1;\n');
    expect(await readdir(rootDir)).toEqual(['app.ts']);
  });

  it('returns file-locked when initial readFile exhausts EBUSY retries and read-error for other read errors', async () => {
    const file = path.join(rootDir, 'app.ts');
    await writeFile(file, 'const oldName = 1;\n', 'utf8');
    const sleeps: number[] = [];

    registerSearchReplaceHandlers({
      readFileFn: async () => {
        throw errnoError('EBUSY');
      },
      renameOptions: {
        delaysMs: [5, 10],
        sleepFn: async (ms) => {
          sleeps.push(ms);
        },
      },
    });
    const busy = await invokeApply(rootId, 'app.ts', 'oldName', 'newName');
    expect(busy).toEqual({ ok: false, replaced: 0, reason: 'file-locked' });
    expect(sleeps).toEqual([5, 10]);

    handlers.clear();
    sleeps.length = 0;
    registerSearchReplaceHandlers({
      readFileFn: async () => {
        throw errnoError('EACCES');
      },
      renameOptions: {
        delaysMs: [5, 10],
        sleepFn: async (ms) => {
          sleeps.push(ms);
        },
      },
    });
    const denied = await invokeApply(rootId, 'app.ts', 'oldName', 'newName');
    expect(denied).toEqual({ ok: false, replaced: 0, reason: 'read-error' });
    expect(sleeps).toEqual([]);
  });

  it('aborts with file-changed when the target is modified or deleted between retry attempts', async () => {
    for (const mode of ['modified', 'deleted'] as const) {
      handlers.clear();
      const file = path.join(rootDir, `${mode}.ts`);
      await writeFile(file, 'const oldName = 1;\n', 'utf8');
      const sleeps: number[] = [];
      let renameCalls = 0;

      registerSearchReplaceHandlers({
        renameOptions: {
          delaysMs: [5, 10],
          sleepFn: async (ms) => {
            sleeps.push(ms);
            if (mode === 'modified') {
              await writeFile(file, 'const oldName = 999; // external edit\n', 'utf8');
            } else {
              await unlink(file);
            }
          },
          renameFn: async () => {
            renameCalls += 1;
            throw errnoError('EPERM');
          },
        },
      });

      const result = await invokeApply(rootId, `${mode}.ts`, 'oldName', 'newName');
      expect(result).toEqual({ ok: false, replaced: 0, reason: 'file-changed' });
      expect(renameCalls).toBe(1);
      expect(sleeps).toEqual([5]);
      if (mode === 'modified') {
        expect(await readFile(file, 'utf8')).toBe('const oldName = 999; // external edit\n');
      }
      const entries = await readdir(rootDir);
      expect(entries.filter((name) => name.includes('.tmp-'))).toEqual([]);
    }
  });

  it('retries EBUSY during pre-rename re-read and returns file-locked if exhausted', async () => {
    const file = path.join(rootDir, 'busy-reread.ts');
    await writeFile(file, 'const oldName = 1;\n', 'utf8');
    const sleeps: number[] = [];
    let readCalls = 0;

    registerSearchReplaceHandlers({
      readFileFn: async (target) => {
        readCalls += 1;
        if (readCalls === 2) throw errnoError('EBUSY');
        return readFile(target, 'utf8');
      },
      renameOptions: {
        delaysMs: [5, 10],
        sleepFn: async (ms) => {
          sleeps.push(ms);
        },
      },
    });

    const recovered = await invokeApply(rootId, 'busy-reread.ts', 'oldName', 'newName');
    expect(recovered).toEqual({ ok: true, replaced: 1 });
    expect(sleeps).toEqual([5]);
    expect(await readFile(file, 'utf8')).toBe('const newName = 1;\n');

    // Persistent EBUSY on re-read -> file-locked (never file-changed)
    handlers.clear();
    await writeFile(file, 'const oldName = 2;\n', 'utf8');
    sleeps.length = 0;
    readCalls = 0;
    registerSearchReplaceHandlers({
      readFileFn: async (target) => {
        readCalls += 1;
        if (readCalls >= 2) throw errnoError('EBUSY');
        return readFile(target, 'utf8');
      },
      renameOptions: {
        delaysMs: [5, 10],
        sleepFn: async (ms) => {
          sleeps.push(ms);
        },
      },
    });

    const locked = await invokeApply(rootId, 'busy-reread.ts', 'oldName', 'newName');
    expect(locked).toEqual({ ok: false, replaced: 0, reason: 'file-locked' });
    expect(sleeps).toEqual([5, 10]);
    expect(await readFile(file, 'utf8')).toBe('const oldName = 2;\n');
    expect(await readdir(rootDir)).toEqual(['busy-reread.ts']);

    // Transient EBUSY inside rename beforeAttempt (call 3, after temp staging) recovers cleanly.
    handlers.clear();
    sleeps.length = 0;
    readCalls = 0;
    registerSearchReplaceHandlers({
      readFileFn: async (target) => {
        readCalls += 1;
        if (readCalls === 3) throw errnoError('EBUSY');
        return readFile(target, 'utf8');
      },
      renameOptions: {
        delaysMs: [5, 10],
        sleepFn: async (ms) => {
          sleeps.push(ms);
        },
      },
    });
    const recoveredPostStage = await invokeApply(rootId, 'busy-reread.ts', 'oldName', 'newName');
    expect(recoveredPostStage).toEqual({ ok: true, replaced: 1 });
    expect(sleeps).toEqual([5]);
    expect(await readFile(file, 'utf8')).toBe('const newName = 2;\n');
    expect(await readdir(rootDir)).toEqual(['busy-reread.ts']);
  });

  it('rejects immediately and removes temp file if capability is revoked between retry attempts', async () => {
    const file = path.join(rootDir, 'revoked.ts');
    await writeFile(file, 'const oldName = 1;\n', 'utf8');
    let renameCalls = 0;

    registerSearchReplaceHandlers({
      renameOptions: {
        delaysMs: [5, 10],
        sleepFn: async () => {
          revokeRoot(rootId);
        },
        renameFn: async () => {
          renameCalls += 1;
          throw errnoError('EPERM');
        },
      },
    });

    await expect(invokeApply(rootId, 'revoked.ts', 'oldName', 'newName')).rejects.toThrow(
      /unknown-root/i
    );
    expect(renameCalls).toBe(1);
    expect(await readFile(file, 'utf8')).toBe('const oldName = 1;\n');
    expect(await readdir(rootDir)).toEqual(['revoked.ts']);
  });

  it('fails immediately with zero sleeps and write-error on ENOSPC during staging or rename', async () => {
    const file = path.join(rootDir, 'enospc.ts');
    await writeFile(file, 'const oldName = 1;\n', 'utf8');
    const sleeps: number[] = [];

    // Staging failure
    registerSearchReplaceHandlers({
      writeFileFn: (async () => {
        throw errnoError('ENOSPC');
      }) as typeof writeFile,
      renameOptions: {
        delaysMs: [10, 20],
        sleepFn: async (ms) => {
          sleeps.push(ms);
        },
      },
    });
    const stagingFail = await invokeApply(rootId, 'enospc.ts', 'oldName', 'newName');
    expect(stagingFail).toEqual({ ok: false, replaced: 0, reason: 'write-error' });
    expect(sleeps).toEqual([]);
    expect(await readdir(rootDir)).toEqual(['enospc.ts']);

    // Rename failure
    handlers.clear();
    let renameCalls = 0;
    registerSearchReplaceHandlers({
      renameOptions: {
        delaysMs: [10, 20],
        sleepFn: async (ms) => {
          sleeps.push(ms);
        },
        renameFn: async () => {
          renameCalls += 1;
          throw errnoError('ENOSPC');
        },
      },
    });
    const renameFail = await invokeApply(rootId, 'enospc.ts', 'oldName', 'newName');
    expect(renameFail).toEqual({ ok: false, replaced: 0, reason: 'write-error' });
    expect(renameCalls).toBe(1);
    expect(sleeps).toEqual([]);
    expect(await readdir(rootDir)).toEqual(['enospc.ts']);
  });

  it('returns file-locked when every rename attempt hits EACCES on a writable file with no trailing sleep', async () => {
    const file = path.join(rootDir, 'locked.ts');
    await writeFile(file, 'const oldName = 1;\n', 'utf8');
    const sleeps: number[] = [];
    let renameCalls = 0;

    registerSearchReplaceHandlers({
      renameOptions: {
        delaysMs: [5, 10],
        sleepFn: async (ms) => {
          sleeps.push(ms);
        },
        renameFn: async () => {
          renameCalls += 1;
          throw errnoError('EACCES');
        },
      },
    });

    const result = await invokeApply(rootId, 'locked.ts', 'oldName', 'newName');
    expect(result).toEqual({ ok: false, replaced: 0, reason: 'file-locked' });
    expect(renameCalls).toBe(3);
    expect(sleeps).toEqual([5, 10]);
    expect(await readFile(file, 'utf8')).toBe('const oldName = 1;\n');
    expect(await readdir(rootDir)).toEqual(['locked.ts']);
  });

  it('retries transient EBUSY on initial read within the shared delay budget and revalidates before retrying', async () => {
    const file = path.join(rootDir, 'initial-busy.ts');
    await writeFile(file, 'const oldName = 1;\n', 'utf8');
    const sleeps: number[] = [];
    let readCalls = 0;
    let renameCalls = 0;

    registerSearchReplaceHandlers({
      readFileFn: async (target) => {
        readCalls += 1;
        if (readCalls === 1) throw errnoError('EBUSY');
        return readFile(target, 'utf8');
      },
      renameOptions: {
        delaysMs: [5, 10],
        sleepFn: async (ms) => {
          sleeps.push(ms);
        },
        renameFn: async (from, to) => {
          renameCalls += 1;
          if (renameCalls === 1) throw errnoError('EPERM');
          await rename(from, to);
        },
      },
    });

    const recovered = await invokeApply(rootId, 'initial-busy.ts', 'oldName', 'newName');
    expect(recovered).toEqual({ ok: true, replaced: 1 });
    expect(sleeps).toEqual([5, 10]);
    expect(await readFile(file, 'utf8')).toBe('const newName = 1;\n');

    // Revoking capability during initial EBUSY retry rejects immediately without re-reading.
    handlers.clear();
    await writeFile(file, 'const oldName = 2;\n', 'utf8');
    sleeps.length = 0;
    readCalls = 0;
    registerSearchReplaceHandlers({
      readFileFn: async () => {
        readCalls += 1;
        throw errnoError('EBUSY');
      },
      renameOptions: {
        delaysMs: [5, 10],
        sleepFn: async (ms) => {
          sleeps.push(ms);
          revokeRoot(rootId);
        },
      },
    });

    await expect(invokeApply(rootId, 'initial-busy.ts', 'oldName', 'newName')).rejects.toThrow(
      /unknown-root/i
    );
    expect(readCalls).toBe(1);
    expect(sleeps).toEqual([5]);
  });

  it('does not stage a temp file if capability is revoked before lock/staging', async () => {
    const file = path.join(rootDir, 'pre-stage-revoked.ts');
    await writeFile(file, 'const oldName = 1;\n', 'utf8');
    const writeFileSpy = vi.fn(writeFile);

    registerSearchReplaceHandlers({
      readFileFn: async (target) => {
        const text = await readFile(target, 'utf8');
        revokeRoot(rootId);
        return text;
      },
      writeFileFn: writeFileSpy as typeof writeFile,
    });

    await expect(invokeApply(rootId, 'pre-stage-revoked.ts', 'oldName', 'newName')).rejects.toThrow(
      /unknown-root/i
    );
    expect(writeFileSpy).not.toHaveBeenCalled();
    expect(await readFile(file, 'utf8')).toBe('const oldName = 1;\n');
    expect(await readdir(rootDir)).toEqual(['pre-stage-revoked.ts']);
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'returns write-error without staging, sleeping, or overwriting a POSIX read-only file',
    async () => {
      const file = path.join(rootDir, 'readonly-real.ts');
      await writeFile(file, 'const oldName = 1;\n', 'utf8');
      await chmod(file, 0o444);
      const sleeps: number[] = [];
      const writeFileSpy = vi.fn(writeFile);

      registerSearchReplaceHandlers({
        writeFileFn: writeFileSpy as typeof writeFile,
        renameOptions: {
          delaysMs: [5, 10],
          sleepFn: async (ms) => {
            sleeps.push(ms);
          },
        },
      });

      const result = await invokeApply(rootId, 'readonly-real.ts', 'oldName', 'newName');
      expect(result).toEqual({ ok: false, replaced: 0, reason: 'write-error' });
      expect(sleeps).toEqual([]);
      expect(writeFileSpy).not.toHaveBeenCalled();
      expect(await readFile(file, 'utf8')).toBe('const oldName = 1;\n');
      expect(await readdir(rootDir)).toEqual(['readonly-real.ts']);
    }
  );

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'aborts with write-error without overwriting if target becomes read-only between rename retries',
    async () => {
      const file = path.join(rootDir, 'readonly-mid-retry.ts');
      await writeFile(file, 'const oldName = 1;\n', 'utf8');
      const sleeps: number[] = [];
      let renameCalls = 0;

      registerSearchReplaceHandlers({
        renameOptions: {
          delaysMs: [5, 10],
          sleepFn: async (ms) => {
            sleeps.push(ms);
            await chmod(file, 0o444);
          },
          renameFn: async (from, to) => {
            renameCalls += 1;
            if (renameCalls === 1) throw errnoError('EPERM');
            await rename(from, to);
          },
        },
      });

      const result = await invokeApply(rootId, 'readonly-mid-retry.ts', 'oldName', 'newName');
      expect(result).toEqual({ ok: false, replaced: 0, reason: 'write-error' });
      expect(renameCalls).toBe(1);
      expect(sleeps).toEqual([5]);
      expect(await readFile(file, 'utf8')).toBe('const oldName = 1;\n');
      expect(await readdir(rootDir)).toEqual(['readonly-mid-retry.ts']);
    }
  );

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'returns write-error instead of file-locked when EACCES or EPERM exhausts after target becomes read-only',
    async () => {
      for (const code of ['EACCES', 'EPERM'] as const) {
        handlers.clear();
        const fileName = `readonly-${code.toLowerCase()}.ts`;
        const file = path.join(rootDir, fileName);
        await writeFile(file, 'const oldName = 1;\n', 'utf8');
        const sleeps: number[] = [];
        let renameCalls = 0;

        registerSearchReplaceHandlers({
          renameOptions: {
            delaysMs: [5],
            sleepFn: async (ms) => {
              sleeps.push(ms);
            },
            renameFn: async () => {
              renameCalls += 1;
              if (renameCalls === 2) {
                await chmod(file, 0o444);
              }
              throw errnoError(code);
            },
          },
        });

        const result = await invokeApply(rootId, fileName, 'oldName', 'newName');
        expect(result).toEqual({ ok: false, replaced: 0, reason: 'write-error' });
        expect(renameCalls).toBe(2);
        expect(sleeps).toEqual([5]);
        expect(await readFile(file, 'utf8')).toBe('const oldName = 1;\n');
        expect(await readdir(rootDir)).toEqual([fileName]);
        await unlink(file);
      }
    }
  );
});
