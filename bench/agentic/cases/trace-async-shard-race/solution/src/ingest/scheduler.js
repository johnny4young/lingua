import { fetchShard, shardCount } from '../remote/shards.js';
import { normalizeEvent } from './normalize.js';
import { advanceWatermark } from '../checkpoint/watermark.js';

export async function ingestAllShards(checkpoint, { concurrency = 4, seedOffset = 0 } = {}) {
  const total = shardCount();
  const batches = new Array(total);
  let cursor = 0;

  async function worker() {
    while (cursor < total) {
      const idx = cursor++;
      const rows = (await fetchShard(idx, seedOffset)).map(normalizeEvent);
      batches[idx] = rows;
      const maxSeq = rows.reduce((acc, r) => Math.max(acc, r.seq), 0);
      await advanceWatermark(checkpoint, maxSeq);
    }
  }

  await Promise.all(Array.from({ length: concurrency }, worker));
  return batches.flat();
}
