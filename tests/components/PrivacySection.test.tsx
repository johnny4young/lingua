import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { initI18n } from '@/i18n';
import { PrivacySection } from '@/components/Settings/PrivacySection';
import { useSettingsStore } from '@/stores/settingsStore';
import * as telemetryPolicy from '@/utils/telemetryPolicy';

describe('PrivacySection', () => {
  const initial = useSettingsStore.getState();

  beforeEach(async () => {
    useSettingsStore.setState(initial, true);
    await initI18n('en');
    vi.stubEnv('VITE_LINGUA_TELEMETRY_DISABLED', undefined);
    vi.stubEnv('VITE_LINGUA_TELEMETRY_URL', 'https://updates.linguacode.dev/telemetry');
    telemetryPolicy._resetEndpointCacheForTesting();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    telemetryPolicy._resetEndpointCacheForTesting();
    useSettingsStore.setState(initial, true);
  });

  it('locks the toggle off and renders disabled-in-build copy in EN and ES when reporting is unavailable', async () => {
    vi.stubEnv('VITE_LINGUA_TELEMETRY_DISABLED', undefined);
    vi.stubEnv('VITE_LINGUA_TELEMETRY_URL', undefined);
    telemetryPolicy._resetEndpointCacheForTesting();
    useSettingsStore.setState({ ...initial, telemetryConsent: 'granted' });

    const { rerender } = render(<PrivacySection />);
    const toggle = screen.getByRole('switch', {
      name: /usage analytics|telemetry/i,
    }) as HTMLButtonElement;
    expect(toggle.disabled).toBe(true);
    expect(toggle.getAttribute('aria-checked')).toBe('false');
    expect(screen.getByTestId('telemetry-status').textContent).toBe('Disabled in this build');
    expect(
      screen.getByText(/Telemetry and crash reporting are disabled in this build\./i)
    ).toBeTruthy();

    await initI18n('es');
    rerender(<PrivacySection />);
    expect(screen.getByTestId('telemetry-status').textContent).toBe(
      'Desactivada en esta compilación'
    );
    expect(
      screen.getByText(
        /La telemetría y los reportes de fallos están desactivados en esta compilación\./i
      )
    ).toBeTruthy();
  });

  it('keeps the toggle interactive when only crash reporting is enabled so granted consent can be revoked', async () => {
    const user = userEvent.setup();
    vi.stubEnv('VITE_LINGUA_TELEMETRY_DISABLED', undefined);
    vi.stubEnv('VITE_LINGUA_TELEMETRY_URL', undefined);
    telemetryPolicy._resetEndpointCacheForTesting();
    const originalLingua = window.lingua;
    try {
      Object.defineProperty(window, 'lingua', {
        configurable: true,
        writable: true,
        value: { platform: 'darwin' },
      });
      telemetryPolicy._setCrashReportingAvailableForTesting(true);
      useSettingsStore.setState({ ...initial, telemetryConsent: 'granted' });

      render(<PrivacySection />);
      const toggle = screen.getByRole('switch', {
        name: /usage analytics|telemetry/i,
      }) as HTMLButtonElement;
      expect(toggle.disabled).toBe(false);
      expect(toggle.getAttribute('aria-checked')).toBe('true');

      await user.click(toggle);
      expect(useSettingsStore.getState().telemetryConsent).toBe('declined');
    } finally {
      Object.defineProperty(window, 'lingua', {
        configurable: true,
        writable: true,
        value: originalLingua,
      });
    }
  });

  it('renders the unset status copy before the user makes a choice', () => {
    render(<PrivacySection />);

    expect(screen.getByText('Privacy + Trust')).toBeTruthy();
    expect(screen.getByText('Run Ledger')).toBeTruthy();
    expect(screen.getByTestId('telemetry-status').textContent).toContain('Not set');
  });

  it('flips the consent to granted and back to declined from a single toggle', async () => {
    const user = userEvent.setup();
    render(<PrivacySection />);

    const toggle = screen.getByRole('switch', {
      name: /usage analytics|telemetry/i,
    });
    expect(toggle.getAttribute('aria-checked')).toBe('false');

    await user.click(toggle);
    expect(await screen.findByText('Enabled — thanks for helping improve Lingua.')).toBeTruthy();
    expect(
      screen
        .getByRole('switch', { name: /usage analytics|telemetry/i })
        .getAttribute('aria-checked')
    ).toBe('true');

    await user.click(toggle);
    expect(await screen.findByText('Declined — no data leaves your machine.')).toBeTruthy();
    expect(
      screen
        .getByRole('switch', { name: /usage analytics|telemetry/i })
        .getAttribute('aria-checked')
    ).toBe('false');
  });

  it('keeps the Run Ledger off by default and reports session-only storage when enabled', async () => {
    const user = userEvent.setup();
    render(<PrivacySection />);

    const toggle = screen.getByTestId('run-ledger-toggle');
    expect(toggle.getAttribute('aria-checked')).toBe('false');
    expect(screen.getByTestId('run-ledger-status').textContent).toContain('nothing is recorded');

    await user.click(toggle);

    expect(useSettingsStore.getState().runLedgerEnabled).toBe(true);
    expect(screen.getByTestId('run-ledger-status').textContent).toContain('this session only');
  });

  it('keeps the private-host opt-in unavailable without the desktop bridge', () => {
    render(<PrivacySection />);
    const toggle = screen.getByTestId('http-private-hosts-toggle') as HTMLButtonElement;
    expect(toggle.disabled).toBe(true);
    expect(toggle.getAttribute('aria-checked')).toBe('false');
    expect(screen.getByText(/controlled by the browser/i)).toBeTruthy();
  });

  // `shareLinkConfirmEnabled` was removed; the share-link
  // confirmation modal is now the only path before clipboard writes
  // (safer default for accidental shares). The toggle no longer
  // renders.
});
