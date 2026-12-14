import { describe, expect, it, vi } from 'vitest';
import {
  createRichOutputBudget,
  RICH_OUTPUT_TRUNCATION_NOTICE,
} from '../../src/shared/richOutputBudget';
import {
  MAX_RICH_OUTPUT_ENTRIES,
  MAX_RICH_OUTPUT_TOTAL_BYTES,
} from '../../src/shared/runnerLimits';
import { buildLinguaWorkerBridge } from '../../src/renderer/workers/js-worker-runtime';

describe('rich output cumulative worker budget', () => {
  it('caps cumulative entries and bytes and reports limit-hit exactly once', () => {
    const budget = createRichOutputBudget(2, 1024);
    expect(budget.tryConsume({ kind: 'html', html: '<p>1</p>' })).toBe('ok');
    expect(budget.tryConsume({ kind: 'html', html: '<p>2</p>' })).toBe('ok');
    expect(budget.tryConsume({ kind: 'html', html: '<p>3</p>' })).toBe('limit-hit');
    expect(budget.tryConsume({ kind: 'html', html: '<p>4</p>' })).toBe('exhausted');

    const byteBudget = createRichOutputBudget(100, 100);
    expect(byteBudget.tryConsume({ kind: 'html', html: 'a'.repeat(40) })).toBe('ok');
    expect(byteBudget.tryConsume({ kind: 'html', html: 'b'.repeat(80) })).toBe('limit-hit');
    expect(byteBudget.tryConsume({ kind: 'html', html: 'c' })).toBe('exhausted');
  });

  it('bounds JS worker bridge emissions by entry cap and posts one truncation warning', () => {
    const messages: Array<{ method?: string; args?: string[]; payload?: unknown[] }> = [];
    const mockWorker = {
      postMessage: vi.fn(msg => {
        messages.push(msg);
      }),
    } as unknown as Worker;

    const bridge = buildLinguaWorkerBridge(mockWorker, 'run-1');
    for (let i = 0; i < MAX_RICH_OUTPUT_ENTRIES + 25; i += 1) {
      bridge.html(`<p>${i}</p>`);
    }

    const richMessages = messages.filter(m => Array.isArray(m.payload));
    const warnings = messages.filter(
      m => m.method === 'warn' && m.args?.[0] === RICH_OUTPUT_TRUNCATION_NOTICE
    );
    expect(richMessages).toHaveLength(MAX_RICH_OUTPUT_ENTRIES);
    expect(warnings).toHaveLength(1);
  });

  it('bounds JS worker bridge emissions by cumulative byte cap', () => {
    const messages: Array<{ method?: string; args?: string[]; payload?: unknown[] }> = [];
    const mockWorker = {
      postMessage: vi.fn(msg => {
        messages.push(msg);
      }),
    } as unknown as Worker;

    const bridge = buildLinguaWorkerBridge(mockWorker, 'run-2');
    // Each valid HTML payload is ~200 KiB (< 256 KiB per-item cap); ~20+ exceed 4 MiB total.
    const bigHtml = `<p>${'x'.repeat(200 * 1024)}</p>`;
    const iterations = Math.ceil(MAX_RICH_OUTPUT_TOTAL_BYTES / (200 * 1024)) + 5;
    for (let i = 0; i < iterations; i += 1) {
      bridge.html(bigHtml);
    }

    const richMessages = messages.filter(m => Array.isArray(m.payload));
    const warnings = messages.filter(
      m => m.method === 'warn' && m.args?.[0] === RICH_OUTPUT_TRUNCATION_NOTICE
    );
    expect(richMessages.length).toBeLessThan(iterations);
    expect(warnings).toHaveLength(1);
  });
});
