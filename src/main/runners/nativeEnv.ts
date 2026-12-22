/**
 * Minimal env builder for native runner subprocesses.
 *
 * Before this lived, the Go and Rust runners spread `process.env`
 * directly into `execFile`/`spawn`, which leaked every secret the
 * Electron main process happens to inherit (CI tokens, OPENAI_API_KEY,
 * etc.) into the spawned toolchain. The builder picks ONLY the keys
 * a toolchain actually needs from the host env, then layers the
 * user-tier env on top, then applies runner-owned
 * overrides (e.g. `GOOS=js` / `GOARCH=wasm` for Go) last so user env
 * cannot shadow them.
 *
 * The toolchain-key allowlists in shared/nativeToolchainEnvKeys are
 * intentionally tight. If a real-host smoke proves a missing key,
 * add it there with the evidence. Widening on guesswork defeats the
 * leakage defense and also changes passive renderer probes.
 */

import {
  COMMON_TOOLCHAIN_KEYS,
  WINDOWS_TOOLCHAIN_KEYS,
} from '../../shared/nativeToolchainEnvKeys';

// Preserve the established main imports; the pure shared source also lets
// renderer previews use the exact same audited discovery key lists.
export {
  COMMON_TOOLCHAIN_KEYS,
  WINDOWS_TOOLCHAIN_KEYS,
  GO_TOOLCHAIN_KEYS,
  RUST_TOOLCHAIN_KEYS,
  NODE_TOOLCHAIN_KEYS,
} from '../../shared/nativeToolchainEnvKeys';

/**
 * Rust debugger-only discovery keys. LLDB_DAP selects an explicit adapter,
 * while DEVELOPER_DIR lets xcrun honor the user's selected Xcode installation.
 * Neither changes loaded code or grants authority; both only select an audited
 * toolchain executable.
 */
export const RUST_DEBUGGER_TOOLCHAIN_KEYS = ['LLDB_DAP', 'DEVELOPER_DIR'] as const;

/**
 * Ruby-specific host-env keys. Covers:
 *   - `GEM_HOME` / `GEM_PATH` / `BUNDLE_GEMFILE`: per-user gem caches
 *     + bundler context. Without these, system Ruby cannot see gems
 *     the user installed via `gem install --user`.
 *   - `RBENV_VERSION` / `ASDF_RUBY_VERSION`: version-pin selectors so
 *     shims pick the right interpreter. Written from a
 *     discovered `.ruby-version` file.
 *   - `RBENV_ROOT` / `RBENV_DIR`: rbenv installation paths so the
 *     shim wrapper can resolve.
 *   - `ASDF_DIR` / `ASDF_DATA_DIR`: same for asdf-vm.
 *
 * Intentionally NOT here: `RUBYOPT`, `RUBYLIB`, `IRBRC`, `RUBYRC`,
 * `RACK_ENV`, `RAILS_ENV`. Those are user-controllable knobs that
 * belong in the user env tier (Settings → Environment Variables)
 * — same posture as `NODE_OPTIONS` (excluded above) and `RUSTFLAGS`
 * (excluded above). `RUBYOPT` in particular is a command-line flag
 * injector that would let the host slip arbitrary `-r/some/path` /
 * `-I/another/path` switches into every Ruby spawn; treating it as
 * user-controlled is the conservative posture.
 */
export const RUBY_TOOLCHAIN_KEYS = [
  'GEM_HOME',
  'GEM_PATH',
  'BUNDLE_GEMFILE',
  'RBENV_VERSION',
  'RBENV_ROOT',
  'RBENV_DIR',
  'ASDF_RUBY_VERSION',
  'ASDF_DIR',
  'ASDF_DATA_DIR',
] as const;

/**
 * Env keys the user tier may never set when it arrives over IPC.
 * Running native code is already the user's own machine and their own
 * opt-in — this is not a privilege boundary — but a COMPROMISED renderer
 * should not get a free dynamic-loader injection primitive layered onto
 * every spawned toolchain binary. Loader-injection keys are categorically
 * different from ordinary env config: they change what code the OS loads
 * into the child before main() runs. `PATH` stays allowed — resolving a
 * project-local toolchain is a legitimate user need.
 */
