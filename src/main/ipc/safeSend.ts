import type { BrowserWindow, WebContents } from 'electron';

export function safeSend(
  webContents: WebContents | null | undefined,
  channel: string,
  ...args: unknown[]
): boolean {
  if (!webContents) return false;
  if (typeof webContents.isDestroyed === 'function' && webContents.isDestroyed()) return false;
  try {
    webContents.send(channel, ...args);
    return true;
  } catch {
    return false;
  }
}

export function safeBroadcast(
  windows: readonly BrowserWindow[],
  channel: string,
  ...args: unknown[]
): void {
  for (const window of windows) {
    if (typeof window.isDestroyed === 'function' && window.isDestroyed()) continue;
    safeSend(window.webContents, channel, ...args);
  }
}
