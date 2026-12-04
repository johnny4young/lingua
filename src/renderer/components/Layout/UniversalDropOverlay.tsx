import { useEffect, useRef, useState } from 'react';
import { FileUp } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { UNIVERSAL_DROP_EXTENSIONS } from '../../../shared/universalFileDropKinds';
import { pushErrorNotice } from '../../utils/statusNotice';

function hasDraggedFiles(event: DragEvent): boolean {
  const types = event.dataTransfer?.types;
  if (!types) return false;
  return Array.from(types).includes('Files');
}

/**
 * Window-level drag-and-drop overlay for CSV, Parquet, SQL, HAR, Notebook,
 * and JSON files. Lazy-loads the drop router only on actual drop so parsers
 * stay out of the boot chunk.
 */
export function UniversalDropOverlay() {
  const { t } = useTranslation();
  const [dragging, setDragging] = useState(false);
  const depthRef = useRef(0);

  useEffect(() => {
    const onDragEnter = (event: DragEvent) => {
      if (event.defaultPrevented || !hasDraggedFiles(event)) return;
      depthRef.current += 1;
      setDragging(true);
    };

    const onDragOver = (event: DragEvent) => {
      if (event.defaultPrevented || !hasDraggedFiles(event)) return;
      event.preventDefault();
      if (event.dataTransfer) {
        event.dataTransfer.dropEffect = 'copy';
      }
    };

    const onDragLeave = (event: DragEvent) => {
      if (depthRef.current === 0) return;
      // Leaving the viewport sets relatedTarget to null.
      if (event.relatedTarget === null) {
        depthRef.current = 0;
        setDragging(false);
        return;
      }
      depthRef.current = Math.max(0, depthRef.current - 1);
      if (depthRef.current === 0) {
        setDragging(false);
      }
    };

    const onDrop = (event: DragEvent) => {
      depthRef.current = 0;
      setDragging(false);
      if (event.defaultPrevented || !hasDraggedFiles(event)) return;
      const files = Array.from(event.dataTransfer?.files ?? []);
      if (files.length === 0) return;
      event.preventDefault();
      // A failed chunk load or file read must surface, not become an unhandled rejection.
      void import('../../runtime/universalFileDrop')
        .then(({ handleUniversalFileDropBatch }) => handleUniversalFileDropBatch(files))
        .catch(() => {
          pushErrorNotice('universalDrop.parseError', { values: { name: files[0]!.name } });
        });
    };

    const onBlur = () => {
      depthRef.current = 0;
      setDragging(false);
    };

    window.addEventListener('dragenter', onDragEnter);
    window.addEventListener('dragover', onDragOver);
    window.addEventListener('dragleave', onDragLeave);
    window.addEventListener('drop', onDrop);
    window.addEventListener('blur', onBlur);
    return () => {
      window.removeEventListener('dragenter', onDragEnter);
      window.removeEventListener('dragover', onDragOver);
      window.removeEventListener('dragleave', onDragLeave);
      window.removeEventListener('drop', onDrop);
      window.removeEventListener('blur', onBlur);
    };
  }, []);

  if (!dragging) return null;

  return (
    <div
      data-testid="universal-drop-overlay"
      role="region"
      aria-label={t('universalDrop.overlayTitle')}
      className="overlay-backdrop pointer-events-none z-50 flex items-center justify-center p-6"
    >
      <div className="flex max-w-md flex-col items-center gap-3 rounded-xl border-2 border-dashed border-accent bg-bg-panel px-8 py-7 text-center shadow-lg">
        <div className="flex h-11 w-11 items-center justify-center rounded-full border border-accent/40 bg-accent/10 text-accent">
          <FileUp size={20} aria-hidden="true" />
        </div>
        <p className="text-body font-semibold text-fg-base">
          {t('universalDrop.overlayTitle')}
        </p>
        <div className="flex flex-wrap justify-center gap-1.5">
          {UNIVERSAL_DROP_EXTENSIONS.map((ext) => (
            <span
              key={ext}
              className="rounded-md border border-border-subtle bg-bg-inset px-2 py-0.5 font-mono text-micro text-fg-muted"
            >
              {ext}
            </span>
          ))}
        </div>
      </div>
    </div>
  );
}
