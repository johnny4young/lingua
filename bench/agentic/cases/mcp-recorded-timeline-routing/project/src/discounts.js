import { roundBps, sumCents } from './money.js';

const TIER_REBATE_BPS = Object.freeze({
  standard: 0,
  silver: 150,
  gold: 300,
  enterprise: 450,
});

export function applyTierRebates(order, legs) {
  const rebateBps = TIER_REBATE_BPS[order.customerTier] ?? 0;
  const updatedLegs = legs.map(leg => {
    const afterPromo = Math.max(0, leg.subtotalCents - leg.promoDiscountCents);
    const tierRebateCents = roundBps(afterPromo, rebateBps);
    const netMerchandiseCents = Math.max(0, afterPromo - tierRebateCents);
    return {
      ...leg,
      tierRebateCents,
      netMerchandiseCents,
    };
  });
  return {
    legs: updatedLegs,
    tierRebateTotalCents: sumCents(updatedLegs.map(leg => leg.tierRebateCents)),
  };
}
