/**
 * Mod+Alt+N opens a new notebook tab + notebook UI
 * responds to the toolbar. Cross-locale (EN + ES tuteo) regression.
 *
 * Real cross-cell variable sharing through the actual
 * JS worker round-trip (no mocked runner). This is the coverage gap
 * that hid the pre-existing bug where the worker serialized the cell's
 * return value to a truncatable display string and the renderer never
 * read the structured `sessionDelta`; the structured-result channel
 * fix is what makes the assertion below pass.
 */

import type { Locator, Page } from '@playwright/test';
import { expect, gotoApp, seedSession, test } from './licenseWeb.helpers';

test.describe.configure({ mode: 'parallel' });

/**
 * Monaco cells: a code cell is a static colorized view until
 * edited, and the editing surface is a real Monaco editor (no
 * `notebook-code-cell-source` textarea). This clicks the cell to mount its
 * Monaco editor, selects all, and inserts the code via `insertText` —
 * which dispatches an input event, bypassing Monaco's auto-close /
 * auto-indent keydown handlers so brackets and newlines land verbatim.
 */
async function editCell(page: Page, row: Locator, code: string): Promise<void> {
  const staticView = row.getByTestId('notebook-code-cell-static');
  if ((await staticView.count()) > 0) {
    await staticView.click();
  }
  const editor = row.locator('.monaco-editor').first();
  await expect(editor).toBeVisible();
  await editor.click();
  await page.keyboard.press('ControlOrMeta+A');
  await page.keyboard.insertText(code);
}

test.describe('Notebook foundation — Mod+Alt+N binding', () => {
  test('opens a fresh notebook tab with seeded cells (EN)', async ({ page }) => {
    await seedSession(page, { language: 'en', primeProLicense: true });
    await gotoApp(page);

    await page.keyboard.press('ControlOrMeta+Alt+N');

    const notebook = page.getByTestId('notebook-view');
    await expect(notebook).toBeVisible();
    // The blank notebook starts with one markdown + one code cell.
    await expect(page.getByTestId('notebook-markdown-cell-row')).toHaveCount(1);
    await expect(page.getByTestId('notebook-code-cell-row')).toHaveCount(1);
    // Cells are added from the foot of the list.
    await expect(page.getByTestId('notebook-cells-append-code')).toBeVisible();
    await expect(page.getByTestId('notebook-cells-append-markdown')).toBeVisible();
  });

  test('localizes the toolbar in Spanish (tuteo)', async ({ page }) => {
    await seedSession(page, { language: 'es', primeProLicense: true });
    await gotoApp(page);

    await page.keyboard.press('ControlOrMeta+Alt+N');

    await expect(page.getByTestId('notebook-view')).toBeVisible();
    await expect(page.getByTestId('notebook-cells-append-code')).toHaveAccessibleName('Agregar código');
    await expect(page.getByTestId('notebook-cells-append-markdown')).toHaveAccessibleName('Agregar markdown');
    await expect(page.getByTestId('notebook-toolbar-run-all')).toContainText('Ejecutar todo');
    await expect(page.getByTestId('notebook-toolbar-restart')).toContainText('Reiniciar el kernel');
    await expect(page.getByTestId('notebook-toolbar-clear-outputs')).toContainText('Limpiar las salidas');
  });

  test('Add code button appends a JS code cell', async ({ page }) => {
    await seedSession(page, { language: 'en', primeProLicense: true });
    await gotoApp(page);

    await page.keyboard.press('ControlOrMeta+Alt+N');
    await expect(page.getByTestId('notebook-view')).toBeVisible();

    await page.getByTestId('notebook-cells-append-code').click();
    await expect(page.getByTestId('notebook-code-cell-row')).toHaveCount(2);
  });
});

