import { useId } from 'react';
import { useTranslation } from 'react-i18next';
import { useStartTrial } from '../../hooks/useStartTrial';
import { SpecRow } from '../ui/SpecRow';

/**
 * Trial start CTA.
 *
 * Sits under `status.kind === 'free'` in LicenseSection. Posts the
 * email/device tuple to `POST /trials/start`; on success the worker
 * returns a signed token in the body which we feed straight into
 * `setLicenseToken` for auto-paste so the user lands on Active
 * without ever seeing a token paste step.
 *
 * Duplicate-email branch surfaces an inline "Recover token" button
 * the user can click to trigger `/licenses/recover/start` (filed in
 * RecoveryCta — emitted by LicenseSection on the
 * `setRecoveryEmailHint`-style state, not directly here).
 */
export function TrialCta({
  onRequestRecovery,
  last = false,
}: {
  onRequestRecovery?: (email: string) => void;
  /** Drops the bottom hairline when this is the final row in its SpecCard. */
  last?: boolean;
}) {
  const { t } = useTranslation();
  const { email, changeEmail, emailError, busy, start } = useStartTrial({ onRequestRecovery });
  const emailErrorId = useId();

  return (
    <SpecRow
      last={last}
      label={t('license.trial.title')}
      description={t('license.trial.body')}
      control={
        <div className="flex w-full max-w-[280px] flex-col items-end gap-2">
          <input
            type="email"
            aria-label={t('license.trial.emailLabel')}
            placeholder={t('license.trial.emailPlaceholder')}
            value={email}
            spellCheck={false}
            autoComplete="email"
            onChange={(event) => changeEmail(event.target.value)}
            data-testid="trial-email-input"
            aria-invalid={emailError}
            aria-describedby={emailError ? emailErrorId : undefined}
            className={`w-full rounded-md border bg-bg-base px-3 py-2 text-body-sm text-fg-base outline-none transition-colors placeholder:text-fg-subtle ${
              emailError
                ? 'border-error/70 focus:border-error'
                : 'border-border-default focus:border-accent/55'
            }`}
          />
          {emailError ? (
            <p
              id={emailErrorId}
              role="alert"
              data-testid="trial-email-error"
              className="w-full text-body-sm text-error"
            >
              {t('license.trial.invalidEmail')}
            </p>
          ) : null}
          <button
            type="button"
            onClick={() => void start()}
            disabled={busy || email.trim().length === 0}
            data-testid="trial-start"
            className="button-primary disabled:cursor-not-allowed disabled:opacity-40"
          >
            {busy ? t('license.trial.starting') : t('license.trial.startCta')}
          </button>
        </div>
      }
    />
  );
}
