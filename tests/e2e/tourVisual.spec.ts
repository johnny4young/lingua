import fs from 'node:fs';
import path from 'node:path';
import type { Page } from '@playwright/test';
import {
  expect,
  gotoApp,
  openCommandPalette,
  openConsole,
  openSettings,
  openSettingsTab,
  paletteInput,
  seedSession,
  clickRun,
  createJavaScriptTab,
  waitForRunCompleted,
  test,
} from './licenseWeb.helpers';

// Source evidence for website/public/screenshots/tour (see tour-showcase.json).
const screenshotDir = path.resolve(process.cwd(), 'output/playwright/tour');
const ORDER_CITIES: Array<[string, number]> = [
  ['Medellín', 24],
  ['Bogotá', 20],
  ['Cali', 14],
  ['Barranquilla', 11],
  ['Cartagena', 9],
  ['Bucaramanga', 7],
  ['Pereira', 6],
  ['Manizales', 5],
];
const ORDERS_CSV = [
  'order_id,city,total,status,created_at',
  ...ORDER_CITIES.flatMap(([city, count], cityIndex) =>
    Array.from({ length: count }, (_, index) => {
      const id = 1000 + cityIndex * 40 + index;
      const total = (35 + ((id * 53) % 190) + (id % 4) * 0.25).toFixed(2);
      const status = id % 11 === 0 ? 'refunded' : 'paid';
      const day = String(1 + (id % 28)).padStart(2, '0');
      return `${id},${city},${total},${status},2026-10-${day}`;
    })
  ),
  '',
].join('\n');
const PYTHON_SOURCE = [
  'from statistics import mean, quantiles',
  '',
  'api = [38, 41, 35, 44, 39, 52, 37]',
  'worker = [12, 14, 11, 13, 19, 12, 11]',
  'db = [92, 88, 97, 131, 90, 86, 94]',
  'latencies = {"api": api, "worker": worker, "db": db}',
  '',
  'averages = {n: round(mean(s), 1) for n, s in latencies.items()}',
  'p95 = {n: round(quantiles(s, n=20)[-1], 1) for n, s in latencies.items()}',
  'report = [{"svc": n, "p95": v, "ok": v < 120} for n, v in p95.items()]',
  '',
  'slowest = max(averages, key=averages.get)',
  'budget = round(120 - p95[slowest], 1)',
  '',
  // Single-line statements only: Monaco re-indents inserted blocks.
  'for n in latencies: print(f"{n:<7} avg {averages[n]:5.1f} ms")',
  'print(f"slowest path: {slowest}")',
].join('\n');

test.describe.configure({ mode: 'serial' });
test.use({ timezoneId: 'UTC' });

const EXPLAIN_ENDPOINT = 'https://licenses.linguacode.dev/ai-explain-tour';
const EXPLAIN_FAILING = ['const user = { id: 7, profile: null };', "const greeting = 'Hello, ' + user.profile.name;", 'console.log(greeting);'].join('\n');
const EXPLAIN_ANSWER = [
  'The profile is null, so reading .name throws a TypeError on line 2.',
  '',
  '```javascript',
  'const user = { id: 7, profile: null };',
  "const greeting = 'Hello, ' + (user.profile?.name ?? 'Guest');",
  'console.log(greeting);',
  '```',
].join('\n');

