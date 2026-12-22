/**
 * Non-persisted HTTP workspace runner controller.
 *
 * Keeps in-flight request, chain, pipeline, live SSE/WebSocket preview, and
 * environment-manager focus state at module scope so tab switches and panel
 * unmounts never strand execution or read stale React closures.
 */

import i18next from 'i18next';
import { create } from 'zustand';
import '../../i18n/httpBuilderCatalog';
import { getBundledAppInfo } from '../../../shared/appInfo';
import {
  chainedOrigin,
  chainOrder,
  chainPasses,
  chainTags,
  latestFor,
  requestLabel,
  sourceNeedsSend,
} from '../../../shared/httpChain';
import {
  collectSecretKeys,
  collectSecretResolvedValues,
  findResolvedVariables,
  findUnresolvedVariables,
  interpolateRequest,
  looksSecret,
  looksSecretValue,
  maskSecretsForCapsule,
  maskSecretValuesInResponse,
} from '../../../shared/httpEnvironment';
import { markSecretCaptures } from '../../../shared/httpPersistedSecrets';
import type {
  HttpPipelineRunSnapshot,
  HttpPipelineStepResult,
  HttpPipelineV1,
} from '../../../shared/httpPipeline';
import { applyCaptureRules } from '../../../shared/httpWorkspaceCaptures';
import { composeRequestHeaders, redactResponseHeaders } from '../../../shared/httpWorkspaceHeaders';
import type { HttpRequestV1, HttpResponseV1 } from '../../../shared/httpWorkspaceSchema';
import { trackHttpRequestExecuted } from '../../hooks/httpWorkspaceTelemetry';
import { executeHttpRequest } from '../../runtime/httpClient';
import { buildHttpResponseCapsule } from '../../runtime/httpResponseCapsule';
import { announce } from '../../stores/announcerStore';
import { HTTP_WORKSPACE_TAB_ID } from '../../stores/editorTabUtils';
import { useExecutionHistoryStore } from '../../stores/executionHistoryStore';
import { sendsByItselfOnline } from '../../stores/httpOfflineQueueStore';
import { useSettingsStore } from '../../stores/settingsStore';
import { recordTabLastAnswer } from '../../stores/tabLastAnswer';
import { useUIStore } from '../../stores/uiStore';
import { useWorkspaceToolStore } from '../../stores/workspaceToolStore';
import { appPlatform } from '../../utils/appPlatform';
import { readPipelineStep, type HttpSent } from './httpPipelineReport';
import {
  rowsFromOtherEnvironments,
  scopedEnvironmentFor,
  type HttpEnvironmentFocus,
  type HttpSendOptions,
} from './httpScopes';

interface HttpRunView {
  /** The request whose chain is sending its sources, or null. */
  chainRunningFor: string | null;
  pipelineRun: HttpPipelineRunSnapshot | null;
  /** The stream in flight, already masked. */
  livePreview: { requestId: string; response: HttpResponseV1 } | null;
  /** Row the environment manager should open on; the mounted panel clears it once handled. */
  managerFocus: HttpEnvironmentFocus | null;
}

const IDLE_VIEW: HttpRunView = {
  chainRunningFor: null,
  pipelineRun: null,
  livePreview: null,
  managerFocus: null,
};

/** What the panel renders of the active run. In memory only. */
export const useHttpRunStore = create<HttpRunView>(() => IDLE_VIEW);

// Control state no component renders.
const httpRunState: {
  runEpoch: number;
  abort: AbortController | null;
  pipelineRunning: boolean;
  pipelineCancelled: boolean;
  chainLock: boolean;
  chainCancelled: boolean;
  confirm: ((send: boolean) => void) | null;
} = {
  runEpoch: 0,
  abort: null,
  pipelineRunning: false,
  pipelineCancelled: false,
  chainLock: false,
  chainCancelled: false,
  confirm: null,
};

export function isHttpRunActive(): boolean {
  return httpRunState.abort !== null || httpRunState.chainLock || httpRunState.pipelineRunning;
}

const runWaiters = new Set<() => void>();

/** Resolves when a request, chain or pipeline ends, or Stop is pressed. Another may be running by then, so check again. */
export function nextHttpRunEnd(): Promise<void> {
  return new Promise((resolve) => {
    runWaiters.add(resolve);
  });
}

function wakeRunWaiters(): void {
  for (const wake of runWaiters) wake();
  runWaiters.clear();
}

