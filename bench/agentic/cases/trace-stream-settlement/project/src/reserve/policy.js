export function reserveHoldCents(grossCents, reserveBps) {
  if (reserveBps <= 0 || grossCents <= 0) return 0;
  return Math.round((grossCents * reserveBps) / 10000);
}

export function releaseAllowed(state, requestedCents) {
  return Math.min(Math.max(0, requestedCents), state.reserveCents);
}
