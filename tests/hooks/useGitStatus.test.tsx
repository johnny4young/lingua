import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useGitStatus } from '@/hooks/useGitStatus';
import { useEditorStore } from '@/stores/editorStore';
import { useGitStore } from '@/stores/gitStore';
import { useProjectStore } from '@/stores/projectStore';
import { asRootId } from '../../src/shared/fs/brandedIds';

function Harness() {
  useGitStatus();
  return null;
}

const initialEditor = useEditorStore.getState();
const initialGit = useGitStore.getState();
const initialProject = useProjectStore.getState();

type FsChangeEvent = { rootId: string; relativePath: string; canonicalPath?: string };

describe('useGitStatus', () => {
  let changeListener: ((event: FsChangeEvent) => void) | null = null;
  let statusMock: ReturnType<typeof vi.fn>;
  let originalLingua: unknown;

  beforeEach(() => {
    vi.useFakeTimers();
    changeListener = null;
    statusMock = vi.fn().mockResolvedValue({ status: 'clean', insertions: 0, deletions: 0 });
    originalLingua = (window as { lingua?: unknown }).lingua;
    (window as { lingua?: unknown }).lingua = {
      platform: 'darwin',
      git: { status: statusMock },
      fs: {
        onChanged: (listener: (event: FsChangeEvent) => void) => {
          changeListener = listener;
          return () => {
            if (changeListener === listener) changeListener = null;
          };
        },
      },
    };
    useEditorStore.setState({ tabs: [], activeTabId: null });
    useGitStore.setState({ posture: null, byFile: new Map() });
    useProjectStore.setState({ currentProject: null });
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    useEditorStore.setState(initialEditor, true);
    useGitStore.setState(initialGit, true);
    useProjectStore.setState(initialProject, true);
    if (originalLingua === undefined) {
      delete (window as { lingua?: unknown }).lingua;
    } else {
      (window as { lingua?: unknown }).lingua = originalLingua;
    }
  });

  it('matches changed relative paths on segment boundaries and disambiguates monorepo subfolders', async () => {
    const rootId = asRootId('root-b');
    useProjectStore.setState({
      currentProject: {
        id: '/repo/pkgB',
        name: 'pkgB',
        rootPath: '/repo/pkgB',
        openedAt: 1,
        rootId,
      },
    });
    useEditorStore.setState({
      tabs: [
        { id: 't1', name: 'my-index.ts', language: 'typescript', content: '', isDirty: false, filePath: '/repo/pkgB/my-index.ts' },
        { id: 't2', name: 'index.ts', language: 'typescript', content: '', isDirty: false, filePath: '/repo/pkgA/src/index.ts' },
        { id: 't3', name: 'index.ts', language: 'typescript', content: '', isDirty: false, filePath: '/repo/pkgB/src/index.ts' },
      ],
      activeTabId: 't3',
    });
    useGitStore.setState({
      posture: { available: true, repoRoot: '/repo', branch: 'main' },
      byFile: new Map(),
    });

    render(<Harness />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300);
    });
    statusMock.mockClear();

    // Changing `index.ts` must not trigger `my-index.ts`.
    act(() => {
      changeListener?.({ rootId, relativePath: 'index.ts' });
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300);
    });
    expect(statusMock).not.toHaveBeenCalled();

    // Changing `src/index.ts` under pkgB must only query pkgB, not pkgA.
    act(() => {
      changeListener?.({ rootId, relativePath: 'src/index.ts' });
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300);
    });
    expect(statusMock).toHaveBeenCalledTimes(1);
    expect(statusMock).toHaveBeenCalledWith('/repo', '/repo/pkgB/src/index.ts');
  });

  it('drops stale in-flight success, error, and needsRefresh across an A -> B -> A repo switch', async () => {
    type Deferred = {
      resolve: (val: { status: 'modified'; insertions: number; deletions: number }) => void;
      reject: (err: Error) => void;
    };
    const pendingCalls: Deferred[] = [];
    statusMock.mockImplementation(
      () =>
        new Promise((resolve, reject) => {
          pendingCalls.push({ resolve, reject });
        })
    );

    const fileA = '/repoA/app.ts';
    const rootA = asRootId('root-a');
    const rootB = asRootId('root-b');
    useProjectStore.setState({
      currentProject: { id: '/repoA', name: 'repoA', rootPath: '/repoA', openedAt: 1, rootId: rootA },
    });
    useEditorStore.setState({
      tabs: [{ id: 't1', name: 'app.ts', language: 'typescript', content: '', isDirty: false, filePath: fileA }],
      activeTabId: 't1',
    });
    useGitStore.setState({
      posture: { available: true, repoRoot: '/repoA', branch: 'main' },
      byFile: new Map(),
    });

    render(<Harness />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300);
    });
    expect(pendingCalls).toHaveLength(1);

    // Queue a needsRefresh while first query is in flight.
    act(() => {
      changeListener?.({ rootId: rootA, relativePath: 'app.ts' });
    });

    // Switch A -> B -> A so repoRoot is `/repoA` again, but with a new epoch.
    act(() => {
      useProjectStore.setState({
        currentProject: { id: '/repoB', name: 'repoB', rootPath: '/repoB', openedAt: 2, rootId: rootB },
      });
      useGitStore.setState({
        posture: { available: true, repoRoot: '/repoB', branch: 'main' },
        byFile: new Map(),
      });
    });
    act(() => {
      useProjectStore.setState({
        currentProject: { id: '/repoA', name: 'repoA', rootPath: '/repoA', openedAt: 3, rootId: rootA },
      });
      useGitStore.setState({
        posture: { available: true, repoRoot: '/repoA', branch: 'main' },
        byFile: new Map(),
      });
    });

    // Resolve the stale first-epoch call: must NOT write to store or trigger stale needsRefresh.
    await act(async () => {
      pendingCalls[0]!.resolve({ status: 'modified', insertions: 9, deletions: 1 });
      await Promise.resolve();
    });
    expect(useGitStore.getState().byFile.get(fileA)).toBeUndefined();

    // Advance timers so the fresh epoch's query starts, then switch away and reject it.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300);
    });
    expect(pendingCalls).toHaveLength(2);
    act(() => {
      useGitStore.setState({
        posture: { available: false },
        byFile: new Map(),
      });
    });
    await act(async () => {
      pendingCalls[1]!.reject(new Error('stale failure'));
      await Promise.resolve();
    });
    expect(useGitStore.getState().byFile.get(fileA)).toBeUndefined();
  });

  it('preserves an in-flight status query and its needsRefresh when another tab opens in the same repo', async () => {
    let resolveFirst!: (val: { status: 'modified'; insertions: number; deletions: number }) => void;
    let callsForX = 0;
    statusMock.mockImplementation((_repoRoot: string, filePath: string) => {
      if (filePath === '/repo/x.ts') {
        callsForX += 1;
        if (callsForX === 1) {
          return new Promise(resolve => {
            resolveFirst = resolve;
          });
        }
        return Promise.resolve({ status: 'clean', insertions: 0, deletions: 0 });
      }
      return Promise.resolve({ status: 'clean', insertions: 0, deletions: 0 });
    });

    const rootId = asRootId('root-1');
    useProjectStore.setState({
      currentProject: { id: '/repo', name: 'repo', rootPath: '/repo', openedAt: 1, rootId },
    });
    useEditorStore.setState({
      tabs: [{ id: 'tx', name: 'x.ts', language: 'typescript', content: '', isDirty: false, filePath: '/repo/x.ts' }],
      activeTabId: 'tx',
    });
    useGitStore.setState({
      posture: { available: true, repoRoot: '/repo', branch: 'main' },
      byFile: new Map(),
    });

    render(<Harness />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300);
    });
    expect(callsForX).toBe(1);

    // Trigger a change for x.ts while its first status call is still in flight, then open tab y.ts.
    act(() => {
      changeListener?.({ rootId, relativePath: 'x.ts' });
      useEditorStore.setState({
        tabs: [
          { id: 'tx', name: 'x.ts', language: 'typescript', content: '', isDirty: false, filePath: '/repo/x.ts' },
          { id: 'ty', name: 'y.ts', language: 'typescript', content: '', isDirty: false, filePath: '/repo/y.ts' },
        ],
        activeTabId: 'ty',
      });
    });

    // Completing x.ts's first query must still update x.ts and schedule its queued refresh.
    await act(async () => {
      resolveFirst({ status: 'modified', insertions: 2, deletions: 0 });
      await Promise.resolve();
    });
    expect(useGitStore.getState().byFile.get('/repo/x.ts')?.status).toBe('modified');

    await act(async () => {
      await vi.advanceTimersByTimeAsync(300);
    });
    expect(callsForX).toBe(2);
    expect(useGitStore.getState().byFile.get('/repo/x.ts')?.status).toBe('clean');
  });

  it('cancels pending timers and drops in-flight status results when a tab closes in the same repo', async () => {
    let resolveClosed!: (val: { status: 'modified'; insertions: number; deletions: number }) => void;
    statusMock.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          resolveClosed = resolve;
        })
    );

    const rootId = asRootId('root-1');
    useProjectStore.setState({
      currentProject: { id: '/repo', name: 'repo', rootPath: '/repo', openedAt: 1, rootId },
    });
    useEditorStore.setState({
      tabs: [{ id: 'tx', name: 'x.ts', language: 'typescript', content: '', isDirty: false, filePath: '/repo/x.ts' }],
      activeTabId: 'tx',
    });
    useGitStore.setState({
      posture: { available: true, repoRoot: '/repo', branch: 'main' },
      byFile: new Map(),
    });

    render(<Harness />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300);
    });
    expect(statusMock).toHaveBeenCalledTimes(1);

    // Queue a refresh then close the tab before the in-flight query resolves.
    act(() => {
      changeListener?.({ rootId, relativePath: 'x.ts' });
      useEditorStore.setState({ tabs: [], activeTabId: null });
    });

    await act(async () => {
      resolveClosed({ status: 'modified', insertions: 3, deletions: 1 });
      await Promise.resolve();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300);
    });

    expect(useGitStore.getState().byFile.has('/repo/x.ts')).toBe(false);
    expect(statusMock).toHaveBeenCalledTimes(1);
  });

  it('matches Windows tab paths, drive-letter case included, and project-bound tabs against posix watcher paths', async () => {
    const rootId = asRootId('root-win');
    useProjectStore.setState({
      currentProject: { id: 'C:\\Repo', name: 'Repo', rootPath: 'C:\\Repo', openedAt: 1, rootId },
    });
    useEditorStore.setState({
      tabs: [
        { id: 'picked', name: 'App.ts', language: 'typescript', content: '', isDirty: false, filePath: 'c:\\Repo\\src\\App.ts' },
        {
          id: 'bound',
          name: 'util.ts',
          language: 'typescript',
          content: '',
          isDirty: false,
          filePath: 'C:\\Repo\\src\\util.ts',
          rootId,
          relativePath: 'src/util.ts',
        },
      ],
      activeTabId: 'picked',
    });
    useGitStore.setState({
      posture: { available: true, repoRoot: 'C:\\Repo', branch: 'main' },
      byFile: new Map(),
    });

    render(<Harness />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300);
    });
    statusMock.mockClear();

    act(() => {
      changeListener?.({ rootId, relativePath: 'src/App.ts' });
      changeListener?.({ rootId, relativePath: 'src/util.ts' });
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300);
    });
    expect(statusMock).toHaveBeenCalledTimes(2);
    expect(statusMock).toHaveBeenCalledWith('C:\\Repo', 'c:\\Repo\\src\\App.ts');
    expect(statusMock).toHaveBeenCalledWith('C:\\Repo', 'C:\\Repo\\src\\util.ts');
  });

  it('refreshes tabs across symlinked roots and case variants using canonicalPath, respects Linux case sensitivity, and evicts cache on close and repo switch', async () => {
    const rootId = asRootId('root-real');
    const rootB = asRootId('root-other');
    const tabRootId = asRootId('root-link');
    statusMock.mockImplementation(async (_repoRoot: string, filePath: string) => ({
      status: 'modified',
      insertions: 1,
      deletions: 0,
      canonicalPath:
        filePath === '/tmp/repo/Main.ts'
          ? '/private/tmp/repo/Main.ts'
          : '/private/tmp/repo/App.ts',
    }));
    useProjectStore.setState({
      currentProject: {
        id: '/private/tmp/repo',
        name: 'repo',
        rootPath: '/private/tmp/repo',
        openedAt: 1,
        rootId,
      },
    });
    useEditorStore.setState({
      tabs: [
        {
          id: 't-link',
          name: 'Main.ts',
          language: 'typescript',
          content: '',
          isDirty: false,
          filePath: '/tmp/repo/Main.ts',
          rootId: tabRootId,
          relativePath: 'Main.ts',
        },
        {
          id: 't-case',
          name: 'App.ts',
          language: 'typescript',
          content: '',
          isDirty: false,
          filePath: '/private/tmp/repo/App.ts',
          rootId,
          relativePath: 'App.ts',
        },
      ],
      activeTabId: 't-link',
    });
    useGitStore.setState({
      posture: { available: true, repoRoot: '/private/tmp/repo', branch: 'main' },
      byFile: new Map(),
    });

    render(<Harness />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300);
    });
    statusMock.mockClear();

    // Symlinked tab with casing difference (`Main.ts` vs `main.ts`) matches via case-insensitive canonicalPath on darwin.
    act(() => {
      changeListener?.({
        rootId,
        relativePath: 'main.ts',
        canonicalPath: '/private/tmp/repo/main.ts',
      });
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300);
    });
    expect(statusMock).toHaveBeenCalledTimes(1);
    expect(statusMock).toHaveBeenCalledWith('/private/tmp/repo', '/tmp/repo/Main.ts');
    statusMock.mockClear();

    // Same-root tab with casing difference still matches on darwin.
    act(() => {
      changeListener?.({
        rootId,
        relativePath: 'app.ts',
        canonicalPath: '/private/tmp/repo/app.ts',
      });
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300);
    });
    expect(statusMock).toHaveBeenCalledTimes(1);
    expect(statusMock).toHaveBeenCalledWith('/private/tmp/repo', '/private/tmp/repo/App.ts');
    statusMock.mockClear();

    // On Linux (case-sensitive), casing mismatch must NOT trigger a refresh.
    ((window as { lingua?: { platform?: string } }).lingua!).platform = 'linux';
    act(() => {
      changeListener?.({
        rootId,
        relativePath: 'app.ts',
        canonicalPath: '/private/tmp/repo/app.ts',
      });
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300);
    });
    expect(statusMock).not.toHaveBeenCalled();
    ((window as { lingua?: { platform?: string } }).lingua!).platform = 'darwin';

    // Repo switch A -> B -> A with tab still open evicts canonicalPathByFileRef.
    statusMock.mockResolvedValue({ status: 'clean', insertions: 0, deletions: 0 });
    act(() => {
      useProjectStore.setState({
        currentProject: { id: '/other', name: 'other', rootPath: '/other', openedAt: 2, rootId: rootB },
      });
      useGitStore.setState({
        posture: { available: true, repoRoot: '/other', branch: 'main' },
        byFile: new Map(),
      });
    });
    act(() => {
      useProjectStore.setState({
        currentProject: { id: '/private/tmp/repo', name: 'repo', rootPath: '/private/tmp/repo', openedAt: 3, rootId },
      });
      useGitStore.setState({
        posture: { available: true, repoRoot: '/private/tmp/repo', branch: 'main' },
        byFile: new Map(),
      });
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300);
    });
    statusMock.mockClear();

    act(() => {
      changeListener?.({
        rootId,
        relativePath: 'main.ts',
        canonicalPath: '/private/tmp/repo/main.ts',
      });
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300);
    });
    expect(statusMock).not.toHaveBeenCalled();

    // Re-seed cache, then close and reopen the tab to confirm tab-close eviction too.
    statusMock.mockResolvedValueOnce({
      status: 'modified',
      insertions: 1,
      deletions: 0,
      canonicalPath: '/private/tmp/repo/Main.ts',
    });
    act(() => {
      useEditorStore.setState({
        tabs: [
          {
            id: 't-link',
            name: 'Main.ts',
            language: 'typescript',
            content: '',
            isDirty: false,
            filePath: '/tmp/repo/Main.ts',
            rootId: tabRootId,
            relativePath: 'Main.ts',
          },
        ],
        activeTabId: 't-link',
      });
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300);
    });
    statusMock.mockResolvedValue({ status: 'clean', insertions: 0, deletions: 0 });
    act(() => {
      useEditorStore.setState({ tabs: [], activeTabId: null });
    });
    act(() => {
      useEditorStore.setState({
        tabs: [
          {
            id: 't-link-2',
            name: 'Main.ts',
            language: 'typescript',
            content: '',
            isDirty: false,
            filePath: '/tmp/repo/Main.ts',
            rootId: tabRootId,
            relativePath: 'Main.ts',
          },
        ],
        activeTabId: 't-link-2',
      });
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300);
    });
    statusMock.mockClear();

    act(() => {
      changeListener?.({
        rootId,
        relativePath: 'main.ts',
        canonicalPath: '/private/tmp/repo/main.ts',
      });
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300);
    });
    expect(statusMock).not.toHaveBeenCalled();
  });
});
