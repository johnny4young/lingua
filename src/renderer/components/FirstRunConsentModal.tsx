import { useTranslation } from 'react-i18next';
import { useSettingsStore } from '../stores/settingsStore';
import { isConsentManagedReportingAvailable } from '../utils/telemetryPolicy';
import { OverlayBackdrop, OverlayCard } from './ui/chrome';

/**
 * First-run consent prompt; mounts only on desktop builds where telemetry or
 * crash reporting is build-time enabled and `telemetryConsent === 'unset'`.
 */
export function FirstRunConsentModal() {
  const { t } = useTranslation();
  const telemetryConsent = useSettingsStore((state) => state.telemetryConsent);
  const setTelemetryConsent = useSettingsStore((state) => state.setTelemetryConsent);

  const isDesktop =
    typeof window !== 'undefined' &&
    Boolean(window.lingua) &&
    window.lingua.platform !== 'web';
  if (!isDesktop || !isConsentManagedReportingAvailable()) return null;
  if (telemetryConsent !== 'unset') return null;

  return (
    <OverlayBackdrop>
      <OverlayCard
        role="dialog"
        aria-modal="true"
        aria-labelledby="first-run-consent-title"
        className="w-[min(92vw,520px)] max-w-none"
        data-testid="first-run-consent-modal"
      >
        <div className="surface-header px-5 py-4">
          <h2
            id="first-run-consent-title"
            className="font-display text-h2 font-semibold tracking-[-0.02em] text-foreground"
          >
            {t('privacy.firstRun.title')}
          </h2>
        </div>
        <div className="space-y-4 px-5 py-5 text-body leading-6 text-muted">
          <p>{t('privacy.firstRun.body')}</p>
          <p className="text-body-sm text-muted/80">
            {t('privacy.firstRun.changeLater')}
          </p>
        </div>
        <div className="flex flex-wrap items-center justify-end gap-2 px-5 py-4 border-t border-border/80">
          <button
            type="button"
            className="button-secondary"
            onClick={() => setTelemetryConsent('declined')}
            data-testid="first-run-consent-decline"
          >
            {t('privacy.firstRun.decline')}
          </button>
          <button
            type="button"
            className="button-primary"
            onClick={() => setTelemetryConsent('granted')}
            data-testid="first-run-consent-allow"
          >
            {t('privacy.firstRun.allow')}
          </button>
        </div>
      </OverlayCard>
    </OverlayBackdrop>
  );
}
