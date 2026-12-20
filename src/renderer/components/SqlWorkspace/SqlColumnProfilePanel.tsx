import { Loader2, RotateCcw } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type {
  SqlColumnProfile,
  SqlColumnProfileOutcome,
} from '../../runtime/sqlColumnProfile';
import { cn } from '../../utils/cn';

interface SqlColumnProfilePanelProps {
  outcome: SqlColumnProfileOutcome | null;
  isLoading: boolean;
  onRetry: () => void;
  onCancel?: () => void;
}

/** Long float aggregates (average, std. deviation, null %) read better at up to 4 decimals. */
function formatProfileValue(value: unknown): string {
  const text = String(value);
  if (!/^-?\d+\.\d{5,}$/u.test(text)) return text;
  return String(Number(Number(text).toFixed(4)));
}

function clampNullPercent(raw: SqlColumnProfile['nullPercentage']): number {
  if (raw === null || raw === undefined) return 0;
  const num = Number(raw);
  if (!Number.isFinite(num)) return 0;
  return Math.max(0, Math.min(100, num));
}

/**
 * Compact 1-row-per-column summary grid for the SQL results Profile tab.
 * Profile data stays local and ephemeral so it cannot be confused with a saved
 * SQL run or a replayable history item.
 */
export function SqlColumnProfilePanel({
  outcome,
  isLoading,
  onRetry,
  onCancel,
}: SqlColumnProfilePanelProps) {
  const { t } = useTranslation();
  const cancelled = outcome?.status === 'cancelled';
  const failed =
    outcome !== null &&
    !cancelled &&
    outcome.status !== 'success' &&
    outcome.status !== 'too-large';
  const failureMessage =
    outcome !== null && 'errorMessage' in outcome ? outcome.errorMessage : undefined;
  const profiles =
    outcome?.status === 'success' || outcome?.status === 'too-large'
      ? outcome.profiles
      : [];
  const na = t('sqlWorkspace.profile.notAvailable');

  const renderCell = (value: string | number | null) =>
    value === null ? (
      <span className="text-fg-subtle">{na}</span>
    ) : (
      <span title={String(value)}>{formatProfileValue(value)}</span>
    );

  return (
    <section
      data-testid="sql-column-profile-panel"
      aria-label={t('sqlWorkspace.profile.title')}
      aria-busy={isLoading}
      className="flex min-h-0 flex-1 flex-col overflow-hidden bg-bg-base"
    >
      {isLoading ? (
        <div
          role="status"
          data-testid="sql-column-profile-loading"
          className="grid flex-1 place-items-center px-5 py-16 text-center text-body-sm text-fg-subtle"
        >
          <div className="flex flex-col items-center gap-3">
            <span className="inline-flex items-center gap-2">
              <Loader2 size={15} aria-hidden="true" className="animate-spin" />
              {t('sqlWorkspace.profile.loading')}
            </span>
            {onCancel ? (
              <button
                type="button"
                onClick={onCancel}
                data-testid="sql-column-profile-cancel"
                className="inline-flex items-center rounded-md border border-border-default bg-bg-panel px-2.5 py-1 text-caption font-medium text-fg-muted transition-colors hover:border-border-strong hover:bg-bg-panel-alt hover:text-fg-base focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60"
              >
                {t('sqlWorkspace.run.cancel')}
              </button>
            ) : null}
          </div>
        </div>
      ) : cancelled ? (
        <div className="grid flex-1 place-items-center px-5 py-16 text-center">
          <div role="status" data-testid="sql-column-profile-cancelled" className="max-w-sm">
            <p className="text-body-sm text-fg-muted">
              {t('sqlWorkspace.profile.cancelled')}
            </p>
            <button
              type="button"
              onClick={onRetry}
              data-testid="sql-column-profile-retry"
              className="mt-3 inline-flex items-center gap-1.5 rounded-md border border-border-default bg-bg-panel px-2.5 py-1.5 text-caption font-medium text-fg-base transition-colors hover:border-border-strong hover:bg-bg-panel-alt focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60"
            >
              <RotateCcw size={12} aria-hidden="true" />
              {t('sqlWorkspace.profile.retry')}
            </button>
          </div>
        </div>
      ) : failed ? (
        <div className="grid flex-1 place-items-center px-5 py-16 text-center">
          <div role="alert" data-testid="sql-column-profile-error" className="max-w-sm">
            <p className="text-body-sm font-medium text-error-fg">
              {t('sqlWorkspace.profile.error')}
            </p>
            {failureMessage ? (
              <p className="mt-1 text-caption text-fg-subtle">{failureMessage}</p>
            ) : null}
            <button
              type="button"
              onClick={onRetry}
              data-testid="sql-column-profile-retry"
              className="mt-3 inline-flex items-center gap-1.5 rounded-md border border-border-default bg-bg-panel px-2.5 py-1.5 text-caption font-medium text-fg-base transition-colors hover:border-border-strong hover:bg-bg-panel-alt focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60"
            >
              <RotateCcw size={12} aria-hidden="true" />
              {t('sqlWorkspace.profile.retry')}
            </button>
          </div>
        </div>
      ) : profiles.length === 0 ? (
        <p
          data-testid="sql-column-profile-empty"
          className="grid flex-1 place-items-center px-5 py-16 text-center text-body-sm text-fg-subtle"
        >
          {t('sqlWorkspace.profile.empty')}
        </p>
      ) : (
        <div className="min-h-0 flex-1 overflow-auto">
          {outcome?.status === 'too-large' ? (
            <p className="mx-3 mt-2 rounded-md border border-warning-border bg-warning-bg px-2.5 py-1.5 text-caption text-warning-fg">
              {t('sqlWorkspace.profile.truncated')}
            </p>
          ) : null}
          <table
            aria-label={t('sqlWorkspace.profile.columns')}
            className="w-full border-collapse text-left font-mono text-caption"
          >
            <thead className="sticky top-0 z-10 border-b border-border-subtle bg-bg-panel text-eyebrow uppercase tracking-wider text-fg-subtle">
              <tr>
                <th scope="col" className="py-2 pl-3 pr-3 font-medium">
                  {t('sqlWorkspace.profile.columnHeader')}
                </th>
                <th scope="col" className="py-2 pr-3 font-medium">
                  {t('sqlWorkspace.profile.typeHeader')}
                </th>
                <th scope="col" className="py-2 pr-3 font-medium">
                  {t('sqlWorkspace.profile.nulls')}
                </th>
                <th scope="col" className="py-2 pr-3 text-right font-medium">
                  {t('sqlWorkspace.profile.unique')}
                </th>
                <th scope="col" className="py-2 pr-3 font-medium">
                  {t('sqlWorkspace.profile.minimum')}
                </th>
                <th scope="col" className="py-2 pr-3 font-medium">
                  {t('sqlWorkspace.profile.maximum')}
                </th>
                <th scope="col" className="py-2 pr-3 text-right font-medium">
                  {t('sqlWorkspace.profile.average')}
                </th>
                <th scope="col" className="py-2 pr-3 text-right font-medium">
                  {t('sqlWorkspace.profile.standardDeviation')}
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border-subtle">
              {profiles.map((profile, index) => {
                const nullPct = clampNullPercent(profile.nullPercentage);
                const hasNulls = nullPct > 0;
                return (
                  <tr
                    key={`${profile.columnName}:${index}`}
                    data-testid="sql-column-profile-item"
                    className="hover:bg-bg-panel-alt/60"
                  >
                    <td className="max-w-[14rem] truncate py-1.5 pl-3 pr-3 font-semibold text-fg-base" title={profile.columnName}>
                      {profile.columnName}
                    </td>
                    <td className="whitespace-nowrap py-1.5 pr-3">
                      <span className="rounded-sm bg-bg-panel-alt px-1.5 py-0.5 text-eyebrow text-fg-muted">
                        {profile.columnType}
                      </span>
                    </td>
                    <td className="whitespace-nowrap py-1.5 pr-3">
                      {profile.nullPercentage === null ? (
                        <span className="text-fg-subtle">{na}</span>
                      ) : (
                        <span className="inline-flex items-center gap-2 tabular-nums">
                          <span
                            aria-hidden="true"
                            className="h-1.5 w-12 overflow-hidden rounded-full bg-bg-inset"
                          >
                            <span
                              className={cn(
                                'block h-full rounded-full',
                                hasNulls ? 'bg-warning-fg' : 'bg-border-strong'
                              )}
                              style={{ width: `${nullPct}%` }}
                            />
                          </span>
                          <span className={cn(hasNulls ? 'text-warning-fg' : 'text-fg-muted')}>
                            {`${formatProfileValue(profile.nullPercentage)}%`}
                          </span>
                        </span>
                      )}
                    </td>
                    <td className="whitespace-nowrap py-1.5 pr-3 text-right tabular-nums text-fg-base">
                      {renderCell(profile.approximateUnique)}
                    </td>
                    <td className="max-w-[11rem] truncate py-1.5 pr-3 text-fg-base">
                      {renderCell(profile.min)}
                    </td>
                    <td className="max-w-[11rem] truncate py-1.5 pr-3 text-fg-base">
                      {renderCell(profile.max)}
                    </td>
                    <td className="whitespace-nowrap py-1.5 pr-3 text-right tabular-nums text-fg-base">
                      {renderCell(profile.average)}
                    </td>
                    <td className="whitespace-nowrap py-1.5 pr-3 text-right tabular-nums text-fg-base">
                      {renderCell(profile.standardDeviation)}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
