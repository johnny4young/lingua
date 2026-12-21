#!/usr/bin/env node
// Ordinary app smoke: real bundled Electron/main/preload and native Node IPC.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { access, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { _electron } from 'playwright';
import { assertUnicodeCapture, unicodeFixture } from './lib/nativeOutputSmoke.mjs';
import { isolatedCredentialStoreArgs } from './lib/electronLaunchArgs.mjs';

const root = process.cwd();
const artifacts = path.join(root, 'output/playwright/native-output');
await mkdir(artifacts, { recursive: true });
const profile = await mkdtemp(path.join(artifacts, 'profile-'));
const errors = [];
const results = [];
let app;
let page;
let failure = null;
try {
  app = await _electron.launch({
    executablePath: createRequire(import.meta.url)('electron'),
    args: [...isolatedCredentialStoreArgs(), root],
    cwd: root,
    env: {
      ...process.env,
      LINGUA_SMOKE_USER_DATA_DIR: profile,
      LINGUA_RENDERER_URL: undefined,
      ELECTRON_RUN_AS_NODE: undefined,
    },
    timeout: 30_000,
  });
  page = await app.firstWindow();
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => {
    if (message.type() === 'error') errors.push(message.text());
  });
  await page.locator('[data-testid="app-chrome"]').waitFor({ timeout: 60_000 });
  assert.equal(new URL(page.url()).protocol, 'app:', 'Smoke uses the built desktop renderer');

  const captured = await page.evaluate(source => window.lingua.node.run(source, {
    runId: 'unicode-capture', timeoutMs: 15_000,
    messages: { stdoutTruncated: '[stdout truncated]', stderrTruncated: '[stderr truncated]' },
  }), unicodeFixture(false));
  assert.equal(captured.kind, 'success');
  assertUnicodeCapture(captured);
  results.push({ scenario: 'unicode-both-pipes', kind: captured.kind,
    stdoutBytes: Buffer.byteLength(captured.stdout), stderrBytes: Buffer.byteLength(captured.stderr) });

  // A readiness sentinel written from the stderr write callback proves that the
  // child remains alive after stdout crosses its capture cap. Stop uses normal IPC.
  const readyPath = path.join(profile, 'unicode-stop-ready');
  await page.evaluate(source => {
    globalThis.__outputSmokeSettled = null;
    globalThis.__outputSmokePending = window.lingua.node.run(source, {
      runId: 'unicode-stop', timeoutMs: 15_000,
      messages: { stdoutTruncated: '[stdout truncated]', stderrTruncated: '[stderr truncated]' },
    }).then(
      result => {
        globalThis.__outputSmokeSettled = { result };
        return result;
      },
      error => {
        globalThis.__outputSmokeSettled = { error: String(error) };
        throw error;
      }
    );
    // Prevent an unhandled rejection if the run fails before we await it.
    globalThis.__outputSmokePending.catch(() => undefined);
  }, unicodeFixture(true, readyPath));
  const readyDeadline = Date.now() + 10_000;
  while (true) {
    try {
      await access(readyPath);
      break;
    } catch (error) {
      if (error && typeof error === 'object' && 'code' in error && error.code !== 'ENOENT') {
        throw error;
      }
      const settled = await page.evaluate(() => globalThis.__outputSmokeSettled);
      if (settled !== null) {
        throw new Error(`unicode-stop settled before readiness sentinel: ${JSON.stringify(settled)}`, { cause: error });
      }
      if (Date.now() >= readyDeadline) {
        throw new Error(`Timed out waiting for readiness sentinel: ${readyPath}`, { cause: error });
      }
      await new Promise(resolve => setTimeout(resolve, 25));
    }
  }
  const stopped = await page.evaluate(async () => {
    const response = await window.lingua.node.stop('unicode-stop');
    const result = await globalThis.__outputSmokePending;
    return { response, result };
  });
  assert.equal(stopped.response.stopped, true);
  assert.equal(stopped.result.kind, 'stopped');
  assertUnicodeCapture(stopped.result, ['stdout']);
  assert.equal(stopped.result.stderr, 'READY\n');
  results.push({ scenario: 'stop-after-stdout-cap', kind: stopped.result.kind });

  const recovered = await page.evaluate(() => window.lingua.node.run(
    'process.stdout.write("Recovered é漢😀");', { runId: 'unicode-recovery', timeoutMs: 10_000 }
  ));
  assert.equal(recovered.kind, 'success');
  assert.equal(recovered.stdout, 'Recovered é漢😀');
  assert.equal(recovered.stderr, '');
  results.push({ scenario: 'same-app-recovery', kind: recovered.kind });
  assert.deepEqual(errors, [], 'Renderer console and uncaught errors');
  console.log('Native output smoke passed: Unicode on both pipes, Stop after cap, same-app recovery, zero renderer errors');
} catch (error) {
  failure = error instanceof Error ? error.message : String(error);
  throw error;
} finally {
  // Evidence is written on failure too: that is when the uploaded artifact matters.
  await page?.screenshot({ path: path.join(artifacts, 'app.png') }).catch(() => undefined);
  await writeFile(path.join(artifacts, 'result.json'), JSON.stringify({
    passed: failure === null, failure, results, errors, packaged: false,
    coverage: 'Built desktop app launch, renderer-to-main Node IPC, Unicode capture, Stop and recovery',
  }, null, 2));
  // App shutdown owns its native children. No process-table scanning or broad kill.
  await app?.close();
  await rm(profile, { recursive: true, force: true });
}
