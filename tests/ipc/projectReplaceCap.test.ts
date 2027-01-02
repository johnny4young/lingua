import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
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
  dialog: {
    showOpenDialog: vi.fn(),
    showSaveDialog: vi.fn(),
    showMessageBox: vi.fn(),
  },
  shell: {
    showItemInFolder: vi.fn(),
  },
  BrowserWindow: { fromWebContents: vi.fn() },
  app: { on: vi.fn() },
}));

import {
  _resetFilesystemApprovalsForTests,
  registerFileSystemHandlers,
} from '../../src/main/ipc/fileSystem';
import {
  clearRegistryForTests,
  mintRootCapability,
} from '../../src/main/ipc/projectCapabilities';

async function invoke(channel: string, ...args: unknown[]): Promise<unknown> {
  const handler = handlers.get(channel);
  if (!handler) throw new Error(`Missing handler for ${channel}`);
  return handler(
    {
      sender: {
        id: 1,
        isDestroyed: () => false,
        send: vi.fn(),
        once: vi.fn(),
      },
    },
    ...args
  );
}

describe('Project Replace preview/apply scope alignment and replacement cap', () => {
  let rootDir: string;
  let rootId: string;

  beforeEach(async () => {
    handlers.clear();
    clearRegistryForTests();
    _resetFilesystemApprovalsForTests();
    registerFileSystemHandlers();
    rootDir = await mkdtemp(path.join(process.cwd(), '.tmp-lingua-replace-cap-'));
    rootId = mintRootCapability(rootDir).rootId;
  });

  afterEach(async () => {
    clearRegistryForTests();
    _resetFilesystemApprovalsForTests();
    await rm(rootDir, { recursive: true, force: true });
  });

  it('reports exact totalMatches and truncated=true for 30 matches with default 20-per-file cap', async () => {
    const lines = Array.from({ length: 30 }, (_, i) => `const v${i} = oldName;`).join('\n');
    await writeFile(path.join(rootDir, 'thirty.ts'), lines, 'utf8');

    const preview = (await invoke('fs:replaceInFiles', rootId, '', 'oldName', 'newName', {})) as {
      results: Array<{
        relativePath: string;
        matches: unknown[];
        totalMatches?: number;
        truncated?: boolean;
        tooManyMatches?: boolean;
      }>;
      filesCapped?: boolean;
    };

    expect(preview.results).toHaveLength(1);
    expect(preview.results[0]!.matches).toHaveLength(20);
    expect(preview.results[0]!.totalMatches).toBe(30);
    expect(preview.results[0]!.truncated).toBe(true);
    expect(preview.results[0]!.tooManyMatches).toBeUndefined();

    const applied = (await invoke('fs:applyReplaceInFile', rootId, 'thirty.ts', 'oldName', 'newName', {})) as {
      ok: boolean;
      replaced: number;
    };
    expect(applied).toEqual({ ok: true, replaced: 30 });
    expect(await readFile(path.join(rootDir, 'thirty.ts'), 'utf8')).not.toContain('oldName');
  });

  it('reports exact totalMatches for a single line with 60 matches (exceeding 50-per-line preview cap)', async () => {
    const line = Array.from({ length: 60 }, () => 'foo').join(' ');
    await writeFile(path.join(rootDir, 'wide.txt'), line, 'utf8');

    const preview = (await invoke('fs:replaceInFiles', rootId, '', 'foo', 'bar', {
      regex: true,
      maxMatchesPerFile: 100,
    })) as {
      results: Array<{
        matches: unknown[];
        totalMatches?: number;
        truncated?: boolean;
      }>;
    };

    expect(preview.results).toHaveLength(1);
    expect(preview.results[0]!.matches).toHaveLength(50);
    expect(preview.results[0]!.totalMatches).toBe(60);
    expect(preview.results[0]!.truncated).toBe(true);

    const applied = (await invoke('fs:applyReplaceInFile', rootId, 'wide.txt', 'foo', 'bar', {
      regex: true,
    })) as { ok: boolean; replaced: number };
    expect(applied).toEqual({ ok: true, replaced: 60 });
    expect(await readFile(path.join(rootDir, 'wide.txt'), 'utf8')).not.toContain('foo');
  });

  it('refuses >100,000 matches with too-many-matches without modifying the file in literal AND regex modes', async () => {
    const content = Array.from({ length: 2001 }, () => 'a '.repeat(50)).join('\n');
    const filePath = path.join(rootDir, 'huge.txt');
    await writeFile(filePath, content, 'utf8');

    const literalResult = (await invoke('fs:applyReplaceInFile', rootId, 'huge.txt', 'a', 'b', {
      regex: false,
    })) as { ok: boolean; replaced: number; reason?: string };
    expect(literalResult).toEqual({ ok: false, replaced: 0, reason: 'too-many-matches' });
    expect(await readFile(filePath, 'utf8')).toBe(content);

    const regexResult = (await invoke('fs:applyReplaceInFile', rootId, 'huge.txt', 'a', 'b', {
      regex: true,
    })) as { ok: boolean; replaced: number; reason?: string };
    expect(regexResult).toEqual({ ok: false, replaced: 0, reason: 'too-many-matches' });
    expect(await readFile(filePath, 'utf8')).toBe(content);

    const preview = (await invoke('fs:replaceInFiles', rootId, '', 'a', 'b', {
      regex: false,
    })) as { results: Array<{ tooManyMatches?: boolean }> };
    expect(preview.results).toHaveLength(1);
    expect(preview.results[0]!.tooManyMatches).toBe(true);
  });

  it('offers a literal replace in a file that ends with a very long line', async () => {
    await writeFile(
      path.join(rootDir, 'map.js'),
      `${'old\n'.repeat(25)}//# map ${'x'.repeat(250_000)}`,
      'utf-8'
    );
    const preview = (await invoke('fs:replaceInFiles', rootId, '', 'old', 'new', {})) as {
      results: Array<{
        totalMatches: number;
        regexTimedOut?: boolean;
      }>;
    };
    expect(preview.results).toHaveLength(1);
    expect(preview.results[0]!.totalMatches).toBe(25);
    expect(preview.results[0]!.regexTimedOut).toBeUndefined();
  });
});
