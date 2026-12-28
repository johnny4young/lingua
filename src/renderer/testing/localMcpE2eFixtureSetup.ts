/** Deterministic browser fixture for bilingual local MCP Settings and approval dialog evidence. */

import { asRootId } from '../../shared/fs/brandedIds';
import {
  LOCAL_MCP_TOOL_NAMES,
  type LocalMcpApprovalCancelledEvent,
  type LocalMcpApprovalRequest,
  type LocalMcpCapabilities,
  type LocalMcpCapsuleVerifyRequest,
  type LocalMcpState,
  type LocalMcpToolName,
} from '../../shared/localMcp';
import { setPendingSettingsTab } from '../components/Settings/pendingSettingsTab';
import { useProjectStore } from '../stores/projectStore';

const rootId = asRootId('e2e-local-mcp-root');

declare global {
  interface Window {
    __linguaE2eTriggerLocalMcpApproval?: (kind: 'capsule' | 'sql') => void;
    __linguaE2eLastLocalMcpApproval?: { requestId: string; approved: boolean } | null;
  }
}

export function prepareLocalMcpE2eFixture(): void {
  let state: LocalMcpState = { status: 'stopped' };
  const stateListeners = new Set<(state: LocalMcpState) => void>();
  const approvalListeners = new Set<(request: LocalMcpApprovalRequest) => void>();
  const cancelListeners = new Set<(event: LocalMcpApprovalCancelledEvent) => void>();
  const verifyListeners = new Set<(request: LocalMcpCapsuleVerifyRequest) => void>();
  const verifyCancelListeners = new Set<(event: { readonly runId: string }) => void>();

  const emit = () => stateListeners.forEach((listener) => listener(state));
  window.__linguaE2eLastLocalMcpApproval = null;

  window.__linguaE2eTriggerLocalMcpApproval = (kind) => {
    const request: LocalMcpApprovalRequest =
      kind === 'capsule'
        ? {
            requestId: 'e2e-approval-capsule',
            tool: 'lingua_verify_capsule',
            requestedAt: '2026-08-01T12:01:00.000Z',
            expiresAt: '2026-08-01T12:01:35.000Z',
            preview: {
              tool: 'lingua_verify_capsule',
              capsulePath: 'capsules/checkout-tax.capsule.json',
              targetPath: 'src/checkoutTax.ts',
              language: 'typescript',
              runtime: 'web-worker',
              timeoutMs: 15_000,
              sourcePreview:
                'export function computeTotal(subtotal: number, rate: number): number {\n  return Math.round(subtotal * (1 + rate) * 100) / 100;\n}\nconsole.log(computeTotal(49.95, 0.08));',
              sourceBytes: 162,
              sourceSha256: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
              sourceTruncated: false,
            },
          }
        : {
            requestId: 'e2e-approval-sql',
            tool: 'lingua_run_sql_readonly',
            requestedAt: '2026-08-01T12:02:00.000Z',
            expiresAt: '2026-08-01T12:02:35.000Z',
            preview: {
              tool: 'lingua_run_sql_readonly',
              targetKind: 'connection',
              targetLabel: 'analytics-readonly',
              engine: 'postgres',
              sql: 'SELECT plan_tier, COUNT(*) AS active_workspaces\nFROM workspaces\nWHERE deleted_at IS NULL\nGROUP BY plan_tier\nORDER BY active_workspaces DESC\nLIMIT 20',
              maxRows: 100,
              timeoutMs: 10_000,
            },
          };
    approvalListeners.forEach((listener) => listener(request));
  };

  window.lingua = {
    ...window.lingua,
    localMcp: {
      getState: async () => state,
      start: async (_rootId, _acknowledgement, rawCapabilities) => {
        const capabilities: LocalMcpCapabilities = {
          verifyCapsule: rawCapabilities?.verifyCapsule === true,
          runSqlReadonly: rawCapabilities?.runSqlReadonly === true,
        };
        const tools: LocalMcpToolName[] = [
          ...LOCAL_MCP_TOOL_NAMES,
          ...(capabilities.verifyCapsule ? (['lingua_verify_capsule'] as const) : []),
          ...(capabilities.runSqlReadonly ? (['lingua_run_sql_readonly'] as const) : []),
        ];
        state = {
          status: 'running',
          endpoint: 'http://127.0.0.1:43127/mcp',
          accessToken: 'lingua-demo-session-token-not-a-real-secret',
          projectName: 'polyglot-checkout',
          startedAt: '2026-08-01T12:00:00.000Z',
          requestCount: 3,
          toolCallCount: 2,
          capabilities,
          tools,
        };
        emit();
        return { ok: true, state } as const;
      },
      stop: async () => {
        state = { status: 'stopped', reason: 'user' };
        emit();
        return state;
      },
      onStateChanged: (handler) => {
        stateListeners.add(handler);
        return () => stateListeners.delete(handler);
      },
      respondApproval: async (requestId, approved) => {
        window.__linguaE2eLastLocalMcpApproval = { requestId, approved };
        return { ok: true };
      },
      onApprovalRequest: (handler) => {
        approvalListeners.add(handler);
        return () => approvalListeners.delete(handler);
      },
      onApprovalCancelled: (handler) => {
        cancelListeners.add(handler);
        return () => cancelListeners.delete(handler);
      },
      onCapsuleVerifyRequest: (handler) => {
        verifyListeners.add(handler);
        return () => verifyListeners.delete(handler);
      },
      onCapsuleVerifyCancel: (handler) => {
        verifyCancelListeners.add(handler);
        return () => verifyCancelListeners.delete(handler);
      },
      respondCapsuleVerify: async () => ({ ok: true }),
    },
  };

  useProjectStore.setState({
    currentProject: {
      id: 'e2e-local-mcp',
      name: 'polyglot-checkout',
      rootPath: '/Users/demo/polyglot-checkout',
      openedAt: 1,
      rootId,
    },
    nodes: [],
  });
  setPendingSettingsTab('integrations');
}
