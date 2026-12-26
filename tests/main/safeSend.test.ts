import { describe, expect, it, vi } from 'vitest';
import type { BrowserWindow, WebContents } from 'electron';
import { safeBroadcast, safeSend } from '../../src/main/ipc/safeSend';

describe('safeSend and safeBroadcast', () => {
  it('returns false without throwing for null or destroyed webContents', () => {
    expect(safeSend(null, 'ch', 1)).toBe(false);
    expect(safeSend(undefined, 'ch', 1)).toBe(false);
    const send = vi.fn();
    const destroyed = {
      isDestroyed: () => true,
      send,
    } as unknown as WebContents;
    expect(safeSend(destroyed, 'ch', 1)).toBe(false);
    expect(send).not.toHaveBeenCalled();
  });

  it('catches synchronous Object-has-been-destroyed throws from webContents.send', () => {
    const throwing = {
      isDestroyed: () => false,
      send: () => {
        throw new Error('Object has been destroyed');
      },
    } as unknown as WebContents;
    expect(safeSend(throwing, 'ch', { ok: true })).toBe(false);
  });

  it('broadcasts only to non-destroyed windows and survives a throwing window', () => {
    const liveSend = vi.fn();
    const destroyedWin = {
      isDestroyed: () => true,
      webContents: { isDestroyed: () => false, send: vi.fn() },
    } as unknown as BrowserWindow;
    const throwingWin = {
      isDestroyed: () => false,
      webContents: {
        isDestroyed: () => false,
        send: () => {
          throw new Error('Render frame was disposed');
        },
      },
    } as unknown as BrowserWindow;
    const healthyWin = {
      isDestroyed: () => false,
      webContents: { isDestroyed: () => false, send: liveSend },
    } as unknown as BrowserWindow;

    safeBroadcast([destroyedWin, throwingWin, healthyWin], 'updates:state-changed', { status: 'idle' });
    expect(liveSend).toHaveBeenCalledWith('updates:state-changed', { status: 'idle' });
  });
});
