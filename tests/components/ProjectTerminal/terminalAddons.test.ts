import { describe, expect, it, vi } from 'vitest';
import type { Terminal } from '@xterm/xterm';
import { ClipboardAddon } from '@xterm/addon-clipboard';
import { Unicode11Addon } from '@xterm/addon-unicode11';
import { WebLinksAddon } from '@xterm/addon-web-links';
import {
  MAX_TERMINAL_CLIPBOARD_CHARS,
  attachProjectTerminalSearch,
  attachProjectTerminalWebgl,
  createLinkOpener,
  createWriteOnlyClipboardProvider,
  isLinkActivation,
  isValidTerminalRegex,
  loadProjectTerminalAddons,
} from '../../../src/renderer/components/ProjectTerminal/terminalAddons';
import type { ISearchResultChangeEvent, SearchAddon } from '@xterm/addon-search';
import type { WebglAddon } from '@xterm/addon-webgl';

const SYSTEM = 'c' as Parameters<ReturnType<typeof createWriteOnlyClipboardProvider>['readText']>[0];
const PRIMARY = 'p' as typeof SYSTEM;
const asSelection = (value: string) => value as typeof SYSTEM;

function click(modifiers: Partial<Pick<MouseEvent, 'metaKey' | 'ctrlKey'>> = {}): MouseEvent {
  return new MouseEvent('click', { cancelable: true, ...modifiers });
}

describe('isLinkActivation', () => {
  it('needs Cmd on macOS and Ctrl elsewhere', () => {
    expect(isLinkActivation(click({ metaKey: true }), true)).toBe(true);
    expect(isLinkActivation(click({ ctrlKey: true }), true)).toBe(false);
    expect(isLinkActivation(click({ ctrlKey: true }), false)).toBe(true);
    expect(isLinkActivation(click({ metaKey: true }), false)).toBe(false);
    expect(isLinkActivation(click(), true)).toBe(false);
    expect(isLinkActivation(click(), false)).toBe(false);
  });
});

describe('createLinkOpener', () => {
  it('opens through the host only on a modified click', () => {
    const openExternal = vi.fn(async () => true);
    const open = createLinkOpener({ isMac: true, openExternal });

    open(click(), 'https://example.com');
    expect(openExternal).not.toHaveBeenCalled();

    const event = click({ metaKey: true });
    open(event, 'http://localhost:5173/');
    expect(openExternal).toHaveBeenCalledWith('http://localhost:5173/');
    expect(event.defaultPrevented).toBe(true);
  });

  it('swallows a refused or failed open', async () => {
    const openExternal = vi.fn(() => Promise.reject(new Error('denied')));
    const open = createLinkOpener({ isMac: false, openExternal });
    open(click({ ctrlKey: true }), 'https://example.com');
    await Promise.resolve();
    expect(openExternal).toHaveBeenCalledOnce();
  });
});

describe('createWriteOnlyClipboardProvider', () => {
  it('never reads the clipboard', () => {
    const provider = createWriteOnlyClipboardProvider({ isMac: true });
    expect(provider.readText(SYSTEM)).toBe('');
  });

  it('writes the system selection within the size cap', async () => {
    const writeClipboard = vi.fn(async () => undefined);
    const provider = createWriteOnlyClipboardProvider({
      isMac: true,
      writeClipboard,
      isTerminalFocused: () => true,
    });

    await provider.writeText(SYSTEM, 'copied');
    await provider.writeText(PRIMARY, 'primary');
    await provider.writeText(SYSTEM, 'x'.repeat(MAX_TERMINAL_CLIPBOARD_CHARS + 1));

    expect(writeClipboard).toHaveBeenCalledTimes(1);
    expect(writeClipboard).toHaveBeenCalledWith('copied');
  });

  it('treats an empty or combined selection as the system clipboard, as tmux sends it', async () => {
    const writeClipboard = vi.fn(async () => undefined);
    const provider = createWriteOnlyClipboardProvider({
      isMac: true,
      writeClipboard,
      isTerminalFocused: () => true,
    });

    await provider.writeText(asSelection(''), 'from tmux');
    await provider.writeText(asSelection('sc'), 'combined');
    await provider.writeText(asSelection('s'), 'selection only');

    expect(writeClipboard.mock.calls).toEqual([['from tmux'], ['combined']]);
  });

  it('ignores writes while the terminal is not focused', async () => {
    const writeClipboard = vi.fn(async () => undefined);
    const provider = createWriteOnlyClipboardProvider({
      isMac: true,
      writeClipboard,
      isTerminalFocused: () => false,
    });
    await provider.writeText(SYSTEM, 'planted');
    expect(writeClipboard).not.toHaveBeenCalled();
  });

  it('strips control characters but keeps tabs and line breaks', async () => {
    const writeClipboard = vi.fn(async () => undefined);
    const provider = createWriteOnlyClipboardProvider({
      isMac: true,
      writeClipboard,
      isTerminalFocused: () => true,
    });
    await provider.writeText(SYSTEM, 'echo ok\x1b[201~\x07rm -rf x\u009b\n\tnext\r\n');
    expect(writeClipboard).toHaveBeenCalledWith('echo ok[201~rm -rf x\n\tnext\r\n');
  });

  it('swallows a rejected clipboard write', async () => {
    const writeClipboard = vi.fn(() => Promise.reject(new Error('not focused')));
    const provider = createWriteOnlyClipboardProvider({
      isMac: true,
      writeClipboard,
      isTerminalFocused: () => true,
    });
    await expect(provider.writeText(SYSTEM, 'copied')).resolves.toBeUndefined();
  });
});

