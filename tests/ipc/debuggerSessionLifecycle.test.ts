import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const handlers = new Map<string, (...args: unknown[]) => unknown>();
const terminated = vi.fn();
const spawnNativeRunMock = vi.fn(async (options: { args?: readonly string[] }) => ({
  stdout: options.args?.[0] === 'version' ? 'go version go1.24.2 darwin/arm64\n' : '',
  stderr: '',
  exitCode: 0,
  executionTime: 0,
  timedOut: false,
  killed: false,
}));
let lastGoSessionOptions: { programDir: string; env: NodeJS.ProcessEnv } | null = null;
const inspectFailure = new Error('no frame for the current source');
const inspectMode = { reject: true };
const pausedFrame = { tabId: 'tab', line: 3, reason: 'user-breakpoint', locals: {}, callStack: [], watchResults: {} };

vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, handler: (...args: unknown[]) => unknown) => {
      handlers.set(channel, handler);
    },
  },
}));

vi.mock('../../src/main/runners/spawnNativeRun', () => ({
  spawnNativeRun: spawnNativeRunMock,
}));

class FakeDapSession {
  constructor(options?: { programDir?: string; env?: NodeJS.ProcessEnv }) {
    if (options?.programDir && options?.env) {
      lastGoSessionOptions = { programDir: options.programDir, env: options.env };
    }
  }
  start() {
    return Promise.resolve({ kind: 'stopped', threadId: 1, reason: 'breakpoint' });
  }
  command() {
    return Promise.resolve({ kind: 'stopped', threadId: 1, reason: 'step' });
  }
  inspect() {
    return inspectMode.reject ? Promise.reject(inspectFailure) : Promise.resolve(pausedFrame);
  }
  drainOutput() {
    return { output: '', outputTruncated: false };
  }
  setBreakpoints(lines: number[]) {
    return Promise.resolve(lines);
  }
  terminate() {
    terminated();
  }
}

vi.mock('../../src/main/goDebugger', () => ({
  resolveDelveBinary: async () => ({ command: 'dlv', version: 'fake' }),
  GoDebugSession: FakeDapSession,
}));

vi.mock('../../src/main/rustDebugger', () => ({
  resolveRustCompiler: async () => ({
    command: 'rustc',
    version: 'rustc 1.86.0 (05f9846f8 2025-03-31)',
  }),
  resolveLldbDapBinary: async () => ({ command: 'lldb-dap' }),
  RustDebugSession: FakeDapSession,
}));

vi.mock('../../src/main/pythonDebugger', () => ({
  parsePdbStack: () => [],
  PythonDebugSession: class {
    start() {
      return Promise.resolve({ output: '', outputTruncated: false, finished: false });
    }
    setBreakpoint(line: number) {
      return Promise.resolve({ output: `Breakpoint 1 at main.py:${line}` });
    }
    continue() {
      return Promise.resolve({
        output: '',
        outputTruncated: false,
        finished: false,
        location: { file: 'main.py', line: 3, func: '<module>' },
      });
    }
    sendCommand() {
      return inspectMode.reject ? Promise.reject(inspectFailure) : Promise.resolve({ output: '{}' });
    }
    terminate() {
      terminated();
    }
  },
}));

function sender(id: number) {
  return { id, once: vi.fn(), removeListener: vi.fn(), isDestroyed: vi.fn(() => false) };
}

beforeEach(() => {
  vi.resetModules();
  handlers.clear();
  terminated.mockClear();
  spawnNativeRunMock.mockClear();
  lastGoSessionOptions = null;
  inspectMode.reject = true;
});

const cases = [
  { language: 'go', fileName: 'main.go', module: '../../src/main/ipc/goDebugger' },
  { language: 'rust', fileName: 'main.rs', module: '../../src/main/ipc/rustDebugger' },
  { language: 'python', fileName: 'main.py', module: '../../src/main/ipc/pythonDebugger' },
] as const;

