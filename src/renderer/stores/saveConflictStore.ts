import { create } from 'zustand';
import { asRootId } from '../../shared/fs/brandedIds';

export interface FileSaveConflict {
  tabId: string;
  tabName: string;
  rootId: string;
  relativePath: string;
  filePath: string;
  pendingContent: string;
  /** Latest on-disk content, or `null` if the file was deleted externally. */
  diskContent: string | null;
  /** Latest on-disk SHA-256 hash returned by `fs:write-document`, or `null` if missing. */
  actualHash: string | null;
  /** Invalid UTF-8 replacement count observed when reading `diskContent`. */
  lossyUtf8Count?: number;
  /** True when the conflict came from a Save As target rather than the tab's own file. */
  isSaveAs: boolean;
  /** Newly minted Save As root that must be revoked if the conflict is cancelled or abandoned. */
  mintedRootId: string | null;
}

export interface FileLossySavePrompt {
  tabId: string;
  tabName: string;
  rootId: string;
  relativePath: string;
  filePath: string;
  lossyUtf8Count: number;
  expectedHash: string | null;
  isSaveAs: boolean;
  mintedRootId: string | null;
}

interface SaveConflictState {
  conflict: FileSaveConflict | null;
  queue: FileSaveConflict[];
  lossySave: FileLossySavePrompt | null;
  lossyQueue: FileLossySavePrompt[];
  openConflict: (conflict: FileSaveConflict) => void;
  closeConflict: (revokeMintedRoot?: boolean) => void;
  openLossySave: (prompt: FileLossySavePrompt) => void;
  closeLossySave: (revokeMintedRoot?: boolean) => void;
}

function maybeRevoke(mintedRootId: string | null): void {
  if (!mintedRootId) return;
  void window.lingua?.fs?.revokeRoot?.(asRootId(mintedRootId)).catch(() => {});
}

function enqueueByTab<T extends { tabId: string; mintedRootId: string | null }>(
  queue: readonly T[],
  nextItem: T
): T[] {
  const existingIndex = queue.findIndex(item => item.tabId === nextItem.tabId);
  if (existingIndex !== -1) {
    const prev = queue[existingIndex]!;
    if (prev.mintedRootId && prev.mintedRootId !== nextItem.mintedRootId) {
      maybeRevoke(prev.mintedRootId);
    }
    return queue.map((item, idx) => (idx === existingIndex ? nextItem : item));
  }
  return [...queue, nextItem];
}

export const useSaveConflictStore = create<SaveConflictState>((set, get) => ({
  conflict: null,
  queue: [],
  lossySave: null,
  lossyQueue: [],
  openConflict: (conflict) => {
    const nextQueue = enqueueByTab(get().queue, conflict);
    set({ queue: nextQueue, conflict: nextQueue[0] ?? null });
  },
  closeConflict: (revokeMintedRoot = true) => {
    const [head, ...rest] = get().queue;
    set({ queue: rest, conflict: rest[0] ?? null });
    if (revokeMintedRoot && head?.mintedRootId) {
      maybeRevoke(head.mintedRootId);
    }
  },
  openLossySave: (prompt) => {
    const nextQueue = enqueueByTab(get().lossyQueue, prompt);
    set({ lossyQueue: nextQueue, lossySave: nextQueue[0] ?? null });
  },
  closeLossySave: (revokeMintedRoot = true) => {
    const [head, ...rest] = get().lossyQueue;
    set({ lossyQueue: rest, lossySave: rest[0] ?? null });
    if (revokeMintedRoot && head?.mintedRootId) {
      maybeRevoke(head.mintedRootId);
    }
  },
}));
