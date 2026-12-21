import {
  clearSandboxDocument,
  getSandboxDocument,
  setSandboxDocument,
} from '../../runtime/sandboxDocument';
import { Eye, ExternalLink, Loader2 } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { setActiveBrowserPreviewIframe } from '../../runtime/browserPreviewBridge';
import { useActiveTab } from '../../hooks/useActiveTab';
import { useResultStore } from '../../stores/resultStore';
import { Tooltip } from '../ui/chrome';
import { cn } from '../../utils/cn';
import { isJavaScriptFamily } from '../../../shared/languageFamilies';
import { useSettingsStore } from '../../stores/settingsStore';
import { useUIStore } from '../../stores/uiStore';
import { resolveBrowserPreviewRefreshInterval } from '../../../shared/browserPreviewRefresh';
import { isDesktopRuntimeShell } from '../../utils/runtimeModeSupport';

/**
 * bottom-panel surface for the Browser preview
 * runtime. Renders a sandboxed iframe + a thin status footer.
 *
 *   - On mount, registers the iframe element with the
 *     `browserPreviewBridge` so the runner can write into its
 *     isolated document. On unmount, clears the registration so a stale ref
 *     never points at a torn-down element; the bridge then stops any run
 *     still writing into it.
 *   - The footer reflects running / idle / error / timeout states
 *     by consuming the existing result store (`isManualRunning`,
 *     `error`).
 *   - Inspect button opens the current iframe document in
 *     a new opaque-origin data URL. Implemented as a best-effort
 *     affordance — wrapped in try/catch so the panel never breaks
 *     if the host blocks popups.
 */
