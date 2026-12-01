import { asRelativePath } from '../../shared/fs/brandedIds';
import {
  allocateProjectFileSlug,
  parseProjectHttpRequest,
  parseProjectSqlQuery,
  PROJECT_LINGUA_HTTP_DIR,
  PROJECT_LINGUA_SQL_DIR,
  redactUrlSecretsForShare,
  serializeProjectHttpRequest,
  serializeProjectSqlQuery,
} from '../../shared/projectLinguaSync';
import { createBlankSqlQuery } from '../../shared/sqlWorkspace';
import { useProjectStore } from '../stores/projectStore';
import { useWorkspaceSqlStore } from '../stores/workspaceSqlStore';
import { useWorkspaceToolStore } from '../stores/workspaceToolStore';
import { pushErrorNotice, pushInfoNotice, pushSuccessNotice } from '../utils/statusNotice';

export interface ProjectLinguaSyncResult {
  readonly ok: boolean;
  readonly count: number;
  readonly reason?: 'no-project' | 'empty' | 'error';
}

function getActiveProjectRootId() {
  return useProjectStore.getState().currentProject?.rootId ?? null;
}

type ProjectLinguaFs = NonNullable<Window['lingua']>['fs'];
type ProjectRootId = Parameters<ProjectLinguaFs['readdir']>[0];

/** A missing folder (`null`) means nothing to import; any other readdir failure is a real error. */
async function listProjectLinguaFiles(
  fs: ProjectLinguaFs,
  rootId: ProjectRootId,
  dir: string,
  extension: string
): Promise<Array<{ name: string }> | null | 'unreadable'> {
  try {
    const entries = await fs.readdir(rootId, asRelativePath(dir));
    return entries
      .filter((entry) => !entry.isDirectory && entry.name.toLowerCase().endsWith(extension))
      .sort((a, b) => a.name.localeCompare(b.name));
  } catch (error) {
    // IPC drops `code`, so the errno survives only in the message.
    return /\bENOENT\b/.test(error instanceof Error ? error.message : String(error)) ? null : 'unreadable';
  }
}

function reportUnreadableFolder(): ProjectLinguaSyncResult {
  pushErrorNotice('projectLingua.syncFailed');
  return { ok: false, count: 0, reason: 'error' };
}

const IMPORT_NOTICE_KEYS = {
  http: {
    partial: 'projectLingua.http.importPartial',
    nothing: 'projectLingua.http.nothingToImport',
    imported: 'projectLingua.http.imported',
  },
  sql: {
    partial: 'projectLingua.sql.importPartial',
    nothing: 'projectLingua.sql.nothingToImport',
    imported: 'projectLingua.sql.imported',
  },
} as const;

function reportImportOutcome(
  surface: keyof typeof IMPORT_NOTICE_KEYS,
  count: number,
  failedCount: number
): ProjectLinguaSyncResult {
  const keys = IMPORT_NOTICE_KEYS[surface];
  if (failedCount > 0) {
    pushErrorNotice(keys.partial, { values: { count, failed: failedCount } });
    return { ok: false, count, reason: 'error' };
  }
  if (count === 0) {
    pushInfoNotice(keys.nothing);
    return { ok: true, count: 0 };
  }
  pushSuccessNotice(keys.imported, { values: { count } });
  return { ok: true, count };
}

// Export blanks secret URL params, so compare redacted forms or every round trip duplicates.
function httpDedupeKey(request: { method: string; name: string; url: string }): string {
  return `${request.method}:${request.name}:${redactUrlSecretsForShare(request.url)}`;
}

/** Export current HTTP requests to `.lingua/http/*.json` inside the open project (zero secrets). */
export async function exportHttpToProjectLingua(): Promise<ProjectLinguaSyncResult> {
  const rootId = getActiveProjectRootId();
  if (!rootId || !window.lingua?.fs) {
    pushInfoNotice('projectLingua.noProject');
    return { ok: false, count: 0, reason: 'no-project' };
  }
  const requests = useWorkspaceToolStore.getState().requests;
  if (requests.length === 0) {
    pushInfoNotice('projectLingua.http.empty');
    return { ok: false, count: 0, reason: 'empty' };
  }
  try {
    await window.lingua.fs.mkdir(rootId, asRelativePath(PROJECT_LINGUA_HTTP_DIR));
    const usedSlugs = new Set<string>();
    for (const request of requests) {
      const slug = allocateProjectFileSlug(request.name, 'request', usedSlugs);
      const target = asRelativePath(`${PROJECT_LINGUA_HTTP_DIR}/${slug}.json`);
      await window.lingua.fs.write(rootId, target, serializeProjectHttpRequest(request));
    }
    pushSuccessNotice('projectLingua.http.exported', { values: { count: requests.length } });
    return { ok: true, count: requests.length };
  } catch {
    pushErrorNotice('projectLingua.syncFailed');
    return { ok: false, count: 0, reason: 'error' };
  }
}

