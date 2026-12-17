import { flushNotebookDocumentDrafts } from './stores/notebookDocumentDrafts';
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { AppLayout } from './components/Layout';
import { AppOverlays } from './components/AppOverlays';
import { AiExplainCodeHost } from './components/AI/AiExplainCodeHost';
import { AiEditSelectionHost } from './components/AI/AiEditSelectionHost';
import { GuidedTourProvider } from './components/GuidedTour/GuidedTourProvider';
import { useGuidedTour } from './components/GuidedTour/guidedTourContext';
import { useProjectBundle } from './hooks/useProjectBundle';
import { claimCapsuleListSurface } from './components/CapsuleList/capsuleListSurface';
import { FirstRunConsentModal } from './components/FirstRunConsentModal';
import { NativeExecutionWarning } from './components/NativeExecutionWarning/NativeExecutionWarning';
import { NetworkAskDialog } from './components/NetworkAsk/NetworkAskDialog';
import { LiveAnnouncer } from './components/a11y/LiveAnnouncer';
import { ErrorBoundary } from './components/ErrorBoundary';
import { FileSaveConflictHost } from './components/Editor/FileSaveConflictHost';
import { SafeModeRecoveryNotice } from './components/SafeModeRecoveryNotice';
import { isFactoryMode, isSafeMode } from './utils/safeBoot';
import { setGlobalErrorTelemetryReporter } from './utils/globalErrorListeners';
import { WebUpdateBanner } from './components/WebUpdateBanner';
import type { DeveloperUtilityId } from './data/developerUtilityCatalog';
import { getActiveAppLanguage, translateAppCommon } from './i18n';
import { stagedRowEdits } from './runtime/sqlStagedEdits';
import { useAppInfo } from './hooks/useAppInfo';
import { useRunner } from './hooks/useRunner';
import { useDesktopSmoke } from './hooks/useDesktopSmoke';
import type { AppOverlay } from './hooks/useGlobalShortcuts';
import { useAppShortcuts } from './hooks/useAppShortcuts';
import { useSessionAutoSave } from './hooks/useSessionAutoSave';
import { useSessionRestoreBoot } from './hooks/useSessionRestoreBoot';
import { useGoLspLifecycle } from './hooks/useGoLspLifecycle';
import { useRustLspLifecycle } from './hooks/useRustLspLifecycle';
import { useDeepLinks } from './hooks/useDeepLinks';
import { useGlobalQuickLauncher } from './hooks/useGlobalQuickLauncher';
import { useDownloadedUpdateNotice } from './hooks/useDownloadedUpdateNotice';
import { useStorageMigrationNotice } from './hooks/useStorageMigrationNotice';
import { useRendererRecoveryNotice } from './hooks/useRendererRecoveryNotice';
import { useWhatsNewNotice } from './hooks/useWhatsNewNotice';
import { useDefaultOpenFileConsumer } from './hooks/useDefaultOpenFileConsumer';
import { useShareLinkBoot } from './hooks/useShareLinkBoot';
import { ShareLinkController } from './components/Share/ShareLinkController';
import { useOnboardingChoreography } from './hooks/useOnboardingChoreography';
import { useRunLedgerTap } from './hooks/useRunLedgerTap';
import { DependencyDetectionHost } from './hooks/DependencyDetectionHost';
import { useGitDetectOnProjectChange } from './hooks/useGitDetectOnProjectChange';
import { useGitStatus } from './hooks/useGitStatus';
import { useAutoRun } from './hooks/useAutoRun';
import { useProjectIndexSync } from './hooks/useProjectIndexSync';
import { useProjectWatchSync } from './hooks/useProjectWatchSync';
import { useEphemeralStorageNotice } from './hooks/useEphemeralStorageNotice';
import { useWatcherDiagnosticsSync } from './hooks/useWatcherDiagnosticsSync';
import { useAppTheme } from './hooks/useAppTheme';
import { useBootCompletionMarkers } from './hooks/useBootCompletionMarkers';
import { useLicenseSettingsNavigation } from './hooks/useLicenseSettingsNavigation';
import { useCommandListener } from './hooks/useCommandListener';
import { useTelemetry } from './hooks/useTelemetry';
import { getActiveTab, useEditorStore } from './stores/editorStore';
import { openUtilitiesWorkspaceTab } from './runtime/openWorkspaceTab';
import { usePluginStore } from './stores/pluginStore';
import { useSettingsStore } from './stores/settingsStore';
import { useUIStore } from './stores/uiStore';
import { useUpdateStore } from './stores/updateStore';
import { desktopSmokeEnabled } from './utils/desktopSmoke';
import { toggleExplorerOrToolList } from './utils/explorerToggle';