export function BrowserPreviewPanel() {
  const { t } = useTranslation();
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const isManualRunning = useResultStore((state) => state.isManualRunning);
  const isAutoRunning = useResultStore((state) => state.isAutoRunning);
  const error = useResultStore((state) => state.error);
  const openBottomPanel = useUIStore((state) => state.openBottomPanel);
  const activeTab = useActiveTab();
  const browserPreviewRefreshPreference = useSettingsStore(
    (state) => state.browserPreviewRefreshIntervalMs
  );
  // Status text key — running / error / idle.
  const statusKey = isManualRunning
    ? 'browserPreview.running'
    : isAutoRunning
      ? 'browserPreview.autoRefresh.running'
    : error
      ? 'browserPreview.runtimeError'
      : 'browserPreview.empty';
  const isJsTsTab = isJavaScriptFamily(activeTab?.language);
  const isBrowserPreviewMode = activeTab?.runtimeMode === 'browser-preview';
  const showRuntimeError =
    isJsTsTab && isBrowserPreviewMode && error !== null && !isManualRunning && !isAutoRunning;
  const effectiveRefreshInterval =
    isJsTsTab && isBrowserPreviewMode
      ? resolveBrowserPreviewRefreshInterval(
          activeTab?.content ?? '',
          browserPreviewRefreshPreference
        )
      : null;

  // Registration lifecycle. Strict-Mode-safe: snapshot the ref at
  // effect-fire time so the cleanup uses the same element it saw
  // on mount (lint flags reading `.current` inside cleanup because
  // it can move between fire and cleanup; the snapshot is the
  // canonical workaround).
  useEffect(() => {
    const element = iframeRef.current;
    setActiveBrowserPreviewIframe(element);
    return () => {
      setActiveBrowserPreviewIframe(null);
      if (element) clearSandboxDocument(element);
    };
  }, []);

  const showInspectButton = !isDesktopRuntimeShell();
  const [inspectFailed, setInspectFailed] = useState(false);
  const handleInspect = useCallback(() => {
    try {
      const iframe = iframeRef.current;
      const html = iframe ? getSandboxDocument(iframe) : '';
      if (!html) {
        setInspectFailed(true);
        return;
      }
      // Open about:blank without 'noopener' (which forces window.open to return null),
      // sever opener immediately, and navigate a sandboxed iframe to lingua-sandbox.htm
      // so the pop-out gets its own CSP independent of the web shell's hash-only script-src.
      const win = window.open('about:blank', '_blank');
      if (!win) {
        setInspectFailed(true);
        return;
      }
      win.opener = null;
      const doc = win.document;
      doc.open();
      doc.write(
        "<!DOCTYPE html><html><head><meta charset=\"utf-8\"><meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; style-src 'unsafe-inline'; frame-src 'self'\"><style>html,body,iframe{margin:0;padding:0;width:100%;height:100%;border:0;overflow:hidden;display:block;}</style></head><body></body></html>"
      );
      doc.close();
      doc.title = t('browserPreview.title');
      const previewFrame = doc.createElement('iframe');
      previewFrame.setAttribute('sandbox', 'allow-scripts');
      previewFrame.setAttribute('title', t('browserPreview.iframeTitle'));
      doc.body.appendChild(previewFrame);
      setSandboxDocument(previewFrame, html, win);
      setInspectFailed(false);
    } catch {
      setInspectFailed(true);
    }
  }, [t]);

  const handleViewConsole = useCallback(() => {
    openBottomPanel('console');
    // The tab remains mounted while its panel changes. Move focus there
    // before this error action unmounts so keyboard users do not land on body.
    document.getElementById('bottom-panel-console-tab')?.focus();
  }, [openBottomPanel]);

  return (
    <div className="flex h-full flex-col bg-background/65" data-testid="browser-preview-panel">
      <div className="surface-header flex h-12 shrink-0 items-center justify-between px-4">
        <div>
          <span className="panel-title">{t('browserPreview.title')}</span>
          <p className="mt-0.5 text-caption text-muted">{t('browserPreview.description')}</p>
        </div>
        <div className="flex items-center gap-2">
          {isManualRunning || isAutoRunning ? (
            <Loader2 size={13} className="animate-spin text-primary" />
          ) : null}
          {showInspectButton ? (
            <Tooltip content={t('browserPreview.inspect.tooltip')} side="left">
              <button
                type="button"
                onClick={handleInspect}
                data-testid="browser-preview-inspect-button"
                aria-label={t('browserPreview.inspect.tooltip')}
                className="inline-flex items-center gap-1.5 rounded-lg border border-border/70 bg-surface-strong/72 px-2.5 py-1 text-caption font-semibold text-foreground transition-colors hover:bg-surface focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/70 focus-visible:ring-offset-2 focus-visible:ring-offset-background"
              >
                <ExternalLink size={11} />
                {t('browserPreview.inspect.label')}
              </button>
            </Tooltip>
          ) : null}
        </div>
      </div>
      <div className="relative flex-1 overflow-hidden">
        <iframe
          ref={iframeRef}
          // Strict sandbox: scripts run, but no same-origin, no
          // popups, no top-navigation. The iframe sees its origin
          // as `null` so cookies / localStorage / our app origin
          // are unreachable from user code.
          sandbox="allow-scripts"
          title={t('browserPreview.iframeTitle')}
          data-testid="browser-preview-iframe"
          className={cn(
            'h-full w-full bg-white',
            // Hint to the user when no run has happened yet.
            !isJsTsTab || !isBrowserPreviewMode ? 'opacity-70' : ''
          )}
          // Leave srcdoc empty until the runner assigns one. An
          // initial srcdoc would render about:srcdoc inside the
          // sandboxed iframe, which Chromium reports as a
          // SecurityError when scripts probe serviceWorker /
          // storage. The runner writes the full document before
          // user code runs.
        />
        {!isJsTsTab || !isBrowserPreviewMode ? (
          <div
            className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center gap-2 bg-background/72 px-6 text-center text-body-sm text-muted"
            data-testid="browser-preview-empty-overlay"
          >
            <Eye size={20} aria-hidden="true" />
            <p>{t('browserPreview.empty')}</p>
          </div>
        ) : null}
        {showRuntimeError ? (
          <div
            role="alert"
            className="absolute inset-x-3 top-3 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-error/40 bg-background/95 px-3 py-2 text-body-sm text-foreground shadow-e3"
            data-testid="browser-preview-error-recovery"
          >
            <span>{t('browserPreview.errorRecovery')}</span>
            <button
              type="button"
              onClick={handleViewConsole}
              data-testid="browser-preview-view-console"
              className="rounded-md border border-error/40 px-2 py-1 font-semibold text-error hover:bg-error/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              {t('browserPreview.viewConsole')}
            </button>
          </div>
        ) : null}
      </div>
      <div className="surface-header flex h-9 shrink-0 items-center justify-between border-t border-border/60 px-4 text-caption text-muted">
        <span data-testid="browser-preview-status">{t(statusKey)}</span>
        <div className="flex items-center gap-3">
          {isJsTsTab && isBrowserPreviewMode ? (
            <span data-testid="browser-preview-auto-refresh-status">
              {effectiveRefreshInterval === 0
                ? t('browserPreview.autoRefresh.status.off')
                : t('browserPreview.autoRefresh.status.on', {
                    interval:
                      effectiveRefreshInterval === 1_000
                        ? t('browserPreview.autoRefresh.interval.oneSecond')
                        : t('browserPreview.autoRefresh.interval.milliseconds', {
                            count: effectiveRefreshInterval,
                          }),
                  })}
            </span>
          ) : null}
          {inspectFailed ? (
            <span className="text-error" data-testid="browser-preview-inspect-error">
              {t('browserPreview.inspect.blocked')}
            </span>
          ) : null}
        </div>
      </div>
    </div>
  );
}
