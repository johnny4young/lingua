import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SecretStore } from '../../src/main/secretStore';
import { createConnectionCatalog } from '../../src/main/sqlConnectionCatalog';
import { createSqlDbService, type SqlDbServiceDeps } from '../../src/main/sqlDbService';
import { createHostKeyStore } from '../../src/main/sqlSsh/hostKeyStore';
import { createSshTargets } from '../../src/main/sqlSsh/sshTargets';
import { SqlHostError } from '../../src/main/sqlHostClient';
import { HostError, type CallOptions } from '@electron-stagewright/host-supervisor';
import type { LicenseTier } from '../../src/shared/license';
import type { SqlConnectionDraft } from '../../src/shared/sqlConnections';

const pg: SqlConnectionDraft = {
  name: 'orders-dev',
  engine: 'postgres',
  host: 'db.internal',
  port: 5432,
  database: 'orders',
  user: 'app',
  ssl: { mode: 'verify-full' },
  env: 'dev',
  readOnly: false,
  passwordMode: 'keychain',
};

function memorySecrets(): SecretStore {
  const values = new Map<string, string>();
  return {
    status: () => ({ mode: 'encrypted' }),
    set: async (id, value) => {
      values.set(id, value);
      return { ok: true, mode: 'encrypted' };
    },
    get: async (id) => values.get(id) ?? null,
    has: async (id) => values.has(id),
    delete: async (id) => values.delete(id),
    list: async () => [...values.keys()],
  };
}

type Respond = (body: Record<string, unknown>, options?: CallOptions) => unknown;

/** Each host operation as the request body the tests match on. */
const bodies: Record<string, (args: unknown[]) => Record<string, unknown>> = {
  test: ([config]) => ({ type: 'test', config }),
  execute: ([config, runId, sql, readWrite, window]) => ({ type: 'execute', config, runId, sql, readWrite, window }),
  fetch: ([runId, limit, maxBytes]) => ({ type: 'fetch', runId, limit, maxBytes }),
  closeRun: ([runId]) => ({ type: 'close-run', runId }),
  estimate: ([config, sql]) => ({ type: 'estimate', config, sql }),
  introspect: ([config, request]) => ({ type: 'introspect', config, request }),
  applyEdits: ([config, statements]) => ({ type: 'apply-edits', config, statements }),
  disconnect: ([connectionId, scope]) => ({ type: 'disconnect', connectionId, scope }),
};

function fakeHost(respond: Respond = () => ({})) {
  const sent: Array<Record<string, unknown>> = [];
  const host = {
    respond,
    call: vi.fn((op: string, args: unknown[], options?: CallOptions) => {
      const body = bodies[op]!(args);
      sent.push(body);
      const answer = Promise.resolve().then(() => host.respond(body, options));
      const { signal, abortGraceMs, timeoutMs } = options ?? {};
      if (!signal || abortGraceMs === undefined) {
        if (timeoutMs === undefined) return answer;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const late = new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new HostError('HOST_CALL_TIMEOUT', 'timeout')), timeoutMs)));
        return Promise.race([answer, late]).finally(() => clearTimeout(timer));
      }
      // As the supervisor does: an aborted call waits for the host's answer, within the grace.
      const unsettled = new Promise<never>((_, reject) =>
        signal.addEventListener('abort', () => setTimeout(() => reject(new HostError('HOST_ABORT_UNSETTLED', 'unsettled')), abortGraceMs), { once: true })
      );
      return Promise.race([answer, unsettled]);
    }),
    kill: vi.fn(async () => undefined),
    state: 'running' as 'running' | 'starting' | 'stopped',
  };
  return { host, sent };
}

let dir: string;
let tier: LicenseTier;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'lingua-sqldb-'));
  tier = 'free';
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function service(respond?: Respond, extra: { lookupAddress?: string } = {}) {
  const secrets = memorySecrets();
  const { host, sent } = fakeHost(respond);
  const catalogPath = path.join(dir, 'sql-connections.json');
  const looked: string[] = [];
  const svc = createSqlDbService({
    ssh: createSshTargets({
      hostKeys: createHostKeyStore(path.join(dir, 'sql-ssh-host-keys.json')),
      home: '/home/me',
      readText: async () => null,
      blockedPath: (file) => (file.startsWith('/home/me/.ssh/') ? 'credentials' : null),
      agentSocket: () => '/tmp/agent.sock',
    }),
    catalog: createConnectionCatalog(catalogPath),
    secrets,
    host: host as unknown as SqlDbServiceDeps['host'],
    tier: async () => tier,
    blockedPath: (file) => (file.startsWith('/protected/') ? 'lingua-data' : null),
    lookup: async (name) => {
      looked.push(name);
      return [{ address: extra.lookupAddress ?? '10.0.4.12', family: 4 }];
    },
  });
  return { svc, secrets, host, sent, catalogPath, looked };
}

describe('saving connections', () => {
  it('keeps the password in the secret store, never in the catalog file or the view', async () => {
    const { svc, secrets, catalogPath } = service();
    const saved = await svc.save(pg, undefined, 'hunter2');
    expect(saved).toMatchObject({ ok: true, connection: { name: 'orders-dev', hasPassword: true } });
    const id = (saved as { connection: { id: string } }).connection.id;
    expect(await secrets.get(`db.${id}`)).toBe('hunter2');
    const file = readFileSync(catalogPath, 'utf-8');
    expect(file).not.toContain('hunter2');
    expect(JSON.stringify(await svc.catalog())).not.toContain('hunter2');
    if (process.platform !== 'win32') expect(statSync(catalogPath).mode & 0o777).toBe(0o600);
  });

  it('holds Free to three saved connections, re-checked in main, and paid tiers to none', async () => {
    const { svc } = service();
    for (let i = 0; i < 3; i++) expect((await svc.save({ ...pg, name: `c${i}` }, undefined, undefined)).ok).toBe(true);
    expect(await svc.save({ ...pg, name: 'c4' }, undefined, undefined)).toEqual({ ok: false, reason: 'quota' });
    // A session-only connection opens anyway and never counts.
    expect((await svc.openAdhoc({ ...pg, name: 'url' }, 'pw')).ok).toBe(true);
    expect(await svc.catalog()).toMatchObject({ used: 3, limit: 3, adhoc: [{ name: 'url', passwordMode: 'session', hasPassword: true }] });
    tier = 'pro';
    expect((await svc.save({ ...pg, name: 'c4' }, undefined, undefined)).ok).toBe(true);
    expect(await svc.catalog()).toMatchObject({ used: 4, limit: null });
  });

  it('refuses files in protected folders and deletes the password with the connection', async () => {
    const { svc, secrets } = service();
    expect(await svc.save({ name: 'f', engine: 'sqlite', path: '/protected/app.db', readOnly: false, passwordMode: 'none' }, undefined, undefined)).toEqual({ ok: false, reason: 'invalid' });
    const saved = (await svc.save(pg, undefined, 'pw')) as { connection: { id: string } };
    await svc.remove(saved.connection.id);
    expect(await secrets.get(`db.${saved.connection.id}`)).toBeNull();
    expect((await svc.catalog()).connections).toEqual([]);
  });
});

describe('passwords that belong to a target', () => {
  it('drops the stored password when the host, user or TLS mode changes without a new one', async () => {
    const { svc, secrets } = service();
    const id = ((await svc.save(pg, undefined, 'pw')) as { connection: { id: string } }).connection.id;
    // A rename keeps the password: same server, same user.
    expect(await svc.save({ ...pg, name: 'orders' }, id, undefined)).toMatchObject({ connection: { hasPassword: true } });
    expect(await svc.save({ ...pg, host: 'attacker.example' }, id, undefined)).toMatchObject({ connection: { hasPassword: false } });
    expect(await secrets.get(`db.${id}`)).toBeNull();
    await svc.save(pg, id, 'pw');
    expect(await svc.save({ ...pg, ssl: { mode: 'disable' } }, id, undefined)).toMatchObject({ connection: { hasPassword: false } });
    // Clearing the user is a change of target too.
    await svc.save(pg, id, 'pw');
    const { user: _user, ...withoutUser } = pg;
    expect(await svc.save(withoutUser, id, undefined)).toMatchObject({ connection: { hasPassword: false } });
    // With a new password the change is the user's choice.
    expect(await svc.save({ ...pg, user: 'admin' }, id, 'other')).toMatchObject({ connection: { hasPassword: true } });
  });

  it('removes the keychain copy when a connection switches to Ask each session', async () => {
    const { svc, secrets } = service();
    const id = ((await svc.save(pg, undefined, 'pw')) as { connection: { id: string } }).connection.id;
    await svc.save({ ...pg, passwordMode: 'session' }, id, undefined);
    expect(await secrets.get(`db.${id}`)).toBeNull();
  });

  it('caps session-only connections', async () => {
    const { svc } = service();
    for (let i = 0; i < 20; i++) expect((await svc.openAdhoc({ ...pg, name: `a${i}` }, undefined)).ok).toBe(true);
    expect(await svc.openAdhoc({ ...pg, name: 'one-more' }, undefined)).toEqual({ ok: false, reason: 'quota' });
  });

  it('refuses a SQLite path that links into a protected folder', async () => {
    const blocked = path.join(realpathSync(dir), 'protected');
    mkdirSync(blocked);
    writeFileSync(path.join(blocked, 'app.db'), '');
    symlinkSync(path.join(blocked, 'app.db'), path.join(dir, 'innocent.db'));
    const svc = createSqlDbService({
      catalog: createConnectionCatalog(path.join(dir, 'c.json')),
      secrets: memorySecrets(),
      host: fakeHost().host as unknown as SqlDbServiceDeps['host'],
      tier: async () => 'free',
      blockedPath: (file) => (file.startsWith(blocked) ? 'lingua-data' : null),
    });
    expect(await svc.save({ name: 'f', engine: 'sqlite', path: path.join(dir, 'innocent.db'), readOnly: true, passwordMode: 'none' }, undefined, undefined)).toEqual({
      ok: false,
      reason: 'invalid',
    });
    // A file that does not exist yet resolves through its folder.
    symlinkSync(blocked, path.join(dir, 'innocent-folder'));
    expect(await svc.save({ name: 'g', engine: 'sqlite', path: path.join(dir, 'innocent-folder', 'new.db'), readOnly: true, passwordMode: 'none' }, undefined, undefined)).toEqual({
      ok: false,
      reason: 'invalid',
    });
  });
});

