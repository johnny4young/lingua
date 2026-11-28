import type { Page } from '@playwright/test';
import { expect, gotoApp, seedSession, test, waitForSeededWorkspaceSettled } from './licenseWeb.helpers';

// A public-looking host: .test names count as local and never wait for the network.
const API = 'https://api.example.com';
const users = {
  items: [
    { id: 101, name: 'runtime', homepage: `https://example.com/${'long-path-segment/'.repeat(12)}end` },
    { id: 102, name: 'editor' },
  ],
  page: 1,
};

async function openBuilder(
  page: Page,
  language: 'en' | 'es',
  scopes?: { environments?: unknown[]; activeEnvironmentId?: string; requests?: unknown[]; activeRequestId?: string }
): Promise<void> {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.route(`${API}/**`, (route) =>
    route.fulfill({
      status: 200,
      headers: { 'content-type': 'application/json', 'access-control-allow-origin': '*' },
      body: JSON.stringify(users),
    })
  );
  await seedSession(page, { language });
  if (scopes) {
    await page.addInitScript(
      ({ tools }) => {
        if (!localStorage.getItem('lingua-workspace-tool-state')) {
          localStorage.setItem('lingua-workspace-tool-state', JSON.stringify({ state: { requests: [], ...tools }, version: 1 }));
        }
      },
      { tools: scopes }
    );
  }
  await gotoApp(page);
  await waitForSeededWorkspaceSettled(page);
  await page.keyboard.press('ControlOrMeta+Shift+K');
  await expect(page.getByTestId('http-workspace-panel')).toBeVisible();
  if (scopes?.activeRequestId) return;
  const create = page.getByTestId('http-request-list-create');
  if (await create.isVisible().catch(() => false)) await create.click();
  else await page.getByTestId('http-workspace-empty-create').click();
}

test('explains a disabled Send, highlights variables, and folds, searches and captures the JSON body', async ({ page }) => {
  await openBuilder(page, 'en');
  const url = page.getByTestId('http-request-editor-url');
  const send = page.getByTestId('http-request-editor-send');
  const hint = page.getByTestId('http-request-editor-url-hint');

  await expect(send).toBeDisabled();
  await expect(hint).toHaveText('Enter a URL to send.');
  await expect(send).toHaveAttribute('aria-describedby', 'http-request-editor-url-hint');

  await url.fill('{{base}}/users');
  await expect(page.getByTestId('http-request-editor-url-token')).toHaveAttribute('data-state', 'missing');
  await expect(hint).toHaveText('Choose an environment that sets base to send.');

  await url.fill(`${API}/users`);
  await expect(hint).toHaveCount(0);
  await expect(page.getByTestId('http-request-editor-url-field')).toHaveAttribute('data-mirrored', 'false');
  await send.click();

  const tree = page.getByTestId('http-response-preview-body-tree');
  await expect(tree).toBeVisible();
  await expect(tree).toHaveAttribute('data-wrap', 'false');
  // An array of objects reads as a table first; the tree is one toggle away.
  await expect(page.getByTestId('http-json-table-row')).toHaveCount(2);
  await page.getByTestId('http-json-table-toggle').click();
  await expect(page.getByTestId('http-json-row').first()).toHaveText('items: array·2 of objectshow as a table');
  const second = page.locator('[data-testid="http-json-row"][data-pointer="/items/1"]');
  await second.click();
  await page.keyboard.press('ArrowLeft');
  await expect(second).toHaveAttribute('aria-expanded', 'false');

  await page.getByTestId('http-response-preview-search').fill('EDITOR');
  await expect(page.getByTestId('http-response-preview-search-count')).toHaveText('1 match');
  await expect(page.locator('[data-hit="true"]')).toHaveAttribute('data-pointer', '/items/1/name');

  const idRow = page.locator('[data-testid="http-json-row"][data-pointer="/items/0/id"]');
  await idRow.hover();
  await idRow.getByRole('button', { name: 'Capture items[0].id as a variable' }).click();
  await expect(page.getByTestId('http-request-editor-tab-capture')).toHaveAttribute('data-active', 'true');
  await expect(idRow.getByTestId('http-json-captured')).toHaveText('captured → id');

  await page.getByTestId('http-response-preview-wrap-toggle').check();
  await expect(tree).toHaveAttribute('data-wrap', 'true');
});

