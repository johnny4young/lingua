import { useEffect } from 'react';
import { act, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const activeTabRef = vi.hoisted(() => ({
  current: {
    id: 'tab-1',
    name: 'main.ts',
    language: 'typescript',
    content: 'const value = 2;',
    isDirty: true,
    filePath: '/tmp/repo/main.ts',
  },
}));
const transfer = vi.hoisted(() => ({
  onMount: null as null | ((editor: unknown, monaco: unknown) => void),
  register: vi.fn(() => vi.fn()),
  original: { side: 'HEAD' },
  modified: { side: 'working-tree' },
  mounts: 0,
  unmounts: 0,
}));

vi.mock('../../../src/renderer/utils/selectionTransfer', () => ({
  registerSelectionTransferActions: transfer.register,
}));

vi.mock('../../../src/renderer/hooks/useActiveTab', () => ({
  useActiveTab: () => activeTabRef.current,
}));

vi.mock('@monaco-editor/react', () => ({
  DiffEditor: ({
    original,
    modified,
    onMount,
    theme,
  }: {
    original: string;
    modified: string;
    onMount?: (editor: unknown, monaco: unknown) => void;
    theme?: string;
  }) => {
    transfer.onMount = onMount ?? null;
    useEffect(() => {
      transfer.mounts += 1;
      return () => {
        transfer.unmounts += 1;
      };
    }, []);
    return (
      <div data-testid="mock-diff-editor" data-theme={theme}>
        <span>{original}</span>
        <span>{modified}</span>
      </div>
    );
  },
}));

import { GitDiffPanel } from '../../../src/renderer/components/Editor/GitDiffPanel';
import { useGitStore } from '../../../src/renderer/stores/gitStore';
import { useSettingsStore } from '../../../src/renderer/stores/settingsStore';
import { useUIStore } from '../../../src/renderer/stores/uiStore';

const REPO_ROOT = '/tmp/repo';
const FILE_PATH = '/tmp/repo/main.ts';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

describe('GitDiffPanel', () => {
  beforeEach(() => {
    activeTabRef.current = {
      id: 'tab-1', name: 'main.ts', language: 'typescript',
      content: 'const value = 2;', isDirty: true, filePath: FILE_PATH,
    };
    transfer.register.mockClear();
    transfer.onMount = null;
    transfer.mounts = 0;
    transfer.unmounts = 0;
    useGitStore.getState().clear();
    useGitStore.getState().setPosture({
      available: true,
      repoRoot: REPO_ROOT,
      branch: 'main',
      commit: 'commit-1',
    });
    useGitStore.getState().setFileStatus(FILE_PATH, {
      status: 'modified',
      updatedAt: 1,
    });
    useUIStore.setState({ activeBottomPanel: 'console' });
  });

  afterEach(() => {
    act(() => {
      useGitStore.getState().clear();
    });
    delete (window as unknown as { lingua?: unknown }).lingua;
  });

  it('derives loading from the active request and ignores superseded responses', async () => {
    const first = deferred<GitFileDiff>();
    const second = deferred<GitFileDiff>();
    const diff = vi
      .fn()
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    (window as unknown as { lingua: unknown }).lingua = {
      platform: 'desktop',
      git: { diff },
    };

    render(<GitDiffPanel />);

    expect(screen.getByText('Loading diff…')).toBeTruthy();
    expect(diff).toHaveBeenCalledWith(REPO_ROOT, FILE_PATH);

    act(() => {
      useGitStore.getState().setFileStatus(FILE_PATH, {
        status: 'modified',
        updatedAt: 2,
      });
    });
    expect(screen.getByText('Loading diff…')).toBeTruthy();
    expect(diff).toHaveBeenCalledTimes(2);

    await act(async () => {
      first.resolve({
        originalContent: 'stale original',
        modifiedContent: 'stale modified',
        truncated: false,
      });
      await first.promise;
    });
    expect(screen.queryByText('stale original')).toBeNull();
    expect(screen.getByText('Loading diff…')).toBeTruthy();

    await act(async () => {
      second.resolve({
        originalContent: 'current original',
        modifiedContent: 'current modified',
        truncated: false,
      });
      await second.promise;
    });

    await waitFor(() => {
      expect(screen.getByTestId('mock-diff-editor')).toBeTruthy();
      // Monaco themes are global, so the diff keeps the user's theme instead of vs/vs-dark.
      expect(screen.getByTestId('mock-diff-editor').getAttribute('data-theme')).toBe(
        useSettingsStore.getState().editorTheme
      );
    });
    expect(screen.getByText('current original')).toBeTruthy();
    expect(screen.getByText('current modified')).toBeTruthy();

    act(() => transfer.onMount?.({
      getOriginalEditor: () => transfer.original,
      getModifiedEditor: () => transfer.modified,
    }, {}));
    expect(transfer.register).toHaveBeenCalledWith(
      transfer.modified,
      expect.any(Function),
      expect.objectContaining({ reference: expect.any(String), context: expect.any(String) })
    );
    expect(transfer.register).not.toHaveBeenCalledWith(
      transfer.original,
      expect.anything(),
      expect.anything()
    );
    const dispose = transfer.register.mock.results[0]?.value;
    act(() => useGitStore.getState().clear());
    expect(dispose).toHaveBeenCalledOnce();
  });

  it('unmounts the old diff and registers modified-side actions after switching files', async () => {
    const diff = vi.fn()
      .mockResolvedValueOnce({ originalContent: 'before a', modifiedContent: 'after a', truncated: false })
      .mockResolvedValueOnce({ originalContent: 'before b', modifiedContent: 'after b', truncated: false });
    (window as unknown as { lingua: unknown }).lingua = {
      platform: 'desktop', git: { diff },
    };
    const { rerender } = render(<GitDiffPanel />);
    await screen.findByText('after a');
    act(() => transfer.onMount?.({
      getOriginalEditor: () => transfer.original,
      getModifiedEditor: () => transfer.modified,
    }, {}));
    expect(transfer.register).toHaveBeenCalledTimes(1);

    const secondPath = '/tmp/repo/other.ts';
    act(() => {
      useGitStore.getState().setFileStatus(secondPath, { status: 'modified', updatedAt: 1 });
      activeTabRef.current = {
        ...activeTabRef.current, id: 'tab-2', name: 'other.ts', filePath: secondPath,
      };
      rerender(<GitDiffPanel />);
    });
    expect(screen.queryByTestId('mock-diff-editor')).toBeNull();
    expect(screen.getByText('Loading diff…')).toBeTruthy();
    await screen.findByText('after b');
    act(() => transfer.onMount?.({
      getOriginalEditor: () => transfer.original,
      getModifiedEditor: () => transfer.modified,
    }, {}));
    expect(transfer.register).toHaveBeenCalledTimes(2);
    expect(transfer.register.mock.results[0]?.value).toHaveBeenCalledOnce();
    expect(diff).toHaveBeenLastCalledWith(REPO_ROOT, secondPath);
  });

  it('keeps DiffEditor mounted and avoids re-registering actions across same-file saves and HEAD updates', async () => {
    const second = deferred<GitFileDiff>();
    const third = deferred<GitFileDiff>();
    const diff = vi
      .fn()
      .mockResolvedValueOnce({ originalContent: 'v0', modifiedContent: 'v1', truncated: false })
      .mockReturnValueOnce(second.promise)
      .mockReturnValueOnce(third.promise);
    (window as unknown as { lingua: unknown }).lingua = {
      platform: 'desktop',
      git: { diff },
    };

    render(<GitDiffPanel />);
    await screen.findByText('v1');
    act(() =>
      transfer.onMount?.(
        {
          getOriginalEditor: () => transfer.original,
          getModifiedEditor: () => transfer.modified,
        },
        {}
      )
    );
    expect(transfer.mounts).toBe(1);
    expect(transfer.unmounts).toBe(0);
    expect(transfer.register).toHaveBeenCalledTimes(1);

    // Same-file save keeps DiffEditor mounted and sets aria-busy while refreshing.
    act(() => {
      useGitStore.getState().setFileStatus(FILE_PATH, { status: 'modified', updatedAt: 2 });
    });
    expect(screen.getByTestId('mock-diff-editor')).toBeTruthy();
    expect(screen.getByTestId('git-diff-panel').getAttribute('aria-busy')).toBe('true');
    expect(screen.queryByText('Loading diff…')).toBeNull();
    expect(transfer.mounts).toBe(1);
    expect(transfer.unmounts).toBe(0);

    await act(async () => {
      second.resolve({ originalContent: 'v0', modifiedContent: 'v2', truncated: false });
      await second.promise;
    });
    expect(screen.getByText('v2')).toBeTruthy();
    expect(screen.getByTestId('git-diff-panel').getAttribute('aria-busy')).toBeNull();
    expect(transfer.mounts).toBe(1);
    expect(transfer.register).toHaveBeenCalledTimes(1);

    // HEAD commit advance refreshes in-place without unmounting Monaco.
    act(() => {
      useGitStore.getState().setPosture({
        available: true,
        repoRoot: REPO_ROOT,
        branch: 'main',
        commit: 'commit-2',
      });
    });
    expect(screen.getByTestId('git-diff-panel').getAttribute('aria-busy')).toBe('true');
    await act(async () => {
      third.resolve({ originalContent: 'v1', modifiedContent: 'v2', truncated: false });
      await third.promise;
    });
    expect(screen.getByText('v1')).toBeTruthy();
    expect(transfer.mounts).toBe(1);
    expect(transfer.unmounts).toBe(0);
    expect(transfer.register).toHaveBeenCalledTimes(1);
  });

  it('clears disposed editor references across loaded -> clean -> loaded on the same file', async () => {
    const diff = vi
      .fn()
      .mockResolvedValueOnce({ originalContent: 'a', modifiedContent: 'b', truncated: false })
      .mockResolvedValueOnce({ originalContent: '', modifiedContent: '', truncated: false })
      .mockResolvedValueOnce({ originalContent: 'a', modifiedContent: 'c', truncated: false });
    (window as unknown as { lingua: unknown }).lingua = {
      platform: 'desktop',
      git: { diff },
    };

    render(<GitDiffPanel />);
    await screen.findByText('b');
    let disposeListener: (() => void) | undefined;
    let firstDisposed = false;
    const firstEditor = {
      getOriginalEditor: () => transfer.original,
      getModifiedEditor: () => {
        if (firstDisposed) throw new Error('disposed editor');
        return transfer.modified;
      },
      onDidDispose: (cb: () => void) => {
        disposeListener = cb;
      },
    };
    act(() => transfer.onMount?.(firstEditor, {}));
    expect(transfer.register).toHaveBeenCalledTimes(1);

    // Transition to cleanAndEmpty unmounts DiffEditor and disposes the editor.
    act(() => {
      useGitStore.getState().setFileStatus(FILE_PATH, { status: 'clean', updatedAt: 2 });
    });
    await screen.findByText('No changes since HEAD.');
    firstDisposed = true;
    act(() => disposeListener?.());
    expect(transfer.unmounts).toBe(1);

    // Re-editing the same file mounts a fresh DiffEditor without touching the disposed instance.
    act(() => {
      useGitStore.getState().setFileStatus(FILE_PATH, { status: 'modified', updatedAt: 3 });
    });
    await screen.findByText('c');
    expect(transfer.mounts).toBe(2);
    expect(transfer.register).toHaveBeenCalledTimes(1);

    const secondEditor = {
      getOriginalEditor: () => transfer.original,
      getModifiedEditor: () => transfer.modified,
      onDidDispose: vi.fn(),
    };
    act(() => transfer.onMount?.(secondEditor, {}));
    expect(transfer.register).toHaveBeenCalledTimes(2);
  });

  it('replaces a stale diff with the error hint when a refresh fails', async () => {
    const diff = vi
      .fn()
      .mockResolvedValueOnce({ originalContent: 'a', modifiedContent: 'b', truncated: false })
      .mockRejectedValueOnce(new Error('git failed'));
    (window as unknown as { lingua: unknown }).lingua = {
      platform: 'desktop',
      git: { diff },
    };

    render(<GitDiffPanel />);
    await screen.findByText('b');

    act(() => {
      useGitStore.getState().setFileStatus(FILE_PATH, { status: 'modified', updatedAt: 2 });
    });

    await screen.findByText(/Couldn't load the diff\./);
    expect(screen.queryByTestId('mock-diff-editor')).toBeNull();
  });

  it('clears mountedDiff and disposes selection actions when onDidDispose fires while active', async () => {
    const diff = vi.fn().mockResolvedValue({
      originalContent: 'old',
      modifiedContent: 'new',
      truncated: false,
    });
    (window as unknown as { lingua: unknown }).lingua = {
      platform: 'desktop',
      git: { diff },
    };

    render(<GitDiffPanel />);
    await screen.findByText('new');
    let disposeListener: (() => void) | undefined;
    const editor = {
      getOriginalEditor: () => transfer.original,
      getModifiedEditor: () => transfer.modified,
      onDidDispose: (cb: () => void) => {
        disposeListener = cb;
      },
    };
    act(() => transfer.onMount?.(editor, {}));
    expect(transfer.register).toHaveBeenCalledTimes(1);
    const disposeAction = transfer.register.mock.results[0]?.value;
    expect(disposeAction).not.toHaveBeenCalled();

    // Firing onDidDispose while the panel still shows the diff disposes actions immediately.
    act(() => disposeListener?.());
    expect(disposeAction).toHaveBeenCalledOnce();
  });

  it('shows loading and remounts DiffEditor when posture.repoRoot changes', async () => {
    const secondRepoDiff = deferred<GitFileDiff>();
    const diff = vi
      .fn()
      .mockResolvedValueOnce({ originalContent: 'repoA-old', modifiedContent: 'repoA-new', truncated: false })
      .mockReturnValueOnce(secondRepoDiff.promise);
    (window as unknown as { lingua: unknown }).lingua = {
      platform: 'desktop',
      git: { diff },
    };

    render(<GitDiffPanel />);
    await screen.findByText('repoA-new');
    expect(transfer.mounts).toBe(1);

    act(() => {
      useGitStore.getState().setPosture({
        available: true,
        repoRoot: '/tmp/other-repo',
        branch: 'main',
        commit: 'commit-1',
      });
    });
    expect(screen.getByText('Loading diff…')).toBeTruthy();
    expect(screen.queryByTestId('mock-diff-editor')).toBeNull();

    await act(async () => {
      secondRepoDiff.resolve({ originalContent: 'repoB-old', modifiedContent: 'repoB-new', truncated: false });
      await secondRepoDiff.promise;
    });
    expect(screen.getByText('repoB-new')).toBeTruthy();
    expect(transfer.mounts).toBe(2);
    expect(diff).toHaveBeenLastCalledWith('/tmp/other-repo', FILE_PATH);
  });
});
