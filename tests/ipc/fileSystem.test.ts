/**
 * File system IPC handlers under the capability contract.
 *
 * Every handler is exercised through a freshly minted capability for a
 * real tmpdir. We don't mock node:fs/promises because the registry's
 * `realpath`-based resolution needs real filesystem operations.
 *
 * Pickers (`fs:select-directory` / `fs:select-file` / `fs:save-dialog`)
 * stub `electron.dialog` directly so we can drive them through both
 * the canceled and confirmed branches without a real Electron host.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  chmod,
  mkdtemp,
  readdir,
  mkdir,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import { strToU8, zipSync } from 'fflate';
import {
  MAX_BUNDLE_ENTRY_BYTES,
  packBundle,
  unpackBundle,
} from '../../src/shared/projectBundle';
import { MAX_BUNDLE_FOLDER_DEPTH } from '../../src/shared/projectBundleLimits';

const {
  handlers,
  showOpenDialog,
  showSaveDialog,
  showMessageBox,
  showItemInFolder,
} = vi.hoisted(
  () => ({
    handlers: new Map<string, (...args: unknown[]) => unknown>(),
    showOpenDialog: vi.fn(),
    showSaveDialog: vi.fn(),
    showMessageBox: vi.fn(),
    showItemInFolder: vi.fn(),
  })
);

vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, handler: (...args: unknown[]) => unknown) => {
      handlers.set(channel, handler);
    },
  },
  dialog: {
    showOpenDialog,
    showSaveDialog,
    showMessageBox,
  },
  shell: {
    showItemInFolder,
  },
  BrowserWindow: { fromWebContents: vi.fn() },
  // fileSystem.ts now installs a `before-quit` listener via
  // `app.on(...)` for watcher cleanup. The handler is idempotent, so
  // a noop spy here is sufficient for this suite.
  app: { on: vi.fn() },
}));

import {
  _resetFilesystemApprovalsForTests,
  pathIntersectsApprovedScope,
  realPathInsideApprovedScope,
  registerFileSystemHandlers,
} from '../../src/main/ipc/fileSystem';
import {
  clearRegistryForTests,
  mintRootCapability,
} from '../../src/main/ipc/projectCapabilities';
import { toWatchRelativeName } from '../../src/main/ipc/fs/fsWatchers';

let tmpRoot: string;

beforeEach(async () => {
  handlers.clear();
  clearRegistryForTests();
  _resetFilesystemApprovalsForTests();
  showOpenDialog.mockReset();
  showSaveDialog.mockReset();
  showMessageBox.mockReset();
  showItemInFolder.mockReset();
  showMessageBox.mockResolvedValue({ response: 0 });
  registerFileSystemHandlers();
  tmpRoot = await mkdtemp(
    path.join(process.cwd(), '.tmp-lingua-fs-')
  );
});

afterEach(async () => {
  clearRegistryForTests();
  _resetFilesystemApprovalsForTests();
  await rm(tmpRoot, { recursive: true, force: true });
});

async function invoke(
  channel: string,
  ...args: unknown[]
): Promise<unknown> {
  const handler = handlers.get(channel);
  if (!handler) throw new Error(`No handler registered for ${channel}`);
  return handler(
    {
      sender: {
        id: 1,
        isDestroyed: () => false,
        send: vi.fn(),
        // watch-start ties watcher lifecycle to the sender via a one-time
        // 'destroyed' listener ; this suite never fires it, so a
        // no-op capture is enough.
        once: vi.fn(),
      },
    },
    ...args
  );
}

function mintFor(rootPath: string): { rootId: string; rootPath: string } {
  return mintRootCapability(rootPath);
}

async function approveRoot(rootPath: string = tmpRoot): Promise<void> {
  showOpenDialog.mockResolvedValue({
    canceled: false,
    filePaths: [rootPath],
  });
  await invoke('fs:select-directory');
  showOpenDialog.mockReset();
}

// ---------------------------------------------------------------- pickers

describe('fs:select-directory', () => {
  it('returns canceled=true when user cancels', async () => {
    showOpenDialog.mockResolvedValue({ canceled: true, filePaths: [] });
    const result = await invoke('fs:select-directory');
    expect(result).toEqual({ canceled: true });
  });

  it('mints a capability and returns rootId/rootPath when confirmed', async () => {
    showOpenDialog.mockResolvedValue({
      canceled: false,
      filePaths: [tmpRoot],
    });
    const result = (await invoke('fs:select-directory')) as {
      canceled: false;
      rootId: string;
      rootPath: string;
    };
    expect(result.canceled).toBe(false);
    expect(typeof result.rootId).toBe('string');
    expect(result.rootId.length).toBeGreaterThan(0);
    expect(result.rootPath).toBe(path.normalize(tmpRoot));
  });

  it('returns a blocked family for denylisted picks before mint', async () => {
    showOpenDialog.mockResolvedValue({
      canceled: false,
      filePaths: ['/etc'],
    });
    await expect(invoke('fs:select-directory')).resolves.toEqual({
      canceled: true,
      blockedFamily: 'system',
    });
  });
});

describe('fs:select-file', () => {
  it('limits the picker to code/text extensions', async () => {
    showOpenDialog.mockResolvedValue({ canceled: true, filePaths: [] });
    await invoke('fs:select-file');
    expect(showOpenDialog).toHaveBeenCalledWith(
      expect.objectContaining({
        properties: ['openFile'],
        filters: [
          expect.objectContaining({
            name: 'Code and text files',
            extensions: expect.arrayContaining([
              'ts',
              'py',
              'go',
              'rs',
              'lua',
              'md',
              'env',
              'csv',
              'toml',
              'ini',
            ]),
          }),
        ],
      })
    );
  });

  it('mints a single-file capability and returns content atomically', async () => {
    const filePath = path.join(tmpRoot, 'demo.ts');
    await writeFile(filePath, 'const x = 1;\n', 'utf-8');
    showOpenDialog.mockResolvedValue({
      canceled: false,
      filePaths: [filePath],
    });
    const result = (await invoke('fs:select-file')) as {
      canceled: false;
      rootId: string;
      rootPath: string;
      fileRelativePath: string;
      fileName: string;
      content: string;
    };
    expect(result.canceled).toBe(false);
    expect(result.fileRelativePath).toBe('demo.ts');
    expect(result.fileName).toBe('demo.ts');
    expect(result.content).toBe('const x = 1;\n');
    expect(result.rootPath).toBe(path.normalize(tmpRoot));
  });

  it('does not allow a picked-file capability to read siblings', async () => {
    const filePath = path.join(tmpRoot, 'demo.ts');
    await writeFile(filePath, 'const x = 1;\n', 'utf-8');
    await writeFile(path.join(tmpRoot, 'sibling.ts'), 'const y = 2;\n', 'utf-8');
    showOpenDialog.mockResolvedValue({
      canceled: false,
      filePaths: [filePath],
    });

    const result = (await invoke('fs:select-file')) as {
      canceled: false;
      rootId: string;
    };

    await expect(invoke('fs:read', result.rootId, 'sibling.ts')).rejects.toThrow(
      'unsafe-path'
    );
  });

  it.runIf(process.platform !== 'win32')(
    'rejects selected symlinks whose realpath escapes the minted parent root',
    async () => {
      const outside = await mkdtemp(
        path.join(process.cwd(), '.tmp-lingua-fs-outside-')
      );
      try {
        const target = path.join(outside, 'secret.ts');
        const link = path.join(tmpRoot, 'link.ts');
        await writeFile(target, 'secret', 'utf-8');
        await symlink(target, link);
        showOpenDialog.mockResolvedValue({
          canceled: false,
          filePaths: [link],
        });

        await expect(invoke('fs:select-file')).rejects.toThrow('escapes-root');
      } finally {
        await rm(outside, { recursive: true, force: true });
      }
    }
  );

  it('returns a blocked family for denylisted files before mint', async () => {
    showOpenDialog.mockResolvedValue({
      canceled: false,
      filePaths: ['/etc/passwd'],
    });
    await expect(invoke('fs:select-file')).resolves.toEqual({
      canceled: true,
      blockedFamily: 'system',
    });
  });
});

describe('fs:save-dialog', () => {
  it('returns canceled when user cancels', async () => {
    showSaveDialog.mockResolvedValue({ canceled: true });
    const result = await invoke('fs:save-dialog', 'untitled.js');
    expect(result).toEqual({ canceled: true });
  });

  it('mints a single-file capability and returns the relative basename', async () => {
    const target = path.join(tmpRoot, 'saved.js');
    showSaveDialog.mockResolvedValue({ canceled: false, filePath: target });
    const result = (await invoke('fs:save-dialog', 'saved.js')) as {
      canceled: false;
      rootId: string;
      rootPath: string;
      fileRelativePath: string;
    };
    expect(result.canceled).toBe(false);
    expect(result.fileRelativePath).toBe('saved.js');
    expect(result.rootPath).toBe(path.normalize(tmpRoot));
  });

  it('does not allow a save-dialog capability to write siblings', async () => {
    const target = path.join(tmpRoot, 'saved.js');
    showSaveDialog.mockResolvedValue({ canceled: false, filePath: target });
    const result = (await invoke('fs:save-dialog', 'saved.js')) as {
      canceled: false;
      rootId: string;
    };

    await expect(
      invoke('fs:write', result.rootId, 'sibling.js', 'bad')
    ).rejects.toThrow('unsafe-path');
  });

  it('returns a blocked family for denylisted save targets before mint', async () => {
    showSaveDialog.mockResolvedValue({
      canceled: false,
      filePath: '/etc/evil.js',
    });
    await expect(invoke('fs:save-dialog', 'evil.js')).resolves.toEqual({
      canceled: true,
      blockedFamily: 'system',
    });
  });
});

// ------------------------------------------------------- root mgmt

describe('fs:reopen-root', () => {
  it('mints a fresh capability for an approved existing directory', async () => {
    await approveRoot();
    const result = (await invoke('fs:reopen-root', tmpRoot)) as {
      ok: true;
      rootId: string;
      rootPath: string;
    };
    expect(result.ok).toBe(true);
    expect(typeof result.rootId).toBe('string');
    expect(result.rootPath).toBe(path.normalize(tmpRoot));
  });

  it('returns ok=false / not-approved for an arbitrary directory', async () => {
    expect(await invoke('fs:reopen-root', tmpRoot)).toEqual({
      ok: false,
      error: 'not-approved',
    });
  });

  it('returns ok=false / not-found for an approved path that disappeared', async () => {
    await approveRoot();
    await rm(tmpRoot, { recursive: true, force: true });
    expect(await invoke('fs:reopen-root', tmpRoot)).toEqual({
      ok: false,
      error: 'not-found',
    });
  });

  it('returns ok=false / blocked for a denylisted path', async () => {
    expect(await invoke('fs:reopen-root', '/etc')).toEqual({
      ok: false,
      error: 'blocked',
    });
  });

  it.runIf(process.platform !== 'win32')(
    'returns ok=false / not-approved before probing arbitrary symlink roots',
    async () => {
      const link = path.join(tmpRoot, 'etc-link');
      await symlink('/etc', link);

      expect(await invoke('fs:reopen-root', link)).toEqual({
        ok: false,
        error: 'not-approved',
      });
    }
  );

  it('returns ok=false / not-a-directory when the path is a file', async () => {
    const filePath = path.join(tmpRoot, 'file.txt');
    await writeFile(filePath, '', 'utf-8');
    expect(await invoke('fs:reopen-root', filePath)).toEqual({
      ok: false,
      error: 'not-approved',
    });
  });

  it('rejects empty and non-string input at the IPC boundary', async () => {
    await expect(invoke('fs:reopen-root', '')).rejects.toThrow(
      /Invalid IPC arguments/u
    );
    await expect(invoke('fs:reopen-root', null)).rejects.toThrow(
      /Invalid IPC arguments/u
    );
  });
});

describe('fs:reopen-file', () => {
  it('reopens an exact file approved through select-file', async () => {
    const filePath = path.join(tmpRoot, 'demo.ts');
    await writeFile(filePath, 'const x = 1;\n', 'utf-8');
    showOpenDialog.mockResolvedValue({ canceled: false, filePaths: [filePath] });
    await invoke('fs:select-file');

    const result = (await invoke('fs:reopen-file', filePath)) as {
      ok: true;
      rootId: string;
      rootPath: string;
      fileRelativePath: string;
    };
    expect(result.ok).toBe(true);
    expect(result.rootPath).toBe(path.normalize(tmpRoot));
    expect(result.fileRelativePath).toBe('demo.ts');
    expect(await invoke('fs:read', result.rootId, result.fileRelativePath)).toBe(
      'const x = 1;\n'
    );
  });

  it('reopens a file under an approved project root', async () => {
    const filePath = path.join(tmpRoot, 'src', 'main.ts');
    await mkdir(path.dirname(filePath), { recursive: true });
    await writeFile(filePath, 'export {};\n', 'utf-8');
    await approveRoot();

    const result = (await invoke('fs:reopen-file', filePath)) as {
      ok: true;
      fileRelativePath: string;
    };
    expect(result.ok).toBe(true);
    expect(result.fileRelativePath).toBe('main.ts');
  });

  it('rejects arbitrary unapproved files without revealing existence', async () => {
    const filePath = path.join(tmpRoot, 'demo.ts');
    await writeFile(filePath, 'const x = 1;\n', 'utf-8');

    expect(await invoke('fs:reopen-file', filePath)).toEqual({
      ok: false,
      error: 'not-approved',
    });
  });

  it('returns not-a-file for approved directory paths', async () => {
    await approveRoot();

    expect(await invoke('fs:reopen-file', tmpRoot)).toEqual({
      ok: false,
      error: 'not-a-file',
    });
  });
});

describe('fs:revoke-root', () => {
  it('idempotently revokes a minted capability', async () => {
    const { rootId } = mintFor(tmpRoot);
    expect(await invoke('fs:revoke-root', rootId)).toBe(true);
    expect(await invoke('fs:revoke-root', rootId)).toBe(false);
  });

  it('denies every read, write, search, watch and reveal path after revocation', async () => {
    const { rootId } = mintFor(tmpRoot);
    const filePath = path.join(tmpRoot, 'private.txt');
    await writeFile(filePath, 'keep this content\n', 'utf-8');
    expect(await invoke('fs:read', rootId, 'private.txt')).toBe('keep this content\n');

    expect(await invoke('fs:revoke-root', rootId)).toBe(true);
    for (const [channel, args] of [
      ['fs:read', [rootId, 'private.txt']],
      ['fs:readdir', [rootId, '']],
      ['fs:searchInFiles', [rootId, '', 'content']],
      ['fs:watch-start', [rootId, '']],
      ['fs:reveal-in-finder', [rootId, 'private.txt']],
      ['fs:write', [rootId, 'private.txt', 'stale write']],
    ] as const) {
      await expect(invoke(channel, ...args)).rejects.toThrow(/unknown.root/i);
    }
    expect(await readFile(filePath, 'utf-8')).toBe('keep this content\n');
    expect(showItemInFolder).not.toHaveBeenCalled();

    const reopened = mintFor(tmpRoot);
    expect(await invoke('fs:read', reopened.rootId, 'private.txt')).toBe(
      'keep this content\n'
    );
  });
});

describe('fs:reveal-in-finder', () => {
  it('resolves through the capability sandbox and reveals an existing file', async () => {
    const { rootId } = mintFor(tmpRoot);
    const filePath = path.join(tmpRoot, 'src', 'main.ts');
    await mkdir(path.dirname(filePath), { recursive: true });
    await writeFile(filePath, 'export {};\n', 'utf-8');

    await expect(invoke('fs:reveal-in-finder', rootId, 'src/main.ts')).resolves.toBe(
      true
    );
    expect(showItemInFolder).toHaveBeenCalledWith(filePath);
  });

  it('returns false for stale tree entries without showing the file manager', async () => {
    const { rootId } = mintFor(tmpRoot);

    await expect(invoke('fs:reveal-in-finder', rootId, 'missing.ts')).resolves.toBe(
      false
    );
    expect(showItemInFolder).not.toHaveBeenCalled();
  });

  it('rejects traversal before invoking the OS file manager', async () => {
    const { rootId } = mintFor(tmpRoot);

    await expect(
      invoke('fs:reveal-in-finder', rootId, '../outside.ts')
    ).rejects.toThrow();
    expect(showItemInFolder).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------- ops

describe('fs:read', () => {
  it('reads a file inside the approved root', async () => {
    const { rootId } = mintFor(tmpRoot);
    await writeFile(path.join(tmpRoot, 'a.ts'), 'hello', 'utf-8');
    const result = await invoke('fs:read', rootId, 'a.ts');
    expect(result).toBe('hello');
  });

  it('reads binary bytes without UTF-8 replacement', async () => {
    const { rootId } = mintFor(tmpRoot);
    await writeFile(
      path.join(tmpRoot, 'asset.bin'),
      new Uint8Array([0, 1, 2, 250, 255])
    );
    const result = await invoke('fs:read-bytes', rootId, 'asset.bin');
    expect(result).toBeInstanceOf(Uint8Array);
    expect(Array.from(result as Uint8Array)).toEqual([0, 1, 2, 250, 255]);
  });

  it('rejects unknown rootId', async () => {
    await expect(invoke('fs:read', 'fake-rootid', 'a.ts')).rejects.toThrow(
      'unknown-root'
    );
  });

  it('rejects ".." traversal escapes', async () => {
    const { rootId } = mintFor(tmpRoot);
    await expect(
      invoke('fs:read', rootId, '../etc/passwd')
    ).rejects.toThrow();
  });

  it('rejects cross-rootId access', async () => {
    const { rootId: rootA } = mintFor(tmpRoot);
    const otherDir = await mkdtemp(
      path.join(process.cwd(), '.tmp-lingua-fs-other-')
    );
    try {
      await writeFile(path.join(otherDir, 'a.ts'), 'x', 'utf-8');
      const { rootId: rootB } = mintFor(otherDir);
      // rootA's relative path lookup against rootB cannot reach rootA.
      await expect(invoke('fs:read', rootB, '../mismatch')).rejects.toThrow();
      // rootA only sees rootA's contents — it does not have a file
      // named after the other tmpdir's basename.
      await expect(
        invoke('fs:read', rootA, path.basename(otherDir) + '/a.ts')
      ).rejects.toThrow();
    } finally {
      await rm(otherDir, { recursive: true, force: true });
    }
  });
});

describe('fs:write', () => {
  it('writes a file inside the approved root', async () => {
    const { rootId } = mintFor(tmpRoot);
    const ok = await invoke('fs:write', rootId, 'b.ts', 'data');
    expect(ok).toBe(true);
  });

  it('rejects writing into a denylisted root', async () => {
    // Capability minted for /etc would itself be rejected by the resolver
    // because the realpath of /etc is denylisted on POSIX.
    const { rootId } = mintFor('/etc');
    await expect(invoke('fs:write', rootId, 'evil.txt', 'x')).rejects.toThrow();
  });

  it('rejects malformed and oversized content before creating a file', async () => {
    const { rootId } = mintFor(tmpRoot);

    await expect(
      invoke('fs:write', rootId, 'object.txt', { text: 'not a string' })
    ).rejects.toThrow(/Invalid IPC arguments/u);
    await expect(stat(path.join(tmpRoot, 'object.txt'))).rejects.toThrow();

    await expect(
      invoke(
        'fs:write',
        rootId,
        'oversized.txt',
        'x'.repeat(MAX_BUNDLE_ENTRY_BYTES + 1)
      )
    ).rejects.toThrow(/Invalid IPC arguments/u);
    await expect(stat(path.join(tmpRoot, 'oversized.txt'))).rejects.toThrow();
  });
});

describe('filesystem IPC runtime validation', () => {
  it('rejects malformed capability and dialog payloads before side effects', async () => {
    await expect(invoke('fs:revoke-root', ['not-a-token'])).rejects.toThrow(
      /Invalid IPC arguments/u
    );

    await expect(invoke('fs:save-dialog', ['not-a-name'])).rejects.toThrow(
      /Invalid IPC arguments/u
    );
    expect(showSaveDialog).not.toHaveBeenCalled();

    await expect(
      invoke('fs:select-directory', { injected: true })
    ).rejects.toThrow(/Invalid IPC arguments/u);
    await expect(invoke('fs:select-file', { injected: true })).rejects.toThrow(
      /Invalid IPC arguments/u
    );
    expect(showOpenDialog).not.toHaveBeenCalled();
  });

  it('rejects malformed search and replace payloads instead of coercing them', async () => {
    const { rootId } = mintFor(tmpRoot);
    const file = path.join(tmpRoot, 'sample.txt');
    await writeFile(file, 'alpha beta\n', 'utf8');

    await expect(
      invoke('fs:searchInFiles', rootId, '', null, {})
    ).rejects.toThrow(/Invalid IPC arguments/u);
    await expect(
      invoke('fs:searchInFiles', rootId, '', 'x'.repeat(65_537), {})
    ).rejects.toThrow(/Invalid IPC arguments/u);
    await expect(
      invoke('fs:replaceInFiles', rootId, '', 'alpha', 'omega', [])
    ).rejects.toThrow(/Invalid IPC arguments/u);
    await expect(
      invoke('fs:searchInFiles', rootId, '', 'alpha', new Date())
    ).rejects.toThrow(/Invalid IPC arguments/u);
    await expect(
      invoke(
        'fs:applyReplaceInFile',
        rootId,
        'sample.txt',
        'alpha',
        ['omega'],
        {}
      )
    ).rejects.toThrow(/Invalid IPC arguments/u);

    expect(await readFile(file, 'utf8')).toBe('alpha beta\n');
  });

  it('rejects malformed delete, rename, and bundle metadata before prompts or writes', async () => {
    const { rootId } = mintFor(tmpRoot);
    const source = path.join(tmpRoot, 'source.txt');
    await writeFile(source, 'keep', 'utf8');

    await expect(
      invoke('fs:delete', rootId, 'source.txt', 'directory')
    ).rejects.toThrow(/Invalid IPC arguments/u);
    expect(showMessageBox).not.toHaveBeenCalled();

    await expect(
      invoke('fs:rename', rootId, 'source.txt', ['renamed.txt'])
    ).rejects.toThrow(/Invalid IPC arguments/u);

    await expect(
      invoke('fs:exportBundle', rootId, ['not-options'])
    ).rejects.toThrow(/Invalid IPC arguments/u);
    await expect(
      invoke('fs:exportBundle', rootId, new Map())
    ).rejects.toThrow(/Invalid IPC arguments/u);
    expect(showSaveDialog).not.toHaveBeenCalled();
    expect(await readFile(source, 'utf8')).toBe('keep');
    await expect(stat(path.join(tmpRoot, 'renamed.txt'))).rejects.toThrow();
  });
});

describe('symlinked approved roots', () => {
  it.runIf(process.platform !== 'win32')(
    'returns stable relative paths that can be fed back into later IPC calls',
    async () => {
      const realParent = await mkdtemp(
        path.join(process.cwd(), '.tmp-lingua-fs-real-')
      );
      try {
        const realProject = path.join(realParent, 'project');
        await mkdir(path.join(realProject, 'src'), { recursive: true });
        await writeFile(path.join(realProject, 'src', 'main.ts'), 'ok', 'utf-8');
        const linkedRoot = path.join(tmpRoot, 'linked-root');
        await symlink(realProject, linkedRoot);

        const { rootId } = mintFor(linkedRoot);
        const entries = (await invoke('fs:readdir', rootId, '')) as FsDirEntry[];
        expect(entries).toEqual([
          expect.objectContaining({ name: 'src', relativePath: 'src' }),
        ]);

        const indexed = (await invoke('fs:listAllFiles', rootId, '')) as Array<{
          relativePath: string;
        }>;
        expect(indexed.map((entry) => entry.relativePath)).toEqual(['src/main.ts']);
        await expect(invoke('fs:read', rootId, 'src/main.ts')).resolves.toBe('ok');
      } finally {
        await rm(realParent, { recursive: true, force: true });
      }
    }
  );
});

describe('fs:rename', () => {
  it('renames within the approved root', async () => {
    const { rootId } = mintFor(tmpRoot);
    await writeFile(path.join(tmpRoot, 'old.ts'), 'data', 'utf-8');
    const newRel = await invoke('fs:rename', rootId, 'old.ts', 'new.ts');
    expect(newRel).toBe('new.ts');
  });

  it('rejects unsafe new names', async () => {
    const { rootId } = mintFor(tmpRoot);
    await writeFile(path.join(tmpRoot, 'old.ts'), 'data', 'utf-8');
    await expect(
      invoke('fs:rename', rootId, 'old.ts', '../escape')
    ).rejects.toThrow('Invalid name for rename');
    await expect(
      invoke('fs:rename', rootId, 'old.ts', 'nested/file')
    ).rejects.toThrow('Invalid name for rename');
  });
});

describe('fs:listAllFiles', () => {
  it('walks the project recursively and skips hidden entries', async () => {
    const { rootId } = mintFor(tmpRoot);
    await writeFile(path.join(tmpRoot, 'README.md'), 'r', 'utf-8');
    await mkdir(path.join(tmpRoot, 'src'));
    await writeFile(path.join(tmpRoot, 'src', 'main.ts'), 'm', 'utf-8');
    await mkdir(path.join(tmpRoot, 'src', 'utils'));
    await writeFile(
      path.join(tmpRoot, 'src', 'utils', 'helpers.ts'),
      'h',
      'utf-8'
    );
    await mkdir(path.join(tmpRoot, 'node_modules'));
    await writeFile(
      path.join(tmpRoot, 'node_modules', 'should-not-appear.ts'),
      'x',
      'utf-8'
    );

    const result = (await invoke('fs:listAllFiles', rootId, '')) as Array<{
      name: string;
      relativePath: string;
    }>;
    const sorted = result
      .map((f) => f.relativePath)
      .sort();
    expect(sorted).toEqual(['README.md', 'src/main.ts', 'src/utils/helpers.ts']);
  });

  it('keeps useful dotfiles but drops .DS_Store and .secret', async () => {
    const { rootId } = mintFor(tmpRoot);
    for (const name of ['.env', '.gitignore', '.secret', '.DS_Store']) {
      await writeFile(path.join(tmpRoot, name), 'x', 'utf-8');
    }
    const result = (await invoke('fs:listAllFiles', rootId, '')) as Array<{
      name: string;
      relativePath: string;
    }>;
    const names = result.map((f) => f.name).sort();
    expect(names).toEqual(['.env', '.gitignore']);
  });

  it('rejects an unknown rootId before walking', async () => {
    await expect(invoke('fs:listAllFiles', 'ghost', '')).rejects.toThrow(
      'unknown-root'
    );
  });
});

describe('fs:searchInFiles', () => {
  it('returns no results for an empty query without resolving the root', async () => {
    const { rootId } = mintFor(tmpRoot);
    const response = (await invoke('fs:searchInFiles', rootId, '', '')) as FsSearchResponse;
    expect(response.results).toEqual([]);
  });

  it('finds case-insensitive matches with previews', async () => {
    const { rootId } = mintFor(tmpRoot);
    await writeFile(
      path.join(tmpRoot, 'main.ts'),
      "const TODO = 'fix this later';\nconsole.log(todo);\n",
      'utf-8'
    );
    await writeFile(path.join(tmpRoot, 'README.md'), 'Nothing here.\n', 'utf-8');

    const response = (await invoke(
      'fs:searchInFiles',
      rootId,
      '',
      'todo'
    )) as FsSearchResponse;
    expect(response.results).toHaveLength(1);
    expect(response.results[0]!.relativePath).toBe('main.ts');
    expect(response.results[0]!.matches).toHaveLength(2);
  });

  it('preserves leading whitespace in the search query', async () => {
    const { rootId } = mintFor(tmpRoot);
    await writeFile(
      path.join(tmpRoot, 'main.ts'),
      'todo\n  todo\n',
      'utf-8'
    );

    const response = (await invoke(
      'fs:searchInFiles',
      rootId,
      '',
      '  todo'
    )) as FsSearchResponse;
    expect(response.results).toHaveLength(1);
    expect(response.results[0]!.matches).toHaveLength(1);
    expect(response.results[0]!.matches[0]!.column).toBe(1);
  });

  it('skips binary files via the NUL-byte heuristic', async () => {
    const { rootId } = mintFor(tmpRoot);
    const NUL = String.fromCharCode(0);
    await writeFile(
      path.join(tmpRoot, 'asset.bin'),
      `needle${NUL}${NUL}binary payload${NUL}`,
      'utf-8'
    );
    await writeFile(path.join(tmpRoot, 'code.ts'), 'const needle = 1;\n', 'utf-8');

    const response = (await invoke(
      'fs:searchInFiles',
      rootId,
      '',
      'needle'
    )) as FsSearchResponse;
    expect(response.results.map((r) => r.relativePath)).toEqual(['code.ts']);
  });

  it('caps total matches', async () => {
    const { rootId } = mintFor(tmpRoot);
    await writeFile(
      path.join(tmpRoot, 'big.ts'),
      'needle\n'.repeat(500),
      'utf-8'
    );
    const response = (await invoke('fs:searchInFiles', rootId, '', 'needle', {
      maxTotalMatches: 3,
      maxMatchesPerFile: 10,
    })) as FsSearchResponse;
    const total = response.results.reduce((sum, r) => sum + r.matches.length, 0);
    expect(total).toBeLessThanOrEqual(3);
  });

  it('rejects an unknown rootId before walking', async () => {
    await expect(
      invoke('fs:searchInFiles', 'ghost', '', 'needle')
    ).rejects.toThrow('unknown-root');
  });
});

// ----------------------------------------------- Replace
//
// `fs:replaceInFiles` (preview) and `fs:applyReplaceInFile` (atomic
// write). Same capability contract as `fs:searchInFiles`; the apply
// path also covers binary skip, too-large skip, regex backrefs, and
// atomic-via-tmpfile-rename.

import { readFile as readFileNode } from 'node:fs/promises';

describe('fs:replaceInFiles (preview)', () => {
  it('returns no results when query is empty', async () => {
    const { rootId } = mintFor(tmpRoot);
    const result = await invoke(
      'fs:replaceInFiles',
      rootId,
      '',
      '',
      'new',
      {}
    );
    expect(result).toEqual({ results: [], filesCapped: false });
  });

  it('previews literal substitution with replacedPreview per match', async () => {
    const { rootId } = mintFor(tmpRoot);
    await writeFile(
      path.join(tmpRoot, 'a.ts'),
      'const oldName = 1;\nlog(oldName);\n',
      'utf-8'
    );
    const response = (await invoke(
      'fs:replaceInFiles',
      rootId,
      '',
      'oldName',
      'newName',
      {}
    )) as {
      results: Array<{
        relativePath: string;
        matches: Array<{
          preview: string;
          replacedPreview: string;
          replacement: string;
        }>;
      }>;
    };
    expect(response.results).toHaveLength(1);
    expect(response.results[0]!.matches).toHaveLength(2);
    expect(response.results[0]!.matches[0]!.replacement).toBe('newName');
    expect(response.results[0]!.matches[0]!.replacedPreview).toContain('newName');
    expect(response.results[0]!.matches[0]!.preview).toContain('oldName');
  });

  it('honors the regex flag with backreferences', async () => {
    const { rootId } = mintFor(tmpRoot);
    await writeFile(
      path.join(tmpRoot, 'a.ts'),
      'foo(123) bar(456)\n',
      'utf-8'
    );
    const response = (await invoke(
      'fs:replaceInFiles',
      rootId,
      '',
      '(foo|bar)\\((\\d+)\\)',
      '$1=$2',
      { regex: true }
    )) as { results: Array<{ matches: Array<{ replacement: string }> }> };
    expect(response.results).toHaveLength(1);
    expect(response.results[0]!.matches.map((m) => m.replacement)).toEqual([
      'foo=123',
      'bar=456',
    ]);
  });

  it('treats dollar sequences literally when regex mode is off', async () => {
    const { rootId } = mintFor(tmpRoot);
    await writeFile(path.join(tmpRoot, 'a.ts'), 'oldName\n', 'utf-8');
    const response = (await invoke(
      'fs:replaceInFiles',
      rootId,
      '',
      'oldName',
      '$&-$1',
      {}
    )) as { results: Array<{ matches: Array<{ replacement: string; replacedPreview: string }> }> };
    expect(response.results[0]!.matches[0]!.replacement).toBe('$&-$1');
    expect(response.results[0]!.matches[0]!.replacedPreview).toContain('$&-$1');
  });

  it('rejects malformed numeric options before scanning files', async () => {
    const { rootId } = mintFor(tmpRoot);
    await writeFile(
      path.join(tmpRoot, 'a.ts'),
      'oldName\n'.repeat(20),
      'utf-8'
    );
    await expect(
      invoke('fs:replaceInFiles', rootId, '', 'oldName', 'newName', {
        maxTotalMatches: Number.NaN,
        maxMatchesPerFile: Number.POSITIVE_INFINITY,
      })
    ).rejects.toThrow(/Invalid IPC arguments/u);
  });

  it('skips binary files via the NUL probe', async () => {
    const { rootId } = mintFor(tmpRoot);
    const NUL = String.fromCharCode(0);
    await writeFile(
      path.join(tmpRoot, 'asset.bin'),
      `oldName${NUL}${NUL}\n`,
      'utf-8'
    );
    await writeFile(
      path.join(tmpRoot, 'code.ts'),
      'const oldName = 1;\n',
      'utf-8'
    );
    const response = (await invoke(
      'fs:replaceInFiles',
      rootId,
      '',
      'oldName',
      'newName',
      {}
    )) as { results: Array<{ relativePath: string }> };
    expect(response.results.map((r) => r.relativePath)).toEqual(['code.ts']);
  });

  it('returns no results for an invalid regex', async () => {
    const { rootId } = mintFor(tmpRoot);
    await writeFile(path.join(tmpRoot, 'a.ts'), 'oldName\n', 'utf-8');
    const result = await invoke(
      'fs:replaceInFiles',
      rootId,
      '',
      '(unbalanced',
      'x',
      { regex: true }
    );
    expect(result).toEqual({ results: [], filesCapped: false });
  });

  it('rejects an unknown rootId before walking', async () => {
    await expect(
      invoke('fs:replaceInFiles', 'ghost', '', 'needle', 'x', {})
    ).rejects.toThrow('unknown-root');
  });

  it('matches fs:searchInFiles gitignore filtering and deterministic path ordering', async () => {
    const { rootId } = mintFor(tmpRoot);
    await mkdir(path.join(tmpRoot, 'out'), { recursive: true });
    await mkdir(path.join(tmpRoot, 'src'), { recursive: true });
    await mkdir(path.join(tmpRoot, 'a', 'logs'), { recursive: true });
    await mkdir(path.join(tmpRoot, 'a', 'out'), { recursive: true });
    await mkdir(path.join(tmpRoot, 'b', 'out'), { recursive: true });
    await writeFile(path.join(tmpRoot, '.gitignore'), 'out/\n*.log\n/b/out/\n.env\n', 'utf-8');
    await writeFile(path.join(tmpRoot, 'a', '.gitignore'), '!keep.log\n/out\n', 'utf-8');

    const files = [
      '.env',
      'out/a.js',
      'src/app.js',
      'a/b.ts',
      'a/keep.log',
      'a/logs/drop.log',
      'a/logs/keep.log',
      'a/out/x.ts',
      'b/out/x.ts',
      'b/c.LOG',
      'Z.ts',
    ];
    for (const rel of files) {
      await writeFile(path.join(tmpRoot, rel), 'const needle = 1;\n', 'utf-8');
    }

    const searchDefault = (await invoke(
      'fs:searchInFiles',
      rootId,
      '',
      'needle',
      {}
    )) as { results: Array<{ relativePath: string }>; filesCapped?: boolean };
    const replaceDefault = (await invoke(
      'fs:replaceInFiles',
      rootId,
      '',
      'needle',
      'updated',
      {}
    )) as { results: Array<{ relativePath: string }>; filesCapped?: boolean };

    expect(replaceDefault.filesCapped).toBe(false);
    expect(replaceDefault.results.map((r) => r.relativePath)).toEqual(
      searchDefault.results.map((r) => r.relativePath)
    );
    expect(replaceDefault.results.map((r) => r.relativePath)).not.toContain('out/a.js');
    expect(replaceDefault.results.map((r) => r.relativePath)).not.toContain('.env');

    const searchIncluded = (await invoke(
      'fs:searchInFiles',
      rootId,
      '',
      'needle',
      { includeGitIgnored: true }
    )) as { results: Array<{ relativePath: string }>; filesCapped?: boolean };
    const replaceIncluded = (await invoke(
      'fs:replaceInFiles',
      rootId,
      '',
      'needle',
      'updated',
      { includeGitIgnored: true }
    )) as { results: Array<{ relativePath: string }>; filesCapped?: boolean };

    expect(replaceIncluded.filesCapped).toBe(false);
    expect(replaceIncluded.results.map((r) => r.relativePath)).toEqual(
      searchIncluded.results.map((r) => r.relativePath)
    );
    expect(replaceIncluded.results.map((r) => r.relativePath)).toContain('out/a.js');
    expect(replaceIncluded.results.map((r) => r.relativePath)).toContain('.env');
  });

  it('reports filesCapped deterministically when maxFilesScanned is reached', async () => {
    const { rootId } = mintFor(tmpRoot);
    for (const name of ['d.ts', 'b.ts', 'a.ts', 'c.ts']) {
      await writeFile(path.join(tmpRoot, name), 'const needle = 1;\n', 'utf-8');
    }

    const capped = (await invoke(
      'fs:replaceInFiles',
      rootId,
      '',
      'needle',
      'updated',
      { maxFilesScanned: 2 }
    )) as { results: Array<{ relativePath: string }>; filesCapped?: boolean };
    expect(capped.filesCapped).toBe(true);
    expect(capped.results.map((r) => r.relativePath)).toEqual(['a.ts', 'b.ts']);

    const exact = (await invoke(
      'fs:replaceInFiles',
      rootId,
      '',
      'needle',
      'updated',
      { maxFilesScanned: 4 }
    )) as { results: Array<{ relativePath: string }>; filesCapped?: boolean };
    expect(exact.filesCapped).toBe(false);
    expect(exact.results.map((r) => r.relativePath)).toEqual(['a.ts', 'b.ts', 'c.ts', 'd.ts']);
  });

  it('reports filesCapped=true even when zero scanned files matched', async () => {
    const { rootId } = mintFor(tmpRoot);
    for (const name of ['a.ts', 'b.ts', 'c.ts']) {
      await writeFile(path.join(tmpRoot, name), 'const other = 1;\n', 'utf-8');
    }
    await writeFile(path.join(tmpRoot, 'z.ts'), 'const needle = 1;\n', 'utf-8');

    const capped = (await invoke(
      'fs:replaceInFiles',
      rootId,
      '',
      'needle',
      'updated',
      { maxFilesScanned: 2 }
    )) as { results: Array<{ relativePath: string }>; filesCapped?: boolean };
    expect(capped).toEqual({ results: [], filesCapped: true });
  });

  it('honors subdirectory .gitignore and returns project-relative paths', async () => {
    const { rootId } = mintFor(tmpRoot);
    await mkdir(path.join(tmpRoot, 'sub', 'generated'), { recursive: true });
    await writeFile(path.join(tmpRoot, 'sub', '.gitignore'), 'generated/\n', 'utf-8');
    await writeFile(path.join(tmpRoot, 'sub', 'generated', 'skip.ts'), 'needle\n', 'utf-8');
    await writeFile(path.join(tmpRoot, 'sub', 'keep.ts'), 'needle\n', 'utf-8');

    const response = (await invoke(
      'fs:replaceInFiles',
      rootId,
      'sub',
      'needle',
      'updated',
      {}
    )) as { results: Array<{ relativePath: string }>; filesCapped?: boolean };
    expect(response.filesCapped).toBe(false);
    expect(response.results.map((r) => r.relativePath)).toEqual(['sub/keep.ts']);
  });
});

describe('fs:applyReplaceInFile (atomic write)', () => {
  it('rewrites a single file and returns the replaced count', async () => {
    const { rootId } = mintFor(tmpRoot);
    const filePath = path.join(tmpRoot, 'a.ts');
    await writeFile(filePath, 'const oldName = 1;\nlog(oldName);\n', 'utf-8');

    const result = (await invoke(
      'fs:applyReplaceInFile',
      rootId,
      'a.ts',
      'oldName',
      'newName',
      {}
    )) as { ok: boolean; replaced: number; reason?: string };
    expect(result).toEqual({ ok: true, replaced: 2 });
    const after = await readFileNode(filePath, 'utf-8');
    expect(after).toBe('const newName = 1;\nlog(newName);\n');
  });

  it('returns no-matches when the query is empty or absent', async () => {
    const { rootId } = mintFor(tmpRoot);
    await writeFile(
      path.join(tmpRoot, 'a.ts'),
      'const foo = 1;\n',
      'utf-8'
    );

    const empty = (await invoke(
      'fs:applyReplaceInFile',
      rootId,
      'a.ts',
      '',
      'x',
      {}
    )) as { ok: boolean; reason: string };
    expect(empty.ok).toBe(false);
    expect(empty.reason).toBe('no-matches');

    const absent = (await invoke(
      'fs:applyReplaceInFile',
      rootId,
      'a.ts',
      'oldName',
      'newName',
      {}
    )) as { ok: boolean; reason: string };
    expect(absent.ok).toBe(false);
    expect(absent.reason).toBe('no-matches');
  });

  it('applies a regex over the whole file matching preview for ^, $, newlines, and lookbehind', async () => {
    const { rootId } = mintFor(tmpRoot);
    const filePath = path.join(tmpRoot, 'a.ts');
    await writeFile(filePath, 'import a from "a";\r\nimport b from "b";\nfoo\nbar\nx=y z=y\n', 'utf-8');

    // `^` anchors every line via `m` flag in both preview and apply.
    const anchoredPreview = (await invoke('fs:replaceInFiles', rootId, '', '^import', 'export', {
      regex: true,
    })) as { results: Array<{ relativePath: string; contentHash?: string; matches: Array<{ replacement: string }> }> };
    expect(anchoredPreview.results).toHaveLength(1);
    expect(anchoredPreview.results[0]!.matches).toHaveLength(2);
    expect(anchoredPreview.results[0]!.contentHash).toMatch(/^[a-f0-9]{64}$/);
    const anchored = (await invoke('fs:applyReplaceInFile', rootId, 'a.ts', '^import', 'export', {
      regex: true,
      expectedHash: anchoredPreview.results[0]!.contentHash,
    })) as { ok: boolean; replaced: number };
    expect(anchored).toEqual({ ok: true, replaced: 2 });

    // Multiline `\n` pattern matches identically in preview and apply.
    const multilinePreview = (await invoke('fs:replaceInFiles', rootId, '', 'foo\\nbar', 'baz', {
      regex: true,
    })) as { results: Array<{ contentHash?: string; matches: Array<{ line: number; replacement: string }> }> };
    expect(multilinePreview.results).toHaveLength(1);
    expect(multilinePreview.results[0]!.matches).toEqual([
      expect.objectContaining({ line: 3, replacement: 'baz' }),
    ]);
    const multilineApply = (await invoke('fs:applyReplaceInFile', rootId, 'a.ts', 'foo\\nbar', 'baz', {
      regex: true,
      expectedHash: multilinePreview.results[0]!.contentHash,
    })) as { ok: boolean; replaced: number };
    expect(multilineApply).toEqual({ ok: true, replaced: 1 });

    // Lookbehind `(?<=x=)y` evaluates in full file context for both preview and apply.
    const lookbehindPreview = (await invoke('fs:replaceInFiles', rootId, '', '(?<=x=)y', 'Y', {
      regex: true,
    })) as { results: Array<{ contentHash?: string; matches: Array<{ replacement: string }> }> };
    expect(lookbehindPreview.results).toHaveLength(1);
    expect(lookbehindPreview.results[0]!.matches.map((m) => m.replacement)).toEqual(['Y']);
    const lookbehindApply = (await invoke('fs:applyReplaceInFile', rootId, 'a.ts', '(?<=x=)y', 'Y', {
      regex: true,
      expectedHash: lookbehindPreview.results[0]!.contentHash,
    })) as { ok: boolean; replaced: number };
    expect(lookbehindApply).toEqual({ ok: true, replaced: 1 });

    expect(await readFileNode(filePath, 'utf-8')).toBe(
      'export a from "a";\r\nexport b from "b";\nbaz\nx=Y z=y\n'
    );

    // Passing a stale expectedHash refuses to overwrite the modified file.
    const stale = (await invoke('fs:applyReplaceInFile', rootId, 'a.ts', 'export', 'import', {
      regex: true,
      expectedHash: anchoredPreview.results[0]!.contentHash,
    })) as { ok: boolean; replaced: number; reason?: string };
    expect(stale).toEqual({ ok: false, replaced: 0, reason: 'file-changed' });
  });

  it('does not split CRLF pairs on zero-length ^ or $ anchors and previews multiline spans', async () => {
    const { rootId } = mintFor(tmpRoot);
    const filePath = path.join(tmpRoot, 'crlf.txt');
    await writeFile(filePath, 'one\r\ntwo\r\n', 'utf-8');

    const anchorPreview = (await invoke('fs:replaceInFiles', rootId, '', '^', '// ', {
      regex: true,
    })) as { results: Array<{ contentHash?: string; matches: Array<{ line: number }> }> };
    // Line 1 ("one"), line 2 ("two"), and the trailing empty line after the final \r\n.
    expect(anchorPreview.results[0]!.matches.map((m) => m.line)).toEqual([1, 2, 3]);

    const anchorApply = (await invoke('fs:applyReplaceInFile', rootId, 'crlf.txt', '^', '// ', {
      regex: true,
      expectedHash: anchorPreview.results[0]!.contentHash,
    })) as { ok: boolean; replaced: number };
    expect(anchorApply).toEqual({ ok: true, replaced: 3 });
    expect(await readFileNode(filePath, 'utf-8')).toBe('// one\r\n// two\r\n// ');

    const mlPreview = (await invoke('fs:replaceInFiles', rootId, '', 'one\\r\\n// two', 'merged', {
      regex: true,
    })) as { results: Array<{ matches: Array<{ preview: string; replacedPreview: string }> }> };
    expect(mlPreview.results[0]!.matches[0]!.preview).toContain('one↵// two');
    expect(mlPreview.results[0]!.matches[0]!.replacedPreview).toBe('// merged');
  });

  it.each([
    ['cleans trailing whitespace without touching blank lines or CRLF', '\\s+$', '', 'a  \r\nb\n\nc\t\n', 'a\r\nb\n\nc\n', 2],
    ['keeps negated classes inside the line', '//[^x]*', '', 'a // b\r\nc\r\n', 'a \r\nc\r\n', 1],
    ['accepts an unescaped brace', 'foo\\(\\) {', 'bar() {', 'foo() {\n}\n', 'bar() {\n}\n', 1],
    ['accepts a needless escape', '\\"key\\"', 'id', 'x = "key"\n', 'x = id\n', 1],
    ['treats an escaped backslash before n as text', 'C:\\\\new', 'D', 'C:\\new\n', 'D\n', 1],
    ['matches an emoji whole', '^.', 'x', '😀a\n', 'xa\n', 1],
    ['removes blank lines written with CRLF', '^\\n', '', 'a\r\n\r\nb\r\n', 'a\r\nb\r\n', 1],
    ['joins lines written with CRLF', 'a\\nb', 'ab', 'a\r\nb\r\n', 'ab\r\n', 1],
    ['keeps CRLF inside captured text', '(a\\nb)', '[$1]', 'a\r\nb\nc\r\n', '[a\r\nb]\nc\r\n', 1],
    ['removes blank lines with an optional CR', '^\\r?\\n', '', 'a\r\n\r\nb\r\n', 'a\r\nb\r\n', 1],
    ['converts CRLF to LF when asked for the CR', '\\r$', '', 'a\r\nb\r\n', 'a\nb\n', 2],
  ])('regex replace %s', async (_name, pattern, replacement, before, after, count) => {
    const { rootId } = mintFor(tmpRoot);
    const filePath = path.join(tmpRoot, 'scope.txt');
    await writeFile(filePath, before, 'utf-8');
    const preview = (await invoke('fs:replaceInFiles', rootId, '', pattern, replacement, {
      regex: true,
    })) as { results: Array<{ totalMatches: number }> };
    expect(preview.results.map((entry) => entry.totalMatches)).toEqual([count]);
    expect(
      await invoke('fs:applyReplaceInFile', rootId, 'scope.txt', pattern, replacement, {
        regex: true,
      })
    ).toEqual({ ok: true, replaced: count });
    expect(await readFileNode(filePath, 'utf-8')).toBe(after);
  });

  it('keeps unicode syntax errors instead of changing what the pattern means', async () => {
    const { rootId } = mintFor(tmpRoot);
    await writeFile(path.join(tmpRoot, 'u.ts'), 'p{L} {\n', 'utf-8');
    expect(await invoke('fs:replaceInFiles', rootId, '', '\\p{L} {', 'x', { regex: true })).toEqual({
      results: [],
      filesCapped: false,
    });
    expect(
      await invoke('fs:applyReplaceInFile', rootId, 'u.ts', '\\p{L} {', 'x', { regex: true })
    ).toEqual({ ok: false, replaced: 0, reason: 'invalid-regex' });
  });

  it('returns invalid-regex on a malformed regex', async () => {
    const { rootId } = mintFor(tmpRoot);
    await writeFile(path.join(tmpRoot, 'a.ts'), 'oldName\n', 'utf-8');
    const result = (await invoke(
      'fs:applyReplaceInFile',
      rootId,
      'a.ts',
      '(unbalanced',
      'x',
      { regex: true }
    )) as { ok: boolean; reason: string };
    expect(result.ok).toBe(false);
    expect(result.reason).toBe('invalid-regex');
  });

  it('returns binary when the file has NUL bytes in the first 1 KB', async () => {
    const { rootId } = mintFor(tmpRoot);
    const NUL = String.fromCharCode(0);
    await writeFile(
      path.join(tmpRoot, 'asset.bin'),
      `${NUL}oldName${NUL}\n`,
      'utf-8'
    );
    const result = (await invoke(
      'fs:applyReplaceInFile',
      rootId,
      'asset.bin',
      'oldName',
      'newName',
      {}
    )) as { ok: boolean; reason: string };
    expect(result.ok).toBe(false);
    expect(result.reason).toBe('binary');
  });

  it('returns too-large when the file exceeds the size cap', async () => {
    const { rootId } = mintFor(tmpRoot);
    await writeFile(
      path.join(tmpRoot, 'a.ts'),
      'oldName\n'.repeat(100),
      'utf-8'
    );
    const result = (await invoke(
      'fs:applyReplaceInFile',
      rootId,
      'a.ts',
      'oldName',
      'newName',
      { maxFileSize: 10 }
    )) as { ok: boolean; reason: string };
    expect(result.ok).toBe(false);
    expect(result.reason).toBe('too-large');
  });

  it('returns read-error when the file does not exist', async () => {
    const { rootId } = mintFor(tmpRoot);
    const result = (await invoke(
      'fs:applyReplaceInFile',
      rootId,
      'missing.ts',
      'oldName',
      'newName',
      {}
    )) as { ok: boolean; reason: string };
    expect(result.ok).toBe(false);
    expect(result.reason).toBe('read-error');
  });

  it('applies regex backreferences atomically', async () => {
    const { rootId } = mintFor(tmpRoot);
    const filePath = path.join(tmpRoot, 'a.ts');
    await writeFile(filePath, 'foo(123) bar(456)\n', 'utf-8');
    const result = (await invoke(
      'fs:applyReplaceInFile',
      rootId,
      'a.ts',
      '(foo|bar)\\((\\d+)\\)',
      '$1=$2',
      { regex: true }
    )) as { ok: boolean; replaced: number };
    expect(result).toEqual({ ok: true, replaced: 2 });
    expect(await readFileNode(filePath, 'utf-8')).toBe('foo=123 bar=456\n');
  });

  it('applies literal dollar replacements without JS replacement expansion', async () => {
    const { rootId } = mintFor(tmpRoot);
    const filePath = path.join(tmpRoot, 'a.ts');
    await writeFile(filePath, 'oldName oldName\n', 'utf-8');
    const result = (await invoke(
      'fs:applyReplaceInFile',
      rootId,
      'a.ts',
      'oldName',
      '$&-$1',
      {}
    )) as { ok: boolean; replaced: number };
    expect(result).toEqual({ ok: true, replaced: 2 });
    expect(await readFileNode(filePath, 'utf-8')).toBe('$&-$1 $&-$1\n');
  });

  it('rejects an unknown rootId before reading', async () => {
    await expect(
      invoke('fs:applyReplaceInFile', 'ghost', 'a.ts', 'oldName', 'newName', {})
    ).rejects.toThrow('unknown-root');
  });

  it('cleans up the tmpfile after a successful rename', async () => {
    const { rootId } = mintFor(tmpRoot);
    await writeFile(path.join(tmpRoot, 'a.ts'), 'oldName\n', 'utf-8');
    await invoke(
      'fs:applyReplaceInFile',
      rootId,
      'a.ts',
      'oldName',
      'newName',
      {}
    );
    // Should be exactly the original file, no .tmp-* siblings left behind.
    const entries = await readdir(tmpRoot);
    expect(entries).toEqual(['a.ts']);
  });
});

describe('fs:mkdir', () => {
  it('creates a directory inside the approved root', async () => {
    const { rootId } = mintFor(tmpRoot);
    const ok = await invoke('fs:mkdir', rootId, 'newdir');
    expect(ok).toBe(true);
    const info = (await invoke('fs:stat', rootId, 'newdir')) as {
      isDirectory: boolean;
    };
    expect(info.isDirectory).toBe(true);
  });

  it('rejects unknown rootId', async () => {
    await expect(invoke('fs:mkdir', 'ghost', 'newdir')).rejects.toThrow(
      'unknown-root'
    );
  });
});

describe('fs:touch', () => {
  it('creates an empty file inside the approved root', async () => {
    const { rootId } = mintFor(tmpRoot);
    const ok = await invoke('fs:touch', rootId, 'fresh.ts');
    expect(ok).toBe(true);
    const content = await invoke('fs:read', rootId, 'fresh.ts');
    expect(content).toBe('');
  });

  it('rejects unknown rootId', async () => {
    await expect(invoke('fs:touch', 'ghost', 'fresh.ts')).rejects.toThrow(
      'unknown-root'
    );
  });
});

describe('fs:watch-start', () => {
  it('returns an opaque watchId for an approved root', async () => {
    const { rootId } = mintFor(tmpRoot);
    const id = await invoke('fs:watch-start', rootId, '');
    expect(typeof id).toBe('string');
    expect(id).not.toContain(tmpRoot);
    await invoke('fs:watch-stop', id as string);
  });

  it('rejects an unknown rootId', async () => {
    await expect(invoke('fs:watch-start', 'ghost', '')).rejects.toThrow(
      'unknown-root'
    );
  });
});

// ----------------------------------------- close + delete confirmation copy

describe('app:confirm-close', () => {
  it('localizes the app-close dialog in Spanish', async () => {
    await invoke('app:confirm-close', ['alpha.ts', 'beta.ts'], 'es');
    expect(showMessageBox).toHaveBeenCalledWith(
      expect.objectContaining({
        buttons: ['Guardar todo', 'Descartar', 'Cancelar'],
        title: 'Cambios sin guardar',
        message: 'Tienes cambios sin guardar en 2 archivos.',
        detail: 'alpha.ts, beta.ts',
      })
    );
  });
});

describe('app:confirm-close-tab', () => {
  it('localizes the dirty-tab dialog in English', async () => {
    await invoke('app:confirm-close-tab', 'draft.ts', 'en');
    expect(showMessageBox).toHaveBeenCalledWith(
      expect.objectContaining({
        buttons: ['Save', 'Discard', 'Cancel'],
        title: 'Unsaved Changes',
        message: '"draft.ts" has unsaved changes.',
        detail: 'Do you want to save before closing?',
      })
    );
  });
});

describe('fs:delete confirmation dialog', () => {
  it('localizes folder deletion copy in Spanish and aborts on cancel', async () => {
    const { rootId } = mintFor(tmpRoot);
    const folder = path.join(tmpRoot, 'demo-folder');
    await mkdir(folder);

    showMessageBox.mockResolvedValue({ response: 1 }); // user cancels
    const result = await invoke('fs:delete', rootId, 'demo-folder', true, 'es');

    expect(result).toBe(false);
    expect(showMessageBox).toHaveBeenCalledWith(
      expect.objectContaining({
        buttons: ['Eliminar', 'Cancelar'],
        title: 'Confirmar eliminación',
        message: '¿Eliminar "demo-folder"?',
        detail:
          'Esto eliminará permanentemente la carpeta y todo su contenido. Esta acción no se puede deshacer.',
      })
    );
    await expect(stat(folder)).resolves.toBeTruthy();
  });

  it('deletes a file after the native confirmation is accepted', async () => {
    const { rootId } = mintFor(tmpRoot);
    const file = path.join(tmpRoot, 'doomed.txt');
    await writeFile(file, 'bye');

    const result = await invoke('fs:delete', rootId, 'doomed.txt', false);

    expect(result).toBe(true);
    expect(showMessageBox).toHaveBeenCalledWith(
      expect.objectContaining({
        buttons: ['Delete', 'Cancel'],
        title: 'Confirm Delete',
        message: 'Delete "doomed.txt"?',
        detail: 'This action cannot be undone.',
      })
    );
    await expect(stat(file)).rejects.toThrow();
  });
});

// ----------------------------------------------- project bundles

describe('fs:exportBundle', () => {
  it('packs visible files (excluding node_modules / dist) into a saved zip', async () => {
    await writeFile(path.join(tmpRoot, 'index.js'), 'console.log(1)');
    await mkdir(path.join(tmpRoot, 'src'));
    await writeFile(path.join(tmpRoot, 'src', 'lib.ts'), 'export const x = 1;');
    await mkdir(path.join(tmpRoot, 'assets'));
    await writeFile(
      path.join(tmpRoot, 'assets', 'pixel.bin'),
      new Uint8Array([0, 1, 2, 250, 255])
    );
    // Excluded dir — must NOT appear in the bundle (via shouldHide).
    await mkdir(path.join(tmpRoot, 'node_modules', 'dep'), { recursive: true });
    await writeFile(
      path.join(tmpRoot, 'node_modules', 'dep', 'index.js'),
      'module.exports = {}'
    );
    const { rootId } = mintFor(tmpRoot);
    const outPath = path.join(tmpRoot, '..', `bundle-${path.basename(tmpRoot)}.zip`);
    showSaveDialog.mockResolvedValue({ canceled: false, filePath: outPath });

    const result = (await invoke('fs:exportBundle', rootId, {
      entryFile: 'index.js',
      languageHint: 'javascript',
    })) as { ok: true; fileCount: number; byteLength: number };

    expect(result.ok).toBe(true);
    expect(result.fileCount).toBe(3);

    const written = await readFile(outPath);
    const unpacked = unpackBundle(new Uint8Array(written));
    expect(unpacked.ok).toBe(true);
    if (unpacked.ok) {
      expect(unpacked.files.map((f) => f.path).sort()).toEqual([
        'assets/pixel.bin',
        'index.js',
        'src/lib.ts',
      ]);
      expect(
        Array.from(
          unpacked.files.find((file) => file.path === 'assets/pixel.bin')!.bytes
        )
      ).toEqual([0, 1, 2, 250, 255]);
      expect(unpacked.manifest?.entryFile).toBe('index.js');
    }
    await rm(outPath, { force: true });
  });

  it('returns canceled when the save dialog is dismissed', async () => {
    await writeFile(path.join(tmpRoot, 'a.js'), '1');
    const { rootId } = mintFor(tmpRoot);
    showSaveDialog.mockResolvedValue({ canceled: true });
    expect(await invoke('fs:exportBundle', rootId)).toEqual({ canceled: true });
  });

  it('reports empty for a project with no visible files', async () => {
    const { rootId } = mintFor(tmpRoot);
    expect(await invoke('fs:exportBundle', rootId)).toEqual({
      ok: false,
      reason: 'empty',
    });
  });

  it('fails closed instead of silently omitting an oversized file', async () => {
    await writeFile(
      path.join(tmpRoot, 'large.bin'),
      new Uint8Array(MAX_BUNDLE_ENTRY_BYTES + 1)
    );
    const { rootId } = mintFor(tmpRoot);

    expect(await invoke('fs:exportBundle', rootId)).toEqual({
      ok: false,
      reason: 'entry-too-large',
    });
    expect(showSaveDialog).not.toHaveBeenCalled();
  });

  it('refuses to export a project with folders that are too deep to import', async () => {
    const folder = path.join(tmpRoot, ...Array(MAX_BUNDLE_FOLDER_DEPTH + 1).fill('a'));
    await mkdir(folder, { recursive: true });
    await writeFile(path.join(folder, 'f.txt'), 'x');
    const { rootId } = mintFor(tmpRoot);

    expect(await invoke('fs:exportBundle', rootId)).toEqual({ ok: false, reason: 'too-large' });
    expect(showSaveDialog).not.toHaveBeenCalled();
  });

  it('fails closed instead of omitting a project file at the reserved path', async () => {
    const { rootId } = mintFor(tmpRoot);
    for (const name of ['lingua-bundle.json', 'Lingua-Bundle.json']) {
      await writeFile(path.join(tmpRoot, name), '{"project":true}');
      expect(await invoke('fs:exportBundle', rootId)).toEqual({
        ok: false,
        reason: 'reserved-name',
      });
      await rm(path.join(tmpRoot, name));
    }
    expect(showSaveDialog).not.toHaveBeenCalled();
  });
});

describe('fs:importBundle', () => {
  it.each(['.git/config', 'nested/.GIT/config', '.git/', 'git~1/config'])(
    'rejects repository metadata %s before choosing or writing a destination',
    async (entry) => {
      const bytes = zipSync({ 'safe.js': strToU8('42'), [entry]: strToU8('metadata') });
      expect(await invoke('fs:importBundle', bytes)).toEqual({ ok: false, reason: 'path-traversal' });
      expect(showOpenDialog).not.toHaveBeenCalled();
    }
  );

  it('extracts a bundle into a chosen empty dir and approves the root', async () => {
    const zip = packBundle(
      [
        { path: 'index.js', bytes: strToU8('console.log(1)') },
        { path: 'src/lib.ts', bytes: strToU8('export const x = 1;') },
      ],
      { createdAt: '2026-05-30T00:00:00.000Z', entryFile: 'index.js' }
    );
    const target = path.join(tmpRoot, 'imported');
    await mkdir(target);
    showOpenDialog.mockResolvedValue({ canceled: false, filePaths: [target] });

    const result = (await invoke('fs:importBundle', zip)) as {
      ok: true;
      rootPath: string;
      fileCount: number;
      entryFile?: string;
    };
    expect(result.ok).toBe(true);
    expect(result.fileCount).toBe(2);
    expect(result.entryFile).toBe('index.js');
    expect(await readFile(path.join(target, 'index.js'), 'utf-8')).toBe(
      'console.log(1)'
    );
    expect(await readFile(path.join(target, 'src', 'lib.ts'), 'utf-8')).toBe(
      'export const x = 1;'
    );

    // rememberApprovedRoot ran, so reopen-root now succeeds for the target.
    const reopened = (await invoke('fs:reopen-root', target)) as {
      ok: boolean;
    };
    expect(reopened.ok).toBe(true);
  });

  it('never writes a traversal entry outside the chosen dir (zip-slip)', async () => {
    // unpackBundle drops `../escape` as a reject; nothing escapes the dir.
    const hostile = zipSync({
      'ok.js': strToU8('1'),
      '../escape.js': strToU8('pwned'),
    });
    const target = path.join(tmpRoot, 'slip-target');
    await mkdir(target);
    showOpenDialog.mockResolvedValue({ canceled: false, filePaths: [target] });

    const result = (await invoke('fs:importBundle', hostile)) as {
      ok: true;
      fileCount: number;
    };
    expect(result.ok).toBe(true);
    expect(result.fileCount).toBe(1);
    // The escape target must not exist as a sibling of the chosen dir.
    await expect(
      readFile(path.join(tmpRoot, 'escape.js'), 'utf-8')
    ).rejects.toThrow();
  });

  it('skips the names that Windows refuses only when it runs there', async () => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    const { result, found } = await importNextToMetadata(['aux.ts', 'ok.js']);
    // The real Windows run gives the result that the other platforms simulate.
    const expected = platform.value === 'win32' ? ['.DS_Store', 'ok.js'] : ['.DS_Store', 'aux.ts', 'ok.js'];
    expect(result).toMatchObject({ ok: true });
    expect(found).toEqual(expected);

    Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
    try {
      const names = ['aux.ts', 'sub/nul.txt', 'COM\u00b9', 'notes.', 'ok.js'];
      const onWindows = await importNextToMetadata(names);
      expect(onWindows.result).toMatchObject({ ok: true, fileCount: 1 });
      expect(onWindows.found).toEqual(['.DS_Store', 'ok.js']);
    } finally {
      Object.defineProperty(process, 'platform', platform);
    }
  });

  /** Imports into a new folder that already has a `.DS_Store`. */
  async function importNextToMetadata(names: string[]): Promise<{
    result: unknown;
    found: string[];
  }> {
    const target = await mkdtemp(path.join(tmpRoot, 'import-'));
    await writeFile(path.join(target, '.DS_Store'), 'mine');
    showOpenDialog.mockResolvedValue({ canceled: false, filePaths: [target] });
    const zip = zipSync(Object.fromEntries(names.map(name => [name, strToU8(name)])));
    const result = await invoke('fs:importBundle', zip);
    expect(await readFile(path.join(target, '.DS_Store'), 'utf-8')).toBe('mine');
    const found = await readdir(target, { recursive: true });
    return {
      result,
      found: found.map(name => name.replaceAll(path.sep, '/')).sort(),
    };
  }

  it('removes only what it created when a file cannot be written', async () => {
    const names = ['src/lib/a.txt', 'b.txt', 'x'.repeat(300)];
    expect(await importNextToMetadata(names)).toEqual({
      result: { ok: false, reason: 'write-failed' },
      found: ['.DS_Store'],
    });
  });

  it('keeps the metadata files that the folder already has', async () => {
    const { result, found } = await importNextToMetadata(['.DS_Store', '..notes.txt']);
    expect(result).toMatchObject({ ok: true, fileCount: 1 });
    expect(found).toEqual(['..notes.txt', '.DS_Store']);
  });

  // Which names are the same depends on the volume, so both results are valid;
  // losing one of the files is not.
  it.each([
    [['stra\u00dfe.txt', 'strasse.txt']],
    [['\ufb01le.txt', 'file.txt']],
    [['LICENSE', 'license/index.ts']],
    [['license/index.ts', 'LICENSE']],
  ])('never replaces a file with another from the same bundle: %j', async names => {
    const { result, found } = await importNextToMetadata(names);
    if ((result as { ok: boolean }).ok) {
      expect(found).toEqual(expect.arrayContaining(names));
    } else {
      expect(result).toEqual({ ok: false, reason: 'write-failed' });
      expect(found).toEqual(['.DS_Store']);
    }
  });

  it('refuses to import into a non-empty directory', async () => {
    const zip = packBundle([{ path: 'a.js', bytes: strToU8('1') }], {
      createdAt: '2026-05-30T00:00:00.000Z',
    });
    const target = path.join(tmpRoot, 'occupied');
    await mkdir(target);
    await writeFile(path.join(target, 'existing.txt'), 'keep me');
    showOpenDialog.mockResolvedValue({ canceled: false, filePaths: [target] });

    expect(await invoke('fs:importBundle', zip)).toEqual({
      ok: false,
      reason: 'non-empty-dir',
    });
  });

  it('rejects a malformed (non-zip) payload before prompting for a folder', async () => {
    const result = await invoke('fs:importBundle', strToU8('not a zip'));
    expect(result).toEqual({ ok: false, reason: 'malformed-zip' });
    expect(showOpenDialog).not.toHaveBeenCalled();
  });

  it('rejects a non-binary payload before prompting for a folder', async () => {
    await expect(
      invoke('fs:importBundle', { bytes: 'not-a-typed-array' })
    ).rejects.toThrow(/Invalid IPC arguments/u);
    expect(showOpenDialog).not.toHaveBeenCalled();
  });

  it('returns canceled when the folder picker is dismissed', async () => {
    const zip = packBundle([{ path: 'a.js', bytes: strToU8('1') }], {
      createdAt: '2026-05-30T00:00:00.000Z',
    });
    showOpenDialog.mockResolvedValue({ canceled: true, filePaths: [] });
    expect(await invoke('fs:importBundle', zip)).toEqual({ canceled: true });
  });
});

