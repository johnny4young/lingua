import { useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { useEditorStore } from '../../stores/editorStore';
import { useSaveConflictStore, type FileLossySavePrompt } from '../../stores/saveConflictStore';
import { ConfirmDialog } from '../ui/ConfirmDialog';

export function FileLossySaveDialog({ prompt }: { prompt: FileLossySavePrompt }) {
  const { t } = useTranslation();
  const busyRef = useRef(false);
  const closeLossySave = useSaveConflictStore((s) => s.closeLossySave);

  const handleCancel = () => {
    if (busyRef.current) return;
    closeLossySave(true);
  };

  const handleSaveAsCopy = () => {
    if (busyRef.current) return;
    closeLossySave(true);
    void useEditorStore.getState().saveTabById(prompt.tabId, true);
  };

  const handleConfirm = async () => {
    if (busyRef.current) return;
    const liveTab = useEditorStore.getState().tabs.find((tab) => tab.id === prompt.tabId);
    if (
      !liveTab ||
      (!prompt.isSaveAs &&
        (liveTab.rootId !== prompt.rootId || liveTab.relativePath !== prompt.relativePath))
    ) {
      closeLossySave(true);
      return;
    }
    busyRef.current = true;
    closeLossySave(false);
    try {
      await useEditorStore.getState().saveTabById(prompt.tabId, false, {
        confirmLossyUtf8: true,
        ...(prompt.isSaveAs
          ? {
              expectedHashOverride: prompt.expectedHash,
              targetOverride: {
                rootId: prompt.rootId,
                relativePath: prompt.relativePath,
                filePath: prompt.filePath,
                mintedRootId: prompt.mintedRootId,
              },
            }
          : {}),
      });
    } catch {
      // saveTabById reports write failures via status notice.
    } finally {
      busyRef.current = false;
    }
  };

  return (
    <ConfirmDialog
      testId="file-lossy-save-dialog"
      title={t('editor.lossySave.title')}
      body={t('editor.lossySave.body', {
        name: prompt.tabName,
        count: prompt.lossyUtf8Count,
      })}
      cancelLabel={t('editor.lossySave.cancel')}
      confirmLabel={t('editor.lossySave.confirm')}
      onCancel={handleCancel}
      onConfirm={() => void handleConfirm()}
      alternative={
        prompt.isSaveAs
          ? undefined
          : { label: t('editor.lossySave.saveAsCopy'), onSelect: handleSaveAsCopy }
      }
    />
  );
}
