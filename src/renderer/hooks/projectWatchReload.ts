import i18next from 'i18next';
import { asRelativePath, asRootId } from '../../shared/fs/brandedIds';
import { useEditorStore } from '../stores/editorStore';
import { useUIStore } from '../stores/uiStore';
import type { FileTab } from '../types/editor';
import { readDiskTextSnapshot } from '../utils/fileDiskRead';
import { trackGitExternalModificationReload } from './gitTelemetry';

const RELOAD_NOTICE_DEBOUNCE_MS = 500;
const RELOAD_BATCH_THRESHOLD = 3;

export interface ReloadBatchState {
  pendingTabIds: Set<string>;
  timer: number | null;
}

export interface ReloadCandidate {
  tabId: string;
  tabName: string;
  diskSnapshot: string;
  diskHash?: string;
  lossyUtf8Count?: number;
  isDirty: boolean;
  notebookSnapshot?: string | null;
  rootId?: string;
  relativePath?: string;
}

export function createReloadBatchState(): ReloadBatchState {
  return { pendingTabIds: new Set(), timer: null };
}

export function findReloadTargetId(
  event: FsChangedEvent,
  tabs: ReadonlyArray<Pick<FileTab, 'id' | 'rootId' | 'relativePath'>>
): string | null {
  if (event.eventType !== 'change' || event.filename === null) return null;
  return (
    tabs.find(tab => tab.rootId === event.rootId && tab.relativePath === event.relativePath)?.id ??
    null
  );
}

export function scheduleReloadNotice(
  event: FsChangedEvent,
  batchRef: { current: ReloadBatchState }
): void {
  const tabId = findReloadTargetId(event, useEditorStore.getState().tabs);
  if (!tabId) return;

  batchRef.current.pendingTabIds.add(tabId);
  if (batchRef.current.timer !== null) window.clearTimeout(batchRef.current.timer);
  batchRef.current.timer = window.setTimeout(() => {
    batchRef.current.timer = null;
    const pending = Array.from(batchRef.current.pendingTabIds);
    batchRef.current.pendingTabIds.clear();
    if (pending.length === 0) return;
    if (pending.length >= RELOAD_BATCH_THRESHOLD) {
      pushBatchedReloadNotice(pending);
    } else {
      for (const pendingTabId of pending) void pushReloadNotice(pendingTabId);
    }
  }, RELOAD_NOTICE_DEBOUNCE_MS);
}

export function clearReloadBatchState(batch: ReloadBatchState): void {
  if (batch.timer !== null) {
    window.clearTimeout(batch.timer);
    batch.timer = null;
  }
  batch.pendingTabIds.clear();
}

function findMatchingTab(tabId: string, rootId?: string, relativePath?: string): FileTab | null {
  const tab = useEditorStore.getState().tabs.find(candidate => candidate.id === tabId);
  return tab && tab.rootId === rootId && tab.relativePath === relativePath ? tab : null;
}

async function readReloadCandidate(
  tabId: string,
  forReload: boolean
): Promise<ReloadCandidate | null> {
  const tab = useEditorStore.getState().tabs.find(candidate => candidate.id === tabId);
  if (!tab || !tab.rootId || !tab.relativePath) return null;

  const snapshot = await readDiskTextSnapshot(
    asRootId(tab.rootId),
    asRelativePath(tab.relativePath)
  ).catch(() => null);
  if (!snapshot || typeof snapshot.content !== 'string') return null;
  const { content: rawDiskContent, lossyUtf8Count, computeHash } = snapshot;

  let latestTab = findMatchingTab(tabId, tab.rootId, tab.relativePath);
  if (!latestTab) return null;
  if (latestTab.kind === 'notebook') {
    if (lossyUtf8Count > 0) {
      if (forReload) {
        const { notebookDocumentNotice } = await import('../stores/notebookDocumentPersistence');
        notebookDocumentNotice('invalid');
      }
      return null;
    }
    if (rawDiskContent === latestTab.content) return null;
    const { readNotebookReloadCandidate } = await import('./notebookDocumentExternalReload');
    return readNotebookReloadCandidate(tab, latestTab, rawDiskContent);
  }
  const needsHash =
    forReload ||
    (rawDiskContent === latestTab.content &&
      lossyUtf8Count === (latestTab.lossyUtf8Count ?? 0) &&
      typeof latestTab.diskHash === 'string');
  let diskHash: string | undefined;
  if (needsHash) {
    diskHash = await computeHash().catch(() => undefined);
    if (diskHash === undefined) return null;
    latestTab = findMatchingTab(tabId, tab.rootId, tab.relativePath);
    if (!latestTab || latestTab.kind === 'notebook') return null;
  }
  const contentChanged = rawDiskContent !== latestTab.content;
  const lossyChanged = lossyUtf8Count !== (latestTab.lossyUtf8Count ?? 0);
  const hashChanged =
    typeof latestTab.diskHash === 'string' &&
    diskHash !== undefined &&
    diskHash !== latestTab.diskHash;
  if (!contentChanged && !hashChanged && !lossyChanged) return null;
  return {
    tabId,
    tabName: latestTab.name,
    diskSnapshot: rawDiskContent,
    diskHash,
    lossyUtf8Count,
    isDirty: latestTab.isDirty,
    rootId: latestTab.rootId,
    relativePath: latestTab.relativePath,
  };
}

