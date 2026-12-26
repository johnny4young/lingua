/**
 * Messages between main and the SQL host utilityProcess. Main resolves and
 * checks the host, reads the password from the secret store and sends one
 * config per request; the host keeps one session per connection id.
 */

import type { SqlColumnMetadata, SqlPhaseTimings } from '../../shared/sqlWorkspace';
import type { SqlConnectionD1, SqlRemoteEngine, SqlSshAuth, SqlSslMode } from '../../shared/sqlConnections';
import type { SqlDbHostKey, SqlDbIntrospect, SqlDbIntrospectResult } from '../../shared/sqlDb';
import type { SqlDriverError } from '../../shared/sqlDriver';
import type { RowEditFailure, RowEditStatement } from '../../shared/sqlRowEdits';
import type { KnownHostKey } from '../sqlSsh/knownHosts';

export interface HostSshHop {
  /** The first hop is the address main resolved and checked; later hops are names the previous hop resolves. */
  host: string;
  port: number;
  user: string;
  /** Keys trusted for this hop, from known_hosts and Lingua's store. */
  known: KnownHostKey[];
  /** The hop as the user named it, for errors and the trust prompt. */
  label: { host: string; port: number };
}

export interface HostSshConfig {
  /** Jump hosts, then the bastion. */
  hops: HostSshHop[];
  auth: SqlSshAuth;
  password?: string;
  privateKey?: string;
  passphrase?: string;
  /** Agent socket or pipe. */
  agent?: string;
  /** The database as the bastion reaches it. */
  target: { host: string; port: number };
}

export interface HostSessionConfig {
  connectionId: string;
  engine: SqlRemoteEngine;
  /** Pinned IP main resolved and checked; the driver connects here. */
  address?: string;
  /** Hostname for TLS SNI and identity checks. */
  servername?: string;
  port?: number;
  database?: string;
  user?: string;
  password?: string;
  ssl?: { mode: SqlSslMode; caPath?: string; certPath?: string; keyPath?: string };
  /** SQLite file. */
  path?: string;
  /** The database host as named, when requests go to another one: Neon's API host is `servername`. */
  host?: string;
  /** Cloudflare D1's account and database. */
  d1?: SqlConnectionD1;
  /** Tunnel to the database; each driver socket is then one of its channels. */
  ssh?: HostSshConfig;
  readOnly: boolean;
  /** True only for the host's dedicated `#catalog` session, never a user query session. */
  dedicatedCatalog?: boolean;
}

interface HostWindow {
  maxRows: number;
  maxBytes: number;
}

type HostDisconnectScope = 'all' | 'session';

export interface HostDisconnectResult {
  disconnected: boolean;
  inTransaction?: boolean;
}

/** The SQL host's closed list of operations. A failure throws `SqlHostError`, whose detail is a `HostError`. */
export interface SqlHostOps {
  test(config: HostSessionConfig): Promise<HostTestResult>;
  /** Aborting it cancels the statement; an engine that cannot stop it answers with `restart`. */
  execute(config: HostSessionConfig, runId: string, sql: string, readWrite: boolean, window: HostWindow): Promise<HostExecuteResult>;
  fetch(runId: string, limit: number, maxBytes: number): Promise<HostFetchResult>;
  closeRun(runId: string): Promise<null>;
  estimate(config: HostSessionConfig, sql: string): Promise<number | null>;
  introspect(config: HostSessionConfig, request: SqlDbIntrospect): Promise<SqlDbIntrospectResult>;
  applyEdits(config: HostSessionConfig, statements: RowEditStatement[]): Promise<{ applied: number }>;
  disconnect(connectionId: string, scope: HostDisconnectScope): Promise<HostDisconnectResult>;
}

/** One operation as data, as the host's handler and its tests take it. */
export type HostRequest =
  | { type: 'test'; config: HostSessionConfig }
  | { type: 'execute'; config: HostSessionConfig; runId: string; sql: string; readWrite: boolean; window: HostWindow }
  | { type: 'fetch'; runId: string; limit: number; maxBytes: number }
  | { type: 'close-run'; runId: string }
  | { type: 'estimate'; config: HostSessionConfig; sql: string }
  | { type: 'introspect'; config: HostSessionConfig; request: SqlDbIntrospect }
  | { type: 'apply-edits'; config: HostSessionConfig; statements: RowEditStatement[] }
  | { type: 'disconnect'; connectionId: string; scope?: HostDisconnectScope };

export const QUERY_CANCELLED_MESSAGE = 'The query was cancelled.';

export const SQL_HOST_OPERATIONS = [
  'test',
  'execute',
  'fetch',
  'closeRun',
  'estimate',
  'introspect',
  'applyEdits',
  'disconnect',
] as const satisfies ReadonlyArray<keyof SqlHostOps>;

export interface HostTestResult {
  tcpMs?: number;
  /** Handshake, sign-in and forwarding through every hop. */
  sshMs?: number;
  connectMs: number;
  serverMs: number;
  serverVersion: string;
  tls?: { subject?: string; validTo?: string };
  /** False when the session runs without TLS. */
  encrypted?: boolean;
}

export interface HostExecuteResult {
  columns: SqlColumnMetadata[];
  rows: Array<Record<string, unknown>>;
  rowCount: number;
  tooLarge: boolean;
  rowCountIsLowerBound: boolean;
  hasMore: boolean;
  affectedRows?: number;
  /** Plan, execute and fetch milliseconds; absent when the engine cannot tell them apart. */
  phases?: SqlPhaseTimings;
  /** Unique token identifying the host session instance that executed this statement. */
  sessionToken?: string;
}

export interface HostFetchResult {
  rows: Array<Record<string, unknown>>;
  done: boolean;
  bytes: number;
}

export interface HostError extends SqlDriverError {
  /** The key a hop presented that no one trusts yet. */
  hostKey?: SqlDbHostKey & { type: string };
  cancelled?: boolean;
  /** True when the call was aborted in main before reaching the host. */
  notSent?: boolean;
  /** The engine could not stop a cancelled statement; main restarts the host. */
  restart?: boolean;
  /** Why staged edits rolled back. */
  edit?: RowEditFailure;
}

