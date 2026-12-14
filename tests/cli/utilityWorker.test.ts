import { build } from 'esbuild';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { describe, expect, it } from 'vitest';
import { runUtilityInWorker } from '../../src/cli/runtime/utilityWorker';
import { describeIfBundle } from './cliBundle';

describe('CLI utility worker_threads execution', () => {
  it('terminates a real catastrophic regex in the real bundled utility worker on timeout', async () => {
    const workerBuild = await build({
      entryPoints: [path.resolve(__dirname, '../../src/cli/runtime/utilityWorkerEntry.ts')],
      bundle: true,
      format: 'cjs',
      platform: 'node',
      target: 'node26',
      minify: true,
      write: false,
      external: [],
      logLevel: 'silent',
    });
    const workerCode = workerBuild.outputFiles?.[0]?.text;
    expect(workerCode).toBeTruthy();

    const started = Date.now();
    const outcome = await runUtilityInWorker({
      utilityId: 'regex-replace',
      input: `${'a'.repeat(35)}!`,
      options: { pattern: '(a+)+$', replacement: 'x', flags: '' },
      stepTimeoutMs: 120,
      stallGraceMs: 60,
      workerFactory: (input) => new Worker(workerCode!, { eval: true, workerData: input }),
    });

    const elapsed = Date.now() - started;
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.reason).toBe('timeout');
      expect(outcome.detail).toContain('120 ms');
    }
    expect(elapsed).toBeLessThan(3_000);
  });

  it('rejects immediately if a worker exits cleanly without posting an outcome', async () => {
    await expect(
      runUtilityInWorker({
        utilityId: 'base64-encode',
        input: 'hi',
        options: {},
        stepTimeoutMs: 5_000,
        workerFactory: () => new Worker('process.exit(0);', { eval: true }),
      })
    ).rejects.toThrow(/exited before producing a result/u);
  });

  describeIfBundle('bundled dist/cli/lingua.cjs worker execution', () => {
    it('executes utilities through the real bundled dist/cli/lingua.cjs worker thread', () => {
      const bundlePath = path.resolve(__dirname, '../../dist/cli/lingua.cjs');
      const result = spawnSync(
        process.execPath,
        [bundlePath, 'utility', 'base64-encode', '--json'],
        { input: 'hello worker', encoding: 'utf8', timeout: 10_000 }
      );
      expect(result.status).toBe(0);
      expect(JSON.parse(result.stdout)).toEqual({
        ok: true,
        value: Buffer.from('hello worker').toString('base64'),
      });
    });
  });
});
