import { availableForSku, getWarehousePools } from './inventory.js';
import { computeLineWeightGrams } from './catalog.js';
import { sumCents } from './money.js';

export function buildShipmentLegs(order) {
  const pools = getWarehousePools(order.warehousePools);
  const legMap = new Map();

  for (const line of order.lines) {
    let remaining = line.quantity;
    for (const wh of pools) {
      if (remaining <= 0) break;
      const avail = availableForSku(wh, line.sku);
      if (avail <= 0) continue;
      const take = Math.min(remaining, avail);
      remaining -= take;
      if (!legMap.has(wh.id)) {
        legMap.set(wh.id, {
          warehouseId: wh.id,
          region: wh.region,
          priority: wh.priority,
          lines: [],
        });
      }
      legMap.get(wh.id).lines.push({
        sku: line.sku,
        category: line.category,
        quantity: take,
        unitPriceCents: line.unitPriceCents,
        lineSubtotalCents: take * line.unitPriceCents,
      });
    }
    if (remaining > 0) {
      const fallback = pools[pools.length - 1];
      if (!legMap.has(fallback.id)) {
        legMap.set(fallback.id, {
          warehouseId: fallback.id,
          region: fallback.region,
          priority: fallback.priority,
          lines: [],
        });
      }
      legMap.get(fallback.id).lines.push({
        sku: line.sku,
        category: line.category,
        quantity: remaining,
        unitPriceCents: line.unitPriceCents,
        lineSubtotalCents: remaining * line.unitPriceCents,
        backorder: true,
      });
    }
  }

  const legs = [...legMap.values()].sort((a, b) => a.priority - b.priority);
  return legs.map((leg, index) => {
    const subtotalCents = sumCents(leg.lines.map(item => item.lineSubtotalCents));
    const weightGrams = leg.lines.reduce((acc, item) => acc + computeLineWeightGrams(item), 0);
    return {
      legId: `${order.orderId}-L${index + 1}`,
      warehouseId: leg.warehouseId,
      region: leg.region,
      isPrimary: index === 0,
      lines: leg.lines,
      subtotalCents,
      weightGrams,
    };
  });
}
