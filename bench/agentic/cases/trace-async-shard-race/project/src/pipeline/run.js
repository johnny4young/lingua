import { createMemoryCheckpoint } from '../store/memory.js';
import { ingestAllShards } from '../ingest/scheduler.js';
import { dedupeById } from '../merge/dedupe.js';
import { aggregateGroups } from '../merge/aggregate.js';

export async function runPipeline(options = {}) {
  const checkpoint = createMemoryCheckpoint(0);
  const raw = await ingestAllShards(checkpoint, options);
  const deduped = dedupeById(raw);
  const agg = aggregateGroups(deduped);
  return {
    watermark: checkpoint.snapshot(),
    count: deduped.length,
    totals: agg.totals,
    firstSeenOrder: agg.firstSeenOrder,
  };
}
