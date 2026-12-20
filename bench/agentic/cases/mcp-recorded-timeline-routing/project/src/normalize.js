import { lookupSku } from './catalog.js';
import { sumCents } from './money.js';

export function normalizeLegs(order, rawLegs) {
  const eligibleSet = new Set(order.promo?.eligibleCategories ?? []);
  return rawLegs.map(leg => {
    const lines = leg.lines.map(line => {
      const meta = lookupSku(line.sku);
      return {
        ...line,
        hsCode: meta.hsCode,
        hazmat: meta.hazmat,
        weightGrams: meta.weightGrams * line.quantity,
        promoEligible: eligibleSet.size === 0 || eligibleSet.has(line.category),
      };
    });
    const eligibleSubtotalCents = sumCents(
      lines.filter(line => line.promoEligible).map(line => line.lineSubtotalCents)
    );
    const hazmatCount = lines.filter(line => line.hazmat).length;
    return {
      ...leg,
      lines,
      eligibleSubtotalCents,
      hazmatCount,
    };
  });
}
