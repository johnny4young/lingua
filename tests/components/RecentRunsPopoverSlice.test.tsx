import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import i18next from 'i18next';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { initI18n } from '@/i18n';
import { RecentRunsPopover } from '@/components/Editor/RecentRunsPopover';
import { RunMeter } from '@/components/RunMeter/RunMeter';
import {
  setRecentRunsPopoverOpener,
  toggleRecentRunsPopover,
} from '@/runtime/recentRunsPopoverBridge';
import { subscribeCommand } from '@/stores/commandBus';
import { useEditorStore } from '@/stores/editorStore';
import {
  type ExecutionHistoryEntry,
  useExecutionHistoryStore,
} from '@/stores/executionHistoryStore';
import { useResultStore } from '@/stores/resultStore';

const entitlementState = vi.hoisted(() => ({ entitled: false }));

vi.mock('@/hooks/useEntitlement', () => ({
  useEntitlement: () => entitlementState.entitled,
  useEffectiveTier: () => (entitlementState.entitled ? 'pro' : 'free'),
}));
vi.mock('@/hooks/useRunner', () => ({ useRunner: () => ({ run: vi.fn() }) }));

const entry = (id: string, runNumber = 1): ExecutionHistoryEntry => ({
  id,
  tabId: 'tab-js',
  language: 'javascript',
  status: 'ok',
  durationMs: 1,
  timestamp: 100 + runNumber,
  snapshot: null,
  runNumber,
});

const initialEditor = useEditorStore.getState();
const initialHistory = useExecutionHistoryStore.getState();
const initialResult = useResultStore.getState();

