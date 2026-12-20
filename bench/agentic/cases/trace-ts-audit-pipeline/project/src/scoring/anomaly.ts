import type { AuditBlock } from '../types.ts';
import { createRollingWindow, pushWindow, windowMedian } from '../window/rolling.ts';

export function detectAnomalies(blocks: AuditBlock[], windowSize = 7, multiplier = 2.1): string[] {
  const win = createRollingWindow(windowSize);
  const flagged: string[] = [];
  for (const block of blocks) {
    if (win.values.length >= 3) {
      const med = windowMedian(win);
      if (med > 0 && block.latencyMs > med * multiplier) {
        flagged.push(block.id);
      }
    }
    pushWindow(win, block.latencyMs);
  }
  return flagged;
}
