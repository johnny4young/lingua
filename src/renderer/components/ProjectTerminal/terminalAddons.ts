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

/** Programs may copy to the system clipboard, but never read it back through OSC 52. */
export function createWriteOnlyClipboardProvider(host: TerminalAddonHost): IClipboardProvider {
  return {
    readText: () => '',
    writeText: (selection, text) => {
      if (String(selection) !== 'c' || text.length > MAX_TERMINAL_CLIPBOARD_CHARS) return;
      return host.writeClipboard?.(text).catch(() => undefined);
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
  terminal.options.linkHandler = { activate: openLink };
  terminal.loadAddon(new ClipboardAddon(undefined, createWriteOnlyClipboardProvider(host)));
}
