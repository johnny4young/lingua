import { useEffect } from 'react';
import { useEditorStore } from '../stores/editorStore';
import { useSettingsStore } from '../stores/settingsStore';
import { useUIStore } from '../stores/uiStore';
import {
  getPendingSessionRestoreTabCount,
  useSessionStore,
} from '../stores/sessionStore';

/** Surfaces a one-shot recovery notice after Electron main auto-reloaded a crashed renderer. */
export function useRendererRecoveryNotice(): void {
  useEffect(() => {
    void window.lingua
      ?.consumeRendererRecovery?.()
      .then(notice => {
        if (!notice) return;
        const restoreMode = useSettingsStore.getState().restoreSessionMode;
        const canRestore =
          restoreMode !== 'never' &&
          (getPendingSessionRestoreTabCount() > 0 ||
            (useEditorStore.getState().tabs.length === 0 &&
              useSessionStore.getState().savedTabs.length > 0));
        useUIStore.getState().pushStatusNotice({
          tone: 'warning',
          messageKey:
            notice.reason === 'oom'
              ? 'startup.rendererRecovered.oom'
              : 'startup.rendererRecovered.crashed',
          sticky: true,
          ...(canRestore
            ? {
                actions: [
                  {
                    labelKey: 'startup.rendererRecovered.restoreAction',
                    onClick: () => {
                      void useSessionStore.getState().restoreSession();
                    },
                  },
                ],
              }
            : {}),
        });
      })
      .catch(() => {});
  }, []);
}
