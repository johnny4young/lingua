import { ingestOrder } from './ingest.js';
import { buildShipmentLegs } from './splitShipment.js';
import { normalizeLegs } from './normalize.js';
import { applyPromotions } from './promotions.js';
import { applyTierRebates } from './discounts.js';
import { computeFreight } from './freight.js';
import { computeCustoms } from './customs.js';
import { computeTax } from './tax.js';
import { allocateOrderFees } from './allocation.js';
import { buildLedger } from './ledger.js';

export function settleOrder(rawOrder) {
  const order = ingestOrder(rawOrder);
  const rawLegs = buildShipmentLegs(order);
  const normalizedLegs = normalizeLegs(order, rawLegs);
  const promoResult = applyPromotions(order, normalizedLegs);
  const rebateResult = applyTierRebates(order, promoResult.legs);
  const freightResult = computeFreight(order, rebateResult.legs);
  const customsResult = computeCustoms(order, freightResult.legs);
  const taxResult = computeTax(order, customsResult.legs);
  const feeResult = allocateOrderFees(order, taxResult.legs);
  const ledger = buildLedger(order, feeResult.legs, promoResult.expectedOrderPromoCents);

  return {
    orderId: order.orderId,
    currency: order.currency,
    international: order.destination.international,
    legCount: ledger.legs.length,
    brokerageExpectedCents: order.brokerageFeeCents,
    handlingExpectedCents: order.handlingFeeCents,
    ...ledger,
  };
}
