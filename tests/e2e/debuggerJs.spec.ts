import type { Page } from '@playwright/test';

/**
 * Debugger end-to-end smoke (JS).
 *
 * Drives the user-facing surface that the slice unlocks:
 *
 *   1. Gutter mark renders for a programmatically-set breakpoint.
 *   2. Breakpoint state stays in the bottom-panel Debugger tab,
 *      without stealing the output panel by default.
 *   3. Settings → Editor no longer exposes a Debugger master toggle;
 *      debugging is baseline.
 *   4. Spanish copy renders breakpoint actions in the Debugger panel,
 *      not in Settings.
 *
 * Pausing the JS worker live in Playwright is non-trivial (the
 * worker yields awaits and the test harness has to keep the
 * microtask queue moving); the unit + component tests already
 * cover that path. This spec is the BLOCKING surface gate: it
 * proves the gutter mounts, the bottom-panel Debugger tab mounts, and the Settings
 * row is reachable. Without it, the user-facing slice cannot
 * be considered shipped.
 */

import {
  closeSettings,
  clickRun,
  createJavaScriptTab,
  createTypeScriptTab,
  expect,
  gotoApp,
  newMockedContext,
  openConsole,
  openSettings,
  selectWorkflowMode,
  seedSession,
  test,
  waitForRunCompleted,
} from './licenseWeb.helpers';

test.describe.configure({ mode: 'parallel' });

async function replaceEditorText(page: Page, source: string) {
  await page.locator('.monaco-editor').click({ position: { x: 140, y: 42 } });
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+A' : 'Control+A');
  await page.keyboard.press('Backspace');
  await page.keyboard.insertText(source);
}

async function moveEditorCursorToLine(page: Page, line: number) {
  await page.locator('.monaco-editor').click({ position: { x: 140, y: 42 } });
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+ArrowUp' : 'Control+Home');
  await page.keyboard.press('Home');
  for (let index = 1; index < line; index += 1) {
    await page.keyboard.press('ArrowDown');
  }
}

function inlineValue(page: Page, value: RegExp | string) {
  return page.locator('.lingua-inline-result [data-testid="answer-object-value"]').filter({ hasText: value }).first();
}

/** The run meter carries where the debugger holds the run. */
async function expectPausedAt(page: Page, line: number) {
  await expect(page.getByTestId('run-meter-paused-line')).toHaveAttribute('data-line', String(line));
}

async function expectLocal(page: Page, name: string, value: string) {
  await expect(page.getByTestId('debugger-locals').locator(`[data-local="${name}"]`)).toContainText(value);
}

async function openRunMenu(page: Page) {
  await page.getByTestId('action-pill-run-menu').click();
}

async function clickDebug(page: Page) {
  await selectWorkflowMode(page, 'debug');
}

