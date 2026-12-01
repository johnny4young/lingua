// @vitest-environment node
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { createSecretStore } from '../../src/main/secretStore';
import { hostEnvironment } from '../../src/main/sqlHostProcess';
import { buildHttpResponseCapsule } from '../../src/renderer/runtime/httpResponseCapsule';
import { licenseTier } from '../../src/main/licenseTier';
import { entitledTier } from '../../src/shared/license';
import { requestTrialStart } from '../../src/shared/licenseFlowRequests';
import { takeUrlPassword } from '../../src/shared/sqlConnections';
import { splitSqlStatements } from '../../src/shared/sqlStatements';

describe('license, SQL, and capsule hardening', () => {
  it('expires time-bound licenses against live clock while keeping pro_lifetime perpetual', () => {
    const endsAt = Date.parse('2026-01-01T00:00:00.000Z');
    const makeStatus = (tier: 'pro' | 'pro_lifetime') => ({
      kind: 'grace' as const,
      verification: {
        ok: true as const,
        state: 'grace' as const,
        supportWindowEndsAt: endsAt,
        updatesIncludedUntil: tier === 'pro_lifetime' ? endsAt : null,
        updatesLapsed: tier === 'pro_lifetime',
        payload: {
          productId: 'lingua',
          tier,
          issuedTo: 'dev@example.com',
          issuedAt: '2025-01-01T00:00:00.000Z',
          supportWindowEndsAt: '2026-01-01T00:00:00.000Z',
          entitlements: [],
        },
      },
    });
    const afterGrace = endsAt + 15 * 24 * 60 * 60 * 1000;
    const withinGrace = endsAt + 7 * 24 * 60 * 60 * 1000;
    expect(entitledTier(makeStatus('pro'), withinGrace)).toBe('pro');
    expect(entitledTier(makeStatus('pro'), afterGrace)).toBe('free');
    expect(entitledTier(makeStatus('pro_lifetime'), afterGrace)).toBe('pro_lifetime');
    expect(entitledTier({ kind: 'invalid' }, withinGrace)).toBe('free');
    // Main gates Pro-only SQL connections on the same rule as the renderer.
    expect(licenseTier({ status: makeStatus('pro') } as never, withinGrace)).toBe('pro');
    expect(licenseTier({ status: makeStatus('pro') } as never, afterGrace)).toBe('free');
    expect(licenseTier({ status: makeStatus('pro_lifetime') } as never, afterGrace)).toBe('pro_lifetime');
    // Non-finite clock or expiry timestamps fail closed for time-bound tiers.
    expect(entitledTier(makeStatus('pro'), Number.NaN)).toBe('free');
    expect(
      entitledTier(
        {
          kind: 'active',
          verification: { payload: { tier: 'pro' }, supportWindowEndsAt: Number.NaN },
        },
        withinGrace
      )
    ).toBe('free');
  });

  it('checks secretStore.has() without calling safeStorage.decryptString', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'lingua-secret-has-'));
    try {
      const decryptString = vi.fn((buf: Buffer) => buf.toString('utf8'));
      const store = createSecretStore({
        dir,
        platform: 'darwin',
        safeStorage: {
          isEncryptionAvailable: () => true,
          encryptString: value => Buffer.from(value, 'utf8'),
          decryptString,
        },
      });
      expect(await store.has('db.conn-1')).toBe(false);
      await store.set('db.conn-1', 's3cr3t');
      expect(await store.has('db.conn-1')).toBe(true);
      expect(decryptString).not.toHaveBeenCalled();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('reports a secret that can no longer be decrypted as absent until it is written again', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'lingua-secret-stale-'));
    try {
      let keyChanged = false;
      const decryptString = vi.fn((buf: Buffer) => {
        if (keyChanged) throw new Error('Error while decrypting the ciphertext');
        return buf.toString('utf8');
      });
      const store = createSecretStore({
        dir,
        platform: 'darwin',
        safeStorage: { isEncryptionAvailable: () => true, encryptString: value => Buffer.from(value, 'utf8'), decryptString },
      });
      await store.set('db.conn-1', 's3cr3t');
      keyChanged = true;
      expect(await store.has('db.conn-1')).toBe(true);
      expect(await store.get('db.conn-1')).toBeNull();
      const calls = decryptString.mock.calls.length;
      expect(await store.has('db.conn-1')).toBe(false);
      expect(decryptString.mock.calls.length).toBe(calls);
      keyChanged = false;
      await store.set('db.conn-1', 'fresh');
      expect(await store.has('db.conn-1')).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('does not poison has() when a valid secret replaces a corrupt file while get() is failing to decrypt', async () => {
    const { readdirSync, renameSync, utimesSync, writeFileSync } = await import('node:fs');
    const dir = await mkdtemp(path.join(os.tmpdir(), 'lingua-secret-race-'));
    try {
      let replaced = false;
      const decryptString = vi.fn((buf: Buffer) => {
        if (!replaced) {
          replaced = true;
          const [existing] = readdirSync(dir);
          const target = path.join(dir, existing!);
          const tmp = `${target}.race`;
          writeFileSync(tmp, Buffer.from('fresh', 'utf8'));
          const later = new Date(Date.now() + 5_000);
          utimesSync(tmp, later, later);
          renameSync(tmp, target);
          throw new Error('stale keyring ciphertext');
        }
        return buf.toString('utf8');
      });
      const store = createSecretStore({
        dir,
        platform: 'darwin',
        safeStorage: { isEncryptionAvailable: () => true, encryptString: value => Buffer.from(value, 'utf8'), decryptString },
      });
      await store.set('db.conn-1', 'corrupt');
      expect(await store.get('db.conn-1')).toBeNull();
      expect(await store.has('db.conn-1')).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('filters sqlHostProcess environment down to minimal runtime + TLS/proxy/SSH keys', () => {
    const filtered = hostEnvironment({
      PATH: '/usr/bin',
      HOME: '/Users/dev',
      USER: 'dev',
      PGPASSWORD: 'leak',
      MYSQL_PWD: 'leak',
      MY_APP_API_KEY: 'secret-token',
      HTTPS_PROXY: 'http://proxy.corp:8080',
      SSH_AUTH_SOCK: '/tmp/agent.sock',
    });
    expect(filtered.PGPASSWORD).toBeUndefined();
    expect(filtered.MYSQL_PWD).toBeUndefined();
    expect(filtered.MY_APP_API_KEY).toBeUndefined();
    expect(filtered.HOME).toBe('/Users/dev');
    expect(filtered.USER).toBe('dev');
    expect(filtered.HTTPS_PROXY).toBe('http://proxy.corp:8080');
    expect(filtered.SSH_AUTH_SOCK).toBe('/tmp/agent.sock');
  });

  it('strips ?authToken= from pasted connection URLs even on parse errors', () => {
    const res = takeUrlPassword('libsql://db.turso.io?authToken=eyJhbGciOiJIUzI1NiJ9&mode=ro', true);
    expect(res.password).toBe('eyJhbGciOiJIUzI1NiJ9');
    expect(res.url).not.toContain('eyJhbGciOiJIUzI1NiJ9');
    expect(res.url).not.toContain('authToken');
  });

  it('splits MySQL # comments and MySQL/ClickHouse backtick identifiers safely', () => {
    const mysqlSql = 'SELECT `a;b` FROM t # comment ; not a split\n; SELECT 2';
    expect(splitSqlStatements(mysqlSql, 'mysql').map(s => s.text)).toEqual([
      'SELECT `a;b` FROM t # comment ; not a split',
      'SELECT 2',
    ]);
    const chSql = 'SELECT `col;1` FROM `db;one`.`tbl`; SELECT 9';
    expect(splitSqlStatements(chSql, 'clickhouse').map(s => s.text)).toEqual([
      'SELECT `col;1` FROM `db;one`.`tbl`',
      'SELECT 9',
    ]);
  });

  it('sends redirect: error on license flow requests', async () => {
    const mockFetch = vi.fn(async () => new Response(JSON.stringify({ ok: false, reason: 'invalid-input' }), { status: 400 }));
    await requestTrialStart(
      'https://license.linguacode.dev',
      { email: 'a@b.com', deviceId: 'd1', deviceName: 'mac', os: 'macos' },
      mockFetch as unknown as typeof fetch
    );
    expect(mockFetch).toHaveBeenCalledWith(
      'https://license.linguacode.dev/trials/start',
      expect.objectContaining({ redirect: 'error' })
    );
  });

  it('redacts sensitive query parameters and body secrets in HTTP response capsules', async () => {
    const capsule = await buildHttpResponseCapsule({
      appVersion: '2.4.0',
      requestName: 'Auth call',
      platform: 'web',
      request: {
        id: 'r1',
        version: 1,
        name: 'Auth call',
        method: 'POST',
        url: 'https://api.example.com/v1/login?api_key=sk_live_12345&page=1',
        headers: [],
        queryParams: [],
        auth: { kind: 'none' },
        body: { kind: 'json', content: '{"password":"hunter2","user":"alice"}' },
        captures: [],
        assertions: [],
        createdAt: '2026-11-30T00:00:00.000Z',
        updatedAt: '2026-11-30T00:00:00.000Z',
      },
      response: {
        version: 1,
        kind: 'success',
        status: 200,
        statusText: 'OK',
        url: 'https://api.example.com/v1/login?api_key=sk_live_12345&page=1',
        finalUrl: 'https://api.example.com/v1/login?api_key=sk_live_12345&page=1',
        headers: [],
        body: '{"access_token":"tok_secret_999","ok":true}',
        contentType: 'application/json',
        durationMs: 42,
        sizeBytes: 42,
        tooLarge: false,
        redactedHeaders: [],
        recordedAt: '2026-11-30T00:00:00.000Z',
      },
    });
    expect(capsule.source.content).not.toContain('sk_live_12345');
    expect(capsule.source.content).toContain('?api_key=<redacted>&page=1');
    expect(capsule.source.content).not.toContain('hunter2');
    expect(capsule.source.content).toContain('"password":"<redacted>"');
    expect(capsule.result.stdout).not.toContain('tok_secret_999');
    expect(capsule.result.stdout).toContain('"access_token":"<redacted>"');
  });
});
