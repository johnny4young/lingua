import { ipcRenderer } from 'electron';
import {
  onMessagePortClose,
  type JsSandboxCommand,
  type JsSandboxWorkerEvent,
} from '../shared/jsSandbox';
import { typedSend } from './ipcTyped';

let activePort: MessagePort | null = null;
let disposePortClose: (() => void) | null = null;
const workers = new Map<string, Worker>();
let reportedBusy = false;

function notifyActivity(): void {
  const busy = workers.size > 0;
  if (busy === reportedBusy) return;
  reportedBusy = busy;
  typedSend('js-runner:activity', { activeRuns: workers.size });
}

function terminateAllWorkers(): void {
  for (const worker of workers.values()) {
    try {
      worker.terminate();
    } catch {
      /* ignore termination errors on dead worker */
    }
  }
  workers.clear();
  notifyActivity();
}

function postEvent(port: MessagePort, event: JsSandboxWorkerEvent): void {
  if (port !== activePort) return;
  try {
    port.postMessage(event);
  } catch {
    /* ignore closed port */
  }
}

function terminateWorkerForRun(runId: string): void {
  const existing = workers.get(runId);
  if (!existing) return;
  workers.delete(runId);
  try {
    existing.terminate();
  } catch {
    /* ignore termination errors */
  }
  notifyActivity();
}

ipcRenderer.on('js-runner:attach-port', (event, rawConfig: { workerUrl?: unknown } | undefined) => {
  const port = event.ports[0];
  const workerUrl = typeof rawConfig?.workerUrl === 'string' ? rawConfig.workerUrl : '';
  if (!port || !workerUrl) return;

  const previousPort = activePort;
  if (disposePortClose) {
    disposePortClose();
    disposePortClose = null;
  }
  terminateAllWorkers();
  activePort = port;
  if (previousPort && previousPort !== port) {
    try {
      previousPort.close();
    } catch {
      /* ignore already-closed port */
    }
  }

  port.onmessage = (msgEvent: MessageEvent<unknown>) => {
    if (port !== activePort) return;
    const command = msgEvent.data as JsSandboxCommand | null;
    if (!command || typeof command !== 'object' || typeof command.runId !== 'string') return;

    switch (command.kind) {
      case 'start': {
        terminateWorkerForRun(command.runId);
        let worker: Worker;
        try {
          worker = new Worker(workerUrl, { type: 'module' });
        } catch (error) {
          postEvent(port, {
            kind: 'worker-error',
            runId: command.runId,
            message: error instanceof Error ? error.message : 'Failed to start JS worker',
          });
          return;
        }
        workers.set(command.runId, worker);
        notifyActivity();

        worker.addEventListener('message', (workerEvent: MessageEvent<unknown>) => {
          if (workers.get(command.runId) !== worker) return;
          if (port !== activePort) {
            terminateWorkerForRun(command.runId);
            return;
          }
          const data = workerEvent.data;
          postEvent(port, {
            kind: 'worker-message',
            runId: command.runId,
            data,
          });
          if (
            typeof data === 'object' &&
            data !== null &&
            (data as { type?: unknown }).type === 'done'
          ) {
            terminateWorkerForRun(command.runId);
          }
        });

        worker.addEventListener('error', (errorEvent: ErrorEvent) => {
          if (workers.get(command.runId) !== worker) return;
          terminateWorkerForRun(command.runId);
          postEvent(port, {
            kind: 'worker-error',
            runId: command.runId,
            message: errorEvent.message || 'Worker error',
          });
        });

        worker.addEventListener('messageerror', () => {
          if (workers.get(command.runId) !== worker) return;
          terminateWorkerForRun(command.runId);
          postEvent(port, {
            kind: 'worker-error',
            runId: command.runId,
            message: 'Failed to deserialize worker message',
          });
        });

        try {
          worker.postMessage(command.payload);
        } catch (error) {
          terminateWorkerForRun(command.runId);
          postEvent(port, {
            kind: 'worker-error',
            runId: command.runId,
            message: error instanceof Error ? error.message : 'Failed to post payload to worker',
          });
        }
        break;
      }
      case 'post': {
        const worker = workers.get(command.runId);
        if (!worker) return;
        try {
          worker.postMessage(command.payload);
        } catch {
          /* ignore if worker already terminated */
        }
        break;
      }
      case 'stop': {
        terminateWorkerForRun(command.runId);
        break;
      }
    }
  };

  port.onmessageerror = () => {
    if (port !== activePort) return;
  };

  disposePortClose = onMessagePortClose(port, () => {
    if (port !== activePort) return;
    activePort = null;
    disposePortClose = null;
    terminateAllWorkers();
  });

  port.start();
  postEvent(port, { kind: 'ready' });
});
