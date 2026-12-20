export function isCreditActive(credit, billingDate) {
  if (!credit || credit.amountCents <= 0) return false;
  if (!credit.expiresAt) return true;
  return credit.expiresAt >= billingDate;
}

export function filterActiveCredits(credits, billingDate) {
  return (credits ?? []).filter(c => isCreditActive(c, billingDate));
}

export function sortCreditsByExpiry(credits) {
  return [...credits].sort((a, b) => {
    const ax = a.expiresAt ?? '9999-12-31';
    const bx = b.expiresAt ?? '9999-12-31';
    return ax.localeCompare(bx) || a.id.localeCompare(b.id);
  });
}

export function expiringWithinDays(credits, billingDate, days = 30) {
  const base = Date.parse(`${billingDate}T00:00:00Z`);
  if (!Number.isFinite(base)) return [];
  const limit = base + days * 86_400_000;
  return filterActiveCredits(credits, billingDate).filter(c => {
    if (!c.expiresAt) return false;
    return Date.parse(`${c.expiresAt}T00:00:00Z`) <= limit;
  });
}

export function totalActiveCreditCents(credits, billingDate) {
  return filterActiveCredits(credits, billingDate).reduce((acc, c) => acc + c.amountCents, 0);
}

export function splitExpiredCredits(credits, billingDate) {
  const active = [];
  const expired = [];
  for (const c of credits ?? []) {
    if (isCreditActive(c, billingDate)) active.push(c);
    else expired.push(c);
  }
  return { active, expired };
}
