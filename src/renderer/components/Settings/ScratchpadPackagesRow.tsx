import { useEffect, useState, type FormEvent } from 'react';
import { Package, Trash2, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import {
  isValidScratchpadPackageSpec,
  type ScratchpadPackageFailureReason,
  type ScratchpadPackageInfo,
  type ScratchpadPackageMutationResult,
} from '../../../shared/scratchpadPackages';
import { SettingsSection, SpecCard, SpecRow } from '../ui/SpecRow';
import { StatusBadge } from '../ui/StatusBadge';

interface PackageError {
  readonly message: string;
  readonly detail?: string;
}

const FAILURE_KEYS: Partial<Record<ScratchpadPackageFailureReason, string>> = {
  'invalid-spec': 'settings.scratchpadPackages.invalidSpec',
  'npm-not-found': 'settings.scratchpadPackages.npmNotFound',
  timeout: 'settings.scratchpadPackages.timeout',
};

export function ScratchpadPackagesRow() {
  const { t } = useTranslation();
  const bridge =
    typeof window !== 'undefined' ? window.lingua?.dependencies?.scratchpad : undefined;
  const isDesktopAvailable = Boolean(bridge && window.lingua?.platform !== 'web');

  const [packages, setPackages] = useState<readonly ScratchpadPackageInfo[]>([]);
  const [specInput, setSpecInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<PackageError | null>(null);

  const failureFor = (res: ScratchpadPackageMutationResult, fallbackKey: string): PackageError => ({
    message: t((res.reason && FAILURE_KEYS[res.reason]) || fallbackKey),
    detail: res.detail,
  });

  useEffect(() => {
    if (!isDesktopAvailable || !bridge) return;
    let cancelled = false;
    void bridge
      .list()
      .then((state) => {
        if (!cancelled) setPackages(state.packages);
      })
      .catch(() => {
        // ignore transient load failure
      });
    return () => {
      cancelled = true;
    };
  }, [isDesktopAvailable, bridge]);

  const handleInstall = async (event: FormEvent) => {
    event.preventDefault();
    if (!bridge) return;
    const trimmed = specInput.trim();
    if (!isValidScratchpadPackageSpec(trimmed)) {
      setError({ message: t('settings.scratchpadPackages.invalidSpec') });
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const res = await bridge.install([trimmed]);
      setPackages(res.packages);
      if (!res.ok) {
        setError(failureFor(res, 'settings.scratchpadPackages.installFailed'));
      } else {
        setSpecInput('');
      }
    } finally {
      setBusy(false);
    }
  };

  const handleRemove = async (name: string) => {
    if (!bridge) return;
    setBusy(true);
    setError(null);
    try {
      const res = await bridge.remove(name);
      setPackages(res.packages);
      if (!res.ok) {
        setError(failureFor(res, 'settings.scratchpadPackages.removeFailed'));
      }
    } finally {
      setBusy(false);
    }
  };

  const handleClear = async () => {
    if (!bridge) return;
    setBusy(true);
    setError(null);
    try {
      const res = await bridge.clear();
      setPackages(res.packages);
    } finally {
      setBusy(false);
    }
  };

  return (
    <SettingsSection eyebrow={t('settings.scratchpadPackages.title')}>
      <SpecCard>
        <SpecRow
          label={t('settings.scratchpadPackages.label')}
          description={t('settings.scratchpadPackages.description')}
          last={!isDesktopAvailable}
          control={
            isDesktopAvailable ? (
              <div className="flex items-center gap-2">
                <StatusBadge tone={packages.length > 0 ? 'success' : 'neutral'}>
                  {t('settings.scratchpadPackages.count', { count: packages.length })}
                </StatusBadge>
                {packages.length > 0 ? (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void handleClear()}
                    data-testid="scratchpad-packages-clear"
                    className="button-ghost inline-flex items-center gap-1 text-caption"
                  >
                    <Trash2 size={12} aria-hidden="true" />
                    {t('settings.scratchpadPackages.clear')}
                  </button>
                ) : null}
              </div>
            ) : (
              <StatusBadge tone="neutral">
                {t('settings.scratchpadPackages.desktopOnly')}
              </StatusBadge>
            )
          }
        />
        {isDesktopAvailable ? (
          <div className="space-y-3 px-4 py-3">
            <form onSubmit={(e) => void handleInstall(e)} noValidate className="flex items-center gap-2">
              <input
                type="text"
                value={specInput}
                disabled={busy}
                onChange={(e) => {
                  setSpecInput(e.target.value);
                  if (error) setError(null);
                }}
                placeholder={t('settings.scratchpadPackages.placeholder')}
                aria-label={t('settings.scratchpadPackages.placeholder')}
                data-testid="scratchpad-packages-input"
                className="min-w-0 flex-1 rounded-md border border-border-default bg-bg-inset px-2.5 py-1.5 font-mono text-caption text-fg-base placeholder:text-fg-subtle"
              />
              <button
                type="submit"
                disabled={busy || specInput.trim().length === 0}
                data-testid="scratchpad-packages-install"
                className="button-primary inline-flex items-center gap-1.5 px-3 py-1.5 text-caption"
              >
                <Package size={12} aria-hidden="true" />
                {busy
                  ? t('settings.scratchpadPackages.installing')
                  : t('settings.scratchpadPackages.install')}
              </button>
            </form>
            {error ? (
              <div role="alert" className="space-y-1">
                <p className="text-caption text-error">{error.message}</p>
                {error.detail ? (
                  <pre
                    data-testid="scratchpad-packages-error-detail"
                    className="max-h-24 overflow-auto whitespace-pre-wrap break-words font-mono text-micro text-fg-subtle"
                  >
                    {error.detail}
                  </pre>
                ) : null}
              </div>
            ) : null}
            {packages.length > 0 ? (
              <ul className="flex flex-wrap gap-1.5" data-testid="scratchpad-packages-list">
                {packages.map((pkg) => (
                  <li
                    key={pkg.name}
                    className="inline-flex items-center gap-1.5 rounded-md border border-border-subtle bg-bg-inset px-2 py-1 font-mono text-micro text-fg-base"
                  >
                    <span>
                      {pkg.name}
                      <span className="ml-1 text-fg-subtle">{pkg.version}</span>
                    </span>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void handleRemove(pkg.name)}
                      aria-label={t('settings.scratchpadPackages.removeAria', { name: pkg.name })}
                      className="rounded p-0.5 text-fg-subtle hover:bg-bg-panel hover:text-fg-base"
                    >
                      <X size={11} aria-hidden="true" />
                    </button>
                  </li>
                ))}
              </ul>
            ) : null}
          </div>
        ) : null}
      </SpecCard>
    </SettingsSection>
  );
}
