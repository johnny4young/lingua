import { StrictMode } from 'react';
import { act, renderHook, waitFor } from '@testing-library/react';
import i18next from 'i18next';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { initI18n } from '@/i18n';
import { takePendingClipboardApply, useClipboardOnFocus } from '@/hooks/useClipboardOnFocus';
import { useGlobalShortcuts, type AppOverlay } from '@/hooks/useGlobalShortcuts';
import { setActiveEditor } from '@/runtime/editorAccess';
import { setActiveDebugWorker } from '@/runtime/debuggerWorkerBridge';
import { useEditorStore } from '@/stores/editorStore';
import { useDebuggerStore } from '@/stores/debuggerStore';
import { useSettingsStore } from '@/stores/settingsStore';
import { useUIStore } from '@/stores/uiStore';
import { useUtilityOutputStore } from '@/stores/utilityOutputStore';
import { useLicenseStore } from '@/stores/licenseStore';

interface HarnessOptions {
  overlay?: AppOverlay;
}

function renderShortcuts(options: HarnessOptions = {}) {
  const calls = {
    run: vi.fn(),
    stop: vi.fn(),
    saveActiveTab: vi.fn(),
    saveActiveTabAs: vi.fn(),
    openFileFromDisk: vi.fn(),
    closeActiveTab: vi.fn(),
    toggleSidebar: vi.fn(),
    toggleConsole: vi.fn(),
    toggleOverlay: vi.fn(),
    openDeveloperUtilities: vi.fn(),
    closeOverlay: vi.fn(),
    cycleRuntimeMode: vi.fn(),
    cycleWorkflowMode: vi.fn(),
    toggleRecentRunsPopover: vi.fn(),
    toggleCompareWithSnapshot: vi.fn(),
    toggleVariableInspector: vi.fn(),
    toggleStdinPanel: vi.fn(),
    exportLatestCapsule: vi.fn(),
    copyShareLink: vi.fn(),
    replayOnboarding: vi.fn(),
    showDependenciesPanel: vi.fn(),
    resetFloatingPositions: vi.fn(),
    toggleVariableInspectorSurface: vi.fn(),
    openImportOverlay: vi.fn(),
    exportProjectBundle: vi.fn(),
    openRecipesOverlay: vi.fn(),
  };

  renderHook(() =>
    useGlobalShortcuts({
      isRunning: false,
      overlay: options.overlay ?? 'none',
      ...calls,
    })
  );

  return calls;
}

function dispatchKeyDown(init: KeyboardEventInit & { key: string }) {
  let event!: KeyboardEvent;
  act(() => {
    event = new KeyboardEvent('keydown', {
      bubbles: true,
      cancelable: true,
      ...init,
    });
    window.dispatchEvent(event);
  });
  return event;
}

function mockClipboardRead(value: string) {
  const readText = vi.fn().mockResolvedValue(value);
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { readText },
  });
  return readText;
}

function setFreeTier() {
  useLicenseStore.setState({ token: null, status: { kind: 'free' }, lastVerifiedAt: null });
}

function setProTier() {
  useLicenseStore.setState({
    token: 'test.token',
    status: {
      kind: 'active',
      verification: {
        ok: true,
        state: 'active',
        supportWindowEndsAt: Date.now() + 86_400_000,
        payload: {
          productId: 'lingua-desktop',
          tier: 'pro',
          issuedTo: 'shortcuts@example.com',
          issuedAt: new Date().toISOString(),
          supportWindowEndsAt: new Date(Date.now() + 86_400_000).toISOString(),
          entitlements: [],
        },
      },
    },
    lastVerifiedAt: Date.now(),
  });
}

