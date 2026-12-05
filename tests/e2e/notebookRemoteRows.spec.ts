/**
 * A notebook SQL cell that reads a connection through remote() shows the rows
 * for the session, but neither localStorage nor a reload brings them back.
 */

import type { Locator, Page } from '@playwright/test';
import { expect, gotoApp, seedSession, test, waitForSeededWorkspaceSettled } from './licenseWeb.helpers';
import { isKnownBenignConsoleError } from './consoleErrorFilter';

const ROW = 'row-from-the-server';

async function openNeonConnection(page: Page): Promise<void> {
  await page.context().route(/neon\.tech\/sql$/, async (route) => {
    const body = JSON.parse(route.request().postData() ?? '{}') as { queries?: unknown[] };
    const row = { fields: [{ name: 'v', dataTypeID: 25 }], rows: [[ROW]], command: 'SELECT', rowCount: 1 };
    await route.fulfill({
      contentType: 'application/json',
      headers: { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*' },
      // A read-only batch answers with its last result.
      body: JSON.stringify(body.queries ? { results: body.queries.map(() => row) } : row),
    });
  });
  await page.keyboard.press('ControlOrMeta+Alt+S');
  await page.getByTestId('sql-query-list-create').click();
  await page.getByTestId('sql-connection-pill').click();
  await page.getByTestId('sql-connection-new').click();
  await page.getByTestId('sql-connection-url').fill('postgres://app:pw@ep-quiet.us-east-1.aws.neon.tech/orders');
  await page.getByTestId('sql-connection-save').click();
  await expect(page.getByTestId('sql-connection-pill')).toContainText('orders');
}

async function editCell(page: Page, row: Locator, code: string): Promise<void> {
  const staticView = row.getByTestId('notebook-code-cell-static');
  if ((await staticView.count()) > 0) await staticView.click();
  const editor = row.locator('.monaco-editor').first();
  await expect(editor).toBeVisible();
  await editor.click();
  await page.keyboard.press('ControlOrMeta+A');
  await page.keyboard.insertText(code);
}

const stored = (page: Page) => page.evaluate(() => JSON.stringify({ ...localStorage }));

for (const language of ['en', 'es'] as const) {
  test(`keeps rows read through remote() out of the saved notebook (${language})`, async ({ page }) => {
    const errors: string[] = [];
    page.on('console', (message) => {
      if (message.type() === 'error' && !isKnownBenignConsoleError(message.text())) errors.push(message.text());
    });
    page.on('pageerror', (error) => {
      if (!isKnownBenignConsoleError(error.message)) errors.push(error.message);
    });
    await seedSession(page, { language, primeProLicense: true });
    await gotoApp(page);
    await waitForSeededWorkspaceSettled(page);
    await openNeonConnection(page);

    await page.keyboard.press('ControlOrMeta+Alt+N');
    await expect(page.getByTestId('notebook-view')).toBeVisible();
    const cell = page.getByTestId('notebook-code-cell-row').first();
    await cell.getByTestId('notebook-code-cell-language').click();
    await cell.getByTestId('notebook-language-option-sql').click();
    await editCell(page, cell, "SELECT v FROM remote('orders', 'SELECT v FROM items')");
    await cell.getByTestId('notebook-code-cell-run').click();
    await expect(cell.getByTestId('notebook-code-cell-status')).toHaveAttribute('data-status', 'ok', { timeout: 60_000 });
    await expect(cell).toContainText(ROW);

    await expect.poll(async () => JSON.parse(await stored(page))['lingua-notebook-state'] ?? '').toContain('remote(');
    expect(await stored(page)).not.toContain(ROW);

    await page.reload();
    await page.getByTestId('status-notice-banner').getByRole('button', { name: language === 'en' ? 'Restore' : 'Restaurar' }).click();
    await expect(page.getByTestId('notebook-view')).toBeVisible();
    await expect(page.getByTestId('notebook-code-cell-row').first()).toContainText('remote(');
    await expect(page.getByTestId('notebook-view')).not.toContainText(ROW);
    expect(errors).toEqual([]);
  });
}
