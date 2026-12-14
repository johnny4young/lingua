/**
 * Tests for web/fs-adapter.ts under the capability contract.
 *
 * The File System Access API is not available in jsdom, so we either
 * mock the relevant globals (showDirectoryPicker / showOpenFilePicker)
 * or build synthetic FileSystemDirectoryHandle objects to drive the
 * adapter through the new `{ rootId, relativePath }` contract.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { asRelativePath, asRootId, asWatchId } from '../../src/shared/fs/brandedIds';

// ---- File System Access API pickers -------------------------------------

/**
 * jsdom's Window has no File System Access pickers, and the DOM lib does not
 * declare them either. The adapter reads them through its own local view of
 * the window (src/web/fs-adapter.ts), so the tests install and remove mocks
 * through the same shape; Partial keeps `delete` legal for the missing-API
 * cases.
 */
interface FileSystemPickerWindow {
  showDirectoryPicker(opts?: { mode?: 'read' | 'readwrite' }): Promise<FileSystemDirectoryHandle>;
  showOpenFilePicker(opts?: {
    multiple?: boolean;
    excludeAcceptAllOption?: boolean;
    types?: Array<{ description?: string; accept?: Record<string, string[]> }>;
  }): Promise<FileSystemFileHandle[]>;
  showSaveFilePicker(opts?: { suggestedName?: string }): Promise<FileSystemFileHandle>;
}

const pickerWindow = window as Window & Partial<FileSystemPickerWindow>;

// ---- Synthetic FSA handle factory ---------------------------------------

interface SyntheticFile {
  name: string;
  content: string;
}

interface SyntheticDir {
  name: string;
  files?: SyntheticFile[];
  dirs?: SyntheticDir[];
}

function buildFileHandle(file: SyntheticFile): FileSystemFileHandle {
  return {
    kind: 'file',
    name: file.name,
    async getFile() {
      const blob = new Blob([file.content], { type: 'text/plain' });
      // jsdom's File constructor accepts (blobParts, name). We add a
      // `text()` polyfill in case this jsdom build lacks it.
      const f = new File([blob], file.name) as File;
      if (typeof f.text !== 'function') {
        Object.defineProperty(f, 'text', {
          value: async () => file.content,
        });
      }
      if (typeof f.arrayBuffer !== 'function') {
        Object.defineProperty(f, 'arrayBuffer', {
          value: async () => new TextEncoder().encode(file.content).buffer,
        });
      }
      return f;
    },
    async createWritable() {
      let nextContent = '';
      return {
        async write(value: unknown) {
          nextContent =
            typeof value === 'string' ? value : String(value ?? '');
        },
        async close() {
          file.content = nextContent;
        },
        async abort() { nextContent = ''; },
      };
    },
  } as unknown as FileSystemFileHandle;
}

function buildDirHandle(dir: SyntheticDir): FileSystemDirectoryHandle {
  const handle = {
    kind: 'directory' as const,
    name: dir.name,
    async getFileHandle(name: string, opts?: { create?: boolean }) {
      const files = (dir.files ??= []);
      let f = files.find((x) => x.name === name);
      if (!f && opts?.create) {
        f = { name, content: '' };
        files.push(f);
      }
      if (!f) throw new Error('NotFoundError');
      return buildFileHandle(f);
    },
    async getDirectoryHandle(name: string, opts?: { create?: boolean }) {
      const dirs = (dir.dirs ??= []);
      let d = dirs.find((x) => x.name === name);
      if (!d && opts?.create) {
        d = { name, files: [] };
        dirs.push(d);
      }
      if (!d) throw new Error('NotFoundError');
      return buildDirHandle(d);
    },
    async *entries(): AsyncGenerator<[string, FileSystemHandle]> {
      for (const f of dir.files ?? []) yield [f.name, buildFileHandle(f)];
      for (const d of dir.dirs ?? []) yield [d.name, buildDirHandle(d)];
    },
  } as unknown as FileSystemDirectoryHandle;
  return handle;
}

