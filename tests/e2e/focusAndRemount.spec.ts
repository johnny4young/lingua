/**
 * Width changes keep focus and mounted state: the dock's ⋯ menu hands focus to
 * the hide button when the dock widens, the SQL editor and grid survive 640 px,
 * and Cmd/Ctrl+\ leaves a hidden dock alone.
 */

import { mkdirSync } from 'node:fs';
import type { Page } from '@playwright/test';
import { createJavaScriptTab, expect, gotoApp, openConsole, seedSession, test, waitForInitialAutoRunCompleted } from './licenseWeb.helpers';

test.describe.configure({ mode: 'parallel' });

const CAPTURE_DIR = process.env.LINGUA_E2E_CAPTURE_DIR;

async function capture(page: Page, name: string): Promise<void> {
  if (!CAPTURE_DIR) return;
  mkdirSync(CAPTURE_DIR, { recursive: true });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.screenshot({ path: `${CAPTURE_DIR}/${name}.png` });
}

function collectConsoleErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text());
  });
  page.on('pageerror', (error) => errors.push(String(error)));
  return errors;
}

const SETUP = 'CREATE TABLE orders AS SELECT i AS id, i * 1.5 AS total FROM range(1, 51) t(i);';
const QUERY = 'SELECT id, total FROM orders ORDER BY total DESC;';

async function runSqlQuery(page: Page): Promise<void> {
  await page.keyboard.press('ControlOrMeta+Alt+S');
  await page.getByTestId('sql-workspace-empty-create').click();
  const editor = page.getByTestId('sql-query-editor-monaco').locator('.monaco-editor');
  for (const source of [SETUP, QUERY]) {
    await editor.click({ position: { x: 60, y: 20 } });
    await page.keyboard.press('ControlOrMeta+A');
    await page.keyboard.press('Backspace');
    await page.keyboard.insertText(source);
    await page.keyboard.press('ControlOrMeta+Enter');
    await expect(page.getByTestId('sql-status-pill')).toBeVisible({ timeout: 60_000 });
  }
  await expect(page.locator('[role="grid"]')).toBeVisible();
}

/** Tags the editor and the grid so a later check can tell whether they were rebuilt. */
function markSqlPanes(page: Page) {
  return page.evaluate(() => {
    const editor = document.querySelector('[data-testid="sql-query-editor-monaco"] .monaco-editor');
    const grid = document.querySelector('[role="grid"]');
    if (!editor || !grid) throw new Error('SQL editor or grid is missing');
    editor.setAttribute('data-e2e-mark', 'editor');
    grid.setAttribute('data-e2e-mark', 'grid');
  });
}

/** The Explorer's share of the SQL tab, which a width change must not move. */
function explorerShare(page: Page) {
  return page.evaluate(() => {
    const explorer = document.querySelector('[data-testid="sql-explorer"]')?.getBoundingClientRect().width ?? 0;
    const body = document.querySelector('[data-testid="sql-workspace-body"]')?.getBoundingClientRect().width ?? 1;
    return Math.round((explorer / body) * 100);
  });
}

function sqlPanesKept(page: Page) {
  return page.evaluate(() => ({
    editor: document.querySelector('[data-testid="sql-query-editor-monaco"] .monaco-editor')?.getAttribute('data-e2e-mark') ?? null,
    grid: document.querySelector('[role="grid"]')?.getAttribute('data-e2e-mark') ?? null,
  }));
}

for (const language of ['en', 'es'] as const) {
  test(`hands focus to the hide button when the dock widens with its menu open (${language})`, async ({ page }) => {
    const errors = collectConsoleErrors(page);
    await page.setViewportSize({ width: 375, height: 812 });
    await seedSession(page, { language });
    await gotoApp(page);
    await createJavaScriptTab(page);
    await openConsole(page);
    await waitForInitialAutoRunCompleted(page);

    await page.getByTestId('dock-more').click();
    await expect(page.getByTestId('dock-more-menu')).toBeVisible();
    await capture(page, `after-dock-min-menu${language === 'es' ? '-es' : ''}`);
    await page.setViewportSize({ width: 1024, height: 812 });
    await expect(page.getByTestId('dock-more')).toHaveCount(0);
    await expect(page.getByTestId('bottom-panel-hide')).toBeFocused();
    await capture(page, `after-dock-mid${language === 'es' ? '-es' : ''}`);
    expect(errors).toEqual([]);
  });
}

test('keeps the SQL editor and grid across 640 px and leaves a hidden dock to Cmd/Ctrl+\\', async ({ page }) => {
  const errors = collectConsoleErrors(page);
  await page.setViewportSize({ width: 1280, height: 860 });
  await seedSession(page, { language: 'en', primeProLicense: true });
  await gotoApp(page);
  await createJavaScriptTab(page);
  await openConsole(page);
  await expect(page.getByTestId('results-dock')).toHaveAttribute('data-expanded', 'true');

  await runSqlQuery(page);
  await expect(page.getByTestId('sql-explorer')).toBeVisible();
  await markSqlPanes(page);
  const share = await explorerShare(page);
  await capture(page, 'after-sql');

  // Without a project the SQL tab has no dock, so the toggle has nothing to act on.
  await expect(page.getByTestId('results-dock')).toHaveCount(0);
  await page.keyboard.press('ControlOrMeta+Backslash');
  await page.keyboard.press('ControlOrMeta+Backslash');
  await page.keyboard.press('ControlOrMeta+Backslash');

  await page.setViewportSize({ width: 600, height: 860 });
  await expect(page.getByTestId('sql-explorer-rail')).toBeVisible();
  expect(await sqlPanesKept(page)).toEqual({ editor: 'editor', grid: 'grid' });
  await capture(page, 'after-sql-min');

  await page.setViewportSize({ width: 1024, height: 860 });
  await expect(page.getByTestId('sql-explorer')).toBeVisible();
  expect(await sqlPanesKept(page)).toEqual({ editor: 'editor', grid: 'grid' });
  // The Explorer comes back at its saved split, not at the minimum it had on the narrow width.
  await expect.poll(() => explorerShare(page)).toBe(share);
  await capture(page, 'after-sql-mid');

  // Folding the Explorer keeps them too.
  await page.getByTestId('sql-query-editor-monaco').locator('.monaco-editor').click({ position: { x: 60, y: 20 } });
  await page.keyboard.press('ControlOrMeta+B');
  await expect(page.getByTestId('sql-explorer')).toHaveCount(0);
  expect(await sqlPanesKept(page)).toEqual({ editor: 'editor', grid: 'grid' });
  await page.keyboard.press('ControlOrMeta+B');
  await expect(page.getByTestId('sql-explorer')).toBeVisible();

  // Back on the code tab the dock is as it was left.
  await page.getByTestId('editor-tab-activation').and(page.getByRole('button', { name: /JS .*\.js/i })).first().click();
  await expect(page.getByTestId('results-dock')).toHaveAttribute('data-expanded', 'true');
  expect(errors).toEqual([]);
});
