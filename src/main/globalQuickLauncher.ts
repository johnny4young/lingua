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
  // Kept so Settings can show why a boot-time registration did not take.
  let lastFailure: GlobalQuickLauncherState | null = null;

  const unregisterActive = () => {
    if (!activeShortcut || !backend) return;
    try {
      backend.unregister(activeShortcut);
    } catch {
      // Unregistering during shutdown can fail if Electron already tore down shortcuts.
    }
    activeShortcut = null;
  };

  const applyConfig = (
    config: GlobalQuickLauncherConfig,
    onTrigger: () => void
  ): GlobalQuickLauncherState => {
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
  };

  return {
    getState(): GlobalQuickLauncherState {
      return (
        lastFailure ?? {
          ok: true,
          enabled: activeShortcut !== null,
          shortcut: activeShortcut,
        }
      );
    },

    apply(config: GlobalQuickLauncherConfig, onTrigger: () => void): GlobalQuickLauncherState {
      const state = applyConfig(config, onTrigger);
      lastFailure = state.ok ? null : state;
      return state;
    },

    dispose(): void {
      unregisterActive();
      lastFailure = null;
    },
  };
}

export interface QuickLauncherTriggerDeps {
  /** True once a loaded window's renderer has subscribed to the open event. */
  isRendererReady(): boolean;
  hasWindow(): boolean;
  /** Returns whether a main window is now being created. */
  createWindow(): boolean;
  focusWindow(): void;
  sendOpen(): void;
}

export interface QuickLauncherTrigger {
  trigger(): void;
  rendererReady(): void;
  clearPending(): void;
}

/**
 * Routes the hotkey to the palette. On macOS the app outlives its last window,
 * so a trigger without a ready renderer creates the window when none exists and
 * opens the palette once that renderer reports ready.
 */
export function createQuickLauncherTrigger(deps: QuickLauncherTriggerDeps): QuickLauncherTrigger {
  let pendingOpen = false;
  const open = () => {
    deps.focusWindow();
    deps.sendOpen();
  };
  return {
    trigger() {
      if (deps.isRendererReady()) {
        open();
        return;
      }
      // Only wait for a window that is loading or being created, or a later unrelated window would open the palette.
      pendingOpen = deps.hasWindow() || deps.createWindow();
    },
    rendererReady() {
      if (!pendingOpen || !deps.isRendererReady()) return;
      pendingOpen = false;
      open();
    },
    clearPending() {
      pendingOpen = false;
    },
  };
}
