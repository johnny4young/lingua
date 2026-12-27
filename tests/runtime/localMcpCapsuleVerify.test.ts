import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ExecutionContext, ExecutionResult } from '../../src/renderer/types/execution';
import { useExecutionHistoryStore } from '../../src/renderer/stores/executionHistoryStore';
import { useResultStore } from '../../src/renderer/stores/resultStore';

const runnerMocks = vi.hoisted(() => ({
  jsExecute: vi.fn(),
  jsStop: vi.fn(),
  tsExecute: vi.fn(),
  tsStop: vi.fn(),
  pyExecute: vi.fn(),
  pyStop: vi.fn(),
  pyCtorArgs: [] as unknown[][],
}));

vi.mock('../../src/renderer/runners/javascript', () => ({
  JavaScriptRunner: class {
    init = vi.fn().mockResolvedValue(undefined);
    execute = runnerMocks.jsExecute;
    stop = runnerMocks.jsStop;
  },
}));

vi.mock('../../src/renderer/runners/typescript', () => ({
  TypeScriptRunner: class {
    init = vi.fn().mockResolvedValue(undefined);
    execute = runnerMocks.tsExecute;
    stop = runnerMocks.tsStop;
  },
}));

vi.mock('../../src/renderer/runners/python', () => ({
  PythonRunner: class {
    constructor(...args: unknown[]) {
      runnerMocks.pyCtorArgs.push(args);
    }
    init = vi.fn().mockResolvedValue(undefined);
    execute = runnerMocks.pyExecute;
    stop = runnerMocks.pyStop;
  },
}));

import {
  cancelCapsuleVerifyInSandbox,
  verifyCapsuleInSandbox,
} from '../../src/renderer/runtime/localMcpCapsuleVerify';

describe('localMcpCapsuleVerify sandbox runner', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    runnerMocks.pyCtorArgs.length = 0;
    useResultStore.setState({ tabRuns: {}, results: {} } as never);
    useExecutionHistoryStore.setState({ entries: [] } as never);
  });

  it('runs JS in an isolated worker with blockNetwork=true, no tabId, and zero store mutations', async () => {
    runnerMocks.jsExecute.mockResolvedValue({
      kind: 'success',
      stdout: [
        {
          type: 'log',
          args: ['hello'],
          line: 1,
          captureOrder: 1,
          payload: [{ kind: 'primitive', type: 'string', repr: '"hello"' }],
        },
      ],
      stderr: [],
      executionTime: 7,
      runtime: 'web-worker',
    } satisfies ExecutionResult);

    const response = await verifyCapsuleInSandbox({
      runId: 'run-1',
      language: 'javascript',
      source: 'console.log("hello");',
      stdin: 'input-line',
      timeoutMs: 5_000,
    });

    expect(runnerMocks.jsExecute).toHaveBeenCalledTimes(1);
    const [, context] = runnerMocks.jsExecute.mock.calls[0] as [string, ExecutionContext];
    expect(context.blockNetwork).toBe(true);
    expect(context.tabId).toBeUndefined();
    expect(context.stdin).toBe('input-line');
    expect(context.timeout).toBe(5_000);
    expect(runnerMocks.jsStop).toHaveBeenCalledTimes(1);

    expect(response).toMatchObject({
      runId: 'run-1',
      status: 'success',
      stdout: 'hello\n',
      stderr: '',
      runtime: 'web-worker',
      lineResults: [{ line: 1, value: 'hello', type: 'log' }],
      richOutputs: [{ kind: 'primitive', type: 'string', repr: '"hello"' }],
    });
    expect(useResultStore.getState().tabRuns).toEqual({});
    expect(useExecutionHistoryStore.getState().entries).toEqual([]);
  });

  it('produces empty strings for empty JS/TS stdout and stderr instead of trailing newlines', async () => {
    runnerMocks.tsExecute.mockResolvedValue({
      kind: 'success',
      stdout: [],
      stderr: [],
      executionTime: 3,
      runtime: 'web-worker',
    } satisfies ExecutionResult);

    const response = await verifyCapsuleInSandbox({
      runId: 'run-empty',
      language: 'typescript',
      source: 'const x: number = 1;',
      timeoutMs: 4_000,
    });

    expect(response.stdout).toBe('');
    expect(response.stderr).toBe('');
    expect(response.status).toBe('success');
    expect(runnerMocks.tsStop).toHaveBeenCalledTimes(1);
  });

  it('uses isolated PythonRunner(true) without appending synthetic newlines to Python stdout', async () => {
    runnerMocks.pyExecute.mockResolvedValue({
      kind: 'success',
      stdout: [{ type: 'log', args: ['42\n'], line: 1, captureOrder: 1 }],
      stderr: [],
      executionTime: 18,
      runtime: 'pyodide',
    } satisfies ExecutionResult);

    const response = await verifyCapsuleInSandbox({
      runId: 'run-py',
      language: 'python',
      source: 'print(42)',
      timeoutMs: 8_000,
    });

    expect(runnerMocks.pyCtorArgs).toEqual([[true]]);
    expect(response.runtime).toBe('pyodide');
    expect(response.stdout).toBe('42\n');
    expect(runnerMocks.pyStop).toHaveBeenCalledTimes(1);
  });

  it('calls runner.stop() immediately when cancelled mid-run', async () => {
    let resolveRun!: (value: ExecutionResult) => void;
    runnerMocks.jsExecute.mockImplementation(
      () =>
        new Promise<ExecutionResult>((resolve) => {
          resolveRun = resolve;
        })
    );

    const pending = verifyCapsuleInSandbox({
      runId: 'run-cancel',
      language: 'javascript',
      source: 'while (true) {}',
      timeoutMs: 15_000,
    });

    await Promise.resolve();
    cancelCapsuleVerifyInSandbox('run-cancel');
    expect(runnerMocks.jsStop).toHaveBeenCalled();

    resolveRun({
      kind: 'stopped',
      stdout: [],
      stderr: [],
      executionTime: 2,
      runtime: 'web-worker',
    });
    const result = await pending;
    expect(result.status).toBe('stopped');
  });
});
