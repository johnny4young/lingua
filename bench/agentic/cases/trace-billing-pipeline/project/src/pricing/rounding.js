export function roundHalfEven(value) {
  const sign = value < 0 ? -1 : 1;
  const abs = Math.abs(value);
  const floor = Math.floor(abs);
  const frac = abs - floor;
  if (frac > 0.5 + 1e-12) return sign * (floor + 1);
  if (frac < 0.5 - 1e-12) return sign * floor;
  return sign * (floor % 2 === 0 ? floor : floor + 1);
}

export function clampCents(value) {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, roundHalfEven(value));
}

export function percentOf(cents, basisPoints) {
  return roundHalfEven((cents * basisPoints) / 10000);
}

export function allocateProportionally(total, weights) {
  const weightSum = weights.reduce((acc, w) => acc + Math.max(0, w), 0);
  if (weightSum === 0 || weights.length === 0) return weights.map(() => 0);
  const raw = weights.map(w => (total * Math.max(0, w)) / weightSum);
  const floored = raw.map(v => Math.floor(v));
  let remainder = total - floored.reduce((acc, v) => acc + v, 0);
  const order = raw
    .map((v, i) => ({ i, frac: v - floored[i] }))
    .sort((a, b) => b.frac - a.frac || a.i - b.i);
  for (let k = 0; k < order.length && remainder > 0; k += 1) {
    floored[order[k].i] += 1;
    remainder -= 1;
  }
  return floored;
}

export function convertCurrency(cents, rateBps) {
  return roundHalfEven((cents * rateBps) / 10000);
}

export function signedDiff(actual, expected) {
  return actual - expected;
}

export function sumField(items, key) {
  let total = 0;
  for (const item of items) total += item[key] ?? 0;
  return total;
}

export function formatMoney(cents, currency = 'USD') {
  const sign = cents < 0 ? '-' : '';
  const abs = Math.abs(cents);
  return `${sign}${currency} ${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, '0')}`;
}

export function isWithinTolerance(a, b, tolerance = 0) {
  return Math.abs(a - b) <= tolerance;
}

export function normalizeBasisPoints(rate) {
  if (typeof rate === 'number') return roundHalfEven(rate);
  return 0;
}

export function splitEvenly(total, parts) {
  if (parts <= 0) return [];
  const base = Math.floor(total / parts);
  const rem = total - base * parts;
  return Array.from({ length: parts }, (_, i) => base + (i < rem ? 1 : 0));
}

export function effectiveRateBps(baseCents, discountCents) {
  if (baseCents <= 0) return 0;
  return roundHalfEven((discountCents * 10000) / baseCents);
}

export function maxZero(n) {
  return n > 0 ? n : 0;
}

export function toCents(dollars) {
  return roundHalfEven(dollars * 100);
}

export function ratioApply(cents, num, den) {
  if (den <= 0) return 0;
  return roundHalfEven((cents * num) / den);
}
