import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const handlers = new Map<string, (...args: unknown[]) => unknown>();
const fixturePath = path.join(process.cwd(), 'tests', '__fixtures__', 'fake-dlv.mjs');
let binDir: string;
let previousPath: string | undefined;

vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, handler: (...args: unknown[]) => unknown) => {
      handlers.set(channel, handler);
    },
  },
}));

function sender(id: number) {
  return { id, once: vi.fn(), removeListener: vi.fn(), isDestroyed: vi.fn(() => false) };
}

beforeAll(() => {
  chmodSync(fixturePath, 0o755);
  binDir = mkdtempSync(path.join(tmpdir(), 'lingua-fake-dlv-'));
  const wrapper = path.join(binDir, process.platform === 'win32' ? 'dlv.exe' : 'dlv');
  writeFileSync(wrapper, `#!/bin/sh\nexec "${process.execPath}" "${fixturePath}" "$@"\n`);
  chmodSync(wrapper, 0o755);
  previousPath = process.env.PATH;
  process.env.PATH = `${binDir}${path.delimiter}${previousPath ?? ''}`;
});

afterAll(() => {
  process.env.PATH = previousPath;
  rmSync(binDir, { recursive: true, force: true });
});

beforeEach(async () => {
  vi.resetModules();
  handlers.clear();
  const { registerGoDebuggerHandlers } = await import('../../src/main/ipc/goDebugger');
  registerGoDebuggerHandlers();
});

afterEach(async () => {
  const { disposeGoDebuggerSessions } = await import('../../src/main/ipc/goDebugger');
  disposeGoDebuggerSessions();
});

