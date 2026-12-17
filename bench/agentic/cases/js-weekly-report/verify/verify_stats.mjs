import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const { movingAverage } = createRequire(import.meta.url)('./stats.js');

assert.deepEqual(movingAverage([1, 2, 3, 4], 2), [1.5, 2.5, 3.5]);
assert.deepEqual(movingAverage([2, 4, 6], 3), [4]);
assert.deepEqual(movingAverage([1, 2], 3), []);
assert.equal(movingAverage([12, 15, 9, 20, 18, 25, 30, 22, 19, 27, 31, 24, 28, 35], 7).length, 8);
console.log('ok');
