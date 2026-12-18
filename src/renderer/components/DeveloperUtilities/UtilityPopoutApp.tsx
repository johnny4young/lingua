import { AppWindow, Pin, PinOff } from 'lucide-react';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { DeveloperUtilityId } from '../../../shared/developerUtilityIds';
import type { UtilityPopoutTheme } from '../../../shared/utilityPopout';
import { findDeveloperUtilityCatalogEntry } from '../../data/developerUtilityCatalog';
import { findMatchingGlobalShortcut } from '../../hooks/globalShortcutModel';
import {
  runUtilityApplyFromInput,
  writeUtilityOutputToClipboard,
} from '../../hooks/globalShortcutUtilities';
import { useAppTheme } from '../../hooks/useAppTheme';
import { changeAppLanguage } from '../../i18n';
import { useSettingsStore } from '../../stores/settingsStore';
import { useUIStore } from '../../stores/uiStore';
import { applyAppTheme } from '../../utils/appTheme';
import { cn } from '../../utils/cn';
import { CommandBarSlotScope } from '../Chrome/commandBarSlotScope';
import { ErrorBoundary } from '../ErrorBoundary';
import { StatusNoticeBanner } from '../StatusNotice/StatusNoticeBanner';
import { LiveAnnouncer } from '../a11y/LiveAnnouncer';
import { Tooltip } from '../ui/chrome';
import { UtilityCopyShortcutHint } from './UtilityHeaderPills';
import { DeveloperUtilityPanel } from './UtilityPanels';
import { UTILITY_ICON } from './utilityIcons';
import { UtilityHistorySlotContext } from './utilityHistorySlot';

interface UtilityPopoutAppProps {
  utilityId: DeveloperUtilityId;
}

const POPOUT_SHORTCUT_IDS = new Set([
  'utility-copy-output',
  'utility-replace-clipboard',
  'utility-apply-from-input',
]);

function resolveWorkspaceHref(): string {
  if (typeof window === 'undefined') return './';
  try {
    const url = new URL(window.location.href);
    url.searchParams.delete('utility-popout');
    return `${url.pathname}${url.search}${url.hash}` || './';
  } catch {
    return './';
  }
}

