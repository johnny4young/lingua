import { computeInvoice } from '../pricing/invoice.js';

export function processTenant(tenant, tenantInvoices) {
  const results = [];
  const ordered = [...tenantInvoices].sort((a, b) => a.billingDate.localeCompare(b.billingDate) || a.id.localeCompare(b.id));
  for (const invoice of ordered) {
    results.push(computeInvoice(tenant, invoice));
  }
  return results;
}

export function groupInvoicesByTenant(invoices) {
  const grouped = new Map();
  for (const inv of invoices) {
    if (!grouped.has(inv.tenantId)) grouped.set(inv.tenantId, []);
    grouped.get(inv.tenantId).push(inv);
  }
  return grouped;
}
