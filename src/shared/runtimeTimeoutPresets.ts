/**
 * Shared timeout-preset enum + resolver.
 *
 * Lives in `src/shared/` so the renderer Settings UI, every runner,
 * the telemetry validators (renderer + update-server mirror), and
 * tests can import a single source of truth.
 *
 * Preset semantics:
 *
 * - `quick` — 5 s. For tight REPL exploration on JS / TS / Go where
 *   you want a runaway loop killed fast.
 * - `normal` — 30 s. The historical default for JS / TS / Go.
 * - `long` — 120 s. The default for Python (whose bootstrap +
 *   numerical workloads tend to take longer than JS) and a useful
 *   step up for everyone else.
 * - `extended` — 300 s. For deliberately long runs.
 *
 * The resolver is intentionally language-aware so we can keep the
 * Python default at `long` without hardcoding the number anywhere
 * else; the same map answers "how many ms for (language, preset)?"
 * for every caller.
 */
export const RUNTIME_TIMEOUT_PRESETS = [
  'quick',
  'normal',
  'long',
  'extended',
] as const;

export type RuntimeTimeoutPreset = (typeof RUNTIME_TIMEOUT_PRESETS)[number];

export const RUNTIME_TIMEOUT_PRESET_VALUES = new Set<string>(
  RUNTIME_TIMEOUT_PRESETS
);

const PRESET_MS: Record<RuntimeTimeoutPreset, number> = {
  quick: 5_000,
  normal: 30_000,
  long: 120_000,
  extended: 300_000,
};

/**
 * Languages whose run-time preset wires through. Rust
 * (desktop child-process kill in main) and the LSP-only entries are
 * intentionally out. Ruby joined once the @ruby/wasm-wasi
 * web runner shipped; the preset list drives the Settings UI rows so a
 * runnable web language must enroll or its row disappears.
 */
export const RUNTIME_TIMEOUT_SUPPORTED_LANGUAGES = [
  'javascript',
  'typescript',
  'python',
  'go',
  'ruby',
] as const;

export type RuntimeTimeoutSupportedLanguage =
  (typeof RUNTIME_TIMEOUT_SUPPORTED_LANGUAGES)[number];

export const RUNTIME_TIMEOUT_SUPPORTED_LANGUAGE_SET = new Set<string>(
  RUNTIME_TIMEOUT_SUPPORTED_LANGUAGES
);

/**
 * Per-language default preset. Mirrors the legacy hardcoded
 * `DEFAULT_TIMEOUT` constants:
 *   javascript / typescript / go → 30 s → `normal`
 *   python                       → 60 s baseline → bumped to `long`
 *                                  (closer to the old value than
 *                                  `normal` and gives Pyodide-heavy
 *                                  workloads breathing room).
 */
const RUNTIME_TIMEOUT_DEFAULT_PRESET: Record<
  RuntimeTimeoutSupportedLanguage,
  RuntimeTimeoutPreset
> = {
  javascript: 'normal',
  typescript: 'normal',
  python: 'long',
  go: 'normal',
  // Ruby's @ruby/wasm-wasi boot is comparable to
  // Pyodide's first run (~1-2s WASM compile), but per-run user code
  // is closer to Go's interpreted shape than to Python's numerical
  // workloads. `normal` (30s) matches what other web-WASM runtimes
  // settle on for first-pass scripts.
  ruby: 'normal',
};

export function isRuntimeTimeoutPreset(
  value: unknown
): value is RuntimeTimeoutPreset {
  return typeof value === 'string' && RUNTIME_TIMEOUT_PRESET_VALUES.has(value);
}

export function isRuntimeTimeoutSupportedLanguage(
  value: unknown
): value is RuntimeTimeoutSupportedLanguage {
  return (
    typeof value === 'string' &&
    RUNTIME_TIMEOUT_SUPPORTED_LANGUAGE_SET.has(value)
  );
}

export function defaultRuntimeTimeoutPreset(
  language: string
): RuntimeTimeoutPreset {
  if (isRuntimeTimeoutSupportedLanguage(language)) {
    return RUNTIME_TIMEOUT_DEFAULT_PRESET[language];
  }
  return 'normal';
}

/** Max 32-bit signed delay accepted by setTimeout before Chromium/Node clamp to 1ms. */
const MAX_SETTIMEOUT_MS = 2_147_483_647;

export interface ResolvedRunnerTimeout {
  timeoutMs: number;
  timeoutPreset: RuntimeTimeoutPreset | 'override';
}

function isValidTimeoutOverride(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

/** Return the first finite non-negative timeout override in priority order. */
export function firstValidTimeoutOverride(
  ...candidates: ReadonlyArray<unknown>
): number | undefined {
  for (const candidate of candidates) {
    if (isValidTimeoutOverride(candidate)) return candidate;
  }
  return undefined;
}

/**
 * Resolve a runner deadline from an explicit finite non-negative override or
 * the per-language Settings preset, normalizing unknown values to the default.
 */
export function resolveRunnerTimeout(
  language: string,
  contextTimeout: number | undefined,
  presetByLanguage: Readonly<Record<string, RuntimeTimeoutPreset | undefined>> | undefined
): ResolvedRunnerTimeout {
  if (isValidTimeoutOverride(contextTimeout)) {
    return {
      timeoutMs: Math.min(contextTimeout === 0 ? 0 : contextTimeout, MAX_SETTIMEOUT_MS),
      timeoutPreset: 'override',
    };
  }
  const configured =
    presetByLanguage !== null &&
    typeof presetByLanguage === 'object' &&
    Object.hasOwn(presetByLanguage, language)
      ? presetByLanguage[language]
      : undefined;
  const effectivePreset = isRuntimeTimeoutPreset(configured)
    ? configured
    : defaultRuntimeTimeoutPreset(language);
  return {
    timeoutMs: PRESET_MS[effectivePreset],
    timeoutPreset: effectivePreset,
  };
}

/**
 * Pure ms lookup for a preset, ignoring the language. Used by
 * Settings copy + tooltip strings ("hit the quick limit (5s)").
 */
export function presetToMs(preset: RuntimeTimeoutPreset): number {
  return PRESET_MS[preset];
}

/**
 * Seed map used by the settings store when no persisted value
 * exists. Copy-on-read so each consumer gets its own object.
 */
export function defaultRuntimeTimeoutPresetSeed(): Record<
  string,
  RuntimeTimeoutPreset
> {
  return {
    javascript: 'normal',
    typescript: 'normal',
    python: 'long',
    go: 'normal',
    ruby: 'normal',
  };
}
