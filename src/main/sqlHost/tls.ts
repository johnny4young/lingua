import { readFileSync } from 'node:fs';
import type tls from 'node:tls';
import type { HostSessionConfig } from './protocol';

export interface TlsKeyMaterial {
  ca?: Buffer;
  cert?: Buffer;
  key?: Buffer;
}

export function readTlsKeyMaterial(ssl: NonNullable<HostSessionConfig['ssl']>): TlsKeyMaterial {
  return {
    ...(ssl.caPath ? { ca: readFileSync(ssl.caPath) } : {}),
    ...(ssl.certPath ? { cert: readFileSync(ssl.certPath) } : {}),
    ...(ssl.keyPath ? { key: readFileSync(ssl.keyPath) } : {}),
  };
}

export function buildStandardTlsOptions(
  ssl: NonNullable<HostSessionConfig['ssl']>,
  extra: tls.ConnectionOptions = {}
): tls.ConnectionOptions {
  const files: tls.ConnectionOptions = {
    ...readTlsKeyMaterial(ssl),
    ...extra,
  };
  if (ssl.mode === 'prefer' || ssl.mode === 'require') {
    return { ...files, rejectUnauthorized: false };
  }
  // verify-ca checks the chain only; verify-full also verifies server identity.
  return ssl.mode === 'verify-ca'
    ? { ...files, rejectUnauthorized: true, checkServerIdentity: () => undefined }
    : { ...files, rejectUnauthorized: true };
}
