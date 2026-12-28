import type { RootId } from '../shared/fs/brandedIds';
import type { LspBridge, LspNotification } from '../shared/lspBridge';
import { contextBridge, ipcRenderer } from 'electron';
import type { HttpDesktopAPI } from '../shared/httpWorkspaceSchema';
import type { SecretVaultBridge } from '../shared/secretVault';
import type { SqlDbBridge } from '../shared/sqlDb';
import type { SqlLocalBridge } from '../shared/sqlLocal';
import type {
  ProjectTerminalBridge,
  ProjectTerminalDataEvent,
  ProjectTerminalExitEvent,
} from '../shared/projectTerminal';
import type { LocalMcpBridge } from '../shared/localMcp';
import type { GlobalQuickLauncherBridge } from '../shared/globalQuickLauncher';
import type { ScratchpadPackagesBridge } from '../shared/scratchpadPackages';
import type { PythonDebuggerBridge } from '../shared/pythonDebugger';
import type { GoDebuggerBridge } from '../shared/goDebugger';
import type { RustDebuggerBridge } from '../shared/rustDebugger';
import type { RustEditionPreference } from '../shared/rustEdition';
import type {
  EducationRenewInput,
  EducationStartInput,
  LicenseRecoverInput,
  TrialStartInput,
} from '../shared/licenseServerTypes';
import { typedInvoke, typedOn, typedSend } from './ipcTyped';
import { DESKTOP_SMOKE_FLAG } from '../shared/desktopSmoke';
import type { UtilityPopoutBridge } from '../shared/utilityPopout';
import {
  JS_SANDBOX_PORT_MESSAGE_TYPE,
  type JsSandboxBridge,
} from '../shared/jsSandbox';

// Transfer isolated JS runner MessagePorts directly into the renderer main world
// so execution payloads stay on native HTML Structured Clone (not contextBridge).
ipcRenderer.on(
  'js-sandbox:port',
  (event, payload: { handshakeToken?: unknown } | undefined) => {
    const port = event.ports[0];
    const handshakeToken =
      typeof payload?.handshakeToken === 'string' ? payload.handshakeToken : '';
    if (!port || !handshakeToken) return;
    window.postMessage(
      { type: JS_SANDBOX_PORT_MESSAGE_TYPE, handshakeToken },
      window.location.origin,
      [port]
    );
  }
);

const jsSandbox: JsSandboxBridge = {
  ensureReady: handshakeToken => typedInvoke('js-sandbox:ensure-ready', handshakeToken),
  restart: () => typedInvoke('js-sandbox:restart'),
  onProcessGone: handler => typedOn('js-sandbox:process-gone', handler),
  onEvicted: handler => typedOn('js-sandbox:evicted', () => handler()),
};

const lsp: LspBridge = {
  resolveTarget: (rootId: RootId, uri: string) => typedInvoke('lsp:resolve-target', rootId, uri),
  rust: {
    start: (rootId?: RootId) => typedInvoke('lsp:rust:start', rootId),
    restart: () => typedInvoke('lsp:rust:restart'),
    stop: () => typedInvoke('lsp:rust:stop'),
    status: () => typedInvoke('lsp:rust:status'),
    request: (method: string, params: unknown) => typedInvoke('lsp:rust:request', method, params),
    notify: (method: string, params: unknown) => {
      typedSend('lsp:rust:notify', method, params);
    },
    onNotification: (callback: (notification: LspNotification) => void) =>
      typedOn('lsp:rust:notification', callback),
    onStatusChanged: (callback: (status: RustAnalyzerStatus) => void) =>
      typedOn('lsp:rust:status', callback),
  },
  go: {
    start: (rootId?: RootId) => typedInvoke('lsp:go:start', rootId),
    restart: () => typedInvoke('lsp:go:restart'),
    stop: () => typedInvoke('lsp:go:stop'),
    status: () => typedInvoke('lsp:go:status'),
    request: (method: string, params: unknown) => typedInvoke('lsp:go:request', method, params),
    notify: (method: string, params: unknown) => {
      typedSend('lsp:go:notify', method, params);
    },
    onNotification: (callback: (notification: LspNotification) => void) =>
      typedOn('lsp:go:notification', callback),
    onStatusChanged: (callback: (status: GoplsStatus) => void) =>
      typedOn('lsp:go:status', callback),
  },
};