// ---- watch / onChanged are no-ops on the web -------------------------------

describe('webFsAdapter — watchStart / watchStop no-ops', async () => {
  const { webFsAdapter } = await import('../../src/web/fs-adapter');

  it('watchStart returns a string id', async () => {
    const id = await webFsAdapter.watchStart(asRootId('any-root'), asRelativePath(''));
    expect(typeof id).toBe('string');
  });

  it('watchStop returns true', async () => {
    const result = await webFsAdapter.watchStop(asWatchId('web-noop-watcher'));
    expect(result).toBe(true);
  });

  it('onChanged returns an unsubscribe function', () => {
    const unsub = webFsAdapter.onChanged(() => {});
    expect(typeof unsub).toBe('function');
    expect(() => unsub()).not.toThrow();
  });
});

// ---- pickers ---------------------------------------------------------------

describe('webFsAdapter — selectDirectory cancellation', async () => {
  const { webFsAdapter } = await import('../../src/web/fs-adapter');

  it('returns canceled=true when picker throws (user cancelled)', async () => {
    pickerWindow.showDirectoryPicker = vi.fn().mockRejectedValue(new Error('AbortError'));

    const result = await webFsAdapter.selectDirectory();
    expect(result).toEqual({ canceled: true });

    delete pickerWindow.showDirectoryPicker;
  });
});

describe('webFsAdapter — selectDirectory unsupported branch ', async () => {
  const fsAdapterModule = await import('../../src/web/fs-adapter');
  const pushStatusNotice = vi.fn();
  const trackEvent = vi.fn();

  const originalShowDirectoryPicker = pickerWindow.showDirectoryPicker;

  // Simulate a browser without File System Access API (Safari /
  // older Firefox).
  const removeDirectoryPicker = () => {
    delete pickerWindow.showDirectoryPicker;
  };

  beforeEach(() => {
    fsAdapterModule._resetWebFsAdapterUnsupportedStateForTests();
    pushStatusNotice.mockReset();
    trackEvent.mockReset();
    // The hooks src/web/main.tsx connects to the app shell.
    fsAdapterModule.configureWebFsAdapter({ pushStatusNotice, trackEvent });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    if (originalShowDirectoryPicker) {
      pickerWindow.showDirectoryPicker = originalShowDirectoryPicker;
    } else {
      delete pickerWindow.showDirectoryPicker;
    }
  });

  it('pushes a status notice when showDirectoryPicker is missing', async () => {
    removeDirectoryPicker();

    const result = await fsAdapterModule.webFsAdapter.selectDirectory();

    expect(result).toEqual({ canceled: true });
    expect(pushStatusNotice).toHaveBeenCalledWith({
      tone: 'warning',
      messageKey: 'fileTree.web.directoryUnsupported',
    });
  });

  it('debounces repeated unsupported notices during click bursts', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
    removeDirectoryPicker();

    await fsAdapterModule.webFsAdapter.selectDirectory();
    await fsAdapterModule.webFsAdapter.selectDirectory();

    expect(pushStatusNotice).toHaveBeenCalledTimes(1);

    vi.setSystemTime(2_600);
    await fsAdapterModule.webFsAdapter.selectDirectory();

    expect(pushStatusNotice).toHaveBeenCalledTimes(2);
  });

  it('reports the missing picker to telemetry once, with the browser bucket', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
    vi.spyOn(window.navigator, 'userAgent', 'get').mockReturnValue(
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_5) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Safari/605.1.15'
    );
    removeDirectoryPicker();

    await fsAdapterModule.webFsAdapter.selectDirectory();
    vi.setSystemTime(5_000);
    await fsAdapterModule.webFsAdapter.selectDirectory();

    // The notice repeats once the debounce window passes; telemetry does not.
    expect(pushStatusNotice).toHaveBeenCalledTimes(2);
    expect(trackEvent).toHaveBeenCalledTimes(1);
    expect(trackEvent).toHaveBeenCalledWith('runtime.fs_directory_picker_unsupported', {
      userAgentBucket: 'safari',
    });
  });

  it('keeps the canceled result when the app hooks throw', async () => {
    fsAdapterModule.configureWebFsAdapter({
      pushStatusNotice: () => {
        throw new Error('notice failed');
      },
      trackEvent: () => {
        throw new Error('telemetry failed');
      },
    });
    removeDirectoryPicker();

    await expect(fsAdapterModule.webFsAdapter.selectDirectory()).resolves.toEqual({
      canceled: true,
    });
  });

  it('drops the notice and telemetry until the app connects the adapter', async () => {
    vi.resetModules();
    const unconnected = await import('../../src/web/fs-adapter');
    const freshNotice = vi.fn();
    const freshTrackEvent = vi.fn();
    removeDirectoryPicker();

    await expect(unconnected.webFsAdapter.selectDirectory()).resolves.toEqual({
      canceled: true,
    });

    // Connecting the same instance turns the very same call into a notice and
    // an event, so the silence above was the missing connection, not a module
    // that cannot report at all.
    unconnected.configureWebFsAdapter({
      pushStatusNotice: freshNotice,
      trackEvent: freshTrackEvent,
    });
    unconnected._resetWebFsAdapterUnsupportedStateForTests();

    await unconnected.webFsAdapter.selectDirectory();

    expect(freshNotice).toHaveBeenCalledTimes(1);
    expect(freshTrackEvent).toHaveBeenCalledTimes(1);
  });
});

