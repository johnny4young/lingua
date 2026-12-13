/**
 * Runtime chip + engine picker for the floating action
 * pill ("what engine": Worker / Node / Browser preview / Deno / Bun).
 * Only mounted for languages with runtime modes (JS/TS). Extracted
 * verbatim.
 */

import { useCallback, useRef, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronDown, Globe, Package, Rabbit, Terminal, Zap } from 'lucide-react';
import { useMenuKeyboard } from '../../hooks/useMenuKeyboard';
import { isRuntimeModeSupportedInShell, type RuntimeMode } from '../../../shared/runtimeModes';
import { useNativeJsRuntimeAvailability } from '../../hooks/useNativeJsRuntimeAvailability';
import { isNativeJsRuntimeMode, nativeJsRuntimeHintKey } from '../../utils/nativeJsRuntimeStatus';
import type { EditorState, FileTab } from '../../types/editor';
import type { Language } from '../../types/language';
import { MonoBadge } from '../ui/primitives';
import type { ActionPillMenu, ActionPillMenuSetter } from './useFloatingActionPill';

interface RuntimeSegmentProps {
  openMenu: ActionPillMenu | null;
  setOpenMenu: ActionPillMenuSetter;
  runtimeChip: { icon: ReactNode; label: string };
  activeRuntimeMode: FileTab['runtimeMode'];
  isWebBuild: boolean;
  language: Language;
  ensureTabForLanguage: (lang: Language) => FileTab;
  setTabRuntimeMode: EditorState['setTabRuntimeMode'];
}

export function FloatingActionPillRuntimeSegment({
  openMenu,
  setOpenMenu,
  runtimeChip,
  activeRuntimeMode,
  isWebBuild,
  language,
  ensureTabForLanguage,
  setTabRuntimeMode,
}: RuntimeSegmentProps) {
  const { t } = useTranslation();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const isOpen = openMenu === 'runtime';
  const closeMenu = useCallback(() => {
    setOpenMenu(null);
    triggerRef.current?.focus();
  }, [setOpenMenu]);
  useMenuKeyboard(isOpen, menuRef, closeMenu);
  const { availability, recoverMissing } = useNativeJsRuntimeAvailability(
    isOpen && !isWebBuild
  );
  const runtimeItems: Array<{
    k: RuntimeMode;
    icon: ReactNode;
    label: string;
    desc: string;
  }> = [
    {
      k: 'worker',
      icon: <Package size={13} />,
      label: 'Worker',
      desc: t('actionPill.mode.worker'),
    },
    {
      k: 'node',
      icon: <Terminal size={13} />,
      label: 'Node',
      desc: t('actionPill.mode.node'),
    },
    {
      k: 'browser-preview',
      icon: <Globe size={13} />,
      label: t('runtimeMode.mode.browserPreview'),
      desc: t('actionPill.mode.browser'),
    },
    {
      k: 'deno',
      icon: <Zap size={13} />,
      label: 'Deno',
      desc: t('actionPill.mode.deno'),
    },
    {
      k: 'bun',
      icon: <Rabbit size={13} />,
      label: 'Bun',
      desc: t('actionPill.mode.bun'),
    },
  ];

  return (
    <>
      <div className="relative">
        <button
          ref={triggerRef}
          type="button"
          className="action-pill-segment rounded-none"
          aria-haspopup="menu"
          aria-expanded={isOpen}
          aria-label={runtimeChip.label}
          onClick={() => setOpenMenu(isOpen ? null : 'runtime')}
          data-testid="action-pill-runtime"
        >
          <span aria-hidden>{runtimeChip.icon}</span>
          <span className="action-pill-runtime-label">{runtimeChip.label}</span>
          <ChevronDown size={10} aria-hidden className="text-fg-subtle" />
        </button>
        {isOpen ? (
          <div ref={menuRef} className="dropdown-rich absolute left-0 top-[calc(100%+0.4rem)] z-50 w-[340px]" role="menu">
            {runtimeItems.map((item) => {
              const isActive = activeRuntimeMode === item.k;
              const available = isRuntimeModeSupportedInShell(item.k, isWebBuild);
              const nativeStatus = isNativeJsRuntimeMode(item.k)
                ? availability[item.k]
                : null;
              const description = !available
                ? t('runtimeMode.hint.desktopOnly')
                : nativeStatus !== null && isNativeJsRuntimeMode(item.k)
                  ? nativeStatus === 'installed'
                    ? item.desc
                    : t(nativeJsRuntimeHintKey(item.k, nativeStatus))
                  : item.desc;
              return (
                <button
                  key={item.k}
                  type="button"
                  role="menuitemradio"
                  aria-checked={isActive}
                  className="dropdown-rich-row w-full disabled:cursor-not-allowed disabled:hover:bg-transparent"
                  data-testid={`action-pill-runtime-option-${item.k}`}
                  data-active={isActive ? 'true' : 'false'}
                  disabled={!available}
                  title={!available ? t('runtimeMode.hint.desktopOnly') : undefined}
                  onClick={() => {
                    if (!available) return;
                    setOpenMenu(null);
                    if (nativeStatus === 'missing' && isNativeJsRuntimeMode(item.k)) {
                      recoverMissing(item.k);
                      return;
                    }
                    // When the user opens
                    // the Runtime picker without a tab, create
                    // one in the chip's current language and
                    // apply the chosen runtime to it. Avoids
                    // the silent no-op the empty state used to
                    // surface as "click no funciona".
                    const target = ensureTabForLanguage(language);
                    setTabRuntimeMode(target.id, item.k);
                  }}
                >
                  <span className="row-icon self-start mt-0.5">{item.icon}</span>
                  <span>
                    <span className="row-label block">{item.label}</span>
                    <span className="row-desc block">
                      {description}
                    </span>
                  </span>
                  {isActive ? (
                    <MonoBadge tone="accent">{t('actionPill.badgeActive')}</MonoBadge>
                  ) : (
                    <span />
                  )}
                </button>
              );
            })}
          </div>
        ) : null}
      </div>
      <span className="action-pill-divider" />
    </>
  );
}
