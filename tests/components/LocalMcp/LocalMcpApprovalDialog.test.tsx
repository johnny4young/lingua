import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import i18next from 'i18next';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { LocalMcpApprovalDialog } from '../../../src/renderer/components/LocalMcp/LocalMcpApprovalDialog';
import { initI18n } from '../../../src/renderer/i18n';
import type { LocalMcpApprovalRequest } from '../../../src/shared/localMcp';

describe('LocalMcpApprovalDialog', () => {
  beforeEach(async () => {
    await initI18n('en');
    await i18next.changeLanguage('en');
  });

  it('focuses Deny by default, maps Escape to Deny, and shows SQL preview with DB-role caveat', async () => {
    const user = userEvent.setup();
    const onRespond = vi.fn();
    const request: LocalMcpApprovalRequest = {
      requestId: 'req-sql-1',
      tool: 'lingua_run_sql_readonly',
      requestedAt: '2026-12-26T00:00:00.000Z',
      expiresAt: '2026-12-26T00:00:35.000Z',
      preview: {
        tool: 'lingua_run_sql_readonly',
        targetKind: 'connection',
        targetLabel: 'analytics-ro',
        engine: 'postgres',
        sql: 'SELECT id, email FROM users LIMIT 10',
        maxRows: 100,
        timeoutMs: 10_000,
      },
    };

    render(<LocalMcpApprovalDialog request={request} onRespond={onRespond} />);

    const dialog = screen.getByRole('alertdialog');
    expect(dialog).toBeTruthy();
    expect(screen.getByText('SELECT id, email FROM users LIMIT 10')).toBeTruthy();
    expect(screen.getByText(/analytics-ro/)).toBeTruthy();

    const denyButton = screen.getByTestId('local-mcp-approval-deny');
    expect(document.activeElement).toBe(denyButton);

    await user.keyboard('{Escape}');
    expect(onRespond).toHaveBeenCalledWith('req-sql-1', false);
  });

  it('shows clipped source warning with byte size and SHA-256 and supports Allow once', async () => {
    const user = userEvent.setup();
    const onRespond = vi.fn();
    const request: LocalMcpApprovalRequest = {
      requestId: 'req-cap-1',
      tool: 'lingua_verify_capsule',
      requestedAt: '2026-12-26T00:00:00.000Z',
      expiresAt: '2026-12-26T00:00:35.000Z',
      preview: {
        tool: 'lingua_verify_capsule',
        capsulePath: 'capsules/checkout.capsule.json',
        targetPath: 'src/checkout.ts',
        language: 'typescript',
        runtime: 'web-worker',
        timeoutMs: 15_000,
        sourcePreview: 'export const total = 42;',
        sourceBytes: 24_576,
        sourceSha256: 'abc123def456',
        sourceTruncated: true,
      },
    };

    render(<LocalMcpApprovalDialog request={request} onRespond={onRespond} />);

    expect(screen.getByText(/capsules\/checkout\.capsule\.json/)).toBeTruthy();
    expect(screen.getByText(/src\/checkout\.ts/)).toBeTruthy();
    expect(screen.getByTestId('local-mcp-approval-truncated-warning').textContent).toContain(
      'abc123def456'
    );

    await user.click(screen.getByTestId('local-mcp-approval-allow'));
    expect(onRespond).toHaveBeenCalledWith('req-cap-1', true);
  });
});
