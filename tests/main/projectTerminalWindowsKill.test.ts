import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { IPty } from 'node-pty';

const taskkill = vi.hoisted(() => ({ fail: false, calls: [] as string[][] }));

vi.mock('node:child_process', async importOriginal => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    execFile: vi.fn((file: string, args: string[], callback: (error: Error | null) => void) => {
      taskkill.calls.push([file, ...args]);
      queueMicrotask(() => callback(taskkill.fail ? new Error('taskkill failed') : null));
      return new EventEmitter();
    }),
  };
});

const {
  _resetProjectTerminalSessionsForTests,
  disposeProjectTerminalSessionsForRoot,
  startProjectTerminal,
} = await import('../../src/main/projectTerminal');

class FakePty extends EventEmitter {
  readonly pid = 9876;
  readonly process = 'pwsh.exe';
  readonly write = vi.fn();
  readonly resize = vi.fn();
  readonly kill = vi.fn();

  onData(listener: (data: string) => void) {
    this.on('data', listener);
    return { dispose: () => this.off('data', listener) };
  }

  onExit(listener: (event: { exitCode: number; signal?: number }) => void) {
    this.on('exit', listener);
    return { dispose: () => this.off('exit', listener) };
  }
}

async function startWindowsSession(rootId: string) {
  const pty = new FakePty();
  const result = await startProjectTerminal(
    rootId,
    '/trusted/project',
    31,
    80,
    24,
    { onData: () => undefined, onExit: () => undefined },
    {
      platform: 'win32',
      // Any existing absolute file stands in for cmd.exe on a non-Windows host.
      hostEnv: { COMSPEC: '/bin/sh', PATH: '/usr/bin' },
      spawn: () => pty as unknown as IPty,
    }
  );
  expect(result.ok).toBe(true);
  return pty;
}

afterEach(() => {
  _resetProjectTerminalSessionsForTests();
  taskkill.fail = false;
  taskkill.calls.length = 0;
});

describe('project terminal teardown on Windows', () => {
  it.each([
    ['succeeds', false],
    ['fails', true],
  ])('closes the conpty after taskkill %s', async (_label, fail) => {
    taskkill.fail = fail;
    const pty = await startWindowsSession(`root-${String(fail)}`);

    expect(disposeProjectTerminalSessionsForRoot(`root-${String(fail)}`)).toBe(1);
    expect(taskkill.calls[0]).toEqual(['taskkill', '/pid', '9876', '/T', '/F']);
    // pty.kill() waits for taskkill so the tree is walked while ancestry is intact.
    expect(pty.kill).not.toHaveBeenCalled();

    await vi.waitFor(() => expect(pty.kill).toHaveBeenCalledTimes(1));
  });
});
