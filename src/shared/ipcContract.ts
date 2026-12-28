/**
 * RL — single typed source of truth for the Electron IPC boundary.
 *
 * Before this file the preload↔main seam was stringly-typed: preload
 * called `ipcRenderer.invoke('fs:read', …) as Promise<string>` and main
 * registered `ipcMain.handle('fs:read', …)` independently, so a renamed
 * channel or a drifted payload only failed at RUNTIME — `tsc` never saw
 * that what main returned matched what preload cast to.
 *
 * `IpcInvokeContract` maps every request/response channel to its argument
 * tuple and result type. The typed helpers built on top of it
 * (`typedInvoke` in preload, `typedHandle` in main — see
 * `src/preload/ipcTyped.ts` and `src/main/ipc/typedHandle.ts`) bind BOTH
 * ends to this one map, so:
 *   - a typo in a channel name is a compile error (not a key of the map),
 *   - a handler whose return type drifts from what the caller expects is
 *     a compile error, and
 *   - `tests/shared/ipcContract.test.ts` asserts every registered handler
 *     has a contract entry and vice versa (name-level drift guard).
 *
 * Result/arg types reference the ambient globals declared in
 * `src/types.d.ts`; this file is environment-agnostic (no electron / react
 * imports) so it is safe to import from preload, main, and tests alike.
 *
 * Push channels (main → renderer streams via `webContents.send` /
 * `ipcRenderer.on`) are enumerated separately in `IpcPushContract` — they
 * are fire-and-forget events, not request/response, so they carry only a
 * payload type.
 */

import type { RustEditionPreference } from './rustEdition';
import type { LspNotification, LspRequestResult } from './lspBridge';
import type {
  ProjectTerminalDataEvent,
  ProjectTerminalExitEvent,
  ProjectTerminalStartResult,
} from './projectTerminal';
import type {
  LocalMcpApprovalCancelledEvent,
  LocalMcpApprovalRequest,
  LocalMcpCapabilities,
  LocalMcpCapsuleVerifyRequest,
  LocalMcpCapsuleVerifyResponse,
  LocalMcpStartResult,
  LocalMcpState,
} from './localMcp';
import type { SqlLocalReply } from './sqlLocal';
import type {
  PythonDebuggerResponse,
  PythonDebuggerStartRequest,
  PythonDebuggerStepCommand,
} from './pythonDebugger';
import type {
  GoDebuggerResponse,
  GoDebuggerStartRequest,
  GoDebuggerStepCommand,
} from './goDebugger';
import type {
  RustDebuggerResponse,
  RustDebuggerStartRequest,
  RustDebuggerStepCommand,
} from './rustDebugger';

import type { DocumentWriteResult } from './documentWrite';
import type {
  SqlDbCatalogView,
  SqlDbFetchResult,
  SqlDbFileKind,
  SqlDbIntrospect,
  SqlDbIntrospectResult,
  SqlDbPickResult,
  SqlDbRunOptions,
  SqlDbRunResult,
  SqlDbSaveResult,
  SqlDbTarget,
  SqlDbTestResult,
} from './sqlDb';
import type {
  EducationRenewInput,
  EducationRenewResult,
  EducationStartInput,
  EducationStartResult,
  LicenseRecoverInput,
  LicenseRecoverResult,
  TrialStartInput,
  TrialStartResult,
} from './licenseServerTypes';
import type { GlobalQuickLauncherConfig, GlobalQuickLauncherState } from './globalQuickLauncher';
import type {
  ScratchpadPackageMutationResult,
  ScratchpadPackagesState,
} from './scratchpadPackages';
import type { DeveloperUtilityId } from './developerUtilityIds';
import type {
  UtilityPopoutOpenOptions,
  UtilityPopoutOpenResult,
  UtilityPopoutPinResult,
  UtilityPopoutState,
  UtilityPopoutTheme,
} from './utilityPopout';

/** A failed storage copy from an older build: it retries next launch, or it gave up. */
export type StorageMigrationNotice = 'retry' | 'final';

/** One-shot notice returned to a renderer after main reloaded it from a crash. */
export interface RendererRecoveryNotice {
  reason: string;
  crashedAt: number;
}

interface IpcInvokeContract {
  // ---------------------------------------------------------------- app
  'app:get-system-languages': { args: []; result: string[] };
  'app:get-info': { args: []; result: AppInfo };
  'app:open-external': { args: [url: string]; result: boolean };
  'app:consume-pending-deep-link': {
    args: [];
    result: DeepLinkTarget | null;
  };
  'app:consume-storage-migration-notice': {
    args: [];
    result: StorageMigrationNotice | null;
  };
  'app:consume-renderer-recovery': {
    args: [];
    result: RendererRecoveryNotice | null;
  };
  'app:confirm-close': {
    args: [dirtyFileNames: string[], language?: string];
    result: number;
  };
  'app:confirm-close-tab': {
    args: [fileName: string, language?: string];
    result: number;
  };
  'app:get-global-quick-launcher': {
    args: [];
    result: GlobalQuickLauncherState;
  };
  'app:set-global-quick-launcher': {
    args: [config: GlobalQuickLauncherConfig];
    result: GlobalQuickLauncherState;
  };

