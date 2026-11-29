import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SecretVaultBridge, SecretWriteResult } from '../../src/shared/secretVault';

interface FakeVault extends SecretVaultBridge {
  readonly values: Map<string, string>;
  failWrites: boolean;
  failDeletes: boolean;
  mode: 'encrypted' | 'session';
}

function fakeVault(): FakeVault {
  const values = new Map<string, string>();
  const vault: FakeVault = {
    values,
    failWrites: false,
    failDeletes: false,
    mode: 'encrypted',
    status: async () => ({ mode: vault.mode }),
    set: async (id, value): Promise<SecretWriteResult> => {
      if (vault.failWrites) return { ok: false, reason: 'write-failed' };
      values.set(id, value);
      return { ok: true, mode: 'encrypted' };
    },
    get: async (id) => values.get(id) ?? null,
    delete: async (id) => {
      if (vault.failDeletes) return { ok: false };
      values.delete(id);
      return { ok: true };
    },
    list: async (prefix) => [...values.keys()].filter((id) => id.startsWith(prefix)),
  };
  return vault;
}

let vault: FakeVault;
const lingua = window as unknown as { lingua?: { secrets?: SecretVaultBridge } };
const originalLingua = lingua.lingua;

function persisted(key: string): Record<string, unknown> {
  return JSON.parse(localStorage.getItem(key) ?? '{}').state ?? {};
}

async function bootAiStore() {
  vi.resetModules();
  return import('../../src/renderer/stores/aiConfigStore');
}

let lastToolStoreReset: ((options?: { detach?: boolean }) => void) | null = null;

async function bootToolStore() {
  lastToolStoreReset?.({ detach: true });
  lastToolStoreReset = null;
  vi.resetModules();
  const mod = await import('../../src/renderer/stores/workspaceToolStore');
  lastToolStoreReset = mod.resetWorkspaceToolStoreForTests;
  return mod;
}

beforeEach(() => {
  localStorage.clear();
  vault = fakeVault();
  lingua.lingua = { ...(originalLingua ?? {}), secrets: vault };
});

afterEach(() => {
  lastToolStoreReset?.({ detach: true });
  lastToolStoreReset = null;
  lingua.lingua = originalLingua;
  localStorage.clear();
});

describe('lingua-ai v1 upgrade', () => {
  it('keeps the vault marker when the vault is not ready on the upgrade boot', async () => {
    vault.mode = 'session';
    vault.values.set('ai.api-key', 'sk-in-vault');
    localStorage.setItem(
      'lingua-ai',
      JSON.stringify({ state: { endpoint: 'https://api.example.com/v1', apiKeyInVault: true, model: 'gpt' }, version: 1 })
    );
    const { syncAiKeyWithVault } = await bootAiStore();
    await syncAiKeyWithVault();
    expect(persisted('lingua-ai')).toMatchObject({ mode: 'remote', apiKeyInVault: true });
    expect(persisted('lingua-ai')).not.toHaveProperty('remoteApiKey');

    vault.mode = 'encrypted';
    const next = await bootAiStore();
    await next.syncAiKeyWithVault();
    expect(next.useAiConfigStore.getState().apiKey).toBe('sk-in-vault');
  });

  it('does not bring a key cleared before the vault was ready back on the next boot', async () => {
    vault.mode = 'session';
    vault.values.set('ai.api-key', 'sk-in-vault');
    localStorage.setItem(
      'lingua-ai',
      JSON.stringify({ state: { endpoint: 'https://api.example.com/v1', apiKeyInVault: true, model: 'gpt' }, version: 1 })
    );
    const first = await bootAiStore();
    await first.syncAiKeyWithVault();
    first.useAiConfigStore.getState().clear();

    vault.mode = 'encrypted';
    const next = await bootAiStore();
    await next.syncAiKeyWithVault();
    expect(next.useAiConfigStore.getState().remoteApiKey).toBe('');
  });
});

