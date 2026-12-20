export function createWalletLedger(tenants) {
  const map = new Map();
  for (const tenant of tenants) {
    map.set(
      tenant.id,
      (tenant.walletCredits ?? []).map(c => ({ ...c }))
    );
  }
  return map;
}

export function getTenantCredits(ledger, tenantId) {
  return ledger.get(tenantId) ?? [];
}

export function deductCredit(credits, creditId, amountCents) {
  for (const credit of credits) {
    if (credit.id === creditId) {
      credit.amountCents = Math.max(0, credit.amountCents - amountCents);
      return;
    }
  }
}

export function sumLedgerBalance(ledger) {
  let total = 0;
  for (const credits of ledger.values()) {
    for (const c of credits) total += c.amountCents;
  }
  return total;
}

export function cloneCredits(credits) {
  return (credits ?? []).map(c => ({ ...c }));
}

export function appendCreditEntry(ledger, tenantId, entry) {
  if (!ledger.has(tenantId)) ledger.set(tenantId, []);
  ledger.get(tenantId).push({ ...entry });
}
