import { allocateByWeight, roundBps, sumCents } from './money.js';

/**
 * Apply an order-level percentage promotion across fulfillment legs.
 * The order-level total is capped at `promo.maxCapCents` across the whole order.
 */
export function applyPromotions(order, legs) {
  const promo = order.promo;
  if (!promo || promo.percentBps <= 0) {
    return {
      legs: legs.map(leg => ({ ...leg, promoDiscountCents: 0 })),
      promoTotalCents: 0,
      expectedOrderPromoCents: 0,
    };
  }

  const eligibleWeights = legs.map(leg => leg.eligibleSubtotalCents);
  const totalEligible = sumCents(eligibleWeights);
  const uncappedOrderPromo = roundBps(totalEligible, promo.percentBps);
  const expectedOrderPromoCents =
    promo.maxCapCents !== null ? Math.min(uncappedOrderPromo, promo.maxCapCents) : uncappedOrderPromo;

  const primaryIndex = Math.max(0, legs.findIndex(leg => leg.isPrimary));
  const shares = allocateByWeight(expectedOrderPromoCents, eligibleWeights, primaryIndex);

  const updatedLegs = legs.map((leg, index) => ({
    ...leg,
    promoDiscountCents: shares[index] ?? 0,
  }));

  return {
    legs: updatedLegs,
    promoTotalCents: sumCents(updatedLegs.map(leg => leg.promoDiscountCents)),
    expectedOrderPromoCents,
  };
}
