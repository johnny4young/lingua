/**
 * SQL workspace persisted store.
 *
 * Owns the user's SQL queries (scratches and saved, by folder), their
 * response history, the open query tabs and the cross-query run History.
 * Isolated on its own localStorage key (`lingua-workspace-sql-state`)
 * per the convention so a Settings reset doesn't wipe saved
 * queries.
 *
 * Shape parity with `workspaceToolStore` covers the CRUD names, LRU=10,
 * active id and sanitize-on-rehydrate boundary that Utility Pipelines
 * iterate; keep that surface matched. Query tabs and History are SQL-only.
 * Run state lives with the SQL runner, since a run can outlive a tab switch.
 *
 * Privacy posture:
 *
 *   - Rows + columns are user content. They never leave the device
 *     unless the user explicitly exports a capsule (the capsule
 *     sanitiser handles the PII-defense pass at that boundary).
 *   - LRU cap of 10 responses per query bounds storage growth.
 *   - Sanitize-on-rehydrate drops invalid entries silently so a
 *     hand-edited localStorage key or a forward-version drift
 *     cannot brick the panel on boot.
 *   - The DuckDB database is in-memory by default; when the user opts
 *     into SQL table persistence, DuckDB stores the database in OPFS.
 *     Query text + metadata + result previews still persist through
 *     this store, independently of the database backing.
 */

import { create } from 'zustand';
import { persist, createJSONStorage } from 'zustand/middleware';
import { matchesProjectSqlFingerprint, projectSqlFingerprint } from '../../shared/projectLinguaSync';
import { redactSqlSecrets, redactSqlSecretsOnAnyEngine } from '../../shared/sqlStatements';
import { attachCrossTabSync } from './persistence/crossTabSync';
import { keepLatestTransient } from './persistence/keepLatestTransient';
import { findConnection } from './sqlConnectionsStore';
import { createMigrate } from './persistence/migrationRegistry';
import {
  SQL_WORKSPACE_STORAGE_KEY,
  registerSqlQueryTabCounter,
  registerSqlStoreClear,
} from './sqlQueryTabCount';
import {
  MAX_QUERY_BYTES,
  isRemoteSqlResponse,
  parseSqlQuery,
  parseSqlResponse,
  type SqlImportFormat,
  type SqlQueryV1,
  type SqlResponseV1,
  type SqlStorageMode,
} from '../../shared/sqlWorkspace';
import {
  MAX_SQL_HISTORY_ENTRIES,
  parseSqlHistoryEntry,
  type SqlHistoryEntryV1,
} from '../../shared/sqlHistory';

/**
 * Per-query response history LRU. 10 entries keep recent runs
 * available while bounding localStorage growth. Bodies are stored
 * ONLY on the latest entry; older entries keep metadata + `rows = []`
 * so the user still sees status / duration / timestamp history
 * without paying the size cost. Mirrors the HTTP workspace LRU
 * pattern exactly.
 */
const RESPONSE_LRU_CAP = 10;

export interface SqlCopiedTableRecipe {
  readonly connectionId: string;
  readonly sql: string;
}

interface WorkspaceSqlState {
  /** Persisted list of SQL queries, newest-first. */
  readonly queries: ReadonlyArray<SqlQueryV1>;
  /** Per-query response history (LRU; newest-first within each list). */
  readonly responsesByQueryId: Readonly<
    Record<string, ReadonlyArray<SqlResponseV1>>
  >;
  /** Currently-active query id; null when none. */
  readonly activeQueryId: string | null;
  /**
   * The RESOLVED storage backing of the live
   * DuckDB engine (`'opfs'` persistent / `'memory'` ephemeral). Held in
   * the store (not local panel state) so the SQL panel chip stays live
   * when Settings "Reconnect now" re-resolves the engine from another
   * component. NOT persisted — re-resolved on each engine instantiate.
   */
  readonly storageMode: SqlStorageMode;
  /**
   * The storage backing REQUESTED when the
   * live DuckDB engine resolved. Kept separate from Settings because a
   * just-toggled preference is pending until reload/reconnect; without
   * this split the chip would mislabel "pending reconnect" as
   * "storage unavailable".
   */
  readonly storageRequestedMode: SqlStorageMode;
  /** The Explorer is folded to its narrow rail (Cmd/Ctrl+B on the SQL tab). */
  readonly explorerFolded: boolean;
  /** File format each imported table came from, keyed by its Explorer name. */
  readonly tableSources: Readonly<Record<string, SqlImportFormat>>;
  /** Remote connection and read SQL behind each Copy to Local table, keyed by its Explorer name. */
  readonly copiedTables: Readonly<Record<string, SqlCopiedTableRecipe>>;
  /** Queries open as tabs in the SQL tab, in tab order. */
  readonly openQueryIds: ReadonlyArray<string>;
  /** Runs across every query, newest first, capped at `MAX_SQL_HISTORY_ENTRIES`. */
  readonly history: ReadonlyArray<SqlHistoryEntryV1>;

