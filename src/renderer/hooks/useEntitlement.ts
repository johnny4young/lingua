import { useSyncExternalStore } from 'react';
import { useLicenseStore, type LicenseStatus } from '../stores/licenseStore';
import {
  currentEffectiveTier,
  getLicenseClockSnapshot,
  resolveLiveLicenseStatus,
  subscribeLicenseClock,
} from '../stores/licenseSelectors';
import {
  type Entitlement,
  isEntitled,
} from '../../shared/entitlements';
import type { LicenseTier } from '../../shared/license';

/**
 * Live license status re-evaluated against `Date.now()` whenever the active
 * support window or offline grace deadline passes while the app remains open.
 */
export function useLiveLicenseStatus(): LicenseStatus {
  const status = useLicenseStore((state) => state.status);
  useSyncExternalStore(subscribeLicenseClock, getLicenseClockSnapshot, getLicenseClockSnapshot);
  return resolveLiveLicenseStatus(status);
}

/**
 * Resolve the current effective tier from the license store against the live
 * clock. Invalid or grace-expired licenses collapse to `free`.
 */
export function useEffectiveTier(): LicenseTier {
  const live = useLiveLicenseStatus();
  if (live.kind === 'active' || live.kind === 'grace') {
    return live.verification.payload.tier;
  }
  return 'free';
}

export { currentEffectiveTier };

/**
 * Return whether the current license tier grants a given entitlement.
 */
export function useEntitlement(entitlement: Entitlement): boolean {
  const tier = useEffectiveTier();
  return isEntitled(tier, entitlement);
}
