/** Transient renderer orchestration for the desktop project test runner. */

import {
  appendProjectTestOutput,
  type ProjectTestTranscript,
} from '../../shared/projectTestOutput';
import { create } from 'zustand';
import type {
  ProjectTestCandidate,
  ProjectTestCase,
  ProjectTestDetectionResult,
  ProjectTestFramework,
  ProjectTestRunResult,
  ProjectTestScope,
} from '../../shared/projectTests';
import type { RootId } from '../../shared/fs/brandedIds';
import { useSettingsStore } from './settingsStore';
import { useNativeExecutionGateStore } from './nativeExecutionGateStore';
import { useProjectStore } from './projectStore';
import { loadLastAnswer } from './tabLastAnswer';

/**
 * Renderer-only markers; never runner-reported outcomes or persisted state.
 * `reportedBy` is the scoped file whose run reported an off-scope diagnostic.
 */
export type ProjectTestDisplayCase = ProjectTestCase & { stale?: true; reportedBy?: string };

/** A failure the editor can show: a current result with the assertion's file and line. */
export const opensInEditor = (entry: ProjectTestDisplayCase): boolean =>
  !entry.stale && entry.status === 'failed' && Boolean(entry.failureFile) && Boolean(entry.failureLine);

/** A failure from the latest run that covered the test, not one kept from an earlier run. */
export const isCurrentFailure = (entry: ProjectTestDisplayCase): boolean => entry.status === 'failed' && !entry.stale;

export const isProjectTestRunFailure = (entry: ProjectTestCase): boolean =>
  entry.status === 'failed' && entry.runnable === false && entry.path.length === 0;

export interface ProjectTestBinding {
  rootId: RootId;
  projectName: string;
}

/** One whole-project run as the Tests meter draws it. */
/** The Tests list filters, in the order the dock offers them. */
export const PROJECT_TEST_FILTERS = ['all', 'failed'] as const;
type ProjectTestFilter = (typeof PROJECT_TEST_FILTERS)[number];

export interface ProjectTestRunSummary {
  kind: ProjectTestRunResult['kind'];
  passed: number;
  failed: number;
}

/** Whole-project runs the Tests meter keeps for the open project. */
const PROJECT_TEST_RUNS_KEPT = 5;

type ProjectTestStatus = 'idle' | 'detecting' | 'ready' | 'running' | 'error';
type ProjectTestError = 'detect-failed' | 'run-failed' | null;

interface ProjectTestState {
  rootId: RootId | null;
  projectName: string | null;
  status: ProjectTestStatus;
  detection: ProjectTestDetectionResult | null;
  selectedFramework: ProjectTestFramework | null;
  result: ProjectTestRunResult | null;
  liveOutput: { stdout: string; stderr: string; transcript?: ProjectTestTranscript };
  error: ProjectTestError;
  activeRunId: string | null;
  /** Every test the runner has reported so far; null until a run returns a readable report. */
  cases: ProjectTestDisplayCase[] | null;
  casesTruncated: boolean;
  runningScope: ProjectTestScope | null;
  filter: ProjectTestFilter;
  /** This session's last whole-project runs, oldest first. */
  runs: ProjectTestRunSummary[];
  /** The failed test the editor shows a card for; its result is read from `cases`. */
  focusedFailure: Pick<ProjectTestCase, 'file' | 'path'> | null;
  detect: (binding: ProjectTestBinding) => Promise<void>;
  selectFramework: (framework: ProjectTestFramework) => void;
  run: (binding: ProjectTestBinding, scope?: ProjectTestScope) => Promise<void>;
  stop: (binding: ProjectTestBinding) => Promise<void>;
  setFilter: (filter: ProjectTestFilter) => void;
  focusFailure: (test: Pick<ProjectTestCase, 'file' | 'path'> | null) => void;
}

function summarizeProjectTestRun(result: ProjectTestRunResult): ProjectTestRunSummary {
  let passed = 0;
  let failed = 0;
  for (const entry of result.cases ?? []) {
    // Build and load diagnostics fail the run without being tests.
    if (isProjectTestRunFailure(entry)) continue;
    if (entry.status === 'passed') passed += 1;
    else if (entry.status === 'failed') failed += 1;
  }
  return { kind: result.kind, passed, failed };
}

const ANSWERING_RUNS = new Set<ProjectTestRunResult['kind']>(['success', 'failed', 'timed-out', 'stopped']);

async function recordProjectTestAnswer(projectId: string, result: ProjectTestRunResult): Promise<void> {
  const ranAt = Date.now();
  const answers = await loadLastAnswer().catch(() => null);
  if (!answers) return;
  const { testsLastAnswer, withDelta, sanitizeLastAnswer } = answers;
  const previous = useProjectStore.getState().recentProjects.find(entry => entry.id === projectId)?.lastAnswer;
  useProjectStore.getState().setRecentTestAnswer(projectId, withDelta(testsLastAnswer(result, ranAt), sanitizeLastAnswer(previous)));
}