describe('debugger IPC session lifecycle', () => {
  it.each(cases)('removes the $language session when the first paused inspect rejects', async ({
    language,
    fileName,
    module,
  }) => {
    const ipc = (await import(module)) as Record<string, () => void>;
    const register = Object.entries(ipc).find(([name]) => /^register.*Handlers$/u.test(name))?.[1];
    register?.();
    const owner = sender(5);
    const sessionId = `${language}-inspect-failure`;

    const started = await handlers.get(`debugger:${language}:start`)?.(
      { sender: owner },
      { sessionId, tabId: 'tab', fileName, source: 'x = 1\n', breakpoints: [3] }
    );

    expect(started).toMatchObject({
      kind: 'error',
      reason: 'command-failed',
      message: inspectFailure.message,
    });
    expect(terminated).toHaveBeenCalled();
    await expect(
      handlers.get(`debugger:${language}:stop`)?.({ sender: owner }, sessionId)
    ).resolves.toEqual({ kind: 'error', reason: 'session-not-found' });
  });

  it.each(cases)('ends the paused $language session when its renderer reloads', async ({
    language,
    fileName,
    module,
  }) => {
    inspectMode.reject = false;
    const ipc = (await import(module)) as Record<string, () => void>;
    const register = Object.entries(ipc).find(([name]) => /^register.*Handlers$/u.test(name))?.[1];
    register?.();
    const owner = Object.assign(new EventEmitter(), { id: 6, isDestroyed: () => false });
    const sessionId = `${language}-reload`;

    await expect(
      handlers.get(`debugger:${language}:start`)?.(
        { sender: owner },
        { sessionId, tabId: 'tab', fileName, source: 'x = 1\n', breakpoints: [3] }
      )
    ).resolves.toMatchObject({ kind: 'paused', sessionId });

    owner.emit('did-navigate');
    expect(terminated).toHaveBeenCalled();
    await expect(
      handlers.get(`debugger:${language}:stop`)?.({ sender: owner }, sessionId)
    ).resolves.toEqual({ kind: 'error', reason: 'session-not-found' });
  });

  it('derives Go go.mod version with GOTOOLCHAIN=local and Rust --edition 2024 for debug sessions', async () => {
    inspectMode.reject = false;
    const goIpc = await import('../../src/main/ipc/goDebugger');
    goIpc.registerGoDebuggerHandlers();
    const goOwner = Object.assign(new EventEmitter(), { id: 11, isDestroyed: () => false });
    await expect(
      handlers.get('debugger:go:start')?.(
        { sender: goOwner },
        { sessionId: 'go-ver', tabId: 'tab', fileName: 'main.go', source: 'package main\n', breakpoints: [1] }
      )
    ).resolves.toMatchObject({ kind: 'paused', sessionId: 'go-ver' });
    expect(lastGoSessionOptions?.env.GOTOOLCHAIN).toBe('local');
    expect(readFileSync(path.join(lastGoSessionOptions!.programDir, 'go.mod'), 'utf8')).toBe(
      'module lingua_debug\n\ngo 1.24\n'
    );
    await handlers.get('debugger:go:stop')?.({ sender: goOwner }, 'go-ver');

    const rustIpc = await import('../../src/main/ipc/rustDebugger');
    rustIpc.registerRustDebuggerHandlers();
    const rustOwner = Object.assign(new EventEmitter(), { id: 12, isDestroyed: () => false });
    await expect(
      handlers.get('debugger:rust:start')?.(
        { sender: rustOwner },
        { sessionId: 'rust-ver', tabId: 'tab', fileName: 'main.rs', source: 'fn main() {}\n', breakpoints: [1] }
      )
    ).resolves.toMatchObject({ kind: 'paused', sessionId: 'rust-ver' });
    const rustCompileCall = spawnNativeRunMock.mock.calls.find(
      (call) => Array.isArray(call[0]?.args) && call[0].args.includes('--crate-name')
    );
    expect(rustCompileCall?.[0]?.args?.slice(0, 2)).toEqual(['--edition', '2024']);
    await handlers.get('debugger:rust:stop')?.({ sender: rustOwner }, 'rust-ver');
  });

  it('debugs with the Go toolchain and Rust edition the user chose', async () => {
    inspectMode.reject = false;
    spawnNativeRunMock.mockClear();
    (await import('../../src/main/ipc/goDebugger')).registerGoDebuggerHandlers();
    (await import('../../src/main/ipc/rustDebugger')).registerRustDebuggerHandlers();
    const owner = Object.assign(new EventEmitter(), { id: 13, isDestroyed: () => false });
    await handlers.get('debugger:go:start')?.(
      { sender: owner },
      { sessionId: 'go-pick', tabId: 'tab', fileName: 'main.go', source: 'package main\n', breakpoints: [1], userEnv: { GOTOOLCHAIN: 'go1.24.5' } }
    );
    expect(lastGoSessionOptions?.env.GOTOOLCHAIN).toBe('go1.24.5');
    await handlers.get('debugger:go:stop')?.({ sender: owner }, 'go-pick');

    lastGoSessionOptions = null;
    spawnNativeRunMock.mockResolvedValueOnce({
      stdout: '',
      stderr: 'toolchain not available',
      exitCode: 1,
      executionTime: 0,
      timedOut: false,
      killed: false,
    });
    await expect(
      handlers.get('debugger:go:start')?.(
        { sender: owner },
        { sessionId: 'go-bad', tabId: 'tab', fileName: 'main.go', source: 'package main\n', breakpoints: [1], userEnv: { GOTOOLCHAIN: 'go1.99.99' } }
      )
    ).resolves.toMatchObject({ kind: 'error', reason: 'command-failed', message: expect.stringContaining('GOTOOLCHAIN=go1.99.99') });
    expect(lastGoSessionOptions).toBeNull();

    await handlers.get('debugger:rust:start')?.(
      { sender: owner },
      { sessionId: 'rust-pick', tabId: 'tab', fileName: 'main.rs', source: 'fn main() {}\n', breakpoints: [1], edition: '2021' }
    );
    const compile = spawnNativeRunMock.mock.calls.find((call) => call[0]?.args?.includes('--crate-name'));
    expect(compile?.[0]?.args?.slice(0, 2)).toEqual(['--edition', '2021']);
    await handlers.get('debugger:rust:stop')?.({ sender: owner }, 'rust-pick');
  });
});