  // ------------------------------------------------------------- go runner
  'go:detect': {
    args: [userEnv?: Record<string, string>];
    result: GoDetectResult;
  };
  'go:compile': {
    args: [
      sourceCode: string,
      userEnv?: Record<string, string>,
      messages?: NativeRunnerMessages,
      runId?: string,
    ];
    result: GoCompileResult;
  };
  'go:stop': { args: [runId: string]; result: { stopped: boolean } };
  'go:choose-binary': { args: []; result: ToolchainChooseResult };
  'go:chosen-binary': { args: []; result: { path: string | null } };
  'go:clear-binary': { args: []; result: { cleared: boolean } };

  // ----------------------------------------------------------- rust runner
  'rust:detect': {
    args: [userEnv?: Record<string, string>];
    result: RustDetectResult;
  };
  'rust:run': {
    args: [
      sourceCode: string,
      userEnv?: Record<string, string>,
      messages?: NativeRunnerMessages,
      runId?: string,
      edition?: RustEditionPreference,
    ];
    result: RustRunResult;
  };
  'rust:stop': { args: [runId: string]; result: { stopped: boolean } };
  'rust:choose-binary': { args: []; result: ToolchainChooseResult };
  'rust:chosen-binary': { args: []; result: { path: string | null } };
  'rust:clear-binary': { args: []; result: { cleared: boolean } };

  // ----------------------------------------------------------- ruby runner
  'ruby:detect': {
    args: [userEnv?: Record<string, string>, force?: boolean];
    result: RubyDetectResult;
  };
  'ruby:run': {
    args: [source: string, options?: RubyRunInvokeOptions];
    result: RubyRunResult;
  };
  'ruby:stop': { args: [runId: string]; result: { stopped: boolean } };

  // ----------------------------------------------------------- node runner
  'node:detect': {
    args: [userEnv?: Record<string, string>, force?: boolean];
    result: NodeDetectResult;
  };
  'node:run': {
    args: [source: string, options?: NodeRunInvokeOptions];
    result: NodeRunResult;
  };
  'node:stop': { args: [runId: string]; result: { stopped: boolean } };

  // ------------------------------------------------- Deno / Bun runners
  'deno:detect': {
    args: [userEnv?: Record<string, string>, force?: boolean];
    result: AltJsDetectResult;
  };
  'deno:run': { args: [source: string, options?: AltJsRunInvokeOptions]; result: AltJsRunResult };
  'deno:stop': { args: [runId: string]; result: { stopped: boolean } };
  'bun:detect': {
    args: [userEnv?: Record<string, string>, force?: boolean];
    result: AltJsDetectResult;
  };
  'bun:run': { args: [source: string, options?: AltJsRunInvokeOptions]; result: AltJsRunResult };
  'bun:stop': { args: [runId: string]; result: { stopped: boolean } };

  // ------------------------------------------------------------- formatters
  'format:gofmt': { args: [source: string]; result: FormatIpcResult };
  'format:rustfmt': {
    args: [source: string, edition?: RustEditionPreference];
    result: FormatIpcResult;
  };
  'format:python': { args: [source: string]; result: FormatIpcResult };

  // ------------------------------------------------------ Python debugger
  'debugger:python:start': {
    args: [request: PythonDebuggerStartRequest];
    result: PythonDebuggerResponse;
  };
  'debugger:python:command': {
    args: [sessionId: string, command: PythonDebuggerStepCommand];
    result: PythonDebuggerResponse;
  };
  'debugger:python:sync-breakpoints': {
    args: [sessionId: string, breakpoints: readonly number[]];
    result: PythonDebuggerResponse;
  };
  'debugger:python:sync-watches': {
    args: [sessionId: string, watches: readonly string[]];
    result: PythonDebuggerResponse;
  };
  'debugger:python:stop': {
    args: [sessionId: string];
    result: PythonDebuggerResponse;
  };

  // ---------------------------------------------------------- Go debugger
  'debugger:go:start': {
    args: [request: GoDebuggerStartRequest];
    result: GoDebuggerResponse;
  };
  'debugger:go:command': {
    args: [sessionId: string, command: GoDebuggerStepCommand];
    result: GoDebuggerResponse;
  };
  'debugger:go:sync-breakpoints': {
    args: [sessionId: string, breakpoints: readonly number[]];
    result: GoDebuggerResponse;
  };
  'debugger:go:sync-watches': {
    args: [sessionId: string, watches: readonly string[]];
    result: GoDebuggerResponse;
  };
  'debugger:go:stop': {
    args: [sessionId: string];
    result: GoDebuggerResponse;
  };