function FactoryRecoveryNotice() {
  const { t } = useTranslation();
  const [visible] = useState(() => isFactoryMode());

  if (!visible) return null;

  return (
    <aside
      role="status"
      data-testid="factory-recovery-notice"
      className="fixed left-1/2 top-4 z-[70] w-[min(42rem,calc(100vw-2rem))] -translate-x-1/2 rounded-2xl border border-warning/60 bg-background-elevated px-4 py-3 shadow-e3 shadow-black/30"
    >
      <p className="text-body font-semibold text-foreground">{t('recovery.factoryNotice.title')}</p>
      <p className="mt-1 text-body leading-6 text-muted">{t('recovery.factoryNotice.body')}</p>
    </aside>
  );
}

function AppChrome({
  overlay,
  openOverlay,
  toggleOverlay,
  closeOverlay,
}: {
  overlay: AppOverlay;
  openOverlay: (overlay: Exclude<AppOverlay, 'none'>) => void;
  toggleOverlay: (overlay: Exclude<AppOverlay, 'none'>) => void;
  closeOverlay: () => void;
}) {
  const { run, stop, isRunning } = useRunner();
  const { track } = useTelemetry();
  const saveActiveTab = useEditorStore(s => s.saveActiveTab);
  const saveActiveTabAs = useEditorStore(s => s.saveActiveTabAs);
  const openFileFromDisk = useEditorStore(s => s.openFileFromDisk);
  const closeTab = useEditorStore(s => s.closeTab);
  const activeTabId = useEditorStore(s => s.activeTabId);
  const utilitiesWorkspaceActive = useEditorStore(s => {
    return getActiveTab(s)?.kind === 'utilities';
  });
  const suppressTourAutoStart = useSettingsStore(s => s.suppressTourAutoStart);
  const telemetryConsent = useSettingsStore(s => s.telemetryConsent);
  // Select the stable action individually — `useUIStore()` with no
  // selector re-renders AppChrome (the entire shell) on EVERY ui-store
  // write, including each of the ~134 statusNotice push/dismiss sites.
  const toggleConsole = useUIStore(s => s.toggleConsole);
  const initializePlugins = usePluginStore(s => s.initialize);
  const initializeUpdates = useUpdateStore(s => s.initialize);
  const appInfo = useAppInfo();
  // rust-analyzer lifecycle.
  // Gopls lifecycle. Same hook shape via the shared
  // `useLspLifecycle`; the two languages have independent stores so a
  // crash in one does not block the other.
  useRustLspLifecycle();
  useGoLspLifecycle();
  const { hasCompletedTour, startTour } = useGuidedTour();
  const smokeEnabled = desktopSmokeEnabled();
  const hasHandledDeepLink = useDeepLinks({ openOverlay });
  useGlobalQuickLauncher(openOverlay);
  // Project zip bundle export/import choreography,
  // shared by the FileTree button, the Mod+Alt+E shortcut, and the
  // command-palette actions.
  const { exportProjectBundle } = useProjectBundle();
  const hasHandledAutoTourRef = useRef(false);
  // boot-time session restore (extracted to a hook to keep App.tsx
  // under the size budget). Owns the `always`/`ask`/`never` decision
  // and the `ask`-mode restore prompt; returns the boot-gating ready flag.
  const sessionRestoreReady = useSessionRestoreBoot(smokeEnabled);
  useBootCompletionMarkers(sessionRestoreReady);

  // Debounced session auto-save, narrowed to save-relevant
  // editor-store changes (see useSessionAutoSave for the contract).
  useSessionAutoSave(smokeEnabled);

  useEffect(() => {
    setGlobalErrorTelemetryReporter((kind) => {
      track('renderer.unhandled_error', { kind });
    });
    return () => setGlobalErrorTelemetryReporter(null);
  }, [track]);

  useEffect(() => {
    // Safe mode skips plugin discovery so a broken plugin
    // manifest cannot keep the renderer in a crash loop. The user
    // can re-enable plugins by reloading without `?safe-mode=1`.
    if (isSafeMode()) return;
    void initializePlugins();
  }, [initializePlugins]);

  useEffect(() => {
    void initializeUpdates();
  }, [initializeUpdates]);

  // Surface a renderer-side toast when the autoupdater hands us a
  // downloaded release. Lives next to `initializeUpdates` so it shares
  // the same App-mount scope and runs independently of whether the
  // user opens Settings → Updates.
  useDownloadedUpdateNotice();
  useStorageMigrationNotice();
  useRendererRecoveryNotice();
  useWhatsNewNotice({
    currentVersion: appInfo?.version,
    hasHandledDeepLink,
    overlay,
    openOverlay,
    suppressed: smokeEnabled,
  });
  // Default consumer for the
  // `file.open` command emitted by <RichValueError>
  // when users click a stack frame. Until multi-file workspace
  // ships the real open-in-editor handler, this hook shows a
  // status-notice fallback so clicks get visible feedback.
  useDefaultOpenFileConsumer();

  // hash-fragment share-link importer. Runs once
  // at mount + listens for `hashchange` so a user can paste a new
  // share link into the address bar without reloading. Skips in
  // safe mode so a poisoned link cannot trap a crash recovery cycle.
  useShareLinkBoot({ enabled: sessionRestoreReady });
  // Onboarding choreography. Seeds the welcome
  // scratchpad on fresh installs + subscribes to execution-history
  // and snippets stores so the first successful run and first
  // snippet save fire single-CTA toasts. Gated on
  // `sessionRestoreReady` so a real restored session always wins
  // over the seed; safe mode short-circuits the hook entirely.
  useOnboardingChoreography({ enabled: sessionRestoreReady });
  // Run Ledger tap: forwards each NEW execution-history entry
  // (manual runs only — auto-runs never reach that store) into the
  // opt-in lingua_ledger DuckDB schema, fire-and-forget. The hook
  // subscribes unconditionally; recordRun itself is the opt-in gate.
  useRunLedgerTap();
  // Git read-only layer. The detect hook resolves
  // posture on every project root change; the status hook drives
  // per-file pill updates via the existing fs watcher. Both
  // self-gate on the `window.lingua.git` bridge being present
  // (desktop only); per-file `// @git-ignore-status` remains the
  // user-facing opt-out.
  useGitDetectOnProjectChange();
  useGitStatus();

  useEffect(() => {
    // Fire the first telemetry event. `track` is a no-op
    // unless the user has explicitly opted in, the endpoint is
    // configured, and the kill switch is not set. Safe to call
    // unconditionally here.
    track('app.launched', {
      platform: window.lingua?.platform ?? 'unknown',
    });
  }, [track]);

  useEffect(() => {
    const firstRunConsentOpen = window.lingua?.platform !== 'web' && telemetryConsent === 'unset';

    if (
      hasHandledAutoTourRef.current ||
      smokeEnabled ||
      hasHandledDeepLink ||
      firstRunConsentOpen
    ) {
      return;
    }

    if (!appInfo?.version) {
      return;
    }

    if (suppressTourAutoStart) {
      hasHandledAutoTourRef.current = true;
      return;
    }

    if (overlay !== 'none' || hasCompletedTour) {
      return;
    }

    hasHandledAutoTourRef.current = true;
    const timeout = window.setTimeout(() => {
      startTour();
    }, 260);

    return () => {
      window.clearTimeout(timeout);
    };
  }, [
    appInfo?.version,
    hasCompletedTour,
    suppressTourAutoStart,
    telemetryConsent,
    hasHandledDeepLink,
    overlay,
    startTour,
    smokeEnabled,
  ]);

  useEphemeralStorageNotice();
  useProjectWatchSync();
  useProjectIndexSync();
  useWatcherDiagnosticsSync();
  useAppTheme({ syncPopouts: true });
  useDesktopSmoke(smokeEnabled);

  // Dirty-close handler: check for unsaved tabs before app close
  useEffect(() => {
    if (!window.lingua?.onBeforeClose) {
      return;
    }

    return window.lingua.onBeforeClose(() => {
      const staged = stagedRowEdits();
      if (staged && !window.confirm(translateAppCommon('sqlWorkspace.edits.leaveConfirm', { count: staged.count }))) {
        window.lingua.cancelClose?.();
        return;
      }
      for (const tab of useEditorStore.getState().tabs) flushNotebookDocumentDrafts(tab.id);
      const { tabs } = useEditorStore.getState();
      const dirtyTabs = tabs.filter(tab => tab.isDirty);

      if (dirtyTabs.length === 0) {
        window.lingua.forceClose();
        return;
      }

      void (async () => {
        const response = await window.lingua.confirmClose(
          dirtyTabs.map(tab => tab.name),
          getActiveAppLanguage()
        );

        if (response === 0) {
          const { saveTabsBeforeQuit } = await import('./stores/saveTabsBeforeQuit');
          if (await saveTabsBeforeQuit(dirtyTabs.map(tab => tab.id))) {
            window.lingua.forceClose();
          } else {
            window.lingua.cancelClose?.();
          }
        } else if (response === 1) {
          const { discardDirtyFileDraftsBeforeQuit } = await import('./stores/saveTabsBeforeQuit');
          discardDirtyFileDraftsBeforeQuit(dirtyTabs.map(tab => tab.id));
          window.lingua.forceClose();
        } else {
          window.lingua.cancelClose?.();
        }
      })();
    });
  }, []);

  const handleOpenDeveloperUtility = (utilityId?: DeveloperUtilityId) => {
    openUtilitiesWorkspaceTab(utilityId);
    closeOverlay();
    // Preserve the pre-workspace adoption signal: the telemetry enum still
    // names the event `overlay.opened`, but the surface id remains stable
    // so dashboards do not lose Utilities open counts.
    track('overlay.opened', { overlayId: 'utilities' });
  };

  useAppShortcuts({
    isRunning,
    run,
    stop,
    saveActiveTab,
    saveActiveTabAs,
    openFileFromDisk,
    activeTabId,
    closeTab,
    toggleSidebar: toggleExplorerOrToolList,
    toggleConsole,
    overlay,
    toggleOverlay,
    closeOverlay,
    openOverlay,
    handleOpenDeveloperUtility,
    exportProjectBundle,
  });

  // Keep overlay ownership in App while shared
  // producers request the snippets surface through the typed bus.
  useCommandListener('overlay.openSnippets', () => openOverlay('snippets'));
  useCommandListener('overlay.openRecipes', () => openOverlay('recipes'));
  useCommandListener('overlay.openProjectSearch', () => openOverlay('search'));
  useCommandListener('overlay.openImport', () => openOverlay('import-preview'));
  useCommandListener('overlay.openProjectTemplates', () => openOverlay('project-templates'));
  useCommandListener('plans.compare', () => openOverlay('compare-plans'));

  useLicenseSettingsNavigation(() => openOverlay('settings'));

  // Settings and paste importers request the
  // capsule-import overlay without reaching into App state.
  useCommandListener('capsule.openImport', () => openOverlay('capsule-import'));

  // Claim the typed originating surface for
  // capsule.browse_opened telemetry, then open the owned overlay.
  useCommandListener('capsule.openList', ({ surface }) => {
    claimCapsuleListSurface(surface);
    openOverlay('capsule-list');
  });

  // The tour provider closes the source overlay inside the same gesture.
  const handleStartGuidedTour = startTour;

  // Surface the web-build update banner at the top
  // of the chrome. Browser builds expose `window.lingua` through
  // src/web/adapter.ts, so gate on the explicit platform instead of
  // bridge presence.
  const showWebUpdateBanner = typeof window !== 'undefined' && window.lingua?.platform === 'web';

  return (
    <>
      <KeystrokeReactiveHooks />
      <DependencyDetectionHost />
      {showWebUpdateBanner ? <WebUpdateBanner /> : null}
      <AppLayout
        onOpenSettings={() => openOverlay('settings')}
        onOpenPalette={() => openOverlay('palette')}
        onOpenQuickOpen={() => openOverlay('quick-open')}
        onOpenSnippets={() => openOverlay('snippets')}
        onOpenUtilities={() => handleOpenDeveloperUtility()}
        onOpenRecipes={() => openOverlay('recipes')}
        utilitiesOpen={utilitiesWorkspaceActive}
      />
      <ShareLinkController />
      <AppOverlays
        overlay={overlay}
        openOverlay={openOverlay}
        closeOverlay={closeOverlay}
        onStartGuidedTour={handleStartGuidedTour}
        onOpenDeveloperUtility={handleOpenDeveloperUtility}
        run={run}
        isRunning={isRunning}
        exportProjectBundle={exportProjectBundle}
      />
      <FactoryRecoveryNotice />
      <FileSaveConflictHost />
      <SafeModeRecoveryNotice />
      <LiveAnnouncer />
      <FirstRunConsentModal />
      <NativeExecutionWarning />
      <NetworkAskDialog />
      <AiExplainCodeHost />
      <AiEditSelectionHost />
    </>
  );
}

