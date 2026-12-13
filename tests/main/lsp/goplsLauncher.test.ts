/**
 * `GoplsLauncher` detection + init contract.
 *
 * Mirrors the rust-analyzer launcher tests. Most of the LSP framing
 * is covered by `lspProcess.test.ts`; here we pin the Go-specific
 * pieces:
 *   - `resolveGoplsBinary` precedence — PATH first, then
 *     `$GOPATH/bin/gopls`, then `~/go/bin/gopls`.
 *   - `buildInitializeParams` returns `null` for `rootUri` /
 *     `workspaceFolders` when no workspaceRoot is supplied (so gopls
 *     does not anchor itself to the user home), and a file URI plus
 *     a workspaceFolders entry when one IS supplied.
 */

import { describe, expect, it, beforeEach, vi } from 'vitest';

const execFileMock = vi.fn();
const accessMock = vi.fn();
const spawnMock = vi.fn();

vi.mock('node:child_process', async () => ({
  execFile: execFileMock,
  spawn: spawnMock,
  default: { execFile: execFileMock, spawn: spawnMock },
}));

vi.mock('node:fs/promises', async () => ({
  access: accessMock,
  default: { access: accessMock },
}));

beforeEach(() => {
  execFileMock.mockReset();
  accessMock.mockReset();
  spawnMock.mockReset();
  // Detection looks at process.env.GOPATH; reset between cases so a
  // stray runner env does not bleed into the precedence test.
  delete process.env.GOPATH;
});

describe('resolveGoplsBinary', () => {
  it('returns command "gopls" when PATH lookup succeeds', async () => {
    execFileMock.mockImplementation(
      (
        _cmd: string,
        _args: readonly string[],
        _opts: unknown,
        cb: (err: Error | null, stdout: string) => void
      ) => {
        cb(null, 'golang.org/x/tools/gopls v0.16.2\n');
      }
    );
    accessMock.mockRejectedValue(new Error('should not be called'));

    const { resolveGoplsBinary } = await import(
      '../../../src/main/lsp/goplsLauncher'
    );
    const result = await resolveGoplsBinary();
    expect(result?.source).toBe('path');
    expect(result?.command).toMatch(/gopls/);
  });

  it('falls back to $GOPATH/bin/gopls when PATH lookup fails', async () => {
    process.env.GOPATH = '/Users/alice/dev/go';
    execFileMock.mockImplementation(
      (
        _cmd: string,
        _args: readonly string[],
        _opts: unknown,
        cb: (err: Error | null, stdout: string) => void
      ) => {
        cb(new Error('ENOENT'), '');
      }
    );
    accessMock.mockResolvedValue(undefined);

    const { resolveGoplsBinary } = await import(
      '../../../src/main/lsp/goplsLauncher'
    );
    const result = await resolveGoplsBinary();
    expect(result?.source).toBe('gopath-bin');
    expect(result?.command).toMatch(/Users[\\/]alice[\\/]dev[\\/]go[\\/]bin[\\/]gopls/);
  });

  it('falls back to ~/go/bin/gopls when neither PATH nor $GOPATH exist', async () => {
    execFileMock.mockImplementation(
      (
        _cmd: string,
        _args: readonly string[],
        _opts: unknown,
        cb: (err: Error | null, stdout: string) => void
      ) => {
        cb(new Error('ENOENT'), '');
      }
    );
    accessMock.mockResolvedValue(undefined);

    const { resolveGoplsBinary } = await import(
      '../../../src/main/lsp/goplsLauncher'
    );
    const result = await resolveGoplsBinary();
    expect(result?.source).toBe('home-go-bin');
    expect(result?.command).toMatch(/go[\\/]bin[\\/]gopls/);
  });

  it('returns null when neither PATH nor the fallback paths contain the binary', async () => {
    execFileMock.mockImplementation(
      (
        _cmd: string,
        _args: readonly string[],
        _opts: unknown,
        cb: (err: Error | null, stdout: string) => void
      ) => {
        cb(new Error('ENOENT'), '');
      }
    );
    accessMock.mockRejectedValue(new Error('ENOENT'));

    const { resolveGoplsBinary } = await import(
      '../../../src/main/lsp/goplsLauncher'
    );
    const result = await resolveGoplsBinary();
    expect(result).toBeNull();
  });
});