  // -------- mutations ------------------------------------------------------

  /** Append a new query to the top of the list. */
  createQuery: (query: SqlQueryV1) => void;
  /**
   * Clone an existing query under a brand-new id, insert the clone at
   * the top of the list, and make it active. The clone copies the
   * source name (with a duplicate suffix) + query text + timeout but
   * carries fresh `createdAt`/`updatedAt` stamps and NO response
   * history (a clone starts unrun). No-ops on an unknown source id.
   * The caller supplies both the fresh id and the cloned name so the
   * store stays free of i18n / `crypto` concerns.
   */
  duplicateQuery: (sourceId: string, options: { id: string; name: string }) => void;
  /** Patch fields on an existing query; updates `updatedAt`. */
  updateQuery: (id: string, patch: Partial<SqlQueryV1>) => void;
  /** Drop the query + its entire response history. */
  deleteQuery: (id: string) => void;
  /** Set the active query (UI-driven). */
  setActiveQuery: (id: string | null) => void;
  /** Open a query as a tab (or focus its tab). The caller checks the Free tab budget. */
  openQueryTab: (id: string) => void;
  /** Close a query tab; a scratch is discarded with it, a saved query stays in Saved queries. */
  closeQueryTab: (id: string) => void;
  /** Name a query and file it: a scratch becomes a saved query. */
  saveQuery: (id: string, options: { name: string; folder?: string }) => void;
  /** Save a copy as a new saved query that takes the source's tab. */
  saveQueryAs: (sourceId: string, options: { id: string; name: string; folder?: string }) => void;
  recordHistory: (entry: SqlHistoryEntryV1) => void;
  /** Clears every run, or only those of one connection (`null` for Local). */
  clearSqlHistory: (connectionId?: string | null) => void;
  /** Record a response under a query; applies the LRU cap. */
  recordResponse: (queryId: string, response: SqlResponseV1) => void;
  /** Clear the history for a single query. */
  clearHistory: (queryId: string) => void;
  /** Record resolved + requested storage backing. */
  setStorageMode: (
    mode: SqlStorageMode,
    requestedMode?: SqlStorageMode
  ) => void;
  toggleExplorerFolded: () => void;
  /** Remember the file a table was imported from. */
  setTableSource: (tableName: string, format: SqlImportFormat) => void;
  /** Remember the remote read query a Copy to Local table came from. */
  setCopiedTable: (tableName: string, recipe: SqlCopiedTableRecipe) => void;
  /** Forget only the stored Copy to Local recipe for one table (e.g. after appending local file rows). */
  clearCopiedTable: (tableName: string) => void;
  /** Clear stored import/copy metadata for one table (case-insensitive). */
  clearTableMetadata: (tableName: string) => void;
  /** Move stored import/copy metadata when a Local table is renamed. */
  renameTableMetadata: (fromName: string, toName: string) => void;
  /** Forget sources of tables that no longer exist (dropped in SQL, say). */
  pruneTableSources: (liveTableNames: ReadonlyArray<string>) => void;

  // -------- selectors (cheap derived data) ---------------------------------

  /** Find a query by id; returns undefined when missing. */
  getQuery: (id: string) => SqlQueryV1 | undefined;
  /** Returns the most-recent response for a query, or undefined. */
  getLatestResponse: (id: string) => SqlResponseV1 | undefined;
}

/**
 * Default state factory. Extracted so tests can call it via
 * `useWorkspaceSqlStore.setState(createInitialState())` to reset
 * between cases without needing the `persist` middleware to reset.
 */
function createInitialState(): Pick<
  WorkspaceSqlState,
  | 'queries'
  | 'responsesByQueryId'
  | 'activeQueryId'
  | 'storageMode'
  | 'storageRequestedMode'
  | 'explorerFolded'
  | 'tableSources'
  | 'copiedTables'
  | 'openQueryIds'
  | 'history'