describe('lingua-ai v1 loopback key left in the vault', () => {
  const loopback = JSON.stringify({ state: { endpoint: 'http://localhost:11434/v1/chat/completions', apiKeyInVault: true, model: 'qwen' }, version: 1 });

  it('drops the key a loopback endpoint kept in the vault, since the Local profile takes none', async () => {
    vault.values.set('ai.api-key', 'placeholder');
    localStorage.setItem('lingua-ai', loopback);
    const { syncAiKeyWithVault, useAiConfigStore } = await bootAiStore();
    await syncAiKeyWithVault();
    expect(vault.values.has('ai.api-key')).toBe(false);
    expect(useAiConfigStore.getState()).toMatchObject({ mode: 'local', apiKey: '', remoteApiKey: '' });
    expect(persisted('lingua-ai')).not.toHaveProperty('staleVaultKey');
  });

  it('keeps the cleanup for a later boot when the vault is not ready yet', async () => {
    vault.mode = 'session';
    vault.values.set('ai.api-key', 'placeholder');
    localStorage.setItem('lingua-ai', loopback);
    const first = await bootAiStore();
    await first.syncAiKeyWithVault();
    first.useAiConfigStore.getState().setModel('qwen2');
    expect(persisted('lingua-ai')).toMatchObject({ staleVaultKey: true });

    vault.mode = 'encrypted';
    const next = await bootAiStore();
    await next.syncAiKeyWithVault();
    expect(vault.values.has('ai.api-key')).toBe(false);
    expect(next.useAiConfigStore.getState().remoteApiKey).toBe('');
  });
});

describe('AI key in the secret vault', () => {
  it('moves a legacy plaintext key into the vault and out of localStorage', async () => {
    localStorage.setItem(
      'lingua-ai',
      JSON.stringify({ state: { endpoint: 'https://x/v1', apiKey: 'sk-legacy', model: 'm' }, version: 1 })
    );
    const { useAiConfigStore } = await bootAiStore();
    await vi.waitFor(() => expect(persisted('lingua-ai')).not.toHaveProperty('remoteApiKey'));
    expect(vault.values.get('ai.api-key')).toBe('sk-legacy');
    expect(useAiConfigStore.getState().apiKey).toBe('sk-legacy');
    expect(persisted('lingua-ai')).toMatchObject({ mode: 'remote', remote: { endpoint: 'https://x/v1', model: 'm' } });

    const reboot = await bootAiStore();
    await vi.waitFor(() => expect(reboot.useAiConfigStore.getState().apiKey).toBe('sk-legacy'));
  });

  it('keeps the plaintext copy when the vault refuses the write', async () => {
    vault.failWrites = true;
    localStorage.setItem('lingua-ai', JSON.stringify({ state: { apiKey: 'sk-keep' }, version: 1 }));
    const { useAiConfigStore } = await bootAiStore();
    useAiConfigStore.getState().setModel('m');
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(persisted('lingua-ai')).toMatchObject({ remoteApiKey: 'sk-keep', remote: { model: 'm' } });
  });

  it('writes new keys to the vault only, and clear deletes them', async () => {
    const { useAiConfigStore } = await bootAiStore();
    useAiConfigStore.getState().setApiKey('sk-new');
    await vi.waitFor(() => expect(vault.values.get('ai.api-key')).toBe('sk-new'));
    expect(localStorage.getItem('lingua-ai') ?? '').not.toContain('sk-new');
    useAiConfigStore.getState().clear();
    await vi.waitFor(() => expect(vault.values.has('ai.api-key')).toBe(false));
  });

  it('does not bring back a key whose vault delete failed', async () => {
    localStorage.setItem('lingua-ai', JSON.stringify({ state: { apiKey: 'sk-old' }, version: 1 }));
    const first = await bootAiStore();
    await vi.waitFor(() => expect(persisted('lingua-ai')).toMatchObject({ apiKeyInVault: true }));
    vault.failDeletes = true;
    first.useAiConfigStore.getState().clear();
    await vi.waitFor(() => expect(persisted('lingua-ai')).toMatchObject({ remoteApiKey: '' }));
    expect(vault.values.get('ai.api-key')).toBe('sk-old');

    const reboot = await bootAiStore();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(reboot.useAiConfigStore.getState().apiKey).toBe('');
  });

  it('keeps the vault marker while the key is still loading', async () => {
    vault.values.set('ai.api-key', 'sk-slow');
    localStorage.setItem('lingua-ai', JSON.stringify({ state: { apiKeyInVault: true, model: 'm' }, version: 1 }));
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const realGet = vault.get;
    vault.get = async (id) => {
      await gate;
      return realGet(id);
    };
    const { useAiConfigStore } = await bootAiStore();
    await new Promise((resolve) => setTimeout(resolve, 0));
    useAiConfigStore.getState().setModel('m2');
    expect(persisted('lingua-ai')).toMatchObject({ apiKeyInVault: true, remote: { model: 'm2' } });
    release();
    await vi.waitFor(() => expect(useAiConfigStore.getState().apiKey).toBe('sk-slow'));
  });

  it('leaves the key in localStorage when the system has no keyring', async () => {
    vault.mode = 'session';
    localStorage.setItem('lingua-ai', JSON.stringify({ state: { apiKey: 'sk-linux' }, version: 1 }));
    const { useAiConfigStore } = await bootAiStore();
    await new Promise((resolve) => setTimeout(resolve, 0));
    useAiConfigStore.getState().setModel('m');
    expect(persisted('lingua-ai')).toMatchObject({ remoteApiKey: 'sk-linux', remote: { model: 'm' } });
    expect(vault.values.size).toBe(0);
  });

  it('keeps localStorage behavior without a vault (web)', async () => {
    lingua.lingua = { ...(originalLingua ?? {}), secrets: undefined };
    const { useAiConfigStore } = await bootAiStore();
    useAiConfigStore.getState().setApiKey('sk-web');
    expect(persisted('lingua-ai')).toMatchObject({ remoteApiKey: 'sk-web' });
  });
});

