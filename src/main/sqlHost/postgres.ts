/** Postgres through `pg` and `pg-cursor`: rows stream in pages from a server-side portal. */

import type { Duplex } from 'node:stream';
import { readFileSync } from 'node:fs';
import type { ConnectionOptions } from 'node:tls';
import pg from 'pg';
import Cursor from 'pg-cursor';
import type { FieldDef, QueryArrayConfig, QueryArrayResult, QueryResult } from 'pg';
import { ROW_EDIT_BUDGET_MS } from '../../shared/sqlRowEdits';
import { assignColumnKeys, columnKey, rowFromValues, type SqlColumnMetadata } from '../../shared/sqlWorkspace';
import { EDIT_LOCK_WAIT_S, editDeadline, expectOneRow, wholeRows, type DriverRows, type DriverSession } from '../../shared/sqlDriver';
import { explainRowEstimate, introspectPostgres, postgresColumnType } from '../../shared/sqlCatalog/postgres';
import type { HostSessionConfig } from './protocol';

// Dates, times, intervals, JSON and money stay as the server prints them.
const RAW_TEXT_OIDS = new Set([1082, 1083, 1114, 1184, 1266, 1186, 114, 3802, 790]);
const types = {
  getTypeParser: ((oid: number, format?: 'text' | 'binary') =>
    RAW_TEXT_OIDS.has(oid) ? (value: string) => value : pg.types.getTypeParser(oid, format as 'text')) as typeof pg.types.getTypeParser,
};

const columnType = (field: FieldDef) => postgresColumnType(field.dataTypeID, field.dataTypeModifier);

function pgSsl(config: HostSessionConfig): ConnectionOptions | false {
  const ssl = config.ssl ?? { mode: 'verify-full' as const };
  if (ssl.mode === 'disable') return false;
  const files: ConnectionOptions = {
    ...(ssl.caPath ? { ca: readFileSync(ssl.caPath) } : {}),
    ...(ssl.certPath ? { cert: readFileSync(ssl.certPath) } : {}),
    ...(ssl.keyPath ? { key: readFileSync(ssl.keyPath) } : {}),
    ...(config.servername ? { servername: config.servername } : {}),
  };
  if (ssl.mode === 'prefer' || ssl.mode === 'require') return { ...files, rejectUnauthorized: false };
  // verify-ca checks the chain only; verify-full also checks the name.
  return ssl.mode === 'verify-ca' ? { ...files, rejectUnauthorized: true, checkServerIdentity: () => undefined } : { ...files, rejectUnauthorized: true };
}

function clientConfig(config: HostSessionConfig, ssl: ConnectionOptions | false, connect?: () => Duplex): pg.ClientConfig {
  return {
    ...(connect ? { stream: connect } : {}),
    host: config.address ?? config.servername ?? 'localhost',
    port: config.port ?? 5432,
    ...(config.database ? { database: config.database } : {}),
    ...(config.user ? { user: config.user } : {}),
    // A function keeps pg from falling back to PGPASSWORD or a .pgpass file for another host.
    password: () => config.password ?? '',
    ssl,
    application_name: 'Lingua',
    connectionTimeoutMillis: 10_000,
    types,
  };
}

/** One statement over the extended protocol, which refuses a string holding several; `queryMode` is missing from the pg typings. */
const oneStatement = (text: string): pg.QueryConfig => ({ text, queryMode: 'extended' }) as pg.QueryConfig;

function readPage(cursor: Cursor, limit: number): Promise<{ rows: unknown[][]; result: QueryResult }> {
  return new Promise((resolve, reject) => {
    cursor.read(limit, (err, rows, result) => (err ? reject(err) : resolve({ rows: rows as unknown[][], result })));
  });
}