export const sameTest = (a: Pick<ProjectTestCase, 'file' | 'path'>, b: Pick<ProjectTestCase, 'file' | 'path'>) =>
  a.file === b.file && a.path.length === b.path.length && a.path.every((part, index) => part === b.path[index]);

const testRef = (test: Pick<ProjectTestCase, 'file' | 'path'>) => ({ file: test.file, path: [...test.path] });

/** Whether a scoped run covers a test: its file for a file run, the test itself for a single-test run. */
const inScope = (scope: Exclude<ProjectTestScope, { kind: 'all' }>, entry: ProjectTestCase) =>
  scope.kind === 'test' ? sameTest(entry, scope) : entry.file === scope.file;

/**
 * A scoped run updates only its own part of the list: a file run replaces that
 * file's tests, a single-test run that one test (runners report the rest of
 * the file as skipped when a name filter applies).
 */
export function mergeProjectTestCases(
  previous: readonly ProjectTestDisplayCase[] | null,
  scope: ProjectTestScope,
  incoming: readonly ProjectTestCase[]
): ProjectTestDisplayCase[] {
  if (scope.kind === 'all') return [...incoming];
  const prior = previous ?? [];
  const failures = incoming.filter(isProjectTestRunFailure);
  const fresh = incoming.filter(entry => inScope(scope, entry) || isProjectTestRunFailure(entry));
  // Each scoped run replaces the diagnostics its earlier runs reported, dependency ones included.
  const cleared = prior.filter(
    entry => !(isProjectTestRunFailure(entry) && (entry.file === scope.file || entry.reportedBy === scope.file))
  );
  if (failures.length > 0) {
    // Build/file diagnostics have no test name and may belong to a dependency,
    // so keep them even off-scope. Earlier results in scope become history;
    // results outside the scope were not touched by this run.
    return [
      ...cleared.filter(entry => !fresh.some(next => sameTest(entry, next)))
        .map(entry => (inScope(scope, entry) ? { ...entry, stale: true as const } : entry)),
      ...fresh.map(entry => (entry.file === scope.file ? entry : { ...entry, reportedBy: scope.file })),
    ];
  }
  if (scope.kind === 'test') {
    const test = fresh.find(entry => sameTest(entry, scope));
    if (!test) return prior.map(entry => sameTest(entry, scope) ? { ...entry, stale: true } : entry);
    const at = cleared.findIndex(entry => sameTest(entry, scope));
    return at < 0 ? [...cleared, test] : cleared.map((entry, index) => (index === at ? test : entry));
  }
  const at = cleared.findIndex(entry => entry.file === scope.file);
  const rest = cleared.filter(entry => entry.file !== scope.file);
  if (at < 0) return [...rest, ...fresh];
  const before = cleared.slice(0, at).filter(entry => entry.file !== scope.file);
  return [...before, ...fresh, ...rest.slice(before.length)];
}

function defaultFramework(
  candidates: readonly ProjectTestCandidate[]
): ProjectTestFramework | null {
  return (
    candidates.find(candidate => candidate.available)?.framework ?? candidates[0]?.framework ?? null
  );
}

function createRunId(): string {
  const randomUUID = globalThis.crypto?.randomUUID;
  const id =
    typeof randomUUID === 'function'
      ? randomUUID.call(globalThis.crypto)
      : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  return `project-tests-${id}`;
}

let detectionGeneration = 0;