// The approved-scope intersection that gates the git
// read-only IPC layer (src/main/ipc/git.ts). Exercised against the REAL
// approvals registry via the same picker flow production uses.
describe('realPathInsideApprovedScope', () => {
  it('accepts the root and its folders but not a link that leaves the root', async () => {
    const project = path.join(tmpRoot, 'monorepo', 'packages', 'app');
    const sibling = path.join(tmpRoot, 'monorepo', 'packages', 'other');
    await mkdir(path.join(project, 'src'), { recursive: true });
    await mkdir(sibling, { recursive: true });
    await symlink(sibling, path.join(project, 'link'), 'dir');
    await approveRoot(project);

    expect(await realPathInsideApprovedScope(project)).toBe(true);
    expect(await realPathInsideApprovedScope(path.join(project, 'src'))).toBe(true);
    expect(await realPathInsideApprovedScope(path.join(project, 'link'))).toBe(false);
    expect(await realPathInsideApprovedScope(sibling)).toBe(false);
  });
});

describe('pathIntersectsApprovedScope', () => {
  it('matches the approved root itself, its children, and its ancestors', async () => {
    const project = path.join(tmpRoot, 'monorepo', 'packages', 'app');
    await mkdir(project, { recursive: true });
    await approveRoot(project);

    // Exact root.
    expect(await pathIntersectsApprovedScope(project)).toBe(true);
    // Inside the root.
    expect(
      await pathIntersectsApprovedScope(path.join(project, 'src', 'main.ts'))
    ).toBe(true);
    // Ancestor of the root — the monorepo repoRoot case.
    expect(
      await pathIntersectsApprovedScope(path.join(tmpRoot, 'monorepo'))
    ).toBe(true);
  });

  it('rejects siblings, false prefixes, and unrelated paths', async () => {
    const project = path.join(tmpRoot, 'proj');
    await mkdir(project, { recursive: true });
    await approveRoot(project);

    // Sibling directory.
    expect(
      await pathIntersectsApprovedScope(path.join(tmpRoot, 'other'))
    ).toBe(false);
    // False prefix: projextra starts with proj but is not inside it.
    expect(
      await pathIntersectsApprovedScope(path.join(tmpRoot, 'projextra'))
    ).toBe(false);
    // Entirely unrelated repo elsewhere on disk.
    expect(await pathIntersectsApprovedScope('/somewhere/else/repo')).toBe(
      false
    );
  });

  it('rejects everything when nothing has been approved', async () => {
    expect(await pathIntersectsApprovedScope(tmpRoot)).toBe(false);
  });
});

