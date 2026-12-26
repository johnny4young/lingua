import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net, { type AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createSqlHost } from '../../../src/main/sqlHost/host';
import { SqlHostError } from '../../../src/main/sqlHost/hostError';
import { openLibsqlHost } from '../../../src/main/sqlHost/httpEngines';
import type { HostError, HostSessionConfig } from '../../../src/main/sqlHost/protocol';
import { isLostConnectionError } from '../../../src/shared/sqlDriver';
import { HttpPostSendError } from '../../../src/shared/sqlHttp/transport';

const version = JSON.stringify({ baton: null, base_url: null, results: [{ type: 'ok', response: { type: 'execute', result: { cols: [{ name: 'v' }], rows: [[{ type: 'text', value: '3.45.1' }]], affected_row_count: 0 } } }, { type: 'ok', response: { type: 'close' } }] });

const hasOpenssl = (() => {
  try {
    execFileSync('openssl', ['version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();

const config = (port: number, servername: string, mode: 'disable' | 'verify-full'): HostSessionConfig => ({
  connectionId: 'turso',
  engine: 'libsql',
  address: '127.0.0.1',
  servername,
  port,
  ssl: { mode },
  password: 'token',
  readOnly: false,
});

describe('pinned HTTP transport', () => {
  let server: http.Server;
  let port = 0;
  const seen: Array<{ host?: string; url?: string; authorization?: string }> = [];

  beforeAll(async () => {
    server = http.createServer((request, response) => {
      seen.push({ host: request.headers.host, url: request.url, authorization: request.headers.authorization });
      response.setHeader('content-type', 'application/json');
      response.end(version);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as AddressInfo).port;
  });
  afterAll(() => server.close());

  it('connects to the pinned address and names the host in the Host header, whatever the name resolves to', async () => {
    const session = await openLibsqlHost(config(port, 'db.does-not-resolve.test', 'disable'));
    expect(await session.version()).toBe('libSQL (SQLite 3.45.1)');
    expect(seen.at(-1)).toEqual({ host: `db.does-not-resolve.test:${port}`, url: '/v2/pipeline', authorization: 'Bearer token' });
    expect(session.encrypted?.()).toBe(false);
    await session.close();
  });

  it('wraps post-header mid-body stream errors in HttpPostSendError on HTTP writes', async () => {
    let calls = 0;
    const flaky = http.createServer((_request, response) => {
      calls += 1;
      if (calls === 1) {
        response.setHeader('content-type', 'application/json');
        response.end(version);
        return;
      }
      // Send HTTP 200 headers with malformed chunked body so the response stream emits a post-header parse error.
      response.socket?.write('HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nContent-Type: application/json\r\n\r\nNOTHEX\r\n');
    });
    await new Promise<void>((resolve) => flaky.listen(0, '127.0.0.1', resolve));
    const flakyPort = (flaky.address() as AddressInfo).port;
    try {
      const session = await openLibsqlHost(config(flakyPort, 'db.does-not-resolve.test', 'disable'));
      try {
        await expect(session.run('UPDATE t SET a = 1', { readWrite: true })).rejects.toBeInstanceOf(HttpPostSendError);
      } finally {
        await session.close();
      }
    } finally {
      flaky.close();
    }
  });

  it('preserves lost-connection classification (step: tcp) on post-header ECONNRESET for both writes and reads', async () => {
    for (const [sql, readWrite, expectUnknown] of [
      ['UPDATE t SET a = 1', true, true],
      ['SELECT 1', false, false],
    ] as const) {
      let calls = 0;
      const flaky = http.createServer((_request, response) => {
        calls += 1;
        if (calls === 1) {
          response.setHeader('content-type', 'application/json');
          response.end(version);
          return;
        }
        response.socket?.write('HTTP/1.1 200 OK\r\nContent-Length: 100\r\nContent-Type: application/json\r\n\r\n{');
        response.socket?.resetAndDestroy();
      });
      await new Promise<void>((resolve) => flaky.listen(0, '127.0.0.1', resolve));
      const flakyPort = (flaky.address() as AddressInfo).port;
      try {
        const host = createSqlHost({
          postgres: openLibsqlHost,
          mysql: openLibsqlHost,
          sqlite: openLibsqlHost,
          duckdb: openLibsqlHost,
          sqlserver: openLibsqlHost,
          clickhouse: openLibsqlHost,
          libsql: openLibsqlHost,
          neon: openLibsqlHost,
          d1: openLibsqlHost,
        });
        try {
          await host.handle({
            type: 'execute',
            config: config(flakyPort, 'db.does-not-resolve.test', 'disable'),
            runId: `rst-${readWrite}`,
            sql,
            readWrite,
            window: { maxRows: 100, maxBytes: 1_000_000 },
          });
          throw new Error('Expected host.handle to reject');
        } catch (err) {
          expect(err).toBeInstanceOf(SqlHostError);
          const detail = (err as SqlHostError<HostError>).detail;
          expect(detail.step).toBe('tcp');
          expect(detail.outcomeUnknown).toBe(expectUnknown ? true : undefined);
        } finally {
          await host.dispose();
        }
      } finally {
        flaky.close();
      }
    }
  });

  it('wraps HPE_INVALID_CONSTANT emitted after POST body is written in HttpPostSendError and reports outcomeUnknown on writes', async () => {
    let calls = 0;
    const rawServer = net.createServer((socket) => {
      let buf = '';
      socket.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        const headerEnd = buf.indexOf('\r\n\r\n');
        if (headerEnd === -1) return;
        const lenMatch = /content-length:\s*(\d+)/i.exec(buf.slice(0, headerEnd));
        const expected = lenMatch ? Number(lenMatch[1]) : 0;
        const body = buf.slice(headerEnd + 4);
        if (Buffer.byteLength(body, 'utf8') < expected) return;
        buf = '';
        calls += 1;
        if (calls === 1) {
          socket.write(
            `HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(version)}\r\nConnection: close\r\n\r\n${version}`
          );
          socket.end();
          return;
        }
        // After receiving the complete POST body, reply with malformed HTTP status/headers (triggers HPE_INVALID_CONSTANT).
        socket.write('NOT_VALID_HTTP_RESPONSE\r\n\r\n');
        socket.end();
      });
    });
    await new Promise<void>((resolve) => rawServer.listen(0, '127.0.0.1', resolve));
    const rawPort = (rawServer.address() as AddressInfo).port;
    try {
      const session = await openLibsqlHost(config(rawPort, 'db.does-not-resolve.test', 'disable'));
      try {
        const err = await session.run('UPDATE t SET a = 1', { readWrite: true }).catch((e: unknown) => e);
        expect(err).toBeInstanceOf(HttpPostSendError);
        expect((err as { cause?: { code?: string } }).cause?.code).toBe('HPE_INVALID_CONSTANT');
        expect(isLostConnectionError(err)).toBe(false);
      } finally {
        await session.close();
      }

      calls = 0;
      const host = createSqlHost({
        postgres: openLibsqlHost,
        mysql: openLibsqlHost,
        sqlite: openLibsqlHost,
        duckdb: openLibsqlHost,
        sqlserver: openLibsqlHost,
        clickhouse: openLibsqlHost,
        libsql: openLibsqlHost,
        neon: openLibsqlHost,
        d1: openLibsqlHost,
      });
      try {
        await host.handle({
          type: 'execute',
          config: config(rawPort, 'db.does-not-resolve.test', 'disable'),
          runId: 'hpe-write',
          sql: 'UPDATE t SET a = 1',
          readWrite: true,
          window: { maxRows: 100, maxBytes: 1_000_000 },
        });
        throw new Error('Expected host.handle to reject');
      } catch (err) {
        expect(err).toBeInstanceOf(SqlHostError);
        const detail = (err as SqlHostError<HostError>).detail;
        expect(detail.outcomeUnknown).toBe(true);
      } finally {
        await host.dispose();
      }
    } finally {
      rawServer.close();
    }
  });
});

describe.skipIf(!hasOpenssl)('pinned HTTPS transport', () => {
  let dir = '';
  let server: https.Server;
  let port = 0;

  beforeAll(async () => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'lingua-http-tls-'));
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost', '-keyout', path.join(dir, 'key.pem'), '-out', path.join(dir, 'cert.pem')], { stdio: 'ignore' });
    server = https.createServer({ key: readFileSync(path.join(dir, 'key.pem')), cert: readFileSync(path.join(dir, 'cert.pem')) }, (_request, response) => response.end(version));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as AddressInfo).port;
  });
  afterAll(() => {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('refuses a certificate no system root signs, so a libSQL token never goes to an unverified server', async () => {
    await expect(openLibsqlHost(config(port, 'localhost', 'verify-full'))).rejects.toThrow(/self[- ]signed|unable to verify/i);
  });
});