export const useProjectTestStore = create<ProjectTestState>((set, get) => ({
  rootId: null,
  projectName: null,
  status: 'idle',
  detection: null,
  selectedFramework: null,
  result: null,
  liveOutput: { stdout: '', stderr: '' },
  error: null,
  activeRunId: null,
  cases: null,
  casesTruncated: false,
  runningScope: null,
  filter: 'all',
  runs: [],
  focusedFailure: null,

  setFilter: filter => set({ filter }),
  focusFailure: test => set({ focusedFailure: test ? testRef(test) : null }),

  detect: async binding => {
    const generation = ++detectionGeneration;
    const isLatest = () => generation === detectionGeneration;
    const bridge = window.lingua?.projectTests;
    const previous = get();
    // Rebinding clears the run's Stop control, so the run stops first, whichever project this is.
    if (bridge && previous.rootId && previous.activeRunId) {
      await bridge.stop(previous.rootId, previous.activeRunId).catch(() => ({ stopped: false }));
    }
    // Returning to the old project while its Stop was pending does not detect again; the open project decides.
    const open = useProjectStore.getState().currentProject;
    if (!isLatest() || (open && open.rootId !== binding.rootId)) return;
    set({
      rootId: binding.rootId,
      projectName: binding.projectName,
      status: 'detecting',
      detection: null,
      selectedFramework: null,
      result: null,
      liveOutput: { stdout: '', stderr: '' },
      error: null,
      activeRunId: null,
      cases: null,
      casesTruncated: false,
      runningScope: null,
      focusedFailure: null,
      // Detecting the same project again keeps its run history.
      runs: previous.rootId === binding.rootId ? previous.runs : [],
    });
    if (!bridge) {
      set({ status: 'ready', detection: { kind: 'none', candidates: [] } });
      return;
    }

    try {
      const detection = await bridge.detect(binding.rootId);
      // Only the latest detection, of this project or another, installs candidates.
      if (!isLatest()) return;
      const selectedFramework = defaultFramework(detection.candidates);
      set({ status: 'ready', detection, selectedFramework });
      const project = useProjectStore.getState().currentProject;
      if (selectedFramework && project?.rootId === binding.rootId) {
        useProjectStore.getState().setRecentTestRunner(project.id, selectedFramework);
      }
    } catch {
      if (!isLatest()) return;
      set({ status: 'error', error: 'detect-failed' });
    }
  },

  selectFramework: selectedFramework =>
    set({ selectedFramework, result: null, error: null, cases: null, casesTruncated: false, focusedFailure: null }),

  run: async (binding, scope = { kind: 'all' }) => {
    const bridge = window.lingua?.projectTests;
    const framework = get().selectedFramework;
    if (!bridge || !framework || get().status === 'running' || get().rootId !== binding.rootId) {
      return;
    }
    if (!useSettingsStore.getState().nativeExecutionAcknowledged) {
      useNativeExecutionGateStore.getState().request('project-tests', () => {
        if (get().rootId === binding.rootId) void get().run(binding, scope);
      });
      return;
    }
    const runId = createRunId();
    set({
      status: 'running',
      activeRunId: runId,
      runningScope: scope,
      result: null,
      liveOutput: { stdout: '', stderr: '' },
      error: null,
    });
    const unsubscribe = bridge.onOutput(event => {
      if (event.runId !== runId || get().activeRunId !== runId) return;
      set(state => ({
        liveOutput: {
          ...state.liveOutput,
          transcript: appendProjectTestOutput(state.liveOutput.transcript, event.chunk),
          [event.stream]: `${state.liveOutput[event.stream]}${event.chunk}`,
        },
      }));
    });
    try {
      const result = await bridge.run(binding.rootId, framework, runId, scope);
      if (get().activeRunId !== runId) return;
      // A scoped run answers for part of the project, not the folder.
      const wholeRun = scope.kind === 'all' && ANSWERING_RUNS.has(result.kind);
      const runs = (previous: ProjectTestRunSummary[]) =>
        wholeRun ? [...previous, summarizeProjectTestRun(result)].slice(-PROJECT_TEST_RUNS_KEPT) : previous;
      const project = useProjectStore.getState().currentProject;
      if (project?.rootId === binding.rootId) {
        useProjectStore.getState().setRecentTestRunner(project.id, framework);
        if (wholeRun) void recordProjectTestAnswer(project.id, result);
      }
      set(state => {
        if (!result.cases) return { status: 'ready', activeRunId: null, runningScope: null, result, runs: runs(state.runs) };
        const cases = mergeProjectTestCases(state.cases, scope, result.cases);
        const focused = state.focusedFailure;
        // The card closes once its test stops failing.
        const stillFailing = focused && cases.some(entry => sameTest(entry, focused) && entry.status === 'failed');
        // A run of one file or test opens the card on its first failure, so the editor shows why at once.
        const firstFailure =
          scope.kind === 'all'
            ? undefined
            : cases.find(
                entry => opensInEditor(entry) && inScope(scope, entry)
              );
        return {
          status: 'ready',
          activeRunId: null,
          runningScope: null,
          result,
          runs: runs(state.runs),
          cases,
          casesTruncated: scope.kind === 'all' ? result.casesTruncated === true : state.casesTruncated,
          focusedFailure: stillFailing ? focused : firstFailure ? testRef(firstFailure) : null,
        };
      });
    } catch {
      if (get().activeRunId !== runId) return;
      set({ status: 'error', activeRunId: null, runningScope: null, error: 'run-failed' });
    } finally {
      unsubscribe();
    }
  },

  stop: async binding => {
    const bridge = window.lingua?.projectTests;
    const runId = get().activeRunId;
    if (!bridge || !runId) return;
    await bridge.stop(binding.rootId, runId).catch(() => ({ stopped: false }));
  },
}));