// Upserts captures into the environment the request was sent with, and drops them when another one is active by now.
// A variable that looks like a credential is created secret.
function applyCapturesToActiveEnvironment(
  writes: ReadonlyArray<{ targetVariable: string; value: string }>,
  sentWith: string | null,
  // A chain reads its tags from the response, so its sources need neither notice.
  quiet = false
): void {
  if (writes.length === 0) return;
  const store = useWorkspaceToolStore.getState();
  const envId = store.activeEnvironmentId;
  if (envId !== sentWith) {
    // A chain stops here and says so itself.
    if (httpRunState.chainLock) return;
    useUIStore.getState().pushStatusNotice({
      tone: 'warning',
      messageKey: 'httpWorkspace.capture.environmentChanged',
    });
    return;
  }
  if (envId === null) {
    if (quiet) return;
    useUIStore.getState().pushStatusNotice({
      tone: 'warning',
      messageKey: 'httpWorkspace.capture.noEnvironment',
    });
    return;
  }
  store.updateEnvironmentVariables(envId, (variables) => {
    const next = variables.slice();
    for (const write of writes) {
      const idx = next.findIndex((v) => v.key === write.targetVariable);
      if (idx >= 0) {
        next[idx] = { ...next[idx]!, value: write.value };
      } else {
        next.push({
          id: crypto.randomUUID(),
          key: write.targetVariable,
          value: write.value,
          secret: looksSecret(write.targetVariable) || looksSecretValue(write.value),
        });
      }
    }
    return next;
  });
  if (quiet) return;
  const envName = store.environments.find((e) => e.id === envId)?.name ?? '';
  useUIStore.getState().pushStatusNotice({
    tone: 'success',
    messageKey: 'httpWorkspace.capture.applied',
    values: { count: writes.length, env: envName },
  });
}

/** What a request resolves to right now, and a key that changes when anything it would send does. */
function resolveForSend(request: HttpRequestV1) {
  const active = useWorkspaceToolStore.getState().getActiveEnvironment() ?? null;
  const env = scopedEnvironmentFor(request, active);
  const sent = interpolateRequest(request, env);
  // Only what goes out counts: a disabled header or a GET body can change without changing the send.
  const body = request.transport === 'websocket' || !sendsByItselfOnline(request.method) ? sent.body : undefined;
  return { env, key: JSON.stringify([active?.id, sent.url, composeRequestHeaders(sent), body]) };
}

// Pauses a send whose scheme or host comes from a value the chain just captured, until the user confirms the host.
// Says why when the send does not go ahead.
async function confirmOrigin(request: HttpRequestV1, fresh: ReadonlySet<string>): Promise<boolean> {
  const epoch = httpRunState.runEpoch;
  const asked = resolveForSend(request);
  const origin = chainedOrigin(request.url, asked.env, fresh);
  if (origin === null) return true;
  const approved = await new Promise<boolean>((resolve) => {
    let settled = false;
    const settle = (send: boolean) => {
      if (settled) return;
      settled = true;
      if (httpRunState.confirm === settle) httpRunState.confirm = null;
      resolve(send);
    };
    httpRunState.confirm = settle;
    useUIStore.getState().pushStatusNotice({
      tone: 'warning',
      messageKey: 'httpWorkspace.chain.confirm',
      values: { name: requestLabel(request), origin },
      sticky: true,
      actions: [{ labelKey: 'httpWorkspace.chain.confirmSend', onClick: () => settle(true) }],
      // The CTA dismisses the notice before its click runs; every other close cancels.
      onDismiss: (mode) => {
        if (mode !== 'cta') settle(false);
      },
    });
  });
  if (httpRunState.runEpoch !== epoch) return false;
  // The send resolves the request again, so an approval holds only while that gives what the notice was about.
  if (approved && resolveForSend(request).key === asked.key) return true;
  useUIStore.getState().pushStatusNotice({
    tone: approved ? 'error' : 'info',
    messageKey: 'httpWorkspace.chain.stopped',
    values: {
      name: requestLabel(request),
      status: i18next.t(approved ? 'httpWorkspace.chain.changed' : 'httpWorkspace.chain.cancelled'),
    },
  });
  return false;
}

