/**
 * IPC handlers for the Git read-only layer.
 *
 * Three channels:
 *
 *   - `git:detect` accepts a folder path and returns
 *     `{ installed, version?, repoRoot?, branch? }`. Renderer calls
 *     this once per project root change.
 *   - `git:status` accepts `repoRoot` + `filePath` and returns the
 *     porcelain status bucket + numstat counts. Watcher-driven; the
 *     renderer debounces to keep the spawn rate sane.
 *   - `git:diff` accepts `repoRoot` + `filePath` and returns both
 *     diff sides as strings (Monaco diff editor input).
 *   - `git:changes` accepts `repoRoot` + an approved folder and returns
 *     the changed paths under it, for the explorer's marks.
 *
 * Input validation lives in `src/main/git.ts` (path-traversal guard
 * via `validateRepoRelativePath`); this module is a thin marshaling
 * layer that only normalizes the raw IPC tuple into typed arguments.
 *
 * The git layer is read-only. There is no write surface; a future work
 * with `git:add` / `git:commit` would register here too, behind an
 * explicit feature gate.
 */

import path from 'node:path';
import { registerOwnerCleanup } from '../runners/ownerReset';
import { typedHandle } from './typedHandle';
import {
  detectGit,
  getFileDiff,
  getFileStatus,
  getFolderChanges,
  revealRepo,
  watchRepoHead,
  type GitDetectResult,
  type GitFileDiff,
  type GitFileStatus,
  type GitFolderChanges,
  type GitHeadChangePayload,
  type GitHeadWatcher,
  type GitHeadWatcherDiagnostic,
  type GitIndexChangePayload,
} from '../git';
import {
  pathInsideApprovedScope,
  pathIntersectsApprovedScope,
  realPathInsideApprovedScope,
} from './fileSystem';
import { isPathBlocked } from './permissions';

/**
 * Gate for the git read-only layer. The git handlers are
 * the one IPC surface that receives raw absolute paths (the repo toplevel
 * can sit ABOVE the approved project root, so a rootId capability cannot
 * express it). Before this gate they accepted ANY path — `git:diff` would
 * read file contents out of arbitrary repos on disk if the renderer were
 * compromised. Now a path must (a) not fall in the filesystem denylist and
 * (b) intersect the user-approved scope (be an approved root, live inside
 * one, or be an ancestor of one — the monorepo case).
 */
async function isApprovedGitScope(absolutePath: string): Promise<boolean> {
  if (isPathBlocked(absolutePath, 'read')) return false;
  return pathIntersectsApprovedScope(absolutePath);
}

/**
 * File-level gate for the content-reading git channels (`git:status`,
 * `git:diff`). The repoRoot gate alone is not enough: in the monorepo case
 * the approved scope is a SUBFOLDER of the repo toplevel, so any file under
 * the toplevel — including unversioned secrets in sibling packages or the
 * repo root's `.env` — would pass the ancestor arm of the root gate while
 * sitting outside what the user actually approved. Content reads therefore
 * also require the individual file to sit inside the approved scope and to
 * clear the filesystem denylist.
 *
 * `rawFilePath` may arrive relative (to `repoRoot`) or absolute; both are
 * resolved against the repo root before the check.
 */
async function isApprovedGitFile(
  repoRoot: string,
  rawFilePath: string
): Promise<boolean> {
  let absoluteFile: string;
  try {
    absoluteFile = path.resolve(repoRoot, rawFilePath);
  } catch {
    return false;
  }
  if (isPathBlocked(absoluteFile, 'read')) return false;
  return pathInsideApprovedScope(absoluteFile);
}

/**
 * per-sender head-watch registry.
 *
 * Keyed by `webContents.id` × `repoRoot`. The map lets us reuse a
 * single underlying `fs.watch` per repo even if the renderer's hook
 * calls `git:watch-head` twice during a render cycle, and disposes
 * cleanly when the renderer navigates away from the project.
 *
 * Lifecycle:
 *   - `git:watch-head` adds a watcher, broadcasts to the sender.
 *   - `git:unwatch-head` (or a `webContents.destroyed` event) disposes
 *     it.
 *   - Window close is covered by the sender `destroyed` event.
 */
