import { useLicenseStore } from './licenseStore';
import { entitledTier, type LicenseTier } from '../../shared/license';

/**
 * Non-React license selectors.
 *
 * `currentEffectiveTier` used to live in `hooks/useEntitlement.ts`, which
 * meant every store that gates on tier (editor tab budget, snippets,
 * appearance packs, histories) imported FROM the hooks layer — a
 * stores → hooks edge that inverts the documented direction (hooks
 * coordinate stores, never the reverse) and left a latent init-order
 * cycle: the day `useEntitlement` transitively touches an editor store,
 * Zustand initialization breaks at runtime, not at compile time. The
 * selector lives here now; `useEntitlement` re-exports it so hook-side
 * call sites keep their import path.
 */

/**
 * Non-hook reader for stores and imperative code that cannot take a hook
 * dependency. Returns the tier snapshotted at the moment of the call.
 */
export function currentEffectiveTier(): LicenseTier {
  return entitledTier(useLicenseStore.getState().status);
}
