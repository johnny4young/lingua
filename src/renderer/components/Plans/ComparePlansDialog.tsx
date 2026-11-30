import { useId, useState } from 'react';
import { Check, ExternalLink, Minus, Sparkles } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { FREE_TIER_LIMITS } from '../../../shared/entitlements';
import { PLAN_ROWS, TRIAL_DAYS, type PlanRow, type PlanValue } from '../../../shared/plans';
import type { Language } from '../../types/language';
import { useTrialStatus } from '../../hooks/useTrialStatus';
import { useEffectiveTier } from '../../hooks/useEntitlement';
import { getDeviceName, getOrMintDeviceId, getOs } from '../../services/deviceFingerprint';
import { startTrial } from '../../services/trialServer';
import { emitCommand } from '../../stores/commandBus';
import { useLicenseStore } from '../../stores/licenseStore';
import { useUIStore } from '../../stores/uiStore';
import { isLikelyEmail } from '../../utils/email';
import { languageLabel } from '../../utils/languageMeta';
import { openPricingPage, type PricingPlanAnchor } from '../../utils/openPricingPage';
import { cn } from '../../utils/cn';
import { ModalShell } from '../ui/ModalShell';

const PRICING_CARDS: ReadonlyArray<{
  readonly id: 'monthly' | 'pro' | 'team';
  readonly anchor: PricingPlanAnchor;
  readonly highlight?: boolean;
}> = [
  { id: 'monthly', anchor: 'pro' },
  { id: 'pro', anchor: 'pro-lifetime', highlight: true },
  { id: 'team', anchor: 'team' },
];

function PlanCell({ value, unit }: { value: PlanValue; unit: PlanRow['unit'] }) {
  const { t, i18n } = useTranslation();
  if (value === true) return <Check size={14} aria-label={t('plans.included')} className="text-success-fg" />;
  if (value === false) return <Minus size={14} aria-label={t('plans.notIncluded')} className="text-fg-subtle" />;
  if (typeof value === 'number') {
    const formatted = value.toLocaleString(i18n.language);
    return <span>{unit ? t(`plans.${unit}`, { count: value, formatted }) : formatted}</span>;
  }
  if (value === 'freeLanguages') {
    return <span>{FREE_TIER_LIMITS.allowedLanguages.map(language => languageLabel(language as Language)).join(', ')}</span>;
  }
  return <span>{t(`plans.value.${value}`)}</span>;
}