test('shows the Send hint and tree controls in Spanish', async ({ page }) => {
  await openBuilder(page, 'es');
  await expect(page.getByTestId('http-request-editor-url-hint')).toHaveText('Escribe una URL para enviar.');
  await page.getByTestId('http-request-editor-url').fill('localhost');
  await expect(page.getByTestId('http-request-editor-url-hint')).toHaveText(
    'Escribe una URL completa que empiece con https:// o http:// para enviar.'
  );
  await page.getByTestId('http-request-editor-url').fill(`${API}/users`);
  await page.getByTestId('http-request-editor-send').click();
  await expect(page.getByRole('tree', { name: 'JSON de la respuesta' })).toBeVisible();
  await expect(page.getByTestId('http-response-preview-wrap-toggle')).not.toBeChecked();
});

test('shows the total on the Timing tab of the web build', async ({ page }) => {
  await openBuilder(page, 'en');
  await page.getByTestId('http-request-editor-url').fill(`${API}/users`);
  await page.getByTestId('http-request-editor-send').click();
  await page.getByRole('button', { name: 'Timing' }).click();
  await expect(page.getByTestId('http-timing')).toHaveAttribute('data-phases', 'false');
  await expect(page.getByTestId('http-timing')).toContainText('The browser reports only the total');
});

test('holds sends while offline, sends reads by themselves and leaves writes for Send now', async ({ page, context }) => {
  await openBuilder(page, 'en');
  const url = page.getByTestId('http-request-editor-url');
  const send = page.getByTestId('http-request-editor-send');
  await url.fill(`${API}/users`);
  await context.setOffline(true);
  await expect(send).toHaveAccessibleName('Queue and send when online');
  // A narrow pane keeps the URL usable: the long label gives way first.
  await page.setViewportSize({ width: 1024, height: 700 });
  expect((await url.boundingBox())!.width).toBeGreaterThanOrEqual(100);
  await expect(send).toBeInViewport({ ratio: 1 });
  await page.setViewportSize({ width: 1440, height: 900 });
  await send.click();
  await expect(page.getByTestId('http-request-editor-queued')).toContainText('Queued');
  await expect(page.getByTestId('http-response-preview-body-tree')).toHaveCount(0);
  await context.setOffline(false);
  await expect(page.getByTestId('http-response-preview-body-tree')).toBeVisible();
  await expect(send).toHaveAccessibleName('Send');

  await page.getByTestId('http-request-editor-method').selectOption('POST');
  await context.setOffline(true);
  await send.click();
  await expect(page.getByTestId('http-request-editor-queued')).toBeVisible();
  await context.setOffline(false);
  await expect(send).toHaveAccessibleName('Send now');
  await send.click();
  await expect(send).toHaveAccessibleName('Send');
});

