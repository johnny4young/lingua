import { act, cleanup, render, screen } from '@testing-library/react';
import { Profiler } from 'react';
import userEvent from '@testing-library/user-event';
import i18next from 'i18next';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProjectTerminalExitEvent } from '../../../src/shared/projectTerminal';
import { asRootId } from '../../../src/shared/fs/brandedIds';
import { ProjectTerminalPanel } from '../../../src/renderer/components/ProjectTerminal/ProjectTerminalPanel';
import {
  _resetProjectTerminalListenersForTests,
  useProjectTerminalStore,
} from '../../../src/renderer/stores/projectTerminalStore';
import { projectTerminalStream } from '../../../src/renderer/stores/projectTerminalStream';
import { useSettingsStore } from '../../../src/renderer/stores/settingsStore';

const xterm = vi.hoisted(() => ({
  instances: [] as Array<{
    cols: number;
    rows: number;
    buffer: { active: { type: 'normal' | 'alternate' } };
    options: Record<string, unknown>;
    write: ReturnType<typeof vi.fn>;
    clear: ReturnType<typeof vi.fn>;
    focus: ReturnType<typeof vi.fn>;
    dispose: ReturnType<typeof vi.fn>;
    keyHandler: ((event: KeyboardEvent) => boolean) | null;
  }>,
  fitCalls: 0,
  nextFitSize: null as { cols: number; rows: number } | null,
  measured: true,
  webglFail: false,
  webglContextLoss: null as (() => void) | null,
  webglClearTextureAtlas: vi.fn(),
  searchFindNext: vi.fn(() => true),
  searchFindPrevious: vi.fn(() => true),
  searchClearDecorations: vi.fn(),
  searchClearActiveDecoration: vi.fn(),
  searchResultsHandler: null as ((event: { resultIndex: number; resultCount: number }) => void) | null,
}));

vi.mock('@xterm/xterm', () => ({
  Terminal: class {
    cols = 100;
    rows = 30;
    buffer = { active: { type: 'normal' as 'normal' | 'alternate' } };
    write = vi.fn((_data: string, callback?: () => void) => {
      callback?.();
    });
    clear = vi.fn();
    focus = vi.fn();
    open = vi.fn();
    loadAddon = vi.fn();
    unicode = { activeVersion: '6' };
    options: Record<string, unknown> = {};
    dispose = vi.fn();
    onData = vi.fn(() => ({ dispose: vi.fn() }));
    keyHandler: ((event: KeyboardEvent) => boolean) | null = null;
    attachCustomKeyEventHandler = vi.fn((handler: (event: KeyboardEvent) => boolean) => {
      this.keyHandler = handler;
    });

    constructor(initialOptions?: Record<string, unknown>) {
      this.options = { ...(initialOptions ?? {}) };
      xterm.instances.push(this);
    }
  },
}));

vi.mock('@xterm/addon-fit', () => ({
  FitAddon: class {
    fit = vi.fn(() => {
      xterm.fitCalls += 1;
      const terminal = xterm.instances.at(-1);
      if (terminal && xterm.nextFitSize) {
        terminal.cols = xterm.nextFitSize.cols;
        terminal.rows = xterm.nextFitSize.rows;
      }
    });
    proposeDimensions = vi.fn(() => (xterm.measured ? { cols: 100, rows: 30 } : undefined));
    dispose = vi.fn();
  },
}));

vi.mock('@xterm/addon-webgl', () => ({
  WebglAddon: class {
    constructor() {
      if (xterm.webglFail) throw new Error('WebGL2 unavailable');
    }
    onContextLoss = vi.fn((handler: () => void) => {
      xterm.webglContextLoss = handler;
      return { dispose: vi.fn() };
    });
    clearTextureAtlas = xterm.webglClearTextureAtlas;
    dispose = vi.fn();
  },
}));

vi.mock('@xterm/addon-search', () => ({
  SearchAddon: class {
    onDidChangeResults = vi.fn(
      (handler: (event: { resultIndex: number; resultCount: number }) => void) => {
        xterm.searchResultsHandler = handler;
        return { dispose: vi.fn() };
      }
    );
    findNext = xterm.searchFindNext;
    findPrevious = xterm.searchFindPrevious;
    clearDecorations = xterm.searchClearDecorations;
    clearActiveDecoration = xterm.searchClearActiveDecoration;
    dispose = vi.fn();
  },
}));

const resizeObservers: Array<{ callback: ResizeObserverCallback; node: Element | null }> = [];

