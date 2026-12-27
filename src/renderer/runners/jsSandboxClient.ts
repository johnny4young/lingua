import {
  JS_SANDBOX_PORT_MESSAGE_TYPE,
  onMessagePortClose,
  type JsSandboxBridge,
  type JsSandboxCommand,
  type JsSandboxProcessGoneEvent,
  type JsSandboxWorkerEvent,
} from '../../shared/jsSandbox';

const BOOT_TIMEOUT_MS = 5_000;
const BOOT_FAILURE_COOLDOWN_MS = 30_000;
const CLOSE_GRACE_MS = 250;
const PROCESS_GONE_DRAIN_MS = 50;

type JsSandboxReadyResult = { ok: true; port: MessagePort } | { ok: false; error: string };

interface IsolatedRunCallbacks {
  onMessage: (data: unknown) => void;
  onError: (message: string) => void;
  onProcessGone: (event: JsSandboxProcessGoneEvent) => void;
}

interface ActiveRunEntry extends IsolatedRunCallbacks {
  readonly runId: string;
  port: MessagePort;
  initialPayload: unknown;
  started: boolean;
  receivedAnyMessage: boolean;
  evictionRetried: boolean;
}

export interface JsSandboxClient {
  ensureReady: () => Promise<JsSandboxReadyResult>;
  hasHadUnexpectedRunnerLoss: () => boolean;
  registerRun: (runId: string, port: MessagePort, callbacks: IsolatedRunCallbacks) => void;
  startRun: (runId: string, payload: unknown) => void;
  postToRun: (runId: string, payload: unknown) => void;
  stopRun: (runId: string, sendStopCommand?: boolean) => void;
  resetForTests: () => void;
}

function getBridge(): JsSandboxBridge | undefined {
  return typeof window !== 'undefined' ? window.lingua?.jsSandbox : undefined;
}