export async function openPostgres(config: HostSessionConfig, connect?: () => Duplex): Promise<DriverSession> {
  let ssl = pgSsl(config);
  let client = new pg.Client(clientConfig(config, ssl, connect));
  try {
    await client.connect();
  } catch (err) {
    // prefer: fall back to plain TCP when the server has no TLS.
    if (config.ssl?.mode !== 'prefer' || !/does not support SSL/i.test(String(err))) throw err;
    ssl = false;
    client = new pg.Client(clientConfig(config, ssl, connect));
    await client.connect();
  }
  let lost: (() => void) | undefined;
  // An idle client whose socket drops emits 'error'; unheard, that would end the host.
  client.on('error', () => lost?.());
  if (config.readOnly) await client.query('SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY');
  const processId = (client as unknown as { processID?: number }).processID;

  return {
    async version() {
      const result = await client.query<{ server_version: string }>('SHOW server_version');
      return `PostgreSQL ${String(result.rows[0]?.server_version ?? '').split(' ')[0]}`;
    },

    async applyEdits(statements) {
      const inTime = editDeadline();
      await client.query('BEGIN');
      try {
        // A blocked or slow statement fails on the server, so the transaction can never commit late.
        await client.query(`SET LOCAL lock_timeout = '${EDIT_LOCK_WAIT_S}s'`);
        await client.query(`SET LOCAL statement_timeout = '${ROW_EDIT_BUDGET_MS / 2}ms'`);
        for (const [index, statement] of statements.entries()) {
          inTime();
          expectOneRow(index, (await client.query(statement.sql, statement.params)).rowCount);
        }
        inTime();
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw err;
      }
    },

    async run(sql, { readWrite }) {
      if (readWrite && config.readOnly) {
        // One read-write transaction for this run; the extended protocol keeps it to one statement.
        await client.query('BEGIN READ WRITE');
        try {
          const result = await client.query({ ...oneStatement(sql), rowMode: 'array' } as QueryArrayConfig);
          await client.query('COMMIT');
          return wholeResult(result);
        } catch (err) {
          await client.query('ROLLBACK').catch(() => undefined);
          throw err;
        }
      }
      // Every run on a read-only connection gets its own read-only transaction, so a statement
      // that changes the session default cannot make the next one writable.
      const guarded = config.readOnly;
      if (guarded) await client.query('BEGIN READ ONLY');
      const end = () => (guarded ? client.query('ROLLBACK').then(() => undefined, () => undefined) : Promise.resolve());
      const sentAt = performance.now();
      const cursor = client.query(new Cursor(sql, undefined, { types, rowMode: 'array' }));
      let first: { rows: unknown[][]; result: QueryResult };
      try {
        first = await readPage(cursor, 1);
      } catch (err) {
        await cursor.close().catch(() => undefined);
        await end();
        throw err;
      }
      const columns = assignColumnKeys((first.result.fields ?? []).map((field) => ({ name: field.name, type: columnType(field) })));
      const keys = columns.map(columnKey);
      let pending = first.rows.map((row) => rowFromValues(keys, row));
      let done = first.rows.length === 0;
      return {
        columns,
        ...(columns.length === 0 && first.result.rowCount != null ? { affectedRows: first.result.rowCount } : {}),
        sentAt,
        async next(limit) {
          const rows = pending.slice(0, limit);
          pending = pending.slice(rows.length);
          while (rows.length < limit && !done) {
            const page = await readPage(cursor, limit - rows.length);
            rows.push(...page.rows.map((row) => rowFromValues(keys, row)));
            if (page.rows.length === 0) done = true;
          }
          return { rows, done: done && pending.length === 0 };
        },
        async close() {
          await cursor.close().catch(() => undefined);
          await end();
        },
      };
    },

    async cancel() {
      if (!processId) return false;
      const side = new pg.Client(clientConfig(config, ssl, connect));
      try {
        await side.connect();
        await side.query('SELECT pg_cancel_backend($1)', [processId]);
        return true;
      } catch {
        return false;
      } finally {
        await side.end().catch(() => undefined);
      }
    },

    onLost(listener) {
      lost = listener;
    },

    async estimateRows(sql) {
      try {
        // A read-only transaction that is rolled back: the plan is all this may produce.
        // Short lock/statement timeouts avoid self-deadlock if the user's open transaction holds DDL/table locks.
        await client.query('BEGIN READ ONLY');
        await client.query("SET LOCAL lock_timeout = '2s'");
        await client.query("SET LOCAL statement_timeout = '5s'");
        const result = await client.query(oneStatement(`EXPLAIN (FORMAT JSON) ${sql}`));
        return explainRowEstimate((result.rows[0] as Record<string, unknown> | undefined)?.['QUERY PLAN']);
      } catch {
        return null;
      } finally {
        await client.query('ROLLBACK').catch(() => undefined);
      }
    },

    async nameContext() {
      const result = await client.query(
        `SELECT pg_catalog.current_setting('search_path') AS path, current_user::text AS role,
          EXISTS (SELECT 1 FROM pg_catalog.pg_class WHERE relnamespace = pg_catalog.pg_my_temp_schema()) AS temp`
      );
      return JSON.stringify(result.rows[0]);
    },

    encrypted: () => ssl !== false,

    tls() {
      if (ssl === false) return undefined;
      const socket = (client as unknown as { connection?: { stream?: { getPeerCertificate?: () => { subject?: { CN?: string }; valid_to?: string } } } }).connection?.stream;
      const cert = socket?.getPeerCertificate?.();
      if (!cert || !cert.subject) return undefined;
      return { ...(cert.subject.CN ? { subject: cert.subject.CN } : {}), ...(cert.valid_to ? { validTo: cert.valid_to } : {}) };
    },

    async introspect(request) {
      // Catalog functions resolve in pg_catalog only, so a same-named function elsewhere on the path never runs.
      await client.query('BEGIN READ ONLY');
      try {
        await client.query('SET LOCAL search_path = pg_catalog, pg_temp');
        await client.query('SET LOCAL statement_timeout = 25000');
        return await introspectPostgres(async (sql, values) => (await client.query(sql, values)).rows as Array<Record<string, unknown>>, request);
      } finally {
        await client.query('ROLLBACK').catch(() => undefined);
      }
    },

    close: () => client.end(),
  };
}

function wholeResult(result: QueryArrayResult): DriverRows {
  const columns: SqlColumnMetadata[] = assignColumnKeys((result.fields ?? []).map((field) => ({ name: field.name, type: columnType(field) })));
  const keys = columns.map(columnKey);
  return wholeRows(
    columns,
    result.rows.map((row) => rowFromValues(keys, row)),
    columns.length === 0 && result.rowCount != null ? result.rowCount : undefined
  );
}
