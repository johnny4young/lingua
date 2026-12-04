import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { IPty } from 'node-pty';
import {
  _resetProjectTerminalSessionsForTests,
  ackProjectTerminal,
  buildProjectTerminalEnv,
  disposeProjectTerminalSessions,
  disposeProjectTerminalSessionsForOwner,
  disposeProjectTerminalSessionsForRoot,
  resizeProjectTerminal,
  resolveProjectShell,
  startProjectTerminal,
  stopProjectTerminal,
  writeProjectTerminal,
} from '../../src/main/projectTerminal';
import type {
  ProjectTerminalDataEvent,
  ProjectTerminalExitEvent,
} from '../../src/shared/projectTerminal';

class FakePty extends EventEmitter {
  readonly pid = 4321;
  readonly process = '/bin/sh';
  readonly write = vi.fn();
  readonly resize = vi.fn();
  readonly clear = vi.fn();
  readonly pause = vi.fn();
  readonly resume = vi.fn();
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

function harness(ownerId = 7) {
  const pty = new FakePty();
  const spawn = vi.fn(() => pty as unknown as IPty);
  const data: ProjectTerminalDataEvent[] = [];
  const exits: ProjectTerminalExitEvent[] = [];
  const start = (rootId = 'root-a', rootPath = '/trusted/project') =>
    startProjectTerminal(rootId, rootPath, ownerId, 100, 30, {
      onData: event => data.push(event),
      onExit: event => exits.push(event),
    }, {
      platform: 'linux',
      hostEnv: {
        SHELL: '/bin/sh',
        HOME: '/Users/test',
        USER: 'test',
        PATH: '/usr/bin:/bin',
        GH_TOKEN: 'must-not-leak',
        OPENAI_API_KEY: 'must-not-leak',
        NODE_OPTIONS: '--inspect',
      },
      spawn,
    });
  return { ownerId, pty, spawn, data, exits, start };
}

afterEach(() => {
  _resetProjectTerminalSessionsForTests();
});

describe('project terminal shell and environment', () => {
  it('resolves an absolute configured shell and ignores a project-relative shell', async () => {
    await expect(resolveProjectShell('linux', { SHELL: '/bin/sh' })).resolves.toEqual({
      executable: '/bin/sh',
      args: ['-l'],
      name: 'sh',
    });

    const fallback = await resolveProjectShell('linux', { SHELL: './planted-shell' });
    expect(fallback?.executable).toMatch(/^\/bin\/(?:bash|sh)$/u);
    expect(fallback?.executable).not.toContain('planted-shell');
  });

  it('keeps shell essentials and strips inherited secrets and Node injection flags', () => {
    const env = buildProjectTerminalEnv('linux', {
      HOME: '/Users/test',
      USER: 'test',
      PATH: '/usr/bin:/bin',
      SHELL: '/bin/sh',
      LANG: 'en_US.UTF-8',
      GH_TOKEN: 'secret',
      OPENAI_API_KEY: 'secret',
      NODE_OPTIONS: '--require planted.js',
    });

    expect(env).toMatchObject({
      HOME: '/Users/test',
      USER: 'test',
      PATH: '/usr/bin:/bin',
      SHELL: '/bin/sh',
      LANG: 'en_US.UTF-8',
      TERM: 'xterm-256color',
      COLORTERM: 'truecolor',
      TERM_PROGRAM: 'Lingua',
    });
    expect(env).not.toHaveProperty('GH_TOKEN');
    expect(env).not.toHaveProperty('OPENAI_API_KEY');
    expect(env).not.toHaveProperty('NODE_OPTIONS');
  });
});

describe('project terminal lifecycle', () => {
  it('starts in the approved root and forwards PTY data and natural exit', async () => {
    const { pty, spawn, data, exits, start } = harness();
    const result = await start();
    expect(result).toEqual(expect.objectContaining({ ok: true, shellName: 'sh' }));
    if (!result.ok) throw new Error('expected terminal start');

    expect(spawn).toHaveBeenCalledWith(
      '/bin/sh',
      ['-l'],
      expect.objectContaining({
        cwd: '/trusted/project',
        cols: 100,
        rows: 30,
        name: 'xterm-256color',
      })
    );
    // Watermark flow control owns pause(); XON/XOFF stay with the shell's tty.
    expect(spawn).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.not.objectContaining({ handleFlowControl: true })
    );

    pty.emit('data', 'project-ready\r\n');
    pty.emit('exit', { exitCode: 0, signal: 0 });
    expect(data).toEqual([{ sessionId: result.sessionId, data: 'project-ready\r\n' }]);
    expect(exits).toEqual([{ sessionId: result.sessionId, exitCode: 0, signal: 0, reason: 'exited' }]);
    expect(writeProjectTerminal(result.sessionId, 7, 'ignored')).toBe(false);
  });

  it('validates dimensions, payload sizes, and renderer ownership', async () => {
    const h = harness();
    const invalid = await startProjectTerminal('root-a', '/trusted/project', 7, 1, 30, {
      onData: vi.fn(),
      onExit: vi.fn(),
    });
    expect(invalid).toEqual({ ok: false, reason: 'invalid-dimensions' });

    const result = await h.start();
    if (!result.ok) throw new Error('expected terminal start');
    expect(writeProjectTerminal(result.sessionId, 99, 'pwd\r')).toBe(false);
    expect(writeProjectTerminal(result.sessionId, 7, 'x'.repeat(64 * 1024 + 1))).toBe(false);
    expect(writeProjectTerminal(result.sessionId, 7, 'pwd\r')).toBe(true);
    expect(h.pty.write).toHaveBeenCalledWith('pwd\r');
    h.pty.write.mockImplementationOnce(() => {
      throw new Error('pty exited during write');
    });
    expect(writeProjectTerminal(result.sessionId, 7, 'late\r')).toBe(false);

    expect(resizeProjectTerminal(result.sessionId, 99, 120, 40)).toBe(false);
    expect(resizeProjectTerminal(result.sessionId, 7, 501, 40)).toBe(false);
    expect(resizeProjectTerminal(result.sessionId, 7, 120, 40)).toBe(true);
    expect(h.pty.resize).toHaveBeenCalledWith(120, 40);
    expect(stopProjectTerminal(result.sessionId, 99)).toBe(false);
    expect(stopProjectTerminal(result.sessionId, 7)).toBe(true);
    expect(h.pty.kill).toHaveBeenCalledOnce();
    expect(h.exits.at(-1)?.reason).toBe('stopped');
  });

  it('caps active sessions per renderer owner', async () => {
    const sessions = Array.from({ length: 5 }, () => harness(11));
    for (const entry of sessions.slice(0, 4)) {
      await expect(entry.start()).resolves.toEqual(expect.objectContaining({ ok: true }));
    }
    await expect(sessions[4]!.start()).resolves.toEqual({ ok: false, reason: 'session-limit' });
  });

  it('tears down only sessions matching the revoked root or renderer, then all on quit', async () => {
    const rootA = harness(1);
    const rootB = harness(1);
    const ownerB = harness(2);
    await rootA.start('root-a');
    await rootB.start('root-b');
    await ownerB.start('root-c');

    expect(disposeProjectTerminalSessionsForRoot('root-a')).toBe(1);
    expect(rootA.exits.at(-1)?.reason).toBe('root-revoked');
    expect(rootB.pty.kill).not.toHaveBeenCalled();
    expect(ownerB.pty.kill).not.toHaveBeenCalled();

    expect(disposeProjectTerminalSessionsForOwner(1)).toBe(1);
    expect(rootB.exits.at(-1)?.reason).toBe('owner-destroyed');
    disposeProjectTerminalSessions();
    expect(ownerB.exits.at(-1)?.reason).toBe('app-quit');
  });
});

