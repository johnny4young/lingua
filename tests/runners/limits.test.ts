/**
 * limits.ts unit tests.
 *
 * Pin the truncation contract for the runner output caps so the
 * renderer's console / result panels never ingest unbounded
 * payloads. The helpers are pure functions; we drive them with a
 * stub translator so the assertions don't depend on the i18n
 * runtime.
 */

import { describe, expect, it } from 'vitest';
import { replaceProgressOutput as replaceProgress, sanitizeProgressOutput } from '../../src/renderer/runners/limits';

import { utf8ByteLength } from '../../src/shared/utf8';

/**
 * `String.prototype.isWellFormed` is ES2024 and the repo compiles against the
 * ES2022 libs, so the method needs a local signature to be callable here.
 */
function isWellFormed(value: string): boolean {
  return (value as unknown as { isWellFormed(): boolean }).isWellFormed();
}
import {
  MAX_CONSOLE_ENTRIES,
  MAX_RESULT_BYTES,
  MAX_STDERR_BYTES,
  appendCappedConsole,
  appendCappedOutput,
  capStderrIfOverflowing,
  createConsoleCapState,
  resolveRunnerTimeout,
  runnerStoppedResult,
  runnerTimeoutResult,
  truncateSerialized,
  type TranslateFn,
} from '@/runners/limits';
import type { ConsoleOutput } from '@/types';

const t: TranslateFn = (key, options) => {
  if (!options) return key;
  const formatted = Object.entries(options)
    .map(([k, v]) => `${k}=${String(v)}`)
    .join(',');
  return `${key}{${formatted}}`;
};

function makeEntry(text: string): ConsoleOutput {
  return { type: 'log', args: [text] };
}

describe('appendCappedConsole', () => {
  it('preserves the observation position of synthetic truncation notices', () => {
    const entries = Array.from({ length: MAX_CONSOLE_ENTRIES }, (_, captureOrder) =>
      ({ ...makeEntry('x'), captureOrder }));
    appendCappedConsole(entries, { ...makeEntry('dropped'), captureOrder: MAX_CONSOLE_ENTRIES + 1 }, 0, t);
    expect(entries.at(-1)).toMatchObject({ captureOrder: MAX_CONSOLE_ENTRIES + 1, args: ['runner.truncated.console'] });
    const stderr: ConsoleOutput[] = [{ type: 'error', args: ['x'.repeat(MAX_STDERR_BYTES + 1)], captureOrder: 7 }];
    expect(capStderrIfOverflowing(stderr, t)).toBe(true);
    expect(stderr).toEqual([{ type: 'error', args: ['runner.truncated.stderr'], captureOrder: 7 }]);
  });

  it('appends entries below the budget without altering them', () => {
    const entries: ConsoleOutput[] = [];
    let dropped = 0;
    for (let i = 0; i < 5; i += 1) {
      dropped = appendCappedConsole(entries, makeEntry(`line-${i}`), dropped, t);
    }
    expect(entries).toHaveLength(5);
    expect(dropped).toBe(0);
  });

  it('emits a single localized truncation notice once the cap is hit', () => {
    const entries: ConsoleOutput[] = [];
    let dropped = 0;
    for (let i = 0; i < MAX_CONSOLE_ENTRIES + 5; i += 1) {
      dropped = appendCappedConsole(entries, makeEntry('x'), dropped, t);
    }
    // MAX entries total, with the final retained slot converted
    // into the synthetic notice.
    expect(entries).toHaveLength(MAX_CONSOLE_ENTRIES);
    expect(entries[MAX_CONSOLE_ENTRIES - 1]?.type).toBe('warn');
    // Notice key has no interpolation (binary signal), so the stub
    // returns the bare key.
    expect(entries[MAX_CONSOLE_ENTRIES - 1]?.args[0]).toBe(
      'runner.truncated.console'
    );
    expect(dropped).toBe(5);
  });
});

