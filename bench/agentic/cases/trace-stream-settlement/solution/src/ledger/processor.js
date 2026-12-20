import { toSettlementCents, setFxRate } from '../fx/converter.js';
import { reserveHoldCents, releaseAllowed } from '../reserve/policy.js';
import { captureFeeCents, chargebackFeeCents } from '../fees/schedule.js';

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
    lastFxRateBps: 10000,
  };
}

export function applyEvent(event, merchants, fxBook, captures) {
  if (event.type === 'fx_adjust') {
    const oldRate = fxBook[event.currency] ?? 10000;
    setFxRate(fxBook, event.currency, event.rateBps);
    if (oldRate > 0) {
      for (const m of merchants.values()) {
        if (m.pendingRefundCents > 0) {
          m.pendingRefundCents = Math.round((m.pendingRefundCents * event.rateBps) / oldRate);
        }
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
      m.pendingRefundCents += refundSettled;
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
