import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  clearVaultSecrets,
  getSecretVault,
  writeSecret,
  writeSecretVerified,
} from '../../src/renderer/services/secretVault';
import {
  AI_API_KEY_SECRET_ID,
  HTTP_ENV_SECRET_PREFIX,
  type SecretVaultBridge,
} from '../../src/shared/secretVault';

function createMemoryVault(): {
  vault: SecretVaultBridge;
  store: Map<string, string>;
} {
  const store = new Map<string, string>();
  const vault: SecretVaultBridge = {
    status: vi.fn(async () => ({ mode: 'encrypted' as const })),
    get: vi.fn(async (id: string) => store.get(id) ?? null),
    set: vi.fn(async (id: string, value: string) => {
      store.set(id, value);
      return { ok: true as const, mode: 'encrypted' as const };
    }),
    delete: vi.fn(async (id: string) => {
      store.delete(id);
      return { ok: true as const };
    }),
    list: vi.fn(async (prefix?: string) =>
      [...store.keys()].filter(key => !prefix || key.startsWith(prefix))
    ),
  };
  return { vault, store };
}

describe('secretVault renderer service', () => {
  const originalLingua = window.lingua;

  afterEach(() => {
    (window as unknown as { lingua: typeof window.lingua }).lingua = originalLingua;
  });

  it('serializes rapid writes per key so the final value wins and rejections do not poison later writes', async () => {
    const order: string[] = [];
    let releaseFirst!: () => void;
    let firstCall = true;
    const vault: SecretVaultBridge = {
      status: vi.fn(async () => ({ mode: 'encrypted' as const })),
      get: vi.fn(async () => null),
      set: vi.fn(async (_id: string, value: string) => {
        if (firstCall) {
          firstCall = false;
          await new Promise<void>(resolve => {
            releaseFirst = resolve;
          });
          order.push(`reject:${value}`);
          throw new Error('vault busy');
        }
        order.push(`set:${value}`);
        return { ok: true as const, mode: 'encrypted' as const };
      }),
      delete: vi.fn(async () => {
        order.push('delete');
        return { ok: true };
      }),
      list: vi.fn(async () => []),
    };

    const p1 = writeSecret(vault, 'k1', 'first');
    const p2 = writeSecret(vault, 'k1', 'second');
    const p3 = writeSecret(vault, 'k1', '');

    await Promise.resolve();
    releaseFirst();
    const results = await Promise.all([p1, p2, p3]);
    expect(results).toEqual([false, true, true]);
    expect(order).toEqual(['reject:first', 'set:second', 'delete']);
  });

  it('verifies read-back in writeSecretVerified and returns false on mismatch or read failure', async () => {
    const { vault } = createMemoryVault();
    expect(await writeSecretVerified(vault, 'api-key', 'secret-123')).toBe(true);

    const mismatchedVault: SecretVaultBridge = {
      ...vault,
      get: vi.fn(async () => 'different-value'),
    };
    expect(await writeSecretVerified(mismatchedVault, 'api-key', 'secret-123')).toBe(false);

    const throwingReadVault: SecretVaultBridge = {
      ...vault,
      get: vi.fn(async () => {
        throw new Error('keychain locked');
      }),
    };
    expect(await writeSecretVerified(throwingReadVault, 'api-key', 'secret-123')).toBe(false);
  });

  it('deletes the AI key and all HTTP env secrets in clearVaultSecrets while tolerating partial errors', async () => {
    const { vault, store } = createMemoryVault();
    store.set(AI_API_KEY_SECRET_ID, 'ai-secret');
    store.set(`${HTTP_ENV_SECRET_PREFIX}prod:token`, 'http-secret-1');
    store.set(`${HTTP_ENV_SECRET_PREFIX}staging:key`, 'http-secret-2');
    store.set('unrelated-secret', 'keep-me');

    const baseDelete = vault.delete;
    vault.delete = vi.fn(async (id: string) => {
      if (id === `${HTTP_ENV_SECRET_PREFIX}staging:key`) {
        throw new Error('transient failure');
      }
      return baseDelete(id);
    });

    (window as unknown as { lingua: unknown }).lingua = { secrets: vault };
    expect(getSecretVault()).toBe(vault);

    await clearVaultSecrets();
    expect(store.has(AI_API_KEY_SECRET_ID)).toBe(false);
    expect(store.has(`${HTTP_ENV_SECRET_PREFIX}prod:token`)).toBe(false);
    expect(store.get('unrelated-secret')).toBe('keep-me');
  });
});
