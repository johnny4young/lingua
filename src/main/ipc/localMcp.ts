import { app, BrowserWindow, type WebContents } from 'electron';
import type { RootId } from '../../shared/fs/brandedIds';
import { MAX_STREAM_BYTES } from '../../shared/runCapsule';
import {
  MAX_CAPSULE_ERROR_CHARS,
  MAX_CAPSULE_RUN_ID_CHARS,
  MAX_CAPSULE_STRUCTURED_ITEMS,
  MAX_CAPSULE_STRUCTURED_JSON_BYTES,
  measureCapsuleJsonBytes,
  type LocalMcpApprovalCancelledEvent,
  type LocalMcpApprovalRequest,
  type LocalMcpCapabilities,
  type LocalMcpCapsuleVerifyRequest,
  type LocalMcpCapsuleVerifyResponse,
  type LocalMcpState,
} from '../../shared/localMcp';
import { registerOwnerCleanup } from '../runners/ownerReset';
import type { SqlDbService } from '../sqlDbService';
import type { SqlLocalService } from '../sqlLocal/service';
import { typedHandle } from './typedHandle';

const hookedOwners = new Map<number, () => void>();

// The server pulls the MCP SDK and zod; a session that never starts it should not load them.
let localMcp: Promise<typeof import('../localMcp')> | null = null;
const loadLocalMcp = () => (localMcp ??= import('../localMcp'));

export async function disposeLocalMcpServerIfLoaded(): Promise<void> {
  if (localMcp) await (await localMcp).disposeLocalMcpServer();
}

export async function disposeLocalMcpServerForRootIfLoaded(rootId: string): Promise<void> {
  if (localMcp) await (await localMcp).disposeLocalMcpServerForRoot(rootId);
}

function safeSend<T>(sender: WebContents, channel: string, payload: T): void {
  if (sender.isDestroyed()) return;
  try {
    sender.send(channel, payload);
  } catch {
    // A renderer can disappear between isDestroyed() and send().
  }
}

function requestGentleAttention(sender: WebContents): void {
  if (sender.isDestroyed()) return;
  try {
    const win = BrowserWindow.fromWebContents(sender);
    if (!win || win.isDestroyed() || win.isFocused()) return;
    win.flashFrame(true);
    app.dock?.bounce('informational');
  } catch {
    // Non-critical attention hint.
  }
}

function installOwnerLifecycle(sender: WebContents): void {
  registerOwnerCleanup(sender, hookedOwners, (ownerId) => {
    if (localMcp) void localMcp.then((mcp) => mcp.disposeLocalMcpServerForOwner(ownerId));
  });
}

function isValidCapsuleVerifyResponse(value: unknown): value is LocalMcpCapsuleVerifyResponse {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  const validStatus =
    candidate.status === 'success' ||
    candidate.status === 'error' ||
    candidate.status === 'timeout' ||
    candidate.status === 'stopped';
  const validRuntime = candidate.runtime === 'web-worker' || candidate.runtime === 'pyodide';
  const validErrorMessage =
    candidate.errorMessage === undefined ||
    (typeof candidate.errorMessage === 'string' &&
      candidate.errorMessage.length <= MAX_CAPSULE_ERROR_CHARS);
  const validTruncated =
    candidate.truncated === undefined || typeof candidate.truncated === 'boolean';
  if (
    typeof candidate.runId !== 'string' ||
    candidate.runId.length === 0 ||
    candidate.runId.length > MAX_CAPSULE_RUN_ID_CHARS ||
    !validStatus ||
    !validRuntime ||
    !validErrorMessage ||
    !validTruncated ||
    typeof candidate.stdout !== 'string' ||
    typeof candidate.stderr !== 'string' ||
    !Array.isArray(candidate.lineResults) ||
    !Array.isArray(candidate.richOutputs) ||
    typeof candidate.durationMs !== 'number' ||
    !Number.isFinite(candidate.durationMs) ||
    candidate.durationMs < 0
  ) {
    return false;
  }
  return (
    Buffer.byteLength(candidate.stdout, 'utf8') <= MAX_STREAM_BYTES &&
    Buffer.byteLength(candidate.stderr, 'utf8') <= MAX_STREAM_BYTES &&
    candidate.lineResults.length <= MAX_CAPSULE_STRUCTURED_ITEMS &&
    candidate.richOutputs.length <= MAX_CAPSULE_STRUCTURED_ITEMS &&
    measureCapsuleJsonBytes(candidate.lineResults, MAX_CAPSULE_STRUCTURED_JSON_BYTES) !== null &&
    measureCapsuleJsonBytes(candidate.richOutputs, MAX_CAPSULE_STRUCTURED_JSON_BYTES) !== null
  );
}

