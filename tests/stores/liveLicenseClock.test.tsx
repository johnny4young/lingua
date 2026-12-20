import { act, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import '@/i18n';
import { DEFAULT_GRACE_PERIOD_MS, type LicenseTier } from '@/../shared/license';
import { LicenseBadge } from '@/components/Toolbar/LicenseBadge';
import { useEffectiveTier, useEntitlement, useLiveLicenseStatus } from '@/hooks/useEntitlement';
import { useTrialStatus } from '@/hooks/useTrialStatus';
import { currentEffectiveTier, resolveLiveLicenseStatus } from '@/stores/licenseSelectors';
import { useLicenseStore } from '@/stores/licenseStore';
import { resolveTelemetryBase } from '@/utils/telemetryEmitter';

function Probe() {
  const tier = useEffectiveTier();
  const status = useLiveLicenseStatus();
  const notebookAllowed = useEntitlement('NOTEBOOK_MODE');
  return (
    <div>
      <span data-testid="probe-tier">{tier}</span>
      <span data-testid="probe-status">{status.kind}</span>
      <span data-testid="probe-notebook">{String(notebookAllowed)}</span>
      <LicenseBadge />
    </div>
  );
}

function seedVerifiedLicense(tier: LicenseTier, supportWindowEndsAt: number) {
  useLicenseStore.setState({
    status: {
      kind: 'active',
      verification: {
        ok: true,
        state: 'active',
        supportWindowEndsAt,
        updatesIncludedUntil: tier === 'pro_lifetime' ? supportWindowEndsAt : null,
        updatesLapsed: false,
        payload: {
          productId: 'lingua',
          tier,
          issuedTo: 'dev@example.com',
          issuedAt: new Date(supportWindowEndsAt - 30 * 86_400_000).toISOString(),
          supportWindowEndsAt: new Date(supportWindowEndsAt).toISOString(),
          entitlements: [],
        },
      },
    },
  });
}

describe('live license grace and expiry clock', () => {
  const initialLicense = useLicenseStore.getState();

  beforeEach(() => {
    vi.useFakeTimers({ now: Date.parse('2026-12-20T12:00:00.000Z') });
  });

  afterEach(() => {
    vi.useRealTimers();
    useLicenseStore.setState(initialLicense, true);
  });

  it('transitions active -> grace -> expired live while the app stays open without restarting', () => {
    const start = Date.now();
    const supportEndsAt = start + 5_000;
    seedVerifiedLicense('pro', supportEndsAt);

    render(<Probe />);
    expect(screen.getByTestId('probe-tier').textContent).toBe('pro');
    expect(screen.getByTestId('probe-status').textContent).toBe('active');
    expect(screen.getByTestId('probe-notebook').textContent).toBe('true');
    expect(screen.getByTestId('license-badge').getAttribute('data-license-tier')).toBe('pro');

    // Cross supportWindowEndsAt -> enters offline grace, still Pro.
    act(() => {
      vi.advanceTimersByTime(5_002);
    });
    expect(screen.getByTestId('probe-status').textContent).toBe('grace');
    expect(screen.getByTestId('probe-tier').textContent).toBe('pro');
    expect(currentEffectiveTier()).toBe('pro');

    // Cross supportWindowEndsAt + 14d grace -> drops live to Free / invalid(expired).
    act(() => {
      vi.advanceTimersByTime(DEFAULT_GRACE_PERIOD_MS);
    });
    expect(screen.getByTestId('probe-status').textContent).toBe('invalid');
    expect(screen.getByTestId('probe-tier').textContent).toBe('free');
    expect(screen.getByTestId('probe-notebook').textContent).toBe('false');
    expect(screen.getByTestId('license-badge').getAttribute('data-license-tier')).toBe('free');
    expect(currentEffectiveTier()).toBe('free');
  });

  it('re-evaluates immediately on window focus after system sleep and keeps pro_lifetime perpetual', () => {
    const start = Date.now();
    seedVerifiedLicense('pro', start + 1_000);

    const view = render(<Probe />);
    expect(screen.getByTestId('probe-tier').textContent).toBe('pro');

    // Simulate laptop sleeping past the entire grace period without intermediate timer ticks.
    vi.setSystemTime(start + DEFAULT_GRACE_PERIOD_MS + 60_000);
    act(() => {
      window.dispatchEvent(new Event('focus'));
    });
    expect(screen.getByTestId('probe-tier').textContent).toBe('free');
    expect(screen.getByTestId('probe-status').textContent).toBe('invalid');

    // pro_lifetime never expires across arbitrary future dates.
    act(() => {
      seedVerifiedLicense('pro_lifetime', start - DEFAULT_GRACE_PERIOD_MS * 10);
    });
    expect(screen.getByTestId('probe-tier').textContent).toBe('pro_lifetime');
    expect(screen.getByTestId('probe-status').textContent).toBe('active');
    view.unmount();
  });

  it('keeps derived grace objects referentially stable, zeroes trial daysLeft in grace, and updates telemetry status', () => {
    function TrialProbe() {
      const trial = useTrialStatus();
      return (
        <span data-testid="trial-summary">
          {trial ? `${trial.daysLeft}:${String(trial.ended)}` : 'none'}
        </span>
      );
    }

    const start = Date.now();
    seedVerifiedLicense('trial', start + 2_000);
    render(<TrialProbe />);
    expect(screen.getByTestId('trial-summary').textContent).toBe('1:false');
    expect(resolveTelemetryBase().licenseStatus).toBe('active');

    // Cross into grace and trigger an unrelated store field update before checking stability.
    vi.setSystemTime(start + 3_000);
    act(() => {
      useLicenseStore.setState({ serverSync: 'ok' });
    });
    expect(screen.getByTestId('trial-summary').textContent).toBe('0:true');
    expect(resolveTelemetryBase().licenseStatus).toBe('grace');

    const stored = useLicenseStore.getState().status;
    expect(resolveLiveLicenseStatus(stored)).toBe(resolveLiveLicenseStatus(stored));

    // Expire past grace.
    act(() => {
      vi.advanceTimersByTime(DEFAULT_GRACE_PERIOD_MS + 5_000);
    });
    expect(screen.getByTestId('trial-summary').textContent).toBe('none');
    expect(resolveTelemetryBase().licenseStatus).toBe('invalid');
  });
});
