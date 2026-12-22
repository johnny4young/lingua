/**
 * Center column: edit the active request (method,
 * URL, headers, body, Send).
 *
 * HTTP workspace usability upgrade — the request builder gained
 * Insomnia-style sub-tabs (Params | Auth | Headers | Body) plus a
 * "Copy as cURL" affordance. The Params table stays in two-way sync
 * with the URL bar; the Auth tab injects an Authorization / API-key
 * header on send.
 *
 * Features here:
 *
 *   - **A**: Cmd/Ctrl+Enter while focus is inside any input fires
 *     the Send handler. Mirrors the run-shortcut muscle memory the
 *     scratchpad uses. The shortcut hint is surfaced inline on Send.
 *   - **B**: pasting a `curl …` command into the URL field detects
 *     the shape and offers an "Import as request?" notice. The
 *     parser handles the common cases (method via `-X`, headers via
 *     `-H`, body via `-d` / `--data`).
 *   - **D**: every keystroke debounced 500 ms auto-saves via
 *     `onPatch` — no explicit Save button.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useShortcutLabel } from '../../hooks/useShortcutLabel';
import { useWorkspaceRunTarget } from '../../hooks/useWorkspaceRunTarget';
import { buildCurlCommand } from '../../../shared/httpWorkspaceCurl';
import {
  paramsToUrl,
  reconcileParamsWithUrl,
  urlToParams,
} from '../../../shared/httpWorkspaceQuery';
import { createBlankAssertion } from '../../../shared/httpWorkspaceAssertions';
import { createBlankCaptureRule } from '../../../shared/httpWorkspaceCaptures';
import {
  HTTP_METHODS,
  MAX_REQUEST_BODY_BYTES,
  utf8ByteLength,
  type HttpAssertion,
  type HttpCaptureRule,
  type HttpMethod,
  type HttpQueryParam,
  type HttpRequestAuth,
  type HttpRequestBody,
  type HttpRequestBodyKind,
  type HttpRequestHeader,
  type HttpRequestV1,
  type HttpResponseV1,
  type HttpTransportKind,
} from '../../../shared/httpWorkspaceSchema';
import { generateHttpCode } from '../../../shared/httpCodegen';
import {
  environmentColor,
  findUnresolvedVariables,
  httpUrlState,
  maskSecretsForCapsule,
  type HttpEnvironmentV1,
} from '../../../shared/httpEnvironment';
import { writeToClipboard } from '../../utils/clipboard';
import { useUIStore } from '../../stores/uiStore';
import { useWorkspaceToolStore } from '../../stores/workspaceToolStore';
import { buildHttpRequestFromCurl } from './curlImport';
import { HttpEnvironmentPreview } from './HttpEnvironmentPreview';
import { HttpRequestBuilderTabs, type HttpRequestBuilderTab } from './HttpRequestBuilderTabs';
import { HttpTransportSelect } from './HttpTransportSelect';
import { useHttpCopyAsItems, type HttpCopyFormat } from './useHttpCopyAsItems';
import { CommandBarSlot } from '../Chrome/CommandBarSlot';
import { HttpSendButton, type HttpSendQueue } from './HttpSendButton';
import { HttpChainSection } from './HttpChainSection';
import { requestLabel } from '../../../shared/httpChain';
import { ENVIRONMENT_TINTS } from './httpScopeColors';
import {
  rowsFromOtherEnvironments,
  useScopedEnvironment,
  type HttpEnvironmentFocus,
  type HttpSendOptions,
} from './httpScopes';
import { HttpUrlField, HttpUrlHint, URL_HINT_ID } from './HttpUrlField';
import { useHttpTreeCapture, type HttpCaptureTarget } from './useHttpTreeCapture';
import { useHttpTestAnswers } from './useHttpTestAnswers';

const AUTO_SAVE_DEBOUNCE_MS = 500;

const chainSourceLabel = (id: string): string => {
  const source = useWorkspaceToolStore.getState().getRequest(id);
  return source ? requestLabel(source) : id;
};

export interface HttpRequestEditorProps {
  request: HttpRequestV1;
  /**
   * Patches land via this callback (auto-save). The target request id
   * is passed explicitly so a debounced flush always lands on the
   * entry the edit was typed into, even if the active request switched
   * during the debounce quiet window.
   */
  onPatch: (requestId: string, patch: Partial<HttpRequestV1>) => void;
  /** Send the current request. Caller disables during in-flight. */
  onSend: (request: HttpRequestV1, options?: HttpSendOptions) => void;
  /** Cancel the in-flight request. Optional (no-op when absent). */
  onStop?: () => void;
  isExecuting: boolean;
  /**
   * Environment wiring. The selector lives in the command bar (the panel
   * owns it); the resolution preview renders beneath the URL. The active
   * environment also drives the secret-safe Copy-as-cURL. Optional with
   * empty/no-op defaults so the editor still renders standalone (e.g. in
   * a focused unit test) without the environment surfaces.
   */
  environments?: ReadonlyArray<HttpEnvironmentV1>;
  activeEnvironmentId?: string | null;
  /** Open the environment manager, optionally on one row to fill in. */
  onManageEnvironment?: (focus?: HttpEnvironmentFocus) => void;
  /** Filled by the editor with the handler that turns a value picked in the response tree into a capture rule. */
  captureTargetRef?: React.MutableRefObject<HttpCaptureTarget | null>;
  /** The response the preview shows; it answers the Tests tab. */
  response?: HttpResponseV1;
  /** Whether `response` is the newest one, the only one that suggests checks. */
  latestResponse?: boolean;
  /** Changes between `response` and the stored snapshot, when there is one. */
  snapshotChanges?: number;
  /** Offline queue state for this request; absent where sends never queue. */
  queue?: HttpSendQueue;
}