test.describe('Debugger ', () => {
  test.beforeEach(async ({ page }) => {
    await seedSession(page, { language: 'en' });
    await gotoApp(page);
    await createJavaScriptTab(page);
  });

  test('Settings → Editor keeps Debugger breakpoint controls out of settings', async ({
    page,
  }) => {
    await openSettings(page);
    await page.getByRole('tab', { name: 'Editor' }).click();
    await expect(page.getByRole('switch', { name: /^Debugger$/ })).toHaveCount(0);
    await expect(page.getByTestId('settings-debugger-clear-all')).toHaveCount(0);
    await closeSettings(page);
  });

  test('keyboard breakpoint toggle renders the gutter dot and debugger tab state', async ({
    page,
  }) => {
    await expect(page.locator('.monaco-editor')).toBeVisible();
    // Click the editor body, not Monaco's hidden textarea. The textarea
    // can sit under the line-margin overlay and Playwright correctly
    // refuses that pixel as intercepted.
    await page.locator('.monaco-editor').click({ position: { x: 120, y: 36 } });
    await page.keyboard.press('Control+Shift+B');

    await expect(page.locator('.monaco-editor .lingua-bp-glyph')).toHaveCount(1);
    await expect(page.getByTestId('debugger-drawer')).toHaveCount(0);
    await expect(page.getByTestId('toolbar-breakpoint-pill')).toHaveCount(0);

    await openConsole(page);
    await expect(page.getByTestId('bottom-panel-debugger-tab')).toBeVisible();
    await expect(page.getByTestId('bottom-panel-debugger-count')).toContainText('1');
    await page.getByTestId('bottom-panel-debugger-tab').click();
    await expect(page.getByTestId('debugger-drawer')).toBeVisible();
    await expect(page.getByTestId('debugger-breakpoints').locator('[data-testid^="debugger-breakpoint-line-"]')).toHaveCount(1);

    await openRunMenu(page);
    await expect(page.getByTestId('action-pill-workflow-option-debug')).toBeEnabled();
  });

  test('Run ignores breakpoints while Debug pauses, highlights the line, and steps over', async ({
    page,
  }) => {
    await replaceEditorText(
      page,
      [
        'const value = 21;',
        'const doubled = value * 2;',
        'const label = `value:${doubled}`;',
        'console.log(label);',
      ].join('\n')
    );
    await page.keyboard.press('ArrowUp');
    await page.keyboard.press('Control+Shift+B');

    await expect(page.locator('.monaco-editor .lingua-bp-glyph')).toHaveCount(1);

    await clickRun(page);
    await waitForRunCompleted(page);
    await expect(page.locator('.monaco-editor .lingua-debugger-paused-line')).toHaveCount(0);

    await clickDebug(page);
    await expectPausedAt(page, 3);
    await expect(page.locator('.monaco-editor .lingua-debugger-paused-line')).toHaveCount(1);
    await expectLocal(page, 'value', '21');
    await expectLocal(page, 'doubled', '42');

    await page.getByTestId('debugger-hud-step-over').click();
    await expectPausedAt(page, 4);
    await expectLocal(page, 'label', 'value:42');

    await page.getByTestId('debugger-hud-continue').click();
    await waitForRunCompleted(page);
    await expect(page.locator('.monaco-editor .lingua-debugger-paused-line')).toHaveCount(0);
  });

  test('the step HUD under the paused line steps and resumes', async ({ page }) => {
    await replaceEditorText(page, ['const value = 21;', 'const doubled = value * 2;', 'const label = `value:${doubled}`;', 'console.log(label);'].join('\n'));
    await page.keyboard.press('ArrowUp');
    await page.keyboard.press('Control+Shift+B');
    await clickDebug(page);
    const hud = page.getByTestId('debugger-step-hud');
    await expectPausedAt(page, 3);
    await page.getByRole('tab', { name: /^Console/ }).click();
    await expect(page.getByTestId('console-paused-summary')).toContainText('Paused at line 3');
    await page.getByTestId('console-paused-summary').getByRole('button', { name: 'Open Debugger' }).click();
    const pausedLine = page.locator('.monaco-editor .lingua-debugger-paused-line');
    await expect(pausedLine).toBeVisible();
    await expect(hud).toBeVisible();
    // Monaco replaces an overlay line's nodes when a decoration lands there, and a replaced node has no box.
    await expect(async () => {
      const pausedLineBox = await pausedLine.boundingBox();
      const hudBox = await hud.boundingBox();
      expect(pausedLineBox).not.toBeNull();
      expect(hudBox).not.toBeNull();
      expect(hudBox!.y).toBeGreaterThanOrEqual(pausedLineBox!.y + pausedLineBox!.height - 1);
    }).toPass({ timeout: 15_000 });
    const pill = (line: number) => page.locator(`[data-testid="lingua-inline-result"][data-line="${line}"]`);
    await expect(pill(3)).toBeVisible();
    await expect(pill(3)).toContainText('doubled:42');
    await page.getByTestId('debugger-hud-step-over').click();
    await expectPausedAt(page, 4);
    await expect(pill(4)).toContainText('label:"value:42"');
    await expect(pill(3)).toContainText('label:"value:42"');
    await expect(page.getByTestId('debugger-locals').locator('[data-local="label"][data-change="new"]')).toContainText('value:42');
    await page.getByTestId('debugger-hud-continue').click();
    await waitForRunCompleted(page);
    await expect(hud).toHaveCount(0);
  });

  test('Debug skips a conditional breakpoint when its expression is false', async ({ page }) => {
    await replaceEditorText(
      page,
      ['let count = 1;', 'count += 1;', 'console.log(count);'].join('\n')
    );
    await moveEditorCursorToLine(page, 2);
    await page.keyboard.press('Control+Shift+B');
    await openConsole(page);
    await page.getByTestId('bottom-panel-debugger-tab').click();
    await page.getByTestId('debugger-breakpoint-edit-2').click();
    await page.getByTestId('debugger-breakpoint-mode-2').selectOption('conditional');
    await page.getByTestId('debugger-breakpoint-condition-2').fill('count > 10');

    await clickDebug(page);
    await waitForRunCompleted(page);

    await expect(page.locator('.monaco-editor .lingua-debugger-paused-line')).toHaveCount(0);
    await expect(inlineValue(page, /^2$/)).toBeVisible();
  });

  test('Debug pauses fail-safe when a breakpoint condition is invalid', async ({ page }) => {
    await replaceEditorText(page, ['let count = 1;', 'count += 1;'].join('\n'));
    await moveEditorCursorToLine(page, 2);
    await page.keyboard.press('Control+Shift+B');
    await openConsole(page);
    await page.getByTestId('bottom-panel-debugger-tab').click();
    await page.getByTestId('debugger-breakpoint-edit-2').click();
    await page.getByTestId('debugger-breakpoint-mode-2').selectOption('conditional');
    await page.getByTestId('debugger-breakpoint-condition-2').fill('missing()');

    await clickDebug(page);

    await expectPausedAt(page, 2);
    await expect(page.getByTestId('debugger-condition-error')).toContainText(
      'Function calls are not allowed'
    );
    await page.getByTestId('debugger-hud-continue').click();
    await waitForRunCompleted(page);
  });

  test('Debug streams prior logs while paused and resumes with the remaining output', async ({
    page,
  }) => {
    await replaceEditorText(
      page,
      [
        '// Welcome to Lingua',
        'console.log("Hello, World!");',
        '',
        'i = "1";',
        '',
        'console.log(i + 1);',
      ].join('\n')
    );
    await page.keyboard.press('ArrowUp');
    await page.keyboard.press('ArrowUp');
    await page.keyboard.press('Control+Shift+B');

    await clickDebug(page);
    await expectPausedAt(page, 4);
    await expect(inlineValue(page, /^Hello, World!$/)).toBeVisible();
    await expect(page.getByTestId('debugger-locals')).toContainText(
      'No variables are available before this line.'
    );
    await expect(page.getByText(/time limit of 30 s/i)).toHaveCount(0);

    await page.getByTestId('debugger-hud-step-over').click();
    await expectPausedAt(page, 6);
    await expectLocal(page, 'i', '1');

    await page.getByTestId('debugger-hud-continue').click();
    await waitForRunCompleted(page);
    await expect(inlineValue(page, /^Hello, World!$/)).toBeVisible();
    await expect(inlineValue(page, /^11$/)).toBeVisible();
    await expect(page.getByText(/time limit of 30 s/i)).toHaveCount(0);
  });

  test('Step Into enters a normal function and Step Out is only active inside it', async ({
    page,
  }) => {
    await replaceEditorText(
      page,
      [
        '// Welcome to Lingua',
        'console.log("Hello, World!");',
        '',
        'let i = 1',
        '',
        'console.log( i + 20)',
        '',
        '',
        'console.log(i +5)',
        '',
        'llamar(i);',
        '',
        '',
        'function llamar(i){',
        '  console.log(i + "calling")',
        '}',
      ].join('\n')
    );

    await moveEditorCursorToLine(page, 11);
    await page.keyboard.press('Control+Shift+B');

    await clickDebug(page);
    await expectPausedAt(page, 11);
    await expect(page.getByTestId('debugger-hud-step-out')).toBeDisabled();
    await expect(inlineValue(page, /^Hello, World!$/)).toBeVisible();
    await expect(page.getByTestId('answer-column-header-detail')).toHaveText(/^· values in .+\.js$/);
    await expect(inlineValue(page, /^21$/)).toBeVisible();
    await expect(inlineValue(page, /^6$/)).toBeVisible();

    await page.getByTestId('debugger-hud-step-into').click();
    await expectPausedAt(page, 15);
    await expect(page.getByTestId('debugger-callstack')).toContainText('llamar');
    await expect(page.getByTestId('debugger-hud-step-out')).toBeEnabled();
    await expectLocal(page, 'i', '1');
    await expect(page.getByTestId('answer-column-header-detail')).toHaveText('· values in llamar, depth 1');

    await page.getByTestId('debugger-hud-step-out').click();
    await waitForRunCompleted(page);
    await expect(inlineValue(page, /^1calling$/)).toBeVisible();
  });

  test('the call stack reads the line each recursive frame is running', async ({ page }) => {
    const source = [
      'function quickSort(arr) {',
      '  if (arr.length <= 1) return arr;',
      '  const pivot = arr[Math.floor(arr.length / 2)];',
      '  const left = arr.filter((x) => x < pivot);',
      '  const mid = arr.filter((x) => x === pivot);',
      '  const right = arr.filter((x) => x > pivot);',
      '  return [...quickSort(left), ...mid, ...quickSort(right)];',
      '}',
      '',
      'console.log(quickSort([3, 6, 8, 10, 1, 2, 1]));',
    ].join('\n');
    // Pasted, not typed, so auto-indent and auto-closing leave the block as written.
    await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
    await page.locator('.monaco-editor').click({ position: { x: 140, y: 42 } });
    await page.keyboard.press(process.platform === 'darwin' ? 'Meta+A' : 'Control+A');
    await page.evaluate(text => navigator.clipboard.writeText(text), source);
    await page.keyboard.press(process.platform === 'darwin' ? 'Meta+V' : 'Control+V');
    await moveEditorCursorToLine(page, 4);
    await page.keyboard.press('Control+Shift+B');

    await clickDebug(page);
    await expectPausedAt(page, 4);
    const rows = page.getByTestId('debugger-callstack').getByRole('listitem');
    await expect(rows).toHaveText(['<module>:10', 'quickSort:4']);
    const frameHeader = page.getByTestId('answer-column-header-detail');
    await expect(frameHeader).toHaveText('· values in quickSort, depth 1');

    await page.getByTestId('debugger-hud-continue').click();
    await expect(page.getByTestId('run-meter-visit')).toHaveText('second visit');
    await expect(rows).toHaveText(['<module>:10', 'quickSort:7', 'quickSort:4']);
    await expect(rows.last()).toHaveAttribute('aria-current', 'step');
    await expect(frameHeader).toHaveText('· values in quickSort, depth 2');

    // Each calling frame answers on the line it runs, and the lines this frame ran answer with today's values.
    const frames = page.getByTestId('lingua-inline-result-frame');
    await expect(frames.filter({ hasText: 'waiting on quickSort(left)' })).toContainText('this call');
    await expect(frames.filter({ hasText: 'calling' })).toContainText('quickSort → quickSort');
    await expect(frames.filter({ hasText: 'calling' })).toContainText('depth 2 · not returned');
    await expect(page.locator('.lingua-inline-result-name', { hasText: 'arr:' })).toHaveCount(2);
    await expect(page.getByTestId('bottom-panel-debugger-tab')).toBeVisible();
    await page.getByTestId('bottom-panel-debugger-tab').click();
    await expect(page.getByTestId('debugger-unassigned')).toHaveText([
      'leftconstnot assigned yet — line 4 has not run',
      'midconstline 5rightconstline 6',
    ]);
  });

  test('interleaved async calls each pause under their own caller', async ({ page }) => {
    const source = [
      'const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));',
      'async function job(name, ms) {',
      '  await wait(ms);',
      '  const done = name;',
      '  return done;',
      '}',
      "const results = await Promise.all([['slow', 60], ['fast', 5]].map(([name, ms]) => job(name, ms)));",
      'console.log(results);',
    ].join('\n');
    await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
    await page.locator('.monaco-editor').click({ position: { x: 140, y: 42 } });
    await page.keyboard.press(process.platform === 'darwin' ? 'Meta+A' : 'Control+A');
    await page.evaluate(text => navigator.clipboard.writeText(text), source);
    await page.keyboard.press(process.platform === 'darwin' ? 'Meta+V' : 'Control+V');
    await moveEditorCursorToLine(page, 5);
    await page.keyboard.press('Control+Shift+B');

    await clickDebug(page);
    await expectPausedAt(page, 5);
    const rows = page.getByTestId('debugger-callstack').getByRole('listitem');
    await expect(rows).toHaveText(['<module>:7', 'job:5']);
    await expectLocal(page, 'name', 'fast');

    await page.getByTestId('debugger-hud-continue').click();
    await expectLocal(page, 'name', 'slow');
    await expect(rows).toHaveText(['<module>:7', 'job:5']);
    await page.getByTestId('debugger-hud-continue').click();
    await waitForRunCompleted(page);
  });

  test('Spanish copy keeps breakpoint actions in the Debugger panel', async ({
    browser,
  }) => {
    // Spanish locale needs a fresh context — the `beforeEach` seeds
    // English and reseeding mid-test does not flip the already-loaded
    // i18n bundle. The pattern mirrors `utilitiesApply.spec.ts`'s
    // tuteo check.
    const context = await newMockedContext(browser);
    const esPage = await context.newPage();
    try {
      await seedSession(esPage, { language: 'es' });
      await gotoApp(esPage);
      await createJavaScriptTab(esPage);

      await openSettings(esPage);
      await esPage.getByRole('tab', { name: /Editor/i }).click();
      await expect(esPage.getByRole('switch', { name: /^Depurador$/ })).toHaveCount(0);
      await expect(
        esPage.getByRole('switch', { name: /Pausa desactivada para todos/i })
      ).toHaveCount(0);
      await expect(esPage.getByTestId('settings-debugger-clear-all')).toHaveCount(0);
      await closeSettings(esPage);

      await esPage.locator('.monaco-editor').click({ position: { x: 120, y: 36 } });
      await esPage.keyboard.press('Control+Shift+B');
      await openConsole(esPage);
      await esPage.getByTestId('bottom-panel-debugger-tab').click();

      await expect(esPage.getByTestId('debugger-clear-all-breakpoints')).toHaveAttribute('aria-label', /Limpiar/);
      await expect(esPage.getByText(/Borra/)).toHaveCount(0);
    } finally {
      await context.close();
    }
  });

  test('the console-error gate stays clean while visiting Editor settings', async ({
    page,
  }) => {
    const errors: string[] = [];
    page.on('console', (msg) => {
      if (msg.type() === 'error') errors.push(msg.text());
    });
    page.on('pageerror', (e) => errors.push(e.message));

    await openSettings(page);
    await page.getByRole('tab', { name: 'Editor' }).click();
    await expect(page.getByRole('switch', { name: /^Debugger$/ })).toHaveCount(0);
    await closeSettings(page);

    expect(errors).toEqual([]);
  });
});