test.describe('Notebook — cross-cell variable sharing ', () => {
  test('a later cell reads a destructured binding declared by an earlier cell', async ({
    page,
  }) => {
    await seedSession(page, { language: 'en', primeProLicense: true });
    await gotoApp(page);

    await page.keyboard.press('ControlOrMeta+Alt+N');
    await expect(page.getByTestId('notebook-view')).toBeVisible();

    // Cell 1 — a destructuring declaration, reassigned before the cell ends.
    const firstRow = page.getByTestId('notebook-code-cell-row').first();
    await editCell(page, firstRow, 'let { shared } = { shared: 40 };\nshared += 2;');
    await firstRow.getByTestId('notebook-code-cell-run').click();
    await expect(firstRow.getByTestId('notebook-code-cell-status')).toContainText(
      'Ok'
    );
    // The variable-flow chip proves the binding was captured into the
    // session sandbox — empty before the structured-result fix.
    await expect(
      firstRow.getByTestId('notebook-code-cell-produces')
    ).toContainText('shared');

    // Cell 2 — read the cross-cell binding through the real worker.
    await page.getByTestId('notebook-cells-append-code').click();
    await expect(page.getByTestId('notebook-code-cell-row')).toHaveCount(2);
    const secondRow = page.getByTestId('notebook-code-cell-row').nth(1);
    await editCell(page, secondRow, "console.log('shared is', shared * 2);");
    await secondRow.getByTestId('notebook-code-cell-run').click();
    await expect(
      secondRow.getByTestId('notebook-code-cell-status')
    ).toContainText('Ok');
    // 42 crossed from cell 1; 42 * 2 = 84 proves the value (not just the
    // name) round-tripped losslessly.
    await expect(
      secondRow.getByTestId('notebook-cell-answers')
    ).toContainText('shared is 84');
  });

  test('a serializable binding still crosses when a function is declared beside it', async ({
    page,
  }) => {
    await seedSession(page, { language: 'en', primeProLicense: true });
    await gotoApp(page);

    await page.keyboard.press('ControlOrMeta+Alt+N');
    await expect(page.getByTestId('notebook-view')).toBeVisible();

    // Cell 1 declares serializable data AND a non-cloneable function.
    // A bare `structuredClone` of the result would throw on the function and
    // drop the WHOLE delta; the worker copy keeps `data`, drops `helper`.
    const firstRow = page.getByTestId('notebook-code-cell-row').first();
    await editCell(
      page,
      firstRow,
      'const data = [4, 5, 6];\nfunction helper(n) { return n; }'
    );
    await firstRow.getByTestId('notebook-code-cell-run').click();
    await expect(firstRow.getByTestId('notebook-code-cell-status')).toContainText(
      'Ok'
    );
    await expect(
      firstRow.getByTestId('notebook-code-cell-produces')
    ).toContainText('data');

    await page.getByTestId('notebook-cells-append-code').click();
    await expect(page.getByTestId('notebook-code-cell-row')).toHaveCount(2);
    const secondRow = page.getByTestId('notebook-code-cell-row').nth(1);
    await editCell(page, secondRow, "console.log('first is', data[0]);");
    await secondRow.getByTestId('notebook-code-cell-run').click();
    await expect(
      secondRow.getByTestId('notebook-code-cell-status')
    ).toContainText('Ok');
    // `data` survived the cascade even though `helper` (a function) sat in
    // the same delta — proving the snapshot is not all-or-nothing.
    await expect(
      secondRow.getByTestId('notebook-cell-answers')
    ).toContainText('first is 4');
  });
});

test.describe('Notebook — console output', () => {
  test('shows errors, BigInt, NaN and the other console methods in a cell', async ({ page }) => {
    await seedSession(page, { language: 'en', primeProLicense: true });
    await gotoApp(page);

    await page.keyboard.press('ControlOrMeta+Alt+N');
    await expect(page.getByTestId('notebook-view')).toBeVisible();

    const row = page.getByTestId('notebook-code-cell-row').first();
    await editCell(
      page,
      row,
      [
        "console.log('total', 10n, NaN);",
        "console.log(new Error('nope'));",
        "console.info('from info');",
        "console.warn('from warn');",
        'console.table([{ id: 1 }, { id: 2 }]);',
      ].join('\n')
    );
    await row.getByTestId('notebook-code-cell-run').click();
    await expect(row.getByTestId('notebook-code-cell-status')).toContainText('Ok');
    const answers = row.getByTestId('notebook-cell-answers');
    for (const text of ['total 10n NaN', 'Error: nope', 'from info', 'from warn', '[{"id":1},{"id":2}]']) {
      await expect(answers).toContainText(text);
    }
  });
});