describe('webFsAdapter — selectFile cancellation', async () => {
  const { webFsAdapter } = await import('../../src/web/fs-adapter');

  it('returns canceled=true when picker throws (user cancelled)', async () => {
    const result = await webFsAdapter.selectFile();
    expect(result).toEqual({ canceled: true });
  });
});

describe('webFsAdapter — selectFile constraints', async () => {
  const { webFsAdapter } = await import('../../src/web/fs-adapter');
  const originalShowOpenFilePicker = pickerWindow.showOpenFilePicker;

  afterEach(() => {
    if (originalShowOpenFilePicker) {
      pickerWindow.showOpenFilePicker = originalShowOpenFilePicker;
      return;
    }
    delete pickerWindow.showOpenFilePicker;
  });

  it('mints a single-file capability and returns content atomically', async () => {
    const handle = buildFileHandle({ name: 'script.ts', content: 'const x = 1;\n' });
    const showOpenFilePicker = vi.fn().mockResolvedValue([handle]);
    pickerWindow.showOpenFilePicker =
      showOpenFilePicker as typeof pickerWindow.showOpenFilePicker;

    const result = await webFsAdapter.selectFile();

    expect(result).toMatchObject({
      canceled: false,
      rootPath: '/',
      fileRelativePath: 'script.ts',
      fileName: 'script.ts',
      content: 'const x = 1;\n',
    });
    if (result.canceled === false) {
      expect(typeof result.rootId).toBe('string');
      expect(result.rootId.length).toBeGreaterThan(0);
    }

    expect(showOpenFilePicker).toHaveBeenCalledWith(
      expect.objectContaining({
        multiple: false,
        excludeAcceptAllOption: true,
        types: [
          expect.objectContaining({
            description: 'Code and text files',
            accept: expect.objectContaining({
              'text/plain': expect.arrayContaining(['.env', '.csv', '.toml', '.ini']),
            }),
          }),
        ],
      })
    );
  });
});

