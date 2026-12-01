/**
 * Encrypted secret store on Electron `safeStorage`.
 *
 * One file per id under `userData/secrets`, written atomically with mode 0600.
 * When the OS offers no real keyring (encryption unavailable, or Linux reports
 * the `basic_text` backend) values are kept in memory for the session and
 * never written to disk.
 */

import { randomUUID } from 'node:crypto';
import { chmod, mkdir, open, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  isValidSecretId,
  isValidSecretPrefix,
  isValidSecretValue,
  type SecretStorageMode,
  type SecretVaultStatus,
  type SecretWriteResult,
} from '../shared/secretVault';

export interface SafeStorageLike {
  isEncryptionAvailable(): boolean;
  encryptString(plainText: string): Buffer;
  decryptString(encrypted: Buffer): string;
  getSelectedStorageBackend?: () => string;
}

export interface SecretStore {
  status(): SecretVaultStatus;
  set(id: string, value: string): Promise<SecretWriteResult>;
  get(id: string): Promise<string | null>;
  has(id: string): Promise<boolean>;
  delete(id: string): Promise<boolean>;
  list(prefix: string): Promise<string[]>;
}

const FILE_SUFFIX = '.secret';
const TMP_SUFFIX = '.tmp';
/** Linux backends that encrypt with a real keyring; anything else stays in memory. */
const LINUX_KEYRINGS = new Set(['gnome_libsecret', 'kwallet', 'kwallet5', 'kwallet6']);

export function resolveSecretsDir(userDataDir: string): string {
  return path.join(userDataDir, 'secrets');
}

export function createSecretStore(options: {
  readonly dir: string;
  readonly safeStorage: SafeStorageLike;
  readonly platform?: NodeJS.Platform;
}): SecretStore {
  const { dir, safeStorage } = options;
  const platform = options.platform ?? process.platform;
  const session = new Map<string, string>();
  // File stamp whose last get() could not decrypt it, so has() stays honest without decrypting.
  const undecryptable = new Map<string, { mtimeMs: number; ino: number }>();
  const writeGen = new Map<string, number>();
  const bumpWriteGen = (id: string) => {
    writeGen.set(id, (writeGen.get(id) ?? 0) + 1);
  };

  const backend =
    platform === 'linux' ? safeStorage.getSelectedStorageBackend?.() : undefined;
  const keyring = platform !== 'linux' || (backend !== undefined && LINUX_KEYRINGS.has(backend));
  const mode: SecretStorageMode =
    safeStorage.isEncryptionAvailable() && keyring ? 'encrypted' : 'session';

  const fileFor = (id: string) => path.join(dir, `${id}${FILE_SUFFIX}`);

  // Temp files left by a crash mid-write; writes wait for this so it never sees theirs.
  const sweep = readdir(dir)
    .then((names) =>
      Promise.all(
        names.filter((name) => name.endsWith(TMP_SUFFIX)).map((name) => rm(path.join(dir, name), { force: true }))
      )
    )
    .catch(() => undefined);

  return {
    status: () => (backend ? { mode, backend } : { mode }),

    async set(id, value) {
      if (!isValidSecretId(id)) return { ok: false, reason: 'invalid-id' };
      if (!isValidSecretValue(value)) return { ok: false, reason: 'invalid-value' };
      if (mode === 'session') {
        session.set(id, value);
        return { ok: true, mode };
      }
      await sweep;
      const target = fileFor(id);
      const tmp = `${target}.${randomUUID()}${TMP_SUFFIX}`;
      try {
        await mkdir(dir, { recursive: true, mode: 0o700 });
        await writeFile(tmp, safeStorage.encryptString(value), { mode: 0o600 });
        if (platform !== 'win32') await chmod(tmp, 0o600);
        await rename(tmp, target);
        bumpWriteGen(id);
        undecryptable.delete(id);
        return { ok: true, mode };
      } catch {
        await rm(tmp, { force: true }).catch(() => undefined);
        return { ok: false, reason: 'write-failed' };
      }
    },

    async get(id) {
      if (!isValidSecretId(id)) return null;
      if (mode === 'session') return session.get(id) ?? null;
      const gen = writeGen.get(id) ?? 0;
      let encrypted: Buffer;
      let stamp: { mtimeMs: number; ino: number };
      let handle;
      try {
        handle = await open(fileFor(id), 'r');
        const info = await handle.stat();
        encrypted = await handle.readFile();
        stamp = { mtimeMs: info.mtimeMs, ino: info.ino };
      } catch {
        return null;
      } finally {
        await handle?.close().catch(() => undefined);
      }
      try {
        const value = safeStorage.decryptString(encrypted);
        undecryptable.delete(id);
        return value;
      } catch {
        if ((writeGen.get(id) ?? 0) === gen) {
          undecryptable.set(id, stamp);
        }
        return null;
      }
    },

    async has(id) {
      if (!isValidSecretId(id)) return false;
      if (mode === 'session') return session.has(id);
      try {
        const info = await stat(fileFor(id));
        const failed = undecryptable.get(id);
        return !failed || failed.mtimeMs !== info.mtimeMs || failed.ino !== info.ino;
      } catch {
        return false;
      }
    },

    async delete(id) {
      if (!isValidSecretId(id)) return false;
      session.delete(id);
      bumpWriteGen(id);
      undecryptable.delete(id);
      try {
        await rm(fileFor(id), { force: true });
        return true;
      } catch {
        return false;
      }
    },

    async list(prefix) {
      if (!isValidSecretPrefix(prefix)) return [];
      const ids = new Set([...session.keys()].filter((id) => id.startsWith(prefix)));
      // Files from an earlier keyring session are listed too, so a reset can delete them.
      try {
        for (const name of await readdir(dir)) {
          if (!name.endsWith(FILE_SUFFIX)) continue;
          const id = name.slice(0, -FILE_SUFFIX.length);
          if (id.startsWith(prefix) && isValidSecretId(id)) ids.add(id);
        }
      } catch {
        // No secrets written yet.
      }
      return [...ids].sort();
    },
  };
}
