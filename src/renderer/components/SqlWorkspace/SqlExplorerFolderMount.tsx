import { FolderOpen, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { SqlLocalMountedFolder } from '../../../shared/sqlLocal';

export interface SqlExplorerFolderMountProps {
  mounted: SqlLocalMountedFolder | null;
  isBusy: boolean;
  projectName?: string | null;
  onMountProject?: () => void;
  onPickFolder: () => void;
  onUnmount: () => void;
}

const ACTION_BUTTON =
  'focus-ring inline-flex h-[18px] items-center gap-1 rounded border border-border-default bg-bg-panel-alt px-1.5 font-mono text-micro text-fg-muted transition-colors hover:border-border-strong hover:text-fg-base disabled:cursor-not-allowed disabled:opacity-40';

const ICON_ACTION =
  'focus-ring inline-flex h-4 w-4 shrink-0 items-center justify-center rounded text-fg-subtle transition-colors hover:bg-bg-panel-alt hover:text-fg-base disabled:cursor-not-allowed disabled:opacity-40';

export function SqlExplorerFolderMount({
  mounted,
  isBusy,
  projectName,
  onMountProject,
  onPickFolder,
  onUnmount,
}: SqlExplorerFolderMountProps) {
  const { t } = useTranslation();

  if (mounted) {
    return (
      <div
        data-testid="sql-explorer-mounted-folder"
        style={{ paddingLeft: 20 }}
        className="flex h-6 items-center gap-1.5 pr-2 font-mono text-caption"
      >
        <FolderOpen size={11} aria-hidden="true" className="shrink-0 text-accent-fg" />
        <span
          data-testid="sql-explorer-mounted-folder-name"
          title={t('sqlWorkspace.explorer.mountedFolderTitle', { name: mounted.name })}
          className="min-w-0 flex-1 truncate text-fg-base"
        >
          {mounted.name}
        </span>
        <span className="shrink-0 rounded border border-border-default px-1 text-micro uppercase text-fg-subtle">
          {t('sqlWorkspace.connection.readOnlyShort')}
        </span>
        <button
          type="button"
          disabled={isBusy}
          onClick={onPickFolder}
          aria-label={t('sqlWorkspace.explorer.changeMountedFolder')}
          title={t('sqlWorkspace.explorer.changeMountedFolder')}
          data-testid="sql-explorer-change-folder"
          className={ICON_ACTION}
        >
          <FolderOpen size={11} aria-hidden="true" />
        </button>
        <button
          type="button"
          disabled={isBusy}
          onClick={onUnmount}
          aria-label={t('sqlWorkspace.explorer.unmountFolderAria', { name: mounted.name })}
          title={t('sqlWorkspace.explorer.unmountFolder')}
          data-testid="sql-explorer-unmount-folder"
          className={ICON_ACTION}
        >
          <X size={11} aria-hidden="true" />
        </button>
      </div>
    );
  }

  return (
    <div
      data-testid="sql-explorer-folder-actions"
      style={{ paddingLeft: 20 }}
      className="flex min-h-6 flex-wrap items-center gap-1 py-0.5 pr-2"
    >
      <button
        type="button"
        disabled={isBusy}
        onClick={onPickFolder}
        data-testid="sql-explorer-mount-folder"
        className={ACTION_BUTTON}
      >
        <FolderOpen size={10} aria-hidden="true" />
        <span>{t('sqlWorkspace.explorer.mountFolder')}</span>
      </button>
      {onMountProject && projectName ? (
        <button
          type="button"
          disabled={isBusy}
          onClick={onMountProject}
          title={t('sqlWorkspace.explorer.mountProjectTitle', { name: projectName })}
          data-testid="sql-explorer-mount-project"
          className={ACTION_BUTTON}
        >
          <span className="max-w-[7.5rem] truncate">{projectName}</span>
        </button>
      ) : null}
    </div>
  );
}
