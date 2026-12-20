import { readFileSync } from 'node:fs';

const dataset = JSON.parse(readFileSync(new URL('../../data/shards.json', import.meta.url), 'utf8'));
let inFlight = 0;
let maxInFlight = 0;

export function resetShardMetrics() {
  inFlight = 0;
  maxInFlight = 0;
}

export function getMaxInFlight() {
  return maxInFlight;
}

export async function fetchShard(shardIndex, seedOffset = 0) {
  inFlight += 1;
  if (inFlight > maxInFlight) maxInFlight = inFlight;
  try {
    // Deterministic adversarial jitter: earlier shards finish later, period follows dataset length.
    const n = dataset.length;
    const slot = (shardIndex + seedOffset) % n;
    const multiplier = seedOffset >= n ? 3 : 2;
    const delay = slot === 0 ? n * multiplier + 2 : (n - slot) * multiplier;
    await new Promise(resolve => setTimeout(resolve, delay));
    return dataset[shardIndex].map(row => ({ ...row }));
  } finally {
    inFlight -= 1;
  }
}

export function shardCount() {
  return dataset.length;
}
