import { lazy, Suspense } from 'react';
import { useSaveConflictStore } from '../../stores/saveConflictStore';

const FileSaveConflictDialog = lazy(async () => ({
  default: (await import('./FileSaveConflictDialog')).FileSaveConflictDialog,
}));

const FileLossySaveDialog = lazy(async () => ({
  default: (await import('./FileLossySaveDialog')).FileLossySaveDialog,
}));

export function FileSaveConflictHost() {
  const conflict = useSaveConflictStore(s => s.conflict);
  const lossySave = useSaveConflictStore(s => s.lossySave);
  if (conflict) {
    return (
      <Suspense fallback={null}>
        <FileSaveConflictDialog
          key={`${conflict.tabId}:${conflict.actualHash ?? 'missing'}`}
          conflict={conflict}
        />
      </Suspense>
    );
  }
  if (!lossySave) return null;
  return (
    <Suspense fallback={null}>
      <FileLossySaveDialog
        key={`${lossySave.tabId}:${lossySave.filePath}:${lossySave.mintedRootId ?? ''}`}
        prompt={lossySave}
      />
    </Suspense>
  );
}