describe('detectGoplsVersion', () => {
  it('keeps just the first line of multi-line gopls output', async () => {
    execFileMock.mockImplementation(
      (
        _cmd: string,
        _args: readonly string[],
        _opts: unknown,
        cb: (err: Error | null, stdout: string) => void
      ) => {
        cb(null, 'golang.org/x/tools/gopls v0.16.2\nbuild abc1234\n');
      }
    );

    const { detectGoplsVersion } = await import(
      '../../../src/main/lsp/goplsLauncher'
    );
    const version = await detectGoplsVersion('/usr/local/bin/gopls');
    expect(version).toBe('golang.org/x/tools/gopls v0.16.2');
  });
});

describe('GoplsLauncher initialize params', () => {
  it('does not default the workspace root to the user home directory', async () => {
    const { GoplsLauncher } = await import('../../../src/main/lsp/goplsLauncher');
    const launcher = new GoplsLauncher() as unknown as {
      buildInitializeParams: () => Record<string, unknown>;
    };

    const params = launcher.buildInitializeParams();

    expect(params.rootUri).toBeNull();
    expect(params.workspaceFolders).toBeNull();
  });

  it('uses an explicit workspace root when one is supplied', async () => {
    const { GoplsLauncher } = await import('../../../src/main/lsp/goplsLauncher');
    const launcher = new GoplsLauncher({
      workspaceRoot: '/Users/alice/code/go-app',
    }) as unknown as {
      buildInitializeParams: () => Record<string, unknown>;
    };

    const params = launcher.buildInitializeParams();

    expect(params.rootUri).toBe('file:///Users/alice/code/go-app');
    expect(params.workspaceFolders).toEqual([
      { uri: 'file:///Users/alice/code/go-app', name: 'lingua' },
    ]);
  });
});

