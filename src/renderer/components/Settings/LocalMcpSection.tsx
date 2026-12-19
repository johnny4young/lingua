import { useEffect, useId, useMemo, useState } from 'react';
import { Check, Copy, Eye, EyeOff, LockKeyhole, Play, Server, Square } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type {
  LocalMcpRunningState,
  LocalMcpStartFailureReason,
  LocalMcpState,
} from '../../../shared/localMcp';
import '../../i18n/localMcpCatalog';
import { useProjectStore } from '../../stores/projectStore';
import { SettingsSection, SpecCard, SpecRow } from '../ui/SpecRow';
import { StatusBadge } from '../ui/StatusBadge';

function startFailureKey(reason: LocalMcpStartFailureReason): string {
  return `settings.localMcp.error.${reason}`;
}

// The leading space keeps the token out of shells that ignore space-prefixed history.
function claudeCodeCommand(state: LocalMcpRunningState): string {
  return ` claude mcp remove lingua --scope local; claude mcp add --scope local --transport http lingua ${state.endpoint} --header "Authorization: Bearer ${state.accessToken}"`;
}

// A client that spawns stdio servers without a shell cannot run npm's lingua.cmd shim on Windows.
function stdioServer(windows: boolean): string {
  return windows ? 'cmd /c lingua mcp' : 'lingua mcp';
}

// A local-scope entry (the HTTP command below writes one) would shadow the user-scope bridge.
function claudeStdioCommand(windows: boolean): string {
  return `claude mcp remove lingua --scope local; claude mcp remove lingua --scope user; claude mcp add --scope user lingua -- ${stdioServer(windows)}`;
}

function codexStdioCommand(windows: boolean): string {
  return `codex mcp add lingua -- ${stdioServer(windows)}`;
}

type CopyKind = 'endpoint' | 'token' | 'config' | 'claude' | 'stdio' | 'claude-stdio' | 'codex-stdio' | CodexShell;
type CodexShell = 'posix' | 'powershell' | 'cmd';

const CODEX_SHELLS: Record<
  CodexShell,
  { setToken: (token: string) => string; quiet: string; separator: string }
> = {
  posix: { setToken: token => `export LINGUA_MCP_TOKEN="${token}"`, quiet: '>/dev/null 2>&1', separator: '; ' },
  powershell: { setToken: token => `$env:LINGUA_MCP_TOKEN="${token}"`, quiet: '*> $null', separator: '; ' },
  // The quoted set form keeps trailing spaces out of the value; & runs the add even if remove fails.
  cmd: { setToken: token => `set "LINGUA_MCP_TOKEN=${token}"`, quiet: '>nul 2>&1', separator: ' & ' },
};

// The token lives in an environment variable of the pasted shell, so Codex must start from that shell.
function codexCommand(state: LocalMcpRunningState, shell: CodexShell): string {
  const { setToken, quiet, separator } = CODEX_SHELLS[shell];
  return [
    ` ${setToken(state.accessToken)}`,
    `codex mcp remove lingua ${quiet}`,
    `codex mcp add lingua --url ${state.endpoint} --bearer-token-env-var LINGUA_MCP_TOKEN`,
  ].join(separator);
}

function connectionConfig(state: LocalMcpRunningState): string {
  return JSON.stringify(
    {
      name: 'lingua',
      type: 'http',
      url: state.endpoint,
      headers: { Authorization: `Bearer ${state.accessToken}` },
    },
    null,
    2
  );
}

