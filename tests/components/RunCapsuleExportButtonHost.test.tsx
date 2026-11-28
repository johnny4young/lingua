import { StrictMode } from 'react';
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RunCapsuleExportButtonHost } from '@/components/Editor/RunCapsuleExportButtonHost';
import type { RunCapsuleExportButtonProps } from '@/components/Editor/runCapsuleExportLoader';

const mocks = vi.hoisted(() => ({
  loadButton: vi.fn(),
  loadExporter: vi.fn(),
  pushErrorNotice: vi.fn(),
}));

vi.mock('@/components/Editor/runCapsuleExportLoader', async importOriginal => {
  const actual =
    await importOriginal<typeof import('@/components/Editor/runCapsuleExportLoader')>();
  return {
    ...actual,
    loadRunCapsuleExportButton: mocks.loadButton,
    loadCapsuleExporter: mocks.loadExporter,
  };
});

vi.mock('@/hooks/useStatusNotice', () => ({
  useStatusNotice: () => ({
    info: vi.fn(),
    success: vi.fn(),
    warning: vi.fn(),
    error: mocks.pushErrorNotice,
  }),
}));

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(resolvePromise => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

function ExportButtonProbe({ richOutputs, onExport }: RunCapsuleExportButtonProps) {
  return (
    <button type="button" data-testid="run-capsule-export-probe" onClick={() => void onExport()}>
      {String(richOutputs)}
    </button>
  );
}

const run = vi.fn().mockResolvedValue(true);

function exportAction() {
  return { richOutputs: true, run };
}

describe('RunCapsuleExportButtonHost', () => {
  beforeEach(() => {
    mocks.loadButton.mockReset();
    mocks.loadExporter.mockReset().mockResolvedValue({});
    mocks.pushErrorNotice.mockReset();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('passes the export action to the loaded control and warms the pipeline under StrictMode', async () => {
    mocks.loadButton.mockResolvedValue({ RunCapsuleExportButton: ExportButtonProbe });

    render(
      <StrictMode>
        <RunCapsuleExportButtonHost action={exportAction()} />
      </StrictMode>
    );

    const probe = await screen.findByTestId('run-capsule-export-probe');
    expect(probe.textContent).toBe('true');
    probe.click();
    expect(run).toHaveBeenCalledTimes(1);
    // React deliberately re-runs mount effects in StrictMode. The production
    // loader absorbs these two calls into one cached module promise.
    expect(mocks.loadButton).toHaveBeenCalledTimes(2);
    expect(mocks.loadExporter).toHaveBeenCalled();
  });

  it('reports a failed control chunk and does not retry in the same document', async () => {
    const error = new Error('export control chunk unavailable');
    mocks.loadButton.mockRejectedValue(error);
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    const { rerender } = render(<RunCapsuleExportButtonHost action={exportAction()} />);
    await act(async () => undefined);
    rerender(<RunCapsuleExportButtonHost action={exportAction()} />);

    expect(consoleError).toHaveBeenCalledWith(
      '[run-capsule] failed to load the export control',
      error
    );
    expect(mocks.pushErrorNotice).toHaveBeenCalledWith('results.actions.exportCapsule.loadFailed');
    expect(mocks.loadButton).toHaveBeenCalledTimes(1);
  });

  it('ignores a late module result after unmount', async () => {
    const pending = deferred<{ RunCapsuleExportButton: typeof ExportButtonProbe }>();
    mocks.loadButton.mockReturnValue(pending.promise);
    const { unmount } = render(<RunCapsuleExportButtonHost action={exportAction()} />);

    unmount();
    await act(async () => {
      pending.resolve({ RunCapsuleExportButton: ExportButtonProbe });
    });

    expect(screen.queryByTestId('run-capsule-export-probe')).toBeNull();
  });
});
