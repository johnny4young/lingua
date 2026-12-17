import fs from 'node:fs';
import path from 'node:path';
import { expect, test } from '@playwright/test';

const screenshotDir = path.resolve(process.cwd(), 'output/playwright/local-mcp');

test.describe.configure({ mode: 'serial' });

test.describe('local MCP bilingual evidence', () => {
  test.beforeAll(() => {
    fs.rmSync(screenshotDir, { recursive: true, force: true });
    fs.mkdirSync(screenshotDir, { recursive: true });
  });

  for (const [locale, title, consent, workbench, start, ready, sharing] of [
    ['en', 'Local MCP server', /I understand this token/, /share my open tabs/, 'Start server', 'Connection ready', /plus your open tabs/],
    ['es', 'Servidor MCP local', /Entiendo que este token/, /mis pestañas abiertas/, 'Iniciar servidor', 'Conexión lista', /más tus pestañas abiertas/],
  ] as const) {
    test(`${locale} consent and active connection`, async ({ page }, testInfo) => {
      await page.setViewportSize({ width: 1440, height: 1000 });
      const errors: string[] = [];
      page.on('console', message => message.type() === 'error' && errors.push(message.text()));
      page.on('pageerror', error => errors.push(error.message));

      await page.goto(`/?e2e=local-mcp&locale=${locale}`);
      await expect(page.getByText(title, { exact: true }).first()).toBeVisible();
      await expect(page.getByText(consent)).toBeVisible();
      const consentPath = path.join(screenshotDir, `local-mcp-consent-${locale}.png`);
      await page.screenshot({ path: consentPath, animations: 'disabled' });
      await testInfo.attach(path.basename(consentPath), {
        path: consentPath,
        contentType: 'image/png',
      });

      await page.getByRole('checkbox', { name: consent }).check();
      await page.getByRole('checkbox', { name: workbench }).check();
      await page.getByRole('button', { name: start }).click();
      await expect(page.getByText(ready)).toBeVisible();
      await expect(page.getByText(sharing)).toBeVisible();
      await expect(page.getByText('http://127.0.0.1:43127/mcp')).toBeVisible();
      // The connection actions must stay inside the card in a narrow window.
      await page.setViewportSize({ width: 1024, height: 900 });
      const overflow = await page.getByTestId('local-mcp-section').evaluate(section =>
        [...section.querySelectorAll('button')].some(
          button => button.getBoundingClientRect().right > section.getBoundingClientRect().right + 1
        )
      );
      expect(overflow).toBe(false);
      await page.screenshot({ path: path.join(screenshotDir, `local-mcp-${locale}-1024.png`), animations: 'disabled' });
      await page.setViewportSize({ width: 1440, height: 1000 });
      const activePath = path.join(screenshotDir, `local-mcp-${locale}.png`);
      await page.screenshot({ path: activePath, animations: 'disabled' });
      await testInfo.attach(path.basename(activePath), {
        path: activePath,
        contentType: 'image/png',
      });
      expect(errors).toEqual([]);
    });
  }
});
