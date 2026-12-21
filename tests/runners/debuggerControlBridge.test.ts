import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useDebuggerStore, type DebuggerRuntime } from '../../src/renderer/stores/debuggerStore';
import { nativeDebuggerAdapter as pythonAdapter } from '../../src/renderer/runtime/pythonDebuggerBridge';
import { nativeDebuggerAdapter as goAdapter } from '../../src/renderer/runtime/goDebuggerBridge';
import { nativeDebuggerAdapter as rustAdapter } from '../../src/renderer/runtime/rustDebuggerBridge';

const workerMocks = vi.hoisted(() => ({
  active: false,
  postDebuggerMessage: vi.fn<(message: unknown) => boolean>(),
}));

vi.mock('../../src/renderer/runtime/debuggerWorkerBridge', () => ({
  isDebugWorkerActive: () => workerMocks.active,
  postDebuggerMessage: workerMocks.postDebuggerMessage,
}));

import {
  dispatchDebuggerControl,
  dispatchDebuggerRunToEnd,
  isDebuggerControlActive,
} from '../../src/renderer/runtime/debuggerControlBridge';

const initialDebuggerState = useDebuggerStore.getState();

function setRuntimeSession(runtime: DebuggerRuntime | null): void {
  if (!runtime) {
    useDebuggerStore.setState({ session: null });
    return;
  }
  useDebuggerStore.setState({
    session: {
      tabId: 'tab-1',
      runtime,
      attachedAt: 1,
    },
  });
}

describe('debuggerControlBridge', () => {
  beforeEach(() => {
    workerMocks.active = false;
    workerMocks.postDebuggerMessage.mockReset().mockReturnValue(true);
    useDebuggerStore.setState(initialDebuggerState, true);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    useDebuggerStore.setState(initialDebuggerState, true);
  });

  it('forwards worker-backed sessions to postDebuggerMessage', () => {
    setRuntimeSession('js');
    workerMocks.postDebuggerMessage.mockReturnValueOnce(true).mockReturnValueOnce(false);

    expect(dispatchDebuggerControl({ type: 'resume' })).toBe(true);
    expect(workerMocks.postDebuggerMessage).toHaveBeenCalledWith({ type: 'resume' });
    expect(dispatchDebuggerControl({ type: 'step', mode: 'over' })).toBe(false);
  });

  it.each([
    ['python', pythonAdapter],
    ['go', goAdapter],
    ['rust', rustAdapter],
  ] as const)(
    'routes %s native control commands, breakpoints, watches, and runToEnd',
    async (runtime, adapter) => {
      setRuntimeSession(runtime);
      const dispatchSpy = vi.spyOn(adapter, 'dispatchCommand').mockReturnValue(true);
      const bpSpy = vi.spyOn(adapter, 'syncBreakpoints').mockReturnValue(true);
      const watchSpy = vi.spyOn(adapter, 'syncWatches').mockReturnValue(true);
      const runToEndSpy = vi.spyOn(adapter, 'runToEnd').mockReturnValue(true);

      expect(dispatchDebuggerControl({ type: 'resume' })).toBe(true);
      await vi.waitFor(() => {
        expect(dispatchSpy).toHaveBeenNthCalledWith(1, 'continue');
      });

      expect(dispatchDebuggerControl({ type: 'step', mode: 'over' })).toBe(true);
      await vi.waitFor(() => {
        expect(dispatchSpy).toHaveBeenNthCalledWith(2, 'step-over');
      });

      expect(dispatchDebuggerControl({ type: 'step', mode: 'into' })).toBe(true);
      await vi.waitFor(() => {
        expect(dispatchSpy).toHaveBeenNthCalledWith(3, 'step-into');
      });

      expect(dispatchDebuggerControl({ type: 'step', mode: 'out' })).toBe(true);
      await vi.waitFor(() => {
        expect(dispatchSpy).toHaveBeenNthCalledWith(4, 'step-out');
      });

      expect(
        dispatchDebuggerControl({
          type: 'set-breakpoints',
          breakpoints: [
            { line: 4, mode: 'pause' },
            { line: 12, mode: 'conditional' },
          ],
        })
      ).toBe(true);
      await vi.waitFor(() => {
        expect(bpSpy).toHaveBeenCalledWith([4, 12]);
      });

      expect(dispatchDebuggerControl({ type: 'set-watches', watches: ['x + 1'] })).toBe(true);
      await vi.waitFor(() => {
        expect(watchSpy).toHaveBeenCalledWith(['x + 1']);
      });

      expect(dispatchDebuggerRunToEnd()).toBe(true);
      await vi.waitFor(() => {
        expect(runToEndSpy).toHaveBeenCalledTimes(1);
      });

      expect(workerMocks.postDebuggerMessage).not.toHaveBeenCalled();
    }
  );

  it('swallows native adapter dispatch errors without unhandled rejections', async () => {
    setRuntimeSession('python');
    const dispatchSpy = vi.spyOn(pythonAdapter, 'dispatchCommand').mockImplementation(() => {
      throw new Error('adapter failure');
    });
    const runToEndSpy = vi.spyOn(pythonAdapter, 'runToEnd').mockImplementation(() => {
      throw new Error('runToEnd failure');
    });

    expect(dispatchDebuggerControl({ type: 'resume' })).toBe(true);
    expect(dispatchDebuggerRunToEnd()).toBe(true);
    await vi.waitFor(() => {
      expect(dispatchSpy).toHaveBeenCalledTimes(1);
      expect(runToEndSpy).toHaveBeenCalledTimes(1);
    });
  });

  it('clears breakpoints and resumes on worker dispatchDebuggerRunToEnd without short-circuiting', () => {
    setRuntimeSession(null);
    workerMocks.postDebuggerMessage.mockReturnValueOnce(false).mockReturnValueOnce(true);
    expect(dispatchDebuggerRunToEnd()).toBe(true);
    expect(workerMocks.postDebuggerMessage).toHaveBeenNthCalledWith(1, {
      type: 'set-breakpoints',
      breakpoints: [],
    });
    expect(workerMocks.postDebuggerMessage).toHaveBeenNthCalledWith(2, { type: 'resume' });

    workerMocks.postDebuggerMessage.mockReset().mockReturnValueOnce(true).mockReturnValueOnce(false);
    expect(dispatchDebuggerRunToEnd()).toBe(true);
    expect(workerMocks.postDebuggerMessage).toHaveBeenCalledTimes(2);
    expect(workerMocks.postDebuggerMessage).toHaveBeenNthCalledWith(1, {
      type: 'set-breakpoints',
      breakpoints: [],
    });
    expect(workerMocks.postDebuggerMessage).toHaveBeenNthCalledWith(2, { type: 'resume' });

    workerMocks.postDebuggerMessage.mockReset().mockReturnValue(false);
    expect(dispatchDebuggerRunToEnd()).toBe(false);
  });

  it('reports active state for either worker or native debugger runtimes', () => {
    setRuntimeSession(null);
    expect(isDebuggerControlActive()).toBe(false);

    workerMocks.active = true;
    expect(isDebuggerControlActive()).toBe(true);

    workerMocks.active = false;
    for (const runtime of ['python', 'go', 'rust'] as const) {
      setRuntimeSession(runtime);
      expect(isDebuggerControlActive()).toBe(true);
    }

    setRuntimeSession('js');
    expect(isDebuggerControlActive()).toBe(false);
  });
});