> {
  return {
    queries: [],
    responsesByQueryId: {},
    activeQueryId: null,
    storageMode: 'memory',
    storageRequestedMode: 'memory',
    explorerFolded: false,
    tableSources: {},
    copiedTables: {},
    openQueryIds: [],
    history: [],
  };
}

/** The tab to focus when `closingId` closes: its right neighbour, else its left one. */
function neighbourTab(openIds: ReadonlyArray<string>, closingId: string): string | null {
  const index = openIds.indexOf(closingId);
  const rest = openIds.filter((id) => id !== closingId);
  if (rest.length === 0) return null;
  return rest[Math.min(Math.max(index, 0), rest.length - 1)] ?? null;
}

// Declared before the store: persist rehydrates synchronously when it is created.
const IMPORT_FORMATS: ReadonlySet<string> = new Set(['csv', 'json', 'parquet']);

const UNSAFE_OBJECT_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);
const isSafeTableKey = (name: string): boolean => name.length > 0 && !UNSAFE_OBJECT_KEYS.has(name);

function setOwnKey<T>(target: Record<string, T>, key: string, value: T): void {
  if (!isSafeTableKey(key)) return;
  Object.defineProperty(target, key, {
    value,
    writable: true,
    enumerable: true,
    configurable: true,
  });
}

function sanitizeTableSources(value: unknown): Record<string, SqlImportFormat> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const out: Record<string, SqlImportFormat> = {};
  for (const [name, format] of Object.entries(value as Record<string, unknown>)) {
    if (isSafeTableKey(name) && typeof format === 'string' && IMPORT_FORMATS.has(format)) {
      setOwnKey(out, name, format as SqlImportFormat);
    }
  }
  return out;
}

function sanitizeCopiedTables(value: unknown): Record<string, SqlCopiedTableRecipe> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const out: Record<string, SqlCopiedTableRecipe> = {};
  for (const [name, raw] of Object.entries(value as Record<string, unknown>)) {
    if (!isSafeTableKey(name) || !raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const entry = raw as Record<string, unknown>;
    if (
      typeof entry.connectionId === 'string' &&
      entry.connectionId.length > 0 &&
      entry.connectionId.length <= 128 &&
      typeof entry.sql === 'string' &&
      entry.sql.trim().length > 0 &&
      entry.sql.length <= MAX_QUERY_BYTES
    ) {
      setOwnKey(out, name, { connectionId: entry.connectionId, sql: entry.sql });
    }
  }
  return out;
}

function withoutTableKey<T>(record: Readonly<Record<string, T>>, targetName: string): Record<string, T> {
  const lower = targetName.toLowerCase();
  const out: Record<string, T> = {};
  for (const [key, val] of Object.entries(record)) {
    if (isSafeTableKey(key) && key.toLowerCase() !== lower) setOwnKey(out, key, val);
  }
  return out;
}

function findByTableKey<T>(record: Readonly<Record<string, T>>, targetName: string): T | undefined {
  const lower = targetName.toLowerCase();
  for (const [key, val] of Object.entries(record)) {
    if (key.toLowerCase() === lower) return val;
  }
  return undefined;
}

/** Monaco draws a lone `\r` as a line break, so stored text breaks there too, and runs as shown. */
function asShown(query: SqlQueryV1): SqlQueryV1 {
  const text = query.query.replace(/\r(?!\n)/g, '\n');
  const shown = text === query.query ? query : { ...query, query: text };
  const recorded = query.projectSourceHash;
  if (!recorded || !matchesProjectSqlFingerprint(query, recorded)) return shown;
  // Record a matching query as it reads now: saving it masked, or new breaks, is not an edit.
  const hash = projectSqlFingerprint(shown);
  return hash === recorded ? shown : { ...shown, projectSourceHash: hash };
}

const maskedQueries = new WeakMap<SqlQueryV1, SqlQueryV1>();

function maskForConnection(sql: string, connectionId: string): string {
  const engine = findConnection(connectionId)?.engine;
  return engine ? redactSqlSecrets(sql, engine) : redactSqlSecretsOnAnyEngine(sql);
}

