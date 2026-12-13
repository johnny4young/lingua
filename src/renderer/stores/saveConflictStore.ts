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
  /** True when the conflict came from a Save As target rather than the tab's own file. */
  isSaveAs: boolean;
  /** Newly minted Save As root that must be revoked if the conflict is cancelled or abandoned. */
  mintedRootId: string | null;
}

interface SaveConflictState {
  conflict: FileSaveConflict | null;
  queue: FileSaveConflict[];
  openConflict: (conflict: FileSaveConflict) => void;
  closeConflict: (revokeMintedRoot?: boolean) => void;
}

function maybeRevoke(mintedRootId: string | null): void {
  if (!mintedRootId) return;
  void window.lingua?.fs?.revokeRoot?.(asRootId(mintedRootId)).catch(() => {});
}

export const useSaveConflictStore = create<SaveConflictState>((set, get) => ({
  conflict: null,
  queue: [],
  openConflict: (conflict) => {
    const existingIndex = get().queue.findIndex(item => item.tabId === conflict.tabId);
    if (existingIndex !== -1) {
      const prev = get().queue[existingIndex]!;
      if (prev.mintedRootId && prev.mintedRootId !== conflict.mintedRootId) {
        maybeRevoke(prev.mintedRootId);
      }
      const nextQueue = get().queue.map((item, idx) => (idx === existingIndex ? conflict : item));
      set({ queue: nextQueue, conflict: nextQueue[0] ?? null });
      return;
    }
    const nextQueue = [...get().queue, conflict];
    set({ queue: nextQueue, conflict: nextQueue[0] ?? null });
  },
  closeConflict: (revokeMintedRoot = true) => {
    const [head, ...rest] = get().queue;
    set({ queue: rest, conflict: rest[0] ?? null });
    if (revokeMintedRoot && head?.mintedRootId) {
      maybeRevoke(head.mintedRootId);
    }
  },
}));
