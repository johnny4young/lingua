import { useEffect, useState, type ComponentType } from 'react';
import { useStatusNotice } from '../../hooks/useStatusNotice';
import type { DockExportAction } from '../../hooks/useDockActions';
import {
  loadCapsuleExporter,
  loadRunCapsuleExportButton,
  type RunCapsuleExportButtonProps,
} from './runCapsuleExportLoader';

type RunCapsuleExportButtonComponent = ComponentType<RunCapsuleExportButtonProps>;

/**
 * Activation boundary for result-header Run Capsule export.
 *
 * The dock mounts it once a capsule exists; the icon control and export
 * pipeline load then, so a fresh workspace does not pay for an unavailable action.
 */
export function RunCapsuleExportButtonHost({ action }: { action: DockExportAction }) {
  const [Button, setButton] = useState<RunCapsuleExportButtonComponent | null>(null);
  const [failed, setFailed] = useState(false);
  const { error: pushErrorNotice } = useStatusNotice();

  useEffect(() => {
    if (Button || failed) return;
    let active = true;
    void loadRunCapsuleExportButton()
      .then(module => {
        if (!active) return;
        setButton(() => module.RunCapsuleExportButton);
        // Warm the pipeline so a click reaches the clipboard without a chunk round trip; a failed load reports on click.
        loadCapsuleExporter().catch(() => undefined);
      })
      .catch((error: unknown) => {
        if (!active) return;
        console.error('[run-capsule] failed to load the export control', error);
        pushErrorNotice('results.actions.exportCapsule.loadFailed');
        setFailed(true);
      });
    return () => {
      active = false;
    };
  }, [Button, failed, pushErrorNotice]);

  return Button ? <Button richOutputs={action.richOutputs} onExport={action.run} /> : null;
}
