import { readFileSync } from 'node:fs';
import { createGoTestCollector } from '../../src/main/projectTestReports';
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import i18next from 'i18next';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DockHeaderControls } from '../../src/renderer/components/Layout/DockHeaderControls';
import { useTestsFilterMenuRows } from '../../src/renderer/components/ProjectTests/useTestsFilter';
import { TestsDockControls } from '../../src/renderer/components/ProjectTests/TestsDockControls';
import { TestsMeter } from '../../src/renderer/components/ProjectTests/TestsMeter';
import { TestsPanel } from '../../src/renderer/components/ProjectTests/TestsPanel';
import { useEditorStore } from '../../src/renderer/stores/editorStore';
import { useNativeExecutionGateStore } from '../../src/renderer/stores/nativeExecutionGateStore';
import { useProjectStore } from '../../src/renderer/stores/projectStore';
import { useProjectTestStore } from '../../src/renderer/stores/projectTestStore';
import { useSettingsStore } from '../../src/renderer/stores/settingsStore';
import { asRootId } from '../../src/shared/fs/brandedIds';
import type { ProjectTestCase, ProjectTestDetectionResult, ProjectTestRunResult } from '../../src/shared/projectTests';

const originalLingua = window.lingua;
const initialProject = useProjectStore.getState();
const initialProjectTests = useProjectTestStore.getState();
const initialSettings = useSettingsStore.getState();
const initialGate = useNativeExecutionGateStore.getState();
const initialEditor = useEditorStore.getState();

const detection: ProjectTestDetectionResult = {
  kind: 'ready',
  candidates: [{ framework: 'vitest', command: 'vitest run --no-color', evidence: ['vitest.config.ts'], available: true }],
};

const cases: ProjectTestCase[] = [
  { file: 'cart/total.test.ts', path: ['cartTotal', 'sums'], status: 'passed' },
  {
    file: 'cart/total.test.ts',
    path: ['cartTotal', 'rounds cents'],
    status: 'failed',
    failureFile: 'cart/total.test.ts',
    failureLine: 10,
    failureMessage: 'expected 1211 to be 1210.5',
  },
  { file: 'cart/tax.test.ts', path: ['tax'], status: 'passed' },
  { file: 'legacy.test.ts', path: ['old'], status: 'skipped' },
];

function result(overrides: Partial<ProjectTestRunResult> = {}): ProjectTestRunResult {
  return {
    kind: 'failed',
    framework: 'vitest',
    command: 'vitest run --no-color',
    stdout: '',
    stderr: '',
    orderedOutput: 'raw vitest log\n',
    exitCode: 1,
    executionTime: 5,
    timeoutMs: 300_000,
    cases,
    ...overrides,
  };
}

/** The Tests surfaces as the dock mounts them: meter, tab-row controls and the list. */
function TestsDock() {
  return (
    <>
      <TestsMeter />
      <TestsDockControls />
      <TestsPanel />
    </>
  );
}

/** The compact dock's ⋯ menu, with the Tests rows BottomPanel passes while Tests is on screen. */
function CompactMenu({ testsOnScreen }: { testsOnScreen: boolean }) {
  return <DockHeaderControls compact menuLeading={useTestsFilterMenuRows(testsOnScreen)} />;
}

function openProject(): void {
  useProjectStore.setState({
    currentProject: { id: 'project-1', name: 'checkout', rootPath: '/tmp/checkout', openedAt: 1, rootId: asRootId('root-1') },
    recentProjects: [{ id: 'project-1', name: 'checkout', rootPath: '/tmp/checkout', openedAt: 1 }],
  });
}

function installBridge() {
  const bridge = {
    detect: vi.fn<() => Promise<ProjectTestDetectionResult>>().mockResolvedValue(detection),
    run: vi.fn().mockResolvedValue(result()),
    stop: vi.fn().mockResolvedValue({ stopped: true }),
    onOutput: vi.fn().mockReturnValue(() => undefined),
  };
  window.lingua = { platform: 'darwin', projectTests: bridge } as unknown as LinguaAPI;
  return bridge;
}

