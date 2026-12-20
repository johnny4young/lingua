import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runBillingBatch } from './src/pipeline/batch.js';

const tenants = JSON.parse(readFileSync('data/tenants.json', 'utf8'));
const invoices = JSON.parse(readFileSync('data/invoices.json', 'utf8'));
const expected = JSON.parse(readFileSync('data/expected-summary.json', 'utf8'));

const actual = runBillingBatch(tenants, invoices).summary;
assert.deepEqual(actual, expected);

// Unseen multi-tenant edge check: tiered stackable coupon caps must isolate per tenant, and FX credits use roundHalfEven.
const extraTenants = [
  { id: 'x-1', region: 'US-OR', walletCredits: [] },
  { id: 'x-2', region: 'DE', vatIdVerified: false, walletCredits: [{ id: 'w1', amountCents: 1001, expiresAt: '2027-01-01' }] },
];
const extraInvoices = [
  {
    id: 'xi-1', tenantId: 'x-1', planCode: 'enterprise', billingDate: '2026-11-01', activeSeats: 120, apiCallsK: 5000,
    coupons: [{ code: 'SHARED', kind: 'tiered', lowBps: 500, highBps: 700, stackable: true, scope: 'tenant', maxCents: 20000, priority: 1 }],
  },
  {
    id: 'xi-2', tenantId: 'x-2', planCode: 'enterprise', billingDate: '2026-11-01', activeSeats: 120, apiCallsK: 5000,
    creditFxRateBps: 10835,
    coupons: [{ code: 'SHARED', kind: 'tiered', lowBps: 500, highBps: 700, stackable: true, scope: 'tenant', maxCents: 20000, priority: 1 }],
  },
];
const extra = runBillingBatch(extraTenants, extraInvoices).results;
assert.equal(extra[0].couponDiscount, 20000, 'first tenant gets full cap');
assert.equal(extra[1].couponDiscount, 20000, 'second tenant must not share coupon cap');
assert.equal(extra[1].creditApplied, 1085, 'FX credit conversion must use roundHalfEven (1001*1.0835=1084.5835)');
console.log('ok');
