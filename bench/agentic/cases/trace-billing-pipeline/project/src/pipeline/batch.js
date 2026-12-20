import { resetCouponUsage } from '../pricing/couponState.js';
import { buildSummary } from '../reporting/summary.js';
import { groupInvoicesByTenant, processTenant } from './tenant.js';

export function runBillingBatch(tenants, invoices) {
  resetCouponUsage();
  const grouped = groupInvoicesByTenant(invoices);
  const results = [];
  const orderedTenants = [...tenants].sort((a, b) => a.id.localeCompare(b.id));
  for (const tenant of orderedTenants) {
    const list = grouped.get(tenant.id) ?? [];
    results.push(...processTenant(tenant, list));
  }
  return {
    results,
    summary: buildSummary(results),
  };
}
