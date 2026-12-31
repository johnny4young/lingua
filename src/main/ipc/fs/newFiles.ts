import { lstatSync, rmdirSync, unlinkSync, type BigIntStats } from 'node:fs';
import { mkdir, open, type FileHandle } from 'node:fs/promises';
import path from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';

interface NewFile {
  readonly path: string;
  readonly bytes: Uint8Array;
}

function isSameEntry(before: BigIntStats, now: BigIntStats): boolean {
  if (before.dev !== now.dev || before.ino !== now.ino) return false;
  if (before.isDirectory()) return now.isDirectory();
  // A volume can give the number of a deleted file to the next one.
  return before.size === now.size && before.birthtimeNs === now.birthtimeNs;
}

function isStillThere(entry: string, before: BigIntStats | undefined): boolean {
  try {
    return before !== undefined && isSameEntry(before, lstatSync(entry, { bigint: true }));
  } catch {
    return false;
  }
}

/**
 * Writes files, given as relative paths with `/`, that must all be new: the
 * volume decides which names are the same (`straße` and `strasse` on APFS). On
 * any failure it removes what it created.
 *
 * Another program can change `root` meanwhile. Nothing is written or removed
 * unless its folders are the ones this call saw, and only what this call created
 * is removed.
 *
 * A process that keeps swapping folders can still win between a check and the
 * next call, which both take a path: a failed import can then delete files
 * elsewhere that have the same names.
 */
export async function writeNewFiles(root: string, files: Iterable<NewFile>): Promise<void> {
  const folders = new Map([[root, lstatSync(root, { bigint: true })]]);
  const created: { entry: string; stats: BigIntStats }[] = [];

  const hasSameFolders = (entry: string): boolean => {
    for (let folder = path.dirname(entry); ; folder = path.dirname(folder)) {
      if (!isStillThere(folder, folders.get(folder))) return false;
      if (folder === root) return true;
    }
  };
  const requireSameFolders = (entry: string): void => {
    if (!hasSameFolders(entry)) throw new Error('A folder changed while importing');
  };
  const addFolder = async (folder: string): Promise<void> => {
    requireSameFolders(folder);
    const isNew = await mkdir(folder).then(
      () => true,
      (error: NodeJS.ErrnoException) => {
        if (error.code === 'EEXIST') return false;
        throw error;
      }
    );
    const stats = lstatSync(folder, { bigint: true });
    if (!stats.isDirectory()) throw new Error('A file has the name of a folder');
    folders.set(folder, stats);
    if (isNew) created.push({ entry: folder, stats });
  };
  const fill = async (file: string, handle: FileHandle, bytes: Uint8Array): Promise<void> => {
    try {
      // If the folder was swapped before the file was created, stop here.
      requireSameFolders(file);
      await handle.writeFile(bytes);
    } finally {
      created.push({ entry: file, stats: await handle.stat({ bigint: true }) });
    }
  };

  try {
    for (const { path: relative, bytes } of files) {
      const file = path.join(root, relative);
      let folder = root;
      for (const segment of relative.split('/').slice(0, -1)) {
        folder = path.join(folder, segment);
        if (!folders.has(folder)) await addFolder(folder);
      }
      requireSameFolders(file);
      const handle = await open(file, 'wx');
      try {
        await fill(file, handle, bytes);
      } finally {
        await handle.close();
      }
    }
  } catch (error) {
    for (const { entry, stats } of created.reverse()) {
      // Other work runs between entries, never between a check and its removal.
      await nextTurn();
      if (!hasSameFolders(entry) || !isStillThere(entry, stats)) continue;
      try {
        if (stats.isDirectory()) rmdirSync(entry);
        else unlinkSync(entry);
      } catch {
        // Not empty or already gone: leave it.
      }
    }
    throw error;
  }
}
