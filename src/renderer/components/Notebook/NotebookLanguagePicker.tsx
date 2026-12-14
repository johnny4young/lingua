import { Check, ChevronDown } from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  NOTEBOOK_CELL_LANGUAGES,
  type NotebookCellLanguage,
} from '../../../shared/notebook';
import { useDismissible } from '../../hooks/useDismissible';
import { isNotebookRunnableLanguage } from '../../runtime/notebookSession';
import { cn } from '../../utils/cn';
import { languageBadgeTone, languageLabel } from '../../utils/languageMeta';
import { Tooltip } from '../ui/chrome';

export interface NotebookLanguagePickerProps {
  readonly value: NotebookCellLanguage;
  readonly cellName: string;
  readonly disabled: boolean;
  readonly onChange: (language: NotebookCellLanguage) => void;
}

export function NotebookLanguagePicker({
  value,
  cellName,
  disabled,
  onChange,
}: NotebookLanguagePickerProps) {
  const { t } = useTranslation();
  const menuId = useId();
  const [open, setOpen] = useState(false);
  const [openUpward, setOpenUpward] = useState(false);
  const anchorRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);

  useDismissible(open, anchorRef, setOpen);

  const toggleMenu = (forceOpen?: boolean) => {
    const nextOpen = forceOpen ?? !open;
    if (nextOpen && triggerRef.current) {
      const btnRect = triggerRef.current.getBoundingClientRect();
      const scrollHost = triggerRef.current.closest('[data-testid="notebook-cells"]');
      const bottomEdge = scrollHost
        ? scrollHost.getBoundingClientRect().bottom
        : window.innerHeight;
      setOpenUpward(bottomEdge - btnRect.bottom < 165 && btnRect.top > 180);
    }
    setOpen(nextOpen);
  };

  const enabledLanguages = NOTEBOOK_CELL_LANGUAGES.filter((lang) =>
    isNotebookRunnableLanguage(lang)
  );

  useEffect(() => {
    if (!open) return;
    const frame = requestAnimationFrame(() => {
      menuRef.current
        ?.querySelector<HTMLButtonElement>(`[data-testid="notebook-language-option-${value}"]`)
        ?.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [open, value]);

  const tone = languageBadgeTone(value);
  const label = languageLabel(value);

  const selectLanguage = (next: NotebookCellLanguage) => {
    setOpen(false);
    if (next !== value) {
      onChange(next);
    }
    requestAnimationFrame(() => triggerRef.current?.focus());
  };

  return (
    <div
      ref={anchorRef}
      data-notebook-language-picker="true"
      onBlur={(event) => {
        if (
          open &&
          event.relatedTarget instanceof Node &&
          !anchorRef.current?.contains(event.relatedTarget)
        ) {
          setOpen(false);
        }
      }}
      className="relative inline-flex items-center"
    >
      <Tooltip content={cellName} disabled={open}>
        <button
          ref={triggerRef}
          type="button"
          disabled={disabled}
          aria-label={`${label} — ${t('notebook.cell.languageSelectLabel')}`}
          aria-haspopup="listbox"
          aria-expanded={open}
          aria-controls={open ? menuId : undefined}
          data-testid="notebook-code-cell-language"
          data-language={value}
          onClick={() => toggleMenu()}
          onKeyDown={(event) => {
            if (disabled) return;
            if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
              event.preventDefault();
              toggleMenu(true);
            }
          }}
          className={cn(
            'focus-ring inline-flex h-6 items-center gap-1.5 rounded-md border px-2 transition-colors disabled:cursor-not-allowed disabled:opacity-50',
            open
              ? 'border-border-strong bg-bg-panel-alt'
              : 'border-border-default bg-bg-panel hover:bg-bg-panel-alt'
          )}
        >
          <span
            aria-hidden="true"
            className="h-2 w-2 shrink-0 rounded-full"
            style={{ background: tone.foreground }}
          />
          <span
            className="notebook-cell-language-name"
            data-testid="notebook-code-cell-language-name"
          >
            {label}
          </span>
          <ChevronDown size={11} aria-hidden="true" className="text-fg-subtle" />
        </button>
      </Tooltip>

      {open && !disabled ? (
        <div
          id={menuId}
          ref={menuRef}
          role="listbox"
          aria-label={t('notebook.cell.languageSelectLabel')}
          data-testid="notebook-language-menu"
          onKeyDown={(event) => {
            if (event.key === 'Tab') {
              setOpen(false);
              return;
            }
            if (event.key === 'Escape') {
              event.preventDefault();
              event.stopPropagation();
              setOpen(false);
              triggerRef.current?.focus();
              return;
            }
            const activeOption = (event.target as HTMLElement | null)?.closest<HTMLButtonElement>(
              '[role="option"]'
            );
            const currentLang = activeOption?.dataset.optionLang as
              | NotebookCellLanguage
              | undefined;
            const currentIdx = currentLang ? enabledLanguages.indexOf(currentLang) : -1;
            let nextIdx: number | null = null;
            if (event.key === 'ArrowDown') {
              nextIdx = currentIdx < 0 ? 0 : (currentIdx + 1) % enabledLanguages.length;
            } else if (event.key === 'ArrowUp') {
              nextIdx =
                currentIdx <= 0 ? enabledLanguages.length - 1 : currentIdx - 1;
            } else if (event.key === 'Home') {
              nextIdx = 0;
            } else if (event.key === 'End') {
              nextIdx = enabledLanguages.length - 1;
            }
            if (nextIdx !== null) {
              event.preventDefault();
              const targetLang = enabledLanguages[nextIdx]!;
              menuRef.current
                ?.querySelector<HTMLButtonElement>(
                  `[data-testid="notebook-language-option-${targetLang}"]`
                )
                ?.focus();
              return;
            }
            if (event.key.length === 1 && !event.metaKey && !event.ctrlKey && !event.altKey) {
              const ch = event.key.toLowerCase();
              const match = enabledLanguages.find((lang) =>
                languageLabel(lang).toLowerCase().startsWith(ch)
              );
              if (match) {
                event.preventDefault();
                menuRef.current
                  ?.querySelector<HTMLButtonElement>(
                    `[data-testid="notebook-language-option-${match}"]`
                  )
                  ?.focus();
              }
            }
          }}
          className={cn(
            'absolute left-0 z-30 min-w-[11.5rem] rounded-lg border border-border-default bg-background-elevated p-1 shadow-e3',
            openUpward ? 'bottom-7' : 'top-7'
          )}
        >
          {NOTEBOOK_CELL_LANGUAGES.map((lang) => {
            const runnable = isNotebookRunnableLanguage(lang);
            const selected = lang === value;
            const optTone = languageBadgeTone(lang);
            return (
              <button
                key={lang}
                type="button"
                role="option"
                tabIndex={-1}
                aria-selected={selected}
                disabled={!runnable}
                data-option-lang={lang}
                data-testid={`notebook-language-option-${lang}`}
                onClick={() => selectLanguage(lang)}
                className={cn(
                  'focus-ring flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-caption transition-colors disabled:cursor-not-allowed disabled:opacity-40',
                  selected
                    ? 'bg-bg-panel-alt font-semibold text-fg-base'
                    : 'text-fg-muted hover:bg-bg-panel-alt hover:text-fg-base'
                )}
              >
                <span
                  aria-hidden="true"
                  className="h-2 w-2 shrink-0 rounded-full"
                  style={{ background: optTone.foreground }}
                />
                <span className="flex-1">{languageLabel(lang)}</span>
                <span className="font-mono text-micro uppercase text-fg-subtle">
                  {optTone.code}
                </span>
                {selected ? (
                  <Check size={12} aria-hidden="true" className="text-accent-fg" />
                ) : (
                  <span aria-hidden="true" className="w-3" />
                )}
              </button>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}
