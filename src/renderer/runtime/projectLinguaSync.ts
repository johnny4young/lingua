import { asRelativePath } from '../../shared/fs/brandedIds';
import {
  allocateProjectFileSlug,
  mergeLocalSecretsIntoImportedHttpRequest,
  parseProjectHttpRequestWithDiagnostics,
  parseProjectSqlQuery,
  PROJECT_LINGUA_HTTP_DIR,
  PROJECT_LINGUA_SQL_DIR,
  projectHttpFingerprint,
  projectSqlFingerprint,
  redactUrlSecretsForShare,
  serializeProjectHttpRequest,
  matchesOlderProjectSqlFingerprint,
  serializeProjectSqlQuery,
} from '../../shared/projectLinguaSync';
import { createBlankSqlQuery } from '../../shared/sqlWorkspace';
import { useProjectStore } from '../stores/projectStore';
import { useWorkspaceSqlStore } from '../stores/workspaceSqlStore';
import { useWorkspaceToolStore } from '../stores/workspaceToolStore';
import {
  pushErrorNotice,
  pushInfoNotice,
  pushSuccessNotice,
  pushWarningNotice,
} from '../utils/statusNotice';

export interface ProjectLinguaSyncResult {
  readonly ok: boolean;
  readonly count: number;
  readonly updatedCount?: number;
  readonly invalidCount?: number;
  readonly degradedCount?: number;
  readonly conflictCount?: number;
  readonly reason?: 'no-project' | 'empty' | 'error';
}

function getActiveProjectIdentity(): { rootId: ProjectRootId; projectKey: string } | null {
  const project = useProjectStore.getState().currentProject;
  if (!project?.rootId) return null;
  return {
    rootId: project.rootId,
    projectKey: project.rootPath || project.id,
  };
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
    invalid: 'projectLingua.http.importWithInvalid',
    degraded: 'projectLingua.http.importDegraded',
    conflict: 'projectLingua.http.importConflict',
    updated: 'projectLingua.http.updated',
    importedAndUpdated: 'projectLingua.http.importedAndUpdated',
    nothing: 'projectLingua.http.nothingToImport',
    imported: 'projectLingua.http.imported',
  },
  sql: {
    partial: 'projectLingua.sql.importPartial',
    invalid: 'projectLingua.sql.importWithInvalid',
    degraded: 'projectLingua.http.importDegraded',
    conflict: 'projectLingua.sql.importConflict',
    updated: 'projectLingua.sql.updated',
    importedAndUpdated: 'projectLingua.sql.importedAndUpdated',
    nothing: 'projectLingua.sql.nothingToImport',
    imported: 'projectLingua.sql.imported',
  },
} as const;

interface ImportCounts {
  readonly imported: number;
  readonly updated: number;
  readonly readFailed: number;
  readonly invalid: number;
  readonly degraded: number;
  readonly conflicts: number;
}

function reportImportOutcome(
  surface: keyof typeof IMPORT_NOTICE_KEYS,
  counts: ImportCounts
): ProjectLinguaSyncResult {
  const keys = IMPORT_NOTICE_KEYS[surface];
  const { imported, updated, readFailed, invalid, degraded, conflicts } = counts;
  const problemFiles = readFailed + invalid;
  const extraCounts = {
    ...(updated > 0 ? { updatedCount: updated } : {}),
    ...(invalid > 0 ? { invalidCount: invalid } : {}),
    ...(degraded > 0 ? { degradedCount: degraded } : {}),
    ...(conflicts > 0 ? { conflictCount: conflicts } : {}),
  };

  if (problemFiles > 0) {
    if (invalid === 0 && updated === 0 && degraded === 0 && conflicts === 0) {
      pushErrorNotice(keys.partial, { values: { count: imported, failed: readFailed } });
    } else {
      pushErrorNotice(keys.invalid, {
        values: {
          count: imported + updated,
          failed: problemFiles,
        },
      });
    }
    return { ok: false, count: imported, ...extraCounts, reason: 'error' };
  }

  if (degraded > 0) {
    pushWarningNotice(keys.degraded, {
      values: { count: imported + updated, degraded },
    });
    return { ok: true, count: imported, ...extraCounts };
  }

  if (conflicts > 0) {
    pushWarningNotice(keys.conflict, {
      values: { count: imported + updated, conflicts },
    });
    return { ok: true, count: imported, ...extraCounts };
  }

  if (updated > 0) {
    if (imported > 0) {
      pushSuccessNotice(keys.importedAndUpdated, {
        values: { imported, updated },
      });
    } else {
      pushSuccessNotice(keys.updated, { values: { count: updated } });
    }
    return { ok: true, count: imported, ...extraCounts };
  }

  if (imported === 0) {
    pushInfoNotice(keys.nothing);
    return { ok: true, count: 0 };
  }

  pushSuccessNotice(keys.imported, { values: { count: imported } });
  return { ok: true, count: imported };
}

