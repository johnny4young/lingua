import type { PropsWithChildren } from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HttpWorkspacePanel } from '../../../src/renderer/components/HttpWorkspace';
import {
  _resetHttpRunStateForTests,
  runHttpPipeline,
  sendHttpRequest,
  stopHttpExecution,
  useHttpPipelineRun,
} from '../../../src/renderer/components/HttpWorkspace/httpWorkspaceRunner';
import { useAnnouncerStore } from '../../../src/renderer/stores/announcerStore';
import { useExecutionHistoryStore } from '../../../src/renderer/stores/executionHistoryStore';
import { useHttpOfflineQueue } from '../../../src/renderer/stores/httpOfflineQueueStore';
import { useSettingsStore } from '../../../src/renderer/stores/settingsStore';
import { useUIStore } from '../../../src/renderer/stores/uiStore';
import {
  resetWorkspaceToolStoreForTests,
  useWorkspaceToolStore,
} from '../../../src/renderer/stores/workspaceToolStore';
import {
  createBlankHttpRequest,
  type HttpResponseV1,
} from '../../../src/shared/httpWorkspace';

const { executeHttpRequestMock, buildHttpResponseCapsuleMock } = vi.hoisted(() => ({
  executeHttpRequestMock: vi.fn(),
  buildHttpResponseCapsuleMock: vi.fn(),
}));

vi.mock('react-resizable-panels', () => ({
  Group: ({
    children,
    className,
    orientation,
  }: PropsWithChildren<{ className?: string; orientation?: string }>) => (
    <div className={className} data-testid="http-workspace-layout" data-orientation={orientation}>
      {children}
    </div>
  ),
  Panel: ({ children }: PropsWithChildren<{ id?: string }>) => <div>{children}</div>,
  Separator: () => <div role="separator" />,
  useDefaultLayout: () => ({ defaultLayout: undefined, onLayoutChanged: vi.fn() }),
}));

vi.mock('../../../src/renderer/runtime/httpClient', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/renderer/runtime/httpClient')>();
  return {
    ...actual,
    executeHttpRequest: executeHttpRequestMock,
  };
});

vi.mock('../../../src/renderer/runtime/httpResponseCapsule', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../../src/renderer/runtime/httpResponseCapsule')>();
  return {
    ...actual,
    buildHttpResponseCapsule: buildHttpResponseCapsuleMock,
  };
});

function makeResponse(overrides: Partial<HttpResponseV1> = {}): HttpResponseV1 {
  return {
    version: 1,
    kind: 'success',
    status: 200,
    statusText: 'OK',
    url: 'https://api.example.com/items',
    finalUrl: 'https://api.example.com/items',
    headers: [],
    body: '{"ok":true}',
    contentType: 'application/json',
    sizeBytes: 11,
    durationMs: 12,
    tooLarge: false,
    redactedHeaders: [],
    recordedAt: '2026-08-01T00:00:00.000Z',
    ...overrides,
  };
}

