/**
 * Derives language version flags for temporary Go modules from the detected
 * toolchain version, with safe fallbacks when a version probe is unavailable or
 * unparseable. The Rust edition lives in `src/shared/rustEdition.ts` so the CLI
 * shares it.
 */

const DEFAULT_GO_MOD_VERSION = '1.21';
const GO_PROBE_TIMEOUT_MS = 5_000;
const GO_DOWNLOAD_TIMEOUT_MS = 120_000;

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
