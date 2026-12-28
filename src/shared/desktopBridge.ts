/**
 * Transport-agnostic factory for the `window.lingua` desktop bridge.
 *
 * Both Electron preload (`src/preload/index.ts`) and the Rust `wry` desktop
 * shell (`src/preload/wryBridgeEntry.ts`) delegate here so every IPC channel
 * has a single typed definition bound to `src/shared/ipcContract.ts`.
 */

import type { RootId } from './fs/brandedIds';
import type { LspBridge, LspNotification } from './lspBridge';
import type { HttpDesktopAPI } from './httpWorkspaceSchema';
import type { SecretVaultBridge } from './secretVault';
import type { SqlDbBridge } from './sqlDb';
import type { SqlLocalBridge } from './sqlLocal';
import type {
  ProjectTerminalBridge,
  ProjectTerminalDataEvent,
  ProjectTerminalExitEvent,
} from './projectTerminal';
import type { LocalMcpBridge } from './localMcp';
import type { GlobalQuickLauncherBridge } from './globalQuickLauncher';
import type { ScratchpadPackagesBridge } from './scratchpadPackages';
import type { PythonDebuggerBridge } from './pythonDebugger';
import type { GoDebuggerBridge } from './goDebugger';
import type { RustDebuggerBridge } from './rustDebugger';
import type { RustEditionPreference } from './rustEdition';
import type {
  EducationRenewInput,
  EducationStartInput,
  LicenseRecoverInput,
  TrialStartInput,
} from './licenseServerTypes';
import type {
  IpcInvokeArgs,
  IpcInvokeChannel,
  IpcInvokeResult,
  IpcPushChannel,
  IpcPushPayload,
  IpcSendArgs,
  IpcSendChannel,
} from './ipcContract';
import type { UtilityPopoutBridge } from './utilityPopout';

export interface ClientTransport {
  invoke<C extends IpcInvokeChannel>(
    channel: C,
    ...args: IpcInvokeArgs<C>
  ): Promise<IpcInvokeResult<C>>;
  send<C extends IpcSendChannel>(channel: C, ...args: IpcSendArgs<C>): void;
  on<C extends IpcPushChannel>(
    channel: C,
    callback: (payload: IpcPushPayload<C>) => void
  ): () => void;
}

export interface DesktopBridgeOptions {
  readonly transport: ClientTransport;
  readonly platform: string;
  readonly desktopSmokeEnabled: boolean;
}

