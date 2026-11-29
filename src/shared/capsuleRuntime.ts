import { isJavaScriptFamily } from './languageFamilies';
import type { RunCapsuleV1 } from './runCapsule';
import { isRuntimeMode, type RuntimeMode } from './runtimeModes';

/**
 * Where a capsule's code actually ran, recorded when the run is captured.
 * Capsules written before this field existed leave it out; readers then infer
 * the runtime from the tab's language and runtime mode.
 */
const CAPSULE_RUNTIMES = [
  'web-worker',
  'node',
  'deno',
  'bun',
  'browser-preview',
  'pyodide',
  'ruby-wasm',
  // Go compiled by the local toolchain, run as WebAssembly in a worker.
  'go-wasm',
  // A local binary: Rust, system Ruby, and the Python, Go and Rust debuggers.
  'local-process',
] as const;

export type CapsuleRuntime = (typeof CAPSULE_RUNTIMES)[number];

/** The runtime a JavaScript or TypeScript tab runs on in this mode; the toolbar's Worker is a Web Worker. */
export function capsuleRuntimeForMode(mode: RuntimeMode): CapsuleRuntime {
  return mode === 'worker' ? 'web-worker' : mode;
}

function isCapsuleRuntime(value: unknown): value is CapsuleRuntime {
  return typeof value === 'string' && (CAPSULE_RUNTIMES as readonly string[]).includes(value);
}

/**
 * Where a capsule's code ran: the runtime recorded at capture, else the one its
 * language and mode imply. Null when an older capsule cannot say: desktop tabs
 * outside JavaScript store the default mode whatever ran them.
 */
export function capsuleRuntimeOf(capsule: RunCapsuleV1): CapsuleRuntime | null {
  const recorded = capsule.environment.runtime;
  if (isCapsuleRuntime(recorded)) return recorded;
  const { language, runtimeMode } = capsule.tab;
  // Only JavaScript and TypeScript route by mode; another tab's stray mode never ran it.
  if (isJavaScriptFamily(language)) {
    return isRuntimeMode(runtimeMode) ? capsuleRuntimeForMode(runtimeMode) : null;
  }
  if (capsule.environment.platform !== 'web') return null;
  if (language === 'python') return 'pyodide';
  if (language === 'ruby') return 'ruby-wasm';
  return null;
}
