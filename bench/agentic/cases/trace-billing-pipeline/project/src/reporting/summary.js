export function buildSummary(results) {
  let totalGrossSubtotal = 0;
  let totalVolumeDiscount = 0;
  let totalCouponDiscount = 0;
  let totalTaxCents = 0;
  let totalCreditApplied = 0;
  let totalAmountDue = 0;
  const byTenant = {};

  for (const inv of results) {
    totalGrossSubtotal += inv.grossSubtotal;
    totalVolumeDiscount += inv.volumeDiscount;
    totalCouponDiscount += inv.couponDiscount;
    totalTaxCents += inv.taxCents;
    totalCreditApplied += inv.creditApplied;
    totalAmountDue += inv.amountDueCents;
    byTenant[inv.tenantId] = (byTenant[inv.tenantId] ?? 0) + inv.amountDueCents;
  }

  return {
    invoiceCount: results.length,
    totalGrossSubtotal,
    totalVolumeDiscount,
    totalCouponDiscount,
    totalTaxCents,
    totalCreditApplied,
    totalAmountDue,
    byTenant,
  };
}

export function diffSummaries(actual, expected) {
  const diffs = [];
  for (const key of [
    'invoiceCount',
    'totalGrossSubtotal',
    'totalVolumeDiscount',
    'totalCouponDiscount',
    'totalTaxCents',
    'totalCreditApplied',
    'totalAmountDue',
  ]) {
    if (actual[key] !== expected[key]) {
      diffs.push(`${key}: actual=${actual[key]} expected=${expected[key]}`);
    }
  }
  const tenantIds = new Set([...Object.keys(actual.byTenant), ...Object.keys(expected.byTenant)]);
  for (const id of [...tenantIds].sort()) {
    if (actual.byTenant[id] !== expected.byTenant[id]) {
      diffs.push(`tenant ${id}: actual=${actual.byTenant[id]} expected=${expected.byTenant[id]}`);
    }
  }
  return diffs;
}
