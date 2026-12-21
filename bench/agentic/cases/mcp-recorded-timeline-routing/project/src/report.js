import { formatCents } from './money.js';

export function formatSettlementReport(settlement) {
  const cur = settlement.currency;
  const lines = [
    `Order: ${settlement.orderId} (${settlement.legCount} leg${settlement.legCount === 1 ? '' : 's'})`,
    `Gross subtotal: ${formatCents(settlement.grossSubtotalCents, cur)}`,
    `Promo allocated: ${formatCents(settlement.promoAllocatedCents, cur)} (expected ${formatCents(settlement.expectedOrderPromoCents, cur)})`,
    `Tier rebates: ${formatCents(settlement.tierRebateTotalCents, cur)}`,
    `Freight: ${formatCents(settlement.freightTotalCents, cur)}`,
    `Duty: ${formatCents(settlement.dutyTotalCents, cur)}`,
    `Tax: ${formatCents(settlement.taxTotalCents, cur)}`,
    `Brokerage allocated: ${formatCents(settlement.brokerageAllocatedCents, cur)} (expected ${formatCents(settlement.brokerageExpectedCents, cur)})`,
    `Handling allocated: ${formatCents(settlement.handlingAllocatedCents, cur)} (expected ${formatCents(settlement.handlingExpectedCents, cur)})`,
    `Leg sum: ${formatCents(settlement.legSumCents, cur)}`,
    `Order expected: ${formatCents(settlement.orderExpectedTotalCents, cur)}`,
    `Reconciliation delta: ${settlement.reconciliationDeltaCents} cents`,
  ];
  return lines.join('\n');
}
