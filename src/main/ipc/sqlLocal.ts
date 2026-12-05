/**
 * `sql-local:*` IPC over the native Local SQL engine. Every argument is parsed
 * here: ids and file names against the shapes the engine hands out, SQL and
 * file bytes against size caps. The sender's WebContents is the owner, and its
 * engine ends when that document does.
 */

import { realpathSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { BrowserWindow, dialog } from 'electron';
import { isSqlLocalFileName, isSqlLocalId, SQL_LOCAL_MAX_FILE_BYTES } from '../../shared/sqlLocal';
import { onOwnerReset } from '../runners/ownerReset';
import type { SqlLocalService } from '../sqlLocal/service';
import { blockedPathFamily } from './permissions';
import { resolveCapabilityPath } from './projectCapabilities';
import { validatedHandle } from './typedHandle';

/** Notebook and script SQL can outgrow the editor's 256 KiB; this still bounds one message. */
const SQL_LOCAL_MAX_SQL_BYTES = 4 * 1024 * 1024;

const fail = (channel: string): never => {
  throw new Error(`Invalid ${channel} arguments`);
};

const id = (value: unknown, channel: string): string => (isSqlLocalId(value) ? value : fail(channel));
const fileName = (value: unknown, channel: string): string => (isSqlLocalFileName(value) ? value : fail(channel));
const flag = (value: unknown, channel: string): boolean => (typeof value === 'boolean' ? value : fail(channel));
const sql = (value: unknown, channel: string): string =>
  typeof value === 'string' && value.trim().length > 0 && Buffer.byteLength(value) <= SQL_LOCAL_MAX_SQL_BYTES ? value : fail(channel);
const bytes = (value: unknown, channel: string): Uint8Array =>
  value instanceof Uint8Array && value.byteLength <= SQL_LOCAL_MAX_FILE_BYTES ? value : fail(channel);
const rootToken = (value: unknown, channel: string): string =>
  typeof value === 'string' && value.length > 0 && value.length <= 256 ? value : fail(channel);
const none = (args: readonly unknown[], channel: string): [] => (args.length === 0 ? [] : fail(channel));

function isBroadMountRoot(dirPath: string): boolean {
  const normalized = path.normalize(path.resolve(dirPath));
  const home = path.normalize(path.resolve(homedir()));
  const root = path.parse(normalized).root;
  return normalized === root || normalized === home || normalized === path.dirname(home);
}

function isInsideRealOsTempDir(realDirPath: string): boolean {
  try {
    const realTmp = path.normalize(realpathSync(tmpdir()));
    const normalized = path.normalize(realDirPath);
    return normalized === realTmp || normalized.startsWith(realTmp + path.sep);
  } catch {
    return false;
  }
}

export function registerSqlLocalHandlers(
  service: SqlLocalService,
  blockedPath: (filePath: string) => string | null = blockedPathFamily
): void {
  const watched = new Set<number>();
  const own = (sender: Electron.WebContents): number => {
    if (!watched.has(sender.id)) {
      watched.add(sender.id);
      const owner = sender.id;
      // Fires on every reload; the next request subscribes again, so this one goes.
      const unsubscribe = onOwnerReset(sender, () => {
        unsubscribe();
        watched.delete(owner);
        service.releaseOwner(owner);
      });
    }
    return sender.id;
  };

  validatedHandle('sql-local:status', (args) => none(args, 'sql-local:status'), () => service.status());

  validatedHandle('sql-local:open', (args) => [flag(args[0], 'sql-local:open')] as [boolean], (event, persist) => service.open(own(event.sender), persist));

  validatedHandle('sql-local:connect', (args) => [id(args[0], 'sql-local:connect')] as [string], (event, engineId) => service.connect(own(event.sender), engineId));

  validatedHandle(
    'sql-local:query',
    (args) => [id(args[0], 'sql-local:query'), sql(args[1], 'sql-local:query')] as [string, string],
    (event, connectionId, text) => service.query(own(event.sender), connectionId, text)
  );

  validatedHandle(
    'sql-local:stream',
    (args) => [id(args[0], 'sql-local:stream'), sql(args[1], 'sql-local:stream')] as [string, string],
    (event, connectionId, text) => service.stream(own(event.sender), connectionId, text)
  );

  validatedHandle('sql-local:next', (args) => [id(args[0], 'sql-local:next')] as [string], (event, streamId) => service.next(own(event.sender), streamId));

  validatedHandle('sql-local:cancel', (args) => [id(args[0], 'sql-local:cancel')] as [string], (event, connectionId) => service.cancel(own(event.sender), connectionId));

  validatedHandle(
    'sql-local:close-connection',
    (args) => [id(args[0], 'sql-local:close-connection')] as [string],
    (event, connectionId) => service.closeConnection(own(event.sender), connectionId)
  );

  validatedHandle(
    'sql-local:register-file',
    (args) => [id(args[0], 'sql-local:register-file'), fileName(args[1], 'sql-local:register-file'), bytes(args[2], 'sql-local:register-file')] as [string, string, Uint8Array],
    (event, engineId, name, data) => service.registerFile(own(event.sender), engineId, name, data)
  );

  validatedHandle(
    'sql-local:register-empty-file',
    (args) => [id(args[0], 'sql-local:register-empty-file'), fileName(args[1], 'sql-local:register-empty-file')] as [string, string],
    (event, engineId, name) => service.registerEmptyFile(own(event.sender), engineId, name)
  );

  validatedHandle(
    'sql-local:drop-file',
    (args) => [id(args[0], 'sql-local:drop-file'), fileName(args[1], 'sql-local:drop-file')] as [string, string],
    (event, engineId, name) => service.dropFile(own(event.sender), engineId, name)
  );

  validatedHandle(
    'sql-local:read-file',
    (args) => [id(args[0], 'sql-local:read-file'), fileName(args[1], 'sql-local:read-file')] as [string, string],
    (event, engineId, name) => service.readFile(own(event.sender), engineId, name)
  );

  validatedHandle(
    'sql-local:terminate',
    (args) => [id(args[0], 'sql-local:terminate'), flag(args[1], 'sql-local:terminate')] as [string, boolean],
    (event, engineId, force) => service.terminate(own(event.sender), engineId, force)
  );

  validatedHandle('sql-local:clear-database', (args) => none(args, 'sql-local:clear-database'), () => service.clearDatabase());

  validatedHandle('sql-local:database-bytes', (args) => none(args, 'sql-local:database-bytes'), () => service.databaseBytes());

  validatedHandle(
    'sql-local:mounted-folder',
    (args) => none(args, 'sql-local:mounted-folder'),
    (event) => service.mountedFolder(own(event.sender))
  );

  validatedHandle(
    'sql-local:mount-project',
    (args) => [rootToken(args[0], 'sql-local:mount-project')] as [string],
    async (event, rootId) => {
      const resolved = await resolveCapabilityPath(rootId, '', 'read');
      if (!resolved.ok) {
        return { ok: false, reason: resolved.error === 'blocked-path' ? 'blocked' : 'invalid' } as const;
      }
      if (isBroadMountRoot(resolved.rootPath) || isBroadMountRoot(resolved.absolutePath)) {
        return { ok: false, reason: 'blocked' } as const;
      }
      if (blockedPath(resolved.rootPath) !== null) {
        return { ok: false, reason: 'blocked' } as const;
      }
      if (!isInsideRealOsTempDir(resolved.absolutePath) && blockedPath(resolved.absolutePath) !== null) {
        return { ok: false, reason: 'blocked' } as const;
      }
      const info = await stat(resolved.absolutePath).catch(() => null);
      if (!info?.isDirectory()) return { ok: false, reason: 'invalid' } as const;
      return service.mountFolder(own(event.sender), { path: resolved.rootPath, realPath: resolved.absolutePath });
    }
  );

  validatedHandle(
    'sql-local:pick-folder',
    (args) => none(args, 'sql-local:pick-folder'),
    async (event) => {
      const window = BrowserWindow.fromWebContents(event.sender);
      const options: Electron.OpenDialogOptions = { properties: ['openDirectory'] };
      const picked = window ? await dialog.showOpenDialog(window, options) : await dialog.showOpenDialog(options);
      const chosen = picked.filePaths[0];
      if (picked.canceled || !chosen) return { ok: false, reason: 'canceled' } as const;
      let realChosen: string;
      try {
        realChosen = realpathSync(chosen);
      } catch {
        return { ok: false, reason: 'invalid' } as const;
      }
      if (isBroadMountRoot(chosen) || isBroadMountRoot(realChosen)) {
        return { ok: false, reason: 'blocked' } as const;
      }
      if (blockedPath(chosen) !== null || (!isInsideRealOsTempDir(realChosen) && blockedPath(realChosen) !== null)) {
        return { ok: false, reason: 'blocked' } as const;
      }
      const info = await stat(realChosen).catch(() => null);
      if (!info?.isDirectory()) return { ok: false, reason: 'invalid' } as const;
      return service.mountFolder(own(event.sender), { path: chosen, realPath: realChosen });
    }
  );

  validatedHandle(
    'sql-local:unmount-folder',
    (args) => none(args, 'sql-local:unmount-folder'),
    (event) => service.unmountFolder(own(event.sender))
  );
}
