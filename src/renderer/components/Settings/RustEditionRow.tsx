import { useTranslation } from 'react-i18next';
import { RUST_EDITION_PREFERENCES } from '../../../shared/rustEdition';
import { useSettingsStore } from '../../stores/settingsStore';
import { appPlatform } from '../../utils/appPlatform';
import { cn } from '../../utils/cn';
import { SpecRow } from '../ui/SpecRow';

/** Desktop Settings → Languages row: the Rust edition Run, Debug and Format use. */
export function RustEditionRow() {
  const { t } = useTranslation();
  const selected = useSettingsStore((state) => state.rustEdition);
  const setRustEdition = useSettingsStore((state) => state.setRustEdition);
  if (appPlatform() !== 'desktop') return null;

  const label = t('settings.languages.rustEdition.label');
  return (
    <SpecRow
      searchTargetId="languages-rust-edition"
      label={label}
      control={
        <div role="group" aria-label={label} className="flex rounded-[7px] border border-border-subtle bg-bg-inset p-0.5">
          {RUST_EDITION_PREFERENCES.map((edition) => (
            <button
              key={edition}
              type="button"
              aria-pressed={selected === edition}
              onClick={() => setRustEdition(edition)}
              data-testid={`settings-rust-edition-${edition}`}
              className={cn(
                'h-6 rounded-[5px] px-2.5 text-body-sm font-medium',
                selected === edition ? 'bg-bg-panel text-fg-base shadow-e1' : 'text-fg-muted hover:text-fg-base'
              )}
            >
              {edition === 'auto' ? t('settings.languages.rustEdition.auto') : edition}
            </button>
          ))}
        </div>
      }
    />
  );
}
