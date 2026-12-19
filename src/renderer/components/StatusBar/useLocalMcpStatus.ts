import { useEffect, useState } from 'react';
import type { LocalMcpRunningState } from '../../../shared/localMcp';

/** Live Local MCP server state on desktop; always null on web. */
export function useLocalMcpStatus(): LocalMcpRunningState | null {
  const bridge = typeof window === 'undefined' ? undefined : window.lingua?.localMcp;
  const [state, setState] = useState<LocalMcpRunningState | null>(null);

  useEffect(() => {
    if (!bridge) {
      setState(null);
      return;
    }
    let active = true;
    // A pushed state is newer than any getState reply still in flight.
    let pushed = false;
    const unsubscribe = bridge.onStateChanged(next => {
      if (!active) return;
      pushed = true;
      setState(next.status === 'running' ? next : null);
    });
    bridge.getState().then(
      next => {
        if (!active || pushed) return;
        setState(next.status === 'running' ? next : null);
      },
      () => {
        if (active && !pushed) setState(null);
      }
    );
    return () => {
      active = false;
      unsubscribe();
    };
  }, [bridge]);

  return state;
}
