import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MAX_STREAM_BYTES } from '../../src/shared/runCapsule';

const handlers = new Map<
  string,
  (
    event: {
      sender: { id: number; isDestroyed: () => boolean; once: () => void; send: () => void };
    },
    ...args: unknown[]
  ) => Promise<unknown>
>();
const respondLocalMcpCapsuleVerify = vi.fn().mockReturnValue({ ok: true as const });
const respondLocalMcpApproval = vi.fn().mockReturnValue({ ok: true as const });

vi.mock('electron', () => ({
  app: { dock: { bounce: vi.fn() } },
  BrowserWindow: { fromWebContents: () => null },
  ipcMain: {
    handle: (
      channel: string,
      handler: (
        event: {
          sender: { id: number; isDestroyed: () => boolean; once: () => void; send: () => void };
        },
        ...args: unknown[]
      ) => Promise<unknown>
    ) => {
      handlers.set(channel, handler);
    },
  },
}));

vi.mock('../../src/main/localMcp', () => ({
  startLocalMcpServer: vi.fn().mockResolvedValue({ ok: false, reason: 'invalid-project' }),
  stopLocalMcpServer: vi.fn().mockResolvedValue({ status: 'stopped' }),
  getLocalMcpState: vi.fn().mockReturnValue({ status: 'stopped' }),
  respondLocalMcpApproval,
  respondLocalMcpCapsuleVerify,
  disposeLocalMcpServer: vi.fn(),
  disposeLocalMcpServerForOwner: vi.fn(),
  disposeLocalMcpServerForRoot: vi.fn(),
}));

const { registerLocalMcpHandlers } = await import('../../src/main/ipc/localMcp');

const fakeEvent = {
  sender: {
    id: 77,
    isDestroyed: () => false,
    once: () => undefined,
    send: () => undefined,
  },
};

function validResponse(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    runId: 'run-1',
    status: 'success',
    stdout: '42\n',
    stderr: '',
    lineResults: [],
    richOutputs: [],
    durationMs: 12,
    runtime: 'web-worker',
    ...overrides,
  };
}

describe('localMcp IPC payload validation', () => {
  beforeEach(async () => {
    handlers.clear();
    respondLocalMcpCapsuleVerify.mockClear();
    respondLocalMcpApproval.mockClear();
    registerLocalMcpHandlers({ getAppVersion: () => '2.8.0-test' });
    // Trigger lazy load of localMcp module so handlers do not short-circuit on !localMcp.
    await handlers.get('local-mcp:stop')!(fakeEvent);
  });

  it('accepts valid capsule verify responses and forwards them with ownerId', async () => {
    const payload = validResponse({ truncated: false, errorMessage: 'minor note' });
    const res = await handlers.get('local-mcp:capsule-verify-result')!(fakeEvent, payload);
    expect(res).toEqual({ ok: true });
    expect(respondLocalMcpCapsuleVerify).toHaveBeenCalledWith(77, payload);
  });

  it('rejects malformed errorMessage, truncated, durationMs, and oversized stream/structured payloads', async () => {
    const circular: Record<string, unknown> = {};
    circular.self = circular;

    const malformedPayloads: unknown[] = [
      null,
      'not-an-object',
      [],
      validResponse({ errorMessage: 12345 }),
      validResponse({ errorMessage: { msg: 'bad' } }),
      validResponse({ errorMessage: 'x'.repeat(10_000) }),
      validResponse({ truncated: 'true' }),
      validResponse({ truncated: 1 }),
      validResponse({ durationMs: -5 }),
      validResponse({ durationMs: Number.NaN }),
      validResponse({ stdout: 'a'.repeat(MAX_STREAM_BYTES + 1) }),
      validResponse({ stderr: 'b'.repeat(MAX_STREAM_BYTES + 1) }),
      validResponse({ lineResults: Array.from({ length: 5_001 }, () => 1) }),
      validResponse({ richOutputs: [{ kind: 'rawText', text: 'z'.repeat(1_100_000) }] }),
      validResponse({ lineResults: [circular] }),
    ];

    for (const payload of malformedPayloads) {
      const res = await handlers.get('local-mcp:capsule-verify-result')!(fakeEvent, payload);
      expect(res, `expected reject for ${String(payload)}`).toEqual({ ok: false });
    }
    expect(respondLocalMcpCapsuleVerify).not.toHaveBeenCalled();
  });
});