const desktopSmokeEnabled =
  process.env.LINGUA_DESKTOP_SMOKE === '1' ||
  process.argv.includes(DESKTOP_SMOKE_FLAG);

const http: HttpDesktopAPI = {
  execute: (runId, request, options) =>
    typedInvoke('http:execute', runId, request, options),
  cancel: (runId) => typedInvoke('http:cancel', runId),
  onProgress: (handler) => typedOn('http:stream-progress', handler),
};

const projectTerminal: ProjectTerminalBridge = {
  start: (rootId, columns, rows) =>
    typedInvoke('project-terminal:start', rootId, columns, rows),
  write: (sessionId, data) =>
    typedInvoke('project-terminal:write', sessionId, data),
  resize: (sessionId, columns, rows) =>
    typedInvoke('project-terminal:resize', sessionId, columns, rows),
  stop: sessionId => typedInvoke('project-terminal:stop', sessionId),
  ack: (sessionId, charCount) =>
    typedSend('project-terminal:ack', sessionId, charCount),
  onData: (handler: (event: ProjectTerminalDataEvent) => void) =>
    typedOn('project-terminal:data', handler),
  onExit: (handler: (event: ProjectTerminalExitEvent) => void) =>
    typedOn('project-terminal:exit', handler),
};

const localMcp: LocalMcpBridge = {
  getState: () => typedInvoke('local-mcp:get-state'),
  start: (rootId, acknowledgement) =>
    typedInvoke('local-mcp:start', rootId, acknowledgement),
  stop: () => typedInvoke('local-mcp:stop'),
  onStateChanged: handler => typedOn('local-mcp:state-changed', handler),
};

const pythonDebugger: PythonDebuggerBridge = {
  start: request => typedInvoke('debugger:python:start', request),
  command: (sessionId, command) =>
    typedInvoke('debugger:python:command', sessionId, command),
  syncBreakpoints: (sessionId, breakpoints) =>
    typedInvoke('debugger:python:sync-breakpoints', sessionId, breakpoints),
  syncWatches: (sessionId, watches) =>
    typedInvoke('debugger:python:sync-watches', sessionId, watches),
  stop: sessionId => typedInvoke('debugger:python:stop', sessionId),
};

const goDebugger: GoDebuggerBridge = {
  start: request => typedInvoke('debugger:go:start', request),
  command: (sessionId, command) => typedInvoke('debugger:go:command', sessionId, command),
  syncBreakpoints: (sessionId, breakpoints) =>
    typedInvoke('debugger:go:sync-breakpoints', sessionId, breakpoints),
  syncWatches: (sessionId, watches) =>
    typedInvoke('debugger:go:sync-watches', sessionId, watches),
  stop: sessionId => typedInvoke('debugger:go:stop', sessionId),
};

const rustDebugger: RustDebuggerBridge = {
  start: request => typedInvoke('debugger:rust:start', request),
  command: (sessionId, command) => typedInvoke('debugger:rust:command', sessionId, command),
  syncBreakpoints: (sessionId, breakpoints) =>
    typedInvoke('debugger:rust:sync-breakpoints', sessionId, breakpoints),
  syncWatches: (sessionId, watches) =>
    typedInvoke('debugger:rust:sync-watches', sessionId, watches),
  stop: sessionId => typedInvoke('debugger:rust:stop', sessionId),
};

const quickLauncher: GlobalQuickLauncherBridge = {
  get: () => typedInvoke('app:get-global-quick-launcher'),
  set: (config) => typedInvoke('app:set-global-quick-launcher', config),
  onOpen: (callback) => typedOn('app:quick-launcher-open', () => callback()),
};

