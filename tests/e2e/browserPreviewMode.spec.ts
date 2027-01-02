/**
 * end-to-end smoke for the Browser preview
 * runtime.
 *
 * Locks the user-visible contract:
 *
 *   - From a JS tab, the runtime dropdown's Browser preview option
 *     is enabled.
 *   - Selecting Browser preview opens the dedicated bottom-panel
 *     tab AND surfaces the iframe element.
 *   - Switching back to Worker hides the Browser preview tab.
 *
 * Real execution below also checks the emitted CSP and recovery.
 */

import {
  createJavaScriptTab,
  createTypeScriptTab,
  dismissWhatsNew,
  expect,
  gotoApp,
  seedSession,
  selectRuntimeMode,
  selectWorkflowMode,
  test,
} from './licenseWeb.helpers';

test.describe('Browser preview runtime ', () => {
  test('Browser preview option is enabled in the runtime dropdown', async ({ page }) => {
    await seedSession(page, { language: 'en' });
    await gotoApp(page);
    await dismissWhatsNew(page);
    await createJavaScriptTab(page);

    await page.getByTestId('action-pill-runtime').click();
    const browserPreview = page.getByTestId('action-pill-runtime-option-browser-preview');
    await expect(browserPreview).toBeVisible();
    await expect(browserPreview).not.toBeDisabled();
    await page.keyboard.press('Escape');
  });

  test('switching to Browser preview opens the dedicated bottom-panel tab + iframe', async ({
    page,
  }) => {
    await seedSession(page, { language: 'en' });
    await gotoApp(page);
    await dismissWhatsNew(page);
    await createJavaScriptTab(page);

    await selectRuntimeMode(page, 'browser-preview');

    const tab = page.getByTestId('bottom-panel-browser-preview-tab');
    await expect(tab).toBeVisible();

    // The panel mounts an iframe via the bridge — assert its
    // presence as the structural anchor for the runner.
    const iframe = page.getByTestId('browser-preview-iframe');
    await expect(iframe).toBeVisible();
  });

  test('switching back to Worker hides the Browser preview tab', async ({ page }) => {
    await seedSession(page, { language: 'en' });
    await gotoApp(page);
    await dismissWhatsNew(page);
    await createJavaScriptTab(page);

    // Switch to browser-preview and confirm the tab appears.
    await selectRuntimeMode(page, 'browser-preview');
    await expect(page.getByTestId('bottom-panel-browser-preview-tab')).toBeVisible();

    // Switch back to Worker — the tab vanishes for non-browser-
    // preview tabs.
    await selectRuntimeMode(page, 'worker');
    await expect(page.getByTestId('bottom-panel-browser-preview-tab')).toBeHidden();
  });

  test('a failed refresh in another tab never shows the previous tab document', async ({ page }) => {
    await seedSession(page, {
      language: 'en',
      workflowModeDefaultsByLanguage: { javascript: 'run' },
    });
    await gotoApp(page);
    await dismissWhatsNew(page);
    await createJavaScriptTab(page);
    await selectRuntimeMode(page, 'browser-preview');
    const edit = async (source: string) => {
      await page.locator('.monaco-editor').first().click({ position: { x: 140, y: 42 } });
      await page.keyboard.press(process.platform === 'darwin' ? 'Meta+A' : 'Control+A');
      await page.keyboard.insertText(source);
    };

    await edit('// @preview-refresh off\ndocument.body.textContent = "tab-A-visual-secret";');
    await page.getByTestId('action-pill-run').click();
    const preview = page.frameLocator('[data-testid="browser-preview-iframe"]');
    await expect(preview.getByText('tab-A-visual-secret')).toBeVisible();

    await page.getByTestId('action-pill-lang').click();
    await page.getByRole('menuitemradio', { name: /^JavaScript/ }).click();
    await selectRuntimeMode(page, 'browser-preview');
    await edit('throw new Error("tab-B-failed");');
    await selectWorkflowMode(page, 'scratchpad');
    await expect(page.getByTestId('browser-preview-error-recovery')).toBeVisible();
    await expect(preview.locator('body')).not.toContainText('tab-A-visual-secret');
    await page.screenshot({ path: 'output/playwright/preview-cross-tab-error-en.png' });
  });

  test('TypeScript + multi-line JSX/SVG renders, recovers on invalid live edits, and surfaces classic-script import errors', async ({
    page,
  }) => {
    await seedSession(page, {
      language: 'en',
      workflowModeDefaultsByLanguage: { typescript: 'run' },
    });
    await gotoApp(page);
    await dismissWhatsNew(page);
    await createTypeScriptTab(page);
    await selectRuntimeMode(page, 'browser-preview');

    const run = page.getByTestId('action-pill-run');
    const preview = page.frameLocator('[data-testid="browser-preview-iframe"]');
    const edit = async (source: string) => {
      await page.locator('.monaco-editor').first().click({ position: { x: 140, y: 42 } });
      await page.keyboard.press(process.platform === 'darwin' ? 'Meta+A' : 'Control+A');
      await page.keyboard.insertText(source);
    };

    const tsxDemo = [
      '// @preview-refresh off',
      'type Props = { title: string };',
      'const Badge = ({ title }: Props) => (',
      '  <section className="card">',
      '    <h1>{title}</h1>',
      "    <p>Don't blink</p>",
      '    <svg width="40" height="20" viewBox="0 0 40 20">',
      '      <rect x="0" y="0" width="40" height="20" strokeWidth={2} />',
      '    </svg>',
      '  </section>',
      ');',
      'render(<Badge title="Hello TSX Preview" />);',
    ].join('\n');

    await edit(tsxDemo);
    await run.click();
    await expect(preview.getByText('Hello TSX Preview')).toBeVisible({ timeout: 15_000 });
    await expect(preview.getByText("Don't blink")).toBeVisible();
    await expect(preview.locator('svg rect')).toBeVisible();

    // Live refresh edit & error recovery on invalid TS/JSX keeps last good preview
    await selectWorkflowMode(page, 'scratchpad');
    await edit(
      ['// @preview-refresh 300', 'const title: string = "Live TSX Ok";', 'render(<div><h2>{title}</h2></div>);'].join(
        '\n'
      )
    );
    await expect(preview.getByText('Live TSX Ok')).toBeVisible({ timeout: 15_000 });

    await edit(['// @preview-refresh 300', 'const broken: = <div />;'].join('\n'));
    await expect(page.getByTestId('browser-preview-error-recovery')).toBeVisible({ timeout: 15_000 });
    await expect(preview.getByText('Live TSX Ok')).toBeVisible();

    await edit(
      ['// @preview-refresh 300', 'const recovered: string = "Live TSX Recovered";', 'render(<h2>{recovered}</h2>);'].join(
        '\n'
      )
    );
    await expect(preview.getByText('Live TSX Recovered')).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId('browser-preview-error-recovery')).toBeHidden();

    // Classic-script import/export boundary surfaces an error cleanly
    await selectWorkflowMode(page, 'run');
    await expect(run).toHaveAttribute('data-running', 'false', { timeout: 15_000 });
    await edit(['// @preview-refresh off', 'import React from "react";', 'render(<div>{React}</div>);'].join('\n'));
    await expect(run).toHaveAttribute('data-running', 'false', { timeout: 15_000 });
    await run.click();
    await expect(page.getByTestId('browser-preview-error-recovery')).toBeVisible({ timeout: 15_000 });
  });
});

