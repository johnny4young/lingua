/**
 * Registration smoke test for the main-process formatter handlers. The
 * subprocess interop (spawn → stdin → stdout/stderr) is covered end-to-end
 * in the renderer's formatter unit suite where the IPC bridge is mocked.
 * Here we only verify that the main module registers the expected IPC
 * channels and exposes a cache reset helper for lifecycle control.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';

const ipcHandlers = new Map<string, unknown>();
const execFileMock = vi.fn();
const spawnMock = vi.fn();

vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, handler: unknown) => {
      ipcHandlers.set(channel, handler);
    },
  },
}));

vi.mock('node:child_process', async () => ({
  execFile: execFileMock,
  spawn: spawnMock,
  default: {
    execFile: execFileMock,
    spawn: spawnMock,
  },
}));

function createSpawnProcess({
  stdout = '',
  stderr = '',
  exitCode = 0,
}: {
  stdout?: string;
  stderr?: string;
  exitCode?: number;
}) {
  const child = new EventEmitter() as EventEmitter & {
    stdout: EventEmitter;
    stderr: EventEmitter;
    stdin: {
      on: (event: string, handler: (...args: unknown[]) => void) => void;
      end: (source: string, encoding: BufferEncoding) => void;
    };
  };

  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stdin = {
    on: vi.fn(),
    end: vi.fn((_source: string, _encoding: BufferEncoding) => {
      if (stdout) {
        child.stdout.emit('data', Buffer.from(stdout));
      }
      if (stderr) {
        child.stderr.emit('data', Buffer.from(stderr));
      }
      child.emit('close', exitCode);
    }),
  };

  return child;
}

describe('main/formatters', () => {
  beforeEach(() => {
    ipcHandlers.clear();
    execFileMock.mockReset();
    spawnMock.mockReset();
    vi.resetModules();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('registers the gofmt, rustfmt, and python IPC handlers', async () => {
    const { registerFormatterHandlers } = await import('../../src/main/formatters');
    registerFormatterHandlers();

    expect(ipcHandlers.get('format:gofmt')).toBeTypeOf('function');
    expect(ipcHandlers.get('format:rustfmt')).toBeTypeOf('function');
    expect(ipcHandlers.get('format:python')).toBeTypeOf('function');
  });

  it('exposes a cache reset helper for test lifecycles', async () => {
    const { resetFormatterAvailabilityCache } = await import('../../src/main/formatters');
    expect(() => resetFormatterAvailabilityCache()).not.toThrow();
  });

  it('falls back to black when ruff is unavailable for Python formatting', async () => {
    execFileMock.mockImplementation(
      (
        binary: string,
        _args: readonly string[],
        _options: unknown,
        callback: (error: Error | null) => void
      ) => {
        if (binary === 'ruff') {
          callback(new Error('not found'));
          return;
        }
        callback(null);
      }
    );
    spawnMock.mockImplementation((binary: string) =>
      createSpawnProcess({
        stdout: binary === 'black' ? 'x = 1\n' : '',
      })
    );

    const { registerFormatterHandlers } = await import('../../src/main/formatters');
    registerFormatterHandlers();

    const pythonHandler = ipcHandlers.get('format:python') as
      | ((event: unknown, source: string) => Promise<FormatIpcResult>)
      | undefined;

    expect(pythonHandler).toBeTypeOf('function');
    const result = await pythonHandler?.({}, 'x=1');

    expect(execFileMock).toHaveBeenNthCalledWith(
      1,
      'ruff',
      ['--version'],
      expect.objectContaining({ env: expect.any(Object) }),
      expect.any(Function)
    );
    expect(execFileMock).toHaveBeenNthCalledWith(
      2,
      'black',
      ['--version'],
      expect.objectContaining({ env: expect.any(Object) }),
      expect.any(Function)
    );
    expect(spawnMock).toHaveBeenCalledWith(
      'black',
      ['--quiet', '-'],
      expect.objectContaining({
        stdio: ['pipe', 'pipe', 'pipe'],
        timeout: 15_000,
        env: expect.any(Object),
      })
    );
    expect(result).toEqual({
      available: true,
      success: true,
      formatted: 'x = 1\n',
    });
  });

  it('returns binary-missing for Python when neither ruff nor black is installed', async () => {
    execFileMock.mockImplementation(
      (
        _binary: string,
        _args: readonly string[],
        _options: unknown,
        callback: (error: Error | null) => void
      ) => {
        callback(new Error('not found'));
      }
    );

    const { registerFormatterHandlers } = await import('../../src/main/formatters');
    registerFormatterHandlers();

    const pythonHandler = ipcHandlers.get('format:python') as
      | ((event: unknown, source: string) => Promise<FormatIpcResult>)
      | undefined;

    expect(pythonHandler).toBeTypeOf('function');
    const result = await pythonHandler?.({}, 'print(1)');

    expect(spawnMock).not.toHaveBeenCalled();
    expect(result).toEqual({
      available: false,
      reason: 'binary-missing',
      error:
        'No Python formatter available on PATH. Install ruff (https://docs.astral.sh/ruff/) or black (https://pypi.org/project/black/) to enable Python formatting.',
    });
  });

  it('fails instead of returning truncated formatter stdout as formatted code', async () => {
    execFileMock.mockImplementation(
      (
        _binary: string,
        _args: readonly string[],
        _options: unknown,
        callback: (error: Error | null) => void
      ) => {
        callback(null);
      }
    );
    spawnMock.mockImplementation(() =>
      createSpawnProcess({
        stdout: 'x'.repeat(1024 * 1024 + 1),
      })
    );

    const { registerFormatterHandlers } = await import('../../src/main/formatters');
    registerFormatterHandlers();

    const gofmtHandler = ipcHandlers.get('format:gofmt') as
      | ((event: unknown, source: string) => Promise<FormatIpcResult>)
      | undefined;

    const result = await gofmtHandler?.({}, 'package main');
    expect(result).toEqual({
      available: true,
      success: false,
      error: 'Formatter output exceeded 1048576 byte limit.',
    });
  });

  it('decodes multibyte UTF-8 characters split across stdout chunks', async () => {
    execFileMock.mockImplementation(
      (
        _binary: string,
        _args: readonly string[],
        _options: unknown,
        callback: (error: Error | null) => void
      ) => {
        callback(null);
      }
    );
    const encoded = Buffer.from('package main // café 🚀\n', 'utf-8');
    // Split in the middle of the 4-byte emoji sequence.
    const splitAt = encoded.length - 3;
    spawnMock.mockImplementation(() => {
      const child = new EventEmitter() as EventEmitter & {
        stdout: EventEmitter;
        stderr: EventEmitter;
        stdin: { on: ReturnType<typeof vi.fn>; end: ReturnType<typeof vi.fn> };
      };
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.stdin = {
        on: vi.fn(),
        end: vi.fn(() => {
          child.stdout.emit('data', encoded.subarray(0, splitAt));
          child.stdout.emit('data', encoded.subarray(splitAt));
          child.emit('close', 0);
        }),
      };
      return child;
    });

    const { registerFormatterHandlers } = await import('../../src/main/formatters');
    registerFormatterHandlers();

    const gofmtHandler = ipcHandlers.get('format:gofmt') as
      | ((event: unknown, source: string) => Promise<FormatIpcResult>)
      | undefined;

    const result = await gofmtHandler?.({}, 'package main');
    expect(result).toEqual({
      available: true,
      success: true,
      formatted: 'package main // café 🚀\n',
    });
  });

  it('formats with the Rust edition picked in Settings without asking rustc', async () => {
    const { registerFormatterHandlers } = await import('../../src/main/formatters');
    const commands: string[] = [];
    execFileMock.mockImplementation((command: string, _args: unknown, _options: unknown, callback: (error: null, stdout: string) => void) => {
      commands.push(command);
      callback(null, 'rustfmt 1.8.0-stable\n');
    });
    spawnMock.mockImplementation(() => createSpawnProcess({ stdout: 'fn main() {}\n' }));
    registerFormatterHandlers();
    await (ipcHandlers.get('format:rustfmt') as (...args: unknown[]) => Promise<unknown>)({}, 'fn main(){}', '2021');
    expect(spawnMock.mock.calls.at(-1)?.[1]).toEqual(['--emit', 'stdout', '--edition', '2021']);
    expect(commands).toEqual(['rustfmt']);
  });

  it('passes --edition 2024 to rustfmt when rustc 1.85+ is detected and 2021 otherwise', async () => {
    execFileMock.mockImplementation(
      (
        binary: string,
        _args: readonly string[],
        _options: unknown,
        callback: (error: Error | null, stdout?: string) => void
      ) => {
        if (binary === 'rustc') {
          callback(null, 'rustc 1.86.0 (05f9846f8 2025-03-31)\n');
          return;
        }
        callback(null, 'rustfmt 1.8.0-stable\n');
      }
    );
    spawnMock.mockImplementation(() => createSpawnProcess({ stdout: 'fn main() {}\n' }));

    const { registerFormatterHandlers } = await import('../../src/main/formatters');
    registerFormatterHandlers();
    const rustfmtHandler = ipcHandlers.get('format:rustfmt') as
      | ((event: unknown, source: string) => Promise<FormatIpcResult>)
      | undefined;

    await rustfmtHandler?.({}, 'fn main(){}');
    expect(spawnMock).toHaveBeenLastCalledWith(
      'rustfmt',
      ['--emit', 'stdout', '--edition', '2024'],
      expect.any(Object)
    );

    // The version expires on its own, so switching toolchains needs no restart.
    vi.useFakeTimers({ now: Date.now() + 31_000, toFake: ['Date'] });
    execFileMock.mockImplementation(
      (
        binary: string,
        _args: readonly string[],
        _options: unknown,
        callback: (error: Error | null, stdout?: string) => void
      ) => {
        if (binary === 'rustc') {
          callback(null, 'rustc 1.84.1\n');
          return;
        }
        callback(null, 'rustfmt 1.8.0-stable\n');
      }
    );

    await rustfmtHandler?.({}, 'fn main(){}');
    expect(spawnMock).toHaveBeenLastCalledWith(
      'rustfmt',
      ['--emit', 'stdout', '--edition', '2021'],
      expect.any(Object)
    );
    vi.useRealTimers();
  });

  it('probes the Settings-configured rustc binary and sibling rustfmt when Auto edition is active', async () => {
    const pathMod = await import('node:path');
    const binDir =
      process.platform === 'win32' ? 'C:\\opt\\rust-1.86\\bin' : '/opt/rust-1.86/bin';
    const rustcBin = pathMod.join(
      binDir,
      process.platform === 'win32' ? 'rustc.exe' : 'rustc'
    );
    const rustfmtBin = pathMod.join(
      binDir,
      process.platform === 'win32' ? 'rustfmt.exe' : 'rustfmt'
    );

    const toolchainMod = await import('../../src/main/runners/toolchainBinary');
    const candidatesSpy = vi
      .spyOn(toolchainMod, 'toolchainCandidates')
      .mockResolvedValue([rustcBin, 'rustc']);
    execFileMock.mockImplementation(
      (
        binary: string,
        _args: readonly string[],
        _options: unknown,
        callback: (error: Error | null, stdout?: string) => void
      ) => {
        if (binary === rustcBin) {
          callback(null, 'rustc 1.86.0 (05f9846f8 2025-03-31)\n');
          return;
        }
        if (binary === 'rustc') {
          callback(null, 'rustc 1.78.0\n');
          return;
        }
        if (binary === rustfmtBin) {
          callback(null, 'rustfmt 1.8.0-stable\n');
          return;
        }
        callback(new Error('not found'));
      }
    );
    spawnMock.mockImplementation(() => createSpawnProcess({ stdout: 'fn main() {}\n' }));

    const { registerFormatterHandlers, resetFormatterAvailabilityCache } = await import(
      '../../src/main/formatters'
    );
    registerFormatterHandlers();
    const rustfmtHandler = ipcHandlers.get('format:rustfmt') as
      | ((event: unknown, source: string, edition?: string) => Promise<FormatIpcResult>)
      | undefined;

    const result = await rustfmtHandler?.({}, 'fn main(){}', 'auto');
    expect(result).toEqual({
      available: true,
      success: true,
      formatted: 'fn main() {}\n',
    });
    expect(spawnMock).toHaveBeenLastCalledWith(
      rustfmtBin,
      ['--emit', 'stdout', '--edition', '2024'],
      expect.objectContaining({
        env: expect.objectContaining({
          PATH: expect.stringContaining(binDir),
        }),
      })
    );

    // GUI launch fallback: no chosen binary, `rustc` absent from PATH, fallback rustcBin wins ->
    // prefers sibling rustfmtBin over an older standalone `rustfmt` on PATH after cache reset.
    resetFormatterAvailabilityCache();
    candidatesSpy.mockResolvedValue(['rustc', rustcBin]);
    execFileMock.mockImplementation(
      (
        binary: string,
        _args: readonly string[],
        _options: unknown,
        callback: (error: Error | null, stdout?: string) => void
      ) => {
        if (binary === 'rustc') {
          callback(new Error('ENOENT'));
          return;
        }
        if (binary === rustcBin) {
          callback(null, 'rustc 1.86.0\n');
          return;
        }
        if (binary === rustfmtBin || binary === 'rustfmt') {
          callback(null, 'rustfmt 1.8.0-stable\n');
          return;
        }
        callback(new Error('not found'));
      }
    );
    await rustfmtHandler?.({}, 'fn main(){}', 'auto');
    expect(spawnMock).toHaveBeenLastCalledWith(
      rustfmtBin,
      ['--emit', 'stdout', '--edition', '2024'],
      expect.any(Object)
    );
  });
});
