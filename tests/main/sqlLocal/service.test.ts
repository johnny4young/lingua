import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DESKTOP_SMOKE_FLAG } from '../../../src/shared/desktopSmoke';
import { withoutFolder } from '../../../src/main/sqlLocal/messages';
import { createSqlLocalService, nativeSqlEngineAvailable, type SqlLocalServiceDeps } from '../../../src/main/sqlLocal/service';
import { SqlHostError } from '../../../src/main/sqlHostClient';
import { HostError } from '@electron-stagewright/host-supervisor';

vi.mock('electron', () => ({ app: { getPath: () => '/tmp' }, utilityProcess: { fork: vi.fn() } }));
const { createSqlLocalHost, sqlLocalEnvironment } = await import('../../../src/main/sqlLocalProcess');

interface FakeHost {
  owner: number | null;
  requests: Array<Record<string, unknown>>;
  kill: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
}

/** Each engine operation as the request body the tests match on. */
const bodies: Record<string, (args: unknown[]) => Record<string, unknown>> = {
  open: ([owner, persist, paths]) => ({ type: 'open', owner, persist, paths }),
  connect: ([owner, engineId]) => ({ type: 'connect', owner, engineId }),
  query: ([owner, connectionId, sql]) => ({ type: 'query', owner, connectionId, sql }),
  rows: ([owner, connectionId, sql]) => ({ type: 'rows', owner, connectionId, sql }),
  cancel: ([owner, connectionId]) => ({ type: 'cancel', owner, connectionId }),
  closeConnection: ([owner, connectionId]) => ({ type: 'close-connection', owner, connectionId }),
  terminate: ([owner, engineId]) => ({ type: 'terminate', owner, engineId }),
  dispose: () => ({ type: 'dispose' }),
  clearDatabase: ([database]) => ({ type: 'clear-database', database }),
};

/** One fake host per window; `answer` sees each call with the host that got it, and returns the stream for `rows`. */
function fakeHosts(answer: (body: Record<string, unknown>, host: FakeHost) => unknown) {
  const hosts: FakeHost[] = [];
  const createHost = () => {
    let state = 'idle';
    const fake: FakeHost = {
      owner: null,
      requests: [],
      kill: vi.fn(async () => {
        state = 'idle';
      }),
      close: vi.fn(async () => {
        state = 'closed';
      }),
    };
    hosts.push(fake);
    const record = (op: string, args: unknown[]) => {
      state = 'running';
      const body = bodies[op]!(args);
      if (typeof body.owner === 'number') fake.owner ??= body.owner;
      fake.requests.push(body);
      return body;
    };
    return {
      call: vi.fn(async (op: string, args: unknown[]) => answer(record(op, args), fake)),
      stream: vi.fn((op: string, args: unknown[]) => answer(record(op, args), fake)),
      kill: fake.kill,
      close: fake.close,
      get state() {
        return state;
      },
    } as unknown as ReturnType<SqlLocalServiceDeps['createHost']>;
  };
  return { createHost, hosts, hostOf: (owner: number) => hosts.find(host => host.owner === owner)! };
}

const opened = (body: Record<string, unknown>, storageMode = 'memory') => ({ engineId: `engine-${body.owner as number}`, storageMode, version: 'v1.4.3', filesDir: 'x' });

