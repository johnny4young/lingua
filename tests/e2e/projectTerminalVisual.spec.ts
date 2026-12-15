import fs from 'node:fs';
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';

declare global {
  interface Window {
    __linguaE2e?: {
      readProjectTerminalText?: () => string;
    };
  }
}

async function expectTerminalBufferContains(page: Page, expected: string): Promise<void> {
  await expect
    .poll(() => page.evaluate(() => window.__linguaE2e?.readProjectTerminalText?.() ?? ''))
    .toContain(expected);
}

const screenshotDir = path.resolve(process.cwd(), 'output/playwright/project-terminal');

test.describe.configure({ mode: 'serial' });

test.describe('project terminal bilingual evidence', () => {
  test.beforeAll(() => {
    fs.rmSync(screenshotDir, { recursive: true, force: true });
    fs.mkdirSync(screenshotDir, { recursive: true });
  });

  for (const [locale, title, startLabel, activeLabel] of [
    ['en', 'Terminal for polyglot-checkout', 'Start terminal', 'zsh · active'],
    ['es', 'Terminal para polyglot-checkout', 'Inicia la terminal', 'zsh · activa'],
  ] as const) {
    test(`${locale} trust boundary and active shell`, async ({ page }, testInfo) => {
      await page.setViewportSize({ width: 1440, height: 1000 });
      const consoleErrors: string[] = [];
      page.on('console', message => {
        if (message.type() === 'error') consoleErrors.push(message.text());
      });
      page.on('pageerror', error => consoleErrors.push(error.message));

      await page.goto(`/?e2e=project-terminal&locale=${locale}`);
      await expect(page.getByRole('heading', { name: title, level: 1 })).toBeVisible();
      await expect(page.getByText(/not a sandbox|no es una caja de arena/i)).toBeVisible();

      const trustPath = path.join(screenshotDir, `project-terminal-trust-${locale}.png`);
      await page.screenshot({ path: trustPath, fullPage: false, animations: 'disabled' });
      await testInfo.attach(`project-terminal-trust-${locale}.png`, {
        path: trustPath,
        contentType: 'image/png',
      });

      await page.getByRole('button', { name: startLabel }).click();
      await expect(page.getByText(activeLabel, { exact: true })).toBeVisible();
      await expect(page.locator('.xterm-screen')).toBeVisible();
      await expect(page.getByTestId('project-terminal-xterm')).toHaveAttribute(
        'data-renderer',
        /^(?:webgl|dom)$/
      );
      await expectTerminalBufferContains(page, 'Project terminal ready');
      await expect(page.getByRole('button', { name: locale === 'es' ? 'Detener' : 'Stop' })).toBeVisible();
      await page.waitForTimeout(250);
      expect(
        await page.evaluate(() => ({
          scrollX: window.scrollX,
          scrollY: window.scrollY,
          innerWidth: window.innerWidth,
          scrollWidth: document.documentElement.scrollWidth,
        }))
      ).toEqual({ scrollX: 0, scrollY: 0, innerWidth: 1440, scrollWidth: 1440 });

      const activePath = path.join(screenshotDir, `project-terminal-${locale}.png`);
      await page.screenshot({ path: activePath, fullPage: false, animations: 'disabled' });
      await testInfo.attach(`project-terminal-${locale}.png`, {
        path: activePath,
        contentType: 'image/png',
      });
      expect(consoleErrors).toEqual([]);
    });
  }

  test('keeps the live xterm instance mounted across Console tab switches', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1440, height: 1000 });
    const consoleErrors: string[] = [];
    page.on('console', message => {
      if (message.type() === 'error') consoleErrors.push(message.text());
    });
    page.on('pageerror', error => consoleErrors.push(error.message));

    await page.goto('/?e2e=project-terminal&locale=en');
    await page.getByRole('button', { name: 'Start terminal' }).click();
    await expect(page.getByText('zsh · active', { exact: true })).toBeVisible();
    await expect(page.locator('.xterm-screen')).toBeVisible();
    await expectTerminalBufferContains(page, 'Project terminal ready');

    // Stamp the mounted xterm host node so any unmount/remount clears the marker.
    await page.getByTestId('project-terminal-xterm').evaluate(node => {
      (node as HTMLElement).dataset.liveInstance = 'preserved';
    });

    // Switch to Console and back to Terminal: same xterm node and rendered output remain intact.
    await page.getByTestId('bottom-panel-console-tab').click();
    await expect(page.getByTestId('project-terminal-xterm')).toBeHidden();
    await page.getByTestId('bottom-panel-project-terminal-tab').click();
    await expect(page.getByTestId('project-terminal-xterm')).toBeVisible();
    await expect(page.getByTestId('project-terminal-xterm')).toHaveAttribute(
      'data-live-instance',
      'preserved'
    );
    await expectTerminalBufferContains(page, 'Project terminal ready');
    expect(consoleErrors).toEqual([]);
  });

  for (const [locale, startLabel, expectedCount, noMatchesLabel] of [
    ['en', 'Start terminal', '1 / 2', 'No matches'],
    ['es', 'Inicia la terminal', '1 / 2', 'Sin resultados'],
  ] as const) {
    test(`${locale} scrollback search finds matches, navigates, and closes on Escape`, async ({
      page,
    }, testInfo) => {
      await page.setViewportSize({ width: 1440, height: 1000 });
      const consoleErrors: string[] = [];
      page.on('console', message => {
        if (message.type() === 'error') consoleErrors.push(message.text());
      });
      page.on('pageerror', error => consoleErrors.push(error.message));

      await page.goto(`/?e2e=project-terminal&locale=${locale}`);
      await page.getByRole('button', { name: startLabel }).click();
      await expectTerminalBufferContains(page, 'Project terminal ready');

      await page.getByTestId('project-terminal-search-trigger').click();
      const input = page.getByTestId('project-terminal-search-input');
      await expect(input).toBeFocused();
      await input.fill('passed');
      await expect(page.getByTestId('project-terminal-search-count')).toHaveText(expectedCount);

      const searchPath = path.join(screenshotDir, `project-terminal-search-${locale}.png`);
      await page.screenshot({ path: searchPath, fullPage: false, animations: 'disabled' });
      await testInfo.attach(`project-terminal-search-${locale}.png`, {
        path: searchPath,
        contentType: 'image/png',
      });

      await page.getByTestId('project-terminal-search-next').click();
      await expect(page.getByTestId('project-terminal-search-count')).toHaveText('2 / 2');

      await input.fill('definitely-not-in-transcript');
      await expect(page.getByTestId('project-terminal-search-count')).toHaveText(noMatchesLabel);

      await input.press('Escape');
      await expect(page.getByTestId('project-terminal-search-bar')).toHaveCount(0);
      expect(consoleErrors).toEqual([]);
    });
  }

  for (const [locale, startLabel, expectedCount] of [
    ['en', 'Start terminal', '1 / 2'],
    ['es', 'Inicia la terminal', '1 / 2'],
  ] as const) {
    test(`${locale} paper light theme syncs terminal palette and search highlights`, async ({
      page,
    }, testInfo) => {
      await page.setViewportSize({ width: 1440, height: 1000 });
      const consoleErrors: string[] = [];
      page.on('console', message => {
        if (message.type() === 'error') consoleErrors.push(message.text());
      });
      page.on('pageerror', error => consoleErrors.push(error.message));

      await page.goto(`/?e2e=project-terminal&locale=${locale}&theme=paper&fontSize=16`);
      await page.getByRole('button', { name: startLabel }).click();
      await expectTerminalBufferContains(page, 'Project terminal ready');

      const panel = page.getByTestId('project-terminal-panel');
      await expect(panel).toHaveAttribute('data-terminal-theme', 'paper');
      await expect(panel).toHaveCSS('background-color', 'rgb(255, 255, 255)');

      await page.getByTestId('project-terminal-search-trigger').click();
      await page.getByTestId('project-terminal-search-input').fill('passed');
      await expect(page.getByTestId('project-terminal-search-count')).toHaveText(expectedCount);
      await page.waitForTimeout(150);

      const paperPath = path.join(screenshotDir, `project-terminal-theme-paper-${locale}.png`);
      await page.screenshot({ path: paperPath, fullPage: false, animations: 'disabled' });
      await testInfo.attach(`project-terminal-theme-paper-${locale}.png`, {
        path: paperPath,
        contentType: 'image/png',
      });
      expect(consoleErrors).toEqual([]);
    });
  }
});
