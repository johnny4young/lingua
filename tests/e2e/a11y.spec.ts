/**
 * Accessibility QA hardening.
 *
 * Three acceptance gates, all enforced via Playwright + axe-core:
 *
 *   1. Automated axe scans against every rendered overlay surface
 *      (Settings tabs, Command Palette, Quick Open, Snippets,
 *      Developer Utilities, Recipes, Notebook, Run Capsules,
 *      What's New, plus the baseline editor shell). HIGH/CRITICAL
 *      violations fail the test; MODERATE/MINOR
 *      surface for follow-up without blocking.
 *
 *   2. Keyboard-only flows for opening, navigating, and dismissing
 *      each major overlay. No mouse interaction at any step.
 *
 *   3. Focus restoration: dismissing an overlay returns focus to the
 *      element that opened it.
 *
 * Default scan tags are WCAG 2.1 AA. The dark-mode-comment color-
 * contrast rule is silenced via `auditA11y`'s default-disabled-rules
 * list and tracked in docs/A11Y.md.
 */

import { mkdirSync } from 'node:fs';
import {
  clickRun,
  closeDeveloperUtilities,
  closeSettings,
  closeSnippets,
  createJavaScriptTab,
  dismissWhatsNew,
  expect,
  expectTier,
  gotoApp,
  openCommandPalette,
  openConsole,
  openDeveloperUtilities,
  openPaletteAction,
  openQuickOpen,
  openSettings,
  openSettingsTab,
  openSnippets,
  paletteInput,
  seedSession,
  selectWorkflowMode,
  test,
  waitForRunCompleted,
  waitForSeededWorkspaceSettled,
} from './licenseWeb.helpers';
import { auditA11y } from './a11y.helpers';

const evidenceDir = 'output/review/internal';

function captureEnabled(): boolean {
  return process.env.LINGUA_CAPTURE_REVIEW_SCREENSHOT === '1';
}

test.describe.configure({ mode: 'parallel' });

// -----------------------------------------------------------------------
// 1. Automated axe scans
// -----------------------------------------------------------------------

