/**
 * @vitest-environment jsdom
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  installGlobalErrorListeners,
  setGlobalErrorTelemetryReporter,
  type GlobalErrorTelemetryKind,
} from '@/utils/globalErrorListeners';
import { _resetCrashFingerprintsForTests, isFactoryMode, isSafeMode } from '@/utils/safeBoot';

describe('installGlobalErrorListeners', () => {
  let teardown: () => void = () => undefined;
  let reported: GlobalErrorTelemetryKind[] = [];
  let fakeNow = 1_000;

  beforeEach(() => {
    localStorage.clear();
    _resetCrashFingerprintsForTests();
    reported = [];
    fakeNow = 1_000;
    setGlobalErrorTelemetryReporter(null);
    teardown = installGlobalErrorListeners(window, kind => reported.push(kind), () => fakeNow);
  });

  afterEach(() => {
    teardown();
    setGlobalErrorTelemetryReporter(null);
    localStorage.clear();
    _resetCrashFingerprintsForTests();
  });

  it('ignores ResizeObserver loop notifications without marking safe mode or recording a crash', () => {
    window.dispatchEvent(
      new ErrorEvent('error', {
        message: 'ResizeObserver loop completed with undelivered notifications.',
      })
    );
    window.dispatchEvent(
      new ErrorEvent('error', {
        message: 'ResizeObserver loop limit exceeded',
      })
    );

    expect(isSafeMode()).toBe(false);
    expect(localStorage.getItem('lingua-safe-mode')).toBeNull();
    expect(localStorage.getItem('lingua-crash-log')).toBeNull();
    // Rate-limited within cooldown window so 60fps ResizeObserver bursts do not flood telemetry.
    expect(reported).toEqual(['resize-observer']);
  });

  it('treats unhandledrejection as telemetry only and does not trigger safe mode', () => {
    const event = new Event('unhandledrejection');
    Object.defineProperty(event, 'reason', { value: new Error('network hiccup') });
    window.dispatchEvent(event);

    expect(isSafeMode()).toBe(false);
    expect(localStorage.getItem('lingua-safe-mode')).toBeNull();
    expect(localStorage.getItem('lingua-crash-log')).toBeNull();
    expect(reported).toEqual(['unhandled-rejection']);
  });

  it('does not mark safe mode on a single uncaught error, but does on repeated failures', () => {
    window.dispatchEvent(
      new ErrorEvent('error', {
        message: 'first isolated error',
        error: new Error('first isolated error'),
      })
    );
    expect(isSafeMode()).toBe(false);

    fakeNow += 11_000;
    window.dispatchEvent(
      new ErrorEvent('error', {
        message: 'second distinct error',
        error: new Error('second distinct error'),
      })
    );
    expect(isSafeMode()).toBe(true);
    expect(isFactoryMode()).toBe(false);

    fakeNow += 11_000;
    window.dispatchEvent(
      new ErrorEvent('error', {
        message: 'third distinct error',
        error: new Error('third distinct error'),
      })
    );
    expect(isFactoryMode()).toBe(true);
    expect(reported).toEqual(['uncaught-error', 'uncaught-error', 'uncaught-error']);
  });

  it('routes events to the registered telemetry reporter when no explicit callback is passed', () => {
    teardown();
    const sink = vi.fn();
    setGlobalErrorTelemetryReporter(sink);
    teardown = installGlobalErrorListeners(window);

    window.dispatchEvent(new Event('unhandledrejection'));
    expect(sink).toHaveBeenCalledWith('unhandled-rejection');
  });
});