/**
 * Hosts the eager hook that must react to every keystroke: auto-run.
 * Isolating it in a null-rendering leaf
 * keeps that churn out of AppChrome, whose re-render would otherwise
 * reconcile the entire shell (AppLayout, toolbar, file tree, status bar)
 * per keystroke.
 */
function KeystrokeReactiveHooks() {
  useAutoRun();
  return null;
}

export function App() {
  const [overlay, setOverlay] = useState<AppOverlay>('none');
  const { track } = useTelemetry();

  const openOverlay = (nextOverlay: Exclude<AppOverlay, 'none'>) => {
    setOverlay(nextOverlay);
    // Fire overlay.opened so a consenting user's telemetry can
    // reflect which panels got use. track is a no-op unless consent
    // is granted and the endpoint + kill-switch let it through; the
    // allowlist already includes overlay.opened with an overlayId string
    // property, so no allowlist churn here.
    track('overlay.opened', { overlayId: nextOverlay });
  };

  const toggleOverlay = (nextOverlay: Exclude<AppOverlay, 'none'>) => {
    setOverlay(currentOverlay => {
      const next = currentOverlay === nextOverlay ? 'none' : nextOverlay;
      if (next !== 'none') {
        track('overlay.opened', { overlayId: next });
      }
      return next;
    });
  };

  const closeOverlay = () => {
    setOverlay('none');
  };

  return (
    <ErrorBoundary region="shell">
      <GuidedTourProvider
        hasActiveOverlay={overlay !== 'none'}
        controls={{
          closeOverlay,
        }}
      >
        <AppChrome
          overlay={overlay}
          openOverlay={openOverlay}
          toggleOverlay={toggleOverlay}
          closeOverlay={closeOverlay}
        />
      </GuidedTourProvider>
    </ErrorBoundary>
  );
}
