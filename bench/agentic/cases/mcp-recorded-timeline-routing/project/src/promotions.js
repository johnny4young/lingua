import { roundBps, sumCents } from './money.js';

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

  const totalEligible = sumCents(legs.map(leg => leg.eligibleSubtotalCents));
  const uncappedOrderPromo = roundBps(totalEligible, promo.percentBps);
  const expectedOrderPromoCents =
    promo.maxCapCents !== null ? Math.min(uncappedOrderPromo, promo.maxCapCents) : uncappedOrderPromo;

  const updatedLegs = legs.map(leg => {
    const rawDiscount = roundBps(leg.eligibleSubtotalCents, promo.percentBps);
    const promoDiscountCents =
      promo.maxCapCents !== null ? Math.min(rawDiscount, promo.maxCapCents) : rawDiscount;
    return {
      ...leg,
      promoDiscountCents,
    };
  });

  return {
    legs: updatedLegs,
    promoTotalCents: sumCents(updatedLegs.map(leg => leg.promoDiscountCents)),
    expectedOrderPromoCents,
  };
}
