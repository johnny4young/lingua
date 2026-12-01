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
    const { globalQuickLauncherEnabled, globalQuickLauncherShortcut } =
      useSettingsStore.getState();
    // A boot-time failure keeps the opt-in so the next launch retries; only Settings turns it off.
    const warn = (conflict: boolean) =>
      useUIStore.getState().pushStatusNotice({
        tone: 'warning',
        messageKey: conflict
          ? 'settings.quickLauncher.conflictError'
          : 'settings.quickLauncher.unavailableError',
      });
    if (globalQuickLauncherEnabled) {
      void quickLauncher
        .set({
          enabled: true,
          shortcut: globalQuickLauncherShortcut,
        })
        .then((result) => {
          if (!result.ok) warn(result.reason === 'shortcut-conflict');
        })
        .catch(() => warn(false));
    }
    return quickLauncher.onOpen(() => {
      openOverlay('palette');
    });
  }, [openOverlay]);
}
