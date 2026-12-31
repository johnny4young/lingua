import { EventEmitter } from 'node:events';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { describe, expect, it, vi } from 'vitest';
import { NativeDapSession } from '../../src/main/debugger/nativeDapSession';
import type { DapClient, DapMessage } from '../../src/main/debugger/dapClient';

function adapter() {
  const child = Object.assign(new EventEmitter(), { kill: vi.fn(() => true) });
  let listener: ((message: DapMessage) => void) | undefined;
  let onLost: ((error: Error) => void) | undefined;
  const client = {
    onEvent: vi.fn((callback: typeof listener) => { listener = callback; return () => {}; }),
    waitForEvent: vi.fn(async () => ({})),
    request: vi.fn(async (command: string): Promise<Record<string, unknown>> => {
      if (command === 'setBreakpoints') return { breakpoints: [{ verified: true, line: 3 }] };
      if (command === 'configurationDone') listener?.({ seq: 1, type: 'event', event: 'stopped', body: { threadId: 1 } });
      return {};
    }),
    onClose: vi.fn((callback: typeof onLost) => { onLost = callback; }),
    close: vi.fn(),
  };
  return { child, client, emit: (message: DapMessage) => listener?.(message), lose: (error: Error) => onLost?.(error), value: { child: child as unknown as ChildProcessWithoutNullStreams, client: client as unknown as DapClient } };
}
function session(startAdapter: () => Promise<ReturnType<typeof adapter>['value']>) {
  return new NativeDapSession({ runtimeName: 'Fixture', adapterID: 'fixture', scriptPath: '/fixture/main', cwd: '/fixture', env: {}, launchArguments: {}, startAdapter });
}