describe('running statements', () => {
  const ok = { columns: [], rows: [], rowCount: 0, tooLarge: false, rowCountIsLowerBound: false, hasMore: false };

  it('sends the pinned address, the hostname for TLS and the stored password to the host', async () => {
    const { svc, sent } = service(() => ok);
    const id = ((await svc.save(pg, undefined, 'pw')) as { connection: { id: string } }).connection.id;
    expect(await svc.execute(1, 'r1', id, 'SELECT 1', { timeoutMs: 1_000 })).toMatchObject({ status: 'success', engine: 'postgres' });
    const execute = sent.find((body) => body.type === 'execute')!;
    expect(execute).toMatchObject({
      runId: '1:r1',
      readWrite: false,
      config: { address: '10.0.4.12', servername: 'db.internal', password: 'pw', readOnly: false },
    });
  });

  it('asks for a password the session does not have yet', async () => {
    const { svc } = service(() => ok);
    const id = ((await svc.save({ ...pg, passwordMode: 'session' }, undefined, undefined)) as { connection: { id: string } }).connection.id;
    expect(await svc.execute(1, 'r1', id, 'SELECT 1', { timeoutMs: 1_000 })).toMatchObject({ status: 'connection-failed', fix: 'password-needed' });
    await svc.sessionPassword(id, 'typed');
    expect(await svc.execute(1, 'r2', id, 'SELECT 1', { timeoutMs: 1_000 })).toMatchObject({ status: 'success' });
  });

  it('forgets a session password the server refused, so the next run asks again', async () => {
    let refuse = true;
    const { svc } = service(() => {
      if (refuse) throw new SqlHostError({ message: 'Access denied', step: 'auth', fix: 'auth' });
      return ok;
    });
    const id = ((await svc.save({ ...pg, passwordMode: 'session' }, undefined, undefined)) as { connection: { id: string } }).connection.id;
    await svc.sessionPassword(id, 'wrong');
    expect(await svc.execute(1, 'r1', id, 'SELECT 1', { timeoutMs: 1_000 })).toMatchObject({ status: 'connection-failed', fix: 'password-needed', errorMessage: 'Access denied' });
    refuse = false;
    expect(await svc.execute(1, 'r2', id, 'SELECT 1', { timeoutMs: 1_000 })).toMatchObject({ fix: 'password-needed' });
    await svc.sessionPassword(id, 'right');
    expect(await svc.execute(1, 'r3', id, 'SELECT 1', { timeoutMs: 1_000 })).toMatchObject({ status: 'success' });
  });

  it('keeps a password asked for a keychain connection in the keychain once it signs in, and forgets a refused one', async () => {
    let refuse = true;
    const { svc, secrets } = service(() => {
      if (refuse) throw new SqlHostError({ message: 'Access denied', step: 'auth', fix: 'auth' });
      return ok;
    });
    const id = ((await svc.save(pg, undefined, undefined)) as { connection: { id: string } }).connection.id;
    expect(await svc.execute(1, 'r1', id, 'SELECT 1', { timeoutMs: 1_000 })).toMatchObject({ fix: 'password-needed' });
    await svc.sessionPassword(id, 'wrong');
    expect(await svc.execute(1, 'r2', id, 'SELECT 1', { timeoutMs: 1_000 })).toMatchObject({ fix: 'password-needed', errorMessage: 'Access denied' });
    expect(await secrets.get(`db.${id}`)).toBeNull();
    refuse = false;
    await svc.sessionPassword(id, 'right');
    expect(await svc.execute(1, 'r3', id, 'SELECT 1', { timeoutMs: 1_000 })).toMatchObject({ status: 'success' });
    expect(await secrets.get(`db.${id}`)).toBe('right');
    // The keychain holds it now, so a refusal later is the server's answer, not a prompt.
    refuse = true;
    expect(await svc.execute(1, 'r4', id, 'SELECT 1', { timeoutMs: 1_000 })).toMatchObject({ fix: 'auth' });
  });

  it('still keeps an asked password after a save that only moves the connection to a group', async () => {
    const { svc, secrets } = service(() => ok);
    const id = ((await svc.save(pg, undefined, undefined)) as { connection: { id: string } }).connection.id;
    await svc.sessionPassword(id, 'typed');
    await svc.save({ ...pg, group: 'Ratfel' }, id, undefined);
    expect(await svc.execute(1, 'r1', id, 'SELECT 1', { timeoutMs: 1_000 })).toMatchObject({ status: 'success' });
    expect(await secrets.get(`db.${id}`)).toBe('typed');
  });

  it('never stores an asked password for a target a save changed while it signed in', async () => {
    const { svc, secrets } = service(() => ok);
    const id = ((await svc.save(pg, undefined, undefined)) as { connection: { id: string } }).connection.id;
    await svc.sessionPassword(id, 'for db.internal');
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const set = secrets.set.bind(secrets);
    let setCalls = 0;
    secrets.set = async (secretId, value) => {
      setCalls += 1;
      await gate;
      return set(secretId, value);
    };
    const run = svc.execute(1, 'r1', id, 'SELECT 1', { timeoutMs: 1_000 });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(setCalls).toBe(1);
    const moved = svc.save({ ...pg, host: 'other.internal' }, id, undefined);
    // Without the per-connection queue the save would finish here, before the held keychain write.
    await new Promise((resolve) => setTimeout(resolve, 20));
    release();
    await Promise.all([run, moved]);
    expect(await secrets.get(`db.${id}`)).toBeNull();
  });

  it('keeps an asked password in memory only for an ask-each-session connection', async () => {
    const { svc, secrets } = service(() => ok);
    const id = ((await svc.save({ ...pg, passwordMode: 'session' }, undefined, undefined)) as { connection: { id: string } }).connection.id;
    await svc.sessionPassword(id, 'typed');
    expect(await svc.execute(1, 'r1', id, 'SELECT 1', { timeoutMs: 1_000 })).toMatchObject({ status: 'success' });
    expect(await secrets.get(`db.${id}`)).toBeNull();
  });

  it('guards production: a write needs the typed name, and lifting read-only always does', async () => {
    const { svc, sent } = service(() => ok);
    const prod = ((await svc.save({ ...pg, name: 'orders-prod', env: 'prod', readOnly: true }, undefined, 'pw')) as { connection: { id: string } }).connection.id;
    expect(await svc.execute(1, 'r1', prod, 'DELETE FROM orders', { timeoutMs: 1_000 })).toMatchObject({ status: 'sql-error', fix: 'confirm-needed' });
    expect(await svc.execute(1, 'r2', prod, 'DELETE FROM orders', { timeoutMs: 1_000, readWrite: { confirmName: 'orders' } })).toMatchObject({ fix: 'confirm-needed' });
    expect(sent.some((body) => body.type === 'execute')).toBe(false);
    expect(await svc.execute(1, 'r3', prod, 'DELETE FROM orders', { timeoutMs: 1_000, readWrite: { confirmName: 'orders-prod' } })).toMatchObject({ status: 'success' });
    expect(sent.find((body) => body.type === 'execute')).toMatchObject({ readWrite: true, config: { readOnly: true } });
    // Reads on production run without a confirm.
    expect(await svc.execute(1, 'r4', prod, 'SELECT 1', { timeoutMs: 1_000 })).toMatchObject({ status: 'success' });
  });

  it('runs a forced read-only stage on its own session and never read-write, even when readWrite is passed too', async () => {
    const { svc, sent } = service(() => ok);
    const dev = ((await svc.save(pg, undefined, 'pw')) as { connection: { id: string } }).connection.id;
    const ro = ((await svc.save({ ...pg, name: 'orders-ro', readOnly: true }, undefined, 'pw')) as { connection: { id: string } }).connection.id;
    await svc.execute(1, 'x1', dev, 'DELETE FROM orders', { timeoutMs: 1_000, forceReadOnly: true, readWrite: { confirmName: 'orders-dev' } });
    await svc.execute(1, 'x2', ro, 'SELECT 1', { timeoutMs: 1_000, forceReadOnly: true });
    const executes = sent.filter((body) => body.type === 'execute');
    expect(executes.map((body) => body.readWrite)).toEqual([false, false]);
    expect(executes.map((body) => (body.config as { connectionId: string }).connectionId)).toEqual([`${dev}#xro`, `${ro}#xro`]);
  });

  it('on SQL Server runs only a proven single query without the typed name, since its batches need no semicolons', async () => {
    const { svc, sent } = service(() => ok);
    const prod = ((await svc.save({ ...pg, name: 'erp-prod', engine: 'sqlserver', port: 1433, env: 'prod', readOnly: true }, undefined, 'pw')) as { connection: { id: string } }).connection.id;
    expect(await svc.execute(1, 's1', prod, 'SELECT 1 COMMIT EXEC dbo.purge', { timeoutMs: 1_000 })).toMatchObject({ status: 'sql-error', fix: 'confirm-needed' });
    const readOnly = ((await svc.save({ ...pg, name: 'erp-ro', engine: 'sqlserver', port: 1433, readOnly: true }, undefined, 'pw')) as { connection: { id: string } }).connection.id;
    expect(await svc.execute(1, 's2', readOnly, "SELECT 1 AS [a']; DELETE FROM t; --']", { timeoutMs: 1_000 })).toMatchObject({ status: 'sql-error', fix: 'confirm-needed' });
    expect(sent.some((body) => body.type === 'execute')).toBe(false);
    expect(await svc.execute(1, 's3', readOnly, 'SELECT TOP (5) * FROM dbo.orders', { timeoutMs: 1_000 })).toMatchObject({ status: 'success' });
    expect(await svc.execute(1, 's4', readOnly, 'DELETE FROM dbo.orders WHERE id = 1', { timeoutMs: 1_000, readWrite: { confirmName: 'erp-ro' } })).toMatchObject({ status: 'success' });
    expect(sent.filter((body) => body.type === 'execute').map((body) => body.readWrite)).toEqual([false, true]);
  });

  it('turns a connect failure into connection-failed with the fix, and a statement error into sql-error', async () => {
    let fail: unknown = new SqlHostError({ message: 'password authentication failed', step: 'auth', fix: 'auth' });
    const { svc } = service(() => {
      throw fail;
    });
    const id = ((await svc.save(pg, undefined, 'pw')) as { connection: { id: string } }).connection.id;
    expect(await svc.execute(1, 'r1', id, 'SELECT 1', { timeoutMs: 1_000 })).toMatchObject({ status: 'connection-failed', fix: 'auth' });
    fail = new SqlHostError({ message: 'relation "x" does not exist' });
    expect(await svc.execute(1, 'r2', id, 'SELECT * FROM x', { timeoutMs: 1_000 })).toMatchObject({ status: 'sql-error', errorMessage: 'relation "x" does not exist' });
  });

  it('cancels its own runs only, and restarts the host when the engine cannot stop', async () => {
    const { svc, host } = service((body, options) => {
      if (body.type !== 'execute') return {};
      return new Promise((_, reject) =>
        options?.signal?.addEventListener('abort', () => reject(new SqlHostError({ message: 'The query was cancelled, but the engine could not stop it.', cancelled: true, restart: true })))
      );
    });
    const id = ((await svc.save({ name: 'f', engine: 'sqlite', path: '/data/app.db', readOnly: false, passwordMode: 'none' }, undefined, undefined)) as { connection: { id: string } }).connection.id;
    const running = svc.execute(1, 'r1', id, 'SELECT 1', { timeoutMs: 60_000 });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(await svc.cancel(2, 'r1')).toEqual({ cancelled: false });
    expect(await svc.cancel(1, 'r1')).toEqual({ cancelled: true });
    expect(await running).toMatchObject({ status: 'cancelled' });
    expect(host.kill).toHaveBeenCalledOnce();
  });
});