let root: string;
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'lingua-sql-service-'));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe('native Local SQL service', () => {
  it('answers unavailable without starting a process when the build has no binding', async () => {
    const { createHost, hosts } = fakeHosts(() => null);
    const service = createSqlLocalService({ createHost, root, available: () => false });
    expect(service.status()).toEqual({ available: false });
    expect(await service.open(1, false)).toMatchObject({ ok: false, error: { code: 'unavailable' } });
    expect(hosts).toEqual([]);
  });

  it('decides every path itself, one files and spill folder per window', async () => {
    const { createHost, hostOf } = fakeHosts(body => (body.type === 'open' ? opened(body, 'opfs') : null));
    const service = createSqlLocalService({ createHost, root, available: () => true });
    await service.open(3, true);
    expect(hostOf(3).requests[0]).toEqual({
      type: 'open',
      owner: 3,
      persist: true,
      paths: { database: path.join(root, 'lingua-sql.duckdb'), files: path.join(root, 'files', '3'), temp: path.join(root, 'tmp', '3') },
    });
    expect(service.status()).toEqual({ available: true, version: 'v1.4.3' });
  });

  it('runs each window in its own process and restarts only the caller’s', async () => {
    const { createHost, hosts, hostOf } = fakeHosts(body => (body.type === 'open' ? opened(body) : null));
    const service = createSqlLocalService({ createHost, root, available: () => true });
    await service.open(1, false);
    await service.open(2, false);
    await service.query(1, 'c', 'SELECT 1');
    expect(hosts).toHaveLength(2);
    expect(hostOf(1).requests.map(body => body.type)).toEqual(['open', 'query']);
    expect(await service.terminate(2, 'engine-1', true)).toEqual({ ok: true, value: null });
    expect(hostOf(1).kill).not.toHaveBeenCalled();
    await service.terminate(1, 'engine-1', true);
    expect(hostOf(1).kill).toHaveBeenCalledTimes(1);
    expect(hostOf(2).kill).not.toHaveBeenCalled();
  });

  it('gives the database file to one window at a time, across processes', async () => {
    const { createHost, hostOf } = fakeHosts(body => (body.type === 'open' ? opened(body, body.persist ? 'opfs' : 'memory') : null));
    const service = createSqlLocalService({ createHost, root, available: () => true });
    const [first, second] = await Promise.all([service.open(1, true), service.open(2, true)]);
    expect([first, second].map(reply => reply.ok && reply.value.storageMode)).toEqual(['opfs', 'memory']);
    expect(hostOf(2).requests[0]).toMatchObject({ persist: false });
    // The holder's process answers a clear, so the open file is never deleted under it.
    await service.clearDatabase();
    expect(hostOf(1).requests.at(-1)).toMatchObject({ type: 'clear-database' });
    // Once the holder lets go, the next window gets the file.
    await service.terminate(1, 'engine-1', false);
    expect(await service.open(2, true)).toMatchObject({ ok: true, value: { storageMode: 'opfs' } });
  });

  it('lets a released window’s process close its engine, stops it and removes its folders', async () => {
    const { createHost, hostOf, hosts } = fakeHosts(body => (body.type === 'open' ? opened(body) : null));
    const service = createSqlLocalService({ createHost, root, available: () => true });
    await service.open(4, false);
    await mkdir(path.join(root, 'files', '4'), { recursive: true });
    await mkdir(path.join(root, 'tmp', '4'), { recursive: true });
    service.releaseOwner(4);
    await service.open(4, false);
    expect(hostOf(4).requests.map(body => body.type)).toEqual(['open']);
    expect(hostOf(4).close).toHaveBeenCalledOnce();
    expect(hosts).toHaveLength(2);
    expect(hosts[1]!.requests.map(body => body.type)).toEqual(['open']);
    expect(existsSync(path.join(root, 'files', '4'))).toBe(false);
    expect(existsSync(path.join(root, 'tmp', '4'))).toBe(false);
  });

  it('removes every window’s leftover folders once when it starts', async () => {
    await mkdir(path.join(root, 'files', '9'), { recursive: true });
    await mkdir(path.join(root, 'tmp', '9'), { recursive: true });
    const { createHost } = fakeHosts(body => (body.type === 'open' ? opened(body) : null));
    const service = createSqlLocalService({ createHost, root, available: () => true });
    await service.open(1, false);
    expect(existsSync(path.join(root, 'files', '9'))).toBe(false);
    expect(existsSync(path.join(root, 'tmp', '9'))).toBe(false);
  });

  it('hands out a stream by id and pulls one batch per next', async () => {
    let finished = false;
    const { createHost } = fakeHosts(body => {
      if (body.type === 'open') return opened(body);
      if (body.type !== 'rows') return null;
      return (async function* () {
        try {
          yield { columns: [{ name: 'n', type: 'INTEGER' }] };
          yield { rows: [{ n: 1 }, { n: 2 }] };
          yield { rows: [{ n: 3 }] };
        } finally {
          finished = true;
        }
      })();
    });
    const service = createSqlLocalService({ createHost, root, available: () => true });
    await service.open(1, false);
    const stream = await service.stream(1, 'c', 'SELECT n');
    expect(stream).toMatchObject({ ok: true, value: { columns: [{ name: 'n', type: 'INTEGER' }] } });
    const streamId = stream.ok ? stream.value.streamId : '';
    expect(await service.next(2, streamId)).toMatchObject({ ok: false });
    expect(await service.next(1, streamId)).toEqual({ ok: true, value: [{ n: 1 }, { n: 2 }] });
    expect(await service.next(1, streamId)).toEqual({ ok: true, value: [{ n: 3 }] });
    expect(await service.next(1, streamId)).toEqual({ ok: true, value: null });
    expect(finished).toBe(true);
    expect(await service.next(1, streamId)).toEqual({ ok: false, error: { message: 'The SQL result is closed.' } });
  });

  it('closes a connection’s stream when a new statement runs on it, and reports a dead engine', async () => {
    let closed = 0;
    const { createHost } = fakeHosts(body => {
      if (body.type === 'open') return opened(body);
      if (body.type !== 'rows') return null;
      return (async function* () {
        try {
          yield { columns: [] };
          if (body.sql === 'crash') throw new HostError('HOST_EXITED', 'The host exited before answering');
          yield { rows: [{ n: 1 }] };
        } finally {
          closed += 1;
        }
      })();
    });
    const service = createSqlLocalService({ createHost, root, available: () => true });
    await service.open(1, false);
    const first = await service.stream(1, 'c', 'SELECT 1');
    await service.query(1, 'c', 'SELECT 2');
    await vi.waitFor(() => expect(closed).toBe(1));
    expect(await service.next(1, first.ok ? first.value.streamId : '')).toEqual({ ok: false, error: { message: 'The SQL result is closed.' } });
    const crashing = await service.stream(1, 'c', 'crash');
    expect(await service.next(1, crashing.ok ? crashing.value.streamId : '')).toMatchObject({ ok: false, error: { code: 'engine-gone' } });
  });

  it('closes streams belonging to an engine on non-force terminate', async () => {
    let closed = 0;
    const { createHost } = fakeHosts(body => {
      if (body.type === 'open') return opened(body);
      if (body.type === 'connect') return 'conn-1';
      if (body.type !== 'rows') return null;
      return (async function* () {
        try {
          yield { columns: [{ name: 'n', type: 'INTEGER' }] };
          yield { rows: [{ n: 1 }] };
        } finally {
          closed += 1;
        }
      })();
    });
    const service = createSqlLocalService({ createHost, root, available: () => true });
    const openReply = await service.open(1, false);
    expect(openReply.ok).toBe(true);
    const engineId = openReply.ok ? openReply.value.engineId : '';
    const conn = await service.connect(1, engineId);
    expect(conn.ok).toBe(true);
    const stream = await service.stream(1, conn.ok ? conn.value : '', 'SELECT 1');
    expect(stream.ok).toBe(true);
    await service.terminate(1, engineId, false);
    await vi.waitFor(() => expect(closed).toBe(1));
    expect(await service.next(1, stream.ok ? stream.value.streamId : '')).toEqual({
      ok: false,
      error: { message: 'The SQL result is closed.' },
    });
  });

  it('answers result-closed, not the end of the rows, when a new statement closes a stream mid-pull', async () => {
    let wake: (() => void) | undefined;
    const { createHost } = fakeHosts(body => {
      if (body.type === 'open') return opened(body);
      if (body.type !== 'rows') return null;
      // Like the supervisor: closing the stream settles a pull in flight as done.
      let pulls = 0;
      return {
        [Symbol.asyncIterator]() {
          return this;
        },
        next: () =>
          pulls++ === 0
            ? Promise.resolve({ done: false, value: { columns: [] } })
            : new Promise(resolve => (wake = () => resolve({ done: true, value: undefined }))),
        return: () => {
          wake?.();
          return Promise.resolve({ done: true, value: undefined });
        },
      };
    });
    const service = createSqlLocalService({ createHost, root, available: () => true });
    await service.open(1, false);
    const stream = await service.stream(1, 'c', 'SELECT 1');
    const pull = service.next(1, stream.ok ? stream.value.streamId : '');
    await vi.waitFor(() => expect(wake).toBeDefined());
    await service.query(1, 'c', 'SELECT 2');
    expect(await pull).toEqual({ ok: false, error: { message: 'The SQL result is closed.' } });
  });

  it('lets go of a stream that answered a failure, so the engine frees its result', async () => {
    let closed = 0;
    const { createHost } = fakeHosts(body => {
      if (body.type === 'open') return opened(body);
      if (body.type !== 'rows') return null;
      return (async function* () {
        try {
          if (body.sql === 'bad') throw new SqlHostError({ message: 'Parser Error' });
          yield { columns: [] };
          throw new SqlHostError({ message: 'Conversion Error' });
        } finally {
          closed += 1;
        }
      })();
    });
    const service = createSqlLocalService({ createHost, root, available: () => true });
    await service.open(1, false);
    expect(await service.stream(1, 'c', 'bad')).toEqual({ ok: false, error: { message: 'Parser Error' } });
    await vi.waitFor(() => expect(closed).toBe(1));
    const stream = await service.stream(1, 'c', 'SELECT 1');
    expect(await service.next(1, stream.ok ? stream.value.streamId : '')).toEqual({ ok: false, error: { message: 'Conversion Error' } });
    await vi.waitFor(() => expect(closed).toBe(2));
  });

  it('keeps the home folder out of error messages', async () => {
    const { createHost } = fakeHosts(() => {
      throw new SqlHostError({ message: `IO Error: Cannot open file "${path.join(homedir(), 'data.csv')}"` });
    });
    const service = createSqlLocalService({ createHost, root, available: () => true });
    const reply = await service.query(1, 'c', 'SELECT 1');
    expect(reply).toEqual({ ok: false, error: { message: `IO Error: Cannot open file "~${path.sep}data.csv"` } });
  });

  it('resolves the binding without loading it', () => {
    const seen: string[] = [];
    expect(nativeSqlEngineAvailable(id => (seen.push(id), id))).toBe(true);
    expect(seen).toEqual(['@duckdb/node-api', `@duckdb/node-bindings-${process.platform}-${process.arch}/package.json`]);
    expect(
      nativeSqlEngineAvailable(() => {
        throw new Error('missing');
      })
    ).toBe(false);
  });
});