describe('appendCappedOutput', () => {
  it('streams kept entries, the console notice once, and nothing after', () => {
    const collected = { stdout: [] as ConsoleOutput[], stderr: [] as ConsoleOutput[] };
    const caps = createConsoleCapState();
    const live: ConsoleOutput[] = [];
    for (let i = 0; i < MAX_CONSOLE_ENTRIES + 5; i += 1) {
      const entry = appendCappedOutput(collected, caps, makeEntry(`line-${i}`), false, t);
      if (entry) live.push(entry);
    }
    expect(live).toHaveLength(MAX_CONSOLE_ENTRIES + 1);
    expect(live.at(-1)).toBe(collected.stdout[MAX_CONSOLE_ENTRIES - 1]);
    expect(live.at(-1)?.args).toEqual(['runner.truncated.console']);
  });

  it('streams the stderr byte notice in place of the oversized entry, then stops', () => {
    const collected = { stdout: [] as ConsoleOutput[], stderr: [] as ConsoleOutput[] };
    const caps = createConsoleCapState();
    const error = (text: string): ConsoleOutput => ({ type: 'error', args: [text] });
    expect(appendCappedOutput(collected, caps, error('before'), true, t)?.args).toEqual(['before']);
    const notice = appendCappedOutput(collected, caps, error('x'.repeat(MAX_STDERR_BYTES)), true, t);
    expect(notice).toBe(collected.stderr[0]);
    expect(notice?.args).toEqual(['runner.truncated.stderr']);
    expect(appendCappedOutput(collected, caps, error('after'), true, t)).toBeNull();
    expect(collected.stderr).toHaveLength(1);
  });
});

describe('capStderrIfOverflowing', () => {
  it('returns false when total stderr fits in the budget', () => {
    const stderr: ConsoleOutput[] = [
      { type: 'error', args: ['short'] },
    ];
    expect(capStderrIfOverflowing(stderr, t)).toBe(false);
    expect(stderr).toHaveLength(1);
  });

  it('replaces stderr with a single truncation notice once overflowed', () => {
    const huge = 'x'.repeat(MAX_STDERR_BYTES + 1);
    const stderr: ConsoleOutput[] = [{ type: 'error', args: [huge] }];
    expect(capStderrIfOverflowing(stderr, t)).toBe(true);
    expect(stderr).toEqual([
      { type: 'error', args: ['runner.truncated.stderr'] },
    ]);
  });
});

describe('truncateSerialized', () => {
  it.each([
    ['exact-cap ASCII', 'm'.repeat(MAX_RESULT_BYTES)],
    ['over-cap ASCII', 'm'.repeat(MAX_RESULT_BYTES + 1)],
    ['over-cap multibyte', '日'.repeat(MAX_RESULT_BYTES)],
    ['mixed surrogate boundary', 'a'.repeat(MAX_RESULT_BYTES - 3) + '😀'],
  ])('bounds an oversized value with a %s marker', (_name, marker) => {
    const value = 'x'.repeat(MAX_RESULT_BYTES + 1);
    const result = truncateSerialized(value, marker);
    expect(utf8ByteLength(result)).toBeLessThanOrEqual(MAX_RESULT_BYTES);
    expect(isWellFormed(result)).toBe(true);
    expect(result).not.toContain('\uFFFD');
  });

  it('allows a zero payload budget when the marker fills the cap', () => {
    const marker = 'm'.repeat(MAX_RESULT_BYTES);
    expect(truncateSerialized('x'.repeat(MAX_RESULT_BYTES + 1), marker)).toBe(marker);
  });

  it('does not append an oversized marker to an in-budget value', () => {
    const value = '😀'.repeat(MAX_RESULT_BYTES / 4);
    expect(truncateSerialized(value, 'm'.repeat(MAX_RESULT_BYTES + 1))).toBe(value);
  });

  it('returns the input unchanged when under the cap', () => {
    expect(truncateSerialized('hello', '… [trunc]')).toBe('hello');
  });

  it('appends the marker when the value exceeds MAX_RESULT_BYTES', () => {
    const marker = '… [result truncated]';
    const value = 'x'.repeat(MAX_RESULT_BYTES + 100);
    const truncated = truncateSerialized(value, marker);
    expect(truncated.endsWith(marker)).toBe(true);
    expect(utf8ByteLength(truncated)).toBe(MAX_RESULT_BYTES);
  });

  it('caps multibyte results by UTF-8 bytes, not UTF-16 units', () => {
    // Each 日 is one code unit but three bytes: slicing by .length let this
    // payload through at three times the byte cap.
    const marker = '… [result truncated]';
    const value = '日'.repeat(MAX_RESULT_BYTES);
    const truncated = truncateSerialized(value, marker);
    expect(truncated.endsWith(marker)).toBe(true);
    expect(utf8ByteLength(truncated)).toBeLessThanOrEqual(MAX_RESULT_BYTES);
    expect(utf8ByteLength(truncated)).toBeGreaterThan(MAX_RESULT_BYTES - 4);
  });

  it('never ends the kept payload on a lone surrogate', () => {
    const marker = '…';
    const value = '😀'.repeat(MAX_RESULT_BYTES);
    const truncated = truncateSerialized(value, marker);
    const kept = truncated.slice(0, -marker.length);
    const last = kept.charCodeAt(kept.length - 1);
    expect(last >= 0xd800 && last <= 0xdbff).toBe(false);
    expect(utf8ByteLength(truncated)).toBeLessThanOrEqual(MAX_RESULT_BYTES);
  });
});

