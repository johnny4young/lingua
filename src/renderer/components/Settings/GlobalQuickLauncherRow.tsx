import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  GLOBAL_QUICK_LAUNCHER_PRESETS,
  type GlobalQuickLauncherFailureReason,
  type GlobalQuickLauncherPreset,
} from '../../../shared/globalQuickLauncher';
import { useSettingsStore } from '../../stores/settingsStore';
import { SettingsSection, SpecCard, SpecRow } from '../ui/SpecRow';
import { StatusBadge } from '../ui/StatusBadge';

function formatPresetLabel(preset: GlobalQuickLauncherPreset): string {
  const isMac =
    (typeof window !== 'undefined' && window.lingua?.platform === 'darwin') ||
    (typeof navigator !== 'undefined' && /Mac/i.test(navigator.platform));
  return preset
    .replace('CommandOrControl', isMac ? '⌘' : 'Ctrl')
    .replace('Alt', isMac ? '⌥' : 'Alt')
    .replace('Shift', isMac ? '⇧' : 'Shift')
    .replace(/\+/g, isMac ? '' : '+');
}

export function GlobalQuickLauncherRow() {
  const { t } = useTranslation();
  const enabled = useSettingsStore((s) => s.globalQuickLauncherEnabled);
  const shortcut = useSettingsStore((s) => s.globalQuickLauncherShortcut);
  const setEnabled = useSettingsStore((s) => s.setGlobalQuickLauncherEnabled);
  const setShortcut = useSettingsStore((s) => s.setGlobalQuickLauncherShortcut);

  const [busy, setBusy] = useState(false);
  const [errorReason, setErrorReason] = useState<GlobalQuickLauncherFailureReason | null>(null);
  const mutationSeqRef = useRef(0);

  const bridge = typeof window !== 'undefined' ? window.lingua?.quickLauncher : undefined;
  const isDesktopAvailable = Boolean(bridge && window.lingua?.platform !== 'web');

  // The opt-in survives a failed boot registration, so show why the hotkey is not live.
  useEffect(() => {
    if (!isDesktopAvailable || !bridge || !enabled) return;
    let cancelled = false;
    const seq = mutationSeqRef.current;
    void bridge
      .get()
      .then((state) => {
        if (!cancelled && mutationSeqRef.current === seq && !state.ok) {
          setErrorReason(state.reason ?? 'shortcut-conflict');
        }
      })
      .catch(() => {
        // Status probe only; the toggle still works.
      });
    return () => {
      cancelled = true;
    };
  }, [isDesktopAvailable, bridge, enabled]);

  const applyConfig = async (nextEnabled: boolean, nextShortcut: GlobalQuickLauncherPreset) => {
    mutationSeqRef.current += 1;
    setErrorReason(null);
    if (!bridge) return;
    setBusy(true);
    try {
      const result = await bridge.set({ enabled: nextEnabled, shortcut: nextShortcut });
      if (!result.ok) {
        setErrorReason(result.reason ?? 'shortcut-conflict');
        setEnabled(false);
        return;
      }
      setErrorReason(null);
      setEnabled(result.enabled);
      setShortcut(nextShortcut);
    } finally {
      setBusy(false);
    }
  };

  return (
    <SettingsSection eyebrow={t('settings.quickLauncher.title')}>
      <SpecCard>
        <SpecRow
          label={t('settings.quickLauncher.toggleLabel')}
          description={t('settings.quickLauncher.description')}
          last={!isDesktopAvailable}
          control={
            isDesktopAvailable ? (
              <label className="inline-flex cursor-pointer items-center gap-2 text-body-sm text-fg-base">
                <input
                  type="checkbox"
                  checked={enabled}
                  disabled={busy}
                  data-testid="quick-launcher-toggle"
                  onChange={(e) => void applyConfig(e.target.checked, shortcut)}
                  className="h-4 w-4 rounded border-border-default accent-accent"
                />
                <span>
                  {enabled
                    ? t('settings.quickLauncher.enabled')
                    : t('settings.quickLauncher.disabled')}
                </span>
              </label>
            ) : (
              <StatusBadge tone="neutral">{t('settings.quickLauncher.desktopOnly')}</StatusBadge>
            )
          }
        />
        {isDesktopAvailable ? (
          <SpecRow
            label={t('settings.quickLauncher.shortcutLabel')}
            last={!errorReason}
            control={
              <select
                value={shortcut}
                disabled={busy}
                aria-label={t('settings.quickLauncher.shortcutLabel')}
                data-testid="quick-launcher-shortcut"
                onChange={(e) => {
                  const next = e.target.value as GlobalQuickLauncherPreset;
                  setShortcut(next);
                  if (enabled) {
                    void applyConfig(true, next);
                  }
                }}
                className="rounded-md border border-border-default bg-bg-inset px-2.5 py-1 font-mono text-caption text-fg-base"
              >
                {GLOBAL_QUICK_LAUNCHER_PRESETS.map((preset) => (
                  <option key={preset} value={preset}>
                    {formatPresetLabel(preset)}
                  </option>
                ))}
              </select>
            }
          />
        ) : null}
        {errorReason ? (
          <div
            role="alert"
            data-testid="quick-launcher-error"
            className="px-4 py-2.5 text-caption text-error"
          >
            {errorReason === 'shortcut-conflict'
              ? t('settings.quickLauncher.conflictError')
              : t('settings.quickLauncher.unavailableError')}
          </div>
        ) : null}
      </SpecCard>
    </SettingsSection>
  );
}
