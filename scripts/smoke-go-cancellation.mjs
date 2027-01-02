#!/usr/bin/env node
// Real Go compiler, IPC and UI; disposable signed license and profile, no execution stubs.
import { execFileSync } from 'node:child_process';
import { mkdir, writeFile, readFile, access, chmod } from 'node:fs/promises';
import path from 'node:path';
import assert from 'node:assert/strict';
import {
  assertReaped,
  captureStoppedMatrix,
  prepareLocaleSession,
  replaceActiveTabSource,
  runCancellationSmoke,
  shellQuote,
  waitForFile,
} from './lib/cancellationSmokeHarness.mjs';

const goBinary = execFileSync('which', ['go'], { encoding: 'utf8' }).trim();

await runCancellationSmoke({
  slug: 'go-cancellation',
  port: 5189,
  issuedTo: 'go-smoke@local',
  harnessDescription:
    'Playwright Electron; actual Go compiler, WASM worker, main/preload and run/stop UI; disposable signed Pro token',
  onStopPreparing: page => page.evaluate(() => window.lingua.go.stop('preparing')),
  async runBody({ app, page, fixture, artifacts, license, results }) {
    for (const phase of ['version', 'goroot', 'compile']) {
      const dir = path.join(fixture, phase);
      await mkdir(dir);
      const marker = path.join(dir, 'pid');
      const condition =
        phase === 'version'
          ? '[ "$1" = "version" ]'
          : phase === 'goroot'
            ? '[ "$1" = "env" ]'
            : '[ "$1" = "build" ]';
      await writeFile(
        path.join(dir, 'go'),
        `#!/bin/sh
if ${condition}; then
  echo $$ > ${shellQuote(marker)}
  pwd > ${shellQuote(path.join(dir, 'compile-dir'))}
  while :; do sleep 1; done
fi
exec ${shellQuote(goBinary)} "$@"
`
      );
      await chmod(path.join(dir, 'go'), 0o700);
      await page.evaluate(
        ({ dir }) => {
          globalThis.__goPending = window.lingua.go.compile(
            'package main\nfunc main() {}',
            { PATH: dir + ':' + '/usr/bin:/bin' },
            undefined,
            'preparing'
          );
        },
        { dir }
      );
      const pid = Number((await waitForFile(marker)).trim());
      assert.deepEqual(await page.evaluate(() => window.lingua.go.stop('preparing')), {
        stopped: true,
      });
      const cancelled = await page.evaluate(() => globalThis.__goPending);
      assert.equal(cancelled.kind, 'stopped');
      assert.equal(cancelled.wasmBytes, undefined);
      await assertReaped(pid);
      if (phase === 'compile') {
        const compileDir = (await readFile(path.join(dir, 'compile-dir'), 'utf8')).trim();
        assert(compileDir.includes('lingua-go-'), 'Private compiler directory captured');
        await assert.rejects(access(compileDir), error => error.code === 'ENOENT');
      }
      results.push({ phase, stopped: true, processReaped: true, noArtifact: true });
    }

    const status = await page.evaluate(async token => {
      const { useLicenseStore } = await import('/src/renderer/stores/licenseStore.ts');
      return useLicenseStore.getState().setLicenseToken(token);
    }, license.token);
    assert.equal(
      status.kind,
      'active',
      `Throwaway signed license verified: ${status.reason ?? status.kind}`
    );

    for (const language of ['en', 'es']) {
      await prepareLocaleSession(page, language);
      await page.evaluate(() => {
        globalThis.__goWorkerState = { started: false, terminated: false };
        const NativeWorker = window.Worker;
        window.Worker = class extends NativeWorker {
          constructor(url, options) {
            super(url, options);
            if (!String(url).includes('go-worker')) return;
            const state = globalThis.__goWorkerState;
            this.addEventListener('message', event => {
              if (event.data.type === 'console' && event.data.args?.includes('running')) {
                state.started = true;
              }
            });
            const terminate = this.terminate.bind(this);
            this.terminate = () => {
              state.terminated = true;
              terminate();
            };
          }
        };
      });
      const source = 'package main\nimport "fmt"\nfunc main() { fmt.Println("running"); for {} }';
      await page.evaluate(async code => {
        const { useEditorStore, createDefaultTab } = await import(
          '/src/renderer/stores/editorStore.ts'
        );
        const tab = createDefaultTab('go');
        useEditorStore.getState().addTab({ ...tab, content: code });
      }, source);
      const run = page.getByTestId('action-pill-run');
      await run.click();
      await page.waitForFunction(() => globalThis.__goWorkerState.started, undefined, {
        timeout: 60000,
      });
      await run.click();
      await page.getByTestId('result-panel').locator('[data-run-status="stopped"]').waitFor();
      assert.equal(await page.evaluate(() => globalThis.__goWorkerState.terminated), true);
      const tooltip = await page
        .getByTestId('result-panel')
        .locator('[data-run-status="stopped"]')
        .getAttribute('aria-label');
      assert(tooltip && !tooltip.includes('runtime.statusPill'), 'Localized stopped status');
      results.push({ language, stoppedTooltip: tooltip });

      await captureStoppedMatrix(app, page, artifacts, language);
      await replaceActiveTabSource(page, 'package main\nfunc main() { invalid_go() }');
      await run.click();
      await page.getByTestId('result-panel').locator('[data-run-status="error"]').waitFor();
      await page.screenshot({ path: path.join(artifacts, `error-${language}.png`) });
      await replaceActiveTabSource(
        page,
        'package main\nimport "fmt"\nfunc main() { fmt.Println("go recovered") }'
      );
      await run.click();
      await page.waitForFunction(async () => {
        const { useResultStore } = await import('/src/renderer/stores/resultStore.ts');
        const result = useResultStore.getState();
        return result.runTermination?.kind === 'success' && result.fullOutput.includes('go recovered');
      });
      results.push({
        language,
        stopped: true,
        realWorkerTerminated: true,
        compileError: true,
        recovery: true,
      });
    }
  },
});

console.log(
  'Go cancellation smoke passed: probe, compile, real WASM worker, EN/ES UI error/recovery, zero console errors'
);
