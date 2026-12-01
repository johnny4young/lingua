import { entitledTier, type LicenseTier } from '../shared/license';
import type { LicenseSnapshot } from '../shared/licenseSnapshot';

/** The tier main trusts: the verified token's until its grace ends on the live clock, else Free. */
export function licenseTier(snapshot: Pick<LicenseSnapshot, 'status'>, now = Date.now()): LicenseTier {
  return entitledTier(snapshot.status, now);
}
