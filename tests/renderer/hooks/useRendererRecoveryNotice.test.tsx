/**
 * @vitest-environment jsdom
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, waitFor } from '@testing-library/react';
import { useRendererRecoveryNotice } from '@/hooks/useRendererRecoveryNotice';
import { useEditorStore } from '@/stores/editorStore';
import { useSettingsStore } from '@/stores/settingsStore';
import { useUIStore } from '@/stores/uiStore';
import { useSessionStore } from '@/stores/sessionStore';

function Harness() {
  useRendererRecoveryNotice();
  return null;
}

describe('useRendererRecoveryNotice', () => {
  const consumeRendererRecovery = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    useEditorStore.setState({ tabs: [], activeTabId: null });
    useSettingsStore.setState({ restoreSessionMode: 'ask' });
    useUIStore.setState({ statusNotice: null });
    useSessionStore.setState({ savedTabs: [], savedActiveIndex: -1 });
    Object.defineProperty(window, 'lingua', {
      configurable: true,
      writable: true,
      value: {
        consumeRendererRecovery,
      },
    });
  });

  afterEach(() => {
    useUIStore.setState({ statusNotice: null });
  });

  it('surfaces a sticky OOM warning with a Restore session CTA when tabs are saved', async () => {
    consumeRendererRecovery.mockResolvedValueOnce({ reason: 'oom', crashedAt: 12345 });
    const restoreSpy = vi.fn().mockResolvedValue(undefined);
    useSessionStore.setState({
      savedTabs: [{ name: 'app.ts', language: 'typescript', content: 'const x = 1;' }],
      savedActiveIndex: 0,
      restoreSession: restoreSpy,
    });

    render(<Harness />);

    await waitFor(() => {
      expect(useUIStore.getState().statusNotice?.messageKey).toBe('startup.rendererRecovered.oom');
    });
    const notice = useUIStore.getState().statusNotice!;
    expect(notice.tone).toBe('warning');
    expect(notice.sticky).toBe(true);
    expect(notice.actions).toHaveLength(1);
    notice.actions?.[0]?.onClick();
    expect(restoreSpy).toHaveBeenCalledTimes(1);

    // The sticky notice outlives a restore from Start, which must not add the tabs again.
    useEditorStore.setState({
      tabs: [{ id: 't', name: 'app.ts', language: 'typescript', content: '', isDirty: false }],
    });
    notice.actions?.[0]?.onClick();
    expect(restoreSpy).toHaveBeenCalledTimes(1);
  });

  it('offers no restore when boot already restores the session', async () => {
    consumeRendererRecovery.mockResolvedValueOnce({ reason: 'crashed', crashedAt: 12345 });
    useSettingsStore.setState({ restoreSessionMode: 'always' });
    useSessionStore.setState({
      savedTabs: [{ name: 'app.ts', language: 'typescript', content: 'const x = 1;' }],
      savedActiveIndex: 0,
    });
    render(<Harness />);
    await waitFor(() => expect(useUIStore.getState().statusNotice).not.toBeNull());
    expect(useUIStore.getState().statusNotice?.actions).toBeUndefined();
  });

  it('does nothing when no recovery notice is pending', async () => {
    consumeRendererRecovery.mockResolvedValueOnce(null);
    render(<Harness />);
    await waitFor(() => expect(consumeRendererRecovery).toHaveBeenCalledTimes(1));
    expect(useUIStore.getState().statusNotice).toBeNull();
  });
});
