import { applyRegionalRules } from '../tax/regional.js';
import { percentOf, clampCents } from './rounding.js';
import { readBucket, recordBucket } from './couponState.js';

export function resolveCouponKey(tenant, coupon) {
  if (coupon.scope === 'global') return coupon.code;
  if (coupon.stackable && coupon.kind === 'tiered') return coupon.code;
  return `${tenant.id}:${coupon.code}`;
}

export function evaluateCouponAmount(subtotalCents, coupon) {
  if (subtotalCents < (coupon.minSubtotalCents ?? 0)) return 0;
  if (coupon.kind === 'percent') return percentOf(subtotalCents, coupon.value);
  if (coupon.kind === 'fixed') return Math.min(subtotalCents, coupon.value);
  if (coupon.kind === 'tiered') {
    const base = subtotalCents >= 150000 ? coupon.highBps : coupon.lowBps;
    return percentOf(subtotalCents, base);
  }
  return 0;
}

export function applyPromotions(tenant, invoice, baseNetCents, taxableBaseCents) {
  let remaining = baseNetCents;
  let taxableRemaining = taxableBaseCents;
  let couponDiscount = 0;
  const applied = [];

  const sorted = [...(invoice.coupons ?? [])].sort((a, b) => (a.priority ?? 10) - (b.priority ?? 10));
  for (const coupon of sorted) {
    if (coupon.expired) continue;
    const key = resolveCouponKey(tenant, coupon);
    const alreadyUsed = readBucket(key);
    const cap = coupon.maxCents ?? Number.MAX_SAFE_INTEGER;
    const available = Math.max(0, cap - alreadyUsed);
    if (available === 0) continue;

    const raw = evaluateCouponAmount(remaining, coupon);
    const grant = Math.min(raw, available, remaining);
    if (grant <= 0) continue;

    recordBucket(key, grant);
    remaining -= grant;
    if (coupon.reducesTaxableBase !== false) {
      taxableRemaining = clampCents(taxableRemaining - grant);
    }
    couponDiscount += grant;
    applied.push({ code: coupon.code, grant });
    if (!coupon.stackable) break;
  }

  const taxed = applyRegionalRules(tenant, invoice, remaining, taxableRemaining);
  return {
    couponDiscount,
    appliedCoupons: applied,
    postCouponNet: remaining,
    ...taxed,
  };
}

export function listEligibleCoupons(coupons, subtotalCents) {
  return (coupons ?? []).filter(c => !c.expired && subtotalCents >= (c.minSubtotalCents ?? 0));
}

export function totalCouponCaps(coupons) {
  return (coupons ?? []).reduce((acc, c) => acc + (c.maxCents ?? 0), 0);
}
