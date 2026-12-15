import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import i18next from 'i18next';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { initI18n } from '../../../src/renderer/i18n';
import { ComparePlansDialog } from '../../../src/renderer/components/Plans/ComparePlansDialog';
import * as trialServer from '../../../src/renderer/services/trialServer';
import { subscribeRecoveryPrefill } from '../../../src/renderer/components/Settings/pendingRecoveryEmail';
import { _resetCommandBusForTesting, subscribeCommand } from '../../../src/renderer/stores/commandBus';
import { useLicenseStore } from '../../../src/renderer/stores/licenseStore';
import type { LicenseTier } from '../../../src/shared/license';

const DAY = 86_400_000;

function seedTier(tier: Exclude<LicenseTier, 'free'>, daysLeft: number, kind: 'active' | 'grace' = 'active') {
  const ends = new Date(Date.now() + daysLeft * DAY - 60_000).toISOString();
  act(() => {
    useLicenseStore.setState({
      token: `dev-${tier}.token`,
      status: {
        kind,
        verification: {
          ok: true,
          state: 'active',
          supportWindowEndsAt: Date.parse(ends),
          payload: { productId: 'lingua', tier, issuedTo: 'dev@localhost', issuedAt: new Date(Date.parse(ends) - 14 * DAY).toISOString(), supportWindowEndsAt: ends, entitlements: [] },
        },
      },
      lastVerifiedAt: Date.now(),
    } as never);
  });
}

