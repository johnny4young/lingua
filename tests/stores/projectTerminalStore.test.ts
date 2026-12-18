import { beforeEach, describe, expect, it, vi } from 'vitest';
import { asRootId } from '../../src/shared/fs/brandedIds';
import type {
  ProjectTerminalDataEvent,
  ProjectTerminalExitEvent,
  ProjectTerminalStartResult,
} from '../../src/shared/projectTerminal';
import {
  MAX_PROJECT_TERMINAL_SESSIONS,
  _resetProjectTerminalListenersForTests,
  selectProjectTerminalSummary,
  useProjectTerminalStore,
} from '../../src/renderer/stores/projectTerminalStore';
import {
  MAX_TERMINAL_BUFFER_CHARS,
  MAX_TERMINAL_BUFFER_CHUNKS,
  projectTerminalStream,
} from '../../src/renderer/stores/projectTerminalStream';
import { useNativeExecutionGateStore } from '../../src/renderer/stores/nativeExecutionGateStore';
import { useSettingsStore } from '../../src/renderer/stores/settingsStore';

const bindingA = { rootId: asRootId('root-a'), projectName: 'Alpha' };
const bindingB = { rootId: asRootId('root-b'), projectName: 'Beta' };
let dataListener: ((event: ProjectTerminalDataEvent) => void) | undefined;
let exitListener: ((event: ProjectTerminalExitEvent) => void) | undefined;
let bridge: NonNullable<LinguaAPI['projectTerminal']>;

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => {
    resolve = done;
  });
  return { promise, resolve };
}

function installBridge(
  overrides: Partial<NonNullable<LinguaAPI['projectTerminal']>> = {}
): void {
  bridge = {
    start: vi.fn().mockResolvedValue({
      ok: true,
      sessionId: 'session-a',
      shellName: 'zsh',
    }),
    write: vi.fn().mockResolvedValue({ written: true }),
    resize: vi.fn().mockResolvedValue({ resized: true }),
    stop: vi.fn().mockResolvedValue({ stopped: true }),
    ack: vi.fn(),
    onData: vi.fn(listener => {
      dataListener = listener;
      return () => {
        if (dataListener === listener) dataListener = undefined;
      };
    }),
    onExit: vi.fn(listener => {
      exitListener = listener;
      return () => {
        if (exitListener === listener) exitListener = undefined;
      };
    }),
    ...overrides,
  };
  window.lingua = {
    ...(window.lingua ?? ({ platform: 'darwin' } as LinguaAPI)),
    projectTerminal: bridge,
  } as LinguaAPI;
}

function resetStore(): void {
  projectTerminalStream.clearAll();
  useProjectTerminalStore.setState({
    rootId: null,
    projectName: null,
    sessions: [],
    activeSessionId: null,
    status: 'idle',
    sessionId: null,
    shellName: null,
    exit: null,
    error: null,
  });
}

beforeEach(() => {
  dataListener = undefined;
  exitListener = undefined;
  _resetProjectTerminalListenersForTests();
  installBridge();
  resetStore();
  useSettingsStore.setState({ nativeExecutionAcknowledged: true });
  useNativeExecutionGateStore.setState({ pendingLanguage: null, pendingResume: null });
});

