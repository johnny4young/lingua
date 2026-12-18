import {
  isDebuggerExpressionErrorCode,
  isDebuggerLogpointErrorCode,
  type DebuggerLogpointFailure,
  type DebuggerWatchResult,
} from '../../../shared/debuggerExpressionErrors';
import type { TranslateFn } from '../../../shared/i18n/languages';

/** A safe-evaluator rejection in the UI language; text from a native debugger stays as it came. */
export function expressionErrorText(failure: DebuggerWatchResult, t: TranslateFn): string {
  if (!isDebuggerExpressionErrorCode(failure.errorCode)) return failure.error ?? '';
  return t(`debugger.expression.${failure.errorCode}`, { detail: typeof failure.errorDetail === 'string' ? failure.errorDetail : '' });
}

/** Localized logpoint failure text for worker-emitted logpoint warnings. */
export function logpointErrorText(failure: DebuggerLogpointFailure, t: TranslateFn): string {
  if (isDebuggerLogpointErrorCode(failure.errorCode)) {
    return t(`debugger.logpoint.${failure.errorCode}`);
  }
  if (isDebuggerExpressionErrorCode(failure.errorCode)) {
    return t(`debugger.expression.${failure.errorCode}`, {
      detail: typeof failure.errorDetail === 'string' ? failure.errorDetail : '',
    });
  }
  return failure.error;
}
