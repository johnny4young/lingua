import {
  isAllowedGlobalQuickLauncherShortcut,
  type GlobalQuickLauncherConfig,
  type GlobalQuickLauncherState,
} from '../shared/globalQuickLauncher';

export interface GlobalShortcutBackend {
  register(accelerator: string, callback: () => void): boolean;
  unregister(accelerator: string): void;
}

export interface GlobalQuickLauncherController {
  getState(): GlobalQuickLauncherState;
  apply(config: GlobalQuickLauncherConfig, onTrigger: () => void): GlobalQuickLauncherState;
  dispose(): void;
}

export function createGlobalQuickLauncherController(
  backend: GlobalShortcutBackend | null
): GlobalQuickLauncherController {
  let activeShortcut: string | null = null;

  const unregisterActive = () => {
    if (!activeShortcut || !backend) return;
    try {
      backend.unregister(activeShortcut);
    } catch {
      // Unregistering during shutdown can fail if Electron already tore down shortcuts.
    }
    activeShortcut = null;
  };

  return {
    getState(): GlobalQuickLauncherState {
      return {
        ok: true,
        enabled: activeShortcut !== null,
        shortcut: activeShortcut,
      };
    },

    apply(config: GlobalQuickLauncherConfig, onTrigger: () => void): GlobalQuickLauncherState {
      unregisterActive();

      if (!config.enabled) {
        return { ok: true, enabled: false, shortcut: null };
      }

      if (!backend) {
        return {
          ok: false,
          enabled: false,
          shortcut: null,
          reason: 'unavailable',
        };
      }

      if (!isAllowedGlobalQuickLauncherShortcut(config.shortcut)) {
        return {
          ok: false,
          enabled: false,
          shortcut: null,
          reason: 'invalid-shortcut',
        };
      }

      let registered: boolean;
      try {
        registered = backend.register(config.shortcut, onTrigger);
      } catch {
        registered = false;
      }

      if (!registered) {
        return {
          ok: false,
          enabled: false,
          shortcut: null,
          reason: 'shortcut-conflict',
        };
      }

      activeShortcut = config.shortcut;
      return {
        ok: true,
        enabled: true,
        shortcut: activeShortcut,
      };
    },

    dispose(): void {
      unregisterActive();
    },
  };
}
