import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { computeContentHash } from '../../../shared/contentHash';
import { useEditorStore } from '../../stores/editorStore';
import { useSaveConflictStore, type FileSaveConflict } from '../../stores/saveConflictStore';
import { diffLines } from '../../utils/diff';
import { OverlayBackdrop } from '../ui/chrome';

export function FileSaveConflictDialog({ conflict }: { conflict: FileSaveConflict }) {
  const { t } = useTranslation();
  const [showCompare, setShowCompare] = useState(false);
  const [busy, setBusy] = useState(false);
  const cancelButtonRef = useRef<HTMLButtonElement | null>(null);
  const closeConflict = useSaveConflictStore(s => s.closeConflict);

  useEffect(() => {
    cancelButtonRef.current?.focus();
  }, []);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !busy) {
        event.preventDefault();
        event.stopPropagation();
        closeConflict(true);
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [busy, closeConflict]);

  const canCompare = conflict.diskContent !== null;
  const segments = useMemo(
    () => (showCompare && canCompare ? diffLines(conflict.diskContent ?? '', conflict.pendingContent) : []),
    [showCompare, canCompare, conflict.diskContent, conflict.pendingContent]
  );

  const handleOverwrite = async () => {
    if (busy) return;
    if (!useEditorStore.getState().tabs.some(tab => tab.id === conflict.tabId)) {
      closeConflict(true);
      return;
    }
    setBusy(true);
    closeConflict(false);
    try {
      await useEditorStore.getState().saveTabById(conflict.tabId, false, {
        expectedHashOverride: conflict.actualHash,
        confirmLossyUtf8: true,
        ...(conflict.isSaveAs
          ? {
              targetOverride: {
                rootId: conflict.rootId,
                relativePath: conflict.relativePath,
                filePath: conflict.filePath,
                mintedRootId: conflict.mintedRootId,
              },
            }
          : {}),
      });
    } catch {
      // saveTabById reports write failures via status notice; never leave an unhandled rejection.
    } finally {
      setBusy(false);
    }
  };

  const handleReloadFromDisk = async () => {
    if (busy || conflict.diskContent === null) return;
    const liveTab = useEditorStore.getState().tabs.find(tab => tab.id === conflict.tabId);
    if (
      !liveTab ||
      liveTab.rootId !== conflict.rootId ||
      liveTab.relativePath !== conflict.relativePath
    ) {
      closeConflict(true);
      return;
    }
    setBusy(true);
    try {
      const hash =
        conflict.actualHash ??
        (await computeContentHash(conflict.diskContent).catch(() => conflict.actualHash));
      useEditorStore
        .getState()
        .setTabContentFromDisk(
          conflict.tabId,
          conflict.diskContent,
          hash,
          conflict.lossyUtf8Count ?? 0
        );
      closeConflict(true);
    } finally {
      setBusy(false);
    }
  };

  const bodyText =
    conflict.actualHash === null
      ? t('editor.saveConflict.bodyDeleted', { name: conflict.tabName })
      : conflict.diskContent === null
        ? t('editor.saveConflict.bodyUnreadable', { name: conflict.tabName })
        : t('editor.saveConflict.bodyChanged', { name: conflict.tabName });

  return (
    <OverlayBackdrop
      align="center"
      onClose={() => {
        if (!busy) closeConflict(true);
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="file-save-conflict-title"
        data-testid="file-save-conflict-dialog"
        className="w-full max-w-2xl rounded-2xl border border-warning/60 bg-background-elevated p-5 shadow-e3 shadow-black/40"
        onClick={event => event.stopPropagation()}
      >
        <h2
          id="file-save-conflict-title"
          className="font-display text-h3 font-semibold tracking-[-0.02em] text-foreground"
        >
          {t('editor.saveConflict.title')}
        </h2>
        <p className="mt-2 text-body leading-6 text-muted">{bodyText}</p>

        {showCompare && canCompare ? (
          <div
            data-testid="file-save-conflict-diff"
            className="mt-3 max-h-72 overflow-auto rounded-xl border border-border bg-background p-3 font-mono text-body-sm leading-5"
          >
            <div className="mb-2 flex items-center justify-between text-caption text-muted">
              <span>{t('editor.saveConflict.compareLegend')}</span>
            </div>
            {segments.map((segment, index) => {
              const prefix =
                segment.kind === 'add' ? '+ ' : segment.kind === 'remove' ? '- ' : '  ';
              const tone =
                segment.kind === 'add'
                  ? 'bg-emerald-500/12 text-emerald-300'
                  : segment.kind === 'remove'
                    ? 'bg-rose-500/12 text-rose-300'
                    : 'text-muted';
              return (
                <pre key={index} className={`whitespace-pre-wrap break-words px-2 py-0.5 ${tone}`}>
                  {prefix}
                  {segment.text.replace(/\r?\n$/u, '')}
                </pre>
              );
            })}
          </div>
        ) : null}

        <div className="mt-4 flex flex-wrap items-center justify-end gap-2">
          <button
            ref={cancelButtonRef}
            type="button"
            disabled={busy}
            onClick={() => closeConflict(true)}
            data-testid="file-save-conflict-cancel"
            className="button-secondary"
          >
            {t('editor.saveConflict.cancel')}
          </button>
          {canCompare ? (
            <button
              type="button"
              disabled={busy}
              onClick={() => setShowCompare(prev => !prev)}
              data-testid="file-save-conflict-compare"
              className="button-secondary"
            >
              {showCompare
                ? t('editor.saveConflict.hideCompare')
                : t('editor.saveConflict.compare')}
            </button>
          ) : null}
          {canCompare && !conflict.isSaveAs ? (
            <button
              type="button"
              disabled={busy}
              onClick={() => void handleReloadFromDisk()}
              data-testid="file-save-conflict-reload"
              className="button-secondary"
            >
              {t('editor.saveConflict.reload')}
            </button>
          ) : null}
          <button
            type="button"
            disabled={busy}
            onClick={() => void handleOverwrite()}
            data-testid="file-save-conflict-overwrite"
            className="button-primary"
          >
            {t('editor.saveConflict.overwrite')}
          </button>
        </div>
      </div>
    </OverlayBackdrop>
  );
}