const USER_ENV_DENYLIST = new Set([
  'LD_PRELOAD',
  'LD_AUDIT',
  'LD_LIBRARY_PATH',
  'DYLD_INSERT_LIBRARIES',
  'DYLD_LIBRARY_PATH',
  'DYLD_FRAMEWORK_PATH',
  'DYLD_FALLBACK_LIBRARY_PATH',
  'DYLD_FALLBACK_FRAMEWORK_PATH',
  'NODE_OPTIONS',
]);

/**
 * Build the env passed to `child_process.spawn` / `execFile` for a
 * native runner subprocess. Layering, in order:
 *
 *   1. Pick `toolchainKeys` from the supplied host snapshot (`process.env` by
 *      default). Missing keys are
 *      silently dropped — we never emit a key with `undefined`
 *      because Node's `child_process` stringifies that to the literal
 *      `"undefined"` on some platforms, which would silently shadow
 *      a real value the spawned binary might pick up from elsewhere.
 *   2. Merge the user env tier on top. Non-string values are
 *      dropped defensively (the renderer's envVarsStore validates
 *      them, but the IPC boundary is untrusted).
 *   3. Apply runner-owned `overrides` last so they always win
 *      (e.g. `GOOS=js` / `GOARCH=wasm`).
 *
 * Tests in `tests/main/nativeEnv.test.ts` pin every layer.
 */
export function buildNativeRunnerEnv(
  toolchainKeys: readonly string[],
  userEnv: Record<string, string> | undefined,
  overrides: Record<string, string> = {},
  hostEnv: NodeJS.ProcessEnv = process.env
): NodeJS.ProcessEnv {
  const out: Record<string, string> = {};

  for (const key of toolchainKeys) {
    const value = hostEnv[key];
    if (typeof value === 'string' && value.length > 0) {
      out[key] = value;
    }
  }

  if (userEnv) {
    for (const [key, value] of Object.entries(userEnv)) {
      if (typeof value !== 'string') continue;
      if (USER_ENV_DENYLIST.has(key.toUpperCase())) continue;
      out[key] = value;
    }
  }

  for (const [key, value] of Object.entries(overrides)) {
    if (typeof value !== 'string') continue;
    out[key] = value;
  }

  return out;
}

/**
 * Convenience wrapper: combine the common allowlist with the language-
 * specific allowlist, plus Windows essentials when on win32. Returns a
 * concrete string array (not readonly) so callers can spread further.
 */
export function combinedAllowlist(
  languageKeys: readonly string[],
  platform: NodeJS.Platform = process.platform
): string[] {
  const platformKeys =
    platform === 'win32' ? WINDOWS_TOOLCHAIN_KEYS : ([] as readonly string[]);
  return [...COMMON_TOOLCHAIN_KEYS, ...platformKeys, ...languageKeys];
}

/** Env for a package tool that runs inside the user's project folder. */
export function buildNativeInstallEnv(
  languageKeys: readonly string[],
  platform: NodeJS.Platform,
  userEnv?: Record<string, string>
): NodeJS.ProcessEnv {
  const env = buildNativeRunnerEnv(combinedAllowlist(languageKeys, platform), userEnv);
  // Windows would otherwise run an executable the project ships before the one on PATH.
  if (platform === 'win32') env.NoDefaultCurrentDirectoryInExePath = '1';
  return env;
}

/**
 * True when a run adds nothing to the host environment, so a toolchain probe
 * can be cached. The renderer always sends an object, usually an empty one.
 */
export function isHostEnvOnly(userEnv: Record<string, string> | undefined): boolean {
  if (userEnv === undefined) return true;
  if (typeof userEnv !== 'object' || userEnv === null || Array.isArray(userEnv)) return false;
  return Object.keys(userEnv).length === 0;
}