describe('optimistic document commits', () => {
  const hash = async (content: string) => (await import('../../src/shared/runCapsule')).computeContentHash(content);
  it('writes a real document through its capability and refuses stale hashes', async () => {
    const { rootId } = mintFor(tmpRoot);
    expect(await invoke('fs:write-document', rootId, 'notebook.linguanb', 'initial', null)).toEqual({ status: 'saved', hash: await hash('initial') });
    await writeFile(path.join(tmpRoot, 'notebook.linguanb'), 'external');
    expect(await invoke('fs:write-document', rootId, 'notebook.linguanb', 'unsaved', await hash('initial'))).toEqual({ status: 'conflict', actualHash: await hash('external') });
    expect(await readFile(path.join(tmpRoot, 'notebook.linguanb'), 'utf8')).toBe('external');
  });
  it('serializes same-file concurrent commits and leaves no temporary file', async () => {
    const { rootId } = mintFor(tmpRoot);
    await writeFile(path.join(tmpRoot, 'notebook.linguanb'), 'before');
    const before = await hash('before');
    const commits = await Promise.all(['first', 'second'].map(content => invoke('fs:write-document', rootId, 'notebook.linguanb', content, before)));
    // Capability resolution precedes the file-keyed lock and may complete
    // out of IPC arrival order. The commit invariant is one winner, not FIFO.
    const winner = commits.findIndex(result => (result as { status: string }).status === 'saved');
    expect(winner === 0 || winner === 1).toBe(true);
    const winningContent = ['first', 'second'][winner]!;
    const winningHash = await hash(winningContent);
    expect(commits).toEqual(winner === 0
      ? [{ status: 'saved', hash: winningHash }, { status: 'conflict', actualHash: winningHash }]
      : [{ status: 'conflict', actualHash: winningHash }, { status: 'saved', hash: winningHash }]);
    expect(await readFile(path.join(tmpRoot, 'notebook.linguanb'), 'utf8')).toBe(winningContent);
    const entries = await import('node:fs/promises').then(fs => fs.readdir(tmpRoot));
    expect(entries.filter(name => name.startsWith('.lingua-document-'))).toEqual([]);
  });
  it('rejects malformed hashes, oversized documents, traversal and revoked roots', async () => {
    const { rootId } = mintFor(tmpRoot);
    await expect(invoke('fs:write-document', rootId, 'never.linguanb', '{}', 'not-a-hash')).rejects.toThrow(/Invalid IPC arguments/);
    await expect(invoke('fs:write-document', rootId, 'never.linguanb', 'x'.repeat(MAX_BUNDLE_ENTRY_BYTES + 1), null)).rejects.toThrow(/Invalid IPC arguments/);
    await expect(invoke('fs:write-document', rootId, '../outside.linguanb', '{}', null)).rejects.toThrow();
    await invoke('fs:revoke-root', rootId);
    await expect(invoke('fs:write-document', rootId, 'never.linguanb', '{}', null)).rejects.toThrow();
  });
});

