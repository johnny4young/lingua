import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { HostSessionConfig } from '../../../src/main/sqlHost/protocol';

const { pgState, mysqlState, tediousState } = vi.hoisted(() => ({
  pgState: { status: 'I' as 'I' | 'T' | 'E' | null },
  mysqlState: { serverStatus: 0 },
  tediousState: { inTransaction: false },
}));

vi.mock('pg', async () => {
  const { EventEmitter } = await import('node:events');
  class FakePgClient extends EventEmitter {
    connect = vi.fn(async () => undefined);
    query = vi.fn(async () => ({ rows: [], fields: [], rowCount: 0 }));
    end = vi.fn(async () => undefined);
    getTransactionStatus = () => pgState.status;
  }
  return {
    default: {
      Client: FakePgClient,
      types: { getTypeParser: () => (v: string) => v },
    },
  };
});

vi.mock('mysql2', async () => {
  const { EventEmitter } = await import('node:events');
  return {
    default: {
      createConnection: () => {
        const conn = Object.assign(new EventEmitter(), {
          connect: (cb: (err: Error | null) => void) => cb(null),
          query: (
            _sql: string,
            _vals: unknown,
            cb?: (err: Error | null, rows?: unknown) => void
          ) => {
            const callback =
              typeof _vals === 'function'
                ? (_vals as (err: Error | null, rows?: unknown) => void)
                : cb;
            callback?.(null, []);
          },
          end: (cb?: () => void) => cb?.(),
          destroy: () => undefined,
          threadId: 1,
        });
        Object.defineProperty(conn, 'serverStatus', {
          get: () => mysqlState.serverStatus,
          enumerable: true,
        });
        return conn;
      },
    },
  };
});

vi.mock('tedious', async () => {
  const { EventEmitter } = await import('node:events');
  class FakeTediousConnection extends EventEmitter {
    closed = false;
    get inTransaction() {
      return tediousState.inTransaction;
    }
    connect = (cb: (err?: Error) => void) => cb();
    close = () => {
      this.closed = true;
      this.emit('end');
    };
    cancel = () => true;
  }
  return {
    default: {
      Connection: FakeTediousConnection,
      Request: class {},
      TYPES: { NVarChar: 'NVarChar' },
    },
    Connection: FakeTediousConnection,
    Request: class {},
    TYPES: { NVarChar: 'NVarChar' },
  };
});

const { openSqlite } = await import('../../../src/main/sqlHost/sqlite');
const { openPostgres } = await import('../../../src/main/sqlHost/postgres');
const { openMysql } = await import('../../../src/main/sqlHost/mysql');
const { openSqlServer } = await import('../../../src/main/sqlHost/sqlserver');

describe('driver protocol-level inTransaction()', () => {
  const dirs: string[] = [];

  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it('SQLite reports db.isTransaction before BEGIN, inside BEGIN, and after ROLLBACK', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'lingua-sqlite-tx-'));
    dirs.push(dir);
    const file = path.join(dir, 'test.sqlite');
    const seed = new DatabaseSync(file);
    seed.exec('CREATE TABLE t (id INTEGER PRIMARY KEY)');
    seed.close();

    const session = await openSqlite({
      connectionId: 's1',
      engine: 'sqlite',
      path: file,
      readOnly: false,
    });
    try {
      expect(session.inTransaction?.()).toBe(false);
      await session.run('BEGIN IMMEDIATE', { readWrite: true });
      expect(session.inTransaction?.()).toBe(true);
      await session.run('ROLLBACK', { readWrite: true });
      expect(session.inTransaction?.()).toBe(false);
    } finally {
      await session.close();
    }
  });

  it('Postgres maps client.getTransactionStatus() T and E to true and I or null to false', async () => {
    const config: HostSessionConfig = {
      connectionId: 'p1',
      engine: 'postgres',
      address: '127.0.0.1',
      servername: 'db.local',
      port: 5432,
      ssl: { mode: 'disable' },
      readOnly: false,
    };
    const session = await openPostgres(config);
    try {
      pgState.status = 'I';
      expect(session.inTransaction?.()).toBe(false);
      pgState.status = 'T';
      expect(session.inTransaction?.()).toBe(true);
      pgState.status = 'E';
      expect(session.inTransaction?.()).toBe(true);
      pgState.status = null;
      expect(session.inTransaction?.()).toBe(false);
    } finally {
      await session.close();
    }
  });

  it('MySQL reads SERVER_STATUS_IN_TRANS (0x0001) from connection.serverStatus', async () => {
    const config: HostSessionConfig = {
      connectionId: 'm1',
      engine: 'mysql',
      address: '127.0.0.1',
      servername: 'db.local',
      port: 3306,
      ssl: { mode: 'disable' },
      readOnly: false,
    };
    const session = await openMysql(config);
    try {
      mysqlState.serverStatus = 0x0002; // SERVER_STATUS_AUTOCOMMIT only
      expect(session.inTransaction?.()).toBe(false);
      mysqlState.serverStatus = 0x0003; // SERVER_STATUS_IN_TRANS | AUTOCOMMIT
      expect(session.inTransaction?.()).toBe(true);
    } finally {
      await session.close();
    }
  });

  it('SQL Server reads connection.inTransaction', async () => {
    const config: HostSessionConfig = {
      connectionId: 'ms1',
      engine: 'sqlserver',
      address: '127.0.0.1',
      servername: 'db.local',
      port: 1433,
      ssl: { mode: 'disable' },
      readOnly: false,
    };
    const session = await openSqlServer(config);
    try {
      tediousState.inTransaction = false;
      expect(session.inTransaction?.()).toBe(false);
      tediousState.inTransaction = true;
      expect(session.inTransaction?.()).toBe(true);
    } finally {
      await session.close();
    }
  });
});
