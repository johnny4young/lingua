/**
 * @vitest-environment jsdom
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import {
  FactoryRecoveryNotice,
  SafeModeRecoveryNotice,
} from '@/components/SafeModeRecoveryNotice';
import { setStagedRowEdits, stagedRowEdits } from '@/runtime/sqlStagedEdits';
import { useEditorStore } from '@/stores/editorStore';
import { useSessionAutoSave } from '@/hooks/useSessionAutoSave';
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
    setStagedRowEdits(null);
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
    render(
      <>
        <SafeModeRecoveryNotice />
        <FactoryRecoveryNotice />
      </>
    );
    expect(screen.queryByTestId('safe-mode-recovery-notice')).toBeNull();
    // Hitting 3 crashes mid-session arms `lingua-factory-mode` for the NEXT boot
    // without popping up FactoryRecoveryNotice over the running session.
    expect(screen.queryByTestId('factory-recovery-notice')).toBeNull();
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

  it('keeps the protected snapshot when the workspace changes after Exit and before the reload', () => {
    setLocationUrl('http://localhost/?safe-mode=1');
    const original = '{"state":{"savedTabs":[{"name":"keep.ts","content":"42"}]},"version":2}';
    localStorage.setItem(SESSION_STORAGE_KEY, original);
    markCrashOnNextBoot();
    quarantineSessionSnapshot();
    useEditorStore.getState().addTab({ id: 'tab-late', name: 'late.ts', language: 'typescript', content: '1' });
    function AutoSaveHarness() {
      useSessionAutoSave(false);
      return <SafeModeRecoveryNotice />;
    }

    render(<AutoSaveHarness />);
    fireEvent.click(screen.getByTestId('safe-mode-exit'));
    act(() => useEditorStore.getState().updateContent('tab-late', '2'));
    window.dispatchEvent(new Event('pagehide'));

    expect(localStorage.getItem(SESSION_STORAGE_KEY)).toBe(original);
    expect(localStorage.getItem('lingua-safe-mode')).toBeNull();
  });

  it('asks for confirmation before exiting safe mode when unsaved tabs are open', () => {
    const loc = setLocationUrl('http://localhost/?safe-mode=1');
    markCrashOnNextBoot();
    quarantineSessionSnapshot();
    useEditorStore.getState().addTab({
      id: 'tab-dirty-1',
      name: 'scratch.ts',
      language: 'typescript',
      content: 'const x = 1;',
    });
    useEditorStore.getState().updateContent('tab-dirty-1', 'const x = 2;');
    expect(useEditorStore.getState().tabs.some(tab => tab.isDirty)).toBe(true);

    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValueOnce(false);
    render(<SafeModeRecoveryNotice />);
    fireEvent.click(screen.getByTestId('safe-mode-exit'));

    expect(confirmSpy).toHaveBeenCalledWith('recovery.safeModeNotice.exitUnsavedConfirm');
    expect(isSafeModeSessionActive()).toBe(true);
    expect(loc.getHref()).toBe('http://localhost/?safe-mode=1');

    confirmSpy.mockReturnValueOnce(true);
    setStagedRowEdits({
      preview: {} as never,
      edits: {} as never,
      count: 2,
    });
    confirmSpy.mockReturnValueOnce(true);
    fireEvent.click(screen.getByTestId('safe-mode-exit'));
    expect(stagedRowEdits()).toBeNull();
    expect(useEditorStore.getState().tabs.some(tab => tab.isDirty)).toBe(false);
    expect(localStorage.getItem('lingua-safe-mode')).toBeNull();
    expect(loc.getHref()).toBe('http://localhost/');
    confirmSpy.mockRestore();
  });

  it('protects the previous session from autosave in factory recovery and restores it on demand', async () => {
    const savedPayload = JSON.stringify({
      state: {
        savedTabs: [
          {
            name: 'prior.ts',
            language: 'typescript',
            content: 'const recovered = true;',
          },
        ],
        savedActiveIndex: 0,
      },
      version: 2,
    });
    localStorage.setItem(SESSION_STORAGE_KEY, savedPayload);
    recordCrash(1_000, 'a');
    recordCrash(2_000, 'b');
    recordCrash(3_000, 'c');
    expect(quarantineSessionSnapshot()).toBe(true);

    // Editing a tab during factory recovery must NOT overwrite lingua-session.
    useEditorStore.getState().addTab({
      name: 'temp.ts',
      language: 'typescript',
      content: 'temporary',
    });
    useSessionStore.getState().saveSession();
    expect(localStorage.getItem(SESSION_STORAGE_KEY)).toBe(savedPayload);

    render(<FactoryRecoveryNotice />);
    expect(screen.getByTestId('factory-recovery-notice')).toBeTruthy();
    fireEvent.click(screen.getByTestId('factory-mode-restore-session'));

    await waitFor(() => {
      expect(screen.queryByTestId('factory-recovery-notice')).toBeNull();
    });
    expect(
      useEditorStore.getState().tabs.some(tab => tab.content === 'const recovered = true;')
    ).toBe(true);
    expect(localStorage.getItem('lingua-factory-mode')).toBeNull();
  });
});