describe('Go debugger IPC lifecycle', () => {
  it('classifies macOS Developer Mode diagnostics case-insensitively', async () => {
    const { classifyGoDebuggerStartFailure } = await import('../../src/main/ipc/goDebugger');

    expect(
      classifyGoDebuggerStartFailure(new Error('Developer Mode is disabled'), 'darwin')
    ).toBe('permission-required');
    expect(
      classifyGoDebuggerStartFailure(new Error('Operation not permitted'), 'darwin')
    ).toBe('permission-required');
    expect(classifyGoDebuggerStartFailure(new Error('build failed'), 'linux')).toBe(
      'command-failed'
    );
  });

  it('starts at a breakpoint, inspects state, steps, and finishes', async () => {
    const owner = sender(31);
    const start = handlers.get('debugger:go:start');
    const command = handlers.get('debugger:go:command');
    const started = await start?.(
      { sender: owner },
      {
        tabId: 'go-tab',
        fileName: 'main.go',
        source: 'package main\nfunc main() {\n\tvalue := 2\n\tprintln(value)\n}\n',
        breakpoints: [4],
        watches: ['value * 2'],
      }
    );

    expect(started).toMatchObject({
      kind: 'paused',
      frame: {
        tabId: 'go-tab',
        line: 4,
        locals: { value: '2' },
        watchResults: { 'value * 2': { value: '4' } },
      },
    });
    if (!started || typeof started !== 'object' || !('sessionId' in started)) {
      throw new Error('Expected a started Go debugger session');
    }
    await expect(command?.({ sender: owner }, started.sessionId, 'step-over')).resolves.toMatchObject({
      kind: 'paused',
      frame: { line: 5, reason: 'step' },
    });
    await expect(command?.({ sender: owner }, started.sessionId, 'continue')).resolves.toMatchObject({
      kind: 'finished',
      output: expect.stringContaining('result 2'),
    });
  });

  it('keeps the session when the only breakpoints cannot be set', async () => {
    const owner = sender(51);
    const started = (await handlers.get('debugger:go:start')?.(
      { sender: owner },
      {
        tabId: 'go-tab',
        fileName: 'main_test.go',
        source: 'package main\n\nfunc main() {\n\tprintln(2)\n}\n',
        breakpoints: [4],
        watches: [],
      }
    )) as { kind: string; sessionId: string };
    // The tab's own name would leave Go with nothing to build.
    expect(started.kind).toBe('paused');
    const sync = handlers.get('debugger:go:sync-breakpoints');
    const synced = { kind: 'synced', sessionId: started.sessionId };
    await expect(sync?.({ sender: owner }, started.sessionId, [2])).resolves.toEqual(synced);
    await expect(sync?.({ sender: owner }, started.sessionId, [901, 902])).resolves.toEqual(synced);
    await expect(
      handlers.get('debugger:go:command')?.({ sender: owner }, started.sessionId, 'continue')
    ).resolves.toMatchObject({ kind: 'finished', output: expect.stringContaining('result 2') });
  });

  it('reports a program stopped while it runs as stopped, not as a failure', async () => {
    const owner = sender(61);
    const started = (await handlers.get('debugger:go:start')?.(
      { sender: owner },
      {
        tabId: 'go-tab',
        fileName: 'main.go',
        source: 'package main\nfunc main() {\n\tselect {}\n}\n',
        breakpoints: [3],
        watches: [],
      }
    )) as { sessionId: string };
    const running = handlers.get('debugger:go:command')?.(
      { sender: owner },
      started.sessionId,
      'continue'
    );
    // Replies share one ordered stream, so this one means the output has arrived.
    await handlers.get('debugger:go:sync-breakpoints')?.({ sender: owner }, started.sessionId, []);
    const stopped = { kind: 'stopped', sessionId: started.sessionId };
    await expect(
      handlers.get('debugger:go:stop')?.({ sender: owner }, started.sessionId)
    ).resolves.toEqual({ ...stopped, output: 'tick 1' });
    await expect(running).resolves.toEqual(stopped);
  });

  it('keeps the output when Stop arrives while a pause is being inspected', async () => {
    const owner = sender(81);
    const started = (await handlers.get('debugger:go:start')?.(
      { sender: owner },
      {
        tabId: 'go-tab',
        fileName: 'main.go',
        source: 'package main\nfunc main() {\n\n\tslowInspect()\n}\n',
        breakpoints: [4],
        watches: [],
      }
    )) as { sessionId: string };
    const stepping = handlers.get('debugger:go:command')?.(
      { sender: owner },
      started.sessionId,
      'step-over'
    );
    // Long enough for the inspection to start; an earlier Stop gives the same result.
    await new Promise(resolve => setTimeout(resolve, 400));
    const stopped = { kind: 'stopped', sessionId: started.sessionId };
    await expect(
      handlers.get('debugger:go:stop')?.({ sender: owner }, started.sessionId)
    ).resolves.toEqual({ ...stopped, output: 'step 1' });
    await expect(stepping).resolves.toEqual(stopped);
  });

  it('reports a start stopped while its first watch is evaluated as stopped', async () => {
    const owner = sender(91);
    const sessionId = '6f3f0c1e-5f0b-4c39-9a53-0c1f6c1d2e91';
    const starting = handlers.get('debugger:go:start')?.(
      { sender: owner },
      {
        sessionId,
        tabId: 'go-tab',
        fileName: 'main.go',
        source: 'package main\nfunc main() {\n\n\tprintln(1)\n}\n',
        breakpoints: [4],
        watches: ['slowWatch'],
      }
    );
    // Long enough for the watch to start; an earlier Stop gives the same result.
    await new Promise(resolve => setTimeout(resolve, 600));
    await expect(
      handlers.get('debugger:go:stop')?.({ sender: owner }, sessionId)
    ).resolves.toMatchObject({ kind: 'stopped', sessionId });
    await expect(starting).resolves.toMatchObject({ kind: 'stopped', sessionId });
  });

  it('gives a program that reads input an end of file, and delivers its end during a sync', async () => {
    const owner = sender(71);
    const started = (await handlers.get('debugger:go:start')?.(
      { sender: owner },
      {
        tabId: 'go-tab',
        fileName: 'main.go',
        source: 'package main\nfunc main() {\n\tio.ReadAll(os.Stdin)\n}\n',
        breakpoints: [3],
        watches: [],
      }
    )) as { sessionId: string };
    let ended = false;
    const running = Promise.resolve(
      handlers.get('debugger:go:command')?.({ sender: owner }, started.sessionId, 'continue')
    ).finally(() => {
      ended = true;
    });
    while (!ended) {
      const reply = await handlers.get('debugger:go:sync-breakpoints')?.(
        { sender: owner },
        started.sessionId,
        [3]
      );
      if (!ended) expect(reply).toEqual({ kind: 'synced', sessionId: started.sessionId });
      await new Promise(resolve => setImmediate(resolve));
    }
    await expect(running).resolves.toMatchObject({ kind: 'finished' });
  });

  it('pauses at entry with no breakpoints and rejects commands from a different owner', async () => {
    const owner = sender(41);
    const start = handlers.get('debugger:go:start');
    const command = handlers.get('debugger:go:command');
    const entryStarted = await start?.(
      { sender: owner },
      { tabId: 'go-tab', fileName: 'main.go', source: 'package main\nfunc main() {\n\tprintln(1)\n}\n', breakpoints: [] }
    );
    expect(entryStarted).toMatchObject({
      kind: 'paused',
      frame: { tabId: 'go-tab', line: 2, reason: 'step' },
    });
    if (entryStarted && typeof entryStarted === 'object' && 'sessionId' in entryStarted) {
      await handlers.get('debugger:go:stop')?.({ sender: owner }, entryStarted.sessionId);
    }

    const started = await start?.(
      { sender: owner },
      {
        tabId: 'go-tab',
        fileName: 'main.go',
        source: 'package main\nfunc main() {\n\tprintln(2)\n}\n',
        breakpoints: [3],
        watches: [],
      }
    );
    if (!started || typeof started !== 'object' || !('sessionId' in started)) {
      throw new Error('Expected a started Go debugger session');
    }
    await expect(command?.({ sender: sender(42) }, started.sessionId, 'continue')).resolves.toEqual({
      kind: 'error',
      reason: 'session-not-found',
    });
  });
});
