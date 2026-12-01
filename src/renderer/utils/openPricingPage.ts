import { useUIStore } from '../stores/uiStore';

/** Tier card ids on the public pricing page (`website/src/components/PricingTable.astro`). */
export const PRICING_PLAN_ANCHORS = ['pro', 'pro-lifetime', 'team'] as const;
export type PricingPlanAnchor = (typeof PRICING_PLAN_ANCHORS)[number];

/** The public pricing page in the interface language, optionally anchored to a tier. */
export function pricingUrl(language: string, plan?: PricingPlanAnchor): string {
  const base = language.startsWith('es') ? 'https://linguacode.dev/es/pricing' : 'https://linguacode.dev/pricing';
  return plan ? `${base}#${plan}` : base;
}

/** The public desktop releases page in the interface language. */
function downloadsUrl(language: string): string {
  return language.startsWith('es') ? 'https://linguacode.dev/es/releases' : 'https://linguacode.dev/releases';
}

export async function openPricingPage(language: string, plan?: PricingPlanAnchor): Promise<void> {
  try {
    if (await window.lingua.openExternal(pricingUrl(language, plan))) return;
  } catch {
    // The OS shell can refuse even a fixed trusted URL.
  }
  useUIStore.getState().pushStatusNotice({ tone: 'error', messageKey: 'license.benefits.pricingOpenFailed' });
}

export async function openDownloadsPage(language: string): Promise<void> {
  const url = downloadsUrl(language);
  try {
    if (window.lingua?.openExternal && (await window.lingua.openExternal(url))) return;
  } catch {
    // Fall back to window.open on web shells when openExternal is unavailable or refuses.
  }
  if (typeof window !== 'undefined' && typeof window.open === 'function') {
    window.open(url, '_blank', 'noopener,noreferrer');
  }
}
