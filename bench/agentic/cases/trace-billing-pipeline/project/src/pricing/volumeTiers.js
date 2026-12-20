import { percentOf } from './rounding.js';

const TIER_TABLES = {
  smb: [
    { minSeats: 1, bps: 0 },
    { minSeats: 10, bps: 300 },
  ],
  mid: [
    { minSeats: 1, bps: 0 },
    { minSeats: 20, bps: 500 },
    { minSeats: 40, bps: 800 },
  ],
  enterprise: [
    { minSeats: 1, bps: 0 },
    { minSeats: 50, bps: 600 },
    { minSeats: 100, bps: 1000 },
    { minSeats: 200, bps: 1400 },
  ],
};

export function volumeDiscountBps(tier, seats) {
  const table = TIER_TABLES[tier] ?? TIER_TABLES.smb;
  let bps = 0;
  for (const band of table) {
    if (seats >= band.minSeats) bps = band.bps;
  }
  return bps;
}

export function applyVolumeDiscount(subtotalCents, tier, seats) {
  const bps = volumeDiscountBps(tier, seats);
  const discount = percentOf(subtotalCents, bps);
  return {
    bps,
    discount,
    net: subtotalCents - discount,
  };
}

export function nextTierThreshold(tier, seats) {
  const table = TIER_TABLES[tier] ?? TIER_TABLES.smb;
  for (const band of table) {
    if (band.minSeats > seats) return band;
  }
  return null;
}

export function listVolumeBands(tier) {
  return (TIER_TABLES[tier] ?? TIER_TABLES.smb).map(b => ({ ...b }));
}

export function volumeSavingsEstimate(seatUnitCents, tier, seats) {
  const gross = seatUnitCents * seats;
  return applyVolumeDiscount(gross, tier, seats).discount;
}

export function compareTierDiscounts(tierA, tierB, seats) {
  return volumeDiscountBps(tierA, seats) - volumeDiscountBps(tierB, seats);
}

export function isTopVolumeBand(tier, seats) {
  return nextTierThreshold(tier, seats) === null;
}

export function blendVolumeDiscount(subtotalCents, tier, seats, overrideBps) {
  const tableBps = volumeDiscountBps(tier, seats);
  const effectiveBps = typeof overrideBps === 'number' ? Math.max(tableBps, overrideBps) : tableBps;
  const discount = percentOf(subtotalCents, effectiveBps);
  return { effectiveBps, discount, net: subtotalCents - discount };
}
