import { sumCents } from './money.js';

export function buildLedger(order, legs, expectedOrderPromoCents) {
  const legTotals = legs.map(leg => {
    const legSettlementCents =
      leg.netMerchandiseCents +
      leg.freightCents +
      leg.dutyCents +
      leg.taxCents +
      leg.brokerageShareCents +
      leg.handlingShareCents;
    return {
      ...leg,
      legSettlementCents,
    };
  });

  const grossSubtotalCents = sumCents(legTotals.map(leg => leg.subtotalCents));
  const promoAllocatedCents = sumCents(legTotals.map(leg => leg.promoDiscountCents));
  const tierRebateTotalCents = sumCents(legTotals.map(leg => leg.tierRebateCents));
  const freightTotalCents = sumCents(legTotals.map(leg => leg.freightCents));
  const dutyTotalCents = sumCents(legTotals.map(leg => leg.dutyCents));
  const taxTotalCents = sumCents(legTotals.map(leg => leg.taxCents));
  const brokerageAllocatedCents = sumCents(legTotals.map(leg => leg.brokerageShareCents));
  const handlingAllocatedCents = sumCents(legTotals.map(leg => leg.handlingShareCents));

  const legSumCents = sumCents(legTotals.map(leg => leg.legSettlementCents));
  const expectedNetMerchCents = Math.max(0, grossSubtotalCents - expectedOrderPromoCents - tierRebateTotalCents);
  const orderExpectedTotalCents =
    expectedNetMerchCents +
    freightTotalCents +
    dutyTotalCents +
    taxTotalCents +
    order.brokerageFeeCents +
    order.handlingFeeCents;

  return {
    legs: legTotals,
    grossSubtotalCents,
    promoAllocatedCents,
    expectedOrderPromoCents,
    tierRebateTotalCents,
    freightTotalCents,
    dutyTotalCents,
    taxTotalCents,
    brokerageAllocatedCents,
    handlingAllocatedCents,
    legSumCents,
    orderExpectedTotalCents,
    reconciliationDeltaCents: legSumCents - orderExpectedTotalCents,
  };
}