describe('GoplsLauncher crash recovery', () => {
  it('announces a non-running status before replacing a crashed server', async () => {
    vi.useFakeTimers();
    try {
      const { GoplsLauncher } = await import('../../../src/main/lsp/goplsLauncher');
      const statuses: Array<{ kind: string }> = [];
      const launcher = new GoplsLauncher({
        onStatus: status => statuses.push(status),
      }) as unknown as {
        handleExit: (code: number | null, signal: NodeJS.Signals | null) => void;
        spawnAndInitializeRecovery: (exitDetail: string) => Promise<void>;
      };
      const recovery = vi.fn().mockResolvedValue(undefined);
      launcher.spawnAndInitializeRecovery = recovery;
      launcher.handleExit(1, null);
      expect(statuses).toEqual([{ kind: 'starting' }]);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(recovery).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });
  it.each([false, true])('contains recovery rejection when status delivery throws: %s', async (statusThrows) => {
    // The exit handler schedules one recovery attempt fire-and-forget. That
    // path resolves the binary and re-runs the initialize handshake, and
    // before the guard a rejection there surfaced as an unhandled rejection
    // in the main process — precisely when the server had already crashed.
    vi.useFakeTimers();
    const rejections: unknown[] = [];
    const onRejection = (reason: unknown) => rejections.push(reason);
    process.on('unhandledRejection', onRejection);
    try {
      const { GoplsLauncher } = await import('../../../src/main/lsp/goplsLauncher');
      const statuses: Array<{ kind: string; error?: string }> = [];
      const launcher = new GoplsLauncher({
        onStatus: (status) => {
          statuses.push(status);
          if (statusThrows) throw new Error('status observer destroyed');
        },
      }) as unknown as {
        status: () => { kind: string; error?: string };
        handleExit: (code: number | null, signal: NodeJS.Signals | null) => void;
        spawnAndInitializeRecovery: (exitDetail: string) => Promise<void>;
      };
      launcher.spawnAndInitializeRecovery = vi
        .fn()
        .mockRejectedValue(new Error('binary vanished mid-restart'));

      launcher.handleExit(1, null);
      await vi.advanceTimersByTimeAsync(1_000);

      expect(rejections).toEqual([]);
      expect(launcher.status()).toEqual(statuses.at(-1));
      expect(statuses.at(-1)).toMatchObject({
        kind: 'degraded',
        error: expect.stringMatching(/gopls crashed \(code=1 signal=null\) and recovery failed: binary vanished mid-restart/u),
      });
    } finally {
      process.off('unhandledRejection', onRejection);
      vi.useRealTimers();
    }
  });
});

describe('GoplsLauncher dispose during startup', () => {
  // Detection calls park until released, so dispose() can land between startup awaits.
  function parkExecFile(failFast: () => boolean) {
    const parked: Array<() => void> = [];
    execFileMock.mockImplementation(
      (
        _cmd: string,
        _args: readonly string[],
        _opts: unknown,
        cb: (err: Error | null, stdout: string) => void
      ) => {
        if (failFast()) cb(new Error('ENOENT'), '');
        else parked.push(() => cb(null, 'golang.org/x/tools/gopls v0.16.2\n'));
      }
    );
    return async () => {
      parked.shift()?.();
      await new Promise(resolve => setTimeout(resolve, 0));
    };
  }

  async function expectNoSpawnAfterDispose(release: () => Promise<void>, stepsBeforeDispose: number) {
    const { GoplsLauncher } = await import('../../../src/main/lsp/goplsLauncher');
    const statuses: Array<{ kind: string }> = [];
    const launcher = new GoplsLauncher({
      workspaceRoot: '/tmp/project',
      onStatus: status => statuses.push(status),
    });
    const started = launcher.start();
    await new Promise(resolve => setTimeout(resolve, 0));
    for (let i = 0; i < stepsBeforeDispose; i += 1) await release();
    launcher.dispose();
    await release();

    await expect(started).resolves.toEqual({ kind: 'startup-failed', error: 'Launcher disposed' });
    expect(spawnMock).not.toHaveBeenCalled();
    expect(statuses).toEqual([{ kind: 'starting' }]);
  }

  it('does not spawn when disposed during binary resolution', async () => {
    await expectNoSpawnAfterDispose(parkExecFile(() => false), 0);
  });

  it('does not spawn when disposed during the fallback version probe', async () => {
    let call = 0;
    const release = parkExecFile(() => call++ === 0);
    accessMock.mockResolvedValue(undefined);
    await expectNoSpawnAfterDispose(release, 0);
    expect(execFileMock).toHaveBeenCalledTimes(2);
  });
});

describe('GoplsLauncher start', () => {
  it('reuses a running server instead of spawning a second one', async () => {
    const { GoplsLauncher } = await import('../../../src/main/lsp/goplsLauncher');
    const launcher = new GoplsLauncher() as unknown as {
      start: () => Promise<{ kind: string }>;
      runStart: () => Promise<{ kind: string }>;
      process: { isAlive: () => boolean };
      currentStatus: { kind: string; version?: string };
    };
    launcher.runStart = vi.fn().mockResolvedValue({ kind: 'starting' });
    launcher.process = { isAlive: () => true };
    launcher.currentStatus = { kind: 'running', version: '0.16.2' };

    await expect(launcher.start()).resolves.toEqual({ kind: 'running', version: '0.16.2' });
    expect(launcher.runStart).not.toHaveBeenCalled();

    launcher.process = { isAlive: () => false };
    void launcher.start();
    expect(launcher.runStart).toHaveBeenCalledOnce();
  });
});
