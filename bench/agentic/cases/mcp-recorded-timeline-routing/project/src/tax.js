import { roundBps, sumCents } from './money.js';

const DOMESTIC_TAX_BPS = Object.freeze({
  GA: 700,
  TX: 825,
  CA: 950,
  NY: 888,
});

const INTL_VAT_BPS = Object.freeze({
  DE: 1900,
  FR: 2000,
  GB: 2000,
  JP: 1000,
  MX: 1600,
  CA: 500,
});

export function computeTax(order, legs) {
  const rateBps = order.destination.international
    ? (INTL_VAT_BPS[order.destination.country] ?? 1500)
    : (DOMESTIC_TAX_BPS[order.destination.region] ?? 650);

  const updatedLegs = legs.map(leg => {
    const taxableBase = leg.netMerchandiseCents + leg.dutyCents + (order.destination.international ? leg.freightCents : 0);
    const taxCents = roundBps(taxableBase, rateBps);
    return {
      ...leg,
      taxRateBps: rateBps,
      taxCents,
    };
  });

  return {
    legs: updatedLegs,
    taxTotalCents: sumCents(updatedLegs.map(leg => leg.taxCents)),
  };
}
