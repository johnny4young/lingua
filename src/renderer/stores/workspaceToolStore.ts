/**
 * HTTP workspace persisted store.
 *
 * Owns the list of user-created HTTP requests + their response
 * history. Isolated on its own localStorage key (`lingua-workspace-tool-state`)
 * per the convention so a Settings reset doesn't wipe the
 * user's saved requests, and a workspace reset doesn't touch
 * `lingua-settings`.
 *
 * The DuckDB-WASM SQL scratchpad will extend this store with a
 * parallel `queries` collection that shares the same shape — hence
 * the name `workspaceToolStore`, not `httpStore`.
 *
 * Privacy posture:
 *
 *   - Responses are stored AFTER `httpClient.ts` redacts sensitive
 *     headers. The persisted JSON never carries `Authorization` /
 *     `Cookie` values.
 *   - LRU cap of 10 responses per request limits storage growth and
 *     keeps the user's history meaningful (most recent runs).
 *   - Sanitize-on-rehydrate drops invalid entries silently so a
 *     hand-edited localStorage key or a forward-version drift cannot
 *     brick the panel on boot.
 */

import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import { createSafeJSONStorage } from './persistence/safeLocalStorage';
import { attachCrossTabSync } from './persistence/crossTabSync';
import { keepLatestTransient } from './persistence/keepLatestTransient';
import { createMigrate } from './persistence/migrationRegistry';
import {
  parseHttpRequest,
  parseHttpResponse,
} from '../../shared/httpWorkspacePersistence';
import type {
  HttpRequestV1,
  HttpResponseV1,
} from '../../shared/httpWorkspaceSchema';
import {
  parseHttpEnvironment,
  toExportableEnvironment,
  HTTP_COLLECTION_SCOPE_ID,
  parseEnvVariables,
  type HttpEnvironmentV1,
  type HttpEnvVariableV1,
} from '../../shared/httpEnvironment';
import {
  HTTP_PIPELINE_MAX_COUNT,
  HTTP_PIPELINE_MAX_STEPS,
  parseHttpPipeline,
  type HttpPipelineV1,
} from '../../shared/httpPipeline';
import { httpEnvSecretId, HTTP_ENV_SECRET_PREFIX } from '../../shared/secretVault';
import { maskPersistedHttpData } from '../../shared/httpPersistedSecrets';
import {
  getSecretVault,
  writeSecret,
  writeSecretVerified,
} from '../services/secretVault';

/**
 * Per-request response history LRU. 10 entries keep recent runs
 * available while bounding localStorage growth (4 MiB body × 10 ×
 * N requests would otherwise be unbounded). Bodies are stored ONLY
 * on the latest entry; older entries keep metadata + `body = ''`
 * + `bodyTruncated = true` so the user still sees the status / size
 * / timestamp history without paying the size cost. The `tooLarge`
 * flag keeps its original meaning: the server response hit the body
 * cap. It is not reused to mean "body omitted from old history".
 */
const RESPONSE_LRU_CAP = 10;

interface WorkspaceToolState {
  /** Persisted list of HTTP requests, newest-first. */
  readonly requests: ReadonlyArray<HttpRequestV1>;
  /** Per-request response history (LRU; newest-first within each list). */
  readonly responsesByRequestId: Readonly<
    Record<string, ReadonlyArray<HttpResponseV1>>
  >;
  /** Currently-active request id; null when none. */
  readonly activeRequestId: string | null;
  /**
   * The id of the request whose execution is currently in flight, or
   * null when none. Tracked per-request (not a single global boolean)
   * so switching to a different request no longer has to reset the flag
   * — the previous design's reset-on-switch let a stale settle clobber
   * a newer send's state (concurrent duplicate sends). The Send button
   * for a request is disabled only while THAT request is the one in
   * flight. NOT persisted — a crash mid-execution should leave the next
   * session with a clean "no run in flight" state.
   */
  readonly executingRequestId: string | null;

  /**
   * Persisted HTTP environments. Each is a named bag
   * of `{{key}}` → value bindings (some flagged secret) the user can
   * swap before sending. On desktop secret VALUES live in the encrypted
   * secret vault and persist here blanked; on web they persist in plain
   * like an explicit `Authorization` header row (see `httpWorkspaceSchema.ts`).
   */
  readonly environments: ReadonlyArray<HttpEnvironmentV1>;
  /**
   * The active environment's id, or null for "No
   * environment". Validated against the surviving environment list on
   * rehydrate (a stale id repoints to null).
   */
  readonly activeEnvironmentId: string | null;
  /**
   * Variables of the collection (the whole HTTP workspace), under every
   * environment. Secret values follow the environments' vault rules.
   */
  readonly collectionVariables: ReadonlyArray<HttpEnvVariableV1>;
  /** Persisted named, sequential HTTP-only pipelines. */
  readonly httpPipelines: ReadonlyArray<HttpPipelineV1>;
  readonly activeHttpPipelineId: string | null;

  // -------- mutations ------------------------------------------------------

  /** Append a new request to the top of the list. */
  createRequest: (request: HttpRequestV1) => void;
  /**
   * Bulk-append requests to the top of the list, preserving their
   * order (first element ends up topmost) and selecting the first.
   * Used by the collection importer so a Postman /
   * Bruno import lands every request in one state write. A no-op for
   * an empty array. There is no request-count cap (the LRU is
   * per-request RESPONSE history only).
   */
  createRequests: (requests: ReadonlyArray<HttpRequestV1>) => void;
  /** Patch fields on an existing request; updates `updatedAt`. */
  updateRequest: (id: string, patch: Partial<HttpRequestV1>) => void;
  /** Drop the request + its entire response history. */
  deleteRequest: (id: string) => void;
  /** Set the active request (UI-driven). */
  setActiveRequest: (id: string | null) => void;
  /** Record a response under a request; applies the LRU cap. */
  recordResponse: (requestId: string, response: HttpResponseV1) => void;
  /** Clear the history for a single request. */
  clearHistory: (requestId: string) => void;
  /** Set (or clear with null) the id of the in-flight request. */
  setExecutingRequestId: (id: string | null) => void;

