import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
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
import { clearRegistryForTests, mintRootCapability } from '../../src/main/ipc/projectCapabilities';
import { verifyBytesUnchangedBeforeRename } from '../../src/main/ipc/fs/replaceVerify';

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

const LATIN1_MATCH_BYTES = Buffer.from([
  0x63,
  0x61,
  0x66,
  0xe9,
  0x0a,
  ...Buffer.from('hello world\n', 'utf8'),
]);
const LATIN1_NO_MATCH_BYTES = Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a]);

describe('Project Replace non-UTF-8 protection', () => {
  let rootDir: string;
  let rootId: string;

  beforeEach(async () => {
    handlers.clear();
    clearRegistryForTests();
    _resetFilesystemApprovalsForTests();
    registerFileSystemHandlers();
    rootDir = await mkdtemp(path.join(process.cwd(), '.tmp-lingua-replace-nonutf8-'));
    rootId = mintRootCapability(rootDir).rootId;
  });

  afterEach(async () => {
    clearRegistryForTests();
    _resetFilesystemApprovalsForTests();
    await rm(rootDir, { recursive: true, force: true });
  });

  it('marks matching non-UTF-8 files as nonUtf8 without matches and omits non-matching ones', async () => {
    await writeFile(path.join(rootDir, 'matching-latin1.txt'), LATIN1_MATCH_BYTES);
    await writeFile(path.join(rootDir, 'other-latin1.txt'), LATIN1_NO_MATCH_BYTES);
    await writeFile(path.join(rootDir, 'valid-utf8.txt'), 'hello world\n', 'utf8');

    for (const regex of [false, true]) {
      const preview = (await invoke('fs:replaceInFiles', rootId, '', 'hello', 'goodbye', {
        regex,
      })) as FsReplaceResult[];

      expect(preview).toHaveLength(2);
      const latin1Row = preview.find((r) => r.relativePath === 'matching-latin1.txt');
      expect(latin1Row).toEqual({
        relativePath: 'matching-latin1.txt',
        matches: [],
        nonUtf8: true,
      });
      const validRow = preview.find((r) => r.relativePath === 'valid-utf8.txt');
      expect(validRow?.nonUtf8).toBeUndefined();
      expect(validRow?.matches).toHaveLength(1);
    }
  });

  it('previews and replaces valid UTF-8 files containing BOM or genuine U+FFFD normally', async () => {
    const bomBytes = Buffer.concat([
      Buffer.from([0xef, 0xbb, 0xbf]),
      Buffer.from('hello bom\n', 'utf8'),
    ]);
    const fffdBytes = Buffer.concat([
      Buffer.from([0xef, 0xbf, 0xbd]),
      Buffer.from(' hello fffd\n', 'utf8'),
    ]);
    await writeFile(path.join(rootDir, 'bom.txt'), bomBytes);
    await writeFile(path.join(rootDir, 'fffd.txt'), fffdBytes);

    const preview = (await invoke(
      'fs:replaceInFiles',
      rootId,
      '',
      'hello',
      'hi',
      {}
    )) as FsReplaceResult[];
    expect(preview).toHaveLength(2);
    for (const row of preview) {
      expect(row.nonUtf8).toBeUndefined();
      expect(row.matches).toHaveLength(1);
    }

    const appliedBom = (await invoke('fs:applyReplaceInFile', rootId, 'bom.txt', 'hello', 'hi', {
      expectedHash: preview.find((r) => r.relativePath === 'bom.txt')?.contentHash,
    })) as FsApplyReplaceResult;
    expect(appliedBom).toEqual({ ok: true, replaced: 1 });
    expect(
      (await readFile(path.join(rootDir, 'bom.txt'))).equals(
        Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('hi bom\n', 'utf8')])
      )
    ).toBe(true);

    const appliedFffd = (await invoke('fs:applyReplaceInFile', rootId, 'fffd.txt', 'hello', 'hi', {
      expectedHash: preview.find((r) => r.relativePath === 'fffd.txt')?.contentHash,
    })) as FsApplyReplaceResult;
    expect(appliedFffd).toEqual({ ok: true, replaced: 1 });
    expect(await readFile(path.join(rootDir, 'fffd.txt'), 'utf8')).toBe('\uFFFD hi fffd\n');
  });

  it('refuses fs:applyReplaceInFile on non-UTF-8 files and leaves raw bytes untouched', async () => {
    const target = path.join(rootDir, 'legacy.txt');
    await writeFile(target, LATIN1_MATCH_BYTES);

    const result = (await invoke(
      'fs:applyReplaceInFile',
      rootId,
      'legacy.txt',
      'hello',
      'goodbye',
      {}
    )) as FsApplyReplaceResult;

    expect(result).toEqual({ ok: false, replaced: 0, reason: 'non-utf8' });
    expect((await readFile(target)).equals(LATIN1_MATCH_BYTES)).toBe(true);
    expect((await readdir(rootDir)).filter((name) => name.includes('.tmp-'))).toEqual([]);
  });

  it('re-verifies raw bytes before rename and cleans up tmpPath on non-utf8, binary, edit, or delete TOCTOU', async () => {
    const original = Buffer.from('hello world\n', 'utf8');
    const target = path.join(rootDir, 'race.txt');

    for (const [label, mutated, expectedReason] of [
      ['swapped to non-UTF-8', LATIN1_MATCH_BYTES, 'non-utf8'],
      ['swapped to binary', Buffer.from([0x00, 0x61, 0x62]), 'binary'],
      ['edited as UTF-8', Buffer.from('changed externally\n', 'utf8'), 'file-changed'],
      ['deleted', null, 'file-changed'],
    ] as const) {
      const tmpPath = path.join(rootDir, `.race.tmp-${label.replace(/\s+/g, '-')}`);
      await writeFile(tmpPath, 'goodbye world\n', 'utf8');
      if (mutated === null) {
        await rm(target, { force: true });
      } else {
        await writeFile(target, mutated);
      }

      const failure = await verifyBytesUnchangedBeforeRename(target, original, tmpPath);
      expect(failure, label).toBe(expectedReason);
      expect((await readdir(rootDir)).includes(path.basename(tmpPath)), label).toBe(false);
    }

    const okTmp = path.join(rootDir, '.race.tmp-ok');
    await writeFile(target, original);
    await writeFile(okTmp, 'goodbye world\n', 'utf8');
    expect(await verifyBytesUnchangedBeforeRename(target, original, okTmp)).toBeNull();
    await rm(okTmp, { force: true });
  });
});
