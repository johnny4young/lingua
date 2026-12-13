/** @vitest-environment node */
import { describe, expect, it } from 'vitest';
import { keepLatestTransient } from '../../src/renderer/stores/persistence/keepLatestTransient';
import { capturedExecutionErrors, executionKind, primaryExecutionError } from '../../src/renderer/utils/executionOutcome';
import { formatBinarySize } from '../../src/renderer/utils/formatSize';
import { webExecutionBoundary } from '../../src/renderer/utils/runtimeModeSupport';

describe('formatBinarySize', () => {
  it.each([
    [0, '0 B'],
    [1023, '1023 B'],
    [1024, '1.0 KiB'],
    [5734, '5.6 KiB'],
    [1024 * 1024, '1.00 MiB'],
    [-1, '0 B'],
    [Number.NaN, '0 B'],
  ])('%s -> %s', (bytes, expected) => expect(formatBinarySize(bytes)).toBe(expected));
});

describe('execution outcome', () => {
  const failedLine = { line: 3, value: 'boom', isError: true, error: { name: 'TypeError' } };

  it('puts deadlines and stops ahead of errors already captured', () => {
    expect(executionKind({ kind: 'timeout', error: { message: 'x' } } as never)).toBe('timeout');
    expect(executionKind({ cancelled: true, error: { message: 'x' } } as never)).toBe('stopped');
    expect(executionKind({ kind: 'stopped' } as never)).toBe('stopped');
  });

  it('counts a captured expression failure as an error, not a success', () => {
    expect(executionKind({ magicResults: [failedLine] } as never)).toBe('error');
    expect(executionKind({ magicResults: [{ line: 1, value: '2' }] } as never)).toBe('success');
    expect(executionKind({} as never)).toBe('success');
  });

  it('prefers the thrown error and falls back to the first captured one', () => {
    const thrown = { message: 'thrown' };
    expect(primaryExecutionError({ error: thrown, magicResults: [failedLine] } as never)).toBe(thrown);
    expect(primaryExecutionError({ magicResults: [failedLine] } as never)).toEqual({
      line: 3,
      name: 'TypeError',
      message: 'boom',
    });
    expect(primaryExecutionError({} as never)).toBeNull();
    expect(capturedExecutionErrors({ magicResults: [{ line: 1, value: '2' }] } as never)).toEqual([]);
  });
});

describe('keepLatestTransient', () => {
  const isTransient = (response: { transient?: boolean }) => response.transient === true;

  it('keeps the newest unsaved response of an owner that still exists', () => {
    const timeout = { id: 't', transient: true };
    const live = { req: [timeout, { id: 'old' }], gone: [{ id: 'g', transient: true }] };
    const next = { req: [{ id: 'stored' }], other: [{ id: 'o' }] };
    expect(keepLatestTransient(live, next, id => id !== 'gone', isTransient)).toEqual({
      req: [timeout, { id: 'stored' }],
      other: [{ id: 'o' }],
    });
  });

  it('takes storage as is when the newest response was saved', () => {
    const next = { req: [{ id: 'stored' }] };
    expect(keepLatestTransient({ req: [{ id: 'saved' }] }, next, () => true, isTransient)).toEqual(next);
  });
});

describe('webExecutionBoundary', () => {
  it('never blocks the desktop shell', () => {
    expect(webExecutionBoundary('go', 'node', false)).toBeNull();
  });

  it('names what the web shell cannot run', () => {
    expect(webExecutionBoundary('go', undefined, true)).toBe('language');
    expect(webExecutionBoundary('javascript', 'node', true)).toBe('runtime');
    expect(webExecutionBoundary('javascript', 'worker', true)).toBeNull();
    expect(webExecutionBoundary('python', undefined, true)).toBeNull();
  });
});
