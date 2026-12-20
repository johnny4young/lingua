export function createFxBook(initialRates) {
  return { ...initialRates };
}

export function setFxRate(fxBook, currency, rateBps) {
  fxBook[currency] = rateBps;
}

export function toSettlementCents(amountCents, currency, fxBook) {
  const rate = fxBook[currency] ?? 10000;
  return Math.round((amountCents * rate) / 10000);
}
