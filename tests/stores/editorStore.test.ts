import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

const { mockTrackEvent } = vi.hoisted(() => ({
  mockTrackEvent: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('@/utils/telemetry', () => ({
  trackEvent: mockTrackEvent,
}));

import {
  useEditorStore,
  createDefaultTab,
  SQL_WORKSPACE_TAB_ID,
  HTTP_WORKSPACE_TAB_ID,
  UTILITIES_WORKSPACE_TAB_ID,
} from '@/stores/editorStore';
import { useDependencyDetectionStore } from '@/stores/dependencyDetectionStore';
import { resetRecipeStoreForTests, useRecipeStore } from '@/stores/recipeStore';
import { resetNotebookStoreForTests, useNotebookStore } from '@/stores/notebookStore';
import { useUtilityHistoryStore } from '@/stores/utilityHistoryStore';
import { useUtilityWorkspaceStore } from '@/stores/utilityWorkspaceStore';
import { useLicenseStore } from '@/stores/licenseStore';
import { useSettingsStore } from '@/stores/settingsStore';
import { useUIStore } from '@/stores/uiStore';
import {
  serializeNotebookDocument,
  parseNotebookDocument,
} from '../../src/shared/notebookDocument';
import { computeContentHash } from '../../src/shared/runCapsule';
import { createBlankNotebook, type NotebookV1 } from '../../src/shared/notebook';
import { pluginRegistry } from '@/plugins';
import { luaPlugin } from '@/plugins/lua-runner';

function setActiveProLicense(): void {
  // The existing editor-store suite predates the tab budget and opens multiple
  // tabs per test. Seed a Pro license so those flows bypass the Free
  // ceiling — each gate test below resets the tier back to free
  // inside its own body.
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
          issuedTo: 'test@example.com',
          issuedAt: new Date().toISOString(),
          supportWindowEndsAt: new Date(Date.now() + 86_400_000).toISOString(),
          entitlements: [],
        },
      },
    },
    lastVerifiedAt: Date.now(),
  });
}

const browserStorage = window.localStorage;

