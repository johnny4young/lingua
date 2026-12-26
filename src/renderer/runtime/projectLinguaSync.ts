import { computeBytesHash, computeContentHash } from '../../shared/contentHash';
import { asRelativePath } from '../../shared/fs/brandedIds';
import { decodeUtf8Bytes } from '../../shared/utf8';
import {
  allocateProjectFileSlug,
  detectProjectSqlSecretLiterals,
  exportDropsHttpText,
  matchesOlderProjectSqlFingerprint,
  matchesProjectSqlFingerprint,
  mergeLocalSecretsIntoImportedHttpRequest,
  parseProjectHttpRequestWithDiagnostics,
  parseProjectSqlQuery,
  PROJECT_LINGUA_HTTP_DIR,
  PROJECT_LINGUA_SQL_DIR,
  projectHttpFingerprint,
  projectSqlFingerprint,
  redactUrlSecretsForShare,
  serializeProjectHttpRequest,
  serializeProjectSqlQuery,
} from '../../shared/projectLinguaSync';
import type { HttpRequestV1 } from '../../shared/httpWorkspaceSchema';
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

/** IPC drops `code`, so the errno survives only in the message. */
function isEnoentError(error: unknown): boolean {
  return /\bENOENT\b/.test(error instanceof Error ? error.message : String(error));
}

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
    return isEnoentError(error) ? null : 'unreadable';
  }
}

async function readProjectLinguaImportFile(
  fs: ProjectLinguaFs,
  rootId: ProjectRootId,
  relPath: string
): Promise<{ ok: true; content: string } | { ok: false; reason: 'read-failed' | 'non-utf8' }> {
  const relative = asRelativePath(relPath);
  try {
    if (typeof fs.readBytes === 'function') {
      const raw: unknown = await fs.readBytes(rootId, relative);
      if (ArrayBuffer.isView(raw) || raw instanceof ArrayBuffer) {
        const { text, lossyCount } = decodeUtf8Bytes(raw);
        if (lossyCount > 0) return { ok: false, reason: 'non-utf8' };
        return { ok: true, content: text };
      }
    }
    return { ok: true, content: await fs.read(rootId, relative) };
  } catch {
    return { ok: false, reason: 'read-failed' };
  }
}

function reportUnreadableFolder(): ProjectLinguaSyncResult {
  pushErrorNotice('projectLingua.syncFailed');
  return { ok: false, count: 0, reason: 'error' };
}

interface ProjectLink {
  readonly projectSourcePath?: string;
  readonly projectSourceRoot?: string;
  readonly projectSourceHash?: string;
  readonly projectSourceFileHash?: string;
}

/** `Doc` is what a project file holds: an HTTP request, or a named SQL text. */
interface ExportSurface<Doc extends { name: string }> {
  readonly dir: string;
  readonly extension: string;
  readonly fallbackSlug: string;
  readonly noticeKeys: {
    readonly empty: string;
    readonly exported: string;
    readonly conflict: string;
  };
  readonly getItems: () => ReadonlyArray<Doc & ProjectLink & { readonly id: string }>;
  readonly serialize: (doc: Doc) => string;
  /** `doc` is `null` when the file is invalid or only part of it could be read; `itemName` when it says none. */
  readonly parse: (
    content: string,
    fallbackName: string
  ) => { readonly doc: Doc | null; readonly itemName: string | null };
  readonly fingerprint: (doc: Doc) => string;
  readonly matchesFingerprint: (doc: Doc, hash: string) => boolean;
  readonly updateLink: (id: string, link: Required<ProjectLink>) => void;
}

/** Consent to replace the conflicting files of one project, only while they still read as reviewed. */
interface OverwriteConsent {
  readonly projectKey: string;
  readonly hashByName: ReadonlyMap<string, string | null>;
}

/** Git can check a file out with CRLF, which is not an edit. */
function withLfBreaks(content: string): string {
  return content.replace(/\r\n/g, '\n');
}

function projectFileHash(content: string): Promise<string> {
  return computeContentHash(withLfBreaks(content));
}

/** Starts a recorded hash that makes the export ask. */
const ASK_PREFIX = '0'.repeat(16);

