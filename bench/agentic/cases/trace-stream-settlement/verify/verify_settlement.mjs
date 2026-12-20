import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { readNdjson } from './src/io/loader.js';
import { runSettlement } from './src/ledger/engine.js';

const events = readNdjson('data/events.ndjson');
const expected = JSON.parse(readFileSync('data/expected-merchants.json', 'utf8'));
assert.deepEqual(runSettlement(events), expected);

// Unseen stream verifying fx_adjust rescales only matching-currency floating deferred refunds without disturbing reserves.
const synth = [
  { seq: 1, type: 'capture', txId: 't1', merchantId: 'mx', tier: 'standard', currency: 'EUR', reserveBps: 500, amountCents: 100000 },
  { seq: 2, type: 'partial_refund', txId: 't1', merchantId: 'mx', amountCents: 7500, settleAtCaptureRate: false, deferred: true },
  { seq: 3, type: 'capture', txId: 't2', merchantId: 'mg', tier: 'standard', currency: 'GBP', reserveBps: 500, amountCents: 20000 },
  { seq: 4, type: 'partial_refund', txId: 't2', merchantId: 'mg', amountCents: 5000, settleAtCaptureRate: false, deferred: true },
  { seq: 5, type: 'capture', txId: 't3', merchantId: 'mc', tier: 'standard', currency: 'EUR', reserveBps: 500, amountCents: 20000 },
  { seq: 6, type: 'partial_refund', txId: 't3', merchantId: 'mc', amountCents: 5000, settleAtCaptureRate: true, deferred: true },
  { seq: 7, type: 'fx_adjust', currency: 'EUR', rateBps: 11200 },
  { seq: 8, type: 'fx_adjust', currency: 'EUR', rateBps: 12000 },
];
const res = runSettlement(synth, { EUR: 10800, GBP: 12700 });
assert.equal(res.mx.pendingRefundCents, 9000, 'floating EUR deferred refund rescales across repeated fx_adjust');
assert.equal(res.mx.reserveCents, 1350, 'reserve hold deduction matches initial deferred refund');
assert.equal(res.mg.pendingRefundCents, 6350, 'GBP deferred refund unaffected by EUR fx_adjust');
assert.equal(res.mc.pendingRefundCents, 5400, 'settleAtCaptureRate deferred refund unaffected by fx_adjust');
console.log('ok');
