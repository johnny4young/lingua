/**
 * @vitest-environment jsdom
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { SafeModeRecoveryNotice } from '@/components/SafeModeRecoveryNotice';
import { useEditorStore } from '@/stores/editorStore';
import { clearPendingSessionRestoreSnapshot, useSessionStore } from '@/stores/sessionStore';
import {
  _resetCrashFingerprintsForTests,
  isSafeModeSessionActive,
  markCrashOnNextBoot,
  quarantineSessionSnapshot,
  recordCrash,
  SESSION_QUARANTINE_KEY,
  SESSION_STORAGE_KEY,
} from '@/utils/safeBoot';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
  }),
}));

const initialEditorState = useEditorStore.getState();
const initialSessionState = useSessionStore.getState();

function setLocationUrl(url: string): { reload: ReturnType<typeof vi.fn>; getHref: () => string } {
  let currentHref = url;
  const parsed = new URL(url);
  const reload = vi.fn();
  Object.defineProperty(window, 'location', {
    configurable: true,
    writable: true,
    value: {
      ...window.location,
      get href() {
        return currentHref;
      },
      set href(next: string) {
        currentHref = next;
      },
      search: parsed.search,
      reload,
    },
  });
  return { reload, getHref: () => currentHref };
}

describe('SafeModeRecoveryNotice', () => {
  beforeEach(() => {
    localStorage.clear();
    _resetCrashFingerprintsForTests();
    clearPendingSessionRestoreSnapshot();
    useEditorStore.setState(initialEditorState, true);
    useSessionStore.setState(initialSessionState, true);
    setLocationUrl('http://localhost/');
  });

  afterEach(() => {
    localStorage.clear();
    _resetCrashFingerprintsForTests();
    clearPendingSessionRestoreSnapshot();
    useEditorStore.setState(initialEditorState, true);
    useSessionStore.setState(initialSessionState, true);
    setLocationUrl('http://localhost/');
  });

  it('does not render during normal boot or factory recovery', () => {
    const { unmount } = render(<SafeModeRecoveryNotice />);
    expect(screen.queryByTestId('safe-mode-recovery-notice')).toBeNull();
    unmount();

    recordCrash(1_000, 'a');
    recordCrash(2_000, 'b');
    recordCrash(3_000, 'c');
    render(<SafeModeRecoveryNotice />);
    expect(screen.queryByTestId('safe-mode-recovery-notice')).toBeNull();
  });

  it('renders in safe mode and restores quarantined untitled tab content on click', async () => {
    const savedPayload = JSON.stringify({
      state: {
        savedTabs: [
          {
            name: 'draft.ts',
            language: 'typescript',
            content: 'const preserved = 42;',
          },
        ],
        savedActiveIndex: 0,
      },
      version: 2,
    });
    localStorage.setItem(SESSION_STORAGE_KEY, savedPayload);
    markCrashOnNextBoot();
    expect(quarantineSessionSnapshot()).toBe(true);
    expect(localStorage.getItem(SESSION_QUARANTINE_KEY)).toBe(savedPayload);

    render(<SafeModeRecoveryNotice />);
    expect(screen.getByTestId('safe-mode-recovery-notice')).toBeTruthy();

    fireEvent.click(screen.getByTestId('safe-mode-restore-session'));

    await waitFor(() => {
      expect(screen.queryByTestId('safe-mode-recovery-notice')).toBeNull();
    });
    expect(useEditorStore.getState().tabs.some(tab => tab.content === 'const preserved = 42;')).toBe(
      true
    );
    expect(localStorage.getItem(SESSION_QUARANTINE_KEY)).toBeNull();
    expect(localStorage.getItem('lingua-safe-mode')).toBeNull();
  });

  it('ends safe mode when the session is restored from the palette or Start', async () => {
    const tab = (name: string) => ({ name, language: 'typescript', content: `// ${name}` });
    localStorage.setItem(
      SESSION_STORAGE_KEY,
      JSON.stringify({
        state: { savedTabs: [tab('a.ts'), tab('b.ts')], savedActiveIndex: 0 },
        version: 2,
      })
    );
    markCrashOnNextBoot();
    quarantineSessionSnapshot();
    render(<SafeModeRecoveryNotice />);

    // One reopened tab leaves the rest only in the backup, so safe mode stays.
    await act(() => useSessionStore.getState().restoreSession({ only: 0 }));
    expect(isSafeModeSessionActive()).toBe(true);
    expect(localStorage.getItem(SESSION_QUARANTINE_KEY)).not.toBeNull();

    await act(() => useSessionStore.getState().restoreSession());
    expect(useEditorStore.getState().tabs.map(({ name }) => name)).toEqual(['a.ts', 'b.ts']);
    expect(isSafeModeSessionActive()).toBe(false);
    expect(screen.queryByTestId('safe-mode-recovery-notice')).toBeNull();
  });

  it('exits safe mode by clearing markers and removing ?safe-mode=1', () => {
    const loc = setLocationUrl('http://localhost/?safe-mode=1&foo=bar');
    quarantineSessionSnapshot();

    render(<SafeModeRecoveryNotice />);
    fireEvent.click(screen.getByTestId('safe-mode-exit'));

    expect(localStorage.getItem('lingua-safe-mode')).toBeNull();
    expect(loc.getHref()).toBe('http://localhost/?foo=bar');
  });
});
