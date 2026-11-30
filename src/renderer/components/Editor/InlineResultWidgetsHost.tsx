import { useEffect, useState, type ComponentType } from 'react';
import { useStatusNotice } from '../../hooks/useStatusNotice';
import { useDebuggerStore } from '../../stores/debuggerStore';
import { useResultStore } from '../../stores/resultStore';
import { useLiveRunStore } from '../../stores/liveRunStore';
import {
  loadInlineResultWidgets,
  type InlineResultWidgetsProps,
} from './inlineResultWidgetsLoader';

type InlineResultWidgetsComponent = ComponentType<InlineResultWidgetsProps>;

/**
 * Startup-safe activation boundary for Monaco inline result overlays.
 *
 * Diagnostics remain eager. The overlay DOM, timing chips, and rich-output
 * summaries load only once a run produces something that can be displayed.
 */
export function InlineResultWidgetsHost(props: InlineResultWidgetsProps) {
  // A run in flight or a paused debug frame needs the overlay/header even before any line answers.
  const live = useLiveRunStore(state => (props.tabId ? props.tabId in state.byTab : false));
  const paused = useDebuggerStore(state => Boolean(props.tabId && state.pausedFrame?.tabId === props.tabId));
  const enabled = live || paused || props.lineResults.length > 0 || (props.lineTimings?.length ?? 0) > 0;
  const [Widgets, setWidgets] = useState<InlineResultWidgetsComponent | null>(null);
  const [failed, setFailed] = useState(false);
  const { error: pushErrorNotice } = useStatusNotice();
  const running = useResultStore(state => state.isAutoRunning || state.isManualRunning);
  const keptRun = useResultStore(state => (running && state.keptAnswers?.tabId === props.tabId ? state.keptAnswers.run : null));

  useEffect(() => {
    if (!enabled || Widgets || failed) return;
    let active = true;
    void loadInlineResultWidgets()
      .then(module => {
        if (!active) return;
        setWidgets(() => module.InlineResultWidgets);
      })
      .catch((error: unknown) => {
        if (!active) return;
        console.error('[inline-results] failed to load the Monaco overlay', error);
        pushErrorNotice('results.inline.loadFailed');
        setFailed(true);
      });
    return () => {
      active = false;
    };
  }, [Widgets, enabled, failed, pushErrorNotice]);

  // Stay mounted once loaded: a run's transient empty results must not tear
  // down the reserved rows the overlay reconciles when results return.
  return Widgets ? <Widgets {...props} running={running} keptRun={keptRun} /> : null;
}