  createHttpPipeline: (pipeline: HttpPipelineV1) => boolean;
  updateHttpPipeline: (id: string, patch: Partial<HttpPipelineV1>) => void;
  duplicateHttpPipeline: (id: string, newId: string, copySuffix: string) => void;
  deleteHttpPipeline: (id: string) => void;
  setActiveHttpPipeline: (id: string | null) => void;

  // -------- selectors (cheap derived data) ---------------------------------

  /** Find a request by id; returns undefined when missing. */
  getRequest: (id: string) => HttpRequestV1 | undefined;
  /** Returns the most-recent response for a request, or undefined. */
  getLatestResponse: (id: string) => HttpResponseV1 | undefined;

  // -------- Environment CRUD ----------------------------

  /** Append a new environment to the list. Does not auto-activate it. */
  createEnvironment: (env: HttpEnvironmentV1) => void;
  /**
   * Patch fields on an existing environment; preserves the version + id
   * pin and bumps `updatedAt`. No-op on an unknown id.
   */
  updateEnvironment: (id: string, patch: Partial<HttpEnvironmentV1>) => void;
  /**
   * Functional variable update. Apply `updater` to the
   * environment's CURRENT variable list (read inside the `set`) and store
   * the result. This is the collapse-safe path for the manager: two adds
   * dispatched in one tick each see the prior add's result, so neither is
   * lost (a render-prop-based `onUpdate({ variables: [...prop, row] })`
   * would clobber the first). Bumps `updatedAt`, preserves version/id.
   * No-op on an unknown id.
   */
  updateEnvironmentVariables: (
    id: string,
    updater: (variables: ReadonlyArray<HttpEnvVariableV1>) => HttpEnvVariableV1[]
  ) => void;
  /**
   * Clone an environment. Deep-clones the variable rows
   * with FRESH opaque ids (preserving key/value/secret), mints a new env
   * id, names it `<original> <copySuffix>`, stamps fresh timestamps, and
   * appends WITHOUT auto-activating (mirrors `duplicatePipeline`). No-op on
   * an unknown id.
   */
  duplicateEnvironment: (
    id: string,
    newId: string,
    copySuffix: string
  ) => void;
  /**
   * Serialise an environment to pretty JSON for sharing.
   * PRIVACY: secret values are blanked and all instance-local ids stripped
   * (see `toExportableEnvironment`). Returns null on an unknown id or a
   * (practically impossible) serialise failure.
   */
  exportEnvironmentJson: (id: string) => string | null;
  /**
   * Parse an exported environment JSON, mint a FRESH env
   * id, append it WITHOUT auto-activating. Tolerates malformed JSON +
   * invalid shapes (returns `{ ok: false }`). On success returns the new
   * env id so the caller can select it if it wants.
   */
  importEnvironmentJson: (
    json: string
  ) => { ok: true; id: string } | { ok: false };
  /**
   * Drop an environment. If it was the active one, repoint
   * `activeEnvironmentId` to null (never to a different environment —
   * the user's active selection should not silently jump).
   */
  deleteEnvironment: (id: string) => void;
  /** Set the active environment (or null for "No environment"). */
  setActiveEnvironment: (id: string | null) => void;
  /** Functional update of the collection's variables, like `updateEnvironmentVariables`. */
  updateCollectionVariables: (
    updater: (variables: ReadonlyArray<HttpEnvVariableV1>) => HttpEnvVariableV1[]
  ) => void;
  /** Functional update of one request's variables; bumps its `updatedAt`. */
  updateRequestVariables: (
    id: string,
    updater: (variables: ReadonlyArray<HttpEnvVariableV1>) => HttpEnvVariableV1[]
  ) => void;
  /** The currently-active environment, or undefined when none is set. */
  getActiveEnvironment: () => HttpEnvironmentV1 | undefined;
}

/**
 * Default state factory. Extracted so tests can call it via
 * `useWorkspaceToolStore.setState(createInitialState())` to reset
 * between cases without needing the `persist` middleware to reset.
 */
function createInitialState(): Pick<
  WorkspaceToolState,
  | 'requests'
  | 'responsesByRequestId'
  | 'activeRequestId'
  | 'executingRequestId'
  | 'environments'
  | 'activeEnvironmentId'
  | 'collectionVariables'
  | 'httpPipelines'
  | 'activeHttpPipelineId'
> {
  return {
    requests: [],
    responsesByRequestId: {},
    activeRequestId: null,
    executingRequestId: null,
    environments: [],
    activeEnvironmentId: null,
    collectionVariables: [],
    httpPipelines: [],
    activeHttpPipelineId: null,
  };
}

/** True once the vault holds the secret values, so the localStorage blob must not. */
let vaultOwnsEnvSecrets = false;

function isTransientHttpResponse(response: HttpResponseV1): boolean {
  return (
    response.kind === 'network-error' ||
    response.kind === 'timeout' ||
    response.kind === 'cors-error'
  );
}

