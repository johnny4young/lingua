import { afterEach, describe, expect, it, vi } from 'vitest';
import type { LocalMcpWorkbenchAnswer, LocalMcpWorkbenchRequest } from '../../../src/shared/localMcp';

type Handler = (...args: unknown[]) => unknown;
interface StartOptions {
  queryWorkbench?: (request: LocalMcpWorkbenchRequest) => Promise<LocalMcpWorkbenchAnswer>;
}

const mocks = vi.hoisted(() => ({
  handlers: new Map<string, Handler>(),
  startOptions: [] as StartOptions[],
}));

vi.mock('electron', () => ({
  ipcMain: { handle: (channel: string, handler: Handler) => mocks.handlers.set(channel, handler) },
}));
vi.mock('../../../src/main/runners/ownerReset', () => ({ registerOwnerCleanup: () => 0 }));
vi.mock('../../../src/main/localMcp', () => ({
  startLocalMcpServer: async (options: StartOptions) => {
    mocks.startOptions.push(options);
    return { ok: false, reason: 'listen-failed' };
  },
}));

import { registerLocalMcpHandlers } from '../../../src/main/ipc/localMcp';

registerLocalMcpHandlers(() => '0.0.0-test');

function owner(id: number) {
  return { id, isDestroyed: () => false, send: vi.fn() };
}

async function startWith(sender: ReturnType<typeof owner>, acknowledgement: Record<string, unknown>) {
  await mocks.handlers.get('local-mcp:start')!({ sender }, 'root', acknowledgement);
  return mocks.startOptions.at(-1)!;
}

afterEach(() => {
  vi.useRealTimers();
  mocks.startOptions.length = 0;
});

describe('local MCP workbench query channel', () => {
  it('offers no workbench query without the explicit opt-in', async () => {
    const options = await startWith(owner(5), { readOnlySourceAccess: true });
    expect(options.queryWorkbench).toBeUndefined();
  });

  it('accepts the answer only from the window it asked', async () => {
    const sender = owner(5);
    const options = await startWith(sender, { readOnlySourceAccess: true, shareWorkbench: true });
    const pending = options.queryWorkbench!({ kind: 'tabs' });
    expect(sender.send).toHaveBeenCalledWith('local-mcp:workbench-query', {
      requestId: expect.any(String),
      request: { kind: 'tabs' },
    });
    const { requestId } = sender.send.mock.calls[0]![1] as { requestId: string };
    const respond = mocks.handlers.get('local-mcp:workbench-response')!;

    respond({ sender: { id: 6 } }, requestId, { ok: true, tabs: [{ id: 'forged' }] });
    respond({ sender: { id: 5 } }, requestId, { ok: true, tabs: [] });
    await expect(pending).resolves.toEqual({ ok: true, tabs: [] });
  });

  it('reads as unavailable when the window does not answer in time', async () => {
    vi.useFakeTimers();
    const options = await startWith(owner(9), { readOnlySourceAccess: true, shareWorkbench: true });
    const pending = options.queryWorkbench!({ kind: 'tab' });
    await vi.advanceTimersByTimeAsync(3_000);
    await expect(pending).resolves.toEqual({ ok: false, reason: 'unavailable' });
  });
});
