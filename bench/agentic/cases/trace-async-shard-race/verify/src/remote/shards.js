import { readFileSync } from 'node:fs';

const dataset = JSON.parse(readFileSync(new URL('../../data/shards.json', import.meta.url), 'utf8'));

export async function fetchShard(shardIndex, seedOffset = 0) {
  // Deterministic adversarial jitter: earlier shards finish later.
  const delay = ((shardIndex + seedOffset) % 8 === 0) ? 14 : (8 - ((shardIndex + seedOffset) % 8)) * 2;
  await new Promise(resolve => setTimeout(resolve, delay));
  return dataset[shardIndex].map(row => ({ ...row }));
}

export function shardCount() {
  return dataset.length;
}
