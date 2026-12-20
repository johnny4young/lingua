import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runPipeline } from './src/pipeline/run.js';

const expected = JSON.parse(readFileSync('data/expected-report.json', 'utf8'));
for (let seed = 0; seed < 12; seed += 1) {
  const actual = await runPipeline({ concurrency: 4, seedOffset: seed });
  assert.equal(actual.watermark, expected.watermark, `watermark drift on schedule ${seed}`);
  assert.deepEqual(actual.firstSeenOrder, expected.firstSeenOrder, `shard order drift on schedule ${seed}`);
  assert.equal(actual.count, expected.count, `count drift on schedule ${seed}`);
  assert.deepEqual(actual.totals, expected.totals, `totals drift on schedule ${seed}`);
}
console.log('ok');
