/**
 * A hot JavaScript loop with no call still says where it is while it goes: both
 * the enclosing loop and the hot inner loop name their pass and loop variable
 * (with elapsed duration on the hot loop once past 150 ms), the pass keeps
 * moving, the run meter names the line, and Stop ends the run.
 */

import type { Page } from '@playwright/test';
import { clickRun, dismissWhatsNew, expect, gotoApp, openConsole, seedSession, test } from './licenseWeb.helpers';

const CODE = [
  'let total = 0;',
  'for (let round = 0; round < 1e9; round++) {',
  '  for (let i = 0; i < 2e7; i++) total += i % 7;',
  '}',
  'console.log(total);',
].join('\n');

const COPY = {
  en: { pass: /pass [\d,]+/, line: 'line 3' },
  es: { pass: /vuelta [\d.\s]+/, line: 'línea 3' },
} as const;

const liveAnswer = (page: Page, line: number) => page.locator(`[data-testid="lingua-live-answer"][data-line="${line}"]`);

for (const language of ['en', 'es'] as const) {
  test(`a hot JavaScript loop with no call answers on its header while it goes (${language})`, async ({ page }) => {
    test.setTimeout(120_000);
    const copy = COPY[language];
    await seedSession(page, {
      language,
      restoreSessionMode: 'always',
      workflowModeDefaultsByLanguage: { javascript: 'run' },
      savedTabs: [{ name: 'hot.js', language: 'javascript', content: CODE }],
    });
    await gotoApp(page);
    // Loop protection stops a loop at 10,000 passes unless the user raises the limit in Settings.
    await page.evaluate(() => {
      const settings = JSON.parse(localStorage.getItem('lingua-settings')!);
      settings.state.maxLoopIterations = 1e13;
      localStorage.setItem('lingua-settings', JSON.stringify(settings));
    });
    await page.reload();
    await dismissWhatsNew(page);
    await expect(page.getByRole('button', { name: /hot\.js/ }).first()).toBeVisible({ timeout: 30_000 });
    await openConsole(page);
    await clickRun(page);

    const header = liveAnswer(page, 2);
    await expect(header).toContainText(copy.pass, { timeout: 30_000 });
    await expect(header).toContainText('round =');
    const inner = liveAnswer(page, 3);
    await expect(inner).toContainText(copy.pass);
    await expect(inner).toContainText('i =');
    await expect(page.getByTestId('run-meter-line')).toContainText(copy.line);
    const first = await header.innerText();
    await expect.poll(() => header.innerText(), { timeout: 10_000 }).not.toBe(first);
    const evidence = process.env.LIVE_EVIDENCE_DIR;
    if (evidence && language === 'en') {
      await page.screenshot({ path: `${evidence}/${process.env.LIVE_EVIDENCE_NAME ?? 'after'}-hero.png` });
      for (const width of [768, 375] as const) {
        await page.setViewportSize({ width, height: 800 });
        await page.screenshot({ path: `${evidence}/${process.env.LIVE_EVIDENCE_NAME ?? 'after'}-hero-${width === 768 ? 'mid' : 'min'}.png` });
      }
    }

    const run = page.getByTestId('action-pill-run');
    await run.click();
    await expect(run).toHaveAttribute('data-running', 'false', { timeout: 15_000 });
    await expect(page.locator('[data-result-kind="run-status-pill"][data-run-status="stopped"]')).toBeVisible();
    await expect(page.locator('[data-testid="lingua-live-answer"]')).toHaveCount(0);
  });
}
