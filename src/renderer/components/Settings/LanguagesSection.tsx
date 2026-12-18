import { useTranslation } from 'react-i18next';
import { SettingsSection, SpecCard } from '../ui/SpecRow';
import { GoLanguageIntelligenceRow } from './GoLanguageIntelligenceRow';
import { LanguageSupportScorecard } from './LanguageSupportScorecard';
import { RubyRuntimeRow } from './RubyRuntimeRow';
import { RubyWasmVersionRow } from './RubyWasmVersionRow';
import { RustEditionRow } from './RustEditionRow';
import { RustLanguageIntelligenceRow } from './RustLanguageIntelligenceRow';
import { ScratchpadPackagesRow } from './ScratchpadPackagesRow';
import { ToolchainBinaryRow } from './ToolchainBinaryRow';

/**
 * Dedicated Settings tab for
 * per-language configuration. Aggregates the at-a-glance capability
 * scorecard plus the existing per-language preference rows (Rust LSP
 * path, Go LSP path, Ruby runtime preference) that used to live
 * inline at the bottom of Settings → Editor. The split lets the
 * Editor tab stay focused on editor-shell concerns (theme, font,
 * timeouts, vim mode) and gives the language matrix its own
 * discoverable surface — Cmd+4 in Settings, plus the palette
 * `Show language support` command which emits the
 * `settings.navigate` command so this tab opens on demand.
 *
 * Rebuilt on the canonical Settings rhythm: the scorecard is
 * its own `SettingsSection`, and the per-language preference rows are
 * grouped into ONE `SpecCard` of divided `SpecRow`s. Rust/Go mount
 * conditionally (only when their LSP is unavailable/degraded); Ruby
 * always renders and is therefore the last visible row, so it carries
 * `last` to drop the card's final hairline regardless of how many of
 * the LSP rows are present.
 */
export function LanguagesSection() {
  const { t } = useTranslation();
  return (
    <div className="space-y-7">
      <LanguageSupportScorecard />
      <SettingsSection
        eyebrow={t('settings.languages.perLanguage.title')}
      >
        <SpecCard>
          <RustLanguageIntelligenceRow />
          <GoLanguageIntelligenceRow />
          <ToolchainBinaryRow toolchain="go" />
          <ToolchainBinaryRow toolchain="rust" />
          <RustEditionRow />
          <RubyRuntimeRow />
          <RubyWasmVersionRow last />
        </SpecCard>
      </SettingsSection>
      <ScratchpadPackagesRow />
    </div>
  );
}
