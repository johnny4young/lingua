import { getPlan, baseSubscriptionCents } from '../catalog/plans.js';
import { priceAddons } from '../catalog/addons.js';
import { prorateBaseFees, sumProratedParts } from './proration.js';
import { applyVolumeDiscount } from './volumeTiers.js';
import { applyPromotions } from './promotions.js';

export function computeInvoice(tenant, invoice) {
  const plan = getPlan(invoice.planCode);
  const rawBase = baseSubscriptionCents(plan, invoice.activeSeats, invoice.apiCallsK);
  const prorated = prorateBaseFees(rawBase, invoice.activeDays ?? 30, invoice.cycleDays ?? 30);
  const subscriptionSubtotal = sumProratedParts(prorated);
  const addons = priceAddons(invoice.addons, invoice.activeSeats);

  const grossSubtotal = subscriptionSubtotal + addons.totalCents;
  const taxableSubtotal = subscriptionSubtotal + addons.taxableCents;
  const volume = applyVolumeDiscount(grossSubtotal, plan.tier, invoice.activeSeats);
  const taxableAfterVolume = Math.max(0, taxableSubtotal - volume.discount);

  const promoResult = applyPromotions(tenant, invoice, volume.net, taxableAfterVolume);
  return {
    invoiceId: invoice.id,
    tenantId: tenant.id,
    planCode: plan.code,
    region: tenant.region,
    grossSubtotal,
    volumeDiscount: volume.discount,
    ...promoResult,
  };
}