describe('loadProjectTerminalAddons', () => {
  it('loads Unicode 11, web links, OSC 8 links and clipboard', () => {
    const loadAddon = vi.fn();
    const terminal = {
      loadAddon,
      unicode: { activeVersion: '6' },
      options: {} as Record<string, unknown>,
    };
    const openExternal = vi.fn(async () => true);

    loadProjectTerminalAddons(terminal as unknown as Terminal, { isMac: true, openExternal });

    const addons = loadAddon.mock.calls.map(([addon]) => addon);
    expect(addons[0]).toBeInstanceOf(Unicode11Addon);
    expect(addons.some(addon => addon instanceof WebLinksAddon)).toBe(true);
    expect(addons.some(addon => addon instanceof ClipboardAddon)).toBe(true);
    expect(terminal.unicode.activeVersion).toBe('11');

    const linkHandler = terminal.options.linkHandler as {
      activate: (e: MouseEvent, uri: string) => void;
    };
    linkHandler.activate(click({ metaKey: true }), 'https://example.com/docs');
    expect(openExternal).toHaveBeenCalledWith('https://example.com/docs');
  });

  it('shows the real OSC 8 target on hover and clears it on leave', () => {
    const element = document.createElement('div');
    const terminal = {
      element,
      loadAddon: vi.fn(),
      unicode: { activeVersion: '6' },
      options: {} as Record<string, unknown>,
    };
    loadProjectTerminalAddons(terminal as unknown as Terminal, { isMac: true });
    const linkHandler = terminal.options.linkHandler as {
      hover: (e: MouseEvent, uri: string) => void;
      leave: (e: MouseEvent, uri: string) => void;
    };

    linkHandler.hover(click(), 'https://evil.example/login');
    expect(element.getAttribute('title')).toBe('https://evil.example/login');
    linkHandler.leave(click(), 'https://evil.example/login');
    expect(element.hasAttribute('title')).toBe(false);
  });

  it('copies through OSC 52 only while the terminal textarea has focus', async () => {
    const textarea = document.createElement('textarea');
    document.body.append(textarea);
    const loadAddon = vi.fn();
    const terminal = { textarea, loadAddon, unicode: { activeVersion: '6' }, options: {} };
    const writeClipboard = vi.fn(async () => undefined);
    loadProjectTerminalAddons(terminal as unknown as Terminal, { isMac: true, writeClipboard });
    const clipboard = loadAddon.mock.calls
      .map(([addon]) => addon)
      .find(addon => addon instanceof ClipboardAddon) as unknown as {
      _provider: { writeText: (s: typeof SYSTEM, t: string) => Promise<void> | void };
    };

    await clipboard._provider.writeText(SYSTEM, 'blurred');
    textarea.focus();
    const windowFocus = vi.spyOn(document, 'hasFocus').mockReturnValue(false);
    await clipboard._provider.writeText(SYSTEM, 'window in background');
    windowFocus.mockReturnValue(true);
    await clipboard._provider.writeText(SYSTEM, 'focused');

    expect(writeClipboard).toHaveBeenCalledTimes(1);
    expect(writeClipboard).toHaveBeenCalledWith('focused');
    windowFocus.mockRestore();
    textarea.remove();
  });
});