describe('webFsAdapter — saveDialog single-file capability', async () => {
  const { webFsAdapter } = await import('../../src/web/fs-adapter');
  const originalShowSaveFilePicker = pickerWindow.showSaveFilePicker;

  afterEach(() => {
    if (originalShowSaveFilePicker) {
      pickerWindow.showSaveFilePicker = originalShowSaveFilePicker;
      return;
    }
    delete pickerWindow.showSaveFilePicker;
  });

  it('exposes only the chosen file inside the minted proxy root', async () => {
    const chosen = { name: 'chosen.txt', content: '' };
    pickerWindow.showSaveFilePicker = vi
      .fn()
      .mockResolvedValue(buildFileHandle(chosen)) as typeof pickerWindow.showSaveFilePicker;

    const picked = await webFsAdapter.saveDialog('chosen.txt');
    if (picked.canceled !== false) throw new Error('save canceled');

    expect(picked.rootPath).toBe('/');
    await expect(
      webFsAdapter.write(picked.rootId, asRelativePath('other.txt'), 'wrong target')
    ).resolves.toBe(false);
    await expect(
      webFsAdapter.write(picked.rootId, picked.fileRelativePath, 'ok')
    ).resolves.toBe(true);
    await expect(
      webFsAdapter.read(picked.rootId, picked.fileRelativePath)
    ).resolves.toBe('ok');
    const bytes = await webFsAdapter.readBytes(
      picked.rootId,
      picked.fileRelativePath
    );
    expect(Array.from(bytes)).toEqual([111, 107]);
  });
});

// ---- capability registry behaviour -----------------------------------------

describe('webFsAdapter — unknown rootId rejection', async () => {
  const { webFsAdapter } = await import('../../src/web/fs-adapter');

  it('throws "unknown-root" on readdir against an unknown token', async () => {
    await expect(webFsAdapter.readdir(asRootId('not-a-real-token'), asRelativePath(''))).rejects.toThrow(
      'unknown-root'
    );
  });

  it('throws on stat against an unknown token', async () => {
    await expect(
      webFsAdapter.stat(asRootId('not-a-real-token'), asRelativePath('whatever.ts'))
    ).rejects.toThrow();
  });

  it('throws on listAllFiles against an unknown token', async () => {
    await expect(
      webFsAdapter.listAllFiles(asRootId('not-a-real-token'), asRelativePath(''))
    ).rejects.toThrow('unknown-root');
  });
});

describe('webFsAdapter — selectDirectory mints + readdir round-trip', async () => {
  const { webFsAdapter } = await import('../../src/web/fs-adapter');
  const originalShowDirectoryPicker = pickerWindow.showDirectoryPicker;

  afterEach(() => {
    if (originalShowDirectoryPicker) {
      pickerWindow.showDirectoryPicker = originalShowDirectoryPicker;
      return;
    }
    delete pickerWindow.showDirectoryPicker;
  });

  it('mints a rootId the renderer can call readdir against', async () => {
    const dh = buildDirHandle({
      name: 'project',
      files: [
        { name: 'README.md', content: '# hi\n' },
        { name: 'script.ts', content: 'const x = 1;\n' },
      ],
      dirs: [{ name: 'src', files: [{ name: 'main.ts', content: 'main\n' }] }],
    });
    pickerWindow.showDirectoryPicker = vi
      .fn()
      .mockResolvedValue(dh) as typeof pickerWindow.showDirectoryPicker;

    const picked = await webFsAdapter.selectDirectory();
    expect(picked.canceled).toBe(false);
    if (picked.canceled !== false) return;

    const entries = await webFsAdapter.readdir(picked.rootId, asRelativePath(''));
    const names = entries.map((e) => e.name).sort();
    expect(names).toEqual(['README.md', 'script.ts', 'src']);
    const dirEntry = entries.find((e) => e.name === 'src');
    expect(dirEntry?.isDirectory).toBe(true);
  });
});

