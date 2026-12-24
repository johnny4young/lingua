import { readFileSync } from 'node:fs';
import path from 'node:path';
import {
  expect,
  test as base,
  type Browser,
  type BrowserContext,
  type Locator,
  type Page,
  type Route,
} from '@playwright/test';
import type { WorkflowMode } from '../../src/shared/workflowMode';
import { UTILITY_CATEGORY } from '../../src/renderer/data/utilityCategories';
import type { DeveloperUtilityId } from '../../src/renderer/data/developerUtilityCatalog';
import { isKnownBenignConsoleError } from './consoleErrorFilter';

const repoRoot = process.cwd();
const packageJson = JSON.parse(readFileSync(path.join(repoRoot, 'package.json'), 'utf8')) as {
  version: string;
};

const SETTINGS_KEY = 'lingua-settings';
const SNIPPETS_KEY = 'lingua-snippets';
const LICENSE_SERVER_HOST = 'https://licenses.linguacode.dev';
const LICENSE_SERVER_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
  'Access-Control-Allow-Headers': 'authorization,content-type',
};

export const APP_VERSION = packageJson.version;
export const DEV_LICENSE_TOKEN = process.env.LINGUA_DEV_LICENSE_TOKEN;
// Seeded settings keep the Classic appearance; only installs with no stored settings start on Ink.
export const DEFAULT_FONT_STACK = "'JetBrains Mono', 'Fira Code', 'Cascadia Code', monospace";

if (!DEV_LICENSE_TOKEN) {
  throw new Error('LINGUA_DEV_LICENSE_TOKEN was not set by the Playwright config.');
}

// -----------------------------------------------------------------------------
// Seeding & fixtures
// -----------------------------------------------------------------------------

type Locale = 'system' | 'en' | 'es';

type SeedOptions = {
  language?: Locale;
  snippetCount?: number;
  suppressWhatsNew?: boolean;
  /** Explicit release version to seed; overrides suppressWhatsNew when set. */
  lastSeenVersion?: string | null;
  showStatusBar?: boolean;
  workflowModeDefaultsByLanguage?: Record<string, WorkflowMode>;
  /**
   * When true, the session is seeded with a Pro dev license already applied
   * at boot time. Use this for tests that only need Pro to exercise a
   * specific flow — the license-apply UI is covered separately by the
   * settings spec so duplicating the apply click here just burns seconds.
   */
  primeProLicense?: boolean;
  restoreSessionMode?: 'always' | 'ask' | 'never';
  /** Theme and editor theme seeded together, e.g. dark + lingua-ink for the Ink palette. */
  appearance?: { theme: 'dark' | 'light'; editorTheme: string; fontFamily?: string };
  /** Tabs of the last session, as `lingua-session` persists them. */
  savedTabs?: readonly object[];
};

type SeededSnippet = {
  id: string;
  language: string;
  label: string;
  description: string;
  code: string;
  createdAt: number;
};

function buildSeededSnippets(count: number): SeededSnippet[] {
  return Array.from({ length: count }, (_, index) => ({
    id: `seed-snippet-${index + 1}`,
    language: 'javascript',
    label: `Seed snippet ${index + 1}`,
    description: 'Seeded snippet',
    code: `console.log(${index + 1});`,
    createdAt: Date.now() + index,
  }));
}

export function trackConsoleErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on('console', message => {
    if (message.type() === 'error') {
      const text = message.text();
      if (isKnownBenignConsoleError(text)) return;
      errors.push(text);
    }
  });
  page.on('pageerror', error => {
    if (isKnownBenignConsoleError(error.message)) return;
    errors.push(error.message);
  });
  return errors;
}

function buildE2eDevice(deviceId: string) {
  const now = Math.floor(Date.now() / 1000);
  return {
    id: `device-${deviceId}`,
    deviceId,
    deviceName: 'E2E browser',
    os: 'web-chromium',
    surface: 'web',
    activatedAt: now,
    lastSeenAt: now,
  };
}

