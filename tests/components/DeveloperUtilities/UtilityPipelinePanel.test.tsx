/**
 * UtilityPipelinePanel tests.
 *
 * Focused on the orchestration the panel owns: create + add step +
 * run + result rendering. Adapter behavior is covered by the unit
 * tests; this suite just verifies the wiring.
 */

import { StrictMode } from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { mockTrackEvent } = vi.hoisted(() => ({
  mockTrackEvent: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../../../src/renderer/utils/telemetry', () => ({
  trackEvent: mockTrackEvent,
}));

// Partial-mock the capsule builder so a single test can force a build
// failure (the saveFailed branch) while every other test exercises the
// real builder. `vi.fn(actual.buildPipelineCapsule)` delegates by
// default; the failure test overrides one call with mockRejectedValueOnce.
vi.mock('../../../src/renderer/runtime/pipelineCapsule', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../../src/renderer/runtime/pipelineCapsule')>();
  return { ...actual, buildPipelineCapsule: vi.fn(actual.buildPipelineCapsule) };
});

import { UtilityPipelinePanel } from '../../../src/renderer/components/DeveloperUtilities/UtilityPipelinePanel';
import { UtilityPipelineResults } from '../../../src/renderer/components/DeveloperUtilities/UtilityPipelineResults';
import type { PipelineRunState } from '../../../src/renderer/hooks/useUtilityPipelineRun';
import { buildPipelineCapsule } from '../../../src/renderer/runtime/pipelineCapsule';
import {
  resetUtilityPipelineStoreForTests,
  useUtilityPipelineStore,
} from '../../../src/renderer/stores/utilityPipelineStore';
import { useSettingsStore } from '../../../src/renderer/stores/settingsStore';
import { useSnippetsStore } from '../../../src/renderer/stores/snippetsStore';
import { useUIStore } from '../../../src/renderer/stores/uiStore';
import { useExecutionHistoryStore } from '../../../src/renderer/stores/executionHistoryStore';
import { useLicenseStore } from '../../../src/renderer/stores/licenseStore';
import { useAnnouncerStore } from '../../../src/renderer/stores/announcerStore';
import { createBlankPipeline, createBlankStep, type PipelineStepV1, type UtilityPipelineV1 } from '../../../src/shared/utilityPipeline';
import { UTILITY_ADAPTER_IDS } from '../../../src/shared/utilities/types';

function setFreeTier() {
  useLicenseStore.setState({ token: null, status: { kind: 'free' }, lastVerifiedAt: null });
}

function setProTier() {
  useLicenseStore.setState({
    token: 'test.token',
    status: {
      kind: 'active',
      verification: {
        ok: true,
        state: 'active',
        supportWindowEndsAt: Date.now() + 86_400_000,
        payload: {
          productId: 'lingua-desktop',
          tier: 'pro',
          issuedTo: 'pipeline@example.com',
          issuedAt: new Date().toISOString(),
          supportWindowEndsAt: new Date(Date.now() + 86_400_000).toISOString(),
          entitlements: [],
        },
      },
    },
    lastVerifiedAt: Date.now(),
  });
}

beforeEach(() => {
  localStorage.clear();
  resetUtilityPipelineStoreForTests();
  useSettingsStore.setState({ utilitiesClipboardOnFocusConsent: 'declined' });
  useUIStore.setState({ statusNotice: null });
  useExecutionHistoryStore.getState().clear();
  useAnnouncerStore.setState({ message: '', nonce: 0 });
  mockTrackEvent.mockClear();
  setProTier();
});

describe('UtilityPipelinePanel, saved as a JavaScript snippet', () => {
  const seed = (utilityIds: string[], name = 'Decode it') => {
    const pipeline = createBlankPipeline({ id: 'p1', name });
    utilityIds.forEach((utilityId, index) => pipeline.steps.push(createBlankStep({ id: `s${index}`, utilityId } as Parameters<typeof createBlankStep>[0])));
    useUtilityPipelineStore.getState().createPipeline(pipeline);
    useUtilityPipelineStore.getState().setPipelineInput('p1', 'tok-SECRET');
  };

  beforeEach(() => {
    useSnippetsStore.setState({ snippets: [] });
    useUIStore.setState({ statusNoticeQueue: [] });
  });

  afterEach(() => {
  });

  it('waits for a step', () => {
    seed([]);
    render(<UtilityPipelinePanel />);
    expect((screen.getByTestId('utility-pipeline-editor-eject') as HTMLButtonElement).disabled).toBe(true);
  });

  it('saves the recipe in JavaScript, without the input', async () => {
    seed(['url-encode', 'uuid']);
    const user = userEvent.setup();
    render(<UtilityPipelinePanel />);
    await user.click(screen.getByTestId('utility-pipeline-editor-eject'));
    const [snippet] = useSnippetsStore.getState().snippets;
    expect(snippet).toMatchObject({ language: 'javascript', label: 'Decode it', description: 'Exported from a utility pipeline' });
    expect(snippet!.code).toContain('// Put your input here; it was left out of this export.');
    expect(snippet!.code).toContain('value = encodeURIComponent(value);');
    expect(snippet!.code).toContain('// 2. UUID has no short JS form');
    expect(snippet!.code).not.toContain('tok-SECRET');
    expect(useUIStore.getState().statusNotice).toMatchObject({ tone: 'success', messageKey: 'utilityPipeline.eject.saved' });
  });

  it('gives a pipeline with no name a label', async () => {
    seed(['url-encode'], '   ');
    const user = userEvent.setup();
    render(<UtilityPipelinePanel />);
    await user.click(screen.getByTestId('utility-pipeline-editor-eject'));
    expect(useSnippetsStore.getState().snippets[0]!.label).toBe('Untitled pipeline');
  });

  it('exports what Free runs when Pro is in context', async () => {
    setFreeTier();
    seed(['url-encode', 'url-decode', 'url-encode', 'base64-encode']);
    const user = userEvent.setup();
    render(<UtilityPipelinePanel />);
    await user.click(screen.getByTestId('utility-pipeline-editor-eject'));
    const code = useSnippetsStore.getState().snippets[0]!.code;
    expect(code).toContain('// 3. ');
    expect(code).not.toContain('// 4. ');
    expect(code).not.toContain('btoa');
    expect(useUIStore.getState().statusNotice).toMatchObject({ messageKey: 'utilityPipeline.eject.savedFirst', values: { steps: 3 } });
  });

  it('reports the whole pipeline when Free runs all of it', async () => {
    setFreeTier();
    seed(['url-encode', 'url-decode', 'url-encode']);
    const user = userEvent.setup();
    render(<UtilityPipelinePanel />);
    await user.click(screen.getByTestId('utility-pipeline-editor-eject'));
    expect(useUIStore.getState().statusNotice?.messageKey).toBe('utilityPipeline.eject.saved');
  });

  it('claims nothing when the Free snippet ceiling refuses it', async () => {
    setFreeTier();
    useSnippetsStore.setState({
      snippets: Array.from({ length: 5 }, (_, index) => ({ id: `s${index}`, language: 'javascript' as const, label: 'x', description: '', code: '', createdAt: 0 })),
    });
    seed(['url-encode']);
    const user = userEvent.setup();
    render(<UtilityPipelinePanel />);
    await user.click(screen.getByTestId('utility-pipeline-editor-eject'));
    expect(useSnippetsStore.getState().snippets).toHaveLength(5);
    expect(useUIStore.getState().statusNotice?.messageKey).toBe('upsell.freeCeilingReached');
    expect(useUIStore.getState().statusNoticeQueue).toEqual([]);
  });
});

