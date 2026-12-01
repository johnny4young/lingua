import { render, screen } from '@testing-library/react';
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
});
