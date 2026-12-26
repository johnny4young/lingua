import { useEffect, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import '../../i18n/debuggerCatalog';
import { expressionErrorText } from './expressionErrorText';
import { comparablePreviousPause, skippedSyncBreakpointsForTab, useDebuggerStore } from '../../stores/debuggerStore';
import { dispatchDebuggerControl } from '../../runtime/debuggerControlBridge';
import { languageSupportsBreakpointModes, languageSupportsDebugger } from '../../utils/languageMeta';
import { type LocalChange, localsChanges, orderedLocals } from '../../utils/debuggerLocals';
import { pausedFunctionName, stackRows } from '../../utils/debuggerStack';
import type { Language } from '../../types/language';
import type { UnassignedBinding } from '../../../shared/scopeSnapshot';
import { AnswerObject } from '../Answer/AnswerObject';
import { AnswerWasChip } from '../Answer/AnswerDeltaChip';
import { RunMeterStack } from '../RunMeter/RunMeterStack';
import { TypeTag } from '../ui/answer';
import { DebuggerBreakpointList } from './DebuggerBreakpointList';
import { DebuggerChangesSwitch } from './DebuggerDockControls';
import { DebuggerWatchList } from './DebuggerWatchList';
import { DrawerColumn } from './DrawerColumn';
import '../ui/identity.css';
import './debugger.css';

/** The Debugger tab inspects and never steps: the step HUD is the only step bar, the run meter holds the pause. */
export interface DebuggerDrawerProps {
  activeTabId: string | null;
  activeLanguage: Language | null | undefined;
  /** A compact dock moves the changes switch from the tab row into the Locals head. */
  compactDock?: boolean;
}

export function DebuggerDrawer({ activeTabId, activeLanguage, compactDock = false }: DebuggerDrawerProps) {
  const { t } = useTranslation();
  const supportsDebugger = languageSupportsDebugger(activeLanguage);
  const supportsBreakpointModes = languageSupportsBreakpointModes(activeLanguage);
  const session = useDebuggerStore((state) => state.session);
  const pausedFrame = useDebuggerStore((state) => state.pausedFrame);
  const allBreakpoints = useDebuggerStore((state) => state.breakpoints);
  const skippedSyncBreakpoints = useDebuggerStore((state) => state.skippedSyncBreakpoints);
  const previousLocals = useDebuggerStore((state) => comparablePreviousPause(state)?.locals);
  const watches = useDebuggerStore((state) => state.watches);
  const isPaused = pausedFrame !== null;
  const tabBreakpointCount = useDebuggerStore(
    (state) => Object.values(state.breakpoints).filter((bp) => bp.tabId === activeTabId).length
  );
  const enabledBreakpointCount = useDebuggerStore(
    (state) => Object.values(state.breakpoints).filter((bp) => bp.tabId === activeTabId && bp.enabled !== false).length
  );
  const callStack = pausedFrame?.callStack;
  const locals = pausedFrame?.locals;
  const unassigned = pausedFrame?.unassigned ?? [];
  const stack = useMemo(() => (callStack ? stackRows(callStack) : []), [callStack]);
  const changes = useMemo(
    () => (locals ? localsChanges(previousLocals, locals) : new Map<string, LocalChange>()),
    [locals, previousLocals]
  );
  const rows = useMemo(
    () => (locals ? orderedLocals(previousLocals, locals) : []),
    [locals, previousLocals]
  );
  const skippedSyncLines = useMemo(
    () =>
      supportsBreakpointModes
        ? skippedSyncBreakpointsForTab({ breakpoints: allBreakpoints, session, skippedSyncBreakpoints }, activeTabId)
        : [],
    [supportsBreakpointModes, allBreakpoints, session, skippedSyncBreakpoints, activeTabId]
  );

  useEffect(() => {
    if (!session) return;
    dispatchDebuggerControl({
      type: 'set-breakpoints',
      breakpoints: Object.values(allBreakpoints)
        .filter(breakpoint => breakpoint.tabId === session.tabId && breakpoint.enabled)
        .map(breakpoint => ({
          line: breakpoint.line,
          mode: breakpoint.mode,
          condition: breakpoint.condition,
          logMessage: breakpoint.logMessage,
        })),
    });
  }, [allBreakpoints, session]);

  useEffect(() => {
    if (!session) return;
    dispatchDebuggerControl({
      type: 'set-watches',
      watches: watches.map(watch => watch.expression),
    });
  }, [session, watches]);

  // Keep unsupported languages and tabs with no debugger state from
  // resizing the editor layout.
  if (!supportsDebugger) return null;
  if (!session && tabBreakpointCount === 0) return null;

  const frameName = pausedFunctionName(stack);

  return (
    <section data-testid="debugger-drawer" data-paused={isPaused || undefined} className="debugger-drawer">
      {pausedFrame?.conditionError ? (
        <p className="debugger-condition-error" data-testid="debugger-condition-error">
          {t('debugger.breakpoints.conditionError', { message: expressionErrorText(pausedFrame.conditionError, t) })}
        </p>
      ) : null}
      {skippedSyncLines.length > 0 ? (
        <p className="debugger-condition-error" data-testid="debugger-skipped-sync-notice" role="status">
          {t('debugger.breakpoints.skippedSyncNotice', {
            count: skippedSyncLines.length,
            lines: skippedSyncLines.join(', '),
          })}
        </p>
      ) : null}
      <div className="debugger-columns">
        <DrawerColumn
          testid="debugger-locals"
          className="debugger-column--locals"
          title={
            frameName
              ? t('debugger.locals.titleIn', { name: frameName })
              : t('debugger.paused.locals')
          }
          aside={
            <>
              {changes.size > 0 ? (
                <span className="type-tag debugger-changed-count" data-testid="debugger-locals-changed">
                  {t('debugger.locals.changed', { count: changes.size })}
                </span>
              ) : null}
              {compactDock ? <DebuggerChangesSwitch tabId={activeTabId} trackOnly /> : null}
            </>
          }
        >
          {!pausedFrame ? (
            <p className="debugger-muted" data-testid="debugger-empty">
              {t(tabBreakpointCount > 0 && enabledBreakpointCount === 0 ? 'debugger.empty.noEnabled' : 'debugger.empty.ready')}
            </p>
          ) : rows.length === 0 && unassigned.length === 0 ? (
            <p className="debugger-muted">{t('debugger.paused.locals.empty')}</p>
          ) : (
            <ul className="debugger-rows">
              {rows.map(([name, value]) => {
                const change = changes.get(name);
                return (
                  <li key={name} className="debugger-row debugger-local" data-local={name} data-change={change?.kind}>
                    <span className="debugger-row-main">
                      <span className="debugger-local-name">{name}</span>
                      <span className="debugger-row-value">
                        <AnswerObject text={value} role="value" language={activeLanguage ?? undefined} oneLine />
                      </span>
                    </span>
                    {change?.kind === 'changed' ? <AnswerWasChip value={change.before} /> : null}
                    {change?.kind === 'new' ? (
                      <span className="answer-delta debugger-new">{t('debugger.paused.locals.new')}</span>
                    ) : null}
                  </li>
                );
              })}
              <UnassignedRows bindings={unassigned} />
            </ul>
          )}
          {stack.length > 0 ? (
            <RunMeterStack rows={stack} className="debugger-stack-fallback" testid="debugger-callstack-narrow" />
          ) : null}
        </DrawerColumn>
        <DebuggerWatchList runtime={session?.runtime ?? null} language={activeLanguage ?? undefined} />
        <DebuggerBreakpointList activeTabId={activeTabId} activeLanguage={activeLanguage} />
      </div>
    </section>
  );
}

/** Bindings the frame declares further down: the first says why it has no value, the rest share a row. */
function UnassignedRows({ bindings }: { readonly bindings: readonly UnassignedBinding[] }) {
  const { t } = useTranslation();
  const [first, ...rest] = bindings;
  if (!first) return null;
  const binding = ({ name, kind }: UnassignedBinding, note: string) => (
    <span key={name} className="debugger-unassigned-item" data-unassigned={name}>
      <span className="debugger-local-name">{name}</span>
      <TypeTag>{kind}</TypeTag>
      <span className="debugger-unassigned-note">{note}</span>
    </span>
  );
  return (
    <>
      <li className="debugger-row debugger-unassigned" data-testid="debugger-unassigned">
        {binding(first, t('debugger.locals.unassigned', { line: first.line }))}
      </li>
      {rest.length > 0 ? (
        <li className="debugger-row debugger-unassigned" data-testid="debugger-unassigned">
          {rest.map(entry => binding(entry, t('debugger.locals.unassignedLine', { line: entry.line })))}
        </li>
      ) : null}
    </>
  );
}
