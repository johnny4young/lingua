import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import i18next from 'i18next';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DeveloperUtilityId } from '../../../src/shared/developerUtilityIds';
import {
  createUtilityPopoutTheme,
  type UtilityPopoutBridge,
  type UtilityPopoutState,
  type UtilityPopoutTheme,
} from '../../../src/shared/utilityPopout';
import { initI18n } from '../../../src/renderer/i18n';
import { DeveloperUtilitiesModal } from '../../../src/renderer/components/DeveloperUtilities/DeveloperUtilitiesModal';
import { UtilityHeaderPills } from '../../../src/renderer/components/DeveloperUtilities/UtilityHeaderPills';
import { UtilityPopoutApp } from '../../../src/renderer/components/DeveloperUtilities/UtilityPopoutApp';
import { useSettingsStore } from '../../../src/renderer/stores/settingsStore';
import { useUIStore } from '../../../src/renderer/stores/uiStore';
import { useUtilityPopoutStore } from '../../../src/renderer/stores/utilityPopoutStore';
import { useUtilityWorkspaceStore } from '../../../src/renderer/stores/utilityWorkspaceStore';
import {
  UTILITY_PANEL_WARM_UP_TIMEOUT_MS,
  warmUpUtilityPanels,
} from '../../__fixtures__/utilityPanels';

beforeAll(
  () => warmUpUtilityPanels(['json', 'jwt']),
  UTILITY_PANEL_WARM_UP_TIMEOUT_MS
);

function createMockPopoutBridge(): {
  bridge: UtilityPopoutBridge;
  emitState: (state: UtilityPopoutState) => void;
  emitTheme: (theme: UtilityPopoutTheme) => void;
  emitOpenWindows: (ids: DeveloperUtilityId[]) => void;
} {
  const stateListeners = new Set<(state: UtilityPopoutState) => void>();
  const themeListeners = new Set<(theme: UtilityPopoutTheme) => void>();
  const openWindowsListeners = new Set<(ids: DeveloperUtilityId[]) => void>();

  const bridge: UtilityPopoutBridge = {
    open: vi.fn(async (utilityId) => ({
      ok: true as const,
      reused: false,
      state: {
        utilityId,
        alwaysOnTop: false,
        theme: createUtilityPopoutTheme('dark', null, false),
      },
    })),
    getState: vi.fn(async (utilityId) => ({
      utilityId: utilityId ?? 'json',
      alwaysOnTop: false,
      theme: createUtilityPopoutTheme('dark', null, false),
    })),
    setAlwaysOnTop: vi.fn(async (alwaysOnTop) => ({
      ok: true as const,
      alwaysOnTop,
    })),
    focusMain: vi.fn(async () => true),
    listOpen: vi.fn(async () => []),
    syncTheme: vi.fn(),
    onStateChanged: (callback) => {
      stateListeners.add(callback);
      return () => stateListeners.delete(callback);
    },
    onThemeChanged: (callback) => {
      themeListeners.add(callback);
      return () => themeListeners.delete(callback);
    },
    onOpenWindowsChanged: (callback) => {
      openWindowsListeners.add(callback);
      return () => openWindowsListeners.delete(callback);
    },
  };

  return {
    bridge,
    emitState: (state) => {
      for (const listener of stateListeners) listener(state);
    },
    emitTheme: (theme) => {
      for (const listener of themeListeners) listener(theme);
    },
    emitOpenWindows: (ids) => {
      for (const listener of openWindowsListeners) listener(ids);
    },
  };
}