function confirmDirtyReload(): boolean {
  return window.confirm(
    `${i18next.t('git.externalReload.confirm.title')}\n\n${i18next.t('git.externalReload.confirm.body')}`
  );
}

async function applyReloadCandidate(
  candidate: ReloadCandidate,
  alreadyConfirmed = false
): Promise<boolean> {
  const tab = findMatchingTab(candidate.tabId, candidate.rootId, candidate.relativePath);
  if (!tab) return false;
  if (tab.kind === 'notebook') {
    const { applyNotebookReloadCandidate } = await import('./notebookDocumentExternalReload');
    return applyNotebookReloadCandidate(tab, candidate, confirmDirtyReload, alreadyConfirmed);
  }
  if (!alreadyConfirmed && tab.isDirty && !confirmDirtyReload()) return false;
  useEditorStore
    .getState()
    .setTabContentFromDisk(
      candidate.tabId,
      candidate.diskSnapshot,
      candidate.diskHash,
      candidate.lossyUtf8Count
    );
  return true;
}

/** Replace `tabId` with its disk copy, confirming first when it has unsaved edits. */
export async function reloadTabFromDisk(tabId: string): Promise<boolean> {
  const candidate = await readReloadCandidate(tabId, true);
  if (!candidate) return false;
  if (candidate.isDirty && !confirmDirtyReload()) return false;
  return applyReloadCandidate(candidate, candidate.isDirty);
}

async function applyBatchedReload(tabIds: ReadonlyArray<string>): Promise<void> {
  const candidates = (await Promise.all(tabIds.map(tabId => readReloadCandidate(tabId, true)))).filter(
    (candidate): candidate is ReloadCandidate => candidate !== null
  );
  if (candidates.length === 0) return;
  const hasDirty = candidates.some(candidate => candidate.isDirty);
  if (hasDirty && !confirmDirtyReload()) {
    trackGitExternalModificationReload('user-rejected');
    return;
  }
  for (const candidate of candidates) {
    if (await applyReloadCandidate(candidate, hasDirty)) {
      trackGitExternalModificationReload('user-accepted');
    }
  }
}

async function pushReloadNotice(tabId: string): Promise<void> {
  const candidate = await readReloadCandidate(tabId, false);
  if (!candidate) return;

  useUIStore.getState().pushStatusNotice({
    tone: candidate.isDirty ? 'warning' : 'info',
    messageKey: candidate.isDirty
      ? 'git.externalReload.dirty.body'
      : 'git.externalReload.clean.body',
    values: { fileName: candidate.tabName },
    sticky: true,
    actions: [
      {
        labelKey: candidate.isDirty
          ? 'git.externalReload.dirty.action'
          : 'git.externalReload.clean.action',
        // Re-read on click: the tab may have been edited, or the file changed
        // again, since this sticky notice was pushed.
        onClick: () => {
          void reloadTabFromDisk(tabId).then(reloaded => {
            trackGitExternalModificationReload(reloaded ? 'user-accepted' : 'user-rejected');
          });
        },
      },
    ],
    onDismiss: mode => {
      if (mode !== 'cta') trackGitExternalModificationReload('user-rejected');
    },
  });
}

function pushBatchedReloadNotice(tabIds: ReadonlyArray<string>): void {
  const tabs = useEditorStore.getState().tabs.filter(tab => tabIds.includes(tab.id));
  if (tabs.length === 0) return;
  useUIStore.getState().pushStatusNotice({
    tone: 'warning',
    messageKey: 'git.externalReload.batch.body',
    values: { count: tabs.length },
    sticky: true,
    actions: [
      {
        labelKey: 'git.externalReload.batch.action',
        onClick: () => void applyBatchedReload(tabIds),
      },
    ],
    onDismiss: mode => {
      if (mode !== 'cta') trackGitExternalModificationReload('user-rejected');
    },
  });
}
