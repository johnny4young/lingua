/**
 * Left column of the HTTP workspace: list of saved
 * requests + create / activate / rename / delete affordances.
 *
 * Each row renders the method + name. Click activates the request;
 * double-click on the name starts an inline rename. Trash icon
 * opens a native confirm before deleting (a
 * native confirm matches the "no silent mutation" principle).
 */

import { ArrowDownToLine, Copy, FolderInput, FolderOutput, GitBranch, Pencil, Plus, Trash2 } from 'lucide-react';
import { useState, useRef, useCallback, useEffect, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { HttpRequestV1 } from '../../../shared/httpWorkspaceSchema';
import { emitCommand } from '../../stores/commandBus';
import { useProjectStore } from '../../stores/projectStore';
import { cn } from '../../utils/cn';
import './httpRequestList.css';

export interface HttpRequestListProps {
  requests: ReadonlyArray<HttpRequestV1>;
  activeRequestId: string | null;
  onSelect: (id: string) => void;
  onCreate: () => void;
  onRename: (id: string, name: string) => void;
  onDuplicate: (id: string) => void;
  onDelete: (id: string) => void;
  onOpenPipelines?: () => void;
  pipelineCount?: number;
  /** Between the requests and Import, e.g. the active request's history. */
  footer?: ReactNode;
  /** The side the list meets the editor on: beside it, or above it in a narrow workspace. */
  edge?: 'right' | 'bottom';
}

export function HttpRequestList({
  requests,
  activeRequestId,
  onSelect,
  onCreate,
  onRename,
  onDuplicate,
  onDelete,
  onOpenPipelines,
  pipelineCount = 0,
  footer,
  edge = 'right',
}: HttpRequestListProps) {
  const { t } = useTranslation();
  const hasOpenProject = useProjectStore((s) => s.currentProject !== null);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const renameInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (renamingId !== null) {
      renameInputRef.current?.focus();
      renameInputRef.current?.select();
    }
  }, [renamingId]);

  const handleDeleteClick = useCallback(
    (id: string) => {
      const ok = window.confirm(t('httpWorkspace.requestList.delete.confirm'));
      if (!ok) return;
      onDelete(id);
    },
    [t, onDelete]
  );

  return (
    <div
      data-testid="http-request-list"
      className={cn('flex h-full flex-col overflow-hidden border-border-subtle bg-bg-panel', edge === 'bottom' ? 'border-b' : 'border-r')}
    >
      <header className="flex items-center justify-between gap-2 border-b border-border-subtle px-3 py-2.5">
        <span className="font-mono text-eyebrow uppercase tracking-[0.14em] text-fg-subtle">
          {t('httpWorkspace.requestList.label')}
        </span>
        <div className="flex items-center gap-1">
          {onOpenPipelines ? (
            <button
              type="button"
              onClick={onOpenPipelines}
              aria-label={t('httpWorkspace.pipeline.open')}
              title={t('httpWorkspace.pipeline.open')}
              data-testid="http-pipeline-open"
              className="inline-flex h-[22px] items-center gap-1 rounded-md border border-border-subtle px-1.5 text-fg-subtle transition-colors hover:bg-bg-inset hover:text-fg-base focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/70"
            >
              <GitBranch size={12} aria-hidden="true" />
              {pipelineCount > 0 ? (
                <span className="text-micro tabular-nums">{pipelineCount}</span>
              ) : null}
            </button>
          ) : null}
          <button
            type="button"
            onClick={onCreate}
            aria-label={t('httpWorkspace.requestList.create')}
            title={t('httpWorkspace.requestList.create')}
            data-testid="http-request-list-create"
            className="inline-flex h-[22px] w-[22px] items-center justify-center rounded-md border border-border-subtle text-fg-subtle transition-colors hover:bg-bg-inset hover:text-fg-base focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/70"
          >
            <Plus size={12} aria-hidden="true" />
          </button>
        </div>
      </header>
      <ul
        role="list"
        className="flex-1 overflow-y-auto p-1.5"
        aria-label={t('httpWorkspace.requestList.ariaLabel')}
      >
        {requests.length === 0 ? (
          <li className="px-2 py-3 text-body-sm text-fg-subtle">
            {t('httpWorkspace.requestList.empty')}
          </li>
        ) : null}
        {requests.map((req) => {
          const isActive = req.id === activeRequestId;
          const isRenaming = renamingId === req.id;
          return (
            <li
              key={req.id}
              data-testid="http-request-list-row"
              data-request-id={req.id}
              data-active={isActive}
              // Fixed-height row keeps the chrome stable regardless
              // of method width or localized placeholder length.
              // Reviewer pass — a11y: role="button" + tabIndex +
              // onKeyDown make the row keyboard-activatable. The
              // trash sub-button has its own focus handler. While
              // renaming, the row's tabIndex drops to -1 so the
              // input keeps focus.
              role="button"
              tabIndex={isRenaming ? -1 : 0}
              aria-current={isActive ? 'true' : undefined}
              className={cn(
                'http-request-row mb-0.5 flex min-h-[32px] cursor-pointer items-center gap-2 rounded-md px-2.5 py-1.5 text-body-sm transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/70',
                isActive
                  ? 'bg-bg-inset font-semibold text-fg-base'
                  : 'text-fg-muted hover:bg-bg-inset/60 hover:text-fg-base'
              )}
              onClick={() => {
                if (!isRenaming) onSelect(req.id);
              }}
              onKeyDown={(event) => {
                if (isRenaming) return;
                if (event.key === 'Enter' || event.key === ' ') {
                  event.preventDefault();
                  onSelect(req.id);
                }
              }}
            >
              <span
                data-testid="http-request-list-row-method"
                className="shrink-0 font-mono text-micro font-bold uppercase tracking-[0.04em] text-fg-subtle"
              >
                {req.transport === 'websocket'
                  ? 'WS'
                  : req.transport === 'sse'
                    ? 'SSE'
                    : req.method}
              </span>
              {isRenaming ? (
                <input
                  ref={renameInputRef}
                  type="text"
                  defaultValue={req.name}
                  aria-label={t('httpWorkspace.requestList.rename.aria', { name: req.name })}
                  data-testid="http-request-list-rename-input"
                  className="min-w-0 flex-1 truncate bg-transparent text-body-sm outline-none focus:ring-0"
                  onBlur={(event) => {
                    const next = event.target.value.trim();
                    if (next.length > 0 && next !== req.name) {
                      onRename(req.id, next);
                    }
                    setRenamingId(null);
                  }}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter') {
                      event.currentTarget.blur();
                    } else if (event.key === 'Escape') {
                      setRenamingId(null);
                    }
                  }}
                />
              ) : (
                <span
                  className="min-w-0 flex-1 truncate"
                  title={req.name.length > 0 ? req.name : undefined}
                  onDoubleClick={(event) => {
                    event.stopPropagation();
                    setRenamingId(req.id);
                  }}
                >
                  {req.name.length > 0
                    ? req.name
                    : t('httpWorkspace.requestList.rename.placeholder')}
                </span>
              )}
              {/* Rename, duplicate and delete float over the name's end on hover or focus, so a narrow list keeps the name. */}
              {isRenaming ? null : (
                <span className="http-request-row-actions">
                  <button
                    type="button"
                    onClick={(event) => {
                      event.stopPropagation();
                      setRenamingId(req.id);
                    }}
                    aria-label={t('httpWorkspace.requestList.rename.aria', {
                      name: req.name,
                    })}
                    title={t('httpWorkspace.requestList.rename.title')}
                    data-testid="http-request-list-rename"
                    className="inline-flex h-5 w-5 items-center justify-center rounded text-fg-subtle transition-colors hover:text-fg-base focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/70"
                  >
                    <Pencil size={11} aria-hidden="true" />
                  </button>
                  <button
                    type="button"
                    onClick={(event) => {
                      event.stopPropagation();
                      onDuplicate(req.id);
                    }}
                    aria-label={t('httpWorkspace.requestList.duplicate.aria', {
                      name: req.name,
                    })}
                    title={t('httpWorkspace.requestList.duplicate.title')}
                    data-testid="http-request-list-duplicate"
                    className="inline-flex h-5 w-5 items-center justify-center rounded text-fg-subtle transition-colors hover:text-fg-base focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/70"
                  >
                    <Copy size={11} aria-hidden="true" />
                  </button>
                  <button
                    type="button"
                    onClick={(event) => {
                      event.stopPropagation();
                      handleDeleteClick(req.id);
                    }}
                    aria-label={t('httpWorkspace.requestList.delete.aria', {
                      name: req.name,
                    })}
                    title={t('httpWorkspace.requestList.delete.title')}
                    data-testid="http-request-list-delete"
                    className="inline-flex h-5 w-5 items-center justify-center rounded text-fg-subtle transition-colors hover:text-error-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/70"
                  >
                    <Trash2 size={11} aria-hidden="true" />
                  </button>
                </span>
              )}
            </li>
          );
        })}
      </ul>
      {footer}
      {hasOpenProject ? (
        <div
          data-testid="http-project-lingua-sync"
          className="flex shrink-0 items-center gap-1 border-t border-border-subtle px-2 py-1.5"
        >
          <button
            type="button"
            onClick={() =>
              void import('../../runtime/projectLinguaSync').then((m) =>
                m.exportHttpToProjectLingua()
              )
            }
            data-testid="http-lingua-export"
            className="focus-ring inline-flex flex-1 items-center justify-center gap-1.5 rounded-md border border-border-subtle px-2 py-1 text-micro text-fg-muted transition-colors hover:bg-bg-inset hover:text-fg-base"
          >
            <FolderOutput size={11} aria-hidden="true" />
            <span>{t('projectLingua.exportShort')}</span>
          </button>
          <button
            type="button"
            onClick={() =>
              void import('../../runtime/projectLinguaSync').then((m) =>
                m.importHttpFromProjectLingua()
              )
            }
            data-testid="http-lingua-import"
            className="focus-ring inline-flex flex-1 items-center justify-center gap-1.5 rounded-md border border-border-subtle px-2 py-1 text-micro text-fg-muted transition-colors hover:bg-bg-inset hover:text-fg-base"
          >
            <FolderInput size={11} aria-hidden="true" />
            <span>{t('projectLingua.importShort')}</span>
          </button>
        </div>
      ) : null}
      <button
        type="button"
        onClick={() => emitCommand('overlay.openImport')}
        data-testid="http-request-list-import"
        className="focus-ring flex min-h-9 w-full shrink-0 items-center gap-2 border-t border-border-subtle px-3 py-2 text-left text-body-sm text-fg-muted transition-colors hover:bg-bg-panel-alt hover:text-fg-base"
      >
        <ArrowDownToLine size={12} aria-hidden="true" className="shrink-0" />
        <span className="min-w-0">{t('httpWorkspace.empty.importAction')}</span>
      </button>
    </div>
  );
}
