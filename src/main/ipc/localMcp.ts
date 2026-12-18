import { randomUUID } from 'node:crypto';
import type { WebContents } from 'electron';
import { resolveLocalMcpSessionPath } from '../../cli/runtime/localMcpSessionFile';
import type { RootId } from '../../shared/fs/brandedIds';
import type {
  LocalMcpAcknowledgement,
  LocalMcpState,
  LocalMcpWorkbenchAnswer,
  LocalMcpWorkbenchRequest,
} from '../../shared/localMcp';
import { registerOwnerCleanup } from '../runners/ownerReset';
import { typedHandle, typedSendTo } from './typedHandle';

const hookedOwners = new Map<number, () => void>();

// The server pulls the MCP SDK and zod; a session that never starts it should not load them.
let localMcp: Promise<typeof import('../localMcp')> | null = null;
const loadLocalMcp = () => (localMcp ??= import('../localMcp'));

export async function disposeLocalMcpServerIfLoaded(): Promise<void> {
  drainPendingWorkbenchQueries();
  if (localMcp) await (await localMcp).disposeLocalMcpServer();
}

export async function disposeLocalMcpServerForRootIfLoaded(rootId: string): Promise<void> {
  drainPendingWorkbenchQueries();
  if (localMcp) await (await localMcp).disposeLocalMcpServerForRoot(rootId);
}

function sendState(sender: WebContents, state: LocalMcpState): void {
  if (sender.isDestroyed()) return;
  try {
    typedSendTo(sender, 'local-mcp:state-changed', state);
  } catch {
    // A renderer can disappear between isDestroyed() and send().
  }
}

const WORKBENCH_QUERY_TIMEOUT_MS = 5_000;
const MAX_PENDING_WORKBENCH_QUERIES = 8;

interface PendingWorkbenchQuery {
  readonly ownerId: number;
  readonly resolve: (answer: LocalMcpWorkbenchAnswer) => void;
}

const pendingWorkbenchQueries = new Map<string, PendingWorkbenchQuery>();

function drainPendingWorkbenchQueries(ownerId?: number): void {
  const unavailable: LocalMcpWorkbenchAnswer = { ok: false, reason: 'unavailable' };
  for (const entry of [...pendingWorkbenchQueries.values()]) {
    if (ownerId !== undefined && entry.ownerId !== ownerId) continue;
    entry.resolve(unavailable);
  }
}

/** Asks the owner window for workbench context; never rejects, so a closed or slow window reads as unavailable. */
function queryOwnerWorkbench(sender: WebContents, request: LocalMcpWorkbenchRequest): Promise<LocalMcpWorkbenchAnswer> {
  const unavailable: LocalMcpWorkbenchAnswer = { ok: false, reason: 'unavailable' };
  if (sender.isDestroyed() || pendingWorkbenchQueries.size >= MAX_PENDING_WORKBENCH_QUERIES) {
    return Promise.resolve(unavailable);
  }
  const requestId = randomUUID();
  return new Promise(resolve => {
    const timer = setTimeout(() => {
      pendingWorkbenchQueries.delete(requestId);
      resolve(unavailable);
    }, WORKBENCH_QUERY_TIMEOUT_MS);
    timer.unref?.();
    pendingWorkbenchQueries.set(requestId, {
      ownerId: sender.id,
      resolve: answer => {
        clearTimeout(timer);
        pendingWorkbenchQueries.delete(requestId);
        resolve(answer);
      },
    });
    try {
      typedSendTo(sender, 'local-mcp:workbench-query', { requestId, request });
    } catch {
      pendingWorkbenchQueries.get(requestId)?.resolve(unavailable);
    }
  });
}

function installOwnerLifecycle(sender: WebContents): void {
  registerOwnerCleanup(sender, hookedOwners, ownerId => {
    drainPendingWorkbenchQueries(ownerId);
    if (localMcp) void localMcp.then(mcp => mcp.disposeLocalMcpServerForOwner(ownerId));
  });
}

export function registerLocalMcpHandlers(getAppVersion: () => string): void {
  typedHandle('local-mcp:get-state', async event =>
    localMcp ? (await localMcp).getLocalMcpState(event.sender.id) : { status: 'stopped' as const }
  );

  typedHandle(
    'local-mcp:start',
    async (event, rootId: RootId, acknowledgement: LocalMcpAcknowledgement) => {
      const sender = event.sender;
      installOwnerLifecycle(sender);
      drainPendingWorkbenchQueries();
      const { startLocalMcpServer } = await loadLocalMcp();
      return startLocalMcpServer({
        rootId,
        ownerId: sender.id,
        appVersion: getAppVersion(),
        acknowledged: acknowledgement?.readOnlySourceAccess === true,
        isOwnerAlive: () => !sender.isDestroyed(),
        onStateChanged: state => sendState(sender, state),
        sessionFilePath: resolveLocalMcpSessionPath(),
        ...(acknowledgement?.shareWorkbench === true
          ? { queryWorkbench: (request: LocalMcpWorkbenchRequest) => queryOwnerWorkbench(sender, request) }
          : {}),
      });
    }
  );

  typedHandle('local-mcp:workbench-response', (event, requestId: unknown, answer: unknown) => {
    if (typeof requestId !== 'string') return;
    const pending = pendingWorkbenchQueries.get(requestId);
    // Only the window that was asked may answer; main re-bounds and redacts the answer before use.
    if (!pending || pending.ownerId !== event.sender.id) return;
    pending.resolve(
      answer && typeof answer === 'object' && !Array.isArray(answer)
        ? (answer as LocalMcpWorkbenchAnswer)
        : { ok: false, reason: 'unavailable' }
    );
  });

  typedHandle('local-mcp:stop', async event => {
    drainPendingWorkbenchQueries(event.sender.id);
    return (await loadLocalMcp()).stopLocalMcpServer(event.sender.id);
  });
}
