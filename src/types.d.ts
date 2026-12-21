/// <reference types="vite/client" />

declare const __LINGUA_CHANGELOG_JSON__: string;

declare module 'electron-squirrel-startup' {
  const started: boolean;
  export default started;
}

declare module 'fengari' {
  export interface FengariLuaState {
    readonly __brand: unique symbol;
  }

  export interface FengariLuaApi {
    LUA_OK: number;
    LUA_MULTRET: number;
    LUA_TNIL: number;
    LUA_TBOOLEAN: number;
    LUA_TNUMBER: number;
    LUA_TSTRING: number;
    /** Debug-hook mask: fire the hook every `count` VM instructions. */
    LUA_MASKCOUNT: number;
    /**
     * Install a debug hook. With `LUA_MASKCOUNT` the hook fires every
     * `count` instructions — the only interruption point for the
     * synchronous Lua runner's deadline enforcement.
     */
    lua_sethook: (
      state: FengariLuaState,
      hook: (state: FengariLuaState, debugInfo?: unknown) => void,
      mask: number,
      count: number
    ) => void;
    lua_close: (state: FengariLuaState) => void;
    lua_gettop: (state: FengariLuaState) => number;
    lua_type: (state: FengariLuaState, index: number) => number;
    lua_toboolean: (state: FengariLuaState, index: number) => boolean | number;
    lua_isinteger: (state: FengariLuaState, index: number) => boolean;
    lua_tointeger: (state: FengariLuaState, index: number) => number;
    lua_tonumber: (state: FengariLuaState, index: number) => number;
    lua_tojsstring: (state: FengariLuaState, index: number) => string | null;
    lua_pop: (state: FengariLuaState, count: number) => void;
    lua_pcall: (
      state: FengariLuaState,
      nargs: number,
      nresults: number,
      errfunc: number
    ) => number;
    lua_pushjsfunction: (
      state: FengariLuaState,
      fn: (state: FengariLuaState) => number
    ) => void;
    lua_setglobal: (state: FengariLuaState, name: Uint8Array) => void;
  }

  export interface FengariLauxlibApi {
    luaL_newstate: () => FengariLuaState | null;
    luaL_loadstring: (state: FengariLuaState, source: Uint8Array) => number;
    luaL_tolstring: (state: FengariLuaState, index: number) => void;
    /**
     * Raise a Lua error from a JS function/hook. Unwinds through the
     * active `lua_pcall` (fengari implements the longjmp as a JS throw),
     * leaving the message on the stack. Never returns.
     */
    luaL_error: (state: FengariLuaState, fmt: Uint8Array) => number;
  }

  export interface FengariLualibApi {
    luaL_openlibs: (state: FengariLuaState) => void;
  }

  export const lua: FengariLuaApi;
  export const lauxlib: FengariLauxlibApi;
  export const lualib: FengariLualibApi;
  export function to_luastring(value: string, cache?: boolean): Uint8Array;
}

declare module 'js-yaml' {
  export function load(source: string): unknown;
}

// ---------------------------------------------------------------- Go types

type GoDetectResult = import('./shared/nativeRuntimeTypes').GoDetectResult;

type GoCompileResult = import('./shared/nativeRuntimeTypes').GoCompileResult;

// -------------------------------------------------------------- Rust types

type RustDetectResult = import('./shared/nativeRuntimeTypes').RustDetectResult;

type RustRunResult = import('./shared/nativeRuntimeTypes').RustRunResult;
type RustEditionPreference = import('./shared/rustEdition').RustEditionPreference;

type ToolchainChooseResult = import('./shared/toolchainBinary').ToolchainChooseResult;

// -------------------------------------------------------------- Node types
// Desktop Node child-spawn IPC. Detection + run.

type NodeDetectResult = import('./shared/nativeRuntimeTypes').NodeDetectResult;

type NodeRunKind = import('./shared/nativeRuntimeTypes').NodeRunKind;

interface NodeRunInvokeOptions {
  runId?: string;
  timeoutMs?: number;
  filePath?: string;
  userEnv?: Record<string, string>;
  stdin?: string;
  /** Keep stdin open for `node.writeStdin` streaming. */
  interactive?: boolean;
  messages?: NativeRunnerMessages;
}

type NodeRunResult = import('./shared/nativeRuntimeTypes').NodeRunResult;

// -------------------------------------------------------------- Ruby types
// Desktop Ruby child-spawn IPC. Web build does not
// expose `window.lingua.ruby` (the renderer falls through to the
// `@ruby/wasm-wasi` worker instead).

type RubyDetectResult = import('./shared/nativeRuntimeTypes').RubyDetectResult;

type RubyRunKind = import('./shared/nativeRuntimeTypes').RubyRunKind;

interface RubyRunInvokeOptions {
  runId?: string;
  timeoutMs?: number;
  filePath?: string;
  userEnv?: Record<string, string>;
  stdin?: string;
  /** Keep stdin open for `ruby.writeStdin` streaming. */
  interactive?: boolean;
  messages?: NativeRunnerMessages;
}

type RubyRunResult = import('./shared/nativeRuntimeTypes').RubyRunResult;

// ------------------------------------------------------ project test runner

type ProjectTestFramework = import('./shared/projectTests').ProjectTestFramework;
type ProjectTestDetectionResult = import('./shared/projectTests').ProjectTestDetectionResult;
type ProjectTestRunResult = import('./shared/projectTests').ProjectTestRunResult;
type ProjectTestOutputEvent = import('./shared/projectTests').ProjectTestOutputEvent;
type ProjectTestScope = import('./shared/projectTests').ProjectTestScope;