test.describe('Debugger TypeScript smoke ', () => {
  test.beforeEach(async ({ page }) => {
    await seedSession(page, { language: 'en', primeProLicense: true });
    await gotoApp(page);
    await createTypeScriptTab(page);
  });

  test('keyboard breakpoint toggle works on a TypeScript tab', async ({ page }) => {
    await expect(page.locator('.monaco-editor')).toBeVisible();
    await page.locator('.monaco-editor').click({ position: { x: 120, y: 36 } });
    await page.keyboard.press('Control+Shift+B');

    await expect(page.locator('.monaco-editor .lingua-bp-glyph')).toHaveCount(1);
    await expect(page.getByTestId('debugger-drawer')).toHaveCount(0);
    await expect(page.getByTestId('toolbar-breakpoint-pill')).toHaveCount(0);

    await openConsole(page);
    await expect(page.getByTestId('bottom-panel-debugger-tab')).toBeVisible();
    await expect(page.getByTestId('bottom-panel-debugger-count')).toContainText('1');

    await openRunMenu(page);
    await expect(page.getByTestId('action-pill-workflow-option-debug')).toBeEnabled();
  });

  test('Debug pauses on the original TypeScript line with typed locals', async ({ page }) => {
    await replaceEditorText(
      page,
      [
        'const value: number = 21;',
        'const doubled: number = value * 2;',
        'console.log(doubled);',
      ].join('\n')
    );
    await page.keyboard.press('Control+Shift+B');

    await expect(page.locator('.monaco-editor .lingua-bp-glyph')).toHaveCount(1);
    await clickDebug(page);

    await expectPausedAt(page, 3);
    await expect(page.locator('.monaco-editor .lingua-debugger-paused-line')).toHaveCount(1);
    await expectLocal(page, 'doubled', '42');

    await page.getByTestId('debugger-hud-continue').click();
    await waitForRunCompleted(page);
  });
});