describe('runnerTimeoutResult', () => {
  it('builds a deterministic timeout-shaped ExecutionResult with translated copy', () => {
    const stdout: ConsoleOutput[] = [{ type: 'log', args: ['before stall'] }];
    const stderr: ConsoleOutput[] = [];
    // The timeout result appends the
    // "open Settings" hint when the run used a Settings-driven
    // preset (not an explicit caller override). The 4th arg is
    // omitted here, which is treated like the preset path.
    const result = runnerTimeoutResult(3_000, t, { stdout, stderr });
    expect(result.error?.message).toBe(
      'runner.timeout.message{seconds=3} runtime.timeout.hint.openSettings'
    );
    expect(result.executionTime).toBe(3_000);
    expect(result.stdout).toBe(stdout);
    expect(result.stderr).toBe(stderr);
    expect(result.result).toBeUndefined();
    // Explicit kind + duration carried on the
    // result so the renderer pill self-gates without regex.
    expect(result.kind).toBe('timeout');
    expect(result.timeoutMs).toBe(3_000);
  });

  it('rounds sub-second timeouts up to a 1-second floor for display', () => {
    const result = runnerTimeoutResult(250, t, { stdout: [], stderr: [] });
    expect(result.error?.message).toBe(
      'runner.timeout.message{seconds=1} runtime.timeout.hint.openSettings'
    );
  });

  it('drops the Settings hint when the run used an explicit override', () => {
    const result = runnerTimeoutResult(
      90_000,
      t,
      { stdout: [], stderr: [] },
      'override'
    );
    // No hint suffix when the run was driven by an explicit
    // caller-supplied timeout (one-shot extended, magic-comment).
    expect(result.error?.message).toBe('runner.timeout.message{seconds=90}');
    expect(result.timeoutPreset).toBe('override');
  });
});

describe('runnerStoppedResult', () => {
  it('marks user-stopped executions as cancelled, not successful', () => {
    const result = runnerStoppedResult(t, { stdout: [], stderr: [] });
    expect(result.cancelled).toBe(true);
    expect(result.error?.message).toBe('runner.stopped.message');
    expect(result.executionTime).toBe(0);
  });
});

