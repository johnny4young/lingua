import { randomUUID } from 'node:crypto';
import type {
  LocalMcpApprovalCancelledEvent,
  LocalMcpApprovalPreview,
  LocalMcpApprovalRequest,
  LocalMcpCapsuleVerifyRequest,
  LocalMcpCapsuleVerifyResponse,
  LocalMcpDenialReason,
  LocalMcpOptInToolName,
} from '../shared/localMcp';

const MAX_CONCURRENT_PRIVILEGED_CALLS = 1;
const DEFAULT_APPROVAL_TIMEOUT_MS = 35_000;
const DEFAULT_OVERALL_DEADLINE_MS = 55_000;

export interface LocalMcpPrivilegedDenial {
  readonly ok: false;
  readonly denied: true;
  readonly reason: LocalMcpDenialReason;
  readonly tool: LocalMcpOptInToolName;
  readonly message: string;
}

export interface LocalMcpApprovedContext {
  readonly signal: AbortSignal;
  readonly remainingMs: () => number;
  readonly isWatchdogExpired: () => boolean;
  readonly executeCapsuleInRenderer: (
    request: LocalMcpCapsuleVerifyRequest
  ) => Promise<LocalMcpCapsuleVerifyResponse>;
}

export type LocalMcpPrivilegedCallResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly denial: LocalMcpPrivilegedDenial };

export interface CreateLocalMcpApprovalBrokerOptions {
  readonly ownerId: number;
  readonly approvalTimeoutMs?: number;
  readonly overallDeadlineMs?: number;
  readonly onApprovalRequest?: (request: LocalMcpApprovalRequest) => void;
  readonly onApprovalCancelled?: (event: LocalMcpApprovalCancelledEvent) => void;
  readonly onCapsuleVerifyRequest?: (request: LocalMcpCapsuleVerifyRequest) => void;
  readonly onCapsuleVerifyCancel?: (event: { readonly runId: string }) => void;
  readonly onRequestAttention?: () => void;
}

interface PendingApproval {
  readonly requestId: string;
  settled: boolean;
  resolve: (
    outcome: { kind: 'approved' } | { kind: 'denied'; reason: LocalMcpDenialReason }
  ) => void;
}

interface PendingVerify {
  readonly runId: string;
  readonly language: LocalMcpCapsuleVerifyRequest['language'];
  readonly startedAt: number;
  settled: boolean;
  resolve: (response: LocalMcpCapsuleVerifyResponse) => void;
}

interface ActiveCall {
  readonly callAbort: AbortController;
  pendingApproval: PendingApproval | null;
  pendingVerify: PendingVerify | null;
  watchdogExpired: boolean;
}

function denialMessage(reason: LocalMcpDenialReason): string {
  switch (reason) {
    case 'user-denied':
      return 'The user denied this request in Lingua.';
    case 'approval-timeout':
      return 'The in-app confirmation timed out before approval.';
    case 'cancelled':
      return 'The request was cancelled before completion.';
    case 'capability-disabled':
      return 'This opt-in MCP capability is disabled for the active server.';
    case 'busy':
      return 'Another privileged MCP call is already waiting for approval or running.';
  }
}

