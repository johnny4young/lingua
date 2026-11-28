import { afterEach, describe, expect, it } from 'vitest';
import {
  claimNotebookRunner,
  resetNotebookRunnerLocksForTests,
  runnerBusy,
  subscribeRunnerHolders,
  watchNotebookClaim,
} from '../../src/renderer/stores/notebookRunnerLockStore';
import { useResultStore } from '../../src/renderer/stores/resultStore';

describe('notebook runner lock helpers', () => {
  afterEach(() => {
    resetNotebookRunnerLocksForTests();
    useResultStore.setState({ isManualRunning: false });
  });

  it('reads the runner as busy while a notebook cell or a manual run holds it', () => {
    expect(runnerBusy('python')).toBe(false);
    const release = claimNotebookRunner('python', 'nb-1');
    expect(runnerBusy('python')).toBe(true);
    expect(runnerBusy('javascript')).toBe(false);
    release?.();
    useResultStore.setState({ isManualRunning: true });
    expect(runnerBusy('javascript')).toBe(true);
    // A runner no notebook shares is still busy behind a manual run.
    expect(runnerBusy(null)).toBe(true);
  });

  it('notifies holders changes: notebook claims and manual runs starting or ending, not other result updates', () => {
    let calls = 0;
    const unsubscribe = subscribeRunnerHolders(() => {
      calls += 1;
    });
    claimNotebookRunner('python', 'nb-1')?.();
    expect(calls).toBe(2);
    useResultStore.setState({ isManualRunning: true });
    useResultStore.setState({ isAutoRunning: true });
    useResultStore.setState({ isManualRunning: false, isAutoRunning: false });
    expect(calls).toBe(4);
    unsubscribe();
    useResultStore.setState({ isManualRunning: true });
    expect(calls).toBe(4);
  });

  it('reports preemption once a notebook claims the runner, even after it lets go', () => {
    const claim = watchNotebookClaim('javascript');
    expect(claim.preempted()).toBe(false);
    claimNotebookRunner('python', 'nb-1');
    expect(claim.preempted()).toBe(false);
    claimNotebookRunner('javascript', 'nb-2')?.();
    expect(claim.preempted()).toBe(true);
    expect(watchNotebookClaim(null).preempted()).toBe(false);
  });
});