// Deno / Bun desktop runtime IPC shapes. Both runtimes share one
// generic backend (src/main/altJsRuntimes.ts), so they share these types.
type AltJsRunKind = import('./shared/nativeRuntimeTypes').AltJsRunKind;
type AltJsDetectResult = import('./shared/nativeRuntimeTypes').AltJsDetectResult;
interface AltJsRunInvokeOptions {
  runId?: string;
  timeoutMs?: number;
  language?: string;
  userEnv?: Record<string, string>;
}
type AltJsRunResult = import('./shared/nativeRuntimeTypes').AltJsRunResult;

// Go / Rust / Ruby dependency-install aliases. import()
// keeps the bridge ambient while the shared module owns the wire contract.
type NativePackageLanguage = import('./shared/dependencies/nativeDependencies').NativePackageLanguage;
type NativeInstallStatus = import('./shared/dependencies/nativeDependencies').NativeInstallStatus;
type NativeInstallResult = import('./shared/dependencies/nativeDependencies').NativeInstallResult;

// A live output chunk from an interactive run (REPL streaming).
interface RuntimeOutputChunk {
  runId: string;
  stream: 'stdout' | 'stderr';
  chunk: string;
}

// Desktop LSP launcher status surface.
// `RustAnalyzerStatus` and `GoplsStatus` share the same discriminated
// union so the renderer and preload can use a single contract; the
// language-specific aliases exist for readability at the IPC handles.
type LspLauncherStatus = import('./shared/lspLauncherTypes').LspLauncherStatus;

type RustAnalyzerStatus = import('./shared/lspLauncherTypes').RustAnalyzerStatus;
type GoplsStatus = import('./shared/lspLauncherTypes').GoplsStatus;

// Minimal JSON-RPC notification shape used by the LSP bridge. The
// renderer self-filters by `method`; everything off the contract is
// ignored.
type LspNotification<P = unknown> = import('./shared/lspBridge').LspNotification<P>;
type LspRequestFailureReason = Extract<import('./shared/lspBridge').LspRequestResult, { ok: false }>['reason'];
type LspRequestResult = import('./shared/lspBridge').LspRequestResult;

type NativeRunnerMessages = import('./shared/nativeRuntimeTypes').NativeRunnerMessages;

// ---------------------------------------------------------- Formatter types

type FormatIpcResult = import('./shared/formatterTypes').FormatIpcResult;

// ------------------------------------------------------- File system types

interface FsDirEntry {
  name: string;
  isDirectory: boolean;
  /** Path relative to the capability's project root. */
  relativePath: RelativePath;
}

interface FsIndexedFile {
  name: string;
  /** Path relative to the capability's project root. */
  relativePath: RelativePath;
}

type FsSearchOptions = import('./shared/projectTextSearchTypes').FsSearchOptions;
type FsSearchMatch = import('./shared/projectTextSearchTypes').FsSearchMatch;
type FsSearchResult = import('./shared/projectTextSearchTypes').FsSearchResult;
type FsSearchResponse = import('./shared/projectTextSearchTypes').FsSearchResponse;

// replace-in-files preview + apply IPC contract.

interface FsReplaceOptions extends FsSearchOptions {
  /** When true, treat `query` as a JavaScript regex (`g` and `m` implicit, `u` when the pattern allows it). */
  regex?: boolean;
  /**
   * per-line cooperative cancel for regex
   * preview. If the regex engine spends longer than this on a single
   * line, that file is aborted with `'regex-timeout'` and the panel
   * surfaces a localized notice. Defaults to 50 ms.
   */
  perLineTimeoutMs?: number;
  /** Expected SHA-256 hex digest captured at preview time; apply skips the file if disk changed. */
  expectedHash?: string;
}

interface FsReplaceMatch extends FsSearchMatch {
  /**
   * The preview text after the regex / literal
   * substitution has been applied to the matched line. Includes the
   * same `matchStart` / `matchEnd` window as `preview`. Renderer-side
   * before/after rendering reads from `preview` (before) +
   * `replacedPreview` (after).
   */
  replacedPreview: string;
  /**
   * The substituted text for THIS match only (no
   * surrounding context). Used by Monaco's `executeEdits` path when
   * applying through an open tab.
   */
  replacement: string;
}

interface FsReplaceResult {
  relativePath: RelativePath;
  matches: FsReplaceMatch[];
  /** SHA-256 hex digest of the file content read during preview for staleness detection. */
  contentHash?: string;
  /** Total matches in the file (may exceed `matches.length` when the preview list is capped). */
  totalMatches?: number;
  /** True when the file has more matches than the preview rows returned in `matches`. */
  truncated?: boolean;
  /** True when the file exceeds the per-file replacement cap and cannot be auto-replaced. */
  tooManyMatches?: boolean;
  /**
   * Set when the file was skipped because the
   * cooperative-cancel deadline fired on a line. Renderer surfaces a
   * localized "regex took too long" notice and skips this file in the
   * apply path.
   */
  regexTimedOut?: boolean;
}

type FsApplyReplaceReason =
  | 'no-matches'
  | 'file-changed'
  | 'too-many-matches'
  | 'read-error'
  | 'write-error'
  | 'binary'
  | 'too-large'
  // A regex-mode apply that exceeds the worker's hard deadline.
  | 'regex-timeout'
  | 'invalid-regex'
  | 'unsupported';