describe('ComparePlansDialog', () => {
  beforeAll(async () => {
    await initI18n('en');
    await i18next.changeLanguage('en');
  });
  beforeEach(() => {
    act(() => useLicenseStore.setState({ token: null, status: { kind: 'free' }, lastVerifiedAt: null } as never));
  });
  afterEach(() => _resetCommandBusForTesting());

  it('shows the plan table with Free numbers from the enforced limits', () => {
    render(<ComparePlansDialog onClose={vi.fn()} />);
    expect(screen.getByTestId('compare-plans-row-tabs').textContent).toContain('Open tabs');
    expect(screen.getByTestId('compare-plans-row-tabs').textContent).toContain('3');
    expect(screen.getByTestId('compare-plans-row-timeline').textContent).toContain('20 steps');
    expect(screen.getByTestId('compare-plans-row-timeline').textContent).toContain('5,000 steps');
    expect(screen.getByTestId('compare-plans-row-importCapsule').querySelectorAll('[aria-label="Included"]')).toHaveLength(2);
  });

  it('opens an in-place trial email form on Free without closing the dialog', () => {
    const onClose = vi.fn();
    const openLicense = vi.fn();
    subscribeCommand('settings.openLicense', openLicense);
    render(<ComparePlansDialog onClose={onClose} />);
    expect(screen.getByTestId('compare-plans-trial').textContent).toContain('Try Pro for 14 days');
    fireEvent.click(screen.getByTestId('compare-plans-start-trial'));
    expect(onClose).not.toHaveBeenCalled();
    expect(openLicense).not.toHaveBeenCalled();
    expect(screen.getByTestId('trial-email-input')).toBeTruthy();
    expect(screen.getByTestId('trial-start')).toBeTruthy();
  });

  it('shows pricing cards for Monthly, Pro one-time, and Team and links each anchor', () => {
    const openExternal = vi.fn().mockResolvedValue(true);
    (window as unknown as { lingua: unknown }).lingua = { ...(window as unknown as { lingua?: object }).lingua, openExternal };
    render(<ComparePlansDialog onClose={vi.fn()} />);
    expect(screen.getByTestId('compare-plans-card-monthly').textContent).toContain('$5');
    expect(screen.getByTestId('compare-plans-card-pro').textContent).toContain('$59');
    expect(screen.getByTestId('compare-plans-card-pro').textContent).toContain('regular price');
    expect(screen.getByTestId('compare-plans-card-pro').textContent).not.toContain('$39');
    expect(screen.getByTestId('compare-plans-card-team').textContent).toContain('$7');
    fireEvent.click(screen.getByTestId('compare-plans-card-pro'));
    expect(openExternal).toHaveBeenCalledWith('https://linguacode.dev/pricing#pro-lifetime');
  });

  it('activates a trial in place and handles invalid email and recoverable unavailability', async () => {
    const onClose = vi.fn();
    const openLicense = vi.fn();
    subscribeCommand('settings.openLicense', openLicense);
    const startTrialSpy = vi.spyOn(trialServer, 'startTrial');
    const setTokenSpy = vi.spyOn(useLicenseStore.getState(), 'setLicenseToken').mockResolvedValue({ kind: 'active' } as never);

    render(<ComparePlansDialog onClose={onClose} />);
    fireEvent.click(screen.getByTestId('compare-plans-start-trial'));

    fireEvent.change(screen.getByTestId('trial-email-input'), { target: { value: 'not-an-email' } });
    fireEvent.click(screen.getByTestId('trial-start'));
    expect(screen.getByTestId('trial-email-error')).toBeTruthy();
    expect(startTrialSpy).not.toHaveBeenCalled();

    startTrialSpy.mockResolvedValueOnce({ ok: true, token: 'signed.trial.token', tier: 'trial', expiresAt: '2026-12-15T00:00:00.000Z' } as never);
    fireEvent.change(screen.getByTestId('trial-email-input'), { target: { value: 'dev@example.com' } });
    fireEvent.click(screen.getByTestId('trial-start'));
    await waitFor(() => expect(setTokenSpy).toHaveBeenCalledWith('signed.trial.token'));

    fireEvent.click(screen.getByTestId('compare-plans-start-trial'));
    startTrialSpy.mockResolvedValueOnce({ ok: false, reason: 'trial-unavailable', canRecover: true } as never);
    fireEvent.change(screen.getByTestId('trial-email-input'), { target: { value: 'used@example.com' } });
    fireEvent.click(screen.getByTestId('trial-start'));
    await waitFor(() => expect(openLicense).toHaveBeenCalled());
    expect(onClose).toHaveBeenCalled();
    // The typed email reaches the recovery form instead of being dropped.
    const received: string[] = [];
    const unsubscribe = subscribeRecoveryPrefill(email => received.push(email));
    await waitFor(() => expect(received).toEqual(['used@example.com']));
    unsubscribe();

    startTrialSpy.mockRestore();
    setTokenSpy.mockRestore();
  });

  it('shows the days a trial has left', () => {
    seedTier('trial', 11);
    render(<ComparePlansDialog onClose={vi.fn()} />);
    expect(screen.getByTestId('compare-plans-trial').textContent).toBe('Pro trial · 11 of 14 days left');
    expect(screen.queryByTestId('compare-plans-start-trial')).toBeNull();
  });

  it('says the trial ended during its grace period', () => {
    seedTier('trial', -2, 'grace');
    render(<ComparePlansDialog onClose={vi.fn()} />);
    expect(screen.getByTestId('compare-plans-trial').textContent).toBe('Your Pro trial has ended');
  });

  it('lists the Free languages from the enforced set', () => {
    render(<ComparePlansDialog onClose={vi.fn()} />);
    expect(screen.getByTestId('compare-plans-row-languages').textContent).toContain('Ruby');
    expect(screen.getByTestId('compare-plans-row-languages').textContent).toContain('Python');
  });

  it('shows no trial row on a paid plan', () => {
    seedTier('pro', 300);
    render(<ComparePlansDialog onClose={vi.fn()} />);
    expect(screen.queryByTestId('compare-plans-trial')).toBeNull();
  });

  it('opens the pricing page', () => {
    const openExternal = vi.fn().mockResolvedValue(true);
    (window as unknown as { lingua: unknown }).lingua = { ...(window as unknown as { lingua?: object }).lingua, openExternal };
    render(<ComparePlansDialog onClose={vi.fn()} />);
    fireEvent.click(screen.getByTestId('compare-plans-pricing'));
    expect(openExternal).toHaveBeenCalledWith('https://linguacode.dev/pricing');
  });
});