export interface RegisterLocalMcpDeps {
  readonly getAppVersion: () => string;
  readonly getSqlDbService?: () => SqlDbService | null;
  readonly getSqlLocalService?: () => SqlLocalService | null;
  readonly getUserDataDir?: () => string | null;
}

export function registerLocalMcpHandlers(deps: RegisterLocalMcpDeps): void {
  typedHandle('local-mcp:get-state', async (event) =>
    localMcp ? (await localMcp).getLocalMcpState(event.sender.id) : { status: 'stopped' as const }
  );

  typedHandle(
    'local-mcp:start',
    async (
      event,
      rootId: RootId,
      acknowledgement: { readonly readOnlySourceAccess: true },
      capabilities?: Partial<LocalMcpCapabilities>
    ) => {
      const sender = event.sender;
      installOwnerLifecycle(sender);
      const { startLocalMcpServer } = await loadLocalMcp();
      return startLocalMcpServer({
        rootId,
        ownerId: sender.id,
        appVersion: deps.getAppVersion(),
        acknowledged: acknowledgement?.readOnlySourceAccess === true,
        ...(capabilities ? { capabilities } : {}),
        isOwnerAlive: () => !sender.isDestroyed(),
        onStateChanged: (state: LocalMcpState) =>
          safeSend(sender, 'local-mcp:state-changed', state),
        onApprovalRequest: (request: LocalMcpApprovalRequest) =>
          safeSend(sender, 'local-mcp:approval-request', request),
        onApprovalCancelled: (cancelled: LocalMcpApprovalCancelledEvent) =>
          safeSend(sender, 'local-mcp:approval-cancelled', cancelled),
        onCapsuleVerifyRequest: (request: LocalMcpCapsuleVerifyRequest) =>
          safeSend(sender, 'local-mcp:capsule-verify-request', request),
        onCapsuleVerifyCancel: (cancel: { readonly runId: string }) =>
          safeSend(sender, 'local-mcp:capsule-verify-cancel', cancel),
        onRequestAttention: () => requestGentleAttention(sender),
        ...(deps.getSqlDbService ? { getSqlDbService: deps.getSqlDbService } : {}),
        ...(deps.getSqlLocalService ? { getSqlLocalService: deps.getSqlLocalService } : {}),
        ...(deps.getUserDataDir ? { getUserDataDir: deps.getUserDataDir } : {}),
      });
    }
  );

  typedHandle('local-mcp:stop', async (event) =>
    (await loadLocalMcp()).stopLocalMcpServer(event.sender.id)
  );

  typedHandle('local-mcp:respond-approval', async (event, requestId: string, approved: boolean) => {
    if (!localMcp || typeof requestId !== 'string' || typeof approved !== 'boolean') {
      return { ok: false as const };
    }
    return (await localMcp).respondLocalMcpApproval(event.sender.id, requestId, approved);
  });

  typedHandle(
    'local-mcp:capsule-verify-result',
    async (event, response: LocalMcpCapsuleVerifyResponse) => {
      if (!localMcp || !isValidCapsuleVerifyResponse(response)) {
        return { ok: false as const };
      }
      return (await localMcp).respondLocalMcpCapsuleVerify(event.sender.id, response);
    }
  );
}