async function fulfillLicenseJson(route: Route, body: unknown, status = 200): Promise<void> {
  const versionedBody =
    body !== null && typeof body === 'object' && !Array.isArray(body)
      ? { protocolVersion: 1, ...(body as Record<string, unknown>) }
      : body;
  await route.fulfill({
    status,
    contentType: 'application/json',
    headers: LICENSE_SERVER_HEADERS,
    body: JSON.stringify(versionedBody),
  });
}

async function fulfillCorsPreflight(route: Route): Promise<boolean> {
  if (route.request().method() !== 'OPTIONS') return false;
  await route.fulfill({
    status: 204,
    headers: LICENSE_SERVER_HEADERS,
  });
  return true;
}

// On the context so a page opened by hand is covered too. A spec's own page.route
// still runs first, so it can capture a mocked endpoint such as /telemetry.
async function installLicenseServerMock(context: BrowserContext): Promise<void> {
  // Keep every web E2E independent from the production update worker. The
  // app polls this endpoint on boot even when telemetry is declined; without
  // a route, an offline or DNS-restricted runner logs a browser-level resource
  // error and turns the zero-console-errors fixture into a network flake.
  await context.route('**/updates.linguacode.dev/web/version', async route => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      headers: { 'Access-Control-Allow-Origin': '*' },
      body: JSON.stringify({ version: APP_VERSION }),
    });
  });

  // Every e2e build now has `VITE_LINGUA_TELEMETRY_URL`
  // baked in (see playwright.license-web.config.mts). Tests that
  // grant consent (telemetry.spec.ts) install their own /telemetry
  // route to capture events; every other test seeds consent as
  // `declined`, so no fire is expected. Belt-and-suspenders: this
  // global stub returns 204 so an accidental fire never reaches the
  // real production worker.
  await context.route('**/updates.linguacode.dev/telemetry', async route => {
    if (route.request().method() === 'OPTIONS') {
      await route.fulfill({
        status: 204,
        headers: {
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Methods': 'POST, OPTIONS',
          'Access-Control-Allow-Headers': 'Content-Type',
        },
      });
      return;
    }
    await route.fulfill({
      status: 204,
      headers: { 'Access-Control-Allow-Origin': '*' },
    });
  });

  await context.route(`${LICENSE_SERVER_HOST}/licenses/status**`, async route => {
    if (await fulfillCorsPreflight(route)) return;

    const url = new URL(route.request().url());
    const deviceId = url.searchParams.get('deviceId') ?? 'e2e-device';
    const devices = { desktop: [], web: [buildE2eDevice(deviceId)] };
    await fulfillLicenseJson(route, {
      ok: true,
      licenseId: 'lic_e2e',
      status: 'active',
      tier: 'pro',
      expiresAt: null,
      supportWindowEndsAt: Date.now() + 30 * 24 * 60 * 60 * 1000,
      devices,
      deviceLimit: { desktop: 3, web: 3 },
      deviceRegistered: true,
    });
  });

  await context.route(`${LICENSE_SERVER_HOST}/licenses/activate`, async route => {
    if (await fulfillCorsPreflight(route)) return;

    let input: { deviceId?: string };
    try {
      input = route.request().postDataJSON() as { deviceId?: string };
    } catch {
      input = {};
    }
    const deviceId = input.deviceId ?? 'e2e-device';
    await fulfillLicenseJson(route, {
      ok: true,
      licenseId: 'lic_e2e',
      activated: true,
      idempotent: false,
      devices: { desktop: [], web: [buildE2eDevice(deviceId)] },
      deviceLimit: { desktop: 3, web: 3 },
    });
  });

  await context.route(`${LICENSE_SERVER_HOST}/licenses/devices/remove`, async route => {
    if (await fulfillCorsPreflight(route)) return;

    await fulfillLicenseJson(route, {
      ok: true,
      licenseId: 'lic_e2e',
      removed: true,
      devices: { desktop: [], web: [] },
      deviceLimit: { desktop: 3, web: 3 },
    });
  });
}