describe('progress outputs', () => {
  it('replaces the earlier output of the same bar and keeps its capture order', () => {
    const bar = (value: number, captureOrder: number) => ({ type: 'log' as const, args: [`${value}`], captureOrder, payload: [{ kind: 'progress' as const, id: 'r:1', label: '', value }] });
    const entries = [{ type: 'log' as const, args: ['a'], captureOrder: 0 }, bar(0, 1)];
    expect(replaceProgress(entries, bar(0.5, 7))).toMatchObject({ captureOrder: 1, args: ['0.5'] });
    expect(entries).toHaveLength(2);
    expect(entries[1]).toMatchObject({ captureOrder: 1, args: ['0.5'] });
    expect(replaceProgress(entries, { type: 'log', args: ['plain'] })).toBeNull();
    expect(replaceProgress(entries, { ...bar(0, 9), payload: [{ kind: 'progress', id: 'r:2', label: '', value: 0 }] })).toBeNull();
  });

  it('rebuilds progress payloads and strips ones from another run', () => {
    const forged = { type: 'log' as const, args: ['x'], line: 2, payload: [{ kind: 'progress', id: 'other:1', label: 'x', value: 1 }] } as never;
    expect(sanitizeProgressOutput(forged, 'run')).toEqual({ type: 'log', args: ['x'], line: 2 });
    const odd = { type: 'log' as const, args: ['x'], payload: [{ kind: 'progress', id: 'run:1', label: { a: 1 }, value: 9, text: 3 }] } as never;
    expect(sanitizeProgressOutput(odd, 'run').payload).toEqual([{ kind: 'progress', id: 'run:1', label: '[object Object]', value: 1, text: '3' }]);
    const plain = { type: 'log' as const, args: ['p'] };
    expect(sanitizeProgressOutput(plain, 'run')).toBe(plain);
  });
});

describe('resolveRunnerTimeout', () => {
  it('honors finite non-negative numeric overrides, normalizes -0, and caps above 32-bit setTimeout limit', () => {
    expect(resolveRunnerTimeout('javascript', 45_000, { javascript: 'quick' })).toEqual({
      timeoutMs: 45_000,
      timeoutPreset: 'override',
    });
    const zeroResult = resolveRunnerTimeout('python', -0, { python: 'extended' });
    expect(zeroResult).toEqual({ timeoutMs: 0, timeoutPreset: 'override' });
    expect(Object.is(zeroResult.timeoutMs, 0)).toBe(true);

    expect(resolveRunnerTimeout('javascript', 2_147_483_648, undefined)).toEqual({
      timeoutMs: 2_147_483_647,
      timeoutPreset: 'override',
    });
    expect(resolveRunnerTimeout('javascript', Number.MAX_SAFE_INTEGER, undefined)).toEqual({
      timeoutMs: 2_147_483_647,
      timeoutPreset: 'override',
    });
  });

  it('rejects malformed non-finite, negative, or non-numeric overrides and falls back to the language preset', () => {
    for (const bad of [
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      -1,
      null as unknown as number,
      '5000' as unknown as number,
    ]) {
      expect(resolveRunnerTimeout('javascript', bad, { javascript: 'quick' })).toEqual({
        timeoutMs: 5_000,
        timeoutPreset: 'quick',
      });
      expect(resolveRunnerTimeout('python', bad, undefined)).toEqual({
        timeoutMs: 120_000,
        timeoutPreset: 'long',
      });
    }
  });

  it('resolves explicit presets, partial maps, unknown/prototype languages, and invalid persisted values', () => {
    expect(resolveRunnerTimeout('javascript', undefined, { javascript: 'quick' })).toEqual({
      timeoutMs: 5_000,
      timeoutPreset: 'quick',
    });
    expect(resolveRunnerTimeout('typescript', undefined, { typescript: 'extended' })).toEqual({
      timeoutMs: 300_000,
      timeoutPreset: 'extended',
    });
    expect(resolveRunnerTimeout('python', undefined, { javascript: 'quick' })).toEqual({
      timeoutMs: 120_000,
      timeoutPreset: 'long',
    });
    expect(resolveRunnerTimeout('javascript', undefined, { javascript: undefined })).toEqual({
      timeoutMs: 30_000,
      timeoutPreset: 'normal',
    });
    for (const language of ['javascript', 'typescript', 'go', 'ruby', 'rust', 'unknown', 'toString']) {
      expect(resolveRunnerTimeout(language, undefined, {})).toEqual({
        timeoutMs: 30_000,
        timeoutPreset: 'normal',
      });
    }
    const corrupt = { python: 'corrupt-preset', go: 'bogus' } as unknown as Record<
      string,
      'quick' | 'normal' | 'long' | 'extended' | undefined
    >;
    expect(resolveRunnerTimeout('python', undefined, corrupt)).toEqual({
      timeoutMs: 120_000,
      timeoutPreset: 'long',
    });
    expect(resolveRunnerTimeout('go', undefined, corrupt)).toEqual({
      timeoutMs: 30_000,
      timeoutPreset: 'normal',
    });
  });
});