interface FsApplyReplaceResult {
  ok: boolean;
  /** Number of substitutions written to disk on success. */
  replaced: number;
  reason?: FsApplyReplaceReason;
}

interface FsStatResult {
  size: number;
  isDirectory: boolean;
  isFile: boolean;
  mtime: string;
  ctime: string;
}

interface FsChangedEvent {
  /** Capability id of the project root the watcher belongs to. */
  rootId: RootId;
  /** Path of the changed entry, relative to the capability's project root. */
  relativePath: RelativePath;
  eventType: string;
  filename: string | null;
  /** Canonical OS path under the resolved watched directory, when filename is known. */
  canonicalPath?: string;
}

// ------------------------------------------------------------ Updater types

type UpdateStatus =
  | 'unavailable'
  | 'idle'
  | 'checking'
  | 'available'
  | 'not-available'
  | 'downloaded'
  | 'error';

interface UpdateState {
  status: UpdateStatus;
  supported: boolean;
  enabled: boolean;
  message: string;
  releaseName?: string;
  releaseNotes?: string;
  updateURL?: string;
  lastCheckedAt?: string;
}

// -------------------------------------------------------------- App info

type AppInfo = import('./shared/appInfo').AppInfo;

// ------------------------------------------------------------- Deep links

type DeepLinkTarget = import('./shared/deepLinks').DeepLinkTarget;

// -------------------------------------------------------- Desktop smoke

interface DesktopSmokeConfig {
  enabled: boolean;
  artifactDir: string | null;
  /**
   * Epoch milliseconds captured by the smoke launcher immediately
   * before spawning Electron. Present only when the harness controls
   * the process launch, so packaged/local runs can estimate cold-start time.
   */
  launchedAtMs?: number;
  /**
   * True when the smoke harness is running with
   * `LINGUA_DESKTOP_SMOKE_OFFLINE=1`. The renderer adds a final
   * synthetic case that asserts no remote URL was attempted.
   */
  offline?: boolean;
  /**
   * True when the smoke harness is running against
   * a packaged release artifact (`Lingua.app`) instead of the Vite
   * dev server. The renderer narrows SMOKE_CASES to a 2-case subset
   * (javascript + python) so the release gate stays under ~2 minutes
   * while still exercising the renderer load path and the vendored
   * Pyodide runtime end-to-end.
   */
  packagedSubset?: boolean;
  licenseToken?: string;
  /** `LINGUA_DESKTOP_SMOKE_SQL_LOCAL`: run the Local SQL timings on this engine. */
  sqlLocal?: 'native' | 'wasm';
}

type DesktopSmokeMemorySnapshot =
  | {
      ok: true;
      capturedAt: string;
      /** Renderer isolates (page plus workers) collected before the read; null when skipped. */
      collectedIsolates: number | null;
      process: {
        rssBytes: number;
        heapTotalBytes: number;
        heapUsedBytes: number;
        externalBytes: number;
        arrayBuffersBytes: number;
      };
      chromium: Array<{
        type: string;
        pid: number;
        workingSetSizeBytes: number;
        peakWorkingSetSizeBytes: number;
        privateBytes: number;
        /** macOS footprint; null where the platform has no equivalent. */
        footprintBytes: number | null;
        /** A utility process's service name, such as Lingua local SQL. */
        name?: string;
      }>;
    }
  | { ok: false; reason: 'smoke-disabled' | 'unsupported' };

// -------------------------------------------------------------- License types

type Result<T, E = string> = import('./shared/result').Result<T, E>;

type LicensePayloadShape = import('./shared/license').LicensePayload;

type LicenseVerificationOk = Extract<import('./shared/license').LicenseVerificationResult, { ok: true }>;

type LicenseStatus = import('./shared/licenseSnapshot').LicenseStatus;

// server-derived fields shipped from main to
// renderer via the IPC bridge so the desktop branch of `licenseStore`
// can render the Devices section under the same gate the web build
// already passes (`serverSync === 'synced'` + non-null `devices` +
// `deviceLimit`). Persistence shape unchanged: nothing here goes to
// disk — devices belong on the server, the boot revalidate
// re-fetches them.
type LicenseServerDevice = import('./shared/licenseServerTypes').LicenseServerDevice;

type LicenseServerDevicesBucket = import('./shared/licenseServerTypes').LicenseServerDevicesBucket;

type LicenseServerDeviceLimit = import('./shared/licenseServerTypes').LicenseServerDeviceLimit;

type LicenseServerSyncState = import('./shared/licenseServerTypes').LicenseServerSyncState;

type LicenseSnapshot = import('./shared/licenseSnapshot').LicenseSnapshot;

interface LicenseApplyData {
  status: LicenseStatus;
  snapshot: LicenseSnapshot;
}

type LicenseApplyResult = Result<LicenseApplyData>;

interface LicenseClearData {
  snapshot: LicenseSnapshot;
}

type LicenseClearResult = Result<LicenseClearData>;

interface LicenseRemoveDeviceData {
  removed: boolean;
  snapshot: LicenseSnapshot;
}

// Server validation failures may include issue details. Keeping the optional
// field as an intersection preserves that diagnostic without forking the
// shared Result discriminator.
type LicenseRemoveDeviceResult = Result<LicenseRemoveDeviceData> & { issues?: string[] };
type LicenseFlowCall<C extends import('./shared/ipcContract').IpcInvokeChannel> = (
  ...args: import('./shared/ipcContract').IpcInvokeArgs<C>
) => Promise<import('./shared/ipcContract').IpcInvokeResult<C>>;