  // -------------------------------------------------------- Rust debugger
  'debugger:rust:start': {
    args: [request: RustDebuggerStartRequest];
    result: RustDebuggerResponse;
  };
  'debugger:rust:command': {
    args: [sessionId: string, command: RustDebuggerStepCommand];
    result: RustDebuggerResponse;
  };
  'debugger:rust:sync-breakpoints': {
    args: [sessionId: string, breakpoints: readonly number[]];
    result: RustDebuggerResponse;
  };
  'debugger:rust:sync-watches': {
    args: [sessionId: string, watches: readonly string[]];
    result: RustDebuggerResponse;
  };
  'debugger:rust:stop': {
    args: [sessionId: string];
    result: RustDebuggerResponse;
  };

  // ---------------------------------------------------------------- consent
  'consent:set': {
    args: [value: 'granted' | 'declined' | 'unset'];
    result: { ok: true } | { ok: false; reason: string; message?: string };
  };

  // ---------------------------------------------------------------- secrets
  'secrets:status': {
    args: [];
    result: import('./secretVault').SecretVaultStatus;
  };
  'secrets:set': {
    args: [id: string, value: string];
    result: import('./secretVault').SecretWriteResult;
  };
  'secrets:get': { args: [id: string]; result: string | null };
  'secrets:delete': { args: [id: string]; result: { ok: boolean } };
  'secrets:list': { args: [prefix: string]; result: readonly string[] };

  // ------------------------------------------------------ desktop database client
  'sql-db:catalog': { args: []; result: SqlDbCatalogView };
  'sql-db:save': {
    args: [
      draft: import('./sqlConnections').SqlConnectionDraft,
      id: string | undefined,
      password: string | undefined,
      sshPassword?: string,
    ];
    result: SqlDbSaveResult;
  };
  'sql-db:delete': { args: [id: string]; result: { ok: boolean } };
  'sql-db:open-adhoc': {
    args: [
      draft: import('./sqlConnections').SqlConnectionDraft,
      password: string | undefined,
      sshPassword?: string,
    ];
    result: SqlDbSaveResult;
  };
  'sql-db:session-password': {
    args: [id: string, password: string, kind?: import('./sqlDb').SqlDbSecretKind];
    result: { ok: boolean };
  };
  'sql-db:trust-host-key': {
    args: [host: string, port: number, fingerprint: string];
    result: { ok: boolean };
  };
  'sql-db:ssh-info': { args: [alias: string]; result: import('./sqlDb').SqlDbSshInfo };
  'sql-db:test': { args: [target: SqlDbTarget]; result: SqlDbTestResult };
  'sql-db:execute': {
    args: [runId: string, connectionId: string, sql: string, options: SqlDbRunOptions];
    result: SqlDbRunResult;
  };
  'sql-db:fetch': {
    args: [runId: string, limit: number, maxBytes: number];
    result: SqlDbFetchResult;
  };
  'sql-db:cancel': { args: [runId: string]; result: { cancelled: boolean } };
  'sql-db:close-run': { args: [runId: string]; result: { ok: true } };
  'sql-db:estimate': { args: [connectionId: string, sql: string]; result: number | null };
  'sql-db:pick-file': { args: [kind: SqlDbFileKind]; result: SqlDbPickResult };
  'sql-db:introspect': {
    args: [connectionId: string, request: SqlDbIntrospect];
    result: SqlDbIntrospectResult;
  };
  'sql-db:import-file': {
    args: [source: import('./sqlDb').SqlDbImportSource];
    result: import('./sqlDb').SqlDbImportResult;
  };
  'sql-db:import-env': { args: [rootId: string]; result: import('./sqlDb').SqlDbImportResult };
  'sql-db:export': {
    args: [];
    result: Awaited<ReturnType<import('./sqlDb').SqlDbBridge['exportCatalog']>>;
  };
  'sql-db:apply-edits': {
    args: [
      connectionId: string,
      table: import('./sqlDb').SqlDbEditTable,
      changes: import('./sqlRowEdits').RowEditChanges,
      confirmName?: string,
    ];
    result: import('./sqlDb').SqlDbApplyResult;
  };
  'sql-db:stage-remote': {
    args: [request: import('./sqlDb').SqlDbStageRemoteRequest];
    result: import('./sqlDb').SqlDbStageRemoteResult;
  };
  'sql-db:cancel-stage-remote': {
    args: [stageId: string];
    result: { cancelled: boolean };
  };

