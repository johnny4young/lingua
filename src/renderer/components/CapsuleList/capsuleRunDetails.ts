import { capsuleRuntimeOf, type CapsuleRuntime } from '../../../shared/capsuleRuntime';
import type { RunCapsuleV1 } from '../../../shared/runCapsule';
import { runtimeModeLabelKey } from '../../../shared/runtimeModes';
import { isSqlRemoteEngine } from '../../../shared/sqlConnections';
import { ENGINE_LABEL, LOCAL_ENGINE } from '../SqlWorkspace/sqlConnectionStyle';
import '../../i18n/capsuleImportCatalog';

type Translate = (key: string) => string;

const RUNTIME_LABELS: Record<CapsuleRuntime, (t: Translate) => string> = {
  // The toolbar's Worker reads as Web Worker here, where no runtime picker sits beside it.
  'web-worker': () => 'Web Worker',
  node: t => t(runtimeModeLabelKey('node')),
  deno: t => t(runtimeModeLabelKey('deno')),
  bun: t => t(runtimeModeLabelKey('bun')),
  'browser-preview': t => t(runtimeModeLabelKey('browser-preview')),
  pyodide: () => 'Pyodide',
  'ruby-wasm': () => 'ruby.wasm',
  'go-wasm': () => 'WebAssembly',
  'local-process': t => t('capsuleList.runtime.localProcess'),
};

/** Where the code ran: the runtime recorded at capture, else the one inferred for older capsules. */
export function capsuleRuntimeLabel(capsule: RunCapsuleV1, t: Translate): string | null {
  const runtime = capsuleRuntimeOf(capsule);
  return runtime ? capsuleRuntimeName(runtime, t) : workspaceRuntimeLabel(capsule.tab.runtimeMode, t);
}

export function capsuleRuntimeName(runtime: CapsuleRuntime, t: Translate): string {
  return RUNTIME_LABELS[runtime](t);
}

/** SQL, HTTP and pipeline capsules name their engine in the runtime mode; null when it is not one. */
function workspaceRuntimeLabel(mode: string, t: Translate): string | null {
  if (mode === 'duckdb-wasm') return LOCAL_ENGINE;
  if (mode.startsWith('sql-')) {
    const engine = mode.slice(4);
    return isSqlRemoteEngine(engine) ? ENGINE_LABEL[engine] : null;
  }
  if (mode === 'http-client') return t('capsuleList.runtime.http');
  if (mode === 'utility-pipeline') return t('capsuleList.runtime.pipeline');
  return null;
}

export function capsulePlatformLabel(capsule: RunCapsuleV1, t: Translate): string {
  return t(capsule.environment.platform === 'desktop' ? 'license.devices.surface.desktop' : 'license.devices.surface.web');
}