describe('UtilityPipelinePanel, step controls', () => {
  const seed = (steps: Array<[string, Partial<PipelineStepV1>?]>, input = 'a b', extra: Partial<UtilityPipelineV1> = {}) => {
    const pipeline = { ...createBlankPipeline({ id: 'p1', name: 'demo' }), ...extra };
    steps.forEach(([utilityId, controls], index) =>
      pipeline.steps.push({ ...createBlankStep({ id: `s${index}`, utilityId } as Parameters<typeof createBlankStep>[0]), ...controls })
    );
    useUtilityPipelineStore.getState().createPipeline(pipeline);
    useUtilityPipelineStore.getState().setPipelineInput('p1', input);
  };
  const statuses = () => screen.getAllByTestId('utility-pipeline-result-row').map((row) => row.getAttribute('data-status'));
  const stored = () => useUtilityPipelineStore.getState().pipelines[0]!;

  beforeEach(() => {
    useUtilityPipelineStore.setState({ pendingRunPipelineId: null });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('toggles disable and breakpoint on a step, on and off', async () => {
    seed([['url-encode']]);
    const user = userEvent.setup();
    render(<UtilityPipelinePanel />);
    const disable = screen.getByTestId('utility-pipeline-step-disable');
    const breakpoint = screen.getByTestId('utility-pipeline-step-breakpoint');
    await user.click(disable);
    await user.click(breakpoint);
    expect(stored().steps[0]).toMatchObject({ disabled: true, breakpoint: true });
    expect(screen.getByTestId('utility-pipeline-step-disable').getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByTestId('utility-pipeline-step-row').className).toContain('border-accent');
    await user.click(screen.getByTestId('utility-pipeline-step-disable'));
    await user.click(screen.getByTestId('utility-pipeline-step-breakpoint'));
    expect(stored().steps[0]).not.toHaveProperty('disabled');
    expect(stored().steps[0]).not.toHaveProperty('breakpoint');
  });

  it('offers Send and Continue only where each one can act', () => {
    const made = { stepId: 's0', utilityId: 'url-encode', status: 'ok', output: 'a%20b', input: 'a b', durationMs: 1 };
    const held = { stepId: 's1', utilityId: 'url-decode', status: 'paused', durationMs: 0 };
    const props = { canSaveCapsule: false, onSaveCapsule: vi.fn(), onSendOutput: vi.fn(), onContinue: vi.fn() };
    const state = (phase: string, stepResults: unknown[]) => ({ phase, stepResults }) as unknown as PipelineRunState;
    const send = () => screen.queryByTestId('utility-pipeline-send');
    const resume = () => screen.queryByTestId('utility-pipeline-continue');

    const { rerender } = render(<UtilityPipelineResults {...props} runState={state('running', [made, held])} />);
    expect(send()).toBeNull();
    expect(resume()).toBeNull();
    rerender(<UtilityPipelineResults {...props} runState={state('settled', [made, held])} />);
    expect(send()).toBeNull();
    expect(resume()).not.toBeNull();
    // A breakpoint on the last step holds nothing back.
    rerender(<UtilityPipelineResults {...props} runState={state('settled', [made])} />);
    expect(send()).not.toBeNull();
    expect(resume()).toBeNull();
  });

  it('moves focus to the results before Continue unmounts', async () => {
    seed([['url-encode', { breakpoint: true }], ['url-decode']]);
    const user = userEvent.setup();
    render(<UtilityPipelinePanel />);
    await user.click(screen.getByTestId('utility-pipeline-editor-run'));
    await user.click(await screen.findByTestId('utility-pipeline-continue'));
    await waitFor(() => expect(statuses()).toEqual(['ok', 'ok']));
    expect(document.activeElement).toBe(screen.getByTestId('utility-pipeline-result'));
  });

  it('counts only the steps a Free snippet holds, and offers none with every step off', async () => {
    setFreeTier();
    useSnippetsStore.setState({ snippets: [] });
    useUIStore.setState({ statusNoticeQueue: [] });
    seed([['url-encode', { disabled: true }], ['url-decode'], ['url-encode'], ['url-decode']]);
    const user = userEvent.setup();
    const { unmount } = render(<UtilityPipelinePanel />);
    await user.click(screen.getByTestId('utility-pipeline-editor-eject'));
    expect(useUIStore.getState().statusNotice).toMatchObject({ messageKey: 'utilityPipeline.eject.savedFirst', values: { steps: 2 } });
    unmount();
    useUtilityPipelineStore.getState().updatePipeline('p1', {
      steps: stored().steps.map((step) => ({ ...step, disabled: true as const })),
    });
    render(<UtilityPipelinePanel />);
    expect((screen.getByTestId('utility-pipeline-editor-eject') as HTMLButtonElement).disabled).toBe(true);
  });

  it('runs nothing when every step is off', async () => {
    seed([['url-encode', { disabled: true }]], 'a b', { autoBake: true });
    const { rerender } = render(<UtilityPipelinePanel />);
    expect((screen.getByTestId('utility-pipeline-editor-run') as HTMLButtonElement).disabled).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 600));
    rerender(<UtilityPipelinePanel />);
    expect(screen.queryAllByTestId('utility-pipeline-result-row')).toHaveLength(0);
    expect(useUtilityPipelineStore.getState().isExecutingActive).toBe(false);
  });

  it('numbers a capsule failure by its recipe line, without the disabled steps', async () => {
    seed([['url-encode', { disabled: true }], ['url-encode'], ['jwt-decode']]);
    const user = userEvent.setup();
    render(<UtilityPipelinePanel />);
    await user.click(screen.getByTestId('utility-pipeline-editor-run'));
    await waitFor(() => expect(statuses()).toEqual(['disabled', 'ok', 'error']));
    await user.click(screen.getByTestId('pipeline-save-capsule'));
    await waitFor(() => expect(useExecutionHistoryStore.getState().entries.length).toBeGreaterThan(0));
    const capsule = useExecutionHistoryStore.getState().entries.at(-1)?.lastCapsule;
    expect(capsule?.result?.stderr).toMatch(/^#2 jwt-decode:/);
  });

  it('keeps the controls when a step changes utility', async () => {
    seed([['url-encode', { breakpoint: true }]]);
    const user = userEvent.setup();
    render(<UtilityPipelinePanel />);
    await user.selectOptions(screen.getByTestId('utility-pipeline-step-utility'), 'base64-encode');
    expect(stored().steps[0]).toMatchObject({ utilityId: 'base64-encode', breakpoint: true });
  });

  it('stops at a breakpoint, offers no capsule, and Continue runs the rest', async () => {
    seed([['url-encode', { breakpoint: true }], ['base64-encode', { breakpoint: true }], ['url-decode']]);
    const user = userEvent.setup();
    render(<UtilityPipelinePanel />);
    await user.click(screen.getByTestId('utility-pipeline-editor-run'));
    await waitFor(() => expect(statuses()).toEqual(['ok', 'paused', 'paused']));
    expect(screen.getByTestId('utility-pipeline-result-input').textContent).toBe('a b');
    expect((screen.getByTestId('pipeline-save-capsule') as HTMLButtonElement).disabled).toBe(true);

    await user.click(screen.getByTestId('utility-pipeline-continue'));
    await waitFor(() => expect(statuses()).toEqual(['ok', 'ok', 'paused']));
    expect(screen.getByTestId('utility-pipeline-result-input').textContent).toBe('a%20b');

    await user.click(screen.getByTestId('utility-pipeline-continue'));
    await waitFor(() => expect(statuses()).toEqual(['ok', 'ok', 'ok']));
    expect((screen.getByTestId('pipeline-save-capsule') as HTMLButtonElement).disabled).toBe(false);
    expect(stored().steps.filter((step) => step.breakpoint)).toHaveLength(2);
  });

  it('turns the verb into Continue while a breakpoint holds, with Run from the start in its menu', async () => {
    seed([['url-encode', { breakpoint: true }], ['url-decode']]);
    const user = userEvent.setup();
    render(<UtilityPipelinePanel />);
    const verb = () => screen.getByTestId('utility-pipeline-editor-run');
    expect(verb().getAttribute('data-verb')).toBe('run');
    expect(screen.queryByTestId('utility-pipeline-editor-run-menu')).toBeNull();

    await user.click(verb());
    await waitFor(() => expect(statuses()).toEqual(['ok', 'paused']));
    expect(verb().getAttribute('data-verb')).toBe('continue');
    expect(verb().textContent).toContain('Continue');

    useUtilityPipelineStore.getState().setPipelineInput('p1', 'x y');
    await user.click(screen.getByTestId('utility-pipeline-editor-run-menu'));
    await user.click(screen.getByTestId('utility-pipeline-editor-run-from-start'));
    await waitFor(() => expect(screen.getByTestId('utility-pipeline-result-input').textContent).toBe('x y'));
    expect(statuses()).toEqual(['ok', 'paused']);

    await user.click(verb());
    await waitFor(() => expect(statuses()).toEqual(['ok', 'ok']));
    expect(verb().getAttribute('data-verb')).toBe('run');
  });

  it('turns Continue off once every step of a held run is off', async () => {
    seed([['url-encode', { breakpoint: true }], ['url-decode']]);
    const user = userEvent.setup();
    render(<UtilityPipelinePanel />);
    await user.click(screen.getByTestId('utility-pipeline-editor-run'));
    await waitFor(() => expect(statuses()).toEqual(['ok', 'paused']));
    for (const toggle of screen.getAllByTestId('utility-pipeline-step-disable')) await user.click(toggle);
    const verb = screen.getByTestId('utility-pipeline-editor-run') as HTMLButtonElement;
    expect(verb.getAttribute('data-verb')).toBe('continue');
    expect(verb.disabled).toBe(true);
    expect((screen.getByTestId('utility-pipeline-editor-run-menu') as HTMLButtonElement).disabled).toBe(true);
  });

  it('keeps each step state in the results, not on the step cards', async () => {
    seed([['url-encode', { breakpoint: true }], ['url-decode'], ['jwt-decode', { disabled: true }]]);
    const user = userEvent.setup();
    render(<UtilityPipelinePanel />);
    await user.click(screen.getByTestId('utility-pipeline-editor-run'));
    await waitFor(() => expect(statuses()).toEqual(['ok', 'paused', 'disabled']));
    const cards = screen.getAllByTestId('utility-pipeline-step-row');
    for (const card of cards) {
      expect(card.textContent).not.toMatch(/Not run|Disabled|OK/);
    }
    const held = screen.getAllByTestId('utility-pipeline-result-row')[1]!;
    expect(held.textContent).toMatch(/paused/i);
  });

  it('shows a failure once, in the results', async () => {
    seed([['jwt-decode']]);
    const user = userEvent.setup();
    render(<UtilityPipelinePanel />);
    await user.click(screen.getByTestId('utility-pipeline-editor-run'));
    await waitFor(() => expect(statuses()).toEqual(['error']));
    const message = screen.getByTestId('utility-pipeline-result-error').textContent!;
    expect(screen.getByTestId('utility-pipeline-step-row').textContent).not.toContain(message);
  });

  it('reads a text adapter as text and a json adapter as an object', async () => {
    seed([['base64-decode'], ['json-format']], 'eyJhIjoxfQ==');
    const user = userEvent.setup();
    render(<UtilityPipelinePanel />);
    await user.click(screen.getByTestId('utility-pipeline-editor-run'));
    await waitFor(() => expect(statuses()).toEqual(['ok', 'ok']));
    const [decoded, formatted] = screen.getAllByTestId('utility-pipeline-result-answer');
    expect(decoded!.getAttribute('data-kind')).toBe('text');
    expect(decoded!.textContent).toContain('text·7');
    expect(formatted!.getAttribute('data-kind')).toBe('object');
    expect(formatted!.textContent).toContain('object·1');
    // Inline answers wrap instead of ending in an ellipsis.
    expect(formatted!.hasAttribute('data-one-line')).toBe(false);
  });

  it('sizes a long text answer by its whole output, not its head', () => {
    const output = 'x'.repeat(25_000);
    const made = { stepId: 's0', utilityId: 'base64-decode', status: 'ok', output, durationMs: 1 };
    render(
      <UtilityPipelineResults
        canSaveCapsule={false}
        onSaveCapsule={vi.fn()}
        onSendOutput={vi.fn()}
        onContinue={vi.fn()}
        runState={{ phase: 'settled', stepResults: [made] } as unknown as PipelineRunState}
      />
    );
    expect(screen.getByTestId('utility-pipeline-result-answer').textContent).toContain('text·25000');
  });

  it('records only the steps that ran in a capsule', async () => {
    seed([['url-encode', { disabled: true }], ['base64-encode']]);
    vi.mocked(buildPipelineCapsule).mockClear();
    const user = userEvent.setup();
    render(<UtilityPipelinePanel />);
    await user.click(screen.getByTestId('utility-pipeline-editor-run'));
    await waitFor(() => expect(statuses()).toEqual(['disabled', 'ok']));
    await user.click(screen.getByTestId('pipeline-save-capsule'));
    await waitFor(() => expect(vi.mocked(buildPipelineCapsule)).toHaveBeenCalled());
    expect(vi.mocked(buildPipelineCapsule).mock.calls[0]![0].steps.map((step) => step.utilityId)).toEqual(['base64-encode']);
  });

  it('leaves a disabled step out of the JavaScript export', async () => {
    useSnippetsStore.setState({ snippets: [] });
    seed([['url-encode', { disabled: true }], ['base64-encode']]);
    const user = userEvent.setup();
    render(<UtilityPipelinePanel />);
    await user.click(screen.getByTestId('utility-pipeline-editor-eject'));
    const code = useSnippetsStore.getState().snippets[0]!.code;
    expect(code).not.toContain('encodeURIComponent');
    expect(code).toContain('btoa');
  });

  it('does not run on an input change with auto-bake off', async () => {
    seed([['url-encode']]);
    render(<UtilityPipelinePanel />);
    fireEvent.change(screen.getByTestId('utility-pipeline-editor-input'), { target: { value: 'changed' } });
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(screen.queryAllByTestId('utility-pipeline-result-row')).toHaveLength(0);
  });

  it('auto-bake re-runs after a pause in typing, without telemetry, and saves with the recipe', async () => {
    seed([['url-encode']]);
    const user = userEvent.setup();
    render(<UtilityPipelinePanel />);
    await user.click(screen.getByTestId('utility-pipeline-auto-bake'));
    expect(stored().autoBake).toBe(true);
    await waitFor(() => expect(screen.getByTestId('utility-pipeline-result-output').textContent).toBe('a%20b'));
    fireEvent.change(screen.getByTestId('utility-pipeline-editor-input'), { target: { value: 'c d' } });
    await waitFor(() => expect(screen.getByTestId('utility-pipeline-result-output').textContent).toBe('c%20d'));
    expect(mockTrackEvent.mock.calls.filter(([name]) => name === 'utility.pipeline_executed')).toEqual([]);

    fireEvent.change(screen.getByTestId('utility-pipeline-editor-input'), { target: { value: '' } });
    await waitFor(() => expect(screen.queryAllByTestId('utility-pipeline-result-row')).toHaveLength(0));
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(screen.queryAllByTestId('utility-pipeline-result-row')).toHaveLength(0);

    await user.click(screen.getByTestId('utility-pipeline-auto-bake'));
    expect(stored().autoBake).toBeUndefined();
  });

  it('auto-bake re-runs when a step changes, and catches up with a change made during a run', async () => {
    seed([['url-encode']], 'a b', { autoBake: true });
    const user = userEvent.setup();
    render(<UtilityPipelinePanel />);
    await waitFor(() => expect(screen.getByTestId('utility-pipeline-result-output').textContent).toBe('a%20b'));
    await user.selectOptions(screen.getByTestId('utility-pipeline-step-utility'), 'base64-encode');
    await waitFor(() => expect(screen.getByTestId('utility-pipeline-result-output').textContent).toBe(btoa('a b')));
    useUtilityPipelineStore.getState().setIsExecutingActive(true);
    fireEvent.change(screen.getByTestId('utility-pipeline-editor-input'), { target: { value: 'later' } });
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(screen.getByTestId('utility-pipeline-result-output').textContent).toBe(btoa('a b'));
    act(() => useUtilityPipelineStore.getState().setIsExecutingActive(false));
    await waitFor(() => expect(screen.getByTestId('utility-pipeline-result-output').textContent).toBe(btoa('later')));
  });

  it('auto-bake interrupts a hung worker immediately when new input arrives and runs the new input', async () => {
    const runnerMod = await import('../../../src/renderer/runtime/utilityPipelineRunner');
    const realRun = runnerMod.runUtilityPipeline;
    const hungSignals: AbortSignal[] = [];
    const spy = vi.spyOn(runnerMod, 'runUtilityPipeline').mockImplementation(async (opts) => {
      if (opts.input === 'hang-me') {
        if (opts.signal) hungSignals.push(opts.signal);
        return await new Promise((resolve) => {
          opts.signal?.addEventListener(
            'abort',
            () =>
              resolve({
                status: 'all-failed',
                results: [
                  {
                    stepId: 's0',
                    utilityId: 'url-encode',
                    status: 'timeout',
                    durationMs: 0,
                  },
                ],
                durationMs: 0,
              }),
            { once: true }
          );
        });
      }
      return realRun(opts);
    });

    try {
      seed([['url-encode']], 'hang-me', { autoBake: true });
      render(<UtilityPipelinePanel />);
      await waitFor(() => expect(hungSignals).toHaveLength(1));
      expect(hungSignals[0]!.aborted).toBe(false);

      fireEvent.change(screen.getByTestId('utility-pipeline-editor-input'), {
        target: { value: 'rescued value' },
      });
      await waitFor(() => expect(hungSignals[0]!.aborted).toBe(true));
      await waitFor(() =>
        expect(screen.getByTestId('utility-pipeline-result-output').textContent).toBe(
          'rescued%20value'
        )
      );
    } finally {
      spy.mockRestore();
    }
  });

  it('auto-bake runs once per change, not in a loop', async () => {
    seed([['uuid']], 'a b', { autoBake: true });
    render(<UtilityPipelinePanel />);
    await waitFor(() => expect(screen.getByTestId('utility-pipeline-result-output').textContent).not.toBe(''));
    const first = screen.getByTestId('utility-pipeline-result-output').textContent;
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    expect(screen.getByTestId('utility-pipeline-result-output').textContent).toBe(first);
  });

  it('auto-bake runs only what Free runs', async () => {
    setFreeTier();
    seed([['url-encode'], ['url-decode'], ['url-encode'], ['base64-encode']], 'a b', { autoBake: true });
    render(<UtilityPipelinePanel />);
    await waitFor(() => expect(statuses()).toEqual(['ok', 'ok', 'ok']));
  });

  const byUtility = (testId: string, utilityId: string) =>
    screen.queryAllByTestId(testId).find((element) => element.dataset.utilityId === utilityId);
  const sendTo = async (user: ReturnType<typeof userEvent.setup>, utilityId: string) => {
    await screen.findAllByTestId('utility-pipeline-send-card');
    const card = byUtility('utility-pipeline-send-card', utilityId);
    if (card) return user.click(card);
    await user.click(screen.getByTestId('utility-pipeline-send-more'));
    await user.click(byUtility('utility-pipeline-send-option', utilityId)!);
  };

  it('sends the last output to a new step right after the step that made it, and runs', async () => {
    seed([['url-encode'], ['url-decode', { disabled: true }]]);
    const user = userEvent.setup();
    render(<UtilityPipelinePanel />);
    await user.click(screen.getByTestId('utility-pipeline-editor-run'));
    await waitFor(() => expect(statuses()).toEqual(['ok', 'disabled']));
    await sendTo(user, 'hash');
    expect(stored().steps.map((step) => step.utilityId)).toEqual(['url-encode', 'hash', 'url-decode']);
    await waitFor(() => expect(statuses()).toEqual(['ok', 'ok', 'disabled']));
    expect(useUtilityPipelineStore.getState().pendingRunPipelineId).toBeNull();
  });

  it('reaches every other adapter from the keyboard through +N', async () => {
    seed([['url-encode']]);
    const user = userEvent.setup();
    render(<UtilityPipelinePanel />);
    await user.click(screen.getByTestId('utility-pipeline-editor-run'));
    const cards = await screen.findAllByTestId('utility-pipeline-send-card');
    const more = screen.getByTestId('utility-pipeline-send-more');
    more.focus();
    await user.keyboard('{Enter}');
    const options = await screen.findAllByTestId('utility-pipeline-send-option');
    // Every adapter but url-encode, which made the output.
    expect(cards.length + options.length).toBe(UTILITY_ADAPTER_IDS.length - 1);
    expect(options.map((option) => option.dataset.utilityId)).not.toContain('url-encode');
    expect(more.textContent).toBe(`+${options.length}`);
    await waitFor(() => expect(document.activeElement).toBe(options[0]));
    await user.keyboard('{ArrowDown}');
    expect(document.activeElement).toBe(options[1]);
    await user.keyboard('{Escape}');
    expect(screen.queryByTestId('utility-pipeline-send-menu')).toBeNull();
    expect(document.activeElement).toBe(more);
    expect(stored().steps).toHaveLength(1);
  });

  it('refuses a Send past the Free step limit, as that step would never run', async () => {
    setFreeTier();
    seed([['url-encode'], ['url-decode'], ['url-encode']]);
    const user = userEvent.setup();
    render(<UtilityPipelinePanel />);
    await user.click(screen.getByTestId('utility-pipeline-editor-run'));
    await waitFor(() => expect(statuses()).toEqual(['ok', 'ok', 'ok']));
    await sendTo(user, 'hash');
    expect(stored().steps).toHaveLength(3);
    expect(useUIStore.getState().statusNotice?.messageKey).toBe('upsell.freeCeilingReached');
  });

  it('appends a Send whose source step was deleted after the run', async () => {
    seed([['url-encode'], ['url-decode']]);
    const user = userEvent.setup();
    render(<UtilityPipelinePanel />);
    await user.click(screen.getByTestId('utility-pipeline-editor-run'));
    await waitFor(() => expect(statuses()).toEqual(['ok', 'ok']));
    await user.click(screen.getAllByTestId('utility-pipeline-step-delete')[1]!);
    await sendTo(user, 'hash');
    expect(stored().steps.map((step) => step.utilityId)).toEqual(['url-encode', 'hash']);
  });

  it('ranks cards by the output shape and previews them, never offering the step that made it', async () => {
    seed([['base64-decode']], btoa('{"a":1,"b":2}'));
    const user = userEvent.setup();
    render(<UtilityPipelinePanel />);
    await user.click(screen.getByTestId('utility-pipeline-editor-run'));
    // JSON output: minify hands the compact value back unchanged, so format takes its place.
    await waitFor(() =>
      expect(screen.queryAllByTestId('utility-pipeline-send-card').map((card) => card.dataset.utilityId)).toEqual([
        'hash',
        'base64-encode',
        'json-format',
      ])
    );
    const format = byUtility('utility-pipeline-send-card', 'json-format')!;
    expect(format.textContent).toContain('object·2');
    expect(byUtility('utility-pipeline-send-card', 'hash')!.textContent).toContain('Hash · SHA-256');
    await user.click(format);
    expect(stored().steps.map((step) => step.utilityId)).toEqual(['base64-decode', 'json-format']);
    await waitFor(() => expect(statuses()).toEqual(['ok', 'ok']));
  });

  it('shows how long each step that ran took', async () => {
    seed([['url-encode'], ['url-decode', { disabled: true }]]);
    const user = userEvent.setup();
    render(<UtilityPipelinePanel />);
    await user.click(screen.getByTestId('utility-pipeline-editor-run'));
    await waitFor(() => expect(statuses()).toEqual(['ok', 'disabled']));
    const times = screen.getAllByTestId('utility-pipeline-result-time');
    expect(times).toHaveLength(1);
    expect(times[0]!.textContent).toMatch(/^(<1|\d+) ms$/);
  });

  it('names no source over an empty input, as an imported recipe arrives', () => {
    seed([['url-encode']], '');
    useUtilityPipelineStore.getState().updatePipeline('p1', { sourceToolId: 'jwt' });
    render(<UtilityPipelinePanel />);
    expect(screen.queryByTestId('utility-pipeline-input-source')).toBeNull();
  });

  it('names the tool its input came from until the input is edited', async () => {
    seed([['url-encode']], 'a b');
    // Seeding writes the input, which drops a source, so the source comes after it.
    useUtilityPipelineStore.getState().updatePipeline('p1', { sourceToolId: 'jwt' });
    const user = userEvent.setup();
    render(<UtilityPipelinePanel />);
    expect(screen.getByTestId('utility-pipeline-input-source').textContent).toBe('from JWT Debugger');
    await user.type(screen.getByTestId('utility-pipeline-editor-input'), 'c');
    expect(screen.queryByTestId('utility-pipeline-input-source')).toBeNull();
    expect(stored().sourceToolId).toBeUndefined();
  });

  it('leaves a Send for another pipeline waiting', async () => {
    seed([['url-encode']]);
    useUtilityPipelineStore.getState().setPendingRunPipelineId('elsewhere');
    render(<UtilityPipelinePanel />);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(screen.queryAllByTestId('utility-pipeline-result-row')).toHaveLength(0);
    expect(useUtilityPipelineStore.getState().pendingRunPipelineId).toBe('elsewhere');
  });

  it('runs a pipeline a Send created elsewhere once it is on screen', async () => {
    seed([['url-encode']]);
    useUtilityPipelineStore.getState().setPendingRunPipelineId('p1');
    render(<UtilityPipelinePanel />);
    await waitFor(() => expect(statuses()).toEqual(['ok']));
    expect(useUtilityPipelineStore.getState().pendingRunPipelineId).toBeNull();
    expect(mockTrackEvent.mock.calls.filter(([name]) => name === 'utility.pipeline_executed')).toHaveLength(1);
  });

  it('runs a sent pipeline once under StrictMode, whose remount aborts the first run', async () => {
    seed([['url-encode']]);
    useUtilityPipelineStore.getState().setPendingRunPipelineId('p1');
    render(
      <StrictMode>
        <UtilityPipelinePanel />
      </StrictMode>
    );
    await waitFor(() => expect(statuses()).toEqual(['ok']));
    expect(useUtilityPipelineStore.getState().pendingRunPipelineId).toBeNull();
    expect(mockTrackEvent.mock.calls.filter(([name]) => name === 'utility.pipeline_executed')).toHaveLength(1);
  });

  it('clears isExecutingActive when switching pipelines mid-run and re-runs auto-bake after toggle cancel', async () => {
    const runnerMod = await import('../../../src/renderer/runtime/utilityPipelineRunner');
    const originalRun = runnerMod.runUtilityPipeline;
    let shouldHang = true;
    let hungRequests = 0;
    const spy = vi.spyOn(runnerMod, 'runUtilityPipeline').mockImplementation(async (opts) => {
      if (opts.input === 'hang-me' && shouldHang) {
        hungRequests += 1;
        return await new Promise((resolve) => {
          opts.signal?.addEventListener(
            'abort',
            () => resolve({ status: 'all-failed', results: [], durationMs: 0 }),
            { once: true }
          );
        });
      }
      return originalRun(opts);
    });
    try {
      seed([['url-encode']], 'hang-me', { autoBake: true });
      const p2 = createBlankPipeline({ id: 'p2', name: 'Second' });
      p2.steps.push(createBlankStep({ id: 'p2-s1', utilityId: 'url-encode' }));
      useUtilityPipelineStore.getState().createPipeline(p2);
      useUtilityPipelineStore.getState().setPipelineInput('p2', 'ok value');
      useUtilityPipelineStore.getState().setActivePipeline('p1');

      const user = userEvent.setup();
      render(<UtilityPipelinePanel />);
      await waitFor(() => expect(hungRequests).toBe(1));
      expect(useUtilityPipelineStore.getState().isExecutingActive).toBe(true);

      // Toggling auto-bake off cancels the hung auto run; toggling it back on must re-run (not stall on lastRunRef).
      await user.click(screen.getByTestId('utility-pipeline-auto-bake'));
      expect(useUtilityPipelineStore.getState().isExecutingActive).toBe(false);
      shouldHang = false;
      await user.click(screen.getByTestId('utility-pipeline-auto-bake'));
      await waitFor(() => expect(statuses()).toEqual(['ok']));

      // Switching activePipelineId mid-execution must also release isExecutingActive.
      await user.click(screen.getByTestId('utility-pipeline-auto-bake'));
      shouldHang = true;
      await user.click(screen.getByTestId('utility-pipeline-editor-run'));
      await waitFor(() => expect(useUtilityPipelineStore.getState().isExecutingActive).toBe(true));

      useUtilityPipelineStore.getState().setActivePipeline('p2');
      await waitFor(() => expect(useUtilityPipelineStore.getState().isExecutingActive).toBe(false));
      await user.click(screen.getByTestId('utility-pipeline-editor-run'));
      await waitFor(() => expect(statuses()).toEqual(['ok']));
    } finally {
      spy.mockRestore();
    }
  });

  it('keeps a newer auto-bake run cancellable when an older run settles late', async () => {
    const runnerMod = await import('../../../src/renderer/runtime/utilityPipelineRunner');
    let settleStale: (() => void) | undefined;
    const hungSignals: AbortSignal[] = [];
    const spy = vi.spyOn(runnerMod, 'runUtilityPipeline').mockImplementation(async (opts) => {
      if (opts.input === 'ignores-abort') {
        // Like the inline fallback, this run settles only when it finishes, not on abort.
        return await new Promise((resolve) => {
          settleStale = () => resolve({ status: 'all-failed', results: [], durationMs: 0 });
        });
      }
      if (opts.signal) hungSignals.push(opts.signal);
      return await new Promise((resolve) => {
        opts.signal?.addEventListener(
          'abort',
          () => resolve({ status: 'all-failed', results: [], durationMs: 0 }),
          { once: true }
        );
      });
    });
    try {
      seed([['url-encode']], 'ignores-abort', { autoBake: true });
      const p2 = { ...createBlankPipeline({ id: 'p2', name: 'Second' }), autoBake: true as const };
      p2.steps.push(createBlankStep({ id: 'p2-s1', utilityId: 'url-encode' }));
      useUtilityPipelineStore.getState().createPipeline(p2);
      useUtilityPipelineStore.getState().setPipelineInput('p2', 'hang-me');
      useUtilityPipelineStore.getState().setActivePipeline('p1');

      render(<UtilityPipelinePanel />);
      await waitFor(() => expect(settleStale).toBeDefined());
      act(() => useUtilityPipelineStore.getState().setActivePipeline('p2'));
      await waitFor(() => expect(hungSignals).toHaveLength(1));

      await act(async () => settleStale?.());
      expect(useUtilityPipelineStore.getState().isExecutingActive).toBe(true);

      fireEvent.click(screen.getByTestId('utility-pipeline-auto-bake'));
      expect(hungSignals[0]!.aborted).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });
});

describe('UtilityPipelinePanel', () => {
  it('runs only the first three steps on Free with Pro in context', async () => {
    setFreeTier();
    try {
      const pipeline = createBlankPipeline({ id: 'p1', name: 'demo' });
      for (const [id, utilityId] of [['s1', 'base64-encode'], ['s2', 'base64-decode'], ['s3', 'base64-encode'], ['s4', 'base64-decode']] as const) {
        pipeline.steps.push(createBlankStep({ id, utilityId }));
      }
      useUtilityPipelineStore.getState().createPipeline(pipeline);
      useUtilityPipelineStore.getState().setPipelineInput('p1', 'hi');
      const user = userEvent.setup();
      render(<UtilityPipelinePanel />);
      expect(screen.queryByTestId('utility-pipeline-locked')).toBeNull();
      expect(screen.getAllByTestId('utility-pipeline-step-beyond')).toHaveLength(1);
      expect(screen.getByTestId('utility-pipeline-free-slice').textContent).toContain('Free runs the first 3 steps');
      await user.click(screen.getByTestId('utility-pipeline-editor-run'));
      await waitFor(() => expect(useAnnouncerStore.getState().message).toContain('of 3 steps'));
      expect(screen.getAllByTestId('utility-pipeline-result-row')).toHaveLength(3);
      // The capsule records only the steps that ran.
      await user.click(screen.getByTestId('pipeline-save-capsule'));
      await waitFor(() => expect(vi.mocked(buildPipelineCapsule)).toHaveBeenCalled());
      expect(vi.mocked(buildPipelineCapsule).mock.lastCall?.[0].steps.map(step => step.id)).toEqual(['s1', 's2', 's3']);
    } finally {
    }
  });

  it('renders the empty state when no pipeline is selected', () => {
    render(<UtilityPipelinePanel />);
    expect(screen.getByTestId('utility-pipeline-panel')).toBeTruthy();
    expect(screen.getByText(/no pipelines yet/i)).toBeTruthy();
  });

  it('import panel: Escape dismisses it, returns focus to the trigger, and does not bubble (accessibility pass)', async () => {
    const user = userEvent.setup();
    // Stands in for the Developer Utilities overlay's own Escape handler.
    const parentKeyDown = vi.fn();
    render(
      <div onKeyDown={parentKeyDown}>
        <UtilityPipelinePanel />
      </div>
    );

    const trigger = screen.getByTestId('utility-pipeline-list-import');
    await user.click(trigger);
    const textarea = await screen.findByTestId('utility-pipeline-import-textarea');
    await waitFor(() => expect(document.activeElement).toBe(textarea));

    await user.keyboard('{Escape}');
    await waitFor(() =>
      expect(screen.queryByTestId('utility-pipeline-import-panel')).toBeNull()
    );
    // Focus returns to the trigger, not the document body.
    expect(document.activeElement).toBe(trigger);
    // stopPropagation kept the overlay above from closing on the same Esc.
    expect(parentKeyDown).not.toHaveBeenCalled();
  });

  it('keeps a malformed recipe available to correct, then imports all corrected steps', async () => {
    const user = userEvent.setup();
    const existing = createBlankPipeline({ id: 'existing', name: 'Saved recipe' });
    useUtilityPipelineStore.getState().createPipeline(existing);
    render(<UtilityPipelinePanel />);
    await user.click(screen.getByTestId('utility-pipeline-list-import'));
    const textarea = await screen.findByTestId('utility-pipeline-import-textarea');
    const incoming = {
      ...createBlankPipeline({ id: 'incoming', name: 'Incoming recipe' }),
      steps: [
        createBlankStep({ id: 'decode', utilityId: 'base64-decode' }),
        { id: 'format', utilityId: 'json-format' },
      ],
    };
    const json = JSON.stringify(incoming);
    fireEvent.change(textarea, { target: { value: json } });
    await user.click(screen.getByTestId('utility-pipeline-import-confirm'));

    expect(screen.getByTestId('utility-pipeline-import-error').textContent).toContain(
      'The pipeline shape is invalid.'
    );
    expect(screen.getByTestId('utility-pipeline-import-error').textContent).toContain(
      'step 2 is malformed'
    );
    expect((textarea as HTMLTextAreaElement).value).toBe(json);
    expect(useUtilityPipelineStore.getState().pipelines).toEqual([existing]);
    expect(useUtilityPipelineStore.getState().activePipelineId).toBe(existing.id);

    incoming.steps[1] = createBlankStep({ id: 'format', utilityId: 'json-format' });
    fireEvent.change(textarea, { target: { value: JSON.stringify(incoming) } });
    await user.click(screen.getByTestId('utility-pipeline-import-confirm'));
    expect(screen.queryByTestId('utility-pipeline-import-panel')).toBeNull();
    expect(
      useUtilityPipelineStore.getState().pipelines.find((entry) => entry.id === 'incoming')?.steps
    ).toEqual(incoming.steps);
    expect(useUtilityPipelineStore.getState().activePipelineId).toBe('incoming');
  });

  it('shows the template gallery in the empty state ', () => {
    render(<UtilityPipelinePanel />);
    expect(screen.getByTestId('pipeline-template-gallery')).toBeTruthy();
    // One card per catalog template (9, including
    // the inspect-hidden-chars starter).
    expect(screen.getAllByTestId('pipeline-template-card')).toHaveLength(9);
  });

  it('Use template creates + selects a pipeline, seeds the sample input, fires telemetry', async () => {
    const user = userEvent.setup();
    render(<UtilityPipelinePanel />);
    const useBtn = document.querySelector(
      '[data-testid="pipeline-template-use"][data-template-id="slugify"]'
    ) as HTMLButtonElement;
    expect(useBtn).toBeTruthy();
    await user.click(useBtn);

    await waitFor(() => {
      expect(useUtilityPipelineStore.getState().pipelines).toHaveLength(1);
    });
    const state = useUtilityPipelineStore.getState();
    const created = state.pipelines[0]!;
    expect(state.activePipelineId).toBe(created.id);
    expect(created.steps.map((s) => s.utilityId)).toEqual(['slugify']);
    expect(created.steps[0]!.options).toEqual({
      separator: 'hyphen',
      lowercase: true,
    });
    // The sample input is seeded so the pipeline is runnable.
    expect(state.inputsByPipelineId[created.id] ?? '').toBe('Hello World Example');
    // Adoption telemetry with the curated template id.
    expect(mockTrackEvent).toHaveBeenCalledWith('utility.pipeline_template_used', {
      templateId: 'slugify',
    });
  });

  it('creates a pipeline via the New button', async () => {
    const user = userEvent.setup();
    render(<UtilityPipelinePanel />);
    await user.click(screen.getByTestId('utility-pipeline-list-create'));
    await waitFor(() => {
      expect(useUtilityPipelineStore.getState().pipelines).toHaveLength(1);
    });
    expect(screen.getByTestId('utility-pipeline-editor-add-step')).toBeTruthy();
  });

  it('adds + runs a 2-step pipeline (Base64 decode → JSON format)', async () => {
    // Seed a ready-to-run pipeline directly so we skip the dropdown
    // selection ceremony in the test.
    const pipeline = createBlankPipeline({ id: 'p1', name: 'demo' });
    pipeline.steps.push(createBlankStep({ id: 's1', utilityId: 'base64-decode' }));
    pipeline.steps.push(createBlankStep({ id: 's2', utilityId: 'json-format' }));
    useUtilityPipelineStore.getState().createPipeline(pipeline);
    useUtilityPipelineStore.getState().setPipelineInput('p1', 'eyJhIjoxfQ==');

    const user = userEvent.setup();
    render(<UtilityPipelinePanel />);
    await user.click(screen.getByTestId('utility-pipeline-editor-run'));

    await waitFor(() => {
      const rows = screen.getAllByTestId('utility-pipeline-result-row');
      expect(rows).toHaveLength(2);
    });
    const outputs = screen
      .getAllByTestId('utility-pipeline-result-output')
      .map(el => el.textContent ?? '');
    expect(outputs[0]).toContain('{"a":1}');
    expect(outputs[1]).toContain('"a": 1');

    // accessibility pass — the run result is announced to screen readers.
    expect(useAnnouncerStore.getState().message).toContain('2 of 2 steps succeeded');
  });

  it('renders all URL query names and repeated values after running the parser pipeline', async () => {
    const pipeline = createBlankPipeline({ id: 'url-query', name: 'Parse URL' });
    pipeline.steps.push(createBlankStep({ id: 'parse', utilityId: 'url-parse' }));
    useUtilityPipelineStore.getState().createPipeline(pipeline);
    useUtilityPipelineStore.getState().setPipelineInput(
      pipeline.id,
      'https://example.com/?__proto__=first&__proto__=second&constructor=value'
    );
    const user = userEvent.setup();
    render(<UtilityPipelinePanel />);
    await user.click(screen.getByTestId('utility-pipeline-editor-run'));
    const output = await screen.findByTestId('utility-pipeline-result-output');
    expect(JSON.parse(output.textContent ?? '').searchParams).toEqual({
      ['__proto__']: ['first', 'second'],
      constructor: 'value',
    });
  });

  it('cascades skipped status when an upstream step fails', async () => {
    const pipeline = createBlankPipeline({ id: 'p1' });
    pipeline.steps.push(createBlankStep({ id: 's1', utilityId: 'json-format' }));
    pipeline.steps.push(createBlankStep({ id: 's2', utilityId: 'base64-encode' }));
    useUtilityPipelineStore.getState().createPipeline(pipeline);
    useUtilityPipelineStore.getState().setPipelineInput('p1', 'not-json');

    const user = userEvent.setup();
    render(<UtilityPipelinePanel />);
    await user.click(screen.getByTestId('utility-pipeline-editor-run'));

    await waitFor(() => {
      const rows = screen.getAllByTestId('utility-pipeline-result-row');
      expect(rows).toHaveLength(2);
      expect(rows[0]?.getAttribute('data-status')).toBe('error');
      expect(rows[1]?.getAttribute('data-status')).toBe('skipped');
    });
  });

  it('disables Run when the active pipeline has zero steps', async () => {
    const pipeline = createBlankPipeline({ id: 'p1', name: 'empty' });
    useUtilityPipelineStore.getState().createPipeline(pipeline);
    render(<UtilityPipelinePanel />);
    const runBtn = screen.getByTestId('utility-pipeline-editor-run') as HTMLButtonElement;
    expect(runBtn.disabled).toBe(true);
  });

  it('renames the active pipeline inline', async () => {
    const pipeline = createBlankPipeline({ id: 'p1', name: 'old-name' });
    useUtilityPipelineStore.getState().createPipeline(pipeline);
    const user = userEvent.setup();
    render(<UtilityPipelinePanel />);
    const nameInput = screen.getByTestId('utility-pipeline-list-name') as HTMLInputElement;
    await user.clear(nameInput);
    await user.type(nameInput, 'renamed pipeline');
    await waitFor(() => {
      expect(useUtilityPipelineStore.getState().pipelines[0]?.name).toBe('renamed pipeline');
    });
  });

  it('selects a pipeline when its name input is focused (accessibility pass)', async () => {
    useUtilityPipelineStore.getState().createPipeline(
      createBlankPipeline({ id: 'p1', name: 'first' })
    );
    useUtilityPipelineStore.getState().createPipeline(
      createBlankPipeline({ id: 'p2', name: 'second' })
    );
    const user = userEvent.setup();
    render(<UtilityPipelinePanel />);

    const inputs = screen.getAllByTestId(
      'utility-pipeline-list-name'
    ) as HTMLInputElement[];
    const firstInput = inputs.find((i) => i.value === 'first')!;
    const secondInput = inputs.find((i) => i.value === 'second')!;

    // Focus follows selection: focusing a row's name input activates it.
    await user.click(secondInput);
    await waitFor(() => {
      expect(useUtilityPipelineStore.getState().activePipelineId).toBe('p2');
    });
    await user.click(firstInput);
    await waitFor(() => {
      expect(useUtilityPipelineStore.getState().activePipelineId).toBe('p1');
    });
  });

  it('deletes a pipeline only after the ConfirmDialog is confirmed (accessibility pass)', async () => {
    const pipeline = createBlankPipeline({ id: 'p1', name: 'doomed' });
    useUtilityPipelineStore.getState().createPipeline(pipeline);
    const user = userEvent.setup();
    render(<UtilityPipelinePanel />);

    await user.click(screen.getByTestId('utility-pipeline-list-delete'));

    // The native window.confirm is gone; a ConfirmDialog gates the delete.
    expect(screen.getByTestId('utility-pipeline-delete-confirm')).toBeTruthy();
    expect(useUtilityPipelineStore.getState().pipelines).toHaveLength(1);

    // Cancel aborts with no mutation.
    await user.click(screen.getByTestId('utility-pipeline-delete-confirm-cancel'));
    expect(useUtilityPipelineStore.getState().pipelines).toHaveLength(1);
    expect(screen.queryByTestId('utility-pipeline-delete-confirm')).toBeNull();

    // Re-open and confirm — the pipeline is deleted.
    await user.click(screen.getByTestId('utility-pipeline-list-delete'));
    await user.click(screen.getByTestId('utility-pipeline-delete-confirm-confirm'));
    await waitFor(() => {
      expect(useUtilityPipelineStore.getState().pipelines).toHaveLength(0);
    });
  });

  it('reveals the hover-only row actions for keyboard users and rings them (accessibility pass)', () => {
    const pipeline = createBlankPipeline({ id: 'p1', name: 'one' });
    useUtilityPipelineStore.getState().createPipeline(pipeline);
    render(<UtilityPipelinePanel />);

    // accessibility pass — the row is no longer a button; the name input is the
    // focusable selection affordance and carries the focus ring.
    const row = screen.getByTestId('utility-pipeline-list-row');
    expect(row.getAttribute('role')).toBeNull();
    expect(row.getAttribute('tabindex')).toBeNull();
    expect(screen.getByTestId('utility-pipeline-list-name').className).toContain(
      'focus-ring'
    );

    for (const testId of [
      'utility-pipeline-list-duplicate',
      'utility-pipeline-list-delete',
    ]) {
      const button = screen.getByTestId(testId);
      expect(button.className).toContain('focus-ring');
      // Hover-only actions must also surface when a keyboard user focuses
      // into the row, otherwise they are invisible to Tab navigation.
      expect(button.className).toContain('group-focus-within:opacity-100');
      expect(button.className).toContain('focus-visible:opacity-100');
    }
  });

  it('keeps every bespoke panel action on the shared focus-ring contract', async () => {
    const user = userEvent.setup();
    const pipeline = createBlankPipeline({ id: 'p1', name: 'one' });
    pipeline.steps.push(createBlankStep({ id: 's1', utilityId: 'json-format' }));
    useUtilityPipelineStore.getState().createPipeline(pipeline);
    render(<UtilityPipelinePanel />);

    for (const testId of [
      'utility-pipeline-list-import',
      'utility-pipeline-list-export',
      'utility-pipeline-list-templates',
      'utility-pipeline-list-create',
      'utility-pipeline-editor-add-step',
      'pipeline-save-capsule',
    ]) {
      expect(screen.getByTestId(testId).className).toContain('focus-ring');
    }
    // The run verb wears the Run control's ring instead.
    expect(screen.getByTestId('utility-pipeline-editor-run').className).toContain('action-pill-run');

    await user.click(screen.getByTestId('utility-pipeline-list-import'));
    expect(screen.getByTestId('utility-pipeline-import-cancel').className).toContain(
      'focus-ring'
    );
    expect(screen.getByTestId('utility-pipeline-import-confirm').className).toContain(
      'focus-ring'
    );
  });

  // Explicit Save-as-capsule button.
  it('disables Save-as-capsule before a run completes', async () => {
    const pipeline = createBlankPipeline({ id: 'p1', name: 'demo' });
    pipeline.steps.push(createBlankStep({ id: 's1', utilityId: 'json-format' }));
    useUtilityPipelineStore.getState().createPipeline(pipeline);
    useUtilityPipelineStore.getState().setPipelineInput('p1', '{"a":1}');

    render(<UtilityPipelinePanel />);
    const saveBtn = screen.getByTestId('pipeline-save-capsule') as HTMLButtonElement;
    expect(saveBtn.disabled).toBe(true);
  });

  it('records a pipeline capsule + fires capsule.exported on Save-as-capsule', async () => {
    const pipeline = createBlankPipeline({ id: 'p1', name: 'demo' });
    pipeline.steps.push(createBlankStep({ id: 's1', utilityId: 'json-format' }));
    useUtilityPipelineStore.getState().createPipeline(pipeline);
    useUtilityPipelineStore.getState().setPipelineInput('p1', '{"a":1}');

    const user = userEvent.setup();
    render(<UtilityPipelinePanel />);

    // The run is NOT auto-recorded — nothing in the history ring yet.
    await user.click(screen.getByTestId('utility-pipeline-editor-run'));
    await waitFor(() => {
      const saveBtn = screen.getByTestId('pipeline-save-capsule') as HTMLButtonElement;
      expect(saveBtn.disabled).toBe(false);
    });
    expect(useExecutionHistoryStore.getState().latestCapsule()).toBeNull();

    // Explicit click records the capsule into the history ring.
    await user.click(screen.getByTestId('pipeline-save-capsule'));
    await waitFor(() => {
      const capsule = useExecutionHistoryStore.getState().latestCapsule();
      expect(capsule?.tab.language).toBe('pipeline');
      expect(capsule?.environment.runner).toBe('utility-pipeline');
    });

    // …and fires the widened capsule.exported trigger.
    const exportCall = mockTrackEvent.mock.calls.find(
      call => call[0] === 'capsule.exported'
    );
    expect(exportCall).toBeDefined();
    expect((exportCall![1] as { trigger?: string }).trigger).toBe('pipeline-run');

    // The run row carries a success status + a toast confirmed the save.
    expect(useExecutionHistoryStore.getState().entries[0]?.status).toBe('ok');
    expect(useUIStore.getState().statusNotice?.messageKey).toBe('pipeline.capsule.saved');
  });

  it('labels the pipeline capsule desktop when the preload reports an OS platform', async () => {
    const pipeline = createBlankPipeline({ id: 'p1', name: 'demo' });
    pipeline.steps.push(createBlankStep({ id: 's1', utilityId: 'json-format' }));
    useUtilityPipelineStore.getState().createPipeline(pipeline);
    useUtilityPipelineStore.getState().setPipelineInput('p1', '{"a":1}');
    (window as unknown as { lingua?: unknown }).lingua = { platform: 'linux' };
    try {
      const user = userEvent.setup();
      render(<UtilityPipelinePanel />);
      await user.click(screen.getByTestId('utility-pipeline-editor-run'));
      await waitFor(() => {
        const saveBtn = screen.getByTestId('pipeline-save-capsule') as HTMLButtonElement;
        expect(saveBtn.disabled).toBe(false);
      });
      await user.click(screen.getByTestId('pipeline-save-capsule'));
      await waitFor(() => {
        expect(
          useExecutionHistoryStore.getState().latestCapsule()?.environment.platform
        ).toBe('desktop');
      });
    } finally {
      delete (window as unknown as { lingua?: unknown }).lingua;
    }
  });

  it('saves the exact settled run as a capsule even after the input changes', async () => {
    const pipeline = createBlankPipeline({ id: 'p1', name: 'demo' });
    pipeline.steps.push(createBlankStep({ id: 's1', utilityId: 'json-format' }));
    useUtilityPipelineStore.getState().createPipeline(pipeline);
    useUtilityPipelineStore.getState().setPipelineInput('p1', '{"a":1}');

    const user = userEvent.setup();
    render(<UtilityPipelinePanel />);

    await user.click(screen.getByTestId('utility-pipeline-editor-run'));
    await waitFor(() => {
      const saveBtn = screen.getByTestId('pipeline-save-capsule') as HTMLButtonElement;
      expect(saveBtn.disabled).toBe(false);
    });

    const input = screen.getByTestId('utility-pipeline-editor-input') as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: '{"changed":true}' } });
    await user.click(screen.getByTestId('pipeline-save-capsule'));

    await waitFor(() => {
      const capsule = useExecutionHistoryStore.getState().latestCapsule();
      expect(capsule?.input.stdin).toBe('{"a":1}');
      expect(capsule?.input.stdin).not.toBe('{"changed":true}');
      expect(capsule?.result.stdout).toContain('"a": 1');
    });
  });

  it('shows an error toast and records nothing when the capsule build fails', async () => {
    // Force the pure-crypto capsule build to throw for this one save.
    vi.mocked(buildPipelineCapsule).mockRejectedValueOnce(new Error('crypto unavailable'));

    const pipeline = createBlankPipeline({ id: 'p1', name: 'demo' });
    pipeline.steps.push(createBlankStep({ id: 's1', utilityId: 'json-format' }));
    useUtilityPipelineStore.getState().createPipeline(pipeline);
    useUtilityPipelineStore.getState().setPipelineInput('p1', '{"a":1}');

    const user = userEvent.setup();
    render(<UtilityPipelinePanel />);

    await user.click(screen.getByTestId('utility-pipeline-editor-run'));
    await waitFor(() => {
      const saveBtn = screen.getByTestId('pipeline-save-capsule') as HTMLButtonElement;
      expect(saveBtn.disabled).toBe(false);
    });

    await user.click(screen.getByTestId('pipeline-save-capsule'));

    // The failed build surfaces the error toast…
    await waitFor(() => {
      expect(useUIStore.getState().statusNotice?.messageKey).toBe(
        'pipeline.capsule.saveFailed'
      );
    });
    // …records NOTHING into the ring (a capsule-less entry would never
    // surface in the Pro browse anyway)…
    expect(useExecutionHistoryStore.getState().latestCapsule()).toBeNull();
    expect(useExecutionHistoryStore.getState().entries).toHaveLength(0);
    // …and never fires the export telemetry.
    const exportCall = mockTrackEvent.mock.calls.find(
      call => call[0] === 'capsule.exported'
    );
    expect(exportCall).toBeUndefined();
  });

  it('disables Save after a successful save so the run cannot be recorded twice', async () => {
    const pipeline = createBlankPipeline({ id: 'p1', name: 'demo' });
    pipeline.steps.push(createBlankStep({ id: 's1', utilityId: 'json-format' }));
    useUtilityPipelineStore.getState().createPipeline(pipeline);
    useUtilityPipelineStore.getState().setPipelineInput('p1', '{"a":1}');

    const user = userEvent.setup();
    render(<UtilityPipelinePanel />);

    await user.click(screen.getByTestId('utility-pipeline-editor-run'));
    await waitFor(() => {
      expect(
        (screen.getByTestId('pipeline-save-capsule') as HTMLButtonElement).disabled
      ).toBe(false);
    });

    await user.click(screen.getByTestId('pipeline-save-capsule'));

    // Exactly one capsule recorded, and the button disables so a re-click
    // cannot append a duplicate of the same run.
    await waitFor(() => {
      expect(useExecutionHistoryStore.getState().entries).toHaveLength(1);
    });
    expect(
      (screen.getByTestId('pipeline-save-capsule') as HTMLButtonElement).disabled
    ).toBe(true);
  });
});