  // ------------------------------------------------ native Local SQL engine
  'sql-local:status': { args: []; result: import('./sqlLocal').SqlLocalStatus };
  'sql-local:open': {
    args: [persist: boolean];
    result: SqlLocalReply<import('./sqlLocal').SqlLocalOpened>;
  };
  'sql-local:connect': { args: [engineId: string]; result: SqlLocalReply<string> };
  'sql-local:query': {
    args: [connectionId: string, sql: string];
    result: SqlLocalReply<import('./sqlLocal').SqlLocalQueryResult>;
  };
  'sql-local:stream': {
    args: [connectionId: string, sql: string];
    result: SqlLocalReply<import('./sqlLocal').SqlLocalStreamOpened>;
  };
  'sql-local:next': {
    args: [streamId: string];
    result: SqlLocalReply<Array<Record<string, unknown>> | null>;
  };
  'sql-local:cancel': { args: [connectionId: string]; result: SqlLocalReply<boolean> };
  'sql-local:close-connection': { args: [connectionId: string]; result: SqlLocalReply<null> };
  'sql-local:register-file': {
    args: [engineId: string, name: string, bytes: Uint8Array];
    result: SqlLocalReply<null>;
  };
  'sql-local:register-empty-file': {
    args: [engineId: string, name: string];
    result: SqlLocalReply<null>;
  };
  'sql-local:drop-file': { args: [engineId: string, name: string]; result: SqlLocalReply<null> };
  'sql-local:read-file': {
    args: [engineId: string, name: string];
    result: SqlLocalReply<Uint8Array>;
  };
  'sql-local:terminate': { args: [engineId: string, force: boolean]; result: SqlLocalReply<null> };
  'sql-local:clear-database': { args: []; result: SqlLocalReply<null> };
  'sql-local:database-bytes': { args: []; result: SqlLocalReply<number | null> };
  'sql-local:mounted-folder': {
    args: [];
    result: import('./sqlLocal').SqlLocalMountedFolder | null;
  };
  'sql-local:mount-project': {
    args: [rootId: string];
    result: import('./sqlLocal').SqlLocalMountResult;
  };
  'sql-local:pick-folder': { args: []; result: import('./sqlLocal').SqlLocalMountResult };
  'sql-local:unmount-folder': { args: []; result: { ok: true } };

  // -------------------------------------------------------------------- env
  'env:snapshot': { args: []; result: Record<string, string> };

  // ------------------------------------------------------------- typescript
  'typescript:strip': { args: [code: string]; result: string | null };

  // ------------------------------------------------ guarded HTTP workspace
  'http:execute': {
    args: [
      runId: string,
      request: import('./httpWorkspaceSchema').HttpRequestV1,
      options: import('./httpWorkspaceSchema').HttpDesktopRequestOptions,
    ];
    result: import('./httpWorkspaceSchema').HttpResponseV1;
  };
  'http:cancel': { args: [runId: string]; result: { cancelled: boolean } };

  // ---------------------------------------------------- project test runner
  'project-tests:detect': {
    args: [rootId: RootId];
    result: ProjectTestDetectionResult;
  };
  'project-tests:run': {
    args: [
      rootId: RootId,
      framework: ProjectTestFramework,
      runId: string,
      scope?: ProjectTestScope,
    ];
    result: ProjectTestRunResult;
  };
  'project-tests:stop': {
    args: [rootId: RootId, runId: string];
    result: { stopped: boolean };
  };

  // --------------------------------------------------- project terminal
  'project-terminal:start': {
    args: [rootId: RootId, columns: number, rows: number];
    result: ProjectTerminalStartResult;
  };
  'project-terminal:write': {
    args: [sessionId: string, data: string];
    result: { written: boolean };
  };
  'project-terminal:resize': {
    args: [sessionId: string, columns: number, rows: number];
    result: { resized: boolean };
  };
  'project-terminal:stop': {
    args: [sessionId: string];
    result: { stopped: boolean };
  };

  // ------------------------------------------------------ local MCP server
  'local-mcp:get-state': { args: []; result: LocalMcpState };
  'local-mcp:start': {
    args: [
      rootId: RootId,
      acknowledgement: { readonly readOnlySourceAccess: true },
      capabilities?: Partial<LocalMcpCapabilities>,
    ];
    result: LocalMcpStartResult;
  };
  'local-mcp:stop': { args: []; result: LocalMcpState };
  'local-mcp:respond-approval': {
    args: [requestId: string, approved: boolean];
    result: { readonly ok: boolean };
  };
  'local-mcp:capsule-verify-result': {
    args: [response: LocalMcpCapsuleVerifyResponse];
    result: { readonly ok: boolean };
  };

