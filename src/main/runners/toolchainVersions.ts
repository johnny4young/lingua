import type { RustEditionPreference } from '../../shared/rustEdition';

/**
 * Derives language version flags for temporary Go modules and single-file Rust
 * compiles from the detected toolchain version, with safe fallbacks when a
 * version probe is unavailable or unparseable.
 */

const DEFAULT_GO_MOD_VERSION = '1.21';
const GO_PROBE_TIMEOUT_MS = 5_000;
const GO_DOWNLOAD_TIMEOUT_MS = 120_000;
const FALLBACK_RUST_EDITION = '2021';
const MODERN_RUST_EDITION = '2024';

/**
 * Extract the `X.Y` language version from `go version` output (e.g.
 * `go version go1.24.3 darwin/arm64` -> `1.24`, `go version devel go1.25-abc` -> `1.25`).
 */
export function goModVersionFromProbe(version?: string): string {
  if (!version) return DEFAULT_GO_MOD_VERSION;
  const match = /\bgo([1-9]\d*)\.(\d+)/u.exec(version);
  if (!match) return DEFAULT_GO_MOD_VERSION;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor)) {
    return DEFAULT_GO_MOD_VERSION;
  }
  return `${major}.${minor}`;
}

export function buildTempGoMod(moduleName: string, goVersion?: string): string {
  return `module ${moduleName}\n\ngo ${goModVersionFromProbe(goVersion)}\n`;
}

/** Only the user's own variables can pick another Go, so a run never downloads one by surprise. */
export function goToolchainOverride(userEnv?: Readonly<Record<string, string>>): { GOTOOLCHAIN: string } {
  return { GOTOOLCHAIN: userGoToolchain(userEnv) || 'local' };
}

/** Why Go could not start, or null when the user did not pick a toolchain. */
export function goToolchainFailure(userEnv?: Readonly<Record<string, string>>): string | null {
  const toolchain = userGoToolchain(userEnv);
  return toolchain
    ? `Go could not use GOTOOLCHAIN=${toolchain}. Check that version and your connection.`
    : null;
}

/** Naming a version can make the first `go` command download that toolchain. */
export function goProbeTimeoutMs(userEnv?: Readonly<Record<string, string>>): number {
  return /^go\d/u.test(userGoToolchain(userEnv)) ? GO_DOWNLOAD_TIMEOUT_MS : GO_PROBE_TIMEOUT_MS;
}

export function userGoToolchain(userEnv?: Readonly<Record<string, string>>): string {
  const value: unknown = userEnv?.GOTOOLCHAIN;
  return typeof value === 'string' ? value.trim() : '';
}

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
