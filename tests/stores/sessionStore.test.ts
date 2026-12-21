import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  armPendingSessionRestoreSnapshot,
  clearPendingSessionRestoreSnapshot,
  getPendingSessionRestoreSnapshot,
  getPendingSessionRestoreTabCount,
  sessionSnapshotEqual,
  useSessionStore,
} from '@/stores/sessionStore';
import {
  useEditorStore,
  SQL_WORKSPACE_TAB_ID,
  HTTP_WORKSPACE_TAB_ID,
  UTILITIES_WORKSPACE_TAB_ID,
} from '@/stores/editorStore';
import { resetRecipeStoreForTests, useRecipeStore } from '@/stores/recipeStore';
import { useUIStore } from '@/stores/uiStore';
import { resetWorkspaceSqlStoreForTests, useWorkspaceSqlStore } from '@/stores/workspaceSqlStore';
import {
  resetWorkspaceToolStoreForTests,
  useWorkspaceToolStore,
} from '@/stores/workspaceToolStore';
import { createBlankSqlQuery } from '#src/shared/sqlWorkspace';
import { getSessionTabAnswers, lastAnswerForPath } from '@/stores/lastAnswerSelectors';
import { createBlankHttpRequest } from '#src/shared/httpWorkspace';

describe('sessionStore', () => {
  const initialSessionState = useSessionStore.getState();
  const initialEditorState = useEditorStore.getState();

  beforeEach(() => {
    useSessionStore.setState(initialSessionState, true);
    useEditorStore.setState({ tabs: [], activeTabId: null });
    useUIStore.setState({ activeBottomPanel: 'console', consoleVisible: false });
    resetRecipeStoreForTests();
    resetWorkspaceSqlStoreForTests();
    resetWorkspaceToolStoreForTests();
    clearPendingSessionRestoreSnapshot();
    localStorage.clear();

    Object.defineProperty(globalThis, 'window', {
      value: {
        lingua: {
          fs: {
            read: vi.fn().mockResolvedValue('restored content'),
            reopenFile: vi.fn().mockResolvedValue({
              ok: true,
              rootId: 'root-restored',
              rootPath: '/path',
              fileRelativePath: 'hello.js',
            }),
            reopenRoot: vi.fn(),
            revokeRoot: vi.fn().mockResolvedValue(true),
          },
        },
      },
      writable: true,
      configurable: true,
    });
  });

  afterEach(() => {
    useSessionStore.setState(initialSessionState, true);
    useEditorStore.setState(initialEditorState, true);
    resetRecipeStoreForTests();
    clearPendingSessionRestoreSnapshot();
    localStorage.clear();
  });

  it.each([false, true])(
    'recovers notebook edits without adopting a changed disk baseline (missing root: %s)',
    async missing => {
      const { useNotebookStore } = await import('@/stores/notebookStore');
      const { serializeNotebookDocument } = await import('#src/shared/notebookDocument');
      const { computeContentHash } = await import('#src/shared/runCapsule');
      const notebook = {
        version: 1 as const,
        id: 'recovery',
        title: 'Recovery',
        cells: [
          {
            kind: 'code' as const,
            id: 'cell',
            language: 'javascript' as const,
            source: '1',
            outputs: [{ kind: 'text' as const, stream: 'stdout' as const, text: 'prior' }],
          },
        ],
      };
      const baseline = serializeNotebookDocument(notebook);
      const hash = await computeContentHash(baseline);
      useNotebookStore.getState().installImportedNotebook('recovery-tab', notebook);
      useNotebookStore.getState().updateCellSource('recovery-tab', 'cell', '2');
      useSessionStore.setState({
        savedTabs: [
          {
            kind: 'notebook',
            notebookTabId: 'recovery-tab',
            name: 'recovery.linguanb',
            language: 'javascript',
            filePath: '/path/recovery.linguanb',
            content: baseline,
            notebookDocumentHash: hash,
          },
        ],
        savedActiveIndex: 0,
      });
      window.lingua.fs.reopenFile = vi
        .fn()
        .mockResolvedValue(
          missing
            ? { ok: false, reason: 'missing' }
            : {
                ok: true,
                rootId: 'root-restored',
                rootPath: '/path',
                fileRelativePath: 'recovery.linguanb',
              }
        );
      window.lingua.fs.read = vi
        .fn()
        .mockResolvedValue(
          serializeNotebookDocument({
            ...notebook,
            cells: [{ ...notebook.cells[0], source: 'disk changed' }],
          })
        );
      await useSessionStore.getState().restoreSession();
      const tab = useEditorStore.getState().tabs[0];
      expect(tab.kind).toBe('notebook');
      expect(tab.isDirty).toBe(true);
      expect(tab.content).toBe(baseline);
      expect(tab.notebookDocumentHash).toBe(hash);
      expect(useNotebookStore.getState().notebooks['recovery-tab'].notebook.cells[0].source).toBe(
        '2'
      );
      useNotebookStore.getState().disposeNotebookForTab('recovery-tab');
    }
  );

  it.each([
    ['unchanged', 'none'],
    ['invalid', 'invalid'],
  ] as const)(
    'keeps dirty recovered edits with one accurate notice when disk is %s',
    async (disk, expectedNotice) => {
      const { useNotebookStore } = await import('@/stores/notebookStore');
      const { serializeNotebookDocument } = await import('#src/shared/notebookDocument');
      const { computeContentHash } = await import('#src/shared/runCapsule');
      const notebook = {
        version: 1 as const,
        id: 'unchanged',
        title: 'Unchanged',
        cells: [
          {
            kind: 'code' as const,
            id: 'cell',
            language: 'javascript' as const,
            source: '1',
            outputs: [],
          },
        ],
      };
      const baseline = serializeNotebookDocument(notebook);
      useNotebookStore.getState().installImportedNotebook('unchanged-tab', notebook);
      useNotebookStore.getState().updateCellSource('unchanged-tab', 'cell', '2');
      useSessionStore.setState({
        savedTabs: [
          {
            kind: 'notebook',
            notebookTabId: 'unchanged-tab',
            name: 'unchanged.linguanb',
            language: 'javascript',
            filePath: '/path/unchanged.linguanb',
            content: baseline,
            notebookDocumentHash: await computeContentHash(baseline),
          },
        ],
        savedActiveIndex: 0,
      });
      window.lingua.fs.reopenFile = vi.fn().mockResolvedValue({
        ok: true,
        rootId: 'root-restored',
        rootPath: '/path',
        fileRelativePath: 'unchanged.linguanb',
      });
      window.lingua.fs.read = vi
        .fn()
        .mockResolvedValue(disk === 'unchanged' ? baseline : '{not a notebook');
      const pushStatusNotice = useUIStore.getState().pushStatusNotice;
      const notices = vi.fn();
      useUIStore.setState({ pushStatusNotice: notices });
      try {
        await useSessionStore.getState().restoreSession();
      } finally {
        useUIStore.setState({ pushStatusNotice });
      }
      const tab = useEditorStore.getState().tabs[0];
      expect(tab.isDirty).toBe(true);
      expect(tab.content).toBe(baseline);
      expect(useNotebookStore.getState().notebooks['unchanged-tab'].notebook.cells[0].source).toBe(
        '2'
      );
      expect(notices.mock.calls.map(([notice]) => notice.messageKey)).toEqual(
        expectedNotice === 'none' ? [] : [`notebook.document.${expectedNotice}`]
      );
      useNotebookStore.getState().disposeNotebookForTab('unchanged-tab');
    }
  );

  it('restores a notebook saved before document baselines existed as clean', async () => {
    const { useNotebookStore } = await import('@/stores/notebookStore');
    useNotebookStore.getState().createNotebookForTab('legacy-tab', 'Legacy', 'javascript');
    useSessionStore.setState({
      savedTabs: [
        {
          kind: 'notebook',
          notebookTabId: 'legacy-tab',
          name: 'Legacy.linguanb',
          language: 'javascript',
          content: '',
        },
      ],
      savedActiveIndex: 0,
    });
    await useSessionStore.getState().restoreSession();
    const tab = useEditorStore.getState().tabs[0];
    expect(tab.isDirty).toBe(false);
    expect(tab.content).not.toBe('');
    useNotebookStore.getState().disposeNotebookForTab('legacy-tab');
  });

  it('restores the saved workflow mode and coerces an unknown one', async () => {
    useSessionStore.setState({
      savedTabs: [
        { name: 'a.py', language: 'python', content: 'x = 1', workflowMode: 'run' },
        { name: 'b.py', language: 'python', content: 'y = 2', workflowMode: 'bogus' as never },
      ],
      savedActiveIndex: 0,
    });
    await useSessionStore.getState().restoreSession();
    const [first, second] = useEditorStore.getState().tabs;
    expect(first?.workflowMode).toBe('run');
    expect(second?.workflowMode).toBe('scratchpad');
  });

  it('persists notebook baseline and hash changes even for disk-backed tabs', () => {
    const tab = {
      id: 'document-tab',
      kind: 'notebook' as const,
      name: 'document.linguanb',
      language: 'javascript' as const,
      filePath: '/path/document.linguanb',
      content: 'baseline',
      notebookDocumentHash: 'a'.repeat(64),
      isDirty: false,
    };
    for (const override of [
      { content: 'new baseline' },
      { notebookDocumentHash: 'b'.repeat(64) },
    ]) {
      expect(
        sessionSnapshotEqual(
          { tabs: [tab], activeTabId: tab.id },
          { tabs: [{ ...tab, ...override }], activeTabId: tab.id }
        )
      ).toBe(false);
    }
    useEditorStore.setState({ tabs: [tab], activeTabId: tab.id });
    useSessionStore.getState().saveSession();
    expect(useSessionStore.getState().savedTabs[0]).toMatchObject({
      content: 'baseline',
      notebookDocumentHash: 'a'.repeat(64),
      notebookTabId: 'document-tab',
    });
  });

  it('should start with empty saved tabs', () => {
    const { savedTabs } = useSessionStore.getState();
    expect(savedTabs).toHaveLength(0);
  });

  it('should save the current editor session', () => {
    // Set up editor with tabs
    useEditorStore.setState({
      tabs: [
        {
          id: 'tab-1',
          name: 'hello.js',
          language: 'javascript',
          content: 'console.log("hi")',
          isDirty: false,
          filePath: '/path/hello.js',
          recipeBindingId: 'js-sort-objects',
          stdinBuffer: 'Ada',
          inputArgs: ['--mode', 'fast'],
          inputSets: [
            {
              id: 'set-happy',
              name: 'Happy path',
              stdin: 'Ada',
              args: ['--mode', 'fast'],
            },
          ],
          activeInputSetId: 'set-happy',
        },
        {
          id: 'tab-2',
          name: 'untitled.ts',
          language: 'typescript',
          content: 'const x = 42;',
          isDirty: true,
        },
      ],
      activeTabId: 'tab-1',
    });

    useSessionStore.getState().saveSession();

    const { savedTabs, savedActiveIndex } = useSessionStore.getState();
    expect(savedTabs).toHaveLength(2);
    expect(savedActiveIndex).toBe(0);

    // Disk-backed tab stores empty content (re-reads on restore)
    expect(savedTabs[0].content).toBe('');
    expect(savedTabs[0].filePath).toBe('/path/hello.js');
    expect(savedTabs[0].recipeBindingId).toBe('js-sort-objects');
    expect(savedTabs[0].inputSets).toEqual([
      {
        id: 'set-happy',
        name: 'Happy path',
        stdin: 'Ada',
        args: ['--mode', 'fast'],
      },
    ]);
    expect(savedTabs[0].activeInputSetId).toBe('set-happy');
    expect(savedTabs[0].inputArgs).toEqual(['--mode', 'fast']);

    // In-memory tab stores content
    expect(savedTabs[1].content).toBe('const x = 42;');
    expect(savedTabs[1].filePath).toBeUndefined();
  });

  it('should restore tabs from saved session', async () => {
    // Pre-populate saved session
    useSessionStore.setState({
      savedTabs: [
        {
          name: 'restored.js',
          language: 'javascript',
          content: '',
          filePath: '/path/restored.js',
        },
        {
          name: 'scratch.py',
          language: 'python',
          content: 'print("hello")',
          stdinBuffer: 'Ada',
          inputArgs: ['--count', '2'],
          inputSets: [
            {
              id: 'set-python',
              name: 'Two runs',
              stdin: 'Ada',
              args: ['--count', '2'],
            },
          ],
          activeInputSetId: 'set-python',
        },
      ],
      savedActiveIndex: 1,
    });

    await useSessionStore.getState().restoreSession();

    const { tabs, activeTabId } = useEditorStore.getState();
    expect(tabs).toHaveLength(2);

    // Disk-backed tab should have been read from disk
    expect(tabs[0].name).toBe('restored.js');
    expect(tabs[0].content).toBe('restored content');
    expect(tabs[0].filePath).toBe('/path/restored.js');

    // In-memory tab uses saved content
    expect(tabs[1].name).toBe('scratch.py');
    expect(tabs[1].content).toBe('print("hello")');
    expect(tabs[1].stdinBuffer).toBe('Ada');
    expect(tabs[1].inputSets).toEqual([
      {
        id: 'set-python',
        name: 'Two runs',
        stdin: 'Ada',
        args: ['--count', '2'],
      },
    ]);
    expect(tabs[1].activeInputSetId).toBe('set-python');
    expect(tabs[1].inputArgs).toEqual(['--count', '2']);

    // Active tab should be the second one (index 1)
    expect(activeTabId).toBe(tabs[1].id);
  });

  it('sanitizes malformed and oversized input-set state during restore', async () => {
    useSessionStore.setState({
      savedTabs: [
        {
          name: 'scratch.js',
          language: 'javascript',
          content: 'console.log(1)',
          inputSets: [
            {
              id: 'set-valid',
              name: '  Valid set  ',
              stdin: 'Ada',
              args: ['--mode', 42, 'fast'] as unknown as string[],
            },
            { id: 'set-broken', name: '', stdin: 'ignored' },
            { id: 'set-valid', name: 'Duplicate id', stdin: 'ignored' },
          ],
          activeInputSetId: 'missing-set',
          inputArgs: [
            ...Array.from({ length: 70 }, (_, index) => `arg-${index}`),
            42,
          ] as unknown as string[],
        },
      ],
      savedActiveIndex: 0,
    });

    await useSessionStore.getState().restoreSession();

    const tab = useEditorStore.getState().tabs[0];
    expect(tab?.inputSets).toEqual([
      { id: 'set-valid', name: 'Valid set', stdin: 'Ada', args: ['--mode', 'fast'] },
    ]);
    expect(tab?.activeInputSetId).toBeUndefined();
    expect(tab?.inputArgs).toHaveLength(64);
    expect(tab?.inputArgs?.[63]).toBe('arg-63');
  });

  it('restores the armed ask-mode snapshot even if autosave replaces savedTabs before restore', async () => {
    useSessionStore.setState({
      savedTabs: [
        {
          name: 'previous.js',
          language: 'javascript',
          content: 'console.log("previous")',
        },
      ],
      savedActiveIndex: 0,
    });
    expect(armPendingSessionRestoreSnapshot()).toBe(1);

    useSessionStore.setState({
      savedTabs: [
        {
          name: 'new-work.js',
          language: 'javascript',
          content: 'console.log("new work")',
        },
      ],
      savedActiveIndex: 0,
    });

    await useSessionStore.getState().restoreSession();

    const { tabs, activeTabId } = useEditorStore.getState();
    expect(tabs).toHaveLength(1);
    expect(tabs[0]?.name).toBe('previous.js');
    expect(tabs[0]?.content).toBe('console.log("previous")');
    expect(activeTabId).toBe(tabs[0]?.id);
    expect(getPendingSessionRestoreTabCount()).toBe(0);
  });

  it('restores recipe bindings into the editor tab and transient recipe store', async () => {
    useSessionStore.setState({
      savedTabs: [
        {
          name: 'js-sort-objects.js',
          language: 'javascript',
          content: 'const sorted = [];',
          recipeBindingId: 'js-sort-objects',
        },
      ],
      savedActiveIndex: 0,
    });

    await useSessionStore.getState().restoreSession();

    const { tabs } = useEditorStore.getState();
    expect(tabs).toHaveLength(1);
    expect(tabs[0].recipeBindingId).toBe('js-sort-objects');
    expect(useRecipeStore.getState().getBindingForTab(tabs[0].id)).toBe('js-sort-objects');
  });

  it('restores each tab with its last answer and drops a malformed one', async () => {
    const answer = { kind: 'code', status: 'ok', numeral: '1 – 64', unit: 'items', total: 8, ranAt: 1_700_000_000_000 } as const;
    useSessionStore.setState({
      savedTabs: [
        { name: 'squares.js', language: 'javascript', content: '[1, 2].map(n => n * n)', lastAnswer: answer },
        { name: 'SQL', language: 'sql', content: '', kind: 'sql', workspaceTabId: SQL_WORKSPACE_TAB_ID, lastAnswer: { ...answer, kind: 'sql', numeral: '12', unit: 'rows' } },
        { name: 'legacy.py', language: 'python', content: 'print(1)' },
        { name: 'tampered.js', language: 'javascript', content: '', lastAnswer: { kind: 'shell', numeral: 1 } as never },
      ],
      savedActiveIndex: 0,
    });

    await useSessionStore.getState().restoreSession();

    const tabs = useEditorStore.getState().tabs;
    expect(tabs.map(tab => tab.lastAnswer?.numeral)).toEqual(['1 – 64', '12', undefined, undefined]);
    expect(tabs[0]?.lastAnswer).toEqual(answer);
    expect(tabs[2]).not.toHaveProperty('lastAnswer');
    expect(tabs[3]).not.toHaveProperty('lastAnswer');
  });

  it('lists the answers a restore would bring back and finds one by file path', () => {
    const answer = { kind: 'code', status: 'ok', numeral: '1.24', label: 's', ranAt: 1_700_000_000_000 } as const;
    useSessionStore.setState({
      savedTabs: [
        { name: 'latencies.py', language: 'python', content: '', filePath: '/work/latencies.py', lastAnswer: answer },
        { name: 'never-ran.js', language: 'javascript', content: '' },
      ],
      savedActiveIndex: 0,
    });
    armPendingSessionRestoreSnapshot();
    useSessionStore.setState({ savedTabs: [], savedActiveIndex: -1 });

    expect(getSessionTabAnswers()).toEqual([
      { index: 0, name: 'latencies.py', language: 'python', filePath: '/work/latencies.py', lastAnswer: answer },
    ]);
    expect(lastAnswerForPath('/work/latencies.py')).toEqual(answer);
    expect(lastAnswerForPath('/work/other.py')).toBeUndefined();
  });

  it('reopens one saved tab beside the open ones and keeps the rest offered', async () => {
    useSessionStore.setState({
      savedTabs: [
        { name: 'first.js', language: 'javascript', content: '1' },
        { name: 'second.py', language: 'python', content: '2' },
        { name: 'third.ts', language: 'typescript', content: '3' },
      ],
      savedActiveIndex: 0,
    });
    useEditorStore.getState().restoreTabs([{ id: 'open', name: 'open.js', language: 'javascript', content: 'x' }], 'open');

    await useSessionStore.getState().restoreSession({ only: 1 });

    const tabs = useEditorStore.getState().tabs;
    expect(tabs.map(tab => tab.name)).toEqual(['open.js', 'second.py']);
    expect(useEditorStore.getState().activeTabId).toBe(tabs[1]?.id);
    expect(getPendingSessionRestoreSnapshot()?.savedTabs.map(tab => tab.name)).toEqual(['first.js', 'third.ts']);

    await useSessionStore.getState().restoreSession({ only: 5 });
    expect(useEditorStore.getState().tabs).toHaveLength(2);

    await useSessionStore.getState().restoreSession();
    const restored = useEditorStore.getState().tabs;
    expect(restored.map(tab => tab.name)).toEqual(['open.js', 'second.py', 'first.js', 'third.ts']);
    expect(useEditorStore.getState().activeTabId).toBe(restored[2]?.id);
    expect(getPendingSessionRestoreSnapshot()).toBeNull();
    expect(useSessionStore.getState().pendingRestoreTabs).toBe(0);
  });

  it('runs one restore at a time, so a double click opens one copy', async () => {
    useSessionStore.setState({
      savedTabs: [{ name: 'only.js', language: 'javascript', content: '1', lastAnswer: { kind: 'code', status: 'ok', numeral: '1', ranAt: 1_700_000_000_000 } }],
      savedActiveIndex: 0,
    });
    armPendingSessionRestoreSnapshot();

    await Promise.all([
      useSessionStore.getState().restoreSession({ only: 0 }),
      useSessionStore.getState().restoreSession({ only: 0 }),
    ]);

    expect(useEditorStore.getState().tabs.map(tab => tab.name)).toEqual(['only.js']);
  });

  it('reuses already-open disk, notebook, workspace, and matching scratch tabs on append restore without duplicating them', async () => {
    const { useNotebookStore } = await import('@/stores/notebookStore');
    useNotebookStore.getState().createNotebookForTab('nb-open', 'Open Notebook', 'javascript');
    useEditorStore.setState({
      tabs: [
        {
          id: 'disk-open',
          name: 'hello.js',
          language: 'javascript',
          content: 'console.log("live")',
          isDirty: false,
          filePath: '/path/hello.js',
          rootId: 'root-open',
          relativePath: 'hello.js',
        },
        {
          id: 'nb-open',
          kind: 'notebook',
          name: 'Open Notebook.linguanb',
          language: 'javascript',
          content: '{}',
          isDirty: false,
          filePath: '/path/open.linguanb',
        },
        {
          id: SQL_WORKSPACE_TAB_ID,
          kind: 'sql',
          name: 'SQL',
          language: 'sql',
          content: '',
          isDirty: false,
        },
        {
          id: 'scratch-open',
          name: 'untitled.js',
          language: 'javascript',
          content: 'const x = 1;',
          isDirty: true,
        },
      ],
      activeTabId: 'disk-open',
    });

    useSessionStore.setState({
      savedTabs: [
        {
          name: 'hello.js',
          language: 'javascript',
          content: '',
          filePath: '/path/hello.js',
        },
        {
          kind: 'notebook',
          notebookTabId: 'nb-open',
          name: 'Open Notebook.linguanb',
          language: 'javascript',
          content: '{}',
          filePath: '/path/open.linguanb',
        },
        {
          kind: 'sql',
          workspaceTabId: SQL_WORKSPACE_TAB_ID,
          name: 'SQL',
          language: 'sql',
          content: '',
        },
        {
          name: 'untitled.js',
          language: 'javascript',
          content: 'const x = 1;',
        },
        {
          name: 'untitled.js',
          language: 'javascript',
          content: 'const x = 1;',
        },
        {
          name: 'fresh.py',
          language: 'python',
          content: 'print(2)',
        },
      ],
      savedActiveIndex: 3,
    });

    await useSessionStore.getState().restoreSession();

    const { tabs, activeTabId } = useEditorStore.getState();
    expect(window.lingua.fs.reopenFile).not.toHaveBeenCalled();
    expect(tabs.map(tab => tab.name)).toEqual([
      'hello.js',
      'Open Notebook.linguanb',
      'SQL',
      'untitled.js',
      'untitled.js',
      'fresh.py',
    ]);
    // Active index 3 pointed to the first matching scratch tab, which remaps to scratch-open.
    expect(activeTabId).toBe('scratch-open');
    useNotebookStore.getState().disposeNotebookForTab('nb-open');
  });

  it('revokes a race-dropped private rootId in restoreTabs and preserves activeTabId when activeId is null on append', async () => {
    const { useProjectStore } = await import('@/stores/projectStore');
    const prevProject = useProjectStore.getState().currentProject;
    useProjectStore.setState({
      currentProject: {
        name: 'proj',
        path: '/proj',
        rootId: 'project-root' as never,
      },
    });
    try {
      useEditorStore.setState({
        tabs: [
          {
            id: 'existing-disk',
            name: 'hello.js',
            language: 'javascript',
            content: '1',
            isDirty: false,
            filePath: '/path/hello.js',
            rootId: 'root-existing',
            relativePath: 'hello.js',
          },
        ],
        activeTabId: 'existing-disk',
      });

      useEditorStore.getState().restoreTabs(
        [
          {
            id: 'race-dup-private',
            name: 'hello.js',
            language: 'javascript',
            content: '1',
            filePath: '/path/hello.js',
            rootId: 'root-race-private',
            relativePath: 'hello.js',
          },
          {
            id: 'race-dup-project',
            name: 'hello.js',
            language: 'javascript',
            content: '1',
            filePath: '/path/hello.js',
            rootId: 'project-root',
            relativePath: 'hello.js',
          },
        ],
        null,
        { append: true }
      );

      expect(useEditorStore.getState().tabs).toHaveLength(1);
      expect(useEditorStore.getState().activeTabId).toBe('existing-disk');
      expect(window.lingua.fs.revokeRoot).toHaveBeenCalledTimes(1);
      expect(window.lingua.fs.revokeRoot).toHaveBeenCalledWith('root-race-private');
    } finally {
      useProjectStore.setState({ currentProject: prevProject });
    }
  });

  it('recovers saved dirtyContent onto a clean open disk tab and preserves both drafts when the open tab is already dirty', async () => {
    useEditorStore.setState({
      tabs: [
        {
          id: 'clean-open',
          name: 'app.ts',
          language: 'typescript',
          content: 'const disk = 1;',
          isDirty: false,
          filePath: '/proj/app.ts',
          rootId: 'root-clean',
          relativePath: 'app.ts',
          diskHash: 'a'.repeat(64),
        },
        {
          id: 'dirty-open',
          name: 'other.ts',
          language: 'typescript',
          content: 'const liveEdit = 2;',
          isDirty: true,
          filePath: '/proj/other.ts',
          rootId: 'root-dirty',
          relativePath: 'other.ts',
          diskHash: 'b'.repeat(64),
        },
      ],
      activeTabId: 'clean-open',
    });

    useSessionStore.setState({
      savedTabs: [
        {
          name: 'app.ts',
          language: 'typescript',
          content: '',
          filePath: '/proj/app.ts',
          dirtyContent: 'const crashedDraft = 99;',
          diskHash: 'c'.repeat(64),
        },
        {
          name: 'other.ts',
          language: 'typescript',
          content: '',
          filePath: '/proj/other.ts',
          dirtyContent: 'const olderCrashDraft = 88;',
        },
      ],
      savedActiveIndex: 0,
    });

    await useSessionStore.getState().restoreSession();

    const { tabs } = useEditorStore.getState();
    expect(tabs).toHaveLength(3);
    expect(tabs[0]).toMatchObject({
      id: 'clean-open',
      content: 'const crashedDraft = 99;',
      isDirty: true,
      diskHash: 'c'.repeat(64),
    });
    expect(tabs[1]).toMatchObject({
      id: 'dirty-open',
      content: 'const liveEdit = 2;',
      isDirty: true,
      filePath: '/proj/other.ts',
    });
    expect(tabs[2]).toMatchObject({
      name: 'other.ts',
      content: 'const olderCrashDraft = 88;',
      isDirty: true,
    });
    expect(tabs[2]?.filePath).toBeUndefined();
  });

  it('keeps remaining identical scratch tabs across partial { only } restore and preserves scratch metadata', async () => {
    useSessionStore.setState({
      savedTabs: [
        { name: 'untitled.js', language: 'javascript', content: 'const x = 1;' },
        { name: 'untitled.js', language: 'javascript', content: 'const x = 1;' },
        {
          name: 'untitled.js',
          language: 'javascript',
          content: '',
          recipeBindingId: 'js-sort-objects',
          stdinBuffer: 'Ada',
        },
      ],
      savedActiveIndex: 2,
    });
    // Also open a blank plain untitled.js before restoring so metadata mismatch is exercised.
    useEditorStore.setState({
      tabs: [
        {
          id: 'blank-open',
          name: 'untitled.js',
          language: 'javascript',
          content: '',
          isDirty: false,
          runtimeMode: 'worker',
          workflowMode: 'scratchpad',
        },
      ],
      activeTabId: 'blank-open',
    });

    await useSessionStore.getState().restoreSession({ only: 0 });
    expect(useEditorStore.getState().tabs).toHaveLength(2);

    await useSessionStore.getState().restoreSession();
    const { tabs } = useEditorStore.getState();
    // blank-open + both 'const x = 1;' tabs + the recipe/stdin 'untitled.js' tab = 4 tabs
    expect(tabs).toHaveLength(4);
    const recipeTab = tabs.find(t => t.recipeBindingId === 'js-sort-objects');
    expect(recipeTab).toBeDefined();
    expect(recipeTab?.stdinBuffer).toBe('Ada');
  });

  it('restores the Recipe panel when the active restored tab has a recipe binding', async () => {
    useSessionStore.setState({
      savedTabs: [
        {
          name: 'js-sort-objects.js',
          language: 'javascript',
          content: 'const sorted = [];',
          recipeBindingId: 'js-sort-objects',
        },
        {
          name: 'scratch.py',
          language: 'python',
          content: 'print("hello")',
        },
      ],
      savedActiveIndex: 0,
    });

    await useSessionStore.getState().restoreSession();

    expect(useUIStore.getState()).toMatchObject({
      activeBottomPanel: 'recipe',
      consoleVisible: true,
    });
  });

  it('should handle missing files gracefully during restore', async () => {
    (window.lingua.fs.read as ReturnType<typeof vi.fn>).mockRejectedValue(new Error('ENOENT'));

    useSessionStore.setState({
      savedTabs: [
        {
          name: 'gone.rs',
          language: 'rust',
          content: '',
          filePath: '/deleted/gone.rs',
        },
      ],
      savedActiveIndex: 0,
    });

    await useSessionStore.getState().restoreSession();

    const { tabs } = useEditorStore.getState();
    expect(tabs).toHaveLength(1);
    expect(tabs[0].content).toContain('File not found');
  });

  it('restores unknown file extensions as plaintext tabs', async () => {
    useSessionStore.setState({
      savedTabs: [
        {
          name: 'notes.txt',
          language: 'javascript',
          content: '',
          filePath: '/docs/notes.txt',
        },
      ],
      savedActiveIndex: 0,
    });

    await useSessionStore.getState().restoreSession();

    const { tabs } = useEditorStore.getState();
    expect(tabs).toHaveLength(1);
    expect(tabs[0].name).toBe('notes.txt');
    expect(tabs[0].language).toBe('plaintext');
  });

  it('should not restore when there are no saved tabs', async () => {
    await useSessionStore.getState().restoreSession();
    expect(useEditorStore.getState().tabs).toHaveLength(0);
  });

  // SQL/HTTP MODEL rework — SQL and HTTP are COLLECTION workspaces: at
  // most ONE SQL tab and ONE HTTP tab, each carrying a stable constant
  // id. The collection of queries/requests rehydrates from its own
  // localStorage store, independent of the session tab — so the session
  // only needs to re-create the single container tab on the stable id.
  // A pre-rework session that encoded N per-query tabs must collapse to
  // the single workspace tab per kind WITHOUT orphaning the persisted
  // collection (it rehydrates from its own store regardless).
  describe('SQL / HTTP / Utilities workspace tab restore', () => {
    it('saves a sql workspace tab on the stable workspace id', () => {
      useEditorStore.setState({
        tabs: [
          {
            id: SQL_WORKSPACE_TAB_ID,
            name: 'SQL',
            language: 'sql',
            content: '',
            isDirty: false,
            kind: 'sql',
          },
        ],
        activeTabId: SQL_WORKSPACE_TAB_ID,
      });

      useSessionStore.getState().saveSession();

      const { savedTabs } = useSessionStore.getState();
      expect(savedTabs).toHaveLength(1);
      expect(savedTabs[0].kind).toBe('sql');
      // The persisted id is the stable workspace id, not a per-query id.
      expect(savedTabs[0].workspaceTabId).toBe(SQL_WORKSPACE_TAB_ID);
      expect(savedTabs[0].notebookTabId).toBeUndefined();
    });

    it('restores a sql workspace tab on the stable id; the collection rehydrates from its own store', async () => {
      // The collection lives in `useWorkspaceSqlStore`, rehydrated from
      // its own localStorage key — NOT keyed by the tab id. Seeding a
      // query here mirrors what the rail wrote during the prior session.
      useWorkspaceSqlStore.getState().createQuery(
        createBlankSqlQuery({
          id: 'query-uuid-1',
          name: 'Top customers',
          query: 'SELECT * FROM customers;',
        })
      );

      useSessionStore.setState({
        savedTabs: [
          {
            name: 'SQL',
            language: 'sql',
            content: '',
            kind: 'sql',
            workspaceTabId: SQL_WORKSPACE_TAB_ID,
          },
        ],
        savedActiveIndex: 0,
      });

      await useSessionStore.getState().restoreSession();

      const { tabs, activeTabId } = useEditorStore.getState();
      expect(tabs).toHaveLength(1);
      expect(tabs[0].kind).toBe('sql');
      // The single SQL workspace tab restores on the stable id.
      expect(tabs[0].id).toBe(SQL_WORKSPACE_TAB_ID);
      expect(activeTabId).toBe(SQL_WORKSPACE_TAB_ID);
      // The collection is intact — the query is still resolvable by its
      // own id, untouched by the tab restore.
      const restoredQuery = useWorkspaceSqlStore.getState().getQuery('query-uuid-1');
      expect(restoredQuery?.query).toBe('SELECT * FROM customers;');
    });

    it('round-trips a sql workspace tab through save then restore on the stable id', async () => {
      useWorkspaceSqlStore.getState().createQuery(
        createBlankSqlQuery({
          id: 'query-uuid-2',
          name: 'Revenue',
          query: 'SELECT sum(total) FROM orders;',
        })
      );
      useEditorStore.setState({
        tabs: [
          {
            id: SQL_WORKSPACE_TAB_ID,
            name: 'SQL',
            language: 'sql',
            content: '',
            isDirty: false,
            kind: 'sql',
          },
        ],
        activeTabId: SQL_WORKSPACE_TAB_ID,
      });

      // Save, then wipe the editor (simulating a reload) and restore.
      useSessionStore.getState().saveSession();
      useEditorStore.setState({ tabs: [], activeTabId: null });
      await useSessionStore.getState().restoreSession();

      const { tabs } = useEditorStore.getState();
      expect(tabs).toHaveLength(1);
      expect(tabs[0].id).toBe(SQL_WORKSPACE_TAB_ID);
      // The collection survived independently.
      expect(useWorkspaceSqlStore.getState().getQuery('query-uuid-2')?.query).toBe(
        'SELECT sum(total) FROM orders;'
      );
    });

    it('restores an http workspace tab on the stable id; the collection rehydrates from its own store', async () => {
      const blank = createBlankHttpRequest({
        id: 'request-uuid-1',
        name: 'Fetch user',
      });
      useWorkspaceToolStore.getState().createRequest({
        ...blank,
        method: 'POST',
        url: 'https://api.example.com/users',
      });

      useSessionStore.setState({
        savedTabs: [
          {
            name: 'HTTP',
            language: 'http',
            content: '',
            kind: 'http',
            workspaceTabId: HTTP_WORKSPACE_TAB_ID,
          },
        ],
        savedActiveIndex: 0,
      });

      await useSessionStore.getState().restoreSession();

      const { tabs } = useEditorStore.getState();
      expect(tabs).toHaveLength(1);
      expect(tabs[0].kind).toBe('http');
      expect(tabs[0].id).toBe(HTTP_WORKSPACE_TAB_ID);
      const restoredRequest = useWorkspaceToolStore.getState().getRequest('request-uuid-1');
      expect(restoredRequest?.url).toBe('https://api.example.com/users');
      expect(restoredRequest?.method).toBe('POST');
    });

    it('saves and restores the utilities workspace tab on the stable id', async () => {
      useEditorStore.setState({
        tabs: [
          {
            id: UTILITIES_WORKSPACE_TAB_ID,
            name: 'Utilities',
            language: 'utilities',
            content: '',
            isDirty: false,
            kind: 'utilities',
          },
        ],
        activeTabId: UTILITIES_WORKSPACE_TAB_ID,
      });

      useSessionStore.getState().saveSession();

      const { savedTabs } = useSessionStore.getState();
      expect(savedTabs).toHaveLength(1);
      expect(savedTabs[0].kind).toBe('utilities');
      expect(savedTabs[0].workspaceTabId).toBe(UTILITIES_WORKSPACE_TAB_ID);

      useEditorStore.setState({ tabs: [], activeTabId: null });
      await useSessionStore.getState().restoreSession();

      const { tabs, activeTabId } = useEditorStore.getState();
      expect(tabs).toHaveLength(1);
      expect(tabs[0]).toMatchObject({
        id: UTILITIES_WORKSPACE_TAB_ID,
        name: 'Utilities',
        language: 'utilities',
        kind: 'utilities',
      });
      expect(activeTabId).toBe(UTILITIES_WORKSPACE_TAB_ID);
    });

    it('MIGRATION: a legacy per-query session collapses to one sql + one http workspace tab without orphaning the collection', async () => {
      // Pre-rework, each query/request had its OWN `kind: 'sql'` /
      // `kind: 'http'` FileTab keyed by the query/request id. The
      // collection was likewise keyed by those ids. Seed three queries
      // and two requests with the legacy per-entry ids.
      for (const [id, query] of [
        ['legacy-sql-1', 'SELECT 1;'],
        ['legacy-sql-2', 'SELECT 2;'],
        ['legacy-sql-3', 'SELECT 3;'],
      ] as const) {
        useWorkspaceSqlStore.getState().createQuery(createBlankSqlQuery({ id, name: id, query }));
      }
      for (const [id, url] of [
        ['legacy-http-1', 'https://a.dev'],
        ['legacy-http-2', 'https://b.dev'],
      ] as const) {
        const blank = createBlankHttpRequest({ id, name: id });
        useWorkspaceToolStore.getState().createRequest({ ...blank, url });
      }

      // A legacy session: one FileTab per query/request, ids = entry ids.
      useSessionStore.setState({
        savedTabs: [
          { name: 'q1', language: 'sql', content: '', kind: 'sql', workspaceTabId: 'legacy-sql-1' },
          { name: 'q2', language: 'sql', content: '', kind: 'sql', workspaceTabId: 'legacy-sql-2' },
          { name: 'q3', language: 'sql', content: '', kind: 'sql', workspaceTabId: 'legacy-sql-3' },
          {
            name: 'r1',
            language: 'http',
            content: '',
            kind: 'http',
            workspaceTabId: 'legacy-http-1',
          },
          {
            name: 'r2',
            language: 'http',
            content: '',
            kind: 'http',
            workspaceTabId: 'legacy-http-2',
          },
        ],
        // The active tab was the second SQL query — it must remap onto
        // the single surviving SQL workspace tab.
        savedActiveIndex: 1,
      });

      await useSessionStore.getState().restoreSession();

      const { tabs, activeTabId } = useEditorStore.getState();
      // Collapsed: exactly one SQL tab + one HTTP tab, on the stable ids.
      const sqlTabs = tabs.filter(t => t.kind === 'sql');
      const httpTabs = tabs.filter(t => t.kind === 'http');
      expect(sqlTabs).toHaveLength(1);
      expect(httpTabs).toHaveLength(1);
      expect(sqlTabs[0]!.id).toBe(SQL_WORKSPACE_TAB_ID);
      expect(httpTabs[0]!.id).toBe(HTTP_WORKSPACE_TAB_ID);
      expect(tabs).toHaveLength(2);
      // The active index (a legacy SQL duplicate) remaps onto the single
      // surviving SQL workspace tab — never an orphan id.
      expect(activeTabId).toBe(SQL_WORKSPACE_TAB_ID);

      // CRITICAL: the collection is NOT orphaned — every legacy query +
      // request still resolves by its own id, so no user work is lost.
      const sql = useWorkspaceSqlStore.getState();
      expect(sql.queries).toHaveLength(3);
      expect(sql.getQuery('legacy-sql-1')?.query).toBe('SELECT 1;');
      expect(sql.getQuery('legacy-sql-2')?.query).toBe('SELECT 2;');
      expect(sql.getQuery('legacy-sql-3')?.query).toBe('SELECT 3;');
      const tool = useWorkspaceToolStore.getState();
      expect(tool.requests).toHaveLength(2);
      expect(tool.getRequest('legacy-http-1')?.url).toBe('https://a.dev');
      expect(tool.getRequest('legacy-http-2')?.url).toBe('https://b.dev');
    });

    it('falls back to a plain tab when a sql kind is missing workspaceTabId', async () => {
      // Corrupt session entry: `kind: 'sql'` but no `workspaceTabId`.
      // The restore drops the discriminator rather than minting a
      // workspace tab from a half-written entry.
      useSessionStore.setState({
        savedTabs: [
          {
            name: 'Orphaned query',
            language: 'sql',
            content: '',
            kind: 'sql',
          },
        ],
        savedActiveIndex: 0,
      });

      await useSessionStore.getState().restoreSession();

      const { tabs } = useEditorStore.getState();
      expect(tabs).toHaveLength(1);
      expect(tabs[0].kind).toBeUndefined();
    });
  });

  describe('sessionSnapshotEqual', () => {
    const baseTab = (overrides: Record<string, unknown> = {}) => ({
      id: 'tab-1',
      name: 'untitled.ts',
      language: 'typescript' as const,
      content: 'const x = 1;',
      isDirty: false,
      ...overrides,
    });

    const snapshot = (tabs: ReturnType<typeof baseTab>[], activeTabId: string | null = 'tab-1') =>
      ({ tabs, activeTabId }) as Parameters<typeof sessionSnapshotEqual>[0];

    it('treats transient-only mutations as equal (the §3.10 noise)', () => {
      const a = snapshot([baseTab()]);
      const b = snapshot([
        baseTab({ isDirty: true, executionState: 'running', parseError: 'boom' }),
      ]);
      expect(sessionSnapshotEqual(a, b)).toBe(true);
    });

    it('short-circuits on referential equality of the tabs array', () => {
      const tabs = [baseTab()];
      expect(sessionSnapshotEqual(snapshot(tabs), snapshot(tabs))).toBe(true);
    });

    it('ignores content edits on disk-backed tabs (serialized as empty either way)', () => {
      const a = snapshot([baseTab({ filePath: '/p/a.ts', content: 'v1' })]);
      const b = snapshot([baseTab({ filePath: '/p/a.ts', content: 'v2 edited' })]);
      expect(sessionSnapshotEqual(a, b)).toBe(true);
    });

    it.each([
      ['id', { id: 'tab-other' }],
      ['name', { name: 'renamed.ts' }],
      ['language', { language: 'javascript' }],
      ['content (untitled tab)', { content: 'const x = 2;' }],
      ['filePath', { filePath: '/p/a.ts' }],
      ['runtimeMode', { runtimeMode: 'node' }],
      ['workflowMode', { workflowMode: 'debug' }],
      ['stdinBuffer', { stdinBuffer: 'line1\n' }],
      ['inputSets', { inputSets: [{ id: 'set-1', name: 'Happy', stdin: 'line1' }] }],
      ['activeInputSetId', { activeInputSetId: 'set-1' }],
      ['inputArgs', { inputArgs: ['--fast'] }],
      ['recipeBindingId', { recipeBindingId: 'js-sort-objects' }],
      ['lastAnswer', { lastAnswer: { kind: 'code', status: 'ok', numeral: '64', ranAt: 1_700_000_000_000 } }],
      ['kind', { kind: 'notebook' }],
    ] as const)('flips on persisted tab field: %s', (_label, override) => {
      const a = snapshot([baseTab()]);
      const b = snapshot([baseTab(override)]);
      expect(sessionSnapshotEqual(a, b)).toBe(false);
    });

    it('flips on activeTabId, tab count, and tab order', () => {
      const tabA = baseTab();
      const tabB = baseTab({ id: 'tab-2', name: 'other.ts' });
      expect(sessionSnapshotEqual(snapshot([tabA]), snapshot([tabA], null))).toBe(false);
      expect(sessionSnapshotEqual(snapshot([tabA]), snapshot([tabA, tabB]))).toBe(false);
      expect(sessionSnapshotEqual(snapshot([tabA, tabB]), snapshot([tabB, tabA]))).toBe(false);
    });

    // serialization-identity lock. The helper's BINDING
    // CONTRACT with saveSession() is enforced here: states the helper
    // calls equal must serialize byte-identically, and every persisted
    // field must both flip the equality and change the serialized
    // snapshot. If saveSession learns a new field without teaching the
    // helper, the equal-pair assertion below starts failing the moment
    // a test (or reviewer) adds that field to the transient list; the
    // per-field list keeps the reverse direction honest.
    const serializeCurrentSession = (): string => {
      useSessionStore.getState().saveSession();
      const { savedTabs, savedActiveIndex } = useSessionStore.getState();
      return JSON.stringify({ savedTabs, savedActiveIndex });
    };

    it('states judged equal serialize byte-identically through saveSession', () => {
      const a = snapshot([baseTab()]);
      const b = snapshot([baseTab({ isDirty: true, executionState: 'success', parseError: null })]);
      expect(sessionSnapshotEqual(a, b)).toBe(true);

      useEditorStore.setState({ tabs: a.tabs, activeTabId: a.activeTabId });
      const serializedA = serializeCurrentSession();
      useEditorStore.setState({ tabs: b.tabs, activeTabId: b.activeTabId });
      const serializedB = serializeCurrentSession();
      expect(serializedB).toBe(serializedA);
    });

    it.each([
      ['name', { name: 'renamed.ts' }],
      ['language', { language: 'javascript' }],
      ['content (untitled tab)', { content: 'const x = 2;' }],
      ['filePath', { filePath: '/p/a.ts' }],
      ['runtimeMode', { runtimeMode: 'node' }],
      ['workflowMode', { workflowMode: 'debug' }],
      ['stdinBuffer', { stdinBuffer: 'line1\n' }],
      ['inputSets', { inputSets: [{ id: 'set-1', name: 'Happy', stdin: 'line1' }] }],
      ['activeInputSetId', { activeInputSetId: 'set-1' }],
      ['inputArgs', { inputArgs: ['--fast'] }],
      ['recipeBindingId', { recipeBindingId: 'js-sort-objects' }],
      ['lastAnswer', { lastAnswer: { kind: 'code', status: 'ok', numeral: '64', ranAt: 1_700_000_000_000 } }],
      ['kind (notebook, also feeds notebookTabId)', { kind: 'notebook' }],
      ['kind (sql, also feeds workspaceTabId)', { kind: 'sql' }],
    ] as const)(
      'persisted field %s flips equality AND changes the serialized snapshot',
      (_label, override) => {
        const before = snapshot([baseTab()]);
        const after = snapshot([baseTab(override)]);
        expect(sessionSnapshotEqual(before, after)).toBe(false);

        useEditorStore.setState({ tabs: before.tabs, activeTabId: before.activeTabId });
        const serializedBefore = serializeCurrentSession();
        useEditorStore.setState({ tabs: after.tabs, activeTabId: after.activeTabId });
        const serializedAfter = serializeCurrentSession();
        expect(serializedAfter).not.toBe(serializedBefore);
      }
    );

    it('activeTabId change flips equality AND moves savedActiveIndex', () => {
      const tabs = [baseTab()];
      expect(sessionSnapshotEqual(snapshot(tabs, 'tab-1'), snapshot(tabs, null))).toBe(false);

      useEditorStore.setState({ tabs, activeTabId: 'tab-1' });
      const serializedActive = serializeCurrentSession();
      useEditorStore.setState({ tabs, activeTabId: null });
      const serializedInactive = serializeCurrentSession();
      expect(serializedInactive).not.toBe(serializedActive);
    });
  });
});
