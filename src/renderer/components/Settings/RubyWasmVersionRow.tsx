import { useTranslation } from 'react-i18next';
import { RUBY_WASM_VERSIONS } from '../../../shared/rubyWasmVersion';
import { useSettingsStore } from '../../stores/settingsStore';
import { cn } from '../../utils/cn';
import { SpecRow } from '../ui/SpecRow';

export interface RubyWasmVersionRowProps {
  last?: boolean;
}

/** Settings → Languages row: chooses between bundled Ruby 4.0 (default) and Ruby 3.4 WASM. */
export function RubyWasmVersionRow({ last = false }: RubyWasmVersionRowProps = {}) {
  const { t } = useTranslation();
  const selected = useSettingsStore((state) => state.rubyWasmVersion);
  const setRubyWasmVersion = useSettingsStore((state) => state.setRubyWasmVersion);

  const label = t('settings.languages.rubyWasmVersion.label');
  return (
    <SpecRow
      last={last}
      searchTargetId="languages-ruby-wasm-version"
      label={label}
      control={
        <div
          role="group"
          aria-label={label}
          className="flex rounded-[7px] border border-border-subtle bg-bg-inset p-0.5"
        >
          {RUBY_WASM_VERSIONS.map((version) => (
            <button
              key={version}
              type="button"
              aria-pressed={selected === version}
              onClick={() => setRubyWasmVersion(version)}
              data-testid={`settings-ruby-wasm-version-${version}`}
              className={cn(
                'h-6 rounded-[5px] px-2.5 text-body-sm font-medium',
                selected === version
                  ? 'bg-bg-panel text-fg-base shadow-e1'
                  : 'text-fg-muted hover:text-fg-base'
              )}
            >
              {version}
            </button>
          ))}
        </div>
      }
    />
  );
}
