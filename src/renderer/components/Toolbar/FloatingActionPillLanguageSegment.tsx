/**
 * Language chip + language picker dropdown for the
 * floating action pill. Extracted verbatim from FloatingActionPill so
 * the pill body stays readable; behaviour is unchanged.
 */

import { useCallback, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { BookOpenText, ChevronDown, Database, Globe, Wrench } from 'lucide-react';
import { useMenuKeyboard } from '../../hooks/useMenuKeyboard';
import type { EditorState } from '../../types/editor';
import type { Language } from '../../types/language';
import { openHttpWorkspaceTab, openSqlWorkspaceTab, openUtilitiesWorkspaceTab } from '../../runtime/openWorkspaceTab';
import { isDesktopOnlyLanguage, languageLabel } from '../../utils/languageMeta';
import { isLanguageAllowed } from '../../../shared/entitlements';
import type { LicenseTier } from '../../../shared/license';
import { LANGUAGE_PACKS } from '../../../shared/languagePacks';
import { useNativeLanguageToolchainAvailability } from '../../hooks/useNativeLanguageToolchainAvailability';
import {
  isNativeLanguageToolchain,
  nativeLanguageToolchainHintKey,
} from '../../utils/nativeLanguageToolchainStatus';
import { Kbd } from '../ui/chrome';
import { SurfaceBadge } from '../Chrome/CommandBarSlotHost';
import { MonoBadge } from '../ui/primitives';
import type { ActionPillMenu, ActionPillMenuSetter } from './useFloatingActionPill';

const LANGUAGE_LIST: Language[] = LANGUAGE_PACKS.filter(
  (pack) =>
    (pack.execution === 'run' || pack.execution === 'compile') &&
    pack.templateIds.length > 0
).map((pack) => pack.id as Language);

interface LanguageSegmentProps {
  language: Language;
  openMenu: ActionPillMenu | null;
  setOpenMenu: ActionPillMenuSetter;
  effectiveTier: LicenseTier;
  isWebBuild: boolean;
  onPickLanguage: (lang: Language) => void;
  addNotebookTab: EditorState['addNotebookTab'];
}

export function FloatingActionPillLanguageSegment({
  language,
  openMenu,
  setOpenMenu,
  effectiveTier,
  isWebBuild,
  onPickLanguage,
  addNotebookTab,
}: LanguageSegmentProps) {
  const { t } = useTranslation();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const isOpen = openMenu === 'lang';
  const closeMenu = useCallback(() => {
    setOpenMenu(null);
    triggerRef.current?.focus();
  }, [setOpenMenu]);
  useMenuKeyboard(isOpen, menuRef, closeMenu);
  const toolchains = useNativeLanguageToolchainAvailability(isOpen && !isWebBuild);
  return (
    <div className="relative inline-flex items-stretch">
      <button
        ref={triggerRef}
        type="button"
        className="action-pill-segment action-pill-lang rounded-l-lg rounded-r-none"
        aria-label={languageLabel(language)}
        aria-haspopup="menu"
        aria-expanded={isOpen}
        onClick={() => setOpenMenu(isOpen ? null : 'lang')}
        data-testid="action-pill-lang"
      >
        <SurfaceBadge language={language} />
        <span className="action-pill-language-label">{languageLabel(language)}</span>
        <ChevronDown size={10} className="text-fg-subtle" aria-hidden />
      </button>
      {isOpen ? (
        <div ref={menuRef} className="dropdown-rich absolute left-0 top-[calc(100%+0.4rem)] z-50 w-[280px]" role="menu">
          {LANGUAGE_LIST.map((lang) => {
            const isPro = !isLanguageAllowed(effectiveTier, lang);
            const isDesktopOnly = isWebBuild && isDesktopOnlyLanguage(lang);
            const toolchainHint = !isWebBuild && isNativeLanguageToolchain(lang)
              ? t(nativeLanguageToolchainHintKey(toolchains[lang]), { toolchain: languageLabel(lang) })
              : null;
            return (
              <button
                key={lang}
                type="button"
                role="menuitemradio"
                aria-checked={lang === language}
                data-active={lang === language ? 'true' : 'false'}
                data-testid={`action-pill-lang-${lang}`}
                className="dropdown-rich-row w-full"
                onClick={() => onPickLanguage(lang)}
              >
                <SurfaceBadge language={lang} size="menu" />
                <span className="row-label flex flex-col justify-center">
                  <span>{languageLabel(lang)}</span>
                  {toolchainHint ? <span className="text-caption font-normal text-muted">{toolchainHint}</span> : null}
                </span>
                <span className="inline-flex items-center justify-end gap-1 whitespace-nowrap">
                  {isPro ? (
                    <MonoBadge tone="accent">{t('actionPill.badgePro')}</MonoBadge>
                  ) : null}
                  {isDesktopOnly ? (
                    <MonoBadge tone="accent">{t('language.capability.desktopOnly')}</MonoBadge>
                  ) : null}
                </span>
              </button>
            );
          })}
          <div
            className="my-1 h-px bg-border/40"
            role="separator"
            aria-hidden="true"
          />
          <button
            type="button"
            role="menuitem"
            className="dropdown-rich-row w-full"
            data-testid="action-pill-new-notebook"
            onClick={() => {
              setOpenMenu(null);
              addNotebookTab();
            }}
          >
            <BookOpenText
              size={14}
              className="text-fg-subtle"
              aria-hidden="true"
            />
            <span className="row-label self-center">
              {t('shortcuts.item.newNotebook.label')}
            </span>
            <span />
          </button>
          <button
            type="button"
            role="menuitem"
            className="dropdown-rich-row w-full"
            data-testid="action-pill-open-sql"
            onClick={() => {
              setOpenMenu(null);
              openSqlWorkspaceTab();
            }}
          >
            <Database size={14} className="text-fg-subtle" aria-hidden="true" />
            <span className="row-label self-center">{t('actionPill.workspaceSql')}</span>
            <span />
          </button>
          <button
            type="button"
            role="menuitem"
            className="dropdown-rich-row w-full"
            data-testid="action-pill-open-http"
            onClick={() => {
              setOpenMenu(null);
              openHttpWorkspaceTab();
            }}
          >
            <Globe size={14} className="text-fg-subtle" aria-hidden="true" />
            <span className="row-label self-center">{t('actionPill.workspaceHttp')}</span>
            <span />
          </button>
          <button
            type="button"
            role="menuitem"
            className="dropdown-rich-row w-full"
            data-testid="action-pill-open-utilities"
            onClick={() => {
              setOpenMenu(null);
              openUtilitiesWorkspaceTab();
            }}
          >
            <Wrench size={14} className="text-fg-subtle" aria-hidden="true" />
            <span className="row-label self-center">{t('actionPill.workspaceUtilities')}</span>
            <span />
          </button>
          <div className="dropdown-rich-footer">
            <Kbd className="action-pill-kbd">↑↓</Kbd>
            <span>{t('actionPill.navigate')}</span>
            <span className="flex-1" />
            <Kbd className="action-pill-kbd">↵</Kbd>
            <Kbd className="action-pill-kbd">Esc</Kbd>
          </div>
        </div>
      ) : null}
    </div>
  );
}
