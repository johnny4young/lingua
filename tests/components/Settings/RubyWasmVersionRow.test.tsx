import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import i18next from 'i18next';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { initI18n } from '@/i18n';
import { RubyWasmVersionRow } from '@/components/Settings/RubyWasmVersionRow';
import { settingsMerge } from '@/stores/settingsMerge';
import { useSettingsStore } from '@/stores/settingsStore';

const initialSettings = useSettingsStore.getState();

beforeEach(async () => {
  initI18n('en');
  await i18next.changeLanguage('en');
});

afterEach(() => {
  useSettingsStore.setState(initialSettings, true);
});

describe('Settings Ruby WebAssembly version row', () => {
  it('defaults to 4.0 and switches between 4.0 and 3.4', async () => {
    render(<RubyWasmVersionRow />);

    const btn40 = screen.getByTestId('settings-ruby-wasm-version-4.0');
    const btn34 = screen.getByTestId('settings-ruby-wasm-version-3.4');

    expect(btn40.getAttribute('aria-pressed')).toBe('true');
    expect(btn34.getAttribute('aria-pressed')).toBe('false');

    await userEvent.click(btn34);
    expect(useSettingsStore.getState().rubyWasmVersion).toBe('3.4');
    expect(btn34.getAttribute('aria-pressed')).toBe('true');
    expect(btn40.getAttribute('aria-pressed')).toBe('false');

    await userEvent.click(btn40);
    expect(useSettingsStore.getState().rubyWasmVersion).toBe('4.0');
  });

  it('renders localized label in Spanish', async () => {
    await i18next.changeLanguage('es');
    render(<RubyWasmVersionRow />);
    expect(screen.getByRole('group', { name: 'Versión de Ruby WebAssembly' })).toBeTruthy();
  });

  it('sanitizes persisted rubyWasmVersion values during settings rehydration', () => {
    const merge = (rubyWasmVersion: unknown) =>
      settingsMerge({ rubyWasmVersion }, initialSettings).rubyWasmVersion;

    expect(merge('4.0')).toBe('4.0');
    expect(merge('3.4')).toBe('3.4');
    expect(merge('2.7')).toBe('4.0');
    expect(merge(undefined)).toBe('4.0');
  });
});