// Sends the sources a request's chain tags need first, in dependency order,
// and stops on a cycle or on any response outside 2xx.
async function sendChain(
  target: HttpRequestV1,
  options: HttpSendOptions | undefined
): Promise<ReadonlySet<string> | null> {
  const requests = useWorkspaceToolStore
    .getState()
    .requests.map((request) => (request.id === target.id ? target : request));
  const byId = new Map(requests.map((request) => [request.id, request]));
  const stop = (messageKey: string, values: Record<string, string>, tone: 'error' | 'info' = 'error') => {
    useUIStore.getState().pushStatusNotice({ tone, messageKey, values });
    return null;
  };
  // Variables the sources sent so far just captured.
  const fresh = new Set<string>();
  const { order, cycle, tooLong } = chainOrder(target.id, requests);
  if (cycle) return stop('httpWorkspace.chain.cycle', { name: requestLabel(target) });
  if (tooLong) return stop('httpWorkspace.chain.tooLong', { name: requestLabel(target) });
  const force = options?.forceChain === true;
  const environmentId = useWorkspaceToolStore.getState().activeEnvironmentId;
  const latest = (id: string) =>
    latestFor(useWorkspaceToolStore.getState().responsesByRequestId, id, environmentId);
  const needed = new Set<string>();
  const mark = (request: HttpRequestV1): void => {
    for (const tag of chainTags(request, requests)) {
      if (needed.has(tag.sourceId) || !(force || sourceNeedsSend(tag, latest(tag.sourceId), Date.now()))) {
        continue;
      }
      needed.add(tag.sourceId);
      const source = byId.get(tag.sourceId);
      if (source) mark(source);
    }
  };
  mark(target);
  for (const id of order) {
    const source = byId.get(id);
    if (!needed.has(id) || !source) continue;
    if ((source.transport ?? 'http') !== 'http') {
      return stop('httpWorkspace.chain.liveSource', { name: requestLabel(source) });
    }
    if (!(await confirmOrigin(source, fresh))) return null;
    const response = (await sendHttpRequest(source, { ...options, skipChain: true }))?.response;
    // No response, or Stop while it was being recorded, means the user stopped the chain.
    if (!response || httpRunState.chainCancelled) {
      return stop(
        'httpWorkspace.chain.stopped',
        { name: requestLabel(source), status: i18next.t('httpWorkspace.chain.cancelled') },
        'info'
      );
    }
    // The next request would go out with another environment's values and credentials.
    if (useWorkspaceToolStore.getState().activeEnvironmentId !== environmentId) {
      return stop('httpWorkspace.chain.stopped', {
        name: requestLabel(source),
        status: i18next.t('httpWorkspace.chain.changed'),
      });
    }
    const status = String(response.status || response.kind);
    if (!chainPasses(response)) {
      return stop('httpWorkspace.chain.stopped', { name: requestLabel(source), status });
    }
    for (const capture of source.captures ?? []) {
      if (capture.enabled && capture.targetVariable.trim()) {
        fresh.add(capture.targetVariable.trim());
      }
    }
  }
  return fresh;
}

