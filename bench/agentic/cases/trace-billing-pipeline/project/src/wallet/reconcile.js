import { roundHalfEven } from '../pricing/rounding.js';
import { filterActiveCredits, sortCreditsByExpiry } from './expiry.js';

function creditToInvoiceCents(amountCents, fxRateBps, useFloor) {
  const scaled = (amountCents * fxRateBps) / 10000;
  return useFloor ? Math.floor(scaled) : roundHalfEven(scaled);
}

export function reconcileWallet(tenant, invoice, grossCents) {
  const active = sortCreditsByExpiry(filterActiveCredits(tenant.walletCredits, invoice.billingDate));
  const fxRateBps = invoice.creditFxRateBps ?? 10000;
  const multiCurrency = fxRateBps !== 10000;

  let owed = grossCents;
  let creditApplied = 0;
  const creditIds = [];

  for (const credit of active) {
    if (owed <= 0) break;
    const converted = creditToInvoiceCents(credit.amountCents, fxRateBps, multiCurrency && credit.fxRounded !== true);
    const take = Math.min(converted, owed);
    if (take <= 0) continue;
    owed -= take;
    creditApplied += take;
    creditIds.push(credit.id);
  }

  return {
    creditApplied,
    creditIds,
    amountDueCents: owed,
  };
}

export function availableWalletCents(tenant, billingDate, fxRateBps = 10000) {
  const active = filterActiveCredits(tenant.walletCredits, billingDate);
  let total = 0;
  for (const c of active) total += roundHalfEven((c.amountCents * fxRateBps) / 10000);
  return total;
}
