// @vitest-environment jsdom

import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import i18next from 'i18next';
import { initI18n } from '@/i18n';
import { EditorSection } from '@/components/Settings/EditorSection';
import { searchSettings } from '@/components/Settings/settingsSearchModel';
import { useSettingsStore } from '@/stores/settingsStore';

const originalLingua = window.lingua;

beforeAll(async () => {
  await initI18n();
});

afterEach(() => {
  cleanup();
  (window as { lingua?: unknown }).lingua = originalLingua;
  useSettingsStore.setState({ isolateJsRunnerProcess: true });
});

describe('EditorSection — Isolate JS/TS runner process toggle', () => {
  it('renders the toggle on desktop and flips isolateJsRunnerProcess in settingsStore', async () => {
    await i18next.changeLanguage('en');
    (window as { lingua?: unknown }).lingua = { platform: 'darwin' };

    render(<EditorSection />);
    const toggle = screen.getByTestId('settings-isolate-js-runner');
    expect(toggle).toBeDefined();
    expect(useSettingsStore.getState().isolateJsRunnerProcess).toBe(true);

    fireEvent.click(toggle);
    expect(useSettingsStore.getState().isolateJsRunnerProcess).toBe(false);
  });

  it('hides the toggle on web builds', async () => {
    await i18next.changeLanguage('en');
    (window as { lingua?: unknown }).lingua = { platform: 'web' };

    render(<EditorSection />);
    expect(screen.queryByTestId('settings-isolate-js-runner')).toBeNull();
  });

  it('indexes isolate-js-runner in Settings search on desktop (EN and ES) and omits it on web', async () => {
    (window as { lingua?: unknown }).lingua = { platform: 'darwin' };
    await i18next.changeLanguage('en');
    expect(
      searchSettings('isolate', i18next.t.bind(i18next)).some((r) => r.id === 'isolate-js-runner')
    ).toBe(true);

    await i18next.changeLanguage('es');
    expect(
      searchSettings('aislar', i18next.t.bind(i18next)).some((r) => r.id === 'isolate-js-runner')
    ).toBe(true);

    (window as { lingua?: unknown }).lingua = { platform: 'web' };
    await i18next.changeLanguage('en');
    expect(
      searchSettings('isolate', i18next.t.bind(i18next)).some((r) => r.id === 'isolate-js-runner')
    ).toBe(false);
  });
});
