import { Database, FilePlus2, Plus, Sparkles } from 'lucide-react';
import { useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { SQL_IMPORT_FILE_ACCEPT } from '../../../shared/sqlWorkspace';
import { EmptyState } from '../ui/EmptyState';

/**
 * Actionable empty state for the SQL workspace.
 *
 * A brand-new SQL workspace has no queries AND no tables, so the old
 * "New query" CTA alone dropped the user onto a query with nothing to
 * SELECT from. The real first move for most people is loading data, so
 * this surfaces a secondary "Import data" affordance (CSV / JSON /
 * Parquet) next to "New query" — the same import flow as Import data in
 * the connection bar — plus Try a sample table.
 */
export function SqlEmptyState({
  onCreate,
  onImportFile,
  onImportFiles,
  onTrySample,
  isCreatingSample = false,
}: {
  onCreate: () => void;
  onImportFile: (file: File) => void;
  onImportFiles?: (files: ReadonlyArray<File>) => void;
  /** Creates the in-memory sample table and opens a SELECT over it. */
  onTrySample?: () => void;
  isCreatingSample?: boolean;
}) {
  const { t } = useTranslation();
  const inputRef = useRef<HTMLInputElement | null>(null);

  return (
    <div
      data-testid="sql-workspace-empty"
      className="h-full overflow-y-auto"
    >
      <div className="grid min-h-full place-items-center px-6 py-6">
        <EmptyState
          icon={<Database size={19} aria-hidden="true" />}
          title={t('sqlWorkspace.empty.title')}
          action={
            <div className="flex flex-wrap items-center justify-center gap-2">
              <button
                type="button"
                onClick={onCreate}
                data-testid="sql-workspace-empty-create"
                className="focus-ring inline-flex items-center gap-2 rounded-md bg-accent px-3.5 py-2 text-body-sm font-semibold text-fg-on-accent transition-colors hover:bg-accent-hover"
              >
                <Plus size={13} aria-hidden="true" />
                {t('sqlWorkspace.empty.cta')}
              </button>
              <button
                type="button"
                onClick={() => inputRef.current?.click()}
                data-testid="sql-workspace-empty-import"
                className="focus-ring inline-flex items-center gap-2 rounded-md border border-border-subtle bg-bg-panel-alt px-3.5 py-2 text-body-sm font-medium text-fg-muted transition-colors hover:border-border-strong hover:bg-bg-panel hover:text-fg-base"
              >
                <FilePlus2 size={13} aria-hidden="true" />
                {t('sqlWorkspace.import.button')}
              </button>
              {onTrySample ? (
                <button
                  type="button"
                  onClick={onTrySample}
                  disabled={isCreatingSample}
                  data-testid="sql-workspace-empty-sample"
                  className="focus-ring inline-flex items-center gap-2 rounded-md border border-border-subtle bg-bg-panel-alt px-3.5 py-2 text-body-sm font-medium text-fg-muted transition-colors hover:border-border-strong hover:bg-bg-panel hover:text-fg-base disabled:opacity-40"
                >
                  <Sparkles size={13} aria-hidden="true" />
                  {t('sqlWorkspace.sample.cta')}
                </button>
              ) : null}
              <input
                ref={inputRef}
                type="file"
                multiple={onImportFiles !== undefined}
                accept={SQL_IMPORT_FILE_ACCEPT}
                data-testid="sql-workspace-empty-import-input"
                className="hidden"
                onChange={(event) => {
                  const files = Array.from(event.target.files ?? []);
                  if (files.length > 1 && onImportFiles) onImportFiles(files);
                  else if (files[0]) onImportFile(files[0]);
                  event.target.value = '';
                }}
              />
            </div>
          }
        />
      </div>
    </div>
  );
}