  // -------------------------------------------------------------- lsp: rust
  'lsp:resolve-target': { args: [rootId: RootId, uri: string]; result: RelativePath | null };
  'lsp:rust:start': { args: [rootId?: RootId]; result: RustAnalyzerStatus };
  'lsp:rust:restart': { args: []; result: RustAnalyzerStatus };
  'lsp:rust:stop': { args: []; result: { kind: 'stopped' } };
  'lsp:rust:status': { args: []; result: RustAnalyzerStatus };
  'lsp:rust:request': {
    args: [method: string, params: unknown];
    result: LspRequestResult;
  };

  // ---------------------------------------------------------------- lsp: go
  'lsp:go:start': { args: [rootId?: RootId]; result: GoplsStatus };
  'lsp:go:restart': { args: []; result: GoplsStatus };
  'lsp:go:stop': { args: []; result: { kind: 'stopped' } };
  'lsp:go:status': { args: []; result: GoplsStatus };
  'lsp:go:request': {
    args: [method: string, params: unknown];
    result: LspRequestResult;
  };

  // --------------------------------------------------------------------- fs
  'fs:select-directory': {
    args: [];
    result:
      | { canceled: false; rootId: RootId; rootPath: string }
      | { canceled: true; blockedFamily?: FsBlockedPathFamily };
  };
  'fs:select-file': {
    args: [];
    result:
      | {
          canceled: false;
          rootId: RootId;
          rootPath: string;
          fileRelativePath: RelativePath;
          fileName: string;
          content: string;
          diskHash?: string;
        }
      | { canceled: true; blockedFamily?: FsBlockedPathFamily };
  };
  'fs:save-dialog': {
    args: [defaultName: string, defaultDir?: string];
    result:
      | {
          canceled: false;
          rootId: RootId;
          rootPath: string;
          fileRelativePath: RelativePath;
        }
      | { canceled: true; blockedFamily?: FsBlockedPathFamily };
  };
  'fs:reopen-root': {
    args: [absolutePath: string];
    result:
      | { ok: true; rootId: RootId; rootPath: string }
      | {
          ok: false;
          error: 'blocked' | 'not-found' | 'not-a-directory' | 'not-approved';
        };
  };
  'fs:reopen-file': {
    args: [absolutePath: string];
    result:
      | {
          ok: true;
          rootId: RootId;
          rootPath: string;
          fileRelativePath: RelativePath;
        }
      | {
          ok: false;
          error: 'blocked' | 'not-found' | 'not-a-file' | 'not-approved';
        };
  };
  'fs:classify-blocked-path': {
    args: [absolutePath: string];
    result: { family: FsBlockedPathFamily | null };
  };
  'fs:revoke-root': { args: [rootId: RootId]; result: boolean };
  'fs:readdir': {
    args: [rootId: RootId, relativePath: RelativePath];
    result: FsDirEntry[];
  };
  'fs:listAllFiles': {
    args: [rootId: RootId, relativePath?: RelativePath];
    result: FsIndexedFile[];
  };
  'fs:searchInFiles': {
    args: [rootId: RootId, relativePath: RelativePath, query: string, options?: FsSearchOptions];
    result: FsSearchResponse;
  };
  'fs:replaceInFiles': {
    args: [
      rootId: RootId,
      relativePath: RelativePath,
      query: string,
      replacement: string,
      options?: FsReplaceOptions,
    ];
    result: FsReplaceResult[];
  };
  'fs:applyReplaceInFile': {
    args: [
      rootId: RootId,
      relativePath: RelativePath,
      query: string,
      replacement: string,
      options?: FsReplaceOptions,
    ];
    result: FsApplyReplaceResult;
  };
  'fs:stat': {
    args: [rootId: RootId, relativePath: RelativePath];
    result: FsStatResult;
  };
  'fs:read': { args: [rootId: RootId, relativePath: RelativePath]; result: string };
  'fs:read-bytes': {
    args: [rootId: RootId, relativePath: RelativePath];
    result: Uint8Array;
  };
  'fs:write': {
    args: [rootId: RootId, relativePath: RelativePath, content: string];
    result: boolean;
  };
  'fs:write-document': {
    args: [
      rootId: RootId,
      relativePath: RelativePath,
      content: string,
      expectedHash: string | null,
    ];
    result: DocumentWriteResult;
  };
  'fs:delete': {
    args: [rootId: RootId, relativePath: RelativePath, isDirectory?: boolean, language?: string];
    result: boolean;
  };
  'fs:rename': {
    args: [rootId: RootId, relativeOldPath: RelativePath, newName: string];
    result: RelativePath;
  };
  'fs:mkdir': { args: [rootId: RootId, relativePath: RelativePath]; result: boolean };
  'fs:touch': { args: [rootId: RootId, relativePath: RelativePath]; result: boolean };
  'fs:reveal-in-finder': {
    args: [rootId: RootId, relativePath: RelativePath];
    result: boolean;
  };
  'fs:exportBundle': {
    args: [rootId: RootId, opts?: { entryFile?: string; languageHint?: string }];
    result:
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
        };
  };
  'fs:importBundle': {
    args: [zipBytes: Uint8Array];
    result:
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
        };
  };
  'fs:watch-start': {
    args: [rootId: RootId, relativePath?: RelativePath];
    result: WatchId | { ok: false; diagnostic: WatcherDiagnostic };
  };
  'fs:watch-stop': { args: [watchId: WatchId]; result: boolean };

  // ---------------------------------------------------------------- updates
  'updates:get-state': { args: []; result: UpdateState };
  'updates:check': { args: []; result: UpdateState };
  'updates:restart': { args: []; result: boolean };

  // ---------------------------------------------------------------- plugins
  'plugins:get-install-directory': { args: []; result: string | null };
  'plugins:list': { args: []; result: InstalledPluginRecord[] };

  // ---------------------------------------------------------------- license
  'license:get-state': { args: []; result: LicenseSnapshot };
  'license:apply-token': {
    args: [token: string];
    result: LicenseApplyResult;
  };
  'license:clear': { args: []; result: LicenseClearResult };
  'license:revalidate': { args: []; result: LicenseApplyResult };
  'license:remove-device': {
    args: [deviceIdToRemove: string];
    result: LicenseRemoveDeviceResult;
  };
  'license:start-trial': { args: [input: TrialStartInput]; result: TrialStartResult };
  'license:start-education': {
    args: [input: EducationStartInput];
    result: EducationStartResult;
  };
  'license:renew-education': {
    args: [input: EducationRenewInput];
    result: EducationRenewResult;
  };
  'license:start-recovery': {
    args: [input: LicenseRecoverInput];
    result: LicenseRecoverResult;
  };

  // ----------------------------------------------------------- desktop smoke
  'desktop-smoke:get-config': { args: []; result: DesktopSmokeConfig | null };
  'desktop-smoke:capture': {
    args: [name: string];
    result: string | null;
  };
  'desktop-smoke:write-json-artifact': {
    args: [name: string, payload: unknown];
    result: string | null;
  };
  'desktop-smoke:get-offline-blocks': {
    args: [];
    result: readonly string[];
  };
  'desktop-smoke:get-memory-snapshot': {
    args: [];
    result: DesktopSmokeMemorySnapshot;
  };

  // ---------------------------------------------------------------- profile
  'profile:confirm-replace': {
    args: [counts: ProfileConfirmReplaceCounts, language?: string];
    result: ProfileConfirmReplaceResult;
  };

  // --------------------------------------------------------------- recovery
  'recovery:confirm-reset': {
    args: [scope: RecoveryResetScope, language?: string];
    result: RecoveryConfirmResetResult;
  };
  'recovery:reveal-folder': {
    args: [];
    result: RecoveryRevealFolderResult;
  };

  // ------------------------------------------------------------ dependencies
  'dependencies:js:resolve': {
    args: [specifiers: readonly string[], filePath?: string];
    result: DependencyResolveResult;
  };
  'dependencies:js:install': {
    args: [runId: string, specifiers: readonly string[], filePath: string];
    result: DependencyInstallResult;
  };
  'dependencies:js:install:cancel': {
    args: [runId: string];
    result: { cancelled: boolean };
  };
  // Go / Rust / Ruby install (go get / cargo add / bundle add).
  'dependencies:native:install': {
    args: [language: NativePackageLanguage, specifiers: readonly string[], filePath: string];
    result: NativeInstallResult;
  };
  'dependencies:scratchpad:list': {
    args: [];
    result: ScratchpadPackagesState;
  };
  'dependencies:scratchpad:install': {
    args: [specifiers: readonly string[]];
    result: ScratchpadPackageMutationResult;
  };
  'dependencies:scratchpad:remove': {
    args: [name: string];
    result: ScratchpadPackageMutationResult;
  };
  'dependencies:scratchpad:clear': {
    args: [];
    result: ScratchpadPackageMutationResult;
  };

  // -------------------------------------------------------------------- git
  'git:detect': { args: [folderPath?: string]; result: GitDetectResult };
  'git:status': {
    args: [repoRoot: string, filePath: string];
    result: GitFileStatus;
  };
  'git:diff': {
    args: [repoRoot: string, filePath: string];
    result: GitFileDiff;
  };
  'git:changes': {
    args: [repoRoot: string, folderPath: string];
    result: import('./gitTypes').GitFolderChanges | null;
  };
  'git:reveal': { args: [repoRoot: string]; result: boolean };
  'git:watch-head': { args: [repoRoot: string]; result: { ok: boolean } };
  'git:unwatch-head': { args: [repoRoot: string]; result: { ok: boolean } };

  // ----------------------------------------------------- utility pop-out
  'utility-popout:open': {
    args: [utilityId: DeveloperUtilityId, options?: UtilityPopoutOpenOptions];
    result: UtilityPopoutOpenResult;
  };
  'utility-popout:get-state': {
    args: [utilityId?: DeveloperUtilityId];
    result: UtilityPopoutState | null;
  };
  'utility-popout:set-always-on-top': {
    args: [alwaysOnTop: boolean];
    result: UtilityPopoutPinResult;
  };
  'utility-popout:focus-main': { args: []; result: boolean };
  'utility-popout:list-open': { args: []; result: DeveloperUtilityId[] };
}

