/**
 * @vitest-environment jsdom
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { computeContentHash } from '../../src/shared/contentHash';
import { persistTab } from '@/stores/editorPersistence';
import { useEditorStore } from '@/stores/editorStore';
import { useSaveConflictStore } from '@/stores/saveConflictStore';
import type { FileTab } from '@/types/editor';

const initialEditorState = useEditorStore.getState();

describe('persistTab atomic write and conflict detection', () => {
  const writeDocument = vi.fn();
  const read = vi.fn();
  const revokeRoot = vi.fn().mockResolvedValue(true);
  const saveDialog = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    useEditorStore.setState(initialEditorState, true);
    useSaveConflictStore.setState({ conflict: null, queue: [], lossySave: null, lossyQueue: [] });
    Object.defineProperty(window, 'lingua', {
      configurable: true,
      writable: true,
      value: {
        fs: {
          writeDocument,
          read,
          revokeRoot,
          saveDialog,
        },
      },
    });
  });

  afterEach(() => {
    useEditorStore.setState(initialEditorState, true);
    useSaveConflictStore.setState({ conflict: null, queue: [], lossySave: null, lossyQueue: [] });
  });

  it('writes atomically via writeDocument with expectedHash and updates diskHash on success', async () => {
    const initialHash = await computeContentHash('const a = 1;');
    const savedHash = await computeContentHash('const a = 2;');
    writeDocument.mockResolvedValueOnce({ status: 'saved', hash: savedHash });

    const tab: FileTab = {
      id: 't1',
      name: 'app.ts',
      language: 'typescript',
      content: 'const a = 2;',
      isDirty: true,
      rootId: 'root-1',
      relativePath: 'app.ts',
      filePath: '/proj/app.ts',
      diskHash: initialHash,
    };

    const result = await persistTab(tab, false);
    expect(writeDocument).toHaveBeenCalledWith('root-1', 'app.ts', 'const a = 2;', initialHash);
    expect(result).toMatchObject({
      content: 'const a = 2;',
      diskHash: savedHash,
      isDirty: false,
    });
    expect(useSaveConflictStore.getState().conflict).toBeNull();
  });

  it('opens the conflict dialog without modifying the file when disk changed externally', async () => {
    const initialHash = await computeContentHash('const a = 1;');
    const externalHash = await computeContentHash('const a = 999;');
    writeDocument.mockResolvedValueOnce({ status: 'conflict', actualHash: externalHash });
    read.mockResolvedValueOnce('const a = 999;');

    const tab: FileTab = {
      id: 't1',
      name: 'app.ts',
      language: 'typescript',
      content: 'const a = 2;',
      isDirty: true,
      rootId: 'root-1',
      relativePath: 'app.ts',
      filePath: '/proj/app.ts',
      diskHash: initialHash,
    };

    const result = await persistTab(tab, false);
    expect(result).toBeNull();
    expect(useSaveConflictStore.getState().conflict).toMatchObject({
      tabId: 't1',
      tabName: 'app.ts',
      pendingContent: 'const a = 2;',
      diskContent: 'const a = 999;',
      actualHash: externalHash,
      isSaveAs: false,
    });
  });

  it('allows explicit overwrite with expectedHashOverride after conflict resolution', async () => {
    const externalHash = await computeContentHash('const a = 999;');
    const nextHash = await computeContentHash('const a = 2;');
    writeDocument.mockResolvedValueOnce({ status: 'saved', hash: nextHash });

    const tab: FileTab = {
      id: 't1',
      name: 'app.ts',
      language: 'typescript',
      content: 'const a = 2;',
      isDirty: true,
      rootId: 'root-1',
      relativePath: 'app.ts',
      filePath: '/proj/app.ts',
      diskHash: '0'.repeat(64),
    };

    const result = await persistTab(tab, false, { expectedHashOverride: externalHash });
    expect(writeDocument).toHaveBeenCalledWith('root-1', 'app.ts', 'const a = 2;', externalHash);
    expect(result?.diskHash).toBe(nextHash);
  });

  it('serializes overlapping saves on the same code tab so the second sees the updated diskHash', async () => {
    const initialHash = await computeContentHash('v0');
    const firstHash = await computeContentHash('v1');
    const secondHash = await computeContentHash('v2');

    let resolveFirst!: (val: { status: 'saved'; hash: string }) => void;
    writeDocument
      .mockImplementationOnce(
        () =>
          new Promise(resolve => {
            resolveFirst = resolve;
          })
      )
      .mockResolvedValueOnce({ status: 'saved', hash: secondHash });

    useEditorStore.setState({
      tabs: [
        {
          id: 't1',
          name: 'app.ts',
          language: 'typescript',
          content: 'v1',
          isDirty: true,
          rootId: 'root-1',
          relativePath: 'app.ts',
          filePath: '/proj/app.ts',
          diskHash: initialHash,
        },
      ],
      activeTabId: 't1',
    });

    const p1 = useEditorStore.getState().saveTabById('t1');
    // Wait until the first save reaches writeDocument before editing and issuing the second save.
    await vi.waitFor(() => expect(writeDocument).toHaveBeenCalledTimes(1));
    expect(writeDocument).toHaveBeenNthCalledWith(1, 'root-1', 'app.ts', 'v1', initialHash);

    useEditorStore.getState().updateContent('t1', 'v2');
    const p2 = useEditorStore.getState().saveTabById('t1');

    resolveFirst({ status: 'saved', hash: firstHash });
    expect(await Promise.all([p1, p2])).toEqual([true, true]);
    expect(writeDocument).toHaveBeenNthCalledWith(2, 'root-1', 'app.ts', 'v2', firstHash);
    expect(useEditorStore.getState().tabs[0]?.diskHash).toBe(secondHash);
    expect(useEditorStore.getState().tabs[0]?.isDirty).toBe(false);
  });

  it('queues conflicts for distinct tabs instead of dropping earlier ones', () => {
    const store = useSaveConflictStore.getState();
    store.openConflict({
      tabId: 't1',
      tabName: 'a.ts',
      rootId: 'r1',
      relativePath: 'a.ts',
      filePath: '/a.ts',
      pendingContent: '1',
      diskContent: '0',
      actualHash: 'a'.repeat(64),
      isSaveAs: false,
      mintedRootId: null,
    });
    store.openConflict({
      tabId: 't2',
      tabName: 'b.ts',
      rootId: 'r1',
      relativePath: 'b.ts',
      filePath: '/b.ts',
      pendingContent: '2',
      diskContent: '0',
      actualHash: 'b'.repeat(64),
      isSaveAs: false,
      mintedRootId: null,
    });

    expect(useSaveConflictStore.getState().conflict?.tabId).toBe('t1');
    expect(useSaveConflictStore.getState().queue).toHaveLength(2);

    useSaveConflictStore.getState().closeConflict(true);
    expect(useSaveConflictStore.getState().conflict?.tabId).toBe('t2');
    expect(useSaveConflictStore.getState().queue).toHaveLength(1);
  });

  it('routes Save As overwrite through saveTabById updating language and revoking old root', async () => {
    const nextHash = await computeContentHash('print(1)');
    writeDocument.mockResolvedValueOnce({ status: 'saved', hash: nextHash });

    useEditorStore.setState({
      tabs: [
        {
          id: 't1',
          name: 'old.js',
          language: 'javascript',
          content: 'print(1)',
          isDirty: true,
          rootId: 'old-root',
          relativePath: 'old.js',
          filePath: '/old/old.js',
          diskHash: 'a'.repeat(64),
        },
      ],
      activeTabId: 't1',
    });

    const ok = await useEditorStore.getState().saveTabById('t1', false, {
      expectedHashOverride: 'b'.repeat(64),
      targetOverride: {
        rootId: 'new-root',
        relativePath: 'next.py',
        filePath: '/new/next.py',
        mintedRootId: 'new-root',
      },
    });

    expect(ok).toBe(true);
    expect(writeDocument).toHaveBeenCalledWith('new-root', 'next.py', 'print(1)', 'b'.repeat(64));
    expect(revokeRoot).toHaveBeenCalledWith('old-root');
    const updated = useEditorStore.getState().tabs[0]!;
    expect(updated.language).toBe('python');
    expect(updated.name).toBe('next.py');
    expect(updated.rootId).toBe('new-root');
    expect(updated.diskHash).toBe(nextHash);
  });
});
