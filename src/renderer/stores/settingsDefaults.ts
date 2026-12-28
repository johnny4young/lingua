import type { SettingsState } from '../types/settings';
import type { WorkflowMode } from '../../shared/workflowMode';
import { BASELINE_SENSITIVE_HEADERS } from '../../shared/httpSensitiveHeaders';
import { DEFAULT_KEYMAP_PRESET_ID } from '../data/keymapPresets';
import {
  CLASSIC_EDITOR_FONT_FAMILY,
  INK_THEME_PACK_ID,
  RECURSIVE_MONO_FONT_FAMILY,
} from '../data/themePacks';
import { defaultRuntimeTimeoutPresetSeed } from '../../shared/runtimeTimeoutPresets';
import { DEFAULT_BROWSER_PREVIEW_REFRESH_INTERVAL } from '../../shared/browserPreviewRefresh';
import { DEFAULT_RUN_POLICY_BY_GROUP } from '../../shared/runPolicy';
import { DEFAULT_GLOBAL_QUICK_LAUNCHER_SHORTCUT } from '../../shared/globalQuickLauncher';
import { DEFAULT_NETWORK_POLICY } from '../../shared/networkPolicy';
import { DEFAULT_RUBY_WASM_VERSION } from '../../shared/rubyWasmVersion';
import { isStorageEphemeral } from '../utils/ephemeralStorage';

/**
 * Settings seed constants + the initial-state factory, extracted
 * verbatim from `settingsStore.ts`. Pure data (plus the derived language-set
 * lookups the sanitizers consult). Leaf module — depends only on the shared
 * defaults it references, never on the store, sanitizers, or action factories.
 */

const DEFAULT_EDITOR_FONT_FAMILY = RECURSIVE_MONO_FONT_FAMILY;

/**
 * Appearance a stored settings snapshot falls back to for fields it lacks:
 * Ink is for installs with no stored settings, never a silent move for others.
 */
export const CLASSIC_APPEARANCE = {
  theme: 'dark',
  editorTheme: 'lingua-dark',
  fontFamily: CLASSIC_EDITOR_FONT_FAMILY,
} as const;

/**
 * Seeded defaults surfaced in Settings → Editor
 * the first time the user reaches a build with per-language defaults. Without this seed,
 * a fresh install (no persisted defaults) would resolve every new tab
 * via the shared `defaultWorkflowMode` helper and the Settings rows
 * would look unset — making the per-language defaults feature
 * invisible.
 *
 * Sparse on purpose: every key here matches the language whose default
 * mode the shared helper already returns. The override is observably
 * a no-op until the user changes it, but the Settings row now shows
 * the chosen value as the active selection rather than "unset".
 */
export const WORKFLOW_MODE_DEFAULT_SEED: Record<string, WorkflowMode> = {
  javascript: 'scratchpad',
  typescript: 'scratchpad',
  python: 'scratchpad',
};

export const SETTINGS_WORKFLOW_MODE_LANGUAGE_SET: ReadonlySet<string> = new Set(
  Object.keys(WORKFLOW_MODE_DEFAULT_SEED)
);

/**
 * Default seed for the bare-expression auto-log mode.
 * Scratchpad worker languages default ON: inline expression feedback is the
 * defining behavior of Scratchpad, while Run and Debug remain manual/quiet.
 * Users can still disable a language default or one tab explicitly.
 */
export const SCRATCHPAD_AUTO_LOG_DEFAULT_SEED: Record<string, boolean> = {
  javascript: true,
  typescript: true,
  python: true,
};

export const SETTINGS_AUTO_LOG_LANGUAGE_SET: ReadonlySet<string> = new Set(
  Object.keys(SCRATCHPAD_AUTO_LOG_DEFAULT_SEED)
);

/**
 * per-language inline-lint defaults. implementation covers JS/TS only and
 * ships ON: Monaco's built-in TS/JS diagnostics are already live, so the
 * default preserves today's behavior while giving users a per-language off
 * switch. Other languages are added here when their lint lands .
 */
export const INLINE_LINT_DEFAULT_SEED: Record<string, boolean> = {
  javascript: true,
  typescript: true,
};

export const SETTINGS_INLINE_LINT_LANGUAGE_SET: ReadonlySet<string> = new Set(
  Object.keys(INLINE_LINT_DEFAULT_SEED)
);

