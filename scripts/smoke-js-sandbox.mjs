#!/usr/bin/env node
// Run after build:desktop-bundles, or pass a packaged executable built from the
// same output (driven over Chromium CDP, as packaged fuses refuse the Node inspector).
// Proves desktop JS/TS runs execute in a separate sandboxed renderer process with a
// 512 MB V8 JS heap cap, full security/network policy, lossless structured clone,
// debugger pause/step, OOM isolation without killing the UI, and activity-aware idle eviction.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { _electron, chromium } from '@playwright/test';
import { isolatedCredentialStoreArgs } from './lib/electronLaunchArgs.mjs';

const root = process.cwd();
const packaged = process.argv.slice(2).find(arg => !arg.startsWith('--'));
const rendererDir = path.join(root, '.vite/renderer/main_window');
const artifacts = path.join(root, 'output/playwright/js-sandbox');
await mkdir(artifacts, { recursive: true });
const profile = await mkdtemp(path.join(artifacts, 'profile-'));
const errors = [];
const results = {};

const assets = await readdir(path.join(rendererDir, 'assets'));
const jsWorkerMatches = assets.filter(file => /^js-worker-[A-Za-z0-9_-]{8}\.js$/.test(file));
assert.equal(jsWorkerMatches.length, 1, `expected 1 js-worker bundle, found ${jsWorkerMatches.length}`);
const jsWorkerUrl = `app://lingua/assets/${jsWorkerMatches[0]}`;

const REFUSED_HOST = 'https://127.0.0.1:9';
const IDLE_MS = 1500;

const env = {
  ...process.env,
  ELECTRON_RUN_AS_NODE: undefined,
  LINGUA_RENDERER_URL: undefined,
  LINGUA_SMOKE_USER_DATA_DIR: profile,
  LINGUA_JS_SANDBOX_IDLE_MS: String(IDLE_MS),
};

let app = null;
let child = null;
let browser = null;
let page = null;

async function openWindow() {
  if (!packaged) {
    app = await _electron.launch({
      executablePath: createRequire(import.meta.url)('electron'),
      args: [...isolatedCredentialStoreArgs(), root],
      cwd: root,
      env,
      timeout: 30_000,
    });
    return app.firstWindow();
  }
  child = spawn(
    packaged,
    [...isolatedCredentialStoreArgs(), '--remote-debugging-port=0', '--remote-debugging-address=127.0.0.1'],
    { env, stdio: ['ignore', 'ignore', 'pipe'] }
  );
  const endpoint = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('no DevTools endpoint within 30 s')), 30_000);
    child.once('exit', code => reject(new Error(`package exited with ${code}`)));
    child.stderr.on('data', data => {
      const match = /DevTools listening on (ws:\/\/\S+)/.exec(String(data));
      if (match) {
        clearTimeout(timer);
        resolve(match[1]);
      }
    });
  });
  browser = await chromium.connectOverCDP(endpoint);
  const context = browser.contexts()[0];
  const isApp = candidate => candidate.url().startsWith('app://lingua/index.html');
  return context.pages().find(isApp) ?? context.waitForEvent('page', { predicate: isApp });
}

async function getWindowTopology() {
  if (!app) return null;
  return app.evaluate(({ BrowserWindow, app: electronApp }) => {
    const metrics = electronApp.getAppMetrics();
    const memByPid = new Map(metrics.map(m => [m.pid, m.memory]));
    return BrowserWindow.getAllWindows().map(win => {
      const pid = win.webContents.getOSProcessId();
      const mem = memByPid.get(pid);
      return {
        url: win.webContents.getURL(),
        visible: win.isVisible(),
        pid,
        workingSetKB: mem?.workingSetSize ?? null,
        privateBytesKB: mem?.privateBytes ?? null,
      };
    });
  });
}