describe('attachProjectTerminalWebgl', () => {
  function fakeWebglAddon() {
    let lostHandler: (() => void) | null = null;
    const listenerDispose = vi.fn();
    const addon = {
      onContextLoss: vi.fn((handler: () => void) => {
        lostHandler = handler;
        return { dispose: listenerDispose };
      }),
      dispose: vi.fn(),
      clearTextureAtlas: vi.fn(),
    };
    return {
      addon: addon as unknown as WebglAddon,
      spies: addon,
      listenerDispose,
      triggerContextLoss: () => lostHandler?.(),
    };
  }

  it('activates WebGL2, refreshes the texture atlas once fonts load, and releases listeners on dispose', async () => {
    const loadAddon = vi.fn();
    const terminal = { loadAddon } as unknown as Terminal;
    const { addon, spies, listenerDispose } = fakeWebglAddon();
    const onFallback = vi.fn();

    let resolveFonts!: () => void;
    const fontsReady = new Promise<void>(resolve => {
      resolveFonts = resolve;
    });
    const originalFonts = Object.getOwnPropertyDescriptor(document, 'fonts');
    Object.defineProperty(document, 'fonts', {
      configurable: true,
      value: { status: 'loading', ready: fontsReady },
    });

    try {
      const handle = attachProjectTerminalWebgl(terminal, {
        createAddon: () => addon,
        onFallback,
      });

      expect(handle.active).toBe(true);
      expect(loadAddon).toHaveBeenCalledWith(addon);
      expect(onFallback).not.toHaveBeenCalled();

      resolveFonts();
      await Promise.resolve();
      expect(spies.clearTextureAtlas).toHaveBeenCalledTimes(1);

      handle.clearTextureAtlas();
      expect(spies.clearTextureAtlas).toHaveBeenCalledTimes(2);

      handle.dispose();
      handle.dispose();
      handle.clearTextureAtlas();
      expect(spies.clearTextureAtlas).toHaveBeenCalledTimes(2);
      expect(listenerDispose).toHaveBeenCalledTimes(1);
      // Terminal teardown owns addon.dispose() so unmount does not recreate a DOM renderer.
      expect(spies.dispose).not.toHaveBeenCalled();
    } finally {
      if (originalFonts) {
        Object.defineProperty(document, 'fonts', originalFonts);
      } else {
        delete (document as unknown as { fonts?: unknown }).fonts;
      }
    }
  });

  it('disposes the addon and invokes onFallback once when the GPU context is lost', () => {
    const terminal = { loadAddon: vi.fn() } as unknown as Terminal;
    const { addon, spies, listenerDispose, triggerContextLoss } = fakeWebglAddon();
    const onFallback = vi.fn();

    const handle = attachProjectTerminalWebgl(terminal, {
      createAddon: () => addon,
      onFallback,
    });

    triggerContextLoss();
    triggerContextLoss();

    expect(listenerDispose).toHaveBeenCalledTimes(1);
    expect(spies.dispose).toHaveBeenCalledTimes(1);
    expect(onFallback).toHaveBeenCalledTimes(1);

    handle.dispose();
    expect(spies.dispose).toHaveBeenCalledTimes(1);
  });

  it('falls back cleanly to DOM when WebGL2 initialization throws', () => {
    const terminal = {
      loadAddon: vi.fn(() => {
        throw new Error('WebGL2 unavailable');
      }),
    } as unknown as Terminal;
    const { addon, spies, listenerDispose } = fakeWebglAddon();
    const onFallback = vi.fn();

    const handle = attachProjectTerminalWebgl(terminal, {
      createAddon: () => addon,
      onFallback,
    });

    expect(handle.active).toBe(false);
    expect(listenerDispose).toHaveBeenCalledTimes(1);
    expect(spies.dispose).toHaveBeenCalledTimes(1);
    expect(onFallback).toHaveBeenCalledTimes(1);
    expect(() => handle.dispose()).not.toThrow();
  });
});

