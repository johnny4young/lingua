import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import i18next from 'i18next';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { LocalMcpSection } from '../../../src/renderer/components/Settings/LocalMcpSection';
import { initI18n } from '../../../src/renderer/i18n';
import { useProjectStore } from '../../../src/renderer/stores/projectStore';
import { asRootId } from '../../../src/shared/fs/brandedIds';
import {
  DEFAULT_LOCAL_MCP_CAPABILITIES,
  type LocalMcpCapabilities,
  type LocalMcpState,
} from '../../../src/shared/localMcp';

function createLocalMcpBridgeMock(
  startImpl: ReturnType<typeof vi.fn>,
  stopImpl: ReturnType<typeof vi.fn>,
  listeners: Set<(next: LocalMcpState) => void>
) {
  return {
    getState: () => new Promise<LocalMcpState>(() => undefined),
    start: startImpl,
    stop: stopImpl,
    onStateChanged: (handler: (next: LocalMcpState) => void) => {
      listeners.add(handler);
      return () => listeners.delete(handler);
    },
    respondApproval: vi.fn(async () => ({ ok: true })),
    onApprovalRequest: () => () => undefined,
    onApprovalCancelled: () => () => undefined,
    onCapsuleVerifyRequest: () => () => undefined,
    onCapsuleVerifyCancel: () => () => undefined,
    respondCapsuleVerify: vi.fn(async () => ({ ok: true })),
  };
}

describe('LocalMcpSection', () => {
  beforeEach(async () => {
    await initI18n('en');
    await i18next.changeLanguage('en');
    useProjectStore.setState({
      currentProject: {
        id: 'project',
        name: 'demo-project',
        rootPath: '/tmp/demo-project',
        openedAt: 1,
        rootId: asRootId('root'),
      },
      nodes: [],
    });
  });

  it('requires consent, keeps opt-in tools off by default, starts with selected capabilities, and resets on stop', async () => {
    const user = userEvent.setup();
    let state: LocalMcpState = { status: 'stopped' };
    const listeners = new Set<(next: LocalMcpState) => void>();
    const start = vi.fn(
      async (_rootId: unknown, _ack: unknown, capabilities?: Partial<LocalMcpCapabilities>) => {
        const resolved: LocalMcpCapabilities = {
          verifyCapsule: capabilities?.verifyCapsule === true,
          runSqlReadonly: capabilities?.runSqlReadonly === true,
        };
        state = {
          status: 'running',
          endpoint: 'http://127.0.0.1:41234/mcp',
          accessToken: 'session-token',
          projectName: 'demo-project',
          startedAt: '2026-08-01T12:00:00.000Z',
          requestCount: 0,
          toolCallCount: 0,
          capabilities: resolved,
          tools: [
            'lingua_project_info',
            ...(resolved.verifyCapsule ? (['lingua_verify_capsule'] as const) : []),
            ...(resolved.runSqlReadonly ? (['lingua_run_sql_readonly'] as const) : []),
          ],
        };
        return { ok: true, state } as const;
      }
    );
    const stop = vi.fn(async () => ({ status: 'stopped', reason: 'user' }) as const);
    window.lingua = {
      ...(window.lingua ?? {}),
      localMcp: createLocalMcpBridgeMock(start, stop, listeners),
    } as LinguaAPI;

    render(<LocalMcpSection />);
    const startButton = screen.getByRole('button', { name: 'Start server' });
    const consentCheckbox = screen.getByTestId('local-mcp-consent-readonly') as HTMLInputElement;
    const verifyCheckbox = screen.getByTestId('local-mcp-optin-verify-capsule') as HTMLInputElement;
    const sqlCheckbox = screen.getByTestId('local-mcp-optin-run-sql') as HTMLInputElement;

    expect(startButton.hasAttribute('disabled')).toBe(true);
    expect(verifyCheckbox.checked).toBe(false);
    expect(sqlCheckbox.checked).toBe(false);
    expect(verifyCheckbox.disabled).toBe(true);
    expect(sqlCheckbox.disabled).toBe(true);

    await user.click(consentCheckbox);
    expect(startButton.hasAttribute('disabled')).toBe(false);
    expect(verifyCheckbox.disabled).toBe(false);
    expect(sqlCheckbox.disabled).toBe(false);

    await user.click(verifyCheckbox);
    await user.click(startButton);

    await screen.findByText('Connection ready');
    expect(screen.getByText('http://127.0.0.1:41234/mcp')).toBeTruthy();
    expect(start).toHaveBeenCalledWith(
      asRootId('root'),
      { readOnlySourceAccess: true },
      { verifyCapsule: true, runSqlReadonly: false }
    );
    expect(screen.getByTestId('local-mcp-active-capabilities').textContent).toContain(
      'Verify capsule'
    );
    expect(screen.getByTestId('local-mcp-active-capabilities').textContent).not.toContain(
      'Read-only SQL'
    );

    await user.click(screen.getByRole('button', { name: 'Stop server' }));
    await waitFor(() => expect(stop).toHaveBeenCalledOnce());

    const verifyAfterStop = screen.getByTestId(
      'local-mcp-optin-verify-capsule'
    ) as HTMLInputElement;
    const sqlAfterStop = screen.getByTestId('local-mcp-optin-run-sql') as HTMLInputElement;
    expect(verifyAfterStop.checked).toBe(false);
    expect(sqlAfterStop.checked).toBe(false);
    expect(verifyAfterStop.disabled).toBe(true);
    expect(DEFAULT_LOCAL_MCP_CAPABILITIES).toEqual({
      verifyCapsule: false,
      runSqlReadonly: false,
    });
  });
});
