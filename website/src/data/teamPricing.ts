import process from 'node:process';

export const TEAM_DEVICES_PER_SEAT = 3;
export const TEAM_MAX_DEVICES = 1000;

/**
 * Mirrors license-server deviceLimitForProduct: accepts a positive integer
 * override in 1..1000 and falls back to TEAM_DEVICES_PER_SEAT otherwise.
 */
export function resolveTeamDevicesPerSeat(raw?: string): number {
  const trimmed = raw?.trim();
  const parsed = trimmed && /^\d+$/.test(trimmed) ? Number.parseInt(trimmed, 10) : Number.NaN;
  return Number.isFinite(parsed) && parsed >= 1 && parsed <= TEAM_MAX_DEVICES
    ? parsed
    : TEAM_DEVICES_PER_SEAT;
}

/** Resolves Team device allowances at site build time. */
export function teamPlan(rawLimit: string | undefined = process.env.POLAR_TEAM_DEVICE_LIMIT) {
  return {
    devicesPerSeat: resolveTeamDevicesPerSeat(rawLimit),
    maxDevices: TEAM_MAX_DEVICES,
  };
}

export type TeamPlan = ReturnType<typeof teamPlan>;