test.describe('Notebook — TypeScript cells ', () => {
  test('a TypeScript cell type-strips, runs, and shares a binding with a JS cell', async ({
    page,
  }) => {
    await seedSession(page, { language: 'en', primeProLicense: true });
    await gotoApp(page);

    await page.keyboard.press('ControlOrMeta+Alt+N');
    await expect(page.getByTestId('notebook-view')).toBeVisible();

    // Switch the seeded cell to TypeScript via the header selector, then
    // run a typed declaration — it type-strips through `ts.transpileModule`
    // and executes on the JS worker.
    const firstRow = page.getByTestId('notebook-code-cell-row').first();
    await firstRow.getByTestId('notebook-code-cell-language').click();
    await firstRow.getByTestId('notebook-language-option-typescript').click();
    await editCell(
      page,
      firstRow,
      'const doubled: number = 21 * 2;\nconsole.log(doubled);'
    );
    await firstRow.getByTestId('notebook-code-cell-run').click();
    await expect(
      firstRow.getByTestId('notebook-code-cell-status')
    ).toContainText('Ok');
    await expect(
      firstRow.getByTestId('notebook-cell-answers')
    ).toContainText('42');
    await expect(
      firstRow.getByTestId('notebook-code-cell-produces')
    ).toContainText('doubled');

    // A JS cell reads the binding the TS cell declared — cross-cell sharing
    // is language-agnostic (the sandbox round-trips plain JSON values).
    await page.getByTestId('notebook-cells-append-code').click();
    await expect(page.getByTestId('notebook-code-cell-row')).toHaveCount(2);
    const secondRow = page.getByTestId('notebook-code-cell-row').nth(1);
    await editCell(page, secondRow, "console.log('doubled is', doubled + 1);");
    await secondRow.getByTestId('notebook-code-cell-run').click();
    await expect(
      secondRow.getByTestId('notebook-code-cell-status')
    ).toContainText('Ok');
    await expect(
      secondRow.getByTestId('notebook-cell-answers')
    ).toContainText('doubled is 43');
  });

  test('a TypeScript syntax error surfaces a precise compiler message', async ({
    page,
  }) => {
    await seedSession(page, { language: 'en', primeProLicense: true });
    await gotoApp(page);

    await page.keyboard.press('ControlOrMeta+Alt+N');
    await expect(page.getByTestId('notebook-view')).toBeVisible();

    const firstRow = page.getByTestId('notebook-code-cell-row').first();
    await firstRow.getByTestId('notebook-code-cell-language').click();
    await firstRow.getByTestId('notebook-language-option-typescript').click();
    await editCell(page, firstRow, 'const broken: number = ;');
    await firstRow.getByTestId('notebook-code-cell-run').click();
    await expect(
      firstRow.getByTestId('notebook-code-cell-status')
    ).toContainText('Error');
    await expect(
      firstRow.getByTestId('notebook-cell-answers')
    ).toContainText('TypeScript:');
  });
});

test.describe('Notebook — Python cells ', () => {
  test('a Python cell runs through Pyodide and shows its stdout', async ({
    page,
  }) => {
    // Pyodide boots on the first Python run; give the whole flow room.
    test.setTimeout(120_000);
    await seedSession(page, { language: 'en', primeProLicense: true });
    await gotoApp(page);

    await page.keyboard.press('ControlOrMeta+Alt+N');
    await expect(page.getByTestId('notebook-view')).toBeVisible();

    const firstRow = page.getByTestId('notebook-code-cell-row').first();
    await firstRow.getByTestId('notebook-code-cell-language').click();
    await firstRow.getByTestId('notebook-language-option-python').click();
    await editCell(page, firstRow, 'print("hello from python")');
    await firstRow.getByTestId('notebook-code-cell-run').click();

    // First run boots Pyodide — allow generous headroom over the default
    // 10s expect timeout.
    await expect(
      firstRow.getByTestId('notebook-code-cell-status')
    ).toContainText('Ok', { timeout: 90_000 });
    // The printed line answers beside its line; the output stays one click away.
    await expect(
      firstRow.locator('[data-testid="notebook-cell-answer"][data-line="1"]')
    ).toContainText('hello from python', { timeout: 90_000 });
    await firstRow.getByTestId('notebook-code-cell-output-toggle').click();
    await expect(
      firstRow.getByTestId('notebook-code-cell-outputs')
    ).toContainText('hello from python');
  });
});

test.describe('Notebook — export ', () => {
  test('the export menu downloads a Jupyter .ipynb file', async ({ page }) => {
    await seedSession(page, { language: 'en', primeProLicense: true });
    await gotoApp(page);

    await page.keyboard.press('ControlOrMeta+Alt+N');
    await expect(page.getByTestId('notebook-view')).toBeVisible();

    // The seeded notebook has a code cell, so export is enabled.
    await page.getByTestId('notebook-toolbar-export').click();
    await expect(page.getByTestId('notebook-export-menu')).toBeVisible();
    await expect(page.getByTestId('notebook-export-script')).toBeVisible();

    const downloadPromise = page.waitForEvent('download');
    await page.getByTestId('notebook-export-ipynb').click();
    const download = await downloadPromise;
    expect(download.suggestedFilename()).toMatch(/\.ipynb$/);
  });
});

