import { ratioApply, roundHalfEven } from './rounding.js';

export function prorateAmount(fullMonthCents, activeDays, cycleDays = 30) {
  if (cycleDays <= 0) return 0;
  if (activeDays >= cycleDays) return fullMonthCents;
  if (activeDays <= 0) return 0;
  return ratioApply(fullMonthCents, activeDays, cycleDays);
}

export function prorateSegments(segments, cycleDays = 30) {
  let total = 0;
  const details = [];
  for (const seg of segments) {
    const amount = prorateAmount(seg.monthlyCents, seg.days, cycleDays);
    details.push({ label: seg.label, days: seg.days, amount });
    total += amount;
  }
  return { total, details };
}

export function midCycleSeatAdjustment(planSeatCents, oldSeats, newSeats, remainingDays, cycleDays = 30) {
  const deltaSeats = newSeats - oldSeats;
  if (deltaSeats === 0) return 0;
  const fullDelta = deltaSeats * planSeatCents;
  return ratioApply(fullDelta, remainingDays, cycleDays);
}

export function prorateBaseFees(baseParts, activeDays, cycleDays = 30) {
  return {
    baseFee: prorateAmount(baseParts.baseFee, activeDays, cycleDays),
    seats: prorateAmount(baseParts.seats, activeDays, cycleDays),
    apiOverage: baseParts.apiOverage,
    support: prorateAmount(baseParts.support, activeDays, cycleDays),
  };
}

export function clampCycleDays(days) {
  if (!Number.isInteger(days) || days < 1) return 30;
  return Math.min(31, days);
}

export function prorateFractionBps(activeDays, cycleDays = 30) {
  if (cycleDays <= 0) return 0;
  return roundHalfEven((Math.min(Math.max(activeDays, 0), cycleDays) * 10000) / cycleDays);
}

export function computeGraceAdjustment(fullCents, graceDays, cycleDays = 30) {
  if (graceDays <= 0) return 0;
  return -prorateAmount(fullCents, Math.min(graceDays, 7), cycleDays);
}

export function sumProratedParts(parts) {
  return parts.baseFee + parts.seats + parts.apiOverage + parts.support;
}

export function isPartialCycle(activeDays, cycleDays = 30) {
  return activeDays > 0 && activeDays < cycleDays;
}

export function annualPrepayProration(annualCents, unusedMonths) {
  if (unusedMonths <= 0) return 0;
  return ratioApply(annualCents, Math.min(unusedMonths, 12), 12);
}

export function validateProrationWindow(activeDays, cycleDays) {
  if (activeDays < 0 || activeDays > cycleDays) {
    throw new Error(`Invalid activeDays ${activeDays} for cycle ${cycleDays}`);
  }
  return true;
}
