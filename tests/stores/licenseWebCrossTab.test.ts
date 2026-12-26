import { describe, expect, it } from 'vitest';
import { createWebStore } from '../../src/renderer/stores/licenseWebStore';
import { FREE_STATUS } from '../../src/renderer/stores/licenseTypes';

describe('licenseWebStore cross-tab clear and removal sync', () => {
  it('clears in-memory token and status when another tab removes lingua-license', async () => {
    const store = createWebStore();
    store.setState({
      token: 'fake.pro.token',
      status: { ...FREE_STATUS, valid: true, tier: 'pro' },
      lastVerifiedAt: 123456,
    });

    window.dispatchEvent(
      new StorageEvent('storage', {
        key: 'lingua-license',
        oldValue: '{"state":{"token":"fake.pro.token"}}',
        newValue: null,
      })
    );
    await Promise.resolve();

    expect(store.getState().token).toBeNull();
    expect(store.getState().status).toEqual(FREE_STATUS);
    expect(store.getState().lastVerifiedAt).toBeNull();
  });

  it('clears in-memory token and status when another tab runs localStorage.clear()', async () => {
    const store = createWebStore();
    store.setState({
      token: 'fake.pro.token',
      status: { ...FREE_STATUS, valid: true, tier: 'pro' },
      lastVerifiedAt: 123456,
    });

    window.dispatchEvent(
      new StorageEvent('storage', {
        key: null,
        oldValue: null,
        newValue: null,
      })
    );
    await Promise.resolve();

    expect(store.getState().token).toBeNull();
    expect(store.getState().status).toEqual(FREE_STATUS);
    expect(store.getState().lastVerifiedAt).toBeNull();
  });
});