describe('native DAP startup ownership', () => {
  it('Stop before start never creates an adapter', async () => {
    const a = adapter();
    const startAdapter = vi.fn(async () => a.value);
    const s = session(startAdapter);
    try {
      s.terminate();
      const result = await s.start([3]).catch(error => error);
      expect(startAdapter).not.toHaveBeenCalled();
      expect(result).toBeInstanceOf(Error);
      expect(result.message).toMatch(/stopped/i);
    } finally { s.terminate(); }
  });

  it('Stop disposes a late adapter without initializing or launching it', async () => {
    const a = adapter();
    let complete!: (value: typeof a.value) => void;
    const s = session(() => new Promise(resolve => { complete = resolve; }));
    const pending = s.start([3]);
    try {
      s.terminate();
      complete(a.value);
      const result = await pending.catch(error => error);
      expect(a.client.request).not.toHaveBeenCalled();
      expect(result).toBeInstanceOf(Error);
      expect(result.message).toMatch(/stopped/i);
      expect(a.client.close).toHaveBeenCalledTimes(1);
      expect(a.child.kill).toHaveBeenCalledWith('SIGKILL');
    } finally { complete(a.value); await pending.catch(() => {}); s.terminate(); }
  });

  it('reserves startup before the adapter promise resolves', async () => {
    const a = adapter();
    let complete!: (value: typeof a.value) => void;
    const delayed = new Promise<typeof a.value>(resolve => { complete = resolve; });
    const startAdapter = vi.fn(() => delayed);
    const s = session(startAdapter);
    const first = s.start([3]);
    const duplicate = s.start([3]);
    // Observe both immediately so a rejected duplicate cannot become unhandled.
    const outcomes = Promise.allSettled([first, duplicate]);
    try {
      complete(a.value);
      const result = await outcomes;
      expect(startAdapter).toHaveBeenCalledTimes(1);
      expect(result[0].status).toBe('fulfilled');
      expect(result[1].status).toBe('rejected');
    } finally { complete(a.value); await outcomes; s.terminate(); }
  });

  it('ignores late output and pause events after Stop', async () => {
    const a = adapter();
    const s = session(async () => a.value);
    try {
      await s.start([3]);
      s.terminate();
      a.emit({ seq: 2, type: 'event', event: 'output', body: { output: 'late output' } });
      a.emit({ seq: 3, type: 'event', event: 'stopped', body: { threadId: 2 } });
      expect(s.drainOutput().output).toBe('');
      await expect(s.command('continue')).rejects.toThrow(/not running/i);
    } finally { s.terminate(true); }
  });

  it('lets the program run past the reply limits until it pauses or ends', async () => {
    const a = adapter();
    a.client.request.mockImplementation(async (command: string) =>
      command === 'setBreakpoints' ? { breakpoints: [{ verified: true, line: 3 }] } : {}
    );
    const s = new NativeDapSession({ runtimeName: 'Fixture', adapterID: 'fixture', scriptPath: '/fixture/main', cwd: '/fixture', env: {}, launchArguments: {}, startAdapter: async () => a.value, launchTimeoutMs: 20, commandTimeoutMs: 20 });
    try {
      const started = s.start([3]);
      setTimeout(() => a.emit({ seq: 1, type: 'event', event: 'stopped', body: { threadId: 1 } }), 80);
      await expect(started).resolves.toMatchObject({ kind: 'stopped' });
      const continued = s.command('continue');
      setTimeout(() => a.emit({ seq: 2, type: 'event', event: 'terminated', body: {} }), 80);
      await expect(continued).resolves.toEqual({ kind: 'finished' });
    } finally { s.terminate(true); }
  });

  it.each(['stop', 'lost connection'])('a %s ends the wait for a running program', async cause => {
    const a = adapter();
    const s = session(async () => a.value);
    try {
      await s.start([3]);
      const continued = s.command('continue').catch(error => error);
      await new Promise(resolve => setTimeout(resolve, 5));
      if (cause === 'stop') s.terminate();
      else a.lose(new Error('adapter connection closed'));
      expect((await continued).message).toMatch(cause === 'stop' ? /stopped/i : /connection closed/);
    } finally { s.terminate(true); }
  });

  it('resumes a program that the adapter halted only to set breakpoints', async () => {
    const a = adapter();
    const s = session(async () => a.value);
    try {
      await s.start([3]);
      const continued = s.command('continue');
      await new Promise(resolve => setTimeout(resolve, 5));
      a.client.request.mockClear();
      await s.setBreakpoints([3]);
      a.emit({ seq: 2, type: 'event', event: 'stopped', body: { threadId: 4, reason: 'pause' } });
      expect(a.client.request).toHaveBeenLastCalledWith('continue', { threadId: 4 }, expect.any(Number));
      a.emit({ seq: 3, type: 'event', event: 'stopped', body: { threadId: 1, reason: 'breakpoint' } });
      await expect(continued).resolves.toMatchObject({ kind: 'stopped', reason: 'breakpoint' });
    } finally { s.terminate(true); }
  });

  it('keeps only the end of a long output', async () => {
    const a = adapter();
    const s = new NativeDapSession({ runtimeName: 'Fixture', adapterID: 'fixture', scriptPath: '/fixture/main', cwd: '/fixture', env: {}, launchArguments: {}, startAdapter: async () => a.value, maxOutputBytes: 10 });
    try {
      await s.start([3]);
      for (let index = 0; index < 100; index += 1) a.emit({ seq: index + 2, type: 'event', event: 'output', body: { output: `${index % 10}` } });
      expect(s.drainOutput()).toEqual({ output: '0123456789', outputTruncated: true });
      expect(s.drainOutput()).toEqual({ output: '', outputTruncated: false });
    } finally { s.terminate(true); }
  });

  it('a failed handshake closes and force-reaps its adapter itself', async () => {
    const a = adapter();
    a.client.request.mockRejectedValueOnce(new Error('initialization refused'));
    const s = session(async () => a.value);
    try {
      await expect(s.start([3])).rejects.toThrow('initialization refused');
      expect(a.client.close).toHaveBeenCalledTimes(1);
      expect(a.child.kill).toHaveBeenCalledWith('SIGKILL');
    } finally { s.terminate(); }
  });

  it('falls back to external stdlib frames during inspect instead of failing the session', async () => {
    const a = adapter();
    a.client.request.mockImplementation(async (command: string) => {
      if (command === 'configurationDone') {
        a.emit({ seq: 1, type: 'event', event: 'stopped', body: { threadId: 1, reason: 'entry' } });
      }
      if (command === 'stackTrace') {
        return { stackFrames: [{ id: 10, name: 'fmt.Println', line: 42, source: { path: '/usr/local/go/src/fmt/print.go' } }] };
      }
      if (command === 'scopes') return { scopes: [] };
      return {};
    });
    const s = session(async () => a.value);
    try {
      await s.start([]);
      const frame = await s.inspect('tab-go', [], 'step');
      expect(frame.line).toBe(0);
      expect(frame.callStack).toEqual([{ functionName: 'fmt.Println', line: 42 }]);
    } finally { s.terminate(true); }
  });
});