// ------------------------------------------------------------- Plugin types
//
// Single source of truth lives in `src/shared/plugins/manifest.ts`
// alongside the validator + the bundled-runtime allowlist. The ambient
// type aliases below keep existing call sites compiling without an
// explicit import; new code is encouraged to import directly from the
// shared module.

type PluginInstallStatus = import('./shared/plugins/manifest').PluginInstallStatus;
type InstalledPluginManifest = import('./shared/plugins/manifest').InstalledPluginManifest;
type InstalledPluginRecord = import('./shared/plugins/manifest').InstalledPluginRecord;

// ---------------------------------------------------------- Watcher types
//
// Single source of truth lives in
// `src/shared/fs/watcherDiagnostic.ts`. Ambient aliases keep existing
// call sites compiling without explicit imports.

type WatcherFailureKind = import('./shared/fs/watcherDiagnostic').WatcherFailureKind;
type WatcherDiagnostic = import('./shared/fs/watcherDiagnostic').WatcherDiagnostic;
type PluginDiagnostic = import('./shared/plugins/manifest').PluginDiagnostic;

// --------------------------------------------------------- Branded fs ids
//
// Branded `string` ids so a `WatchId` / `RelativePath`
// can never be swapped in where a `RootId` is expected at the IPC seam.
// Single source of truth: `src/shared/fs/brandedIds.ts`. Aliasing them
// here makes the renderer see branded types on `window.lingua.fs` without
// importing from `src/main/*`. Compile-time only — every brand erases to
// `string` over the structured-clone wire.

type RootId = import('./shared/fs/brandedIds').RootId;
type WatchId = import('./shared/fs/brandedIds').WatchId;
type RelativePath = import('./shared/fs/brandedIds').RelativePath;

// ----------------------------------------------------------- Profile types
//
// Single source of truth lives in `src/shared/profile/profile.ts`.
// Ambient aliases keep call sites compiling without explicit imports.

type LinguaProfile = import('./shared/profile/profile').LinguaProfile;
type ProfileImportPolicy = import('./shared/profile/profile').ProfileImportPolicy;
type ProfileImportError = import('./shared/profile/profile').ProfileImportError;
type ProfileParseResult = import('./shared/profile/profile').ProfileParseResult;
interface ProfileConfirmReplaceCounts {
  snippets: number;
  envVars: number;
}

type ProfileConfirmReplaceResult = Result<number, 'confirm-failed'>;

// ---------------------------------------------------------- Recovery types
//
// Error boundaries + recovery UX. The renderer-side helpers
// live in `src/renderer/utils/safeBoot.ts` and
// `src/renderer/utils/redactedErrorReport.ts`. Ambient aliases keep
// the IPC + web-stub call sites compiling without explicit imports.

type RecoveryResetScope = 'settings' | 'snippets' | 'envVars' | 'session' | 'factory';
type RecoveryConfirmResetResult = Result<number, 'confirm-failed'>;
type RecoveryRevealFolderResult = Result<null, 'unsupported' | 'open-failed'>;

// JS/TS dependency resolver IPC contract. Closed
// status set; the renderer maps these to its broader
// `DependencyStatus` enum in `src/shared/dependencies/types.ts`.
type DependencyResolveStatus = import('./shared/dependencies/types').DependencyResolveStatus;
type DependencyResolveResult = import('./shared/dependencies/types').DependencyResolveResult;

// Install batch IPC aliases. Closed enums and result
// shapes live in the shared dependency module and feed the telemetry redactor.
type DependencyInstallResultStatus = import('./shared/dependencies/types').DependencyInstallResultStatus;
type DependencyInstallOutcome = import('./shared/dependencies/types').DependencyInstallOutcome;
type DependencyInstallFailureReason = import('./shared/dependencies/types').DependencyInstallFailureReason;
type DependencyInstallResult = import('./shared/dependencies/types').DependencyInstallResult;
type DependencyInstallLogStream = import('./shared/dependencies/types').DependencyInstallLogStream;
interface DependencyInstallLogEvent {
  runId: string;
  stream: DependencyInstallLogStream;
  chunk: string;
}

// Git read-only layer IPC aliases. The renderer reads them
// off `window.lingua.git.*` (Electron preload) or treats the bridge
// as absent on web (graceful degradation — pill + panel are hidden).
type GitDetectResult = import('./shared/gitTypes').GitDetectResult;
type GitFileStatusKind = import('./shared/gitTypes').GitFileStatusKind;
type GitFileStatus = import('./shared/gitTypes').GitFileStatus;
type GitFileDiff = import('./shared/gitTypes').GitFileDiff;

// head-watch + reveal payload aliases. The renderer consumes them
// off `window.lingua.git.onHeadChanged` without an extra import.
type GitHeadChangePayload = import('./shared/gitTypes').GitHeadChangePayload;
type GitHeadWatcherFailurePayload = import('./shared/gitTypes').GitHeadWatcherFailurePayload;

// --------------------------------------------------------------- Main API

type FsBlockedPathFamily =
  | 'system'
  | 'credentials'
  | 'app-data'
  | 'browser-profile'
  | 'lingua-data';

