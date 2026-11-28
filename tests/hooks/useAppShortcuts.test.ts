import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { RunCapsuleV1 } from '@/../shared/runCapsule';
import type { UseGlobalShortcutsOptions } from '@/hooks/useGlobalShortcuts';
import { useAppShortcuts, type AppShortcutDeps } from '@/hooks/useAppShortcuts';
import { FIXTURE_MINIMAL_JS } from '../shared/runCapsule.fixtures';
import { useEditorStore } from '@/stores/editorStore';
import { useUIStore } from '@/stores/uiStore';
import { setRecentRunsPopoverOpener } from '@/runtime/recentRunsPopoverBridge';

const mocks = vi.hoisted(() => ({
  registeredOptions: null as UseGlobalShortcutsOptions | null,
  capsule: { current: null as RunCapsuleV1 | null },
  exportOnDemand: vi.fn(),
  pushInfoNotice: vi.fn(),
  pushSuccessNotice: vi.fn(),
  pushWarningNotice: vi.fn(),
  runCompareOn: false,
  runs: 0,
}));

vi.mock('@/hooks/useGlobalShortcuts', () => ({
  useGlobalShortcuts: (options: UseGlobalShortcutsOptions) => {
    mocks.registeredOptions = options;
  },
}));

vi.mock('@/stores/executionHistoryStore', () => ({
  runCompareCaptureOn: () => mocks.runCompareOn,
  useExecutionHistoryStore: {
    getState: () => ({
      latestCapsule: () => mocks.capsule.current,
      entries: Array.from({ length: mocks.runs }, () => ({ tabId: 't1' })),
    }),
  },
}));

vi.mock('@/components/Editor/runCapsuleExportLoader', () => ({
  exportCapsuleOnDemand: mocks.exportOnDemand,
}));

vi.mock('@/utils/statusNotice', () => ({
  pushInfoNotice: mocks.pushInfoNotice,
  pushSuccessNotice: mocks.pushSuccessNotice,
  pushWarningNotice: mocks.pushWarningNotice,
}));

function makeDeps(overrides: Partial<AppShortcutDeps> = {}): AppShortcutDeps {
  return {
    isRunning: false,
    run: vi.fn(),
    stop: vi.fn(),
    saveActiveTab: vi.fn(),
    saveActiveTabAs: vi.fn(),
    openFileFromDisk: vi.fn(),
    activeTabId: null,
    closeTab: vi.fn(async () => true),
    toggleSidebar: vi.fn(),
    toggleConsole: vi.fn(),
    overlay: 'none',
    toggleOverlay: vi.fn(),
    closeOverlay: vi.fn(),
    openOverlay: vi.fn(),
    handleOpenDeveloperUtility: vi.fn(),
    exportProjectBundle: vi.fn(),
    ...overrides,
  };
}

function registeredOptions(): UseGlobalShortcutsOptions {
  if (!mocks.registeredOptions) {
    throw new Error('useAppShortcuts did not register global shortcut options');
  }
  return mocks.registeredOptions;
}

describe('useAppShortcuts', () => {
  beforeEach(() => {
    mocks.registeredOptions = null;
    mocks.capsule.current = null;
    mocks.exportOnDemand.mockReset();
    mocks.pushInfoNotice.mockReset();
    mocks.pushSuccessNotice.mockReset();
    mocks.pushWarningNotice.mockReset();
    mocks.runCompareOn = false;
    mocks.runs = 0;
    useEditorStore.getState().restoreTabs([], null);
    useUIStore.getState().openBottomPanel('console');
  });

  it('opens Compare runs from the shortcut even with no tab open', () => {
    renderHook(() => useAppShortcuts(makeDeps()));
    registeredOptions().toggleCompareWithSnapshot();
    expect(mocks.pushInfoNotice).toHaveBeenCalledWith('compare.toggle.shortcutUnavailable');

    mocks.runCompareOn = true;
    mocks.runs = 2;
    registeredOptions().toggleCompareWithSnapshot();
    expect(useUIStore.getState().activeBottomPanel).toBe('compare');
    expect(mocks.pushInfoNotice).toHaveBeenCalledTimes(1);
  });

  it('opens a folded dock for recent runs and the list once the meter mounts', () => {
    renderHook(() => useAppShortcuts(makeDeps()));
    registeredOptions().toggleRecentRunsPopover();
    expect(mocks.pushInfoNotice).toHaveBeenCalledWith('executionHistory.tabPill.shortcutUnavailable');

    useEditorStore.getState().restoreTabs([{ id: 't1', name: 'a.js', language: 'javascript', content: '' }] as never, 't1');
    mocks.runs = 1;
    useUIStore.getState().setConsoleVisible(false);
    registeredOptions().toggleRecentRunsPopover();
    expect(useUIStore.getState().consoleVisible).toBe(true);
    const opener = vi.fn();
    setRecentRunsPopoverOpener(opener);
    expect(opener).toHaveBeenCalledTimes(1);
    setRecentRunsPopoverOpener(null);
    expect(mocks.pushInfoNotice).toHaveBeenCalledTimes(1);
  });

  it('mounts and registers the global shortcut payload', () => {
    const { unmount } = renderHook(() => useAppShortcuts(makeDeps()));

    expect(registeredOptions().run).toBeTypeOf('function');
    expect(() => unmount()).not.toThrow();
  });

  it('routes the Recipes shortcut through the single App overlay slot', () => {
    const openOverlay = vi.fn();
    const { unmount } = renderHook(() => useAppShortcuts(makeDeps({ openOverlay })));

    registeredOptions().openRecipesOverlay();

    expect(openOverlay).toHaveBeenCalledWith('recipes');
    unmount();
  });

  it('keeps the exporter unloaded when the shortcut has no capsule', () => {
    renderHook(() => useAppShortcuts(makeDeps()));

    registeredOptions().exportLatestCapsule();

    expect(mocks.exportOnDemand).not.toHaveBeenCalled();
    expect(mocks.pushInfoNotice).toHaveBeenCalledWith('results.actions.exportCapsule.noCapsule');
  });

  it('exports the latest capsule through the shared on-demand pipeline', () => {
    mocks.capsule.current = FIXTURE_MINIMAL_JS;
    renderHook(() => useAppShortcuts(makeDeps()));

    registeredOptions().exportLatestCapsule();

    expect(mocks.exportOnDemand).toHaveBeenCalledWith(FIXTURE_MINIMAL_JS);
  });
});