export function LocalMcpSection() {
  const { t } = useTranslation();
  const bridge = window.lingua.localMcp;
  const currentProject = useProjectStore(state => state.currentProject);
  const [serverState, setServerState] = useState<LocalMcpState>({ status: 'stopped' });
  const [acknowledged, setAcknowledged] = useState(false);
  const [shareWorkbench, setShareWorkbench] = useState(false);
  const [busy, setBusy] = useState(false);
  const [revealed, setRevealed] = useState(false);
  const [copied, setCopied] = useState<CopyKind | null>(null);
  const [errorKey, setErrorKey] = useState<string | null>(null);
  const consentId = useId();
  const consentHintId = useId();
  const shareId = useId();
  const shareHintId = useId();

  useEffect(() => {
    if (!bridge) return;
    let active = true;
    const unsubscribe = bridge.onStateChanged(next => {
      if (!active) return;
      setServerState(next);
      if (next.status === 'stopped') {
        setAcknowledged(false);
        setShareWorkbench(false);
        setRevealed(false);
      }
    });
    void bridge.getState().then(next => {
      if (active) setServerState(next);
    });
    return () => {
      active = false;
      unsubscribe();
    };
  }, [bridge]);

  const config = useMemo(
    () => (serverState.status === 'running' ? connectionConfig(serverState) : ''),
    [serverState]
  );

  const windows = window.lingua?.platform === 'win32';
  const codexVariants: { shell: CodexShell; labelKey: string }[] =
    windows
      ? [
          { shell: 'powershell', labelKey: 'settings.localMcp.connection.copyCodexPowerShellCommand' },
          { shell: 'cmd', labelKey: 'settings.localMcp.connection.copyCodexCmdCommand' },
        ]
      : [{ shell: 'posix', labelKey: 'settings.localMcp.connection.copyCodexCommand' }];

  const copy = async (kind: CopyKind, value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(kind);
      window.setTimeout(() => setCopied(current => (current === kind ? null : current)), 1600);
    } catch {
      setErrorKey('settings.localMcp.error.copy');
    }
  };

  const start = async () => {
    if (!bridge || !currentProject || !acknowledged) return;
    setBusy(true);
    setErrorKey(null);
    try {
      const result = await bridge.start(currentProject.rootId, {
        readOnlySourceAccess: true,
        ...(shareWorkbench ? { shareWorkbench: true } : {}),
      });
      if (result.ok) {
        setServerState(result.state);
        return;
      }
      setErrorKey(startFailureKey(result.reason));
    } catch {
      setErrorKey('settings.localMcp.error.unavailable');
    } finally {
      setBusy(false);
    }
  };

  const stop = async () => {
    if (!bridge) return;
    setBusy(true);
    setErrorKey(null);
    try {
      setServerState(await bridge.stop());
      setAcknowledged(false);
      setShareWorkbench(false);
      setRevealed(false);
    } catch {
      setErrorKey('settings.localMcp.error.unavailable');
    } finally {
      setBusy(false);
    }
  };

  const desktopUnavailable = !bridge;
  const projectUnavailable = !currentProject;
  const baseDisabled = desktopUnavailable || projectUnavailable || busy;
  const shareDisabled = baseDisabled || !acknowledged;

  return (
    <div className="space-y-7" data-testid="local-mcp-section">
      <SettingsSection
        eyebrow={t('settings.localMcp.title')}
        description={t('settings.localMcp.description')}
      >
        <SpecCard>
          <SpecRow
            label={t('settings.localMcp.status.label')}
            description={
              serverState.status === 'running'
                ? t(
                    serverState.tools.includes('lingua_workbench')
                      ? 'settings.localMcp.status.runningWorkbenchHint'
                      : 'settings.localMcp.status.runningHint',
                    { project: serverState.projectName }
                  )
                : t('settings.localMcp.status.stoppedHint')
            }
            control={
              <StatusBadge tone={serverState.status === 'running' ? 'success' : 'neutral'}>
                {t(`settings.localMcp.status.${serverState.status}`)}
              </StatusBadge>
            }
          />
          <SpecRow
            label={t('settings.localMcp.scope.label')}
            description={t('settings.localMcp.scope.hint')}
            control={
              <span className="max-w-64 truncate font-mono text-caption text-fg-muted">
                {currentProject?.name ?? t('settings.localMcp.scope.none')}
              </span>
            }
            last
          />
        </SpecCard>

        {serverState.status === 'running' ? (
          <div className="space-y-3 rounded-lg border border-success/30 bg-success/5 p-4">
            <div className="flex items-start gap-3">
              <Server size={16} className="mt-0.5 shrink-0 text-success" aria-hidden />
              <div className="min-w-0 flex-1">
                <p className="text-body font-medium text-fg-base">
                  {t('settings.localMcp.connection.title')}
                </p>
                <p className="mt-1 text-caption leading-relaxed text-fg-subtle">
                  {t('settings.localMcp.connection.hint')}
                </p>
              </div>
            </div>

            <ConnectionRow
              label={t('settings.localMcp.connection.endpoint')}
              value={serverState.endpoint}
              copied={copied === 'endpoint'}
              onCopy={() => void copy('endpoint', serverState.endpoint)}
            />
            <ConnectionRow
              label={t('settings.localMcp.connection.token')}
              value={revealed ? serverState.accessToken : '••••••••••••••••••••••••••••••••'}
              copied={copied === 'token'}
              onCopy={() => void copy('token', serverState.accessToken)}
              action={
                <button
                  type="button"
                  className="button-ghost px-2"
                  onClick={() => setRevealed(value => !value)}
                  aria-label={
                    revealed
                      ? t('settings.localMcp.connection.hideToken')
                      : t('settings.localMcp.connection.revealToken')
                  }
                >
                  {revealed ? <EyeOff size={12} aria-hidden /> : <Eye size={12} aria-hidden />}
                </button>
              }
            />
            <ConnectionRow
              label={t('settings.localMcp.connection.stdio')}
              value="lingua mcp"
              copied={copied === 'stdio'}
              onCopy={() => void copy('stdio', 'lingua mcp')}
            />
            <div className="flex flex-wrap justify-end gap-2 px-1">
              <button
                type="button"
                className="button-secondary"
                onClick={() => void copy('claude-stdio', claudeStdioCommand(windows))}
              >
                {copied === 'claude-stdio' ? <Check size={12} aria-hidden /> : <Copy size={12} aria-hidden />}
                {copied === 'claude-stdio'
                  ? t('settings.localMcp.connection.copied')
                  : t('settings.localMcp.connection.copyClaudeStdio')}
              </button>
              <button
                type="button"
                className="button-secondary"
                onClick={() => void copy('codex-stdio', codexStdioCommand(windows))}
              >
                {copied === 'codex-stdio' ? <Check size={12} aria-hidden /> : <Copy size={12} aria-hidden />}
                {copied === 'codex-stdio'
                  ? t('settings.localMcp.connection.copied')
                  : t('settings.localMcp.connection.copyCodexStdio')}
              </button>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
              <div className="text-caption text-fg-subtle">
                {t('settings.localMcp.activity', {
                  requests: serverState.requestCount,
                  tools: serverState.toolCallCount,
                })}
                <span className="sr-only" aria-live="polite">
                  {copied ? t('settings.localMcp.connection.copiedAnnouncement') : ''}
                </span>
              </div>
              <div className="flex flex-wrap justify-end gap-2">
                <button
                  type="button"
                  className="button-secondary"
                  onClick={() => void copy('claude', claudeCodeCommand(serverState))}
                >
                  {copied === 'claude' ? <Check size={12} aria-hidden /> : <Copy size={12} aria-hidden />}
                  {copied === 'claude'
                    ? t('settings.localMcp.connection.copied')
                    : t('settings.localMcp.connection.copyClaudeCommand')}
                </button>
                {codexVariants.map(({ shell, labelKey }) => (
                  <button
                    key={shell}
                    type="button"
                    className="button-secondary"
                    onClick={() => void copy(shell, codexCommand(serverState, shell))}
                  >
                    {copied === shell ? <Check size={12} aria-hidden /> : <Copy size={12} aria-hidden />}
                    {copied === shell ? t('settings.localMcp.connection.copied') : t(labelKey)}
                  </button>
                ))}
                <button
                  type="button"
                  className="button-secondary"
                  onClick={() => void copy('config', config)}
                >
                  {copied === 'config' ? <Check size={12} aria-hidden /> : <Copy size={12} aria-hidden />}
                  {copied === 'config'
                    ? t('settings.localMcp.connection.copied')
                    : t('settings.localMcp.connection.copyConfig')}
                </button>
                <button
                  type="button"
                  className="button-secondary"
                  disabled={busy}
                  onClick={() => void stop()}
                >
                  <Square size={11} aria-hidden />
                  {busy
                    ? t('settings.localMcp.actions.stopping')
                    : t('settings.localMcp.actions.stop')}
                </button>
              </div>
            </div>
          </div>
        ) : (
          <div className="rounded-lg border border-border-subtle bg-bg-inset p-4">
            <div className="flex items-start gap-3">
              <input
                id={consentId}
                type="checkbox"
                className="focus-ring mt-0.5 size-4 shrink-0 accent-accent disabled:cursor-not-allowed disabled:opacity-50"
                checked={acknowledged}
                aria-describedby={consentHintId}
                onChange={event => {
                  const checked = event.target.checked;
                  setAcknowledged(checked);
                  if (!checked) setShareWorkbench(false);
                }}
                disabled={baseDisabled}
              />
              <div>
                <label
                  htmlFor={consentId}
                  className={`block text-body font-medium ${baseDisabled ? 'cursor-not-allowed text-fg-muted' : 'cursor-pointer text-fg-base'}`}
                >
                  {t('settings.localMcp.consent.label')}
                </label>
                <p id={consentHintId} className="mt-1 text-caption leading-relaxed text-fg-subtle">
                  {t('settings.localMcp.consent.hint')}
                </p>
              </div>
            </div>
            <div className="mt-3 flex items-start gap-3">
              <input
                id={shareId}
                type="checkbox"
                className="focus-ring mt-0.5 size-4 shrink-0 accent-accent disabled:cursor-not-allowed disabled:opacity-50"
                checked={shareWorkbench}
                aria-describedby={shareHintId}
                onChange={event => setShareWorkbench(event.target.checked)}
                disabled={shareDisabled}
                data-testid="local-mcp-share-workbench"
              />
              <div>
                <label
                  htmlFor={shareId}
                  className={`block text-body font-medium ${shareDisabled ? 'cursor-not-allowed text-fg-muted' : 'cursor-pointer text-fg-base'}`}
                >
                  {t('settings.localMcp.workbench.label')}
                </label>
                <p id={shareHintId} className="mt-1 text-caption leading-relaxed text-fg-subtle">
                  {t('settings.localMcp.workbench.hint')}
                </p>
              </div>
            </div>
            <div className="mt-4 flex items-center justify-between gap-4 border-t border-border-subtle pt-4">
              <p className="text-caption text-fg-subtle">
                {desktopUnavailable
                  ? t('settings.localMcp.desktopOnly')
                  : projectUnavailable
                    ? t('settings.localMcp.openProject')
                    : t('settings.localMcp.ready')}
              </p>
              <button
                type="button"
                className="button-primary shrink-0"
                disabled={desktopUnavailable || projectUnavailable || !acknowledged || busy}
                onClick={() => void start()}
              >
                <Play size={12} aria-hidden />
                {busy
                  ? t('settings.localMcp.actions.starting')
                  : t('settings.localMcp.actions.start')}
              </button>
            </div>
          </div>
        )}

        {errorKey ? (
          <p role="alert" className="text-body-sm text-error" data-testid="local-mcp-error">
            {t(errorKey)}
          </p>
        ) : null}
      </SettingsSection>

      <SettingsSection eyebrow={t('settings.localMcp.security.title')}>
        <div className="grid gap-3 md:grid-cols-2">
          {(['loopback', 'token', 'readOnly', 'lifecycle'] as const).map(item => (
            <div
              key={item}
              className="flex gap-3 rounded-lg border border-border-subtle bg-bg-inset p-3"
            >
              <LockKeyhole size={14} className="mt-0.5 shrink-0 text-accent" aria-hidden />
              <div>
                <p className="text-body-sm font-medium text-fg-base">
                  {t(`settings.localMcp.security.${item}.title`)}
                </p>
                <p className="mt-1 text-caption leading-relaxed text-fg-subtle">
                  {t(`settings.localMcp.security.${item}.hint`)}
                </p>
              </div>
            </div>
          ))}
        </div>
      </SettingsSection>
    </div>
  );
}

function ConnectionRow({
  label,
  value,
  copied,
  onCopy,
  action,
}: {
  label: string;
  value: string;
  copied: boolean;
  onCopy: () => void;
  action?: React.ReactNode;
}) {
  const { t } = useTranslation();
  return (
    <div className="flex items-center gap-2 rounded-md border border-border-subtle bg-bg-base px-3 py-2">
      <span className="w-16 shrink-0 text-eyebrow font-semibold uppercase text-fg-subtle">
        {label}
      </span>
      <code className="min-w-0 flex-1 truncate text-caption text-fg-muted">{value}</code>
      {action}
      <button
        type="button"
        className="button-ghost px-2"
        onClick={onCopy}
        aria-label={t('settings.localMcp.connection.copyValue', { label })}
      >
        {copied ? <Check size={12} aria-hidden /> : <Copy size={12} aria-hidden />}
      </button>
    </div>
  );
}
