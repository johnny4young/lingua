import { setSandboxDocument } from '../../src/renderer/runtime/sandboxDocument';
/**
 * BrowserPreviewPanel surface tests.
 *
 * Covers:
 *
 *   - The iframe element registers with the bridge on mount + the
 *     ref clears on unmount (the runner's only handle).
 *   - The empty-state overlay renders when the active tab is not
 *     JS/TS or its runtimeMode is not `browser-preview`.
 *   - The inspect button is wired through `window.open` for the
 *     web build; a refused popup surfaces the
 *     `browserPreview.inspect.blocked` error.
 *   - Status text reflects `isManualRunning` / `error` states.
 *   - Spanish locale renders the localized panel copy.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import i18next from 'i18next';
import { BrowserPreviewPanel } from '@/components/BrowserPreview/BrowserPreviewPanel';
import { BrowserPreviewRunner } from '@/runners/browserPreview';
import { useEditorStore } from '@/stores/editorStore';
import { useResultStore } from '@/stores/resultStore';
import { useSettingsStore } from '@/stores/settingsStore';
import { useUIStore } from '@/stores/uiStore';
import {
  getActiveBrowserPreviewIframe,
  _resetBrowserPreviewBridgeForTesting,
} from '@/runtime/browserPreviewBridge';
import type { FileTab } from '@/types';

function seedActiveTab(overrides: Partial<FileTab> = {}): void {
  const tab: FileTab = {
    id: 'tab-1',
    name: 'index.js',
    language: 'javascript',
    content: '',
    isDirty: false,
    runtimeMode: 'browser-preview',
    ...overrides,
  };
  useEditorStore.setState({
    tabs: [tab],
    activeTabId: tab.id,
  });
}

describe('BrowserPreviewPanel', () => {
  const initialEditor = useEditorStore.getState();
  const initialResult = useResultStore.getState();
  const initialSettings = useSettingsStore.getState();
  const initialUI = useUIStore.getState();

  beforeEach(async () => {
    _resetBrowserPreviewBridgeForTesting();
    useEditorStore.setState(initialEditor, true);
    useResultStore.setState(initialResult, true);
    useSettingsStore.setState(initialSettings, true);
    useUIStore.setState(initialUI, true);
    await i18next.changeLanguage('en');
  });

  afterEach(async () => {
    cleanup();
    _resetBrowserPreviewBridgeForTesting();
    useEditorStore.setState(initialEditor, true);
    useResultStore.setState(initialResult, true);
    useSettingsStore.setState(initialSettings, true);
    useUIStore.setState(initialUI, true);
    await i18next.changeLanguage('en');
    vi.restoreAllMocks();
  });

  it('registers the iframe ref with the bridge on mount', () => {
    seedActiveTab();
    render(<BrowserPreviewPanel />);
    const iframe = screen.getByTestId('browser-preview-iframe');
    expect(getActiveBrowserPreviewIframe()).toBe(iframe);
  });

  it('clears the bridge registration on unmount', () => {
    seedActiveTab();
    const { unmount } = render(<BrowserPreviewPanel />);
    expect(getActiveBrowserPreviewIframe()).not.toBeNull();
    unmount();
    expect(getActiveBrowserPreviewIframe()).toBeNull();
  });

  it('stops a run still writing into the panel when it unmounts', async () => {
    seedActiveTab();
    const { unmount } = render(<BrowserPreviewPanel />);
    const runner = new BrowserPreviewRunner();
    await runner.init();
    const pending = runner.execute('while (true) {}', { timeout: 30_000 });
    unmount();
    await expect(pending).resolves.toMatchObject({ kind: 'stopped', cancelled: true });
  });

  it('hides the empty-state overlay when active tab is JS/TS in browser-preview mode', () => {
    seedActiveTab({ language: 'javascript', runtimeMode: 'browser-preview' });
    render(<BrowserPreviewPanel />);
    expect(screen.queryByTestId('browser-preview-empty-overlay')).toBeNull();
  });

  it('shows the empty-state overlay for non-JS/TS tabs', () => {
    seedActiveTab({ language: 'python', runtimeMode: undefined });
    render(<BrowserPreviewPanel />);
    expect(screen.queryByTestId('browser-preview-empty-overlay')).not.toBeNull();
  });

  it('shows the empty-state overlay when JS/TS tab is in Worker mode', () => {
    seedActiveTab({ language: 'javascript', runtimeMode: 'worker' });
    render(<BrowserPreviewPanel />);
    expect(screen.queryByTestId('browser-preview-empty-overlay')).not.toBeNull();
  });

  it('renders the running status when a manual run is in flight', () => {
    seedActiveTab();
    useResultStore.setState({ ...useResultStore.getState(), isManualRunning: true });
    render(<BrowserPreviewPanel />);
    const status = screen.getByTestId('browser-preview-status');
    expect(status.textContent).toMatch(/running/i);
  });

  it('renders the live-refresh status and effective interval', () => {
    seedActiveTab();
    useResultStore.setState({ ...useResultStore.getState(), isAutoRunning: true });
    render(<BrowserPreviewPanel />);

    expect(screen.getByTestId('browser-preview-status').textContent).toMatch(
      /refreshing/i
    );
    expect(
      screen.getByTestId('browser-preview-auto-refresh-status').textContent
    ).toMatch(/300 ms/i);
  });

  it('shows a first-line Off override in the footer', () => {
    seedActiveTab({
      content: '// @preview-refresh off\ndocument.body.textContent = "manual";',
    });
    render(<BrowserPreviewPanel />);

    expect(
      screen.getByTestId('browser-preview-auto-refresh-status').textContent
    ).toMatch(/off/i);
  });

  it('renders the runtime-error status when the store carries an error', () => {
    seedActiveTab();
    useResultStore.setState({
      ...useResultStore.getState(),
      error: 'boom',
      isManualRunning: false,
    });
    render(<BrowserPreviewPanel />);
    const status = screen.getByTestId('browser-preview-status');
    expect(status.textContent).toMatch(/surfaced an error/i);
  });

  it('offers a direct, focus-preserving console path after a preview error', async () => {
    seedActiveTab();
    useResultStore.setState({ ...useResultStore.getState(), error: { message: 'boom' } });
    render(
      <>
        <button id="bottom-panel-console-tab" type="button">Console tab</button>
        <BrowserPreviewPanel />
      </>
    );
    const alert = screen.getByRole('alert');
    expect(alert.textContent).toContain('Preview failed');
    await userEvent.click(screen.getByTestId('browser-preview-view-console'));
    expect(useUIStore.getState().activeBottomPanel).toBe('console');
    expect(document.activeElement).toBe(screen.getByText('Console tab'));
    useResultStore.setState({ ...useResultStore.getState(), error: null });
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
  });

  it('opens a sandboxed about:blank popup using lingua-sandbox handshake when the inspect button is clicked', async () => {
    seedActiveTab();
    render(<BrowserPreviewPanel />);
    const iframe = screen.getByTestId('browser-preview-iframe') as HTMLIFrameElement;
    setSandboxDocument(iframe, '<!DOCTYPE html><html><body><h1>hi</h1></body></html>');

    const popupDoc = document.implementation.createHTMLDocument('');
    const written: string[] = [];
    vi.spyOn(popupDoc, 'open').mockImplementation(() => popupDoc);
    vi.spyOn(popupDoc, 'write').mockImplementation((markup: string) => {
      written.push(markup);
    });
    vi.spyOn(popupDoc, 'close').mockImplementation(() => {});

    const popupListeners = new Map<string, Set<EventListener>>();
    const fakeWin = {
      closed: false,
      opener: window,
      document: popupDoc,
      addEventListener: vi.fn((type: string, cb: EventListener) => {
        if (!popupListeners.has(type)) popupListeners.set(type, new Set());
        popupListeners.get(type)!.add(cb);
      }),
      removeEventListener: vi.fn((type: string, cb: EventListener) => {
        popupListeners.get(type)?.delete(cb);
      }),
    } as unknown as Window;
    const openSpy = vi.spyOn(window, 'open').mockReturnValue(fakeWin);

    await userEvent.click(screen.getByTestId('browser-preview-inspect-button'));
    expect(openSpy).toHaveBeenCalledWith('about:blank', '_blank');
    expect(fakeWin.opener).toBeNull();
    expect(written.join('')).toContain("default-src 'none'; style-src 'unsafe-inline'; frame-src 'self'");
    const mountedIframe = popupDoc.body.querySelector('iframe');
    expect(mountedIframe).not.toBeNull();
    expect(mountedIframe?.getAttribute('sandbox')).toBe('allow-scripts');
    expect(mountedIframe?.getAttribute('srcdoc')).toBeNull();
    const srcUrl = new URL(mountedIframe?.src ?? '');
    const token = srcUrl.searchParams.get('load');
    expect(token).toBeTruthy();

    // Simulate the sandboxed iframe completing its ready handshake with the popup window.
    const postMessage = vi.fn();
    Object.defineProperty(mountedIframe!, 'contentWindow', {
      configurable: true,
      value: { postMessage },
    });
    const messageListeners = [...(popupListeners.get('message') ?? [])];
    expect(messageListeners).toHaveLength(1);
    messageListeners[0]!({
      source: mountedIframe!.contentWindow,
      origin: 'null',
      data: { type: 'lingua-sandbox-ready', token },
    } as unknown as Event);
    expect(postMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'lingua-sandbox-document',
        token,
        html: expect.stringContaining('<h1>hi</h1>'),
      }),
      '*'
    );
    expect(screen.queryByTestId('browser-preview-inspect-error')).toBeNull();
  });

  it('shows the inspect button on web and hides it in the Electron desktop shell', () => {
    seedActiveTab();
    const originalLingua = (window as { lingua?: unknown }).lingua;
    try {
      (window as { lingua?: unknown }).lingua = { platform: 'web' };
      const { unmount } = render(<BrowserPreviewPanel />);
      expect(screen.queryByTestId('browser-preview-inspect-button')).not.toBeNull();
      unmount();

      (window as { lingua?: unknown }).lingua = { platform: 'darwin' };
      render(<BrowserPreviewPanel />);
      expect(screen.queryByTestId('browser-preview-inspect-button')).toBeNull();
    } finally {
      if (originalLingua === undefined) {
        delete (window as { lingua?: unknown }).lingua;
      } else {
        (window as { lingua?: unknown }).lingua = originalLingua;
      }
    }
  });

  it('surfaces the blocked-popup error when window.open returns null', async () => {
    seedActiveTab();
    render(<BrowserPreviewPanel />);
    const iframe = screen.getByTestId('browser-preview-iframe') as HTMLIFrameElement;
    setSandboxDocument(iframe, '<!DOCTYPE html><html><body></body></html>');

    vi.spyOn(window, 'open').mockReturnValue(null);

    await userEvent.click(screen.getByTestId('browser-preview-inspect-button'));
    expect(screen.queryByTestId('browser-preview-inspect-error')).not.toBeNull();
  });

  it('renders Spanish copy when the locale is es', async () => {
    seedActiveTab();
    await i18next.changeLanguage('es');
    render(<BrowserPreviewPanel />);
    // Multiple elements carry the localized phrase (title +
    // description). Confirm at least one survives the locale flip.
    const matches = screen.getAllByText(/Vista previa del navegador/i);
    expect(matches.length).toBeGreaterThan(0);
  });
});