type WatcherKey = string;
const headWatchers = new Map<WatcherKey, GitHeadWatcher>();
const watchersBySender = new Map<number, Set<WatcherKey>>();
const senderCleanupDisposers = new Map<number, () => void>();
const senderEpochs = new Map<number, number>();
const inFlightBySender = new Map<number, number>();
const keyEpochs = new Map<WatcherKey, number>();

function watcherKey(senderId: number, repoRoot: string): WatcherKey {
  return `${senderId}::${repoRoot}`;
}

function disposeWatcher(key: WatcherKey): void {
  keyEpochs.set(key, (keyEpochs.get(key) ?? 0) + 1);
  const existing = headWatchers.get(key);
  if (existing) {
    existing.dispose();
    headWatchers.delete(key);
  }
}

function rememberWatcherForSender(
  senderId: number,
  key: WatcherKey
): void {
  let keys = watchersBySender.get(senderId);
  if (!keys) {
    keys = new Set();
    watchersBySender.set(senderId, keys);
  }
  keys.add(key);
}

function detachSenderCleanup(senderId: number): void {
  const dispose = senderCleanupDisposers.get(senderId);
  if (dispose) {
    senderCleanupDisposers.delete(senderId);
    dispose();
  }
}

function hasPendingWatches(senderId: number): boolean {
  return (inFlightBySender.get(senderId) ?? 0) > 0;
}

function maybeReleaseSenderBookkeeping(
  sender: { isDestroyed: () => boolean },
  senderId: number
): void {
  if (watchersBySender.has(senderId) || hasPendingWatches(senderId)) return;
  detachSenderCleanup(senderId);
  if (sender.isDestroyed()) {
    senderEpochs.delete(senderId);
  }
}

function forgetWatcherForSender(senderId: number, key: WatcherKey): void {
  const keys = watchersBySender.get(senderId);
  if (!keys) {
    if (!hasPendingWatches(senderId)) detachSenderCleanup(senderId);
    return;
  }
  keys.delete(key);
  if (keys.size === 0) {
    watchersBySender.delete(senderId);
    if (!hasPendingWatches(senderId)) {
      detachSenderCleanup(senderId);
    }
  }
}

/**
 * Tear down all watchers a webContents owns on destroy, reload/navigation, or
 * renderer crash so stale `fs.watch` handles never outlive the document.
 */
function disposeAllForSender(senderId: number): void {
  senderEpochs.set(senderId, (senderEpochs.get(senderId) ?? 0) + 1);
  const keys = watchersBySender.get(senderId);
  if (keys) {
    for (const key of keys) {
      disposeWatcher(key);
      keyEpochs.delete(key);
    }
    watchersBySender.delete(senderId);
  }
  if (!hasPendingWatches(senderId)) {
    detachSenderCleanup(senderId);
  }
}

