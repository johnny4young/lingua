import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GoDebuggerBridge, GoDebuggerResponse } from '../../src/shared/goDebugger';
import { dispatchGoDebuggerCommand } from '../../src/renderer/runtime/goDebuggerBridge';
import { executeTabManually } from '../../src/renderer/runtime/executeTabManually';
import { beginManualRun } from '../../src/renderer/runtime/manualRunSession';
import { useConsoleStore } from '../../src/renderer/stores/consoleStore';
import { useDebuggerStore } from '../../src/renderer/stores/debuggerStore';
import { useResultStore } from '../../src/renderer/stores/resultStore';
import type { FileTab } from '../../src/renderer/types/editor';

const tab: FileTab = {
  id: 'go-tab',
  name: 'main.go',
  language: 'go',
  content: 'package main\n',
  isDirty: false,
  workflowMode: 'debug',
};
const originalLingua = window.lingua;
let answerStop: (output: string) => void;

const consoleText = () =>
  useConsoleStore.getState().entries.map(entry => JSON.stringify(entry.content));
const shows = (text: string) => consoleText().some(content => content.includes(text));

/** Wrapped in an object, so that awaiting this does not wait for the run. */
async function stopWhileRunning(): Promise<{ run: Promise<unknown> }> {
  const session = beginManualRun(tab, true)!;
  const run = executeTabManually(tab, { session, debug: true });
  await vi.waitFor(() => expect(useDebuggerStore.getState().pausedFrame).not.toBeNull());
  await vi.waitFor(() => expect(shows('before pause')).toBe(true));
  dispatchGoDebuggerCommand('continue');
  session.cancel();
  return { run };
}

beforeEach(() => {
  useConsoleStore.getState().clear();
  useDebuggerStore.setState({ session: null, pausedFrame: null });
  const bridge: GoDebuggerBridge = {
    start: vi.fn(async () => ({
      kind: 'paused' as const,
      sessionId: 'go-session',
      output: 'before pause',
      frame: {
        tabId: tab.id,
        line: 1,
        reason: 'user-breakpoint' as const,
        locals: {},
        callStack: [],
        watchResults: {},
      },
    })),
    command: vi.fn(() => new Promise<never>(() => undefined)),
    syncBreakpoints: vi.fn(async sessionId => ({ kind: 'synced' as const, sessionId })),
    syncWatches: vi.fn(async sessionId => ({ kind: 'synced' as const, sessionId })),
    stop: vi.fn(
      (sessionId: string) =>
        new Promise<GoDebuggerResponse>(resolve => {
          answerStop = output => resolve({ kind: 'stopped', sessionId, output });
        })
    ),
  };
  window.lingua = { ...originalLingua, platform: 'darwin', goDebugger: bridge } as typeof window.lingua;
});

afterEach(() => {
  useResultStore.getState().manualRunSession?.cancel();
  window.lingua = originalLingua;
});

describe('output of a stopped debugger run', () => {
  it('reaches the console after Stop', async () => {
    const { run } = await stopWhileRunning();
    answerStop('tick 1');
    await run;
    expect(shows('before pause')).toBe(true);
    expect(shows('tick 1')).toBe(true);
  });

  it('stays out of a newer run', async () => {
    const { run } = await stopWhileRunning();
    beginManualRun({ ...tab, id: 'other-tab', language: 'javascript' });
    answerStop('tick 1');
    await run;
    expect(shows('tick 1')).toBe(false);
  });

  it('stays out of a console cleared after Stop', async () => {
    const { run } = await stopWhileRunning();
    useConsoleStore.getState().clear();
    answerStop('tick 1');
    await run;
    expect(shows('tick 1')).toBe(false);
  });
});