/**
 * The hash an import records for a file. When an export would drop some of its text, or the copy
 * differs from it, that is a hash no file has, so the export asks first.
 */
async function importedFileHash(content: string, isHeld: boolean): Promise<string> {
  const hash = await projectFileHash(content);
  return isHeld ? hash : `${ASK_PREFIX}${hash.slice(ASK_PREFIX.length)}`;
}

/**
 * The hash to keep for a linked file with nothing new to take, or `null` when it changed in a way
 * the copy cannot hold. A file already recorded keeps its hash, and one that asks keeps asking
 * while the copy differs from it, whatever its layout.
 */
async function settleFileHash(
  recorded: string | undefined,
  content: string,
  isHeld: boolean,
  isSame: boolean
): Promise<string | null> {
  const held = await importedFileHash(content, true);
  const ask = await importedFileHash(content, false);
  if (isHeld) return recorded?.startsWith(ASK_PREFIX) && !isSame ? recorded : held;
  if (!recorded) return ask;
  return recorded === held || recorded === ask ? recorded : null;
}

function linkedFilename(link: ProjectLink, dir: string, extension: string): string | null {
  const path = link.projectSourcePath;
  if (!path?.startsWith(`${dir}/`)) return null;
  const name = path.slice(dir.length + 1);
  const isPlainFile = !/[/\\]/.test(name) && name.toLowerCase().endsWith(extension);
  return isPlainFile && name.length > extension.length ? name : null;
}

async function readProjectLinguaFiles<Doc extends { name: string }>(
  fs: ProjectLinguaFs,
  rootId: ProjectRootId,
  surface: ExportSurface<Doc>,
  entries: ReadonlyArray<{ name: string }>
) {
  const files = await Promise.all(
    entries.map(async ({ name }) => {
      try {
        // The write compares raw bytes, which decoded text cannot give back when it is not UTF-8.
        const bytes = await fs.readBytes(rootId, asRelativePath(`${surface.dir}/${name}`));
        const { text: content, lossyCount } = decodeUtf8Bytes(bytes);
        const hash = await computeBytesHash(bytes);
        const { doc, itemName } = surface.parse(content, name.slice(0, -surface.extension.length));
        if (lossyCount > 0) {
          return { name, text: null, hash, fileHash: null, doc: null, itemName, fingerprint: null };
        }
        const fileHash = await projectFileHash(content);
        const text = withLfBreaks(content);
        // Set only when the file reads as an export writes it, with nothing blanked or unknown.
        const fingerprint =
          doc && text === withLfBreaks(surface.serialize(doc)) ? surface.fingerprint(doc) : null;
        return { name, text, hash, fileHash, doc, itemName, fingerprint };
      } catch (error) {
        // Deleted since it was listed, so its name is free.
        return isEnoentError(error)
          ? null
          : {
              name,
              text: null,
              hash: null,
              fileHash: null,
              doc: null,
              itemName: null,
              fingerprint: null,
            };
      }
    })
  );
  return files.filter((file) => file !== null);
}

