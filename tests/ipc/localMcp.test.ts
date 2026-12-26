import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { IpcMainInvokeEvent, WebContents } from 'electron';
import { asRootId } from '../../src/shared/fs/brandedIds';
import type { LocalMcpState } from '../../src/shared/localMcp';

const handlers = vi.hoisted(() => new Map<string, (...args: unknown[]) => Promise<unknown>>());
const mcpMocks = vi.hoisted(() => ({
  loaded: false,
  getLocalMcpState: vi.fn<(ownerId: number) => LocalMcpState>(() => ({ status: 'stopped' })),
  startLocalMcpServer: vi.fn(),
  stopLocalMcpServer: vi.fn(async () => ({ status: 'stopped' as const })),
  disposeLocalMcpServer: vi.fn(async () => undefined),
  disposeLocalMcpServerForRoot: vi.fn(async () => undefined),
  disposeLocalMcpServerForOwner: vi.fn(async () => undefined),
}));

vi.mock('../../src/main/ipc/typedHandle', () => ({
  typedHandle: (channel: string, handler: (...args: unknown[]) => Promise<unknown>) => {
    handlers.set(channel, handler);
  },
}));

vi.mock('../../src/main/localMcp', () => {
  mcpMocks.loaded = true;
  return {
    getLocalMcpState: mcpMocks.getLocalMcpState,
    startLocalMcpServer: mcpMocks.startLocalMcpServer,
    stopLocalMcpServer: mcpMocks.stopLocalMcpServer,
    disposeLocalMcpServer: mcpMocks.disposeLocalMcpServer,
    disposeLocalMcpServerForRoot: mcpMocks.disposeLocalMcpServerForRoot,
    disposeLocalMcpServerForOwner: mcpMocks.disposeLocalMcpServerForOwner,
  };
});

function createSender(id: number, overrides: { destroyed?: boolean; throwOnSend?: boolean } = {}) {
  const listeners = new Map<string, Array<() => void>>();
  let destroyed = overrides.destroyed ?? false;
  const send = vi.fn(() => {
    if (overrides.throwOnSend) throw new Error('Object has been destroyed');
  });
  const sender = {
    id,
    isDestroyed: () => destroyed,
    send,
    once: vi.fn((event: string, listener: () => void) => {
      const list = listeners.get(event) ?? [];
      list.push(listener);
      listeners.set(event, list);
    }),
    on: vi.fn((event: string, listener: () => void) => {
      const list = listeners.get(event) ?? [];
      list.push(listener);
      listeners.set(event, list);
    }),
    off: vi.fn(),
    removeListener: vi.fn(),
  } as unknown as WebContents;

  return {
    sender,
    send,
    destroy: () => {
      destroyed = true;
      for (const listener of listeners.get('destroyed') ?? []) listener();
    },
  };
}

describe('localMcp IPC bridge', () => {
  beforeEach(() => {
    vi.resetModules();
    handlers.clear();
    mcpMocks.loaded = false;
    mcpMocks.getLocalMcpState.mockReset().mockReturnValue({ status: 'stopped' });
    mcpMocks.startLocalMcpServer.mockReset();
    mcpMocks.stopLocalMcpServer.mockReset().mockResolvedValue({ status: 'stopped' });
    mcpMocks.disposeLocalMcpServer.mockReset().mockResolvedValue(undefined);
    mcpMocks.disposeLocalMcpServerForRoot.mockReset().mockResolvedValue(undefined);
    mcpMocks.disposeLocalMcpServerForOwner.mockReset().mockResolvedValue(undefined);
  });

  it('does not load localMcp on get-state or dispose-if-loaded before start is called', async () => {
    const ipc = await import('../../src/main/ipc/localMcp');
    ipc.registerLocalMcpHandlers(() => '2.8.0');

    const { sender } = createSender(11);
    const getState = handlers.get('local-mcp:get-state')!;
    const state = await getState({ sender } as IpcMainInvokeEvent);

    expect(state).toEqual({ status: 'stopped' });
    await ipc.disposeLocalMcpServerIfLoaded();
    await ipc.disposeLocalMcpServerForRootIfLoaded('root-1');
    expect(mcpMocks.loaded).toBe(false);
    expect(mcpMocks.disposeLocalMcpServer).not.toHaveBeenCalled();
    expect(mcpMocks.disposeLocalMcpServerForRoot).not.toHaveBeenCalled();
  });

  it('loads localMcp on start, forwards state safely, and cleans up on owner destroy and quit', async () => {
    const ipc = await import('../../src/main/ipc/localMcp');
    ipc.registerLocalMcpHandlers(() => '2.8.0');

    let capturedOnStateChanged: ((state: LocalMcpState) => void) | undefined;
    mcpMocks.startLocalMcpServer.mockImplementationOnce(
      async (opts: { onStateChanged: (state: LocalMcpState) => void }) => {
        capturedOnStateChanged = opts.onStateChanged;
        return { status: 'running', url: 'http://127.0.0.1:43123/mcp' };
      }
    );

    const { sender, send, destroy } = createSender(42);
    const startHandler = handlers.get('local-mcp:start')!;
    const result = await startHandler(
      { sender } as IpcMainInvokeEvent,
      asRootId('root-a'),
      { readOnlySourceAccess: true }
    );

    expect(mcpMocks.loaded).toBe(true);
    expect(result).toEqual({ status: 'running', url: 'http://127.0.0.1:43123/mcp' });
    expect(mcpMocks.startLocalMcpServer).toHaveBeenCalledWith(
      expect.objectContaining({
        rootId: asRootId('root-a'),
        ownerId: 42,
        appVersion: '2.8.0',
        acknowledged: true,
      })
    );

    capturedOnStateChanged?.({ status: 'stopped', reason: 'user' });
    expect(send).toHaveBeenCalledWith('local-mcp:state-changed', {
      status: 'stopped',
      reason: 'user',
    });

    destroy();
    await Promise.resolve();
    expect(mcpMocks.disposeLocalMcpServerForOwner).toHaveBeenCalledWith(42);

    // Subsequent state notifications after owner destruction must be dropped silently.
    send.mockClear();
    capturedOnStateChanged?.({ status: 'stopped' });
    expect(send).not.toHaveBeenCalled();

    await ipc.disposeLocalMcpServerForRootIfLoaded('root-a');
    await ipc.disposeLocalMcpServerIfLoaded();
    expect(mcpMocks.disposeLocalMcpServerForRoot).toHaveBeenCalledWith('root-a');
    expect(mcpMocks.disposeLocalMcpServer).toHaveBeenCalledTimes(1);
  });

  it('swallows synchronous send throws from a vanishing renderer', async () => {
    const ipc = await import('../../src/main/ipc/localMcp');
    ipc.registerLocalMcpHandlers(() => '2.8.0');

    let capturedOnStateChanged: ((state: LocalMcpState) => void) | undefined;
    mcpMocks.startLocalMcpServer.mockImplementationOnce(
      async (opts: { onStateChanged: (state: LocalMcpState) => void }) => {
        capturedOnStateChanged = opts.onStateChanged;
        return { status: 'stopped' };
      }
    );

    const { sender } = createSender(99, { throwOnSend: true });
    const startHandler = handlers.get('local-mcp:start')!;
    await startHandler({ sender } as IpcMainInvokeEvent, asRootId('root-b'), {
      readOnlySourceAccess: true,
    });

    expect(() => capturedOnStateChanged?.({ status: 'stopped' })).not.toThrow();
  });
});
