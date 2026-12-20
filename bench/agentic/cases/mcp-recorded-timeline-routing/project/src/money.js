export function assertSafeInt(value, label) {
  if (!Number.isInteger(value)) {
    throw new TypeError(`${label} must be an integer, got ${value}`);
  }
  return value;
}

export function roundBps(amountCents, bps) {
  assertSafeInt(amountCents, 'amountCents');
  assertSafeInt(bps, 'bps');
  if (amountCents === 0 || bps === 0) return 0;
  const sign = amountCents < 0 !== bps < 0 ? -1 : 1;
  const absNum = Math.abs(amountCents) * Math.abs(bps);
  const quotient = Math.floor(absNum / 10000);
  const remainder = absNum % 10000;
  if (remainder > 5000) return sign * (quotient + 1);
  if (remainder < 5000) return sign * quotient;
  return sign * (quotient % 2 === 0 ? quotient : quotient + 1);
}

export function sumCents(values) {
  let total = 0;
  for (const value of values) {
    assertSafeInt(value, 'sum item');
    total += value;
  }
  return total;
}

export function formatCents(cents, currency = 'USD') {
  assertSafeInt(cents, 'cents');
  const sign = cents < 0 ? '-' : '';
  const abs = Math.abs(cents);
  const whole = Math.floor(abs / 100);
  const frac = String(abs % 100).padStart(2, '0');
  return `${sign}${currency} ${whole}.${frac}`;
}

/**
 * Allocate `totalCents` across positive integer `weights` using largest
 * remainder, breaking ties in favor of the primary leg index (or earlier index).
 */
export function allocateByWeight(totalCents, weights, primaryIndex = 0) {
  assertSafeInt(totalCents, 'totalCents');
  const count = weights.length;
  if (count === 0) return [];
  const totalWeight = sumCents(weights);
  if (totalWeight <= 0) {
    const out = new Array(count).fill(0);
    out[Math.min(Math.max(0, primaryIndex), count - 1)] = totalCents;
    return out;
  }

  const sign = totalCents < 0 ? -1 : 1;
  const absTotal = Math.abs(totalCents);
  const shares = new Array(count).fill(0);
  const remainders = [];
  let allocated = 0;

  for (let i = 0; i < count; i += 1) {
    const weight = weights[i];
    if (weight <= 0) {
      remainders.push({ index: i, rem: -1, isPrimary: i === primaryIndex });
      continue;
    }
    const numerator = absTotal * weight;
    const base = Math.floor(numerator / totalWeight);
    const rem = numerator % totalWeight;
    shares[i] = base;
    allocated += base;
    remainders.push({ index: i, rem, isPrimary: i === primaryIndex });
  }

  let left = absTotal - allocated;
  remainders.sort((a, b) => {
    if (b.rem !== a.rem) return b.rem - a.rem;
    if (a.isPrimary !== b.isPrimary) return a.isPrimary ? -1 : 1;
    return a.index - b.index;
  });

  for (let k = 0; k < left; k += 1) {
    const target = remainders[k % remainders.length];
    if (target.rem < 0) continue;
    shares[target.index] += 1;
  }

  return shares.map(value => (value === 0 ? 0 : sign * value));
}
