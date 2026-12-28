import { useEffect, useRef, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { AlertTriangle, Database, ShieldAlert, TerminalSquare } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { LocalMcpApprovalRequest } from '../../../shared/localMcp';
import '../../i18n/localMcpCatalog';
import { OverlayBackdrop, OverlayCard } from '../ui/chrome';
import { StatusBadge } from '../ui/StatusBadge';

export interface LocalMcpApprovalDialogProps {
  readonly request: LocalMcpApprovalRequest;
  readonly onRespond: (requestId: string, approved: boolean) => void;
}

export function LocalMcpApprovalDialog({ request, onRespond }: LocalMcpApprovalDialogProps) {
  const { t } = useTranslation();
  const denyRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    denyRef.current?.focus();
  }, [request.requestId]);

  const deny = () => onRespond(request.requestId, false);
  const allow = () => onRespond(request.requestId, true);

  const handleEscape = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    event.stopPropagation();
    deny();
  };

  const { preview } = request;
  const isSql = preview.tool === 'lingua_run_sql_readonly';

  return (
    <OverlayBackdrop align="center" onClose={deny} onKeyDown={handleEscape}>
      <OverlayCard
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="local-mcp-approval-title"
        aria-describedby="local-mcp-approval-body"
        className="w-[min(94vw,640px)] max-w-none"
        data-testid="local-mcp-approval-dialog"
      >
        <div className="surface-header flex items-center justify-between gap-3 px-5 py-4">
          <div className="flex min-w-0 items-center gap-2.5">
            {isSql ? (
              <Database size={16} className="shrink-0 text-accent" aria-hidden />
            ) : (
              <TerminalSquare size={16} className="shrink-0 text-accent" aria-hidden />
            )}
            <h2
              id="local-mcp-approval-title"
              className="truncate font-display text-h2 font-semibold text-foreground"
            >
              {isSql ? t('localMcp.approval.sql.title') : t('localMcp.approval.capsule.title')}
            </h2>
          </div>
          <StatusBadge tone="neutral">{request.tool}</StatusBadge>
        </div>

        <div id="local-mcp-approval-body" className="space-y-4 px-5 py-5 text-body text-fg-muted">
          {preview.tool === 'lingua_run_sql_readonly' ? (
            <>
              <div className="grid grid-cols-2 gap-2 rounded-lg border border-border-subtle bg-bg-inset p-3 text-caption">
                <div>
                  <span className="block text-eyebrow font-semibold uppercase text-fg-subtle">
                    {t('localMcp.approval.sql.targetLabel')}
                  </span>
                  <span className="font-mono text-fg-base" data-testid="local-mcp-approval-target">
                    {preview.targetLabel}
                  </span>
                </div>
                <div>
                  <span className="block text-eyebrow font-semibold uppercase text-fg-subtle">
                    {t('localMcp.approval.sql.engineLabel')}
                  </span>
                  <span className="font-mono text-fg-base">{preview.engine}</span>
                </div>
                <div>
                  <span className="block text-eyebrow font-semibold uppercase text-fg-subtle">
                    {t('localMcp.approval.sql.limitsLabel')}
                  </span>
                  <span className="text-fg-base">
                    {t('localMcp.approval.sql.limitsValue', {
                      maxRows: preview.maxRows,
                      seconds: Math.round(preview.timeoutMs / 1000),
                    })}
                  </span>
                </div>
                <div>
                  <span className="block text-eyebrow font-semibold uppercase text-fg-subtle">
                    {t('localMcp.approval.postureLabel')}
                  </span>
                  <span className="text-fg-base">{t('localMcp.approval.sql.postureValue')}</span>
                </div>
              </div>

              <div className="space-y-1.5">
                <span className="block text-eyebrow font-semibold uppercase text-fg-subtle">
                  {t('localMcp.approval.sql.queryLabel')}
                </span>
                <pre
                  className="max-h-60 overflow-auto whitespace-pre-wrap break-words rounded-md border border-border-subtle bg-bg-inset p-3 font-mono text-caption text-fg-base"
                  data-testid="local-mcp-approval-sql"
                >
                  {preview.sql}
                </pre>
              </div>

              <div className="flex items-start gap-2.5 rounded-lg border border-warning/40 bg-warning/10 px-3 py-2.5 text-caption text-fg-base">
                <ShieldAlert size={15} className="mt-0.5 shrink-0 text-warning" aria-hidden />
                <p>{t('localMcp.approval.sql.caveat')}</p>
              </div>
            </>
          ) : (
            <>
              <div className="grid grid-cols-2 gap-2 rounded-lg border border-border-subtle bg-bg-inset p-3 text-caption">
                <div className="min-w-0">
                  <span className="block text-eyebrow font-semibold uppercase text-fg-subtle">
                    {t('localMcp.approval.capsule.capsuleLabel')}
                  </span>
                  <span
                    className="block truncate font-mono text-fg-base"
                    title={preview.capsulePath}
                  >
                    {preview.capsulePath}
                  </span>
                </div>
                <div className="min-w-0">
                  <span className="block text-eyebrow font-semibold uppercase text-fg-subtle">
                    {t('localMcp.approval.capsule.targetLabel')}
                  </span>
                  <span
                    className="block truncate font-mono text-fg-base"
                    title={preview.targetPath ?? preview.capsulePath}
                  >
                    {preview.targetPath ?? t('localMcp.approval.capsule.capturedSource')}
                  </span>
                </div>
                <div>
                  <span className="block text-eyebrow font-semibold uppercase text-fg-subtle">
                    {t('localMcp.approval.capsule.sandboxLabel')}
                  </span>
                  <span className="font-mono text-fg-base">
                    {preview.language} · {preview.runtime}
                  </span>
                </div>
                <div>
                  <span className="block text-eyebrow font-semibold uppercase text-fg-subtle">
                    {t('localMcp.approval.capsule.timeoutLabel')}
                  </span>
                  <span className="text-fg-base">
                    {t('localMcp.approval.capsule.timeoutValue', {
                      seconds: Math.round(preview.timeoutMs / 1000),
                    })}
                  </span>
                </div>
              </div>

              <div className="space-y-1.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-eyebrow font-semibold uppercase text-fg-subtle">
                    {t('localMcp.approval.capsule.sourceLabel')}
                  </span>
                  <span className="font-mono text-caption text-fg-subtle">
                    {t('localMcp.approval.capsule.digestMeta', {
                      bytes: preview.sourceBytes,
                      sha256: preview.sourceSha256.slice(0, 16),
                    })}
                  </span>
                </div>
                <pre
                  className="max-h-56 overflow-auto whitespace-pre-wrap break-words rounded-md border border-border-subtle bg-bg-inset p-3 font-mono text-caption text-fg-base"
                  data-testid="local-mcp-approval-source"
                >
                  {preview.sourcePreview}
                </pre>
              </div>

              {preview.sourceTruncated ? (
                <div
                  className="flex items-start gap-2.5 rounded-lg border border-warning/40 bg-warning/10 px-3 py-2.5 text-caption text-fg-base"
                  data-testid="local-mcp-approval-truncated-warning"
                >
                  <AlertTriangle size={15} className="mt-0.5 shrink-0 text-warning" aria-hidden />
                  <p>
                    {t('localMcp.approval.capsule.truncatedWarning', {
                      bytes: preview.sourceBytes,
                      sha256: preview.sourceSha256,
                    })}
                  </p>
                </div>
              ) : null}

              <p className="text-caption text-fg-subtle">
                {t('localMcp.approval.capsule.sandboxHint')}
              </p>
            </>
          )}
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/80 px-5 py-4">
          <span className="text-caption text-fg-subtle">{t('localMcp.approval.oneShotHint')}</span>
          <div className="flex items-center gap-2">
            <button
              ref={denyRef}
              type="button"
              className="button-secondary"
              onClick={deny}
              data-testid="local-mcp-approval-deny"
            >
              {t('localMcp.approval.deny')}
            </button>
            <button
              type="button"
              className="button-primary"
              onClick={allow}
              data-testid="local-mcp-approval-allow"
            >
              {t('localMcp.approval.allowOnce')}
            </button>
          </div>
        </div>
      </OverlayCard>
    </OverlayBackdrop>
  );
}
