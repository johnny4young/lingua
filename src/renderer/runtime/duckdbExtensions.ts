import i18next from 'i18next';
import { splitSqlStatements } from '../../shared/sqlStatements';
import { sha256HexToIntegrity } from './wasmIntegrity';

const DUCKDB_WASM_FETCH_MAX_RETRIES = 3;
const DUCKDB_WASM_FETCH_BASE_DELAY_MS = 500;

export async function fetchRuntimeAssetWithRetry(
  url: string,
  maxRetries: number = DUCKDB_WASM_FETCH_MAX_RETRIES,
  baseDelayMs: number = DUCKDB_WASM_FETCH_BASE_DELAY_MS,
  sleep: (ms: number) => Promise<void> = (ms) =>
    new Promise((resolve) => setTimeout(resolve, ms)),
  init?: RequestInit
): Promise<Response> {
  if (init?.integrity) return fetch(url, init);

  let lastError: Error | null = null;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      const response = await fetch(url, init);
      if (response.status < 500 || attempt === maxRetries) {
        return response;
      }
      lastError = new Error(`${response.status} ${response.statusText}`);
    } catch (networkError) {
      lastError = networkError instanceof Error ? networkError : new Error(String(networkError));
      if (attempt === maxRetries) throw lastError;
    }
    await sleep(baseDelayMs * 2 ** attempt);
  }
  throw lastError ?? new Error('Failed to fetch DuckDB runtime');
}

export async function fetchVerifiedWasmUrl(
  url: string,
  expectedSha256: string
): Promise<string> {
  const integrity = sha256HexToIntegrity(expectedSha256);
  let response: Response;
  try {
    response = await fetchRuntimeAssetWithRetry(
      url,
      undefined,
      undefined,
      undefined,
      { integrity }
    );
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(
      `Failed to fetch DuckDB runtime (${reason}). Either the network dropped or the ` +
        `mirror returned an HTTP error or failed its integrity check against sha256 ${expectedSha256}. ` +
        'The browser does not expose the status for integrity failures; no automatic retry was attempted.',
      { cause: error }
    );
  }
  if (!response.ok) {
    throw new Error(
      `Failed to fetch DuckDB runtime (${response.status} ${response.statusText})`
    );
  }
  return URL.createObjectURL(await response.blob());
}

export const VENDORED_EXTENSIONS_DIR = '../duckdb-extensions/v1.4.3/wasm_eh';
const EXTENSION_FETCH_TIMEOUT_MS = 15_000;

/** Extensions Lingua ships; DuckDB reaches for any other one by name and fails. */
export const VENDORED_DUCKDB_EXTENSIONS = ['json', 'icu', 'parquet'] as const;
export type VendoredDuckDbExtension = (typeof VENDORED_DUCKDB_EXTENSIONS)[number];
export type DuckDbExtensionLoaders = Record<VendoredDuckDbExtension, () => Promise<boolean>>;

/** Keeps DuckDB off its own host. An autoload through this repository traps in the EH build, so autoloading stays off. */
export const CLOSE_EXTENSION_REPOSITORY_SQL = ["SET custom_extension_repository='data:'", 'SET autoload_known_extensions=false'];
const MISSING_EXTENSION_ERROR = /(?:Failed to load 'data:[^']*\/|but it exists in the )([a-z0-9_]+)(?:\.duckdb_extension\.wasm'| extension)/;
const PARQUET_SQL = /parquet/i;

/** The extension a failed statement needed, when DuckDB's closed repository is why it failed. */
export function missingExtensionName(err: unknown): string | undefined {
  const raw = err instanceof Error ? err.message : String(err ?? '');
  return MISSING_EXTENSION_ERROR.exec(raw)?.[1];
}

const isVendoredExtension = (name: string | undefined): name is VendoredDuckDbExtension =>
  (VENDORED_DUCKDB_EXTENSIONS as readonly string[]).includes(name ?? '');

/** A sentence for a statement that failed for want of an extension; undefined for any other failure. */
export function missingExtensionMessage(err: unknown): string | undefined {
  const name = missingExtensionName(err);
  if (!name) return undefined;
  return i18next.t(isVendoredExtension(name) ? 'sqlWorkspace.extension.notLoaded' : 'sqlWorkspace.extension.notIncluded', { name });
}

export async function readExtensionToBlobUrl(url: string): Promise<string> {
  const file = url.slice(url.lastIndexOf('/') + 1);
  const response = await fetch(url, { signal: AbortSignal.timeout(EXTENSION_FETCH_TIMEOUT_MS) });
  if (!response.ok) throw new Error(`Failed to fetch ${file} (${response.status})`);
  return `${URL.createObjectURL(await response.blob())}#/${file}`;
}

/** A failed load leaves the next call free to retry; DuckDB checks the file's signature. */
export function createExtensionLoader(
  run: (sql: string) => Promise<void>,
  readToBlobUrl: () => Promise<string>
): () => Promise<boolean> {
  let loading: Promise<boolean> | null = null;
  const load = async (): Promise<boolean> => {
    const blobUrl = await readToBlobUrl();
    try {
      await run(`LOAD '${blobUrl}'`);
      return true;
    } finally {
      URL.revokeObjectURL(blobUrl);
    }
  };
  return () =>
    (loading ??= load().catch(() => {
      loading = null;
      return false;
    }));
}

export async function runWithExtensions<T>(
  sql: string,
  run: () => Promise<T>,
  loaders: DuckDbExtensionLoaders,
  wasStopped: () => boolean
): Promise<T> {
  const load = async (loader: () => Promise<boolean>): Promise<boolean> => {
    const loaded = await loader();
    if (wasStopped()) throw new Error('Query cancelled');
    return loaded;
  };
  if (PARQUET_SQL.test(sql)) await load(loaders.parquet);
  try {
    return await run();
  } catch (err) {
    const name = missingExtensionName(err);
    if (!isVendoredExtension(name) || splitSqlStatements(sql).length !== 1 || !(await load(loaders[name]))) throw err;
    return run();
  }
}
