import { FolderInput, FolderOutput } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { useProjectStore } from '../../stores/projectStore';

interface ProjectLinguaSyncButtonsProps {
  readonly surface: 'http' | 'sql';
  readonly className?: string;
}

export function ProjectLinguaSyncButtons({ surface, className }: ProjectLinguaSyncButtonsProps) {
  const { t } = useTranslation();
  const hasOpenProject = useProjectStore((s) => s.currentProject !== null);
  if (!hasOpenProject) return null;

  const handleExport = () => {
    void import('../../runtime/projectLinguaSync').then((m) =>
      surface === 'http' ? m.exportHttpToProjectLingua() : m.exportSqlToProjectLingua()
    );
  };
  const handleImport = () => {
    void import('../../runtime/projectLinguaSync').then((m) =>
      surface === 'http' ? m.importHttpFromProjectLingua() : m.importSqlFromProjectLingua()
    );
  };

  return (
    <div
      data-testid={`${surface}-project-lingua-sync`}
      className={className ?? 'flex shrink-0 items-center gap-1 border-t border-border-subtle px-2 py-1.5'}
    >
      <button
        type="button"
        onClick={handleExport}
        data-testid={`${surface}-lingua-export`}
        className="focus-ring inline-flex flex-1 items-center justify-center gap-1.5 rounded-md border border-border-subtle px-2 py-1 text-micro text-fg-muted transition-colors hover:bg-bg-inset hover:text-fg-base"
      >
        <FolderOutput size={11} aria-hidden="true" />
        <span>{t('projectLingua.exportShort')}</span>
      </button>
      <button
        type="button"
        onClick={handleImport}
        data-testid={`${surface}-lingua-import`}
        className="focus-ring inline-flex flex-1 items-center justify-center gap-1.5 rounded-md border border-border-subtle px-2 py-1 text-micro text-fg-muted transition-colors hover:bg-bg-inset hover:text-fg-base"
      >
        <FolderInput size={11} aria-hidden="true" />
        <span>{t('projectLingua.importShort')}</span>
      </button>
    </div>
  );
}
