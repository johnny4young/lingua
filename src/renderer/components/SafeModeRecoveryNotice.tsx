import { useState, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import { withoutSafeModeQuery } from '../../shared/safeMode';
import { setStagedRowEdits, stagedRowEdits } from '../runtime/sqlStagedEdits';
import { useEditorStore } from '../stores/editorStore';
import { flushNotebookDocumentDrafts } from '../stores/notebookDocumentDrafts';
import {
  getSafeModeRecoverableTabCount,
  useSessionStore,
} from '../stores/sessionStore';
import {
  applyRecoveryStateAttr,
  exitSafeModeSession,
  isFactoryModeSessionActive,
  isSafeModeSessionActive,
  subscribeSafeModeSession,
} from '../utils/safeBoot';
import { useTelemetry } from '../hooks/useTelemetry';

function confirmExitWithUnsavedWork(t: ReturnType<typeof useTranslation>['t']): boolean {
  const canConfirm = typeof window !== 'undefined' && typeof window.confirm === 'function';
  const staged = stagedRowEdits();
  if (
    staged &&
    canConfirm &&
    !window.confirm(t('sqlWorkspace.edits.leaveConfirm', { count: staged.count }))
  ) {
    return false;
  }
  for (const tab of useEditorStore.getState().tabs) {
    flushNotebookDocumentDrafts(tab.id);
  }
  const dirtyCount = useEditorStore.getState().tabs.filter(tab => tab.isDirty).length;
  if (
    dirtyCount > 0 &&
    canConfirm &&
    !window.confirm(t('recovery.safeModeNotice.exitUnsavedConfirm', { count: dirtyCount }))
  ) {
    return false;
  }
  return true;
}

function reloadWithoutSafeModeParam(): void {
  if (typeof window === 'undefined') return;
  const cleanUrl = withoutSafeModeQuery(window.location.href);
  if (cleanUrl === window.location.href) {
    window.location.reload();
  } else {
    window.location.href = cleanUrl;
  }
}

function RecoveryBanner({
  testId,
  restoreTestId,
  exitTestId,
  titleKey,
  bodyKey,
  exitKey,
}: {
  testId: string;
  restoreTestId: string;
  exitTestId: string;
  titleKey: string;
  bodyKey: string;
  exitKey: string;
}) {
  const { t } = useTranslation();
  const { track } = useTelemetry();
  const [restoring, setRestoring] = useState(false);
  const recoverableTabs = getSafeModeRecoverableTabCount();

  const handleRestorePreviousSession = async () => {
    if (restoring) return;
    setRestoring(true);
    try {
      await useSessionStore.getState().restoreSession();
      if (recoverableTabs > 0) {
        track('session.restored', { tabCount: recoverableTabs, source: 'prompt' });
      }
    } catch {
      // Failed restores keep the quarantine snapshot intact for another attempt.
    } finally {
      setRestoring(false);
    }
  };

  const handleExit = () => {
    if (!confirmExitWithUnsavedWork(t)) return;
    // Disarm web `beforeunload` guards (staged SQL edits and ephemeral-storage
    // dirty tabs) after the user already confirmed discarding unsaved work, so
    // the browser does not show a second prompt after recovery state is cleared.
    setStagedRowEdits(null);
    useEditorStore.setState(state =>
      state.tabs.some(tab => tab.isDirty)
        ? { tabs: state.tabs.map(tab => (tab.isDirty ? { ...tab, isDirty: false } : tab)) }
        : state
    );
    exitSafeModeSession();
    applyRecoveryStateAttr('normal');
    reloadWithoutSafeModeParam();
  };

  return (
    <aside
      role="status"
      data-testid={testId}
      className="fixed left-1/2 top-4 z-[70] w-[min(42rem,calc(100vw-2rem))] -translate-x-1/2 rounded-2xl border border-warning/60 bg-background-elevated px-4 py-3 shadow-e3 shadow-black/30"
    >
      <p className="text-body font-semibold text-foreground">{t(titleKey)}</p>
      <p className="mt-1 text-body leading-6 text-muted">{t(bodyKey)}</p>
      <div className="mt-3 flex flex-wrap gap-2">
        {recoverableTabs > 0 ? (
          <button
            type="button"
            disabled={restoring}
            onClick={() => void handleRestorePreviousSession()}
            data-testid={restoreTestId}
            className="button-primary"
          >
            {t('recovery.safeModeNotice.restoreSession')}
          </button>
        ) : null}
        <button
          type="button"
          disabled={restoring}
          onClick={handleExit}
          data-testid={exitTestId}
          className="button-secondary"
        >
          {t(exitKey)}
        </button>
      </div>
    </aside>
  );
}

export function SafeModeRecoveryNotice() {
  // Restoring from the palette or Start ends safe mode too.
  const safeModeActive = useSyncExternalStore(subscribeSafeModeSession, isSafeModeSessionActive);
  const factoryActive = useSyncExternalStore(subscribeSafeModeSession, isFactoryModeSessionActive);
  if (!safeModeActive || factoryActive) return null;

  return (
    <RecoveryBanner
      testId="safe-mode-recovery-notice"
      restoreTestId="safe-mode-restore-session"
      exitTestId="safe-mode-exit"
      titleKey="recovery.safeModeNotice.title"
      bodyKey="recovery.safeModeNotice.body"
      exitKey="recovery.safeModeNotice.exitSafeMode"
    />
  );
}

export function FactoryRecoveryNotice() {
  const factoryActive = useSyncExternalStore(subscribeSafeModeSession, isFactoryModeSessionActive);
  if (!factoryActive) return null;

  return (
    <RecoveryBanner
      testId="factory-recovery-notice"
      restoreTestId="factory-mode-restore-session"
      exitTestId="factory-mode-exit"
      titleKey="recovery.factoryNotice.title"
      bodyKey="recovery.factoryNotice.body"
      exitKey="recovery.factoryNotice.exit"
    />
  );
}
