#!/usr/bin/env node
// Real Rust compiler, IPC and UI; disposable signed license and profile, no execution stubs.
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

const rustc = execFileSync('which', ['rustc'], { encoding: 'utf8' }).trim();

await runCancellationSmoke({
  slug: 'rust-cancellation',
  port: 5188,
  issuedTo: 'rust-smoke@local',
  harnessDescription:
    'Playwright Electron; actual rustc, main/preload and run/stop UI; disposable signed Pro token',
  onStopPreparing: page => page.evaluate(() => window.lingua.rust.stop('preparing')),
  async runBody({ app, page, fixture, artifacts, license, results }) {
    for (const phase of ['probe', 'compile']) {
      const dir = path.join(fixture, phase);
      await mkdir(dir);
      const marker = path.join(dir, 'pid');
      const unexpected = path.join(dir, 'must-not-run');
      const condition = phase === 'probe' ? '[ "$1" = "--version" ]' : '[ "$1" != "--version" ]';
      await writeFile(
        path.join(dir, 'rustc'),
        `#!/bin/sh
if ${condition}; then
  echo $$ > ${shellQuote(marker)}
  printf '%s' "$3" > ${shellQuote(path.join(dir, 'source-path'))}
  while :; do sleep 1; done
fi
exec ${shellQuote(rustc)} "$@"
`
      );
      await chmod(path.join(dir, 'rustc'), 0o700);
      await page.evaluate(
        ({ dir, unexpected }) => {
          globalThis.__rustPending = window.lingua.rust.run(
            `fn main() { std::fs::write(${JSON.stringify(unexpected)}, "UNEXPECTED").unwrap(); }`,
            { PATH: dir + ':' + '/usr/bin:/bin' },
            undefined,
            'preparing'
          );
        },
        { dir, unexpected }
      );
      const pid = Number((await waitForFile(marker)).trim());
      assert.deepEqual(await page.evaluate(() => window.lingua.rust.stop('preparing')), {
        stopped: true,
      });
      assert.equal((await page.evaluate(() => globalThis.__rustPending)).kind, 'stopped');
      await assertReaped(pid);
      await assert.rejects(access(unexpected), error => error.code === 'ENOENT');
      if (phase === 'compile') {
        const sourceFile = await readFile(path.join(dir, 'source-path'), 'utf8');
        assert(sourceFile.includes('lingua-rust-'), 'Private compiler directory captured');
        await assert.rejects(access(path.dirname(sourceFile)), error => error.code === 'ENOENT');
      }
      results.push({ phase, stopped: true, processReaped: true, noUserEffect: true });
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
      const marker = path.join(fixture, `runtime-${language}.pid`);
      const source = `fn main() { std::fs::write(${JSON.stringify(marker)}, std::process::id().to_string()).unwrap(); loop { std::thread::sleep(std::time::Duration::from_millis(50)); } }`;
      await page.evaluate(async code => {
        const { useEditorStore, createDefaultTab } = await import(
          '/src/renderer/stores/editorStore.ts'
        );
        const tab = createDefaultTab('rust');
        useEditorStore.getState().addTab({ ...tab, content: code });
      }, source);
      const run = page.getByTestId('action-pill-run');
      await run.click();
      const pid = Number((await waitForFile(marker)).trim());
      await run.click();
      await page.getByTestId('result-panel').locator('[data-run-status="stopped"]').waitFor();
      await assertReaped(pid);
      const tooltip = await page
        .getByTestId('result-panel')
        .locator('[data-run-status="stopped"]')
        .getAttribute('aria-label');
      assert(tooltip && !tooltip.includes('runtime.statusPill'), 'Localized stopped status');
      results.push({ language, stoppedTooltip: tooltip });

      await captureStoppedMatrix(app, page, artifacts, language);
      await replaceActiveTabSource(page, 'fn main() { invalid_rust(); }');
      await run.click();
      await page.getByTestId('result-panel').locator('[data-run-status="error"]').waitFor();
      await page.screenshot({ path: path.join(artifacts, `error-${language}.png`) });
      await replaceActiveTabSource(page, 'fn main() { println!("rust recovered"); }');
      await run.click();
      await page.waitForFunction(async () => {
        const { useResultStore } = await import('/src/renderer/stores/resultStore.ts');
        const result = useResultStore.getState();
        return (
          result.runTermination?.kind === 'success' && result.fullOutput.includes('rust recovered')
        );
      });
      results.push({
        language,
        stopped: true,
        realPidReaped: true,
        compileError: true,
        recovery: true,
      });
    }
  },
});

console.log(
  'Rust cancellation smoke passed: probe, compile, real binary, EN/ES UI error/recovery, zero console errors'
);