describe('projectTerminalStore', () => {
  it('gates the first start behind the native execution acknowledgement', async () => {
    useSettingsStore.setState({ nativeExecutionAcknowledged: false });

    await useProjectTerminalStore.getState().start(bindingA, 100, 30);
    expect(bridge.start).not.toHaveBeenCalled();
    expect(useNativeExecutionGateStore.getState().pendingLanguage).toBe('project-terminal');

    useSettingsStore.setState({ nativeExecutionAcknowledged: true });
    useNativeExecutionGateStore.getState().confirm();
    await vi.waitFor(() => expect(bridge.start).toHaveBeenCalledWith(bindingA.rootId, 100, 30));
    await vi.waitFor(() => expect(useProjectTerminalStore.getState().status).toBe('running'));
  });

  it('preserves PTY output that arrives before start IPC resolves', async () => {
    const pending = deferred<ProjectTerminalStartResult>();
    installBridge({ start: vi.fn().mockReturnValue(pending.promise) });

    const start = useProjectTerminalStore.getState().start(bindingA, 100, 30);
    expect(useProjectTerminalStore.getState().status).toBe('starting');
    dataListener?.({ sessionId: 'early-session', data: 'ready\r\n' });
    pending.resolve({ ok: true, sessionId: 'early-session', shellName: 'zsh' });
    await start;

    const tabId = useProjectTerminalStore.getState().activeSessionId!;
    expect(useProjectTerminalStore.getState()).toMatchObject({
      status: 'running',
      sessionId: 'early-session',
      shellName: 'zsh',
    });
    expect(projectTerminalStream.getBufferedCharCount(tabId)).toBe(7);
    expect(projectTerminalStream.readSnapshot(tabId)).toBe('ready\r\n');
    // Early output counts against the PTY's flow control like any other chunk.
    expect(bridge.ack).toHaveBeenCalledWith('early-session', 7);
  });

  it('streams steady-state PTY output without notifying Zustand subscribers', async () => {
    await useProjectTerminalStore.getState().start(bindingA, 100, 30);
    const tabId = useProjectTerminalStore.getState().activeSessionId!;
    const storeListener = vi.fn();
    const streamListener = vi.fn();
    const unsubStore = useProjectTerminalStore.subscribe(storeListener);
    const unsubStream = projectTerminalStream.subscribe(streamListener, undefined, tabId);

    for (let i = 0; i < 100; i += 1) {
      dataListener?.({ sessionId: 'session-a', data: `line-${i}\r\n` });
    }

    expect(storeListener).not.toHaveBeenCalled();
    expect(streamListener).toHaveBeenCalledTimes(100);
    expect(projectTerminalStream.readSnapshot(tabId)).toContain('line-99\r\n');

    unsubStore();
    unsubStream();
  });

  it('bounds retained output by chars and chunk count while preserving the newest content', async () => {
    await useProjectTerminalStore.getState().start(bindingA, 100, 30);
    const tabId = useProjectTerminalStore.getState().activeSessionId!;
    const large = 'a'.repeat(MAX_TERMINAL_BUFFER_CHARS);
    dataListener?.({ sessionId: 'session-a', data: `discard-${large}` });
    dataListener?.({ sessionId: 'session-a', data: 'newest' });

    expect(projectTerminalStream.getBufferedCharCount(tabId)).toBeLessThanOrEqual(
      MAX_TERMINAL_BUFFER_CHARS
    );
    expect(projectTerminalStream.readSnapshot(tabId)).toBe('newest');

    projectTerminalStream.clear(tabId);
    for (let i = 0; i < MAX_TERMINAL_BUFFER_CHUNKS + 600; i += 1) {
      dataListener?.({ sessionId: 'session-a', data: `${i}\n` });
    }
    expect(projectTerminalStream.getBufferedChunkCount(tabId)).toBe(MAX_TERMINAL_BUFFER_CHUNKS);
    expect(projectTerminalStream.readSnapshot(tabId)).toContain(
      `${MAX_TERMINAL_BUFFER_CHUNKS + 599}\n`
    );
    expect(projectTerminalStream.readSnapshot(tabId).startsWith('600\n')).toBe(true);
  });

  it('acknowledges output at once while no terminal is mounted, so main never stays paused', async () => {
    await useProjectTerminalStore.getState().start(bindingA, 100, 30);
    const tabId = useProjectTerminalStore.getState().activeSessionId!;
    dataListener?.({ sessionId: 'session-a', data: 'unseen\r\n' });
    expect(bridge.ack).toHaveBeenCalledWith('session-a', 'unseen\r\n'.length);

    const unsubscribe = projectTerminalStream.subscribe(() => undefined, undefined, tabId);
    dataListener?.({ sessionId: 'session-a', data: 'shown\r\n' });
    expect(bridge.ack).toHaveBeenCalledTimes(1);
    unsubscribe();
  });

  it('notifies stream clear listeners when clearBuffer runs', async () => {
    await useProjectTerminalStore.getState().start(bindingA, 100, 30);
    const tabId = useProjectTerminalStore.getState().activeSessionId!;
    const onClear = vi.fn();
    const unsubscribe = projectTerminalStream.subscribe(() => undefined, onClear, tabId);

    dataListener?.({ sessionId: 'session-a', data: 'output\r\n' });
    useProjectTerminalStore.getState().clearBuffer();

    expect(onClear).toHaveBeenCalledTimes(1);
    expect(projectTerminalStream.readSnapshot(tabId)).toBe('');
    expect(projectTerminalStream.getBufferedCharCount(tabId)).toBe(0);
    unsubscribe();
  });

  it('drops a stale start response and stops its native session after a project switch', async () => {
    const pending = deferred<ProjectTerminalStartResult>();
    installBridge({ start: vi.fn().mockReturnValue(pending.promise) });
    const start = useProjectTerminalStore.getState().start(bindingA, 100, 30);

    useProjectTerminalStore.getState().reset(bindingB);
    pending.resolve({ ok: true, sessionId: 'stale-session', shellName: 'bash' });
    await start;

    expect(bridge.stop).toHaveBeenCalledWith('stale-session');
    expect(useProjectTerminalStore.getState()).toMatchObject({
      rootId: bindingB.rootId,
      projectName: 'Beta',
      status: 'idle',
      sessionId: null,
    });
  });

  it('forwards input, resize, and flow-control acks only while active, then records root revocation', async () => {
    await useProjectTerminalStore.getState().start(bindingA, 100, 30);
    useProjectTerminalStore.getState().write('pwd\r');
    useProjectTerminalStore.getState().resize(120, 40);
    useProjectTerminalStore.getState().ack(128);
    useProjectTerminalStore.getState().ack(0);
    useProjectTerminalStore.getState().ack(-4);
    expect(bridge.write).toHaveBeenCalledWith('session-a', 'pwd\r');
    expect(bridge.resize).toHaveBeenCalledWith('session-a', 120, 40);
    expect(bridge.ack).toHaveBeenCalledTimes(1);
    expect(bridge.ack).toHaveBeenCalledWith('session-a', 128);

    // The PTY already has a size; repeating it, or the spawn size, sends nothing.
    useProjectTerminalStore.getState().resize(120, 40);
    expect(bridge.resize).toHaveBeenCalledTimes(1);

    exitListener?.({
      sessionId: 'session-a',
      exitCode: null,
      signal: null,
      reason: 'root-revoked',
    });
    expect(useProjectTerminalStore.getState()).toMatchObject({
      status: 'exited',
      sessionId: null,
      exit: { reason: 'root-revoked' },
    });
    useProjectTerminalStore.getState().write('ignored');
    useProjectTerminalStore.getState().ack(64);
    expect(bridge.write).toHaveBeenCalledTimes(1);
    expect(bridge.ack).toHaveBeenCalledTimes(1);
  });

  it('manages up to 4 concurrent sessions with isolated streams, per-tab actions, and full reset cleanup', async () => {
    let seq = 0;
    installBridge({
      start: vi.fn(async () => ({
        ok: true as const,
        sessionId: `native-${++seq}`,
        shellName: 'zsh',
      })),
    });

    const store = useProjectTerminalStore.getState();
    for (let i = 0; i < MAX_PROJECT_TERMINAL_SESSIONS + 1; i += 1) {
      await store.createSession(bindingA, 100, 30);
    }

    const state = useProjectTerminalStore.getState();
    expect(state.sessions).toHaveLength(MAX_PROJECT_TERMINAL_SESSIONS);
    expect(bridge.start).toHaveBeenCalledTimes(MAX_PROJECT_TERMINAL_SESSIONS);
    expect(selectProjectTerminalSummary(state, bindingA.rootId)).toEqual({
      runningCount: 4,
      mountedCount: 4,
      primaryShell: 'zsh',
    });

    // Output routes exclusively to each tab's own stream with zero Zustand updates.
    const [tab1, tab2] = state.sessions;
    const storeListener = vi.fn();
    const unsubStore = useProjectTerminalStore.subscribe(storeListener);
    dataListener?.({ sessionId: tab1!.sessionId!, data: 'from-one\r\n' });
    dataListener?.({ sessionId: tab2!.sessionId!, data: 'from-two\r\n' });
    expect(storeListener).not.toHaveBeenCalled();
    expect(projectTerminalStream.readSnapshot(tab1!.id)).toBe('from-one\r\n');
    expect(projectTerminalStream.readSnapshot(tab2!.id)).toBe('from-two\r\n');
    unsubStore();

    // Closing the active tab stops only its PTY and selects a neighbor.
    useProjectTerminalStore.getState().selectSession(tab2!.id);
    await useProjectTerminalStore.getState().closeSession(tab2!.id);
    expect(bridge.stop).toHaveBeenCalledWith(tab2!.sessionId);
    expect(useProjectTerminalStore.getState().sessions).toHaveLength(3);
    expect(projectTerminalStream.readSnapshot(tab2!.id)).toBe('');

    // Resetting for another project stops every remaining running PTY.
    useProjectTerminalStore.getState().reset(bindingB);
    expect(bridge.stop).toHaveBeenCalledTimes(4);
    expect(useProjectTerminalStore.getState().sessions).toHaveLength(0);
    expect(useProjectTerminalStore.getState().status).toBe('idle');
  });

  it('isolates early output when two sessions start concurrently before IPC resolves', async () => {
    const first = deferred<ProjectTerminalStartResult>();
    const second = deferred<ProjectTerminalStartResult>();
    const startMock = vi
      .fn()
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    installBridge({ start: startMock });

    const p1 = useProjectTerminalStore.getState().createSession(bindingA, 100, 30);
    const p2 = useProjectTerminalStore.getState().createSession(bindingA, 100, 30);
    const [tab1, tab2] = useProjectTerminalStore.getState().sessions;

    dataListener?.({ sessionId: 'early-2', data: 'second-ready\r\n' });
    dataListener?.({ sessionId: 'early-1', data: 'first-ready\r\n' });

    second.resolve({ ok: true, sessionId: 'early-2', shellName: 'zsh' });
    first.resolve({ ok: true, sessionId: 'early-1', shellName: 'bash' });
    await Promise.all([p1, p2]);

    expect(projectTerminalStream.readSnapshot(tab1!.id)).toBe('first-ready\r\n');
    expect(projectTerminalStream.readSnapshot(tab2!.id)).toBe('second-ready\r\n');
  });

  it('ignores trailing data and exit from a retired PTY while restartSession awaits stop', async () => {
    const stopDeferred = deferred<{ stopped: boolean }>();
    const startMock = vi
      .fn()
      .mockResolvedValueOnce({ ok: true as const, sessionId: 'old-pty', shellName: 'zsh' })
      .mockResolvedValueOnce({ ok: true as const, sessionId: 'new-pty', shellName: 'zsh' });
    installBridge({
      start: startMock,
      stop: vi.fn().mockReturnValue(stopDeferred.promise),
    });

    await useProjectTerminalStore.getState().start(bindingA, 100, 30);
    const tabId = useProjectTerminalStore.getState().activeSessionId!;

    const restarting = useProjectTerminalStore.getState().restartSession(tabId, bindingA, 100, 30);
    // Deliver trailing data and exit from the dying PTY while stop() is still in flight.
    dataListener?.({ sessionId: 'old-pty', data: 'stale-tail\r\n' });
    exitListener?.({ sessionId: 'old-pty', exitCode: null, signal: null, reason: 'stopped' });
    stopDeferred.resolve({ stopped: true });
    await restarting;

    const state = useProjectTerminalStore.getState();
    expect(state.status).toBe('running');
    expect(state.sessionId).toBe('new-pty');
    expect(projectTerminalStream.readSnapshot(tabId)).toBe('');
  });

  it('prevents a closed starting tab from contaminating another starting tab and preserves early output order', async () => {
    const first = deferred<ProjectTerminalStartResult>();
    const second = deferred<ProjectTerminalStartResult>();
    installBridge({
      start: vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise),
    });

    const p1 = useProjectTerminalStore.getState().createSession(bindingA, 100, 30);
    const p2 = useProjectTerminalStore.getState().createSession(bindingA, 100, 30);
    const [tab1, tab2] = useProjectTerminalStore.getState().sessions;

    // Close tab 1 while both are starting; tab 2 emits chunk A before and chunk B after tab 1 resolves.
    await useProjectTerminalStore.getState().closeSession(tab1!.id);
    dataListener?.({ sessionId: 'pty-1', data: 'from-closed-tab\r\n' });
    exitListener?.({ sessionId: 'pty-1', exitCode: 1, signal: null, reason: 'exited' });
    dataListener?.({ sessionId: 'pty-2', data: 'chunk-A|' });
    first.resolve({ ok: true, sessionId: 'pty-1', shellName: 'zsh' });
    await p1;

    dataListener?.({ sessionId: 'pty-2', data: 'chunk-B' });
    second.resolve({ ok: true, sessionId: 'pty-2', shellName: 'zsh' });
    await p2;

    expect(bridge.stop).toHaveBeenCalledWith('pty-1');
    expect(useProjectTerminalStore.getState().sessions).toHaveLength(1);
    expect(useProjectTerminalStore.getState().sessions[0]).toMatchObject({
      id: tab2!.id,
      status: 'running',
      sessionId: 'pty-2',
    });
    expect(projectTerminalStream.readSnapshot(tab2!.id)).toBe('chunk-A|chunk-B');
  });

  it('awaits a pending close stop before spawning a replacement session at the 4-tab cap', async () => {
    let seq = 0;
    const stopGate = deferred<{ stopped: boolean }>();
    const events: string[] = [];
    installBridge({
      start: vi.fn(async () => {
        events.push(`start-${seq + 1}`);
        return { ok: true as const, sessionId: `pty-${++seq}`, shellName: 'zsh' };
      }),
      stop: vi.fn(async () => {
        events.push('stop-begin');
        await stopGate.promise;
        events.push('stop-done');
        return { stopped: true };
      }),
    });

    for (let i = 0; i < MAX_PROJECT_TERMINAL_SESSIONS; i += 1) {
      await useProjectTerminalStore.getState().createSession(bindingA, 100, 30);
    }
    const closingId = useProjectTerminalStore.getState().sessions[3]!.id;
    const closePromise = useProjectTerminalStore.getState().closeSession(closingId);
    const createPromise = useProjectTerminalStore.getState().createSession(bindingA, 100, 30);

    await Promise.resolve();
    expect(events).not.toContain('start-5');
    stopGate.resolve({ stopped: true });
    await Promise.all([closePromise, createPromise]);

    expect(events.indexOf('stop-done')).toBeLessThan(events.indexOf('start-5'));
  });

  it('surfaces honest unavailability when no desktop bridge exists', async () => {
    window.lingua = { ...(window.lingua as LinguaAPI), projectTerminal: undefined };
    resetStore();
    await useProjectTerminalStore.getState().start(bindingA, 100, 30);
    expect(useProjectTerminalStore.getState()).toMatchObject({
      rootId: bindingA.rootId,
      status: 'unavailable',
    });
  });
});
