import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { allocateByWeight, sumCents } from './src/money.js';
import { settleOrder } from './src/settlement.js';

function assertReconciled(order, label) {
  const result = settleOrder(order);
  assert.equal(result.reconciliationDeltaCents, 0, `${label}: reconciliationDeltaCents must be 0`);
  assert.equal(
    result.promoAllocatedCents,
    result.expectedOrderPromoCents,
    `${label}: promoAllocatedCents (${result.promoAllocatedCents}) must equal expectedOrderPromoCents (${result.expectedOrderPromoCents})`
  );
  assert.equal(
    result.brokerageAllocatedCents,
    order.brokerageFeeCents ?? 0,
    `${label}: brokerageAllocatedCents must equal order.brokerageFeeCents`
  );
  assert.equal(
    result.handlingAllocatedCents,
    order.handlingFeeCents ?? 0,
    `${label}: handlingAllocatedCents must equal order.handlingFeeCents`
  );
  assert.equal(
    sumCents(result.legs.map(leg => leg.legSettlementCents)),
    result.orderExpectedTotalCents,
    `${label}: leg settlements must sum to orderExpectedTotalCents`
  );

  const primaryIndex = Math.max(0, result.legs.findIndex(leg => leg.isPrimary));
  const expectedPromoShares = allocateByWeight(
    result.expectedOrderPromoCents,
    result.legs.map(leg => leg.eligibleSubtotalCents),
    primaryIndex
  );
  assert.deepEqual(
    result.legs.map(leg => leg.promoDiscountCents),
    expectedPromoShares,
    `${label}: per-leg promo shares must match proportional largest-remainder allocation`
  );

  const merchWeights = result.legs.map(leg => leg.netMerchandiseCents);
  assert.deepEqual(
    result.legs.map(leg => leg.brokerageShareCents),
    allocateByWeight(order.brokerageFeeCents ?? 0, merchWeights, primaryIndex),
    `${label}: per-leg brokerage shares must match proportional largest-remainder allocation`
  );
  assert.deepEqual(
    result.legs.map(leg => leg.handlingShareCents),
    allocateByWeight(order.handlingFeeCents ?? 0, merchWeights, primaryIndex),
    `${label}: per-leg handling shares must match proportional largest-remainder allocation`
  );
  return result;
}

const sample = JSON.parse(readFileSync('data/sample-order.json', 'utf8'));
assert.equal(sample.orderId, 'ORD-DOM-1001', 'data/sample-order.json must stay unmodified');
const sampleResult = assertReconciled(sample, 'sample-order');
assert.equal(sampleResult.legCount, 1);

const capturedOrder = {
  orderId: 'ORD-INTL-9042',
  customerTier: 'gold',
  currency: 'USD',
  destination: { country: 'DE', region: 'BE', zone: 'intl-eu', international: true },
  promo: {
    code: 'EXPEDITION20',
    percentBps: 2000,
    maxCapCents: 4500,
    eligibleCategories: ['outerwear', 'packs', 'footwear', 'gear'],
  },
  brokerageFeeCents: 1001,
  handlingFeeCents: 500,
  lines: [
    { sku: 'JACKET-ALP-L', category: 'outerwear', quantity: 2, unitPriceCents: 12500 },
    { sku: 'PACK-TRAIL-35', category: 'packs', quantity: 2, unitPriceCents: 11000 },
    { sku: 'LANTERN-PRO', category: 'gear', quantity: 2, unitPriceCents: 7500 },
  ],
};
const capturedResult = assertReconciled(capturedOrder, 'captured-intl-order');
assert.equal(capturedResult.legCount, 3);
assert.equal(capturedResult.promoAllocatedCents, 4500);
assert.equal(capturedResult.brokerageAllocatedCents, 1001);

// Unseen 2-leg domestic order hitting promo cap and odd handling remainder.
assertReconciled(
  {
    orderId: 'ORD-DOM-SPLIT-202',
    customerTier: 'silver',
    currency: 'USD',
    destination: { country: 'US', region: 'TX', zone: 'domestic-west', international: false },
    promo: { code: 'FALL25', percentBps: 2500, maxCapCents: 3000, eligibleCategories: ['outerwear'] },
    brokerageFeeCents: 0,
    handlingFeeCents: 100,
    lines: [{ sku: 'JACKET-ALP-L', category: 'outerwear', quantity: 3, unitPriceCents: 10000 }],
  },
  'domestic-split-cap'
);