describe('estimates and cancel', () => {
  it('estimates one statement only, never a script or an ANALYZE', async () => {
    const { svc, sent } = service(() => 7);
    const id = ((await svc.save(pg, undefined, 'pw')) as { connection: { id: string } }).connection.id;
    expect(await svc.estimate(id, 'DELETE FROM t WHERE id = 1')).toBe(7);
    expect(await svc.estimate(id, 'SELECT 1; DELETE FROM customers')).toBeNull();
    expect(await svc.estimate(id, 'ANALYZE customers')).toBeNull();
    expect(await svc.estimate(id, '/* hidden */ ANALYZE DELETE FROM t')).toBeNull();
    expect(await svc.estimate(id, 'DELETE /*!ANALYZE*/ FROM t')).toBeNull();
    // MySQL ends this comment at the first */ and would read ANALYZE DELETE.
    expect(await svc.estimate(id, '/* /* */ ANALYZE DELETE FROM t */ DELETE FROM t')).toBeNull();
    expect(await svc.estimate(id, '  update t set a = 1')).toBe(7);
    expect(sent.filter((body) => body.type === 'estimate')).toHaveLength(2);
  });

  it('introspects with the stored password and reports failures as a message', async () => {
    const { svc, sent } = service((body) => {
      if (body.type === 'introspect') throw new SqlHostError({ message: 'permission denied for schema audit' });
      return {};
    });
    const id = ((await svc.save(pg, undefined, 'pw')) as { connection: { id: string } }).connection.id;
    expect(await svc.introspect(id, { level: 'objects', schema: 'audit' })).toEqual({ errorMessage: 'permission denied for schema audit' });
    expect(sent.at(-1)).toMatchObject({ type: 'introspect', config: { password: 'pw', address: '10.0.4.12' }, request: { level: 'objects', schema: 'audit' } });
    expect(await svc.introspect('c_missing', { level: 'schemas' })).toEqual({ errorMessage: 'Unknown connection.' });
  });

  it('asks again for a session password the server refused while introspecting', async () => {
    const { svc } = service((body) => {
      if (body.type === 'introspect') throw new SqlHostError({ message: 'password authentication failed', step: 'auth', fix: 'auth' });
      return {};
    });
    const id = ((await svc.save({ ...pg, passwordMode: 'session' }, undefined, undefined)) as { connection: { id: string } }).connection.id;
    expect(await svc.introspect(id, { level: 'schemas' })).toMatchObject({ fix: 'password-needed' });
    await svc.sessionPassword(id, 'wrong');
    expect(await svc.introspect(id, { level: 'schemas' })).toMatchObject({ fix: 'password-needed' });
    // The refused password was dropped, so the next call needs a new one before reaching the host.
    expect(await svc.introspect(id, { level: 'schemas' })).toEqual({ errorMessage: 'This connection needs its password.', fix: 'password-needed' });
  });

  it('cancels a run whose host has not started yet, without restarting it', async () => {
    const { svc, host } = service();
    const id = ((await svc.save({ name: 'f', engine: 'sqlite', path: path.join(dir, 'x.db'), readOnly: false, passwordMode: 'none' }, undefined, undefined)) as {
      connection: { id: string };
    }).connection.id;
    // As the supervisor does for a call no host has received: an abort fails it at once.
    host.call.mockImplementationOnce(
      (_op: string, _args: unknown[], options?: CallOptions) =>
        new Promise((_, reject) => options?.signal?.addEventListener('abort', () => reject(new HostError('HOST_CALL_ABORTED', 'The call was aborted'))))
    );
    const running = svc.execute(1, 'r1', id, 'SELECT 1', { timeoutMs: 60_000 });
    await vi.waitFor(() => expect(host.call).toHaveBeenLastCalledWith('execute', expect.anything(), expect.anything()));
    expect(await svc.cancel(1, 'r1')).toEqual({ cancelled: true });
    expect(await running).toMatchObject({ status: 'cancelled', errorMessage: 'The query was cancelled.' });
    expect(host.kill).not.toHaveBeenCalled();
  });

  it('restarts a host that does not answer a cancel', async () => {
    vi.useFakeTimers();
    try {
      const { svc, host } = service((body) => (body.type === 'execute' ? new Promise(() => undefined) : undefined));
      const id = ((await svc.save({ name: 'f', engine: 'sqlite', path: path.join(dir, 'x.db'), readOnly: false, passwordMode: 'none' }, undefined, undefined)) as {
        connection: { id: string };
      }).connection.id;
      const running = svc.execute(1, 'r1', id, 'SELECT 1', { timeoutMs: 60_000 });
      await vi.advanceTimersByTimeAsync(0);
      expect(await svc.cancel(1, 'r1')).toEqual({ cancelled: true });
      expect(host.kill).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(3_000);
      expect(await running).toMatchObject({ status: 'cancelled' });
      expect(host.kill).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('gives a server statement longer than SQLite to stop before restarting the host', async () => {
    vi.useFakeTimers();
    try {
      const { svc, host } = service((body) => (body.type === 'execute' ? new Promise(() => undefined) : undefined));
      const id = ((await svc.save(pg, undefined, 'hunter2')) as { connection: { id: string } }).connection.id;
      const running = svc.execute(1, 'r1', id, 'SELECT pg_sleep(60)', { timeoutMs: 120_000 });
      await vi.advanceTimersByTimeAsync(0);
      expect(await svc.cancel(1, 'r1')).toEqual({ cancelled: true });
      await vi.advanceTimersByTimeAsync(3_000);
      expect(await running).toMatchObject({ status: 'cancelled' });
      expect(host.kill).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(27_000);
      expect(host.kill).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('gives a cancelled page read on a server the same grace as its statement', async () => {
    vi.useFakeTimers();
    try {
      const { svc, host } = service((body) =>
        body.type === 'execute' ? { columns: [], rows: [], rowCount: 0, hasMore: true } : body.type === 'fetch' ? new Promise(() => undefined) : undefined
      );
      const id = ((await svc.save(pg, undefined, 'hunter2')) as { connection: { id: string } }).connection.id;
      expect(await svc.execute(1, 'r1', id, 'SELECT * FROM orders', { timeoutMs: 60_000 })).toMatchObject({ hasMore: true });
      const reading = svc.fetch(1, 'r1', 100, 1_000_000);
      await vi.advanceTimersByTimeAsync(0);
      expect(await svc.cancel(1, 'r1')).toEqual({ cancelled: true });
      await vi.advanceTimersByTimeAsync(3_000);
      expect(await reading).toMatchObject({ done: true });
      expect(host.kill).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(27_000);
      expect(host.kill).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('reports a server timeout on time while the statement is still stopping', async () => {
    vi.useFakeTimers();
    try {
      const { svc, host } = service((body) => (body.type === 'execute' ? new Promise(() => undefined) : undefined));
      const id = ((await svc.save(pg, undefined, 'hunter2')) as { connection: { id: string } }).connection.id;
      let settled = false;
      const running = svc.execute(1, 'r1', id, 'SELECT pg_sleep(60)', { timeoutMs: 10_000 }).finally(() => (settled = true));
      await vi.advanceTimersByTimeAsync(12_999);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(await running).toMatchObject({ status: 'timeout' });
      expect(host.kill).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('closes a result a server returns after the cancel was answered', async () => {
    vi.useFakeTimers();
    try {
      let finish: (value: unknown) => void = () => undefined;
      const { svc, sent } = service((body) => (body.type === 'execute' ? new Promise((resolve) => (finish = resolve)) : undefined));
      const id = ((await svc.save(pg, undefined, 'hunter2')) as { connection: { id: string } }).connection.id;
      const running = svc.execute(1, 'r1', id, 'SELECT * FROM orders', { timeoutMs: 60_000 });
      await vi.advanceTimersByTimeAsync(0);
      await svc.cancel(1, 'r1');
      await vi.advanceTimersByTimeAsync(3_000);
      expect(await running).toMatchObject({ status: 'cancelled' });
      finish({ columns: [], rows: [], rowCount: 0, hasMore: true });
      await vi.advanceTimersByTimeAsync(0);
      expect(sent).toContainEqual({ type: 'close-run', runId: '1:r1' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('answers a cancel within three seconds when closing an idle server result hangs', async () => {
    vi.useFakeTimers();
    try {
      const { svc } = service((body) =>
        body.type === 'execute' ? { columns: [], rows: [], rowCount: 0, hasMore: true } : body.type === 'close-run' ? new Promise(() => undefined) : undefined
      );
      const id = ((await svc.save(pg, undefined, 'hunter2')) as { connection: { id: string } }).connection.id;
      expect(await svc.execute(1, 'r1', id, 'SELECT * FROM orders', { timeoutMs: 60_000 })).toMatchObject({ hasMore: true });
      let answered = false;
      const cancelling = svc.cancel(1, 'r1').then((result) => ((answered = true), result));
      await vi.advanceTimersByTimeAsync(3_000);
      expect(answered).toBe(true);
      expect(await cancelling).toEqual({ cancelled: true });
    } finally {
      vi.useRealTimers();
    }
  });

  it('releases the host run when a cancelled statement finished anyway', async () => {
    const { svc, sent } = service((body, options) =>
      body.type === 'execute'
        ? new Promise((resolve) => options?.signal?.addEventListener('abort', () => resolve({ columns: [], rows: [], rowCount: 0, hasMore: true })))
        : undefined
    );
    const id = ((await svc.save({ name: 'f', engine: 'sqlite', path: path.join(dir, 'x.db'), readOnly: false, passwordMode: 'none' }, undefined, undefined)) as {
      connection: { id: string };
    }).connection.id;
    const running = svc.execute(1, 'r1', id, 'SELECT 1', { timeoutMs: 60_000 });
    await vi.waitFor(() => expect(sent.some((body) => body.type === 'execute')).toBe(true));
    expect(await svc.cancel(1, 'r1')).toEqual({ cancelled: true });
    await running;
    await vi.waitFor(() => expect(sent).toContainEqual({ type: 'close-run', runId: '1:r1' }));
  });

  it('times out a run even after a newer run on the same connection replaced it', async () => {
    const { svc } = service((body, options) =>
      body.type === 'execute' && body.runId === '1:r1'
        ? new Promise((_, reject) => options?.signal?.addEventListener('abort', () => reject(new HostError('HOST_CALL_ABORTED', 'The call was aborted'))))
        : {}
    );
    const id = ((await svc.save({ name: 'f', engine: 'sqlite', path: path.join(dir, 'x.db'), readOnly: false, passwordMode: 'none' }, undefined, undefined)) as {
      connection: { id: string };
    }).connection.id;
    const first = svc.execute(1, 'r1', id, 'SELECT 1', { timeoutMs: 50 });
    expect(await svc.execute(1, 'r2', id, 'SELECT 2', { timeoutMs: 1_000 })).toMatchObject({ status: 'success' });
    expect(await first).toMatchObject({ status: 'timeout' });
  });

  it('keeps an in-flight run cancellable after a second run starts and drops settled cursors', async () => {
    const { svc } = service((body, options) => {
      if (body.type === 'execute' && body.runId === '1:r1') {
        return new Promise((_, reject) =>
          options?.signal?.addEventListener('abort', () => reject(new HostError('HOST_CALL_ABORTED', 'The call was aborted')))
        );
      }
      if (body.type === 'execute' && body.runId === '1:r2') {
        return { columns: [], rows: [], rowCount: 0, tooLarge: false, rowCountIsLowerBound: false, hasMore: true };
      }
      return {};
    });
    const id = ((await svc.save({ name: 'f', engine: 'sqlite', path: path.join(dir, 'x.db'), readOnly: false, passwordMode: 'none' }, undefined, undefined)) as {
      connection: { id: string };
    }).connection.id;
    const first = svc.execute(1, 'r1', id, 'SELECT 1', { timeoutMs: 60_000 });
    expect(await svc.execute(1, 'r2', id, 'SELECT 2', { timeoutMs: 1_000 })).toMatchObject({ status: 'success' });
    // First run is still in flight and reachable by cancel().
    expect(await svc.cancel(1, 'r1')).toEqual({ cancelled: true });
    expect(await first).toMatchObject({ status: 'cancelled' });
    // Starting r3 drops settled cursor r2 from the map.
    expect(await svc.execute(1, 'r3', id, 'SELECT 3', { timeoutMs: 1_000 })).toMatchObject({ status: 'success' });
    expect(await svc.cancel(1, 'r2')).toEqual({ cancelled: false });
  });

  it('closes a replaced run that settles with more rows instead of leaving its cursor open', async () => {
    let finishFirst: (value: unknown) => void = () => undefined;
    const more = { columns: [], rows: [], rowCount: 0, tooLarge: false, rowCountIsLowerBound: false, hasMore: true };
    const { svc, sent } = service((body) => {
      if (body.type === 'execute' && body.runId === '1:r1') return new Promise((resolve) => (finishFirst = resolve));
      if (body.type === 'execute') return more;
      return {};
    });
    const id = ((await svc.save({ name: 'f', engine: 'sqlite', path: path.join(dir, 'x.db'), readOnly: false, passwordMode: 'none' }, undefined, undefined)) as {
      connection: { id: string };
    }).connection.id;
    const first = svc.execute(1, 'r1', id, 'SELECT 1', { timeoutMs: 60_000 });
    await vi.waitFor(() => expect(sent).toContainEqual(expect.objectContaining({ type: 'execute', runId: '1:r1' })));
    expect(await svc.execute(1, 'r2', id, 'SELECT 2', { timeoutMs: 1_000 })).toMatchObject({ status: 'success' });
    finishFirst(more);
    expect(await first).toMatchObject({ status: 'success' });
    await vi.waitFor(() => expect(sent).toContainEqual({ type: 'close-run', runId: '1:r1' }));
    expect(sent).not.toContainEqual({ type: 'close-run', runId: '1:r2' });
    expect(await svc.cancel(1, 'r1')).toEqual({ cancelled: false });
  });
});


describe('testing a connection', () => {
  it('lists resolve, policy, TCP, TLS, auth and server with timings', async () => {
    const { svc } = service((body) =>
      body.type === 'test' ? { tcpMs: 9, connectMs: 35, serverMs: 4, serverVersion: 'PostgreSQL 16.4', tls: { subject: 'db.internal', validTo: 'Feb  1 2027' } } : {}
    );
    const result = await svc.test({ draft: pg, password: 'pw' });
    expect(result.ok).toBe(true);
    expect(result.steps.map((step) => `${step.id}:${step.status}`)).toEqual(['resolve:ok', 'policy:ok', 'tcp:ok', 'tls:ok', 'auth:ok', 'server:ok']);
    expect(result.steps.find((step) => step.id === 'policy')?.detail).toBe('private');
    expect(result.steps.find((step) => step.id === 'tls')?.detail).toBe('verify-full · CN db.internal · expires Feb  1 2027');
    expect(result.serverVersion).toBe('PostgreSQL 16.4');
  });

  it('shows TLS as skipped whenever the driver reports a plain session, whatever the engine', async () => {
    const { svc } = service((body) => (body.type === 'test' ? { tcpMs: 2, connectMs: 5, serverMs: 1, serverVersion: 'ClickHouse 24.8', encrypted: false } : {}));
    const result = await svc.test({ draft: { ...pg, engine: 'clickhouse', port: 8123, ssl: { mode: 'prefer' } }, password: 'pw' });
    expect(result.steps.find((step) => step.id === 'tls')).toMatchObject({ status: 'skipped', detail: 'prefer' });
  });

  it('names the step that failed and the fix', async () => {
    const { svc } = service(() => {
      throw new SqlHostError({ message: 'self-signed certificate in certificate chain', step: 'tls', fix: 'tls-untrusted' });
    });
    const result = await svc.test({ draft: pg, password: 'pw' });
    expect(result.ok).toBe(false);
    expect(result.steps.at(-1)).toMatchObject({ id: 'tls', status: 'failed', fix: 'tls-untrusted' });
  });
});

describe('SSH tunnels and safety switches', () => {
  const tunnelled: SqlConnectionDraft = {
    ...pg,
    ssh: { host: 'bastion.example.net', port: 22, user: 'deploy', auth: 'password', secretMode: 'keychain', jumps: undefined },
  };

  it('resolves and checks the first hop, keeps the SSH password apart, and lets the bastion resolve the database', async () => {
    const { svc, sent, secrets, looked } = service(() => ({ connectMs: 1, serverMs: 1, serverVersion: 'PostgreSQL 16', tcpMs: 1, sshMs: 2 }));
    const saved = (await svc.save(tunnelled, undefined, 'db-pw', 'ssh-pw')) as { connection: { id: string; hasSshSecret: boolean } };
    expect(saved.connection.hasSshSecret).toBe(true);
    expect(await secrets.get(`db.${saved.connection.id}.ssh`)).toBe('ssh-pw');
    const result = await svc.test({ connectionId: saved.connection.id });
    expect(looked).toEqual(['bastion.example.net']);
    expect(result.steps.map((step) => step.id)).toEqual(['resolve', 'policy', 'tcp', 'ssh', 'tls', 'auth', 'server']);
    expect(result.steps.find((step) => step.id === 'ssh')?.detail).toBe('bastion.example.net → db.internal:5432');
    const config = sent.at(-1)!.config as Record<string, unknown>;
    expect(config).not.toHaveProperty('address');
    expect(config.ssh).toMatchObject({ auth: 'password', password: 'ssh-pw', target: { host: 'db.internal', port: 5432 }, hops: [{ host: '10.0.4.12', label: { host: 'bastion.example.net' } }] });
  });

  it('refuses a private first hop when the connection does not allow one', async () => {
    const { svc, sent } = service(() => ({}), { lookupAddress: '192.168.1.20' });
    const id = ((await svc.save({ ...tunnelled, allowPrivateHost: false }, undefined, 'pw', 'ssh')) as { connection: { id: string } }).connection.id;
    const result = await svc.test({ connectionId: id });
    expect(result.steps.at(-1)).toMatchObject({ id: 'policy', status: 'failed', fix: 'blocked-host' });
    expect(sent.filter((body) => body.type === 'test')).toHaveLength(0);
  });

  it('asks for a session SSH password, and again after the bastion refused it', async () => {
    const { svc } = service((body) => {
      if (body.type === 'execute') throw new SqlHostError({ message: 'All configured authentication methods failed', step: 'ssh', fix: 'ssh-auth' });
      return {};
    });
    const draft = { ...tunnelled, ssh: { ...tunnelled.ssh!, secretMode: 'session' as const } };
    const id = ((await svc.save(draft, undefined, 'pw')) as { connection: { id: string } }).connection.id;
    expect(await svc.execute(1, 'r1', id, 'SELECT 1', { timeoutMs: 1000 })).toMatchObject({ fix: 'ssh-password-needed' });
    expect(await svc.sessionPassword(id, 'wrong', 'ssh')).toEqual({ ok: true });
    expect(await svc.execute(1, 'r2', id, 'SELECT 1', { timeoutMs: 1000 })).toMatchObject({ status: 'connection-failed', fix: 'ssh-password-needed' });
    // The refused password was dropped.
    expect(await svc.execute(1, 'r3', id, 'SELECT 1', { timeoutMs: 1000 })).toMatchObject({ errorMessage: expect.stringMatching(/SSH sign-in needs/) });
  });

  it('forgets both secrets when the bastion changes without new ones, since another machine answers for the database', async () => {
    const { svc, secrets } = service();
    const id = ((await svc.save(tunnelled, undefined, 'pw', 'ssh-pw')) as { connection: { id: string } }).connection.id;
    await svc.save({ ...tunnelled, ssh: { ...tunnelled.ssh!, host: 'other-bastion' } }, id, undefined);
    expect(await secrets.get(`db.${id}.ssh`)).toBeNull();
    expect(await secrets.get(`db.${id}`)).toBeNull();
  });

  it('forgets the database password when a tunnel is added, and the SSH secret when the jump chain changes', async () => {
    const { svc, secrets } = service();
    const direct = ((await svc.save(pg, undefined, 'pw')) as { connection: { id: string } }).connection.id;
    await svc.save(tunnelled, direct, undefined, 'ssh-pw');
    expect(await secrets.get(`db.${direct}`)).toBeNull();
    const keyed = { ...pg, ssh: { host: 'bastion', port: 22, user: 'deploy', auth: 'key' as const, keyPath: '/home/me/.ssh/id_ed25519', secretMode: 'keychain' as const, jumps: [{ host: 'jump-a', port: 22, user: 'deploy' }] } };
    svc.chooseSshKey('/home/me/.ssh/id_ed25519');
    const id = ((await svc.save(keyed, undefined, 'pw', 'passphrase')) as { connection: { id: string } }).connection.id;
    await svc.save({ ...keyed, ssh: { ...keyed.ssh, jumps: [{ host: 'jump-b', port: 22, user: 'deploy' }] } }, id, 'pw');
    expect(await secrets.get(`db.${id}.ssh`)).toBeNull();
    // Same chain, nothing forgotten.
    await svc.save({ ...keyed, ssh: { ...keyed.ssh, jumps: [{ host: 'jump-b', port: 22, user: 'deploy' }] } }, id, undefined, 'passphrase');
    await svc.save({ ...keyed, name: 'renamed', ssh: { ...keyed.ssh, jumps: [{ host: 'jump-b', port: 22, user: 'deploy' }] } }, id, undefined);
    expect(await secrets.get(`db.${id}.ssh`)).toBe('passphrase');
    expect(await secrets.get(`db.${id}`)).toBe('pw');
  });

  it('asks for the typed name before any write when Confirm every write is on', async () => {
    const { svc, sent } = service(() => ({ columns: [], rows: [], rowCount: 0, tooLarge: false, rowCountIsLowerBound: false, hasMore: false, affectedRows: 1 }));
    const id = ((await svc.save({ ...pg, confirmWrites: true }, undefined, 'pw')) as { connection: { id: string } }).connection.id;
    expect(await svc.execute(1, 'w1', id, 'DELETE FROM t', { timeoutMs: 1000 })).toMatchObject({ fix: 'confirm-needed' });
    expect(await svc.execute(1, 'w2', id, 'SELECT 1', { timeoutMs: 1000 })).toMatchObject({ status: 'success' });
    expect(await svc.execute(1, 'w3', id, 'DELETE FROM t', { timeoutMs: 1000, readWrite: { confirmName: 'orders-dev' } })).toMatchObject({ status: 'success' });
    expect(sent.filter((body) => body.type === 'execute')).toHaveLength(2);
  });

  it('offers a key no one trusts in the test report, and trusts exactly that key once', async () => {
    const fingerprint = `SHA256:${'k'.repeat(43)}`;
    const { svc } = service((body) => {
      if (body.type === 'test') throw new SqlHostError({ message: 'unknown key', step: 'ssh', fix: 'ssh-host-unknown', hostKey: { host: 'bastion.example.net', port: 22, type: 'ssh-ed25519', fingerprint } });
      return {};
    });
    const id = ((await svc.save(tunnelled, undefined, 'pw', 'ssh-pw')) as { connection: { id: string } }).connection.id;
    const result = await svc.test({ connectionId: id });
    expect(result.steps.at(-1)).toEqual({ id: 'ssh', status: 'failed', detail: 'unknown key', fix: 'ssh-host-unknown', hostKey: { host: 'bastion.example.net', port: 22, fingerprint } });
    expect(await svc.trustHostKey('bastion.example.net', 22, `SHA256:${'x'.repeat(43)}`)).toBe(false);
    expect(await svc.trustHostKey('bastion.example.net', 22, fingerprint)).toBe(true);
  });

  it('takes a key inside ~/.ssh only once the user chose it, and keeps one already saved', async () => {
    const { svc, sent } = service();
    const keyed = { ...pg, ssh: { host: 'bastion', port: 22, user: 'deploy', auth: 'key' as const, keyPath: '/home/me/.ssh/id_work', secretMode: 'none' as const } };
    expect(await svc.save(keyed, undefined, 'pw')).toEqual({ ok: false, reason: 'invalid' });
    const test = await svc.test({ draft: keyed });
    expect(test.steps).toEqual([{ id: 'ssh', status: 'failed', detail: 'Choose the key file again with Choose key.', fix: 'ssh-key' }]);
    expect(sent.filter((body) => body.type === 'test')).toHaveLength(0);
    svc.chooseSshKey('/home/me/.ssh/id_work');
    const saved = (await svc.save(keyed, undefined, 'pw')) as { ok: boolean; connection: { id: string } };
    expect(saved.ok).toBe(true);
    // The next launch still takes the saved key, and not another one inside ~/.ssh.
    const later = service();
    expect(await later.svc.save(keyed, undefined, 'pw')).toMatchObject({ ok: true });
    expect(await later.svc.save({ ...keyed, ssh: { ...keyed.ssh, keyPath: '/home/me/.ssh/id_other' } }, undefined, 'pw')).toEqual({ ok: false, reason: 'invalid' });
  });
});


describe('staged edits', () => {
  const detail = (primaryKey: boolean) => ({
    detail: {
      columns: [
        { name: 'id', type: 'integer', nullable: false, primaryKey },
        { name: 'city', type: 'text', nullable: true },
      ],
    },
  });
  const changes = { updates: [{ key: { id: '7' }, values: { city: "O'Hare" } }], deletes: [], inserts: [] };
  const respond = (primaryKey = true) => (body: Record<string, unknown>) => (body.type === 'introspect' ? detail(primaryKey) : body.type === 'apply-edits' ? { applied: 1 } : {});

  it('binds SQL Server values as @p1, @p2… and never edits a ClickHouse table, whose sorting key is not unique', async () => {
    const { svc, sent } = service(respond());
    const erp = ((await svc.save({ ...pg, name: 'erp', engine: 'sqlserver', port: 1433 }, undefined, 'pw')) as { connection: { id: string } }).connection.id;
    expect(await svc.applyEdits(erp, { schema: 'dbo', name: 'orders' }, changes)).toEqual({ ok: true, applied: 1 });
    expect(sent.find((body) => body.type === 'apply-edits')).toMatchObject({ statements: [{ sql: 'UPDATE [dbo].[orders] SET [city] = @p1 WHERE [id] = @p2' }] });
    sent.length = 0;
    const events = ((await svc.save({ ...pg, name: 'events', engine: 'clickhouse', port: 8443 }, undefined, 'pw')) as { connection: { id: string } }).connection.id;
    expect(await svc.applyEdits(events, { schema: 'analytics', name: 'events' }, changes)).toEqual({ ok: false, reason: 'not-editable' });
    expect(sent.some((body) => body.type === 'introspect' || body.type === 'apply-edits')).toBe(false);
  });

  it('builds the SQL in main from its own read of the primary key and applies it on its own request', async () => {
    const { svc, sent } = service(respond());
    const id = ((await svc.save(pg, undefined, 'pw')) as { connection: { id: string } }).connection.id;
    expect(await svc.applyEdits(id, { schema: 'public', name: 'orders' }, changes)).toEqual({ ok: true, applied: 1 });
    expect(sent.find((body) => body.type === 'introspect')).toMatchObject({ request: { level: 'detail', schema: 'public', name: 'orders', kind: 'table' } });
    expect(sent.find((body) => body.type === 'apply-edits')).toMatchObject({
      statements: [{ sql: 'UPDATE "public"."orders" SET "city" = $1 WHERE "id" = $2', params: ["O'Hare", '7'] }],
      config: { password: 'pw' },
    });
  });

  it('never edits read-only or production connections, and asks the typed name when every write must be confirmed', async () => {
    const { svc, sent } = service(respond());
    const save = async (draft: typeof pg) => ((await svc.save(draft, undefined, 'pw')) as { connection: { id: string } }).connection.id;
    expect(await svc.applyEdits(await save({ ...pg, readOnly: true }), { schema: 'public', name: 'orders' }, changes)).toEqual({ ok: false, reason: 'read-only' });
    expect(await svc.applyEdits(await save({ ...pg, name: 'p', env: 'prod' }), { schema: 'public', name: 'orders' }, changes)).toEqual({ ok: false, reason: 'production' });
    const careful = await save({ ...pg, name: 'careful', confirmWrites: true });
    expect(await svc.applyEdits(careful, { schema: 'public', name: 'orders' }, changes)).toEqual({ ok: false, reason: 'confirm-needed' });
    expect(sent.some((body) => body.type === 'apply-edits')).toBe(false);
    expect(await svc.applyEdits(careful, { schema: 'public', name: 'orders' }, changes, 'careful')).toEqual({ ok: true, applied: 1 });
  });

  it('refuses a table without a primary key and a change keyed by anything but the whole key', async () => {
    const keyless = service(respond(false));
    const id = ((await keyless.svc.save(pg, undefined, 'pw')) as { connection: { id: string } }).connection.id;
    expect(await keyless.svc.applyEdits(id, { schema: 'public', name: 'orders' }, changes)).toEqual({ ok: false, reason: 'not-editable' });
    const keyed = service(respond());
    const other = ((await keyed.svc.save(pg, undefined, 'pw')) as { connection: { id: string } }).connection.id;
    expect(await keyed.svc.applyEdits(other, { schema: 'public', name: 'orders' }, { ...changes, updates: [{ key: { city: 'x' }, values: { city: 'y' } }] })).toEqual({ ok: false, reason: 'invalid' });
    expect(keyed.sent.some((body) => body.type === 'apply-edits')).toBe(false);
  });

  it('says why when the transaction rolled back', async () => {
    const { svc } = service((body) => {
      if (body.type === 'introspect') return detail(true);
      throw new SqlHostError({ message: 'Change 1 would touch 0 rows instead of one.', edit: { kind: 'conflict', change: 1, touched: 0 } });
    });
    const id = ((await svc.save(pg, undefined, 'pw')) as { connection: { id: string } }).connection.id;
    expect(await svc.applyEdits(id, { schema: 'public', name: 'orders' }, changes)).toMatchObject({ ok: false, reason: 'failed', edit: { kind: 'conflict', change: 1, touched: 0 } });
  });
});

describe('HTTP engines', () => {
  const neon: SqlConnectionDraft = { name: 'shop', engine: 'neon', host: 'ep-cool-1.us-east-2.aws.neon.tech', port: 443, database: 'shop', user: 'app', ssl: { mode: 'verify-full' }, readOnly: false, passwordMode: 'keychain' };
  const d1: SqlConnectionDraft = { name: 'edge', engine: 'd1', d1: { accountId: 'a'.repeat(32), databaseId: '0f0e0d0c-1111-2222-3333-444455556666' }, readOnly: true, passwordMode: 'keychain' };
  const rows = { columns: [], rows: [], rowCount: 0, tooLarge: false, rowCountIsLowerBound: false, hasMore: false };

  it("resolves and pins Neon's API host, and names the database host for the connection string", async () => {
    const { svc, sent, looked } = service(() => rows, { lookupAddress: '3.3.3.3' });
    const saved = await svc.save(neon, undefined, 'pw');
    const id = (saved as { connection: { id: string } }).connection.id;
    await svc.execute(1, 'r1', id, 'SELECT 1', { timeoutMs: 1_000 });
    expect(looked).toEqual(['api.us-east-2.aws.neon.tech']);
    expect(sent[sent.length - 1]).toMatchObject({
      type: 'execute',
      config: { engine: 'neon', address: '3.3.3.3', servername: 'api.us-east-2.aws.neon.tech', port: 443, ssl: { mode: 'verify-full' }, host: 'ep-cool-1.us-east-2.aws.neon.tech', database: 'shop', user: 'app', password: 'pw' },
    });
  });

  it("sends D1 to Cloudflare's API, and runs only proven reads on a read-only D1 connection", async () => {
    const { svc, sent, looked } = service(() => rows, { lookupAddress: '104.16.0.1' });
    const saved = await svc.save(d1, undefined, 'cf-token');
    const id = (saved as { connection: { id: string } }).connection.id;
    await svc.execute(1, 'r1', id, 'SELECT * FROM users', { timeoutMs: 1_000 });
    expect(looked).toEqual(['api.cloudflare.com']);
    expect(sent[sent.length - 1]).toMatchObject({ config: { engine: 'd1', servername: 'api.cloudflare.com', port: 443, d1: d1.d1, password: 'cf-token', readOnly: true } });
    const before = sent.length;
    expect(await svc.execute(1, 'r2', id, 'PRAGMA table_list', { timeoutMs: 1_000 })).toMatchObject({ status: 'sql-error', fix: 'confirm-needed' });
    expect(sent.length).toBe(before);
    expect(await svc.applyEdits(id, { schema: 'main', name: 'users' }, { updates: [], deletes: [], inserts: [] })).toEqual({ ok: false, reason: 'read-only' });
  });

  it('asks for the D1 token again once the database id changes', async () => {
    const { svc, secrets } = service();
    const saved = await svc.save({ ...d1, readOnly: false }, undefined, 'cf-token');
    const id = (saved as { connection: { id: string } }).connection.id;
    await svc.save({ ...d1, readOnly: false, d1: { ...d1.d1!, databaseId: '0f0e0d0c-1111-2222-3333-999999999999' } }, id, undefined);
    expect(await secrets.get(`db.${id}`)).toBeNull();
  });
});

describe('libSQL over plain HTTP', () => {
  const local: SqlConnectionDraft = { name: 'sqld', engine: 'libsql', host: 'db.example.com', port: 8080, ssl: { mode: 'disable' }, readOnly: false, passwordMode: 'keychain' };

  it('sends a token over plain HTTP only to a private or local address', async () => {
    const publicHost = service(() => ({ columns: [], rows: [], rowCount: 0, tooLarge: false, rowCountIsLowerBound: false, hasMore: false }), { lookupAddress: '93.184.216.34' });
    const saved = await publicHost.svc.save(local, undefined, 'token');
    const id = (saved as { connection: { id: string } }).connection.id;
    expect(await publicHost.svc.execute(1, 'r1', id, 'SELECT 1', { timeoutMs: 1_000 })).toMatchObject({ status: 'blocked-target', fix: 'blocked-host' });
    expect(publicHost.sent.some((body) => body.type === 'execute')).toBe(false);
    const test = await publicHost.svc.test({ draft: local, password: 'token' });
    expect(test.steps.at(-1)).toMatchObject({ id: 'policy', status: 'failed' });

    const privateHost = service(() => ({ columns: [], rows: [], rowCount: 0, tooLarge: false, rowCountIsLowerBound: false, hasMore: false }), { lookupAddress: '10.0.4.12' });
    const kept = await privateHost.svc.save(local, undefined, 'token');
    expect(await privateHost.svc.execute(1, 'r1', (kept as { connection: { id: string } }).connection.id, 'SELECT 1', { timeoutMs: 1_000 })).toMatchObject({ status: 'success' });
  });
});

describe('session reset on owner reload and concurrency races', () => {
  const emptyRows = (sessionToken?: string) => ({
    columns: [],
    rows: [],
    rowCount: 0,
    tooLarge: false,
    rowCountIsLowerBound: false,
    hasMore: false,
    ...(sessionToken ? { sessionToken } : {}),
  });

  const sqliteDraft = (name: string): SqlConnectionDraft => ({
    name,
    engine: 'sqlite',
    path: path.join(dir, `${name}.sqlite`),
    readOnly: false,
    passwordMode: 'none',
  });

  it('does not wake a stopped SQL host on releaseOwner', async () => {
    const { svc, host, sent } = service(body => (body.type === 'execute' ? emptyRows('h1:1') : { disconnected: true }));
    const saved = await svc.save(sqliteDraft('stopped-db'), undefined, undefined);
    if (!saved.ok) throw new Error('save failed');
    await svc.execute(1, 'r1', saved.connection.id, 'SELECT 1', { timeoutMs: 1_000 });

    sent.length = 0;
    host.state = 'stopped';
    svc.releaseOwner(1);
    expect(sent).toEqual([]);
    expect(await svc.consumeSessionResetNotice(1)).toBeNull();
  });

  it('disconnects sole-owned sessions on destroyed window without storing a notice, and discards in-flight batch notices after destroy', async () => {
    let resolveDisconnect!: (value: unknown) => void;
    let deferSessionDisconnect = true;
    const { svc, sent } = service(body => {
      if (body.type === 'execute') return emptyRows('h1:1');
      if (body.type === 'disconnect' && body.scope === 'session') {
        if (deferSessionDisconnect) {
          deferSessionDisconnect = false;
          return new Promise(resolve => {
            resolveDisconnect = resolve;
          });
        }
        return { disconnected: true, inTransaction: true };
      }
      return { disconnected: false };
    });

    const saved = await svc.save(sqliteDraft('crash-then-close'), undefined, undefined);
    if (!saved.ok) throw new Error('save failed');
    sent.length = 0;

    await svc.execute(1, 'r1', saved.connection.id, 'BEGIN', { timeoutMs: 1_000 });
    // First release: render-process-gone (not destroyed yet) starts async disconnect.
    svc.releaseOwner(1, { destroyed: false });
    await vi.waitFor(() => expect(resolveDisconnect).toBeTypeOf('function'));

    // User closes the window before disconnect settles -> destroyed: true invalidates the in-flight batch.
    svc.releaseOwner(1, { destroyed: true });
    resolveDisconnect({ disconnected: true, inTransaction: true });
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(await svc.consumeSessionResetNotice(1)).toBeNull();

    // Direct destroy disconnects the session with scope 'session' and leaves no notice.
    await svc.execute(2, 'r2', saved.connection.id, 'BEGIN', { timeoutMs: 1_000 });
    sent.length = 0;
    svc.releaseOwner(2, { destroyed: true });
    expect(sent).toEqual([{ type: 'disconnect', connectionId: saved.connection.id, scope: 'session' }]);
    expect(await svc.consumeSessionResetNotice(2)).toBeNull();
  });

  it('awaits in-flight disconnect in consumeSessionResetNotice, clears pendingResetWork in finally, and records HOST_STOPPED and HOST_CALL_TIMEOUT as unknown', async () => {
    let resolveFirst!: (value: unknown) => void;
    let mode: 'deferred' | 'stopped' | 'timeout' = 'deferred';
    const { svc } = service(body => {
      if (body.type === 'execute') return emptyRows('h1:1');
      if (body.type === 'disconnect' && body.scope === 'session') {
        if (mode === 'deferred') {
          return new Promise(resolve => {
            resolveFirst = resolve;
          });
        }
        if (mode === 'stopped') throw new HostError('HOST_STOPPED', 'stopped');
        throw new HostError('HOST_CALL_TIMEOUT', 'timeout');
      }
      return { disconnected: false };
    });

    const saved = await svc.save(sqliteDraft('async-db'), undefined, undefined);
    if (!saved.ok) throw new Error('save failed');

    // 1. Deferred success awaited by consumeSessionResetNotice; second consume returns null without hanging.
    await svc.execute(1, 'r1', saved.connection.id, 'SELECT 1', { timeoutMs: 1_000 });
    svc.releaseOwner(1);
    const pendingConsume = svc.consumeSessionResetNotice(1);
    await vi.waitFor(() => expect(resolveFirst).toBeTypeOf('function'));
    resolveFirst({ disconnected: true, inTransaction: true });
    expect(await pendingConsume).toEqual({ rolledBack: ['async-db'], unknown: [], restarted: [] });
    expect(await svc.consumeSessionResetNotice(1)).toBeNull();

    // 2. HOST_STOPPED during disconnect -> unknown bucket; second consume returns null.
    mode = 'stopped';
    await svc.execute(1, 'r2', saved.connection.id, 'BEGIN', { timeoutMs: 1_000 });
    svc.releaseOwner(1);
    expect(await svc.consumeSessionResetNotice(1)).toEqual({ rolledBack: [], unknown: ['async-db'], restarted: [] });
    expect(await svc.consumeSessionResetNotice(1)).toBeNull();

    // 3. HOST_CALL_TIMEOUT during disconnect -> unknown bucket; second consume returns null.
    mode = 'timeout';
    await svc.execute(1, 'r3', saved.connection.id, 'BEGIN', { timeoutMs: 1_000 });
    svc.releaseOwner(1);
    expect(await svc.consumeSessionResetNotice(1)).toEqual({ rolledBack: [], unknown: ['async-db'], restarted: [] });
    expect(await svc.consumeSessionResetNotice(1)).toBeNull();
  });

  it('records unknown when an un-cancellable SQLite query in flight triggers host.kill during reload', async () => {
    const { svc, host } = service((body, options) => {
      if (body.type === 'execute') {
        return new Promise((_resolve, reject) => {
          options?.signal?.addEventListener(
            'abort',
            () => reject(new SqlHostError({ message: 'cannot cancel', cancelled: true, restart: true })),
            { once: true }
          );
        });
      }
      if (body.type === 'disconnect' && body.scope === 'session') {
        throw new HostError('HOST_STOPPED', 'killed');
      }
      return { disconnected: false };
    });

    const saved = await svc.save(sqliteDraft('busy-sqlite'), undefined, undefined);
    if (!saved.ok) throw new Error('save failed');

    const running = svc.execute(1, 'r1', saved.connection.id, 'SELECT 1', { timeoutMs: 10_000 });
    await vi.waitFor(() => expect(host.call).toHaveBeenCalledWith('execute', expect.anything(), expect.anything()));

    svc.releaseOwner(1);
    expect(await running).toMatchObject({ status: 'cancelled' });
    expect(host.kill).toHaveBeenCalled();
    expect(await svc.consumeSessionResetNotice(1)).toEqual({ rolledBack: [], unknown: ['busy-sqlite'], restarted: [] });
  });

  it('does not leave phantom owners on failed connect or pre-host abort, while preserving ownership on host-side cancel', async () => {
    let failNext: 'tcp' | 'aborted-unsent' | 'cancelled-on-host' | null = null;
    const { svc, sent } = service(body => {
      if (body.type === 'execute') {
        if (failNext === 'tcp') {
          failNext = null;
          throw new SqlHostError({ message: 'unreachable', step: 'tcp', fix: 'unreachable' });
        }
        if (failNext === 'aborted-unsent') {
          failNext = null;
          throw new HostError('HOST_CALL_ABORTED', 'aborted before send');
        }
        if (failNext === 'cancelled-on-host') {
          failNext = null;
          throw new SqlHostError({ message: 'The query was cancelled.', cancelled: true });
        }
        return emptyRows('h1:1');
      }
      if (body.type === 'disconnect') return { disconnected: true, inTransaction: false };
      return {};
    });

    const saved = await svc.save({ ...pg, passwordMode: 'session' }, undefined, undefined);
    if (!saved.ok) throw new Error('save failed');

    // Password-needed GuardError by owner 1 leaves no phantom owner.
    expect(await svc.execute(1, 'r0', saved.connection.id, 'SELECT 1', { timeoutMs: 1_000 })).toMatchObject({
      status: 'connection-failed',
      fix: 'password-needed',
    });
    await svc.sessionPassword(saved.connection.id, 'pw');

    // TCP connect error by owner 1 leaves no phantom owner.
    failNext = 'tcp';
    expect(await svc.execute(1, 'r1', saved.connection.id, 'SELECT 1', { timeoutMs: 1_000 })).toMatchObject({
      status: 'connection-failed',
    });

    // Pre-host abort (HOST_CALL_ABORTED -> notSent) by owner 1 leaves no phantom owner.
    failNext = 'aborted-unsent';
    expect(await svc.execute(1, 'r2', saved.connection.id, 'SELECT 1', { timeoutMs: 1_000 })).toMatchObject({
      status: 'cancelled',
    });

    // Owner 2 connects and reloads -> disconnects immediately because owner 1 was never stuck as an owner.
    await svc.execute(2, 'r3', saved.connection.id, 'SELECT 1', { timeoutMs: 1_000 });
    sent.length = 0;
    svc.releaseOwner(2);
    expect(sent).toEqual([{ type: 'disconnect', connectionId: saved.connection.id, scope: 'session' }]);
    expect(await svc.consumeSessionResetNotice(2)).toEqual({ rolledBack: [], unknown: [], restarted: ['orders-dev'] });

    // Host-side cancellation preserves owner 1's valid ownership, so owner 2 reloading alone does NOT disconnect.
    failNext = 'cancelled-on-host';
    expect(await svc.execute(1, 'r4', saved.connection.id, 'SELECT 1', { timeoutMs: 1_000 })).toMatchObject({
      status: 'cancelled',
    });
    await svc.execute(2, 'r5', saved.connection.id, 'SELECT 1', { timeoutMs: 1_000 });
    sent.length = 0;
    svc.releaseOwner(2);
    expect(sent).toEqual([]);
  });

  it('evicts stale owners when a new sessionToken arrives after a spontaneous host restart or onLost', async () => {
    let token = 'host-1:1';
    const { svc, sent } = service(body => {
      if (body.type === 'execute') return emptyRows(token);
      if (body.type === 'disconnect') return { disconnected: true, inTransaction: true };
      return {};
    });

    const saved = await svc.save(sqliteDraft('restarted-host-db'), undefined, undefined);
    if (!saved.ok) throw new Error('save failed');

    await svc.execute(1, 'r1', saved.connection.id, 'SELECT 1', { timeoutMs: 1_000 });
    // Host crashed/restarted spontaneously; next execute gets a fresh sessionToken.
    token = 'host-2:1';
    await svc.execute(2, 'r2', saved.connection.id, 'BEGIN', { timeoutMs: 1_000 });

    sent.length = 0;
    svc.releaseOwner(2);
    expect(sent).toEqual([{ type: 'disconnect', connectionId: saved.connection.id, scope: 'session' }]);
    expect(await svc.consumeSessionResetNotice(2)).toEqual({
      rolledBack: ['restarted-host-db'],
      unknown: [],
      restarted: [],
    });
  });

  it('does not throw or resurrect a released owner when a late execute reply resolves after releaseOwner', async () => {
    let resolveLate!: (value: unknown) => void;
    const { svc, sent } = service(body => {
      if (body.type === 'execute' && body.runId === '1:late') {
        return new Promise(resolve => {
          resolveLate = resolve;
        });
      }
      if (body.type === 'execute') return emptyRows('h1:2');
      if (body.type === 'disconnect') return { disconnected: true, inTransaction: false };
      return {};
    });

    const saved = await svc.save({ ...pg, passwordMode: 'none' }, undefined, undefined);
    if (!saved.ok) throw new Error('save failed');

    const lateRun = svc.execute(1, 'late', saved.connection.id, 'SELECT pg_sleep(1)', { timeoutMs: 10_000 });
    await vi.waitFor(() => expect(resolveLate).toBeTypeOf('function'));

    svc.releaseOwner(1);
    // Late execute reply resolves after releaseOwner already deleted sessionMeta/sessionOwners.
    resolveLate(emptyRows('h1:1'));
    await expect(lateRun).resolves.toMatchObject({ status: 'success' });

    // Owner 2 now runs and reloads -> disconnects without owner 1 resurrecting.
    await svc.execute(2, 'r2', saved.connection.id, 'SELECT 1', { timeoutMs: 1_000 });
    sent.length = 0;
    svc.releaseOwner(2);
    expect(sent).toEqual([{ type: 'disconnect', connectionId: saved.connection.id, scope: 'session' }]);
  });

  it('serializes concurrent execute behind saveNow disconnect, caps hung disconnect waits at 5s, and wakes on cancel or timeout', async () => {
    let hangNextDisconnect = false;
    let resolveDisconnect: ((v: unknown) => void) | null = null;
    let onDisconnectStarted: (() => void) | null = null;
    const order: string[] = [];
    const { svc } = service(body => {
      order.push(`${String(body.type)}:${String(body.scope ?? '')}`);
      if (body.type === 'disconnect' && hangNextDisconnect) {
        hangNextDisconnect = false;
        return new Promise(resolve => {
          resolveDisconnect = resolve;
          onDisconnectStarted?.();
        });
      }
      if (body.type === 'execute') return emptyRows('h1:1');
      return { disconnected: false };
    });

    const created = await svc.save(sqliteDraft('save-race'), undefined, undefined);
    if (!created.ok) throw new Error('save failed');

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const waitForNewTimer = async (before: number) => {
      while (vi.getTimerCount() <= before) {
        await new Promise<void>(resolve => setImmediate(resolve));
      }
    };
    try {
      // Start a second save whose disconnect hangs.
      order.length = 0;
      hangNextDisconnect = true;
      const disconnectStarted = new Promise<void>(resolve => {
        onDisconnectStarted = resolve;
      });
      const resaving = svc.save(sqliteDraft('save-race-v2'), created.connection.id, undefined);
      await disconnectStarted;

      // 1. Cancelled execute wakes immediately while waiting on pending disconnect.
      const beforeCancel = vi.getTimerCount();
      const cancelledExec = svc.execute(1, 'cancel-wait', created.connection.id, 'SELECT 1', { timeoutMs: 10_000 });
      await waitForNewTimer(beforeCancel);
      expect(await svc.cancel(1, 'cancel-wait')).toEqual({ cancelled: true });
      expect(await cancelledExec).toMatchObject({ status: 'cancelled' });

      // 2. Short timeoutMs expires while waiting on pending disconnect.
      const beforeTimeout = vi.getTimerCount();
      const timedOutExec = svc.execute(1, 'timeout-wait', created.connection.id, 'SELECT 1', { timeoutMs: 100 });
      await waitForNewTimer(beforeTimeout);
      await vi.advanceTimersByTimeAsync(150);
      expect(await timedOutExec).toMatchObject({ status: 'timeout' });

      // 3. Normal execute waits up to PENDING_DISCONNECT_WAIT_MS (5s) cap even if disconnect hangs, then runs and keeps its owner.
      const beforeCap = vi.getTimerCount();
      const cappedExec = svc.execute(1, 'capped-wait', created.connection.id, 'SELECT 1', { timeoutMs: 15_000 });
      await waitForNewTimer(beforeCap);
      await vi.advanceTimersByTimeAsync(5_100);
      expect(await cappedExec).toMatchObject({ status: 'success' });
      expect(order).toEqual(['disconnect:all', 'execute:']);

      // Unblock save disconnect so resaving settles cleanly.
      resolveDisconnect!({ disconnected: true });
      expect(await resaving).toMatchObject({ ok: true });
    } finally {
      vi.useRealTimers();
    }
  });

  it('disconnects #xro sessions on sole owner reset without touching editor sessions or emitting notices, and skips notices for stateless HTTP engines', async () => {
    const { svc, sent } = service(body => {
      if (body.type === 'execute') return emptyRows('h1:1');
      if (body.type === 'disconnect') return { disconnected: true, inTransaction: true };
      return {};
    });

    const savedPg = await svc.save({ ...pg, passwordMode: 'none' }, undefined, undefined);
    const savedNeon = await svc.save(
      { name: 'shop-neon', engine: 'neon', host: 'ep-1.us-east-2.aws.neon.tech', port: 443, database: 'shop', user: 'app', ssl: { mode: 'verify-full' }, readOnly: false, passwordMode: 'none' },
      undefined,
      undefined
    );
    const savedCh = await svc.save(
      { name: 'events-ch', engine: 'clickhouse', host: 'ch.internal', port: 8443, database: 'default', user: 'default', ssl: { mode: 'verify-full' }, readOnly: false, passwordMode: 'none' },
      undefined,
      undefined
    );
    if (!savedPg.ok || !savedNeon.ok || !savedCh.ok) throw new Error('save failed');

    // Owner 2 holds the editor session on savedPg; owner 1 runs a forceReadOnly (#xro) query + stateless HTTP queries.
    await svc.execute(2, 'ed', savedPg.connection.id, 'SELECT 1', { timeoutMs: 1_000 });
    await svc.execute(1, 'xro', savedPg.connection.id, 'SELECT 1', { timeoutMs: 1_000, forceReadOnly: true });
    await svc.execute(1, 'neon', savedNeon.connection.id, 'SELECT 1', { timeoutMs: 1_000 });
    await svc.execute(1, 'ch', savedCh.connection.id, 'SELECT 1', { timeoutMs: 1_000 });

    sent.length = 0;
    svc.releaseOwner(1);
    const disconnectedIds = sent.filter(b => b.type === 'disconnect').map(b => `${String(b.connectionId)}:${String(b.scope)}`);
    expect(disconnectedIds).toContain(`${savedPg.connection.id}#xro:session`);
    expect(disconnectedIds).not.toContain(`${savedPg.connection.id}:session`);
    // Neither #xro nor stateless engines (neon, clickhouse) produce a reset notice.
    expect(await svc.consumeSessionResetNotice(1)).toBeNull();
  });

  it('groups mixed connections into rolledBack, unknown, and restarted buckets cleanly', async () => {
    const { svc } = service(body => {
      if (body.type === 'execute') return emptyRows('h1:1');
      if (body.type === 'disconnect' && body.scope === 'session') {
        const id = String(body.connectionId);
        if (id === idA) return { disconnected: true, inTransaction: true };
        if (id === idB) return { disconnected: true };
        if (id === idC) return { disconnected: true, inTransaction: false };
      }
      return { disconnected: false };
    });

    const a = await svc.save(sqliteDraft('alpha-db'), undefined, undefined);
    const b = await svc.save(sqliteDraft('beta-duckdb'), undefined, undefined);
    const c = await svc.save(sqliteDraft('gamma-db'), undefined, undefined);
    if (!a.ok || !b.ok || !c.ok) throw new Error('save failed');
    const idA = a.connection.id;
    const idB = b.connection.id;
    const idC = c.connection.id;

    await svc.execute(1, 'r1', idA, 'BEGIN', { timeoutMs: 1_000 });
    await svc.execute(1, 'r2', idB, 'SELECT 1', { timeoutMs: 1_000 });
    await svc.execute(1, 'r3', idC, 'SELECT 1', { timeoutMs: 1_000 });

    svc.releaseOwner(1);
    expect(await svc.consumeSessionResetNotice(1)).toEqual({
      rolledBack: ['alpha-db'],
      unknown: ['beta-duckdb'],
      restarted: ['gamma-db'],
    });
  });

  it('disconnects an already-established shared session when a second owner fails unsent or connect after the first owner reloads', async () => {
    let rejectOwner2!: (err: unknown) => void;
    let owner2Started = false;
    const { svc, sent } = service(body => {
      if (body.type === 'execute') {
        if (body.runId === '2:r2' || body.runId === '2:r3') {
          owner2Started = true;
          return new Promise((_resolve, reject) => {
            rejectOwner2 = reject;
          });
        }
        return emptyRows('h1:1');
      }
      if (body.type === 'disconnect') return { disconnected: true, inTransaction: true };
      return {};
    });

    const saved = await svc.save({ ...pg, passwordMode: 'none' }, undefined, undefined);
    if (!saved.ok) throw new Error('save failed');

    // Case 1: owner 2 fails with HOST_CALL_ABORTED (notSent) after owner 1 reloads.
    await svc.execute(1, 'r1', saved.connection.id, 'BEGIN', { timeoutMs: 1_000 });
    const owner2Run = svc.execute(2, 'r2', saved.connection.id, 'SELECT 1', { timeoutMs: 5_000 });
    await vi.waitFor(() => expect(owner2Started).toBe(true));

    sent.length = 0;
    svc.releaseOwner(1);
    expect(sent).toEqual([]);

    rejectOwner2(new HostError('HOST_CALL_ABORTED', 'aborted before send'));
    expect(await owner2Run).toMatchObject({ status: 'cancelled' });
    expect(sent).toContainEqual({ type: 'disconnect', connectionId: saved.connection.id, scope: 'session' });

    // Case 2: owner 2 fails with a connect error after owner 1 reloads.
    owner2Started = false;
    await svc.execute(1, 'r1b', saved.connection.id, 'BEGIN', { timeoutMs: 1_000 });
    const owner2ConnectFail = svc.execute(2, 'r3', saved.connection.id, 'SELECT 1', { timeoutMs: 5_000 });
    await vi.waitFor(() => expect(owner2Started).toBe(true));

    sent.length = 0;
    svc.releaseOwner(1);
    expect(sent).toEqual([]);

    rejectOwner2(new SqlHostError({ message: 'unreachable', step: 'tcp', fix: 'unreachable' }));
    expect(await owner2ConnectFail).toMatchObject({ status: 'connection-failed' });
    expect(sent).toContainEqual({ type: 'disconnect', connectionId: saved.connection.id, scope: 'session' });
  });

  it('disconnects an already-established shared session when overlapping speculative runs from a second owner all fail unsent after the first owner reloads', async () => {
    const rejects = new Map<string, (err: unknown) => void>();
    const { svc, sent } = service(body => {
      if (body.type === 'execute') {
        if (body.runId === '2:r2a' || body.runId === '2:r2b') {
          return new Promise((_resolve, reject) => {
            rejects.set(String(body.runId), reject);
          });
        }
        return emptyRows('h1:1');
      }
      if (body.type === 'disconnect') return { disconnected: true, inTransaction: true };
      return {};
    });

    const saved = await svc.save({ ...pg, passwordMode: 'none' }, undefined, undefined);
    if (!saved.ok) throw new Error('save failed');

    await svc.execute(1, 'r1', saved.connection.id, 'BEGIN', { timeoutMs: 1_000 });
    const r2a = svc.execute(2, 'r2a', saved.connection.id, 'SELECT 1', { timeoutMs: 5_000 });
    const r2b = svc.execute(2, 'r2b', saved.connection.id, 'SELECT 2', { timeoutMs: 5_000 });
    await vi.waitFor(() => expect(rejects.size).toBe(2));

    sent.length = 0;
    svc.releaseOwner(1);
    expect(sent).toEqual([]);

    // First speculative run fails while r2b is still live: disconnect waits for r2b.
    rejects.get('2:r2a')!(new HostError('HOST_CALL_ABORTED', 'aborted before send'));
    expect(await r2a).toMatchObject({ status: 'cancelled' });
    expect(sent).toEqual([]);

    // Second speculative run also fails unsent: owner 2 never established the session, so it must disconnect.
    rejects.get('2:r2b')!(new HostError('HOST_CALL_ABORTED', 'aborted before send'));
    expect(await r2b).toMatchObject({ status: 'cancelled' });
    expect(sent).toContainEqual({ type: 'disconnect', connectionId: saved.connection.id, scope: 'session' });

    // Session is no longer orphaned under owner 2.
    sent.length = 0;
    svc.releaseOwner(2);
    expect(sent).toEqual([]);
    expect(await svc.consumeSessionResetNotice(2)).toBeNull();
  });

  it('ignores a pre-reload run settling after owner 2 reloads so establishedOwners is not poisoned', async () => {
    const sent: Array<{ type: string; connectionId?: string; scope?: string }> = [];
    let rejectOld!: (err: unknown) => void;
    let rejectNew!: (err: unknown) => void;
    const { svc } = service(body => {
      sent.push({
        type: String(body.type),
        ...(typeof body.connectionId === 'string' ? { connectionId: body.connectionId } : {}),
        ...(typeof body.scope === 'string' ? { scope: body.scope } : {}),
      });
      if (body.type === 'execute') {
        if (body.runId === '2:r2Old') {
          return new Promise((_, reject) => {
            rejectOld = reject;
          });
        }
        if (body.runId === '2:r2New') {
          return new Promise((_, reject) => {
            rejectNew = reject;
          });
        }
        return emptyRows('h1:1');
      }
      if (body.type === 'disconnect') return { disconnected: true, inTransaction: true };
      return {};
    });

    const saved = await svc.save({ ...pg, passwordMode: 'none' }, undefined, undefined);
    if (!saved.ok) throw new Error('save failed');

    await svc.execute(1, 'r1', saved.connection.id, 'BEGIN', { timeoutMs: 1_000 });
    const r2Old = svc.execute(2, 'r2Old', saved.connection.id, 'SELECT 1', { timeoutMs: 5_000 });
    await vi.waitFor(() => expect(rejectOld).toBeTypeOf('function'));

    // Owner 2 reloads while owner 1 keeps the shared session alive.
    svc.releaseOwner(2);

    // Reloaded owner 2 starts a speculative run on the same session before r2Old settles.
    const r2New = svc.execute(2, 'r2New', saved.connection.id, 'SELECT 2', { timeoutMs: 5_000 });
    await vi.waitFor(() => expect(rejectNew).toBeTypeOf('function'));

    // Pre-reload r2Old settles with a non-notSent cancel error; must NOT poison establishedOwners for reloaded owner 2.
    rejectOld(new HostError('HOST_OPERATION_REJECTED', 'Query cancelled'));
    await r2Old;

    sent.length = 0;
    svc.releaseOwner(1);
    expect(sent).toEqual([]);

    // Reloaded owner 2's speculative run fails unsent -> must disconnect the established session.
    rejectNew(new HostError('HOST_CALL_ABORTED', 'aborted before send'));
    expect(await r2New).toMatchObject({ status: 'cancelled' });
    expect(sent).toContainEqual({ type: 'disconnect', connectionId: saved.connection.id, scope: 'session' });
  });

  it('delivers the rolledBack notice to reload #2 rather than dead reload #1 during a fast double reload', async () => {
    let resolveDisconnect!: (value: unknown) => void;
    const { svc } = service(body => {
      if (body.type === 'execute') return emptyRows('h1:1');
      if (body.type === 'disconnect' && body.scope === 'session') {
        return new Promise(resolve => {
          resolveDisconnect = resolve;
        });
      }
      return { disconnected: false };
    });

    const saved = await svc.save(sqliteDraft('double-reload-db'), undefined, undefined);
    if (!saved.ok) throw new Error('save failed');

    // Scenario A: reload #2 calls consume before disconnect resolves.
    await svc.execute(1, 'r1', saved.connection.id, 'BEGIN', { timeoutMs: 1_000 });
    svc.releaseOwner(1);
    const p1 = svc.consumeSessionResetNotice(1);
    await vi.waitFor(() => expect(resolveDisconnect).toBeTypeOf('function'));

    svc.releaseOwner(1);
    const p2 = svc.consumeSessionResetNotice(1);

    resolveDisconnect({ disconnected: true, inTransaction: true });
    expect(await p1).toBeNull();
    expect(await p2).toEqual({ rolledBack: ['double-reload-db'], unknown: [], restarted: [] });
    expect(await svc.consumeSessionResetNotice(1)).toBeNull();

    // Scenario B: disconnect resolves after reload #2's releaseOwner and before reload #2 calls consume.
    let resolveSecond!: (value: unknown) => void;
    const svc2 = service(body => {
      if (body.type === 'execute') return emptyRows('h1:2');
      if (body.type === 'disconnect' && body.scope === 'session') {
        return new Promise(resolve => {
          resolveSecond = resolve;
        });
      }
      return { disconnected: false };
    }).svc;
    const saved2 = await svc2.save(sqliteDraft('double-reload-db-2'), undefined, undefined);
    if (!saved2.ok) throw new Error('save failed');

    await svc2.execute(1, 'r1', saved2.connection.id, 'BEGIN', { timeoutMs: 1_000 });
    svc2.releaseOwner(1);
    const staleConsume = svc2.consumeSessionResetNotice(1);
    await vi.waitFor(() => expect(resolveSecond).toBeTypeOf('function'));

    svc2.releaseOwner(1);
    resolveSecond({ disconnected: true, inTransaction: true });
    expect(await staleConsume).toBeNull();
    expect(await svc2.consumeSessionResetNotice(1)).toEqual({
      rolledBack: ['double-reload-db-2'],
      unknown: [],
      restarted: [],
    });
  });
});
