import { act, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  LocalMcpApprovalCancelledEvent,
  LocalMcpApprovalRequest,
  LocalMcpBridge,
  LocalMcpCapsuleVerifyRequest,
  LocalMcpCapsuleVerifyResponse,
} from '../../../src/shared/localMcp';

let releaseDialogImport: (() => void) | null = null;
const dialogImportGate = new Promise<void>((resolve) => {
  releaseDialogImport = resolve;
});

vi.mock('../../../src/renderer/components/LocalMcp/LocalMcpApprovalDialog', async () => {
  await dialogImportGate;
  return {
    LocalMcpApprovalDialog: ({ request }: { request: LocalMcpApprovalRequest }) => (
      <div data-testid="local-mcp-approval-dialog">{request.requestId}</div>
    ),
  };
});

vi.mock('../../../src/renderer/i18n/localMcpCatalog', () => ({}));

const verifyCapsuleInSandboxMock = vi.fn();
vi.mock('../../../src/renderer/runtime/localMcpCapsuleVerify', () => ({
  verifyCapsuleInSandbox: verifyCapsuleInSandboxMock,
  cancelCapsuleVerifyInSandbox: vi.fn(),
}));

import { LocalMcpRuntimeHost } from '../../../src/renderer/components/LocalMcp/LocalMcpRuntimeHost';

describe('LocalMcpRuntimeHost', () => {
  const originalLingua = window.lingua;

  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    Object.defineProperty(window, 'lingua', {
      value: originalLingua,
      configurable: true,
      writable: true,
    });
  });

  it('drops a stale approval dialog when cancellation arrives before lazy dialog import resolves', async () => {
    let approvalHandler: ((request: LocalMcpApprovalRequest) => void) | null = null;
    let cancelHandler: ((event: LocalMcpApprovalCancelledEvent) => void) | null = null;

    const mockBridge: LocalMcpBridge = {
      getState: vi.fn().mockResolvedValue({ status: 'stopped' }),
      start: vi.fn(),
      stop: vi.fn(),
      onStateChanged: vi.fn(() => () => undefined),
      respondApproval: vi.fn().mockResolvedValue({ ok: true }),
      onApprovalRequest: vi.fn((cb) => {
        approvalHandler = cb;
        return () => {
          approvalHandler = null;
        };
      }),
      onApprovalCancelled: vi.fn((cb) => {
        cancelHandler = cb;
        return () => {
          cancelHandler = null;
        };
      }),
      onCapsuleVerifyRequest: vi.fn(() => () => undefined),
      onCapsuleVerifyCancel: vi.fn(() => () => undefined),
      respondCapsuleVerify: vi.fn().mockResolvedValue({ ok: true }),
    };

    Object.defineProperty(window, 'lingua', {
      value: { ...(originalLingua ?? {}), localMcp: mockBridge },
      configurable: true,
      writable: true,
    });

    render(<LocalMcpRuntimeHost />);

    const request: LocalMcpApprovalRequest = {
      requestId: 'req-race-1',
      tool: 'lingua_run_sql_readonly',
      requestedAt: '2026-12-26T00:00:00.000Z',
      expiresAt: '2026-12-26T00:00:35.000Z',
      preview: {
        tool: 'lingua_run_sql_readonly',
        targetKind: 'local',
        targetLabel: 'Local DuckDB',
        engine: 'duckdb',
        sql: 'SELECT 1',
        maxRows: 100,
        timeoutMs: 10_000,
      },
    };

    act(() => {
      approvalHandler?.(request);
      cancelHandler?.({ requestId: 'req-race-1', reason: 'cancelled' });
    });

    await act(async () => {
      releaseDialogImport?.();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(screen.queryByTestId('local-mcp-approval-dialog')).toBeNull();
  });

  it('sends a bounded fallback error reply when respondCapsuleVerify returns ok: false', async () => {
    let verifyHandler: ((request: LocalMcpCapsuleVerifyRequest) => void) | null = null;
    const respondCapsuleVerify = vi
      .fn<(response: LocalMcpCapsuleVerifyResponse) => Promise<{ readonly ok: boolean }>>()
      .mockResolvedValueOnce({ ok: false })
      .mockResolvedValueOnce({ ok: true });

    verifyCapsuleInSandboxMock.mockResolvedValue({
      runId: 'run-ipc-reject',
      status: 'error',
      stdout: '',
      stderr: '',
      lineResults: [],
      richOutputs: [],
      durationMs: 5,
      runtime: 'web-worker',
      errorMessage: 'oversized',
    });

    const mockBridge: LocalMcpBridge = {
      getState: vi.fn().mockResolvedValue({ status: 'stopped' }),
      start: vi.fn(),
      stop: vi.fn(),
      onStateChanged: vi.fn(() => () => undefined),
      respondApproval: vi.fn().mockResolvedValue({ ok: true }),
      onApprovalRequest: vi.fn(() => () => undefined),
      onApprovalCancelled: vi.fn(() => () => undefined),
      onCapsuleVerifyRequest: vi.fn((cb) => {
        verifyHandler = cb;
        return () => {
          verifyHandler = null;
        };
      }),
      onCapsuleVerifyCancel: vi.fn(() => () => undefined),
      respondCapsuleVerify,
    };

    Object.defineProperty(window, 'lingua', {
      value: { ...(originalLingua ?? {}), localMcp: mockBridge },
      configurable: true,
      writable: true,
    });

    render(<LocalMcpRuntimeHost />);

    await act(async () => {
      verifyHandler?.({
        runId: 'run-ipc-reject',
        language: 'javascript',
        source: 'throw new Error("boom")',
        timeoutMs: 5_000,
      });
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(respondCapsuleVerify).toHaveBeenCalledTimes(2);
    expect(respondCapsuleVerify.mock.calls[1]?.[0]).toMatchObject({
      runId: 'run-ipc-reject',
      status: 'error',
      stdout: '',
      stderr: '',
      lineResults: [],
      richOutputs: [],
      runtime: 'web-worker',
      truncated: true,
    });
  });
});