/** A query on a connection reaches disk without its secret literals; the editor keeps them for the session. */
function persistedQuery(query: SqlQueryV1): SqlQueryV1 {
  if (!query.connectionId) return query;
  const cached = maskedQueries.get(query);
  if (cached) return cached;
  const masked = { ...query, query: maskForConnection(query.query, query.connectionId) };
  // The catalog may arrive later and name the engine, so only a known engine's mask is final.
  if (findConnection(query.connectionId)) maskedQueries.set(query, masked);
  return masked;
}

function isTransientSqlResponse(response: SqlResponseV1): boolean {
  if (response.outcomeUnknown) return false;
  return (
    response.status === 'timeout' ||
    response.status === 'engine-load-failed' ||
    response.status === 'cancelled'
  );
}

export const useWorkspaceSqlStore = create<WorkspaceSqlState>()(
  persist(
    (set, get) => ({
      ...createInitialState(),

      createQuery: (query) =>
        set((state) => ({
          queries: [asShown(query), ...state.queries],
          activeQueryId: query.id,
          openQueryIds: [...state.openQueryIds.filter((id) => id !== query.id), query.id],
        })),

      duplicateQuery: (sourceId, options) =>
        set((state) => {
          const source = state.queries.find((q) => q.id === sourceId);
          if (!source) return state;
          const now = new Date().toISOString();
          const clone: SqlQueryV1 = {
            version: 1,
            id: options.id,
            name: options.name,
            query: source.query,
            ...(source.timeoutMs !== undefined
              ? { timeoutMs: source.timeoutMs }
              : {}),
            ...(source.connectionId ? { connectionId: source.connectionId } : {}),
            createdAt: now,
            updatedAt: now,
          };
          // A clone starts unrun: it inherits no response history.
          return {
            queries: [clone, ...state.queries],
            activeQueryId: clone.id,
            openQueryIds: [...state.openQueryIds, clone.id],
          };
        }),

      updateQuery: (id, patch) =>
        set((state) => {
          const idx = state.queries.findIndex((q) => q.id === id);
          if (idx === -1) return state;
          const existing = state.queries[idx];
          if (!existing) return state;
          const updated: SqlQueryV1 = asShown({
            ...existing,
            ...patch,
            // Always preserve the version + id pin.
            version: 1,
            id: existing.id,
            updatedAt: new Date().toISOString(),
          });
          // Local text is stored as typed, so a connection's secrets do not come along.
          if (existing.connectionId && !updated.connectionId) {
            updated.query = maskForConnection(updated.query, existing.connectionId);
          }
          const next = state.queries.slice();
          next[idx] = updated;
          return { queries: next };
        }),

      deleteQuery: (id) =>
        set((state) => {
          if (!state.queries.some((q) => q.id === id)) return state;
          const queries = state.queries.filter((q) => q.id !== id);
          const responsesByQueryId = { ...state.responsesByQueryId };
          delete responsesByQueryId[id];
          const activeQueryId =
            state.activeQueryId === id
              ? neighbourTab(state.openQueryIds, id)
              : state.activeQueryId;
          return {
            queries,
            responsesByQueryId,
            activeQueryId,
            openQueryIds: state.openQueryIds.filter((openId) => openId !== id),
          };
        }),

      setActiveQuery: (id) =>
        set((state) => (state.activeQueryId === id ? state : { activeQueryId: id })),

      openQueryTab: (id) =>
        set((state) => {
          if (!state.queries.some((q) => q.id === id)) return state;
          return {
            activeQueryId: id,
            openQueryIds: state.openQueryIds.includes(id)
              ? state.openQueryIds
              : [...state.openQueryIds, id],
          };
        }),

      closeQueryTab: (id) => {
        const query = get().queries.find((q) => q.id === id);
        if (query?.kind === 'scratch') {
          get().deleteQuery(id);
          return;
        }
        set((state) => ({
          openQueryIds: state.openQueryIds.filter((openId) => openId !== id),
          activeQueryId:
            state.activeQueryId === id ? neighbourTab(state.openQueryIds, id) : state.activeQueryId,
        }));
      },

      saveQuery: (id, { name, folder }) =>
        set((state) => ({
          queries: state.queries.map((q) => {
            if (q.id !== id) return q;
            const rest: SqlQueryV1 = { ...q };
            delete rest.kind;
            delete rest.folder;
            const trimmedFolder = folder?.trim();
            return {
              ...rest,
              name: name.trim(),
              ...(trimmedFolder ? { folder: trimmedFolder } : {}),
              updatedAt: new Date().toISOString(),
            };
          }),
        })),

      saveQueryAs: (sourceId, { id, name, folder }) =>
        set((state) => {
          const source = state.queries.find((q) => q.id === sourceId);
          if (!source) return state;
          const now = new Date().toISOString();
          const trimmedFolder = folder?.trim();
          const copy: SqlQueryV1 = {
            version: 1,
            id,
            name: name.trim(),
            query: source.query,
            ...(source.timeoutMs !== undefined ? { timeoutMs: source.timeoutMs } : {}),
            ...(trimmedFolder ? { folder: trimmedFolder } : {}),
            ...(source.connectionId ? { connectionId: source.connectionId } : {}),
            createdAt: now,
            updatedAt: now,
          };
          const slot = state.openQueryIds.indexOf(sourceId);
          const openQueryIds =
            slot === -1
              ? [...state.openQueryIds, id]
              : state.openQueryIds.map((openId) => (openId === sourceId ? id : openId));
          return { queries: [copy, ...state.queries], activeQueryId: id, openQueryIds };
        }),

      recordHistory: (entry) =>
        set((state) => ({
          history: [entry, ...state.history].slice(0, MAX_SQL_HISTORY_ENTRIES),
        })),

      clearSqlHistory: (connectionId) =>
        set((state) => {
          if (state.history.length === 0) return state;
          if (connectionId === undefined) return { history: [] };
          return { history: state.history.filter((entry) => (entry.connectionId ?? null) !== connectionId) };
        }),

      recordResponse: (queryId, response) =>
        set((state) => {
          if (!state.queries.some((query) => query.id === queryId)) {
            return state;
          }
          const existing = state.responsesByQueryId[queryId] ?? [];
          // Strip the row preview from previously-latest entries so
          // only the newest entry retains rows. Older entries keep
          // metadata for the user-facing history view.
          const trimmedPrevious: SqlResponseV1[] = existing.map((entry) => ({
            ...entry,
            rows: [],
          }));
          const next: SqlResponseV1[] = [response, ...trimmedPrevious].slice(
            0,
            RESPONSE_LRU_CAP
          );
          return {
            responsesByQueryId: {
              ...state.responsesByQueryId,
              [queryId]: next,
            },
          };
        }),

      clearHistory: (queryId) =>
        set((state) => {
          if (!state.responsesByQueryId[queryId]) return state;
          const responsesByQueryId = { ...state.responsesByQueryId };
          delete responsesByQueryId[queryId];
          return { responsesByQueryId };
        }),

      setStorageMode: (mode, requestedMode) =>
        set((state) => {
          const nextRequestedMode = requestedMode ?? state.storageRequestedMode;
          if (
            state.storageMode === mode &&
            state.storageRequestedMode === nextRequestedMode
          ) {
            return state;
          }
          return { storageMode: mode, storageRequestedMode: nextRequestedMode };
        }),

      toggleExplorerFolded: () =>
        set((state) => ({ explorerFolded: !state.explorerFolded })),
      setTableSource: (tableName, format) =>
        set((state) => {
          if (!isSafeTableKey(tableName)) return state;
          const tableSources = withoutTableKey(state.tableSources, tableName);
          setOwnKey(tableSources, tableName, format);
          return {
            tableSources,
            copiedTables: withoutTableKey(state.copiedTables, tableName),
          };
        }),
      setCopiedTable: (tableName, recipe) =>
        set((state) => {
          if (!isSafeTableKey(tableName)) return state;
          const copiedTables = withoutTableKey(state.copiedTables, tableName);
          setOwnKey(copiedTables, tableName, recipe);
          return {
            copiedTables,
            tableSources: withoutTableKey(state.tableSources, tableName),
          };
        }),
      clearCopiedTable: (tableName) =>
        set((state) => ({
          copiedTables: withoutTableKey(state.copiedTables, tableName),
        })),
      clearTableMetadata: (tableName) =>
        set((state) => ({
          tableSources: withoutTableKey(state.tableSources, tableName),
          copiedTables: withoutTableKey(state.copiedTables, tableName),
        })),
      renameTableMetadata: (fromName, toName) =>
        set((state) => {
          if (!isSafeTableKey(toName)) return state;
          const source = findByTableKey(state.tableSources, fromName);
          const copied = findByTableKey(state.copiedTables, fromName);
          const nextSources = withoutTableKey(withoutTableKey(state.tableSources, fromName), toName);
          const nextCopied = withoutTableKey(withoutTableKey(state.copiedTables, fromName), toName);
          if (source !== undefined) setOwnKey(nextSources, toName, source);
          if (copied !== undefined) setOwnKey(nextCopied, toName, copied);
          return { tableSources: nextSources, copiedTables: nextCopied };
        }),
      pruneTableSources: (liveTableNames) =>
        set((state) => {
          const canonicalByLower = new Map(
            liveTableNames.filter(isSafeTableKey).map((name) => [name.toLowerCase(), name])
          );
          const nextSources: Record<string, SqlImportFormat> = {};
          let sourcesChanged = false;
          for (const [name, format] of Object.entries(state.tableSources)) {
            const canonical = canonicalByLower.get(name.toLowerCase());
            if (canonical === undefined) {
              sourcesChanged = true;
            } else {
              if (canonical !== name) sourcesChanged = true;
              setOwnKey(nextSources, canonical, format);
            }
          }
          const nextCopied: Record<string, SqlCopiedTableRecipe> = {};
          let copiedChanged = false;
          for (const [name, recipe] of Object.entries(state.copiedTables)) {
            const canonical = canonicalByLower.get(name.toLowerCase());
            if (canonical === undefined) {
              copiedChanged = true;
            } else {
              if (canonical !== name) copiedChanged = true;
              setOwnKey(nextCopied, canonical, recipe);
            }
          }
          if (!sourcesChanged && !copiedChanged) return state;
          return {
            ...(sourcesChanged ? { tableSources: nextSources } : {}),
            ...(copiedChanged ? { copiedTables: nextCopied } : {}),
          };
        }),

      getQuery: (id) => get().queries.find((q) => q.id === id),
      getLatestResponse: (id) => get().responsesByQueryId[id]?.[0],
    }),
    {
      name: SQL_WORKSPACE_STORAGE_KEY,
      version: 1,
      migrate: createMigrate('lingua-workspace-sql-state'),
      storage: createJSONStorage(() => localStorage),
      partialize: (state) => {
        // Transient outcomes (`timeout` / `engine-load-failed` / `cancelled`)
        // live in the session for immediate feedback but persisting
        // them across reloads creates ghost rows the user has no way
        // to clear. Filter the persisted slice so only successful +
        // SQL-error responses (where DuckDB actually had a say) survive
        // a reload. Mirrors the HTTP workspace partialize.
        const persistedResponses: Record<
          string,
          ReadonlyArray<SqlResponseV1>
        > = {};
        for (const [qid, list] of Object.entries(state.responsesByQueryId)) {
          // A connection's rows and driver errors stay in the session too.
          const surviving = list.filter((entry) => !isTransientSqlResponse(entry) && !isRemoteSqlResponse(entry));
          if (surviving.length > 0) persistedResponses[qid] = surviving;
        }
        const persistedCopiedTables: Record<string, SqlCopiedTableRecipe> = {};
        for (const [name, recipe] of Object.entries(state.copiedTables)) {
          if (!isSafeTableKey(name)) continue;
          setOwnKey(persistedCopiedTables, name, {
            connectionId: recipe.connectionId,
            sql: maskForConnection(recipe.sql, recipe.connectionId),
          });
        }
        return {
          queries: state.queries.map(persistedQuery),
          responsesByQueryId: persistedResponses,
          activeQueryId: state.activeQueryId,
          explorerFolded: state.explorerFolded,
          tableSources: state.tableSources,
          copiedTables: persistedCopiedTables,
          openQueryIds: state.openQueryIds,
          history: state.history,
        };
      },
      // Sanitize on rehydrate — drop any invalid entry silently so a
      // hand-edited localStorage cannot brick the panel.
      merge: (persisted, current) => {
        const merged = { ...current };
        if (
          persisted &&
          typeof persisted === 'object' &&
          !Array.isArray(persisted)
        ) {
          const p = persisted as Record<string, unknown>;
          if (Array.isArray(p.queries)) {
            const safeQueries: SqlQueryV1[] = [];
            for (const raw of p.queries) {
              const parsed = parseSqlQuery(raw);
              if (parsed !== null) safeQueries.push(asShown(parsed));
            }
            merged.queries = safeQueries;
          }
          if (
            p.responsesByQueryId &&
            typeof p.responsesByQueryId === 'object' &&
            !Array.isArray(p.responsesByQueryId)
          ) {
            const safeByQuery: Record<string, SqlResponseV1[]> = {};
            for (const [qid, list] of Object.entries(
              p.responsesByQueryId as Record<string, unknown>
            )) {
              if (!merged.queries.some((query) => query.id === qid)) {
                continue;
              }
              if (!Array.isArray(list)) continue;
              const safeList: SqlResponseV1[] = [];
              for (const raw of list) {
                const parsed = parseSqlResponse(raw);
                if (parsed !== null && !isRemoteSqlResponse(parsed)) safeList.push(parsed);
              }
              if (safeList.length > 0) safeByQuery[qid] = safeList;
            }
            merged.responsesByQueryId = safeByQuery;
          }
          // Active id is only valid when it points at a surviving query.
          if (typeof p.activeQueryId === 'string') {
            const exists = merged.queries.some(
              (q) => q.id === p.activeQueryId
            );
            merged.activeQueryId = exists ? p.activeQueryId : null;
          } else {
            merged.activeQueryId = null;
          }
          merged.explorerFolded = p.explorerFolded === true;
          merged.tableSources = sanitizeTableSources(p.tableSources);
          merged.copiedTables = sanitizeCopiedTables(p.copiedTables);
          const liveIds = new Set(merged.queries.map((q) => q.id));
          // Stores from before query tabs open only the query that was active.
          merged.openQueryIds = Array.isArray(p.openQueryIds)
            ? [...new Set(p.openQueryIds.filter((id): id is string => typeof id === 'string' && liveIds.has(id)))]
            : merged.activeQueryId !== null
              ? [merged.activeQueryId]
              : [];
          if (merged.activeQueryId !== null && !merged.openQueryIds.includes(merged.activeQueryId)) {
            merged.activeQueryId = merged.openQueryIds[0] ?? null;
          }
          merged.history = Array.isArray(p.history)
            ? p.history
                .map(parseSqlHistoryEntry)
                .filter((entry): entry is SqlHistoryEntryV1 => entry !== null)
                .slice(0, MAX_SQL_HISTORY_ENTRIES)
            : [];
        }
        return merged;
      },
    }
  )
);

