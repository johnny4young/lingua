import { readFileSync } from 'node:fs';

const dataset = JSON.parse(readFileSync(new URL('../../data/shards.json', import.meta.url), 'utf8'));

export async function fetchShard(shardIndex, seedOffset = 0) {
  const jitter = ((shardIndex * 37 + seedOffset * 13) % 9) + 1;
  await new Promise(resolve => setTimeout(resolve, jitter));
  return dataset[shardIndex].map(row => ({ ...row }));
}

export function shardCount() {
  return dataset.length;
}
