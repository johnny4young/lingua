import { useEffect } from 'react';
import type { AppOverlay } from './useGlobalShortcuts';
import { useSettingsStore } from '../stores/settingsStore';
import { useUIStore } from '../stores/uiStore';

/** Sync desktop opt-in global Quick Launcher hotkey on boot and route triggers to Command Palette. */
export function useGlobalQuickLauncher(
  openOverlay: (overlay: Exclude<AppOverlay, 'none'>) => void
): void {
  useEffect(() => {
    const quickLauncher = window.lingua?.quickLauncher;
    if (!quickLauncher || window.lingua?.platform === 'web') return;
    const {
      globalQuickLauncherEnabled,
      globalQuickLauncherShortcut,
      setGlobalQuickLauncherEnabled,
    } = useSettingsStore.getState();
    if (globalQuickLauncherEnabled) {
      void quickLauncher
        .set({
          enabled: true,
          shortcut: globalQuickLauncherShortcut,
        })
        .then((result) => {
          if (!result.ok) {
            setGlobalQuickLauncherEnabled(false);
            useUIStore.getState().pushStatusNotice({
              tone: 'warning',
              messageKey:
                result.reason === 'shortcut-conflict'
                  ? 'settings.quickLauncher.conflictError'
                  : 'settings.quickLauncher.unavailableError',
            });
          }
        })
        .catch(() => {
          setGlobalQuickLauncherEnabled(false);
        });
    }
    return quickLauncher.onOpen(() => {
      openOverlay('palette');
    });
  }, [openOverlay]);
}
