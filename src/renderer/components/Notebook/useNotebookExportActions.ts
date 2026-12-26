import '../../i18n/notebookCatalog';
import { useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import type { NotebookV1 } from '../../../shared/notebook';
import { useUIStore } from '../../stores/uiStore';
import { trackNotebookExported } from '../../hooks/notebookTelemetry';
import { downloadTextFile } from '../../utils/downloadTextFile';
import { languageLabel } from '../../utils/languageMeta';
import { saveOrDownloadLinguanb } from '../../runtime/notebookLinguanbDisk';
import { exportNotebookAsScript } from './notebookExportToScript';
import { exportNotebookAsIpynb } from './notebookExportToIpynb';
import { exportNotebookAsLinguanb } from './notebookExportToLinguanb';

const MAX_INCOMPATIBLE_CELLS_IN_NOTICE = 5;

interface UseNotebookExportActionsOptions {
  readonly notebook: NotebookV1 | undefined;
  readonly cellExecutionOrderMap: Readonly<Record<string, number>> | undefined;
  readonly closeMenu: () => void;
}

export function useNotebookExportActions({
  notebook,
  cellExecutionOrderMap,
  closeMenu,
}: UseNotebookExportActionsOptions) {
  const { t } = useTranslation();
  const pushStatusNotice = useUIStore((state) => state.pushStatusNotice);

  const handleExport = useCallback(() => {
    closeMenu();
    if (!notebook) return;
    const result = exportNotebookAsScript(notebook);
    if (result.source.length === 0) {
      pushStatusNotice({ tone: 'info', messageKey: 'notebook.notice.exportEmpty' });
      return;
    }
    try {
      downloadTextFile(result.source, result.suggestedFileName, 'text/plain;charset=utf-8');
      trackNotebookExported('script');
      pushStatusNotice({ tone: 'success', messageKey: 'notebook.notice.exportOk' });
    } catch {
      pushStatusNotice({ tone: 'error', messageKey: 'notebook.notice.exportFailed' });
    }
  }, [closeMenu, notebook, pushStatusNotice]);

  const handleExportIpynb = useCallback(() => {
    closeMenu();
    if (!notebook) return;
    const result = exportNotebookAsIpynb(notebook, {
      executionOrder: cellExecutionOrderMap ?? {},
    });
    try {
      downloadTextFile(
        result.json,
        result.suggestedFileName,
        'application/x-ipynb+json;charset=utf-8'
      );
      trackNotebookExported('ipynb');
      if (result.incompatibleCells.length === 0) {
        pushStatusNotice({ tone: 'success', messageKey: 'notebook.notice.exportIpynbOk' });
        return;
      }
      const visible = result.incompatibleCells
        .slice(0, MAX_INCOMPATIBLE_CELLS_IN_NOTICE)
        .map((cell) =>
          t('notebook.notice.exportIpynbIncompatibleCell', {
            cell: t('notebook.cell.indexLabel', { index: cell.cellNumber }),
            language: languageLabel(cell.language),
          })
        );
      const overflow = result.incompatibleCells.length - visible.length;
      if (overflow > 0) {
        visible.push(t('notebook.notice.exportIpynbIncompatibleMore', { count: overflow }));
      }
      pushStatusNotice({
        tone: 'warning',
        messageKey: 'notebook.notice.exportIpynbIncompatible',
        values: {
          count: result.incompatibleCells.length,
          kernel: result.kernelDisplayName,
          cells: visible.join(', '),
        },
      });
    } catch {
      pushStatusNotice({ tone: 'error', messageKey: 'notebook.notice.exportFailed' });
    }
  }, [cellExecutionOrderMap, closeMenu, notebook, pushStatusNotice, t]);

  const handleExportLinguanb = useCallback(() => {
    closeMenu();
    if (!notebook) return;
    const result = exportNotebookAsLinguanb(notebook, {
      executionOrder: cellExecutionOrderMap ?? {},
    });
    if (!result.ok) {
      pushStatusNotice({
        tone: 'error',
        messageKey: 'notebook.notice.exportTooLarge',
        values: { limit: result.limitKb },
      });
      return;
    }
    void saveOrDownloadLinguanb(result.json, result.suggestedFileName, {
      onOk: () => {
        trackNotebookExported('linguanb');
        pushStatusNotice({
          tone: 'success',
          messageKey: 'notebook.notice.exportLinguanbOk',
        });
      },
      onError: () =>
        pushStatusNotice({ tone: 'error', messageKey: 'notebook.notice.exportFailed' }),
    });
  }, [cellExecutionOrderMap, closeMenu, notebook, pushStatusNotice]);

  return { handleExport, handleExportIpynb, handleExportLinguanb };
}
