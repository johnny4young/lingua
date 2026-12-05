import type { HttpResponseV1 } from '../../shared/httpWorkspaceSchema';
import { deriveHttpSqlTableName, extractHttpSqlPayload } from '../../shared/httpSqlPayload';
import { quoteSqlIdentifier } from '../../shared/sqlQuote';
import { createBlankSqlQuery, dedupeTableName, MAX_IMPORT_BYTES } from '../../shared/sqlWorkspace';
import { getSupportedLocaleTranslations } from '../i18n';
import { admitSqlQueryTab } from '../components/SqlWorkspace/sqlQueryTabBudget';
import { useWorkspaceSqlStore } from '../stores/workspaceSqlStore';
import { pushErrorNotice, pushInfoNotice, pushSuccessNotice } from '../utils/statusNotice';
import { trackEvent } from '../utils/telemetry';
import { getDuckDbEngine, importFileAsTable } from './duckdbClient';
import { openSqlWorkspaceTab } from './openWorkspaceTab';

export type HttpToSqlOutcome =
  | { ok: true; tableName: string; rowCount: number; openedScratch: boolean }
  | { ok: false; reason: 'too-large' | 'empty-rows' | 'unsupported' | 'import-failed' };

async function listExistingMainTableNames(): Promise<string[]> {
  try {
    const engine = await getDuckDbEngine();
    const conn = await engine.connect();
    try {
      const { rows } = await conn.query(
        "SELECT table_name FROM information_schema.tables WHERE table_schema = 'main'"
      );
      return rows
        .map((row) => row['table_name'])
        .filter((name): name is string => typeof name === 'string');
    } finally {
      await conn.close();
    }
  } catch {
    return [];
  }
}

/**
 * Load an HTTP response body (JSON array, wrapped JSON envelope, single JSON object,
 * NDJSON, or CSV) into a collision-free Local DuckDB table, open SQL Workspace, and
 * seed a Local scratch query (`SELECT * FROM "<table>" LIMIT 100;`).
 *
 * Kept lazy-loaded so `duckdbClient` and SQL stores stay out of the HTTP chunk.
 * Zero payload or URL bytes leave the device.
 */
export async function queryHttpResponseInSql(args: {
  response: HttpResponseV1;
  requestName?: string | undefined;
}): Promise<HttpToSqlOutcome> {
  const extracted = extractHttpSqlPayload(args.response);
  if (!extracted.ok) {
    if (extracted.reason === 'too-large') {
      pushErrorNotice('httpWorkspace.response.queryInSqlTooLarge', {
        values: { limit: Math.floor(MAX_IMPORT_BYTES / (1024 * 1024)) },
      });
    } else if (extracted.reason === 'empty-rows') {
      pushInfoNotice('httpWorkspace.response.queryInSqlEmpty');
    } else {
      pushErrorNotice('httpWorkspace.response.queryInSqlUnsupported');
    }
    return { ok: false, reason: extracted.reason };
  }

  const [existing, untitledNames] = await Promise.all([
    listExistingMainTableNames(),
    getSupportedLocaleTranslations('httpWorkspace.requestList.rename.placeholder'),
  ]);
  const baseName = deriveHttpSqlTableName({
    requestName: args.requestName,
    url: args.response.url,
    unwrappedKey: extracted.unwrappedKey,
    untitledNames,
  });
  const tableName = dedupeTableName(baseName, existing);

  let rowCount: number;
  try {
    const imported = await importFileAsTable({
      fileName: `${tableName}.${extracted.format}`,
      tableName,
      format: extracted.format,
      bytes: extracted.bytes,
    });
    rowCount = imported.rowCount;
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    pushErrorNotice('httpWorkspace.response.queryInSqlFailed', { values: { detail } });
    return { ok: false, reason: 'import-failed' };
  }

  openSqlWorkspaceTab();

  let openedScratch = false;
  if (admitSqlQueryTab(trackEvent)) {
    const sql = `SELECT *\nFROM ${quoteSqlIdentifier(tableName)}\nLIMIT 100;`;
    // Omit `connectionId` so HTTP tables always open against Local DuckDB, never a remote DB.
    useWorkspaceSqlStore.getState().createQuery(
      createBlankSqlQuery({
        id: crypto.randomUUID(),
        name: tableName,
        query: sql,
        kind: 'scratch',
      })
    );
    openedScratch = true;
  }

  pushSuccessNotice('httpWorkspace.response.queryInSqlSuccess', {
    values: { table: tableName, count: rowCount },
  });

  return { ok: true, tableName, rowCount, openedScratch };
}
