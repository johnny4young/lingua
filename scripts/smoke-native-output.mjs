#!/usr/bin/env node
// Ordinary app smoke: real bundled Electron/main/preload and native Node IPC.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { _electron, expect } from '@playwright/test';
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
  }), unicodeFixture());
  assert.equal(captured.kind, 'success');
  assertUnicodeCapture(captured);
  results.push({ scenario: 'unicode-both-pipes', kind: captured.kind,
    stdoutBytes: Buffer.byteLength(captured.stdout), stderrBytes: Buffer.byteLength(captured.stderr) });

  // The child writes the sentinel once its stdout is flushed, which needs main
  // to have read past the capture cap. It then idles until Stop, over normal IPC.
  const readyPath = path.join(profile, 'unicode-stop-ready');
  const stopRun = page.evaluate(source => window.lingua.node.run(source, {
    runId: 'unicode-stop', timeoutMs: 15_000,
    messages: { stdoutTruncated: '[stdout truncated]', stderrTruncated: '[stderr truncated]' },
  }), unicodeFixture(readyPath));
  await Promise.race([
    expect.poll(() => existsSync(readyPath), { timeout: 10_000 }).toBe(true),
    stopRun.then(({ kind, error }) => {
      throw new Error(`unicode-stop settled as ${kind} before it was ready: ${error ?? ''}`);
    }),
  ]);
  const stopResponse = await page.evaluate(() => window.lingua.node.stop('unicode-stop'));
  const stopResult = await stopRun;
  assert.equal(stopResponse.stopped, true);
  assert.equal(stopResult.kind, 'stopped');
  assertUnicodeCapture(stopResult, ['stdout']);
  assert.equal(stopResult.stderr, 'READY\n');
  results.push({ scenario: 'stop-after-stdout-cap', kind: stopResult.kind });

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
