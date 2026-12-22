import { useCallback, useEffect, useRef } from 'react';
import { interpolateRequest } from '../../../shared/httpEnvironment';
import type { HttpRequestV1 } from '../../../shared/httpWorkspaceSchema';
import { useOnlineStatus } from '../../hooks/useOnlineStatus';
import { sendsByItselfOnline, useHttpOfflineQueue } from '../../stores/httpOfflineQueueStore';
import { useUIStore } from '../../stores/uiStore';
import { useWorkspaceToolStore } from '../../stores/workspaceToolStore';
import { isLocalNetworkHostname } from '../../utils/loopbackHost';
import type { HttpSendQueue } from './HttpSendButton';
import { scopedEnvironmentFor, type HttpSendOptions } from './httpScopes';
import { isHttpRunActive, nextHttpRunEnd, useHttpRunStore } from './httpWorkspaceRunner';

/** Whether an HTTP request needs the internet: false for local and private hosts, which answer offline too. */
function needsInternet(request: HttpRequestV1): boolean {
  if ((request.transport ?? 'http') !== 'http') return false;
  try {
    const env = scopedEnvironmentFor(request, useWorkspaceToolStore.getState().getActiveEnvironment() ?? null);
    return !isLocalNetworkHostname(new URL(interpolateRequest(request, env).url).hostname);
  } catch {
    return false;
  }
}

/** Leaves held entries for Send now: every one, or only the writes. */
function readyHeld(which: 'all' | 'writes'): void {
  const { queued, markReady } = useHttpOfflineQueue.getState();
  const { requests } = useWorkspaceToolStore.getState();
  const ids = Object.keys(queued).filter((id) => {
    if (queued[id]!.ready) return false;
    if (which === 'all') return true;
    const request = requests.find((candidate) => candidate.id === id);
    return request !== undefined && !sendsByItselfOnline(request.method);
  });
  if (ids.length === 0) return;
  for (const id of ids) markReady(id);
  const count = Object.values(useHttpOfflineQueue.getState().queued).filter((entry) => entry.ready).length;
  useUIStore.getState().pushStatusNotice({ tone: 'info', messageKey: 'httpWorkspace.offline.waiting', values: { count } });
}

/**
 * Sends from the editor, or holds them while the system is offline. When the
 * connection returns, held reads go out one at a time and held writes wait
 * for Send now. Pipelines call `send` directly and never queue.
 */
export function useHttpOfflineSend(send: (request: HttpRequestV1, options?: HttpSendOptions) => Promise<unknown>) {
  const online = useOnlineStatus();
  const queued = useHttpOfflineQueue((state) => state.queued);
  const willQueue = useCallback((request: HttpRequestV1) => !online && needsInternet(request), [online]);

  const sendFromEditor = useCallback(
    (request: HttpRequestV1, options?: HttpSendOptions) => {
      const queue = useHttpOfflineQueue.getState();
      if (queue.queued[request.id]?.ready === false && !online) return;
      if (!willQueue(request)) {
        // A running chain refuses other sends, so a held entry keeps its place.
        if (request.id in queue.queued && useHttpRunStore.getState().chainRunningFor !== null) return;
        queue.remove(request.id);
        void (options ? send(request, options) : send(request));
        return;
      }
      queue.enqueue(request.id, options?.forceChain);
      useUIStore.getState().pushStatusNotice({
        tone: 'info',
        messageKey: sendsByItselfOnline(request.method) ? 'httpWorkspace.offline.queuedRead' : 'httpWorkspace.offline.queuedWrite',
      });
    },
    [send, willQueue, online]
  );

  // Watches held entries, not the offline edge: the connection may have returned while the panel was closed.
  const held = useHttpOfflineQueue((state) => Object.values(state.queued).some((entry) => !entry.ready));
  const flushing = useRef(false);
  // Stop ends the replay: the reads not sent yet wait for Send now, like held writes.
  const stopped = useRef(false);
  // A drain outliving its panel must not take entries queued after the unmount.
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  // Writes never wait for a run: Send now is the user's to press.
  useEffect(() => {
    if (online) readyHeld('writes');
  }, [online, queued]);
  useEffect(() => {
    if (!online || !held || flushing.current) return;
    flushing.current = true;
    stopped.current = false;
    void (async () => {
      try {
        while (navigator.onLine && mounted.current) {
          if (stopped.current) {
            readyHeld('all');
            break;
          }
          // A held read can have become a write while this waited.
          readyHeld('writes');
          // Read the live queue each pass: entries can be queued or removed while a send is pending.
          const queue = useHttpOfflineQueue.getState();
          const requestId = Object.keys(queue.queued).find((id) => !queue.queued[id]!.ready);
          if (requestId === undefined) break;
          const request = useWorkspaceToolStore.getState().requests.find((candidate) => candidate.id === requestId);
          if (!request) {
            queue.remove(requestId);
          } else {
            // A send now would abort the run in flight or be refused by a chain; the entry stays queued until it can go out.
            if (isHttpRunActive()) {
              await nextHttpRunEnd();
              continue;
            }
            const forceChain = queue.queued[requestId]?.forceChain === true;
            queue.remove(requestId);
            // One at a time: a new send aborts the one in flight.
            try {
              // Whatever the user started instead goes first; the read takes its turn again after it.
              await send(request, {
                ...(forceChain ? { forceChain } : {}),
                onSuperseded: () => useHttpOfflineQueue.getState().enqueue(requestId, forceChain),
              });
            } catch {
              // A failed send must not strand the entries behind it.
            }
          }
        }
      } finally {
        flushing.current = false;
      }
    })();
  }, [online, held, send]);

  const queueFor = useCallback(
    (request: HttpRequestV1): HttpSendQueue => {
      const entry = queued[request.id];
      return {
        willQueue: willQueue(request),
        state: entry ? (entry.ready ? 'ready' : 'queued') : null,
        onRemove: () => useHttpOfflineQueue.getState().remove(request.id),
      };
    },
    [queued, willQueue]
  );

  const stopDrain = useCallback(() => {
    if (flushing.current) stopped.current = true;
  }, []);

  return { sendFromEditor, queueFor, stopDrain };
}