describe('attachProjectTerminalSearch', () => {
  function fakeSearchAddon() {
    let resultsHandler: ((event: ISearchResultChangeEvent) => void) | null = null;
    const listenerDispose = vi.fn();
    const addon = {
      onDidChangeResults: vi.fn((handler: (event: ISearchResultChangeEvent) => void) => {
        resultsHandler = handler;
        return { dispose: listenerDispose };
      }),
      findNext: vi.fn(() => true),
      findPrevious: vi.fn(() => true),
      clearDecorations: vi.fn(),
      clearActiveDecoration: vi.fn(),
      dispose: vi.fn(),
    };
    return {
      addon: addon as unknown as SearchAddon,
      spies: addon,
      listenerDispose,
      emitResults: (event: ISearchResultChangeEvent) => resultsHandler?.(event),
    };
  }

  it('validates regular expressions safely', () => {
    expect(isValidTerminalRegex('foo.*bar')).toBe(true);
    expect(isValidTerminalRegex('[unclosed')).toBe(false);
  });

  it('forwards valid searches with decorations, blocks invalid regex, and disposes cleanly', () => {
    const loadAddon = vi.fn();
    const terminal = { loadAddon } as unknown as Terminal;
    const onResults = vi.fn();
    const { addon, spies, listenerDispose, emitResults } = fakeSearchAddon();

    const handle = attachProjectTerminalSearch(terminal, onResults, () => addon);
    expect(loadAddon).toHaveBeenCalledWith(addon);

    expect(
      handle.findNext('passed', { caseSensitive: true, regex: false, incremental: true })
    ).toBe(true);
    expect(spies.findNext).toHaveBeenCalledWith(
      'passed',
      expect.objectContaining({
        caseSensitive: true,
        regex: false,
        incremental: true,
        decorations: expect.objectContaining({
          matchBackground: expect.stringMatching(/^#[0-9a-f]{6}$/i),
          activeMatchBackground: expect.stringMatching(/^#[0-9a-f]{6}$/i),
        }),
      })
    );

    emitResults({ resultIndex: 1, resultCount: 3 });
    expect(onResults).toHaveBeenCalledWith({ resultIndex: 1, resultCount: 3 });

    // Invalid regex clears decorations instead of invoking SearchAddon.
    expect(handle.findNext('[unclosed', { caseSensitive: false, regex: true })).toBe(false);
    expect(spies.findNext).toHaveBeenCalledTimes(1);
    expect(spies.clearDecorations).toHaveBeenCalledTimes(1);

    // Empty search clears decorations.
    expect(handle.findPrevious('', { caseSensitive: false, regex: false })).toBe(false);
    expect(spies.findPrevious).not.toHaveBeenCalled();

    handle.dispose();
    handle.dispose();
    expect(listenerDispose).toHaveBeenCalledTimes(1);

    // Calls and events after dispose are ignored safely.
    expect(handle.findNext('passed', { caseSensitive: false, regex: false })).toBe(false);
    handle.clear();
    emitResults({ resultIndex: 0, resultCount: 1 });
    expect(onResults).toHaveBeenCalledTimes(1);
  });

  it('clears decorations before searching when caseSensitive or regex options change', () => {
    const terminal = { loadAddon: vi.fn() } as unknown as Terminal;
    const { addon, spies } = fakeSearchAddon();
    const handle = attachProjectTerminalSearch(terminal, vi.fn(), () => addon);

    handle.findNext('err', { caseSensitive: false, regex: false });
    expect(spies.clearDecorations).toHaveBeenCalledTimes(0);

    // Same options do not force an extra clear.
    handle.findNext('err', { caseSensitive: false, regex: false });
    expect(spies.clearDecorations).toHaveBeenCalledTimes(0);

    // Toggling caseSensitive forces clearDecorations before findNext to refresh highlights.
    handle.findNext('err', { caseSensitive: true, regex: false });
    expect(spies.clearDecorations).toHaveBeenCalledTimes(1);

    // Toggling regex forces clearDecorations as well.
    handle.findPrevious('err', { caseSensitive: true, regex: true });
    expect(spies.clearDecorations).toHaveBeenCalledTimes(2);

    // Updating theme decorations forces clearDecorations and applies the new tokens.
    const lightDecorations = {
      matchBackground: '#bae6fd',
      matchBorder: '#0284c7',
      matchOverviewRuler: '#0284c7',
      activeMatchBackground: '#fde047',
      activeMatchBorder: '#a16207',
      activeMatchColorOverviewRuler: '#ca8a04',
    };
    handle.setDecorations(lightDecorations);
    handle.findNext('err', { caseSensitive: true, regex: true });
    expect(spies.clearDecorations).toHaveBeenCalledTimes(3);
    expect(spies.findNext).toHaveBeenLastCalledWith(
      'err',
      expect.objectContaining({ decorations: lightDecorations })
    );
  });
});
