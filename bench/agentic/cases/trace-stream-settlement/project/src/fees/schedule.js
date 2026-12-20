export function captureFeeCents(amountCents, tier) {
  const bps = tier === 'enterprise' ? 190 : tier === 'growth' ? 240 : 290;
  const fixed = tier === 'enterprise' ? 15 : 30;
  return Math.round((amountCents * bps) / 10000) + fixed;
}

export function chargebackFeeCents(tier) {
  return tier === 'enterprise' ? 1000 : 1500;
}