async function prepare(page: Page, language: 'en' | 'es'): Promise<void> {
  await page.setViewportSize({ width: 1440, height: 900 });
  await seedSession(page, { language });
  await page.addInitScript(() => {
    (window as { __linguaE2eFixedDurationMs?: number }).__linguaE2eFixedDurationMs = 12;
    // Seeded UUIDs keep generated tab names identical across captures.
    let seed = 0x9e3779b9;
    const nextByte = () => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t ^= t + Math.imul(t ^ (t >>> 7), 61 | t);
      return ((t ^ (t >>> 14)) >>> 0) & 0xff;
    };
    crypto.randomUUID = () => {
      const bytes = Array.from({ length: 16 }, nextByte);
      bytes[6] = (bytes[6]! & 0x0f) | 0x40;
      bytes[8] = (bytes[8]! & 0x3f) | 0x80;
      const hex = bytes.map(byte => byte.toString(16).padStart(2, '0')).join('');
      return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}` as `${string}-${string}-${string}-${string}-${string}`;
    };
  });
  await page.clock.setFixedTime(new Date('2026-10-02T12:00:00Z'));
  await page.context().route('https://api.example.dev/**', route =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      headers: { 'access-control-allow-origin': '*' },
      body: JSON.stringify({
        items: [
          { id: 101, name: 'runtime', status: 'healthy', p95Ms: 118, region: 'us-east-1' },
          { id: 102, name: 'worker', status: 'healthy', p95Ms: 64, region: 'us-east-1' },
          { id: 104, name: 'billing', status: 'degraded', p95Ms: 231, region: 'eu-west-1' },
          { id: 107, name: 'search', status: 'healthy', p95Ms: 87, region: 'eu-west-1' },
        ],
        page: 1,
        total: 4,
        next: null,
      }),
    })
  );
  await gotoApp(page);
}

async function dismissNotices(page: Page): Promise<void> {
  const dismiss = page.getByRole('button', { name: /^(Dismiss notice|Descartar aviso)$/ });
  while (await dismiss.first().isVisible().catch(() => false)) await dismiss.first().click();
}

async function hideConsole(page: Page): Promise<void> {
  if (await page.locator('[data-testid="results-dock"][data-expanded="true"]').isVisible().catch(() => false)) {
    await page.keyboard.press('ControlOrMeta+Backslash');
  }
}

async function capture(page: Page, file: string): Promise<void> {
  await dismissNotices(page);
  // The bottom right corner holds Show dock once the dock is hidden, and its tooltip would cover the page.
  await page.mouse.move(400, 4);
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await page.waitForTimeout(300);
  await page.screenshot({ path: path.join(screenshotDir, file), animations: 'disabled' });
}

async function replaceEditorText(page: Page, text: string): Promise<void> {
  const editor = page.locator('.monaco-editor').first();
  await editor.click({ position: { x: 120, y: 30 } });
  await page.keyboard.press('ControlOrMeta+A');
  await page.keyboard.insertText(text);
}

test.describe('website tour evidence', () => {
  test.beforeAll(() => {
    fs.rmSync(screenshotDir, { recursive: true, force: true });
    fs.mkdirSync(screenshotDir, { recursive: true });
  });

  for (const language of ['en', 'es'] as const) {
    test(`${language} tour surfaces`, async ({ page }) => {
      test.setTimeout(180_000);
      const errors: string[] = [];
      page.on('pageerror', error => errors.push(error.message));
      await prepare(page, language);

      // Settings → Privacy, over a quiet workspace: a busy one behind the blur inflates the PNG.
      await openSettings(page);
      await openSettingsTab(page, 'privacy');
      await capture(page, `settings-privacy-${language}.png`);
      await page.keyboard.press('Escape');

      // Python scratchpad with inline values and console output.
      await page.getByRole('button', { name: 'JavaScript', exact: true }).first().click();
      await page
        .locator('[role=menu] [role^=menuitem], [role=listbox] [role=option]')
        .filter({ hasText: 'Python' })
        .first()
        .click();
      await replaceEditorText(page, PYTHON_SOURCE);
      await expect(page.getByText('slowest path: db').first()).toBeVisible({ timeout: 60_000 });
      await openConsole(page);
      // The console row prints the str() text, so scope it to the console
      // rather than relying on repr quotes to tell it from the inline pill.
      await expect(
        page.getByTestId('console-entry-row').filter({ hasText: 'slowest path: db' }).first()
      ).toBeVisible();
      await capture(page, `workspace-python-${language}.png`);

      // Command palette filtered to sql.
      await openCommandPalette(page);
      await paletteInput(page).fill('sql');
      const palette = page.getByRole('dialog').first();
      await expect(palette.getByRole('option').first()).toBeVisible();
      await page.mouse.move(1430, 890);
      await palette.screenshot({ path: path.join(screenshotDir, `command-palette-${language}.png`), animations: 'disabled' });
      await page.keyboard.press('Escape');

      // Developer utilities: JSON formatter with a pretty-printed payload.
      await page.keyboard.press('ControlOrMeta+K');
      await expect(page.getByTestId('developer-utilities-workspace')).toBeVisible();
      await page.getByRole('button', { name: /^(JSON Formatter|Formateador JSON)/ }).first().click();
      const input = page.locator('textarea').first();
      await input.fill(
        JSON.stringify({
          release: { version: '1.5.1', channels: ['web', 'desktop', 'cli'], signed: true },
          metrics: { p50Ms: 41, p95Ms: 118, runs: 1287 },
          owners: [{ name: 'runtime', oncall: true }, { name: 'editor', oncall: false }],
        })
      );
      await page.getByRole('button', { name: /^(Pretty print|Formatear)$/ }).click();
      // Keep the Send output to actions whole at the bottom of the frame.
      await page.getByRole('button', { name: /^(Insert at cursor|Insertar en el cursor)/ }).evaluate(button => {
        let node = button.parentElement;
        while (node && getComputedStyle(node).overflowY !== 'auto') node = node.parentElement;
        if (!node) return;
        node.scrollBy(0, button.getBoundingClientRect().bottom - node.getBoundingClientRect().bottom + 16);
      });
      await capture(page, `utilities-${language}.png`);

      // HTTP workspace: GET with query params against a local fixture.
      await page.keyboard.press('ControlOrMeta+Shift+K');
      await page.getByTestId('http-workspace-empty-create').click();
      await page.getByTestId('http-request-editor-url').fill(
        'https://api.example.dev/v1/services?status=healthy,degraded&limit=4'
      );
      await page.getByTestId('http-request-editor-send').click();
      await expect(page.getByText('200 OK').first()).toBeVisible();
      await capture(page, `http-workspace-${language}.png`);

      // SQL workspace: imported CSV, formatted aggregate query, result table.
      await page.keyboard.press('ControlOrMeta+Alt+S');
      await hideConsole(page);
      await page.getByTestId('sql-workspace-empty-import-input').setInputFiles({
        name: 'orders.csv',
        mimeType: 'text/csv',
        buffer: Buffer.from(ORDERS_CSV),
      });
      await page.getByTestId('sql-import-modal-confirm').click();
      // The import notice docks a row that shifts the sidebar; clear it before clicking.
      await expect(page.getByTestId('status-notice-banner')).toBeVisible();
      await dismissNotices(page);
      await expect(page.getByTestId('status-notice-banner')).toBeHidden();
      await page.getByTestId('sql-query-list-create').click();
      await replaceEditorText(
        page,
        'SELECT city, count(*) AS orders, round(sum(total), 2) AS revenue, round(avg(total), 2) AS avg_ticket FROM orders GROUP BY city ORDER BY revenue DESC'
      );
      await page.getByTestId('sql-query-editor-format').click();
      await page.getByTestId('sql-query-editor-run').click();
      await page.getByRole('button', { name: /(Show columns for|Muestra las columnas de) orders/ }).click();
      await expect(page.getByText('Medellín').first()).toBeVisible();
      await expect(page.getByText('Manizales').first()).toBeVisible();
      await capture(page, `sql-workspace-${language}.png`);

      expect(errors).toEqual([]);
    });

    test(`${language} explain panel beside the code`, async ({ page }) => {
      const errors: string[] = [];
      page.on('pageerror', error => errors.push(error.message));
      await page.setViewportSize({ width: 1440, height: 900 });
      await seedSession(page, { language, primeProLicense: true, workflowModeDefaultsByLanguage: { javascript: 'run', typescript: 'run' } });
      await page.addInitScript(
        endpoint =>
          localStorage.setItem('lingua-ai', JSON.stringify({ state: { endpoint, apiKey: 'local-fixture-only', model: 'sample-model' }, version: 0 })),
        EXPLAIN_ENDPOINT
      );
      await page.route(EXPLAIN_ENDPOINT, route =>
        route.fulfill(
          route.request().method() === 'OPTIONS'
            ? { status: 204, headers: { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'authorization,content-type', 'Access-Control-Allow-Methods': 'POST,OPTIONS' } }
            : {
                status: 200,
                contentType: 'text/event-stream',
                headers: { 'Access-Control-Allow-Origin': '*' },
                body: `data: ${JSON.stringify({ choices: [{ delta: { content: EXPLAIN_ANSWER } }] })}\n\ndata: [DONE]\n\n`,
              }
        )
      );
      await gotoApp(page);
      await createJavaScriptTab(page);
      await replaceEditorText(page, EXPLAIN_FAILING);
      await clickRun(page);
      await waitForRunCompleted(page);
      await page.getByTestId('error-line-explain').click();
      const panel = page.getByTestId('ai-explain-panel');
      await panel.getByTestId('ai-explain-send').click();
      await expect(panel).toContainText('The profile is null');
      await hideConsole(page);
      await capture(page, `ai-explain-${language}.png`);
      expect(errors).toEqual([]);
    });
  }
});
