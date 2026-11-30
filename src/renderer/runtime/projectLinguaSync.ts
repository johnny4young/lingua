import { asRelativePath } from '../../shared/fs/brandedIds';
import {
  allocateProjectFileSlug,
  parseProjectHttpRequest,
  parseProjectSqlQuery,
  PROJECT_LINGUA_HTTP_DIR,
  PROJECT_LINGUA_SQL_DIR,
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
  if (!rootId || !window.lingua?.fs) {
    pushInfoNotice('projectLingua.noProject');
    return { ok: false, count: 0, reason: 'no-project' };
  }
  try {
    const entries = await window.lingua.fs.readdir(rootId, asRelativePath(PROJECT_LINGUA_HTTP_DIR));
    const jsonFiles = entries
      .filter((entry) => !entry.isDirectory && entry.name.toLowerCase().endsWith('.json'))
      .sort((a, b) => a.name.localeCompare(b.name));

    const existing = useWorkspaceToolStore.getState().requests;
    const existingKeys = new Set(existing.map((r) => `${r.method}:${r.name}:${r.url}`));
    const imported = [];

    for (const entry of jsonFiles) {
      const rel = asRelativePath(`${PROJECT_LINGUA_HTTP_DIR}/${entry.name}`);
      const content = await window.lingua.fs.read(rootId, rel);
      const fallback = entry.name.replace(/\.json$/i, '');
      const parsed = parseProjectHttpRequest(content, fallback, () => crypto.randomUUID());
      if (!parsed) continue;
      const dedupeKey = `${parsed.method}:${parsed.name}:${parsed.url}`;
      if (existingKeys.has(dedupeKey)) continue;
      existingKeys.add(dedupeKey);
      imported.push(parsed);
    }

    if (imported.length === 0) {
      pushInfoNotice('projectLingua.http.nothingToImport');
      return { ok: true, count: 0 };
    }

    useWorkspaceToolStore.getState().createRequests(imported);
    pushSuccessNotice('projectLingua.http.imported', { values: { count: imported.length } });
    return { ok: true, count: imported.length };
  } catch {
    pushInfoNotice('projectLingua.http.nothingToImport');
    return { ok: false, count: 0, reason: 'empty' };
  }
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
  if (!rootId || !window.lingua?.fs) {
    pushInfoNotice('projectLingua.noProject');
    return { ok: false, count: 0, reason: 'no-project' };
  }
  try {
    const entries = await window.lingua.fs.readdir(rootId, asRelativePath(PROJECT_LINGUA_SQL_DIR));
    const sqlFiles = entries
      .filter((entry) => !entry.isDirectory && entry.name.toLowerCase().endsWith('.sql'))
      .sort((a, b) => a.name.localeCompare(b.name));

    const store = useWorkspaceSqlStore.getState();
    const existingKeys = new Set(store.queries.map((q) => `${q.name}:${q.query.trim()}`));
    let count = 0;

    for (const entry of sqlFiles) {
      const rel = asRelativePath(`${PROJECT_LINGUA_SQL_DIR}/${entry.name}`);
      const content = await window.lingua.fs.read(rootId, rel);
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

    if (count === 0) {
      pushInfoNotice('projectLingua.sql.nothingToImport');
      return { ok: true, count: 0 };
    }
    pushSuccessNotice('projectLingua.sql.imported', { values: { count } });
    return { ok: true, count };
  } catch {
    pushInfoNotice('projectLingua.sql.nothingToImport');
    return { ok: false, count: 0, reason: 'empty' };
  }
}
