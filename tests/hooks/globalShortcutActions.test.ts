import { describe, expect, it, vi } from 'vitest';
import { KEYBOARD_SHORTCUTS } from '@/data/keyboardShortcuts';
import { buildGlobalShortcutActions } from '@/hooks/globalShortcutActions';
import type { UseGlobalShortcutsOptions } from '@/hooks/globalShortcutTypes';
import { useEditorStore } from '@/stores/editorStore';
import { useExplainPanelStore } from '@/stores/explainPanelStore';
import { useProjectStore } from '@/stores/projectStore';
import { setActiveEditor } from '@/runtime/editorAccess';

function options(isRunning = false): UseGlobalShortcutsOptions {
  const callback = () => undefined;
  return {
    isRunning,
    overlay: 'none',
    run: vi.fn(),
    stop: vi.fn(),
    saveActiveTab: callback,
    saveActiveTabAs: callback,
    openFileFromDisk: callback,
    closeActiveTab: callback,
    toggleSidebar: callback,
    toggleConsole: callback,
    toggleOverlay: callback,
    openDeveloperUtilities: callback,
    closeOverlay: callback,
    toggleHttpWorkspace: callback,
    toggleSqlWorkspace: callback,
    openUtilityPipelines: callback,
    openImportOverlay: callback,
    exportProjectBundle: callback,
    openRecipesOverlay: callback,
    openNewNotebook: callback,
    cycleRuntimeMode: callback,
    cycleWorkflowMode: callback,
    toggleRecentRunsPopover: callback,
    toggleCompareWithSnapshot: callback,
    toggleVariableInspector: callback,
    toggleStdinPanel: callback,
    resetFloatingPositions: callback,
    toggleVariableInspectorSurface: callback,
    exportLatestCapsule: callback,
    copyShareLink: callback,
    replayOnboarding: callback,
    showDependenciesPanel: callback,
  };
}

