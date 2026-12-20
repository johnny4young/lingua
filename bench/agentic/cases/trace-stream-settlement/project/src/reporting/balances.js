export function finalizeBalances(merchants) {
  const out = {};
  for (const id of [...merchants.keys()].sort()) {
    const m = merchants.get(id);
    out[id] = {
      netAvailable: m.grossCents - m.feeCents - m.refundCents - m.chargebackCents - m.reserveCents - m.payoutCents,
      pendingRefundCents: m.pendingRefundCents,
      reserveCents: m.reserveCents,
      payoutCents: m.payoutCents,
    };
  }
  return out;
}

export function diffBalances(actual, expected) {
  const diffs = [];
  for (const id of Object.keys(expected).sort()) {
    const a = actual[id];
    const e = expected[id];
    if (!a || JSON.stringify(a) !== JSON.stringify(e)) {
      diffs.push(`${id}: actual=${JSON.stringify(a)} expected=${JSON.stringify(e)}`);
    }
  }
  return diffs;
}
