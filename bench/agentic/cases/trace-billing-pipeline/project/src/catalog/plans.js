const PLAN_CATALOG = {
  starter: {
    code: 'starter',
    tier: 'smb',
    monthlySeatCents: 1900,
    includedSeats: 5,
    baseFeeCents: 4900,
    overagePerApiK: 45,
    includedApiK: 200,
    supportFeeCents: 0,
  },
  growth: {
    code: 'growth',
    tier: 'mid',
    monthlySeatCents: 3500,
    includedSeats: 15,
    baseFeeCents: 14900,
    overagePerApiK: 32,
    includedApiK: 1000,
    supportFeeCents: 4900,
  },
  enterprise: {
    code: 'enterprise',
    tier: 'enterprise',
    monthlySeatCents: 5200,
    includedSeats: 40,
    baseFeeCents: 49900,
    overagePerApiK: 18,
    includedApiK: 5000,
    supportFeeCents: 19900,
  },
  regulated: {
    code: 'regulated',
    tier: 'enterprise',
    monthlySeatCents: 6800,
    includedSeats: 50,
    baseFeeCents: 79900,
    overagePerApiK: 15,
    includedApiK: 8000,
    supportFeeCents: 39900,
  },
};

export function getPlan(code) {
  const plan = PLAN_CATALOG[code];
  if (!plan) throw new Error(`Unknown plan code: ${code}`);
  return { ...plan };
}

export function listPlans() {
  return Object.values(PLAN_CATALOG).map(plan => ({ ...plan }));
}

export function isEnterprisePlan(code) {
  const plan = getPlan(code);
  return plan.tier === 'enterprise';
}

export function seatChargeCents(plan, activeSeats) {
  const billableSeats = Math.max(0, activeSeats - plan.includedSeats);
  return billableSeats * plan.monthlySeatCents;
}

export function apiOverageCents(plan, apiCallsK) {
  const overageK = Math.max(0, apiCallsK - plan.includedApiK);
  return overageK * plan.overagePerApiK;
}

export function baseSubscriptionCents(plan, activeSeats, apiCallsK) {
  return {
    baseFee: plan.baseFeeCents,
    seats: seatChargeCents(plan, activeSeats),
    apiOverage: apiOverageCents(plan, apiCallsK),
    support: plan.supportFeeCents,
  };
}

export function minimumCommitCents(plan) {
  return plan.baseFeeCents + plan.supportFeeCents;
}

export function planAnnualFactorBps(termMonths) {
  if (termMonths >= 24) return 8500;
  if (termMonths >= 12) return 9000;
  return 10000;
}

export function summarizePlanMix(invoices) {
  const counts = {};
  for (const inv of invoices) {
    counts[inv.planCode] = (counts[inv.planCode] ?? 0) + 1;
  }
  return counts;
}

export function upgradeDeltaCents(fromCode, toCode) {
  const from = getPlan(fromCode);
  const to = getPlan(toCode);
  return Math.max(0, to.baseFeeCents - from.baseFeeCents);
}

export function downgradeCreditEligible(fromCode, toCode) {
  const from = getPlan(fromCode);
  const to = getPlan(toCode);
  return from.baseFeeCents > to.baseFeeCents && from.tier === 'enterprise';
}

export function validateSeatCount(plan, seats) {
  if (!Number.isInteger(seats) || seats < 1) {
    throw new Error(`Invalid seat count ${seats} for plan ${plan.code}`);
  }
  return seats;
}