function createJsSandboxClient(): JsSandboxClient {
  let activePort: MessagePort | null = null;
  let inFlightReady: Promise<JsSandboxReadyResult> | null = null;
  let hadUnexpectedRunnerLossThisSession = false;
  let bootFailedUntil = 0;

  let boundBridge: JsSandboxBridge | null = null;
  let disposeBridgeListeners: (() => void) | null = null;
  let windowMessageListener: ((event: MessageEvent) => void) | null = null;

  const pendingHandshakes = new Map<string, (port: MessagePort) => void>();
  const abandonedHandshakes = new Set<string>();
  const runs = new Map<string, ActiveRunEntry>();
  const portCloseDisposers = new Map<MessagePort, () => void>();
  const closingPorts = new Map<MessagePort, ReturnType<typeof setTimeout>>();
  const drainingPorts = new Map<
    MessagePort,
    { event: JsSandboxProcessGoneEvent; timer: ReturnType<typeof setTimeout> }
  >();

  const ensureWindowMessageListener = (): void => {
    if (windowMessageListener || typeof window === 'undefined') return;
    windowMessageListener = (event: MessageEvent) => {
      if (event.source !== window || event.origin !== window.location.origin) return;
      const data = event.data as { type?: unknown; handshakeToken?: unknown } | null;
      if (!data || data.type !== JS_SANDBOX_PORT_MESSAGE_TYPE) return;
      if (typeof data.handshakeToken !== 'string') return;
      const port = event.ports[0];
      if (!port) return;
      const resolvePort = pendingHandshakes.get(data.handshakeToken);
      if (!resolvePort) {
        if (abandonedHandshakes.delete(data.handshakeToken)) {
          try {
            port.close();
          } catch {
            /* ignore */
          }
        }
        return;
      }
      pendingHandshakes.delete(data.handshakeToken);
      resolvePort(port);
    };
    window.addEventListener('message', windowMessageListener);
  };

  const cleanupPortCloseDisposer = (port: MessagePort): void => {
    const dispose = portCloseDisposers.get(port);
    if (!dispose) return;
    portCloseDisposers.delete(port);
    dispose();
  };

  const runsForPort = (port: MessagePort): ActiveRunEntry[] => {
    const matched: ActiveRunEntry[] = [];
    for (const run of runs.values()) {
      if (run.port === port) matched.push(run);
    }
    return matched;
  };

  const settleRunsForPort = (port: MessagePort, event: JsSandboxProcessGoneEvent): void => {
    const affected = runsForPort(port);
    for (const run of affected) {
      runs.delete(run.runId);
      run.onProcessGone(event);
    }
  };

  const handlePortMessage = (port: MessagePort, raw: unknown): void => {
    const event = raw as JsSandboxWorkerEvent | null;
    if (!event || typeof event !== 'object') return;
    if (event.kind === 'worker-message') {
      const run = runs.get(event.runId);
      if (!run || run.port !== port) return;
      run.receivedAnyMessage = true;
      run.onMessage(event.data);
      return;
    }
    if (event.kind === 'worker-error') {
      const run = runs.get(event.runId);
      if (!run || run.port !== port) return;
      run.receivedAnyMessage = true;
      runs.delete(event.runId);
      run.onError(event.message);
    }
  };

  const handlePortClose = (port: MessagePort): void => {
    cleanupPortCloseDisposer(port);
    if (port === activePort) {
      activePort = null;
    }

    const draining = drainingPorts.get(port);
    if (draining) {
      clearTimeout(draining.timer);
      drainingPorts.delete(port);
      settleRunsForPort(port, draining.event);
      return;
    }

    if (runsForPort(port).length === 0) return;

    const existingGrace = closingPorts.get(port);
    if (existingGrace !== undefined) clearTimeout(existingGrace);

    const timer = setTimeout(() => {
      closingPorts.delete(port);
      if (runsForPort(port).length === 0) return;
      hadUnexpectedRunnerLossThisSession = true;
      settleRunsForPort(port, { reason: 'crashed', exitCode: 0, outOfMemory: false });
    }, CLOSE_GRACE_MS);
    closingPorts.set(port, timer);
  };

  const handleProcessGone = (event: JsSandboxProcessGoneEvent): void => {
    if (closingPorts.size > 0) {
      const ports = [...closingPorts.entries()];
      closingPorts.clear();
      for (const [port, timer] of ports) {
        clearTimeout(timer);
        if (runsForPort(port).length > 0) {
          hadUnexpectedRunnerLossThisSession = true;
          settleRunsForPort(port, event);
        }
      }
      return;
    }

    const targetPort = activePort;
    if (!targetPort) return;
    activePort = null;

    if (runsForPort(targetPort).length === 0) {
      cleanupPortCloseDisposer(targetPort);
      return;
    }

    hadUnexpectedRunnerLossThisSession = true;
    const timer = setTimeout(() => {
      drainingPorts.delete(targetPort);
      cleanupPortCloseDisposer(targetPort);
      settleRunsForPort(targetPort, event);
    }, PROCESS_GONE_DRAIN_MS);
    drainingPorts.set(targetPort, { event, timer });
  };

  const handleEvicted = (): void => {
    const affectedPorts: MessagePort[] = [];
    if (closingPorts.size > 0) {
      for (const [port, timer] of closingPorts.entries()) {
        clearTimeout(timer);
        affectedPorts.push(port);
      }
      closingPorts.clear();
    } else if (activePort) {
      affectedPorts.push(activePort);
      activePort = null;
    }

    for (const port of affectedPorts) {
      cleanupPortCloseDisposer(port);
      const portRuns = runsForPort(port);
      for (const run of portRuns) {
        if (!run.receivedAnyMessage && !run.evictionRetried && run.started) {
          run.evictionRetried = true;
          void ensureReady().then((ready) => {
            if (runs.get(run.runId) !== run) return;
            if (!ready.ok) {
              runs.delete(run.runId);
              run.onProcessGone({ reason: 'crashed', exitCode: 0, outOfMemory: false });
              return;
            }
            run.port = ready.port;
            try {
              ready.port.postMessage({
                kind: 'start',
                runId: run.runId,
                payload: run.initialPayload,
              } satisfies JsSandboxCommand);
            } catch {
              runs.delete(run.runId);
              run.onProcessGone({ reason: 'crashed', exitCode: 0, outOfMemory: false });
            }
          });
        } else {
          runs.delete(run.runId);
          run.onProcessGone({ reason: 'crashed', exitCode: 0, outOfMemory: false });
        }
      }
    }
  };

  const ensureBridgeBound = (bridge: JsSandboxBridge): void => {
    if (boundBridge === bridge) return;
    disposeBridgeListeners?.();
    boundBridge = bridge;
    const offGone = bridge.onProcessGone(handleProcessGone);
    const offEvicted = bridge.onEvicted(handleEvicted);
    disposeBridgeListeners = () => {
      offGone();
      offEvicted();
    };
  };

  const installActivePort = (port: MessagePort): void => {
    if (activePort && activePort !== port) {
      cleanupPortCloseDisposer(activePort);
    }
    activePort = port;
    port.onmessage = (event: MessageEvent<unknown>) => handlePortMessage(port, event.data);
    port.onmessageerror = () => {
      if (port !== activePort) return;
    };
    const disposeClose = onMessagePortClose(port, () => handlePortClose(port));
    portCloseDisposers.set(port, disposeClose);
  };

  const attemptBoot = (bridge: JsSandboxBridge): Promise<JsSandboxReadyResult> => {
    ensureWindowMessageListener();
    const handshakeToken = crypto.randomUUID();

    return new Promise<JsSandboxReadyResult>((resolve) => {
      let settled = false;
      let receivedPort: MessagePort | null = null;
      let portReady = false;
      let ipcSucceeded = false;

      const finish = (result: JsSandboxReadyResult) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        pendingHandshakes.delete(handshakeToken);
        if (!result.ok && !receivedPort) {
          abandonedHandshakes.add(handshakeToken);
        }
        if (!result.ok && receivedPort && receivedPort !== activePort) {
          receivedPort.onmessage = null;
          try {
            receivedPort.close();
          } catch {
            /* ignore */
          }
        }
        resolve(result);
      };

      const maybeComplete = () => {
        if (settled || !ipcSucceeded || !portReady || !receivedPort) return;
        installActivePort(receivedPort);
        finish({ ok: true, port: receivedPort });
      };

      const timer = setTimeout(() => {
        finish({ ok: false, error: 'Timed out waiting for isolated JS runner' });
      }, BOOT_TIMEOUT_MS);

      pendingHandshakes.set(handshakeToken, (port) => {
        if (settled) {
          try {
            port.close();
          } catch {
            /* ignore */
          }
          return;
        }
        receivedPort = port;
        port.onmessage = (event: MessageEvent<unknown>) => {
          const payload = event.data as JsSandboxWorkerEvent | null;
          if (payload && typeof payload === 'object' && payload.kind === 'ready') {
            portReady = true;
            maybeComplete();
          }
        };
        port.start();
      });

      void bridge
        .ensureReady(handshakeToken)
        .then((res) => {
          if (!res.ok) {
            finish({ ok: false, error: res.error || 'Isolated JS runner unavailable' });
            return;
          }
          ipcSucceeded = true;
          maybeComplete();
        })
        .catch((error) => {
          finish({
            ok: false,
            error: error instanceof Error ? error.message : 'Isolated JS runner failed',
          });
        });
    });
  };

  const ensureReady = (): Promise<JsSandboxReadyResult> => {
    const bridge = getBridge();
    if (!bridge) {
      return Promise.resolve({ ok: false, error: 'Isolated JS sandbox unavailable' });
    }
    ensureBridgeBound(bridge);

    if (activePort) {
      return Promise.resolve({ ok: true, port: activePort });
    }
    if (!hadUnexpectedRunnerLossThisSession && Date.now() < bootFailedUntil) {
      return Promise.resolve({ ok: false, error: 'Cooldown active' });
    }
    if (inFlightReady) {
      return inFlightReady;
    }

    inFlightReady = (async (): Promise<JsSandboxReadyResult> => {
      const first = await attemptBoot(bridge);
      if (first.ok) {
        bootFailedUntil = 0;
        return first;
      }

      await bridge.restart().catch(() => {});
      const retry = await attemptBoot(bridge);
      if (retry.ok) {
        bootFailedUntil = 0;
        return retry;
      }

      if (!hadUnexpectedRunnerLossThisSession) {
        bootFailedUntil = Date.now() + BOOT_FAILURE_COOLDOWN_MS;
      }
      return retry;
    })().finally(() => {
      inFlightReady = null;
    });

    return inFlightReady;
  };

  return {
    ensureReady,
    hasHadUnexpectedRunnerLoss: () => hadUnexpectedRunnerLossThisSession,
    registerRun(runId, port, callbacks) {
      runs.set(runId, {
        runId,
        port,
        initialPayload: undefined,
        started: false,
        receivedAnyMessage: false,
        evictionRetried: false,
        ...callbacks,
      });
    },
    startRun(runId, payload) {
      const run = runs.get(runId);
      if (!run) return;
      run.initialPayload = payload;
      run.started = true;
      try {
        run.port.postMessage({ kind: 'start', runId, payload } satisfies JsSandboxCommand);
      } catch {
        runs.delete(runId);
        run.onProcessGone({ reason: 'crashed', exitCode: 0, outOfMemory: false });
      }
    },
    postToRun(runId, payload) {
      const run = runs.get(runId);
      if (!run) return;
      try {
        run.port.postMessage({ kind: 'post', runId, payload } satisfies JsSandboxCommand);
      } catch {
        /* port already closed; close/process-gone path handles settlement */
      }
    },
    stopRun(runId, sendStopCommand = true) {
      const run = runs.get(runId);
      if (!run) return;
      runs.delete(runId);
      if (sendStopCommand) {
        try {
          run.port.postMessage({ kind: 'stop', runId } satisfies JsSandboxCommand);
        } catch {
          /* ignore already-closed port */
        }
      }
    },
    resetForTests() {
      for (const timer of closingPorts.values()) clearTimeout(timer);
      closingPorts.clear();
      for (const entry of drainingPorts.values()) clearTimeout(entry.timer);
      drainingPorts.clear();
      for (const dispose of portCloseDisposers.values()) dispose();
      portCloseDisposers.clear();
      pendingHandshakes.clear();
      abandonedHandshakes.clear();
      runs.clear();
      activePort = null;
      inFlightReady = null;
      hadUnexpectedRunnerLossThisSession = false;
      bootFailedUntil = 0;
      disposeBridgeListeners?.();
      disposeBridgeListeners = null;
      boundBridge = null;
      if (windowMessageListener && typeof window !== 'undefined') {
        window.removeEventListener('message', windowMessageListener);
        windowMessageListener = null;
      }
    },
  };
}

export const jsSandboxClient = createJsSandboxClient();

export function __resetJsSandboxClientForTests(): void {
  jsSandboxClient.resetForTests();
}