const NO_ENVIRONMENTS: ReadonlyArray<HttpEnvironmentV1> = [];

export function HttpRequestEditor({
  request,
  onPatch,
  onSend,
  onStop,
  isExecuting,
  environments = NO_ENVIRONMENTS,
  activeEnvironmentId = null,
  onManageEnvironment,
  captureTargetRef,
  response,
  latestResponse = true,
  snapshotChanges,
  queue,
}: HttpRequestEditorProps) {
  const { t } = useTranslation();
  const sendCombo = useShortcutLabel('run-toggle');

  // Local draft state. Auto-save debounce flushes to the store via
  // `onPatch` after `AUTO_SAVE_DEBOUNCE_MS` of quiet. Local state
  // avoids per-keystroke store writes (which would re-render the
  // request list among other things).
  const [url, setUrl] = useState<string>(request.url);
  const [method, setMethod] = useState<HttpMethod>(request.method);
  const [transport, setTransport] = useState<HttpTransportKind>(request.transport ?? 'http');
  const [headers, setHeaders] = useState<HttpRequestHeader[]>(request.headers);
  const [body, setBody] = useState<HttpRequestBody | undefined>(request.body);
  // Params seed from the persisted `queryParams` when present, else
  // derive from the URL (back-compat: pre-feature requests carry their
  // params only in the URL string).
  const [params, setParams] = useState<HttpQueryParam[]>(
    request.queryParams ?? urlToParams(request.url)
  );
  const [auth, setAuth] = useState<HttpRequestAuth | undefined>(request.auth);
  const [captures, setCaptures] = useState<HttpCaptureRule[]>(request.captures ?? []);
  const [assertions, setAssertions] = useState<HttpAssertion[]>(request.assertions ?? []);
  const [builderTab, setBuilderTab] = useState<HttpRequestBuilderTab>('params');

  // The active environment, resolved from props.
  const activeEnv = useMemo<HttpEnvironmentV1 | null>(
    () => environments.find(e => e.id === activeEnvironmentId) ?? null,
    [environments, activeEnvironmentId]
  );
  // Collection and request variables join the environment.

  // A LIVE request snapshot for the
  // resolution preview, rebuilt from the in-editor draft state on every
  // keystroke (the persisted `request` lags behind the 500 ms debounce).
  const previewRequest = useMemo<HttpRequestV1>(
    () => ({
      ...request,
      transport,
      method,
      url,
      headers,
      queryParams: params,
      ...(auth ? { auth } : {}),
      body: body ?? { kind: 'none' },
    }),
    [request, transport, method, url, headers, params, auth, body]
  );
  const { env: scopedEnv, sources, tags, check, deferred } = useScopedEnvironment(previewRequest, activeEnv);
  const envColor = environmentColor(activeEnv);
  const tint = envColor ? ENVIRONMENT_TINTS[envColor] : undefined;
  const [openTag, setOpenTag] = useState<string | null>(null);

  // Debounced auto-save. One timer covers all fields so a
  // rapid edit across URL + params + headers + body settles to a
  // single patch.
  //
  // The pending patch carries the id of the request it was
  // typed into (`pendingTargetIdRef`), captured at schedule time. A
  // flush always targets that captured id, never the (possibly
  // already-switched) active request, so an edit to request A can
  // never leak onto request B when the user switches inside the 500 ms
  // quiet window. `latestOnPatchRef` keeps the flush wired to the
  // current callback identity without re-arming the timer.
  const patchTimerRef = useRef<number | null>(null);
  const pendingPatchRef = useRef<Partial<HttpRequestV1> | null>(null);
  const pendingTargetIdRef = useRef<string | null>(null);
  const latestOnPatchRef = useRef(onPatch);
  useEffect(() => {
    latestOnPatchRef.current = onPatch;
  }, [onPatch]);

  // Flush any pending debounced patch to the request it was typed
  // into. Stable identity (no deps) so the unmount / switch effects
  // can call it without re-arming on every render.
  const flushPendingPatch = useCallback(() => {
    if (patchTimerRef.current !== null) {
      window.clearTimeout(patchTimerRef.current);
      patchTimerRef.current = null;
    }
    const pendingPatch = pendingPatchRef.current;
    const targetId = pendingTargetIdRef.current;
    pendingPatchRef.current = null;
    pendingTargetIdRef.current = null;
    if (pendingPatch && targetId !== null) {
      latestOnPatchRef.current(targetId, pendingPatch);
    }
  }, []);

  // Sync local state when the active request switches (different id).
  // Flush the previous request's pending edit FIRST so it lands on the
  // entry it was typed into before we overwrite the draft with the
  // newly-active request.
  const lastRequestIdRef = useRef<string>(request.id);
  useEffect(() => {
    if (lastRequestIdRef.current === request.id) return;
    flushPendingPatch();
    lastRequestIdRef.current = request.id;
    setUrl(request.url);
    setMethod(request.method);
    setTransport(request.transport ?? 'http');
    setHeaders(request.headers);
    setBody(request.body);
    setParams(request.queryParams ?? urlToParams(request.url));
    setAuth(request.auth);
    setCaptures(request.captures ?? []);
    setAssertions(request.assertions ?? []);
  }, [
    request.id,
    request.url,
    request.method,
    request.transport,
    request.headers,
    request.body,
    request.queryParams,
    request.auth,
    request.captures,
    request.assertions,
    flushPendingPatch,
  ]);

  const pushBodyTooLargeNotice = useCallback(() => {
    useUIStore.getState().pushStatusNotice({
      tone: 'warning',
      messageKey: 'httpWorkspace.editor.body.tooLarge',
    });
  }, []);

  const bodyExceedsCap = useCallback(
    (content: string): boolean => utf8ByteLength(content) > MAX_REQUEST_BODY_BYTES,
    []
  );

  const buildDraftPatch = useCallback(
    (patch: Partial<HttpRequestV1> = {}): Partial<HttpRequestV1> => ({
      method: patch.method ?? method,
      transport: patch.transport ?? transport,
      url: patch.url ?? url,
      headers: patch.headers ?? headers,
      queryParams: patch.queryParams ?? params,
      auth: patch.auth ?? auth,
      body: patch.body ?? body ?? { kind: 'none' },
      // Carry through the list fields (captures/assertions) when the
      // caller is editing them — the debounced patch is a full snapshot,
      // and omitting these dropped every capture/assertion edit before it
      // reached the store.
      ...(patch.captures !== undefined ? { captures: patch.captures } : {}),
      ...(patch.assertions !== undefined ? { assertions: patch.assertions } : {}),
    }),
    [transport, method, url, headers, params, auth, body]
  );

  const scheduleAutoSave = useCallback(
    (patch: Partial<HttpRequestV1>) => {
      const fullPatch = buildDraftPatch(patch);
      // A capture or assertion edit still waiting on the debounce must
      // survive a later edit to another field of the same request.
      const pending = pendingTargetIdRef.current === request.id ? pendingPatchRef.current : null;
      pendingPatchRef.current = {
        ...(pending?.captures !== undefined ? { captures: pending.captures } : {}),
        ...(pending?.assertions !== undefined ? { assertions: pending.assertions } : {}),
        ...fullPatch,
      };
      // Capture the id of the request being edited NOW. The flush reads
      // this captured id, so a switch before the timer fires cannot
      // redirect the patch onto the newly-active request.
      pendingTargetIdRef.current = request.id;
      if (patchTimerRef.current !== null) {
        window.clearTimeout(patchTimerRef.current);
      }
      patchTimerRef.current = window.setTimeout(() => {
        flushPendingPatch();
      }, AUTO_SAVE_DEBOUNCE_MS);
    },
    [buildDraftPatch, flushPendingPatch, request.id]
  );

  const buildDraftRequest = useCallback((): HttpRequestV1 => {
    return {
      ...request,
      transport,
      method,
      url,
      headers,
      queryParams: params,
      ...(auth ? { auth } : {}),
      body: body ?? { kind: 'none' },
      captures,
      assertions,
    };
  }, [request, transport, method, url, headers, params, auth, body, captures, assertions]);

  const flushDraftBeforeSend = useCallback((): HttpRequestV1 | null => {
    const draft = buildDraftRequest();
    const content = draft.body?.kind !== 'none' ? (draft.body?.content ?? '') : '';
    if (content.length > 0 && bodyExceedsCap(content)) {
      pushBodyTooLargeNotice();
      return null;
    }
    // Drop any pending debounced patch (its content is subsumed by the
    // synchronous flush below) and persist the draft straight to the
    // request being sent.
    if (patchTimerRef.current !== null) {
      window.clearTimeout(patchTimerRef.current);
      patchTimerRef.current = null;
    }
    pendingPatchRef.current = null;
    pendingTargetIdRef.current = null;
    onPatch(request.id, {
      transport: draft.transport,
      method: draft.method,
      url: draft.url,
      headers: draft.headers,
      queryParams: draft.queryParams,
      ...(draft.auth ? { auth: draft.auth } : {}),
      body: draft.body,
      captures: draft.captures,
      assertions: draft.assertions,
    });
    return draft;
  }, [buildDraftRequest, bodyExceedsCap, onPatch, pushBodyTooLargeNotice, request.id]);

  const urlState = useMemo(() => httpUrlState(url, transport, scopedEnv, deferred.send), [url, transport, scopedEnv, deferred.send]);
  const missingTag = !urlState.ok && urlState.reason === 'unresolved' ? tags.find((tag) => tag.key === urlState.key) : undefined;
  const urlFix = useMemo(() => {
    if (!activeEnv || urlState.ok || urlState.reason !== 'unresolved') return undefined;
    const rows = rowsFromOtherEnvironments(findUnresolvedVariables(previewRequest, scopedEnv), environments, activeEnv.id);
    if (rows.length === 0) return undefined;
    return {
      envName: activeEnv.name || t('httpWorkspace.environment.unnamed'),
      onAdd: () => {
        useWorkspaceToolStore.getState().updateEnvironmentVariables(activeEnv.id, (variables) => [...variables, ...rows]);
        const secret = rows.find((row) => row.secret);
        if (secret) onManageEnvironment?.({ environmentId: activeEnv.id, variableId: secret.id });
      },
    };
  }, [activeEnv, urlState, previewRequest, scopedEnv, environments, t, onManageEnvironment]);
  const chainUrlOk = useMemo(() => httpUrlState(url, transport, scopedEnv, deferred.chain).ok, [url, transport, scopedEnv, deferred.chain]);
  const sendCurrentDraft = useCallback(
    (options?: HttpSendOptions) => {
      if (isExecuting || !(options?.forceChain ? chainUrlOk : urlState.ok)) return;
      const draft = flushDraftBeforeSend();
      if (!draft) return;
      if (options) onSend(draft, options);
      else onSend(draft);
    },
    [flushDraftBeforeSend, isExecuting, onSend, urlState.ok, chainUrlOk]
  );
  useWorkspaceRunTarget('http', () => sendCurrentDraft());

  // Copy as cURL — build a shell command from the resolved draft (URL
  // incl. params, composed headers incl. injected auth, body) and copy
  // it. A one-shot notice confirms / surfaces a clipboard failure.
  //
  // When an environment is active, feed the
  // curl builder a request whose NON-secret vars are resolved (so the
  // printed command is runnable) but whose SECRET vars stay as their
  // `{{key}}` placeholder (no clipboard leak). With no env active, the
  // raw draft is printed verbatim — the "clipboard is the user's own
  // surface" philosophy still holds for manually-typed values; env
  // secrets are the documented exception.
  // Copy the request as a snippet in the chosen format. `'curl'` uses the
  // shell builder; the others go through the code generators. Secret env
  // vars are masked to `{{key}}` (never resolved into the clipboard) for
  // every format, identically to the cURL path.
  const maskedDraft = useCallback(() => (scopedEnv ? maskSecretsForCapsule(buildDraftRequest(), scopedEnv) : buildDraftRequest()), [buildDraftRequest, scopedEnv]);
  const copyAs = useCallback(
    async (format: HttpCopyFormat) => {
      const masked = maskedDraft();
      const snippet =
        format === 'curl' ? buildCurlCommand(masked) : generateHttpCode(masked, format);
      const ok = await writeToClipboard(snippet);
      useUIStore.getState().pushStatusNotice({
        tone: ok ? 'success' : 'warning',
        messageKey: ok
          ? 'httpWorkspace.editor.copyCurl.copied'
          : 'httpWorkspace.editor.copyCurl.failed',
      });
    },
    [maskedDraft]
  );
  const copyDisabled = url.trim().length === 0 || transport !== 'http';
  const copyItems = useHttpCopyAsItems({ disabled: copyDisabled, onCopy: copyAs, maskedRequest: maskedDraft });

  // Flush on unmount so an edit typed <500 ms before the editor
  // unmounts (tab close, panel teardown) still lands on its request.
  useEffect(() => () => flushPendingPatch(), [flushPendingPatch]);

  // Cmd/Ctrl+Enter sends; stopped here so the global run toggle stays out.
  const handleKeyDown = useCallback(
    (event: React.KeyboardEvent) => {
      if (event.key !== 'Enter' || !(event.metaKey || event.ctrlKey)) return;
      event.preventDefault();
      event.stopPropagation();
      sendCurrentDraft();
    },
    [sendCurrentDraft]
  );

  // Edit the URL bar directly. Re-seed the Params table from the new
  // query string so the two views stay coherent (URL → params).
  const handleUrlChange = useCallback(
    (nextUrl: string) => {
      setUrl(nextUrl);
      // Preserve disabled ("commented out") param rows: they are not in
      // the URL, so a plain urlToParams() would drop them on the first
      // keystroke.
      const nextParams = reconcileParamsWithUrl(nextUrl, params);
      setParams(nextParams);
      scheduleAutoSave({ url: nextUrl, queryParams: nextParams });
    },
    [params, scheduleAutoSave]
  );

  // Edit a param row. Rebuild the URL from the rows so the URL bar
  // reflects the change (params → URL).
  const applyParams = useCallback(
    (nextParams: HttpQueryParam[]) => {
      const nextUrl = paramsToUrl(url, nextParams);
      setParams(nextParams);
      setUrl(nextUrl);
      scheduleAutoSave({ url: nextUrl, queryParams: nextParams });
    },
    [url, scheduleAutoSave]
  );

  const handleAddParam = useCallback(() => {
    applyParams([...params, { key: '', value: '', enabled: true }]);
  }, [params, applyParams]);

  const handleUpdateParam = useCallback(
    (index: number, patch: Partial<HttpQueryParam>) => {
      const next = params.slice();
      const current = next[index];
      if (!current) return;
      next[index] = { ...current, ...patch };
      applyParams(next);
    },
    [params, applyParams]
  );

  const handleRemoveParam = useCallback(
    (index: number) => {
      applyParams(params.filter((_, i) => i !== index));
    },
    [params, applyParams]
  );

  // Capture rules (request chaining). Local-state + debounced patch,
  // mirroring the params/headers pattern.
  const applyCaptures = useCallback(
    (nextCaptures: HttpCaptureRule[]) => {
      setCaptures(nextCaptures);
      scheduleAutoSave({ captures: nextCaptures });
    },
    [scheduleAutoSave]
  );

  const handleAddCapture = useCallback(() => {
    applyCaptures([...captures, createBlankCaptureRule()]);
  }, [captures, applyCaptures]);

  const openCaptureTab = useCallback(() => setBuilderTab('capture'), []);
  const envKeys = useMemo(() => new Set(activeEnv?.variables.map(variable => variable.key) ?? []), [activeEnv]);
  useHttpTreeCapture(captureTargetRef, captures, applyCaptures, openCaptureTab, envKeys);

  const handleUpdateCapture = useCallback(
    (index: number, patch: Partial<HttpCaptureRule>) => {
      const next = captures.slice();
      const current = next[index];
      if (!current) return;
      next[index] = { ...current, ...patch };
      applyCaptures(next);
    },
    [captures, applyCaptures]
  );

  const handleRemoveCapture = useCallback(
    (index: number) => {
      applyCaptures(captures.filter((_, i) => i !== index));
    },
    [captures, applyCaptures]
  );

  // Response assertions. Same local-state + debounced-patch
  // pattern as captures.
  const applyAssertions = useCallback(
    (nextAssertions: HttpAssertion[]) => {
      setAssertions(nextAssertions);
      scheduleAutoSave({ assertions: nextAssertions });
    },
    [scheduleAutoSave]
  );

  const { tests, held } = useHttpTestAnswers({ assertions, applyAssertions, response, latest: latestResponse, visible: builderTab === 'assert', snapshotChanges, request: previewRequest, env: scopedEnv, sources, environmentName: activeEnv?.name });
  const handleAddAssertion = useCallback(() => {
    applyAssertions([...assertions, createBlankAssertion()]);
  }, [assertions, applyAssertions]);

  const handleUpdateAssertion = useCallback(
    (index: number, patch: Partial<HttpAssertion>) => {
      const next = assertions.slice();
      const current = next[index];
      if (!current) return;
      next[index] = { ...current, ...patch };
      applyAssertions(next);
    },
    [assertions, applyAssertions]
  );

  const handleRemoveAssertion = useCallback(
    (index: number) => {
      applyAssertions(assertions.filter((_, i) => i !== index));
    },
    [assertions, applyAssertions]
  );

  const handleAuthChange = useCallback(
    (nextAuth: HttpRequestAuth) => {
      setAuth(nextAuth);
      scheduleAutoSave({ auth: nextAuth });
    },
    [scheduleAutoSave]
  );

  // cURL paste import. Listens on the URL input only.
  const handleUrlPaste = useCallback(
    (event: React.ClipboardEvent<HTMLInputElement>) => {
      const pasted = event.clipboardData.getData('text');
      if (!pasted || !/^\s*curl(?:\s|\\)/i.test(pasted)) return;
      const result = buildHttpRequestFromCurl(pasted);
      if (!result.ok) return;
      event.preventDefault();
      if (result.fileBodyRejected) {
        useUIStore.getState().pushStatusNotice({
          tone: 'warning',
          messageKey: 'httpWorkspace.curlImport.fileBodyUnsupported',
        });
        return;
      }
      const parsed = result.request;
      const parsedBody = parsed.body?.content ?? '';
      if (parsedBody.length > 0 && bodyExceedsCap(parsedBody)) {
        pushBodyTooLargeNotice();
        return;
      }
      // Offer the import via a one-shot notice so the user can
      // confirm. The action populates the editor + auto-saves.
      const hasWarnings = result.droppedFlags.length > 0;
      useUIStore.getState().pushStatusNotice({
        tone: hasWarnings ? 'warning' : 'info',
        messageKey: hasWarnings
          ? 'httpWorkspace.curlImport.offerWithWarnings'
          : 'httpWorkspace.curlImport.offer',
        ...(hasWarnings ? { values: { flags: result.droppedFlags.join(', ') } } : {}),
        actions: [
          {
            labelKey: 'httpWorkspace.curlImport.accept',
            onClick: () => {
              const importedParams = urlToParams(parsed.url);
              setMethod(parsed.method);
              setUrl(parsed.url);
              setParams(importedParams);
              if (parsed.headers.length > 0) setHeaders(parsed.headers);
              if (parsed.body) setBody(parsed.body);
              onPatch(request.id, {
                method: parsed.method,
                url: parsed.url,
                queryParams: importedParams,
                ...(parsed.headers.length > 0 ? { headers: parsed.headers } : {}),
                ...(parsed.body ? { body: parsed.body } : {}),
              });
            },
          },
        ],
      });
    },
    [bodyExceedsCap, onPatch, pushBodyTooLargeNotice, request.id]
  );

  const handleAddHeader = useCallback(() => {
    const next: HttpRequestHeader[] = [...headers, { name: '', value: '', enabled: true }];
    setHeaders(next);
    scheduleAutoSave({ headers: next });
  }, [headers, scheduleAutoSave]);

  const handleUpdateHeader = useCallback(
    (index: number, patch: Partial<HttpRequestHeader>) => {
      const next = headers.slice();
      const current = next[index];
      if (!current) return;
      next[index] = { ...current, ...patch };
      setHeaders(next);
      scheduleAutoSave({ headers: next });
    },
    [headers, scheduleAutoSave]
  );

  const handleRemoveHeader = useCallback(
    (index: number) => {
      const next = headers.filter((_, i) => i !== index);
      setHeaders(next);
      scheduleAutoSave({ headers: next });
    },
    [headers, scheduleAutoSave]
  );

  const handleBodyKindChange = useCallback(
    (kind: HttpRequestBodyKind) => {
      const next: HttpRequestBody = {
        kind,
        ...(kind !== 'none' ? { content: body?.content ?? '' } : {}),
      };
      setBody(next);
      scheduleAutoSave({ body: next });
    },
    [body?.content, scheduleAutoSave]
  );

  const handleBodyContentChange = useCallback(
    (content: string) => {
      if (bodyExceedsCap(content)) {
        pushBodyTooLargeNotice();
        return;
      }
      const next: HttpRequestBody = {
        kind: body?.kind ?? 'none',
        content,
      };
      setBody(next);
      scheduleAutoSave({ body: next });
    },
    [body?.kind, bodyExceedsCap, pushBodyTooLargeNotice, scheduleAutoSave]
  );

  return (
    <div
      data-testid="http-request-editor"
      onKeyDown={handleKeyDown}
      className="flex h-full min-w-0 flex-col gap-2 overflow-hidden p-3"
    >
      {/* Method + URL row */}
      <div className="flex shrink-0 items-center gap-2">
        <HttpTransportSelect
          value={transport}
          onChange={next => {
            setTransport(next);
            const nextMethod: HttpMethod = next === 'http' ? method : 'GET';
            if (next !== 'http') setMethod('GET');
            scheduleAutoSave({ transport: next, method: nextMethod });
          }}
        />
        <label className="sr-only" htmlFor="http-request-method">
          {t('httpWorkspace.editor.method.label')}
        </label>
        <select
          id="http-request-method"
          data-testid="http-request-editor-method"
          value={method}
          disabled={transport !== 'http'}
          onChange={event => {
            const next = event.target.value as HttpMethod;
            setMethod(next);
            scheduleAutoSave({ method: next });
          }}
          className="h-8 shrink-0 rounded-md border border-border bg-bg-panel px-2 font-mono text-body-sm font-semibold tabular-nums text-fg-base focus:border-border-strong focus:outline-none"
        >
          {HTTP_METHODS.map(m => (
            <option key={m} value={m}>
              {m}
            </option>
          ))}
        </select>
        <HttpUrlField
          value={url}
          sources={check.sources}
          placeholder={t(
            transport === 'websocket'
              ? 'httpWorkspace.editor.url.websocketPlaceholder'
              : transport === 'sse'
                ? 'httpWorkspace.editor.url.ssePlaceholder'
                : 'httpWorkspace.editor.url.placeholder'
          )}
          ariaLabel={t('httpWorkspace.editor.url.ariaLabel')}
          {...(urlState.ok ? {} : { describedBy: URL_HINT_ID })}
          onChange={handleUrlChange}
          onPaste={handleUrlPaste}
          {...(tags.length > 0 ? { chain: { tags, openTag, onOpenTag: setOpenTag } } : {})}
        />
        <CommandBarSlot slot="verb">
          <HttpSendButton
            isExecuting={isExecuting}
            disabled={!urlState.ok}
            {...(urlState.ok ? {} : { describedBy: URL_HINT_ID })}
            combo={sendCombo}
            {...(queue ? { queue } : {})}
            onSend={() => sendCurrentDraft()}
            {...(onStop ? { onStop } : {})}
            {...(tint ? { tint } : {})}
            copyItems={copyItems}
            copyDisabled={copyDisabled}
          />
        </CommandBarSlot>
      </div>

      {urlState.ok ? null : (
        <HttpUrlHint
          state={urlState}
          transport={transport}
          hasEnvironment={activeEnv !== null}
          {...(urlFix ? { fix: urlFix } : {})}
          {...(missingTag ? { chainSource: chainSourceLabel(missingTag.sourceId) } : {})}
        />
      )}

      {/* Resolution preview beneath the
          URL. Resolved URL (secrets masked) + variable-state chips. */}
      <HttpEnvironmentPreview
        request={previewRequest}
        env={scopedEnv}
        sources={sources}
        {...(tags.length > 0 ? { chainKeys: new Set(tags.map((tag) => tag.key)), openTag, onOpenTag: (key: string) => setOpenTag(key || null) } : {})}
      />
      {tags.length > 0 ? (
        <HttpChainSection
          request={previewRequest}
          tags={tags}
          secretKeys={new Set(scopedEnv?.variables.filter((row) => row.secret).map((row) => row.key))}
          openKey={openTag}
          onClose={() => setOpenTag(null)}
          onRun={() => sendCurrentDraft({ forceChain: true })}
        />
      ) : null}

      <HttpRequestBuilderTabs
        method={method}
        transport={transport}
        activeTab={builderTab}
        onSelectTab={setBuilderTab}
        params={params}
        onAddParam={handleAddParam}
        onUpdateParam={handleUpdateParam}
        onRemoveParam={handleRemoveParam}
        auth={auth}
        onAuthChange={handleAuthChange}
        headers={headers}
        onAddHeader={handleAddHeader}
        onUpdateHeader={handleUpdateHeader}
        onRemoveHeader={handleRemoveHeader}
        body={body}
        onBodyKindChange={handleBodyKindChange}
        onBodyContentChange={handleBodyContentChange}
        captures={captures}
        onAddCapture={handleAddCapture}
        onUpdateCapture={handleUpdateCapture}
        onRemoveCapture={handleRemoveCapture}
        assertions={assertions}
        onAddAssertion={handleAddAssertion}
        onUpdateAssertion={handleUpdateAssertion}
        onRemoveAssertion={handleRemoveAssertion}
        variables={{
          rows: request.variables ?? [],
          onUpdate: (updater) => useWorkspaceToolStore.getState().updateRequestVariables(request.id, updater),
        }}
        {...(tint ? { tint } : {})}
        tests={tests}
        {...(held ? { held } : {})}
      />
    </div>
  );
}