class ResizeObserverStub {
  entry: { callback: ResizeObserverCallback; node: Element | null };

  constructor(callback: ResizeObserverCallback) {
    this.entry = { callback, node: null };
    resizeObservers.push(this.entry);
  }

  observe(node: Element) {
    this.entry.node = node;
  }

  disconnect() {
    this.entry.node = null;
  }
}

function setElementSize(element: HTMLElement, width: number, height: number): void {
  Object.defineProperty(element, 'clientWidth', { configurable: true, value: width });
  Object.defineProperty(element, 'clientHeight', { configurable: true, value: height });
}

function createManualAnimationFrames() {
  let nextId = 1;
  const callbacks = new Map<number, FrameRequestCallback>();
  const requestSpy = vi
    .spyOn(window, 'requestAnimationFrame')
    .mockImplementation(callback => {
      const id = nextId++;
      callbacks.set(id, callback);
      return id;
    });
  const cancelSpy = vi
    .spyOn(window, 'cancelAnimationFrame')
    .mockImplementation(id => {
      callbacks.delete(id);
    });
  const flush = () => {
    const entries = [...callbacks.entries()];
    callbacks.clear();
    for (const [, callback] of entries) callback(0);
  };
  const restore = () => {
    requestSpy.mockRestore();
    cancelSpy.mockRestore();
  };
  return { flush, restore, pendingCount: () => callbacks.size };
}

const binding = { rootId: asRootId('root-a'), projectName: 'Alpha' };
let dataListener: ((event: { sessionId: string; data: string }) => void) | undefined;
let exitListener: ((event: ProjectTerminalExitEvent) => void) | undefined;
let start: ReturnType<typeof vi.fn>;
let resize: ReturnType<typeof vi.fn>;
let ack: ReturnType<typeof vi.fn>;

function resetStore() {
  projectTerminalStream.clearAll();
  useProjectTerminalStore.setState({
    rootId: binding.rootId,
    projectName: binding.projectName,
    sessions: [],
    activeSessionId: null,
    status: 'idle',
    sessionId: null,
    shellName: null,
    exit: null,
    error: null,
  });
}

beforeEach(async () => {
  xterm.instances.length = 0;
  xterm.fitCalls = 0;
  xterm.nextFitSize = null;
  xterm.measured = true;
  xterm.webglFail = false;
  xterm.webglContextLoss = null;
  xterm.webglClearTextureAtlas.mockReset();
  xterm.searchFindNext.mockReset().mockReturnValue(true);
  xterm.searchFindPrevious.mockReset().mockReturnValue(true);
  xterm.searchClearDecorations.mockReset();
  xterm.searchClearActiveDecoration.mockReset();
  xterm.searchResultsHandler = null;
  resizeObservers.length = 0;
  _resetProjectTerminalListenersForTests();
  start = vi.fn().mockResolvedValue({ ok: true, sessionId: 'session-a', shellName: 'zsh' });
  resize = vi.fn().mockResolvedValue({ resized: true });
  ack = vi.fn();
  window.lingua = {
    ...(window.lingua ?? ({} as LinguaAPI)),
    platform: 'darwin',
    projectTerminal: {
      start,
      write: vi.fn().mockResolvedValue({ written: true }),
      resize,
      ack,
      stop: vi.fn().mockResolvedValue({ stopped: true }),
      onData: vi.fn(listener => {
        dataListener = listener;
        return () => undefined;
      }),
      onExit: vi.fn(listener => {
        exitListener = listener;
        return () => undefined;
      }),
    },
  } as LinguaAPI;
  globalThis.ResizeObserver = ResizeObserverStub as unknown as typeof ResizeObserver;
  useSettingsStore.setState({
    nativeExecutionAcknowledged: true,
    theme: 'dark',
    editorTheme: 'lingua-ink',
    fontSize: 14,
    fontFamily: "'Recursive', 'JetBrains Mono', ui-monospace, monospace",
  });
  resetStore();
  await i18next.changeLanguage('en');
});

afterEach(() => {
  cleanup();
});