export const useWorkspaceToolStore = create<WorkspaceToolState>()(
  persist(
    (set, get) => ({
      ...createInitialState(),

      createRequest: (request) =>
        set((state) => ({
          requests: [request, ...state.requests],
          activeRequestId: request.id,
        })),

      createRequests: (requests) =>
        set((state) => {
          if (requests.length === 0) return state;
          return {
            // Preserve collection order — `requests[0]` ends up topmost.
            requests: [...requests, ...state.requests],
            activeRequestId: requests[0]?.id ?? state.activeRequestId,
          };
        }),

      updateRequest: (id, patch) =>
        set((state) => {
          const idx = state.requests.findIndex((r) => r.id === id);
          if (idx === -1) return state;
          const existing = state.requests[idx];
          if (!existing) return state;
          const updated: HttpRequestV1 = {
            ...existing,
            ...patch,
            // Always preserve the version + id pin.
            version: 1,
            id: existing.id,
            updatedAt: new Date().toISOString(),
          };
          const next = state.requests.slice();
          next[idx] = updated;
          return { requests: next };
        }),

      deleteRequest: (id) =>
        set((state) => {
          if (!state.requests.some((r) => r.id === id)) return state;
          const requests = state.requests.filter((r) => r.id !== id);
          const responsesByRequestId = { ...state.responsesByRequestId };
          delete responsesByRequestId[id];
          const activeRequestId =
            state.activeRequestId === id
              ? (requests[0]?.id ?? null)
              : state.activeRequestId;
          const httpPipelines = state.httpPipelines.map((pipeline) => ({
            ...pipeline,
            steps: pipeline.steps.filter((step) => step.requestId !== id),
          }));
          return { requests, responsesByRequestId, activeRequestId, httpPipelines };
        }),

      setActiveRequest: (id) =>
        set((state) => {
          if (state.activeRequestId === id) return state;
          // Execution state is per-request now, so switching away does
          // NOT touch it — the previous reset-on-switch was the source
          // of the stale-settle-clobbers-newer-send race.
          return { activeRequestId: id };
        }),

      recordResponse: (requestId, response) =>
        set((state) => {
          if (!state.requests.some((request) => request.id === requestId)) {
            return state;
          }
          const existing = state.responsesByRequestId[requestId] ?? [];
          // Strip the body from previously-latest entries so we
          // only retain the body for the newest response. Older
          // entries keep metadata for the user-facing history.
          const trimmedPrevious: HttpResponseV1[] = existing.map((entry) => ({
            ...entry,
            body: '',
            tooLarge: entry.tooLarge,
          }));
          const next: HttpResponseV1[] = [response, ...trimmedPrevious].slice(
            0,
            RESPONSE_LRU_CAP
          );
          return {
            responsesByRequestId: {
              ...state.responsesByRequestId,
              [requestId]: next,
            },
          };
        }),

      clearHistory: (requestId) =>
        set((state) => {
          if (!state.responsesByRequestId[requestId]) return state;
          const responsesByRequestId = { ...state.responsesByRequestId };
          delete responsesByRequestId[requestId];
          return { responsesByRequestId };
        }),

      setExecutingRequestId: (id) =>
        set((state) =>
          state.executingRequestId === id ? state : { executingRequestId: id }
        ),

      createHttpPipeline: (pipeline) => {
        if (get().httpPipelines.length >= HTTP_PIPELINE_MAX_COUNT) return false;
        if (parseHttpPipeline(pipeline) === null) return false;
        set((state) => ({
          httpPipelines: [...state.httpPipelines, pipeline],
          activeHttpPipelineId: pipeline.id,
        }));
        return true;
      },

      updateHttpPipeline: (id, patch) =>
        set((state) => {
          const index = state.httpPipelines.findIndex((entry) => entry.id === id);
          const existing = state.httpPipelines[index];
          if (!existing) return state;
          const candidate: HttpPipelineV1 = {
            ...existing,
            ...patch,
            version: 1,
            id: existing.id,
            steps: (patch.steps ?? existing.steps).slice(0, HTTP_PIPELINE_MAX_STEPS),
            updatedAt: new Date().toISOString(),
          };
          if (parseHttpPipeline(candidate) === null) return state;
          const httpPipelines = state.httpPipelines.slice();
          httpPipelines[index] = candidate;
          return { httpPipelines };
        }),

      duplicateHttpPipeline: (id, newId, copySuffix) =>
        set((state) => {
          if (state.httpPipelines.length >= HTTP_PIPELINE_MAX_COUNT) return state;
          const source = state.httpPipelines.find((entry) => entry.id === id);
          if (!source) return state;
          const now = new Date().toISOString();
          const clone: HttpPipelineV1 = {
            ...source,
            id: newId,
            name: source.name.length > 0 ? `${source.name} ${copySuffix}` : copySuffix,
            steps: source.steps.map((step) => ({ ...step, id: crypto.randomUUID() })),
            createdAt: now,
            updatedAt: now,
          };
          return {
            httpPipelines: [...state.httpPipelines, clone],
            activeHttpPipelineId: clone.id,
          };
        }),

      deleteHttpPipeline: (id) =>
        set((state) => {
          if (!state.httpPipelines.some((entry) => entry.id === id)) return state;
          const httpPipelines = state.httpPipelines.filter((entry) => entry.id !== id);
          return {
            httpPipelines,
            activeHttpPipelineId:
              state.activeHttpPipelineId === id
                ? (httpPipelines[0]?.id ?? null)
                : state.activeHttpPipelineId,
          };
        }),

      setActiveHttpPipeline: (id) =>
        set((state) =>
          state.activeHttpPipelineId === id ? state : { activeHttpPipelineId: id }
        ),

      getRequest: (id) => get().requests.find((r) => r.id === id),
      getLatestResponse: (id) => get().responsesByRequestId[id]?.[0],

      // -------- Environment CRUD ------------------------

      createEnvironment: (env) =>
        set((state) => ({ environments: [...state.environments, env] })),

      updateEnvironment: (id, patch) =>
        set((state) => {
          const idx = state.environments.findIndex((e) => e.id === id);
          if (idx === -1) return state;
          const existing = state.environments[idx];
          if (!existing) return state;
          const updated: HttpEnvironmentV1 = {
            ...existing,
            ...patch,
            // Preserve the version + id pin (mirrors updateRequest).
            version: 1,
            id: existing.id,
            updatedAt: new Date().toISOString(),
          };
          const next = state.environments.slice();
          next[idx] = updated;
          return { environments: next };
        }),

      updateEnvironmentVariables: (id, updater) =>
        set((state) => {
          const idx = state.environments.findIndex((e) => e.id === id);
          if (idx === -1) return state;
          const existing = state.environments[idx];
          if (!existing) return state;
          const updated: HttpEnvironmentV1 = {
            ...existing,
            // `updater` reads the CURRENT list inside this `set`, so two
            // adds in one tick compose instead of clobbering.
            variables: updater(existing.variables),
            version: 1,
            id: existing.id,
            updatedAt: new Date().toISOString(),
          };
          const next = state.environments.slice();
          next[idx] = updated;
          return { environments: next };
        }),

      duplicateEnvironment: (id, newId, copySuffix) =>
        set((state) => {
          const source = state.environments.find((e) => e.id === id);
          if (!source) return state;
          const now = new Date().toISOString();
          const clone: HttpEnvironmentV1 = {
            version: 1,
            id: newId,
            name:
              source.name.length > 0
                ? `${source.name} ${copySuffix}`
                : copySuffix.trim(),
            // Deep-clone rows with FRESH ids so the clone's drag reorder +
            // React keys never collide with the original's rows. Secret
            // flags + values are preserved (this is a local clone, not an
            // export — `exportEnvironmentJson` is where secrets get blanked).
            variables: source.variables.map((variable) => ({
              ...variable,
              id: crypto.randomUUID(),
            })),
            createdAt: now,
            updatedAt: now,
          };
          // Append (do NOT auto-activate — mirrors createEnvironment).
          return { environments: [...state.environments, clone] };
        }),

      exportEnvironmentJson: (id) => {
        const env = get().environments.find((e) => e.id === id);
        if (!env) return null;
        try {
          return JSON.stringify(toExportableEnvironment(env), null, 2);
        } catch {
          return null;
        }
      },

      importEnvironmentJson: (json) => {
        let raw: unknown;
        try {
          raw = JSON.parse(json);
        } catch {
          return { ok: false };
        }
        // parseHttpEnvironment requires id + timestamps; an exported blob
        // strips them. Layer the importer's own fields on top so the strict
        // parser still validates version/name/variables (and backfills each
        // variable's opaque id), then re-pin a FRESH env id.
        const newId = crypto.randomUUID();
        const now = new Date().toISOString();
        const candidate =
          raw && typeof raw === 'object' && !Array.isArray(raw)
            ? {
                ...(raw as Record<string, unknown>),
                id: newId,
                createdAt: now,
                updatedAt: now,
              }
            : raw;
        const parsed = parseHttpEnvironment(candidate);
        if (parsed === null) return { ok: false };
        set((state) => ({ environments: [...state.environments, parsed] }));
        return { ok: true, id: parsed.id };
      },

      deleteEnvironment: (id) =>
        set((state) => {
          if (!state.environments.some((e) => e.id === id)) return state;
          const environments = state.environments.filter((e) => e.id !== id);
          // If the deleted env was active, repoint to null — never to a
          // surviving sibling (the user's active selection should not
          // silently jump to an unrelated environment).
          const activeEnvironmentId =
            state.activeEnvironmentId === id ? null : state.activeEnvironmentId;
          return { environments, activeEnvironmentId };
        }),

      setActiveEnvironment: (id) =>
        set((state) =>
          state.activeEnvironmentId === id
            ? state
            : { activeEnvironmentId: id }
        ),

      updateCollectionVariables: (updater) =>
        set((state) => ({ collectionVariables: updater(state.collectionVariables) })),

      updateRequestVariables: (id, updater) =>
        set((state) => ({
          requests: state.requests.map((request) =>
            request.id === id
              ? { ...request, variables: updater(request.variables ?? []), updatedAt: new Date().toISOString() }
              : request
          ),
        })),

      getActiveEnvironment: () => {
        const { environments, activeEnvironmentId } = get();
        if (activeEnvironmentId === null) return undefined;
        return environments.find((e) => e.id === activeEnvironmentId);
      },
    }),
    {
      name: 'lingua-workspace-tool-state',
      version: 1,
      migrate: createMigrate('lingua-workspace-tool-state'),
      storage: createSafeJSONStorage(),
      partialize: (state) => {
        // Typed runtime failures (`network-error` / `timeout` /
        // `cors-error`) are transient: they live in the
        // session for the user's immediate feedback, but persisting
        // them across reloads creates ghost "Error de red" rows the
        // user has no way to clear. Filter the persisted slice so
        // only successful + HTTP-error responses (kinds where the
        // server actually replied) survive a reload.
        const persistedResponses: Record<
          string,
          ReadonlyArray<HttpResponseV1>
        > = {};
        for (const [reqId, list] of Object.entries(
          state.responsesByRequestId
        )) {
          const surviving = list.filter((entry) => !isTransientHttpResponse(entry));
          if (surviving.length > 0) persistedResponses[reqId] = surviving;
        }
        const masked = maskPersistedHttpData({
          requests: state.requests,
          responsesByRequestId: persistedResponses,
          environments: state.environments,
          collectionVariables: state.collectionVariables,
        });
        return {
          requests: vaultOwnsEnvSecrets ? blankRequestSecrets(masked.requests) : masked.requests,
          responsesByRequestId: masked.responsesByRequestId,
          activeRequestId: state.activeRequestId,
          // Additive fields. No persist `version` bump:
          // a v1 blob predating this field has no `environments` key, and
          // `merge` below defaults it to `[]` (and `activeEnvironmentId`
          // to a validated id or null), so old blobs rehydrate cleanly
          // without a migration step.
          environments: vaultOwnsEnvSecrets
            ? blankSecretValues(state.environments)
            : state.environments,
          activeEnvironmentId: state.activeEnvironmentId,
          collectionVariables: vaultOwnsEnvSecrets
            ? blankVariables(state.collectionVariables)
            : state.collectionVariables,
          httpPipelines: state.httpPipelines,
          activeHttpPipelineId: state.activeHttpPipelineId,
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
          if (Array.isArray(p.requests)) {
            const safeRequests: HttpRequestV1[] = [];
            for (const raw of p.requests) {
              const parsed = parseHttpRequest(raw);
              if (parsed !== null) safeRequests.push(parsed);
            }
            merged.requests = safeRequests;
          }
          if (
            p.responsesByRequestId &&
            typeof p.responsesByRequestId === 'object' &&
            !Array.isArray(p.responsesByRequestId)
          ) {
            const safeByRequest: Record<string, HttpResponseV1[]> = {};
            for (const [reqId, list] of Object.entries(
              p.responsesByRequestId as Record<string, unknown>
            )) {
              if (!merged.requests.some((request) => request.id === reqId)) {
                continue;
              }
              if (!Array.isArray(list)) continue;
              const safeList: HttpResponseV1[] = [];
              for (const raw of list) {
                const parsed = parseHttpResponse(raw);
                if (parsed !== null) safeList.push(parsed);
              }
              if (safeList.length > 0) safeByRequest[reqId] = safeList;
            }
            merged.responsesByRequestId = safeByRequest;
          }
          // Active id is only valid when it points at a surviving request.
          if (typeof p.activeRequestId === 'string') {
            const exists = merged.requests.some(
              (r) => r.id === p.activeRequestId
            );
            merged.activeRequestId = exists ? p.activeRequestId : null;
          } else {
            merged.activeRequestId = null;
          }
          // Additive fields. No persist version bump is
          // needed: a v1 blob with NO `environments` key falls through to
          // the `[]` default here, and `activeEnvironmentId` is re-validated
          // against the surviving environments (stale id → null). Invalid
          // individual environments drop silently via parseHttpEnvironment.
          if (Array.isArray(p.environments)) {
            const safeEnvironments: HttpEnvironmentV1[] = [];
            for (const raw of p.environments) {
              const parsed = parseHttpEnvironment(raw);
              if (parsed !== null) safeEnvironments.push(parsed);
            }
            merged.environments = safeEnvironments;
          } else {
            merged.environments = [];
          }
          if (typeof p.activeEnvironmentId === 'string') {
            const exists = merged.environments.some(
              (e) => e.id === p.activeEnvironmentId
            );
            merged.activeEnvironmentId = exists ? p.activeEnvironmentId : null;
          } else {
            merged.activeEnvironmentId = null;
          }
          merged.collectionVariables = parseEnvVariables(p.collectionVariables);
          if (Array.isArray(p.httpPipelines)) {
            const safePipelines: HttpPipelineV1[] = [];
            for (const raw of p.httpPipelines.slice(0, HTTP_PIPELINE_MAX_COUNT)) {
              const parsed = parseHttpPipeline(raw);
              if (parsed === null) continue;
              const steps = parsed.steps.filter((step) =>
                merged.requests.some((request) => request.id === step.requestId)
              );
              safePipelines.push({ ...parsed, steps });
            }
            merged.httpPipelines = safePipelines;
          } else {
            merged.httpPipelines = [];
          }
          if (typeof p.activeHttpPipelineId === 'string') {
            merged.activeHttpPipelineId = merged.httpPipelines.some(
              (pipeline) => pipeline.id === p.activeHttpPipelineId
            )
              ? p.activeHttpPipelineId
              : null;
          } else {
            merged.activeHttpPipelineId = null;
          }
        }
        // Always start with a clean execution state (see field docs).
        merged.executingRequestId = null;
        return merged;
      },
    }
  )
);