describe('buildGlobalShortcutActions', () => {
  it('registers every dispatchable catalog entry', () => {
    const actions = buildGlobalShortcutActions(options());
    // The jump to an explained error, Stop and the dock toggle are bound only while they apply (covered below).
    const missing = KEYBOARD_SHORTCUTS.filter(
      definition =>
        !['overlay-close', 'ai-jump-to-error', 'run-stop', 'view-toggle-console'].includes(definition.id) &&
        !actions[definition.id]
    ).map(definition => definition.id);

    expect(missing).toEqual([]);
  });

  it('binds Cmd/Ctrl+. only while a run is in flight, so the editor keeps it for Quick Fix', () => {
    const stop = vi.fn();
    expect(buildGlobalShortcutActions({ ...options(), stop, isRunning: false })['run-stop']).toBeUndefined();
    buildGlobalShortcutActions({ ...options(), stop, isRunning: true })['run-stop']?.(new KeyboardEvent('keydown'));
    expect(stop).toHaveBeenCalledOnce();
  });

  it('binds Cmd/Ctrl+\\ only while the dock is shown, so a hidden dock never toggles behind the user', () => {
    const toggleConsole = vi.fn();
    const restore = (tab: Record<string, unknown>) =>
      useEditorStore.getState().restoreTabs([{ id: 'dock-tab', name: 'q', language: 'sql', content: '', ...tab }] as never, 'dock-tab');
    for (const kind of ['sql', 'http', 'utilities']) {
      restore({ kind });
      expect(buildGlobalShortcutActions({ ...options(), toggleConsole })['view-toggle-console']).toBeUndefined();
    }
    // A project's Terminal and Tests give SQL and HTTP the dock.
    restore({ kind: 'sql' });
    useProjectStore.setState({ currentProject: { id: 'p', name: 'P', rootPath: '/p', rootId: 'r', openedAt: 1 } as never });
    expect(buildGlobalShortcutActions(options())['view-toggle-console']).toBeDefined();
    useProjectStore.setState({ currentProject: null });
    restore({ language: 'javascript' });
    buildGlobalShortcutActions({ ...options(), toggleConsole })['view-toggle-console']?.(new KeyboardEvent('keydown'));
    expect(toggleConsole).toHaveBeenCalledOnce();
    useEditorStore.getState().restoreTabs([], null);
  });

  it('binds Cmd/Ctrl+J only while the explain panel has an error on the active tab', () => {
    useEditorStore.getState().restoreTabs([{ id: 'jump-tab', name: 'a.js', language: 'javascript', content: '' }] as never, 'jump-tab');
    useExplainPanelStore.setState({ target: null });
    expect(buildGlobalShortcutActions(options())['ai-jump-to-error']).toBeUndefined();
    useExplainPanelStore.setState({ target: { tabId: 'jump-tab', errorMessage: 'TypeError: x', line: 2, column: 5 } });
    const editor = { revealLineInCenter: vi.fn(), setPosition: vi.fn(), focus: vi.fn() };
    setActiveEditor(editor as never);
    buildGlobalShortcutActions(options())['ai-jump-to-error']?.(new KeyboardEvent('keydown'));
    expect(editor.revealLineInCenter).toHaveBeenCalledWith(2);
    expect(editor.setPosition).toHaveBeenCalledWith({ lineNumber: 2, column: 5 });
    expect(editor.focus).toHaveBeenCalled();
    setActiveEditor(null);
    useExplainPanelStore.setState({ target: { tabId: 'another-tab', errorMessage: 'TypeError: x', line: 2, column: 5 } });
    expect(buildGlobalShortcutActions(options())['ai-jump-to-error']).toBeUndefined();
    useExplainPanelStore.setState({ target: null });
    useEditorStore.getState().restoreTabs([], null);
  });

  it('routes the run toggle to run or stop from the current state', () => {
    const idle = options(false);
    buildGlobalShortcutActions(idle)['run-toggle']?.(new KeyboardEvent('keydown'));
    expect(idle.run).toHaveBeenCalledTimes(1);
    expect(idle.run).toHaveBeenCalledWith();
    expect(idle.stop).not.toHaveBeenCalled();

    const running = options(true);
    buildGlobalShortcutActions(running)['run-toggle']?.(new KeyboardEvent('keydown'));
    expect(running.stop).toHaveBeenCalledTimes(1);
    expect(running.run).not.toHaveBeenCalled();
  });

  it('runs the region at the cursor with Run regions on and the editor focused', async () => {
    useEditorStore.getState().restoreTabs([{ id: 'r', name: 'r.js', language: 'javascript', content: 'a;\n// %% b\nc;' }] as never, 'r');
    setActiveEditor({ getPosition: () => ({ lineNumber: 3, column: 1 }), hasTextFocus: () => true } as never);
    try {
      const idle = options(false);
      buildGlobalShortcutActions(idle)['run-toggle']?.(new KeyboardEvent('keydown'));
      await vi.waitFor(() => expect(idle.run).toHaveBeenCalledWith({ region: expect.objectContaining({ name: 'b' }), maskedStdin: [] }));
    } finally {
      setActiveEditor(null);
      useEditorStore.getState().restoreTabs([], null);
    }
  });

  it('runs the active workspace tab when focus is outside its editor', () => {
    const previous = useEditorStore.getState();
    useEditorStore.setState({
      tabs: [{ id: 'http', name: 'HTTP', language: 'http', content: '', kind: 'http' }],
      activeTabId: 'http',
    } as Partial<typeof previous>);
    try {
      const idle = options(false);
      buildGlobalShortcutActions(idle)['run-toggle']?.(new KeyboardEvent('keydown'));
      expect(idle.run).toHaveBeenCalledTimes(1);
    } finally {
      useEditorStore.setState({ tabs: previous.tabs, activeTabId: previous.activeTabId });
    }
  });
});
