/**
 * Non-persisted HTTP workspace runner controller.
 *
 * Keeps in-flight request, chain, pipeline, live SSE/WebSocket preview, and
 * environment-manager focus state at module scope so tab switches and panel
 * unmounts never strand execution or read stale React closures.
 */

import i18next from 'i18next';
import { useSyncExternalStore } from 'react';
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
import type { HttpRequestV1, HttpResponseV1 } from '../../../shared/httpWorkspaceSchema';
import { trackHttpRequestExecuted } from '../../hooks/httpWorkspaceTelemetry';
import { executeHttpRequest } from '../../runtime/httpClient';
import { buildHttpResponseCapsule } from '../../runtime/httpResponseCapsule';
import { announce } from '../../stores/announcerStore';
import { HTTP_WORKSPACE_TAB_ID } from '../../stores/editorTabUtils';
import { useExecutionHistoryStore } from '../../stores/executionHistoryStore';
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

export interface HttpLivePreview {
  readonly requestId: string;
  readonly response: HttpResponseV1;
}

export interface HttpManagerRequest {
  readonly focus: HttpEnvironmentFocus | null;
  readonly nonce: number;
}

const httpRunState: {
  runEpoch: number;
  abort: AbortController | null;
  pipelineRunning: boolean;
  pipelineCancelled: boolean;
  pipelineRun: HttpPipelineRunSnapshot | null;
  chainLock: boolean;
  chainCancelled: boolean;
  chainRunningFor: string | null;
  confirm: ((send: boolean) => void) | null;
  livePreview: HttpLivePreview | null;
  managerRequest: HttpManagerRequest | null;
  managerNonce: number;
} = {
  runEpoch: 0,
  abort: null,
  pipelineRunning: false,
  pipelineCancelled: false,
  pipelineRun: null,
  chainLock: false,
  chainCancelled: false,
  chainRunningFor: null,
  confirm: null,
  livePreview: null,
  managerRequest: null,
  managerNonce: 0,
};

type VoidListener = () => void;

const chainListeners = new Set<VoidListener>();
const pipelineListeners = new Set<VoidListener>();
const livePreviewListeners = new Set<VoidListener>();
const managerRequestListeners = new Set<VoidListener>();
const offlineDrainStoppers = new Set<VoidListener>();

export function registerOfflineDrainStopper(stopDrain: VoidListener): () => void {
  offlineDrainStoppers.add(stopDrain);
  return () => {
    offlineDrainStoppers.delete(stopDrain);
  };
}

function notifyListeners(listeners: ReadonlySet<VoidListener>): void {
  for (const listener of listeners) listener();
}

