import { dialog, BrowserWindow } from 'electron';
import {
  mkdir as mkdirFs,
  open,
  readFile,
  readdir,
  rmdir,
  stat,
  unlink,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import { validatedHandle } from '../typedHandle';
import { blockedPathFamily } from '../permissions';
import { type RootId } from '../projectCapabilities';
import {
  MAX_BUNDLE_FILES,
  ProjectBundleExportError,
  packBundle,
  projectBundleExportLimit,
  unpackBundle,
  validateBundleEntryPath,
  type BundleExportRejectReason,
  type BundleRejectReason,
  type ProjectBundleFile,
} from '../../../shared/projectBundle';
import {
  EMPTY_DIR_IGNORE,
  joinRelative,
  resolveOrThrow,
  shouldHide,
} from './fsShared';
import { fsArgs } from './fsArgs';

async function createFolder(folder: string): Promise<boolean> {
  try {
    await mkdirFs(folder);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw error;
  }
}

/**
 * Writes files that must all be new. The volume decides which names are the
 * same: APFS merges `straße.txt` with `strasse.txt`, and case-insensitive ones
 * merge `LICENSE` with `license`. On any failure it removes what it created,
 * and only that, before throwing.
 */
async function writeNewFiles(
  root: string,
  files: { path: string; bytes: Uint8Array }[]
): Promise<void> {
  const undo: (() => Promise<void>)[] = [];
  const folders = new Set<string>();
  try {
    for (const file of files) {
      const segments = file.path.split('/');
      let folder = root;
      for (const segment of segments.slice(0, -1)) {
        folder = path.join(folder, segment);
        if (folders.has(folder)) continue;
        folders.add(folder);
        const created = folder;
        if (await createFolder(created)) undo.push(() => rmdir(created));
      }
      const absolute = path.join(root, file.path);
      const handle = await open(absolute, 'wx');
      undo.push(() => unlink(absolute));
      try {
        await handle.writeFile(file.bytes);
      } finally {
        await handle.close();
      }
    }
  } catch (error) {
    for (const step of undo.reverse()) await step().catch(() => undefined);
    throw error;
  }
}

/**
 * Project bundle export/import handlers, extracted VERBATIM
 * from `fileSystem.ts`. The import handler adopts the target directory
 * into the approval list, so `rememberApprovedRoot` is injected by the
 * assembly (the approval state stays owned by `fileSystem.ts`).
 */
export function registerBundleHandlers(
  rememberApprovedRoot: (absolutePath: string) => Promise<void>
): void {
  validatedHandle(
    'fs:exportBundle',
    (args) => fsArgs.rootOnly('fs:exportBundle', args),
    async (
      event,
      rootId: RootId,
      opts?: { entryFile?: string; languageHint?: string }
    ): Promise<
      | { ok: true; fileCount: number; byteLength: number }
      | { canceled: true }
      | {
          ok: false;
          reason:
            | 'empty'
            | BundleExportRejectReason
            | 'read-failed'
            | 'write-failed';
        }
    > => {
      const { absolutePath: rootAbsolute, rootPath } = await resolveOrThrow(
        rootId,
        '',
        'read'
      );

      const collected: ProjectBundleFile[] = [];
      let collectedBytes = 0;
      let rejectReason: BundleExportRejectReason | 'read-failed' | null = null;
      async function walk(dirPath: string, rel: string): Promise<void> {
        if (rejectReason) return;
        let entries;
        try {
          entries = await readdir(dirPath, { withFileTypes: true });
        } catch {
          rejectReason = 'read-failed';
          return;
        }
        for (const entry of entries) {
          if (rejectReason) return;
          if (shouldHide(entry.name)) continue;
          const entryPath = path.join(dirPath, entry.name);
          const entryRel = joinRelative(rel, entry.name);
          if (entry.isDirectory()) {
            await walk(entryPath, entryRel);
            continue;
          }
          if (!entry.isFile()) continue; // skip symlinks, sockets, fifos
          if (collected.length >= MAX_BUNDLE_FILES) {
            rejectReason = 'too-many-files';
            return;
          }
          let fileSize: number;
          try {
            fileSize = (await stat(entryPath)).size;
          } catch {
            rejectReason = 'read-failed';
            return;
          }
          rejectReason = projectBundleExportLimit(
            collected.length,
            collectedBytes,
            fileSize
          );
          if (rejectReason) return;
          let bytes: Buffer;
          try {
            bytes = await readFile(entryPath);
          } catch {
            rejectReason = 'read-failed';
            return;
          }
          // Re-check after the read so a file that changed between stat and
          // read cannot bypass either the per-entry or aggregate budget.
          rejectReason = projectBundleExportLimit(
            collected.length,
            collectedBytes,
            bytes.byteLength
          );
          if (rejectReason) return;
          collected.push({ path: entryRel, bytes: new Uint8Array(bytes) });
          collectedBytes += bytes.byteLength;
        }
      }
      await walk(rootAbsolute, '');

      if (rejectReason) return { ok: false, reason: rejectReason };
      if (collected.length === 0) return { ok: false, reason: 'empty' };

      let zipBytes: Uint8Array;
      try {
        zipBytes = packBundle(collected, {
          createdAt: new Date().toISOString(),
          entryFile:
            typeof opts?.entryFile === 'string' ? opts.entryFile : undefined,
          languageHint:
            typeof opts?.languageHint === 'string'
              ? opts.languageHint
              : undefined,
        });
      } catch (error) {
        if (error instanceof ProjectBundleExportError) {
          return { ok: false, reason: error.reason };
        }
        return { ok: false, reason: 'write-failed' };
      }

      const defaultName = `${path.basename(rootPath) || 'project'}.zip`;
      const ownerWindow = BrowserWindow.fromWebContents(event.sender);
      const saveOptions = {
        defaultPath: defaultName,
        filters: [{ name: 'Zip bundle', extensions: ['zip'] }],
      };
      const saved = ownerWindow
        ? await dialog.showSaveDialog(ownerWindow, saveOptions)
        : await dialog.showSaveDialog(saveOptions);
      if (saved.canceled || !saved.filePath) return { canceled: true };
      const savedBlockedFamily = blockedPathFamily(saved.filePath);
      if (savedBlockedFamily) {
        throw new Error(
          `Access denied: cannot save to protected ${savedBlockedFamily} path: ${saved.filePath}`
        );
      }
      try {
        await writeFile(saved.filePath, zipBytes);
      } catch {
        return { ok: false, reason: 'write-failed' };
      }
      return {
        ok: true,
        fileCount: collected.length,
        byteLength: zipBytes.byteLength,
      };
    }
  );

  // ----------------------------------------------- import project bundle

  /**
   * Extract a `.zip` bundle into a user-chosen folder.
   * The renderer supplies the raw bytes (read from a dropped / picked
   * file); main is the AUTHORITATIVE security boundary: it re-runs
   * `unpackBundle` (zip-slip + zip-bomb + caps), re-validates every entry
   * path, and re-checks the resolved absolute path stays under the chosen
   * dir before writing — never trusting a renderer-side preview. Files
   * are written as REGULAR files only (never symlinks), so a symlink
   * entry decodes to an inert regular file that cannot escape.
   * On success it `rememberApprovedRoot`s the target so the renderer's
   * existing `openProject(rootPath)` → `fs:reopen-root` path adopts it.
   */
  validatedHandle(
    'fs:importBundle',
    fsArgs.importBundle,
    async (
      _event,
      zipBytes: Uint8Array
    ): Promise<
      | { ok: true; rootPath: string; fileCount: number; entryFile?: string }
      | { canceled: true }
      | { ok: false; reason: BundleRejectReason | 'non-empty-dir' | 'write-failed' }
    > => {
      const pathOptions = { windowsTarget: process.platform === 'win32' };
      const unpacked = unpackBundle(zipBytes, pathOptions);
      if (!unpacked.ok) return { ok: false, reason: unpacked.reason };

      const picked = await dialog.showOpenDialog({
        properties: ['openDirectory', 'createDirectory'],
      });
      if (picked.canceled || picked.filePaths.length === 0) {
        return { canceled: true };
      }
      const targetDir = picked.filePaths[0]!;
      const targetBlockedFamily = blockedPathFamily(targetDir);
      if (targetBlockedFamily) {
        throw new Error(
          `Access denied: cannot write to protected ${targetBlockedFamily} path: ${targetDir}`
        );
      }

      // Empty-dir safety — refuse to scatter files into a populated
      // folder so an import never clobbers existing work.
      let existing: string[];
      try {
        existing = await readdir(targetDir);
        const meaningful = existing.filter((name) => !EMPTY_DIR_IGNORE.has(name));
        if (meaningful.length > 0) return { ok: false, reason: 'non-empty-dir' };
      } catch {
        return { ok: false, reason: 'write-failed' };
      }

      const targetRootPath = path.normalize(targetDir);
      const targetReal = path.resolve(targetRootPath);
      const newFiles: ProjectBundleFile[] = [];
      for (const file of unpacked.files) {
        const safe = validateBundleEntryPath(file.path, pathOptions);
        if (safe === null) continue; // already filtered, belt + braces
        const rel = path.relative(targetReal, path.resolve(targetReal, safe));
        if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
          continue; // escape guard
        }
        // The folder can already have OS metadata such as `.DS_Store`; keep it.
        if (existing.includes(safe)) continue;
        newFiles.push({ path: safe, bytes: file.bytes });
      }
      try {
        await writeNewFiles(targetReal, newFiles);
      } catch {
        return { ok: false, reason: 'write-failed' };
      }

      await rememberApprovedRoot(targetDir);
      const entryFile =
        unpacked.manifest?.entryFile &&
        unpacked.files.some((f) => f.path === unpacked.manifest!.entryFile)
          ? unpacked.manifest.entryFile
          : undefined;
      return {
        ok: true,
        rootPath: targetRootPath,
        fileCount: newFiles.length,
        ...(entryFile ? { entryFile } : {}),
      };
    }
  );
}
