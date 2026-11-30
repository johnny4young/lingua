import { expect, test } from './licenseWeb.helpers';

for (const lang of ['en', 'es'] as const) {
  test(`v2.5.0 settings surfaces and universal file drop (${lang})`, async ({ page }) => {
    const errors: string[] = [];
    page.on('console', (msg) => {
      if (msg.type() === 'error') errors.push(msg.text());
    });
    page.on('pageerror', (err) => errors.push(err.message));

    await page.addInitScript((locale) => {
      localStorage.setItem(
        'lingua-settings',
        JSON.stringify({ state: { language: locale, theme: 'dark' }, version: 5 })
      );
      localStorage.setItem('lingua-onboarding-dismissed', 'true');
    }, lang);

    await page.goto('/', { waitUntil: 'networkidle' });

    // Open Settings → Shortcuts & Languages to confirm Quick Launcher & Scratchpad Cache render cleanly
    await page.keyboard.press(process.platform === 'darwin' ? 'Meta+,' : 'Control+,');
    await page.waitForSelector('#settings-rail-shortcuts');
    await page.click('#settings-rail-shortcuts');
    await expect(
      page.getByRole('heading', {
        name: lang === 'es' ? 'Lanzador rápido global' : 'Global Quick Launcher',
      })
    ).toBeVisible();

    await page.click('#settings-rail-languages');
    await expect(
      page.getByRole('heading', {
        name: lang === 'es' ? 'Caché npm de scratchpads' : 'Scratchpad npm cache',
      })
    ).toBeVisible();

    await page.keyboard.press('Escape');

    // Drop a .sql file anywhere on the window → opens SQL workspace with the dropped query
    await page.evaluate(() => {
      const dt = new DataTransfer();
      dt.items.add(new File(['SELECT 42 AS answer;\n'], 'revenue.sql', { type: 'text/plain' }));
      window.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }));
    });
    await expect(page.getByTestId('sql-workspace-panel')).toBeVisible({ timeout: 10_000 });

    // Drop a .har file anywhere on the window → imports into HTTP workspace with Authorization blanked
    await page.evaluate(() => {
      const har = JSON.stringify({
        log: {
          version: '1.2',
          entries: [
            {
              request: {
                method: 'GET',
                url: 'https://api.example.com/v1/health',
                headers: [{ name: 'Authorization', value: 'Bearer secret-should-blank' }],
              },
            },
          ],
        },
      });
      const dt = new DataTransfer();
      dt.items.add(new File([har], 'capture.har', { type: 'application/json' }));
      window.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }));
    });
    await expect(page.getByTestId('http-request-list').first()).toBeVisible({ timeout: 10_000 });
    await expect(page.getByTestId('http-request-list').first()).toContainText('/v1/health');

    expect(errors).toEqual([]);
  });
}
