/** Entry point of the SQL host utilityProcess. */

import { serveHost } from '@electron-stagewright/host-supervisor';
import { openClickHouse } from './clickhouse';
import { openDuckdb } from './duckdb';
import { createSqlHost } from './host';
import { SQL_HOST_ERROR_DETAIL } from './hostError';
import { openD1Host, openLibsqlHost, openNeonHost } from './httpEngines';
import { openMysql } from './mysql';
import { openPostgres } from './postgres';
import { SQL_HOST_OPERATIONS, type SqlHostOps } from './protocol';
import { openSqlite } from './sqlite';
import { openSqlServer } from './sqlserver';

const host = createSqlHost({
  postgres: openPostgres,
  mysql: openMysql,
  sqlite: openSqlite,
  duckdb: openDuckdb,
  sqlserver: openSqlServer,
  clickhouse: openClickHouse,
  libsql: openLibsqlHost,
  neon: openNeonHost,
  d1: openD1Host,
});

serveHost<SqlHostOps>({
  operations: SQL_HOST_OPERATIONS,
  start: () => host.handlers,
  stop: () => host.dispose(),
  errors: SQL_HOST_ERROR_DETAIL,
});