/** Suppresses vault writes while rehydrating a cross-tab storage update or vault refresh. */
let suppressSecretSyncDepth = 0;
let vaultRefreshGeneration = 0;
let vaultMigrationInFlight = false;
let crossTabSyncDuringMigration = false;
const HTTP_ENV_VAULT_CHANNEL = 'lingua-http-env-vault-sync';
const VAULT_CHANNEL_KEY = Symbol.for('lingua.httpEnvVaultChannel');
const VAULT_REFRESH_DEBOUNCE_MS = 50;

let vaultSyncChannel: BroadcastChannel | null = null;
let vaultRefreshTimer: ReturnType<typeof setTimeout> | null = null;
let pendingSkipIds: Set<string> | null = null;
let incomingPlaintextSecretIds = new Set<string>();
const inFlightSecretWrites = new Map<string, number>();

function trackSecretWrite(id: string, promise: Promise<boolean>): Promise<boolean> {
  inFlightSecretWrites.set(id, (inFlightSecretWrites.get(id) ?? 0) + 1);
  return promise.finally(() => {
    const remaining = (inFlightSecretWrites.get(id) ?? 1) - 1;
    if (remaining <= 0) inFlightSecretWrites.delete(id);
    else inFlightSecretWrites.set(id, remaining);
  });
}

