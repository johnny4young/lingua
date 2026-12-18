import { useEffect, useId, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { CaseSensitive, ChevronDown, ChevronUp, Regex, X } from 'lucide-react';
import { TERMINAL_SEARCH_HIGHLIGHT_LIMIT } from './terminalAddons';

export interface TerminalSearchMatchState {
  readonly resultIndex: number;
  readonly resultCount: number;
}

interface TerminalSearchBarProps {
  readonly query: string;
  readonly caseSensitive: boolean;
  readonly regex: boolean;
  readonly invalidRegex: boolean;
  readonly matches: TerminalSearchMatchState;
  readonly focusTick: number;
  readonly isMac: boolean;
  readonly onQueryChange: (value: string) => void;
  readonly onToggleCaseSensitive: () => void;
  readonly onToggleRegex: () => void;
  readonly onFindNext: () => void;
  readonly onFindPrevious: () => void;
  readonly onClose: () => void;
}

export function TerminalSearchBar({
  query,
  caseSensitive,
  regex,
  invalidRegex,
  matches,
  focusTick,
  isMac,
  onQueryChange,
  onToggleCaseSensitive,
  onToggleRegex,
  onFindNext,
  onFindPrevious,
  onClose,
}: TerminalSearchBarProps) {
  const { t } = useTranslation();
  const statusId = useId();
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const input = inputRef.current;
    if (!input) return;
    input.focus();
    input.select();
  }, [focusTick]);

  const hasQuery = query.length > 0;
  const hasMatches = hasQuery && !invalidRegex && matches.resultCount > 0;

  let statusLabel = '';
  if (invalidRegex) {
    statusLabel = t('projectTerminal.search.invalidRegex');
  } else if (hasQuery) {
    const capped = matches.resultCount >= TERMINAL_SEARCH_HIGHLIGHT_LIMIT;
    if (matches.resultCount === 0) {
      statusLabel = t('projectTerminal.search.noResults');
    } else if (matches.resultIndex < 0) {
      statusLabel = capped
        ? t('projectTerminal.search.countOverflow', { total: matches.resultCount })
        : String(matches.resultCount);
    } else {
      statusLabel = t('projectTerminal.search.count', {
        current: matches.resultIndex + 1,
        total: capped ? `${matches.resultCount}+` : matches.resultCount,
      });
    }
  }

  return (
    <div
      role="search"
      aria-label={t('projectTerminal.search.inputLabel')}
      data-testid="project-terminal-search-bar"
      onKeyDown={event => {
        if (event.nativeEvent.isComposing || event.keyCode === 229) return;
        const lower = event.key.toLowerCase();
        if (event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          onClose();
          return;
        }
        const isFindSelf = isMac
          ? event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey && lower === 'f'
          : event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey && lower === 'f';
        if (isFindSelf) {
          event.preventDefault();
          event.stopPropagation();
          inputRef.current?.focus();
          inputRef.current?.select();
        }
      }}
      className="absolute top-2 right-3 z-10 flex max-w-[calc(100%-1.5rem)] flex-wrap items-center gap-1 rounded-lg border border-border-strong bg-bg-panel-alt/95 reduce-transparency:bg-bg-panel-alt px-2 py-1 text-caption shadow-e3 backdrop-blur-xs"
    >
      <input
        ref={inputRef}
        type="text"
        maxLength={500}
        value={query}
        onChange={event => onQueryChange(event.target.value)}
        onKeyDown={event => {
          if (event.nativeEvent.isComposing || event.keyCode === 229) return;
          if (event.key === 'Enter') {
            event.preventDefault();
            if (event.shiftKey) onFindPrevious();
            else onFindNext();
          }
        }}
        placeholder={t('projectTerminal.search.placeholder')}
        aria-label={t('projectTerminal.search.inputLabel')}
        aria-invalid={invalidRegex || undefined}
        aria-describedby={invalidRegex ? statusId : undefined}
        data-testid="project-terminal-search-input"
        className="focus-ring h-6 w-44 rounded border border-border-subtle bg-bg-inset px-2 text-caption text-fg-base placeholder:text-fg-subtle sm:w-56"
      />
      <div className="flex items-center gap-0.5">
        <button
          type="button"
          onClick={onToggleCaseSensitive}
          aria-pressed={caseSensitive}
          aria-label={t('projectTerminal.search.matchCase')}
          title={t('projectTerminal.search.matchCase')}
          data-testid="project-terminal-search-case"
          className={`focus-ring inline-flex h-6 w-6 items-center justify-center rounded ${
            caseSensitive
              ? 'bg-accent/18 text-accent-fg'
              : 'text-fg-muted hover:bg-bg-inset hover:text-fg-base'
          }`}
        >
          <CaseSensitive size={13} aria-hidden="true" />
        </button>
        <button
          type="button"
          onClick={onToggleRegex}
          aria-pressed={regex}
          aria-label={t('projectTerminal.search.useRegex')}
          title={t('projectTerminal.search.useRegex')}
          data-testid="project-terminal-search-regex"
          className={`focus-ring inline-flex h-6 w-6 items-center justify-center rounded ${
            regex
              ? 'bg-accent/18 text-accent-fg'
              : 'text-fg-muted hover:bg-bg-inset hover:text-fg-base'
          }`}
        >
          <Regex size={13} aria-hidden="true" />
        </button>
      </div>
      <span
        id={statusId}
        role="status"
        aria-live="polite"
        data-testid="project-terminal-search-count"
        className={
          statusLabel
            ? `shrink-0 px-1 tabular-nums ${
                invalidRegex || (hasQuery && matches.resultCount === 0)
                  ? 'text-error-fg'
                  : 'text-fg-muted'
              }`
            : 'sr-only'
        }
      >
        {statusLabel}
      </span>
      <div className="flex items-center gap-0.5 text-fg-muted">
        <button
          type="button"
          onClick={onFindPrevious}
          disabled={!hasMatches}
          aria-label={t('projectTerminal.search.previous')}
          title={t('projectTerminal.search.previous')}
          data-testid="project-terminal-search-prev"
          className="focus-ring inline-flex h-6 w-6 items-center justify-center rounded hover:bg-bg-inset hover:text-fg-base disabled:opacity-40"
        >
          <ChevronUp size={13} aria-hidden="true" />
        </button>
        <button
          type="button"
          onClick={onFindNext}
          disabled={!hasMatches}
          aria-label={t('projectTerminal.search.next')}
          title={t('projectTerminal.search.next')}
          data-testid="project-terminal-search-next"
          className="focus-ring inline-flex h-6 w-6 items-center justify-center rounded hover:bg-bg-inset hover:text-fg-base disabled:opacity-40"
        >
          <ChevronDown size={13} aria-hidden="true" />
        </button>
        <button
          type="button"
          onClick={onClose}
          aria-label={t('projectTerminal.search.close')}
          title={t('projectTerminal.search.close')}
          data-testid="project-terminal-search-close"
          className="focus-ring inline-flex h-6 w-6 items-center justify-center rounded hover:bg-bg-inset hover:text-fg-base"
        >
          <X size={13} aria-hidden="true" />
        </button>
      </div>
    </div>
  );
}
