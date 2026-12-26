import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DeveloperUtilityId } from '../../src/shared/developerUtilityIds';
import {
  openUtilityPopout,
  useOpenUtilityPopouts,
  useUtilityPopoutStore,
} from '../../src/renderer/stores/utilityPopoutStore';
import { useUIStore } from '../../src/renderer/stores/uiStore';

describe('utilityPopoutStore', () => {
  const originalLingua = window.lingua;

  beforeEach(() => {
    useUtilityPopoutStore.getState().setOpenUtilityIds([]);
    useUIStore.setState({ statusNotice: null });
  });

  afterEach(() => {
    (window as unknown as { lingua: typeof window.lingua }).lingua = originalLingua;
    vi.restoreAllMocks();
  });

  it('returns unavailable when desktop popout bridge is absent', async () => {
    (window as unknown as { lingua: unknown }).lingua = undefined;
    expect(await openUtilityPopout('base64')).toEqual({ ok: false, reason: 'unavailable' });
  });

  it('routes window-limit, unavailable, and thrown bridge errors to status notices and deduplicates open ids', async () => {
    const open = vi
      .fn()
      .mockResolvedValueOnce({ ok: false, reason: 'window-limit' })
      .mockResolvedValueOnce({ ok: false, reason: 'unavailable' })
      .mockRejectedValueOnce(new Error('ipc crashed'))
      .mockResolvedValueOnce({ ok: true })
      .mockResolvedValueOnce({ ok: true });

    (window as unknown as { lingua: unknown }).lingua = {
      utilityPopout: {
        open,
        listOpen: vi.fn(async () => []),
        onOpenWindowsChanged: vi.fn(() => () => {}),
      },
    };

    expect(await openUtilityPopout('base64')).toEqual({ ok: false, reason: 'window-limit' });
    expect(useUIStore.getState().statusNotice?.messageKey).toBe('utilities.popout.limitReached');

    expect(await openUtilityPopout('base64')).toEqual({ ok: false, reason: 'unavailable' });
    expect(useUIStore.getState().statusNotice?.messageKey).toBe('utilities.popout.unavailable');

    expect(await openUtilityPopout('base64')).toEqual({ ok: false, reason: 'unavailable' });
    expect(useUIStore.getState().statusNotice?.messageKey).toBe('utilities.popout.unavailable');

    expect(await openUtilityPopout('jwt')).toEqual({ ok: true });
    expect(await openUtilityPopout('jwt')).toEqual({ ok: true });
    expect(useUtilityPopoutStore.getState().openUtilityIds).toEqual(['jwt']);
  });

  it('reference-counts bridge subscriptions and ignores stale listOpen resolutions after live updates', async () => {
    let pushUpdate: ((ids: readonly DeveloperUtilityId[]) => void) | null = null;
    let resolveListOpen!: (ids: readonly DeveloperUtilityId[]) => void;
    const unsubscribe = vi.fn();
    const onOpenWindowsChanged = vi.fn((cb: (ids: readonly DeveloperUtilityId[]) => void) => {
      pushUpdate = cb;
      return unsubscribe;
    });
    const listOpen = vi.fn(
      () =>
        new Promise<readonly DeveloperUtilityId[]>(resolve => {
          resolveListOpen = resolve;
        })
    );

    (window as unknown as { lingua: unknown }).lingua = {
      utilityPopout: {
        open: vi.fn(),
        listOpen,
        onOpenWindowsChanged,
      },
    };

    const h1 = renderHook(() => useOpenUtilityPopouts());
    const h2 = renderHook(() => useOpenUtilityPopouts());

    // Two mounted consumers share one underlying IPC subscription.
    expect(onOpenWindowsChanged).toHaveBeenCalledTimes(1);
    expect(listOpen).toHaveBeenCalledTimes(1);

    // Live push lands before listOpen resolves.
    act(() => {
      pushUpdate?.(['json-formatter']);
    });
    expect(h1.result.current).toEqual(['json-formatter']);

    // Stale listOpen resolves afterwards and must NOT overwrite newer live state.
    await act(async () => {
      resolveListOpen(['base64']);
      await Promise.resolve();
    });
    expect(h1.result.current).toEqual(['json-formatter']);

    // Unmounting one subscriber keeps the shared subscription alive; unmounting the last tears it down.
    h1.unmount();
    expect(unsubscribe).not.toHaveBeenCalled();
    h2.unmount();
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });
});