export function registerGitHandlers(): void {
  typedHandle(
    'git:detect',
    async (_event, rawFolderPath: unknown): Promise<GitDetectResult> => {
      const folderPath =
        typeof rawFolderPath === 'string' && rawFolderPath.length > 0
          ? rawFolderPath
          : undefined;
      // Unapproved folder → degrade to binary-only detection (no repo
      // probing of the supplied path), same shape the renderer already
      // handles for a folder that is not a git repo.
      if (folderPath && !(await isApprovedGitScope(folderPath))) {
        return detectGit(undefined);
      }
      return detectGit(folderPath);
    }
  );

  typedHandle(
    'git:status',
    async (
      _event,
      rawRepoRoot: unknown,
      rawFilePath: unknown
    ): Promise<GitFileStatus> => {
      if (typeof rawRepoRoot !== 'string' || rawRepoRoot.length === 0) {
        return { status: 'unknown' };
      }
      if (typeof rawFilePath !== 'string' || rawFilePath.length === 0) {
        return { status: 'unknown' };
      }
      if (!(await isApprovedGitScope(rawRepoRoot))) {
        return { status: 'unknown' };
      }
      if (!(await isApprovedGitFile(rawRepoRoot, rawFilePath))) {
        return { status: 'unknown' };
      }
      return getFileStatus(rawRepoRoot, rawFilePath);
    }
  );

  typedHandle(
    'git:diff',
    async (
      _event,
      rawRepoRoot: unknown,
      rawFilePath: unknown
    ): Promise<GitFileDiff> => {
      if (typeof rawRepoRoot !== 'string' || rawRepoRoot.length === 0) {
        return { originalContent: '', modifiedContent: '', truncated: false };
      }
      if (typeof rawFilePath !== 'string' || rawFilePath.length === 0) {
        return { originalContent: '', modifiedContent: '', truncated: false };
      }
      if (!(await isApprovedGitScope(rawRepoRoot))) {
        return { originalContent: '', modifiedContent: '', truncated: false };
      }
      if (!(await isApprovedGitFile(rawRepoRoot, rawFilePath))) {
        return { originalContent: '', modifiedContent: '', truncated: false };
      }
      return getFileDiff(rawRepoRoot, rawFilePath);
    }
  );

  // Lists changed paths by name only, so the folder alone must be approved.
  typedHandle(
    'git:changes',
    async (
      _event,
      rawRepoRoot: unknown,
      rawFolderPath: unknown
    ): Promise<GitFolderChanges | null> => {
      if (typeof rawRepoRoot !== 'string' || rawRepoRoot.length === 0) return null;
      if (typeof rawFolderPath !== 'string' || rawFolderPath.length === 0) return null;
      if (!(await isApprovedGitScope(rawRepoRoot))) return null;
      // git status follows the folder's real path, so the gate checks that path too.
      const folder = path.resolve(rawRepoRoot, rawFolderPath);
      if (isPathBlocked(folder, 'read') || !(await realPathInsideApprovedScope(folder))) return null;
      return getFolderChanges(rawRepoRoot, folder);
    }
  );

  // `Reveal in Source Control` action. Returns a
  // boolean so the renderer can push a localized error notice on
  // false. Input validation lives in `revealRepo` (existence probe
  // + path normalization).
  typedHandle(
    'git:reveal',
    async (_event, rawRepoRoot: unknown): Promise<boolean> => {
      if (typeof rawRepoRoot !== 'string' || rawRepoRoot.length === 0) {
        return false;
      }
      if (!(await isApprovedGitScope(rawRepoRoot))) {
        return false;
      }
      return revealRepo(rawRepoRoot);
    }
  );

  // Start a HEAD watcher for `repoRoot` and stream
  // `git:on-head-changed` events to the renderer that called us.
  // Returns the resolved initial state so the renderer can warm its
  // store without waiting for the first watch event.
  typedHandle(
    'git:watch-head',
    async (event, rawRepoRoot: unknown): Promise<{ ok: boolean }> => {
      if (typeof rawRepoRoot !== 'string' || rawRepoRoot.length === 0) {
        return { ok: false };
      }
      if (!(await isApprovedGitScope(rawRepoRoot))) {
        return { ok: false };
      }
      const repoRoot = rawRepoRoot;
      const senderId = event.sender.id;
      const key = watcherKey(senderId, repoRoot);
      // If a watcher already exists for this sender + repo, return
      // ok without reinstalling — the renderer hook short-circuits
      // on dedup but defense in depth keeps us from leaking handles.
      if (headWatchers.has(key)) {
        return { ok: true };
      }
      const sender = event.sender;
      if (sender.isDestroyed()) {
        return { ok: false };
      }
      // Register owner cleanup before awaiting watch setup so a reload or crash
      // mid-await bumps the sender epoch and disposes the late handle immediately.
      registerOwnerCleanup(sender, senderCleanupDisposers, disposeAllForSender);
      const startEpoch = senderEpochs.get(senderId) ?? 0;
      const startKeyEpoch = keyEpochs.get(key) ?? 0;
      const isStaleWatch = (): boolean =>
        sender.isDestroyed() ||
        (senderEpochs.get(senderId) ?? 0) !== startEpoch ||
        (keyEpochs.get(key) ?? 0) !== startKeyEpoch;
      const sendChange = (payload: GitHeadChangePayload): void => {
        if (isStaleWatch()) return;
        try {
          sender.send('git:on-head-changed', payload);
        } catch {
          /* sender gone */
        }
      };
      const sendIndexChange = (payload: GitIndexChangePayload): void => {
        if (isStaleWatch()) return;
        try {
          sender.send('git:on-index-changed', payload);
        } catch {
          /* sender gone */
        }
      };
      const sendDiagnostic = (diag: GitHeadWatcherDiagnostic): void => {
        if (isStaleWatch()) return;
        try {
          sender.send('git:on-head-watcher-failed', diag);
        } catch {
          /* sender gone */
        }
      };

      inFlightBySender.set(senderId, (inFlightBySender.get(senderId) ?? 0) + 1);
      let handle: GitHeadWatcher | null = null;
      try {
        handle = await watchRepoHead(repoRoot, {
          onChange: sendChange,
          onDiagnostic: sendDiagnostic,
          onIndexChange: sendIndexChange,
        });
      } catch {
        handle = null;
      } finally {
        const remaining = (inFlightBySender.get(senderId) ?? 1) - 1;
        if (remaining <= 0) {
          inFlightBySender.delete(senderId);
        } else {
          inFlightBySender.set(senderId, remaining);
        }
      }
      if (!handle) {
        maybeReleaseSenderBookkeeping(sender, senderId);
        return { ok: false };
      }
      if (isStaleWatch()) {
        handle.dispose();
        maybeReleaseSenderBookkeeping(sender, senderId);
        return { ok: false };
      }
      // Re-check the registry AFTER the awaits above: two rapid calls
      // (React StrictMode double-effect, fast re-renders) both pass the
      // `has()` check at the top, and without this the second `set()`
      // would overwrite the first handle — leaking a live fs.watch that
      // fires duplicate `git rev-parse` probes forever with no way to
      // dispose it.
      if (headWatchers.has(key)) {
        handle.dispose();
        maybeReleaseSenderBookkeeping(sender, senderId);
        return { ok: true };
      }
      headWatchers.set(key, handle);
      rememberWatcherForSender(senderId, key);
      registerOwnerCleanup(sender, senderCleanupDisposers, disposeAllForSender);
      return { ok: true };
    }
  );

  // Stop a HEAD watcher. Idempotent on a missing
  // key; the renderer hook calls this on every cleanup pass.
  typedHandle(
    'git:unwatch-head',
    async (event, rawRepoRoot: unknown): Promise<{ ok: boolean }> => {
      if (typeof rawRepoRoot !== 'string' || rawRepoRoot.length === 0) {
        return { ok: false };
      }
      const senderId = event.sender.id;
      const key = watcherKey(senderId, rawRepoRoot);
      disposeWatcher(key);
      forgetWatcherForSender(senderId, key);
      if (!hasPendingWatches(senderId)) {
        keyEpochs.delete(key);
      }
      if (event.sender.isDestroyed()) {
        maybeReleaseSenderBookkeeping(event.sender, senderId);
      }
      return { ok: true };
    }
  );
}

/**
 * Test seam — drop all watchers + per-sender bookkeeping. Used by
 * the IPC test suite to keep cases isolated.
 */
export function _resetGitHeadWatchersForTests(): void {
  for (const [key] of headWatchers) disposeWatcher(key);
  headWatchers.clear();
  watchersBySender.clear();
  for (const dispose of senderCleanupDisposers.values()) {
    try {
      dispose();
    } catch {
      /* ignore */
    }
  }
  senderCleanupDisposers.clear();
  senderEpochs.clear();
  inFlightBySender.clear();
  keyEpochs.clear();
}
