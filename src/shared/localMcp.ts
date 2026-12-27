import type { RootId } from './fs/brandedIds';
import { utf8ByteLength } from './utf8';

export const MAX_CAPSULE_RUN_ID_CHARS = 128;
export const MAX_CAPSULE_ERROR_CHARS = 8_192;
export const MAX_CAPSULE_STRUCTURED_ITEMS = 5_000;
export const MAX_CAPSULE_STRUCTURED_JSON_BYTES = 1_048_576;
const MAX_CAPSULE_STRUCTURED_DEPTH = 32;

/**
 * Estimates serialized UTF-8 byte cost of a JSON-compatible value starting at
 * `startDepth`, returning `null` when it exceeds `maxBytes` or depth caps,
 * contains cycles, or includes non-JSON types.
 */
export function measureCapsuleJsonBytes(
  value: unknown,
  maxBytes: number,
  startDepth = 0
): number | null {
  let bytes = 0;
  const seen = new WeakSet<object>();

  const walk = (node: unknown, depth: number): boolean => {
    if (depth > MAX_CAPSULE_STRUCTURED_DEPTH) return false;
    if (node === null || node === undefined) {
      bytes += 4;
      return bytes <= maxBytes;
    }
    const kind = typeof node;
    if (kind === 'boolean') {
      bytes += 5;
      return bytes <= maxBytes;
    }
    if (kind === 'number') {
      bytes += 24;
      return bytes <= maxBytes;
    }
    if (kind === 'string') {
      bytes += utf8ByteLength(node as string) + 2;
      return bytes <= maxBytes;
    }
    if (kind !== 'object') return false;

    const obj = node as object;
    if (seen.has(obj)) return false;
    seen.add(obj);
    try {
      if (Array.isArray(obj)) {
        bytes += 2;
        if (bytes > maxBytes) return false;
        for (const item of obj) {
          bytes += 1;
          if (bytes > maxBytes || !walk(item, depth + 1)) return false;
        }
        return true;
      }
      bytes += 2;
      if (bytes > maxBytes) return false;
      for (const [key, entry] of Object.entries(obj as Record<string, unknown>)) {
        bytes += utf8ByteLength(key) + 4;
        if (bytes > maxBytes || !walk(entry, depth + 1)) return false;
      }
      return true;
    } finally {
      seen.delete(obj);
    }
  };

  return walk(value, startDepth) ? bytes : null;
}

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