describe('Local SQL process environment', () => {
  it('passes only what the runtime needs and points HOME at Lingua’s folder', () => {
    const env = sqlLocalEnvironment({ PATH: '/bin', AWS_SECRET_ACCESS_KEY: 's', GITHUB_TOKEN: 't', OPENAI_API_KEY: 'k', HOME: '/Users/me', TZ: 'UTC', PGPASSWORD: 'p' }, '/data/sql-local/home');
    expect(env).toEqual({ PATH: '/bin', TZ: 'UTC', HOME: '/data/sql-local/home', USERPROFILE: '/data/sql-local/home' });
  });

  it('inherits utility-process stdio only when desktop smoke mode is enabled via env or argv flag', async () => {
    const { utilityProcess } = await import('electron');
    const forkMock = vi.mocked(utilityProcess.fork);
    const prevEnv = process.env.LINGUA_DESKTOP_SMOKE;
    const prevArgv = process.argv;
    const stopLaunch = () => {
      throw new Error('stop launch');
    };
    try {
      delete process.env.LINGUA_DESKTOP_SMOKE;
      process.argv = ['electron', 'main.js'];
      forkMock.mockReset().mockImplementation(stopLaunch);
      const normalHost = createSqlLocalHost();
      await normalHost.call('dispose', []).catch(() => undefined);
      expect(forkMock).toHaveBeenCalledWith(
        expect.any(String),
        expect.any(Array),
        expect.objectContaining({ stdio: 'ignore' })
      );

      process.env.LINGUA_DESKTOP_SMOKE = '1';
      forkMock.mockReset().mockImplementation(stopLaunch);
      const smokeEnvHost = createSqlLocalHost();
      await smokeEnvHost.call('dispose', []).catch(() => undefined);
      expect(forkMock).toHaveBeenCalledWith(
        expect.any(String),
        expect.any(Array),
        expect.objectContaining({ stdio: 'inherit' })
      );

      delete process.env.LINGUA_DESKTOP_SMOKE;
      process.argv = ['electron', 'main.js', DESKTOP_SMOKE_FLAG];
      forkMock.mockReset().mockImplementation(stopLaunch);
      const smokeFlagHost = createSqlLocalHost();
      await smokeFlagHost.call('dispose', []).catch(() => undefined);
      expect(forkMock).toHaveBeenCalledWith(
        expect.any(String),
        expect.any(Array),
        expect.objectContaining({ stdio: 'inherit' })
      );
    } finally {
      if (prevEnv === undefined) delete process.env.LINGUA_DESKTOP_SMOKE;
      else process.env.LINGUA_DESKTOP_SMOKE = prevEnv;
      process.argv = prevArgv;
    }
  });
});

describe('folder scrubbing', () => {
  it('removes a folder with either separator', () => {
    expect(withoutFolder('Cannot open "/a/b c/files/1/x.csv"', '/a/b c/files/1', '', true)).toBe('Cannot open "x.csv"');
    expect(withoutFolder('Cannot open "/a/b c/files/1\\x.csv"', '/a/b c/files/1', '', true)).toBe('Cannot open "x.csv"');
    expect(withoutFolder('home is /Users/me', '/Users/me', '~')).toBe('home is ~');
    expect(withoutFolder('a (b) [c]', '(b)', 'B')).toBe('a B [c]');
  });
});