function scheduleVaultRefresh(skipIds?: ReadonlySet<string>): void {
  if (!vaultOwnsEnvSecrets) return;
  if (skipIds?.size) {
    pendingSkipIds ??= new Set<string>();
    for (const id of skipIds) pendingSkipIds.add(id);
  }
  if (vaultRefreshTimer !== null) clearTimeout(vaultRefreshTimer);
  vaultRefreshTimer = setTimeout(() => {
    vaultRefreshTimer = null;
    const skips = pendingSkipIds ?? undefined;
    pendingSkipIds = null;
    void refreshHttpEnvSecretsFromVault(skips);
  }, VAULT_REFRESH_DEBOUNCE_MS);
}

function getVaultSyncChannel(): BroadcastChannel | null {
  if (typeof BroadcastChannel === 'undefined') return null;
  if (!vaultSyncChannel) {
    try {
      const host = globalThis as unknown as Record<symbol, BroadcastChannel | undefined>;
      host[VAULT_CHANNEL_KEY]?.close();
      vaultSyncChannel = new BroadcastChannel(HTTP_ENV_VAULT_CHANNEL);
      vaultSyncChannel.onmessage = () => {
        if (vaultOwnsEnvSecrets) scheduleVaultRefresh();
      };
      host[VAULT_CHANNEL_KEY] = vaultSyncChannel;
    } catch {
      vaultSyncChannel = null;
    }
  }
  return vaultSyncChannel;
}

