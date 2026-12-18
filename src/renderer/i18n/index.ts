import i18next from 'i18next';
import type { TOptions } from 'i18next';
import { initReactI18next } from 'react-i18next';
import type { AppLanguage } from '../types/language';
import en from './locales/en/common.json';
import {
  COMMON_NAMESPACE,
  coerceSupportedLanguage,
  resolveSystemLanguage,
  type SupportedLanguage,
} from '../../shared/i18n/languages';

type CommonCatalog = typeof en;

const loadedCatalogs: Partial<Record<SupportedLanguage, CommonCatalog>> = {
  en,
};
let spanishCatalogPromise: Promise<CommonCatalog> | null = null;

async function loadCatalog(language: SupportedLanguage): Promise<CommonCatalog> {
  if (language === 'en') return en;
  if (loadedCatalogs.es) return loadedCatalogs.es;
  // Database connection, HTTP builder, debugger, explain panel, Tests tab, Compare runs, timeline, run regions, Instant SQL, pipeline export, clipboard, Local MCP, native SQL engine, Settings privacy, capsule import, Start, project explorer, notebook, theme pack, answer object, run meter, cron phrase, tool answer and QR code copy are separate files so English can leave them out of the boot catalog.
  spanishCatalogPromise ??= Promise.all([
    import('./locales/es/common.json'),
    import('./locales/es/sqlConnections.json'),
    import('./locales/es/httpBuilder.json'),
    import('./locales/es/debugger.json'),
    import('./locales/es/explain.json'),
    import('./locales/es/tests.json'),
    import('./locales/es/runCompare.json'),
    import('./locales/es/timeline.json'),
    import('./locales/es/runRegions.json'),
    import('./locales/es/sqlInstant.json'),
    import('./locales/es/pipelineJs.json'),
    import('./locales/es/clipboardChains.json'),
    import('./locales/es/localMcp.json'),
    import('./locales/es/sqlLocalEngine.json'),
    import('./locales/es/settingsPrivacy.json'),
    import('./locales/es/capsuleImport.json'),
    import('./locales/es/start.json'),
    import('./locales/es/explorer.json'),
    import('./locales/es/notebook.json'),
    import('./locales/es/appearance.json'),
    import('./locales/es/answers.json'),
    import('./locales/es/runMeter.json'),
    import('./locales/es/cronPhrase.json'),
    import('./locales/es/toolAnswers.json'),
    import('./locales/es/qrCode.json'),
  ]).then(
    (catalogs) => Object.assign({}, ...catalogs.map((catalog) => catalog.default)) as CommonCatalog
  );
  const catalog = await spanishCatalogPromise;
  loadedCatalogs.es = catalog;
  if (initialized) {
    i18next.addResourceBundle('es', COMMON_NAMESPACE, catalog, true, true);
  }
  return catalog;
}

function rendererResources() {
  return {
    en: { [COMMON_NAMESPACE]: en },
    ...(loadedCatalogs.es
      ? { es: { [COMMON_NAMESPACE]: loadedCatalogs.es } }
      : {}),
  };
}

function updateDocumentLanguage(language: string): void {
  if (typeof document !== 'undefined') {
    document.documentElement.lang = language;
  }
}

/**
 * Returns the current active app language, tolerating the case where
 * i18next has not been initialized yet (e.g. during early bootstrap or
 * isolated unit tests). Always resolves to a supported language string
 * that can safely be forwarded to `translateCommon` or sent over IPC.
 */
export function getActiveAppLanguage(): string {
  return coerceSupportedLanguage(
    i18next.resolvedLanguage ?? i18next.language ?? 'en'
  );
}

/** Collects the localized string for `key` across every supported app locale (`en` and `es`). */
export async function getSupportedLocaleTranslations(key: keyof CommonCatalog): Promise<string[]> {
  const values: string[] = [en[key]];
  try {
    const esCatalog = await loadCatalog('es');
    if (typeof esCatalog[key] === 'string') values.push(esCatalog[key]);
  } catch {
    // Offline/test fallback keeps at least English.
  }
  return [...new Set(values.filter((v): v is string => typeof v === 'string' && v.length > 0))];
}

/** Renderer/web translation without importing the main-process catalog. */
export function translateAppCommon(
  key: string,
  options?: TOptions
): string {
  return options !== undefined ? i18next.t(key, options) : i18next.t(key);
}

export function getBrowserSystemLanguages(
  browserNavigator:
    | Pick<Navigator, 'languages' | 'language'>
    | undefined = typeof navigator !== 'undefined' ? navigator : undefined
): string[] {
  if (browserNavigator && Array.isArray(browserNavigator.languages)) {
    const languages = browserNavigator.languages.filter(Boolean);
    if (languages.length > 0) {
      return [...languages];
    }
  }

  if (browserNavigator?.language) {
    return [browserNavigator.language];
  }

  return ['en'];
}

let initialized = false;

/**
 * Initialise i18next synchronously with bundled resources.
 * Must be called once before React renders.
 *
 * The `initReactI18next` plugin is bound here so that `useTranslation()`
 * works in any component without an explicit provider.
 */
export async function initI18n(language: string): Promise<typeof i18next> {
  const resolvedLanguage = coerceSupportedLanguage(language);
  if (resolvedLanguage === 'es') {
    await loadCatalog('es');
  }

  if (initialized) {
    // Already initialised — just switch the language after its lazy catalog is
    // available. English remains synchronous because it is the boot fallback.
    await i18next.changeLanguage(resolvedLanguage);
    updateDocumentLanguage(resolvedLanguage);
    return i18next;
  }

  initialized = true;

  i18next.use(initReactI18next).init({
    lng: resolvedLanguage,
    fallbackLng: 'en',
    defaultNS: COMMON_NAMESPACE,
    ns: [COMMON_NAMESPACE],
    initAsync: false,
    resources: rendererResources(),
    interpolation: { escapeValue: false },
    react: { useSuspense: false },
  });

  updateDocumentLanguage(resolvedLanguage);

  return i18next;
}

/**
 * Switch the active language at runtime.
 * Resolves `'system'` via the provided callback before calling `changeLanguage`.
 */
export async function changeAppLanguage(
  language: AppLanguage,
  getSystemLanguages: () => Promise<string[]>
): Promise<void> {
  let resolved = language as string;
  if (language === 'system') {
    try {
      const systemLangs = await getSystemLanguages();
      resolved = resolveSystemLanguage(systemLangs);
    } catch {
      resolved = 'en';
    }
  }
  const supported = coerceSupportedLanguage(resolved);
  if (supported === 'es') {
    await loadCatalog('es');
  }
  await i18next.changeLanguage(supported);
  updateDocumentLanguage(supported);
}

export { resolveSystemLanguage };
