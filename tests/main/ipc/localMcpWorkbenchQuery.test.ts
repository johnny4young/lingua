import { afterEach, describe, expect, it, vi } from 'vitest';
import type { LocalMcpWorkbenchAnswer, LocalMcpWorkbenchRequest } from '../../../src/shared/localMcp';

type Handler = (...args: unknown[]) => unknown;
interface StartOptions {
  queryWorkbench?: (request: LocalMcpWorkbenchRequest) => Promise<LocalMcpWorkbenchAnswer>;
}

const mocks = vi.hoisted(() => ({
  handlers: new Map<string, Handler>(),
  startOptions: [] as StartOptions[],
  cleanups: new Map<number, (ownerId: number) => void>(),
}));

vi.mock('electron', () => ({
  ipcMain: { handle: (channel: string, handler: Handler) => mocks.handlers.set(channel, handler) },
}));
vi.mock('../../../src/main/runners/ownerReset', () => ({
  registerOwnerCleanup: (sender: { id: number }, _map: unknown, cb: (ownerId: number) => void) => {
    mocks.cleanups.set(sender.id, cb);
    return 0;
  },
}));
vi.mock('../../../src/main/localMcp', () => ({
  startLocalMcpServer: async (options: StartOptions) => {
    mocks.startOptions.push(options);
    return { ok: false, reason: 'listen-failed' };
  },
  stopLocalMcpServer: async () => ({ status: 'stopped', reason: 'user' }),
  disposeLocalMcpServer: async () => ({ status: 'stopped', reason: 'app-quit' }),
  disposeLocalMcpServerForRoot: async () => ({ status: 'stopped', reason: 'project-revoked' }),
  disposeLocalMcpServerForOwner: async () => ({ status: 'stopped', reason: 'owner-destroyed' }),
}));

import {
  disposeLocalMcpServerForRootIfLoaded,
  disposeLocalMcpServerIfLoaded,
  registerLocalMcpHandlers,
} from '../../../src/main/ipc/localMcp';

registerLocalMcpHandlers(() => '0.0.0-test');

function owner(id: number) {
  return { id, isDestroyed: () => false, send: vi.fn() };
}

async function startWith(sender: ReturnType<typeof owner>, acknowledgement: Record<string, unknown>) {
  await mocks.handlers.get('local-mcp:start')!({ sender }, 'root', acknowledgement);
  return mocks.startOptions.at(-1)!;
}

afterEach(async () => {
  await disposeLocalMcpServerIfLoaded();
  vi.useRealTimers();
  mocks.startOptions.length = 0;
  mocks.cleanups.clear();
});

describe('local MCP workbench query channel', () => {
  it('offers no workbench query without the explicit opt-in', async () => {
    const options = await startWith(owner(5), { readOnlySourceAccess: true });
    expect(options.queryWorkbench).toBeUndefined();
  });

  it('accepts the answer only from the window it asked and rejects malformed array answers', async () => {
    const sender = owner(5);
    const options = await startWith(sender, { readOnlySourceAccess: true, shareWorkbench: true });
    const respond = mocks.handlers.get('local-mcp:workbench-response')!;

    const pending = options.queryWorkbench!({ kind: 'tabs' });
    const { requestId } = sender.send.mock.calls[0]![1] as { requestId: string };
    respond({ sender: { id: 6 } }, requestId, { ok: true, tabs: [{ id: 'forged' }] });
    respond({ sender: { id: 5 } }, requestId, { ok: true, tabs: [] });
    await expect(pending).resolves.toEqual({ ok: true, tabs: [] });

    const pendingArr = options.queryWorkbench!({ kind: 'tabs' });
    const secondId = (sender.send.mock.calls[1]![1] as { requestId: string }).requestId;
    respond({ sender: { id: 5 } }, secondId, []);
    await expect(pendingArr).resolves.toEqual({ ok: false, reason: 'unavailable' });
  });

  it('reads as unavailable after 5 seconds when the window does not answer', async () => {
    vi.useFakeTimers();
    const options = await startWith(owner(9), { readOnlySourceAccess: true, shareWorkbench: true });
    const pending = options.queryWorkbench!({ kind: 'tab' });
    await vi.advanceTimersByTimeAsync(4_999);
    let settled = false;
    void pending.then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await expect(pending).resolves.toEqual({ ok: false, reason: 'unavailable' });
  });

  it('drains pending queries immediately on stop, owner cleanup, and root/app dispose', async () => {
    const sender = owner(12);
    const options = await startWith(sender, { readOnlySourceAccess: true, shareWorkbench: true });

    const qStop = options.queryWorkbench!({ kind: 'tabs' });
    await mocks.handlers.get('local-mcp:stop')!({ sender });
    await expect(qStop).resolves.toEqual({ ok: false, reason: 'unavailable' });

    const qOwner = options.queryWorkbench!({ kind: 'tabs' });
    mocks.cleanups.get(12)!(12);
    await expect(qOwner).resolves.toEqual({ ok: false, reason: 'unavailable' });

    const qRoot = options.queryWorkbench!({ kind: 'tabs' });
    await disposeLocalMcpServerForRootIfLoaded('root');
    await expect(qRoot).resolves.toEqual({ ok: false, reason: 'unavailable' });
  });

  it('enforces the 8-pending-query cap and handles destroyed or throwing senders', async () => {
    const sender = owner(15);
    const options = await startWith(sender, { readOnlySourceAccess: true, shareWorkbench: true });
    const pending = Array.from({ length: 8 }, () => options.queryWorkbench!({ kind: 'tabs' }));
    await expect(options.queryWorkbench!({ kind: 'tabs' })).resolves.toEqual({ ok: false, reason: 'unavailable' });
    await disposeLocalMcpServerIfLoaded();
    await expect(Promise.all(pending)).resolves.toEqual(Array(8).fill({ ok: false, reason: 'unavailable' }));

    const broken = { id: 16, isDestroyed: () => false, send: vi.fn(() => { throw new Error('ipc closed'); }) };
    const brokenOpts = await startWith(broken as never, { readOnlySourceAccess: true, shareWorkbench: true });
    await expect(brokenOpts.queryWorkbench!({ kind: 'tabs' })).resolves.toEqual({ ok: false, reason: 'unavailable' });

    const dead = { id: 17, isDestroyed: () => true, send: vi.fn() };
    const deadOpts = await startWith(dead as never, { readOnlySourceAccess: true, shareWorkbench: true });
    await expect(deadOpts.queryWorkbench!({ kind: 'tabs' })).resolves.toEqual({ ok: false, reason: 'unavailable' });
  });
});
