import { roundBps, sumCents } from './money.js';

const ZONE_BASE_CENTS = Object.freeze({
  'domestic-east': 795,
  'domestic-west': 1095,
  'intl-eu': 2600,
  'intl-latam': 2850,
  'intl-apac': 3100,
});

const FUEL_SURCHARGE_BPS = 650;
const HAZMAT_FEE_CENTS = 950;

export function computeFreight(order, legs) {
  const baseRate = ZONE_BASE_CENTS[order.destination.zone] ?? (order.destination.international ? 2900 : 950);
  const updatedLegs = legs.map(leg => {
    const weightKg = Math.ceil(leg.weightGrams / 1000);
    const variableCents = weightKg * (order.destination.international ? 420 : 185);
    const rawFreight = baseRate + variableCents;
    const fuelSurchargeCents = roundBps(rawFreight, FUEL_SURCHARGE_BPS);
    const hazmatCents = leg.hazmatCount > 0 ? HAZMAT_FEE_CENTS : 0;
    const freightCents = rawFreight + fuelSurchargeCents + hazmatCents;
    return {
      ...leg,
      freightCents,
      fuelSurchargeCents,
      hazmatCents,
    };
  });
  return {
    legs: updatedLegs,
    freightTotalCents: sumCents(updatedLegs.map(leg => leg.freightCents)),
  };
}