describe('useGlobalShortcuts', () => {
  beforeEach(() => {
    useSettingsStore.getState().resetShortcutOverrides();
    useDebuggerStore.setState({
      breakpoints: {},
      breakpointOrder: [],
      watches: [],
      session: null,
      pausedFrame: null,
    });
    useEditorStore.setState({
      tabs: [],
      activeTabId: null,
      pendingReveal: null,
    });
    setActiveEditor(null);
    setActiveDebugWorker(null);
    useUtilityOutputStore.getState().clearProvider();
    useUIStore.setState({ statusNotice: null });
    Object.defineProperty(window.navigator, 'platform', {
      configurable: true,
      value: 'Win32',
    });
  });

  it('dispatches the catalog default for toggle-sidebar (Mod+B)', () => {
    const calls = renderShortcuts();
    dispatchKeyDown({ key: 'b', ctrlKey: true });
    expect(calls.toggleSidebar).toHaveBeenCalledTimes(1);
  });

  it('routes a rebound combo to the correct action and skips the old one', () => {
    // `Mod+Shift+U` is a free combo in the production catalog —
    // verified by `tests/data/keyboardShortcuts.test.ts`. The earlier
    // choice was `Mod+Shift+J` but that went to
    // `view-show-dependencies`; the follow-up `Mod+Shift+Y` was taken
    // by the capsule import overlay. U remains free, so
    // first-match-wins iteration in `useGlobalShortcuts` still routes
    // the overridden combo to the right action.
    useSettingsStore
      .getState()
      .setShortcutOverride('view-toggle-sidebar', [{ tokens: ['Mod', 'Shift', 'U'] }]);

    const calls = renderShortcuts();

    dispatchKeyDown({ key: 'b', ctrlKey: true });
    expect(calls.toggleSidebar).not.toHaveBeenCalled();

    dispatchKeyDown({ key: 'u', ctrlKey: true, shiftKey: true });
    expect(calls.toggleSidebar).toHaveBeenCalledTimes(1);
  });

  it('opens Developer Utilities from Mod+K', () => {
    const calls = renderShortcuts();
    dispatchKeyDown({ key: 'k', ctrlKey: true });
    expect(calls.openDeveloperUtilities).toHaveBeenCalledTimes(1);
    expect(calls.toggleOverlay).not.toHaveBeenCalledWith('utilities');
  });

  it('toggles Recent Runs from Mod+Alt+H', () => {
    // Moved from Mod+Shift+H to Mod+Alt+H so the
    // VSCode-parity Mod+Shift+H binding can map to project-replace.
    const calls = renderShortcuts();
    dispatchKeyDown({ key: 'h', ctrlKey: true, altKey: true });
    expect(calls.toggleRecentRunsPopover).toHaveBeenCalledTimes(1);
  });

  it('opens Project Replace from Mod+Shift+H', () => {
    // VSCode-parity binding for replace-in-files.
    const calls = renderShortcuts();
    dispatchKeyDown({ key: 'h', ctrlKey: true, shiftKey: true });
    expect(calls.toggleOverlay).toHaveBeenCalledWith('replace');
  });

  // The new Stdin / floating-position shortcuts
  // ship with FloatingActionPill + StdinInputPanel; tests guard the
  // dispatch path so a future override change can't silently strip
  // the binding.
  it('toggles the Stdin panel from Mod+Shift+E', () => {
    const calls = renderShortcuts();
    dispatchKeyDown({ key: 'e', ctrlKey: true, shiftKey: true });
    expect(calls.toggleStdinPanel).toHaveBeenCalledTimes(1);
  });

  it('exports the latest run capsule from Mod+Shift+X', () => {
    const calls = renderShortcuts();
    dispatchKeyDown({ key: 'x', ctrlKey: true, shiftKey: true });
    expect(calls.exportLatestCapsule).toHaveBeenCalledTimes(1);
  });

  it('resets floating positions from Mod+Shift+0', () => {
    const calls = renderShortcuts();
    dispatchKeyDown({ key: '0', ctrlKey: true, shiftKey: true });
    expect(calls.resetFloatingPositions).toHaveBeenCalledTimes(1);
  });

  it('toggles the variable inspector surface from Mod+Alt+V', () => {
    const calls = renderShortcuts();
    dispatchKeyDown({ key: 'v', ctrlKey: true, altKey: true });
    expect(calls.toggleVariableInspectorSurface).toHaveBeenCalledTimes(1);
  });

  it('opens the Import overlay from Mod+Alt+I', () => {
    const calls = renderShortcuts();
    dispatchKeyDown({ key: 'i', ctrlKey: true, altKey: true });
    expect(calls.openImportOverlay).toHaveBeenCalledTimes(1);
  });

  it('exports the current project bundle from Mod+Alt+E', () => {
    const calls = renderShortcuts();
    dispatchKeyDown({ key: 'e', ctrlKey: true, altKey: true });
    expect(calls.exportProjectBundle).toHaveBeenCalledTimes(1);
  });

  it('opens the Recipes overlay from Mod+Alt+L', () => {
    const calls = renderShortcuts();
    dispatchKeyDown({ key: 'l', ctrlKey: true, altKey: true });
    expect(calls.openRecipesOverlay).toHaveBeenCalledTimes(1);
  });

  it('includes the active utility shortcut in copy success notices', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(window.navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });
    // Mod+Alt+C is now the default capsule-browse
    // binding (`overlay-capsule-list`), so this fixture's "free combo"
    // moved to Mod+Alt+J to keep exercising a custom override without a
    // catalog collision (same precedent as the Mod+Shift+Y→U
    // move).
    useSettingsStore
      .getState()
      .setShortcutOverride('utility-copy-output', [{ tokens: ['Mod', 'Alt', 'J'] }]);
    useUtilityOutputStore.getState().setProvider(() => 'copied text');

    renderShortcuts();
    dispatchKeyDown({ key: 'j', ctrlKey: true, altKey: true });

    await waitFor(() => expect(writeText).toHaveBeenCalledWith('copied text'));
    expect(useUIStore.getState().statusNotice).toMatchObject({
      tone: 'success',
      messageKey: 'utilities.toast.copyOutputSuccess',
      values: { shortcut: 'Ctrl+Alt+J' },
    });
  });

  it('only fires closeOverlay on Escape when an overlay is open', () => {
    const closed = renderShortcuts({ overlay: 'none' });
    dispatchKeyDown({ key: 'Escape' });
    expect(closed.closeOverlay).not.toHaveBeenCalled();

    const open = renderShortcuts({ overlay: 'settings' });
    dispatchKeyDown({ key: 'Escape' });
    expect(open.closeOverlay).toHaveBeenCalledTimes(1);
  });

  it('does not steal debugger function keys when no paused session exists', () => {
    renderShortcuts();
    const event = dispatchKeyDown({ key: 'F5' });
    expect(event.defaultPrevented).toBe(false);
  });

  it('routes debugger function keys only while paused', () => {
    const postMessage = vi.fn();
    setActiveDebugWorker({ postMessage } as unknown as Worker);
    useDebuggerStore.setState({
      session: { runtime: 'js', tabId: 'tab-1', attachedAt: 1 },
      pausedFrame: {
        tabId: 'tab-1',
        line: 2,
        reason: 'user-breakpoint',
        locals: {},
        callStack: [],
        watchResults: {},
      },
    });

    renderShortcuts();
    const event = dispatchKeyDown({ key: 'F10' });

    expect(event.defaultPrevented).toBe(true);
    expect(postMessage).toHaveBeenCalledWith({ type: 'step', mode: 'over' });
    expect(useDebuggerStore.getState().pausedFrame).toBeNull();
  });

  it('toggles a breakpoint from Mod+Shift+B only on debugger-capable languages', () => {
    useEditorStore.setState({
      tabs: [
        {
          id: 'tab-js',
          name: 'untitled.js',
          language: 'javascript',
          content: 'console.log(1);',
          isDirty: false,
        },
      ],
      activeTabId: 'tab-js',
    });
    setActiveEditor({
      getPosition: () => ({ lineNumber: 3, column: 1 }),
    } as never);

    renderShortcuts();
    const event = dispatchKeyDown({ key: 'b', ctrlKey: true, shiftKey: true });

    expect(event.defaultPrevented).toBe(true);
    expect(useDebuggerStore.getState().breakpoints['tab-js:3']).toMatchObject({
      tabId: 'tab-js',
      line: 3,
    });
  });

  it('does not steal Mod+Shift+B or create breakpoints on unsupported languages', () => {
    useEditorStore.setState({
      tabs: [
        {
          id: 'tab-ruby',
          name: 'untitled.rb',
          language: 'ruby',
          content: 'puts 1',
          isDirty: false,
        },
      ],
      activeTabId: 'tab-ruby',
    });
    setActiveEditor({
      getPosition: () => ({ lineNumber: 2, column: 1 }),
    } as never);

    renderShortcuts();
    const event = dispatchKeyDown({ key: 'b', ctrlKey: true, shiftKey: true });

    expect(event.defaultPrevented).toBe(false);
    expect(useDebuggerStore.getState().breakpoints).toEqual({});
  });
});

