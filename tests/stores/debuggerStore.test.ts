import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  DEBUGGER_STORAGE_KEY,
  MAX_BREAKPOINTS_GLOBAL,
  MAX_WATCHES,
  skippedSyncBreakpointsForTab,
  useDebuggerStore,
} from '@/stores/debuggerStore';

beforeEach(() => {
  useDebuggerStore.setState(
    {
      breakpoints: {},
      breakpointOrder: [],
      watches: [],
      session: null,
      pausedFrame: null,
      previousPause: null,
      lastPause: null,
      pauseVisits: {},
      breakpointHits: {},
      skippedSyncBreakpoints: {},
      showPauseChanges: true,
    },
    false
  );
  localStorage.removeItem(DEBUGGER_STORAGE_KEY);
});

afterEach(() => {
  localStorage.removeItem(DEBUGGER_STORAGE_KEY);
});

describe('debuggerStore ', () => {
  it('toggleBreakpoint adds and removes idempotently', () => {
    useDebuggerStore.getState().toggleBreakpoint('tab-1', 5);
    expect(Object.keys(useDebuggerStore.getState().breakpoints)).toHaveLength(1);

    useDebuggerStore.getState().toggleBreakpoint('tab-1', 5);
    expect(useDebuggerStore.getState().breakpoints).toEqual({});
  });

  it('ignores invalid breakpoint identities', () => {
    useDebuggerStore.getState().toggleBreakpoint('', 1);
    useDebuggerStore.getState().toggleBreakpoint('tab-1', 0);
    useDebuggerStore.getState().toggleBreakpoint('tab-1', 1.5);
    expect(useDebuggerStore.getState().breakpoints).toEqual({});
  });

  it('breakpointsForTab returns only the tab\'s breakpoints', () => {
    useDebuggerStore.getState().toggleBreakpoint('tab-1', 5);
    useDebuggerStore.getState().toggleBreakpoint('tab-2', 7);
    useDebuggerStore.getState().toggleBreakpoint('tab-1', 9);

    const tab1 = useDebuggerStore.getState().breakpointsForTab('tab-1');
    expect(tab1.map((bp) => bp.line).sort()).toEqual([5, 9]);
    const tab2 = useDebuggerStore.getState().breakpointsForTab('tab-2');
    expect(tab2.map((bp) => bp.line)).toEqual([7]);
  });

  it('FIFO-evicts oldest breakpoint when MAX_BREAKPOINTS_GLOBAL is reached', () => {
    for (let i = 1; i <= MAX_BREAKPOINTS_GLOBAL + 3; i += 1) {
      useDebuggerStore.getState().toggleBreakpoint('tab-1', i);
    }
    const state = useDebuggerStore.getState();
    expect(Object.keys(state.breakpoints)).toHaveLength(MAX_BREAKPOINTS_GLOBAL);
    // Oldest 3 lines (1, 2, 3) should have been evicted.
    expect(state.breakpoints['tab-1:1']).toBeUndefined();
    expect(state.breakpoints['tab-1:2']).toBeUndefined();
    expect(state.breakpoints['tab-1:3']).toBeUndefined();
    expect(state.breakpoints[`tab-1:${MAX_BREAKPOINTS_GLOBAL + 3}`]).toBeDefined();
  });

  it('setBreakpointCondition stores the predicate string', () => {
    useDebuggerStore.getState().toggleBreakpoint('tab-1', 5);
    useDebuggerStore.getState().setBreakpointCondition('tab-1', 5, 'x > 0');
    expect(useDebuggerStore.getState().breakpoints['tab-1:5']?.condition).toBe('x > 0');
    expect(useDebuggerStore.getState().breakpoints['tab-1:5']?.mode).toBe('conditional');
  });

  it('configures pause, conditional, and logpoint behavior without replacing identity', () => {
    useDebuggerStore.getState().toggleBreakpoint('tab-1', 5);
    useDebuggerStore.getState().setBreakpointMode('tab-1', 5, 'logpoint');
    useDebuggerStore.getState().setBreakpointLogMessage('tab-1', 5, 'count={count}');
    expect(useDebuggerStore.getState().breakpoints['tab-1:5']).toMatchObject({
      mode: 'logpoint',
      logMessage: 'count={count}',
      condition: '',
    });

    useDebuggerStore.getState().setBreakpointMode('tab-1', 5, 'pause');
    expect(useDebuggerStore.getState().breakpoints['tab-1:5']?.mode).toBe('pause');
  });

  it('setBreakpointEnabled flips the active flag without removing the bp', () => {
    useDebuggerStore.getState().toggleBreakpoint('tab-1', 5);
    useDebuggerStore.getState().setBreakpointEnabled('tab-1', 5, false);
    expect(useDebuggerStore.getState().breakpoints['tab-1:5']?.enabled).toBe(false);
  });

  it('clearAllBreakpoints wipes both map and order', () => {
    useDebuggerStore.getState().toggleBreakpoint('tab-1', 5);
    useDebuggerStore.getState().toggleBreakpoint('tab-1', 7);
    useDebuggerStore.getState().clearAllBreakpoints();
    const state = useDebuggerStore.getState();
    expect(state.breakpoints).toEqual({});
    expect(state.breakpointOrder).toEqual([]);
  });

  it('addWatch dedupes by trimmed expression and respects MAX_WATCHES', () => {
    useDebuggerStore.getState().addWatch('x + 1');
    useDebuggerStore.getState().addWatch('  x + 1  ');
    expect(useDebuggerStore.getState().watches).toHaveLength(1);

    for (let i = 0; i < MAX_WATCHES + 3; i += 1) {
      useDebuggerStore.getState().addWatch(`expr-${i}`);
    }
    expect(useDebuggerStore.getState().watches.length).toBeLessThanOrEqual(MAX_WATCHES);
  });

  it('attachSession + detachSession transition the session field', () => {
    const session = { runtime: 'js' as const, tabId: 'tab-1', attachedAt: 1 };
    useDebuggerStore.getState().attachSession(session);
    expect(useDebuggerStore.getState().session).toEqual(session);
    useDebuggerStore.getState().detachSession();
    expect(useDebuggerStore.getState().session).toBeNull();
    expect(useDebuggerStore.getState().pausedFrame).toBeNull();
  });

  it('persists breakpoints + watches but not the session/pausedFrame', async () => {
    useDebuggerStore.getState().toggleBreakpoint('tab-1', 5);
    useDebuggerStore.getState().addWatch('x + 1');
    useDebuggerStore.getState().attachSession({
      runtime: 'js',
      tabId: 'tab-1',
      attachedAt: 1,
    });

    await Promise.resolve();
    const raw = localStorage.getItem(DEBUGGER_STORAGE_KEY);
    expect(raw).not.toBeNull();
    const parsed = JSON.parse(raw!) as {
      state: { breakpoints: object; watches: unknown[]; session?: unknown };
    };
    expect(Object.keys(parsed.state.breakpoints)).toHaveLength(1);
    expect(parsed.state.watches).toHaveLength(1);
    expect(parsed.state.session).toBeUndefined();
  });

  it('setAllBreakpointsEnabled toggles every breakpoint in batch', () => {
    useDebuggerStore.getState().toggleBreakpoint('tab-1', 3);
    useDebuggerStore.getState().toggleBreakpoint('tab-1', 7);
    useDebuggerStore.getState().toggleBreakpoint('tab-2', 5);
    useDebuggerStore.getState().setAllBreakpointsEnabled(false);
    const bps = Object.values(useDebuggerStore.getState().breakpoints);
    expect(bps).toHaveLength(3);
    expect(bps.every((bp) => bp.enabled === false)).toBe(true);

    useDebuggerStore.getState().setAllBreakpointsEnabled(true);
    expect(
      Object.values(useDebuggerStore.getState().breakpoints).every((bp) => bp.enabled === true)
    ).toBe(true);
  });

  it('setAllBreakpointsEnabled returns the same reference when no change is needed', () => {
    useDebuggerStore.getState().toggleBreakpoint('tab-1', 3);
    const before = useDebuggerStore.getState().breakpoints;
    useDebuggerStore.getState().setAllBreakpointsEnabled(true);
    // All breakpoints already enabled — no mutation, same map reference.
    expect(useDebuggerStore.getState().breakpoints).toBe(before);
  });

  it('keeps the changes switch out of persisted state', async () => {
    useDebuggerStore.getState().setShowPauseChanges(false);
    useDebuggerStore.getState().toggleBreakpoint('tab-1', 3);
    const raw = localStorage.getItem(DEBUGGER_STORAGE_KEY);
    const parsed = JSON.parse(raw!) as { state: Record<string, unknown> };
    expect(parsed.state).not.toHaveProperty('showPauseChanges');
    expect(parsed.state).not.toHaveProperty('drawerCollapsed');
    expect(useDebuggerStore.getState().showPauseChanges).toBe(false);
  });

  it('sanitizes persisted breakpoints and watches during rehydration', async () => {
    const tooManyWatches = Array.from({ length: MAX_WATCHES + 5 }, (_value, index) => ({
      id: `watch-${index}`,
      expression: ` value${index} `,
    }));
    localStorage.setItem(
      DEBUGGER_STORAGE_KEY,
      JSON.stringify({
        state: {
          breakpoints: {
            good: { tabId: 'tab-1', line: 2, condition: 42, enabled: true },
            disabled: { tabId: 'tab-1', line: 3, condition: 'x > 0', enabled: false },
            badLine: { tabId: 'tab-1', line: -1 },
            badTab: { tabId: '', line: 4 },
          },
          breakpointOrder: ['tab-1:3', 'missing', 'tab-1:2'],
          watches: [
            ...tooManyWatches,
            { id: 'duplicate', expression: 'value1' },
            { id: '', expression: 'nope' },
          ],
          session: { runtime: 'js', tabId: 'stale', attachedAt: 1 },
          pausedFrame: { tabId: 'stale', line: 1 },
        },
        version: 0,
      })
    );

    await (
      useDebuggerStore as typeof useDebuggerStore & {
        persist: { rehydrate: () => Promise<void> };
      }
    ).persist.rehydrate();

    const state = useDebuggerStore.getState();
    expect(Object.keys(state.breakpoints).sort()).toEqual(['tab-1:2', 'tab-1:3']);
    expect(state.breakpoints['tab-1:2']).toMatchObject({
      tabId: 'tab-1',
      line: 2,
      condition: '',
      mode: 'pause',
      logMessage: '',
      enabled: true,
    });
    expect(state.breakpoints['tab-1:3']?.enabled).toBe(false);
    expect(state.breakpointOrder).toEqual(['tab-1:3', 'tab-1:2']);
    expect(state.watches).toHaveLength(MAX_WATCHES);
    expect(state.watches[0]).toEqual({ id: 'watch-0', expression: 'value0' });
    expect(state.session).toBeNull();
    expect(state.pausedFrame).toBeNull();
  });

  it('migrates legacy conditioned breakpoints to conditional mode', async () => {
    localStorage.setItem(
      DEBUGGER_STORAGE_KEY,
      JSON.stringify({
        state: {
          breakpoints: {
            'tab-1:4': {
              tabId: 'tab-1',
              line: 4,
              condition: 'count > 2',
              enabled: true,
            },
          },
          breakpointOrder: ['tab-1:4'],
          watches: [{ id: 'watch-1', expression: 'count' }],
        },
        version: 1,
      })
    );

    await (
      useDebuggerStore as typeof useDebuggerStore & {
        persist: { rehydrate: () => Promise<void> };
      }
    ).persist.rehydrate();

    expect(useDebuggerStore.getState().breakpoints['tab-1:4']).toMatchObject({
      mode: 'conditional',
      condition: 'count > 2',
      logMessage: '',
    });
    expect(useDebuggerStore.getState().watches).toEqual([
      { id: 'watch-1', expression: 'count' },
    ]);
  });

  it('keeps the pause before the current one for the same session and tab', () => {
    const store = useDebuggerStore.getState();
    const frame = (tabId: string, line: number) => ({ tabId, line, reason: 'step' as const, locals: { line: String(line) }, callStack: [], watchResults: {} });
    store.attachSession({ runtime: 'js', tabId: 'a', attachedAt: 1 });
    store.setPausedFrame(frame('a', 2));
    expect(useDebuggerStore.getState().previousPause).toBeNull();
    store.setPausedFrame(null);
    store.setPausedFrame(frame('a', 3));
    expect(useDebuggerStore.getState().previousPause).toEqual({ tabId: 'a', line: 2, locals: { line: '2' }, watches: {}, depth: 0, frame: '' });
    store.setPausedFrame({ ...frame('a', 3), watchResults: { x: { value: '1' } } });
    expect(useDebuggerStore.getState().previousPause).toEqual({ tabId: 'a', line: 2, locals: { line: '2' }, watches: {}, depth: 0, frame: '' });
    expect(useDebuggerStore.getState().lastPause?.watches).toEqual({ x: '1' });
    store.setPausedFrame(frame('b', 1));
    expect(useDebuggerStore.getState().previousPause).toBeNull();
    store.detachSession();
    expect(useDebuggerStore.getState().lastPause).toBeNull();
  });

  it('counts visits per line and breakpoint hits for the session, and records depth', () => {
    const store = useDebuggerStore.getState();
    const frame = (line: number, reason: 'step' | 'user-breakpoint', depth: number) => ({
      tabId: 'a',
      line,
      reason,
      locals: {},
      callStack: [
        ...Array.from({ length: depth }, (_, index) => ({ functionName: `f${index}`, line: 1 })),
        { functionName: '<module>', line: 9 },
      ],
      watchResults: { 'x + 1': { value: String(line) }, broken: { error: 'nope' } },
    });
    store.attachSession({ runtime: 'js', tabId: 'a', attachedAt: 1 });
    store.setPausedFrame(frame(4, 'user-breakpoint', 1));
    store.setPausedFrame(frame(4, 'user-breakpoint', 1));
    store.setPausedFrame(null);
    store.setPausedFrame(frame(5, 'step', 1));
    store.setPausedFrame(null);
    store.setPausedFrame(frame(4, 'user-breakpoint', 2));
    const state = useDebuggerStore.getState();
    expect(state.pauseVisits).toEqual({ 'a:4': 2, 'a:5': 1 });
    expect(state.breakpointHits).toEqual({ 'a:4': 2 });
    expect(state.lastPause).toMatchObject({ depth: 2, watches: { 'x + 1': '4' } });
    expect(state.previousPause).toMatchObject({ line: 5, depth: 1 });
    store.detachSession();
    expect(useDebuggerStore.getState().pauseVisits).toEqual({});
    expect(useDebuggerStore.getState().breakpointHits).toEqual({});
  });

  it('keeps skippedSyncBreakpoints transient, survives detachSession, merges live session nonPromotedLines, and survives disable/re-enable', () => {
    const store = useDebuggerStore.getState();
    store.toggleBreakpoint('tab-1', 2);
    store.setSkippedSyncBreakpoints('tab-1', [2]);
    store.attachSession({ runtime: 'js', tabId: 'tab-1', attachedAt: 1, nonPromotedLines: [2, 4] });
    // Breakpoint added mid-session on a non-promoted sync line appears live and survives detach.
    store.toggleBreakpoint('tab-1', 4);

    expect(skippedSyncBreakpointsForTab(useDebuggerStore.getState(), 'tab-1')).toEqual([2, 4]);

    // Persisted localStorage payload must not include skippedSyncBreakpoints.
    const raw = localStorage.getItem(DEBUGGER_STORAGE_KEY);
    expect(raw).toBeTruthy();
    expect(JSON.parse(raw!).state.skippedSyncBreakpoints).toBeUndefined();

    // Detaching clears the live session but persists both run-start and mid-session skipped lines.
    store.detachSession();
    expect(skippedSyncBreakpointsForTab(useDebuggerStore.getState(), 'tab-1')).toEqual([2, 4]);

    // Disabling hides the notice; re-enabling restores it without re-running.
    store.setBreakpointEnabled('tab-1', 2, false);
    expect(skippedSyncBreakpointsForTab(useDebuggerStore.getState(), 'tab-1')).toEqual([4]);
    store.setBreakpointEnabled('tab-1', 2, true);
    expect(skippedSyncBreakpointsForTab(useDebuggerStore.getState(), 'tab-1')).toEqual([2, 4]);

    // Clearing all breakpoints on a tab drops its skipped lines without touching other tabs.
    store.toggleBreakpoint('tab-2', 3);
    store.setSkippedSyncBreakpoints('tab-2', [3]);
    store.clearAllBreakpoints('tab-1');
    store.toggleBreakpoint('tab-1', 2);
    expect(skippedSyncBreakpointsForTab(useDebuggerStore.getState(), 'tab-1')).toEqual([]);
    expect(skippedSyncBreakpointsForTab(useDebuggerStore.getState(), 'tab-2')).toEqual([3]);

    // Clearing at the start of a new Debug run removes the stale notice.
    store.setSkippedSyncBreakpoints('tab-2', []);
    expect(skippedSyncBreakpointsForTab(useDebuggerStore.getState(), 'tab-2')).toEqual([]);
  });

  it('prunes skippedSyncBreakpoints on single toggleBreakpoint removal, FIFO eviction, and detachSession', () => {
    const store = useDebuggerStore.getState();

    // Removing a single breakpoint prunes its skippedSyncBreakpoints entry so re-adding does not resurrect it.
    store.toggleBreakpoint('tab-1', 2);
    store.toggleBreakpoint('tab-1', 5);
    store.setSkippedSyncBreakpoints('tab-1', [2, 5]);
    store.toggleBreakpoint('tab-1', 2);
    expect(useDebuggerStore.getState().skippedSyncBreakpoints['tab-1']).toEqual([5]);
    store.toggleBreakpoint('tab-1', 2);
    expect(skippedSyncBreakpointsForTab(useDebuggerStore.getState(), 'tab-1')).toEqual([5]);

    // Removing a skipped breakpoint mid-session must not re-persist it on detachSession.
    store.attachSession({ runtime: 'js', tabId: 'tab-1', attachedAt: 1, nonPromotedLines: [2, 5] });
    store.toggleBreakpoint('tab-1', 5);
    store.detachSession();
    expect(useDebuggerStore.getState().skippedSyncBreakpoints['tab-1']).toEqual([2]);
    store.toggleBreakpoint('tab-1', 5);
    expect(skippedSyncBreakpointsForTab(useDebuggerStore.getState(), 'tab-1')).toEqual([2]);

    // FIFO eviction prunes the evicted breakpoint from skippedSyncBreakpoints.
    store.clearAllBreakpoints();
    store.toggleBreakpoint('tab-evict', 1);
    store.setSkippedSyncBreakpoints('tab-evict', [1]);
    for (let i = 1; i <= MAX_BREAKPOINTS_GLOBAL; i += 1) {
      store.toggleBreakpoint('tab-other', i);
    }
    expect(useDebuggerStore.getState().breakpoints['tab-evict:1']).toBeUndefined();
    expect(useDebuggerStore.getState().skippedSyncBreakpoints['tab-evict']).toBeUndefined();
    store.toggleBreakpoint('tab-evict', 1);
    expect(skippedSyncBreakpointsForTab(useDebuggerStore.getState(), 'tab-evict')).toEqual([]);
  });
});
