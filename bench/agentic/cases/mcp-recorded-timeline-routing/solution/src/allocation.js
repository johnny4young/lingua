import { allocateByWeight, sumCents } from './money.js';

/**
 * Allocate order-level customs brokerage and handling fees across fulfillment
 * legs proportionally by each leg's net merchandise value.
 */
export function allocateOrderFees(order, legs) {
  const brokerageTotal = order.brokerageFeeCents;
  const handlingTotal = order.handlingFeeCents;
  const weights = legs.map(leg => leg.netMerchandiseCents);
  const primaryIndex = Math.max(0, legs.findIndex(leg => leg.isPrimary));

  const brokerageShares = allocateByWeight(brokerageTotal, weights, primaryIndex);
  const handlingShares = allocateByWeight(handlingTotal, weights, primaryIndex);

  const updatedLegs = legs.map((leg, index) => ({
    ...leg,
    brokerageShareCents: brokerageShares[index] ?? 0,
    handlingShareCents: handlingShares[index] ?? 0,
  }));

  return {
    legs: updatedLegs,
    brokerageAllocatedCents: sumCents(updatedLegs.map(leg => leg.brokerageShareCents)),
    handlingAllocatedCents: sumCents(updatedLegs.map(leg => leg.handlingShareCents)),
  };
}
