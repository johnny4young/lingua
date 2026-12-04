import { beforeEach, describe, expect, it, vi } from 'vitest';
import { asRootId } from '../../src/shared/fs/brandedIds';
import type {
  ProjectTerminalDataEvent,
  ProjectTerminalExitEvent,
  ProjectTerminalStartResult,
} from '../../src/shared/projectTerminal';
import {
  _resetProjectTerminalListenersForTests,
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
  projectTerminalStream.clear();
  useProjectTerminalStore.setState({
    rootId: null,
    projectName: null,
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

    expect(useProjectTerminalStore.getState()).toMatchObject({
      status: 'running',
      sessionId: 'early-session',
      shellName: 'zsh',
    });
    expect(projectTerminalStream.getBufferedCharCount()).toBe(7);
    expect(projectTerminalStream.readSnapshot()).toBe('ready\r\n');
    // Early output counts against the PTY's flow control like any other chunk.
    expect(bridge.ack).toHaveBeenCalledWith('early-session', 7);
  });

  it('streams steady-state PTY output without notifying Zustand subscribers', async () => {
    await useProjectTerminalStore.getState().start(bindingA, 100, 30);
    const storeListener = vi.fn();
    const streamListener = vi.fn();
    const unsubStore = useProjectTerminalStore.subscribe(storeListener);
    const unsubStream = projectTerminalStream.subscribe(streamListener);

    for (let i = 0; i < 100; i += 1) {
      dataListener?.({ sessionId: 'session-a', data: `line-${i}\r\n` });
    }

    expect(storeListener).not.toHaveBeenCalled();
    expect(streamListener).toHaveBeenCalledTimes(100);
    expect(projectTerminalStream.readSnapshot()).toContain('line-99\r\n');

    unsubStore();
    unsubStream();
  });

  it('bounds retained output by chars and chunk count while preserving the newest content', async () => {
    await useProjectTerminalStore.getState().start(bindingA, 100, 30);
    const large = 'a'.repeat(MAX_TERMINAL_BUFFER_CHARS);
    dataListener?.({ sessionId: 'session-a', data: `discard-${large}` });
    dataListener?.({ sessionId: 'session-a', data: 'newest' });

    expect(projectTerminalStream.getBufferedCharCount()).toBeLessThanOrEqual(
      MAX_TERMINAL_BUFFER_CHARS
    );
    expect(projectTerminalStream.readSnapshot()).toBe('newest');

    projectTerminalStream.clear();
    for (let i = 0; i < MAX_TERMINAL_BUFFER_CHUNKS + 600; i += 1) {
      dataListener?.({ sessionId: 'session-a', data: `${i}\n` });
    }
    expect(projectTerminalStream.getBufferedChunkCount()).toBe(MAX_TERMINAL_BUFFER_CHUNKS);
    expect(projectTerminalStream.readSnapshot()).toContain(
      `${MAX_TERMINAL_BUFFER_CHUNKS + 599}\n`
    );
    expect(projectTerminalStream.readSnapshot().startsWith('600\n')).toBe(true);
  });

  it('acknowledges output at once while no terminal is mounted, so main never stays paused', async () => {
    await useProjectTerminalStore.getState().start(bindingA, 100, 30);
    dataListener?.({ sessionId: 'session-a', data: 'unseen\r\n' });
    expect(bridge.ack).toHaveBeenCalledWith('session-a', 'unseen\r\n'.length);

    const unsubscribe = projectTerminalStream.subscribe(() => undefined);
    dataListener?.({ sessionId: 'session-a', data: 'shown\r\n' });
    expect(bridge.ack).toHaveBeenCalledTimes(1);
    unsubscribe();
  });

  it('notifies stream clear listeners when clearBuffer runs', async () => {
    await useProjectTerminalStore.getState().start(bindingA, 100, 30);
    const onClear = vi.fn();
    const unsubscribe = projectTerminalStream.subscribe(() => undefined, onClear);

    dataListener?.({ sessionId: 'session-a', data: 'output\r\n' });
    useProjectTerminalStore.getState().clearBuffer();

    expect(onClear).toHaveBeenCalledTimes(1);
    expect(projectTerminalStream.readSnapshot()).toBe('');
    expect(projectTerminalStream.getBufferedCharCount()).toBe(0);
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