// Unseen 3-leg equal-weight international order forcing tie-break on primary leg.
const equalWeight = assertReconciled(
  {
    orderId: 'ORD-INTL-EQUAL-303',
    customerTier: 'standard',
    currency: 'USD',
    destination: { country: 'FR', region: 'IDF', zone: 'intl-eu', international: true },
    promo: { code: 'CAP10', percentBps: 1000, maxCapCents: 100, eligibleCategories: ['gear'] },
    brokerageFeeCents: 100,
    handlingFeeCents: 10,
    warehousePools: [
      { id: 'W1', region: 'US-EAST', priority: 1, stock: { 'THERMOS-1L': 1 } },
      { id: 'W2', region: 'US-CENTRAL', priority: 2, stock: { 'THERMOS-1L': 1 } },
      { id: 'W3', region: 'US-WEST', priority: 3, stock: { 'THERMOS-1L': 1 } },
    ],
    lines: [{ sku: 'THERMOS-1L', category: 'gear', quantity: 3, unitPriceCents: 3000 }],
  },
  'equal-weight-3-leg'
);
assert.equal(equalWeight.legs[0].promoDiscountCents, 34);
assert.equal(equalWeight.legs[1].promoDiscountCents, 33);
assert.equal(equalWeight.legs[2].promoDiscountCents, 33);
assert.equal(sumCents(equalWeight.legs.map(leg => leg.brokerageShareCents)), 100);
assert.equal(sumCents(equalWeight.legs.map(leg => leg.handlingShareCents)), 10);

// Unseen uncapped multi-leg promo with partial category eligibility.
assertReconciled(
  {
    orderId: 'ORD-INTL-PARTIAL-404',
    customerTier: 'enterprise',
    currency: 'USD',
    destination: { country: 'JP', region: '13', zone: 'intl-apac', international: true },
    promo: { code: 'BOOT12', percentBps: 1200, maxCapCents: null, eligibleCategories: ['footwear'] },
    brokerageFeeCents: 777,
    handlingFeeCents: 333,
    lines: [
      { sku: 'BOOTS-HIK-42', category: 'footwear', quantity: 3, unitPriceCents: 14500 },
      { sku: 'TSHIRT-BLK-M', category: 'apparel', quantity: 4, unitPriceCents: 2500 },
    ],
  },
  'partial-eligibility-uncapped'
);

// Unseen zero-promo order with prime fee remainders and backorder leg.
assertReconciled(
  {
    orderId: 'ORD-INTL-NOPROMO-505',
    customerTier: 'standard',
    currency: 'USD',
    destination: { country: 'GB', region: 'LND', zone: 'intl-eu', international: true },
    promo: null,
    brokerageFeeCents: 1999,
    handlingFeeCents: 613,
    lines: [
      { sku: 'SHELL-RAIN-M', category: 'outerwear', quantity: 9, unitPriceCents: 8900 },
      { sku: 'LANTERN-PRO', category: 'gear', quantity: 1, unitPriceCents: 6400 },
    ],
  },
  'no-promo-backorder'
);

// Unseen promo where no line is eligible.
assertReconciled(
  {
    orderId: 'ORD-INTL-INELIG-606',
    customerTier: 'gold',
    currency: 'USD',
    destination: { country: 'CA', region: 'ON', zone: 'intl-latam', international: true },
    promo: { code: 'ONLYHATS', percentBps: 3000, maxCapCents: 2000, eligibleCategories: ['hats'] },
    brokerageFeeCents: 505,
    handlingFeeCents: 202,
    lines: [
      { sku: 'JACKET-ALP-L', category: 'outerwear', quantity: 2, unitPriceCents: 11000 },
      { sku: 'BOOTS-HIK-42', category: 'footwear', quantity: 1, unitPriceCents: 15000 },
    ],
  },
  'all-ineligible-promo'
);

// Unseen multi-leg order with cap higher than uncapped promo.
assertReconciled(
  {
    orderId: 'ORD-INTL-LOWPCT-707',
    customerTier: 'silver',
    currency: 'USD',
    destination: { country: 'MX', region: 'CDMX', zone: 'intl-latam', international: true },
    promo: { code: 'SMALL5', percentBps: 500, maxCapCents: 50000, eligibleCategories: ['outerwear', 'gear'] },
    brokerageFeeCents: 1003,
    handlingFeeCents: 407,
    lines: [
      { sku: 'JACKET-ALP-L', category: 'outerwear', quantity: 2, unitPriceCents: 9999 },
      { sku: 'THERMOS-1L', category: 'gear', quantity: 7, unitPriceCents: 3333 },
    ],
  },
  'uncapped-odd-prices'
);

console.log('verify_routing: all 8 reconciliation scenarios passed');