describe('webFsAdapter — listAllFiles walks recursively', async () => {
  const { webFsAdapter } = await import('../../src/web/fs-adapter');
  const originalShowDirectoryPicker = pickerWindow.showDirectoryPicker;

  afterEach(() => {
    if (originalShowDirectoryPicker) {
      pickerWindow.showDirectoryPicker = originalShowDirectoryPicker;
      return;
    }
    delete pickerWindow.showDirectoryPicker;
  });

  it('returns relative paths and skips hidden directories', async () => {
    const dh = buildDirHandle({
      name: 'project',
      files: [{ name: 'top.md', content: 'top\n' }],
      dirs: [
        {
          name: 'src',
          files: [{ name: 'main.ts', content: 'main\n' }],
          dirs: [{ name: 'utils', files: [{ name: 'helpers.ts', content: 'h\n' }] }],
        },
        {
          name: 'node_modules', // must be hidden
          files: [{ name: 'leak.js', content: 'leak\n' }],
        },
      ],
    });
    pickerWindow.showDirectoryPicker = vi
      .fn()
      .mockResolvedValue(dh) as typeof pickerWindow.showDirectoryPicker;

    const picked = await webFsAdapter.selectDirectory();
    if (picked.canceled !== false) throw new Error('picker canceled');

    const files = await webFsAdapter.listAllFiles(picked.rootId, asRelativePath(''));
    const paths = files.map((f) => f.relativePath).sort();
    expect(paths).toEqual(['src/main.ts', 'src/utils/helpers.ts', 'top.md']);
  });
});

describe('webFsAdapter — searchInFiles', async () => {
  const { webFsAdapter } = await import('../../src/web/fs-adapter');
  const originalShowDirectoryPicker = pickerWindow.showDirectoryPicker;

  afterEach(() => {
    if (originalShowDirectoryPicker) {
      pickerWindow.showDirectoryPicker = originalShowDirectoryPicker;
      return;
    }
    delete pickerWindow.showDirectoryPicker;
  });

  it('short-circuits empty queries without resolving the root', async () => {
    const response = await webFsAdapter.searchInFiles(asRootId('not-a-real-token'), asRelativePath(''), '');
    expect(response).toEqual({ results: [], filesCapped: false, timedOut: false });
  });

  it('finds case-insensitive matches and skips binary files', async () => {
    const dh = buildDirHandle({
      name: 'project',
      files: [
        { name: 'code.ts', content: "const TODO = 'fix';\nconsole.log(todo);\n" },
        {
          name: 'asset.bin',
          content: `${'todo'}${String.fromCharCode(0)}binary`,
        },
      ],
    });
    pickerWindow.showDirectoryPicker = vi
      .fn()
      .mockResolvedValue(dh) as typeof pickerWindow.showDirectoryPicker;

    const picked = await webFsAdapter.selectDirectory();
    if (picked.canceled !== false) throw new Error('picker canceled');

    const response = await webFsAdapter.searchInFiles(picked.rootId, asRelativePath(''), 'todo');
    expect(response.filesCapped).toBe(false);
    expect(response.timedOut).toBe(false);
    expect(response.results.map((r) => r.relativePath)).toEqual(['code.ts']);
    expect(response.results[0]!.matches).toHaveLength(2);
  });

  it('keeps whitespace queries exact and sanitizes malformed limits', async () => {
    const dh = buildDirHandle({
      name: 'project',
      files: [
        { name: 'code.ts', content: '  todo\n  todo\n' },
      ],
    });
    pickerWindow.showDirectoryPicker = vi
      .fn()
      .mockResolvedValue(dh) as typeof pickerWindow.showDirectoryPicker;

    const picked = await webFsAdapter.selectDirectory();
    if (picked.canceled !== false) throw new Error('picker canceled');

    const response = await webFsAdapter.searchInFiles(
      picked.rootId,
      asRelativePath(''),
      '  todo',
      { maxMatchesPerFile: Number.NaN }
    );
    expect(response.results[0]!.matches).toHaveLength(2);
    expect(response.results[0]!.matches[0]!.matchEnd).toBe('  todo'.length);
  });

  it('skips Git-ignored files unless the search includes them', async () => {
    const dh = buildDirHandle({
      name: 'project',
      files: [
        { name: '.gitignore', content: '*.log\n' },
        { name: 'z.ts', content: 'todo\n' },
        { name: 'debug.log', content: 'todo\n' },
      ],
    });
    pickerWindow.showDirectoryPicker = vi
      .fn()
      .mockResolvedValue(dh) as typeof pickerWindow.showDirectoryPicker;
    const picked = await webFsAdapter.selectDirectory();
    if (picked.canceled !== false) throw new Error('picker canceled');

    const paths = async (options?: FsSearchOptions) =>
      (
        await webFsAdapter.searchInFiles(picked.rootId, asRelativePath(''), 'todo', options)
      ).results.map((result) => result.relativePath);
    expect(await paths()).toEqual(['z.ts']);
    expect(await paths({ includeGitIgnored: true })).toEqual(['debug.log', 'z.ts']);
  });

  it('flags filesCapped when maxFilesScanned stops traversal early', async () => {
    const dh = buildDirHandle({
      name: 'project',
      files: [
        { name: 'a.ts', content: 'todo\n' },
        { name: 'b.ts', content: 'todo\n' },
        { name: 'c.ts', content: 'todo\n' },
      ],
    });
    pickerWindow.showDirectoryPicker = vi
      .fn()
      .mockResolvedValue(dh) as typeof pickerWindow.showDirectoryPicker;

    const picked = await webFsAdapter.selectDirectory();
    if (picked.canceled !== false) throw new Error('picker canceled');

    const response = await webFsAdapter.searchInFiles(picked.rootId, asRelativePath(''), 'todo', {
      maxFilesScanned: 2,
    });
    expect(response.filesCapped).toBe(true);
    expect(response.results).toHaveLength(2);
  });
});

