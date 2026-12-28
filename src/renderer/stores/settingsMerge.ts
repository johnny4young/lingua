import { sanitizeRustEditionPreference } from '../../shared/rustEdition';
import { sanitizeRubyWasmVersion } from '../../shared/rubyWasmVersion';
import type { SettingsState } from '../types/settings';
import { currentEffectiveTier } from './licenseSelectors';
import { sanitizeGlobalQuickLauncherShortcut } from '../../shared/globalQuickLauncher';
import { sanitizePolicySettings } from './settingsPolicySanitizer';
import { systemEditorTheme } from '../utils/appTheme';
import {
  DEFAULT_KEYMAP_PRESET_ID,
  findKeymapPreset,
  isKnownKeymapPresetId,
} from '../data/keymapPresets';
import {
  DEFAULT_THEME_PACK_ID,
  findThemePack,
  isKnownThemePackId,
  themePackAppearanceMatchesSettings,
} from '../data/themePacks';
import { isRuntimeModeImplemented } from '../../shared/runtimeModes';
import {
  defaultRuntimeTimeoutPresetSeed,
  type RuntimeTimeoutPreset,
} from '../../shared/runtimeTimeoutPresets';
import { type WorkflowMode } from '../../shared/workflowMode';
import { sanitizeBrowserPreviewRefreshInterval } from '../../shared/browserPreviewRefresh';
import { SCRATCHPAD_AUTO_LOG_DEFAULT_SEED, WORKFLOW_MODE_DEFAULT_SEED, CLASSIC_APPEARANCE } from './settingsDefaults';
import {
  hasOwn,
  isAppLanguage,
  resolveInlineLintByLanguage,
  sanitizeDiscoverabilityPreferences,
  sanitizeRuntimeTimeoutPresets,
  sanitizeScorecardPlatform,
  sanitizeScratchpadAutoLog,
  sanitizeSensitiveHttpHeaders,
  sanitizeShortcutOverrides,
  sanitizeSqlQueryTimeoutMs,
  sanitizeSqlRowDisplayLimit,
  sanitizeWorkflowModeDefaults,
  shortcutOverridesEqual,
} from './settingsSanitizers';

/**
 * `lingua-settings` rehydrate sanitizer, extracted from
 * `settingsStore.ts`. Treats localStorage as tamper-controlled input and
 * narrows every persisted value before it reaches UI, runtime, or telemetry.
 * Pure except for the tier read that selects the dependency-detection default.
 */