interface LinguaAPI {
  platform: string;
  getSystemLanguages: () => Promise<string[]>;
  getAppInfo: () => Promise<AppInfo>;
  consumeStorageMigrationNotice: () => Promise<
    import('./shared/ipcContract').StorageMigrationNotice | null
  >;
  consumeRendererRecovery?: () => Promise<
    import('./shared/ipcContract').RendererRecoveryNotice | null
  >;
  openExternal: (url: string) => Promise<boolean>;
  http?: import('./shared/httpWorkspaceSchema').HttpDesktopAPI;
  /** Desktop-only encrypted secret vault; absent on web. */
  secrets?: import('./shared/secretVault').SecretVaultBridge;
  db?: import('./shared/sqlDb').SqlDbBridge;
  /** Desktop builds that ship the DuckDB binding; web and other builds keep DuckDB-WASM. */
  sqlLocal?: import('./shared/sqlLocal').SqlLocalBridge;
  pythonDebugger?: import('./shared/pythonDebugger').PythonDebuggerBridge;
  goDebugger?: import('./shared/goDebugger').GoDebuggerBridge;
  rustDebugger?: import('./shared/rustDebugger').RustDebuggerBridge;
  confirmClose: (dirtyFileNames: string[], language?: string) => Promise<number>;
  confirmCloseTab: (fileName: string, language?: string) => Promise<number>;
  onBeforeClose: (callback: () => void) => () => void;
  forceClose: () => void;
  cancelClose?: () => void;

  go: {
    detect: (userEnv?: Record<string, string>) => Promise<GoDetectResult>;
    compile: (
      sourceCode: string,
      userEnv?: Record<string, string>,
      messages?: NativeRunnerMessages,
      runId?: string
    ) => Promise<GoCompileResult>;
    stop: (runId: string) => Promise<{ stopped: boolean }>;
    /** Main opens the picker, validates the binary and keeps its path. */
    chooseBinary: () => Promise<ToolchainChooseResult>;
    /** The picked binary, home-relative; null when Run uses PATH. */
    chosenBinary: () => Promise<{ path: string | null }>;
    /** Forgets the picked binary so Run searches PATH again. */
    clearBinary: () => Promise<{ cleared: boolean }>;
  };

  rust: {
    detect: (userEnv?: Record<string, string>) => Promise<RustDetectResult>;
    run: (
      sourceCode: string,
      userEnv?: Record<string, string>,
      messages?: NativeRunnerMessages,
      runId?: string,
      edition?: RustEditionPreference
    ) => Promise<RustRunResult>;
    stop: (runId: string) => Promise<{ stopped: boolean }>;
    /** Main opens the picker, validates the binary and keeps its path. */
    chooseBinary: () => Promise<ToolchainChooseResult>;
    /** The picked binary, home-relative; null when Run uses PATH. */
    chosenBinary: () => Promise<{ path: string | null }>;
    /** Forgets the picked binary so Run searches PATH again. */
    clearBinary: () => Promise<{ cleared: boolean }>;
  };

  // Desktop Node child-spawn IPC. Worker-mode JS
  // does not use this bridge; only `runtimeMode === 'node'` tabs.
  // Optional because the web build's adapter (src/web/adapter.ts)
  // deliberately omits this surface — Node mode is desktop-only.
  // Callers MUST check `window.lingua.node` before invoking.
  node?: {
    detect: (
      userEnv?: Record<string, string>,
      force?: boolean
    ) => Promise<NodeDetectResult>;
    run: (
      source: string,
      options?: NodeRunInvokeOptions
    ) => Promise<NodeRunResult>;
    stop: (runId: string) => Promise<{ stopped: boolean }>;
    // Interactive stdin.
    writeStdin: (runId: string, data: string) => Promise<{ written: boolean }>;
    closeStdin: (runId: string) => Promise<{ closed: boolean }>;
    // Live stdout/stderr chunks from an interactive run. Returns an
    // unsubscribe fn. Consumers filter by `runId`.
    onOutput: (handler: (event: RuntimeOutputChunk) => void) => () => void;
  };

  // Desktop Deno / Bun child-spawn IPC. Optional; web adapter omits
  // them (desktop-only). Callers MUST check `window.lingua.deno` / `.bun`.
  deno?: {
    detect: (userEnv?: Record<string, string>, force?: boolean) => Promise<AltJsDetectResult>;
    run: (source: string, options?: AltJsRunInvokeOptions) => Promise<AltJsRunResult>;
    stop: (runId: string) => Promise<{ stopped: boolean }>;
  };
  bun?: {
    detect: (userEnv?: Record<string, string>, force?: boolean) => Promise<AltJsDetectResult>;
    run: (source: string, options?: AltJsRunInvokeOptions) => Promise<AltJsRunResult>;
    stop: (runId: string) => Promise<{ stopped: boolean }>;
  };

  // Desktop Ruby child-spawn IPC. Optional because
  // the web build's adapter (src/web/adapter.ts) deliberately omits
  // this surface — the renderer falls back to the @ruby/wasm-wasi
  // worker instead. Callers MUST check `window.lingua.ruby` before
  // invoking, same as `window.lingua.node`.
  ruby?: {
    detect: (
      userEnv?: Record<string, string>,
      force?: boolean
    ) => Promise<RubyDetectResult>;
    run: (
      source: string,
      options?: RubyRunInvokeOptions
    ) => Promise<RubyRunResult>;
    stop: (runId: string) => Promise<{ stopped: boolean }>;
    // Interactive stdin.
    writeStdin: (runId: string, data: string) => Promise<{ written: boolean }>;
    closeStdin: (runId: string) => Promise<{ closed: boolean }>;
    // Live stdout/stderr chunks from an interactive run. Returns an
    // unsubscribe fn. Consumers filter by `runId`.
    onOutput: (handler: (event: RuntimeOutputChunk) => void) => () => void;
  };