const scratchpadPackages: ScratchpadPackagesBridge = {
  list: () => typedInvoke('dependencies:scratchpad:list'),
  install: (specifiers) => typedInvoke('dependencies:scratchpad:install', specifiers),
  remove: (name) => typedInvoke('dependencies:scratchpad:remove', name),
  clear: () => typedInvoke('dependencies:scratchpad:clear'),
};

const utilityPopout: UtilityPopoutBridge = {
  open: (utilityId, options) => typedInvoke('utility-popout:open', utilityId, options),
  getState: (utilityId) => typedInvoke('utility-popout:get-state', utilityId),
  setAlwaysOnTop: (alwaysOnTop) =>
    typedInvoke('utility-popout:set-always-on-top', alwaysOnTop),
  focusMain: () => typedInvoke('utility-popout:focus-main'),
  listOpen: () => typedInvoke('utility-popout:list-open'),
  syncTheme: (theme) => typedSend('utility-popout:sync-theme', theme),
  onStateChanged: (callback) => typedOn('utility-popout:state-changed', callback),
  onThemeChanged: (callback) => typedOn('utility-popout:theme-changed', callback),
  onOpenWindowsChanged: (callback) =>
    typedOn('utility-popout:open-windows-changed', callback),
};

contextBridge.exposeInMainWorld('lingua', {
  platform: process.platform,

  getSystemLanguages: () => typedInvoke('app:get-system-languages'),
  getAppInfo: () => typedInvoke('app:get-info'),
  openExternal: (url: string) => typedInvoke('app:open-external', url),
  consumeStorageMigrationNotice: () => typedInvoke('app:consume-storage-migration-notice'),
  consumeRendererRecovery: () => typedInvoke('app:consume-renderer-recovery'),
  http,
  pythonDebugger,
  goDebugger,
  rustDebugger,

  deepLinks: {
    consumePending: () => typedInvoke('app:consume-pending-deep-link'),
    markReady: () => typedSend('app:deep-link-renderer-ready'),
    onLink: (callback: (target: DeepLinkTarget) => void) =>
      typedOn('app:deep-link', callback),
  },

  quickLauncher,

  // Go runner IPC
  go: {
    detect: (userEnv?: Record<string, string>) =>
      typedInvoke('go:detect', userEnv),
    // userEnv flows through to the Go subprocess and is
    // merged over the minimal host allowlist in main. The
    // renderer-side env-vars store already validated + sanitized the
    // record before handing it off.
    compile: (
      sourceCode: string,
      userEnv?: Record<string, string>,
      messages?: NativeRunnerMessages,
      runId?: string
    ) => typedInvoke('go:compile', sourceCode, userEnv, messages, runId),
    stop: (runId: string) => typedInvoke('go:stop', runId),
    chooseBinary: () => typedInvoke('go:choose-binary'),
    chosenBinary: () => typedInvoke('go:chosen-binary'),
    clearBinary: () => typedInvoke('go:clear-binary'),
  },

  // Rust runner IPC
  rust: {
    detect: (userEnv?: Record<string, string>) =>
      typedInvoke('rust:detect', userEnv),
    // userEnv flows through to rustc + spawn. The
    // renderer-side envVarsStore already sanitized the record; main
    // only adds the host allowlist under it.
    run: (
      sourceCode: string,
      userEnv?: Record<string, string>,
      messages?: NativeRunnerMessages,
      runId?: string,
      edition?: RustEditionPreference
    ) => typedInvoke('rust:run', sourceCode, userEnv, messages, runId, edition),
    stop: (runId: string) => typedInvoke('rust:stop', runId),
    chooseBinary: () => typedInvoke('rust:choose-binary'),
    chosenBinary: () => typedInvoke('rust:chosen-binary'),
    clearBinary: () => typedInvoke('rust:clear-binary'),
  },

  // Desktop Ruby child-spawn IPC. Distinct from the
  // worker-mode WASM runner (@ruby/wasm-wasi); the desktop subprocess
  // path lets the user code see system gems + native performance.
  // Web build's adapter (src/web/adapter.ts) deliberately omits this
  // surface — the renderer falls back to the WASM worker.
  ruby: {
    detect: (userEnv?: Record<string, string>, force?: boolean) =>
      typedInvoke('ruby:detect', userEnv, force),
    run: (source: string, options?: RubyRunInvokeOptions) =>
      typedInvoke('ruby:run', source, options),
    stop: (runId: string) => typedInvoke('ruby:stop', runId),
  },

  // Desktop Node child-spawn IPC. Distinct from the
  // worker-mode JS runner (which executes inside a sandboxed
  // WebWorker on the renderer side). The Node mode runs the user's
  // code in a real `node` subprocess on the desktop host so full
  // built-ins (`fs`, `path`, `http`, …) are available.
  node: {
    detect: (userEnv?: Record<string, string>, force?: boolean) =>
      typedInvoke('node:detect', userEnv, force),
    run: (source: string, options?: NodeRunInvokeOptions) =>
      typedInvoke('node:run', source, options),
    stop: (runId: string) => typedInvoke('node:stop', runId),
  },

  // Desktop Deno child-spawn IPC. Runs TS/JS directly; sandboxed
  // to the temp dir via --allow-read. Web adapter omits this surface.
  deno: {
    detect: (userEnv?: Record<string, string>, force?: boolean) =>
      typedInvoke('deno:detect', userEnv, force),
    run: (source: string, options?: AltJsRunInvokeOptions) =>
      typedInvoke('deno:run', source, options),
    stop: (runId: string) => typedInvoke('deno:stop', runId),
  },

  // Desktop Bun child-spawn IPC. Same shape as deno.
  bun: {
    detect: (userEnv?: Record<string, string>, force?: boolean) =>
      typedInvoke('bun:detect', userEnv, force),
    run: (source: string, options?: AltJsRunInvokeOptions) =>
      typedInvoke('bun:run', source, options),
    stop: (runId: string) => typedInvoke('bun:stop', runId),
  },

  // Formatter IPC — gofmt / rustfmt / python pipe source via stdin
  format: {
    gofmt: (source: string) => typedInvoke('format:gofmt', source),
    rustfmt: (source: string, edition?: RustEditionPreference) =>
      typedInvoke('format:rustfmt', source, edition),
    python: (source: string) => typedInvoke('format:python', source),
  },

  // Consent mirror — renderer pushes the telemetry/crash opt-in value so
  // main can read it before creating the window.
  consent: {
    set: (value: 'granted' | 'declined' | 'unset') =>
      typedInvoke('consent:set', value),
  },

  // Encrypted secret vault; values are encrypted in main with safeStorage.
  secrets: {
    status: () => typedInvoke('secrets:status'),
    set: (id: string, value: string) => typedInvoke('secrets:set', id, value),
    get: (id: string) => typedInvoke('secrets:get', id),
    delete: (id: string) => typedInvoke('secrets:delete', id),
    list: (prefix: string) => typedInvoke('secrets:list', prefix),
  } satisfies SecretVaultBridge,

  // Desktop database client; passwords go to main and never come back.
  db: {
    catalog: () => typedInvoke('sql-db:catalog'),
    save: (draft, id, password, sshPassword) => typedInvoke('sql-db:save', draft, id, password, sshPassword),
    delete: (id) => typedInvoke('sql-db:delete', id),
    openAdhoc: (draft, password, sshPassword) => typedInvoke('sql-db:open-adhoc', draft, password, sshPassword),
    sessionPassword: (id, password, kind) => typedInvoke('sql-db:session-password', id, password, kind),
    trustHostKey: (host, port, fingerprint) => typedInvoke('sql-db:trust-host-key', host, port, fingerprint),
    sshInfo: (alias) => typedInvoke('sql-db:ssh-info', alias),
    test: (target) => typedInvoke('sql-db:test', target),
    execute: (runId, connectionId, sql, options) => typedInvoke('sql-db:execute', runId, connectionId, sql, options),
    fetch: (runId, limit, maxBytes) => typedInvoke('sql-db:fetch', runId, limit, maxBytes),
    cancel: (runId) => typedInvoke('sql-db:cancel', runId),
    closeRun: (runId) => typedInvoke('sql-db:close-run', runId),
    estimate: (connectionId, sql) => typedInvoke('sql-db:estimate', connectionId, sql),
    pickFile: (kind) => typedInvoke('sql-db:pick-file', kind),
    introspect: (connectionId, request) => typedInvoke('sql-db:introspect', connectionId, request),
    importFile: (source) => typedInvoke('sql-db:import-file', source),
    importEnv: (rootId) => typedInvoke('sql-db:import-env', rootId),
    exportCatalog: () => typedInvoke('sql-db:export'),
    applyEdits: (connectionId, table, changes, confirmName) => typedInvoke('sql-db:apply-edits', connectionId, table, changes, confirmName),
    stageRemote: (request) => typedInvoke('sql-db:stage-remote', request),
    cancelStageRemote: (stageId) => typedInvoke('sql-db:cancel-stage-remote', stageId),
  } satisfies SqlDbBridge,

  // Native Local SQL engine; main keeps every path and serves ids only to this window.
  sqlLocal: {
    status: () => typedInvoke('sql-local:status'),
    open: (persist) => typedInvoke('sql-local:open', persist),
    connect: (engineId) => typedInvoke('sql-local:connect', engineId),
    query: (connectionId, sql) => typedInvoke('sql-local:query', connectionId, sql),
    stream: (connectionId, sql) => typedInvoke('sql-local:stream', connectionId, sql),
    next: (streamId) => typedInvoke('sql-local:next', streamId),
    cancel: (connectionId) => typedInvoke('sql-local:cancel', connectionId),
    closeConnection: (connectionId) => typedInvoke('sql-local:close-connection', connectionId),
    registerFile: (engineId, name, bytes) => typedInvoke('sql-local:register-file', engineId, name, bytes),
    registerEmptyFile: (engineId, name) => typedInvoke('sql-local:register-empty-file', engineId, name),
    dropFile: (engineId, name) => typedInvoke('sql-local:drop-file', engineId, name),
    readFile: (engineId, name) => typedInvoke('sql-local:read-file', engineId, name),
    terminate: (engineId, force) => typedInvoke('sql-local:terminate', engineId, force),
    clearDatabase: () => typedInvoke('sql-local:clear-database'),
    databaseBytes: () => typedInvoke('sql-local:database-bytes'),
    mountedFolder: () => typedInvoke('sql-local:mounted-folder'),
    mountProjectFolder: (rootId) => typedInvoke('sql-local:mount-project', rootId),
    pickMountedFolder: () => typedInvoke('sql-local:pick-folder'),
    unmountFolder: () => typedInvoke('sql-local:unmount-folder'),
  } satisfies SqlLocalBridge,

  // Env-snapshot bridge . Intentionally returns an empty
  // record today: host `process.env` stays in main until runner integration
  // lands so secrets never cross into the renderer. The API shape still
  // exists now so a later change can wire against a stable contract later.
  env: {
    snapshot: () => typedInvoke('env:snapshot'),
  },

  typescript: {
    strip: (code: string) => typedInvoke('typescript:strip', code),
  },

  projectTests: {
    detect: (rootId: RootId) => typedInvoke('project-tests:detect', rootId),
    run: (rootId: RootId, framework: ProjectTestFramework, runId: string, scope?: ProjectTestScope) =>
      typedInvoke('project-tests:run', rootId, framework, runId, scope),
    stop: (rootId: RootId, runId: string) =>
      typedInvoke('project-tests:stop', rootId, runId),
    onOutput: (handler: (event: ProjectTestOutputEvent) => void) =>
      typedOn('project-tests:output', handler),
  },

  projectTerminal,
  localMcp,

  // Desktop LSP bridges. The renderer
  // never talks to rust-analyzer or gopls directly; high-level
  // commands go through these handles and notifications stream back
  // via `onNotification` / `onStatusChanged`. Both launchers are
  // owned by main and disposed on `before-quit`.
  lsp,

  // App lifecycle IPC
  confirmClose: (dirtyFileNames: string[], language?: string) =>
    typedInvoke('app:confirm-close', dirtyFileNames, language),
  confirmCloseTab: (fileName: string, language?: string) =>
    typedInvoke('app:confirm-close-tab', fileName, language),
  onBeforeClose: (callback: () => void) =>
    typedOn('app:before-close', () => callback()),
  forceClose: () => typedSend('app:force-close'),
  cancelClose: () => typedSend('app:cancel-close'),

  // File system IPC — capability sandbox. Preload is a narrow typed
  // pass-through; main owns approval checks, capability resolution, and
  // containment validation for every rootId + relativePath pair.
  fs: {
    selectDirectory: () => typedInvoke('fs:select-directory'),
    selectFile: () => typedInvoke('fs:select-file'),
    saveDialog: (defaultName: string, defaultDir?: string) =>
      typedInvoke('fs:save-dialog', defaultName, defaultDir),
    reopenRoot: (absolutePath: string) =>
      typedInvoke('fs:reopen-root', absolutePath),
    reopenFile: (absolutePath: string) =>
      typedInvoke('fs:reopen-file', absolutePath),
    classifyBlockedPath: (absolutePath: string) =>
      typedInvoke('fs:classify-blocked-path', absolutePath),
    revokeRoot: (rootId: RootId) => typedInvoke('fs:revoke-root', rootId),
    readdir: (rootId: RootId, relativePath: RelativePath) =>
      typedInvoke('fs:readdir', rootId, relativePath),
    listAllFiles: (rootId: RootId, relativePath?: RelativePath) =>
      typedInvoke('fs:listAllFiles', rootId, relativePath),
    searchInFiles: (
      rootId: RootId,
      relativePath: RelativePath,
      query: string,
      options?: FsSearchOptions
    ) => typedInvoke('fs:searchInFiles', rootId, relativePath, query, options),
    // Preview + apply replace-in-files.
    replaceInFiles: (
      rootId: RootId,
      relativePath: RelativePath,
      query: string,
      replacement: string,
      options?: FsReplaceOptions
    ) =>
      typedInvoke(
        'fs:replaceInFiles',
        rootId,
        relativePath,
        query,
        replacement,
        options
      ),
    applyReplaceInFile: (
      rootId: RootId,
      relativePath: RelativePath,
      query: string,
      replacement: string,
      options?: FsReplaceOptions
    ) =>
      typedInvoke(
        'fs:applyReplaceInFile',
        rootId,
        relativePath,
        query,
        replacement,
        options
      ),
    stat: (rootId: RootId, relativePath: RelativePath) =>
      typedInvoke('fs:stat', rootId, relativePath),
    read: (rootId: RootId, relativePath: RelativePath) =>
      typedInvoke('fs:read', rootId, relativePath),
    readBytes: (rootId: RootId, relativePath: RelativePath) =>
      typedInvoke('fs:read-bytes', rootId, relativePath),
    write: (rootId: RootId, relativePath: RelativePath, content: string) =>
      typedInvoke('fs:write', rootId, relativePath, content),
    writeDocument: (rootId: RootId, relativePath: RelativePath, content: string, expectedHash: string | null) => typedInvoke('fs:write-document', rootId, relativePath, content, expectedHash),
    delete: (
      rootId: RootId,
      relativePath: RelativePath,
      isDirectory?: boolean,
      language?: string
    ) => typedInvoke('fs:delete', rootId, relativePath, isDirectory, language),
    rename: (rootId: RootId, relativeOldPath: RelativePath, newName: string) =>
      typedInvoke('fs:rename', rootId, relativeOldPath, newName),
    mkdir: (rootId: RootId, relativePath: RelativePath) =>
      typedInvoke('fs:mkdir', rootId, relativePath),
    touch: (rootId: RootId, relativePath: RelativePath) =>
      typedInvoke('fs:touch', rootId, relativePath),
    // Surface the entry in the OS file
    // manager (Finder / Explorer / Nautilus). Web build no-ops via
    // the FSA adapter (no underlying absolute path).
    revealInFinder: (rootId: RootId, relativePath: RelativePath) =>
      typedInvoke('fs:reveal-in-finder', rootId, relativePath),
    // Project zip bundles. Export packs the root into
    // a `.zip` via a save dialog; import extracts renderer-supplied
    // bytes into a chosen folder after authoritative re-validation.
    exportBundle: (
      rootId: RootId,
      opts?: { entryFile?: string; languageHint?: string }
    ) => typedInvoke('fs:exportBundle', rootId, opts),
    importBundle: (zipBytes: Uint8Array) =>
      typedInvoke('fs:importBundle', zipBytes),
    watchStart: (rootId: RootId, relativePath?: RelativePath) =>
      typedInvoke('fs:watch-start', rootId, relativePath),
    watchStop: (watchId: WatchId) => typedInvoke('fs:watch-stop', watchId),
    onChanged: (
      callback: (event: {
        rootId: string;
        relativePath: string;
        eventType: string;
        filename: string | null;
      }) => void
    ) => typedOn('fs:changed', callback),
    // Typed watcher-failure subscription. Main emits this
    // when fs.watch() throws on registration (EACCES, EMFILE, etc.).
    onWatcherFailed: (callback: (diagnostic: WatcherDiagnostic) => void) =>
      typedOn('fs:watcher-failed', callback),
    // Informational degraded signal when the watcher reports
    // a sustained burst of null-filename events (Linux inotify
    // overflow). Renderer surfaces a warning-tone notice.
    onWatcherDegraded: (callback: (diagnostic: WatcherDiagnostic) => void) =>
      typedOn('fs:watcher-degraded', callback),
  },

  updates: {
    getState: () => typedInvoke('updates:get-state'),
    check: () => typedInvoke('updates:check'),
    restartToApply: () => typedInvoke('updates:restart'),
    onStateChanged: (callback: (state: UpdateState) => void) =>
      typedOn('updates:state-changed', callback),
  },

  plugins: {
    getInstallDirectory: () => typedInvoke('plugins:get-install-directory'),
    list: () => typedInvoke('plugins:list'),
  },

  // License bridge . Main owns persistence + verification;
  // the renderer mirrors the snapshot into its zustand store and forwards
  // every mutation through here so localStorage stays out of the desktop
  // licensing path.
  license: {
    getState: () => typedInvoke('license:get-state'),
    applyToken: (token: string) => typedInvoke('license:apply-token', token),
    clear: () => typedInvoke('license:clear'),
    revalidate: () => typedInvoke('license:revalidate'),
    // desktop-side parallel of the web wrapper's
    // `removeDevice`. Renderer's licenseStore desktop branch
    // delegates here when the user clicks Remove on a non-current
    // row in Settings → License or inside the exhausted-devices
    // modal. Returns the shared Result data envelope with a snapshot
    // so callers do not need a separate getState round-trip.
    removeDevice: (deviceIdToRemove: string) =>
      typedInvoke('license:remove-device', deviceIdToRemove),
    // License-server flows started from Settings; main sends the request.
    startTrial: (input: TrialStartInput) => typedInvoke('license:start-trial', input),
    startEducation: (input: EducationStartInput) =>
      typedInvoke('license:start-education', input),
    renewEducation: (input: EducationRenewInput) =>
      typedInvoke('license:renew-education', input),
    startRecovery: (input: LicenseRecoverInput) =>
      typedInvoke('license:start-recovery', input),
  },

  desktopSmoke: {
    enabled: desktopSmokeEnabled,
    getConfig: () => typedInvoke('desktop-smoke:get-config'),
    capture: (name: string) => typedInvoke('desktop-smoke:capture', name),
    writeJsonArtifact: (name: string, payload: unknown) =>
      typedInvoke('desktop-smoke:write-json-artifact', name, payload),
    finish: (success: boolean) => typedSend('desktop-smoke:finish', success),
    getOfflineBlocks: () => typedInvoke('desktop-smoke:get-offline-blocks'),
    getMemorySnapshot: () => typedInvoke('desktop-smoke:get-memory-snapshot'),
  },

  // Destructive `replace` policy of the profile-restore
  // flow gates behind a native confirm modal. `merge` and `preserve`
  // skip this round-trip and apply directly.
  profile: {
    confirmReplace: (counts: ProfileConfirmReplaceCounts, language?: string) =>
      typedInvoke('profile:confirm-replace', counts, language),
  },

  // Recovery surface in Settings → Account.
  recovery: {
    confirmReset: (scope: RecoveryResetScope, language?: string) =>
      typedInvoke('recovery:confirm-reset', scope, language),
    revealFolder: () => typedInvoke('recovery:reveal-folder'),
  },

  // JS / TS dependency resolution and
  // installation. `resolveJs` is read-only; the install path adds
  // `installJs` (spawn via main with `shell: false`),
  // `cancelInstallJs` (SIGTERM → SIGKILL keyed by runId), and
  // `onInstallLogJs` (streams subprocess stdout / stderr lines back
  // for the panel's log surface).
  dependencies: {
    resolveJs: (specifiers: readonly string[], filePath?: string) =>
      typedInvoke('dependencies:js:resolve', specifiers, filePath),
    installJs: (
      runId: string,
      specifiers: readonly string[],
      filePath: string
    ) => typedInvoke('dependencies:js:install', runId, specifiers, filePath),
    cancelInstallJs: (runId: string) =>
      typedInvoke('dependencies:js:install:cancel', runId),
    onInstallLogJs: (handler: (event: DependencyInstallLogEvent) => void) =>
      typedOn('dependencies:js:install:log', handler),
    // Go / Rust / Ruby install (go get / cargo add / bundle add).
    installNative: (
      language: NativePackageLanguage,
      specifiers: readonly string[],
      filePath: string
    ) => typedInvoke('dependencies:native:install', language, specifiers, filePath),
    scratchpad: scratchpadPackages,
  },

  // Git read-only layer. Three channels:
  //   - detect: probe binary + repo root + branch for a folder
  //   - status: per-file porcelain status bucket
  //   - diff: paired strings for Monaco's diff editor
  // Web build uses a no-op stub registered below (preload/web.ts);
  // this implementation runs in Electron preload only.
  git: {
    detect: (folderPath?: string) => typedInvoke('git:detect', folderPath),
    status: (repoRoot: string, filePath: string) =>
      typedInvoke('git:status', repoRoot, filePath),
    diff: (repoRoot: string, filePath: string) =>
      typedInvoke('git:diff', repoRoot, filePath),
    changes: (repoRoot: string, folderPath: string) =>
      typedInvoke('git:changes', repoRoot, folderPath),
    // Reveal repo working tree in the OS file
    // manager. Returns false when the path disappeared between the
    // context-menu open and the click, or when the OS rejected the
    // open. Renderer surfaces a localized notice on false.
    reveal: (repoRoot: string) => typedInvoke('git:reveal', repoRoot),
    // Start a `.git/HEAD` watcher for `repoRoot`.
    // Main streams `git:on-head-changed` events to the renderer; the
    // renderer subscribes via `onHeadChanged`. Calling twice for the
    // same repoRoot is a no-op.
    watchHead: (repoRoot: string) => typedInvoke('git:watch-head', repoRoot),
    unwatchHead: (repoRoot: string) =>
      typedInvoke('git:unwatch-head', repoRoot),
    onHeadChanged: (handler: (payload: GitHeadChangePayload) => void) =>
      typedOn('git:on-head-changed', handler),
    onHeadWatcherFailed: (
      handler: (payload: GitHeadWatcherFailurePayload) => void
    ) => typedOn('git:on-head-watcher-failed', handler),
    onIndexChanged: (handler: (payload: import('../shared/gitTypes').GitIndexChangePayload) => void) =>
      typedOn('git:on-index-changed', handler),
  },
  utilityPopout,
  jsSandbox,
});
