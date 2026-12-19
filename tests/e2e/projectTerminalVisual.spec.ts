import fs from 'node:fs';
import path from 'node:path';
import AxeBuilder from '@axe-core/playwright';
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

  for (const [locale, startLabel] of [
    ['en', 'Start terminal'],
    ['es', 'Inicia la terminal'],
  ] as const) {
    test(`${locale} multi-session tabs run up to 4 concurrent shells without remounting`, async ({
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
      await expect(page.getByTestId('project-terminal-tab-1')).toHaveAttribute('aria-selected', 'true');

      // Stamp tab 1 host node to prove switching tabs never unmounts xterm.
      await page.getByTestId('project-terminal-xterm').evaluate(node => {
        (node as HTMLElement).dataset.liveTabOne = 'preserved';
      });

      // Open tab 2 (Vite dev server) and verify active count badge + isolated output.
      await page.getByTestId('project-terminal-new-tab').click();
      await expect(page.getByTestId('project-terminal-tab-2')).toHaveAttribute('aria-selected', 'true');
      await expectTerminalBufferContains(page, 'VITE v8.2.4');
      await expect(page.getByTestId('bottom-panel-project-terminal-count')).toHaveText('2');

      // Open tabs 3 and 4 to verify the 4-session cap disables the + button.
      await page.getByTestId('project-terminal-new-tab').click();
      await expect(page.getByTestId('project-terminal-tab-3')).toHaveAttribute('aria-selected', 'true');
      await page.getByTestId('project-terminal-new-tab').click();
      await expect(page.getByTestId('project-terminal-tab-4')).toHaveAttribute('aria-selected', 'true');
      await expect(page.getByTestId('project-terminal-new-tab')).toBeDisabled();
      await expect(page.getByTestId('bottom-panel-project-terminal-count')).toHaveText('4');

      // Switch to tab 2 for visual evidence of multi-session strip + live dev server output.
      await page.getByTestId('project-terminal-tab-2').click();
      await expectTerminalBufferContains(page, 'VITE v8.2.4');
      await page.waitForTimeout(150);

      const tabsPath = path.join(screenshotDir, `project-terminal-tabs-${locale}.png`);
      await page.screenshot({ path: tabsPath, fullPage: false, animations: 'disabled' });
      await testInfo.attach(`project-terminal-tabs-${locale}.png`, {
        path: tabsPath,
        contentType: 'image/png',
      });

      // Verify zero WCAG 2.1 AA / ARIA violations on the multi-session terminal panel.
      const axe = await new AxeBuilder({ page })
        .include('[data-testid="project-terminal-panel"]')
        .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
        .analyze();
      expect(axe.violations).toEqual([]);

      // Switch back to tab 1: original DOM node and transcript survived intact.
      await page.getByTestId('project-terminal-tab-1').click();
      await expect(page.getByTestId('project-terminal-xterm')).toHaveAttribute(
        'data-live-tab-one',
        'preserved'
      );
      await expectTerminalBufferContains(page, 'Project terminal ready');

      // Closing tab 4 re-enables + and drops the badge count to 3.
      await page.getByTestId('project-terminal-tab-4').click();
      await page.getByTestId('project-terminal-close-tab').click();
      await expect(page.getByTestId('project-terminal-tab-4')).toHaveCount(0);
      await expect(page.getByTestId('project-terminal-new-tab')).toBeEnabled();
      await expect(page.getByTestId('bottom-panel-project-terminal-count')).toHaveText('3');
      expect(consoleErrors).toEqual([]);
    });
  }
});