describe('useClipboardOnFocus', () => {
  beforeEach(async () => {
    initI18n('en');
    await i18next.changeLanguage('en');
    useSettingsStore.setState({ utilitiesClipboardOnFocusConsent: 'granted' }, false);
    useUIStore.setState({ statusNotice: null });
    setProTier();
    takePendingClipboardApply();
  });

  it('does not read the clipboard when the toolbar has no apply target setter', async () => {
    const readText = mockClipboardRead('Lingua');

    renderHook(() => useClipboardOnFocus('hash', () => true, vi.fn(), { enabled: false }));

    await Promise.resolve();
    expect(readText).not.toHaveBeenCalled();
    expect(takePendingClipboardApply()).toBeNull();
  });

  it('does not read the clipboard on Free even with stale granted consent', async () => {
    setFreeTier();
    const readText = mockClipboardRead('{"a":1}');

    renderHook(() => useClipboardOnFocus('json', () => true, vi.fn()));

    await Promise.resolve();
    expect(readText).not.toHaveBeenCalled();
    expect(useUIStore.getState().statusNotice).toBeNull();
    expect(takePendingClipboardApply()).toBeNull();
  });

  it('exposes a pending clipboard apply while mounted', async () => {
    mockClipboardRead('{"a":1}');
    const applyClipboardValue = vi.fn();

    renderHook(() =>
      useClipboardOnFocus('json', value => value.startsWith('{'), applyClipboardValue)
    );

    await waitFor(() => {
      expect(useUIStore.getState().statusNotice).toMatchObject({
        tone: 'info',
        messageKey: 'utilities.toast.clipboardDetected',
      });
    });

    const pending = takePendingClipboardApply();
    expect(pending).toMatchObject({
      utilityId: 'json',
      value: '{"a":1}',
    });
    pending?.applyClipboardValue(pending.value);
    expect(applyClipboardValue).toHaveBeenCalledWith('{"a":1}');
  });

  it('clears stale pending clipboard values on unmount', async () => {
    mockClipboardRead('{"stale":true}');
    const applyClipboardValue = vi.fn();

    const { unmount } = renderHook(() =>
      useClipboardOnFocus('json', value => value.startsWith('{'), applyClipboardValue)
    );

    await waitFor(() => {
      expect(useUIStore.getState().statusNotice?.messageKey).toBe(
        'utilities.toast.clipboardDetected'
      );
    });

    unmount();

    expect(takePendingClipboardApply()).toBeNull();
  });

  it('re-evaluates the clipboard when utilityId changes', async () => {
    const readText = vi
      .fn<() => Promise<string>>()
      .mockResolvedValueOnce('{"a":1}')
      .mockResolvedValueOnce('aGVsbG8=');
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { readText },
    });
    const apply = vi.fn();

    const { rerender } = renderHook(
      ({ utilityId }: { utilityId: 'json' | 'base64' }) =>
        useClipboardOnFocus(utilityId, () => true, apply),
      { initialProps: { utilityId: 'json' as const } }
    );

    await waitFor(() => expect(readText).toHaveBeenCalledTimes(1));
    expect(takePendingClipboardApply()?.utilityId).toBe('json');

    rerender({ utilityId: 'base64' });

    await waitFor(() => expect(readText).toHaveBeenCalledTimes(2));
    const pending = takePendingClipboardApply();
    expect(pending).toMatchObject({
      utilityId: 'base64',
      value: 'aGVsbG8=',
    });
    expect(Object.keys(pending!).sort()).toEqual(['applyClipboardValue', 'utilityId', 'value']);
  });

  it('re-arms after enabled toggles true -> false -> true', async () => {
    const readText = mockClipboardRead('{"a":1}');
    const apply = vi.fn();

    const { rerender } = renderHook(
      ({ enabled }: { enabled: boolean }) =>
        useClipboardOnFocus('json', value => value.startsWith('{'), apply, { enabled }),
      { initialProps: { enabled: true } }
    );

    await waitFor(() => expect(readText).toHaveBeenCalledTimes(1));
    expect(takePendingClipboardApply()?.value).toBe('{"a":1}');

    rerender({ enabled: false });
    rerender({ enabled: true });

    await waitFor(() => expect(readText).toHaveBeenCalledTimes(2));
    expect(takePendingClipboardApply()?.value).toBe('{"a":1}');
  });

  it('does not re-trigger or cancel when inline detect/apply callbacks change identity', async () => {
    const readText = mockClipboardRead('{"a":1}');
    const apply1 = vi.fn();
    const apply2 = vi.fn();

    const { rerender } = renderHook(
      ({ apply }: { apply: (v: string) => void }) =>
        useClipboardOnFocus('json', value => value.startsWith('{'), apply),
      { initialProps: { apply: apply1 } }
    );

    await waitFor(() => expect(readText).toHaveBeenCalledTimes(1));
    rerender({ apply: apply2 });

    await Promise.resolve();
    expect(readText).toHaveBeenCalledTimes(1);
    const pending = takePendingClipboardApply();
    expect(pending).not.toBeNull();
    pending?.applyClipboardValue(pending.value);
    expect(apply2).toHaveBeenCalledWith('{"a":1}');
    expect(apply1).not.toHaveBeenCalled();
  });

  it('recovers when StrictMode cleans up before readFromClipboard resolves', async () => {
    let resolveFirst!: (value: string) => void;
    const readText = vi
      .fn<() => Promise<string>>()
      .mockImplementationOnce(
        () =>
          new Promise<string>(resolve => {
            resolveFirst = resolve;
          })
      )
      .mockResolvedValueOnce('{"fresh":true}');
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { readText },
    });
    const apply = vi.fn();

    const { rerender } = renderHook(
      ({ enabled }: { enabled: boolean }) =>
        useClipboardOnFocus('json', value => value.startsWith('{'), apply, { enabled }),
      { initialProps: { enabled: true } }
    );

    expect(readText).toHaveBeenCalledTimes(1);
    // Simulate cleanup before the first promise settles, then remount.
    rerender({ enabled: false });
    rerender({ enabled: true });
    resolveFirst('{"stale":true}');

    await waitFor(() => expect(readText).toHaveBeenCalledTimes(2));
    await waitFor(() => {
      expect(takePendingClipboardApply()).toMatchObject({
        utilityId: 'json',
        value: '{"fresh":true}',
      });
    });
  });

  it('reads cleanly under React StrictMode double-mount when first read settles after cleanup', async () => {
    let resolveFirst!: (value: string) => void;
    const readText = vi
      .fn<() => Promise<string>>()
      .mockImplementationOnce(
        () =>
          new Promise<string>(resolve => {
            resolveFirst = resolve;
          })
      )
      .mockResolvedValueOnce('{"strict":true}');
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { readText },
    });

    renderHook(() => useClipboardOnFocus('json', value => value.startsWith('{'), vi.fn()), {
      wrapper: StrictMode,
    });

    resolveFirst('{"discarded":true}');

    await waitFor(() => expect(readText).toHaveBeenCalledTimes(2));
    await waitFor(() => {
      expect(takePendingClipboardApply()).toMatchObject({
        utilityId: 'json',
        value: '{"strict":true}',
      });
    });
  });

  it('drops a pending value when consent is revoked before Apply', async () => {
    const readText = mockClipboardRead('{"revoked":true}');
    renderHook(() => useClipboardOnFocus('json', () => true, vi.fn()));
    await waitFor(() => expect(readText).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(useUIStore.getState().statusNotice).not.toBeNull());

    useSettingsStore.setState({ utilitiesClipboardOnFocusConsent: 'declined' }, false);
    expect(takePendingClipboardApply()).toBeNull();
  });

  it('re-reads when returning to a previous utilityId after consent was temporarily revoked', async () => {
    const readText = mockClipboardRead('{"regranted":true}');

    const { rerender } = renderHook(
      ({ utilityId }: { utilityId: 'json' | 'base64' }) =>
        useClipboardOnFocus(utilityId, () => true, vi.fn()),
      { initialProps: { utilityId: 'json' as const } }
    );
    await waitFor(() => expect(readText).toHaveBeenCalledTimes(1));
    takePendingClipboardApply();

    // Revoke consent and switch away, then re-grant and switch back.
    useSettingsStore.setState({ utilitiesClipboardOnFocusConsent: 'declined' }, false);
    rerender({ utilityId: 'base64' });
    await Promise.resolve();
    expect(readText).toHaveBeenCalledTimes(1);

    useSettingsStore.setState({ utilitiesClipboardOnFocusConsent: 'granted' }, false);
    rerender({ utilityId: 'json' });
    await waitFor(() => expect(readText).toHaveBeenCalledTimes(2));
    expect(takePendingClipboardApply()).toMatchObject({
      utilityId: 'json',
      value: '{"regranted":true}',
    });
  });
});
