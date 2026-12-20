import { computeDutyRateBps } from './catalog.js';
import { roundBps, sumCents } from './money.js';

export function computeCustoms(order, legs) {
  if (!order.destination.international) {
    return {
      legs: legs.map(leg => ({ ...leg, dutyCents: 0 })),
      dutyTotalCents: 0,
    };
  }

  const updatedLegs = legs.map(leg => {
    const gross = leg.subtotalCents || 1;
    let dutyCents = 0;
    for (const line of leg.lines) {
      const rateBps = computeDutyRateBps(line.sku, true);
      const lineShareNet = Math.round((leg.netMerchandiseCents * line.lineSubtotalCents) / gross);
      dutyCents += roundBps(lineShareNet, rateBps);
    }
    return {
      ...leg,
      dutyCents,
    };
  });

  return {
    legs: updatedLegs,
    dutyTotalCents: sumCents(updatedLegs.map(leg => leg.dutyCents)),
  };
}
