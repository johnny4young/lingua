import type { Terminal } from '@xterm/xterm';
import { ClipboardAddon, type IClipboardProvider } from '@xterm/addon-clipboard';
import { Unicode11Addon } from '@xterm/addon-unicode11';
import { WebLinksAddon } from '@xterm/addon-web-links';

/** Largest OSC 52 copy a program may place on the clipboard. */
export const MAX_TERMINAL_CLIPBOARD_CHARS = 1024 * 1024;

interface TerminalAddonHost {
  readonly isMac: boolean;
  readonly openExternal?: (url: string) => Promise<boolean>;
  readonly writeClipboard?: (text: string) => Promise<void>;
  readonly isTerminalFocused?: () => boolean;
}

function defaultHost(): TerminalAddonHost {
  return {
    isMac: window.lingua?.platform === 'darwin',
    openExternal: window.lingua?.openExternal,
    writeClipboard: text => navigator.clipboard.writeText(text),
  };
}

/** Cmd+click on macOS and Ctrl+click elsewhere, so a plain click still selects text. */
export function isLinkActivation(event: MouseEvent, isMac: boolean): boolean {
  return isMac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
}

export function createLinkOpener(host: TerminalAddonHost) {
  return (event: MouseEvent, uri: string): void => {
    if (!isLinkActivation(event, host.isMac)) return;
    event.preventDefault();
    // Main accepts only credential-free http(s) URLs.
    void host.openExternal?.(uri).catch(() => false);
  };
}

// Keeps tab and line breaks; an escape could end a bracketed paste early and run the rest.
// eslint-disable-next-line no-control-regex
const CLIPBOARD_CONTROL_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g;

// tmux sends an empty selection and some programs combine letters; primary alone has no OS clipboard.
function isSystemClipboard(selection: string): boolean {
  return selection === '' || selection.includes('c');
}

/**
 * Programs may copy to the system clipboard while the terminal has focus, but never read it
 * back through OSC 52, so output in an unattended terminal cannot plant or steal a paste.
 */
export function createWriteOnlyClipboardProvider(host: TerminalAddonHost): IClipboardProvider {
  return {
    readText: () => '',
    writeText: (selection, text) => {
      if (!isSystemClipboard(String(selection)) || text.length > MAX_TERMINAL_CLIPBOARD_CHARS) return;
      if (!host.isTerminalFocused?.()) return;
      return host.writeClipboard?.(text.replace(CLIPBOARD_CONTROL_CHARS, '')).catch(() => undefined);
    },
  };
}

/** Requires `allowProposedApi`, which the Unicode version switch depends on. */
export function loadProjectTerminalAddons(
  terminal: Terminal,
  host: TerminalAddonHost = defaultHost()
): void {
  terminal.loadAddon(new Unicode11Addon());
  terminal.unicode.activeVersion = '11';
  const openLink = createLinkOpener(host);
  terminal.loadAddon(new WebLinksAddon(openLink));
  // OSC 8 text can differ from its target, so hovering shows the real URI.
  terminal.options.linkHandler = {
    activate: openLink,
    hover: (_event, uri) => terminal.element?.setAttribute('title', uri),
    leave: () => terminal.element?.removeAttribute('title'),
  };
  const clipboardHost: TerminalAddonHost = {
    ...host,
    isTerminalFocused:
      host.isTerminalFocused ??
      (() =>
        terminal.textarea !== undefined &&
        document.activeElement === terminal.textarea &&
        document.hasFocus()),
  };
  terminal.loadAddon(new ClipboardAddon(undefined, createWriteOnlyClipboardProvider(clipboardHost)));
}
