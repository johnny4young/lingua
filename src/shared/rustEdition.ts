/** `auto` follows the installed `rustc`; a fixed edition applies to Run, Debug and Format. */
export const RUST_EDITION_PREFERENCES = ['auto', '2021', '2024'] as const;

export type RustEditionPreference = (typeof RUST_EDITION_PREFERENCES)[number];

export function sanitizeRustEditionPreference(value: unknown): RustEditionPreference {
  return RUST_EDITION_PREFERENCES.find((edition) => edition === value) ?? 'auto';
}

const FALLBACK_RUST_EDITION = '2021';
const MODERN_RUST_EDITION = '2024';

/** The edition picked in Settings, or the one the detected `rustc` supports. */
export function resolveRustEdition(preference: RustEditionPreference, version?: string): '2021' | '2024' {
  return preference === 'auto' ? rustEditionFromProbe(version) : preference;
}

/**
 * Select `--edition 2024` when `rustc --version` reports 1.85 or newer
 * (when Rust 2024 stabilized), falling back to `2021` for older or unknown toolchains.
 */
export function rustEditionFromProbe(version?: string): '2021' | '2024' {
  if (!version) return FALLBACK_RUST_EDITION;
  const match = /\brustc\s+(\d+)\.(\d+)/u.exec(version);
  if (!match) return FALLBACK_RUST_EDITION;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor)) {
    return FALLBACK_RUST_EDITION;
  }
  return major > 1 || (major === 1 && minor >= 85)
    ? MODERN_RUST_EDITION
    : FALLBACK_RUST_EDITION;
}