describe('webFsAdapter — traversal rejection', async () => {
  const { webFsAdapter } = await import('../../src/web/fs-adapter');
  const originalShowDirectoryPicker = pickerWindow.showDirectoryPicker;

  afterEach(() => {
    if (originalShowDirectoryPicker) {
      pickerWindow.showDirectoryPicker = originalShowDirectoryPicker;
      return;
    }
    delete pickerWindow.showDirectoryPicker;
  });

  it('rejects ".." escapes against a known rootId', async () => {
    const dh = buildDirHandle({ name: 'project', files: [] });
    pickerWindow.showDirectoryPicker = vi
      .fn()
      .mockResolvedValue(dh) as typeof pickerWindow.showDirectoryPicker;

    const picked = await webFsAdapter.selectDirectory();
    if (picked.canceled !== false) throw new Error('picker canceled');

    await expect(
      webFsAdapter.readdir(picked.rootId, asRelativePath('../escape'))
    ).rejects.toThrow('unsafe-path');
  });

  it('rejects NUL byte in relativePath', async () => {
    const dh = buildDirHandle({ name: 'project', files: [] });
    pickerWindow.showDirectoryPicker = vi
      .fn()
      .mockResolvedValue(dh) as typeof pickerWindow.showDirectoryPicker;

    const picked = await webFsAdapter.selectDirectory();
    if (picked.canceled !== false) throw new Error('picker canceled');

    await expect(
      webFsAdapter.readdir(picked.rootId, asRelativePath(`evil${String.fromCharCode(0)}name`))
    ).rejects.toThrow('unsafe-path');
  });

  it('rejects Windows drive-relative paths such as C:foo', async () => {
    const dh = buildDirHandle({ name: 'project', files: [] });
    pickerWindow.showDirectoryPicker = vi
      .fn()
      .mockResolvedValue(dh) as typeof pickerWindow.showDirectoryPicker;

    const picked = await webFsAdapter.selectDirectory();
    if (picked.canceled !== false) throw new Error('picker canceled');

    await expect(webFsAdapter.readdir(picked.rootId, asRelativePath('C:foo'))).rejects.toThrow(
      'unsafe-path'
    );
  });
});