// No resolved secret may reach a recorded, shared or displayed surface: only `outbound` carries one,
// echoed values are masked before recording, and the capsule keeps `{{key}}` tokens.
export async function sendHttpRequest(
  requestToSend: HttpRequestV1,
  options?: HttpSendOptions
): Promise<HttpSent | null> {
  if (useWorkspaceToolStore.getState().executingRequestId === requestToSend.id) {
    return null;
  }
  if (!options?.skipChain) {
    // One chain at a time: a second click while sources go out is ignored.
    if (httpRunState.chainLock) return null;
    const epoch = httpRunState.runEpoch;
    httpRunState.chainLock = true;
    httpRunState.chainCancelled = false;
    useHttpRunStore.setState({ chainRunningFor: requestToSend.id });
    try {
      const fresh = await sendChain(requestToSend, options);
      if (httpRunState.runEpoch !== epoch || !fresh) return null;
      if (!(await confirmOrigin(requestToSend, fresh))) return null;
      if (httpRunState.runEpoch !== epoch || httpRunState.chainCancelled) return null;
    } finally {
      if (httpRunState.runEpoch === epoch) {
        httpRunState.chainLock = false;
        useHttpRunStore.setState({ chainRunningFor: null });
        wakeRunWaiters();
      }
    }
    // Something else may have started this request while its sources went out.
    if (useWorkspaceToolStore.getState().executingRequestId === requestToSend.id) return null;
  }

  const tools = useWorkspaceToolStore.getState();
  const activeEnv = tools.getActiveEnvironment() ?? null;
  const env = scopedEnvironmentFor(requestToSend, activeEnv);

  const unresolved = findUnresolvedVariables(requestToSend, env);
  if (unresolved.length > 0) {
    const fix = activeEnv
      ? rowsFromOtherEnvironments(unresolved, tools.environments, activeEnv.id)
      : [];
    useUIStore.getState().pushStatusNotice({
      tone: 'error',
      messageKey: 'httpWorkspace.environment.unresolved.body',
      values: {
        count: unresolved.length,
        names: unresolved.join(', '),
      },
      ...(activeEnv && fix.length > 0
        ? {
            actions: [
              {
                labelKey: 'httpWorkspace.environment.unresolved.addTo',
                labelValues: {
                  env: activeEnv.name || i18next.t('httpWorkspace.environment.unnamed'),
                },
                onClick: () => {
                  useWorkspaceToolStore
                    .getState()
                    .updateEnvironmentVariables(activeEnv.id, (variables) => [...variables, ...fix]);
                  const secret = fix.find((row) => row.secret);
                  if (secret) {
                    useHttpRunStore.setState({
                      managerFocus: { environmentId: activeEnv.id, variableId: secret.id },
                    });
                  }
                },
              },
            ],
          }
        : {}),
    });
    return null;
  }

  // Supersede only now: a send blocked above must leave the running
  // request's controller alone, or it could never clear its busy state.
  httpRunState.abort?.abort('superseded');
  const controller = new AbortController();
  httpRunState.abort = controller;
  useHttpRunStore.setState({ livePreview: null });
  useWorkspaceToolStore.getState().setExecutingRequestId(requestToSend.id);

  try {
    const outbound = interpolateRequest(requestToSend, env);
    const secretValues = collectSecretResolvedValues(env);
    // Read at send time: a pipeline step must see settings changed since the run started.
    const {
      sensitiveHttpHeaders: sendSensitiveHeaders,
      httpAllowPrivateHosts: allowPrivateHosts,
    } = useSettingsStore.getState();
    const received = await executeHttpRequest(outbound, {
      userSensitiveHeaders: sendSensitiveHeaders,
      allowPrivateHosts,
      signal: controller.signal,
      runId: crypto.randomUUID(),
      onProgress: (progress) => {
        // A stopped or superseded stream must not write over the current one.
        if (controller.signal.aborted) return;
        const preview: HttpResponseV1 = {
          version: 1,
          transport: requestToSend.transport === 'websocket' ? 'websocket' : 'sse',
          kind: 'success',
          status: progress.opened ? (requestToSend.transport === 'websocket' ? 101 : 200) : 0,
          statusText: progress.opened
            ? requestToSend.transport === 'websocket'
              ? 'Switching Protocols'
              : 'Streaming'
            : '',
          url: requestToSend.url,
          finalUrl: requestToSend.url,
          headers: [],
          body: progress.body,
          contentType:
            requestToSend.transport === 'websocket'
              ? 'application/websocket'
              : 'text/event-stream',
          sizeBytes: progress.sizeBytes,
          durationMs: 0,
          tooLarge: false,
          redactedHeaders: [],
          recordedAt: new Date().toISOString(),
          messageCount: progress.messageCount,
        };
        useHttpRunStore.setState({
          livePreview: {
            requestId: requestToSend.id,
            response: maskSecretValuesInResponse(preview, secretValues),
          },
        });
      },
    });
    // Stopped or superseded: keep the previous response and record nothing.
    if (controller.signal.aborted) {
      if (controller.signal.reason === 'superseded') options?.onSuperseded?.();
      return null;
    }

    // Names marked sensitive during the send count too; names removed during it still do.
    const sensitiveHeaders = [
      ...new Set([...sendSensitiveHeaders, ...useSettingsStore.getState().sensitiveHttpHeaders]),
    ];
    const raw = { ...received, ...redactResponseHeaders(received.headers, sensitiveHeaders) };
    const masked = maskSecretValuesInResponse(raw, secretValues);
    const response = activeEnv ? { ...masked, environmentId: activeEnv.id } : masked;
    useHttpRunStore.setState({ livePreview: null });
    useWorkspaceToolStore.getState().recordResponse(requestToSend.id, response);

    // From `raw`: a value captured for the first time is not a known secret yet, and the environment needs it unmasked.
    const captures = applyCaptureRules(raw, requestToSend.captures ?? []);
    if (response.kind === 'success') {
      applyCapturesToActiveEnvironment(captures, activeEnv?.id ?? null, options?.skipChain === true);
    }
    const resolvedCount = findResolvedVariables(requestToSend, env).length;
    trackHttpRequestExecuted(requestToSend.method, response, resolvedCount);

    // 4xx/5xx are real responses, so announce their status; some servers omit statusText.
    if (response.status > 0) {
      announce(
        response.statusText.trim()
          ? i18next.t('httpWorkspace.run.announce', {
              status: response.status,
              statusText: response.statusText,
            })
          : i18next.t('httpWorkspace.run.announceStatus', { status: response.status })
      );
    } else {
      announce(i18next.t('httpWorkspace.run.announceError'));
    }

    // A token this response introduced was not a known secret when it was masked.
    const secretKeys = collectSecretKeys(env);
    const marked = markSecretCaptures(captures, secretKeys);
    const answered = maskSecretValuesInResponse(
      response,
      marked.flatMap((write) => (write.secret ? [write.value] : []))
    );
    let capsule;
    try {
      const appInfo = getBundledAppInfo();
      const platform = appPlatform();
      const capsuleSafe = maskSecretsForCapsule(requestToSend, env);
      capsule = await buildHttpResponseCapsule({
        appVersion: appInfo.version,
        requestName: requestToSend.name,
        request: capsuleSafe,
        response: answered,
        platform,
        userSensitiveHeaders: sensitiveHeaders,
      });
    } catch {
      capsule = undefined;
    }
    void recordTabLastAnswer(HTTP_WORKSPACE_TAB_ID, ({ httpLastAnswer }, ranAt) =>
      httpLastAnswer(answered, requestToSend.method, ranAt, activeEnv?.name)
    );
    useExecutionHistoryStore.getState().record({
      language: 'http',
      status: response.kind === 'success' ? 'ok' : 'error',
      durationMs: response.durationMs,
      ...(capsule !== undefined ? { lastCapsule: capsule } : {}),
      ...(response.kind === 'success'
        ? {
            summary: {
              kind: 'http' as const,
              method: requestToSend.method,
              status: response.status,
              statusText: response.statusText,
              bytes: response.sizeBytes,
            },
          }
        : {}),
    });
    // Readers see the recorded response, so its captures come from it; a variable this send made secret stays secret.
    const keysAfterSend = new Set([
      ...secretKeys,
      ...marked.flatMap((write) => (write.secret ? [write.targetVariable] : [])),
    ]);
    return {
      response,
      captures: markSecretCaptures(
        applyCaptureRules(response, requestToSend.captures ?? []),
        keysAfterSend
      ),
    };
  } catch (err) {
    // `executeHttpRequest` always settles; this catch is defensive.
    useUIStore.getState().pushStatusNotice({
      tone: 'error',
      messageKey: 'httpWorkspace.response.error.network',
      detail: err instanceof Error ? err.message : String(err ?? 'unknown'),
    });
    return null;
  } finally {
    // A superseding send already installed its own controller and id.
    if (httpRunState.abort === controller) {
      httpRunState.abort = null;
      useWorkspaceToolStore.getState().setExecutingRequestId(null);
      wakeRunWaiters();
    }
  }
}

