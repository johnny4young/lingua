import { assertSafeInt } from './money.js';

const VALID_TIERS = new Set(['standard', 'silver', 'gold', 'enterprise']);

export function ingestOrder(raw) {
  if (!raw || typeof raw !== 'object') {
    throw new TypeError('Order payload must be an object');
  }
  if (typeof raw.orderId !== 'string' || raw.orderId.trim() === '') {
    throw new TypeError('orderId must be a non-empty string');
  }
  if (!raw.destination || typeof raw.destination !== 'object') {
    throw new TypeError('destination is required');
  }
  if (!Array.isArray(raw.lines) || raw.lines.length === 0) {
    throw new TypeError('lines must be a non-empty array');
  }

  const customerTier = VALID_TIERS.has(raw.customerTier) ? raw.customerTier : 'standard';
  const currency = typeof raw.currency === 'string' && raw.currency.length === 3 ? raw.currency : 'USD';
  const brokerageFeeCents = assertSafeInt(raw.brokerageFeeCents ?? 0, 'brokerageFeeCents');
  const handlingFeeCents = assertSafeInt(raw.handlingFeeCents ?? 0, 'handlingFeeCents');

  const lines = raw.lines.map((line, index) => {
    if (typeof line?.sku !== 'string' || line.sku.trim() === '') {
      throw new TypeError(`lines[${index}].sku is required`);
    }
    const quantity = assertSafeInt(line.quantity, `lines[${index}].quantity`);
    const unitPriceCents = assertSafeInt(line.unitPriceCents, `lines[${index}].unitPriceCents`);
    if (quantity <= 0 || unitPriceCents < 0) {
      throw new RangeError(`lines[${index}] has invalid quantity or unitPriceCents`);
    }
    return {
      sku: line.sku,
      category: typeof line.category === 'string' ? line.category : 'general',
      quantity,
      unitPriceCents,
    };
  });

  const promo =
    raw.promo && typeof raw.promo === 'object'
      ? {
          code: String(raw.promo.code ?? 'PROMO'),
          percentBps: assertSafeInt(raw.promo.percentBps ?? 0, 'promo.percentBps'),
          maxCapCents:
            raw.promo.maxCapCents !== undefined && raw.promo.maxCapCents !== null
              ? assertSafeInt(raw.promo.maxCapCents, 'promo.maxCapCents')
              : null,
          eligibleCategories: Array.isArray(raw.promo.eligibleCategories)
            ? raw.promo.eligibleCategories.map(String)
            : [],
        }
      : null;

  return {
    orderId: raw.orderId,
    customerTier,
    currency,
    destination: {
      country: String(raw.destination.country ?? 'US').toUpperCase(),
      region: String(raw.destination.region ?? '').toUpperCase(),
      zone: String(raw.destination.zone ?? 'domestic-east'),
      international: Boolean(raw.destination.international),
    },
    promo,
    brokerageFeeCents,
    handlingFeeCents,
    ...(Array.isArray(raw.warehousePools) ? { warehousePools: raw.warehousePools } : {}),
    lines,
  };
}