  format: {
    gofmt: (source: string) => Promise<FormatIpcResult>;
    rustfmt: (source: string, edition?: RustEditionPreference) => Promise<FormatIpcResult>;
    python: (source: string) => Promise<FormatIpcResult>;
  };

  consent: {
    set: (
      value: 'granted' | 'declined' | 'unset'
    ) => Promise<
      { ok: true } | { ok: false; reason: string; message?: string }
    >;
  };

  env: {
    snapshot: () => Promise<Record<string, string>>;
  };
  typescript?: { strip: (code: string) => Promise<string | null> };

  /** Desktop-only capability-scoped project test discovery and execution. */
  projectTests?: {
    detect: (rootId: RootId) => Promise<ProjectTestDetectionResult>;
    run: (
      rootId: RootId,
      framework: ProjectTestFramework,
      runId: string,
      scope?: ProjectTestScope
    ) => Promise<ProjectTestRunResult>;
    stop: (rootId: RootId, runId: string) => Promise<{ stopped: boolean }>;
    onOutput: (handler: (event: ProjectTestOutputEvent) => void) => () => void;
  };

  projectTerminal?: import('./shared/projectTerminal').ProjectTerminalBridge;
  localMcp?: import('./shared/localMcp').LocalMcpBridge;
  // Rust + Go desktop LSP bridges.
  lsp: import('./shared/lspBridge').LspBridge;

  fs: import('./shared/documentWrite').DocumentWriteBridge & {
    /**
     * Capability-based sandbox: pickers mint an opaque `rootId`
     * tied to the directory the user explicitly approved. Subsequent
     * filesystem operations supply `{ rootId, relativePath }` instead
     * of absolute paths so a compromised renderer cannot operate on a
     * path main has not authorized.
     */
    selectDirectory: () => Promise<
      | { canceled: false; rootId: RootId; rootPath: string }
      | { canceled: true; blockedFamily?: FsBlockedPathFamily }
    >;
    selectFile: () => Promise<
      | {
          canceled: false;
          rootId: RootId;
          rootPath: string;
          fileRelativePath: RelativePath;
          fileName: string;
          content: string;
          diskHash?: string;
        }
      | { canceled: true; blockedFamily?: FsBlockedPathFamily }
    >;
    saveDialog: (
      defaultName: string,
      defaultDir?: string
    ) => Promise<
      | {
          canceled: false;
          rootId: RootId;
          rootPath: string;
          fileRelativePath: RelativePath;
        }
      | { canceled: true; blockedFamily?: FsBlockedPathFamily }
    >;
    /**
     * Re-mint a capability for an absolute root path the user
     * previously approved (used by the project-store rehydrate flow
     * and the session-store tab restore so users do not re-pick on
     * every relaunch).
     */
    reopenRoot: (
      absolutePath: string
    ) => Promise<
      | { ok: true; rootId: RootId; rootPath: string }
      | {
          ok: false;
          error: 'blocked' | 'not-found' | 'not-a-directory' | 'not-approved';
        }
    >;
    reopenFile: (
      absolutePath: string
    ) => Promise<
      | {
          ok: true;
          rootId: RootId;
          rootPath: string;
          fileRelativePath: RelativePath;
        }
      | {
          ok: false;
          error: 'blocked' | 'not-found' | 'not-a-file' | 'not-approved';
        }
    >;
    /**
     * Classify a path against the filesystem denylist so a
     * blocked reopen/pick can be surfaced with an actionable, localized notice.
     * `family` mirrors `BLOCKED_PATH_FAMILIES` in `src/main/ipc/permissions.ts`;
     * `null` means the path is allowed. The web build always returns `null`.
     */
    classifyBlockedPath: (
      absolutePath: string
    ) => Promise<{
      family:
        | FsBlockedPathFamily
        | null;
    }>;
    revokeRoot: (rootId: RootId) => Promise<boolean>;
    readdir: (rootId: RootId, relativePath: RelativePath) => Promise<FsDirEntry[]>;
    listAllFiles: (
      rootId: RootId,
      relativePath?: RelativePath
    ) => Promise<FsIndexedFile[]>;
    searchInFiles: (
      rootId: RootId,
      relativePath: RelativePath,
      query: string,
      options?: FsSearchOptions
    ) => Promise<FsSearchResponse>;
    /**
     * Preview replace-in-files. Walks the project
     * the same way as `searchInFiles`, but each match also carries
     * a per-match `replacement` + `replacedPreview` so the renderer
     * can render before/after diffs without re-deriving regex
     * backrefs.
     */
    replaceInFiles: (
      rootId: RootId,
      relativePath: RelativePath,
      query: string,
      replacement: string,
      options?: FsReplaceOptions
    ) => Promise<FsReplaceResult[]>;
    /**
     * Atomically apply the substitution to a
     * single file. Writes to a tmpfile in the same directory then
     * renames over the original (Windows AV retry x3). Returns
     * `{ ok, replaced, reason? }` with a closed-enum reason for
     * the failure path.
     */
    applyReplaceInFile: (
      rootId: RootId,
      relativePath: RelativePath,
      query: string,
      replacement: string,
      options?: FsReplaceOptions
    ) => Promise<FsApplyReplaceResult>;
    stat: (rootId: RootId, relativePath: RelativePath) => Promise<FsStatResult>;
    read: (rootId: RootId, relativePath: RelativePath) => Promise<string>;
    /** Binary-safe read used for raw-byte disk hashing and archive/export paths. */
    readBytes: (
      rootId: RootId,
      relativePath: RelativePath
    ) => Promise<Uint8Array>;
    write: (
      rootId: RootId,
      relativePath: RelativePath,
      content: string
    ) => Promise<boolean>;
    delete: (
      rootId: RootId,
      relativePath: RelativePath,
      isDirectory?: boolean,
      language?: string
    ) => Promise<boolean>;
    rename: (
      rootId: RootId,
      relativeOldPath: RelativePath,
      newName: string
    ) => Promise<RelativePath>;
    mkdir: (rootId: RootId, relativePath: RelativePath) => Promise<boolean>;
    touch: (rootId: RootId, relativePath: RelativePath) => Promise<boolean>;
    /**
     * Open the OS file manager with the
     * entry selected. Desktop: `shell.showItemInFolder`. Web build:
     * no-op (no underlying absolute path).
     */
    revealInFinder: (rootId: RootId, relativePath: RelativePath) => Promise<boolean>;
    /**
     * Pack every visible file under the capability
     * root into a `.zip` bundle (with a `lingua-bundle.json` manifest)
     * and write it to a user-chosen path. Desktop-only; the web stub
     * resolves `{ ok: false, reason: 'write-failed' }` since the web
     * export goes through a binary-safe Blob download instead. `opts.entryFile` /
     * `opts.languageHint` are stamped into the manifest so a re-import
     * can restore the active tab + language. Limit or read failures abort the
     * whole export; files are never silently omitted.
     */
    exportBundle: (
      rootId: RootId,
      opts?: { entryFile?: string; languageHint?: string }
    ) => Promise<
      | { ok: true; fileCount: number; byteLength: number }
      | { canceled: true }
      | {
          ok: false;
          reason:
            | 'empty'
            | 'entry-too-large'
            | 'read-failed'
            | 'too-large'
            | 'too-many-files'
            | 'write-failed';
        }
    >;
    /**
     * Extract a `.zip` bundle (raw bytes from the
     * renderer) into a user-chosen empty folder, after authoritative
     * zip-slip / zip-bomb / cap re-validation in main. Returns the new
     * root path so the renderer adopts it via `openProject(rootPath)`.
     * The reject `reason` is a closed enum mirroring
     * `BUNDLE_REJECT_REASONS` plus the two write-time outcomes.
     */
    importBundle: (
      zipBytes: Uint8Array
    ) => Promise<
      | { ok: true; rootPath: string; fileCount: number; entryFile?: string }
      | { canceled: true }
      | {
          ok: false;
          reason:
            | 'empty'
            | 'entry-too-large'
            | 'malformed-zip'
            | 'no-files'
            | 'path-traversal'
            | 'too-large'
            | 'too-many-files'
            | 'zip-bomb'
            | 'non-empty-dir'
            | 'write-failed';
        }
    >;
    /**
     * Returns either the `watchId` string on success or a
     * tagged-union `{ ok: false, diagnostic }` shape when fs.watch
     * registration fails (EACCES, EMFILE, ENOSPC, ENOENT). Callers
     * should branch on the response shape. The diagnostic is also
     * pushed via `onWatcherFailed` so passive subscribers update
     * without polling the return value.
     */
    watchStart: (
      rootId: RootId,
      relativePath?: RelativePath
    ) => Promise<WatchId | { ok: false; diagnostic: WatcherDiagnostic }>;
    watchStop: (watchId: WatchId) => Promise<boolean>;
    onChanged: (callback: (event: FsChangedEvent) => void) => () => void;
    /**
     * Push subscription for typed watcher failures. Main emits
     * one `WatcherDiagnostic` per failed `fs.watch()` registration.
     */
    onWatcherFailed: (callback: (diagnostic: WatcherDiagnostic) => void) => () => void;
    /**
     * Informational push when the watcher reports a sustained
     * burst of null-filename events (Linux inotify overflow, etc.).
     * Renderer surfaces a warning-tone notice; not an error.
     */
    onWatcherDegraded: (callback: (diagnostic: WatcherDiagnostic) => void) => () => void;
  };