describe('TestsPanel', () => {
  beforeEach(async () => {
    await i18next.changeLanguage('en');
    useProjectStore.setState(initialProject, true);
    useProjectTestStore.setState(initialProjectTests, true);
    useSettingsStore.setState({ ...initialSettings, nativeExecutionAcknowledged: true }, true);
    useNativeExecutionGateStore.setState(initialGate, true);
  });

  afterEach(() => {
    cleanup();
    window.lingua = originalLingua;
    useProjectStore.setState(initialProject, true);
    useProjectTestStore.setState(initialProjectTests, true);
    useSettingsStore.setState(initialSettings, true);
    useNativeExecutionGateStore.setState(initialGate, true);
    useEditorStore.setState(initialEditor, true);
    vi.clearAllMocks();
  });

  it('offers up to three recent projects with their runner when none is open', async () => {
    installBridge();
    const openProjectSpy = vi.fn().mockResolvedValue(undefined);
    useProjectStore.setState({
      openProject: openProjectSpy,
      recentProjects: [
        { id: 'a', name: 'alpha', rootPath: '/a', openedAt: 4, testRunner: 'vitest' },
        { id: 'b', name: 'beta', rootPath: '/b', openedAt: 3, testRunner: 'go' },
        { id: 'c', name: 'gamma', rootPath: '/c', openedAt: 2 },
        { id: 'd', name: 'delta', rootPath: '/d', openedAt: 1 },
      ],
    });
    render(<TestsDock />);
    expect(screen.getByText('Open a project to see its tests')).toBeTruthy();
    const rows = screen.getAllByTestId('tests-recent-project');
    expect(rows.map((row) => row.textContent)).toEqual(['alphaVitestOpen', 'betaGoOpen', 'gammaOpen']);
    await userEvent.setup().click(within(rows[1]!).getByRole('button', { name: 'Open' }));
    expect(openProjectSpy).toHaveBeenCalledWith('/b');
  });

  it('runs every test and lists them by file with counts and the failing line', async () => {
    openProject();
    const bridge = installBridge();
    const user = userEvent.setup();
    render(<TestsDock />);
    await user.click(await screen.findByTestId('tests-run-all'));

    await waitFor(() => expect(screen.getAllByTestId('tests-file')).toHaveLength(3));
    expect(bridge.run).toHaveBeenCalledWith('root-1', 'vitest', expect.any(String), { kind: 'all' });
    expect(screen.getByTestId('tests-counts').textContent).toBe('1 failed· 1 skipped · Vitest · 3 files · 5 ms');
    expect(screen.getByTestId('tests-meter-numeral').textContent).toBe('2of 3 passed');
    expect(screen.getAllByTestId('tests-file-tally').map(tally => tally.textContent)).toEqual(['1 / 2', '1 / 1']);
    expect(screen.getByTestId('tests-filter-all').textContent).toBe('All4');
    expect(screen.getByTestId('tests-filter-failed').textContent).toBe('Failed only1');
    expect(screen.getAllByTestId('tests-meter-bar')).toHaveLength(1);
    expect(screen.getByText('Failed at line 10')).toBeTruthy();
    expect(useProjectStore.getState().recentProjects[0]!.testRunner).toBe('vitest');

    const openFile = vi.fn().mockResolvedValue(undefined);
    const requestReveal = vi.fn();
    useEditorStore.setState({ openFile, requestReveal });
    await user.click(screen.getByText('rounds cents'));
    expect(requestReveal).toHaveBeenCalledWith({ filePath: '/tmp/checkout/cart/total.test.ts', line: 10 });
    expect(openFile).toHaveBeenCalledWith('root-1', 'cart/total.test.ts', 'total.test.ts', 'typescript', '/tmp/checkout/cart/total.test.ts');
    expect(useProjectTestStore.getState().focusedFailure).toEqual({ file: 'cart/total.test.ts', path: ['cartTotal', 'rounds cents'] });
    expect(screen.queryByTestId('tests-failure')).toBeNull();
  });

  it('uses the singular for one result in Spanish', async () => {
    await i18next.changeLanguage('es');
    openProject();
    installBridge();
    render(<TestsDock />);
    await userEvent.setup().click(await screen.findByTestId('tests-run-all'));
    await waitFor(() => expect(screen.getByTestId('tests-counts').textContent).toBe('1 fallida· 1 omitida · Vitest · 3 archivos · 5 ms'));
    expect(screen.getByTestId('tests-meter-numeral').textContent).toBe('2de 3 aprobadas');
  });

  it('shows the message in the list when the failing file cannot be opened', async () => {
    openProject();
    installBridge();
    useEditorStore.setState({ openFile: vi.fn().mockRejectedValue(new Error('gone')), requestReveal: vi.fn(), clearPendingReveal: vi.fn() });
    const user = userEvent.setup();
    render(<TestsDock />);
    await user.click(await screen.findByTestId('tests-run-all'));
    await user.click(await screen.findByText('rounds cents'));
    expect((await screen.findByTestId('tests-failure')).textContent).toBe('expected 1211 to be 1210.5');
  });

  it('keeps the message in the list when the runner gave no location', async () => {
    openProject();
    const bridge = installBridge();
    bridge.run.mockResolvedValueOnce(result({ cases: [{ file: 'cart/total.test.ts', path: ['cartTotal', 'rounds cents'], status: 'failed', failureMessage: 'boom' }] }));
    const user = userEvent.setup();
    render(<TestsDock />);
    await user.click(await screen.findByTestId('tests-run-all'));
    await user.click(await screen.findByText('rounds cents'));
    expect(screen.getByTestId('tests-failure').textContent).toBe('boom');
    expect(useProjectTestStore.getState().focusedFailure).toBeNull();
  });

  it('narrows the list to failed tests', async () => {
    openProject();
    installBridge();
    const user = userEvent.setup();
    render(<TestsDock />);
    await user.click(await screen.findByTestId('tests-run-all'));
    await screen.findAllByTestId('tests-file');

    await user.click(screen.getByTestId('tests-filter-failed'));
    expect(screen.getAllByTestId('tests-file')).toHaveLength(1);
    expect(screen.getAllByTestId('tests-case').map((row) => row.dataset.status)).toEqual(['failed']);
  });

  it('moves the filter into the dock menu on a compact dock', async () => {
    openProject();
    installBridge();
    const user = userEvent.setup();
    render(
      <>
        <TestsDockControls compact />
        <CompactMenu testsOnScreen />
        <TestsPanel />
      </>
    );
    await user.click(await screen.findByTestId('tests-run-all'));
    await screen.findAllByTestId('tests-file');
    expect(screen.queryByTestId('tests-filter-all')).toBeNull();

    await user.click(screen.getByTestId('dock-more'));
    const radios = screen.getAllByRole('menuitemradio');
    expect(radios.map(row => [row.textContent, row.getAttribute('aria-checked')])).toEqual([
      ['All4', 'true'],
      ['Failed only1', 'false'],
    ]);
    await user.click(screen.getByTestId('dock-more-tests-filter-failed'));
    expect(screen.queryByRole('menu')).toBeNull();
    expect(screen.getAllByTestId('tests-file')).toHaveLength(1);
    await user.click(screen.getByTestId('dock-more'));
    expect(screen.getByTestId('dock-more-tests-filter-failed').getAttribute('aria-checked')).toBe('true');
  });

  it('keeps the filter out of the dock menu while Tests is off screen', async () => {
    openProject();
    installBridge();
    const user = userEvent.setup();
    render(
      <>
        <TestsDockControls compact />
        <CompactMenu testsOnScreen={false} />
        <TestsPanel />
      </>
    );
    await user.click(await screen.findByTestId('tests-run-all'));
    await screen.findAllByTestId('tests-file');
    expect(screen.queryByTestId('dock-more')).toBeNull();
  });

  it('runs one file or one test and updates only that part of the list', async () => {
    openProject();
    const bridge = installBridge();
    const user = userEvent.setup();
    render(<TestsDock />);
    await user.click(await screen.findByTestId('tests-run-all'));
    await screen.findAllByTestId('tests-file');

    bridge.run.mockResolvedValueOnce(
      result({ kind: 'success', cases: [{ file: 'cart/total.test.ts', path: ['cartTotal', 'rounds cents'], status: 'passed' }] })
    );
    const failedRow = screen.getAllByTestId('tests-case').find((row) => row.dataset.status === 'failed')!;
    await user.click(within(failedRow).getByTestId('tests-run-test'));
    expect(bridge.run).toHaveBeenLastCalledWith('root-1', 'vitest', expect.any(String), {
      kind: 'test',
      file: 'cart/total.test.ts',
      path: ['cartTotal', 'rounds cents'],
    });
    await waitFor(() => expect(screen.getByTestId('tests-counts').textContent).toBe('Passed· 1 skipped · Vitest · 3 files · 5 ms'));
    // A scoped run updates the numeral but is not one of the project's runs.
    expect(screen.getByTestId('tests-meter-numeral').textContent).toBe('3of 3 passed');
    expect(screen.getAllByTestId('tests-meter-bar')).toHaveLength(1);

    await user.click(within(screen.getAllByTestId('tests-file')[1]!).getByTestId('tests-run-file'));
    expect(bridge.run).toHaveBeenLastCalledWith('root-1', 'vitest', expect.any(String), { kind: 'file', file: 'cart/tax.test.ts' });
  });

  it('shows a Go build failure after a previously passed individual test', async () => {
    openProject();
    const bridge = installBridge();
    bridge.detect.mockResolvedValueOnce({ kind: 'ready', candidates: [{ framework: 'go', command: 'go test ./...', evidence: ['go.mod'], available: true }] });
    bridge.run.mockResolvedValueOnce(result({ kind: 'success', framework: 'go', cases: [
      { file: 'internal/broken', path: ['TestX'], status: 'passed' },
      { file: 'internal/other', path: ['TestOther'], status: 'passed' },
    ] }));
    const collector = createGoTestCollector('example.com/shop');
    const output = collector.push(readFileSync('tests/__fixtures__/projectTests/go-build-fail.ndjson', 'utf8')) + collector.flush();
    bridge.run.mockResolvedValueOnce(result({ framework: 'go', scope: { kind: 'test', file: 'internal/broken', path: ['TestX'] }, cases: collector.finish().cases, orderedOutput: output }));
    const user = userEvent.setup();
    render(<TestsDock />);
    await user.click(await screen.findByTestId('tests-run-all'));
    await screen.findByText('TestX');
    const row = screen.getAllByTestId('tests-case').find(entry => entry.textContent?.includes('TestX'))!;
    await user.click(within(row).getByTestId('tests-run-test'));
    expect((await screen.findByTestId('tests-notice')).textContent).toContain('file or build failure');
    expect(screen.getByTestId('tests-output').textContent).toContain("expected operand, found ';'");
    // With a failure on screen, a file without one folds to its row.
    expect(screen.getAllByTestId('tests-case').map(entry => entry.dataset.status)).toEqual(['not-run', 'failed']);
    const other = screen.getAllByTestId('tests-file').find(entry => entry.textContent?.includes('internal/other'))!;
    const otherToggle = within(other).getByRole('button', { name: /internal\/other/ });
    expect(otherToggle.getAttribute('aria-expanded')).toBe('false');
    await user.click(otherToggle);
    expect(otherToggle.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getAllByTestId('tests-case').map(entry => entry.dataset.status)).toEqual(['not-run', 'failed', 'passed']);
    expect(screen.getByTestId('tests-counts').textContent).toContain('1 failed· 1 not run · Go');
    expect(screen.getByTestId('tests-meter-numeral').textContent).toBe('1of 2 passed');
    expect(screen.queryByText('TestRoot')).toBeNull();
  });

  it('opens a folded file once it starts failing', async () => {
    openProject();
    const bridge = installBridge();
    const user = userEvent.setup();
    bridge.run.mockResolvedValueOnce(result({ kind: 'success', cases: [
      { file: 'a.test.ts', path: ['first'], status: 'passed' },
      { file: 'b.test.ts', path: ['second'], status: 'passed' },
    ] }));
    render(<TestsDock />);
    await user.click(await screen.findByTestId('tests-run-all'));
    await screen.findByText('first');
    await user.click(screen.getByRole('button', { name: /^a\.test\.ts/ }));
    expect(screen.queryByText('first')).toBeNull();

    bridge.run.mockResolvedValueOnce(result({ cases: [
      { file: 'a.test.ts', path: ['first'], status: 'failed' },
      { file: 'b.test.ts', path: ['second'], status: 'passed' },
    ] }));
    await user.click(screen.getByTestId('tests-run-all'));
    expect(await screen.findByText('first')).toBeTruthy();
    expect(screen.queryByText('second')).toBeNull();
  });

  it('toggles the raw output from the list header', async () => {
    openProject();
    const bridge = installBridge();
    bridge.run.mockResolvedValueOnce(result({ kind: 'success', orderedOutput: 'all green\n', cases: [{ file: 'a.test.ts', path: ['works'], status: 'passed' }] }));
    const user = userEvent.setup();
    render(<TestsDock />);
    await user.click(await screen.findByTestId('tests-run-all'));
    const toggle = await screen.findByRole('button', { name: 'Show output' });
    expect(within(screen.getByTestId('tests-summary')).getByTestId('tests-output-toggle')).toBe(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByTestId('tests-output')).toBeNull();
    await user.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(toggle.getAttribute('aria-label')).toBe('Hide output');
    expect(screen.getByTestId('tests-output').textContent).toBe('all green\n');
    await user.click(toggle);
    expect(screen.queryByTestId('tests-output')).toBeNull();
  });

  it('opens the raw output when the report could not be read', async () => {
    openProject();
    const bridge = installBridge();
    bridge.run.mockResolvedValueOnce(result({ cases: undefined }));
    const user = userEvent.setup();
    render(<TestsDock />);
    await user.click(await screen.findByTestId('tests-run-all'));
    expect((await screen.findByTestId('tests-notice')).textContent).toBe('The runner report could not be read.');
    expect(screen.getByTestId('tests-output').textContent).toBe('raw vitest log\n');
    expect(screen.getByTestId('tests-meter').dataset.state).toBe('failed');

    // Hide output on a forced log must not pin it open for the next run that reports.
    await user.click(screen.getByRole('button', { name: 'Hide output' }));
    bridge.run.mockResolvedValueOnce(result({ kind: 'success', cases: [{ file: 'a.test.ts', path: ['works'], status: 'passed' }] }));
    await user.click(screen.getByTestId('tests-run-all'));
    await screen.findByText('works');
    expect(screen.queryByTestId('tests-output')).toBeNull();
  });

  it('opens the log when a run fails before any test reports', async () => {
    openProject();
    const bridge = installBridge();
    bridge.run.mockResolvedValueOnce(result({ cases: [], orderedOutput: 'error: could not compile' }));
    render(<TestsDock />);
    await userEvent.setup().click(await screen.findByTestId('tests-run-all'));
    expect((await screen.findByTestId('tests-notice')).textContent).toBe('The run failed before any test reported a result.');
    expect(screen.getByTestId('tests-output').textContent).toBe('error: could not compile');
    expect(screen.getByTestId('tests-meter').dataset.state).toBe('failed');
    expect(screen.getByTestId('tests-counts').textContent).toContain('Failed');
  });

  it('remembers the runner the project last ran on its recent entry', async () => {
    openProject();
    const bridge = installBridge();
    bridge.detect.mockResolvedValueOnce({
      kind: 'ready',
      candidates: [detection.candidates[0]!, { framework: 'go', command: 'go test ./...', evidence: ['go.mod'], available: true }],
    });
    const user = userEvent.setup();
    render(<TestsDock />);
    await user.selectOptions(await screen.findByTestId('tests-runner'), 'go');
    await user.click(screen.getByTestId('tests-run-all'));
    await waitFor(() => expect(useProjectStore.getState().recentProjects[0]!.testRunner).toBe('go'));
  });

  it.each([['en', 'Detect again'], ['es', 'Detectar de nuevo']])('detects a newly configured runner from the empty state in %s without running tests', async (locale, label) => {
    await i18next.changeLanguage(locale);
    openProject();
    const bridge = installBridge();
    let finish!: (value: ProjectTestDetectionResult) => void;
    bridge.detect.mockResolvedValueOnce({ kind: 'none', candidates: [] }).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const user = userEvent.setup();
    render(<TestsDock />);
    await screen.findByRole('button', { name: label });
    await waitFor(() => expect((screen.getByRole('button', { name: label }) as HTMLButtonElement).disabled).toBe(false));
    await user.click(screen.getByRole('button', { name: label }));
    expect(screen.getByRole('status')).toBeTruthy();
    expect(screen.queryByRole('button', { name: label })).toBeNull();
    expect(bridge.detect).toHaveBeenCalledTimes(2);
    expect(bridge.run).not.toHaveBeenCalled();
    await act(async () => finish(detection));
    expect((await screen.findByTestId('tests-run-all') as HTMLButtonElement).disabled).toBe(false);
    expect(bridge.detect).toHaveBeenNthCalledWith(2, 'root-1');
    expect(bridge.run).not.toHaveBeenCalled();
  });

  it('keeps Detect again after a repeated empty detection', async () => {
    openProject();
    const bridge = installBridge();
    bridge.detect.mockResolvedValue({ kind: 'none', candidates: [] });
    const user = userEvent.setup();
    render(<TestsDock />);
    await user.click(await screen.findByRole('button', { name: 'Detect again' }));
    expect(await screen.findByRole('button', { name: 'Detect again' })).toBeTruthy();
    expect(bridge.detect).toHaveBeenCalledTimes(2);
  });

  it('explains a runner that needs setup and finds it again after Detect again', async () => {
    openProject();
    const bridge = installBridge();
    bridge.detect.mockResolvedValueOnce({
      kind: 'ready',
      candidates: [{ ...detection.candidates[0]!, available: false, unavailableReason: 'node-not-found' }],
    });
    const user = userEvent.setup();
    render(<TestsDock />);
    expect((await screen.findByTestId('tests-unavailable')).textContent).toContain('Node.js was not found');
    expect((screen.getByTestId('tests-run-all') as HTMLButtonElement).disabled).toBe(true);
    await user.click(screen.getByTestId('tests-refresh'));
    await waitFor(() => expect((screen.getByTestId('tests-run-all') as HTMLButtonElement).disabled).toBe(false));
  });

  it('asks for the native execution acknowledgement before spawning', async () => {
    openProject();
    const bridge = installBridge();
    useSettingsStore.setState({ nativeExecutionAcknowledged: false });
    render(<TestsDock />);
    await userEvent.setup().click(await screen.findByTestId('tests-run-all'));
    expect(bridge.run).not.toHaveBeenCalled();
    expect(useNativeExecutionGateStore.getState().pendingLanguage).toBe('project-tests');
  });
});