test.describe('Automated axe scans', () => {
  test.beforeEach(async ({ page }) => {
    await seedSession(page, {
      language: 'en',
      primeProLicense: true,
      showStatusBar: true,
    });
    await gotoApp(page);
    await expectTier(page, 'PRO');
    await dismissWhatsNew(page);
  });

  test('baseline editor shell passes WCAG 2.1 AA', async ({ page }) => {
    await auditA11y(page);
  });

  test('StatusBar preserves buttons and exposes linked status regions', async ({ page }) => {
    const statusBar = page.getByTestId('status-bar');
    await expect(statusBar).toBeVisible();

    for (const id of ['lint', 'cursor', 'encoding', 'run']) {
      const button = page.getByTestId(`status-bar-${id}`);
      const status = page.getByTestId(`status-bar-${id}-status`);
      await expect(button).toHaveAttribute('aria-labelledby', `status-bar-${id}-status`);
      await expect(status).toHaveAttribute('role', 'status');
    }

    await auditA11y(page);
  });

  test('Settings — General tab', async ({ page }) => {
    await openSettings(page);
    await expect(page.getByRole('dialog', { name: /^workspace settings$/i })).toBeVisible();
    await openSettingsTab(page, 'general');
    await auditA11y(page);
  });

  test('Settings — Appearance tab', async ({ page }) => {
    await openSettings(page);
    await openSettingsTab(page, 'appearance');
    await auditA11y(page);
  });

  test('Settings — Editor tab', async ({ page }) => {
    await openSettings(page);
    await openSettingsTab(page, 'editor');
    await auditA11y(page);
  });

  test('Settings — Languages tab', async ({ page }) => {
    await openSettings(page);
    await openSettingsTab(page, 'languages');
    await auditA11y(page);
  });

  test('Settings — Environment tab', async ({ page }) => {
    await openSettings(page);
    await openSettingsTab(page, 'environment');
    await auditA11y(page);
  });

  test('Settings — Privacy tab', async ({ page }) => {
    await openSettings(page);
    await openSettingsTab(page, 'privacy');
    await auditA11y(page);
  });

  test('Settings — Account tab', async ({ page }) => {
    await openSettings(page);
    await openSettingsTab(page, 'account');
    await auditA11y(page);
  });

  test('Settings — Integrations, Shortcuts, Plugins, and Recovery tabs', async ({ page }) => {
    await openSettings(page);
    for (const tab of ['integrations', 'shortcuts', 'plugins', 'recovery'] as const) {
      await openSettingsTab(page, tab);
      await auditA11y(page);
    }
  });

  test('Start page passes WCAG 2.1 AA', async ({ page }) => {
    await waitForSeededWorkspaceSettled(page);
    while ((await page.locator('[data-tab-close="true"]').count()) > 0) {
      await page.locator('[data-tab-id]').first().hover();
      await page.locator('[data-tab-close="true"]').first().click();
    }
    await expect(page.getByTestId('start-prompt')).toBeVisible();
    await auditA11y(page);
  });

  test('SQL workspace and connection picker pass WCAG 2.1 AA', async ({ page }) => {
    await page.getByTestId('action-pill-lang').click();
    await page.getByTestId('action-pill-open-sql').click();
    await expect(page.getByTestId('sql-connection-pill')).toBeVisible({ timeout: 20_000 });
    await auditA11y(page);
    await page.getByTestId('sql-connection-pill').click();
    await expect(page.getByTestId('sql-connection-picker')).toBeVisible();
    await auditA11y(page);
  });

  test('HTTP workspace passes WCAG 2.1 AA', async ({ page }) => {
    await page.getByTestId('action-pill-lang').click();
    await page.getByTestId('action-pill-open-http').click();
    await expect(page.getByTestId('http-workspace-panel')).toBeVisible({ timeout: 20_000 });
    await auditA11y(page);
  });

  test('Debugger workflow and Timeline dock pass WCAG 2.1 AA', async ({ page }) => {
    await createJavaScriptTab(page);
    await page.locator('.monaco-editor').first().click({ position: { x: 140, y: 42 } });
    await page.keyboard.press(process.platform === 'darwin' ? 'Meta+A' : 'Control+A');
    await page.keyboard.insertText('const total = 42;\nconsole.log(total);');
    await page.keyboard.press('Control+Shift+B');
    await openConsole(page);
    await page.getByTestId('bottom-panel-debugger-tab').click();
    await selectWorkflowMode(page, 'debug');
    await expect(page.getByTestId('run-meter-paused-line')).toBeVisible({ timeout: 20_000 });
    await auditA11y(page);
  });

  test('Command Palette', async ({ page }) => {
    await openCommandPalette(page);
    await expect(page.getByRole('dialog', { name: /command palette/i })).toBeVisible();
    await auditA11y(page);
  });

  test('Quick Open', async ({ page }) => {
    await openQuickOpen(page);
    await expect(page.getByRole('dialog', { name: /quick open/i })).toBeVisible();
    await auditA11y(page);
  });

  test('Snippets', async ({ page }) => {
    await openSnippets(page);
    await expect(page.getByRole('dialog', { name: /snippets/i })).toBeVisible();
    await auditA11y(page);
  });

  test('Developer Utilities', async ({ page }) => {
    await openDeveloperUtilities(page);
    await expect(page.getByTestId('developer-utilities-workspace')).toBeVisible();
    // The workspace deliberately has no visible title (the shared chips row
    // carries the header content); the heading exists only for
    // assistive tech, so assert presence, not visibility.
    await expect(
      page.getByRole('heading', { name: /built-in utilities/i })
    ).toBeAttached();
    await auditA11y(page);
  });

  test('Notebook workspace', async ({ page }) => {
    await page.keyboard.press('ControlOrMeta+Alt+N');
    await expect(page.getByTestId('notebook-view')).toBeVisible();
    await auditA11y(page);

    if (captureEnabled()) {
      mkdirSync(evidenceDir, { recursive: true });
      await page.screenshot({
        path: `${evidenceDir}/g7-web-en-notebook-a11y.png`,
      });
    }
  });

  test('Recipes overlay', async ({ page }) => {
    await page.keyboard.press('ControlOrMeta+Alt+L');
    await expect(page.getByTestId('recipes-overlay')).toBeVisible();
    await auditA11y(page);
  });

  test('Run Capsules browser', async ({ page }) => {
    // Only manual runs keep a capsule; the seeded tab starts in Scratchpad.
    await selectWorkflowMode(page, 'run');
    // A Scratchpad run still in flight turns the button into Stop.
    await expect(page.getByTestId('action-pill-run')).toHaveAttribute('data-running', 'false', { timeout: 30_000 });
    await clickRun(page);
    await waitForRunCompleted(page);
    // The pill appears once the run, and its capsule, is in the history.
    await expect(page.locator('button[data-testid="run-meter-bar"]').last()).toBeVisible({ timeout: 30_000 });
    await page.keyboard.press('ControlOrMeta+Alt+C');
    await expect(page.getByRole('dialog', { name: /run capsules/i })).toBeVisible();
    await expect(page.getByRole('option').first()).toBeVisible();
    await auditA11y(page);
    await page.getByTestId('capsule-list-share').click();
    await expect(page.getByRole('menu')).toBeVisible();
    await auditA11y(page);
  });

  test('Run Capsule import', async ({ page }) => {
    await page.keyboard.press('ControlOrMeta+Shift+Y');
    await expect(page.getByRole('dialog', { name: /import a capsule/i })).toBeVisible();
    await auditA11y(page);
  });

  test('Keyboard Shortcuts overlay', async ({ page }) => {
    await openPaletteAction(page, 'keyboard shortcuts', /Keyboard Shortcuts/i);
    await expect(page.getByRole('heading', { name: /All built-in shortcuts/i })).toBeVisible();
    await expect(page.getByRole('dialog', { name: /all built-in shortcuts/i })).toBeVisible();
    await auditA11y(page);
  });

  test("What's New overlay", async ({ page }) => {
    await openPaletteAction(page, "what's new", /What's New/i);
    await expect(
      page.getByRole('heading', { name: "What's New", exact: true })
    ).toBeVisible();
    await expect(page.getByRole('dialog', { name: /what's new/i })).toBeVisible();
    await auditA11y(page);
  });
});

// -----------------------------------------------------------------------
// 2. Locale parity — re-scan core surfaces in Spanish
// -----------------------------------------------------------------------

test.describe('Automated axe scans (es-MX neutral)', () => {
  test.beforeEach(async ({ page }) => {
    await seedSession(page, { language: 'es', primeProLicense: true });
    await gotoApp(page);
    await dismissWhatsNew(page);
  });

  test('Settings — General tab in Spanish', async ({ page }) => {
    await openSettings(page);
    await openSettingsTab(page, 'general');
    await auditA11y(page);
  });

  test('Command Palette in Spanish', async ({ page }) => {
    await openCommandPalette(page);
    await auditA11y(page);
  });

  test('Start page in Spanish', async ({ page }) => {
    await waitForSeededWorkspaceSettled(page);
    while ((await page.locator('[data-tab-close="true"]').count()) > 0) {
      await page.locator('[data-tab-id]').first().hover();
      await page.locator('[data-tab-close="true"]').first().click();
    }
    await expect(page.getByTestId('start-prompt')).toBeVisible();
    await auditA11y(page);
  });
});

// -----------------------------------------------------------------------
// 3. Compact viewport — focus order at the 800x600 breakpoint
// -----------------------------------------------------------------------

test.describe('Compact viewport', () => {
  test.beforeEach(async ({ page }) => {
    await seedSession(page, { language: 'en', primeProLicense: true });
    await gotoApp(page);
    await dismissWhatsNew(page);
    await page.setViewportSize({ width: 800, height: 600 });
  });

  test('baseline editor shell at 800x600 passes WCAG 2.1 AA', async ({ page }) => {
    await auditA11y(page);
  });

  test('Settings overlay at 800x600 passes WCAG 2.1 AA', async ({ page }) => {
    await openSettings(page);
    await auditA11y(page);
  });
});

// -----------------------------------------------------------------------
// 4. Keyboard-only flows
// -----------------------------------------------------------------------

test.describe('Keyboard-only flows', () => {
  test.beforeEach(async ({ page }) => {
    await seedSession(page, { language: 'en', primeProLicense: true });
    await gotoApp(page);
    await dismissWhatsNew(page);
  });

  test('Command Palette opens via Cmd+Shift+P, navigates by keyboard, dismisses with Escape', async ({
    page,
  }) => {
    await page.keyboard.press('ControlOrMeta+Shift+KeyP');
    await expect(paletteInput(page)).toBeVisible();
    await expect(paletteInput(page)).toBeFocused();

    await paletteInput(page).fill('snippets');
    await expect(
      page
        .locator('[data-result-index]')
        .filter({ hasText: /Open Snippets/i })
        .first()
    ).toBeVisible();

    await page.keyboard.press('Escape');
    await expect(paletteInput(page)).toBeHidden();
  });

  test('Quick Open opens via Cmd+P and dismisses with Escape', async ({ page }) => {
    await page.keyboard.press('ControlOrMeta+KeyP');
    const goToFileInput = page.getByPlaceholder(/go to file/i);
    await expect(goToFileInput).toBeVisible();
    await expect(goToFileInput).toBeFocused();

    await page.keyboard.press('Escape');
    await expect(goToFileInput).toBeHidden();
  });

  test('Settings opens via Cmd+, and dismisses with Escape', async ({ page }) => {
    await page.keyboard.press('ControlOrMeta+Comma');
    await expect(page.getByRole('heading', { name: /^workspace settings$/i })).toBeVisible();

    await page.keyboard.press('Escape');
    await expect(page.getByRole('heading', { name: /^workspace settings$/i })).toBeHidden();
  });

  test('Settings tabs are reachable by Tab/arrow navigation', async ({ page }) => {
    await openSettings(page);
    const generalTab = page.getByTestId('settings-tab-general');
    const appearanceTab = page.getByTestId('settings-tab-appearance');

    await generalTab.focus();
    await expect(generalTab).toBeFocused();
    await page.keyboard.press('ArrowRight');
    await expect(appearanceTab).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(appearanceTab).toHaveAttribute('aria-selected', 'true');
  });

  test('Command bar dropdown menus support Arrow/End/Escape and restore trigger focus', async ({ page }) => {
    await waitForSeededWorkspaceSettled(page);
    for (const triggerId of ['action-pill-lang', 'action-pill-runtime', 'action-pill-run-menu'] as const) {
      const trigger = page.getByTestId(triggerId);
      await trigger.focus();
      await trigger.press('Enter');
      const menu = page.getByRole('menu');
      await expect(menu).toBeVisible();
      // Single-choice menus open on the current choice; others on the first enabled item.
      const checked = menu.locator('[role="menuitemradio"][aria-checked="true"]');
      const initial =
        (await checked.count()) > 0 ? checked.first() : menu.locator('[role^="menuitem"]:not(:disabled)').first();
      await expect(initial).toBeFocused();
      await page.keyboard.press('ArrowDown');
      await page.keyboard.press('Escape');
      await expect(menu).toBeHidden();
      await expect(trigger).toBeFocused();
    }
  });
});

// -----------------------------------------------------------------------
// 5. Focus restoration
// -----------------------------------------------------------------------

test.describe('Focus restoration', () => {
  test.beforeEach(async ({ page }) => {
    await seedSession(page, { language: 'en', primeProLicense: true });
    await gotoApp(page);
    await dismissWhatsNew(page);
  });

  test('Settings restores focus to its toolbar trigger when dismissed', async ({ page }) => {
    const trigger = page.getByTestId('action-pill-settings');
    await trigger.focus();
    await expect(trigger).toBeFocused();
    await trigger.press('Enter');
    await expect(page.getByRole('heading', { name: /^workspace settings$/i })).toBeVisible();

    await closeSettings(page);
    await expect(trigger).toBeFocused();
  });

  test('Command Palette restores focus to its toolbar trigger after autofocus input closes', async ({
    page,
  }) => {
    const trigger = page.getByRole('button', { name: /command palette/i });
    await trigger.focus();
    await expect(trigger).toBeFocused();
    await trigger.press('Enter');
    await expect(paletteInput(page)).toBeFocused();

    await page.keyboard.press('Escape');
    await expect(paletteInput(page)).toBeHidden();
    await expect(trigger).toBeFocused();
  });

  test('Quick Open restores focus to its toolbar trigger after autofocus input closes', async ({
    page,
  }) => {
    const trigger = page.getByTestId('action-pill-quick-open');
    await trigger.focus();
    await expect(trigger).toBeFocused();
    await trigger.press('Enter');
    const goToFileInput = page.getByPlaceholder(/go to file/i);
    await expect(goToFileInput).toBeFocused();

    await page.keyboard.press('Escape');
    await expect(goToFileInput).toBeHidden();
    await expect(trigger).toBeFocused();
  });

  test('Snippets restores focus to its toolbar trigger when dismissed', async ({ page }) => {
    const trigger = page.getByTestId('action-pill-snippets');
    await trigger.focus();
    await trigger.press('Enter');
    await expect(page.getByRole('button', { name: /save active tab/i })).toBeVisible();

    await closeSnippets(page);
    await expect(trigger).toBeFocused();
  });

  test('Developer Utilities opens as a workspace tab and can be closed from the tab strip', async ({
    page,
  }) => {
    const trigger = page.getByRole('button', { name: /developer utilities/i });
    await trigger.focus();
    await trigger.press('Enter');
    await expect(page.getByTestId('developer-utilities-workspace')).toBeVisible();

    await closeDeveloperUtilities(page);
    await expect(trigger).toBeVisible();
  });
});