  updates: {
    getState: () => Promise<UpdateState>;
    check: () => Promise<UpdateState>;
    restartToApply: () => Promise<boolean>;
    onStateChanged: (callback: (state: UpdateState) => void) => () => void;
  };

  plugins: {
    getInstallDirectory: () => Promise<string | null>;
    list: () => Promise<InstalledPluginRecord[]>;
  };

  license?: {
    getState: () => Promise<LicenseSnapshot>;
    applyToken: (token: string) => Promise<LicenseApplyResult>;
    clear: () => Promise<LicenseClearResult>;
    revalidate: () => Promise<LicenseApplyResult>;
    removeDevice: (deviceIdToRemove: string) => Promise<LicenseRemoveDeviceResult>;
    startTrial: LicenseFlowCall<'license:start-trial'>;
    startEducation: LicenseFlowCall<'license:start-education'>;
    renewEducation: LicenseFlowCall<'license:renew-education'>;
    startRecovery: LicenseFlowCall<'license:start-recovery'>;
  };

  deepLinks: {
    consumePending: () => Promise<DeepLinkTarget | null>;
    markReady: () => void;
    onLink: (callback: (target: DeepLinkTarget) => void) => () => void;
  };
  quickLauncher?: import('./shared/globalQuickLauncher').GlobalQuickLauncherBridge;