async function exportToProjectLingua<Doc extends { name: string }>(
  surface: ExportSurface<Doc>,
  consent?: OverwriteConsent
): Promise<ProjectLinguaSyncResult> {
  const active = getActiveProjectIdentity();
  const fs = window.lingua?.fs;
  if (!active || !fs) {
    pushInfoNotice('projectLingua.noProject');
    return { ok: false, count: 0, reason: 'no-project' };
  }
  if (consent && consent.projectKey !== active.projectKey) {
    pushInfoNotice('projectLingua.exportProjectChanged');
    return { ok: false, count: 0, reason: 'no-project' };
  }
  const { dir, extension, noticeKeys } = surface;
  const items = surface.getItems();
  if (items.length === 0) {
    pushInfoNotice(noticeKeys.empty);
    return { ok: false, count: 0, reason: 'empty' };
  }
  const listed = await listProjectLinguaFiles(fs, active.rootId, dir, extension);
  if (listed === 'unreadable') return reportUnreadableFolder();

  let exported = 0;
  const conflicts = new Map<string, string | null>();
  try {
    const files = await readProjectLinguaFiles(fs, active.rootId, surface, listed ?? []);
    type ProjectFile = (typeof files)[number];
    const fileNamed = (name: string) => files.find((file) => file.name === name);
    /** The linked name as spelled on disk, which can differ in case. */
    const linkedName = (item: ProjectLink) => {
      const name = linkedFilename(item, dir, extension);
      if (!name || fileNamed(name)) return name;
      return files.find((file) => file.name.toLowerCase() === name.toLowerCase())?.name ?? name;
    };
    /** Writing the item would lose nothing: row ids are all that can differ. */
    const holdsItem = (file: ProjectFile, local: { text: string; fingerprint: string }) =>
      file.text === local.text || file.fingerprint === local.fingerprint;
    /** Links from older versions have no file hash; their fingerprint cannot see blanked fields. */
    const isUnchanged = (file: ProjectFile, item: ProjectLink) => {
      if (item.projectSourceFileHash) return item.projectSourceFileHash === file.fileHash;
      return (
        file.doc !== null &&
        item.projectSourceHash !== undefined &&
        surface.matchesFingerprint(file.doc, item.projectSourceHash)
      );
    };

    // Links to this project keep their file, so claim those before naming anything else.
    const names = new Map<string, string>();
    const taken = new Set<string>();
    const stems = new Set(files.map((file) => file.name.slice(0, -extension.length).toLowerCase()));
    for (const item of items) {
      const name =
        matchesProjectRoot(item.projectSourceRoot, active.projectKey) && linkedName(item);
      if (!name) continue;
      // Two files whose names differ only by case can both exist; a new one must not join them.
      const claim = fileNamed(name) ? name : name.toLowerCase();
      if (taken.has(claim)) continue;
      taken.add(claim);
      stems.add(name.slice(0, -extension.length).toLowerCase());
      names.set(item.id, name);
    }

    if ((await fs.mkdir(active.rootId, asRelativePath(dir))) === false)
      throw new Error('mkdir failed');
    for (const item of items) {
      const content = surface.serialize(item);
      const local = { text: withLfBreaks(content), fingerprint: surface.fingerprint(item) };
      let name = names.get(item.id);
      if (name === undefined) {
        // A moved or re-cloned project already holds this item: relink it instead of adding a copy.
        const free = files.filter((file) => !taken.has(file.name));
        const previousName = linkedName(item);
        const previous = free.find((file) => file.name === previousName);
        // Another name inside means another item, maybe of another project. No name cannot rule it out.
        const isSameItem =
          previous !== undefined &&
          previous.hash !== null &&
          (previous.itemName ?? item.name.trim()) === item.name.trim();
        const known =
          previous && isUnchanged(previous, item)
            ? previous
            : (free.find((file) => holdsItem(file, local)) ?? (isSameItem ? previous : undefined));
        name =
          known?.name ??
          `${allocateProjectFileSlug(item.name, surface.fallbackSlug, stems)}${extension}`;
        taken.add(name);
      }
      const file = fileNamed(name);
      if (file) {
        if (file.hash === null) throw new Error('linked file is unreadable');
        const approved = consent?.hashByName.get(name) === file.hash;
        if (!approved && !holdsItem(file, local) && !isUnchanged(file, item)) {
          conflicts.set(name, file.hash);
          continue;
        }
      }
      const path = `${dir}/${name}`;
      // Checks the hash again at commit, so an edit that lands during the export is kept.
      const saved = await fs.writeDocument(
        active.rootId,
        asRelativePath(path),
        content,
        file?.hash ?? null
      );
      if (saved.status === 'conflict') {
        conflicts.set(name, saved.actualHash);
        continue;
      }
      surface.updateLink(item.id, {
        projectSourcePath: path,
        projectSourceRoot: active.projectKey,
        projectSourceHash: local.fingerprint,
        projectSourceFileHash: await projectFileHash(content),
      });
      exported += 1;
    }
  } catch {
    pushErrorNotice('projectLingua.syncFailed');
    return {
      ok: false,
      count: exported,
      ...(conflicts.size > 0 ? { conflictCount: conflicts.size } : {}),
      reason: 'error',
    };
  }

  if (conflicts.size === 0) {
    pushSuccessNotice(noticeKeys.exported, { values: { count: exported } });
    return { ok: true, count: exported };
  }
  pushWarningNotice(noticeKeys.conflict, {
    sticky: true,
    values: { count: exported, conflicts: conflicts.size },
    actions: [
      {
        labelKey: 'projectLingua.exportOverwrite',
        onClick: () => {
          void exportToProjectLingua(surface, {
            projectKey: active.projectKey,
            hashByName: conflicts,
          });
        },
      },
    ],
  });
  return { ok: true, count: exported, conflictCount: conflicts.size };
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
export function exportHttpToProjectLingua(): Promise<ProjectLinguaSyncResult> {
  return exportToProjectLingua<HttpRequestV1>({
    dir: PROJECT_LINGUA_HTTP_DIR,
    extension: '.json',
    fallbackSlug: 'request',
    noticeKeys: {
      empty: 'projectLingua.http.empty',
      exported: 'projectLingua.http.exported',
      conflict: 'projectLingua.http.exportConflict',
    },
    getItems: () => useWorkspaceToolStore.getState().requests,
    serialize: serializeProjectHttpRequest,
    parse: (content, fallbackName) => {
      const { request, dropped } = parseProjectHttpRequestWithDiagnostics(content, '', () =>
        crypto.randomUUID()
      );
      return {
        doc:
          request && dropped.length === 0
            ? { ...request, name: request.name || fallbackName }
            : null,
        itemName: request?.name || null,
      };
    },
    fingerprint: projectHttpFingerprint,
    matchesFingerprint: (request, hash) => projectHttpFingerprint(request) === hash,
    updateLink: (id, link) => useWorkspaceToolStore.getState().updateRequest(id, link),
  });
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
    const readResult = await readProjectLinguaImportFile(fs, active.rootId, relPath);
    if (!readResult.ok) {
      if (readResult.reason === 'non-utf8') invalidCount += 1;
      else readFailedCount += 1;
      continue;
    }
    const content = readResult.content;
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
    const isDegraded = diagnostic.dropped.length > 0;
    const isHeld = !isDegraded && !exportDropsHttpText(content, diagnostic.request);
    const parsed = {
      ...diagnostic.request,
      projectSourcePath: relPath,
      projectSourceRoot: active.projectKey,
      projectSourceHash: diskHash,
      projectSourceFileHash: await importedFileHash(content, isHeld),
    };
    if (isDegraded) {
      degradedCount += 1;
    }

    const linked = existingByPath.get(relPath);
    if (linked) {
      // Never overwrite a valid linked request with a degraded parse whose optional blocks were dropped.
      if (isDegraded) continue;
      const localHash = projectHttpFingerprint(linked);
      // Nothing to take: the file reads as the local copy does, or as it did at the last sync.
      if (diskHash === localHash || diskHash === linked.projectSourceHash) {
        const fileHash = await settleFileHash(
          linked.projectSourceFileHash,
          content,
          isHeld,
          diskHash === localHash
        );
        if (fileHash === null) {
          conflictCount += 1;
        } else if (
          fileHash !== linked.projectSourceFileHash ||
          diskHash !== linked.projectSourceHash
        ) {
          store.updateRequest(linked.id, {
            projectSourceHash: diskHash,
            projectSourceFileHash: fileHash,
          });
        }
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
        projectSourceFileHash: parsed.projectSourceFileHash,
      });
      updatedCount += 1;
      continue;
    }

    const dedupeKey = httpDedupeKey(parsed);
    const matchedUnlinked = existingByDedupeKey.get(dedupeKey);
    if (matchedUnlinked) {
      // Backfill the link for a pre-existing unlinked request that matches this file.
      if (!matchedUnlinked.projectSourcePath && !isDegraded) {
        const isSame = projectHttpFingerprint(matchedUnlinked) === diskHash;
        if (!isSame) conflictCount += 1;
        store.updateRequest(matchedUnlinked.id, {
          projectSourcePath: relPath,
          projectSourceRoot: active.projectKey,
          projectSourceHash: diskHash,
          projectSourceFileHash: await importedFileHash(content, isSame && isHeld),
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
export function exportSqlToProjectLingua(): Promise<ProjectLinguaSyncResult> {
  return exportToProjectLingua<{ name: string; query: string; folder?: string }>({
    dir: PROJECT_LINGUA_SQL_DIR,
    extension: '.sql',
    fallbackSlug: 'query',
    noticeKeys: {
      empty: 'projectLingua.sql.empty',
      exported: 'projectLingua.sql.exported',
      conflict: 'projectLingua.sql.exportConflict',
    },
    getItems: () =>
      useWorkspaceSqlStore.getState().queries.filter((query) => query.kind !== 'scratch'),
    serialize: serializeProjectSqlQuery,
    parse: (content, fallbackName) => {
      const parsed = parseProjectSqlQuery(content, '');
      return {
        doc: parsed && {
          name: parsed.name || fallbackName,
          query: parsed.sql,
          ...(parsed.folder ? { folder: parsed.folder } : {}),
        },
        itemName: parsed?.name || null,
      };
    },
    fingerprint: projectSqlFingerprint,
    // Not the older-hash match that import uses: it cannot see an edit after a credential name.
    matchesFingerprint: matchesProjectSqlFingerprint,
    updateLink: (id, link) => useWorkspaceSqlStore.getState().updateQuery(id, link),
  });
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
    const readResult = await readProjectLinguaImportFile(fs, active.rootId, relPath);
    if (!readResult.ok) {
      if (readResult.reason === 'non-utf8') invalidCount += 1;
      else readFailedCount += 1;
      continue;
    }
    const content = readResult.content;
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
    const isHeld = detectProjectSqlSecretLiterals(parsed.sql).length === 0;
    const importedHash = await importedFileHash(content, isHeld);
    const linked = existingByPath.get(relPath);
    if (linked) {
      const localHash = projectSqlFingerprint(linked);
      const recorded = linked.projectSourceHash;
      const unedited = !recorded || matchesOlderProjectSqlFingerprint(linked, recorded);
      // The older hash cannot see an edit to code it masked, so only a query that differs by its masks is updated.
      const restoresCode = unedited && recorded !== diskHash && isMaskedCopy(linked.query, parsed.sql);
      // An unchanged file keeps its record, so a local edit that masking hides stays an edit.
      if (recorded && !restoresCode && matchesOlderProjectSqlFingerprint(onDisk, recorded)) {
        // A match with the older hash alone cannot rule out an edit to the code it masked.
        const isCertain = isHeld && matchesProjectSqlFingerprint(onDisk, recorded);
        const fileHash = await settleFileHash(
          linked.projectSourceFileHash,
          content,
          isCertain,
          diskHash === localHash
        );
        if (fileHash === null) conflictCount += 1;
        else if (fileHash !== linked.projectSourceFileHash) {
          store.updateQuery(linked.id, { projectSourceFileHash: fileHash });
        }
        continue;
      }
      if (diskHash === localHash) {
        const fileHash = await settleFileHash(linked.projectSourceFileHash, content, isHeld, true);
        if (fileHash === null) {
          conflictCount += 1;
          continue;
        }
        // Equal only once masked is not enough to record an edited query as current.
        if (recorded !== diskHash && (unedited || linked.query.trim() === parsed.sql.trim())) {
          store.updateQuery(linked.id, {
            projectSourceHash: diskHash,
            projectSourceFileHash: fileHash,
          });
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
        projectSourceFileHash: importedHash,
      });
      updatedCount += 1;
      continue;
    }

    const dedupeKey = `${parsed.name}:${parsed.sql.trim()}`;
    const matchedUnlinked = existingByDedupeKey.get(dedupeKey);
    if (matchedUnlinked) {
      if (!matchedUnlinked.projectSourcePath) {
        const isSame = projectSqlFingerprint(matchedUnlinked) === diskHash;
        if (!isSame) conflictCount += 1;
        store.updateQuery(matchedUnlinked.id, {
          projectSourcePath: relPath,
          projectSourceRoot: active.projectKey,
          projectSourceHash: diskHash,
          projectSourceFileHash: await importedFileHash(content, isSame && isHeld),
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
      projectSourceFileHash: importedHash,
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
