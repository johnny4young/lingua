import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import i18next from 'i18next';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { LocalMcpSection } from '../../../src/renderer/components/Settings/LocalMcpSection';
import { initI18n } from '../../../src/renderer/i18n';
import { useProjectStore } from '../../../src/renderer/stores/projectStore';
import { asRootId } from '../../../src/shared/fs/brandedIds';
import type { LocalMcpState } from '../../../src/shared/localMcp';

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

  it('requires consent, starts the scoped server, and stops it', async () => {
    const user = userEvent.setup();
    let state: LocalMcpState = { status: 'stopped' };
    const listeners = new Set<(next: LocalMcpState) => void>();
    const start = vi.fn(async () => {
      state = {
        status: 'running',
        endpoint: 'http://127.0.0.1:41234/mcp',
        accessToken: 'session-token',
        projectName: 'demo-project',
        startedAt: '2026-08-01T12:00:00.000Z',
        requestCount: 0,
        toolCallCount: 0,
        tools: ['lingua_project_info'],
      };
      return { ok: true, state } as const;
    });
    const stop = vi.fn(async () => ({ status: 'stopped', reason: 'user' }) as const);
    window.lingua = {
      ...(window.lingua ?? {}),
      localMcp: {
        getState: () => new Promise<LocalMcpState>(() => undefined),
        start,
        stop,
        onStateChanged: handler => {
          listeners.add(handler);
          return () => listeners.delete(handler);
        },
      },
    } as LinguaAPI;

    render(<LocalMcpSection />);
    const startButton = screen.getByRole('button', { name: 'Start server' });
    expect(startButton.hasAttribute('disabled')).toBe(true);
    const share = screen.getByRole('checkbox', { name: /share my open tabs/u });
    expect(share.hasAttribute('disabled')).toBe(true);
    await user.click(screen.getByRole('checkbox', { name: /grants read access/u }));
    expect(startButton.hasAttribute('disabled')).toBe(false);
    // Workbench sharing is a separate opt-in that needs the base acknowledgement first.
    expect(share.hasAttribute('disabled')).toBe(false);
    await user.click(startButton);

    await screen.findByText('Connection ready');
    expect(screen.getByText('http://127.0.0.1:41234/mcp')).toBeTruthy();
    expect(start).toHaveBeenCalledWith(asRootId('root'), { readOnlySourceAccess: true });

    await user.click(screen.getByRole('button', { name: 'Stop server' }));
    await waitFor(() => expect(stop).toHaveBeenCalledOnce());
  });

  it('passes the workbench opt-in to the server', async () => {
    const user = userEvent.setup();
    const start = vi.fn(async () => ({ ok: false, reason: 'listen-failed' }) as const);
    window.lingua = {
      ...(window.lingua ?? {}),
      localMcp: {
        getState: () => new Promise<LocalMcpState>(() => undefined),
        start,
        stop: vi.fn(),
        onStateChanged: () => () => undefined,
      },
    } as LinguaAPI;

    render(<LocalMcpSection />);
    await user.click(screen.getByRole('checkbox', { name: /grants read access/u }));
    await user.click(screen.getByRole('checkbox', { name: /share my open tabs/u }));
    await user.click(screen.getByRole('button', { name: 'Start server' }));
    expect(start).toHaveBeenCalledWith(asRootId('root'), { readOnlySourceAccess: true, shareWorkbench: true });
  });

  it('clears shareWorkbench when consent is unchecked, resets on external stop, and copies idempotent Claude command', async () => {
    const user = userEvent.setup();
    const listeners = new Set<(next: LocalMcpState) => void>();
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });

    const start = vi.fn(async () => ({
      ok: true,
      state: {
        status: 'running',
        endpoint: 'http://127.0.0.1:41234/mcp',
        accessToken: 'tok-123',
        projectName: 'demo-project',
        startedAt: '2026-08-01T12:00:00.000Z',
        requestCount: 0,
        toolCallCount: 0,
        tools: ['lingua_project_info', 'lingua_workbench', 'lingua_read_tab'],
      },
    }) as const);

    window.lingua = {
      ...(window.lingua ?? {}),
      localMcp: {
        getState: () => new Promise<LocalMcpState>(() => undefined),
        start,
        stop: vi.fn(),
        onStateChanged: handler => {
          listeners.add(handler);
          return () => listeners.delete(handler);
        },
      },
    } as LinguaAPI;

    render(<LocalMcpSection />);
    const consent = screen.getByRole('checkbox', { name: /grants read access/u }) as HTMLInputElement;
    const share = screen.getByRole('checkbox', { name: /share my open tabs/u }) as HTMLInputElement;

    await user.click(consent);
    await user.click(share);
    expect(share.checked).toBe(true);
    await user.click(consent);
    expect(share.checked).toBe(false);
    expect(share.disabled).toBe(true);

    await user.click(consent);
    await user.click(share);
    await user.click(screen.getByRole('button', { name: 'Start server' }));
    await screen.findByText('Connection ready');

    await user.click(screen.getByRole('button', { name: 'Copy Claude Code command' }));
    expect(writeText).toHaveBeenCalledWith(
      ' claude mcp remove lingua --scope local; claude mcp add --scope local --transport http lingua http://127.0.0.1:41234/mcp --header "Authorization: Bearer tok-123"'
    );

    await user.click(screen.getByRole('button', { name: 'Copy Codex command' }));
    expect(writeText).toHaveBeenCalledWith(
      ' export LINGUA_MCP_TOKEN="tok-123"; codex mcp remove lingua >/dev/null 2>&1; codex mcp add lingua --url http://127.0.0.1:41234/mcp --bearer-token-env-var LINGUA_MCP_TOKEN'
    );
    expect(screen.getByText('Copied to clipboard')).toBeTruthy();

    act(() => {
      for (const listener of listeners) listener({ status: 'stopped', reason: 'project-revoked' });
    });
    const consentAfter = (await screen.findByRole('checkbox', { name: /grants read access/u })) as HTMLInputElement;
    const shareAfter = screen.getByRole('checkbox', { name: /share my open tabs/u }) as HTMLInputElement;
    expect(consentAfter.checked).toBe(false);
    expect(shareAfter.checked).toBe(false);
    expect(shareAfter.disabled).toBe(true);
    expect(consentAfter.getAttribute('aria-describedby')).toBeTruthy();
    expect(shareAfter.getAttribute('aria-describedby')).toBeTruthy();
  });

  describe('Codex command on Windows', () => {
    const mountWindows = async (platform = 'win32') => {
      const user = userEvent.setup();
      const writeText = vi.fn(async () => undefined);
      Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
      window.lingua = {
        ...(window.lingua ?? {}),
        platform,
        localMcp: {
          getState: async () => ({
            status: 'running',
            endpoint: 'http://127.0.0.1:41234/mcp',
            accessToken: 'tok-123',
            projectName: 'demo-project',
            startedAt: '2026-08-01T12:00:00.000Z',
            requestCount: 0,
            toolCallCount: 0,
            tools: ['lingua_project_info'],
          }),
          onStateChanged: () => () => undefined,
          start: vi.fn(),
          stop: vi.fn(),
        },
      } as unknown as LinguaAPI;
      render(<LocalMcpSection />);
      await screen.findByText('Connection ready');
      return { user, writeText };
    };

    it('offers PowerShell and cmd.exe copies instead of the POSIX one', async () => {
      await mountWindows();
      expect(screen.getByRole('button', { name: 'Copy Codex command (PowerShell)' })).toBeTruthy();
      expect(screen.getByRole('button', { name: 'Copy Codex command (cmd.exe)' })).toBeTruthy();
      expect(screen.queryByRole('button', { name: 'Copy Codex command' })).toBeNull();
    });

    it('copies the exact PowerShell command', async () => {
      const { user, writeText } = await mountWindows();
      await user.click(screen.getByRole('button', { name: 'Copy Codex command (PowerShell)' }));
      expect(writeText).toHaveBeenCalledWith(
        ' $env:LINGUA_MCP_TOKEN="tok-123"; codex mcp remove lingua *> $null; codex mcp add lingua --url http://127.0.0.1:41234/mcp --bearer-token-env-var LINGUA_MCP_TOKEN'
      );
    });

    it('copies the exact cmd.exe command', async () => {
      const { user, writeText } = await mountWindows();
      await user.click(screen.getByRole('button', { name: 'Copy Codex command (cmd.exe)' }));
      expect(writeText).toHaveBeenCalledWith(
        ' set "LINGUA_MCP_TOKEN=tok-123" & codex mcp remove lingua >nul 2>&1 & codex mcp add lingua --url http://127.0.0.1:41234/mcp --bearer-token-env-var LINGUA_MCP_TOKEN'
      );
    });

    it.each([
      ['darwin', 'lingua mcp'],
      // Windows clients spawn stdio servers without a shell, so the npm .cmd shim needs cmd /c.
      ['win32', 'cmd /c lingua mcp'],
    ])('copies the stdio bridge command and one-time CLI setup commands on %s', async (platform, server) => {
      const { user, writeText } = await mountWindows(platform);
      await user.click(screen.getByRole('button', { name: 'Copy Stdio' }));
      expect(writeText).toHaveBeenLastCalledWith('lingua mcp');
      await user.click(screen.getByRole('button', { name: 'Claude Code (stdio)' }));
      expect(writeText).toHaveBeenLastCalledWith(
        `claude mcp remove lingua --scope local; claude mcp remove lingua --scope user; claude mcp add --scope user lingua -- ${server}`
      );
      await user.click(screen.getByRole('button', { name: 'Codex (stdio)' }));
      expect(writeText).toHaveBeenLastCalledWith(`codex mcp add lingua -- ${server}`);
    });
  });
});