describe('ProjectTerminalPanel', () => {
  it('explains the real-shell boundary before starting the terminal', () => {
    render(<ProjectTerminalPanel binding={binding} />);
    expect(screen.getByText('Terminal for Alpha')).toBeTruthy();
    expect(screen.getByText(/it is not a sandbox/i)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Start terminal' })).toBeTruthy();
  });

  it('leaves focus alone while it only sits beside Tests, and takes it once Terminal is selected', async () => {
    useProjectTerminalStore.setState({ status: 'running', sessionId: 'session-a', shellName: 'zsh' });
    const frame = vi.spyOn(window, 'requestAnimationFrame').mockImplementation(callback => {
      callback(0);
      return 0;
    });
    const { rerender } = render(<ProjectTerminalPanel binding={binding} autoFocus={false} />);
    await screen.findByTestId('project-terminal-xterm');
    const terminal = xterm.instances.at(-1)!;
    expect(terminal.focus).not.toHaveBeenCalled();

    rerender(<ProjectTerminalPanel binding={binding} autoFocus />);
    expect(terminal.focus).toHaveBeenCalledTimes(1);
    frame.mockRestore();
  });

  it('starts the native terminal and coalesces streamed PTY output into one write per frame without React re-renders', async () => {
    const user = userEvent.setup();
    let renderCount = 0;
    render(
      <Profiler id="terminal" onRender={() => (renderCount += 1)}>
        <ProjectTerminalPanel binding={binding} />
      </Profiler>
    );
    await user.click(screen.getByTestId('project-terminal-start'));
    expect(start).toHaveBeenCalledWith(binding.rootId, 100, 30);
    await screen.findByTestId('project-terminal-xterm');

    const frames = createManualAnimationFrames();
    try {
      const rendersBeforeBurst = renderCount;
      act(() => {
        for (let i = 0; i < 20; i += 1) {
          dataListener?.({ sessionId: 'session-a', data: `chunk-${i}\r\n` });
        }
      });

      expect(renderCount).toBe(rendersBeforeBurst);
      expect(xterm.instances.at(-1)?.write).not.toHaveBeenCalled();

      act(() => frames.flush());
      const expectedBatch = Array.from({ length: 20 }, (_, i) => `chunk-${i}\r\n`).join('');
      expect(xterm.instances.at(-1)?.write).toHaveBeenCalledTimes(1);
      expect(xterm.instances.at(-1)?.write).toHaveBeenCalledWith(
        expectedBatch,
        expect.any(Function)
      );
      expect(ack).toHaveBeenCalledWith('session-a', expectedBatch.length);
      expect(renderCount).toBe(rendersBeforeBurst);
      expect(screen.getByText('zsh · active')).toBeTruthy();
    } finally {
      frames.restore();
    }
  });

  it('flushes a large burst without waiting for a frame, so a hidden window cannot pile it up', async () => {
    const user = userEvent.setup();
    render(<ProjectTerminalPanel binding={binding} />);
    await user.click(screen.getByTestId('project-terminal-start'));
    await screen.findByTestId('project-terminal-xterm');

    const frames = createManualAnimationFrames();
    try {
      // Two flushes at the 64 KiB resume point, so a paused PTY always gets ACKed back below it.
      const chunk = 'x'.repeat(16 * 1024);
      act(() => {
        for (let i = 0; i < 8; i += 1) dataListener?.({ sessionId: 'session-a', data: chunk });
      });
      expect(xterm.instances.at(-1)?.write).toHaveBeenCalledTimes(2);
      expect(ack).toHaveBeenCalledWith('session-a', 64 * 1024);
      expect(frames.pendingCount()).toBe(0);
    } finally {
      frames.restore();
    }
  });

  it('drops queued frame output when Clear is pressed and still acknowledges dropped bytes', async () => {
    const user = userEvent.setup();
    render(<ProjectTerminalPanel binding={binding} />);
    await user.click(screen.getByTestId('project-terminal-start'));
    await screen.findByTestId('project-terminal-xterm');

    const frames = createManualAnimationFrames();
    try {
      const payload = 'stale-before-clear\r\n';
      act(() => dataListener?.({ sessionId: 'session-a', data: payload }));
      await user.click(screen.getByTestId('project-terminal-clear'));
      act(() => frames.flush());

      expect(xterm.instances.at(-1)?.clear).toHaveBeenCalledTimes(1);
      expect(xterm.instances.at(-1)?.write).not.toHaveBeenCalled();
      expect(ack).toHaveBeenCalledTimes(1);
      expect(ack).toHaveBeenCalledWith('session-a', payload.length);
    } finally {
      frames.restore();
    }
  });

  it('acknowledges each PTY character once and resends no size across a remount', async () => {
    const user = userEvent.setup();
    const frames = createManualAnimationFrames();
    try {
      const first = render(<ProjectTerminalPanel binding={binding} />);
      await user.click(screen.getByTestId('project-terminal-start'));
      setElementSize(await screen.findByTestId('project-terminal-xterm'), 784, 208);
      act(() => frames.flush());
      act(() => dataListener?.({ sessionId: 'session-a', data: 'one\r\n' }));
      act(() => frames.flush());
      first.unmount();

      act(() => dataListener?.({ sessionId: 'session-a', data: 'two\r\n' }));
      render(<ProjectTerminalPanel binding={binding} />);
      setElementSize(await screen.findByTestId('project-terminal-xterm'), 784, 208);
      act(() => frames.flush());

      expect(xterm.fitCalls).toBe(2);
      expect(xterm.instances.at(-1)?.write).toHaveBeenCalledWith('one\r\ntwo\r\n');
      const acked = ack.mock.calls.reduce((sum, call) => sum + (call[1] as number), 0);
      expect(acked).toBe('one\r\ntwo\r\n'.length);
      expect(resize).not.toHaveBeenCalled();
    } finally {
      frames.restore();
    }
  });

  it('sends no resize to a restarted session that already has the fitted size', async () => {
    const user = userEvent.setup();
    const frames = createManualAnimationFrames();
    try {
      render(<ProjectTerminalPanel binding={binding} />);
      await user.click(screen.getByTestId('project-terminal-start'));
      setElementSize(await screen.findByTestId('project-terminal-xterm'), 784, 208);
      act(() => frames.flush());
      act(() =>
        exitListener?.({ sessionId: 'session-a', exitCode: 0, signal: 0, reason: 'exited' })
      );

      start.mockResolvedValueOnce({ ok: true, sessionId: 'session-b', shellName: 'zsh' });
      await user.click(screen.getByTestId('project-terminal-restart'));
      await screen.findByText('zsh · active');
      const [, cols, rows] = start.mock.calls.at(-1) as [unknown, number, number];
      xterm.nextFitSize = { cols, rows };
      setElementSize(await screen.findByTestId('project-terminal-xterm'), 784, 208);
      act(() => frames.flush());

      expect(xterm.fitCalls).toBe(2);
      expect(resize).not.toHaveBeenCalled();
    } finally {
      frames.restore();
    }
  });

  it('acknowledges output xterm had not parsed when it is disposed', async () => {
    const user = userEvent.setup();
    const frames = createManualAnimationFrames();
    try {
      const view = render(<ProjectTerminalPanel binding={binding} />);
      await user.click(screen.getByTestId('project-terminal-start'));
      await screen.findByTestId('project-terminal-xterm');
      const held: Array<() => void> = [];
      xterm.instances.at(-1)!.write.mockImplementation((_data: string, callback?: () => void) => {
        if (callback) held.push(callback);
      });
      const payload = 'in-flight\r\n';
      act(() => dataListener?.({ sessionId: 'session-a', data: payload }));
      act(() => frames.flush());
      expect(ack).not.toHaveBeenCalled();

      view.unmount();
      expect(ack).toHaveBeenCalledTimes(1);
      expect(ack).toHaveBeenCalledWith('session-a', payload.length);
      for (const callback of held) callback();
      expect(ack).toHaveBeenCalledTimes(1);
    } finally {
      frames.restore();
    }
  });

  it('keeps completed output visible and offers a fresh session after exit', async () => {
    const user = userEvent.setup();
    render(<ProjectTerminalPanel binding={binding} />);
    await user.click(screen.getByTestId('project-terminal-start'));
    await screen.findByTestId('project-terminal-xterm');

    act(() => dataListener?.({ sessionId: 'session-a', data: 'done\r\n' }));
    act(() =>
      exitListener?.({ sessionId: 'session-a', exitCode: 0, signal: 0, reason: 'exited' })
    );

    expect(screen.getByText('Exited · code 0')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'New session' })).toBeTruthy();
    expect(xterm.instances).toHaveLength(1);
    expect(xterm.instances[0]?.dispose).not.toHaveBeenCalled();
    await vi.waitFor(() =>
      expect(xterm.instances[0]?.write).toHaveBeenCalledWith('done\r\n', expect.any(Function))
    );

    // Starting a new session creates a clean terminal instance and receives new output.
    start.mockResolvedValueOnce({ ok: true, sessionId: 'session-b', shellName: 'zsh' });
    await user.click(screen.getByTestId('project-terminal-restart'));
    await screen.findByText('zsh · active');
    expect(xterm.instances).toHaveLength(2);
    expect(xterm.instances[0]?.dispose).toHaveBeenCalledTimes(1);
    act(() => dataListener?.({ sessionId: 'session-b', data: 'fresh\r\n' }));
    await vi.waitFor(() =>
      expect(xterm.instances[1]?.write).toHaveBeenCalledWith('fresh\r\n', expect.any(Function))
    );
  });

  it('estimates initial dimensions from the dock, skips hidden fits, and deduplicates identical resize IPC calls', async () => {
    const user = userEvent.setup();
    const frames = createManualAnimationFrames();
    try {
      const { rerender } = render(<ProjectTerminalPanel binding={binding} />);
      setElementSize(screen.getByTestId('project-terminal-empty'), 800, 240);

      await user.click(screen.getByTestId('project-terminal-start'));
      // 800 - 16 = 784 -> floor(784 / 7.25) = 108 cols; 240 - 32 - 12 = 196 -> floor(196 / 15) = 13 rows.
      expect(start).toHaveBeenCalledWith(binding.rootId, 108, 13);

      const container = await screen.findByTestId('project-terminal-xterm');
      setElementSize(container, 784, 208);
      xterm.nextFitSize = { cols: 108, rows: 13 };
      act(() => frames.flush());

      // Exact match with initial spawned size skips redundant resize IPC.
      expect(xterm.fitCalls).toBe(1);
      expect(resize).not.toHaveBeenCalled();

      // Hidden panels must not fit or send resize events.
      rerender(<ProjectTerminalPanel binding={binding} visible={false} />);
      const observer = resizeObservers.find(entry => entry.node === container)!;
      act(() => {
        observer.callback([], {} as ResizeObserver);
        frames.flush();
      });
      expect(xterm.fitCalls).toBe(1);
      expect(resize).not.toHaveBeenCalled();

      // Becoming visible again with a new fitted size sends exactly one resize,
      // and repeated observer ticks at the same size are deduplicated.
      xterm.nextFitSize = { cols: 120, rows: 18 };
      rerender(<ProjectTerminalPanel binding={binding} visible />);
      act(() => frames.flush());
      expect(resize).toHaveBeenCalledTimes(1);
      expect(resize).toHaveBeenCalledWith('session-a', 120, 18);

      act(() => {
        observer.callback([], {} as ResizeObserver);
        observer.callback([], {} as ResizeObserver);
        frames.flush();
      });
      expect(resize).toHaveBeenCalledTimes(1);
    } finally {
      frames.restore();
    }
  });

  it('sends no resize before xterm has measured its cells', async () => {
    const frames = createManualAnimationFrames();
    try {
      useProjectTerminalStore.setState({ status: 'running', sessionId: 'session-a', shellName: 'zsh' });
      render(<ProjectTerminalPanel binding={binding} />);
      const container = await screen.findByTestId('project-terminal-xterm');
      setElementSize(container, 784, 208);
      xterm.measured = false;
      act(() => frames.flush());
      expect(xterm.fitCalls).toBe(0);
      expect(resize).not.toHaveBeenCalled();

      xterm.measured = true;
      xterm.nextFitSize = { cols: 108, rows: 13 };
      const observer = resizeObservers.find(entry => entry.node === container)!;
      act(() => {
        observer.callback([], {} as ResizeObserver);
        frames.flush();
      });
      expect(resize).toHaveBeenCalledWith('session-a', 108, 13);
    } finally {
      frames.restore();
    }
  });

  it('lets Shift+Escape leave the terminal and preserves Ctrl+P for readline on non-macOS', async () => {
    useProjectTerminalStore.setState({ status: 'running', sessionId: 'session-a', shellName: 'zsh' });
    const { unmount } = render(<ProjectTerminalPanel binding={binding} />);
    await screen.findByTestId('project-terminal-xterm');
    const macHandler = xterm.instances.at(-1)?.keyHandler;
    expect(macHandler).toBeTypeOf('function');

    const shiftEsc = new KeyboardEvent('keydown', { key: 'Escape', shiftKey: true, cancelable: true });
    expect(macHandler!(shiftEsc)).toBe(false);
    expect(document.activeElement).toBe(screen.getByTestId('project-terminal-panel'));

    expect(macHandler!(new KeyboardEvent('keydown', { key: 'p', metaKey: true }))).toBe(false);
    expect(macHandler!(new KeyboardEvent('keydown', { key: 'p', ctrlKey: true }))).toBe(true);
    expect(macHandler!(new KeyboardEvent('keydown', { key: 'f', metaKey: true, shiftKey: true }))).toBe(false);
    expect(screen.queryByTestId('project-terminal-search-bar')).toBeNull();
    unmount();

    window.lingua = { ...window.lingua, platform: 'linux' } as LinguaAPI;
    render(<ProjectTerminalPanel binding={binding} />);
    await screen.findByTestId('project-terminal-xterm');
    const linuxHandler = xterm.instances.at(-1)?.keyHandler;
    expect(linuxHandler!(new KeyboardEvent('keydown', { key: 'p', ctrlKey: true }))).toBe(true);
    expect(linuxHandler!(new KeyboardEvent('keydown', { key: 'P', ctrlKey: true, shiftKey: true }))).toBe(false);
    expect(linuxHandler!(new KeyboardEvent('keydown', { key: 'F', ctrlKey: true, shiftKey: true }))).toBe(false);
    expect(linuxHandler!(new KeyboardEvent('keydown', { key: ',', ctrlKey: true }))).toBe(false);
    expect(linuxHandler!(new KeyboardEvent('keydown', { key: 'a' }))).toBe(true);
  });

  it('opens scrollback search on Cmd/Ctrl+F, navigates matches, handles invalid regex, and restores focus on Escape', async () => {
    const user = userEvent.setup();
    useProjectTerminalStore.setState({ status: 'running', sessionId: 'session-a', shellName: 'zsh' });
    render(<ProjectTerminalPanel binding={binding} />);
    await screen.findByTestId('project-terminal-xterm');

    const macHandler = xterm.instances.at(-1)!.keyHandler!;
    act(() => {
      expect(
        macHandler(new KeyboardEvent('keydown', { key: 'f', metaKey: true, cancelable: true }))
      ).toBe(false);
    });

    const input = await screen.findByTestId('project-terminal-search-input');
    expect(document.activeElement).toBe(input);

    await user.type(input, 'pass');
    expect(xterm.searchFindNext).toHaveBeenLastCalledWith(
      'pass',
      expect.objectContaining({ caseSensitive: false, regex: false, incremental: true })
    );

    act(() => xterm.searchResultsHandler?.({ resultIndex: 0, resultCount: 2 }));
    expect(screen.getByTestId('project-terminal-search-count').textContent).toBe('1 / 2');

    await user.keyboard('{Enter}');
    expect(xterm.searchFindNext).toHaveBeenLastCalledWith(
      'pass',
      expect.not.objectContaining({ incremental: true })
    );
    await user.keyboard('{Shift>}{Enter}{/Shift}');
    expect(xterm.searchFindPrevious).toHaveBeenLastCalledWith(
      'pass',
      expect.objectContaining({ caseSensitive: false, regex: false })
    );

    await user.click(screen.getByTestId('project-terminal-search-case'));
    expect(screen.getByTestId('project-terminal-search-case').getAttribute('aria-pressed')).toBe('true');
    expect(xterm.searchFindNext).toHaveBeenLastCalledWith(
      'pass',
      expect.objectContaining({ caseSensitive: true, regex: false })
    );

    await user.click(screen.getByTestId('project-terminal-search-regex'));
    await user.clear(input);
    await user.type(input, '[[');
    const countNode = screen.getByTestId('project-terminal-search-count');
    expect(countNode.textContent).toBe('Invalid regex');
    expect(input.getAttribute('aria-invalid')).toBe('true');
    expect(input.getAttribute('aria-describedby')).toBe(countNode.id);

    // Overflow formatting respects the highlight cap.
    await user.clear(input);
    await user.type(input, 'a');
    act(() => xterm.searchResultsHandler?.({ resultIndex: -1, resultCount: 1000 }));
    expect(countNode.textContent).toBe('1000+');
    act(() => xterm.searchResultsHandler?.({ resultIndex: 0, resultCount: 1000 }));
    expect(countNode.textContent).toBe('1 / 1000+');

    // Escape closes search even when focus is on a toolbar button inside the search bar.
    const nextButton = screen.getByTestId('project-terminal-search-next');
    nextButton.focus();
    await user.keyboard('{Escape}');
    expect(screen.queryByTestId('project-terminal-search-bar')).toBeNull();
    expect(xterm.searchClearDecorations).toHaveBeenCalled();
    expect(xterm.instances.at(-1)!.focus).toHaveBeenCalled();
  });

  it('opens scrollback search on Ctrl+F on non-macOS, passes through in alternate screen, and works after Shift+Escape', async () => {
    const user = userEvent.setup();
    window.lingua = { ...window.lingua, platform: 'linux' } as LinguaAPI;
    useProjectTerminalStore.setState({ status: 'running', sessionId: 'session-a', shellName: 'zsh' });
    const { rerender } = render(<ProjectTerminalPanel binding={binding} />);
    await screen.findByTestId('project-terminal-xterm');

    const terminal = xterm.instances.at(-1)!;
    const linuxHandler = terminal.keyHandler!;

    // Full-screen alternate-buffer TUIs (vim, less) keep Ctrl+F on non-macOS.
    terminal.buffer.active.type = 'alternate';
    act(() => {
      expect(
        linuxHandler(new KeyboardEvent('keydown', { key: 'f', ctrlKey: true, cancelable: true }))
      ).toBe(true);
    });
    expect(screen.queryByTestId('project-terminal-search-bar')).toBeNull();

    // Normal buffer opens search on Ctrl+F.
    terminal.buffer.active.type = 'normal';
    act(() => {
      expect(
        linuxHandler(new KeyboardEvent('keydown', { key: 'f', ctrlKey: true, cancelable: true }))
      ).toBe(false);
    });
    const input = await screen.findByTestId('project-terminal-search-input');
    expect(screen.getByTestId('project-terminal-search-trigger').getAttribute('aria-expanded')).toBe(
      'true'
    );

    // Hiding and revealing the dock while search is open refocuses the search input.
    rerender(<ProjectTerminalPanel binding={binding} visible={false} />);
    (document.activeElement as HTMLElement | null)?.blur();
    rerender(<ProjectTerminalPanel binding={binding} visible />);
    expect(document.activeElement).toBe(input);

    // Closing search, escaping to panel with Shift+Esc, and pressing Ctrl+F reopens search.
    await user.keyboard('{Escape}');
    expect(screen.queryByTestId('project-terminal-search-bar')).toBeNull();
    const panel = screen.getByTestId('project-terminal-panel');
    panel.focus();
    await user.keyboard('{Control>}f{/Control}');
    expect(await screen.findByTestId('project-terminal-search-bar')).toBeTruthy();

    // Tearing down the terminal resets search state so a future session starts closed.
    act(() => useProjectTerminalStore.setState({ status: 'idle', sessionId: null }));
    act(() =>
      useProjectTerminalStore.setState({ status: 'running', sessionId: 'session-b', shellName: 'zsh' })
    );
    await screen.findByTestId('project-terminal-xterm');
    expect(screen.queryByTestId('project-terminal-search-bar')).toBeNull();
  });

  it('marks WebGL rendering active and falls back to DOM on context loss or unavailable WebGL2', async () => {
    useProjectTerminalStore.setState({ status: 'running', sessionId: 'session-a', shellName: 'zsh' });
    const { unmount } = render(<ProjectTerminalPanel binding={binding} />);
    const container = await screen.findByTestId('project-terminal-xterm');
    expect(container.dataset.renderer).toBe('webgl');

    act(() => xterm.webglContextLoss?.());
    expect(container.dataset.renderer).toBe('dom');
    unmount();

    xterm.webglFail = true;
    render(<ProjectTerminalPanel binding={binding} />);
    const fallbackContainer = await screen.findByTestId('project-terminal-xterm');
    expect(fallbackContainer.dataset.renderer).toBe('dom');
  });

  it('syncs theme, search decorations, and typography live without restarting the PTY', async () => {
    const user = userEvent.setup();
    const frames = createManualAnimationFrames();
    try {
      useProjectTerminalStore.setState({
        status: 'running',
        sessionId: 'session-a',
        shellName: 'zsh',
      });
      render(<ProjectTerminalPanel binding={binding} />);
      const panel = await screen.findByTestId('project-terminal-panel');
      const container = screen.getByTestId('project-terminal-xterm');
      setElementSize(container, 784, 208);
      act(() => frames.flush());

      expect(panel.getAttribute('data-terminal-theme')).toBe('ink');
      expect(xterm.instances).toHaveLength(1);
      const terminal = xterm.instances[0]!;
      expect(terminal.options.fontSize).toBe(12);
      expect(terminal.options.fontFamily).toBe("'JetBrains Mono', ui-monospace, monospace");

      // Open search so theme change refreshes active search decorations too.
      await user.click(screen.getByTestId('project-terminal-search-trigger'));
      await user.type(screen.getByTestId('project-terminal-search-input'), 'pass');
      xterm.webglClearTextureAtlas.mockClear();

      // Switch to Lingua Paper (light) without recreating xterm or starting a new PTY.
      act(() => {
        useSettingsStore.setState({ theme: 'light', editorTheme: 'lingua-paper' });
      });
      expect(panel.getAttribute('data-terminal-theme')).toBe('paper');
      expect((terminal.options.theme as { background?: string }).background).toBe('#ffffff');
      expect(xterm.webglClearTextureAtlas).toHaveBeenCalledTimes(1);
      expect(xterm.instances).toHaveLength(1);
      expect(start).not.toHaveBeenCalled();
      expect(xterm.searchFindNext).toHaveBeenLastCalledWith(
        'pass',
        expect.objectContaining({
          incremental: true,
          decorations: expect.objectContaining({
            matchBackground: '#e0f2fe',
            activeMatchBackground: '#fef08a',
          }),
        })
      );

      // Update editor font family and size: updates xterm live, flushes atlas, and re-fits.
      xterm.nextFitSize = { cols: 82, rows: 14 };
      act(() => {
        useSettingsStore.setState({
          fontSize: 18,
          fontFamily: "'Fira Code', monospace",
        });
      });
      expect(terminal.options.fontSize).toBe(16);
      expect(terminal.options.fontFamily).toBe("'Fira Code', monospace");
      expect(xterm.webglClearTextureAtlas).toHaveBeenCalledTimes(2);
      act(() => frames.flush());
      expect(resize).toHaveBeenCalledWith('session-a', 82, 14);
      expect(xterm.instances).toHaveLength(1);
    } finally {
      frames.restore();
    }
  });

  it('supports up to 4 concurrent terminal tabs without remounting inactive panes', async () => {
    const user = userEvent.setup();
    let seq = 0;
    start.mockImplementation(async () => ({
      ok: true as const,
      sessionId: `session-${++seq}`,
      shellName: 'zsh',
    }));

    render(<ProjectTerminalPanel binding={binding} />);
    await user.click(screen.getByTestId('project-terminal-start'));
    await screen.findByTestId('project-terminal-tab-1');
    expect(xterm.instances).toHaveLength(1);

    // Add a second tab; first pane stays mounted and receives its own output independently.
    await user.click(screen.getByTestId('project-terminal-new-tab'));
    await screen.findByTestId('project-terminal-tab-2');
    expect(xterm.instances).toHaveLength(2);
    expect(xterm.instances[0]!.dispose).not.toHaveBeenCalled();

    // Switch back via keyboard ArrowLeft on the tablist without stealing focus into xterm.
    const tab1 = screen.getByTestId('project-terminal-tab-1');
    const tab2 = screen.getByTestId('project-terminal-tab-2');
    xterm.instances[0]!.focus.mockClear();
    tab2.focus();
    await user.keyboard('{ArrowLeft}');
    expect(tab1.getAttribute('aria-selected')).toBe('true');
    expect(document.activeElement).toBe(tab1);
    expect(xterm.instances[0]!.focus).not.toHaveBeenCalled();

    // Tab and tabpanel ARIA wiring plus polite status region.
    const panelId = tab1.getAttribute('aria-controls');
    expect(panelId).toBeTruthy();
    const tabPanel = document.getElementById(panelId!);
    expect(tabPanel?.getAttribute('role')).toBe('tabpanel');
    expect(tabPanel?.getAttribute('aria-labelledby')).toBe(tab1.id);
    expect(screen.getByTestId('project-terminal-status').getAttribute('role')).toBe('status');

    // Fill up to 4 tabs and verify the add button disables at the cap.
    await user.click(screen.getByTestId('project-terminal-new-tab'));
    await screen.findByTestId('project-terminal-tab-3');
    await user.click(screen.getByTestId('project-terminal-new-tab'));
    await screen.findByTestId('project-terminal-tab-4');
    expect(screen.getByTestId('project-terminal-new-tab').hasAttribute('disabled')).toBe(true);

    // Closing the active tab disposes only that pane and re-enables creating another.
    await user.click(screen.getByTestId('project-terminal-close-tab'));
    expect(screen.queryByTestId('project-terminal-tab-4')).toBeNull();
    expect(screen.getByTestId('project-terminal-new-tab').hasAttribute('disabled')).toBe(false);

    // Pressing Delete on a focused tab closes it as well.
    const tab3 = screen.getByTestId('project-terminal-tab-3');
    tab3.focus();
    await user.keyboard('{Delete}');
    expect(screen.queryByTestId('project-terminal-tab-3')).toBeNull();
  });

  it('localizes the start surface in neutral Latin American Spanish', async () => {
    await i18next.changeLanguage('es');
    render(<ProjectTerminalPanel binding={binding} />);
    expect(screen.getByText('Terminal para Alpha')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Inicia la terminal' })).toBeTruthy();
    expect(screen.getByText(/no es una caja de arena/i)).toBeTruthy();
  });
});
