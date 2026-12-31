import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import net, { type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { duplexPair, type Duplex } from 'node:stream';
import tls from 'node:tls';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { CallContext } from '@electron-stagewright/host-supervisor';
import type { SecretStore } from '../../src/main/secretStore';
import { createConnectionCatalog } from '../../src/main/sqlConnectionCatalog';
import { createSqlDbService, type SqlDbServiceDeps } from '../../src/main/sqlDbService';
import { openClickHouse } from '../../src/main/sqlHost/clickhouse';
import { createSqlHost } from '../../src/main/sqlHost/host';
import { SqlHostError } from '../../src/main/sqlHost/hostError';
import { openMysql } from '../../src/main/sqlHost/mysql';
import { openPostgres } from '../../src/main/sqlHost/postgres';
import { openSqlServer } from '../../src/main/sqlHost/sqlserver';
import type { HostSessionConfig } from '../../src/main/sqlHost/protocol';
import { createTunnelPool } from '../../src/main/sqlHost/tunnel';
import type { SqlConnectionV1, SqlRemoteEngine, SqlSslMode } from '../../src/shared/sqlConnections';
import { classifyConnectError } from '../../src/shared/sqlDriver';
import { startBastion, type Bastion } from '../integration/sshBastion';

const hasOpenssl = (() => {
  try {
    execFileSync('openssl', ['version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();

const SECRET = 'fake-password';
const NETWORK_ENGINES = ['postgres', 'mysql', 'clickhouse', 'sqlserver'] as const;
type NetworkEngine = (typeof NETWORK_ENGINES)[number];

/** MySQL's greeting: protocol 10, with TLS offered and caching_sha2_password. */
const mysqlGreeting = () => {
  const body = Buffer.concat([
    Buffer.from([10]),
    Buffer.from('8.4.0\0'),
    Buffer.from([1, 0, 0, 0]),
    Buffer.from('12345678\0'),
    Buffer.from([0xff, 0xff, 0xff, 2, 0, 0xff, 0xdf, 21]),
    Buffer.alloc(10),
    Buffer.from('123456789012\0'),
    Buffer.from('caching_sha2_password\0'),
  ]);
  return Buffer.concat([Buffer.from([body.length, 0, 0, 0]), body]);
};

/** SQL Server's PRELOGIN answer: version 16 and encryption on. */
const TDS_PRELOGIN = Buffer.from([0, 0, 11, 0, 6, 1, 0, 17, 0, 1, 0xff, 16, 0, 0, 0, 0, 0, 1]);
const tdsPacket = (type: number, body: Buffer) => {
  const header = Buffer.from([type, 1, 0, 0, 0, 0, 1, 0]);
  header.writeUInt16BE(body.length + 8, 2);
  return Buffer.concat([header, body]);
};

/** The client's TLS bytes, without the MySQL packet that asks for TLS and may share a chunk with them. */
function mysqlTransport(socket: net.Socket): Duplex {
  const [server, wire] = duplexPair();
  wire.on('data', (chunk: Buffer) => socket.write(chunk));
  let request = 36;
  socket.on('data', (chunk: Buffer) => {
    const rest = chunk.subarray(request);
    request -= chunk.length - rest.length;
    if (rest.length > 0) wire.write(rest);
  });
  socket.write(mysqlGreeting());
  return server;
}

/** The handshake travels inside TDS packets (type 0x12), so the server unwraps them; the login after it is bare TLS. */
function tdsTransport(socket: net.Socket): Duplex {
  const [server, wire] = duplexPair();
  wire.on('data', (chunk: Buffer) => socket.write(tdsPacket(0x12, chunk)));
  let pending: Buffer = Buffer.alloc(0);
  let greeted = false;
  socket.on('data', (chunk: Buffer) => {
    pending = Buffer.concat([pending, chunk]);
    while (pending[0] === 0x12 && pending.length >= 8 && pending.length >= pending.readUInt16BE(2)) {
      const length = pending.readUInt16BE(2);
      const body = pending.subarray(8, length);
      pending = pending.subarray(length);
      if (greeted) wire.write(body);
      else socket.write(tdsPacket(4, TDS_PRELOGIN));
      greeted = true;
    }
    if (pending.length === 0 || pending[0] === 0x12) return;
    wire.write(pending);
    pending = Buffer.alloc(0);
  });
  return server;
}

const DRIVERS = { postgres: openPostgres, mysql: openMysql, clickhouse: openClickHouse, sqlserver: openSqlServer };

describe.skipIf(!hasOpenssl)('SQL connection TLS settings', () => {
  let dir = '';
  let identity: { key: Buffer; cert: Buffer };
  let trusted: string[] = [];
  let bastion: Bastion;

  beforeAll(async () => {
    bastion = await startBastion();
    // A certificate every default client trusts, issued to a name that is not the database's.
    dir = mkdtempSync(path.join(tmpdir(), 'lingua-sql-tls-'));
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=attacker.example', '-addext', 'subjectAltName=DNS:attacker.example', '-keyout', path.join(dir, 'key.pem'), '-out', path.join(dir, 'cert.pem')], { stdio: 'ignore' });
    identity = { key: readFileSync(path.join(dir, 'key.pem')), cert: readFileSync(path.join(dir, 'cert.pem')) };
    trusted = tls.getCACertificates('default');
    tls.setDefaultCACertificates([identity.cert.toString()]);
  });

  afterAll(() => {
    bastion.close();
    tls.setDefaultCACertificates(trusted);
    rmSync(dir, { recursive: true, force: true });
  });

  /** A certificate from the test's own CA, for exactly these names. */
  function issue(names: string) {
    const file = (name: string) => path.join(dir, name);
    const openssl = (...args: string[]) => execFileSync('openssl', args, { stdio: 'ignore' });
    if (!existsSync(file('ca.pem'))) {
      openssl('req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=Lingua test CA', '-keyout', file('ca-key.pem'), '-out', file('ca.pem'));
      openssl('req', '-newkey', 'rsa:2048', '-nodes', '-subj', '/CN=database', '-keyout', file('leaf-key.pem'), '-out', file('leaf.csr'));
    }
    writeFileSync(file('leaf.ext'), `subjectAltName=${names}\n`);
    openssl('x509', '-req', '-in', file('leaf.csr'), '-CA', file('ca.pem'), '-CAkey', file('ca-key.pem'), '-CAcreateserial', '-days', '1', '-extfile', file('leaf.ext'), '-out', file('leaf.pem'));
    return { key: readFileSync(file('leaf-key.pem')), cert: readFileSync(file('leaf.pem')) };
  }

  /** One sign-in to a server showing a certificate for `names`: how it failed, and whether the login was sent. */
  async function signIn(engine: NetworkEngine, route: 'tunnel' | 'direct', host: string, names: string, mode: SqlSslMode) {
    const server = await interceptor(engine, issue(names));
    const config: HostSessionConfig = {
      connectionId: 'c_tls',
      engine,
      servername: host,
      port: server.port,
      user: 'reader',
      password: SECRET,
      ssl: { mode, ...(mode === 'require' ? {} : { caPath: path.join(dir, 'ca.pem') }) },
      readOnly: false,
    };
    const tunnel = route === 'tunnel' ? await createTunnelPool().acquire(bastion.ssh({ host: '127.0.0.1', port: server.port })) : null;
    try {
      const opened = tunnel ? DRIVERS[engine](config, tunnel.socket) : DRIVERS[engine]({ ...config, address: '127.0.0.1' });
      const error = await opened.then(
        () => null,
        (reason: unknown) => reason
      );
      // The server hangs up on every login, so no attempt gets a session.
      expect(error).toBeInstanceOf(Error);
      return { fix: classifyConnectError(error).fix, loginSent: server.seen.plaintext !== '' };
    } finally {
      await tunnel?.release();
      await server.close();
    }
  }

  /** A server that speaks each engine up to the sign-in and keeps what it can read inside TLS. */
  async function interceptor(engine: NetworkEngine, shown = identity) {
    const seen = { connections: 0, plaintext: '' };
    const sockets = new Set<net.Socket>();
    const secure = (socket: net.Socket, transport: Duplex = socket) => {
      const session = new tls.TLSSocket(transport as net.Socket, { isServer: true, ...shown });
      session.on('error', () => undefined);
      session.on('close', () => socket.destroy());
      session.on('data', (chunk: Buffer) => {
        seen.plaintext += chunk.toString('latin1');
        // Postgres: ask for the password in clear.
        if (engine === 'postgres' && !seen.plaintext.includes(SECRET)) session.write(Buffer.from([0x52, 0, 0, 0, 8, 0, 0, 0, 3]));
        else session.destroy();
      });
    };
    const server = net.createServer((socket) => {
      seen.connections += 1;
      sockets.add(socket);
      socket.on('error', () => undefined);
      if (engine === 'clickhouse') secure(socket);
      else if (engine === 'mysql') secure(socket, mysqlTransport(socket));
      else if (engine === 'sqlserver') secure(socket, tdsTransport(socket));
      else {
        // The client asks for TLS and waits for the answer.
        socket.once('data', () => {
          socket.write('S');
          secure(socket);
        });
      }
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const close = () => {
      for (const socket of sockets) socket.destroy();
      return new Promise((resolve) => server.close(resolve));
    };
    return { seen, port: (server.address() as AddressInfo).port, close };
  }

  /** The service over the real drivers, with one connection already in the catalog file. */
  function savedBefore(engine: NetworkEngine, port: number, ssl: SqlConnectionV1['ssl']) {
    const home = mkdtempSync(path.join(dir, 'user-data-'));
    const file = path.join(home, 'sql-connections.json');
    const entry: SqlConnectionV1 = {
      version: 1,
      id: 'c_old',
      name: 'orders',
      engine,
      host: 'db.example.com',
      port,
      database: 'orders',
      user: 'reader',
      ssl,
      readOnly: false,
      passwordMode: 'keychain',
      createdAt: '2026-10-21T00:00:00.000Z',
      updatedAt: '2026-10-21T00:00:00.000Z',
    };
    writeFileSync(file, JSON.stringify({ version: 1, connections: [entry] }));
    const unused = async () => {
      throw new Error('not a network engine');
    };
    const host = createSqlHost({ ...DRIVERS, sqlite: unused, duckdb: unused, libsql: unused, neon: unused, d1: unused } satisfies Record<SqlRemoteEngine, unknown>);
    const handlers = host.handlers as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
    const read: string[] = [];
    const secrets: SecretStore = {
      status: () => ({ mode: 'encrypted' }),
      set: async () => ({ ok: true, mode: 'encrypted' }),
      get: async (id) => {
        read.push(id);
        return SECRET;
      },
      has: async () => true,
      delete: async () => true,
      list: async () => [],
    };
    const service = createSqlDbService({
      catalog: createConnectionCatalog(file),
      secrets,
      host: {
        state: 'running',
        kill: async () => undefined,
        call: (op: string, args: unknown[], options?: { signal?: AbortSignal }) =>
          handlers[op]!(...args, { signal: options?.signal ?? new AbortController().signal } as CallContext).catch((error: unknown) => {
            throw error instanceof SqlHostError ? error : new SqlHostError({ message: String(error) });
          }),
      } as unknown as SqlDbServiceDeps['host'],
      tier: async () => 'free',
      blockedPath: () => null,
      lookup: async () => [{ address: '127.0.0.1', family: 4 }],
    });
    return { service, entry, file, read, dispose: () => host.dispose() };
  }

  const CA_NEEDED = 'verify-ca needs a CA file. Choose one, or use verify-full.';
  const PAIR = 'Choose both the client certificate and its key, or neither.';

  const cases = [
    ...(['postgres', 'mysql', 'clickhouse'] as const).map((engine) => ({ engine, what: 'verify-ca without a CA file', ssl: { mode: 'verify-ca' as const }, fix: 'tls-ca-needed', message: CA_NEEDED })),
    ...NETWORK_ENGINES.flatMap((engine) =>
      (['certPath', 'keyPath'] as const).map((file) => ({
        engine,
        what: `only ${file}`,
        ssl: () => ({ mode: 'require' as const, [file]: path.join(dir, file === 'certPath' ? 'cert.pem' : 'key.pem') }),
        fix: 'tls-client-pair',
        message: PAIR,
      }))
    ),
  ];

  it.each(cases)('$engine: refuses $what on test, run and introspection before anything is sent', async ({ engine, ssl, fix, message }) => {
    const server = await interceptor(engine);
    const { service, entry, file, read, dispose } = savedBefore(engine, server.port, typeof ssl === 'function' ? ssl() : ssl);
    const before = readFileSync(file, 'utf-8');
    try {
      const tested = await service.test({ connectionId: 'c_old' });
      const ran = await service.execute(1, 'r1', 'c_old', 'SELECT 1', { timeoutMs: 5_000 });
      const explored = await service.introspect('c_old', { level: 'schemas' });

      expect(server.seen).toEqual({ connections: 0, plaintext: '' });
      expect(read).toEqual([]);
      expect(tested).toMatchObject({ ok: false, steps: [{ id: 'tls', status: 'failed', detail: message, fix }] });
      expect(ran).toMatchObject({ status: 'connection-failed', errorMessage: message, fix });
      expect(explored).toEqual({ errorMessage: message, fix });

      // Still listed as it was, and still open to a rename.
      expect((await service.catalog()).connections).toMatchObject([{ id: 'c_old', ssl: entry.ssl, hasPassword: true }]);
      expect(readFileSync(file, 'utf-8')).toBe(before);
      const { version: _version, id: _id, createdAt: _created, updatedAt: _updated, ...draft } = entry;
      expect(await service.save({ ...draft, name: 'renamed' }, 'c_old', undefined)).toMatchObject({ ok: true, connection: { name: 'renamed', ssl: entry.ssl } });
    } finally {
      dispose();
      await server.close();
    }
  });

  it.each(['verify-ca', 'verify-full'] as const)('SQL Server: %s without a CA file still checks the host name', async (mode) => {
    const server = await interceptor('sqlserver');
    const { service, dispose } = savedBefore('sqlserver', server.port, { mode });
    try {
      const tested = await service.test({ connectionId: 'c_old' });
      expect(tested).toMatchObject({ ok: false, steps: [{}, {}, { id: 'tls', status: 'failed', fix: 'tls-hostname' }] });
      expect(server.seen.connections).toBeGreaterThan(0);
      expect(server.seen.plaintext).toBe('');
    } finally {
      dispose();
      await server.close();
    }
  });

  const LOCALHOST = 'DNS:localhost';
  const names = [
    { host: '10.20.30.40', cert: LOCALHOST, accepted: false },
    { host: '10.20.30.40', cert: 'IP:10.20.30.41', accepted: false },
    { host: '10.20.30.40', cert: 'DNS:localhost,IP:10.20.30.40', accepted: true },
    { host: '2001:db8::5', cert: LOCALHOST, accepted: false },
    { host: '2001:db8::5', cert: 'IP:2001:db8:0:0:0:0:0:5', accepted: true },
    { host: 'db.example.com', cert: LOCALHOST, accepted: false },
    { host: 'db.example.com', cert: 'DNS:db.example.com', accepted: true },
  ];
  // Not Postgres: the Node that runs this test refuses the IP server name it sends, before any check.
  const identityCases = (['mysql', 'clickhouse', 'sqlserver'] as const).flatMap((engine) => (['tunnel', 'direct'] as const).flatMap((route) => names.map((name) => ({ engine, route, ...name }))));

  it.each(identityCases)('$engine, $route: verify-full to $host with a certificate for $cert, accepted: $accepted', async ({ engine, route, host, cert, accepted }) => {
    // Electron's Node leaves an IP target off the socket, unlike the Node that runs this test.
    const connect = net.connect as (...args: unknown[]) => net.Socket;
    const spy = vi.spyOn(net, 'connect').mockImplementation(((...args: unknown[]) => Object.assign(connect(...args), { _host: null })) as typeof net.connect);
    try {
      const result = await signIn(engine, route, host, cert, 'verify-full');
      if (accepted) {
        expect(result.loginSent).toBe(true);
        expect(result.fix).not.toBe('tls-hostname');
      } else expect(result).toEqual({ fix: 'tls-hostname', loginSent: false });
    } finally {
      spy.mockRestore();
    }
  });

  it.each(['tunnel', 'direct'] as const)('mysql, %s: verify-ca checks the chain and not the name; require checks neither', async (route) => {
    for (const host of ['10.20.30.40', 'db.example.com']) {
      const result = await signIn('mysql', route, host, LOCALHOST, 'verify-ca');
      expect(result.loginSent).toBe(true);
      expect(result.fix).not.toBe('tls-hostname');
    }
    expect((await signIn('mysql', route, '10.20.30.40', LOCALHOST, 'require')).loginSent).toBe(true);
  });
});
