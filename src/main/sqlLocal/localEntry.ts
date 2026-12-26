/** Entry point of the Local SQL utilityProcess. */

import { serveHost } from '@electron-stagewright/host-supervisor';
import { SQL_HOST_ERROR_DETAIL } from '../sqlHost/hostError';
import { createSqlLocalEngine } from './engine';
import { SQL_LOCAL_OPERATIONS, SQL_LOCAL_STREAMS, type SqlLocalOps } from './protocol';
import { resolveDuckDbStringReader } from './stringReader';

const engine = createSqlLocalEngine(() => import('@duckdb/node-api'), resolveDuckDbStringReader());

serveHost<SqlLocalOps>({
  operations: SQL_LOCAL_OPERATIONS,
  streams: SQL_LOCAL_STREAMS,
  start: () => engine.handlers,
  stop: () => engine.dispose(),
  errors: SQL_HOST_ERROR_DETAIL,
});