export function createLocalMcpApprovalBroker(options: CreateLocalMcpApprovalBrokerOptions) {
  const approvalTimeoutMs = options.approvalTimeoutMs ?? DEFAULT_APPROVAL_TIMEOUT_MS;
  let activeCall: ActiveCall | null = null;
  let activeCount = 0;

  const safeEmit = <T>(fn: ((payload: T) => void) | undefined, payload: T): void => {
    if (!fn) return;
    try {
      fn(payload);
    } catch {
      // Renderer teardown must never leave a privileged slot stranded.
    }
  };

  function settlePendingVerifyOnAbort(
    call: ActiveCall,
    pending: PendingVerify,
    reason: 'timeout' | 'stopped'
  ): void {
    if (pending.settled) return;
    pending.settled = true;
    if (call.pendingVerify === pending) call.pendingVerify = null;
    safeEmit(options.onCapsuleVerifyCancel, { runId: pending.runId });
    pending.resolve({
      runId: pending.runId,
      status: reason,
      stdout: '',
      stderr: '',
      lineResults: [],
      richOutputs: [],
      durationMs: Math.max(0, Date.now() - pending.startedAt),
      runtime: pending.language === 'python' ? 'pyodide' : 'web-worker',
      errorMessage:
        reason === 'timeout'
          ? 'Sandboxed verification timed out before the renderer replied.'
          : 'Sandboxed verification was cancelled.',
    });
  }

  async function runPrivilegedCall<T>(args: {
    readonly tool: LocalMcpOptInToolName;
    readonly preview: LocalMcpApprovalPreview;
    readonly signal?: AbortSignal;
    readonly executionTimeoutMs: number;
    readonly onApproved: (ctx: LocalMcpApprovedContext) => Promise<T>;
  }): Promise<LocalMcpPrivilegedCallResult<T>> {
    if (activeCount >= MAX_CONCURRENT_PRIVILEGED_CALLS || activeCall !== null) {
      return {
        ok: false,
        denial: {
          ok: false,
          denied: true,
          reason: 'busy',
          tool: args.tool,
          message: denialMessage('busy'),
        },
      };
    }

    if (args.signal?.aborted) {
      return {
        ok: false,
        denial: {
          ok: false,
          denied: true,
          reason: 'cancelled',
          tool: args.tool,
          message: denialMessage('cancelled'),
        },
      };
    }

    if (!options.onApprovalRequest) {
      return {
        ok: false,
        denial: {
          ok: false,
          denied: true,
          reason: 'capability-disabled',
          tool: args.tool,
          message: 'No in-app confirmation surface is attached for this MCP server.',
        },
      };
    }

    const overallMs =
      options.overallDeadlineMs ??
      Math.max(DEFAULT_OVERALL_DEADLINE_MS, approvalTimeoutMs + args.executionTimeoutMs);
    const startedAt = Date.now();
    const deadlineAt = startedAt + overallMs;
    const callAbort = new AbortController();
    const call: ActiveCall = {
      callAbort,
      pendingApproval: null,
      pendingVerify: null,
      watchdogExpired: false,
    };

    activeCall = call;
    activeCount += 1;

    const onExternalAbort = () => {
      if (!callAbort.signal.aborted) callAbort.abort('cancelled');
    };
    args.signal?.addEventListener('abort', onExternalAbort, { once: true });

    const overallTimer = setTimeout(() => {
      call.watchdogExpired = true;
      if (!callAbort.signal.aborted) callAbort.abort('watchdog-timeout');
    }, overallMs);
    overallTimer.unref?.();

    const onCallAbort = () => {
      if (call.pendingApproval && !call.pendingApproval.settled) {
        const pending = call.pendingApproval;
        pending.settled = true;
        call.pendingApproval = null;
        const cancelReason = call.watchdogExpired ? 'approval-timeout' : 'cancelled';
        safeEmit(options.onApprovalCancelled, {
          requestId: pending.requestId,
          reason: cancelReason,
        });
        pending.resolve({ kind: 'denied', reason: cancelReason });
      }
      if (call.pendingVerify && !call.pendingVerify.settled) {
        settlePendingVerifyOnAbort(
          call,
          call.pendingVerify,
          call.watchdogExpired ? 'timeout' : 'stopped'
        );
      }
    };
    callAbort.signal.addEventListener('abort', onCallAbort, { once: true });

    let approvalTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      const requestId = randomUUID();
      const effectiveApprovalMs = Math.max(1, Math.min(approvalTimeoutMs, deadlineAt - Date.now()));
      const approvalOutcome = await new Promise<
        { kind: 'approved' } | { kind: 'denied'; reason: LocalMcpDenialReason }
      >((resolve) => {
        const pending: PendingApproval = { requestId, settled: false, resolve };
        call.pendingApproval = pending;

        approvalTimer = setTimeout(() => {
          if (pending.settled) return;
          pending.settled = true;
          if (call.pendingApproval === pending) call.pendingApproval = null;
          safeEmit(options.onApprovalCancelled, { requestId, reason: 'approval-timeout' });
          resolve({ kind: 'denied', reason: 'approval-timeout' });
        }, effectiveApprovalMs);
        approvalTimer.unref?.();

        const now = Date.now();
        safeEmit(options.onApprovalRequest, {
          requestId,
          tool: args.tool,
          requestedAt: new Date(now).toISOString(),
          expiresAt: new Date(now + effectiveApprovalMs).toISOString(),
          preview: args.preview,
        });
        try {
          options.onRequestAttention?.();
        } catch {
          // Best-effort attention cue only.
        }
      });

      if (approvalTimer) {
        clearTimeout(approvalTimer);
        approvalTimer = undefined;
      }

      if (approvalOutcome.kind !== 'approved') {
        return {
          ok: false,
          denial: {
            ok: false,
            denied: true,
            reason: approvalOutcome.reason,
            tool: args.tool,
            message: denialMessage(approvalOutcome.reason),
          },
        };
      }

      if (callAbort.signal.aborted) {
        const reason: LocalMcpDenialReason = call.watchdogExpired
          ? 'approval-timeout'
          : 'cancelled';
        return {
          ok: false,
          denial: {
            ok: false,
            denied: true,
            reason,
            tool: args.tool,
            message: denialMessage(reason),
          },
        };
      }

      const executeCapsuleInRenderer = (
        request: LocalMcpCapsuleVerifyRequest
      ): Promise<LocalMcpCapsuleVerifyResponse> => {
        if (callAbort.signal.aborted) {
          return Promise.resolve({
            runId: request.runId,
            status: call.watchdogExpired ? 'timeout' : 'stopped',
            stdout: '',
            stderr: '',
            lineResults: [],
            richOutputs: [],
            durationMs: 0,
            runtime: request.language === 'python' ? 'pyodide' : 'web-worker',
          });
        }
        if (!options.onCapsuleVerifyRequest) {
          return Promise.resolve({
            runId: request.runId,
            status: 'stopped',
            stdout: '',
            stderr: '',
            lineResults: [],
            richOutputs: [],
            durationMs: 0,
            runtime: request.language === 'python' ? 'pyodide' : 'web-worker',
            errorMessage: 'Renderer sandbox bridge is unavailable.',
          });
        }
        return new Promise<LocalMcpCapsuleVerifyResponse>((resolve) => {
          const pending: PendingVerify = {
            runId: request.runId,
            language: request.language,
            startedAt: Date.now(),
            settled: false,
            resolve,
          };
          call.pendingVerify = pending;
          safeEmit(options.onCapsuleVerifyRequest, request);
        });
      };

      const value = await args.onApproved({
        signal: callAbort.signal,
        remainingMs: () => Math.max(0, deadlineAt - Date.now()),
        isWatchdogExpired: () => call.watchdogExpired,
        executeCapsuleInRenderer,
      });

      return { ok: true, value };
    } finally {
      if (approvalTimer) clearTimeout(approvalTimer);
      clearTimeout(overallTimer);
      args.signal?.removeEventListener('abort', onExternalAbort);
      callAbort.signal.removeEventListener('abort', onCallAbort);
      if (call.pendingVerify && !call.pendingVerify.settled) {
        settlePendingVerifyOnAbort(call, call.pendingVerify, 'stopped');
      }
      if (activeCall === call) activeCall = null;
      activeCount = Math.max(0, activeCount - 1);
    }
  }

  function respondApproval(
    ownerId: number,
    requestId: string,
    approved: boolean
  ): { readonly ok: boolean } {
    if (ownerId !== options.ownerId) return { ok: false };
    const call = activeCall;
    const pending = call?.pendingApproval;
    if (!call || !pending || pending.settled || pending.requestId !== requestId) {
      return { ok: false };
    }
    pending.settled = true;
    call.pendingApproval = null;
    pending.resolve(approved ? { kind: 'approved' } : { kind: 'denied', reason: 'user-denied' });
    return { ok: true };
  }

  function respondCapsuleVerify(
    ownerId: number,
    response: LocalMcpCapsuleVerifyResponse
  ): { readonly ok: boolean } {
    if (ownerId !== options.ownerId) return { ok: false };
    const call = activeCall;
    const pending = call?.pendingVerify;
    if (!call || !pending || pending.settled || pending.runId !== response.runId) {
      return { ok: false };
    }
    pending.settled = true;
    call.pendingVerify = null;
    pending.resolve(response);
    return { ok: true };
  }

  function cancelAll(): void {
    const call = activeCall;
    if (!call) return;
    if (!call.callAbort.signal.aborted) {
      call.callAbort.abort('cancelled');
    }
  }

  return {
    runPrivilegedCall,
    respondApproval,
    respondCapsuleVerify,
    cancelAll,
  };
}

export type LocalMcpApprovalBroker = ReturnType<typeof createLocalMcpApprovalBroker>;