describe('RecentRunsPopover Free slice and RunMeter focus lifecycle', () => {
  beforeAll(async () => {
    await initI18n('en');
    await i18next.changeLanguage('en');
  });

  beforeEach(() => {
    entitlementState.entitled = false;
    useEditorStore.setState({
      tabs: [
        {
          id: 'tab-js',
          name: 'main.js',
          language: 'javascript',
          content: 'console.log(1)',
          isDirty: false,
          runtimeMode: 'worker',
        },
      ],
      activeTabId: 'tab-js',
    });
    useExecutionHistoryStore.setState({ entries: [] });
    useResultStore.setState({ tabRuns: {} });
  });

  afterEach(() => {
    cleanup();
    setRecentRunsPopoverOpener(null);
    useEditorStore.setState(initialEditor, true);
    useExecutionHistoryStore.setState(initialHistory, true);
    useResultStore.setState(initialResult, true);
  });

  it('lists the slice without pin or replay, with the total and a PRO chip', () => {
    render(<RecentRunsPopover entries={[entry('a'), entry('b'), entry('c')]} sliceOf={7} onClose={vi.fn()} />);
    expect(screen.getByTestId('recent-runs-popover').textContent).toContain('7 runs');
    expect(screen.queryByTestId('recent-runs-popover-pin-a')).toBeNull();
    expect(screen.queryByTestId('recent-runs-popover-replay-a')).toBeNull();
    expect(screen.getByTestId('recent-runs-free-slice').textContent).toContain('Free shows the last 3 of 7');
  });

  it('says replay and pins are Pro when every run fits', () => {
    render(<RecentRunsPopover entries={[entry('a')]} sliceOf={1} onClose={vi.fn()} />);
    expect(screen.getByTestId('recent-runs-free-slice').textContent).toContain('Replay and pins are Pro');
  });

  it('keeps pin and replay for Pro', () => {
    render(<RecentRunsPopover entries={[entry('a')]} onClose={vi.fn()} />);
    expect(screen.getByTestId('recent-runs-popover-pin-a')).toBeTruthy();
    expect(screen.queryByTestId('recent-runs-free-slice')).toBeNull();
  });

  it('moves focus into the Free portal, restores focus on Escape capture, and closes cleanly via ProChip', async () => {
    const user = userEvent.setup();
    entitlementState.entitled = false;
    useExecutionHistoryStore.setState({ entries: [entry('r1', 1), entry('r2', 2)] });
    useResultStore.setState({
      tabRuns: {
        'tab-js': {
          count: 2,
          runs: [
            { number: 1, kind: 'success', durationMs: 4 },
            { number: 2, kind: 'success', durationMs: 6 },
          ],
        },
      },
    });

    const bubbleEscape = vi.fn();
    document.addEventListener('keydown', bubbleEscape);
    const compareSpy = vi.fn();
    const unsubCompare = subscribeCommand('plans.compare', compareSpy);
    try {
      render(<RunMeter tabId="tab-js" />);
      const bars = screen.getAllByTestId('run-meter-bar');
      bars[1]!.focus();
      await user.click(bars[1]!);

      const chip = await screen.findByTestId('pro-chip');
      await waitFor(() => expect(document.activeElement).toBe(chip));
      expect(screen.getByTestId('recent-runs-popover').getAttribute('tabindex')).toBe('-1');

      await user.keyboard('{Escape}');
      await waitFor(() => expect(screen.queryByTestId('recent-runs-popover')).toBeNull());
      expect(document.activeElement).toBe(bars[1]);
      expect(bubbleEscape).not.toHaveBeenCalled();

      // Re-open via Mod+Alt+H bridge from another focused control, then activate ProChip.
      await act(async () => {
        toggleRecentRunsPopover();
      });
      const chipAgain = await screen.findByTestId('pro-chip');
      await waitFor(() => expect(document.activeElement).toBe(chipAgain));

      await user.click(chipAgain);
      await waitFor(() => expect(screen.queryByTestId('recent-runs-popover')).toBeNull());
      expect(compareSpy).toHaveBeenCalledTimes(1);
      // Activating ProChip closes without stealing focus back to the meter bar.
      expect(document.activeElement).not.toBe(bars[1]);
    } finally {
      document.removeEventListener('keydown', bubbleEscape);
      unsubCompare();
    }
  });

  it('focuses the selected Pro row control and restores shortcut trigger focus on Escape', async () => {
    const user = userEvent.setup();
    entitlementState.entitled = true;
    useExecutionHistoryStore.setState({ entries: [entry('r1', 1), entry('r2', 2)] });
    useResultStore.setState({
      tabRuns: {
        'tab-js': {
          count: 2,
          runs: [
            { number: 1, kind: 'success', durationMs: 4 },
            { number: 2, kind: 'success', durationMs: 6 },
          ],
        },
      },
    });

    render(
      <>
        <button type="button" data-testid="external-focus-anchor">
          Editor
        </button>
        <RunMeter tabId="tab-js" />
      </>
    );

    const external = screen.getByTestId('external-focus-anchor');
    external.focus();
    await act(async () => {
      toggleRecentRunsPopover();
    });

    const firstPin = await screen.findByTestId('recent-runs-popover-pin-r2');
    await waitFor(() => expect(document.activeElement).toBe(firstPin));

    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByTestId('recent-runs-popover')).toBeNull());
    expect(document.activeElement).toBe(external);

    // Re-open via Mod+Alt+H, then toggle closed via Mod+Alt+H: focus must return to external anchor.
    await act(async () => {
      toggleRecentRunsPopover();
    });
    const firstPinAgain = await screen.findByTestId('recent-runs-popover-pin-r2');
    await waitFor(() => expect(document.activeElement).toBe(firstPinAgain));
    await act(async () => {
      toggleRecentRunsPopover();
    });
    await waitFor(() => expect(screen.queryByTestId('recent-runs-popover')).toBeNull());
    expect(document.activeElement).toBe(external);
  });

  it('does not steal Escape from a foreground modal dialog', async () => {
    const user = userEvent.setup();
    entitlementState.entitled = false;
    useExecutionHistoryStore.setState({ entries: [entry('r1', 1)] });
    useResultStore.setState({
      tabRuns: { 'tab-js': { count: 1, runs: [{ number: 1, kind: 'success', durationMs: 4 }] } },
    });

    const modalEscape = vi.fn();
    render(
      <>
        <RunMeter tabId="tab-js" />
        <div role="dialog" aria-modal="true" onKeyDown={(e) => { if (e.key === 'Escape') modalEscape(); }}>
          <button type="button" data-testid="foreground-modal-btn">
            Modal action
          </button>
        </div>
      </>
    );

    const bar = screen.getByTestId('run-meter-bar');
    await user.click(bar);
    await screen.findByTestId('pro-chip');

    const modalBtn = screen.getByTestId('foreground-modal-btn');
    modalBtn.focus();
    await user.keyboard('{Escape}');

    expect(modalEscape).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('recent-runs-popover')).toBeTruthy();
    expect(document.activeElement).toBe(modalBtn);
  });
});
