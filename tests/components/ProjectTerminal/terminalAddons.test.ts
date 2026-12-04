import { describe, expect, it, vi } from 'vitest';
import type { Terminal } from '@xterm/xterm';
import { ClipboardAddon } from '@xterm/addon-clipboard';
import { Unicode11Addon } from '@xterm/addon-unicode11';
import { WebLinksAddon } from '@xterm/addon-web-links';
import {
  MAX_TERMINAL_CLIPBOARD_CHARS,
  createLinkOpener,
  createWriteOnlyClipboardProvider,
  isLinkActivation,
  loadProjectTerminalAddons,
} from '../../../src/renderer/components/ProjectTerminal/terminalAddons';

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