/**
 * Main → renderer push channels (`webContents.send` / `ipcRenderer.on`).
 * Fire-and-forget event streams — each entry is just the payload type the
 * renderer receives.
 */
interface IpcPushContract {
  'app:deep-link': DeepLinkTarget;
  'app:before-close': void;
  'app:quick-launcher-open': void;
  'lsp:rust:notification': LspNotification;
  'lsp:rust:status': RustAnalyzerStatus;
  'lsp:go:notification': LspNotification;
  'lsp:go:status': GoplsStatus;
  'fs:changed': FsChangedEvent;
  'fs:watcher-failed': WatcherDiagnostic;
  'fs:watcher-degraded': WatcherDiagnostic;
  'updates:state-changed': UpdateState;
  'dependencies:js:install:log': DependencyInstallLogEvent;
  'project-tests:output': ProjectTestOutputEvent;
  'project-terminal:data': ProjectTerminalDataEvent;
  'project-terminal:exit': ProjectTerminalExitEvent;
  'local-mcp:state-changed': LocalMcpState;
  'local-mcp:approval-request': LocalMcpApprovalRequest;
  'local-mcp:approval-cancelled': LocalMcpApprovalCancelledEvent;
  'local-mcp:capsule-verify-request': LocalMcpCapsuleVerifyRequest;
  'local-mcp:capsule-verify-cancel': { readonly runId: string };
  'http:stream-progress': import('./httpWorkspaceSchema').HttpStreamProgress;
  'git:on-head-changed': GitHeadChangePayload;
  'git:on-head-watcher-failed': GitHeadWatcherFailurePayload;
  'git:on-index-changed': import('./gitTypes').GitIndexChangePayload;
  'utility-popout:state-changed': UtilityPopoutState;
  'utility-popout:theme-changed': UtilityPopoutTheme;
  'utility-popout:open-windows-changed': DeveloperUtilityId[];
}