test.describe('Notebook — Monaco cells + mount-virtualization ', () => {
  test('mounts at most one Monaco editor across a multi-cell notebook', async ({
    page,
  }) => {
    await seedSession(page, { language: 'en', primeProLicense: true });
    await gotoApp(page);

    await page.keyboard.press('ControlOrMeta+Alt+N');
    await expect(page.getByTestId('notebook-view')).toBeVisible();

    // Two code cells, neither edited yet — every cell is a static colorized
    // view, so NO Monaco editor is mounted.
    await page.getByTestId('notebook-cells-append-code').click();
    await expect(page.getByTestId('notebook-code-cell-row')).toHaveCount(2);
    await expect(page.locator('.monaco-editor')).toHaveCount(0);

    // Editing the first cell mounts exactly one Monaco editor.
    await page.getByTestId('notebook-code-cell-static').first().click();
    await expect(page.locator('.monaco-editor')).toHaveCount(1);

    // Editing the second cell still leaves exactly one — the first cell's
    // editor disposes on blur (the mount-virtualization promise: a 200-cell
    // notebook never accumulates editors).
    await page.getByTestId('notebook-code-cell-static').first().click();
    await expect(page.locator('.monaco-editor')).toHaveCount(1);
  });

  test('a Monaco cell runs the code typed into it', async ({ page }) => {
    await seedSession(page, { language: 'en', primeProLicense: true });
    await gotoApp(page);

    await page.keyboard.press('ControlOrMeta+Alt+N');
    await expect(page.getByTestId('notebook-view')).toBeVisible();

    const firstRow = page.getByTestId('notebook-code-cell-row').first();
    await editCell(page, firstRow, "console.log('from monaco');");
    await firstRow.getByTestId('notebook-code-cell-run').click();
    await expect(
      firstRow.getByTestId('notebook-code-cell-status')
    ).toContainText('Ok');
    await expect(
      firstRow.getByTestId('notebook-cell-answers')
    ).toContainText('from monaco');
  });
});

test.describe('Notebook — row virtualization ', () => {
  test('a large notebook mounts only a viewport-sized slice of rows', async ({
    page,
  }) => {
    await seedSession(page, { language: 'en', primeProLicense: true });
    await gotoApp(page);

    await page.keyboard.press('ControlOrMeta+Alt+N');
    await expect(page.getByTestId('notebook-view')).toBeVisible();

    // Grow the notebook well past a viewport's worth of cells via the
    // add-code button at the foot of the list (the seam other notebook e2e tests already
    // drive). The seeded notebook starts with 1 markdown + 1 code cell.
    const TARGET_CODE_CELLS = 60;
    const addCode = page.getByTestId('notebook-cells-append-code');
    for (let i = 1; i < TARGET_CODE_CELLS; i += 1) {
      await addCode.click();
    }

    // Scroll back to the top so the window sits at the start of the list,
    // away from the just-appended cells at the bottom.
    await page
      .getByTestId('notebook-cells')
      .evaluate((el) => {
        el.scrollTop = 0;
      });

    // The store holds 60 code cells, but the windower only mounts the rows
    // whose band intersects the viewport (plus overscan) — far fewer than
    // the total. We poll because the window recomputes on the next frame
    // after the scroll.
    await expect
      .poll(
        async () =>
          page.getByTestId('notebook-code-cell-row').count(),
        { timeout: 5_000 }
      )
      .toBeLessThan(TARGET_CODE_CELLS);

    const renderedRows = await page
      .getByTestId('notebook-code-cell-row')
      .count();
    // Sanity floor: at least some rows are mounted (the window is not empty).
    expect(renderedRows).toBeGreaterThan(0);
    // Upper bound: a viewport + 800px overscan over ~120px estimated rows
    // is comfortably under half the list; lock a generous ceiling so the
    // assertion is robust to viewport height without being a no-op.
    expect(renderedRows).toBeLessThan(40);

    // The mount invariant still holds: at most one Monaco editor is mounted
    // across the whole (now windowed) notebook.
    await expect(page.locator('.monaco-editor')).toHaveCount(0);
    await page.getByTestId('notebook-code-cell-static').first().click();
    await expect(page.locator('.monaco-editor')).toHaveCount(1);
  });
});