describe('UtilityPipelineResults, read as a run', () => {
  const props = { canSaveCapsule: false, onSaveCapsule: vi.fn(), onSendOutput: vi.fn(), onContinue: vi.fn() };
  const settled = (stepResults: unknown[]) => ({ phase: 'settled', stepResults }) as unknown as PipelineRunState;
  const decoded = '{"sub":"user_42","role":"admin"}';
  const paused = [
    { stepId: 'a', utilityId: 'base64-decode', status: 'ok', output: decoded, durationMs: 1 },
    { stepId: 'b', utilityId: 'json-format', status: 'ok', output: decoded, input: decoded, durationMs: 1 },
    { stepId: 'c', utilityId: 'hash', status: 'paused', durationMs: 0 },
    { stepId: 'd', utilityId: 'url-decode', status: 'paused', durationMs: 0 },
    { stepId: 'e', utilityId: 'base64-encode', status: 'disabled', durationMs: 0 },
  ];
  const rows = () => screen.getAllByTestId('utility-pipeline-result-row');

  it('holds the breakpoint inline: marker on the step that stopped, Continue on the first held step', async () => {
    const user = userEvent.setup();
    const onContinue = vi.fn();
    render(<UtilityPipelineResults {...props} onContinue={onContinue} runState={settled(paused)} />);
    const [, stopped, held, later, off] = rows();
    expect(stopped!.querySelector('[data-testid="utility-pipeline-result-breakpoint"]')?.getAttribute('aria-label')).toBe('Breakpoint');
    expect(held!.textContent).toContain('pausedWaiting at the breakpoint.Continue');
    expect(held!.hasAttribute('data-dim')).toBe(false);
    expect(later!.hasAttribute('data-dim')).toBe(true);
    expect(later!.textContent).not.toContain('Waiting');
    expect(off!.textContent).toContain('DisabledDisabled: its input passes through.');
    expect(screen.getAllByTestId('utility-pipeline-continue')).toHaveLength(1);
    await user.click(screen.getByTestId('utility-pipeline-continue'));
    expect(onContinue).toHaveBeenCalledWith('b');
    expect(screen.getByTestId('utility-pipeline-run-summary').textContent).toBe('2 of 5 steps ran · paused at step 3');
  });

  it('reads each output as an answer and opens the full output, with the breakpoint input, on demand', async () => {
    const user = userEvent.setup();
    render(<UtilityPipelineResults {...props} runState={settled(paused)} />);
    expect(screen.getAllByTestId('utility-pipeline-result-answer')).toHaveLength(2);
    const toggles = screen.getAllByTestId('utility-pipeline-result-toggle');
    expect(toggles[1]!.getAttribute('aria-label')).toBe('Show the full output of step 2');
    const detail = document.getElementById(toggles[1]!.getAttribute('aria-controls')!)!;
    expect(detail.hidden).toBe(true);
    await user.click(toggles[1]!);
    expect(toggles[1]!.getAttribute('aria-expanded')).toBe('true');
    expect(detail.hidden).toBe(false);
    expect(detail.querySelector('[data-testid="utility-pipeline-result-input"]')?.textContent).toBe(decoded);
    await user.click(toggles[1]!);
    expect(detail.hidden).toBe(true);
  });

  it('tags a failure with its status and message, and counts a finished run without a pause', () => {
    render(
      <UtilityPipelineResults
        {...props}
        runState={settled([
          { stepId: 'a', utilityId: 'jwt-decode', status: 'error', errorMessage: 'Not a JWT', durationMs: 1 },
          { stepId: 'b', utilityId: 'json-format', status: 'skipped', durationMs: 0 },
        ])}
      />
    );
    expect(screen.getByTestId('utility-pipeline-result-error').textContent).toBe('Not a JWT');
    expect(rows()[0]!.textContent).toContain('Error');
    expect(rows()[1]!.hasAttribute('data-dim')).toBe(true);
    expect(screen.getByTestId('utility-pipeline-run-summary').textContent).toBe('1 of 2 steps ran');
  });

  it('counts an incompatible step as not run, since its adapter never starts', () => {
    render(
      <UtilityPipelineResults
        {...props}
        runState={settled([
          { stepId: 'a', utilityId: 'url-encode', status: 'ok', output: 'x', durationMs: 1 },
          { stepId: 'b', utilityId: 'json-format', status: 'incompatible', durationMs: 0 },
        ])}
      />
    );
    expect(screen.getByTestId('utility-pipeline-run-summary').textContent).toBe('1 of 2 steps ran');
  });

  it('closes opened outputs when a new run arrives', async () => {
    const user = userEvent.setup();
    const first = [{ stepId: 'a', utilityId: 'url-encode', status: 'ok', output: 'x', durationMs: 1 }];
    const { rerender } = render(<UtilityPipelineResults {...props} runState={settled(first)} />);
    await user.click(screen.getByTestId('utility-pipeline-result-toggle'));
    expect(screen.getByTestId('utility-pipeline-result-toggle').getAttribute('aria-expanded')).toBe('true');
    rerender(<UtilityPipelineResults {...props} runState={settled([{ ...first[0]!, output: 'y' }])} />);
    expect(screen.getByTestId('utility-pipeline-result-toggle').getAttribute('aria-expanded')).toBe('false');
  });
});
