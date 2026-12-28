import type { ConsoleOutput, ExecutionResult } from '../types/execution';
import { orderedConsoleOutputs } from './capturedOutput';

/**
 * Joins console entries for capsule storage and verification.
 * Returns an empty string when `entries` is empty so JS/TS worker streams
 * with zero output stay `""` rather than `"\n"`.
 */
export function joinConsoleEntries(entries: ConsoleOutput[], lineTerminated: boolean): string {
  if (entries.length === 0) return '';
  const text = entries.map((entry) => entry.args.join(' ')).join('\n');
  return lineTerminated ? `${text}\n` : text;
}

/**
 * Collects rich payloads from streamed console entries and magic-comment side
 * results without touching any renderer store.
 */
export function collectRichOutputs(result: ExecutionResult): unknown[] | undefined {
  const richOutputs: unknown[] = [];
  for (const output of orderedConsoleOutputs(result)) {
    if (Array.isArray(output.payload)) {
      richOutputs.push(...output.payload);
    }
  }
  for (const magicResult of result.magicResults ?? []) {
    if (magicResult.payload !== undefined) {
      richOutputs.push(magicResult.payload);
    }
  }
  return richOutputs.length > 0 ? richOutputs : undefined;
}
