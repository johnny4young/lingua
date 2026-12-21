import { sumCents } from './money.js';

/**
 * Allocate order-level customs brokerage and handling fees across fulfillment
 * legs proportionally by each leg's net merchandise value.
 */
export function allocateOrderFees(order, legs) {
  const brokerageTotal = order.brokerageFeeCents;
  const handlingTotal = order.handlingFeeCents;
  const totalWeight = sumCents(legs.map(leg => leg.netMerchandiseCents));

  const updatedLegs = legs.map(leg => {
    if (totalWeight <= 0) {
      return {
        ...leg,
        brokerageShareCents: leg.isPrimary ? brokerageTotal : 0,
        handlingShareCents: leg.isPrimary ? handlingTotal : 0,
      };
    }
    const brokerageShareCents = Math.round((brokerageTotal * leg.netMerchandiseCents) / totalWeight);
    const handlingShareCents = Math.round((handlingTotal * leg.netMerchandiseCents) / totalWeight);
    return {
      ...leg,
      brokerageShareCents,
      handlingShareCents,
    };
  });

  return {
    legs: updatedLegs,
    brokerageAllocatedCents: sumCents(updatedLegs.map(leg => leg.brokerageShareCents)),
    handlingAllocatedCents: sumCents(updatedLegs.map(leg => leg.handlingShareCents)),
  };
}