test('resolves collection, environment and request variables and copies a missing one from another environment', async ({ page }) => {
  const NOW = '2026-10-25T00:00:00.000Z';
  const env = (id: string, name: string, variables: Array<[string, string]>) => ({
    version: 1,
    id,
    name,
    variables: variables.map(([key, value], index) => ({ id: `${id}-${index}`, key, value, secret: false })),
    createdAt: NOW,
    updatedAt: NOW,
  });
  await openBuilder(page, 'en', {
    environments: [env('prod', 'prod', [['base', API]]), { ...env('stg', 'staging', [['pageSize', '50']]), variables: [...env('stg', 'staging', [['pageSize', '50']]).variables, { id: 'stg-t', key: 'token', value: 'stg-only', secret: true }] }],
    activeEnvironmentId: 'prod',
  });
  const sent: string[] = [];
  page.on('request', (request) => {
    if (request.url().startsWith(API)) sent.push(request.url());
  });
  await page.getByTestId('http-request-editor-url').fill('{{base}}/repos/{{owner}}?per_page={{pageSize}}&t={{token}}');

  await page.getByTestId('http-environment-selector').click();
  await page.getByTestId('http-environment-manage').click();
  await page.getByTestId('http-environment-collection-tab').click();
  const collection = page.getByTestId('http-environment-collection');
  await collection.getByTestId('http-environment-var-add').click();
  await collection.getByTestId('http-environment-var-key').fill('owner');
  await collection.getByTestId('http-environment-var-value').fill('octocat');
  await page.keyboard.press('Escape');

  const tokens = page.getByTestId('http-request-editor-url-token');
  await expect(tokens).toHaveCount(4);
  await expect(tokens.nth(0)).toHaveAttribute('data-state', 'environment');
  await expect(tokens.nth(1)).toHaveAttribute('data-state', 'collection');
  await expect(tokens.nth(2)).toHaveAttribute('data-state', 'missing');
  await expect(tokens.nth(3)).toHaveAttribute('data-state', 'missing');
  const send = page.getByTestId('http-request-editor-send');
  await expect(send).toBeDisabled();
  await expect(send).toHaveAttribute('data-tinted', 'true');

  // The secret comes over as its key only, and the manager opens on it to type this environment's value.
  await page.getByTestId('http-request-editor-url-hint-add').click();
  const focused = page.locator(':focus');
  await expect(focused).toHaveAttribute('data-testid', 'http-environment-var-value');
  await expect(focused).toHaveAttribute('type', 'password');
  await expect(focused).toHaveValue('');
  await page.keyboard.insertText('prod-token');
  await page.keyboard.press('Escape');
  await expect(tokens.nth(2)).toHaveAttribute('data-state', 'environment');
  await expect(tokens.nth(3)).toHaveAttribute('data-state', 'environment');
  await page.getByTestId('http-request-editor-tab-vars').click();
  const vars = page.getByTestId('http-request-editor-vars');
  await vars.getByTestId('http-environment-var-add').click();
  await vars.getByTestId('http-environment-var-key').fill('owner');
  await vars.getByTestId('http-environment-var-value').fill('hubot');
  await expect(tokens.nth(1)).toHaveAttribute('data-state', 'request');

  await send.click();
  await expect(page.getByTestId('http-response-preview-body-tree')).toBeVisible();
  expect(sent).toContain(`${API}/repos/hubot?per_page=50&t=prod-token`);
  expect(sent.join(' ')).not.toContain('stg-only');
});

