/**
 * Approved-scope gate on the git IPC handlers.
 *
 * The git layer is the one IPC surface that receives raw absolute paths
 * (the repo toplevel can sit above any rootId capability). These tests pin
 * the gate added in src/main/ipc/git.ts: a repoRoot/folderPath that does
 * not intersect the user-approved scope (or that falls in the filesystem
 * denylist) must short-circuit to the inert fallback shape WITHOUT the
 * underlying git function ever running. The intersection logic itself is
 * exercised against the real approvals registry in fileSystem.test.ts
 * (`pathIntersectsApprovedScope`); here it is mocked so each branch of the
 * gate is isolated.
 */

import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  detectGit: vi.fn(),
  getFileStatus: vi.fn(),
  getFileDiff: vi.fn(),
  getFolderChanges: vi.fn(),
  revealRepo: vi.fn(),
  watchRepoHead: vi.fn(),
  pathIntersectsApprovedScope: vi.fn(),
  pathInsideApprovedScope: vi.fn(),
  realPathInsideApprovedScope: vi.fn(),
  isPathBlocked: vi.fn(),
}));

vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, handler: (...args: unknown[]) => unknown) => {
      mocks.handlers.set(channel, handler);
    },
  },
}));

vi.mock('../../src/main/git', () => ({
  detectGit: mocks.detectGit,
  getFileStatus: mocks.getFileStatus,
  getFileDiff: mocks.getFileDiff,
  getFolderChanges: mocks.getFolderChanges,
  revealRepo: mocks.revealRepo,
  watchRepoHead: mocks.watchRepoHead,
}));

vi.mock('../../src/main/ipc/fileSystem', () => ({
  pathIntersectsApprovedScope: mocks.pathIntersectsApprovedScope,
  pathInsideApprovedScope: mocks.pathInsideApprovedScope,
  realPathInsideApprovedScope: mocks.realPathInsideApprovedScope,
}));

vi.mock('../../src/main/ipc/permissions', () => ({
  isPathBlocked: mocks.isPathBlocked,
}));

import {
  registerGitHandlers,
  _resetGitHeadWatchersForTests,
} from '../../src/main/ipc/git';

// Avoid `/home/...` synthetic paths: on macOS `/home` is an autofs mountpoint
// where `realpath` on missing entries blocks in `automountd` for 300–1500 ms.
const PROJECTS_ROOT = '/lingua-test-workspace/projects';
const APPROVED = `${PROJECTS_ROOT}/app`;
const UNAPPROVED = '/lingua-test-workspace/other-repo';

function handlerFor(channel: string): (...args: unknown[]) => unknown {
  const handler = mocks.handlers.get(channel);
  if (!handler) throw new Error(`No handler registered for ${channel}`);
  return handler;
}

function fakeSender(id = 7) {
  const listeners = new Map<string, Array<() => void>>();
  let destroyed = false;
  const sender = {
    id,
    isDestroyed: () => destroyed,
    send: vi.fn(),
    once: vi.fn((event: string, cb: () => void) => {
      const list = listeners.get(event) ?? [];
      list.push(cb);
      listeners.set(event, list);
    }),
    removeListener: vi.fn((event: string, cb: () => void) => {
      const list = listeners.get(event);
      if (!list) return;
      listeners.set(
        event,
        list.filter((entry) => entry !== cb)
      );
    }),
  };
  return {
    sender,
    emit(event: 'destroyed' | 'did-navigate' | 'render-process-gone') {
      if (event === 'destroyed') destroyed = true;
      const list = listeners.get(event) ?? [];
      listeners.delete(event);
      for (const cb of list) cb();
    },
  };
}