describe('filesystem mutations never clobber existing entries', () => {
  it('fs:touch reports an existing file instead of truncating it', async () => {
    const { rootId } = mintFor(tmpRoot);
    await writeFile(path.join(tmpRoot, 'index.ts'), 'important code', 'utf-8');
    expect(await invoke('fs:touch', rootId, 'index.ts')).toBe(false);
    expect(await readFile(path.join(tmpRoot, 'index.ts'), 'utf-8')).toBe('important code');
    expect(await invoke('fs:touch', rootId, 'fresh.ts')).toBe(true);
  });

  it('fs:rename refuses to overwrite an existing sibling', async () => {
    const { rootId } = mintFor(tmpRoot);
    await writeFile(path.join(tmpRoot, 'a.ts'), 'A', 'utf-8');
    await writeFile(path.join(tmpRoot, 'b.ts'), 'B', 'utf-8');
    await expect(invoke('fs:rename', rootId, 'a.ts', 'b.ts')).rejects.toThrow('already exists');
    expect(await readFile(path.join(tmpRoot, 'a.ts'), 'utf-8')).toBe('A');
    expect(await readFile(path.join(tmpRoot, 'b.ts'), 'utf-8')).toBe('B');
  });

  it('fs:rename still allows a case-only rename', async () => {
    const { rootId } = mintFor(tmpRoot);
    await writeFile(path.join(tmpRoot, 'readme.md'), 'docs', 'utf-8');
    expect(await invoke('fs:rename', rootId, 'readme.md', 'README.md')).toBe('README.md');
    const entries = (await invoke('fs:readdir', rootId, '')) as Array<{ name: string }>;
    expect(entries.map((entry) => entry.name)).toEqual(['README.md']);
    expect(await readFile(path.join(tmpRoot, 'README.md'), 'utf-8')).toBe('docs');
  });
});

