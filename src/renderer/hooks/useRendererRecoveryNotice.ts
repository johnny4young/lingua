import { useEffect } from 'react';
import { useEditorStore } from '../stores/editorStore';
import { useSettingsStore } from '../stores/settingsStore';
import { useUIStore } from '../stores/uiStore';
import {
  getPendingSessionRestoreTabCount,
  useSessionStore,
} from '../stores/sessionStore';
import { isSafeModeSessionActive } from '../utils/safeBoot';

// Boot restores on its own in `always` mode, and safe mode has its own restore button.
function canRestoreSession(): boolean {
  if (useSettingsStore.getState().restoreSessionMode !== 'ask' || isSafeModeSessionActive()) {
    return false;
  }
  return (
    getPendingSessionRestoreTabCount() > 0 ||
    (useEditorStore.getState().tabs.length === 0 &&
      useSessionStore.getState().savedTabs.length > 0)
  );
}

/** Surfaces a one-shot recovery notice after Electron main auto-reloaded a crashed renderer. */
export function useRendererRecoveryNotice(): void {
  useEffect(() => {
    void window.lingua
      ?.consumeRendererRecovery?.()
      .then(notice => {
        if (!notice) return;
        useUIStore.getState().pushStatusNotice({
          tone: 'warning',
          messageKey:
            notice.reason === 'oom'
              ? 'startup.rendererRecovered.oom'
              : 'startup.rendererRecovered.crashed',
          sticky: true,
          ...(canRestoreSession()
            ? {
                actions: [
                  {
                    labelKey: 'startup.rendererRecovered.restoreAction',
                    onClick: () => {
                      // The tabs may be back already, restored from Start or the palette.
                      if (!canRestoreSession()) return;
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
