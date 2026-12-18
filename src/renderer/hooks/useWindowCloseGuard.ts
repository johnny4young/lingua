import { useEffect } from 'react';
import { getActiveAppLanguage, translateAppCommon } from '../i18n';
import { stagedRowEdits } from '../runtime/sqlStagedEdits';
import { useEditorStore } from '../stores/editorStore';
import { flushNotebookDocumentDrafts } from '../stores/notebookDocumentDrafts';

/**
 * Intercepts desktop window-close requests so staged SQL edits and dirty tabs
 * are confirmed, saved, or discarded before forcing close, or canceled cleanly.
 */
export function useWindowCloseGuard(): void {
  useEffect(() => {
    if (!window.lingua?.onBeforeClose) {
      return;
    }

    let closeInFlight = false;

    return window.lingua.onBeforeClose(() => {
      if (closeInFlight) return;
      closeInFlight = true;

      let handedToAsync = false;
      try {
        const staged = stagedRowEdits();
        if (
          staged &&
          !window.confirm(
            translateAppCommon('sqlWorkspace.edits.leaveConfirm', { count: staged.count })
          )
        ) {
          window.lingua.cancelClose?.();
          return;
        }
        for (const tab of useEditorStore.getState().tabs) flushNotebookDocumentDrafts(tab.id);
        const { tabs } = useEditorStore.getState();
        const dirtyTabs = tabs.filter(tab => tab.isDirty);

        if (dirtyTabs.length === 0) {
          window.lingua.forceClose();
          return;
        }

        handedToAsync = true;
        void (async () => {
          let closed = false;
          try {
            const response = await window.lingua.confirmClose(
              dirtyTabs.map(tab => tab.name),
              getActiveAppLanguage()
            );

            if (response === 0) {
              const { saveTabsBeforeQuit } = await import('../stores/saveTabsBeforeQuit');
              if (await saveTabsBeforeQuit(dirtyTabs.map(tab => tab.id))) {
                closed = true;
                window.lingua.forceClose();
              } else {
                window.lingua.cancelClose?.();
              }
            } else if (response === 1) {
              const { discardDirtyFileDraftsBeforeQuit } = await import('../stores/saveTabsBeforeQuit');
              discardDirtyFileDraftsBeforeQuit(dirtyTabs.map(tab => tab.id));
              closed = true;
              window.lingua.forceClose();
            } else {
              window.lingua.cancelClose?.();
            }
          } catch {
            if (!closed) {
              window.lingua.cancelClose?.();
            }
          } finally {
            closeInFlight = false;
          }
        })();
      } catch {
        window.lingua.cancelClose?.();
      } finally {
        if (!handedToAsync) {
          closeInFlight = false;
        }
      }
    });
  }, []);
}
