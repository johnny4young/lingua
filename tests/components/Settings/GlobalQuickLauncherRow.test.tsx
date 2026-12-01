import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GlobalQuickLauncherRow } from '../../../src/renderer/components/Settings/GlobalQuickLauncherRow';
import { useSettingsStore } from '../../../src/renderer/stores/settingsStore';

describe('GlobalQuickLauncherRow', () => {
  afterEach(() => {
    delete (window as Window & { lingua?: unknown }).lingua;
  });

  it('shows why a kept opt-in is not registered', async () => {
    useSettingsStore.setState({
      globalQuickLauncherEnabled: true,
      globalQuickLauncherShortcut: 'CommandOrControl+Alt+L',
    });
    Object.defineProperty(window, 'lingua', {
      value: {
        platform: 'darwin',
        quickLauncher: {
          get: vi.fn().mockResolvedValue({
            ok: false,
            enabled: false,
            shortcut: null,
            reason: 'shortcut-conflict',
          }),
          set: vi.fn(),
          onOpen: vi.fn(),
        },
      },
      configurable: true,
      writable: true,
    });

    render(<GlobalQuickLauncherRow />);

    expect((await screen.findByTestId('quick-launcher-error')).textContent).toContain(
      'already used by another app'
    );
    expect((screen.getByTestId('quick-launcher-toggle') as HTMLInputElement).checked).toBe(true);
  });

  it('does not leave a stale mount-probe error visible after a newer preset save succeeds', async () => {
    useSettingsStore.setState({
      globalQuickLauncherEnabled: true,
      globalQuickLauncherShortcut: 'CommandOrControl+Alt+L',
    });
    let resolveGet!: (value: { ok: boolean; enabled: boolean; shortcut: string | null; reason?: string }) => void;
    let resolveSet!: (value: { ok: boolean; enabled: boolean; shortcut: string | null }) => void;
    Object.defineProperty(window, 'lingua', {
      value: {
        platform: 'darwin',
        quickLauncher: {
          get: vi.fn(
            () =>
              new Promise(resolve => {
                resolveGet = resolve;
              })
          ),
          set: vi.fn(
            () =>
              new Promise(resolve => {
                resolveSet = resolve;
              })
          ),
          onOpen: vi.fn(),
        },
      },
      configurable: true,
      writable: true,
    });

    render(<GlobalQuickLauncherRow />);
    fireEvent.change(screen.getByTestId('quick-launcher-shortcut'), {
      target: { value: 'CommandOrControl+Shift+L' },
    });

    resolveGet({ ok: false, enabled: false, shortcut: null, reason: 'shortcut-conflict' });
    await Promise.resolve();
    resolveSet({ ok: true, enabled: true, shortcut: 'CommandOrControl+Shift+L' });

    await waitFor(() =>
      expect(useSettingsStore.getState().globalQuickLauncherShortcut).toBe('CommandOrControl+Shift+L')
    );
    expect(screen.queryByTestId('quick-launcher-error')).toBeNull();
  });
});