describe('editorStore', () => {
  const initialState = useEditorStore.getState();
  const initialUIState = useUIStore.getState();

  beforeEach(() => {
    useDependencyDetectionStore.getState().clear();
    useEditorStore.setState({
      tabs: [],
      activeTabId: null,
    });
    resetRecipeStoreForTests();
    resetNotebookStoreForTests();
    useUtilityHistoryStore.setState({
      history: {},
      persistEnabled: {},
      favorites: [],
    });
    useUtilityWorkspaceStore.setState({ activeUtilityId: 'json', pendingUtilityInput: null });
    useUIStore.setState({ statusNotice: null });
    useSettingsStore.setState({ notebookDefaultCellLanguage: 'javascript' });
    setActiveProLicense();
    if (!pluginRegistry.get(luaPlugin.id)) {
      pluginRegistry.register(luaPlugin);
    }

    Object.defineProperty(globalThis, 'window', {
      value: {
        localStorage: browserStorage,
        lingua: {
          fs: {
            read: vi.fn().mockResolvedValue('file content'),
            write: vi.fn().mockResolvedValue(true),
            writeDocument: vi.fn().mockResolvedValue({ status: 'saved', hash: 'a'.repeat(64) }),
            selectFile: vi.fn().mockResolvedValue({ canceled: true }),
            saveDialog: vi.fn().mockResolvedValue({ canceled: true }),
            reopenRoot: vi.fn().mockResolvedValue({ ok: false, error: 'not-found' }),
            revokeRoot: vi.fn().mockResolvedValue(true),
          },
          confirmCloseTab: vi.fn().mockResolvedValue(2), // Cancel by default
        },
      },
      writable: true,
      configurable: true,
    });
  });

  afterEach(() => {
    useDependencyDetectionStore.getState().clear();
    resetRecipeStoreForTests();
    resetNotebookStoreForTests();
    useUtilityHistoryStore.setState({
      history: {},
      persistEnabled: {},
      favorites: [],
    });
    useUtilityWorkspaceStore.setState({ activeUtilityId: 'json', pendingUtilityInput: null });
    useEditorStore.setState(initialState, true);
    useUIStore.setState(initialUIState, true);
    localStorage.clear();
  });

  it('should start with no tabs', () => {
    const state = useEditorStore.getState();
    expect(state.tabs).toHaveLength(0);
    expect(state.activeTabId).toBeNull();
  });

  it('should create a default tab with correct language content', () => {
    const tab = createDefaultTab('javascript');
    expect(tab.language).toBe('javascript');
    expect(tab.name).toMatch(/\.js$/);
    // The Scratchpad seed showcases `//=>` + the
    // pinned `// @watch` instead of a `console.log`. Asserting the
    // marker survives template refreshes (a contributor reverting
    // the demo would fail this test).
    expect(tab.content).toContain('@watch');
    expect(tab.content).toContain('//=>');
    expect(tab.id).toBeTruthy();
  });

  it('should add a tab and set it active', () => {
    const tab = createDefaultTab('javascript');
    useEditorStore.getState().addTab(tab);

    const state = useEditorStore.getState();
    expect(state.tabs).toHaveLength(1);
    expect(state.activeTabId).toBe(tab.id);
    expect(state.tabs[0].isDirty).toBe(false);
  });

  it('should update tab content and mark dirty', () => {
    const tab = createDefaultTab('typescript');
    const { addTab } = useEditorStore.getState();
    addTab(tab);

    useEditorStore.getState().updateContent(tab.id, 'const x: number = 42;');

    const state = useEditorStore.getState();
    expect(state.tabs[0].content).toBe('const x: number = 42;');
    expect(state.tabs[0].isDirty).toBe(true);
  });

  it('should remove a tab', () => {
    const tab1 = createDefaultTab('javascript');
    const tab2 = createDefaultTab('python');
    const { addTab } = useEditorStore.getState();
    addTab(tab1);
    addTab(tab2);

    useEditorStore.getState().removeTab(tab1.id);

    const state = useEditorStore.getState();
    expect(state.tabs).toHaveLength(1);
    expect(state.tabs[0].id).toBe(tab2.id);
  });

  it('should switch active tab when removing the active one', () => {
    const tab1 = createDefaultTab('javascript');
    const tab2 = createDefaultTab('python');
    const { addTab } = useEditorStore.getState();
    addTab(tab1);
    addTab(tab2);

    // tab2 is active (last added)
    useEditorStore.getState().removeTab(tab2.id);

    const state = useEditorStore.getState();
    expect(state.activeTabId).toBe(tab1.id);
  });

  it('should set active tab to null when removing the only tab', () => {
    const tab = createDefaultTab('go');
    useEditorStore.getState().addTab(tab);
    useEditorStore.getState().removeTab(tab.id);

    const state = useEditorStore.getState();
    expect(state.tabs).toHaveLength(0);
    expect(state.activeTabId).toBeNull();
  });

  it('should mark a tab as saved', () => {
    const tab = createDefaultTab('rust');
    useEditorStore.getState().addTab(tab);
    useEditorStore.getState().updateContent(tab.id, 'fn main() {}');
    expect(useEditorStore.getState().tabs[0].isDirty).toBe(true);

    useEditorStore.getState().markSaved(tab.id);
    expect(useEditorStore.getState().tabs[0].isDirty).toBe(false);
  });

  it('should create tabs for all supported languages', () => {
    const languages = ['javascript', 'typescript', 'go', 'python', 'rust'] as const;
    for (const lang of languages) {
      const tab = createDefaultTab(lang);
      expect(tab.language).toBe(lang);
      expect(tab.content.length).toBeGreaterThan(0);
    }
  });

  it('should create a default tab for a registered plugin language', () => {
    const tab = createDefaultTab('lua');
    expect(tab.language).toBe('lua');
    expect(tab.name).toMatch(/\.lua$/);
    expect(tab.content).toContain('Lua example');
  });

  describe('queued project open context', () => {
    it('does not refocus an existing buffer after context changes during a lazy load', async () => {
      useEditorStore.setState({
        tabs: [
          {
            id: 'existing',
            name: 'main.js',
            language: 'javascript',
            content: 'dirty buffer',
            isDirty: true,
            rootId: 'root-a',
            relativePath: 'main.js',
          },
          {
            id: 'current',
            name: 'current.js',
            language: 'javascript',
            content: '',
            isDirty: false,
          },
        ],
        activeTabId: 'current',
      });
      let live = true;
      const opening = useEditorStore
        .getState()
        .openFile('root-a', 'main.js', 'main.js', 'javascript', undefined, () => live);
      live = false;
      await opening;
      expect(useEditorStore.getState().activeTabId).toBe('current');
      expect(window.lingua.fs.read).not.toHaveBeenCalled();
      expect(useEditorStore.getState().tabs[0].content).toBe('dirty buffer');
    });
    it('discards a read whose document or project context changed while pending', async () => {
      let resolveRead: (source: string) => void = () => {
        throw new Error('Read not started');
      };
      vi.mocked(window.lingua.fs.read).mockReturnValue(
        new Promise(resolve => {
          resolveRead = resolve;
        })
      );
      let live = true;
      const opening = useEditorStore
        .getState()
        .openFile('root-a', 'late.js', 'late.js', 'javascript', undefined, () => live);
      await vi.waitFor(() => expect(window.lingua.fs.read).toHaveBeenCalledOnce());
      live = false;
      resolveRead('late source');
      await opening;
      expect(useEditorStore.getState().tabs).toEqual([]);
      expect(useEditorStore.getState().activeTabId).toBeNull();
    });
  });

  describe('openFileFromDisk', () => {
    it('should do nothing if user cancels the file picker', async () => {
      (window.lingua.fs.selectFile as ReturnType<typeof vi.fn>).mockResolvedValue({
        canceled: true,
      });

      await useEditorStore.getState().openFileFromDisk();
      expect(useEditorStore.getState().tabs).toHaveLength(0);
    });

    it('should open a file selected from the picker', async () => {
      (window.lingua.fs.selectFile as ReturnType<typeof vi.fn>).mockResolvedValue({
        canceled: false,
        rootId: 'root-1',
        rootPath: '/test',
        fileRelativePath: 'hello.ts',
        fileName: 'hello.ts',
        content: 'file content',
      });

      await useEditorStore.getState().openFileFromDisk();

      const { tabs } = useEditorStore.getState();
      expect(tabs).toHaveLength(1);
      expect(tabs[0].filePath).toBe('/test/hello.ts');
      expect(tabs[0].rootId).toBe('root-1');
      expect(tabs[0].relativePath).toBe('hello.ts');
      expect(tabs[0].name).toBe('hello.ts');
      expect(tabs[0].language).toBe('typescript');
      expect(tabs[0].content).toBe('file content');
    });

    it('builds a sane display path for web single-file capabilities', async () => {
      (window.lingua.fs.selectFile as ReturnType<typeof vi.fn>).mockResolvedValue({
        canceled: false,
        rootId: 'root-web-single',
        rootPath: '/',
        fileRelativePath: 'hello.ts',
        fileName: 'hello.ts',
        content: 'file content',
      });

      await useEditorStore.getState().openFileFromDisk();

      const { tabs } = useEditorStore.getState();
      expect(tabs).toHaveLength(1);
      expect(tabs[0].filePath).toBe('/hello.ts');
    });

    it('activates an already-open file and revokes the newly minted picker root', async () => {
      const existing: ReturnType<typeof createDefaultTab> = {
        ...createDefaultTab('typescript'),
        id: 'existing-tab',
        name: 'hello.ts',
        filePath: '/test/hello.ts',
        rootId: 'root-existing',
        relativePath: 'hello.ts',
        content: 'old content',
      };
      useEditorStore.getState().addTab(existing);
      (window.lingua.fs.selectFile as ReturnType<typeof vi.fn>).mockResolvedValue({
        canceled: false,
        rootId: 'root-new',
        rootPath: '/test',
        fileRelativePath: 'hello.ts',
        fileName: 'hello.ts',
        content: 'new content',
      });

      await useEditorStore.getState().openFileFromDisk();

      const { tabs, activeTabId } = useEditorStore.getState();
      expect(tabs).toHaveLength(1);
      expect(activeTabId).toBe('existing-tab');
      expect(window.lingua.fs.revokeRoot).toHaveBeenCalledWith('root-new');
    });

    it('should open unknown extensions in plaintext instead of forcing javascript', async () => {
      (window.lingua.fs.selectFile as ReturnType<typeof vi.fn>).mockResolvedValue({
        canceled: false,
        rootId: 'root-2',
        rootPath: '/test',
        fileRelativePath: 'notes.txt',
        fileName: 'notes.txt',
        content: 'just text',
      });

      await useEditorStore.getState().openFileFromDisk();

      const { tabs } = useEditorStore.getState();
      expect(tabs).toHaveLength(1);
      expect(tabs[0].name).toBe('notes.txt');
      expect(tabs[0].language).toBe('plaintext');
    });
  });

  describe('project notebook documents', () => {
    async function openNotebook() {
      const original = { outputs: [] };
      const notebook: NotebookV1 = {
        ...createBlankNotebook({ id: 'document-fixture', title: 'Fixture' }),
        cells: [
          {
            ...original,
            id: 'js',
            kind: 'code',
            language: 'javascript',
            source: 'console.log(1)',
            outputs: [{ kind: 'text', text: '1', stream: 'stdout' }],
          },
          {
            ...original,
            id: 'ts',
            kind: 'code',
            language: 'typescript',
            source: 'const n: number = 2;',
          },
          { ...original, id: 'py', kind: 'code', language: 'python', source: 'print(3)' },
          { ...original, id: 'sql', kind: 'code', language: 'sql', source: 'select 4;' },
          { id: 'md', kind: 'markdown', source: '# Evidence' },
        ],
      };
      const raw = serializeNotebookDocument(notebook, { executionOrder: { js: 1, py: 2 } });
      vi.mocked(window.lingua.fs.read).mockResolvedValue(raw);
      await useEditorStore
        .getState()
        .openFile(
          'project-root',
          'folder/fixture.linguanb',
          'fixture.linguanb',
          'plaintext',
          '/project/folder/fixture.linguanb'
        );
      return { id: useEditorStore.getState().activeTabId!, raw, notebook };
    }
    it('opens v1 losslessly and restores outputs as stale without executing', async () => {
      const { id, raw, notebook } = await openNotebook();
      expect(useNotebookStore.getState().notebooks[id]).toMatchObject({
        notebook,
        cellExecutionOrder: { js: 1, py: 2 },
        cellRunStatus: { js: 'stale', py: 'stale' },
      });
      expect(useEditorStore.getState().tabs[0]).toMatchObject({
        kind: 'notebook',
        isDirty: false,
        notebookDocumentHash: await computeContentHash(raw),
      });
      expect(window.lingua.fs.writeDocument).not.toHaveBeenCalled();
    });
    it('tracks the persistible snapshot, not kernel statuses or durations', async () => {
      const { id } = await openNotebook();
      const store = useNotebookStore.getState();
      store.setCellRunStatus(id, 'js', 'running');
      store.setCellDurationMs(id, 'js', 32);
      expect(useEditorStore.getState().tabs[0].isDirty).toBe(false);
      store.updateCellSource(id, 'js', 'changed');
      expect(useEditorStore.getState().tabs[0].isDirty).toBe(true);
      store.updateCellSource(id, 'js', 'console.log(1)');
      expect(useEditorStore.getState().tabs[0].isDirty).toBe(false);
      store.setCellExecutionOrder(id, 'ts');
      expect(useEditorStore.getState().tabs[0].isDirty).toBe(true);
    });
    it('uses only capabilities and preserves newer edits during a save and tab switch', async () => {
      const { id } = await openNotebook();
      useNotebookStore.getState().updateCellSource(id, 'js', 'before-save');
      let finish!: (result: { status: 'saved'; hash: string }) => void;
      vi.mocked(window.lingua.fs.writeDocument).mockImplementationOnce(
        () =>
          new Promise(resolve => {
            finish = resolve;
          })
      );
      const saving = useEditorStore.getState().saveTabById(id);
      await vi.waitFor(() => expect(window.lingua.fs.writeDocument).toHaveBeenCalledOnce());
      const written = vi.mocked(window.lingua.fs.writeDocument).mock.calls[0];
      expect(written.slice(0, 2)).toEqual(['project-root', 'folder/fixture.linguanb']);
      expect(parseNotebookDocument(written[2]).ok).toBe(true);
      useNotebookStore.getState().updateCellSource(id, 'js', 'while-saving');
      const other = createDefaultTab('javascript');
      useEditorStore.getState().addTab(other);
      finish({ status: 'saved', hash: await computeContentHash(written[2]) });
      expect(await saving).toBe(true);
      expect(useEditorStore.getState().activeTabId).toBe(other.id);
      expect(useEditorStore.getState().tabs.find(t => t.id === id)?.isDirty).toBe(true);
      expect(useNotebookStore.getState().getNotebookForTab(id)?.cells[0]?.source).toBe(
        'while-saving'
      );
    });
    it.each(['conflict', 'error'])('keeps the dirty document after %s', async mode => {
      const { id } = await openNotebook();
      useNotebookStore.getState().updateCellSource(id, 'js', 'unsaved');
      if (mode === 'conflict')
        vi.mocked(window.lingua.fs.writeDocument).mockResolvedValue({
          status: 'conflict',
          actualHash: 'b'.repeat(64),
        });
      else vi.mocked(window.lingua.fs.writeDocument).mockRejectedValue(new Error('revoked'));
      expect(await useEditorStore.getState().saveTabById(id)).toBe(false);
      expect(useEditorStore.getState().tabs[0].isDirty).toBe(true);
      expect(useNotebookStore.getState().getNotebookForTab(id)?.cells[0]?.source).toBe('unsaved');
    });
    it('does not discard a cell edited during the close-save operation', async () => {
      const { id } = await openNotebook();
      useNotebookStore.getState().updateCellSource(id, 'js', 'before');
      vi.mocked(window.lingua.confirmCloseTab).mockResolvedValue(0);
      vi.mocked(window.lingua.fs.writeDocument).mockImplementation(async () => {
        useNotebookStore.getState().updateCellSource(id, 'js', 'after');
        return { status: 'saved', hash: 'a'.repeat(64) };
      });
      expect(await useEditorStore.getState().closeTab(id)).toBe(false);
      expect(useEditorStore.getState().tabs.some(t => t.id === id && t.isDirty)).toBe(true);
    });
    it('rejects malformed documents and Free notebook opens without creating tabs', async () => {
      vi.mocked(window.lingua.fs.read).mockResolvedValue('not a document');
      await useEditorStore.getState().openFile('root', 'bad.linguanb', 'bad.linguanb', 'plaintext');
      expect(useEditorStore.getState().tabs).toEqual([]);
      useLicenseStore.setState({ token: null, status: { kind: 'free' }, lastVerifiedAt: null });
      vi.mocked(window.lingua.fs.read).mockClear();
      await useEditorStore
        .getState()
        .openFile('root', 'good.linguanb', 'good.linguanb', 'plaintext');
      expect(window.lingua.fs.read).not.toHaveBeenCalled();
      expect(useEditorStore.getState().tabs).toEqual([]);
    });
  });

  describe('saveActiveTabAs', () => {
    it('should do nothing if user cancels the save dialog', async () => {
      const tab = createDefaultTab('javascript');
      useEditorStore.getState().addTab(tab);
      useEditorStore.getState().updateContent(tab.id, 'modified');

      await useEditorStore.getState().saveActiveTabAs();

      const { tabs } = useEditorStore.getState();
      expect(tabs[0].filePath).toBeUndefined();
      expect(tabs[0].isDirty).toBe(true);
    });

    it('should save and update tab identity on successful Save As', async () => {
      (window.lingua.fs.saveDialog as ReturnType<typeof vi.fn>).mockResolvedValue({
        canceled: false,
        rootId: 'root-save-1',
        rootPath: '/saved',
        fileRelativePath: 'script.py',
      });

      const tab = createDefaultTab('python');
      useEditorStore.getState().addTab(tab);
      useEditorStore.getState().updateContent(tab.id, 'print("saved")');

      await useEditorStore.getState().saveActiveTabAs();

      const { tabs } = useEditorStore.getState();
      expect(tabs[0].filePath).toBe('/saved/script.py');
      expect(tabs[0].rootId).toBe('root-save-1');
      expect(tabs[0].relativePath).toBe('script.py');
      expect(tabs[0].name).toBe('script.py');
      expect(tabs[0].language).toBe('python');
      expect(tabs[0].isDirty).toBe(false);
      expect(window.lingua.fs.writeDocument).toHaveBeenCalledWith(
        'root-save-1',
        'script.py',
        'print("saved")',
        expect.anything()
      );
    });

    it('uses the notebook default language when creating a new notebook tab', () => {
      useSettingsStore.setState({ notebookDefaultCellLanguage: 'typescript' });

      const tabId = useEditorStore.getState().addNotebookTab({ title: 'Notebook draft' });

      expect(tabId).toBeTruthy();
      expect(useEditorStore.getState().tabs.find(tab => tab.id === tabId)).toMatchObject({
        language: 'typescript',
        kind: 'notebook',
      });
      const codeCell = useNotebookStore
        .getState()
        .getNotebookForTab(tabId!)!
        .cells.find(cell => cell.kind === 'code')!;
      expect(codeCell.kind).toBe('code');
      if (codeCell.kind !== 'code') return;
      expect(codeCell.language).toBe('typescript');
    });

    it('keeps a notebook in memory when Save As is cancelled', async () => {
      const tabId = useEditorStore.getState().addNotebookTab({ title: 'Notebook draft' });
      expect(tabId).toBeTruthy();

      await useEditorStore.getState().saveActiveTabAs();

      expect(window.lingua.fs.saveDialog).toHaveBeenCalledOnce();
      expect(window.lingua.fs.writeDocument).not.toHaveBeenCalled();
      expect(window.lingua.fs.write).not.toHaveBeenCalled();
      expect(useNotebookStore.getState().getNotebookForTab(tabId!)).not.toBeNull();
      expect(useUIStore.getState().statusNotice).toBeNull();
    });

    it('keeps only the file name when Save As returns a Windows root path', async () => {
      (window.lingua.fs.saveDialog as ReturnType<typeof vi.fn>).mockResolvedValue({
        canceled: false,
        rootId: 'root-save-win',
        rootPath: 'C:\\saved',
        fileRelativePath: 'script.py',
      });

      const tab = createDefaultTab('python');
      useEditorStore.getState().addTab(tab);
      useEditorStore.getState().updateContent(tab.id, 'print("saved")');

      await useEditorStore.getState().saveActiveTabAs();

      const { tabs } = useEditorStore.getState();
      expect(tabs[0].filePath).toBe('C:\\saved\\script.py');
      expect(tabs[0].name).toBe('script.py');
      expect(tabs[0].language).toBe('python');
    });

    it('should keep unknown Save As targets in plaintext', async () => {
      (window.lingua.fs.saveDialog as ReturnType<typeof vi.fn>).mockResolvedValue({
        canceled: false,
        rootId: 'root-save-2',
        rootPath: '/saved',
        fileRelativePath: 'notes.txt',
      });

      const tab = createDefaultTab('javascript');
      useEditorStore.getState().addTab(tab);
      useEditorStore.getState().updateContent(tab.id, 'plain text');
      useEditorStore.getState().setTabAutoLogEnabled(tab.id, true);

      await useEditorStore.getState().saveActiveTabAs();

      const { tabs } = useEditorStore.getState();
      expect(tabs[0].filePath).toBe('/saved/notes.txt');
      expect(tabs[0].name).toBe('notes.txt');
      expect(tabs[0].language).toBe('plaintext');
      expect(tabs[0].autoLogEnabled).toBeUndefined();
      expect(tabs[0].isDirty).toBe(false);
    });

    it('revokes the previous tab-private root after Save As moves the tab to a new capability', async () => {
      (window.lingua.fs.saveDialog as ReturnType<typeof vi.fn>).mockResolvedValue({
        canceled: false,
        rootId: 'root-save-new',
        rootPath: '/saved',
        fileRelativePath: 'script.py',
      });

      const tab: ReturnType<typeof createDefaultTab> = {
        ...createDefaultTab('python'),
        filePath: '/old/script.py',
        rootId: 'root-save-old',
        relativePath: 'script.py',
      };
      useEditorStore.getState().addTab(tab);
      useEditorStore.getState().updateContent(tab.id, 'print("moved")');

      await useEditorStore.getState().saveActiveTabAs();

      const { tabs } = useEditorStore.getState();
      expect(tabs[0].rootId).toBe('root-save-new');
      expect(window.lingua.fs.revokeRoot).toHaveBeenCalledWith('root-save-old');
      expect(window.lingua.fs.revokeRoot).not.toHaveBeenCalledWith('root-save-new');
    });

    it('revokes a picker-minted Save As capability when the write fails', async () => {
      (window.lingua.fs.saveDialog as ReturnType<typeof vi.fn>).mockResolvedValue({
        canceled: false,
        rootId: 'root-save-fail',
        rootPath: '/saved',
        fileRelativePath: 'script.py',
      });
      (window.lingua.fs.writeDocument as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
        new Error('')
      );

      const tab = createDefaultTab('python');
      useEditorStore.getState().addTab(tab);
      useEditorStore.getState().updateContent(tab.id, 'print("not saved")');

      await expect(useEditorStore.getState().saveTabById(tab.id, true)).resolves.toBe(false);

      expect(window.lingua.fs.revokeRoot).toHaveBeenCalledWith('root-save-fail');
      expect(useEditorStore.getState().tabs[0].isDirty).toBe(true);
      expect(useUIStore.getState().statusNotice).toMatchObject({
        tone: 'error',
        messageKey: 'editor.save.failed',
      });
      expect(useUIStore.getState().statusNotice?.detail).toBeUndefined();
    });

    it('surfaces editor.save.locked with the resolved target filename, keeps tab dirty, and revokes Save As root on locked status', async () => {
      (window.lingua.fs.saveDialog as ReturnType<typeof vi.fn>).mockResolvedValue({
        canceled: false,
        rootId: 'root-save-locked',
        rootPath: '/saved',
        fileRelativePath: 'chosen-target.py',
      });
      (window.lingua.fs.writeDocument as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
        status: 'locked',
        code: 'EPERM',
      });

      const tab = createDefaultTab('python');
      useEditorStore.getState().addTab(tab);
      useEditorStore.getState().updateContent(tab.id, 'print("locked")');

      await expect(useEditorStore.getState().saveTabById(tab.id, true)).resolves.toBe(false);

      expect(window.lingua.fs.revokeRoot).toHaveBeenCalledWith('root-save-locked');
      expect(useEditorStore.getState().tabs[0].isDirty).toBe(true);
      expect(useUIStore.getState().statusNotice).toMatchObject({
        tone: 'error',
        messageKey: 'editor.save.locked',
        values: { name: 'chosen-target.py' },
      });
      expect(useUIStore.getState().statusNotice?.detail).toBeUndefined();
    });

    it('revokes a picker-minted Save As capability when formatting throws before write', async () => {
      const { useSettingsStore } = await import('@/stores/settingsStore');
      useSettingsStore.setState({ formatOnSave: true });
      (
        window.lingua as unknown as {
          format: { gofmt: ReturnType<typeof vi.fn> };
        }
      ).format = {
        gofmt: vi.fn().mockRejectedValue(new Error('formatter crashed')),
      };
      (window.lingua.fs.saveDialog as ReturnType<typeof vi.fn>).mockResolvedValue({
        canceled: false,
        rootId: 'root-format-fail',
        rootPath: '/saved',
        fileRelativePath: 'main.go',
      });

      try {
        const tab = createDefaultTab('go');
        useEditorStore.getState().addTab(tab);
        useEditorStore.getState().updateContent(tab.id, 'package main');

        await expect(useEditorStore.getState().saveTabById(tab.id, true)).resolves.toBe(false);

        expect(useUIStore.getState().statusNotice).toMatchObject({
          tone: 'error',
          messageKey: 'editor.save.failed',
          values: { name: tab.name },
          detail: 'formatter crashed',
        });
        expect(window.lingua.fs.writeDocument).not.toHaveBeenCalled();
        expect(window.lingua.fs.revokeRoot).toHaveBeenCalledWith('root-format-fail');
      } finally {
        useSettingsStore.setState({ formatOnSave: false });
      }
    });
  });

  describe('saveActiveTab delegates to saveActiveTabAs for untitled tabs', () => {
    it('should open Save As when saving an untitled tab', async () => {
      (window.lingua.fs.saveDialog as ReturnType<typeof vi.fn>).mockResolvedValue({
        canceled: false,
        rootId: 'root-save-untitled',
        rootPath: '/new',
        fileRelativePath: 'file.js',
      });

      const tab = createDefaultTab('javascript');
      useEditorStore.getState().addTab(tab);
      useEditorStore.getState().updateContent(tab.id, 'code');

      await useEditorStore.getState().saveActiveTab();

      expect(window.lingua.fs.saveDialog).toHaveBeenCalled();
    });
  });

  describe('format-on-save', () => {
    it('formats JS before writing when the setting is on', async () => {
      const { useSettingsStore } = await import('@/stores/settingsStore');
      useSettingsStore.setState({ formatOnSave: true });
      try {
        const tab: ReturnType<typeof createDefaultTab> = {
          ...createDefaultTab('javascript'),
          filePath: '/tmp/demo.js',
          rootId: 'root-fmt-1',
          relativePath: 'demo.js',
        };
        useEditorStore.getState().addTab(tab);
        useEditorStore.getState().updateContent(tab.id, 'const  x=1\n');

        await useEditorStore.getState().saveActiveTab();

        expect(window.lingua.fs.writeDocument).toHaveBeenCalledWith(
          'root-fmt-1',
          'demo.js',
          'const x = 1;\n',
          null
        );
        const { tabs } = useEditorStore.getState();
        expect(tabs[0]?.content).toBe('const x = 1;\n');
        expect(tabs[0]?.isDirty).toBe(false);
      } finally {
        useSettingsStore.setState({ formatOnSave: false });
      }
    });

    it('skips formatting when the setting is off', async () => {
      const tab: ReturnType<typeof createDefaultTab> = {
        ...createDefaultTab('javascript'),
        filePath: '/tmp/raw.js',
        rootId: 'root-raw',
        relativePath: 'raw.js',
      };
      useEditorStore.getState().addTab(tab);
      useEditorStore.getState().updateContent(tab.id, 'const  x=1\n');

      await useEditorStore.getState().saveActiveTab();

      expect(window.lingua.fs.writeDocument).toHaveBeenCalledWith(
        'root-raw',
        'raw.js',
        'const  x=1\n',
        null
      );
    });

    it('falls back to the original content and pushes a status notice on parse errors', async () => {
      const { useSettingsStore } = await import('@/stores/settingsStore');
      const { useUIStore } = await import('@/stores/uiStore');
      useSettingsStore.setState({ formatOnSave: true });
      useUIStore.setState({ statusNotice: null });
      try {
        const tab: ReturnType<typeof createDefaultTab> = {
          ...createDefaultTab('json'),
          filePath: '/tmp/broken.json',
          rootId: 'root-broken',
          relativePath: 'broken.json',
        };
        useEditorStore.getState().addTab(tab);
        useEditorStore.getState().updateContent(tab.id, '{bad json');

        await useEditorStore.getState().saveActiveTab();

        expect(window.lingua.fs.writeDocument).toHaveBeenCalledWith(
          'root-broken',
          'broken.json',
          '{bad json',
          null
        );
        const notice = useUIStore.getState().statusNotice;
        expect(notice?.messageKey).toBe('editor.formatOnSave.parseError');
        expect(notice?.tone).toBe('error');
      } finally {
        useSettingsStore.setState({ formatOnSave: false });
        useUIStore.setState({ statusNotice: null });
      }
    });

    it('does not touch unsupported languages even when the setting is on', async () => {
      const { useSettingsStore } = await import('@/stores/settingsStore');
      useSettingsStore.setState({ formatOnSave: true });
      try {
        const tab: ReturnType<typeof createDefaultTab> = {
          ...createDefaultTab('yaml'),
          filePath: '/tmp/data.yaml',
          rootId: 'root-yaml',
          relativePath: 'data.yaml',
        };
        useEditorStore.getState().addTab(tab);
        useEditorStore.getState().updateContent(tab.id, 'a:   1\nb:   2');

        await useEditorStore.getState().saveActiveTab();

        expect(window.lingua.fs.writeDocument).toHaveBeenCalledWith(
          'root-yaml',
          'data.yaml',
          'a:   1\nb:   2',
          null
        );
      } finally {
        useSettingsStore.setState({ formatOnSave: false });
      }
    });
  });

  describe('save commit keeps live run state', () => {
    const savedJsTab = (overrides: Partial<ReturnType<typeof createDefaultTab>> = {}) => ({
      ...createDefaultTab('javascript'),
      name: 'live.js',
      filePath: '/tmp/live.js',
      rootId: 'root-live',
      relativePath: 'live.js',
      ...overrides,
    });

    it('keeps a run outcome that settled while the write was in flight', async () => {
      let finishWrite!: (result: { status: 'saved'; hash: string }) => void;
      (window.lingua.fs.writeDocument as ReturnType<typeof vi.fn>).mockReturnValueOnce(
        new Promise<{ status: 'saved'; hash: string }>(resolve => (finishWrite = resolve))
      );
      const tab = savedJsTab({ executionState: 'running' });
      useEditorStore.getState().addTab(tab);
      useEditorStore.getState().updateContent(tab.id, 'throw 1');

      const saving = useEditorStore.getState().saveTabById(tab.id);
      await vi.waitFor(() => expect(window.lingua.fs.writeDocument).toHaveBeenCalled());
      useEditorStore.getState().setTabExecutionState(tab.id, 'error', 'Uncaught 1');
      finishWrite({ status: 'saved', hash: 'a'.repeat(64) });
      expect(await saving).toBe(true);

      expect(useEditorStore.getState().tabs[0]).toMatchObject({
        executionState: 'error',
        parseError: 'Uncaught 1',
        isDirty: false,
      });
    });

    it('keeps an armed one-shot timeout on a plain Save', async () => {
      const tab = savedJsTab({ nextRunTimeoutOverrideMs: 60_000 });
      useEditorStore.getState().addTab(tab);
      useEditorStore.getState().updateContent(tab.id, 'while (true) {}');

      await useEditorStore.getState().saveActiveTab();

      expect(useEditorStore.getState().tabs[0]?.nextRunTimeoutOverrideMs).toBe(60_000);
    });

    it('does not revive a one-shot timeout consumed during the save', async () => {
      let finishWrite!: (result: { status: 'saved'; hash: string }) => void;
      (window.lingua.fs.writeDocument as ReturnType<typeof vi.fn>).mockReturnValueOnce(
        new Promise<{ status: 'saved'; hash: string }>(resolve => (finishWrite = resolve))
      );
      const tab = savedJsTab({ nextRunTimeoutOverrideMs: 60_000 });
      useEditorStore.getState().addTab(tab);

      const saving = useEditorStore.getState().saveTabById(tab.id);
      await vi.waitFor(() => expect(window.lingua.fs.writeDocument).toHaveBeenCalled());
      useEditorStore.getState().setTabNextRunTimeoutOverride(tab.id, null);
      finishWrite({ status: 'saved', hash: 'a'.repeat(64) });
      await saving;

      expect(useEditorStore.getState().tabs[0]).not.toHaveProperty('nextRunTimeoutOverrideMs');
    });

    it('drops the one-shot timeout when Save As retitles the tab', async () => {
      (window.lingua.fs.saveDialog as ReturnType<typeof vi.fn>).mockResolvedValue({
        canceled: false,
        rootId: 'root-renamed',
        rootPath: '/tmp',
        fileRelativePath: 'renamed.js',
      });
      const tab = savedJsTab({ nextRunTimeoutOverrideMs: 60_000 });
      useEditorStore.getState().addTab(tab);

      await useEditorStore.getState().saveActiveTabAs();

      expect(useEditorStore.getState().tabs[0]?.name).toBe('renamed.js');
      expect(useEditorStore.getState().tabs[0]).not.toHaveProperty('nextRunTimeoutOverrideMs');
    });
  });

  describe('closeTab', () => {
    it('should close a clean tab immediately', async () => {
      const tab = createDefaultTab('javascript');
      useEditorStore.getState().addTab(tab);

      const closed = await useEditorStore.getState().closeTab(tab.id);
      expect(closed).toBe(true);
      expect(useEditorStore.getState().tabs).toHaveLength(0);
    });

    it('should prompt for dirty tabs and respect Cancel', async () => {
      (window.lingua.confirmCloseTab as ReturnType<typeof vi.fn>).mockResolvedValue(2);

      const tab = createDefaultTab('javascript');
      useEditorStore.getState().addTab(tab);
      useEditorStore.getState().updateContent(tab.id, 'dirty');

      const closed = await useEditorStore.getState().closeTab(tab.id);
      expect(closed).toBe(false);
      expect(useEditorStore.getState().tabs).toHaveLength(1);
    });

    it('should close dirty tab on Discard', async () => {
      (window.lingua.confirmCloseTab as ReturnType<typeof vi.fn>).mockResolvedValue(1);

      const tab = createDefaultTab('go');
      useEditorStore.getState().addTab(tab);
      useEditorStore.getState().updateContent(tab.id, 'dirty');

      const closed = await useEditorStore.getState().closeTab(tab.id);
      expect(closed).toBe(true);
      expect(useEditorStore.getState().tabs).toHaveLength(0);
    });

    it('formats before closing a dirty tab when saving is requested', async () => {
      const { useSettingsStore } = await import('@/stores/settingsStore');
      useSettingsStore.setState({ formatOnSave: true });
      try {
        (window.lingua.confirmCloseTab as ReturnType<typeof vi.fn>).mockResolvedValue(0);

        const tab: ReturnType<typeof createDefaultTab> = {
          ...createDefaultTab('javascript'),
          filePath: '/tmp/close-me.js',
          rootId: 'root-close',
          relativePath: 'close-me.js',
        };
        useEditorStore.getState().addTab(tab);
        useEditorStore.getState().updateContent(tab.id, 'const  x=1\n');

        const closed = await useEditorStore.getState().closeTab(tab.id);

        expect(closed).toBe(true);
        expect(window.lingua.fs.writeDocument).toHaveBeenCalledWith(
          'root-close',
          'close-me.js',
          'const x = 1;\n',
          null
        );
        expect(useEditorStore.getState().tabs).toHaveLength(0);
      } finally {
        useSettingsStore.setState({ formatOnSave: false });
      }
    });

    it('keeps a regular tab open when edits land during the close-save', async () => {
      (window.lingua.confirmCloseTab as ReturnType<typeof vi.fn>).mockResolvedValue(0);
      const tab: ReturnType<typeof createDefaultTab> = {
        ...createDefaultTab('javascript'),
        filePath: '/tmp/racing.js',
        rootId: 'root-race',
        relativePath: 'racing.js',
      };
      useEditorStore.getState().addTab(tab);
      useEditorStore.getState().updateContent(tab.id, 'const a = 1;');
      (window.lingua.fs.writeDocument as ReturnType<typeof vi.fn>).mockImplementationOnce(
        async () => {
          useEditorStore.getState().updateContent(tab.id, 'const a = 2;');
          return { status: 'saved', hash: 'a'.repeat(64) };
        }
      );

      await expect(useEditorStore.getState().closeTab(tab.id)).resolves.toBe(false);
      expect(useEditorStore.getState().tabs[0]?.content).toBe('const a = 2;');
      expect(useEditorStore.getState().tabs[0]?.isDirty).toBe(true);
    });

    it('reports a rejected write and keeps the tab open', async () => {
      (window.lingua.confirmCloseTab as ReturnType<typeof vi.fn>).mockResolvedValue(0);
      (window.lingua.fs.writeDocument as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
        new Error('EACCES: permission denied')
      );
      const tab: ReturnType<typeof createDefaultTab> = {
        ...createDefaultTab('javascript'),
        filePath: '/tmp/locked.js',
        rootId: 'root-locked',
        relativePath: 'locked.js',
      };
      useEditorStore.getState().addTab(tab);
      useEditorStore.getState().updateContent(tab.id, 'const locked = true;');

      await expect(useEditorStore.getState().closeTab(tab.id)).resolves.toBe(false);
      expect(useEditorStore.getState().tabs).toHaveLength(1);
      expect(useUIStore.getState().statusNotice).toMatchObject({
        tone: 'error',
        messageKey: 'editor.save.failed',
        values: { name: tab.name },
        detail: 'EACCES: permission denied',
      });
    });
  });

  describe('duplicateActiveTab', () => {
    it('should create a copy of the active tab', () => {
      const tab = createDefaultTab('rust');
      useEditorStore.getState().addTab(tab);
      useEditorStore.getState().updateContent(tab.id, 'fn main() {}');

      useEditorStore.getState().duplicateActiveTab();

      const { tabs } = useEditorStore.getState();
      expect(tabs).toHaveLength(2);
      expect(tabs[1].name).toBe(`Copy of ${tab.name}`);
      expect(tabs[1].content).toBe('fn main() {}');
      expect(tabs[1].language).toBe('rust');
      expect(tabs[1].filePath).toBeUndefined();
    });
  });

  describe('renameTab', () => {
    it('updates the tab name, re-derives the language from the extension, and marks it dirty', () => {
      const tab = createDefaultTab('python');
      useEditorStore.getState().addTab(tab);

      useEditorStore.getState().renameTab(tab.id, 'helper.go');

      const { tabs } = useEditorStore.getState();
      expect(tabs[0].name).toBe('helper.go');
      // Renaming a tab shifts the runner because the file extension
      // is the only contract Lingua has between filename and runner.
      expect(tabs[0].language).toBe('go');
      // Dirty stays true even on a clean tab — the in-memory name has
      // diverged from disk (or from the tab's logical identity), so
      // the user needs to see a save indicator until they reconcile.
      expect(tabs[0].isDirty).toBe(true);
    });

    it('treats whitespace-only names as a no-op rather than nuking the filename', () => {
      const tab = createDefaultTab('javascript');
      useEditorStore.getState().addTab(tab);
      const originalName = tab.name;

      useEditorStore.getState().renameTab(tab.id, '   ');

      expect(useEditorStore.getState().tabs[0].name).toBe(originalName);
      expect(useEditorStore.getState().tabs[0].isDirty).toBe(false);
    });

    it('skips work when the trimmed new name matches the existing one', () => {
      const tab = createDefaultTab('javascript');
      useEditorStore.getState().addTab(tab);

      // Sanity check: addTab seeds isDirty=false; rename to the same
      // name should preserve that, not flip it.
      useEditorStore.getState().renameTab(tab.id, `  ${tab.name}  `);

      expect(useEditorStore.getState().tabs[0].isDirty).toBe(false);
      expect(useEditorStore.getState().tabs[0].name).toBe(tab.name);
    });

    it('renames notebook titles as persistible document edits', () => {
      const tabId = useEditorStore
        .getState()
        .addNotebookTab({ title: 'Notebook draft', language: 'python' });
      expect(tabId).toBeTruthy();

      useEditorStore.getState().renameTab(tabId!, '  Analysis.linguanb  ');

      const tab = useEditorStore.getState().tabs.find(item => item.id === tabId);
      expect(tab).toMatchObject({
        name: 'Analysis.linguanb',
        language: 'python',
        kind: 'notebook',
        isDirty: true,
      });
      expect(useNotebookStore.getState().getNotebookForTab(tabId!)?.title).toBe('Analysis');
    });

    it('evicts dependency detections when rename changes the tab language', () => {
      const tab = createDefaultTab('javascript');
      useEditorStore.getState().addTab(tab);
      useDependencyDetectionStore.getState().setDetection(tab.id, {
        tabId: tab.id,
        language: 'javascript',
        detectionHash: 'h',
        dependencies: [{ name: 'lodash', kind: 'import', status: 'detected' }],
        classifiedAt: 1,
      });

      useEditorStore.getState().renameTab(tab.id, 'helper.go');

      expect(useDependencyDetectionStore.getState().byTab.has(tab.id)).toBe(false);
    });

    it('drops recipe binding and transient state on a supported cross-language rename', () => {
      const tab = {
        ...createDefaultTab('typescript'),
        recipeBindingId: 'ts-generic-key-by',
      };
      useEditorStore.getState().addTab(tab);
      useRecipeStore.getState().bindRecipeToTab(tab.id, 'ts-generic-key-by');
      useRecipeStore.getState().setRunResults(tab.id, [{ assertionId: 'a', status: 'pass' }]);

      useEditorStore.getState().renameTab(tab.id, 'helper.js');

      expect(useEditorStore.getState().tabs[0].recipeBindingId).toBeUndefined();
      expect(useRecipeStore.getState().getBindingForTab(tab.id)).toBeUndefined();
      expect(useRecipeStore.getState().getRunResultsForTab(tab.id)).toHaveLength(0);
    });

    it('detaches disk-backed code tabs on rename so the next save prompts Save As with the new filename', async () => {
      const saveDialog = vi.fn().mockResolvedValue({
        canceled: false,
        rootId: 'root-new',
        rootPath: '/tmp',
        fileRelativePath: 'renamed.py',
      });
      const revokeRoot = vi.fn().mockResolvedValue(true);
      const writeDocument = vi
        .fn()
        .mockResolvedValue({ status: 'saved', hash: 'b'.repeat(64) });
      window.lingua.fs.saveDialog = saveDialog;
      window.lingua.fs.revokeRoot = revokeRoot;
      window.lingua.fs.writeDocument = writeDocument;
      (window.lingua.fs.read as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
        new Error('ENOENT')
      );

      const tab = {
        ...createDefaultTab('javascript'),
        name: 'original.js',
        content: 'print(42)\n',
        filePath: '/tmp/original.js',
        rootId: 'root-old-private',
        relativePath: 'original.js',
        diskHash: 'a'.repeat(64),
      };
      useEditorStore.getState().addTab(tab);

      useEditorStore.getState().renameTab(tab.id, 'renamed.py');

      const afterRename = useEditorStore.getState().tabs[0]!;
      expect(afterRename.name).toBe('renamed.py');
      expect(afterRename.language).toBe('python');
      expect(afterRename.isDirty).toBe(true);
      expect(afterRename.filePath).toBeUndefined();
      expect(afterRename.rootId).toBeUndefined();
      expect(afterRename.relativePath).toBeUndefined();
      expect(afterRename.diskHash).toBeUndefined();
      await vi.waitFor(() => expect(revokeRoot).toHaveBeenCalledWith('root-old-private'));

      await expect(useEditorStore.getState().saveTabById(tab.id)).resolves.toBe(true);
      expect(saveDialog).toHaveBeenCalledWith('renamed.py');
      expect(writeDocument).toHaveBeenCalledWith('root-new', 'renamed.py', 'print(42)\n', null);
      const afterSave = useEditorStore.getState().tabs[0]!;
      expect(afterSave.name).toBe('renamed.py');
      expect(afterSave.filePath).toBe('/tmp/renamed.py');
      expect(afterSave.isDirty).toBe(false);
    });

    it('preserves a concurrent renameTab that detaches a tab while saveTabById is in flight', async () => {
      let resolveWrite!: (value: { status: 'saved'; hash: string }) => void;
      window.lingua.fs.writeDocument = vi.fn(
        () =>
          new Promise(resolve => {
            resolveWrite = resolve;
          })
      );
      window.lingua.fs.revokeRoot = vi.fn().mockResolvedValue(true);

      const tab = {
        ...createDefaultTab('javascript'),
        name: 'in-flight.js',
        content: 'const a = 1;\n',
        filePath: '/tmp/in-flight.js',
        rootId: 'root-inflight-private',
        relativePath: 'in-flight.js',
        diskHash: 'a'.repeat(64),
      };
      useEditorStore.getState().addTab(tab);

      const pendingSave = useEditorStore.getState().saveTabById(tab.id);
      await vi.waitFor(() => expect(window.lingua.fs.writeDocument).toHaveBeenCalledOnce());

      useEditorStore.getState().renameTab(tab.id, 'detached.py');
      resolveWrite({ status: 'saved', hash: 'b'.repeat(64) });

      await expect(pendingSave).resolves.toBe(false);
      const surviving = useEditorStore.getState().tabs[0]!;
      expect(surviving.name).toBe('detached.py');
      expect(surviving.language).toBe('python');
      expect(surviving.isDirty).toBe(true);
      expect(surviving.filePath).toBeUndefined();
      expect(surviving.rootId).toBeUndefined();
      expect(surviving.relativePath).toBeUndefined();
    });
  });

  describe('clearRecipeBinding', () => {
    it('clears the persisted tab binding and transient recipe state', () => {
      const tab = {
        ...createDefaultTab('javascript'),
        recipeBindingId: 'js-sort-objects',
      };
      useEditorStore.getState().addTab(tab);
      useRecipeStore.getState().bindRecipeToTab(tab.id, 'js-sort-objects');

      useEditorStore.getState().clearRecipeBinding(tab.id);

      expect(useEditorStore.getState().tabs[0].recipeBindingId).toBeUndefined();
      expect(useRecipeStore.getState().getBindingForTab(tab.id)).toBeUndefined();
    });
  });

  describe('closeOtherTabs / closeTabsToRight / closeAllTabs', () => {
    it('closes every tab except the supplied id when closeOtherTabs runs', async () => {
      const a = createDefaultTab('javascript');
      const b = createDefaultTab('python');
      const c = createDefaultTab('go');
      useEditorStore.getState().addTab(a);
      useEditorStore.getState().addTab(b);
      useEditorStore.getState().addTab(c);

      await useEditorStore.getState().closeOtherTabs(b.id);

      const { tabs } = useEditorStore.getState();
      expect(tabs).toHaveLength(1);
      expect(tabs[0].id).toBe(b.id);
    });

    it('closes only the tabs to the right of the pivot when closeTabsToRight runs', async () => {
      const a = createDefaultTab('javascript');
      const b = createDefaultTab('python');
      const c = createDefaultTab('go');
      const d = createDefaultTab('rust');
      useEditorStore.getState().addTab(a);
      useEditorStore.getState().addTab(b);
      useEditorStore.getState().addTab(c);
      useEditorStore.getState().addTab(d);

      await useEditorStore.getState().closeTabsToRight(b.id);

      const { tabs } = useEditorStore.getState();
      expect(tabs).toHaveLength(2);
      expect(tabs.map(t => t.id)).toEqual([a.id, b.id]);
    });

    it('clears the entire strip when closeAllTabs runs', async () => {
      const a = createDefaultTab('javascript');
      const b = createDefaultTab('python');
      useEditorStore.getState().addTab(a);
      useEditorStore.getState().addTab(b);

      await useEditorStore.getState().closeAllTabs();

      expect(useEditorStore.getState().tabs).toHaveLength(0);
    });

    it('routes dirty tabs through the existing closeTab dirty-check prompt', async () => {
      const a = createDefaultTab('javascript');
      const b = createDefaultTab('python');
      useEditorStore.getState().addTab(a);
      useEditorStore.getState().addTab(b);
      useEditorStore.getState().updateContent(b.id, 'unsaved work');

      // First click of the prompt: Discard. The flow lands without
      // saving and removes the tab — same contract as a single
      // closeTab call. Use a vi.fn that resolves to 1 (Discard) so
      // we exercise the dirty-check branch end-to-end.
      const confirmCloseTab = window.lingua.confirmCloseTab as ReturnType<typeof vi.fn>;
      confirmCloseTab.mockResolvedValue(1);

      await useEditorStore.getState().closeAllTabs();

      expect(confirmCloseTab).toHaveBeenCalledTimes(1);
      expect(useEditorStore.getState().tabs).toHaveLength(0);
    });

    it('stops closeAllTabs after the first dirty-tab cancel', async () => {
      const a = createDefaultTab('javascript');
      const b = createDefaultTab('python');
      const c = createDefaultTab('go');
      useEditorStore.getState().addTab(a);
      useEditorStore.getState().addTab(b);
      useEditorStore.getState().addTab(c);
      useEditorStore.getState().updateContent(b.id, 'unsaved work');

      const confirmCloseTab = window.lingua.confirmCloseTab as ReturnType<typeof vi.fn>;
      confirmCloseTab.mockResolvedValue(2);

      await useEditorStore.getState().closeAllTabs();

      expect(confirmCloseTab).toHaveBeenCalledTimes(1);
      expect(useEditorStore.getState().tabs.map(tab => tab.id)).toEqual([b.id, c.id]);
    });

    it('stops closeTabsToRight after a dirty-tab cancel', async () => {
      const a = createDefaultTab('javascript');
      const b = createDefaultTab('python');
      const c = createDefaultTab('go');
      const d = createDefaultTab('rust');
      useEditorStore.getState().addTab(a);
      useEditorStore.getState().addTab(b);
      useEditorStore.getState().addTab(c);
      useEditorStore.getState().addTab(d);
      useEditorStore.getState().updateContent(c.id, 'unsaved work');

      const confirmCloseTab = window.lingua.confirmCloseTab as ReturnType<typeof vi.fn>;
      confirmCloseTab.mockResolvedValue(2);

      await useEditorStore.getState().closeTabsToRight(b.id);

      expect(confirmCloseTab).toHaveBeenCalledTimes(1);
      expect(useEditorStore.getState().tabs.map(tab => tab.id)).toEqual([a.id, b.id, c.id, d.id]);
    });

    it('stops closeOtherTabs after a dirty-tab cancel', async () => {
      const a = createDefaultTab('javascript');
      const b = createDefaultTab('python');
      const c = createDefaultTab('go');
      const d = createDefaultTab('rust');
      useEditorStore.getState().addTab(a);
      useEditorStore.getState().addTab(b);
      useEditorStore.getState().addTab(c);
      useEditorStore.getState().addTab(d);
      useEditorStore.getState().updateContent(c.id, 'unsaved work');

      const confirmCloseTab = window.lingua.confirmCloseTab as ReturnType<typeof vi.fn>;
      confirmCloseTab.mockResolvedValue(2);

      await useEditorStore.getState().closeOtherTabs(b.id);

      expect(confirmCloseTab).toHaveBeenCalledTimes(1);
      expect(useEditorStore.getState().tabs.map(tab => tab.id)).toEqual([b.id, c.id, d.id]);
    });
  });

  describe('requestReveal / clearPendingReveal', () => {
    it('queues a reveal with sane defaults and lets callers clear it', () => {
      useEditorStore.getState().requestReveal({
        filePath: '/tmp/foo.ts',
        line: 12,
        column: 4,
      });

      expect(useEditorStore.getState().pendingReveal).toEqual({
        filePath: '/tmp/foo.ts',
        line: 12,
        column: 4,
      });

      useEditorStore.getState().clearPendingReveal();
      expect(useEditorStore.getState().pendingReveal).toBeNull();
    });

    it('clamps line/column to Monaco-safe 1-indexed positions', () => {
      useEditorStore.getState().requestReveal({
        filePath: '/tmp/bar.ts',
        line: 0,
        column: -5,
      });

      expect(useEditorStore.getState().pendingReveal).toEqual({
        filePath: '/tmp/bar.ts',
        line: 1,
        column: 1,
      });
    });

    it('keeps column undefined when no column is supplied', () => {
      useEditorStore.getState().requestReveal({
        filePath: '/tmp/baz.ts',
        line: 3,
      });

      expect(useEditorStore.getState().pendingReveal).toEqual({
        filePath: '/tmp/baz.ts',
        line: 3,
        column: undefined,
      });
    });

    it('overwrites older pending reveals so the latest request wins', () => {
      useEditorStore.getState().requestReveal({
        filePath: '/tmp/first.ts',
        line: 1,
      });
      useEditorStore.getState().requestReveal({
        filePath: '/tmp/second.ts',
        line: 20,
        column: 5,
      });

      expect(useEditorStore.getState().pendingReveal).toEqual({
        filePath: '/tmp/second.ts',
        line: 20,
        column: 5,
      });
    });
  });

  describe('tab budget enforcement', () => {
    it('blocks notebook tabs on Free even when the tab budget is empty', async () => {
      const { useLicenseStore } = await import('@/stores/licenseStore');
      const { useUIStore } = await import('@/stores/uiStore');
      useLicenseStore.setState({ token: null, status: { kind: 'free' }, lastVerifiedAt: null });
      useUIStore.setState({ statusNotice: null });

      const tabId = useEditorStore.getState().addNotebookTab();

      expect(tabId).toBeNull();
      expect(useEditorStore.getState().tabs).toHaveLength(0);
      expect(useNotebookStore.getState().notebooks).toEqual({});
      expect(useUIStore.getState().statusNotice).toMatchObject({
        messageKey: 'upsell.freeCeilingReached',
      });
    });

    it('blocks addTab past the Free ceiling and pushes an upsell notice', async () => {
      const { resetUpsellNoticesForTests } = await import('@/utils/upsellNotice');
      resetUpsellNoticesForTests();
      const { useLicenseStore } = await import('@/stores/licenseStore');
      const { useUIStore } = await import('@/stores/uiStore');
      useLicenseStore.setState({ token: null, status: { kind: 'free' }, lastVerifiedAt: null });
      useUIStore.setState({ statusNotice: null });

      for (const language of ['javascript', 'python', 'typescript'] as const) {
        useEditorStore.getState().addTab(createDefaultTab(language));
      }
      expect(useEditorStore.getState().tabs).toHaveLength(3);

      useEditorStore.getState().addTab(createDefaultTab('ruby'));
      expect(useEditorStore.getState().tabs).toHaveLength(3);
      expect(useUIStore.getState().statusNotice?.messageKey).toBe('upsell.freeCeilingReached');
      expect(useUIStore.getState().statusNotice?.actions?.[0]?.labelKey).toBe('plans.title');
    });

    it('waves paid tiers through the ceiling so Pro users get unlimited tabs', async () => {
      const { useLicenseStore } = await import('@/stores/licenseStore');
      useLicenseStore.setState({
        token: 'proof.sig',
        status: {
          kind: 'active',
          verification: {
            ok: true,
            state: 'active',
            supportWindowEndsAt: Date.now() + 86_400_000,
            payload: {
              productId: 'lingua-desktop',
              tier: 'pro',
              issuedTo: 'user@example.com',
              issuedAt: new Date().toISOString(),
              supportWindowEndsAt: new Date(Date.now() + 86_400_000).toISOString(),
              entitlements: [],
            },
          },
        },
        lastVerifiedAt: Date.now(),
      });

      for (let i = 0; i < 5; i += 1) {
        useEditorStore.getState().addTab(createDefaultTab('javascript'));
      }
      expect(useEditorStore.getState().tabs).toHaveLength(5);
    });

    it('blocks openFile past the Free ceiling and skips disk reads', async () => {
      const { useLicenseStore } = await import('@/stores/licenseStore');
      const { useUIStore } = await import('@/stores/uiStore');
      useLicenseStore.setState({ token: null, status: { kind: 'free' }, lastVerifiedAt: null });
      useUIStore.setState({ statusNotice: null });

      for (const language of ['javascript', 'typescript', 'ruby'] as const) {
        useEditorStore.getState().addTab(createDefaultTab(language));
      }
      (window.lingua.fs.read as ReturnType<typeof vi.fn>).mockResolvedValue('print("hi")');

      await useEditorStore
        .getState()
        .openFile('root-blocked', 'blocked.py', 'blocked.py', 'python', '/tmp/blocked.py');

      expect(window.lingua.fs.read).not.toHaveBeenCalled();
      expect(useEditorStore.getState().tabs).toHaveLength(3);
      expect(useUIStore.getState().statusNotice?.messageKey).toBe('upsell.freeCeilingReached');
    });

    it('emits feature.blocked telemetry when addTab hits the Free ceiling', async () => {
      const { useLicenseStore } = await import('@/stores/licenseStore');
      useLicenseStore.setState({ token: null, status: { kind: 'free' }, lastVerifiedAt: null });
      mockTrackEvent.mockClear();

      for (const language of ['javascript', 'typescript', 'python'] as const) {
        useEditorStore.getState().addTab(createDefaultTab(language));
      }
      // Three tabs fit the budget — no telemetry emitted yet.
      expect(mockTrackEvent).not.toHaveBeenCalled();

      useEditorStore.getState().addTab(createDefaultTab('ruby'));
      // Fourth tab on Free hits the gate; telemetry fires.
      expect(mockTrackEvent).toHaveBeenCalledWith(
        'feature.blocked',
        expect.objectContaining({ entitlement: 'tabs', tier: 'free' })
      );
    });

    it('emits feature.blocked telemetry when openFile hits the Free ceiling', async () => {
      const { useLicenseStore } = await import('@/stores/licenseStore');
      useLicenseStore.setState({ token: null, status: { kind: 'free' }, lastVerifiedAt: null });
      mockTrackEvent.mockClear();

      for (const language of ['javascript', 'typescript', 'ruby'] as const) {
        useEditorStore.getState().addTab(createDefaultTab(language));
      }
      mockTrackEvent.mockClear();

      await useEditorStore
        .getState()
        .openFile('root-blocked', 'blocked.py', 'blocked.py', 'python', '/tmp/blocked.py');

      expect(mockTrackEvent).toHaveBeenCalledWith(
        'feature.blocked',
        expect.objectContaining({ entitlement: 'tabs', tier: 'free' })
      );
    });

    it('does NOT emit feature.blocked when a Pro user opens additional tabs', async () => {
      const { useLicenseStore } = await import('@/stores/licenseStore');
      useLicenseStore.setState({
        token: 'pro.token',
        status: {
          kind: 'active',
          verification: {
            ok: true,
            state: 'active',
            supportWindowEndsAt: Date.now() + 86_400_000,
            payload: {
              productId: 'lingua-desktop',
              tier: 'pro',
              issuedTo: 'pro@example.com',
              issuedAt: new Date().toISOString(),
              supportWindowEndsAt: new Date(Date.now() + 86_400_000).toISOString(),
              entitlements: [],
            },
          },
        },
        lastVerifiedAt: Date.now(),
      });
      mockTrackEvent.mockClear();

      for (let i = 0; i < 4; i += 1) {
        useEditorStore.getState().addTab(createDefaultTab('javascript'));
      }

      const blockedCalls = mockTrackEvent.mock.calls.filter(
        ([event]) => event === 'feature.blocked'
      );
      expect(blockedCalls).toHaveLength(0);
    });
  });

  // SQL/HTTP/Utilities MODEL rework — these are full-screen
  // workspaces: at most ONE tab per kind, each on a stable
  // constant id, exempt from the Free tab budget, never renamed /
  // duplicated / saved through the document tab gestures.
  describe('SQL / HTTP / Utilities workspace tabs', () => {
    const freeTier = {
      token: null,
      status: { kind: 'free' as const },
      lastVerifiedAt: null,
    };

    it('addSqlTab creates the single SQL workspace tab on the stable id', () => {
      const id = useEditorStore.getState().addSqlTab();
      expect(id).toBe(SQL_WORKSPACE_TAB_ID);
      const { tabs, activeTabId } = useEditorStore.getState();
      expect(tabs).toHaveLength(1);
      expect(tabs[0]).toMatchObject({
        id: SQL_WORKSPACE_TAB_ID,
        kind: 'sql',
        language: 'sql',
      });
      expect(activeTabId).toBe(SQL_WORKSPACE_TAB_ID);
    });

    it('addHttpTab creates the single HTTP workspace tab on the stable id', () => {
      const id = useEditorStore.getState().addHttpTab();
      expect(id).toBe(HTTP_WORKSPACE_TAB_ID);
      const { tabs, activeTabId } = useEditorStore.getState();
      expect(tabs).toHaveLength(1);
      expect(tabs[0]).toMatchObject({
        id: HTTP_WORKSPACE_TAB_ID,
        kind: 'http',
        language: 'http',
      });
      expect(activeTabId).toBe(HTTP_WORKSPACE_TAB_ID);
    });

    it('addUtilitiesTab creates the single Utilities workspace tab on the stable id', () => {
      const id = useEditorStore.getState().addUtilitiesTab();
      expect(id).toBe(UTILITIES_WORKSPACE_TAB_ID);
      const { tabs, activeTabId } = useEditorStore.getState();
      expect(tabs).toHaveLength(1);
      expect(tabs[0]).toMatchObject({
        id: UTILITIES_WORKSPACE_TAB_ID,
        name: 'Utilities',
        kind: 'utilities',
        language: 'utilities',
      });
      expect(activeTabId).toBe(UTILITIES_WORKSPACE_TAB_ID);
    });

    it('addSqlTab focuses the existing workspace tab instead of minting a duplicate', () => {
      const first = useEditorStore.getState().addSqlTab();
      // Move focus elsewhere so the focus-or-create path is observable.
      useEditorStore.getState().addTab(createDefaultTab('javascript'));
      expect(useEditorStore.getState().activeTabId).not.toBe(first);

      const second = useEditorStore.getState().addSqlTab();

      expect(second).toBe(first);
      const sqlTabs = useEditorStore.getState().tabs.filter(t => t.kind === 'sql');
      expect(sqlTabs).toHaveLength(1);
      expect(useEditorStore.getState().activeTabId).toBe(SQL_WORKSPACE_TAB_ID);
    });

    it('addHttpTab focuses the existing workspace tab instead of minting a duplicate', () => {
      const first = useEditorStore.getState().addHttpTab();
      useEditorStore.getState().addTab(createDefaultTab('javascript'));
      const second = useEditorStore.getState().addHttpTab();
      expect(second).toBe(first);
      expect(useEditorStore.getState().tabs.filter(t => t.kind === 'http')).toHaveLength(1);
    });

    it('addUtilitiesTab focuses the existing workspace tab and updates the selected tool', () => {
      const first = useEditorStore.getState().addUtilitiesTab('jwt');
      useEditorStore.getState().addTab(createDefaultTab('javascript'));

      const second = useEditorStore.getState().addUtilitiesTab('utility-pipelines');

      expect(second).toBe(first);
      expect(useEditorStore.getState().tabs.filter(t => t.kind === 'utilities')).toHaveLength(1);
      expect(useEditorStore.getState().activeTabId).toBe(UTILITIES_WORKSPACE_TAB_ID);
      expect(useUtilityWorkspaceStore.getState().activeUtilityId).toBe('utility-pipelines');
    });

    it('addUtilitiesTab opens Pipelines on Free, whose panel runs the first steps', async () => {
      const { useLicenseStore } = await import('@/stores/licenseStore');
      const { useUIStore } = await import('@/stores/uiStore');
      useLicenseStore.setState(freeTier);
      useUIStore.setState({ statusNotice: null });

      const result = useEditorStore.getState().addUtilitiesTab('utility-pipelines');

      expect(result).not.toBeNull();
      expect(useEditorStore.getState().tabs.filter(t => t.kind === 'utilities')).toHaveLength(1);
      expect(useUtilityWorkspaceStore.getState().activeUtilityId).toBe('utility-pipelines');
      expect(useUIStore.getState().statusNotice).toBeNull();
    });

    it('exempts workspace tabs from the Free tab budget so a Free user still gets a code tab', async () => {
      const { useLicenseStore } = await import('@/stores/licenseStore');
      const { useUIStore } = await import('@/stores/uiStore');
      useLicenseStore.setState(freeTier);
      useUIStore.setState({ statusNotice: null });

      // Open both workspaces — exempt, so always succeed.
      expect(useEditorStore.getState().addSqlTab()).toBe(SQL_WORKSPACE_TAB_ID);
      expect(useEditorStore.getState().addHttpTab()).toBe(HTTP_WORKSPACE_TAB_ID);
      expect(useEditorStore.getState().addUtilitiesTab()).toBe(UTILITIES_WORKSPACE_TAB_ID);
      expect(useEditorStore.getState().tabs).toHaveLength(3);

      // All three Free code tabs still fit — workspace tabs do NOT crowd
      // them out of the budget.
      for (const language of ['javascript', 'typescript', 'python'] as const) {
        useEditorStore.getState().addTab(createDefaultTab(language));
      }
      expect(useEditorStore.getState().tabs).toHaveLength(6);
      expect(useUIStore.getState().statusNotice).toBeNull();

      // A FOURTH code tab is over the Free ceiling and is refused, even
      // though workspace tabs are present.
      useEditorStore.getState().addTab(createDefaultTab('ruby'));
      expect(useEditorStore.getState().tabs.filter(t => !t.kind)).toHaveLength(3);
      expect(useUIStore.getState().statusNotice?.messageKey).toBe('upsell.freeCeilingReached');
    });

    it('addSqlTab succeeds on Free even though sql is not in the Free language allowlist', async () => {
      const { useLicenseStore } = await import('@/stores/licenseStore');
      const { useUIStore } = await import('@/stores/uiStore');
      useLicenseStore.setState(freeTier);
      useUIStore.setState({ statusNotice: null });

      const id = useEditorStore.getState().addSqlTab();

      // Bypasses the isLanguageAllowed gate that 'sql' would otherwise
      // trip in the addTab path — no upsell notice, tab created.
      expect(id).toBe(SQL_WORKSPACE_TAB_ID);
      expect(useUIStore.getState().statusNotice).toBeNull();
    });

    it('duplicateActiveTab is a no-op on a workspace tab (no colliding stable id)', () => {
      useEditorStore.getState().addSqlTab();
      useEditorStore.getState().duplicateActiveTab();
      expect(useEditorStore.getState().tabs.filter(t => t.kind === 'sql')).toHaveLength(1);
      expect(useEditorStore.getState().tabs).toHaveLength(1);
    });

    it('renameTab refuses to rename a workspace tab so the label never drifts', () => {
      useEditorStore.getState().addHttpTab();
      useEditorStore.getState().renameTab(HTTP_WORKSPACE_TAB_ID, 'Custom name');
      const tab = useEditorStore.getState().tabs.find(t => t.id === HTTP_WORKSPACE_TAB_ID);
      expect(tab?.name).toBe('HTTP');
    });

    it('saveTabById no-ops on a workspace tab without opening a file dialog', async () => {
      useEditorStore.getState().addUtilitiesTab();
      const saved = await useEditorStore.getState().saveTabById(UTILITIES_WORKSPACE_TAB_ID);
      expect(saved).toBe(false);
      // No save dialog gesture for a workspace tab.
      expect(window.lingua.fs.saveDialog).not.toHaveBeenCalled();
      expect(window.lingua.fs.write).not.toHaveBeenCalled();
    });

    it('removeTab drops only the workspace tab, leaving sibling tabs intact', () => {
      useEditorStore.getState().addTab(createDefaultTab('javascript'));
      useEditorStore.getState().addSqlTab();
      expect(useEditorStore.getState().tabs).toHaveLength(2);

      useEditorStore.getState().removeTab(SQL_WORKSPACE_TAB_ID);

      const { tabs } = useEditorStore.getState();
      expect(tabs).toHaveLength(1);
      expect(tabs.some(t => t.kind === 'sql')).toBe(false);
    });
  });
});
