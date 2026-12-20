const ADDON_PRICES = {
  sso: { flatCents: 15000, perSeatCents: 300, taxable: true, category: 'security' },
  audit_log: { flatCents: 22000, perSeatCents: 0, taxable: true, category: 'compliance' },
  dedicated_ip: { flatCents: 9500, perSeatCents: 0, taxable: true, category: 'infra' },
  hipaa_baa: { flatCents: 45000, perSeatCents: 0, taxable: false, category: 'compliance' },
  premium_sla: { flatCents: 30000, perSeatCents: 200, taxable: true, category: 'support' },
  sandbox_cluster: { flatCents: 18000, perSeatCents: 0, taxable: true, category: 'infra' },
};

export function getAddon(code) {
  const item = ADDON_PRICES[code];
  if (!item) throw new Error(`Unknown addon: ${code}`);
  return { code, ...item };
}

export function priceAddons(addonCodes, activeSeats) {
  const lines = [];
  let totalCents = 0;
  let taxableCents = 0;
  for (const code of addonCodes ?? []) {
    const addon = getAddon(code);
    const amount = addon.flatCents + addon.perSeatCents * Math.max(0, activeSeats);
    lines.push({ code, category: addon.category, amount, taxable: addon.taxable });
    totalCents += amount;
    if (addon.taxable) taxableCents += amount;
  }
  return { lines, totalCents, taxableCents };
}

export function hasComplianceAddon(addonCodes) {
  return (addonCodes ?? []).some(code => getAddon(code).category === 'compliance');
}

export function hasSecurityAddon(addonCodes) {
  return (addonCodes ?? []).some(code => getAddon(code).category === 'security');
}

export function addonBreakdownByCategory(lines) {
  const result = {};
  for (const line of lines) {
    result[line.category] = (result[line.category] ?? 0) + line.amount;
  }
  return result;
}

export function isNonTaxableAddon(code) {
  return !getAddon(code).taxable;
}

export function listAddonCodes() {
  return Object.keys(ADDON_PRICES);
}

export function filterBillableAddons(addonCodes, waivedCodes = []) {
  const waived = new Set(waivedCodes);
  return (addonCodes ?? []).filter(code => !waived.has(code));
}

export function countInfraAddons(addonCodes) {
  return (addonCodes ?? []).filter(code => getAddon(code).category === 'infra').length;
}

export function bundleDiscountEligible(addonCodes) {
  return (addonCodes ?? []).length >= 3;
}

export function estimateAddonRenewal(addonCodes, seats, upliftBps = 0) {
  const base = priceAddons(addonCodes, seats).totalCents;
  return base + Math.round((base * upliftBps) / 10000);
}