describe('project terminal start reservations', () => {
  it('caps concurrent starts from one owner at the session limit', async () => {
    const { start, spawn } = harness(11);
    const results = await Promise.all(Array.from({ length: 10 }, () => start()));
    expect(results.filter(result => result.ok)).toHaveLength(4);
    expect(results.filter(result => !result.ok && result.reason === 'session-limit')).toHaveLength(6);
    expect(spawn).toHaveBeenCalledTimes(4);
  });

  it('does not spawn a start that was pending when its owner reset', async () => {
    const { start, spawn } = harness(12);
    const pending = start();
    disposeProjectTerminalSessionsForOwner(12);
    await expect(pending).resolves.toEqual({ ok: false, reason: 'spawn-failed' });
    expect(spawn).not.toHaveBeenCalled();
    await expect(start()).resolves.toMatchObject({ ok: true });
  });

  it('cancels a pending start when its root is revoked or the app quits', async () => {
    const { start, spawn } = harness(13);
    const pendingRoot = start('root-1');
    disposeProjectTerminalSessionsForRoot('root-1');
    await expect(pendingRoot).resolves.toEqual({ ok: false, reason: 'spawn-failed' });
    expect(spawn).not.toHaveBeenCalled();

    const pendingQuit = start('root-2');
    disposeProjectTerminalSessions();
    await expect(pendingQuit).resolves.toEqual({ ok: false, reason: 'spawn-failed' });
    expect(spawn).not.toHaveBeenCalled();
  });

  it('sends SIGHUP before SIGTERM and still SIGKILLs the POSIX process group after the shell exits', async () => {
    vi.useFakeTimers();
    const killSpy = vi.spyOn(process, 'kill').mockImplementation(() => true);
    try {
      const a = harness(21);
      await a.start('root-a');
      const waitingA = disposeProjectTerminalSessions();
      expect(a.pty.kill).toHaveBeenCalledTimes(1);
      expect(killSpy).toHaveBeenCalledWith(-a.pty.pid, 'SIGTERM');
      expect(a.pty.kill.mock.invocationCallOrder[0]!).toBeLessThan(
        killSpy.mock.invocationCallOrder[0]!
      );

      // Advance past the 500 ms escalation window without an exit event -> SIGKILL fires.
      await vi.advanceTimersByTimeAsync(500);
      await waitingA;
      expect(killSpy).toHaveBeenCalledWith(-a.pty.pid, 'SIGKILL');

      // When onExit fires promptly, quit still sweeps the PGID before it resolves: app.exit
      // follows at once and would beat the unref'd escalation timer.
      killSpy.mockClear();
      const b = harness(22);
      await b.start('root-b');
      const waitingB = disposeProjectTerminalSessions();
      b.pty.emit('exit', { exitCode: 0 });
      await waitingB;
      expect(killSpy).toHaveBeenCalledWith(-b.pty.pid, 'SIGKILL');
      expect(b.pty.kill).toHaveBeenCalledTimes(1);
      killSpy.mockClear();
      await vi.advanceTimersByTimeAsync(500);
      expect(killSpy).not.toHaveBeenCalled();

      // A root revoke escalates on its own timer; a later quit sweeps that group too.
      const c = harness(23);
      await c.start('root-c');
      disposeProjectTerminalSessionsForRoot('root-c');
      c.pty.emit('exit', { exitCode: 0 });
      expect(killSpy).not.toHaveBeenCalledWith(-c.pty.pid, 'SIGKILL');
      await disposeProjectTerminalSessions();
      expect(killSpy).toHaveBeenCalledWith(-c.pty.pid, 'SIGKILL');
    } finally {
      killSpy.mockRestore();
      vi.useRealTimers();
    }
  });
});