test('chains a request to the response of another through a tag, sending the source first', async ({ page }) => {
  const NOW = '2026-10-25T00:00:00.000Z';
  const base = { version: 1, method: 'GET', headers: [], createdAt: NOW, updatedAt: NOW };
  await openBuilder(
    page,
    'en',
    {
      requests: [
        { ...base, id: 'get-repo', name: 'Get repo', url: `${API}/repos/{{owner}}/lingua` },
        {
          ...base,
          id: 'list-repos',
          name: 'List repos',
          url: `${API}/users/octocat/repos`,
          captures: [{ id: 'cap', source: 'body-json', path: '[0].owner.login', targetVariable: 'owner', enabled: true }],
        },
      ],
      activeRequestId: 'get-repo',
    }
  );
  await page.route(`${API}/users/octocat/repos`, (route) =>
    route.fulfill({ status: 200, headers: { 'content-type': 'application/json', 'access-control-allow-origin': '*' }, body: JSON.stringify([{ owner: { login: 'octocat' } }]) })
  );
  const sent: string[] = [];
  page.on('request', (request) => {
    if (request.url().startsWith(API)) sent.push(request.url());
  });
  const send = page.getByTestId('http-request-editor-send');
  await expect(send).toBeDisabled();
  await expect(page.getByTestId('http-request-editor-url-hint')).toContainText('owner comes from List repos');
  await expect(page.getByTestId('http-chain-node')).toHaveCount(2);

  const inField = page.getByTestId('http-request-editor-url-tag');
  await expect(inField).toHaveText('response(List repos) · [0].owner.login');
  // The label is not cut short, even though the field cannot fit the whole URL with it.
  expect(await inField.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
  await inField.click();
  await expect(page.getByTestId('http-chain-tag-source')).toContainText('List repos · GET');
  await expect(page.getByTestId('http-chain-tag-preview')).toHaveText('No value: the latest response is missing or not 2xx');
  await page.getByRole('radio', { name: 'Send source first' }).click();
  await expect(send).toBeEnabled();

  await send.click();
  await expect(page.getByTestId('http-response-preview-body-tree')).toBeVisible();
  expect(sent).toEqual([`${API}/users/octocat/repos`, `${API}/repos/octocat/lingua`]);
  await expect(page.getByTestId('http-chain-tag-preview')).toContainText('"octocat"');
});

test('asks before sending to a host a chain source just returned', async ({ page }) => {
  const NOW = '2026-10-25T00:00:00.000Z';
  const base = { version: 1, method: 'GET', headers: [], createdAt: NOW, updatedAt: NOW };
  await openBuilder(
    page,
    'en',
    {
      requests: [
        { ...base, id: 'follow', name: 'Follow next', url: '{{nextBase}}/items', chainRules: { nextBase: 'source-first' } },
        {
          ...base,
          id: 'discover',
          name: 'Discover',
          url: `${API}/discover`,
          captures: [{ id: 'cap', source: 'body-json', path: 'next', targetVariable: 'nextBase', enabled: true }],
        },
      ],
      activeRequestId: 'follow',
    }
  );
  await page.route(`${API}/discover`, (route) =>
    route.fulfill({ status: 200, headers: { 'content-type': 'application/json', 'access-control-allow-origin': '*' }, body: JSON.stringify({ next: `${API}/v2` }) })
  );
  const sent: string[] = [];
  page.on('request', (request) => {
    if (request.url().startsWith(API)) sent.push(request.url());
  });
  await page.getByTestId('http-request-editor-send').click();
  const notice = page.getByTestId('status-notice-banner');
  await expect(notice).toContainText(`The chain set the host of Follow next to ${new URL(API).origin}`);
  expect(sent).toEqual([`${API}/discover`]);
  await notice.getByRole('button', { name: 'Send' }).click();
  await expect(page.getByTestId('http-response-preview-body-tree')).toBeVisible();
  expect(sent).toEqual([`${API}/discover`, `${API}/v2/items`]);
});

test('snapshots a response, flags a change as a failed check and accepts it', async ({ page }) => {
  await openBuilder(page, 'en');
  let stars = 12;
  await page.route(`${API}/repo`, (route) =>
    route.fulfill({
      status: 200,
      headers: { 'content-type': 'application/json', 'access-control-allow-origin': '*' },
      body: JSON.stringify({ name: 'janusly', stars, updated_at: new Date().toISOString() }),
    })
  );
  await page.getByTestId('http-request-editor-url').fill(`${API}/repo`);
  const send = page.getByTestId('http-request-editor-send');
  await send.click();
  await expect(page.getByTestId('http-response-preview-body-tree')).toBeVisible();

  await page.getByTestId('http-request-editor-tab-assert').click();
  await page.getByTestId('http-response-suggestion').first().click();
  await expect(page.getByTestId('http-test-line')).toHaveAttribute('data-pass', 'true');
  await expect(page.getByTestId('http-request-editor-tab-assert')).toHaveText('Tests1');

  await page.getByRole('button', { name: 'Snapshot', exact: true }).click();
  await page.getByTestId('http-snapshot-toggle').click();
  await expect(page.getByTestId('http-snapshot-badge')).toHaveText('Matches the snapshot');

  stars = 14;
  await send.click();
  await expect(page.getByTestId('http-snapshot-badge')).toHaveText('1 change');
  await expect(page.getByTestId('http-snapshot-diff')).toContainText('- stars: 12');
  await expect(page.getByTestId('http-response-assertions-summary').locator('.http-tests-held-full')).toHaveText('1 of 2 hold');
  await page.getByTestId('http-snapshot-accept').click();
  await expect(page.getByTestId('http-snapshot-badge')).toHaveText('Matches the snapshot');
  await expect(page.getByTestId('http-response-assertions-summary').locator('.http-tests-held-full')).toHaveText('2 of 2 hold');
});


test('stacks the response under the editor until the window is wide, with the header, history and tests uncut', async ({ page }) => {
  const NOW = '2026-10-25T00:00:00.000Z';
  const check = (id: string, source: string, path: string, comparator: string, expected: string) => ({ id, source, path, comparator, expected, enabled: true });
  const services = {
    items: [
      { id: 101, name: 'runtime', status: 'healthy', p95ms: 118, region: 'us-east-1' },
      { id: 104, name: 'billing', status: 'degraded', p95ms: 231, region: 'eu-west-1' },
    ],
    total: 2,
    meta: { generatedAt: new Date(Date.now() - 60_000).toISOString() },
  };
  await openBuilder(page, 'en', {
    environments: [{ version: 1, id: 'stg', name: 'staging', variables: [{ id: 'v1', key: 'baseUrl', value: `${API}/staging`, secret: false }], createdAt: NOW, updatedAt: NOW }],
    activeEnvironmentId: 'stg',
    activeRequestId: 'r1',
    requests: [
      {
        version: 1, id: 'r1', name: 'List services', method: 'GET', url: '{{baseUrl}}/services', headers: [], createdAt: NOW, updatedAt: NOW,
        assertions: [check('a1', 'status', '', 'equals', '200'), check('a2', 'body-json', 'items[0].status', 'equals', 'healthy')],
      },
    ],
  });
  await page.route(`${API}/staging/services`, (route) =>
    route.fulfill({ status: 200, headers: { 'content-type': 'application/json', 'access-control-allow-origin': '*' }, body: JSON.stringify(services) })
  );
  const send = page.getByTestId('http-request-editor-send');
  await send.click();
  await expect(page.getByTestId('http-response-preview-body-tree')).toBeVisible();
  await send.click();

  // 1440 px: the response sits under the editor, and its history moves to the sidebar.
  const body = page.getByTestId('http-workspace-body');
  await expect(body).toHaveAttribute('data-layout', 'stacked');
  const header = page.getByTestId('result-header');
  await expect(page.getByTestId('result-header-workspace')).toHaveText('HTTP');
  await expect(page.getByTestId('http-status-pill')).toContainText('200');
  for (const view of ['Body', /^Headers \d+$/, 'Timing', 'Raw']) await expect(header.getByRole('button', { name: view, exact: true })).toBeVisible();
  await expect(header.getByRole('button', { name: 'Body', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByTestId('http-response-export')).toBeVisible();
  const headerBox = await header.boundingBox();
  // One row: numeral, views and actions share the header line.
  expect(headerBox?.height ?? 0).toBeLessThan(90);

  const history = page.getByTestId('http-request-list').getByTestId('http-response-history');
  await expect(history.getByTestId('http-response-history-row')).toHaveCount(2);
  const latest = history.getByTestId('http-response-history-row').first();
  await expect(latest).toHaveAttribute('aria-current', 'true');
  await expect(latest.getByTestId('http-response-history-status')).toHaveText('200');
  await expect(latest.getByTestId('http-response-history-latency')).toHaveText(/^\d+ ms$/);
  await expect(latest.getByTestId('http-response-history-bar')).toBeVisible();

  // Every table column shows without the table scrolling.
  const table = page.getByTestId('http-json-table');
  await expect(table.locator('th')).toHaveCount(6);
  expect(await table.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
  const note = page.getByTestId('http-json-date-note');
  await expect(note).toHaveAttribute('title', /ago/);
  expect(await note.evaluate((el) => el.getBoundingClientRect().right <= (el.closest('.json-viewport') as HTMLElement).getBoundingClientRect().right)).toBe(true);

  await page.getByTestId('http-request-editor-tab-assert').click();
  const add = page.getByTestId('http-request-editor-assert-add');
  const addLine = page.getByTestId('http-test-add-line');
  const leaderBox = await addLine.locator('.http-test-leader').boundingBox();
  const addBox = await add.boundingBox();
  expect(Math.abs((leaderBox?.y ?? 0) - ((addBox?.y ?? 0) + (addBox?.height ?? 0) / 2))).toBeLessThan(8);
  const chips = page.getByTestId('http-response-suggestion');
  await expect(chips.first()).toBeVisible();
  for (const chip of await chips.all()) expect(await chip.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
  const value = page.getByTestId('http-test-variable-value');
  await expect(value).toHaveText(`"${API}/staging"`);
  expect(await value.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);

  // A narrow window elides the date note in place instead of cutting it at the edge.
  await page.setViewportSize({ width: 900, height: 900 });
  expect(await note.evaluate((el) => el.getBoundingClientRect().right <= (el.closest('.json-viewport') as HTMLElement).getBoundingClientRect().right + 1)).toBe(true);

  // Wide: a third column of at least 560 px, with the editor keeping its tab.
  await page.setViewportSize({ width: 1920, height: 900 });
  await expect(body).toHaveAttribute('data-layout', 'columns');
  await expect(page.getByTestId('http-request-editor-tab-assert')).toHaveAttribute('aria-selected', 'true');
  expect((await page.locator('[data-panel]#http-response-preview').boundingBox())?.width ?? 0).toBeGreaterThanOrEqual(559);
  // The flip restores the column split instead of carrying the stacked one over.
  const editorWidth = (await page.locator('[data-panel]#http-request-editor').boundingBox())?.width ?? 0;
  const responseWidth = (await page.locator('[data-panel]#http-response-preview').boundingBox())?.width ?? 0;
  expect(Math.abs(editorWidth / (editorWidth + responseWidth) - 0.56)).toBeLessThan(0.02);
  await expect(page.getByTestId('http-request-list').getByTestId('http-response-history')).toHaveCount(0);
  await expect(page.getByTestId('http-response-history')).toBeVisible();
});

for (const language of ['en', 'es'] as const) {
  test(`fits the response header and request names into a 768 px window (${language})`, async ({ page }) => {
    const errors: string[] = [];
    page.on('console', (message) => {
      if (message.type() === 'error') errors.push(message.text());
    });
    const at = '2026-01-01T00:00:00.000Z';
    const request = (id: string, name: string) => ({ version: 1, id, name, method: 'GET', url: `${API}/users`, headers: [], createdAt: at, updatedAt: at });
    await openBuilder(page, language, {
      activeRequestId: 'r2',
      requests: [request('r1', 'Create invoice for subscription renewal'), request('r2', 'Health')],
    });
    await page.setViewportSize({ width: 768, height: 900 });
    await page.getByTestId('http-request-editor-send').click();
    await expect(page.getByTestId('http-response-preview-body-tree')).toBeVisible();

    // The views fold into one menu, so numeral, views and actions keep one row.
    const header = page.getByTestId('result-header');
    await expect(header).toHaveAttribute('data-folded', 'true');
    await expect(page.getByTestId('result-header-views')).toBeVisible();
    expect((await header.boundingBox())?.height ?? 0).toBeLessThan(90);

    // A row's actions never reserve the name's width; the full name stays in its tooltip.
    const row = page.locator('[data-testid="http-request-list-row"][data-request-id="r1"]');
    const name = row.getByTitle('Create invoice for subscription renewal');
    const rowBox = (await row.boundingBox())!;
    const nameBox = (await name.boundingBox())!;
    expect(rowBox.x + rowBox.width - (nameBox.x + nameBox.width)).toBeLessThan(16);
    await row.hover();
    await expect(row.getByTestId('http-request-list-rename')).toBeVisible();
    expect(errors).toEqual([]);
  });
}
