import type { RootId } from './fs/brandedIds';

export const LOCAL_MCP_TOOL_NAMES = [
  'lingua_project_info',
  'lingua_list_files',
  'lingua_read_file',
  'lingua_search_project',
] as const;

export const LOCAL_MCP_OPT_IN_TOOL_NAMES = [
  'lingua_verify_capsule',
  'lingua_run_sql_readonly',
] as const;

export type LocalMcpOptInToolName = (typeof LOCAL_MCP_OPT_IN_TOOL_NAMES)[number];

export type LocalMcpToolName = (typeof LOCAL_MCP_TOOL_NAMES)[number] | LocalMcpOptInToolName;

export interface LocalMcpCapabilities {
  readonly verifyCapsule: boolean;
  readonly runSqlReadonly: boolean;
}

export const DEFAULT_LOCAL_MCP_CAPABILITIES: LocalMcpCapabilities = {
  verifyCapsule: false,
  runSqlReadonly: false,
};

export type LocalMcpDenialReason =
  | 'user-denied'
  | 'approval-timeout'
  | 'cancelled'
  | 'capability-disabled'
  | 'busy';

export type LocalMcpStopReason =
  | 'app-quit'
  | 'owner-destroyed'
  | 'project-revoked'
  | 'replaced'
  | 'user';

export type LocalMcpStartFailureReason =
  | 'invalid-acknowledgement'
  | 'invalid-project'
  | 'listen-failed'
  | 'owner-destroyed';

interface LocalMcpStoppedState {
  readonly status: 'stopped';
  readonly reason?: LocalMcpStopReason;
}

export interface LocalMcpRunningState {
  readonly status: 'running';
  readonly endpoint: string;
  /** Session-only bearer token. Never persisted or logged. */
  readonly accessToken: string;
  readonly projectName: string;
  readonly startedAt: string;
  readonly requestCount: number;
  readonly toolCallCount: number;
  readonly capabilities: LocalMcpCapabilities;
  readonly tools: readonly LocalMcpToolName[];
}

export type LocalMcpState = LocalMcpStoppedState | LocalMcpRunningState;

export type LocalMcpStartResult =
  | { readonly ok: true; readonly state: LocalMcpRunningState }
  | { readonly ok: false; readonly reason: LocalMcpStartFailureReason };

export type LocalMcpApprovalPreview =
  | {
      readonly tool: 'lingua_verify_capsule';
      readonly capsulePath: string;
      readonly targetPath?: string;
      readonly language: 'javascript' | 'typescript' | 'python';
      readonly runtime: 'web-worker' | 'pyodide';
      readonly timeoutMs: number;
      readonly sourcePreview: string;
      readonly sourceBytes: number;
      readonly sourceSha256: string;
      readonly sourceTruncated: boolean;
    }
  | {
      readonly tool: 'lingua_run_sql_readonly';
      readonly targetKind: 'connection' | 'local';
      readonly targetLabel: string;
      readonly engine: string;
      readonly sql: string;
      readonly maxRows: number;
      readonly timeoutMs: number;
    };

export interface LocalMcpApprovalRequest {
  readonly requestId: string;
  readonly tool: LocalMcpOptInToolName;
  readonly requestedAt: string;
  readonly expiresAt: string;
  readonly preview: LocalMcpApprovalPreview;
}

export interface LocalMcpApprovalCancelledEvent {
  readonly requestId: string;
  readonly reason: 'approval-timeout' | 'cancelled';
}

export interface LocalMcpCapsuleVerifyRequest {
  readonly runId: string;
  readonly language: 'javascript' | 'typescript' | 'python';
  readonly source: string;
  readonly stdin?: string;
  readonly timeoutMs: number;
}

export interface LocalMcpCapsuleVerifyResponse {
  readonly runId: string;
  readonly status: 'success' | 'error' | 'timeout' | 'stopped';
  readonly stdout: string;
  readonly stderr: string;
  readonly lineResults: readonly unknown[];
  readonly richOutputs: readonly unknown[];
  readonly durationMs: number;
  readonly runtime: 'web-worker' | 'pyodide';
  readonly errorMessage?: string;
  readonly truncated?: boolean;
}

export interface LocalMcpBridge {
  getState: () => Promise<LocalMcpState>;
  start: (
    rootId: RootId,
    acknowledgement: { readonly readOnlySourceAccess: true },
    capabilities?: Partial<LocalMcpCapabilities>
  ) => Promise<LocalMcpStartResult>;
  stop: () => Promise<LocalMcpState>;
  onStateChanged: (handler: (state: LocalMcpState) => void) => () => void;
  respondApproval: (requestId: string, approved: boolean) => Promise<{ readonly ok: boolean }>;
  onApprovalRequest: (handler: (request: LocalMcpApprovalRequest) => void) => () => void;
  onApprovalCancelled: (handler: (event: LocalMcpApprovalCancelledEvent) => void) => () => void;
  onCapsuleVerifyRequest: (handler: (request: LocalMcpCapsuleVerifyRequest) => void) => () => void;
  onCapsuleVerifyCancel: (handler: (event: { readonly runId: string }) => void) => () => void;
  respondCapsuleVerify: (
    response: LocalMcpCapsuleVerifyResponse
  ) => Promise<{ readonly ok: boolean }>;
}