// Export blanks secret URL params, so compare redacted forms or every round trip duplicates.
function httpDedupeKey(request: { method: string; name: string; url: string }): string {
  return `${request.method}:${request.name}:${redactUrlSecretsForShare(request.url)}`;
}

function matchesProjectRoot(
  itemRoot: string | undefined,
  activeProjectKey: string
): boolean {
  return itemRoot === activeProjectKey;
}

/** Export current HTTP requests to `.lingua/http/*.json` inside the open project (zero secrets). */
export async function exportHttpToProjectLingua(): Promise<ProjectLinguaSyncResult> {
  const active = getActiveProjectIdentity();
  if (!active || !window.lingua?.fs) {
    pushInfoNotice('projectLingua.noProject');
    return { ok: false, count: 0, reason: 'no-project' };
  }
  const store = useWorkspaceToolStore.getState();
  const requests = store.requests;
  if (requests.length === 0) {
    pushInfoNotice('projectLingua.http.empty');
    return { ok: false, count: 0, reason: 'empty' };
  }
  try {
    await window.lingua.fs.mkdir(active.rootId, asRelativePath(PROJECT_LINGUA_HTTP_DIR));
    const usedSlugs = new Set<string>();
    for (const request of requests) {
      let targetPath: string;
      if (
        request.projectSourcePath &&
        matchesProjectRoot(request.projectSourceRoot, active.projectKey)
      ) {
        targetPath = request.projectSourcePath;
        const linkedSlug = targetPath
          .slice(`${PROJECT_LINGUA_HTTP_DIR}/`.length)
          .replace(/\.json$/i, '');
        usedSlugs.add(linkedSlug);
      } else {
        const slug = allocateProjectFileSlug(request.name, 'request', usedSlugs);
        targetPath = `${PROJECT_LINGUA_HTTP_DIR}/${slug}.json`;
      }
      const serialized = serializeProjectHttpRequest(request);
      await window.lingua.fs.write(active.rootId, asRelativePath(targetPath), serialized);
      store.updateRequest(request.id, {
        projectSourcePath: targetPath,
        projectSourceRoot: active.projectKey,
        projectSourceHash: projectHttpFingerprint(request),
      });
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
  const active = getActiveProjectIdentity();
  const fs = window.lingua?.fs;
  if (!active || !fs) {
    pushInfoNotice('projectLingua.noProject');
    return { ok: false, count: 0, reason: 'no-project' };
  }
  const jsonFiles = await listProjectLinguaFiles(fs, active.rootId, PROJECT_LINGUA_HTTP_DIR, '.json');
  if (jsonFiles === 'unreadable') return reportUnreadableFolder();
  if (!jsonFiles) {
    return reportImportOutcome('http', {
      imported: 0,
      updated: 0,
      readFailed: 0,
      invalid: 0,
      degraded: 0,
      conflicts: 0,
    });
  }

  const store = useWorkspaceToolStore.getState();
  const existing = store.requests;
  const existingByPath = new Map(
    existing
      .filter(
        (request) =>
          typeof request.projectSourcePath === 'string' &&
          matchesProjectRoot(request.projectSourceRoot, active.projectKey)
      )
      .map((request) => [request.projectSourcePath!, request] as const)
  );
  const existingByDedupeKey = new Map(existing.map((request) => [httpDedupeKey(request), request] as const));
  const imported = [];
  let updatedCount = 0;
  let readFailedCount = 0;
  let invalidCount = 0;
  let degradedCount = 0;
  let conflictCount = 0;

  for (const entry of jsonFiles) {
    const relPath = `${PROJECT_LINGUA_HTTP_DIR}/${entry.name}`;
    let content: string;
    try {
      content = await fs.read(active.rootId, asRelativePath(relPath));
    } catch {
      readFailedCount += 1;
      continue;
    }
    const fallback = entry.name.replace(/\.json$/i, '');
    const diagnostic = parseProjectHttpRequestWithDiagnostics(
      content,
      fallback,
      () => crypto.randomUUID()
    );
    if (!diagnostic.request) {
      invalidCount += 1;
      continue;
    }
    const diskHash = projectHttpFingerprint(diagnostic.request);
    const parsed = {
      ...diagnostic.request,
      projectSourcePath: relPath,
      projectSourceRoot: active.projectKey,
      projectSourceHash: diskHash,
    };
    const isDegraded = diagnostic.dropped.length > 0;
    if (isDegraded) {
      degradedCount += 1;
    }

    const linked = existingByPath.get(relPath);
    if (linked) {
      // Never overwrite a valid linked request with a degraded parse whose optional blocks were dropped.
      if (isDegraded) continue;
      const localHash = projectHttpFingerprint(linked);
      if (diskHash === localHash) {
        if (linked.projectSourceHash !== diskHash) {
          store.updateRequest(linked.id, { projectSourceHash: diskHash });
        }
        continue;
      }
      // If disk has not changed since the last sync, keep local edits intact.
      if (linked.projectSourceHash && diskHash === linked.projectSourceHash) {
        continue;
      }
      // If both disk and local changed since the last sync, surface a conflict instead of overwriting.
      if (
        linked.projectSourceHash &&
        localHash !== linked.projectSourceHash &&
        diskHash !== linked.projectSourceHash
      ) {
        conflictCount += 1;
        continue;
      }
      const merged = mergeLocalSecretsIntoImportedHttpRequest(linked, parsed);
      store.updateRequest(linked.id, {
        name: merged.name,
        method: merged.method,
        url: merged.url,
        headers: merged.headers,
        transport: merged.transport,
        timeoutMs: merged.timeoutMs,
        queryParams: merged.queryParams,
        body: merged.body,
        auth: merged.auth,
        assertions: merged.assertions,
        captures: merged.captures,
        variables: merged.variables,
        projectSourcePath: relPath,
        projectSourceRoot: active.projectKey,
        projectSourceHash: diskHash,
      });
      updatedCount += 1;
      continue;
    }

    const dedupeKey = httpDedupeKey(parsed);
    const matchedUnlinked = existingByDedupeKey.get(dedupeKey);
    if (matchedUnlinked) {
      // Backfill the link for a pre-existing unlinked request that matches this file.
      if (!matchedUnlinked.projectSourcePath && !isDegraded) {
        store.updateRequest(matchedUnlinked.id, {
          projectSourcePath: relPath,
          projectSourceRoot: active.projectKey,
          projectSourceHash: diskHash,
        });
      }
      continue;
    }
    existingByDedupeKey.set(dedupeKey, parsed);
    imported.push(parsed);
  }

  if (imported.length > 0) useWorkspaceToolStore.getState().createRequests(imported);
  return reportImportOutcome('http', {
    imported: imported.length,
    updated: updatedCount,
    readFailed: readFailedCount,
    invalid: invalidCount,
    degraded: degradedCount,
    conflicts: conflictCount,
  });
}

/** Export saved SQL queries to `.lingua/sql/*.sql` inside the open project (zero credentials). */
export async function exportSqlToProjectLingua(): Promise<ProjectLinguaSyncResult> {
  const active = getActiveProjectIdentity();
  if (!active || !window.lingua?.fs) {
    pushInfoNotice('projectLingua.noProject');
    return { ok: false, count: 0, reason: 'no-project' };
  }
  const store = useWorkspaceSqlStore.getState();
  const queries = store.queries;
  if (queries.length === 0) {
    pushInfoNotice('projectLingua.sql.empty');
    return { ok: false, count: 0, reason: 'empty' };
  }
  try {
    await window.lingua.fs.mkdir(active.rootId, asRelativePath(PROJECT_LINGUA_SQL_DIR));
    const usedSlugs = new Set<string>();
    for (const query of queries) {
      let targetPath: string;
      if (
        query.projectSourcePath &&
        matchesProjectRoot(query.projectSourceRoot, active.projectKey)
      ) {
        targetPath = query.projectSourcePath;
        const linkedSlug = targetPath
          .slice(`${PROJECT_LINGUA_SQL_DIR}/`.length)
          .replace(/\.sql$/i, '');
        usedSlugs.add(linkedSlug);
      } else {
        const slug = allocateProjectFileSlug(query.name, 'query', usedSlugs);
        targetPath = `${PROJECT_LINGUA_SQL_DIR}/${slug}.sql`;
      }
      await window.lingua.fs.write(
        active.rootId,
        asRelativePath(targetPath),
        serializeProjectSqlQuery(query)
      );
      store.updateQuery(query.id, {
        projectSourcePath: targetPath,
        projectSourceRoot: active.projectKey,
        projectSourceHash: projectSqlFingerprint(query),
      });
    }
    pushSuccessNotice('projectLingua.sql.exported', { values: { count: queries.length } });
    return { ok: true, count: queries.length };
  } catch {
    pushErrorNotice('projectLingua.syncFailed');
    return { ok: false, count: 0, reason: 'error' };
  }
}

/** True when `local` is `file` with some of its text replaced by `•••`, and nothing else changed. */
function isMaskedCopy(local: string, file: string): boolean {
  // A masked string lost its delimiters too: `$$abc$$` became `'•••'`.
  const [head = '', ...rest] = local.trim().split(/'?•••'?/);
  const text = file.trim();
  const tail = rest.pop();
  if (tail === undefined) return head === text;
  if (!text.startsWith(head)) return false;
  let at = head.length;
  for (const piece of rest) {
    const found = text.indexOf(piece, at);
    if (found === -1) return false;
    at = found + piece.length;
  }
  return text.length - tail.length >= at && text.endsWith(tail);
}

/** Import Git-tracked `.lingua/sql/*.sql` queries from the open project into the SQL workspace. */
export async function importSqlFromProjectLingua(): Promise<ProjectLinguaSyncResult> {
  const active = getActiveProjectIdentity();
  const fs = window.lingua?.fs;
  if (!active || !fs) {
    pushInfoNotice('projectLingua.noProject');
    return { ok: false, count: 0, reason: 'no-project' };
  }
  const sqlFiles = await listProjectLinguaFiles(fs, active.rootId, PROJECT_LINGUA_SQL_DIR, '.sql');
  if (sqlFiles === 'unreadable') return reportUnreadableFolder();
  if (!sqlFiles) {
    return reportImportOutcome('sql', {
      imported: 0,
      updated: 0,
      readFailed: 0,
      invalid: 0,
      degraded: 0,
      conflicts: 0,
    });
  }

  const store = useWorkspaceSqlStore.getState();
  const existingByPath = new Map(
    store.queries
      .filter(
        (query) =>
          typeof query.projectSourcePath === 'string' &&
          matchesProjectRoot(query.projectSourceRoot, active.projectKey)
      )
      .map((query) => [query.projectSourcePath!, query] as const)
  );
  const existingByDedupeKey = new Map<string, (typeof store.queries)[number]>(
    store.queries.map((q) => [`${q.name}:${q.query.trim()}`, q])
  );
  let count = 0;
  let updatedCount = 0;
  let readFailedCount = 0;
  let invalidCount = 0;
  let conflictCount = 0;

  for (const entry of sqlFiles) {
    const relPath = `${PROJECT_LINGUA_SQL_DIR}/${entry.name}`;
    let content: string;
    try {
      content = await fs.read(active.rootId, asRelativePath(relPath));
    } catch {
      readFailedCount += 1;
      continue;
    }
    const fallback = entry.name.replace(/\.sql$/i, '');
    const parsed = parseProjectSqlQuery(content, fallback);
    if (!parsed) {
      invalidCount += 1;
      continue;
    }

    const onDisk = {
      name: parsed.name,
      query: parsed.sql,
      ...(parsed.folder ? { folder: parsed.folder } : {}),
    };
    const diskHash = projectSqlFingerprint(onDisk);

    const linked = existingByPath.get(relPath);
    if (linked) {
      const localHash = projectSqlFingerprint(linked);
      const recorded = linked.projectSourceHash;
      const unedited = !recorded || matchesOlderProjectSqlFingerprint(linked, recorded);
      // The older hash cannot see an edit to code it masked, so only a query that differs by its masks is updated.
      const restoresCode = unedited && recorded !== diskHash && isMaskedCopy(linked.query, parsed.sql);
      // An unchanged file keeps its record, so a local edit that masking hides stays an edit.
      if (recorded && !restoresCode && matchesOlderProjectSqlFingerprint(onDisk, recorded)) {
        continue;
      }
      if (diskHash === localHash) {
        // Equal only once masked is not enough to record an edited query as current.
        if (recorded !== diskHash && (unedited || linked.query.trim() === parsed.sql.trim())) {
          store.updateQuery(linked.id, { projectSourceHash: diskHash });
        }
        continue;
      }
      if (!unedited) {
        conflictCount += 1;
        continue;
      }
      store.updateQuery(linked.id, {
        name: parsed.name,
        query: parsed.sql,
        folder: parsed.folder,
        projectSourcePath: relPath,
        projectSourceRoot: active.projectKey,
        projectSourceHash: diskHash,
      });
      updatedCount += 1;
      continue;
    }

    const dedupeKey = `${parsed.name}:${parsed.sql.trim()}`;
    const matchedUnlinked = existingByDedupeKey.get(dedupeKey);
    if (matchedUnlinked) {
      if (!matchedUnlinked.projectSourcePath) {
        store.updateQuery(matchedUnlinked.id, {
          projectSourcePath: relPath,
          projectSourceRoot: active.projectKey,
          projectSourceHash: diskHash,
        });
      }
      continue;
    }
    const blank = createBlankSqlQuery({ id: crypto.randomUUID(), name: parsed.name });
    const created = {
      ...blank,
      query: parsed.sql,
      ...(parsed.folder ? { folder: parsed.folder } : {}),
      projectSourcePath: relPath,
      projectSourceRoot: active.projectKey,
      projectSourceHash: diskHash,
    };
    existingByDedupeKey.set(dedupeKey, created);
    store.createQuery(created);
    count += 1;
  }

  return reportImportOutcome('sql', {
    imported: count,
    updated: updatedCount,
    readFailed: readFailedCount,
    invalid: invalidCount,
    degraded: 0,
    conflicts: conflictCount,
  });
}
