/** Core picker, capability, dialog, and file-operation IPC handlers. */

import { createHash } from 'node:crypto';
import { BrowserWindow, dialog, shell } from 'electron';
import {
  lstat,
  mkdir as mkdirFs,
  readFile,
  readdir,
  rename as renameFs,
  rm,
  stat as statAsync,
  unlink,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import { OPEN_FILE_FILTERS } from '../../../shared/filePickerTypes';
import { asRelativePath } from '../../../shared/fs/brandedIds';
import { loadDialogTranslator } from '../../dialogTranslator';
import { disposeProjectTerminalSessionsForRoot } from '../../projectTerminal';
import { disposeLocalMcpServerForRootIfLoaded } from '../localMcp';
import { stopWatchersForRoot } from './fsWatchers';
import { blockedPathFamily, isPathBlocked, isSafeEntryName } from '../permissions';
import {
  mintFileCapability,
  mintRootCapability,
  resolveCapabilityPath,
  revokeRoot,
  type RootId,
} from '../projectCapabilities';
import { validatedHandle } from '../typedHandle';
import {
  approvedFileRealParent,
  approvedRootRealPath,
  rememberApprovedFile,
  rememberApprovedRoot,
} from './fsApprovals';
import { registerBundleHandlers } from './fsBundle';
import { fsArgs } from './fsArgs';
import { writeAtomicDocument } from './documentWrite';
import { registerSearchReplaceHandlers } from './fsSearchReplace';
import {
  CapabilityError,
  dirnameRelative,
  joinRelative,
  resolveOrThrow,
  shouldHide,
} from './fsShared';

/**
 * True when `target` exists and is not the same inode as `source`. A
 * case-only rename on a case-insensitive volume resolves both to one entry.
 */
async function isDifferentEntry(source: string, target: string): Promise<boolean> {
  let targetInfo;
  try {
    targetInfo = await lstat(target, { bigint: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
  const sourceInfo = await lstat(source, { bigint: true });
  return sourceInfo.ino !== targetInfo.ino || sourceInfo.dev !== targetInfo.dev;
}

export function registerFileOperationHandlers(): void {
  const assertSafeEntryName = (name: string, operation: string) => {
    if (!isSafeEntryName(name)) {
      throw new Error(`Invalid ${operation}: "${name}"`);
    }
  };

  // ---------------------------------------------------------------- pickers

  validatedHandle('fs:select-directory', (args) => fsArgs.noArgs('fs:select-directory', args), async () => {
    const result = await dialog.showOpenDialog({
      properties: ['openDirectory', 'createDirectory'],
    });
    if (result.canceled || result.filePaths.length === 0) {
      return { canceled: true } as const;
    }
    const chosen = result.filePaths[0]!;
    const blockedFamily = blockedPathFamily(chosen);
    if (blockedFamily) {
      return { canceled: true, blockedFamily } as const;
    }
    const { rootId, rootPath } = mintRootCapability(chosen);
    await rememberApprovedRoot(chosen);
    return { canceled: false, rootId, rootPath } as const;
  });

  validatedHandle('fs:select-file', (args) => fsArgs.noArgs('fs:select-file', args), async () => {
    const result = await dialog.showOpenDialog({
      properties: ['openFile'],
      filters: OPEN_FILE_FILTERS.map((filter) => ({
        name: filter.name,
        extensions: [...filter.extensions],
      })),
    });
    if (result.canceled || result.filePaths.length === 0) {
      return { canceled: true } as const;
    }
    const chosen = result.filePaths[0]!;
    const blockedFamily = blockedPathFamily(chosen);
    if (blockedFamily) {
      return { canceled: true, blockedFamily } as const;
    }
    const { rootId, rootPath, fileRelativePath } = mintFileCapability(chosen);
    // Atomic read while we hold the freshly minted capability so the
    // renderer never has to make a second IPC call against an absolute
    // path it does not own.
    const resolution = await resolveCapabilityPath(rootId, fileRelativePath, 'read');
    if (!resolution.ok) {
      revokeRoot(rootId);
      throw new CapabilityError(resolution.error);
    }
    let rawBytes: Buffer;
    try {
      rawBytes = await readFile(resolution.absolutePath);
    } catch (error) {
      revokeRoot(rootId);
      throw error;
    }
    await rememberApprovedFile(chosen);
    return {
      canceled: false,
      rootId,
      rootPath,
      fileRelativePath,
      content: rawBytes.toString('utf-8'),
      diskHash: createHash('sha256').update(rawBytes).digest('hex'),
      fileName: fileRelativePath,
    } as const;
  });

  validatedHandle(
    'fs:save-dialog',
    fsArgs.saveDialog,
    async (_event, defaultName: string, defaultDir?: string) => {
      const safeName = path.basename(defaultName);
      const safeDir =
        defaultDir && !isPathBlocked(defaultDir, 'write') ? defaultDir : undefined;
      const result = await dialog.showSaveDialog({
        defaultPath: safeDir ? path.join(safeDir, safeName) : safeName,
      });
      if (result.canceled || !result.filePath) {
        return { canceled: true } as const;
      }
      const blockedFamily = blockedPathFamily(result.filePath);
      if (blockedFamily) {
        return { canceled: true, blockedFamily } as const;
      }
      const { rootId, rootPath, fileRelativePath } = mintFileCapability(result.filePath);
      await rememberApprovedFile(result.filePath);
      return { canceled: false, rootId, rootPath, fileRelativePath } as const;
    }
  );

  // read-only classification so the renderer can show an
  // actionable, localized denial (and a privacy-safe `fs.blocked` telemetry
  // signal that names only the family, never the path) when a reopen or pick is
  // refused by the denylist. Mints no capability; performs no disk write.
  validatedHandle('fs:classify-blocked-path', (args) => fsArgs.absolutePath('fs:classify-blocked-path', args), (_event, absolutePath: string) => {
    return { family: blockedPathFamily(absolutePath) } as const;
  });

  // ---------------------------------------------------------------- root mgmt

  /**
   * Re-mint a capability for an absolute root path main has previously
   * recorded from a native directory picker. The
   * path is denylist-checked and stat-probed so a stale entry that no
   * longer resolves on disk fails loudly instead of silently minting a
   * token that subsequent operations would reject anyway.
   */
  validatedHandle('fs:reopen-root', (args) => fsArgs.absolutePath('fs:reopen-root', args), async (_event, absolutePath: string) => {
    if (isPathBlocked(absolutePath, 'read')) {
      return { ok: false, error: 'blocked' } as const;
    }
    const realRootPath = await approvedRootRealPath(absolutePath);
    if (!realRootPath) {
      return { ok: false, error: 'not-approved' } as const;
    }
    // `stat` already throws ENOENT / ENOTDIR on missing paths, so a
    // separate `access` round-trip only widens the TOCTOU window with
    // no extra signal. One probe is enough.
    let info;
    try {
      info = await statAsync(absolutePath);
    } catch {
      return { ok: false, error: 'not-found' } as const;
    }
    if (!info.isDirectory()) {
      return { ok: false, error: 'not-a-directory' } as const;
    }
    // Pin the real root the approval check resolved, so a symlink swapped after it cannot move the grant.
    const { rootId, rootPath } = mintRootCapability(absolutePath, realRootPath);
    const verification = await resolveCapabilityPath(rootId, '', 'read');
    if (!verification.ok) {
      revokeRoot(rootId);
      return {
        ok: false,
        error: verification.error === 'blocked-path' ? 'blocked' : 'not-found',
      } as const;
    }
    return { ok: true, rootId, rootPath } as const;
  });

  /**
   * Re-mint a single-file capability for a file main has previously
   * recorded from a native file/save picker, or for a file inside a
   * previously approved project root. This keeps saved tabs/recent
   * files ergonomic without reopening a whole parent directory.
   */
  validatedHandle('fs:reopen-file', (args) => fsArgs.absolutePath('fs:reopen-file', args), async (_event, absolutePath: string) => {
    if (isPathBlocked(absolutePath, 'read')) {
      return { ok: false, error: 'blocked' } as const;
    }
    const realParentPath = await approvedFileRealParent(absolutePath);
    if (!realParentPath) {
      return { ok: false, error: 'not-approved' } as const;
    }

    let info;
    try {
      info = await statAsync(absolutePath);
    } catch {
      return { ok: false, error: 'not-found' } as const;
    }
    if (!info.isFile()) {
      return { ok: false, error: 'not-a-file' } as const;
    }

    const { rootId, rootPath, fileRelativePath } = mintFileCapability(absolutePath, realParentPath);
    const verification = await resolveCapabilityPath(rootId, fileRelativePath, 'read');
    if (!verification.ok) {
      revokeRoot(rootId);
      return {
        ok: false,
        error: verification.error === 'blocked-path' ? 'blocked' : 'not-found',
      } as const;
    }
    return { ok: true, rootId, rootPath, fileRelativePath } as const;
  });

  validatedHandle('fs:revoke-root', (args) => fsArgs.rootOnly('fs:revoke-root', args), (_event, rootId: RootId) => {
    stopWatchersForRoot(rootId);
    disposeProjectTerminalSessionsForRoot(rootId);
    void disposeLocalMcpServerForRootIfLoaded(rootId);
    return revokeRoot(rootId);
  });

  // ------------------------------------------------------- close confirmations

  const showConfirmDialog = async (
    sender: Electron.WebContents,
    options: Electron.MessageBoxOptions
  ): Promise<number> => {
    const win = BrowserWindow.fromWebContents(sender);
    const { response } = win
      ? await dialog.showMessageBox(win, options)
      : await dialog.showMessageBox(options);
    return response;
  };

  validatedHandle('app:confirm-close', fsArgs.confirmClose, async (event, dirtyFileNames: string[], language?: string) => {
    const t = await loadDialogTranslator();
    return showConfirmDialog(event.sender, {
      type: 'question',
      buttons: [t(language, 'dialogs.actions.saveAll'), t(language, 'dialogs.actions.discard'), t(language, 'dialogs.actions.cancel')],
      defaultId: 0,
      cancelId: 2,
      title: t(language, 'dialogs.closeApp.title'),
      message: t(language, 'dialogs.closeApp.message', { count: dirtyFileNames.length }),
      detail: dirtyFileNames.join(', '),
    });
  });

  validatedHandle('app:confirm-close-tab', fsArgs.confirmCloseTab, async (event, fileName: string, language?: string) => {
    const t = await loadDialogTranslator();
    return showConfirmDialog(event.sender, {
      type: 'question',
      buttons: [t(language, 'dialogs.actions.save'), t(language, 'dialogs.actions.discard'), t(language, 'dialogs.actions.cancel')],
      defaultId: 0,
      cancelId: 2,
      title: t(language, 'dialogs.closeTab.title'),
      message: t(language, 'dialogs.closeTab.message', { name: fileName }),
      detail: t(language, 'dialogs.closeTab.detail'),
    });
  });

  // --------------------------------------------------------------- readdir

  validatedHandle(
    'fs:readdir',
    (args) => fsArgs.rootRelative('fs:readdir', args),
    async (_event, rootId: RootId, relativePath: string) => {
      const { absolutePath } = await resolveOrThrow(
        rootId,
        relativePath,
        'read'
      );
      const entries = await readdir(absolutePath, { withFileTypes: true });
      return entries
        .filter((e) => !shouldHide(e.name))
        .sort((a, b) => {
          // Directories first, then alphabetical
          if (a.isDirectory() !== b.isDirectory()) {
            return a.isDirectory() ? -1 : 1;
          }
          return a.name.localeCompare(b.name);
        })
        .map((e) => {
          return {
            name: e.name,
            isDirectory: e.isDirectory(),
            relativePath: asRelativePath(joinRelative(relativePath, e.name)),
          };
        });
    }
  );

  // ------------------------------------------------------ listAllFiles (index)

  /**
   * Recursively walk the resolved capability path and return every visible
   * file entry. Used by Quick Open to index the project — only file leaves
   * are returned. Directories themselves are omitted; symlinks/non-regular
   * entries are skipped to avoid cycles. Total result size is capped so a
   * pathological project cannot starve the IPC channel.
   */
  validatedHandle(
    'fs:listAllFiles',
    (args) => fsArgs.rootRelative('fs:listAllFiles', args),
    async (
      _event,
      rootId: RootId,
      relativePath: string = ''
    ): Promise<FsIndexedFile[]> => {
      const { absolutePath } = await resolveOrThrow(
        rootId,
        relativePath,
        'read'
      );

      const MAX_FILES = 20_000;
      const results: FsIndexedFile[] = [];

      async function walk(dirPath: string, currentRelative: string) {
        if (results.length >= MAX_FILES) return;

        let entries;
        try {
          entries = await readdir(dirPath, { withFileTypes: true });
        } catch {
          // Unreadable directories (permissions, races) are skipped silently —
          // the index is best-effort and individual failures should not abort
          // the whole walk.
          return;
        }

        for (const entry of entries) {
          if (results.length >= MAX_FILES) return;
          if (shouldHide(entry.name)) continue;

          const entryPath = path.join(dirPath, entry.name);
          const entryRelative = joinRelative(currentRelative, entry.name);

          if (entry.isDirectory()) {
            await walk(entryPath, entryRelative);
            continue;
          }

          if (!entry.isFile()) continue; // skip symlinks, sockets, etc.

          results.push({
            name: entry.name,
            relativePath: asRelativePath(entryRelative),
          });
        }
      }

      await walk(absolutePath, relativePath);
      return results;
    }
  );

  registerSearchReplaceHandlers();

  // ------------------------------------------------------------------ stat

  validatedHandle('fs:stat', (args) => fsArgs.rootRelative('fs:stat', args), async (_event, rootId: RootId, relativePath: string) => {
    const { absolutePath } = await resolveOrThrow(rootId, relativePath, 'read');
    const s = await statAsync(absolutePath);
    return {
      size: s.size,
      isDirectory: s.isDirectory(),
      isFile: s.isFile(),
      mtime: s.mtime.toISOString(),
      ctime: s.ctime.toISOString(),
    };
  });

  // ------------------------------------------------------------------ read

  validatedHandle('fs:read', (args) => fsArgs.rootRelative('fs:read', args), async (_event, rootId: RootId, relativePath: string) => {
    const { absolutePath } = await resolveOrThrow(rootId, relativePath, 'read');
    return readFile(absolutePath, 'utf-8');
  });

  validatedHandle(
    'fs:read-bytes',
    (args) => fsArgs.rootRelative('fs:read-bytes', args),
    async (_event, rootId: RootId, relativePath: string) => {
      const { absolutePath } = await resolveOrThrow(rootId, relativePath, 'read');
      return new Uint8Array(await readFile(absolutePath));
    }
  );

  // ----------------------------------------------------------------- write

  validatedHandle(
    'fs:write',
    fsArgs.write,
    async (_event, rootId: RootId, relativePath: string, content: string) => {
      const { absolutePath } = await resolveOrThrow(rootId, relativePath, 'write');
      await writeFile(absolutePath, content, 'utf-8');
      return true;
    }
  );

  validatedHandle('fs:write-document', fsArgs.writeDocument, async (_event, rootId, relativePath, content, expectedHash) => {
    const { absolutePath } = await resolveOrThrow(rootId, relativePath, 'write');
    // Notebooks carry run outputs, so a new one is private; code files follow the umask.
    const newFileMode = absolutePath.toLowerCase().endsWith('.linguanb') ? 0o600 : 0o666;
    return writeAtomicDocument(absolutePath, content, expectedHash, async () =>
      (await resolveOrThrow(rootId, relativePath, 'write')).absolutePath, newFileMode);
  });

  // ---------------------------------------------------------------- delete

  validatedHandle(
    'fs:delete',
    fsArgs.delete,
    async (
      event,
      rootId: RootId,
      relativePath: string,
      isDirectory = false,
      language?: string
    ) => {
      const { absolutePath } = await resolveOrThrow(
        rootId,
        relativePath,
        'delete'
      );

      // Security hardening — the renderer uses the shared ConfirmDialog
      // for the web FSA adapter, but desktop deletes must still enforce the
      // confirmation inside main. The IPC bridge is the trust boundary for
      // host-file mutations; a compromised or buggy renderer must not be
      // able to invoke fs:delete without a main-owned user prompt.
      const t = await loadDialogTranslator();
      const win = BrowserWindow.fromWebContents(event.sender);
      const dialogOptions = {
        type: 'warning' as const,
        buttons: [
          t(language, 'dialogs.actions.delete'),
          t(language, 'dialogs.actions.cancel'),
        ],
        defaultId: 1,
        cancelId: 1,
        title: t(language, 'dialogs.delete.title'),
        message: t(language, 'dialogs.delete.message', {
          name: path.basename(absolutePath),
        }),
        detail: isDirectory
          ? t(language, 'dialogs.delete.detail.directory')
          : t(language, 'dialogs.delete.detail.file'),
      };
      const { response } = win
        ? await dialog.showMessageBox(win, dialogOptions)
        : await dialog.showMessageBox(dialogOptions);

      if (response !== 0) return false; // user cancelled

      // Re-validate capability and entry kind after the async confirmation modal closes to block TOCTOU swaps.
      const { absolutePath: confirmedPath } = await resolveOrThrow(
        rootId,
        relativePath,
        'delete'
      );
      const confirmedStat = await lstat(confirmedPath);
      if (confirmedStat.isDirectory() !== isDirectory) {
        throw new Error('Delete target type changed during confirmation.');
      }
      if (isDirectory) {
        await rm(confirmedPath, { recursive: true, force: true });
      } else {
        await unlink(confirmedPath);
      }
      return true;
    }
  );

  // ---------------------------------------------------------------- rename

  validatedHandle(
    'fs:rename',
    fsArgs.rename,
    async (_event, rootId: RootId, relativeOldPath: string, newName: string) => {
      assertSafeEntryName(newName, 'name for rename');
      const { absolutePath: oldAbsolute } = await resolveOrThrow(
        rootId,
        relativeOldPath,
        'write'
      );
      const newAbsolute = path.join(path.dirname(oldAbsolute), newName);
      // Re-resolve the new path through the registry to verify it still
      // sits inside the approved root after the rename, and that it is
      // not denylisted.
      const newRelative = joinRelative(dirnameRelative(relativeOldPath), newName);
      const verify = await resolveCapabilityPath(rootId, newRelative, 'write');
      if (!verify.ok) {
        throw new CapabilityError(verify.error);
      }
      if (newAbsolute !== oldAbsolute && (await isDifferentEntry(oldAbsolute, newAbsolute))) {
        throw new Error(`Cannot rename: "${newName}" already exists`);
      }
      await renameFs(oldAbsolute, newAbsolute);
      return asRelativePath(newRelative);
    }
  );

  // ----------------------------------------------------------------- mkdir

  validatedHandle(
    'fs:mkdir',
    (args) => fsArgs.rootRelative('fs:mkdir', args),
    async (_event, rootId: RootId, relativePath: string) => {
      const { absolutePath } = await resolveOrThrow(rootId, relativePath, 'write');
      await mkdirFs(absolutePath, { recursive: true });
      return true;
    }
  );

  // ----------------------------------------------------------------- touch (create empty file)

  validatedHandle(
    'fs:touch',
    (args) => fsArgs.rootRelative('fs:touch', args),
    async (_event, rootId: RootId, relativePath: string) => {
      const { absolutePath } = await resolveOrThrow(rootId, relativePath, 'write');
      try {
        await writeFile(absolutePath, '', { encoding: 'utf-8', flag: 'wx' });
      } catch (error) {
        // Matches the web adapter: an existing entry is reported, never truncated.
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
        throw error;
      }
      return true;
    }
  );

  // ---------------------------------------------------------- reveal in OS finder

  // Open the OS file manager (Finder /
  // Explorer / Nautilus) with the entry selected. Resolves the
  // capability so an attacker-controlled `relativePath` can never
  // escape the project root. `shell.showItemInFolder` is a synchronous
  // best-effort call — it returns void and silently no-ops if the
  // path does not exist, so a stale tree refresh request from the
  // renderer can't be turned into an information-disclosure side
  // channel. We resolve with `'read'` permission because we are not
  // writing anything; the read denylist still applies.
  validatedHandle(
    'fs:reveal-in-finder',
    (args) => fsArgs.rootRelative('fs:reveal-in-finder', args),
    async (_event, rootId: RootId, relativePath: string) => {
      const { absolutePath } = await resolveOrThrow(rootId, relativePath, 'read');
      // `shell.showItemInFolder` is a void
      // best-effort call that silently no-ops when the entry no
      // longer exists. A small TOCTOU window remains (`stat` →
      // `showItemInFolder`), but probing here lets the renderer
      // distinguish "opened" from "stale tree" and skip a
      // misleading success affordance. Missing-path returns `false`
      // instead of throwing so the renderer can gracefully fall
      // back without a try/catch.
      try {
        await statAsync(absolutePath);
      } catch {
        return false;
      }
      shell.showItemInFolder(absolutePath);
      return true;
    }
  );

  registerBundleHandlers(rememberApprovedRoot);
}
