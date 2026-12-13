/**
 * @vitest-environment jsdom
 */

import { afterEach, describe, expect, it } from 'vitest';
import { safeLocalStorage } from '@/stores/persistence/safeLocalStorage';

describe('safeLocalStorage', () => {
  const originalSetItem = Storage.prototype.setItem;
  const originalGetItem = Storage.prototype.getItem;
  const originalRemoveItem = Storage.prototype.removeItem;
  const originalLocalStorageDesc = Object.getOwnPropertyDescriptor(window, 'localStorage');

  afterEach(() => {
    if (originalLocalStorageDesc) {
      Object.defineProperty(window, 'localStorage', originalLocalStorageDesc);
    }
    Storage.prototype.setItem = originalSetItem;
    Storage.prototype.getItem = originalGetItem;
    Storage.prototype.removeItem = originalRemoveItem;
    localStorage.clear();
  });

  it('swallows QuotaExceededError on setItem without throwing', () => {
    Storage.prototype.setItem = () => {
      throw new DOMException('Quota exceeded', 'QuotaExceededError');
    };
    expect(() => safeLocalStorage.setItem('lingua-session', '{"large":true}')).not.toThrow();
  });

  it('swallows SecurityError on getItem and removeItem', () => {
    Storage.prototype.getItem = () => {
      throw new DOMException('Access denied', 'SecurityError');
    };
    Storage.prototype.removeItem = () => {
      throw new DOMException('Access denied', 'SecurityError');
    };
    expect(safeLocalStorage.getItem('lingua-session')).toBeNull();
    expect(() => safeLocalStorage.removeItem('lingua-session')).not.toThrow();
  });

  it('swallows SecurityError when the window.localStorage getter itself throws', () => {
    Object.defineProperty(window, 'localStorage', {
      configurable: true,
      get() {
        throw new DOMException('Blocked by sandbox', 'SecurityError');
      },
    });
    expect(safeLocalStorage.getItem('lingua-session')).toBeNull();
    expect(() => safeLocalStorage.setItem('lingua-session', '{}')).not.toThrow();
    expect(() => safeLocalStorage.removeItem('lingua-session')).not.toThrow();
  });
});
