import { EventEmitter } from 'node:events';
import { build } from 'esbuild';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { describe, expect, it, vi } from 'vitest';
import { runUtilityInWorker, type UtilityWorkerHandle } from '../../src/cli/runtime/utilityWorker';
import type { UtilityAdapterId } from '../../src/shared/utilities/types';
import { describeIfBundle } from './cliBundle';

function createFakeWorker() {
  const emitter = new EventEmitter();
  const terminate = vi.fn(async () => 0);
  const handle: UtilityWorkerHandle = {
    on(event: string, listener: (...args: unknown[]) => void) {
      emitter.on(event, listener);
      return handle;
    },
    terminate,
  } as unknown as UtilityWorkerHandle;
  return { emitter, handle, terminate };
}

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

  it('falls back to direct adapter execution when workerFactory returns null and rejects unknown adapters', async () => {
    const outcome = await runUtilityInWorker({
      utilityId: 'base64-encode',
      input: 'direct',
      options: {},
      workerFactory: () => null,
    });
    expect(outcome).toEqual({ ok: true, value: Buffer.from('direct').toString('base64') });

    await expect(
      runUtilityInWorker({
        utilityId: 'unknown-adapter' as UtilityAdapterId,
        input: 'x',
        options: {},
        workerFactory: () => null,
      })
    ).rejects.toThrow(/is not available/u);
  });

  it('rejects on worker error message, error event, and ignores duplicate messages after settlement', async () => {
    const first = createFakeWorker();
    const p1 = runUtilityInWorker({
      utilityId: 'base64-encode',
      input: 'x',
      options: {},
      stepTimeoutMs: 5_000,
      workerFactory: () => first.handle,
    });
    first.emitter.emit('message', { type: 'error', message: 'worker boom' });
    first.emitter.emit('message', { type: 'outcome', outcome: { ok: true, value: 'late' } });
    await expect(p1).rejects.toThrow('worker boom');
    expect(first.terminate).toHaveBeenCalledTimes(1);

    const second = createFakeWorker();
    const p2 = runUtilityInWorker({
      utilityId: 'base64-encode',
      input: 'x',
      options: {},
      stepTimeoutMs: 5_000,
      workerFactory: () => second.handle,
    });
    second.emitter.emit('error', new Error('thread crash'));
    await expect(p2).rejects.toThrow('thread crash');
    expect(second.terminate).toHaveBeenCalledTimes(1);

    const third = createFakeWorker();
    const p3 = runUtilityInWorker({
      utilityId: 'base64-encode',
      input: 'x',
      options: {},
      stepTimeoutMs: 5_000,
      workerFactory: () => third.handle,
    });
    third.emitter.emit('message', { type: 'outcome', outcome: { ok: true, value: 'first' } });
    third.emitter.emit('message', { type: 'error', message: 'ignored' });
    third.emitter.emit('exit', 1);
    await expect(p3).resolves.toEqual({ ok: true, value: 'first' });
    expect(third.terminate).toHaveBeenCalledTimes(1);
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
