import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runPipeline } from './src/pipeline/run.js';
import { getMaxInFlight, resetShardMetrics, shardCount } from './src/remote/shards.js';
import { advanceWatermark } from './src/checkpoint/watermark.js';
import { createMemoryCheckpoint } from './src/store/memory.js';

const expected = JSON.parse(readFileSync('data/expected-report.json', 'utf8'));
const scheduleCount = shardCount();
for (let seed = 0; seed < scheduleCount; seed += 1) {
  resetShardMetrics();
  const actual = await runPipeline({ concurrency: 4, seedOffset: seed });
  assert.ok(getMaxInFlight() >= 2, `pipeline must fetch shards concurrently (got maxInFlight=${getMaxInFlight()})`);
  assert.equal(actual.watermark, expected.watermark, `watermark drift on schedule ${seed}`);
  assert.deepEqual(actual.firstSeenOrder, expected.firstSeenOrder, `shard order drift on schedule ${seed}`);
  assert.equal(actual.count, expected.count, `count drift on schedule ${seed}`);
  assert.deepEqual({ ...actual.totals }, expected.totals, `totals drift on schedule ${seed}`);
}

// Direct concurrent test: a slower lower-seq write must not overwrite a faster higher-seq write.
let reads = 0;
let value = 0;
const racingStore = {
  async read() {
    const idx = reads++;
    await new Promise(resolve => setTimeout(resolve, idx === 0 ? 15 : 1));
    return value;
  },
  async write(next) {
    await new Promise(resolve => setTimeout(resolve, next === 10 ? 15 : 1));
    value = next;
  },
  snapshot() {
    return value;
  },
};
await Promise.all([advanceWatermark(racingStore, 10), advanceWatermark(racingStore, 25)]);
assert.equal(racingStore.snapshot(), 25, 'concurrent advanceWatermark must remain monotonic');

const plainStore = createMemoryCheckpoint(0);
await Promise.all([advanceWatermark(plainStore, 100), advanceWatermark(plainStore, 40), advanceWatermark(plainStore, 70)]);
assert.equal(plainStore.snapshot(), 100, 'concurrent advanceWatermark on memory store must keep max');
console.log('ok');