attachCrossTabSync(useWorkspaceSqlStore, {
  // The storage backing describes this tab's engine, not stored data.
  defaults: () => {
    const { storageMode, storageRequestedMode, ...stored } = createInitialState();
    void storageMode;
    void storageRequestedMode;
    return stored;
  },
  keepLocal: (next, live) => {
    const exists = (id: string) => next.queries.some((query) => query.id === id);
    const openQueryIds = live.openQueryIds.filter(exists);
    return {
      // Another tab's write holds this tab's text with its secrets masked.
      queries: next.queries.map((query) => {
        const own = live.queries.find((entry) => entry.id === query.id);
        return own?.connectionId && persistedQuery(own).query === query.query ? { ...query, query: own.query } : query;
      }),
      copiedTables: Object.fromEntries(
        Object.entries(next.copiedTables).map(([name, recipe]) => {
          const own = findByTableKey(live.copiedTables, name);
          return [
            name,
            own &&
            own.connectionId === recipe.connectionId &&
            maskForConnection(own.sql, own.connectionId) === recipe.sql
              ? own
              : recipe,
          ];
        })
      ),
      openQueryIds,
      activeQueryId:
        live.activeQueryId !== null && openQueryIds.includes(live.activeQueryId)
          ? live.activeQueryId
          : (openQueryIds[0] ?? null),
      explorerFolded: live.explorerFolded,
      responsesByQueryId: keepLatestTransient(
        live.responsesByQueryId,
        next.responsesByQueryId,
        exists,
        (response) => isTransientSqlResponse(response) || isRemoteSqlResponse(response)
      ),
    };
  },
});

registerSqlQueryTabCounter(() => useWorkspaceSqlStore.getState().openQueryIds.length);
registerSqlStoreClear(() => useWorkspaceSqlStore.setState(createInitialState()));

/**
 * Test seam — reset the store to its initial state. Persisted to
 * localStorage too so a vitest case can call this in `beforeEach`
 * without ripple effects between cases.
 */
export function resetWorkspaceSqlStoreForTests(): void {
  useWorkspaceSqlStore.setState(createInitialState());
}
