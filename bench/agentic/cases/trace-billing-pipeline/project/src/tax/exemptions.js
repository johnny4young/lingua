import { supportsReverseCharge } from './jurisdictions.js';

export function isTaxExempt(tenant, invoice) {
  if (tenant.taxExemptCertValid === true) return true;
  if (invoice.reverseCharge === true && tenant.vatIdVerified === true && supportsReverseCharge(tenant.region)) {
    return true;
  }
  return false;
}

export function exemptionReason(tenant, invoice) {
  if (tenant.taxExemptCertValid === true) return 'certificate';
  if (invoice.reverseCharge === true && tenant.vatIdVerified === true && supportsReverseCharge(tenant.region)) {
    return 'reverse_charge';
  }
  return 'none';
}

export function taxableFractionBps(tenant, invoice) {
  if (isTaxExempt(tenant, invoice)) return 0;
  if (tenant.partialExemptionBps) {
    return Math.max(0, 10000 - Math.min(10000, tenant.partialExemptionBps));
  }
  return 10000;
}

export function requiresVatFooter(tenant, invoice) {
  return exemptionReason(tenant, invoice) === 'reverse_charge';
}

export function validateVatId(vatId) {
  if (typeof vatId !== 'string') return false;
  return /^[A-Z]{2}[A-Z0-9]{6,12}$/u.test(vatId.trim());
}

export function exemptionAuditNote(tenant, invoice) {
  const reason = exemptionReason(tenant, invoice);
  if (reason === 'none') return null;
  return `exempt:${reason}:${tenant.region}`;
}
