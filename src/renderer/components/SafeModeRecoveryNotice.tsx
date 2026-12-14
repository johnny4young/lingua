import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { withoutSafeModeQuery } from '../../shared/safeMode';
import {
  getSafeModeRecoverableTabCount,
  restoreSessionFromSafeMode,
} from '../stores/sessionStore';
import {
  applyRecoveryStateAttr,
  exitSafeModeSession,
  isFactoryMode,
  isSafeModeSessionActive,
} from '../utils/safeBoot';
import { useTelemetry } from '../hooks/useTelemetry';

export function SafeModeRecoveryNotice() {
  const { t } = useTranslation();
  const { track } = useTelemetry();
  const [visible, setVisible] = useState(
    () => !isFactoryMode() && isSafeModeSessionActive()
  );
  const [restoring, setRestoring] = useState(false);
  const [recoverableTabs] = useState(() =>
    visible ? getSafeModeRecoverableTabCount() : 0
  );

  if (!visible) return null;

  const handleRestorePreviousSession = async () => {
    if (restoring) return;
    setRestoring(true);
    try {
      const tabCount = await restoreSessionFromSafeMode();
      if (typeof window !== 'undefined') {
        const cleanUrl = withoutSafeModeQuery(window.location.href);
        if (cleanUrl !== window.location.href) {
          try {
            window.history.replaceState(null, '', cleanUrl);
          } catch {
            // Best-effort — history.replaceState can fail on opaque origins.
          }
        }
      }
      applyRecoveryStateAttr('normal');
      if (tabCount > 0) {
        track('session.restored', { tabCount, source: 'prompt' });
      }
      setVisible(false);
    } catch {
      setRestoring(false);
    }
  };

  const handleExitSafeMode = () => {
    exitSafeModeSession();
    applyRecoveryStateAttr('normal');
    if (typeof window !== 'undefined') {
      const cleanUrl = withoutSafeModeQuery(window.location.href);
      if (cleanUrl === window.location.href) {
        window.location.reload();
      } else {
        window.location.href = cleanUrl;
      }
    }
  };

  return (
    <aside
      role="status"
      data-testid="safe-mode-recovery-notice"
      className="fixed left-1/2 top-4 z-[70] w-[min(42rem,calc(100vw-2rem))] -translate-x-1/2 rounded-2xl border border-warning/60 bg-background-elevated px-4 py-3 shadow-e3 shadow-black/30"
    >
      <p className="text-body font-semibold text-foreground">
        {t('recovery.safeModeNotice.title')}
      </p>
      <p className="mt-1 text-body leading-6 text-muted">
        {t('recovery.safeModeNotice.body')}
      </p>
      <div className="mt-3 flex flex-wrap gap-2">
        {recoverableTabs > 0 ? (
          <button
            type="button"
            disabled={restoring}
            onClick={() => void handleRestorePreviousSession()}
            data-testid="safe-mode-restore-session"
            className="button-primary"
          >
            {t('recovery.safeModeNotice.restoreSession')}
          </button>
        ) : null}
        <button
          type="button"
          disabled={restoring}
          onClick={handleExitSafeMode}
          data-testid="safe-mode-exit"
          className="button-secondary"
        >
          {t('recovery.safeModeNotice.exitSafeMode')}
        </button>
      </div>
    </aside>
  );
}