describe('project terminal output coalescing and flow control', () => {
  it('delivers idle output immediately, coalesces burst chunks within 8 ms, and flushes at 32 KiB', async () => {
    vi.useFakeTimers();
    try {
      const { pty, data, start } = harness(31);
      const result = await start();
      if (!result.ok) throw new Error('expected terminal start');

      // Leading-edge delivery while idle keeps interactive echo at 0 ms latency.
      pty.emit('data', 'a');
      expect(data).toEqual([{ sessionId: result.sessionId, data: 'a' }]);

      // Subsequent burst chunks inside the 8 ms window coalesce into one IPC payload.
      pty.emit('data', 'b');
      pty.emit('data', 'c');
      pty.emit('data', 'd');
      expect(data).toHaveLength(1);

      await vi.advanceTimersByTimeAsync(8);
      expect(data).toEqual([
        { sessionId: result.sessionId, data: 'a' },
        { sessionId: result.sessionId, data: 'bcd' },
      ]);

      // Exceeding the 32 KiB batch threshold flushes immediately without waiting for the timer.
      const half = 'x'.repeat(16 * 1024);
      pty.emit('data', half);
      expect(data).toHaveLength(2);
      pty.emit('data', half);
      expect(data).toHaveLength(3);
      expect(data[2]!.data).toHaveLength(32 * 1024);
    } finally {
      vi.useRealTimers();
    }
  });

  it('flushes buffered output synchronously before emitting natural exit', async () => {
    vi.useFakeTimers();
    try {
      const events: string[] = [];
      const pty = new FakePty();
      const result = await startProjectTerminal(
        'root-a',
        '/trusted/project',
        32,
        100,
        30,
        {
          onData: event => events.push(`data:${event.data}`),
          onExit: event => events.push(`exit:${event.reason}:${event.exitCode}`),
        },
        {
          platform: 'linux',
          hostEnv: { SHELL: '/bin/sh', HOME: '/Users/test', USER: 'test', PATH: '/usr/bin:/bin' },
          spawn: () => pty as unknown as IPty,
        }
      );
      if (!result.ok) throw new Error('expected terminal start');

      pty.emit('data', 'first\r\n');
      pty.emit('data', 'trailing-1\r\n');
      pty.emit('data', 'trailing-2\r\n');
      pty.emit('exit', { exitCode: 0, signal: 0 });

      expect(events).toEqual([
        'data:first\r\n',
        'data:trailing-1\r\ntrailing-2\r\n',
        'exit:exited:0',
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('pauses the PTY past the high watermark and resumes once renderer ACKs drain below the low watermark', async () => {
    vi.useFakeTimers();
    try {
      const { pty, start } = harness(33);
      const result = await start();
      if (!result.ok) throw new Error('expected terminal start');

      const chunk = 'k'.repeat(32 * 1024);
      for (let i = 0; i < 8; i += 1) {
        pty.emit('data', chunk);
      }
      // 8 * 32 KiB = 256 KiB reaches the high watermark and pauses the PTY once.
      expect(pty.pause).toHaveBeenCalledTimes(1);
      pty.emit('data', chunk);
      expect(pty.pause).toHaveBeenCalledTimes(1);

      // Invalid, wrong-owner, or out-of-range ACKs are rejected without resuming.
      expect(ackProjectTerminal(result.sessionId, 999, 256 * 1024)).toBe(false);
      expect(ackProjectTerminal(result.sessionId, 33, 0)).toBe(false);
      expect(ackProjectTerminal(result.sessionId, 33, -10)).toBe(false);
      expect(ackProjectTerminal(result.sessionId, 33, 1.5)).toBe(false);
      expect(ackProjectTerminal(result.sessionId, 33, 5 * 1024 * 1024)).toBe(false);
      expect(pty.resume).not.toHaveBeenCalled();

      // Partial ACK that leaves unacked chars above the 64 KiB low watermark keeps it paused.
      expect(ackProjectTerminal(result.sessionId, 33, 192 * 1024)).toBe(true);
      expect(pty.resume).not.toHaveBeenCalled();

      // Draining to <= 64 KiB resumes the PTY once.
      expect(ackProjectTerminal(result.sessionId, 33, 64 * 1024)).toBe(true);
      expect(pty.resume).toHaveBeenCalledTimes(1);
      expect(ackProjectTerminal(result.sessionId, 33, 32 * 1024)).toBe(true);
      expect(pty.resume).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('resumes a paused PTY before killing it, so a stop never waits on unread output', async () => {
    vi.useFakeTimers();
    try {
      const { pty, start } = harness(34);
      const result = await start();
      if (!result.ok) throw new Error('expected terminal start');
      const chunk = 'k'.repeat(32 * 1024);
      for (let i = 0; i < 8; i += 1) pty.emit('data', chunk);
      expect(pty.pause).toHaveBeenCalledTimes(1);

      expect(stopProjectTerminal(result.sessionId, 34)).toBe(true);
      expect(pty.resume).toHaveBeenCalledTimes(1);
      expect(pty.kill).toHaveBeenCalled();
      expect(pty.resume.mock.invocationCallOrder[0]!).toBeLessThan(pty.kill.mock.invocationCallOrder[0]!);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not pause a PTY whose exit flush crosses the high watermark', async () => {
    vi.useFakeTimers();
    try {
      const { pty, start } = harness(36);
      const result = await start();
      if (!result.ok) throw new Error('expected terminal start');
      pty.emit('data', 'a');
      // Seven 32 KiB flushes leave the session just under the watermark.
      const chunk = 'k'.repeat(32 * 1024);
      for (let i = 0; i < 7; i += 1) pty.emit('data', chunk);
      // One char short of a flush, so only the exit flush reaches 256 KiB.
      pty.emit('data', 't'.repeat(32 * 1024 - 1));
      expect(pty.pause).not.toHaveBeenCalled();
      pty.emit('exit', { exitCode: 0, signal: 0 });
      expect(pty.pause).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('drains a paused PTY once its shell exits, so the last output is not dropped', async () => {
    vi.useFakeTimers();
    let alive: 'yes' | 'eperm' | 'gone' = 'yes';
    const killSpy = vi.spyOn(process, 'kill').mockImplementation(((_pid: number, signal?: string | number) => {
      if (signal !== 0) return true;
      if (alive === 'yes') return true;
      throw Object.assign(new Error(alive), { code: alive === 'eperm' ? 'EPERM' : 'ESRCH' });
    }) as typeof process.kill);
    try {
      const { pty, start } = harness(35);
      const result = await start();
      if (!result.ok) throw new Error('expected terminal start');
      const chunk = 'k'.repeat(32 * 1024);
      for (let i = 0; i < 8; i += 1) pty.emit('data', chunk);
      expect(pty.pause).toHaveBeenCalledTimes(1);

      vi.advanceTimersByTime(100);
      alive = 'eperm';
      vi.advanceTimersByTime(100);
      expect(pty.resume).not.toHaveBeenCalled();

      alive = 'gone';
      vi.advanceTimersByTime(25);
      expect(pty.resume).toHaveBeenCalledTimes(1);
      const probes = killSpy.mock.calls.length;
      // The rest of the buffered output still flows past the watermark without another pause.
      for (let i = 0; i < 4; i += 1) pty.emit('data', chunk);
      vi.advanceTimersByTime(200);
      expect(pty.pause).toHaveBeenCalledTimes(1);
      expect(killSpy.mock.calls.length).toBe(probes);
    } finally {
      killSpy.mockRestore();
      vi.useRealTimers();
    }
  });
});