/**
 * Extended Playwright test fixture that fails any test which produces a
 * console error or page error. Every integration test in this repo runs
 * under this fixture — the zero-error bar is the first line of defense
 * against renderer regressions (Tailwind collisions, React warnings,
 * i18next missing-key warnings, etc.).
 */
export const test = base.extend<{ consoleErrors: string[] }>({
  context: async ({ context }, use) => {
    await installLicenseServerMock(context);
    await use(context);
  },
  consoleErrors: [
    async ({ page }, use) => {
      const errors = trackConsoleErrors(page);
      await use(errors);
      expect(errors, errors.join('\n')).toEqual([]);
    },
    { auto: true },
  ],
});

export { expect };

/** For a spec that needs its own storage: `browser.newContext()` alone has no mocks. */
export async function newMockedContext(browser: Browser): Promise<BrowserContext> {
  const context = await browser.newContext();
  await installLicenseServerMock(context);
  return context;
}

export async function seedSession(page: Page, options: SeedOptions = {}): Promise<void> {
  const {
    language = 'system',
    snippetCount = 0,
    suppressWhatsNew = true,
    lastSeenVersion,
    primeProLicense = false,
    showStatusBar,
    workflowModeDefaultsByLanguage,
    restoreSessionMode,
    appearance,
    savedTabs,
  } = options;

  await page.addInitScript(
    ({
      currentVersion,
      settingsKey,
      snippetsKey,
      licenseKey,
      seededLanguage,
      seededSnippets,
      seededShowStatusBar,
      seededWorkflowModeDefaults,
      shouldSuppressWhatsNew,
      seededLastSeenVersion,
      seededLicenseToken,
      seededRestoreMode,
      seededAppearance,
    }) => {
      // Guard: only prime storage when it's empty. Init scripts run on
      // every navigation (including reloads), so re-seeding each time
      // would clobber settings the user toggled in the app — and that
      // would defeat persistence assertions after a reload.
      if (window.localStorage.getItem(settingsKey)) return;

      window.localStorage.clear();
      window.sessionStorage.clear();

      window.localStorage.setItem(
        settingsKey,
        JSON.stringify({
          state: {
            language: seededLanguage,
            lastSeenVersion:
              seededLastSeenVersion === undefined
                ? shouldSuppressWhatsNew
                  ? currentVersion
                  : null
                : seededLastSeenVersion,
            suppressTourAutoStart: true,
            hasCompletedOnboardingFirstRun: true,
            hasCompletedOnboardingFirstSnippet: true,
            telemetryConsent: 'declined',
            ...(seededRestoreMode === undefined ? {} : { restoreSessionMode: seededRestoreMode }),
            ...(seededAppearance ?? {}),
            ...(seededShowStatusBar === undefined ? {} : { showStatusBar: seededShowStatusBar }),
            ...(seededWorkflowModeDefaults === undefined
              ? {}
              : { workflowModeDefaultsByLanguage: seededWorkflowModeDefaults }),
          },
          // Current schema preserves restoreSessionMode; legacy v0 migrates its boolean.
          version: seededRestoreMode === undefined ? 0 : 3,
        })
      );

      window.localStorage.setItem(
        snippetsKey,
        JSON.stringify({
          state: {
            snippets: seededSnippets,
          },
          version: 0,
        })
      );

      if (seededLicenseToken) {
        window.localStorage.setItem(
          licenseKey,
          JSON.stringify({
            state: { token: seededLicenseToken },
            version: 0,
          })
        );
      }
    },
    {
      currentVersion: APP_VERSION,
      settingsKey: SETTINGS_KEY,
      snippetsKey: SNIPPETS_KEY,
      licenseKey: 'lingua-license',
      seededLanguage: language,
      seededSnippets: buildSeededSnippets(snippetCount),
      seededShowStatusBar: showStatusBar,
      seededRestoreMode: restoreSessionMode,
      seededAppearance: appearance ?? null,
      seededWorkflowModeDefaults: workflowModeDefaultsByLanguage,
      shouldSuppressWhatsNew: suppressWhatsNew,
      seededLastSeenVersion: lastSeenVersion,
      seededLicenseToken: primeProLicense ? (DEV_LICENSE_TOKEN ?? null) : null,
    }
  );

  // After the settings seed, which clears storage on a first load.
  if (savedTabs) {
    await page.addInitScript(tabs => {
      if (window.localStorage.getItem('lingua-session')) return;
      window.localStorage.setItem('lingua-session', JSON.stringify({ state: { savedTabs: tabs, savedActiveIndex: 0 }, version: 2 }));
    }, savedTabs);
  }
}

