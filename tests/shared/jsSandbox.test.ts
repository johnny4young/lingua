import { describe, expect, it, vi } from 'vitest';
import {
  isOutOfMemoryGoneDetails,
  JS_SANDBOX_PORT_MESSAGE_TYPE,
  onMessagePortClose,
} from '../../src/shared/jsSandbox';

describe('isOutOfMemoryGoneDetails', () => {
  it('classifies explicit oom reason as out of memory', () => {
    expect(isOutOfMemoryGoneDetails({ reason: 'oom', exitCode: 0 })).toBe(true);
    expect(isOutOfMemoryGoneDetails({ reason: 'oom', exitCode: 1 })).toBe(true);
  });

  it.each([4, 5, 6, 132, 133, 134])(
    'classifies POSIX crash exit code %i as likely out of memory',
    (exitCode) => {
      expect(isOutOfMemoryGoneDetails({ reason: 'crashed', exitCode })).toBe(true);
    }
  );

  it.each([-536870904, 3758096392, -2147483645, 2147483651])(
    'classifies Windows V8 OOM / breakpoint crash exit code %i as likely out of memory',
    (exitCode) => {
      expect(isOutOfMemoryGoneDetails({ reason: 'crashed', exitCode })).toBe(true);
    }
  );

  it.each([
    { reason: 'clean-exit', exitCode: 0 },
    { reason: 'killed', exitCode: 9 },
    { reason: 'killed', exitCode: 137 },
    { reason: 'crashed', exitCode: -1073741819 }, // 0xC0000005 STATUS_ACCESS_VIOLATION
    { reason: 'crashed', exitCode: 0xc0000005 },
    { reason: 'crashed', exitCode: 0xc0000006 },
    { reason: 'crashed', exitCode: 1 },
    { reason: 'abnormal-exit', exitCode: 5 },
    { reason: 'launch-failed', exitCode: 5 },
  ])('does not misclassify $reason (exitCode=$exitCode) as out of memory', (details) => {
    expect(isOutOfMemoryGoneDetails(details)).toBe(false);
  });
});

describe('onMessagePortClose', () => {
  it('subscribes to and unsubscribes from close events on a MessagePort', () => {
    const target = new EventTarget();
    const port = target as unknown as MessagePort;
    const listener = vi.fn();

    const dispose = onMessagePortClose(port, listener);
    target.dispatchEvent(new Event('close'));
    expect(listener).toHaveBeenCalledTimes(1);

    dispose();
    target.dispatchEvent(new Event('close'));
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it('exports the port handoff message type constant', () => {
    expect(JS_SANDBOX_PORT_MESSAGE_TYPE).toBe('lingua:js-sandbox-port');
  });
});