for (const language of ['en', 'es'] as const) {
  test(`Browser preview executes, reports an error and recovers under the emitted CSP (${language})`, async ({
    page,
  }) => {
    await seedSession(page, { language, workflowModeDefaultsByLanguage: { javascript: 'run' } });
    await page.addInitScript(language => {
      if (window !== window.top) return;
      const settings = JSON.parse(localStorage.getItem('lingua-settings')!);
      settings.state.theme = language === 'en' ? 'light' : 'dark';
      settings.state.editorTheme = language === 'en' ? 'lingua-light' : 'lingua-dark';
      localStorage.setItem('lingua-settings', JSON.stringify(settings));
    }, language);
    await gotoApp(page);
    await dismissWhatsNew(page);
    await createJavaScriptTab(page);
    await selectRuntimeMode(page, 'browser-preview');
    await expect(page.locator('html')).toHaveAttribute('data-theme', language === 'en' ? 'light' : 'dark');
    const run = page.getByTestId('action-pill-run');
    const preview = page.frameLocator('[data-testid="browser-preview-iframe"]');
    const waitForDocument = async (text: string) => {
      // document.open replaces the frame's execution context. Poll the actual
      // rendered body before asking Playwright's cross-frame visibility query.
      await expect
        .poll(async () => {
          const frame = page
            .frames()
            .find(frame => frame.url().includes('/assets/lingua-sandbox-'));
          if (!frame) return '';
          try {
            return await frame.evaluate(() => document.body?.innerText ?? '');
          } catch (error) {
            if (
              error instanceof Error &&
              /Execution context was destroyed|Frame was detached/.test(error.message)
            )
              return '';
            throw error;
          }
        })
        .toContain(text);
      await expect(preview.getByText(text, { exact: true })).toBeVisible();
    };
    const edit = async (source: string, refresh = 'off') => {
      await page
        .locator('.monaco-editor')
        .first()
        .click({ position: { x: 140, y: 42 } });
      await page.keyboard.press(process.platform === 'darwin' ? 'Meta+A' : 'Control+A');
      await page.keyboard.insertText(`// @preview-refresh ${refresh}\n${source}`);
    };
    await edit('document.body.textContent = "sandbox-first-run";');
    await run.click();
    await waitForDocument('sandbox-first-run');
    await expect(run).toBeEnabled();
    await edit(
      'document.body.textContent = "sandbox-error-run"; throw new Error("sandbox-intentional-failure");'
    );
    await run.click();
    await expect(page.getByTestId('browser-preview-status')).toContainText('error');
    await edit('Promise.reject(new Error("sandbox-rejected-promise"));');
    await run.click();
    await expect(page.getByTestId('browser-preview-status')).toContainText('error');
    await expect(page.getByTestId('browser-preview-error-recovery')).toContainText(
      language === 'en' ? 'Preview failed' : 'La vista previa falló'
    );
    await page.screenshot({ path: `output/playwright/preview-error-${language}.png` });
    await page.getByTestId('browser-preview-view-console').click();
    const consoleTab = page.getByTestId('bottom-panel-console-tab');
    await expect(consoleTab).toHaveAttribute('aria-selected', 'true');
    await expect(consoleTab).toBeFocused();
    await expect(page.locator('#guided-tour-console')).toContainText('sandbox-rejected-promise');
    await page.getByTestId('bottom-panel-browser-preview-tab').click();
    await edit('document.body.textContent = "sandbox-recovered";');
    await run.click();
    await waitForDocument('sandbox-recovered');
    await expect(page.getByTestId('browser-preview-error-recovery')).toBeHidden();
    await selectWorkflowMode(page, 'scratchpad');
    // Live refresh is a separate journey: no manual Run click, retain the
    // last accepted document on error, then replace it on successful recovery.
    await edit('document.body.textContent = "sandbox-auto-stable";', '300');
    await waitForDocument('sandbox-auto-stable');
    await edit('throw new Error("sandbox-auto-error");', '300');
    await expect(page.getByTestId('browser-preview-status')).toContainText('error');
    await waitForDocument('sandbox-auto-stable');
    await edit('document.body.textContent = "sandbox-auto-recovered";', '300');
    await waitForDocument('sandbox-auto-recovered');
    await page.screenshot({ path: `output/playwright/sandbox-recovery-${language}.png` });
  });
}
