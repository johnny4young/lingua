import { createRequire } from 'node:module';
import { _electron } from 'playwright';
import { spawn, execFileSync } from 'node:child_process';
import { mintDevLicense } from '../dev-license-shared.mjs';
import { mkdtemp, mkdir, writeFile, rm, readFile } from 'node:fs/promises';
import path from 'node:path';
import assert from 'node:assert/strict';
import { isolatedCredentialStoreArgs } from './electronLaunchArgs.mjs';

export function shellQuote(value) {
  return "'" + value.replaceAll("'", "'\"'\"'") + "'";
}

export async function waitForFile(file) {
  for (let i = 0; i < 300; i++) {
    try {
      return await readFile(file, 'utf8');
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  throw new Error(`Expected fixture file: ${file}`);
}

export async function assertReaped(pid) {
  for (let i = 0; i < 100; i++) {
    try {
      process.kill(pid, 0);
    } catch (error) {
      if (error.code === 'ESRCH') return;
      throw error;
    }
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  throw new Error(`Owned process ${pid} still exists`);
}

export async function captureStoppedMatrix(app, page, artifacts, language) {
  for (const width of [1024, 1280, 1440]) {
    await page.setViewportSize({ width, height: 1000 });
    for (const zoom of [1, 1.25, 2]) {
      await app.evaluate(
        ({ BrowserWindow }, factor) => BrowserWindow.getAllWindows()[0].webContents.setZoomFactor(factor),
        zoom
      );
      await page.locator('[data-run-status="stopped"]').first().scrollIntoViewIfNeeded();
      await page.screenshot({ path: path.join(artifacts, `stopped-${language}-${width}-${zoom}.png`) });
    }
  }
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.setZoomFactor(1));
}

export async function replaceActiveTabSource(page, source) {
  await page.evaluate(async nextSource => {
    const { useEditorStore } = await import('/src/renderer/stores/editorStore.ts');
    const state = useEditorStore.getState();
    state.updateContent(state.activeTabId, nextSource);
  }, source);
}

export async function prepareLocaleSession(page, language) {
  await page.evaluate(async lang => {
    const { useSettingsStore } = await import('/src/renderer/stores/settingsStore.ts');
    useSettingsStore.getState().setLanguage(lang);
    useSettingsStore.getState().setTheme(lang === 'en' ? 'light' : 'dark');
    useSettingsStore.setState({ nativeExecutionAcknowledged: true, autoRun: false });
  }, language);
  await page.reload();
  await page.getByTestId('app-chrome').waitFor();
  await page.waitForFunction(async () => {
    const { useLicenseStore } = await import('/src/renderer/stores/licenseStore.ts');
    return useLicenseStore.getState().status.kind === 'active';
  });
  for (const name of [/^(Decline|Rechazar)$/, /^(Skip tour|Omitir tour)$/]) {
    const button = page.getByRole('button', { name });
    if (await button.isVisible()) await button.click();
  }
}

export async function runCancellationSmoke({
  slug,
  port,
  issuedTo,
  harnessDescription,
  onStopPreparing,
  runBody,
}) {
  if (process.platform === 'win32') {
    throw new Error('This compiler-wrapper smoke requires POSIX; use Windows CI for tree termination.');
  }
  const root = process.cwd();
  const license = await mintDevLicense({ tier: 'pro', days: 1, issuedTo });
  const smokeEnv = {
    ...process.env,
    LINGUA_LICENSE_PUBLIC_KEY_JWK: license.publicKeyJwk,
    VITE_LINGUA_LICENSE_PUBLIC_KEY_JWK: license.publicKeyJwk,
    LINGUA_LICENSE_SERVER_URL: ' ',
    VITE_LINGUA_LICENSE_SERVER_URL: ' ',
  };
  const artifacts = path.join(root, `output/playwright/${slug}`);
  await mkdir(artifacts, { recursive: true });
  const rendererUrl = `http://127.0.0.1:${port}`;
  const electronBinary = process.argv[2] ?? createRequire(import.meta.url)('electron');
  const fixture = await mkdtemp(path.join(root, `.tmp-${slug}-`));
  const userData = await mkdtemp(path.join(artifacts, 'desktop-profile-'));
  let server;
  let app;
  let page;
  const errors = [];
  const results = [];
  try {
    execFileSync(process.execPath, ['scripts/build-desktop-bundles.mjs'], {
      cwd: root,
      env: smokeEnv,
      stdio: 'inherit',
    });
    server = spawn(
      process.execPath,
      [
        'node_modules/vite/bin/vite.js',
        '--config',
        'vite.renderer.config.mts',
        '--host',
        '127.0.0.1',
        '--port',
        String(port),
        '--strictPort',
      ],
      { cwd: root, env: smokeEnv, stdio: ['ignore', 'pipe', 'pipe'] }
    );
    server.stdout.on('data', data => process.stdout.write(data));
    server.stderr.on('data', data => process.stderr.write(data));
    let ready = false;
    for (let i = 0; i < 100; i++) {
      if (server.exitCode !== null) throw new Error('Renderer server exited');
      try {
        if ((await fetch(rendererUrl)).ok) {
          ready = true;
          break;
        }
      } catch {}
      await new Promise(resolve => setTimeout(resolve, 200));
    }
    assert(ready, 'Renderer server ready');
    app = await _electron.launch({
      executablePath: electronBinary,
      args: [...isolatedCredentialStoreArgs(), root],
      cwd: root,
      env: {
        ...smokeEnv,
        LINGUA_SMOKE_USER_DATA_DIR: userData,
        LINGUA_RENDERER_URL: rendererUrl,
        ELECTRON_RUN_AS_NODE: undefined,
      },
      timeout: 30000,
    });
    page = await app.firstWindow();
    page.on('pageerror', error => errors.push(error.message));
    page.on('console', message => {
      if (message.type() === 'error') errors.push(message.text());
    });
    await page.locator('[data-testid="app-chrome"]').waitFor({ timeout: 60000 });

    await runBody({ app, page, fixture, artifacts, license, results });

    assert.deepEqual(errors, []);
    await writeFile(
      path.join(artifacts, 'result.json'),
      JSON.stringify({ results, errors, packaged: false, harness: harnessDescription }, null, 2)
    );
  } finally {
    if (page) await onStopPreparing(page).catch(() => {});
    await page
      ?.evaluate(async () => {
        const { useEditorStore } = await import('/src/renderer/stores/editorStore.ts');
        useEditorStore.setState(state => ({ tabs: state.tabs.map(tab => ({ ...tab, isDirty: false })) }));
      })
      .catch(() => {});
    await app?.close().catch(() => {});
    if (server && server.exitCode === null) {
      server.kill('SIGTERM');
      await new Promise(resolve => server.once('exit', resolve));
    }
    await rm(fixture, { recursive: true, force: true });
    await rm(userData, { recursive: true, force: true });
  }
}
