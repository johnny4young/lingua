/**
 * Web FSA adapter mutations: rename, touch and search against a byte-backed
 * synthetic directory, so binary content and deletions are observable.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { computeBytesHash, computeContentHash } from '../../src/shared/contentHash';
import { asRelativePath, type RootId } from '../../src/shared/fs/brandedIds';
import { createSingleFileProxyDir, webFsAdapter } from '../../src/web/fs-adapter';

interface MemFile {
  name: string;
  bytes: Uint8Array;
}

interface MemDir {
  name: string;
  files: MemFile[];
  dirs: MemDir[];
}

interface HandleOptions {
  withMove?: boolean;
}

const encode = (text: string) => new TextEncoder().encode(text);
const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

function fileHandle(file: MemFile, parent: MemDir, options: HandleOptions): FileSystemFileHandle {
  const handle: Record<string, unknown> = {
    kind: 'file',
    name: file.name,
    async getFile() {
      return new File([file.bytes.slice()], file.name);
    },
    async createWritable() {
      let next = new Uint8Array();
      return {
        async write(value: unknown) {
          if (typeof value === 'string') next = encode(value);
          else if (value instanceof ArrayBuffer) next = new Uint8Array(value);
          else if (ArrayBuffer.isView(value)) {
            next = Uint8Array.from(new Uint8Array(value.buffer, value.byteOffset, value.byteLength));
          }
          else throw new Error('unsupported write chunk');
        },
        async close() {
          file.bytes = next;
        },
        async abort() {},
      };
    },
  };
  if (options.withMove) {
    handle.move = async (newName: string) => {
      if (parent.files.some((entry) => entry !== file && entry.name === newName)) {
        throw new Error('move target exists');
      }
      file.name = newName;
    };
  }
  return handle as unknown as FileSystemFileHandle;
}

function dirHandle(dir: MemDir, parent: MemDir | null, options: HandleOptions): FileSystemDirectoryHandle {
  const handle: Record<string, unknown> = {
    kind: 'directory',
    name: dir.name,
    async getFileHandle(name: string, opts?: { create?: boolean }) {
      let file = dir.files.find((entry) => entry.name === name);
      if (!file && opts?.create) {
        file = { name, bytes: new Uint8Array() };
        dir.files.push(file);
      }
      if (!file) throw new Error('NotFoundError');
      return fileHandle(file, dir, options);
    },
    async getDirectoryHandle(name: string, opts?: { create?: boolean }) {
      let child = dir.dirs.find((entry) => entry.name === name);
      if (!child && opts?.create) {
        child = { name, files: [], dirs: [] };
        dir.dirs.push(child);
      }
      if (!child) throw new Error('NotFoundError');
      return dirHandle(child, dir, options);
    },
    async removeEntry(name: string) {
      const fileIndex = dir.files.findIndex((entry) => entry.name === name);
      if (fileIndex >= 0) {
        dir.files.splice(fileIndex, 1);
        return;
      }
      const dirIndex = dir.dirs.findIndex((entry) => entry.name === name);
      if (dirIndex >= 0) {
        dir.dirs.splice(dirIndex, 1);
        return;
      }
      throw new Error('NotFoundError');
    },
    async *entries() {
      for (const file of dir.files) yield [file.name, fileHandle(file, dir, options)];
      for (const child of dir.dirs) yield [child.name, dirHandle(child, dir, options)];
    },
  };
  if (options.withMove && parent) {
    handle.move = async (newName: string) => {
      dir.name = newName;
    };
  }
  return handle as unknown as FileSystemDirectoryHandle;
}

const pickerWindow = window as Window & {
  showDirectoryPicker?: () => Promise<FileSystemDirectoryHandle>;
};

async function mount(root: MemDir, options: HandleOptions = {}): Promise<RootId> {
  pickerWindow.showDirectoryPicker = vi.fn().mockResolvedValue(dirHandle(root, null, options));
  const picked = await webFsAdapter.selectDirectory();
  if (picked.canceled !== false) throw new Error('picker canceled');
  return picked.rootId;
}

afterEach(() => {
  delete pickerWindow.showDirectoryPicker;
});

describe('webFsAdapter.rename', () => {
  it('treats renaming to the same name as a no-op', async () => {
    const root: MemDir = { name: 'p', files: [{ name: 'a.ts', bytes: encode('keep me') }], dirs: [] };
    const rootId = await mount(root);
    await expect(webFsAdapter.rename(rootId, asRelativePath('a.ts'), 'a.ts')).resolves.toBe('a.ts');
    expect(root.files.map((file) => [file.name, decode(file.bytes)])).toEqual([['a.ts', 'keep me']]);
  });

  it('refuses to overwrite an existing sibling, including a case variant', async () => {
    const root: MemDir = {
      name: 'p',
      files: [
        { name: 'a.ts', bytes: encode('A') },
        { name: 'b.ts', bytes: encode('B') },
      ],
      dirs: [],
    };
    const rootId = await mount(root);
    await expect(webFsAdapter.rename(rootId, asRelativePath('a.ts'), 'b.ts')).rejects.toThrow(
      'already exists'
    );
    await expect(webFsAdapter.rename(rootId, asRelativePath('a.ts'), 'B.ts')).rejects.toThrow(
      'already exists'
    );
    expect(root.files.map((file) => [file.name, decode(file.bytes)])).toEqual([
      ['a.ts', 'A'],
      ['b.ts', 'B'],
    ]);
  });

  it('copies binary bytes exactly when move() is unavailable', async () => {
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0xff, 0xfe, 0x00, 0x80]);
    const root: MemDir = { name: 'p', files: [{ name: 'img.png', bytes: png }], dirs: [] };
    const rootId = await mount(root);
    await expect(webFsAdapter.rename(rootId, asRelativePath('img.png'), 'logo.png')).resolves.toBe(
      'logo.png'
    );
    expect(root.files.map((file) => file.name)).toEqual(['logo.png']);
    expect(Array.from(root.files[0]!.bytes)).toEqual(Array.from(png));
  });

  it('uses move() for files and folders when the browser provides it', async () => {
    const root: MemDir = {
      name: 'p',
      files: [{ name: 'a.ts', bytes: encode('A') }],
      dirs: [{ name: 'src', files: [{ name: 'x.ts', bytes: encode('X') }], dirs: [] }],
    };
    const rootId = await mount(root, { withMove: true });
    await expect(webFsAdapter.rename(rootId, asRelativePath('src'), 'lib')).resolves.toBe('lib');
    await expect(webFsAdapter.rename(rootId, asRelativePath('a.ts'), 'A.ts')).resolves.toBe('A.ts');
    expect(root.dirs.map((dir) => dir.name)).toEqual(['lib']);
    expect(root.dirs[0]!.files.map((file) => decode(file.bytes))).toEqual(['X']);
    expect(root.files.map((file) => file.name)).toEqual(['A.ts']);
  });

  it('fails clearly for folders and case-only renames without move()', async () => {
    const root: MemDir = {
      name: 'p',
      files: [{ name: 'a.ts', bytes: encode('A') }],
      dirs: [{ name: 'src', files: [], dirs: [] }],
    };
    const rootId = await mount(root);
    await expect(webFsAdapter.rename(rootId, asRelativePath('src'), 'lib')).rejects.toThrow(
      'Renaming folders is not supported'
    );
    await expect(webFsAdapter.rename(rootId, asRelativePath('a.ts'), 'A.ts')).rejects.toThrow(
      'letter case'
    );
    expect(root.dirs.map((dir) => dir.name)).toEqual(['src']);
    expect(root.files.map((file) => file.name)).toEqual(['a.ts']);
  });
});

describe('webFsAdapter.touch', () => {
  it('reports an existing file as not created and keeps its bytes', async () => {
    const root: MemDir = { name: 'p', files: [{ name: 'a.ts', bytes: encode('A') }], dirs: [] };
    const rootId = await mount(root);
    await expect(webFsAdapter.touch(rootId, asRelativePath('a.ts'))).resolves.toBe(false);
    await expect(webFsAdapter.touch(rootId, asRelativePath('b.ts'))).resolves.toBe(true);
    expect(root.files.map((file) => [file.name, decode(file.bytes)])).toEqual([
      ['a.ts', 'A'],
      ['b.ts', ''],
    ]);
  });
  it('keeps an existing file when its lookup fails for a reason other than missing', async () => {
    const root: MemDir = { name: 'p', files: [{ name: 'a.ts', bytes: encode('A') }], dirs: [] };
    const base = dirHandle(root, null, {});
    let denyOnce = true;
    const flakyDir = {
      ...(base as unknown as Record<string, unknown>),
      async getFileHandle(name: string, opts?: { create?: boolean }) {
        if (denyOnce) {
          denyOnce = false;
          const err = new Error('Permission prompt pending');
          err.name = 'NotAllowedError';
          throw err;
        }
        return base.getFileHandle(name, opts);
      },
    } as unknown as FileSystemDirectoryHandle;
    pickerWindow.showDirectoryPicker = vi.fn().mockResolvedValue(flakyDir);
    const picked = await webFsAdapter.selectDirectory();
    if (picked.canceled !== false) throw new Error('picker canceled');

    await expect(webFsAdapter.touch(picked.rootId, asRelativePath('a.ts'))).resolves.toBe(false);
    expect(decode(root.files[0]!.bytes)).toBe('A');
  });
});

describe('webFsAdapter.searchInFiles columns', () => {
  it('reports columns against the original line after length-changing case folds', async () => {
    const root: MemDir = { name: 'p', files: [{ name: 'a.txt', bytes: encode('İstanbul foo\n') }], dirs: [] };
    const rootId = await mount(root);
    const { results } = await webFsAdapter.searchInFiles(rootId, asRelativePath(''), 'FOO');
    const [result] = results;
    const match = result!.matches[0]!;
    expect(match.column).toBe(10);
    expect(match.preview.slice(match.matchStart, match.matchEnd)).toBe('foo');
  });
});

describe('webFsAdapter.writeDocument on externally deleted files', () => {
  it('reports a deleted-file conflict on first save and recreates the file on Overwrite', async () => {
    const root: MemDir = {
      name: 'p',
      files: [],
      dirs: [{ name: 'src', files: [{ name: 'main.ts', bytes: encode('const v = 1;\n') }], dirs: [] }],
    };
    const rootId = await mount(root);
    const initialHash = await computeContentHash('const v = 1;\n');

    // Simulate the file (and even its parent folder) being deleted outside the app.
    root.dirs.splice(0, 1);

    // First save with the previous hash surfaces `{ status: 'conflict', actualHash: null }`
    // so FileSaveConflictDialog offers Overwrite / Cancel instead of throwing.
    const conflict = await webFsAdapter.writeDocument(
      rootId,
      asRelativePath('src/main.ts'),
      'const v = 2;\n',
      initialHash
    );
    expect(conflict).toEqual({ status: 'conflict', actualHash: null });

    // Confirming Overwrite (`expectedHash === null`) recreates the directory and file.
    const recreated = await webFsAdapter.writeDocument(
      rootId,
      asRelativePath('src/main.ts'),
      'const v = 2;\n',
      null
    );
    const expectedNewHash = await computeContentHash('const v = 2;\n');
    expect(recreated).toEqual({ status: 'saved', hash: expectedNewHash });
    expect(await webFsAdapter.read(rootId, asRelativePath('src/main.ts'))).toBe('const v = 2;\n');
  });

  it('rethrows revoked-permission errors instead of misclassifying them as deleted files', async () => {
    const deniedDir = {
      kind: 'directory',
      name: 'p',
      async getFileHandle() {
        const err = new Error('Permission revoked');
        err.name = 'NotAllowedError';
        throw err;
      },
      async getDirectoryHandle() {
        const err = new Error('Permission revoked');
        err.name = 'NotAllowedError';
        throw err;
      },
    } as unknown as FileSystemDirectoryHandle;
    pickerWindow.showDirectoryPicker = vi.fn().mockResolvedValue(deniedDir);
    const picked = await webFsAdapter.selectDirectory();
    if (picked.canceled !== false) throw new Error('picker canceled');
    const hash = await computeContentHash('hello');

    await expect(
      webFsAdapter.writeDocument(picked.rootId, asRelativePath('a.ts'), 'world', hash)
    ).rejects.toThrow('Permission revoked');
  });

  it.each(['before', 'during'] as const)('rejects a single-file grant deleted %s the save instead of offering an unrecoverable Overwrite', async (when) => {
    let deleted = false;
    const singleFileWindow = window as Window & {
      showOpenFilePicker?: () => Promise<FileSystemFileHandle[]>;
    };
    const fh = {
      kind: 'file',
      name: 'solo.ts',
      async getFile() {
        if (deleted) {
          const err = new Error('File removed');
          err.name = 'NotFoundError';
          throw err;
        }
        return new File([encode('solo')], 'solo.ts');
      },
      async createWritable() {
        return {
          async write() {
            deleted = true;
          },
          async close() {
            throw new Error('should not commit');
          },
          async abort() {},
        };
      },
    } as unknown as FileSystemFileHandle;
    singleFileWindow.showOpenFilePicker = vi.fn().mockResolvedValue([fh]);
    try {
      const picked = await webFsAdapter.selectFile();
      if (picked.canceled !== false) throw new Error('picker canceled');
      deleted = when === 'before';
      const hash = await computeContentHash('solo');
      await expect(
        webFsAdapter.writeDocument(picked.rootId, picked.fileRelativePath, 'updated', hash)
      ).rejects.toThrow('Document capability unavailable.');
    } finally {
      delete singleFileWindow.showOpenFilePicker;
    }
  });

  it.each([
    ['removes its empty placeholder', null, []],
    ['keeps bytes another writer put in the placeholder', 'external', ['external']],
  ] as const)('%s when recreation fails before commit', async (_label, external, expected) => {
    const root: MemDir = { name: 'p', files: [], dirs: [] };
    const base = dirHandle(root, null, {});
    const failingDir = {
      ...(base as unknown as Record<string, unknown>),
      async getFileHandle(name: string, opts?: { create?: boolean }) {
        const handle = await base.getFileHandle(name, opts);
        return {
          ...(handle as unknown as Record<string, unknown>),
          async createWritable() {
            return {
              async write() {
                const placeholder = root.files.find((entry) => entry.name === name);
                if (external !== null && placeholder) placeholder.bytes = encode(external);
                throw new Error('disk full');
              },
              async abort() {},
            };
          },
        };
      },
    } as unknown as FileSystemDirectoryHandle;
    pickerWindow.showDirectoryPicker = vi.fn().mockResolvedValue(failingDir);
    const picked = await webFsAdapter.selectDirectory();
    if (picked.canceled !== false) throw new Error('picker canceled');

    await expect(
      webFsAdapter.writeDocument(picked.rootId, asRelativePath('recreate.ts'), 'hello', null)
    ).rejects.toThrow('disk full');
    expect(root.files.map((entry) => decode(entry.bytes))).toEqual(expected);
  });

  it('hashes raw file bytes for non-UTF-8 files across selectFile and writeDocument without a false conflict', async () => {
    const latin1Bytes = new Uint8Array([0x63, 0x61, 0x66, 0xe9, 0x0a]);
    const root: MemDir = { name: 'p', files: [{ name: 'latin1.txt', bytes: latin1Bytes }], dirs: [] };
    const singleFileWindow = window as Window & {
      showOpenFilePicker?: () => Promise<FileSystemFileHandle[]>;
    };
    singleFileWindow.showOpenFilePicker = vi
      .fn()
      .mockResolvedValue([fileHandle(root.files[0]!, root, {})]);
    try {
      const picked = await webFsAdapter.selectFile();
      if (picked.canceled !== false) throw new Error('picker canceled');
      const rawHash = await computeBytesHash(latin1Bytes);
      expect(picked.diskHash).toBe(rawHash);
      expect(picked.diskHash).not.toBe(await computeContentHash(picked.content));
      expect(picked.lossyUtf8Count).toBe(1);

      const saved = await webFsAdapter.writeDocument(
        picked.rootId,
        picked.fileRelativePath,
        'café\n',
        picked.diskHash!
      );
      expect(saved).toEqual({
        status: 'saved',
        hash: await computeContentHash('café\n'),
      });

      const validBomFffd = new Uint8Array([0xef, 0xbb, 0xbf, 0xef, 0xbf, 0xbd, 0x0a]);
      root.files.push({ name: 'valid.txt', bytes: validBomFffd });
      singleFileWindow.showOpenFilePicker = vi
        .fn()
        .mockResolvedValue([fileHandle(root.files[1]!, root, {})]);
      const validPicked = await webFsAdapter.selectFile();
      if (validPicked.canceled !== false) throw new Error('picker canceled');
      expect(validPicked.content).toBe('\uFEFF\uFFFD\n');
      expect(validPicked.lossyUtf8Count).toBeUndefined();
    } finally {
      delete singleFileWindow.showOpenFilePicker;
    }
  });
});

describe('webFsAdapter.delete on single-file grants', () => {
  it('rejects removeEntry on createSingleFileProxyDir with NotSupportedError', async () => {
    const root: MemDir = { name: 'p', files: [{ name: 'solo.ts', bytes: encode('x') }], dirs: [] };
    const proxyDir = createSingleFileProxyDir(fileHandle(root.files[0]!, root, {}));

    await expect(proxyDir.removeEntry('solo.ts')).rejects.toMatchObject({
      name: 'NotSupportedError',
    });
  });

  it('returns false for webFsAdapter.delete on selectFile and saveDialog capabilities', async () => {
    const root: MemDir = {
      name: 'p',
      files: [
        { name: 'picked.ts', bytes: encode('picked') },
        { name: 'saved.ts', bytes: encode('saved') },
      ],
      dirs: [],
    };
    const singleFileWindow = window as Window & {
      showOpenFilePicker?: () => Promise<FileSystemFileHandle[]>;
      showSaveFilePicker?: () => Promise<FileSystemFileHandle>;
    };
    singleFileWindow.showOpenFilePicker = vi
      .fn()
      .mockResolvedValue([fileHandle(root.files[0]!, root, {})]);
    singleFileWindow.showSaveFilePicker = vi
      .fn()
      .mockResolvedValue(fileHandle(root.files[1]!, root, {}));
    try {
      const picked = await webFsAdapter.selectFile();
      if (picked.canceled !== false) throw new Error('picker canceled');
      await expect(webFsAdapter.delete(picked.rootId, picked.fileRelativePath)).resolves.toBe(
        false
      );

      const saved = await webFsAdapter.saveDialog('saved.ts');
      if (saved.canceled !== false) throw new Error('save dialog canceled');
      await expect(webFsAdapter.delete(saved.rootId, saved.fileRelativePath)).resolves.toBe(false);
    } finally {
      delete singleFileWindow.showOpenFilePicker;
      delete singleFileWindow.showSaveFilePicker;
    }
  });

  it('rejects webFsAdapter.rename on selectFile and saveDialog grants with NotSupportedError while keeping same-name no-op', async () => {
    const root: MemDir = {
      name: 'p',
      files: [
        { name: 'picked.ts', bytes: encode('picked') },
        { name: 'saved.ts', bytes: encode('saved') },
      ],
      dirs: [],
    };
    const singleFileWindow = window as Window & {
      showOpenFilePicker?: () => Promise<FileSystemFileHandle[]>;
      showSaveFilePicker?: () => Promise<FileSystemFileHandle>;
    };
    singleFileWindow.showOpenFilePicker = vi
      .fn()
      .mockResolvedValue([fileHandle(root.files[0]!, root, {})]);
    singleFileWindow.showSaveFilePicker = vi
      .fn()
      .mockResolvedValue(fileHandle(root.files[1]!, root, {}));
    try {
      const picked = await webFsAdapter.selectFile();
      if (picked.canceled !== false) throw new Error('picker canceled');
      await expect(
        webFsAdapter.rename(picked.rootId, picked.fileRelativePath, 'picked.ts')
      ).resolves.toBe(picked.fileRelativePath);
      await expect(
        webFsAdapter.rename(picked.rootId, picked.fileRelativePath, 'renamed.ts')
      ).rejects.toMatchObject({ name: 'NotSupportedError' });

      const saved = await webFsAdapter.saveDialog('saved.ts');
      if (saved.canceled !== false) throw new Error('save dialog canceled');
      await expect(
        webFsAdapter.rename(saved.rootId, saved.fileRelativePath, 'saved.ts')
      ).resolves.toBe(saved.fileRelativePath);
      await expect(
        webFsAdapter.rename(saved.rootId, saved.fileRelativePath, 'other.ts')
      ).rejects.toMatchObject({ name: 'NotSupportedError' });
    } finally {
      delete singleFileWindow.showOpenFilePicker;
      delete singleFileWindow.showSaveFilePicker;
    }
  });
});