export async function gotoApp(page: Page): Promise<void> {
  await page.goto('/');
  await expect(page.getByTestId('license-badge')).toBeVisible();
}

/**
 * Wait for the license badge to settle onto a specific tier. When
 * `primeProLicense` is set, the store rehydrates with the token then
 * kicks off an async revalidation — meaning the badge briefly shows
 * `FREE` before flipping to `PRO`. Any assertion that depends on the
 * tier being active must await this helper first.
 */
export async function expectTier(page: Page, tier: 'FREE' | 'PRO'): Promise<void> {
  await expect(page.getByTestId('license-badge')).toContainText(tier);
}

// -----------------------------------------------------------------------------
// Overlay navigation — bilingual role/testid helpers
// -----------------------------------------------------------------------------

export async function dismissWhatsNew(page: Page): Promise<void> {
  const closeButton = page
    .getByRole('button', { name: /close what's new|cerrar novedades/i })
    .first();
  if (await closeButton.isVisible().catch(() => false)) {
    await closeButton.click();
  }
}

export async function openSettings(page: Page): Promise<void> {
  const heading = page.getByRole('heading', {
    name: /^(workspace settings|configuración del espacio de trabajo)$/i,
  });
  // Under CI load the shortcut can fire before its listener exists, so retry the
  // gesture. It toggles Settings, and the overlay chunk is lazy, so confirm the
  // heading is absent first and give each attempt 5s to render.
  // Do not probe the pill with a short-timeout click: on a busy page the timeout
  // can leave Playwright's click interceptor installed, which swallows later
  // trusted clicks, including Enter on a button.
  await expect(async () => {
    if (await heading.isVisible().catch(() => false)) return;
    // Hydration can restore the What's New overlay after gotoApp resolves;
    // it would swallow the shortcut.
    await dismissWhatsNew(page);
    await page.keyboard.press('ControlOrMeta+Comma');
    await expect(heading).toBeVisible({ timeout: 5_000 });
  }).toPass({ timeout: 45_000 });
}

type SettingsTabId =
  | 'general'
  | 'appearance'
  | 'editor'
  | 'languages'
  | 'environment'
  | 'privacy'
  | 'account'
  | 'shortcuts'
  | 'plugins'
  | 'recovery';

export async function openSettingsTab(page: Page, tabId: SettingsTabId): Promise<void> {
  const tab = page.getByTestId(`settings-tab-${tabId}`);
  await tab.click();
  await expect(tab).toHaveAttribute('aria-selected', 'true');
}

export async function closeSettings(page: Page): Promise<void> {
  const settingsHeading = page.getByRole('heading', {
    name: /^(workspace settings|configuración del espacio de trabajo)$/i,
  });

  if (!(await settingsHeading.isVisible().catch(() => false))) {
    return;
  }

  await page.keyboard.press('Escape');
  await expect(settingsHeading).toBeHidden();
}

export async function openConsole(page: Page): Promise<void> {
  const consoleTab = page.getByTestId('bottom-panel-console-tab');
  const expandedDock = page.locator('[data-testid="results-dock"][data-expanded="true"]');
  if ((await expandedDock.isVisible().catch(() => false)) && (await consoleTab.getAttribute('aria-selected')) === 'true') {
    return;
  }

  // The dock is open by default; a tab opens it when folded and selects Console.
  await consoleTab.click();
  await expect(expandedDock).toBeVisible();
  await expect(consoleTab).toHaveAttribute('aria-selected', 'true');
}

export async function openQuickOpen(page: Page): Promise<void> {
  await page.getByTestId('action-pill-quick-open').click();
  await expect(page.getByPlaceholder(/go to file|ir al archivo/i)).toBeVisible();
}

export async function openCommandPalette(page: Page): Promise<void> {
  await page.getByRole('button', { name: /command palette|paleta de comandos/i }).click();
  await expect(paletteInput(page)).toBeVisible();
}

export function paletteInput(page: Page): Locator {
  return page.getByPlaceholder(
    /search templates, snippets, commands|buscar plantillas, fragmentos, comandos/i
  );
}

export async function openSnippets(page: Page): Promise<void> {
  await page.getByRole('button', { name: /snippets|fragmentos/i }).click();
  await expect(
    page.getByRole('button', { name: /save active tab|guardar pestaña activa/i })
  ).toBeVisible();
}

export async function closeSnippets(page: Page): Promise<void> {
  await page.getByRole('button', { name: /close snippets|cerrar fragmentos/i }).click();
  await expect(
    page.getByRole('button', { name: /save active tab|guardar pestaña activa/i })
  ).toBeHidden();
}

export async function openDeveloperUtilities(page: Page): Promise<void> {
  await page.getByRole('button', { name: /developer utilities|utilidades de desarrollo/i }).click();
  await expect(page.getByTestId('developer-utilities-workspace')).toBeVisible();
  // The tool list starts folded to its icon rail; these flows browse the list.
  const expand = page.getByTestId('utility-rail-expand');
  if (await expand.isVisible().catch(() => false)) await expand.click();
  await expect(page.getByTestId('utilities-search-input')).toBeVisible();
}

/** Opens the tool's category row in the Utilities list, which starts with only the open tool's category open. */
export async function revealUtility(page: Page, id: string): Promise<void> {
  const item = page.getByTestId(`utility-item-${id}`);
  if (await item.isVisible().catch(() => false)) return;
  const category = page.getByTestId(`utility-category-${UTILITY_CATEGORY[id as DeveloperUtilityId]}`);
  if ((await category.getAttribute('aria-expanded')) !== 'true') await category.click();
  await expect(item).toBeVisible();
}

export async function closeDeveloperUtilities(page: Page): Promise<void> {
  await page
    .getByRole('button', { name: /close utilities|cerrar utilities/i })
    .click({ force: true });
  await expect(page.getByTestId('developer-utilities-workspace')).toHaveCount(0);
}

/**
 * Open a palette entry by fuzzy search. The helper opens the palette,
 * types the query, and clicks the first matching action button — mirrors
 * the real "open overlay from the palette" flow users rely on.
 */
export async function openPaletteAction(
  page: Page,
  query: string,
  actionName: RegExp | string
): Promise<void> {
  await openCommandPalette(page);
  await paletteInput(page).fill(query);
  await page.getByRole('option', { name: actionName }).click();
}

// -----------------------------------------------------------------------------
// License flows
// -----------------------------------------------------------------------------

/**
 * Paste + apply the dev license minted by run-playwright-web-validation.mjs.
 * Asserts the license-clear button shows up (= active tier persisted) and
 * that the status pill reflects the expected copy.
 */
export async function applyDevLicense(page: Page, expectedStatus: RegExp | string): Promise<void> {
  if ((await page.getByTestId('license-input').count()) === 0) {
    await openSettingsTab(page, 'account');
  }
  await page
    .getByRole('textbox', { name: /paste a license token|pega un token de licencia/i })
    .fill(DEV_LICENSE_TOKEN);
  await page.getByRole('button', { name: /apply license|aplicar licencia/i }).click();
  await expect(page.getByTestId('license-clear')).toBeVisible();
  await expect(page.getByTestId('license-status-pill')).toContainText(expectedStatus);
}

export async function clearLicense(page: Page): Promise<void> {
  if ((await page.getByTestId('license-clear').count()) === 0) {
    await openSettingsTab(page, 'account');
  }
  await page.getByTestId('license-clear').click();
  // accessibility pass — Remove license now routes through a confirm
  // dialog before dropping Pro -> Free.
  await page.getByTestId('license-clear-confirm-confirm').click();
  await expect(page.getByTestId('license-status-pill')).toContainText(/Free|Gratis/i);
}

// -----------------------------------------------------------------------------
// Runtime waits & signals
// -----------------------------------------------------------------------------

/**
 * Waits for a manual run started by `clickRun` to settle. The run claims its
 * session synchronously in the click handler, so `data-running` is already
 * true when the click returns. Auto-runs do not set this attribute.
 *
 * Generous 30s timeout because the web build still does worker warmup on
 * the first run per session; subsequent runs are near-instant.
 */
export async function waitForRunCompleted(page: Page): Promise<void> {
  await expect(page.getByTestId('action-pill-run')).toHaveAttribute('data-running', 'false', {
    timeout: 30_000,
  });
}

/** Replace the active Monaco buffer wholesale with `source`. */
export async function replaceEditorText(page: Page, source: string): Promise<void> {
  await page.locator('.monaco-editor').first().click({ position: { x: 140, y: 42 } });
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+A' : 'Control+A');
  await page.keyboard.press('Backspace');
  await page.keyboard.insertText(source);
}

/**
 * Await output unique to the newly edited source, then its terminal state.
 * Idle or a prior result alone can pass before the auto-run debounce starts.
 * Callers must choose an output marker that has not appeared in this tab.
 */
export async function replaceEditorAndWaitForAutoRun(
  page: Page,
  source: string,
  outputMarker: string
): Promise<void> {
  await replaceEditorText(page, source);
  await openConsole(page);
  await expect(page.getByTestId('console-entry-row').filter({ hasText: outputMarker }).first())
    .toBeVisible({ timeout: 30_000 });
  // The action pill's data-running tracks manual runs only, so it cannot
  // gate an auto-run. Auto-run's own settled signal, after source-specific
  // output, is the relevant completion evidence.
  await expect.poll(
    () => page.evaluate(() => window.__linguaE2e?.autoRunSettled?.() ?? false),
    { timeout: 30_000 }
  ).toBe(true);
  await expect(page.locator('[data-result-kind="run-status-pill"]')).toHaveCount(0);
}

/**
 * Wait for the seeded welcome scratchpad to produce output and settle before
 * a test clears the console. Checking only the idle Run label is insufficient:
 * the auto-run debounce may not have started yet, so that assertion can pass
 * immediately and let the pending run repopulate the supposedly-empty panel.
 *
 * Call after `openConsole` so the virtualized console rows are mounted.
 */
export async function waitForInitialAutoRunCompleted(page: Page): Promise<void> {
  await expect(page.getByTestId('console-entry-row').first()).toBeVisible({
    timeout: 30_000,
  });
  await expect(page.getByTestId('action-pill-run')).toHaveAttribute('data-running', 'false', {
    timeout: 30_000,
  });
}

/**
 * Wait for the seeded welcome scratchpad to be fully on screen and settled,
 * without requiring the console to be open (its sibling
 * waitForInitialAutoRunCompleted needs mounted console rows, which would
 * change the captured layout of a visual-evidence spec).
 *
 * The welcome tab mounts asynchronously after session rehydration, so a
 * capture taken too early shows a tab strip without welcome.js and one taken
 * late shows it — two stable digests for the same spec. Pinning both the
 * tab's presence and the run pill's idle state removes the race in the only
 * direction that terminates: present and settled.
 */
export async function waitForSeededWorkspaceSettled(page: Page): Promise<void> {
  await expect(
    page.getByTestId('editor-tab-filename').filter({ hasText: 'welcome.js' })
  ).toBeVisible({ timeout: 30_000 });
  await expect(page.getByTestId('action-pill-run')).toHaveAttribute('data-running', 'false', {
    timeout: 30_000,
  });
}

export async function clickRun(page: Page): Promise<void> {
  await page.getByTestId('action-pill-run').click();
}

export async function selectRuntimeMode(
  page: Page,
  mode: 'worker' | 'node' | 'browser-preview'
): Promise<void> {
  await page.getByTestId('action-pill-runtime').click();
  await page.getByTestId(`action-pill-runtime-option-${mode}`).click();
}

/**
 * Open the workflow menu and pick a mode.
 *
 * Waits for an execution already reported by the UI to settle first. Choosing
 * `run` or `debug` also fires that action, but its lazy controller can still be
 * loading while `data-running` is false. This helper selects a mode; it does
 * not guarantee that the dispatched action has completed. Tests that need a
 * completed run before their next gesture must await a fresh terminal result
 * (for example the active tab's first transition from idle to success).
 *
 * Same 30s budget and `data-running` signal as `waitForInitialAutoRunCompleted`.
 */
export async function selectWorkflowMode(
  page: Page,
  mode: 'run' | 'debug' | 'scratchpad'
): Promise<void> {
  await expect(page.getByTestId('action-pill-run')).toHaveAttribute('data-running', 'false', {
    timeout: 30_000,
  });
  await page.getByTestId('action-pill-run-menu').click();
  await page.getByTestId(`action-pill-workflow-option-${mode}`).click();
}

// -----------------------------------------------------------------------------
// Status notices & overflow
// -----------------------------------------------------------------------------

export async function expectNoticeContains(page: Page, text: string | RegExp): Promise<void> {
  await expect(page.getByTestId('status-notice-banner').filter({ hasText: text })).toBeVisible();
}

/**
 * Dismiss any currently-showing notice. The banner auto-dismisses after a
 * few seconds, but tests that trigger multiple consecutive upsells need to
 * clear the current one first to guarantee `expectNoticeContains` is
 * asserting on the intended message.
 */
export async function dismissNotice(page: Page): Promise<void> {
  const dismissButton = page.getByRole('button', {
    name: /dismiss notice|descartar aviso/i,
  });
  const banner = page.getByTestId('status-notice-banner');
  if (await dismissButton.isVisible().catch(() => false)) {
    const dismissed = (await banner.textContent()) ?? '';
    await dismissButton.click();
    // A queued notice may take its place, so check this one is gone.
    await expect
      .poll(async () => (await banner.count()) === 0 || (await banner.textContent()) !== dismissed)
      .toBe(true);
  }
}

export async function expectNoHorizontalOverflow(page: Page): Promise<void> {
  const hasOverflow = await page.evaluate(
    () => document.documentElement.scrollWidth > window.innerWidth + 1
  );
  expect(hasOverflow).toBe(false);
}

// -----------------------------------------------------------------------------
// Tab creation
// -----------------------------------------------------------------------------

/**
 * Make sure a JavaScript tab is open, clicking the Start page's JavaScript tile only
 * when no tab is coming. A tab that is already open, usually the seeded
 * `welcome.js`, is reused.
 */
export async function createJavaScriptTab(page: Page): Promise<void> {
  // Scoped to the tab strip: Start lists files and templates by name too.
  const existingJsTab = page
    .getByTestId('editor-tab-activation')
    .and(page.getByRole('button', { name: /JS .*\.js/i }))
    .first();
  const startJavaScriptTile = page.getByTestId('start-new-javascript');

  // The welcome seed comes from a lazy chunk, so the Start page can render first
  // and then vanish. It is only final once the seed has been decided.
  const welcomeSeedDecided = () =>
    page.evaluate(
      key =>
        JSON.parse(localStorage.getItem(key) ?? '{}').state?.hasCompletedOnboardingWelcome === true,
      SETTINGS_KEY
    );
  await expect(existingJsTab.or(startJavaScriptTile)).toBeVisible();
  await expect
    .poll(async () => (await existingJsTab.isVisible()) || (await welcomeSeedDecided()))
    .toBe(true);
  if (await existingJsTab.isVisible()) return;
  await startJavaScriptTile.click();
  await expect(existingJsTab).toBeVisible();
}

export async function createLanguageTab(
  page: Page,
  languageName: RegExp | string,
  tabName: RegExp
): Promise<void> {
  await page.getByTestId('action-pill-lang').click();
  await page.getByRole('menuitemradio', { name: languageName }).click();
  await expect(page.getByRole('button', { name: tabName }).last()).toBeVisible();
}

export async function closeActiveEditorTab(page: Page): Promise<void> {
  const activeTab = page
    .locator('[data-testid="editor-tab-activation"][aria-current="page"]')
    .first();
  const activeTabLabel = await activeTab.getAttribute('aria-label');
  if (!activeTabLabel) {
    return;
  }
  const fileName = activeTabLabel.replace(/^\S+\s+/, '');
  const escapedFileName = fileName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const closeButtonName = new RegExp(`^(Close|Cerrar) ${escapedFileName}$`, 'i');
  await page.getByRole('button', { name: closeButtonName }).click();
  await expect(page.getByRole('button', { name: closeButtonName })).toHaveCount(0);
}

export async function createAdditionalJavaScriptTab(page: Page): Promise<void> {
  await createLanguageTab(page, /^JavaScript\b/i, /JS .*\.js/i);
}

export async function createTypeScriptTab(page: Page): Promise<void> {
  await createLanguageTab(page, /^TypeScript\b/i, /TS .*\.ts/i);
}

// The editor requests these last, so going offline before them leaves the cache short.
const EDITOR_LATE_LOADS = [
  /\/editor\.worker-[^/]+\.js$/,
  /\/magicCommentProviders-[^/]+\.js$/,
  /\/codicon-[^/]+\.ttf$/,
];

/**
 * Reload under the service worker and wait until it has cached every asset the
 * app asks for during startup. The first visit loads before the worker takes
 * control, so only this second one fills the cache an offline reload reads.
 * Call the returned wait again before going offline: responses do not wait for
 * their cache write, so what the test loaded since may still be on its way.
 */
export async function reloadIntoOfflineCache(page: Page): Promise<() => Promise<void>> {
  await page.evaluate(() => navigator.serviceWorker.ready.then(() => undefined));
  const requested = new Set<string>();
  let lastRequestAt = Date.now();
  page.on('request', request => {
    if (!/^\/(assets|duckdb-extensions)\//.test(new URL(request.url()).pathname)) return;
    requested.add(request.url());
    lastRequestAt = Date.now();
  });
  await page.reload();
  await expect(page.locator('.monaco-editor').first()).toBeVisible();
  // The browser asks for the icon font only when a widget first shows an icon.
  await page.evaluate(() => document.fonts.load('16px codicon').then(() => undefined));
  const waitUntilCached = () =>
    expect
      .poll(
        async () => {
          const urls = [...requested];
          const notRequested = EDITOR_LATE_LOADS.filter(
            pattern => !urls.some(url => pattern.test(url))
          ).map(String);
          if (notRequested.length > 0) return notRequested;
          if (Date.now() - lastRequestAt < 1_000) return ['assets still being requested'];
          return page.evaluate(async assets => {
            const cached = await Promise.all(
              assets.map(url => caches.match(url, { ignoreVary: true }))
            );
            return assets.filter((_, index) => !cached[index]);
          }, urls);
        },
        { message: 'requested assets missing from the offline cache' }
      )
      .toEqual([]);
  await waitUntilCached();
  return waitUntilCached;
}
