export const GLOBAL_QUICK_LAUNCHER_PRESETS = [
  'CommandOrControl+Shift+Space',
  'CommandOrControl+Alt+L',
  'CommandOrControl+Shift+L',
] as const;

export type GlobalQuickLauncherPreset = (typeof GLOBAL_QUICK_LAUNCHER_PRESETS)[number];

export const DEFAULT_GLOBAL_QUICK_LAUNCHER_SHORTCUT: GlobalQuickLauncherPreset =
  'CommandOrControl+Shift+Space';

export interface GlobalQuickLauncherConfig {
  readonly enabled: boolean;
  readonly shortcut: string;
}

export type GlobalQuickLauncherFailureReason =
  | 'shortcut-conflict'
  | 'invalid-shortcut'
  | 'unavailable';

export interface GlobalQuickLauncherState {
  readonly ok: boolean;
  readonly enabled: boolean;
  readonly shortcut: string | null;
  readonly reason?: GlobalQuickLauncherFailureReason;
}

export interface GlobalQuickLauncherBridge {
  get: () => Promise<GlobalQuickLauncherState>;
  set: (config: GlobalQuickLauncherConfig) => Promise<GlobalQuickLauncherState>;
  onOpen: (callback: () => void) => () => void;
}

const ALLOWED_PRESET_SET: ReadonlySet<string> = new Set(GLOBAL_QUICK_LAUNCHER_PRESETS);

export function isAllowedGlobalQuickLauncherShortcut(value: unknown): value is GlobalQuickLauncherPreset {
  return typeof value === 'string' && ALLOWED_PRESET_SET.has(value);
}

export function sanitizeGlobalQuickLauncherShortcut(value: unknown): GlobalQuickLauncherPreset {
  return isAllowedGlobalQuickLauncherShortcut(value)
    ? value
    : DEFAULT_GLOBAL_QUICK_LAUNCHER_SHORTCUT;
}