function notifyVaultSynced(): void {
  try {
    getVaultSyncChannel()?.postMessage('vault-synced');
  } catch {
    // Best-effort cross-tab hint; storage events still trigger a refresh.
  }
}

function withSuppressedSecretSync<T>(fn: () => T): T {
  suppressSecretSyncDepth += 1;
  try {
    return fn();
  } finally {
    suppressSecretSyncDepth -= 1;
  }
}

function applyVaultValues(
  state: Pick<WorkspaceToolState, 'environments' | 'collectionVariables' | 'requests'>,
  filled: ReadonlyMap<string, string>
): Pick<WorkspaceToolState, 'environments' | 'collectionVariables' | 'requests'> {
  return {
    environments: state.environments.map((env) => ({
      ...env,
      variables: fillVariables(env.variables, env.id, filled),
    })),
    collectionVariables: fillVariables(state.collectionVariables, HTTP_COLLECTION_SCOPE_ID, filled),
    requests: state.requests.map((request) =>
      request.variables?.length
        ? { ...request, variables: fillVariables(request.variables, requestScopeId(request.id), filled) }
        : request
    ),
  };
}

function reconcileVariablesFromVault(
  variables: ReadonlyArray<HttpEnvVariableV1>,
  setId: string,
  snapshot: ReadonlyMap<string, string>,
  vaultValues: ReadonlyMap<string, string>
): HttpEnvVariableV1[] {
  let changed = false;
  const next = variables.map((variable) => {
    if (!variable.secret) return variable;
    const id = httpEnvSecretId(setId, variable.id);
    if ((inFlightSecretWrites.get(id) ?? 0) > 0) return variable;
    if (!vaultValues.has(id)) return variable;
    const prior = snapshot.get(id) ?? '';
    if (variable.value !== prior) return variable;
    const latest = vaultValues.get(id) ?? '';
    if (variable.value === latest) return variable;
    changed = true;
    return { ...variable, value: latest };
  });
  return changed ? next : (variables as HttpEnvVariableV1[]);
}

function reconcileStateFromVault(
  state: Pick<WorkspaceToolState, 'environments' | 'collectionVariables' | 'requests'>,
  snapshot: ReadonlyMap<string, string>,
  vaultValues: ReadonlyMap<string, string>
): Partial<Pick<WorkspaceToolState, 'environments' | 'collectionVariables' | 'requests'>> | null {
  let anyChanged = false;
  const environments = state.environments.map((env) => {
    const variables = reconcileVariablesFromVault(env.variables, env.id, snapshot, vaultValues);
    if (variables !== env.variables) {
      anyChanged = true;
      return { ...env, variables };
    }
    return env;
  });
  const collectionVariables = reconcileVariablesFromVault(
    state.collectionVariables,
    HTTP_COLLECTION_SCOPE_ID,
    snapshot,
    vaultValues
  );
  if (collectionVariables !== state.collectionVariables) anyChanged = true;
  const requests = state.requests.map((request) => {
    if (!request.variables?.length) return request;
    const variables = reconcileVariablesFromVault(
      request.variables,
      requestScopeId(request.id),
      snapshot,
      vaultValues
    );
    if (variables !== request.variables) {
      anyChanged = true;
      return { ...request, variables };
    }
    return request;
  });
  return anyChanged ? { environments, collectionVariables, requests } : null;
}

/** Re-reads vault values for current secret rows after another tab updates localStorage. */
async function refreshHttpEnvSecretsFromVault(skipIds?: ReadonlySet<string>): Promise<void> {
  if (!vaultOwnsEnvSecrets) return;
  const vault = getSecretVault();
  if (!vault) return;
  const generation = ++vaultRefreshGeneration;
  const sets = variableSets(useWorkspaceToolStore.getState());
  const snapshot = secretValues(sets);
  // Present keys mean the read succeeded ('' = cleared in vault); absent keys mean a read error.
  const vaultValues = new Map<string, string>();
  await Promise.all(
    sets.flatMap((set) =>
      set.variables
        .filter((variable) => variable.secret)
        .map(async (variable) => {
          const id = httpEnvSecretId(set.id, variable.id);
          if (skipIds?.has(id) || (inFlightSecretWrites.get(id) ?? 0) > 0) return;
          try {
            const value = await vault.get(id);
            vaultValues.set(id, value ?? '');
          } catch {
            // Keep the in-memory value on transient vault read errors.
          }
        })
    )
  );
  if (generation !== vaultRefreshGeneration || !vaultOwnsEnvSecrets) return;
  withSuppressedSecretSync(() => {
    const patch = reconcileStateFromVault(useWorkspaceToolStore.getState(), snapshot, vaultValues);
    if (patch) useWorkspaceToolStore.setState(patch);
  });
  syncedSecrets = secretValues(variableSets(useWorkspaceToolStore.getState()));
}

