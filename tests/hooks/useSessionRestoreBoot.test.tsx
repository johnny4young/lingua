import { renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const { held } = vi.hoisted(() => ({
  held: { show: null as (() => void) | null, restore: null as (() => Promise<void>) | null },
}));

vi.mock('../../src/renderer/stores/sessionStore', () => ({
  armPendingSessionRestoreSnapshot: () => 2,
  holdRestorePrompt: (show: () => void) => {
    held.show = show;
  },
  RESTORE_SESSION_PROMPT_KEY: 'editor.restoreSession.prompt',
  useSessionStore: { getState: () => ({ savedTabs: [], restoreSession: held.restore ?? vi.fn() }) },
}));

import { useSessionRestoreBoot } from '../../src/renderer/hooks/useSessionRestoreBoot';
import { useSettingsStore } from '../../src/renderer/stores/settingsStore';
import { useUIStore } from '../../src/renderer/stores/uiStore';

const initialSettings = useSettingsStore.getState();

describe('useSessionRestoreBoot', () => {
  afterEach(() => {
    useSettingsStore.setState(initialSettings, true);
    useUIStore.setState({ statusNotice: null, statusNoticeQueue: [] });
    held.show = null;
    held.restore = null;
  });

  it('asks to restore with a prompt that waits for an answer', () => {
    useSettingsStore.setState({ restoreSessionMode: 'ask' });
    const { result } = renderHook(() => useSessionRestoreBoot(false));
    expect(result.current).toBe(true);
    // Held until Start says Pick up is not offering the same restore.
    expect(useUIStore.getState().statusNotice).toBeNull();
    held.show?.();
    expect(useUIStore.getState().statusNotice).toMatchObject({
      messageKey: 'editor.restoreSession.prompt',
      values: { count: 2 },
      sticky: true,
    });
  });

  it('still reports ready when an automatic restore fails', async () => {
    useSettingsStore.setState({ restoreSessionMode: 'always' });
    held.restore = () => Promise.reject(new Error('chunk did not load'));
    const { result } = renderHook(() => useSessionRestoreBoot(false));
    await waitFor(() => expect(result.current).toBe(true));
  });

  it('catches restore failures triggered from the ask-mode prompt CTA', async () => {
    const rejections: unknown[] = [];
    const onRejection = (reason: unknown) => rejections.push(reason);
    process.on('unhandledRejection', onRejection);
    try {
      useSettingsStore.setState({ restoreSessionMode: 'ask' });
      held.restore = () => Promise.reject(new Error('chunk did not load'));
      renderHook(() => useSessionRestoreBoot(false));
      held.show?.();
      const cta = useUIStore.getState().statusNotice?.actions?.[0];
      expect(cta).toBeDefined();
      cta?.onClick();
      await new Promise(resolve => setTimeout(resolve, 20));
      expect(rejections).toEqual([]);
    } finally {
      process.off('unhandledRejection', onRejection);
    }
  });
});