describe('httpWorkspaceRunner controller', () => {
  beforeEach(() => {
    _resetHttpRunStateForTests();
    localStorage.clear();
    resetWorkspaceToolStoreForTests();
    useExecutionHistoryStore.getState().clear();
    useHttpOfflineQueue.setState({ queued: {} });
    useUIStore.setState({ statusNotice: null, statusNoticeQueue: [] });
    useAnnouncerStore.setState({ message: '', nonce: 0 });
    useSettingsStore.setState({
      sensitiveHttpHeaders: [],
      httpAllowPrivateHosts: false,
    });
    executeHttpRequestMock.mockReset();
    executeHttpRequestMock.mockResolvedValue(makeResponse());
    buildHttpResponseCapsuleMock.mockReset();
    buildHttpResponseCapsuleMock.mockResolvedValue({ version: 1, id: 'cap-1' });
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: true });
  });

  afterEach(() => {
    _resetHttpRunStateForTests();
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: true });
  });

  it('reads fresh settings across unmount/remount and preserves union header redaction on in-flight capsules', async () => {
    useSettingsStore.setState({
      sensitiveHttpHeaders: ['x-old-secret'],
      httpAllowPrivateHosts: false,
    });
    const req1 = {
      ...createBlankHttpRequest({ id: 'req-1', name: 'Step 1' }),
      url: 'https://api.example.com/step1',
    };
    const req2 = {
      ...createBlankHttpRequest({ id: 'req-2', name: 'Step 2' }),
      url: 'http://127.0.0.1:8080/step2',
    };
    const store = useWorkspaceToolStore.getState();
    store.createRequests([req1, req2]);

    let settleStep1!: (res: HttpResponseV1) => void;
    executeHttpRequestMock
      .mockImplementationOnce(
        () =>
          new Promise<HttpResponseV1>((resolve) => {
            settleStep1 = resolve;
          })
      )
      .mockResolvedValueOnce(makeResponse({ url: req2.url, finalUrl: req2.url }));

    const view = render(<HttpWorkspacePanel />);
    const pipelinePromise = runHttpPipeline({
      version: 1,
      id: 'pipe-1',
      name: 'Two step',
      stopOnFailure: true,
      steps: [
        { id: 's1', requestId: 'req-1', enabled: true },
        { id: 's2', requestId: 'req-2', enabled: true },
      ],
      createdAt: '2026-08-01T00:00:00.000Z',
      updatedAt: '2026-08-01T00:00:00.000Z',
    });

    await waitFor(() => expect(executeHttpRequestMock).toHaveBeenCalledTimes(1));
    view.unmount();

    // Remove x-old-secret and add x-new-secret + enable private hosts while step 1 is in flight.
    useSettingsStore.setState({
      sensitiveHttpHeaders: ['x-new-secret'],
      httpAllowPrivateHosts: true,
    });

    const remounted = render(<HttpWorkspacePanel />);
    act(() => {
      settleStep1(makeResponse({ url: req1.url, finalUrl: req1.url }));
    });
    await pipelinePromise;

    expect(executeHttpRequestMock).toHaveBeenCalledTimes(2);
    expect(executeHttpRequestMock.mock.calls[0]?.[1]).toMatchObject({
      userSensitiveHeaders: ['x-old-secret'],
      allowPrivateHosts: false,
    });
    expect(executeHttpRequestMock.mock.calls[1]?.[1]).toMatchObject({
      userSensitiveHeaders: ['x-new-secret'],
      allowPrivateHosts: true,
    });

    // Step 1 capsule keeps both send-time and newly added sensitive headers (no redaction downgrade).
    expect(buildHttpResponseCapsuleMock.mock.calls[0]?.[0]?.userSensitiveHeaders).toEqual(
      expect.arrayContaining(['x-old-secret', 'x-new-secret'])
    );
    expect(buildHttpResponseCapsuleMock.mock.calls[1]?.[0]?.userSensitiveHeaders).toEqual([
      'x-new-secret',
    ]);
    remounted.unmount();
  });

  it('syncs SSE livePreview across unmount/remount, clears before recordResponse, and ignores stale progress', async () => {
    const req1 = {
      ...createBlankHttpRequest({ id: 'sse-1', name: 'Events' }),
      transport: 'sse' as const,
      url: 'https://api.example.com/events',
    };
    const req2 = {
      ...createBlankHttpRequest({ id: 'sse-2', name: 'Events 2' }),
      transport: 'sse' as const,
      url: 'https://api.example.com/events2',
    };
    useWorkspaceToolStore.getState().createRequests([req1, req2]);
    useWorkspaceToolStore.getState().setActiveRequest(req1.id);

    let emitProgress1!: (progress: {
      body: string;
      sizeBytes: number;
      messageCount: number;
      opened: boolean;
    }) => void;
    let settleReq1!: (res: HttpResponseV1) => void;
    let settleCapsule1!: (value: unknown) => void;

    executeHttpRequestMock.mockImplementationOnce((_req, opts) => {
      emitProgress1 = opts.onProgress;
      return new Promise<HttpResponseV1>((resolve) => {
        settleReq1 = resolve;
      });
    });
    buildHttpResponseCapsuleMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          settleCapsule1 = resolve;
        })
    );

    const view = render(<HttpWorkspacePanel />);
    const send1 = sendHttpRequest(req1);
    await waitFor(() => expect(executeHttpRequestMock).toHaveBeenCalledTimes(1));

    // Unmount before streaming chunk arrives, then remount and confirm preview renders.
    view.unmount();
    act(() => {
      emitProgress1({
        body: 'data: live-chunk-1\n\n',
        sizeBytes: 20,
        messageCount: 1,
        opened: true,
      });
    });
    const remounted = render(<HttpWorkspacePanel />);
    expect(screen.getByText('data: live-chunk-1', { exact: false })).not.toBeNull();

    // Settled response must appear immediately while capsule creation is still pending.
    act(() => {
      settleReq1(
        makeResponse({
          transport: 'sse',
          contentType: 'text/event-stream',
          body: 'data: final-settled-body\n\n',
        })
      );
    });
    await waitFor(() =>
      expect(screen.getByText('data: final-settled-body', { exact: false })).not.toBeNull()
    );
    act(() => {
      settleCapsule1({ version: 1, id: 'cap-sse' });
    });
    await send1;

    // Late progress emitted after Stop or after a superseding send must be ignored.
    let emitProgress2!: (progress: {
      body: string;
      sizeBytes: number;
      messageCount: number;
      opened: boolean;
    }) => void;
    let settleReq2!: (res: HttpResponseV1) => void;
    executeHttpRequestMock.mockImplementationOnce((_req, opts) => {
      emitProgress2 = opts.onProgress;
      return new Promise<HttpResponseV1>((resolve) => {
        settleReq2 = resolve;
      });
    });
    useWorkspaceToolStore.getState().setActiveRequest(req2.id);
    const send2 = sendHttpRequest(req2);
    await waitFor(() => expect(executeHttpRequestMock).toHaveBeenCalledTimes(2));

    act(() => {
      stopHttpExecution();
      emitProgress2({
        body: 'data: stale-after-stop\n\n',
        sizeBytes: 24,
        messageCount: 1,
        opened: true,
      });
    });
    expect(screen.queryByText('data: stale-after-stop', { exact: false })).toBeNull();
    act(() => {
      settleReq2(makeResponse({ transport: 'sse', body: 'ignored' }));
    });
    await send2;

    // Late progress emitted by a superseded stream must not overwrite the newer stream's preview.
    let emitSuperseded!: (progress: {
      body: string;
      sizeBytes: number;
      messageCount: number;
      opened: boolean;
    }) => void;
    let emitWinner!: (progress: {
      body: string;
      sizeBytes: number;
      messageCount: number;
      opened: boolean;
    }) => void;
    let settleSuperseded!: (res: HttpResponseV1) => void;
    let settleWinner!: (res: HttpResponseV1) => void;
    executeHttpRequestMock
      .mockImplementationOnce((_req, opts) => {
        emitSuperseded = opts.onProgress;
        return new Promise<HttpResponseV1>((resolve) => {
          settleSuperseded = resolve;
        });
      })
      .mockImplementationOnce((_req, opts) => {
        emitWinner = opts.onProgress;
        return new Promise<HttpResponseV1>((resolve) => {
          settleWinner = resolve;
        });
      });
    useWorkspaceToolStore.getState().setActiveRequest(req1.id);
    const sendA = sendHttpRequest(req1);
    await waitFor(() => expect(executeHttpRequestMock).toHaveBeenCalledTimes(3));
    useWorkspaceToolStore.getState().setActiveRequest(req2.id);
    const sendB = sendHttpRequest(req2);
    await waitFor(() => expect(executeHttpRequestMock).toHaveBeenCalledTimes(4));
    act(() => {
      emitWinner({ body: 'data: winner-live\n\n', sizeBytes: 19, messageCount: 1, opened: true });
      emitSuperseded({
        body: 'data: superseded-stale\n\n',
        sizeBytes: 24,
        messageCount: 1,
        opened: true,
      });
    });
    expect(screen.getByText('data: winner-live', { exact: false })).not.toBeNull();
    expect(screen.queryByText('data: superseded-stale', { exact: false })).toBeNull();
    act(() => {
      settleSuperseded(makeResponse({ transport: 'sse', body: 'old' }));
      settleWinner(makeResponse({ transport: 'sse', body: 'done' }));
    });
    await Promise.all([sendA, sendB]);

    // Rejected executeHttpRequest clears livePreview in finally.
    let rejectReq!: (err: Error) => void;
    let emitProgress3!: (progress: {
      body: string;
      sizeBytes: number;
      messageCount: number;
      opened: boolean;
    }) => void;
    executeHttpRequestMock.mockImplementationOnce((_req, opts) => {
      emitProgress3 = opts.onProgress;
      return new Promise<HttpResponseV1>((_resolve, reject) => {
        rejectReq = reject;
      });
    });
    const send3 = sendHttpRequest(req2);
    await waitFor(() => expect(executeHttpRequestMock).toHaveBeenCalledTimes(5));
    act(() => {
      emitProgress3({
        body: 'data: before-error\n\n',
        sizeBytes: 20,
        messageCount: 1,
        opened: true,
      });
    });
    expect(screen.getByText('data: before-error', { exact: false })).not.toBeNull();
    act(() => {
      rejectReq(new Error('socket closed'));
    });
    await send3;
    expect(screen.queryByText('data: before-error', { exact: false })).toBeNull();
    remounted.unmount();
  });

  it('still announces completed responses to screen readers while the panel is unmounted', async () => {
    const req = {
      ...createBlankHttpRequest({ id: 'req-a11y', name: 'Health' }),
      url: 'https://api.example.com/health',
    };
    useWorkspaceToolStore.getState().createRequests([req]);
    let settle!: (res: HttpResponseV1) => void;
    executeHttpRequestMock.mockImplementationOnce(
      () =>
        new Promise<HttpResponseV1>((resolve) => {
          settle = resolve;
        })
    );

    const view = render(<HttpWorkspacePanel />);
    const sendPromise = sendHttpRequest(req);
    await waitFor(() => expect(executeHttpRequestMock).toHaveBeenCalledTimes(1));
    view.unmount();

    settle(makeResponse({ status: 201, statusText: 'Created' }));
    await sendPromise;

    expect(useAnnouncerStore.getState().nonce).toBeGreaterThan(0);
    expect(useAnnouncerStore.getState().message).toContain('201');
  });

  it('opens and re-focuses HttpEnvironmentManager from unresolved-variable CTA across remount and when already open', async () => {
    useWorkspaceToolStore.setState({
      environments: [
        {
          version: 1,
          id: 'env-dev',
          name: 'Dev',
          variables: [{ id: 'v-dev-1', key: 'API_KEY', value: 'dev-secret', secret: true }],
          createdAt: '2026-08-01T00:00:00.000Z',
          updatedAt: '2026-08-01T00:00:00.000Z',
        },
        {
          version: 1,
          id: 'env-staging',
          name: 'Staging',
          variables: [],
          createdAt: '2026-08-01T00:00:00.000Z',
          updatedAt: '2026-08-01T00:00:00.000Z',
        },
        {
          version: 1,
          id: 'env-prod',
          name: 'Prod',
          variables: [],
          createdAt: '2026-08-01T00:00:00.000Z',
          updatedAt: '2026-08-01T00:00:00.000Z',
        },
      ],
      activeEnvironmentId: 'env-staging',
    });
    const req = {
      ...createBlankHttpRequest({ id: 'req-var', name: 'Protected' }),
      url: 'https://api.example.com/secure?k={{API_KEY}}',
    };
    useWorkspaceToolStore.getState().createRequests([req]);

    // Trigger unresolved variable notice, unmount, click CTA, then remount.
    const view = render(<HttpWorkspacePanel />);
    await sendHttpRequest(req);
    const notice1 = useUIStore.getState().statusNotice;
    expect(notice1?.actions?.[0]?.onClick).toBeTypeOf('function');
    view.unmount();

    act(() => {
      notice1?.actions?.[0]?.onClick();
    });

    const remounted = render(<HttpWorkspacePanel />);
    await waitFor(() => expect(screen.getByTestId('http-environment-var-row')).not.toBeNull());
    expect((screen.getByDisplayValue('Staging') as HTMLInputElement).value).toBe('Staging');

    // While the modal is ALREADY open on Staging, trigger another unresolved-variable CTA for Prod.
    act(() => {
      useWorkspaceToolStore.getState().setActiveEnvironment('env-prod');
    });
    await sendHttpRequest(req);
    const notice2 = useUIStore.getState().statusNotice;
    act(() => {
      notice2?.actions?.[0]?.onClick();
    });

    await waitFor(() =>
      expect((screen.getByDisplayValue('Prod') as HTMLInputElement).value).toBe('Prod')
    );
    await waitFor(() => {
      const valueInput = screen.getByTestId('http-environment-var-value');
      expect(document.activeElement).toBe(valueInput);
    });

    // Closing, unmounting, and remounting must not re-open the consumed manager request.
    fireEvent.click(screen.getByRole('button', { name: /close/i }));
    await waitFor(() => expect(screen.queryByTestId('http-environment-var-row')).toBeNull());
    remounted.unmount();
    const remountedAgain = render(<HttpWorkspacePanel />);
    expect(screen.queryByTestId('http-environment-var-row')).toBeNull();
    remountedAgain.unmount();
  });

  it('publishes cancelled if Stop fires during final-step capsule build and suppresses network toast on aborted rejection', async () => {
    const req = {
      ...createBlankHttpRequest({ id: 'pipe-cap', name: 'Final step' }),
      url: 'https://api.example.com/final',
    };
    useWorkspaceToolStore.getState().createRequests([req]);

    let settleCapsule!: (value: unknown) => void;
    buildHttpResponseCapsuleMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          settleCapsule = resolve;
        })
    );

    const pipelinePromise = runHttpPipeline({
      version: 1,
      id: 'pipe-cancel-cap',
      name: 'Single step',
      stopOnFailure: true,
      steps: [{ id: 's1', requestId: 'pipe-cap', enabled: true }],
      createdAt: '2026-08-01T00:00:00.000Z',
      updatedAt: '2026-08-01T00:00:00.000Z',
    });

    await waitFor(() => expect(buildHttpResponseCapsuleMock).toHaveBeenCalledTimes(1));
    stopHttpExecution();
    settleCapsule({ version: 1, id: 'cap-late' });
    await pipelinePromise;

    function PipelinePhaseProbe() {
      const run = useHttpPipelineRun();
      return <div data-testid="pipeline-phase">{run?.phase ?? 'none'}</div>;
    }
    const probe = render(<PipelinePhaseProbe />);
    expect(screen.getByTestId('pipeline-phase').textContent).toBe('cancelled');
    probe.unmount();

    // A rejection triggered after Stop must not surface a spurious network error toast.
    useUIStore.setState({ statusNotice: null, statusNoticeQueue: [] });
    let rejectAfterAbort!: (err: Error) => void;
    executeHttpRequestMock.mockImplementationOnce(
      () =>
        new Promise<HttpResponseV1>((_resolve, reject) => {
          rejectAfterAbort = reject;
        })
    );
    const abortedSend = sendHttpRequest(req);
    await waitFor(() => expect(executeHttpRequestMock).toHaveBeenCalledTimes(2));
    stopHttpExecution();
    rejectAfterAbort(new Error('IPC cancelled'));
    await abortedSend;
    expect(useUIStore.getState().statusNotice).toBeNull();
  });

  it('cancels both active execution and offline queue drain when Stop is pressed', async () => {
    const req1 = {
      ...createBlankHttpRequest({ id: 'off-1', name: 'Queued 1' }),
      url: 'https://api.example.com/q1',
    };
    const req2 = {
      ...createBlankHttpRequest({ id: 'off-2', name: 'Queued 2' }),
      url: 'https://api.example.com/q2',
    };
    useWorkspaceToolStore.getState().createRequests([req1, req2]);
    useWorkspaceToolStore.getState().setActiveRequest(req1.id);

    let settleFirst!: (res: HttpResponseV1) => void;
    executeHttpRequestMock.mockImplementationOnce(
      (_req, opts) =>
        new Promise<HttpResponseV1>((resolve) => {
          opts.signal?.addEventListener('abort', () => {
            resolve(makeResponse({ kind: 'aborted', status: 0, statusText: '' }));
          });
          settleFirst = resolve;
        })
    );

    // Enqueue both GET requests while offline, then come back online.
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: false });
    useHttpOfflineQueue.getState().enqueue(req1.id);
    useHttpOfflineQueue.getState().enqueue(req2.id);

    render(<HttpWorkspacePanel />);
    act(() => {
      Object.defineProperty(navigator, 'onLine', { configurable: true, value: true });
      window.dispatchEvent(new Event('online'));
    });

    await waitFor(() => expect(executeHttpRequestMock).toHaveBeenCalledTimes(1));
    const stopButton = await screen.findByTestId('http-request-editor-stop');
    fireEvent.click(stopButton);

    await waitFor(() => {
      expect(useHttpOfflineQueue.getState().queued[req2.id]?.ready).toBe(true);
    });
    // Flush microtasks and confirm the second queued request was never sent.
    await new Promise((r) => setTimeout(r, 30));
    expect(executeHttpRequestMock).toHaveBeenCalledTimes(1);
    void settleFirst;
  });
});
