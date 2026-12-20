import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runBillingBatch } from './src/pipeline/batch.js';

const tenants = JSON.parse(readFileSync('data/tenants.json', 'utf8'));
const invoices = JSON.parse(readFileSync('data/invoices.json', 'utf8'));
const expected = JSON.parse(readFileSync('data/expected-summary.json', 'utf8'));

const actual = runBillingBatch(tenants, invoices).summary;
assert.deepEqual(actual, expected);

// Unseen multi-tenant edge check: tenant vs global coupon caps and exact .5 roundHalfEven ties.
const extraTenants = [
  { id: 'x-1', region: 'US-OR', walletCredits: [] },
  { id: 'x-2', region: 'DE', vatIdVerified: false, walletCredits: [{ id: 'w1', amountCents: 1000, expiresAt: '2027-01-01' }] },
  { id: 'x-3', region: 'DE', vatIdVerified: false, walletCredits: [{ id: 'w2', amountCents: 1000, expiresAt: '2027-01-01' }] },
];
const extraInvoices = [
  {
    id: 'xi-1', tenantId: 'x-1', planCode: 'enterprise', billingDate: '2026-11-01', activeSeats: 120, apiCallsK: 5000,
    coupons: [
      { code: 'SHARED', kind: 'tiered', lowBps: 500, highBps: 700, stackable: true, scope: 'tenant', maxCents: 20000, priority: 1 },
      { code: 'GLOBAL_CAP', kind: 'fixed', value: 12000, stackable: true, scope: 'global', maxCents: 15000, priority: 2 },
    ],
  },
  {
    id: 'xi-2', tenantId: 'x-2', planCode: 'enterprise', billingDate: '2026-11-01', activeSeats: 120, apiCallsK: 5000,
    creditFxRateBps: 10845,
    coupons: [
      { code: 'SHARED', kind: 'tiered', lowBps: 500, highBps: 700, stackable: true, scope: 'tenant', maxCents: 20000, priority: 1 },
      { code: 'GLOBAL_CAP', kind: 'fixed', value: 12000, stackable: true, scope: 'global', maxCents: 15000, priority: 2 },
    ],
  },
  {
    id: 'xi-3', tenantId: 'x-3', planCode: 'enterprise', billingDate: '2026-11-01', activeSeats: 120, apiCallsK: 5000,
    creditFxRateBps: 10855,
    coupons: [],
  },
];
const extra = runBillingBatch(extraTenants, extraInvoices).results;
assert.equal(extra[0].couponDiscount, 32000, 'first tenant gets full tenant cap + 12000 global coupon');
assert.equal(extra[1].couponDiscount, 23000, 'second tenant gets full tenant cap + remaining 3000 global coupon');
assert.equal(extra[1].creditApplied, 1084, 'even .5 tie must round down under roundHalfEven (1000*1.0845=1084.5)');
assert.equal(extra[2].creditApplied, 1086, 'odd .5 tie must round up under roundHalfEven (1000*1.0855=1085.5)');
console.log('ok');
