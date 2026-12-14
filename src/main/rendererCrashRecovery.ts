import type { BrowserWindow, RenderProcessGoneDetails } from 'electron';
import type { RendererRecoveryNotice } from '../shared/ipcContract';

const RENDERER_CRASH_WINDOW_MS = 60_000;
const MAX_RENDERER_AUTO_RELOADS = 3;

type RecoverableWindow = Pick<BrowserWindow, 'isDestroyed'> & {
  webContents: Pick<BrowserWindow['webContents'], 'on' | 'reload'>;
};

interface RendererCrashRecoveryOptions<
  TWindow extends RecoverableWindow = BrowserWindow,
> {
  now?: () => number;
  maxAutoReloads?: number;
  windowMs?: number;
  onCrashLoop?: (details: RenderProcessGoneDetails, window: TWindow) => void;
  onLog?: (message: string, details: RenderProcessGoneDetails) => void;
}

interface RendererCrashRecoveryAttachOptions {
  shouldAutoReload?: () => boolean;
  /** Runs on every crash, including the one that stops auto-reload. */
  onRendererGone?: () => void;
}

interface RendererCrashRecoveryController<
  TWindow extends RecoverableWindow = BrowserWindow,
> {
  attach: (window: TWindow, attachOptions?: RendererCrashRecoveryAttachOptions) => void;
  consumePendingNotice: () => RendererRecoveryNotice | null;
}

/**
 * Reloads a window when its renderer dies unexpectedly, with a crash-loop cap
 * and a one-shot notice for the reloaded renderer.
 */
export function createRendererCrashRecovery<
  TWindow extends RecoverableWindow = BrowserWindow,
>(
  options: RendererCrashRecoveryOptions<TWindow> = {}
): RendererCrashRecoveryController<TWindow> {
  const now = options.now ?? (() => Date.now());
  const maxAutoReloads = options.maxAutoReloads ?? MAX_RENDERER_AUTO_RELOADS;
  const windowMs = options.windowMs ?? RENDERER_CRASH_WINDOW_MS;
  const log =
    options.onLog ??
    ((message, details) => {
      console.error(message, details);
    });

  let recentCrashes: number[] = [];
  let pendingNotice: RendererRecoveryNotice | null = null;

  return {
    attach(window, attachOptions = {}) {
      window.webContents.on('render-process-gone', (_event, details) => {
        if (details.reason === 'clean-exit') return;
        if (attachOptions.shouldAutoReload && !attachOptions.shouldAutoReload()) return;
        attachOptions.onRendererGone?.();
        const timestamp = now();
        recentCrashes = recentCrashes.filter(t => timestamp - t < windowMs);
        if (recentCrashes.length >= maxAutoReloads) {
          pendingNotice = null;
          log('[lingua] renderer crash loop detected; stopping auto-reload', details);
          options.onCrashLoop?.(details, window);
          return;
        }
        recentCrashes.push(timestamp);
        pendingNotice = { reason: details.reason, crashedAt: timestamp };
        log('[lingua] renderer process gone; reloading window', details);
        if (!window.isDestroyed()) {
          window.webContents.reload();
        }
      });
    },

    consumePendingNotice() {
      const notice = pendingNotice;
      pendingNotice = null;
      return notice;
    },
  };
}