function legacyEnvironmentBlob(value: string) {
  return JSON.stringify({
    state: {
      requests: [],
      environments: [
        {
          version: 1,
          id: 'env-1',
          name: 'Staging',
          createdAt: '2026-10-01T00:00:00.000Z',
          updatedAt: '2026-10-01T00:00:00.000Z',
          variables: [
            { id: 'var-token', key: 'API_TOKEN', value, secret: true },
            { id: 'var-base', key: 'BASE', value: 'https://staging', secret: false },
          ],
        },
      ],
      activeEnvironmentId: 'env-1',
    },
    version: 1,
  });
}

describe('HTTP environment secrets in the secret vault', () => {
  const tokenId = 'http-env.env-1.var-token';

  it('moves legacy secret values into the vault and blanks them in localStorage', async () => {
    localStorage.setItem('lingua-workspace-tool-state', legacyEnvironmentBlob('tok-123'));
    const { useWorkspaceToolStore } = await bootToolStore();
    await vi.waitFor(() =>
      expect(localStorage.getItem('lingua-workspace-tool-state') ?? '').not.toContain('tok-123')
    );
    expect(vault.values.get(tokenId)).toBe('tok-123');
    const env = useWorkspaceToolStore.getState().environments[0];
    expect(env.variables.find((v) => v.id === 'var-token')?.value).toBe('tok-123');
    expect(localStorage.getItem('lingua-workspace-tool-state')).toContain('https://staging');

    const reboot = await bootToolStore();
    await vi.waitFor(() =>
      expect(
        reboot.useWorkspaceToolStore.getState().environments[0].variables.find((v) => v.id === 'var-token')
          ?.value
      ).toBe('tok-123')
    );
  });

  it('syncs edits and removals to the vault', async () => {
    localStorage.setItem('lingua-workspace-tool-state', legacyEnvironmentBlob('tok-1'));
    const { useWorkspaceToolStore } = await bootToolStore();
    await vi.waitFor(() => expect(vault.values.get(tokenId)).toBe('tok-1'));
    const rename = (value: string, secret: boolean) =>
      useWorkspaceToolStore.setState((state) => ({
        environments: state.environments.map((env) => ({
          ...env,
          variables: env.variables.map((v) => (v.id === 'var-token' ? { ...v, value, secret } : v)),
        })),
      }));
    rename('tok-2', true);
    await vi.waitFor(() => expect(vault.values.get(tokenId)).toBe('tok-2'));
    rename('tok-2', false);
    await vi.waitFor(() => expect(vault.values.has(tokenId)).toBe(false));
  });

  it('leaves secret values in localStorage when the system has no keyring', async () => {
    vault.mode = 'session';
    localStorage.setItem('lingua-workspace-tool-state', legacyEnvironmentBlob('tok-keep'));
    await bootToolStore();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(localStorage.getItem('lingua-workspace-tool-state')).toContain('tok-keep');
    expect(vault.values.size).toBe(0);
  });

  it('removes vault entries whose variable no longer exists', async () => {
    vault.values.set('http-env.gone.var', 'stale');
    localStorage.setItem('lingua-workspace-tool-state', legacyEnvironmentBlob(''));
    await bootToolStore();
    await vi.waitFor(() => expect(vault.values.has('http-env.gone.var')).toBe(false));
  });
});

