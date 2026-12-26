/** The app's one SQL host: a utilityProcess running `.vite/build/sqlHost.js`. */

import path from 'node:path';
import { utilityProcess } from 'electron';
import { createHost, minimalEnvironment } from '@electron-stagewright/host-supervisor';
import { utilityProcessTransport } from '@electron-stagewright/host-supervisor/utility';
import { reviveSqlHostError } from './sqlHost/hostError';
import { SQL_HOST_OPERATIONS, type SqlHostOps } from './sqlHost/protocol';
import { isDesktopSmokeEnabled } from '../shared/desktopSmoke';

const SQL_HOST_ALLOWED_ENV_KEYS = [
  'HOME',
  'USER',
  'USERPROFILE',
  'NODE_EXTRA_CA_CERTS',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'ALL_PROXY',
  'http_proxy',
  'https_proxy',
  'no_proxy',
  'all_proxy',
  'SSH_AUTH_SOCK',
] as const;

/** Minimal runtime env plus TLS/proxy/SSH-agent vars; never forwards PG or MYSQL vars or unrelated app secrets. */
export function hostEnvironment(env: NodeJS.ProcessEnv): Record<string, string> {
  const base = minimalEnvironment(env);
  for (const key of SQL_HOST_ALLOWED_ENV_KEYS) {
    const value = env[key];
    if (value !== undefined) base[key] = value;
  }
  return base;
}

// A crash or a forced restart ends every session; the next call starts a new host.
export const sqlHost = createHost<SqlHostOps>({
  operations: SQL_HOST_OPERATIONS,
  transport: utilityProcessTransport({
    entry: path.join(__dirname, 'sqlHost.js'),
    serviceName: 'Lingua SQL host',
    stdio: isDesktopSmokeEnabled() ? 'inherit' : 'ignore',
    env: hostEnvironment(process.env),
    fork: (entry, args, options) => utilityProcess.fork(entry, args, options),
  }),
  onExit: () => 'on-demand',
  errors: { revive: reviveSqlHostError },
});

export function disposeSqlHost(): Promise<void> {
  return sqlHost.close();
}