try {
  page = await openWindow();
  page.setDefaultTimeout(30_000);
  page.on('pageerror', error => errors.push(`page: ${error.message}`));
  page.on('console', message => {
    if (message.type() === 'error') errors.push(`page console: ${message.text()}`);
  });

  await page.getByTestId('app-chrome').waitFor({ timeout: 60_000 });
  const decline = page.getByTestId('first-run-consent-decline');
  if (await decline.isVisible().catch(() => false)) {
    await decline.click();
    await page.getByTestId('first-run-consent-modal').waitFor({ state: 'hidden' });
  }
  assert.ok(page.url().startsWith('app://lingua/'), page.url());

  // Reload with onboarding completed + manual run policy so background welcome
  // auto-runs do not race with the direct jsSandbox protocol probes below.
  await page.evaluate(() => {
    localStorage.setItem(
      'lingua-settings',
      JSON.stringify({
        state: {
          language: 'en',
          suppressTourAutoStart: true,
          hasCompletedOnboardingWelcome: true,
          hasCompletedOnboardingFirstRun: true,
          hasCompletedOnboardingFirstSnippet: true,
          telemetryConsent: 'declined',
          isolateJsRunnerProcess: true,
          runPolicyByGroup: { jsTs: 'manual', pythonRuby: 'manual', goRust: 'manual' },
        },
        version: 4,
      })
    );
  });
  await page.reload();
  await page.getByTestId('app-chrome').waitFor({ timeout: 60_000 });
  // Ensure any runner started before reload is cleanly torn down so cold boot is measured fresh.
  await page.evaluate(() => window.lingua?.jsSandbox?.restart());

  // 1. Cold boot isolated runner + measure cold boot latency & check separate OS PID.
  const bootMetrics = await page.evaluate(async () => {
    const bridge = window.lingua?.jsSandbox;
    if (!bridge) throw new Error('window.lingua.jsSandbox missing');

    const acquirePort = () =>
      new Promise((resolve, reject) => {
        const token = crypto.randomUUID();
        const startedAt = performance.now();
        const timer = setTimeout(() => reject(new Error('boot timed out')), 10_000);
        const onMsg = event => {
          if (
            event.source !== window ||
            event.origin !== window.location.origin ||
            event.data?.type !== 'lingua:js-sandbox-port' ||
            event.data?.handshakeToken !== token
          ) {
            return;
          }
          window.removeEventListener('message', onMsg);
          const port = event.ports[0];
          if (!port) {
            clearTimeout(timer);
            reject(new Error('no port transferred'));
            return;
          }
          port.onmessage = msgEvent => {
            if (msgEvent.data?.kind === 'ready') {
              clearTimeout(timer);
              resolve({ port, coldBootMs: performance.now() - startedAt });
            }
          };
          port.start();
        };
        window.addEventListener('message', onMsg);
        bridge.ensureReady(token).then(res => {
          if (!res.ok) {
            clearTimeout(timer);
            window.removeEventListener('message', onMsg);
            reject(new Error(res.error || 'ensureReady failed'));
          }
        }, reject);
      });

    const { port, coldBootMs } = await acquirePort();
    window.__jsSandboxSmoke = { port, acquirePort };
    return { coldBootMs };
  });
  results.coldBootMs = Number(bootMetrics.coldBootMs.toFixed(2));

  const topologyBefore = await getWindowTopology();
  if (topologyBefore) {
    const mainWin = topologyBefore.find(w => w.url.startsWith('app://lingua/index.html'));
    const runnerWin = topologyBefore.find(w => w.url === 'app://lingua/.lingua/js-runner.html');
    assert.ok(mainWin, `expected main window in ${JSON.stringify(topologyBefore)}`);
    assert.ok(runnerWin, `expected hidden js-runner window in ${JSON.stringify(topologyBefore)}`);
    assert.equal(runnerWin.visible, false, 'runner window must be hidden');
    assert.notEqual(mainWin.pid, runnerWin.pid, 'main UI PID must differ from hidden runner PID');
    results.pids = { main: mainWin.pid, runner: runnerWin.pid };
    results.runnerIdleMemoryKB = {
      workingSetKB: runnerWin.workingSetKB,
      privateBytesKB: runnerWin.privateBytesKB,
    };
  }

  // 2. Security (no Node globals, network Block guard, workerCsp refusal), warm latency vs in-process,
  // structured clone fidelity, manual stop, debugger pause/step (holding past idle timeout!).
  const protocolChecks = await page.evaluate(
    async ({ refusedHost, workerUrl, idleMs }) => {
      const { port } = window.__jsSandboxSmoke;
      const BLOCK = { policy: 'block', allowedHosts: [], blockedHosts: [] };
      const ALLOW = { policy: 'allow', allowedHosts: [], blockedHosts: [] };

      const runOnPort = (targetPort, executePayload, { onMessage, label = 'run' } = {}) =>
        new Promise((resolve, reject) => {
          const runId = executePayload.runId ?? crypto.randomUUID();
          const startedAt = performance.now();
          const consoleLogs = [];
          let resultVal;
          let structured;
          let errorVal;
          const timer = setTimeout(() => reject(new Error(`${label} (${runId}) timed out`)), 15_000);
          const prev = targetPort.onmessage;
          targetPort.onmessage = event => {
            const msg = event.data;
            if (!msg || msg.runId !== runId) return;
            if (msg.kind === 'worker-error') {
              clearTimeout(timer);
              targetPort.onmessage = prev;
              reject(new Error(`worker-error: ${msg.message}`));
              return;
            }
            if (msg.kind !== 'worker-message') return;
            const data = msg.data;
            onMessage?.(data, targetPort, runId);
            if (data.type === 'console') consoleLogs.push(...(data.args ?? []));
            if (data.type === 'result') {
              resultVal = data.value;
              if (data.structured !== undefined) structured = data.structured;
            }
            if (data.type === 'error') errorVal = data.error;
            if (data.type === 'done') {
              clearTimeout(timer);
              targetPort.onmessage = prev;
              resolve({
                runId,
                durationMs: performance.now() - startedAt,
                consoleLogs,
                resultVal,
                structured,
                errorVal,
              });
            }
          };
          targetPort.postMessage({
            kind: 'start',
            runId,
            payload: { type: 'execute', timeout: 10_000, ...executePayload, runId },
          });
        });

      // Security + network Block + workerCsp
      const secBlock = await runOnPort(
        port,
        {
          code: `
            console.log('process:' + typeof process);
            console.log('require:' + typeof require);
            console.log('fetch-block:' + await fetch('${refusedHost}/').then(() => 'ok', e => e.message.includes('Lingua') ? 'guard' : e.name));
          `,
          network: BLOCK,
        },
        { label: 'secBlock' }
      );
      const secCsp = await runOnPort(
        port,
        {
          code: `
            console.log('remote-import:' + await import('${refusedHost}/m.mjs').then(() => 'ok', e => e.name));
          `,
          network: ALLOW,
        },
        { label: 'secCsp' }
      );

      // Warm isolated latency (median of 5 runs)
      const isolatedSamples = [];
      for (let i = 0; i < 5; i += 1) {
        const r = await runOnPort(
          port,
          { code: 'return 1 + 2;', network: BLOCK },
          { label: `warmIsolated-${i}` }
        );
        if (r.resultVal !== '3') throw new Error(`unexpected warm result: ${r.resultVal}`);
        isolatedSamples.push(r.durationMs);
      }

      // Notebook structured clone fidelity
      const structuredRun = await runOnPort(
        port,
        {
          captureStructuredResult: true,
          network: BLOCK,
          code: `
            const nullProto = Object.create(null);
            nullProto['__proto__'] = 'own-proto-val';
            nullProto.ok = true;
            const shared = new ArrayBuffer(8);
            const viewA = new Uint8Array(shared, 0, 4);
            const viewB = new Uint8Array(shared, 4, 4);
            viewA[0] = 7;
            viewB[0] = 9;
            const map = new Map([['k', 123]]);
            const circular = { tag: 'loop' };
            circular.self = circular;
            return {
              err: new TypeError('structured-boom'),
              nullProto,
              viewA,
              viewB,
              map,
              circular,
            };
          `,
        },
        { label: 'structuredRun' }
      );
      const sv = structuredRun.structured;
      const structuredChecks = {
        isTypeError: sv?.err instanceof TypeError,
        errName: sv?.err?.name,
        errMessage: sv?.err?.message,
        errHasStack: typeof sv?.err?.stack === 'string' && sv.err.stack.length > 0,
        nullProtoOwnProto:
          sv?.nullProto &&
          Object.hasOwn(sv.nullProto, '__proto__') &&
          sv.nullProto['__proto__'] === 'own-proto-val' &&
          sv.nullProto.ok === true,
        sharedBuffer: sv?.viewA?.buffer === sv?.viewB?.buffer && sv?.viewA?.[0] === 7 && sv?.viewB?.[0] === 9,
        mapValue: sv?.map instanceof Map && sv.map.get('k') === 123,
        circularOk: sv?.circular?.self === sv?.circular,
      };

      // Manual stop
      const stopRunId = crypto.randomUUID();
      port.postMessage({
        kind: 'start',
        runId: stopRunId,
        payload: { type: 'execute', runId: stopRunId, code: 'while (true) {}', timeout: 30_000, network: BLOCK },
      });
      await new Promise(r => setTimeout(r, 80));
      port.postMessage({ kind: 'stop', runId: stopRunId });
      const afterStop = await runOnPort(
        port,
        { code: 'return 40 + 2;', network: BLOCK },
        { label: 'afterStop' }
      );

      // Debugger pause + step, held across idleMs to prove active debug session is NOT evicted
      let evictedDuringDebug = false;
      const offEvictedDebug = window.lingua.jsSandbox.onEvicted(() => {
        evictedDuringDebug = true;
      });
      const pausedLines = [];
      const debugRun = await runOnPort(
        port,
        {
          debug: true,
          breakpoints: [{ line: 1, mode: 'pause', condition: '', logMessage: '' }],
          code: `
            let x = 1;
            await __lingua_dbg_yield(1, () => ({ x }));
            x = 2;
            await __lingua_dbg_yield(2, () => ({ x }));
            return x;
          `,
          network: BLOCK,
        },
        {
          label: 'debugRun',
          onMessage: (data, p, runId) => {
            if (data.type !== 'paused') return;
            pausedLines.push(data.line);
            if (data.line === 1) {
              // Hold paused past idleMs to prove activity-aware eviction does not kill active debugger
              setTimeout(() => {
                p.postMessage({ kind: 'post', runId, payload: { type: 'step', mode: 'over' } });
              }, idleMs + 300);
            } else if (data.line === 2) {
              p.postMessage({ kind: 'post', runId, payload: { type: 'resume' } });
            }
          },
        }
      );
      offEvictedDebug();

      // Compare warm isolated latency against in-process Worker latency (run last so idle timer does not race).
      const inProcessSamples = [];
      for (let i = 0; i < 5; i += 1) {
        const t0 = performance.now();
        await new Promise((resolve, reject) => {
          const w = new Worker(workerUrl, { type: 'module' });
          const runId = crypto.randomUUID();
          w.addEventListener('error', e => reject(new Error(e.message)));
          w.addEventListener('message', e => {
            if (e.data?.type === 'done' && e.data?.runId === runId) {
              w.terminate();
              resolve();
            }
          });
          w.postMessage({ type: 'execute', runId, code: 'return 1 + 2;', timeout: 5_000, network: BLOCK });
        });
        inProcessSamples.push(performance.now() - t0);
      }
      const median = values => {
        const sorted = [...values].sort((a, b) => a - b);
        return sorted[Math.floor(sorted.length / 2)];
      };

      return {
        secBlock: secBlock.consoleLogs,
        secCsp: secCsp.consoleLogs,
        warmIsolatedMedianMs: Number(median(isolatedSamples).toFixed(2)),
        warmInProcessMedianMs: Number(median(inProcessSamples).toFixed(2)),
        structuredChecks,
        afterStopResult: afterStop.resultVal,
        debuggerPausedLines: pausedLines,
        debuggerResult: debugRun.resultVal,
        evictedDuringDebug,
      };
    },
    { refusedHost: REFUSED_HOST, workerUrl: jsWorkerUrl, idleMs: IDLE_MS }
  );

  assert.deepEqual(protocolChecks.secBlock, ['process:undefined', 'require:undefined', 'fetch-block:guard']);
  assert.deepEqual(protocolChecks.secCsp, ['remote-import:TypeError']);
  assert.deepEqual(protocolChecks.structuredChecks, {
    isTypeError: true,
    errName: 'TypeError',
    errMessage: 'structured-boom',
    errHasStack: true,
    nullProtoOwnProto: true,
    sharedBuffer: true,
    mapValue: true,
    circularOk: true,
  });
  assert.equal(protocolChecks.afterStopResult, '42');
  assert.deepEqual(protocolChecks.debuggerPausedLines, [1, 2]);
  assert.equal(protocolChecks.debuggerResult, '2');
  assert.equal(protocolChecks.evictedDuringDebug, false, 'paused debugger must never be evicted');
  results.protocolChecks = protocolChecks;

  // 3. Idle eviction with LINGUA_JS_SANDBOX_IDLE_MS=1500
  const evictionCheck = await page.evaluate(async idleMs => {
    const evictedAt = await new Promise((resolve, reject) => {
      const t0 = performance.now();
      const timer = setTimeout(() => reject(new Error('idle eviction did not fire')), idleMs + 3_500);
      const off = window.lingua.jsSandbox.onEvicted(() => {
        clearTimeout(timer);
        off();
        resolve(performance.now() - t0);
      });
    });
    const { port, coldBootMs } = await window.__jsSandboxSmoke.acquirePort();
    window.__jsSandboxSmoke.port = port;
    return { evictedAfterMs: Number(evictedAt.toFixed(1)), rebootMs: Number(coldBootMs.toFixed(1)) };
  }, IDLE_MS);
  results.eviction = evictionCheck;

  const topologyAfterEvict = await getWindowTopology();
  if (topologyAfterEvict && results.pids) {
    const runnerWin2 = topologyAfterEvict.find(w => w.url === 'app://lingua/.lingua/js-runner.html');
    assert.ok(runnerWin2, 'fresh runner window booted after eviction');
    assert.notEqual(runnerWin2.pid, results.pids.runner, 'fresh runner after eviction has a new OS PID');
    results.pids.runnerAfterEvict = runnerWin2.pid;
  }

  // 4. Heap OOM fails only that run with outOfMemory in < 2 s; UI stays alive; follow-up 1 + 2 succeeds.
  const oomCheck = await page.evaluate(async () => {
    const { port, acquirePort } = window.__jsSandboxSmoke;
    const t0 = performance.now();
    const gone = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('OOM did not trigger process-gone within 5 s')), 5_000);
      const off = window.lingua.jsSandbox.onProcessGone(event => {
        clearTimeout(timer);
        off();
        resolve({ ...event, elapsedMs: performance.now() - t0 });
      });
      const runId = crypto.randomUUID();
      port.postMessage({
        kind: 'start',
        runId,
        payload: {
          type: 'execute',
          runId,
          code: 'const a = []; while (true) a.push(new Array(1e6).fill(1));',
          timeout: 10_000,
          network: { policy: 'block', allowedHosts: [], blockedHosts: [] },
        },
      });
    });

    // Reboot and run 1 + 2
    const { port: freshPort } = await acquirePort();
    window.__jsSandboxSmoke.port = freshPort;
    const followUp = await new Promise((resolve, reject) => {
      const runId = crypto.randomUUID();
      const timer = setTimeout(() => reject(new Error('follow-up timed out')), 5_000);
      freshPort.onmessage = event => {
        const msg = event.data;
        if (msg?.kind === 'worker-message' && msg.runId === runId && msg.data?.type === 'result') {
          clearTimeout(timer);
          resolve(msg.data.value);
        }
      };
      freshPort.postMessage({
        kind: 'start',
        runId,
        payload: {
          type: 'execute',
          runId,
          code: 'return 1 + 2;',
          timeout: 5_000,
          network: { policy: 'block', allowedHosts: [], blockedHosts: [] },
        },
      });
    });
    return { gone, followUp };
  });
  assert.equal(oomCheck.gone.outOfMemory, true, `expected outOfMemory=true, got ${JSON.stringify(oomCheck.gone)}`);
  assert.ok(oomCheck.gone.elapsedMs < 2_000, `expected heap OOM in <2s, took ${oomCheck.gone.elapsedMs}ms`);
  assert.equal(oomCheck.followUp, '3');
  results.heapOom = {
    reason: oomCheck.gone.reason,
    exitCode: oomCheck.gone.exitCode,
    outOfMemory: oomCheck.gone.outOfMemory,
    elapsedMs: Number(oomCheck.gone.elapsedMs.toFixed(1)),
    followUp: oomCheck.followUp,
  };

  // 5. Off-heap Uint8Array allocation loop: UI survives and subsequent run succeeds.
  const offHeapCheck = await page.evaluate(async () => {
    const { port, acquirePort } = window.__jsSandboxSmoke;
    const runId = crypto.randomUUID();
    const outcome = await new Promise(resolve => {
      let done = false;
      const finish = value => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        off();
        resolve(value);
      };
      const off = window.lingua.jsSandbox.onProcessGone(event => finish({ kind: 'gone', event }));
      const timer = setTimeout(() => {
        try {
          port.postMessage({ kind: 'stop', runId });
        } catch {
          /* ignore */
        }
        finish({ kind: 'timeout' });
      }, 3_000);
      port.onmessage = event => {
        const msg = event.data;
        if (msg?.kind === 'worker-message' && msg.runId === runId && msg.data?.type === 'error') {
          finish({ kind: 'error', message: msg.data.error?.message });
        }
        if (msg?.kind === 'worker-message' && msg.runId === runId && msg.data?.type === 'done') {
          finish({ kind: 'done' });
        }
      };
      port.postMessage({
        kind: 'start',
        runId,
        payload: {
          type: 'execute',
          runId,
          code: 'const bufs = []; while (true) bufs.push(new Uint8Array(32 * 1024 * 1024));',
          timeout: 3_000,
          network: { policy: 'block', allowedHosts: [], blockedHosts: [] },
        },
      });
    });

    const nextPort = outcome.kind === 'gone' ? (await acquirePort()).port : port;
    window.__jsSandboxSmoke.port = nextPort;
    const followUp = await new Promise((resolve, reject) => {
      const followId = crypto.randomUUID();
      const timer = setTimeout(() => reject(new Error('off-heap follow-up timed out')), 5_000);
      nextPort.onmessage = event => {
        const msg = event.data;
        if (msg?.kind === 'worker-message' && msg.runId === followId && msg.data?.type === 'result') {
          clearTimeout(timer);
          resolve(msg.data.value);
        }
      };
      nextPort.postMessage({
        kind: 'start',
        runId: followId,
        payload: {
          type: 'execute',
          runId: followId,
          code: 'return 1 + 2;',
          timeout: 5_000,
          network: { policy: 'block', allowedHosts: [], blockedHosts: [] },
        },
      });
    });
    return { outcome, followUp };
  });
  assert.equal(offHeapCheck.followUp, '3');
  results.offHeap = offHeapCheck;

  // 6. Full UI flow: reload so app's own jsSandboxClient owns the port, run OOM in Monaco, verify localized OOM error + follow-up 1 + 2.
  await page.evaluate(() => {
    localStorage.setItem(
      'lingua-settings',
      JSON.stringify({
        state: {
          language: 'en',
          suppressTourAutoStart: true,
          hasCompletedOnboardingWelcome: true,
          hasCompletedOnboardingFirstRun: true,
          hasCompletedOnboardingFirstSnippet: true,
          telemetryConsent: 'declined',
          isolateJsRunnerProcess: true,
        },
        version: 4,
      })
    );
  });
  await page.reload();
  await page.getByTestId('app-chrome').waitFor({ timeout: 60_000 });
  await page.getByTestId('start-new-javascript').click();
  await page.locator('.monaco-editor .view-line').first().waitFor({ timeout: 30_000 });
  await page.locator('.monaco-editor .view-line').first().click({ clickCount: 3 });
  await page.keyboard.press('Backspace');
  await page.keyboard.insertText('const a = []; while (true) a.push(new Array(1e6).fill(1));');
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+Enter' : 'Control+Enter');
  await page.waitForFunction(
    () => document.body.innerText.includes('likely ran out of memory'),
    { timeout: 15_000 }
  );

  // Follow-up run in the same editor succeeds (triple-click selects line 1 cross-platform without OS menu accelerators).
  await page.locator('.monaco-editor .view-line').first().click({ clickCount: 3 });
  await page.keyboard.press('Backspace');
  await page.keyboard.insertText('console.log("survived:" + (1 + 2));');
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+Enter' : 'Control+Enter');
  await page.waitForFunction(
    () => document.body.innerText.includes('survived:3'),
    { timeout: 15_000 }
  );
  results.uiFlow = { oomMessageShown: true, followUpRan: true };

  assert.deepEqual(errors, [], `unexpected console/page errors: ${JSON.stringify(errors)}`);
  results.status = 'pass';
} catch (error) {
  await page?.screenshot({ path: path.join(artifacts, 'failure.png') }).catch(() => {});
  results.status = 'fail';
  results.error = error instanceof Error ? error.stack : String(error);
  process.exitCode = 1;
} finally {
  results.errors = errors;
  await writeFile(path.join(artifacts, 'result.json'), `${JSON.stringify(results, null, 2)}\n`);
  const processHandle = app?.process() ?? child;
  const running = () => processHandle && processHandle.exitCode === null && processHandle.signalCode === null;
  const exited = ms =>
    new Promise(resolve => {
      if (!running()) return resolve();
      const timer = setTimeout(resolve, ms);
      processHandle.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
    });
  if (app) {
    await app.evaluate(({ app: electronApp }) => electronApp.exit(0)).catch(() => {});
    await Promise.race([app.close(), exited(10_000)]).catch(() => {});
  } else {
    await browser?.close().catch(() => {});
    child?.kill('SIGTERM');
    await exited(10_000);
  }
  if (running()) {
    processHandle.kill('SIGKILL');
    await exited(5_000);
  }
  await rm(profile, { recursive: true, force: true });
  console.log(`[js-sandbox] ${results.status}${results.error ? `: ${results.error}` : ''}`);
}
