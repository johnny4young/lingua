import { useEffect, useState } from 'react';
import { trialDaysLeft, trialLengthDays } from '../../shared/plans';
import { useEffectiveTier, useLiveLicenseStatus } from './useEntitlement';

const HOUR_MS = 3_600_000;

export interface TrialStatus {
  readonly daysLeft: number;
  readonly totalDays: number;
  /** Past the support window: still Pro during grace, but the trial is over. */
  readonly ended: boolean;
}

/** The verified trial's days, refreshed hourly so an open window does not show yesterday's count. */
export function useTrialStatus(): TrialStatus | null {
  const tier = useEffectiveTier();
  const status = useLiveLicenseStatus();
  const trial = tier === 'trial' && (status.kind === 'active' || status.kind === 'grace') ? status : null;
  const activeEndsAt = trial?.kind === 'active' ? trial.verification.supportWindowEndsAt : null;
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (activeEndsAt === null) return;
    const refresh = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      setNow(Date.now());
    };
    const timer = window.setInterval(refresh, HOUR_MS);
    window.addEventListener('focus', refresh);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('focus', refresh);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [activeEndsAt]);
  if (!trial) return null;
  const { issuedAt, supportWindowEndsAt } = trial.verification.payload;
  const daysLeft = trial.kind === 'grace' ? 0 : trialDaysLeft(supportWindowEndsAt, now);
  return { daysLeft, totalDays: trialLengthDays(issuedAt, supportWindowEndsAt), ended: trial.kind === 'grace' || daysLeft === 0 };
}