/** Renderer → main fire-and-forget sends (`ipcRenderer.send`). */
interface IpcSendContract {
  'app:deep-link-renderer-ready': [];
  'app:force-close': [];
  'app:cancel-close': [];
  'utility-popout:sync-theme': [theme: UtilityPopoutTheme];
  'lsp:rust:notify': [method: string, params: unknown];
  'lsp:go:notify': [method: string, params: unknown];
  'project-terminal:ack': [sessionId: string, charCount: number];
  'desktop-smoke:finish': [success: boolean];
}

export type IpcInvokeChannel = keyof IpcInvokeContract;
export type IpcInvokeArgs<C extends IpcInvokeChannel> = IpcInvokeContract[C]['args'];
export type IpcInvokeResult<C extends IpcInvokeChannel> = IpcInvokeContract[C]['result'];

export type IpcPushChannel = keyof IpcPushContract;
export type IpcPushPayload<C extends IpcPushChannel> = IpcPushContract[C];

export type IpcSendChannel = keyof IpcSendContract;
export type IpcSendArgs<C extends IpcSendChannel> = IpcSendContract[C];

/**
 * Runtime list of every invoke channel — kept in lockstep with
 * `IpcInvokeContract` by `tests/shared/ipcContract.test.ts`, which fails if
 * the type has a key this array is missing (or vice versa). Used by the
 * handler-coverage drift guard.
 */
