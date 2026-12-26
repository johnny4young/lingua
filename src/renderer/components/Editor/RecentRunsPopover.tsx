import { Check, Pin, RotateCw, X } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useResultStore } from '../../stores/resultStore';
import {
  type ExecutionHistoryEntry,
  useExecutionHistoryStore,
} from '../../stores/executionHistoryStore';
import { useRunner } from '../../hooks/useRunner';
import { useTelemetry } from '../../hooks/useTelemetry';
import { replayHistoryEntry } from '../../utils/replayHistoryEntry';
import { cn } from '../../utils/cn';
import type { RecentRunsPopoverProps } from './recentRunsPopoverLoader';
import { formatRunAge, formatRunDuration } from '../../utils/timeLabels';
import { ProChip } from '../ui/ProChip';
import { getFocusableElements, restoreFocus, trapTab } from '../ui/focusTrap';

const MAX_VISIBLE_ENTRIES = 8;

export function RecentRunsPopover({ entries, onClose, sliceOf, focusId }: RecentRunsPopoverProps) {
  const slice = sliceOf !== undefined;
  const { t } = useTranslation();
  const togglePin = useExecutionHistoryStore(state => state.togglePin);
  const isManualRunning = useResultStore(state => state.isManualRunning);
  const isAutoRunning = useResultStore(state => state.isAutoRunning);
  const { run } = useRunner();
  const { track } = useTelemetry();
  const [now, setNow] = useState(() => Date.now());

  const visibleEntries = useMemo(() => {
    const focusAt = focusId ? entries.findIndex(entry => entry.id === focusId) : -1;
    return entries.slice(0, Math.max(MAX_VISIBLE_ENTRIES, focusAt + 1));
  }, [entries, focusId]);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const focusRef = useRef<HTMLLIElement | null>(null);
  // The bar or shortcut target that opened the list gets focus back on every close path.
  const [returnFocus] = useState(() =>
    document.activeElement instanceof HTMLElement ? document.activeElement : null
  );
  useEffect(() => {
    const dialog = dialogRef.current;
    return () => restoreFocus(returnFocus, dialog);
  }, [returnFocus]);
  useEffect(() => {
    focusRef.current?.scrollIntoView?.({ block: 'nearest' });
    const dialog = dialogRef.current;
    if (!dialog) return;
    const rowControl = focusRef.current ? getFocusableElements(focusRef.current)[0] : undefined;
    (rowControl ?? getFocusableElements(dialog)[0] ?? dialog).focus({ preventScroll: true });
  }, [focusId]);

  useEffect(() => {
    const handle = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(handle);
  }, []);

  const handleReplay = useCallback(
    (entry: ExecutionHistoryEntry) => {
      const isRunning = isManualRunning || isAutoRunning;
      const dispatched = replayHistoryEntry(entry, { isRunning, run });
      if (dispatched) {
        track('runtime.history_replay', {
          language: entry.language,
          status: entry.status,
          surface: 'tab_pill',
        });
      }
      onClose();
    },
    [isManualRunning, isAutoRunning, onClose, run, track]
  );

  return (
    <div
      ref={dialogRef}
      role="dialog"
      tabIndex={-1}
      onKeyDown={event => trapTab(event, event.currentTarget)}
      aria-label={t('executionHistory.tabPill.popoverTitle')}
      data-testid="recent-runs-popover"
      className="surface-panel-strong w-80 p-2 focus:outline-none"
    >
      <header className="flex items-center justify-between gap-2 px-1 pb-2">
        <span className="text-caption font-semibold uppercase tracking-[0.08em] text-muted">
          {t('executionHistory.tabPill.popoverTitle')}
        </span>
        <span className="text-eyebrow text-muted">
          {t('executionHistory.tabPill.count', { count: sliceOf ?? entries.length })}
        </span>
      </header>
      <ul className="flex flex-col gap-1" data-testid="recent-runs-popover-list">
        {visibleEntries.map(entry => {
          const replayDisabled = entry.snapshot === null;
          return (
            <li
              key={entry.id}
              ref={entry.id === focusId ? focusRef : undefined}
              aria-current={entry.id === focusId ? 'true' : undefined}
              data-testid={`recent-runs-popover-row-${entry.id}`}
              className={cn(
                'flex items-center gap-2 rounded-lg border px-2 py-1.5 text-body-sm',
                entry.id === focusId
                  ? 'border-accent bg-primary-soft'
                  : 'border-border/40 bg-background-elevated/40'
              )}
            >
              <span
                aria-hidden="true"
                className={
                  entry.status === 'ok'
                    ? 'inline-flex h-4 w-4 items-center justify-center rounded-full bg-success/20 text-success'
                    : 'inline-flex h-4 w-4 items-center justify-center rounded-full bg-error/20 text-error'
                }
              >
                {entry.status === 'ok' ? <Check size={10} /> : <X size={10} />}
              </span>
              <span className="min-w-0 flex-1 truncate text-foreground">
                {entry.runNumber !== undefined ? (
                  <span className="mr-1.5 tabular-nums text-muted">#{entry.runNumber}</span>
                ) : null}
                {entry.language}
              </span>
              <span className="shrink-0 tabular-nums text-muted">
                {formatRunDuration(entry.durationMs)}
              </span>
              <span className="shrink-0 text-eyebrow text-muted">
                {formatRunAge(entry.timestamp, now, t)}
              </span>
              {slice ? null : (
                <>
                  <button
                    type="button"
                    data-testid={`recent-runs-popover-pin-${entry.id}`}
                    aria-pressed={entry.pinned === true}
                    aria-label={
                      entry.pinned
                        ? t('executionHistory.tabPill.unpin')
                        : t('executionHistory.tabPill.pin')
                    }
                    title={
                      entry.pinned
                        ? t('executionHistory.tabPill.unpin')
                        : t('executionHistory.tabPill.pin')
                    }
                    onClick={() => togglePin(entry.id)}
                    className={cn(
                      'focus-ring inline-flex h-6 w-6 items-center justify-center rounded-md hover:bg-surface',
                      entry.pinned ? 'text-primary' : 'text-muted'
                    )}
                  >
                    <Pin
                      size={11}
                      aria-hidden="true"
                      className={entry.pinned ? 'fill-current' : undefined}
                    />
                  </button>
                  <button
                    type="button"
                    data-testid={`recent-runs-popover-replay-${entry.id}`}
                    disabled={replayDisabled}
                    aria-disabled={replayDisabled}
                    aria-label={
                      replayDisabled
                        ? t('executionHistory.tabPill.replayUnavailable')
                        : t('executionHistory.tabPill.replayAction')
                    }
                    title={
                      replayDisabled
                        ? t('executionHistory.tabPill.replayUnavailable')
                        : t('executionHistory.tabPill.replayAction')
                    }
                    onClick={() => handleReplay(entry)}
                    className={cn(
                      'focus-ring inline-flex h-6 w-6 items-center justify-center rounded-md hover:bg-surface',
                      replayDisabled ? 'cursor-not-allowed text-muted opacity-50' : 'text-primary'
                    )}
                  >
                    <RotateCw size={11} aria-hidden="true" />
                  </button>
                </>
              )}
            </li>
          );
        })}
      </ul>
      {slice ? (
        <div className="px-1 pt-2 text-caption text-fg-muted" data-testid="recent-runs-free-slice">
          <ProChip onActivate={onClose}>
            {sliceOf > entries.length
              ? t('executionHistory.tabPill.freeSlice', { count: entries.length, total: sliceOf })
              : t('executionHistory.tabPill.freeSliceReplay')}
          </ProChip>
        </div>
      ) : null}
    </div>
  );
}