describe.skipIf(process.platform === 'win32')('fs:reopen-file symlink containment', () => {
  it('refuses a file reached through a symlinked directory that leaves the project', async () => {
    const project = path.join(tmpRoot, 'project');
    const outside = path.join(tmpRoot, 'outside');
    await mkdir(project);
    await mkdir(outside);
    await writeFile(path.join(outside, 'secret.txt'), 'TOP SECRET', 'utf-8');
    await writeFile(path.join(project, 'inside.ts'), 'ok', 'utf-8');
    await symlink(outside, path.join(project, 'docs'));
    await approveRoot(project);

    expect(await invoke('fs:reopen-file', path.join(project, 'docs', 'secret.txt'))).toEqual({
      ok: false,
      error: 'not-approved',
    });
    expect(await invoke('fs:reopen-file', path.join(project, 'inside.ts'))).toMatchObject({
      ok: true,
    });
  });
});

describe('regex replace runs off the main thread', () => {
  const pathological = '(a+)+$';
  const victim = `${'a'.repeat(40)}b\n`;

  it('fails a catastrophic preview with regexTimedOut instead of blocking', async () => {
    const { rootId } = mintFor(tmpRoot);
    await writeFile(path.join(tmpRoot, 'slow.txt'), victim, 'utf-8');
    const started = Date.now();
    const response = (await invoke('fs:replaceInFiles', rootId, '', pathological, 'x', {
      regex: true,
    })) as { results: Array<{ relativePath: string; matches: unknown[]; regexTimedOut?: boolean }> };
    expect(Date.now() - started).toBeLessThan(3_000);
    expect(response.results).toEqual([{ relativePath: 'slow.txt', matches: [], regexTimedOut: true }]);
  });

  it('keeps scanning past a timed-out file', async () => {
    const { rootId } = mintFor(tmpRoot);
    await writeFile(path.join(tmpRoot, 'a-slow.txt'), victim, 'utf-8');
    await writeFile(path.join(tmpRoot, 'b-fast.txt'), 'aa\n', 'utf-8');
    const response = (await invoke('fs:replaceInFiles', rootId, '', pathological, 'x', {
      regex: true,
    })) as { results: Array<{ relativePath: string; matches: unknown[]; regexTimedOut?: boolean }> };
    expect(response.results).toEqual(
      expect.arrayContaining([
        { relativePath: 'a-slow.txt', matches: [], regexTimedOut: true },
        expect.objectContaining({ relativePath: 'b-fast.txt', matches: [expect.anything()] }),
      ])
    );
  });

  it('stops the scan after three timed-out files', async () => {
    const { rootId } = mintFor(tmpRoot);
    for (const name of ['s1.txt', 's2.txt', 's3.txt', 's4.txt']) {
      await writeFile(path.join(tmpRoot, name), victim, 'utf-8');
    }
    const response = (await invoke('fs:replaceInFiles', rootId, '', pathological, 'x', {
      regex: true,
    })) as { results: Array<{ regexTimedOut?: boolean }> };
    expect(response.results).toHaveLength(3);
    expect(response.results.every(entry => entry.regexTimedOut)).toBe(true);
  });

  it('keeps the event loop responsive while the worker is busy', async () => {
    const { rootId } = mintFor(tmpRoot);
    await writeFile(path.join(tmpRoot, 'slow.txt'), victim, 'utf-8');
    let ticks = 0;
    const interval = setInterval(() => {
      ticks += 1;
    }, 10);
    try {
      await invoke('fs:replaceInFiles', rootId, '', pathological, 'x', { regex: true });
    } finally {
      clearInterval(interval);
    }
    expect(ticks).toBeGreaterThan(5);
  });

  it('returns regex-timeout from a catastrophic apply and leaves the file alone', async () => {
    const { rootId } = mintFor(tmpRoot);
    const filePath = path.join(tmpRoot, 'slow.txt');
    await writeFile(filePath, victim, 'utf-8');
    expect(
      await invoke('fs:applyReplaceInFile', rootId, 'slow.txt', pathological, 'x', { regex: true })
    ).toEqual({ ok: false, replaced: 0, reason: 'regex-timeout' });
    expect(await readFile(filePath, 'utf-8')).toBe(victim);
  });

  it.skipIf(process.platform === 'win32')('preserves the file mode across an applied replace', async () => {
    const { rootId } = mintFor(tmpRoot);
    const filePath = path.join(tmpRoot, 'run.sh');
    await writeFile(filePath, '#!/bin/sh\necho old\n', 'utf-8');
    await chmod(filePath, 0o755);
    expect(await invoke('fs:applyReplaceInFile', rootId, 'run.sh', 'old', 'new')).toEqual({
      ok: true,
      replaced: 1,
    });
    expect((await stat(filePath)).mode & 0o777).toBe(0o755);
    expect(await readFile(filePath, 'utf-8')).toBe('#!/bin/sh\necho new\n');
  });
});

describe('watcher event paths', () => {
  it('normalizes native Windows separators to forward slashes', () => {
    expect(toWatchRelativeName('src\\nested\\a.ts', '\\')).toBe('src/nested/a.ts');
    // A POSIX filename may legally contain a backslash.
    expect(toWatchRelativeName('odd\\name.ts', '/')).toBe('odd\\name.ts');
  });
});
