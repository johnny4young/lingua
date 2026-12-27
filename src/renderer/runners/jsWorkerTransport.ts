import type { JsSandboxProcessGoneEvent } from '../../shared/jsSandbox';
import type { WorkerResponse } from '../types/execution';
import type { JsSandboxClient } from './jsSandboxClient';

export interface JsWorkerTransport {
  postMessage: (message: unknown) => void;
  addEventListener: {
    (type: 'message', listener: (event: MessageEvent<WorkerResponse>) => void): void;
    (type: 'error', listener: (event: { message?: string }) => void): void;
  };
  terminate: () => void;
  onProcessGone?: (handler: (event: JsSandboxProcessGoneEvent) => void) => () => void;
}

export function createInProcessJsWorkerTransport(): JsWorkerTransport {
  const worker = new Worker(new URL('../workers/js-worker.ts', import.meta.url), {
    type: 'module',
  });
  return {
    postMessage: (message) => worker.postMessage(message),
    addEventListener: ((type: 'message' | 'error', listener: EventListener) => {
      worker.addEventListener(type, listener);
    }) as JsWorkerTransport['addEventListener'],
    terminate: () => worker.terminate(),
  };
}

export function createIsolatedJsWorkerTransport(
  port: MessagePort,
  client: JsSandboxClient,
  runId: string
): JsWorkerTransport {
  const messageListeners = new Set<(event: MessageEvent<WorkerResponse>) => void>();
  const errorListeners = new Set<(event: { message?: string }) => void>();
  const goneListeners = new Set<(event: JsSandboxProcessGoneEvent) => void>();
  let started = false;
  let closed = false;

  client.registerRun(runId, port, {
    onMessage: (data) => {
      if (closed) return;
      const event = { data } as MessageEvent<WorkerResponse>;
      for (const listener of messageListeners) listener(event);
    },
    onError: (message) => {
      if (closed) return;
      for (const listener of errorListeners) listener({ message });
    },
    onProcessGone: (event) => {
      if (closed) return;
      closed = true;
      for (const listener of goneListeners) listener(event);
      messageListeners.clear();
      errorListeners.clear();
      goneListeners.clear();
    },
  });

  return {
    postMessage(message: unknown) {
      if (closed) return;
      if (!started) {
        started = true;
        client.startRun(runId, message);
      } else {
        client.postToRun(runId, message);
      }
    },
    addEventListener: ((
      type: 'message' | 'error',
      listener:
        | ((event: MessageEvent<WorkerResponse>) => void)
        | ((event: { message?: string }) => void)
    ) => {
      if (type === 'message') {
        messageListeners.add(listener as (event: MessageEvent<WorkerResponse>) => void);
      } else {
        errorListeners.add(listener as (event: { message?: string }) => void);
      }
    }) as JsWorkerTransport['addEventListener'],
    terminate() {
      if (closed) return;
      closed = true;
      client.stopRun(runId, true);
      messageListeners.clear();
      errorListeners.clear();
      goneListeners.clear();
    },
    onProcessGone(handler) {
      goneListeners.add(handler);
      return () => {
        goneListeners.delete(handler);
      };
    },
  };
}
