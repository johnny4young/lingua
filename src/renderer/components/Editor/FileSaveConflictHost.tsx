import { lazy, Suspense } from 'react';
import { useSaveConflictStore } from '../../stores/saveConflictStore';

const FileSaveConflictDialog = lazy(async () => ({
  default: (await import('./FileSaveConflictDialog')).FileSaveConflictDialog,
}));

export function FileSaveConflictHost() {
  const conflict = useSaveConflictStore(s => s.conflict);
  if (!conflict) return null;
  return (
    <Suspense fallback={null}>
      <FileSaveConflictDialog
        key={`${conflict.tabId}:${conflict.actualHash ?? 'missing'}`}
        conflict={conflict}
      />
    </Suspense>
  );
}
