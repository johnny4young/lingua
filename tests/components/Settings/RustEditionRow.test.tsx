import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import i18next from 'i18next';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { initI18n } from '@/i18n';
import { RustEditionRow } from '@/components/Settings/RustEditionRow';
import { settingsMerge } from '@/stores/settingsMerge';
import { useSettingsStore } from '@/stores/settingsStore';

const initialSettings = useSettingsStore.getState();
const originalLingua = window.lingua;

function onPlatform(platform: string) {
  Object.defineProperty(window, 'lingua', { configurable: true, value: { platform } });
}

beforeEach(async () => {
  initI18n('en');
  await i18next.changeLanguage('en');
  onPlatform('darwin');
});

afterEach(() => {
  useSettingsStore.setState(initialSettings, true);
  Object.defineProperty(window, 'lingua', { configurable: true, value: originalLingua });
});

describe('Settings Rust edition row', () => {
  it('starts on Auto and keeps the picked edition', async () => {
    render(<RustEditionRow />);
    expect(screen.getByRole('button', { name: 'Auto' }).getAttribute('aria-pressed')).toBe('true');
    await userEvent.click(screen.getByRole('button', { name: '2021' }));
    expect(useSettingsStore.getState().rustEdition).toBe('2021');
    expect(screen.getByRole('button', { name: '2021' }).getAttribute('aria-pressed')).toBe('true');
  });

  it('reads in Spanish', async () => {
    await i18next.changeLanguage('es');
    render(<RustEditionRow />);
    expect(screen.getByRole('group', { name: 'Edición de Rust' })).toBeTruthy();
  });

  it('stays out of the web app, which cannot run Rust', () => {
    onPlatform('web');
    const { container } = render(<RustEditionRow />);
    expect(container.childElementCount).toBe(0);
  });

  it('restores a saved edition and replaces an unknown one with Auto', () => {
    const merge = (rustEdition: unknown) => settingsMerge({ rustEdition }, initialSettings).rustEdition;
    expect(merge('2021')).toBe('2021');
    expect(merge('2015')).toBe('auto');
  });
});