function UtilityPopoutShell({ utilityId }: UtilityPopoutAppProps) {
  const { t } = useTranslation();
  const language = useSettingsStore((state) => state.language);
  const shortcutOverrides = useSettingsStore((state) => state.shortcutOverrides);
  const [historySlot, setHistorySlot] = useState<HTMLDivElement | null>(null);
  const [alwaysOnTop, setAlwaysOnTop] = useState(false);
  const [pinBusy, setPinBusy] = useState(false);
  const [ipcTheme, setIpcTheme] = useState<UtilityPopoutTheme | null>(null);
  const receivedPinUpdateRef = useRef(false);
  const receivedThemeUpdateRef = useRef(false);

  const bridge =
    typeof window !== 'undefined' ? window.lingua?.utilityPopout : undefined;

  useAppTheme({ applyToDocument: !ipcTheme, watchSystemTheme: !bridge });

  useLayoutEffect(() => {
    if (!ipcTheme) return;
    applyAppTheme(
      ipcTheme.theme,
      document,
      ipcTheme.palette,
      ipcTheme.recursiveCode
    );
  }, [ipcTheme]);

  useEffect(() => {
    void changeAppLanguage(language, async () => {
      if (typeof window !== 'undefined' && window.lingua?.getSystemLanguages) {
        return window.lingua.getSystemLanguages();
      }
      return typeof navigator !== 'undefined'
        ? [...(navigator.languages ?? [navigator.language])]
        : ['en'];
    });
  }, [language]);

  useEffect(() => {
    if (!bridge) return;
    let cancelled = false;
    receivedPinUpdateRef.current = false;
    receivedThemeUpdateRef.current = false;

    const unsubscribeState = bridge.onStateChanged((state) => {
      if (cancelled || state.utilityId !== utilityId) return;
      receivedPinUpdateRef.current = true;
      receivedThemeUpdateRef.current = true;
      setAlwaysOnTop(state.alwaysOnTop);
      setIpcTheme(state.theme);
    });
    const unsubscribeTheme = bridge.onThemeChanged((nextTheme) => {
      if (cancelled) return;
      receivedThemeUpdateRef.current = true;
      setIpcTheme(nextTheme);
    });

    void bridge
      .getState(utilityId)
      .then((state) => {
        if (cancelled || !state) return;
        if (!receivedPinUpdateRef.current) {
          setAlwaysOnTop(state.alwaysOnTop);
        }
        if (!receivedThemeUpdateRef.current) {
          setIpcTheme(state.theme);
        }
      })
      .catch(() => {
        // Ignored when bridge tears down concurrently with unmount.
      });

    return () => {
      cancelled = true;
      unsubscribeState();
      unsubscribeTheme();
    };
  }, [bridge, utilityId]);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      const match = findMatchingGlobalShortcut(
        event,
        shortcutOverrides,
        () => false,
        (id) => POPOUT_SHORTCUT_IDS.has(id)
      );
      if (!match) return;
      event.preventDefault();
      if (match.id === 'utility-copy-output') {
        void writeUtilityOutputToClipboard('copy');
      } else if (match.id === 'utility-replace-clipboard') {
        void writeUtilityOutputToClipboard('replace');
      } else if (match.id === 'utility-apply-from-input') {
        runUtilityApplyFromInput();
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [shortcutOverrides]);

  const entry = findDeveloperUtilityCatalogEntry(utilityId);
  const title = t(entry.titleKey);
  const Icon = UTILITY_ICON[utilityId];
  const platform =
    typeof window !== 'undefined' ? window.lingua?.platform : undefined;

  useEffect(() => {
    document.title = `${title} — Lingua`;
  }, [title]);

  const handleToggleAlwaysOnTop = () => {
    if (!bridge || pinBusy) return;
    const nextPinned = !alwaysOnTop;
    setPinBusy(true);
    void bridge
      .setAlwaysOnTop(nextPinned)
      .then((result) => {
        if (result.ok) {
          receivedPinUpdateRef.current = true;
          setAlwaysOnTop(result.alwaysOnTop);
        } else {
          useUIStore.getState().pushStatusNotice({
            tone: 'warning',
            messageKey: 'utilities.popout.pinFailed',
          });
        }
      })
      .catch(() => {
        useUIStore.getState().pushStatusNotice({
          tone: 'warning',
          messageKey: 'utilities.popout.pinFailed',
        });
      })
      .finally(() => {
        setPinBusy(false);
      });
  };

  const handleFocusMain = () => {
    if (!bridge) return;
    void bridge.focusMain();
  };

  const pinLabel = t(
    alwaysOnTop ? 'utilities.popout.unpin' : 'utilities.popout.pin'
  );

  return (
    <div
      data-testid="utility-popout-root"
      data-utility-id={utilityId}
      className="flex h-screen min-h-0 flex-col bg-bg-panel text-fg-base"
    >
      <header
        data-testid="utility-popout-header"
        className={cn(
          'toolbar-drag-region relative z-40 flex h-12 shrink-0 items-center justify-between gap-2.5 border-b border-border-subtle bg-bg-panel pr-3',
          platform === 'darwin' ? 'pl-[84px]' : 'pl-3'
        )}
      >
        <div className="flex min-w-0 items-center gap-2">
          <Icon size={15} strokeWidth={1.7} aria-hidden className="shrink-0 text-fg-muted" />
          <h1
            data-testid="utility-popout-title"
            className="truncate text-body font-semibold tracking-[-0.01em] text-fg-base"
          >
            {title}
          </h1>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <UtilityCopyShortcutHint className="hidden rounded-full border border-border-subtle bg-bg-panel-alt/70 px-2.5 py-1 sm:flex" />
          {bridge ? (
            <>
              <Tooltip content={pinLabel} side="bottom">
                <button
                  type="button"
                  data-testid="utility-popout-pin-toggle"
                  aria-pressed={alwaysOnTop}
                  aria-label={t('utilities.popout.pin')}
                  disabled={pinBusy}
                  onClick={handleToggleAlwaysOnTop}
                  className={cn(
                    'focus-ring inline-flex h-7 items-center gap-1.5 rounded-full border border-border-subtle bg-bg-panel-alt/70 px-2.5 text-caption font-medium text-fg-muted transition-colors hover:border-border-default hover:text-fg-base disabled:opacity-60',
                    alwaysOnTop && 'border-accent/45 bg-accent-tint text-accent'
                  )}
                >
                  {alwaysOnTop ? (
                    <Pin size={12} aria-hidden />
                  ) : (
                    <PinOff size={12} aria-hidden />
                  )}
                  <span className="hidden min-[520px]:inline">
                    {t('utilities.popout.pin')}
                  </span>
                </button>
              </Tooltip>
              <Tooltip content={t('utilities.popout.focusMainAria')} side="bottom">
                <button
                  type="button"
                  data-testid="utility-popout-focus-main"
                  aria-label={t('utilities.popout.focusMainAria')}
                  onClick={handleFocusMain}
                  className="focus-ring inline-flex h-7 items-center gap-1.5 rounded-full border border-border-subtle bg-bg-panel-alt/70 px-2.5 text-caption font-medium text-fg-muted transition-colors hover:border-border-default hover:text-fg-base"
                >
                  <AppWindow size={12} aria-hidden />
                  <span className="hidden min-[560px]:inline">
                    {t('utilities.popout.focusMain')}
                  </span>
                </button>
              </Tooltip>
            </>
          ) : (
            <a
              href={resolveWorkspaceHref()}
              data-testid="utility-popout-open-workspace"
              className="focus-ring inline-flex h-7 items-center gap-1.5 rounded-full border border-border-subtle bg-bg-panel-alt/70 px-2.5 text-caption font-medium text-fg-muted transition-colors hover:border-border-default hover:text-fg-base"
            >
              <AppWindow size={12} aria-hidden />
              <span>{t('utilities.popout.openWorkspace')}</span>
            </a>
          )}
        </div>
      </header>

      <main
        aria-label={t('utilities.popout.mainLabel', { toolName: title })}
        className="min-h-0 flex-1 overflow-y-auto bg-bg-panel-alt/40 px-6 py-5"
      >
        <CommandBarSlotScope value="inline">
          <UtilityHistorySlotContext.Provider value={historySlot}>
            <DeveloperUtilityPanel
              toolId={utilityId}
              mountedToolIds={[utilityId]}
              active
            />
          </UtilityHistorySlotContext.Provider>
        </CommandBarSlotScope>
        <div ref={setHistorySlot} data-testid="utility-history-slot" />
      </main>

      <StatusNoticeBanner />
      <LiveAnnouncer />
    </div>
  );
}

export function UtilityPopoutApp({ utilityId }: UtilityPopoutAppProps) {
  return (
    <ErrorBoundary region="shell">
      <UtilityPopoutShell utilityId={utilityId} />
    </ErrorBoundary>
  );
}