const detachCrossTabSync = attachCrossTabSync(useWorkspaceToolStore, {
  defaults: createInitialState,
  onSyncStart: () => {
    suppressSecretSyncDepth += 1;
    incomingPlaintextSecretIds = new Set<string>();
    if (vaultMigrationInFlight) crossTabSyncDuringMigration = true;
  },
  onSyncEnd: () => {
    suppressSecretSyncDepth = Math.max(0, suppressSecretSyncDepth - 1);
    const incomingIds = incomingPlaintextSecretIds;
    incomingPlaintextSecretIds = new Set<string>();
    if (vaultOwnsEnvSecrets) {
      const currentSets = variableSets(useWorkspaceToolStore.getState());
      const currentValues = secretValues(currentSets);
      if (incomingIds.size > 0) {
        // Sync incoming plaintext-fallback values to the vault without clobbering their prior baseline.
        const baseline = new Map<string, string>();
        for (const [id, value] of currentValues) {
          if (incomingIds.has(id)) {
            const prior = syncedSecrets.get(id);
            if (prior !== undefined) baseline.set(id, prior);
          } else {
            baseline.set(id, value);
          }
        }
        syncedSecrets = baseline;
        syncSecretDiff(currentSets, incomingIds);
        scheduleVaultRefresh(incomingIds);
      } else {
        syncedSecrets = currentValues;
        scheduleVaultRefresh();
      }
    }
  },
  keepLocal: (next, live) => {
    const requestExists = (id: string) => next.requests.some((request) => request.id === id);
    const stillThere = (id: string | null, exists: (id: string) => boolean) =>
      id !== null && exists(id) ? id : null;
    if (vaultOwnsEnvSecrets) {
      for (const id of secretValues(variableSets(next)).keys()) {
        incomingPlaintextSecretIds.add(id);
      }
    }
    const restoredSecrets =
      vaultOwnsEnvSecrets || vaultMigrationInFlight
        ? applyVaultValues(next, secretValues(variableSets(live)))
        : {};
    return {
      ...restoredSecrets,
      activeRequestId: stillThere(live.activeRequestId, requestExists),
      activeEnvironmentId: stillThere(live.activeEnvironmentId, (id) =>
        next.environments.some((environment) => environment.id === id)
      ),
      activeHttpPipelineId: stillThere(live.activeHttpPipelineId, (id) =>
        next.httpPipelines.some((pipeline) => pipeline.id === id)
      ),
      executingRequestId: live.executingRequestId,
      responsesByRequestId: keepLatestTransient(
        live.responsesByRequestId,
        next.responsesByRequestId,
        requestExists,
        isTransientHttpResponse
      ),
    };
  },
});

/** A scope's rows under the id its vault entries use. */
interface VariableSet {
  readonly id: string;
  readonly variables: ReadonlyArray<HttpEnvVariableV1>;
}

const requestScopeId = (requestId: string) => `request-${requestId}`;

/** Every set of variables whose secret values the vault holds. */
function variableSets(state: Pick<WorkspaceToolState, 'environments' | 'collectionVariables' | 'requests'>): VariableSet[] {
  const sets: VariableSet[] = [...state.environments];
  sets.push({ id: HTTP_COLLECTION_SCOPE_ID, variables: state.collectionVariables });
  for (const request of state.requests) {
    if (request.variables?.length) sets.push({ id: requestScopeId(request.id), variables: request.variables });
  }
  return sets;
}

function secretValues(sets: ReadonlyArray<VariableSet>): Map<string, string> {
  const values = new Map<string, string>();
  for (const set of sets) {
    for (const variable of set.variables) {
      if (variable.secret && variable.value) {
        values.set(httpEnvSecretId(set.id, variable.id), variable.value);
      }
    }
  }
  return values;
}

function blankVariables(variables: ReadonlyArray<HttpEnvVariableV1>): ReadonlyArray<HttpEnvVariableV1> {
  return variables.some((variable) => variable.secret && variable.value)
    ? variables.map((variable) => (variable.secret ? { ...variable, value: '' } : variable))
    : variables;
}

function blankRequestSecrets(requests: ReadonlyArray<HttpRequestV1>): ReadonlyArray<HttpRequestV1> {
  return requests.map((request) => {
    if (!request.variables) return request;
    const variables = blankVariables(request.variables);
    return variables === request.variables ? request : { ...request, variables: [...variables] };
  });
}

/** Writes vault values into blanked secret rows of every scope. */
function fillVariables(
  variables: ReadonlyArray<HttpEnvVariableV1>,
  setId: string,
  filled: ReadonlyMap<string, string>
): HttpEnvVariableV1[] {
  return variables.map((variable) => {
    const value = filled.get(httpEnvSecretId(setId, variable.id));
    return value && variable.secret && !variable.value ? { ...variable, value } : variable;
  });
}

function blankSecretValues(
  environments: ReadonlyArray<HttpEnvironmentV1>
): HttpEnvironmentV1[] {
  return environments.map((env) =>
    env.variables.some((variable) => variable.secret && variable.value)
      ? {
          ...env,
          variables: env.variables.map((variable) =>
            variable.secret ? { ...variable, value: '' } : variable
          ),
        }
      : env
  );
}

/** Secret ids and values the vault holds for the current environments. */
let syncedSecrets = new Map<string, string>();
let unsubscribeSecretSync: (() => void) | null = null;

function syncSecretDiff(sets: ReadonlyArray<VariableSet>, onlyIds?: ReadonlySet<string>): void {
  const vault = getSecretVault();
  if (!vault) return;
  const next = secretValues(sets);
  const writes: Promise<boolean>[] = [];
  for (const [id, value] of next) {
    if (onlyIds && !onlyIds.has(id)) continue;
    if (syncedSecrets.get(id) !== value) writes.push(trackSecretWrite(id, writeSecret(vault, id, value)));
  }
  for (const id of syncedSecrets.keys()) {
    if (onlyIds && !onlyIds.has(id)) continue;
    if (!next.has(id)) writes.push(trackSecretWrite(id, writeSecret(vault, id, '')));
  }
  if (onlyIds) {
    const updated = new Map(syncedSecrets);
    for (const id of onlyIds) {
      const value = next.get(id);
      if (value !== undefined) updated.set(id, value);
      else updated.delete(id);
    }
    syncedSecrets = updated;
  } else {
    syncedSecrets = next;
  }
  if (writes.length === 0) return;
  void Promise.all(writes).then((results) => {
    if (results.every(Boolean)) {
      notifyVaultSynced();
      return;
    }
    if (!vaultOwnsEnvSecrets) return;
    // Keep the values across restarts rather than lose them to a failed write.
    vaultOwnsEnvSecrets = false;
    useWorkspaceToolStore.setState({});
  });
}

