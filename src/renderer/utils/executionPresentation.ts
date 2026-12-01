import { orderedConsoleOutputs, isPrimaryErrorOutput } from './capturedOutput';
import type { LineResult } from '../stores/resultStore';
import type { Language } from '../types/language';
import type { ConsoleOutput, ExecutionResult } from '../types/execution';
import { isInlineResultLanguage } from './languageCapabilities';
import { formatPayloadInlineSummary } from '../../shared/richOutput';

export function getLastNonEmptyLine(code: string): number {
  const lines = code.split('\n');

  for (let index = lines.length - 1; index >= 0; index -= 1) {
    if (lines[index]!.trim()) {
      return index + 1;
    }
  }

  return lines.length;
}

function getInlineErrorLine(code: string, requestedLine: number | undefined): number {
  const lineCount = code.split('\n').length;
  if (
    typeof requestedLine === 'number' &&
    Number.isInteger(requestedLine) &&
    requestedLine >= 1 &&
    requestedLine <= lineCount
  ) {
    return requestedLine;
  }
  return getLastNonEmptyLine(code);
}

export function isDynamicResultLanguage(language: Language): boolean {
  return isInlineResultLanguage(language);
}

// Legacy/native stderr has no capture order and repeats the failure text line
// by line. Inline rows would pin each copy beside the error row; full output
// keeps it as compiler/runtime detail.
function duplicatesExecutionError(result: ExecutionResult, output: ConsoleOutput): boolean {
  if (isPrimaryErrorOutput(result, output)) return true;
  return Boolean(result.error) && output.type === 'error' && output.captureOrder === undefined;
}

export function toLineResults(result: ExecutionResult, code: string): LineResult[] {
  const lineResults: LineResult[] = [];
  const fallbackLine = getLastNonEmptyLine(code);

  for (const output of orderedConsoleOutputs(result)) {
    if (duplicatesExecutionError(result, output)) continue;
    const entry: LineResult = {
      line: output.line ?? fallbackLine,
      value: output.args.join(' '),
      type: output.type,
      ...(output.pass !== undefined ? { pass: output.pass } : {}),
    };
    // A single-argument call keeps its typed payload (console.table) so the
    // inline pill shows the table summary kind instead of `string`.
    const payload = output.args.length === 1 ? output.payload?.[0] : undefined;
    if (payload && formatPayloadInlineSummary(payload)) entry.payload = payload;
    lineResults.push(entry);
  }

  if (result.result !== undefined) {
    lineResults.push({
      line: fallbackLine,
      value: String(result.result),
      type: 'result',
    });
  }

  if (result.magicResults) {
    for (const magicResult of result.magicResults) {
      // Runners tag each result with `kind` so the
      // panel can render the `@watch` pin distinct from the `=>`
      // arrow and the `'autoLog'` (bare-expression
      // auto-capture). Default to `'magic'` for any runner that
      // emits a result without a kind (forward-compat with future
      // adapters).
      const type: LineResult['type'] =
        magicResult.isError === true
          ? 'error'
          : magicResult.kind === 'watch'
          ? 'watch'
          : magicResult.kind === 'autoLog'
            ? 'autoLog'
            : 'magic';
      // Thread the typed payload through if the
      // runner attached one. `LineResult.payload` is optional so
      // results without rich data stay identical to legacy
      // behaviour.
      const entry: LineResult = {
        line: magicResult.line,
        value: magicResult.value,
        type,
        ...(magicResult.pass !== undefined ? { pass: magicResult.pass } : {}),
      };
      if (magicResult.payload) entry.payload = magicResult.payload;
      if (magicResult.size !== undefined) entry.size = magicResult.size;
      if (magicResult.passes !== undefined) entry.passes = magicResult.passes;
      lineResults.push(entry);
    }
  }

  // Structured runtime/transpile failures used to appear only in the console
  // and marker gutter. Dynamic Scratchpad languages now keep the same
  // canonical error object while also projecting its bounded message beside
  // the best available source line. stderr's duplicate error row remains
  // suppressed above.
  if (result.error) {
    lineResults.push({
      line: getInlineErrorLine(code, result.error.line),
      value: result.error.message || 'Error',
      type: 'error',
    });
  }

  return lineResults;
}

export function toFullOutput(result: ExecutionResult): string {
  const lines: string[] = [];

  for (const output of orderedConsoleOutputs(result)) {
    if (isPrimaryErrorOutput(result, output)) continue;
    lines.push(output.args.join(' '));
  }

  return lines.join('\n');
}

export function toExecutionPresentation(
  language: Language,
  code: string,
  result: ExecutionResult
): {
  lineResults: LineResult[];
  fullOutput: string;
} {
  if (isDynamicResultLanguage(language)) {
    return {
      lineResults: toLineResults(result, code),
      fullOutput: '',
    };
  }

  return {
    lineResults: [],
    fullOutput: toFullOutput(result),
  };
}