  desktopSmoke?: {
    enabled: boolean;
    getConfig: () => Promise<DesktopSmokeConfig | null>;
    capture: (name: string) => Promise<string | null>;
    writeJsonArtifact: (name: string, payload: unknown) => Promise<string | null>;
    finish: (success: boolean) => void;
    /**
     * List of URLs the offline-mode webRequest
     * filter cancelled during the smoke run. Empty when offline mode
     * is off or no requests were attempted.
     */
    getOfflineBlocks: () => Promise<readonly string[]>;
    getMemorySnapshot: () => Promise<DesktopSmokeMemorySnapshot>;
  };

  /**
   * Destructive `replace` policy of the profile-restore flow
   * gates behind a native confirm modal. Result data is 0 to confirm or
   * 1 to cancel (matching `app:confirm-close`); operational dialog
   * failures use the Result error branch. The web stub resolves to a
   * successful cancel so the renderer preserves current data and surfaces
   * an explicit cancellation notice.
   */
  profile: {
    confirmReplace: (
      counts: ProfileConfirmReplaceCounts,
      language?: string
    ) => Promise<ProfileConfirmReplaceResult>;
  };

  /**
   * Recovery surface (Settings → Account → Recovery).
   * `confirmReset` returns Result data 0 (Reset) or 1 (Cancel).
   * `revealFolder` opens the OS file browser at the userData path so a
   * user with a corrupted persisted state can wipe files manually. Web
   * stubs both to safe no-ops.
   */
  recovery: {
    confirmReset: (
      scope: RecoveryResetScope,
      language?: string
    ) => Promise<RecoveryConfirmResetResult>;
    revealFolder: () => Promise<RecoveryRevealFolderResult>;
  };

  /** JS/TS dependency resolution and installation. */
  dependencies: {
    resolveJs: (specifiers: readonly string[], filePath?: string) => Promise<DependencyResolveResult>;
    installJs: (runId: string, specifiers: readonly string[], filePath: string) => Promise<DependencyInstallResult>;
    cancelInstallJs: (runId: string) => Promise<{ cancelled: boolean }>;
    onInstallLogJs: (handler: (event: DependencyInstallLogEvent) => void) => () => void;
    installNative: (language: NativePackageLanguage, specifiers: readonly string[], filePath: string) => Promise<NativeInstallResult>;
    scratchpad?: import('./shared/scratchpadPackages').ScratchpadPackagesBridge;
  };

  /**
   * Git read-only layer. Desktop-only; on web the
   * `git` key is absent and the renderer hides the pill + panel.
   *   - `detect` resolves binary + repo root + branch for a folder.
   *   - `status` returns the per-file porcelain status bucket.
   *   - `diff` returns paired strings for Monaco's diff editor.
   *   - `changes` lists changed paths under an approved folder, or null.
   */
  git?: {
    detect: (folderPath?: string) => Promise<GitDetectResult>;
    status: (repoRoot: string, filePath: string) => Promise<GitFileStatus>;
    diff: (repoRoot: string, filePath: string) => Promise<GitFileDiff>;
    changes?: (repoRoot: string, folderPath: string) => Promise<import('./shared/gitTypes').GitFolderChanges | null>;
    // Reveal repo root in OS file manager. Returns
    // false when the OS refused the open or the path vanished.
    reveal: (repoRoot: string) => Promise<boolean>;
    // Start / stop a `.git/HEAD` watcher for the
    // given repoRoot. Main streams `git:on-head-changed` events to
    // the renderer; the renderer subscribes via `onHeadChanged`.
    watchHead: (repoRoot: string) => Promise<{ ok: boolean }>;
    unwatchHead: (repoRoot: string) => Promise<{ ok: boolean }>;
    onHeadChanged: (
      handler: (payload: GitHeadChangePayload) => void
    ) => () => void;
    onHeadWatcherFailed: (
      handler: (payload: GitHeadWatcherFailurePayload) => void
    ) => () => void;
    onIndexChanged?: (handler: (payload: import('./shared/gitTypes').GitIndexChangePayload) => void) => () => void;
  };
  utilityPopout?: import('./shared/utilityPopout').UtilityPopoutBridge;
}
// Augment Window with Lingua API
interface Window {
  lingua: LinguaAPI;
}

interface MonacoEnvironmentShape {
  getWorker: (workerId: string, label: string) => Worker;
}

declare global {
  var MonacoEnvironment: MonacoEnvironmentShape;
}

declare const __LINGUA_BUILD_DATE__: string | undefined;
declare const __LINGUA_WEBSITE_URL__: string | undefined;
declare const __LINGUA_LICENSE_PUBLIC_KEY_JWK__: string | undefined;
declare const __LINGUA_LICENSE_SERVER_URL__: string | undefined;
declare const __LINGUA_DUCKDB_WASM_URL__: string | null | undefined;
declare const __LINGUA_RUBY_WASM_URL__: string | null | undefined;
declare const __LINGUA_RUBY_34_WASM_URL__: string | null | undefined;
/**
 * Expected sha256 (hex) of the R2-mirrored WASM payloads, computed at
 * build time from the pnpm-lock-verified node_modules files. Non-null
 * only in the standalone web build; the workers verify fetched bytes
 * against these before instantiation.
 */
declare const __LINGUA_DUCKDB_WASM_SHA256__: string | null | undefined;
declare const __LINGUA_RUBY_WASM_SHA256__: string | null | undefined;
declare const __LINGUA_RUBY_34_WASM_SHA256__: string | null | undefined;
declare const __LINGUA_PYODIDE_INDEX_URL__: string | null | undefined;
declare const __LINGUA_E2E_HOOKS__: boolean | undefined;
