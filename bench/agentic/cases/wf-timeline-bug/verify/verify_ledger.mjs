import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { reconcile } from './ledger.mjs';

const batch = JSON.parse(readFileSync('batch.json', 'utf8'));
const snapshot = structuredClone(batch);
assert.equal(reconcile(batch), 300);
assert.deepEqual(batch, snapshot, 'input batch must not be mutated');

assert.equal(
  reconcile({
    opening: 500,
    events: [
      { id: 'a', type: 'hold', amount: 200 },
      { id: 'f', type: 'fee', rate: 0.1 },
      { id: 'r', type: 'refund', amount: 25 },
      { id: 'x', type: 'release', holdId: 'a' },
    ],
  }),
  495
);

assert.equal(
  reconcile({
    opening: 100,
    events: [
      { id: 'h1', type: 'hold', amount: 40 },
      { id: 'f1', type: 'fee', rate: 0.05 },
      { id: 'x1', type: 'release', holdId: 'h1' },
    ],
  }),
  97
);
console.log('ok');