export const IPC_INVOKE_CHANNELS = [
  'app:get-system-languages',
  'app:get-info',
  'app:open-external',
  'app:consume-pending-deep-link',
  'app:consume-storage-migration-notice',
  'app:consume-renderer-recovery',
  'app:confirm-close',
  'app:confirm-close-tab',
  'app:get-global-quick-launcher',
  'app:set-global-quick-launcher',
  'go:detect',
  'go:compile',
  'go:stop',
  'go:choose-binary',
  'go:chosen-binary',
  'go:clear-binary',
  'rust:detect',
  'rust:run',
  'rust:stop',
  'rust:choose-binary',
  'rust:chosen-binary',
  'rust:clear-binary',
  'ruby:detect',
  'ruby:run',
  'ruby:stop',
  'node:detect',
  'node:run',
  'node:stop',
  'deno:detect',
  'deno:run',
  'deno:stop',
  'bun:detect',
  'bun:run',
  'bun:stop',
  'format:gofmt',
  'format:rustfmt',
  'format:python',
  'debugger:python:start',
  'debugger:python:command',
  'debugger:python:sync-breakpoints',
  'debugger:python:sync-watches',
  'debugger:python:stop',
  'debugger:go:start',
  'debugger:go:command',
  'debugger:go:sync-breakpoints',
  'debugger:go:sync-watches',
  'debugger:go:stop',
  'debugger:rust:start',
  'debugger:rust:command',
  'debugger:rust:sync-breakpoints',
  'debugger:rust:sync-watches',
  'debugger:rust:stop',
  'consent:set',
  'secrets:status',
  'secrets:set',
  'secrets:get',
  'secrets:delete',
  'secrets:list',
  'sql-db:catalog',
  'sql-db:save',
  'sql-db:delete',
  'sql-db:open-adhoc',
  'sql-db:session-password',
  'sql-db:trust-host-key',
  'sql-db:ssh-info',
  'sql-db:test',
  'sql-db:execute',
  'sql-db:fetch',
  'sql-db:cancel',
  'sql-db:close-run',
  'sql-db:estimate',
  'sql-db:pick-file',
  'sql-db:introspect',
  'sql-db:import-file',
  'sql-db:import-env',
  'sql-db:export',
  'sql-db:apply-edits',
  'sql-db:stage-remote',
  'sql-db:cancel-stage-remote',
  'sql-local:status',
  'sql-local:open',
  'sql-local:connect',
  'sql-local:query',
  'sql-local:stream',
  'sql-local:next',
  'sql-local:cancel',
  'sql-local:close-connection',
  'sql-local:register-file',
  'sql-local:register-empty-file',
  'sql-local:drop-file',
  'sql-local:read-file',
  'sql-local:terminate',
  'sql-local:clear-database',
  'sql-local:database-bytes',
  'sql-local:mounted-folder',
  'sql-local:mount-project',
  'sql-local:pick-folder',
  'sql-local:unmount-folder',
  'env:snapshot',
  'typescript:strip',
  'http:execute',
  'http:cancel',
  'project-tests:detect',
  'project-tests:run',
  'project-tests:stop',
  'project-terminal:start',
  'project-terminal:write',
  'project-terminal:resize',
  'project-terminal:stop',
  'local-mcp:get-state',
  'local-mcp:start',
  'local-mcp:stop',
  'local-mcp:respond-approval',
  'local-mcp:capsule-verify-result',
  'lsp:resolve-target',
  'lsp:rust:start',
  'lsp:rust:restart',
  'lsp:rust:stop',
  'lsp:rust:status',
  'lsp:rust:request',
  'lsp:go:start',
  'lsp:go:restart',
  'lsp:go:stop',
  'lsp:go:status',
  'lsp:go:request',
  'fs:select-directory',
  'fs:select-file',
  'fs:save-dialog',
  'fs:reopen-root',
  'fs:reopen-file',
  'fs:classify-blocked-path',
  'fs:revoke-root',
  'fs:readdir',
  'fs:listAllFiles',
  'fs:searchInFiles',
  'fs:replaceInFiles',
  'fs:applyReplaceInFile',
  'fs:stat',
  'fs:read',
  'fs:read-bytes',
  'fs:write',
  'fs:write-document',
  'fs:delete',
  'fs:rename',
  'fs:mkdir',
  'fs:touch',
  'fs:reveal-in-finder',
  'fs:exportBundle',
  'fs:importBundle',
  'fs:watch-start',
  'fs:watch-stop',
  'updates:get-state',
  'updates:check',
  'updates:restart',
  'plugins:get-install-directory',
  'plugins:list',
  'license:get-state',
  'license:apply-token',
  'license:clear',
  'license:revalidate',
  'license:remove-device',
  'license:start-trial',
  'license:start-education',
  'license:renew-education',
  'license:start-recovery',
  'desktop-smoke:get-config',
  'desktop-smoke:capture',
  'desktop-smoke:write-json-artifact',
  'desktop-smoke:get-offline-blocks',
  'desktop-smoke:get-memory-snapshot',
  'profile:confirm-replace',
  'recovery:confirm-reset',
  'recovery:reveal-folder',
  'dependencies:js:resolve',
  'dependencies:js:install',
  'dependencies:js:install:cancel',
  'dependencies:native:install',
  'dependencies:scratchpad:list',
  'dependencies:scratchpad:install',
  'dependencies:scratchpad:remove',
  'dependencies:scratchpad:clear',
  'git:detect',
  'git:status',
  'git:diff',
  'git:changes',
  'git:reveal',
  'git:watch-head',
  'git:unwatch-head',
  'utility-popout:open',
  'utility-popout:get-state',
  'utility-popout:set-always-on-top',
  'utility-popout:focus-main',
  'utility-popout:list-open',
] as const satisfies readonly IpcInvokeChannel[];
