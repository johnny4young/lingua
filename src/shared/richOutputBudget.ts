import {
  MAX_RICH_OUTPUT_ENTRIES,
  MAX_RICH_OUTPUT_TOTAL_BYTES,
} from './runnerLimits';
import { utf8ByteLength } from './utf8';

type RichOutputBudgetResult = 'ok' | 'limit-hit' | 'exhausted';

export const RICH_OUTPUT_TRUNCATION_NOTICE =
  '[rich output truncated: run exceeded limit of 200 items or 8 MB]';

function estimatePayloadBytes(payload: unknown): number {
  try {
    const serialized = JSON.stringify(payload);
    return typeof serialized === 'string' ? utf8ByteLength(serialized) : 64;
  } catch {
    return 1024;
  }
}

export interface RichOutputBudget {
  tryConsume: (payload: unknown) => RichOutputBudgetResult;
}

const BUDGETED_PRINT_PAYLOAD_KINDS = new Set([
  'chart',
  'image',
  'html',
  'table',
  'object',
  'array',
  'map',
  'set',
]);

/** True when a print-stream payload list carries structured or media output worth budgeting. */
export function hasBudgetedRichPayload(payloads: ReadonlyArray<{ kind: string }>): boolean {
  return payloads.some(item => BUDGETED_PRINT_PAYLOAD_KINDS.has(item.kind));
}

/** Bounds cumulative rich-media payloads per worker run so loops cannot OOM the renderer. */
export function createRichOutputBudget(
  maxEntries = MAX_RICH_OUTPUT_ENTRIES,
  maxTotalBytes = MAX_RICH_OUTPUT_TOTAL_BYTES
): RichOutputBudget {
  let entries = 0;
  let totalBytes = 0;
  let exceeded = false;

  return {
    tryConsume(payload) {
      if (exceeded) return 'exhausted';
      const bytes = estimatePayloadBytes(payload);
      if (entries + 1 > maxEntries || totalBytes + bytes > maxTotalBytes) {
        exceeded = true;
        return 'limit-hit';
      }
      entries += 1;
      totalBytes += bytes;
      return 'ok';
    },
  };
}
