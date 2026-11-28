import type { ComponentType } from 'react';
import type { RunCapsuleV1 } from '../../../shared/runCapsule';
import { pushWarningNotice } from '../../utils/statusNotice';

export interface RunCapsuleExportButtonProps {
  readonly richOutputs: boolean;
  /** Resolves true once the capsule is on the clipboard. */
  readonly onExport: () => Promise<boolean>;
}

interface RunCapsuleExportButtonModule {
  RunCapsuleExportButton: ComponentType<RunCapsuleExportButtonProps>;
}

type CapsuleExporterModule = Pick<typeof import('../../utils/exportCapsule'), 'exportCapsuleWithNotice'>;

let buttonPromise: Promise<RunCapsuleExportButtonModule> | null = null;
let exporterPromise: Promise<CapsuleExporterModule> | null = null;

/**
 * Load the result-header control only after a captured capsule makes it useful.
 *
 * Failed module URLs stay cached for the current document because browsers do
 * the same. Recovery is a page reload rather than a retry that would repeat the
 * same rejected import.
 */
export function loadRunCapsuleExportButton(): Promise<RunCapsuleExportButtonModule> {
  buttonPromise ??= import('./RunCapsuleExportButton');
  return buttonPromise;
}

/**
 * Load the sanitizer, serializer, clipboard writer, and telemetry pipeline only
 * when an export action actually has a capsule to process.
 */
export function loadCapsuleExporter(): Promise<CapsuleExporterModule> {
  exporterPromise ??= import('../../utils/exportCapsule');
  return exporterPromise;
}

/** Exports through the lazy pipeline; a failed load or export logs, leaves a notice and resolves false. */
export function exportCapsuleOnDemand(capsule: RunCapsuleV1): Promise<boolean> {
  return loadCapsuleExporter()
    .then(module => module.exportCapsuleWithNotice(capsule))
    .catch((error: unknown) => {
      console.error('[run-capsule] failed to load the export pipeline', error);
      pushWarningNotice('results.actions.exportCapsule.loadFailed');
      return false;
    });
}
