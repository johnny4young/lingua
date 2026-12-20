import { toSettlementCents, setFxRate } from '../fx/converter.js';
import { reserveHoldCents, releaseAllowed } from '../reserve/policy.js';
import { captureFeeCents, chargebackFeeCents } from '../fees/schedule.js';

const pendingBooks = new WeakMap();

function getPendingBook(merchant) {
  let book = pendingBooks.get(merchant);
  if (!book) {
    book = { fixedCents: 0, floatingByCurrency: new Map() };
    pendingBooks.set(merchant, book);
  }
  return book;
}

function recomputePendingRefundCents(merchant, fxBook) {
  const book = pendingBooks.get(merchant);
  if (!book) return;
  let total = book.fixedCents;
  for (const [currency, originalCents] of book.floatingByCurrency) {
    const rate = fxBook[currency] ?? 10000;
    total += Math.round((originalCents * rate) / 10000);
  }
  merchant.pendingRefundCents = total;
}

export function initMerchantState(id, tier, reserveBps) {
  return {
    id,
    tier,
    reserveBps,
    grossCents: 0,
    feeCents: 0,
    refundCents: 0,
    chargebackCents: 0,
    reserveCents: 0,
    payoutCents: 0,
    pendingRefundCents: 0,
  };
}

export function applyEvent(event, merchants, fxBook, captures) {
  if (event.type === 'fx_adjust') {
    setFxRate(fxBook, event.currency, event.rateBps);
    for (const m of merchants.values()) {
      const book = pendingBooks.get(m);
      if (book && book.floatingByCurrency.has(event.currency)) {
        recomputePendingRefundCents(m, fxBook);
      }
    }
    return;
  }

  let m = merchants.get(event.merchantId);
  if (!m) {
    m = initMerchantState(event.merchantId, event.tier ?? 'standard', event.reserveBps ?? 500);
    merchants.set(event.merchantId, m);
  }

  if (event.type === 'capture') {
    const settled = toSettlementCents(event.amountCents, event.currency, fxBook);
    const fee = captureFeeCents(settled, m.tier);
    const hold = reserveHoldCents(settled, m.reserveBps);
    m.grossCents += settled;
    m.feeCents += fee;
    m.reserveCents += hold;
    captures.set(event.txId, {
      merchantId: m.id,
      currency: event.currency,
      originalAmountCents: event.amountCents,
      settledCents: settled,
      captureRateBps: fxBook[event.currency] ?? 10000,
      refundedCents: 0,
    });
    return;
  }

  if (event.type === 'partial_refund') {
    const cap = captures.get(event.txId);
    if (!cap) return;
    const rate = event.settleAtCaptureRate ? cap.captureRateBps : (fxBook[cap.currency] ?? 10000);
    const refundSettled = Math.round((event.amountCents * rate) / 10000);
    cap.refundedCents += refundSettled;
    m.refundCents += refundSettled;
    if (event.deferred) {
      const book = getPendingBook(m);
      if (event.settleAtCaptureRate) {
        book.fixedCents += refundSettled;
      } else {
        book.floatingByCurrency.set(cap.currency, (book.floatingByCurrency.get(cap.currency) ?? 0) + event.amountCents);
      }
      recomputePendingRefundCents(m, fxBook);
      if (m.reserveCents >= Math.round(refundSettled / 2)) {
        m.reserveCents -= Math.round(refundSettled / 2);
      }
    }
    return;
  }

  if (event.type === 'chargeback') {
    const settled = toSettlementCents(event.amountCents, event.currency, fxBook);
    m.chargebackCents += settled;
    m.feeCents += chargebackFeeCents(m.tier);
    return;
  }

  if (event.type === 'reserve_release') {
    const release = releaseAllowed(m, event.amountCents);
    m.reserveCents -= release;
    m.payoutCents += release;
    return;
  }

  if (event.type === 'payout') {
    const net = m.grossCents - m.feeCents - m.refundCents - m.chargebackCents - m.reserveCents - m.payoutCents;
    if (net > 0) m.payoutCents += net;
  }
}