function startSecretSync(): void {
  getVaultSyncChannel();
  unsubscribeSecretSync?.();
  unsubscribeSecretSync = useWorkspaceToolStore.subscribe((state, previous) => {
    if (suppressSecretSyncDepth > 0) return;
    if (
      state.environments !== previous.environments ||
      state.collectionVariables !== previous.collectionVariables ||
      state.requests !== previous.requests
    ) {
      syncSecretDiff(variableSets(state));
    }
  });
}

/**
 * Moves plaintext secret values left in localStorage by an older build into
 * the vault (copy, read back, then rewrite the blob blanked), or fills the
 * blanked values from the vault on later boots. Orphaned vault entries are
 * removed once the vault owns the values.
 */
async function syncHttpEnvSecretsWithVault(): Promise<void> {
  const vault = getSecretVault();
  if (!vault) return;
  // Without a real keyring the values keep today's localStorage storage.
  const status = await vault.status().catch(() => null);
  if (status?.mode !== 'encrypted') return;
  const sets = variableSets(useWorkspaceToolStore.getState());
  const legacy = secretValues(sets);
  if (legacy.size > 0) {
    vaultMigrationInFlight = true;
    crossTabSyncDuringMigration = false;
    const localEditsDuringMigration = new Set<string>();
    const unsubscribeMigrationTracker = useWorkspaceToolStore.subscribe((state, previous) => {
      if (suppressSecretSyncDepth > 0) return;
      const before = secretValues(variableSets(previous));
      const after = secretValues(variableSets(state));
      for (const id of new Set([...before.keys(), ...after.keys()])) {
        if (before.get(id) !== after.get(id)) localEditsDuringMigration.add(id);
      }
    });
    let results: boolean[];
    try {
      results = await Promise.all(
        [...legacy].map(([id, value]) => writeSecretVerified(vault, id, value))
      );
    } finally {
      unsubscribeMigrationTracker();
      vaultMigrationInFlight = false;
    }
    if (!results.every(Boolean)) return;
    vaultOwnsEnvSecrets = true;
    syncedSecrets = legacy;
    startSecretSync();
    if (crossTabSyncDuringMigration) {
      const currentSets = variableSets(useWorkspaceToolStore.getState());
      const currentRowIds = new Set<string>();
      for (const set of currentSets) {
        for (const variable of set.variables) {
          if (variable.secret) currentRowIds.add(httpEnvSecretId(set.id, variable.id));
        }
      }
      const syncIds = new Set(localEditsDuringMigration);
      // Drop vault entries for legacy rows that disappeared during the cross-tab sync.
      for (const id of legacy.keys()) {
        if (!currentRowIds.has(id)) syncIds.add(id);
      }
      if (syncIds.size > 0) {
        syncSecretDiff(currentSets, syncIds);
      } else {
        syncedSecrets = secretValues(currentSets);
      }
      scheduleVaultRefresh(localEditsDuringMigration);
    } else {
      // Edits made while the copy was in flight.
      syncSecretDiff(variableSets(useWorkspaceToolStore.getState()));
    }
    useWorkspaceToolStore.setState({});
    return;
  }
  vaultOwnsEnvSecrets = true;
  startSecretSync();
  const filled = new Map<string, string>();
  await Promise.all(
    sets.flatMap((set) =>
      set.variables
        .filter((variable) => variable.secret)
        .map(async (variable) => {
          const id = httpEnvSecretId(set.id, variable.id);
          const value = await vault.get(id).catch(() => null);
          if (value) filled.set(id, value);
        })
    )
  );
  const stored = await vault.list(HTTP_ENV_SECRET_PREFIX).catch(() => [] as readonly string[]);
  // Built after the await so variables created meanwhile are not treated as orphans.
  const known = new Set<string>(syncedSecrets.keys());
  for (const set of variableSets(useWorkspaceToolStore.getState())) {
    for (const variable of set.variables) known.add(httpEnvSecretId(set.id, variable.id));
  }
  for (const id of stored) {
    if (!known.has(id)) void writeSecret(vault, id, '');
  }
  if (filled.size === 0) return;
  syncedSecrets = new Map([...syncedSecrets, ...filled]);
  useWorkspaceToolStore.setState((state) => ({
    environments: state.environments.map((env) => ({ ...env, variables: fillVariables(env.variables, env.id, filled) })),
    collectionVariables: fillVariables(state.collectionVariables, HTTP_COLLECTION_SCOPE_ID, filled),
    requests: state.requests.map((request) =>
      request.variables?.length
        ? { ...request, variables: fillVariables(request.variables, requestScopeId(request.id), filled) }
        : request
    ),
  }));
}

void syncHttpEnvSecretsWithVault();

/**
 * Test seam — reset the store to its initial state. Pass `{ detach: true }`
 * before a `vi.resetModules()` reboot to tear down listeners without erasing
 * persisted localStorage state.
 */
export function resetWorkspaceToolStoreForTests(options?: { detach?: boolean }): void {
  if (vaultRefreshTimer !== null) {
    clearTimeout(vaultRefreshTimer);
    vaultRefreshTimer = null;
  }
  vaultRefreshGeneration += 1;
  pendingSkipIds = null;
  incomingPlaintextSecretIds = new Set<string>();
  inFlightSecretWrites.clear();
  syncedSecrets = new Map<string, string>();
  vaultSyncChannel?.close();
  vaultSyncChannel = null;
  if (options?.detach) {
    unsubscribeSecretSync?.();
    unsubscribeSecretSync = null;
    detachCrossTabSync();
    return;
  }
  withSuppressedSecretSync(() => {
    useWorkspaceToolStore.setState(createInitialState());
  });
}