describe('webFsAdapter — rename safety', async () => {
  const { webFsAdapter } = await import('../../src/web/fs-adapter');
  const originalShowDirectoryPicker = pickerWindow.showDirectoryPicker;

  afterEach(() => {
    if (originalShowDirectoryPicker) {
      pickerWindow.showDirectoryPicker = originalShowDirectoryPicker;
      return;
    }
    delete pickerWindow.showDirectoryPicker;
  });

  it('rejects unsafe new names without deleting the original file', async () => {
    const dh = buildDirHandle({
      name: 'project',
      files: [{ name: 'old.ts', content: 'keep me' }],
    });
    pickerWindow.showDirectoryPicker = vi
      .fn()
      .mockResolvedValue(dh) as typeof pickerWindow.showDirectoryPicker;

    const picked = await webFsAdapter.selectDirectory();
    if (picked.canceled !== false) throw new Error('picker canceled');

    await expect(
      webFsAdapter.rename(picked.rootId, asRelativePath('old.ts'), '../escape.ts')
    ).rejects.toThrow('unsafe-path');
    await expect(webFsAdapter.read(picked.rootId, asRelativePath('old.ts'))).resolves.toBe(
      'keep me'
    );
  });
});

describe('webFsAdapter — reopenRoot is unsupported on the web', async () => {
  const { webFsAdapter } = await import('../../src/web/fs-adapter');

  it('returns ok=false / not-found for any path', async () => {
    const result = await webFsAdapter.reopenRoot('/anything');
    expect(result).toEqual({ ok: false, error: 'not-found' });
  });

  it('returns ok=false / not-found for file reopen attempts too', async () => {
    const result = await webFsAdapter.reopenFile('/anything.txt');
    expect(result).toEqual({ ok: false, error: 'not-found' });
  });
});

describe('webFsAdapter — revokeRoot', async () => {
  const { webFsAdapter } = await import('../../src/web/fs-adapter');
  const originalShowDirectoryPicker = pickerWindow.showDirectoryPicker;

  afterEach(() => {
    if (originalShowDirectoryPicker) {
      pickerWindow.showDirectoryPicker = originalShowDirectoryPicker;
      return;
    }
    delete pickerWindow.showDirectoryPicker;
  });

  it('drops the capability so subsequent reads fail', async () => {
    const dh = buildDirHandle({ name: 'project', files: [] });
    pickerWindow.showDirectoryPicker = vi
      .fn()
      .mockResolvedValue(dh) as typeof pickerWindow.showDirectoryPicker;

    const picked = await webFsAdapter.selectDirectory();
    if (picked.canceled !== false) throw new Error('picker canceled');

    expect(await webFsAdapter.revokeRoot(picked.rootId)).toBe(true);
    expect(await webFsAdapter.revokeRoot(picked.rootId)).toBe(false); // idempotent
    await expect(webFsAdapter.readdir(picked.rootId, asRelativePath(''))).rejects.toThrow(
      'unknown-root'
    );
  });
});

// Real Chromium FSA coverage is in notebookProjectPersistence.spec.ts; these
// tests isolate the optimistic-commit contract from browser picker UI.
describe('web document commits', () => {
  it('returns saved/conflict and never commits through a revoked root', async () => {
    const { webFsAdapter } = await import('../../src/web/fs-adapter');
    const { computeContentHash } = await import('../../src/shared/runCapsule');
    const file = { name: 'document.linguanb', content: 'before' };
    pickerWindow.showDirectoryPicker = async () => buildDirHandle({ name: 'docs', files: [file] });
    const picked = await webFsAdapter.selectDirectory();
    expect(picked.canceled).toBe(false); if (picked.canceled) return;
    const target = asRelativePath(file.name);
    const initial = await computeContentHash('before');
    expect(await webFsAdapter.writeDocument(picked.rootId, target, 'after', initial)).toEqual({ status: 'saved', hash: await computeContentHash('after') });
    expect(file.content).toBe('after');
    expect(await webFsAdapter.writeDocument(picked.rootId, target, 'stale', initial)).toEqual({ status: 'conflict', actualHash: await computeContentHash('after') });
    await webFsAdapter.revokeRoot(picked.rootId);
    await expect(webFsAdapter.writeDocument(picked.rootId, target, 'revoked', await computeContentHash('after'))).rejects.toThrow();
    expect(file.content).toBe('after');
  });
});