beforeEach(() => {
  mocks.handlers.clear();
  _resetGitHeadWatchersForTests();
  mocks.detectGit.mockReset();
  mocks.getFileStatus.mockReset();
  mocks.getFileDiff.mockReset();
  mocks.getFolderChanges.mockReset();
  mocks.revealRepo.mockReset();
  mocks.watchRepoHead.mockReset();
  mocks.pathIntersectsApprovedScope.mockReset();
  mocks.pathInsideApprovedScope.mockReset();
  mocks.realPathInsideApprovedScope.mockReset();
  mocks.isPathBlocked.mockReset();
  // Default: nothing blocked, approval decided per-test.
  mocks.isPathBlocked.mockReturnValue(false);
  mocks.pathIntersectsApprovedScope.mockImplementation(
    async (candidate: string) => candidate === APPROVED
  );
  // Containment-only gate for file-content reads: inside the approved
  // root (or the root itself), never the ancestor arm.
  mocks.pathInsideApprovedScope.mockImplementation(
    async (candidate: string) =>
      candidate === APPROVED || candidate.startsWith(`${APPROVED}/`)
  );
  registerGitHandlers();
});

describe('git IPC approved-scope gate', () => {
  it('git:changes lists an approved folder and refuses one outside the approved scope', async () => {
    const changes = handlerFor('git:changes');
    // Real-path containment: a symlink out of the root is outside.
    mocks.realPathInsideApprovedScope.mockImplementation(async (candidate: string) => candidate === APPROVED);
    const repoRoot = PROJECTS_ROOT;
    mocks.pathIntersectsApprovedScope.mockImplementation(async (candidate: string) => candidate !== UNAPPROVED);
    mocks.getFolderChanges.mockResolvedValue({ paths: [{ path: 'a.ts', status: 'modified' }], truncated: false });
    await expect(changes({}, repoRoot, APPROVED)).resolves.toEqual({ paths: [{ path: 'a.ts', status: 'modified' }], truncated: false });
    expect(mocks.getFolderChanges).toHaveBeenCalledWith(repoRoot, APPROVED);

    mocks.getFolderChanges.mockClear();
    await expect(changes({}, repoRoot, `${PROJECTS_ROOT}/secrets`)).resolves.toBeNull();
    // Lexically inside the root, but a symlink out of it.
    await expect(changes({}, repoRoot, `${APPROVED}/link`)).resolves.toBeNull();
    await expect(changes({}, UNAPPROVED, APPROVED)).resolves.toBeNull();
    mocks.isPathBlocked.mockReturnValue(true);
    await expect(changes({}, repoRoot, APPROVED)).resolves.toBeNull();
    await expect(changes({}, repoRoot, 42)).resolves.toBeNull();
    expect(mocks.getFolderChanges).not.toHaveBeenCalled();
  });

  it('git:status short-circuits to unknown for an unapproved repoRoot', async () => {
    const status = handlerFor('git:status');
    await expect(status({}, UNAPPROVED, 'src/a.ts')).resolves.toEqual({
      status: 'unknown',
    });
    expect(mocks.getFileStatus).not.toHaveBeenCalled();
  });

  it('git:status forwards an approved repoRoot', async () => {
    mocks.getFileStatus.mockResolvedValue({ status: 'modified' });
    const status = handlerFor('git:status');
    await expect(status({}, APPROVED, 'src/a.ts')).resolves.toEqual({
      status: 'modified',
    });
    expect(mocks.getFileStatus).toHaveBeenCalledWith(APPROVED, 'src/a.ts');
  });

  it('git:diff never reads file contents for an unapproved repoRoot', async () => {
    const diff = handlerFor('git:diff');
    await expect(diff({}, UNAPPROVED, 'src/a.ts')).resolves.toEqual({
      originalContent: '',
      modifiedContent: '',
      truncated: false,
    });
    expect(mocks.getFileDiff).not.toHaveBeenCalled();
  });

  it('git:diff rejects a denylisted repoRoot even when approved', async () => {
    mocks.isPathBlocked.mockReturnValue(true);
    const diff = handlerFor('git:diff');
    await expect(diff({}, APPROVED, 'src/a.ts')).resolves.toEqual({
      originalContent: '',
      modifiedContent: '',
      truncated: false,
    });
    expect(mocks.getFileDiff).not.toHaveBeenCalled();
  });

  it('git:diff refuses a file outside the approved subtree even when the repoRoot passes the ancestor gate', async () => {
    // Monorepo case: the repo toplevel is an ANCESTOR of the approved
    // project, so the root gate passes — but the requested file lives in a
    // sibling package outside the approved scope and must not be read.
    const REPO_TOPLEVEL = PROJECTS_ROOT;
    mocks.pathIntersectsApprovedScope.mockResolvedValue(true);
    const diff = handlerFor('git:diff');
    await expect(
      diff({}, REPO_TOPLEVEL, `${REPO_TOPLEVEL}/other-package/.env`)
    ).resolves.toEqual({
      originalContent: '',
      modifiedContent: '',
      truncated: false,
    });
    expect(mocks.getFileDiff).not.toHaveBeenCalled();
  });

  it('git:status refuses a file outside the approved subtree', async () => {
    const REPO_TOPLEVEL = PROJECTS_ROOT;
    mocks.pathIntersectsApprovedScope.mockResolvedValue(true);
    const status = handlerFor('git:status');
    await expect(
      status({}, REPO_TOPLEVEL, `${REPO_TOPLEVEL}/secrets.json`)
    ).resolves.toEqual({ status: 'unknown' });
    expect(mocks.getFileStatus).not.toHaveBeenCalled();
  });

  it('git:status lets a dangling in-repo leaf symlink through the denylist check', async () => {
    const base = await mkdtemp(path.join(tmpdir(), 'lingua-git-ipc-dangling-'));
    try {
      const link = path.join(base, 'dangling.ts');
      await symlink(path.join(base, 'gone.ts'), link, 'file');
      mocks.pathIntersectsApprovedScope.mockResolvedValue(true);
      mocks.pathInsideApprovedScope.mockResolvedValue(true);
      mocks.isPathBlocked.mockReturnValue(false);
      mocks.getFileStatus.mockResolvedValue({ status: 'modified' });

      await expect(handlerFor('git:status')({}, base, link)).resolves.toEqual({ status: 'modified' });
      expect(mocks.getFileStatus).toHaveBeenCalledWith(base, link);
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });

  it('git:status refuses a symlink inside an approved root when its realpath is denylisted', async () => {
    const base = await mkdtemp(path.join(tmpdir(), 'lingua-git-ipc-deny-'));
    try {
      const target = path.join(base, 'blocked.env');
      const link = path.join(base, 'safe-name.ts');
      await writeFile(target, 'SECRET=1\n');
      await symlink(target, link, 'file');
      const realTarget = await realpath(target);

      mocks.pathIntersectsApprovedScope.mockResolvedValue(true);
      mocks.pathInsideApprovedScope.mockResolvedValue(true);
      mocks.isPathBlocked.mockImplementation(
        (candidate: string) => candidate === realTarget
      );

      const status = handlerFor('git:status');
      await expect(status({}, base, link)).resolves.toEqual({ status: 'unknown' });
      expect(mocks.isPathBlocked).toHaveBeenCalledWith(link, 'read');
      expect(mocks.isPathBlocked).toHaveBeenCalledWith(realTarget, 'read');
      expect(mocks.getFileStatus).not.toHaveBeenCalled();

      // Deleted file inside a symlinked denylisted directory is also blocked via ancestor realpath.
      const secretDir = path.join(base, 'secret-dir');
      const aliasDir = path.join(base, 'alias-dir');
      await mkdir(secretDir, { recursive: true });
      await symlink(secretDir, aliasDir, 'dir');
      const realSecretDir = await realpath(secretDir);
      mocks.isPathBlocked.mockImplementation(
        (candidate: string) =>
          candidate === realSecretDir || candidate.startsWith(`${realSecretDir}${path.sep}`)
      );

      await expect(status({}, base, path.join(aliasDir, 'deleted_key'))).resolves.toEqual({
        status: 'unknown',
      });
      expect(mocks.getFileStatus).not.toHaveBeenCalled();

      // Scope gate also rejects a symlink pointing at a denylisted directory.
      const detect = handlerFor('git:detect');
      mocks.detectGit.mockResolvedValue({ installed: true });
      await detect({}, aliasDir);
      expect(mocks.detectGit).toHaveBeenCalledWith(undefined);
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });

  it('git:diff refuses a denylisted file even inside the approved root', async () => {
    mocks.isPathBlocked.mockImplementation(
      (candidate: string) => candidate === `${APPROVED}/.ssh/id_rsa`
    );
    const diff = handlerFor('git:diff');
    await expect(diff({}, APPROVED, '.ssh/id_rsa')).resolves.toEqual({
      originalContent: '',
      modifiedContent: '',
      truncated: false,
    });
    expect(mocks.getFileDiff).not.toHaveBeenCalled();
  });

  it('git:diff resolves a relative filePath against the repoRoot and forwards it', async () => {
    mocks.getFileDiff.mockResolvedValue({
      originalContent: 'a',
      modifiedContent: 'b',
      truncated: false,
    });
    const diff = handlerFor('git:diff');
    await expect(diff({}, APPROVED, 'src/a.ts')).resolves.toEqual({
      originalContent: 'a',
      modifiedContent: 'b',
      truncated: false,
    });
    expect(mocks.getFileDiff).toHaveBeenCalledWith(APPROVED, 'src/a.ts');
  });

  it('git:reveal returns false for an unapproved repoRoot', async () => {
    const reveal = handlerFor('git:reveal');
    await expect(reveal({}, UNAPPROVED)).resolves.toBe(false);
    expect(mocks.revealRepo).not.toHaveBeenCalled();
  });

  it('git:watch-head refuses to install a watcher for an unapproved repoRoot', async () => {
    const watch = handlerFor('git:watch-head');
    await expect(watch(fakeSender(), UNAPPROVED)).resolves.toEqual({
      ok: false,
    });
    expect(mocks.watchRepoHead).not.toHaveBeenCalled();
  });

  it('git:watch-head installs a watcher for an approved repoRoot', async () => {
    mocks.watchRepoHead.mockResolvedValue({ dispose: vi.fn() });
    const watch = handlerFor('git:watch-head');
    await expect(watch(fakeSender(), APPROVED)).resolves.toEqual({ ok: true });
    expect(mocks.watchRepoHead).toHaveBeenCalledTimes(1);
  });

  it('git:watch-head disposes watchers on window reload/navigation and renderer crash, including mid-await', async () => {
    const disposeFirst = vi.fn();
    const disposeSecond = vi.fn();
    const disposeInFlight = vi.fn();
    mocks.watchRepoHead
      .mockResolvedValueOnce({ dispose: disposeFirst })
      .mockResolvedValueOnce({ dispose: disposeSecond });

    const watch = handlerFor('git:watch-head');
    const client = fakeSender(41);

    await expect(watch(client, APPROVED)).resolves.toEqual({ ok: true });
    client.emit('did-navigate');
    expect(disposeFirst).toHaveBeenCalledTimes(1);

    // Same WebContents id after reload can register a fresh watcher and clean up on crash.
    await expect(watch(client, APPROVED)).resolves.toEqual({ ok: true });
    client.emit('render-process-gone');
    expect(disposeSecond).toHaveBeenCalledTimes(1);

    // Navigation while watchRepoHead is still awaiting must dispose the late handle immediately.
    let finishWatch!: (handle: { dispose: () => void }) => void;
    mocks.watchRepoHead.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishWatch = resolve;
        })
    );
    const inFlight = watch(client, APPROVED);
    await vi.waitFor(() => expect(mocks.watchRepoHead).toHaveBeenCalledTimes(3), { timeout: 5_000 });
    client.emit('did-navigate');
    finishWatch({ dispose: disposeInFlight });
    await expect(inFlight).resolves.toEqual({ ok: false });
    expect(disposeInFlight).toHaveBeenCalledTimes(1);
  });

  it('git:watch-head keeps owner cleanup attached across concurrent unwatch and lets a pending watch outlive an earlier unwatch', async () => {
    const watch = handlerFor('git:watch-head');
    const unwatch = handlerFor('git:unwatch-head');
    const client = fakeSender(42);
    const repoB = `${APPROVED}/sub-b`;
    const repoC = `${APPROVED}/sub-c`;
    mocks.pathIntersectsApprovedScope.mockImplementation(
      async (p: string) => p === APPROVED || p.startsWith(`${APPROVED}/`)
    );

    const disposeA = vi.fn();
    mocks.watchRepoHead.mockResolvedValueOnce({ dispose: disposeA });
    await expect(watch(client, APPROVED)).resolves.toEqual({ ok: true });

    let finishB!: (handle: { dispose: () => void }) => void;
    mocks.watchRepoHead.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishB = resolve;
        })
    );
    const pendingB = watch(client, repoB);
    await vi.waitFor(() => expect(mocks.watchRepoHead).toHaveBeenCalledTimes(2), { timeout: 5_000 });

    // Unwatching repo A while repo B is still awaiting must not detach did-navigate cleanup.
    await expect(unwatch(client, APPROVED)).resolves.toEqual({ ok: true });
    expect(disposeA).toHaveBeenCalledTimes(1);
    client.emit('did-navigate');

    const disposeB = vi.fn();
    finishB({ dispose: disposeB });
    await expect(pendingB).resolves.toEqual({ ok: false });
    expect(disposeB).toHaveBeenCalledTimes(1);

    // The renderer unwatches only after its own watch resolves, so that unwatch must not
    // cancel a second watch for the same repo that is still awaiting.
    const finishC: Array<(handle: { dispose: () => void }) => void> = [];
    mocks.watchRepoHead.mockImplementation(
      () =>
        new Promise((resolve) => {
          finishC.push(resolve);
        })
    );
    // Each watch resolves real paths first, so started together they can arrive in either order.
    const firstC = watch(client, repoC);
    await vi.waitFor(() => expect(finishC).toHaveLength(1), { timeout: 5_000 });
    const secondC = watch(client, repoC);
    await vi.waitFor(() => expect(finishC).toHaveLength(2), { timeout: 5_000 });
    const [resolveFirst, resolveSecond] = finishC;
    if (!resolveFirst || !resolveSecond) {
      throw new Error('Expected two pending watch resolvers');
    }
    const disposeFirstC = vi.fn();
    const disposeSecondC = vi.fn();
    resolveFirst({ dispose: disposeFirstC });
    await expect(firstC).resolves.toEqual({ ok: true });
    await expect(unwatch(client, repoC)).resolves.toEqual({ ok: true });
    expect(disposeFirstC).toHaveBeenCalledTimes(1);
    resolveSecond({ dispose: disposeSecondC });
    await expect(secondC).resolves.toEqual({ ok: true });
    expect(disposeSecondC).not.toHaveBeenCalled();
  });

  it('git:detect degrades an unapproved folderPath to binary-only detection', async () => {
    mocks.detectGit.mockResolvedValue({ installed: true, version: 'git 2.44' });
    const detect = handlerFor('git:detect');
    await detect({}, UNAPPROVED);
    // The unapproved path must never reach detectGit — it is called with
    // undefined (binary probe only, no repo walk on the supplied path).
    expect(mocks.detectGit).toHaveBeenCalledWith(undefined);
  });

  it('git:detect forwards an approved folderPath', async () => {
    mocks.detectGit.mockResolvedValue({ installed: true, version: 'git 2.44' });
    const detect = handlerFor('git:detect');
    await detect({}, APPROVED);
    expect(mocks.detectGit).toHaveBeenCalledWith(APPROVED);
  });
});