/** Cancels the run in flight. Leaves the previous response on screen; the aborted send skips recording. */
export function stopHttpExecution(): void {
  httpRunState.pipelineCancelled = true;
  httpRunState.chainCancelled = true;
  if (httpRunState.confirm) {
    httpRunState.confirm(false);
    const ui = useUIStore.getState();
    if (ui.statusNotice?.messageKey === 'httpWorkspace.chain.confirm') {
      ui.dismissStatusNotice('manual');
    } else if (
      ui.statusNoticeQueue.some((notice) => notice.messageKey === 'httpWorkspace.chain.confirm')
    ) {
      useUIStore.setState((state) => ({
        statusNoticeQueue: state.statusNoticeQueue.filter(
          (notice) => notice.messageKey !== 'httpWorkspace.chain.confirm'
        ),
      }));
    }
  }
  httpRunState.abort?.abort('cancelled');
  useHttpRunStore.setState({ livePreview: null });
  wakeRunWaiters();
}

export async function runHttpPipeline(pipeline: HttpPipelineV1): Promise<void> {
  // The rendered phase updates too late to reject a second click in the same turn.
  if (httpRunState.pipelineRunning) return;
  const epoch = httpRunState.runEpoch;
  httpRunState.pipelineRunning = true;
  httpRunState.pipelineCancelled = false;
  const startedAt = new Date().toISOString();
  const environmentId = useWorkspaceToolStore.getState().activeEnvironmentId;
  const enabledSteps = pipeline.steps.filter((step) => step.enabled);
  const results: HttpPipelineStepResult[] = [];
  const publish = (phase: HttpPipelineRunSnapshot['phase'], activeStepId?: string): void => {
    if (httpRunState.runEpoch !== epoch) return;
    useHttpRunStore.setState({
      pipelineRun: {
        pipelineId: pipeline.id,
        startedAt,
        ...(phase !== 'running' ? { finishedAt: new Date().toISOString() } : {}),
        phase,
        ...(activeStepId ? { activeStepId } : {}),
        results: [...results],
      },
    });
  };
  try {
    publish('running', enabledSteps[0]?.id);
    for (const [index, step] of enabledSteps.entries()) {
      if (httpRunState.runEpoch !== epoch) return;
      const environmentChanged = useWorkspaceToolStore.getState().activeEnvironmentId !== environmentId;
      if (environmentChanged && !httpRunState.pipelineCancelled) {
        useUIStore.getState().pushStatusNotice({
          tone: 'error',
          messageKey: 'httpWorkspace.pipeline.environmentChanged',
        });
      }
      if (httpRunState.pipelineCancelled || environmentChanged) {
        for (const remaining of enabledSteps.slice(index)) {
          results.push({
            stepId: remaining.id,
            requestId: remaining.requestId,
            status: 'skipped',
            message: 'cancelled',
          });
        }
        publish('cancelled');
        return;
      }
      publish('running', step.id);
      const request = useWorkspaceToolStore.getState().getRequest(step.requestId);
      if (!request || (request.transport ?? 'http') !== 'http') {
        results.push({
          stepId: step.id,
          requestId: step.requestId,
          status: 'failed',
          message: request ? 'live-transport' : 'missing-request',
        });
      } else {
        // Explicit pipelines keep their own order, so their steps never run tag chains.
        const sent = await sendHttpRequest(request, { skipChain: true });
        if (httpRunState.runEpoch !== epoch) return;
        if (!sent) {
          if (httpRunState.pipelineCancelled) {
            results.push({
              stepId: step.id,
              requestId: step.requestId,
              status: 'skipped',
              message: 'cancelled',
            });
            for (const remaining of enabledSteps.slice(index + 1)) {
              results.push({
                stepId: remaining.id,
                requestId: remaining.requestId,
                status: 'skipped',
                message: 'cancelled',
              });
            }
            publish('cancelled');
            return;
          }
          results.push({
            stepId: step.id,
            requestId: step.requestId,
            status: 'failed',
            message: 'no-response',
          });
        } else {
          // A pending snapshot diff fails the step like a failed assertion.
          const { passed, assertionFailures, report } = readPipelineStep(request, sent);
          results.push({
            stepId: step.id,
            requestId: step.requestId,
            status: passed ? 'passed' : 'failed',
            responseKind: sent.response.kind,
            httpStatus: sent.response.status,
            assertionFailures,
            report,
          });
        }
      }
      const failed = results.at(-1)?.status === 'failed';
      if (failed && pipeline.stopOnFailure) {
        for (const remaining of enabledSteps.slice(index + 1)) {
          results.push({
            stepId: remaining.id,
            requestId: remaining.requestId,
            status: 'skipped',
            message: 'stopped-on-failure',
          });
        }
        publish('failed');
        return;
      }
    }
    publish(results.some((result) => result.status === 'failed') ? 'failed' : 'completed');
  } finally {
    if (httpRunState.runEpoch === epoch) {
      httpRunState.pipelineRunning = false;
      wakeRunWaiters();
    }
  }
}

/** Test seam: an aborted test must not poison later runs. */
export function _resetHttpRunStateForTests(): void {
  httpRunState.runEpoch += 1;
  httpRunState.pipelineCancelled = true;
  httpRunState.chainCancelled = true;
  const pendingConfirm = httpRunState.confirm;
  httpRunState.confirm = null;
  pendingConfirm?.(false);
  httpRunState.abort?.abort('reset');
  httpRunState.abort = null;
  httpRunState.pipelineRunning = false;
  httpRunState.chainLock = false;
  useHttpRunStore.setState(IDLE_VIEW);
  wakeRunWaiters();
}