describe('HTTP collection and request secrets in the secret vault', () => {
  const collectionId = 'http-env.collection.var-c';
  const requestId = 'http-env.request-req-1.var-r';
  const blob = (collectionValue: string, requestValue: string) =>
    JSON.stringify({
      state: {
        requests: [
          {
            version: 1,
            id: 'req-1',
            name: 'Users',
            method: 'GET',
            url: 'https://api.example.com/{{path}}',
            headers: [],
            createdAt: '2026-10-01T00:00:00.000Z',
            updatedAt: '2026-10-01T00:00:00.000Z',
            variables: [{ id: 'var-r', key: 'REQ_TOKEN', value: requestValue, secret: true }],
          },
        ],
        environments: [],
        collectionVariables: [
          { id: 'var-c', key: 'COLL_TOKEN', value: collectionValue, secret: true },
          { id: 'var-p', key: 'path', value: 'users', secret: false },
        ],
      },
      version: 1,
    });

  it('moves both scopes into the vault, blanks localStorage and refills on boot', async () => {
    localStorage.setItem('lingua-workspace-tool-state', blob('coll-123', 'req-456'));
    const { useWorkspaceToolStore } = await bootToolStore();
    await vi.waitFor(() => {
      const stored = localStorage.getItem('lingua-workspace-tool-state') ?? '';
      expect(stored).not.toContain('coll-123');
      expect(stored).not.toContain('req-456');
    });
    expect(vault.values.get(collectionId)).toBe('coll-123');
    expect(vault.values.get(requestId)).toBe('req-456');
    expect(localStorage.getItem('lingua-workspace-tool-state')).toContain('"users"');
    expect(useWorkspaceToolStore.getState().collectionVariables[0]?.value).toBe('coll-123');

    const reboot = await bootToolStore();
    await vi.waitFor(() => {
      const state = reboot.useWorkspaceToolStore.getState();
      expect(state.collectionVariables[0]?.value).toBe('coll-123');
      expect(state.requests[0]?.variables?.[0]?.value).toBe('req-456');
    });
  });

  it('drops a deleted request secret from the vault', async () => {
    localStorage.setItem('lingua-workspace-tool-state', blob('c', 'r'));
    const { useWorkspaceToolStore } = await bootToolStore();
    await vi.waitFor(() => expect(vault.values.get(requestId)).toBe('r'));
    useWorkspaceToolStore.getState().deleteRequest('req-1');
    await vi.waitFor(() => expect(vault.values.has(requestId)).toBe(false));
    expect(vault.values.get(collectionId)).toBe('c');
  });

  it('preserves vault secrets and reconciles updates/deletes on cross-tab storage sync', async () => {
    localStorage.setItem('lingua-workspace-tool-state', blob('coll-secret', 'req-secret'));
    const { useWorkspaceToolStore } = await bootToolStore();
    await vi.waitFor(() => {
      expect(vault.values.get(collectionId)).toBe('coll-secret');
      expect(vault.values.get(requestId)).toBe('req-secret');
    });

    const deleteSpy = vi.spyOn(vault, 'delete');
    const getSpy = vi.spyOn(vault, 'get');
    // Simulate another tab updating localStorage with vault-blanked secret rows.
    const nextBlob = blob('', '');
    localStorage.setItem('lingua-workspace-tool-state', nextBlob);
    window.dispatchEvent(new StorageEvent('storage', { key: 'lingua-workspace-tool-state', newValue: nextBlob }));
    await vi.waitFor(() => expect(getSpy).toHaveBeenCalledWith(collectionId));
    await vi.waitFor(() => expect(getSpy).toHaveBeenCalledWith(requestId));

    expect(deleteSpy).not.toHaveBeenCalled();
    expect(vault.values.get(collectionId)).toBe('coll-secret');
    expect(vault.values.get(requestId)).toBe('req-secret');
    expect(useWorkspaceToolStore.getState().collectionVariables[0]?.value).toBe('coll-secret');
    expect(useWorkspaceToolStore.getState().requests[0]?.variables?.[0]?.value).toBe('req-secret');

    // Simulate another tab updating a secret in the vault and clearing another, then firing storage.
    vault.values.set(collectionId, 'coll-rotated');
    vault.values.delete(requestId);
    window.dispatchEvent(new StorageEvent('storage', { key: 'lingua-workspace-tool-state', newValue: nextBlob }));
    await vi.waitFor(() => {
      expect(useWorkspaceToolStore.getState().collectionVariables[0]?.value).toBe('coll-rotated');
      expect(useWorkspaceToolStore.getState().requests[0]?.variables?.[0]?.value).toBe('');
    });

    // An unrelated local edit must not overwrite the other tab's newer secret back to the stale value.
    useWorkspaceToolStore.getState().updateRequest('req-1', { name: 'renamed' });
    await vi.waitFor(() => expect(useWorkspaceToolStore.getState().requests[0]?.name).toBe('renamed'));
    expect(vault.values.get(collectionId)).toBe('coll-rotated');
    expect(vault.values.has(requestId)).toBe(false);
    expect(deleteSpy).not.toHaveBeenCalled();

    // Simulate another tab clearing localStorage: observer tab must not wipe OS vault entries.
    localStorage.removeItem('lingua-workspace-tool-state');
    window.dispatchEvent(new StorageEvent('storage', { key: null }));
    await vi.waitFor(() => expect(useWorkspaceToolStore.getState().requests).toEqual([]));

    expect(deleteSpy).not.toHaveBeenCalled();
    expect(vault.values.get(collectionId)).toBe('coll-rotated');
  });

  it('keeps vault refresh results across unrelated local edits and picks up delayed vault writes via BroadcastChannel', async () => {
    localStorage.setItem('lingua-workspace-tool-state', blob('coll-v1', 'req-v1'));
    const { useWorkspaceToolStore } = await bootToolStore();
    await vi.waitFor(() => expect(vault.values.get(collectionId)).toBe('coll-v1'));

    // Delay vault.get so an unrelated local edit happens while the refresh is in flight.
    let releaseGet!: () => void;
    const gate = new Promise<void>((resolve) => { releaseGet = resolve; });
    const origGet = vault.get.bind(vault);
    const getSpy = vi.spyOn(vault, 'get').mockImplementation(async (id) => {
      await gate;
      return origGet(id);
    });

    vault.values.set(collectionId, 'coll-v2');
    const nextBlob = blob('', '');
    localStorage.setItem('lingua-workspace-tool-state', nextBlob);
    window.dispatchEvent(new StorageEvent('storage', { key: 'lingua-workspace-tool-state', newValue: nextBlob }));
    useWorkspaceToolStore.getState().updateRequest('req-1', { name: 'renamed-in-flight' });
    releaseGet();

    await vi.waitFor(() => {
      expect(useWorkspaceToolStore.getState().collectionVariables[0]?.value).toBe('coll-v2');
      expect(useWorkspaceToolStore.getState().requests[0]?.name).toBe('renamed-in-flight');
    });
    getSpy.mockRestore();

    // Delayed vault write settling after storage event triggers refresh via BroadcastChannel.
    vault.values.set(collectionId, 'coll-v3');
    const sender = new BroadcastChannel('lingua-http-env-vault-sync');
    sender.postMessage('vault-synced');
    await vi.waitFor(() => {
      expect(useWorkspaceToolStore.getState().collectionVariables[0]?.value).toBe('coll-v3');
    });
    sender.close();
  });

  it('preserves a local secret edit made alongside a cross-tab event while legacy migration is in flight', async () => {
    localStorage.setItem('lingua-workspace-tool-state', blob('coll-legacy', 'req-legacy'));
    let releaseSet!: () => void;
    const setGate = new Promise<void>((resolve) => { releaseSet = resolve; });
    const origSet = vault.set.bind(vault);
    vi.spyOn(vault, 'set').mockImplementationOnce(async (id, value) => {
      await setGate;
      return origSet(id, value);
    });

    const { useWorkspaceToolStore } = await bootToolStore();
    // Wait until migration starts (vault.set called) while still paused on setGate.
    await vi.waitFor(() => expect(vault.set).toHaveBeenCalled());

    // Local user edits collection secret AND another tab sends a blanked storage event.
    useWorkspaceToolStore.setState({
      collectionVariables: [
        { id: 'var-c', key: 'COLL_TOKEN', value: 'coll-local-edit', secret: true },
        { id: 'var-p', key: 'path', value: 'users', secret: false },
      ],
    });
    const blankBlob = blob('', '');
    localStorage.setItem('lingua-workspace-tool-state', blankBlob);
    window.dispatchEvent(new StorageEvent('storage', { key: 'lingua-workspace-tool-state', newValue: blankBlob }));

    releaseSet();

    await vi.waitFor(() => {
      expect(vault.values.get(collectionId)).toBe('coll-local-edit');
      expect(useWorkspaceToolStore.getState().collectionVariables[0]?.value).toBe('coll-local-edit');
    });
    expect(vault.values.get(requestId)).toBe('req-legacy');
  });

  it('persists an incoming non-blank secret past debounce and coalesces rapid cross-tab storage bursts', async () => {
    localStorage.setItem('lingua-workspace-tool-state', blob('coll-old', 'req-old'));
    const { useWorkspaceToolStore } = await bootToolStore();
    await vi.waitFor(() => expect(vault.values.get(collectionId)).toBe('coll-old'));

    // Another tab in plaintext fallback sends a non-blank secret value: keep it AND persist it past debounce.
    const plaintextBlob = blob('coll-plaintext-newer', 'req-old');
    localStorage.setItem('lingua-workspace-tool-state', plaintextBlob);
    window.dispatchEvent(new StorageEvent('storage', { key: 'lingua-workspace-tool-state', newValue: plaintextBlob }));
    await vi.waitFor(() => expect(vault.values.get(collectionId)).toBe('coll-plaintext-newer'));
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(useWorkspaceToolStore.getState().collectionVariables[0]?.value).toBe('coll-plaintext-newer');
    expect(vault.values.get(collectionId)).toBe('coll-plaintext-newer');

    // Burst of 5 storage events should coalesce into one vault refresh pass (2 reads: coll + req).
    const getSpy = vi.spyOn(vault, 'get');
    getSpy.mockClear();
    const blankBlob = blob('', '');
    localStorage.setItem('lingua-workspace-tool-state', blankBlob);
    for (let i = 0; i < 5; i += 1) {
      window.dispatchEvent(new StorageEvent('storage', { key: 'lingua-workspace-tool-state', newValue: blankBlob }));
    }
    await vi.waitFor(() => expect(getSpy).toHaveBeenCalledTimes(2));
  });

  it('does not revert a local secret edit whose vault write is still in flight when a debounced refresh runs', async () => {
    localStorage.setItem('lingua-workspace-tool-state', blob('coll-v1', 'req-v1'));
    const { useWorkspaceToolStore } = await bootToolStore();
    await vi.waitFor(() => expect(vault.values.get(collectionId)).toBe('coll-v1'));

    // Schedule a cross-tab refresh, then start a slow local secret write before the 50ms debounce fires.
    const blankBlob = blob('', '');
    localStorage.setItem('lingua-workspace-tool-state', blankBlob);
    window.dispatchEvent(new StorageEvent('storage', { key: 'lingua-workspace-tool-state', newValue: blankBlob }));

    let releaseWrite!: () => void;
    const writeGate = new Promise<void>((resolve) => { releaseWrite = resolve; });
    const origSet = vault.set.bind(vault);
    vi.spyOn(vault, 'set').mockImplementationOnce(async (id, value) => {
      await writeGate;
      return origSet(id, value);
    });

    useWorkspaceToolStore.setState({
      collectionVariables: [
        { id: 'var-c', key: 'COLL_TOKEN', value: 'coll-local-pending', secret: true },
        { id: 'var-p', key: 'path', value: 'users', secret: false },
      ],
    });

    // Wait past the 50ms debounce while vault still has 'coll-v1' (write hasn't settled yet).
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(useWorkspaceToolStore.getState().collectionVariables[0]?.value).toBe('coll-local-pending');

    releaseWrite();
    await vi.waitFor(() => expect(vault.values.get(collectionId)).toBe('coll-local-pending'));
    expect(useWorkspaceToolStore.getState().collectionVariables[0]?.value).toBe('coll-local-pending');
  });
});