describe('UtilityPopoutApp & pop-out triggers', () => {
  const originalLingua = window.lingua;

  beforeEach(async () => {
    initI18n('en');
    await i18next.changeLanguage('en');
    useSettingsStore.setState({
      language: 'en',
      theme: 'dark',
      editorTheme: 'lingua-dark',
      fontFamily: 'jetbrains',
    });
    useUIStore.setState({ statusNotice: null });
    useUtilityWorkspaceStore.setState({ activeUtilityId: 'json', toolListOpen: true });
    useUtilityPopoutStore.setState({ openUtilityIds: [] });
  });

  it('renders desktop pop-out controls, always-on-top toggle, focus-main, and live theme/locale sync', async () => {
    const user = userEvent.setup();
    const { bridge, emitTheme, emitState } = createMockPopoutBridge();
    window.lingua = {
      ...originalLingua,
      platform: 'darwin',
      utilityPopout: bridge,
    } as typeof window.lingua;

    try {
      render(<UtilityPopoutApp utilityId="json" />);
      await waitFor(() =>
        expect(screen.queryByTestId('utility-panel-loading')).toBeNull()
      );

      expect(screen.getByTestId('utility-popout-root').dataset.utilityId).toBe('json');
      expect(screen.getByTestId('utility-popout-title').textContent).toBe('JSON Formatter');
      expect(document.title).toBe('JSON Formatter — Lingua');

      // Pop-out omits workspace-only editor handoff cards.
      expect(screen.queryByTestId('utility-send-output')).toBeNull();
      expect(screen.queryByTestId('utility-popout-open-workspace')).toBeNull();

      // Always-on-top pin toggle & OS/IPC state sync.
      const pinBtn = screen.getByTestId('utility-popout-pin-toggle');
      expect(pinBtn.getAttribute('aria-pressed')).toBe('false');
      await user.click(pinBtn);
      expect(bridge.setAlwaysOnTop).toHaveBeenCalledWith(true);
      await waitFor(() => expect(pinBtn.getAttribute('aria-pressed')).toBe('true'));

      act(() => {
        emitState({
          utilityId: 'json',
          alwaysOnTop: false,
          theme: createUtilityPopoutTheme('dark', null, false),
        });
      });
      expect(pinBtn.getAttribute('aria-pressed')).toBe('false');

      // Focus main workspace button.
      await user.click(screen.getByTestId('utility-popout-focus-main'));
      expect(bridge.focusMain).toHaveBeenCalledTimes(1);

      // Theme sync via IPC updates document attributes immediately.
      act(() => {
        emitTheme(createUtilityPopoutTheme('light', 'paper', false));
      });
      await waitFor(() => {
        expect(document.documentElement.dataset.theme).toBe('light');
        expect(document.documentElement.dataset.palette).toBe('paper');
      });

      // Language sync via settings store updates title cleanly in Spanish.
      act(() => {
        useSettingsStore.setState({ language: 'es' });
      });
      await waitFor(() => {
        expect(screen.getByTestId('utility-popout-title').textContent).toBe(
          'Formateador JSON'
        );
      });
    } finally {
      window.lingua = originalLingua;
    }
  });

  it('hides desktop-only controls and shows workspace fallback link on web builds', async () => {
    window.lingua = {
      ...originalLingua,
      platform: 'web',
      utilityPopout: undefined,
    } as typeof window.lingua;

    try {
      render(<UtilityPopoutApp utilityId="jwt" />);
      await waitFor(() =>
        expect(screen.queryByTestId('utility-panel-loading')).toBeNull()
      );

      expect(screen.queryByTestId('utility-popout-pin-toggle')).toBeNull();
      expect(screen.queryByTestId('utility-popout-focus-main')).toBeNull();
      const backLink = screen.getByTestId('utility-popout-open-workspace');
      expect(backLink.getAttribute('href')).toBe('./');
    } finally {
      window.lingua = originalLingua;
    }
  });

  it('shows pop-out header trigger on desktop and hides it when desktop bridge is absent', async () => {
    const user = userEvent.setup();
    const { bridge, emitOpenWindows } = createMockPopoutBridge();

    try {
      // Web mode: trigger stays hidden.
      window.lingua = {
        ...originalLingua,
        platform: 'web',
        utilityPopout: undefined,
      } as typeof window.lingua;
      const { rerender } = render(<UtilityHeaderPills />);
      expect(screen.queryByTestId('utility-header-popout')).toBeNull();

      // Desktop mode: trigger opens active utility and reflects open-window updates.
      window.lingua = {
        ...originalLingua,
        platform: 'darwin',
        utilityPopout: bridge,
      } as typeof window.lingua;
      useUtilityWorkspaceStore.setState({ activeUtilityId: 'jwt' });
      await act(async () => {
        rerender(<UtilityHeaderPills />);
        await Promise.resolve();
      });

      const popoutButton = screen.getByTestId('utility-header-popout');
      await user.click(popoutButton);
      expect(bridge.open).toHaveBeenCalledWith(
        'jwt',
        expect.objectContaining({ alwaysOnTop: undefined })
      );

      act(() => {
        emitOpenWindows(['jwt']);
      });
      expect(popoutButton.dataset.popoutOpen).toBe('true');

      // Surfacing pin failures cleanly via StatusNoticeBanner without leaving stale UI state.
      (bridge.setAlwaysOnTop as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
        ok: false,
        reason: 'not-popout-window',
      });
      await act(async () => {
        render(<UtilityPopoutApp utilityId="json" />);
      });
      await waitFor(() =>
        expect(screen.queryByTestId('utility-panel-loading')).toBeNull()
      );
      await user.click(screen.getByTestId('utility-popout-pin-toggle'));
      await waitFor(() =>
        expect(useUIStore.getState().statusNotice?.messageKey).toBe(
          'utilities.popout.pinFailed'
        )
      );
    } finally {
      window.lingua = originalLingua;
    }
  });

  it('hides modal pop-out button on web and opens & closes modal when desktop bridge succeeds', async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();

    window.lingua = {
      ...originalLingua,
      platform: 'web',
      utilityPopout: undefined,
    } as typeof window.lingua;

    try {
      const { rerender } = render(
        <DeveloperUtilitiesModal onClose={onClose} initialUtilityId="json" />
      );
      await waitFor(() =>
        expect(screen.queryByTestId('utility-panel-loading')).toBeNull()
      );
      expect(screen.queryByTestId('utility-modal-popout')).toBeNull();

      const { bridge } = createMockPopoutBridge();
      window.lingua = {
        ...originalLingua,
        platform: 'darwin',
        utilityPopout: bridge,
      } as typeof window.lingua;

      await act(async () => {
        rerender(
          <DeveloperUtilitiesModal onClose={onClose} initialUtilityId="json" />
        );
        await Promise.resolve();
      });

      await user.click(screen.getByTestId('utility-modal-popout'));
      expect(bridge.open).toHaveBeenCalledWith(
        'json',
        expect.objectContaining({ alwaysOnTop: undefined })
      );
      await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    } finally {
      window.lingua = originalLingua;
    }
  });
});
