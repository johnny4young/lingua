import { percentOf, clampCents } from '../pricing/rounding.js';
import { reconcileWallet } from '../wallet/reconcile.js';
import { effectiveTaxRateBps, getTaxRule } from './jurisdictions.js';
import { exemptionReason, isTaxExempt, taxableFractionBps } from './exemptions.js';

export function computeRegionalTax(tenant, invoice, taxableBaseCents) {
  const rule = getTaxRule(tenant.region);
  const exempt = isTaxExempt(tenant, invoice);
  const reason = exemptionReason(tenant, invoice);
  if (exempt) {
    return {
      region: rule.region,
      rateBps: 0,
      taxCents: 0,
      exemption: reason,
    };
  }
  const fractionBps = taxableFractionBps(tenant, invoice);
  const adjustedBase = percentOf(clampCents(taxableBaseCents), fractionBps);
  const rateBps = effectiveTaxRateBps(tenant.region, invoice.hasDigitalService === true);
  const taxCents = percentOf(adjustedBase, rateBps);
  return {
    region: rule.region,
    rateBps,
    taxCents,
    exemption: reason,
  };
}

export function applyRegionalRules(tenant, invoice, postCouponNetCents, taxableBaseCents) {
  const tax = computeRegionalTax(tenant, invoice, taxableBaseCents);
  const grossCents = postCouponNetCents + tax.taxCents;
  const wallet = reconcileWallet(tenant, invoice, grossCents);
  return {
    taxRegion: tax.region,
    taxRateBps: tax.rateBps,
    taxCents: tax.taxCents,
    exemption: tax.exemption,
    grossCents,
    ...wallet,
  };
}

export function previewTaxOnly(region, amountCents, hasDigitalService = false) {
  const rateBps = effectiveTaxRateBps(region, hasDigitalService);
  return { rateBps, taxCents: percentOf(amountCents, rateBps) };
}

export function isHighTaxRegion(region) {
  return getTaxRule(region).rateBps >= 1800;
}