/**
 * platform-aware default for the persistent status-bar toggle.
 * ON for the desktop shell (where the chrome echoes a native IDE) and OFF
 * for web (keep the lighter browser canvas quiet by default). Mirrors the
 * platform probe in `runtime/execute/recordRunHistory.ts` but guards `window` so it stays
 * safe in non-DOM test contexts (returns `false` when window / lingua absent).
 */
export function defaultShowStatusBar(): boolean {
  const platform = (
    globalThis as { window?: { lingua?: { platform?: string } } }
  ).window?.lingua?.platform;

  return Boolean(platform && platform !== 'web');
}

export const APP_LANGUAGES = ['system', 'en', 'es'] as const;

export const MAX_TOKENS_PER_COMBO = 5;
export const MAX_COMBOS_PER_SHORTCUT = 4;

/**
 * Lowercased baseline list. Used by
 * `addSensitiveHttpHeader` / `removeSensitiveHttpHeader` to refuse
 * dedup-against-baseline + immutable-baseline operations, and by the
 * rehydrate sanitizer to drop baseline names from the persisted delta.
 */
export const BASELINE_SENSITIVE_HEADERS_LC: ReadonlySet<string> = new Set(
  BASELINE_SENSITIVE_HEADERS
);

/**
 * The DATA (non-action) fields of the settings store at first boot. Extracted
 * so the assembly point stays pure wiring. The `satisfies Partial<SettingsState>`
 * validates every field against the live type while preserving the literal
 * types; completeness (no missing field) is enforced by the `create<SettingsState>`
 * assembly once the action factories are spread alongside this.
 */
