// Shared coupon usage tracking across a billing run.
const usageBuckets = new Map();

export function resetCouponUsage() {
  usageBuckets.clear();
}

export function readBucket(key) {
  return usageBuckets.get(key) ?? 0;
}

export function recordBucket(key, cents) {
  usageBuckets.set(key, readBucket(key) + cents);
}

export function snapshotBuckets() {
  return Object.fromEntries(usageBuckets.entries());
}

export function bucketCount() {
  return usageBuckets.size;
}
