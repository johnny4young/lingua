import { useEffect } from 'react';
import { useUIStore } from '../stores/uiStore';

/** Surfaces one-shot notices when SQL host sessions were reset on window reload or crash recovery. */
export function useSqlSessionResetNotice(): void {
  useEffect(() => {
    void window.lingua?.db
      ?.consumeSessionResetNotice?.()
      .then((notice) => {
        if (!notice) return;
        const { pushStatusNotice } = useUIStore.getState();
        // Push in queue-preemption order so rolledBack displays first, then unknown, then restarted.
        if (notice.unknown.length > 0) {
          pushStatusNotice({
            tone: 'warning',
            sticky: true,
            messageKey: 'startup.sqlSessionReset.unknown',
            values: { count: notice.unknown.length, names: notice.unknown.join(', ') },
          });
        }
        if (notice.rolledBack.length > 0) {
          pushStatusNotice({
            tone: 'warning',
            sticky: true,
            messageKey: 'startup.sqlSessionReset.rolledBack',
            values: { count: notice.rolledBack.length, names: notice.rolledBack.join(', ') },
          });
        }
        if (notice.restarted.length > 0) {
          pushStatusNotice({
            tone: 'info',
            sticky: false,
            messageKey: 'startup.sqlSessionReset.restarted',
            values: { count: notice.restarted.length, names: notice.restarted.join(', ') },
          });
        }
      })
      .catch(() => {});
  }, []);
}
