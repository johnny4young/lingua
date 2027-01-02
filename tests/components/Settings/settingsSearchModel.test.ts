import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import i18next from 'i18next';
import { initI18n } from '../../../src/renderer/i18n';
import { searchSettings } from '../../../src/renderer/components/Settings/settingsSearchModel';
import { _resetEndpointCacheForTesting } from '../../../src/renderer/utils/telemetryPolicy';

describe('searchSettings', () => {
  beforeAll(async () => {
    await initI18n();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    _resetEndpointCacheForTesting();
  });

  it('finds individual controls instead of only their rail tab', async () => {
    await i18next.changeLanguage('en');

    const results = searchSettings('font size', i18next.t.bind(i18next));

    expect(results[0]?.id).toBe('font-size');
    expect(results[0]?.tab).toBe('editor');
    expect(results[0]?.targetId).toBe('editor-font-size');
  });

  it('matches localized labels and accent-insensitive Spanish aliases', async () => {
    await i18next.changeLanguage('es');

    expect(
      searchSettings('telemetria', i18next.t.bind(i18next))[0]?.id
    ).toBe('telemetry');
    expect(
      searchSettings('tamaño fuente', i18next.t.bind(i18next))[0]?.id
    ).toBe('font-size');
  });

  it('names the Privacy entries after the sections they land on', async () => {
    await i18next.changeLanguage('en');
    const [localData] = searchSettings('local data', i18next.t.bind(i18next));
    expect(localData).toMatchObject({ label: 'Local data', targetId: 'section-privacy-trust' });
    expect(searchSettings('opfs', i18next.t.bind(i18next))[0]?.targetId).toBe(
      'section-privacy-trust'
    );
  });

  it('requires every query token and leaves blank searches closed', async () => {
    await i18next.changeLanguage('en');

    expect(searchSettings('', i18next.t.bind(i18next))).toEqual([]);
    expect(
      searchSettings('runtime worker', i18next.t.bind(i18next))[0]?.id
    ).toBe('default-runtime');
    expect(searchSettings('runtime telemetry', i18next.t.bind(i18next))).toEqual(
      []
    );
  });

  it('finds Account pricing guidance in English and Spanish', async () => {
    await i18next.changeLanguage('en');
    expect(searchSettings('pricing', i18next.t.bind(i18next))[0]?.id).toBe('license');
    await i18next.changeLanguage('es');
    expect(searchSettings('precios', i18next.t.bind(i18next))[0]?.id).toBe('license');
  });

  it('surfaces disabled-in-build telemetry and privacy descriptions as resolved string keys in EN and ES', async () => {
    vi.stubEnv('VITE_LINGUA_TELEMETRY_DISABLED', undefined);
    vi.stubEnv('VITE_LINGUA_TELEMETRY_URL', undefined);
    _resetEndpointCacheForTesting();

    await initI18n('en');
    const enTelemetry = searchSettings('telemetry', i18next.t.bind(i18next)).find(
      (entry) => entry.id === 'telemetry'
    );
    const enPrivacy = searchSettings('privacy', i18next.t.bind(i18next)).find(
      (entry) => entry.id === 'privacy'
    );
    expect(enTelemetry?.descriptionKey).toBe('privacy.telemetry.disabledHint');
    expect(enTelemetry?.description).toContain('Disabled in this build');
    expect(enPrivacy?.descriptionKey).toBe('privacy.descriptionDisabled');
    expect(enPrivacy?.description).toContain('Telemetry and crash reporting are disabled in this build.');

    await initI18n('es');
    const esTelemetry = searchSettings('telemetria', i18next.t.bind(i18next)).find(
      (entry) => entry.id === 'telemetry'
    );
    const esPrivacy = searchSettings('privacidad', i18next.t.bind(i18next)).find(
      (entry) => entry.id === 'privacy'
    );
    expect(esTelemetry?.descriptionKey).toBe('privacy.telemetry.disabledHint');
    expect(esTelemetry?.description).toContain('Desactivada en esta compilación');
    expect(esPrivacy?.descriptionKey).toBe('privacy.descriptionDisabled');
    expect(esPrivacy?.description).toContain(
      'La telemetría y los reportes de fallos están desactivados en esta compilación.'
    );
  });
});