function subscribeSet(listeners: Set<VoidListener>, listener: VoidListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function setSharedChainRunningFor(id: string | null): void {
  if (httpRunState.chainRunningFor === id) return;
  httpRunState.chainRunningFor = id;
  notifyListeners(chainListeners);
}

function setSharedPipelineRun(run: HttpPipelineRunSnapshot | null): void {
  if (httpRunState.pipelineRun === run) return;
  httpRunState.pipelineRun = run;
  notifyListeners(pipelineListeners);
}

function setSharedLivePreview(preview: HttpLivePreview | null): void {
  if (httpRunState.livePreview === preview) return;
  httpRunState.livePreview = preview;
  notifyListeners(livePreviewListeners);
}

function setSharedManagerRequest(request: HttpManagerRequest | null): void {
  if (httpRunState.managerRequest === request) return;
  httpRunState.managerRequest = request;
  notifyListeners(managerRequestListeners);
}

const subscribeChainRunningFor = (listener: VoidListener) => subscribeSet(chainListeners, listener);
const getChainRunningForSnapshot = (): string | null => httpRunState.chainRunningFor;

const subscribePipelineRun = (listener: VoidListener) => subscribeSet(pipelineListeners, listener);
const getPipelineRunSnapshot = (): HttpPipelineRunSnapshot | null => httpRunState.pipelineRun;

const subscribeLivePreview = (listener: VoidListener) =>
  subscribeSet(livePreviewListeners, listener);
const getLivePreviewSnapshot = (): HttpLivePreview | null => httpRunState.livePreview;

const subscribeManagerRequest = (listener: VoidListener) =>
  subscribeSet(managerRequestListeners, listener);
const getManagerRequestSnapshot = (): HttpManagerRequest | null => httpRunState.managerRequest;

export function useHttpChainRunningFor(): string | null {
  return useSyncExternalStore(subscribeChainRunningFor, getChainRunningForSnapshot);
}

export function useHttpPipelineRun(): HttpPipelineRunSnapshot | null {
  return useSyncExternalStore(subscribePipelineRun, getPipelineRunSnapshot);
}

export function useHttpLivePreview(): HttpLivePreview | null {
  return useSyncExternalStore(subscribeLivePreview, getLivePreviewSnapshot);
}

export function useHttpManagerRequest(): HttpManagerRequest | null {
  return useSyncExternalStore(subscribeManagerRequest, getManagerRequestSnapshot);
}

function requestOpenEnvironmentManager(focus: HttpEnvironmentFocus | null): void {
  httpRunState.managerNonce += 1;
  setSharedManagerRequest({ focus, nonce: httpRunState.managerNonce });
}

export function consumePendingManagerRequest(nonce: number): void {
  if (httpRunState.managerRequest?.nonce === nonce) {
    setSharedManagerRequest(null);
  }
}

/**
 * Apply resolved capture writes to the active environment via live store reads
 * so an environment switch during an in-flight request never writes stale state.
 */
function applyCapturesToActiveEnvironment(
  writes: ReadonlyArray<{ targetVariable: string; value: string }>,
  quiet = false
): void {
  if (writes.length === 0) return;
  const store = useWorkspaceToolStore.getState();
  const envId = store.activeEnvironmentId;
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

function confirmOrigin(request: HttpRequestV1, fresh: ReadonlySet<string>): Promise<boolean> {
  const env = scopedEnvironmentFor(
    request,
    useWorkspaceToolStore.getState().getActiveEnvironment() ?? null
  );
  const origin = chainedOrigin(request.url, env, fresh);
  if (origin === null) return Promise.resolve(true);
  return new Promise((resolve) => {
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
}

async function sendChain(
  target: HttpRequestV1,
  force: boolean,
  epoch: number
): Promise<ReadonlySet<string> | null> {
  const requests = useWorkspaceToolStore
    .getState()
    .requests.map((request) => (request.id === target.id ? target : request));
  const byId = new Map(requests.map((request) => [request.id, request]));
  const stop = (messageKey: string, values: Record<string, string>, tone: 'error' | 'info' = 'error') => {
    if (httpRunState.runEpoch !== epoch) return null;
    useUIStore.getState().pushStatusNotice({ tone, messageKey, values });
    return null;
  };
  const fresh = new Set<string>();
  const { order, cycle, tooLong } = chainOrder(target.id, requests);
  if (cycle) return stop('httpWorkspace.chain.cycle', { name: requestLabel(target) });
  if (tooLong) return stop('httpWorkspace.chain.tooLong', { name: requestLabel(target) });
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
    if (httpRunState.runEpoch !== epoch) return null;
    const source = byId.get(id);
    if (!needed.has(id) || !source) continue;
    if ((source.transport ?? 'http') !== 'http') {
      return stop('httpWorkspace.chain.liveSource', { name: requestLabel(source) });
    }
    if (!(await confirmOrigin(source, fresh))) {
      return stop(
        'httpWorkspace.chain.stopped',
        { name: requestLabel(source), status: i18next.t('httpWorkspace.chain.cancelled') },
        'info'
      );
    }
    if (httpRunState.runEpoch !== epoch) return null;
    const response = (await sendHttpRequest(source, { skipChain: true }))?.response;
    if (httpRunState.runEpoch !== epoch) return null;
    if (!response || httpRunState.chainCancelled) {
      return stop(
        'httpWorkspace.chain.stopped',
        { name: requestLabel(source), status: i18next.t('httpWorkspace.chain.cancelled') },
        'info'
      );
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

export async function sendHttpRequest(
  requestToSend: HttpRequestV1,
  options?: HttpSendOptions
): Promise<HttpSent | null> {
  if (useWorkspaceToolStore.getState().executingRequestId === requestToSend.id) {
    return null;
  }
  const epoch = httpRunState.runEpoch;
  if (!options?.skipChain) {
    if (httpRunState.chainLock) return null;
    httpRunState.chainLock = true;
    httpRunState.chainCancelled = false;
    setSharedChainRunningFor(requestToSend.id);
    try {
      const fresh = await sendChain(requestToSend, options?.forceChain === true, epoch);
      if (httpRunState.runEpoch !== epoch || !fresh) return null;
      if (!(await confirmOrigin(requestToSend, fresh))) {
        if (httpRunState.runEpoch !== epoch) return null;
        useUIStore.getState().pushStatusNotice({
          tone: 'info',
          messageKey: 'httpWorkspace.chain.stopped',
          values: {
            name: requestLabel(requestToSend),
            status: i18next.t('httpWorkspace.chain.cancelled'),
          },
        });
        return null;
      }
      if (httpRunState.runEpoch !== epoch || httpRunState.chainCancelled) return null;
    } finally {
      if (httpRunState.runEpoch === epoch) {
        httpRunState.chainLock = false;
        setSharedChainRunningFor(null);
      }
    }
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
                    requestOpenEnvironmentManager({
                      environmentId: activeEnv.id,
                      variableId: secret.id,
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

  // Supersede only after validation passes so blocked sends do not clobber an active run.
  httpRunState.abort?.abort('superseded');
  const controller = new AbortController();
  httpRunState.abort = controller;
  setSharedLivePreview(null);
  useWorkspaceToolStore.getState().setExecutingRequestId(requestToSend.id);

  try {
    const outbound = interpolateRequest(requestToSend, env);
    const secretValues = collectSecretResolvedValues(env);
    const {
      sensitiveHttpHeaders: sendSensitiveHeaders,
      httpAllowPrivateHosts: allowPrivateHosts,
    } = useSettingsStore.getState();
    const raw = await executeHttpRequest(outbound, {
      userSensitiveHeaders: sendSensitiveHeaders,
      allowPrivateHosts,
      signal: controller.signal,
      runId: crypto.randomUUID(),
      onProgress: (progress) => {
        if (httpRunState.abort !== controller || controller.signal.aborted) return;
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
        setSharedLivePreview({
          requestId: requestToSend.id,
          response: maskSecretValuesInResponse(preview, secretValues),
        });
      },
    });
    if (controller.signal.aborted) {
      return null;
    }

    const masked = maskSecretValuesInResponse(raw, secretValues);
    const response = activeEnv ? { ...masked, environmentId: activeEnv.id } : masked;
    if (httpRunState.abort === controller) {
      setSharedLivePreview(null);
    }
    useWorkspaceToolStore.getState().recordResponse(requestToSend.id, response);

    const captures = applyCaptureRules(raw, requestToSend.captures ?? []);
    if (response.kind === 'success') {
      applyCapturesToActiveEnvironment(captures, options?.skipChain === true);
    }
    const resolvedCount = findResolvedVariables(requestToSend, env).length;
    trackHttpRequestExecuted(requestToSend.method, response, resolvedCount);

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
      // Union send-time and current sensitive headers so removing one mid-flight never weakens redaction.
      const capsuleSensitiveHeaders = Array.from(
        new Set([
          ...sendSensitiveHeaders,
          ...useSettingsStore.getState().sensitiveHttpHeaders,
        ])
      );
      capsule = await buildHttpResponseCapsule({
        appVersion: appInfo.version,
        requestName: requestToSend.name,
        request: capsuleSafe,
        response: answered,
        platform,
        userSensitiveHeaders: capsuleSensitiveHeaders,
      });
    } catch {
      capsule = undefined;
    }
    if (httpRunState.runEpoch !== epoch) {
      return null;
    }
    if (!controller.signal.aborted && httpRunState.abort === controller) {
      void recordTabLastAnswer(HTTP_WORKSPACE_TAB_ID, ({ httpLastAnswer }, ranAt) =>
        httpLastAnswer(answered, requestToSend.method, ranAt, activeEnv?.name)
      );
    }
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
    if (controller.signal.aborted || httpRunState.runEpoch !== epoch) {
      return null;
    }
    useUIStore.getState().pushStatusNotice({
      tone: 'error',
      messageKey: 'httpWorkspace.response.error.network',
      detail: err instanceof Error ? err.message : String(err ?? 'unknown'),
    });
    return null;
  } finally {
    if (httpRunState.abort === controller) {
      httpRunState.abort = null;
      setSharedLivePreview(null);
      useWorkspaceToolStore.getState().setExecutingRequestId(null);
    }
  }
}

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
  for (const stopDrain of offlineDrainStoppers) stopDrain();
  setSharedLivePreview(null);
}

export async function runHttpPipeline(pipeline: HttpPipelineV1): Promise<void> {
  if (httpRunState.pipelineRunning) return;
  const epoch = httpRunState.runEpoch;
  httpRunState.pipelineRunning = true;
  httpRunState.pipelineCancelled = false;
  const startedAt = new Date().toISOString();
  const enabledSteps = pipeline.steps.filter((step) => step.enabled);
  const results: HttpPipelineStepResult[] = [];
  const publish = (phase: HttpPipelineRunSnapshot['phase'], activeStepId?: string): void => {
    if (httpRunState.runEpoch !== epoch) return;
    setSharedPipelineRun({
      pipelineId: pipeline.id,
      startedAt,
      ...(phase !== 'running' ? { finishedAt: new Date().toISOString() } : {}),
      phase,
      ...(activeStepId ? { activeStepId } : {}),
      results: [...results],
    });
  };
  try {
    publish('running', enabledSteps[0]?.id);
    for (const [index, step] of enabledSteps.entries()) {
      if (httpRunState.runEpoch !== epoch) return;
      if (httpRunState.pipelineCancelled) {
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
          if (httpRunState.pipelineCancelled) {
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
    }
  }
}

/** Test seam — resets module-level run state between cases. */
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
  useWorkspaceToolStore.getState().setExecutingRequestId(null);
  setSharedChainRunningFor(null);
  setSharedPipelineRun(null);
  setSharedLivePreview(null);
  setSharedManagerRequest(null);
}
