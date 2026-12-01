import { renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useGlobalQuickLauncher } from '../../../src/renderer/hooks/useGlobalQuickLauncher';
import { useSettingsStore } from '../../../src/renderer/stores/settingsStore';
import { useUIStore } from '../../../src/renderer/stores/uiStore';
import type { GlobalQuickLauncherState } from '../../../src/shared/globalQuickLauncher';

function installBridge(set: () => Promise<GlobalQuickLauncherState>) {
  Object.defineProperty(window, 'lingua', {
    value: {
      platform: 'darwin',
      quickLauncher: { get: vi.fn(), set: vi.fn(set), onOpen: vi.fn(() => () => undefined) },
    },
    configurable: true,
    writable: true,
  });
}

describe('useGlobalQuickLauncher boot sync', () => {
  afterEach(() => {
    delete (window as Window & { lingua?: unknown }).lingua;
    vi.restoreAllMocks();
  });

  it.each([
    ['a shortcut conflict', async () => ({ ok: false, enabled: false, shortcut: null, reason: 'shortcut-conflict' as const }), 'settings.quickLauncher.conflictError'],
    ['an IPC error', () => Promise.reject(new Error('ipc down')), 'settings.quickLauncher.unavailableError'],
  ])('keeps the opt-in after %s and surfaces a notice', async (_label, set, messageKey) => {
    useSettingsStore.setState({
      globalQuickLauncherEnabled: true,
      globalQuickLauncherShortcut: 'CommandOrControl+Alt+L',
    });
    const pushStatusNotice = vi.spyOn(useUIStore.getState(), 'pushStatusNotice');
    installBridge(set as () => Promise<GlobalQuickLauncherState>);

    renderHook(() => useGlobalQuickLauncher(vi.fn()));

    await waitFor(() =>
      expect(pushStatusNotice).toHaveBeenCalledWith(expect.objectContaining({ messageKey }))
    );
    expect(useSettingsStore.getState().globalQuickLauncherEnabled).toBe(true);
  });
});
