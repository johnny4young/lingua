import type { PausedFrame } from '../stores/debuggerStore';

type StackFrame = PausedFrame['callStack'][number];

/** The outermost frame's name, as the JS worker and Python report their top level. */
export const MODULE_FRAME = '<module>';

const ROOT_FRAMES = new Set([MODULE_FRAME, 'main', 'main.main']);

/** Whether a frame name is an entry-point root frame that cannot be stepped out of. */
function isRootDebuggerFrame(functionName: string | undefined): boolean {
  if (!functionName) return false;
  return ROOT_FRAMES.has(functionName) || functionName.endsWith('::main');
}

/** Whether Step Out can leave the current paused call stack. */
export function canStepOutFromStack(callStack: readonly Pick<StackFrame, 'functionName'>[]): boolean {
  if (callStack.length === 0) return false;
  if (callStack[0]?.functionName === MODULE_FRAME) return false;
  if (callStack.length === 1 && isRootDebuggerFrame(callStack[0]?.functionName)) return false;
  return true;
}

/** One row of the call stack drawn outermost first; `line` is absent where the runtime reports none. */
export interface StackRow {
  readonly functionName: string;
  readonly line?: number;
}

/** The paused call stack outermost first, each row at the line its frame is running. */
export function stackRows(callStack: readonly StackFrame[]): StackRow[] {
  return [...callStack].reverse().map(({ functionName, line }) => (line > 0 ? { functionName, line } : { functionName }));
}

/** How many calls deep the paused frame is; the outermost frame is depth 0. */
export function pauseDepth(callStack: readonly StackFrame[]): number {
  return Math.max(0, callStack.length - 1);
}

/** The function the pause is in, or '' at the top level (`<module>`). */
export function pausedFunctionName(rows: readonly StackRow[]): string {
  const name = rows.at(-1)?.functionName ?? '';
  return name === MODULE_FRAME ? '' : name;
}