/** The single Free against Pro table every PRO chip opens, with in-place trial activation and direct pricing tiers. */
export function ComparePlansDialog({ onClose }: { onClose: () => void }) {
  const { t, i18n } = useTranslation();
  const tier = useEffectiveTier();
  const trial = useTrialStatus();
  const paid = tier !== 'free';
  const setLicenseToken = useLicenseStore(s => s.setLicenseToken);
  const pushStatusNotice = useUIStore(s => s.pushStatusNotice);

  const [trialOpen, setTrialOpen] = useState(false);
  const [email, setEmail] = useState('');
  const [emailError, setEmailError] = useState(false);
  const [busy, setBusy] = useState(false);
  const emailErrorId = useId();

  const openAccount = () => {
    onClose();
    emitCommand('settings.openLicense');
  };

  const handleStartTrial = async () => {
    if (busy) return;
    const trimmed = email.trim();
    if (trimmed.length === 0) return;
    if (!isLikelyEmail(trimmed)) {
      setEmailError(true);
      return;
    }
    setBusy(true);
    try {
      const result = await startTrial({
        email: trimmed,
        deviceId: getOrMintDeviceId(),
        deviceName: getDeviceName(),
        os: getOs(),
      });
      if (result.ok) {
        const next = await setLicenseToken(result.token);
        if (next.kind === 'active' || next.kind === 'grace') {
          pushStatusNotice({ tone: 'success', messageKey: 'license.trial.notice.activated' });
          setEmail('');
          setTrialOpen(false);
          return;
        }
        pushStatusNotice({ tone: 'error', messageKey: 'license.notice.invalid' });
        return;
      }
      switch (result.reason) {
        case 'trial-unavailable':
          pushStatusNotice({ tone: 'info', messageKey: 'license.trial.notice.unavailable' });
          if (result.canRecover) openAccount();
          return;
        case 'rate-limited':
          pushStatusNotice({ tone: 'error', messageKey: 'license.trial.notice.rateLimited' });
          return;
        case 'not-implemented':
        case 'disabled':
          pushStatusNotice({ tone: 'error', messageKey: 'license.trial.notice.disabled' });
          return;
        case 'invalid-input':
          setEmailError(true);
          pushStatusNotice({ tone: 'error', messageKey: 'license.trial.notice.invalidEmail' });
          return;
        case 'unsupported-protocol':
          pushStatusNotice({ tone: 'error', messageKey: 'license.notice.invalid.unsupportedProtocol' });
          return;
        case 'unreachable':
        case 'server-error':
        default:
          pushStatusNotice({ tone: 'error', messageKey: 'license.trial.notice.unreachable' });
          return;
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <ModalShell
      onClose={onClose}
      scrim="veil"
      size="max-w-[640px]"
      labelledById="compare-plans-title"
      headerClose="button"
      closeLabel={t('plans.close')}
      footer={false}
      bodyMaxHeightClassName="max-h-[min(82vh,760px)]"
      header={
        <h2 id="compare-plans-title" className="text-body font-semibold text-fg-base">
          {t('plans.title')}
        </h2>
      }
    >
      <div className="space-y-3 p-4" data-testid="compare-plans">
        {trial ? (
          <p className="rounded-lg border border-accent bg-accent/10 px-3 py-2 text-body-sm text-fg-base" data-testid="compare-plans-trial">
            {trial.ended ? t('plans.trialEnded') : t('plans.trialLeft', { count: trial.daysLeft, total: trial.totalDays })}
          </p>
        ) : !paid ? (
          <div className="space-y-2 rounded-lg border border-accent bg-accent/10 px-3 py-2.5" data-testid="compare-plans-trial">
            <div className="flex items-center gap-3">
              <Sparkles size={14} aria-hidden="true" className="shrink-0 text-accent-fg" />
              <span className="min-w-0 flex-1 text-body-sm font-medium text-fg-base">{t('plans.tryPro', { count: TRIAL_DAYS })}</span>
              {!trialOpen ? (
                <button
                  type="button"
                  onClick={() => setTrialOpen(true)}
                  data-testid="compare-plans-start-trial"
                  className="button-primary h-7 shrink-0 px-2.5 text-caption"
                >
                  {t('plans.startTrial')}
                </button>
              ) : null}
            </div>
            {trialOpen ? (
              <form
                noValidate
                onSubmit={event => {
                  event.preventDefault();
                  void handleStartTrial();
                }}
                className="flex flex-wrap items-start gap-2 pt-0.5"
              >
                <div className="min-w-0 flex-1">
                  <input
                    type="email"
                    autoFocus
                    aria-label={t('license.trial.emailLabel')}
                    placeholder={t('license.trial.emailPlaceholder')}
                    value={email}
                    spellCheck={false}
                    autoComplete="email"
                    onChange={event => {
                      setEmail(event.target.value);
                      if (emailError) setEmailError(false);
                    }}
                    data-testid="trial-email-input"
                    aria-invalid={emailError}
                    aria-describedby={emailError ? emailErrorId : undefined}
                    className={cn(
                      'w-full rounded-md border bg-bg-base px-2.5 py-1.5 text-body-sm text-fg-base outline-none transition-colors placeholder:text-fg-subtle',
                      emailError ? 'border-error/70 focus:border-error' : 'border-border-default focus:border-accent/55'
                    )}
                  />
                  {emailError ? (
                    <p id={emailErrorId} role="alert" data-testid="trial-email-error" className="mt-1 text-caption text-error-fg">
                      {t('license.trial.invalidEmail')}
                    </p>
                  ) : null}
                </div>
                <button
                  type="submit"
                  disabled={busy || email.trim().length === 0}
                  data-testid="trial-start"
                  className="button-primary h-8 shrink-0 px-3 text-caption disabled:cursor-not-allowed disabled:opacity-40"
                >
                  {busy ? t('license.trial.starting') : t('plans.startTrial')}
                </button>
              </form>
            ) : null}
          </div>
        ) : null}

        <div className="grid grid-cols-3 gap-2" data-testid="compare-plans-pricing-cards">
          {PRICING_CARDS.map(card => (
            <button
              key={card.id}
              type="button"
              onClick={() => void openPricingPage(i18n.language, card.anchor)}
              data-testid={`compare-plans-card-${card.id}`}
              className={cn(
                'focus-ring group flex flex-col items-start rounded-lg border px-3 py-2 text-left transition-colors',
                card.highlight
                  ? 'border-accent bg-accent/10 hover:bg-accent/15'
                  : 'border-border-subtle bg-bg-surface hover:border-border-default hover:bg-bg-inset'
              )}
            >
              <span className="flex w-full items-center justify-between text-caption font-semibold text-fg-base">
                <span>{t(`plans.tier.${card.id}.name`)}</span>
                <ExternalLink size={12} aria-hidden="true" className="text-fg-subtle transition-colors group-hover:text-fg-base" />
              </span>
              <span className="mt-1 font-mono text-body font-semibold text-fg-base">
                {t(`plans.tier.${card.id}.price`)}
              </span>
              <span className="text-micro text-fg-muted">{t(`plans.tier.${card.id}.cadence`)}</span>
            </button>
          ))}
        </div>

        <table className="w-full border-collapse text-body-sm">
          <thead>
            <tr className="text-left font-mono text-micro uppercase tracking-[0.16em] text-fg-subtle">
              <th scope="col" className="py-1.5 font-semibold">
                <span className="sr-only">{t('plans.feature')}</span>
              </th>
              {(['free', 'pro'] as const).map(plan => (
                <th key={plan} scope="col" className={cn('py-1.5 font-semibold', plan === 'free' ? 'w-48' : 'w-32', (plan === 'pro') === paid && 'text-accent-fg')}>
                  {t(`plans.column.${plan}`)}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {PLAN_ROWS.map(row => (
              <tr key={row.id} className="border-t border-border-subtle" data-testid={`compare-plans-row-${row.id}`}>
                <th scope="row" className="py-1.5 pr-3 text-left font-normal text-fg-base">
                  {t(`plans.row.${row.id}`)}
                </th>
                <td className="py-1.5 pr-3 text-fg-muted">
                  <PlanCell value={row.free} unit={row.unit} />
                </td>
                <td className="py-1.5 text-fg-base">
                  <PlanCell value={row.pro} unit={row.unit} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>

        <div className="flex justify-end gap-2 border-t border-border-subtle pt-3">
          <button type="button" onClick={() => void openPricingPage(i18n.language)} data-testid="compare-plans-pricing" className="button-secondary h-7 px-2.5 text-caption">
            {t('plans.pricing')}
          </button>
          <button type="button" onClick={openAccount} data-testid="compare-plans-license" className="button-secondary h-7 px-2.5 text-caption">
            {t('plans.applyLicense')}
          </button>
        </div>
      </div>
    </ModalShell>
  );
}