/** Import Git-tracked `.lingua/http/*.json` requests from the open project into the HTTP workspace. */
export async function importHttpFromProjectLingua(): Promise<ProjectLinguaSyncResult> {
  const rootId = getActiveProjectRootId();
  const fs = window.lingua?.fs;
  if (!rootId || !fs) {
    pushInfoNotice('projectLingua.noProject');
    return { ok: false, count: 0, reason: 'no-project' };
  }
  const jsonFiles = await listProjectLinguaFiles(fs, rootId, PROJECT_LINGUA_HTTP_DIR, '.json');
  if (jsonFiles === 'unreadable') return reportUnreadableFolder();
  if (!jsonFiles) return reportImportOutcome('http', 0, 0);

  const existing = useWorkspaceToolStore.getState().requests;
  const existingKeys = new Set(existing.map(httpDedupeKey));
  const imported = [];
  let failedCount = 0;

  for (const entry of jsonFiles) {
    let content: string;
    try {
      content = await fs.read(rootId, asRelativePath(`${PROJECT_LINGUA_HTTP_DIR}/${entry.name}`));
    } catch {
      failedCount += 1;
      continue;
    }
    const fallback = entry.name.replace(/\.json$/i, '');
    const parsed = parseProjectHttpRequest(content, fallback, () => crypto.randomUUID());
    if (!parsed) continue;
    const dedupeKey = httpDedupeKey(parsed);
    if (existingKeys.has(dedupeKey)) continue;
    existingKeys.add(dedupeKey);
    imported.push(parsed);
  }

  if (imported.length > 0) useWorkspaceToolStore.getState().createRequests(imported);
  return reportImportOutcome('http', imported.length, failedCount);
}

/** Export saved SQL queries to `.lingua/sql/*.sql` inside the open project (zero credentials). */
export async function exportSqlToProjectLingua(): Promise<ProjectLinguaSyncResult> {
  const rootId = getActiveProjectRootId();
  if (!rootId || !window.lingua?.fs) {
    pushInfoNotice('projectLingua.noProject');
    return { ok: false, count: 0, reason: 'no-project' };
  }
  const queries = useWorkspaceSqlStore.getState().queries;
  if (queries.length === 0) {
    pushInfoNotice('projectLingua.sql.empty');
    return { ok: false, count: 0, reason: 'empty' };
  }
  try {
    await window.lingua.fs.mkdir(rootId, asRelativePath(PROJECT_LINGUA_SQL_DIR));
    const usedSlugs = new Set<string>();
    for (const query of queries) {
      const slug = allocateProjectFileSlug(query.name, 'query', usedSlugs);
      const target = asRelativePath(`${PROJECT_LINGUA_SQL_DIR}/${slug}.sql`);
      await window.lingua.fs.write(rootId, target, serializeProjectSqlQuery(query));
    }
    pushSuccessNotice('projectLingua.sql.exported', { values: { count: queries.length } });
    return { ok: true, count: queries.length };
  } catch {
    pushErrorNotice('projectLingua.syncFailed');
    return { ok: false, count: 0, reason: 'error' };
  }
}

/** Import Git-tracked `.lingua/sql/*.sql` queries from the open project into the SQL workspace. */
export async function importSqlFromProjectLingua(): Promise<ProjectLinguaSyncResult> {
  const rootId = getActiveProjectRootId();
  const fs = window.lingua?.fs;
  if (!rootId || !fs) {
    pushInfoNotice('projectLingua.noProject');
    return { ok: false, count: 0, reason: 'no-project' };
  }
  const sqlFiles = await listProjectLinguaFiles(fs, rootId, PROJECT_LINGUA_SQL_DIR, '.sql');
  if (sqlFiles === 'unreadable') return reportUnreadableFolder();
  if (!sqlFiles) return reportImportOutcome('sql', 0, 0);

  const store = useWorkspaceSqlStore.getState();
  const existingKeys = new Set(store.queries.map((q) => `${q.name}:${q.query.trim()}`));
  let count = 0;
  let failedCount = 0;

  for (const entry of sqlFiles) {
    let content: string;
    try {
      content = await fs.read(rootId, asRelativePath(`${PROJECT_LINGUA_SQL_DIR}/${entry.name}`));
    } catch {
      failedCount += 1;
      continue;
    }
    const fallback = entry.name.replace(/\.sql$/i, '');
    const parsed = parseProjectSqlQuery(content, fallback);
    if (!parsed) continue;
    const dedupeKey = `${parsed.name}:${parsed.sql.trim()}`;
    if (existingKeys.has(dedupeKey)) continue;
    existingKeys.add(dedupeKey);
    const blank = createBlankSqlQuery({ id: crypto.randomUUID(), name: parsed.name });
    store.createQuery({
      ...blank,
      query: parsed.sql,
      ...(parsed.folder ? { folder: parsed.folder } : {}),
    });
    count += 1;
  }

  return reportImportOutcome('sql', count, failedCount);
}
