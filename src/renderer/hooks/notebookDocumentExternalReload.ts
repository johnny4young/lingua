import { prepareNotebookDocument } from '../stores/notebookDocumentOpen';
import { flushNotebookDocumentDrafts } from '../stores/notebookDocumentDrafts';
import { asRelativePath, asRootId } from '../../shared/fs/brandedIds';
import { computeContentHash } from '../../shared/contentHash';
import { readTextAndDiskHash } from '../utils/fileDiskRead';
import type { FileTab } from '../types/editor';
import { useEditorStore } from '../stores/editorStore';
import { useNotebookStore } from '../stores/notebookStore';
import {
  notebookDocumentSnapshot,
} from '../stores/notebookDocumentPersistence';
import type { ReloadCandidate } from './projectWatchReload';

/** Notebook-only disk evidence work stays behind an actual notebook watch event. */
export async function readNotebookReloadCandidate(
  tab: FileTab,
  latestTab: FileTab,
  rawDiskContent: string
): Promise<ReloadCandidate | null> {
  if ((await computeContentHash(rawDiskContent)) === tab.notebookDocumentHash) return null;
  return {
    tabId: tab.id,
    tabName: tab.name,
    diskSnapshot: rawDiskContent,
    isDirty: latestTab.isDirty,
    notebookSnapshot: notebookDocumentSnapshot(tab.id),
    rootId: tab.rootId,
    relativePath: tab.relativePath,
  };
}

export async function applyNotebookReloadCandidate(
  tab: FileTab,
  candidate: ReloadCandidate,
  confirmDirtyReload: () => boolean,
  alreadyConfirmed = false
): Promise<boolean> {
  // The notice is a preview, not permission to discard edits made later.
  flushNotebookDocumentDrafts(tab.id);
  const current = notebookDocumentSnapshot(tab.id);
  if (tab.rootId !== candidate.rootId || tab.relativePath !== candidate.relativePath) return false;
  if (!alreadyConfirmed && current !== candidate.notebookSnapshot && !confirmDirtyReload())
    return false;
  const latest = await readTextAndDiskHash(
    asRootId(tab.rootId!),
    asRelativePath(tab.relativePath!)
  ).catch(() => null);
  if (!latest || latest.lossyUtf8Count > 0 || latest.content !== candidate.diskSnapshot) {
    return false;
  }
  const prepared = await prepareNotebookDocument(candidate.diskSnapshot);
  const stillOwned = () => {
    const live = useEditorStore.getState().tabs.find(t => t.id === tab.id);
    return (
      live?.kind === 'notebook' &&
      live.rootId === candidate.rootId &&
      live.relativePath === candidate.relativePath &&
      notebookDocumentSnapshot(tab.id) === current
    );
  };
  if (!prepared || !stillOwned()) return false;
  // Tear down the old heap; imported output remains stale evidence only.
  const session = await import('../runtime/notebookSession');
  if (!stillOwned()) return false;
  session.disposeNotebookSession(tab.id);
  useNotebookStore
    .getState()
    .installImportedNotebook(tab.id, prepared.document.notebook, prepared.document.executionOrder);
  useEditorStore.setState(state => ({
    tabs: state.tabs.map(t =>
      t.id === tab.id
        ? { ...t, content: prepared.content, notebookDocumentHash: prepared.hash, isDirty: false }
        : t
    ),
  }));
  return true;
}