export function createInitialSettingsState() {
  return {
    theme: 'dark',
    editorTheme: 'lingua-ink',
    fontSize: 14,
    fontFamily: DEFAULT_EDITOR_FONT_FAMILY,
    wordWrap: false,
    minimap: false,
    layoutPreset: 'horizontal',
    maxLoopIterations: 10_000,
    restoreSessionMode: 'ask',
    languageScorecardPlatform: 'all',
    formatOnSave: false,
    searchIncludeGitIgnored: false,
    // Smart paste detection ships ON: pasting a share-link, capsule,
    // cURL, stack frame, or large JSON offers an import action. Cmd+Shift+V and
    // this toggle both bypass it.
    smartPasteDetectionEnabled: true,
    vimMode: false,
    nativeExecutionAcknowledged: false,
    executionHistorySnapshotEnabled: true,
    telemetryConsent: 'unset',
    utilitiesClipboardOnFocusConsent: 'unset',
    // capsule-import clipboard auto-detect
    // opt-in. Sticky three-state mirror of the utilities consent.
    capsuleImportClipboardOnFocusConsent: 'unset',
    // Master toggle for dependency detection +
    // the bottom-panel Dependencies tab. The rehydrate merge
    // applies the tier-aware default when the persisted state
    // has no preference yet (Free → false, every other tier → true).
    // Once the user persists a choice via the setter, that choice
    // survives across reloads.
    dependencyDetectionEnabled: true,
    // Only `worker` is implemented today;
    // the setter rejects anything else, so this stays a constant
    // initial value from before the desktop Node backend landed.
    defaultRuntimeMode: 'worker',
    isolateJsRunnerProcess: true,
    // per-language workflow defaults. Initial
    // value is the seed; the merge function preserves user
    // overrides on rehydrate and seeds missing keys.
    workflowModeDefaultsByLanguage: { ...WORKFLOW_MODE_DEFAULT_SEED },
    // per-language auto-log defaults for every
    // Scratchpad worker runner. Inline feedback is on by default;
    // Settings and per-tab overrides remain the explicit opt-out.
    scratchpadAutoLogByLanguage: { ...SCRATCHPAD_AUTO_LOG_DEFAULT_SEED },
    // Browser preview follows the fast 300 ms live-refresh
    // path by default. Users can choose Off or 1 s in Settings, while a
    // first-line magic comment overrides the value for one tab.
    browserPreviewRefreshIntervalMs:
      DEFAULT_BROWSER_PREVIEW_REFRESH_INTERVAL,
    runPolicyByGroup: { ...DEFAULT_RUN_POLICY_BY_GROUP },
    inlineLintEnabledByLanguage: { ...INLINE_LINT_DEFAULT_SEED },
    // bottom-panel `stdin` tab is offered
    // by default. The user can hide it from Settings → Editor;
    // disabling the tab does NOT clear per-tab `stdinBuffer`
    // values so re-enabling the tab restores the existing input.
    showStdinPanel: true,
    // Persistent bottom status bar. Default ON desktop / OFF web
    // via the platform probe; the merge function preserves a persisted
    // choice across reloads.
    showStatusBar: defaultShowStatusBar(),
    // Variables live in the results dock; migration v4 moves existing
    // installs once and the floating card stays one setting away.
    variableInspectorSurface: 'bottom',
    // per-language run-time preset. Seed honors
    // the legacy hardcoded DEFAULT_TIMEOUT per runner
    // (JS / TS / Go = 30 s = `normal`; Python = 120 s = `long`).
    // Rust is intentionally absent — its desktop kill path is in
    // main and unchanged.
    runtimeTimeoutPresetByLanguage: defaultRuntimeTimeoutPresetSeed(),
    // Countdown pill in the results dock
    // header while a run is in flight. Default OFF so the panel
    // stays quiet by default.
    showTimeoutCountdown: false,
    showLineTiming: false,
    // Base scope depth is 1. Settings →
    // Editor lets the user bump it (max enforced renderer-side by
    // `MAX_SCOPE_DEPTH`).
    variableInspectorScopeDepth: 1,
    // Ruby runtime preference. `auto` is the
    // friendliest default (system when detected, WASM otherwise).
    // Sanitization in the rehydrate handler maps tampered values
    // back to this seed.
    rubyRuntimePreference: 'auto',
    rubyWasmVersion: DEFAULT_RUBY_WASM_VERSION,
    rustEdition: 'auto',
    // Node first-run trust notice flag.
    // Defaults `false`; flipped to `true` after the first
    // successful Node-mode run.
    nodeRunnerFirstRunNoticeShown: false,
    // onboarding-toast acknowledgement.
    firstWorkflowModeSwitchAcknowledged: false,
    // Three persisted one-shot flags driving the
    // onboarding choreography. All default `false` so a fresh
    // install sees the full sequence; `hasCompletedOnboardingWelcome`
    // is also gated by `onboardingWelcomeSeedVersion` so a
    // version bump re-arms the seed even for existing users.
    hasCompletedOnboardingWelcome: false,
    // Blocked storage forgets these on reload, so they would repeat on every load.
    hasCompletedOnboardingFirstRun: isStorageEphemeral(),
    hasCompletedOnboardingFirstSnippet: isStorageEphemeral(),
    // seed-version tracker. When the value persisted
    // here is strictly less than `SEEDED_SCRATCHPAD_VERSION` from
    // `src/renderer/onboarding/seedScratchpad.ts`, the choreography
    // hook re-seeds the welcome tab even though the welcome flag is
    // already `true`. Default `0` so first-install users get version
    // `1` immediately.
    onboardingWelcomeSeedVersion: 0,
    language: 'system',
    lastSeenVersion: null,
    whatsNewNotificationsEnabled: true,
    contextualHintsEnabled: true,
    hasCompletedTour: false,
    suppressTourAutoStart: isStorageEphemeral(),
    shortcutOverrides: {},
    keymapPreset: DEFAULT_KEYMAP_PRESET_ID,
    themePack: INK_THEME_PACK_ID,
    // Sensitive HTTP header allowlist. Initial
    // state is empty (the baseline list in
    // `BASELINE_SENSITIVE_HEADERS` is always applied additively at
    // redaction time). Users add via Settings → Privacy → Sensitive
    // HTTP headers.
    sensitiveHttpHeaders: [],
    httpAllowPrivateHosts: false,
    networkFromRunningCode: DEFAULT_NETWORK_POLICY,
    // SQL grid page size and default timeout; `MAX_QUERY_TIMEOUT_MS` (5 min) still bounds the timeout.
    sqlWorkspaceRowDisplayLimit: 1000,
    sqlWorkspaceQueryTimeoutMs: 30_000,
    sqlWorkspaceInstantPreview: true,
    // Off by default; the SQL workspace is
    // an in-memory scratchpad unless the user opts into persistence.
    sqlWorkspacePersistTables: false,
    sqlWorkspaceLocalEngine: 'native',
    // The Run Ledger is opt-in; nothing is recorded until the
    // user flips the Privacy toggle.
    runLedgerEnabled: false,
    // New notebook code cells default to JS.
    notebookDefaultCellLanguage: 'javascript',
    // Opt-in desktop global hotkey — off by default so Lingua never grabs OS shortcuts unasked.
    globalQuickLauncherEnabled: false,
    globalQuickLauncherShortcut: DEFAULT_GLOBAL_QUICK_LAUNCHER_SHORTCUT,
  } satisfies Partial<SettingsState>;
}