export function settingsMerge(
  persistedState: unknown,
  currentState: SettingsState
): SettingsState {
  const persisted =
    persistedState && typeof persistedState === 'object'
      ? { ...(persistedState as Partial<SettingsState> & Record<string, unknown>) }
      : undefined;
  // Retired keys must not be revived by old localStorage snapshots. Keep the
  // rest of that snapshot intact; the next partialized write drops these keys.
  if (persisted) {
    delete persisted.importPreviewClipboardOnFocusConsent;
    delete persisted.showVariableInspectorByDefault;
  }
  const merged = {
    ...currentState,
    ...(persisted ? CLASSIC_APPEARANCE : {}),
    ...persisted,
  };
  const hasSnapshotPreference =
    persisted != null && hasOwn(persisted, 'executionHistorySnapshotEnabled');
  const executionHistorySnapshotEnabled =
    typeof persisted?.executionHistorySnapshotEnabled === 'boolean'
      ? persisted.executionHistorySnapshotEnabled
      : hasSnapshotPreference
        ? false
        : currentState.executionHistorySnapshotEnabled;
  // Corrupted or missing dependency-detection values
  // fall back to the tier-aware default instead of silently disabling Pro UI.
  const dependencyDetectionEnabled =
    typeof persisted?.dependencyDetectionEnabled === 'boolean'
      ? persisted.dependencyDetectionEnabled
      : currentEffectiveTier() === 'free'
        ? false
        : currentState.dependencyDetectionEnabled;
  const hasNativeExecutionAcknowledgement =
    persisted != null && hasOwn(persisted, 'nativeExecutionAcknowledged');
  const nativeExecutionAcknowledged =
    typeof persisted?.nativeExecutionAcknowledged === 'boolean'
      ? persisted.nativeExecutionAcknowledged
      : hasNativeExecutionAcknowledgement
        ? false
        : currentState.nativeExecutionAcknowledged;
  const shortcutOverrides = sanitizeShortcutOverrides(merged.shortcutOverrides);
  const requestedKeymapPreset = isKnownKeymapPresetId(merged.keymapPreset)
    ? merged.keymapPreset
    : DEFAULT_KEYMAP_PRESET_ID;
  const normalizedKeymapPreset =
    requestedKeymapPreset === DEFAULT_KEYMAP_PRESET_ID
      ? DEFAULT_KEYMAP_PRESET_ID
      : shortcutOverridesEqual(
            shortcutOverrides,
            findKeymapPreset(requestedKeymapPreset)?.overrides ?? {}
          )
        ? requestedKeymapPreset
        : DEFAULT_KEYMAP_PRESET_ID;
  const requestedThemePack = isKnownThemePackId(merged.themePack)
    ? merged.themePack
    : DEFAULT_THEME_PACK_ID;
  // Sanitize the user's sensitive header allowlist on
  // rehydrate (drop non-strings, empties, >100 chars, baseline names,
  // case-insensitive dupes).
  const sanitizedSensitiveHttpHeaders = sanitizeSensitiveHttpHeaders(
    merged.sensitiveHttpHeaders
  );
  // Sanitize SQL workspace prefs on rehydrate.
  // Closed-enum values fall back to defaults on drift.
  const sanitizedSqlRowDisplayLimit = sanitizeSqlRowDisplayLimit(
    merged.sqlWorkspaceRowDisplayLimit
  );
  const sanitizedSqlQueryTimeoutMs = sanitizeSqlQueryTimeoutMs(
    merged.sqlWorkspaceQueryTimeoutMs
  );
  const normalizedThemePack =
    requestedThemePack === DEFAULT_THEME_PACK_ID
      ? DEFAULT_THEME_PACK_ID
      : themePackAppearanceMatchesSettings(
            {
              theme: merged.theme,
              editorTheme: merged.editorTheme,
              fontFamily: merged.fontFamily,
              fontSize: merged.fontSize,
              layoutPreset: merged.layoutPreset,
            },
            findThemePack(requestedThemePack)?.appearance ?? {
              theme: currentState.theme === 'light' ? 'light' : 'dark',
              editorTheme: currentState.editorTheme,
              fontFamily: currentState.fontFamily,
              fontSize: currentState.fontSize,
              layoutPreset: currentState.layoutPreset,
            }
          )
        ? requestedThemePack
        : DEFAULT_THEME_PACK_ID;

  // Guard `defaultRuntimeMode` on rehydrate the same
  // way `setDefaultRuntimeMode` does at runtime. A tampered localStorage
  // entry with an unimplemented or unknown string would otherwise
  // survive into the live store and surface a broken Select in Settings.
  const normalizedDefaultRuntimeMode =
    typeof merged.defaultRuntimeMode === 'string' &&
    isRuntimeModeImplemented(merged.defaultRuntimeMode as never)
      ? merged.defaultRuntimeMode
      : currentState.defaultRuntimeMode;
  // Sanitize the persisted defaults
  // map and seed any missing Scratchpad-language keys so the
  // Settings UI surfaces a populated row on upgrade. The
  // user's prior overrides win over the seed; the seed only
  // fills BLANK slots.
  const sanitizedWorkflowDefaults = sanitizeWorkflowModeDefaults(
    merged.workflowModeDefaultsByLanguage
  );
  const seededWorkflowDefaults: Record<string, WorkflowMode> = {
    ...WORKFLOW_MODE_DEFAULT_SEED,
    ...sanitizedWorkflowDefaults,
  };
  // Sanitize the auto-log map the same way the
  // workflow defaults are sanitized + seeded on rehydrate. A
  // tampered persisted entry never survives into the live store
  // and missing keys use the current Scratchpad-on defaults.
  const sanitizedAutoLog = sanitizeScratchpadAutoLog(
    merged.scratchpadAutoLogByLanguage
  );
  const seededAutoLog: Record<string, boolean> = {
    ...SCRATCHPAD_AUTO_LOG_DEFAULT_SEED,
    ...sanitizedAutoLog,
  };
  const firstWorkflowModeSwitchAcknowledged =
    typeof merged.firstWorkflowModeSwitchAcknowledged === 'boolean'
      ? merged.firstWorkflowModeSwitchAcknowledged
      : currentState.firstWorkflowModeSwitchAcknowledged;
  const showStdinPanel = typeof merged.showStdinPanel === 'boolean' ? merged.showStdinPanel : currentState.showStdinPanel;
  const variableInspectorSurface: 'floating' | 'bottom' =
    merged.variableInspectorSurface === 'floating' ||
    merged.variableInspectorSurface === 'bottom'
      ? merged.variableInspectorSurface
      : currentState.variableInspectorSurface;
  // Sanitize + seed the per-language preset
  // map. Tampered tokens never survive; missing language keys
  // fall back to the language default seed so the Settings UI
  // always shows a row for every supported language.
  const sanitizedTimeoutPresets = sanitizeRuntimeTimeoutPresets(
    merged.runtimeTimeoutPresetByLanguage
  );
  const seededTimeoutPresets: Record<string, RuntimeTimeoutPreset> = {
    ...defaultRuntimeTimeoutPresetSeed(),
    ...sanitizedTimeoutPresets,
  };
  const showTimeoutCountdown =
    typeof merged.showTimeoutCountdown === 'boolean'
      ? merged.showTimeoutCountdown
      : currentState.showTimeoutCountdown;
  // Same guard as the boolean above. Anything
  // outside the closed enum (`auto` / `system` / `wasm`) gets
  // mapped back to the seed.
  const rubyRuntimePreference: 'auto' | 'system' | 'wasm' =
    merged.rubyRuntimePreference === 'auto' ||
    merged.rubyRuntimePreference === 'system' ||
    merged.rubyRuntimePreference === 'wasm'
      ? merged.rubyRuntimePreference
      : currentState.rubyRuntimePreference;
  // Sanitize the onboarding choreography flags.
  // Tampered entries (null, string, undefined) fall back to the
  // initial `false` so the user always sees the welcome flow
  // exactly once. The seed-version tracker also defaults to 0
  // so any non-finite persisted value re-arms the seed.
  const hasCompletedOnboardingWelcome =
    typeof merged.hasCompletedOnboardingWelcome === 'boolean'
      ? merged.hasCompletedOnboardingWelcome
      : currentState.hasCompletedOnboardingWelcome;
  const hasCompletedOnboardingFirstRun =
    typeof merged.hasCompletedOnboardingFirstRun === 'boolean'
      ? merged.hasCompletedOnboardingFirstRun
      : currentState.hasCompletedOnboardingFirstRun;
  const hasCompletedOnboardingFirstSnippet =
    typeof merged.hasCompletedOnboardingFirstSnippet === 'boolean'
      ? merged.hasCompletedOnboardingFirstSnippet
      : currentState.hasCompletedOnboardingFirstSnippet;
  const onboardingWelcomeSeedVersion =
    typeof merged.onboardingWelcomeSeedVersion === 'number' &&
    Number.isFinite(merged.onboardingWelcomeSeedVersion) &&
    merged.onboardingWelcomeSeedVersion >= 0
      ? Math.floor(merged.onboardingWelcomeSeedVersion)
      : currentState.onboardingWelcomeSeedVersion;
  // Closed enum guard so tampered localStorage never bypasses clipboard opt-in.
  const capsuleImportClipboardOnFocusConsent: 'unset' | 'granted' | 'declined' =
    merged.capsuleImportClipboardOnFocusConsent === 'granted' ||
    merged.capsuleImportClipboardOnFocusConsent === 'declined' ||
    merged.capsuleImportClipboardOnFocusConsent === 'unset'
      ? merged.capsuleImportClipboardOnFocusConsent
      : 'unset';
  const restoreSessionMode: SettingsState['restoreSessionMode'] =
    merged.restoreSessionMode === 'never' ||
    merged.restoreSessionMode === 'ask' ||
    merged.restoreSessionMode === 'always'
      ? merged.restoreSessionMode
      : 'ask';
  return {
    ...merged,
    // Resync before first render so System never paints the last session's polarity.
    ...(merged.theme === 'system' ? { editorTheme: systemEditorTheme(merged.editorTheme) } : {}),
    restoreSessionMode,
    languageScorecardPlatform: sanitizeScorecardPlatform(merged.languageScorecardPlatform),
    hasCompletedOnboardingWelcome,
    hasCompletedOnboardingFirstRun,
    hasCompletedOnboardingFirstSnippet,
    onboardingWelcomeSeedVersion,
    language: isAppLanguage(merged.language) ? merged.language : currentState.language,
    ...sanitizeDiscoverabilityPreferences(merged, currentState),
    executionHistorySnapshotEnabled,
    dependencyDetectionEnabled,
    nativeExecutionAcknowledged,
    shortcutOverrides,
    keymapPreset: normalizedKeymapPreset,
    themePack: normalizedThemePack,
    defaultRuntimeMode: normalizedDefaultRuntimeMode,
    isolateJsRunnerProcess: typeof merged.isolateJsRunnerProcess === 'boolean' ? merged.isolateJsRunnerProcess : currentState.isolateJsRunnerProcess,
    workflowModeDefaultsByLanguage: seededWorkflowDefaults,
    scratchpadAutoLogByLanguage: seededAutoLog,
    browserPreviewRefreshIntervalMs: sanitizeBrowserPreviewRefreshInterval(
      merged.browserPreviewRefreshIntervalMs
    ),
    inlineLintEnabledByLanguage: resolveInlineLintByLanguage(merged.inlineLintEnabledByLanguage),
    showStdinPanel,
    showStatusBar: typeof merged.showStatusBar === 'boolean' ? merged.showStatusBar : currentState.showStatusBar,
    smartPasteDetectionEnabled: typeof merged.smartPasteDetectionEnabled === 'boolean' ? merged.smartPasteDetectionEnabled : currentState.smartPasteDetectionEnabled,
    variableInspectorSurface,
    runtimeTimeoutPresetByLanguage: seededTimeoutPresets,
    showTimeoutCountdown,
    showLineTiming: typeof merged.showLineTiming === 'boolean' ? merged.showLineTiming : currentState.showLineTiming,
    rubyRuntimePreference,
    rubyWasmVersion: sanitizeRubyWasmVersion(merged.rubyWasmVersion),
    rustEdition: sanitizeRustEditionPreference(merged.rustEdition),
    firstWorkflowModeSwitchAcknowledged,
    sensitiveHttpHeaders: sanitizedSensitiveHttpHeaders,
    httpAllowPrivateHosts: merged.httpAllowPrivateHosts === true,
    ...sanitizePolicySettings(merged),
    sqlWorkspaceRowDisplayLimit: sanitizedSqlRowDisplayLimit,
    sqlWorkspaceQueryTimeoutMs: sanitizedSqlQueryTimeoutMs,
    sqlWorkspaceInstantPreview: merged.sqlWorkspaceInstantPreview !== false,
    sqlWorkspacePersistTables: merged.sqlWorkspacePersistTables === true, // OPFS: coerce to boolean on rehydrate
    runLedgerEnabled: merged.runLedgerEnabled === true, // Coerce to boolean on rehydrate
    notebookDefaultCellLanguage: merged.notebookDefaultCellLanguage === 'typescript' ? 'typescript' : 'javascript', // Only the runnable pair; anything else falls back to JS
    capsuleImportClipboardOnFocusConsent,
    globalQuickLauncherEnabled: merged.globalQuickLauncherEnabled === true,
    globalQuickLauncherShortcut: sanitizeGlobalQuickLauncherShortcut(merged.globalQuickLauncherShortcut),
    searchIncludeGitIgnored: merged.searchIncludeGitIgnored === true,
  };
}