export function createDesktopBridge({
  transport,
  platform,
  desktopSmokeEnabled,
}: DesktopBridgeOptions) {
  const { invoke, send, on } = transport;

  const lsp: LspBridge = {
    resolveTarget: (rootId: RootId, uri: string) => invoke('lsp:resolve-target', rootId, uri),
    rust: {
      start: (rootId?: RootId) => invoke('lsp:rust:start', rootId),
      restart: () => invoke('lsp:rust:restart'),
      stop: () => invoke('lsp:rust:stop'),
      status: () => invoke('lsp:rust:status'),
      request: (method: string, params: unknown) => invoke('lsp:rust:request', method, params),
      notify: (method: string, params: unknown) => {
        send('lsp:rust:notify', method, params);
      },
      onNotification: (callback: (notification: LspNotification) => void) =>
        on('lsp:rust:notification', callback),
      onStatusChanged: (callback: (status: RustAnalyzerStatus) => void) =>
        on('lsp:rust:status', callback),
    },
    go: {
      start: (rootId?: RootId) => invoke('lsp:go:start', rootId),
      restart: () => invoke('lsp:go:restart'),
      stop: () => invoke('lsp:go:stop'),
      status: () => invoke('lsp:go:status'),
      request: (method: string, params: unknown) => invoke('lsp:go:request', method, params),
      notify: (method: string, params: unknown) => {
        send('lsp:go:notify', method, params);
      },
      onNotification: (callback: (notification: LspNotification) => void) =>
        on('lsp:go:notification', callback),
      onStatusChanged: (callback: (status: GoplsStatus) => void) =>
        on('lsp:go:status', callback),
    },
  };

  const http: HttpDesktopAPI = {
    execute: (runId, request, options) => invoke('http:execute', runId, request, options),
    cancel: (runId) => invoke('http:cancel', runId),
    onProgress: (handler) => on('http:stream-progress', handler),
  };

  const projectTerminal: ProjectTerminalBridge = {
    start: (rootId, columns, rows) => invoke('project-terminal:start', rootId, columns, rows),
    write: (sessionId, data) => invoke('project-terminal:write', sessionId, data),
    resize: (sessionId, columns, rows) =>
      invoke('project-terminal:resize', sessionId, columns, rows),
    stop: (sessionId) => invoke('project-terminal:stop', sessionId),
    ack: (sessionId, charCount) => send('project-terminal:ack', sessionId, charCount),
    onData: (handler: (event: ProjectTerminalDataEvent) => void) =>
      on('project-terminal:data', handler),
    onExit: (handler: (event: ProjectTerminalExitEvent) => void) =>
      on('project-terminal:exit', handler),
  };

  const localMcp: LocalMcpBridge = {
    getState: () => invoke('local-mcp:get-state'),
    start: (rootId, acknowledgement) => invoke('local-mcp:start', rootId, acknowledgement),
    stop: () => invoke('local-mcp:stop'),
    onStateChanged: (handler) => on('local-mcp:state-changed', handler),
  };

  const pythonDebugger: PythonDebuggerBridge = {
    start: (request) => invoke('debugger:python:start', request),
    command: (sessionId, command) => invoke('debugger:python:command', sessionId, command),
    syncBreakpoints: (sessionId, breakpoints) =>
      invoke('debugger:python:sync-breakpoints', sessionId, breakpoints),
    syncWatches: (sessionId, watches) => invoke('debugger:python:sync-watches', sessionId, watches),
    stop: (sessionId) => invoke('debugger:python:stop', sessionId),
  };

  const goDebugger: GoDebuggerBridge = {
    start: (request) => invoke('debugger:go:start', request),
    command: (sessionId, command) => invoke('debugger:go:command', sessionId, command),
    syncBreakpoints: (sessionId, breakpoints) =>
      invoke('debugger:go:sync-breakpoints', sessionId, breakpoints),
    syncWatches: (sessionId, watches) => invoke('debugger:go:sync-watches', sessionId, watches),
    stop: (sessionId) => invoke('debugger:go:stop', sessionId),
  };

  const rustDebugger: RustDebuggerBridge = {
    start: (request) => invoke('debugger:rust:start', request),
    command: (sessionId, command) => invoke('debugger:rust:command', sessionId, command),
    syncBreakpoints: (sessionId, breakpoints) =>
      invoke('debugger:rust:sync-breakpoints', sessionId, breakpoints),
    syncWatches: (sessionId, watches) => invoke('debugger:rust:sync-watches', sessionId, watches),
    stop: (sessionId) => invoke('debugger:rust:stop', sessionId),
  };

  const quickLauncher: GlobalQuickLauncherBridge = {
    get: () => invoke('app:get-global-quick-launcher'),
    set: (config) => invoke('app:set-global-quick-launcher', config),
    onOpen: (callback) => on('app:quick-launcher-open', () => callback()),
  };

  const scratchpadPackages: ScratchpadPackagesBridge = {
    list: () => invoke('dependencies:scratchpad:list'),
    install: (specifiers) => invoke('dependencies:scratchpad:install', specifiers),
    remove: (name) => invoke('dependencies:scratchpad:remove', name),
    clear: () => invoke('dependencies:scratchpad:clear'),
  };

  const utilityPopout: UtilityPopoutBridge = {
    open: (utilityId, options) => invoke('utility-popout:open', utilityId, options),
    getState: (utilityId) => invoke('utility-popout:get-state', utilityId),
    setAlwaysOnTop: (alwaysOnTop) => invoke('utility-popout:set-always-on-top', alwaysOnTop),
    focusMain: () => invoke('utility-popout:focus-main'),
    listOpen: () => invoke('utility-popout:list-open'),
    syncTheme: (theme) => send('utility-popout:sync-theme', theme),
    onStateChanged: (callback) => on('utility-popout:state-changed', callback),
    onThemeChanged: (callback) => on('utility-popout:theme-changed', callback),
    onOpenWindowsChanged: (callback) => on('utility-popout:open-windows-changed', callback),
  };

  return {
    platform,

    getSystemLanguages: () => invoke('app:get-system-languages'),
    getAppInfo: () => invoke('app:get-info'),
    openExternal: (url: string) => invoke('app:open-external', url),
    consumeStorageMigrationNotice: () => invoke('app:consume-storage-migration-notice'),
    consumeRendererRecovery: () => invoke('app:consume-renderer-recovery'),
    http,
    pythonDebugger,
    goDebugger,
    rustDebugger,

    deepLinks: {
      consumePending: () => invoke('app:consume-pending-deep-link'),
      markReady: () => send('app:deep-link-renderer-ready'),
      onLink: (callback: (target: DeepLinkTarget) => void) => on('app:deep-link', callback),
    },

    quickLauncher,

    go: {
      detect: (userEnv?: Record<string, string>) => invoke('go:detect', userEnv),
      compile: (
        sourceCode: string,
        userEnv?: Record<string, string>,
        messages?: NativeRunnerMessages,
        runId?: string
      ) => invoke('go:compile', sourceCode, userEnv, messages, runId),
      stop: (runId: string) => invoke('go:stop', runId),
      chooseBinary: () => invoke('go:choose-binary'),
      chosenBinary: () => invoke('go:chosen-binary'),
      clearBinary: () => invoke('go:clear-binary'),
    },

    rust: {
      detect: (userEnv?: Record<string, string>) => invoke('rust:detect', userEnv),
      run: (
        sourceCode: string,
        userEnv?: Record<string, string>,
        messages?: NativeRunnerMessages,
        runId?: string,
        edition?: RustEditionPreference
      ) => invoke('rust:run', sourceCode, userEnv, messages, runId, edition),
      stop: (runId: string) => invoke('rust:stop', runId),
      chooseBinary: () => invoke('rust:choose-binary'),
      chosenBinary: () => invoke('rust:chosen-binary'),
      clearBinary: () => invoke('rust:clear-binary'),
    },

    ruby: {
      detect: (userEnv?: Record<string, string>, force?: boolean) =>
        invoke('ruby:detect', userEnv, force),
      run: (source: string, options?: RubyRunInvokeOptions) =>
        invoke('ruby:run', source, options),
      stop: (runId: string) => invoke('ruby:stop', runId),
    },

    node: {
      detect: (userEnv?: Record<string, string>, force?: boolean) =>
        invoke('node:detect', userEnv, force),
      run: (source: string, options?: NodeRunInvokeOptions) =>
        invoke('node:run', source, options),
      stop: (runId: string) => invoke('node:stop', runId),
    },

    deno: {
      detect: (userEnv?: Record<string, string>, force?: boolean) =>
        invoke('deno:detect', userEnv, force),
      run: (source: string, options?: AltJsRunInvokeOptions) =>
        invoke('deno:run', source, options),
      stop: (runId: string) => invoke('deno:stop', runId),
    },

    bun: {
      detect: (userEnv?: Record<string, string>, force?: boolean) =>
        invoke('bun:detect', userEnv, force),
      run: (source: string, options?: AltJsRunInvokeOptions) =>
        invoke('bun:run', source, options),
      stop: (runId: string) => invoke('bun:stop', runId),
    },

    format: {
      gofmt: (source: string) => invoke('format:gofmt', source),
      rustfmt: (source: string, edition?: RustEditionPreference) =>
        invoke('format:rustfmt', source, edition),
      python: (source: string) => invoke('format:python', source),
    },

    consent: {
      set: (value: 'granted' | 'declined' | 'unset') => invoke('consent:set', value),
    },

    secrets: {
      status: () => invoke('secrets:status'),
      set: (id: string, value: string) => invoke('secrets:set', id, value),
      get: (id: string) => invoke('secrets:get', id),
      delete: (id: string) => invoke('secrets:delete', id),
      list: (prefix: string) => invoke('secrets:list', prefix),
    } satisfies SecretVaultBridge,

    db: {
      catalog: () => invoke('sql-db:catalog'),
      save: (draft, id, password, sshPassword) =>
        invoke('sql-db:save', draft, id, password, sshPassword),
      delete: (id) => invoke('sql-db:delete', id),
      openAdhoc: (draft, password, sshPassword) =>
        invoke('sql-db:open-adhoc', draft, password, sshPassword),
      sessionPassword: (id, password, kind) =>
        invoke('sql-db:session-password', id, password, kind),
      trustHostKey: (host, port, fingerprint) =>
        invoke('sql-db:trust-host-key', host, port, fingerprint),
      sshInfo: (alias) => invoke('sql-db:ssh-info', alias),
      test: (target) => invoke('sql-db:test', target),
      execute: (runId, connectionId, sql, options) =>
        invoke('sql-db:execute', runId, connectionId, sql, options),
      fetch: (runId, limit, maxBytes) => invoke('sql-db:fetch', runId, limit, maxBytes),
      cancel: (runId) => invoke('sql-db:cancel', runId),
      closeRun: (runId) => invoke('sql-db:close-run', runId),
      estimate: (connectionId, sql) => invoke('sql-db:estimate', connectionId, sql),
      pickFile: (kind) => invoke('sql-db:pick-file', kind),
      introspect: (connectionId, request) => invoke('sql-db:introspect', connectionId, request),
      importFile: (source) => invoke('sql-db:import-file', source),
      importEnv: (rootId) => invoke('sql-db:import-env', rootId),
      exportCatalog: () => invoke('sql-db:export'),
      applyEdits: (connectionId, table, changes, confirmName) =>
        invoke('sql-db:apply-edits', connectionId, table, changes, confirmName),
      stageRemote: (request) => invoke('sql-db:stage-remote', request),
      cancelStageRemote: (stageId) => invoke('sql-db:cancel-stage-remote', stageId),
    } satisfies SqlDbBridge,

    sqlLocal: {
      status: () => invoke('sql-local:status'),
      open: (persist) => invoke('sql-local:open', persist),
      connect: (engineId) => invoke('sql-local:connect', engineId),
      query: (connectionId, sql) => invoke('sql-local:query', connectionId, sql),
      stream: (connectionId, sql) => invoke('sql-local:stream', connectionId, sql),
      next: (streamId) => invoke('sql-local:next', streamId),
      cancel: (connectionId) => invoke('sql-local:cancel', connectionId),
      closeConnection: (connectionId) => invoke('sql-local:close-connection', connectionId),
      registerFile: (engineId, name, bytes) =>
        invoke('sql-local:register-file', engineId, name, bytes),
      registerEmptyFile: (engineId, name) =>
        invoke('sql-local:register-empty-file', engineId, name),
      dropFile: (engineId, name) => invoke('sql-local:drop-file', engineId, name),
      readFile: (engineId, name) => invoke('sql-local:read-file', engineId, name),
      terminate: (engineId, force) => invoke('sql-local:terminate', engineId, force),
      clearDatabase: () => invoke('sql-local:clear-database'),
      databaseBytes: () => invoke('sql-local:database-bytes'),
      mountedFolder: () => invoke('sql-local:mounted-folder'),
      mountProjectFolder: (rootId) => invoke('sql-local:mount-project', rootId),
      pickMountedFolder: () => invoke('sql-local:pick-folder'),
      unmountFolder: () => invoke('sql-local:unmount-folder'),
    } satisfies SqlLocalBridge,

    env: {
      snapshot: () => invoke('env:snapshot'),
    },

    typescript: {
      strip: (code: string) => invoke('typescript:strip', code),
    },

    projectTests: {
      detect: (rootId: RootId) => invoke('project-tests:detect', rootId),
      run: (
        rootId: RootId,
        framework: ProjectTestFramework,
        runId: string,
        scope?: ProjectTestScope
      ) => invoke('project-tests:run', rootId, framework, runId, scope),
      stop: (rootId: RootId, runId: string) => invoke('project-tests:stop', rootId, runId),
      onOutput: (handler: (event: ProjectTestOutputEvent) => void) =>
        on('project-tests:output', handler),
    },

    projectTerminal,
    localMcp,
    lsp,

    confirmClose: (dirtyFileNames: string[], language?: string) =>
      invoke('app:confirm-close', dirtyFileNames, language),
    confirmCloseTab: (fileName: string, language?: string) =>
      invoke('app:confirm-close-tab', fileName, language),
    onBeforeClose: (callback: () => void) => on('app:before-close', () => callback()),
    forceClose: () => send('app:force-close'),
    cancelClose: () => send('app:cancel-close'),

    fs: {
      selectDirectory: () => invoke('fs:select-directory'),
      selectFile: () => invoke('fs:select-file'),
      saveDialog: (defaultName: string, defaultDir?: string) =>
        invoke('fs:save-dialog', defaultName, defaultDir),
      reopenRoot: (absolutePath: string) => invoke('fs:reopen-root', absolutePath),
      reopenFile: (absolutePath: string) => invoke('fs:reopen-file', absolutePath),
      classifyBlockedPath: (absolutePath: string) =>
        invoke('fs:classify-blocked-path', absolutePath),
      revokeRoot: (rootId: RootId) => invoke('fs:revoke-root', rootId),
      readdir: (rootId: RootId, relativePath: RelativePath) =>
        invoke('fs:readdir', rootId, relativePath),
      listAllFiles: (rootId: RootId, relativePath?: RelativePath) =>
        invoke('fs:listAllFiles', rootId, relativePath),
      searchInFiles: (
        rootId: RootId,
        relativePath: RelativePath,
        query: string,
        options?: FsSearchOptions
      ) => invoke('fs:searchInFiles', rootId, relativePath, query, options),
      replaceInFiles: (
        rootId: RootId,
        relativePath: RelativePath,
        query: string,
        replacement: string,
        options?: FsReplaceOptions
      ) => invoke('fs:replaceInFiles', rootId, relativePath, query, replacement, options),
      applyReplaceInFile: (
        rootId: RootId,
        relativePath: RelativePath,
        query: string,
        replacement: string,
        options?: FsReplaceOptions
      ) => invoke('fs:applyReplaceInFile', rootId, relativePath, query, replacement, options),
      stat: (rootId: RootId, relativePath: RelativePath) =>
        invoke('fs:stat', rootId, relativePath),
      read: (rootId: RootId, relativePath: RelativePath) =>
        invoke('fs:read', rootId, relativePath),
      readBytes: (rootId: RootId, relativePath: RelativePath) =>
        invoke('fs:read-bytes', rootId, relativePath),
      write: (rootId: RootId, relativePath: RelativePath, content: string) =>
        invoke('fs:write', rootId, relativePath, content),
      writeDocument: (
        rootId: RootId,
        relativePath: RelativePath,
        content: string,
        expectedHash: string | null
      ) => invoke('fs:write-document', rootId, relativePath, content, expectedHash),
      delete: (
        rootId: RootId,
        relativePath: RelativePath,
        isDirectory?: boolean,
        language?: string
      ) => invoke('fs:delete', rootId, relativePath, isDirectory, language),
      rename: (rootId: RootId, relativeOldPath: RelativePath, newName: string) =>
        invoke('fs:rename', rootId, relativeOldPath, newName),
      mkdir: (rootId: RootId, relativePath: RelativePath) =>
        invoke('fs:mkdir', rootId, relativePath),
      touch: (rootId: RootId, relativePath: RelativePath) =>
        invoke('fs:touch', rootId, relativePath),
      revealInFinder: (rootId: RootId, relativePath: RelativePath) =>
        invoke('fs:reveal-in-finder', rootId, relativePath),
      exportBundle: (rootId: RootId, opts?: { entryFile?: string; languageHint?: string }) =>
        invoke('fs:exportBundle', rootId, opts),
      importBundle: (zipBytes: Uint8Array) => invoke('fs:importBundle', zipBytes),
      watchStart: (rootId: RootId, relativePath?: RelativePath) =>
        invoke('fs:watch-start', rootId, relativePath),
      watchStop: (watchId: WatchId) => invoke('fs:watch-stop', watchId),
      onChanged: (
        callback: (event: {
          rootId: string;
          relativePath: string;
          eventType: string;
          filename: string | null;
        }) => void
      ) => on('fs:changed', callback),
      onWatcherFailed: (callback: (diagnostic: WatcherDiagnostic) => void) =>
        on('fs:watcher-failed', callback),
      onWatcherDegraded: (callback: (diagnostic: WatcherDiagnostic) => void) =>
        on('fs:watcher-degraded', callback),
    },

    updates: {
      getState: () => invoke('updates:get-state'),
      check: () => invoke('updates:check'),
      restartToApply: () => invoke('updates:restart'),
      onStateChanged: (callback: (state: UpdateState) => void) =>
        on('updates:state-changed', callback),
    },

    plugins: {
      getInstallDirectory: () => invoke('plugins:get-install-directory'),
      list: () => invoke('plugins:list'),
    },

    license: {
      getState: () => invoke('license:get-state'),
      applyToken: (token: string) => invoke('license:apply-token', token),
      clear: () => invoke('license:clear'),
      revalidate: () => invoke('license:revalidate'),
      removeDevice: (deviceIdToRemove: string) =>
        invoke('license:remove-device', deviceIdToRemove),
      startTrial: (input: TrialStartInput) => invoke('license:start-trial', input),
      startEducation: (input: EducationStartInput) => invoke('license:start-education', input),
      renewEducation: (input: EducationRenewInput) => invoke('license:renew-education', input),
      startRecovery: (input: LicenseRecoverInput) => invoke('license:start-recovery', input),
    },

    desktopSmoke: {
      enabled: desktopSmokeEnabled,
      getConfig: () => invoke('desktop-smoke:get-config'),
      capture: (name: string) => invoke('desktop-smoke:capture', name),
      writeJsonArtifact: (name: string, payload: unknown) =>
        invoke('desktop-smoke:write-json-artifact', name, payload),
      finish: (success: boolean) => send('desktop-smoke:finish', success),
      getOfflineBlocks: () => invoke('desktop-smoke:get-offline-blocks'),
      getMemorySnapshot: () => invoke('desktop-smoke:get-memory-snapshot'),
    },

    profile: {
      confirmReplace: (counts: ProfileConfirmReplaceCounts, language?: string) =>
        invoke('profile:confirm-replace', counts, language),
    },

    recovery: {
      confirmReset: (scope: RecoveryResetScope, language?: string) =>
        invoke('recovery:confirm-reset', scope, language),
      revealFolder: () => invoke('recovery:reveal-folder'),
    },

    dependencies: {
      resolveJs: (specifiers: readonly string[], filePath?: string) =>
        invoke('dependencies:js:resolve', specifiers, filePath),
      installJs: (runId: string, specifiers: readonly string[], filePath: string) =>
        invoke('dependencies:js:install', runId, specifiers, filePath),
      cancelInstallJs: (runId: string) => invoke('dependencies:js:install:cancel', runId),
      onInstallLogJs: (handler: (event: DependencyInstallLogEvent) => void) =>
        on('dependencies:js:install:log', handler),
      installNative: (
        language: NativePackageLanguage,
        specifiers: readonly string[],
        filePath: string
      ) => invoke('dependencies:native:install', language, specifiers, filePath),
      scratchpad: scratchpadPackages,
    },

    git: {
      detect: (folderPath?: string) => invoke('git:detect', folderPath),
      status: (repoRoot: string, filePath: string) => invoke('git:status', repoRoot, filePath),
      diff: (repoRoot: string, filePath: string) => invoke('git:diff', repoRoot, filePath),
      changes: (repoRoot: string, folderPath: string) =>
        invoke('git:changes', repoRoot, folderPath),
      reveal: (repoRoot: string) => invoke('git:reveal', repoRoot),
      watchHead: (repoRoot: string) => invoke('git:watch-head', repoRoot),
      unwatchHead: (repoRoot: string) => invoke('git:unwatch-head', repoRoot),
      onHeadChanged: (handler: (payload: GitHeadChangePayload) => void) =>
        on('git:on-head-changed', handler),
      onHeadWatcherFailed: (handler: (payload: GitHeadWatcherFailurePayload) => void) =>
        on('git:on-head-watcher-failed', handler),
      onIndexChanged: (
        handler: (payload: import('./gitTypes').GitIndexChangePayload) => void
      ) => on('git:on-index-changed', handler),
    },

    utilityPopout,
  };
}
