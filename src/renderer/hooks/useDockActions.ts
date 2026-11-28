import { useMemo } from 'react';
import type { RunCapsuleV1 } from '../../shared/runCapsule';
import { useAutoLogLanguage, useAutoRunGateCopy, type AutoRunGateCopy } from '../components/Editor/dockNotices';
import { exportCapsuleOnDemand } from '../components/Editor/runCapsuleExportLoader';
import { emitCommand } from '../stores/commandBus';
import { getActiveTab, useEditorStore } from '../stores/editorStore';
import { useExecutionHistoryStore } from '../stores/executionHistoryStore';

export interface DockExportAction {
  readonly richOutputs: boolean;
  /** Resolves true once the capsule is on the clipboard. */
  readonly run: () => Promise<boolean>;
}

/** The dock row's notices and run actions; null means hidden. Inline buttons and the compact menu read the same model. */
export interface DockActions {
  readonly gate: AutoRunGateCopy | null;
  readonly autoLogLanguage: string | null;
  readonly exportCapsule: DockExportAction | null;
  readonly share: { readonly run: () => void } | null;
}

const share = { run: () => emitCommand('share.trigger', { trigger: 'button' }) };

export function dockExportAction(capsule: RunCapsuleV1): DockExportAction {
  return {
    richOutputs: Array.isArray(capsule.result.richOutputs) && capsule.result.richOutputs.length > 0,
    run: () => exportCapsuleOnDemand(capsule),
  };
}

export function useDockActions(): DockActions {
  const hasTab = useEditorStore(state => getActiveTab(state) !== null);
  const gate = useAutoRunGateCopy();
  const autoLogLanguage = useAutoLogLanguage();
  const capsule = useExecutionHistoryStore(state => state.latestCapsule());
  const exportCapsule = useMemo(() => (capsule ? dockExportAction(capsule) : null), [capsule]);
  return { gate, autoLogLanguage, exportCapsule, share: hasTab ? share : null };
}
