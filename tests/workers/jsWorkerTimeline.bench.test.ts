import { describe, expect, it } from 'vitest';
import { previewTimelineValue } from '@/workers/js-worker-timeline';

describe('timeline value preview timing budgets', () => {
  it('previews large dense and sparse arrays within 50ms', () => {
    const big = Array.from({ length: 200_000 }, (_, i) => i);
    const started = performance.now();
    const shown = previewTimelineValue(big);
    expect(performance.now() - started).toBeLessThan(50);
    expect(shown.length).toBeLessThanOrEqual(120);

    const sparse: unknown[] = [];
    sparse.length = 20_000_000;
    const sparseStarted = performance.now();
    expect(previewTimelineValue(sparse).startsWith('[ undefined, undefined')).toBe(true);
    expect(performance.now() - sparseStarted).toBeLessThan(50);
  });
});
