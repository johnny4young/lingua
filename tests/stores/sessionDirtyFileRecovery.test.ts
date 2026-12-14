/**
 * @vitest-environment jsdom
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useEditorStore } from '@/stores/editorStore';
import { discardDirtyFileDraftsBeforeQuit } from '@/stores/saveTabsBeforeQuit';
import {
  MAX_DIRTY_FILE_CONTENT_CHARS,
  MAX_TOTAL_DIRTY_SESSION_CHARS,
  sessionSnapshotEqual,
  useSessionStore,
} from '@/stores/sessionStore';
import { useSettingsStore } from '@/stores/settingsStore';
import type { FileTab } from '@/types/editor';

const initialEditorState = useEditorStore.getState();

describe('dirty file-backed tab session recovery', () => {
  const reopenFile = vi.fn();
  const read = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    useEditorStore.setState(initialEditorState, true);
    useSessionStore.setState({ savedTabs: [], savedActiveIndex: -1 });
    Object.defineProperty(window, 'lingua', {
      configurable: true,
      writable: true,
      value: {
        fs: {
          reopenFile,
          read,
        },
      },
    });
  });

  afterEach(() => {
    useEditorStore.setState(initialEditorState, true);
    useSessionStore.setState({ savedTabs: [], savedActiveIndex: -1 });
  });

  it('persists bounded dirtyContent for dirty disk-backed code tabs and restores them dirty', async () => {
    const dirtyTab: FileTab = {
      id: 'tab-1',
      name: 'index.ts',
      language: 'typescript',
      content: 'const answer = 42; // unsaved edit',
      isDirty: true,
      filePath: '/proj/index.ts',
      rootId: 'root-1',
      relativePath: 'index.ts',
    };
    const cleanTab: FileTab = {
      id: 'tab-2',
      name: 'clean.ts',
      language: 'typescript',
      content: 'const clean = true;',
      isDirty: false,
      filePath: '/proj/clean.ts',
      rootId: 'root-1',
      relativePath: 'clean.ts',
    };

    useEditorStore.setState({ tabs: [dirtyTab, cleanTab], activeTabId: 'tab-1' });
    useSessionStore.getState().saveSession();

    const saved = useSessionStore.getState().savedTabs;
    expect(saved[0]?.dirtyContent).toBe('const answer = 42; // unsaved edit');
    expect(saved[0]?.content).toBe('');
    expect(saved[1]?.dirtyContent).toBeUndefined();

    // Simulate reload after renderer crash: disk still holds the old content.
    useEditorStore.setState({ tabs: [], activeTabId: null });
    reopenFile
      .mockResolvedValueOnce({ ok: true, rootId: 'r-new-1', fileRelativePath: 'index.ts' })
      .mockResolvedValueOnce({ ok: true, rootId: 'r-new-2', fileRelativePath: 'clean.ts' });
    read
      .mockResolvedValueOnce('const answer = 1;')
      .mockResolvedValueOnce('const clean = true;');

    await useSessionStore.getState().restoreSession();

    const restored = useEditorStore.getState().tabs;
    expect(restored).toHaveLength(2);
    expect(restored[0]?.content).toBe('const answer = 42; // unsaved edit');
    expect(restored[0]?.isDirty).toBe(true);
    expect(restored[1]?.content).toBe('const clean = true;');
    expect(restored[1]?.isDirty).toBe(false);
  });

  it.each([
    ['the hash the draft was based on', 'hash-v1'],
    ['no hash when the snapshot has none', undefined],
  ])('restores a draft with %s, not the hash of the file on disk now', async (_name, diskHash) => {
    const tab: FileTab = {
      id: 'tab-1',
      name: 'index.ts',
      language: 'typescript',
      content: 'draft on v1',
      isDirty: true,
      filePath: '/proj/index.ts',
      rootId: 'root-1',
      relativePath: 'index.ts',
      ...(diskHash ? { diskHash } : {}),
    };
    useEditorStore.setState({ tabs: [tab], activeTabId: 'tab-1' });
    useSessionStore.getState().saveSession();
    useEditorStore.setState({ tabs: [], activeTabId: null });
    reopenFile.mockResolvedValueOnce({ ok: true, rootId: 'r-new', fileRelativePath: 'index.ts' });
    read.mockResolvedValueOnce('v2 written outside Lingua');

    await useSessionStore.getState().restoreSession();

    const restored = useEditorStore.getState().tabs[0];
    expect(restored?.content).toBe('draft on v1');
    expect(restored?.diskHash).toBe(diskHash);
  });

  it('flips sessionSnapshotEqual when the draft baseline changes', () => {
    const draft: FileTab = {
      id: 't1',
      name: 'a.ts',
      language: 'typescript',
      content: 'draft',
      isDirty: true,
      filePath: '/proj/a.ts',
      diskHash: 'hash-v1',
    };
    expect(
      sessionSnapshotEqual(
        { tabs: [draft], activeTabId: 't1' },
        { tabs: [{ ...draft, diskHash: 'hash-v2' }], activeTabId: 't1' }
      )
    ).toBe(false);
  });

  it('enforces per-file and total dirtyContent caps in saveSession', () => {
    const oversized: FileTab = {
      id: 'big',
      name: 'big.ts',
      language: 'typescript',
      content: 'x'.repeat(MAX_DIRTY_FILE_CONTENT_CHARS + 1),
      isDirty: true,
      filePath: '/proj/big.ts',
    };
    const chunk = 'y'.repeat(MAX_DIRTY_FILE_CONTENT_CHARS);
    const tabs: FileTab[] = [
      oversized,
      ...Array.from({ length: 5 }, (_, idx) => ({
        id: `t-${idx}`,
        name: `f${idx}.ts`,
        language: 'typescript' as const,
        content: chunk,
        isDirty: true,
        filePath: `/proj/f${idx}.ts`,
      })),
    ];

    useEditorStore.setState({ tabs, activeTabId: 't-0' });
    useSessionStore.getState().saveSession();

    const saved = useSessionStore.getState().savedTabs;
    expect(saved[0]?.dirtyContent).toBeUndefined();
    const persistedDrafts = saved.filter(t => typeof t.dirtyContent === 'string');
    const totalChars = persistedDrafts.reduce((sum, t) => sum + (t.dirtyContent?.length ?? 0), 0);
    expect(totalChars).toBeLessThanOrEqual(MAX_TOTAL_DIRTY_SESSION_CHARS);
    expect(persistedDrafts).toHaveLength(4);
  });

  it('flips sessionSnapshotEqual when a dirty disk-backed tab changes', () => {
    const base: FileTab = {
      id: 't1',
      name: 'a.ts',
      language: 'typescript',
      content: 'v1',
      isDirty: false,
      filePath: '/proj/a.ts',
    };
    expect(
      sessionSnapshotEqual(
        { tabs: [base], activeTabId: 't1' },
        { tabs: [{ ...base, isDirty: true }], activeTabId: 't1' }
      )
    ).toBe(false);
    expect(
      sessionSnapshotEqual(
        { tabs: [{ ...base, isDirty: true, content: 'v1' }], activeTabId: 't1' },
        { tabs: [{ ...base, isDirty: true, content: 'v2' }], activeTabId: 't1' }
      )
    ).toBe(false);
  });

  it('drops dirtyContent when the user chooses Don not Save on quit', () => {
    const dirtyTab: FileTab = {
      id: 'tab-discard',
      name: 'discard.ts',
      language: 'typescript',
      content: 'const discarded = true;',
      isDirty: true,
      filePath: '/proj/discard.ts',
    };
    useEditorStore.setState({ tabs: [dirtyTab], activeTabId: 'tab-discard' });
    useSessionStore.getState().saveSession();
    expect(useSessionStore.getState().savedTabs[0]?.dirtyContent).toBe('const discarded = true;');

    discardDirtyFileDraftsBeforeQuit(['tab-discard']);
    expect(useEditorStore.getState().tabs[0]?.isDirty).toBe(false);
    expect(useSessionStore.getState().savedTabs[0]?.dirtyContent).toBeUndefined();
  });

  it('writes no session on Don not Save when restore is off', () => {
    useSettingsStore.setState({ restoreSessionMode: 'never' });
    try {
      useEditorStore.setState({
        tabs: [
          { id: 'u', name: 'secret.ts', language: 'typescript', content: 'private', isDirty: true },
        ],
        activeTabId: 'u',
      });
      discardDirtyFileDraftsBeforeQuit(['u']);
      expect(useSessionStore.getState().savedTabs).toEqual([]);
    } finally {
      useSettingsStore.setState({ restoreSessionMode: 'ask' });
    }
  });
});
