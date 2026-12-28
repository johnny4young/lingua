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

  for (const [locale, title, consent, start, ready, denyLabel] of [
    [
      'en',
      'Local MCP server',
      /I understand this token/,
      'Start server',
      'Connection ready',
      'Deny',
    ],
    [
      'es',
      'Servidor MCP local',
      /Entiendo que este token/,
      'Iniciar servidor',
      'Conexión lista',
      'Rechazar',
    ],
  ] as const) {
    test(`${locale} consent, active connection, and approval dialogs`, async ({
      page,
    }, testInfo) => {
      await page.setViewportSize({ width: 1440, height: 1000 });
      const errors: string[] = [];
      page.on('console', (message) => message.type() === 'error' && errors.push(message.text()));
      page.on('pageerror', (error) => errors.push(error.message));

      await page.goto(`/?e2e=local-mcp&locale=${locale}`);
      await expect(page.getByText(title, { exact: true }).first()).toBeVisible();
      await expect(page.getByText(consent)).toBeVisible();

      const consentCheckbox = page.getByTestId('local-mcp-consent-readonly');
      const verifyCheckbox = page.getByTestId('local-mcp-optin-verify-capsule');
      const sqlCheckbox = page.getByTestId('local-mcp-optin-run-sql');
      await expect(verifyCheckbox).toBeDisabled();
      await expect(sqlCheckbox).toBeDisabled();

      const consentPath = path.join(screenshotDir, `local-mcp-consent-${locale}.png`);
      await page.screenshot({ path: consentPath, animations: 'disabled' });
      await testInfo.attach(path.basename(consentPath), {
        path: consentPath,
        contentType: 'image/png',
      });

      await consentCheckbox.check();
      await expect(verifyCheckbox).toBeEnabled();
      await expect(sqlCheckbox).toBeEnabled();
      await verifyCheckbox.check();
      await sqlCheckbox.check();

      await page.getByRole('button', { name: start }).click();
      await expect(page.getByText(ready)).toBeVisible();
      await expect(page.getByText('http://127.0.0.1:43127/mcp')).toBeVisible();
      await expect(page.getByTestId('local-mcp-active-capabilities')).toBeVisible();

      const activePath = path.join(screenshotDir, `local-mcp-${locale}.png`);
      await page.screenshot({ path: activePath, animations: 'disabled' });
      await testInfo.attach(path.basename(activePath), {
        path: activePath,
        contentType: 'image/png',
      });

      // Capture in-app approval dialog for lingua_verify_capsule.
      await page.evaluate(() => window.__linguaE2eTriggerLocalMcpApproval?.('capsule'));
      const dialog = page.getByTestId('local-mcp-approval-dialog');
      await expect(dialog).toBeVisible();
      await expect(page.getByTestId('local-mcp-approval-source')).toBeVisible();
      const capsuleApprovalPath = path.join(
        screenshotDir,
        `local-mcp-approval-capsule-${locale}.png`
      );
      await page.screenshot({ path: capsuleApprovalPath, animations: 'disabled' });
      await testInfo.attach(path.basename(capsuleApprovalPath), {
        path: capsuleApprovalPath,
        contentType: 'image/png',
      });
      await page.getByRole('button', { name: denyLabel }).click();
      await expect(dialog).toBeHidden();

      // Capture in-app approval dialog for lingua_run_sql_readonly.
      await page.evaluate(() => window.__linguaE2eTriggerLocalMcpApproval?.('sql'));
      await expect(dialog).toBeVisible();
      await expect(page.getByTestId('local-mcp-approval-sql')).toBeVisible();
      const sqlApprovalPath = path.join(screenshotDir, `local-mcp-approval-sql-${locale}.png`);
      await page.screenshot({ path: sqlApprovalPath, animations: 'disabled' });
      await testInfo.attach(path.basename(sqlApprovalPath), {
        path: sqlApprovalPath,
        contentType: 'image/png',
      });
      await page.getByRole('button', { name: denyLabel }).click();
      await expect(dialog).toBeHidden();

      expect(errors).toEqual([]);
    });
  }
});
