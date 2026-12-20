import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { readNdjson } from './src/io/loader.js';
import { runSettlement } from './src/ledger/engine.js';

const events = readNdjson('data/events.ndjson');
const expected = JSON.parse(readFileSync('data/expected-merchants.json', 'utf8'));
assert.deepEqual(runSettlement(events), expected);

// Unseen stream verifying fx_adjust rescales deferred pending refunds.
const synth = [
  { seq: 1, type: 'capture', txId: 't1', merchantId: 'mx', tier: 'standard', currency: 'EUR', reserveBps: 500, amountCents: 20000 },
  { seq: 2, type: 'partial_refund', txId: 't1', merchantId: 'mx', amountCents: 10000, settleAtCaptureRate: false, deferred: true },
  { seq: 3, type: 'fx_adjust', currency: 'EUR', rateBps: 11935 },
];
const res = runSettlement(synth, { EUR: 10850 });
assert.equal(res.mx.pendingRefundCents, 11935);
console.log('ok');
